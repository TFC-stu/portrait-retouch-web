// 核心：把滑块参数换算成 控制点位移场(splat) + 区域蒙版多边形
// 所有调整都是在关键点位置放置 {x,y,dx,dy,r} 控制点：
//   像素在控制点半径 r 内按平滑核加权获得位移 (dx,dy)，多个控制点线性叠加互不干扰。
import {
  IDX, OVAL, EYE_A, EYE_B, IRIS_A, IRIS_B,
  BROW_A_UP, BROW_A_LO, BROW_B_UP, BROW_B_LO,
  MOUTH_OUTER, MOUTH_INNER, CORNER_A, CORNER_B, ALL_FEATURES, POSE,
} from './landmarks.js';

const D2R = Math.PI / 180;

function dist(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }
function mid(a, b, t = 0.5) { return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }; }
function lerpPt(a, b, t) { return mid(a, b, t); }

class Builder {
  constructor() { this.groups = [[]]; this.gi = 0; this.pivot = null; this._auto = null; this._autoDone = false; }
  group() { this.groups.push([]); this.gi++; this._autoDone = false; }   // 开始一个新参数的控制点组
  autoPin(fn) { this._auto = fn; this._autoDone = false; }   // 组内自动钉住（参数间互不干扰的关键）
  basePins(fn) { this._base = fn; }   // 常驻软保护：附加到每个产生位移的组
  skipBase(v) { this._skip = v; }   // 临时豁免常驻保护（自带保护的组用）
  // 坐标系转换：push 的坐标/位移在脸局部坐标系（跟随脸倾斜角），转回图像坐标系
  setFrame(pivot, ang) { this.pivot = pivot; this.cs = Math.cos(ang); this.sn = Math.sin(ang); }
  push(p, dx, dy, r, w = 2) {
    if (r <= 0.5) return;
    if ((this._auto || (this._base && !this._skip)) && !this._autoDone && (dx || dy)) {   // 本组第一个有效位移：先附加钉住/软保护
      this._autoDone = true;
      const fa = this._auto, fb = this._base;
      this._auto = null; this._base = null;
      if (fb) fb();
      if (fa) fa();
      this._auto = fa; this._base = fb;
    }
    let px = p.x, py = p.y;
    if (this.pivot) {
      const ox = p.x - this.pivot.x, oy = p.y - this.pivot.y;
      px = this.pivot.x + ox * this.cs - oy * this.sn;
      py = this.pivot.y + ox * this.sn + oy * this.cs;
      const ndx = dx * this.cs - dy * this.sn, ndy = dx * this.sn + dy * this.cs;
      dx = ndx; dy = ndy;
    }
    const cap = r * 0.55;                     // 位移不超过核半径的55%，防止拉丝
    dx = Math.max(-cap, Math.min(cap, dx));
    dy = Math.max(-cap, Math.min(cap, dy));
    this.groups[this.gi].push(px, py, dx, dy, r, w);
  }
  pushPin(p, r, w = 2) { this.push(p, 0, 0, r, w); }   // 零位移锚点：把附近区域“钉住”
  rot(p, c, th, r, w = 2) {
    const ox = p.x - c.x, oy = p.y - c.y;
    const cs = Math.cos(th), sn = Math.sin(th);
    this.push(p, ox * cs - oy * sn - ox, ox * sn + oy * cs - oy, r, w);
  }
  scale(p, c, kx, ky, r, w = 2) {
    this.push(p, (p.x - c.x) * kx, (p.y - c.y) * ky, r, w);
  }
}

function avg(arr) { let x = 0, y = 0; for (const p of arr) { x += p.x; y += p.y; } return { x: x / arr.length, y: y / arr.length }; }

// ---------------------------------------------------------------- 面部调整
// face: {lm, box}, prm: 参数对象, out: {pts:[], masks:{}}
export function buildFaceOps(face, prm, out, shY, others) {
  const PR = i => face.lm[i];
  // ===== 脸部坐标系：x轴 = 双眼外眼角连线方向，跟随脸的倾斜角度 =====
  const ROLL = Math.atan2(PR(IDX.eyeBRight).y - PR(IDX.eyeALeft).y, PR(IDX.eyeBRight).x - PR(IDX.eyeALeft).x);
  const csR = Math.cos(ROLL), snR = Math.sin(ROLL);
  const fc0 = {
    x: (PR(IDX.cheekL).x + PR(IDX.cheekR).x) / 2,
    y: (PR(IDX.headTop).y + PR(IDX.chin).y) / 2,
  };
  const toLocal = q => {
    const ox = q.x - fc0.x, oy = q.y - fc0.y;
    return { x: fc0.x + ox * csR + oy * snR, y: fc0.y - ox * snR + oy * csR, z: q.z };
  };
  const P = i => toLocal(PR(i));
  const chin = P(IDX.chin), headTop = P(IDX.headTop);
  const faceH = dist(headTop, chin);
  const faceW = Math.max(8, dist(P(IDX.cheekL), P(IDX.cheekR)));
  const fc = { x: (P(IDX.cheekL).x + P(IDX.cheekR).x) / 2, y: (headTop.y + chin.y) / 2 };
  const eyeLineY = (P(IDX.eyeATop).y + P(IDX.eyeBTop).y) / 2;
  const b = new Builder();
  b.setFrame(fc0, ROLL);   // 控制点与位移随脸的角度旋转回图像坐标
  b.basePins(() => {
    // 颈肩/胸前轮廓连接处保护：按实际肩线自适应（短脖子同样有效），权重渐增=过渡自然
    const rawNeck = (typeof shY === 'number' && isFinite(shY)) ? shY - chin.y : faceH * 0.35;
    // 颈肩保护环的起点至少离下巴 0.32脸高：肩线贴脸（披风领口被当肩/短脖子）时
    // 环会从下巴下方 0.07脸高 就开始钉，把下巴尖连同下颌缘一起钉死 → 调下巴类参数
    // 下巴尖不动、轮廓被拧（_BNT5498 红发人 pose 肩线离下巴仅 107px）
    const neckH = Math.max(faceH * 0.32, Math.min(faceH * 0.95, rawNeck));
    const rings = [[0.45, 6], [0.62, 25], [0.85, 70], [1.15, 110], [1.55, 110]];
    for (const [t, w] of rings) {
      for (const dx of [-0.95, -0.6, -0.28, 0, 0.28, 0.6, 0.95]) {
        b.pushPin({ x: fc.x + faceW * dx, y: chin.y + neckH * t }, faceW * 0.26, w);
      }
    }
    // 群像保护：其他人的头/颈/肩整块冻结（本脸调整绝不拖动旁边人的轮廓）
    for (const o of (others || [])) {
      const oc = toLocal(o.chin), oh = toLocal(o.headTop);
      const oFaceH = Math.max(20, dist(oh, oc));
      const oNeck = (typeof o.shY === 'number' && isFinite(o.shY))
        ? Math.max(oFaceH * 0.16, Math.min(oFaceH * 0.95, o.shY - o.chin.y)) : oFaceH * 0.35;
      for (const t of [-1.0, -0.55, -0.15, 0.35, 0.72, 1.0, 1.35]) {
        for (const dx of [-0.6, 0, 0.6]) {
          b.pushPin({ x: oc.x + o.faceW * dx, y: oc.y + oNeck * t }, o.faceW * 0.5, 60);
        }
      }
    }
  });

  // 派生参考点
  const templeA = lerpPt(P(IDX.eyeALeft), P(IDX.cheekL), 0.68);
  const templeB = lerpPt(P(IDX.eyeBRight), P(IDX.cheekR), 0.68);
  const cheekA = lerpPt(P(IDX.eyeABottom), P(IDX.cheekL), 0.72);
  const cheekB = lerpPt(P(IDX.eyeBBottom), P(IDX.cheekR), 0.72);
  const ecA = avg(EYE_A.map(P)), ecB = avg(EYE_B.map(P));
  const eyeWA = dist(P(IDX.eyeALeft), P(IDX.eyeARight));
  const eyeWB = dist(P(IDX.eyeBLeft), P(IDX.eyeBRight));
  const eyeHA = Math.max(2, dist(P(IDX.eyeATop), P(IDX.eyeABottom)));
  const eyeHB = Math.max(2, dist(P(IDX.eyeBTop), P(IDX.eyeBBottom)));
  const mouthC = mid(P(IDX.mouthL), P(IDX.mouthR));
  const mouthW = dist(P(IDX.mouthL), P(IDX.mouthR));
  const mouthH = Math.max(2, P(IDX.mouthBottom).y - P(IDX.mouthTop).y);
  const philtrumH = Math.max(2, P(IDX.mouthTop).y - P(IDX.noseBottom).y);
  const noseTip = P(IDX.noseTip);
  const noseHalfW = (eyeWA + eyeWB) * 0.26;
  const browMidA = mid(P(BROW_A_UP[2]), P(BROW_A_LO[2]));
  const browMidB = mid(P(BROW_B_UP[2]), P(BROW_B_LO[2]));
  const browWA = dist(P(BROW_A_UP[0]), P(BROW_A_UP[4]));
  const browWB = dist(P(BROW_B_UP[0]), P(BROW_B_UP[4]));
  const browHA = Math.max(2, dist(P(BROW_A_UP[2]), P(BROW_A_LO[2])));
  const browHB = Math.max(2, dist(P(BROW_B_UP[2]), P(BROW_B_LO[2])));
  const alarA = { x: noseTip.x - noseHalfW, y: P(IDX.noseBottom).y };
  const alarB = { x: noseTip.x + noseHalfW, y: P(IDX.noseBottom).y };
  const foreheadH = Math.max(2, browMidA.y - headTop.y);

  // 头发/外围固定锚（钉住脸部边界以外的区域）
  const pinRing = (r) => { for (const i of OVAL) b.pushPin(P(i), r, 4); };
  const pinSides = (r) => {  // 脸两侧（头发区）钉住
    for (const t of [0.35, 0.55, 0.75]) {
      b.pushPin({ x: P(IDX.cheekL).x - faceW * 0.22, y: P(IDX.headTop).y + (chin.y - P(IDX.headTop).y) * t }, r, 4);
      b.pushPin({ x: P(IDX.cheekR).x + faceW * 0.22, y: P(IDX.headTop).y + (chin.y - P(IDX.headTop).y) * t }, r, 4);
    }
  };
  const pinEyes = (k = 0.85) => {  // 双眼强钉住（调整时眼睛绝不动）
    for (const i of [...EYE_A, ...IRIS_A]) b.pushPin(P(i), eyeWA * k, 22);
    for (const i of [...EYE_B, ...IRIS_B]) b.pushPin(P(i), eyeWB * k, 22);
  };
  const pinBrows = (k = 0.45) => {
    for (const i of [...BROW_A_UP, ...BROW_A_LO, ...BROW_B_UP, ...BROW_B_LO]) b.pushPin(P(i), browWA * k, 10);
  };
  const pinMouth = (k = 0.45) => {
    for (const i of [...MOUTH_OUTER, ...MOUTH_INNER]) b.pushPin(P(i), mouthW * k, 15);
  };
  const pinNose = (k = 0.9) => {
    for (const i of [1, 2, 5, 6, 168, 98, 327, 195, 197]) b.pushPin(P(i), noseHalfW * k, 40);
  };
  const pinHair = (r, w = 4) => {  // 头发/发际线以上钉住（只让脸动）
    for (const i of OVAL) { const p = P(i); if (p.y < headTop.y + foreheadH * 0.55) b.pushPin(p, r, w); }
    pinSides(r);
  };
  const pinIris = (w = 80) => {   // 瞳孔钉住（眼睑类调整不带动瞳孔）；紧致半径不压下眼睑
    for (const i of IRIS_A) b.pushPin(P(i), eyeHA * 0.35, w);
    for (const i of IRIS_B) b.pushPin(P(i), eyeHB * 0.35, w);
  };
  const pinEyesStrict = (w = 80) => {   // 整个眼球钉住（眉毛调整不带动眼睛）；半径不到眉毛
    for (const i of [...EYE_A, ...IRIS_A]) b.pushPin(P(i), eyeWA * 0.55, w);
    for (const i of [...EYE_B, ...IRIS_B]) b.pushPin(P(i), eyeWB * 0.55, w);
  };
  const pinBrowsStrict = (w = 80) => {   // 眉毛钉住（眼睛调整不带动眉毛）；半径不到眼皮
    for (const i of [...BROW_A_UP, ...BROW_A_LO]) b.pushPin(P(i), browHA * 0.7, w);
    for (const i of [...BROW_B_UP, ...BROW_B_LO]) b.pushPin(P(i), browHB * 0.7, w);
  };

  const v = id => prm[id] | 0;
  const amt = id => v(id) / 100;

  // ================================================== 3D重塑
  {
    const czAll = (() => { let t = 0, n = 0; for (const i of ALL_FEATURES) { t += P(i).z || 0; n++; } return t / Math.max(1, n); })();
    const faceAnchors = [...new Set(ALL_FEATURES)].filter(i => P(i).y >= headTop.y + foreheadH * 0.55);
    const neckY = chin.y + faceH * 0.22;   // 脖子轴心（转头/点头绕脖子转）
    const pinNeck = (r, w) => { b.pushPin(chin, r, w); b.pushPin({ x: fc.x, y: chin.y + faceH * 0.12 }, r, w); };
    b.group(); if (v('r3dPitch')) { // +往下看 / -仰头：绕脖子水平轴俯仰旋转（z视差+投影压缩），头发不动
      const phi = -amt('r3dPitch') * 15 * D2R;
      const cs = Math.cos(phi), sn = Math.sin(phi);
      const list = [];
      for (const i of faceAnchors) {
        const q = P(i);
        const y = q.y - neckY;
        const v2 = (q.y - eyeLineY) / (faceH * 0.9);
        const z = (czAll - (q.z || 0)) * 1.8 - 0.22 * faceH * v2 * v2;
        list.push({ p: q, dy: y * cs - z * sn - y });
      }
      const meanDy = list.reduce((a, q2) => a + q2.dy, 0) / Math.max(1, list.length);
      for (const q2 of list) b.push(q2.p, 0, q2.dy - meanDy, faceW * 0.5, 2.5);
      pinHair(faceW * 0.28, 10);
      pinNeck(faceW * 0.22, 12);
    }
    b.group(); if (v('r3dYaw')) { // +向右转(旁观者) / -向左转：绕脖子垂直轴旋转，近侧展开远侧压缩，下巴处渐止
      const th = amt('r3dYaw') * 15 * D2R;
      const cs = Math.cos(th), sn = Math.sin(th);
      const list = [];
      for (const i of faceAnchors) {
        const q = P(i);
        const x = q.x - fc.x;
        const u = x / (faceW / 2);
        const z = (czAll - (q.z || 0)) * 1.8 - 0.30 * faceW * u * u;
        // 高度衰减：越靠近脖子（下巴）位移越小，符合绕脖子转
        const t2 = Math.max(0, Math.min(1, (q.y - eyeLineY) / Math.max(2, chin.y - eyeLineY)));
        const fade = 1 - 0.55 * t2;
        list.push({ p: q, dx: (x * cs + z * sn - x) * fade });
      }
      const meanDx = list.reduce((a, q2) => a + q2.dx, 0) / Math.max(1, list.length);
      for (const q2 of list) b.push(q2.p, q2.dx - meanDx, 0, faceW * 0.5, 2.5);
      pinHair(faceW * 0.28, 10);
      pinNeck(faceW * 0.22, 12);
    }
  }
  b.group(); if (v('r3dRoll')) { // 倾斜：整张脸以脖子为圆心刚性整体转动，不扭曲
    const th = amt('r3dRoll') * 8 * D2R;
    const pivot = { x: fc.x, y: chin.y + faceH * 0.22 };   // 脖子为圆心
    for (let i = 0; i < face.lm.length; i++) {
      const q = P(i);
      if (q.y < headTop.y + foreheadH * 0.55) continue;    // 头发区不转
      b.rot(q, pivot, th, faceW * 0.35, 6);                 // 密集锚点保证刚性
    }
    pinHair(faceW * 0.28, 10);
    b.pushPin({ x: pivot.x, y: pivot.y }, faceW * 0.25, 12);  // 脖子固定
  }
  b.group(); if (v('crown')) { // 颅顶 +向上：额头上方整个头发块整体移动（向上时覆盖背景，向下时用背景补空）
    const dy = -amt('crown') * 0.07 * faceH;
    for (const i of OVAL) { const q = P(i); if (q.y < headTop.y + foreheadH * 0.55) b.push(q, 0, dy, faceW * 0.55, 2.5); }
    // 头顶上方的头发/背景区域锚点（把头发块整体带起来）
    for (const k of [-0.7, -0.35, 0, 0.35, 0.7]) {
      b.push({ x: fc.x + k * faceW * 0.55, y: headTop.y - faceH * 0.18 }, 0, dy, faceW * 0.5, 2.5);
    }
    pinEyes(0.9);
    pinBrows(0.5);
  }
  b.group(); if (v('forehead')) { // 额头 +缩瘪（发际线下压/饱满外扩），眼睛不动
    const dy = amt('forehead') * 0.04 * faceH;
    const yLine = headTop.y + foreheadH * 0.5;
    for (const i of OVAL) { const p = P(i); if (p.y < yLine) b.push(p, 0, dy, faceW * 0.42); }
    for (const i of OVAL) {
      const p = P(i);
      if (p.y < yLine) b.push(mid(p, browMidA, 0.55), 0, dy * 0.55, faceW * 0.32);
    }
    pinEyes(0.9);
    pinBrows(0.5);
    pinSides(faceW * 0.3);
  }
  b.group(); if (v('midface')) { // 中庭 +上移：整个下半张脸（鼻、嘴、下巴、脸颊）整体移动，五官相对位置不变，眼睛不动
    const D = -amt('midface') * 0.033 * faceH;
    for (const i of new Set([...OVAL, ...MOUTH_OUTER, ...MOUTH_INNER, 1, 2, 5, 6, 98, 327, 195, 197])) {
      const p = P(i);
      if (p.y > eyeLineY + eyeHA * 0.35) b.push(p, 0, D, faceW * 0.5);
    }
    pinEyes(0.9);
    pinHair(faceW * 0.35);
    b.pushPin({ x: fc.x, y: chin.y + faceH * 0.3 }, faceW * 0.5);   // 脖子不跟随
  }
  b.group(); if (v('philtrum')) { // 人中 +上移：鼻底到下巴（嘴、下巴、下颌）整体移动，鼻子不动
    const D = -amt('philtrum') * 0.04 * faceH;
    for (const i of new Set([...OVAL, ...MOUTH_OUTER, ...MOUTH_INNER])) {
      const p = P(i);
      if (p.y > P(IDX.mouthTop).y - 3) b.push(p, 0, D, faceW * 0.28, 1.0);
    }
    pinNose(0.9);
    pinEyes(0.9);
    b.pushPin({ x: fc.x, y: chin.y + faceH * 0.3 }, faceW * 0.5);
  }
  b.group(); if (v('lowerjaw')) { // 下庭：脸颊轮廓整体 +向上向内收缩 / -向下向外扩张
    const dx0 = amt('lowerjaw') * 0.045 * faceW, dy0 = -amt('lowerjaw') * 0.028 * faceH;
    for (const i of OVAL) {
      const p = P(i);
      if (p.y > mouthC.y + mouthH * 0.3) {
        b.push(p, -Math.sign(p.x - fc.x) * dx0, dy0, faceW * 0.32);
      }
    }
    pinEyes(0.9);
    pinBrows(0.5);
    pinMouth(0.5);
  }
  b.group(); if (v('shortface')) { // 短脸：眼睛底下到下巴底整脸均匀竖向缩放；只到脖子中端，衣领绝不动
    const k = -amt('shortface') * 0.11;
    const eyeSet = new Set([...EYE_A, ...EYE_B, ...IRIS_A, ...IRIS_B]);
    const yEnd = chin.y + faceH * 0.12;
    for (let i2 = 0; i2 < face.lm.length; i2++) {
      const q = P(i2);
      if (q.y > eyeLineY && q.y < yEnd && !eyeSet.has(i2)) b.push(q, 0, (q.y - eyeLineY) * k, faceW * 0.26, 6);
    }
    // 脖子中端以下钉住（衣领不跟随）
    for (const t of [0.35, 0.55, 0.85]) {
      b.pushPin({ x: fc.x, y: chin.y + faceH * t }, faceW * 0.42, 12);
      b.pushPin({ x: fc.x - faceW * 0.35, y: chin.y + faceH * t }, faceW * 0.42, 12);
      b.pushPin({ x: fc.x + faceW * 0.35, y: chin.y + faceH * t }, faceW * 0.42, 12);
    }
    pinEyes(0.9);
    pinBrows(0.5);
    pinHair(faceW * 0.3);
    b.pushPin({ x: fc.x, y: chin.y + faceH * 0.35 }, faceW * 0.5);
  }

  // ================================================== 脸型
  b.group(); if (v('faceWidth')) { // 脸宽 +变窄（横向缩放，范围减半，头发/背景不动）
    const s = -amt('faceWidth') * 0.10;   // ±10%
    for (const i of new Set([...OVAL, ...MOUTH_OUTER, 1, 2, 6, 168])) {
      const p = P(i);
      if (p.y > headTop.y + foreheadH * 0.3) b.push(p, (p.x - fc.x) * s, 0, faceW * 0.45);
    }
    for (const i of [...BROW_A_UP, ...BROW_A_LO, ...BROW_B_UP, ...BROW_B_LO]) {
      const p = P(i); b.push(p, (p.x - fc.x) * s * 0.8, 0, faceW * 0.4);
    }
    for (const i of OVAL) { const p = P(i); if (p.y <= headTop.y + foreheadH * 0.3) b.pushPin(p, faceW * 0.4); }
    pinSides(faceW * 0.4);
  }
  b.group(); if (v('smallFace')) { // 小脸 +收缩：耳朵以下整体内收，上侧收得少、下侧收得多（轮廓自然圆滑）
    const s = -amt('smallFace') * 0.18;
    const yLine = eyeLineY + faceH * 0.18;
    const span = Math.max(2, chin.y - yLine);
    for (const i of OVAL) {
      const p = P(i);
      if (p.y > yLine) {
        const t = Math.min(1, (p.y - yLine) / span);
        const w = 0.45 + 0.55 * t;              // 上侧 45% 力度 → 下侧 100%
        b.push(p, (p.x - fc.x) * s * w, (p.y - yLine) * s * 0.4 * w, faceW * 0.45);
      }
    }
    for (const i of MOUTH_OUTER) {
      const p = P(i);
      const t = Math.min(1, (p.y - yLine) / span);
      const w = 0.45 + 0.55 * t;
      b.push(p, (p.x - fc.x) * s * w, (p.y - yLine) * s * 0.4 * w, faceW * 0.4);
    }
    pinEyes(0.9);
    pinBrows(0.5);
    pinHair(faceW * 0.3);
  }
  b.group(); if (v('temple')) { // 太阳穴 +饱满：位于眼睛等高的脸侧位置，眼睛不动
    const D = amt('temple') * 0.032 * faceW;
    const templeY = eyeLineY;                      // 与眼睛等高
    const tx = faceW * 0.40;
    b.push({ x: fc.x - tx, y: templeY }, -D, 0, faceW * 0.28);
    b.push({ x: fc.x + tx, y: templeY }, D, 0, faceW * 0.28);
    pinEyes(0.9);
    pinBrows(0.5);
  }
  b.group(); if (v('cheekbone')) { // 颧骨 +平滑：前脸两侧颧骨突起位置（眼下与鼻中段之间），眼睛不动
    const D = amt('cheekbone') * 0.030 * faceW;
    const cbY = eyeLineY + (P(IDX.noseBottom).y - eyeLineY) * 0.55;   // 颧骨突起高度
    const cx2 = faceW * 0.43;
    b.push({ x: fc.x - cx2, y: cbY }, D, 0, faceW * 0.30);   // +平滑=向内收
    b.push({ x: fc.x + cx2, y: cbY }, -D, 0, faceW * 0.30);
    pinEyes(0.9);
    pinBrows(0.5);
  }
  b.group(); if (v('chinLen')) { // 下巴长短 +缩短：只动下巴区域，嘴巴完全不动
    const D = -amt('chinLen') * 0.11 * faceH;
    const yLine = mouthC.y + mouthH * 0.5;
    for (const i of OVAL) { const p = P(i); if (p.y > yLine) b.push(p, 0, D * ((p.y - yLine) / Math.max(2, chin.y - yLine) + 0.4), faceW * 0.24); }
    for (const i of [...MOUTH_OUTER, ...MOUTH_INNER]) b.pushPin(P(i), mouthW * 0.55);
    pinEyes(0.9);
  }
  b.group(); b.skipBase(true); if (v('dblChin')) { // 去双下巴 +把下巴-脖子之间多出的一圈褶皱纵向压窄（下巴尖、嘴、下颌缘、脖子都不动）
    // 双下巴 = 下颌缘下方与下巴弧基本平行多出的一圈赘肉褶皱。做法：沿下颌弧（耳下→下巴→耳下）
    // 铺多层控制点，把褶皱带的皮肤向上“卷”向下颌缘，而下颌缘本身与脖子两端钉住不动，
    // 于是下巴到脖子的纵向距离被压缩、褶皱圈变窄，下巴看起来只剩正常的一层。
    const D = -amt('dblChin') * 0.075 * faceH;         // +收缩赘肉圈 / -松弛外扩
    const CHAIN = [361, 288, 397, 365, 379, 378, 400, 377, 152, 148, 176, 149, 150, 136, 172, 58, 132];
    const pts = CHAIN.map(P);
    const cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + dist(pts[i], pts[i - 1]));
    const tot = cum[cum.length - 1] || 1;
    const rawNeck = (typeof shY === 'number' && isFinite(shY)) ? shY - chin.y : faceH * 0.35;
    const nH = Math.max(faceH * 0.22, Math.min(faceH * 0.85, rawNeck));
    const yAnchor = chin.y + Math.max(faceH * 0.28, Math.min(faceH * 0.42, nH * 0.9));   // 脖子固定线
    const ss = x => { const c = x < 0 ? 0 : (x > 1 ? 1 : x); return c * c * (3 - 2 * c); };
    // [深度(相对脸高), 力度系数, 权重]：下颌缘钉住 → 褶皱带峰值上提 → 越往下回落
    const LAYERS = [[0.00, 0, 4], [0.04, 0, 3], [0.09, 0.45, 2], [0.14, 1.0, 2], [0.20, 0.85, 2], [0.27, 0.45, 2]];
    const PIN_R = faceW * 0.09;                       // 下颌缘钉住的半径（脸型不变，覆盖采样间距避免锯齿）
    const RES = 32;                                   // 沿下颌弧等距重采样（密度均匀，避免局部过强/过弱）
    for (let k = 0; k <= RES; k++) {
      const s = (k / RES) * tot, t = s / tot;
      let i = 1; while (i < cum.length - 1 && cum[i] < s) i++;
      const fr = (s - cum[i - 1]) / Math.max(1e-6, cum[i] - cum[i - 1]);
      const p = {
        x: pts[i - 1].x + (pts[i].x - pts[i - 1].x) * fr,
        y: pts[i - 1].y + (pts[i].y - pts[i - 1].y) * fr,
      };
      const hw = t <= 0.5 ? ss(t / 0.32) : ss((1 - t) / 0.32);   // 耳下渐隐，下巴正下方最强
      if (hw <= 0.01) continue;
      for (const [kd, kw, wgt] of LAYERS) {
        const q = { x: p.x, y: p.y + faceH * kd };
        if (kw === 0) b.pushPin(q, PIN_R, wgt);                  // 下颌缘本身不动（脸型不变）
        else b.push(q, 0, D * kw * hw, faceW * 0.15, wgt);
      }
      b.pushPin({ x: p.x, y: yAnchor }, faceW * 0.12, 4);        // 脖子/衣领不动
    }
    b.pushPin(chin, faceW * 0.16, 14);                           // 下巴尖不动
    for (const i of MOUTH_OUTER) b.pushPin(P(i), mouthW * 0.5, 10);   // 嘴不动
    pinEyes(0.9);
  }
  b.skipBase(false);
  b.group(); if (v('pointChin')) { // 尖下巴 +下巴尖两侧轮廓内收变尖 / -外扩变方（下巴尖不移动）
    const D = amt('pointChin') * 0.05 * faceW;
    for (const i of OVAL) {
      const q = P(i);
      const dd = dist(q, chin);
      if (dd < faceW * 0.20 && Math.abs(q.x - chin.x) > faceW * 0.012) {   // 只动下巴最尖的顶端区域
        const tUp = Math.min(1, Math.max(0, (chin.y - q.y) / (faceH * 0.10)));  // 0=尖端高度 1=上方
        const w2 = 0.50 + 0.50 * tUp;             // 上侧多收、下侧少收：与脸颊自然过渡
        b.push(q, -Math.sign(q.x - chin.x) * D * w2, 0, faceW * 0.15, 2);
      }
    }
    b.pushPin(chin, faceW * 0.12, 12);          // 下巴尖端固定不移
  }
  b.group(); if (v('vFace')) { // V脸 +变尖：脸颊轮廓（含下巴）内收/外扩，不缩放整脸，五官不动
    const D = amt('vFace') * 0.05 * faceW;
    for (const i of OVAL) {
      const p = P(i);
      if (p.y > mouthC.y - faceH * 0.10 && p.y < chin.y + faceH * 0.12 && Math.abs(p.x - fc.x) > faceW * 0.20)
        b.push(p, -Math.sign(p.x - fc.x) * D, 0, faceW * 0.28);
    }
    pinEyes(0.9);
    pinBrows(0.5);
    for (const i of [...MOUTH_OUTER, 1, 2, 5, 6]) b.pushPin(P(i), mouthW * 0.5);
  }
  b.group(); if (v('jawAngle')) { // 下颌角 +圆润：调整"耳下点→下巴上一点"之间的下颌骨性凸起
    // 这一段脸骨上有一块凸起（下颌角 gonion）。沿下颌链的弧长施加"钟形"权重：
    // 骨最凸起处(下颌角)幅度最大，向两端（耳下、近下巴）平滑衰减到 0，
    // 与整条脸轮廓自然衔接；下巴(152/377)完全钉住不动。
    const jawTopY = P(IDX.noseBottom).y;          // 鼻底≈耳垂高度，此线以上绝不改动
    const D = amt('jawAngle') * 0.052 * faceW;    // 峰值幅度（已补偿下方钉住造成的稀释）
    const dy = -amt('jawAngle') * 0.036 * faceH;
    const ss = x => { const c = x < 0 ? 0 : (x > 1 ? 1 : x); return c * c * (3 - 2 * c); };
    // 下颌链：自耳下点(132/361)沿轮廓到下巴上一点(148/377)，左右镜像配对。
    // 首点 132/361 作为弧长原点(权重 0)，峰固定在下颌角(第 2 个点)。
    const CHAIN = [[132, 361], [58, 288], [172, 397], [136, 365], [150, 379], [149, 378], [176, 400], [148, 377]];
    const PEAK = 1;                               // 下颌角在链上的序号
    for (let side = 0; side < 2; side++) {
      const pts = CHAIN.map(pair => P(pair[side]));
      const cum = [0];
      for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + dist(pts[i], pts[i - 1]));
      const tot = cum[cum.length - 1] || 1;
      const tg = cum[PEAK] / tot;                 // 下颌角的弧长归一化位置
      for (let i = 0; i < pts.length; i++) {
        const t = cum[i] / tot;
        // 钟形：t=0(耳下)→0，t=tg(下颌角)→1，t=1(近下巴)→0；两端导数为 0，衔接无折角
        let w = t <= tg ? ss(t / tg) : ss((1 - t) / (1 - tg));
        const p = pts[i];
        // 越接近耳等高线越弱、到线以上归零（额外保险，防个别脸型下颌偏高）
        const below = (p.y - jawTopY) / (faceH * 0.06);
        if (below <= 0) continue;
        w *= Math.min(1, below);
        if (w <= 0.002) continue;
        b.push(p, -Math.sign(p.x - fc.x) * D * w, dy * w, faceW * 0.14, 2);
      }
    }
    // 耳朵与耳等高脸侧钉住（收紧时绝不把耳朵/颧骨外缘一起拉进来）
    for (const i of [132, 361, 93, 323, 234, 454]) b.pushPin(P(i), faceW * 0.10, 4);
    for (const i of [152, 148, 176, 377, 400, 175, 199]) b.pushPin(P(i), faceW * 0.20);   // 下巴不动
    for (const i of MOUTH_OUTER) b.pushPin(P(i), mouthW * 0.5);
    pinEyes(0.9);
  }
  b.group(); if (v('hairline')) { // 发际线 +下移：只调整额头区域（发际线端点），眼睛不动
    const dy = amt('hairline') * 0.035 * faceH;
    const yLine = headTop.y + foreheadH * 0.35;
    for (const i of OVAL) { const p = P(i); if (p.y < yLine) b.push(p, 0, dy, faceW * 0.32); }
    pinEyes(0.9);
    pinBrows(0.5);
  }

  // ================================================== 眉毛（A=图像左，B=图像右）
  b.autoPin(() => { pinEyesStrict(); pinNose(0.6); });   // 每个眉毛调整组内钉住眼睛+鼻子（眼睛绝不被带动）
  for (const side of [0, 1]) {
    const UP = side ? BROW_B_UP : BROW_A_UP, LO = side ? BROW_B_LO : BROW_A_LO;
    const bw = side ? browWB : browWA, bh = side ? browHB : browHA;
    const bc = side ? browMidB : browMidA;
    const sOut = side ? 1 : -1;            // 向外（远离面中轴）
    const all = [...UP, ...LO];
    b.group(); if (v('browY')) {
      const dy = amt('browY') * 0.5 * bh;
      for (const i of all) b.push(P(i), 0, dy, bw * 0.35);
    }
    b.group(); if (v('browThick')) {
      const d = amt('browThick') * 0.5 * bh;
      for (const i of UP) b.push(P(i), 0, -d, bw * 0.3);
      for (const i of LO) b.push(P(i), 0, d, bw * 0.3);
    }
    b.group(); if (v('browLen')) {
      const dx = sOut * amt('browLen') * 0.15 * bw;
      const outerI = side ? IDX.browOuterR : IDX.browOuterL;
      for (const i of all) { const p = P(i); if (dist(p, P(outerI)) < bw * 0.55) b.push(p, dx, 0, bw * 0.22); }
    }
    b.group(); if (v('browGap')) {
      const dx = sOut * amt('browGap') * 0.12 * bw;
      for (const i of all) b.push(P(i), dx, 0, bw * 0.45);
    }
    b.group(); if (v('browInnerGap')) {
      const dx = sOut * amt('browInnerGap') * 0.25 * bw;
      const innerI = side ? IDX.browInnerR : IDX.browInnerL;
      for (const i of all) { const p = P(i); if (dist(p, P(innerI)) < bw * 0.4) b.push(p, dx, 0, bw * 0.3); }
    }
    b.group(); if (v('browTilt')) { // +中间翘起两端下降
      const th = (side ? 1 : -1) * amt('browTilt') * 10 * D2R;
      for (const i of all) b.rot(P(i), bc, th, bw * 0.7);
    }
    b.group(); if (v('browPeak')) {
      const dy = -amt('browPeak') * 0.5 * bh;
      const outerI = side ? IDX.browOuterR : IDX.browOuterL;
      for (const i of all) { const p = P(i); if (dist(p, P(outerI)) < bw * 0.5) b.push(p, 0, dy, bw * 0.3); }
    }
  }
  b.autoPin(null);
  // ================================================== 眼睛（A=图像左眼）
  b.autoPin(() => { pinBrowsStrict(); pinNose(0.6); });   // 每个眼睛调整组内钉住眉毛+鼻子（眉毛绝不被带动）
  for (const side of [0, 1]) {
    const RING = side ? EYE_B : EYE_A, IRIS = side ? IRIS_B : IRIS_A;
    const ec = side ? ecB : ecA, ew = side ? eyeWB : eyeWA, eh = side ? eyeHB : eyeHA;
    const sOut = side ? 1 : -1;   // 向外（远离两眼中线）
    const sIn = -sOut;
    const ic = P(side ? IDX.irisBC : IDX.irisAC);
    const innerI = side ? IDX.eyeBLeft : IDX.eyeARight;
    const outerI = side ? IDX.eyeBRight : IDX.eyeALeft;
    const all = [...RING, ...IRIS];

    b.group(); if (v('eyeSize')) {
      const k = amt('eyeSize') * 0.10;
      for (const i of all) b.scale(P(i), ec, k, k, ew * 0.9);
    }
    b.group(); if (v('eyeY')) {
      const dy = amt('eyeY') * 0.5 * eh;
      for (const i of all) b.push(P(i), 0, dy, ew * 0.8);
    }
    b.group(); if (v('eyeOpen')) {
      const d = amt('eyeOpen') * 0.25 * eh;
      for (const i of RING) {
        const p = P(i);
        if (p.y < ec.y - eh * 0.1) b.push(p, 0, -d, ew * 0.7);
        else if (p.y > ec.y + eh * 0.1) b.push(p, 0, d, ew * 0.7);
      }
      for (const i of IRIS) b.pushPin(P(i), ew * 0.3);
    }
    b.group(); if (v('eyeLen')) {
      const k = amt('eyeLen') * 0.20;
      for (const i of RING) b.scale(P(i), ec, k, 0, ew * 0.9);
    }
    b.group(); if (v('eyeDist')) {
      const dx = sOut * amt('eyeDist') * 0.25 * ew;
      for (const i of all) b.push(P(i), dx, 0, ew * 0.8);
    }
    b.group(); if (v('irisSize')) {
      const k = amt('irisSize') * 0.20;
      const ir = Math.max(2, dist(P(side ? IDX.eyeBTop : IDX.eyeATop), P(side ? IDX.eyeBBottom : IDX.eyeABottom)) * 0.3);
      for (const i of IRIS) b.scale(P(i), ic, k, k, ir * 2.2);
    }
    b.group(); if (v('innerCorner')) {
      const dx = sIn * amt('innerCorner') * 0.12 * ew;
      for (const i of RING) { const p = P(i); if (dist(p, P(innerI)) < ew * 0.3) b.push(p, dx, 0, ew * 0.24); }
    }
    b.group(); if (v('outerCorner')) {
      const dx = sOut * amt('outerCorner') * 0.12 * ew;
      for (const i of RING) { const p = P(i); if (dist(p, P(outerI)) < ew * 0.3) b.push(p, dx, 0, ew * 0.24); }
    }
    b.group(); if (v('eyeTilt')) { // +内眼角向下外眼角向上
      const th = (side ? -1 : 1) * amt('eyeTilt') * 10 * D2R;
      for (const i of RING) b.rot(P(i), ec, th, ew * 0.8);
    }
    b.group(); if (v('lowerLid')) { // +变窄（下眼睑外半下移，眼白下移，瞳孔不动）
      const dy = amt('lowerLid') * 0.25 * eh;
      for (const i of RING) {
        const p = P(i);
        if (p.y > ec.y + eh * 0.1 && Math.abs(p.x - P(outerI).x) < ew * 0.55) b.push(p, 0, dy, ew * 0.42);
      }
      pinIris();
    }
    b.group(); if (v('eyeTailUp')) { // 眼尾上扬 +（瞳孔不动）
      const dy = -amt('eyeTailUp') * 0.35 * eh;
      for (const i of RING) { const p = P(i); if (dist(p, P(outerI)) < ew * 0.35) b.push(p, 0, dy, ew * 0.3); }
      pinIris();
    }
  }
  b.autoPin(null);

  // ================================================== 鼻子
  b.group(); if (v('noseW')) {
    const s = amt('noseW') * 0.12;
    for (const i of [1, 2, 98, 327, 4, 45, 275, 220, 440, 131, 358, 49, 279, 102, 331]) {
      const p = P(i); b.push(p, (p.x - noseTip.x) * s, 0, noseHalfW * 2.2);
    }
    b.push(alarA, -noseHalfW * s, 0, noseHalfW * 1.6);
    b.push(alarB, noseHalfW * s, 0, noseHalfW * 1.6);
    pinMouth(0.5);
  }
  b.group(); if (v('noseH')) { // +向上（顶端168不动，鼻尖上移），嘴巴不动
    const s = 1.2 ** (-amt('noseH')) - 1;
    for (const i of [1, 2, 98, 327, 4, 5, 195, 45, 275, 220, 440, 131, 49, 279, 102, 331, 358]) {
      const p = P(i); b.push(p, 0, (p.y - P(IDX.noseBridgeTop).y) * s, noseHalfW * 2.0);
    }
    b.pushPin(P(IDX.noseBridgeTop), noseHalfW * 1.8);
    pinMouth(0.5);
  }
  b.group(); if (v('alar')) { // 鼻翼 +变窄
    const s = 1.2 ** (-amt('alar')) - 1;
    for (const i of [98, 327, 2, 4, 45, 275, 49, 279, 131, 358, 102, 331]) {
      const p = P(i); b.push(p, (p.x - noseTip.x) * s, 0, noseHalfW * 1.4);
    }
    b.push(alarA, -noseHalfW * s, 0, noseHalfW);
    b.push(alarB, noseHalfW * s, 0, noseHalfW);
    pinMouth(0.5);
  }
  b.group(); if (v('noseRoot')) { // 山根 +变窄
    const s = 1.45 ** (-amt('noseRoot')) - 1;
    const hw = (eyeWA + eyeWB) * 0.10;
    for (const dx of [-hw, 0, hw]) b.push({ x: P(IDX.noseBridgeTop).x + dx, y: P(IDX.noseBridgeTop).y }, dx * s, 0, eyeWA * 0.55);
    for (const dx of [-hw * 1.3, 0, hw * 1.3]) b.push({ x: P(6).x + dx, y: P(6).y }, dx * s * 0.6, 0, eyeWA * 0.5);
    pinEyes(0.9);
  }
  b.group(); if (v('noseBridge')) { // 鼻梁中段 +变窄
    const s = 1.45 ** (-amt('noseBridge')) - 1;
    const hw = (eyeWA + eyeWB) * 0.12;
    const yc = mid(P(IDX.noseBridgeTop), noseTip, 0.55).y;
    for (const dx of [-hw, 0, hw]) b.push({ x: noseTip.x + dx, y: yc }, dx * s, 0, eyeWA * 0.5);
    for (const dx of [-hw, 0, hw]) b.push({ x: noseTip.x + dx, y: (yc + P(IDX.noseBridgeTop).y) / 2 }, dx * s * 0.7, 0, eyeWA * 0.45);
  }
  b.group(); if (v('noseTip')) { // 鼻尖：鼻头下端最尖最高的点周围圆形小区域 +向内缩 / -向外扩
    // 最尖最高点 = 鼻部点里 z 最小（最靠近镜头）的那个
    const noseIdx = [1, 4, 5, 195, 197, 2, 168, 98, 327];
    let apex = P(1), az = Infinity;
    for (const i of noseIdx) {
      const q = P(i);
      const z = q.z || 0;
      if (z < az) { az = z; apex = q; }
    }
    const k = -amt('noseTip') * 0.55;            // +向内缩 / -向外扩
    const R2 = noseHalfW * 0.55;                 // 近似圆形的小区域
    for (const i of [1, 4, 5, 195, 197]) {
      const q = P(i);
      if (dist(q, apex) < noseHalfW * 1.05) b.scale(q, apex, k, k, R2, 6);
    }
    for (const i of [2, 98, 327, 45, 275, 64, 294]) b.pushPin(P(i), noseHalfW * 0.55, 30);   // 鼻孔钉住
    b.pushPin(alarA, noseHalfW * 0.55, 30);
    b.pushPin(alarB, noseHalfW * 0.55, 30);
    pinMouth(0.35);
    pinEyes(0.9);
  }

  // ================================================== 嘴唇
  b.group(); if (v('mouthSize')) { // 大小：鼻子不动
    const k = 1.2 ** (amt('mouthSize')) - 1;
    for (const i of [...MOUTH_OUTER, ...MOUTH_INNER]) b.scale(P(i), mouthC, k, k * 1.8, mouthW * 0.6, 0.8);
    pinNose(0.9);
    pinEyes(0.9);
  }
  b.group(); if (v('mouthW')) { // 宽度：鼻子不动
    const k = 1.2 ** (amt('mouthW')) - 1;
    for (const i of [...MOUTH_OUTER, ...MOUTH_INNER]) b.scale(P(i), mouthC, k, 0, mouthW * 0.55, 0.8);
    pinNose(0.9);
    pinEyes(0.9);
  }
  b.group(); if (v('mouthY')) { // 上下：鼻子不动
    const dy = amt('mouthY') * 0.5 * mouthH;
    for (const i of MOUTH_OUTER) b.push(P(i), 0, dy, mouthW * 0.5, 0.8);
    pinNose(0.9);
    pinEyes(0.9);
  }
  b.group(); if (v('mouthTilt')) { // +逆时针（视觉）：鼻子不动
    const th = -amt('mouthTilt') * 10 * D2R;
    for (const i of [...MOUTH_OUTER, ...MOUTH_INNER]) b.rot(P(i), mouthC, th, mouthW * 0.55, 0.8);
    pinNose(0.9);
    pinEyes(0.9);
  }
  b.group(); if (v('mouthX')) { // +向左：鼻子不动
    const dx = -amt('mouthX') * 0.20 * mouthW;
    for (const i of [...MOUTH_OUTER, ...MOUTH_INNER]) b.push(P(i), dx, 0, mouthW * 0.42, 0.6);
    pinNose(0.9);
    pinEyes(0.9);
  }
  b.group(); if (v('mLip')) { // M唇 +更像M：唇峰上提、中央下压（幅度加大）
    const d = amt('mLip') * 0.5 * mouthH;
    for (const i of [37, 267, 39, 269, 80, 310]) b.push(P(i), 0, -d, mouthW * 0.35);
    for (const i of [0, 13]) b.push(P(i), 0, d * 0.8, mouthW * 0.28);
    pinNose(0.9);
  }
  b.group(); if (v('lipFull')) { // 丰唇 +（幅度加大）
    const d = amt('lipFull') * 0.25 * mouthH;
    for (const i of MOUTH_OUTER) {
      const p = P(i);
      if (p.y < mouthC.y - mouthH * 0.05) b.push(p, 0, -d, mouthW * 0.5);
      else if (p.y > mouthC.y + mouthH * 0.05) b.push(p, 0, d, mouthW * 0.5);
    }
    for (const i of MOUTH_INNER) b.pushPin(P(i), mouthW * 0.28, 5);
    pinNose(0.9);
  }
  b.group(); if (v('smile')) { // 微笑 +：只提嘴角尖端，嘴唇中间不变，核衰减平滑过渡
    const dy = -amt('smile') * 0.30 * mouthH;
    const cornerSet = new Set([...CORNER_A, ...CORNER_B]);
    for (const i of [...CORNER_A, ...CORNER_B]) b.push(P(i), 0, dy, mouthW * 0.22, 6);
    for (const i of [...MOUTH_OUTER, ...MOUTH_INNER]) {
      if (!cornerSet.has(i)) b.pushPin(P(i), mouthW * 0.20, 5);   // 唇中部固定不动
    }
    pinNose(0.9);
    pinEyes(0.9);
  }

  for (const g of b.groups) { if (g.length) out.pts.push(g); }

  // ================================================== 蒙版多边形（图像像素坐标）
  const expandPoly = (idxs, c, k) => idxs.map(i => ({
    x: c.x + (P(i).x - c.x) * k, y: c.y + (P(i).y - c.y) * k,
  }));
  // 皮肤区：面部外扩 + 脖子梯形（每个元素为一个多边形）
  // 凸包：landmark 拟合在暗光/遮挡半脸上可能把左侧轮廓点塌到脸中线上（实测 _BNT5498
  // 眼镜男），expandPoly 直接得到月牙多边形 → 皮肤蒙版缺半张脸（美白/磨皮不生效）。
  // 脸椭圆本身是凸的，凸包还原；正常脸环已凸，凸包=原环，无副作用。
  const hull = (pts) => {
    const p = pts.slice().sort((a, b2) => a.x - b2.x || a.y - b2.y);
    const cross = (o, a, b2) => (a.x - o.x) * (b2.y - o.y) - (a.y - o.y) * (b2.x - o.x);
    const lo = [], up = [];
    for (const q of p) { while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], q) <= 0) lo.pop(); lo.push(q); }
    for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], q) <= 0) up.pop(); up.push(q); }
    lo.pop(); up.pop();
    return lo.concat(up);
  };
  out.masks.skin.push(hull(expandPoly(OVAL, fc, 1.15)));
  const jawL = P(172), jawR = P(397);
  // 脖子=上宽下窄的梯形：以前是 jaw*1.15 的宽矩形，把两侧披风/衣领也盖进去，
  // 与皮肤同色的布靠肤色检测剔不掉 —— 收窄到 jaw*0.95→0.60、高 0.88faceH，
  // 只留脖子柱；胸口/腹部露肤由躯干四边形(app.js)和肤色检测负责。
  const jawW = Math.abs(jawR.x - jawL.x);
  const nyTop = Math.max(jawL.y, jawR.y, chin.y) + faceH * 0.02;
  const nyBot = nyTop + faceH * 0.88;
  out.masks.skin.push([
    { x: fc.x - jawW * 0.475, y: nyTop }, { x: fc.x + jawW * 0.475, y: nyTop },
    { x: fc.x + jawW * 0.30, y: nyBot }, { x: fc.x - jawW * 0.30, y: nyBot },
  ]);
  // 眼睛区（亮眼）
  out.masks.eyes.push(expandPoly(EYE_A, ecA, 1.9));
  out.masks.eyeHoles.push(expandPoly(EYE_A, ecA, 1.25));
  out.masks.eyes.push(expandPoly(EYE_B, ecB, 1.9));
  out.masks.eyeHoles.push(expandPoly(EYE_B, ecB, 1.25));
  // 黑眼圈带（眼下椭圆）
  out.masks.darks.push(ellipsePoly(ecA.x, ecA.y + eyeHA * 0.75, eyeWA * 0.8, eyeHA * 0.8));
  out.masks.darks.push(ellipsePoly(ecB.x, ecB.y + eyeHB * 0.75, eyeWB * 0.8, eyeHB * 0.8));
  // 嘴部（牙齿）
  out.masks.mouth.push(expandPoly(MOUTH_OUTER, mouthC, 1.18));
  // 蒙版在脸局部坐标系中构建，转回图像坐标系
  const toImg = q => ({
    x: fc0.x + (q.x - fc0.x) * csR - (q.y - fc0.y) * snR,
    y: fc0.y + (q.x - fc0.x) * snR + (q.y - fc0.y) * csR,
  });
  for (const k of Object.keys(out.masks)) out.masks[k] = out.masks[k].map(poly => poly.map(toImg));
}

function ellipsePoly(cx, cy, rx, ry, n = 24) {
  const pts = [];
  for (let i = 0; i < n; i++) {
    const a = i / n * Math.PI * 2;
    pts.push({ x: cx + Math.cos(a) * rx, y: cy + Math.sin(a) * ry });
  }
  return pts;
}

// ---------------------------------------------------------------- 全身调整
// pose: 关键点对象; face: 最大脸（可为 null）
// 约定：k>0 的“收拢”把锚点朝身体轴线移动，k<0 反向（变宽/变粗）
export function buildBodyOps(pose, face, prm, out, imgW, imgH) {
  if (!pose) return;
  const b = new Builder();
  const v = id => prm[id] | 0;
  const amt = id => v(id) / 100;
  const g = k => (pose[k] && pose[k].vis > 0.25 ? pose[k] : null);
  const shL = g('shoulderL'), shR = g('shoulderR');
  if (!shL || !shR) return;
  const shoulderW = Math.max(8, dist(shL, shR));
  // 关键点合理性检查：肩宽应在图像尺寸的合理范围内，且点位在图像内
  const maxDim = Math.max(imgW || 1, imgH || 1);
  const inImg = p => p.x > -maxDim * 0.2 && p.x < maxDim * 1.2 && p.y > -maxDim * 0.2 && p.y < maxDim * 1.2;
  if (shoulderW > maxDim * 0.95 || !inImg(shL) || !inImg(shR)) return;
  const shMid = mid(shL, shR);
  const hipL = g('hipL'), hipR = g('hipR');
  const elbowL = g('elbowL'), elbowR = g('elbowR'), wristL = g('wristL'), wristR = g('wristR');
  const kneeL = g('kneeL'), kneeR = g('kneeR'), ankleL = g('ankleL'), ankleR = g('ankleR');

  const chin = face ? face.lm[IDX.chin] : null;
  const neckLen = chin ? Math.max(shoulderW * 0.22, dist(chin, shMid) * 0.55) : shoulderW * 0.35;
  // 把点 p 朝竖直轴线 x=cx 收拢（k>0 收拢变细，k<0 推开变粗）
  const squeezeX = (p, cx, k, r) => b.push(p, (cx - p.x) * k, 0, r);

  b.group(); if (v('legThin') && kneeL && kneeR && hipL && hipR) {
    const k = amt('legThin') * 0.9;
    // 整条腿连续覆盖：大腿/小腿各3站，核半径保证段间无空隙
    for (const [hip, knee, ankle] of [[hipL, kneeL, ankleL], [hipR, kneeR, ankleR]]) {
      const legHalf = Math.max(12, shoulderW * 0.09);
      const seg1 = dist(hip, knee), seg2 = ankle ? dist(knee, ankle) : 0;
      for (const t of [0.18, 0.5, 0.85]) {
        const px = hip.x + (knee.x - hip.x) * t, py = hip.y + (knee.y - hip.y) * t;
        const r1 = Math.max(legHalf * 1.7, seg1 * 0.30);
        const fade = 0.5 + 0.5 * t;              // 近髋端力度小：胯部轮廓过渡自然
        squeezeX({ x: px - legHalf, y: py }, px, k * 0.65 * fade, r1);
        squeezeX({ x: px + legHalf, y: py }, px, k * 0.65 * fade, r1);
      }
      if (ankle) {
        const calfHalf = legHalf * 0.72;
        for (const t of [0.15, 0.5, 0.85]) {
          const px = knee.x + (ankle.x - knee.x) * t, py = knee.y + (ankle.y - knee.y) * t;
          const r2 = Math.max(calfHalf * 1.7, seg2 * 0.30);
          squeezeX({ x: px - calfHalf, y: py }, px, k * 0.65, r2);
          squeezeX({ x: px + calfHalf, y: py }, px, k * 0.65, r2);
        }
      }
    }
  }
  b.group(); if (v('waistThin') && hipL && hipR && hipL.y < imgH * 1.02 && hipR.y < imgH * 1.02) {
    const k = amt('waistThin') * 0.9;
    const hipMid = mid(hipL, hipR);
    const halfW = Math.abs(shMid.x - Math.min(shL.x, shR.x));
    // 腰部整块（带衣服）：胸下到胯上纵向3站连续覆盖
    for (const t of [0.55, 0.72, 0.88]) {
      const wy = shMid.y + (hipMid.y - shMid.y) * t;
      const r = shoulderW * 0.42;
      squeezeX({ x: shMid.x - halfW * 0.55, y: wy }, shMid.x, k * 0.20, r);
      squeezeX({ x: shMid.x + halfW * 0.55, y: wy }, shMid.x, k * 0.20, r);
    }
  }
  b.group(); if (v('hipLift') && hipL && hipR) {
    const D = amt('hipLift') * 0.05 * shoulderW;
    const hc = mid(hipL, hipR);
    const halfHip = Math.abs(hipR.x - hipL.x) / 2;
    // 按实际坐标放锚点（PoseLandmarker 的 L/R 是人体左右，画面中可能反向）
    for (const sx of [-1, 1]) {
      b.push({ x: hc.x + sx * halfHip * 1.1, y: hc.y + 4 }, sx * D, D * 0.35, shoulderW * 0.42);
    }
  }
  b.group(); if (v('breast')) { // 丰胸：左右胸分别处理，各自以胸中心放大
    const D = amt('breast') * 0.05 * shoulderW;
    const cy = shMid.y + shoulderW * 0.40;
    for (const sh of [shL, shR]) {
      const bx = shMid.x + (sh.x - shMid.x) * 0.62;     // 该侧胸中心
      const rc = shoulderW * 0.24;
      b.push({ x: bx - rc, y: cy }, -D, 0, rc * 1.7);           // 外侧扩
      b.push({ x: bx + rc, y: cy }, D, 0, rc * 1.7);            // 内侧扩
      b.push({ x: bx, y: cy - rc * 0.8 }, 0, -D * 0.55, rc * 1.5);   // 上缘微升
      b.push({ x: bx, y: cy + rc * 0.8 }, 0, D * 0.85, rc * 1.6);    // 下缘微垂
    }
    b.pushPin(shMid, shoulderW * 0.18, 8);               // 胸骨中间不动
  }
  b.group(); if (v('armThin') && elbowL && elbowR) {
    const k = amt('armThin') * 0.9;
    // 整条手臂连续覆盖：上臂/前臂各3站
    for (const [sh, el, wr] of [[shL, elbowL, wristL], [shR, elbowR, wristR]]) {
      const half = Math.max(8, shoulderW * 0.055);
      const seg1 = dist(sh, el), seg2 = wr ? dist(el, wr) : 0;
      for (const t of [0.18, 0.5, 0.85]) {
        const px = sh.x + (el.x - sh.x) * t, py = sh.y + (el.y - sh.y) * t;
        const r1 = Math.max(half * 1.8, seg1 * 0.30);
        const fade = 0.45 + 0.55 * t;            // 近肩端力度小：肩部轮廓过渡自然
        squeezeX({ x: px - half, y: py }, px, k * 0.65 * fade, r1);
        squeezeX({ x: px + half, y: py }, px, k * 0.65 * fade, r1);
      }
      if (wr) {
        for (const t of [0.15, 0.5, 0.85]) {
          const px = el.x + (wr.x - el.x) * t, py = el.y + (wr.y - el.y) * t;
          const r2 = Math.max(half * 1.8, seg2 * 0.30);
          squeezeX({ x: px - half, y: py }, px, k * 0.65, r2);
          squeezeX({ x: px + half, y: py }, px, k * 0.65, r2);
        }
      }
    }
  }
  b.group(); if (v('shoulderW')) { // +变宽：按实际坐标向外推（L/R 是人体左右，画面中可能反向）
    const D = amt('shoulderW') * 0.05 * shoulderW;
    b.push(shL, Math.sign(shL.x - shMid.x || 1) * D, 0, shoulderW * 0.42);
    b.push(shR, Math.sign(shR.x - shMid.x || -1) * D, 0, shoulderW * 0.42);
    if (elbowL) b.push(mid(shL, elbowL, 0.4), Math.sign(shL.x - shMid.x || 1) * D * 0.5, 0, shoulderW * 0.25);
    if (elbowR) b.push(mid(shR, elbowR, 0.4), Math.sign(shR.x - shMid.x || -1) * D * 0.5, 0, shoulderW * 0.25);
  }
  b.group(); if (v('squareShoulder')) { // +直角肩：肩外轮廓向上向外扩展变方 / -向下向里收使肩变斜
    const D = amt('squareShoulder') * 0.10 * shoulderW;
    for (const sh of [shL, shR]) {
      const sgn = Math.sign(sh.x - shMid.x) || 1;
      b.push({ x: sh.x, y: sh.y }, sgn * D * 0.9, -D * 0.9, shoulderW * 0.30);        // 肩外端：上+外
      b.push(mid(sh, shMid, 0.45), sgn * D * 0.45, -D * 0.55, shoulderW * 0.26);      // 肩线中段渐变
      b.push(mid(sh, shMid, 0.8), sgn * D * 0.15, -D * 0.2, shoulderW * 0.22);
    }
    if (chin) b.pushPin(chin, neckLen * 0.8, 6);        // 头颈不动
    if (elbowL) b.pushPin(elbowL, shoulderW * 0.25);
    if (elbowR) b.pushPin(elbowR, shoulderW * 0.25);
  }
  b.group(); if (v('swanNeck')) { // +向下（肩胛下移露出更多脖子）
    const D = amt('swanNeck') * 0.22 * neckLen;
    b.push({ x: shMid.x - shoulderW * 0.2, y: shMid.y }, 0, D, shoulderW * 0.34);
    b.push({ x: shMid.x + shoulderW * 0.2, y: shMid.y }, 0, D, shoulderW * 0.34);
    b.push(shL, 0, D * 0.5, shoulderW * 0.28);
    b.push(shR, 0, D * 0.5, shoulderW * 0.28);
    if (chin) b.pushPin(chin, neckLen * 0.9);
  }
  b.group(); if (v('neckThick')) { // +变细 / -变粗：颈部两侧收拢或外推
    const k = amt('neckThick') * 0.9;
    const ny = chin ? chin.y + neckLen * 0.5 : shMid.y - neckLen * 0.5;
    const hw = shoulderW * 0.18;
    squeezeX({ x: shMid.x - hw, y: ny }, shMid.x, k * 0.25, hw * 1.6);    // 正值=向内收（变细）
    squeezeX({ x: shMid.x + hw, y: ny }, shMid.x, k * 0.25, hw * 1.6);
  }
  b.group(); if (v('neckLen')) { // +变长：肩线下压
    const D = amt('neckLen') * 0.10 * neckLen;
    b.push(shL, 0, D, shoulderW * 0.35);
    b.push(shR, 0, D, shoulderW * 0.35);
    b.push(shMid, 0, D * 0.9, shoulderW * 0.3);
    if (chin) b.pushPin(chin, neckLen);
  }
  b.group(); if (v('smallHead') && face) {
    const s = (2 / 3) ** (amt('smallHead')) - 1;
    const fc2 = { x: (face.lm[IDX.cheekL].x + face.lm[IDX.cheekR].x) / 2, y: (face.lm[IDX.headTop].y + face.lm[IDX.chin].y) / 2 };
    const faceH2 = dist(face.lm[IDX.headTop], face.lm[IDX.chin]);
    for (const i of ALL_FEATURES) b.scale(face.lm[i], fc2, s, s, faceH2 * 1.1);
    b.pushPin({ x: fc2.x, y: fc2.y + faceH2 * 0.85 }, shoulderW * 0.6);   // 脖子/肩不跟随
  }

  for (const g of b.groups) { if (g.length) out.pts.push(g); }
}
