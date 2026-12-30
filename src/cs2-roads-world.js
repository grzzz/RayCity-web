/* cs2-roads-world.js — ?cs2=1 路网层：按 CS2 原版积木组合的直段网格 + 存档地面/高架边实例化。
 *
 * 数据（均来自本仓库烘焙）：
 *   data/cs2-roadpieces.json / .bin.gz   136 个组合变体按原版组合算法拼出的直段（z∈[-32,32]，9 圈环顶点）
 *                                          新增 heightRange / lodBias / renderSize / minLod：按 CS2 NetCompositionHelpers.CalculateMinLod 烘出
 *   data/cs2-roads.json / .bin.gz        存档地面边（u32 prefabIndex + 4 控制点 a/b/c/d，y 相对水面）
 *   data/cs2-roads-elev.json / .bin.gz   高架 / 桥 / 匝道边
 *   data/cs2-surface-chunks.json         路口补面 / 标线按 512 m XZ 网格重排后的三角索引段与 AABB（tools/chunk-cs2-surfaces.py）
 *   data/cs2-tex/road_*_color.jpg        原版路面条带 / 沥青 / 停车带 / 草皮贴图
 *
 * 优化口径（对齐 CS2 Game.dll 反汇编，2026-12-30）：
 *   1) BatchLodJob.SingleLod：
 *      RenderingUtils.CalculateLodParameters(GetLevelOfDetail(frameLod, zoom), fov)
 *      → CalculateMinDistance(CullingInfo.m_Bounds, camPos, camDir, lodParams)
 *      → CalculateLod(d², lodParams) 得 0..255 LOD 分；与 NetCompositionData.m_MinLod 比较（lod >= minLod 可见）；
 *      lodCrossFade 开启时按 RenderingSystem.PrepareRendering 的 lodTimerDelta（1020/秒 → 255 步约 0.25 s）
 *      逐实例累加/递减 lodFade，着色器屏幕抖动淡入淡出；关闭时等价于即时 0/255。
 *   2) PreCullingSystem + BatchCullingJob：
 *      按 512 m XZ 空间格（四叉树叶子等价）做 AABB × 6 视锥平面的 0/1/2 三态测试（外→整格跳过，全内→免逐边测试，
 *      相交→逐边 p-vertex 测试）；绘制组再做一次组级三态测试（BatchCullingJob.Execute 的 CalculateIntersectResult）。
 *   3) 附属面（路口补面 / 标线）：CS2 每个 batch 有自己的 m_Bounds；原先把全图合并成单网常驻不裁剪。
 *      现在三角索引按 512 m 格连续存放，每帧只把视锥内块压缩到动态索引缓冲前缀并设 drawRange，
 *      保持「路口 1 DC / 标线 1 DC」，视锥外三角面不再送进 draw call。
 *   4) 箭头：逐实例（球）视锥裁剪，动态压缩 InstancedMesh 的矩阵与 count。
 */
import * as THREE from '../vendor/three.module.js';

const HALF_LEN = 32;        /* 直段半长（z ∈ [-32, 32]） */
const SEG_LEN = 64;         /* 直段总长（拼接步长） */
const CELL_SIZE = 512;      /* 空间预剔除 / 附属面分块边长（m） */
const DEG2RAD = Math.PI / 180;

/* ============================================================ CS2 原版 LOD 数学（RenderingUtils / BatchDataSystem IL 逐条翻译） */
const _f32 = new Float32Array(1);
const _u32 = new Uint32Array(_f32.buffer);

/* BatchDataSystem.GetLevelOfDetail(frameLod, controller)：
 * controller != null → frameLod * (1 - 1 / (2 + 0.01 * zoom))；网页版把 zoom 暴露为显式参数（默认 0 → 因子 0.5）。 */
function cs2GetLevelOfDetail(frameLod, zoom) {
  return frameLod * (1 - 1 / (2 + 0.01 * zoom));
}

/* RenderingUtils.CalculateLodParameters(float factor, camera) → float4(x, y, 1+invTan, invTan) */
function cs2LodParameters(level, fovRad, out) {
  const invTan = 1 / Math.tan(fovRad * 0.5);
  const x = level * 540 * invTan;
  out[0] = x;
  out[1] = 1 / (x * x);
  out[2] = 1 + invTan;
  out[3] = invTan;
  return out;
}

/* RenderingUtils.CalculateMinDistance(Bounds3 bounds, camPos, camDir, lodParams) */
function cs2MinDistance(box, o, cx, cy, cz, dx, dy, dz, p) {
  const v0x = box[o] - cx, v0y = box[o + 1] - cy, v0z = box[o + 2] - cz;
  const v1x = box[o + 3] - cx, v1y = box[o + 4] - cy, v1z = box[o + 5] - cz;
  const mx = Math.max(0, Math.max(v0x, -v1x));
  const my = Math.max(0, Math.max(v0y, -v1y));
  const mz = Math.max(0, Math.max(v0z, -v1z));
  const len = Math.sqrt(mx * mx + my * my + mz * mz);
  const s = Math.max(v0x * dx, v1x * dx) + Math.max(v0y * dy, v1y * dy) + Math.max(v0z * dz, v1z * dz);
  const sd = Math.min(Math.max(s, 0), len);
  return len * p[2] - p[3] * sd;
}

/* RenderingUtils.CalculateLod(float distSq, float4 lodParams)：
 * v = distSq * p.y; t = v³; return (255 - ((asint(t) >> 23) & 255)) & 255;（asint 取 float32 位模式） */
function cs2Lod(distSq, p) {
  const v = Math.fround(Math.fround(distSq) * p[1]);
  const t = Math.fround(Math.fround(v * v) * v);
  _f32[0] = t;
  return (255 - ((_u32[0] >> 23) & 255)) & 255;
}

/* 6 平面 AABB 三态测试（FrustumPlanes.CalculateIntersectResult 口径）：0=外，1=完全在内，2=相交 */
function boxState(box, o, planes) {
  let inside = true;
  for (let p = 0; p < 24; p += 4) {
    const nx = planes[p], ny = planes[p + 1], nz = planes[p + 2], c = planes[p + 3];
    const px = nx >= 0 ? box[o + 3] : box[o];
    const py = ny >= 0 ? box[o + 4] : box[o + 1];
    const pz = nz >= 0 ? box[o + 5] : box[o + 2];
    if (nx * px + ny * py + nz * pz + c < 0) return 0;
    const qx = nx >= 0 ? box[o] : box[o + 3];
    const qy = ny >= 0 ? box[o + 1] : box[o + 4];
    const qz = nz >= 0 ? box[o + 2] : box[o + 5];
    if (nx * qx + ny * qy + nz * qz + c < 0) inside = false;
  }
  return inside ? 1 : 2;
}

/* 逐实例 AABB × 视锥（FrustumPlanes.Intersect：p-vertex） */
function boxInFrustum(box, o, planes) {
  for (let p = 0; p < 24; p += 4) {
    const nx = planes[p], ny = planes[p + 1], nz = planes[p + 2];
    const px = nx >= 0 ? box[o + 3] : box[o];
    const py = ny >= 0 ? box[o + 4] : box[o + 1];
    const pz = nz >= 0 ? box[o + 5] : box[o + 2];
    if (nx * px + ny * py + nz * pz + planes[p + 3] < 0) return false;
  }
  return true;
}

function sphereInFrustum(x, y, z, r, planes) {
  for (let p = 0; p < 24; p += 4) {
    if (planes[p] * x + planes[p + 1] * y + planes[p + 2] * z + planes[p + 3] < -r) return false;
  }
  return true;
}

/* 兜底：若 roadpieces 旧数据缺少 minLod，则按 CS2 同一公式用 width/bbox 高度用现算（正常走烘焙字段） */
function fallbackMinLod(prefab) {
  if (prefab.minLod !== undefined) return prefab.minLod | 0;
  const w = prefab.width || 8;
  const ext = Math.max(0.01, (prefab.bbox ? prefab.bbox[4] - prefab.bbox[1] : 0));
  const rs = (w + ext + Math.max(8 * w, 4 * ext)) / 3;
  const s = Math.fround(rs);
  let t = Math.fround(s * s);
  t = Math.fround(Math.fround(t * t) * t);
  _f32[0] = t;
  return (255 - ((_u32[0] >> 23) & 255)) & 255;
}

function buf2ok(buf, jm) {
  const nv = jm.verts | 0, ni = (jm.tris | 0) * 3;
  return buf.byteLength >= nv * 36 + ni * 4;
}

async function gunzipToArrayBuffer(res) {
  const b = await res.arrayBuffer();
  if (typeof DecompressionStream === 'undefined') return b;
  return await new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
}

/* 分块描述（sidecar json）→ 扁平数组 */
function packChunks(metaCh, fallbackBox, totalIdx) {
  const box = [], range = [];
  let tris = 0;
  if (metaCh && Array.isArray(metaCh.chunks) && metaCh.chunks.length) {
    for (const c of metaCh.chunks) {
      const i0 = c[6] | 0, ic = c[7] | 0;
      if (i0 < 0 || ic <= 0 || i0 + ic > totalIdx) continue;
      box.push(c[0], c[1], c[2], c[3], c[4], c[5]);
      range.push(i0, ic);
      tris += ic / 3;
    }
  }
  if (!range.length) {
    box.push(fallbackBox[0], fallbackBox[1], fallbackBox[2], fallbackBox[3], fallbackBox[4], fallbackBox[5]);
    range.push(0, totalIdx);
    tris = totalIdx / 3;
  }
  return {
    count: range.length >> 1,
    box: new Float32Array(box), range: new Uint32Array(range),
    trisTotal: tris, bytes: box.length * 4 + range.length * 4,
  };
}

export async function loadCs2RoadsPack(base = './data/', opts = {}) {
  const t0 = performance.now();
  const [rpRes, rdRes, pieceGz, roadGz, maskMetaRes, maskGz, juncMetaRes, juncGz, arrMetaRes, arrGz, arrPngRes, linesGz, elevMetaRes, elevGz, chunksRes] = await Promise.all([
    fetch(base + 'cs2-roadpieces.json'), fetch(base + 'cs2-roads.json'),
    fetch(base + 'cs2-roadpieces.bin.gz'), fetch(base + 'cs2-roads.bin.gz'),
    fetch(base + 'cs2-roadmask.json').catch(() => null), fetch(base + 'cs2-roadmask.bin.gz').catch(() => null),
    fetch(base + 'cs2-junctions.json').catch(() => null), fetch(base + 'cs2-junctions.bin.gz').catch(() => null),
    fetch(base + 'cs2-arrows.json').catch(() => null), fetch(base + 'cs2-arrows.bin.gz').catch(() => null),
    fetch(base + 'cs2-arrows.png').catch(() => null), fetch(base + 'cs2-lines.bin.gz').catch(() => null),
    fetch(base + 'cs2-roads-elev.json').catch(() => null), fetch(base + 'cs2-roads-elev.bin.gz').catch(() => null),
    fetch(base + 'cs2-surface-chunks.json').catch(() => null),
  ]);
  if (!rpRes.ok) throw new Error(`读不到 ${base}cs2-roadpieces.json（${rpRes.status}）`);
  if (!rdRes.ok) throw new Error(`读不到 ${base}cs2-roads.json（${rdRes.status}）`);
  if (!pieceGz.ok) throw new Error(`读不到 ${base}cs2-roadpieces.bin.gz（${pieceGz.status}）`);
  if (!roadGz.ok) throw new Error(`读不到 ${base}cs2-roads.bin.gz（${roadGz.status}）`);
  const rp = await rpRes.json(), rd = await rdRes.json();
  const [pieceBuf, roadBuf, juncBuf, elevBuf] = await Promise.all([gunzipToArrayBuffer(pieceGz), gunzipToArrayBuffer(roadGz),
    (juncGz && juncGz.ok) ? gunzipToArrayBuffer(juncGz) : Promise.resolve(null),
    (elevMetaRes && elevMetaRes.ok && elevGz && elevGz.ok) ? gunzipToArrayBuffer(elevGz) : Promise.resolve(null)]);

  let surfaceChunks = null;
  if (chunksRes && chunksRes.ok) { try { const j = await chunksRes.json(); if (j && j.junctions && j.lines) surfaceChunks = j; } catch (_) {} }

  /* 原生车道箭头：存档 Game.Objects.NetObject（NA RoadArrow*）坐标/朝向/类型 + 游戏 NA_RoadArrow 图集 */
  let arrows = null;
  if (arrMetaRes && arrMetaRes.ok && arrGz && arrGz.ok && arrPngRes && arrPngRes.ok) {
    const am = await arrMetaRes.json();
    const abuf = await gunzipToArrayBuffer(arrGz);
    const nA = am.count | 0, stride = am.stride || 20;
    if (abuf && abuf.byteLength >= nA * stride) {
      const dvA = new DataView(abuf);
      const recs = new Array(nA);
      for (let i = 0; i < nA; i++) {
        const o = i * stride;
        recs[i] = { x: dvA.getFloat32(o, true), y: dvA.getFloat32(o + 4, true), z: dvA.getFloat32(o + 8, true),
          yaw: dvA.getFloat32(o + 12, true), type: dvA.getUint8(o + 16) };
      }
      const pngBlob = await arrPngRes.blob();
      const bmp = await createImageBitmap(pngBlob);
      const tex = new THREE.Texture(bmp);
      tex.flipY = false;
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.generateMipmaps = true;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.needsUpdate = true;
      arrows = { meta: am, recs, tex, bytes: abuf.byteLength };
    }
  }
  let lines = null;
  if (linesGz && linesGz.ok) {
    const lb = await gunzipToArrayBuffer(linesGz);
    if (lb && lb.byteLength > 8) {
      const dvL = new DataView(lb);
      const nvL = dvL.getUint32(0, true), niL = dvL.getUint32(4, true);
      const offA = 8 + nvL * 12 + niL * 4, offC = offA + ((nvL + 3) & ~3);
      if (lb.byteLength >= offC + nvL * 4) {
        lines = { pos: new Float32Array(lb, 8, nvL * 3), idx: new Uint32Array(lb, 8 + nvL * 12, niL),
          col: new Uint8Array(lb, offA, nvL), arc: new Float32Array(lb, offC, nvL), tris: niL / 3 };
      }
    }
  }
  let junctions = null;
  if (juncMetaRes && juncMetaRes.ok && juncBuf) {
    const jm = await juncMetaRes.json();
    if (buf2ok(juncBuf, jm)) {
      const nv = jm.verts | 0, ni = jm.tris * 3 | 0;
      const offN = nv * 12, offUv = offN + nv * 12, offC = offUv + nv * 8, offI = offC + nv * 4;
      junctions = {
        meta: jm,
        pos: new Float32Array(juncBuf, 0, nv * 3),
        nrm: new Float32Array(juncBuf, offN, nv * 3),
        uv: new Float32Array(juncBuf, offUv, nv * 2),
        conc: new Float32Array(juncBuf, offC, nv),
        idx: new Uint32Array(juncBuf, offI, ni),
        bytes: juncBuf.byteLength,
      };
    }
  }

  const parseEdgeBuf = (buf, m, label) => {
    const dv = new DataView(buf);
    const n = m.count | 0;
    const stride = m.edgeStride || 52;
    if (dv.byteLength < n * stride) throw new Error(`${label} 长度不对：${dv.byteLength} < ${n * stride}`);
    const ed = {
      count: n,
      prefab: new Uint32Array(n),
      pts: new Float32Array(n * 12),     /* a.xyz, b.xyz, c.xyz, d.xyz */
      mid: new Float32Array(n * 3),
    };
    for (let i = 0; i < n; i++) {
      const o = i * stride;
      ed.prefab[i] = dv.getUint32(o, true);
      for (let k = 0; k < 12; k++) ed.pts[i * 12 + k] = dv.getFloat32(o + 4 + k * 4, true);
      const p = i * 12;
      ed.mid[i * 3 + 1] = (ed.pts[p + 1] + 3 * ed.pts[p + 4] + 3 * ed.pts[p + 7] + ed.pts[p + 10]) / 8;
      ed.mid[i * 3 + 2] = (ed.pts[p + 2] + 3 * ed.pts[p + 5] + 3 * ed.pts[p + 8] + ed.pts[p + 11]) / 8;
    }
    return ed;
  };
  const edges = parseEdgeBuf(roadBuf, rd, 'cs2-roads.bin.gz');

  /* 高架 / 桥 / 匝道边（GetElevationFlags 选的 Elevated/Raised/Lowered 组合变体；不含隧道） */
  let elevEdges = null;
  if (elevBuf && elevMetaRes && elevMetaRes.ok) {
    const em = await elevMetaRes.json();
    if (em && (em.count | 0) > 0) elevEdges = parseEdgeBuf(elevBuf, em, 'cs2-roads-elev.bin.gz');
  }

  /* 每条边两端按存档车道曲线量出的口子截短量（米）：trimA=起端、trimB=末端 */
  const gN = edges.count;
  const trimA = new Float32Array(gN), trimB = new Float32Array(gN);
  if (junctions && junctions.meta.trims && junctions.meta.trims.length >= gN * 2) {
    for (let i = 0; i < gN; i++) { trimA[i] = junctions.meta.trims[i * 2]; trimB[i] = junctions.meta.trims[i * 2 + 1]; }
  }

  /* 贴图：原版路面条带（人行道/路缘用 uv0 采样）+ 世界坐标沥青（车行道/停车带用世界 xz 采样）；停车带表面单独一张 */
  const tl = new THREE.TextureLoader();
  const aniso = Math.max(1, Math.min(8, opts.maxAnisotropy || 4));
  const loadTex = async (url, srgb) => {
    const t = await tl.loadAsync(url);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter;
    t.anisotropy = aniso;
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.needsUpdate = true;
    return t;
  };
  const [texStrip, texParking, texAsphalt, texGrass] = await Promise.all([
    loadTex(base + 'cs2-tex/road_sidewalk_color.jpg', true),
    loadTex(base + 'cs2-tex/road_parkinglane_color.jpg', true),
    loadTex(base + 'cs2-tex/road_asphalt_color.jpg', true),
    loadTex(base + 'cs2-tex/road_grass_color.jpg', true),
  ]);

  /* 路网走廊 SDF（地形裁剪用）：float16 4096² → R16F DataTexture，线性过滤直接插值边界 */
  let mask = null;
  if (maskMetaRes && maskMetaRes.ok && maskGz && maskGz.ok) {
    const meta = await maskMetaRes.json();
    const buf = await gunzipToArrayBuffer(maskGz);
    const n = meta.n | 0;
    if (buf.byteLength === n * n * 2) {
      const tex = new THREE.DataTexture(new Uint16Array(buf), n, n, THREE.RedFormat, THREE.HalfFloatType);
      tex.minFilter = THREE.LinearFilter; tex.magFilter = THREE.LinearFilter;
      tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
      tex.generateMipmaps = false;
      tex.needsUpdate = true;
      mask = { tex, meta, bytes: buf.byteLength };
    } else {
      console.warn(`[函数城市] cs2-roadmask 长度不对：${buf.byteLength} ≠ ${n * n * 2}，跳过地形裁剪`);
    }
  }
  return {
    rp, rd, pieceBuf, edges, elevEdges, junctions, trimA, trimB, arrows, lines, surfaceChunks,
    tex: { strip: texStrip, parking: texParking, asphalt: texAsphalt, grass: texGrass },
    mask,
    bytes: pieceBuf.byteLength + roadBuf.byteLength + (elevBuf ? elevBuf.byteLength : 0) + (junctions ? junctions.bytes : 0),
    loadMs: +(performance.now() - t0).toFixed(1),
  };
}

/* ============================================================ 着色器 */

const ROAD_VERT = /* glsl */`
precision highp float;
attribute vec3 aNrm;
attribute vec3 iA, iB, iC, iD;
attribute float iLen;
attribute vec2 iTrim;        /* 口子裁短（归一化 t：x=起端、y=末端） */
attribute float iFade;       /* CS2 lodFade：1=完全显示，<1 走屏幕抖动 */
uniform float uHalfLen, uSegLen;
varying vec3 vWorld;
varying vec3 vN;
varying vec2 vUv;
varying float vT;
varying float vConc;
varying vec2 vTrim;
varying float vFade;

vec3 bez(vec3 a, vec3 b, vec3 c, vec3 d, float t) {
  float u = 1.0 - t;
  return u*u*u*a + 3.0*u*u*t*b + 3.0*u*t*t*c + t*t*t*d;
}
vec3 bezD(vec3 a, vec3 b, vec3 c, vec3 d, float t) {
  float u = 1.0 - t;
  return 3.0*u*u*(b-a) + 6.0*u*t*(c-b) + 3.0*t*t*(d-c);
}
void main() {
  float t = clamp((position.z + uHalfLen) / uSegLen, 0.0, 1.0);
  vec3 P = bez(iA, iB, iC, iD, t);
  vec3 T = bezD(iA, iB, iC, iD, t);
  T.y = 0.0;
  float tl = length(T.xz);
  vec3 F = tl > 1e-5 ? vec3(T.x / tl, 0.0, T.z / tl) : vec3(0.0, 0.0, 1.0);
  vec3 R = vec3(F.z, 0.0, -F.x);             /* cross(up, F)：直路 +z 时 R=+x */
  vec3 wp = P + R * position.x + vec3(0.0, position.y, 0.0);
  vWorld = wp;
  vN = normalize(R * aNrm.x + vec3(0.0, 1.0, 0.0) * aNrm.y + F * aNrm.z);
  vUv = vec2(uv.x, uv.y * max(iLen / uSegLen, 0.01));
  /* 混凝土（人行道顶/路缘立面）标 1：顶面 y≈0 或法线水平；车道/停车带顶 y=-0.2 标 0 → 走世界坐标沥青 */
  vConc = max(step(abs(aNrm.y), 0.5), step(-0.15, position.y));
  vT = t;
  vTrim = iTrim;
  vFade = iFade;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}`;

/* 路口节点补面：静态世界坐标顶点（烘焙已含 world 坐标/法线/uv/混凝土标记） */
const JUNC_VERT = /* glsl */`
precision highp float;
attribute vec3 aNrm;
attribute float aConc;
varying vec3 vWorld;
varying vec3 vN;
varying vec2 vUv;
varying float vT;
varying float vConc;
varying vec2 vTrim;
varying float vFade;
void main() {
  vWorld = position;
  vN = normalize(aNrm);
  vUv = uv;
  vT = 0.5;
  vConc = aConc;
  vTrim = vec2(0.0);
  vFade = 1.0;
  gl_Position = projectionMatrix * viewMatrix * vec4(position, 1.0);
}`;

const ROAD_FRAG = /* glsl */`
precision highp float;
uniform sampler2D uStrip;     /* ConcreteSidewalk 条带图集（只取 u∈[0.25,0.75] 混凝土/路缘，随 uv0 走） */
uniform sampler2D uAsphalt;   /* Asphalt_Worldspace 世界坐标沥青（xz×uWorldScale 平铺） */
uniform float uTintSide;      /* 条带混凝土亮度系数 */
uniform float uTintAsph;      /* 世界坐标沥青亮度系数 */
uniform float uWorldScale;    /* 世界坐标平铺：_WorldspaceUVScale = 0.1（10 m 一块） */
uniform float uHasAsph;       /* 1 = 本材质启用「混凝土走条带 / 沥青走世界坐标」分流（Asphalt 表面）；0 = 整张条带单采样（ParkingLane 表面） */
uniform vec3 uSunDir, uSunColor, uHemiSky, uHemiGnd, uAmb;
varying vec3 vWorld;
varying vec3 vN;
varying vec2 vUv;
varying float vT;
varying float vConc;
varying vec2 vTrim;
varying float vFade;
void main() {
  if (vT < vTrim.x || vT > 1.0 - vTrim.y) discard;
  if (vFade < 0.999) {
    float h = fract(sin(dot(floor(gl_FragCoord.xy), vec2(12.9898, 78.233))) * 43758.5453);
    if (h > vFade) discard;
  }
  vec3 albedo;
  if (uHasAsph > 0.5) {
    vec3 side = texture2D(uStrip, vUv).rgb * uTintSide;
    vec3 asph = texture2D(uAsphalt, vWorld.xz * uWorldScale).rgb * uTintAsph;
    albedo = mix(asph, side, step(0.5, vConc));
  } else {
    albedo = texture2D(uStrip, vUv).rgb * uTintSide;
  }
  vec3 N = normalize(vN);
  float ndl = max(dot(N, uSunDir), 0.0);
  vec3 hemi = mix(uHemiGnd, uHemiSky, N.y * 0.5 + 0.5);
  vec3 lit = albedo * (hemi + uAmb + uSunColor * ndl);
  gl_FragColor = vec4(lit, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

/* 草皮表面（RoadGrassTemperate：草皮 median / 草皮带）：世界坐标采样，亮度系数按地形草地标定 */
const GRASS_FRAG = /* glsl */`
precision highp float;
uniform sampler2D uGrass;
uniform float uGrassScale;
uniform vec3 uGrassTint;
uniform vec3 uSunDir, uSunColor, uHemiSky, uHemiGnd, uAmb;
varying vec3 vWorld;
varying vec3 vN;
varying float vT;
varying vec2 vTrim;
varying float vFade;
void main() {
  if (vT < vTrim.x || vT > 1.0 - vTrim.y) discard;
  if (vFade < 0.999) {
    float h = fract(sin(dot(floor(gl_FragCoord.xy), vec2(12.9898, 78.233))) * 43758.5453);
    if (h > vFade) discard;
  }
  vec3 albedo = texture2D(uGrass, vWorld.xz * uGrassScale).rgb * uGrassTint;
  vec3 N = normalize(vN);
  float ndl = max(dot(N, uSunDir), 0.0);
  vec3 hemi = mix(uHemiGnd, uHemiSky, N.y * 0.5 + 0.5);
  vec3 lit = albedo * (hemi + uAmb + uSunColor * ndl);
  gl_FragColor = vec4(lit, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

/* ============================================================ 世界 */

function bezSample(pts, p, out, n) {
  const a = p * 12;
  const ax = pts[a], ay = pts[a + 1], az = pts[a + 2], bx = pts[a + 3], by = pts[a + 4], bz = pts[a + 5];
  const cx = pts[a + 6], cy = pts[a + 7], cz = pts[a + 8], dx = pts[a + 9], dy = pts[a + 10], dz = pts[a + 11];
  let len = 0, px = ax, py = ay, pz = az;
  for (let k = 1; k <= 8; k++) {
    const t = k / 8, s = 1 - t;
    const x = s * s * s * ax + 3 * s * s * t * bx + 3 * s * t * t * cx + t * t * t * dx;
    const y = s * s * s * ay + 3 * s * s * t * by + 3 * s * t * t * cy + t * t * t * dy;
    const z = s * s * s * az + 3 * s * s * t * bz + 3 * s * t * t * cz + t * t * t * dz;
    len += Math.hypot(x - px, y - py, z - pz);
    px = x; py = y; pz = z;
  }
  return len;
}

/* 取某 prefab 的直段几何，按表面分成若干 BufferGeometry（首次使用时构建并缓存） */
const geoCache = new Map();
function getPrefabGeos(pack, prefab, surfOf) {
  const pid = prefab.vid !== undefined ? prefab.vid : prefab.pid;
  if (geoCache.has(pid)) return geoCache.get(pid);
  const { pieceBuf } = pack;
  const dv = new DataView(pieceBuf);
  const n = prefab.vCount;
  const vByte = prefab.vByte, iByte = prefab.iByte;
  const groups = new Map();   /* surfKey → {pos:[], nrm:[], uv:[], idx:[], vcount} */
  for (const pc of prefab.pieces) {
    if (!pc.vCount || !pc.iCount) continue;
    /* 2026-12-29：按子网格 parts 分组（草皮 median 几何 2 个子网格 → 路缘 Asphalt + 草皮 RoadGrassTemperate） */
    const parts = (pc.parts && pc.parts.length) ? pc.parts : [{ surf: 0, v0: 0, vn: pc.vCount, i0: 0, inum: pc.iCount }];
    for (const part of parts) {
      if (!part.vn || !part.inum) continue;
      /* 按材质合并表面（CS2 MergeGroups 同口径）：Asphalt 与 RoadParts 共用同一 matAsphalt（vConc 顶点分流），
         同一 prefab 的这两个表面合并为 1 份组合几何 → 高架绘制组从 193 降到 98（DC 直接减半）；草皮/停车带材质不同仍分列。 */
      const surfKey = surfOf(pc, part.surf);
      const surf = /RoadGrass/i.test(surfKey) ? 'grass' : /ParkingLane/i.test(surfKey) ? 'parking' : 'asphalt';
      let g = groups.get(surf);
      if (!g) { g = { pos: [], nrm: [], uv: [], idx: [], vcount: 0 }; groups.set(surf, g); }
      const base = g.vcount;
      /* 原版 Sidewalk/Alley "Side Piece" 只是 0.2 m 高的外沿立面；存档地形高程与曲线 y 存在 ±0.5 m 级差异，
         0.2 m 够不到地面会从侧面透水。把该立面的底边继续向下延伸（埋入地形以下），形成封闭侧裙。 */
      const sideExt = /Side Piece/i.test(pc.name || '') && !/^(Elevated|Tunnel)/i.test(pc.name || '');
      for (let k = 0; k < part.vn; k++) {
        const gv = pc.vStart - prefab.vStart + part.v0 + k;
        const po = vByte + gv * 12;
        let py = dv.getFloat32(po + 4, true);
        if (sideExt && py < -0.02) py -= 2.5;
        g.pos.push(dv.getFloat32(po, true), py, dv.getFloat32(po + 8, true));
        const no = vByte + n * 12 + gv * 4;
        const nx = dv.getInt8(no) / 127, ny = dv.getInt8(no + 1) / 127, nz = dv.getInt8(no + 2) / 127;
        const l = Math.hypot(nx, ny, nz) || 1;
        g.nrm.push(nx / l, ny / l, nz / l);
        const uo = vByte + n * 16 + gv * 8;
        g.uv.push(dv.getFloat32(uo, true), dv.getFloat32(uo + 4, true));
      }
      const i0 = pc.iStart - prefab.iStart + part.i0;
      const pv0 = pc.vStart + part.v0;
      for (let t = 0; t < part.inum; t++) {
        const vi = dv.getUint32(iByte + (i0 + t) * 4, true) - pv0 + base;
        g.idx.push(vi);
      }
      g.vcount += part.vn;
    }
  }
  const out = new Map();
  for (const [surf, g] of groups) {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(g.pos), 3));
    geo.setAttribute('aNrm', new THREE.BufferAttribute(new Float32Array(g.nrm), 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(g.uv), 2));
    const idx = g.vcount > 65535 ? new Uint32Array(g.idx) : new Uint16Array(g.idx);
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), prefab.width * 0.5 + HALF_LEN + 2);
    out.set(surf, geo);
  }
  geoCache.set(pid, out);
  return out;
}

/* 512 m XZ 空间格预剔除：每条边归入质心所在格，格 AABB = 边 AABB 并集 */
function buildCells(box, ln) {
  const map = new Map();
  for (let i = 0; i < ln; i++) {
    const o = i * 6;
    const cx = Math.floor(((box[o] + box[o + 3]) * 0.5) / CELL_SIZE);
    const cz = Math.floor(((box[o + 2] + box[o + 5]) * 0.5) / CELL_SIZE);
    const k = cx + ',' + cz;
    let c = map.get(k);
    if (!c) { c = { x0: 1e9, y0: 1e9, z0: 1e9, x1: -1e9, y1: -1e9, z1: -1e9, list: [] }; map.set(k, c); }
    if (box[o] < c.x0) c.x0 = box[o]; if (box[o + 1] < c.y0) c.y0 = box[o + 1]; if (box[o + 2] < c.z0) c.z0 = box[o + 2];
    if (box[o + 3] > c.x1) c.x1 = box[o + 3]; if (box[o + 4] > c.y1) c.y1 = box[o + 4]; if (box[o + 5] > c.z1) c.z1 = box[o + 5];
    c.list.push(i);
  }
  const cells = [];
  for (const c of map.values()) cells.push({ box: [c.x0, c.y0, c.z0, c.x1, c.y1, c.z1], edges: new Int32Array(c.list) });
  return cells;
}

export function createCs2RoadsWorld(world, pack, opts = {}) {
  const { rp, edges } = pack;
  const trimA = pack.trimA, trimB = pack.trimB;
  const scene = world.scene, light = world.light;
  const group = new THREE.Group();
  group.name = 'cs2-roads';
  group.matrixAutoUpdate = false;
  scene.add(group);

  /* CS2 LOD 画质参数：RenderingSystem.OnCreate 默认 levelOfDetail=0.5；本机 CS2 Settings.coc 为 0.25（默认对齐本机设置）。
   * zoom 对应 BatchDataSystem.GetLevelOfDetail(controller.zoom)，默认 0 → 因子 0.5；lodCrossFade 本机 false。 */
  const lodOpt = {
    levelOfDetail: opts.levelOfDetail !== undefined ? Math.max(0, +opts.levelOfDetail || 0) : 0.25,
    zoom: opts.zoom !== undefined ? Math.max(0, +opts.zoom || 0) : 0,
    crossFade: !!opts.crossFade,
    lodRamp: !!opts.lodRamp,
  };
  let frameLod = lodOpt.lodRamp ? 0 : lodOpt.levelOfDetail;

  const shared = {
    uSunDir: light.uSunDir, uSunColor: light.uSunColor, uHemiSky: light.uHemiSky, uHemiGnd: light.uHemiGnd, uAmb: light.uAmb,
  };
  const makeMat = (tex, tint, asphTex, tintAsph) => new THREE.ShaderMaterial({
    vertexShader: ROAD_VERT, fragmentShader: ROAD_FRAG,
    uniforms: {
      ...shared,
      uStrip: { value: tex }, uTintSide: { value: tint }, uHasAsph: { value: asphTex ? 1 : 0 },
      uAsphalt: { value: asphTex || tex }, uTintAsph: { value: tintAsph }, uWorldScale: { value: 0.1 },
      uHalfLen: { value: HALF_LEN }, uSegLen: { value: SEG_LEN },
    },
    side: THREE.DoubleSide,
  });
  const TINT = opts.tint || 1.5;            /* 条带混凝土（人行道/路缘） */
  const TINT_ASPH = opts.tintAsphalt || 1.75; /* 世界坐标沥青（车行道/停车带） */
  const matAsphalt = makeMat(pack.tex.strip, TINT, pack.tex.asphalt, TINT_ASPH);
  const matParking = makeMat(pack.tex.parking, TINT, null, 0);
  /* 草皮表面：RoadGrassTemperate 世界坐标草贴图 */
  const matGrass = new THREE.ShaderMaterial({
    vertexShader: ROAD_VERT, fragmentShader: GRASS_FRAG,
    uniforms: {
      ...shared,
      uGrass: { value: pack.tex.grass }, uGrassScale: { value: opts.grassScale || 0.07 },
      uGrassTint: { value: new THREE.Vector3(2.71, 3.03, 2.47) },
      uHalfLen: { value: HALF_LEN }, uSegLen: { value: SEG_LEN },
    },
    side: THREE.DoubleSide,
  });
  const matFor = (matKey) => (matKey === 'grass' ? matGrass : matKey === 'parking' ? matParking : matAsphalt);

  /* ============================================================ 绘制层（地面 / 高架·桥·匝道） */
  const layerDefs = [
    { key: 'ground', edges, trimA, trimB, group, yMin: -1.4, yMax: 1.4 },
  ];
  let elevGroup = null;
  if (pack.elevEdges) {
    elevGroup = new THREE.Group();
    elevGroup.name = 'cs2-roads-elev';
    elevGroup.matrixAutoUpdate = false;
    scene.add(elevGroup);
    layerDefs.push({ key: 'elevated', edges: pack.elevEdges, trimA: null, trimB: null, group: elevGroup, yMin: -10.6, yMax: 2.0 });
  }

  const prefMinLod = new Int32Array(rp.prefabs.length);
  for (let i = 0; i < rp.prefabs.length; i++) prefMinLod[i] = fallbackMinLod(rp.prefabs[i]);

  const meshes = [];
  let meshTris = 0, meshVerts = 0;
  for (const L of layerDefs) {
    const le = L.edges, ln = le.count;
    const len = new Float32Array(ln), tr = new Float32Array(ln * 2), box = new Float32Array(ln * 6);
    const prefabTotalL = new Map();
    for (let i = 0; i < ln; i++) {
      const pidx = le.prefab[i];
      prefabTotalL.set(pidx, (prefabTotalL.get(pidx) || 0) + 1);
      const prefab = rp.prefabs[pidx];
      const li = bezSample(le.pts, i, null, 12);
      len[i] = li;
      if (L.trimA) {
        tr[i * 2] = Math.min(0.45, Math.max(0, L.trimA[i] - 2.2) / Math.max(li, 0.1));
        tr[i * 2 + 1] = Math.min(0.45, Math.max(0, L.trimB[i] - 2.2) / Math.max(li, 0.1));
      }
      const hw = prefab.width * 0.5 + 1.5;
      const p = i * 12;
      let x0 = 1e9, y0 = 1e9, z0 = 1e9, x1 = -1e9, y1 = -1e9, z1 = -1e9;
      for (let k = 0; k < 4; k++) {
        const x = le.pts[p + k * 3], y = le.pts[p + k * 3 + 1], z = le.pts[p + k * 3 + 2];
        if (x - hw < x0) x0 = x - hw; if (x + hw > x1) x1 = x + hw;
        if (y + L.yMin < y0) y0 = y + L.yMin; if (y + L.yMax > y1) y1 = y + L.yMax;
        if (z - hw < z0) z0 = z - hw; if (z + hw > z1) z1 = z + hw;
      }
      const ob = i * 6;
      box[ob] = x0; box[ob + 1] = y0; box[ob + 2] = z0; box[ob + 3] = x1; box[ob + 4] = y1; box[ob + 5] = z1;
    }
    const byPrefab = new Map();   /* pidx → edgeIdx[] */
    for (let i = 0; i < ln; i++) {
      const pidx = le.prefab[i];
      let arr = byPrefab.get(pidx);
      if (!arr) { arr = []; byPrefab.set(pidx, arr); }
      arr.push(i);
    }
    const groups = [];            /* 每个 (变体 × 表面) 一个绘制组：直段组合网格 + 动态实例缓冲 */
    let layerTris = 0, layerVerts = 0;
    for (const [pidx, list] of byPrefab) {
      const prefab = rp.prefabs[pidx];
      const geos = getPrefabGeos(pack, prefab, (pc, si) => {
        const s = pc.surf && (pc.surf[si || 0] || pc.surf[0]);
        return s ? (s.file + '::' + s.entry) : 'default';
      });
      const cap = list.length;
      /* 组级 AABB（BatchData.m_Bounds 等价）：给 BatchCullingJob 的组级 0/1/2 测试用 */
      let gx0 = 1e9, gy0 = 1e9, gz0 = 1e9, gx1 = -1e9, gy1 = -1e9, gz1 = -1e9;
      for (let k = 0; k < cap; k++) {
        const ob = list[k] * 6;
        if (box[ob] < gx0) gx0 = box[ob]; if (box[ob + 1] < gy0) gy0 = box[ob + 1]; if (box[ob + 2] < gz0) gz0 = box[ob + 2];
        if (box[ob + 3] > gx1) gx1 = box[ob + 3]; if (box[ob + 4] > gy1) gy1 = box[ob + 4]; if (box[ob + 5] > gz1) gz1 = box[ob + 5];
      }
      for (const [surf, baseGeo] of geos) {
        /* 动态实例属性：容量 = 该变体全部边数；每帧只写可见前缀 [0, nv) 并只上传这一段 */
        const arrA = new Float32Array(cap * 3), arrB = new Float32Array(cap * 3), arrC = new Float32Array(cap * 3), arrD = new Float32Array(cap * 3);
        const arrLen = new Float32Array(cap), arrTrim = new Float32Array(cap * 2);
        const arrFade = new Float32Array(cap).fill(1);   /* CS2 lodFade：默认 1（完全显示）；crossFade 开启才写 */
        const attrA = new THREE.InstancedBufferAttribute(arrA, 3).setUsage(THREE.DynamicDrawUsage);
        const attrB = new THREE.InstancedBufferAttribute(arrB, 3).setUsage(THREE.DynamicDrawUsage);
        const attrC = new THREE.InstancedBufferAttribute(arrC, 3).setUsage(THREE.DynamicDrawUsage);
        const attrD = new THREE.InstancedBufferAttribute(arrD, 3).setUsage(THREE.DynamicDrawUsage);
        const attrLen = new THREE.InstancedBufferAttribute(arrLen, 1).setUsage(THREE.DynamicDrawUsage);
        const attrTrim = new THREE.InstancedBufferAttribute(arrTrim, 2).setUsage(THREE.DynamicDrawUsage);
        const attrFade = new THREE.InstancedBufferAttribute(arrFade, 1).setUsage(THREE.DynamicDrawUsage);
        const geo = new THREE.InstancedBufferGeometry();
        geo.index = baseGeo.index;
        geo.setAttribute('position', baseGeo.getAttribute('position'));
        geo.setAttribute('aNrm', baseGeo.getAttribute('aNrm'));
        geo.setAttribute('uv', baseGeo.getAttribute('uv'));
        geo.setAttribute('iA', attrA);
        geo.setAttribute('iB', attrB);
        geo.setAttribute('iC', attrC);
        geo.setAttribute('iD', attrD);
        geo.setAttribute('iLen', attrLen);
        geo.setAttribute('iTrim', attrTrim);
        geo.setAttribute('iFade', attrFade);
        geo.instanceCount = 0;                     /* 首次 update(camera) 时按视锥 + LOD 写入 */
        geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);
        const mesh = new THREE.Mesh(geo, matFor(surf));
        mesh.name = `cs2-road-${prefab.name}-${surf.slice(-28)}`;
        mesh.matrixAutoUpdate = false;
        mesh.frustumCulled = false;                /* 裁剪由本模块按 CS2 BatchCullingJob 做 */
        mesh.visible = false;
        L.group.add(mesh);
        meshes.push({ mesh, prefab: prefab.name, count: cap, layer: L.key });
        groups.push({
          prefab: prefab.name, surf, cap, list, geo, mesh, minLod: prefMinLod[pidx], box: [gx0, gy0, gz0, gx1, gy1, gz1],
          triPerInst: baseGeo.index.count / 3,
          arrA, arrB, arrC, arrD, arrLen, arrTrim, arrFade, attrA, attrB, attrC, attrD, attrLen, attrTrim, attrFade,
          cur: new Int32Array(cap), prev: new Int32Array(cap), nPrev: 0,
          fadeCur: new Float32Array(cap),
          fadePrev: new Float32Array(cap),
        });
        layerTris += (baseGeo.index.count / 3) * cap;
        layerVerts += baseGeo.getAttribute('position').count * cap;
      }
    }
    L.pts = le.pts; L.len = len; L.trim = tr; L.box = box; L.prefabTotal = prefabTotalL; L.byPrefab = byPrefab;
    L.groups = groups; L.tris = layerTris; L.verts = layerVerts;
    L.cells = buildCells(box, ln);
    L.vis = new Uint8Array(ln);
    L.fade = new Uint8Array(ln);
    meshTris += layerTris; meshVerts += layerVerts;
  }
  const groundLayer = layerDefs[0];
  const elevLayer = layerDefs.length > 1 ? layerDefs[1] : null;
  const roadGroups = groundLayer.groups;
  const prefabTotal = groundLayer.prefabTotal;

  /* ============================================================ 512m 分块压缩的动态索引（路口补面 / 标线，各自仍 1 DC） */
  let surfaceBytes = 0;
  const chunkItems = [];
  function makeChunkedItem(kind, geoms, pos, fullIdx, chunkMeta, mat, renderOrder) {
    const ni = fullIdx.length;
    let fallback;
    if (pos.length) {
      let x0 = 1e9, y0 = 1e9, z0 = 1e9, x1 = -1e9, y1 = -1e9, z1 = -1e9;
      for (let i = 0; i < pos.length; i += 3) {
        const x = pos[i], y = pos[i + 1], z = pos[i + 2];
        if (x < x0) x0 = x; if (y < y0) y0 = y; if (z < z0) z0 = z;
        if (x > x1) x1 = x; if (y > y1) y1 = y; if (z > z1) z1 = z;
      }
      fallback = [x0, y0, z0, x1, y1, z1];
    } else fallback = [0, 0, 0, 0, 0, 0];
    const ch = packChunks(chunkMeta, fallback, ni);
    const visIdx = new Uint32Array(ni);
    const idxAttr = new THREE.BufferAttribute(visIdx, 1).setUsage(THREE.DynamicDrawUsage);
    const geo = new THREE.BufferGeometry();
    for (const [k, a] of geoms.attrs) geo.setAttribute(k, a);
    geo.setIndex(idxAttr);
    geo.setDrawRange(0, 0);
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = kind === 'junctions' ? 'cs2-road-junctions' : 'cs2-lines';
    mesh.renderOrder = renderOrder || 0;
    mesh.matrixAutoUpdate = false;
    mesh.frustumCulled = false;
    mesh.visible = false;
    group.add(mesh);
    const item = {
      kind, mesh, geo, idxAttr, fullIdx, visIdx, chunks: ch,
      prev: new Uint8Array(ch.count), visIdxCount: 0, visChunks: 0, visTris: 0,
      totalTris: ni / 3, totalChunks: ch.count,
    };
    chunkItems.push(item);
    return item;
  }
  function updateChunked(item, layerVisible, res, key) {
    if (!layerVisible) { res[key + 'Chunks'] = 0; res[key + 'Tris'] = 0; return; }
    const ch = item.chunks, prev = item.prev;
    let vc = 0, changed = false;
    for (let ci = 0; ci < ch.count; ci++) {
      const st = boxState(ch.box, ci * 6, _planes);
      const v = st !== 0 ? 1 : 0;
      if (v !== prev[ci]) { changed = true; prev[ci] = v; }
      vc += v;
    }
    if (changed) {
      let off = 0;
      const full = item.fullIdx, vis = item.visIdx, ranges = ch.range;
      for (let ci = 0; ci < ch.count; ci++) {
        if (!prev[ci]) continue;
        const i0 = ranges[ci * 2], ic = ranges[ci * 2 + 1];
        vis.set(full.subarray(i0, i0 + ic), off);
        off += ic;
      }
      if (off > 0) {
        item.idxAttr.addUpdateRange(0, off);
        item.idxAttr.needsUpdate = true;
      }
      item.geo.setDrawRange(0, off);
      item.mesh.visible = off > 0;
      item.visIdxCount = off; item.visChunks = vc; item.visTris = off / 3;
    }
    res[key + 'Chunks'] = item.visChunks;
    res[key + 'Tris'] = item.visTris;
  }

  /* 路口节点补面：全部节点 1 个材质/网格，三角按 512m 空间块压缩，保持 1 DC */
  const jmat = new THREE.ShaderMaterial({
    vertexShader: JUNC_VERT, fragmentShader: ROAD_FRAG, uniforms: matAsphalt.uniforms, side: THREE.DoubleSide,
  });
  let juncItem = null;
  if (pack.junctions && pack.junctions.idx.length) {
    const J = pack.junctions;
    const geoms = { attrs: [
      ['position', new THREE.BufferAttribute(J.pos, 3)],
      ['aNrm', new THREE.BufferAttribute(J.nrm, 3)],
      ['uv', new THREE.BufferAttribute(J.uv, 2)],
      ['aConc', new THREE.BufferAttribute(J.conc, 1)],
    ] };
    juncItem = makeChunkedItem('junctions', geoms, J.pos, J.idx, pack.surfaceChunks && pack.surfaceChunks.junctions, jmat, 0);
    surfaceBytes += (juncItem.chunks.bytes || 0) + J.idx.byteLength;
    meshes.push({ mesh: juncItem.mesh, prefab: '__junctions__', count: J.meta.nodesBuilt | 0 });
    meshTris += J.idx.length / 3;
    meshVerts += J.pos.length / 3;
  }

  /* 原生车道箭头（存档 NetObject + NA_RoadArrow 图集）：全部类型合并为 1 个 InstancedBufferGeometry（1 DC），
     每实例只携带 11 个 float（中心/朝向/尺寸/UV 矩形），逐实例视锥裁剪后压缩前缀并动态上传。 */
  let arrowsTris = 0, arrowsShown = 0, arrowMesh = null, arrowSrc = null, arrowSpheres = null, arrowCount = 0, arrowNPrev = -1;
  if (pack.arrows && pack.arrows.recs.length) {
    const A = pack.arrows;
    const pxA = A.meta.atlasPx || 2048;
    const M_PER_PX = 5.2 / 485;
    const typeCell = new Map(A.meta.types.map(t => [t.id, t]));
    const aMat = new THREE.ShaderMaterial({
      uniforms: { uMap: { value: A.tex }, uSunDir: shared.uSunDir, uSunColor: shared.uSunColor, uHemiSky: shared.uHemiSky, uHemiGnd: shared.uHemiGnd, uAmb: shared.uAmb },
      vertexShader: /* glsl */`
        precision highp float;
        attribute vec3 iPos; attribute vec2 iRot; attribute vec2 iScale; attribute vec4 iUvRect;
        varying vec2 vUv; varying vec3 vN;
        void main() {
          vec2 q = position.xz * iScale;
          vec3 local = vec3(q.x * iRot.x + q.y * iRot.y, 0.0, -q.x * iRot.y + q.y * iRot.x);
          vec4 wp = modelMatrix * vec4(iPos + local, 1.0);
          vUv = vec2(mix(iUvRect.x, iUvRect.z, position.x + 0.5), mix(iUvRect.y, iUvRect.w, position.z + 0.5));
          vN = normalize(mat3(modelMatrix) * vec3(0.0, 1.0, 0.0));
          gl_Position = projectionMatrix * viewMatrix * wp;
        }`,
      fragmentShader: /* glsl */`
        precision highp float;
        uniform sampler2D uMap; uniform vec3 uSunDir, uSunColor, uHemiSky, uHemiGnd, uAmb;
        varying vec2 vUv; varying vec3 vN;
        void main() {
          float a = texture2D(uMap, vUv).a;
          if (a < 0.5) discard;
          vec3 albedo = vec3(0.88, 0.87, 0.83);
          vec3 N = normalize(vN); if (!gl_FrontFacing) N = -N;
          float ndl = max(dot(N, uSunDir), 0.0);
          vec3 hemi = mix(uHemiGnd, uHemiSky, N.y * 0.5 + 0.5);
          gl_FragColor = vec4(albedo * (hemi * 0.85 + uAmb + uSunColor * ndl * 0.6 + 0.28), 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }`,
      side: THREE.DoubleSide, transparent: false, polygonOffset: true, polygonOffsetFactor: -5, polygonOffsetUnits: -5,
      depthWrite: false,
    });
    const valid = A.recs.filter(r => typeCell.has(r.type));
    arrowCount = valid.length;
    const geo = new THREE.InstancedBufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute([-0.5, 0, -0.5,  0.5, 0, -0.5,  0.5, 0, 0.5,  -0.5, 0, 0.5], 3));
    geo.setIndex([0, 2, 1, 0, 3, 2]);
    const aPos = new THREE.InstancedBufferAttribute(new Float32Array(arrowCount * 3), 3);
    const aRot = new THREE.InstancedBufferAttribute(new Float32Array(arrowCount * 2), 2);
    const aScale = new THREE.InstancedBufferAttribute(new Float32Array(arrowCount * 2), 2);
    const aUvRect = new THREE.InstancedBufferAttribute(new Float32Array(arrowCount * 4), 4);
    for (const at of [aPos, aRot, aScale, aUvRect]) at.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('iPos', aPos); geo.setAttribute('iRot', aRot); geo.setAttribute('iScale', aScale); geo.setAttribute('iUvRect', aUvRect);
    geo.instanceCount = 0;
    arrowSrc = new Float32Array(arrowCount * 11);
    arrowSpheres = new Float32Array(arrowCount * 4);
    for (let i = 0; i < arrowCount; i++) {
      const r = valid[i], cell = typeCell.get(r.type);
      const quadW = cell.cellW * M_PER_PX, quadH = cell.cellH * M_PER_PX;
      const u0 = cell.cellX / pxA, u1 = (cell.cellX + cell.cellW) / pxA, vT = cell.cellY / pxA, vB = (cell.cellY + cell.cellH) / pxA;
      const c = Math.cos(r.yaw), s = Math.sin(r.yaw), cy = r.y + 0.04;
      arrowSrc.set([r.x, cy, r.z, c, s, quadW, quadH, u0, vT, u1, vB], i * 11);
      arrowSpheres[i * 4] = r.x; arrowSpheres[i * 4 + 1] = cy; arrowSpheres[i * 4 + 2] = r.z; arrowSpheres[i * 4 + 3] = Math.hypot(quadW, quadH) * 0.5 + 0.5;
    }
    arrowMesh = new THREE.Mesh(geo, aMat);
    arrowMesh.name = 'cs2-arrows';
    arrowMesh.frustumCulled = false;
    arrowMesh.renderOrder = 3;
    arrowMesh.visible = false;
    group.add(arrowMesh);
    meshes.push({ mesh: arrowMesh, prefab: '__arrows__', count: arrowCount * 2 });
    arrowsTris = arrowCount * 2;
    arrowsShown = arrowCount;
  }
  meshTris += arrowsTris;
  const arrowsTotal = arrowsShown;

  /* 标线：与路口一样按 512m 空间块压缩三角索引，保持 1 DC */
  let linesItem = null;
  if (pack.lines && pack.lines.idx.length) {
    const L = pack.lines;
    const geoms = { attrs: [
      ['position', new THREE.BufferAttribute(L.pos, 3)],
      ['aArc', new THREE.BufferAttribute(L.arc, 1)],
      ['aCol', new THREE.BufferAttribute(L.col, 1)],
    ] };
    const lMat = new THREE.ShaderMaterial({
      uniforms: { uSunDir: shared.uSunDir, uSunColor: shared.uSunColor, uHemiSky: shared.uHemiSky, uHemiGnd: shared.uHemiGnd, uAmb: shared.uAmb },
      vertexShader: /* glsl */`
        precision highp float;
        attribute float aArc; attribute float aCol;
        varying float vArc; varying float vCol; varying vec3 vN;
        void main() { vArc = aArc; vCol = aCol; vN = vec3(0.0, 1.0, 0.0);
          gl_Position = projectionMatrix * viewMatrix * modelMatrix * vec4(position, 1.0); }`,
      fragmentShader: /* glsl */`
        precision highp float;
        uniform vec3 uSunDir, uSunColor, uHemiSky, uHemiGnd, uAmb;
        varying float vArc; varying float vCol; varying vec3 vN;
        void main() {
          bool yellow = vCol > 0.5;
          if (!yellow && mod(vArc, 6.0) > 2.0) discard;
          vec3 albedo = yellow ? vec3(0.98, 0.74, 0.08) : vec3(0.90, 0.89, 0.85);
          vec3 N = normalize(vN); if (!gl_FrontFacing) N = -N;
          float ndl = max(dot(N, uSunDir), 0.0);
          vec3 hemi = mix(uHemiGnd, uHemiSky, N.y * 0.5 + 0.5);
          gl_FragColor = vec4(albedo * (hemi * 0.85 + uAmb + uSunColor * ndl * 0.6 + 0.28), 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }`,
      side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4, depthWrite: false,
    });
    linesItem = makeChunkedItem('lines', geoms, L.pos, L.idx, pack.surfaceChunks && pack.surfaceChunks.lines, lMat, 2);
    surfaceBytes += (linesItem.chunks.bytes || 0) + L.idx.byteLength;
    meshes.push({ mesh: linesItem.mesh, prefab: '__lines__', count: L.tris });
    meshTris += L.tris;
  }

  /* ============================================================ 裁剪 + LOD（CS2 PreCulling / BatchCullingJob / BatchLodJob 口径） */
  const _m4 = new THREE.Matrix4();
  const _frustum = new THREE.Frustum();
  const _planes = new Float32Array(24);
  const _lodParams = new Float32Array(4);
  const _camDir = new THREE.Vector3();
  const _camPos = new THREE.Vector3();
  const _lastView = new Float32Array(32);
  let _hasView = false;
  let _cx = 0, _cy = 0, _cz = 0, _dx = 0, _dy = 0, _dz = 0;
  let _effectiveLod = cs2GetLevelOfDetail(frameLod, lodOpt.zoom), _fadeDelta = 255, _fadeActive = false;
  const cull = {
    groups: 0, edges: 0, elevGroups: 0, elevEdges: 0, ms: 0, uploads: 0, updates: 0,
    tris: 0, elevTris: 0, groundFrustum: 0, elevFrustum: 0, lodHidden: 0, elevLodHidden: 0,
    cellsIn: 0, cellsInt: 0, cellsOut: 0, elevCellsIn: 0, elevCellsInt: 0, elevCellsOut: 0,
    groupIn: 0, groupInt: 0, groupOut: 0, elevGroupIn: 0, elevGroupInt: 0, elevGroupOut: 0,
    juncChunks: 0, juncTris: 0, linesChunks: 0, linesTris: 0,
    juncChunksTotal: juncItem ? juncItem.totalChunks : 0, juncTrisTotal: juncItem ? juncItem.totalTris : 0,
    linesChunksTotal: linesItem ? linesItem.totalChunks : 0, linesTrisTotal: linesItem ? linesItem.totalTris : 0,
    arrowsShown: 0, arrowsGroups: 0, arrowsTotal,
  };

  function cullLayer(L, res) {
    const pts = L.pts, box = L.box, len = L.len, trim = L.trim, vis = L.vis;
    const crossFade = lodOpt.crossFade;
    const fade = L.fade;
    vis.fill(0);
    let cIn = 0, cInt = 0, cOut = 0, edgesFrustum = 0;
    /* 1) PreCulling：512m 空间格 0/1/2 三态（全内免逐边平面测试，相交才逐边 p-vertex） */
    const cells = L.cells;
    for (let ci = 0; ci < cells.length; ci++) {
      const cell = cells[ci];
      const st = boxState(cell.box, 0, _planes);
      if (st === 0) { cOut++; continue; }
      if (st === 1) {
        cIn++;
        const es = cell.edges;
        for (let k = 0; k < es.length; k++) { vis[es[k]] = 1; edgesFrustum++; }
      } else {
        cInt++;
        const es = cell.edges;
        for (let k = 0; k < es.length; k++) { const e = es[k]; if (boxInFrustum(box, e * 6, _planes)) { vis[e] = 1; edgesFrustum++; } }
      }
    }
    /* 2) BatchCullingJob 组级三态 + BatchLodJob.SingleLod 逐实例 LOD / fade */
    let visGroups = 0, visEdges = 0, visTris = 0, uploads = 0, lodHidden = 0;
    let gIn = 0, gInt = 0, gOut = 0;
    const lst = L.groups;
    for (let gi = 0; gi < lst.length; gi++) {
      const g = lst[gi], list = g.list, n = g.cap;
      const gst = boxState(g.box, 0, _planes);
      const cur = g.cur, prev = g.prev;
      let nv = 0;
      if (gst === 0) {
        gOut++;
        if (g.nPrev !== 0) {
          g.geo.instanceCount = 0; g.mesh.visible = false;
          g.cur = prev; g.prev = cur; g.nPrev = 0; uploads++;
          if (crossFade) { const t = g.fadeCur; g.fadeCur = g.fadePrev; g.fadePrev = t; }
        }
        continue;
      }
      if (gst === 1) gIn++; else gInt++;
      const allFrustum = gst === 1;
      const minLod = g.minLod;
      const fc = crossFade ? g.fadeCur : null;
      for (let k = 0; k < n; k++) {
        const e = list[k];
        if (!allFrustum && !vis[e]) continue;
        const d = cs2MinDistance(box, e * 6, _cx, _cy, _cz, _dx, _dy, _dz, _lodParams);
        const lod = cs2Lod(d * d, _lodParams);
        const pass = lod >= minLod;
        let fbyte = 255;
        if (crossFade) {
          const old = fade[e];
          const nf = pass ? Math.min(255, old + _fadeDelta) : Math.max(0, old - _fadeDelta);
          if (nf !== old) { fade[e] = nf; _fadeActive = true; }
          if (!pass) {
            lodHidden++;
            if (nf <= 0) continue;
          }
          fbyte = nf;
          fc[nv] = fbyte;
        } else {
          if (!pass) { lodHidden++; continue; }
        }
        cur[nv++] = e;
      }
      let same = nv === g.nPrev;
      if (same) for (let k = 0; k < nv; k++) if (cur[k] !== prev[k]) { same = false; break; }
      let fadeDiff = false;
      if (crossFade && same) {
        const fp = g.fadePrev;
        for (let k = 0; k < nv; k++) if (fc[k] !== fp[k]) { fadeDiff = true; break; }
      }
      if (!same) {
        const aA = g.arrA, aB = g.arrB, aC = g.arrC, aD = g.arrD, aL = g.arrLen, aT = g.arrTrim, aF = g.arrFade;
        for (let k = 0; k < nv; k++) {
          const e = cur[k], s = e * 12, s3 = k * 3, s2 = k * 2;
          aA[s3] = pts[s]; aA[s3 + 1] = pts[s + 1]; aA[s3 + 2] = pts[s + 2];
          aB[s3] = pts[s + 3]; aB[s3 + 1] = pts[s + 4]; aB[s3 + 2] = pts[s + 5];
          aC[s3] = pts[s + 6]; aC[s3 + 1] = pts[s + 7]; aC[s3 + 2] = pts[s + 8];
          aD[s3] = pts[s + 9]; aD[s3 + 1] = pts[s + 10]; aD[s3 + 2] = pts[s + 11];
          aL[k] = len[e];
          aT[s2] = trim[e * 2]; aT[s2 + 1] = trim[e * 2 + 1];
          if (crossFade) aF[k] = fc[k] / 255;
        }
        if (nv > 0) {
          g.attrA.addUpdateRange(0, nv * 3); g.attrA.needsUpdate = true;
          g.attrB.addUpdateRange(0, nv * 3); g.attrB.needsUpdate = true;
          g.attrC.addUpdateRange(0, nv * 3); g.attrC.needsUpdate = true;
          g.attrD.addUpdateRange(0, nv * 3); g.attrD.needsUpdate = true;
          g.attrLen.addUpdateRange(0, nv); g.attrLen.needsUpdate = true;
          g.attrTrim.addUpdateRange(0, nv * 2); g.attrTrim.needsUpdate = true;
          if (crossFade) { g.attrFade.addUpdateRange(0, nv); g.attrFade.needsUpdate = true; }
        }
        g.geo.instanceCount = nv;
        g.mesh.visible = nv > 0;
        g.cur = prev; g.prev = cur; g.nPrev = nv;
        if (crossFade) { const t = g.fadeCur; g.fadeCur = g.fadePrev; g.fadePrev = t; }
        uploads++;
      } else if (crossFade && fadeDiff) {
        const aF = g.arrFade;
        for (let k = 0; k < nv; k++) aF[k] = fc[k] / 255;
        if (nv > 0) { g.attrFade.addUpdateRange(0, nv); g.attrFade.needsUpdate = true; }
        const t = g.fadeCur; g.fadeCur = g.fadePrev; g.fadePrev = t;
        uploads++;
      }
      if (nv > 0) { visGroups++; visEdges += nv; visTris += nv * g.triPerInst; }
    }
    res.groups = visGroups; res.edges = visEdges; res.tris = visTris; res.uploads = uploads;
    res.frustumEdges = edgesFrustum; res.lodHidden = lodHidden;
    res.cellsIn = cIn; res.cellsInt = cInt; res.cellsOut = cOut;
    res.groupIn = gIn; res.groupInt = gInt; res.groupOut = gOut;
  }

  function updateChunksAndArrows(res, layerVisible) {
    if (juncItem) updateChunked(juncItem, layerVisible, res, 'junc');
    else { res.juncChunks = 0; res.juncTris = 0; }
    if (linesItem) updateChunked(linesItem, layerVisible, res, 'lines');
    else { res.linesChunks = 0; res.linesTris = 0; }
    let shown = 0, gvis = 0;
    if (arrowMesh) {
      if (layerVisible) {
        const ga = arrowMesh.geometry.attributes;
        const dPos = ga.iPos.array, dRot = ga.iRot.array, dScl = ga.iScale.array, dUv = ga.iUvRect.array;
        const src = arrowSrc, sp = arrowSpheres;
        let nv = 0;
        for (let i = 0; i < arrowCount; i++) {
          if (!sphereInFrustum(sp[i * 4], sp[i * 4 + 1], sp[i * 4 + 2], sp[i * 4 + 3], _planes)) continue;
          const s = i * 11, p3 = nv * 3, p2 = nv * 2, p4 = nv * 4;
          dPos[p3] = src[s]; dPos[p3 + 1] = src[s + 1]; dPos[p3 + 2] = src[s + 2];
          dRot[p2] = src[s + 3]; dRot[p2 + 1] = src[s + 4];
          dScl[p2] = src[s + 5]; dScl[p2 + 1] = src[s + 6];
          dUv[p4] = src[s + 7]; dUv[p4 + 1] = src[s + 8]; dUv[p4 + 2] = src[s + 9]; dUv[p4 + 3] = src[s + 10];
          nv++;
        }
        if (nv !== arrowNPrev) {
          arrowMesh.geometry.instanceCount = nv; arrowMesh.visible = nv > 0; arrowNPrev = nv;
          if (nv > 0) {
            ga.iPos.addUpdateRange(0, nv * 3); ga.iPos.needsUpdate = true;
            ga.iRot.addUpdateRange(0, nv * 2); ga.iRot.needsUpdate = true;
            ga.iScale.addUpdateRange(0, nv * 2); ga.iScale.needsUpdate = true;
            ga.iUvRect.addUpdateRange(0, nv * 4); ga.iUvRect.needsUpdate = true;
          }
        }
        shown = nv; if (nv > 0) gvis = 1;
      } else {
        arrowMesh.visible = false; arrowNPrev = -1;
      }
    }
    res.arrowsShown = shown; res.arrowsGroups = gvis;
  }

  function update(cam, dt) {
    if (!cam) return cull;
    cam.updateMatrixWorld();
    const view = cam.matrixWorldInverse.elements, proj = cam.projectionMatrix.elements;
    let same = _hasView;
    if (same) {
      for (let i = 0; i < 16; i++) if (view[i] !== _lastView[i] || proj[i] !== _lastView[16 + i]) { same = false; break; }
    }
    const ramping = lodOpt.lodRamp && frameLod < lodOpt.levelOfDetail;
    if (same) {
      if (!ramping && !(lodOpt.crossFade && _fadeActive)) return cull;
    } else {
      _hasView = true;
      for (let i = 0; i < 16; i++) { _lastView[i] = view[i]; _lastView[16 + i] = proj[i]; }
    }
    const t0 = typeof performance !== 'undefined' ? performance.now() : 0;
    if (ramping) frameLod = Math.min(lodOpt.levelOfDetail, frameLod + lodOpt.levelOfDetail * 0.01);
    _effectiveLod = cs2GetLevelOfDetail(frameLod, lodOpt.zoom);
    cs2LodParameters(_effectiveLod, (cam.fov || 60) * DEG2RAD, _lodParams);
    _camPos.setFromMatrixPosition(cam.matrixWorld);
    _cx = _camPos.x; _cy = _camPos.y; _cz = _camPos.z;
    cam.getWorldDirection(_camDir);
    _dx = _camDir.x; _dy = _camDir.y; _dz = _camDir.z;
    _fadeDelta = lodOpt.crossFade ? Math.min(255, Math.max(0, Math.round((dt > 0 ? dt : 1 / 60) * 1020))) : 255;
    _fadeActive = false;

    _m4.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    _frustum.setFromProjectionMatrix(_m4);
    const fr = _frustum.planes;
    for (let i = 0; i < 6; i++) {
      const q = fr[i];
      _planes[i * 4] = q.normal.x; _planes[i * 4 + 1] = q.normal.y; _planes[i * 4 + 2] = q.normal.z; _planes[i * 4 + 3] = q.constant;
    }
    const rG = { groups: 0, edges: 0, uploads: 0, tris: 0 }, rE = { groups: 0, edges: 0, uploads: 0, tris: 0 };
    if (group.visible) cullLayer(groundLayer, rG);
    else { rG.groups = 0; rG.edges = 0; rG.tris = 0; rG.uploads = 0; rG.frustumEdges = 0; rG.lodHidden = 0; rG.cellsIn = rG.cellsInt = rG.cellsOut = 0; rG.groupIn = rG.groupInt = rG.groupOut = 0; }
    if (elevLayer) {
      if (elevLayer.group.visible) cullLayer(elevLayer, rE);
      else { rE.groups = 0; rE.edges = 0; rE.tris = 0; rE.uploads = 0; rE.frustumEdges = 0; rE.lodHidden = 0; rE.cellsIn = rE.cellsInt = rE.cellsOut = 0; rE.groupIn = rE.groupInt = rE.groupOut = 0; }
    } else { rE.groups = rE.edges = rE.tris = rE.uploads = rE.frustumEdges = rE.lodHidden = 0; rE.cellsIn = rE.cellsInt = rE.cellsOut = rE.groupIn = rE.groupInt = rE.groupOut = 0; }
    cull.groups = rG.groups; cull.edges = rG.edges; cull.tris = rG.tris || 0;
    cull.elevGroups = rE.groups; cull.elevEdges = rE.edges; cull.elevTris = rE.tris || 0;
    cull.groundFrustum = rG.frustumEdges || 0; cull.elevFrustum = rE.frustumEdges || 0;
    cull.lodHidden = rG.lodHidden || 0; cull.elevLodHidden = rE.lodHidden || 0;
    cull.cellsIn = rG.cellsIn || 0; cull.cellsInt = rG.cellsInt || 0; cull.cellsOut = rG.cellsOut || 0;
    cull.elevCellsIn = rE.cellsIn || 0; cull.elevCellsInt = rE.cellsInt || 0; cull.elevCellsOut = rE.cellsOut || 0;
    cull.groupIn = rG.groupIn || 0; cull.groupInt = rG.groupInt || 0; cull.groupOut = rG.groupOut || 0;
    cull.elevGroupIn = rE.groupIn || 0; cull.elevGroupInt = rE.groupInt || 0; cull.elevGroupOut = rE.groupOut || 0;
    updateChunksAndArrows(cull, group.visible);
    cull.uploads = (rG.uploads || 0) + (rE.uploads || 0);
    cull.updates++;
    if (t0) cull.ms = +(performance.now() - t0).toFixed(3);
    return cull;
  }

  function setVisible(v) { group.visible = !!v; _hasView = false; return group.visible; }   /* 地面路网层（含路口/标线/箭头） */
  function setElevatedVisible(v) { if (elevLayer) elevLayer.group.visible = !!v; _hasView = false; return elevLayer ? elevLayer.group.visible : false; }
  function info() {
    return {
      visible: group.visible, edges: edges.count, prefabs: prefabTotal.size,
      variants: groundLayer.byPrefab.size, roadGroups: roadGroups.length,
      elevEdges: elevLayer ? elevLayer.edges.count : 0,
      elevVariants: elevLayer ? elevLayer.byPrefab.size : 0,
      elevRoadGroups: elevLayer ? elevLayer.groups.length : 0,
      elevVisible: elevLayer ? elevLayer.group.visible : false,
      groups: meshes.length,
      tris: meshTris, arrowsTris, arrowsShown: cull.arrowsShown, arrowsTotal, verts: meshVerts,
      lod: {
        levelOfDetail: lodOpt.levelOfDetail, zoom: lodOpt.zoom, frameLod, effective: _effectiveLod,
        crossFade: lodOpt.crossFade, lodRamp: lodOpt.lodRamp,
        minLodRange: [Math.min(...prefMinLod), Math.max(...prefMinLod)],
      },
      surfChunks: { size: CELL_SIZE, juncTotal: cull.juncChunksTotal, linesTotal: cull.linesChunksTotal, bytes: surfaceBytes },
      cull: {
        groups: cull.groups, edges: cull.edges, ms: cull.ms, uploads: cull.uploads, updates: cull.updates,
        elevGroups: cull.elevGroups, elevEdges: cull.elevEdges,
        tris: cull.tris, elevTris: cull.elevTris,
        groundFrustum: cull.groundFrustum, elevFrustum: cull.elevFrustum,
        lodHidden: cull.lodHidden, elevLodHidden: cull.elevLodHidden,
        cellsIn: cull.cellsIn, cellsInt: cull.cellsInt, cellsOut: cull.cellsOut,
        elevCellsIn: cull.elevCellsIn, elevCellsInt: cull.elevCellsInt, elevCellsOut: cull.elevCellsOut,
        groupIn: cull.groupIn, groupInt: cull.groupInt, groupOut: cull.groupOut,
        elevGroupIn: cull.elevGroupIn, elevGroupInt: cull.elevGroupInt, elevGroupOut: cull.elevGroupOut,
        juncChunks: cull.juncChunks, juncChunksTotal: cull.juncChunksTotal, juncTris: cull.juncTris, juncTrisTotal: cull.juncTrisTotal,
        linesChunks: cull.linesChunks, linesChunksTotal: cull.linesChunksTotal, linesTris: cull.linesTris, linesTrisTotal: cull.linesTrisTotal,
        arrowsShown: cull.arrowsShown, arrowsGroups: cull.arrowsGroups, arrowsTotal,
      },
      loadMs: pack.loadMs,
    };
  }
  /* 当前视锥内可见统计（必要时先按当前镜头重算裁剪） */
  function visibleCount(cam) {
    if (cam) update(cam);
    return {
      meshes: cull.groups, edges: cull.edges, elevMeshes: cull.elevGroups, elevEdges: cull.elevEdges,
      ms: cull.ms, uploads: cull.uploads,
      tris: cull.tris + cull.elevTris + cull.juncTris + cull.linesTris,
      juncChunks: cull.juncChunks, linesChunks: cull.linesChunks, arrowsShown: cull.arrowsShown,
      lodHidden: cull.lodHidden + cull.elevLodHidden,
    };
  }

  /* 供 __fc 调试/测试：手动设置 LOD 画质参数（不重建几何） */
  function setLodOptions(o = {}) {
    if (o.levelOfDetail !== undefined) { lodOpt.levelOfDetail = Math.max(0, +o.levelOfDetail || 0); frameLod = lodOpt.levelOfDetail; }
    if (o.zoom !== undefined) lodOpt.zoom = Math.max(0, +o.zoom || 0);
    if (o.crossFade !== undefined) lodOpt.crossFade = !!o.crossFade;
    _hasView = false;
  }

  return { group, elevGroup, meshes, roadGroups, elevRoadGroups: elevLayer ? elevLayer.groups : [], setVisible, setElevatedVisible, update, info, visibleCount, setLodOptions, materials: { asphalt: matAsphalt, parking: matParking } };
}