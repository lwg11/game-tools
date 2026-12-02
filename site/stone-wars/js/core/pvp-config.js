/**
 * 石器大战 · PvP 竞技规则配置（浏览器与 Node 服务端共用）
 * ------------------------------------------------------------
 * 这里只放「服务端也要用到」的常量：
 * - 竞技地图池（同种子生成同一张地图，双方地形完全一致）
 * - 竞技武器池（只选用弹道确定、无随机落点、无回溯的武器）
 * - 回合/实时模式的节奏参数
 */
import { WEAPONS } from "../levels.js";

export const PVP_VERSION = 1;
export const PVP_UNIT_COUNT = 3;
export const PVP_UNIT_HP = 100;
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
];

/** 各时代 PvP 武器池：只含轨迹确定、服务端可稳定复现的武器 */
export const PVP_WEAPON_POOL = {
  stone: ["spear", "boulder", "grenade", "boomerang"],
  iron: ["crossbow", "cannon", "firebomb", "flare"],
  gun: ["rifle", "mortar", "rocket", "molotov"],
  mech: ["laser", "railgun", "gravity", "cannon"],
  cultivation: ["sword", "fireball", "thunder", "storm"],
};

/** 每个单位每种武器的弹药数（按武器 id 统一配置） */
export const PVP_AMMO = {
  spear: 8, boulder: 5, grenade: 4, boomerang: 4,
  crossbow: 8, cannon: 5, firebomb: 4, flare: 4,
  rifle: 12, mortar: 5, rocket: 4, molotov: 4,
  laser: 10, railgun: 6, gravity: 4,
  sword: 8, fireball: 5, thunder: 4, storm: 3,
};

/** 双方出生点（像素 x，y 由地形地表决定） */
export const PVP_SPAWNS = [[84, 140, 196], [1196, 1140, 1084]];

export function pvpWeaponPool(era) {
  return PVP_WEAPON_POOL[era] || PVP_WEAPON_POOL.stone;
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
