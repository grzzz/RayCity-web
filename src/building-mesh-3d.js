/**
 * building-mesh-3d.js — 沿街建筑数据（skyline-buildings.bin：每栋 9 个 Float32）→ 分块 InstancedMesh
 *
 * 按种子 / 高度分三种体量：平顶方楼、坡屋顶民居、带退台的高层；每种几何共用一份程序立面 shader：
 * 窗格 / 窗框 / 底层店面 + 灯箱 + 遮阳篷 / 楼层线 / 阳台 / 屋面瓦，窗玻璃按解析天空做菲涅尔反射。
 * 光照参数共享 road-structs setHour 同步的 RAY 同款 uniform；颜色空间由 shader 末尾的 tonemapping/colorspace 块适配
 * （进 overlay RT 时是线性直通，纯光栅直出时自动转 sRGB）。
 */
import * as THREE from '../vendor/three.module.js';

const TILE = 3584;

const VERT = /* glsl */`
attribute float aSeed;
attribute float aKind;
varying vec3 vN;
varying vec3 vUnit;
varying vec3 vDim;
varying float vSeed;
varying float vKind;
varying vec3 vWorld;
void main() {
  vUnit = position;
  vSeed = aSeed;
  vKind = aKind;
  vec3 sc = vec3(length(instanceMatrix[0].xyz), length(instanceMatrix[1].xyz), length(instanceMatrix[2].xyz));
  vDim = sc;
  mat4 im = modelMatrix * instanceMatrix;
  vec4 wp = im * vec4(position, 1.0);
  vWorld = wp.xyz;
  vN = normalize(mat3(im) * (normal / (sc + 1e-4)));
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;

const FRAG = /* glsl */`
precision highp float;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uHemiSky;
uniform vec3 uHemiGnd;
uniform vec3 uAmb;
uniform vec3 uCamPos;
uniform vec3 uSkyHorizon;
uniform vec3 uSkyZenith;
uniform float uTime;
varying vec3 vN;
varying vec3 vUnit;
varying vec3 vDim;
varying float vSeed;
varying float vKind;
varying vec3 vWorld;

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
vec3 palette(float s, float tall, float kind) {
  vec3 c;
  if (kind > 0.5 && kind < 1.5) {
    /* 坡屋顶民居：米白 / 暖砂 / 灰蓝 / 砖红 / 浅绿 */
    if (s < 0.20) c = vec3(0.66, 0.61, 0.50);
    else if (s < 0.38) c = vec3(0.58, 0.47, 0.35);
    else if (s < 0.55) c = vec3(0.54, 0.55, 0.53);
    else if (s < 0.74) c = vec3(0.52, 0.32, 0.24);
    else if (s < 0.88) c = vec3(0.44, 0.49, 0.44);
    else c = vec3(0.64, 0.57, 0.44);
    return c;
  }
  if (tall > 0.5) {
    /* 高层：玻璃幕墙偏冷灰蓝，少量暖砂岩 */
    if (s < 0.30) c = vec3(0.30, 0.35, 0.40);
    else if (s < 0.55) c = vec3(0.38, 0.40, 0.42);
    else if (s < 0.75) c = vec3(0.46, 0.44, 0.39);
    else if (s < 0.90) c = vec3(0.35, 0.39, 0.42);
    else c = vec3(0.52, 0.47, 0.40);
    return c;
  }
  if (s < 0.14) c = vec3(0.62, 0.55, 0.44);
  else if (s < 0.28) c = vec3(0.47, 0.27, 0.20);
  else if (s < 0.44) c = vec3(0.53, 0.53, 0.51);
  else if (s < 0.58) c = vec3(0.64, 0.58, 0.47);
  else if (s < 0.72) c = vec3(0.37, 0.38, 0.40);
  else if (s < 0.86) c = vec3(0.48, 0.35, 0.26);
  else c = vec3(0.58, 0.53, 0.42);
  return c;
}
vec3 skyReflect(vec3 rd) {
  float h = clamp(rd.y, 0.0, 1.0);
  vec3 c = mix(uSkyHorizon, uSkyZenith, pow(h, 0.55));
  float sd = max(dot(rd, uSunDir), 0.0);
  c += uSunColor * (pow(sd, 180.0) * 1.6 + pow(sd, 12.0) * 0.05);
  return c;
}
void main() {
  vec3 N = normalize(vN);
  float W = vDim.x, Hh = vDim.y, D = vDim.z;
  float s1 = fract(vSeed * 7.31), s2 = fract(vSeed * 13.17 + 0.37), s3 = fract(vSeed * 29.7 + 0.11);
  vec3 V = normalize(uCamPos - vWorld);
  float dist = length(vWorld - uCamPos);
  float detail = 1.0 - smoothstep(260.0, 980.0, dist);
  vec3 alb;
  float glassMask = 0.0;
  vec3 glassCol = vec3(0.0);

  if (N.y > 0.25) {
    /* 屋面 */
    if (vKind > 0.5 && vKind < 1.5) {
      vec3 tc = mix(vec3(0.36, 0.16, 0.11), vec3(0.24, 0.25, 0.27), step(0.52, s2));
      if (s3 > 0.82) tc = vec3(0.30, 0.32, 0.29);
      float course = 0.82 + 0.24 * vnoise(vec2((vUnit.x * W + vUnit.z * D) * 1.15, (vUnit.z * D + vUnit.y * Hh) * 2.2));
      alb = tc * course;
    } else {
      vec3 rc = mix(vec3(0.16, 0.16, 0.15), vec3(0.27, 0.26, 0.24), s2);
      if (s3 > 0.90) rc = vec3(0.15, 0.21, 0.15);
      float edge = max(abs(vUnit.x), abs(vUnit.z));
      if (vUnit.y > 0.985 && edge > 0.42) rc = mix(rc, vec3(0.46, 0.44, 0.40), 0.75);
      float vent = step(0.85, s1) * step(abs(vUnit.x), 0.14) * step(abs(vUnit.z), 0.12) * step(0.96, vUnit.y);
      rc = mix(rc, vec3(0.32, 0.32, 0.30), vent * 0.6);
      alb = rc;
    }
  } else if (N.y < -0.4) {
    alb = vec3(0.13, 0.13, 0.12);
  } else {
    float tall = step(22.0, Hh);
    vec3 base = palette(s1, tall, vKind) * (0.87 + 0.18 * s2);
    float along = abs(N.x) > 0.5 ? (vUnit.z + 0.5) * D : (vUnit.x + 0.5) * W;
    float v = vUnit.y * Hh - 1.2;
    float colW = (tall > 0.5 || vKind > 1.5) ? 2.5 : 2.9;
    float flH = tall > 0.5 ? 3.35 : 3.05;
    float gy = 3.85;
    float signCol = s1 < 0.34 ? 0.0 : (s1 < 0.68 ? 1.0 : 2.0);

    /* 底层：整条玻璃店面 + 门楣灯箱 + 遮阳篷（只画在三面，背面简化） */
    float sc = along / (colW * 1.65) + s1 * 4.0;
    float sf = fract(sc);
    float shopMask = smoothstep(0.07, 0.13, sf) * (1.0 - smoothstep(0.87, 0.93, sf));
    float shopY = smoothstep(0.42, 0.58, v) * (1.0 - smoothstep(2.95, 3.22, v));
    float signMask = smoothstep(3.26, 3.32, v) * (1.0 - smoothstep(3.62, 3.70, v)) * smoothstep(0.02, 0.08, sf) * (1.0 - smoothstep(0.92, 0.98, sf));
    alb = base;
    if (v < gy) {
      alb *= 0.86;
      alb = mix(alb, base * 0.72, smoothstep(0.0, 0.42, v) * (1.0 - smoothstep(0.42, 0.6, v)));
    }

    /* 标准层窗格 */
    float v2 = v - gy;
    float fc = floor(along / colW + s1 * 9.0);
    float fu = fract(along / colW + s1 * 9.0);
    float ff = floor(v2 / flH);
    float fv = fract(v2 / flH);
    float winMask = smoothstep(0.21, 0.27, fu) * (1.0 - smoothstep(0.73, 0.79, fu))
                  * smoothstep(0.25, 0.33, fv) * (1.0 - smoothstep(0.70, 0.78, fv)) * step(gy, v);
    float wframe = smoothstep(0.16, 0.21, fu) * (1.0 - smoothstep(0.79, 0.84, fu))
                  * smoothstep(0.20, 0.27, fv) * (1.0 - smoothstep(0.75, 0.82, fv)) * step(gy, v);
    float mullion = (1.0 - smoothstep(0.012, 0.026, abs(fu - 0.5))) + (1.0 - smoothstep(0.015, 0.032, abs(fv - 0.50)));
    mullion = clamp(mullion, 0.0, 1.0);

    /* 住宅：每层窗外一道阳台板 + 竖栏杆（格栅纹） */
    float resi = (vKind > 0.5 && vKind < 1.5) ? 1.0 : (1.0 - tall) * step(0.45, s3);
    float balc = resi * smoothstep(0.35, 0.45, fu) * (1.0 - smoothstep(0.95, 1.0, fu))
               * smoothstep(0.10, 0.15, fv) * (1.0 - smoothstep(0.236, 0.275, fv)) * step(gy, v);
    float rail = balc * (1.0 - smoothstep(0.035, 0.07, abs(fract(fu * 7.0) - 0.5)));
    /* 楼层线 / 窗槛线 */
    float line = smoothstep(0.965, 0.99, fv) * step(gy, v);

    /* 窗内：逐窗随机 + 逐层时相变化，避免整面一模一样 */
    float rnd = h21(vec2(fc + s1 * 17.0, ff + s2 * 11.0));
    float tone = mix(0.82, 1.18, h21(vec2(fc * 0.37 + s2 * 5.0, ff * 1.7 + s1 * 3.0)));
    vec3 deep = mix(vec3(0.030, 0.040, 0.052), vec3(0.075, 0.085, 0.095), rnd * 0.55);
    /* 楼层越高 / 越近天，玻璃反射越亮一点 */
    float ndv = clamp(dot(N, V), 0.0, 1.0);
    float fres = 0.04 + 0.96 * pow(1.0 - ndv, 4.5);
    vec3 Np = normalize(N + vec3(0.0, 0.10, 0.0));
    vec3 R = reflect(-V, Np);
    R.y = abs(R.y) + 0.03;
    vec3 skyR = skyReflect(normalize(R));
    float reflK = clamp(0.18 + fres * 0.62 + rnd * 0.16, 0.0, 0.86) * detail;
    vec3 glass = mix(deep, skyR, reflK) * tone;
    /* 店面玻璃更亮、更透，带室内暖光带上沿 */
    vec3 shopGlass = mix(vec3(0.055, 0.065, 0.075), skyR, clamp(0.30 + fres * 0.55, 0.0, 0.9));
    shopGlass *= 0.88 + 0.18 * vnoise(vec2(along * 0.9, v * 1.7) + s1 * 4.0);
    shopGlass = mix(shopGlass, vec3(0.82, 0.74, 0.58), (1.0 - smoothstep(2.55, 2.9, v)) * 0.12);

    /* 墙面材质混合 */
    alb = mix(alb, base * 1.10, wframe * detail * 0.85);
    float frameDark = mullion * winMask * detail;
    alb = mix(alb, base * 0.45, frameDark);
    alb = mix(alb, base * 0.74, line * detail * 0.55);
    alb = mix(alb, vec3(0.70, 0.68, 0.63), balc * detail * 0.80);
    alb = mix(alb, vec3(0.20, 0.20, 0.19), rail * detail * 0.65);
    /* 灯箱底色 */
    vec3 signC = signCol < 0.5 ? vec3(0.38, 0.13, 0.11) : (signCol < 1.5 ? vec3(0.10, 0.26, 0.30) : vec3(0.32, 0.25, 0.12));
    alb = mix(alb, signC, signMask * detail * 0.92);
    alb = mix(alb, vec3(0.85, 0.82, 0.72), signMask * detail * 0.6 * smoothstep(0.62, 0.72, fract(v / 2.2)) * step(3.42, v) * step(v, 3.58));

    /* 店面上沿的条纹遮阳篷 */
    float awn = smoothstep(3.08, 3.12, v) * (1.0 - smoothstep(3.24, 3.30, v)) * step(0.06, sf) * (1.0 - step(0.94, sf));
    vec3 awnC = mix(vec3(0.58, 0.22, 0.16), vec3(0.80, 0.76, 0.66), step(0.5, fract(along / 0.62)));
    alb = mix(alb, awnC, awn * detail * 0.88);

    /* 玻璃：单独算辐射，不乘漫反射 */
    float gm = mix(winMask * 0.92, shopMask * shopY * 0.95, step(v, gy));
    glassMask = clamp(gm * detail, 0.0, 1.0);
    glassCol = mix(glass, shopGlass, step(v, gy));
    /* 高光：太阳在玻璃上的窄亮斑 */
    float glint = pow(max(dot(normalize(R), uSunDir), 0.0), 90.0) * 0.55 * detail;
    glassCol += uSunColor * glint;
    glassMask = max(glassMask, 0.0);
  }

  float ndl = max(dot(N, uSunDir), 0.0);
  vec3 hemi = mix(uHemiGnd, uHemiSky, 0.5 + 0.5 * N.y);
  vec3 lit = uSunColor * ndl + hemi + uAmb * 1.18;
  vec3 col = mix(alb * lit, glassCol, glassMask);
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

/* ---------- 单位几何（x/z ∈ [-0.5,0.5]，y ∈ [0,1]；顶点已按外法线绕向排好） ---------- */
function faceNormal(a, b, c) {
  const nx = b[0] - a[0], ny = b[1] - a[1], nz = b[2] - a[2];
  const mx = c[0] - a[0], my = c[1] - a[1], mz = c[2] - a[2];
  let ex = ny * mz - nz * my, ey = nz * mx - nx * mz, ez = nx * my - ny * mx;
  const L = Math.hypot(ex, ey, ez) || 1;
  return [ex / L, ey / L, ez / L];
}
function pushV(pos, nrm, p, n) {
  pos.push(p[0], p[1], p[2]);
  nrm.push(n[0], n[1], n[2]);
}
function pushQuad(pos, nrm, a, b, c, d) {
  const n = faceNormal(a, b, c);
  for (const p of [a, b, c, a, c, d]) pushV(pos, nrm, p, n);
}
function pushTri(pos, nrm, a, b, c) {
  const n = faceNormal(a, b, c);
  for (const p of [a, b, c]) pushV(pos, nrm, p, n);
}
function addWalls(pos, nrm, y0, y1) {
  pushQuad(pos, nrm, [-0.5, y0, 0.5], [0.5, y0, 0.5], [0.5, y1, 0.5], [-0.5, y1, 0.5]);   // +z
  pushQuad(pos, nrm, [0.5, y0, -0.5], [-0.5, y0, -0.5], [-0.5, y1, -0.5], [0.5, y1, -0.5]); // -z
  pushQuad(pos, nrm, [0.5, y0, 0.5], [0.5, y0, -0.5], [0.5, y1, -0.5], [0.5, y1, 0.5]);   // +x
  pushQuad(pos, nrm, [-0.5, y0, -0.5], [-0.5, y0, 0.5], [-0.5, y1, 0.5], [-0.5, y1, -0.5]); // -x
}
function addCap(pos, nrm, x0, x1, z0, z1, y) {
  pushQuad(pos, nrm, [x0, y, z1], [x1, y, z1], [x1, y, z0], [x0, y, z0]);
}
function mkGeo(pos, nrm) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(pos), 3));
  g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(nrm), 3));
  g.computeBoundingSphere();
  return g;
}
/* 0 平顶方楼 */
function geoFlat() {
  const pos = [], nrm = [];
  addWalls(pos, nrm, 0, 1);
  addCap(pos, nrm, -0.5, 0.5, -0.5, 0.5, 1);
  return { geo: mkGeo(pos, nrm), tris: pos.length / 9 };
}
/* 1 坡屋顶民居：檐口 0.78，屋脊 1.0（沿 X 向） */
function geoGable() {
  const pos = [], nrm = [];
  const E = 0.78, OV = 0.55;
  addWalls(pos, nrm, 0, E);
  /* 前后两坡 */
  pushQuad(pos, nrm, [-0.53, E, OV], [0.53, E, OV], [0.53, 1, 0], [-0.53, 1, 0]);
  pushQuad(pos, nrm, [0.53, E, -OV], [-0.53, E, -OV], [-0.53, 1, 0], [0.53, 1, 0]);
  /* 两端山墙三角 */
  pushTri(pos, nrm, [0.5, E, 0.5], [0.5, E, -0.5], [0.5, 1, 0]);
  pushTri(pos, nrm, [-0.5, E, -0.5], [-0.5, E, 0.5], [-0.5, 1, 0]);
  return { geo: mkGeo(pos, nrm), tris: pos.length / 9 };
}
/* 2 退台高层：裙楼 0.62，上塔收进到 0.34 见方 */
function geoSetback() {
  const pos = [], nrm = [];
  addWalls(pos, nrm, 0, 0.62);
  addCap(pos, nrm, -0.5, 0.5, -0.5, 0.5, 0.62);
  const s = 0.34;
  pushQuad(pos, nrm, [-s, 0.62, s], [s, 0.62, s], [s, 1, s], [-s, 1, s]);
  pushQuad(pos, nrm, [s, 0.62, -s], [-s, 0.62, -s], [-s, 1, -s], [s, 1, -s]);
  pushQuad(pos, nrm, [s, 0.62, s], [s, 0.62, -s], [s, 1, -s], [s, 1, s]);
  pushQuad(pos, nrm, [-s, 0.62, -s], [-s, 0.62, s], [-s, 1, s], [-s, 1, -s]);
  addCap(pos, nrm, -s, s, -s, s, 1);
  return { geo: mkGeo(pos, nrm), tris: pos.length / 9 };
}

export function buildBuildingLayer(bldBuf, shared) {
  const u8 = new Uint8Array(bldBuf);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const count = dv.getUint32(0, true);
  const stride = 9;
  const f = new Float32Array(u8.buffer, u8.byteOffset + 4, count * stride);
  const tiles = new Map();
  let maxH = 0;
  for (let i = 0; i < count; i++) {
    const o = i * stride;
    const x = f[o], z = f[o + 1], yaw = f[o + 2], w = f[o + 3], d = f[o + 4], h = f[o + 5], by = f[o + 6], seed = f[o + 7];
    /* f[o+8] = kindIdx（RAY 立面楼型；pure3d 只用闭合总高 h） */
    const ti = Math.floor((x + 1e5) / TILE), tj = Math.floor((z + 1e5) / TILE);
    const key = ti + ':' + tj;
    let tile = tiles.get(key); if (!tile) { tile = [[], [], []]; tiles.set(key, tile); }
    /* 体量分配：低层民居偏坡屋顶（约 56%）；高层偏退台塔楼（约 62%） */
    const r = fract(seed * 5.317 + 0.21);
    let kind;
    if (h >= 26) kind = r < 0.62 ? 2 : 0;   // 闭合高度已含层高 ×1.2，高层门槛相应上调
    else kind = r < 0.56 ? 1 : 0;
    tile[kind].push(x, z, yaw, w, d, h, by, seed, f[o + 8]);
    if (h > maxH) maxH = h;
  }
  const geos = [geoFlat(), geoGable(), geoSetback()];
  const kindOf = [0, 1, 2];
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      uSunDir: shared.uSunDir, uSunColor: shared.uSunColor,
      uHemiSky: shared.uHemiSky, uHemiGnd: shared.uHemiGnd, uAmb: shared.uAmb,
      uCamPos: { value: new THREE.Vector3() },
      uSkyHorizon: shared.uSkyHorizon, uSkyZenith: shared.uSkyZenith,
      uTime: { value: 0 },
    },
    vertexShader: VERT, fragmentShader: FRAG, side: THREE.FrontSide,
  });
  const group = new THREE.Group();
  group.name = 'skyline-buildings';
  const mat4 = new THREE.Matrix4(), q = new THREE.Quaternion(), p = new THREE.Vector3(), s = new THREE.Vector3();
  const up = new THREE.Vector3(0, 1, 0);
  let inst = 0, draws = 0, tris = 0;
  for (const tile of tiles.values()) {
    for (let ki = 0; ki < 3; ki++) {
      const arr = tile[ki];
      const n = arr.length / stride;
      if (!n) continue;
      const geo = geos[ki].geo.clone();
      const seeds = new Float32Array(n), kinds = new Float32Array(n);
      for (let k = 0; k < n; k++) { seeds[k] = arr[k * stride + 7]; kinds[k] = kindOf[ki]; }
      geo.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seeds, 1));
      geo.setAttribute('aKind', new THREE.InstancedBufferAttribute(kinds, 1));
      const im = new THREE.InstancedMesh(geo, mat, n);
      for (let k = 0; k < n; k++) {
        const o = k * stride;
        p.set(arr[o], arr[o + 6], arr[o + 1]);
        q.setFromAxisAngle(up, arr[o + 2]);
        s.set(arr[o + 3], arr[o + 5], arr[o + 4]);
        mat4.compose(p, q, s);
        im.setMatrixAt(k, mat4);
      }
      im.instanceMatrix.needsUpdate = true;
      im.computeBoundingSphere();
      im.computeBoundingBox();
      im.frustumCulled = true;
      im.userData.bld = true;
      im.name = 'skyline-buildings-' + inst;
      group.add(im);
      inst++; draws++;
      tris += geos[ki].tris * n;
    }
  }
  return { group, mat, count, tiles: draws, maxH, tris };
}
function fract(v) { return v - Math.floor(v); }