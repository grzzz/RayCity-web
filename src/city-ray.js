/**
 * city-ray.js — 像素射线城市（?m=ray）
 *
 * 整屏 = 1 次绘制（屏幕四边形，2 个三角面）；所有楼体 0 三角面。
 * 每个像素在片元里朝城里打一条视线，按「96 m 楼格 DDA → 格内楼栋带朝向盒(OBB)求交 → 凸出件解析盒（局部坐标）」求最近命中，
 * 命中后把那一栋楼的数填进全局量，调和 ?m=func 完全同一份 shadeBuildingSurface 楼皮着色。
 * 楼栋数据来自 skyline 沿路两侧布点（skyline-buildings，由 inst-plan.js 排好表、setInstPlan 传进显卡）。
 *
 *   · 阴影：从命中点朝主光方向再走一遍同样的楼格 + 楼盒，没有阴影贴图；
 *     白天主光是太阳、夜里换成月亮（(太阳反向)，偏冷蓝），太阳/月亮方向随时刻连续转动，阴影跟着转。
 *     不算阴影的直接光面（背光面）直接跳过阴影求交：阴影只对受光像素有意义。
 *   · 玻璃反射：撞在窗玻璃上的像素朝镜面方向再打一条视线（同一个城市求交），把映出的对街楼、
 *     天空、地面、胶囊按菲涅尔（越斜越亮）叠进玻璃里；反射视线只再走一层，不递归。
 *   · 无雾、不限视野距离：视线一路走到命中、走出城市边界或降到地面为止。
 *   · 碰撞：由 main.js 用 plan 的带朝向盒子推胶囊（和画法无关）。
 *   · 数据：整座城 = 5 张浮点纹理（楼表 6 纹素/栋、96 m 楼格表、楼格引用表、凸出件表、立面规则特征表），
 *     整城一次传进显卡常驻，没有按块加载 / 卸载。
 *   · 胶囊：直接解析求交，画在同一个全屏片元里（不额外占一次绘制）。
*   · 分析用开关（不影响默认画面）：uShadowMax 阴影射线最远距离（默认 450 m，0=不限）、
*     uReflMax 反射视线最远距离（0=不限）、uReflMin 反射权重门槛、uDbg 调试视图（1 玻璃遮罩 / 2 纯反射色）。
 *   · ?coarse=2|4 粗求面 + 细着色实验（默认关）：第 1 遍 1/N 分辨率只求「哪栋楼哪张面」，写 8 位三通道粗图；
 *     第 2 遍全分辨率按粗图平面精确求交，九宫格邻格不同或求交点出面边界就退回完整主视线。
 *     uCoarseDbg 仅分析用：1 跳过邻格检查，2 强制全退回。
 *   · ?detail=0|1、?detailR=200 立面规则细节实验（默认开，200 m）：
 *     非商业楼（住宅/贫民/公寓…）按「楼型底子 + 每栋掷骰子」带一套统一规则条目：阳台、防盗窗（有的楼只装到某层）、
 *     每窗空调外机、正门 + 布/混凝土雨棚 + 门廊立柱、落水管、屋顶水塔；每栋开/关不同、同一套公式全城共用。
 *     近处（distance < uDetailR）：几何遍里只对命中的那一格墙测它自己的 1~3 个小盒（不扫全城，成本只跟屏幕上落在细节上的像素量有关）；
 *     远处：着色遍里按同一套格子公式直接画在墙面上（平涂，无几何）。水塔走凸出件表（远处也是实体，保轮廓）。
 *     ?detail=0 时全城只留平面画法，方便同页对比。
 *   · 远景降级（距离换性能，默认开，阈值 uFarDist 默认 1000 m：即命中距离 > uFarDist 的像素）：
 *     第一档 uFarOn：远处玻璃不打反射射线、不打阴影射线；地面路网按像素足迹退化（foot 大过车道线/路面就不画细纹）；
 *       海面/空地走 128² 地形最大高度粗格跳过步进；高架只留桥面/桥体箱（跳过护栏内壁、分隔带、桥墩）。
 *     第二档 uFarBlock：远处不再逐栋求交 + 跑楼皮，改在街区格上找第一个有楼的街区，按「街区最高楼顶 + 整块占地」
 *       出一只盒（traceBlockFar）；着色用上传时算好的街区平均墙色 + 条纹窗格 blockFarColor。
 *     命中表的 bi 用 -7 表示远景街区盒，face 通道照旧存面号 0..5。
 *     开关：?far=0 关第一档，?farBlock=0 关第二档，?farDist=1200 改阈值。
 *   · 候选楼初筛（默认开，?cull=0 关，uCullPack）：每个楼格引用纹素自带「楼号 + 按楼朝向算好的紧外包盒」，
 *     一纹素就能把打不中这只盒的候选楼筛掉（旧做法要读楼表 3 纹素 + 用外接圆方盒，面积大好几倍）。
 *
 * 楼表布局（每栋 6 个 RGBA 纹素 = 24 个浮点）：
 *   t0: x, z, w, d
 *   t1: top(盒顶=楼高), floors(总层数含一层), fh(标准层层高), firstH(一层层高)
 *   t2: seed, shop, style, wallP(0xRRGGBB 当浮点)
 *   t3: trimP, roofP, glassP, frameP
 *   t4: bandP, signP, kindIdx, plinth(勒脚高)
 *   t5: cos(yaw), sin(yaw), baseY(楼底世界高度，旧海岛/平地=0), 凸出件表起点*16 + 个数
 * 96 m 楼格表（N×N 纹素，N=250）：(格内引用起始号, 引用数, 格内最高盒顶, 格内楼栋面积加权均墙色 0xRRGGBB)
 * 楼格引用表（512 宽）：每纹素 .x = 楼号；凸出件表：每盒 2 纹素，楼自身局部坐标（front = 局部 -z 面）。
 */

import * as THREE from '../vendor/three.module.js';
import { KINDS, PITCH_X, PITCH_Z, ST_X, ST_Z, BLOCK_W, BLOCK_D } from './city-plan.js';
import {
  SKIN_GLSL, FACADE_LAYOUT_GLSL, SUN_INTENSITY, HEMI_INTENSITY, AMB_INTENSITY, SKY_HORIZON, SKY_ZENITH, SHOP_KIND_IDX,
} from './city-view.js';

const INV_PI = 1 / Math.PI;

const RAY_VERT = /* glsl */`
void main() {
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const RAY_FRAG = /* glsl */`
precision highp float;
precision highp int;

/* ===== 编译期裁剪能力宏：拆段程序只把 main 能走到的函数送进 FXC（只减死代码，不改运行期行为） =====
   旧单程序 / 三遍式 / REUSE / FP_ISLAND 走 RAY_IC_ALL 全量；SPLIT_SHADOW 只做阴影求交，不带海岛/路网求交与着色。
   实测 FXC 对单个大程序的优化耗时是超线性的：把每遍用不到的段在源码里裁掉，冷启动编译才能从 48 s 降到 ~7 s。 */
#if defined(FP_ISLAND) || (!defined(SPLIT_SHADOW) && !defined(FP_PRESENT) && !defined(FP_ISL_GROUND) && !defined(FP_ISL_ELEV) && !defined(FP_ISL_CITY) && !defined(FP_CITY) && !defined(FP_BASE) && !defined(FP_SKIN_SHOP) && !defined(FP_SKIN_STREET) && !defined(FP_SKIN_PLAIN) && !defined(FP_SKIN_ALL) && !defined(FP_RGEO_ISLG) && !defined(FP_RGEO_ISLE) && !defined(FP_RGEO_CITY) && !defined(FP_RGEO_CAPS) && !defined(FP_RSHADE))
#define RAY_IC_ALL 1
#endif
#if defined(RAY_IC_ALL)
#define RAY_IC_TERR_WALK 1
#define RAY_IC_TERR_NORM 1
#define RAY_IC_TERR_NOISE 1
#define RAY_IC_NRM_PACK 1
#define RAY_IC_SAFE_DIR2 1
#define RAY_IC_TRACE_GROUND 1
#define RAY_IC_ROAD_COMMON 1
#define RAY_IC_ROAD_SOLID 1
#define RAY_IC_ROAD_WALLS 1
#define RAY_IC_OLD_ELEV 1
#define RAY_IC_ROAD_TRACE 1
#endif
#if defined(FP_ISL_GROUND) || defined(FP_ISL_CITY) || defined(FP_RGEO_ISLG) || defined(FP_RGEO_ISL) || defined(FP_RGEO_CITY)
#define RAY_IC_TERR_WALK 1
#define RAY_IC_TERR_NORM 1
#define RAY_IC_SAFE_DIR2 1
#define RAY_IC_TRACE_GROUND 1
#endif
#if defined(FP_ISL_ELEV) || defined(FP_RGEO_ISLE) || defined(FP_RGEO_ISL) || defined(FP_RGEO_CITY)
#define RAY_IC_NRM_PACK 1
#define RAY_IC_SAFE_DIR2 1
#define RAY_IC_ROAD_COMMON 1
#define RAY_IC_ROAD_TRACE 1
#if defined(ROAD_PACK)
#if !defined(ROAD_WALL_ONLY)
#define RAY_IC_ROAD_SOLID 1
#endif
#if !defined(ROAD_SOLID_ONLY)
#define RAY_IC_ROAD_WALLS 1
#endif
#else
#define RAY_IC_OLD_ELEV 1
#define RAY_IC_ROAD_SOLID 1
#define RAY_IC_ROAD_WALLS 1
#endif
#endif
#if defined(RAY_IC_ROAD_WALLS) || defined(RAY_IC_OLD_ELEV)
#define RAY_IC_TERR_WALK 1
#endif
#if defined(FP_BASE) || defined(FP_RSHADE)
#define RAY_IC_TERR_WALK 1
#define RAY_IC_TERR_NORM 1
#define RAY_IC_TERR_NOISE 1
#define RAY_IC_NRM_PACK 1
#define RAY_IC_ROAD_COMMON 1
#endif

uniform sampler2D uBuild;
uniform sampler2D uBlock;   // 96 m 楼格表（N×N RGBA32F）：(起始引用号, 引用数, 格内最高盒顶, 格内楼栋均墙色)
uniform sampler2D uBldRef;  // 楼格引用表（每纹素带齐 楼号 + 该格系下的紧外包盒编码，见 inst-plan.js）
uniform int uBldRefW;
uniform float uCullPack;    // 1=候选楼用引用纹素里的紧外包盒单纹素初筛（按朝向的紧 AABB）；0=退回楼表外包圆（同页对比开关）
uniform sampler2D uAttTex;  // 预计算凸出件盒子表（楼自身局部坐标）：每盒 2 个 RGBA32F 纹素 (xmin,ymin,zmin,xmax)+(ymax,zmax,0,0)
uniform float uAttBound;    // 1=商业凸出件先用“所有凸出件集合盒”粗筛再逐个测，0=直接全测（同页对比开关）
uniform sampler2D uFeatTex; // 每栋楼 1 个 RGBA32F 纹素：立面规则特征 (flags 位, 防盗窗装到第几层, 随机数, 0)
uniform int uFeatW;
uniform float uDetailOn;    // 1=近处立面规则细节（实体小盒求交）开；0=全城只用平面画法（同页对比开关）
uniform float uDetailR;     // 立面实体细节半径（米）：比这更远的墙只做平面画法，默认 200 m
uniform sampler2D uGeo;     // 第 1 遍主视线命中表（楼号/距离/凸出件/面号）
uniform sampler2D uShadowTex; // 第 2 遍阴影表（1=受光 / 0=被挡）
uniform sampler2D uSkinTex;   // 拆段管线：楼皮着色中间结果（rgb=反射前颜色，a=玻璃权）
uniform sampler2D uRefl0;     // 拆段管线：反射命中表 A（kind, t, id/surf, aux）
uniform sampler2D uRefl1;     // 拆段管线：反射命中表 B（法线）
uniform float uRgeoMode;      // 0=反射求交写命中表 / 1=写反射法线（ANGLE 下浮点 MRT 极慢，拆两次单目标绘制）
uniform int uTexW;
uniform int uNx;
uniform int uNz;
uniform float uHalf;
uniform float uPitchX;
uniform float uPitchZ;
uniform float uStX;
uniform float uStZ;
uniform float uBlockW;
uniform float uBlockD;
uniform mat4 uInvVP;
uniform vec2 uRes;
uniform float uPixAng;
uniform vec3 uSunDir;
uniform vec3 uSunLight;
uniform vec3 uHemiSky;
uniform vec3 uHemiGround;
uniform vec3 uAmb;
uniform vec3 uFogCol;
uniform float uAA;
uniform float uSkin;
uniform float uShopKind;
uniform vec3 uBase;
uniform vec3 uCoping;
uniform vec3 uPaving;
uniform vec3 uAsphalt;
uniform vec3 uPave;
uniform vec3 uLine;
uniform vec3 uSkyHorizon;
uniform vec3 uSkyZenith;
uniform float uGlow;
uniform float uShadowOn;
uniform float uRefl;
uniform float uShadowMax;   // 阴影射线最远查多远（米）；0 = 不限（升过全城最高楼顶自动停）
uniform float uReflMax;     // 反射视线最远查多远（米）；0 = 不限
uniform float uReflMin;     // 玻璃反射权重低于这个值就不打反射视线（0 = 全部打）
uniform float uDbg;         // 分析用：0 正常；1 玻璃遮罩；2 纯反射色（其余像素黑）
uniform vec3 uPlayer;
uniform float uShowPlayer;
uniform float uMaxTop;
uniform float uReuseMask;
uniform float uCoarseOn;
uniform sampler2D uCoarseTex;
uniform vec2 uCoarseRes;
uniform float uCoarseScale;
uniform float uPassMode;
uniform float uCoarseDbg;   // 分析用：0 正常；1 跳过邻格检查（尽量走粗路径）；2 强制全部退回完整主视线

/* 海岛地面（地形 / 水面 / 路网 / 高架）：uIslandOn=1 时替代 y=0 平面与地面格子。
   高度：世界 y = 原数据高度 + uIslOff（uIslOff = -groundY，城市台地和路面落在 y=0，函数楼照旧站在 y=0）。 */
uniform sampler2D uIslTerrain;
uniform sampler2D uIslTerrH;          // 高度专用 R32F + 硬件双线性（skyline 地形；不支持浮点线性时回退 uIslTerrain）
uniform float uIslTerrLinear;         // 1=用 uIslTerrH 硬件双线性采样
uniform sampler2D uIslGroundGrid;
uniform sampler2D uIslElevSpan;      // 桥面段图元（解析棱柱）4 纹素/段
uniform sampler2D uIslElevMeta;
uniform sampler2D uIslElevRef;       // 每引用 2 纹素：0=(id,cx,cz,rad) 圆粗筛 1=定向矩形+高度带快筛
/* 小表拼成一张图集：地形最大高(128²) | 256 m 粗格 | 1024 m 顶层格 并排，下面依次是桥墩图元、地面路段。
   合并只为少占采样器槽（每个着色器程序最多 16 个采样器）。 */
uniform sampler2D uIslAux;
uniform vec2 uIslElevPillarOff;
uniform vec2 uIslElevCoarseOff;
uniform vec2 uIslElevTopOff;
uniform vec2 uIslGroundSegOff;
uniform float uIslandOn;
uniform float uIslVarTerr;    // 1=公式地形（高度场直接是世界 y，变高度步进）；0=旧海岛（平岛+0.42 抬升）
uniform float uBldOn;         // 1=楼体参与求交；0=整层关掉（层次对比）
uniform float uHideBld;       // >=0：主视线 / 阴影 / 反射都跳过这一栋，留给 3D 混合通道的替身楼；-1=不隐藏
uniform float uIslGroundOn;   // 地形/地面
uniform float uIslWaterOn;    // 海/河水面
uniform float uIslRoadOn;     // 路网层（新默认统一路网：地面路网——贴地路段 + 贴地路口面 + 贴地侧墙/节点侧墙；旧海岛=地面路网）
uniform float uRoadBridgeOn;  // 桥梁层（统一路网的桥梁部分：高架/桥梁路段含桥面与侧墙 + 高架路口面 + 高架节点侧墙；桥墩/桥跨在 3D 叠加层同开关）
uniform float uIslElevOn;     // 旧海岛高架 / 立交 / 跨河桥
uniform float uRoadSink;      // 路面允许低于命中地形多少米仍算路面（防 1024 地形顶进贴地路面）
/* 统一路网层（skyline-roads.js）：uRoadMode=1 时 islTraceElev / islShadeHit 走统一道路段表 */
uniform sampler2D uRoadGrid;  // 256 宽图集：前 256 行=粗格(引用起点,引用数,最低y,最高y)，之后=引用表(每纹素一个图元引用)
uniform sampler2D uRoadSeg;   // 道路段表（4 纹素/段）
uniform float uRoadMode, uRoadGridN, uRoadGridCell, uRoadRefW, uRoadRefRow0, uRoadSegW, uRoadYLo, uRoadYHi, uRoadNSegs, uRoadNJuncs, uRoadWallTex, uRoadNodeTex;
/* 真实标线层（skyline-roads.js buildSkylineMarksPack，数据源 skyline-marks.bin.gz）：
   uMarksData = 2048 宽 RGBA32F：前 2*M 纹素=标线三角 (x0,z0,x1,z1)/(x2,z2,y,0)，其后每纹素 2 格 (引用起点, 引用数)；
   uMarksRef  = 2048 宽 R32F：按格引用表（每纹素一个三角号）。全在 RAY 里 texelFetch 判定，0 三角面 / 0 绘制调用 */
uniform sampler2D uMarksData;
uniform sampler2D uMarksRef;
uniform float uMarksOn, uMarksHalf, uMarksCell, uMarksGN, uMarksGridBase, uMarksYTol;
uniform int uLoopMarks;    // 单格标线引用上限（8 m 格实测最多 66）
uniform float uIslTerrainN, uIslTerrainHalf, uIslMapHalf, uIslZoneN;
uniform float uIslGroundCell, uIslGroundN, uIslGroundRefW, uIslGroundRefRow;
uniform float uIslElevCell, uIslElevN, uIslElevRefW, uIslElevNSpan;
uniform float uIslElevCoarseN, uIslElevCoarseCell;
uniform float uIslElevTopN, uIslElevTopCell, uIslElevYLo, uIslElevYHi;
uniform float uIslOff, uIslWalkPlane, uIslWaterPlane;
uniform float uIslTerrMaxN;            // 地形粗格最大高表边长（128）
uniform float uFarOn;                 // 第一档远景降级开关（远处不打反射/阴影、路网退化、海面粗格跳过、高架只留桥体）
uniform float uFarBlock;              // 第二档远景街区整块盒开关
uniform float uFarDist;               // 远景起点距离（米），命中距离 > uFarDist 的像素走远景档
/* 循环上界故意用 uniform 传入（值 = 原来的字面常数）：让编译器不知道迭代次数、不把循环展开，
   着色器编译时间能从分钟级降下来；循环实际次数和结果都不变。 */
uniform int uLoopStep;    // 256：楼格 / 远景街区盒 DDA 最大步数
uniform int uLoopRoad;    // 512：统一路网 256² 粗格 DDA 最大步数（对角最多 362 格）
uniform int uLoopRefs;    // 192：单格路网引用上限（含节点墙公式片后 256² 格实测最多 143）
uniform int uLoopPoly;    // 82：路口轮廓最大顶点数（1:1 真实轮廓后最多 80 顶点）
uniform int uLoopMarch;   // 58：地形步进最大步数
uniform int uLoop64;      // 64：地形粗格跳空 / 高架 1024 m 顶层格最大步数
uniform int uLoop32;      // 32：高架 32 m 细格最大步数
uniform int uLoop16;      // 16：高架 256 m 粗格最大步数
uniform int uLoop8;       // 8：凸出件盒上限 / 地形二分细化步数
uniform int uLoop4;       // 4：车道线循环上界（lk = 1..3）
uniform int uLoop2;       // 2：左右对称 / 成对循环
uniform int uLoopNb;      // 2：九宫格邻格上界（oy = -1; oy < 2 即 -1、0、1）

#ifdef REUSE_PASS
layout(location = 1) out highp vec4 pc_state;
uniform sampler2D uPrevState;
uniform sampler2D uPrevColor;
uniform mat4 uPrevVP;
uniform vec2 uPrevRes;
uniform float uHasPrev;
uniform float uEpoch;
#endif

/* ============================================================ 立面规则（非商业楼统一规则 + 每栋楼开关）
   uFeatTex.r = flags 整数位：1 阳台 / 2 防盗窗 / 4 空调外机 / 8 屋顶水塔 / 16 布雨棚 / 32 混凝土雨棚 / 64 门廊立柱 / 128 落水管
   uFeatTex.g = 防盗窗装到第几层（floorId <= cageTo 才装）
   uFeatTex.b = 每栋随机数（0..1）
   几何遍（SPLIT_GEO）近处测小盒、着色遍（SPLIT_SHADE）近处上色 + 远处平面画法，都用这同一套格子公式（定义放最前面：着色函数先用到）。 */
#define RF_BAL   1.0
#define RF_CAGE  2.0
#define RF_AC    4.0
#define RF_TANK  8.0
#define RF_CLOTH 16.0
#define RF_CONC  32.0
#define RF_COLS  64.0
#define RF_PIPE  128.0

float rbit(float v, float b) { return mod(floor(v / b + 0.001), 2.0); }

float rHash(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

/* 和 SKIN_GLSL「盒子（参照）」立面同一套窗格形制 + 门占开间 + 商业店面门参数（唯一一份公式在 city-view.js 里） */
${FACADE_LAYOUT_GLSL}
float rulePipeU(float faceW, float seed) { return fract(seed * 3.9) < 0.5 ? 0.38 : faceW - 0.38; }

/* 一格窗的「有没有这件东西」随机数：按楼、层、窗列、朝向取 */
float ruleBayHash(float seed, float colId, float floorId, float faceId, float salt) {
  return rHash(vec2(colId * 1.31 + faceId * 17.0 + salt * 7.7, floorId * 2.17 + seed * 97.0 + salt * 3.3));
}

/* 墙面坐标（沿墙 0..faceW）与离墙厚度（0=贴墙，向外为正） */
float ruleFaceU(vec3 P, float bx, float bz, float w, float d, vec3 N) {
  float faceW = abs(N.x) > 0.5 ? d : w;
  return (abs(N.x) > 0.5 ? (P.z - bz) * sign(N.x) : -(P.x - bx) * sign(N.z)) + faceW * 0.5;
}
float ruleFaceOut(vec3 P, float bx, float bz, float w, float d, vec3 N) {
  if (abs(N.x) > 0.5) return (P.x - (bx + sign(N.x) * w * 0.5)) * sign(N.x);
  return (P.z - (bz + sign(N.z) * d * 0.5)) * sign(N.z);
}

#if (defined(FP_SKIN_SHOP) || defined(FP_SKIN_STREET) || defined(FP_SKIN_PLAIN) || defined(FP_SKIN_ALL) || defined(FP_RSHADE) || (!defined(SPLIT_GEO) && !defined(SPLIT_SHADOW) && !defined(FP_ISLAND) && !defined(FP_ISL_GROUND) && !defined(FP_ISL_ELEV) && !defined(FP_ISL_CITY) && !defined(FP_BASE) && !defined(FP_RGEO_ISLG) && !defined(FP_RGEO_ISLE) && !defined(FP_RGEO_CITY) && !defined(FP_RGEO_CAPS) && !defined(FP_PRESENT)))
/* 楼皮（SKIN_GLSL）要的这些「每栋楼的数」：命中哪栋就把那栋的数填进来 */
vec3 vWorld;
vec3 vLocal;
vec3 vDim;
vec4 vA;
vec4 vB;
vec3 vWall;
vec3 vTrim;
vec3 vRoof;
vec3 vGlass;
vec3 vFrame;
vec3 vBand;
vec3 vSign;
float vFront;
mat2 vRot = mat2(1.0, 0.0, 0.0, 1.0);   // 楼自身局部 → 世界：mat2(c, -s, s, c)
vec3 skinWorldN(vec3 n) { vec2 w = vRot * n.xz; return vec3(w.x, n.y, w.y); }   /* 注意 vec3(vec2, float) 会把 vec2 塞进 x,y —— 必须显式写 (x, 高度, z) */

#if (defined(FP_SKIN_SHOP) || defined(FP_SKIN_STREET) || defined(FP_SKIN_PLAIN) || defined(FP_SKIN_ALL) || (!defined(SPLIT_GEO) && !defined(SPLIT_SHADOW) && !defined(FP_ISLAND) && !defined(FP_ISL_GROUND) && !defined(FP_ISL_ELEV) && !defined(FP_ISL_CITY) && !defined(FP_BASE) && !defined(FP_RGEO_ISLG) && !defined(FP_RGEO_ISLE) && !defined(FP_RGEO_CITY) && !defined(FP_RGEO_CAPS) && !defined(FP_RSHADE) && !defined(FP_PRESENT)))
#define RAY_GLASS_NEUTRAL 1
/* 楼皮一遍画完（原 SHOP/STREET/PLAIN 三个全屏 pass 合成一个）：不再按楼类编译期特化，SKIN_GLSL 走完整运行时分支；
   不再有 SKIN_SHOP_ONLY/SKIN_STREET_ONLY/SKIN_PLAIN_ONLY，管线代码也不再按楼类 discard。 */
${SKIN_GLSL}
#endif
#endif
#if defined(FP_BASE) || defined(FP_RSHADE)
/* 不带整段楼皮、但地面/远景盒/反射简化楼皮还要用的两项噪声（与 SKIN_GLSL 同式） */
float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
#endif


/* ============================================================ 数据表读取 */

/* 纹理宽度固定为 2 的幂（楼表/凸出件表 TEXW=1024，引用表 REFW=512）：取行列用位运算，省掉整数除法 */
vec4 bT(int idx) {
  return texelFetch(uBuild, ivec2(idx & 1023, idx >> 10), 0);
}

vec3 unpackRGB(float v) {
  uint c = uint(v + 0.5);
  vec3 s = vec3(float((c >> 16) & 255u), float((c >> 8) & 255u), float(c & 255u)) / 255.0;
  return pow(s, vec3(2.2));
}

struct Bld {
  vec4 t0;  // x, z, w, d
  vec4 t1;  // 闭合立面高 H（yRef→女儿墙顶）, floors(含一层), fh, firstH/G
  vec4 t2;  // seed, shop, style, wallP
  vec4 t3;  // trimP, roofP, glassP, frameP
  vec4 t4;  // bandP, signP, kindIdx, plinth(勒脚高)
  vec4 t5;  // cos(yaw), sin(yaw), 外包圆半径(含凸出件余量), 凸出件表起点*16+个数
  vec4 t6;  // groundRel = yRef − baseY（立面 y=0 相对盒底抬高）, 0, 0, 0
};

Bld loadB(int k) {
  int b = k * 7;
  Bld B;
  B.t0 = bT(b); B.t1 = bT(b + 1); B.t2 = bT(b + 2); B.t3 = bT(b + 3); B.t4 = bT(b + 4); B.t5 = bT(b + 5); B.t6 = bT(b + 6);
  return B;
}

/* 楼的局部坐标：原点在楼心，+y 同世界；世界→局部 (c*x - s*z, s*x + c*z)，局部→世界 (c*x + s*z, -s*x + c*z)
   （与 build-cityplan.mjs worldToLocal2 / localToWorld2 同一约定）。 */
vec2 toLocal2(vec2 v, float c, float s) { return vec2(c * v.x - s * v.y, s * v.x + c * v.y); }
vec2 toWorld2(vec2 v, float c, float s) { return vec2(c * v.x + s * v.y, -s * v.x + c * v.y); }

/* ============================================================ 商业凸出件（解析盒子）
 * 0 雨棚 / 1 招牌板(灯箱) / 2 挑出竖招 / 3 屋顶广告牌 / 4 屋顶空调 / 5 店门台阶 / 6·7 石材包角（左右）。
 * 尺寸两套：商业街铺（styles.js buildShophouse）照真楼数字；其余商业楼（build-retail）用零售小店规则。 */

struct ShopG { float glassX; float glassW; float doorX; };

ShopG shopGeom(float faceW) {
  float gx0 = -faceW * 0.5 + 0.8;
  float gx1 = faceW * 0.5 - 0.8;
  float glassW = max(2.0, gx1 - gx0);
  float glassX = (gx0 + max(gx1, gx0 + 2.0)) * 0.5;
  float doorX = clamp(glassX + glassW * 0.26, gx0 + 0.5 + 0.16, gx1 - 0.5 - 0.16);
  return ShopG(glassX, glassW, doorX);
}


#if !defined(SPLIT_GEO) && !defined(SPLIT_SHADOW) && !defined(FP_ISLAND) && !defined(FP_ISL_GROUND) && !defined(FP_ISL_ELEV) && !defined(FP_ISL_CITY) && !defined(FP_BASE) && !defined(FP_RGEO_ISLG) && !defined(FP_RGEO_ISLE) && !defined(FP_RGEO_CITY) && !defined(FP_RGEO_CAPS) && !defined(FP_RSHADE) && !defined(FP_PRESENT)
#if !defined(SKIN_PATH_SURF) && !defined(SKIN_PATH_RULE)
vec3 shadeAtt(int id, vec3 N) {
  vec3 c = vec3(0.0);
  if (vB.y < 0.5) {
    /* 非商业楼进凸出件表的只有屋顶水塔（规则）：镀锌桶身 + 横箍带 + 顶盖 + 底部托架 */
    float yy = vLocal.y - vDim.y;
    float fwy = fwidth(yy);
    c = vec3(0.34, 0.40, 0.44);
    c *= 0.82 + 0.30 * vnoise(vec2((vLocal.x + vLocal.z) * 1.1, yy * 1.8));
    float fw = fwy / 0.42;
    float rib = 1.0 - smoothstep(0.10 - fw, 0.10 + fw, fract(yy / 0.42));
    c = mix(c, c * 0.68, rib * 0.55);
    c = mix(c, vec3(0.56, 0.60, 0.60), smoothstep(1.34, 1.42, yy) * (N.y > 0.5 ? 0.85 : 0.55));
    c *= mix(0.45, 1.0, smoothstep(0.0, 0.30, yy));
    c = mix(c, vec3(0.32, 0.21, 0.13), 0.30 * smoothstep(0.62, 0.92, vnoise(vec2(vLocal.x * 0.9 + vLocal.z * 0.7, yy * 1.5) + 9.0)));
  } else {
    vec3 pale = vec3(0.93, 0.91, 0.86);
    float isSH = step(abs(vB.z - uShopKind), 0.5);
    if (id == 0) {
      /* 雨棚：条纹（街铺按店面中心 -0.4 排，其他按玻璃中心） */
      float cx = isSH > 0.5 ? -0.4 : shopGeom(vDim.x).glassX;
      c = mix(vBand, vSign, step(0.5, fract((vLocal.x - cx) / 0.55))) * 0.92;
    } else if (id == 1) {
      /* 招牌板 / 灯箱：底色 vSign + 一条浅色字带 */
      c = vSign;
      c = mix(c, pale, band(vLocal.y, vB.x - 0.68 * FVS, vB.x - 0.44 * FVS, 0.03) * 0.85);
    } else if (id == 2) {
      c = vSign;
      c = mix(c, pale, step(0.5, fract(vLocal.y / 0.6)) * 0.35);
    } else if (id == 3) {
      float yy = vLocal.y - vDim.y;
      c = vSign;
      float hh = isSH > 0.5 ? 1.2 : 0.85;
      c = mix(c, pale, band(yy, hh * 0.2, hh * 0.76, 0.03) * 0.85);
    } else if (id == 4) {
      float yy = vLocal.y - vDim.y;
      c = vec3(0.50, 0.52, 0.54);
      c = mix(c, vec3(0.15, 0.16, 0.17), step(0.5, fract((vLocal.x + vLocal.z) * 2.6)) * step(abs(yy - 0.35), 0.24) * 0.8);
    } else if (id == 6 || id == 7) {
      /* 石材包角：石材色 + 浅砖缝 */
      vec3 st = mix(uCoping, vTrim, 0.35);
      st = mix(st, st * 0.80, band(fract(vLocal.y / 0.62), 0.0, 0.06, 0.03) * 0.6);
      c = st * 0.96;
    } else {
      c = mix(uCoping, uBase, 0.22) * 0.92;
    }
  }
  return c;
}
#endif
#if !defined(SKIN_PATH_ATT) && !defined(SKIN_PATH_SURF)
/* 规则立面条目着色（几何遍写进命中表的负 att 编码）：
   -10 阳台板 / -11 阳台栏杆 / -12 防盗窗铁栅 / -13 空调外机 / -14 布雨棚 / -15 混凝土雨棚 / -16 门廊立柱 / -18 落水管 */
vec3 shadeRule(int id, vec3 N) {
  float y = vLocal.y;
  float fwy = fwidth(y);
  float faceW = abs(N.x) > 0.5 ? vDim.z : vDim.x;
  float u = (abs(N.x) > 0.5 ? vLocal.z * sign(N.x) : -vLocal.x * sign(N.z)) + faceW * 0.5;
  vec3 concrete = mix(uCoping, vTrim, 0.35);
  if (id == -10) {
    /* 阳台板：混凝土 + 板底压暗（看底面比顶面深） */
    vec3 c = concrete * (N.y > 0.5 ? 1.02 : (N.y < -0.5 ? 0.66 : 0.88));
    return c * (0.92 + 0.14 * vnoise(vec2(u * 1.4, y * 2.2)));
  }
  if (id == -11) {
    /* 阳台栏杆：铁条（几何遍已把条缝剔掉）+ 顶扶手刷浅色 */
    float fy = (y - vB.x) / vA.w;
    float base = vB.x + floor(fy) * vA.w;
    float topRail = smoothstep(1.02, 1.05, y - base);
    vec3 iron = vec3(0.15, 0.16, 0.17) * (0.82 + 0.34 * vnoise(vec2(u * 2.5, y * 3.0)));
    return mix(iron, mix(uCoping, vTrim, 0.3), topRail);
  }
  if (id == -12) {
    /* 防盗窗：旧铁栅 + 锈斑；上下封板更暗 */
    vec3 iron = vec3(0.17, 0.18, 0.19) * (0.82 + 0.34 * vnoise(vec2(u * 2.2, y * 2.4)));
    iron = mix(iron, vec3(0.33, 0.21, 0.13), 0.35 * smoothstep(0.55, 0.95, vnoise(vec2(u * 0.9, y * 1.3) + 4.0)));
    if (abs(N.y) > 0.5) iron *= 0.62;
    return iron;
  }
  if (id == -13) {
    /* 空调外机：浅灰机壳 + 横向百叶 + 侧面暗格栅 */
    vec3 c = vec3(0.64, 0.66, 0.66);
    if (abs(N.y) > 0.5) {
      c = vec3(0.74, 0.76, 0.76);
    } else {
      float f = fract(y / 0.085);
      float fw = min(0.49, fwy / 0.085);
      float ln = 1.0 - smoothstep(0.32 - fw, 0.32 + fw, f);
      c = mix(c, c * 0.66, ln * 0.65);
      c *= 0.90 + 0.10 * smoothstep(0.0, 0.10, y - 0.0 + 0.5);
    }
    return c * (0.92 + 0.10 * vnoise(vec2(u * 3.0, y * 5.0)));
  }
  if (id == -14) {
    /* 布雨棚：条纹帆布，底面暗 */
    vec3 c = mix(vTrim, vWall * 1.15 + vec3(0.04), step(0.5, fract(u / 0.36)));
    if (N.y < -0.5) c *= 0.60;
    else if (N.y < 0.5) c *= 0.86;
    return c;
  }
  if (id == -15) {
    /* 混凝土雨棚：板 + 滴水边 */
    vec3 c = concrete * (N.y > 0.5 ? 1.03 : (N.y < -0.5 ? 0.62 : 0.90));
    return c * (0.92 + 0.14 * vnoise(vec2(u * 1.6, y * 3.0)));
  }
  if (id == -16) {
    /* 门廊立柱：混凝土柱身 + 柱脚压暗 + 柱头浅色线 */
    vec3 c = concrete * (0.90 + 0.14 * vnoise(vec2(u * 3.0, y * 1.2 + 2.0)));
    c *= mix(0.74, 1.0, smoothstep(0.0, 0.45, y));
    c = mix(c, uCoping, smoothstep(vB.w + 2.06 * FVS, vB.w + 2.14 * FVS, y) * 0.75);
    return c;
  }
  if (id == -18) {
    /* 落水管：镀锌管 + 每 2.8 m 一道管箍 + 锈水痕 */
    vec3 c = vec3(0.34, 0.36, 0.38) * (0.85 + 0.25 * vnoise(vec2(vA.x * 13.0, y * 0.8)));
    float f = fract(y / 2.8);
    float fw = min(0.49, fwy / 2.8);
    float ring = 1.0 - smoothstep(0.05 - fw, 0.05 + fw, f);
    c = mix(c, c * 0.60, ring * 0.7);
    c = mix(c, vec3(0.30, 0.21, 0.14), 0.25 * smoothstep(0.60, 0.95, vnoise(vec2(vA.x * 7.0, y * 0.5) + 3.0)));
    return c;
  }
  return concrete;
}
#endif

/* 远处（或 ?detail=0）平面画法：和近处实体盒同一套格子公式，把规则条目直接涂在墙面上。
   近处只画正门（门本身没有实体盒），其余条目近处由实体小盒负责（避免条缝后面又看到一层平面画法）。 */
#if !defined(SKIN_PATH_ATT) && !defined(SKIN_PATH_RULE)
vec3 rulePaintWall(vec3 col, vec3 N, int k) {
  if (vB.y > 0.5) return col;
  float distW = length(vWorld - cameraPosition);
  bool farCue = uDetailOn < 0.5 || distW > uDetailR;
  if (!farCue && N.z * vFront < 0.5) return col;   // 近处只有前脸需要补画正门
  vec4 ft = texelFetch(uFeatTex, ivec2(k & 1023, k >> 10), 0);
  float flags = ft.x;
  if (flags < 0.5) return col;
  float seed = vA.x, style = vA.y, floors = vA.z, fh = vA.w;
  float G = vB.x, plinth = vB.w, kind = vB.z;
  float faceW = abs(N.x) > 0.5 ? vDim.z : vDim.x;
  float u = (abs(N.x) > 0.5 ? vLocal.z * sign(N.x) : -vLocal.x * sign(N.z)) + faceW * 0.5;
  float y = vLocal.y;
  float top = vDim.y;
  float fwu = fwidth(u), fwy = fwidth(y);
  vec3 stone = mix(uCoping, vTrim, 0.35);
  bool isLobby = style > 3.5;
  bool frontFace = N.z * vFront > 0.5;
  float frontMask = frontFace ? 1.0 : 0.0;
  float uD = ruleDoorU(faceW, kind, seed);
  float canH = ruleCanopyHalf(faceW, kind);
  float doorTop = ruleDoorTop(style, plinth);

  /* 1) 前脸：正门（永远画）+ 雨棚 / 立柱 / 落水管（只远处画） */
  if (frontFace) {
    if (isLobby) {
      /* 公寓大堂正门：双开玻璃门（1.7 宽 × 2.55 高，门心在正中开间） + 门框 + 两扇推杆 */
      float hw = 0.85;
      col = mix(col, stone, band(abs(u - uD), 0.0, 1.12, 0.5 * fwu) * band(y, 0.0, plinth + 0.06 * FVS, 0.5 * fwy) * 0.9);
      float inD = band(abs(u - uD), 0.0, hw, 0.5 * fwu) * band(y, plinth, doorTop, 0.5 * fwy);
      float frD = band(abs(u - uD), hw - 0.02, hw + 0.07, 0.5 * fwu) * band(y, plinth, doorTop + 0.11 * FVS, 0.5 * fwy)
                + band(y, doorTop, doorTop + 0.11 * FVS, 0.5 * fwy) * band(abs(u - uD), 0.0, hw + 0.07, 0.5 * fwu)
                + band(abs(u - uD), 0.0, 0.05, 0.5 * fwu) * band(y, plinth, doorTop, 0.5 * fwy);
      col = mix(col, mix(vec3(0.50, 0.62, 0.66), uHemiSky + vec3(0.18), 0.35), inD * 0.86);
      col = mix(col, vFrame, clamp(frD, 0.0, 1.0));
      col = mix(col, vec3(0.69, 0.54, 0.24), band(abs(abs(u - uD) - 0.20), 0.0, 0.17, 0.5 * fwu) * band(y, plinth + 0.95 * FVS, plinth + 1.02 * FVS, 0.5 * fwy) * inD);
    } else {
      /* 住宅正门：独占一整开间，宽 1.0 × 高 2.15（×FVS），门槛/台阶落在勒脚上 */
      col = mix(col, stone, band(abs(u - uD), 0.0, 0.62, 0.5 * fwu) * band(y, 0.0, plinth + 0.06 * FVS, 0.5 * fwy) * 0.9);
      float frD = band(abs(u - uD), 0.48, 0.57, 0.5 * fwu) * band(y, plinth, doorTop + 0.10 * FVS, 0.5 * fwy)
                + band(y, doorTop, doorTop + 0.10 * FVS, 0.5 * fwy) * band(abs(u - uD), 0.0, 0.57, 0.5 * fwu);
      col = mix(col, vTrim, clamp(frD, 0.0, 1.0) * 0.85);
      float inD = band(abs(u - uD), 0.0, 0.48, 0.5 * fwu) * band(y, plinth, doorTop, 0.5 * fwy);
      vec3 doorC = mix(vec3(0.21, 0.16, 0.12), vTrim * 0.72, 0.35);
      col = mix(col, doorC, inD * 0.92);
      col = mix(col, mix(vec3(0.10, 0.12, 0.14), vGlass, 0.45), band(abs(u - uD), 0.14, 0.36, 0.5 * fwu) * band(y, plinth + 0.72 * FVS, plinth + 1.56 * FVS, 0.5 * fwy) * 0.60);
    }
    if (farCue) {
      float cy0 = doorTop + 0.14 * FVS;
      bool hasConc = rbit(flags, RF_CONC) > 0.5 || isLobby;
      bool hasCloth = !isLobby && !hasConc && rbit(flags, RF_CLOTH) > 0.5;
      if (hasConc) {
        col = mix(col, stone, band(abs(u - uD), 0.0, canH, 0.5 * fwu) * band(y, cy0, cy0 + 0.14 * FVS, 0.5 * fwy) * 0.94);
        col = mix(col, stone * 0.55, band(abs(u - uD), 0.0, canH, 0.5 * fwu) * band(y, cy0 - 0.12 * FVS, cy0, 0.5 * fwy) * 0.40);
        if (!isLobby && rbit(flags, RF_COLS) > 0.5) {
          for (int s = 0; s < uLoop2; s++) {
            float uc = uD + (s == 0 ? -1.0 : 1.0) * (canH - 0.22);
            col = mix(col, stone * 0.92, band(abs(u - uc), 0.0, 0.13, 0.5 * fwu) * band(y, 0.0, cy0, 0.5 * fwy) * 0.94);
            col = mix(col, uCoping, band(abs(u - uc), 0.0, 0.15, 0.5 * fwu) * band(y, cy0 - 0.20 * FVS, cy0 - 0.06 * FVS, 0.5 * fwy) * 0.78);
          }
        }
      } else if (hasCloth) {
        vec3 awn = mix(vTrim, vWall * 1.15 + vec3(0.04), step(0.5, fract((u - uD) / 0.36)));
        col = mix(col, awn, band(abs(u - uD), 0.0, canH * 0.85, 0.5 * fwu) * band(y, cy0, cy0 + 0.16 * FVS, 0.5 * fwy) * 0.94);
      }
      if (rbit(flags, RF_PIPE) > 0.5) {
        float uP = rulePipeU(faceW, seed);
        float pp = band(abs(u - uP), 0.0, 0.075, 0.5 * fwu) * band(y, 0.0, top, 0.5 * fwy);
        col = mix(col, vec3(0.30, 0.32, 0.34), pp * 0.88);
      }
    }
  }

  /* 2) 窗格级平面画法：阳台 / 防盗窗 / 空调外机（只远处画；一层门所在开间整格不画） */
  if (farCue && y >= plinth && y <= top) {
    BayWin W = ruleBayWin(u, y, faceW, kind, seed, fh, G, plinth, floors, frontMask);
    if (W.ok > 0.5) {
      float floorId = W.uf;
      float fid = abs(N.x) > 0.5 ? (N.x > 0.0 ? 1.0 : 2.0) : (N.z > 0.0 ? 3.0 : 4.0);
      float hBal = ruleBayHash(seed, W.colId, floorId, fid, 1.0);
      float hCage = ruleBayHash(seed, W.colId, floorId, fid, 2.0);
      float hAc = ruleBayHash(seed, W.colId, floorId, fid, 3.0);
      bool hasBal = rbit(flags, RF_BAL) > 0.5 && floorId >= 0.0 && hBal < 0.62;
      bool hasCage = !hasBal && rbit(flags, RF_CAGE) > 0.5 && (floorId < 0.0 || floorId <= ft.y + 0.25) && hCage < 0.72;
      bool hasAc = !hasBal && rbit(flags, RF_AC) > 0.5 && hAc < 0.42;
      if (hasBal) {
        float uc = (W.colId + 0.5) * W.cw;
        float base = G + floorId * fh;
        float hwB = W.cw * 0.42;
        float inU = band(abs(u - uc), 0.0, hwB, 0.5 * fwu);
        float rail = inU * band(y, base + 0.18, base + 1.12, 0.5 * fwy);
        float barF = abs(fract((u - uc) / 0.135 + 0.5) - 0.5) * 0.135;
        float bars = 1.0 - smoothstep(0.017 - 0.5 * fwu, 0.017 + 0.5 * fwu, barF);
        vec3 rcol = mix(stone * 0.80, vec3(0.16, 0.17, 0.18), 0.55 + 0.25 * bars);
        col = mix(col, rcol, rail * 0.88);
        col = mix(col, stone, inU * band(y, base + 0.05, base + 0.18, 0.5 * fwy) * 0.88);
        col = mix(col, vec3(0.58, 0.57, 0.54), inU * band(y, base + 1.04, base + 1.12, 0.5 * fwy) * 0.80);
      } else if (hasCage) {
        float inR = band(u, W.u0 - 0.12, W.u1 + 0.12, 0.5 * fwu) * band(y, W.y0 - 0.12, W.y1 + 0.12, 0.5 * fwy);
        float bu = abs(fract((u - W.u0) / 0.155 + 0.5) - 0.5) * 0.155;
        float bv = abs(fract((y - W.y0) / 0.24 + 0.5) - 0.5) * 0.24;
        float hwU = 0.018 + 0.5 * fwu, hwY = 0.018 + 0.5 * fwy;
        float bars = clamp((1.0 - smoothstep(hwU * 0.6, hwU * 1.4, bu)) + (1.0 - smoothstep(hwY * 0.6, hwY * 1.4, bv)), 0.0, 1.0);
        vec3 steel = vec3(0.17, 0.18, 0.19);
        float cageA = max(bars, 0.30);
        col = mix(col, steel, inR * cageA * 0.78);
      }
      if (hasAc) {
        float aU0 = W.u1 - 0.28, aU1 = W.u1 + 0.50, aY0 = W.y0 - 0.62, aY1 = W.y0 - 0.10;
        float inA = band(u, aU0, aU1, 0.5 * fwu) * band(y, aY0, aY1, 0.5 * fwy);
        vec3 ac = vec3(0.62, 0.64, 0.64);
        float f = fract((y - aY0) / 0.085);
        float fw = min(0.49, fwy / 0.085);
        float ln = 1.0 - smoothstep(0.32 - fw, 0.32 + fw, f);
        ac = mix(ac, ac * 0.68, ln * 0.6);
        col = mix(col, ac, inA * 0.88);
      }
    }
  }
  return col;
}
#endif
#endif

/* ============================================================ 射线基础 */

#if !defined(FP_ISLAND) && !defined(FP_ISL_GROUND) && !defined(FP_ISL_ELEV) && !defined(FP_BASE) && !defined(FP_SKIN_SHOP) && !defined(FP_SKIN_STREET) && !defined(FP_SKIN_PLAIN) && !defined(FP_SKIN_ALL) && !defined(FP_RSHADE) && !defined(FP_RGEO_ISLG) && !defined(FP_RGEO_ISLE) && !defined(FP_RGEO_CAPS)
vec3 rayInv(vec3 rd) {
  return 1.0 / vec3(
    abs(rd.x) < 1e-7 ? (rd.x < 0.0 ? -1e-7 : 1e-7) : rd.x,
    abs(rd.y) < 1e-7 ? (rd.y < 0.0 ? -1e-7 : 1e-7) : rd.y,
    abs(rd.z) < 1e-7 ? (rd.z < 0.0 ? -1e-7 : 1e-7) : rd.z);
}

/* 射线 vs 盒 [bmin,bmax]：返回进入距离（起点在盒内返回穿出距离），没打中返回 -1，nrm 为法线。
   倒数由调用方每条射线只算一次，楼群里每次盒测试不再重复做 3 次除法。 */
float hitBoxInv(vec3 ro, vec3 rd, vec3 inv, vec3 bmin, vec3 bmax, out vec3 nrm) {
  nrm = vec3(0.0);
  vec3 t0 = (bmin - ro) * inv;
  vec3 t1 = (bmax - ro) * inv;
  vec3 tsm = min(t0, t1);
  vec3 tbg = max(t0, t1);
  float tn = max(max(tsm.x, tsm.y), tsm.z);
  float tf = min(min(tbg.x, tbg.y), tbg.z);
  if (tf < max(tn, 0.0)) return -1.0;
  if (tn > 0.0) {
    vec3 s = step(tsm.yzx, tsm.xyz) * step(tsm.zxy, tsm.xyz);
    nrm = -sign(rd) * s;
    return tn;
  }
  if (tf <= 1e-5) return -1.0;
  vec3 s2 = step(tbg.yzx, tbg.xyz) * step(tbg.zxy, tbg.xyz);
  nrm = sign(rd) * s2;
  return tf;
}

/* 只要距离、不要法线的轻量盒测试：外包盒裁剪 / 街区粗盒 / 阴影遮挡这些只关心“打没打中、多近”的地方用，
   省掉每个盒 6 次 step/sign 和法线分支；返回值语义与 hitBoxInv 完全一致。 */
float hitBoxT(vec3 ro, vec3 inv, vec3 bmin, vec3 bmax) {
  vec3 t0 = (bmin - ro) * inv;
  vec3 t1 = (bmax - ro) * inv;
  vec3 tsm = min(t0, t1);
  vec3 tbg = max(t0, t1);
  float tn = max(max(tsm.x, tsm.y), tsm.z);
  float tf = min(min(tbg.x, tbg.y), tbg.z);
  if (tf < max(tn, 0.0)) return -1.0;
  if (tn > 0.0) return tn;
  if (tf <= 1e-5) return -1.0;
  return tf;
}

/* 只做“挡不挡路”的裁剪盒测试：起点在盒内返回 0（不是穿出距离），
   这样相机站在街区粗盒或楼的外包盒里时，不会因为穿出距离比地面远而整块跳过。 */
float hitBoxCull(vec3 ro, vec3 inv, vec3 bmin, vec3 bmax) {
  vec3 t0 = (bmin - ro) * inv;
  vec3 t1 = (bmax - ro) * inv;
  vec3 tsm = min(t0, t1);
  vec3 tbg = max(t0, t1);
  float tn = max(max(tsm.x, tsm.y), tsm.z);
  float tf = min(min(tbg.x, tbg.y), tbg.z);
  if (tf < max(tn, 0.0) || tf <= 1e-5) return -1.0;
  return tn > 0.0 ? tn : 0.0;
}

/* 楼格引用纹素里的紧外包盒解码（与 inst-plan.js 打包同一套常数）：
   p = qMin + qMax*4096，12 位一格、[-64, 192) m、1/16 m 精度；解出时两端各外扩半格。 */
vec2 cullDecode(float p) {
  float q = floor(p + 0.5);
  float a = mod(q, 4096.0);
  float b = floor(q / 4096.0);
  return vec2(-64.0 + (a - 0.5) / 16.0, -64.0 + (b + 0.5) / 16.0);
}

struct Hit { float t; int bi; int att; vec3 nrm; };
#endif

/* 远景降级：命中距离超过 uFarDist 的像素走远景档（第一档 uFarOn / 第二档 uFarBlock 各自开关） */
bool farSkip(float tt) { return uFarOn > 0.5 && tt > uFarDist; }

/* 面号 0..5 → 法线（+x/-x/+y/-y/+z/-z，和几何遍写进命中表的编码一致） */
vec3 faceNrm(float f) {
  if (f < 0.5) return vec3(1.0, 0.0, 0.0);
  if (f < 1.5) return vec3(-1.0, 0.0, 0.0);
  if (f < 2.5) return vec3(0.0, 1.0, 0.0);
  if (f < 3.5) return vec3(0.0, -1.0, 0.0);
  if (f < 4.5) return vec3(0.0, 0.0, 1.0);
  return vec3(0.0, 0.0, -1.0);
}

#if !defined(FP_ISLAND) && !defined(FP_ISL_GROUND) && !defined(FP_ISL_ELEV) && !defined(FP_BASE) && !defined(FP_SKIN_SHOP) && !defined(FP_SKIN_STREET) && !defined(FP_SKIN_PLAIN) && !defined(FP_SKIN_ALL) && !defined(FP_RSHADE) && !defined(FP_RGEO_ISLG) && !defined(FP_RGEO_ISLE) && !defined(FP_RGEO_CAPS)
bool insideBox(vec3 p, vec3 bmin, vec3 bmax) {
  return p.x > bmin.x && p.x < bmax.x && p.y > bmin.y && p.y < bmax.y && p.z > bmin.z && p.z < bmax.z;
}

/* 阴影射线最远查多远：默认 450 m，可由 uniform 改（0 = 不限，由「升过全城最高楼顶」自动截断）。
 * 注意：低太阳时 450 m 不一定够——影子最长能拖到 uMaxTop / sin(高度角)。 */

/* 视线求交：楼格 DDA → 楼（带朝向的盒子，换到楼自身局部坐标里测）→ 商业凸出件（局部坐标表）。
 * skipBi>=0 时跳过那栋楼的主盒（阴影用）；tStop 是最近命中上限（主视线传地面距离，阴影传 SHADOW_MAX）；
 * withAtt=false 时不算凸出件（阴影只看大轮廓）。
 * 返回的 H.nrm 是楼的局部轴对齐法线（±x/±y/±z），世界朝向由调用方按楼的 yaw 转。 */
bool traceCity(vec3 ro, vec3 rd, int skipBi, float tStop, bool withAtt, bool anyHit, out Hit H) {
  H.t = 1e9; H.bi = -1; H.att = -1; H.nrm = vec3(0.0);
  if (uBldOn < 0.5) return false;
  if (rd.y >= 0.0 && ro.y > uMaxTop) return false;
  vec3 rinv = rayInv(rd);

  vec2 p = ro.xz;
  ivec2 cell = ivec2(int(floor((p.x + uHalf) / uPitchX)), int(floor((p.y + uHalf) / uPitchZ)));
  ivec2 stp = ivec2(rd.x >= 0.0 ? 1 : -1, rd.z >= 0.0 ? 1 : -1);
  float tdx = abs(rd.x) < 1e-6 ? 1e30 : abs(uPitchX / rd.x);
  float tdz = abs(rd.z) < 1e-6 ? 1e30 : abs(uPitchZ / rd.z);
  float tmx = abs(rd.x) < 1e-6 ? 1e30 : ((float(cell.x) + (stp.x > 0 ? 1.0 : 0.0)) * uPitchX - (p.x + uHalf)) / rd.x;
  float tmz = abs(rd.z) < 1e-6 ? 1e30 : ((float(cell.y) + (stp.y > 0 ? 1.0 : 0.0)) * uPitchZ - (p.y + uHalf)) / rd.z;

  float best = tStop;
  vec3 bn = vec3(0.0);
  int bb = -1, ba = -1;
  for (int step = 0; step < uLoopStep; step++) {
    if (cell.x < 0 || cell.y < 0 || cell.x >= uNx || cell.y >= uNz) break;
    vec4 blk = texelFetch(uBlock, cell, 0);
    int cnt = int(blk.y + 0.5);
#ifdef GEO_BLOCKONLY
    if (false) {
#else
    if (cnt > 0) {
#endif
      int start = int(blk.x + 0.5);
      float x0 = -uHalf + float(cell.x) * uPitchX + uStX;
      float z0 = -uHalf + float(cell.y) * uPitchZ + uStZ;
      float tc = hitBoxCull(ro, rinv, vec3(x0, 0.0, z0), vec3(x0 + uBlockW, blk.z, z0 + uBlockD));
      if (tc >= 0.0 && tc < best) {
        for (int idx = 0; idx < cnt; idx++) {
          int ri = start + idx;
          vec4 RF = texelFetch(uBldRef, ivec2(ri & 511, ri >> 9), 0);
          int k = int(RF.x + 0.5);
          if (abs(float(k) - uHideBld) < 0.5) continue;
          int kb = k * 7;
          vec4 T0, T5, T6;
          float top;
          if (uCullPack > 0.5) {
#ifndef GEO_NOENV
            /* 单纹素初筛：引用纹素里自带的、按朝向算好的紧外包盒（楼格原点 + 相对坐标） */
            vec2 xr = cullDecode(RF.y), zr = cullDecode(RF.z);
            float te = hitBoxCull(ro, rinv, vec3(x0 + xr.x, -0.5, z0 + zr.x), vec3(x0 + xr.y, RF.w / 16.0 + 0.02, z0 + zr.y));
            if (te < 0.0 || te >= best) continue;
#endif
            T0 = bT(kb);            // x, z, w, d
            T5 = bT(kb + 5);        // cos, sin, 基础底 y, 凸出件编码
            T6 = bT(kb + 6);        // groundRel = yRef − base
            top = bT(kb + 1).x;     // 闭合立面高 H（相对 yRef）
          } else {
            T0 = bT(kb);
            T5 = bT(kb + 5);
            T6 = bT(kb + 6);
            top = bT(kb + 1).x;
#ifndef GEO_NOENV
            /* 旧口径（同页对比用）：楼心 ± 外包圆半径 的世界轴对齐方盒 */
            float rad = 0.5 * length(T0.zw) + 2.0;
            float bx0 = T0.x, bz0 = T0.y, b0 = T5.z;
            float te = hitBoxCull(ro, rinv, vec3(bx0 - rad, b0 - 0.5, bz0 - rad), vec3(bx0 + rad, b0 + T6.x + top + 1.8, bz0 + rad));
            if (te < 0.0 || te >= best) continue;
#endif
          }
          float bx = T0.x, bz = T0.y, w = T0.z, d = T0.w;
          float cc = T5.x, ss = T5.y;
          float base = T5.z + T6.x;   // 局部 y=0 改到立面基准 yRef：楼盒 [0, H]、凸出件盒、窗格全部同一套 y
          /* 换到楼自身局部坐标（原点楼心、y=0 为 yRef）：楼盒、凸出件盒在局部系里全是轴对齐的 */
          vec2 lr2 = toLocal2(ro.xz - vec2(bx, bz), cc, ss);
          vec2 ld2 = toLocal2(rd.xz, cc, ss);
          vec3 lro = vec3(lr2.x, ro.y - base, lr2.y);
          vec3 lrd = vec3(ld2.x, rd.y, ld2.y);
          vec3 lrinv = rayInv(lrd);
          vec3 lmin = vec3(-w * 0.5, -T6.x, -d * 0.5), lmax = vec3(w * 0.5, top, d * 0.5);   // 盒底回到基础底 baseY（yRef 以下为勒脚/基础，坡地低侧不露空）
          bool roofHit = false;
          if (k != skipBi) {
            vec3 n1 = vec3(0.0);
            float tm;
            if (anyHit) {
              tm = hitBoxT(lro, lrinv, lmin, lmax);
            } else {
              tm = hitBoxInv(lro, lrd, lrinv, lmin, lmax, n1);
            }
            if (tm > 0.0 && tm <= best) {
              best = tm; bb = k; ba = -1; bn = n1;
              if (anyHit) { H.t = tm; H.bi = k; H.att = -1; H.nrm = n1; return true; }
              if (n1.y > 0.5) roofHit = true;
            }
          }
          if (withAtt) {
            int acode = int(T5.w + 0.5);
            int attCount = acode & 15;
            if (attCount > 0) {
              int attStart = acode >> 4;
              const float front = -1.0;     // 朝街面是楼的局部 -z 面
              float faceZ = front * d * 0.5;
              bool doAtt = true;
              bool roofOnly = false;
              if (uAttBound > 0.5) {
                float zA, zB;
                if (roofHit) {
                  /* 主视线已经先打中这栋楼的屋顶（从上往下）：其它凸出件都在屋顶以下，不可能比屋顶更近；
                     只有屋顶广告牌/空调箱/住宅水塔（id 3/4/8）还在屋顶上面，用屋顶那条窄带粗筛后只测它们。 */
                  roofOnly = true;
                  zA = min(faceZ - front * 2.55, faceZ - front * 0.55);
                  zB = max(faceZ - front * 2.55, faceZ - front * 0.55);
                  vec3 rmin = vec3(-w * 0.5, top, zA);
                  vec3 rmax = vec3(w * 0.5, top + 1.8, zB);
                  float tr = hitBoxT(lro, lrinv, rmin, rmax);
                  doAtt = tr > 0.0 && (tr <= best || insideBox(lro, rmin, rmax));
                } else {
                  /* 所有凸出件都贴在朝街这一面的前后一薄层里：先用一个集合盒粗筛，
                     没碰到集合盒的视线（打屋顶/背面/侧面）就不用再逐个测凸出件。 */
                  zA = min(faceZ - front * 2.55, faceZ + front * 1.45);
                  zB = max(faceZ - front * 2.55, faceZ + front * 1.45);
                  vec3 amin = vec3(-w * 0.5, 0.0, zA);
                  vec3 amax = vec3(w * 0.5, top + 1.8, zB);
                  float tab = hitBoxT(lro, lrinv, amin, amax);
                  doAtt = tab > 0.0 && (tab <= best || insideBox(lro, amin, amax));
                }
              }
              if (doAtt) {
                for (int a = 0; a < uLoop8; a++) {
                  if (a >= attCount) break;
                  if (roofOnly && a != 3 && a != 4 && a != 8) continue;
                  int ti = (attStart + a) * 2;
                  vec4 q0 = texelFetch(uAttTex, ivec2(ti & 1023, ti >> 10), 0);
                  vec4 q1 = texelFetch(uAttTex, ivec2((ti + 1) & 1023, (ti + 1) >> 10), 0);
                  vec3 an;
                  float ta = hitBoxInv(lro, lrd, lrinv, q0.xyz, vec3(q0.w, q1.x, q1.y), an);
                  if (ta > 0.0 && ta <= best) { best = ta; bb = k; ba = a; bn = an; }
                }
              }
            }
          }
        }
      }
    }
    /* 下一个格子边界已经比最近命中 / 视线终点还远 → 后面不可能更近 */
    float tNext = min(tmx, tmz);
    if (tNext >= best) break;
    /* 视线升到全城最高楼顶以上 → 再往前什么楼都碰不到 */
    if (rd.y > 0.0 && ro.y + rd.y * tNext > uMaxTop) break;
    if (tmx < tmz) { cell.x += stp.x; tmx += tdx; }
    else { cell.y += stp.y; tmz += tdz; }
  }
  if (bb < 0) return false;
  H.t = best; H.bi = bb; H.att = ba; H.nrm = bn;
  return true;
}

/* 第二档远景 LOD：街区整块盒。
   从 tMin（=uFarDist）起在街区格上 DDA，碰到第一个有楼的街区就按「该街区最高楼顶 blk.z + 整块占地」当一只盒子求交，
   不再逐栋测楼、测凸出件。返回的 tHit 落在街区盒表面，着色遍按 P 反查街区取平均墙色。 */
#if !defined(FP_RGEO_ISLG) && !defined(FP_RGEO_ISLE) && !defined(FP_RGEO_CITY) && !defined(FP_RGEO_CAPS)
bool traceBlockFar(vec3 ro, vec3 rd, float tMin, float tMax, out float tHit, out vec3 nHit) {
  tHit = 1e9; nHit = vec3(0.0, 1.0, 0.0);
  if (uBldOn < 0.5) return false;
  if (rd.y >= 0.0 && ro.y > uMaxTop) return false;
  float t0 = max(tMin, 0.0);
  if (t0 >= tMax) return false;
  vec3 rinv = rayInv(rd);
  vec3 p0 = ro + rd * t0;
  ivec2 cell = ivec2(int(floor((p0.x + uHalf) / uPitchX)), int(floor((p0.z + uHalf) / uPitchZ)));
  ivec2 stp = ivec2(rd.x >= 0.0 ? 1 : -1, rd.z >= 0.0 ? 1 : -1);
  float tdx = abs(rd.x) < 1e-6 ? 1e30 : abs(uPitchX / rd.x);
  float tdz = abs(rd.z) < 1e-6 ? 1e30 : abs(uPitchZ / rd.z);
  float tmx = abs(rd.x) < 1e-6 ? 1e30 : ((float(cell.x) + (stp.x > 0 ? 1.0 : 0.0)) * uPitchX - (p0.x + uHalf)) / rd.x + t0;
  float tmz = abs(rd.z) < 1e-6 ? 1e30 : ((float(cell.y) + (stp.y > 0 ? 1.0 : 0.0)) * uPitchZ - (p0.z + uHalf)) / rd.z + t0;
  float best = tMax;
  vec3 bn = vec3(0.0);
  for (int step = 0; step < uLoopStep; step++) {
    if (cell.x < 0 || cell.y < 0 || cell.x >= uNx || cell.y >= uNz) break;
    float tNext = min(tmx, tmz);
    if (tNext >= best) break;
    /* 视线升到全城最高楼顶以上 → 再往前什么街区盒都碰不到 */
    if (rd.y > 0.0 && ro.y + rd.y * tNext > uMaxTop) break;
    vec4 blk = texelFetch(uBlock, cell, 0);
    if (blk.y > 0.5 && blk.z > 0.5) {
      float x0 = -uHalf + float(cell.x) * uPitchX + uStX;
      float z0 = -uHalf + float(cell.y) * uPitchZ + uStZ;
      vec3 n;
      float tb = hitBoxInv(ro, rd, rinv, vec3(x0, 0.0, z0), vec3(x0 + uBlockW, blk.z, z0 + uBlockD), n);
      if (tb > t0 && tb < best) { best = tb; bn = n; }
    }
    if (tdx > 1e29) tmx = 1e30;
    if (tmx < tmz) { cell.x += stp.x; tmx += tdx; }
    else { cell.y += stp.y; tmz += tdz; }
  }
  if (best >= tMax) return false;
  tHit = best; nHit = bn;
  return true;
}
#endif

#ifdef SPLIT_GEO
/* 规则细节小盒：把「贴在这张墙上的局部盒（u 沿墙 0..faceW、y 高度、out 离墙厚度）」翻成世界 AABB 再测。
   楼全是轴对齐盒，所以翻出来的也是轴对齐盒，直接复用 hitBoxInv。 */
float ruleBoxT(vec3 ro, vec3 rd, vec3 rinv, float bx, float bz, float w, float d, vec3 N,
               float u0, float u1, float y0, float y1, float o0, float o1, out vec3 nn) {
  vec3 bmin, bmax;
  if (abs(N.x) > 0.5) {
    float s = N.x;
    float wallX = bx + s * w * 0.5;
    float z0 = bz + s * (u0 - d * 0.5);
    float z1 = bz + s * (u1 - d * 0.5);
    bmin = vec3(min(wallX + s * o0, wallX + s * o1), y0, min(z0, z1));
    bmax = vec3(max(wallX + s * o0, wallX + s * o1), y1, max(z0, z1));
  } else {
    float s = N.z;
    float wallZ = bz + s * d * 0.5;
    float x0 = bx - s * (u0 - w * 0.5);
    float x1 = bx - s * (u1 - w * 0.5);
    bmin = vec3(min(x0, x1), y0, min(wallZ + s * o0, wallZ + s * o1));
    bmax = vec3(max(x0, x1), y1, max(wallZ + s * o0, wallZ + s * o1));
  }
  return hitBoxInv(ro, rd, rinv, bmin, bmax, nn);
}

/* 几何遍（SPLIT_GEO）：主视线先打中某栋非商业楼的墙（att=-1，且距离 < uDetailR），再按这格墙的规则测 1~3 个小盒：
   - 前脸底层附近：混凝土/布雨棚、门廊立柱、落水管（整栋级，位置由 seed 定）
   - 命中那一格窗：阳台（板 + 栏杆）、防盗窗（铁栅笼）、空调外机
   栏杆 / 防盗窗的栅条缝不算命中（视线透过去看后面的墙和窗），只有栅条和框架算实体。
   命中就把 tOut/nOut/codeOut 改成小盒的；codeOut 走负 att 编码（-10..-18）。 */
bool ruleDetail(vec3 ro, vec3 rd, vec3 rinv, int k, float tBest, vec3 nMain, out float tOut, out vec3 nOut, out float codeOut) {
  tOut = tBest; nOut = nMain; codeOut = -1.0;
  if (abs(nMain.y) > 0.5) return false;              // 屋顶水塔走凸出件表
  Bld B = loadB(k);
  float kindD = B.t4.z;
  bool isCurtain = abs(kindD - 12.0) < 0.5 || abs(kindD - 15.0) < 0.5 || abs(kindD - 16.0) < 0.5;
  vec4 ft = texelFetch(uFeatTex, ivec2(k & 1023, k >> 10), 0);
  float flags = ft.x;
  float w = B.t0.z, d = B.t0.w;
  float top = B.t1.x, floors = B.t1.y, fh = B.t1.z, G = B.t1.w;
  float seed = B.t2.x, style = B.t2.z;
  float cageTo = ft.y;
  const float front = -1.0;                           // 朝街面是楼的局部 -z 面
  /* 换到楼自身局部坐标（原点楼心、y=0 = 立面基准 yRef；与 traceCity 同一套） */
  float cc = B.t5.x, ss = B.t5.y, bBase = B.t5.z + B.t6.x;
  vec2 lr2 = toLocal2(ro.xz - B.t0.xy, cc, ss);
  vec2 ld2 = toLocal2(rd.xz, cc, ss);
  vec3 lro = vec3(lr2.x, ro.y - bBase, lr2.y);
  vec3 lrd = vec3(ld2.x, rd.y, ld2.y);
  vec3 lrinv = rayInv(lrd);
  float faceW = abs(nMain.x) > 0.5 ? d : w;
  vec3 P = lro + lrd * tBest;
  float u = ruleFaceU(P, 0.0, 0.0, w, d, nMain);
  float y = P.y;
  vec3 nn;

  float plinth = B.t4.w;
  bool isLobby = style > 3.5;
  float frontMask = nMain.z * front > 0.5 ? 1.0 : 0.0;

  /* 1) 前脸底层：雨棚 / 门廊立柱 / 落水管（位置跟正门所在开间走） */
  if (nMain.z * front > 0.5) {
    float uD = ruleDoorU(faceW, kindD, seed);
    float canH = ruleCanopyHalf(faceW, kindD);
    float doorTop = ruleDoorTop(style, plinth);
    float cy0 = doorTop + 0.14 * FVS;
    bool hasConc = rbit(flags, RF_CONC) > 0.5 || isLobby;
    bool hasCloth = !isLobby && !hasConc && rbit(flags, RF_CLOTH) > 0.5;
    if (abs(u - uD) < canH + 1.3) {
      if (hasConc) {
        float tb = ruleBoxT(lro, lrd, lrinv, 0.0, 0.0, w, d, nMain, uD - canH, uD + canH, cy0, cy0 + 0.14 * FVS, 0.0, 1.25, nn);
        if (tb > 0.0 && tb < tOut) { tOut = tb; nOut = nn; codeOut = -15.0; }
        if (!isLobby && rbit(flags, RF_COLS) > 0.5) {
          for (int s = 0; s < uLoop2; s++) {
            float uc = uD + (s == 0 ? -1.0 : 1.0) * (canH - 0.22);
            tb = ruleBoxT(lro, lrd, lrinv, 0.0, 0.0, w, d, nMain, uc - 0.13, uc + 0.13, 0.0, cy0, 0.94, 1.20, nn);
            if (tb > 0.0 && tb < tOut) { tOut = tb; nOut = nn; codeOut = -16.0; }
          }
        }
      } else if (hasCloth) {
        float tb = ruleBoxT(lro, lrd, lrinv, 0.0, 0.0, w, d, nMain, uD - canH * 0.85, uD + canH * 0.85, cy0, cy0 + 0.14 * FVS, 0.0, 1.05, nn);
        if (tb > 0.0 && tb < tOut) { tOut = tb; nOut = nn; codeOut = -14.0; }
      }
    }
    if (rbit(flags, RF_PIPE) > 0.5) {
      float uP = rulePipeU(faceW, seed);
      if (abs(u - uP) < 1.6) {
        float tb = ruleBoxT(lro, lrd, lrinv, 0.0, 0.0, w, d, nMain, uP - 0.08, uP + 0.08, 0.0, top, 0.0, 0.15, nn);
        if (tb > 0.0 && tb < tOut) { tOut = tb; nOut = nn; codeOut = -18.0; }
      }
    }
  }

  /* 2) 窗格级：非商业楼（阳台/防盗窗/空调；一层门所在开间整格跳过，公寓大堂一层不做规则小件） */
  if (B.t2.y < 0.5 && !isCurtain && y >= plinth - 0.01 && y <= top + 0.01) {
    BayWin W = ruleBayWin(u, y, faceW, kindD, seed, fh, G, plinth, floors, frontMask);
    if (W.ok > 0.5) {
      float floorId = W.uf;
      float fid = abs(nMain.x) > 0.5 ? (nMain.x > 0.0 ? 1.0 : 2.0) : (nMain.z > 0.0 ? 3.0 : 4.0);
      float hBal = ruleBayHash(seed, W.colId, floorId, fid, 1.0);
      float hCage = ruleBayHash(seed, W.colId, floorId, fid, 2.0);
      float hAc = ruleBayHash(seed, W.colId, floorId, fid, 3.0);
      bool hasBal = rbit(flags, RF_BAL) > 0.5 && floorId >= 0.0 && hBal < 0.62;
      bool hasCage = !hasBal && rbit(flags, RF_CAGE) > 0.5 && (floorId < 0.0 || floorId <= cageTo + 0.25) && hCage < 0.72;
      bool hasAc = !hasBal && rbit(flags, RF_AC) > 0.5 && hAc < 0.42;
      if (hasBal) {
        float uc = (W.colId + 0.5) * W.cw;
        float hwB = W.cw * 0.42;
        float base = G + floorId * fh;
        /* 阳台板：实体混凝土板 */
        float tb = ruleBoxT(lro, lrd, lrinv, 0.0, 0.0, w, d, nMain, uc - hwB, uc + hwB, base + 0.05, base + 0.18, 0.0, 0.85, nn);
        if (tb > 0.0 && tb < tOut) { tOut = tb; nOut = nn; codeOut = -10.0; }
        /* 栏杆：竖条 + 顶扶手算实体，条缝透过去 */
        tb = ruleBoxT(lro, lrd, lrinv, 0.0, 0.0, w, d, nMain, uc - hwB, uc + hwB, base + 0.18, base + 1.12, 0.77, 0.85, nn);
        if (tb > 0.0 && tb < tOut) {
          vec3 P2 = lro + lrd * tb;
          float y2 = P2.y;
          float u2 = ruleFaceU(P2, 0.0, 0.0, w, d, nMain);
          float o2 = ruleFaceOut(P2, 0.0, 0.0, w, d, nMain);
          bool side = abs(nMain.x) > 0.5 ? abs(nn.z) > 0.5 : abs(nn.x) > 0.5;
          float cu = side ? o2 : u2;
          float hw = 0.017 + 0.55 * tb * uPixAng;
          float dbar = abs(fract(cu / 0.135 + 0.5) - 0.5) * 0.135;
          if (abs(nn.y) > 0.5 || y2 - base > 1.03 || dbar < hw) { tOut = tb; nOut = nn; codeOut = -11.0; }
        }
      } else if (hasCage) {
        /* 防盗窗：外挑铁栅笼，栅条缝透过去看窗 */
        float tb = ruleBoxT(lro, lrd, lrinv, 0.0, 0.0, w, d, nMain, W.u0 - 0.12, W.u1 + 0.12, W.y0 - 0.12, W.y1 + 0.12, 0.0, 0.40, nn);
        if (tb > 0.0 && tb < tOut) {
          vec3 P2 = lro + lrd * tb;
          float y2 = P2.y;
          float u2 = ruleFaceU(P2, 0.0, 0.0, w, d, nMain);
          float o2 = ruleFaceOut(P2, 0.0, 0.0, w, d, nMain);
          bool side = abs(nMain.x) > 0.5 ? abs(nn.z) > 0.5 : abs(nn.x) > 0.5;
          float cu = side ? o2 : u2;
          float hw = 0.018 + 0.55 * tb * uPixAng;
          float bu = abs(fract((cu - W.u0) / 0.155 + 0.5) - 0.5) * 0.155;
          float bv = abs(fract((y2 - W.y0) / 0.24 + 0.5) - 0.5) * 0.24;
          bool frame = abs(nn.y) > 0.5 || y2 < W.y0 - 0.05 || y2 > W.y1 + 0.05;
          if (frame || bu < hw || bv < hw) { tOut = tb; nOut = nn; codeOut = -12.0; }
        }
      }
      if (hasAc) {
        float tb = ruleBoxT(lro, lrd, lrinv, 0.0, 0.0, w, d, nMain, W.u1 - 0.28, W.u1 + 0.50, W.y0 - 0.62, W.y0 - 0.10, 0.0, 0.34, nn);
        if (tb > 0.0 && tb < tOut) { tOut = tb; nOut = nn; codeOut = -13.0; }
      }
    }
  }
  return codeOut < -9.5;
}
#endif
#endif

#if !defined(SPLIT_GEO) && !defined(FP_ISLAND) && !defined(FP_ISL_GROUND) && !defined(FP_ISL_ELEV) && !defined(FP_ISL_CITY) && !defined(FP_BASE) && !defined(FP_SKIN_SHOP) && !defined(FP_SKIN_STREET) && !defined(FP_SKIN_PLAIN) && !defined(FP_SKIN_ALL) && !defined(FP_RGEO_ISLG) && !defined(FP_RGEO_ISLE) && !defined(FP_RGEO_CITY) && !defined(FP_RGEO_CAPS) && !defined(FP_RSHADE) && (!defined(SPLIT_SHADE) || !defined(SPLIT_3PASS))
bool shadowed(vec3 ro, vec3 rd, int skipBi) {
  Hit H;
  float lim = uShadowMax > 0.0 ? uShadowMax : 1e9;
  return traceCity(ro, rd, skipBi, lim, false, true, H);
}
#endif

#if !defined(FP_ISLAND) && !defined(FP_ISL_GROUND) && !defined(FP_ISL_ELEV) && !defined(FP_SKIN_SHOP) && !defined(FP_SKIN_STREET) && !defined(FP_SKIN_PLAIN) && !defined(FP_SKIN_ALL) && !defined(FP_RGEO_ISLG) && !defined(FP_RGEO_ISLE)
/* 射线 vs 胶囊（线段 a→b + 半径 r）：返回表面距离，没打中 -1 */
float hitCapsule(vec3 ro, vec3 rd, vec3 a, vec3 b, float r, out vec3 nrm) {
  nrm = vec3(0.0);
  vec3 v = b - a;
  vec3 w0 = ro - a;
  float bb = dot(rd, v);
  float cc = dot(v, v);
  float dd = dot(rd, w0);
  float ee = dot(v, w0);
  float den = cc - bb * bb;
  float s = 0.0;
  float t = -dd;
  if (den > 1e-5) {
    s = clamp((ee - bb * dd) / den, 0.0, 1.0);
    t = s * bb - dd;
  }
  if (t < 0.0) return -1.0;
  vec3 pp = ro + rd * t;
  vec3 q = a + v * s;
  vec3 diff = pp - q;
  float d2 = dot(diff, diff);
  if (d2 > r * r) return -1.0;
  float th = t - sqrt(max(r * r - d2, 0.0));
  if (th < 0.0) return -1.0;
  nrm = normalize(diff + vec3(0.0, 1e-5, 0.0));
  return th;
}
#endif

/* ============================================================ 海岛地面（地形高度场 / 海河水面 / 路网 / 高架立交）
   求交与配色：台地一步快判 → 海面平面 → 海岸/河床保守步进 + 二分；
   地面路网 96 m 格；高架 32 m 细格 + 高度带裁剪 + 解析图元（桥面段棱柱 / 桥墩盒）。世界 y = 原数据高度 + uIslOff。 */
#if defined(RAY_IC_TERR_WALK) || defined(RAY_IC_TERR_NOISE) || defined(RAY_IC_NRM_PACK) || defined(RAY_IC_ROAD_COMMON)
#if defined(RAY_IC_TERR_NOISE)
float islHash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float islVnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = islHash21(i), b = islHash21(i + vec2(1.0, 0.0));
  float c = islHash21(i + vec2(0.0, 1.0)), d = islHash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
#endif
#if defined(RAY_IC_TERR_WALK)
float islRaw(vec2 w) {
  vec2 uv = (w + uIslTerrainHalf) / (2.0 * uIslTerrainHalf);
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) return -25.0;
  /* R32F 高度图硬件双线性：uv 正好对齐纹素中心，结果与下面手写双线性逐值一致，只需 1 次采样 */
  if (uIslTerrLinear > 0.5) return textureLod(uIslTerrH, uv, 0.0).r;
  float TN = uIslTerrainN;
  vec2 p = uv * TN - 0.5;
  vec2 i = floor(p), f = fract(p);
  ivec2 c0 = clamp(ivec2(i), ivec2(0), ivec2(int(TN) - 1));
  ivec2 c1 = clamp(c0 + ivec2(1), ivec2(0), ivec2(int(TN) - 1));
  float h00 = texelFetch(uIslTerrain, ivec2(c0.x, c0.y), 0).r;
  float h10 = texelFetch(uIslTerrain, ivec2(c1.x, c0.y), 0).r;
  float h01 = texelFetch(uIslTerrain, ivec2(c0.x, c1.y), 0).r;
  float h11 = texelFetch(uIslTerrain, ivec2(c1.x, c1.y), 0).r;
  return mix(mix(h00, h10, f.x), mix(h01, h11, f.x), f.y);
}
float islWalkH(float h) {
  if (uIslVarTerr > 0.5) return h;
  float t = clamp((h - 3.85) / 0.30, 0.0, 1.0);
  return h + t * t * (3.0 - 2.0 * t) * 0.42;
}
float islWalk(vec2 w) { return islWalkH(islRaw(w)); }
/* 真实水域遮罩（地形纹理 .g 通道，1=《天际线2》WaterSystem depth>0.08 的水体）：双线性采样后 >0.5 才算水。
   图幅外（外海）按水处理；没有遮罩数据时整张图为 0 → 退回旧行为（低于 y=0 平面全是水）。 */
float islWaterAt(vec2 w) {
  vec2 uv = (w + uIslTerrainHalf) / (2.0 * uIslTerrainHalf);
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) return 1.0;
  float TN = uIslTerrainN;
  vec2 p = uv * TN - 0.5;
  vec2 i = floor(p), f = fract(p);
  ivec2 c0 = clamp(ivec2(i), ivec2(0), ivec2(int(TN) - 1));
  ivec2 c1 = clamp(c0 + ivec2(1), ivec2(0), ivec2(int(TN) - 1));
  float g00 = texelFetch(uIslTerrain, ivec2(c0.x, c0.y), 0).g;
  float g10 = texelFetch(uIslTerrain, ivec2(c1.x, c0.y), 0).g;
  float g01 = texelFetch(uIslTerrain, ivec2(c0.x, c1.y), 0).g;
  float g11 = texelFetch(uIslTerrain, ivec2(c1.x, c1.y), 0).g;
  return mix(mix(g00, g10, f.x), mix(g01, g11, f.x), f.y) > 0.5 ? 1.0 : 0.0;
}
#endif
#if defined(RAY_IC_TERR_NORM)
vec3 islNorm(vec2 w) {
  float e = 12.0;
  float hl = islWalk(w - vec2(e, 0.0)), hr = islWalk(w + vec2(e, 0.0));
  float hd = islWalk(w - vec2(0.0, e)), hu = islWalk(w + vec2(0.0, e));
  return normalize(vec3(hl - hr, 2.0 * e, hd - hu));
}
#endif
#if defined(RAY_IC_TERR_NOISE)
vec4 islZoneAt(vec2 w) {
  vec2 uv = (w + uIslTerrainHalf) / (2.0 * uIslTerrainHalf);
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) return vec4(0.0);
  float ZN = uIslTerrainN;
  vec2 p = uv * ZN - 0.5;
  vec2 i = floor(p), f = fract(p);
  ivec2 c0 = clamp(ivec2(i), ivec2(0), ivec2(int(ZN) - 1));
  ivec2 c1 = clamp(c0 + ivec2(1), ivec2(0), ivec2(int(ZN) - 1));
  vec3 q00 = texelFetch(uIslTerrain, ivec2(c0.x, c0.y), 0).gba;
  vec3 q10 = texelFetch(uIslTerrain, ivec2(c1.x, c0.y), 0).gba;
  vec3 q01 = texelFetch(uIslTerrain, ivec2(c0.x, c1.y), 0).gba;
  vec3 q11 = texelFetch(uIslTerrain, ivec2(c1.x, c1.y), 0).gba;
  vec3 z = mix(mix(q00, q10, f.x), mix(q01, q11, f.x), f.y);
  return vec4(clamp(z, 0.0, 1.0), 1.0);
}
vec3 islSky(vec3 rd) {
  float h = clamp(rd.y, 0.0, 1.0);
  vec3 c = mix(uSkyHorizon, uSkyZenith, pow(h, 0.55));
  float sd = max(dot(rd, uSunDir), 0.0);
  c += uSunLight * (pow(sd, 1200.0) * 3.0 + pow(sd, 30.0) * 0.06);
  if (rd.y < 0.0) c = mix(uSkyHorizon, uFogCol, 0.7);
  return c;
}
#endif
#if defined(RAY_IC_NRM_PACK)
/* 高架命中法线打包进命中表的 face 通道（24 位整数：nx 11 位 + nz 11 位 + ny 符号 1 位），
   着色遍直接解出来，不用再把高架再求交一遍。 */
float islPackNrm(vec3 n) {
  float qx = floor((clamp(n.x, -1.0, 1.0) * 0.5 + 0.5) * 2047.0 + 0.5);
  float qz = floor((clamp(n.z, -1.0, 1.0) * 0.5 + 0.5) * 2047.0 + 0.5);
  return qx + qz * 2048.0 + (n.y < 0.0 ? 8388608.0 : 0.0);
}
vec3 islUnpackNrm(float v) {
  float qx = mod(v, 2048.0);
  float qz = mod(floor(v / 2048.0), 2048.0);
  float sy = v >= 8388608.0 ? -1.0 : 1.0;
  float nx = qx / 2047.0 * 2.0 - 1.0;
  float nz = qz / 2047.0 * 2.0 - 1.0;
  float ny = sqrt(max(0.0, 1.0 - nx * nx - nz * nz));
  return normalize(vec3(nx, sy * max(ny, 1e-4), nz));
}
#endif
#if defined(RAY_IC_SAFE_DIR2)
vec2 islSafeDir2(vec2 d) {
  return vec2(
    abs(d.x) < 1e-8 ? (d.x < 0.0 ? -1e-8 : 1e-8) : d.x,
    abs(d.y) < 1e-8 ? (d.y < 0.0 ? -1e-8 : 1e-8) : d.y);
}
#endif
#if defined(RAY_IC_TRACE_GROUND)
/* 第一档远景：用 128² 地形粗格最大高度表沿 [tStart, tEnd] 逐格证明“整段都露不出陆地”。
   只要有一格的最大高度够得着射线（含 0.6 m 台地抬升余量）就返回 false，交回原来的 56 步 march —— 结果不变，只省海面/空地的盲走。 */
bool islFarNoLand(vec3 ro, vec3 rd, float y0, float tStart, float tEnd) {
  float TN = uIslTerrMaxN;
  float cs = 2.0 * uIslTerrainHalf / TN;
  vec2 d = islSafeDir2(rd.xz);
  float invx = 1.0 / d.x, invz = 1.0 / d.y;
  float t = tStart;
  for (int i = 0; i < uLoop64; i++) {
    if (t >= tEnd - 1e-3) return true;
    vec2 p = ro.xz + rd.xz * t;
    ivec2 c = ivec2(floor((p + uIslTerrainHalf) / cs));
    if (c.x < 0 || c.y < 0 || c.x >= int(TN) || c.y >= int(TN)) return true;
    float ex = (float(c.x) + (d.x > 0.0 ? 1.0 : 0.0)) * cs - uIslTerrainHalf;
    float ez = (float(c.y) + (d.y > 0.0 ? 1.0 : 0.0)) * cs - uIslTerrainHalf;
    float tnx = abs(d.x) < 1e-7 ? 1e30 : (ex - ro.x) * invx;
    float tnz = abs(d.y) < 1e-7 ? 1e30 : (ez - ro.z) * invz;
    float tNext = min(min(tnx, tnz), tEnd);
    if (tNext < t + 1e-4) tNext = t + 1e-4;
    float yMin = y0 + rd.y * tNext;
    float hMax = texelFetch(uIslAux, c, 0).r;
    if (hMax > max(yMin, uIslWaterPlane) + 0.6) return false;
    t = tNext;
  }
  return false;
}
/* 公式地形：粗格最大高度表检查线段 [t0,t1] 内有没有高于 lim 的地形（丘陵/山体），有就退回 58 步步进 */
bool islSegMaxAbove(vec3 ro, vec3 rd, float t0, float t1, float lim) {
  float TN = uIslTerrMaxN;
  float cs = 2.0 * uIslTerrainHalf / TN;
  vec2 d = islSafeDir2(rd.xz);
  float invx = 1.0 / d.x, invz = 1.0 / d.y;
  float t = t0;
  for (int i = 0; i < uLoop64; i++) {
    if (t >= t1 - 1e-3) return false;
    vec2 p = ro.xz + rd.xz * t;
    ivec2 c = ivec2(floor((p + uIslTerrainHalf) / cs));
    if (c.x < 0 || c.y < 0 || c.x >= int(TN) || c.y >= int(TN)) return false;
    float hMax = texelFetch(uIslAux, c, 0).r;
    if (hMax > lim) return true;
    float ex = (float(c.x) + (d.x > 0.0 ? 1.0 : 0.0)) * cs - uIslTerrainHalf;
    float ez = (float(c.y) + (d.y > 0.0 ? 1.0 : 0.0)) * cs - uIslTerrainHalf;
    float tnx = abs(d.x) < 1e-7 ? 1e30 : (ex - ro.x) * invx;
    float tnz = abs(d.y) < 1e-7 ? 1e30 : (ez - ro.z) * invz;
    float tNext = min(min(tnx, tnz), t1);
    if (tNext < t + 1e-4) tNext = t + 1e-4;
    t = tNext;
  }
  return true;
}
/* 地形 + 水面：kind 4 = 地面/河床，5 = 水面 */
bool islTraceGround(vec3 ro, vec3 rd, float tMin, float tMax, out float tOut, out float kind, out vec3 nOut) {
  tOut = 1e9; kind = 0.0; nOut = vec3(0.0, 1.0, 0.0);
  if (rd.y >= -1e-5) return false;
  float y0 = ro.y - uIslOff;                    // 未平移高度
  bool groundOn = uIslGroundOn > 0.5;
  if (uIslVarTerr > 0.5) {
    /* 公式地形/真实高度场：高度场直接是世界 y（shift=0）；水面只在真实水域遮罩内出现（低于水面的干地/洼地不画水） */
    float tStart = max(tMin, 0.0);
    if (groundOn && y0 <= islWalk(ro.xz) + 0.02) {
      tOut = tStart; kind = 4.0; nOut = islNorm(ro.xz); return true;
    }
    if (groundOn) {
      float tP = (uIslWalkPlane - y0) / rd.y;
      if (tP >= tStart && tP <= tMax && !islSegMaxAbove(ro, rd, tStart, tP, uIslWalkPlane + 0.5)) {
        vec2 wp = ro.xz + rd.xz * tP;
        if (abs(islRaw(wp) - uIslWalkPlane) <= 0.12) {
          tOut = tP; kind = 4.0; nOut = islNorm(wp); return true;
        }
      }
    }
    float tWater = (y0 > uIslWaterPlane) ? (uIslWaterPlane - y0) / rd.y : -1.0;
    bool hasWater = (uIslWaterOn > 0.5) && (tWater > tStart + 1e-3) && islWaterAt(ro.xz + rd.xz * tWater) > 0.5;
    float tEnd = tMax;
    if (hasWater) tEnd = min(tEnd, tWater);
    if (!groundOn || tEnd <= tStart + 1e-3) {
      if (hasWater && tWater <= tMax) { tOut = tWater; kind = 5.0; nOut = vec3(0.0, 1.0, 0.0); return true; }
      return false;
    }
    if (uFarOn > 0.5 && tEnd > uFarDist && tEnd - tStart > 1.0 && islFarNoLand(ro, rd, y0, tStart, tEnd)) {
      if (hasWater && tWater <= tMax) { tOut = tWater; kind = 5.0; nOut = vec3(0.0, 1.0, 0.0); return true; }
      return false;
    }
    float t = tStart;
    float d = (y0 + rd.y * t) - islWalk(ro.xz + rd.xz * t);
    if (d <= 0.0) { tOut = t; kind = 4.0; nOut = islNorm(ro.xz + rd.xz * t); return true; }
    /* 等距步进 + 二分细化（与旧地形同口径；每次 islWalk 在支持浮点线性过滤的设备上是 1 次硬件双线性采样） */
    {
      float dt = clamp((tEnd - t) / 56.0, 1.2, 140.0);
      for (int i = 0; i < uLoopMarch; i++) {
        float tCur = min(tEnd, t + dt);
        if (tCur <= t + 1e-4) break;
        float dCur = (y0 + rd.y * tCur) - islWalk(ro.xz + rd.xz * tCur);
        if (dCur <= 0.0) {
          float tA = t, tB = tCur, dA = d, dB = dCur;
          for (int b = 0; b < uLoop8; b++) {
            float tm = 0.5 * (tA + tB);
            float dm = (y0 + rd.y * tm) - islWalk(ro.xz + rd.xz * tm);
            if (dm <= 0.0) { tB = tm; dB = dm; } else { tA = tm; dA = dm; }
          }
          /* 8 次二分后区间仍有 dt/256（dt 顶到上限 140 时 ≈0.55 m）：直接取 tB，相邻像素的地面命中点会按 0.55 m 一档沿视线跳，
             阴影射线起点跟着跳 → 阴影边界成台阶。末区间按两端高度差做一次割线插值，把命中点还原成连续值（0.55 m 内高度场近似直线）。 */
          float tt = tA + (tB - tA) * clamp(dA / max(dA - dB, 1e-6), 0.0, 1.0);
          tOut = tt; kind = 4.0; nOut = islNorm(ro.xz + rd.xz * tt);
          return true;
        }
        t = tCur; d = dCur;
        if (tCur >= tEnd - 1e-4) break;
      }
    }
    if (hasWater && tWater <= tMax) { tOut = tWater; kind = 5.0; nOut = vec3(0.0, 1.0, 0.0); return true; }
    return false;
  }
  float tP = (uIslWalkPlane - y0) / rd.y;
  float tStart = max(max(tP, tMin), 0.0);
  if (groundOn && tStart <= tMax && y0 >= uIslWalkPlane - 0.12) {
    vec2 wp = ro.xz + rd.xz * tStart;
    if (islRaw(wp) >= 4.10) { tOut = tStart; kind = 4.0; nOut = vec3(0.0, 1.0, 0.0); return true; }
  }
  float tWater = (y0 > uIslWaterPlane) ? (uIslWaterPlane - y0) / rd.y : -1.0;
  bool hasWater = (uIslWaterOn > 0.5) && (tWater > tStart + 1e-3);
  float tEnd = tMax;
  if (hasWater) tEnd = min(tEnd, tWater);
  if (!groundOn || tEnd <= tStart + 1e-3) {
    if (hasWater && tWater <= tMax) { tOut = tWater; kind = 5.0; nOut = vec3(0.0, 1.0, 0.0); return true; }
    return false;
  }
  float dt = clamp((tEnd - tStart) / 56.0, 1.2, 140.0);
  float tPrev = tStart;
  float dPrev = (y0 + rd.y * tStart) - islWalk(ro.xz + rd.xz * tStart);
  if (dPrev <= 0.0) {
    tOut = tStart; kind = 4.0; nOut = islNorm(ro.xz + rd.xz * tStart);
    return true;
  }
  /* 精确的粗格证明：整段（≥200m）里每个 112 m 格的最大地形高都够不到射线 → 这段绝无地形，
     直接判水面/没命中，不走 56 步等距 march。只跳过数学上确定为空的部分，不改画面。 */
  if (tEnd - tStart > 200.0 && islFarNoLand(ro, rd, y0, tStart, tEnd)) {
    if (hasWater && tWater <= tMax) { tOut = tWater; kind = 5.0; nOut = vec3(0.0, 1.0, 0.0); return true; }
    return false;
  }
  for (int i = 0; i < uLoopMarch; i++) {
    float tCur = min(tEnd, tPrev + dt);
    if (tCur <= tPrev + 1e-4) break;
    vec2 w = ro.xz + rd.xz * tCur;
    float d = (y0 + rd.y * tCur) - islWalk(w);
    if (d <= 0.0) {
      float tA = tPrev, tB = tCur, dA = dPrev, dB = d;
      for (int b = 0; b < uLoop8; b++) {
        float tm = 0.5 * (tA + tB);
        vec2 wm = ro.xz + rd.xz * tm;
        float dm = (y0 + rd.y * tm) - islWalk(wm);
        if (dm <= 0.0) { tB = tm; dB = dm; } else { tA = tm; dA = dm; }
      }
      /* 同变高度分支：末区间割线插值，避免命中距离落在 dt/256 的档位上（阴影边界会因此呈台阶） */
      float tt = tA + (tB - tA) * clamp(dA / max(dA - dB, 1e-6), 0.0, 1.0);
      tOut = tt; kind = 4.0; nOut = islNorm(ro.xz + rd.xz * tt);
      return true;
    }
    tPrev = tCur; dPrev = d;
  }
  if (hasWater && tWater <= tMax) { tOut = tWater; kind = 5.0; nOut = vec3(0.0, 1.0, 0.0); return true; }
  return false;
}
#endif
#if defined(RAY_IC_OLD_ELEV)
/* 高架 / 立交 / 跨河桥：两级格子 DDA（粗格 256 m 只查有没有高架 → 有才下钻 32 m 细格）
   + 高度带裁剪 + 图元外接圆剔除 + 图元解析求交（桥面段 = 棱柱，桥墩 = 定向方柱）。
   桥面段的各个面（桥面、护栏顶/内壁、桥体外壁、板底、分隔带）都是平面，射线和平面解交点 t 后，
   在段局部坐标 (s 沿轴、u 横向) 里判点是否落在对应四边形内，法线与三角网时期同一套朝向。 */
float islQuadEdge(vec2 a, vec2 b, vec2 p) { return (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x); }
bool islSpanQuadIn(float o, vec2 nAd, vec2 nBd, float L, vec2 p) {
  float tA = nAd.x, cA = nAd.y, tB = nBd.x, cB = nBd.y;
  vec2 c1 = vec2(o * tA, o * cA), c2 = vec2(L + o * tB, o * cB);
  vec2 c3 = vec2(L - o * tB, -o * cB), c4 = vec2(-o * tA, -o * cA);
  return islQuadEdge(c4, c1, p) <= 0.0 && islQuadEdge(c1, c2, p) <= 0.0
      && islQuadEdge(c2, c3, p) <= 0.0 && islQuadEdge(c3, c4, p) <= 0.0;
}
bool islSpanEndOk(float s, float u, vec2 nAd, vec2 nBd, float L) {
  return (s * nAd.y - u * nAd.x) >= -1e-4 && ((L - s) * nBd.y + u * nBd.x) >= -1e-4;
}
void islSlab1(float o, float d, float lo, float hi, inout float t0, inout float t1, inout float axIn, inout float axOut, float a) {
  if (abs(d) < 1e-8) { if (o < lo || o > hi) { t0 = 1.0e9; t1 = -1.0e9; } return; }
  float ia = (lo - o) / d, ib = (hi - o) / d;
  float l = min(ia, ib), h = max(ia, ib);
  if (l > t0) { t0 = l; axIn = a; }
  if (h < t1) { t1 = h; axOut = a; }
}
#endif
#if defined(RAY_IC_ROAD_COMMON)
/* ============================================================ 统一路网层（地面路 / 高速 / 高架桥 / 匝道同一套段表）
   每段是带纵坡的扁盒棱柱：顶面、底板、左右侧壁、端头都由同一套解析式求交；
   128×128 粗格空网直接跳过，非空格按高度带先剔，再查格内少量路段。 */
struct RoadSeg {
  vec3 M; float hl;
  vec2 dir; float ky; float halfW;
  float halfCarry; float thick; float flags; float tHalf;
  float extA; float extB; float tLatA; float tLatB;
};
RoadSeg roadLoad(int sid) {
  int row = sid / 64, col = (sid - row * 64) * 4;
  ivec2 base = ivec2(col, row);
  vec4 t0 = texelFetch(uRoadSeg, base, 0);
  vec4 t1 = texelFetch(uRoadSeg, base + ivec2(1, 0), 0);
  vec4 t2 = texelFetch(uRoadSeg, base + ivec2(2, 0), 0);
  vec4 t3 = texelFetch(uRoadSeg, base + ivec2(3, 0), 0);
  RoadSeg s;
  s.M = t0.xyz; s.hl = t0.w;
  s.dir = t1.xy; s.ky = t1.z; s.halfW = t1.w;
  s.halfCarry = t2.x; s.thick = t2.y; s.flags = t2.z; s.tHalf = t2.w;
  s.extA = t3.x; s.extB = t3.y; s.tLatA = t3.z; s.tLatB = t3.w;
  return s;
}
#endif
#if defined(RAY_IC_ROAD_WALLS)
vec4 roadTexAt(int idx) {
  int rw = int(uRoadSegW + 0.5);
  int row = idx / rw, col = idx - row * rw;
  return texelFetch(uRoadSeg, ivec2(col, row), 0);
}
#endif
#if defined(RAY_IC_ROAD_SOLID)
/* 带纵坡的扁盒棱柱求交：uC 为横向中心偏移、topOff 为顶面额外抬高、th 为板厚；顶/底/左右侧/端头共用 */
void roadBoxTest(RoadSeg S, int sid, float uC, float hw, float topOff, float th, vec3 ro, vec3 rd, float tMin, float tMax, inout float tOut, inout vec3 nOut, inout float auxOut) {
  vec2 perp = vec2(-S.dir.y, S.dir.x);
  vec3 rel = ro - S.M;
  float sO = dot(rel.xz, S.dir), uO = dot(rel.xz, perp) - uC, yO = rel.y;
  float ds = dot(rd.xz, S.dir), du = dot(rd.xz, perp), rdy = rd.y;
  float sMin = -(S.hl + S.extA), sMax = S.hl + S.extB;
  float tBest = min(tOut, tMax);
  bool hit = false;
  float den = rdy - S.ky * ds;
  if (abs(den) > 1e-6) {
    float t = (S.ky * sO + topOff - yO) / den;
    if (t > tMin && t < tBest) {
      float s = sO + ds * t, u = uO + du * t;
      if (s >= sMin && s <= sMax && abs(u) <= hw) {
        tBest = t; nOut = normalize(vec3(-S.ky * S.dir.x, 1.0, -S.ky * S.dir.y)); auxOut = float(sid) * 16.0; hit = true;
      }
    }
    float tb = (S.ky * sO + topOff - th - yO) / den;
    if (tb > tMin && tb < tBest) {
      float s = sO + ds * tb, u = uO + du * tb;
      if (s >= sMin && s <= sMax && abs(u) <= hw) {
        tBest = tb; nOut = normalize(vec3(S.ky * S.dir.x, -1.0, S.ky * S.dir.y)); auxOut = float(sid) * 16.0 + 1.0; hit = true;
      }
    }
  }
  for (int side = 0; side < 2; side++) {
    if (abs(du) < 1e-7) continue;
    float target = side == 0 ? hw : -hw;
    float t = (target - uO) / du;
    if (t > tMin && t < tBest) {
      float s = sO + ds * t;
      if (s >= sMin && s <= sMax) {
        float y = yO + rdy * t, yTop = S.ky * s + topOff;
        if (y <= yTop + 0.02 && y >= yTop - th - 0.02) {
          tBest = t; nOut = vec3(perp.x, 0.0, perp.y) * (side == 0 ? 1.0 : -1.0);
          auxOut = float(sid) * 16.0 + (side == 0 ? 2.0 : 3.0); hit = true;
        }
      }
    }
  }
  for (int cap = 0; cap < 2; cap++) {
    if (abs(ds) < 1e-7) continue;
    float target = cap == 0 ? sMax : sMin;
    float t = (target - sO) / ds;
    if (t > tMin && t < tBest) {
      float u = uO + du * t;
      if (abs(u) <= hw) {
        float y = yO + rdy * t, yTop = S.ky * target + topOff;
        if (y <= yTop + 0.02 && y >= yTop - th - 0.02) {
          tBest = t; nOut = vec3(S.dir.x, 0.0, S.dir.y) * (cap == 0 ? 1.0 : -1.0);
          auxOut = float(sid) * 16.0 + (cap == 0 ? 4.0 : 5.0); hit = true;
        }
      }
    }
  }
  if (hit) tOut = tBest;
}
#endif
#if defined(RAY_IC_ROAD_WALLS)
/* ---------- 路侧侧墙 / 地铁护栏 / 节点侧墙（公式，取代 3D 墙体网格） ----------
   断面与 bake-skyline-structs 一致（数值已按烘培同口径存进路网纹理）：
   · 路侧（[v9] 对齐《天际线2》原版固定截面侧积木，不再按局部地形 drop 动态算墙）：
           yT = 路面 + (max(sideTop,0) − roadTop)，厚 0.5 m（外立面 lat+0.25、内壁 lat−0.25），
           墙顶固定 +0.97（RoadElevatedSide0.5 / RoadRaisedSide0.5 的 bmax.y=+0.9729）；
           高架桥（flags bit8，对应 RoadElevatedSide0.5，bmin.y=−1.0）：外立面底 yT−1.0，桥底 −2.0 由路段棱柱封；
           路堤 Raised（flags bit4=16，对应 RoadRaisedSide0.5，bmin.y=−10.0）：外立面底 yT−10.0 埋进填方路堤；
           内壁只画到路面。是否画墙由烘焙的 wallMask 位决定（整条边连续），与地形高度无关。
   · 地铁 cls4：外立面 lat、内缩 0.26（厚 0.26）；y0 = 路面 + (sideTop − roadTop)；
           drop > 0.9 时护栏高 0.95。
   aux 编码改为 segId * 16 + face：0 顶 / 1 底 / 2,3 左右 / 4,5 端头 / 6,7 路口顶底 /
   8 墙外皮 / 9 墙顶 / 10 墙内壁 / 11 地铁护栏。 */
float roadWallHH(bool sub, float drop) {
  if (sub) return drop > 0.9 ? 0.95 : 0.0;
  /* [v9] 原版 RoadElevatedSide0.5 / RoadRaisedSide0.5 顶高固定 +0.9729，不随地形高差伸缩
     （以前 min(0.97, 0.15+0.82·drop) 在路堤贴地处 hh→0，墙一截有一截无，就是截图里一块块的"封边块"） */
  return 0.97;
}
/* 2D 射线-AABB（局部 s/u 平面）：把斜着路过、根本没穿过墙截面的候选在取地形前挡掉 */
bool roadWallSlab(float o, float d, float lo, float hi, inout float t0, inout float t1) {
  if (abs(d) < 1e-7) return o >= lo && o <= hi;
  float ta = (lo - o) / d, tb = (hi - o) / d;
  if (ta > tb) { float tt = ta; ta = tb; tb = tt; }
  t0 = max(t0, ta); t1 = min(t1, tb);
  return t0 <= t1;
}
void roadSideWallTest(RoadSeg S, int sid, vec4 t4, int side, vec3 ro, vec3 rd, float tMin, float tMax, inout float tOut, inout vec3 nOut, inout float auxOut) {
  int f = int(S.flags + 0.5);
  bool sub = (f & 7) == 4;
  bool raised = !sub && (f & 16) != 0;   // [v9] 路堤 Raised 段（RoadRaisedSide0.5：−10 m 裙边）；高架桥走 ElevatedSide0.5（−1.0）+ 桥底 −2.0
  float sgn = side == 0 ? 1.0 : -1.0;
  float lat = side == 0 ? t4.x : t4.y;
  if (sub ? (lat < 0.22) : (lat < 0.30)) return;
  float sideTop = (f & 64) != 0 ? -0.2 : 0.0;
  float topBase = sub ? t4.w : (t4.w - sideTop);   // 相对路面（烘培后 S 面）的墙顶基准偏移
  float uOut = sub ? lat : lat + 0.25;
  float uIn = sub ? max(lat - 0.26, 0.0) : max(lat - 0.25, 0.0);
  vec2 perp = vec2(-S.dir.y, S.dir.x);
  vec3 rel = ro - S.M;
  float sO = dot(rel.xz, S.dir), uO = dot(rel.xz, perp), yO = rel.y;
  float ds = dot(rd.xz, S.dir), du = dot(rd.xz, perp), dy = rd.y;
  float sMin = -(S.hl - 0.14), sMax = S.hl - 0.14;
  float uA = sgn * uOut, uB = sgn * uIn;
  float uLo = min(uA, uB), uHi = max(uA, uB);
  float tBest = min(tOut, tMax);
  /* 先做局部 s/u 截面 + 高度带粗剔：没穿过墙截面/从墙上方飞过的候选不取地形 */
  float tw0 = tMin, tw1 = tBest;
  if (!roadWallSlab(sO, ds, sMin, sMax, tw0, tw1)) return;
  if (!roadWallSlab(uO, du, uLo - 0.002, uHi + 0.002, tw0, tw1)) return;
  float yA = yO + dy * tw0, yB = yO + dy * tw1;
  float yLoB = min(S.ky * sMin, S.ky * sMax) + topBase - 10.5;   // [v9] Raised 侧墙裙边到 −10，粗剔带同步放宽
  float yHiB = max(S.ky * sMin, S.ky * sMax) + topBase + 1.05;
  if (min(yA, yB) > yHiB || max(yA, yB) < yLoB) return;
  /* 顶面：y(s) = 路面纵坡 + topBase + hh(s)，hh 由外立面点地形高迭代 3 次 */
  float denT = dy - S.ky * ds;
  if (denT < -1e-5) {
    float tFlat = (S.ky * sO + topBase - yO) / denT;
    float tMaxH = (S.ky * sO + topBase + 0.97 - yO) / denT;
    if (max(tFlat, tMaxH) > tw0 && min(tFlat, tMaxH) < tw1) {
      float t = tFlat;
      for (int it = 0; it < 3; it++) {
        float s = sO + ds * t;
        vec2 ow = S.M.xz + S.dir * s + perp * (sgn * uOut);
        float drop = S.M.y + S.ky * s + topBase - islWalk(ow);
        t = (S.ky * sO + topBase + roadWallHH(sub, drop) - yO) / denT;
      }
      if (t > tMin && t < tBest) {
        float s = sO + ds * t, u = uO + du * t;
        if (s >= sMin && s <= sMax && u >= uLo - 0.002 && u <= uHi + 0.002) {
          vec2 ow = S.M.xz + S.dir * s + perp * (sgn * uOut);
          float drop = S.M.y + S.ky * s + topBase - islWalk(ow);
          float hh = roadWallHH(sub, drop);
          float yTop = S.ky * s + topBase + hh;
          if (hh > 0.0 && abs((yO + dy * t) - yTop) < 0.09) {
            tBest = t;
            nOut = normalize(vec3(-S.ky * S.dir.x, 1.0, -S.ky * S.dir.y));
            auxOut = float(sid) * 16.0 + (sub ? 11.0 : 9.0);
          }
        }
      }
    }
  }
  /* 外立面 / 内壁（两片都按最近距离；法线由 islShadeHit 翻向相机） */
  if (abs(du) > 1e-6) {
    for (int fc = 0; fc < 2; fc++) {
      float target = fc == 0 ? sgn * uOut : sgn * uIn;
      float t = (target - uO) / du;
      if (t <= tMin || t >= tBest || t > tw1 + 0.002) continue;
      float s = sO + ds * t, y = yO + dy * t;
      if (s < sMin || s > sMax) continue;
      vec2 ow = S.M.xz + S.dir * s + perp * (sgn * uOut);
      float drop = S.M.y + S.ky * s + topBase - islWalk(ow);
      float hh = roadWallHH(sub, drop);
      if (hh <= 0.0) continue;
      float yBase = S.ky * s + topBase;
      float yTop = yBase + hh;
      float yBot = (fc == 0) ? (sub ? yBase : yBase - (raised ? 10.0 : 1.0)) : (sub ? yBase : S.ky * s);
      if (y > yTop + 0.02 || y < yBot - 0.02) continue;
      tBest = t;
      nOut = vec3(perp.x, 0.0, perp.y) * sgn * (fc == 0 ? 1.0 : -1.0);
      auxOut = float(sid) * 16.0 + (sub ? 11.0 : (fc == 0 ? 8.0 : 10.0));
    }
  }
  tOut = tBest;
}
void roadWallsTest(RoadSeg S, int sid, vec3 ro, vec3 rd, float tMin, float tMax, inout float tOut, inout vec3 nOut, inout float auxOut) {
  int f = int(S.flags + 0.5);
  if ((f & 7) == 3) return;
  int m = (f >> 7) & 3;
  if (m == 0) return;
  /* 取墙纹素前先用 S 的平面范围挡掉不穿过路带（含两侧 0.25 m 墙厚）的候选；
     [v9] 不再假设墙 lat≈halfW（不对称路口/单侧人行道 lat 可明显小于 halfW），按 |u| ≤ halfW+1.5 粗筛 */
  vec2 perp = vec2(-S.dir.y, S.dir.x);
  vec3 rel = ro - S.M;
  float sO = dot(rel.xz, S.dir), uO = dot(rel.xz, perp);
  float ds = dot(rd.xz, S.dir), du = dot(rd.xz, perp);
  float ta = tMin, tb = min(tOut, tMax);
  if (!roadWallSlab(sO, ds, -(S.hl - 0.14), S.hl - 0.14, ta, tb)) return;
  float uBnd = S.halfW + 1.5;
  if (!roadWallSlab(uO, du, -uBnd, uBnd, ta, tb)) return;
  vec4 t4 = roadTexAt(int(uRoadWallTex + 0.5) + sid);
  if ((m & 1) != 0) roadSideWallTest(S, sid, t4, 0, ro, rd, tMin, tMax, tOut, nOut, auxOut);
  if ((m & 2) != 0) roadSideWallTest(S, sid, t4, 1, ro, rd, tMin, tMax, tOut, nOut, auxOut);
}
#endif
#if defined(RAY_IC_ROAD_SOLID)
void roadSegSolidTest(RoadSeg S, int sid, vec3 ro, vec3 rd, float tMin, float tMax, inout float tOut, inout vec3 nOut, inout float auxOut) {
  /* 贴地路段（flags 的 bit3=0）：路面压在 0.35 m 薄板上、板底/侧壁/端头都埋在地形里，只有顶面可见。
     v6 真下沉（对齐《天际线2》）：不再是一张平面，按存档真实横断面分三层求交——
       ① 路侧带（人行道/路肩）抬高面：S + topOff（普通路 +0.20，= 曲线 y，和草地同高）；
       ② 车行道（沥青）基准面：S（= 曲线 y − 0.20，下挖 0.20）；
       ③ 路缘立面：|u| = halfCarry − 0.06 处从沥青面到路侧带顶的 0.20 m 竖直台阶（aux 面号 2/3 → 混凝土色）。
     topOff 存在墙纹素 t4.w（bake 的 topOffSub = sideTop − roadTop；≤0.04 视为同层，如高速路肩、轨道道砟，走单平面）。
     高架/桥梁/地下段仍走完整棱柱求交。 */
  if ((int(S.flags + 0.5) & 8) == 0) {
    vec2 perp = vec2(-S.dir.y, S.dir.x);
    vec3 rel = ro - S.M;
    float ds = dot(rd.xz, S.dir), du = dot(rd.xz, perp);
    float sO = dot(rel.xz, S.dir), uO = dot(rel.xz, perp), yO = rel.y;
    float sMin = -(S.hl + S.extA), sMax = S.hl + S.extB;
    float tBest = min(tOut, tMax);
    vec3 nTop = normalize(vec3(-S.ky * S.dir.x, 1.0, -S.ky * S.dir.y));
    float topOff = 0.0;
#if defined(RAY_IC_ROAD_WALLS)
    topOff = roadTexAt(int(uRoadWallTex + 0.5) + sid).w;
#endif
    if (topOff < 0.04) topOff = 0.0;
    float den = rd.y - S.ky * ds;
    if (abs(den) > 1e-6) {
      if (topOff > 0.0) {
        float tt = (S.ky * sO + topOff - yO) / den;
        if (tt > tMin && tt < tBest) {
          float s = sO + ds * tt, u = uO + du * tt;
          if (s >= sMin && s <= sMax && abs(u) <= S.halfW && abs(u) >= S.halfCarry - 0.10) {
            tBest = tt; nOut = nTop; auxOut = float(sid) * 16.0;
          }
        }
      }
      float tt = (S.ky * sO - yO) / den;
      if (tt > tMin && tt < tBest) {
        float s = sO + ds * tt, u = uO + du * tt;
        float uLim = topOff > 0.0 ? S.halfCarry : S.halfW;
        if (s >= sMin && s <= sMax && abs(u) <= uLim) {
          tBest = tt; nOut = nTop; auxOut = float(sid) * 16.0;
        }
      }
      if (topOff > 0.0 && abs(du) > 1e-7) {
        for (int side = 0; side < 2; side++) {
          float target = (side == 0 ? 1.0 : -1.0) * max(S.halfCarry - 0.06, 0.05);
          float tc = (target - uO) / du;
          if (tc > tMin && tc < tBest) {
            float s = sO + ds * tc;
            if (s >= sMin && s <= sMax) {
              float yy = yO + rd.y * tc, yB = S.ky * s, yT2 = yB + topOff;
              if (yy <= yT2 + 0.005 && yy >= yB - 0.005) {
                tBest = tc; nOut = vec3(perp.x, 0.0, perp.y) * (side == 0 ? 1.0 : -1.0);
                auxOut = float(sid) * 16.0 + (side == 0 ? 2.0 : 3.0);
              }
            }
          }
        }
      }
    }
    /* 只有真正命中（tBest < tMax）才提交；tBest == min(tOut,tMax) 是未命中时的上限哨兵，不能当成命中 */
    if (tBest < tOut && tBest < tMax) tOut = tBest;
    return;
  }
  roadBoxTest(S, sid, 0.0, S.halfW, 0.0, S.thick, ro, rd, tMin, tMax, tOut, nOut, auxOut);
}
#endif
#if defined(RAY_IC_ROAD_SOLID) && defined(RAY_IC_ROAD_WALLS)
void roadSegTest(RoadSeg S, int sid, vec3 ro, vec3 rd, float tMin, float tMax, inout float tOut, inout vec3 nOut, inout float auxOut) {
  roadSegSolidTest(S, sid, ro, rd, tMin, tMax, tOut, nOut, auxOut);
  roadWallsTest(S, sid, ro, rd, tMin, tMax, tOut, nOut, auxOut);
}
#endif
#if defined(RAY_IC_ROAD_SOLID)
/* 路口面：nstrip.a 真实轮廓简单多边形（凹形保留），平面 y = a*x + b*z + c，逐边奇偶交点判内外 */
vec2 roadJuncVert(int vStart, int i) {
  int ti = vStart + (i >> 1);
  int rw = int(uRoadSegW + 0.5);
  int row = ti / rw, col = ti - row * rw;
  vec4 v = texelFetch(uRoadSeg, ivec2(col, row), 0);
  return (i & 1) == 0 ? v.xy : v.zw;
}
void roadJuncTest(int pid, vec3 ro, vec3 rd, float tMin, float tMax, inout float tOut, inout vec3 nOut, inout float auxOut) {
  int row = pid / 64, col = (pid - row * 64) * 4;
  ivec2 base = ivec2(col, row);
  vec4 t0 = texelFetch(uRoadSeg, base, 0);
  vec4 t1 = texelFetch(uRoadSeg, base + ivec2(1, 0), 0);
  vec4 t2 = texelFetch(uRoadSeg, base + ivec2(2, 0), 0);
  /* 层开关：板厚 th > 0.5 是高架路口面（桥梁），0.05 是贴地路口面（路网） */
  if ((t2.z > 0.5 ? uRoadBridgeOn : uIslRoadOn) < 0.5) return;
  float pa = t0.x, pb = t0.y, pc = t0.z, th = t2.z;
  float den = rd.y - pa * rd.x - pb * rd.z;
  if (abs(den) < 1e-6) return;
  bool top = den < 0.0;
  float planeC = top ? pc : pc - th;
  float t = (planeC + pa * ro.x + pb * ro.z - ro.y) / den;
  float tBest = min(tOut, tMax);
  if (t <= tMin || t >= tBest) return;
  vec2 P = ro.xz + rd.xz * t;
  if (P.x < t1.x || P.x > t1.z || P.y < t1.y || P.y > t1.w) return;
  int vStart = int(t2.x + 0.5), nv = int(t2.y + 0.5);
  bool inside = false;
  vec2 prev = roadJuncVert(vStart, nv - 1);
  for (int i = 0; i <= uLoopPoly; i++) {
    if (i >= nv) break;
    vec2 cur = roadJuncVert(vStart, i);
    if ((cur.y > P.y) != (prev.y > P.y)) {
      float xi = prev.x + (P.y - prev.y) * (cur.x - prev.x) / (cur.y - prev.y);
      if (P.x < xi) inside = !inside;
    }
    prev = cur;
  }
  if (!inside) return;
  tOut = t;
  nOut = top ? normalize(vec3(-pa, 1.0, -pb)) : normalize(vec3(pa, -1.0, pb));
  auxOut = float(pid) * 16.0 + (top ? 6.0 : 7.0);
}
#endif
#if defined(RAY_IC_ROAD_WALLS)
/* 节点侧墙公式片：2 纹素 = 外立面 A(x,y,z)+外法线 x / 外立面 B(x,y,z)+外法线 z；
   墙厚 0.5 m 朝法线反方向，顶高 = 基准 y + min(0.97, 0.15 + 0.82·drop)（drop 在外立面点取地形高） */
void roadNodeWallTest(int pid, int wid, vec3 ro, vec3 rd, float tMin, float tMax, inout float tOut, inout vec3 nOut, inout float auxOut) {
  int t0i = int(uRoadNodeTex + 0.5) + wid * 2;
  vec4 ta = roadTexAt(t0i), tb = roadTexAt(t0i + 1);
  vec3 A = ta.xyz, B = tb.xyz;
  /* 层开关：墙顶离地超过 2.0 m 视为桥上的节点侧墙（桥梁），否则归地面路网 */
  if ((max(A.y - islWalk(A.xz), B.y - islWalk(B.xz)) > 2.0 ? uRoadBridgeOn : uIslRoadOn) < 0.5) return;
  vec2 ax = B.xz - A.xz;
  float L = length(ax);
  if (L < 0.02) return;
  vec2 dir = ax / L;
  vec2 n = vec2(ta.w, tb.w);
  float nl = length(n);
  if (nl < 1e-4) n = vec2(-dir.y, dir.x); else n /= nl;
  float ky = (B.y - A.y) / L;
  vec3 rel = ro - A;
  float sO = dot(rel.xz, dir), uO = dot(rel.xz, n), yO = rel.y;
  float ds = dot(rd.xz, dir), du = dot(rd.xz, n), dy = rd.y;
  float sMin = -0.04, sMax = L + 0.04;
  float uLo = -0.5, uHi = 0.0;
  float tBest = min(tOut, tMax);
  float tw0 = tMin, tw1 = tBest;
  if (!roadWallSlab(sO, ds, sMin, sMax, tw0, tw1)) return;
  if (!roadWallSlab(uO, du, uLo - 0.002, uHi + 0.002, tw0, tw1)) return;
  float yA = yO + dy * tw0, yB = yO + dy * tw1;
  float yLoB = min(ky * sMin, ky * sMax) - 10.5;   // [v9] Raised 侧墙裙边到 −10
  float yHiB = max(ky * sMin, ky * sMax) + 1.05;
  if (min(yA, yB) > yHiB || max(yA, yB) < yLoB) return;
  /* 顶面 */
  float denT = dy - ky * ds;
  if (denT < -1e-5) {
    float tFlat = (ky * sO - yO) / denT;
    float tMaxH = (ky * sO + 0.97 - yO) / denT;
    if (max(tFlat, tMaxH) > tw0 && min(tFlat, tMaxH) < tw1) {
      float t = tFlat;
      for (int it = 0; it < 3; it++) {
        float s = sO + ds * t;
        vec2 ow = A.xz + dir * s + n * 0.05;
        float drop = A.y + ky * s - islWalk(ow);
        t = (ky * sO + roadWallHH(false, drop) - yO) / denT;
      }
      if (t > tMin && t < tBest) {
        float s = sO + ds * t, u = uO + du * t;
        if (s >= sMin && s <= sMax && u >= uLo - 0.002 && u <= uHi + 0.002) {
          vec2 ow = A.xz + dir * s + n * 0.05;
          float drop = A.y + ky * s - islWalk(ow);
          float hh = roadWallHH(false, drop);
          float yTop = ky * s + hh;
          if (hh > 0.0 && abs((yO + dy * t) - yTop) < 0.09) {
            tBest = t;
            nOut = normalize(vec3(-ky * dir.x, 1.0, -ky * dir.y));
            auxOut = float(pid) * 16.0 + 9.0;
          }
        }
      }
    }
  }
  /* 外立面（u=0）/ 内壁（u=-0.5） */
  if (abs(du) > 1e-6) {
    for (int fc = 0; fc < 2; fc++) {
      float target = fc == 0 ? 0.0 : -0.5;
      float t = (target - uO) / du;
      if (t <= tMin || t >= tBest || t > tw1 + 0.002) continue;
      float s = sO + ds * t, y = yO + dy * t;
      if (s < sMin || s > sMax) continue;
      vec2 ow = A.xz + dir * s + n * 0.05;
      float drop = A.y + ky * s - islWalk(ow);
      float hh = roadWallHH(false, drop);
      if (hh <= 0.0) continue;
      float yBase = ky * s;
      float yTop = yBase + hh;
      float yBot = fc == 0 ? yBase - (drop > 8.0 ? 1.0 : 10.0) : yBase;   // [v9] 节点墙同截面：高架桥 −1.0（桥底 −2.0 另封）/ 路堤 −10.0
      if (y > yTop + 0.02 || y < yBot - 0.02) continue;
      tBest = t;
      nOut = vec3(n.x, 0.0, n.y) * (fc == 0 ? 1.0 : -1.0);
      auxOut = float(pid) * 16.0 + (fc == 0 ? 8.0 : 10.0);
    }
  }
  tOut = tBest;
}
#endif
#if defined(RAY_IC_ROAD_TRACE)
bool roadTrace(vec3 ro, vec3 rd, float tMin, float tMax, out float tOut, out vec3 nOut, out float auxOut) {
  tOut = 1e9; nOut = vec3(0.0, 1.0, 0.0); auxOut = 0.0;
  if (uRoadMode < 0.5 || (uIslRoadOn < 0.5 && uRoadBridgeOn < 0.5)) return false;
  float H = uIslMapHalf;
  vec2 inv2 = 1.0 / islSafeDir2(rd.xz);
  vec2 ta2 = (vec2(-H) - ro.xz) * inv2, tb2 = (vec2(H) - ro.xz) * inv2;
  vec2 lo2 = min(ta2, tb2), hi2 = max(ta2, tb2);
  float t0 = max(max(lo2.x, lo2.y), max(tMin, 0.0));
  float t1 = min(min(hi2.x, hi2.y), tMax);
  /* 道路整体高度带裁剪：朝天的视线和远离道路高度的下行视线在进入粗格前就退出，不做空扫 */
  float ryLo = uRoadYLo - 0.3, ryHi = uRoadYHi + 0.3;
  if (abs(rd.y) > 1e-6) {
    float ya = (ryLo - ro.y) / rd.y, yb = (ryHi - ro.y) / rd.y;
    t0 = max(t0, min(ya, yb));
    t1 = min(t1, max(ya, yb));
  } else if (ro.y < ryLo || ro.y > ryHi) return false;
  if (t1 <= t0) return false;
  float cc = uRoadGridCell;
  int GN = int(uRoadGridN + 0.5);
  vec2 step2 = vec2(rd.x >= 0.0 ? 1.0 : -1.0, rd.z >= 0.0 ? 1.0 : -1.0);
  vec2 p0 = ro.xz + rd.xz * t0;
  ivec2 c = clamp(ivec2(floor((p0 + H) / cc)), ivec2(0), ivec2(GN - 1));
  vec2 tDelta = abs(inv2) * cc;
  vec2 tNext = vec2(
    ((-H) + (float(c.x) + (step2.x > 0.0 ? 1.0 : 0.0)) * cc - ro.x) * inv2.x,
    ((-H) + (float(c.y) + (step2.y > 0.0 ? 1.0 : 0.0)) * cc - ro.z) * inv2.y);
  tNext = max(tNext, vec2(t0));
  float tCur = t0;
  for (int gi = 0; gi < uLoopRoad; gi++) {
    if (tCur > t1 || tCur > tOut) break;
    if (c.x < 0 || c.y < 0 || c.x >= GN || c.y >= GN) break;
    float tEnd = min(min(tNext.x, tNext.y), t1);
    if (tEnd < tCur) tEnd = tCur;
    vec4 gm = texelFetch(uRoadGrid, c, 0);
    if (gm.y > 0.5) {
      float yA = ro.y + rd.y * tCur, yB = ro.y + rd.y * tEnd;
      if (!(max(yA, yB) < gm.z - 0.05 || min(yA, yB) > gm.w + 0.05)) {
        int st = int(gm.x + 0.5), cnt = int(gm.y + 0.5);
        for (int ri = 0; ri < uLoopRefs; ri++) {
          if (ri >= cnt) break;
          int ri2 = st + ri;
          int rw = int(uRoadRefW + 0.5);
          int rr = ri2 / rw, rc = ri2 - rr * rw;
          vec4 rf = texelFetch(uRoadGrid, ivec2(rc, rr + int(uRoadRefRow0 + 0.5)), 0);
          int pid = int(rf.r + 0.5);
          /* 引用纹理 gba = 图元 XZ 包围圆：射线水平投影离圆心比半径还远就不加载 16 float 的段/路口本体 */
          float hLenR = length(rd.xz);
          if (hLenR > 0.05) {
            vec2 relC = rf.gb - ro.xz;
            if (abs(relC.x * rd.z - relC.y * rd.x) > rf.a * hLenR) continue;
          }
          int ns2 = int(uRoadNSegs + 0.5), nj2 = int(uRoadNSegs + uRoadNJuncs + 0.5);
          if (pid < ns2) {
            RoadSeg S = roadLoad(pid);
            /* 层开关：flags bit3=1 是高架/桥梁段（归「桥梁」，连它的侧墙/护栏一起），bit3=0 是贴地路段/地面铁路（归「路网」） */
            if (((int(S.flags + 0.5) & 8) != 0 ? uRoadBridgeOn : uIslRoadOn) < 0.5) continue;
#if defined(ROAD_SOLID_ONLY) && !defined(ROAD_WALL_ONLY)
            roadSegSolidTest(S, pid, ro, rd, tMin, min(tOut, t1), tOut, nOut, auxOut);
#elif defined(ROAD_WALL_ONLY) && !defined(ROAD_SOLID_ONLY)
            roadWallsTest(S, pid, ro, rd, tMin, min(tOut, t1), tOut, nOut, auxOut);
#else
            roadSegTest(S, pid, ro, rd, tMin, min(tOut, t1), tOut, nOut, auxOut);
#endif
          }
#if defined(ROAD_SOLID_ONLY) && !defined(ROAD_WALL_ONLY)
          else if (pid < nj2) {
            roadJuncTest(pid, ro, rd, tMin, min(tOut, t1), tOut, nOut, auxOut);
          }
#elif defined(ROAD_WALL_ONLY) && !defined(ROAD_SOLID_ONLY)
          else if (pid >= nj2) {
            roadNodeWallTest(pid, pid - nj2, ro, rd, tMin, min(tOut, t1), tOut, nOut, auxOut);
          }
#else
          else if (pid < nj2) {
            roadJuncTest(pid, ro, rd, tMin, min(tOut, t1), tOut, nOut, auxOut);
          } else {
            roadNodeWallTest(pid, pid - nj2, ro, rd, tMin, min(tOut, t1), tOut, nOut, auxOut);
          }
#endif
        }
      }
    }
    if (tCur >= t1 - 1e-5) break;
    float tStep = min(tNext.x, tNext.y);
    if (tNext.x <= tNext.y) { c.x += int(step2.x); tNext.x += tDelta.x; }
    else { c.y += int(step2.y); tNext.y += tDelta.y; }
    tCur = max(tCur, min(tStep, t1));
  }
  return tOut < 1e8;
}
#endif
#if defined(RAY_IC_OLD_ELEV)
void islElevSpanTest(vec3 ro, vec3 rd, int sid, float tMin, float tMax, inout float tOut, inout vec3 nOut, inout float matOut) {
  int row = sid / 256, li = sid - row * 256;
  ivec2 base = ivec2(li * 4, row);
  vec4 s0 = texelFetch(uIslElevSpan, base, 0);
  vec4 s1 = texelFetch(uIslElevSpan, base + ivec2(1, 0), 0);
  vec4 s2 = texelFetch(uIslElevSpan, base + ivec2(2, 0), 0);
  vec4 s3 = texelFetch(uIslElevSpan, base + ivec2(3, 0), 0);
  vec3 A = s0.xyz, B = vec3(s0.w, s1.x, s1.y);
  vec2 nA = s1.zw, nB = s2.xy;
  float width = s2.z, flags = s2.w;
  float barA = s3.x, barB = s3.y, thA = s3.z, thB = s3.w;
  vec2 ax = B.xz - A.xz;
  float L = length(ax);
  if (L < 1e-3) return;
  vec2 dir = ax / L;
  vec2 perp = vec2(-dir.y, dir.x);
  float ky = (B.y - A.y) / L, kb = (barB - barA) / L, kth = (thB - thA) / L;
  vec2 rel = ro.xz - A.xz;
  float sO = dot(rel, dir), uO = dot(rel, perp);
  float ds = dot(rd.xz, dir), du = dot(rd.xz, perp), rdy = rd.y;
  vec2 nAd = vec2(dot(nA, dir), dot(nA, perp));
  vec2 nBd = vec2(dot(nB, dir), dot(nB, perp));
  float aw = max(4.0, width) * 0.5, outer = width * 0.5 + 1.5, slab = width * 0.5 + 2.0;
  float pad = slab + 0.05;
  float t0 = max(tMin, 0.0), t1 = min(tMax, tOut);
  {
    if (abs(ds) < 1e-8) { if (sO < -pad || sO > L + pad) return; }
    else { float ia = (-pad - sO) / ds, ib = (L + pad - sO) / ds; t0 = max(t0, min(ia, ib)); t1 = min(t1, max(ia, ib)); }
    if (abs(du) < 1e-8) { if (uO < -pad || uO > pad) return; }
    else { float ia = (-pad - uO) / du, ib = (pad - uO) / du; t0 = max(t0, min(ia, ib)); t1 = min(t1, max(ia, ib)); }
    float yLo = min(A.y - thA, B.y - thB) - 0.03, yHi = max(A.y, B.y) + max(barA, barB) + 0.03;
    if (abs(rdy) < 1e-8) { if (ro.y < yLo || ro.y > yHi) return; }
    else { float ia = (yLo - ro.y) / rdy, ib = (yHi - ro.y) / rdy; t0 = max(t0, min(ia, ib)); t1 = min(t1, max(ia, ib)); }
  }
  if (t1 <= t0 || t0 >= tOut) return;
  float tb0 = t0;
  float t, den, ss, uu;
  /* 桥面（mat 0） */
  den = rdy - ky * ds;
  if (abs(den) > 1e-8) {
    t = (A.y + ky * sO - ro.y) / den;
    if (t >= tb0 && t <= t1 && t < tOut) {
      ss = sO + ds * t; uu = uO + du * t;
      if (islSpanQuadIn(aw, nAd, nBd, L, vec2(ss, uu))) {
        tOut = t; matOut = 0.0; nOut = normalize(vec3(-ky * dir.x, 1.0, -ky * dir.y));
      }
    }
  }
  bool hasBar = mod(flags, 4.0) > 1.5;
  bool hasSlab = flags > 3.5;
  bool hasMed = mod(flags, 2.0) > 0.5;
  /* 护栏：顶带 + 两侧内壁（mat 1）；第一档远景：桥面段起点已在 uFarDist 之外，护栏（顶带/内壁）整段不测，只留桥面与桥体箱 */
  if (hasBar && !(uFarOn > 0.5 && t0 > uFarDist)) {
    float kt = ky + kb;
    den = rdy - kt * ds;
    if (abs(den) > 1e-8) {
      t = (A.y + barA + kt * sO - ro.y) / den;
      if (t >= tb0 && t <= t1 && t < tOut && !(uFarOn > 0.5 && t > uFarDist)) {
        ss = sO + ds * t; uu = uO + du * t;
        if (islSpanQuadIn(outer, nAd, nBd, L, vec2(ss, uu)) && !islSpanQuadIn(aw, nAd, nBd, L, vec2(ss, uu))) {
          tOut = t; matOut = 1.0; nOut = normalize(vec3(-kt * dir.x, 1.0, -kt * dir.y));
        }
      }
    }
    if (abs(du) > 1e-8) {
      vec3 nw = vec3(perp.x, 0.0, perp.y);
      for (int side = 0; side < uLoop2; side++) {
        float uh = side == 0 ? aw : -aw;
        t = (uh - uO) / du;
        if (t >= tb0 && t <= t1 && t < tOut && !(uFarOn > 0.5 && t > uFarDist)) {
          ss = sO + ds * t; float yy = ro.y + rdy * t;
          float base = A.y + ky * ss, top = A.y + barA + kt * ss;
          if (yy >= base - 1e-3 && yy <= top + 1e-3 && islSpanEndOk(ss, uh, nAd, nBd, L)) {
            tOut = t; matOut = 1.0; nOut = nw;
          }
        }
      }
    }
  }
  /* 桥体外壁 + 板底（mat 2 / 5） */
  if (hasSlab) {
    if (abs(du) > 1e-8) {
      vec3 nw = vec3(perp.x, 0.0, perp.y);
      for (int side = 0; side < uLoop2; side++) {
        float uh = side == 0 ? outer : -outer;
        t = (uh - uO) / du;
        if (t >= tb0 && t <= t1 && t < tOut) {
          ss = sO + ds * t; float yy = ro.y + rdy * t;
          float bot = A.y - thA + (ky - kth) * ss, top = A.y + barA + (ky + kb) * ss;
          if (yy >= bot - 1e-3 && yy <= top + 1e-3 && islSpanEndOk(ss, uh, nAd, nBd, L)) {
            tOut = t; matOut = 2.0; nOut = nw;
          }
        }
      }
    }
    float kt2 = ky - kth;
    den = rdy - kt2 * ds;
    if (abs(den) > 1e-8) {
      t = (A.y - thA + kt2 * sO - ro.y) / den;
      if (t >= tb0 && t <= t1 && t < tOut) {
        ss = sO + ds * t; uu = uO + du * t;
        if (islSpanQuadIn(slab, nAd, nBd, L, vec2(ss, uu))) {
          tOut = t; matOut = 5.0; nOut = normalize(vec3(-kt2 * dir.x, 1.0, -kt2 * dir.y));
        }
      }
    }
  }
  /* 高速中央分隔带（mat 4）；第一档远景不测 */
  if (hasMed && !(uFarOn > 0.5 && t0 > uFarDist)) {
    den = rdy - ky * ds;
    if (abs(den) > 1e-8) {
      t = (A.y + 0.7176 + ky * sO - ro.y) / den;
      if (t >= tb0 && t <= t1 && t < tOut && !(uFarOn > 0.5 && t > uFarDist)) {
        ss = sO + ds * t; uu = uO + du * t;
        if (islSpanQuadIn(0.55, nAd, nBd, L, vec2(ss, uu))) {
          tOut = t; matOut = 4.0; nOut = normalize(vec3(-ky * dir.x, 1.0, -ky * dir.y));
        }
      }
    }
  }
}
void islElevPillarTest(vec3 ro, vec3 rd, int pid, float tMin, float tMax, inout float tOut, inout vec3 nOut, inout float matOut) {
  int row = pid / 512, li = pid - row * 512;
  ivec2 base = ivec2(li * 2, row) + ivec2(uIslElevPillarOff);
  vec4 p0 = texelFetch(uIslAux, base, 0);
  vec4 p1 = texelFetch(uIslAux, base + ivec2(1, 0), 0);
  vec2 e1 = p0.zw, e2 = vec2(-e1.y, e1.x);
  float hw = p1.z;
  vec2 r2 = ro.xz - p0.xy;
  float t0 = max(tMin, 0.0), t1 = min(tMax, tOut);
  float axIn = -1.0, axOut = 0.0;
  islSlab1(dot(r2, e1), dot(rd.xz, e1), -hw, hw, t0, t1, axIn, axOut, 0.0);
  islSlab1(dot(r2, e2), dot(rd.xz, e2), -hw, hw, t0, t1, axIn, axOut, 1.0);
  islSlab1(ro.y, rd.y, p1.x, p1.y, t0, t1, axIn, axOut, 2.0);
  if (t1 <= t0) return;
  float axHit;
  if (axIn < 0.0) { if (t1 >= tOut) return; tOut = t1; axHit = axOut; }
  else { if (t0 >= tOut) return; tOut = t0; axHit = axIn; }
  matOut = 3.0;
  nOut = axHit < 0.5 ? vec3(e1.x, 0.0, e1.y) : (axHit < 1.5 ? vec3(e2.x, 0.0, e2.y) : vec3(0.0, 1.0, 0.0));
}
/* 引用级快筛：定向矩形 + 高度带（与 islElevSpanTest / islElevPillarTest 开头的 slab 判定同一套几何，略保守）。
   rv = ref 第 1 纹素 (id,cx,cz,rad)，r1 = 第 2 纹素（span: 半轴 hx,hz, 半宽 pad, 高度带；pillar: 轴 tx,tz, 半宽 hw, 高度带）。
   高度带打包 yq = qlo + qhi*2048，单位 1/32 m，偏置 +8 m。过了才取图元本体 4/2 纹素。 */
bool islElevRefSlab(vec3 ro, vec3 rd, vec4 rv, vec4 r1, bool isSpan, float t0, float t1) {
  if (t1 <= t0) return false;
  float yp = r1.w;
  float yl = mod(yp, 2048.0) * 0.03125 - 8.0;
  float yh = floor(yp / 2048.0) * 0.03125 - 8.0;
  if (abs(rd.y) < 1e-8) { if (ro.y < yl || ro.y > yh) return false; }
  else {
    float ia = (yl - ro.y) / rd.y, ib = (yh - ro.y) / rd.y;
    t0 = max(t0, min(ia, ib)); t1 = min(t1, max(ia, ib));
    if (t1 <= t0) return false;
  }
  vec2 r2 = ro.xz - rv.yz, dd = rd.xz;
  if (isSpan) {
    vec2 h2 = r1.xy, hp = vec2(-h2.y, h2.x);
    float hh = dot(h2, h2), hl = sqrt(hh) + 1e-4;
    float lim = hh + (r1.z + 0.05) * hl, lim2 = (r1.z + 0.05) * hl;
    float os = dot(r2, h2), ds = dot(dd, h2);
    if (abs(ds) < 1e-8) { if (abs(os) > lim) return false; }
    else { float ia = (-lim - os) / ds, ib = (lim - os) / ds; t0 = max(t0, min(ia, ib)); t1 = min(t1, max(ia, ib)); if (t1 <= t0) return false; }
    float ou = dot(r2, hp), du = dot(dd, hp);
    if (abs(du) < 1e-8) { if (abs(ou) > lim2) return false; }
    else { float ia = (-lim2 - ou) / du, ib = (lim2 - ou) / du; t0 = max(t0, min(ia, ib)); t1 = min(t1, max(ia, ib)); if (t1 <= t0) return false; }
    return true;
  }
  vec2 e1 = r1.xy, e2 = vec2(-e1.y, e1.x);
  float hw = r1.z + 0.02;
  float o1 = dot(r2, e1), d1 = dot(dd, e1);
  if (abs(d1) < 1e-8) { if (abs(o1) > hw) return false; }
  else { float ia = (-hw - o1) / d1, ib = (hw - o1) / d1; t0 = max(t0, min(ia, ib)); t1 = min(t1, max(ia, ib)); if (t1 <= t0) return false; }
  float o2 = dot(r2, e2), d2 = dot(dd, e2);
  if (abs(d2) < 1e-8) { if (abs(o2) > hw) return false; }
  else { float ia = (-hw - o2) / d2, ib = (hw - o2) / d2; t0 = max(t0, min(ia, ib)); t1 = min(t1, max(ia, ib)); if (t1 <= t0) return false; }
  return true;
}
void islTraceElevFine(vec3 ro, vec3 rd, float tSegA, float tSegB, float tMin, float tMax, inout float tOut, inout vec3 nOut, inout float matOut) {
  if (tSegB <= tSegA + 1e-5) return;
  float H = uIslMapHalf;
  float cell = uIslElevCell;
  int N = int(uIslElevN + 0.5);
  int refW = int(uIslElevRefW + 0.5);
  int nSpan = int(uIslElevNSpan + 0.5);
  vec2 cmin = vec2(-H);
  vec2 inv2 = 1.0 / islSafeDir2(rd.xz);
  vec2 step2 = vec2(rd.x >= 0.0 ? 1.0 : -1.0, rd.z >= 0.0 ? 1.0 : -1.0);
  float tCur = tSegA;
  float tEndSeg = min(tSegB, min(tMax, tOut));
  vec2 p0 = ro.xz + rd.xz * (tCur + 1e-4);
  ivec2 c = clamp(ivec2(floor((p0 - cmin) / cell)), ivec2(0), ivec2(N - 1));
  vec2 tDelta = abs(inv2) * cell;
  vec2 tNext = vec2(
    (cmin.x + (float(c.x) + (step2.x > 0.0 ? 1.0 : 0.0)) * cell - ro.x) * inv2.x,
    (cmin.y + (float(c.y) + (step2.y > 0.0 ? 1.0 : 0.0)) * cell - ro.z) * inv2.y);
  tNext = max(tNext, vec2(tCur));
  float rdXZ2 = max(dot(rd.xz, rd.xz), 1e-8);
  for (int si = 0; si < uLoop32; si++) {
    if (tCur > tEndSeg || tCur > tOut) break;
    if (c.x < 0 || c.y < 0 || c.x >= N || c.y >= N) break;
    float tEnd = min(min(tNext.x, tNext.y), tEndSeg);
    if (tEnd < tCur) tEnd = tCur;
    vec4 meta = texelFetch(uIslElevMeta, c, 0);
    int cnt = int(meta.y + 0.5);
    if (cnt > 0) {
      float yA = ro.y + rd.y * tCur, yB = ro.y + rd.y * tEnd;
      if (!(max(yA, yB) < meta.z - 0.05 || min(yA, yB) > meta.w + 0.05)) {
        int st = int(meta.x + 0.5);
        float tq0 = max(tCur, max(tMin, 0.0));
        for (int k = 0; k < cnt; k++) {
          int rid = st + k;
          ivec2 r0 = ivec2((rid * 2) & 511, (rid * 2) >> 9);
          vec4 rv = texelFetch(uIslElevRef, r0, 0);
          vec2 oc = rv.yz - ro.xz;
          float pr = dot(oc, rd.xz);
          float d2 = dot(oc, oc) - pr * pr / rdXZ2;
          if (d2 > rv.w * rv.w) continue;
          int id = int(rv.x + 0.5);
          bool isSpan = id < nSpan;
          if (!isSpan && (uFarOn > 0.5 && tCur > uFarDist)) continue;
          vec4 r1 = texelFetch(uIslElevRef, r0 + ivec2(1, 0), 0);
          if (!islElevRefSlab(ro, rd, rv, r1, isSpan, tq0, min(tEnd, min(tMax, tOut)))) continue;
          if (isSpan) islElevSpanTest(ro, rd, id, tMin, tMax, tOut, nOut, matOut);
          else islElevPillarTest(ro, rd, id - nSpan, tMin, tMax, tOut, nOut, matOut);
        }
      }
    }
    if (tCur >= tEndSeg - 1e-5) break;
    float tStep = min(tNext.x, tNext.y);
    if (tNext.x <= tNext.y) { c.x += int(step2.x); tNext.x += tDelta.x; }
    else { c.y += int(step2.y); tNext.y += tDelta.y; }
    tCur = max(tCur, min(tStep, tEndSeg));
  }
}
void islTraceElevCoarse(vec3 ro, vec3 rd, float tSegA, float tSegB, float tMin, float tMax, inout float tOut, inout vec3 nOut, inout float matOut) {
  if (tSegB <= tSegA + 1e-5) return;
  float H = uIslMapHalf;
  float cc = uIslElevCoarseCell;
  int CN = int(uIslElevCoarseN + 0.5);
  vec2 cmin = vec2(-H);
  vec2 inv2 = 1.0 / islSafeDir2(rd.xz);
  vec2 step2 = vec2(rd.x >= 0.0 ? 1.0 : -1.0, rd.z >= 0.0 ? 1.0 : -1.0);
  float tCur = tSegA;
  float tEndSeg = min(tSegB, min(tMax, tOut));
  vec2 p0 = ro.xz + rd.xz * (tCur + 1e-4);
  ivec2 c = clamp(ivec2(floor((p0 - cmin) / cc)), ivec2(0), ivec2(CN - 1));
  vec2 tDelta = abs(inv2) * cc;
  vec2 tNext = vec2(
    (cmin.x + (float(c.x) + (step2.x > 0.0 ? 1.0 : 0.0)) * cc - ro.x) * inv2.x,
    (cmin.y + (float(c.y) + (step2.y > 0.0 ? 1.0 : 0.0)) * cc - ro.z) * inv2.y);
  tNext = max(tNext, vec2(tCur));
  for (int si = 0; si < uLoop16; si++) {
    if (tCur > tEndSeg || tCur > tOut) break;
    if (c.x < 0 || c.y < 0 || c.x >= CN || c.y >= CN) break;
    float tEnd = min(min(tNext.x, tNext.y), tEndSeg);
    if (tEnd < tCur) tEnd = tCur;
    vec4 gm = texelFetch(uIslAux, c + ivec2(uIslElevCoarseOff), 0);
    if (gm.r > 0.5) {
      float yA = ro.y + rd.y * tCur, yB = ro.y + rd.y * tEnd;
      if (!(max(yA, yB) < gm.g - 0.08 || min(yA, yB) > gm.b + 0.08)) {
        islTraceElevFine(ro, rd, tCur, tEnd, tMin, tMax, tOut, nOut, matOut);
      }
    }
    if (tCur >= tEndSeg - 1e-5) break;
    float tStep = min(tNext.x, tNext.y);
    if (tNext.x <= tNext.y) { c.x += int(step2.x); tNext.x += tDelta.x; }
    else { c.y += int(step2.y); tNext.y += tDelta.y; }
    tCur = max(tCur, min(tStep, tEndSeg));
  }
}
#endif
#if defined(RAY_IC_ROAD_TRACE)
/* 路网求交：ROAD_PACK（skylines 路网包）只走 roadTrace；旧海岛高架分支（uRoadMode<0.5）只留给无路网包的旧地图 */
bool islTraceElev(vec3 ro, vec3 rd, float tMin, float tMax, out float tOut, out vec3 nOut, out float matOut) {
#ifdef ROAD_PACK
  return roadTrace(ro, rd, tMin, tMax, tOut, nOut, matOut);
#else
  if (uRoadMode > 0.5) return roadTrace(ro, rd, tMin, tMax, tOut, nOut, matOut);
  tOut = 1e9; nOut = vec3(0.0, 1.0, 0.0); matOut = 0.0;
  float yLo = uIslElevYLo, yHi = uIslElevYHi;
  float tA, tB;
  if (abs(rd.y) < 1e-6) {
    if (ro.y < yLo || ro.y > yHi) return false;
    tA = tMin; tB = tMax;
  } else {
    float ta = (yLo - ro.y) / rd.y, tb = (yHi - ro.y) / rd.y;
    tA = max(min(ta, tb), tMin); tB = min(max(ta, tb), tMax);
  }
  if (tB <= tA) return false;
  float H = uIslMapHalf;
  vec2 cmin = vec2(-H);
  vec2 inv2 = 1.0 / islSafeDir2(rd.xz);
  vec2 ta2 = (cmin - ro.xz) * inv2, tb2 = (-cmin - ro.xz) * inv2;
  vec2 lo2 = min(ta2, tb2), hi2 = max(ta2, tb2);
  float t0 = max(max(lo2.x, lo2.y), tA), t1 = min(min(hi2.x, hi2.y), tB);
  t0 = max(t0, 0.0);
  if (t1 <= t0) return false;
  float cc = uIslElevTopCell;
  int CN = int(uIslElevTopN + 0.5);
  vec2 step2 = vec2(rd.x >= 0.0 ? 1.0 : -1.0, rd.z >= 0.0 ? 1.0 : -1.0);
  vec2 p0 = ro.xz + rd.xz * t0;
  ivec2 c = clamp(ivec2(floor((p0 - cmin) / cc)), ivec2(0), ivec2(CN - 1));
  vec2 tDelta = abs(inv2) * cc;
  vec2 tNext = vec2(
    (cmin.x + (float(c.x) + (step2.x > 0.0 ? 1.0 : 0.0)) * cc - ro.x) * inv2.x,
    (cmin.y + (float(c.y) + (step2.y > 0.0 ? 1.0 : 0.0)) * cc - ro.z) * inv2.y);
  tNext = max(tNext, vec2(t0));
  float tCur = t0;
  for (int si = 0; si < uLoop64; si++) {
    if (tCur > t1 || tCur > tOut) break;
    if (c.x < 0 || c.y < 0 || c.x >= CN || c.y >= CN) break;
    float tEnd = min(min(tNext.x, tNext.y), t1);
    if (tEnd < tCur) tEnd = tCur;
    vec4 gm = texelFetch(uIslAux, c + ivec2(uIslElevTopOff), 0);
    if (gm.r > 0.5) {
      float yA = ro.y + rd.y * tCur, yB = ro.y + rd.y * tEnd;
      if (!(max(yA, yB) < gm.g - 0.08 || min(yA, yB) > gm.b + 0.08)) {
        islTraceElevCoarse(ro, rd, tCur, tEnd, tMin, tMax, tOut, nOut, matOut);
      }
    }
    if (tCur >= t1 - 1e-5) break;
    float tStep = min(tNext.x, tNext.y);
    if (tNext.x <= tNext.y) { c.x += int(step2.x); tNext.x += tDelta.x; }
    else { c.y += int(step2.y); tNext.y += tDelta.y; }
    tCur = max(tCur, min(tStep, t1));
  }
  return tOut < 1e8;
#endif
}
#endif
#if defined(RAY_IC_ALL)
/* 海岛地面总入口：返 surf 4 地形 / 5 水面 / 6 高架，aux = 高架材质号；0 = 没打到 */
bool islTraceAll(vec3 ro, vec3 rd, float tMin, float tMax, out float tOut, out float surf, out vec3 nOut, out float aux) {
  tOut = 1e9; surf = 0.0; nOut = vec3(0.0, 1.0, 0.0); aux = 0.0;
  float tG; float kG; vec3 nG;
  if ((uIslGroundOn > 0.5 || uIslWaterOn > 0.5) && islTraceGround(ro, rd, tMin, tMax, tG, kG, nG)) {
    tOut = tG; surf = kG; nOut = nG;
  }
  if (uIslElevOn > 0.5 || (uRoadMode > 0.5 && (uIslRoadOn > 0.5 || uRoadBridgeOn > 0.5))) {
    float tE; vec3 nE; float mE;
    float tLim = min(tMax, tOut);
    bool sinkOK = false;
    if (tOut < 1e8 && surf < 4.5 && surf > 3.5 && rd.y < -1e-5 && uRoadSink > 0.0) {
      tLim = min(tMax, tOut + uRoadSink / max(-rd.y, 1e-4));
      sinkOK = true;
    }
    if (islTraceElev(ro, rd, tMin, tLim, tE, nE, mE) && tE < 1e8) {
      /* [v8] 容差只给面（面号 <8）：侧墙/护栏裙边不许越过更近的地形（防平地里穿出假墙） */
      float mFaceA = mE - 16.0 * floor(mE / 16.0 + 1e-3);
      if (tE < tOut || (sinkOK && tE <= tLim && mFaceA < 7.5)) {
        tOut = tE; surf = 6.0; nOut = nE; aux = mE;
      }
    }
  }
  return surf > 0.5;
}
#endif
#endif
/* 以下到 secondaryColor 结束全是「着色遍」才用得到的函数：几何遍 / 阴影遍把它们整段裁掉，
   不让显卡编译器解析/翻译用不到的代码，缩短这两份程序的编译时间。 */
#if !defined(SPLIT_GEO) && !defined(SPLIT_SHADOW) && !defined(FP_ISLAND) && !defined(FP_ISL_GROUND) && !defined(FP_ISL_ELEV) && !defined(FP_ISL_CITY) && !defined(FP_SKIN_SHOP) && !defined(FP_SKIN_STREET) && !defined(FP_SKIN_PLAIN) && !defined(FP_SKIN_ALL) && !defined(FP_RGEO_ISLG) && !defined(FP_RGEO_ISLE) && !defined(FP_RGEO_CITY) && !defined(FP_RGEO_CAPS) && !defined(FP_PRESENT)
vec3 islTerrainAlbedo(vec2 w, float rawH, vec3 N) {
  float n1 = islVnoise(w * 0.045), n2 = islVnoise(w * 0.23);
  if (uIslVarTerr > 0.5) {
    float wy = uIslWaterPlane;
    if (rawH < wy + 0.25) return vec3(0.18, 0.18, 0.145) * (0.78 + 0.25 * n2);
    if (rawH < wy + 2.0) return vec3(0.50, 0.455, 0.34) * (0.84 + 0.2 * n2);
    float nBig = islVnoise(w * 0.0045);
    float slopeRock = smoothstep(0.84, 0.58, N.y) * 0.85;
    vec3 grass = vec3(0.145, 0.235, 0.10) * (0.75 + 0.35 * n1) * (0.9 + 0.16 * n2);
    vec3 rock = vec3(0.30, 0.275, 0.24) * (0.8 + 0.3 * n2);
    vec3 col = mix(grass, rock, slopeRock);
    float altRock = smoothstep(14.0, 42.0, rawH + (nBig - 0.5) * 16.0);
    col = mix(col, rock * 0.92, altRock * 0.8);
    float snow = smoothstep(85.0, 135.0, rawH + (nBig - 0.5) * 28.0);
    col = mix(col, vec3(0.80, 0.82, 0.84), snow * smoothstep(0.55, 0.80, N.y));
    vec4 z1 = islZoneAt(w);
    float park = z1.r, dens = z1.g, ind = z1.b;
    vec3 plaza = vec3(0.245, 0.242, 0.23) * (0.86 + 0.2 * n2);
    vec3 grassP = vec3(0.115, 0.185, 0.075) * (0.75 + 0.4 * n1) * (0.9 + 0.15 * n2);
    col = mix(col, plaza, smoothstep(0.18, 0.78, dens) * 0.9);
    col = mix(col, plaza * 1.02, ind * 0.55);
    col = mix(col, grassP * 1.05, park);
    return col;
  }
  if (rawH < 0.35) return vec3(0.25, 0.225, 0.17) * (0.78 + 0.26 * n2);
  if (rawH < 1.55) return vec3(0.46, 0.415, 0.315) * (0.84 + 0.22 * n2);
  if (rawH < 3.95) {
    float rockK = smoothstep(0.78, 0.48, N.y) * 0.8;
    vec3 grass = vec3(0.135, 0.225, 0.095) * (0.75 + 0.35 * n1) * (0.9 + 0.18 * n2);
    vec3 rock = vec3(0.265, 0.245, 0.215) * (0.8 + 0.3 * n2);
    return mix(grass, rock, rockK);
  }
  vec4 z1 = islZoneAt(w);
  float park = z1.r, dens = z1.g, ind = z1.b;
  vec3 grass = vec3(0.115, 0.185, 0.075) * (0.75 + 0.4 * n1) * (0.9 + 0.15 * n2);
  vec3 plaza = vec3(0.245, 0.242, 0.23) * (0.86 + 0.2 * n2);
  vec3 lawn = mix(grass, vec3(0.185, 0.17, 0.125) * (0.8 + 0.25 * n1), 0.24);
  vec3 col = mix(lawn, plaza, smoothstep(0.55, 0.95, dens));
  col = mix(col, plaza * 1.02, ind * (0.5 + 0.5 * smoothstep(0.2, 0.7, dens)));
  col = mix(col, grass * 1.05, park);
  return col;
}
vec3 islGroundSurf(vec2 w, float foot, float rawH, vec3 N) {
  vec3 base = islTerrainAlbedo(w, rawH, N);
  if (uIslVarTerr > 0.5) return base;
  if (rawH < 4.05 || abs(w.x) > uIslMapHalf - 2.0 || abs(w.y) > uIslMapHalf - 2.0) return base;
  /* 第一档远景：一个像素盖住的地面比整条路还宽（foot > 9 m）→ 直接回地形底子，下面逐路段循环全跳 */
  if (uFarOn > 0.5 && foot > 9.0) return base;
  ivec2 gc = ivec2(clamp(floor((w + uIslMapHalf) / uIslGroundCell), vec2(0.0), vec2(uIslGroundN - 1.0)));
  vec4 meta = texelFetch(uIslGroundGrid, gc, 0);
  int st = int(meta.x + 0.5), cnt = int(meta.y + 0.5);
  if (cnt <= 0) return base;
  int refW = int(uIslGroundRefW + 0.5);
  int refRow0 = int(uIslGroundRefRow + 0.5);
  float aa = max(foot * 0.35, 0.022);
  bool farFlat = uFarOn > 0.5 && foot > 1.3;     // 车道线/路缘/砖缝已小于一个像素：只留三种面的平涂均值
  float bestPrio = -1.0, bestOff = 1e9;
  vec3 bestCol = base;
  for (int k = 0; k < cnt; k++) {
    int rid = st + k;
    int id = int(texelFetch(uIslGroundGrid, ivec2(rid & 511, (rid >> 9) + refRow0), 0).x + 0.5);
    int row = id / 512, pair = id - row * 512;
    ivec2 tp = ivec2(pair * 2, row);
    ivec2 segBase = tp + ivec2(uIslGroundSegOff);
    vec4 a = texelFetch(uIslAux, segBase, 0);
    vec4 b = texelFetch(uIslAux, segBase + ivec2(1, 0), 0);
    vec2 ab = a.zw - a.xy;
    float l2 = max(dot(ab, ab), 1e-4);
    float tt = clamp(dot(w - a.xy, ab) / l2, 0.0, 1.0);
    vec2 q = a.xy + ab * tt;
    float dl = length(w - q);
    float hw = b.x, lanes = b.y, kind = b.z, prio = b.w;
    if (dl > hw + 5.6) continue;
    if (prio < bestPrio - 0.01) continue;
    if (abs(prio - bestPrio) <= 0.01 && dl >= bestOff) continue;
    bestPrio = prio; bestOff = dl;
    float sl = sqrt(l2);
    vec2 dir = ab / sl, nrm = vec2(-dir.y, dir.x);
    float off = dot(w - a.xy, nrm), ao = abs(off), along = tt * sl;
    if (farFlat) {
      vec3 fc;
      if (kind > 1.5) fc = vec3(0.262, 0.207, 0.160);
      else if (ao <= hw + 0.35) fc = vec3(0.077, 0.081, 0.087);
      else fc = vec3(0.312, 0.300, 0.282);
      bestCol = fc;
      continue;
    }
    float n = islVnoise(w * 0.25);
    vec3 c;
    if (kind > 1.5) {
      vec3 brick = vec3(0.285, 0.225, 0.175) * (0.82 + 0.25 * n);
      vec2 bq = abs(fract(w / 1.2) - 0.5);
      brick *= 1.0 - 0.14 * smoothstep(0.44, 0.5, max(bq.x, bq.y));
      c = brick;
    } else if (ao <= hw + 0.01) {
      c = vec3(0.062, 0.067, 0.075) * (0.88 + 0.18 * n);
      float lineC = smoothstep(0.08 - aa, 0.08 + aa, ao) * (1.0 - smoothstep(0.20 - aa, 0.20 + aa, ao));
      c = mix(c, vec3(0.62, 0.50, 0.12), lineC * 0.82);
      float edgeD = abs(ao - (lanes * 7.0 + 1.5));
      float lineE = 1.0 - smoothstep(0.10 - aa, 0.10 + aa, edgeD);
      c = mix(c, vec3(0.60, 0.60, 0.56), lineE * 0.68);
      float dash = step(0.46, fract(along / 9.0));
      for (int lk = 1; lk < uLoop4; lk++) {
        if (float(lk) >= lanes) break;
        float d = abs(ao - float(lk) * 7.0);
        float lw = 1.0 - smoothstep(0.09 - aa, 0.09 + aa, d);
        c = mix(c, vec3(0.58, 0.58, 0.55), lw * dash * 0.62);
      }
    } else {
      vec2 tq = abs(fract(w / 2.4) - 0.5);
      vec3 side = vec3(0.31, 0.30, 0.28) * (0.88 + 0.16 * n);
      side *= 1.0 - 0.12 * smoothstep(0.43, 0.5, max(tq.x, tq.y));
      vec3 curb = vec3(0.40, 0.39, 0.37) * (0.9 + 0.1 * n);
      float kerb = 1.0 - smoothstep(hw + 0.35 - aa, hw + 0.35 + aa, ao);
      c = mix(side, curb, kerb);
    }
    bestCol = c;
  }
  return bestCol;
}
/* 真实标线：游戏原生标线网格（skyline-marks.bin.gz）打包成 8 m 粗格引用 + 三角表；对命中点 xz 在该格内逐三角做重心符号判定，
   命中返回 1。y 用与命中面高度差过滤（贴地标线烘到地形上 10 cm、高架标线随桥面）。0 三角面 / 0 绘制调用。 */
float markMask(vec2 xz, float y) {
  if (uMarksOn < 0.5) return 0.0;
  vec2 q = xz + uMarksHalf;
  int G = int(uMarksGN + 0.5);
  ivec2 c = ivec2(floor(q / uMarksCell));
  if (c.x < 0 || c.y < 0 || c.x >= G || c.y >= G) return 0.0;
  int cell = c.y * G + c.x;
  int gt = int(uMarksGridBase + 0.5) + (cell >> 1);
  vec4 g4 = texelFetch(uMarksData, ivec2(gt & 2047, gt >> 11), 0);
  vec2 gm = ((cell & 1) == 0) ? g4.rg : g4.ba;
  int cnt = int(gm.y + 0.5);
  if (cnt == 0) return 0.0;
  int st = int(gm.x + 0.5);
  for (int i = 0; i < uLoopMarks; i++) {
    if (i >= cnt) break;
    int ri = st + i;
    float ti = texelFetch(uMarksRef, ivec2(ri & 2047, ri >> 11), 0).r;
    int tb = int(ti + 0.5) << 1;
    ivec2 tcol = ivec2(tb & 2047, tb >> 11);
    vec4 tA = texelFetch(uMarksData, tcol, 0);
    vec4 tB = texelFetch(uMarksData, tcol + ivec2(1, 0), 0);
    if (abs(tB.z - y) > uMarksYTol) continue;
    vec2 a = tA.xy, b = tA.zw, d = tB.xy;
    float e0 = (b.x - a.x) * (xz.y - a.y) - (b.y - a.y) * (xz.x - a.x);
    float e1 = (d.x - b.x) * (xz.y - b.y) - (d.y - b.y) * (xz.x - b.x);
    float e2 = (a.x - d.x) * (xz.y - d.y) - (a.y - d.y) * (xz.x - d.x);
    if ((e0 >= 0.0 && e1 >= 0.0 && e2 >= 0.0) || (e0 <= 0.0 && e1 <= 0.0 && e2 <= 0.0)) return 1.0;
  }
  return 0.0;
}
/* 统一路网段着色：普通/高速沥青 + 真实标线（查表）、转角人行道、铁路道砟/轨枕/钢轨、地铁混凝土桥面、
   桥底/端头/护栏侧墙（公式绘制；桥墩/桥跨仍走 3D 叠加层）；aux = segId*16 + face */
vec3 roadAlbedo(float aux, vec3 P, vec3 N, float foot) {
  int enc = int(aux + 0.5);
  int pid = enc / 16, face = enc - pid * 16;
  float n = islVnoise(P.xz * 0.55) * 0.10 + islVnoise(P.xz * 0.11) * 0.05;
  vec3 concrete = vec3(0.43, 0.425, 0.41) * (0.90 + n);
  if (face >= 8) {
    float w = 0.94 + n * 0.9;
    if (face >= 11) return vec3(0.53, 0.52, 0.50) * w;          // 地铁高架护栏（通体混凝土色）
    if (face == 10) return vec3(0.34, 0.33, 0.31) * w;          // 侧墙内壁 / 墙底阴面
    return vec3(0.50, 0.49, 0.46) * w;                          // 侧墙外皮 / 护栏顶
  }
  if (face >= 6) {
    if (face == 7) return concrete * 0.84;
    int jrow = pid / 64, jcol = (pid - jrow * 64) * 4;
    float jcls = texelFetch(uRoadSeg, ivec2(jcol + 2, jrow), 0).w;
    if (jcls > 3.5) return concrete * 1.08;                         // 地铁混凝土桥面
    if (jcls > 2.5) return vec3(0.25, 0.235, 0.21) * (0.86 + 2.0 * n);   // 道砟转角
    if (jcls > 0.5) return vec3(0.43, 0.425, 0.41) * (0.90 + n) * 1.04;  // 转角人行道
    vec3 albJ = vec3(0.082, 0.083, 0.085) * (0.90 + n);
    float fadeJ = 1.0 - smoothstep(0.45, 1.7, foot);
    if (fadeJ > 0.01) albJ = mix(albJ, vec3(0.80, 0.79, 0.74), clamp(markMask(P.xz, P.y), 0.0, 1.0) * fadeJ * 0.88);
    return albJ;
  }
  int sid = pid;
  RoadSeg S = roadLoad(sid);
  vec2 perp = vec2(-S.dir.y, S.dir.x);
  vec2 rel = P.xz - S.M.xz;
  float s = dot(rel, S.dir), u = dot(rel, perp);
  float au = abs(u);
  float hw = S.halfW, hc = S.halfCarry;
  int f = int(S.flags + 0.5);
  bool elevated = (f & 8) != 0;
  int cls = f & 7;
  /* 钢轨掩码：cls3 道砟 / cls4 地铁桥面上两条钢轨（tLatA/tLatB 为中心线，轨距半边 0.7175 m） */
  float railM = 0.0;
  if (cls == 3 || cls == 4) {
    float aaR = uAA > 0.5 ? max(foot * 0.6, 0.055) : 0.055;
    if (S.tLatA < 900.0) { float dd = abs(abs(u - S.tLatA) - 0.7175); railM = max(railM, 1.0 - smoothstep(0.075 - aaR, 0.075 + aaR, dd)); }
    if (S.tLatB < 900.0) { float dd = abs(abs(u - S.tLatB) - 0.7175); railM = max(railM, 1.0 - smoothstep(0.075 - aaR, 0.075 + aaR, dd)); }
    railM *= 1.0 - smoothstep(0.45, 1.8, foot);
  }
  if (face == 0 && N.y > 0.45) {
    if (cls == 3) {                                                  // 铁路道砟 + 轨枕 + 钢轨
      vec3 cb = vec3(0.25, 0.235, 0.21) * (0.86 + 2.0 * n);
      float along = dot(P.xz, S.dir);
      float tie = (1.0 - smoothstep(0.14, 0.23, abs(fract(along / 0.70) - 0.5))) * (1.0 - smoothstep(0.5, 2.0, foot));
      cb = mix(cb, vec3(0.15, 0.14, 0.125), tie * 0.55);
      return mix(cb, vec3(0.50, 0.52, 0.55), railM);
    }
    if (cls == 4) {                                                  // 地铁桥面混凝土 + 钢轨
      return mix(concrete * 1.08, vec3(0.50, 0.52, 0.55), railM);
    }
    if (au > hc - 0.10) {
      /* 路侧人行道 / 缘石 / 桥面护栏 */
      vec3 c = concrete * (au > hc + 0.35 ? 1.04 : 1.14);
      if (elevated && au > hw - 0.38) c = vec3(0.55, 0.54, 0.51) * (0.94 + n);
      return c;
    }
    vec3 asphalt = (cls == 1 ? vec3(0.058, 0.062, 0.068) : vec3(0.085, 0.086, 0.088)) * (0.90 + n);
    vec3 alb = asphalt;
    /* 标线：改用游戏原生标线网格查表（车道线 / 边线 / 斑马线 / 双白中心线全是存档真实数据；不再用公式按端头推） */
    float fade = 1.0 - smoothstep(0.45, 1.7, foot);
    if (fade > 0.01) alb = mix(alb, vec3(0.80, 0.79, 0.74), clamp(markMask(P.xz, P.y), 0.0, 1.0) * fade * 0.88);
    return alb;
  }
  if (face == 1) return concrete * (cls == 4 ? 0.66 : 0.52);
  if (face < 4) {
    if (cls == 3) return concrete * 0.74;
    if (cls == 4) return concrete * 0.96;
    return concrete * (elevated ? 0.86 : 0.94);
  }
  return concrete * 0.82;
}
/* 海岛地面/水面/高架的统一着色：surf 4 地形 / 5 水面 / 6 高架，sh = 阴影 0/1 */
vec3 islShadeHit(float surf, float aux, vec3 ro, vec3 rd, float tBest, float foot, float sh, vec3 nIn) {
  vec3 P = ro + rd * tBest;
  vec3 col = vec3(0.0);
  if (surf > 5.5) {
    vec3 N = normalize(nIn);
    if (dot(N, rd) > 0.0) N = -N;
    if (uRoadMode > 0.5) {
      vec3 alb = roadAlbedo(aux, P, N, foot);
      float ndl = max(dot(N, uSunDir), 0.0);
      vec3 hemi = mix(uHemiGround, uHemiSky, 0.5 + 0.5 * N.y);
      return alb * (uSunLight * ndl * sh + hemi + uAmb * 1.05);
    }
    int mat = int(aux + 0.5);
    float n = islVnoise(P.xz * 0.15) * 0.12 + islVnoise(P.xz * 0.72) * 0.05;
    vec3 alb;
    if (mat == 0) alb = vec3(0.058, 0.064, 0.072) * (0.86 + n);
    else if (mat == 1) alb = vec3(0.41, 0.405, 0.39) * (0.92 + n);
    else if (mat == 2) alb = vec3(0.305, 0.30, 0.29) * (0.9 + n);
    else if (mat == 3) alb = vec3(0.335, 0.33, 0.32) * (0.9 + n);
    else if (mat == 4) alb = vec3(0.35, 0.34, 0.32) * (0.9 + n);
    else alb = vec3(0.13, 0.13, 0.13) * (0.9 + n);
    if (mat == 0 && N.y > 0.6) {
      float stripe = smoothstep(0.24, 0.18, abs(fract(P.x / 7.0) - 0.5)) * step(0.55, fract(P.z / 9.0));
      float stripe2 = smoothstep(0.24, 0.18, abs(fract(P.z / 7.0) - 0.5)) * step(0.55, fract(P.x / 9.0));
      float dash = max(stripe * step(0.4, abs(N.z)), stripe2 * step(0.4, abs(N.x)));
      alb = mix(alb, vec3(0.55, 0.55, 0.52), dash * 0.45);
    }
    float ndl = max(dot(N, uSunDir), 0.0);
    vec3 hemi = mix(uHemiGround, uHemiSky, 0.5 + 0.5 * N.y);
    col = alb * (uSunLight * ndl * sh + hemi + uAmb * 1.05);
  } else if (surf > 4.5) {
    vec2 q = P.xz;
    float w1 = sin(q.x * 0.045 + q.y * 0.031);
    float w2 = sin(q.x * 0.09 - q.y * 0.077 + 1.7);
    float w3 = sin(q.y * 0.15 + q.x * 0.03 + 0.4);
    vec3 N = normalize(vec3(w1 * 0.055 + w2 * 0.032, 1.0, w2 * 0.036 + w3 * 0.028));
    float ndv = clamp(dot(-rd, N), 0.0, 1.0);
    float fres = 0.025 + 0.975 * pow(1.0 - ndv, 5.0);
    vec3 R = reflect(rd, N);
    vec3 sky = islSky(R);
    vec3 deep = vec3(0.012, 0.045, 0.065);
    vec3 ambL = uSunLight * max(uSunDir.y, 0.0) * sh + uHemiSky * 0.85 + uAmb;
    col = mix(deep * ambL, sky, clamp(0.07 + fres * 0.88, 0.0, 1.0));
    col += uSunLight * pow(max(dot(R, uSunDir), 0.0), 180.0) * 0.8 * sh;
  } else {
    float rawH = islRaw(P.xz);
    vec3 N = islNorm(P.xz);
    if (dot(N, rd) > 0.0) N = -N;
    vec3 alb = (uIslRoadOn > 0.5) ? islGroundSurf(P.xz, foot, rawH, N) : islTerrainAlbedo(P.xz, rawH, N);
    float ndl = max(dot(N, uSunDir), 0.0);
    vec3 hemi = mix(uHemiGround, uHemiSky, 0.5 + 0.5 * N.y);
    col = alb * (uSunLight * ndl * sh + hemi + uAmb * 1.05);
  }
  return col;
}
/* 第二档远景：街区整块盒的墙色。
   上传楼表时 uBlock.w 存的是该街区所有楼的面积加权平均墙色（0xRRGGBB 打包），这里按像素足迹画条纹窗格：
   每 24 m 一段、段内相位/亮度换一次骰子（像几栋楼并排），窗格 3.2 m × 3.1 m 一层；foot 大过窗格就自然收敛成平均混色。 */
vec3 blockFarColor(vec3 P, vec3 N, float tBest) {
  ivec2 cell = ivec2(int(floor((P.x + uHalf) / uPitchX)), int(floor((P.z + uHalf) / uPitchZ)));
  cell = clamp(cell, ivec2(0), ivec2(uNx - 1, uNz - 1));
  vec4 blk = texelFetch(uBlock, cell, 0);
  float top = blk.z;
  vec3 wall = blk.w > 0.5 ? unpackRGB(blk.w) : vec3(0.42, 0.41, 0.39);
  if (N.y > 0.5) return mix(wall * 0.42, uPaving * 0.92, 0.55);
  bool xface = abs(N.x) > 0.5;
  float u = xface ? P.z : P.x;
  float fw = max(tBest * uPixAng, 0.05);       // 世界米 / 像素
  float segW = 24.0;
  float seg = floor(u / segW);
  float su = fract(u / segW) * segW;
  float hsh = islHash21(vec2(seg * 1.7 + float(cell.x) * 13.0, float(cell.y) * 7.0 + (xface ? 1.0 : 2.0)));
  float cw = 3.2;
  float cx = fract(su / cw);
  float cy = fract((P.y - 3.2) / 3.1);
  float wx = fw / cw, wy = fw / 3.1;
  float win;
  if (uAA > 0.5) {
    win = (smoothstep(0.30 - 0.5 * wx, 0.30 + 0.5 * wx, cx) - smoothstep(0.72 - 0.5 * wx, 0.72 + 0.5 * wx, cx))
        * (smoothstep(0.28 - 0.5 * wy, 0.28 + 0.5 * wy, cy) - smoothstep(0.80 - 0.5 * wy, 0.80 + 0.5 * wy, cy));
    win = clamp(win, 0.0, 1.0);
  } else {
    win = step(0.30, cx) * step(cx, 0.72) * step(0.28, cy) * step(cy, 0.80);
  }
  win *= step(3.2, P.y) * step(P.y, top - 0.6);
  vec3 wc = wall * (0.86 + 0.24 * hsh);
  vec3 gc = vec3(0.085, 0.095, 0.11) * (0.8 + 0.4 * hsh);
  vec3 col = mix(wc, gc, win * 0.82);
  col *= mix(0.80, 1.0, smoothstep(0.0, 5.0, P.y));
  return col;
}

/* 地面（和 groundFrag 同一套街道格子规则；fw 用像素足迹近似，不用导数） */
vec3 groundColor(vec3 P, float foot) {
  vec2 w = P.xz;
  vec2 pitch = vec2(uPitchX, uPitchZ);
  vec2 streetW = vec2(uStX, uStZ);
  vec2 c = mod(w + uHalf, pitch);
  vec2 fw = vec2(foot);

  float streetX = 1.0 - smoothstep(streetW.x - fw.x, streetW.x + fw.x, c.x);
  float streetZ = 1.0 - smoothstep(streetW.y - fw.y, streetW.y + fw.y, c.y);
  float street = max(streetX, streetZ);

  vec2 blk = floor((w + uHalf) / pitch);
  float bh = hash21(blk + 7.3);
  vec3 pave = uPave * (0.88 + 0.20 * bh);
  vec3 asph = uAsphalt * (0.92 + 0.16 * vnoise(w * 0.12));
  vec3 col = mix(pave, asph, street);

  float cx = abs(c.x - streetW.x * 0.5);
  float cz = abs(c.y - streetW.y * 0.5);
  float dashZ = step(0.5, fract(w.y / 9.0));
  float dashX = step(0.5, fract(w.x / 9.0));
  float lx = (1.0 - smoothstep(0.08 - fw.x, 0.08 + fw.x, cx)) * streetX * (1.0 - streetZ) * dashZ;
  float lz = (1.0 - smoothstep(0.08 - fw.y, 0.08 + fw.y, cz)) * streetZ * (1.0 - streetX) * dashX;
  col = mix(col, uLine, max(lx, lz) * 0.55);
  return col;
}

/* ============================================================ 反射视线（玻璃环境映射）
 * 撞到玻璃后朝镜面方向再打一条视线：走同一套城市求交（不算凸出件、不打二次阴影），
 * 撞到大楼就用同一份楼皮画出那个方向看到的那栋楼，撞到地面用地面色，撞到胶囊是胶囊，没撞到是天空。 */
/* 反射里那栋楼的简化楼皮：只保留主视线同一套配色（墙色/窗格/幕墙/屋顶），但不含规则小件与逐栋噪声细节。
   反射射线只为玻璃提供环境映射，这样避免把整份 SKIN_GLSL 在着色器里展开第二遍（启动编译时间的大头）。 */
#if !defined(FP_BASE) && !defined(FP_RGEO_ISLG) && !defined(FP_RGEO_ISLE) && !defined(FP_ISL_CITY) && !defined(FP_RGEO_CITY) && !defined(FP_RGEO_CAPS)
vec3 reflectBuilding(vec3 N, out float rglow) {
  rglow = 0.0;
  float y = vLocal.y;
  float faceW = abs(N.x) > 0.5 ? vDim.z : vDim.x;
  float floors = vA.z, fh = vA.w;
  float G = vB.x, shop = vB.y, kind = vB.z;
  float yd = y / FVS;
  if (N.y > 0.5) return mix(vRoof, uPaving * 0.92, shop > 0.5 ? 0.65 : 0.0);
  vec3 col = vWall;
  vec3 glass = vec3(0.095, 0.099, 0.103);
  float fhd = fh / FVS, Gd = G / FVS, plinthD = vB.w / FVS;
  bool isSH = abs(kind - uShopKind) < 0.5;
  if (shop > 0.5) {
    bool curtain = abs(kind - 12.0) < 0.5 || abs(kind - 15.0) < 0.5 || abs(kind - 16.0) < 0.5;
    float u = abs(N.x) > 0.5 ? vLocal.z : vLocal.x;
    float fy = (yd - Gd) / fhd;
    if (fy >= 0.0 && fy < floors - 1.0) {
      float cy = fract(fy);
      if (curtain) {
        float cw = faceW / max(1.0, floor(faceW / 1.6 + 0.5));
        float cx = fract(u / cw);
        float sp = (kind > 14.5 ? 0.95 : 0.85) / fhd;
        float tr = 0.10 / fhd;
        float win = step(0.045, cx) * step(cx, 0.955) * step(sp, cy) * step(cy, 1.0 - tr);
        col = mix(col, mix(vTrim, vFrame, 0.3) * 0.8, step(cy, sp));
        col = mix(col, mix(vFrame, uCoping, 0.3) * 0.9, (1.0 - win) * 0.9);
        col = mix(col, glass, win);
      } else if (abs(kind - 13.0) < 0.5) {
        float nBay = max(1.0, floor((faceW - 0.8) / 3.8 + 0.5));
        float cw = (faceW - 0.8) / nBay;
        float bx = (u + faceW * 0.5 - 0.4) / cw;
        float inB = step(0.0, bx) * (1.0 - step(nBay, bx));
        float fx = fract(bx);
        float wW = min(3.0, cw - 0.5);
        float win = step(abs(fx - 0.5), wW / (2.0 * cw)) * step(0.80, yd - Gd - floor(fy) * fhd) * step(yd - Gd - floor(fy) * fhd, 2.45) * inB;
        col = mix(col, vFrame, step(abs(fx - 0.5), (wW * 0.5 + 0.07) / cw) * (1.0 - win) * inB);
        col = mix(col, glass, win);
      } else if (isSH) {
        float cw = (faceW - 3.2) / clamp(floor((faceW - 1.6) / 2.9 + 0.5), 2.0, 5.0);
        float fx = fract(u / cw + 0.5);
        float yD = fract(fy) * fhd;
        float win = step(abs(fx - 0.5), 0.61 / cw) * step(0.90, yD) * step(yD, 2.40);
        float fr = step(abs(fx - 0.5), 0.69 / cw) * step(0.82, yD) * step(yD, 2.48);
        col = mix(col, vFrame, fr * (1.0 - win));
        col = mix(col, glass, win);
      } else {
        float gx0 = -faceW * 0.5 + 0.8, gx1 = faceW * 0.5 - 0.8;
        float glassW = max(2.0, gx1 - gx0);
        float nW = clamp(floor(glassW / 2.8 + 0.5), 2.0, 5.0);
        float cw = glassW / nW;
        float bx = (u - gx0) / cw;
        float fx = fract(bx);
        float inG = step(0.0, bx) * step(bx, nW);
        float yD = fract(fy) * fhd;
        float win = step(abs(fx - 0.5), 0.60 / cw) * step(0.90, yD) * step(yD, 2.35) * inG;
        float fr = step(abs(fx - 0.5), 0.67 / cw) * step(0.83, yD) * step(yD, 2.42) * inG;
        col = mix(col, vFrame, fr * (1.0 - win));
        col = mix(col, glass, win);
      }
    }
    if (yd < Gd && N.z * vFront > 0.5) {
      float doorHD = ruleShopDoorH(kind);
      float signH = ruleShopSignH(Gd);
      float lobby = ruleShopLobby(kind);
      float gy0 = plinthD;
      float gy1 = max(gy0 + doorHD + 0.06, Gd - 0.08 - signH - (1.0 - lobby) * 0.26);
      float gy1W = gy1 * FVS, gy0W = gy0 * FVS;
      float gu = isSH ? (step(-faceW * 0.5 + 1.05, u) * step(u, faceW * 0.5 - 1.05))
                      : (step(-faceW * 0.5 + 0.8, u) * step(u, faceW * 0.5 - 0.8));
      float gy = step(gy0W, y) * step(y, gy1W);
      col = mix(col, mix(glass, vec3(0.35, 0.33, 0.28), 0.35), gy * gu);
      rglow += 0.06 * gy * gu;
      float f0 = (gy1 + (1.0 - lobby) * 0.26 + 0.04) * FVS, f1 = (Gd - 0.08) * FVS;
      float lb = step(f0, y) * step(y, f1) * gu;
      rglow += 0.26 * lb;
    }
  } else {
    float fy = (yd - Gd) / fhd;
    if (fy >= 0.0 && fy < floors - 1.0) {
      float u = (abs(N.x) > 0.5 ? vLocal.z * sign(N.x) : -vLocal.x * sign(N.z)) + faceW * 0.5;
      float cw = faceW / ruleBayCols(faceW, kind);
      float winW = ruleKindWinW(kind);
      float wx0 = clamp(0.5 - winW / (2.0 * cw), 0.04, 0.46), wx1 = clamp(0.5 + winW / (2.0 * cw), 0.54, 0.96);
      float cy = fract(fy);
      float yD = cy * fhd;
      float up = step(G, y) * step(y, vDim.y - ruleParapetH(kind, vDim.y));
      float win = step(wx0, fract(u / cw)) * step(fract(u / cw), wx1) * step(ruleKindSill(kind), yD) * step(yD, ruleKindSill(kind) + ruleKindWinH(kind)) * up;
      col = mix(col, vFrame, step(wx0 - 0.04, fract(u / cw)) * step(fract(u / cw), wx1 + 0.04) * up * (1.0 - win));
      col = mix(col, glass, win);
    }
  }
  return col;
}
#endif

#if !defined(FP_BASE) && !defined(FP_RSHADE) && !defined(FP_RGEO_ISLG) && !defined(FP_RGEO_ISLE) && !defined(FP_ISL_CITY) && !defined(FP_RGEO_CITY) && !defined(FP_RGEO_CAPS)
vec3 secondaryColor(vec3 ro, vec3 rd) {
  float lim = uReflMax > 0.0 ? uReflMax : 1e9;
  float tG = (rd.y < -1e-5 && ro.y > 0.0) ? (-ro.y / rd.y) : -1.0;
  float iS = 0.0, iAux = 0.0, iT = 1e9;
  vec3 iN = vec3(0.0, 1.0, 0.0);
  if (uIslandOn > 0.5) {
    islTraceAll(ro, rd, 0.0, lim, iT, iS, iN, iAux);
    tG = -1.0;
  }
  float tStop = iT < 1e8 ? min(iT, lim) : (tG > 0.0 ? min(tG, lim) : lim);
  Hit H2;
  bool hb = traceCity(ro, rd, -1, tStop, false, false, H2);
  float tb = hb ? H2.t : 1e9;
  int sp = hb ? 1 : 0;
  if (tG > 0.0 && tG < tb && tG <= lim) { tb = tG; sp = 2; }
  if (iS > 0.0 && iT < tb && iT <= lim) { tb = iT; sp = 4; }
  vec3 pn2 = vec3(0.0);
  if (uShowPlayer > 0.5) {
    float tp = hitCapsule(ro, rd, uPlayer + vec3(0.0, 0.42, 0.0), uPlayer + vec3(0.0, 1.48, 0.0), 0.42, pn2);
    if (tp > 0.0 && tp < tb && tp <= lim) { tb = tp; sp = 3; }
  }
  if (sp == 0) {
    float h = clamp(rd.y, 0.0, 1.0);
    vec3 sky = mix(uSkyHorizon, uSkyZenith, pow(h, 0.55));
    float sd = max(dot(rd, uSunDir), 0.0);
    return sky + uSunLight * (pow(sd, 1200.0) * 3.0 + pow(sd, 30.0) * 0.06);
  }
  vec3 P2 = ro + rd * tb;
  if (sp == 4) {
    float foot = clamp(tb * uPixAng / max(abs(rd.y), 0.06), 0.01, 80.0);
    return islShadeHit(iS, iAux, ro, rd, tb, foot, 1.0, iN);
  }
  if (sp == 2) {
    float foot = clamp(tb * uPixAng / max(abs(rd.y), 0.06), 0.01, 80.0);
    return groundColor(P2, foot) * (uSunLight * max(uSunDir.y, 0.0) + uHemiSky + uAmb);
  }
  if (sp == 3) {
    vec3 N2 = pn2;
    vec3 hemi = mix(uHemiGround, uHemiSky, 0.5 + 0.5 * N2.y);
    return vec3(1.0, 0.196, 0.039) * (uSunLight * max(dot(N2, uSunDir), 0.0) + hemi + uAmb);
  }
  int k2 = H2.bi;
  Bld B2 = loadB(k2);
  float bx2 = B2.t0.x, bz2 = B2.t0.y, w2 = B2.t0.z, d2 = B2.t0.w;
  float top2 = B2.t1.x, floors2 = B2.t1.y, fh2 = B2.t1.z, G2 = B2.t1.w;
  float seed2 = B2.t2.x, shop2 = B2.t2.y, style2 = B2.t2.z;
  float cc2 = B2.t5.x, ss2 = B2.t5.y, base2 = B2.t5.z;
  vec2 lw2 = toLocal2(P2.xz - vec2(bx2, bz2), cc2, ss2);
  vWorld = P2;
  vLocal = vec3(lw2.x, P2.y - base2 - B2.t6.x, lw2.y);
  vDim = vec3(w2, top2, d2);
  vA = vec4(seed2, style2, floors2, fh2);
  vB = vec4(G2, shop2, B2.t4.z, B2.t4.w);
  vWall = unpackRGB(B2.t2.w);
  vTrim = unpackRGB(B2.t3.x);
  vRoof = unpackRGB(B2.t3.y);
  vGlass = unpackRGB(B2.t3.z);
  vFrame = unpackRGB(B2.t3.w);
  vBand = unpackRGB(B2.t4.x);
  vSign = unpackRGB(B2.t4.y);
  vFront = -1.0;
  vRot = mat2(cc2, -ss2, ss2, cc2);
  vec3 Nl = normalize(H2.nrm);                       // 局部轴对齐法线（楼皮着色用）
  vec2 nw2 = toWorld2(Nl.xz, cc2, ss2);
  vec3 N2 = vec3(nw2.x, Nl.y, nw2.y);                // 世界法线（光照用）
  float rglow = 0.0;
  vec3 c2 = reflectBuilding(Nl, rglow);
  vec3 hemi = mix(uHemiGround, uHemiSky, 0.5 + 0.5 * N2.y);
  vec3 r2 = c2 * (uSunLight * max(dot(N2, uSunDir), 0.0) + hemi + uAmb);
  return r2 + rglow * uGlow * vec3(1.0, 0.95, 0.82);
}
#endif
#endif

/* ============================================================ 每像素一条视线 */

/* ============================================================ 拆段管线（默认三遍式的替代）：
   显卡编译器（FXC）对单个超长片元的优化耗时是超线性的：把「城市求交 + 海岛求交 + 楼皮 + 反射」全塞进
   一份程序要编 ~86 秒；拆成 8 份小段分别并行提交编译，每份单独都只要几秒。各段读写中间浮点纹理，
   逐像素算式与原三遍式逐行一致，画面不变。段：ISLAND / CITY / SHADOW / BASE / SKIN / RGEO / RSHADE / PRESENT。 */

#if defined(FP_ISL_GROUND)
/* 海岛地面/水面求交 → 命中表初值（bi=-4/-5，没打到写 -1,1e9,-2,-1） */
void main() {
  vec2 ndc = (gl_FragCoord.xy / uRes) * 2.0 - 1.0;
  vec4 fp = uInvVP * vec4(ndc, 1.0, 1.0);
  vec3 ro = cameraPosition;
  vec3 rd = normalize(fp.xyz / fp.w - ro);
  float tG = 1e9, kG = 0.0;
  vec3 nG = vec3(0.0, 1.0, 0.0);
  if (uIslandOn > 0.5 && (uIslGroundOn > 0.5 || uIslWaterOn > 0.5)) islTraceGround(ro, rd, 0.0, 1e9, tG, kG, nG);
  if (tG < 1e8 && kG > 0.5) gl_FragColor = vec4(-kG, tG, 0.0, -1.0);
  else gl_FragColor = vec4(-1.0, 1e9, -2.0, -1.0);
}
#elif defined(FP_ISL_ELEV)
/* 统一路网求交：读地面/楼体命中表（地形 / 水面 / 楼体 / 天空），更近则改写（bi=-6，aux 打包路网图元号+面号）。
   排在 CITY 之后：被楼挡住的像素 tMax 只到楼体距离，远背景不再白扫路网 DDA。 */
void main() {
  vec2 ndc = (gl_FragCoord.xy / uRes) * 2.0 - 1.0;
  vec4 fp = uInvVP * vec4(ndc, 1.0, 1.0);
  vec3 ro = cameraPosition;
  vec3 rd = normalize(fp.xyz / fp.w - ro);
  vec4 gb0 = texelFetch(uGeo, ivec2(gl_FragCoord.xy), 0);
  float tCur = gb0.g;
  float tE = 1e9, mE = 0.0;
  vec3 nE = vec3(0.0, 1.0, 0.0);
  /* 地形容差：上一遍命中的是地形（bi=-4，地面/河床，不是水面 -5）时，路网求交上限放宽"路面允许低于地形 uRoadSink 米"
     对应的距离（Δh/|rd.y|，不再压 20 m 上限——贴地看远处时 -rd.y 很小，同样 1 m 高差在 80 m 外就要 30 m 距离，压 20 m 会让地形重新盖回路面）；
     沥青按《天际线2》真实下挖 0.20 m，运行时地形本身还可能有 ±几厘米误差；路面在容差内仍算命中，真正被地形埋住超过 uRoadSink 的才让地形。
     [v8] 容差只给"面"（路面/人行道/路缘/路口面，aux 面号 <8）：侧墙/护栏（面号 8..11，裙边深达 -10 m）不吃容差，
     否则埋在地下的墙裙会越过更近的地形命中，从平地底下"穿出"一整面假墙（uRoadSink=12 在浅俯角下能把容差放到几十米）。 */
  float tLim = min(1e9, tCur);
  bool sinkOK = false;
  if (gb0.x < -3.5 && gb0.x > -4.5 && rd.y < -1e-5 && uRoadSink > 0.0) {
    tLim = min(1e9, tCur + uRoadSink / max(-rd.y, 1e-4));
    sinkOK = true;
  }
  if (uIslandOn > 0.5 && (uIslElevOn > 0.5 || (uRoadMode > 0.5 && (uIslRoadOn > 0.5 || uRoadBridgeOn > 0.5)))) islTraceElev(ro, rd, 0.0, tLim, tE, nE, mE);
  /* [v8] mE = pid*16 + 面号：面号 ≥8 是侧墙/护栏（含裙边），不许用容差越过更近的地形 */
  float mFace = mE - 16.0 * floor(mE / 16.0 + 1e-3);
  if (tE < 1e8 && (tE < tCur || (sinkOK && tE <= tLim && mFace < 7.5))) gl_FragColor = vec4(-6.0, tE, mE, islPackNrm(nE));
  else gl_FragColor = gb0;
}
#elif defined(FP_ISLAND)
/* 兼容旧分支（未启用） */
void main() {
  vec2 ndc = (gl_FragCoord.xy / uRes) * 2.0 - 1.0;
  vec4 fp = uInvVP * vec4(ndc, 1.0, 1.0);
  vec3 ro = cameraPosition;
  vec3 rd = normalize(fp.xyz / fp.w - ro);
  float iSurf = 0.0, iAux = 0.0, tIsl = 1e9;
  vec3 iN = vec3(0.0, 1.0, 0.0);
  if (uIslandOn > 0.5) islTraceAll(ro, rd, 0.0, 1e9, tIsl, iSurf, iN, iAux);
  if (tIsl < 1e8 && iSurf > 0.5) {
    float face = iSurf > 5.5 ? islPackNrm(iN) : -1.0;
    gl_FragColor = vec4(-iSurf, tIsl, iAux, face);
  } else {
    gl_FragColor = vec4(-1.0, 1e9, -2.0, -1.0);
  }
}
#elif defined(FP_ISL_CITY)
/* A5：地形/水面 + 城市楼体/远景盒/老地面/胶囊/规则细节 合成一遍（原 ISL_GROUND 遍 → geoB，CITY 遍读 geoB → geoA，
   两遍全屏各自重算一次主射线；现在只算一次，算式与原两遍逐行等价）。
   输出格式与 FP_CITY 相同（bi, tBest, att, face）；路网遍仍排在它之后，用它的命中距离截断路网 DDA。 */
void main() {
  vec2 fragCoord = gl_FragCoord.xy;
  vec2 ndc = (fragCoord / uRes) * 2.0 - 1.0;
  vec4 fp = uInvVP * vec4(ndc, 1.0, 1.0);
  vec3 ro = cameraPosition;
  vec3 rd = normalize(fp.xyz / fp.w - ro);

  float tG0 = 1e9, kG0 = 0.0;
  vec3 nG0 = vec3(0.0, 1.0, 0.0);
  if (uIslandOn > 0.5 && (uIslGroundOn > 0.5 || uIslWaterOn > 0.5)) islTraceGround(ro, rd, 0.0, 1e9, tG0, kG0, nG0);
  bool hasIsl = tG0 < 1e8 && kG0 > 0.5;
  float iBi = hasIsl ? -kG0 : -1.0;
  float iT = hasIsl ? tG0 : 1e9, iAux = hasIsl ? 0.0 : -2.0, iFace = -1.0;

  float tGround = (rd.y < -1e-5 && ro.y > 0.0) ? (-ro.y / rd.y) : -1.0;
  if (uIslandOn > 0.5) tGround = -1.0;
  float tStop = hasIsl ? iT : 1e9;

  Hit H;
  H.t = 1e9; H.bi = -1; H.att = -1; H.nrm = vec3(0.0);
  bool farB = uFarBlock > 0.5 && tStop > uFarDist;
  float tNear = farB ? min(tStop, uFarDist) : tStop;
  bool hitB = traceCity(ro, rd, -1, tNear, true, false, H);
  if (!hitB && farB) {
    float tBk; vec3 nBk;
    if (traceBlockFar(ro, rd, uFarDist, tStop, tBk, nBk)) { H.t = tBk; H.bi = -7; H.att = -1; H.nrm = nBk; hitB = true; }
  }
  float tBest = hitB ? H.t : 1e9;
  float bi = hitB ? float(H.bi) : -1.0;
  float att = hitB ? float(H.att) : -2.0;
  float face = -1.0;
  vec3 nMain = vec3(0.0);
  if (hitB) {
    vec3 n = normalize(H.nrm);
    nMain = n;
    if (abs(n.x) > 0.5) face = n.x > 0.0 ? 0.0 : 1.0;
    else if (abs(n.y) > 0.5) face = n.y > 0.0 ? 2.0 : 3.0;
    else face = n.z > 0.0 ? 4.0 : 5.0;
  }
  if (hasIsl && iT < tBest && iT < 1e8) { tBest = iT; bi = iBi; att = iAux; face = iFace; }
  if (tGround > 0.0 && tGround < tBest) { tBest = tGround; bi = -2.0; att = -2.0; face = -1.0; }
  if (uShowPlayer > 0.5) {
    vec3 pn = vec3(0.0);
    float tp = hitCapsule(ro, rd, uPlayer + vec3(0.0, 0.42, 0.0), uPlayer + vec3(0.0, 1.48, 0.0), 0.42, pn);
    if (tp > 0.0 && tp < tBest) { tBest = tp; bi = -3.0; att = -2.0; face = -1.0; }
  }
  if (hitB && bi > -0.5 && att < -0.5 && uDetailOn > 0.5 && tBest < uDetailR) {
    float td; vec3 nd; float dc;
    if (ruleDetail(ro, rd, rayInv(rd), int(bi + 0.5), tBest, nMain, td, nd, dc)) {
      tBest = td; att = dc;
      if (abs(nd.x) > 0.5) face = nd.x > 0.0 ? 0.0 : 1.0;
      else if (abs(nd.y) > 0.5) face = nd.y > 0.0 ? 2.0 : 3.0;
      else face = nd.z > 0.0 ? 4.0 : 5.0;
    }
  }
  gl_FragColor = vec4(bi, tBest, att, face);
}
#elif defined(FP_CITY)
/* 城市楼体 + 远景街区盒 + 老地面 + 胶囊 + 楼体近处规则细节：读海岛初值，比距离后出最终命中表 */
void main() {
  vec2 fragCoord = gl_FragCoord.xy;
  vec2 ndc = (fragCoord / uRes) * 2.0 - 1.0;
  vec4 fp = uInvVP * vec4(ndc, 1.0, 1.0);
  vec3 ro = cameraPosition;
  vec3 rd = normalize(fp.xyz / fp.w - ro);

  vec4 gb0 = texelFetch(uGeo, ivec2(fragCoord), 0);
  bool hasIsl = gb0.r < -3.5;
  float iBi = gb0.r, iT = hasIsl ? gb0.g : 1e9, iAux = gb0.b, iFace = gb0.a;

  float tGround = (rd.y < -1e-5 && ro.y > 0.0) ? (-ro.y / rd.y) : -1.0;
  if (uIslandOn > 0.5) tGround = -1.0;
  float tStop = hasIsl ? iT : 1e9;

  Hit H;
  H.t = 1e9; H.bi = -1; H.att = -1; H.nrm = vec3(0.0);
  bool farB = uFarBlock > 0.5 && tStop > uFarDist;
  float tNear = farB ? min(tStop, uFarDist) : tStop;
  bool hitB = traceCity(ro, rd, -1, tNear, true, false, H);
  if (!hitB && farB) {
    float tBk; vec3 nBk;
    if (traceBlockFar(ro, rd, uFarDist, tStop, tBk, nBk)) { H.t = tBk; H.bi = -7; H.att = -1; H.nrm = nBk; hitB = true; }
  }
  float tBest = hitB ? H.t : 1e9;
  float bi = hitB ? float(H.bi) : -1.0;
  float att = hitB ? float(H.att) : -2.0;
  float face = -1.0;
  vec3 nMain = vec3(0.0);
  if (hitB) {
    vec3 n = normalize(H.nrm);
    nMain = n;
    if (abs(n.x) > 0.5) face = n.x > 0.0 ? 0.0 : 1.0;
    else if (abs(n.y) > 0.5) face = n.y > 0.0 ? 2.0 : 3.0;
    else face = n.z > 0.0 ? 4.0 : 5.0;
  }
  if (hasIsl && iT < tBest && iT < 1e8) { tBest = iT; bi = iBi; att = iAux; face = iFace; }
  if (tGround > 0.0 && tGround < tBest) { tBest = tGround; bi = -2.0; att = -2.0; face = -1.0; }
  if (uShowPlayer > 0.5) {
    vec3 pn = vec3(0.0);
    float tp = hitCapsule(ro, rd, uPlayer + vec3(0.0, 0.42, 0.0), uPlayer + vec3(0.0, 1.48, 0.0), 0.42, pn);
    if (tp > 0.0 && tp < tBest) { tBest = tp; bi = -3.0; att = -2.0; face = -1.0; }
  }
  if (hitB && bi > -0.5 && att < -0.5 && uDetailOn > 0.5 && tBest < uDetailR) {
    float td; vec3 nd; float dc;
    if (ruleDetail(ro, rd, rayInv(rd), int(bi + 0.5), tBest, nMain, td, nd, dc)) {
      tBest = td; att = dc;
      if (abs(nd.x) > 0.5) face = nd.x > 0.0 ? 0.0 : 1.0;
      else if (abs(nd.y) > 0.5) face = nd.y > 0.0 ? 2.0 : 3.0;
      else face = nd.z > 0.0 ? 4.0 : 5.0;
    }
  }
  gl_FragColor = vec4(bi, tBest, att, face);
}
#elif defined(FP_BASE)
/* 非楼体像素的成片底色（天空 / 远景街区盒 / 海岛 / 胶囊 / 老地面）：楼体像素丢弃，交给 SKIN+RSHADE 段 */
void main() {
  vec2 fragCoord = gl_FragCoord.xy;
  vec2 ndc = (fragCoord / uRes) * 2.0 - 1.0;
  vec4 fp = uInvVP * vec4(ndc, 1.0, 1.0);
  vec3 ro = cameraPosition;
  vec3 rd = normalize(fp.xyz / fp.w - ro);
  vec4 gb = texelFetch(uGeo, ivec2(fragCoord), 0);
  float bi = gb.r, tBest = gb.g, attF = gb.b, faceF = gb.a;
  if (bi > -0.5) discard;
  vec3 outc;
  if (bi > -1.5) {
    float h = clamp(rd.y, 0.0, 1.0);
    outc = mix(uSkyHorizon, uSkyZenith, pow(h, 0.55));
    float sd = max(dot(rd, uSunDir), 0.0);
    outc += uSunLight * (pow(sd, 1200.0) * 3.0 + pow(sd, 30.0) * 0.06);
    if (rd.y < 0.0) outc = mix(uSkyHorizon, uFogCol, 0.7);
    if (uDbg > 0.5) outc = vec3(0.0);
    gl_FragColor = vec4(outc, 1.0);
    return;
  }
  if (bi < -6.5) {
    vec3 P = ro + rd * tBest;
    vec3 N = faceNrm(faceF);
    vec3 col = blockFarColor(P, N, tBest);
    float ndlB = max(dot(N, uSunDir), 0.0);
    float shB = 1.0;
    if (uShadowOn > 0.5 && uSunDir.y > 0.02 && !farSkip(tBest)) {
      shB = texelFetch(uShadowTex, ivec2(fragCoord), 0).r;
    }
    vec3 hemiB = mix(uHemiGround, uHemiSky, 0.5 + 0.5 * N.y);
    vec3 outp = col * (uSunLight * ndlB * shB + hemiB + uAmb);
    if (uDbg > 0.5) outp = vec3(0.0);
    gl_FragColor = vec4(outp, 1.0);
    return;
  }
  if (bi < -3.5) {
    float foot = clamp(tBest * uPixAng / max(abs(rd.y), 0.06), 0.01, 80.0);
    float shI = 1.0;
    if (uShadowOn > 0.5 && uSunDir.y > 0.02 && !farSkip(tBest)) {
      shI = texelFetch(uShadowTex, ivec2(fragCoord), 0).r;
    }
    outc = islShadeHit(-bi, attF, ro, rd, tBest, foot, shI, islUnpackNrm(faceF));
    if (uDbg > 0.5) outc = vec3(0.0);
    gl_FragColor = vec4(outc, 1.0);
    return;
  }
  if (bi < -2.5) {
    vec3 pn = vec3(0.0);
    hitCapsule(ro, rd, uPlayer + vec3(0.0, 0.42, 0.0), uPlayer + vec3(0.0, 1.48, 0.0), 0.42, pn);
    vec3 N = pn;
    float ndl = max(dot(N, uSunDir), 0.0);
    float sh = 1.0;
    if (uShadowOn > 0.5) sh = texelFetch(uShadowTex, ivec2(fragCoord), 0).r;
    vec3 hemi = mix(uHemiGround, uHemiSky, 0.5 + 0.5 * N.y);
    vec3 light = uSunLight * ndl * sh + hemi + uAmb;
    outc = vec3(1.0, 0.196, 0.039) * light;
    if (uDbg > 0.5) outc = vec3(0.0);
    gl_FragColor = vec4(outc, 1.0);
    return;
  }
  vec3 P = ro + rd * tBest;
  float foot = clamp(tBest * uPixAng / max(abs(rd.y), 0.06), 0.01, 80.0);
  vec3 albedo = groundColor(P, foot);
  float ndl = max(uSunDir.y, 0.0);
  float sh = 1.0;
  if (uShadowOn > 0.5) sh = texelFetch(uShadowTex, ivec2(fragCoord), 0).r;
  vec3 light = uSunLight * ndl * sh + uHemiSky + uAmb;
  outc = albedo * light;
  if (uDbg > 0.5) outc = vec3(0.0);
  gl_FragColor = vec4(outc, 1.0);
}
#elif defined(FP_SKIN_ALL)
/* 楼体像素一遍画完：楼皮/凸出件/规则细节上色 + 光照（不含玻璃反射），rgb=反射前颜色，a=玻璃权。
   原来按楼类（SHOP/STREET/PLAIN）拆三份全屏 pass 各 discard 掉非自己的像素，现在一个程序全画（逐像素一致）。 */
void main() {
  ivec2 fc = ivec2(gl_FragCoord.xy);
  vec4 gb = texelFetch(uGeo, fc, 0);
  float bi = gb.r, tBest = gb.g, attF = gb.b, faceF = gb.a;
  if (bi < -0.5) discard;
  vec2 ndc = (gl_FragCoord.xy / uRes) * 2.0 - 1.0;
  vec4 fp = uInvVP * vec4(ndc, 1.0, 1.0);
  vec3 ro = cameraPosition;
  vec3 rd = normalize(fp.xyz / fp.w - ro);
  vec3 P = ro + rd * tBest;
  int k = int(floor(bi + 0.5));
  int att = int(floor(attF + 0.5));
  Bld B = loadB(k);
  float bx = B.t0.x, bz = B.t0.y, w = B.t0.z, d = B.t0.w;
  float top = B.t1.x, floors = B.t1.y, fh = B.t1.z, G = B.t1.w;
  float seed = B.t2.x, shop = B.t2.y, style = B.t2.z;
  float cc = B.t5.x, ss = B.t5.y;

  vWorld = P;
  vec2 l2 = toLocal2(P.xz - vec2(bx, bz), cc, ss);
  vLocal = vec3(l2.x, P.y - B.t5.z - B.t6.x, l2.y);
  vRot = mat2(cc, -ss, ss, cc);
  vDim = vec3(w, top, d);
  vA = vec4(seed, style, floors, fh);
  vB = vec4(G, shop, B.t4.z, B.t4.w);
  vWall = unpackRGB(B.t2.w);
  vTrim = unpackRGB(B.t3.x);
  vRoof = unpackRGB(B.t3.y);
  vGlass = unpackRGB(B.t3.z);
  vFrame = unpackRGB(B.t3.w);
  vBand = unpackRGB(B.t4.x);
  vSign = unpackRGB(B.t4.y);
  vFront = -1.0;

  vec3 Nl = faceNrm(faceF);
  vec3 N = skinWorldN(Nl);
  float glow = 0.0;
  vec3 col;
  gGlass = 0.0;
#if defined(SKIN_PATH_SURF)
  if (att >= 0 || att <= -9) discard;
  col = shadeBuildingSurface(Nl, glow);
  col = rulePaintWall(col, Nl, k);
#elif defined(SKIN_PATH_RULE)
  if (att > -9) discard;
  col = shadeRule(att, Nl);
  glow = 0.0;
#elif defined(SKIN_PATH_ATT)
  if (att < 0) discard;
  col = shadeAtt(att, Nl);
  if (shop > 0.5) {
    if (att == 0) glow = 0.55;
    else if (att == 1) glow = abs(B.t4.z - uShopKind) < 0.5 ? 0.42 : 0.0;
    else if (att == 2) glow = 0.30;
    else if (att == 3) glow = 0.22;
  }
#else
  if (att < 0) {
    if (att <= -9) {
      col = shadeRule(att, Nl);
      glow = 0.0;
    } else {
      col = shadeBuildingSurface(Nl, glow);
      col = rulePaintWall(col, Nl, k);
    }
  } else {
    col = shadeAtt(att, Nl);
    if (shop > 0.5) {
      if (att == 0) glow = 0.55;
      else if (att == 1) glow = abs(B.t4.z - uShopKind) < 0.5 ? 0.42 : 0.0;
      else if (att == 2) glow = 0.30;
      else if (att == 3) glow = 0.22;
    }
  }
#endif
  float glassK = gGlass;
  float ndl = max(dot(N, uSunDir), 0.0);
  float sh = 1.0;
  if (uShadowOn > 0.5) sh = texelFetch(uShadowTex, fc, 0).r;
  vec3 hemi = mix(uHemiGround, uHemiSky, 0.5 + 0.5 * N.y);
  vec3 light = uSunLight * ndl * sh + hemi + uAmb;
  vec3 outc = col * light + glow * uGlow * vec3(1.0, 0.95, 0.82);
  if (uDbg > 0.5) outc = uDbg < 1.5 ? vec3(glassK) : vec3(0.0);
  gl_FragColor = vec4(outc, glassK);
}
#elif defined(FP_RGEO_ISL) || defined(FP_RGEO_CITY)
/* 反射求交从原来四段（ISLG/ISLE/CITY/CAPS）合成两段：
   RGEO_ISL = 地面/水面 → 路网/高架 一遍（原来是 ISLG+ISLE 两遍全屏、各重算一次 reflRay 前置），结果落 refl0；
   RGEO_CITY = 读 refl0 做城市/楼/旧地面/胶囊，结果落 fpGeoA（geoFinal 是 fpGeoB，避免覆盖/反馈环）。
   胶囊法线不再单独一遍（CAPS 删掉），由 RShade 在 sp==3 时解析算。
   两段各自只带自己需要的段送 FXC；合并成单程序会让 FXC 优化耗时爆炸（48 s）。 */
bool reflRay(out vec3 ro2, out vec3 rd2, out float lim) {
  lim = 0.0; ro2 = vec3(0.0); rd2 = vec3(1.0, 0.0, 0.0);
  ivec2 fc = ivec2(gl_FragCoord.xy);
  vec4 gb = texelFetch(uGeo, fc, 0);
  float bi = gb.r, tBest = gb.g, faceF = gb.a;
  if (!(bi > -0.5)) return false;
  vec4 sk = texelFetch(uSkinTex, fc, 0);
  float glassK = sk.a;
  if (!(glassK > 0.01)) return false;
  vec2 ndc = (gl_FragCoord.xy / uRes) * 2.0 - 1.0;
  vec4 fp = uInvVP * vec4(ndc, 1.0, 1.0);
  vec3 ro = cameraPosition;
  vec3 rd = normalize(fp.xyz / fp.w - ro);
  int k = int(floor(bi + 0.5));
  Bld B = loadB(k);
  vec3 Nl = faceNrm(faceF);
  vec2 nw = toWorld2(Nl.xz, B.t5.x, B.t5.y);
  vec3 N = vec3(nw.x, Nl.y, nw.y);
  float ndv = clamp(dot(N, -rd), 0.0, 1.0);
  float fres = 0.25 + 0.75 * pow(1.0 - ndv, 2.0);
  float wgt = clamp(glassK * fres, 0.0, 0.94);
  if (!(uRefl > 0.5 && wgt > uReflMin && !farSkip(tBest))) return false;
  vec3 P = ro + rd * tBest;
  vec3 R = reflect(rd, N);
  ro2 = P + N * 0.05;
  rd2 = R;
  lim = uReflMax > 0.0 ? uReflMax : 1e9;
  return true;
}
#if defined(FP_RGEO_ISL)
void main() {
  vec3 ro2, rd2; float lim;
  if (!reflRay(ro2, rd2, lim)) { gl_FragColor = vec4(-1.0, 1e9, 0.0, 0.0); return; }
  /* ① 海岛地面/水面（原 ISLG） */
  float tTer = 1e9, kG = 0.0; vec3 nTer = vec3(0.0, 1.0, 0.0);
  if (uIslandOn > 0.5) islTraceGround(ro2, rd2, 0.0, lim, tTer, kG, nTer);
  bool hasG = kG > 0.5 && tTer < 1e8 && tTer <= lim;
  float tCur = hasG ? tTer : 1e9;
  /* ② 海岛路网/高架（原 ISLE）；命中地形时同样给 uRoadSink 容差（与主视线 FP_ISL_ELEV 一致，反射里路面也不被地形盖） */
  float tE = 1e9, mE = 0.0; vec3 nE = vec3(0.0, 1.0, 0.0);
  float tLimE = min(lim, tCur);
  bool sinkOK = hasG && kG > 3.5 && kG < 4.5 && rd2.y < -1e-5 && uRoadSink > 0.0;
  if (sinkOK) tLimE = min(lim, tCur + uRoadSink / max(-rd2.y, 1e-4));
  if (uIslandOn > 0.5 && (uIslElevOn > 0.5 || (uRoadMode > 0.5 && (uIslRoadOn > 0.5 || uRoadBridgeOn > 0.5)))) islTraceElev(ro2, rd2, 0.0, tLimE, tE, nE, mE);
  /* [v8] 与主视线同规：容差只给面（面号 <8），侧墙/护栏裙边不许越过更近的地形（免得反射里也冒假墙） */
  float mFaceR = mE - 16.0 * floor(mE / 16.0 + 1e-3);
  if (tE < 1e8 && tE <= lim && (tE < tCur || (sinkOK && tE <= tLimE && mFaceR < 7.5))) gl_FragColor = vec4(4.0, tE, 6.0 + mE * 8.0, islPackNrm(nE));
  else if (hasG && tCur <= lim) gl_FragColor = vec4(4.0, tCur, kG, 0.0);
  else gl_FragColor = vec4(-1.0, 1e9, 0.0, 0.0);
}
#elif defined(FP_RGEO_CITY)
/* A4：反射求交合为一段——原 RGEO_ISL（地形/水面 → 路网）的结果改成本程序内联，不再写 fpRefl0 再读回；
   reflRay 前置也只算一次。结果仍写 fpGeoA（geoFinal 是 fpGeoB，避免反馈环），RSHADE 读它。 */
void main() {
  ivec2 fc = ivec2(gl_FragCoord.xy);
  vec3 ro2, rd2; float lim;
  if (!reflRay(ro2, rd2, lim)) { gl_FragColor = vec4(-1.0, 0.0, 0.0, 0.0); return; }
  /* ① 海岛地面/水面 + ② 路网/高架（原来 RGEO_ISL 全屏一遍的算式，逐行照搬） */
  float tTer = 1e9, kG = 0.0; vec3 nTer = vec3(0.0, 1.0, 0.0);
  if (uIslandOn > 0.5) islTraceGround(ro2, rd2, 0.0, lim, tTer, kG, nTer);
  bool hasG = kG > 0.5 && tTer < 1e8 && tTer <= lim;
  float tCur = hasG ? tTer : 1e9;
  float tE = 1e9, mE = 0.0; vec3 nE = vec3(0.0, 1.0, 0.0);
  float tLimE = min(lim, tCur);
  bool sinkOK = hasG && kG > 3.5 && kG < 4.5 && rd2.y < -1e-5 && uRoadSink > 0.0;
  if (sinkOK) tLimE = min(lim, tCur + uRoadSink / max(-rd2.y, 1e-4));
  if (uIslandOn > 0.5 && (uIslElevOn > 0.5 || (uRoadMode > 0.5 && (uIslRoadOn > 0.5 || uRoadBridgeOn > 0.5)))) islTraceElev(ro2, rd2, 0.0, tLimE, tE, nE, mE);
  /* [v8] 容差只给面（面号 <8），侧墙/护栏裙边不许越过更近的地形（与 FP_ISL_ELEV 同规） */
  float mFaceC = mE - 16.0 * floor(mE / 16.0 + 1e-3);
  bool kindE = tE < 1e8 && tE <= lim && (tE < tCur || (sinkOK && tE <= tLimE && mFaceC < 7.5));
  bool hasIsl = kindE || (hasG && tCur <= lim);
  float iT = hasIsl ? (kindE ? tE : tCur) : 1e9;
  float enc = kindE ? (6.0 + mE * 8.0) : (hasIsl ? kG : 0.0);
  float iSurf = mod(enc, 8.0);
  float iAux = floor((enc - iSurf) / 8.0 + 0.5);
  float iFacePack = kindE ? islPackNrm(nE) : 0.0;
  float tGround = (rd2.y < -1e-5 && ro2.y > 0.0) ? (-ro2.y / rd2.y) : -1.0;
  if (uIslandOn > 0.5) tGround = -1.0;
  float tStop = iT < 1e8 ? min(iT, lim) : (tGround > 0.0 ? min(tGround, lim) : lim);
  Hit H2;
  bool hb = traceCity(ro2, rd2, -1, tStop, false, false, H2);
  float tb = hb ? H2.t : 1e9;
  int sp = hb ? 1 : 0;
  if (tGround > 0.0 && tGround < tb && tGround <= lim) { tb = tGround; sp = 2; }
  if (hasIsl && iSurf > 0.5 && iT < tb && iT <= lim) { tb = iT; sp = 4; }
  if (uShowPlayer > 0.5) {
    vec3 pn2 = vec3(0.0);
    float tp = hitCapsule(ro2, rd2, uPlayer + vec3(0.0, 0.42, 0.0), uPlayer + vec3(0.0, 1.48, 0.0), 0.42, pn2);
    if (tp > 0.0 && tp < tb && tp <= lim) { tb = tp; sp = 3; }
  }
  float bEnc = 0.0, aEnc = 0.0;
  if (sp == 1) {
    vec3 n1 = normalize(H2.nrm);
    float fc1 = abs(n1.x) > 0.5 ? (n1.x > 0.0 ? 0.0 : 1.0)
              : (abs(n1.y) > 0.5 ? (n1.y > 0.0 ? 2.0 : 3.0) : (n1.z > 0.0 ? 4.0 : 5.0));
    bEnc = float(H2.bi) * 8.0 + fc1;
  } else if (sp == 4) {
    bEnc = iSurf + iAux * 8.0;
    aEnc = iSurf > 5.5 ? iFacePack : 0.0;
  }
  gl_FragColor = vec4(float(sp), tb, bEnc, aEnc);
}
#endif
#elif defined(FP_RSHADE)
/* 反射着色 + 与楼皮颜色混合；非楼体像素丢弃 */
void main() {
  ivec2 fc = ivec2(gl_FragCoord.xy);
  vec4 gb = texelFetch(uGeo, fc, 0);
  float bi = gb.r, tBest = gb.g, attF = gb.b, faceF = gb.a;
  if (bi < -0.5) discard;
  vec4 sk = texelFetch(uSkinTex, fc, 0);
  vec3 skinCol = sk.rgb;
  float glassK = sk.a;
  vec4 rf = texelFetch(uRefl0, fc, 0);
  float kind = rf.x;
  vec2 ndc = (gl_FragCoord.xy / uRes) * 2.0 - 1.0;
  vec4 fp = uInvVP * vec4(ndc, 1.0, 1.0);
  vec3 ro = cameraPosition;
  vec3 rd = normalize(fp.xyz / fp.w - ro);
  vec3 reflCol = vec3(0.0);
  float reflWgt = 0.0;
  if (glassK > 0.01) {
    int k = int(floor(bi + 0.5));
    Bld B = loadB(k);
    vec3 Nl = faceNrm(faceF);
    vec2 nw = toWorld2(Nl.xz, B.t5.x, B.t5.y);
    vec3 N = vec3(nw.x, Nl.y, nw.y);
    float ndv = clamp(dot(N, -rd), 0.0, 1.0);
    float fres = 0.25 + 0.75 * pow(1.0 - ndv, 2.0);
    float wgt = clamp(glassK * fres, 0.0, 0.94);
    if (uRefl > 0.5 && wgt > uReflMin && !farSkip(tBest) && kind > -0.5) {
      vec3 P = ro + rd * tBest;
      vec3 R = reflect(rd, N);
      vec3 ro2 = P + N * 0.05;
      vec3 rd2 = R;
      float tb = rf.y;
      int sp = int(floor(kind + 0.5));
      vec3 rc = vec3(0.0);
      if (sp == 0) {
        float h = clamp(rd2.y, 0.0, 1.0);
        vec3 sky = mix(uSkyHorizon, uSkyZenith, pow(h, 0.55));
        float sd = max(dot(rd2, uSunDir), 0.0);
        rc = sky + uSunLight * (pow(sd, 1200.0) * 3.0 + pow(sd, 30.0) * 0.06);
      } else if (sp == 4) {
        float foot = clamp(tb * uPixAng / max(abs(rd2.y), 0.06), 0.01, 80.0);
        float enc = rf.z;
        float surf = mod(enc, 8.0);
        float aux = floor((enc - surf) / 8.0 + 0.5);
        vec3 P2 = ro2 + rd2 * tb;
        vec3 n2;
        if (surf < 4.5) n2 = islNorm(P2.xz);
        else if (surf < 5.5) n2 = vec3(0.0, 1.0, 0.0);
        else n2 = islUnpackNrm(rf.w);
        rc = islShadeHit(surf, aux, ro2, rd2, tb, foot, 1.0, n2);
      } else if (sp == 2) {
        vec3 P2 = ro2 + rd2 * tb;
        float foot = clamp(tb * uPixAng / max(abs(rd2.y), 0.06), 0.01, 80.0);
        rc = groundColor(P2, foot) * (uSunLight * max(uSunDir.y, 0.0) + uHemiSky + uAmb);
      } else if (sp == 3) {
        /* 胶囊法线直接在这里解析算（原来单独一遍全屏 CAPS 只为写这 3 个数，只有胶囊反射像素才用到） */
        vec3 N2 = vec3(0.0);
        hitCapsule(ro2, rd2, uPlayer + vec3(0.0, 0.42, 0.0), uPlayer + vec3(0.0, 1.48, 0.0), 0.42, N2);
        vec3 hemi = mix(uHemiGround, uHemiSky, 0.5 + 0.5 * N2.y);
        rc = vec3(1.0, 0.196, 0.039) * (uSunLight * max(dot(N2, uSunDir), 0.0) + hemi + uAmb);
      } else {
        float bEnc2 = rf.z;
        int k2 = int(floor(bEnc2 / 8.0 + 0.001));
        float fc2 = bEnc2 - float(k2) * 8.0;
        Bld B2 = loadB(k2);
        vec3 P2 = ro2 + rd2 * tb;
        float bx2 = B2.t0.x, bz2 = B2.t0.y, w2 = B2.t0.z, d2 = B2.t0.w;
        float top2 = B2.t1.x, floors2 = B2.t1.y, fh2 = B2.t1.z, G2 = B2.t1.w;
        float seed2 = B2.t2.x, shop2 = B2.t2.y, style2 = B2.t2.z;
        float cc2 = B2.t5.x, ss2 = B2.t5.y;
        vec2 lw2 = toLocal2(P2.xz - vec2(bx2, bz2), cc2, ss2);
        vWorld = P2;
        vLocal = vec3(lw2.x, P2.y - B2.t5.z - B2.t6.x, lw2.y);
        vDim = vec3(w2, top2, d2);
        vA = vec4(seed2, style2, floors2, fh2);
        vB = vec4(G2, shop2, B2.t4.z, B2.t4.w);
        vWall = unpackRGB(B2.t2.w);
        vTrim = unpackRGB(B2.t3.x);
        vRoof = unpackRGB(B2.t3.y);
        vGlass = unpackRGB(B2.t3.z);
        vFrame = unpackRGB(B2.t3.w);
        vBand = unpackRGB(B2.t4.x);
        vSign = unpackRGB(B2.t4.y);
        vFront = -1.0;
        vRot = mat2(cc2, -ss2, ss2, cc2);
        vec3 Nl2 = faceNrm(fc2);
        vec2 nw2 = toWorld2(Nl2.xz, cc2, ss2);
        vec3 N2 = vec3(nw2.x, Nl2.y, nw2.y);
        float rglow = 0.0;
        vec3 c2 = reflectBuilding(Nl2, rglow);
        vec3 hemi = mix(uHemiGround, uHemiSky, 0.5 + 0.5 * N2.y);
        vec3 r2 = c2 * (uSunLight * max(dot(N2, uSunDir), 0.0) + hemi + uAmb);
        rc = r2 + rglow * uGlow * vec3(1.0, 0.95, 0.82);
      }
      reflCol = rc;
      reflWgt = wgt;
    }
  }
  vec3 outc = mix(skinCol, reflCol, reflWgt);
  if (uDbg > 0.5) outc = uDbg < 1.5 ? skinCol : (uDbg < 2.5 ? reflCol : vec3(0.0));
  gl_FragColor = vec4(outc, 1.0);
}
#elif defined(SPLIT_GEO)
/* 第 1 遍（SPLIT_GEO）：只算主视线打到什么，把命中表写进浮点纹理；
   不带楼皮着色函数、不带阴影/反射射线、不带粗求面/复用分支，专哄显卡编译器压小代码。 */
void main() {
  vec2 fragCoord = gl_FragCoord.xy;
  vec2 ndc = (fragCoord / uRes) * 2.0 - 1.0;
  vec4 fp = uInvVP * vec4(ndc, 1.0, 1.0);
  vec3 ro = cameraPosition;
  vec3 rd = normalize(fp.xyz / fp.w - ro);

  float tGround = (rd.y < -1e-5 && ro.y > 0.0) ? (-ro.y / rd.y) : -1.0;
  /* 海岛画法：先算海岛地面/水面/高架的最近命中，把它当楼体求交的远界；老画法还是 y=0 平面 */
  float iSurf = 0.0, iAux = 0.0, tIsl = 1e9;
  vec3 iN = vec3(0.0, 1.0, 0.0);
  if (uIslandOn > 0.5) {
    islTraceAll(ro, rd, 0.0, 1e9, tIsl, iSurf, iN, iAux);
    tGround = -1.0;
  }
  float tStop = tIsl < 1e8 ? tIsl : 1e9;
  Hit H;
  /* 第二档远景 LOD：近处只查 uFarDist 以内；近处没打到、且地面/高架在 uFarDist 之外时，改用街区整块盒求交 */
  bool farB = uFarBlock > 0.5 && tStop > uFarDist;
  float tNear = farB ? min(tStop, uFarDist) : tStop;
  #ifdef GEO_NOATT
  bool hitB = traceCity(ro, rd, -1, tNear, false, false, H);
#else
  bool hitB = traceCity(ro, rd, -1, tNear, true, false, H);
#endif
  if (!hitB && farB) {
    float tBk; vec3 nBk;
    if (traceBlockFar(ro, rd, uFarDist, tStop, tBk, nBk)) { H.t = tBk; H.bi = -7; H.att = -1; H.nrm = nBk; hitB = true; }
  }
  float tBest = hitB ? H.t : 1e9;
  float bi = hitB ? float(H.bi) : -1.0;
  float att = hitB ? float(H.att) : -2.0;
  float face = -1.0;
  vec3 nMain = vec3(0.0);
  if (hitB) {
    vec3 n = normalize(H.nrm);
    nMain = n;
    if (abs(n.x) > 0.5) face = n.x > 0.0 ? 0.0 : 1.0;
    else if (abs(n.y) > 0.5) face = n.y > 0.0 ? 2.0 : 3.0;
    else face = n.z > 0.0 ? 4.0 : 5.0;
  }
  if (tIsl < tBest && tIsl < 1e8) { tBest = tIsl; bi = -iSurf; att = iAux; face = iSurf > 5.5 ? islPackNrm(iN) : -1.0; }
  if (tGround > 0.0 && tGround < tBest) { tBest = tGround; bi = -2.0; att = -2.0; face = -1.0; }
  if (uShowPlayer > 0.5) {
    vec3 pn = vec3(0.0);
    float tp = hitCapsule(ro, rd, uPlayer + vec3(0.0, 0.42, 0.0), uPlayer + vec3(0.0, 1.48, 0.0), 0.42, pn);
    if (tp > 0.0 && tp < tBest) { tBest = tp; bi = -3.0; att = -2.0; face = -1.0; }
  }
  /* 近处立面规则细节：楼体主墙面还在最前面、且距离 < uDetailR 时，再测这格墙自己的小盒（雨棚/立柱/阳台/防盗窗/空调/落水管） */
  if (hitB && bi > -0.5 && att < -0.5 && uDetailOn > 0.5 && tBest < uDetailR) {
    float td; vec3 nd; float dc;
    if (ruleDetail(ro, rd, rayInv(rd), int(bi + 0.5), tBest, nMain, td, nd, dc)) {
      tBest = td; att = dc;
      if (abs(nd.x) > 0.5) face = nd.x > 0.0 ? 0.0 : 1.0;
      else if (abs(nd.y) > 0.5) face = nd.y > 0.0 ? 2.0 : 3.0;
      else face = nd.z > 0.0 ? 4.0 : 5.0;
    }
  }
  gl_FragColor = vec4(bi, tBest, att, face);
}
#elif defined(SPLIT_SHADOW)
/* 第 2 遍（SPLIT_SHADOW）：只读主视线命中表，算每个像素「主光有没有被楼挡住」写一张 0/1 表。
   这一遍不带楼皮/地面/反射代码，只留一条阴影求交；这样着色那一遍就能把阴影求交整段删掉，着色器更小。 */
void main() {
  float sh = 1.0;
  if (uShadowOn > 0.5) {
    vec4 gb = texelFetch(uGeo, ivec2(gl_FragCoord.xy), 0);
    float bi = gb.r;
    /* 第一档远景：命中距离在 uFarDist 之外就不打阴影射线，直接按受光写 1 */
    if ((bi > -0.5 || bi < -1.5) && !farSkip(gb.g)) {
      float tBest = gb.g, attF = gb.b, faceF = gb.a;
      vec2 ndc = (gl_FragCoord.xy / uRes) * 2.0 - 1.0;
      vec4 fp = uInvVP * vec4(ndc, 1.0, 1.0);
      vec3 ro = cameraPosition;
      vec3 rd = normalize(fp.xyz / fp.w - ro);
      vec3 P = ro + rd * tBest;
      vec3 N = vec3(0.0);
      vec3 shO = P;
      int skip = -1;
      bool want = false;
      float ndl = 0.0;
      if (bi < -2.5 && bi > -3.5) {
        vec3 pn = vec3(0.0);
        hitCapsule(ro, rd, uPlayer + vec3(0.0, 0.42, 0.0), uPlayer + vec3(0.0, 1.48, 0.0), 0.42, pn);
        N = pn;
        ndl = max(dot(N, uSunDir), 0.0);
        want = true;
        shO = P + N * 0.05;
      } else if (bi < -6.5) {
        /* 第二档远景街区盒：按面法线算受光（第一档关掉时才走这里） */
        N = faceNrm(faceF);
        ndl = max(dot(N, uSunDir), 0.0);
        want = true;
        shO = P + N * 0.04 + uSunDir * 0.01;
      } else if (bi < -0.5) {
        ndl = max(uSunDir.y, 0.0);
        want = uSunDir.y > 0.02;
        shO = P + vec3(0.0, 0.03, 0.0);
      } else {
        /* 楼体：命中表里存的是楼自身局部法线，按该栋楼的朝向转回世界法线再算受光 */
        int kk = int(floor(bi + 0.5));
        Bld Bs = loadB(kk);
        vec3 Nl = faceNrm(faceF);
        vec2 nwS = toWorld2(Nl.xz, Bs.t5.x, Bs.t5.y);
        N = vec3(nwS.x, Nl.y, nwS.y);
        ndl = max(dot(N, uSunDir), 0.0);
        want = true;
        shO = P + N * 0.04 + uSunDir * 0.01;
        skip = kk;
      }
      if (want && ndl > 0.0 && shadowed(shO, uSunDir, skip)) sh = 0.0;
    }
  }
  gl_FragColor = vec4(sh, 0.0, 0.0, 1.0);
}
#elif defined(SPLIT_SHADE)
/* 第 3 遍（SPLIT_SHADE）：只读命中表+阴影表，算楼皮/地面/胶囊颜色与玻璃反射并输出成片。
   主视线与阴影求交都已挪走，这一遍只剩楼皮着色 + 一条反射视线。 */
void main() {
  vec2 fragCoord = gl_FragCoord.xy;
  vec2 ndc = (fragCoord / uRes) * 2.0 - 1.0;
  vec4 fp = uInvVP * vec4(ndc, 1.0, 1.0);
  vec3 ro = cameraPosition;
  vec3 rd = normalize(fp.xyz / fp.w - ro);

  vec4 gb = texelFetch(uGeo, ivec2(gl_FragCoord.xy), 0);
  float bi = gb.r, tBest = gb.g, attF = gb.b, faceF = gb.a;
  vec3 pn = vec3(0.0);
  if (bi < -2.5 && bi > -3.5) hitCapsule(ro, rd, uPlayer + vec3(0.0, 0.42, 0.0), uPlayer + vec3(0.0, 1.48, 0.0), 0.42, pn);

  vec3 outc;
  vec3 dbgRefl = vec3(0.0);
  vec3 reflCol = vec3(0.0);
  float reflWgt = 0.0;
  vec3 P = ro + rd * tBest;
  vec3 albedo = vec3(0.0);
  vec3 hemi = uHemiSky;
  vec3 glowAdd = vec3(0.0);
  float ndl = 0.0;
#ifndef SPLIT_3PASS
  vec3 shO = P;
  int shSkip = -1;
  bool wantShadow = false;
#endif
  if (bi < -0.5) {
    /* 天空（bi=-1）单独处理，命中表里没有距离 */
    if (bi > -1.5) {
      float h = clamp(rd.y, 0.0, 1.0);
      outc = mix(uSkyHorizon, uSkyZenith, pow(h, 0.55));
      float sd = max(dot(rd, uSunDir), 0.0);
      outc += uSunLight * (pow(sd, 1200.0) * 3.0 + pow(sd, 30.0) * 0.06);
      if (rd.y < 0.0) outc = mix(uSkyHorizon, uFogCol, 0.7);
      if (uDbg > 0.5) outc = vec3(0.0);
      gl_FragColor = vec4(outc, 1.0);
      #include <tonemapping_fragment>
      #include <colorspace_fragment>
      return;
    }
    if (bi < -6.5) {
      /* 第二档远景街区整块盒（bi=-7）：街区平均墙色 + 条纹窗格，按面法线打光，不打反射；阴影由第二遍/单遍口径给 */
      vec3 N = faceNrm(faceF);
      vec3 col = blockFarColor(P, N, tBest);
      float ndlB = max(dot(N, uSunDir), 0.0);
      float shB = 1.0;
      if (uShadowOn > 0.5 && uSunDir.y > 0.02 && !farSkip(tBest)) {
#ifdef SPLIT_3PASS
        shB = texelFetch(uShadowTex, ivec2(gl_FragCoord.xy), 0).r;
#else
        if (shadowed(P + N * 0.04 + uSunDir * 0.01, uSunDir, -1)) shB = 0.0;
#endif
      }
      vec3 hemiB = mix(uHemiGround, uHemiSky, 0.5 + 0.5 * N.y);
      vec3 outp = col * (uSunLight * ndlB * shB + hemiB + uAmb);
      if (uDbg > 0.5) outp = vec3(0.0);
      gl_FragColor = vec4(outp, 1.0);
      #include <tonemapping_fragment>
      #include <colorspace_fragment>
      return;
    }
    if (bi < -3.5) {
      /* 海岛地面（-4 地形 / -5 水面 / -6 高架），阴影与两遍式/三遍式口径一致：只查楼体遮挡 */
      float foot = clamp(tBest * uPixAng / max(abs(rd.y), 0.06), 0.01, 80.0);
      float shI = 1.0;
      if (uShadowOn > 0.5 && uSunDir.y > 0.02 && !farSkip(tBest)) {
#ifdef SPLIT_3PASS
        shI = texelFetch(uShadowTex, ivec2(gl_FragCoord.xy), 0).r;
#else
        if (shadowed(P + vec3(0.0, 0.03, 0.0), uSunDir, -1)) shI = 0.0;
#endif
      }
      outc = islShadeHit(-bi, attF, ro, rd, tBest, foot, shI, islUnpackNrm(faceF));
      if (uDbg > 0.5) outc = vec3(0.0);
      gl_FragColor = vec4(outc, 1.0);
      #include <tonemapping_fragment>
      #include <colorspace_fragment>
      return;
    }
    if (bi < -2.5) {
      /* 胶囊 */
      vec3 N = pn;
      ndl = max(dot(N, uSunDir), 0.0);
#ifndef SPLIT_3PASS
      wantShadow = true;
      shO = P + N * 0.05;
#endif
      hemi = mix(uHemiGround, uHemiSky, 0.5 + 0.5 * N.y);
      albedo = vec3(1.0, 0.196, 0.039);
    } else {
      /* 地面 */
      float foot = clamp(tBest * uPixAng / max(abs(rd.y), 0.06), 0.01, 80.0);
      albedo = groundColor(P, foot);
      ndl = max(uSunDir.y, 0.0);
#ifndef SPLIT_3PASS
      wantShadow = uSunDir.y > 0.02;
      shO = P + vec3(0.0, 0.03, 0.0);
#endif
      hemi = uHemiSky;
    }
  } else {
    int k = int(floor(bi + 0.5));
    int att = int(floor(attF + 0.5));
    Bld B = loadB(k);
    float bx = B.t0.x, bz = B.t0.y, w = B.t0.z, d = B.t0.w;
    float top = B.t1.x, floors = B.t1.y, fh = B.t1.z, G = B.t1.w;
    float seed = B.t2.x, shop = B.t2.y, style = B.t2.z;
    float cc = B.t5.x, ss = B.t5.y;            // 该栋楼朝向（yaw 的 cos/sin）

    vWorld = P;
    vec2 l2 = toLocal2(P.xz - vec2(bx, bz), cc, ss);
    vLocal = vec3(l2.x, P.y - B.t5.z - B.t6.x, l2.y);
    vRot = mat2(cc, -ss, ss, cc);
    vDim = vec3(w, top, d);
    vA = vec4(seed, style, floors, fh);
    vB = vec4(G, shop, B.t4.z, B.t4.w);
    vWall = unpackRGB(B.t2.w);
    vTrim = unpackRGB(B.t3.x);
    vRoof = unpackRGB(B.t3.y);
    vGlass = unpackRGB(B.t3.z);
    vFrame = unpackRGB(B.t3.w);
    vBand = unpackRGB(B.t4.x);
    vSign = unpackRGB(B.t4.y);
    vFront = -1.0;                             // 朝街面是楼的局部 -z 面

    vec3 Nl = faceNrm(faceF);                  // 局部轴对齐法线：楼皮/凸出件/规则小件都用它
    vec3 N = skinWorldN(Nl);                   // 世界法线：光照/反射/阴影用
    float glow = 0.0;
    vec3 col;
    gGlass = 0.0;
    if (att < 0) {
      if (att <= -9) {
        col = shadeRule(att, Nl);
        glow = 0.0;
      } else {
        col = shadeBuildingSurface(Nl, glow);
        col = rulePaintWall(col, Nl, k);
      }
    } else {
      col = shadeAtt(att, Nl);
      if (shop > 0.5) {
        if (att == 0) glow = 0.55;
        else if (att == 1) glow = abs(B.t4.z - uShopKind) < 0.5 ? 0.42 : 0.0;
        else if (att == 2) glow = 0.30;
        else if (att == 3) glow = 0.22;
      }
    }
    float glassK = gGlass;
    if (glassK > 0.01) {
      float ndv = clamp(dot(N, -rd), 0.0, 1.0);
      float fres = 0.25 + 0.75 * pow(1.0 - ndv, 2.0);
      float wgt = clamp(glassK * fres, 0.0, 0.94);
      if (uRefl > 0.5 && wgt > uReflMin && !farSkip(tBest)) {
        vec3 R = reflect(rd, N);
        vec3 rc = secondaryColor(P + N * 0.05, R);
        reflCol = rc;
        reflWgt = wgt;
        dbgRefl = rc;
      }
      gGlass = glassK;
    }
    ndl = max(dot(N, uSunDir), 0.0);
#ifndef SPLIT_3PASS
    wantShadow = true;
    shO = P + N * 0.04 + uSunDir * 0.01;
    shSkip = k;
#endif
    hemi = mix(uHemiGround, uHemiSky, 0.5 + 0.5 * N.y);
    albedo = col;
    glowAdd = glow * uGlow * vec3(1.0, 0.95, 0.82);
  }

#ifdef SPLIT_3PASS
  /* 三遍式：阴影已由第 2 遍算好写表，这里只查表 */
  float sh = 1.0;
  if (uShadowOn > 0.5) sh = texelFetch(uShadowTex, ivec2(gl_FragCoord.xy), 0).r;
#else
  /* 两遍式：三类表面的阴影都收拢到这唯一一处调用，免得同一份城市求交被编译器复制三遍 */
  float sh = 1.0;
  if (uShadowOn > 0.5 && wantShadow && ndl > 0.0 && !farSkip(tBest)) {
    if (shadowed(shO, uSunDir, shSkip)) sh = 0.0;
  }
#endif
  vec3 light = uSunLight * ndl * sh + hemi + uAmb;
  outc = mix(albedo * light, reflCol, reflWgt) + glowAdd;

  if (uDbg > 0.5) {
    if (uDbg < 1.5) outc = vec3(gGlass);
    else if (uDbg < 2.5) outc = dbgRefl;
    else outc = vec3(0.0);
  }
  gl_FragColor = vec4(outc, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
#else
void main() {
  vec2 fragCoord = gl_FragCoord.xy;
  if (uPassMode > 0.5) fragCoord = clamp(gl_FragCoord.xy * uCoarseScale, vec2(0.5), uRes - vec2(0.5));
  vec2 ndc = (fragCoord / uRes) * 2.0 - 1.0;
  vec4 fp = uInvVP * vec4(ndc, 1.0, 1.0);
  vec3 ro = cameraPosition;
  vec3 rd = normalize(fp.xyz / fp.w - ro);

  /* 先算地面交点：楼再远也不可能在打到地面之后 —— 拿它当主视线的求交终点，远处视线不白跑。
     海岛画法下改算海岛地面/水面/高架，同样拿最近命中当楼体求交终点。 */
  float tGround = (rd.y < -1e-5 && ro.y > 0.0) ? (-ro.y / rd.y) : -1.0;
  float iSurf = 0.0, iAux = 0.0, tIsl = 1e9;
  vec3 iN = vec3(0.0, 1.0, 0.0);
  if (uIslandOn > 0.5) {
    islTraceAll(ro, rd, 0.0, 1e9, tIsl, iSurf, iN, iAux);
    tGround = -1.0;
  }
  float tCap = tIsl < 1e8 ? tIsl : 1e9;
  Hit H;
  H.t = 1e9; H.bi = -1; H.att = -1; H.nrm = vec3(0.0);
  bool hitB = false;
  float tBest = 1e9;
  int surf = 0;   // 0 天空 / 1 楼 / 2 老地面 / 3 胶囊 / 4 地形 / 5 水面 / 6 高架
  bool coarseDone = false;

  /* 粗求面 + 细着色：只读粗像素记下的「哪栋楼哪张面」，细像素自己跟这张平面精确求交；
     粗像素九宫格只要有一格不同（轮廓边）或者求交点跑出面边界，就退回完整主视线。 */
  if (uCoarseOn > 0.5) {
    ivec2 csz = ivec2(uCoarseRes);
    ivec2 cc = ivec2(floor(gl_FragCoord.xy / uCoarseScale));
    if (cc.x >= 0 && cc.y >= 0 && cc.x < csz.x && cc.y < csz.y) {
      vec4 c0 = texelFetch(uCoarseTex, cc, 0);
      /* 粗图是 8 位三通道：楼号（+3 抬成非负，17 位）+ 面号（3 位）塞进 24 位，比浮点粗图省 4 倍带宽 */
      ivec3 q0 = ivec3(floor(c0.rgb * 255.0 + 0.5));
      int cid = int(q0.x | (q0.y << 8) | ((q0.z & 1) << 16)) - 3;
      int cface = q0.z >> 1;
      bool sameCell = cid != -3 && uCoarseDbg < 1.5;
      if (sameCell && uCoarseDbg < 0.5) {
        for (int oy = -1; oy < uLoopNb; oy++) {
          for (int ox = -1; ox < uLoopNb; ox++) {
            if (ox == 0 && oy == 0) continue;
            ivec2 nc = cc + ivec2(ox, oy);
            if (nc.x < 0 || nc.y < 0 || nc.x >= csz.x || nc.y >= csz.y) continue;
            vec3 cn = texelFetch(uCoarseTex, nc, 0).rgb;
            if (any(greaterThan(abs(cn - c0.rgb), vec3(0.51 / 255.0)))) sameCell = false;
          }
        }
      }
      if (sameCell) {
        if (cid == -1) {
          /* 第二档远景开着时 1 km 外的天空可能站着街区盒，不能信粗图的“天空”，退回重算 */
          if (uFarBlock < 0.5) { surf = 0; coarseDone = true; }
        } else if (cid == -2) {
          if (tGround > 0.0 && (uFarBlock < 0.5 || tGround <= uFarDist)) { tBest = tGround; surf = 2; coarseDone = true; }
        } else if (cid >= 0) {
          /* 粗像素记下的是楼的局部面号：换到那栋楼的局部坐标里跟平面精确求交，再用局部法线填 H.nrm */
          Bld B = loadB(cid);
          float bw = B.t0.z, bd = B.t0.w, btop = B.t1.x + B.t6.x, bcc = B.t5.x, bss = B.t5.y, bbase = B.t5.z;
          vec2 lr2 = toLocal2(ro.xz - B.t0.xy, bcc, bss);
          vec2 ld2 = toLocal2(rd.xz, bcc, bss);
          vec3 lro = vec3(lr2.x, ro.y - bbase, lr2.y), lrd = vec3(ld2.x, rd.y, ld2.y);
          vec3 N = vec3(0.0);
          float tt = -1.0;
          bool ok = true;
          if (cface == 0) { if (lrd.x < -1e-6) { tt = (bw * 0.5 - lro.x) / lrd.x; N = vec3(1.0, 0.0, 0.0); } else ok = false; }
          else if (cface == 1) { if (lrd.x > 1e-6) { tt = (-bw * 0.5 - lro.x) / lrd.x; N = vec3(-1.0, 0.0, 0.0); } else ok = false; }
          else if (cface == 2) { if (lrd.z < -1e-6) { tt = (bd * 0.5 - lro.z) / lrd.z; N = vec3(0.0, 0.0, 1.0); } else ok = false; }
          else if (cface == 3) { if (lrd.z > 1e-6) { tt = (-bd * 0.5 - lro.z) / lrd.z; N = vec3(0.0, 0.0, -1.0); } else ok = false; }
          else if (cface == 4) { if (lrd.y < -1e-6) { tt = (btop - lro.y) / lrd.y; N = vec3(0.0, 1.0, 0.0); } else ok = false; }
          else ok = false;
          if (ok && tt > 0.0) {
            vec3 Pc = lro + lrd * tt;
            const float E = 2e-3;
            if (N.y > 0.5) {
              if (abs(Pc.x) > bw * 0.5 + E || abs(Pc.z) > bd * 0.5 + E) ok = false;
            } else {
              if (Pc.y < -E || Pc.y > btop + E) ok = false;
              if (abs(N.x) > 0.5) { if (abs(Pc.z) > bd * 0.5 + E) ok = false; }
              else { if (abs(Pc.x) > bw * 0.5 + E) ok = false; }
            }
            if (ok) {
              H.t = tt; H.bi = cid; H.att = -1; H.nrm = N;
              hitB = true; tBest = tt; surf = 1; coarseDone = true;
            }
          }
        }
      }
    }
  }

  if (!coarseDone) {
    /* 第二档远景 LOD：近处只查 uFarDist 以内；近处没打到且地面/高架在 uFarDist 之外 → 街区整块盒 */
    bool farB = uFarBlock > 0.5 && tCap > uFarDist;
    hitB = traceCity(ro, rd, -1, farB ? min(tCap, uFarDist) : tCap, true, false, H);
    tBest = hitB ? H.t : 1e9;
    surf = hitB ? 1 : 0;
    if (!hitB && farB) {
      float tBk; vec3 nBk;
      if (traceBlockFar(ro, rd, uFarDist, tCap, tBk, nBk)) {
        H.t = tBk; H.bi = -7; H.att = -1; H.nrm = nBk;
        hitB = true; tBest = tBk; surf = 7;
      }
    }
    if (tIsl < tBest && tIsl < 1e8) { tBest = tIsl; surf = int(iSurf + 0.5); coarseDone = false; }
    if (tGround > 0.0 && tGround < tBest) { tBest = tGround; surf = 2; }
  }

  vec3 pn = vec3(0.0);
  if (uShowPlayer > 0.5) {
    float tp = hitCapsule(ro, rd, uPlayer + vec3(0.0, 0.42, 0.0), uPlayer + vec3(0.0, 1.48, 0.0), 0.42, pn);
    if (tp > 0.0 && tp < tBest) { tBest = tp; surf = 3; coarseDone = false; }
  }

  /* 粗像素通道：只输出「看到什么」（-1 天空 / -2 地面 / 楼号+面号 / -3 退回），不着色 */
  if (uPassMode > 0.5) {
    float cid = -3.0, cf = 0.0, ct = 0.0;
    if (surf == 0) {
      cid = -1.0;
    } else if (surf == 2) {
      cid = -2.0; ct = tBest;
    } else if (surf >= 4) {
      cid = -3.0;   // 海岛地面/水面/高架不进粗图（细像素自己重算，保证不出错）
    } else if (surf == 1 && H.att < 0) {
      cid = float(H.bi); ct = tBest;
      vec3 n = normalize(H.nrm);
      if (abs(n.x) > 0.5) cf = n.x > 0.0 ? 0.0 : 1.0;
      else if (abs(n.z) > 0.5) cf = n.z > 0.0 ? 2.0 : 3.0;
      else cf = 4.0;
    }
    int iid = int(cid + 3.0);
    vec3 packed = vec3(float(iid & 255), float((iid >> 8) & 255), float((((iid >> 16) & 1) | ((int(cf) & 7) << 1)))) / 255.0;
    gl_FragColor = vec4(packed, 1.0);
    return;
  }
  if (uCoarseOn > 0.5 && uReuseMask > 0.5) {
    float m = (coarseDone && surf != 3) ? 1.0 : 0.0;
    gl_FragColor = vec4(vec3(m), 1.0);
    return;
  }

  vec3 outc;
  vec3 dbgRefl = vec3(0.0);
  if (surf == 0) {
    float h = clamp(rd.y, 0.0, 1.0);
    outc = mix(uSkyHorizon, uSkyZenith, pow(h, 0.55));
    float sd = max(dot(rd, uSunDir), 0.0);
    outc += uSunLight * (pow(sd, 1200.0) * 3.0 + pow(sd, 30.0) * 0.06);
    if (rd.y < 0.0) outc = mix(uSkyHorizon, uFogCol, 0.7);
    if (uDbg > 0.5) outc = vec3(0.0);
#ifdef REUSE_PASS
    pc_state = vec4(0.0, 0.0, 0.0, -1.0);
    if (uReuseMask > 0.5) { gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0); return; }
#endif
    gl_FragColor = vec4(outc, 1.0);
    #ifndef REUSE_PASS
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    #endif
    return;
  }

  vec3 P = ro + rd * tBest;

  /* 分析用：只跑到主视线命中就返回（看主视线求交本身占多少） */
  if (uDbg > 9.5) {
    vec3 dc = surf == 1 ? vec3(0.55) : (surf == 2 ? vec3(0.28) : vec3(0.08));
    gl_FragColor = vec4(dc, 1.0);
#ifdef REUSE_PASS
    pc_state = vec4(P, uEpoch);
#endif
    return;
  }

#ifdef REUSE_PASS
  /* 静态答案复用：城市是静的、光没到下一个时间刻度时，这个世界点的答案没变。
     上一帧屏幕里算过它的话，直接把上一帧答案搬过来，跳过着色 + 阴影 + 反射。 */
  float reused = 0.0;
  ivec2 reusePc = ivec2(0);
  bool showReuse = uReuseMask > 0.5;
  if (uHasPrev > 0.5 && (uDbg < 0.5 || showReuse) && surf != 0) {
    vec4 clip = uPrevVP * vec4(P, 1.0);
    if (clip.w > 1e-4) {
      vec2 puv = (clip.xy / clip.w) * 0.5 + 0.5;
      if (puv.x >= 0.0 && puv.x < 1.0 && puv.y >= 0.0 && puv.y < 1.0) {
        ivec2 pc = ivec2(puv * uPrevRes);
        if (pc.x >= 0 && pc.y >= 0 && pc.x < int(uPrevRes.x) && pc.y < int(uPrevRes.y)) {
          vec4 ps = texelFetch(uPrevState, pc, 0);
          if (abs(ps.w - uEpoch) < 0.5) {
            float tol = max(0.03, tBest * uPixAng * 2.5);
            if (distance(ps.xyz, P) <= tol) { reused = 1.0; reusePc = pc; }
          }
        }
      }
    }
  }
  if (showReuse) {
    gl_FragColor = vec4(vec3(reused), 1.0);
    pc_state = vec4(P, -1.0);
    return;
  }
  if (reused > 0.5) {
    gl_FragColor = vec4(texelFetch(uPrevColor, reusePc, 0).rgb, 1.0);
    pc_state = vec4(P, uEpoch);
    return;
  }
#endif

  if (surf == 7) {
    /* 第二档远景街区整块盒：街区平均墙色 + 条纹窗格，按面法线打光，不打反射 */
    vec3 N = normalize(H.nrm);
    vec3 col = blockFarColor(P, N, tBest);
    float ndl = max(dot(N, uSunDir), 0.0);
    float sh = 1.0;
    if (uShadowOn > 0.5 && ndl > 0.0 && !farSkip(tBest)) {
      if (shadowed(P + N * 0.04 + uSunDir * 0.01, uSunDir, -1)) sh = 0.0;
    }
    vec3 hemi = mix(uHemiGround, uHemiSky, 0.5 + 0.5 * N.y);
    outc = col * (uSunLight * ndl * sh + hemi + uAmb);
  } else if (surf >= 4) {
    float foot = clamp(tBest * uPixAng / max(abs(rd.y), 0.06), 0.01, 80.0);
    float sh = 1.0;
    if (uShadowOn > 0.5 && uSunDir.y > 0.02 && !farSkip(tBest)) {
      if (shadowed(P + vec3(0.0, 0.03, 0.0), uSunDir, -1)) sh = 0.0;
    }
    outc = islShadeHit(float(surf), iAux, ro, rd, tBest, foot, sh, iN);
  } else if (surf == 2) {
    float foot = clamp(tBest * uPixAng / max(abs(rd.y), 0.06), 0.01, 80.0);
    vec3 col = groundColor(P, foot);
    float sh = 1.0;
    if (uShadowOn > 0.5 && uSunDir.y > 0.02 && !farSkip(tBest)) {
      if (shadowed(P + vec3(0.0, 0.03, 0.0), uSunDir, -1)) sh = 0.0;
    }
    vec3 light = uSunLight * max(uSunDir.y, 0.0) * sh + uHemiSky + uAmb;
    outc = col * light;
  } else if (surf == 3) {
    vec3 N = pn;
    float ndl = max(dot(N, uSunDir), 0.0);
    float sh = 1.0;
    if (uShadowOn > 0.5 && ndl > 0.0 && !farSkip(tBest)) {
      if (shadowed(P + N * 0.05, uSunDir, -1)) sh = 0.0;
    }
    vec3 hemi = mix(uHemiGround, uHemiSky, 0.5 + 0.5 * N.y);
    vec3 light = uSunLight * ndl * sh + hemi + uAmb;
    outc = vec3(1.0, 0.196, 0.039) * light;
  } else {
    int k = H.bi;
    Bld B = loadB(k);
    float bx = B.t0.x, bz = B.t0.y, w = B.t0.z, d = B.t0.w;
    float top = B.t1.x, floors = B.t1.y, fh = B.t1.z, G = B.t1.w;
    float seed = B.t2.x, shop = B.t2.y, style = B.t2.z;
    float cc = B.t5.x, ss = B.t5.y;

    vWorld = P;
    vec2 l2 = toLocal2(P.xz - vec2(bx, bz), cc, ss);
    vLocal = vec3(l2.x, P.y - B.t5.z - B.t6.x, l2.y);
    vRot = mat2(cc, -ss, ss, cc);
    vDim = vec3(w, top, d);
    vA = vec4(seed, style, floors, fh);
    vB = vec4(G, shop, B.t4.z, B.t4.w);
    vWall = unpackRGB(B.t2.w);
    vTrim = unpackRGB(B.t3.x);
    vRoof = unpackRGB(B.t3.y);
    vGlass = unpackRGB(B.t3.z);
    vFrame = unpackRGB(B.t3.w);
    vBand = unpackRGB(B.t4.x);
    vSign = unpackRGB(B.t4.y);
    vFront = -1.0;

    vec3 Nl = normalize(H.nrm);                   // 局部轴对齐法线（粗图还原的分支也走这里）
    vec3 N = skinWorldN(Nl);
    float glow = 0.0;
    vec3 col;
    gGlass = 0.0;
    if (H.att < 0) {
      if (H.att <= -9) col = shadeRule(H.att, Nl);
      else col = shadeBuildingSurface(Nl, glow);
    } else {
      col = shadeAtt(H.att, Nl);
      if (shop > 0.5) {
        if (H.att == 0) glow = 0.55;
        else if (H.att == 1) glow = abs(B.t4.z - uShopKind) < 0.5 ? 0.42 : 0.0;
        else if (H.att == 2) glow = 0.30;
        else if (H.att == 3) glow = 0.22;
      }
    }

    /* 玻璃环境反射：撞在玻璃上就朝镜面方向再打一条视线，把映出来的城叠上去。
       反射率按菲涅尔：正对约一成、越斜越亮（掠射接近镜子）。
       uReflMin 是分析用的门槛：反射权重低于它就不打这条反射视线。 */
    float glassK = gGlass;
    vec3 reflCol = vec3(0.0);
    float reflWgt = 0.0;
    if (glassK > 0.01) {
      float ndv = clamp(dot(N, -rd), 0.0, 1.0);
      float fres = 0.25 + 0.75 * pow(1.0 - ndv, 2.0);
      float wgt = clamp(glassK * fres, 0.0, 0.94);
      if (uRefl > 0.5 && wgt > uReflMin && !farSkip(tBest)) {
        vec3 R = reflect(rd, N);
        vec3 rc = secondaryColor(P + N * 0.05, R);
        reflCol = rc;
        reflWgt = wgt;
        dbgRefl = rc;
      }
      gGlass = glassK;
    }

    /* 阴影只对着光的面算（背光面本来就黑，不用查遮挡） */
    float ndl = max(dot(N, uSunDir), 0.0);
    float sh = 1.0;
    if (uShadowOn > 0.5 && ndl > 0.0 && !farSkip(tBest)) {
      if (shadowed(P + N * 0.04 + uSunDir * 0.01, uSunDir, k)) sh = 0.0;
    }
    vec3 hemi = mix(uHemiGround, uHemiSky, 0.5 + 0.5 * N.y);
    vec3 light = uSunLight * ndl * sh + hemi + uAmb;
    outc = mix(col * light, reflCol, reflWgt) + glow * uGlow * vec3(1.0, 0.95, 0.82);
  }

  if (uDbg > 0.5) {
    if (uDbg < 1.5) outc = vec3(gGlass);
    else if (uDbg < 2.5) outc = dbgRefl;
    else outc = vec3(0.0);
  }
  gl_FragColor = vec4(outc, 1.0);
  #ifndef REUSE_PASS
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  #endif
#ifdef REUSE_PASS
  pc_state = vec4(P, uEpoch);
#endif
}
#endif
`;

/* ============================================================ 模块 */

/* 立面规则特征位（与 shader 的 RF_* 一致） */
const RF = { BAL: 1, CAGE: 2, AC: 4, TANK: 8, CLOTH: 16, CONC: 32, COLS: 64, PIPE: 128 };

/* 规则特征底子：楼型 → 各条目出现概率；每栋楼再用种子掷骰子（同一套规则、每栋开/关不同）。
   bal 阳台 / cage 防盗窗 / ac 每窗空调 / tank 屋顶水塔 / cloth|conc 布雨棚|混凝土雨棚（二选一）/
   cols 门廊立柱（只有混凝土雨棚才可能带）/ pipe 落水管 / cut 防盗窗「高层不装」的概率（装上到某层为止）。 */
const RULE_BASE = {
  tenement:   { bal: 0.16, cage: 0.85, ac: 0.70, tank: 0.55, cloth: 0.58, conc: 0.12, cols: 0.10, pipe: 0.90, cut: 0.35 },
  stonehouse: { bal: 0.00, cage: 0.20, ac: 0.30, tank: 0.28, cloth: 0.35, conc: 0.15, cols: 0.12, pipe: 0.20, cut: 0.30 },
  shack:      { bal: 0.00, cage: 0.12, ac: 0.18, tank: 0.14, cloth: 0.00, conc: 0.00, cols: 0.00, pipe: 0.00, cut: 0.40 },
  house:      { bal: 0.25, cage: 0.28, ac: 0.45, tank: 0.34, cloth: 0.20, conc: 0.58, cols: 0.48, pipe: 0.85, cut: 0.22 },
  rowhouse:   { bal: 0.32, cage: 0.55, ac: 0.55, tank: 0.42, cloth: 0.36, conc: 0.36, cols: 0.28, pipe: 0.88, cut: 0.42 },
  mansion:    { bal: 0.46, cage: 0.06, ac: 0.32, tank: 0.12, cloth: 0.10, conc: 0.72, cols: 0.68, pipe: 0.90, cut: 0.20 },
  apartment:  { bal: 0.72, cage: 0.45, ac: 0.75, tank: 0.62, cloth: 0.15, conc: 0.75, cols: 0.55, pipe: 0.95, cut: 0.45 },
};
function ruleFeature(kind, seed, floors) {
  const P = RULE_BASE[kind];
  if (!P) return [0, 0];
  const r = (i) => hash11js(seed * (37.1 + i * 13.7) + i * 5.3 + 1.7);
  let flags = 0, cageTo = 0;
  if (r(1) < P.bal) flags |= RF.BAL;
  const ar = r(2);
  if (ar < P.cloth) flags |= RF.CLOTH;
  else if (ar < P.cloth + P.conc) flags |= RF.CONC;
  if ((flags & RF.CONC) && r(3) < P.cols) flags |= RF.COLS;
  if (r(4) < P.cage) {
    const cut = r(5) < P.cut ? (r(6) < 0.55 ? 1 : 2) : 0;
    cageTo = floors - 2 - cut;
    if (cageTo >= 0) flags |= RF.CAGE; else cageTo = 0;
  }
  if (r(7) < P.pipe) flags |= RF.PIPE;
  if (r(8) < P.tank) flags |= RF.TANK;
  return [flags, cageTo];
}

/* 凸出件盒子预计算（CPU 一次算好，显卡只读表）：公式与着色器 attBox 一一对应。
   每盒 8 个 float（2 个 RGBA32F 纹素）：t0=(xmin,ymin,zmin,xmax)，t1=(ymax,zmax,0,0)。
   坐标全在楼自身局部系：原点楼心、朝街面是局部 -z 面（front = -1），与着色器 traceCity / shadeAtt 同一套。
   返回该楼的凸出件个数：商业楼 6 个（街铺 8 个）、非商业楼最多 1 个（带规则水塔时，占通道 0）。 */
const _f32 = Math.fround;
function hash11js(p) {
  p = _f32(_f32(p) * _f32(0.1031));
  p -= Math.floor(p);
  p = _f32(p * _f32(p + _f32(33.33)));
  p = _f32(p * _f32(p + p));
  return p - Math.floor(p);
}
const SHOP_DOOR_HD = { shophouse: 2.42, convenience: 2.30, fastfood: 2.45, bar: 2.40, bistro: 2.40, office: 2.85, hotel: 3.00, supermarket: 2.60, landmark: 2.90, cbd: 3.00 };
const SHOP_LOBBY = { office: 1, hotel: 1, landmark: 1, cbd: 1 };
const FVS = 1.2;   // 与 city-view.js 的 FVS / facade-spec.js 的 VS 同一口径：竖向设计米制 ×1.2

function fillAttBoxes(plan, k, top, out, boxBase, flags) {
  const K = KINDS[plan.kindIdx[k]];
  const w = plan.w[k], d = plan.d[k];
  const G = plan.groundH[k], seed = plan.bseed[k], plinth = plan.plinth[k];
  const front = -1;
  const faceZ = front * d * 0.5;
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const isSH = K.kind === 'shophouse';
  const boxes = [];
  const put = (u0, u1, y0, y1, zA, zB) => {
    boxes.push([u0, y0, Math.min(zA, zB), u1, y1, Math.max(zA, zB)]);
  };
  if (!K.shop) {
    /* 住宅规则水塔：放在屋顶靠前脸那条带里（roofOnly 粗筛带内）；y 原点 = 立面基准 yRef，top = 屋面顶 */
    if (flags & RF.TANK) {
      const tx = (hash11js(seed * 53.0 + 7.0) - 0.5) * Math.max(0, w - 2.6);
      const tz = faceZ - front * (1.45 + 0.25 * hash11js(seed * 29.0 + 2.0));
      boxes.push([tx - 0.78, top, tz - 0.78, tx + 0.78, top + 1.6, tz + 0.78]);
    }
  } else {
    const isLobby = !!SHOP_LOBBY[K.kind];
    const doorWD = isSH ? 1.15 : (SHOP_DOOR_HD[K.kind] ? ({
      convenience: 1.00, fastfood: 1.50, bar: 1.00, bistro: 1.00, office: 1.80, hotel: 2.00, supermarket: 1.60, landmark: 1.80, cbd: 1.80,
    }[K.kind] || 1.00) : 1.00);
    const doorHD = SHOP_DOOR_HD[K.kind] || 2.42;
    const doorW = doorWD, doorH = doorHD * FVS;
    const signH = clamp(0.22 * (G / FVS), 0.55, 1.05) * FVS;
    const gy0 = plinth;
    const doorT = gy0 + doorH;
    const awH = isLobby ? 0 : 0.26 * FVS;
    const gy1 = Math.max(doorT + 0.06 * FVS, G - 0.08 * FVS - signH - awH);
    const fascia0 = gy1 + awH + 0.04 * FVS;
    const fascia1 = G - 0.08 * FVS;
    const vs0 = Math.max(0.55 * FVS, plinth + 0.35 * FVS);
    const vs1 = Math.min(fascia1 - 0.12 * FVS, vs0 + 1.55 * FVS);
    let glassX, glassW, doorX;
    if (isSH) {
      const sw = clamp(w - 3.2, 4.2, 11.0);
      const sx = -0.4;
      const sgx0 = -w * 0.5 + 0.8, sgx1 = w * 0.5 - 0.8;
      const sglassW = Math.max(2.0, sgx1 - sgx0);
      const sglassX = (sgx0 + Math.max(sgx1, sgx0 + 2.0)) * 0.5;
      doorX = clamp(w * 0.5 - 1.5, -w * 0.5 + 0.7, w * 0.5 - 0.7);
      /* 0 雨棚 */
      put(sx - (sw - 0.4) * 0.5, sx + (sw - 0.4) * 0.5, gy1 + 0.05 * FVS, gy1 + 0.27 * FVS, faceZ, faceZ + front * 1.35);
      /* 1 招牌板（与壁面招牌带同一高度带） */
      put(sx - sw * 0.5 + 0.15, sx + sw * 0.5 - 0.15, fascia0 + 0.06 * FVS, fascia1 - 0.06 * FVS, faceZ, faceZ + front * 0.18);
      /* 2 挑出竖招 */
      const cxp = w * 0.5 - 0.75;
      put(cxp - 0.17, cxp + 0.17, vs0, vs1, faceZ, faceZ + front * 1.0);
      /* 3 屋顶广告牌，4 屋顶空调箱 */
      const hw3 = Math.min(w * 0.5, 4.5) * 0.5;
      put(-hw3 + 0.3, hw3 + 0.3, top, top + 1.2, faceZ - front * 0.95, faceZ - front * 0.78);
      const cxr = (hash11js(seed * 53.0 + 7.0) - 0.5) * Math.max(0.0, w - 2.4);
      const zc = front * (d * 0.5 - 2.0);
      put(cxr - 0.55, cxr + 0.55, top, top + 0.7, zc - 0.4, zc + 0.4);
      /* 5 店门台阶；6/7 石材包角 */
      put(doorX - doorW * 0.5 - 0.35, doorX + doorW * 0.5 + 0.35, 0.0, 0.18, faceZ, faceZ + front * 0.5);
      put(w * 0.5 - 0.5, w * 0.5, 0.0, G, faceZ, faceZ + front * 0.2);
      put(-w * 0.5, -w * 0.5 + 0.5, 0.0, G, faceZ, faceZ + front * 0.2);
      glassX = sglassX; glassW = sglassW;
      void glassX; void glassW;
    } else {
      const gx0 = -w * 0.5 + 0.8;
      const gx1 = w * 0.5 - 0.8;
      glassW = Math.max(2.0, gx1 - gx0);
      glassX = (gx0 + Math.max(gx1, gx0 + 2.0)) * 0.5;
      doorX = isLobby ? glassX : clamp(glassX + glassW * 0.26, gx0 + doorW * 0.5 + 0.16, gx1 - doorW * 0.5 - 0.16);
      /* 0 雨棚（大堂不挂条纹篷：放一个藏在墙里的退化盒占位，保持 6 个凸出件编号不变） */
      if (!isLobby) put(glassX - glassW * 0.41, glassX + glassW * 0.41, gy1 + 0.05 * FVS, gy1 + 0.27 * FVS, faceZ, faceZ + front * 0.85);
      else put(0.0, 0.001, 1.0, 1.001, faceZ - front * 0.06, faceZ - front * 0.05);
      /* 1 招牌板 / 灯箱 */
      const hw0 = (glassW - 0.1) * 0.5;
      put(glassX - hw0, glassX + hw0, fascia0 + 0.06 * FVS, fascia1 - 0.06 * FVS, faceZ, faceZ + front * 0.18);
      /* 2 挑出竖招 */
      put(w * 0.5 - 0.67, w * 0.5 - 0.17, vs0, vs1, faceZ, faceZ + front * 0.45);
      /* 3 屋顶广告牌，4 屋顶空调箱 */
      const hw3 = Math.min(w * 0.5, 3.0) * 0.5;
      put(-hw3, hw3, top, top + 0.85, faceZ - front * 0.72, faceZ - front * 0.58);
      const cxr = (hash11js(seed * 53.0 + 7.0) - 0.5) * Math.max(0.0, w - 2.4);
      const zc = front * (d * 0.5 - 1.5);
      put(cxr - 0.55, cxr + 0.55, top, top + 0.7, zc - 0.4, zc + 0.4);
      /* 5 店门台阶 */
      put(doorX - doorW * 0.5 - 0.35, doorX + doorW * 0.5 + 0.35, 0.0, 0.45, faceZ, faceZ + front * 0.99);
    }
  }
  for (let i = 0; i < boxes.length; i++) {
    const b = boxes[i];
    const o = (boxBase + i) * 8;
    out[o] = b[0]; out[o + 1] = b[1]; out[o + 2] = b[2]; out[o + 3] = b[3];
    out[o + 4] = b[4]; out[o + 5] = b[5]; out[o + 6] = 0; out[o + 7] = 0;
  }
  return boxes.length;
}

export function createRayCity(view) {
  const { renderer, scene } = view;
  const U = {
    uBuild: { value: null },
    uBlock: { value: null },
    uBldRef: { value: null },
    uBldRefW: { value: 512 },
    uAccel: { value: null },
    uAttTex: { value: null },
    uFeatTex: { value: null },
    uFeatW: { value: 1024 },
    uDetailOn: { value: 1 },
    uDetailR: { value: 200 },
    uAccelH: { value:200 },
    uAccelOn: { value: 1 },
    uAttBound: { value: 1 },
    uCullPack: { value: 1 },
    uGeo: { value: null },
    uShadowTex: { value: null },
    uSkinTex: { value: null },
    uRefl0: { value: null },
    uRefl1: { value: null },
    uRgeoMode: { value: 0 },
    uTexW: { value: 1024 },
    uNx: { value: 1 },
    uNz: { value: 1 },
    uHalf: { value: 0 },
    uPitchX: { value: PITCH_X },
    uPitchZ: { value: PITCH_Z },
    uStX: { value: ST_X },
    uStZ: { value: ST_Z },
    uBlockW: { value: BLOCK_W },
    uBlockD: { value: BLOCK_D },
    uInvVP: { value: new THREE.Matrix4() },
    uRes: { value: new THREE.Vector2(1, 1) },
    uPixAng: { value: 0.001 },
    uSunDir: { value: new THREE.Vector3(0.45, 0.78, 0.36).normalize() },
    uSunLight: { value: new THREE.Color(0, 0, 0) },
    uHemiSky: { value: new THREE.Color(0, 0, 0) },
    uHemiGround: { value: new THREE.Color(0, 0, 0) },
    uAmb: { value: new THREE.Color(0, 0, 0) },
    uFogCol: { value: new THREE.Color(SKY_HORIZON) },
    uAA: { value: 1 },
    uSkin: { value: 1 },
    uShopKind: { value: SHOP_KIND_IDX },
    uBase: { value: new THREE.Color(0x4a4a46) },
    uCoping: { value: new THREE.Color(0xd8d4cc) },
    uPaving: { value: new THREE.Color(0x3e3c3a) },
    uAsphalt: { value: new THREE.Color(0x33363c) },
    uPave: { value: new THREE.Color(0x8d8a83) },
    uLine: { value: new THREE.Color(0xd9d6cc) },
    uSkyHorizon: { value: new THREE.Color(SKY_HORIZON) },
    uSkyZenith: { value: new THREE.Color(SKY_ZENITH) },
    uGlow: { value: 1 },
    uShadowOn: { value: 1 },
    uRefl: { value: 1 },
    uShadowMax: { value: 450 },
    uReflMax: { value: 300 },
    uReflMin: { value: 0 },
    uDbg: { value: 0 },
    uReuseMask: { value: 0 },
    uCoarseOn: { value: 0 },
    uCoarseTex: { value: null },
    uCoarseRes: { value: new THREE.Vector2(1, 1) },
    uCoarseScale: { value: 2 },
    uPassMode: { value: 0 },
    uCoarseDbg: { value: 0 },
    /* 循环上界（与着色器里的同名 uniform 对应，值 = 原来的字面常数；用 uniform 只为阻止编译器展开循环、缩短编译时间） */
    uLoopStep: { value: 256 },
    uLoopRoad: { value: 512 },
    uLoopRefs: { value: 192 },
    uLoopPoly: { value: 80 },
    uLoopMarch: { value: 58 },
    uLoop64: { value: 64 },
    uLoop32: { value: 32 },
    uLoop16: { value: 16 },
    uLoop8: { value: 8 },
    uLoop4: { value: 4 },
    uLoop2: { value: 2 },
    uLoopNb: { value: 2 },
    uPlayer: { value: new THREE.Vector3() },
    uShowPlayer: { value: 1 },
    uMaxTop: { value: 100 },
    /* 地面高度场（main.js 读 data/ 下 skyline 地形包后用 setIsland 填纹理与尺寸） */
    uIslTerrain: { value: null },
    uIslTerrH: { value: null },
    uIslTerrLinear: { value: 0 },
    uIslTerrMaxN: { value: 128 },
    uIslGroundGrid: { value: null },
    uIslElevSpan: { value: null },
    uIslElevMeta: { value: null },
    uIslElevRef: { value: null },
    uIslAux: { value: null },
    uIslElevPillarOff: { value: new THREE.Vector2(0, 128) },
    uIslElevCoarseOff: { value: new THREE.Vector2(128, 0) },
    uIslElevTopOff: { value: new THREE.Vector2(224, 0) },
    uIslGroundSegOff: { value: new THREE.Vector2(0, 133) },
    uIslandOn: { value: 0 },
    uIslVarTerr: { value: 0 },
    uBldOn: { value: 1 },
    uHideBld: { value: -1 },
    uIslGroundOn: { value: 1 },
    uIslWaterOn: { value: 1 },
    uIslRoadOn: { value: 1 },
    uRoadBridgeOn: { value: 1 },
    uIslElevOn: { value: 1 },
    /* 路面优先于地形：游戏里贴地道路是“切进地形”的（路堑/路堤都按路面基准削地形），路网走廊内草地不该
       盖住沥青/人行道。原来只留 0.35m（防 1024 地形重采样误差），结果道路走在坡上、下沉段、路堑里时
       地形比人行道高出半米以上，草地就成片压到路面/人行道上（v6b 街景左侧那种绿色锯齿边）。
       改成 12m 容差（仍受“最多多追 20m 视线”硬上限约束，不会拖慢求交）：只要视线在路网走廊上打到
       路面，即使它比地形低也按路面画，等于把走廊内的地形让给路网。 */
    uRoadSink: { value: 12.0 },
    uRoadGrid: { value: null },
    uRoadSeg: { value: null },
    uRoadMode: { value: 0 },
    uRoadGridN: { value: 256 },
    uRoadGridCell: { value: 56 },
    uRoadRefW: { value: 256 },
    uRoadRefRow0: { value: 256 },
    uRoadSegW: { value: 256 },
    uRoadYLo: { value: -10 },
    uRoadYHi: { value: 100 },
    uRoadNSegs: { value: 0 },
    uRoadNJuncs: { value: 0 },
    uRoadWallTex: { value: 0 },
    uRoadNodeTex: { value: 0 },
    /* 真实标线层（buildSkylineMarksPack）：uMarksData / uMarksRef */
    uMarksData: { value: null },
    uMarksRef: { value: null },
    uMarksOn: { value: 0 },
    uMarksHalf: { value: 7168 },
    uMarksCell: { value: 8 },
    uMarksGN: { value: 1792 },
    uMarksGridBase: { value: 0 },
    uMarksYTol: { value: 0.55 },
    uLoopMarks: { value: 80 },
    uIslTerrainN: { value: 1024 },
    uIslTerrainHalf: { value: 13000 },
    uIslMapHalf: { value: 12000 },
    uIslZoneN: { value: 512 },
    uIslGroundCell: { value: 96 },
    uIslGroundN: { value: 250 },
    uIslGroundRefW: { value: 512 },
    uIslGroundRefRow: { value: 250 },
    uIslElevCell: { value: 32 },
    uIslElevN: { value: 750 },
    uIslElevRefW: { value: 512 },
    uIslElevNSpan: { value: 11424 },
    uIslElevCoarseN: { value: 94 },
    uIslElevCoarseCell: { value: 256 },
    uIslElevTopN: { value: 24 },
    uIslElevTopCell: { value: 1024 },
    uIslElevYLo: { value: -1.6 },
    uIslElevYHi: { value: 33.2 },
    uIslOff: { value: -4.6 },
    uIslWalkPlane: { value: 4.6 },
    uIslWaterPlane: { value: 0 },
    uFarOn: { value: 1 },
    uFarBlock: { value: 1 },
    uFarDist: { value: 1000 },
  };

  const mat = new THREE.ShaderMaterial({
    vertexShader: RAY_VERT,
    fragmentShader: RAY_FRAG,
    uniforms: U,
    depthTest: false,
    depthWrite: false,
    extensions: { derivatives: true },
  });
  /* 拆成两遍编译的两份专用着色器：GEO 只算主视线命中表（无楼皮/阴影/反射），SHADE 只算着色（无主视线）。 */
  const geoMat = new THREE.ShaderMaterial({
    vertexShader: RAY_VERT,
    fragmentShader: RAY_FRAG,
    uniforms: U,
    defines: { SPLIT_GEO: 1 },
    depthTest: false,
    depthWrite: false,
    extensions: { derivatives: true },
  });
  /* 几何遍诊断（?geodbg=1..4）：只在分析时建，默认一个都不编译 */
  const GEO_DIAG_DEFS = {
    1: { GEO_NOATT: 1 },
    2: { GEO_NOENV: 1 },
    3: { GEO_BLOCKONLY: 1 },
    4: { GEO_NOATT: 1, GEO_NOENV: 1 },
  };
  const geoDiagMats = new Map();
  let geoActive = geoMat;
  function setGeoDiag(mode) {
    const m = +mode || 0;
    if (m === 0 || !GEO_DIAG_DEFS[m]) { geoActive = geoMat; return; }
    let mat = geoDiagMats.get(m);
    if (!mat) {
      mat = new THREE.ShaderMaterial({
        vertexShader: RAY_VERT,
        fragmentShader: RAY_FRAG,
        uniforms: U,
        defines: Object.assign({ SPLIT_GEO: 1 }, GEO_DIAG_DEFS[m]),
        depthTest: false,
        depthWrite: false,
        extensions: { derivatives: true },
      });
      geoDiagMats.set(m, mat);
    }
    geoActive = mat;
  }
  const shadeMat = new THREE.ShaderMaterial({
    vertexShader: RAY_VERT,
    fragmentShader: RAY_FRAG,
    uniforms: U,
    defines: { SPLIT_SHADE: 1 },
    depthTest: false,
    depthWrite: false,
    extensions: { derivatives: true },
  });
  const shadowMat = new THREE.ShaderMaterial({
    vertexShader: RAY_VERT,
    fragmentShader: RAY_FRAG,
    uniforms: U,
    defines: { SPLIT_SHADOW: 1 },
    depthTest: false,
    depthWrite: false,
    extensions: { derivatives: true },
  });
  const shade3Mat = new THREE.ShaderMaterial({
    vertexShader: RAY_VERT,
    fragmentShader: RAY_FRAG,
    uniforms: U,
    defines: { SPLIT_SHADE: 1, SPLIT_3PASS: 1 },
    depthTest: false,
    depthWrite: false,
    extensions: { derivatives: true },
  });
  /* 拆段管线专用材质：每份只装自己那一段的着色器代码，显卡编译器几秒内能编完 */
  const makeFpMat = (defines) => new THREE.ShaderMaterial({
    vertexShader: RAY_VERT,
    fragmentShader: RAY_FRAG,
    uniforms: U,
    defines,
    depthTest: false,
    depthWrite: false,
    extensions: { derivatives: true },
  });
  /* A5：地形/水面 + 城市楼体（含远景盒/胶囊/规则细节）合成一遍全屏 pass（原来 ISL_GROUND 遍 + CITY 遍各自重算主射线）。 */
  const fpIslCityMat = makeFpMat({ FP_ISL_CITY: 1, SPLIT_GEO: 1 });
  /* 路网一个程序一遍画完：同一次粗格 DDA / 引用循环里先测实体（路面/路口/棱柱）再测墙（路侧墙/节点墙），
     取代原来实体遍 + 墙遍两个全屏 pass（两遍要各跑一遍完全相同的 DDA 与引用剔除）。结果取所有命中里最近的，与两遍等价。
     ROAD_PACK = 路网包恒为 skyline 路网（uRoadMode 恒 1），编译期直接去掉不走的海岛旧高架整段。 */
  const fpIslElevMat = makeFpMat({ FP_ISL_ELEV: 1, ROAD_PACK: 1 });
  const fpBaseMat = makeFpMat({ FP_BASE: 1 });
  /* 楼皮一遍画完：原 SHOP/STREET/PLAIN 三个全屏 pass 合成一个程序（逐像素一致，少两遍全屏 + 两次 loadB/uInvVP 重算）。 */
  const skinMats = [makeFpMat({ FP_SKIN_ALL: 1 })];
  /* 反射求交合成一段：RGEO_CITY 程序内联完成 地形/水面 → 路网 → 城市/胶囊 → fpGeoA（原来两段全屏 + reflRay 算两次 + refl0 中转） */
  const fpRgeoCityMat = makeFpMat({ FP_RGEO_CITY: 1, ROAD_PACK: 1 });
  const fpRshadeMat = makeFpMat({ FP_RSHADE: 1 });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);
  mesh.frustumCulled = false;
  mesh.visible = false;
  mesh.matrixAutoUpdate = false;
  scene.add(mesh);

  /* 静态答案复用通道（?reuse=1 或 __fc.setReuse(true) 才启用，默认画面/单次绘制路径不变）：
     每帧输出两张浮点纹理 —— 线性颜色 + (世界坐标, 光照代号)，下一帧把世界坐标投影回上一帧屏幕，
     同一世界点直接搬上一帧答案；只对没匹配上的像素重新求交/着色/阴影/反射。 */
  const RU = Object.assign({}, U, {
    uPrevState: { value: null },
    uPrevColor: { value: null },
    uPrevVP: { value: new THREE.Matrix4() },
    uPrevRes: { value: new THREE.Vector2(1, 1) },
    uHasPrev: { value: 0 },
    uEpoch: { value: 0 },
  });
  const reuseMat = new THREE.ShaderMaterial({
    vertexShader: RAY_VERT,
    fragmentShader: RAY_FRAG,
    uniforms: RU,
    defines: { REUSE_PASS: 1 },
    depthTest: false,
    depthWrite: false,
    extensions: { derivatives: true },
  });
  const PRESENT_FRAG = /* glsl */`
precision highp float;
precision highp int;
uniform sampler2D uTex;
uniform sampler2D uOverlayColor;   // 3D 替身楼颜色（线性，和 fpBase 同色彩空间）
uniform sampler2D uOverlayDepth;   // 3D 替身楼深度纹理（窗口深度 0..1）
uniform sampler2D uGeo;            // RAY 命中表（.g = 主视线距离 t）
uniform mat4 uInvVP;
uniform vec2 uRes;
uniform vec3 uCamPos;
uniform float uOverlayOn;
void main() {
  ivec2 px = ivec2(gl_FragCoord.xy);
  vec3 col = texelFetch(uTex, px, 0).rgb;
  if (uOverlayOn > 0.5) {
    float od = texelFetch(uOverlayDepth, px, 0).r;
    if (od < 0.99995) {
      vec2 ndc = (vec2(px) + 0.5) / uRes * 2.0 - 1.0;
      vec4 wp = uInvVP * vec4(ndc, od * 2.0 - 1.0, 1.0);
      wp.xyz /= wp.w;
      float dMesh = distance(wp.xyz, uCamPos);
      float dRay = texelFetch(uGeo, px, 0).g;
      /* 比 RAY 的楼/地形/胶囊更近（或贴地 8 cm 容差内）才盖上去 */
      if (dMesh <= dRay + 0.08) col = texelFetch(uOverlayColor, px, 0).rgb;
    }
  }
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;
  const presentU = {
    uTex: { value: null },
    uOverlayColor: { value: null },
    uOverlayDepth: { value: null },
    uGeo: { value: null },
    uInvVP: { value: new THREE.Matrix4() },
    uRes: { value: new THREE.Vector2(1, 1) },
    uCamPos: { value: new THREE.Vector3() },
    uOverlayOn: { value: 0 },
  };
  const presentMat = new THREE.ShaderMaterial({
    vertexShader: RAY_VERT, fragmentShader: PRESENT_FRAG, uniforms: presentU,
    depthTest: false, depthWrite: false,
  });
  const presentScene = new THREE.Scene();
  const presentMesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), presentMat);
  presentMesh.frustumCulled = false;
  presentMesh.matrixAutoUpdate = false;
  presentScene.add(presentMesh);
  const presentCam = new THREE.Camera();

  let reuseOn = false;
  let reuseSupported = true;
  let histValid = false;
  let rtWrite = null, rtHist = null;
  let lastW = 0, lastH = 0, prevW = 1, prevH = 1;
  const curVP = new THREE.Matrix4();
  const prevVP = new THREE.Matrix4();

  let coarseOn = false;
  let coarseScale = 2;
  let coarseSupported = true;
  let coarseRT = null, coarseW = 0, coarseH = 0;

  function disposeCoarse() {
    if (coarseRT) coarseRT.dispose();
    coarseRT = null; coarseW = 0; coarseH = 0;
  }

  /* 三遍式（默认）：第 1 遍命中表 → 第 2 遍阴影表 → 第 3 遍着色/反射；
     ?split=1 两遍式（阴影并回着色）；?split=0 退回单遍巨无霸着色器 */
  let splitOn = true;
  let splitPasses = 3;
  let splitSupported = true;
  let splitTimed = false;
  let reflReady = false, reflCompileP = null;
  let geoRT = null, geoW = 0, geoH = 0;
  let shadowRT = null, shadowW = 0, shadowH = 0;
  function disposeGeo() {
    if (geoRT) geoRT.dispose();
    geoRT = null; geoW = 0; geoH = 0;
  }
  function ensureGeo(w, h) {
    if (geoRT && geoW === w && geoH === h) return;
    disposeGeo();
    const rt = new THREE.WebGLRenderTarget(w, h, {
      type: THREE.FloatType, format: THREE.RGBAFormat,
      minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
      depthBuffer: false, stencilBuffer: false, generateMipmaps: false,
    });
    rt.texture.minFilter = THREE.NearestFilter;
    rt.texture.magFilter = THREE.NearestFilter;
    rt.texture.generateMipmaps = false;
    geoRT = rt; geoW = w; geoH = h;
  }
  function disposeShadow() {
    if (shadowRT) shadowRT.dispose();
    shadowRT = null; shadowW = 0; shadowH = 0;
  }
  function ensureShadow(w, h) {
    if (shadowRT && shadowW === w && shadowH === h) return;
    disposeShadow();
    const srt = new THREE.WebGLRenderTarget(w, h, {
      type: THREE.UnsignedByteType, format: THREE.RGBAFormat,
      minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
      depthBuffer: false, stencilBuffer: false, generateMipmaps: false,
    });
    srt.texture.minFilter = THREE.NearestFilter;
    srt.texture.magFilter = THREE.NearestFilter;
    srt.texture.generateMipmaps = false;
    shadowRT = srt; shadowW = w; shadowH = h;
  }

  function makeTarget(w, h) {
    const rt = new THREE.WebGLMultipleRenderTargets(w, h, 2, {
      type: THREE.FloatType, format: THREE.RGBAFormat,
      minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
      depthBuffer: false, stencilBuffer: false, generateMipmaps: false,
    });
    for (const t of rt.texture) {
      t.minFilter = THREE.NearestFilter; t.magFilter = THREE.NearestFilter;
      t.generateMipmaps = false;
    }
    return rt;
  }
  function disposeTargets() {
    if (rtWrite) rtWrite.dispose();
    if (rtHist) rtHist.dispose();
    rtWrite = null; rtHist = null; histValid = false;
  }
  function ensureTargets(w, h) {
    if (!rtWrite || lastW !== w || lastH !== h) {
      disposeTargets();
      rtWrite = makeTarget(w, h);
      rtHist = makeTarget(w, h);
      lastW = w; lastH = h; histValid = false;
    }
  }
  function resetHistory() { histValid = false; }

  /* 拆段管线（默认三遍式）：每段一张中间浮点纹理，按段依次画 */
  let fastOn = true;
  let fastSupported = !!THREE.WebGLMultipleRenderTargets;
  let fpGeoA = null, fpGeoB = null, fpSkin = null, fpRefl0 = null, fpRefl1 = null, fpBase = null, fpW = 0, fpH = 0;
  function makeFloatRT(w, h) {
    const rt = new THREE.WebGLRenderTarget(w, h, {
      type: THREE.FloatType, format: THREE.RGBAFormat,
      minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
      depthBuffer: false, stencilBuffer: false, generateMipmaps: false,
    });
    rt.texture.minFilter = THREE.NearestFilter;
    rt.texture.magFilter = THREE.NearestFilter;
    rt.texture.generateMipmaps = false;
    return rt;
  }
  function disposeFast() {
    for (const rt of [fpGeoA, fpGeoB, fpSkin, fpBase, fpRefl0, fpRefl1]) if (rt) rt.dispose();
    fpGeoA = fpGeoB = fpSkin = fpRefl0 = fpRefl1 = fpBase = null; fpW = 0; fpH = 0;
  }
  function ensureFast(w, h) {
    if (fpGeoA && fpW === w && fpH === h) return;
    disposeFast();
    fpGeoA = makeFloatRT(w, h);
    fpGeoB = makeFloatRT(w, h);
    fpSkin = makeFloatRT(w, h);
    fpBase = makeFloatRT(w, h);
    fpRefl0 = makeFloatRT(w, h);
    fpRefl1 = makeFloatRT(w, h);
    fpW = w; fpH = h;
  }
  function setFast(on) { fastOn = !!on; return fastOn; }
  function setSplit(on, passes) {
    splitOn = !!on && splitSupported;
    if (splitOn) {
      splitPasses = passes === 2 ? 2 : 3;
      reuseOn = false; coarseOn = false;
      U.uCoarseOn.value = 0; U.uCoarseTex.value = null; U.uPassMode.value = 0;
      disposeCoarse(); resetHistory();
    } else {
      splitPasses = 3;
      U.uShadowTex.value = null;
      mesh.material = mat;
    }
  }
  function setReuse(on) {
    reuseOn = !!on && reuseSupported;
    if (reuseOn) {
      splitOn = false;
      coarseOn = false;
      U.uCoarseOn.value = 0;
      U.uCoarseTex.value = null;
      U.uPassMode.value = 0;
      disposeCoarse();
    }
    mesh.material = reuseOn ? reuseMat : mat;
    resetHistory();
  }
  function setCoarse(scale) {
    const s = +scale || 0;
    coarseOn = s >= 2 && coarseSupported;
    coarseScale = coarseOn ? Math.min(16, Math.max(2, Math.round(s))) : 2;
    if (coarseOn) {
      splitOn = false;
      reuseOn = false;
      mesh.material = mat;
      resetHistory();
      disposeCoarse();
    }
    U.uCoarseScale.value = coarseScale;
    U.uCoarseOn.value = 0;
    U.uCoarseTex.value = null;
    U.uPassMode.value = 0;
  }
  /* 开反射时才并发补编反射求交/着色 5 份程序；编完前先按关闭反射画，不卡首帧 */
  function compileRefl(rd, cam) {
    if (reflCompileP) return reflCompileP;
    const mats = [fpRgeoCityMat, fpRshadeMat];
    const s = new THREE.Scene();
    s.fog = scene.fog;
    for (const m of mats) {
      const g = new THREE.Mesh(mesh.geometry, m);
      g.frustumCulled = false;
      s.add(g);
    }
    const prev = rd.getRenderTarget();
    rd.setRenderTarget(fpBase);
    const t0 = performance.now();
    reflCompileP = rd.compileAsync(s, cam, scene).then(() => {
      reflReady = true;
      rd.setRenderTarget(prev);
      console.info(`[函数城市] 反射段着色器编译完成：5 个程序，${(performance.now() - t0).toFixed(1)} ms`);
    }).catch((err) => {
      reflCompileP = null;
      rd.setRenderTarget(prev);
      console.warn('[函数城市] 反射段着色器编译失败', err);
    });
    return reflCompileP;
  }
  function render(rd, camera) {
    if (splitOn && !coarseOn && !reuseOn) {
      const gl = rd.getContext();
      if (!gl.getExtension('EXT_color_buffer_float')) {
        splitSupported = false; splitOn = false; mesh.material = mat;
        rd.setRenderTarget(null);
        rd.render(scene, camera);
        return;
      }
      const w = rd.domElement.width, h = rd.domElement.height;
      if (w < 1 || h < 1) return;
      if (fastOn && fastSupported && geoActive === geoMat) {
        ensureFast(w, h);
        ensureShadow(w, h);
        const wantRefl = U.uRefl.value > 0.5;
        if (wantRefl && !reflReady) compileRefl(rd, camera);
        const drawRefl = wantRefl && reflReady;
        const tf0 = performance.now();
        U.uGeo.value = null; U.uShadowTex.value = null;
        U.uSkinTex.value = null; U.uRefl0.value = null; U.uRefl1.value = null;
        /* ① 地形/水面 + 城市/楼体 一遍 → geoB；路网（实体+墙一遍）读 geoB → geoA = geoFinal。
           注意：开反射时反射命中表要写到另一张（fpGeoB），不能覆盖 geoFinal。 */
        mesh.material = fpIslCityMat;
        rd.setRenderTarget(fpGeoB);
        rd.render(scene, camera);
        U.uGeo.value = fpGeoB.texture;
        mesh.material = fpIslElevMat;
        rd.setRenderTarget(fpGeoA);
        rd.render(scene, camera);
        const geoFinal = fpGeoA.texture;
        const tf1 = performance.now();
        /* ③ 阴影表 */
        U.uGeo.value = geoFinal;
        if (U.uShadowOn.value > 0.5) {
          U.uShadowTex.value = null;
          mesh.material = shadowMat;
          rd.setRenderTarget(shadowRT);
          rd.render(scene, camera);
          U.uShadowTex.value = shadowRT.texture;
        } else {
          U.uShadowTex.value = null;
        }
        const tf2 = performance.now();
        /* ④ 非楼体底色 → base */
        mesh.material = fpBaseMat;
        rd.setRenderTarget(fpBase);
        rd.render(scene, camera);
        if (!splitTimed) window.__splitPass = window.__splitPass || {};
        if (!splitTimed) window.__splitPass.base = +(performance.now() - tf2).toFixed(1);
        const tp0 = performance.now();
        if (!drawRefl) {
          /* 反射关（默认）：楼皮三份直接画进 base（base 只写了非楼体像素，楼皮只写楼体像素），
             不用 fpSkin 中转，也省掉反射求交/反射着色整段绘制。 */
          const acSkin = rd.autoClear;
          rd.autoClear = false;
          for (const m of skinMats) { mesh.material = m; rd.render(scene, camera); }
          rd.autoClear = acSkin;
          if (!splitTimed) window.__splitPass.skin = +(performance.now() - tp0).toFixed(1);
          if (!splitTimed) { window.__splitPass.rgeo = 0; window.__splitPass.rshade = 0; }
        } else {
          /* ⑤ 楼皮上色（不含反射）→ skin：商业普通楼 / 街铺 / 普通盒子楼各一份，同一张纹理各画各的像素 */
          mesh.material = skinMats[0];
          rd.setRenderTarget(fpSkin);
          rd.render(scene, camera);
          const acSkin = rd.autoClear;
          rd.autoClear = false;
          for (let mi = 1; mi < skinMats.length; mi++) { mesh.material = skinMats[mi]; rd.render(scene, camera); }
          rd.autoClear = acSkin;
          if (!splitTimed) window.__splitPass.skin = +(performance.now() - tp0).toFixed(1);
          const tp1 = performance.now();
          /* ⑥ 反射求交一段：地形/水面 → 路网 → 城市/楼/胶囊全部在 RGEO_CITY 程序内联，直接写 fpGeoB
             （geoFinal 是 fpGeoA，避免覆盖/反馈环）；不再经过 fpRefl0 中转，也不再算两遍 reflRay 前置。 */
          U.uSkinTex.value = fpSkin.texture;
          mesh.material = fpRgeoCityMat;
          rd.setRenderTarget(fpGeoB);
          rd.render(scene, camera);
          U.uRefl0.value = fpGeoB.texture;
          if (!splitTimed) window.__splitPass.rgeo = +(performance.now() - tp1).toFixed(1);
          const tp2 = performance.now();
          /* ⑦ 反射着色 + 混合，楼体像素盖回 base（胶囊法线由 RShade 自己解析算，不再有 CAPS 遍） */
          mesh.material = fpRshadeMat;
          rd.setRenderTarget(fpBase);
          const acRs = rd.autoClear;
          rd.autoClear = false;
          rd.render(scene, camera);
          rd.autoClear = acRs;
          if (!splitTimed) window.__splitPass.rshade = +(performance.now() - tp2).toFixed(1);
        }
        const tp3 = performance.now();
        /* ⑦.5 3D 混合通道：真三角面替身楼先画进自己的颜色+深度纹理，present 遍再按 RAY 命中距离合成 */
        if (overlay) { overlay.lastDraw.calls = 0; overlay.lastDraw.tris = 0; }
        let ovOn = 0;
        if (overlay && overlay.enabled !== false) {
          const ov = overlay.render(rd, camera, w, h);
          if (ov && ov.color && ov.depth) {
            presentU.uOverlayColor.value = ov.color;
            presentU.uOverlayDepth.value = ov.depth;
            presentU.uGeo.value = geoFinal;
            presentU.uInvVP.value.copy(U.uInvVP.value);
            presentU.uRes.value.set(w, h);
            presentU.uCamPos.value.setFromMatrixPosition(camera.matrixWorld);
            ovOn = 1;
          }
        }
        presentU.uOverlayOn.value = ovOn;
        /* ⑧ 线性成片色 → 色调映射/色彩空间 → 屏幕 */
        presentU.uTex.value = fpBase.texture;
        rd.setRenderTarget(null);
        rd.render(presentScene, presentCam);
        presentU.uOverlayOn.value = 0;
        const tp4 = performance.now();
        if (!splitTimed) { window.__splitPass.present = +(tp4 - tp3).toFixed(1); window.__splitPass.islCity = +(tf1 - tf0).toFixed(1); }
        const tf3 = tp4;
        if (!splitTimed) {
          splitTimed = true;
          window.__splitFirst = {
            geoMs: +(tf1 - tf0).toFixed(1),
            shadowMs: +(tf2 - tf1).toFixed(1),
            shadeMs: +(tf3 - tf2).toFixed(1),
            totalMs: +(tf3 - tf0).toFixed(1),
            passes: drawRefl ? 15 : 10,
            fast: true,
            refl: drawRefl,
          };
        }
        U.uGeo.value = null; U.uShadowTex.value = null;
        U.uSkinTex.value = null; U.uRefl0.value = null; U.uRefl1.value = null;
        return;
      }
      ensureGeo(w, h);
      U.uGeo.value = null;
      mesh.material = geoActive;
      rd.setRenderTarget(geoRT);
      const tGeo0 = performance.now();
      rd.render(scene, camera);
      const tGeo1 = performance.now();
      U.uGeo.value = geoRT.texture;
      if (splitPasses === 3) {
        ensureShadow(w, h);
        if (U.uShadowOn.value > 0.5) {
          U.uShadowTex.value = null;
          mesh.material = shadowMat;
          rd.setRenderTarget(shadowRT);
          rd.render(scene, camera);
          U.uShadowTex.value = shadowRT.texture;
        } else {
          U.uShadowTex.value = null;
        }
        const tShadow1 = performance.now();
        mesh.material = shade3Mat;
        rd.setRenderTarget(null);
        rd.render(scene, camera);
        const tShade1 = performance.now();
        if (!splitTimed) {
          splitTimed = true;
          window.__splitFirst = {
            geoMs: +(tGeo1 - tGeo0).toFixed(1),
            shadowMs: +(tShadow1 - tGeo1).toFixed(1),
            shadeMs: +(tShade1 - tShadow1).toFixed(1),
            totalMs: +(tShade1 - tGeo0).toFixed(1),
            passes: 3,
          };
        }
      } else {
        U.uShadowTex.value = null;
        mesh.material = shadeMat;
        rd.setRenderTarget(null);
        rd.render(scene, camera);
        const tShade1 = performance.now();
        if (!splitTimed) {
          splitTimed = true;
          window.__splitFirst = {
            geoMs: +(tGeo1 - tGeo0).toFixed(1),
            shadeMs: +(tShade1 - tGeo1).toFixed(1),
            totalMs: +(tShade1 - tGeo0).toFixed(1),
            passes: 2,
          };
        }
      }
      U.uGeo.value = null;
      U.uShadowTex.value = null;
      return;
    }
    if (coarseOn) {
      const gl = rd.getContext();
      if (!gl.getExtension('EXT_color_buffer_float')) {
        coarseSupported = false; coarseOn = false;
        U.uCoarseOn.value = 0; disposeCoarse();
        rd.setRenderTarget(null);
        rd.render(scene, camera);
        return;
      }
      const w = rd.domElement.width, h = rd.domElement.height;
      if (w < 1 || h < 1) return;
      const cs = coarseScale;
      const cw = Math.ceil(w / cs), ch = Math.ceil(h / cs);
      if (!coarseRT || coarseW !== cw || coarseH !== ch) {
        disposeCoarse();
        const rt = new THREE.WebGLRenderTarget(cw, ch, {
          type: THREE.UnsignedByteType, format: THREE.RGBAFormat,
          minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
          depthBuffer: false, stencilBuffer: false, generateMipmaps: false,
        });
        rt.texture.minFilter = THREE.NearestFilter;
        rt.texture.magFilter = THREE.NearestFilter;
        rt.texture.generateMipmaps = false;
        coarseRT = rt; coarseW = cw; coarseH = ch;
      }
      mesh.material = mat;
      U.uCoarseRes.value.set(cw, ch);
      U.uCoarseScale.value = cs;
      U.uCoarseTex.value = null;
      /* 第 1 遍：粗分辨率只求「哪栋楼哪张面」 */
      U.uPassMode.value = 1;
      U.uCoarseOn.value = 0;
      rd.setRenderTarget(coarseRT);
      rd.render(scene, camera);
      /* 第 2 遍：全分辨率平面求交 + 精确着色，轮廓边自己退回完整主视线 */
      U.uCoarseTex.value = coarseRT.texture;
      U.uPassMode.value = 0;
      U.uCoarseOn.value = 1;
      rd.setRenderTarget(null);
      rd.render(scene, camera);
      return;
    }
    if (!reuseOn) {
      mesh.material = mat;
      rd.setRenderTarget(null);
      rd.render(scene, camera);
      return;
    }
    const gl = rd.getContext();
    if (!gl.getExtension('EXT_color_buffer_float')) {
      reuseSupported = false; reuseOn = false; mesh.material = mat; resetHistory();
      rd.setRenderTarget(null);
      rd.render(scene, camera);
      return;
    }
    const w = rd.domElement.width, h = rd.domElement.height;
    if (w < 1 || h < 1) return;
    ensureTargets(w, h);
    mesh.material = reuseMat;
    RU.uPrevState.value = histValid ? rtHist.texture[1] : null;
    RU.uPrevColor.value = histValid ? rtHist.texture[0] : null;
    RU.uPrevVP.value.copy(prevVP);
    RU.uPrevRes.value.set(prevW, prevH);
    RU.uHasPrev.value = histValid ? 1 : 0;
    rd.setRenderTarget(rtWrite);
    rd.render(scene, camera);
    rd.setRenderTarget(null);
    presentU.uTex.value = rtWrite.texture[0];
    presentU.uOverlayOn.value = 0;
    rd.render(presentScene, presentCam);
    prevVP.copy(curVP);
    prevW = w; prevH = h;
    const t = rtHist; rtHist = rtWrite; rtWrite = t;
    histValid = true;
  }

  /* 光照常量（和 city-view.js 白天同一组数；夜里按日照系数往下压，晚上主光换成月光） */
  const C = {
    sun: new THREE.Color(0xfff2dd).multiplyScalar(SUN_INTENSITY * INV_PI),
    moon: new THREE.Color(0xa9c1f2).multiplyScalar(SUN_INTENSITY * INV_PI * 0.17),
    sky: new THREE.Color(0xffffff).multiplyScalar(HEMI_INTENSITY * INV_PI),
    gnd: new THREE.Color(0xe8e0d0).multiplyScalar(HEMI_INTENSITY * INV_PI),
    amb: new THREE.Color(1, 1, 1).multiplyScalar(AMB_INTENSITY * INV_PI),
    fogDay: new THREE.Color(SKY_HORIZON),
    fogNight: new THREE.Color(0x141d2c),
    hozDay: new THREE.Color(SKY_HORIZON),
    zenDay: new THREE.Color(SKY_ZENITH),
    hozNight: new THREE.Color(0x1c2940),
    zenNight: new THREE.Color(0x050912),
  };

  let texBuild = null;
  let texBlock = null;
  let texAccel = null;
  let texRef = null;
  let texAtt = null;
  let texFeat = null;
  let info = { buildBytes: 0, blockBytes: 0, accelBytes: 0, attBytes: 0, featBytes: 0, texW: 0, texH: 0, blocks: 0 };

  /* ---------- 地面高度场（main.js 读 data/ 下地形包后调 setIsland 注入纹理与尺寸） ---------- */
  let island = null;
  let keptSet = null;
  let lastKept = 0, lastTotal = 0;
  /* 3D 混合通道：overlay.render(rd, cam, w, h) 返回 { color, depth }，由 present 按 RAY 命中距离做遮挡合成 */
  let overlay = null;
  function setOverlay(o) {
    overlay = o || null;
    if (!overlay) presentU.uOverlayOn.value = 0;
    return !!overlay;
  }
  function setHideBuilding(k) {
    const v = (k == null || k < 0) ? -1 : Math.round(k);
    U.uHideBld.value = v;
    return v;
  }

  /* 与着色器 islRaw 同一套双线性采样（未平移的原始高度，台地 = 4.2） */
  function islRawJS(x, z) {
    const P = island.params, TN = P.terrainN, TH = P.terrainHalf;
    const u = (x + TH) / (2 * TH), v = (z + TH) / (2 * TH);
    if (u < 0 || u > 1 || v < 0 || v > 1) return -25;
    const T = island.terrain;
    const px = u * TN - 0.5, py = v * TN - 0.5;
    const ix = Math.floor(px), iy = Math.floor(py);
    const fx = px - ix, fy = py - iy;
    const x0 = Math.max(0, Math.min(TN - 1, ix)), x1 = Math.max(0, Math.min(TN - 1, ix + 1));
    const y0 = Math.max(0, Math.min(TN - 1, iy)), y1 = Math.max(0, Math.min(TN - 1, iy + 1));
    const h00 = T[y0 * TN + x0], h10 = T[y0 * TN + x1], h01 = T[y1 * TN + x0], h11 = T[y1 * TN + x1];
    return (h00 * (1 - fx) + h10 * fx) * (1 - fy) + (h01 * (1 - fx) + h11 * fx) * fy;
  }

  function setIsland(pack) {
    if (!pack) { island = null; U.uIslandOn.value = 0; return null; }
    island = pack;
    const T = pack.textures, P = pack.params;
    U.uIslTerrain.value = T.terrain;
    let linOk = 0;
    if (T.terrH) {
      try { linOk = renderer.getContext().getExtension('OES_texture_float_linear') ? 1 : 0; } catch (_) { linOk = 0; }
    }
    U.uIslTerrH.value = linOk ? T.terrH : null;
    U.uIslTerrLinear.value = linOk;
    U.uIslTerrMaxN.value = P.terrainMaxN || 128;
    U.uIslGroundGrid.value = T.groundGrid;
    U.uIslElevSpan.value = T.elevSpan;
    U.uIslElevMeta.value = T.elevMeta;
    U.uIslElevRef.value = T.elevRef;
    U.uIslAux.value = T.aux;
    if (P.elevPillarOff) U.uIslElevPillarOff.value.fromArray(P.elevPillarOff);
    if (P.elevCoarseOff) U.uIslElevCoarseOff.value.fromArray(P.elevCoarseOff);
    if (P.elevTopOff) U.uIslElevTopOff.value.fromArray(P.elevTopOff);
    if (P.groundSegOff) U.uIslGroundSegOff.value.fromArray(P.groundSegOff);
    U.uIslTerrainN.value = P.terrainN; U.uIslTerrainHalf.value = P.terrainHalf;
    U.uIslMapHalf.value = P.mapHalf; U.uIslZoneN.value = P.zoneN;
    U.uIslGroundCell.value = P.groundCell; U.uIslGroundN.value = P.groundN;
    U.uIslGroundRefW.value = P.groundRefW; U.uIslGroundRefRow.value = P.groundRefRow;
    U.uIslElevCell.value = P.elevCell; U.uIslElevN.value = P.elevN; U.uIslElevRefW.value = P.elevRefW;
    U.uIslElevNSpan.value = P.elevNSpan;
    U.uIslElevCoarseN.value = P.elevCoarseN; U.uIslElevCoarseCell.value = P.elevCoarseCell;
    U.uIslElevTopN.value = P.elevTopN || 24; U.uIslElevTopCell.value = P.elevTopCell || 1024;
    U.uIslElevYLo.value = P.elevYLo !== undefined ? P.elevYLo : 3.0 + P.shift;
    U.uIslElevYHi.value = P.elevYHi !== undefined ? P.elevYHi : 42.0 + P.shift;
    U.uIslOff.value = P.shift;
    U.uIslWalkPlane.value = P.walkPlane;
    U.uIslWaterPlane.value = P.waterPlane;
    U.uIslVarTerr.value = P.variable ? 1 : 0;
    U.uLoopMarch.value = P.variable ? 96 : 58;
    U.uIslandOn.value = 1;
    return P;
  }

  function setRoadLayer(pack) {
    if (!pack) {
      U.uRoadMode.value = 0;
      U.uRoadGrid.value = null; U.uRoadSeg.value = null;
      info.roadBytes = 0;
      return null;
    }
    const T = pack.textures, P = pack.params;
    U.uRoadGrid.value = T.roadGrid;
    U.uRoadSeg.value = T.roadSeg;
    U.uRoadMode.value = P.roadMode ? 1 : 0;
    U.uRoadGridN.value = P.roadGridN; U.uRoadGridCell.value = P.roadGridCell;
    U.uRoadRefW.value = P.roadRefW; U.uRoadRefRow0.value = P.roadRefRow0 !== undefined ? P.roadRefRow0 : 256; U.uRoadSegW.value = P.roadSegW;
    U.uRoadYLo.value = P.roadYLo !== undefined ? P.roadYLo : -10;
    U.uRoadYHi.value = P.roadYHi !== undefined ? P.roadYHi : 100;
    U.uRoadNSegs.value = P.nRoadSegs !== undefined ? P.nRoadSegs : 0;
    U.uRoadNJuncs.value = P.nRoadJuncs !== undefined ? P.nRoadJuncs : 0;
    U.uRoadWallTex.value = P.roadWallTex !== undefined ? P.roadWallTex : 0;
    U.uRoadNodeTex.value = P.roadNodeTex !== undefined ? P.roadNodeTex : 0;
    if (P.roadPolyLoop !== undefined) U.uLoopPoly.value = Math.min(128, Math.max(16, P.roadPolyLoop | 0));
    info.roadBytes = pack.meta ? pack.meta.bytes : 0;
    info.roadMeta = pack.meta || null;
    return P;
  }

  /* 真实标线层（main.js 读 data/skyline-marks.bin.gz → buildSkylineMarksPack 后注入）：RAY 内 texelFetch 查表，0 三角面 / 0 绘制调用 */
  function setMarksLayer(pack) {
    if (!pack) {
      U.uMarksOn.value = 0; U.uMarksData.value = null; U.uMarksRef.value = null;
      info.marksBytes = 0; info.marksMeta = null;
      return null;
    }
    const T = pack.textures, P = pack.params;
    U.uMarksData.value = T.marksData;
    U.uMarksRef.value = T.marksRef;
    U.uMarksOn.value = P.marksOn ? 1 : 0;
    U.uMarksHalf.value = P.mapHalf; U.uMarksCell.value = P.cell; U.uMarksGN.value = P.gridN;
    U.uMarksGridBase.value = P.gridTexBase;
    U.uLoopMarks.value = Math.min(256, Math.max(8, P.loopMarks | 0));
    info.marksBytes = pack.meta ? pack.meta.bytes : 0;
    info.marksMeta = pack.meta || null;
    return P;
  }

  const LAYER_UNIFORM = {
    ground: 'uIslGroundOn', water: 'uIslWaterOn', road: 'uIslRoadOn', bridge: 'uRoadBridgeOn', elev: 'uIslElevOn',
    bld: 'uBldOn', shadow: 'uShadowOn', refl: 'uRefl', aa: 'uAA',
  };
  function setLayer(name, on) {
    const k = LAYER_UNIFORM[name];
    if (!k) return false;
    U[k].value = on ? 1 : 0;
    return U[k].value > 0.5;
  }
  function getLayer(name) {
    const k = LAYER_UNIFORM[name];
    return k ? U[k].value > 0.5 : false;
  }
  function planInfo() {
    return {
      buildings: lastKept, totalBuildings: lastTotal, culled: lastTotal - lastKept,
      blocks: info.blocks || 0, mode: 'ray', island: !!island,
      buildBytes: info.buildBytes, blockBytes: info.blockBytes, refBytes: info.refBytes || 0, accelBytes: info.accelBytes,
      attBytes: info.attBytes, featBytes: info.featBytes, texW: info.texW, texH: info.texH,
    };
  }

/** 把沿街楼栋表（inst-plan.js 的 buildRoadsidePlan 结果）转成显卡纹理：
      楼表（7 纹素/栋：t0 位置尺寸 / t1 闭合立面高+楼层 / t2 种子配色 / t3 配色 / t4 配色楼型+勒脚
      / t5 朝向 yaw + 凸出件编码 / t6 groundRel = yRef − baseY）、
      96 m 楼格表（1 纹素/格，带格内最高顶与均墙色）、楼格引用表、凸出件表（局部坐标，y=0 为 yRef）、立面规则特征表。 */
  function setInstPlan(plan) {
    const n = plan.n;
    const g = plan.grid;
    const TEXW = 1024;
    const REFW = g.refW;

    keptSet = null;
    lastKept = n; lastTotal = plan.nInst;

    /* 立面规则特征表：每栋 1 个 RGBA32F 纹素 (flags 位, 防盗窗装到第几层, 随机数, 0)；商业楼 flags=0（走自己的商业凸出件） */
    const featH = Math.max(1, Math.ceil(n / TEXW));
    const featData = new Float32Array(TEXW * featH * 4);
    const bFlags = new Uint8Array(n), bCageTo = new Float32Array(n);
    let attBoxes = 0;
    for (let k = 0; k < n; k++) {
      const K = KINDS[plan.kindIdx[k]];
      const [fl, ct] = K.shop ? [0, 0] : ruleFeature(K.kind, plan.bseed[k], plan.floors[k]);
      bFlags[k] = fl; bCageTo[k] = ct;
      featData[k * 4] = fl; featData[k * 4 + 1] = ct; featData[k * 4 + 2] = hash11js(plan.bseed[k] * 71.3 + 3.1);
      if (K.shop) attBoxes += K.kind === 'shophouse' ? 8 : 6;
      else if (fl & RF.TANK) attBoxes += 1;
    }

    /* 凸出件表：每盒 2 个 RGBA32F 纹素（局部坐标：xmin,ymin,zmin,xmax / ymax,zmax,0,0） */
    const attH = Math.max(1, Math.ceil(Math.max(8, attBoxes * 2) / TEXW));
    const attData = new Float32Array(TEXW * attH * 4);

    const texels = Math.max(7, n * 7);
    const texH = Math.max(1, Math.ceil(texels / TEXW));
    const data = new Float32Array(TEXW * texH * 4);
    let maxTop = 1;
    let attCursor = 0;
    for (let k = 0; k < n; k++) {
      const o = k * 28;
      const w = plan.w[k], d = plan.d[k], top = plan.top[k];
      const gRel = plan.groundRel ? plan.groundRel[k] : 0;
      const cs = plan.cs[k], sn = plan.sn[k];
      const acnt = fillAttBoxes(plan, k, top, attData, attCursor, bFlags[k]);
      const code = attCursor * 16 + acnt;
      attCursor += acnt;
      const rad = 0.5 * Math.hypot(w, d) + 2.0;
      data[o] = plan.x[k]; data[o + 1] = plan.z[k]; data[o + 2] = w; data[o + 3] = d;
      data[o + 4] = top; data[o + 5] = plan.floors[k]; data[o + 6] = plan.fh[k]; data[o + 7] = plan.groundH[k];
      data[o + 8] = plan.bseed[k]; data[o + 9] = KINDS[plan.kindIdx[k]].shop; data[o + 10] = plan.style[k]; data[o + 11] = plan.wall[k];
      data[o + 12] = plan.trim[k]; data[o + 13] = plan.roof[k]; data[o + 14] = plan.glass[k]; data[o + 15] = plan.frame[k];
      data[o + 16] = plan.band[k]; data[o + 17] = plan.sign[k]; data[o + 18] = plan.kindIdx[k];
      data[o + 19] = plan.plinth[k];
      data[o + 20] = cs; data[o + 21] = sn; data[o + 22] = plan.by ? plan.by[k] : 0; data[o + 23] = code;
      data[o + 24] = gRel; data[o + 25] = 0; data[o + 26] = 0; data[o + 27] = 0;
      const absTop = Math.max(top, gRel + top) + (plan.by ? plan.by[k] : 0);
      if (absTop > maxTop) maxTop = absTop;
    }

    if (texBuild) texBuild.dispose();
    texBuild = new THREE.DataTexture(data, TEXW, texH, THREE.RGBAFormat, THREE.FloatType);
    texBuild.minFilter = texBuild.magFilter = THREE.NearestFilter;
    texBuild.generateMipmaps = false;
    texBuild.needsUpdate = true;
    if (texAtt) texAtt.dispose();
    texAtt = new THREE.DataTexture(attData, TEXW, attH, THREE.RGBAFormat, THREE.FloatType);
    texAtt.minFilter = texAtt.magFilter = THREE.NearestFilter;
    texAtt.generateMipmaps = false;
    texAtt.needsUpdate = true;
    if (texFeat) texFeat.dispose();
    texFeat = new THREE.DataTexture(featData, TEXW, featH, THREE.RGBAFormat, THREE.FloatType);
    texFeat.minFilter = texFeat.magFilter = THREE.NearestFilter;
    texFeat.generateMipmaps = false;
    texFeat.needsUpdate = true;

    /* 96 m 楼格表：前 3 个通道用 inst-plan 算好的 (起始引用号, 引用数, 格内最高盒顶)，
       第 4 个通道放该格楼栋的面积加权平均墙色（第二档远景街区盒的底色）；按格内引用算，跨格大楼的余格也有色 */
    const N = g.n;
    const cellData = g.cellData;
    const cR = new Float64Array(N * N), cG = new Float64Array(N * N), cB = new Float64Array(N * N), cA = new Float64Array(N * N);
    for (let b = 0; b < N * N; b++) {
      const s0 = g.cellStart[b], s1 = s0 + g.cellCount[b];
      for (let r = s0; r < s1; r++) {
        const k = g.refs[r];
        const wp = plan.wall[k];
        const ar = plan.w[k] * plan.d[k];
        cR[b] += ((wp >> 16) & 255) * ar; cG[b] += ((wp >> 8) & 255) * ar; cB[b] += (wp & 255) * ar; cA[b] += ar;
      }
    }
    for (let b = 0; b < N * N; b++) {
      if (cA[b] > 0) {
        const r = Math.max(0, Math.min(255, Math.round(cR[b] / cA[b])));
        const gg = Math.max(0, Math.min(255, Math.round(cG[b] / cA[b])));
        const bl = Math.max(0, Math.min(255, Math.round(cB[b] / cA[b])));
        cellData[b * 4 + 3] = (r << 16) | (gg << 8) | bl;
      }
    }
    if (texBlock) texBlock.dispose();
    texBlock = new THREE.DataTexture(cellData, N, N, THREE.RGBAFormat, THREE.FloatType);
    texBlock.minFilter = texBlock.magFilter = THREE.NearestFilter;
    texBlock.generateMipmaps = false;
    texBlock.needsUpdate = true;

    if (texRef) texRef.dispose();
    texRef = new THREE.DataTexture(g.refData, REFW, g.refRows, THREE.RGBAFormat, THREE.FloatType);
    texRef.minFilter = texRef.magFilter = THREE.NearestFilter;
    texRef.generateMipmaps = false;
    texRef.needsUpdate = true;

    U.uBuild.value = texBuild;
    U.uBlock.value = texBlock;
    U.uBldRef.value = texRef;
    U.uBldRefW.value = REFW;
    U.uAttTex.value = texAtt;
    U.uFeatTex.value = texFeat;
    U.uFeatW.value = TEXW;
    U.uTexW.value = TEXW;
    U.uNx.value = N;
    U.uNz.value = N;
    U.uHalf.value = plan.half;
    U.uPitchX.value = g.cell;
    U.uPitchZ.value = g.cell;
    U.uStX.value = 0;
    U.uStZ.value = 0;
    U.uBlockW.value = g.cell;
    U.uBlockD.value = g.cell;
    U.uMaxTop.value = maxTop + 1.8;
    U.uAccel.value = null;
    info = {
      buildBytes: data.byteLength, blockBytes: cellData.byteLength, refBytes: g.refData.byteLength,
      accelBytes: 0, attBytes: attData.byteLength, featBytes: featData.byteLength,
      texW: TEXW, texH, blocks: g.usedCells,
    };
  }

  function setVisible(on) { mesh.visible = !!on; }

  /** 每帧：算太阳/月亮与昼夜 uniform，换相机射线矩阵，传玩家位置 */
  const _m = new THREE.Matrix4();
  const _sun = new THREE.Vector3();
  const _moon = new THREE.Vector3();

  function update(cam, hour, px, py, pz, shadowOn) {
    /* 6 点日出（东边地平线）→ 12 点最高 → 18 点日落；夜里换月亮当主光（太阳反向）。
       太阳降到地平线下那一刻月亮正好也从对侧地平线升起，两边光强都是 0，切换看不出跳变。 */
    const a = ((hour - 6) / 12) * Math.PI;
    _sun.set(Math.cos(a) * 0.95, Math.sin(a), 0.35).normalize();
    _moon.set(-_sun.x, -_sun.y, -_sun.z);
    const t = Math.min(1, Math.max(0, (_sun.y + 0.03) / 0.30));
    const day = t * t * (3 - 2 * t);
    const night = 1 - day;
    const useMoon = _sun.y < 0.0;
    const mt = Math.min(1, Math.max(0, (_moon.y - 0.02) / 0.28));
    const moonUp = mt * mt * (3 - 2 * mt);

    U.uSunDir.value.copy(useMoon ? _moon : _sun);
    if (useMoon) U.uSunLight.value.copy(C.moon).multiplyScalar(moonUp);
    else U.uSunLight.value.copy(C.sun).multiplyScalar(day);
    U.uHemiSky.value.copy(C.sky).multiplyScalar(0.26 + 0.74 * day);
    U.uHemiGround.value.copy(C.gnd).multiplyScalar(0.22 + 0.78 * day);
    U.uAmb.value.copy(C.amb).multiplyScalar(0.55 + 0.45 * day);
    U.uGlow.value = 0.32 + 0.95 * night;
    U.uFogCol.value.copy(C.fogNight).lerp(C.fogDay, day);
    U.uSkyHorizon.value.copy(C.hozNight).lerp(C.hozDay, day);
    U.uSkyZenith.value.copy(C.zenNight).lerp(C.zenDay, day);
    U.uShadowOn.value = shadowOn ? 1 : 0;
    U.uPlayer.value.set(px, py, pz);

    cam.updateMatrixWorld();
    cam.matrixWorldInverse.copy(cam.matrixWorld).invert();
    _m.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    curVP.copy(_m);
    U.uInvVP.value.copy(_m).invert();
    RU.uEpoch.value = Math.floor((((hour % 24) + 24) % 24) * 96.0);

    const cw = renderer.domElement.width, ch = renderer.domElement.height;
    U.uRes.value.set(cw, ch);
    U.uPixAng.value = (2 * Math.tan((cam.fov * Math.PI) / 360)) / Math.max(1, ch);
  }

  function setAccel(on) { U.uAccelOn.value = on ? 1 : 0; return U.uAccelOn.value > 0.5; }
  function setAttBound(on) { U.uAttBound.value = on ? 1 : 0; return U.uAttBound.value > 0.5; }
  function setCullPack(on) { U.uCullPack.value = on ? 1 : 0; return U.uCullPack.value > 0.5; }
  /* 远景降级（距离换性能）：第一档 uFarOn / 第二档 uFarBlock / 起点距离 uFarDist（米） */
  function setFar(on) { U.uFarOn.value = on ? 1 : 0; return U.uFarOn.value > 0.5; }
  function setFarBlock(on) { U.uFarBlock.value = on ? 1 : 0; return U.uFarBlock.value > 0.5; }
  function setFarDist(m) { U.uFarDist.value = Math.max(100, Math.min(20000, +m || 1000)); return U.uFarDist.value; }

  /* 启动时提前把当前模式要用的着色器程序一起提交给显卡编译（KHR_parallel_shader_compile）：
     以前三遍各自在第一帧渲染时才拿程序，前一份编完才提交下一份，三份串行等完要一分钟；
     现在一次性全提交、并行编译，还能和数据下载/打包重叠。着色器内容不变，画面不变。 */
  let precompileInfo = null;
  function precompile(rd, cam, opts) {
    if (precompileInfo && precompileInfo.promise) return precompileInfo.promise;
    const parallel = !!rd.extensions.get('KHR_parallel_shader_compile');
    const started = performance.now();
    const gl = rd.getContext();
    const useFast = splitOn && splitPasses === 3 && fastOn && fastSupported && geoActive === geoMat && !reuseOn && !coarseOn
      && !!gl.getExtension('EXT_color_buffer_float');
    if (useFast) {
      const w = Math.max(1, rd.domElement.width), h = Math.max(1, rd.domElement.height);
      ensureFast(w, h);
      ensureShadow(w, h);
      const list = [fpIslCityMat, fpIslElevMat];
      if (!opts || opts.shadow !== false) list.push(shadowMat);
      list.push(fpBaseMat, ...skinMats);
      /* 反射求交/反射着色只在开反射时用：默认关反射时先不编（冷启动少编 5 份大程序），
         等真开反射时再并发编译补上，首屏不被它们拖住。 */
      const wantRefl = !!(opts && opts.refl);
      const reflMats = [fpRgeoCityMat, fpRshadeMat];
      if (wantRefl) list.push(...reflMats);
      const makeSc = (sub) => {
        const s = new THREE.Scene();
        s.fog = scene.fog;   /* 程序缓存键里有 scene.fog：不带雾会让首帧全部重编一遍 */
        for (const m of sub) {
          const g = new THREE.Mesh(mesh.geometry, m);
          g.frustumCulled = false;
          s.add(g);
        }
        return s;
      };
      const info = { programs: list.length + 1, parallel, startedAt: +started.toFixed(1), endAt: 0, wallMs: 0, promise: null, mode: 'fast' };
      precompileInfo = info;
      const prevRT = rd.getRenderTarget();
      /* 编译时切换输出目标：中间段→浮点纹理（首帧不重编），成片段→屏幕 */
      rd.setRenderTarget(null);
      const p2 = rd.compileAsync(presentScene, presentCam);
      rd.setRenderTarget(fpBase);
      /* 第三个参数传真实场景：只编译临时场景里的材质，但雾/灯光/阴影状态按真实场景取，
         程序缓存键才和 render(scene, camera) 一致，首帧不会再同步重编。 */
      const pp = rd.compileAsync(makeSc(list), cam, scene);
      info.promise = Promise.all([pp, p2]).then(() => {
        rd.setRenderTarget(prevRT);
        if (wantRefl) reflReady = true;
        info.endAt = +performance.now().toFixed(1);
        info.wallMs = +(info.endAt - started).toFixed(1);
        console.info(`[函数城市] 着色器并行预编译完成：${info.programs} 个程序，${info.wallMs} ms（拆段并行${wantRefl ? '' : '，反射段按需编译'}）`);
      }).catch((err) => {
        rd.setRenderTarget(prevRT);
        console.warn('[函数城市] 着色器预编译失败（首帧会再同步编译一次）', err);
      });
      return info.promise;
    }
    const list = [];
    if (splitOn && !reuseOn && !coarseOn) {
      list.push(geoActive);
      if (splitPasses === 3) {
        if (!opts || opts.shadow !== false) list.push(shadowMat);
        list.push(shade3Mat);
      } else {
        list.push(shadeMat);
      }
    } else if (reuseOn) {
      list.push(reuseMat);
    } else {
      list.push(mat);
    }
    const sc = new THREE.Scene();
    sc.fog = scene.fog;   /* 同 fast 分支：缓存键与真实渲染场景一致 */
    for (const m of list) {
      const g = new THREE.Mesh(mesh.geometry, m);
      g.frustumCulled = false;
      sc.add(g);
    }
    const info = { programs: list.length, parallel, startedAt: +started.toFixed(1), endAt: 0, wallMs: 0, promise: null, mode: 'legacy' };
    precompileInfo = info;
    info.promise = rd.compileAsync(sc, cam).then(() => {
      info.endAt = +performance.now().toFixed(1);
      info.wallMs = +(info.endAt - started).toFixed(1);
      console.info(`[函数城市] 着色器并行预编译完成：${info.programs} 个程序，${info.wallMs} ms（并行编译${parallel ? '可用' : '不可用，退回同步编译'}）`);
    }).catch((err) => {
      console.warn('[函数城市] 着色器预编译失败（首帧会再同步编译一次）', err);
    });
    return info.promise;
  }

  return {
    setInstPlan, setVisible, update, uniforms: U, mesh, render, setReuse, resetHistory, setCoarse, setSplit, setGeoDiag, setAccel, setAttBound, setCullPack, precompile, setFast,
    setIsland, setRoadLayer, setMarksLayer, setLayer, getLayer, planInfo, setFar, setFarBlock, setFarDist, setOverlay, setHideBuilding,
    get precompileInfo() { return precompileInfo; },
    isBuildingKept(k) { return !keptSet || keptSet.has(k); },
    get accelOn() { return U.uAccelOn.value > 0.5; },
    get farOn() { return U.uFarOn.value > 0.5; },
    get farBlockOn() { return U.uFarBlock.value > 0.5; },
    get farDist() { return U.uFarDist.value; },
    get reuseOn() { return reuseOn; },
    get reuseSupported() { return reuseSupported; },
    get histValid() { return histValid; },
    get coarseOn() { return coarseOn; },
    get coarseScale() { return coarseScale; },
    get coarseSupported() { return coarseSupported; },
    get splitOn() { return splitOn; },
    get splitPasses() { return splitPasses; },
    get splitSupported() { return splitSupported; },
    get info() { return info; },
  };
}
