/**
 * road-mesh-3d.js — 把 skyline-roads.json（合并长段 + 路口面）直接生成 3D 路网表面网格
 *
 * 用途：现在的默认管线把「地形 + 路网」都放进 3D 叠加层（同一张颜色 + 深度 RT），
 * RAY 只保留水面/天空/合成；路网不再逐像素做 12 万段的射线求交。
 * 画法：路面按 6 列断面（人行道 / 路缘 / 车行道 / 车行道 / 路缘 / 人行道）顶点色 + 高架侧面/底板/端头，
 * 路口面按真实凹多边形耳切三角化；车道标线由已有 skyline-marks 网格叠在上面。
 */
import * as THREE from '../vendor/three.module.js';

class MeshBuf {
  constructor() {
    this.pos = new Float32Array(1 << 20);
    this.col = new Float32Array(1 << 20);
    this.idx = new Uint32Array(1 << 19);
    this.nv = 0; this.ni = 0;
  }
  ensureV(k) {
    if ((this.nv + k) * 3 <= this.pos.length) return;
    let cap = this.pos.length; while ((this.nv + k) * 3 > cap) cap *= 2;
    const p = new Float32Array(cap); p.set(this.pos); this.pos = p;
    const c = new Float32Array(cap); c.set(this.col); this.col = c;
  }
  ensureI(k) {
    if (this.ni + k <= this.idx.length) return;
    let cap = this.idx.length; while (this.ni + k > cap) cap *= 2;
    const a = new Uint32Array(cap); a.set(this.idx); this.idx = a;
  }
  v(x, y, z, r, g, b) {
    const o = this.nv * 3; this.pos[o] = x; this.pos[o + 1] = y; this.pos[o + 2] = z;
    this.col[o] = r; this.col[o + 1] = g; this.col[o + 2] = b;
    return this.nv++;
  }
  tri(a, b, c) { this.idx[this.ni++] = a; this.idx[this.ni++] = b; this.idx[this.ni++] = c; }
  quad(a, b, c, d) { this.tri(a, b, c); this.tri(a, c, d); }
}

/* 凹多边形耳切（XZ 平面），输入 flat=[x,z,...]；返回顶点点序三角索引（局部 0..nv-1） */
function earClip(flat, nv) {
  if (nv < 3) return [];
  let area = 0;
  for (let i = 0, k = nv - 1; i < nv; k = i++) area += flat[k * 2] * flat[i * 2 + 1] - flat[i * 2] * flat[k * 2 + 1];
  const ord = [];
  for (let i = 0; i < nv; i++) ord.push(area >= 0 ? i : nv - 1 - i);
  const pt = (i) => [flat[i * 2], flat[i * 2 + 1]];
  const cross = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  const inTri = (p, a, b, c) => {
    const d1 = cross(a, b, p), d2 = cross(b, c, p), d3 = cross(c, a, p);
    return d1 >= -1e-9 && d2 >= -1e-9 && d3 >= -1e-9;
  };
  const out = [];
  const list = ord.slice();
  let guard = 0;
  while (list.length > 3 && guard++ < nv * 4) {
    let clipped = false;
    for (let i = 0; i < list.length; i++) {
      const ia = list[(i + list.length - 1) % list.length], ib = list[i], ic = list[(i + 1) % list.length];
      const a = pt(ia), b = pt(ib), c = pt(ic);
      if (cross(a, b, c) <= 1e-10) continue;      // 凹顶点 / 共线
      let ear = true;
      for (let k = 0; k < list.length; k++) {
        const ik = list[k];
        if (ik === ia || ik === ib || ik === ic) continue;
        if (inTri(pt(ik), a, b, c)) { ear = false; break; }
      }
      if (!ear) continue;
      out.push(ia, ib, ic);
      list.splice(i, 1);
      clipped = true;
      break;
    }
    if (!clipped) break;
  }
  if (list.length === 3 && out.length < (nv - 2) * 3) out.push(list[0], list[1], list[2]);
  /* 耳切失败（自交/退化）时退回扇形，至少不丢面 */
  if (out.length < (nv - 2) * 3) {
    out.length = 0;
    for (let i = 1; i < nv - 1; i++) out.push(ord[0], ord[i], ord[i + 1]);
  }
  return out;
}

const CONC = [0.43, 0.425, 0.41];
export function buildRoadMesh(roadRaw) {
  /* 路网 / 桥梁分两张网格：贴地路段 + 贴地路口面 → bufGround（「路网」开关），
     高架/桥梁路段（含桥面、侧面、底板、端头）+ 高架路口面（含底板/立面）→ bufBridge（「桥梁」开关） */
  const bufGround = new MeshBuf();
  const bufBridge = new MeshBuf();
  const segs = roadRaw.segments || [], juncs = roadRaw.junctions || [];
  let segN = 0, elevN = 0, juncN = 0, juncElevN = 0;

  /* ---------- 路段 ---------- */
  for (let si = 0; si < segs.length; si++) {
    const s = segs[si];
    const ax = s[0], ay = s[1], az = s[2], bx = s[3], by = s[4], bz = s[5];
    const halfW = Math.max(0.25, s[6] || 4), halfCarry = Math.max(0.2, Math.min(halfW, s[7] || halfW * 0.8));
    const flags = s[8] | 0, cls = flags & 7, elevated = (flags & 8) !== 0;
    const buf = elevated ? bufBridge : bufGround;
    const extA = Math.max(0, s[9] || 0), extB = Math.max(0, s[10] || 0);
    const thickIn = +s[14] || 0;
    const th = thickIn > 0 ? thickIn : ((cls === 3 || cls === 4) ? (elevated ? 1.5 : 0.35) : (elevated ? 2.0 : 0.35));
    const L = Math.hypot(bx - ax, bz - az);
    if (L < 0.25) continue;
    const dx = (bx - ax) / L, dz = (bz - az) / L;
    const px = -dz, pz = dx;
    const mx = (ax + bx) * 0.5, my = (ay + by) * 0.5, mz = (az + bz) * 0.5;
    const ky = (by - ay) / L;
    const hl = L * 0.5 + 0.14;
    const sA = -(hl + extA), sB = hl + extB;
    const yA = my + ky * sA, yB = my + ky * sB;
    const axE = mx + dx * sA, azE = mz + dz * sA;
    const bxE = mx + dx * sB, bzE = mz + dz * sB;

    /* 断面色调：沥青 / 人行道 / 高架护栏色 / 道砟 / 地铁混凝土 */
    const n = 0.03;
    const sidewalk = elevated && (cls === 0 || cls === 1)
      ? [0.55 * (0.94 + n), 0.54 * (0.94 + n), 0.51 * (0.94 + n)]
      : [(0.43 * 1.04) * (0.90 + n), (0.425 * 1.04) * (0.90 + n), (0.41 * 1.04) * (0.90 + n)];
    const asph = cls === 1 ? [0.058 * 0.93, 0.062 * 0.93, 0.068 * 0.93] : [0.085 * 0.93, 0.086 * 0.93, 0.088 * 0.93];
    let topCol, sideCol, botCol;
    if (cls === 3) {
      topCol = [0.25 * 0.9, 0.235 * 0.9, 0.21 * 0.9]; sideCol = CONC.map((v) => v * 0.74); botCol = CONC.map((v) => v * 0.52);
    } else if (cls === 4) {
      topCol = CONC.map((v) => v * 1.08); sideCol = CONC.map((v) => v * 0.96); botCol = CONC.map((v) => v * 0.66);
    } else {
      topCol = asph; sideCol = CONC.map((v) => v * (elevated ? 0.86 : 0.94)); botCol = CONC.map((v) => v * 0.52);
    }
    /* 6 列断面：外缘 / 人行道内缘 / 车行道边 / 车行道 / 人行道内缘 / 外缘 */
    const hc = Math.max(0.2, Math.min(halfW, halfCarry));
    const band = Math.min(0.16, Math.max(0.02, (halfW - hc) * 0.5));
    let offs, cols;
    if (cls === 3 || cls === 4) {
      offs = [-halfW, -hc, hc, halfW];
      cols = [topCol, topCol, topCol, topCol];
    } else if (halfW - hc < 0.2) {
      offs = [-halfW, -hc, hc, halfW];
      cols = [sidewalk, topCol, topCol, sidewalk];
    } else {
      offs = [-halfW, -(hc + band), -hc, hc, hc + band, halfW];
      cols = [sidewalk, sidewalk, topCol, topCol, sidewalk, sidewalk];
    }
    const nOff = offs.length;
    buf.ensureV(nOff * 2 + (elevated ? 24 : 0));   // 路面两行 + 高架外侧/底板/端头 20 顶点
    const baseA = buf.nv;
    for (let k = 0; k < nOff; k++) {
      const c = cols[k];
      buf.v(axE + px * offs[k], yA, azE + pz * offs[k], c[0], c[1], c[2]);
    }
    for (let k = 0; k < nOff; k++) {
      const c = cols[k];
      buf.v(bxE + px * offs[k], yB, bzE + pz * offs[k], c[0], c[1], c[2]);
    }
    buf.ensureI((nOff - 1) * 6);
    for (let k = 0; k + 1 < nOff; k++) {
      const a0 = baseA + k, a1 = baseA + k + 1, b0 = a0 + nOff, b1 = a1 + nOff;
      buf.quad(a0, a1, b1, b0);
    }
    segN++;
    if (elevated) {
      elevN++;
      const yAb = yA - th, yBb = yB - th;
      /* 左右外立面 */
      const wl0 = buf.v(axE - px * halfW, yA, azE - pz * halfW, sideCol[0], sideCol[1], sideCol[2]);
      const wl1 = buf.v(axE - px * halfW, yAb, azE - pz * halfW, sideCol[0] * 0.92, sideCol[1] * 0.92, sideCol[2] * 0.92);
      const wl2 = buf.v(bxE - px * halfW, yBb, bzE - pz * halfW, sideCol[0] * 0.92, sideCol[1] * 0.92, sideCol[2] * 0.92);
      const wl3 = buf.v(bxE - px * halfW, yB, bzE - pz * halfW, sideCol[0], sideCol[1], sideCol[2]);
      const wr0 = buf.v(axE + px * halfW, yA, azE + pz * halfW, sideCol[0], sideCol[1], sideCol[2]);
      const wr1 = buf.v(axE + px * halfW, yAb, azE + pz * halfW, sideCol[0] * 0.92, sideCol[1] * 0.92, sideCol[2] * 0.92);
      const wr2 = buf.v(bxE + px * halfW, yBb, bzE + pz * halfW, sideCol[0] * 0.92, sideCol[1] * 0.92, sideCol[2] * 0.92);
      const wr3 = buf.v(bxE + px * halfW, yB, bzE + pz * halfW, sideCol[0], sideCol[1], sideCol[2]);
      /* 底板 */
      const bt0 = buf.v(axE - px * halfW, yAb, azE - pz * halfW, botCol[0], botCol[1], botCol[2]);
      const bt1 = buf.v(axE + px * halfW, yAb, azE + pz * halfW, botCol[0], botCol[1], botCol[2]);
      const bt2 = buf.v(bxE + px * halfW, yBb, bzE + pz * halfW, botCol[0], botCol[1], botCol[2]);
      const bt3 = buf.v(bxE - px * halfW, yBb, bzE - pz * halfW, botCol[0], botCol[1], botCol[2]);
      /* 两端盖 */
      const capCol = CONC.map((v) => v * 0.82);
      const ca0 = buf.v(axE - px * halfW, yA, azE - pz * halfW, capCol[0], capCol[1], capCol[2]);
      const ca1 = buf.v(axE + px * halfW, yA, azE + pz * halfW, capCol[0], capCol[1], capCol[2]);
      const ca2 = buf.v(axE + px * halfW, yAb, azE + pz * halfW, capCol[0] * 0.9, capCol[1] * 0.9, capCol[2] * 0.9);
      const ca3 = buf.v(axE - px * halfW, yAb, azE - pz * halfW, capCol[0] * 0.9, capCol[1] * 0.9, capCol[2] * 0.9);
      const cb0 = buf.v(bxE - px * halfW, yB, bzE - pz * halfW, capCol[0], capCol[1], capCol[2]);
      const cb1 = buf.v(bxE + px * halfW, yB, bzE + pz * halfW, capCol[0], capCol[1], capCol[2]);
      const cb2 = buf.v(bxE + px * halfW, yBb, bzE + pz * halfW, capCol[0] * 0.9, capCol[1] * 0.9, capCol[2] * 0.9);
      const cb3 = buf.v(bxE - px * halfW, yBb, bzE - pz * halfW, capCol[0] * 0.9, capCol[1] * 0.9, capCol[2] * 0.9);
      buf.ensureI(36);
      buf.quad(wl0, wl1, wl2, wl3);
      buf.quad(wr0, wr1, wr2, wr3);
      buf.quad(bt0, bt1, bt2, bt3);
      buf.quad(ca0, ca1, ca2, ca3);
      buf.quad(cb0, cb1, cb2, cb3);
    }
  }

  /* ---------- 路口面（真实凹多边形，耳切三角化；高架面补底板 + 周边立面） ---------- */
  for (let ji = 0; ji < juncs.length; ji++) {
    const j = juncs[ji];
    const pa = +j[0] || 0, pb = +j[1] || 0, pc = +j[2] || 0, th = +j[3] || 0.05;
    const flat = j[4] || [], cls = j[5] | 0;
    const buf = th > 0.5 ? bufBridge : bufGround;
    const nv = flat.length >> 1;
    if (nv < 3) continue;
    const tris = earClip(flat, nv);
    if (!tris.length) continue;
    let c0;
    if (cls === 4) c0 = CONC.map((v) => v * 1.08);
    else if (cls === 3) c0 = [0.25 * 0.9, 0.235 * 0.9, 0.21 * 0.9];
    else if (cls === 1) c0 = CONC.map((v) => v * 1.04 * 0.95);
    else c0 = [0.082, 0.083, 0.085];
    buf.ensureV(nv);
    const base = buf.nv;
    for (let i = 0; i < nv; i++) {
      const x = flat[i * 2], z = flat[i * 2 + 1];
      buf.v(x, pa * x + pb * z + pc, z, c0[0], c0[1], c0[2]);
    }
    buf.ensureI(tris.length);
    for (let t = 0; t < tris.length; t += 3) buf.tri(base + tris[t], base + tris[t + 1], base + tris[t + 2]);
    if (th > 0.5) {
      /* 高架路口面：底板 + 周边立面 */
      const bot = cls === 4 ? CONC.map((v) => v * 0.66) : CONC.map((v) => v * 0.52);
      const side = cls === 4 ? CONC.map((v) => v * 0.96) : CONC.map((v) => v * 0.86);
      const bbase = buf.nv;
      buf.ensureV(nv * 5);   // 底板 nv + 周边立面 4nv
      for (let i = 0; i < nv; i++) {
        const x = flat[i * 2], z = flat[i * 2 + 1];
        buf.v(x, pa * x + pb * z + pc - th, z, bot[0], bot[1], bot[2]);
      }
      buf.ensureI(tris.length + nv * 6);
      for (let t = 0; t < tris.length; t += 3) buf.tri(bbase + tris[t], bbase + tris[t + 1], bbase + tris[t + 2]);
      for (let i = 0; i < nv; i++) {
        const i2 = (i + 1) % nv;
        const x0 = flat[i * 2], z0 = flat[i * 2 + 1], x1 = flat[i2 * 2], z1 = flat[i2 * 2 + 1];
        const y0 = pa * x0 + pb * z0 + pc, y1 = pa * x1 + pb * z1 + pc;
        const a = buf.v(x0, y0, z0, side[0], side[1], side[2]);
        const b = buf.v(x0, y0 - th, z0, side[0] * 0.9, side[1] * 0.9, side[2] * 0.9);
        const c = buf.v(x1, y1 - th, z1, side[0] * 0.9, side[1] * 0.9, side[2] * 0.9);
        const d = buf.v(x1, y1, z1, side[0], side[1], side[2]);
        buf.quad(a, b, c, d);
      }
    }
    juncN++;
    if (th > 0.5) juncElevN++;
  }

  const mat = new THREE.MeshLambertMaterial({
    vertexColors: true, side: THREE.DoubleSide,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
  });
  const makeMesh = (b, name) => {
    if (b.ni <= 0) return null;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(b.pos.slice(0, b.nv * 3), 3));
    geo.setAttribute('color', new THREE.BufferAttribute(b.col.slice(0, b.nv * 3), 3));
    geo.setIndex(new THREE.BufferAttribute(b.idx.slice(0, b.ni), 1));
    geo.computeVertexNormals();
    geo.computeBoundingSphere();
    const mesh = new THREE.Mesh(geo, mat);
    mesh.frustumCulled = false;
    mesh.renderOrder = 0;
    mesh.userData.roadSurface = true;
    mesh.name = name;
    return mesh;
  };
  const meshGround = makeMesh(bufGround, 'skyline-road-surface');
  const meshBridge = makeMesh(bufBridge, 'skyline-road-bridge');
  return {
    meshGround, meshBridge, verts: bufGround.nv + bufBridge.nv,
    tris: (bufGround.ni + bufBridge.ni) / 3, trisGround: bufGround.ni / 3, trisBridge: bufBridge.ni / 3,
    segN, elevN, juncN, juncElevN,
  };
}