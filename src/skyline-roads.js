/**
 * skyline-roads.js — RAY 统一路网层（skyline 真实路网：地面路 / 高速 / 高架桥 / 匝道 / 路口面共用一套图元表）
 *
 * 数据：data/skyline-roads.json（bake-skyline-roads.mjs 烘的 10 m 路段 + nstrip 真实轮廓路口面）
 * 图元统一编号：0..nSegs-1 是路段，nSegs..nSegs+nJuncs-1 是路口面。每个图元占 4 个 RGBA 纹素：
 *   路段：
 *     t0: mx, my, mz, hl            （段中点世界坐标、半长）
 *     t1: dx, dz, ky, halfW         （水平方向、纵向坡度、外沿半宽）
 *     t2: halfCarry, thickness, flags, tHalf  （车行道半宽、板厚、类型位 + 高架/侧墙/高桥、轨床半宽）
 *     t3: extA, extB, tLatA, tLatB  （A/B 两端弯道补角延长、轨道中心线横向偏移）
 *     flags = cls(bit0..2，0 普通 / 1 高速 / 2 桥 / 3 铁路 / 4 地铁) | 高架 8
 *   路口面（nstrip/junc 真实覆盖轮廓，简单多边形，凹形保留；平面 y = a*x + b*z + c）：
 *     t0: a, b, c, 0
 *     t1: minX, minZ, maxX, maxZ
 *     t2: vTexelStart, nVerts, thickness, cls  （顶点表起始纹素号；每纹素存一对顶点 x,z；cls 0 沥青 / 1 转角人行道 / 3 道砟 / 4 地铁混凝土）
 * 加速：粗格（256×256，56 m/格）与引用表拼在同一张 256 宽图集纹理 uRoadGrid（前 256 行=粗格，之后=引用表），省下一个采样器槽；
 * 标线：本文件末尾 buildSkylineMarksPack 把 data/skyline-marks.bin.gz（游戏原生标线网格）打包成 8 m 粗格引用 + 三角表两张纹理，
 *       由 city-ray.js 的 markMask 在 RAY 着色器里逐像素 texelFetch 查表（0 三角面 / 0 绘制调用）。
 */

import * as THREE from '../vendor/three.module.js';

export const ROAD_GRID_N = 256;   // 56 m/格（最新 America 地图 1109 km 路网；128 格时单格最多 146 段，细一档降到 50 内）
export const ROAD_SEG_W = 256;    // 每行 64 个图元 × 4 纹素
export const ROAD_REF_W = 256;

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

/**
 * @param {{segments:number[][], junctions?:any[], mapHalf?:number}} raw  skyline-roads.json
 * @param {{mapHalf?:number}} opts
 */
export function buildSkylineRoadPack(raw, opts = {}) {
  const segsIn = raw.segments || [];
  const juncIn = raw.junctions || [];
  const n = segsIn.length;
  const nJ = juncIn.length;
  const P = n + nJ;
  const half = +(opts.mapHalf || raw.mapHalf || 7168);
  const cell = 2 * half / ROAD_GRID_N;
  const buckets = new Map();
  let maxCellRefs = 0;

  const addCell = (cx, cz, pid) => {
    if (cx < 0 || cz < 0 || cx >= ROAD_GRID_N || cz >= ROAD_GRID_N) return;
    const key = cz * ROAD_GRID_N + cx;
    let b = buckets.get(key);
    if (!b) { b = []; buckets.set(key, b); }
    if (b[b.length - 1] !== pid) b.push(pid);   // 同一图元只进一次
  };

  const info = new Array(P + (raw.nodeWalls ? raw.nodeWalls.length : 0));
  let vTexels = 0;
  for (let j = 0; j < nJ; j++) {
    const flat = juncIn[j][4] || [];
    vTexels += Math.ceil((flat.length / 2) / 2);
  }
  const nWP0 = raw.nodeWalls ? raw.nodeWalls.length : 0;
  const wallBase = P * 4 + vTexels;        // 每段 1 纹素：latL, latR, wallMask, topOffSub
  const nodeBase = wallBase + n;           // 节点墙片每片 2 纹素：外立面 A + 外法线 / 外立面 B + 外法线
  const totalTexels = nodeBase + nWP0 * 2;
  const rows = Math.max(1, Math.ceil(totalTexels / ROAD_SEG_W));
  const segData = new Float32Array(ROAD_SEG_W * rows * 4);
  const vBase = P * 4;

  for (let sid = 0; sid < n; sid++) {
    const s = segsIn[sid];
    const ax = s[0], ay = s[1], az = s[2], bx = s[3], by = s[4], bz = s[5];
    const halfW = Math.max(0.25, s[6] || 4), halfCarry = Math.max(0.2, Math.min(halfW, s[7] || halfW * 0.8));
    const flags = s[8] | 0;
    const cls = flags & 7;
    const elevated = (flags & 8) !== 0;
    const thickIn = +s[14] || 0;
    const thickness = thickIn > 0 ? thickIn
      : (cls === 3 || cls === 4) ? (elevated ? 1.5 : 0.35)
      : (elevated ? 2.0 : 0.35);
    const len = Math.hypot(bx - ax, bz - az);
    if (len < 0.25) { info[sid] = null; continue; }
    const dx = (bx - ax) / len, dz = (bz - az) / len;
    const mx = (ax + bx) * 0.5, mz = (az + bz) * 0.5, my = (ay + by) * 0.5;
    const ky = (by - ay) / len;
    const eA = Math.max(0, Math.min(40, s[9] || 0));
    const eB = Math.max(0, Math.min(40, s[10] || 0));
    const tLatA = s[11] !== undefined ? +s[11] : 0;
    const tLatB = s[12] !== undefined ? +s[12] : 0;
    const tHalf = s[13] !== undefined ? +s[13] : 1.35;
    const topOffSub = s[15] !== undefined ? +s[15] : 0;
    const latL = s[16] !== undefined ? +s[16] : halfW;
    const latR = s[17] !== undefined ? +s[17] : halfW;
    const wallMask = (s[18] | 0) & 3;
    const hl = len * 0.5 + 0.14;    // 端点略搭 14 cm，弯道/折线接头不露缝
    const o = sid * 16;
    segData[o] = mx; segData[o + 1] = my; segData[o + 2] = mz; segData[o + 3] = hl;
    segData[o + 4] = dx; segData[o + 5] = dz; segData[o + 6] = ky; segData[o + 7] = halfW;
    /* flags: cls bit0..2 | 高架 8 | 路口端 16/32 | sideTop<0 64 | 左/右有墙 128/256 */
    segData[o + 8] = halfCarry; segData[o + 9] = thickness; segData[o + 10] = flags | ((wallMask & 1) ? 128 : 0) | ((wallMask & 2) ? 256 : 0); segData[o + 11] = tHalf;
    segData[o + 12] = eA; segData[o + 13] = eB; segData[o + 14] = tLatA; segData[o + 15] = tLatB;
    const wo = (wallBase + sid) * 4;
    segData[wo] = latL; segData[wo + 1] = latR; segData[wo + 2] = wallMask; segData[wo + 3] = topOffSub;
    info[sid] = { minY: Math.min(ay, by) - thickness, maxY: Math.max(ay, by) + (wallMask ? 1.3 : 0), thickness, halfW, mx, mz, hl, dx, dz,
      cx: (ax - dx * eA + bx + dx * eB) * 0.5, cz: (az - dz * eA + bz + dz * eB) * 0.5,
      rad: 0.5 * Math.hypot((bx - ax) + (eA + eB) * dx, (bz - az) + (eA + eB) * dz) + halfW + 2.0 };
    /* 段的水平包围盒（含两端延长）覆盖到的粗格 */
    const axE = ax - dx * eA, azE = az - dz * eA, bxE = bx + dx * eB, bzE = bz + dz * eB;
    const x0 = Math.floor((Math.min(axE, bxE) - halfW - 0.7 + half) / cell);
    const x1 = Math.floor((Math.max(axE, bxE) + halfW + 0.7 + half) / cell);
    const z0 = Math.floor((Math.min(azE, bzE) - halfW - 0.7 + half) / cell);
    const z1 = Math.floor((Math.max(azE, bzE) + halfW + 0.7 + half) / cell);
    for (let cz = z0; cz <= z1; cz++) for (let cx = x0; cx <= x1; cx++) addCell(cx, cz, sid);
  }

  let curVT = 0, maxHullV = 0;
  for (let j = 0; j < nJ; j++) {
    const pa = +juncIn[j][0] || 0, pb = +juncIn[j][1] || 0, pc = +juncIn[j][2] || 0;
    const th = +juncIn[j][3] || 0.05;
    const flat = juncIn[j][4] || [];
    const cls = juncIn[j][5] | 0;   // 0 沥青 / 1 转角人行道
    const nv = flat.length >> 1;
    if (nv < 3) { info[n + j] = null; continue; }
    const pid = n + j;
    let xmin = 1e9, xmax = -1e9, zmin = 1e9, zmax = -1e9, ymin = 1e9, ymax = -1e9;
    for (let i = 0; i < nv; i++) {
      const x = flat[i * 2], z = flat[i * 2 + 1];
      if (x < xmin) xmin = x; if (x > xmax) xmax = x;
      if (z < zmin) zmin = z; if (z > zmax) zmax = z;
      const y = pa * x + pb * z + pc;
      if (y < ymin) ymin = y; if (y > ymax) ymax = y;
    }
    const o = pid * 16;
    segData[o] = pa; segData[o + 1] = pb; segData[o + 2] = pc; segData[o + 3] = 0;
    segData[o + 4] = xmin; segData[o + 5] = zmin; segData[o + 6] = xmax; segData[o + 7] = zmax;
    segData[o + 8] = vBase + curVT; segData[o + 9] = nv; segData[o + 10] = th; segData[o + 11] = cls;
    for (let i = 0; i < nv; i += 2) {
      const to = (vBase + curVT) * 4;
      segData[to] = flat[i * 2]; segData[to + 1] = flat[i * 2 + 1];
      if (i + 1 < nv) { segData[to + 2] = flat[(i + 1) * 2]; segData[to + 3] = flat[(i + 1) * 2 + 1]; }
      curVT++;
    }
    info[pid] = { minY: ymin, maxY: ymax, thickness: th,
      cx: (xmin + xmax) * 0.5, cz: (zmin + zmax) * 0.5,
      rad: 0.5 * Math.hypot(xmax - xmin, zmax - zmin) + 1.5 };
    if (nv > maxHullV) maxHullV = nv;
    const x0 = Math.floor((xmin - 0.5 + half) / cell), x1 = Math.floor((xmax + 0.5 + half) / cell);
    const z0 = Math.floor((zmin - 0.5 + half) / cell), z1 = Math.floor((zmax + 0.5 + half) / cell);
    for (let cz = z0; cz <= z1; cz++) for (let cx = x0; cx <= x1; cx++) addCell(cx, cz, pid);
  }

  /* 节点侧墙公式片（nstrip.w 外轮廓）：每片是一条外立面直线段 + 外法线，墙厚 0.5 m 朝内，高度由 RAY 按地形公式算 */
  const nodeWallsIn = raw.nodeWalls || [];
  const nWP = nodeWallsIn.length;
  for (let wi = 0; wi < nWP; wi++) {
    const q = nodeWallsIn[wi];
    if (!Array.isArray(q) || q.length < 8) { info[P + wi] = null; continue; }
    const [x0, y0, z0, x1, y1, z1, nx, nz] = q;
    const t0 = nodeBase + wi * 2;
    segData[t0 * 4] = x0; segData[t0 * 4 + 1] = y0; segData[t0 * 4 + 2] = z0; segData[t0 * 4 + 3] = nx;
    segData[t0 * 4 + 4] = x1; segData[t0 * 4 + 5] = y1; segData[t0 * 4 + 6] = z1; segData[t0 * 4 + 7] = nz;
    const id = P + wi;
    const xmin = Math.min(x0, x1), xmax = Math.max(x0, x1);
    const zmin = Math.min(z0, z1), zmax = Math.max(z0, z1);
    info[id] = {
      minY: Math.min(y0, y1) - 0.5, maxY: Math.max(y0, y1) + 1.2,
      cx: (x0 + x1) * 0.5, cz: (z0 + z1) * 0.5,
      rad: 0.5 * Math.hypot(x1 - x0, z1 - z0) + 1.0,
    };
    const pad = 0.9;
    const cx0 = Math.floor((xmin - pad + half) / cell), cx1 = Math.floor((xmax + pad + half) / cell);
    const cz0 = Math.floor((zmin - pad + half) / cell), cz1 = Math.floor((zmax + pad + half) / cell);
    for (let cz = cz0; cz <= cz1; cz++) for (let cx = cx0; cx <= cx1; cx++) addCell(cx, cz, id);
  }

  /* 标线（车道线/边线/斑马线/双白中心线等）不再用公式按路段端头推：直接用游戏原生 skyline-marks.bin.gz
     在 RAY 里查表求交（见文件末尾 buildSkylineMarksPack），路段 flags 不再置 bit4/bit5 */

  /* 粗格 + 引用表拼成同一张 256 宽图集（节省一个采样器槽给标线层）：前 ROAD_GRID_N 行 = 256² 粗格，之后每行 256 个引用纹素 */
  if (ROAD_GRID_N !== ROAD_REF_W) throw new Error('road grid / ref width must match for atlas');
  let totalRefs = 0;
  for (const b of buckets.values()) { totalRefs += b.length; if (b.length > maxCellRefs) maxCellRefs = b.length; }
  const refRows = Math.max(1, Math.ceil(totalRefs / ROAD_REF_W));
  const gridTexels = ROAD_GRID_N * ROAD_GRID_N;
  const atlasRows = ROAD_GRID_N + refRows;
  const atlasData = new Float32Array(ROAD_GRID_N * atlasRows * 4);
  let cursor = 0;
  for (const [key, b] of buckets) {
    const gx = key % ROAD_GRID_N, gz = Math.floor(key / ROAD_GRID_N);
    let minY = 1e9, maxY = -1e9;
    for (const pid of b) {
      const q = info[pid];
      if (!q) continue;
      minY = Math.min(minY, q.minY - 0.6);
      maxY = Math.max(maxY, q.maxY + 0.9);
    }
    const go = (gz * ROAD_GRID_N + gx) * 4;
    atlasData[go] = cursor; atlasData[go + 1] = b.length; atlasData[go + 2] = minY; atlasData[go + 3] = maxY;
    for (const pid of b) {
      const ro = (gridTexels + cursor) * 4;
      atlasData[ro] = pid;
      const q = info[pid];
      /* gba = 图元 XZ 包围圆（圆心 x/z + 半径）：RAY 求交先用它把偏离射线横向太远的引用挡在 roadLoad 之前 */
      if (q) { atlasData[ro + 1] = q.cx; atlasData[ro + 2] = q.cz; atlasData[ro + 3] = q.rad; }
      cursor++;
    }
  }

  const textures = {
    roadGrid: makeTex(atlasData, ROAD_GRID_N, atlasRows),
    roadSeg: makeTex(segData, ROAD_SEG_W, rows),
  };
  let yLo = 1e9, yHi = -1e9;
  for (let pid = 0; pid < info.length; pid++) {
    const q = info[pid];
    if (!q) continue;
    yLo = Math.min(yLo, q.minY - 0.5);
    yHi = Math.max(yHi, q.maxY + 0.6);
  }
  const params = {
    roadMode: true,
    roadGridN: ROAD_GRID_N,
    roadGridCell: cell,
    roadRefW: ROAD_REF_W,
    roadRefRow0: ROAD_GRID_N,   // 引用表在 uRoadGrid 图集里的起始行（前 256 行是粗格）
    roadRefRows: refRows,
    roadSegW: ROAD_SEG_W,
    roadSegRows: rows,
    nRoadSegs: n,
    nRoadJuncs: nJ,
    nWallPieces: nWP,
    roadWallTex: wallBase,
    roadNodeTex: nodeBase,
    roadPolyLoop: Math.max(16, maxHullV + 2),
    roadYLo: Number.isFinite(yLo) ? yLo : -10,
    roadYHi: Number.isFinite(yHi) ? yHi : 100,
  };
  return {
    textures, params,
    meta: {
      nSegs: n, nRoadSegs: raw.nRoadSegs ?? n, nWallSegs: raw.nWallSegs ?? 0, nWallPieces: nWP,
      nJuncs: nJ, nJuncAsph: raw.nJuncAsph ?? nJ, nJuncSide: raw.nJuncSide ?? 0,
      nJuncBall: raw.nJuncBall ?? 0, nJuncConc: raw.nJuncConc ?? 0,
      maxHullV, nElev: raw.nElevSegs ?? 0, nGround: raw.nGroundSegs ?? 0,
      nCarRoads: raw.nCarRoads ?? raw.nRoads ?? 0, nTrackRoads: raw.nTrackRoads ?? 0, nTunnelSkipped: raw.nTunnelSkipped ?? 0,
      nWallEdges: raw.nWallEdges ?? 0,
      totalLen: raw.totalLen || 0, carLen: raw.carLen || 0, trackLen: raw.trackLen || 0,
      totalRefs, maxCellRefs, refRows, segRows: rows, segBytes: segData.byteLength,
      bytes: segData.byteLength + atlasData.byteLength,
    },
  };
}

/* ============================================================ 真实标线层（游戏原生 marks 网格 → RAY 逐像素查表） */
export const MARKS_GRID_STEP = 8;   // 标线粗格边长（m）：America 实测单格引用最多 66、99.9% ≤ 38
export const MARKS_DATA_W = 2048;   // uMarksData 纹理宽（2 的幂，着色器用位运算取行列）
export const MARKS_REF_W = 2048;    // uMarksRef 纹理宽

/**
 * 把 data/skyline-marks.bin.gz 解压后的二进制打包成 RAY 标线纹理（0 三角面 / 0 绘制调用，全屏着色器 texelFetch 查表）：
 *   - uMarksData（RGBA32F，宽 2048）：
 *       前 2*M 个纹素 = 每个标线三角 2 纹素：t0=(x0,z0,x1,z1)  t1=(x2,z2,y均,0)（世界坐标，与路由同一 y 基准）
 *       之后 = 8 m 粗格表，每纹素 2 格：rg=(引用起点, 引用数) 存偶数格，ba 存奇数格
 *   - uMarksRef（R32F，宽 2048）：按格引用表，每纹素一个三角号
 * @param {ArrayBuffer} buf  skyline-marks.bin.gz 解压后的数据（u32 nv, u32 ni, f32 nv*3 pos, u32 ni idx）
 * @param {{mapHalf?:number, cell?:number}} opts
 */
export function buildSkylineMarksPack(buf, opts = {}) {
  if (!buf || buf.byteLength < 8) return null;
  const t0 = performance.now();
  const dv = new DataView(buf);
  const nv = dv.getUint32(0, true), ni = dv.getUint32(4, true);
  const pos = new Float32Array(buf, 8, nv * 3);
  const idx = new Uint32Array(buf, 8 + nv * 12, ni);
  const M = (ni / 3) | 0;
  const half = +(opts.mapHalf || 7168);
  const cell = +(opts.cell || MARKS_GRID_STEP);
  const GN = Math.round(2 * half / cell);
  const NC = GN * GN;
  const inv = 1 / cell;
  const counts = new Uint16Array(NC);
  const cellSpan = (t, out) => {
    const a = idx[t * 3] * 3, b = idx[t * 3 + 1] * 3, c = idx[t * 3 + 2] * 3;
    const ax = pos[a], az = pos[a + 2], bx = pos[b], bz = pos[b + 2], cx = pos[c], cz = pos[c + 2];
    if (!(ax === ax && az === az && bx === bx && bz === bz && cx === cx && cz === cz)) return false;
    const x0 = Math.min(ax, bx, cx), x1 = Math.max(ax, bx, cx), z0 = Math.min(az, bz, cz), z1 = Math.max(az, bz, cz);
    if (x1 < -half || x0 > half || z1 < -half || z0 > half) return false;
    let cx0 = Math.floor((x0 + half) * inv), cx1 = Math.floor((x1 + half) * inv);
    let cz0 = Math.floor((z0 + half) * inv), cz1 = Math.floor((z1 + half) * inv);
    if (cx0 < 0) cx0 = 0; if (cz0 < 0) cz0 = 0; if (cx1 >= GN) cx1 = GN - 1; if (cz1 >= GN) cz1 = GN - 1;
    if (cx1 < cx0 || cz1 < cz0) return false;
    out[0] = cx0; out[1] = cx1; out[2] = cz0; out[3] = cz1;
    return true;
  };
  const sp = [0, 0, 0, 0];
  let maxCellRefs = 0;
  for (let t = 0; t < M; t++) {
    if (!cellSpan(t, sp)) continue;
    for (let cz = sp[2]; cz <= sp[3]; cz++) {
      const row = cz * GN;
      for (let cx = sp[0]; cx <= sp[1]; cx++) {
        const c = row + cx;
        const v = ++counts[c];
        if (v > maxCellRefs) maxCellRefs = v;
      }
    }
  }
  const offs = new Uint32Array(NC + 1);
  let acc = 0;
  for (let c = 0; c < NC; c++) { offs[c] = acc; acc += counts[c]; }
  offs[NC] = acc;
  const totalRefs = acc;
  const refData = new Float32Array(totalRefs);
  const cur = offs.slice(0, NC);
  for (let t = 0; t < M; t++) {
    if (!cellSpan(t, sp)) continue;
    for (let cz = sp[2]; cz <= sp[3]; cz++) {
      const row = cz * GN;
      for (let cx = sp[0]; cx <= sp[1]; cx++) {
        const c = row + cx;
        refData[cur[c]++] = t;
      }
    }
  }
  /* 三角表 + 粗格表写进同一张 uMarksData */
  const triTexels = M * 2;
  const totalTexels = triTexels + Math.ceil(NC / 2);
  const rows = Math.max(1, Math.ceil(totalTexels / MARKS_DATA_W));
  const data = new Float32Array(MARKS_DATA_W * rows * 4);
  for (let t = 0; t < M; t++) {
    const a = idx[t * 3] * 3, b = idx[t * 3 + 1] * 3, c = idx[t * 3 + 2] * 3;
    const o = t * 8;
    data[o] = pos[a]; data[o + 1] = pos[a + 2]; data[o + 2] = pos[b]; data[o + 3] = pos[b + 2];
    data[o + 4] = pos[c]; data[o + 5] = pos[c + 2]; data[o + 6] = (pos[a + 1] + pos[b + 1] + pos[c + 1]) / 3; data[o + 7] = 0;
  }
  let occ = 0;
  for (let c = 0; c < NC; c++) {
    const cnt = counts[c];
    if (!cnt) continue;
    occ++;
    const gt = triTexels + (c >> 1);
    const fo = gt * 4;
    if ((c & 1) === 0) { data[fo] = offs[c]; data[fo + 1] = cnt; }
    else { data[fo + 2] = offs[c]; data[fo + 3] = cnt; }
  }
  const dataTex = new THREE.DataTexture(data, MARKS_DATA_W, rows, THREE.RGBAFormat, THREE.FloatType);
  dataTex.minFilter = THREE.NearestFilter; dataTex.magFilter = THREE.NearestFilter;
  dataTex.wrapS = THREE.ClampToEdgeWrapping; dataTex.wrapT = THREE.ClampToEdgeWrapping;
  dataTex.generateMipmaps = false; dataTex.colorSpace = THREE.NoColorSpace; dataTex.needsUpdate = true;
  const refRows = Math.max(1, Math.ceil(totalRefs / MARKS_REF_W));
  const refTexData = new Float32Array(MARKS_REF_W * refRows);
  refTexData.set(refData);
  const refTex = new THREE.DataTexture(refTexData, MARKS_REF_W, refRows, THREE.RedFormat, THREE.FloatType);
  refTex.minFilter = THREE.NearestFilter; refTex.magFilter = THREE.NearestFilter;
  refTex.wrapS = THREE.ClampToEdgeWrapping; refTex.wrapT = THREE.ClampToEdgeWrapping;
  refTex.generateMipmaps = false; refTex.colorSpace = THREE.NoColorSpace; refTex.needsUpdate = true;
  const params = {
    marksOn: true, mapHalf: half, cell, gridN: GN,
    dataW: MARKS_DATA_W, refW: MARKS_REF_W,
    gridTexBase: triTexels, nTris: M, loopMarks: Math.max(8, maxCellRefs + 2),
  };
  const meta = {
    nTris: M, totalRefs, maxCellRefs, occCells: occ, rows, refRows,
    bytes: data.byteLength + refTexData.byteLength, buildMs: performance.now() - t0,
  };
  return { textures: { marksData: dataTex, marksRef: refTex }, params, meta };
}