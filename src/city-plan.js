/**
 * city-plan.js — 函数城市的「规划表」生成器
 *
 * 整座城 = 一份种子 + 一张街区网格。这里只产数据，不碰 three：
 *   · 每栋楼一条记录：位置、占地、高度、楼型、层数、配色（wall / trim / roof / glass）
 *   · 其余一切（窗户、楼层、店面、屋顶设备）由显卡按这些参数现场算
 *   · 世界是可重算的：同一份 seed + 边长，重算出来一模一样
 *
 * 楼型 / 层高 / 层数 / 占地区间照 `tools/模型/src/arch/style-specs.js` 抄过来，
 * 配色按模型管理器的配色家族取了代表色（远处由着色器用，近处换成真实楼型模型）。
 */

/* ============================================================ 城市网格常量 */

/** 街区横向节距（米）：含一条纵向街道 */
export const PITCH_X = 130;
/** 街区纵向节距（米）：含一条横向街道 */
export const PITCH_Z = 100;
/** 纵向街道宽（沿 x 方向的空档） */
export const ST_X = 16;
/** 横向街道宽（沿 z 方向的空档） */
export const ST_Z = 14;
export const BLOCK_W = PITCH_X - ST_X;
export const BLOCK_D = PITCH_Z - ST_Z;

/* ============================================================ 楼型表 */

/**
 * style 是喂给立面着色器的形制码：
 *   0 独栋 / 宅邸   1 联排   2 贫民（窗参差、掉窗）   3 底层店面
 *   4 公寓 / 写字楼（横排窗）   5 塔楼（玻璃幕）
 *
 *   base   = 勒脚/台基高（地面抬到一层室内的台阶高；商业楼是店面前的矮台基）
 *   firstH = 一层挑高（地面到一层顶板线；商业楼 = 底层店面层高，高楼 = 大堂/裙房层高）
 *   fh     = 标准层层高（二层及以上；商业楼为店面以上各层层高）
 *
 * frame / band / sign：底层店面的窗框色、门楣板色、灯箱底色（按 build-retail.js 的
 * RETAIL_PALETTES 取代表值；同一楼型按种子在几个色里挑）。非商业楼型不填，默认等于 trim。
 */
export const KINDS = [
  {
    kind: 'tenement', cn: '贫民握手楼', style: 2, fh: 2.65, base: 0.25, firstH: 3.0, floors: [3, 7],
    w: [6, 12], d: [8, 12.5], shop: 0, roofH: 0.8, zone: 'slum', variantPool: 5,
    wall: [0xb89f8a, 0xa8927f, 0xc4ad97, 0x9c8a7a, 0xb7a48f], trim: 0x6f6457, roof: 0x5d5a55, glass: 0x27313b,
  },
  {
    kind: 'stonehouse', cn: '石制平房', style: 2, fh: 2.7, base: 0.2, firstH: 3.0, floors: [1, 2],
    w: [4.6, 9.5], d: [4.2, 7], shop: 0, roofH: 0.6, zone: 'slum', variantPool: 3,
    wall: [0xb3aa98, 0xa39a86, 0xc2b8a4], trim: 0x7d7669, roof: 0x8a8378, glass: 0x28323c,
  },
  {
    kind: 'shack', cn: '贫民棚屋', style: 2, fh: 2.4, base: 0.12, firstH: 2.8, floors: [1, 2],
    w: [4, 10], d: [3.4, 6.5], shop: 0, roofH: 0.4, zone: 'slum', variantPool: 4,
    wall: [0x8f9aa3, 0x9aa39c, 0xa08f7e, 0x7f8b96], trim: 0x5f625f, roof: 0x6c7f8a, glass: 0x2a343d,
  },
  {
    kind: 'house', cn: '中产独栋', style: 0, fh: 2.85, base: 0.35, firstH: 3.1, floors: [2, 4],
    w: [6, 13], d: [7, 10], shop: 0, roofH: 1.2, zone: 'residential', variantPool: 4,
    wall: [0xe9dfcf, 0xd9d2c4, 0xe8e4da, 0xd6c9b6], trim: 0xb9b2a4, roof: 0x7c7468, glass: 0x27333f,
  },
  {
    kind: 'rowhouse', cn: '中产联排', style: 1, fh: 2.8, base: 0.45, firstH: 3.15, floors: [2, 6],
    w: [8, 24], d: [8, 12], shop: 0, roofH: 1.8, zone: 'residential', variantPool: 5,
    wall: [0xb5735a, 0xa86a55, 0xc08063, 0x8f5d4c, 0xb98b6a], trim: 0x8a7a68, roof: 0x5f5651, glass: 0x27313b,
  },
  {
    kind: 'mansion', cn: '富人宅邸', style: 0, fh: 3.3, base: 0.65, firstH: 3.9, floors: [2, 3],
    w: [11, 18], d: [9, 13], shop: 0, roofH: 2.4, zone: 'luxury', variantPool: 5,
    wall: [0xe7dcc6, 0xdfd6c2, 0xe3d3b3, 0xcfc8bd], trim: 0xc8c0ae, roof: 0x5a5f66, glass: 0x26323e,
  },
  {
    kind: 'shophouse', cn: '商业街铺', style: 3, fh: 3.0, base: 0.15, firstH: 3.9, floors: [2, 8],
    w: [8, 24], d: [8, 12], shop: 1, roofH: 1.0, zone: 'commercial', variantPool: 5,
    wall: [0xd9c6a5, 0xc9b08a, 0xb8997a, 0xd6a98e, 0xc2a48c], trim: 0x8b7a63, roof: 0x6a6259, glass: 0x2a3641,
    frame: [0x9aa3a6, 0xf4f1ea, 0x2b2b2b, 0x3f6b4f], band: [0xf2efe6, 0xe9dfc8, 0xcfc6b4, 0xb9b2a4], sign: [0x1d3c52, 0x7a2a24, 0x1f3d31],
  },
  {
    kind: 'convenience', cn: '便利店', style: 3, fh: 2.8, base: 0.15, firstH: 3.6, floors: [1, 1],
    w: [6, 10], d: [7, 11], shop: 1, roofH: 0.6, zone: 'commercial', variantPool: 4,
    wall: [0xe8e2d2, 0xdfe6e0, 0xd8d2c0], trim: 0x9b9b93, roof: 0x7b7b7b, glass: 0x2b3945,
    frame: [0x9aa3a6, 0xf4f1ea, 0x2b2b2b], band: [0xf2efe6, 0xe9dfc8, 0xcfc6b4], sign: [0x1d3c52, 0x7a2a24, 0x1f3d31],
  },
  {
    kind: 'fastfood', cn: '快餐', style: 3, fh: 2.75, base: 0.15, firstH: 3.8, floors: [1, 2],
    w: [8, 14], d: [8, 12], shop: 1, roofH: 0.8, zone: 'commercial', variantPool: 4,
    wall: [0xe2d0b0, 0xd7bfa0, 0xe6d8bd], trim: 0xa58a60, roof: 0x7c6a57, glass: 0x2c3944,
    frame: [0x9aa3a6, 0xf4f1ea, 0x3f6b4f, 0x2b2b2b], band: [0xf2efe6, 0xe9dfc8, 0xcfc6b4], sign: [0x8e2220, 0x1b3350, 0x6b4a12],
  },
  {
    kind: 'bar', cn: '酒吧', style: 3, fh: 2.75, base: 0.15, firstH: 3.8, floors: [1, 3],
    w: [8, 16], d: [8, 14], shop: 1, roofH: 0.8, zone: 'commercial', variantPool: 4,
    wall: [0x7c5b52, 0x6b5a4d, 0x89685a], trim: 0x9a8468, roof: 0x4c4843, glass: 0x2b3a46,
    frame: [0x2b2b2b, 0xb08a3c], band: [0x6b4a2a, 0x9a8468], sign: [0x5a1e1e, 0x1f3d31, 0x1d3c52],
  },
  {
    kind: 'bistro', cn: '精品餐饮', style: 3, fh: 2.75, base: 0.15, firstH: 3.8, floors: [1, 3],
    w: [9, 16], d: [9, 14], shop: 1, roofH: 0.8, zone: 'commercial', variantPool: 4,
    wall: [0xd3c2a8, 0xc0a98b, 0xdbceb8], trim: 0x8a7b64, roof: 0x5c5348, glass: 0x2c3a45,
    frame: [0x3f6b4f, 0x2b2b2b, 0xf4f1ea], band: [0xcfc6b4, 0xe9dfc8], sign: [0x1f3d31, 0x6b4a12, 0x7a2a24],
  },
  {
    kind: 'apartment', cn: '板式公寓', style: 4, fh: 3.1, base: 0.35, firstH: 4.2, floors: [3, 9],
    w: [10, 20], d: [10, 14], shop: 0, roofH: 0.8, zone: 'residential', variantPool: 3,
    wall: [0xcfc4b2, 0xd8d0c0, 0xbfb6a4], trim: 0xa8a090, roof: 0x7a7469, glass: 0x263440,
  },
  {
    kind: 'office', cn: '写字楼', style: 4, fh: 3.8, base: 0.15, firstH: 4.8, floors: [4, 14],
    w: [16, 34], d: [12, 20], shop: 1, roofH: 1.0, zone: 'commercial', variantPool: 4,
    wall: [0x9aa3ad, 0xb0b6bd, 0x8a95a3, 0xc2c7cc], trim: 0x77808a, roof: 0x6d747c, glass: 0x27394a,
    frame: [0x2b2b2b, 0x9aa3a6], band: [0xc2c7cc, 0x9aa3ad], sign: [0x1d3c52, 0x7a2a24],
  },
  {
    kind: 'hotel', cn: '酒店', style: 5, fh: 3.2, base: 0.15, firstH: 5.6, floors: [7, 30],
    w: [26, 56], d: [16, 24], shop: 1, roofH: 2.0, zone: 'commercial', variantPool: 3,
    wall: [0xc9bfae, 0xb6b0a4, 0xd6cdbd], trim: 0x8e8779, roof: 0x5c5a57, glass: 0x263747,
    frame: [0xb08a3c, 0x2b2b2b], band: [0xd6cdbd, 0xc9bfae], sign: [0x5a1e1e, 0x1d3c52],
  },
  {
    kind: 'supermarket', cn: '中心商超', style: 3, fh: 3.2, base: 0.15, firstH: 5.2, floors: [1, 6],
    w: [20, 46], d: [18, 26], shop: 1, roofH: 1.0, zone: 'commercial', variantPool: 3,
    wall: [0xc7c2b6, 0xb9b4a8, 0xd2cdc0], trim: 0x938d80, roof: 0x77736c, glass: 0x2a3946,
    frame: [0x9aa3a6, 0x2b2b2b], band: [0xf2efe6, 0xcfc6b4], sign: [0x8e2220, 0x1d3c52, 0x6b4a12],
  },
  {
    kind: 'landmark', cn: '高层建筑', style: 5, fh: 3.8, base: 0.15, firstH: 6.2, floors: [16, 48],
    w: [24, 42], d: [18, 30], shop: 1, roofH: 2.0, zone: 'commercial', variantPool: 3,
    wall: [0x8c98a8, 0x9aa6b4, 0x7d8b9c], trim: 0x6f7a86, roof: 0x5a626d, glass: 0x243646,
    frame: [0x2b2b2b, 0x9aa3a6], band: [0x9aa6b4], sign: [0x1d3c52],
  },
  {
    kind: 'cbd', cn: 'CBD 塔楼', style: 5, fh: 4.0, base: 0.15, firstH: 5.8, floors: [30, 70],
    w: [22, 40], d: [18, 34], shop: 1, roofH: 2.0, zone: 'commercial', variantPool: 4,
    wall: [0x6e7f93, 0x7f8ea0, 0x5f6f83, 0x8a96a3], trim: 0x5e6b78, roof: 0x4c5765, glass: 0x223443,
    frame: [0x2b2b2b, 0x9aa3a6], band: [0x7f8ea0], sign: [0x1d3c52, 0x7a2a24],
  },
];

const KIND_INDEX = Object.fromEntries(KINDS.map((k, i) => [k.kind, i]));

/** 各圈层（核心 / 城区 / 外围）抽楼型的权重 */
const ZONE_POOL = {
  core: [
    ['cbd', 16], ['landmark', 10], ['hotel', 13], ['office', 18], ['supermarket', 6],
    ['apartment', 10], ['shophouse', 16], ['bar', 3],
  ],
  mid: [
    ['apartment', 14], ['rowhouse', 14], ['shophouse', 16], ['office', 7], ['house', 10],
    ['supermarket', 2], ['bar', 4], ['bistro', 4], ['fastfood', 6], ['convenience', 6],
    ['tenement', 6], ['mansion', 2], ['hotel', 2],
  ],
  outer: [
    ['tenement', 16], ['house', 16], ['rowhouse', 12], ['stonehouse', 14], ['shack', 16],
    ['mansion', 3], ['shophouse', 7], ['convenience', 4], ['fastfood', 4], ['bar', 3],
    ['bistro', 3], ['apartment', 2],
  ],
};

/** 每个圈层的排布：几排、每排多深（米）、楼间距（米） */
const ZONE_ROWS = {
  core: { rows: 2, rowD: 36, gap: [2, 5], pad: 5 },
  mid: { rows: 2, rowD: 36, gap: [1, 3.5], pad: 4 },
  outer: { rows: 1, rowD: 42, gap: [4, 10], pad: 5 },
};

/* ============================================================ 随机 */

function mulberry32(a) {
  let s = a >>> 0;
  return function () {
    s = (s + 0x6D2B79F5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function hash2(seed, i, j) {
  let h = (seed ^ Math.imul(i, 374761393) ^ Math.imul(j, 668265263)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}
const lerp = (a, b, t) => a + (b - a) * t;

function pickWeighted(pool, r) {
  let total = 0;
  for (const it of pool) total += it[1];
  let x = r * total;
  for (const it of pool) {
    x -= it[1];
    if (x <= 0) return it[0];
  }
  return pool[pool.length - 1][0];
}

/* ============================================================ 规划表 */

/**
 * @param {number} seed 城市种子
 * @param {number} side 城市边长（米）；面积 = side²
 * @param {{forceKind?: string}} opts `forceKind`：全城只撒这一種楼（对比不同画法时看同一栋楼）
 */
export function buildPlan(seed, side, opts = {}) {
  const half = side / 2;
  const nx = Math.max(1, Math.floor(side / PITCH_X));
  const nz = Math.max(1, Math.floor(side / PITCH_Z));
  // 网格从城市西/北边（-half）起排，和地面着色器的街道格子同一套对齐
  const ox = -half;
  const oz = -half;
  const forceIdx = opts.forceKind ? KIND_INDEX[opts.forceKind] : -1;

  /* 逐栋累积（普通数组，最后转类型化数组） */
  const bx = [], bz = [], bw = [], bd = [], bh = [];
  const bFloors = [], bKind = [], bStyle = [], bVariant = [], bForm = [], bZone = [], bSeed = [];
  const bWall = [], bTrim = [], bRoof = [], bGlass = [], bFrame = [], bBand = [], bSign = [];
  const zoneCount = { core: 0, mid: 0, outer: 0 };
  const kindCount = new Array(KINDS.length).fill(0);
  let blocks = 0, buildings = 0, emptyBlocks = 0;
  let spawn = null, spawnScore = -1;

  const ROOF_TALL = new Set(['cbd', 'landmark', 'hotel']);

  for (let j = 0; j < nz; j++) {
    for (let i = 0; i < nx; i++) {
      const x0 = ox + i * PITCH_X + ST_X;
      const z0 = oz + j * PITCH_Z + ST_Z;
      const cx = x0 + BLOCK_W * 0.5;
      const cz = z0 + BLOCK_D * 0.5;

      blocks++;
      // 圈层：离市中心越近越繁华，叠一点街区噪声，让边界犬牙交错
      const d = Math.hypot(cx, cz) / half;
      const s = 1 - d + (hash2(seed, i, j) - 0.5) * 0.16;
      const zone = s > 0.80 ? 'core' : s > 0.40 ? 'mid' : 'outer';
      zoneCount[zone]++;

      // 选出生点：核心外圈一条街口，能同时看见中城和远处塔楼
      if (zone === 'mid' && spawn === null) {
        const sc = 1 - Math.abs(d - 0.24);
        if (sc > spawnScore) {
          spawnScore = sc;
          spawn = { x: x0 - ST_X * 0.5, z: z0 - ST_Z * 0.5, i, j };
        }
      }

      const rng = mulberry32((hash2(seed, i + 101, j + 211) * 4294967296) | 0);
      // 4% 的街区留空（小广场 / 绿地），给街道一点呼吸
      if (rng() < 0.04) { emptyBlocks++; continue; }

      const conf = ZONE_ROWS[zone];
      const pool = forceIdx >= 0 ? [[forceIdx, 1]] : ZONE_POOL[zone].map(([k, w]) => [KIND_INDEX[k], w]);
      const rowSpan = conf.rows * conf.rowD;
      const spare = BLOCK_D - rowSpan;
      const frontPad = conf.pad + Math.max(0, spare) * 0.35;

      for (let r = 0; r < conf.rows; r++) {
        const rowCz = z0 + frontPad + r * conf.rowD + conf.rowD * 0.5;
        let x = x0 + 1;
        const xEnd = x0 + BLOCK_W - 1;

        while (x < xEnd - 5) {
          const ki = pickWeighted(pool, rng());
          const K = KINDS[ki];

          let w = lerp(K.w[0], K.w[1], Math.pow(rng(), 1.35));
          let dpt = lerp(K.d[0], K.d[1], rng());
          // 排深限制（特别深的塔楼 / 酒店夹一下）
          if (dpt > conf.rowD - 2) dpt = conf.rowD - 2;

          // 宽度拉满整排：留一点缝，不够一个最小开间就收工
          const remain = xEnd - x;
          if (w > remain) w = remain;
          if (w < K.w[0] * 0.72) break;

          let floors = Math.round(lerp(K.floors[0], K.floors[1], Math.pow(rng(), 2.0)));
          if (floors < K.floors[0]) floors = K.floors[0];

          const groundH = K.firstH;
          const h = +(groundH + (floors - 1) * K.fh + K.roofH).toFixed(2);

          const wc = K.wall[(rng() * K.wall.length) | 0];
          const variant = (rng() * K.variantPool) | 0;
          const form = (rng() * 4) | 0;
          const pick = (arr, fb) => (arr && arr.length ? arr[(rng() * arr.length) | 0] : fb);

          bx.push(+(x + w * 0.5).toFixed(2));
          bz.push(+rowCz.toFixed(2));
          bw.push(+w.toFixed(2));
          bd.push(+dpt.toFixed(2));
          bh.push(h);
          bFloors.push(floors);
          bKind.push(ki);
          bStyle.push(K.style);
          bVariant.push(variant);
          bForm.push(form);
          bZone.push(K.zone);
          bSeed.push(+rng().toFixed(4));
          bWall.push(wc);
          bTrim.push(K.trim);
          bRoof.push(K.roof);
          bGlass.push(K.glass);
          bFrame.push(pick(K.frame, K.trim));
          bBand.push(pick(K.band, K.trim));
          bSign.push(pick(K.sign, K.trim));
          kindCount[ki]++;
          buildings++;

          x += w + lerp(conf.gap[0], conf.gap[1], rng());
          // 排满了：抽到的楼型太宽放不下时，先抽小一点的楼型再试一轮
          if (xEnd - x < 5) break;
        }
      }
    }
  }

  if (!spawn) spawn = { x: ox + nx * PITCH_X * 0.5, z: oz + nz * PITCH_Z * 0.5, i: nx >> 1, j: nz >> 1 };

  const n = buildings;
  const f32 = (a) => Float32Array.from(a);
  const plan = {
    seed, side, half, nx, nz, ox, oz, blocks, emptyBlocks, buildings, zoneCount, kindCount,
    spawn,
    x: f32(bx), z: f32(bz), w: f32(bw), d: f32(bd), h: f32(bh),
    floors: Uint16Array.from(bFloors), kindIdx: Uint8Array.from(bKind), style: Uint8Array.from(bStyle),
    variant: Uint8Array.from(bVariant), form: Uint8Array.from(bForm), bseed: f32(bSeed),
    wall: Uint32Array.from(bWall), trim: Uint32Array.from(bTrim), roof: Uint32Array.from(bRoof), glass: Uint32Array.from(bGlass),
    frame: Uint32Array.from(bFrame), band: Uint32Array.from(bBand), sign: Uint32Array.from(bSign),
    forcedKind: opts.forceKind || null,
    zoneId: Uint8Array.from(bZone.map((z) => (z === 'core' ? 0 : z === 'mid' ? 1 : 2))),
    zoneName: bZone,
  };
  plan.groundH = new Float32Array(n);
  for (let k = 0; k < n; k++) plan.groundH[k] = KINDS[plan.kindIdx[k]].firstH;
  plan.index = buildCityIndex(plan, 64);
  // 出生点镜头朝向市中心（镜头视线 = (-sin yaw, -cos yaw)）
  plan.spawnYaw = Math.atan2(plan.spawn.x, plan.spawn.z);
  return plan;
}

/** 均匀网格索引：碰撞查询与近景模型调度共用（每栋楼按中心落格） */
export function buildCityIndex(plan, cell = 64) {
  const cs = cell;
  const gridN = Math.max(1, Math.ceil(plan.side / cs));
  const n = plan.buildings;
  const first = new Int32Array(gridN * gridN).fill(-1);
  const next = new Int32Array(n);
  const { x, z, half } = plan;
  for (let k = 0; k < n; k++) {
    let gx = Math.floor((x[k] + half) / cs);
    let gz = Math.floor((z[k] + half) / cs);
    if (gx < 0) gx = 0; else if (gx >= gridN) gx = gridN - 1;
    if (gz < 0) gz = 0; else if (gz >= gridN) gz = gridN - 1;
    const c = gz * gridN + gx;
    next[k] = first[c];
    first[c] = k;
  }
  return { cs, gridN, first, next };
}

/** 遍历一个圆范围内的楼（回调拿索引；大范围时只做粗筛，调用方自己算精确距离） */
export function forEachNear(plan, px, pz, radius, fn) {
  const { cs, gridN, first, next } = plan.index;
  const { half } = plan;
  let x0 = Math.floor((px - radius + half) / cs), x1 = Math.floor((px + radius + half) / cs);
  let z0 = Math.floor((pz - radius + half) / cs), z1 = Math.floor((pz + radius + half) / cs);
  if (x0 < 0) x0 = 0; if (z0 < 0) z0 = 0;
  if (x1 >= gridN) x1 = gridN - 1; if (z1 >= gridN) z1 = gridN - 1;
  for (let gz = z0; gz <= z1; gz++) {
    for (let gx = x0; gx <= x1; gx++) {
      for (let k = first[gz * gridN + gx]; k !== -1; k = next[k]) fn(k);
    }
  }
}

/** 一栋楼的实例字节数（10 个顶点属性：3+3+4+4+3+3+3+3+3+3 个 float + 1 个可见位） */
export const INSTANCE_FLOATS = 36;
export const INSTANCE_BYTES = INSTANCE_FLOATS * 4;