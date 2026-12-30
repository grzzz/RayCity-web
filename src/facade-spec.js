/**
 * facade-spec.js — 函数楼立面规格（RAY 着色器 / 楼表 / 烘焙脚本共用唯一一份尺寸表）
 *
 * 设计口径（单位：米；竖向所有尺寸在渲染时统一 ×VS，即「所有层高 +20%」）：
 *   · 立面基准 yRef：临街正面两角 + 中点的人行道地面较高者 + 0.05 m（世界 y），立面 y=0 从这里起算；
 *   · 高度闭合：H = G + (floors − 1) · fh + P（含 0.08 压顶的女儿墙），盒顶 = yRef + H；
 *   · 竖带：勒脚 [0, plinth] → 一层 [plinth, G] → 标准层 [G + i·fh, G + (i+1)·fh] → 女儿墙 [H − P, H]；
 *   · 竖向尺寸（G、fh、plinth、窗台、窗高、门高、招牌带等）统一 ×VS = 1.2；横向开间/窗宽/门宽不放大；
 *   · 顶层硬约束：普通窗玻璃顶 ≤ 屋面线 − 0.35·VS；幕墙玻璃顶 ≤ 屋面线 − 0.10·VS；女儿墙带内无玻璃。
 *
 * 楼型顺序与 city-plan.js 的 KINDS 一致（kindIdx 0..16）。
 */
import { KINDS } from './city-plan.js';

export const VS = 1.2;

/** 设计尺寸表（未乘 VS）。floors 为允许层数区间；P/P24 为女儿墙高（真实米制，不随 VS 放大） */
export const FACADE = {
  tenement:    { mode: 'res',       G: 3.30, fh: 3.00, plinth: 0.32, P: 0.90, P24: 1.10, floors: [3, 7],  pitch: 3.0, winW: 1.35, winH: 1.50, sill: 0.90, gSill: 1.22, gWinH: 1.50 },
  stonehouse:  { mode: 'res',       G: 3.40, fh: 3.00, plinth: 0.40, P: 0.90, P24: 1.10, floors: [2, 5],  pitch: 3.0, winW: 1.30, winH: 1.50, sill: 0.90, gSill: 1.30, gWinH: 1.50 },
  shack:       { mode: 'res',       G: 2.80, fh: 2.40, plinth: 0.15, P: 0.60, P24: 0.60, floors: [1, 2],  pitch: 2.7, winW: 1.00, winH: 1.05, sill: 0.95, gSill: 1.10, gWinH: 1.05 },
  house:       { mode: 'res',       G: 3.10, fh: 2.85, plinth: 0.35, P: 0.90, P24: 1.10, floors: [2, 4],  pitch: 2.9, winW: 1.30, winH: 1.45, sill: 0.90, gSill: 1.25, gWinH: 1.45 },
  rowhouse:    { mode: 'res',       G: 3.15, fh: 2.80, plinth: 0.45, P: 0.90, P24: 1.10, floors: [2, 6],  pitch: 2.8, winW: 1.30, winH: 1.45, sill: 0.90, gSill: 1.35, gWinH: 1.45 },
  mansion:     { mode: 'res',       G: 3.90, fh: 3.30, plinth: 0.65, P: 1.10, P24: 1.10, floors: [2, 3],  pitch: 3.3, winW: 1.55, winH: 1.60, sill: 0.95, gSill: 1.70, gWinH: 1.70 },
  shophouse:   { mode: 'shop',      G: 3.90, fh: 3.00, plinth: 0.45, P: 0.90, P24: 1.10, floors: [2, 8],  doorW: 1.15, doorH: 2.42 },
  convenience: { mode: 'shop',      G: 3.60, fh: 2.80, plinth: 0.45, P: 0.90, P24: 1.10, floors: [1, 1],  doorW: 1.00, doorH: 2.30 },
  fastfood:    { mode: 'shop',      G: 3.80, fh: 2.75, plinth: 0.45, P: 0.90, P24: 1.10, floors: [1, 3],  doorW: 1.50, doorH: 2.45 },
  bar:         { mode: 'shop',      G: 3.80, fh: 2.75, plinth: 0.45, P: 0.90, P24: 1.10, floors: [1, 3],  doorW: 1.00, doorH: 2.40 },
  bistro:      { mode: 'shop',      G: 3.80, fh: 2.75, plinth: 0.45, P: 0.90, P24: 1.10, floors: [1, 3],  doorW: 1.00, doorH: 2.40 },
  apartment:   { mode: 'apartment', G: 4.20, fh: 3.10, plinth: 0.35, P: 0.90, P24: 1.10, floors: [4, 17], pitch: 3.3, winW: 2.10, winH: 1.55, sill: 0.90 },
  office:      { mode: 'curtain',   G: 4.80, fh: 3.90, plinth: 0.45, P: 1.15, P24: 1.15, floors: [4, 17], sp: 0.85, doorW: 1.80, doorH: 2.85 },
  hotel:       { mode: 'hotel',     G: 5.60, fh: 3.50, plinth: 0.30, P: 1.15, P24: 1.15, floors: [7, 17], pitch: 3.8, winW: 3.00, winH: 1.65, sill: 0.80, doorW: 2.00, doorH: 3.00 },
  supermarket: { mode: 'shop',      G: 5.20, fh: 3.20, plinth: 0.45, P: 0.90, P24: 1.10, floors: [1, 6],  doorW: 1.60, doorH: 2.60 },
  landmark:    { mode: 'curtain',   G: 6.20, fh: 3.80, plinth: 0.45, P: 1.30, P24: 1.30, floors: [10, 17], sp: 0.95, doorW: 1.80, doorH: 2.90 },
  cbd:         { mode: 'curtain',   G: 5.80, fh: 4.00, plinth: 0.45, P: 1.30, P24: 1.30, floors: [10, 17], sp: 0.95, doorW: 1.80, doorH: 3.00 },
};

const KIND_INDEX = Object.fromEntries(KINDS.map((k, i) => [k.kind, i]));
const OLD_BY_KIND = Object.fromEntries(KINDS.map((k) => [k.kind, k]));

/** 女儿墙高（实际米制，H 为立面闭合高） */
export function parapetFor(kind, H) {
  const F = FACADE[kind];
  return H >= 24 ? F.P24 : F.P;
}

/** 层数：沿用旧口径（按烘焙目标总高反推），再夹到楼型允许层数区间 */
export function floorsFor(kind, targetTop) {
  const F = FACADE[kind], K = OLD_BY_KIND[kind];
  const raw = 1 + Math.round((targetTop - K.firstH) / K.fh - 0.4);
  const lo = F.floors[0], hi = F.floors[1];
  return Math.max(lo, Math.min(hi, raw));
}

/** 立面闭合参数（全部渲染口径 = 设计尺寸 × VS；H = G + (floors−1)·fh + P，从 yRef 起算） */
export function facadeMetrics(kind, targetTop) {
  const F = FACADE[kind];
  const floors = floorsFor(kind, targetTop);
  const G = F.G * VS, fh = F.fh * VS, plinth = F.plinth * VS;
  let P = F.P;
  if (G + (floors - 1) * fh + P >= 24) P = F.P24;
  const H = G + (floors - 1) * fh + P;
  return { kind, mode: F.mode, floors, G, fh, plinth, P, H };
}

/** 由已闭合 H 反推层数并精确重建 H（供 RAY 楼表使用，保证与烘焙同一套闭合值） */
export function facadeFromClosedH(kind, HIn) {
  const F = FACADE[kind];
  const G = F.G * VS, fh = F.fh * VS, plinth = F.plinth * VS;
  const floors = Math.max(F.floors[0], Math.min(F.floors[1], Math.round((HIn - G - F.P) / fh) + 1));
  const P = parapetFor(kind, HIn);
  const H = G + (floors - 1) * fh + P;
  return { floors, G, fh, plinth, P, H };
}

/** 临街正面（本地 −Z）两角 + 中点取较高地面 +0.05 m 作为立面基准 yRef */
export function yRefFromTerrain(cx, cz, yaw, d, w, heightAt) {
  const s = Math.sin(yaw), c = Math.cos(yaw);
  const fx = -s, fz = -c;               // 本地 -Z（临街正面）世界方向
  const ux = c, uz = -s;                // 本地 +X（沿街）世界方向
  const mx = cx + fx * d * 0.5, mz = cz + fz * d * 0.5;
  const hM = heightAt(mx, mz);
  const hL = heightAt(mx + ux * w * 0.5, mz + uz * w * 0.5);
  const hR = heightAt(mx - ux * w * 0.5, mz - uz * w * 0.5);
  return Math.max(hL, hR, hM) + 0.05;
}

/* ---------------- 沿路布楼 → 楼型（烘焙脚本用；与旧 inst-plan 权重一致） ---------------- */
const LOW_NARROW = [['house', 26], ['stonehouse', 16], ['tenement', 20], ['shack', 8], ['shophouse', 14], ['convenience', 8], ['rowhouse', 8]];
const LOW_MID = [['house', 20], ['rowhouse', 18], ['shophouse', 18], ['tenement', 14], ['apartment', 8], ['convenience', 8], ['fastfood', 6], ['bar', 4], ['bistro', 4]];
const LOW_WIDE = [['shophouse', 24], ['rowhouse', 18], ['fastfood', 12], ['bar', 10], ['bistro', 10], ['apartment', 8], ['convenience', 6], ['office', 6]];
const MID_RISE = [['apartment', 34], ['office', 24], ['shophouse', 14], ['rowhouse', 10], ['fastfood', 6], ['bar', 6], ['convenience', 6]];
const HIGH_RISE = [['office', 32], ['apartment', 28], ['cbd', 16], ['landmark', 10], ['hotel', 14]];
const TALL_TOWER = [['cbd', 32], ['landmark', 28], ['office', 22], ['hotel', 18]];

function hashI(i, salt) {
  let h = (Math.imul(i, 374761393) + Math.imul(salt, 668265263)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}
function pickWeighted(list, m, salt) {
  let acc = 0, h = hashI(m, salt) * 100;
  for (const [name, wgt] of list) { acc += wgt; if (h < acc) return name; }
  return list[list.length - 1][0];
}
export function pickRoadsideKind(w, top, m) {
  if (top >= 42) return pickWeighted(TALL_TOWER, m, 9);
  if (top >= 23) return pickWeighted(HIGH_RISE, m, 9);
  if (top >= 14) return pickWeighted(MID_RISE, m, 9);
  if (w >= 14) return pickWeighted(LOW_WIDE, m, 9);
  if (w >= 10.5) return pickWeighted(LOW_MID, m, 9);
  return pickWeighted(LOW_NARROW, m, 9);
}
export function kindIndexOf(kind) { return KIND_INDEX[kind]; }