/**
 * inst-plan.js — skyline 沿街楼栋数据（research/data/skyline-buildings.bin.gz）× RAY 函数楼 → 楼表
 *
 * 数据口径（只读，不改）：每条 9 个 Float32：x, z, yaw, w(沿街宽), d(进深), totalH(基础底到闭合顶总高), baseY(基础底 y), seed, kindIdx。
 *   · 楼栋由 tools/bake-skyline-buildings.mjs 沿 skyline 真实路网两侧布点：全部车行路 / 高速 / 高架 / 铁路 / 地铁走廊
 *     与路口面都做了精确几何避让，楼栋占地不压任何路面；
 *   · 朝向 yaw 使本地 +X 沿街、本地 -Z（正面/店面）朝向路面，RAY 与 pure3d 两条路线共用同一份楼栋坐标；
 *   · 楼型（kindIdx）与层数在烘焙阶段按 src/facade-spec.js 定死：G/fh/勒脚 ×1.2，H = G + (floors−1)·fh + 女儿墙，
 *     yRef = 临街正面两角 + 中点地面较高者 + 0.05 m，立面 y=0 从 yRef 起算（地面以下只画素色基础）；
 *   · 楼格索引：96m 均匀方格，每格 (起始引用号, 引用数, 格内最高盒顶, 0)；引用表每纹素存「楼号 + 该格系下按朝向的紧外包盒」，
 *     着色器初筛读 1 纹素就能把打不中的候选楼筛掉（详见 refData 打包处注释）。
 */

import { KINDS } from './city-plan.js';
import { facadeFromClosedH, yRefFromTerrain } from './facade-spec.js';

function hashI(i, salt) {
  let h = (Math.imul(i, 374761393) + Math.imul(salt, 668265263)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}
export function buildRoadsidePlan(bldBuf, mapHalf, opts = {}) {
  const cell = opts.cell || 96;
  const REFW = 512;
  const N = Math.ceil((2 * mapHalf) / cell);
  const u8 = new Uint8Array(bldBuf);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const n = dv.getUint32(0, true);
  const stride = 9;
  const f = new Float32Array(u8.buffer, u8.byteOffset + 4, n * stride);
  const heightAt = opts.heightAt || ((x, z) => 0);

  const f32 = () => new Float32Array(n);
  const x = f32(), z = f32(), w = f32(), d = f32(), top = f32(), by = f32(), groundRel = f32();
  const yaw = f32(), cs = f32(), sn = f32();
  const tyIdx = new Uint8Array(n);
  const kindIdx = new Uint8Array(n), style = new Uint8Array(n);
  const floors = new Uint16Array(n), fh = f32(), groundH = f32(), plinth = f32(), bseed = f32();
  const variant = new Uint8Array(n), form = new Uint8Array(n);
  const wall = new Int32Array(n), trim = new Int32Array(n), roof = new Int32Array(n);
  const glass = new Int32Array(n), frame = new Int32Array(n), band = new Int32Array(n), sign = new Int32Array(n);
  const kindCount = new Array(KINDS.length).fill(0);
  const typeCount = new Map();

  /* 格索引用：先把每栋的格范围记下（按膨胀到世界外包盒） */
  const c0x = new Int16Array(n), c1x = new Int16Array(n);
  const c0z = new Int16Array(n), c1z = new Int16Array(n);
  const cellCount = new Int32Array(N * N);
  const cellTop = new Float32Array(N * N);

  let maxTop = 0;
  for (let m = 0; m < n; m++) {
    const o = m * stride;
    const bx = f[o], bz = f[o + 1], byaw = f[o + 2], bw = f[o + 3], bd = f[o + 4], bh = f[o + 5], bBy = f[o + 6];
    const c = Math.cos(byaw), s = Math.sin(byaw);
    const ki = Math.max(0, Math.min(KINDS.length - 1, Math.round(f[o + 8])));
    const K = KINDS[ki];
    /* 立面基准 yRef（同烘焙同一公式）；gRel = yRef − 基础底；H = 闭合立面高（yRef → 女儿墙顶），盒底仍为 baseY */
    const yRef = opts.heightAt ? yRefFromTerrain(bx, bz, byaw, bd, bw, heightAt) : (bBy + 1.2);
    const gRel = Math.max(0, yRef - bBy);
    const fm = facadeFromClosedH(K.kind, Math.max(1.0, bh - gRel));
    const pick = (arr, fb, salt) => (arr && arr.length ? arr[((hashI(m, salt) * arr.length) | 0)] : fb);

    x[m] = bx; z[m] = bz; w[m] = bw; d[m] = bd; top[m] = fm.H; by[m] = bBy; groundRel[m] = gRel;
    yaw[m] = byaw; cs[m] = c; sn[m] = s;
    tyIdx[m] = ki; kindIdx[m] = ki; style[m] = K.style; floors[m] = fm.floors; fh[m] = fm.fh; groundH[m] = fm.G; plinth[m] = fm.plinth;
    bseed[m] = +hashI(m, 1).toFixed(4);
    variant[m] = (hashI(m, 3) * K.variantPool) | 0;
    form[m] = (hashI(m, 4) * 4) | 0;
    wall[m] = K.wall[(hashI(m, 2) * K.wall.length) | 0];
    trim[m] = K.trim; roof[m] = K.roof; glass[m] = K.glass;
    frame[m] = pick(K.frame, K.trim, 5);
    band[m] = pick(K.band, K.trim, 6);
    sign[m] = pick(K.sign, K.trim, 7);
    kindCount[ki]++;
    typeCount.set(K.kind, (typeCount.get(K.kind) || 0) + 1);

    /* 世界轴对齐外包盒（只用于进格；显卡求交另有保守圆裁剪） */
    const hx = (Math.abs(c) * bw + Math.abs(s) * bd) * 0.5;
    const hz = (Math.abs(s) * bw + Math.abs(c) * bd) * 0.5;
    const ix0 = Math.max(0, Math.min(N - 1, Math.floor((bx - hx + mapHalf) / cell)));
    const ix1 = Math.max(0, Math.min(N - 1, Math.floor((bx + hx + mapHalf) / cell)));
    const iz0 = Math.max(0, Math.min(N - 1, Math.floor((bz - hz + mapHalf) / cell)));
    const iz1 = Math.max(0, Math.min(N - 1, Math.floor((bz + hz + mapHalf) / cell)));
    c0x[m] = ix0; c1x[m] = ix1; c0z[m] = iz0; c1z[m] = iz1;
    const absTop = bBy + gRel + fm.H;
    for (let iz = iz0; iz <= iz1; iz++) {
      for (let ix = ix0; ix <= ix1; ix++) {
        const b = iz * N + ix;
        cellCount[b]++;
        if (absTop > cellTop[b]) cellTop[b] = absTop;
      }
    }
    if (absTop > maxTop) maxTop = absTop;
  }

  /* 前缀和 → 引用表 */
  const cellStart = new Int32Array(N * N);
  let total = 0, maxPerCell = 0, usedCells = 0;
  for (let b = 0; b < N * N; b++) {
    cellStart[b] = total;
    total += cellCount[b];
    if (cellCount[b] > 0) usedCells++;
    if (cellCount[b] > maxPerCell) maxPerCell = cellCount[b];
  }
  const refs = new Int32Array(total);
  const cursor = Int32Array.from(cellStart);
  for (let k = 0; k < n; k++) {
    for (let iz = c0z[k]; iz <= c1z[k]; iz++) {
      for (let ix = c0x[k]; ix <= c1x[k]; ix++) {
        const b = iz * N + ix;
        refs[cursor[b]++] = k;
      }
    }
  }
  const refRows = Math.max(1, Math.ceil(total / REFW));
  const cellData = new Float32Array(N * N * 4);
  for (let b = 0; b < N * N; b++) {
    cellData[b * 4] = cellStart[b];
    cellData[b * 4 + 1] = cellCount[b];
    cellData[b * 4 + 2] = cellTop[b];
  }
  /* 每条格引用 1 个纹素带齐「楼号 + 该格系下的紧外包盒」（外扩 2 m 覆盖凸出件）：
       .x = 楼号；.y = qx0 + qx1*4096；.z = qz0 + qz1*4096；.w = 顶高+1.8 的量化值。
     坐标相对所在楼格原点，[-64, 192) m、1/16 m 一格，低值向下取整、高值向上取整（盒只会偏大不会漏）。
     float32 精确表示 ≤ 2^24 的整数，4095 + 4095*4096 = 16777215 刚好不丢位；着色器 cullDecode 按同一套常数解。 */
  const CQ0 = -64.0, CQS = 16.0, CQM = 4095.0;
  const qLo = (v) => Math.max(0, Math.min(CQM, Math.floor((v - CQ0) * CQS)));
  const qHi = (v) => Math.max(0, Math.min(CQM, Math.ceil((v - CQ0) * CQS)));
  const refData = new Float32Array(REFW * refRows * 4);
  for (let b = 0; b < N * N; b++) {
    const s0 = cellStart[b], cnt = cellCount[b];
    if (cnt === 0) continue;
    const cx = b % N, cz = (b / N) | 0;
    const x0 = -mapHalf + cx * cell, z0 = -mapHalf + cz * cell;
    for (let r = s0; r < s0 + cnt; r++) {
      const k = refs[r];
      const c = Math.abs(cs[k]), s = Math.abs(sn[k]);
      const hx = (c * w[k] + s * d[k]) * 0.5 + 2.0;
      const hz = (s * w[k] + c * d[k]) * 0.5 + 2.0;
      const ax0 = x[k] - hx - x0, ax1 = x[k] + hx - x0;
      const az0 = z[k] - hz - z0, az1 = z[k] + hz - z0;
      const o = r * 4;
      refData[o] = k;
      refData[o + 1] = qLo(ax0) + qHi(ax1) * 4096;
      refData[o + 2] = qLo(az0) + qHi(az1) * 4096;
      refData[o + 3] = Math.min(CQM, Math.ceil((by[k] + groundRel[k] + top[k] + 1.8) * CQS));
    }
  }

  const plan = {
    n, nInst: n, nService: 0, nFiltered: 0, half: mapHalf,
    x, z, w, d, top, by, groundRel, yaw, cs, sn,
    tyIdx, kindIdx, style, floors, fh, groundH, plinth, bseed, variant, form,
    wall, trim, roof, glass, frame, band, sign,
    kindCount, typeCount, serviceTypes: new Set(),
    spawn: opts.spawn || null,
    bldOn: true,
    grid: {
      cell, n: N, refW: REFW, refRows, total, maxPerCell, usedCells, maxTop,
      cellStart, cellCount, refs, cellData, refData,
    },
  };
  return plan;
}

/* 每帧碰撞查询的游标：同一栋楼被多格重复引用只回调一次 */
let _stamp = 0;
let _stampArr = null;
export function forEachNearInst(plan, px, pz, radius, fn) {
  const g = plan.grid, half = plan.half, cell = g.cell, N = g.n;
  if (!_stampArr || _stampArr.length < plan.n) _stampArr = new Int32Array(plan.n).fill(-1);
  _stamp++;
  const ix0 = Math.max(0, Math.floor((px - radius + half) / cell));
  const ix1 = Math.min(N - 1, Math.floor((px + radius + half) / cell));
  const iz0 = Math.max(0, Math.floor((pz - radius + half) / cell));
  const iz1 = Math.min(N - 1, Math.floor((pz + radius + half) / cell));
  for (let iz = iz0; iz <= iz1; iz++) {
    for (let ix = ix0; ix <= ix1; ix++) {
      const b = iz * N + ix;
      const s = g.cellStart[b], e = s + g.cellCount[b];
      for (let r = s; r < e; r++) {
        const k = g.refs[r];
        if (_stampArr[k] === _stamp) continue;
        _stampArr[k] = _stamp;
        fn(k);
      }
    }
  }
}