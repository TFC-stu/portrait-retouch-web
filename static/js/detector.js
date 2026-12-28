// MediaPipe 人脸/人体关键点检测（每张图片仅运行一次）
// 大图采用 分块检测+合并去重，解决宽幅合影中小脸漏检问题
let vision = null, faceLM = null, poseLM = null;
let loadPromise = null;

const VENDOR = '/static/vendor/mediapipe';

async function loadModels(onProgress) {
  vision = await import(VENDOR + '/vision_bundle.mjs');
  const fileset = await vision.FilesetResolver.forVisionTasks(VENDOR);
  onProgress && onProgress('正在初始化人脸识别…');
  const faceOpts = (delegate) => ({
    baseOptions: { modelAssetPath: VENDOR + '/face_landmarker.task', delegate },
    runningMode: 'IMAGE',
    numFaces: 10,
    minFaceDetectionConfidence: 0.35,
    minFacePresenceConfidence: 0.35,
    outputFaceBlendshapes: false,
    outputFacialTransformationMatrixes: false,
  });
  try {
    faceLM = await vision.FaceLandmarker.createFromOptions(fileset, faceOpts('GPU'));
  } catch (e) {
    console.warn('GPU delegate 失败，改用 CPU', e);
    faceLM = await vision.FaceLandmarker.createFromOptions(fileset, faceOpts('CPU'));
  }
  onProgress && onProgress('正在初始化人体识别…');
  const poseOpts = (delegate) => ({
    baseOptions: { modelAssetPath: VENDOR + '/pose_landmarker.task', delegate },
    runningMode: 'IMAGE', numPoses: 4, minPoseDetectionConfidence: 0.4,
  });
  try {
    poseLM = await vision.PoseLandmarker.createFromOptions(fileset, poseOpts('GPU'));
  } catch (e) {
    console.warn('pose GPU 失败，改用 CPU', e);
    poseLM = await vision.PoseLandmarker.createFromOptions(fileset, poseOpts('CPU'));
  }
}

export function ensureModels(onProgress) {
  if (!loadPromise) loadPromise = loadModels(onProgress);
  return loadPromise;
}

function iou(a, b) {
  const x0 = Math.max(a.x, b.x), y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.w, b.x + b.w), y1 = Math.min(a.y + a.h, b.y + b.h);
  const inter = Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
  const u = a.w * a.h + b.w * b.h - inter;
  return u > 0 ? inter / u : 0;
}

// 把位图归一化成"无 EXIF 元数据"的普通位图。
// 带 EXIF 方向（如尼康 DSC_* 的 orientation=8）的 ImageBitmap 有两处坑：
//   1) createImageBitmap(bitmap, sx, sy, w, h) 这个裁剪重载会按"旋转前"的原始坐标
//      解释裁剪框 → 分块检测每块都裁到错误区域，全部落空；
//   2) MediaPipe 内部读取像素缓冲时也会拿到与上报尺寸不一致的原始数据，
//      整图检测因此只输出误检（把衣服/背景当脸），主脸全部漏检。
// 经 canvas 中转后得到的位图没有 EXIF 元数据、缓冲与尺寸一致，可同时规避这两点。
async function normalizeBitmap(bitmap) {
  if (!bitmap || !bitmap.width || !bitmap.height) return bitmap;
  try {
    const cv = document.createElement('canvas');
    cv.width = bitmap.width;
    cv.height = bitmap.height;
    cv.getContext('2d').drawImage(bitmap, 0, 0);
    return await createImageBitmap(cv);
  } catch (e) {
    console.warn('位图归一化失败，改用原位图', e);
    return bitmap;
  }
}

// 在一块 ImageBitmap 上检测，返回全局坐标的脸列表
function detectOnBitmap(bitmap, ox, oy, tile, tag) {
  try {
    const res = faceLM.detect(bitmap);
    const faces = [];
    if (res && res.faceLandmarks) {
      for (const lms of res.faceLandmarks) {
        // z 保留（与 x 同比例归一化），用于 3D 重塑的立体旋转
        const pts = lms.map(p => ({ x: p.x * bitmap.width + ox, y: p.y * bitmap.height + oy, z: p.z * bitmap.width }));
        let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
        for (const p of pts) {
          if (p.x < x0) x0 = p.x; if (p.x > x1) x1 = p.x;
          if (p.y < y0) y0 = p.y; if (p.y > y1) y1 = p.y;
        }
        const box = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
        // 是否贴到本块边缘（可能只拍到半张脸）
        const m = tile * 0.03;
        const clipped = box.x < ox + m || box.y < oy + m ||
          box.x + box.w > ox + bitmap.width - m || box.y + box.h > oy + bitmap.height - m;
        faces.push({ lm: pts, box, clipped, tag });
      }
    }
    return faces;
  } catch (e) {
    console.warn('分块检测失败', e);
    return [];
  }
}

function mergeFaces(all) {
  // 优先完整脸，其次大面积；贪心 NMS 去重
  const sorted = all.slice().sort((a, b) => {
    if (a.clipped !== b.clipped) return a.clipped ? 1 : -1;
    return (b.box.w * b.box.h) - (a.box.w * a.box.h);
  });
  const kept = [];
  for (const f of sorted) {
    let dup = false;
    for (const k of kept) {
      if (iou(f.box, k.box) > 0.4) { dup = true; break; }
    }
    if (!dup && kept.length < 12) kept.push(f);
  }
  for (const f of kept) { delete f.clipped; delete f.tag; }
  return kept;
}

export async function analyzeImage(bitmap) {
  // 归一化：剥掉 EXIF 方向元数据，保证裁剪坐标系与像素缓冲一致（详见 normalizeBitmap 注释）
  const src = await normalizeBitmap(bitmap);
  const W = src.width, H = src.height;
  let allFaces = [];

  try {
    // 1) 整图检测（大脸命中率高）
    allFaces.push(...detectOnBitmap(src, 0, 0, Math.max(W, H), 'full'));

    // 2) 分块检测（对小脸/合影，块内人脸占比变大）
    const longSide = Math.max(W, H);
    if (longSide > 900) {
      const tile = Math.min(1280, Math.max(560, Math.ceil(longSide / 3)));
      const step = Math.max(160, Math.floor(tile * 0.7));
      const coords = [];
      for (let y = 0; y < H; y += step) {
        for (let x = 0; x < W; x += step) {
          const sw = Math.min(tile, W - x), sh = Math.min(tile, H - y);
          if (sw < 200 || sh < 200) continue;
          coords.push([x, y, sw, sh]);
        }
      }
      for (const [x, y, sw, sh] of coords) {
        try {
          const tb = await createImageBitmap(src, x, y, sw, sh);
          allFaces.push(...detectOnBitmap(tb, x, y, tile, 'tile'));
          tb.close();
        } catch (e) { /* 忽略单块失败 */ }
      }
    }

  const faces = mergeFaces(allFaces);

  // ---- 人体骨架：整图检测 + 每张脸纵向切片补检 + 同一人去重 ----
  const poseFromLms = (lms, ox, oy, sw, sh) => {
    const g = i => ({ x: lms[i].x * sw + ox, y: lms[i].y * sh + oy, vis: lms[i].visibility ?? 1 });
    let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9, vis = 0;
    for (const p2 of lms) {
      const v2 = p2.visibility ?? 1;
      if (v2 > 0.3) {
        x0 = Math.min(x0, p2.x * sw + ox); x1 = Math.max(x1, p2.x * sw + ox);
        y0 = Math.min(y0, p2.y * sh + oy); y1 = Math.max(y1, p2.y * sh + oy);
        vis += v2;
      }
    }
    return {
      pts: {
        nose: g(0), earL: g(7), earR: g(8),
        shoulderL: g(11), shoulderR: g(12),
        elbowL: g(13), elbowR: g(14),
        wristL: g(15), wristR: g(16),
        hipL: g(23), hipR: g(24),
        kneeL: g(25), kneeR: g(26),
        ankleL: g(27), ankleR: g(28),
      },
      box: { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) },
      score: vis,
    };
  };
  let poses = [];
  const collect = (res, ox, oy, sw, sh) => {
    if (res && res.landmarks) {
      for (const lms of res.landmarks.slice(0, 4)) poses.push(poseFromLms(lms, ox, oy, sw, sh));
    }
  };
  try {
    collect(poseLM.detect(src), 0, 0, W, H);
  } catch (e) {
    console.warn('人体识别失败', e);
  }
  // 合影补检：每张脸若没有对应骨架，就在其纵向切片里再检一次（多人照片常漏检）
  try {
    const matched = f => poses.some(ps =>
      Math.hypot(ps.pts.nose.x - (f.box.x + f.box.w / 2), ps.pts.nose.y - (f.box.y + f.box.h / 2))
      < Math.max(f.box.w, f.box.h) * 1.5);
    for (const f of faces) {
      if (matched(f)) continue;
      const cw = Math.min(W, Math.max(160, f.box.w * 3.4));
      const ch = Math.min(H, Math.max(200, f.box.h * 7));
      const cx0 = Math.max(0, Math.min(W - cw, f.box.x + f.box.w / 2 - cw / 2));
      const cy0 = Math.max(0, Math.min(H - ch, f.box.y - f.box.h * 0.8));
      try {
        const tb = await createImageBitmap(src, cx0, cy0, cw, ch);
        collect(poseLM.detect(tb), cx0, cy0, cw, ch);
        tb.close();
      } catch (e) { /* 忽略单块失败 */ }
    }
  } catch (e) { /* 忽略 */ }
  // 去重：同一个人只保留评分最高的一副骨架（肩中点重合视为同一人）
  poses.sort((a, b2) => b2.score - a.score);
  const kept = [];
  const midSh = ps => ({ x: (ps.pts.shoulderL.x + ps.pts.shoulderR.x) / 2, y: (ps.pts.shoulderL.y + ps.pts.shoulderR.y) / 2 });
  const shW = ps => Math.max(20, Math.hypot(ps.pts.shoulderL.x - ps.pts.shoulderR.x, ps.pts.shoulderL.y - ps.pts.shoulderR.y));
  for (const ps of poses) {
    const m = midSh(ps), w2 = shW(ps);
    let dup = false;
    for (const k of kept) {
      const km = midSh(k), kw = shW(k);
      if (Math.hypot(m.x - km.x, m.y - km.y) < Math.max(w2, kw) * 0.55) { dup = true; break; }
    }
    if (!dup) kept.push(ps);
  }
  return { faces, poses: kept };
  } finally {
    // 仅释放归一化副本；调用方传入的位图仍用于显示，不可关闭
    if (src !== bitmap && typeof src.close === 'function') src.close();
  }
}
