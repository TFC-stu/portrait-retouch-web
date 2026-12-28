// 预览视图：滚轮在适应窗口与1:1之间缩放、中键拖动平移、人脸框叠加与点选
export class ViewController {
  constructor(canvas, overlay, app) {
    this.canvas = canvas;
    this.overlay = overlay;
    this.app = app;
    this.scale = 1;      // 屏幕px / 图像px
    this.ox = 0; this.oy = 0;   // 图像坐标在屏幕(0,0)处
    this.fitScale = 1;
    this.dragging = false;
    this._bind();
  }

  get wrap() { return this.canvas.parentElement; }

  view() { return { scale: this.scale, ox: this.ox, oy: this.oy }; }

  fit() {
    const iw = this.app.imgW || 1, ih = this.app.imgH || 1;
    const w = this.wrap.clientWidth || 1, h = this.wrap.clientHeight || 1;
    this.fitScale = Math.min(w / iw, h / ih) * 0.98;
    this.scale = this.fitScale;
    this.ox = (w - iw * this.scale) / 2;
    this.oy = (h - ih * this.scale) / 2;
    this.app.onviewchange();
  }

  toOne() {
    const iw = this.app.imgW || 1, ih = this.app.imgH || 1;
    const w = this.wrap.clientWidth || 1, h = this.wrap.clientHeight || 1;
    this.scale = 1;
    this.ox = (w - iw) / 2;
    this.oy = (h - ih) / 2;
    this.app.onviewchange();
  }

  zoomAt(sx, sy, factor) {
    // 缩放范围：适应窗口 ↔ 100%（不放大超过1:1）
    const lo = Math.min(this.fitScale, 1);
    const hi = Math.max(this.fitScale, 1);
    let ns = this.scale * factor;
    if (ns > this.scale) {
      // 放大时到达 100% 即止
      if (this.scale < hi && ns >= hi * 0.94) ns = hi;
    } else {
      // 缩小时接近适应窗口则吸附
      if (this.scale > this.fitScale && ns <= this.fitScale * 1.12) ns = this.fitScale;
    }
    ns = Math.min(hi, Math.max(lo, ns));
    if (Math.abs(ns - this.scale) < 1e-6) return;
    const imgX = (sx - this.ox) / this.scale;
    const imgY = (sy - this.oy) / this.scale;
    this.scale = ns;
    this.ox = sx - imgX * ns;
    this.oy = sy - imgY * ns;
    this._clampPan();
    this.app.onviewchange();
  }

  _clampPan() {
    const w = this.wrap.clientWidth || 1, h = this.wrap.clientHeight || 1;
    const iw = this.app.imgW * this.scale, ih = this.app.imgH * this.scale;
    if (iw <= w) this.ox = (w - iw) / 2;
    else this.ox = Math.min(0, Math.max(w - iw, this.ox));
    if (ih <= h) this.oy = (h - ih) / 2;
    else this.oy = Math.min(0, Math.max(h - ih, this.oy));
  }

  panBy(dx, dy) {
    this.ox += dx; this.oy += dy;
    this._clampPan();
    this.app.onviewchange();
  }

  // 屏幕坐标 -> 图像坐标
  toImage(sx, sy) { return { x: (sx - this.ox) / this.scale, y: (sy - this.oy) / this.scale }; }

  _bind() {
    const c = this.canvas;
    c.addEventListener('wheel', e => {
      e.preventDefault();
      if (!this.app.imgW) return;
      const r = c.getBoundingClientRect();
      const factor = e.deltaY < 0 ? 1.13 : 1 / 1.13;
      this.zoomAt(e.clientX - r.left, e.clientY - r.top, factor);
    }, { passive: false });

    c.addEventListener('mousedown', e => {
      if (e.button === 1) {  // 中键拖动
        e.preventDefault();
        this.dragging = true;
        this._lx = e.clientX; this._ly = e.clientY;
        c.classList.add('panning');
      } else if (e.button === 0) {
        // 点选人脸
        const r = c.getBoundingClientRect();
        const p = this.toImage(e.clientX - r.left, e.clientY - r.top);
        this.app.clickFace(p.x, p.y);
      }
    });
    window.addEventListener('mousemove', e => {
      if (!this.dragging) return;
      this.panBy(e.clientX - this._lx, e.clientY - this._ly);
      this._lx = e.clientX; this._ly = e.clientY;
    });
    window.addEventListener('mouseup', () => {
      this.dragging = false;
      c.classList.remove('panning');
    });
    c.addEventListener('auxclick', e => e.preventDefault());
    c.addEventListener('contextmenu', e => e.preventDefault());
    c.addEventListener('dblclick', () => {
      if (!this.app.imgW) return;
      if (Math.abs(this.scale - 1) < 0.02) this.fit(); else this.toOne();
    });

    const ro = new ResizeObserver(() => {
      this.app.onresize();
      this._clampPan();
      this.app.onviewchange();
    });
    ro.observe(this.wrap);
  }

  // ---------------- 人脸框叠加层 ----------------
  drawOverlay() {
    const cv = this.overlay;
    const wrap = this.wrap;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = wrap.clientWidth, h = wrap.clientHeight;
    if (cv.width !== w * dpr || cv.height !== h * dpr) {
      cv.width = w * dpr; cv.height = h * dpr;
    }
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const app = this.app;
    if (!app.imgW) return;

    // 身体骨骼（绿色）：躯干、四肢连线 + 关节点
    if (app.cur && app.cur.poses && app.cur.poses.length) {
      const s = this.scale, ox = this.ox, oy = this.oy;
      const V = q => ({ x: q.x * s + ox, y: q.y * s + oy });
      for (const pose of app.cur.poses) {
        const p = pose.pts;
        const seg = (a, b2, lw = 2.2) => {
          if (!a || !b2 || (a.vis ?? 1) < 0.25 || (b2.vis ?? 1) < 0.25) return;
          const A = V(a), B = V(b2);
          ctx.beginPath(); ctx.moveTo(A.x, A.y); ctx.lineTo(B.x, B.y);
          ctx.lineWidth = lw; ctx.stroke();
        };
        const dot = (q, r = 4) => {
          if (!q || (q.vis ?? 1) < 0.25) return;
          const Q = V(q);
          ctx.beginPath(); ctx.arc(Q.x, Q.y, r, 0, Math.PI * 2); ctx.fill();
        };
        ctx.strokeStyle = 'rgba(0,255,110,0.9)';
        ctx.fillStyle = 'rgba(0,255,110,0.95)';
        // 躯干
        seg(p.shoulderL, p.shoulderR);
        seg(p.shoulderL, p.hipL); seg(p.shoulderR, p.hipR); seg(p.hipL, p.hipR);
        // 颈
        const shMid = { x: (p.shoulderL.x + p.shoulderR.x) / 2, y: (p.shoulderL.y + p.shoulderR.y) / 2, vis: Math.min(p.shoulderL.vis ?? 1, p.shoulderR.vis ?? 1) };
        seg(shMid, p.nose, 1.8);
        seg(p.earL, p.earR, 1.4);
        // 手臂
        seg(p.shoulderL, p.elbowL); seg(p.elbowL, p.wristL);
        seg(p.shoulderR, p.elbowR); seg(p.elbowR, p.wristR);
        // 腿
        seg(p.hipL, p.kneeL); seg(p.kneeL, p.ankleL);
        seg(p.hipR, p.kneeR); seg(p.kneeR, p.ankleR);
        // 关节点
        for (const key of ['nose', 'earL', 'earR', 'shoulderL', 'shoulderR', 'elbowL', 'elbowR', 'wristL', 'wristR', 'hipL', 'hipR', 'kneeL', 'kneeR', 'ankleL', 'ankleR']) dot(p[key], key === 'nose' ? 5 : 4);
      }
    }

    if (!app.cur || !app.cur.faces.length) return;
    const s = this.scale, ox = this.ox, oy = this.oy;

    app.cur.faces.forEach((f, i) => {
      const bx = f.box.x * s + ox, by = f.box.y * s + oy;
      const bw = f.box.w * s, bh = f.box.h * s;
      const sel = i === app.selectedFace;
      ctx.save();
      ctx.lineWidth = sel ? 2.5 : 1.8;
      // 选中：红色实线框；未选中：青色虚线框
      ctx.strokeStyle = sel ? '#ff3b30' : 'rgba(0,229,255,0.75)';
      if (!sel) ctx.setLineDash([7, 5]);
      else ctx.setLineDash([]);
      ctx.shadowColor = 'rgba(0,0,0,0.6)';
      ctx.shadowBlur = 2;
      ctx.strokeRect(bx, by, bw, bh);
      ctx.setLineDash([]);
      if (sel) {  // 四角标记
        ctx.lineWidth = 3;
        const t = Math.min(14, bw * 0.2);
        ctx.beginPath();
        ctx.moveTo(bx, by + t); ctx.lineTo(bx, by); ctx.lineTo(bx + t, by);
        ctx.moveTo(bx + bw - t, by); ctx.lineTo(bx + bw, by); ctx.lineTo(bx + bw, by + t);
        ctx.moveTo(bx + bw, by + bh - t); ctx.lineTo(bx + bw, by + bh); ctx.lineTo(bx + bw - t, by + bh);
        ctx.moveTo(bx + t, by + bh); ctx.lineTo(bx, by + bh); ctx.lineTo(bx, by + bh - t);
        ctx.stroke();
      }
      // 标签
      const label = `脸${i + 1}`;
      ctx.font = '11px "Microsoft YaHei", sans-serif';
      const tw = ctx.measureText(label).width + 8;
      ctx.fillStyle = sel ? 'rgba(255,59,48,0.95)' : 'rgba(0,0,0,0.55)';
      ctx.fillRect(bx, by - 17, tw, 15);
      ctx.fillStyle = sel ? '#fff' : '#7fe9f7';
      ctx.fillText(label, bx + 4, by - 6);
      ctx.restore();
    });
  }
}
