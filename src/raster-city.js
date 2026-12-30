/**
 * raster-city.js — 纯光栅实验路线（?pure3d=1）：3D 场景直出上屏，不经过 RAY 像素求交
 *
 * 把 road-structs-3d 的地形 / 路网 / 建筑 / 桥墩桥跨 / 标线 / 侧墙整棵场景搬进本场景，
 * 补上程序天空穹顶与水面（自写 shader，玻璃和水面反射都由解析天空算，不需要额外反射遍），
 * 每帧 renderer.render(scene, camera) 直接画进画布。
 */
import * as THREE from '../vendor/three.module.js';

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
  /* 稀薄高云：只在地平线以上淡淡一层，别盖住蓝 */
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
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorld = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;

const WATER_FRAG = /* glsl */`
precision highp float;
uniform vec3 uSkyHorizon;
uniform vec3 uSkyZenith;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uCamPos;
uniform vec3 uHemiSky;
uniform vec3 uAmb;
uniform float uTime;
varying vec3 vWorld;
vec3 skyColor(vec3 rd) {
  float h = clamp(rd.y, 0.0, 1.0);
  vec3 c = mix(uSkyHorizon, uSkyZenith, pow(h, 0.55));
  float sd = max(dot(rd, uSunDir), 0.0);
  c += uSunColor * (pow(sd, 1200.0) * 3.0 + pow(sd, 30.0) * 0.06);
  if (rd.y < 0.0) c = mix(uSkyHorizon, uSkyHorizon * vec3(0.72, 0.80, 0.88), clamp(-rd.y * 3.0, 0.0, 1.0));
  return c;
}
void main() {
  vec3 toP = vWorld - uCamPos;
  float dist = length(toP);
  vec3 rd = toP / max(dist, 1e-4);
  vec2 q = vWorld.xz;
  float t = uTime;
  /* 三重错向波 + 细碎浪：近处清楚，远处衰减避免闪烁 */
  float att = 1.0 / (1.0 + dist * 0.00035);
  float w1 = sin(q.x * 0.040 + q.y * 0.028 + t * 0.55);
  float w2 = sin(q.x * 0.085 - q.y * 0.072 + 1.7 - t * 0.75);
  float w3 = sin(q.y * 0.170 + q.x * 0.055 + 0.4 + t * 1.05);
  float w4 = sin(q.x * 0.410 - q.y * 0.330 + 2.1 - t * 1.6);
  float w5 = sin(q.y * 0.930 + q.x * 0.510 + 0.9 + t * 2.1);
  vec3 N = normalize(vec3(
    (w1 * 0.048 + w2 * 0.034 + w3 * 0.016 + w4 * 0.010 + w5 * 0.006) * att,
    1.0,
    (w1 * 0.034 + w2 * 0.040 + w3 * 0.026 + w4 * 0.012 + w5 * 0.007) * att
  ));
  float ndv = clamp(dot(-rd, N), 0.0, 1.0);
  float fres = 0.025 + 0.975 * pow(1.0 - ndv, 5.0);
  vec3 R = reflect(rd, N);
  if (R.y < 0.02) R.y = 0.02;
  vec3 sky = skyColor(normalize(R));
  vec3 deep = vec3(0.010, 0.042, 0.062);
  vec3 ambL = uSunColor * max(uSunDir.y, 0.0) + uHemiSky * 0.85 + uAmb;
  vec3 col = mix(deep * ambL, sky, clamp(0.06 + fres * 0.90, 0.0, 1.0));
  col += uSunColor * pow(max(dot(normalize(R), uSunDir), 0.0), 180.0) * 0.8;
  /* 远处水面过渡到地平线颜色，避免平面边界露馅 */
  float haze = smoothstep(9000.0, 24000.0, dist);
  col = mix(col, uSkyHorizon, haze * 0.85);
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

export function createRasterCity(renderer, camera, roadStructs) {
  const light = roadStructs.light;
  const scene = new THREE.Scene();
  /* 把静态城市层（含灯光）整棵搬过来；本模块只在纯光栅页创建，不返回混合通道 */
  const src = roadStructs.scene;
  while (src.children.length) scene.add(src.children[0]);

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
  sky.frustumCulled = false;
  sky.renderOrder = -1000;
  scene.add(sky);

  const waterMat = new THREE.ShaderMaterial({
    vertexShader: WATER_VERT, fragmentShader: WATER_FRAG,
    uniforms: {
      uSkyHorizon: light.uSkyHorizon, uSkyZenith: light.uSkyZenith,
      uSunDir: light.uSunDir, uSunColor: light.uSunColor,
      uCamPos: light.uCamPos, uHemiSky: light.uHemiSky, uAmb: light.uAmb,
      uTime: { value: 0 },
    },
  });
  const water = new THREE.Mesh(new THREE.PlaneGeometry(52000, 52000, 1, 1), waterMat);
  water.rotation.x = -Math.PI / 2;
  water.position.y = 0;
  water.frustumCulled = false;
  water.renderOrder = -5;
  water.name = 'raster-water';
  scene.add(water);

  const lastDraw = { calls: 0, tris: 0 };
  let time = 0;

  function render(rd, cam, dt) {
    time += dt || 0.016;
    sky.position.copy(cam.position);
    skyMat.uniforms.uTime.value = time;
    waterMat.uniforms.uTime.value = time;
    light.uCamPos.value.copy(cam.position);

    rd.setRenderTarget(null);
    const prevAuto = rd.autoClear;
    rd.autoClear = true;
    const c0 = rd.info.render.calls, t0 = rd.info.render.triangles;
    rd.render(scene, cam);
    lastDraw.calls = rd.info.render.calls - c0;
    lastDraw.tris = rd.info.render.triangles - t0;
    rd.autoClear = prevAuto;
    return lastDraw;
  }

  function setHour(hour) {
    roadStructs.setHour(hour);
  }

  function dispose() {
    sky.geometry.dispose(); skyMat.dispose();
    water.geometry.dispose(); waterMat.dispose();
  }

  return { enabled: true, scene, sky, water, render, setHour, dispose, lastDraw, info: () => roadStructs.info() };
}