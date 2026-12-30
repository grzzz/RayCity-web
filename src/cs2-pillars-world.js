/* cs2-pillars-world.js — ?cs2=1 桥梁支撑层：原版桥墩（Game.Objects.Pillar）+ 桥跨上部结构（拱肋 / 主缆吊索 / 斜拉索）。
 *
 * 数据（tools/bake-cs2-pillars.py 烘焙，与 cs2-roads / cs2-terrain 同一 X 翻面 + 相对水面基准）：
 *   data/cs2-pillars.json    几何表 / 分组表 / 统计
 *   data/cs2-pillars.bin.gz  几何（pos f32×3 | nrm snorm8×4 | idx u32）+ 每组实例（x, cy, z, cos, sin, sy；f32×6）
 *
 * 渲染口径：
 *   · 每套原版桥墩 prefab（或它的 base / top / arch / cables 部件）1 个 InstancedBufferGeometry → 全场 1 DC；
 *   · 实例属性只有 6 个 float：世界中心 (x, cy, z)、朝向 (cos, sin)、竖向缩放 sy。
 *     - Vertical Pillar（本地 y∈[-1,1]）与 *BridgePillar 主柱（本地 y∈[-10,10]）：烘焙已算好 顶=墩位置、底=地面−1.5 的 cy / sy，竖向拉伸；
 *     - 横梁 / 墩帽 / 塔座 / 桥塔上段 / 拱肋 / 拉索：sy=1，原变换固定摆放；
 *   · 逐实例球（中心 + 半径 hr/hy·sy）做 6 平面视锥裁剪，动态压缩前缀只上传可见段（同箭头那套），
 *     视锥外的墩不再送进 draw call；镜头不动时整层跳过。
 *   · 材质：CS2 原版墩没有材质/贴图，统一混凝土色 #bcb8ae（sRGB→线性），光照与路网完全同式（日/月/半球/环境随小时走）。
 */
import * as THREE from '../vendor/three.module.js';

const DEG2RAD = Math.PI / 180;
/* #bcb8ae → 线性（sRGB 0.737/0.722/0.682 → linear），与 road-structs-3d.js 的 0xbcb8ae 同一混凝土色 */
const CONCRETE_LIN = [0.5029, 0.4793, 0.4233];

async function gunzipToArrayBuffer(res) {
  const b = await res.arrayBuffer();
  if (typeof DecompressionStream === 'undefined') return b;
  return await new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
}

function sphereInFrustum(x, y, z, r, planes) {
  for (let p = 0; p < 24; p += 4) {
    if (planes[p] * x + planes[p + 1] * y + planes[p + 2] * z + planes[p + 3] < -r) return false;
  }
  return true;
}

/* ============================================================ 数据加载 */

export async function loadCs2PillarsPack(base = './data/') {
  const t0 = performance.now();
  const [metaRes, binRes] = await Promise.all([
    fetch(base + 'cs2-pillars.json'),
    fetch(base + 'cs2-pillars.bin.gz'),
  ]);
  if (!metaRes.ok) throw new Error(`读不到 ${base}cs2-pillars.json（${metaRes.status}）`);
  if (!binRes.ok) throw new Error(`读不到 ${base}cs2-pillars.bin.gz（${binRes.status}）`);
  const meta = await metaRes.json();
  const buf = await gunzipToArrayBuffer(binRes);
  const dv = new DataView(buf);
  let o = 0;
  const nG = dv.getUint32(o, true); o += 4;
  const geoms = new Array(nG);
  for (let i = 0; i < nG; i++) {
    const nv = dv.getUint32(o, true), ni = dv.getUint32(o + 4, true); o += 8;
    const pos = new Float32Array(buf, o, nv * 3); o += nv * 12;
    const n8 = new Int8Array(buf, o, nv * 4); o += nv * 4;
    const idx = new Uint32Array(buf, o, ni); o += ni * 4;
    const nrm = new Float32Array(nv * 3);
    for (let k = 0; k < nv; k++) {
      nrm[k * 3] = n8[k * 4] / 127; nrm[k * 3 + 1] = n8[k * 4 + 1] / 127; nrm[k * 3 + 2] = n8[k * 4 + 2] / 127;
    }
    geoms[i] = { pos, nrm, idx, nv, ni };
  }
  const nGrp = dv.getUint32(o, true); o += 4;
  const groups = [];
  let instTotal = 0, pillarsTotal = 0, spansTotal = 0;
  for (let gi = 0; gi < nGrp; gi++) {
    const cnt = dv.getUint32(o, true); o += 4;
    const inst = new Float32Array(buf, o, cnt * 6); o += cnt * 24;
    const gm = meta.groups[gi];
    const span = gm.part === 'arch' || gm.part === 'cables';
    groups.push({ key: gm.key, prefab: gm.prefab, part: gm.part, kind: gm.kind, geom: gm.geom | 0, count: cnt, tris: gm.tris | 0, hr: gm.hr, hy: gm.hy, span, inst });
    instTotal += cnt;
    if (span) spansTotal += cnt; else if (gm.part === 'body') pillarsTotal += cnt;
  }
  return {
    meta, geoms, groups,
    counts: { pillars: pillarsTotal, spans: spansTotal, insts: instTotal, groups: nGrp, geoms: nG, tris: meta.counts.tris | 0 },
    bytes: buf.byteLength, rawGzBytes: binRes.headers.get('content-length') ? +binRes.headers.get('content-length') : 0,
    loadMs: +(performance.now() - t0).toFixed(1),
  };
}

/* ============================================================ 着色器 */

const PILLAR_VERT = /* glsl */`
precision highp float;
attribute vec3 aNrm;      /* 本地法线（整数化 ±127 → float，已按 X 翻面） */
attribute vec3 iPos;      /* 世界：x, cy（模型原点 y）, z */
attribute vec2 iRot;      /* cos(yaw), sin(yaw) */
attribute float iSY;      /* 竖向缩放（1 = 固定件；墩柱 / 桥塔主柱按净空拉伸） */
varying vec3 vN;
void main() {
  vec3 p = position;
  vec2 h = vec2(p.x * iRot.x + p.z * iRot.y, -p.x * iRot.y + p.z * iRot.x);
  vec3 wp = vec3(iPos.x + h.x, iPos.y + p.y * iSY, iPos.z + h.y);
  vec3 n = vec3(aNrm.x * iRot.x + aNrm.z * iRot.y, aNrm.y / iSY, -aNrm.x * iRot.y + aNrm.z * iRot.x);
  vN = normalize(n);
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}`;

const PILLAR_FRAG = /* glsl */`
precision highp float;
uniform vec3 uAlbedo;
uniform vec3 uSunDir, uSunColor, uHemiSky, uHemiGnd, uAmb;
varying vec3 vN;
void main() {
  vec3 N = normalize(vN);
  if (!gl_FrontFacing) N = -N;
  float ndl = max(dot(N, uSunDir), 0.0);
  vec3 hemi = mix(uHemiGnd, uHemiSky, N.y * 0.5 + 0.5);
  vec3 lit = uAlbedo * (hemi + uAmb + uSunColor * ndl);
  gl_FragColor = vec4(lit, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

/* ============================================================ 世界 */

export function createCs2PillarsWorld(world, pack, opts = {}) {
  const scene = world.scene, light = world.light;
  const group = new THREE.Group();
  group.name = 'cs2-pillars';
  group.matrixAutoUpdate = false;
  scene.add(group);

  const tint = opts.tint || 1.0;
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      uAlbedo: { value: new THREE.Vector3(CONCRETE_LIN[0] * tint, CONCRETE_LIN[1] * tint, CONCRETE_LIN[2] * tint) },
      uSunDir: light.uSunDir, uSunColor: light.uSunColor, uHemiSky: light.uHemiSky, uHemiGnd: light.uHemiGnd, uAmb: light.uAmb,
    },
    vertexShader: PILLAR_VERT, fragmentShader: PILLAR_FRAG,
    side: THREE.DoubleSide,
  });

  const items = [];
  let capTris = 0, totalInst = 0, pillarInst = 0, spanInst = 0;
  for (const grp of pack.groups) {
    const gd = pack.geoms[grp.geom];
    const cap = grp.count;
    if (!cap) continue;
    const baseGeo = new THREE.BufferGeometry();
    baseGeo.setAttribute('position', new THREE.BufferAttribute(gd.pos, 3));
    baseGeo.setAttribute('aNrm', new THREE.BufferAttribute(gd.nrm, 3));
    baseGeo.setIndex(new THREE.BufferAttribute(gd.idx, 1));
    const geo = new THREE.InstancedBufferGeometry();
    geo.index = baseGeo.index;
    geo.setAttribute('position', baseGeo.getAttribute('position'));
    geo.setAttribute('aNrm', baseGeo.getAttribute('aNrm'));
    const arrPos = new Float32Array(cap * 3), arrRot = new Float32Array(cap * 2), arrSY = new Float32Array(cap);
    const attrPos = new THREE.InstancedBufferAttribute(arrPos, 3).setUsage(THREE.DynamicDrawUsage);
    const attrRot = new THREE.InstancedBufferAttribute(arrRot, 2).setUsage(THREE.DynamicDrawUsage);
    const attrSY = new THREE.InstancedBufferAttribute(arrSY, 1).setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('iPos', attrPos); geo.setAttribute('iRot', attrRot); geo.setAttribute('iSY', attrSY);
    geo.instanceCount = 0;
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = `cs2-pillar-${grp.key.replace(/\s+/g, '_')}`;
    mesh.matrixAutoUpdate = false;
    mesh.frustumCulled = false;
    mesh.visible = false;
    group.add(mesh);
    /* 逐实例裁剪球：中心 (x, cy, z)，半径 √(hr² + (hy·sy)²)；hr/hy 由本套几何本地包围盒烘出（旋转不变量上界） */
    const inst = grp.inst;
    const sph = new Float32Array(cap * 4);
    for (let i = 0; i < cap; i++) {
      const s = i * 6, hyS = grp.hy * inst[s + 5];
      sph[i * 4] = inst[s]; sph[i * 4 + 1] = inst[s + 1]; sph[i * 4 + 2] = inst[s + 2];
      sph[i * 4 + 3] = Math.sqrt(grp.hr * grp.hr + hyS * hyS) + 0.01;
    }
    items.push({
      key: grp.key, prefab: grp.prefab, part: grp.part, kind: grp.kind, span: grp.span,
      cap, inst, sph, geo, mesh, triPerInst: gd.ni / 3, arrPos, arrRot, arrSY, attrPos, attrRot, attrSY,
      cur: new Int32Array(cap), prev: new Int32Array(cap), nPrev: 0,
    });
    capTris += cap * (gd.ni / 3);
    totalInst += cap;
    if (grp.span) spanInst += cap; else if (grp.part === 'body') pillarInst += cap;
  }

  const _m4 = new THREE.Matrix4();
  const _frustum = new THREE.Frustum();
  const _planes = new Float32Array(24);
  const _lastView = new Float32Array(32);
  let _hasView = false;
  const cull = { groups: 0, insts: 0, pillars: 0, spans: 0, tris: 0, lifts: 0, ms: 0, uploads: 0, updates: 0 };

  function update(cam) {
    if (!cam) return cull;
    cam.updateMatrixWorld();
    const view = cam.matrixWorldInverse.elements, proj = cam.projectionMatrix.elements;
    let same = _hasView;
    if (same) {
      for (let i = 0; i < 16; i++) if (view[i] !== _lastView[i] || proj[i] !== _lastView[16 + i]) { same = false; break; }
    }
    if (same) return cull;
    _hasView = true;
    for (let i = 0; i < 16; i++) { _lastView[i] = view[i]; _lastView[16 + i] = proj[i]; }
    const t0 = performance.now();
    _m4.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    _frustum.setFromProjectionMatrix(_m4);
    const fr = _frustum.planes;
    for (let i = 0; i < 6; i++) {
      const q = fr[i];
      _planes[i * 4] = q.normal.x; _planes[i * 4 + 1] = q.normal.y; _planes[i * 4 + 2] = q.normal.z; _planes[i * 4 + 3] = q.constant;
    }
    let vG = 0, vI = 0, vT = 0, vP = 0, vS = 0, lifts = 0, uploads = 0;
    if (group.visible) {
      for (let gi = 0; gi < items.length; gi++) {
        const it = items[gi], cap = it.cap, sph = it.sph, inst = it.inst;
        const cur = it.cur, prev = it.prev;
        let nv = 0;
        for (let i = 0; i < cap; i++) {
          const s4 = i * 4;
          if (sphereInFrustum(sph[s4], sph[s4 + 1], sph[s4 + 2], sph[s4 + 3], _planes)) cur[nv++] = i;
        }
        let changed = nv !== it.nPrev;
        if (!changed) for (let k = 0; k < nv; k++) if (cur[k] !== prev[k]) { changed = true; break; }
        if (changed) {
          const aP = it.arrPos, aR = it.arrRot, aY = it.arrSY;
          for (let k = 0; k < nv; k++) {
            const s = cur[k] * 6, k3 = k * 3, k2 = k * 2;
            aP[k3] = inst[s]; aP[k3 + 1] = inst[s + 1]; aP[k3 + 2] = inst[s + 2];
            aR[k2] = inst[s + 3]; aR[k2 + 1] = inst[s + 4];
            aY[k] = inst[s + 5];
          }
          if (nv > 0) {
            it.attrPos.addUpdateRange(0, nv * 3); it.attrPos.needsUpdate = true;
            it.attrRot.addUpdateRange(0, nv * 2); it.attrRot.needsUpdate = true;
            it.attrSY.addUpdateRange(0, nv); it.attrSY.needsUpdate = true;
          }
          it.geo.instanceCount = nv;
          it.mesh.visible = nv > 0;
          it.cur = prev; it.prev = cur; it.nPrev = nv;
          lifts++;
          uploads++;
        }
        if (nv > 0) {
          vG++; vI += nv; vT += nv * it.triPerInst;
          if (it.span) vS += nv; else if (it.part === 'body') vP += nv;
        }
      }
    } else if (cull.groups > 0 || cull.insts > 0) {
      for (const it of items) { it.geo.instanceCount = 0; it.mesh.visible = false; it.nPrev = 0; }
      lifts++;
    }
    cull.groups = vG; cull.insts = vI; cull.tris = vT; cull.pillars = vP; cull.spans = vS;
    cull.lifts = lifts; cull.uploads = uploads; cull.updates++;
    cull.ms = +(performance.now() - t0).toFixed(3);
    return cull;
  }

  function setVisible(v) { group.visible = !!v; _hasView = false; return group.visible; }

  function info() {
    return {
      visible: group.visible, pillars: pillarInst, spans: spanInst, insts: totalInst, groups: items.length, tris: Math.round(capTris),
      loadMs: pack.loadMs, bytes: pack.bytes,
      cull: { ...cull },
    };
  }
  function visibleCount(cam) {
    if (cam) update(cam);
    return { groups: cull.groups, insts: cull.insts, pillars: cull.pillars, spans: cull.spans, tris: Math.round(cull.tris), ms: cull.ms, uploads: cull.uploads };
  }

  return { group, items, update, setVisible, info, visibleCount, material: mat };
}
