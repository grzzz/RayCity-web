/**
 * main.js — RayCity 入口
 *
 * 两条路线：
 *   · 默认（无后缀）：纯 RAY 像素射线求交。读 skyline 最新 America / Barrier Island 真实高度场
 *     （14.336 km，1024²，水面 y=0）与全部路网（47,318 段 + 27,044 块 1:1 轮廓路口面），
 *     地形 / 水面 / 统一路网 / 函数楼全部逐像素求交；标线用游戏原生标线网格在 RAY 里逐像素查表
 *     （0 三角面 / 0 绘制调用），护栏侧墙仍由 RAY 公式绘制，
 *     3D overlay 只留桥墩 / 桥跨与出生点旁一栋 3D 握手楼（按 RAY 命中深度合成）。
 *   · ?pure3d=1：传统 3D 光栅路线。地形 / 路网 / 沿街建筑 / 桥墩桥跨 / 标线 / 侧墙全部 3D 网格直出，不跑 RAY。
 */

import { createView } from './city-view.js';
import { createRayCity } from './city-ray.js';
import { KINDS } from './city-plan.js';
import { buildRoadsidePlan, forEachNearInst } from './inst-plan.js';
import { loadSkylineTerrainPack, decodeSkylineHeights } from './skyline-terrain.js';
import { buildSkylineRoadPack, buildSkylineMarksPack } from './skyline-roads.js';
import { createRasterCity } from './raster-city.js';
import { loadCs2TerrainPack, createCs2TerrainWorld } from './cs2-terrain-world.js';
import { loadCs2RoadsPack, createCs2RoadsWorld } from './cs2-roads-world.js';
import { loadCs2PillarsPack, createCs2PillarsWorld } from './cs2-pillars-world.js';

const $ = (id) => document.getElementById(id);
const tBoot = performance.now();

/* ============================================================ 启动 */

const canvas = $('scene');
const view = createView(canvas);
const { renderer, camera } = view;
/* 渲染负载按整帧累计：一帧里有多遍 render()，关掉 Three 的逐次重置，改成本帧开始手动 reset */
renderer.info.autoReset = false;
const qs = new URLSearchParams(location.search);
/* 默认纯 RAY；?pure3d=1 第二版传统 3D 光栅路线（地形/路网/沿街建筑全部 3D 网格直出，不跑 RAY）；
   ?cs2=1 CS2 原版基建试验路线（第一阶段：原生存档 4096² 单 DC GPU clipmap 地形 + 4 级高度级联 + 原版 4 层贴图 + 原生水深/流速水面） */
const pure3d = qs.get('pure3d') === '1';
const cs2Mode = qs.get('cs2') === '1' && !pure3d;
/* ?cs2=1 CS2 原版 LOD / 剔除参数（RenderingSystem + Settings.coc 口径）：
 * cs2lod=画质值（默认 0.25 = 本机 CS2 Settings.coc levelOfDetail；原版 RenderingSystem.OnCreate 默认 0.5）
 * cs2zoom=相机 zoom（BatchDataSystem.GetLevelOfDetail：有效值 = frameLod * (1 - 1/(2 + 0.01*zoom))，默认 0）
 * cs2fade=1 开 lodCrossFade（约 0.25 s 淡入淡出，本机 CS2 设置 false）；cs2lodramp=1 开 frameLod 每帧 +0.01*level 预热爬升 */
const cs2LodOpts = {
  levelOfDetail: (qs.has('cs2lod') && Number.isFinite(+qs.get('cs2lod'))) ? Math.max(0, +qs.get('cs2lod')) : 0.25,
  zoom: (qs.has('cs2zoom') && Number.isFinite(+qs.get('cs2zoom'))) ? Math.max(0, +qs.get('cs2zoom')) : 0,
  crossFade: qs.get('cs2fade') === '1',
  lodRamp: qs.get('cs2lodramp') === '1',
};

const ray = createRayCity(view);
view.setSkin(false);
view.setBoxesVisible(false);
view.sky.visible = false;
view.ground.visible = false;
view.player.visible = false;
ray.setVisible(!pure3d && !cs2Mode);

/* 渲染开关（URL 可覆盖，和以前 RAY 一致）：
   ?split=0|1|3  ?fast=0（退回旧的 3 份大着色器三遍式，用于画面对照）  ?coarse=2|4|8  ?reuse=1  ?accel=0  ?attbound=0  ?geodbg=1..4
   远景降级：?far=0 关第一档  ?farBlock=0 关第二档  ?farDist=1200 改起点距离 */
if (qs.get('reuse') === '1') ray.setReuse(true);
if (qs.has('coarse')) ray.setCoarse(Math.max(0, +qs.get('coarse') || 0));
if (qs.get('split') === '0') ray.setSplit(false);
else if (qs.get('split') === '1') ray.setSplit(true, 2);
else if (qs.get('split') === '3') ray.setSplit(true, 3);
if (qs.get('fast') === '0') ray.setFast(false);
if (qs.get('accel') === '0') ray.setAccel(false);
if (qs.get('attbound') === '0') ray.setAttBound(false);
if (qs.has('geodbg')) ray.setGeoDiag(+qs.get('geodbg') || 0);
/* 远景降级：?far=0 关第一档，?farBlock=0 关第二档，?farDist=1200 改远景起点距离 */
if (qs.get('far') === '0') ray.setFar(false);
if (qs.get('farBlock') === '0') ray.setFarBlock(false);
if (qs.has('farDist')) ray.setFarDist(+qs.get('farDist') || 1000);
if (qs.get('cull') === '0') ray.setCullPack(false);

/* ============================================================ 状态 */

let plan = null;
let genMs = 0;
let hybrid = null;         // 3D 混合通道：出生点旁一栋平民握手楼替身（真三角面）
let roadStructs = null;    // 3D 道路结构叠加层：桥墩 / 桥跨 / 车道标线 / 路网树（与 hybrid 共用一张 overlay RT）
let rasterCity = null;     // ?pure3d=1 纯光栅路线：同一场景 + 程序天空/水面，直接上屏
let cs2World = null;       // ?cs2=1 CS2 原版基建试验路线：4096² 单 DC GPU clipmap 地形 + 原版贴图 + 水深/流速水面
let cs2Pack = null;        // ?cs2=1 数据包（高度场 + 水图 + 原版地表贴图）
let cs2Roads = null;       // ?cs2=1 路网数据包（109 prefab 积木直段 + 存档地面边 + 路面贴图）
let cs2RoadsWorld = null;  // ?cs2=1 路网 3D 层（按积木直段实例化地面路）
let cs2Pillars = null;     // ?cs2=1 桥梁支撑数据包（原版桥墩 Pillar 实体 + 桥跨上部结构）
let cs2PillarsWorld = null; // ?cs2=1 桥梁支撑 3D 层（桥墩 / 桥塔 / 拱肋 / 拉索，逐实例视锥裁剪）

/* 地面数据包（只读一次；skyline 地形包供 JS 采样 / 可建判定 / 楼底高度） */
let islPack = null;
let roadPack = null;
let terrainGen = null;
let islMeta = null;
let islBytes = 0;
let islVram = 0;
let skyBldBuf = null;      // skyline-buildings.bin 解压后的 ArrayBuffer（沿路两侧楼栋，两条路线共用）

/* 昼夜：hour 0–24（6 点日出、18 点日落），autoHour 时 144 秒走完一昼夜 */
let hour = qs.has('hour') ? ((+qs.get('hour') % 24) + 24) % 24 : 15;
let autoHour = qs.get('auto') !== '0';
let shadowOn = qs.get('shadow') !== '0';
let reflOn = qs.get('refl') === '1';
let aaOn = qs.get('noaa') !== '1';

const player = { x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, yaw: 0, speed: 0, fly: false };
const cam = { yaw: 0.6, pitch: 0.2, dist: 9 };
const keys = new Set();
let sprintOn = true;   // 默认加速；Shift / 按钮切换加速与普通模式
/* 加速模式速度：?cs2=1 路线地图 14 km，加速改为原值（地面 9.5 m/s / 飞行 90 m/s）的 5 倍；其余路线维持原值 */
const SPRINT_WALK = cs2Mode ? 9.5 * 5 : 9.5;   // 地面加速：47.5 m/s
const SPRINT_FLY = cs2Mode ? 90 * 5 : 90;      // 飞行加速：450 m/s
let motion = '';       // 分析用：'' 静止 / 'yaw' 原地转 / 'flyfwd' 300m 高空 30m/s 前飞
let firstFrameMs = 0, frameCount = 0;
let warmMs = 0;
let renderPaused = false;   // 分析用：__fc.pauseRender(true) 暂停主循环，便于 benchGpu 独占定时查询
let precompileP = null;   // 着色器并行预编译的 Promise：启动时先提交，和读数据/打包纹理同时跑

/* ============================================================ 工具 */

function formatInt(v) { return Math.round(v).toLocaleString('en-US'); }
function fmtHour(h) {
  const hh = Math.floor(h) % 24;
  const mm = Math.floor((h - Math.floor(h)) * 60);
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}
function setText(id, text, cls) {
  const el = $(id);
  if (!el) return;
  if (el.textContent !== text) el.textContent = text;
  if (cls !== undefined) el.className = 'v' + (cls ? ' ' + cls : '');
}
function lerpAngle(a, b, t) {
  let d = b - a;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return a + d * t;
}
function showLoading(title, sub) {
  $('loadingTitle').textContent = title;
  $('loadingSub').textContent = sub || '';
  $('loading').classList.add('show');
}
function hideLoading() { $('loading').classList.remove('show'); }
let bannerTimer = 0;
function showBanner(text) {
  const el = $('banner');
  el.textContent = text;
  el.style.display = 'block';
  clearTimeout(bannerTimer);
  bannerTimer = setTimeout(() => { el.style.display = 'none'; }, 9000);
}

/* ============================================================ 海岛地面：主线程高度（步行落脚用，和着色器同一套双线性 + 台地抬升） */

function islHex(x, z) {
  if (cs2Mode) {
    if (!cs2Pack) return 0;
    const h = cs2Pack.heightAt(x, z);
    return h < 0 ? 0 : h;   /* CS2 试验路线：原生存档 4096² 高度场（水面 y=0），人落在地表/水面 */
  }
  if (!islPack) return 0;
  const P = islPack.params, TN = P.terrainN, TH = P.terrainHalf;
  const T = islPack.terrain;
  const u = (x + TH) / (2 * TH), v = (z + TH) / (2 * TH);
  if (u < 0 || u > 1 || v < 0 || v > 1) return P.waterY;
  const px = u * TN - 0.5, py = v * TN - 0.5;
  const ix = Math.floor(px), iy = Math.floor(py);
  const fx = px - ix, fy = py - iy;
  const x0 = Math.max(0, Math.min(TN - 1, ix)), x1 = Math.max(0, Math.min(TN - 1, ix + 1));
  const y0 = Math.max(0, Math.min(TN - 1, iy)), y1 = Math.max(0, Math.min(TN - 1, iy + 1));
  const h00 = T[y0 * TN + x0], h10 = T[y0 * TN + x1], h01 = T[y1 * TN + x0], h11 = T[y1 * TN + x1];
  const raw = (h00 * (1 - fx) + h10 * fx) * (1 - fy) + (h01 * (1 - fx) + h11 * fx) * fy;
  if (P.variable) return Math.max(raw, P.waterY);
  const t = Math.min(1, Math.max(0, (raw - 3.85) / 0.30));
  const walk = raw + t * t * (3 - 2 * t) * 0.42 + P.shift;
  return Math.max(walk, P.waterY);
}

/* ============================================================ 路面/桥面落脚高度（CPU 侧镜像 RAY 路网段表）
   地形已按铺路口径整平（草地 = 人行道顶 = 曲线 y），但沥青面在曲线 y − 0.20、高架桥面在空中：
   角色要能贴着"脚下的那层"走——马路上踩沥青、上人行道 0.20 m 台阶、匝道上桥、桥面上走、路口里跟平面。
   取高度带 [yCur−0.75, yCur+0.55] 内的路面候选，取最高者；没有候选才落回地形。
   （桥下穿行：桥面高出头顶 >0.55 被排除，人留在桥底地面；从匝道走上桥时桥面在带内，自然接上。） */

let roadWalk = null;   // { cell, buckets: Map<cellKey, seg[]> , juncs: [...] }

function buildRoadWalkIndex(raw) {
  if (!raw || !raw.segments) return null;
  const half = +(raw.mapHalf || 7168);
  const cell = 56;
  const GN = Math.ceil(2 * half / cell);
  const buckets = new Map();
  const add = (x, z, item) => {
    const cx = Math.floor((x + half) / cell), cz = Math.floor((z + half) / cell);
    if (cx < 0 || cz < 0 || cx >= GN || cz >= GN) return;
    const k = cz * GN + cx;
    let b = buckets.get(k);
    if (!b) { b = []; buckets.set(k, b); }
    b.push(item);
  };
  const segs = [];
  for (const s of raw.segments) {
    const ax = s[0], ay = s[1], az = s[2], bx = s[3], by = s[4], bz = s[5];
    const halfW = Math.max(0.25, s[6] || 4), halfCarry = Math.max(0.2, Math.min(halfW, s[7] || halfW * 0.8));
    const flags = s[8] | 0, topOff = s[15] !== undefined ? +s[15] : 0;
    const L = Math.hypot(bx - ax, bz - az);
    if (L < 0.5) continue;
    const dx = (bx - ax) / L, dz = (bz - az) / L;
    const seg = { ax, ay, az, by, dx, dz, L, halfW, halfCarry, topOff, flags };
    segs.push(seg);
    const x0 = Math.min(ax, bx) - halfW - 1, x1 = Math.max(ax, bx) + halfW + 1;
    const z0 = Math.min(az, bz) - halfW - 1, z1 = Math.max(az, bz) + halfW + 1;
    for (let z = z0; z <= z1 + cell; z += cell * 0.5) for (let x = x0; x <= x1 + cell; x += cell * 0.5) add(x, z, seg);
  }
  const juncs = [];
  for (const jg of (raw.junctions || [])) {
    const flat = jg[4] || [];
    const nv = flat.length >> 1;
    if (nv < 3) continue;
    const pa = +jg[0], pb = +jg[1], pc = +jg[2];
    let xmin = 1e9, xmax = -1e9, zmin = 1e9, zmax = -1e9;
    for (let i = 0; i < nv; i++) {
      const x = flat[i * 2], z = flat[i * 2 + 1];
      if (x < xmin) xmin = x; if (x > xmax) xmax = x;
      if (z < zmin) zmin = z; if (z > zmax) zmax = z;
    }
    const j = { pa, pb, pc, flat, xmin, xmax, zmin, zmax };
    juncs.push(j);
    for (let z = zmin; z <= zmax + cell; z += cell * 0.5) for (let x = xmin; x <= xmax + cell; x += cell * 0.5) add(x, z, j);
  }
  return { cell, GN, half, buckets, segs, juncs };
}

/* 段表候选里挑 [yLo, yHi] 带内最高的落脚面（路段三层 + 路口平面）；没有返回 null */
function roadWalkAt(x, z, yLo, yHi) {
  if (!roadWalk) return null;
  const W = roadWalk, half = W.half;
  const cx = Math.floor((x + half) / W.cell), cz = Math.floor((z + half) / W.cell);
  const b = W.buckets.get(cz * W.GN + cx);
  if (!b) return null;
  let best = null;
  for (const it of b) {
    if (it.dx !== undefined) {                      // 路段
      const rx = x - it.ax, rz = z - it.az;
      let s = rx * it.dx + rz * it.dz;
      if (s < -0.35 || s > it.L + 0.35) continue;
      const u = -rx * it.dz + rz * it.dx;
      const au = Math.abs(u);
      if (au > it.halfW + 0.12) continue;
      const tt = Math.max(0, Math.min(1, s / it.L));
      let y = it.ay + tt * (it.by - it.ay);        // 沿程插值（端点 ay→by）
      if (au > it.halfCarry - 0.06) y += it.topOff;  // 路侧带（人行道/桥面护栏带）
      if (y >= yLo && y <= yHi && (best === null || y > best)) best = y;
    } else {                                        // 路口面
      if (x < it.xmin || x > it.xmax || z < it.zmin || z > it.zmax) continue;
      let inside = false;
      const flat = it.flat, nv = flat.length >> 1;
      for (let a = 0, bb = nv - 1; a < nv; bb = a++) {
        const xa = flat[a * 2], za = flat[a * 2 + 1], xb = flat[bb * 2], zb = flat[bb * 2 + 1];
        if ((za > z) !== (zb > z) && x < (xb - xa) * (z - za) / (zb - za) + xa) inside = !inside;
      }
      if (!inside) continue;
      const y = it.pa * x + it.pb * z + it.pc;
      if (y >= yLo && y <= yHi && (best === null || y > best)) best = y;
    }
  }
  return best;
}

/* 角色落脚：路面/桥面优先（可见面就是路面），否则地形 */
function groundAt(x, z, yCur) {
  const r = roadWalkAt(x, z, yCur - 0.75, yCur + 0.55);
  return r === null ? islHex(x, z) : r;
}

/* ============================================================ 输入 */

window.addEventListener('keydown', (e) => {
  if (e.code === 'Space' || e.code.startsWith('Arrow')) e.preventDefault();
  keys.add(e.code);
  if (e.repeat) return;
  if (e.code === 'KeyF') toggleFly();
  else if (e.code === 'KeyR') goHome();
  else if (e.code === 'KeyH') toggleHud();
  else if (e.code === 'ShiftLeft' || e.code === 'ShiftRight') toggleSprint();
});
window.addEventListener('keyup', (e) => keys.delete(e.code));
window.addEventListener('blur', () => keys.clear());

let dragging = false, lastPX = 0, lastPY = 0;
canvas.addEventListener('pointerdown', (e) => {
  dragging = true; lastPX = e.clientX; lastPY = e.clientY;
  canvas.classList.add('dragging');
  canvas.setPointerCapture(e.pointerId);
});
canvas.addEventListener('pointermove', (e) => {
  if (!dragging) return;
  const dx = e.clientX - lastPX, dy = e.clientY - lastPY;
  lastPX = e.clientX; lastPY = e.clientY;
  cam.yaw -= dx * 0.0042;
  cam.pitch = Math.min(1.25, Math.max(-0.25, cam.pitch + dy * 0.0032));
});
const endDrag = (e) => {
  dragging = false;
  canvas.classList.remove('dragging');
  try { canvas.releasePointerCapture(e.pointerId); } catch (_) { /* 已释放 */ }
};
canvas.addEventListener('pointerup', endDrag);
canvas.addEventListener('pointercancel', endDrag);
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  cam.dist = Math.min(45, Math.max(2.6, cam.dist * Math.exp(e.deltaY * 0.001)));
}, { passive: false });
window.addEventListener('contextmenu', (e) => e.preventDefault());

/* ============================================================ 手机 / 触屏操控：虚拟摇杆 + 按键
   ?touch=1 强制显示（PC 调试用），?touch=0 关闭；?hud=1 手机端启动时也默认展开左右面板。
   摇杆：左下圆盘，按住拖动 → 向量写进 touchMove（x 右为正=横移，y 前为正=前进；推得越远越快，中心 14% 死区）；
   画面单指拖拽转镜头沿用上面的 canvas pointer 逻辑（和摇杆各占各的触点，互不抢）；
   按键：面板（显隐左右两块 HUD）/ 升 / 飞行·落地 / 加速 / 降 / 回出生点。升、降是按住生效，走路时按住会自动切到飞行。 */

const touchMove = { x: 0, y: 0 };
const touchHold = { up: 0, down: 0 };
const coarsePointer = !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
const touchUIOn = qs.get('touch') === '1' || (qs.get('touch') !== '0' && coarsePointer);

function toggleHud(force) {
  const off = force === undefined ? !document.body.classList.contains('hud-off') : !!force;
  document.body.classList.toggle('hud-off', off);
  const b = $('tbHud');
  if (b) { b.classList.toggle('on', !off); b.textContent = off ? '面板' : '收起'; }
}

if (touchUIOn) {
  document.body.classList.add('touch-on');
  /* 手机端默认先收起左右两块面板（全屏看城；左上角留一行迷你性能字）；点「面板」展开，再点变回「收起」 */
  toggleHud(qs.get('hud') === '1' ? false : true);
}

{
  const joyBase = $('joyBase'), joyKnob = $('joyKnob');
  let joyPid = -1;
  const joySet = (cx, cy) => {
    const r = joyBase.getBoundingClientRect();
    const R = Math.max(24, r.width * 0.5 - 14);
    let dx = cx - (r.left + r.width / 2), dy = cy - (r.top + r.height / 2);
    const len = Math.hypot(dx, dy);
    if (len > R) { dx *= R / len; dy *= R / len; }
    joyKnob.style.transform = `translate(-50%, -50%) translate(${dx.toFixed(1)}px, ${dy.toFixed(1)}px)`;
    const nx = dx / R, ny = -dy / R;                 // 屏幕 y 向下，取反成“前为正”
    const m = Math.hypot(nx, ny), dead = 0.14;
    if (m < dead) { touchMove.x = 0; touchMove.y = 0; return; }
    const k = Math.min(1, (m - dead) / (1 - dead)) / m;
    touchMove.x = nx * k; touchMove.y = ny * k;
  };
  const joyReset = () => {
    joyPid = -1; touchMove.x = 0; touchMove.y = 0;
    joyKnob.style.transform = 'translate(-50%, -50%)';
    joyBase.classList.remove('on');
  };
  joyBase.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    joyPid = e.pointerId;
    try { joyBase.setPointerCapture(e.pointerId); } catch (_) { /* 不支持捕获也能用 */ }
    joyBase.classList.add('on');
    joySet(e.clientX, e.clientY);
  });
  joyBase.addEventListener('pointermove', (e) => { if (e.pointerId === joyPid) joySet(e.clientX, e.clientY); });
  joyBase.addEventListener('pointerup', (e) => { if (e.pointerId === joyPid) joyReset(); });
  joyBase.addEventListener('pointercancel', (e) => { if (e.pointerId === joyPid) joyReset(); });

  const bindHold = (id, key) => {
    const el = $(id);
    if (!el) return;
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      if (!player.fly) toggleFly(true);              // 走路时按住升/降 = 直接起飞
      touchHold[key] = 1;
      el.classList.add('pressed');
      try { el.setPointerCapture(e.pointerId); } catch (_) { /* 同上 */ }
    });
    const rel = () => { touchHold[key] = 0; el.classList.remove('pressed'); };
    el.addEventListener('pointerup', rel);
    el.addEventListener('pointercancel', rel);
    el.addEventListener('lostpointercapture', rel);
  };
  bindHold('tbUp', 'up');
  bindHold('tbDown', 'down');

  const bindTap = (id, fn) => {
    const el = $(id);
    if (!el) return;
    el.addEventListener('click', (e) => { e.preventDefault(); fn(); });
  };
  bindTap('tbFly', () => toggleFly());
  bindTap('tbSprint', () => toggleSprint());
  bindTap('tbHome', () => goHome());
  bindTap('tbHud', () => toggleHud());
}

window.addEventListener('blur', () => {
  touchMove.x = 0; touchMove.y = 0; touchHold.up = 0; touchHold.down = 0;
  const jb = $('joyBase'); if (jb) jb.classList.remove('on');
});

function toggleFly(force) {
  player.fly = force === undefined ? !player.fly : !!force;
  if (!player.fly) player.vy = 0;
  syncFlyUI();
}
function syncFlyUI() {
  $('btnFly').classList.toggle('on', player.fly);
  $('btnFly').textContent = player.fly ? '飞行中（F 落地）' : '飞行模式（F）';
  const tb = $('tbFly');
  if (tb) { tb.classList.toggle('on', player.fly); tb.textContent = player.fly ? '落地' : '飞行'; }
  const up = $('tbUp'), dn = $('tbDown');
  if (up) up.classList.toggle('dim', !player.fly);
  if (dn) dn.classList.toggle('dim', !player.fly);
}
function toggleSprint(force) {
  sprintOn = force === undefined ? !sprintOn : !!force;
  syncSprintUI();
}
function syncSprintUI() {
  const b = $('btnSprint');
  if (!b) return;
  b.classList.toggle('on', sprintOn);
  b.textContent = sprintOn ? '加速模式：开（Shift 切换）' : '普通速度（Shift 切换）';
  const tb = $('tbSprint');
  if (tb) tb.classList.toggle('on', sprintOn);
}
function goHome() {
  if (!plan) return;
  motion = '';
  const sp = plan.spawn || { x: 0, z: 0, yaw: 0 };
  player.x = sp.x; player.z = sp.z;
  player.y = groundAt(player.x, player.z, islHex(player.x, player.z));
  player.vx = player.vz = player.vy = 0;
  cam.yaw = sp.yaw !== undefined ? sp.yaw : plan.spawnYaw || 0; cam.pitch = 0.2; cam.dist = 9;
  player.yaw = cam.yaw + Math.PI;
  player.speed = 0;
  toggleFly(false);
}

/* ============================================================ 角色与碰撞 */

const PLAYER_R = 0.5;

function resolveCollision(px, pz) {
  let rx = px, rz = pz;
  const hc = (hybrid && hybrid.enabled) ? hybrid.collider : null;
  forEachNearInst(plan, rx, rz, 64, (k) => {
    if (!ray.isBuildingKept(k)) return;
    /* 楼是带朝向的盒子：先把人换到楼自身局部坐标，按轴对齐盒推出去，再转回世界。
       被 3D 替身楼换掉的那栋用握手楼自己的占地盒，别让旧 30×40 楼的碰撞圈挡住人靠近看。 */
    const useHc = !!(hc && k === hc.k);
    const c = useHc ? hc.cs : plan.cs[k];
    const s = useHc ? hc.sn : plan.sn[k];
    const dx = rx - (useHc ? hc.x : plan.x[k]), dz = rz - (useHc ? hc.z : plan.z[k]);
    const lx = c * dx - s * dz, lz = s * dx + c * dz;
    const hw = (useHc ? hc.w : plan.w[k]) * 0.5 + PLAYER_R;
    const hd = (useHc ? hc.d : plan.d[k]) * 0.5 + PLAYER_R;
    if (lx > -hw && lx < hw && lz > -hd && lz < hd) {
      const ox = hw - Math.abs(lx), oz = hd - Math.abs(lz);
      let nx = lx, nz = lz;
      if (ox < oz) nx = lx >= 0 ? hw : -hw;
      else nz = lz >= 0 ? hd : -hd;
      rx = (useHc ? hc.x : plan.x[k]) + (c * nx + s * nz);
      rz = (useHc ? hc.z : plan.z[k]) + (-s * nx + c * nz);
    }
  });
  return [rx, rz];
}

function updatePlayer(dt) {
  /* 键盘 ±1 + 手机摇杆模拟量（-1..1）叠加；走路按向量长度给速度（摇杆推一半走一半速，键盘斜向仍满速） */
  const fwd = Math.max(-1, Math.min(1, (keys.has('KeyW') || keys.has('ArrowUp') ? 1 : 0) - (keys.has('KeyS') || keys.has('ArrowDown') ? 1 : 0) + touchMove.y));
  const strafe = Math.max(-1, Math.min(1, (keys.has('KeyD') || keys.has('ArrowRight') ? 1 : 0) - (keys.has('KeyA') || keys.has('ArrowLeft') ? 1 : 0) + touchMove.x));
  const sprint = sprintOn;
  const cy = cam.yaw, cp = Math.cos(cam.pitch), sp = Math.sin(cam.pitch);

  if (!player.fly) {
    const fx = -Math.sin(cy), fz = -Math.cos(cy);
    const rx = -fz, rz = fx;
    let dx = fx * fwd + rx * strafe, dz = fz * fwd + rz * strafe;
    const len = Math.hypot(dx, dz);
    const spd = sprint ? SPRINT_WALK : 4.8;
    let tx = 0, tz = 0;
    if (len > 0.01) { const k = spd * Math.min(1, len); tx = dx / len * k; tz = dz / len * k; }
    const acc = 1 - Math.exp(-dt * 12);
    player.vx += (tx - player.vx) * acc;
    player.vz += (tz - player.vz) * acc;

    let nx = player.x + player.vx * dt;
    let nz = player.z + player.vz * dt;
    const lim = plan.half - 1.5;
    nx = Math.min(lim, Math.max(-lim, nx));
    nz = Math.min(lim, Math.max(-lim, nz));
    if (!cs2Mode) for (let it = 0; it < 2; it++) { const r = resolveCollision(nx, nz); nx = r[0]; nz = r[1]; }

    const mx = nx - player.x, mz = nz - player.z;
    player.x = nx; player.z = nz;
    /* 落在海岛地面上（台地 / 路面 / 桥面 / 水面高度）：地形整平后草地=人行道顶，沥青/桥面由段表接住 */
    const fy = groundAt(player.x, player.z, player.y);
    player.y += (fy - player.y) * Math.min(1, dt * 14);
    player.speed = Math.hypot(mx, mz) / Math.max(dt, 1e-4);
    if (Math.hypot(mx, mz) > dt * 0.6) {
      player.yaw = lerpAngle(player.yaw, Math.atan2(mx, mz), 1 - Math.exp(-dt * 14));
    }
  } else {
    // 飞行：W / 摇杆前推 朝镜头看的方向飞，Space / C / 升·降键 垂直升降
    const spd = sprint ? SPRINT_FLY : 28;
    const fx3 = -Math.sin(cy) * cp, fy3 = -sp, fz3 = -Math.cos(cy) * cp;
    const rx = Math.cos(cy), rz = -Math.sin(cy);
    const up = (keys.has('Space') ? 1 : 0) - (keys.has('KeyC') || keys.has('ControlLeft') ? 1 : 0) + touchHold.up - touchHold.down;
    let dx = fx3 * fwd + rx * strafe, dy = fy3 * fwd + up, dz = fz3 * fwd + rz * strafe;
    const len = Math.hypot(dx, dy, dz);
    let tx = 0, ty = 0, tz = 0;
    if (len > 0.01) { const k = spd * Math.min(1, len); tx = dx / len * k; ty = dy / len * k; tz = dz / len * k; }
    const acc = 1 - Math.exp(-dt * 6);
    player.vx += (tx - player.vx) * acc;
    player.vy += (ty - player.vy) * acc;
    player.vz += (tz - player.vz) * acc;
    const lim = plan.half - 1.5;
    player.x = Math.min(lim, Math.max(-lim, player.x + player.vx * dt));
    player.z = Math.min(lim, Math.max(-lim, player.z + player.vz * dt));
    const floorY = groundAt(player.x, player.z, player.y) + 0.45;
    player.y = Math.min(900, Math.max(floorY, player.y + player.vy * dt));
    player.speed = Math.hypot(player.vx, player.vy, player.vz);
    if (Math.hypot(player.vx, player.vz) > 2) {
      player.yaw = lerpAngle(player.yaw, Math.atan2(player.vx, player.vz), 1 - Math.exp(-dt * 6));
    }
  }
}

function updateCamera() {
  const ty = player.y + 1.55;
  const cp = Math.cos(cam.pitch), sp = Math.sin(cam.pitch);
  camera.position.set(
    player.x + Math.sin(cam.yaw) * cp * cam.dist,
    Math.max(0.35, ty + sp * cam.dist),
    player.z + Math.cos(cam.yaw) * cp * cam.dist,
  );
  camera.lookAt(player.x, ty, player.z);
}

/* ============================================================ 真实地图地形 + skyline 全部路网（地面路 / 高速 / 高架桥 / 匝道同一套段表；楼用 skyline 沿街楼栋 × RAY 函数楼） */

async function loadGeneratedTerrain() {
  if (islPack) return;
  const base = './data/';
  const [metaRes, skyMetaRes, terrRes, roadRes, structRes, marksRes, wallsRes, bldRes, waterRes] = await Promise.all([
    fetch(base + 'cityplan.json'), fetch(base + 'skyline-terrain.json'),
    fetch(base + 'skyline-terrain.bin'), fetch(base + 'skyline-roads.json'),
    fetch(base + 'skyline-structs.json'), fetch(base + 'skyline-marks.bin.gz'),
    pure3d ? fetch(base + 'skyline-walls.bin.gz') : Promise.resolve(null), fetch(base + 'skyline-buildings.bin.gz'),
    fetch(base + 'skyline-water.bin'),
  ]);
  if (!metaRes.ok) throw new Error(`读不到 ${base}cityplan.json（${metaRes.status}）`);
  if (!skyMetaRes.ok) throw new Error(`读不到 ${base}skyline-terrain.json（${skyMetaRes.status}）`);
  if (!terrRes.ok) throw new Error(`读不到 ${base}skyline-terrain.bin（${terrRes.status}）`);
  if (!roadRes.ok) throw new Error(`读不到 ${base}skyline-roads.json（${roadRes.status}）`);
  if (!bldRes.ok) throw new Error(`读不到 ${base}skyline-buildings.bin.gz（${bldRes.status}）`);
  const baseMeta = await metaRes.json();
  const skyMeta = await skyMetaRes.json();
  const roadRaw = await roadRes.json();
  const skyBuf = await terrRes.arrayBuffer();
  const gunzip = async (res) => {
    const b = await res.arrayBuffer();
    if (typeof DecompressionStream === 'undefined') return b;
    return await new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
  };
  /* 沿路两侧楼栋：默认 RAY 与 ?pure3d=1 共用同一份坐标（由 tools/bake-skyline-buildings.mjs 沿真实路网两侧布点，已精确避让路面） */
  skyBldBuf = await gunzip(bldRes);
  showLoading('读取真实地图地形…', 'skyline 最新 America / Barrier Island 高度场（14.336 km）');
  await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 20)));
  const H = decodeSkylineHeights(skyBuf, skyMeta);
  /* 真实水域遮罩（WaterSystem depth>0.08，1024² Uint8）：没这个文件就退回全图整面水层 */
  let waterMask = null;
  try { if (waterRes && waterRes.ok) waterMask = new Uint8Array(await waterRes.arrayBuffer()); } catch (e) { waterMask = null; }
  if (waterMask && waterMask.length !== (skyMeta.n | 0) * (skyMeta.n | 0)) waterMask = null;
  const gt = loadSkylineTerrainPack(H, skyMeta, { spawn: baseMeta.spawn, water: waterMask });
  showLoading('打包统一路网…', '全部车行路/高速/高架桥/铁路/地铁 · 10 m 段表 + nstrip 节点面/侧墙轮廓');
  await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 20)));
  const rp = buildSkylineRoadPack(roadRaw, { mapHalf: skyMeta.mapHalf });
  roadWalk = buildRoadWalkIndex(roadRaw);   /* CPU 侧落脚索引：角色贴沥青/人行道/桥面/路口面走（v8） */
  roadPack = rp;
  terrainGen = gt;
  islPack = gt;
  islMeta = {
    ...baseMeta, ...skyMeta,
    nInst: baseMeta.nInst, spawn: gt.spawn, seed: 0,
    mapHalf: skyMeta.mapHalf, terrainHalf: skyMeta.terrainHalf,
  };
  islBytes = skyBuf.byteLength + skyBldBuf.byteLength;
  /* ?pure3d=1：RAY 一帧都不画，不往 RAY 注入地形/路网纹理（也不计它们的显存） */
  if (!pure3d) {
    ray.setIsland(gt);
    ray.setRoadLayer(rp);
    islVram = 0;
    for (const t of Object.values(gt.textures)) islVram += (t.image && t.image.data ? t.image.data.byteLength : 0);
    for (const t of Object.values(rp.textures)) islVram += (t.image && t.image.data ? t.image.data.byteLength : 0);
  }
  /* 游戏原生标线网格（skyline-marks.bin.gz）：默认纯 RAY 与 ?pure3d=1 都要读——
     纯 RAY：buildSkylineMarksPack 打包成纹理，进 RAY 全屏着色器逐像素查表（0 三角面 / 0 绘制调用）；pure3d：同一份 buf 给 3D 标线网格，不打包 RAY 查表纹理 */
  let marksBufAll = null, marksPack = null;
  if (marksRes && marksRes.ok) {
    try {
      marksBufAll = await gunzip(marksRes);
      if (!pure3d) {
        showLoading('打包真实标线…', '游戏原生标线网格 → RAY 查表（车道线 / 边线 / 斑马线 / 白色中心线）');
        marksPack = buildSkylineMarksPack(marksBufAll, { mapHalf: skyMeta.mapHalf });
        ray.setMarksLayer(marksPack);
        if (marksPack) {
          for (const t of Object.values(marksPack.textures)) islVram += (t.image && t.image.data ? t.image.data.byteLength : 0);
          console.info(`[函数城市] 真实标线层（RAY 查表，0 三角面 / 0 绘制调用）：${marksPack.meta.nTris} 三角 → 8 m 粗格引用 ${marksPack.meta.totalRefs}（单格最多 ${marksPack.meta.maxCellRefs}），` +
            `纹理 ${(marksPack.meta.bytes / 1048576).toFixed(1)} MB（${marksPack.meta.rows}×2048 + ref ${marksPack.meta.refRows}×2048），打包 ${marksPack.meta.buildMs.toFixed(0)} ms`);
        }
      }
    } catch (e) { console.warn('[函数城市] 标线网格加载/打包失败，RAY 标线层关闭', e); marksPack = null; if (!pure3d) ray.setMarksLayer(null); }
  } else console.warn('[函数城市] 没读到 skyline-marks.bin.gz，跳过标线');
  rp.marksPack = marksPack;
  console.info(`[函数城市] 统一路网：${rp.meta.nSegs} 段（道路/轨道 ${rp.meta.nRoadSegs}：贴地 ${rp.meta.nGround} / 高架桥 ${rp.meta.nElev}）+ ${rp.meta.nJuncs} 块路口面（沥青 ${rp.meta.nJuncAsph} / 转角人行道 ${rp.meta.nJuncSide} / 道砟 ${rp.meta.nJuncBall} / 地铁混凝土 ${rp.meta.nJuncConc}），` +
    `引用 ${rp.meta.totalRefs}，单格最多 ${rp.meta.maxCellRefs}，纹理 ${(rp.meta.bytes / 1024).toFixed(0)} KB；标线改用真实标线网格查表，护栏侧墙仍由 RAY 公式绘制，节点墙片 ${rp.meta.nWallPieces}`);
  /* 3D 道路结构叠加层（可选）：读不到结构化数据就只少 3D 这一层，不影响 RAY 路网 */
  if (structRes.ok) {
    try {
      const structRaw = await structRes.json();
      let marksBuf = null, wallsBuf = null;
      /* 标线网格：?pure3d=1 传统光栅路线叠 3D 标线网格（同一份 marksBufAll）；默认纯 RAY 不叠 3D 标线（会涨三角面 / DC），标线在 RAY 里查表画；
         护栏侧墙只有 ?pure3d=1 叠 3D 网格，纯 RAY 的护栏侧墙仍由 RAY 公式绘制 */
      if (pure3d && marksBufAll) marksBuf = marksBufAll;
      if (pure3d && wallsRes) { try { wallsBuf = await gunzip(wallsRes); } catch (e) { console.warn('[函数城市] 护栏侧墙网格解压失败，跳过墙', e); } }
      /* 纯 RAY 默认：3D 层只留桥墩 / 桥跨（标线在 RAY 查表，护栏侧墙、路面由 RAY 公式绘制）；
         ?pure3d=1：再补 3D 地形网格 / 路面网格 / 沿街建筑 / 3D 标线 / 3D 护栏侧墙。 */
      const opts = pure3d
        ? { bldBuf: skyBldBuf, roadRaw, terrainH: H, terrainMeta: skyMeta }
        : { structuresOnly: true };
      await initRoadStructs(structRaw, marksBuf, wallsBuf, opts);
    } catch (e) { console.warn('[函数城市] 3D 道路结构加载失败', e); }
  } else console.warn('[函数城市] 没读到 skyline-structs.json，跳过桥墩/桥跨/标线');
}

/* ============================================================ 3D 混合通道：出生点旁最近的楼换成模型管理器的平民握手楼 */

function pickSpawnNeighbor(pl) {
  const sp = pl.spawn || { x: 0, z: 0 };
  /* 握手楼替身尺寸 8.4×10.5 + 0.6 m 余量：只从能完整装下它的沿街楼里挑最近一栋，避免替身楼超出原地块压到路边 */
  const minW = 8.4 + 1.2, minD = 10.5 + 1.2;
  let best = -1, bd = Infinity;
  for (let k = 0; k < pl.n; k++) {
    if (pl.w[k] < minW || pl.d[k] < minD) continue;
    const dx = pl.x[k] - sp.x, dz = pl.z[k] - sp.z;
    const d = dx * dx + dz * dz;
    if (d < bd) { bd = d; best = k; }
  }
  return best;
}

/* ============================================================ 3D 道路结构叠加层：真实桥墩 / 桥跨（标线、护栏侧墙走 RAY 公式） */

async function initRoadStructs(structData, marksBuf, wallsBuf, opts = {}) {
  if (roadStructs || !structData || !terrainGen) return;
  showLoading(pure3d ? '接 3D 光栅静态城市层…' : '接道路结构 3D 层…', pure3d ? '地形 / 路面 / 沿街建筑 + 桥墩 / 桥跨 / 护栏侧墙 / 标线' : '桥墩 / 桥跨（标线在 RAY 里查表，护栏侧墙与路面由 RAY 公式求交）');
  await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
  const mod = await import('./road-structs-3d.js');
  roadStructs = await mod.createRoadStructsOverlay(renderer, camera, structData, marksBuf, wallsBuf, (x, z) => terrainGen.heightAt(x, z), opts);
  roadStructs.setHour(hour);
  if (pure3d) {
    rasterCity = createRasterCity(renderer, camera, roadStructs);
    rasterCity.setHour(hour);
    console.info('[函数城市] 纯光栅实验路线：天空 / 水面 / 地形 / 路网 / 建筑同场景直出，不经 RAY 合成');
  }
  syncOverlay();
  applyAllLayers();
  const oi = roadStructs.info();
  if (pure3d) {
    console.info(`[函数城市] 3D 静态城市层：地形 ${formatInt(oi.terrainTris)} 三角（${oi.terrainTiles} 块）· 路面 ${formatInt(oi.roadTris)} 三角（${oi.roadSegs} 段 / 高架 ${oi.roadElev} / 路口 ${oi.roadJuncs}；其中 路网(地面) ${formatInt(oi.roadTrisGround)} / 桥梁(高架段+高架路口) ${formatInt(oi.roadTrisBridge)}）· 沿街建筑 ${formatInt(oi.bldCount)} 栋（${oi.bldChunks} 块，最高 ${oi.bldMaxH} m）· 桥墩 ${oi.pillars}（${oi.pillarChunks} 块）· 桥跨 ${oi.spans}（桥墩+桥跨共 ${formatInt(oi.bridgeStructTris)} 三角）· 标线 ${formatInt(oi.marksTris)} 面（桥梁 ${formatInt(oi.marksBridgeTris)}）· 护栏侧墙 ${formatInt(oi.wallsTris)} 面（桥梁 ${formatInt(oi.wallsBridgeTris)}）· 共 ${formatInt(oi.tris)} 三角面 / ${oi.meshes} 网格 · 建造 ${oi.buildMs} ms`);
  } else {
    console.info(`[函数城市] 道路结构 3D 叠加层（纯 RAY 默认）：桥墩 ${oi.pillars}（${oi.pillarChunks} 块）· 桥跨 ${oi.spans} · 护栏侧墙 ${formatInt(oi.wallsTris)} 面（由 RAY 公式绘制）· 共 ${formatInt(oi.tris)} 三角面 / ${oi.meshes} 网格 · 建造 ${oi.buildMs} ms`);
  }
}

/* RAY 只有一个 3D overlay 通道：路网结构层常驻，3D 替身楼开启时把它的场景并进同一张 RT */
function syncOverlay() {
  if (pure3d) return;   /* ?pure3d=1：3D 静态层直接上屏，不经过 RAY overlay 合成 */
  const hybOn = !!(hybrid && hybrid.enabled);
  if (roadStructs) {
    roadStructs.setExtraScenes(hybOn && hybrid ? [hybrid.scene] : []);
    if (roadStructs.enabled) { ray.setOverlay(roadStructs); return; }
  }
  ray.setOverlay(hybOn ? hybrid : null);
}

async function initHybrid() {
  if (hybrid || pure3d || qs.get('hybrid') === '0' || !plan) return;
  const k = pickSpawnNeighbor(plan);
  if (k < 0) return;
  const sp = plan.spawn || { x: 0, z: 0, yaw: 0 };
  const W = 8.4, D = 10.5, FLOORS = 5;
  const bx0 = plan.x[k], bz0 = plan.z[k];
  /* 替身楼放在旧楼地块里、出生点正前方约 26 m 的视线上（夹进旧楼占地内，留 0.6 m 余量），
     否则按旧楼中心摆 8.4×10.5 的小楼会偏到视野外。 */
  const sy = sp.yaw !== undefined ? sp.yaw : (plan.spawnYaw || 0);
  const fx = -Math.sin(sy), fz = -Math.cos(sy);
  const qx = sp.x + fx * 26, qz = sp.z + fz * 26;
  const c0 = plan.cs[k], s0 = plan.sn[k];
  const qdx = qx - bx0, qdz = qz - bz0;
  const qlx = c0 * qdx - s0 * qdz, qlz = s0 * qdx + c0 * qdz;
  const maxLx = Math.max(0, plan.w[k] * 0.5 - W * 0.5 - 0.6);
  const maxLz = Math.max(0, plan.d[k] * 0.5 - D * 0.5 - 0.6);
  const lx = Math.max(-maxLx, Math.min(maxLx, qlx));
  const lz = Math.max(-maxLz, Math.min(maxLz, qlz));
  const bx = bx0 + c0 * lx + s0 * lz;
  const bz = bz0 - s0 * lx + c0 * lz;
  /* 楼前脸（模型管理器 +z 朝街）转向出生点，玩家站在出生点就能看到正面 */
  const ry = Math.atan2(sp.x - bx, sp.z - bz);
  showLoading('建 3D 替身楼…', '模型管理器 · 贫民握手楼（混合通道）');
  await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
  const mod = await import('./hybrid-3d.js');
  hybrid = mod.createHybridOverlay(renderer, camera, { k, x: bx, z: bz, ry, w: W, d: D, floors: FLOORS });
  if (plan.by) hybrid.group.position.y = plan.by[k] || 0;
  hybrid.setHour(hour);
  ray.setHideBuilding(k);
  syncOverlay();
  console.info(`[函数城市] 3D 混合通道：楼 #${k}（${bx.toFixed(1)}, ${bz.toFixed(1)}）→ 贫民握手楼`,
    `${hybrid.info().meshes} 个网格 / ${hybrid.info().tris} 三角面 / 建造 ${hybrid.info().buildMs} ms`);
}

function setHybrid(on) {
  if (!hybrid) return false;
  hybrid.enabled = !!on;
  ray.setHideBuilding(hybrid.enabled ? hybrid.collider.k : -1);
  syncOverlay();
  return hybrid.enabled;
}

/* ============================================================ 按 skyline 沿街楼栋摆楼（skyline-buildings.bin → RAY 楼表） */

/* ============================================================ ?cs2=1 试验路线：CS2 原版地形 + 水域（第一阶段） */

async function regenerateCs2() {
  showLoading('加载 CS2 原版地形与水域…', '4096² 高度图 · 2048² 水深/流速 · 原版草/土/岩/沙贴图');
  await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 30)));
  const t0 = performance.now();
  try {
    cs2Pack = await loadCs2TerrainPack('./data/', { maxAnisotropy: renderer.capabilities.getMaxAnisotropy ? renderer.capabilities.getMaxAnisotropy() : 4 });
    showLoading('建 CS2 地形单 DC GPU clipmap 与水面…', `${cs2Pack.meta.n}² 高度场 · 8 级同心环 · 1 次绘制 · 4 级高度级联`);
    await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
    cs2World = createCs2TerrainWorld(renderer, camera, cs2Pack);
    cs2World.setHour(hour);
    /* 路网（第 2~3 步）：原版积木直段按存档地面边实例化（CS2 口径：每「变体×表面」1 组全局实例化 + 每帧逐实例视锥裁剪） */
    try {
      showLoading('加载 CS2 原版路网积木与地面边…', '按存档升级/高程标志组合的积木直段 · 地面边 + 高架/桥/匝道边 · 全局实例化 + 逐实例视锥裁剪');
      await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
      cs2Roads = await loadCs2RoadsPack('./data/', { maxAnisotropy: renderer.capabilities.getMaxAnisotropy ? renderer.capabilities.getMaxAnisotropy() : 4 });
      cs2RoadsWorld = createCs2RoadsWorld(cs2World, cs2Roads, cs2LodOpts);
      if (cs2Roads.mask) cs2World.setRoadMask(cs2Roads.mask.tex);   /* 地形在路网走廊处裁剪（CS2：路网几何即地表） */
      const ri = cs2RoadsWorld.info();
      console.info(`[函数城市] ?cs2=1 路网积木：${ri.edges} 条地面边 / ${ri.roadGroups} 个地面绘制组 · ${ri.elevEdges} 条高架/桥/匝道边 / ${ri.elevRoadGroups} 个高架绘制组（同材质表面合组，CS2 MergeGroups + BatchLodJob + BatchCullingJob；箭头 1 组）/ ${formatInt(ri.tris)} 三角面 / 加载 ${ri.loadMs} ms · LOD ${ri.lod.levelOfDetail}×zoom ${ri.lod.zoom}（有效 ${ri.lod.effective.toFixed(3)}，fade ${ri.lod.crossFade ? '开' : '关'}）· 512m 空间格 + 路口/标线分块 ${ri.surfChunks.juncTotal}/${ri.surfChunks.linesTotal} 块`);
    } catch (err) {
      console.warn('[函数城市] CS2 路网积木加载失败（只显示地形+水）', err);
      cs2RoadsWorld = null;
    }
    /* 桥梁支撑（第 4 步）：原版桥墩（Game.Objects.Pillar，含四类桥的桥塔/塔座/横梁/墩帽）+ 桥跨上部结构（拱肋 / 主缆吊索 / 斜拉索） */
    try {
      showLoading('加载 CS2 原版桥墩与桥跨…', '存档 Pillar 实体 + 原版墩 prefab 几何 · 混凝土 #bcb8ae · 逐实例视锥裁剪');
      await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
      cs2Pillars = await loadCs2PillarsPack('./data/');
      cs2PillarsWorld = createCs2PillarsWorld(cs2World, cs2Pillars, {});
      const pi = cs2PillarsWorld.info();
      console.info(`[函数城市] ?cs2=1 桥梁支撑：桥墩 ${formatInt(pi.pillars)} 个 + 桥跨上部结构 ${pi.spans} 跨 / ${pi.groups} 组原版墩 prefab / ${formatInt(pi.tris)} 三角面（满配）/ ${(pi.bytes / 1048576).toFixed(2)} MB / 加载 ${pi.loadMs} ms`);
    } catch (err) {
      console.warn('[函数城市] CS2 桥墩/桥跨加载失败（高架/桥面下方留空）', err);
      cs2PillarsWorld = null;
    }
    let spawn = { x: -1.135, z: 814.3, yaw: 0.265 };
    try {
      const r = await fetch('./data/cityplan.json');
      if (r.ok) { const j = await r.json(); if (j.spawn) spawn = j.spawn; }
    } catch (_) { /* 用默认出生点 */ }
    const good = (x, z) => {
      const h = cs2Pack.heightAt(x, z);
      if (h < 1.2 || h > 90) return false;
      const hx1 = cs2Pack.heightAt(x + 6, z), hz1 = cs2Pack.heightAt(x, z + 6);
      return Math.abs(hx1 - h) < 6 && Math.abs(hz1 - h) < 6;
    };
    let sx = spawn.x, sz = spawn.z;
    if (!good(sx, sz)) {
      outer: for (let r = 150; r <= 2400; r += 150) {
        for (let a = 0; a < 24; a++) {
          const x = spawn.x + Math.cos(a / 24 * Math.PI * 2) * r, z = spawn.z + Math.sin(a / 24 * Math.PI * 2) * r;
          if (good(x, z)) { sx = x; sz = z; break outer; }
        }
      }
    }
    plan = {
      half: cs2Pack.half - 4,
      spawn: { x: sx, z: sz, yaw: spawn.yaw || 0 }, spawnYaw: spawn.yaw || 0,
      n: 0, kindCount: KINDS.map(() => 0),
      grid: { n: 0, cell: 0, usedCells: 0, maxPerCell: 0, total: 0 },
    };
    applyAllLayers();
    genMs = performance.now() - t0;
    goHome();
    updateCamera();
    const tw0 = performance.now();
    cs2World.prewarm(camera);
    const wi = cs2World.info();
    console.info(`[函数城市] ?cs2=1 试验路线（地形+水域）：4096² 原生存档高度场 · 单 DC GPU clipmap（${wi.clipAxis}² 顶点 / ${formatInt(wi.terrainTris)} 三角 / 8 级同心环 / 近 ${wi.nearStep.toFixed(2)} m–远 ${wi.farStep.toFixed(0)} m）· 加载 ${cs2Pack.loadMs} ms · 出生点 (${sx.toFixed(1)}, ${sz.toFixed(1)}) 高程 ${cs2Pack.heightAt(sx, sz).toFixed(2)} m`);
    hideLoading();
    prevNow = performance.now();
    lastHud = 0;
  } catch (err) {
    console.error('[函数城市] CS2 试验路线加载失败', err);
    hideLoading();
    showBanner(`CS2 试验路线加载失败：${err.message || err}`);
  }
}

async function regenerate() {
  if (cs2Mode) { await regenerateCs2(); return; }
  showLoading('加载 skyline 地形与路网…', '第一步：真实地图地形 + 统一路网（地面路 / 高速 / 高架桥 / 匝道）');
  await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 30)));
  const t0 = performance.now();
  try {
    await loadGeneratedTerrain();
    showLoading('摆函数楼…', 'skyline 沿路两侧楼栋 → 高楼矮楼随机混合，楼底照烘焙基础高度贴地');
    await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 20)));
    const p = buildRoadsidePlan(skyBldBuf, islMeta.mapHalf, {
      cell: 96, spawn: terrainGen.spawn || islMeta.spawn,
      heightAt: (x, z) => terrainGen.heightAt(x, z),
    });
    plan = p;
    if (!pure3d) ray.setInstPlan(plan);   /* ?pure3d=1：不建 RAY 楼表纹理 */
    genMs = performance.now() - t0;
    if (precompileP) {
      showLoading('编译着色器…', '显卡并行编译中，稍等片刻');
      await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
      await precompileP;
    }
    goHome();
    await initHybrid();
    if (!hideBld) setHybrid(false);
    hideLoading();
    prevNow = performance.now();
    lastHud = 0;
  } catch (err) {
    console.error('[函数城市] RAY 加载失败', err);
    hideLoading();
    showBanner(`RAY 加载失败：${err.message || err}`);
  }
}

/* ============================================================ 性能面板 */

const frameDt = [];   // 最近 180 帧的帧间隔（ms）
const cpuMs = [];     // 最近 180 帧的主线程耗时（ms）
const fpsGraph = $('fpsGraph');
const fpsCtx = fpsGraph.getContext('2d');

/* 显卡帧耗时：包住每帧那一次绘制，用 EXT_disjoint_timer_query_webgl2 异步取回，不阻塞渲染。 */
function createFrameGpuTimer(ren) {
  const off = { supported: false, begin() { return null; }, end() {}, poll() {}, reset() {}, avg: 0, count: 0, pendingCount: 0, clearSamples() {} };
  if (window.__gpuProf && window.__gpuProf.on) return off;
  const gl = ren.getContext();
  let ext = null;
  try { ext = gl.getExtension('EXT_disjoint_timer_query_webgl2'); } catch (_) { ext = null; }
  if (!ext) return off;
  const pending = [];
  const samples = [];
  let ok = true;
  return {
    get supported() { return ok; },
    begin() {
      if (!ok) return null;
      try { const q = gl.createQuery(); gl.beginQuery(ext.TIME_ELAPSED_EXT, q); return q; }
      catch (_) { ok = false; return null; }
    },
    end(q) {
      if (!q) return;
      try { gl.endQuery(ext.TIME_ELAPSED_EXT); pending.push(q); }
      catch (_) { try { gl.deleteQuery(q); } catch (_) {} }
    },
    poll() {
      if (!ok) return;
      let disjoint = false;
      try { disjoint = gl.getParameter(ext.GPU_DISJOINT_EXT); } catch (_) {}
      if (disjoint) {
        for (const q of pending) { try { gl.deleteQuery(q); } catch (_) {} }
        pending.length = 0; samples.length = 0; return;
      }
      while (pending.length) {
        const q = pending[0];
        let avail = false;
        try { avail = gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE); } catch (_) { break; }
        if (!avail) break;
        let ns = 0;
        try { ns = gl.getQueryParameter(q, gl.QUERY_RESULT); } catch (_) {}
        try { gl.deleteQuery(q); } catch (_) {}
        pending.shift();
        if (ns > 0) { samples.push(ns / 1e6); if (samples.length > 60) samples.shift(); }
      }
    },
    get avg() { return samples.length ? samples.reduce((a, b) => a + b, 0) / samples.length : 0; },
    get p95() {
      if (!samples.length) return 0;
      const s = samples.slice().sort((a, b) => a - b);
      return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))];
    },
    get count() { return samples.length; },
    get samples() { return samples; },
    get pendingCount() { return pending.length; },
    clearSamples() { samples.length = 0; },
    reset() {
      for (const q of pending) { try { gl.deleteQuery(q); } catch (_) {} }
      pending.length = 0; samples.length = 0;
    },
  };
}
const gpuTimer = createFrameGpuTimer(renderer);

let gpuName = '—';
{
  const gl = renderer.getContext();
  const dbg = gl.getExtension('WEBGL_debug_renderer_info');
  if (dbg) gpuName = gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || gpuName;
  else gpuName = gl.getParameter(gl.RENDERER) || gpuName;
  $('s-gpu').textContent = gpuName;
  $('s-engine').textContent = renderer.capabilities.isWebGL2 ? 'WebGL2' : 'WebGL1';
}

function drawFpsGraph() {
  const W = fpsGraph.width, H = fpsGraph.height;
  fpsCtx.clearRect(0, 0, W, H);
  const n = frameDt.length;
  if (!n) return;
  const bw = W / 180;
  const span = 34; // ms 满格
  for (let i = 0; i < n; i++) {
    const v = frameDt[i];
    const h = Math.min(1, v / span) * (H - 6);
    const x = W - (n - i) * bw;
    fpsCtx.fillStyle = v < 17.5 ? '#58cf88' : v < 25 ? '#ffd166' : '#ff7a7a';
    fpsCtx.fillRect(x, H - h, Math.max(1, bw - 1), h);
  }
  // 16.7 ms 参考线
  const y = H - (16.7 / span) * (H - 6);
  fpsCtx.fillStyle = 'rgba(255,255,255,.22)';
  fpsCtx.fillRect(0, y, W, 1);
}

function refreshHUD() {
  /* H 隐藏界面时（只剩画布 + 左上角一行文字）：整个面板 / FPS 曲线图都不刷，走 refreshMiniHud */
  if (document.body.classList.contains('hud-off')) return;
  const n = frameDt.length;
  if (!n) return;

  const sorted = frameDt.slice().sort((a, b) => a - b);
  const avg = frameDt.reduce((a, b) => a + b, 0) / n;
  const p95 = sorted[Math.min(n - 1, Math.floor(n * 0.95))];
  const mx = sorted[n - 1];
  const fps = 1000 / Math.max(avg, 0.01);
  const cpuNow = cpuMs.length ? cpuMs.reduce((a, b) => a + b, 0) / cpuMs.length : 0;

  setText('s-fps', fps.toFixed(1), fps >= 50 ? 'good' : fps >= 30 ? 'warn' : 'bad');
  setText('s-frame', `${avg.toFixed(1)} / ${p95.toFixed(1)} ms`);
  setText('s-frameMax', `${mx.toFixed(1)} ms`);
  setText('s-cpu', `${cpuNow.toFixed(2)} ms`);
  if (gpuTimer.supported) {
    $('rowGpuTime').hidden = false;
    setText('s-gputime', gpuTimer.count ? `${gpuTimer.avg.toFixed(2)} / ${gpuTimer.p95.toFixed(2)} ms` : '测量中…');
  } else {
    $('rowGpuTime').hidden = true;
  }

  /* 整帧累计口径：一帧内所有 render pass（RAY 多遍 + 3D 网格 + 贴屏）都算进来 */
  const info = renderer.info;
  const ovObj = (roadStructs && roadStructs.enabled) ? roadStructs : (hybrid && hybrid.enabled ? hybrid : null);
  const ov = (ovObj && ovObj.lastDraw) ? ovObj.lastDraw : { calls: 0, tris: 0 };
  const callsAll = info.render.calls, trisAll = info.render.triangles;
  const fullCalls = Math.max(0, callsAll - ov.calls);
  const fullTris = Math.max(0, trisAll - ov.tris);
  setText('s-calls', ov.calls > 0
    ? `${formatInt(callsAll)} 次（全屏 ${formatInt(fullCalls)} · 3D 网格 ${formatInt(ov.calls)}）`
    : `${formatInt(callsAll)} 次（全屏 ${formatInt(fullCalls)}）`);
  setText('s-tris', ov.tris > 0
    ? `${formatInt(trisAll)} 面（全屏 ${formatInt(fullTris)} · 3D 网格 ${formatInt(ov.tris)}）`
    : `${formatInt(trisAll)} 面（全屏 ${formatInt(fullTris)}）`);
  const cw = renderer.domElement.width, ch = renderer.domElement.height;
  setText('s-res', `${cw}×${ch} @${renderer.getPixelRatio()}x · ${(cw * ch / 1e6).toFixed(2)} Mpx`);
  setText('s-passes', `${formatInt(fullCalls)} 遍全屏${ov.calls > 0 ? ' + 3D 叠加 1 层' : ''}`);
  setText('s-mem', `程序 ${info.programs ? info.programs.length : '—'} / 几何 ${formatInt(info.memory.geometries)} / 贴图 ${formatInt(info.memory.textures)}`);
  setText('s-heap', performance.memory ? (performance.memory.usedJSHeapSize / 1048576).toFixed(0) + ' MB' : '—（非 Chrome）');

  if (cs2Mode) {
    /* ?cs2=1 试验路线：3D 直出（地形 + 水 + 天空 + 路网层），0 全屏 RAY 遍；DC / 三角按 renderer 实际提交统计 */
    const ci = cs2World ? cs2World.info() : null;
    const rwi = cs2RoadsWorld ? cs2RoadsWorld.info() : null;
    const pwi = cs2PillarsWorld ? cs2PillarsWorld.info() : null;
    const pc = pwi ? pwi.cull : { groups: 0, insts: 0, pillars: 0, spans: 0, tris: 0, ms: 0, uploads: 0 };
    if (ci) {
      const rc = rwi ? rwi.cull : { groups: 0, edges: 0, elevGroups: 0, elevEdges: 0, ms: 0, uploads: 0, tris: 0, elevTris: 0, juncTris: 0, linesTris: 0, juncChunks: 0, juncChunksTotal: 0, linesChunks: 0, linesChunksTotal: 0, arrowsShown: 0, arrowsTotal: 0, lodHidden: 0, elevLodHidden: 0 };
      const rlod = rwi ? rwi.lod : { levelOfDetail: 0, zoom: 0, effective: 0, crossFade: false };
      const rVisTris = (rc.tris || 0) + (rc.elevTris || 0) + (rc.juncTris || 0) + (rc.linesTris || 0) + (rc.arrowsShown || 0) * 2 + (pc.tris || 0);
      setText('s-calls', rwi
        ? `${formatInt(callsAll)} 次（地形 1 + 水面 1 + 天空 1 + 地面路 ${rc.groups} 组（边 ${formatInt(rc.edges)}/${formatInt(rwi.edges)}）+ 高架/桥 ${rc.elevGroups} 组（边 ${formatInt(rc.elevEdges)}/${formatInt(rwi.elevEdges)}）+ 桥墩/桥跨 ${pc.groups} 组（墩 ${formatInt(pc.insts)}/${formatInt(pwi ? pwi.insts : 0)}）+ 路口 ${rc.juncChunks}/${rc.juncChunksTotal} 块 + 标线 ${rc.linesChunks}/${rc.linesChunksTotal} 块 + 箭头 ${formatInt(rc.arrowsShown)}/${formatInt(rc.arrowsTotal)}）`
        : `${formatInt(callsAll)} 次（地形 1 + 水面 1 + 天空 1）`);
      setText('s-tris', rwi
        ? `${formatInt(trisAll)} 面（地形 ${formatInt(ci.terrainTris)} + 水面/天空 1,090 + 路网可见 ${formatInt(rVisTris)}：地面直段 ${formatInt(rc.tris || 0)} + 高架/桥 ${formatInt(rc.elevTris || 0)} + 桥墩/桥跨 ${formatInt(pc.tris || 0)}/${formatInt(pwi ? pwi.tris : 0)} + 路口 ${formatInt(rc.juncTris || 0)}/${formatInt(rc.juncTrisTotal || 0)} + 标线 ${formatInt(rc.linesTris || 0)}/${formatInt(rc.linesTrisTotal || 0)} + 箭头 ${formatInt(rc.arrowsShown || 0)}）`
        : `${formatInt(trisAll)} 面（地形 ${formatInt(ci.terrainTris)} + 水面 2 + 天空球 ~1,088）`);
      setText('s-passes', rwi
        ? `3D 直出 1 遍 · CS2 LOD ${rlod.levelOfDetail}×zoom ${rlod.zoom}→${rlod.effective.toFixed(3)}${rlod.crossFade ? '·淡入' : ''}（隐藏边 ${rc.lodHidden}/${rc.elevLodHidden}）· 512m 三态 + 组/实例 + 分块裁剪 ${rc.ms} ms · 墩/跨视锥裁剪 ${pc.ms} ms`
        : `3D 直出 1 遍（无 RAY 全屏遍）`);
    }
    setText('s-seed', `地图 Barrier Island（America）· CS2 存档 ${cs2Pack ? cs2Pack.meta.source : '—'}`);
    setText('s-types', '地表 4 层原版贴图：Grass / Dirt / Rock / Sand（坡度 / 高度 / 水边混合）+ 对应 Normal');
    if (ci && cs2Pack) {
      const cm = cs2Pack.meta;
      setText('s-citySize', `CS2 原版地形 ${cm.n}²（14.336 km，${cs2Pack.cell.toFixed(2)} m/格，高程 ${cm.min}..${cm.max} m）+ 原版水域 2048²（水深 0..${cm.water.depthMax} m / 流速 ±${cm.water.flowMax}）· 试验路线 ?cs2=1`);
      setText('s-blocks', `单 DC GPU clipmap：8 级同心环 × 每级 16 格 · ${ci.clipAxis}×${ci.clipAxis} 顶点 · ${formatInt(ci.terrainTris)} 三角 · 近 ${ci.nearStep.toFixed(2)} m → 远 ${ci.farStep.toFixed(0)} m · 4 级高度级联`);
      setText('s-bld', pwi
        ? `桥墩 ${formatInt(pwi.pillars)} 个（原版 Pillar 实体：竖直墩 / 横向墩柱 / 墩帽 / 四类桥的桥塔）· 桥跨上部结构 ${pwi.spans} 跨（系杆拱肋 / 悬索主缆吊索 / 斜拉索 / 矮塔斜拉）· 混凝土 #bcb8ae（原版墩无材质）· 建筑：下一阶段（RAY 沿街楼）`
        : '未接入（下一阶段：高架节点/匝道裁短 → 高架标线/箭头 → 隧道 → 轨道 → RAY 沿街楼）');
      setText('s-ram', `${(cs2Pack.bytes / 1048576).toFixed(1)} MB 原始数据（4096² u16 高度 + 2048² RGBA 水图）+ 4 级高度级联 + 8 张 1024² 原版贴图`);
      setText('s-gen', `${genMs.toFixed(0)} ms（解压 4096² 高度场/水图 + 建 4 级高度级联 + 读 8 张贴图${rwi ? `；路网加载 ${rwi.loadMs} ms` : ''}${pwi ? `；桥墩/桥跨加载 ${pwi.loadMs} ms` : ''}）`);
      setText('s-vram', rwi
        ? `地形 1 份常驻几何（${formatInt(ci.terrainVerts)} 顶点 / ${formatInt(ci.terrainTris)} 三角）+ 水面 1 平面 + 地面路 ${rwi.roadGroups} 组（${formatInt(rwi.edges)} 边）+ 高架/桥 ${rwi.elevRoadGroups} 组（${formatInt(rwi.elevEdges)} 边）全局直段组合网格 · CS2 LOD 阈值裁边 + 桥墩/桥跨 ${pwi ? pwi.groups : 0} 组（${formatInt(pwi ? pwi.insts : 0)} 个实例，满配 ${formatInt(pwi ? pwi.tris : 0)} 三角）+ 路口 ${rwi.surfChunks.juncTotal} 块 / 标线 ${rwi.surfChunks.linesTotal} 块（512m 分块索引压缩，仍各 1 DC）· 无网格流式卸载`
        : `地形 1 份常驻几何（${formatInt(ci.terrainVerts)} 顶点 / ${formatInt(ci.terrainTris)} 三角）+ 水面 1 平面；无分块缓存、无流式加载`);
    }
    setText('s-warm', warmMs >= 1000 ? `${(warmMs / 1000).toFixed(1)} s（首帧）` : `${(warmMs / 1000).toFixed(2)} s（首帧）`);
  } else if (plan) {
    const pi = ray.planInfo();
    const kindsUsed = plan.kindCount.filter((c) => c > 0).length;
    const g = plan.grid;
    const mapKm = (plan.half * 2 / 1000).toFixed(1);
    setText('s-seed', islMeta && islMeta.name ? `地图 ${islMeta.name}（${islMeta.city || 'skyline'}）` : `地图 seed ${islMeta && islMeta.seed !== undefined ? islMeta.seed : '—'}`);
    {
      const rdM = roadPack && roadPack.meta;
      const oi = (roadStructs && roadStructs.info) ? roadStructs.info() : null;
      const rdTxt = rdM ? ` · 统一路网 ${rdM.nSegs} 段 + ${rdM.nJuncs} 块路口面（贴地 ${rdM.nGround} / 高架 ${rdM.nElev}；沥青 ${rdM.nJuncAsph} / 人行道 ${rdM.nJuncSide} / 道砟 ${rdM.nJuncBall} / 地铁 ${rdM.nJuncConc}）` : '';
      setText('s-types', `${KINDS.length} 类 RAY 楼型（本城用 ${kindsUsed} 类 · 沿街楼按楼高/临街宽随机映射）`);
      if (pure3d) {
        setText('s-citySize', `skyline 真实地形 + 统一路网 ${mapKm} × ${mapKm} km${rdTxt}${oi && oi.bldCount ? ` · 3D 静态层：地形 ${formatInt(oi.terrainTris)} 面 / 路面 ${formatInt(oi.roadTris)} 面 / 建筑 ${formatInt(oi.bldCount)} 栋` : ''}`);
        setText('s-blocks', oi && oi.bldCount ? `3D 沿街建筑 ${formatInt(oi.bldCount)} 栋（${oi.bldChunks} 个实例网格，最高 ${oi.bldMaxH} m；沿道路两侧布点，精确避让路面 + OBB 防重叠）` : `${formatInt(plan.n)} 栋上屏`);
        setText('s-bld', oi && oi.bldCount ? `${formatInt(oi.bldCount)} 栋（3D 实例化：平顶 / 坡屋顶 / 退台三种体量，程序立面 + 玻璃天空反射 + 底层店面 + 屋顶，远景窗格淡出）` : '—');
        setText('s-ram', `${(islBytes / 1048576).toFixed(1)} MB（skyline 地形高度场 + 沿街楼栋数据）${oi ? `；3D 静态层 地形 ${formatInt(oi.terrainTris)} 面 / 路面 ${formatInt(oi.roadTris)} 面 / 建筑 ${oi.bldCount} 栋 / 桥墩 ${oi.pillars} / 桥跨 ${oi.spans} / 护栏侧墙 ${formatInt(oi.wallsTris)} 面 / 标线 ${formatInt(oi.marksTris)} 面` : ''}`);
        setText('s-gen', `${genMs.toFixed(0)} ms（skyline 地形/路网读入 + 3D 静态层建网格；不编译 RAY、不建 RAY 贴图）`);
        setText('s-vram', oi ? `${(oi.bytes / 1048576).toFixed(1)} MB（3D 静态层数据：地形 / 路面 / 建筑 / 桥墩 / 桥跨 / 标线 / 侧墙；RAY 贴图未创建）` : '—（3D 静态层未就绪）');
      } else {
        const hyTxt = hybrid ? ` + 出生点 3D 握手楼 1 栋（${hybrid.info().tris} 面，overlay 深度合成）` : '';
        const stTxt = oi ? ` · 3D 结构叠加层：桥墩 ${oi.pillars} / 桥跨 ${oi.spans}（护栏侧墙由 RAY 公式绘制）` : '';
        setText('s-citySize', `skyline 真实地形 + 统一路网 ${mapKm} × ${mapKm} km${rdTxt} · 纯 RAY 像素求交（地形 / 路面 / 高架 / 函数楼）${stTxt}`);
        setText('s-blocks', `${formatInt(plan.n)} 栋上屏 · 沿道路两侧布点（已避让路面）· 楼格 ${g.n}×${g.n}（${g.cell} m，有楼 ${formatInt(g.usedCells)} 格，单格最多 ${g.maxPerCell} 栋）`);
        setText('s-bld', `${formatInt(pi.buildings)} 栋（RAY 函数楼：skyline 沿街坐标 / 朝向 / 宽深高，高楼矮楼随机混合，楼底照烘焙基础贴地，程序窗格 OBB 求交 0 三角面）${hyTxt} · 楼格引用 ${formatInt(g.total)} 条`);
        const mkM = roadPack && roadPack.marksPack && roadPack.marksPack.meta;
        setText('s-ram', `${(islBytes / 1048576).toFixed(1)} MB（skyline 地形高度场 + 沿街楼栋数据）+ 路网纹理 ${rdM ? (rdM.bytes / 1024).toFixed(0) + ' KB' : '—'}（${rdM ? `${rdM.totalRefs} 引用 / 单格最多 ${rdM.maxCellRefs}` : ''}）` +
          `${mkM ? ` + 真实标线纹理 ${(mkM.bytes / 1048576).toFixed(1)} MB（${formatInt(mkM.nTris)} 三角 → 8 m 格引用 ${formatInt(mkM.totalRefs)}，RAY 查表 0 三角面 / 0 绘制调用）` : '（标线层未加载）'}；3D 结构层 桥墩 ${oi ? oi.pillars : 0} / 桥跨 ${oi ? oi.spans : 0}（护栏侧墙走 RAY 公式）`);
        setText('s-gen', `${genMs.toFixed(0)} ms（skyline 地形/路网打包 + 沿街楼栋索引 + 3D 结构层 + 上传纹理）`);
      }
      if (!pure3d) {
        const buildVram = (pi.buildBytes || 0) + (pi.blockBytes || 0) + (pi.refBytes || 0) + (pi.attBytes || 0) + (pi.featBytes || 0);
        setText('s-vram', `${((buildVram + islVram) / 1048576).toFixed(1)} MB（楼表 ${(buildVram / 1048576).toFixed(1)} + skyline 地形/路网贴图 ${(islVram / 1048576).toFixed(1)}）`);
      }
    }
    setText('s-warm', warmMs >= 1000 ? `${(warmMs / 1000).toFixed(1)} s（首帧冷编译）` : `${(warmMs / 1000).toFixed(2)} s（首帧）`);
  }

  if (autoHour && document.activeElement !== $('rngHour')) $('rngHour').value = hour.toFixed(1);
  $('c-hourLabel').textContent = fmtHour(hour);

  drawFpsGraph();
}

/* H 隐藏界面时唯一更新的纯文字（左上角两行）：
   第 1 行 FPS · 帧时间 · DC · 三角面 · GPU 耗时；
   第 2 行 当前位置坐标 X / Y / Z（米，Y 为离地高度，便于按坐标对照排查问题）。
   不画曲线图、不写面板 DOM；每 500 ms 最多写一次，且文字没变就不写，避免触发浏览器合成。 */
let miniHudAt = 0;
function refreshMiniHud(now) {
  if (now - miniHudAt < 500) return;
  miniHudAt = now;
  const n = frameDt.length;
  if (!n) return;
  const sorted = frameDt.slice().sort((a, b) => a - b);
  const avg = frameDt.reduce((a, b) => a + b, 0) / n;
  const p95 = sorted[Math.min(n - 1, Math.floor(n * 0.95))];
  const fps = 1000 / Math.max(avg, 0.01);
  const info = renderer.info;
  /* 手机竖屏窄：迷你 HUD 不带显卡耗时（手机上 EXT_disjoint_timer_query 基本也没有），一行放得下 */
  const gpuTxt = !touchUIOn && gpuTimer.supported && gpuTimer.count ? ` · GPU ${gpuTimer.avg.toFixed(2)}/${gpuTimer.p95.toFixed(2)} ms` : '';
  const line1 = `${fps.toFixed(0)} FPS · 帧 ${avg.toFixed(1)}/${p95.toFixed(1)} ms · ${formatInt(info.render.calls)} DC · ${formatInt(info.render.triangles)} 面${gpuTxt}`;
  const line2 = `坐标 X ${player.x.toFixed(1)} · Y ${player.y.toFixed(1)} · Z ${player.z.toFixed(1)} m`;
  const txt = `${line1}\n${line2}`;
  const el = $('miniHud');
  if (el.textContent !== txt) el.textContent = txt;
}

/* ============================================================ 控制面板：层次开关 */

const layerInputs = [...document.querySelectorAll('#layerSwitches input[data-layer]')];
const chkHideBld = $('chkHideBld');
let hideBld = true;

function syncLayerCount() {
  const n = layerInputs.filter((i) => i.checked).length;
  $('c-layerCount').textContent = `${n} / ${layerInputs.length} 开`;
}
function applyLayer(name, on) {
  const vis = !!on;
  if (cs2Mode) {
    /* ?cs2=1 试验路线：只有 ground（地形分块）/ water（CS2 水域）两层真正生效；其余仅同步开关状态，不碰场景 */
    if (name === 'shadow') shadowOn = vis;
    else if (name === 'refl') reflOn = vis;
    else if (name === 'ground' || name === 'water') { if (cs2World) cs2World.setLayer(name, vis); }
    else if (name === 'road') {
      if (cs2RoadsWorld) cs2RoadsWorld.setVisible(vis);
      if (cs2World && cs2World.setRoadCut) cs2World.setRoadCut(vis);   /* 路网隐藏时恢复完整地形，不留洞 */
    } else if (name === 'bridge') {
      if (cs2RoadsWorld && cs2RoadsWorld.setElevatedVisible) cs2RoadsWorld.setElevatedVisible(vis);   /* 高架/桥/匝道层（独立开关） */
      if (cs2PillarsWorld) cs2PillarsWorld.setVisible(vis);   /* 桥墩 / 桥塔 / 桥跨属于桥梁层，跟着 bridge 开关走 */
    }
    ray.setLayer(name, name === 'ground' || name === 'water' ? false : vis);
    return;
  }
  if (pure3d) {
    /* ?pure3d=1 传统 3D 光栅路线：地形 / 路面 / 建筑全在 3D 场景，不跑 RAY 求交 */
    if (name === 'shadow') { ray.setLayer('shadow', false); shadowOn = vis; }
    else if (name === 'refl') { reflOn = vis; }
    else if (name === 'aa') { ray.setLayer('aa', false); }
    else if (name === 'ground' || name === 'road' || name === 'bridge') {
      ray.setLayer(name, vis);   /* 只同步 uniform 状态（RAY 不画），便于脚本查开关 */
      if (roadStructs) roadStructs.setLayer(name, vis);
    } else if (name === 'bld') {
      if (roadStructs) roadStructs.setLayer('bld', vis);
      if (hybrid) setHybrid(false);
    } else if (name === 'water') { ray.setLayer('water', false); }
    return;
  }
  /* 默认（skyline 纯 RAY）：地形 / 水面 / 路网 / 高架 / 函数楼全部 RAY 像素求交；
     3D overlay 只叠桥墩 / 桥跨 / 护栏侧墙 / 标线 + 出生点 3D 握手楼（按 RAY 深度合成）。 */
  if (name === 'bld') {
    ray.setLayer('bld', vis);
    if (hybrid) setHybrid(vis);
  } else {
    ray.setLayer(name, vis);
    if (name === 'shadow') shadowOn = vis;
    else if (name === 'refl') reflOn = vis;
    if (name === 'road' || name === 'bridge') {
      /* 路网 = 地面路（贴地路段 / 贴地路口面 / 贴地侧墙），桥梁 = 高架桥面 + 高架路口面 + 桥墩桥跨（3D 叠加层） */
      if (roadStructs) {
        roadStructs.setLayer(name, vis);
        roadStructs.enabled = ray.getLayer('road') || ray.getLayer('bridge');
        syncOverlay();
      }
    }
  }
}
/* 勾选 = 显示建筑（纯 RAY 默认：RAY 函数楼 + 出生点 3D 握手楼；?pure3d=1：3D 沿街建筑）；取消勾选只看地形 / 路网 */
function applyHideBld(show) {
  hideBld = !!show;
  if (chkHideBld) chkHideBld.checked = hideBld;
  const inp = layerInputs.find((i) => i.dataset.layer === 'bld');
  if (inp) inp.checked = hideBld;
  applyLayer('bld', hideBld);
  syncLayerCount();
}
if (chkHideBld) chkHideBld.addEventListener('change', (e) => applyHideBld(e.target.checked));
function applyAllLayers() {
  for (const inp of layerInputs) applyLayer(inp.dataset.layer, inp.checked);
  syncLayerCount();
}
function setLayer(name, on) {
  const inp = layerInputs.find((i) => i.dataset.layer === name);
  if (inp) inp.checked = !!on;
  applyLayer(name, !!on);
  syncLayerCount();
  return cs2Mode ? (name === 'ground' || name === 'water' || name === 'road' || name === 'bridge' ? !!on : ray.getLayer(name)) : ray.getLayer(name);
}
/* 初始复选框状态：全开带阴影、抗锯齿；反射默认关（性能优先） */
for (const inp of layerInputs) {
  const k = inp.dataset.layer;
  if (k === 'refl') inp.checked = reflOn;
  else if (k === 'shadow') inp.checked = shadowOn;
  else if (k === 'aa') inp.checked = aaOn;
  else inp.checked = true;
}
$('layerSwitches').addEventListener('change', (e) => {
  const inp = e.target.closest('input[data-layer]');
  if (!inp) return;
  applyLayer(inp.dataset.layer, inp.checked);
  if (inp.dataset.layer === 'bld' && chkHideBld) { hideBld = inp.checked; chkHideBld.checked = hideBld; }
  syncLayerCount();
});

const PRESETS = {
  all: { ground: 1, water: 1, road: 1, bridge: 1, bld: 1, shadow: 1, refl: 1, aa: 1 },
  ground: { ground: 1, water: 1, road: 0, bridge: 0, bld: 0, shadow: 0, refl: 0, aa: 1 },
  off: { ground: 0, water: 0, road: 0, bridge: 0, bld: 0, shadow: 0, refl: 0, aa: 1 },
};
function applyPreset(key) {
  const p = PRESETS[key];
  if (!p) return;
  for (const inp of layerInputs) if (!inp.disabled) inp.checked = !!p[inp.dataset.layer];
  applyAllLayers();
}
$('btnPresetAll').addEventListener('click', () => applyPreset('all'));
$('btnPresetGround').addEventListener('click', () => applyPreset('ground'));
$('btnPresetOff').addEventListener('click', () => applyPreset('off'));

/* 远景降级面板：两个开关 + 起点距离滑杆 */
const chkFarEl = $('chkFar'), chkFarBlockEl = $('chkFarBlock'), rngFarDistEl = $('rngFarDist');
function syncFarUI() {
  if (chkFarEl) chkFarEl.checked = ray.farOn;
  if (chkFarBlockEl) chkFarBlockEl.checked = ray.farBlockOn;
  if (rngFarDistEl) rngFarDistEl.value = ray.farDist;
  $('c-farDistLabel').textContent = `${Math.round(ray.farDist)} m 外`;
}
if (chkFarEl) chkFarEl.addEventListener('change', () => { ray.setFar(chkFarEl.checked); });
if (chkFarBlockEl) chkFarBlockEl.addEventListener('change', () => { ray.setFarBlock(chkFarBlockEl.checked); });
if (rngFarDistEl) rngFarDistEl.addEventListener('input', () => { ray.setFarDist(+rngFarDistEl.value); syncFarUI(); });
syncFarUI();

$('rngHour').addEventListener('input', (e) => {
  hour = +e.target.value;
  autoHour = false;
  $('chkAuto').checked = false;
  $('c-hourLabel').textContent = fmtHour(hour);
});
$('chkAuto').addEventListener('change', (e) => { autoHour = e.target.checked; });
$('btnFly').addEventListener('click', () => toggleFly());
$('btnHome').addEventListener('click', () => goHome());
const btnSprintEl = $('btnSprint');
if (btnSprintEl) btnSprintEl.addEventListener('click', () => toggleSprint());
syncSprintUI();
syncFlyUI();

/* 渲染倍数（像素射线实际求交的像素数）：100% = 默认（屏幕像素比 min(dpr, 2)，和原来完全一致）。
   RAY 直接按画布绘制缓冲 canvas.width × canvas.height 逐像素求交，所以改 renderer 像素比就是改求交像素数。
   支持入口后缀 ?scale=0.75（0.25–2，等价于滑块 75%）。 */
const BASE_PIXEL_RATIO = Math.min(window.devicePixelRatio || 1, 2);
const RENDER_SCALE_MIN = 0.25, RENDER_SCALE_MAX = 2;
let renderScale = 1;
if (qs.has('scale') && Number.isFinite(+qs.get('scale'))) {
  renderScale = Math.min(RENDER_SCALE_MAX, Math.max(RENDER_SCALE_MIN, +qs.get('scale')));
}
const rngScaleEl = $('rngScale');
const scaleBtns = [...document.querySelectorAll('#controls .btnScale')];
function renderScalePct() { return Math.round(renderScale * 100); }
function syncRenderScaleUI() {
  const pct = renderScalePct();
  if (rngScaleEl && +rngScaleEl.value !== pct) rngScaleEl.value = pct;
  const lbl = $('c-scaleLabel');
  if (lbl) lbl.textContent = `${pct}%`;
  const info = $('c-scaleInfo');
  if (info) {
    const cw = canvas.width, ch = canvas.height;
    const txt = `${cw}×${ch} · ${(cw * ch / 1e6).toFixed(2)} Mpx · 像素比 ${renderer.getPixelRatio().toFixed(2)}x`;
    if (info.textContent !== txt) info.textContent = txt;
  }
  for (const b of scaleBtns) b.classList.toggle('on', +b.dataset.scale === pct);
}
let scaleApplyRaf = 0;
function applyRenderScale(scale) {
  const s = +scale;
  renderScale = Math.min(RENDER_SCALE_MAX, Math.max(RENDER_SCALE_MIN, Number.isFinite(s) && s > 0 ? s : 1));
  renderer.setPixelRatio(BASE_PIXEL_RATIO * renderScale);
  view.resize(window.innerWidth, window.innerHeight);
  syncRenderScaleUI();
  return renderScale;
}
if (rngScaleEl) {
  rngScaleEl.addEventListener('input', () => {
    const s = (+rngScaleEl.value || 100) / 100;
    renderScale = Math.min(RENDER_SCALE_MAX, Math.max(RENDER_SCALE_MIN, s));
    /* 标签立即跟手；真正的分辨率切换每帧最多一次（改尺寸会重建 RAY 的整组浮点渲染目标） */
    const pct = renderScalePct();
    const lbl = $('c-scaleLabel');
    if (lbl) lbl.textContent = `${pct}%`;
    for (const b of scaleBtns) b.classList.toggle('on', +b.dataset.scale === pct);
    if (!scaleApplyRaf) scaleApplyRaf = requestAnimationFrame(() => {
      scaleApplyRaf = 0;
      applyRenderScale(renderScale);
    });
  });
}
for (const b of scaleBtns) {
  b.addEventListener('click', () => {
    if (scaleApplyRaf) { cancelAnimationFrame(scaleApplyRaf); scaleApplyRaf = 0; }
    applyRenderScale((+b.dataset.scale || 100) / 100);
  });
}

window.addEventListener('resize', () => { view.resize(window.innerWidth, window.innerHeight); syncRenderScaleUI(); });
applyRenderScale(renderScale);
$('rngHour').value = hour.toFixed(1);
$('chkAuto').checked = autoHour;
$('c-hourLabel').textContent = fmtHour(hour);
applyAllLayers();

/* 模式文案与开关：默认纯 RAY、?pure3d=1 传统 3D 光栅、?cs2=1 CS2 原版基建试验路线 */
function setupModeUI() {
  const sub = $('titleSub');
  if (cs2Mode) {
    const labels = {
      ground: '地形（CS2 4096² 高度场 · 单 DC GPU clipmap · 4 级高度级联 · 4 层原版贴图）',
      water: '水域（CS2 原生水深/流速图 · 水面）',
      road: '路网·地面（原版积木组合变体 · 全局实例化 + 逐实例视锥裁剪 · 路口补面/标线/箭头）', bridge: '高架/桥梁·匝道 + 桥墩/桥跨（原版 Elevated/Raised 组合 · 4,533 条存档高架/桥边 · 4,634 个原版桥墩 + 23 跨桥上部结构）', bld: '建筑（下一阶段：RAY 沿街楼）',
    };
    for (const inp of layerInputs) {
      const k = inp.dataset.layer;
      if (labels[k]) {
        const wrap = inp.closest('label.sw');
        if (wrap) {
          const nm = wrap.querySelector('.nm');
          if (nm) nm.textContent = labels[k];
          if (k === 'bld') { inp.disabled = true; inp.checked = false; wrap.style.opacity = '0.45'; }
          else if (k === 'road' || k === 'bridge') { inp.disabled = false; inp.checked = true; wrap.style.opacity = ''; }
        }
      }
    }
    if (sub) sub.textContent = '?cs2=1 · CS2 原版基建试验路线（地形 + 水域 + 地面路网 + 高架/桥/匝道 + 桥墩/桥跨：原生存档高度场 + 原版积木组合 / 贴图 / 路口补面 / 标线箭头 / 原版 Pillar 桥墩与桥跨）· 下一步：高架节点/匝道裁短 → 高架标线/箭头 → 隧道 → 轨道 → RAY 沿街楼 · 去掉后缀回到纯 RAY 默认页';
    return;
  }
  for (const inp of layerInputs) {
    if (inp.dataset.layer === 'road' || inp.dataset.layer === 'bridge') {
      inp.checked = true;
      inp.disabled = false;
      const wrap = inp.closest('label.sw');
      if (wrap) {
        wrap.style.opacity = '';
        const nm = wrap.querySelector('.nm');
        if (nm) nm.textContent = inp.dataset.layer === 'road'
          ? (pure3d ? '路网（3D 地面路面 + 路口面 + 标线/侧墙）' : '路网（RAY 求交：地面路 + 路口面 + 侧墙）')
          : (pure3d ? '桥梁（3D 高架桥面 + 桥墩桥跨）' : '桥梁（RAY 求交：高架桥面 + 桥墩桥跨）');
      }
      applyLayer(inp.dataset.layer, true);
    }
    if (inp.dataset.layer === 'ground') {
      const wrap = inp.closest('label.sw');
      if (wrap) {
        const nm = wrap.querySelector('.nm');
        if (nm) nm.textContent = pure3d ? '地形（3D 高度场网格）' : '地形（RAY 高度场求交）';
      }
      applyLayer('ground', true);
    }
    if (inp.dataset.layer === 'bld') {
      const wrap = inp.closest('label.sw');
      if (wrap) {
        const nm = wrap.querySelector('.nm');
        if (nm) nm.textContent = pure3d ? '沿街建筑（3D 实例化）' : '建筑（RAY 函数楼 + 出生点 3D 握手楼）';
      }
      applyLayer('bld', true);
    }
  }
  if (pure3d) {
    if (sub) sub.textContent = '?pure3d=1 · 传统 3D 光栅路线：3D 地形 + 全部路网（3D 路面 / 高架桥 / 桥墩桥跨 / 护栏侧墙 / 标线）+ 3D 沿街建筑 · 去掉后缀回到纯 RAY 默认页';
  } else {
    if (sub) sub.textContent = '纯 RAY 默认 · skyline 真实地图（America / Barrier Island）：RAY 像素求交地形 + 全部路网（1:1 轮廓路口面 / 高速 / 高架桥，真实标线网格在 RAY 内查表，0 三角面 0 绘制调用；护栏侧墙公式绘制，桥墩桥跨 3D 叠加）+ RAY 函数楼 + 出生点 3D 握手楼 · 传统 3D 光栅路线加后缀 ?pure3d=1';
  }
}
setupModeUI();
applyAllLayers();

/* window.__fc：分析脚本用入口（沿用旧 RAY 字段名） */
window.__fc = {
  ray, view, player, cam,
  get camera() { return camera; },
  planInfo() { return cs2Mode ? (cs2World ? cs2World.info() : null) : ray.planInfo(); },
  cityStats() { const p = cs2Mode ? (cs2World ? cs2World.info() : null) : ray.planInfo(); return { ...(p || {}), plan: p }; },
  setLayer,
  goHome,
  toggleHud,
  /* 手机触屏状态（自测用）：摇杆向量 / 升降按住 / 是否触屏模式 */
  touchInfo() { return { on: touchUIOn, move: { x: +touchMove.x.toFixed(3), y: +touchMove.y.toFixed(3) }, hold: { up: touchHold.up, down: touchHold.down }, fly: player.fly, hudOff: document.body.classList.contains('hud-off') }; },
  setHour(h) {
    hour = ((+h % 24) + 24) % 24;
    autoHour = false;
    $('chkAuto').checked = false;
    $('rngHour').value = hour.toFixed(1);
    $('c-hourLabel').textContent = fmtHour(hour);
  },
  setShadow(on) { setLayer('shadow', !!on); },
  setRefl(on) { setLayer('refl', !!on); },
  setAA(on) { setLayer('aa', !!on); },
  setUniform(name, v) { if (ray.uniforms[name]) ray.uniforms[name].value = v; },
  setReuse(on) { return ray.setReuse(!!on); },
  setHybrid,
  get hybrid() { return hybrid; },
  get roadStructs() { return roadStructs; },
  get rasterCity() { return rasterCity; },
  get pure3d() { return pure3d; },
  get cs2() { return cs2Mode; },
  get cs2World() { return cs2World; },
  get cs2Pack() { return cs2Pack; },
  cs2Info() { return cs2World ? cs2World.info() : null; },
  get cs2RoadsWorld() { return cs2RoadsWorld; },
  get cs2Roads() { return cs2Roads; },
  cs2RoadsInfo() {
    if (!cs2RoadsWorld) return null;
    const i = cs2RoadsWorld.info();
    return { ...i, visible: cs2RoadsWorld.visibleCount(camera) };
  },
  get cs2PillarsWorld() { return cs2PillarsWorld; },
  get cs2Pillars() { return cs2Pillars; },
  cs2PillarsInfo() {
    if (!cs2PillarsWorld) return null;
    const i = cs2PillarsWorld.info();
    return { ...i, visible: cs2PillarsWorld.visibleCount(camera) };
  },
  resetStats() { frameDt.length = 0; cpuMs.length = 0; },
  gpuStats() { return { supported: gpuTimer.supported, avg: gpuTimer.avg, p95: gpuTimer.p95, count: gpuTimer.count, pending: gpuTimer.pendingCount }; },
  gpuSamples() { return gpuTimer.samples ? gpuTimer.samples.slice() : []; },   // 分析用：最近 60 个显卡计时原始样本（ms）
  drainGpu() { gpuTimer.clearSamples(); },
  pauseRender(on) { renderPaused = !!on; prevNow = performance.now(); },
  /* 分析用：暂停主循环时手动出一帧（截图 / 排空用） */
  renderOnce() {
    updateCamera();
    if (cs2Mode && cs2RoadsWorld) cs2RoadsWorld.update(camera, 0.016);   /* CS2 BatchLodJob/BatchCullingJob：视锥 + 屏幕尺寸 LOD */
    if (cs2Mode && cs2PillarsWorld) cs2PillarsWorld.update(camera);     /* 桥墩 / 桥跨：逐实例球视锥裁剪 */
    if (plan) {
      if (autoHour) { /* 保持当前 hour */ }
      if (!pure3d && !cs2Mode) ray.update(camera, hour, player.x, player.y, player.z, shadowOn);
      if (hybrid && hybrid.enabled) hybrid.setHour(hour);
      if (roadStructs) roadStructs.setHour(hour);
      if (cs2Mode && cs2World) cs2World.setHour(hour);
    }
    view.beforeRender(camera);
    renderer.info.reset();
    const gq = gpuTimer.begin();
    if (cs2Mode) {
      if (cs2World) cs2World.render(renderer, camera, 0.016);
    } else if (pure3d) {
      /* ?pure3d=1 只走 3D 光栅：3D 静态层没建出来也不回退 RAY（RAY 未编译、未注入数据） */
      if (rasterCity) {
        const ld = rasterCity.render(renderer, camera, 0.016);
        if (roadStructs) { roadStructs.lastDraw.calls = ld.calls; roadStructs.lastDraw.tris = ld.tris; }
      }
    } else if (plan) ray.render(renderer, camera);
    gpuTimer.end(gq);
  },
  /* 分析用：独占 GPU 定时查询，连续画 n 帧（当前机位 / 当前层开关）返回真实 GPU 毫秒 */
  async benchGpu(n = 16) {
    if (pure3d || cs2Mode) return null;   /* 该测法量的是 RAY 多遍，pure3d / cs2 不走 RAY */
    const gl = renderer.getContext();
    const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
    if (!ext) return null;
    gpuTimer.clearSamples();
    const wasPaused = renderPaused;
    renderPaused = true;
    updateCamera();
    view.beforeRender(camera);
    for (let i = 0; i < 2; i++) { if (!pure3d) ray.update(camera, hour, player.x, player.y, player.z, shadowOn); view.beforeRender(camera); ray.render(renderer, camera); }
    const qs = [];
    for (let i = 0; i < n; i++) {
      if (!pure3d) ray.update(camera, hour, player.x, player.y, player.z, shadowOn);
      view.beforeRender(camera);
      const q = gl.createQuery();
      gl.beginQuery(ext.TIME_ELAPSED_EXT, q);
      renderer.info.reset();
      ray.render(renderer, camera);
      gl.endQuery(ext.TIME_ELAPSED_EXT);
      qs.push(q);
    }
    const times = [];
    const t0 = performance.now();
    while (qs.length && performance.now() - t0 < 8000) {
      const q = qs[0];
      let avail = false;
      try { avail = gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE); } catch (_) { break; }
      if (!avail) { await new Promise((r) => setTimeout(r, 4)); continue; }
      let ns = 0;
      try { ns = gl.getQueryParameter(q, gl.QUERY_RESULT); } catch (_) {}
      try { gl.deleteQuery(q); } catch (_) {}
      qs.shift();
      if (ns > 0) times.push(ns / 1e6);
    }
    for (const q of qs) { try { gl.deleteQuery(q); } catch (_) {} }
    renderPaused = wasPaused;
    prevNow = performance.now();
    if (!times.length) return null;
    const s = times.slice().sort((a, b) => a - b);
    return { avg: times.reduce((a, b) => a + b, 0) / times.length, p95: s[Math.floor((s.length - 1) * 0.95)], min: s[0], n: times.length };
  },
  /* 分析用：同步计时（每帧 render 后 gl.finish 等 GPU 落盘），不依赖定时查询队列，用来交叉校验 */
  benchSync(n = 8) {
    const gl = renderer.getContext();
    const wasPaused = renderPaused;
    renderPaused = true;
    const run1 = () => {
      updateCamera();
      if (cs2Mode && cs2RoadsWorld) cs2RoadsWorld.update(camera, 0.016);
      if (cs2Mode && cs2PillarsWorld) cs2PillarsWorld.update(camera);
      if (!pure3d && !cs2Mode) ray.update(camera, hour, player.x, player.y, player.z, shadowOn);
      view.beforeRender(camera);
      renderer.info.reset();
      if (cs2Mode) { if (cs2World) cs2World.render(renderer, camera, 0.016); }
      else if (pure3d && rasterCity) rasterCity.render(renderer, camera, 0.016);
      else ray.render(renderer, camera);
      gl.finish();
    };
    run1(); run1();
    const times = [];
    for (let i = 0; i < n; i++) {
      const t0 = performance.now();
      run1();
      times.push(performance.now() - t0);
    }
    renderPaused = wasPaused;
    prevNow = performance.now();
    const s = times.slice().sort((a, b) => a - b);
    return { avg: times.reduce((a, b) => a + b, 0) / times.length, p95: s[Math.floor((s.length - 1) * 0.95)], min: s[0], n: times.length };
  },
  setCoarse(n) { return ray.setCoarse(+n || 0); },
  setCoarseDbg() {},
  setReuseMask() {},
  setCullPack(on) { return ray.setCullPack ? ray.setCullPack(!!on) : false; },
  setSplit(on, passes) { return ray.setSplit(!!on, passes); },
  setAccel(on) { return ray.setAccel(!!on); },
  setAttBound(on) { return ray.setAttBound(!!on); },
  setFar(on) { const r = ray.setFar(!!on); syncFarUI(); return r; },
  setFarBlock(on) { const r = ray.setFarBlock(!!on); syncFarUI(); return r; },
  setFarDist(m) { const r = ray.setFarDist(m); syncFarUI(); return r; },
  resetHistory() { if (ray.resetHistory) ray.resetHistory(); },
  setPose(p) {
    if (p.fly !== undefined) { player.fly = !!p.fly; if (!player.fly) player.vy = 0; syncFlyUI(); }
    if (p.x !== undefined) player.x = p.x;
    if (p.z !== undefined) player.z = p.z;
    if (p.y !== undefined) player.y = p.y;
    if (p.yaw !== undefined) cam.yaw = p.yaw;
    if (p.pitch !== undefined) cam.pitch = p.pitch;
    if (p.dist !== undefined) cam.dist = p.dist;
    player.vx = player.vy = player.vz = 0; player.speed = 0;
    if (p.ground !== undefined && !player.fly) player.y = groundAt(player.x, player.z, p.ground === true ? islHex(player.x, player.z) : +p.ground);
  },
  /* 分析用：路面落脚（v8 贴地/桥面行走调试）。yCur 给当前脚高，返回该点可见落脚面高度 */
  groundAt(x, z, yCur) { return groundAt(+x, +z, yCur === undefined ? islHex(+x, +z) : +yCur); },
  walkKeys(on) { /* 模拟按键走路（true=W 前进，false=停） */
    const set = (code, down) => window.dispatchEvent(down ? new KeyboardEvent('keydown', { code, bubbles: true }) : new KeyboardEvent('keyup', { code, bubbles: true }));
    if (on === true) { set('KeyW', true); }
    else { set('KeyW', false); }
    return !!on;
  },
  setMotion(kind) { motion = kind || ''; if (motion === 'flyfwd') { player.fly = true; player.y = 300; } },
  setPixelRatio(r) {
    renderer.setPixelRatio(r);
    view.resize(window.innerWidth, window.innerHeight);
    renderScale = renderer.getPixelRatio() / BASE_PIXEL_RATIO;
    syncRenderScaleUI();
  },
  setRenderScale(s) { return applyRenderScale(s); },
  get renderScale() { return renderScale; },
  startup() {
    const pc = ray.precompileInfo;
    return {
      bootAt: +tBoot.toFixed(1), archMs: 0, planMs: +genMs.toFixed(1), firstFrameMs: +firstFrameMs.toFixed(1), warmMs: +warmMs.toFixed(1),
      compileMs: pc && pc.endAt ? pc.wallMs : -1, compilePrograms: pc ? pc.programs : 0, compileParallel: pc ? pc.parallel : false,
      now: +performance.now().toFixed(1),
    };
  },
};

/* ============================================================ 主循环 */

let prevNow = performance.now();
const autoYawRate = qs.has('autoyaw') ? (+qs.get('autoyaw') || 0) : 0;
let lastHud = 0;

function frame(now) {
  requestAnimationFrame(frame);
  gpuTimer.poll();

  const rawMs = now - prevNow;
  prevNow = now;
  if (renderPaused) return;
  const dt = Math.min(0.067, Math.max(0.001, rawMs / 1000));

  const t0 = performance.now();
  if (autoYawRate) cam.yaw += dt * autoYawRate;
  if (plan) {
    updatePlayer(dt);
    if (motion) {
      if (motion === 'yaw') cam.yaw += dt * 0.7;
      else if (motion === 'flyfwd') {
        const cp = Math.cos(cam.pitch), spd = 30;
        player.y = 300; player.fly = true;
        player.x += -Math.sin(cam.yaw) * cp * spd * dt;
        player.z += -Math.cos(cam.yaw) * cp * spd * dt;
      }
    }
    updateCamera();
    if (cs2Mode && cs2RoadsWorld) cs2RoadsWorld.update(camera, dt);   /* CS2 BatchLodJob/BatchCullingJob（镜头不动时内部直接跳过） */
    if (cs2Mode && cs2PillarsWorld) cs2PillarsWorld.update(camera);   /* 桥墩 / 桥跨：逐实例球视锥裁剪（镜头不动时跳过） */
    if (autoHour) hour = (hour + dt * (24 / 144)) % 24;   // 144 秒走完一昼夜
    if (!pure3d && !cs2Mode) ray.update(camera, hour, player.x, player.y, player.z, shadowOn);
    if (hybrid && hybrid.enabled) hybrid.setHour(hour);
    if (roadStructs) roadStructs.setHour(hour);
    if (cs2Mode && cs2World) cs2World.setHour(hour);
  }
  view.beforeRender(camera);
  renderer.info.reset();
  const gq = gpuTimer.begin();
  const tw0 = performance.now();
  if (cs2Mode) {
    if (cs2World) cs2World.render(renderer, camera, dt);
  } else if (pure3d) {
    /* ?pure3d=1 只走 3D 光栅：3D 静态层没建出来也不回退 RAY（RAY 未编译、未注入数据） */
    if (rasterCity) {
      const ld = rasterCity.render(renderer, camera, dt);
      if (roadStructs) { roadStructs.lastDraw.calls = ld.calls; roadStructs.lastDraw.tris = ld.tris; }
    }
  } else if (plan) ray.render(renderer, camera);
  if (frameCount === 0) warmMs = performance.now() - tw0;
  gpuTimer.end(gq);
  const t1 = performance.now();
  if (frameCount++ === 0) firstFrameMs = t1 - t0;

  frameDt.push(Math.min(rawMs, 200));
  if (frameDt.length > 180) frameDt.shift();
  cpuMs.push(t1 - t0);
  if (cpuMs.length > 180) cpuMs.shift();

  if (now - lastHud > 150) {
    lastHud = now;
    if (document.body.classList.contains('hud-off')) refreshMiniHud(now);
    else refreshHUD();
  }
}

/* 任何脚本错误 / 着色器错误都直接顶到横幅上，别让人对着黑屏猜 */
window.addEventListener('error', (e) => {
  showBanner(`脚本错误：${e.message || e.error || '未知'}`);
});
window.addEventListener('unhandledrejection', (e) => {
  showBanner(`脚本错误：${(e.reason && e.reason.message) || e.reason || '未知'}`);
});

/* URL 参数（开发/复现用）：
   ?pure3d=1 切到传统 3D 光栅路线；默认无后缀为纯 RAY。
   ?hour=15（0–24）?auto=0（关自动走时）?shadow=0 ?refl=1 ?noaa=1
   RAY 底层调试开关：?split=0|1|3 ?coarse=2|4|8 ?reuse=1 ?accel=0 ?attbound=0 ?geodbg=1..4
   层次开关：?off=road,bridge 把指定层关掉（ground/water/road/bridge/bld/shadow/refl/aa；road=路网（地面路），bridge=桥梁（高架桥面+桥墩桥跨）） */
if (qs.has('off')) {
  const off = new Set(qs.get('off').split(',').map((s) => s.trim()).filter(Boolean));
  for (const inp of layerInputs) if (off.has(inp.dataset.layer)) inp.checked = false;
  applyAllLayers();
}

/* 首次进入：先提交 RAY 着色器并行编译（只有默认纯 RAY 需要；?pure3d=1 一帧都不跑 RAY，不编译），再进对应路线 */
if (!pure3d && !cs2Mode) precompileP = ray.precompile(renderer, camera, { shadow: shadowOn, refl: reflOn });
await regenerate();

/* 调试定位参数（非默认，仅供自测截图）：?px= ?pz= ?py= ?cyaw= ?cpitch= ?cdist= ?fly=1 */
if (qs.has('px')) { player.x = +qs.get('px') || 0; player.z = +qs.get('pz') || 0; }
if (qs.has('py')) player.y = +qs.get('py') || 0;
if (qs.has('cyaw')) cam.yaw = +qs.get('cyaw') || 0;
if (qs.has('cpitch')) cam.pitch = +qs.get('cpitch') || 0;
if (qs.has('cdist')) cam.dist = Math.max(2, +qs.get('cdist') || 9);
if (qs.get('fly') === '1') {
  if (!player.fly) { player.fly = true; syncFlyUI(); }
  cam.pitch = qs.has('cpitch') ? +qs.get('cpitch') || 0 : 0.45;
  cam.dist = qs.has('cdist') ? Math.max(2, +qs.get('cdist') || 26) : 26;
}
if (qs.has('flyH')) {
  player.y = +qs.get('flyH') || 300;
  player.fly = true;
  cam.pitch = 0.5; cam.dist = 26;
  syncFlyUI();
}

requestAnimationFrame(frame);