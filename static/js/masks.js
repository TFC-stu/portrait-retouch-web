// 蒙版绘制：把每张脸/人体的皮肤区域 + 参数强度画进三张 RGBA 蒙版画布
// 皮肤区域 = 脸/颈多边形 + 肢体胶囊（骨架线描边），并擦除眼球区域
//   —— 美白/红润只作用于脸和身体皮肤，不碰头发、眼睛、衣服
// mask1: R=磨皮强度 G=美白强度 B=红润(暖)强度
// mask2: R=冷色(红润-) G=亮眼 B=祛黑眼圈
// mask3: R=祛斑祛痘 G=牙齿美白
//
// 注意：强度只能放 RGB 通道，绝不能放 alpha。alpha 是"这块像素是否被画到"，
// 而 source-over 用 alpha=1 填充时会把 alpha 冲成 1 —— 早先祛斑祛痘放在 mask1.a、
// 牙齿美白放在 mask2.a，结果变成"只要任何人调了磨皮/美白/红润（触发双边滤波），
// 全图每张脸都无条件出现祛斑效果"。现在 alpha 只当覆盖范围，数据全走 RGB。
//
// 所有人共用这几张画布、且填充是不透明的 source-over，因此每个人的绘制区域必须互不重叠，
// 否则后画的人会整块盖掉先画的（合影里脖子矩形几乎必然与旁边的人重叠）。
// 这里按"离本人锚点最近"划分 Voronoi 领地并裁剪，保证每张脸/每个人完全独立。
export function drawMaskCanvases(c1, c2, c3, imgW, imgH, faceData) {
  const w = c1.width, h = c1.height;
  const s = w / imgW;
  const ctx1 = c1.getContext('2d');
  const ctx2 = c2.getContext('2d');
  const ctx3 = c3.getContext('2d');
  ctx1.clearRect(0, 0, w, h);
  ctx2.clearRect(0, 0, w, h);
  ctx3.clearRect(0, 0, w, h);
  if (!faceData.length) return;
  // 羽化交给 GPU（画布模糊是预乘alpha，RGB通道会成阶跃=分界线根源）
  ctx1.filter = 'none';
  ctx2.filter = 'none';
  ctx3.filter = 'none';

  // 每人一块互不重叠的领地（单人时为 null = 不裁剪，行为与从前一致）
  const cells = voronoiCells(faceData, imgW, imgH);

  const path = (ctx, poly) => {
    ctx.beginPath();
    poly.forEach((p, i) => {
      const x = p.x * s, y = p.y * s;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.closePath();
    ctx.fill();
  };
  const strokeLine = (ctx, ln) => {
    ctx.beginPath();
    ctx.lineCap = 'round';
    ctx.lineWidth = Math.max(1, ln.w * s);
    ctx.moveTo(ln.a.x * s, ln.a.y * s);
    ctx.lineTo(ln.b.x * s, ln.b.y * s);
    ctx.stroke();
  };
  // 把 ctx 的后续绘制限制在本人领地内
  const clipTo = (ctx, cell) => {
    ctx.beginPath();
    cell.forEach((p, i) => {
      const x = p.x * s, y = p.y * s;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.closePath();
    ctx.clip();
  };
  // 在指定领地内执行绘制（无领地则直接画）
  const within = (ctx, fi, fn) => {
    const cell = cells[fi];
    if (!cell) { fn(); return; }
    ctx.save(); clipTo(ctx, cell); fn(); ctx.restore();
  };
  // 一个人的全部皮肤区域（脸/颈多边形 + 躯干多边形 + 肢体胶囊）
  const paintSkin = (ctx, f) => {
    for (const poly of f.skin) path(ctx, poly);
    for (const poly of (f.bodyPolys || [])) path(ctx, poly);
    for (const ln of (f.bodyLines || [])) strokeLine(ctx, ln);
  };

  // 1) 皮肤区域（脸/颈多边形 + 肢体胶囊）
  for (let fi = 0; fi < faceData.length; fi++) {
    const a = faceData[fi].amt;
    const f = faceData[fi];
    const col1 = `rgba(${Math.round(a.smooth * 255)},${Math.round(a.white * 255)},${Math.round(a.rosyP * 255)},1)`;
    ctx1.fillStyle = col1;
    ctx1.strokeStyle = col1;
    within(ctx1, fi, () => paintSkin(ctx1, faceData[fi]));
    if (a.rosyN > 0.001) {
      const col2 = `rgba(${Math.round(a.rosyN * 255)},0,0,1)`;
      ctx2.fillStyle = col2;
      ctx2.strokeStyle = col2;
      within(ctx2, fi, () => paintSkin(ctx2, faceData[fi]));
    }
    // 祛斑祛痘：强度放 mask3.R（放在 alpha 通道会被 source-over 的不透明填充冲掉）
    // mask3 的 R/G/B 都是数据通道 → 一律用 lighter 叠加写入，互不覆盖
    if (a.blemish > 0.001) {
      const col3 = `rgba(${Math.round(a.blemish * 255)},0,0,1)`;
      ctx3.globalCompositeOperation = 'lighter';
      ctx3.fillStyle = col3;
      ctx3.strokeStyle = col3;
      within(ctx3, fi, () => paintSkin(ctx3, faceData[fi]));
      ctx3.globalCompositeOperation = 'source-over';
    }
    // mask3.B = 身体旗标（平面值，无渐变）：除脸椭圆外的全部皮肤几何（脖子梯形/
    // 躯干四边形/肢体胶囊）。着色器按"下巴→胯"逐像素算竖直衰减斜坡（uRef.y/z），
    // 旗标只回答"在不在身体区"——渐变放画布里会被 Voronoi 领地裁剪+位移场切出楔形接缝。
    // 同色系衣服（披风/袖子/毛衣，色度纹理与皮肤无法区分）按斜坡衰减；脸区不画→不衰减。
    if (f.bodySpan) {
      ctx3.globalCompositeOperation = 'lighter';
      ctx3.fillStyle = 'rgba(0,0,255,1)';
      ctx3.strokeStyle = 'rgba(0,0,255,1)';
      within(ctx3, fi, () => {
        // 旗标裁到下巴以下：抬手/握拳的肢体胶囊圆头会伸到脸上（半径=线宽/2），
        // 旗标染到面颊后着色器的身体带窗（亮皮肤支剔米色布）会把整张脸杀黑
        ctx3.beginPath();
        ctx3.rect(0, Math.max(0, f.bodySpan.y0 * s - 2), w, h);
        ctx3.clip();
        for (const poly of f.skin.slice(1)) path(ctx3, poly);
        for (const poly of (f.bodyPolys || [])) path(ctx3, poly);
        for (const ln of (f.bodyLines || [])) strokeLine(ctx3, ln);
      });
      ctx3.globalCompositeOperation = 'source-over';
    }
  }

  // 2) 擦除眼球区域（眼睛颜色不参与美白/红润）
  ctx1.globalCompositeOperation = 'destination-out';
  ctx2.globalCompositeOperation = 'destination-out';
  ctx1.fillStyle = '#fff';
  ctx2.fillStyle = '#fff';
  for (let fi = 0; fi < faceData.length; fi++) {
    const f = faceData[fi];
    within(ctx1, fi, () => { for (const poly of (f.eyeHoles || [])) path(ctx1, poly); });
    within(ctx2, fi, () => { for (const poly of (f.eyeHoles || [])) path(ctx2, poly); });
  }
  ctx1.globalCompositeOperation = 'source-over';
  ctx2.globalCompositeOperation = 'source-over';

  // 3) 亮眼 / 祛黑眼圈（mask2）+ 牙齿美白（mask3.G）
  // 用叠加(lighter)逐通道写入，绝不能用 source-over 不透明填充：亮眼区(眼睛外扩1.9倍)与
  // 黑眼圈椭圆大面积重叠，后画的会把前一个功能的通道整个冲成0 —— 表现为"调了祛黑眼圈，
  // 亮眼就失效"（实测亮眼蒙版从162像素被冲到117）。各通道叠加后互不干扰。
  ctx2.globalCompositeOperation = 'lighter';
  ctx3.globalCompositeOperation = 'lighter';
  for (let fi = 0; fi < faceData.length; fi++) {
    const a = faceData[fi].amt;
    const f = faceData[fi];
    if (a.eyeGlow > 0.001) {
      ctx2.fillStyle = `rgba(0,${Math.round(a.eyeGlow * 255)},0,1)`;
      within(ctx2, fi, () => { for (const poly of f.eyes) path(ctx2, poly); });
    }
    if (a.darkCircle > 0.001) {
      ctx2.fillStyle = `rgba(0,0,${Math.round(a.darkCircle * 255)},1)`;
      within(ctx2, fi, () => { for (const poly of f.darks) path(ctx2, poly); });
    }
    if (a.teeth > 0.001) {
      ctx3.fillStyle = `rgba(0,${Math.round(a.teeth * 255)},0,1)`;
      within(ctx3, fi, () => { for (const poly of f.mouth) path(ctx3, poly); });
    }
  }
  ctx2.globalCompositeOperation = 'source-over';
  ctx3.globalCompositeOperation = 'source-over';
  ctx1.filter = 'none';
  ctx2.filter = 'none';
  ctx3.filter = 'none';
}

// 按"离本人锚点最近"把画面划分成互不重叠的凸多边形领地（Voronoi）
// 锚点缺失（老调用方/无骨架）时不划分，返回 null 表示"不裁剪"
function voronoiCells(faceData, imgW, imgH) {
  const n = faceData.length;
  const anchors = faceData.map(f => f.anchor);
  if (n < 2 || anchors.some(a => !a || !isFinite(a.x) || !isFinite(a.y))) return new Array(n).fill(null);
  const M = Math.max(imgW, imgH) * 2;
  const cells = [];
  for (let i = 0; i < n; i++) {
    // 从覆盖全图的大矩形开始，逐个用"到 i 比到 j 近"的半平面裁剪
    let poly = [
      { x: -M, y: -M }, { x: imgW + M, y: -M },
      { x: imgW + M, y: imgH + M }, { x: -M, y: imgH + M },
    ];
    const ai = anchors[i];
    for (let j = 0; j < n && poly.length >= 3; j++) {
      if (j === i) continue;
      const aj = anchors[j];
      const nx = aj.x - ai.x, ny = aj.y - ai.y;
      if (Math.abs(nx) < 1e-6 && Math.abs(ny) < 1e-6) continue;   // 锚点重合：不切
      // 半平面 |p-ai|² <= |p-aj|²  ⇔  2p·(aj-ai) <= |aj|²-|ai|²
      const d = (aj.x * aj.x + aj.y * aj.y - ai.x * ai.x - ai.y * ai.y) / 2;
      const f = p => nx * p.x + ny * p.y - d;                     // <=0 属于 i
      const res = [];
      for (let k = 0; k < poly.length; k++) {
        const cur = poly[k], nxt = poly[(k + 1) % poly.length];
        const fc = f(cur), fn = f(nxt);
        if (fc <= 0) res.push(cur);
        if ((fc <= 0) !== (fn <= 0)) {
          const t = fc / (fc - fn);
          res.push({ x: cur.x + (nxt.x - cur.x) * t, y: cur.y + (nxt.y - cur.y) * t });
        }
      }
      poly = res;
    }
    cells.push(poly.length >= 3 ? poly : null);
  }
  return cells;
}
