/**
 * cs2-terrain-world.js — `?cs2=1` 试验路线：CS2 原版地形 + 原版水域（第一版，只做地面二件套）
 *
 * 数据（data/cs2-terrain.json 描述）：
 *   · 地形：存档 TerrainSystem 原生 4096² 高度图（14.336 km，3.5 m/格），相对水面 404.88 为 0；
 *     解码：gunzip → 前一半低字节平面 + 后一半高字节平面 → 行内差分累加 → u16 → 米。
 *   · 水域：WaterSystem 原生 2048² float4（水深 + 流速）烘成 RGBA8：
 *     R,G = 水深 u16（0..depthMax），B,A = 流速 X,Z（±flowMax，偏置 128）。
 *   · 贴图：Blob_Environment.cok 原版温带 Grass/Dirt/Rock/Sand BaseColor + Normal。
 *
 * 地形画法（方案 A · WebGL2 单 DC GPU clipmap）：
 *   · 不再按 448 m 切块/建缓存/流式加载；整张地形是一个相机居中的 8 级同心方形网格（每边每级 16 格，
 *     共 257×257 顶点 / 131,072 三角），**一次 draw call 画完**。
 *   · 顶点着色器直接采样 4 级高度图片级联（4096/2048/1024/512，对应 3.5/7/14/28 m，2×2 平均，同 CS2 DownsampleHeightmapJob），
 *     按每顶点步长选级，世界坐标定位、按高度场求法线。注意：疏密是固定世界距离口径，CS2 是屏幕像素口径
 *     （高画质 patch ≈ 12 px 宽，targetPatchSize 单位为像素），这是方案 A 的既定差异，见文档 13.7。
 *   · 镜头移动只更新 uCenter，不重建几何、无 CPU 分块更新、无弹块/接缝；飞高时远处自然变粗。
 *   · 地表：shader 内 4 层原版贴图混合（草地打底，坡度→泥土/岩石，高处→岩石，水边→沙，水下→沙），原版法线贴图。
 *   · 不加距离雾（CS2 地形本身不做这段距离雾化）。
 *
 * 光照/天空与现有路线同源（road-structs-3d 的昼夜公式）；水是固定水位平面 y=0 + 水深/流速图驱动的浅深、岸线泡沫、流速条纹、fresnel。
 */
import * as THREE from '../vendor/three.module.js';

const SUN_INTENSITY = 4.2, HEMI_INTENSITY = 0.42, AMB_INTENSITY = 0.03;
const SKY_HOZ_DAY = new THREE.Color(0xcddcea), SKY_HOZ_NIGHT = new THREE.Color(0x1c2940);
const SKY_ZEN_DAY = new THREE.Color(0x4d82c4), SKY_ZEN_NIGHT = new THREE.Color(0x050912);

/* ============================================================ 地形 shader */

const TERRAIN_VERT = /* glsl */`
precision highp float;
precision highp int;
uniform highp usampler2D uH0, uH1, uH2, uH3;   /* 4096 / 2048 / 1024 / 512 高度级联（R16UI 原始 u16） */
uniform float uN;                              /* 原始高度图边长 4096 */
uniform float uHalf, uSpan, uCell, uMinH, uRangeH;
uniform vec2 uCenter;                          /* 相机 XZ（每帧更新，网格跟着镜头走） */
attribute float aStep;                         /* 该顶点所在环的格距（米） */
varying vec3 vWorld;
varying vec3 vN;

float uRaw(highp usampler2D tex, ivec2 p, int size) {
  p = clamp(p, ivec2(0), ivec2(size - 1));
  return float(texelFetch(tex, p, 0).r);
}
float bilinearU(highp usampler2D tex, int size, vec2 w) {
  float s = float(size);
  vec2 f = (w + uHalf) / uSpan * s - 0.5;
  ivec2 i0 = ivec2(floor(f));
  vec2 t = fract(f);
  float a = uRaw(tex, i0, size);
  float b = uRaw(tex, i0 + ivec2(1, 0), size);
  float c = uRaw(tex, i0 + ivec2(0, 1), size);
  float d = uRaw(tex, i0 + ivec2(1, 1), size);
  return mix(mix(a, b, t.x), mix(c, d, t.x), t.y);
}
float heightAt(vec2 w, float step) {
  float ratio = step / uCell;
  float raw;
  if (ratio < 1.5) raw = bilinearU(uH0, int(uN), w);
  else if (ratio < 3.0) raw = bilinearU(uH1, int(uN) / 2, w);
  else if (ratio < 6.0) raw = bilinearU(uH2, int(uN) / 4, w);
  else raw = bilinearU(uH3, int(uN) / 8, w);
  float h = uMinH + (raw / 65535.0) * uRangeH;
  if (abs(w.x) > uHalf || abs(w.y) > uHalf) h = min(h, -60.0);   /* 地图外沉到水面以下 */
  return h;
}
void main() {
  vec2 w = uCenter + position.xz;
  float h = heightAt(w, aStep);
  float d = max(aStep, 0.5);
  float hL = heightAt(w - vec2(d, 0.0), aStep);
  float hR = heightAt(w + vec2(d, 0.0), aStep);
  float hF = heightAt(w - vec2(0.0, d), aStep);
  float hB = heightAt(w + vec2(0.0, d), aStep);
  vec3 N = normalize(vec3(hL - hR, 2.0 * d, hF - hB));
  vec3 wp = vec3(w.x, h, w.y);
  vWorld = wp; vN = N;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}`;

const TERRAIN_FRAG = /* glsl */`
precision highp float;
uniform sampler2D uGrass, uDirt, uRock, uSand;
uniform sampler2D uGrassN, uDirtN, uRockN, uSandN;
uniform sampler2D uRoadSdf;      /* 路网走廊 SDF（R16F：>0 在路网覆盖内；CS2 语义 = 路网几何即地表，地形在此裁剪） */
uniform float uRoadCut;          /* 1 = 开启路网走廊裁剪（随路网图层开关） */
uniform float uHalf, uSpan;
uniform vec3 uSunDir, uSunColor, uHemiSky, uHemiGnd, uAmb;
varying vec3 vWorld;
varying vec3 vN;
float h21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h21(i), h21(i + vec2(1.0, 0.0)), f.x), mix(h21(i + vec2(0.0, 1.0)), h21(i + vec2(1.0, 1.0)), f.x), f.y);
}
void main() {
  vec3 Ng = normalize(vN);
  vec2 w = vWorld.xz;
  if (uRoadCut > 0.5) {
    float sd = texture2D(uRoadSdf, (w + uHalf) / uSpan).r;
    if (sd > 0.0) discard;   /* 路网覆盖区（含路缘外沿以内）不画地形，由积木路面充当该处地表 */
  }
  float h = vWorld.y;
  float steep = 1.0 - clamp(Ng.y, 0.0, 1.0);
  float patchA = vnoise(w * 0.0085) * 0.62 + vnoise(w * 0.031) * 0.38;
  float patchB = vnoise(w * 0.047 + 17.3) * 0.55 + vnoise(w * 0.170) * 0.45;

  /* 权重：沙（水边/水下）> 岩（陡坡/高处）> 土（中坡/平地上的裸土斑）> 草（打底） */
  float wSand = smoothstep(2.2, 0.25, h + (patchA - 0.5) * 1.6);
  wSand = max(wSand, smoothstep(0.2, -2.5, h));
  float wRock = smoothstep(0.175, 0.36, steep + (patchB - 0.5) * 0.07);
  wRock = max(wRock, smoothstep(150.0, 275.0, h + (patchA - 0.5) * 85.0) * 0.9);
  float wDirt = smoothstep(0.075, 0.21, steep + (patchB - 0.5) * 0.06) * 0.85;
  float bare = smoothstep(0.66, 0.84, vnoise(w * 0.021 + 4.2) * 0.7 + vnoise(w * 0.083 + 9.1) * 0.3);
  bare *= 0.62 + 0.38 * vnoise(w * 0.31 + 2.7);
  wDirt = max(wDirt, bare * 0.36 * smoothstep(4.0, 22.0, h));
  wSand = clamp(wSand, 0.0, 1.0);
  wRock = clamp(wRock, 0.0, 1.0) * (1.0 - wSand);
  wDirt = clamp(wDirt, 0.0, 1.0) * (1.0 - wSand) * (1.0 - wRock * 0.85);
  float wGrass = clamp(1.0 - wSand - wRock - wDirt, 0.0, 1.0);
  float sum = max(wGrass + wDirt + wRock + wSand, 1e-4);
  wGrass /= sum; wDirt /= sum; wRock /= sum; wSand /= sum;

  /* 原版 BaseColor（各层按不同米数平铺；贴图原图偏暗，乘回游戏里的亮度） */
  vec3 cGrass = texture2D(uGrass, w * 0.070).rgb * vec3(2.55, 2.95, 2.25);
  vec3 cDirt  = texture2D(uDirt,  w * 0.090).rgb * vec3(1.35, 1.28, 1.18);
  vec3 cRock  = texture2D(uRock,  w * 0.050).rgb * vec3(1.30, 1.28, 1.25);
  vec3 cSand  = texture2D(uSand,  w * 0.085).rgb * vec3(1.18, 1.14, 1.02);
  vec3 albedo = cGrass * wGrass + cDirt * wDirt + cRock * wRock + cSand * wSand;

  /* 原版 Normal */
  vec3 nG = texture2D(uGrassN, w * 0.070).xyz * 2.0 - 1.0;
  vec3 nD = texture2D(uDirtN,  w * 0.090).xyz * 2.0 - 1.0;
  vec3 nR = texture2D(uRockN,  w * 0.050).xyz * 2.0 - 1.0;
  vec3 nS = texture2D(uSandN,  w * 0.085).xyz * 2.0 - 1.0;
  vec3 nmap = normalize(nG * wGrass + nD * wDirt + nR * wRock + nS * wSand);
  vec3 T = normalize(cross(Ng, vec3(0.0, 0.0, 1.0)));
  vec3 B = cross(T, Ng);
  vec3 N = normalize(Ng + (T * nmap.x + B * nmap.y) * 1.35);

  /* 光照：太阳 + 半球 + 环境（与 RAY / 光栅同公式）；不加自创距离雾 */
  float ndl = max(dot(N, uSunDir), 0.0);
  vec3 hemi = mix(uHemiGnd, uHemiSky, N.y * 0.5 + 0.5);
  vec3 lit = albedo * (hemi + uAmb + uSunColor * ndl);
  gl_FragColor = vec4(lit, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

/* ============================================================ 天空 / 水面 shader */

const SKY_VERT = /* glsl */`
varying vec3 vDir;
void main() {
  vDir = position;
  vec4 wp = modelMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;

const SKY_FRAG = /* glsl */`
precision highp float;
uniform vec3 uSkyHorizon;
uniform vec3 uSkyZenith;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uTime;
varying vec3 vDir;
float h21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h21(i), h21(i + vec2(1.0, 0.0)), f.x), mix(h21(i + vec2(0.0, 1.0)), h21(i + vec2(1.0, 1.0)), f.x), f.y);
}
void main() {
  vec3 rd = normalize(vDir);
  float h = clamp(rd.y, 0.0, 1.0);
  vec3 c = mix(uSkyHorizon, uSkyZenith, pow(h, 0.55));
  if (rd.y > 0.015) {
    vec2 uv = rd.xz / (rd.y + 0.12);
    float n = vnoise(uv * 1.35 + vec2(uTime * 0.004, 0.0)) * 0.62
            + vnoise(uv * 2.9 - vec2(0.0, uTime * 0.006)) * 0.38;
    float cloud = smoothstep(0.58, 0.86, n) * smoothstep(0.015, 0.18, rd.y);
    c = mix(c, vec3(0.82, 0.86, 0.92), cloud * 0.42);
  }
  float sd = max(dot(rd, uSunDir), 0.0);
  c += uSunColor * (pow(sd, 1200.0) * 3.0 + pow(sd, 30.0) * 0.06);
  if (rd.y < 0.0) c = mix(uSkyHorizon, uSkyHorizon * vec3(0.72, 0.80, 0.88), clamp(-rd.y * 3.0, 0.0, 1.0));
  gl_FragColor = vec4(c, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const WATER_VERT = /* glsl */`
varying vec3 vWorld;
varying vec2 vUv;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorld = wp.xyz;
  vUv = uv;
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;

const WATER_FRAG = /* glsl */`
precision highp float;
uniform sampler2D uWaterTex;
uniform float uDepthMax, uFlowMax, uSpan, uTime;
uniform vec3 uSkyHorizon, uSkyZenith, uSunDir, uSunColor, uHemiSky, uHemiGnd, uAmb;
varying vec3 vWorld;
varying vec2 vUv;
float h21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(h21(i), h21(i + vec2(1.0, 0.0)), f.x), mix(h21(i + vec2(0.0, 1.0)), h21(i + vec2(1.0, 1.0)), f.x), f.y);
}
vec3 skyColor(vec3 rd) {
  float h = clamp(rd.y, 0.0, 1.0);
  vec3 c = mix(uSkyHorizon, uSkyZenith, pow(h, 0.55));
  float sd = max(dot(rd, uSunDir), 0.0);
  c += uSunColor * (pow(sd, 1200.0) * 3.0 + pow(sd, 30.0) * 0.06);
  if (rd.y < 0.0) c = mix(uSkyHorizon, uSkyHorizon * vec3(0.72, 0.80, 0.88), clamp(-rd.y * 3.0, 0.0, 1.0));
  return c;
}
void main() {
  /* 地图外（uSpan 范围以外）当整片深水 */
  vec2 wuv = vWorld.xz / uSpan + 0.5;
  float inside = step(0.0, min(min(wuv.x, 1.0 - wuv.x), min(wuv.y, 1.0 - wuv.y)));
  vec4 wd = texture2D(uWaterTex, clamp(wuv, 0.0, 1.0));
  float depth = (wd.r + wd.g * 256.0) * (255.0 / 65535.0) * uDepthMax;
  vec2 flow = (wd.ba * 2.0 - 1.0) * uFlowMax;
  depth = mix(60.0, depth, inside);
  flow *= inside;
  if (depth < 0.08) discard;

  vec3 toP = vWorld - cameraPosition;
  float dist = length(toP);
  vec3 rd = toP / max(dist, 1e-4);
  float t = uTime;
  vec2 q = vWorld.xz + flow * (t * 0.9);   /* 流速把波纹朝流向推 */
  /* 多尺度噪声高度场求梯度当法线（比方向正弦少规则格纹）；按距离/水深衰减防闪烁 */
  float att = 1.0 / (1.0 + dist * 0.0011);
  float waveAmp = mix(0.45, 1.0, smoothstep(0.2, 5.0, depth));
  float h0 = vnoise(q * 0.045 + vec2(t * 0.030, -t * 0.018)) * 0.60
           + vnoise(q * 0.110 + vec2(-t * 0.050, t * 0.040)) * 0.28
           + vnoise(q * 0.270 + vec2(t * 0.090, t * 0.060)) * 0.12;
  vec2 e = vec2(1.2, 0.0);
  float hx = vnoise((q + e.xy) * 0.045 + vec2(t * 0.030, -t * 0.018)) * 0.60
           + vnoise((q + e.xy) * 0.110 + vec2(-t * 0.050, t * 0.040)) * 0.28
           + vnoise((q + e.xy) * 0.270 + vec2(t * 0.090, t * 0.060)) * 0.12;
  float hz = vnoise((q + e.yx) * 0.045 + vec2(t * 0.030, -t * 0.018)) * 0.60
           + vnoise((q + e.yx) * 0.110 + vec2(-t * 0.050, t * 0.040)) * 0.28
           + vnoise((q + e.yx) * 0.270 + vec2(t * 0.090, t * 0.060)) * 0.12;
  vec3 N = normalize(vec3((h0 - hx) * 2.1 * waveAmp * att, 1.0, (h0 - hz) * 2.1 * waveAmp * att));
  float ndv = clamp(dot(-rd, N), 0.0, 1.0);
  float fres = 0.025 + 0.975 * pow(1.0 - ndv, 5.0);
  vec3 R = reflect(rd, N);
  if (R.y < 0.02) R.y = 0.02;
  vec3 sky = skyColor(normalize(R));

  /* 水体颜色：浅水偏青绿透底、深水墨蓝；受太阳/半球照度影响 */
  float deepT = smoothstep(1.5, 32.0, depth);
  vec3 cShallow = vec3(0.060, 0.185, 0.170);
  vec3 cDeep = vec3(0.006, 0.036, 0.058);
  vec3 body = mix(cShallow, cDeep, deepT);
  vec3 ambL = uSunColor * max(uSunDir.y, 0.0) + uHemiSky * 0.85 + uAmb;
  vec3 col = mix(body * ambL * 1.35, sky, clamp(0.05 + fres * 0.90, 0.0, 1.0));
  col += uSunColor * pow(max(dot(normalize(R), uSunDir), 0.0), 180.0) * 0.85;

  /* 岸线泡沫：只在 0.08~1.0 m 的浅水带，噪声成片；流速大的地方加白水条纹 */
  float foamBand = smoothstep(1.0, 0.14, depth) * smoothstep(0.06, 0.30, depth);
  float fn = vnoise(q * 0.24 + vec2(t * 0.14, -t * 0.10)) * 0.68 + vnoise(q * 0.72 - vec2(t * 0.22, t * 0.15)) * 0.32;
  float foam = smoothstep(0.46, 0.86, foamBand * (0.32 + fn * 0.95));
  col = mix(col, vec3(0.74, 0.80, 0.82), clamp(foam, 0.0, 1.0) * 0.62);
  float flowSp = length(flow);
  float streak = smoothstep(0.62, 0.95, vnoise(q * 0.16 + vec2(t * 0.2, -t * 0.15)));
  col = mix(col, vec3(0.72, 0.80, 0.82), smoothstep(0.05, 0.9, flowSp) * streak * 0.32 * inside);

  float alpha = clamp(mix(0.42, 0.94, deepT) + fres * 0.28 + foam * 0.25, 0.0, 1.0);
  alpha *= smoothstep(0.05, 0.32, depth);
  gl_FragColor = vec4(col, alpha);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

/* ============================================================ 数据加载 */

async function gunzipToArrayBuffer(res) {
  const b = await res.arrayBuffer();
  if (typeof DecompressionStream === 'undefined') return b;
  return await new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
}

export async function loadCs2TerrainPack(base = './data/', opts = {}) {
  const t0 = performance.now();
  const metaRes = await fetch(base + 'cs2-terrain.json');
  if (!metaRes.ok) throw new Error(`读不到 ${base}cs2-terrain.json（${metaRes.status}）`);
  const meta = await metaRes.json();
  const n = meta.n | 0, half = +meta.half, span = +meta.span || half * 2, cell = +meta.cell || span / n;
  const [terrGzRes, waterGzRes] = await Promise.all([
    fetch(base + 'cs2-terrain.bin.gz'), fetch(base + meta.water.file || 'cs2-water.bin.gz'),
  ]);
  if (!terrGzRes.ok) throw new Error(`读不到 ${base}cs2-terrain.bin.gz（${terrGzRes.status}）`);
  if (!waterGzRes.ok) throw new Error(`读不到 ${base}${meta.water.file}（${waterGzRes.status}）`);
  const [terrRaw, waterRaw] = await Promise.all([gunzipToArrayBuffer(terrGzRes), gunzipToArrayBuffer(waterGzRes)]);

  /* 地形解码：u16 行内差分（低字节平面 + 高字节平面） */
  const nn = n * n;
  const bytes = new Uint8Array(terrRaw);
  if (bytes.length !== nn * 2) throw new Error(`cs2-terrain.bin.gz 解压长度不对：${bytes.length} ≠ ${nn * 2}`);
  const H = new Float32Array(nn);
  const raw0 = new Uint16Array(nn);
  const mn = +meta.min, sc = ((+meta.max) - mn) / 65535;
  for (let iz = 0; iz < n; iz++) {
    let row = iz * n, prev = 0;
    for (let ix = 0; ix < n; ix++) {
      const i = row + ix;
      const d = bytes[i] | (bytes[nn + i] << 8);
      prev = (prev + d) & 65535;
      raw0[i] = prev;
      H[i] = mn + prev * sc;
    }
  }
  /* 4 级高度图级联：4096 / 2048 / 1024 / 512（同一世界范围，值保持 u16 原始线性高度） */
  const heightData = [raw0];
  for (let l = 1; l < 4; l++) {
    const sn = n >> (l - 1), dn = sn >> 1, src = heightData[l - 1], dst = new Uint16Array(dn * dn);
    for (let iz = 0; iz < dn; iz++) {
      const r0 = (iz * 2) * sn, r1 = r0 + sn, o = iz * dn;
      for (let ix = 0; ix < dn; ix++) {
        const x = ix * 2;
        dst[o + ix] = (src[r0 + x] + src[r0 + x + 1] + src[r1 + x] + src[r1 + x + 1] + 2) >> 2;
      }
    }
    heightData.push(dst);
  }
  const heightTextures = heightData.map((arr, l) => {
    const sz = n >> l;
    const t = new THREE.DataTexture(arr, sz, sz, THREE.RedIntegerFormat, THREE.UnsignedShortType);
    t.minFilter = t.magFilter = THREE.NearestFilter;
    t.wrapS = t.wrapT = THREE.ClampToEdgeWrapping;
    t.generateMipmaps = false;
    t.name = `cs2-height-L${l}-${sz}`;
    t.needsUpdate = true;
    return t;
  });
  const heightAt = (x, z) => {
    let fx = (x + half) / cell - 0.5, fz = (z + half) / cell - 0.5;
    if (fx < 0) fx = 0; else if (fx > n - 1) fx = n - 1;
    if (fz < 0) fz = 0; else if (fz > n - 1) fz = n - 1;
    const ix = fx | 0, iz = fz | 0;
    const ix1 = ix + 1 < n ? ix + 1 : n - 1, iz1 = iz + 1 < n ? iz + 1 : n - 1;
    const tx = fx - ix, tz = fz - iz;
    const a = H[iz * n + ix], b = H[iz * n + ix1], c = H[iz1 * n + ix], d = H[iz1 * n + ix1];
    return (a + (b - a) * tx) * (1 - tz) + (c + (d - c) * tx) * tz;
  };

  /* 水域：2048² RGBA8 → DataTexture（R,G=水深 u16；B,A=流速） */
  const wm = meta.water, wn = wm.n | 0;
  const wdata = new Uint8Array(waterRaw);
  if (wdata.length !== wn * wn * 4) throw new Error(`cs2-water.bin.gz 解压长度不对：${wdata.length} ≠ ${wn * wn * 4}`);
  const waterTex = new THREE.DataTexture(wdata, wn, wn, THREE.RGBAFormat, THREE.UnsignedByteType);
  waterTex.minFilter = THREE.LinearFilter; waterTex.magFilter = THREE.LinearFilter;
  waterTex.wrapS = waterTex.wrapT = THREE.ClampToEdgeWrapping;
  waterTex.generateMipmaps = false; waterTex.needsUpdate = true;

  /* 原版地表贴图（草/土/岩/沙 BaseColor + Normal） */
  const tl = new THREE.TextureLoader();
  const texBase = base + 'cs2-tex/';
  const maxAniso = Math.max(1, Math.min(8, opts.maxAnisotropy || 4));
  const loadTex = async (url, srgb) => {
    const t = await tl.loadAsync(url);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter;
    t.anisotropy = maxAniso;
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.needsUpdate = true;
    return t;
  };
  const keys = ['grass', 'dirt', 'rock', 'sand'];
  const [tG, tD, tR, tS, nG, nD, nR, nS] = await Promise.all([
    loadTex(texBase + 'grass_color.jpg', true), loadTex(texBase + 'dirt_color.jpg', true),
    loadTex(texBase + 'rock_color.jpg', true), loadTex(texBase + 'sand_color.jpg', true),
    loadTex(texBase + 'grass_normal.jpg', false), loadTex(texBase + 'dirt_normal.jpg', false),
    loadTex(texBase + 'rock_normal.jpg', false), loadTex(texBase + 'sand_normal.jpg', false),
  ]);
  const textures = { uGrass: tG, uDirt: tD, uRock: tR, uSand: tS, uGrassN: nG, uDirtN: nD, uRockN: nR, uSandN: nS };
  if (opts.deferWaterDelete) { /* 保留引用，DataTexture 由 pack 持有 */ }
  return {
    meta, n, half, span, cell, H, heightAt, heightTextures, water: { data: wdata, tex: waterTex, meta: wm }, textures, keys,
    bytes: bytes.length + wdata.length,
    loadMs: +(performance.now() - t0).toFixed(1),
  };
}


/* ============================================================ 世界（单 DC GPU clipmap 地形 + 水 + 天空） */

/* 方案 A：单张相机居中的 8 级同心方形网格（每边每级 16 格，257×257 顶点），1 个 Mesh = 1 DC。
   不再做 448 m 分块、LOD 缓存、视锥分块剔除；镜头移动只更新 uCenter uniform，顶点着色器直接采高度级联。 */
const CLIP_LEVELS = 8;
const CLIP_CELLS = 16;

function buildClipmapGeometry(half) {
  const L = CLIP_LEVELS, C = CLIP_CELLS, M = 2 * L * C + 1, mid = L * C;
  const s0 = half / (C * (Math.pow(2, L) - 1));   // 最内环格距（米）；8 级刚好铺满 ±half
  const offs = new Float32Array(M), steps = new Float32Array(M);
  offs[mid] = 0; steps[mid] = s0;
  let start = 0, p = 0;
  for (let k = 0; k < L; k++) {
    const step = s0 * Math.pow(2, k);
    for (let j = 1; j <= C; j++) {
      const o = start + j * step;
      offs[mid + 1 + p] = o; steps[mid + 1 + p] = step;
      offs[mid - 1 - p] = -o; steps[mid - 1 - p] = step;
      p++;
    }
    start += C * step;
  }
  const V = M * M;
  const pos = new Float32Array(V * 3), stepAttr = new Float32Array(V);
  for (let iz = 0; iz < M; iz++) {
    const z = offs[iz], sz = steps[iz];
    for (let ix = 0; ix < M; ix++) {
      const k = iz * M + ix;
      pos[k * 3] = offs[ix]; pos[k * 3 + 1] = 0; pos[k * 3 + 2] = z;
      stepAttr[k] = Math.max(sz, steps[ix]);
    }
  }
  const tris = (M - 1) * (M - 1) * 2;
  const idx = new Uint32Array(tris * 3);
  let q = 0;
  for (let iz = 0; iz < M - 1; iz++) {
    for (let ix = 0; ix < M - 1; ix++) {
      const a = iz * M + ix, b = a + 1, c = a + M, d = c + 1;
      idx[q++] = a; idx[q++] = c; idx[q++] = b;
      idx[q++] = b; idx[q++] = c; idx[q++] = d;
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('aStep', new THREE.BufferAttribute(stepAttr, 1));
  g.setIndex(new THREE.BufferAttribute(idx, 1));
  g.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 0, 0), half + 400);
  g.userData = {
    tris, verts: V, axis: M, levels: L, cells: C,
    nearStep: s0, farStep: s0 * Math.pow(2, L - 1),
  };
  return g;
}

export function createCs2TerrainWorld(renderer, camera, pack, opts = {}) {
  const meta = pack.meta, half = pack.half, span = pack.span, cell = pack.cell;
  const wm = meta.water;

  const scene = new THREE.Scene();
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

  /* ---------- 天空 ---------- */
  const skyMat = new THREE.ShaderMaterial({
    vertexShader: SKY_VERT, fragmentShader: SKY_FRAG,
    uniforms: {
      uSkyHorizon: light.uSkyHorizon, uSkyZenith: light.uSkyZenith,
      uSunDir: light.uSunDir, uSunColor: light.uSunColor,
      uTime: { value: 0 },
    },
    side: THREE.BackSide, depthWrite: false, depthTest: false,
  });
  const sky = new THREE.Mesh(new THREE.SphereGeometry(4800, 32, 18), skyMat);
  sky.frustumCulled = false; sky.renderOrder = -1000; sky.name = 'cs2-sky';
  scene.add(sky);

  /* ---------- 水面 ---------- */
  const waterMat = new THREE.ShaderMaterial({
    vertexShader: WATER_VERT, fragmentShader: WATER_FRAG,
    uniforms: {
      uWaterTex: { value: pack.water.tex },
      uDepthMax: { value: +wm.depthMax }, uFlowMax: { value: +wm.flowMax }, uSpan: { value: span },
      uTime: { value: 0 },
      uSkyHorizon: light.uSkyHorizon, uSkyZenith: light.uSkyZenith,
      uSunDir: light.uSunDir, uSunColor: light.uSunColor,
      uHemiSky: light.uHemiSky, uHemiGnd: light.uHemiGnd, uAmb: light.uAmb,
    },
    transparent: true, depthWrite: false, side: THREE.DoubleSide,
  });
  const W = 40000;
  const wGeo = new THREE.BufferGeometry();
  wGeo.setAttribute('position', new THREE.Float32BufferAttribute([-W, 0, -W, W, 0, -W, W, 0, W, -W, 0, W], 3));
  wGeo.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2));
  wGeo.setIndex([0, 2, 1, 0, 3, 2]);
  const water = new THREE.Mesh(wGeo, waterMat);
  water.frustumCulled = false; water.renderOrder = 4; water.name = 'cs2-water';
  scene.add(water);

  /* ---------- 地形：一张连续 GPU clipmap（1 Mesh / 1 DC） ---------- */
  const texUniforms = {};
  for (const k of Object.keys(pack.textures)) texUniforms[k] = { value: pack.textures[k] };
  const terrainGeo = buildClipmapGeometry(half);
  const uCenter = new THREE.Vector2(camera.position.x || 0, camera.position.z || 0);
  /* 路网走廊 SDF 占位 1×1（0 = 走廊外），等路网包加载完由 setRoadMask 换真图 */
  const dummySdf = new THREE.DataTexture(new Uint16Array([0]), 1, 1, THREE.RedFormat, THREE.HalfFloatType);
  dummySdf.minFilter = THREE.LinearFilter; dummySdf.magFilter = THREE.LinearFilter;
  dummySdf.needsUpdate = true;
  const terrainMat = new THREE.ShaderMaterial({
    vertexShader: TERRAIN_VERT, fragmentShader: TERRAIN_FRAG,
    uniforms: {
      ...texUniforms,
      uRoadSdf: { value: dummySdf }, uRoadCut: { value: 0 },
      uH0: { value: pack.heightTextures[0] }, uH1: { value: pack.heightTextures[1] },
      uH2: { value: pack.heightTextures[2] }, uH3: { value: pack.heightTextures[3] },
      uN: { value: pack.n }, uHalf: { value: half }, uSpan: { value: span }, uCell: { value: cell },
      uMinH: { value: +meta.min }, uRangeH: { value: (+meta.max) - (+meta.min) },
      uCenter: { value: uCenter },
      uSunDir: light.uSunDir, uSunColor: light.uSunColor,
      uHemiSky: light.uHemiSky, uHemiGnd: light.uHemiGnd, uAmb: light.uAmb,
    },
    side: THREE.DoubleSide,
  });
  const terrainMesh = new THREE.Mesh(terrainGeo, terrainMat);
  terrainMesh.name = 'cs2-terrain-clipmap';
  terrainMesh.frustumCulled = false;
  terrainMesh.matrixAutoUpdate = false;
  scene.add(terrainMesh);
  const terrainGroup = terrainMesh;   /* 兼容旧引用名：现在地形只有一个对象 */
  const stats = { ...terrainGeo.userData, updateMs: 0 };

  /* ---------- 昼夜光照（与 road-structs-3d 同公式） ---------- */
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
  setHour(11.0);

  const layers = { ground: true, water: true };
  function setLayer(name, on) {
    if (name === 'ground') terrainMesh.visible = !!on;
    else if (name === 'water') water.visible = !!on;
    return layers[name] !== undefined ? layers[name] : true;
  }
  /* 路网走廊裁剪：换成真实 SDF 贴图 / 开关（关掉时地形完整不挖洞，和没接路网前一致） */
  function setRoadMask(tex) {
    if (!tex) return;
    terrainMat.uniforms.uRoadSdf.value = tex;
    terrainMat.needsUpdate = true;
  }
  function setRoadCut(on) {
    terrainMat.uniforms.uRoadCut.value = on ? 1 : 0;
    return !!on;
  }

  const lastDraw = { calls: 0, tris: 0 };
  let time = 0;

  function prewarm(cam) {
    if (!cam) return;
    uCenter.set(cam.position.x, cam.position.z);
  }

  function render(rd, cam, dt) {
    time += dt || 0.016;
    cam.updateMatrixWorld();
    uCenter.set(cam.position.x, cam.position.z);   /* 唯一每帧更新：网格中心跟随镜头 XZ */
    sky.position.copy(cam.position);
    skyMat.uniforms.uTime.value = time;
    waterMat.uniforms.uTime.value = time;
    light.uCamPos.value.copy(cam.position);

    const prevRT = rd.getRenderTarget();
    const prevAuto = rd.autoClear;
    rd.setRenderTarget(null);
    rd.autoClear = true;
    const c0 = rd.info.render.calls, t0 = rd.info.render.triangles;
    rd.render(scene, cam);
    lastDraw.calls = rd.info.render.calls - c0;
    lastDraw.tris = rd.info.render.triangles - t0;
    rd.autoClear = prevAuto;
    rd.setRenderTarget(prevRT);
    return lastDraw;
  }

  function info() {
    return {
      calls: lastDraw.calls, tris: lastDraw.tris,
      terrainMeshes: terrainMesh.visible ? 1 : 0,
      terrainTris: terrainMesh.visible ? stats.tris : 0,
      terrainVerts: stats.verts,
      clipLevels: stats.levels, clipCells: stats.cells, clipAxis: stats.axis,
      nearStep: stats.nearStep, farStep: stats.farStep, cascades: 4,
      updateMs: 0, ground: terrainMesh.visible, water: water.visible,
    };
  }

  return {
    scene, light, sky, water, terrainGroup, terrain: terrainMesh, render, setHour, setLayer, prewarm,
    setRoadMask, setRoadCut, roadCutOn: () => terrainMat.uniforms.uRoadCut.value > 0.5,
    info, lastDraw, heightAt: pack.heightAt, pack, stats,
  };
}