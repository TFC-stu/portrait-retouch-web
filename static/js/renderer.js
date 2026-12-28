// WebGL2 渲染管线：
//   1) splat pass   —— 把控制点(位移向量×平滑核)加法混合进位移场纹理
//   2) warp pass    —— 按位移场对原图采样（预览尺寸 or 导出全尺寸）
//   3) blur passes  —— 横向+纵向双边滤波（磨皮/祛痘用），大小两种半径
//   4) compose pass —— 磨皮/美白/红润/亮眼/祛黑眼圈/牙齿美白 与蒙版合成
const VS_QUAD = `#version 300 es
layout(location=0) in vec2 aPos;
uniform float uFlipY;
out vec2 vUv;
void main(){
  vUv = aPos*0.5+0.5;
  gl_Position = vec4(aPos.x, aPos.y*uFlipY, 0.0, 1.0);
}`;

const FS_WARP = `#version 300 es
precision highp float;
in vec2 vUv; out vec4 o;
uniform sampler2D uImage, uDisp;
uniform vec2 uImgSize, uViewSize;
uniform vec3 uView;          // ox, oy (图像px), scale(屏幕px/图像px)
uniform float uWarpOn;
void main(){
  vec2 imgPx = (vUv*uViewSize - uView.xy)/uView.z;
  if (imgPx.x < 0.0 || imgPx.y < 0.0 || imgPx.x >= uImgSize.x || imgPx.y >= uImgSize.y) {
    o = vec4(0.063, 0.067, 0.078, 1.0);   // 图像范围外：背景色
    return;
  }
  vec2 fuv = imgPx/uImgSize;
  vec2 d = (uWarpOn > 0.5) ? texture(uDisp, fuv).rg : vec2(0.0);   // 按参数独立解算后累加
  vec2 src = clamp(fuv - d, vec2(0.0), vec2(1.0));
  o = vec4(texture(uImage, src).rgb, 1.0);
}`;

const FS_BLUR = `#version 300 es
precision highp float;
in vec2 vUv; out vec4 o;
uniform sampler2D uTex;
uniform vec2 uViewSize;
uniform vec2 uDirR;          // 方向×半径(屏幕px)
uniform float uEdgeK;        // 边缘保持强度（小=更平滑）
void main(){
  vec3 c0 = texture(uTex, vUv).rgb;
  vec2 sp = uDirR/uViewSize;
  vec2 offs[9];
  offs[0]=vec2(-4.0); offs[1]=vec2(-3.0); offs[2]=vec2(-2.0); offs[3]=vec2(-1.0); offs[4]=vec2(0.0);
  offs[5]=vec2(1.0); offs[6]=vec2(2.0); offs[7]=vec2(3.0); offs[8]=vec2(4.0);
  // 权重高斯 {0.05,0.09,0.12,0.15,0.18,0.15,0.12,0.09,0.05}
  float wts[9];
  wts[0]=0.05;wts[1]=0.09;wts[2]=0.12;wts[3]=0.15;wts[4]=0.18;wts[5]=0.15;wts[6]=0.12;wts[7]=0.09;wts[8]=0.05;
  vec3 acc = vec3(0.0); float wa = 0.0;
  for (int i=0;i<9;i++){
    vec3 c = texture(uTex, vUv + offs[i]*sp).rgb;
    vec3 df = c - c0;
    float w = wts[i]*exp(-dot(df,df)*uEdgeK);
    acc += c*w; wa += w;
  }
  o = vec4(acc/wa, 1.0);
}`;

const FS_COMPOSE = `#version 300 es
precision highp float;
in vec2 vUv; out vec4 o;
uniform sampler2D uWarped, uBlur, uBlurS, uMask1, uMask2, uMask3;
uniform vec2 uImgSize, uViewSize;
uniform vec3 uView;
uniform vec2 uAnch[8];        // 每张脸的蒙版领地锚点（图像像素）
uniform vec4 uRef[8];         // 每张脸的面颊参考色 (Y, faceH, chinY, chinX)
uniform float uCr[8];         // 每张脸的参考 Cr（色相稳定窗用）
uniform int uNF;
const vec3 W = vec3(0.299,0.587,0.114);
float ss(float x){ return x*x*(3.0-2.0*x); }   // 边缘柔化：过渡到0/1时导数为0，不出现分界线
void main(){
  vec2 imgPx = (vUv*uViewSize - uView.xy)/uView.z;
  vec2 fuv = imgPx/uImgSize;
  vec3 c  = texture(uWarped, vUv).rgb;
  vec3 cb = texture(uBlur,  vUv).rgb;
  vec3 cs = texture(uBlurS, vUv).rgb;
  vec4 m1 = texture(uMask1, fuv);
  vec4 m2 = texture(uMask2, fuv);
  vec4 m3 = texture(uMask3, fuv);

  // 皮肤概率（YCbCr 规则软边缘 + 亮度/饱和度分支，挡住衣服和背景）
  // 脖子下面的衣服是主要泄漏源：米白/浅灰布、饱和红布、深棕布在 YCbCr 里都落在皮肤窗内。
  //   · 亮皮肤支（hi）：Cr 下限抬到 0.045 —— 米白/浅灰布 Cr 只有 0.00~0.048，被剔掉；
  //     深肤暗支 Cr 下限 0.012 保住深肤色脸，但加饱和度下限 0.25 剔掉灰围巾/灰布；
  //   · 饱和度上限 0.52~0.62：剔掉饱和红布（红风衣 sat≈0.62），脸彩绘额头 0.50 不受影响。
  // 与皮肤同色系的深棕布（披风）色度上和皮肤无法区分，靠几何收窄（脖子梯形+躯干四边形）兜底。
  float Y  = dot(c, W);
  float Cb = -0.168736*c.r - 0.331264*c.g + 0.5*c.b;
  float Cr =  0.5*c.r - 0.418688*c.g - 0.081312*c.b;
  float mx = max(c.r, max(c.g, c.b)), mn = min(c.r, min(c.g, c.b));
  float satr = (mx > 0.001) ? (mx - mn) / mx : 0.0;
  float hi = smoothstep(0.36, 0.48, Y);              // 亮皮肤支权重（暗支=深肤色/阴影）
  float crLo = mix(0.012, 0.045, hi);
  float skin = smoothstep(-0.260,-0.185,Cb)*(1.0-smoothstep(-0.010,0.058,Cb))
             * smoothstep(crLo, crLo+0.030, Cr)*(1.0-smoothstep(0.200,0.275,Cr));
  skin *= smoothstep(0.06,0.13,Y)*(1.0-smoothstep(0.93,0.995,Y));
  // 饱和红布：satr=(mx-mn)/mx 把暗部暖色皮肤也抬到 0.6（阴影里相对饱和升高，
  //  _BNT5498 眼镜男暗面颊 satr=0.607 被剔成 0）。剔除权重乘 max(hi, Cr门)：
  //  · hi（亮支）：暗部高饱和=阴影皮肤 → 豁免（暗面颊 hi≈0）；亮部高饱和=金饰/红布 → 照剔
  //  · Cr 门：暗红布/红披风阴影支 Cr 0.18~0.24 远高于阴影皮肤（≈0.12）→ 照剔
  skin *= 1.0 - smoothstep(0.52,0.62,satr) * max(hi, smoothstep(0.150,0.210,Cr));
  skin *= mix(smoothstep(0.25,0.33,satr), 1.0, hi);  // 暗支的灰布下限
  // 相对本人面颊参考色的亮度窗：同色系衣服（棕披风/ scarf 带）比面颊暗 0.3 以上，
  // 真皮肤（含阴影脖子）最多暗 0.25 —— 比绝对亮度窗更能适应不同肤色的人
  float bi = 0.0; float bd = 1e18;
  for (int i = 0; i < 8; i++) {
    if (i >= uNF) break;
    vec2 dv = imgPx - uAnch[i]; float dd = dot(dv, dv);
    if (dd < bd) { bd = dd; bi = float(i); }
  }
  float dY = Y - uRef[int(bi)].x;
  skin *= smoothstep(-0.345, -0.255, dY);
  // 身体区（mask3.B 平面旗标：脖子梯形/躯干四边形/肢体胶囊）：
  //  · 旗标 × 几何下巴裁剪（软过渡 0→0.10 faceH）：抬手肢体的胶囊圆头/蒙版位移场
  //    渗样都会把旗标bleed到脸上，旗标+窗就会把亮面颊杀黑 —— 下巴以上一律不算身体
  //  · 色相稳定窗：真皮肤（含阴影脖子/胸口/腹部）Cr 与本人面颊保持在 ±0.03 内；
  //    奶白/米色/同色系布会漂（奶白夹克 dCr≈+0.06、棕披风 ≈-0.06）→ 身体区直接剔掉。
  //    脸区不乘它（本人面颊即基准）；带窗上缘剔亮脖子皮肤造成的脸框下分界线也随之消失
  float tN = (imgPx.y - uRef[int(bi)].z) / max(uRef[int(bi)].y, 1.0);
  float bodyF = step(0.004, m3.b) * smoothstep(0.0, 0.10, tN);
  // 身体区"比脸暗一档"剔除窗：奶白/奶油布（袖子/高领/领口前襟）比本人面颊暗 0.06~0.16；
  //  亮脖子皮肤≈与面颊同亮（dY≥-0.06），阴影脖子暗 0.16+ —— 两侧都豁免，只杀中间带，
  //  脸框下边缘不再出现分界线（单侧上缘窗会把亮脖子一起杀成硬线）
  float killZone = smoothstep(-0.16, -0.13, dY) * (1.0 - smoothstep(-0.10, -0.04, dY));
  skin *= mix(1.0, 1.0 - killZone, bodyF);
  float dyy = imgPx.y - uRef[int(bi)].z;
  float gr = 1.0 - 0.61 * smoothstep(0.05, 0.55, dyy / max(uRef[int(bi)].y, 1.0));
  float bf = mix(1.0, gr, bodyF);         // 身体衰减 1→0.39：乘在提亮/暖冷/祛斑项上
  skin = clamp(skin*1.28, 0.0, 1.0);

  // 祛斑祛痘：与低半径双边滤波差异大的点视为痘斑，用周边色替换
  // 强度在 mask3.R（不能放 mask1.a：alpha 是"覆盖范围"，用 alpha=1 绘制会把它冲掉）
  vec3 df = (c - cs)*vec3(1.4, 1.0, 0.85);
  float spot = smoothstep(0.0022, 0.014, dot(df,df));
  c = mix(c, cs, ss(m3.r)*spot*skin*bf);

  // 磨皮：强效抹平肤色不均，同时把毛孔级皮肤质感加回一部分（有磨皮但不整块同色）
  // 乘 bf：素色布上磨皮本就不可见，但带印花的布（拳套叶纹）会被逐像素肤色门的
  //  斑驳 gate 抹出 speckle —— 身体区随 bf 衰减到 0.39；bf 对 t 连续，下巴处无分界线
  {
    vec3 fine = c - cs;
    float sm = ss(m1.r) * skin * bf;
    c = mix(c, cb, sm * 0.62);
    c += fine * sm * 0.32;
  }

  // 美白：只提亮度、保持色相（肤色不变白得发灰），轻微降饱和
  {
    float Yu = dot(c, W);
    vec3 chroma = c - Yu;
    float Y2 = Yu + (1.0 - Yu) * 0.20;          // 线性提亮，上限保护
    Y2 = mix(Y2, sqrt(max(Y2, 0.0)), 0.11);     // 阴影柔化，更接近真实提亮的肤色
    Y2 += (Yu - dot(cb, W)) * 0.60;             // 保留五官明暗对比（立体感不被抹平）
    vec3 target = Y2 + chroma * (1.0 - 0.06 * m1.g);
    c = mix(c, target, ss(clamp(m1.g * 1.05, 0.0, 1.0)) * skin * bf);
  }

  // 红润(+)变暖 / 冷色(-)：通道由蒙版按脸烘焙
  vec3 warm = c*vec3(1.07,1.0,0.93)+vec3(0.025,0.0,-0.010);
  vec3 cool = c*vec3(0.955,1.0,1.055);
  c = mix(c, warm, ss(m1.b)*0.5*skin*bf);
  c = mix(c, cool, ss(m2.r)*0.5*skin*bf);

  // 亮眼（边缘柔化，不出现调整/未调整分界线）
  c = mix(c, c*1.24+0.035, ss(m2.g)*0.55);

  // 祛黑眼圈：比周边暗的提亮到接近周边
  float lavg = dot(cs, W);
  float deficit = clamp((lavg - dot(c,W))/max(lavg, 0.04), 0.0, 1.0);
  vec3 fixedc = cs + (c - cs)*0.35 + vec3(0.02,0.016,0.012);
  c = mix(c, fixedc, ss(m2.b)*deficit*1.15);

  // 牙齿美白：嘴部区域内低饱和偏亮的像素（强度在 mask3.G，同样不能放 alpha 通道）
  float sat = max(c.r,max(c.g,c.b)) - min(c.r,min(c.g,c.b));
  float teeth = smoothstep(0.16,0.05,sat)*smoothstep(0.30,0.55,dot(c,W));
  vec3 tw = mix(c, vec3(dot(c,W))*1.06+0.05, 0.85);
  c = mix(c, tw, ss(m3.g)*teeth);

  o = vec4(clamp(c, 0.0, 1.0), 1.0);
}`;

const FS_RESOLVE = `#version 300 es
precision highp float;
in vec2 vUv; out vec4 o;
uniform sampler2D uField;
void main(){
  vec4 s = texture(uField, vUv);
  o = vec4(s.gb / (1.0 + s.r), 0.0, 1.0);
}`;

const FS_MASKBLUR = `#version 300 es
precision highp float;
in vec2 vUv; out vec4 o;
uniform sampler2D uMask;
uniform vec2 uTexel;
void main(){
  float wts[5]; wts[0]=0.06; wts[1]=0.24; wts[2]=0.40; wts[3]=0.24; wts[4]=0.06;
  vec4 acc = vec4(0.0);
  for (int i=0;i<5;i++) acc += texture(uMask, vUv + (float(i)-2.0) * uTexel) * wts[i];
  o = acc;
}`;

const FS_MASKWARP = `#version 300 es
precision highp float;
in vec2 vUv; out vec4 o;
uniform sampler2D uMask, uDisp;
uniform vec2 uTexel;
void main(){
  vec2 d = texture(uDisp, vUv).rg;
  vec2 base = clamp(vUv - d, vec2(0.0), vec2(1.0));   // 与图像同一形变
  float wts[5]; wts[0]=0.06; wts[1]=0.24; wts[2]=0.40; wts[3]=0.24; wts[4]=0.06;
  vec4 acc = vec4(0.0);
  for (int i=0;i<5;i++) acc += texture(uMask, base + vec2(0.0, float(i)-2.0) * uTexel) * wts[i];
  o = acc;
}`;

const FS_BLIT = `#version 300 es
precision highp float;
in vec2 vUv; out vec4 o;
uniform sampler2D uImage;
uniform vec2 uImgSize, uViewSize;
uniform vec3 uView;
void main(){
  vec2 imgPx = (vUv*uViewSize - uView.xy)/uView.z;
  if (imgPx.x < 0.0 || imgPx.y < 0.0 || imgPx.x >= uImgSize.x || imgPx.y >= uImgSize.y) {
    o = vec4(0.063, 0.067, 0.078, 1.0);
    return;
  }
  o = vec4(texture(uImage, imgPx/uImgSize).rgb, 1.0);
}`;

const VS_SPLAT = `#version 300 es
layout(location=0) in vec2 aCorner;
layout(location=1) in vec4 aPR;   // x,y(场纹理texel坐标,y向下), r(texel), w(核峰值权重)
layout(location=2) in vec2 aD;    // 位移(uv单位)
uniform vec2 uFieldSize;
out vec2 vLocal;
out float vR;
out float vW;
out vec2 vD;
void main(){
  vLocal = aCorner * aPR.z;
  vR = aPR.z;
  vW = aPR.w;
  vD = aD;
  vec2 w = aPR.xy + vLocal;
  // 纹理坐标 t=0 对应 NDC y=-1；fuv.y=0 是图像顶部，因此 w.y=0（图像顶）必须落在 NDC y=-1（纹理 t=0）
  gl_Position = vec4(w.x/uFieldSize.x*2.0-1.0, w.y/uFieldSize.y*2.0-1.0, 0.0, 1.0);
}`;

const FS_SPLAT = `#version 300 es
precision highp float;
in vec2 vLocal; in float vR; in float vW; in vec2 vD;
out vec4 o;
void main(){
  float d = length(vLocal)/vR;
  float w = vW * pow(max(0.0, 1.0 - d*d), 2.0);
  o = vec4(w, vD.x*w, vD.y*w, 1.0);
}`;

function compile(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    throw new Error('shader: ' + gl.getShaderInfoLog(s));
  }
  return s;
}
function program(gl, vs, fs) {
  const p = gl.createProgram();
  gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, vs));
  gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    throw new Error('program: ' + gl.getProgramInfoLog(p));
  }
  const u = {};
  const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < n; i++) {
    const info = gl.getActiveUniform(p, i);
    u[info.name.replace('[0]', '')] = gl.getUniformLocation(p, info.name);
  }
  return { p, u };
}

function makeTex(gl, w, h, internal, format, type, filter) {
  const t = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, format, type, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return t;
}
function makeFBO(gl, tex) {
  const f = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, f);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  return f;
}

export class Renderer {
  constructor(canvas) {
    const gl = canvas.getContext('webgl2', { antialias: false, preserveDrawingBuffer: false, premultipliedAlpha: false });
    if (!gl) throw new Error('需要支持 WebGL2 的浏览器');
    this.gl = gl;
    this.extFloat = gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float');
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);

    this.quadVAO = gl.createVertexArray();
    gl.bindVertexArray(this.quadVAO);
    const qb = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, qb);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 1,-1, -1,1, 1,1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    this.pWarp = program(gl, VS_QUAD, FS_WARP);
    this.pBlur = program(gl, VS_QUAD, FS_BLUR);
    this.pCompose = program(gl, VS_QUAD, FS_COMPOSE);
    this.pBlit = program(gl, VS_QUAD, FS_BLIT);
    this.pSplat = program(gl, VS_SPLAT, FS_SPLAT);
    this.pResolve = program(gl, VS_QUAD, FS_RESOLVE);
    this.pMaskWarp = program(gl, VS_QUAD, FS_MASKWARP);
    this.pMaskBlur = program(gl, VS_QUAD, FS_MASKBLUR);

    // splat 实例缓冲
    this.splatVAO = gl.createVertexArray();
    gl.bindVertexArray(this.splatVAO);
    this.cornerBuf = gl.createBuffer();
    const corners = new Float32Array(65 * 2);   // 0号=圆心, 1..64=圆周
    for (let i = 0; i < 64; i++) {
      const a = i / 64 * Math.PI * 2;
      corners[(i + 1) * 2] = Math.cos(a); corners[(i + 1) * 2 + 1] = Math.sin(a);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.cornerBuf);
    gl.bufferData(gl.ARRAY_BUFFER, corners, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.instBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instBuf);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 24, 0);
    gl.vertexAttribDivisor(1, 1);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 24, 16);
    gl.vertexAttribDivisor(2, 1);
    // 圆盘索引（三角扇）
    const idx = [];
    for (let i = 1; i < 64; i++) { idx.push(0, i, i + 1); }
    idx.push(0, 64, 1);
    this.diskIdxCount = idx.length;
    this.diskIdxBuf = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.diskIdxBuf);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(idx), gl.STATIC_DRAW);

    gl.bindVertexArray(this.quadVAO);

    this.imgW = 0; this.imgH = 0;
    this.viewW = 0; this.viewH = 0;
    this.fieldW = 0; this.fieldH = 0;
    this.maskW = 0; this.maskH = 0;
    this.pointCount = 0;
    this.splatCap = 0;
  }

  _delViewFBOs() {
    const gl = this.gl;
    for (const k of ['warpTex', 'blurTex', 'blurSTex', 'tmpTex']) {
      if (this[k]) { gl.deleteTexture(this[k]); this[k] = null; }
    }
    for (const k of ['warpFBO', 'blurFBO', 'blurSFBO', 'tmpFBO']) {
      if (this[k]) { gl.deleteFramebuffer(this[k]); this[k] = null; }
    }
    this.viewW = 0; this.viewH = 0;
  }

  setImage(bitmap) {
    const gl = this.gl;
    this.imgW = bitmap.width; this.imgH = bitmap.height;
    if (this.imageTex) gl.deleteTexture(this.imageTex);
    this.imageTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.imageTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    // 位移场分辨率（长边1024）
    const s = 1024 / Math.max(this.imgW, this.imgH);
    this.fieldW = Math.max(16, Math.round(this.imgW * s));
    this.fieldH = Math.max(16, Math.round(this.imgH * s));
    if (this.fieldTex) gl.deleteTexture(this.fieldTex);
    if (this.fieldFBO) gl.deleteFramebuffer(this.fieldFBO);
    const fmt = this.extFloat ? gl.RGBA16F : gl.RGBA8;
    const typ = this.extFloat ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE;
    this.fieldTex = makeTex(gl, this.fieldW, this.fieldH, fmt, gl.RGBA, typ, gl.LINEAR);
    this.fieldFBO = makeFBO(gl, this.fieldTex);
    this.dispTex = makeTex(gl, this.fieldW, this.fieldH, fmt, gl.RGBA, typ, gl.LINEAR);
    this.dispFBO = makeFBO(gl, this.dispTex);
    this.groupsMeta = [];

    // 蒙版纹理
    const ms = Math.min(1, 1024 / Math.max(this.imgW, this.imgH));
    this.maskW = Math.max(16, Math.round(this.imgW * ms));
    this.maskH = Math.max(16, Math.round(this.imgH * ms));
    for (const k of ['mask1Tex', 'mask2Tex', 'mask3Tex', 'maskW1Tex', 'maskW2Tex', 'maskW3Tex', 'maskTmp1Tex', 'maskTmp2Tex', 'maskTmp3Tex']) {
      if (this[k]) gl.deleteTexture(this[k]);
      this[k] = makeTex(gl, this.maskW, this.maskH, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, gl.LINEAR);
    }
    for (const k of ['maskW1FBO', 'maskW2FBO', 'maskW3FBO', 'maskTmp1FBO', 'maskTmp2FBO', 'maskTmp3FBO']) {
      if (this[k]) gl.deleteFramebuffer(this[k]);
    }
    this.maskW1FBO = makeFBO(gl, this.maskW1Tex);
    this.maskW2FBO = makeFBO(gl, this.maskW2Tex);
    this.maskW3FBO = makeFBO(gl, this.maskW3Tex);
    this.maskTmp1FBO = makeFBO(gl, this.maskTmp1Tex);
    this.maskTmp2FBO = makeFBO(gl, this.maskTmp2Tex);
    this.maskTmp3FBO = makeFBO(gl, this.maskTmp3Tex);
    this._delViewFBOs();
  }

  resize(w, h, cssW, cssH) {
    if (this.viewW === w && this.viewH === h && this.warpFBO) {
      this.cssW = cssW; this.cssH = cssH;
      return;
    }
    const gl = this.gl;
    this._delViewFBOs();
    this.viewW = w; this.viewH = h;
    this.cssW = cssW || w; this.cssH = cssH || h;
    this.warpTex = makeTex(gl, w, h, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, gl.LINEAR);
    this.blurTex = makeTex(gl, w, h, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, gl.LINEAR);
    this.blurSTex = makeTex(gl, w, h, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, gl.LINEAR);
    this.tmpTex = makeTex(gl, w, h, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, gl.LINEAR);
    this.warpFBO = makeFBO(gl, this.warpTex);
    this.blurFBO = makeFBO(gl, this.blurTex);
    this.blurSFBO = makeFBO(gl, this.blurSTex);
    this.tmpFBO = makeFBO(gl, this.tmpTex);
  }

  updateField(groups /* Array<Float32Array>，每组=一个参数的控制点 [x,y,dx,dy,r,w]*n */) {
    const gl = this.gl;
    const valid = (groups || []).filter(g => g && g.length >= 6);
    const total = valid.reduce((a, g) => a + g.length / 6, 0);
    this.pointCount = total;
    this.groupsMeta = [];
    if (total === 0) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.dispFBO);
      gl.viewport(0, 0, this.fieldW, this.fieldH);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      return;
    }
    if (total * 24 > this.splatCap) {
      this.splatCap = Math.max(4096 * 24, total * 24 * 2);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.instBuf);
      gl.bufferData(gl.ARRAY_BUFFER, this.splatCap, gl.DYNAMIC_DRAW);
    }
    const fx = this.fieldW / this.imgW, fy = this.fieldH / this.imgH;
    const tmp = new Float32Array(total * 6);
    let o2 = 0;
    for (const g of valid) {
      const n = g.length / 6;
      this.groupsMeta.push({ offset: o2 / 6, count: n });
      for (let i = 0; i < n; i++) {
        tmp[o2]     = g[i * 6] * fx;
        tmp[o2 + 1] = g[i * 6 + 1] * fy;
        tmp[o2 + 2] = Math.max(1.0, g[i * 6 + 4] * fx);
        tmp[o2 + 3] = g[i * 6 + 5];
        tmp[o2 + 4] = g[i * 6 + 2] / this.imgW;
        tmp[o2 + 5] = g[i * 6 + 3] / this.imgH;
        o2 += 6;
      }
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instBuf);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, tmp);
  }

  // 每个参数独立解算位移场后加法累积（参数之间零干扰）
  _bakeField() {
    const gl = this.gl;
    this._unbindTexes();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.dispFBO);
    gl.viewport(0, 0, this.fieldW, this.fieldH);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (this.pointCount === 0) return;
    for (const meta of this.groupsMeta) {
      // (a) 本参数控制点 splat 进临时场
      this._unbindTexes();
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.fieldFBO);
      gl.viewport(0, 0, this.fieldW, this.fieldH);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      const p = this.pSplat;
      gl.useProgram(p.p);
      gl.bindVertexArray(this.splatVAO);
      gl.uniform2f(p.u.uFieldSize, this.fieldW, this.fieldH);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.instBuf);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 24, meta.offset * 24);
      gl.vertexAttribDivisor(1, 1);
      gl.enableVertexAttribArray(2);
      gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 24, meta.offset * 24 + 16);
      gl.vertexAttribDivisor(2, 1);
      gl.drawElementsInstanced(gl.TRIANGLES, this.diskIdxCount, gl.UNSIGNED_SHORT, 0, meta.count);
      gl.disable(gl.BLEND);
      // (b) 解算为位移并加法累积到 dispTex
      this._unbindTexes();
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.dispFBO);
      gl.viewport(0, 0, this.fieldW, this.fieldH);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      const q = this.pResolve;
      this._bindQuad(q);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.fieldTex);
      gl.uniform1i(q.u.uField, 0);
      gl.uniform1f(q.u.uFlipY, 1);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.disable(gl.BLEND);
    }
    this._unbindTexes();
  }

  updateMasks(canvas1, canvas2, canvas3) {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.mask1Tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvas1);
    gl.bindTexture(gl.TEXTURE_2D, this.mask2Tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvas2);
    gl.bindTexture(gl.TEXTURE_2D, this.mask3Tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, canvas3);
  }

  // 每张脸的面颊参考色 + 领地锚点（FS_COMPOSE 的 dY 窗与逐像素选脸用）
  setSkinRefs(refs, anchors) {
    this._skinRefs = refs || [];
    this._refAnch = anchors || [];
  }

  _setSkinRefs(p) {
    const gl = this.gl;
    const refs = this._skinRefs || [];
    const n = Math.min(8, refs.length);
    const a = [], r = [], cs = [];
    for (let i = 0; i < n; i++) {
      const an = (this._refAnch || [])[i] || { x: 0, y: 0 };
      a.push(an.x, an.y); r.push(refs[i][0], refs[i][1], refs[i][2], refs[i][3] || 0);
      cs.push(refs[i][4] !== undefined ? refs[i][4] : 0.05);
    }
    for (let i = n; i < 8; i++) { a.push(0, 0); r.push(0.6, -0.05, 0.09, 0); cs.push(0.05); }
    gl.uniform2fv(p.u.uAnch, a);
    gl.uniform4fv(p.u.uRef, r);
    gl.uniform1fv(p.u.uCr, cs);
    gl.uniform1i(p.u.uNF, n);
  }

  _bindQuad(prog) {
    const gl = this.gl;
    gl.useProgram(prog.p);
    gl.bindVertexArray(this.quadVAO);
  }

  _setView(prog, view, viewW, viewH) {
    const gl = this.gl;
    gl.uniform2f(prog.u.uImgSize, this.imgW, this.imgH);
    // 视图坐标统一用 CSS 像素（与 overlay 人脸框、鼠标坐标一致），
    // 实际渲染分辨率可以不同（dpr/上限缩放），由 vUv 归一化自动适配
    gl.uniform2f(prog.u.uViewSize, this.cssW, this.cssH);
    gl.uniform3f(prog.u.uView, view.ox, view.oy, view.scale);
  }

  _unbindTexes() {
    const gl = this.gl;
    for (let u = 0; u < 5; u++) {
      gl.activeTexture(gl.TEXTURE0 + u);
      gl.bindTexture(gl.TEXTURE_2D, null);
    }
  }

  // 渲染到屏幕。view:{scale, ox, oy}; opts:{compare, smoothA, smoothB, radii:[big,small](图像px)}
  render(view, opts = {}) {
    const gl = this.gl;
    const vw = this.viewW, vh = this.viewH;
    if (!vw || !this.imgW || !this.warpFBO) return;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, vw, vh);
    gl.clearColor(0.063, 0.067, 0.078, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (opts.compare) {
      const p = this.pBlit;
      this._bindQuad(p);
      this._setView(p, view, vw, vh);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.imageTex);
      gl.uniform1i(p.u.uImage, 0);
      gl.uniform1f(p.u.uFlipY, -1);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      return;
    }
    const hasWarp = this.pointCount > 0;

    // 1) 位移场（每个参数独立解算后累加）
    if (hasWarp) this._bakeField();

    // 2) 形变
    {
      this._unbindTexes();
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.warpFBO);
      gl.viewport(0, 0, vw, vh);
      const p = this.pWarp;
      this._bindQuad(p);
      this._setView(p, view, vw, vh);
      gl.uniform1f(p.u.uWarpOn, hasWarp ? 1 : 0);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.imageTex);
      gl.uniform1i(p.u.uImage, 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.dispTex);
      gl.uniform1i(p.u.uDisp, 1);
      gl.uniform1f(p.u.uFlipY, 1);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    // 3) 双边滤波（大/小半径）
    const needBlur = opts.needBlur !== false;
    if (needBlur) {
      const rBig = Math.min(24, Math.max(1, (opts.radiusBig || 8) * view.scale));
      const rSml = Math.min(12, Math.max(1, (opts.radiusSmall || 3) * view.scale));
      this._bilateral(this.warpTex, this.tmpFBO, rBig, 1, 0, 22);
      this._bilateral(this.tmpTex, this.blurFBO, rBig, 0, 1, 22);
      this._bilateral(this.warpTex, this.tmpFBO, rSml, 1, 0, 45);
      this._bilateral(this.tmpTex, this.blurSFBO, rSml, 0, 1, 45);
    }

    // 4) 合成到屏幕
    this._warpMasks();
    {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, vw, vh);
      const p = this.pCompose;
      this._bindQuad(p);
      this._setView(p, view, vw, vh);
      const t = (unit, tex, name) => {
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.uniform1i(p.u[name], unit);
      };
      t(0, this.warpTex, 'uWarped');
      t(1, needBlur ? this.blurTex : this.warpTex, 'uBlur');
      t(2, needBlur ? this.blurSTex : this.warpTex, 'uBlurS');
      t(3, this.maskW1Tex, 'uMask1');
      t(4, this.maskW2Tex, 'uMask2');
      t(5, this.maskW3Tex, 'uMask3');
      this._setSkinRefs(p);
      gl.uniform1f(p.u.uFlipY, -1);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
  }

  _bilateral(srcTex, dstFBO, radius, dx, dy, edgeK = 90) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, dstFBO);
    gl.viewport(0, 0, this.viewW, this.viewH);
    const p = this.pBlur;
    this._bindQuad(p);
    gl.uniform2f(p.u.uViewSize, this.cssW, this.cssH);
    gl.uniform2f(p.u.uDirR, dx * radius, dy * radius);
    gl.uniform1f(p.u.uEdgeK, edgeK);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, srcTex);
    gl.uniform1i(p.u.uTex, 0);
    gl.uniform1f(p.u.uFlipY, 1);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  // 蒙版羽化+随位移场变形：GPU 模糊 RGBA 全通道（边缘平滑渐变，无分界线）
  _warpMasks() {
    const gl = this.gl;
    if (!this.maskW1FBO || !this.mask1Tex) return;
    const sp = Math.max(1.5, this.maskW / 220);          // 模糊步距(蒙版px)
    const pass = (p, src, dstFBO, tx, ty, useDisp) => {
      this._unbindTexes();
      gl.bindFramebuffer(gl.FRAMEBUFFER, dstFBO);
      gl.viewport(0, 0, this.maskW, this.maskH);
      this._bindQuad(p);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, src);
      gl.uniform1i(p.u.uMask, 0);
      gl.uniform2f(p.u.uTexel, tx, ty);
      if (useDisp) {
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, this.dispTex);
        gl.uniform1i(p.u.uDisp, 1);
      }
      gl.uniform1f(p.u.uFlipY, 1);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    };
    pass(this.pMaskBlur, this.mask1Tex, this.maskTmp1FBO, sp / this.maskW, 0, false);
    pass(this.pMaskBlur, this.mask2Tex, this.maskTmp2FBO, sp / this.maskW, 0, false);
    pass(this.pMaskBlur, this.mask3Tex, this.maskTmp3FBO, sp / this.maskW, 0, false);
    pass(this.pMaskWarp, this.maskTmp1Tex, this.maskW1FBO, 0, sp / this.maskH, true);
    pass(this.pMaskWarp, this.maskTmp2Tex, this.maskW2FBO, 0, sp / this.maskH, true);
    pass(this.pMaskWarp, this.maskTmp3Tex, this.maskW3FBO, 0, sp / this.maskH, true);
    this._unbindTexes();
  }

  // 调试：读取FBO内容统计（真实位移 = gb/(1+r)）
  debugStats(tex, fbo, w, h) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    const buf = new Float32Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.FLOAT, buf);
    let nz = 0, maxv = 0, sum = 0;
    for (let i = 0; i < w * h * 4; i += 4) {
      const dx = buf[i], dy = buf[i + 1];
      const m = Math.hypot(dx, dy);
      if (m > 1e-4) { nz++; sum += m; if (m > maxv) maxv = m; }
    }
    return { nz, total: w * h, max: maxv, avg: nz ? sum / nz : 0 };
  }

  get fieldStats() { return this.debugStats(this.dispTex, this.dispFBO, this.fieldW, this.fieldH); }

  // 调试：读回整个位移场（RGBA16F，r=Σw gb=ΣwΔ），返回 Uint16 无法直接算 → 转 Float32 位移
  readFieldDisp() {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.dispFBO);
    const raw = new Float32Array(this.fieldW * this.fieldH * 4);
    gl.readPixels(0, 0, this.fieldW, this.fieldH, gl.RGBA, gl.FLOAT, raw);
    const d = new Float32Array(this.fieldW * this.fieldH * 2);
    for (let i = 0, j = 0; i < this.fieldW * this.fieldH; i++, j += 2) {
      d[j] = raw[i * 4];
      d[j + 1] = raw[i * 4 + 1];
    }
    return { w: this.fieldW, h: this.fieldH, d };
  }

  // 全尺寸导出渲染，返回 {data:Uint8Array, w, h}
  async renderFull(opts = {}) {
    const gl = this.gl;
    const W = this.imgW, H = this.imgH;
    const needBlur = opts.needBlur !== false;
    const hasWarp = this.pointCount > 0;
    // 全尺寸FBO
    const mk = () => {
      const t = makeTex(gl, W, H, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, gl.LINEAR);
      return [t, makeFBO(gl, t)];
    };
    const [warpTex, warpFBO] = mk();
    const [tmpTex, tmpFBO] = mk();
    const [blurTex, blurFBO] = mk();
    const [blurSTex, blurSFBO] = mk();
    const [outTex, outFBO] = mk();
    const view = { scale: 1, ox: 0, oy: 0 };
    const oldW = this.viewW, oldH = this.viewH, oldCw = this.cssW, oldCh = this.cssH;
    this.viewW = W; this.viewH = H; this.cssW = W; this.cssH = H;
    const old = [this.warpTex, this.tmpTex, this.blurTex, this.blurSTex, this.warpFBO, this.tmpFBO, this.blurFBO, this.blurSFBO];
    [this.warpTex, this.tmpTex, this.blurTex, this.blurSTex, this.warpFBO, this.tmpFBO, this.blurFBO, this.blurSFBO] = [warpTex, tmpTex, blurTex, blurSTex, warpFBO, tmpFBO, blurFBO, blurSFBO];
    try {
      if (hasWarp) this._bakeField();
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.warpFBO);
      gl.viewport(0, 0, W, H);
      {
        this._unbindTexes();
        const p = this.pWarp;
        this._bindQuad(p);
        this._setView(p, view, W, H);
        gl.uniform1f(p.u.uWarpOn, hasWarp ? 1 : 0);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, this.imageTex);
        gl.uniform1i(p.u.uImage, 0);
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, this.dispTex);
        gl.uniform1i(p.u.uDisp, 1);
        gl.uniform1f(p.u.uFlipY, 1);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      }
      if (needBlur) {
        this._bilateral(this.warpTex, this.tmpFBO, opts.radiusBig || 8, 1, 0, 22);
        this._bilateral(this.tmpTex, this.blurFBO, opts.radiusBig || 8, 0, 1, 22);
        this._bilateral(this.warpTex, this.tmpFBO, opts.radiusSmall || 3, 1, 0, 45);
        this._bilateral(this.tmpTex, this.blurSFBO, opts.radiusSmall || 3, 0, 1, 45);
      }
      this._warpMasks();
      gl.bindFramebuffer(gl.FRAMEBUFFER, outFBO);
      gl.viewport(0, 0, W, H);
      {
        this._unbindTexes();
        const p = this.pCompose;
        this._bindQuad(p);
        this._setView(p, view, W, H);
        const t = (unit, tex, name) => {
          gl.activeTexture(gl.TEXTURE0 + unit);
          gl.bindTexture(gl.TEXTURE_2D, tex);
          gl.uniform1i(p.u[name], unit);
        };
        t(0, this.warpTex, 'uWarped');
        t(1, needBlur ? this.blurTex : this.warpTex, 'uBlur');
        t(2, needBlur ? this.blurSTex : this.warpTex, 'uBlurS');
        t(3, this.maskW1Tex, 'uMask1');
        t(4, this.maskW2Tex, 'uMask2');
        t(5, this.maskW3Tex, 'uMask3');
        this._setSkinRefs(p);
        gl.uniform1f(p.u.uFlipY, 1);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      }
      // 读回
      const buf = new Uint8Array(W * H * 4);
      gl.bindFramebuffer(gl.FRAMEBUFFER, outFBO);
      gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, buf);
      return { data: buf, w: W, h: H };
    } finally {
      for (const [t, f] of [[warpTex, warpFBO], [tmpTex, tmpFBO], [blurTex, blurFBO], [blurSTex, blurSFBO], [outTex, outFBO]]) {
        gl.deleteTexture(t); gl.deleteFramebuffer(f);
      }
      this.viewW = oldW; this.viewH = oldH; this.cssW = oldCw; this.cssH = oldCh;
      [this.warpTex, this.tmpTex, this.blurTex, this.blurSTex, this.warpFBO, this.tmpFBO, this.blurFBO, this.blurSFBO] = old;
    }
  }
}
