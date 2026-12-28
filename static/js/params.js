// 参数定义：与 list.txt 一一对应
// type: slider(默认 -100~100) / range0(0~100) / switch(开关)
export const GROUPS = [
  {
    id: 'beauty', name: '人像美容', subs: [
      {
        id: 'r3d', name: '3D重塑', params: [
          { id: 'r3dPitch', name: '上下' },
          { id: 'r3dYaw', name: '左右' },
          { id: 'r3dRoll', name: '倾斜' },
          { id: 'crown', name: '颅顶' },
          { id: 'forehead', name: '额头' },
          { id: 'midface', name: '中庭' },
          { id: 'philtrum', name: '人中' },
          { id: 'lowerjaw', name: '下庭' },
          { id: 'shortface', name: '短脸' },
        ]
      },
      {
        id: 'shape', name: '脸型', params: [
          { id: 'faceWidth', name: '脸宽' },
          { id: 'smallFace', name: '小脸' },
          { id: 'temple', name: '太阳穴' },
          { id: 'cheekbone', name: '颧骨' },
          { id: 'chinLen', name: '下巴长短' },
          { id: 'dblChin', name: '去双下巴' },
          { id: 'pointChin', name: '尖下巴' },
          { id: 'vFace', name: 'V脸' },
          { id: 'jawAngle', name: '下颌角' },
          { id: 'hairline', name: '发际线' },
        ]
      },
      {
        id: 'brow', name: '眉毛', params: [
          { id: 'browY', name: '上下' },
          { id: 'browThick', name: '粗细' },
          { id: 'browLen', name: '长短' },
          { id: 'browGap', name: '间距' },
          { id: 'browInnerGap', name: '眉头间距' },
          { id: 'browTilt', name: '倾斜' },
          { id: 'browPeak', name: '眉峰' },
        ]
      },
      {
        id: 'eye', name: '眼睛', params: [
          { id: 'eyeSize', name: '大小' },
          { id: 'eyeY', name: '上下' },
          { id: 'eyeOpen', name: '眼高' },
          { id: 'eyeLen', name: '长度' },
          { id: 'eyeDist', name: '眼距' },
          { id: 'irisSize', name: '眼瞳大小' },
          { id: 'innerCorner', name: '内眼角' },
          { id: 'outerCorner', name: '外眼角' },
          { id: 'eyeTilt', name: '倾斜' },
          { id: 'lowerLid', name: '眼睑下至' },
          { id: 'eyeTailUp', name: '眼尾上扬' },
        ]
      },
      {
        id: 'nose', name: '鼻子', params: [
          { id: 'noseW', name: '大小' },
          { id: 'noseH', name: '鼻高' },
          { id: 'alar', name: '鼻翼' },
          { id: 'noseRoot', name: '山根' },
          { id: 'noseBridge', name: '鼻梁' },
          { id: 'noseTip', name: '鼻尖' },
        ]
      },
      {
        id: 'mouth', name: '嘴唇', params: [
          { id: 'mouthSize', name: '大小' },
          { id: 'mouthW', name: '宽度' },
          { id: 'mouthY', name: '上下' },
          { id: 'mouthTilt', name: '倾斜' },
          { id: 'mouthX', name: '左右' },
          { id: 'mLip', name: 'M唇' },
          { id: 'lipFull', name: '丰唇' },
          { id: 'smile', name: '微笑' },
        ]
      },
    ]
  },
  {
    id: 'skin', name: '皮肤精修', params: [
      { id: 'blemish', name: '祛斑祛痘', type: 'switch' },
      { id: 'smooth', name: '磨皮', type: 'range0' },
      { id: 'white', name: '美白', type: 'range0' },
      { id: 'rosy', name: '红润' },
    ]
  },
  {
    id: 'eyecolor', name: '眼部精修', params: [
      { id: 'eyeGlow', name: '亮眼', type: 'range0' },
      { id: 'darkCircle', name: '祛黑眼圈', type: 'range0' },
    ]
  },
  {
    id: 'teeth', name: '牙齿美化', params: [
      { id: 'teethWhite', name: '牙齿美白', type: 'range0' },
    ]
  },
  {
    id: 'body', name: '全身美型', params: [
      { id: 'legThin', name: '瘦腿' },
      { id: 'waistThin', name: '瘦腰' },
      { id: 'hipLift', name: '美胯' },
      { id: 'breast', name: '丰胸' },
      { id: 'armThin', name: '瘦手臂' },
      { id: 'shoulderW', name: '肩宽' },
      { id: 'squareShoulder', name: '直角肩' },
      { id: 'swanNeck', name: '天鹅颈' },
      { id: 'neckThick', name: '脖子粗细' },
      { id: 'neckLen', name: '脖子长短' },
      { id: 'smallHead', name: '小头' },
    ]
  },
];

export const PARAM_DEFS = {};
for (const g of GROUPS) {
  if (g.params) for (const p of g.params) PARAM_DEFS[p.id] = { ...p, group: g.id };
  if (g.subs) for (const s of g.subs) for (const p of s.params) PARAM_DEFS[p.id] = { ...p, group: g.id, sub: s.id };
}

export function defaultParams() {
  const o = {};
  for (const id in PARAM_DEFS) o[id] = 0;
  return o;
}

export function paramRange(def) {
  if (def.type === 'range0') return { min: 0, max: 100 };
  if (def.type === 'switch') return { min: 0, max: 1 };
  return { min: -100, max: 100 };
}
