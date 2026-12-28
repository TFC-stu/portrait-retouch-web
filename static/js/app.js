// 主控：状态、导入导出、渲染调度、批量保存、参数套用
import { Renderer } from './renderer.js';
import { ViewController } from './view.js';
import { ensureModels, analyzeImage } from './detector.js';
import { buildFaceOps, buildBodyOps } from './ops.js';
import { drawMaskCanvases } from './masks.js';
import { SliderUI } from './ui.js';
import { defaultParams } from './params.js';

const $ = id => document.getElementById(id);

const app = {
  images: [],          // {id,name,url,ext, bitmap, faces, poses, params:[{id:v}], analyzed}
  cur: null,
  selectedFace: 0,
  imgW: 0, imgH: 0,
  dirty: false,        // 需要重绘
  needRebuild: true,   // 需要重建位移场+蒙版
  compare: false,
  rendering: false,
};
let renderer, view, sliderUI, maskC1, maskC2, maskC3, statusEl, progressEl;

// ---------------------------------------------------------------- 工具
let toastTimer = null;
function toast(msg, isErr) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.toggle('err', !!isErr);
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3200);
}
function setStatus(s) { statusEl.textContent = s; }
function setProgress(s) { progressEl.textContent = s || ''; }

async function fetchBitmap(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const blob = await r.blob();
  try {
    return await createImageBitmap(blob, { imageOrientation: 'from-image' });
  } catch (e) {
    return createImageBitmap(blob);
  }
}

function largestFaceIdx(im) {
  let bi = 0, ba = 0;
  im.faces.forEach((f, i) => { const a = f.box.w * f.box.h; if (a > ba) { ba = a; bi = i; } });
  return bi;
}

// ---------------------------------------------------------------- 渲染调度
function markParamsDirty() {
  app.needRebuild = true;
  app.dirty = true;
  // 不同步渲染：交给 rAF 循环合帧处理，拖动滑块数值连续、画面不跳顿
}

function rebuildAll(im) {
  const groups = [];
  const faceData = [];
  const selPrm = im.params[Math.min(app.selectedFace, im.params.length - 1)] || defaultParams();
  // 脸↔骨架全局贪心一一配对（脸型的颈肩保护环需要肩线位置；同时避免两脸共用一副骨架）
  const assign = new Map();
  if (im.poses && im.poses.length && im.faces.length) {
    const pairs = [];
    for (let i = 0; i < im.faces.length; i++) {
      const f = im.faces[i];
      const fc = { x: f.box.x + f.box.w / 2, y: f.box.y + f.box.h / 2 };
      const lim = Math.max(f.box.w, f.box.h) * 1.2;
      for (const ps of im.poses) {
        const d = Math.hypot(ps.pts.nose.x - fc.x, ps.pts.nose.y - fc.y);
        if (d <= lim) pairs.push({ i, ps, d });
      }
    }
    pairs.sort((a, b2) => a.d - b2.d);
    const usedP = new Set(), usedF = new Set();
    for (const pr of pairs) {
      if (usedP.has(pr.ps) || usedF.has(pr.i)) continue;
      usedP.add(pr.ps); usedF.add(pr.i); assign.set(pr.i, pr.ps);
    }
  }
  for (let i = 0; i < im.faces.length; i++) {
    const out = { pts: [], masks: { skin: [], eyes: [], darks: [], mouth: [], eyeHoles: [] } };
    const prm = im.params[i] || defaultParams();
    const ps0 = assign.get(i);
    const shY = ps0 ? (ps0.pts.shoulderL.y + ps0.pts.shoulderR.y) / 2 : null;
    // 其他人的头/颈/肩信息（群像里互相不拖动轮廓）
    const others = [];
    for (let j = 0; j < im.faces.length; j++) {
      if (j === i) continue;
      const fj = im.faces[j];
      const psj = assign.get(j);
      others.push({
        chin: fj.lm[152], headTop: fj.lm[10],
        faceW: Math.max(8, Math.hypot(fj.lm[234].x - fj.lm[454].x, fj.lm[234].y - fj.lm[454].y)),
        shY: psj ? (psj.pts.shoulderL.y + psj.pts.shoulderR.y) / 2 : null,
      });
    }
    buildFaceOps(im.faces[i], prm, out, shY, others);
    groups.push(...out.pts);
    const p = v => Math.min(1, Math.abs(v) / 100);
    // 蒙版归属锚点：脸中心与躯干中心的中点（多人时据此划分互不重叠的领地）
    const fcx = im.faces[i].box.x + im.faces[i].box.w / 2;
    const fcy = im.faces[i].box.y + im.faces[i].box.h / 2;
    let ax = fcx, ay = fcy, nb = 1;
    if (ps0) {
      const pp = ps0.pts;
      if (pp.shoulderL && pp.shoulderR && pp.hipL && pp.hipR) {
        ax += (pp.shoulderL.x + pp.shoulderR.x + pp.hipL.x + pp.hipR.x) / 4;
        ay += (pp.shoulderL.y + pp.shoulderR.y + pp.hipL.y + pp.hipR.y) / 4;
        nb += 1;
      }
    }
    faceData.push({
      skin: out.masks.skin, eyes: out.masks.eyes, darks: out.masks.darks, mouth: out.masks.mouth,
      eyeHoles: out.masks.eyeHoles, bodyLines: [],
      // 身体范围（下巴→胯）：mask3.B 身体旗标的竖直渐变两端
      bodySpan: (() => {
        const cy = im.faces[i].lm[152].y;
        let hy = null;
        if (ps0 && ps0.pts.hipL && ps0.pts.hipR) hy = (ps0.pts.hipL.y + ps0.pts.hipR.y) / 2;
        return { y0: cy, y1: hy || cy + im.faces[i].box.h * 2.5 };
      })(),
      anchor: { x: ax / nb, y: ay / nb },
      amt: {
        smooth: p(prm.smooth), white: p(prm.white),
        rosyP: prm.rosy > 0 ? prm.rosy / 100 : 0,      // 正值=暖
        rosyN: prm.rosy < 0 ? -prm.rosy / 100 : 0,     // 负值=冷
        blemish: prm.blemish ? 1 : 0, eyeGlow: p(prm.eyeGlow), darkCircle: p(prm.darkCircle), teeth: p(prm.teethWhite),
      },
    });
  }
  // 肢体皮肤胶囊（美白/红润作用于身体皮肤，但不碰衣服/头发——由肤色检测兜底）
  const addBodyLines = (idx, ps) => {
    if (!ps || !faceData[idx]) return;
    const pp = ps.pts;
    const W = Math.max(30, Math.abs(pp.shoulderL.x - pp.shoulderR.x));
    const lines = faceData[idx].bodyLines;
    const seg = (a, b2, w, extT = 0) => {
      if (a && b2 && (a.vis ?? 1) > 0.35 && (b2.vis ?? 1) > 0.35) {
        // extT：肢端延伸（盖到手掌/脚，避免腕踝处出现美白分界线）
        const e = extT ? { x: b2.x + (b2.x - a.x) * extT, y: b2.y + (b2.y - a.y) * extT, vis: b2.vis } : b2;
        lines.push({ a, b: e, w });
      }
    };
    // 胶囊覆盖整个肢体（宽于肢体），超出部分由肤色检测剔除（不会碰到衣服）
    seg(pp.shoulderL, pp.elbowL, W * 0.36); seg(pp.elbowL, pp.wristL, W * 0.28, 0.85);
    seg(pp.shoulderR, pp.elbowR, W * 0.36); seg(pp.elbowR, pp.wristR, W * 0.28, 0.85);
    seg(pp.hipL, pp.kneeL, W * 0.50); seg(pp.kneeL, pp.ankleL, W * 0.34, 0.35);
    seg(pp.hipR, pp.kneeR, W * 0.50); seg(pp.kneeR, pp.ankleR, W * 0.34, 0.35);
    // 躯干皮肤（胸口/锁骨/肩部露出的部分）：肩→胯四边形 + 脖颈连接，衣服由肤色检测剔除
    if (pp.hipL && pp.hipR && (pp.hipL.vis ?? 1) > 0.3 && (pp.hipR.vis ?? 1) > 0.3) {
      const ex = (a2, q, k) => ({ x: a2.x + (a2.x - q.x) * k, y: a2.y + (a2.y - q.y) * k });
      const shA = ex(pp.shoulderL, pp.shoulderR, -0.16), shB = ex(pp.shoulderR, pp.shoulderL, -0.16);
      const hpA = ex(pp.hipL, pp.hipR, -0.10), hpB = ex(pp.hipR, pp.hipL, -0.10);
      const cxT = (pp.shoulderL.x + pp.shoulderR.x) / 2;
      // 四边形上沿不越过本人下巴：0.65W（W=肩宽≈2脸宽）会爬到脸上，身体旗标
      // 染到面颊后着色器的身体带窗（亮皮肤支剔米色布）会把整张脸杀黑；
      // 下颌→肩的脖子皮肤由脖子梯形负责
      const y0c = faceData[idx].bodySpan ? faceData[idx].bodySpan.y0 : -1e9;
      const upY = Math.max(Math.min(pp.shoulderL.y, pp.shoulderR.y) - W * 0.65, y0c);
      const dp = faceData[idx].bodyPolys = faceData[idx].bodyPolys || [];
      // 宽度 ±0.15W：只留胸口/锁骨中央露肤柱；再宽会把肩侧披风、衣领盖进去
      // （与皮肤同色的布肤色检测剔不掉）。肩头露肤由手臂胶囊负责。
      dp.push([
        { x: cxT - W * 0.15, y: upY }, { x: cxT + W * 0.15, y: upY },
        shB, hpB, hpA, shA,
      ]);
    }
  };
  // 全身调整：每张脸用配对的人体；无人脸时用最佳人体+兜底参数
  if (im.poses && im.poses.length) {
    if (im.faces.length) {
      for (let i = 0; i < im.faces.length; i++) {
        const ps = assign.get(i);
        if (!ps) continue;
        const out = { pts: [] };
        buildBodyOps(ps.pts, im.faces[i], im.params[i] || defaultParams(), out, im.bitmap.width, im.bitmap.height);
        groups.push(...out.pts);
        addBodyLines(i, ps);
      }
    } else if (im.params[0]) {
      const ps = im.poses.slice().sort((a, b) => b.score - a.score)[0];
      const out = { pts: [] };
      buildBodyOps(ps.pts, null, im.params[0], out, im.bitmap.width, im.bitmap.height);
      groups.push(...out.pts);
      // 无脸照片：合成一个只有身体皮肤的蒙版条目
      const p = v => Math.min(1, Math.abs(v) / 100);
      const prm = im.params[0];
      faceData.push({
        skin: [], eyes: [], darks: [], mouth: [], eyeHoles: [], bodyLines: [],
        bodySpan: ps.pts.hipL && ps.pts.hipR ? {
          y0: Math.min(ps.pts.shoulderL.y, ps.pts.shoulderR.y) - 100,
          y1: (ps.pts.hipL.y + ps.pts.hipR.y) / 2,
        } : null,
        amt: {
          smooth: p(prm.smooth), white: p(prm.white),
          rosyP: prm.rosy > 0 ? prm.rosy / 100 : 0,
          rosyN: prm.rosy < 0 ? -prm.rosy / 100 : 0,
          blemish: 0, eyeGlow: 0, darkCircle: 0, teeth: 0,
        },
      });
      addBodyLines(faceData.length - 1, ps);
    }
  }
  renderer.updateField(groups);
  if (maskC1.width !== renderer.maskW || maskC1.height !== renderer.maskH) {
    maskC1.width = renderer.maskW; maskC1.height = renderer.maskH;
    maskC2.width = renderer.maskW; maskC2.height = renderer.maskH;
    maskC3.width = renderer.maskW; maskC3.height = renderer.maskH;
  }
  window.__faceData = faceData;   // 调试探针
  drawMaskCanvases(maskC1, maskC2, maskC3, renderer.imgW, renderer.imgH, faceData);
  renderer.updateMasks(maskC1, maskC2, maskC3);
  // 每张脸的皮肤参考色（面颊补丁平均）：着色器据此剔除"比本人面颊暗一大截"的
  // 同色系衣服（棕色披风/ scarf 带），见 renderer.js FS_COMPOSE 的 dY 窗
  renderer.setSkinRefs(skinRefsOf(im), faceData.map(fd => fd.anchor));
}

// 面颊参考色（YCbCr）：把原图缩到小画布上取两颊关键点补丁平均，按图缓存
function skinRefsOf(im) {
  if (im._skinRefs) return im._skinRefs;
  const SW = 480;
  const cv = document.createElement('canvas');
  cv.width = SW;
  cv.height = Math.max(1, Math.round(im.bitmap.height * SW / im.bitmap.width));
  const cx = cv.getContext('2d', { willReadFrequently: true });
  cx.drawImage(im.bitmap, 0, 0, cv.width, cv.height);
  const d = cx.getImageData(0, 0, cv.width, cv.height).data;
  const k = cv.width / im.bitmap.width;
  im._skinRefs = im.faces.map(f => {
    const acc = [0, 0, 0];
    let cnt = 0;
    for (const i of [117, 346]) {            // 两颊关键点
      const px = Math.round(f.lm[i].x * k), py = Math.round(f.lm[i].y * k);
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        const xx = px + dx, yy = py + dy;
        if (xx < 0 || yy < 0 || xx >= cv.width || yy >= cv.height) continue;
        const o = (yy * cv.width + xx) * 4;
        acc[0] += d[o]; acc[1] += d[o + 1]; acc[2] += d[o + 2]; cnt++;
      }
    }
    // 补丁被眉毛/发丝阴影污染时简单信任 5x5 平均（面颊关键点位于颧骨下方干净区）
    const chin = f.lm[152] || { x: f.box.x + f.box.w / 2, y: f.box.y + f.box.h * 0.8 };
    const p10 = f.lm[10] || { x: chin.x, y: chin.y - f.box.h };
    const faceH = Math.hypot(p10.x - chin.x, p10.y - chin.y) || f.box.h;
    // [Y, faceH, chinY]：Y 给 dY 窗，faceH/chinY 给着色器的身体衰减竖直斜坡
    const Y = cnt ? (0.299 * acc[0] + 0.587 * acc[1] + 0.114 * acc[2]) / cnt / 255 : 0.6;
    const r0 = acc[0] / cnt / 255, g0 = acc[1] / cnt / 255, b0 = acc[2] / cnt / 255;
    const Cr = 0.5 * r0 - 0.418688 * g0 - 0.081312 * b0;
    return [Y, faceH, chin.y, chin.x, Cr];
  });
  return im._skinRefs;
}

function anyColorParams(im) {
  for (const prm of im.params) {
    if (prm.smooth || prm.white || prm.rosy || prm.blemish || prm.eyeGlow || prm.darkCircle || prm.teethWhite) return true;
  }
  return false;
}

function frameOnce() {
  if (app.dirty && app.cur && renderer.imgW) {
    if (app.needRebuild) {
      rebuildAll(app.cur);
      app.needRebuild = false;
    }
    const im = app.cur;
    const needBlur = anyColorParams(im);
    const maxSide = Math.max(app.imgW, app.imgH);
    renderer.render(view.view(), {
      compare: app.compare,
      needBlur,
      radiusBig: Math.max(4, Math.min(16, maxSide / 280)),
      radiusSmall: Math.max(1.5, Math.min(6, maxSide / 900)),
    });
    view.drawOverlay();
    app.dirty = false;
  }
}

function frame() {
  frameOnce();
  requestAnimationFrame(frame);
}

// 参数变化后立即同步重建+渲染（不等 rAF，保证确定性）
function renderNow() {
  if (!app.cur || !renderer.imgW) return;
  app.dirty = true;
  frameOnce();
}

// ---------------------------------------------------------------- 参数变化
function onParam(id, v) {
  if (!app.cur) { toast('请先导入并打开一张图片', true); return; }
  const n = Math.max(1, app.cur.faces.length);
  if (!Array.isArray(app.cur.params) || app.cur.params.length !== n)
    app.cur.params = Array.from({ length: n }, () => defaultParams());
  const idx = Math.min(Math.max(0, app.selectedFace), n - 1);
  app.cur.params[idx][id] = v;
  sliderUI.updateCounts(app.cur.params[idx]);
  refreshChips();
  markParamsDirty();
}

function selectFace(i, refreshSliders = true) {
  app.selectedFace = i;
  if (refreshSliders) syncSlidersFromCurrent();
  else refreshChips();
  app.dirty = true;   // 重画overlay
}

function refreshChips() {
  const box = $('targetChips');
  box.innerHTML = '';
  if (!app.cur || !app.cur.faces.length) {
    box.innerHTML = '<span class="chip none">未识别人脸（皮肤/全身调整仍可用）</span>';
    return;
  }
  app.cur.faces.forEach((f, i) => {
    const chip = document.createElement('span');
    chip.className = 'chip' + (i === app.selectedFace ? ' active' : '');
    const cnt = countNonZero(app.cur.params[i]);
    chip.innerHTML = `脸${i + 1}${cnt ? `<span class="tweak">✦${cnt}</span>` : ''}`;
    chip.addEventListener('click', () => selectFace(i));
    box.appendChild(chip);
  });
}
function countNonZero(prm) {
  let n = 0;
  for (const k in prm) if (prm[k]) n++;
  return n;
}

// ---------------------------------------------------------------- 图片管理
async function importFiles(files) {
  const list = [...files].filter(f => /image\//.test(f.type) || /\.(jpe?g|png|webp|bmp|gif)$/i.test(f.name));
  if (!list.length) return;
  const fd = new FormData();
  for (const f of list) fd.append('files', f, f.name);
  setStatus('上传中…');
  const r = await fetch('/api/upload', { method: 'POST', body: fd });
  const res = await r.json();
  if (!res.ok) { toast('上传失败', true); setStatus('上传失败'); return; }
  // 以服务端列表为准刷新，避免僵尸条目
  const byId = {};
  for (const old of app.images) byId[old.id] = old;
  app.images = res.images.map(im => byId[im.id] || {
    id: im.id, name: im.name, url: '/img/' + im.id,
    ext: '.' + im.file.split('.').pop().toLowerCase(),
    bitmap: null, faces: [], poses: [], params: [], analyzed: false,
  });
  buildStrip();
  setStatus('');
  openImage(app.images[app.images.length - res.added.length]);
}

async function openImage(im) {
  if (!im) return;
  $('spinner').hidden = false;
  try {
    if (!im.bitmap) {
      try {
        im.bitmap = await fetchBitmap(im.url);
      } catch (e) {
        // 图片文件已在服务器上丢失（被外部删除等），从列表里摘掉
        console.error(e);
        await dropMissing(im);
        return;
      }
    }
    if (!im.analyzed) {
      setStatus('识别人脸中…');
      await ensureModels(msg => { $('spinText').textContent = msg; });
      const res = await analyzeImage(im.bitmap);
      im.faces = res.faces;
      im.poses = res.poses || [];
      im.params = res.faces.length ? res.faces.map(() => defaultParams()) : [defaultParams()];
      im.analyzed = true;
      // 之前"套用到所有图片"时暂存的参数：识别完成后自动套用
      if (im.pendingPreset) {
        const pp = im.pendingPreset;
        im.pendingPreset = null;
        applyPresetToImage(im, pp.faces);
        toast(`已自动套用参数到「${im.name}」`);
      }
    }
    // 释放上一张的大图内存
    for (const other of app.images) if (other !== im) other.bitmap = null;
    app.cur = im;
    app.imgW = im.bitmap.width;
    app.imgH = im.bitmap.height;
    $('emptyHint').hidden = true;
    $('btnSave').disabled = false;
    $('btnBatch').disabled = false;
    renderer.setImage(im.bitmap);
    applyCanvasSize();
    app.selectedFace = im.faces.length ? largestFaceIdx(im) : 0;
    syncSlidersFromCurrent();   // 滑条同步到这张脸的参数，并展开已调整的分组
    refreshChips();
    buildStrip();
    view.fit();
    markParamsDirty();
    const pz = im.poses && im.poses.length ? `人体${im.poses.length}` : '未检出人体';
    setStatus(`${app.imgW}×${app.imgH} · ${im.faces.length} 张脸 · ${pz}`);
    if (!im.faces.length) toast('未识别到人脸，可调整全身/皮肤类项目', false);
  } catch (e) {
    console.error(e);
    toast('打开图片失败: ' + e.message, true);
  } finally {
    $('spinner').hidden = true;
  }
}

function buildStrip() {
  const strip = $('strip');
  const host = $('filmstrip');
  const keepScroll = host ? host.scrollLeft : 0;   // 重建时保持滚动位置
  strip.innerHTML = '';
  app.images.forEach((im, i) => {
    const d = document.createElement('div');
    d.className = 'thumb' + (im === app.cur ? ' active' : '');
    const img = document.createElement('img');
    img.src = im.url;
    img.loading = 'lazy';
    img.alt = '';
    // 缩略图 404（原图已被删除）→ 自动从列表中移除该条记录
    img.addEventListener('error', () => dropMissing(im), { once: true });
    const badge = document.createElement('span');
    badge.className = 'badge';
    badge.textContent = im.analyzed && im.faces.length ? im.faces.length + ' 脸' : '';
    const idx = document.createElement('span');
    idx.className = 'idx';
    idx.textContent = i + 1;
    d.append(img, badge, idx);
    d.title = im.name;
    d.addEventListener('click', () => openImage(im));
    strip.appendChild(d);
  });
  if (host) host.scrollLeft = keepScroll;
}

// 关闭当前图片预览，回到空状态
function resetPreview() {
  app.cur = null;
  app.imgW = 0;
  app.imgH = 0;
  if (renderer) renderer.pointCount = 0;
  $('btnSave').disabled = true;
  $('btnBatch').disabled = true;
  $('emptyHint').hidden = false;
  $('zoomInfo').textContent = '';
  refreshChips();
  if (view) view.drawOverlay();
  app.dirty = true;
}

// 移除已失效（文件不存在）的图片记录：本地列表 + 服务端记录
async function dropMissing(im) {
  const i = app.images.indexOf(im);
  if (i < 0) return;                 // 已处理过，避免重复
  app.images.splice(i, 1);
  try {
    await fetch('/api/remove', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: im.id }),
    });
  } catch (e) { /* 服务端稍后启动时 /api/images 会再清一次 */ }
  if (app.cur === im) resetPreview();
  buildStrip();
  setStatus(app.images.length ? `${app.images.length} 张图片` : '就绪');
  toast(`图片文件已不存在，已移除记录: ${im.name}`, true);
}

// ---------------------------------------------------------------- 保存
function canvasDataFromPixels(px) {
  const cv = document.createElement('canvas');
  cv.width = px.w; cv.height = px.h;
  const ctx = cv.getContext('2d');
  const idata = new ImageData(new Uint8ClampedArray(px.data.buffer), px.w, px.h);
  ctx.putImageData(idata, 0, 0);
  return cv;
}

async function saveOne(im, index, total) {
  const label = `${index}/${total} ${im.name}`;
  setProgress(`保存中 ${label}`);
  // 若不是当前图，需要装载
  if (im !== app.cur || renderer.imgW !== im.bitmap.width) {
    if (!im.bitmap) im.bitmap = await fetchBitmap(im.url);
    if (!im.analyzed) {
      await ensureModels();
      const res = await analyzeImage(im.bitmap);
      im.faces = res.faces;
      im.poses = res.poses || [];
      im.params = res.faces.length ? res.faces.map(() => defaultParams()) : [defaultParams()];
      im.analyzed = true;
      if (im.pendingPreset) {
        const pp = im.pendingPreset;
        im.pendingPreset = null;
        applyPresetToImage(im, pp.faces);
      }
    }
    renderer.setImage(im.bitmap);
    app.selectedFace = Math.min(app.selectedFace, Math.max(0, im.faces.length - 1));
    rebuildAll(im);
  }
  const maxSide = Math.max(renderer.imgW, renderer.imgH);
  const px = await renderer.renderFull({
    needBlur: anyColorParams(im),
    radiusBig: Math.max(4, Math.min(16, maxSide / 280)),
    radiusSmall: Math.max(1.5, Math.min(6, maxSide / 900)),
  });
  const cv = canvasDataFromPixels(px);
  const type = im.ext === '.png' ? 'image/png' : 'image/jpeg';
  const blob = await new Promise(res => cv.toBlob(res, type, 0.92));
  const r = await fetch('/api/save', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: im.name + '_修图',
      ext: im.ext === '.png' ? '.png' : '.jpg',
      src: im.id,          // 原图 id：服务端据此把原图 EXIF 元数据写进输出
      data: await new Promise(res => {
        const fr = new FileReader();
        fr.onload = () => res(fr.result);
        fr.readAsDataURL(blob);
      }),
    }),
  });
  const res = await r.json();
  if (!res.ok) throw new Error(res.error || '保存失败');
  return res.path;
}

async function saveCurrent() {
  if (!app.cur) return;
  $('btnSave').disabled = true;
  try {
    const path = await saveOne(app.cur, 1, 1);
    toast('已保存: ' + path);
    setProgress('');
  } catch (e) {
    toast('保存失败: ' + e.message, true);
  } finally {
    $('btnSave').disabled = false;
    // 恢复预览状态
    if (app.cur) { renderer.setImage(app.cur.bitmap); rebuildAll(app.cur); app.dirty = true; }
  }
}

async function saveBatch() {
  if (!app.images.length) return;
  $('btnBatch').disabled = true;
  const errs = [];
  try {
    for (let i = 0; i < app.images.length; i++) {
      const im = app.images[i];
      try {
        const path = await saveOne(im, i + 1, app.images.length);
        setProgress(`已保存 ${i + 1}/${app.images.length}: ${im.name}`);
      } catch (e) {
        errs.push(im.name + ': ' + e.message);
      }
    }
    if (errs.length) toast('部分失败：' + errs.join('；'), true);
    else toast(`批量保存完成，共 ${app.images.length} 张 → output 目录`);
  } finally {
    $('btnBatch').disabled = false;
    setProgress('');
    // 恢复当前图片预览
    if (app.cur) {
      if (!app.cur.bitmap) app.cur.bitmap = await fetchBitmap(app.cur.url);
      renderer.setImage(app.cur.bitmap);
      app.imgW = app.cur.bitmap.width; app.imgH = app.cur.bitmap.height;
      rebuildAll(app.cur);
      app.dirty = true;
    }
  }
}

// ---------------------------------------------------------------- 参数套用
// 保存参数：只保存「当前选中脸」的参数（一张脸一组参数）
function currentPresetData() {
  const prm = (app.cur && app.cur.params[app.selectedFace]) || defaultParams();
  return {
    app: 'myxiuxiu', version: 2, savedAt: Date.now(),
    faceCount: 1, faces: [{ ...prm }],
  };
}

// 兼容旧格式（多脸）与新格式（单脸），统一成参数对象数组
function normalizePreset(data) {
  const src = Array.isArray(data && data.faces) && data.faces.length ? data.faces : [data || {}];
  const norm = [];
  for (const f of src) {
    const p = defaultParams();
    for (const k in p) if (f && typeof f[k] === 'number' && isFinite(f[k])) p[k] = Math.round(f[k]);
    norm.push(p);
  }
  return norm.length ? norm : [defaultParams()];
}

// 套用到某张图：保证 params 与脸数一致（无人脸时也要有 1 组供皮肤/全身参数用）
// 参数组只有一张脸时，本图所有脸都用它；参数组有多张脸时按顺序对应（不足则循环）
function applyPresetToImage(im, norm) {
  const n = Math.max(1, im.faces.length);
  im.params = Array.from({ length: n }, (_, i) => ({ ...norm[i % norm.length] }));
  // 尚未识别人脸的图片：暂存参数，等识别完成后自动套用
  im.pendingPreset = im.analyzed ? null : { faces: norm };
}

// 当前脸参数同步到滑块面板（并展开有调整项的分组）
function syncSlidersFromCurrent() {
  if (!app.cur) return;
  const prm = app.cur.params[app.selectedFace] || defaultParams();
  sliderUI.setParams(prm);
  sliderUI.updateCounts(prm);
  sliderUI.revealNonZero(prm);
  refreshChips();
  markParamsDirty();
}

function applyPresetData(data) {
  const norm = normalizePreset(data);
  const allFaces = $('applyAllFaces').checked;
  const allImages = $('applyAllImages').checked;

  if (allImages) {
    app.images.forEach(im => applyPresetToImage(im, norm));
  } else if (app.cur && allFaces) {
    applyPresetToImage(app.cur, norm);
  } else if (app.cur) {
    // 默认：只套用到当前选中脸，其他脸/其他图不受影响
    const n = Math.max(1, app.cur.faces.length);
    if (!Array.isArray(app.cur.params) || app.cur.params.length !== n)
      app.cur.params = Array.from({ length: n }, () => defaultParams());
    app.selectedFace = Math.min(Math.max(0, app.selectedFace), n - 1);
    app.cur.params[app.selectedFace] = { ...norm[0] };
    app.cur.pendingPreset = null;
  } else {
    toast('请先打开图片', true);
    return;
  }
  syncSlidersFromCurrent();
  const scope = allImages ? `全部 ${app.images.length} 张图片` : (allFaces ? '本图所有脸' : `脸${app.selectedFace + 1}`);
  toast(`参数已套用到${scope}`);
}

async function refreshPresetList(selectName) {
  const r = await fetch('/api/presets');
  const res = await r.json();
  const sel = $('presetSelect');
  const prev = selectName || sel.value;
  sel.innerHTML = '<option value="">— 选择参数组 —</option>';
  for (const p of res.presets) {
    const o = document.createElement('option');
    o.value = p.name;
    o.textContent = `${p.name} (${p.faces}脸)`;
    sel.appendChild(o);
  }
  if (prev && [...sel.options].some(o => o.value === prev)) sel.value = prev;
}

// ---------------------------------------------------------------- 初始化
function canvasSize() {
  const wrap = $('canvasWrap');
  const dpr = window.devicePixelRatio || 1;
  const cw = Math.max(2, wrap.clientWidth);
  const ch = Math.max(2, wrap.clientHeight);
  let w = Math.round(cw * dpr);
  let h = Math.round(ch * dpr);
  const cap = 3.4e6;
  if (w * h > cap) {
    const k = Math.sqrt(cap / (w * h));
    w = Math.round(w * k); h = Math.round(h * k);
  }
  return [w, h, cw, ch];
}

function applyCanvasSize() {
  const cv = $('canvas');
  const [w, h, cw, ch] = canvasSize();
  if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
  renderer.resize(w, h, cw, ch);
}

async function init() {
  statusEl = $('status');
  progressEl = $('progress');
  try {
    renderer = new Renderer($('canvas'));
  } catch (e) {
    toast(e.message, true);
    return;
  }
  view = new ViewController($('canvas'), $('overlay'), app);
  sliderUI = new SliderUI($('sliders'), onParam);
  window.__R = renderer;      // 调试探针
  window.__APP = app;
  window.__viewScale = () => (view ? view.scale : null);

  // 蒙版画布
  maskC1 = document.createElement('canvas');
  maskC2 = document.createElement('canvas');
  maskC3 = document.createElement('canvas');
  window.__maskC1 = maskC1;
  window.__maskC2 = maskC2;
  window.__maskC3 = maskC3;

  // 顶部按钮
  $('btnImport').addEventListener('click', () => $('fileInput').click());
  $('fileInput').addEventListener('change', e => {
    importFiles(e.target.files);
    e.target.value = '';
  });
  $('btnSave').addEventListener('click', saveCurrent);
  $('btnBatch').addEventListener('click', saveBatch);
  $('btnClear').addEventListener('click', async () => {
    if (!app.images.length) return;
    if (!confirm('清除图片列表？未保存的调整将丢失。')) return;
    await fetch('/api/clear', { method: 'POST' });
    app.images = [];
    resetPreview();
    buildStrip();
    setStatus('就绪');
    toast('已清除图片列表');
  });
  $('btnFit').addEventListener('click', () => view.fit());
  $('btnOne').addEventListener('click', () => view.toOne());
  const cmp = $('btnCompare');
  cmp.addEventListener('pointerdown', () => { app.compare = true; app.dirty = true; });
  window.addEventListener('pointerup', () => { if (app.compare) { app.compare = false; app.dirty = true; } });

  // 参数重置
  $('btnResetFace').addEventListener('click', () => {
    if (!app.cur) return;
    app.cur.params[app.selectedFace] = defaultParams();
    sliderUI.setParams(app.cur.params[app.selectedFace]);
    sliderUI.updateCounts(app.cur.params[app.selectedFace]);
    refreshChips();
    markParamsDirty();
  });
  $('btnResetAll').addEventListener('click', () => {
    for (const im of app.images) if (im.analyzed) im.params = im.faces.map(() => defaultParams());
    if (app.cur) {
      sliderUI.setParams(app.cur.params[app.selectedFace] || defaultParams());
      sliderUI.updateCounts(app.cur.params[app.selectedFace] || {});
      refreshChips();
    }
    markParamsDirty();
  });

  // 预设
  $('btnSavePreset').addEventListener('click', async () => {
    if (!app.cur) { toast('请先打开图片', true); return; }
    const def = `${app.cur.name} 脸${app.selectedFace + 1}`;
    const name = prompt('参数组名称（保存当前选中脸的参数）：', def);
    if (!name) return;
    const r = await fetch('/api/preset/save', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, data: currentPresetData() }),
    });
    const res = await r.json();
    if (res.ok) {
      toast(`已保存「${res.name}」，换图选中脸后点「套用」即可`);
      refreshPresetList(res.name);
    }
    else toast('保存失败', true);
  });
  async function applySelectedPreset() {
    const name = $('presetSelect').value;
    if (!name) { toast('请先选择参数组', true); return; }
    const r = await fetch('/api/preset/' + encodeURIComponent(name));
    if (!r.ok) { toast('读取参数组失败', true); return; }
    applyPresetData(await r.json());
  }
  $('btnApplyPreset').addEventListener('click', applySelectedPreset);
  // 在下拉框上双击 = 直接套用当前选中的参数组
  $('presetSelect').addEventListener('dblclick', applySelectedPreset);
  $('btnDelPreset').addEventListener('click', async () => {
    const name = $('presetSelect').value;
    if (!name) return;
    if (!confirm(`删除参数组「${name}」？`)) return;
    await fetch('/api/preset/' + encodeURIComponent(name), { method: 'DELETE' });
    refreshPresetList();
  });
  $('btnExportPreset').addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(currentPresetData(), null, 1)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = app.cur ? `美颜参数_${app.cur.name}_脸${app.selectedFace + 1}.json` : '美颜参数.json';
    a.click();
    URL.revokeObjectURL(a.href);
  });
  $('btnImportPreset').addEventListener('click', () => $('presetFile').click());
  $('presetFile').addEventListener('change', async e => {
    const f = e.target.files[0];
    e.target.value = '';
    if (!f) return;
    try {
      applyPresetData(JSON.parse(await f.text()));
    } catch (err) {
      toast('参数文件格式错误', true);
    }
  });

  // 拖拽导入
  const wrap = $('canvasWrap');
  let dragCnt = 0;
  window.addEventListener('dragenter', e => { e.preventDefault(); dragCnt++; $('dropHint')?.classList.add('show'); });
  window.addEventListener('dragleave', e => { dragCnt--; if (dragCnt <= 0) $('dropHint')?.classList.remove('show'); });
  window.addEventListener('dragover', e => e.preventDefault());
  window.addEventListener('drop', e => {
    e.preventDefault();
    dragCnt = 0;
    $('dropHint')?.classList.remove('show');
    if (e.dataTransfer.files.length) importFiles(e.dataTransfer.files);
  });
  // 粘贴导入
  window.addEventListener('paste', e => {
    const files = [...(e.clipboardData?.files || [])];
    if (files.length) importFiles(files);
  });

  // 阻止中键滚动
  window.addEventListener('mousedown', e => { if (e.button === 1) e.preventDefault(); });

  // 底部缩略图栏：鼠标滚轮上下滚动 → 左右滑动图片列表
  $('filmstrip').addEventListener('wheel', e => {
    const el = e.currentTarget;
    const max = el.scrollWidth - el.clientWidth;
    if (max <= 1) return;                      // 列表未超出宽度，无需滚动
    // deltaMode: 0=像素 1=行(Firefox) 2=页
    const unit = e.deltaMode === 1 ? 40 : (e.deltaMode === 2 ? el.clientWidth : 1);
    // 竖向滚轮取 deltaY，横向滚轮/触控板取 deltaX
    const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    if (!d) return;
    e.preventDefault();
    el.scrollLeft = Math.max(0, Math.min(max, el.scrollLeft + d * unit * 1.2));
  }, { passive: false });

  // 恢复图片列表
  try {
    const r = await fetch('/api/images');
    const res = await r.json();
    for (const im of res.images) {
      app.images.push({
        id: im.id, name: im.name, url: '/img/' + im.id,
        ext: '.' + im.file.split('.').pop().toLowerCase(),
        bitmap: null, faces: [], poses: [], params: [], analyzed: false,
      });
    }
    buildStrip();
    if (res.lan && res.lan.length) {
      $('serverUrls').textContent = res.lan.map(ip => `http://${ip}:${res.port}`).join('  ');
      $('serverUrls').title = `图片缓存: ${res.storage?.uploads || ''}\n保存位置: ${res.storage?.output || ''}`;
    }
  } catch (e) { /* ignore */ }
  refreshPresetList();
  setInterval(refreshPresetList, 30000);

  frame();
  setStatus('就绪');
}

// app 视图回调（ViewController 调用）
app.onviewchange = () => {
  app.dirty = true;
  const z = $('zoomInfo');
  if (z) {
    const pct = Math.round(view.scale * 100);
    const tag = Math.abs(view.scale - view.fitScale) < 0.01 ? '适应窗口' : (Math.abs(view.scale - 1) < 0.01 ? '1:1' : '');
    z.textContent = `${pct}%${tag ? ' · ' + tag : ''}`;
    $('btnFit').classList.toggle('active', tag === '适应窗口');
    $('btnOne').classList.toggle('active', tag === '1:1');
  }
};
app.onresize = () => {
  if (!renderer) return;
  applyCanvasSize();
  app.dirty = true;
};
app.clickFace = (x, y) => {
  if (!app.cur || !app.cur.faces.length) return;
  let best = -1, bestA = Infinity;
  app.cur.faces.forEach((f, i) => {
    const b = f.box;
    if (x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h) {
      const a = b.w * b.h;
      if (a < bestA) { bestA = a; best = i; }
    }
  });
  if (best >= 0) selectFace(best);
  else view.drawOverlay();
};

init();
