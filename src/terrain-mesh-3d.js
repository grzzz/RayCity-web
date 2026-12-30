/**
 * terrain-mesh-3d.js — 真实高度场（skyline-terrain 1024²）→ 3D 地形网格（分块视锥剔除）
 *
 * 着色照抄 city-ray.js 变高度地形分支 islTerrainAlbedo（草 / 岩 / 高岩 / 雪 / 泥 / 沙），
 * 光照统一走共享 uniform：uSunDir / uSunColor / uHemiSky / uHemiGnd / uAmb（值由 road-structs setHour 同步 RAY）。
 */
import * as THREE from '../vendor/three.module.js';

const TILE_CELLS = 128;

const VERT = /* glsl */`
varying vec3 vWorld;
varying vec3 vN;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorld = wp.xyz;
  vN = normalize(mat3(modelMatrix) * normal);
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;

const FRAG = /* glsl */`
precision highp float;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uHemiSky;
uniform vec3 uHemiGnd;
uniform vec3 uAmb;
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
  float a = h21(i), b = h21(i + vec2(1.0, 0.0));
  float c = h21(i + vec2(0.0, 1.0)), d = h21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
vec3 terrainAlbedo(vec2 w, float rawH, vec3 N) {
  float n1 = vnoise(w * 0.045), n2 = vnoise(w * 0.23);
  if (rawH < 0.25) return vec3(0.18, 0.18, 0.145) * (0.78 + 0.25 * n2);
  if (rawH < 2.0) return vec3(0.50, 0.455, 0.34) * (0.84 + 0.2 * n2);
  float nBig = vnoise(w * 0.0045);
  float slopeRock = (1.0 - smoothstep(0.58, 0.84, N.y)) * 0.85;
  vec3 grass = vec3(0.145, 0.235, 0.10) * (0.75 + 0.35 * n1) * (0.9 + 0.16 * n2);
  vec3 rock = vec3(0.30, 0.275, 0.24) * (0.8 + 0.3 * n2);
  vec3 col = mix(grass, rock, slopeRock);
  float altRock = smoothstep(14.0, 42.0, rawH + (nBig - 0.5) * 16.0);
  col = mix(col, rock * 0.92, altRock * 0.8);
  float snow = smoothstep(85.0, 135.0, rawH + (nBig - 0.5) * 28.0);
  col = mix(col, vec3(0.80, 0.82, 0.84), snow * smoothstep(0.55, 0.80, N.y));
  return col;
}
void main() {
  vec3 N = normalize(vN);
  vec3 alb = terrainAlbedo(vWorld.xz, vWorld.y, N);
  float ndl = max(dot(N, uSunDir), 0.0);
  vec3 lit = uSunColor * ndl + mix(uHemiGnd, uHemiSky, 0.5 + 0.5 * N.y) + uAmb;
  gl_FragColor = vec4(alb * lit, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

export function buildTerrainMesh(H, meta, shared) {
  const n = meta.n | 0;
  const TH = +(meta.terrainHalf || meta.span / 2);
  const cell = (2 * TH) / n;
  const nTiles = Math.ceil(n / TILE_CELLS);
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      uSunDir: shared.uSunDir, uSunColor: shared.uSunColor,
      uHemiSky: shared.uHemiSky, uHemiGnd: shared.uHemiGnd, uAmb: shared.uAmb,
    },
    vertexShader: VERT, fragmentShader: FRAG, side: THREE.FrontSide,
  });
  const group = new THREE.Group();
  group.name = 'skyline-terrain-mesh';
  let tris = 0, verts = 0, tiles = 0;

  for (let tz = 0; tz < nTiles; tz++) {
    for (let tx = 0; tx < nTiles; tx++) {
      const x0 = tx * TILE_CELLS, z0 = tz * TILE_CELLS;
      const x1 = Math.min(n, x0 + TILE_CELLS), z1 = Math.min(n, z0 + TILE_CELLS);
      const w = x1 - x0, h = z1 - z0;
      if (w < 2 || h < 2) continue;
      const nx = w, nz = h;
      /* 先判是否有露出水面的格，整块海面直接跳过 */
      let maxH = -1e9;
      for (let iz = z0; iz < z1; iz++) {
        const row = iz * n;
        for (let ix = x0; ix < x1; ix++) { const v = H[row + ix]; if (v > maxH) maxH = v; }
      }
      if (maxH < -0.8) continue;
      const pos = new Float32Array(nx * nz * 3);
      const nrm = new Float32Array(nx * nz * 3);
      for (let iz = 0; iz < nz; iz++) {
        const gz = z0 + iz;
        const row = gz * n;
        for (let ix = 0; ix < nx; ix++) {
          const gx = x0 + ix;
          const o = (iz * nx + ix) * 3;
          pos[o] = -TH + (gx + 0.5) * cell;
          pos[o + 1] = H[row + gx];
          pos[o + 2] = -TH + (gz + 0.5) * cell;
          const hl = H[row + Math.max(0, gx - 1)], hr = H[row + Math.min(n - 1, gx + 1)];
          const hd = H[Math.max(0, gz - 1) * n + gx], hu = H[Math.min(n - 1, gz + 1) * n + gx];
          let nxv = (hl - hr) / (2 * cell), nzv = (hd - hu) / (2 * cell), nyv = 1;
          const il = 1 / Math.hypot(nxv, nyv, nzv);
          nrm[o] = nxv * il; nrm[o + 1] = nyv * il; nrm[o + 2] = nzv * il;
        }
      }
      const idx = new Uint32Array((nx - 1) * (nz - 1) * 6);
      let ni = 0;
      for (let iz = 0; iz < nz - 1; iz++) {
        const gz = z0 + iz;
        for (let ix = 0; ix < nx - 1; ix++) {
          const gx = x0 + ix;
          const a = H[gz * n + gx], b = H[gz * n + gx + 1], c = H[(gz + 1) * n + gx], d = H[(gz + 1) * n + gx + 1];
          if (Math.max(a, b, c, d) < -1.2) continue;
          const i0 = iz * nx + ix, i1 = i0 + 1, i2 = i0 + nx, i3 = i2 + 1;
          idx[ni++] = i0; idx[ni++] = i2; idx[ni++] = i1;
          idx[ni++] = i1; idx[ni++] = i2; idx[ni++] = i3;
        }
      }
      if (ni === 0) continue;
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
      geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
      geo.setIndex(new THREE.BufferAttribute(idx.subarray(0, ni), 1));
      geo.computeBoundingSphere();
      geo.computeBoundingBox();
      const mesh = new THREE.Mesh(geo, mat);
      mesh.frustumCulled = true;
      mesh.matrixAutoUpdate = false;
      mesh.updateMatrix();
      mesh.userData.terrain = true;
      group.add(mesh);
      tris += ni / 3; verts += nx * nz; tiles++;
    }
  }
  return { group, mat, tris, verts, tiles };
}