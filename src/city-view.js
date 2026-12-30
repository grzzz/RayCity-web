/**
 * city-view.js — 函数城市的「镜头里那部分」
 *
 * 整座城的楼只交一次绘制调用：一个单位盒子 × 十几万个实例，
 * 每栋楼只带几十个数字（位置、尺寸、楼型、层数、几个颜色），
 * 窗户 / 楼层线 / 店面 / 雨棚 / 屋顶女儿墙全在片元着色器里按参数现场算：
 *   · 没有贴图、没有 UV、没有 mip
 *   · 窗格用像素足迹做解析覆盖率（离远了自动退化成平均色，不闪）
 *   · 深度/遮挡全交给显卡的裁剪与深度比较，CPU 不做任何剔除
 *
 * 两种皮肤（uSkin）：
 *   0 盒子（参照）：通用的窗格 / 楼层线 / 店面，不针对某一栋楼
 *   1 函数楼：商业门脸按 tools/模型/src/arch/build-retail.js 的尺寸规则逐条改写成
 *     逐像素函数 —— 勒脚 0.28、玻璃幕 0.47→底层高-0.75、竖梃每 1.25 m、门偏 26%、
 *     门楣板、灯箱、条纹遮阳篷、竖招、上层窗 1.15×1.45 每 2.3 m 一扇、女儿墙 0.42 + 压顶。
 *     同一栋楼只是「在哪儿算」变了：不建网格、不存模板。
 *
 * 整城盒子与 RAY 函数楼共用同一套楼型尺寸 / 朝向数据。
 */

import * as THREE from '../vendor/three.module.js';
import { KINDS, PITCH_X, PITCH_Z, ST_X, ST_Z, BLOCK_D } from './city-plan.js';

/** 商业街铺在 KINDS 里的下标：着色器里用它区分「街铺（buildShophouse）」和零售小店（build-retail） */
export const SHOP_KIND_IDX = KINDS.findIndex((k) => k.kind === 'shophouse');

/* ============================================================ 照明 / 天气 */

/** 太阳方向（与游戏白天同一套色温；近景真实模型的灯光与着色器共用这一组数） */
export const SUN_DIR = new THREE.Vector3(0.45, 0.78, 0.36).normalize();

export const SUN_INTENSITY = 4.2;
export const HEMI_INTENSITY = 0.42;
export const AMB_INTENSITY = 0.03;

export const SKY_HORIZON = 0xcddcea;
export const SKY_ZENITH = 0x4d82c4;
export const FOG_DENSITY = 0;   // 不设雾：整城远近一个样，视线能一直看到城边

/* ============================================================ 着色器 */

const CITY_VERT = /* glsl */`
attribute vec3 aPos;
attribute vec3 aDim;
attribute vec4 aA;      // seed, style, floors, floorH
attribute vec4 aB;      // firstH(一层挑高), shop, kindIdx, plinth(勒脚高)
attribute vec3 aWall;
attribute vec3 aTrim;
attribute vec3 aRoof;
attribute vec3 aGlass;
attribute vec3 aFrame;  // 店面窗框 / 门框色
attribute vec3 aBand;   // 门楣板 / 女儿墙 / 窗台色
attribute vec3 aSign;   // 灯箱底色
attribute float aVis;

uniform float uSkin;
uniform float uHalf;
uniform float uPitchZ;
uniform float uBlockOffZ;
uniform float uShopKind;   // 商业街铺的 kindIdx（aB.z）

varying vec3 vWorld;
varying vec3 vNormal;
varying vec3 vLocal;
varying vec3 vDim;
varying vec4 vA;
varying vec4 vB;
varying vec3 vWall;
varying vec3 vTrim;
varying vec3 vRoof;
varying vec3 vGlass;
varying vec3 vFrame;
varying vec3 vBand;
varying vec3 vSign;
varying float vFront;

void main() {
  // 盒顶 = 楼高（aB.w 现在是勒脚高，不再承载屋顶设备高；多边形画法已停用，仅保持可编译）
  float topY = aDim.y;
  // 商业街铺：墙顶留出一层标准层 + 女儿墙余量（原 roofH 不再经 aB.w 传入）
  if (uSkin > 0.5 && abs(aB.z - uShopKind) < 0.5) topY = aDim.y - aA.w + 0.4;
  vec3 local = position * vec3(aDim.x, topY, aDim.z);
  vec3 world = local + aPos;
  // 真楼接管时 aVis=0：整栋坍缩成一个点，不产生任何片元
  world = mix(vec3(0.0, -3000.0, 0.0), world, aVis);

  // 朝街面：楼在街区中心以南 → 正面朝 -z（面对南侧街道），否则朝 +z
  float bc = floor((aPos.z + uHalf) / uPitchZ) * uPitchZ + uBlockOffZ - uHalf;
  vFront = aPos.z < bc ? -1.0 : 1.0;

  vLocal = local;
  vDim = vec3(aDim.x, topY, aDim.z);
  vWorld = world;
  vNormal = normal;
  vA = aA;
  vB = aB;
  vWall = aWall;
  vTrim = aTrim;
  vRoof = aRoof;
  vGlass = aGlass;
  vFrame = aFrame;
  vBand = aBand;
  vSign = aSign;

  gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
}
`;

/* ============================================================ 楼皮（函数楼 ?m=func 与像素射线 ?m=ray 共用同一份）
 * 输入是下面这些全局量：vLocal / vDim / vA / vB / vWall / vTrim / vRoof / vGlass / vFrame / vBand / vSign
 * 以及 vWorld / vFront；在普通着色器里它们是 varying，在射线模式里是命中后填进去的全局变量。
 * 注意：vDim.y 是「盒顶」= 商业楼的女儿墙压顶高（h - roofH + 0.42），非商业楼就是整栋高 h。 */

/* ============================================================ 立面排版（SKIN_GLSL 与规则小件共用唯一一套公式）
   设计口径（米）：竖向所有尺寸渲染时统一 ×FVS=1.2（即「所有层高 +20%」，水平开间/窗宽/门宽不变）。
   firstH = 一层层高 G（vB.x，已 ×1.2）；fh = 标准层层高（vA.w，已 ×1.2）；floors = 总层数（含一层）；
   plinth = 勒脚高（vB.w，已 ×1.2）；y=0 = 临街正面地面基准 yRef；vDim.y = 闭合立面高 H = G + (floors−1)·fh + 女儿墙 P。
   kind = vB.z（0 tenement / 1 stonehouse / 2 shack / 3 house / 4 rowhouse / 5 mansion / 6 shophouse /
   7 convenience / 8 fastfood / 9 bar / 10 bistro / 11 apartment / 12 office / 13 hotel / 14 supermarket / 15 landmark / 16 cbd）。 */
export const FACADE_LAYOUT_GLSL = /* glsl */`
const float FVS = 1.2;

float ruleKindPitch(float k) {
  if (k < 0.5) return 3.0;
  if (k < 1.5) return 3.0;
  if (k < 2.5) return 2.7;
  if (k < 3.5) return 2.9;
  if (k < 4.5) return 2.8;
  if (k < 5.5) return 3.3;
  if (k > 10.5 && k < 11.5) return 3.3;
  return 2.8;
}
float ruleKindWinW(float k) {
  if (k < 0.5) return 1.35;
  if (k < 1.5) return 1.30;
  if (k < 2.5) return 1.00;
  if (k < 3.5) return 1.30;
  if (k < 4.5) return 1.30;
  if (k < 5.5) return 1.55;
  if (k > 10.5 && k < 11.5) return 2.10;
  return 1.20;
}
float ruleKindWinH(float k) {
  if (k < 0.5) return 1.50;
  if (k < 1.5) return 1.50;
  if (k < 2.5) return 1.05;
  if (k < 3.5) return 1.45;
  if (k < 4.5) return 1.45;
  if (k < 5.5) return 1.60;
  if (k > 10.5 && k < 11.5) return 1.55;
  return 1.45;
}
float ruleKindSill(float k) {
  if (k < 0.5) return 0.90;
  if (k < 1.5) return 0.90;
  if (k < 2.5) return 0.95;
  if (k < 3.5) return 0.90;
  if (k < 4.5) return 0.90;
  if (k < 5.5) return 0.95;
  if (k > 10.5 && k < 11.5) return 0.90;
  return 0.90;
}
float ruleKindGSill(float k) {
  if (k < 0.5) return 1.22;
  if (k < 1.5) return 1.30;
  if (k < 2.5) return 1.10;
  if (k < 3.5) return 1.25;
  if (k < 4.5) return 1.35;
  if (k < 5.5) return 1.70;
  return 1.30;
}
float ruleKindGWinH(float k) {
  if (k < 0.5) return 1.50;
  if (k < 1.5) return 1.50;
  if (k < 2.5) return 1.05;
  if (k < 3.5) return 1.45;
  if (k < 4.5) return 1.45;
  if (k < 5.5) return 1.70;
  return 1.45;
}
float ruleParapetH(float kind, float H) {
  if (kind > 1.5 && kind < 2.5) return 0.60;                 // shack
  if (kind > 4.5 && kind < 5.5) return 1.10;                 // mansion
  if (kind > 11.5 && kind < 13.5) return 1.15;               // office / hotel
  if (kind > 14.5) return 1.30;                              // landmark / cbd
  if (kind > 10.5 && kind < 11.5) return H >= 24.0 ? 1.10 : 0.90; // apartment
  if (kind > 5.5 && kind < 11.5) return H >= 24.0 ? 1.10 : 0.90;  // 沿街商铺
  return H >= 24.0 ? 1.10 : 0.90;
}
float ruleBayCols(float faceW, float kind) { return max(1.0, floor(faceW / ruleKindPitch(kind) + 0.5)); }
float ruleBayCW(float faceW, float kind) { return faceW / ruleBayCols(faceW, kind); }
/* 门所在开间：公寓（kind 11，底层大堂）取正中一跨；其余住宅按种子挑一整跨 */
float ruleDoorBay(float faceW, float kind, float seed) {
  float cols = ruleBayCols(faceW, kind);
  if (abs(kind - 11.0) < 0.5) return floor((cols - 1.0) * 0.5);
  return clamp(floor(fract(seed * 5.7) * cols), 0.0, cols - 1.0);
}
float ruleDoorU(float faceW, float kind, float seed) {
  return (ruleDoorBay(faceW, kind, seed) + 0.5) * ruleBayCW(faceW, kind);
}
/* 雨棚半宽：不超出本开间（公寓大堂可以略宽出开间） */
float ruleCanopyHalf(float faceW, float kind) {
  float cw = ruleBayCW(faceW, kind);
  if (abs(kind - 11.0) < 0.5) return min(2.1, cw * 0.5 + 0.5);
  return min(1.35, max(0.7, cw * 0.5 - 0.15));
}
/* 门板顶高（离地，世界口径）：公寓大堂双开玻璃门 2.55 m（设计值 ×FVS），其余住宅 2.15 m（×FVS） */
float ruleDoorTop(float style, float plinth) { return plinth + (style > 3.5 ? 2.55 : 2.15) * FVS; }

/* 商业店面门参数（设计米制；shopFront 设计空间用，fillAttBoxes 同表 ×FVS） */
float ruleShopLobby(float kind) {
  if (abs(kind - 12.0) < 0.5 || abs(kind - 13.0) < 0.5 || abs(kind - 15.0) < 0.5 || abs(kind - 16.0) < 0.5) return 1.0;
  return 0.0;
}
float ruleShopDoorW(float kind) {
  if (abs(kind - 6.0) < 0.5) return 1.15;
  if (abs(kind - 7.0) < 0.5) return 1.00;
  if (abs(kind - 8.0) < 0.5) return 1.50;
  if (abs(kind - 9.0) < 0.5 || abs(kind - 10.0) < 0.5) return 1.00;
  if (abs(kind - 12.0) < 0.5) return 1.80;
  if (abs(kind - 13.0) < 0.5) return 2.00;
  if (abs(kind - 14.0) < 0.5) return 1.60;
  if (abs(kind - 15.0) < 0.5) return 1.80;
  if (abs(kind - 16.0) < 0.5) return 1.80;
  return 1.00;
}
float ruleShopDoorH(float kind) {
  if (abs(kind - 6.0) < 0.5) return 2.42;
  if (abs(kind - 7.0) < 0.5) return 2.30;
  if (abs(kind - 8.0) < 0.5) return 2.45;
  if (abs(kind - 9.0) < 0.5 || abs(kind - 10.0) < 0.5) return 2.40;
  if (abs(kind - 12.0) < 0.5) return 2.85;
  if (abs(kind - 13.0) < 0.5) return 3.00;
  if (abs(kind - 14.0) < 0.5) return 2.60;
  if (abs(kind - 15.0) < 0.5) return 2.90;
  if (abs(kind - 16.0) < 0.5) return 3.00;
  return 2.42;
}
float ruleShopDoorX(float faceW, float doorW, float kind) {
  float gx0 = -faceW * 0.5 + 0.8, gx1 = faceW * 0.5 - 0.8;
  float glassW = max(2.0, gx1 - gx0);
  float glassX = (gx0 + max(gx1, gx0 + 2.0)) * 0.5;
  if (ruleShopLobby(kind) > 0.5) return glassX;
  return clamp(glassX + glassW * 0.26, gx0 + doorW * 0.5 + 0.16, gx1 - doorW * 0.5 - 0.16);
}
float ruleShopSignH(float Gd) { return clamp(0.22 * Gd, 0.55, 1.05); }

/* 住宅/公寓窗格（规则小件与楼皮同口径）：给定墙面坐标 u、高度 y（世界、yRef 起算），返回当前这格的窗矩形（世界 y）。
   frontMask=1 表示朝街正面（门所在开间整格无窗）；uf：-1 地面层，>=0 二层及以上；ok=0 表示这格没窗。 */
struct BayWin { float colId; float cw; float uf; float u0; float u1; float y0; float y1; float ok; };
BayWin ruleBayWin(float u, float y, float faceW, float kind, float seed, float fh, float firstH, float plinth, float floors, float frontMask) {
  BayWin W;
  W.cw = ruleBayCW(faceW, kind);
  W.colId = floor(u / W.cw);
  W.uf = -9.0; W.u0 = 0.0; W.u1 = 0.0; W.y0 = 0.0; W.y1 = 0.0; W.ok = 0.0;
  float cw = W.cw;
  float winW = ruleKindWinW(kind);
  float wx0 = clamp(0.5 - winW / (2.0 * cw), 0.04, 0.46);
  float wx1 = clamp(0.5 + winW / (2.0 * cw), 0.54, 0.96);
  float yd = y / FVS, firstHd = firstH / FVS, fhd = fh / FVS;
  if (yd < firstHd) {
    if (abs(kind - 11.0) < 0.5) return W;                       // 公寓底层大堂：不做住宅窗格
    if (frontMask > 0.5 && abs(W.colId - ruleDoorBay(faceW, kind, seed)) < 0.5) return W;
    W.uf = -1.0;
    W.u0 = (W.colId + wx0) * cw; W.u1 = (W.colId + wx1) * cw;
    float gs = ruleKindGSill(kind), gh = ruleKindGWinH(kind);
    W.y0 = gs * FVS; W.y1 = (gs + gh) * FVS;
    W.ok = 1.0;
    return W;
  }
  float uf = floor((yd - firstHd) / fhd);
  if (uf < 0.0 || uf > floors - 1.5) return W;
  W.uf = uf;
  float base = firstH + uf * fh;
  W.u0 = (W.colId + wx0) * cw; W.u1 = (W.colId + wx1) * cw;
  float sillD = ruleKindSill(kind), hD = ruleKindWinH(kind);
  W.y0 = base + sillD * FVS;
  W.y1 = W.y0 + hD * FVS;
  W.ok = 1.0;
  return W;
}
`;

export const SKIN_GLSL = /* glsl */`
float gGlass;   // 1 = 当前像素画在玻璃上（射线模式据此给窗玻璃加环境反射）

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float hash11(float p) {
  p = fract(p * 0.1031);
  p *= p + 33.33;
  p *= p + p;
  return fract(p);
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

// [a,b] 区间被像素足迹（半宽 w）盖住的比例。
// w 按距离变大 → 覆盖率自动退化成区间长度；uAA=0 时用硬 step（远景会闪）。
float band(float x, float a, float b, float w) {
  if (uAA < 0.5) {
    return step(a, x) - step(b, x);
  }
  return smoothstep(a - w, a + w, x) - smoothstep(b - w, b + w, x);
}

/* 楼皮函数只在表面/规则/凸出件对应的着色程序里展开；按路径拆开后各程序不再带上用不到的分支 */
#if !defined(SKIN_PATH_ATT) && !defined(SKIN_PATH_RULE)
/* ============================================================ 函数楼：商业门脸
   分带（设计米制，渲染时竖向 ×FVS=1.2）：
     勒脚/台基 [0, plinth] → 橱窗玻璃 [plinth, gy1]（门占其中 [plinth, plinth+doorH]）
     → 遮阳篷带 [gy1+0.05, gy1+0.27]（仅非大堂）→ 招牌带 [gy1+fasciaGap+0.04, G−0.08]（灯箱 + 字带）
     → 一层顶板线 G → 标准层由 upperFloors / upperFloorsSH 画 → 女儿墙 [H−P, H] 纯实墙 + 压顶。
   门顶永远低于玻璃顶（gy1 ≥ doorT+0.06），招牌带不跨过一层顶板线（顶 = G−0.08）。 */
#if !defined(SKIN_PLAIN_ONLY) && !defined(SKIN_STREET_ONLY)
vec3 shopFront(float u, float y, float faceW, float fwu, float fwy, vec3 N, vec3 wall, out float glow) {
  y /= FVS; fwy /= FVS;                       // 进入设计空间：下面全部是规格表里的设计米数
  float Gd = vB.x / FVS, plinthD = vB.w / FVS;
  float seed = vA.x, style = vA.y, kind = vB.z;
  float gx0 = -faceW * 0.5 + 0.8, gx1 = faceW * 0.5 - 0.8;
  float glassW = max(2.0, gx1 - gx0);
  float glassX = (gx0 + max(gx1, gx0 + 2.0)) * 0.5;
  float lobby = ruleShopLobby(kind);
  float gy0 = plinthD;
  float doorW = ruleShopDoorW(kind);
  float doorH = ruleShopDoorH(kind);
  float doorX = ruleShopDoorX(faceW, doorW, kind);
  float doorT = gy0 + doorH;
  float signH = ruleShopSignH(Gd);
  float awH = (1.0 - lobby) * 0.26;
  float gy1 = max(doorT + 0.06, Gd - 0.08 - signH - awH);
  float fascia0 = gy1 + awH + 0.04;
  float fascia1 = Gd - 0.08;
  float mullStep = lobby > 0.5 ? 1.9 : ((abs(kind - 14.0) < 0.5) ? 1.8 : ((abs(kind - 8.0) < 0.5 || abs(kind - 9.0) < 0.5 || abs(kind - 10.0) < 0.5) ? 1.5 : 1.25));
  vec3 col = wall;
  glow = 0.0;

  /* ---- 玻璃幕：透过去是店堂（浅墙 + 货架暗带 + 顶灯带），玻璃本身只加一层天光反射 ---- */
  float inG = band(u, gx0, gx1, 0.5 * fwu) * band(y, gy0, gy1, 0.5 * fwy);
  if (inG > 0.001) {
    float shelf = step(0.45, hash11(floor(u / 1.6) + seed * 91.0)) * band(y, gy0 + 0.08, min(gy0 + 1.48, gy1 - 0.35), 0.5 * fwy);
    float shelfLine = band(fract(y / 0.45), 0.0, 0.14, fwidth(y) / 0.45 * 0.5);
    vec3 room = vec3(0.42, 0.37, 0.30) * (0.9 + 0.2 * vnoise(vec2(u * 0.8, y * 0.8) + seed * 3.0));
    room = mix(room, vec3(0.16, 0.15, 0.13), shelf);
    room = mix(room, vec3(0.10, 0.09, 0.08), shelf * shelfLine);
    room = mix(room, vec3(0.95, 0.88, 0.70), band(y, gy1 - 0.26, gy1 - 0.08, 0.5 * fwy) * 0.6);
    /* 写字楼/酒店/塔楼大堂：通透大堂色（暖灰地面 + 顶棚灯带），不是货架 */
    vec3 lobbyRoom = vec3(0.40, 0.37, 0.32) * (0.9 + 0.18 * vnoise(vec2(u * 0.5, y * 0.7) + seed * 5.0));
    lobbyRoom = mix(lobbyRoom, vec3(0.88, 0.80, 0.62), band(y, gy1 - 0.30, gy1 - 0.12, 0.5 * fwy) * 0.55);
    room = mix(room, lobbyRoom, lobby);
    vec3 V = normalize(cameraPosition - vWorld);
    float fres = pow(1.0 - max(dot(skinWorldN(N), V), 0.0), 3.0);
    vec3 glass = mix(vec3(0.80, 0.88, 0.90), uHemiSky * 1.2 + vec3(0.25), fres * 0.75);
    col = mix(col, mix(room, glass, 0.22 + 0.6 * fres), inG);
    glow += (0.06 + 0.03 * lobby) * inG;
  }

  /* ---- 门：铝框 + 整片玻璃 + 推杆（宽度/高度按楼型：大堂双开门、快餐、商超各不一样） ---- */
  float inDoor = step(abs(u - doorX), doorW * 0.5) * band(y, gy0, doorT, 0.5 * fwy);
  {
    float f = band(abs(u - doorX), doorW * 0.5 - 0.03, doorW * 0.5 + 0.06, 0.5 * fwu) * band(y, gy0, doorT + 0.06, 0.5 * fwy)
            + band(y, doorT, doorT + 0.10, 0.5 * fwy) * band(abs(u - doorX), 0.0, doorW * 0.5 + 0.06, 0.5 * fwu);
    /* 大堂双开门：中间一道竖框 + 两扇门各自的推杆 */
    float midMull = lobby * band(abs(u - doorX), 0.0, 0.045, 0.5 * fwu);
    float pullU = lobby > 0.5 ? abs(abs(u - doorX) - doorW * 0.22) : abs(u - doorX);
    vec3 dg = mix(vec3(0.62, 0.74, 0.78), uHemiSky + vec3(0.2), 0.35);
    col = mix(col, dg, inDoor * 0.85);
    col = mix(col, vFrame, clamp(max(f, midMull * inDoor), 0.0, 1.0));
    col = mix(col, vec3(0.69, 0.54, 0.24), band(y, gy0 + 1.08, gy0 + 1.13, 0.5 * fwy) * band(pullU, 0.0, 0.16, 0.5 * fwu) * inDoor);
  }
  gGlass = clamp(max(inG, inDoor), 0.0, 1.0);

  /* ---- 竖梃按楼型间距 + 上下横梃 + 大堂高玻璃加一道横梃（门洞里不穿） ---- */
  {
    float n = max(2.0, floor(glassW / mullStep + 0.5));
    float cw = glassW / n;
    float mu = (u - glassX) / cw;
    float mull = 1.0 - band(fract(mu), 0.045, 0.955, 0.5 * fwu / cw);
    mull *= 1.0 - inDoor;
    float rail = band(y, gy1 - 0.10, gy1, 0.5 * fwy) + band(y, gy0, gy0 + 0.08, 0.5 * fwy) * (1.0 - inDoor);
    if (lobby > 0.5 && gy1 - doorT > 1.3) rail += band(y, doorT + 0.34, doorT + 0.42, 0.5 * fwy);
    float fr = max(mull * band(y, gy0, gy1, 0.5 * fwy), rail * band(u, gx0, gx1, 0.5 * fwu));
    col = mix(col, vFrame, clamp(fr, 0.0, 1.0));
  }

  /* ---- 招牌带：整条门楣板 + 内嵌灯箱（底色 + 中间一条浅色字带） ---- */
  col = mix(col, vBand, band(y, fascia0, fascia1, 0.5 * fwy) * band(u, gx0 - 0.05, gx1 + 0.05, 0.5 * fwu));
  {
    float lb0 = fascia0 + 0.06, lb1 = fascia1 - 0.06;
    float lb = band(y, lb0, lb1, 0.5 * fwy) * band(u, glassX - (glassW - 0.1) * 0.5, glassX + (glassW - 0.1) * 0.5, 0.5 * fwu);
    float wy0 = mix(lb0, lb1, 0.30), wy1 = mix(lb0, lb1, 0.72);
    vec3 sc = mix(vSign, vec3(0.93, 0.91, 0.86), band(y, wy0, wy1, 0.5 * fwy) * 0.85);
    col = mix(col, sc, lb);
    glow += 0.26 * lb;
  }

  /* ---- 遮阳篷：条纹，挂在招牌带下、比玻璃窄（写字楼/酒店/塔楼大堂不做条纹篷） ---- */
  if (lobby < 0.5) {
    float aw = band(y, gy1 + 0.05, gy1 + 0.27, 0.5 * fwy) * band(u, glassX - glassW * 0.41, glassX + glassW * 0.41, 0.5 * fwu);
    vec3 ac = mix(vBand, vSign, step(0.5, fract((u - glassX) / 0.55)));
    col = mix(col, ac * 0.92, aw);
  }

  /* ---- 挑出竖招：右侧墙垛（只占一层，不跨层） ---- */
  {
    float vs0 = max(0.55, plinthD + 0.35);
    float vs1 = min(fascia1 - 0.12, vs0 + 1.55);
    float bl = band(u, faceW * 0.5 - 0.67, faceW * 0.5 - 0.17, 0.5 * fwu) * band(y, vs0, vs1, 0.5 * fwy);
    col = mix(col, vSign, bl);
    col = mix(col, vec3(0.93, 0.91, 0.86), bl * band(fract(y / 0.6), 0.35, 0.55, fwidth(y) / 0.6 * 0.5) * 0.8);
  }

  /* ---- 勒脚（stallriser） ---- */
  col = mix(col, uBase, band(y, -20.0, plinthD + 0.02, 0.5 * fwy));
  return col;
}
#endif

#ifndef SKIN_PLAIN_ONLY
vec3 shopBack(float u, float y, float faceW, float fwu, float fwy, vec3 wall) {
  vec3 col = mix(wall, uBase, band(y, -20.0, 0.28, 0.5 * fwy));
  /* 后门（卸货门）0.9 × 2.02，灰扇 + 框 */
  float du = faceW * 0.5 - 1.25;
  float dr = band(abs(u - du), 0.0, 0.45, 0.5 * fwu) * band(y, 0.15, 2.17, 0.5 * fwy);
  col = mix(col, vec3(0.45, 0.47, 0.48), dr);
  float df = band(abs(u - du), 0.45, 0.52, 0.5 * fwu) * band(y, 0.15, 2.22, 0.5 * fwy)
           + band(y, 2.17, 2.22, 0.5 * fwy) * band(abs(u - du), 0.0, 0.52, 0.5 * fwu);
  col = mix(col, vFrame, clamp(df, 0.0, 1.0));
  /* 空调外机 + 风扇圈 */
  float au = -faceW * 0.5 + 0.95;
  float ac = band(abs(u - au), 0.0, 0.37, 0.5 * fwu) * band(y, 1.14, 1.70, 0.5 * fwy);
  col = mix(col, vec3(0.62, 0.63, 0.62), ac);
  col = mix(col, vec3(0.18, 0.18, 0.18), ac * (1.0 - smoothstep(0.15, 0.17, length(vec2(u - au, y - 1.42)))));
  return col;
}

vec3 shopSide(float u, float y, float faceW, float fwu, float fwy, vec3 wall) {
  vec3 col = mix(wall, uBase, band(y, -20.0, 0.28, 0.5 * fwy));
  /* 侧墙高窗 0.8 × 0.9，中心 2.0，位置按种子偏 */
  float eU = (hash11(vA.x * 7.0 + 21.0) - 0.5) * max(0.4, faceW - 3.6);
  float win = band(abs(u - eU), 0.0, 0.40, 0.5 * fwu) * band(y, 1.55, 2.45, 0.5 * fwy);
  col = mix(col, vFrame, band(abs(u - eU), 0.0, 0.47, 0.5 * fwu) * band(y, 1.48, 2.52, 0.5 * fwy));
#ifdef RAY_GLASS_NEUTRAL
  col = mix(col, vec3(0.090, 0.094, 0.098), win);
#else
  col = mix(col, mix(vGlass, uHemiSky + vec3(0.15), 0.3), win);
#endif
  gGlass = max(gGlass, win);
  col = mix(col, vBand, band(y, 1.40, 1.48, 0.5 * fwy) * band(abs(u - eU), 0.0, 0.52, 0.5 * fwu));
  /* 落水管 */
  col = mix(col, vec3(0.54, 0.56, 0.57), band(abs(u), faceW * 0.5 - 0.34, faceW * 0.5 - 0.22, 0.5 * fwu) * step(y, vDim.y - 0.5));
  return col;
}
#endif

/* 上层（设计米制，y/fwy 进来先 ÷FVS）：
   · 写字楼（kind 12，层间板 0.85）/ 地标·CBD（kind 15/16，层间板 0.95）：单元式玻璃幕墙 1.6 m 模数 + 0.10 顶横梃；
   · 酒店（kind 13）：横向带形窗，3.8 m 一跨、窗 3.0×1.65、窗台 0.80、窗上墙 1.05、层间线 0.10；
   · 其余沿街商业（kind 6..10、14）：面宽两侧各留 0.8，均分 2–5 扇窗，窗 1.20×1.45、窗台 0.90，窗顶距楼板 ≥0.45。
   顶层硬约束：上层窗只画到第 floors−1 层（fy < floors−1），女儿墙带 [H−P, H] 不参与；玻璃顶 ≤ H−P−0.35。 */
#if !defined(SKIN_PLAIN_ONLY) && !defined(SKIN_STREET_ONLY)
vec3 upperFloors(float u, float y, float faceW, float fwu, float fwy, vec3 col) {
  y /= FVS; fwy /= FVS;
  float Gd = vB.x / FVS, fhd = vA.w / FVS, floors = vA.z, kind = vB.z;
  float fy = (y - Gd) / fhd;
  if (fy < 0.0 || fy >= floors - 1.0) return col;   // G = 一层层高；上方是一层以外的标准层（共 floors-1 层）
  float fl = floor(fy), cy = fract(fy);
  bool curtain = abs(kind - 12.0) < 0.5 || abs(kind - 15.0) < 0.5 || abs(kind - 16.0) < 0.5;
  if (curtain) {
    float sp = kind > 14.5 ? 0.95 : 0.85;
    float transH = 0.10;
    float bays = max(1.0, floor(faceW / 1.6 + 0.5));
    float cw = faceW / bays;
    float ux = u / cw;
    float cx = fract(ux);
    float colId = floor(ux);
    float y0g = sp / fhd, y1g = 1.0 - transH / fhd;
    float win = band(cx, 0.045, 0.955, 0.5 * fwu / cw) * band(cy, y0g, y1g, 0.5 * fwy / fhd);
    col = mix(col, mix(vTrim, vFrame, 0.30) * 0.80, band(cy, 0.0, y0g, 0.5 * fwy / fhd) * 0.92);
    float mull = 1.0 - band(cx, 0.045, 0.955, 0.5 * fwu / cw);
    float trans = band(cy, y1g, 1.0, 0.5 * fwy / fhd);
    col = mix(col, mix(vFrame, uCoping, 0.30), clamp(mull * band(cy, y0g, 1.0, 0.5 * fwy / fhd) + trans, 0.0, 1.0) * 0.92);
    vec2 cid = vec2(fl * 7.0 + colId, vA.x * 97.0);
    float gh = hash21(cid);
#ifdef RAY_GLASS_NEUTRAL
    vec3 glass = vec3(0.090, 0.094, 0.098) * (0.76 + 0.48 * gh);
    glass = mix(glass, vec3(0.40, 0.41, 0.42), 0.16 * smoothstep(y0g, 1.0, cy));
#else
    vec3 glass = vGlass * (0.72 + 0.60 * gh);
    glass = mix(glass, vec3(0.45, 0.58, 0.68), 0.22 * smoothstep(y0g, 1.0, cy));
#endif
    col = mix(col, glass, win);
    gGlass = max(gGlass, win);
    return col;
  }
  if (abs(kind - 13.0) < 0.5) {
    /* 酒店：横向带形窗（两侧各留 0.4，3.8 m 一跨；窗 3.0×1.65，窗台 0.80，窗顶 2.45，窗上墙 1.05） */
    float nBay = max(1.0, floor((faceW - 0.8) / 3.8 + 0.5));
    float cw = (faceW - 0.8) / nBay;
    float bx = (u + faceW * 0.5 - 0.4) / cw;
    float inB = step(0.0, bx) * (1.0 - step(nBay, bx));
    float fx = fract(bx), bay = floor(bx);
    float wW = min(3.0, cw - 0.5);
    float wx = band(fx, 0.5 - wW / (2.0 * cw), 0.5 + wW / (2.0 * cw), 0.5 * fwu / cw) * inB;
    float wy = band(cy, 0.80 / fhd, 2.45 / fhd, 0.5 * fwy / fhd);
    float win = wx * wy;
    float fr = band(fx, 0.5 - (wW * 0.5 + 0.07) / cw, 0.5 + (wW * 0.5 + 0.07) / cw, 0.5 * fwu / cw)
             * band(cy, 0.73 / fhd, 2.52 / fhd, 0.5 * fwy / fhd) * inB;
    col = mix(col, vFrame, clamp(fr - win, 0.0, 1.0) * 0.92);
    vec2 cid = vec2(fl * 7.0 + bay, vA.x * 97.0);
    float gh = hash21(cid);
#ifdef RAY_GLASS_NEUTRAL
    vec3 g = vec3(0.090, 0.094, 0.098) * (0.76 + 0.48 * gh);
    g = mix(g, vec3(0.40, 0.41, 0.42), 0.16 * smoothstep(0.80 / fhd, 2.45 / fhd, cy));
#else
    vec3 g = vGlass * (0.72 + 0.60 * gh);
    g = mix(g, vec3(0.45, 0.58, 0.68), 0.22 * smoothstep(0.80 / fhd, 2.45 / fhd, cy));
#endif
    col = mix(col, g, win);
    gGlass = max(gGlass, win);
    /* 窗台线脚 + 层间楼板线 */
    col = mix(col, vBand, band(cy, 0.70 / fhd, 0.79 / fhd, 0.5 * fwy / fhd) * inB);
    col = mix(col, vBand, band(cy, 0.0, 0.08 / fhd, 0.5 * fwy / fhd) * 0.55);
    return col;
  }
  /* 其余商业上层：均分 2–5 扇窗，窗 1.20×1.45，窗台 0.90，窗顶距上层楼板 ≥0.45 */
  float gx0 = -faceW * 0.5 + 0.8, gx1 = faceW * 0.5 - 0.8;
  float glassW = max(2.0, gx1 - gx0);
  float nWin = clamp(floor(glassW / 2.8 + 0.5), 2.0, 5.0);
  float cw = glassW / nWin;
  float bx = (u - gx0) / cw;
  float fx = fract(bx);
  float bay = floor(bx);
  float inGlass = step(0.0, bx) * (1.0 - step(nWin, bx));
  float winW = 1.20, sillD = 0.90, winHD = 1.45;
  float wx = band(fx, 0.5 - winW / (2.0 * cw), 0.5 + winW / (2.0 * cw), 0.5 * fwu / cw) * inGlass;
  float wy = band(cy, sillD / fhd, (sillD + winHD) / fhd, 0.5 * fwy / fhd);
  float win = wx * wy;
  float fr = band(fx, 0.5 - (winW * 0.5 + 0.07) / cw, 0.5 + (winW * 0.5 + 0.07) / cw, 0.5 * fwu / cw)
           * band(cy, (sillD - 0.07) / fhd, (sillD + winHD + 0.07) / fhd, 0.5 * fwy / fhd) * inGlass;
  col = mix(col, vFrame, fr * (1.0 - win));
  vec2 cid = vec2(fl * 7.0 + bay, vA.x * 97.0);
#ifdef RAY_GLASS_NEUTRAL
  vec3 g = vec3(0.090, 0.094, 0.098) * (0.76 + 0.48 * hash21(cid));
  g = mix(g, vec3(0.40, 0.41, 0.42), 0.16 * smoothstep(sillD / fhd, (sillD + winHD) / fhd, cy));
#else
  vec3 g = vGlass * (0.70 + 0.62 * hash21(cid));
  g = mix(g, vec3(0.45, 0.58, 0.68), 0.22 * smoothstep(sillD / fhd, (sillD + winHD) / fhd, cy));
#endif
  col = mix(col, g, win);
  gGlass = max(gGlass, win);
  /* 窗台 + 楼层线脚 */
  col = mix(col, vBand, band(cy, (sillD - 0.11) / fhd, (sillD - 0.03) / fhd, 0.5 * fwy / fhd) * inGlass);
  col = mix(col, vBand, band(cy, 0.96, 1.0, 0.5 * fwy / fhd) * 0.5);
  return col;
}
#endif

/* ============================================================ 商业街铺（kind 6）正面
   设计尺带：勒脚 [0, 0.45] → 玻璃/门 [0.45, gy1]（门 1.15×2.42）→ 遮阳篷 [gy1+0.05, gy1+0.27]
   → 招牌带 [gy1+0.30, GH−0.08] → 腰线 GH；所有竖向尺寸渲染时 ×FVS。 */
#ifndef SKIN_PLAIN_ONLY
#if !defined(SKIN_SHOP_ONLY)
vec3 shopFrontSH(float u, float y, float faceW, float fwu, float fwy, vec3 N, vec3 wall, out float glow) {
  y /= FVS; fwy /= FVS;
  float GHd = vB.x / FVS, plinthD = vB.w / FVS;
  float seed = vA.x;
  float sw = clamp(faceW - 3.2, 4.2, 11.0);
  float sx = -0.4;
  float gx0 = sx - sw * 0.5, gx1 = sx + sw * 0.5;
  float doorX = faceW * 0.5 - 1.5;
  float gy0 = plinthD;
  float doorH = 2.42;
  float doorT = gy0 + doorH;
  float signH = ruleShopSignH(GHd);
  float gy1 = max(doorT + 0.06, GHd - 0.08 - signH - 0.26);
  float fascia0 = gy1 + 0.30, fascia1 = GHd - 0.08;
  vec3 col = wall;
  glow = 0.0;
  vec3 woodDark = vec3(0.14, 0.09, 0.06);
  vec3 stone = mix(uCoping, vTrim, 0.35);

  /* 石材包角（宽 0.5，高 GH）+ 勒脚 */
  float corner = band(u, faceW * 0.5 - 0.5, faceW * 0.5, 0.5 * fwu) + band(u, -faceW * 0.5, -faceW * 0.5 + 0.5, 0.5 * fwu);
  col = mix(col, stone, corner * band(y, -20.0, GHd, 0.5 * fwy));
  col = mix(col, uPaving * 0.9, band(y, -20.0, plinthD + 0.02, 0.5 * fwy));

  /* 店面洞：黑木框底 + 玻璃（三格，黑木竖挺两根 + 黄铜推杆） */
  float hole = band(u, gx0 - 0.05, gx1 + 0.05, 0.5 * fwu) * band(y, gy0, gy1, 0.5 * fwy);
  col = mix(col, woodDark, hole);
  float gw0 = gx0 + 0.25, gw1 = gx1 - 0.25;
  float inG = band(u, gw0, gw1, 0.5 * fwu) * band(y, gy0, gy1, 0.5 * fwy);
  if (inG > 0.001) {
    float shelf = step(0.45, hash11(floor(u / 1.8) + seed * 91.0)) * band(y, gy0 + 0.2, min(gy0 + 1.6, gy1 - 0.4), 0.5 * fwy);
    vec3 room = vec3(0.40, 0.35, 0.28) * (0.9 + 0.2 * vnoise(vec2(u * 0.8, y * 0.8) + seed * 3.0));
    room = mix(room, vec3(0.15, 0.14, 0.12), shelf);
    room = mix(room, vec3(0.95, 0.88, 0.70), band(y, gy1 - 0.26, gy1 - 0.08, 0.5 * fwy) * 0.65);
    vec3 V = normalize(cameraPosition - vWorld);
    float fres = pow(1.0 - max(dot(skinWorldN(N), V), 0.0), 3.0);
    vec3 glass = mix(vec3(0.78, 0.86, 0.88), uHemiSky * 1.2 + vec3(0.25), fres * 0.7);
    col = mix(col, mix(room, glass, 0.20 + 0.55 * fres), inG);
    glow += 0.07 * inG;
    gGlass = max(gGlass, inG);
    float pane = (sw - 0.5) / 3.0;
    float m1 = abs(u - (gw0 + pane));
    float m2 = abs(u - (gw0 + pane * 2.0));
    float mull = 1.0 - smoothstep(0.065 - 0.5 * fwu, 0.065 + 0.5 * fwu, min(m1, m2));
    col = mix(col, woodDark, mull * inG);
    col = mix(col, vec3(0.69, 0.54, 0.24), band(y, gy0, gy0 + 0.06, 0.5 * fwy) * inG);
  }

  /* 店门 1.15 × 2.42（门心 doorX）：木框 + 玻璃 + 横披 + 推杆 */
  {
    float hw = 0.575;
    float inD = band(abs(u - doorX), 0.0, hw, 0.5 * fwu) * band(y, gy0, doorT, 0.5 * fwy);
    float fr = band(abs(u - doorX), hw - 0.05, hw + 0.07, 0.5 * fwu) * band(y, gy0, doorT + 0.06, 0.5 * fwy)
             + band(y, doorT - 0.08, doorT + 0.06, 0.5 * fwy) * band(abs(u - doorX), 0.0, hw + 0.07, 0.5 * fwu)
             + band(y, doorT - 0.38, doorT - 0.32, 0.5 * fwy) * band(abs(u - doorX), 0.0, hw, 0.5 * fwu);
    vec3 dg = mix(vec3(0.20, 0.17, 0.14), uHemiSky * 0.6 + vec3(0.1), 0.35);
    col = mix(col, dg, inD);
    col = mix(col, vFrame, clamp(fr, 0.0, 1.0));
    col = mix(col, vec3(0.69, 0.54, 0.24), band(y, gy0 + 1.05, gy0 + 1.10, 0.5 * fwy) * inD);
    gGlass = max(gGlass, inD);
  }

  /* 门店两侧木柱（宽 0.36，贯穿店面高度）+ 上下柱头 */
  for (int s = 0; s < 2; s++) {
    float px = sx + (s == 0 ? -1.0 : 1.0) * (sw * 0.5 + 0.16);
    float pc = band(abs(u - px), 0.0, 0.18, 0.5 * fwu);
    col = mix(col, woodDark, pc * band(y, gy0, gy1, 0.5 * fwy));
    col = mix(col, vTrim, pc * clamp(band(y, gy1 - 0.18, gy1 - 0.02, 0.5 * fwy) + band(y, gy0, gy0 + 0.12, 0.5 * fwy), 0.0, 1.0));
  }

  /* 招牌带 + 灯箱（字带居中） */
  col = mix(col, vBand, band(y, fascia0, fascia1, 0.5 * fwy) * band(u, gx0 - 0.05, gx1 + 0.05, 0.5 * fwu));
  {
    float lb0 = fascia0 + 0.06, lb1 = fascia1 - 0.06;
    float lb = band(y, lb0, lb1, 0.5 * fwy) * band(u, gx0 + 0.15, gx1 - 0.15, 0.5 * fwu);
    float wy0 = mix(lb0, lb1, 0.30), wy1 = mix(lb0, lb1, 0.72);
    col = mix(col, mix(vSign, vec3(0.93, 0.91, 0.86), band(y, wy0, wy1, 0.5 * fwy) * 0.85), lb);
    glow += 0.26 * lb;
  }

  /* 腰线（GH 处，高 0.14） */
  col = mix(col, stone, band(y, GHd - 0.07, GHd + 0.07, 0.5 * fwy));
  return col;
}
#endif
#endif

/* 商业街铺上层（设计米制，进函数先 ÷FVS）：
   正立面左右各留 1.6 m，bay = clamp(round((w−3.2)/2.9), 2..5)；窗 1.22×1.50、窗台 0.90；
   前两层隔一扇挂赤陶花箱；层间有 0.1 高线脚。 */
#if !defined(SKIN_PLAIN_ONLY) && !defined(SKIN_SHOP_ONLY)
vec3 upperFloorsSH(float u, float y, float faceW, float fwu, float fwy, vec3 col) {
  y /= FVS; fwy /= FVS;
  float GHd = vB.x / FVS, fhd = vA.w / FVS;
  float floors = vA.z;
  float fy = (y - GHd) / fhd;
  if (fy < 0.0 || fy >= floors - 1.0) return col;
  float fl = floor(fy), cy = fract(fy);
  float nBay = clamp(floor((faceW - 1.6) / 2.9 + 0.5), 2.0, 5.0);
  float cw = (faceW - 3.2) / nBay;
  float bx = u / cw + nBay * 0.5;              // u 以墙中为 0：左右各留 1.6 m 后均分 nBay 跨（0..nBay）
  float bi = floor(bx);
  float inB = step(0.0, bx) * (1.0 - step(nBay, bx));
  float sD = 0.90, hD = 1.50;
  float wx0 = 0.5 - 0.61 / cw, wx1 = 0.5 + 0.61 / cw;
  float wy0 = sD / fhd, wy1 = (sD + hD) / fhd;
  float win = band(fract(bx), wx0, wx1, 0.5 * fwu / cw) * band(cy, wy0, wy1, 0.5 * fwy / fhd) * inB;
  float fr = band(fract(bx), wx0 - 0.08 / cw - 0.0, wx1 + 0.08 / cw, 0.5 * fwu / cw)
           * band(cy, wy0 - 0.07 / fhd, wy1 + 0.07 / fhd, 0.5 * fwy / fhd) * inB;
  col = mix(col, vFrame, fr * (1.0 - win));
  vec2 cid = vec2(fl * 7.0 + bi, vA.x * 97.0);
#ifdef RAY_GLASS_NEUTRAL
  /* 射线城：玻璃中性无染色（原来带每栋楼的深蓝玻璃色） */
  vec3 g = vec3(0.090, 0.094, 0.098) * (0.76 + 0.48 * hash21(cid));
  g = mix(g, vec3(0.40, 0.41, 0.42), 0.16 * smoothstep(wy0, wy1, cy));
#else
  vec3 g = vGlass * (0.70 + 0.62 * hash21(cid));
  g = mix(g, vec3(0.45, 0.58, 0.68), 0.22 * smoothstep(wy0, wy1, cy));
#endif
  col = mix(col, g, win);
  gGlass = max(gGlass, win);
  /* 窗台 */
  col = mix(col, vBand, band(cy, wy0 - 0.11 / fhd, wy0 - 0.02 / fhd, 0.5 * fwy / fhd)
    * band(fract(bx), wx0 - 0.08 / cw, wx1 + 0.08 / cw, 0.5 * fwu / cw) * inB);
  /* 花箱：前两层隔一扇挂一只（赤陶色） */
  float fb = step(fl, 1.0) * step(mod(bi + fl, 2.0), 0.5)
    * band(cy, wy0 - 0.24 / fhd, wy0 - 0.11 / fhd, 0.5 * fwy / fhd)
    * band(fract(bx), 0.5 - 0.52 / cw, 0.5 + 0.52 / cw, 0.5 * fwu / cw) * inB;
  col = mix(col, vec3(0.55, 0.27, 0.16), fb);
  /* 层间线脚 */
  col = mix(col, vBand, band(cy, 0.0, 0.03, 0.5 * fwy / fhd) * 0.55);
  return col;
}
#endif

vec3 shadeBuildingSurface(vec3 N, out float glow) {
  glow = 0.0;
  gGlass = 0.0;
  vec3 col = vec3(0.0);
  float y = vLocal.y;
  float faceW = abs(N.x) > 0.5 ? vDim.z : vDim.x;

  if (N.y > 0.5) {
    /* ================= 屋顶 ================= */
    float rn = vnoise(vWorld.xz * 0.22 + vA.x * 17.0);
    if (uSkin > 0.5 && vB.y > 0.5) {
      /* 函数楼商业屋顶：盒顶 = 压顶。外圈压顶、内一圈女儿墙色、中间屋面铺装 */
      col = uPaving * (0.90 + 0.20 * rn);
      float edge = min(vDim.x * 0.5 - abs(vLocal.x), vDim.z * 0.5 - abs(vLocal.z));
      float fwE = fwidth(edge) * 1.2 + 1e-4;
      col = mix(col, vBand, 1.0 - smoothstep(0.12 - fwE, 0.12 + fwE, edge));
      col = mix(col, uCoping, 1.0 - smoothstep(0.04 - fwE, 0.04 + fwE, edge));
    } else {
      col = vRoof * (0.86 + 0.30 * rn);
      float edge = min(vDim.x * 0.5 - abs(vLocal.x), vDim.z * 0.5 - abs(vLocal.z));
      float fwE = fwidth(edge) * 1.2 + 1e-4;
      float ring = 1.0 - smoothstep(0.42 - fwE, 0.42 + fwE, edge);
      col = mix(col, vTrim, ring * 0.9);
      vec2 rg = floor(vWorld.xz / 3.5);
      float rh = hash21(rg + vA.x * 31.0);
      col *= 1.0 - 0.12 * step(0.80, rh);
    }
  }
#ifndef SKIN_PLAIN_ONLY
  else if (uSkin > 0.5 && vB.y > 0.5) {
    /* ================= 函数楼：商业门脸 ================= */
    float u = abs(N.x) > 0.5 ? vLocal.z : vLocal.x;
    float fwu = fwidth(u);
    float fwy = fwidth(y);
    vec3 wall = vWall * (0.93 + 0.14 * vnoise(vec2(u * 0.15 + vA.x * 53.0, y * 0.30 + vA.x * 7.0)));
    wall *= mix(0.86, 1.0, smoothstep(0.0, 3.2, y));
    if (N.z * vFront > 0.5) {
      /* 楼皮合并成一遍后按楼类运行时选门脸公式（对照原两份特化：主街商铺 kind==uShopKind 用 SH 街铺公式，其余商业楼用商业门脸公式） */
      if (abs(vB.z - uShopKind) < 0.5) col = shopFrontSH(u, y, faceW, fwu, fwy, N, wall, glow);
      else col = shopFront(u, y, faceW, fwu, fwy, N, wall, glow);
    } else if (N.z * vFront < -0.5) {
      col = shopBack(u, y, faceW, fwu, fwy, wall);
    } else {
      col = shopSide(u, y, faceW, fwu, fwy, wall);
    }
    if (abs(vB.z - uShopKind) < 0.5) col = upperFloorsSH(u, y, faceW, fwu, fwy, col);
    else col = upperFloors(u, y, faceW, fwu, fwy, col);
    /* 女儿墙（[H−P, H] 纯实墙）+ 顶部 0.08 压顶 + 屋面线：按楼型取 P，不再按 style 拍脑袋 */
    float P = ruleParapetH(vB.z, vDim.y);
    float bodyTop = vDim.y - P;
    col = mix(col, vBand, band(y, bodyTop - 0.10, bodyTop, 0.5 * fwy) * 0.72);
    float pp = smoothstep(vDim.y - 0.08 - 0.5 * fwy, vDim.y - 0.08 + 0.5 * fwy, y);
    col = mix(col, uCoping, pp);
  }
#endif
#if !defined(SKIN_SHOP_ONLY) && !defined(SKIN_STREET_ONLY)
  else {
    /* ================= 盒子：住宅（kind 0..5）+ 板式公寓（kind 11） =================
       设计米制（竖向 ×FVS=1.2）；分带：勒脚 [0,plinth] → 一层 [plinth,G−0.10] → 层间板线 [G−0.10·FVS,G]
       → 标准层 → 屋面线 H−P → 女儿墙 [H−P,H] 纯实墙 + 0.08 压顶。 */
    float seed = vA.x;
    float style = vA.y;
    float kind = vB.z;
    float floors = vA.z;
    float fh = vA.w;
    float firstH = vB.x;      // 一层挑高 G（世界，已 ×FVS）
    float plinth = vB.w;      // 勒脚 / 台基高（世界，已 ×FVS）
    float H = vDim.y;

    float u = (abs(N.x) > 0.5 ? vLocal.z * sign(N.x) : -vLocal.x * sign(N.z)) + faceW * 0.5;

    float fwu = fwidth(u);
    float fwy = fwidth(y);

    /* 墙面：低频噪声 + 墙根发脏 */
    float wn = vnoise(vec2(u * 0.15 + seed * 53.0, y * 0.30 + seed * 7.0));
    vec3 wall = vWall * (0.90 + 0.18 * wn);
    wall *= mix(0.80, 1.0, smoothstep(0.0, 3.2, y));
    col = wall;

    float P = ruleParapetH(kind, H);
    float bodyTop = H - P;     // 屋面线 = G + (floors−1)·fh

    float cols = ruleBayCols(faceW, kind);
    float cw = faceW / cols;
    float ux = (u + faceW * 0.5) / cw;          // 开间编号 0..cols−1（与 ruleDoorBay / ruleBayWin 同口径）
    float cx = fract(ux);
    float colId = floor(ux);
    float faceId = sign(N.x) * 3.0 + sign(N.z) * 7.0;
    float frontMask = step(0.5, N.z * vFront);

    float winW = ruleKindWinW(kind);
    float winH = ruleKindWinH(kind);
    float sillW = ruleKindSill(kind) * FVS;
    float wx0 = clamp(0.5 - winW / (2.0 * cw), 0.04, 0.46);
    float wx1 = clamp(0.5 + winW / (2.0 * cw), 0.54, 0.96);
    float irregular = kind < 2.5 ? 1.0 : 0.0;   // 贫民三类（tenement / stonehouse / shack）：整栋固定掉窗

    /* ---- 二层及以上：从 firstH 起算的标准层（floors 是总层数，这里共 floors-1 层） ---- */
    float fy = (y - firstH) / fh;
    float cy = fract(fy);
    float floorId = floor(fy);
    float wX = 0.5 * fwu / cw;
    float wY = 0.5 * fwy / fh;

    float win = band(cx, wx0, wx1, wX) * band(cy, sillW / fh, (sillW + winH * FVS) / fh, wY);
    vec2 cid = vec2(colId + faceId * 13.0, floorId + seed * 97.0);
    if (irregular > 0.5) win *= step(0.14, hash21(cid + 3.7));

    float upper = step(firstH, y) * (1.0 - step(bodyTop, y)) * (1.0 - step(floors - 1.0, fy));
    win *= upper;

#ifdef RAY_GLASS_NEUTRAL
    /* 射线城：窗框——玻璃外沿 8 cm / 7 cm 一圈，中性漆色（每栋楼原来只带 trim 色） */
    float frameM = band(cx, wx0 - 0.08 / cw, wx1 + 0.08 / cw, wX)
                 * band(cy, (sillW - 0.07 * FVS) / fh, (sillW + winH * FVS + 0.07 * FVS) / fh, wY) * upper;
    if (irregular > 0.5) frameM *= step(0.14, hash21(cid + 3.7));
    frameM = clamp(frameM - win, 0.0, 1.0);
    col = mix(col, mix(vFrame, uCoping, 0.30), frameM * 0.92);
#endif

    /* 玻璃：逐格明暗 + 上半反天光 */
    float gh = hash21(cid * 1.3 + seed * 5.0);
#ifdef RAY_GLASS_NEUTRAL
    vec3 glass = vec3(0.090, 0.094, 0.098) * (0.76 + 0.48 * gh);
    glass = mix(glass, vec3(0.40, 0.41, 0.42), 0.16 * smoothstep(sillW / fh, (sillW + winH * FVS) / fh, cy));
#else
    vec3 glass = vGlass * (0.72 + 0.60 * gh);
    glass = mix(glass, vec3(0.45, 0.58, 0.68), 0.22 * smoothstep(sillW / fh, (sillW + winH * FVS) / fh, cy));
#endif
    col = mix(col, glass, win);
    gGlass = max(gGlass, win);

    /* 楼层线脚：薄带，远了被足迹平均掉 */
    float slab = band(cy, 0.95, 1.0, wY);
    col = mix(col, vTrim * 0.85, slab * upper * (1.0 - win) * 0.55);

    /* ================= 一层（y < firstH）：按楼型/用途单独设计 ================= */
    float isGround = 1.0 - step(firstH, y);
    if (isGround > 0.5) {
      bool isLobby = abs(kind - 11.0) < 0.5;            // 板式公寓：底层大堂
      if (isLobby) {
        bool isDoorBay = frontMask > 0.5 && abs(colId - ruleDoorBay(faceW, kind, seed)) < 0.5;
        float ly0 = plinth + 0.42 * FVS, ly1 = firstH - 0.55 * FVS;
        float lx = band(cx, 0.08, 0.92, wX);
        float lwin = lx * band(y, ly0, ly1, 0.5 * fwy);
        float lfr = band(cx, 0.08 - 0.05 / cw, 0.92 + 0.05 / cw, wX) * band(y, ly0 - 0.06 * FVS, ly1 + 0.06 * FVS, 0.5 * fwy);
        col = mix(col, mix(vFrame, uCoping, 0.30), clamp(lfr - lwin, 0.0, 1.0) * 0.92);
        vec3 lobby = vec3(0.30, 0.26, 0.20) * (0.85 + 0.30 * vnoise(vec2(u * 0.7, y * 0.9) + seed * 3.0));
        lobby = mix(lobby, vec3(0.90, 0.80, 0.58), band(y, ly1 - 0.36 * FVS, ly1 - 0.14 * FVS, 0.5 * fwy) * 0.55);
        col = mix(col, lobby, lwin * 0.94);
        gGlass = max(gGlass, lwin);
        col = mix(col, vFrame, band(y, ly1 - 0.46 * FVS, ly1 - 0.38 * FVS, 0.5 * fwy) * lx);
        col = mix(col, vBand, band(y, firstH - 0.34 * FVS, firstH - 0.18 * FVS, 0.5 * fwy)
          * band(cx, 0.12, 0.88, wX) * (isDoorBay ? 1.0 : 0.0) * frontMask * 0.9);
      } else {
        /* 普通住宅 / 独栋 / 联排 / 握手楼：一层窗带；正门所在开间整格不开窗（门由 rulePaintWall 画） */
        bool doorBay = frontMask > 0.5 && abs(colId - ruleDoorBay(faceW, kind, seed)) < 0.5;
        float keep = doorBay ? 0.0 : 1.0;
        float gW0 = ruleKindGSill(kind) * FVS;
        float gW1 = gW0 + ruleKindGWinH(kind) * FVS;
        float gw = band(cx, wx0, wx1, wX) * band(y, gW0, gW1, 0.5 * fwy) * keep;
        float gfr = band(cx, wx0 - 0.07 / cw, wx1 + 0.07 / cw, wX)
                  * band(y, gW0 - 0.07 * FVS, gW1 + 0.07 * FVS, 0.5 * fwy) * keep;
        col = mix(col, mix(vFrame, uCoping, 0.30), clamp(gfr - gw, 0.0, 1.0) * 0.92);
        vec2 gcid = vec2(colId + faceId * 13.0, seed * 97.0 - 11.0);
#ifdef RAY_GLASS_NEUTRAL
        vec3 gg = vec3(0.090, 0.094, 0.098) * (0.76 + 0.48 * hash21(gcid));
        gg = mix(gg, vec3(0.40, 0.41, 0.42), 0.16 * smoothstep(gW0, gW1, y));
#else
        vec3 gg = vGlass * (0.72 + 0.60 * hash21(gcid));
        gg = mix(gg, vec3(0.45, 0.58, 0.68), 0.22 * smoothstep(gW0, gW1, y));
#endif
        col = mix(col, gg, gw);
        gGlass = max(gGlass, gw);
        /* 窗台板 + 窗楣线 */
        col = mix(col, vBand, band(y, gW0 - 0.11 * FVS, gW0 - 0.03 * FVS, 0.5 * fwy) * band(cx, wx0 - 0.03, wx1 + 0.03, wX) * keep);
        col = mix(col, vBand, band(y, gW1 + 0.05 * FVS, gW1 + 0.13 * FVS, 0.5 * fwy) * band(cx, wx0 - 0.03, wx1 + 0.03, wX) * keep);
      }
      /* 勒脚 / 台基；y < 0 只画素色基础（不画任何门窗） */
      col = mix(col, uBase, band(y, -20.0, plinth + 0.02 * FVS, 0.5 * fwy));
      /* 一层顶板线（腰线）：一层挑高到这里结束 */
      col = mix(col, vBand, band(y, firstH - 0.17 * FVS, firstH - 0.07 * FVS, 0.5 * fwy) * 0.72);
    }

    /* 屋面线 + 女儿墙压顶（女儿墙带内无玻璃：上面标准层只画到 bodyTop） */
    col = mix(col, vBand, band(y, bodyTop - 0.14 * FVS, bodyTop - 0.04 * FVS, 0.5 * fwy) * 0.55);
    float wp = 0.5 * fwy;
    float cap = smoothstep(H - 0.08 - wp, H - 0.08 + wp, y);
    col = mix(col, uCoping, cap);
  }
#endif
  return col;
}
#endif
`;

const CITY_FRAG = /* glsl */`

precision highp float;

uniform vec3 uSunDir;
uniform vec3 uSunLight;
uniform vec3 uHemiSky;
uniform vec3 uHemiGround;
uniform vec3 uAmb;
uniform vec3 uFogCol;
uniform float uFogDensity;
uniform float uAA;
uniform float uSkin;
uniform float uShopKind;
uniform vec3 uBase;     // 勒脚 / 卸货台：深色混凝土
uniform vec3 uCoping;   // 压顶：浅色石材
uniform vec3 uPaving;   // 屋面：深色铺装

varying vec3 vWorld;
varying vec3 vNormal;
varying vec3 vLocal;
varying vec3 vDim;
varying vec4 vA;
varying vec4 vB;
varying vec3 vWall;
varying vec3 vTrim;
varying vec3 vRoof;
varying vec3 vGlass;
varying vec3 vFrame;
varying vec3 vBand;
varying vec3 vSign;
varying float vFront;
mat2 vRot = mat2(1.0, 0.0, 0.0, 1.0);   // 光栅楼（非 RAY）局部=世界：恒等
vec3 skinWorldN(vec3 n) { vec2 w = vRot * n.xz; return vec3(w.x, n.y, w.y); }   /* 注意 vec3(vec2, float) 会把 vec2 塞进 x,y —— 必须显式写 (x, 高度, z) */

${FACADE_LAYOUT_GLSL}
${SKIN_GLSL}

void main() {
  vec3 N = normalize(vNormal);
  float glow = 0.0;
  vec3 col = shadeBuildingSurface(N, glow);

  /* 光照与近景真实模型同一套数（太阳 + 半球 + 环境， Lambert 的 /π 已折进 uniform） */
  float ndl = max(dot(N, uSunDir), 0.0);
  vec3 hemi = mix(uHemiGround, uHemiSky, 0.5 + 0.5 * N.y);
  vec3 light = uSunLight * ndl + hemi + uAmb;
  vec3 outc = col * light + glow * vec3(1.0, 0.95, 0.82);

  /* 雾：与 scene.fog（指数平方）同一公式；距离在片元里算，不靠插值 */
  float vDist = length(vWorld - cameraPosition);
  float fog = 1.0 - exp(-uFogDensity * uFogDensity * vDist * vDist);
  outc = mix(outc, uFogCol, fog);

  gl_FragColor = vec4(outc, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

/* ============================================================ 地面 */

const GROUND_VERT = /* glsl */`
varying vec3 vWorld;

void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorld = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

function groundFrag() {
  const f = (n) => n.toFixed(1);
  return /* glsl */`
precision highp float;

uniform float uHalf;
uniform vec3 uSunDir;
uniform vec3 uSunLight;
uniform vec3 uHemiSky;
uniform vec3 uAmb;
uniform vec3 uAsphalt;
uniform vec3 uPave;
uniform vec3 uLine;
uniform vec3 uFogCol;
uniform float uFogDensity;

varying vec3 vWorld;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), f.x),
             mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), f.x), f.y);
}

void main() {
  vec2 w = vWorld.xz;
  vec2 pitch = vec2(${f(PITCH_X)}, ${f(PITCH_Z)});
  vec2 streetW = vec2(${f(ST_X)}, ${f(ST_Z)});
  vec2 c = mod(w + uHalf, pitch);
  vec2 fw = fwidth(w);

  // 纵向街（cell.x 在街道带里）/ 横向街（cell.y 在街道带里）
  float streetX = 1.0 - smoothstep(streetW.x - fw.x, streetW.x + fw.x, c.x);
  float streetZ = 1.0 - smoothstep(streetW.y - fw.y, streetW.y + fw.y, c.y);
  float street = max(streetX, streetZ);

  // 街区色：每块地砖略有色差
  vec2 blk = floor((w + uHalf) / pitch);
  float bh = hash21(blk + 7.3);
  vec3 pave = uPave * (0.88 + 0.20 * bh);
  vec3 asph = uAsphalt * (0.92 + 0.16 * vnoise(w * 0.12));
  vec3 col = mix(pave, asph, street);

  // 车道中线（虚线），被交叉口打断
  float cx = abs(c.x - streetW.x * 0.5);
  float cz = abs(c.y - streetW.y * 0.5);
  float dashZ = step(0.5, fract(w.y / 9.0));
  float dashX = step(0.5, fract(w.x / 9.0));
  float lx = (1.0 - smoothstep(0.08 - fw.x, 0.08 + fw.x, cx)) * streetX * (1.0 - streetZ) * dashZ;
  float lz = (1.0 - smoothstep(0.08 - fw.y, 0.08 + fw.y, cz)) * streetZ * (1.0 - streetX) * dashX;
  col = mix(col, uLine, max(lx, lz) * 0.55);

  vec3 light = uSunLight * max(uSunDir.y, 0.0) + uHemiSky + uAmb;
  vec3 outc = col * light;

  // 地面是 60km 的一整张平面，距离必须在片元里按世界坐标算（只有 4 个角，插值会糊）
  float vDist = length(vWorld - cameraPosition);
  float fog = 1.0 - exp(-uFogDensity * uFogDensity * vDist * vDist);
  outc = mix(outc, uFogCol, fog);

  gl_FragColor = vec4(outc, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;
}

/* ============================================================ 天空 */

const SKY_VERT = /* glsl */`
varying vec3 vDir;
void main() {
  vDir = normalize(position);
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;
const SKY_FRAG = /* glsl */`
precision highp float;
uniform vec3 uHorizon;
uniform vec3 uZenith;
varying vec3 vDir;
void main() {
  float h = clamp(vDir.y, 0.0, 1.0);
  vec3 col = mix(uHorizon, uZenith, pow(h, 0.55));
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

/* ============================================================ 颜色工具 */

function lin(hex, mul = 1) {
  return new THREE.Color(hex).multiplyScalar(mul);
}

/* ============================================================ 场景 */

export function createView(canvas) {
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    stencil: false,
    powerPreference: 'high-performance',
  });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setClearColor(SKY_HORIZON, 1);
  renderer.outputColorSpace = THREE.SRGBColorSpace;

  /* 着色器编译失败时把原因打到控制台和页面横幅，方便排查 */
  renderer.debug.onShaderError = (gl, program, glVS, glFS) => {
    const msg = [
      gl.getProgramInfoLog(program) || '',
      gl.getShaderInfoLog(glVS) || '',
      gl.getShaderInfoLog(glFS) || '',
    ].filter(Boolean).join('\n');
    console.error('[函数城市] 着色器编译失败\n' + msg);
    const el = document.getElementById('banner');
    if (el) { el.textContent = '着色器编译失败，详见控制台'; el.style.display = 'block'; }
  };

  const scene = new THREE.Scene();
  scene.fog = new THREE.FogExp2(SKY_HORIZON, FOG_DENSITY);

  const camera = new THREE.PerspectiveCamera(58, 1, 0.8, 26000);

  /* 灯光：数值与游戏白天一致（近景真实模型用这三盏） */
  const sun = new THREE.DirectionalLight(0xfff2dd, SUN_INTENSITY);
  sun.position.copy(SUN_DIR).multiplyScalar(600);
  scene.add(sun, sun.target);

  const hemi = new THREE.HemisphereLight(0xffffff, 0xe8e0d0, HEMI_INTENSITY);
  scene.add(hemi);

  const amb = new THREE.AmbientLight(0xffffff, AMB_INTENSITY);
  scene.add(amb);

  const fill = new THREE.DirectionalLight(0xdce9f7, 0.05);
  fill.position.copy(SUN_DIR).multiplyScalar(-400);
  scene.add(fill, fill.target);

  /* 天空穹顶：跟着相机走，深度不写不测，最先画 */
  const skyMat = new THREE.ShaderMaterial({
    vertexShader: SKY_VERT,
    fragmentShader: SKY_FRAG,
    uniforms: {
      uHorizon: { value: lin(SKY_HORIZON) },
      uZenith: { value: lin(SKY_ZENITH) },
    },
    side: THREE.BackSide,
    depthWrite: false,
    depthTest: false,
  });
  const sky = new THREE.Mesh(new THREE.SphereGeometry(5000, 24, 16), skyMat);
  sky.frustumCulled = false;
  sky.renderOrder = -1000;
  scene.add(sky);

  /* 与着色器同源的光照 uniform（Lambert 的 1/π 折进去，和 three 的灯一致） */
  const INV_PI = 1 / Math.PI;
  const lightUniforms = {
    uSunDir: { value: SUN_DIR.clone() },
    uSunLight: { value: lin(0xfff2dd, SUN_INTENSITY * INV_PI) },
    uHemiSky: { value: lin(0xffffff, HEMI_INTENSITY * INV_PI) },
    uHemiGround: { value: lin(0xe8e0d0, HEMI_INTENSITY * INV_PI) },
    uAmb: { value: new THREE.Color(1, 1, 1).multiplyScalar(AMB_INTENSITY * INV_PI) },
  };
  const fogUniforms = {
    uFogCol: { value: lin(SKY_HORIZON) },
    uFogDensity: { value: FOG_DENSITY },
  };

  /* 地面：一整张 60km 的平面，街道格子 / 街区 / 车道线全是片元算的 */
  const groundMat = new THREE.ShaderMaterial({
    vertexShader: GROUND_VERT,
    fragmentShader: groundFrag(),
    uniforms: {
      ...lightUniforms,
      ...fogUniforms,
      uHalf: { value: 0 },
      uAsphalt: { value: lin(0x33363c) },
      uPave: { value: lin(0x8d8a83) },
      uLine: { value: lin(0xd9d6cc) },
    },
    extensions: { derivatives: true },
  });
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(60000, 60000, 1, 1), groundMat);
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = -0.02;
  ground.frustumCulled = false;
  ground.renderOrder = -10;
  scene.add(ground);

  /* 城市主通道（重建城市时换一套实例缓冲） */
  const cityMat = new THREE.ShaderMaterial({
    vertexShader: CITY_VERT,
    fragmentShader: CITY_FRAG,
    uniforms: {
      ...lightUniforms,
      ...fogUniforms,
      uAA: { value: 1 },
      uSkin: { value: 1 },
      uShopKind: { value: SHOP_KIND_IDX },
      uHalf: { value: 0 },
      uPitchZ: { value: PITCH_Z },
      uBlockOffZ: { value: ST_Z + BLOCK_D * 0.5 },
      uBase: { value: lin(0x4a4a46) },
      uCoping: { value: lin(0xd8d4cc) },
      uPaving: { value: lin(0x3e3c3a) },
    },
    extensions: { derivatives: true },
  });
  let city = null;

  /* 玩家：一个胶囊体 + 鼻尖 */
  const player = new THREE.Group();
  const capsule = new THREE.Mesh(
    new THREE.CapsuleGeometry(0.42, 1.06, 6, 14),
    new THREE.MeshLambertMaterial({ color: 0xff7a3a }),
  );
  capsule.position.y = 0.95;
  const nose = new THREE.Mesh(
    new THREE.BoxGeometry(0.18, 0.18, 0.3),
    new THREE.MeshLambertMaterial({ color: 0x28323e }),
  );
  nose.position.set(0, 1.42, 0.4);
  player.add(capsule, nose);
  scene.add(player);

  const _c = new THREE.Color();

  /** 用一份规划表建/换整城的实例缓冲（1 次绘制） */
  function rebuildCity(plan) {
    if (city) {
      scene.remove(city.mesh);
      city.mesh.geometry.dispose();
      city = null;
    }

    const n = plan.buildings;
    const aPos = new Float32Array(n * 3);
    const aDim = new Float32Array(n * 3);
    const aA = new Float32Array(n * 4);
    const aB = new Float32Array(n * 4);
    const aWall = new Float32Array(n * 3);
    const aTrim = new Float32Array(n * 3);
    const aRoof = new Float32Array(n * 3);
    const aGlass = new Float32Array(n * 3);
    const aFrame = new Float32Array(n * 3);
    const aBand = new Float32Array(n * 3);
    const aSign = new Float32Array(n * 3);
    const aVis = new Float32Array(n).fill(1);

    const put3 = (arr, k, hex) => {
      _c.setHex(hex);
      arr[k * 3] = _c.r; arr[k * 3 + 1] = _c.g; arr[k * 3 + 2] = _c.b;
    };

    for (let k = 0; k < n; k++) {
      const K = KINDS[plan.kindIdx[k]];
      aPos[k * 3] = plan.x[k]; aPos[k * 3 + 1] = 0; aPos[k * 3 + 2] = plan.z[k];
      aDim[k * 3] = plan.w[k]; aDim[k * 3 + 1] = plan.h[k]; aDim[k * 3 + 2] = plan.d[k];
      aA[k * 4] = plan.bseed[k];
      aA[k * 4 + 1] = plan.style[k];
      aA[k * 4 + 2] = plan.floors[k];
      aA[k * 4 + 3] = K.fh;
      aB[k * 4] = plan.groundH[k];
      aB[k * 4 + 1] = K.shop;
      aB[k * 4 + 2] = plan.kindIdx[k];   // 着色器用它区分街铺 / 零售小店（uShopKind）
      aB[k * 4 + 3] = K.base;   // 勒脚/台基高（多边形老画法没有 inst-plan，取楼型表值）
      put3(aWall, k, plan.wall[k]);
      put3(aTrim, k, plan.trim[k]);
      put3(aRoof, k, plan.roof[k]);
      put3(aGlass, k, plan.glass[k]);
      put3(aFrame, k, plan.frame[k]);
      put3(aBand, k, plan.band[k]);
      put3(aSign, k, plan.sign[k]);
    }

    const g = new THREE.InstancedBufferGeometry();
    const box = new THREE.BoxGeometry(1, 1, 1);
    box.translate(0, 0.5, 0); // y ∈ [0,1]
    g.index = box.index;
    g.setAttribute('position', box.getAttribute('position'));
    g.setAttribute('normal', box.getAttribute('normal'));
    const ia = (arr, size, name) => g.setAttribute(name, new THREE.InstancedBufferAttribute(arr, size));
    ia(aPos, 3, 'aPos'); ia(aDim, 3, 'aDim'); ia(aA, 4, 'aA'); ia(aB, 4, 'aB');
    ia(aWall, 3, 'aWall'); ia(aTrim, 3, 'aTrim'); ia(aRoof, 3, 'aRoof'); ia(aGlass, 3, 'aGlass');
    ia(aFrame, 3, 'aFrame'); ia(aBand, 3, 'aBand'); ia(aSign, 3, 'aSign');
    const visAttr = new THREE.InstancedBufferAttribute(aVis, 1);
    g.setAttribute('aVis', visAttr);
    g.instanceCount = n;

    const mesh = new THREE.Mesh(g, cityMat);
    mesh.frustumCulled = false;
    mesh.matrixAutoUpdate = false;
    scene.add(mesh);

    groundMat.uniforms.uHalf.value = plan.half;
    cityMat.uniforms.uHalf.value = plan.half;

    city = { mesh, visArr: aVis, visAttr, hidden: 0 };
    applySkin();
    return city;
  }

  /** 近景接管：藏 / 放回某栋楼对应的盒子实例 */
  function setInstanceVisible(k, visible) {
    if (!city) return;
    const v = visible ? 1 : 0;
    if (city.visArr[k] === v) return;
    city.visArr[k] = v;
    city.hidden += visible ? -1 : 1;
    city.visAttr.needsUpdate = true;
  }

  let skinOn = true;
  let boxesOn = true;
  /**
   * 画法切换：
   *   skin=true  函数楼皮肤（商业门脸按 build-retail 规则逐像素算）
   *   skin=false 通用盒子皮肤（参照）
   *   boxes=false 整城盒子不画（真楼模式：由模型管理器现建网格）
   */
  function applySkin() {
    cityMat.uniforms.uSkin.value = skinOn ? 1 : 0;
    if (city) city.mesh.visible = boxesOn;
  }
  function setSkin(on) { skinOn = !!on; applySkin(); }
  function setBoxesVisible(on) { boxesOn = !!on; applySkin(); }

  function resize(w, h) {
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }

  /** 每帧：把天空穹顶贴在相机位置 */
  function beforeRender(cam) {
    sky.position.copy(cam.position);
  }

  return {
    renderer, scene, camera, sky, ground, player, cityMat, groundMat,
    rebuildCity, setInstanceVisible, setSkin, setBoxesVisible, resize, beforeRender,
    get city() { return city; },
  };
}
