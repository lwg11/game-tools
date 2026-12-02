/**
 * 石器大战 · 无头战斗核心（服务端权威）
 * ------------------------------------------------------------
 * 浏览器与 Node 共用同一套规则：
 * - 地形复用 terrain.js（同种子生成同一张图，爆炸 carve 完全一致）
 * - 弹道/伤害/击退按 projectile.js、cultivation.js 的数值复刻
 * - 回合制与实时开火共用同一套单位物理，只是出手权限不同
 *
 * 设计约束：
 * 1. 不依赖 DOM / Canvas / 音频，可直接在 Node 中跑
 * 2. 所有随机（风）由固定种子驱动，保证回放与重连一致
 * 3. 客户端只收快照与事件，伤害/血量/胜负全部由这里计算
 */
import { Terrain, mulberry32 } from "../terrain.js";
import { WEAPONS, WORLD } from "../levels.js";
import {
  PVP_AMMO, PVP_MAX_MOVE, PVP_MOVE_SPEED, PVP_REALTIME_SECONDS,
  PVP_SPAWNS, PVP_SWITCH_COOLDOWN, PVP_TURN_LIMIT, PVP_TURN_SECONDS,
  PVP_UNIT_COUNT, PVP_UNIT_HP, PVP_WIND_INTERVAL, PVP_WIND_MAX,
  pvpWeaponPool,
} from "./pvp-config.js";

const W = WORLD.w;
const H = WORLD.h;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const round1 = (v) => Math.round(v * 10) / 10;
const round2 = (v) => Math.round(v * 100) / 100;

export class BattleCore {
  /**
   * @param {object} opts
   * @param {"turn"|"realtime"} opts.mode
   * @param {object} opts.map 竞技地图配置（pvp-config.js）
   * @param {number} [opts.seed] 随机种子（风向等），默认取地图种子
   * @param {string[]} opts.names 双方昵称
   */
  constructor({ mode = "turn", map, seed = map.seed, names = ["玩家1", "玩家2"] }) {
    this.mode = mode === "realtime" ? "realtime" : "turn";
    this.map = map;
    this.seed = (seed >>> 0) || 1;
    this.rng = mulberry32(this.seed);
    // 地图生成只依赖 map.seed / style / era / theme，与浏览器端完全一致
    this.terrain = new Terrain({ ...map, player: [], enemies: [] });
    this.names = [names[0] || "玩家1", names[1] || "玩家2"];
    this.units = [];
    this.projectiles = [];
    this.effects = [];
    this.stats = [{ damage: 0, kills: 0 }, { damage: 0, kills: 0 }];
    this.inputs = [{ move: 0 }, { move: 0 }];
    this.active = [0, 0];
    this.switchCd = [0, 0];
    this.turnSkips = [0, 0];
    this.phase = this.mode === "turn" ? "aim" : "live";
    this.turnTeam = 0;
    this.turnNo = 1;
    this.actionNo = 1;
    this.overtime = 0;
    this.moveBudget = PVP_MAX_MOVE;
    this.turnLeft = this.mode === "turn" ? PVP_TURN_SECONDS : PVP_REALTIME_SECONDS;
    this.time = 0;
    this.battleTime = 0;
    this.wind = this._rollWind();
    this.windTimer = PVP_WIND_INTERVAL;
    this.resolveT = 0;
    this.result = null;
    this.projectileSeq = 0;
    this.weaponPool = pvpWeaponPool(map.era);
    this._spawnUnits();
  }

  // ------------------------------------------------------------ 初始化
  _spawnUnits() {
    for (let team = 0; team < 2; team++) {
      const xs = PVP_SPAWNS[team] || PVP_SPAWNS[0];
      for (let i = 0; i < PVP_UNIT_COUNT; i++) {
        const x = xs[i] ?? xs[xs.length - 1];
        const ammo = {};
        for (const id of this.weaponPool) ammo[id] = PVP_AMMO[id] || 3;
        this.units.push({
          i: this.units.length,
          team,
          index: i,
          name: `${this.names[team]}·${i + 1}`,
          x,
          y: this._spawnY(x),
          vx: 0,
          vy: 0,
          onGround: true,
          facing: team ? -1 : 1,
          hp: PVP_UNIT_HP,
          maxHp: PVP_UNIT_HP,
          alive: true,
          ammo,
          cooldown: {},
          fired: false,
          walkPhase: 0,
        });
      }
    }
  }

  _spawnY(x) {
    let y = this.terrain.surfaceBelow(x, 300);
    if (y === null) y = this.terrain.surfaceTop(x);
    if (y === null) y = H - 60;
    return y;
  }

  _rollWind() {
    return Math.round((this.rng() * 2 - 1) * PVP_WIND_MAX * 10) / 10;
  }

  // ------------------------------------------------------------ 查询
  activeUnit(team = this.turnTeam) {
    const start = this.active[team] || 0;
    for (let k = 0; k < PVP_UNIT_COUNT; k++) {
      const idx = (start + k) % PVP_UNIT_COUNT;
      const u = this.units[team * PVP_UNIT_COUNT + idx];
      if (u && u.alive) {
        this.active[team] = idx;
        return u;
      }
    }
    return null;
  }

  unitAt(team, index) {
    return this.units[team * PVP_UNIT_COUNT + index] || null;
  }

  aliveCount(team) {
    return this.units.filter((u) => u.team === team && u.alive).length;
  }

  hpRatio(team) {
    const list = this.units.filter((u) => u.team === team);
    const total = list.reduce((sum, u) => sum + u.maxHp, 0);
    if (!total) return 0;
    return list.reduce((sum, u) => sum + Math.max(0, u.hp), 0) / total;
  }

  _canControl(team) {
    if (this.result) return false;
    if (this.mode === "turn") return this.phase === "aim" && team === this.turnTeam;
    return this.phase === "live";
  }

  // ------------------------------------------------------------ 输入
  /** 设置移动方向（-1 / 0 / 1），回合制只接受当前行动方 */
  setInput(team, move) {
    if (!this._canControl(team)) return false;
    const dir = Math.sign(Number(move) || 0);
    this.inputs[team] = { move: clamp(dir, -1, 1) };
    return true;
  }

  /** 跳跃（回合制消耗移动预算） */
  jump(team) {
    if (!this._canControl(team)) return false;
    const u = this.activeUnit(team);
    if (!u || !u.alive || !u.onGround) return false;
    if (this.mode === "turn" && this.moveBudget <= 0) return false;
    u.vy = -470;
    u.onGround = false;
    const dir = this.inputs[team].move;
    if (dir) {
      u.vx = dir * 220;
      u.facing = dir;
    }
    this.effects.push({ type: "jump", team, index: u.index, x: round1(u.x), y: round1(u.y) });
    return true;
  }

  /**
   * 开火。
   * @returns {{ok:boolean, error?:string}}
   */
  fire(team, opts = {}) {
    if (!this._canControl(team)) return { ok: false, error: "还没轮到你出手" };
    const u = this.activeUnit(team);
    if (!u || !u.alive) return { ok: false, error: "没有可行动的族人" };
    const id = String(opts.weapon || "");
    const weapon = WEAPONS[id];
    if (!weapon || !this.weaponPool.includes(id)) return { ok: false, error: "该武器不在竞技池" };
    if ((u.ammo[id] || 0) <= 0) return { ok: false, error: "弹药已耗尽" };
    if (this.mode === "turn" && u.fired) return { ok: false, error: "本回合已经出手" };
    if (this.mode === "realtime" && (u.cooldown[id] || 0) > 0) return { ok: false, error: "武器冷却中" };
    let angle = Number(opts.angle);
    let power = Number(opts.power);
    if (!Number.isFinite(angle) || !Number.isFinite(power)) return { ok: false, error: "瞄准参数无效" };
    angle = clamp(angle, -Math.PI, Math.PI);
    power = clamp(power, 0.05, 1);
    const speed = weapon.speed * (0.5 + 0.5 * power);
    const ox = u.x + Math.cos(angle) * 26;
    const oy = u.y - 44 + Math.sin(angle) * 26;
    const kind = weapon.kind || "boulder";
    this.projectiles.push({
      id: ++this.projectileSeq,
      type: id,
      weapon,
      kind,
      team,
      owner: u,
      x: ox,
      y: oy,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed,
      age: 0,
      fuse: kind === "grenade" ? weapon.fuse : null,
      hitSet: new Set(),
      dead: false,
      damageMul: 1,
    });
    u.ammo[id] -= 1;
    u.facing = Math.cos(angle) >= 0 ? 1 : -1;
    this.turnSkips[team] = 0;
    this.inputs[team].move = 0;
    if (this.mode === "turn") {
      u.fired = true;
      this.phase = "flying";
      this.resolveT = 0;
    } else {
      u.cooldown[id] = weapon.cooldown || 0.5;
    }
    this.effects.push({
      type: "shot", team, index: u.index, weapon: id,
      x: round1(ox), y: round1(oy), angle: round2(angle), power: round2(power),
    });
    return { ok: true };
  }

  /** 切换出战族人（回合制自由切换；实时模式 3 秒冷却） */
  switchUnit(team) {
    if (this.result) return { ok: false, error: "对局已结束" };
    if (this.mode === "turn" && (this.phase !== "aim" || team !== this.turnTeam)) {
      return { ok: false, error: "还没轮到你" };
    }
    if (this.mode === "realtime" && this.phase !== "live") return { ok: false, error: "对局未进行" };
    if (this.mode === "realtime" && this.switchCd[team] > 0) {
      return { ok: false, error: "切换冷却中" };
    }
    const cur = this.activeUnit(team);
    for (let k = 1; k <= PVP_UNIT_COUNT; k++) {
      const idx = ((this.active[team] + k) % PVP_UNIT_COUNT);
      const u = this.unitAt(team, idx);
      if (u && u.alive) {
        this.active[team] = idx;
        if (this.mode === "realtime") this.switchCd[team] = PVP_SWITCH_COOLDOWN;
        this.effects.push({ type: "switch", team, index: idx, x: round1(u.x), y: round1(u.y) });
        return { ok: true, index: idx, from: cur ? cur.index : -1 };
      }
    }
    return { ok: false, error: "没有其他存活族人" };
  }

  // ------------------------------------------------------------ 主循环
  /** 推进模拟。dt 建议固定 1/30 秒，保证服务端结果稳定 */
  tick(dt) {
    if (this.result) return;
    const step = clamp(Number(dt) || 0, 0, 0.05);
    if (step <= 0) return;
    this.time += step;

    if (this.mode === "turn") {
      if (this.phase === "aim") {
        this.turnLeft -= step;
        if (this.turnLeft <= 0) {
          this.turnLeft = 0;
          this._autoSkip(this.turnTeam);
          return;
        }
        this._updateMovement(step);
      }
    } else if (this.phase === "live") {
      this.battleTime += step;
      this.turnLeft = Math.max(0, PVP_REALTIME_SECONDS - this.battleTime);
      this.windTimer -= step;
      if (this.windTimer <= 0) {
        this.windTimer = PVP_WIND_INTERVAL;
        this.wind = this._rollWind();
        this.effects.push({ type: "wind", wind: this.wind });
      }
      for (let t = 0; t < 2; t++) {
        this.switchCd[t] = Math.max(0, this.switchCd[t] - step);
        const u = this.activeUnit(t);
        if (u) {
          for (const key of Object.keys(u.cooldown)) {
            u.cooldown[key] = Math.max(0, u.cooldown[key] - step);
          }
        }
      }
      this._updateMovement(step);
    }

    this._updateUnits(step);
    this._updateProjectiles(step);

    if (this.result) return;

    // 回合制：开火后等弹道全部结算，再留一点余韵切回合
    if (this.mode === "turn" && this.phase === "flying") {
      if (!this.projectiles.length) {
        this.resolveT += step;
        if (this.resolveT >= 0.65) {
          this._endTurn();
          return;
        }
      }
    }

    if (this._checkTeamWipe()) return;
    if (this.mode === "realtime" && this.battleTime >= PVP_REALTIME_SECONDS) {
      this._finishByScore("时间到");
    }
  }

  /** 处理双方移动输入（回合制只有行动方生效） */
  _updateMovement(dt) {
    for (let team = 0; team < 2; team++) {
      if (!this._canControl(team)) continue;
      const u = this.activeUnit(team);
      if (!u || !u.alive) continue;
      const dir = this.inputs[team].move;
      if (!dir) {
        u.moveSpeed = 0;
        continue;
      }
      const step = dir * PVP_MOVE_SPEED * dt;
      if (u.onGround) {
        if (this.mode === "turn") {
          if (this.moveBudget <= 0) continue;
          const before = u.x;
          if (this._tryMove(u, step)) {
            this.moveBudget = Math.max(0, this.moveBudget - Math.abs(step));
            u.facing = dir;
            u.moveSpeed = dir * PVP_MOVE_SPEED;
          } else if (Math.abs(u.x - before) < 0.05) {
            u.moveSpeed = 0;
          }
        } else if (this._tryMove(u, step)) {
          u.facing = dir;
          u.moveSpeed = dir * PVP_MOVE_SPEED;
        }
      } else {
        // 空中微调（与单机一致：位移更小，回合制仍消耗移动预算）
        const dx = step * 0.62;
        const nx = clamp(u.x + dx, 14, W - 14);
        if (!this.terrain.solidAt(nx, u.y - 12) && !this.terrain.solidAt(nx, u.y - 34)) {
          u.x = nx;
          if (this.mode === "turn") {
            this.moveBudget = Math.max(0, this.moveBudget - Math.abs(step) * 0.62);
          }
        }
      }
    }
  }

  /** 单位物理：与 unit.js 的落地/台阶/空中移动保持一致 */
  _updateUnits(dt) {
    for (const u of this.units) {
      if (!u.alive) continue;
      if (u.onGround) {
        const gy = this.terrain.surfaceBelow(u.x, u.y - 8);
        if (gy === null || gy > u.y + 6) u.onGround = false;
      }
      if (!u.onGround) {
        u.vy += 1500 * dt;
        const ny = u.y + u.vy * dt;
        if (u.vy > 0) {
          const gy = this.terrain.surfaceBelow(u.x, u.y + 1);
          if (gy !== null && ny >= gy) {
            u.y = gy;
            u.vy = 0;
            u.vx = 0;
            u.onGround = true;
          } else {
            u.y = ny;
          }
        } else if (this.terrain.solidAt(u.x, ny - 52)) {
          u.vy = 0;
        } else {
          u.y = ny;
        }
        if (u.y > H + 50) {
          u.alive = false;
          u.hp = 0;
          this.effects.push({ type: "death", team: u.team, index: u.index, x: round1(u.x), y: round1(u.y), fall: true });
        }
      }
    }
  }

  /** 与 Unit.tryMove 相同：可跨一格台阶，高墙阻挡 */
  _tryMove(u, dx) {
    const nx = clamp(u.x + dx, 14, W - 14);
    if (this.terrain.solidAt(nx, u.y - 12) || this.terrain.solidAt(nx, u.y - 34)) return false;
    const gy = this.terrain.surfaceBelow(nx, u.y - 26);
    u.x = nx;
    if (gy !== null && gy <= u.y + 18) {
      u.y = gy;
      u.onGround = true;
    } else if (gy === null || gy > u.y + 24) {
      u.onGround = false;
    }
    u.walkPhase += dx * 0.16;
    return true;
  }

  // ------------------------------------------------------------ 弹道
  _updateProjectiles(dt) {
    for (const p of this.projectiles) {
      if (p.dead) continue;
      p.age += dt;
      if (p.kind === "boomerang") {
        this._updateBoomerang(p, dt);
        continue;
      }
      if (p.fuse !== null) {
        p.fuse -= dt;
        if (p.fuse <= 0) {
          this._explode(p);
          continue;
        }
      }
      const speed = Math.hypot(p.vx, p.vy);
      const steps = clamp(Math.ceil((speed * dt) / 6), 1, 10);
      const h = dt / steps;
      for (let i = 0; i < steps && !p.dead; i++) {
        p.vx += this.wind * 27 * h;
        p.vy += (p.weapon.gravity || 0) * h;
        const nx = p.x + p.vx * h;
        const ny = p.y + p.vy * h;
        if (nx < -100 || nx > W + 100 || ny > H + 100) {
          p.dead = true;
          break;
        }
        // 命中敌方单位
        let pierced = false;
        for (const u of this.units) {
          if (!u.alive || u.team === p.team) continue;
          if (!this._hitsUnit(u, nx, ny, 0)) continue;
          if (p.weapon.pierce) {
            if (!p.hitSet.has(u)) {
              p.hitSet.add(u);
              this._damageUnit(u, p.weapon.damage * 0.85 * p.damageMul, p.team);
              this.effects.push({ type: "hit", x: round1(nx), y: round1(ny), weapon: p.type });
            }
            pierced = true;
            continue;
          }
          p.x = nx;
          p.y = ny;
          this._explode(p);
          break;
        }
        if (p.dead) break;
        if (!pierced && this.terrain.circleHit(nx, ny, 3)) {
          if (p.kind === "grenade") {
            // 榴弹类：按命中轴反弹
            const hitX = this.terrain.circleHit(nx, p.y, 3);
            const hitY = this.terrain.circleHit(p.x, ny, 3);
            const bounce = p.weapon.bounce || 0.4;
            if (hitY) {
              p.vy = -Math.abs(p.vy) * bounce;
              p.y -= 3;
            }
            if (hitX) p.vx = -p.vx * bounce;
            if (!hitX && !hitY) {
              p.vx *= -0.45;
              p.vy = -Math.abs(p.vy) * 0.4;
              p.y -= 4;
            }
            if (Math.abs(p.vy) < 55) p.vy = 0;
            if (Math.abs(p.vx) < 28) p.vx = 0;
            p.x = clamp(nx, 0, W);
            continue;
          }
          p.x = nx;
          p.y = ny;
          this._explode(p);
          break;
        }
        p.x = nx;
        p.y = ny;
      }
    }
    this.projectiles = this.projectiles.filter((p) => !p.dead);
  }

  /** 回旋镖：飞出 0.85 秒后折返，同一目标只结算一次 */
  _updateBoomerang(p, dt) {
    if (!p.returned && p.age > 0.85) {
      p.returned = true;
      p.vx *= -0.92;
      p.vy *= -0.35;
    }
    p.vx += this.wind * 10 * dt;
    p.x += p.vx * dt;
    p.y += p.vy * dt;
    if (p.x < -80 || p.x > W + 80 || p.y < -80 || p.y > H + 80) {
      p.dead = true;
      return;
    }
    if (this.terrain.circleHit(p.x, p.y, 5)) {
      p.vx *= -0.8;
      p.vy = Math.abs(p.vy) * 0.4;
      p.x += p.vx * dt * 2;
    }
    for (const u of this.units) {
      if (!u.alive || u.team === p.team || p.hitSet.has(u)) continue;
      if (this._hitsUnit(u, p.x, p.y, 4)) {
        p.hitSet.add(u);
        this._damageUnit(u, p.weapon.damage * p.damageMul, p.team);
        this.effects.push({ type: "hit", x: round1(p.x), y: round1(p.y), weapon: p.type });
      }
    }
    if (p.age > 2.6) p.dead = true;
  }

  /** 单位命中胶囊：头 + 躯干两个圆（与 projectile.hitsUnit 一致） */
  _hitsUnit(u, px, py, pad = 0) {
    const circles = [
      [u.x, u.y - 49, 14 + pad],
      [u.x, u.y - 28, 19 + pad],
    ];
    for (const [cx, cy, r] of circles) {
      const dx = px - cx;
      const dy = py - cy;
      if (dx * dx + dy * dy < r * r) return true;
    }
    return false;
  }

  /** 爆炸：挖地形 + 范围伤害 + 击退（数值对齐单机 _damageUnitsInRadius） */
  _explode(p) {
    if (p.dead) return;
    p.dead = true;
    const weapon = p.weapon;
    const radius = weapon.blast || 0;
    const damage = weapon.damage * p.damageMul;
    const power = Math.max(radius * 0.8, damage * 0.8);
    if (radius > 0) this.terrain.carve(p.x, p.y, radius * 0.8, power);
    this.effects.push({
      type: "explosion", x: round1(p.x), y: round1(p.y),
      radius: Math.round(radius), power: Math.round(power), weapon: p.type,
    });
    for (const u of this.units) {
      if (!u.alive) continue;
      const topY = u.y - 63;
      const cy = clamp(p.y, topY, u.y - 6);
      const dx = u.x - p.x;
      const dy = cy - p.y;
      const d = Math.hypot(dx, dy);
      const reach = radius + 16;
      if (d >= reach) continue;
      const f = 1 - d / reach;
      const dmg = Math.max(4, Math.round(damage * (0.35 + 0.65 * f)));
      this._damageUnit(u, dmg, p.team);
      if (u.alive) {
        u.vy = -Math.min(360, 70 + f * damage * 2.4);
        u.onGround = false;
        u.vx += Math.sign(dx || 1) * f * 60;
      }
    }
  }

  _damageUnit(u, amount, attackerTeam) {
    if (!u.alive) return;
    const before = u.hp;
    u.hp = Math.max(0, u.hp - amount);
    if (attackerTeam !== u.team) {
      this.stats[attackerTeam].damage += Math.max(0, before - u.hp);
    }
    if (u.hp <= 0) {
      u.alive = false;
      if (attackerTeam !== u.team) this.stats[attackerTeam].kills += 1;
      this.effects.push({ type: "death", team: u.team, index: u.index, x: round1(u.x), y: round1(u.y) });
      if (this.mode === "realtime") {
        // 实时模式：当前单位倒下自动切到下一名存活族人（不触发切换冷却）
        const next = this.activeUnit(u.team);
        if (next && next !== u) {
          this.effects.push({ type: "switch", team: u.team, index: next.index, x: round1(next.x), y: round1(next.y), auto: true });
        }
      }
    }
  }

  // ------------------------------------------------------------ 回合与胜负
  _autoSkip(team) {
    if (this.result) return;
    this.turnSkips[team] += 1;
    this.effects.push({ type: "skip", team, count: this.turnSkips[team] });
    if (this.turnSkips[team] >= 2) {
      this._finish(1 - team, "连续两次超时", "timeout");
      return;
    }
    this._endTurn();
  }

  _endTurn() {
    if (this.result) return;
    if (this._checkTeamWipe()) return;
    const finishedTeam = this.turnTeam;
    this.inputs[0].move = 0;
    this.inputs[1].move = 0;
    this.turnTeam = 1 - finishedTeam;
    this.activeUnit(this.turnTeam);
    this.moveBudget = PVP_MAX_MOVE;
    this.turnLeft = PVP_TURN_SECONDS;
    this.wind = this._rollWind();
    for (const u of this.units) {
      if (u.team === this.turnTeam) u.fired = false;
    }
    this.actionNo += 1;
    if (this.turnTeam === 0) this.turnNo += 1;
    this.phase = "aim";
    this.resolveT = 0;
    this.effects.push({
      type: "turn", team: this.turnTeam, turnNo: this.turnNo,
      actionNo: this.actionNo, wind: this.wind, turnLeft: PVP_TURN_SECONDS,
      moveBudget: PVP_MAX_MOVE,
    });
    this._checkActionLimit();
  }

  _checkActionLimit() {
    if (this.mode !== "turn" || this.result) return;
    const limit = PVP_TURN_LIMIT + this.overtime;
    if (this.actionNo <= limit) return;
    const ra = this.hpRatio(0);
    const rb = this.hpRatio(1);
    if (Math.abs(ra - rb) > 1e-6) {
      this._finishByScore("回合耗尽");
      return;
    }
    if (this.overtime === 0) {
      this.overtime = 3;
      this.effects.push({ type: "overtime", extra: 3 });
      return;
    }
    this._finish(-1, "平局", "draw");
  }

  _checkTeamWipe() {
    if (this.result) return true;
    const a = this.aliveCount(0);
    const b = this.aliveCount(1);
    if (a === 0 && b === 0) {
      this._finish(-1, "双方同归于尽", "draw");
      return true;
    }
    if (b === 0) {
      this._finish(0, "对手全灭", "wipe");
      return true;
    }
    if (a === 0) {
      this._finish(1, "我方全灭", "wipe");
      return true;
    }
    return false;
  }

  /** 按血量百分比判定，血量相同依次比总伤害、判平 */
  _finishByScore(reason) {
    const ra = this.hpRatio(0);
    const rb = this.hpRatio(1);
    if (Math.abs(ra - rb) > 1e-6) {
      this._finish(ra > rb ? 0 : 1, `${reason}·血量判定`, "score");
      return;
    }
    const da = this.stats[0].damage;
    const db = this.stats[1].damage;
    if (Math.abs(da - db) > 1e-6) {
      this._finish(da > db ? 0 : 1, `${reason}·伤害判定`, "score");
      return;
    }
    this._finish(-1, "平局", "draw");
  }

  _finish(winner, reason, reasonKey = "finish") {
    if (this.result) return;
    this.result = {
      winner,
      reason,
      reasonKey,
      turnNo: this.turnNo,
      actionNo: this.actionNo,
      duration: Math.round(this.battleTime || this.time),
      hpRatio: [round2(this.hpRatio(0)), round2(this.hpRatio(1))],
      stats: [
        { damage: Math.round(this.stats[0].damage), kills: this.stats[0].kills },
        { damage: Math.round(this.stats[1].damage), kills: this.stats[1].kills },
      ],
    };
    this.phase = "over";
    this.inputs[0].move = 0;
    this.inputs[1].move = 0;
    this.effects.push({ type: "end", result: this.result });
  }

  // ------------------------------------------------------------ 对局结束（服务端主动终止）
  /** 掉线判负 / 主动投降 / 服务端异常作废 */
  forfeit(team, reason = "对手掉线", reasonKey = "forfeit") {
    if (this.result) return;
    this._finish(1 - team, reason, reasonKey);
  }

  abort(reason = "对局异常") {
    if (this.result) return;
    this._finish(-1, reason, "abort");
    this.result.void = true;
  }

  // ------------------------------------------------------------ 快照 / 事件
  /** 20Hz 状态快照：只同步渲染需要的最小字段 */
  snapshot() {
    return {
      mode: this.mode,
      phase: this.phase,
      turnTeam: this.turnTeam,
      turnNo: this.turnNo,
      actionNo: this.actionNo,
      turnLeft: round1(this.mode === "turn" ? this.turnLeft : (PVP_REALTIME_SECONDS - this.battleTime)),
      moveBudget: Math.round(this.moveBudget),
      wind: this.wind,
      overtime: this.overtime,
      active: [this.active[0], this.active[1]],
      switchCd: [round1(this.switchCd[0]), round1(this.switchCd[1])],
      time: round2(this.time),
      units: this.units.map((u) => ({
        i: u.i, t: u.team, x: round1(u.x), y: round1(u.y),
        hp: Math.round(u.hp), maxHp: u.maxHp, alive: u.alive,
        facing: u.facing, ammo: u.ammo, cooldown: u.cooldown,
      })),
      projectiles: this.projectiles.map((p) => ({
        i: p.id, t: p.team, type: p.type,
        x: round1(p.x), y: round1(p.y), vx: Math.round(p.vx), vy: Math.round(p.vy),
      })),
      result: this.result,
    };
  }

  /** 地形全量快照（重连用）：base64 后的 80×45 网格 + 耐久 */
  terrainState() {
    return {
      grid: Buffer.from(this.terrain.grid).toString("base64"),
      hp: Buffer.from(this.terrain.hp).toString("base64"),
    };
  }

  takeEffects() {
    const list = this.effects;
    this.effects = [];
    return list;
  }
}
