/**
 * 石器大战 · PvP 竞技规则配置（浏览器与 Node 服务端共用）
 * ------------------------------------------------------------
 * 这里只放「服务端也要用到」的常量：
 * - 竞技地图池（同种子生成同一张地图，双方地形完全一致）
 * - 竞技武器池（按时代解锁全部武器，与单机满配武器栏一致）
 * - 回合/实时模式的节奏参数
 */
import { ALL_ERA_WEAPONS, WEAPONS } from "../levels.js";

export const PVP_VERSION = 2;
export const PVP_UNIT_COUNT = 3;
export const PVP_UNIT_MIN = 1;
export const PVP_UNIT_MAX = 5;
export const PVP_UNIT_HP = 200;
export const PVP_MAX_MOVE = 150;
export const PVP_MOVE_SPEED = 112;
export const PVP_TURN_SECONDS = 30;
export const PVP_TURN_LIMIT = 20;
export const PVP_REALTIME_SECONDS = 180;
export const PVP_SWITCH_COOLDOWN = 3;
export const PVP_WIND_MAX = 2;
export const PVP_WIND_INTERVAL = 7;
export const PVP_RECONNECT_TURN = 60;
export const PVP_RECONNECT_REALTIME = 30;
/** 每个房间武器栏上限：修仙时代技能最多，取其全量数量 */
export const PVP_WEAPON_MAX = Math.max(
  ...Object.values(ALL_ERA_WEAPONS).map((ids) => ids.length),
);

/**
 * 可匹配的时代。
 * random 表示不限制时代，匹配时会与任意时代兼容。
 */
export const PVP_ERAS = [
  { id: "random", name: "随机时代", short: "随机", color: "#ffd27c" },
  { id: "stone", name: "石器时代", short: "石器", color: "#d8b06a" },
  { id: "iron", name: "铁骑时代", short: "铁骑", color: "#9fb0c2" },
  { id: "gun", name: "火器时代", short: "火器", color: "#ffa15c" },
  { id: "mech", name: "机械时代", short: "机械", color: "#6fe8ff" },
  { id: "cultivation", name: "修仙时代", short: "修仙", color: "#c8a8ff" },
];

export function pvpEraName(id) {
  const era = PVP_ERAS.find((e) => e.id === id);
  return era ? era.name : "随机时代";
}

/**
 * 竞技地图池。
 * id 沿用关卡编号，只用于地形材质/障碍数量；seed 固定，保证前后端生成同一张图。
 */
export const PVP_MAPS = [
  { key: "hills", name: "晨光丘陵", id: 2, era: "stone", style: "hills", theme: "dawn", seed: 72101 },
  { key: "plateau", name: "断崖高原", id: 4, era: "stone", style: "plateau", theme: "day", seed: 72102 },
  { key: "canyon", name: "铁骑峡谷", id: 6, era: "iron", style: "canyon", theme: "dusk", seed: 72103 },
  { key: "fortress", name: "要塞攻防", id: 8, era: "iron", style: "fortress", theme: "day", seed: 72104 },
  { key: "trench", name: "火器战壕", id: 7, era: "gun", style: "trench", theme: "dusk", seed: 72105 },
  { key: "dunes", name: "黄沙沙丘", id: 5, era: "gun", style: "dunes", theme: "dawn", seed: 72106 },
  { key: "volcano", name: "熔岩火山", id: 3, era: "mech", style: "volcano", theme: "volcano", seed: 72107 },
  { key: "pyramid", name: "机械金字塔", id: 1, era: "mech", style: "pyramid", theme: "night", seed: 72108 },
  { key: "floatpeak", name: "浮空仙峰", id: 42, era: "cultivation", style: "floatpeak", theme: "immortal", seed: 72109 },
  { key: "penglai", name: "蓬莱仙岛", id: 44, era: "cultivation", style: "penglai", theme: "penglai", seed: 72110 },
  // ---- 扩展场景：每个时代补充更多地形 ----
  { key: "forest", name: "蘑菇林地", id: 5, era: "stone", style: "forest", theme: "day", seed: 72111 },
  { key: "cave", name: "幽暗石窟", id: 6, era: "stone", style: "cave", theme: "night", seed: 72112 },
  { key: "bridge", name: "断崖铁桥", id: 11, era: "iron", style: "bridge", theme: "dusk", seed: 72113 },
  { key: "ironcave", name: "铁甲地穴", id: 12, era: "iron", style: "cave", theme: "night", seed: 72114 },
  { key: "gunhills", name: "夜袭高地", id: 19, era: "gun", style: "hills", theme: "night", seed: 72115 },
  { key: "gunfort", name: "火药要塞", id: 21, era: "gun", style: "fortress", theme: "volcano", seed: 72116 },
  { key: "mechdunes", name: "电磁沙海", id: 27, era: "mech", style: "dunes", theme: "night", seed: 72117 },
  { key: "mechbridge", name: "机械断桥", id: 28, era: "mech", style: "bridge", theme: "night", seed: 72118 },
  { key: "spiritvalley", name: "灵谷秘境", id: 45, era: "cultivation", style: "spiritvalley", theme: "spirit", seed: 72119 },
  { key: "swordgrave", name: "万剑剑冢", id: 43, era: "cultivation", style: "swordgrave", theme: "swordgrave", seed: 72120 },
  { key: "palace", name: "天宫台阶", id: 47, era: "cultivation", style: "palace", theme: "palace", seed: 72121 },
];

/** 各时代可用的全部武器（与单机无尽模式一致，包含该时代全部技能） */
export const PVP_WEAPON_POOL = {
  stone: [...ALL_ERA_WEAPONS.stone],
  iron: [...ALL_ERA_WEAPONS.iron],
  gun: [...ALL_ERA_WEAPONS.gun],
  mech: [...ALL_ERA_WEAPONS.mech],
  cultivation: [...ALL_ERA_WEAPONS.cultivation],
};

/**
 * 与单机 ammoFor（20 级）一致的弹药配置：
 * 武器栏第一格无限，其余按类型递减。
 */
export function pvpAmmoFor(ids) {
  const ammo = {};
  (ids || []).forEach((id, i) => {
    if (i === 0) ammo[id] = 9999;
    else if (id === "meteor" || id === "railgun") ammo[id] = 3;
    else if (["rocket", "mortar", "cannon", "gravity", "drone"].includes(id)) ammo[id] = 5;
    else if (["cluster", "molotov", "watermelon"].includes(id)) ammo[id] = 6;
    else ammo[id] = 8;
  });
  return ammo;
}

/** 兼容旧引用：按武器 id 的基准弹药（弹药栏第一格请用 pvpAmmoFor） */
export const PVP_AMMO = {
  spear: 8, boulder: 5, grenade: 4, banana: 4, spike: 5, boomerang: 4, meteor: 2,
  watermelon: 3, durian: 4, poisonshroom: 4,
  crossbow: 8, cannon: 5, firebomb: 4, flail: 4, flare: 6,
  rifle: 12, mortar: 5, rocket: 4, molotov: 4, cluster: 4,
  laser: 10, railgun: 4, drone: 4, gravity: 4,
  sword: 8, fireball: 5, thunder: 4, shieldcharm: 3, soulchain: 4,
  swordarray: 3, dragonpalm: 3, teleport: 3, poisonmist: 3,
  heal: 3, storm: 3, skylightning: 2, formation: 2, mend: 1, stonewall: 2,
};

/** 双方出生点（像素 x，最多 5 名族人；y 由地形地表决定） */
export const PVP_SPAWNS = [
  [84, 140, 196, 252, 308],
  [1196, 1140, 1084, 1028, 972],
];

export function pvpWeaponPool(era) {
  return PVP_WEAPON_POOL[era] || PVP_WEAPON_POOL.stone;
}

/** 某时代全部地图（随机时代返回全部） */
export function pvpMapsForEra(era) {
  if (!era || era === "random") return [...PVP_MAPS];
  return PVP_MAPS.filter((m) => m.era === era);
}

/**
 * 校验并归一化房间设置。返回 {ok, settings?, error?}
 * - era：必须是具体时代（好友房不随机）
 * - mapKey：必须是该时代地图
 * - weapons：必须是该时代武器子集，1 把起，最多为该时代全部技能数
 * - unitCount：1~5
 */
export function normalizeRoomSettings(input = {}, fallbackEra = "stone") {
  const era = String(input.era || fallbackEra);
  const pool = PVP_WEAPON_POOL[era];
  if (!pool) return { ok: false, error: "未知时代" };
  const maps = pvpMapsForEra(era);
  let mapKey = String(input.mapKey || "");
  if (mapKey && !maps.some((m) => m.key === mapKey)) {
    return { ok: false, error: "地图不属于该时代" };
  }
  if (!mapKey) mapKey = maps[0].key;
  let weapons = Array.isArray(input.weapons) ? input.weapons.filter((id) => pool.includes(id)) : [];
  weapons = [...new Set(weapons)];
  if (input.weapons && Array.isArray(input.weapons) && weapons.length !== new Set(input.weapons).size) {
    return { ok: false, error: "存在不属于该时代的武器" };
  }
  if (!weapons.length) weapons = [...pool];
  if (weapons.length > PVP_WEAPON_MAX) return { ok: false, error: `武器最多选择 ${PVP_WEAPON_MAX} 把` };
  // 保持该时代武器栏顺序，便于编号键位一致
  weapons = pool.filter((id) => weapons.includes(id));
  let unitCount = Number(input.unitCount);
  if (!Number.isInteger(unitCount)) unitCount = PVP_UNIT_COUNT;
  unitCount = Math.max(PVP_UNIT_MIN, Math.min(PVP_UNIT_MAX, unitCount));
  // 回合限时：0 = 不限时，其余一律回到默认 30 秒
  const turnSeconds = Number(input.turnSeconds) === 0 ? 0 : PVP_TURN_SECONDS;
  const noCooldown = input.noCooldown === true || input.noCooldown === "true";
  const infiniteAmmo = input.infiniteAmmo === true || input.infiniteAmmo === "true";
  return {
    ok: true,
    settings: {
      era,
      mapKey,
      weapons,
      unitCount,
      turnSeconds,
      noCooldown,
      infiniteAmmo,
    },
  };
}

export function pvpWeapon(id) {
  return WEAPONS[id] || null;
}

export function findPvpMap(key) {
  return PVP_MAPS.find((m) => m.key === key) || null;
}

/** 段位（与后端保持一致，仅用于展示） */
export function pvpRank(rating) {
  const r = Number(rating) || 1000;
  if (r < 900) return { key: "bronze", name: "青铜", color: "#c98a5a" };
  if (r < 1100) return { key: "silver", name: "白银", color: "#b9c4cf" };
  if (r < 1300) return { key: "gold", name: "黄金", color: "#ffd25e" };
  if (r < 1500) return { key: "platinum", name: "铂金", color: "#7ff0d8" };
  if (r < 1700) return { key: "diamond", name: "钻石", color: "#9ff4ff" };
  return { key: "king", name: "王者", color: "#ff9a8c" };
}
