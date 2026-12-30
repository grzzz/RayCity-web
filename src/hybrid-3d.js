/**
 * hybrid-3d.js — RAY 城 + 真三角面网格的混合通道（实验）
 *
 * 流程：把模型管理器现建的「贫民握手楼」画进自己的颜色 + 深度纹理（同一个相机、同一套世界坐标），
 * 再交给 city-ray 的 present 遍按 RAY 命中表的距离 t 做遮挡比较：
 *   网格比 RAY 命中点近 → 盖上去；网格在后面 → 保留 RAY 像素。
 * 被替换的那栋 RAY 楼由 city-ray 的 uHideBld 跳过（主视线 / 阴影 / 反射一起让位）。
 */
import * as THREE from '../vendor/three.module.js';
import {
  buildStyle, openSignAtlas, setArchNight, setSurfaceSun,
} from '../lib/arch-bundle.js';

/* 与 city-view.js / city-ray.js 白天同一组灯光数 */
const SUN_INTENSITY = 4.2;
const HEMI_INTENSITY = 0.42;
const AMB_INTENSITY = 0.03;

export function createHybridOverlay(renderer, camera, target) {
  const t0 = performance.now();
  const scene = new THREE.Scene();

  const sun = new THREE.DirectionalLight(0xfff2dd, SUN_INTENSITY);
  const hemi = new THREE.HemisphereLight(0xffffff, 0xe8e0d0, HEMI_INTENSITY);
  const amb = new THREE.AmbientLight(0xffffff, AMB_INTENSITY);
  const fill = new THREE.DirectionalLight(0xdce9f7, 0.05);
  scene.add(sun, sun.target, hemi, amb, fill, fill.target);

  /* 模型管理器同一入口现建一栋平民握手楼（默认尺寸 8.4 × 10.5、5 层） */
  const W = target.w || 8.4, D = target.d || 10.5, FLOORS = target.floors || 5;
  const closeAtlas = openSignAtlas(1024);
  const built = buildStyle('tenement', {
    x: target.x, z: target.z, ry: target.ry,
    w: W, d: D, floors: FLOORS,
    seed: 1, variant: 0, form: 0, wear: 0.5,
    site: false, dropTrees: true,
  });
  const atlas = closeAtlas();
  const group = built.group;
  if (!group) throw new Error('平民握手楼没有产出网格');
  if (atlas) group.userData.signAtlas = atlas;
  group.updateMatrixWorld(true);
  scene.add(group);

  let meshes = 0, tris = 0;
  group.traverse((o) => {
    if (!o.isMesh || !o.geometry) return;
    meshes++;
    const g = o.geometry;
    tris += g.index ? g.index.count / 3 : (g.attributes.position ? g.attributes.position.count / 3 : 0);
  });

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
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      format: THREE.RGBAFormat,
      type: THREE.HalfFloatType,
      depthBuffer: true,
      stencilBuffer: false,
      generateMipmaps: false,
    });
    rt.texture.generateMipmaps = false;
    rt.texture.colorSpace = THREE.NoColorSpace;
    const dt = new THREE.DepthTexture(w, h);
    dt.minFilter = THREE.NearestFilter;
    dt.magFilter = THREE.NearestFilter;
    dt.generateMipmaps = false;
    rt.depthTexture = dt;
    rw = w; rh = h;
  }

  const _sun = new THREE.Vector3();
  const _moon = new THREE.Vector3();
  function setHour(hour) {
    const a = ((hour - 6) / 12) * Math.PI;
    _sun.set(Math.cos(a) * 0.95, Math.sin(a), 0.35).normalize();
    _moon.set(-_sun.x, -_sun.y, -_sun.z);
    const t = Math.min(1, Math.max(0, (_sun.y + 0.03) / 0.30));
    const day = t * t * (3 - 2 * t);
    const night = 1 - day;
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
    setSurfaceSun(dir);
    setArchNight(night);
  }

  const lastDraw = { calls: 0, tris: 0 };
  function render(rd, cam, w, h) {
    ensureRT(w, h);
    const prevRT = rd.getRenderTarget();
    const ac = rd.autoClear;
    const c0 = rd.info.render.calls, t0 = rd.info.render.triangles;
    rd.autoClear = true;
    rd.setRenderTarget(rt);
    rd.render(scene, cam);
    lastDraw.calls = rd.info.render.calls - c0;
    lastDraw.tris = rd.info.render.triangles - t0;
    rd.setRenderTarget(prevRT);
    rd.autoClear = ac;
    return { color: rt.texture, depth: rt.depthTexture };
  }

  const cs = Math.cos(target.ry), sn = Math.sin(target.ry);
  const buildMs = +(performance.now() - t0).toFixed(1);

  return {
    enabled: true,
    scene, group,
    /* 碰撞盒（与 main.js resolveCollision 同一套局部坐标口径） */
    collider: { k: target.k, x: target.x, z: target.z, cs, sn, w: W, d: D, ry: target.ry },
    render, setHour, dispose: disposeRT,
    lastDraw,
    info() {
      return {
        k: target.k, style: 'tenement', x: target.x, z: target.z, ry: target.ry,
        w: W, d: D, floors: FLOORS,
        meshes, tris: Math.round(tris), buildMs,
        rtW: rw, rtH: rh,
      };
    },
  };
}