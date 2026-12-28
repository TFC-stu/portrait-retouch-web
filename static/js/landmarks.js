// MediaPipe FaceMesh 478 关键点索引（仅使用高置信度的经典索引，其余位置由几何推导）
export const IDX = {
  chin: 152,            // 下巴底
  headTop: 10,          // 额顶（发际线中点附近）
  cheekL: 234,          // 左脸颊边缘（图像左）
  cheekR: 454,          // 右脸颊边缘（图像右）
  noseTip: 1,
  noseBottom: 2,        // 鼻中隔底
  noseBridgeTop: 168,   // 山根（两眼之间）
  noseBridgeMid: 6,
  browInnerL: 55, browInnerR: 285,
  browOuterL: 46, browOuterR: 276,
  // 眼睛轮廓（图像左眼 = 主体右眼）
  eyeALeft: 33, eyeARight: 133, eyeATop: 159, eyeABottom: 145,
  eyeBLeft: 362, eyeBRight: 263, eyeBTop: 386, eyeBBottom: 374,
  irisAC: 468, irisBC: 473,
  mouthL: 61, mouthR: 291, mouthTop: 0, mouthBottom: 17, mouthInTop: 13, mouthInBottom: 14,
};

// 面部外轮廓（36点环）
export const OVAL = [10,338,297,332,284,251,389,356,454,323,361,288,397,365,379,378,400,377,152,148,176,149,150,136,172,58,132,93,234,127,162,21,54,103,67,109];

// 眼睛 16 点环
export const EYE_A = [33,246,161,160,159,158,157,173,133,155,154,153,145,144,163,7];
export const EYE_B = [362,398,384,385,386,387,388,466,263,249,390,373,374,380,381,382];
export const IRIS_A = [468,469,470,471,472];
export const IRIS_B = [473,474,475,476,477];

// 眉毛（上排 + 下排）
export const BROW_A_UP = [70,63,105,66,107];
export const BROW_A_LO = [46,53,52,65,55];
export const BROW_B_UP = [300,293,334,296,336];
export const BROW_B_LO = [276,283,282,295,285];

// 嘴唇外环 / 内环
export const MOUTH_OUTER = [61,146,91,181,84,17,314,405,321,375,291,409,270,269,267,0,37,39,40,185];
export const MOUTH_INNER = [78,95,88,178,87,14,317,402,318,324,308,415,310,311,312,13,82,81,80,191];

// 嘴角及邻近点（微笑用）
export const CORNER_A = [61,146,91,40,185,76];   // 图像左嘴角区
export const CORNER_B = [291,375,321,269,409,306]; // 图像右嘴角区

// 全部五官点集合（用于 3D 旋转等整体操作）
export const ALL_FEATURES = [
  ...OVAL, ...EYE_A, ...EYE_B, ...IRIS_A, ...IRIS_B,
  ...BROW_A_UP, ...BROW_A_LO, ...BROW_B_UP, ...BROW_B_LO,
  ...MOUTH_OUTER, ...MOUTH_INNER,
  1, 2, 5, 6, 168, 195, 197, 4, 45, 220, 115, 131, 49, 102, 129, 275, 331, 358, 279, 340, 270, 441, 272, 98, 327, 96, 97, 326, 326,
];

// MediaPipe Pose 33 点索引
export const POSE = {
  nose: 0, earL: 7, earR: 8,
  shoulderL: 11, shoulderR: 12,
  elbowL: 13, elbowR: 14,
  wristL: 15, wristR: 16,
  hipL: 23, hipR: 24,
  kneeL: 25, kneeR: 26,
  ankleL: 27, ankleR: 28,
};
