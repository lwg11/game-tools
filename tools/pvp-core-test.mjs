/**
 * PvP 无头战斗核心回归测试
 * 运行：node tools/pvp-core-test.mjs
 *
 * 覆盖：地形确定性、回合权限、移动预算、弹道与地形破坏、
 *       回合切换/超时判负、全灭结算、实时模式冷却与切换。
 */
import { BattleCore } from "../site/stone-wars/js/core/battle-core.js";
import {
  PVP_MAPS, PVP_TURN_SECONDS, PVP_WEAPON_POOL, pvpMapsForEra, pvpWeaponPool, normalizeRoomSettings,
} from "../site/stone-wars/js/core/pvp-config.js";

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
  // 全灭后要等死亡动画缓冲（0.9s）再结算
  for (let i = 0; i < 12; i++) core.tick(1 / 30);
  check("全灭后先播放死亡动画不立即结算", !core.result);
  for (let i = 0; i < 40; i++) core.tick(1 / 30);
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
  const sw3 = core.switchUnit(0, 2);
  check("可指定族人切换", sw3.ok && core.active[0] === 2, JSON.stringify(sw3));
}

// 9. 20 回合上限：血量高者获胜
{
  const core = newCore();
  core.actionNo = 21;
  core.units.find((u) => u.team === 1).hp = 10;
  core._checkActionLimit();
  check("行动上限按血量判定", core.result && core.result.winner === 0, JSON.stringify(core.result));
}

// 10. 房间设置：武器白名单 / 地图 / 族人数（1~5）
{
  const full = pvpWeaponPool("cultivation");
  const core = new BattleCore({
    mode: "turn", map: PVP_MAPS.find((m) => m.key === "floatpeak"), seed: 9,
    names: ["甲", "乙"], settings: { era: "cultivation", weapons: full, unitCount: 5 },
  });
  check("5v5 共 10 名族人", core.units.length === 10, String(core.units.length));
  check("修仙满配全部技能", core.weaponPool.length === full.length, String(core.weaponPool.length));
  check("武器库与时代一致", core.weaponPool.join(",") === full.join(","));
  const sub = new BattleCore({
    mode: "turn", map: PVP_MAPS[0], seed: 10, names: ["甲", "乙"],
    settings: { era: "stone", weapons: ["spear", "boulder"], unitCount: 1 },
  });
  check("白名单只保留 2 把武器", sub.weaponPool.join(",") === "spear,boulder", sub.weaponPool.join(","));
  check("1v1 族人数量", sub.units.length === 2, String(sub.units.length));
  check("快照 JSON 可序列化（无 Infinity）", (() => {
    try { JSON.stringify(sub.snapshot()); return true; } catch { return false; }
  })());
}

// 11. 每个时代的全部武器都能开火并完成结算
{
  let fired = 0;
  let settled = 0;
  for (const era of ["stone", "iron", "gun", "mech", "cultivation"]) {
    const map = PVP_MAPS.find((m) => m.era === era);
    const pool = PVP_WEAPON_POOL[era];
    for (const id of pool) {
      const core = new BattleCore({
        mode: "turn", map, seed: 100, names: ["甲", "乙"],
        settings: { era, weapons: pool, unitCount: 3 },
      });
      const r = core.fire(0, { weapon: id, angle: -0.55, power: 0.7 });
      if (r.ok) fired++;
      for (let i = 0; i < 300 && !core.result; i++) core.tick(1 / 30);
      if (core.phase === "aim" || core.result) settled++;
    }
  }
  const total = Object.values(PVP_WEAPON_POOL).reduce((n, list) => n + list.length, 0);
  check("全武器均可开火", fired === total, `${fired}/${total}`);
  check("全武器均能完成结算", settled === total, `${settled}/${total}`);
}

// 12. 修仙：高跳 + 低重力 + 悬浮
{
  const map = PVP_MAPS.find((m) => m.era === "cultivation");
  const core = new BattleCore({
    mode: "turn", map, seed: 11, names: ["甲", "乙"],
    settings: { era: "cultivation", weapons: ["sword"], unitCount: 3 },
  });
  const u = core.activeUnit(0);
  core.setInput(0, 1);
  core.jump(0);
  check("修仙跳跃更高", u.vy === -620, String(u.vy));
  let maxFall = 0;
  for (let i = 0; i < 60; i++) {
    core.tick(1 / 30);
    if (!u.onGround) maxFall = Math.max(maxFall, u.vy);
  }
  check("修仙低速下落（御剑悬浮）", maxFall <= 200.001, String(maxFall));
  check("修仙悬浮动画偏移", u.hoverH > 0, String(u.hoverH));
}

// 13. 神通 / 状态：护盾、回春、瞬移、中毒、减速、标记、剑雨、天雷、诛仙、搬山
{
  const map = PVP_MAPS.find((m) => m.era === "cultivation");
  const core = new BattleCore({
    mode: "turn", map, seed: 12, names: ["甲", "乙"],
    settings: {
      era: "cultivation",
      weapons: ["sword", "shieldcharm", "heal", "teleport", "mend", "poisonmist", "soulchain", "flare", "stonewall"],
      unitCount: 3,
    },
  });
  const resetTurn = () => {
    core.phase = "aim"; core.turnTeam = 0;
    core.activeUnit(0).fired = false;
  };
  core.fire(0, { weapon: "shieldcharm", angle: 0, power: 0.5 });
  check("护盾立即生效", core.units[0].shield === 80, String(core.units[0].shield));
  resetTurn();
  core.fire(0, { weapon: "heal", angle: 0, power: 0.5 });
  check("回春持续恢复", core.units[0].regenT > 0);
  resetTurn();
  const x0 = core.activeUnit(0).x;
  core.activeUnit(0).facing = 1;
  core.fire(0, { weapon: "teleport", angle: 0, power: 0.5 });
  check("瞬移向前 200px", core.activeUnit(0).x > x0 + 100);
  resetTurn();
  core.fire(0, { weapon: "mend", angle: 0, power: 0.5 });
  check("补天术锚定时空", !!core.mend);
  const enemy = core.units.find((u) => u.team === 1);
  core._poisonBurst(enemy.x, enemy.y, 80, 20, 0);
  check("毒雾施加中毒", enemy.poisonT > 0);
  core._explodeArea(enemy.x, enemy.y, 60, 25, 0, { slow: { dur: 3, mul: 0.35, src: "soulchain" } });
  check("锁魂链施加减速", enemy.slowT > 0);
  const hp1 = enemy.hp;
  enemy.markT = 8; enemy.markMul = 2;
  core._damageUnit(enemy, 10, 0);
  check("标记后伤害翻倍", Math.abs((hp1 - enemy.hp) - 20) < 0.01, String(hp1 - enemy.hp));
  core._spawnSwordRain(enemy.x, enemy.y, 0, 22, 70, core.activeUnit(0));
  check("万剑归宗生成 15 把飞剑", core.swordRain.length === 15, String(core.swordRain.length));
  core._spawnSkyBolts(enemy.x, enemy.y, 0, 100, 160);
  check("天雷灭世生成 15 道落雷", core.skyBolts.length === 15, String(core.skyBolts.length));
  core._spawnSwordFormation(enemy.x, enemy.y, 0, 38, 80);
  check("诛仙阵生成 9 把巨剑", core.swordFormation.length === 9, String(core.swordFormation.length));
  const before = core.terrain.grid.slice();
  core._explode({
    dead: false, x: core.activeUnit(0).x + 80, y: core.activeUnit(0).y - 10,
    weapon: { id: "stonewall", blast: 24, damage: 12 }, team: 0, type: "stonewall",
    kind: "boulder", damageMul: 1, blastMul: 1, owner: core.activeUnit(0),
  });
  check("搬山术改变地形", before.some((v, i) => v !== core.terrain.grid[i]));
}

// 14. 房间设置归一化 / 非法输入拦截
{
  const ok1 = normalizeRoomSettings({ era: "stone", mapKey: "hills", weapons: ["spear", "boulder"], unitCount: 4 }, "stone");
  check("合法设置通过", ok1.ok && ok1.settings.unitCount === 4 && ok1.settings.weapons.join(",") === "spear,boulder");
  check("跨时代地图被拒绝", normalizeRoomSettings({ era: "stone", mapKey: "volcano" }, "stone").ok === false);
  check("跨时代武器被拒绝", normalizeRoomSettings({ era: "stone", weapons: ["laser"] }, "stone").ok === false);
  const clamp = normalizeRoomSettings({ era: "cultivation", unitCount: 99 }, "stone");
  check("族人数上限 5", clamp.ok && clamp.settings.unitCount === 5);
  const all = pvpWeaponPool("cultivation");
  const fullPool = normalizeRoomSettings({ era: "cultivation", weapons: all }, "stone");
  check("全部技能白名单合法", fullPool.ok && fullPool.settings.weapons.length === all.length);
}

// 15. 诛仙阵：与单机一致的落剑模拟（穿透伤害 / 损伤地形耐久 / 逐把落地）
{
  const map = PVP_MAPS.find((m) => m.era === "cultivation");
  const core = new BattleCore({
    mode: "turn", map, seed: 12, names: ["甲", "乙"],
    settings: { era: "cultivation", weapons: ["formation"], unitCount: 3 },
  });
  const enemy = core.units.find((u) => u.team === 1);
  const ground = core.terrain.surfaceBelow(700, 0) ?? 420;
  enemy.x = 700;
  enemy.y = ground;
  enemy.onGround = true;
  const gridBefore = core.terrain.grid.slice();
  const hpBefore = enemy.hp;
  const terrainHpBefore = core.terrain.hp.slice();
  core._spawnSwordFormation(enemy.x, enemy.y, 0, 38, 80);
  check("诛仙阵生成 9 把剑", core.swordFormation.length === 9, String(core.swordFormation.length));
  check(
    "诛仙阵起手不立即结算",
    core.effects.filter((e) => e.type === "formationStrike").length === 0,
  );
  core.tick(1 / 30);
  const big = core.swordFormation.find((s) => s.big);
  check(
    "巨剑先在阵图中等待",
    !!big && big.delay > 0 && big.vy === 0 && big.emergeT > 0,
    big ? `${big.y}/${big.delay}/${big.emergeT}` : "missing",
  );
  for (let i = 0; i < 60; i++) core.tick(1 / 30);
  check("诛仙阵落地后清空", core.swordFormation.length === 0, String(core.swordFormation.length));
  check("巨剑沿途贯穿伤害", hpBefore - enemy.hp > 30, `${hpBefore}->${enemy.hp}`);
  const damaged = terrainHpBefore.reduce((n, v, i) => n + (v !== core.terrain.hp[i] ? 1 : 0), 0);
  const survived = terrainHpBefore.reduce(
    (n, v, i) => n + (v !== core.terrain.hp[i] && core.terrain.grid[i] !== 0 ? 1 : 0), 0,
  );
  const changed = gridBefore.reduce((n, v, i) => n + (v !== core.terrain.grid[i] ? 1 : 0), 0);
  check(
    "诛仙阵损伤地形耐久（不一次炸空）",
    damaged > 0 && survived > 0,
    `damaged=${damaged}, survived=${survived}, broken=${changed}`,
  );
  const strikes = core.effects.filter((e) => e.type === "formationStrike");
  check("诛仙阵 9 把剑各自落地", strikes.length === 9, String(strikes.length));
  check("巨剑落点事件带 blast", strikes.some((e) => e.big && e.radius === 80), JSON.stringify(strikes.filter((e) => e.big)));
  check(
    "巨剑落点事件带地形耐久参数",
    strikes.some((e) => e.big && e.terrainHits === 2 && e.terrainR > 0),
    JSON.stringify(strikes.filter((e) => e.big)),
  );
}

// 16. 联机血条加长：满血可承受一发诛仙阵
{
  const map = PVP_MAPS.find((m) => m.era === "cultivation");
  const core = new BattleCore({
    mode: "turn", map, seed: 12, names: ["甲", "乙"],
    settings: { era: "cultivation", weapons: ["formation"], unitCount: 3 },
  });
  const u = core.units.find((x) => x.team === 1);
  check("联机单位血量上限 200", u.maxHp === 200 && u.hp === 200, String(u.maxHp));
  const ground = core.terrain.surfaceBelow(u.x, 0) ?? 420;
  u.y = ground;
  u.onGround = true;
  core._spawnSwordFormation(u.x, u.y, 0, 38, 80);
  for (let i = 0; i < 45; i++) core.tick(1 / 30);
  check("满血承受一发诛仙阵仍存活", u.alive, `${u.hp}/${u.maxHp}`);
}

// 17. 场景池扩充：每个时代至少 4 张图，key 与主题不重复
{
  for (const era of ["stone", "iron", "gun", "mech", "cultivation"]) {
    const maps = pvpMapsForEra(era);
    check(`${era} 至少 4 张场景`, maps.length >= 4, String(maps.length));
  }
  const keys = new Set(PVP_MAPS.map((m) => m.key));
  check("场景 key 唯一", keys.size === PVP_MAPS.length, `${keys.size}/${PVP_MAPS.length}`);
  const themes = new Set(PVP_MAPS.map((m) => m.theme));
  check("场景主题覆盖丰富", themes.size >= 10, String(themes.size));
}

// 18. 房间回合限时：可设为不限时
{
  const unlimited = normalizeRoomSettings({ era: "stone", turnSeconds: 0 }, "stone");
  check("房间可不限时", unlimited.ok && unlimited.settings.turnSeconds === 0, JSON.stringify(unlimited.settings));
  const invalid = normalizeRoomSettings({ era: "stone", turnSeconds: 15 }, "stone");
  check("非法限时回到 30 秒", invalid.ok && invalid.settings.turnSeconds === 30, JSON.stringify(invalid.settings));

  const map = PVP_MAPS.find((m) => m.era === "stone");
  const base = { mode: "turn", map, seed: 21, names: ["甲", "乙"] };
  const off = new BattleCore({ ...base, settings: { era: "stone", weapons: ["spear"], unitCount: 2, turnSeconds: 0 } });
  for (let i = 0; i < 950; i++) off.tick(1 / 30);
  check("不限时不会自动跳过", off.turnTeam === 0 && off.phase === "aim", `${off.turnTeam}/${off.phase}`);
  check("不限时快照标记", off.snapshot().turnLeft === -1, String(off.snapshot().turnLeft));

  const on = new BattleCore({ ...base, settings: { era: "stone", weapons: ["spear"], unitCount: 2 } });
  for (let i = 0; i < 950; i++) on.tick(1 / 30);
  check("默认 30 秒仍会自动跳过", on.turnTeam === 1, String(on.turnTeam));
}

// 19. 瞬移：落点由瞄准角度与力度决定（单机/联机共用公式）
{
  const map = PVP_MAPS.find((m) => m.era === "cultivation");
  const make = () => new BattleCore({
    mode: "turn", map, seed: 31, names: ["甲", "乙"],
    settings: { era: "cultivation", weapons: ["teleport"], unitCount: 2 },
  });
  const right = make();
  const u1 = right.activeUnit(0);
  u1.x = 300;
  u1.y = right.terrain.surfaceBelow(300, 0) ?? u1.y;
  const r = right.fire(0, { weapon: "teleport", angle: 0, power: 1 });
  check("瞬移向右开火成功", r.ok, JSON.stringify(r));
  check("瞬移进入回合冷却", right.turnCooldownLeft(u1, "teleport") >= 2, String(right.turnCooldownLeft(u1, "teleport")));
  check("瞬移距离随力度变化（向右）", Math.abs(u1.x - 680) < 2, String(u1.x));
  check("瞬移落在地表", Math.abs(u1.y - (right.terrain.surfaceBelow(u1.x, 0) ?? u1.y)) < 1, `${u1.x},${u1.y}`);

  const left = make();
  const u2 = left.activeUnit(0);
  u2.x = 700;
  u2.y = left.terrain.surfaceBelow(700, 0) ?? u2.y;
  const r2 = left.fire(0, { weapon: "teleport", angle: Math.PI, power: 1 });
  check("瞬移向左开火成功", r2.ok, JSON.stringify(r2));
  check("瞬移方向由瞄准决定（向左）", Math.abs(u2.x - 320) < 2, String(u2.x));
}

// 20. 房间可开启技能无冷却
{
  const on = normalizeRoomSettings({ era: "stone", noCooldown: true }, "stone");
  check("房间可开启无冷却", on.ok && on.settings.noCooldown === true, JSON.stringify(on.settings));
  const off = normalizeRoomSettings({ era: "stone" }, "stone");
  check("无冷却默认关闭", off.ok && off.settings.noCooldown === false, JSON.stringify(off.settings));

  const map = PVP_MAPS.find((m) => m.era === "cultivation");
  const core = new BattleCore({
    mode: "turn", map, seed: 41, names: ["甲", "乙"],
    settings: { era: "cultivation", weapons: ["teleport"], unitCount: 2, noCooldown: true },
  });
  const u = core.activeUnit(0);
  core.fire(0, { weapon: "teleport", angle: 0, power: 0.5 });
  check("无冷却时瞬移不进入冷却", core.turnCooldownLeft(u, "teleport") === 0, String(core.turnCooldownLeft(u, "teleport")));

  const rt = new BattleCore({
    mode: "realtime", map, seed: 42, names: ["甲", "乙"],
    settings: { era: "cultivation", weapons: ["spear"], unitCount: 2, noCooldown: true },
  });
  const a = rt.fire(0, { weapon: "spear", angle: 0, power: 0.6 });
  const b = rt.fire(0, { weapon: "spear", angle: 0, power: 0.6 });
  check("无冷却时可连续开火", a.ok && b.ok, `${a.error || ""}/${b.error || ""}`);

  const rt2 = new BattleCore({
    mode: "realtime", map, seed: 43, names: ["甲", "乙"],
    settings: { era: "cultivation", weapons: ["spear"], unitCount: 2 },
  });
  rt2.fire(0, { weapon: "spear", angle: 0, power: 0.6 });
  const blocked = rt2.fire(0, { weapon: "spear", angle: 0, power: 0.6 });
  check("正常房间仍受冷却限制", !blocked.ok, blocked.error || "");
}

// 21. 房间可开启无限弹药
{
  const on = normalizeRoomSettings({ era: "stone", infiniteAmmo: true }, "stone");
  check("房间可开启无限弹药", on.ok && on.settings.infiniteAmmo === true, JSON.stringify(on.settings));
  const off = normalizeRoomSettings({ era: "stone" }, "stone");
  check("无限弹药默认关闭", off.ok && off.settings.infiniteAmmo === false, JSON.stringify(off.settings));

  const map = PVP_MAPS.find((m) => m.era === "stone");
  const make = (extra = {}) => new BattleCore({
    mode: "turn", map, seed: 51, names: ["甲", "乙"],
    settings: { era: "stone", weapons: ["spear", "boulder"], unitCount: 2, ...extra },
  });

  const inf = make({ infiniteAmmo: true });
  const iu = inf.activeUnit(0);
  const iBefore = iu.ammo.boulder;
  const iShot = inf.fire(0, { weapon: "boulder", angle: 0.3, power: 0.6 });
  check("无限弹药可正常开火", iShot.ok, JSON.stringify(iShot));
  check("无限弹药开火后弹药不减", iu.ammo.boulder === iBefore, String(iu.ammo.boulder));

  const infEmpty = make({ infiniteAmmo: true });
  infEmpty.activeUnit(0).ammo.boulder = 0;
  const iEmpty = infEmpty.fire(0, { weapon: "boulder", angle: 0.3, power: 0.6 });
  check("无限弹药耗尽仍可开火", iEmpty.ok, JSON.stringify(iEmpty));

  const normal = make();
  const nu = normal.activeUnit(0);
  const nBefore = nu.ammo.boulder;
  normal.fire(0, { weapon: "boulder", angle: 0.3, power: 0.6 });
  check("正常房间开火消耗弹药", nu.ammo.boulder === nBefore - 1, String(nu.ammo.boulder));

  const normalEmpty = make();
  normalEmpty.activeUnit(0).ammo.boulder = 0;
  const blocked = normalEmpty.fire(0, { weapon: "boulder", angle: 0.3, power: 0.6 });
  check("正常房间弹药耗尽被拦截", !blocked.ok, blocked.error || "");
}

console.log(`\nPvP 核心测试：${passed} 通过，${failures.length} 失败`);
if (failures.length) {
  for (const f of failures) console.error(" ✗ " + f);
  process.exit(1);
}
console.log("✓ 全部通过");
