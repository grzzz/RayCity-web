/**
 * road-structs-3d.js — RAY 路网 3D 叠加层（混合通道）：真实桥墩、桥跨上部结构、车道标线、路网相关树
 *
 * 数据：data/skyline-structs.json（bake-skyline-structs.mjs）、skyline-marks.bin.gz、skyline-walls.bin.gz（浏览器解压后的 ArrayBuffer）。
 * 画进自己的颜色 + 深度纹理，交给 city-ray present 遍按 RAY 命中距离做遮挡合成（与 hybrid-3d 同一条通道）。
 * 支持把别的场景（如出生点旁 3D 替身楼）并进同一次渲染，共用一张 RT。
 *
 * 性能：桥墩按 3.5 km 方块分块实例化，三.js 视锥剔除整块跳过；桥跨整批实例化；
 * 标线是一张静态 Mesh（1.29M 三角，单 draw call，走 MeshBasicMaterial 不受光照）；
 * 路侧护栏/侧墙/节点侧墙/地铁护栏合并成一张静态顶点色 Mesh（不占 RAY 射线求交预算）。
 */
import * as THREE from '../vendor/three.module.js';
import { buildRoadMesh } from './road-mesh-3d.js';
import { buildTerrainMesh } from './terrain-mesh-3d.js';
import { buildBuildingLayer } from './building-mesh-3d.js';

const SUN_INTENSITY = 4.2;
const HEMI_INTENSITY = 0.42;
const AMB_INTENSITY = 0.03;
const UP = new THREE.Vector3(0, 1, 0);
const PILLAR_VERT = new Set(['Vertical Pillar', 'Vertical Pillar Pedestrian', 'Subway Vertical Pillar', 'Train Vertical Pillar']);
const PILLAR_TILE = 3584;   // 4×4 分块（14.336 km 地图整除）

function b64buf(s) {
  const bin = atob(s);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u.buffer;
}

/* 与 template.html buildModelGeom 同一套量化解码：qpos 反量化、snrm 八面体法线、X 镜像后翻绕向 */
function buildModelGeom(g) {
  return (g.meshes || []).map((m) => {
    const nv = m.nv;
    const qv = new Uint16Array(b64buf(m.qpos));
    const pos = new Float32Array(nv * 3);
    const mn = m.min, ex = m.ext;
    const sx = ex[0] / 65535, sy = ex[1] / 65535, sz = ex[2] / 65535;
    for (let i = 0; i < nv; i++) {
      pos[3 * i] = -(mn[0] + qv[3 * i] * sx);
      pos[3 * i + 1] = mn[1] + qv[3 * i + 1] * sy;
      pos[3 * i + 2] = mn[2] + qv[3 * i + 2] * sz;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    let needNrm = false;
    if (m.nrm) {
      const raw = new Int16Array(b64buf(m.nrm));
      const nrm = new Float32Array(nv * 3);
      for (let i = 0; i < nv; i++) {
        let x = raw[2 * i] / 32767, y = raw[2 * i + 1] / 32767;
        let z = 1 - Math.abs(x) - Math.abs(y);
        if (z < 0) {
          const ox = (1 - Math.abs(y)) * (x < 0 ? -1 : 1), oy = (1 - Math.abs(x)) * (y < 0 ? -1 : 1);
          x = ox; y = oy; z = 0;
        }
        const L = Math.hypot(x, y, z) || 1;
        nrm[3 * i] = -x / L; nrm[3 * i + 1] = y / L; nrm[3 * i + 2] = z / L;
      }
      geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
    } else needNrm = true;
    const ia = m.i32 ? new Uint32Array(b64buf(m.idx)) : new Uint16Array(b64buf(m.idx));
    for (let t = 0; t < ia.length; t += 3) { const sw = ia[t + 1]; ia[t + 1] = ia[t + 2]; ia[t + 2] = sw; }
    geo.setIndex(new THREE.BufferAttribute(ia, 1));
    if (needNrm) geo.computeVertexNormals();
    geo.computeBoundingSphere();
    return geo;
  });
}

function tileOf(x, z, half) {
  const n = Math.ceil(2 * half / PILLAR_TILE);
  const tx = Math.max(0, Math.min(n - 1, Math.floor((x + half) / PILLAR_TILE)));
  const tz = Math.max(0, Math.min(n - 1, Math.floor((z + half) / PILLAR_TILE)));
  return tz * n + tx;
}

export async function createRoadStructsOverlay(renderer, camera, data, marksBuf, wallsBuf, heightAt, opts = {}) {
  const t0 = performance.now();
  const scene = new THREE.Scene();
  const sun = new THREE.DirectionalLight(0xfff2dd, SUN_INTENSITY);
  const hemi = new THREE.HemisphereLight(0xffffff, 0xe8e0d0, HEMI_INTENSITY);
  const amb = new THREE.AmbientLight(0xffffff, AMB_INTENSITY);
  const fill = new THREE.DirectionalLight(0xdce9f7, 0.05);
  scene.add(sun, sun.target, hemi, amb, fill, fill.target);

  /* 共享光照 uniform（给自定义 shader 的地形 / 建筑用，setHour 里与 RAY 同公式更新） */
  const light = {
    uSunDir: { value: new THREE.Vector3(0, 1, 0) },
    uSunColor: { value: new THREE.Color() },
    uHemiSky: { value: new THREE.Color() },
    uHemiGnd: { value: new THREE.Color() },
    uAmb: { value: new THREE.Color() },
    uCamPos: { value: new THREE.Vector3() },
    uSkyHorizon: { value: new THREE.Color(0xcddcea) },
    uSkyZenith: { value: new THREE.Color(0x4d82c4) },
  };
  /* 天空昼夜色（与 city-ray 同源：夜 0x1c2940 / 0x050912，昼 0xcddcea / 0x4d82c4） */
  const SKY_HOZ_DAY = new THREE.Color(0xcddcea), SKY_HOZ_NIGHT = new THREE.Color(0x1c2940);
  const SKY_ZEN_DAY = new THREE.Color(0x4d82c4), SKY_ZEN_NIGHT = new THREE.Color(0x050912);
  /* 四组分：gTerrain（3D 地形网格）/ gRoad（路网：地面路面 + 地面标线 + 地面侧墙）/ gBridge（桥梁：高架桥面与高架路口 + 桥墩 + 桥跨 + 桥面标线 + 桥侧墙）/ gBld（沿街建筑） */
  const gTerrain = new THREE.Group(); gTerrain.name = 'sky-city-terrain';
  const gRoad = new THREE.Group(); gRoad.name = 'sky-city-road';
  const gBridge = new THREE.Group(); gBridge.name = 'sky-city-bridge';
  const gBld = new THREE.Group(); gBld.name = 'sky-city-bld';
  scene.add(gTerrain, gRoad, gBridge, gBld);
  /* 标线 / 侧墙按三角面离地高度拆成 路网(地面) / 桥梁(高架) 两组：离地超过 BRIDGE_DY（≈ 路网 bake 的 ELEV_DROP 2.4 m，取 2.0）算桥上 */
  const BRIDGE_DY = 2.0;
  const hasHeightAt = typeof heightAt === 'function';

  const half = +(data.mapHalf || 7168);
  const MD = data.models || { geoms: [], prefabs: {} };
  const geos = MD.geoms.map(buildModelGeom);
  const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), p = new THREE.Vector3(), s = new THREE.Vector3(1, 1, 1);
  const info = {
    pillars: 0, spans: 0, trees: 0, marksTris: 0, marksBridgeTris: 0, wallsTris: 0, wallsBridgeTris: 0, wallsVerts: 0, tris: 0, pillarChunks: 0, meshes: 0, buildMs: 0,
    terrainTris: 0, terrainTiles: 0, roadTris: 0, roadTrisGround: 0, roadTrisBridge: 0, roadSegs: 0, roadElev: 0, roadJuncs: 0, roadJuncElev: 0, roadVerts: 0,
    bridgeStructTris: 0,
    bldCount: 0, bldChunks: 0, bldMaxH: 0,
  };

  const structOnly = !!opts.structuresOnly;   // 纯 RAY 默认：只建桥墩/桥跨/护栏侧墙/标线，不造地形/路面/建筑大网格
  /* ---------- 3D 地形网格（真实高度场） ---------- */
  if (!structOnly && opts.terrainH && opts.terrainMeta) {
    const tm = buildTerrainMesh(opts.terrainH, opts.terrainMeta, light);
    if (tm.tris > 0) gTerrain.add(tm.group);
    tm.group.traverse((o) => { if (o.isMesh && o.material) { o.material.uniforms.uCamPos = light.uCamPos; } });
    /* 地形 shader 只用 5 个共享 uniform；uCamPos 不参与，挂上无副作用 */
    info.terrainTris = tm.tris; info.terrainTiles = tm.tiles;
    info.tris += tm.tris;
  }

  /* ---------- 3D 路面网格（合并段表 + 路口凹多边形） ---------- */
  if (!structOnly && opts.roadRaw) {
    const rm = buildRoadMesh(opts.roadRaw);
    if (rm.meshGround) { gRoad.add(rm.meshGround); info.meshes++; }
    if (rm.meshBridge) { gBridge.add(rm.meshBridge); info.meshes++; }
    info.roadTris = rm.tris; info.roadTrisGround = rm.trisGround; info.roadTrisBridge = rm.trisBridge;
    info.roadSegs = rm.segN; info.roadElev = rm.elevN; info.roadJuncs = rm.juncN; info.roadJuncElev = rm.juncElevN; info.roadVerts = rm.verts;
    info.tris += rm.tris;
  }

  /* ---------- 沿街建筑（分块 InstancedMesh + 程序窗格 shader） ---------- */
  if (!structOnly && opts.bldBuf && opts.bldBuf.byteLength > 4) {
    const bm = buildBuildingLayer(opts.bldBuf, light);
    gBld.add(bm.group);
    bm.mat.uniforms.uCamPos = light.uCamPos;
    info.bldCount = bm.count; info.bldChunks = bm.tiles; info.bldMaxH = +bm.maxH.toFixed(1);
    info.bldTris = bm.tris;
    info.tris += info.bldTris;
  }

  /* ---------- 桥墩：真实模型实例化（竖向墩柱按地面拉长、桥塔塔柱拉到地面；按 3.5 km 方块分块便于视锥剔除） ---------- */
  const PL = data.pillars;
  if (PL && PL.list && PL.list.length && geos.length) {
    const groups = new Map();
    for (let i = 0; i < PL.list.length; i++) {
      const rec = PL.list[i], pf = PL.pfs[rec[0]], pm = MD.prefabs[pf];
      if (!pm) continue;
      const bridge = !!(pm.parts && (pm.parts.top != null || pm.parts.base != null));
      const vert = PILLAR_VERT.has(pf);
      const key = pm.g + (bridge ? ':b' : vert ? ':v' : ':n');
      let grp = groups.get(key);
      if (!grp) { grp = { g: pm.g, vert, bridge, parts: bridge ? pm.parts : null, tiles: new Map() }; groups.set(key, grp); }
      const tk = tileOf(rec[1], rec[3], half);
      let arr = grp.tiles.get(tk);
      if (!arr) { arr = []; grp.tiles.set(tk, arr); }
      arr.push(rec);
    }
    const addInst = (gi, list, color, place) => {
      const gm = geos[gi];
      if (!gm || !gm.length) return;
      for (let mi = 0; mi < gm.length; mi++) {
        const im = new THREE.InstancedMesh(gm[mi], new THREE.MeshLambertMaterial({ color, side: THREE.DoubleSide }), list.length);
        for (let i = 0; i < list.length; i++) { place(list[i]); im.setMatrixAt(i, m4); }
        im.instanceMatrix.needsUpdate = true;
        im.computeBoundingSphere();
        im.frustumCulled = true;
        gBridge.add(im);
        info.meshes++;
        const itris = (gm[mi].index ? gm[mi].index.count / 3 : 0) * list.length;
        info.tris += itris;
        info.bridgeStructTris += itris;
      }
    };
    for (const grp of groups.values()) {
      for (const list of grp.tiles.values()) {
        info.pillarChunks++;
        info.pillars += list.length;
        addInst(grp.g, list, 0xbcb8ae, (rec) => {
          const x = rec[1], y = rec[2], z = rec[3], yaw = rec[4];
          q.setFromAxisAngle(UP, yaw);
          let cy = y, sy = 1;
          if (grp.vert) {
            const topY = y + 1.0, g0 = heightAt(x, z), botY = g0 - 1.5;
            const Hh = Math.max(0.6, topY - botY);
            sy = Hh * 0.5; cy = topY - Hh * 0.5;
          } else if (grp.bridge) {
            const botY = heightAt(x, z) - 1.5, Hh = Math.max(1.0, y - botY);
            sy = Hh / 20.0; cy = y - Hh * 0.5;
          }
          m4.compose(p.set(x, cy, z), q, s.set(1, sy, 1));
        });
        if (grp.bridge && grp.parts) {
          for (const pk of ['base', 'top']) {
            const gi = grp.parts[pk]; if (gi == null) continue;
            addInst(gi, list, 0xbcb8ae, (rec) => {
              q.setFromAxisAngle(UP, rec[4]);
              m4.compose(p.set(rec[1], rec[2], rec[3]), q, s.set(1, 1, 1));
            });
          }
        }
      }
    }
  }

  /* ---------- 桥跨上部结构：拱肋 / 斜拉索 / 悬索主缆 ---------- */
  const BS = data.bridgeSpans;
  if (BS && BS.list && BS.list.length && geos.length) {
    const groups = new Map();
    for (const rec of BS.list) {
      const pf = BS.pfs[rec[0]], pm = MD.prefabs[pf];
      if (!pm || !pm.parts) continue;
      const gi = pm.parts.arch != null ? pm.parts.arch : pm.parts.cables;
      if (gi == null) continue;
      let grp = groups.get(gi);
      if (!grp) { grp = { arch: pm.parts.arch != null, list: [] }; groups.set(gi, grp); }
      grp.list.push(rec);
    }
    for (const [gi, grp] of groups) {
      const gm = geos[gi];
      if (!gm || !gm.length) continue;
      const color = grp.arch ? 0xb9b7b0 : 0x6b6f76;
      for (let mi = 0; mi < gm.length; mi++) {
        const im = new THREE.InstancedMesh(gm[mi], new THREE.MeshLambertMaterial({ color, side: THREE.DoubleSide }), grp.list.length);
        for (let i = 0; i < grp.list.length; i++) {
          const rec = grp.list[i];
          q.setFromAxisAngle(UP, rec[4]);
          m4.compose(p.set(rec[1], rec[2], rec[3]), q, s.set(1, 1, 1));
          im.setMatrixAt(i, m4);
        }
        im.instanceMatrix.needsUpdate = true;
        im.computeBoundingSphere();
        im.frustumCulled = true;
        gBridge.add(im);
        info.meshes++;
        const itris = (gm[mi].index ? gm[mi].index.count / 3 : 0) * grp.list.length;
        info.tris += itris;
        info.bridgeStructTris += itris;
      }
      info.spans += grp.list.length;
    }
  }

  /* 路网相关树（data.roadTrees）已按要求整体移除，不再生成替身卡 */

  /* ---------- 车道标线 / 斑马线 / 停止线 / 箭头：按 1792 m 空间分块（每块独立包围球，视锥剔除）
   原来整座城 129 万面挤在一张 mesh 里且 frustumCulled=false，镜头在街面时也整张提交；分块后只画视野里的块。 ---------- */
  const TILE_M = 1792;   // 8×8 分块（14.336 km 地图整除）
  const tileN = Math.max(1, Math.ceil(2 * half / TILE_M));
  const tileKey = (x, z) => {
    const tx = Math.max(0, Math.min(tileN - 1, Math.floor((x + half) / TILE_M)));
    const tz = Math.max(0, Math.min(tileN - 1, Math.floor((z + half) / TILE_M)));
    return tz * tileN + tx;
  };
  if (marksBuf && marksBuf.byteLength > 8) {
    const dv = new DataView(marksBuf);
    const nv = dv.getUint32(0, true), ni = dv.getUint32(4, true);
    const pos = new Float32Array(marksBuf, 8, nv * 3);
    const idx = new Uint32Array(marksBuf, 8 + nv * 12, ni);
    const mat = new THREE.MeshBasicMaterial({
      color: 0xdeded6, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4,
    });
    /* 顶点属性整座城共用一份 VBO（不复制顶点），每个 1792 m 块只持有自己的索引缓冲 + 保守包围球；
       三角按离地高度拆两组：地面标线 → gRoad（路网），离地 > BRIDGE_DY 的桥面标线 → gBridge（桥梁） */
    const posAttr = new THREE.BufferAttribute(pos, 3);
    const NT = tileN * tileN;
    const mkPack = () => ({ idx: new Array(NT), bb: new Array(NT) });
    const packs = [mkPack(), mkPack()];
    let marksBridgeTris = 0;
    for (let t = 0; t + 2 < ni; t += 3) {
      const a = idx[t], b = idx[t + 1], c = idx[t + 2];
      const cx = (pos[a * 3] + pos[b * 3] + pos[c * 3]) * 0.3333;
      const cz = (pos[a * 3 + 2] + pos[b * 3 + 2] + pos[c * 3 + 2]) * 0.3333;
      const cy = (pos[a * 3 + 1] + pos[b * 3 + 1] + pos[c * 3 + 1]) * 0.3333;
      const isBridge = hasHeightAt && (cy - heightAt(cx, cz) > BRIDGE_DY);
      if (isBridge) marksBridgeTris++;
      const pack = packs[isBridge ? 1 : 0];
      const tk = tileKey(cx, cz);
      let arr = pack.idx[tk]; if (!arr) { arr = pack.idx[tk] = []; pack.bb[tk] = [1e9, 1e9, 1e9, -1e9, -1e9, -1e9]; }
      arr.push(a, b, c);
      const bb = pack.bb[tk];
      for (let k = 0; k < 3; k++) {
        const vi = k === 0 ? a : (k === 1 ? b : c);
        const x = pos[vi * 3], y = pos[vi * 3 + 1], z = pos[vi * 3 + 2];
        if (x < bb[0]) bb[0] = x; if (y < bb[1]) bb[1] = y; if (z < bb[2]) bb[2] = z;
        if (x > bb[3]) bb[3] = x; if (y > bb[4]) bb[4] = y; if (z > bb[5]) bb[5] = z;
      }
    }
    for (let gi = 0; gi < 2; gi++) {
      const pack = packs[gi], grp = gi === 0 ? gRoad : gBridge;
      for (let tk = 0; tk < NT; tk++) {
        const arr = pack.idx[tk]; if (!arr || !arr.length) continue;
        const bb = pack.bb[tk];
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', posAttr);
        geo.setIndex(new THREE.BufferAttribute(new Uint32Array(arr), 1));
        const ctr = new THREE.Vector3((bb[0] + bb[3]) * 0.5, (bb[1] + bb[4]) * 0.5, (bb[2] + bb[5]) * 0.5);
        const rad = 0.5 * Math.hypot(bb[3] - bb[0], bb[4] - bb[1], bb[5] - bb[2]) + 1.0;
        geo.boundingSphere = new THREE.Sphere(ctr, rad);
        const mesh = new THREE.Mesh(geo, mat);
        mesh.frustumCulled = true;
        mesh.renderOrder = 1;
        grp.add(mesh);
        info.meshes++;
      }
    }
    info.marksTris = ni / 3;
    info.marksBridgeTris = marksBridgeTris;
    info.tris += info.marksTris;
  }

  /* ---------- 路侧护栏/侧墙 + 地铁护栏 + 节点侧墙：按 1792 m 空间分块（顶点色 Lambert，双面；整网法线只算一次，各块共用顶点 VBO） ---------- */
  if (wallsBuf && wallsBuf.byteLength > 8) {
    const dv = new DataView(wallsBuf);
    const nv = dv.getUint32(0, true), ni = dv.getUint32(4, true);
    const pos = new Float32Array(wallsBuf, 8, nv * 3);
    const col = new Float32Array(wallsBuf, 8 + nv * 12, nv * 3);
    const idx = new Uint32Array(wallsBuf, 8 + nv * 24, ni);
    const fullGeo = new THREE.BufferGeometry();
    fullGeo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    fullGeo.setIndex(new THREE.BufferAttribute(idx, 1));
    fullGeo.computeVertexNormals();
    const nrm = fullGeo.attributes.normal.array;
    fullGeo.dispose();
    const posAttr = new THREE.BufferAttribute(pos, 3);
    const nrmAttr = new THREE.BufferAttribute(nrm, 3);
    const colAttr = new THREE.BufferAttribute(col, 3);
    const mat = new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide });
    const NT = tileN * tileN;
    /* 同上按三角面最高点离地高度拆两组：地面侧墙/护栏 → gRoad，桥上的护栏/侧墙 → gBridge */
    const mkPack = () => ({ idx: new Array(NT), bb: new Array(NT) });
    const packs = [mkPack(), mkPack()];
    let wallsBridgeTris = 0;
    for (let t = 0; t + 2 < ni; t += 3) {
      const a = idx[t], b = idx[t + 1], c = idx[t + 2];
      const cx = (pos[a * 3] + pos[b * 3] + pos[c * 3]) * 0.3333;
      const cz = (pos[a * 3 + 2] + pos[b * 3 + 2] + pos[c * 3 + 2]) * 0.3333;
      const yMax = Math.max(pos[a * 3 + 1], pos[b * 3 + 1], pos[c * 3 + 1]);
      const yMin = Math.min(pos[a * 3 + 1], pos[b * 3 + 1], pos[c * 3 + 1]);
      const isBridge = hasHeightAt && ((yMax + yMin) * 0.5 - heightAt(cx, cz) > BRIDGE_DY);
      if (isBridge) wallsBridgeTris++;
      const pack = packs[isBridge ? 1 : 0];
      const tk = tileKey(cx, cz);
      let arr = pack.idx[tk]; if (!arr) { arr = pack.idx[tk] = []; pack.bb[tk] = [1e9, 1e9, 1e9, -1e9, -1e9, -1e9]; }
      arr.push(a, b, c);
      const bb = pack.bb[tk];
      for (let k = 0; k < 3; k++) {
        const vi = k === 0 ? a : (k === 1 ? b : c);
        const x = pos[vi * 3], y = pos[vi * 3 + 1], z = pos[vi * 3 + 2];
        if (x < bb[0]) bb[0] = x; if (y < bb[1]) bb[1] = y; if (z < bb[2]) bb[2] = z;
        if (x > bb[3]) bb[3] = x; if (y > bb[4]) bb[4] = y; if (z > bb[5]) bb[5] = z;
      }
    }
    for (let gi = 0; gi < 2; gi++) {
      const pack = packs[gi], grp = gi === 0 ? gRoad : gBridge;
      for (let tk = 0; tk < NT; tk++) {
        const arr = pack.idx[tk]; if (!arr || !arr.length) continue;
        const bb = pack.bb[tk];
        const geo = new THREE.BufferGeometry();
        geo.setAttribute('position', posAttr);
        geo.setAttribute('normal', nrmAttr);
        geo.setAttribute('color', colAttr);
        geo.setIndex(new THREE.BufferAttribute(new Uint32Array(arr), 1));
        const ctr = new THREE.Vector3((bb[0] + bb[3]) * 0.5, (bb[1] + bb[4]) * 0.5, (bb[2] + bb[5]) * 0.5);
        const rad = 0.5 * Math.hypot(bb[3] - bb[0], bb[4] - bb[1], bb[5] - bb[2]) + 1.0;
        geo.boundingSphere = new THREE.Sphere(ctr, rad);
        const mesh = new THREE.Mesh(geo, mat);
        mesh.frustumCulled = true;
        mesh.renderOrder = 0;
        grp.add(mesh);
        info.meshes++;
      }
    }
    info.wallsTris = ni / 3;
    info.wallsBridgeTris = wallsBridgeTris;
    info.wallsVerts = nv;
    info.tris += info.wallsTris;
  }

  /* ---------- 渲染目标 + 合成（同 hybrid-3d） ---------- */
  let rt = null, rw = 0, rh = 0;
  function disposeRT() {
    if (!rt) return;
    if (rt.depthTexture) rt.depthTexture.dispose();
    rt.dispose();
    rt = null; rw = 0; rh = 0;
  }
  function ensureRT(w, h) {
    if (rt && rw === w && rh === h) return;
    disposeRT();
    rt = new THREE.WebGLRenderTarget(w, h, {
      minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
      format: THREE.RGBAFormat, type: THREE.HalfFloatType,
      depthBuffer: true, stencilBuffer: false, generateMipmaps: false,
    });
    rt.texture.generateMipmaps = false;
    rt.texture.colorSpace = THREE.NoColorSpace;
    const dt = new THREE.DepthTexture(w, h);
    dt.minFilter = THREE.NearestFilter; dt.magFilter = THREE.NearestFilter; dt.generateMipmaps = false;
    rt.depthTexture = dt;
    rw = w; rh = h;
  }

  const _sun = new THREE.Vector3(), _moon = new THREE.Vector3();
  function setHour(hour) {
    const a = ((hour - 6) / 12) * Math.PI;
    _sun.set(Math.cos(a) * 0.95, Math.sin(a), 0.35).normalize();
    _moon.set(-_sun.x, -_sun.y, -_sun.z);
    const t = Math.min(1, Math.max(0, (_sun.y + 0.03) / 0.30));
    const day = t * t * (3 - 2 * t);
    const useMoon = _sun.y < 0.0;
    const mt = Math.min(1, Math.max(0, (_moon.y - 0.02) / 0.28));
    const moonUp = mt * mt * (3 - 2 * mt);
    const dir = useMoon ? _moon : _sun;
    sun.color.setHex(useMoon ? 0xa9c1f2 : 0xfff2dd);
    sun.intensity = useMoon ? SUN_INTENSITY * 0.17 * moonUp : SUN_INTENSITY * day;
    sun.position.copy(dir).multiplyScalar(600);
    fill.position.copy(dir).multiplyScalar(-400);
    fill.intensity = 0.05 * (0.25 + 0.75 * day);
    hemi.intensity = HEMI_INTENSITY * (0.26 + 0.74 * day);
    amb.intensity = AMB_INTENSITY * (0.55 + 0.45 * day);

    /* 自定义 shader 均匀光照：与 RAY 太阳/半球/环境同公式、同强度 */
    const invPi = 1 / Math.PI;
    light.uSunDir.value.copy(dir);
    if (useMoon) light.uSunColor.value.setHex(0xa9c1f2).multiplyScalar(SUN_INTENSITY * invPi * 0.17 * moonUp);
    else light.uSunColor.value.setHex(0xfff2dd).multiplyScalar(SUN_INTENSITY * invPi * day);
    light.uHemiSky.value.setHex(0xffffff).multiplyScalar(HEMI_INTENSITY * invPi * (0.26 + 0.74 * day));
    light.uHemiGnd.value.setHex(0xe8e0d0).multiplyScalar(HEMI_INTENSITY * invPi * (0.22 + 0.78 * day));
    light.uAmb.value.setHex(0xffffff).multiplyScalar(AMB_INTENSITY * invPi * (0.55 + 0.45 * day));
    light.uSkyHorizon.value.copy(SKY_HOZ_NIGHT).lerp(SKY_HOZ_DAY, day);
    light.uSkyZenith.value.copy(SKY_ZEN_NIGHT).lerp(SKY_ZEN_DAY, day);
  }

  /* 图层可见性：ground=3D 地形网格，road=路网（地面路面+地面标线+地面侧墙），bridge=桥梁（高架桥面/高架路口+桥墩+桥跨+桥面标线+桥侧墙），bld=沿街建筑 */
  function setLayer(name, on) {
    if (name === 'ground') gTerrain.visible = !!on;
    else if (name === 'road') gRoad.visible = !!on;
    else if (name === 'bridge') gBridge.visible = !!on;
    else if (name === 'bld') gBld.visible = !!on;
  }

  let extraScenes = [];
  function setExtraScenes(list) { extraScenes = Array.isArray(list) ? list.filter(Boolean) : []; }

  const lastDraw = { calls: 0, tris: 0 };
  function render(rd, cam, w, h) {
    ensureRT(w, h);
    light.uCamPos.value.copy(cam.position);
    const prevRT = rd.getRenderTarget();
    const ac = rd.autoClear;
    const c0 = rd.info.render.calls, t0 = rd.info.render.triangles;
    rd.setRenderTarget(rt);
    rd.autoClear = true;
    rd.clear();
    rd.autoClear = false;
    rd.render(scene, cam);
    for (let i = 0; i < extraScenes.length; i++) rd.render(extraScenes[i], cam);
    lastDraw.calls = rd.info.render.calls - c0;
    lastDraw.tris = rd.info.render.triangles - t0;
    rd.setRenderTarget(prevRT);
    rd.autoClear = ac;
    return { color: rt.texture, depth: rt.depthTexture };
  }

  info.buildMs = +(performance.now() - t0).toFixed(1);
  info.bytes = (data._bytes || 0) + (marksBuf ? marksBuf.byteLength : 0) + (wallsBuf ? wallsBuf.byteLength : 0) + (opts.extraBytes || 0);
  return {
    enabled: true,
    scene,
    light,
    render, setHour, setExtraScenes, setLayer, dispose: disposeRT,
    lastDraw, info: () => ({ ...info }),
  };
}