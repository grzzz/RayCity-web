/**
 * skyline-terrain.js — RAY 默认管线第一步：真实地图地形包（skyline 最新 America / Barrier Island）
 *
 * 口径：地形照 skyline 高度场 1:1（14.336 km 见方，2048² 相对水面 y=0，陆地 0~290 m，海底到 -94 m），
 * 并按《天际线2》铺路口径做过道路走廊整平（tools/bake-skyline-terrain-grade.mjs：走廊压到路曲线高程、
 * 外扩 3.5 m smoothstep 过渡、高架/隧道不动），不读路网 / 建筑。
 * 直接喂 city-ray.js 的 setIsland()；variable=1 走变高度地形分支。
 */

import * as THREE from '../vendor/three.module.js';

export const SKY_HEIGHT_N = 2048;   // v8 起带道路走廊整平（bake-skyline-terrain-grade.mjs），1024²(14m/格) 放不下 8~24m 宽走廊
export const SKY_COARSE_N = 128;
export const SKY_WATER_Y = 0;
const SEA_FLOOR = -25;

function makeTex(data, w, h) {
  const t = new THREE.DataTexture(data, w, h, THREE.RGBAFormat, THREE.FloatType);
  t.minFilter = THREE.NearestFilter;
  t.magFilter = THREE.NearestFilter;
  t.wrapS = THREE.ClampToEdgeWrapping;
  t.wrapT = THREE.ClampToEdgeWrapping;
  t.generateMipmaps = false;
  t.colorSpace = THREE.NoColorSpace;
  t.needsUpdate = true;
  return t;
}
function dummyTex() {
  return makeTex(new Float32Array(4), 1, 1);
}
/* 高度专用单通道 R32F + 硬件双线性：RAY 地形求交与法线每次采样只取 1 个纹素（原来手写双线性要 4 个 texelFetch）。
   需要 OES_texture_float_linear；不支持时 ray 侧仍回退到 uIslTerrain 手写双线性。 */
function makeHeightLinear(H, n) {
  const t = new THREE.DataTexture(H, n, n, THREE.RedFormat, THREE.FloatType);
  t.minFilter = THREE.LinearFilter;
  t.magFilter = THREE.LinearFilter;
  t.wrapS = THREE.ClampToEdgeWrapping;
  t.wrapT = THREE.ClampToEdgeWrapping;
  t.generateMipmaps = false;
  t.colorSpace = THREE.NoColorSpace;
  t.needsUpdate = true;
  return t;
}

/** 解码 skyline-terrain.bin（u16 量化，相对水面米） */
export function decodeSkylineHeights(buf, meta) {
  const n = meta.n | 0;
  const q = new Uint16Array(buf, 0, n * n);
  const H = new Float32Array(n * n);
  const mn = +meta.min, sc = (+meta.max - mn) / 65535;
  for (let i = 0; i < H.length; i++) H[i] = mn + q[i] * sc;
  return H;
}

function sampleField(H, x, z, half, n) {
  if (Math.abs(x) > half || Math.abs(z) > half) return SEA_FLOOR;
  const u = (x + half) / (2 * half), v = (z + half) / (2 * half);
  const px = u * n - 0.5, py = v * n - 0.5;
  const ix = Math.floor(px), iy = Math.floor(py);
  const fx = px - ix, fy = py - iy;
  const x0 = Math.max(0, Math.min(n - 1, ix)), x1 = Math.max(0, Math.min(n - 1, ix + 1));
  const y0 = Math.max(0, Math.min(n - 1, iy)), y1 = Math.max(0, Math.min(n - 1, iy + 1));
  const h00 = H[y0 * n + x0], h10 = H[y0 * n + x1], h01 = H[y1 * n + x0], h11 = H[y1 * n + x1];
  return (h00 * (1 - fx) + h10 * fx) * (1 - fy) + (h01 * (1 - fx) + h11 * fx) * fy;
}

/**
 * @param {Float32Array} H  n×n 相对水面高度（米）
 * @param {object} meta     skyline-terrain.json（n / span / mapHalf / terrainHalf）
 * @param {{spawn?:{x:number,z:number,yaw?:number}}} opts
 */
export function loadSkylineTerrainPack(H, meta, opts = {}) {
  const TN = meta.n | 0;
  const TH = +(meta.terrainHalf || meta.span / 2);
  const MH = +(meta.mapHalf || meta.span / 2);
  if (TN !== SKY_HEIGHT_N && TN !== 1024) throw new Error(`skyline 地形尺寸需为 2048（整形场）或 1024（原始），实际 ${TN}`);

  /* 地形纹理：r=高度（世界 y，水面 0），g=真实水体遮罩（1=WaterSystem depth>0.08；没给 water 时全 0=退回整面水），ba=0 */
  const terr4 = new Float32Array(TN * TN * 4);
  for (let i = 0; i < TN * TN; i++) terr4[i * 4] = H[i];
  const water = opts.water && opts.water.length === TN * TN ? opts.water : null;
  if (water) for (let i = 0; i < TN * TN; i++) terr4[i * 4 + 1] = water[i] ? 1 : 0;

  /* 粗格最大高度表：远景海面/空地跳空用 */
  const TMK = TN / SKY_COARSE_N, TMN = SKY_COARSE_N;
  const maxData = new Float32Array(TMN * TMN * 4);
  for (let iz = 0; iz < TMN; iz++) {
    for (let ix = 0; ix < TMN; ix++) {
      let mx = -1e9;
      for (let kz = 0; kz < TMK; kz++) {
        const row = (iz * TMK + kz) * TN;
        for (let kx = 0; kx < TMK; kx++) {
          const v = H[row + ix * TMK + kx];
          if (v > mx) mx = v;
        }
      }
      maxData[(iz * TMN + ix) * 4] = mx;
    }
  }

  const textures = {
    terrain: makeTex(terr4, TN, TN),
    terrH: makeHeightLinear(H, TN),
    groundGrid: dummyTex(),
    elevSpan: dummyTex(),
    elevMeta: dummyTex(),
    elevRef: dummyTex(),
    aux: makeTex(maxData, TMN, TMN),
  };

  const heightAt = (x, z) => sampleField(H, x, z, TH, TN);
  /* 只把函数楼留在陆地低地、且 8 m 内高差 ≤ 1 m 的缓坡上；海里 / 陡坡 / 高山留空 */
  const buildableAt = (x, z) => {
    if (Math.abs(x) > TH - 4 || Math.abs(z) > TH - 4) return false;
    const h = heightAt(x, z);
    if (h < 0.8 || h > 100) return false;
    for (const [dx, dz] of [[8, 0], [-8, 0], [0, 8], [0, -8]]) {
      if (Math.abs(heightAt(x + dx, z + dz) - h) > 1.0) return false;
    }
    return true;
  };
  /* 楼底高度：取楼心与四向 6 m 的最低点，基础只往下贴一点、不悬空 */
  const baseAt = (x, z) => {
    let b = heightAt(x, z);
    for (const [dx, dz] of [[6, 0], [-6, 0], [0, 6], [0, -6]]) {
      const v = heightAt(x + dx, z + dz);
      if (v < b) b = v;
    }
    return b;
  };

  const sp0 = opts.spawn || { x: 0, z: 0, yaw: 0.26 };
  let spawn = { x: sp0.x, z: sp0.z, yaw: sp0.yaw !== undefined ? sp0.yaw : 0.26 };
  if (!buildableAt(spawn.x, spawn.z)) {
    let best = null, bd = Infinity;
    for (let gz = -1400; gz <= 2200; gz += 60) {
      for (let gx = -1800; gx <= 1800; gx += 60) {
        if (!buildableAt(gx, gz)) continue;
        const d = gx * gx + (gz - 800) * (gz - 800);
        if (d < bd) { bd = d; best = { x: gx, z: gz }; }
      }
    }
    if (best) spawn = { ...spawn, x: best.x, z: best.z };
  }
  spawn.y = heightAt(spawn.x, spawn.z);

  const params = {
    variable: true, seed: 0,
    terrainN: TN, terrainHalf: TH, zoneN: TN, mapHalf: MH,
    terrainMaxN: TMN,
    groundCell: 2 * MH, groundN: 1, groundRefW: 1, groundRefRow: 1,
    groundSegOff: [0, 0],
    elevCell: 2 * MH, elevN: 1, elevRefW: 1,
    elevCoarseN: 1, elevCoarseCell: 2 * MH,
    elevTopN: 1, elevTopCell: 2 * MH,
    elevPillarOff: [0, 0], elevCoarseOff: [0, 0], elevTopOff: [0, 0],
    elevNSpan: 0, elevYLo: -120, elevYHi: 0,
    shift: 0,
    walkPlane: -1000,                 // 关闭「单平面台地」快判：高度场有真实丘陵
    waterPlane: SKY_WATER_Y,          // 水面世界 y=0
    walkY: 0, waterY: SKY_WATER_Y, baseY: 0,
    elevTotal: 0, nGroundSegs: 0, nElevTris: 0,
  };

  return {
    params, textures, terrain: H,
    meta: { source: meta.source || 'skyline', mapName: meta.name || '', min: meta.min, max: meta.max, spawn },
    heightAt, buildableAt, baseAt, spawn,
  };
}