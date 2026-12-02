/**
 * PvP 无头战斗核心回归测试
 * 运行：node tools/pvp-core-test.mjs
 *
 * 覆盖：地形确定性、回合权限、移动预算、弹道与地形破坏、
 *       回合切换/超时判负、全灭结算、实时模式冷却与切换。
 */
import { BattleCore } from "../site/stone-wars/js/core/battle-core.js";
import { PVP_MAPS, PVP_TURN_SECONDS, pvpWeaponPool } from "../site/stone-wars/js/core/pvp-config.js";

let passed = 0;
const failures = [];

function check(name, cond, detail = "") {
  if (cond) {
    passed++;
  } else {
    failures.push(`${name}${detail ? " :: " + detail : ""}`);
  }
}

function newCore(mode = "turn", names = ["甲", "乙"], map = PVP_MAPS[0]) {
  return new BattleCore({ mode, map, seed: map.seed, names });
}

// 1. 同种子地图确定性
{
  const a = newCore();
  const b = newCore();
  let same = a.terrain.grid.length === b.terrain.grid.length;
  if (same) {
    for (let i = 0; i < a.terrain.grid.length; i++) {
      if (a.terrain.grid[i] !== b.terrain.grid[i]) { same = false; break; }
    }
  }
  check("同种子地形一致", same);
  check("初始 6 名单位", a.units.length === 6);
  check("初始轮到 0 队", a.turnTeam === 0 && a.phase === "aim");
}

// 2. 回合制移动权限与预算
{
  const core = newCore();
  check("对方输入被拒绝", core.setInput(1, 1) === false);
  check("己方输入被接受", core.setInput(0, 1) === true);
  const u = core.activeUnit(0);
  const x0 = u.x;
  for (let i = 0; i < 30; i++) core.tick(1 / 30);
  check("己方单位向右移动", u.x > x0, `x0=${x0} x=${u.x}`);
  check("移动预算被消耗", core.moveBudget < 150, `budget=${core.moveBudget}`);
  check("移动不超过预算", core.moveBudget >= 0);
}

// 3. 开火 -> 弹道结算 -> 切回合
{
  const core = newCore();
  const r = core.fire(0, { weapon: pvpWeaponPool(core.map.era)[0], angle: -0.6, power: 0.7 });
  check("开火成功", r.ok, JSON.stringify(r));
  check("进入弹道阶段", core.phase === "flying");
  check("重复开火被拒绝", core.fire(0, { weapon: "spear", angle: -0.6, power: 0.7 }).ok === false);
  for (let i = 0; i < 600 && core.phase === "flying"; i++) core.tick(1 / 30);
  check("弹道结束后切换回合", core.turnTeam === 1 && core.phase === "aim", `phase=${core.phase} team=${core.turnTeam}`);
  check("行动数 +1", core.actionNo === 2);
}

// 4. 爆炸会改变地形
{
  const core = newCore();
  const before = core.terrain.grid.slice();
  const u = core.activeUnit(0);
  // 朝脚下开火：短距离榴弹会落到附近并爆炸
  core.fire(0, { weapon: "grenade", angle: 0.9, power: 0.35 });
  for (let i = 0; i < 400 && core.projectiles.length; i++) core.tick(1 / 30);
  let changed = false;
  for (let i = 0; i < before.length; i++) {
    if (before[i] !== core.terrain.grid[i]) { changed = true; break; }
  }
  check("爆炸挖掉地形", changed, `unitY=${u.y}`);
}

// 5. 回合超时：连续两次判负
{
  const core = newCore();
  core.turnLeft = 0.01;
  core.tick(1 / 30);
  check("第一次超时切回合", core.turnTeam === 1 && !core.result);
  core.turnLeft = 0.01;
  core.tick(1 / 30);
  check("对手也超时后回到己方", core.turnTeam === 0 && !core.result);
  core.turnLeft = 0.01;
  core.tick(1 / 30);
  check("同一方连续两次超时判负", core.result && core.result.winner === 1, JSON.stringify(core.result));
}

// 6. 全灭结算
{
  const core = newCore();
  for (const u of core.units) {
    if (u.team === 1) core._damageUnit(u, 9999, 0);
  }
  core.tick(1 / 30);
  check("一方全灭结束对局", core.result && core.result.winner === 0, JSON.stringify(core.result));
  check("击杀数统计", core.stats[0].kills === 3, JSON.stringify(core.stats[0]));
}

// 7. 快照包含必要字段，且地形快照可还原
{
  const core = newCore();
  core.fire(0, { weapon: "boulder", angle: -0.9, power: 0.8 });
  for (let i = 0; i < 300 && core.projectiles.length; i++) core.tick(1 / 30);
  const snap = core.snapshot();
  check("快照含单位/弹道/风/回合", Array.isArray(snap.units) && Array.isArray(snap.projectiles) && typeof snap.wind === "number" && typeof snap.turnLeft === "number");
  const ts = core.terrainState();
  check("地形快照为 base64", typeof ts.grid === "string" && ts.grid.length > 100);
}

// 8. 实时模式：双方同时可控、冷却、切换
{
  const core = newCore("realtime");
  check("实时模式双方向可操作", core.setInput(0, 1) && core.setInput(1, -1));
  const weapon = pvpWeaponPool(core.map.era)[0];
  const a = core.fire(0, { weapon, angle: -0.5, power: 0.6 });
  check("实时开火成功", a.ok, JSON.stringify(a));
  const b = core.fire(0, { weapon, angle: -0.5, power: 0.6 });
  check("实时武器冷却拦截连发", b.ok === false && /冷却/.test(b.error || ""));
  const sw = core.switchUnit(0);
  check("实时切换成功", sw.ok, JSON.stringify(sw));
  check("切换后进入冷却", core.switchCd[0] > 0);
  const sw2 = core.switchUnit(0);
  check("冷却期间禁止再次切换", sw2.ok === false);
  for (let i = 0; i < 100; i++) core.tick(1 / 30);
  check("切换冷却随时间恢复", core.switchCd[0] === 0);
}

// 9. 20 回合上限：血量高者获胜
{
  const core = newCore();
  core.actionNo = 21;
  core.units.find((u) => u.team === 1).hp = 10;
  core._checkActionLimit();
  check("行动上限按血量判定", core.result && core.result.winner === 0, JSON.stringify(core.result));
}

console.log(`\nPvP 核心测试：${passed} 通过，${failures.length} 失败`);
if (failures.length) {
  for (const f of failures) console.error(" ✗ " + f);
  process.exit(1);
}
console.log("✓ 全部通过");
