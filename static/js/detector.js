// MediaPipe 人脸/人体关键点检测（每张图片仅运行一次）
// 大图采用 分块检测+合并去重，解决宽幅合影中小脸漏检问题
let vision = null, faceLM = null, faceLM2 = null, poseLM = null;
let loadPromise = null;

const VENDOR = '/static/vendor/mediapipe';

async function loadModels(onProgress) {
  vision = await import(VENDOR + '/vision_bundle.mjs');
  const fileset = await vision.FilesetResolver.forVisionTasks(VENDOR);
  onProgress && onProgress('正在初始化人脸识别…');
  const faceOpts = (conf, delegate) => ({
    baseOptions: { modelAssetPath: VENDOR + '/face_landmarker.task', delegate },
    runningMode: 'IMAGE',
    numFaces: 10,
    minFaceDetectionConfidence: conf,
    minFacePresenceConfidence: conf,
    outputFaceBlendshapes: false,
    outputFacialTransformationMatrixes: false,
  });
  // 双阈值并检：MediaPipe 内部 ROI 选择与阈值非单调——0.35 能检出的脸在 0.2 下
  // 可能反而落空（_BNT5465 左边缘脸），0.2 才能捡回暗光/侧脸（_BNT5498 眼镜男）。
  // 两档各跑一遍取并集，NMS 去重；0.2 档带来的误检（拳头当脸）由宽高比+骨架配对过滤兜底。
  faceLM2 = null;
  try {
    faceLM = await vision.FaceLandmarker.createFromOptions(fileset, faceOpts(0.35, 'GPU'));
    try { faceLM2 = await vision.FaceLandmarker.createFromOptions(fileset, faceOpts(0.2, 'GPU')); }
    catch (e) { console.warn('低阈值实例创建失败', e); }
  } catch (e) {
    console.warn('GPU delegate 失败，改用 CPU', e);
    faceLM = await vision.FaceLandmarker.createFromOptions(fileset, faceOpts(0.35, 'CPU'));
    try { faceLM2 = await vision.FaceLandmarker.createFromOptions(fileset, faceOpts(0.2, 'CPU')); }
    catch (e2) { console.warn('低阈值实例创建失败', e2); }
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

// 在一块 ImageBitmap 上检测，返回全局坐标的脸列表（0.35 与 0.2 两档并集）
function detectOnBitmap(bitmap, ox, oy, tile, tag) {
  const faces = [];
  for (const lm of [faceLM, faceLM2]) {
    if (!lm) continue;
    let res = null;
    try { res = lm.detect(bitmap); } catch (e) { console.warn('检测失败', e); }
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
  }
  return faces;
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

  // ---- 误检过滤：拳头/物件/背景被 landmark 套成"脸"（低阈值 0.2 并检带进来的） ----
  //  线索1 宽高比：真脸关键点框 w/h ≈ 0.7~0.92（正/侧/俯仰），拳头指节套出的网格
  //        接近正方（实测 _BNT5498 拳头 wh≈1.02~1.05，真脸 0.79~0.85）；
  //  线索2 骨架配对：真脸中心应落在某副骨架肩线水平外扩 0.25 肩宽、肩中点上方
  //        1.8 倍脸高 ~ 肩中点下 0.15 倍脸高的范围内（脸中心几乎总在肩线之上；
  //        _BNT5498 拳头恰在眼镜男肩柱前，下缘放宽到 0.8 脸高就会把它配成他的脸）；
  //        暗光/侧脸真脸靠"脸纵向切片补检骨架"配对（_BNT5498 眼镜男 skin 仅 0.18、
  //        _BNT5465 左边缘脸 0.10，都靠补检到的骨架保住）；
  //  线索3 肤色占比：中心 60% 区域 YCbCr 肤色像素占比；无骨架配对 + 占比低 →
  //        物件误检（_BNT5479 镜框雕花 wh=0.85、skin=0.49、无配对 → 丢；
  //        真脸无配对时 skin 实测 ≥0.6）。
  const pairPose = (f) => {
    const cx = f.box.x + f.box.w / 2, cy = f.box.y + f.box.h / 2, fh = Math.max(f.box.h, 1);
    return kept.some(ps => {
      const m = midSh(ps), w2 = shW(ps);
      const spanL = Math.min(ps.pts.shoulderL.x, ps.pts.shoulderR.x) - w2 * 0.25;
      const spanR = Math.max(ps.pts.shoulderL.x, ps.pts.shoulderR.x) + w2 * 0.25;
      return cx > spanL && cx < spanR &&
        cy > ps.pts.nose.y - fh * 1.8 && cy < m.y + fh * 0.15;
    });
  };
  const scv = document.createElement('canvas'); scv.width = 24; scv.height = 24;
  const sg = scv.getContext('2d', { willReadFrequently: true });
  const sq = document.createElement('canvas'); sq.width = 48; sq.height = 48;
  const sqg = sq.getContext('2d', { willReadFrequently: true });
  const skinRatio = (f) => {
    const w = f.box.w * 0.6, h = f.box.h * 0.6;
    const x = f.box.x + (f.box.w - w) / 2, y = f.box.y + (f.box.h - h) / 2;
    if (w < 8 || h < 8) return 1;
    try { sg.drawImage(src, x, y, w, h, 0, 0, 24, 24); } catch (e) { return 1; }
    const d = sg.getImageData(0, 0, 24, 24).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i] / 255, g = d[i + 1] / 255, b = d[i + 2] / 255;
      const Y = 0.299 * r + 0.587 * g + 0.114 * b;
      const Cr = 0.5 * r - 0.418688 * g - 0.081312 * b;
      const Cb = -0.168736 * r - 0.331264 * g + 0.5 * b;
      if (Y > 0.2 && Cr > 0.02 && Cr < 0.2 && Cb > -0.06 && Cb < 0.14) n++;
    }
    return n / 576;
  };
  const faces2 = faces.filter(f => {
    const wh = f.box.w / Math.max(f.box.h, 1);
    if (wh > 0.95) {
      if (pairPose(f)) return true;
      console.warn('[FACEFILTER] drop wh', JSON.stringify(f.box), wh.toFixed(2));
      return false;
    }
    if (!pairPose(f) && skinRatio(f) < 0.55) {
      console.warn('[FACEFILTER] drop skin', JSON.stringify(f.box), skinRatio(f).toFixed(2));
      return false;
    }
    return true;
  });

  // ---- 焦点过滤：虚化背景的脸不需要识别（用户要求），按清晰度剔除 ----
  //  清晰度 = 脸框中心 60% 区域灰度 |拉普拉斯| 均值，再除以 RMS 对比度（散焦糊脸高频
  //  能量骤降，归一化后与构图/明暗无关）。22 张脸实测：清晰脸 ≥0.738 × 本图最佳，
  //  虚化背景脸 ≤0.661（_BNT5498 眼镜男 0.661、_BNT5507 f1 0.394、_BNT5385 f1 0.459）。
  //  规则：归一化清晰度 <0.7×最佳 且 高频比 <0.85×最佳 → 剔除（后者保底救回
  //  高对比场景里偏软的真脸）；全糊合影仍保留最清晰的脸
  const sharpOf = (f) => {
    const w = Math.max(8, f.box.w * 0.6), h = Math.max(8, f.box.h * 0.6);
    const x = Math.max(0, f.box.x + (f.box.w - w) / 2), y = Math.max(0, f.box.y + (f.box.h - h) / 2);
    const w2 = Math.min(w, src.width - x), h2 = Math.min(h, src.height - y);
    if (w2 < 8 || h2 < 8) return [1, 1];
    try { sqg.drawImage(src, x, y, w2, h2, 0, 0, 48, 48); } catch (e) { return [1, 1]; }
    const d = sqg.getImageData(0, 0, 48, 48).data;
    const lum = i => 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    let mean = 0, m2 = 0;
    for (let i = 0; i < 48 * 48; i++) { const l = lum(i * 4); mean += l; m2 += l * l; }
    mean /= 48 * 48;
    const rms = Math.sqrt(Math.max(1e-3, m2 / (48 * 48) - mean * mean));
    let acc = 0, n = 0;
    for (let yy = 1; yy < 47; yy++) for (let xx = 1; xx < 47; xx++) {
      const i = (yy * 48 + xx) * 4;
      acc += Math.abs(4 * lum(i) - lum(i - 4) - lum(i + 4) - lum(i - 192) - lum(i + 192));
      n++;
    }
    return [acc / n / rms, acc / n];   // [归一化清晰度, 高频均值]
  };
  const scores = faces2.map(sharpOf);
  const bestN = scores.reduce((a, s) => Math.max(a, s[0]), 0);
  const bestL = scores.reduce((a, s) => Math.max(a, s[1]), 0);
  const faces3 = faces2.filter((f, i) => {
    if (scores[i][0] >= bestN * 0.7 || scores[i][1] >= bestL * 0.85) return true;
    console.warn('[FACEFILTER] drop blur', JSON.stringify(f.box), 'sharp=' + scores[i][0].toFixed(2) + '/' + bestN.toFixed(2));
    return false;
  });

  // ---- 下颌轮廓分解修正：下巴/下颌链点贴到颈部阴影褶皱上 ----
  //  暗光/浓妆（如 _BNT5498 红发人白脸妆+下颌阴影）时 landmark 会把下巴尖/下颌链点
  //  贴到下巴下方的颈阴影褶皱里（实测偏移约 20px），脸型类调整（下巴长短/尖下巴/
  //  下颌角/V脸）把褶皱当轮廓横向推 → 下巴尖被抹出拖痕扭曲。沿各点竖直采样亮度：
  //  点附近若有"上方亮 → 暗谷 → 谷下回升"的褶皱谷，把点抬到暗谷上缘（可见下颌缘）；
  //  无明显暗谷（轮廓本已贴合，如同人 _BNT5466）不动。
  const jawPts = [152, 148, 377, 176, 400, 149, 378, 150, 379, 136, 365, 172, 397, 58, 288];
  const fixJawContour = (f) => {
    const fh = Math.hypot(f.lm[10].x - f.lm[152].x, f.lm[10].y - f.lm[152].y) || f.box.h;
    const cy0 = f.lm[152].y;
    const H = 32;
    const cv1 = document.createElement('canvas'); cv1.width = 1; cv1.height = H;
    const g1 = cv1.getContext('2d', { willReadFrequently: true });
    for (const i of jawPts) {
      const p = f.lm[i];
      const y0 = Math.max(0, p.y - fh * 0.10), y1 = Math.min(src.height - 1, p.y + fh * 0.10);
      if (y1 - y0 < 8) continue;
      g1.drawImage(src, Math.round(p.x), y0, 1, y1 - y0, 0, 0, 1, H);
      const d = g1.getImageData(0, 0, 1, H).data;
      const lum = k => 0.299 * d[k * 4] + 0.587 * d[k * 4 + 1] + 0.114 * d[k * 4 + 2];
      // 谷 = 贴点最暗处（暗谷即颈部阴影褶皱）
      let mi = -1, mv = 1e9;
      for (let k = 0; k < H; k++) {
        const y = y0 + (y1 - y0) * k / (H - 1);
        if (Math.abs(y - p.y) > fh * 0.06) continue;
        const v = lum(k);
        if (v < mv) { mv = v; mi = k; }
      }
      if (mi < 0) continue;
      let hi = 0;
      for (let k = mi; k >= 0; k--) hi = Math.max(hi, lum(k));
      if (hi - mv < 12) continue;                        // 无明显暗谷 → 轮廓本已贴合
      let edge = mi;
      const half = mv + (hi - mv) * 0.78;                 // 亮面颊/下巴球离开暗影斜坡的膝点=可见轮廓
      while (edge > 0 && lum(edge) < half) edge--;        // 谷上缘 = 可见下颌缘
      const dy = (y0 + (y1 - y0) * edge / (H - 1)) - p.y; // <0 = 上移
      if (dy < -fh * 0.005 && dy > -fh * 0.06) p.y += dy;
    }
    // 箱随修正后的关键点重算（下巴尖不再让框底压到脖子褶皱上）
    let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
    for (const q of f.lm) {
      if (q.x < x0) x0 = q.x; if (q.x > x1) x1 = q.x;
      if (q.y < y0) y0 = q.y; if (q.y > y1) y1 = q.y;
    }
    f.box = { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
    const moved = Math.round(cy0 - f.lm[152].y);
    if (moved) console.warn('[FACEFILTER] jawfix', JSON.stringify(f.box), 'chinUp=' + moved);
  };
  faces3.forEach(fixJawContour);
  return { faces: faces3, poses: kept };
  } finally {
    // 仅释放归一化副本；调用方传入的位图仍用于显示，不可关闭
    if (src !== bitmap && typeof src.close === 'function') src.close();
  }
}
