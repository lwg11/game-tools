/**
 * 石器大战 · 无头战斗核心（服务端权威）
 * ------------------------------------------------------------
 * 浏览器与 Node 共用同一套规则：
 * - 地形复用 terrain.js（同种子生成同一张图，爆炸 carve 完全一致）
 * - 弹道/伤害/击退/状态按 projectile.js、cultivation.js 的数值复刻
 * - 回合制与实时开火共用同一套单位物理，只是出手权限不同
 *
 * 设计约束：
 * 1. 不依赖 DOM / Canvas / 音频，可直接在 Node 中跑
 * 2. 所有随机（风 / 剑雨落点）由固定种子驱动，保证回放与重连一致
 * 3. 客户端只收快照与事件，伤害/血量/胜负全部由这里计算
 */
import { Terrain, mulberry32 } from "../terrain.js";
import { WEAPONS, WORLD } from "../levels.js";
import { teleportLanding } from "../common.js";
import {
  PVP_MAX_MOVE, PVP_MOVE_SPEED, PVP_REALTIME_SECONDS,
  PVP_SPAWNS, PVP_SWITCH_COOLDOWN, PVP_TURN_LIMIT, PVP_TURN_SECONDS,
  PVP_UNIT_COUNT, PVP_UNIT_MAX, PVP_UNIT_MIN, PVP_UNIT_HP,
  PVP_WIND_INTERVAL, PVP_WIND_MAX,
  pvpAmmoFor, pvpWeaponPool,
} from "./pvp-config.js";

const W = WORLD.w;
const H = WORLD.h;
const TAU = Math.PI * 2;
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
   * @param {object} [opts.settings] 房间设置 {era, weapons, unitCount, mapKey}
   */
  constructor({ mode = "turn", map, seed = map.seed, names = ["玩家1", "玩家2"], settings = {} }) {
    this.mode = mode === "realtime" ? "realtime" : "turn";
    this.map = map;
    this.settings = {
      era: settings.era || map.era,
      weapons: Array.isArray(settings.weapons) && settings.weapons.length
        ? settings.weapons.filter((id) => WEAPONS[id])
        : pvpWeaponPool(settings.era || map.era),
      unitCount: settings.unitCount,
      mapKey: settings.mapKey || map.key,
      turnSeconds: settings.turnSeconds === 0 ? 0 : PVP_TURN_SECONDS,
      noCooldown: Boolean(settings.noCooldown),
      infiniteAmmo: Boolean(settings.infiniteAmmo),
    };
    this.era = this.settings.era;
    this.weaponPool = [...this.settings.weapons];
    this.unitCount = clamp(
      Math.round(Number(this.settings.unitCount) || PVP_UNIT_COUNT),
      PVP_UNIT_MIN, PVP_UNIT_MAX,
    );
    this.seed = (seed >>> 0) || 1;
    this.rng = mulberry32(this.seed);
    // 地图生成只依赖 map.seed / style / era / theme，与浏览器端完全一致
    this.terrain = new Terrain({ ...map, player: [], enemies: [] });
    this.names = [names[0] || "玩家1", names[1] || "玩家2"];
    this.units = [];
    this.projectiles = [];
    this.effects = [];
    this.swordRain = [];
    this.skyBolts = [];
    this.swordFormation = [];
    this.fires = [];
    this.mend = null;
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
    this.turnSeconds = this.settings.turnSeconds;
    this.noCooldown = this.settings.noCooldown;
    this.infiniteAmmo = this.settings.infiniteAmmo;
    this.turnLeft = this.mode === "turn" ? this.turnSeconds : PVP_REALTIME_SECONDS;
    this.time = 0;
    this.battleTime = 0;
    this.wind = this._rollWind();
    this.windTimer = PVP_WIND_INTERVAL;
    this.resolveT = 0;
    this.result = null;
    this.projectileSeq = 0;
    this._spawnUnits();
  }

  // ------------------------------------------------------------ 初始化
  _spawnUnits() {
    const ammo = pvpAmmoFor(this.weaponPool);
    for (let team = 0; team < 2; team++) {
      const xs = PVP_SPAWNS[team] || PVP_SPAWNS[0];
      for (let i = 0; i < this.unitCount; i++) {
        const x = xs[i] ?? xs[xs.length - 1] + (i - xs.length + 1) * 46 * (team ? -1 : 1);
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
          ammo: { ...ammo },
          cooldown: {},
          turnLock: {},
          fired: false,
          walkPhase: 0,
          moveSpeed: 0,
          // 状态效果（与单机 Unit 同名）
          shield: 0,
          shieldT: 0,
          slowT: 0,
          slowMul: 0.5,
          slowSrc: null,
          poisonT: 0,
          poisonDps: 0,
          poisonTeam: -1,
          poisonTick: 0,
          regenT: 0,
          regenRate: 0,
          markT: 0,
          markMul: 1,
          hoverH: 8,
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
    for (let k = 0; k < this.unitCount; k++) {
      const idx = (start + k) % this.unitCount;
      const u = this.units[team * this.unitCount + idx];
      if (u && u.alive) {
        this.active[team] = idx;
        return u;
      }
    }
    return null;
  }

  unitAt(team, index) {
    return this.units[team * this.unitCount + index] || null;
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

  /** 跳跃（回合制消耗移动预算；修仙时代高跳 + 低重力） */
  jump(team) {
    if (!this._canControl(team)) return false;
    const u = this.activeUnit(team);
    if (!u || !u.alive || !u.onGround) return false;
    if (u.slowT > 0) return false;
    if (this.mode === "turn" && this.moveBudget <= 0) return false;
    const isCult = this.era === "cultivation";
    u.vy = isCult ? -620 : -470;
    u.onGround = false;
    const dir = this.inputs[team].move;
    if (dir) {
      u.vx = dir * (isCult ? 320 : 220);
      u.facing = dir;
    }
    this.effects.push({ type: "jump", team, index: u.index, x: round1(u.x), y: round1(u.y) });
    return true;
  }

  /** 神通回合冷却剩余（UI 与校验共用；无冷却房间恒为 0） */
  turnCooldownLeft(u, id) {
    if (this.noCooldown) return 0;
    return Math.max(0, (u.turnLock?.[id] || 0) - this.turnNo);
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
    if (!weapon || !this.weaponPool.includes(id)) return { ok: false, error: "该武器不在本局武器栏" };
    if (!this.infiniteAmmo && (u.ammo[id] || 0) <= 0) return { ok: false, error: "弹药已耗尽" };
    if (this.mode === "turn" && u.fired) return { ok: false, error: "本回合已经出手" };
    if (this.mode === "realtime" && !this.noCooldown && (u.cooldown[id] || 0) > 0) return { ok: false, error: "武器冷却中" };
    if (this.mode === "turn" && !this.noCooldown && weapon.turnCooldown && this.turnCooldownLeft(u, id) > 0) {
      return { ok: false, error: `${weapon.name}还需 ${this.turnCooldownLeft(u, id)} 回合冷却` };
    }
    let angle = Number(opts.angle);
    let power = Number(opts.power);
    if (!Number.isFinite(angle) || !Number.isFinite(power)) return { ok: false, error: "瞄准参数无效" };
    angle = clamp(angle, -Math.PI, Math.PI);
    power = clamp(power, 0.05, 1);

    if (!this.infiniteAmmo) u.ammo[id] -= 1;
    u.facing = Math.cos(angle) >= 0 ? 1 : -1;
    this.turnSkips[team] = 0;
    this.inputs[team].move = 0;
    if (this.mode === "turn" && !this.noCooldown && weapon.turnCooldown) {
      u.turnLock[id] = this.turnNo + weapon.turnCooldown + 1;
    }

    // buff / 位移类技能：直接生效，不发射投射物（与单机 firePlayer 一致）
    if (weapon.kind === "buff") {
      this._applyBuff(weapon, u, angle, power);
      this.effects.push({
        type: "shot", team, index: u.index, weapon: id,
        x: round1(u.x), y: round1(u.y - 44), angle: round2(angle), power: round2(power), buff: true,
      });
      if (this.mode === "turn") {
        u.fired = true;
        this.phase = "flying";
        this.resolveT = 0;
      } else if (!this.noCooldown) {
        u.cooldown[id] = weapon.cooldown || 1;
      }
      return { ok: true };
    }

    const speed = weapon.speed * (0.5 + 0.5 * power);
    const ox = u.x + Math.cos(angle) * 26;
    const oy = u.y - 44 + Math.sin(angle) * 26;
    const kind = weapon.kind || "boulder";
    const fuse = kind === "grenade" || kind === "skybolt" || kind === "zhuxian" || id === "cluster"
      ? weapon.fuse
      : null;
    // 连发类武器：铁弩双发、火枪三连发
    const shots = [];
    if (weapon.volley > 1) {
      for (let i = 0; i < weapon.volley; i++) {
        shots.push({
          angle: angle + (i - (weapon.volley - 1) / 2) * (weapon.spread || 0.02),
          mul: weapon.volleyMul || 0.7,
        });
      }
    } else {
      shots.push({ angle, mul: 1 });
    }
    for (const shot of shots) {
      const sx = u.x + Math.cos(shot.angle) * 26;
      const sy = u.y - 44 + Math.sin(shot.angle) * 26;
      this.projectiles.push({
        id: ++this.projectileSeq,
        type: id,
        weapon,
        kind,
        team,
        owner: u,
        x: sx,
        y: sy,
        ox: sx,
        oy: sy,
        vx: Math.cos(shot.angle) * speed,
        vy: Math.sin(shot.angle) * speed,
        age: 0,
        rotation: shot.angle,
        fuse,
        trail: [{ x: sx, y: sy }],
        hitSet: new Set(),
        returned: false,
        bounces: 0,
        shard: false,
        maxLen: weapon.chainLen || 460,
        dead: false,
        damageMul: shot.mul,
        blastMul: 1,
        // 降龙十八掌：先在掌心蓄力 0.72 秒，再让金龙从手掌飞出
        chargeT: kind === "dragon" ? 0.72 : 0,
        chargeMax: kind === "dragon" ? 0.72 : 0,
        chargeAngle: shot.angle,
      });
    }
    if (this.mode === "turn") {
      u.fired = true;
      this.phase = "flying";
      this.resolveT = 0;
    } else if (!this.noCooldown) {
      u.cooldown[id] = weapon.cooldown || 0.5;
    }
    this.effects.push({
      type: "shot", team, index: u.index, weapon: id,
      x: round1(ox), y: round1(oy), angle: round2(angle), power: round2(power),
    });
    return { ok: true };
  }

  /** 切换出战族人（回合制自由切换；实时模式 3 秒冷却）。targetIndex 可指定族人 */
  switchUnit(team, targetIndex) {
    if (this.result) return { ok: false, error: "对局已结束" };
    if (this.mode === "turn" && (this.phase !== "aim" || team !== this.turnTeam)) {
      return { ok: false, error: "还没轮到你" };
    }
    if (this.mode === "realtime" && this.phase !== "live") return { ok: false, error: "对局未进行" };
    if (this.mode === "realtime" && this.switchCd[team] > 0) {
      return { ok: false, error: "切换冷却中" };
    }
    const cur = this.activeUnit(team);
    const want = Number(targetIndex);
    if (Number.isInteger(want) && want >= 0 && want < this.unitCount) {
      if (want === this.active[team]) return { ok: true, index: want, from: cur ? cur.index : -1 };
      const target = this.unitAt(team, want);
      if (target && target.alive) {
        this.active[team] = want;
        if (this.mode === "realtime") this.switchCd[team] = PVP_SWITCH_COOLDOWN;
        this.effects.push({ type: "switch", team, index: want, x: round1(target.x), y: round1(target.y) });
        return { ok: true, index: want, from: cur ? cur.index : -1 };
      }
      return { ok: false, error: "该族人无法出战" };
    }
    for (let k = 1; k <= this.unitCount; k++) {
      const idx = ((this.active[team] + k) % this.unitCount);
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
        if (this.turnSeconds > 0) {
          this.turnLeft -= step;
          if (this.turnLeft <= 0) {
            this.turnLeft = 0;
            this._autoSkip(this.turnTeam);
            return;
          }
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
      }
      // 冷却对所有存活族人同时计时，切换后不会“冻结冷却”
      for (const u of this.units) {
        if (!u.alive) continue;
        for (const key of Object.keys(u.cooldown)) {
          u.cooldown[key] = Math.max(0, u.cooldown[key] - step);
        }
      }
      this._updateMovement(step);
    }

    this._updateUnits(step);
    this._updateProjectiles(step);
    this._updateSpecials(step);
    this._updateFires(step);
    this._updateStatuses(step);

    if (this.result) return;

    // 回合制：开火后等弹道全部结算，再留一点余韵切回合
    if (this.mode === "turn" && this.phase === "flying") {
      if (!this.projectiles.length && !this.swordRain.length && !this.skyBolts.length && !this.swordFormation.length) {
        this.resolveT += step;
        // 有队伍全灭时不要切回合，交给下面的结算缓冲处理
        const anyWiped = this.aliveCount(0) === 0 || this.aliveCount(1) === 0;
        if (this.resolveT >= 0.65 && !anyWiped) {
          this._endTurn();
          return;
        }
      }
    }

    // 胜负判定：必须等最后一击的弹道/剑雨/天雷全部结算，并留出死亡动画时间，
    // 避免「敌人还没倒下就直接结算」。
    const wiped = this.aliveCount(0) === 0 || this.aliveCount(1) === 0;
    const settled = !this.projectiles.length && !this.swordRain.length
      && !this.skyBolts.length && !this.swordFormation.length;
    if (settled) {
      if (wiped) {
        // 刚全灭时先留出 0.9 秒死亡动画时间，再真正结算
        if ((this.wipeDelay || 0) <= 0) this.wipeDelay = 0.9;
        this.wipeDelay = Math.max(0, this.wipeDelay - step);
        if (this.wipeDelay <= 0 && this._checkTeamWipe()) return;
      } else if (this._checkTeamWipe()) {
        return;
      }
    } else if (wiped) {
      this.wipeDelay = 0.9;
    }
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
      if (u.slowT > 0) {
        u.moveSpeed = 0;
        continue;
      }
      const dir = this.inputs[team].move;
      if (!dir) {
        u.moveSpeed *= Math.pow(0.8, dt * 60);
        continue;
      }
      const step = dir * PVP_MOVE_SPEED * dt;
      if (u.onGround) {
        if (this.mode === "turn") {
          if (this.moveBudget <= 0) continue;
          const before = u.x;
          if (this._tryMove(u, step * (u.slowT > 0 ? u.slowMul : 1))) {
            this.moveBudget = Math.max(0, this.moveBudget - Math.abs(step));
            u.facing = dir;
            u.moveSpeed = dir * PVP_MOVE_SPEED;
          } else if (Math.abs(u.x - before) < 0.05) {
            u.moveSpeed = 0;
          }
        } else if (this._tryMove(u, step * (u.slowT > 0 ? u.slowMul : 1))) {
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
    const isCult = this.era === "cultivation";
    for (const u of this.units) {
      if (!u.alive) continue;
      // 修仙：悬浮高度仅用于客户端表现，服务端 y 仍是地表
      u.hoverH = isCult ? 8 + Math.sin(this.time * 2 + u.index) * 3 : 0;
      if (u.onGround) {
        u.moveSpeed *= Math.pow(0.0001, dt);
        const gy = this.terrain.surfaceBelow(u.x, u.y - 8);
        if (gy === null || gy > u.y + 6) u.onGround = false;
      }
      if (!u.onGround) {
        // 跳跃水平惯性（斜跳）
        if (u.vx !== 0) {
          const dx = u.vx * dt;
          const nx = clamp(u.x + dx, 14, W - 14);
          if (!this.terrain.solidAt(nx, u.y - 12) && !this.terrain.solidAt(nx, u.y - 34)) {
            u.x = nx;
          }
          u.vx *= Math.pow(isCult ? 0.85 : 0.55, dt);
          if (Math.abs(u.vx) < 8) u.vx = 0;
        }
        // 修仙：御剑飞行，低重力且不会快速坠落（与 Unit.update 一致）
        u.vy += (isCult ? 600 : 1500) * dt;
        if (isCult && u.vy > 200) u.vy = 200;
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
      // 降龙十八掌蓄力：停留在持掌者手心吸收元气，蓄满后才真正飞出
      if (p.chargeT > 0) {
        p.chargeT -= dt;
        const host = p.owner;
        if (host) {
          p.x = host.x + Math.cos(p.chargeAngle) * 30;
          p.y = host.y - 44 + Math.sin(p.chargeAngle) * 30;
        }
        if (p.chargeT <= 0) {
          p.chargeT = 0;
          p.age = 0;
          p.trail.length = 0;
          this.effects.push({
            type: "dragoncharge", team: p.team,
            x: round1(p.x), y: round1(p.y),
          });
        }
        continue;
      }
      p.age += dt;
      if (p.kind === "boomerang") {
        this._updateBoomerang(p, dt);
        continue;
      }
      if (p.kind === "spike") {
        this._updateSpike(p, dt);
        continue;
      }
      if (p.kind === "chain") {
        this._updateChain(p, dt);
        continue;
      }
      if (p.kind === "dragon") {
        this._updateDragon(p, dt);
        continue;
      }
      this._updateBallistic(p, dt);
    }
    this.projectiles = this.projectiles.filter((p) => !p.dead);
  }

  _updateBallistic(p, dt) {
    if (p.fuse !== null) {
      p.fuse -= dt;
      if (p.fuse <= 0) {
        this._explode(p);
        return;
      }
    }
    // 火箭弹：持续加速
    if (p.type === "rocket" && !p.shard) {
      const sp = Math.hypot(p.vx, p.vy) || 1;
      p.vx += (p.vx / sp) * 560 * dt;
      p.vy += (p.vy / sp) * 560 * dt;
    }
    const speed = Math.hypot(p.vx, p.vy);
    const steps = clamp(Math.ceil((speed * dt) / 6), 1, 10);
    const h = dt / steps;
    for (let i = 0; i < steps && !p.dead; i++) {
      // 无人机：命中前自动追踪最近的敌人（与单机 update 中的火箭微调一致）
      if (p.type === "drone") this._steerDrone(p, h);
      p.vx += this.wind * 27 * h;
      p.vy += (p.weapon.gravity || 0) * h;
      const nx = p.x + p.vx * h;
      const ny = p.y + p.vy * h;
      if (nx < -100 || nx > W + 100 || ny > H + 100) {
        p.dead = true;
        break;
      }
      let pierced = false;
      for (const u of this.units) {
        if (!u.alive || u.team === p.team) continue;
        if (!this._hitsUnit(u, nx, ny, 0)) continue;
        if (p.weapon.pierce) {
          if (!p.hitSet.has(u)) {
            p.hitSet.add(u);
            this._damageUnit(u, p.weapon.damage * 0.85 * p.damageMul, p.team, { direct: true });
            this.effects.push({ type: "hit", x: round1(nx), y: round1(ny), weapon: p.type });
          }
          pierced = true;
          continue;
        }
        p.x = nx;
        p.y = ny;
        p.impactUnit = u;
        this._explode(p);
        break;
      }
      if (p.dead) break;
      if (!pierced && this.terrain.circleHit(nx, ny, 3)) {
        if (p.kind === "grenade") {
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
        // 链锤：撞地弹跳两次再爆炸
        if (p.type === "flail" && !p.shard && (p.bounces || 0) < 2) {
          const hitX = this.terrain.circleHit(nx, p.y, 3);
          const hitY = this.terrain.circleHit(p.x, ny, 3);
          p.bounces = (p.bounces || 0) + 1;
          if (hitY) { p.vy = -Math.abs(p.vy) * 0.58; p.y -= 4; }
          if (hitX) p.vx = -p.vx * 0.58;
          if (!hitX && !hitY) {
            p.vx *= -0.5;
            p.vy = -Math.abs(p.vy) * 0.5;
            p.y -= 5;
          }
          p.x = clamp(nx, 0, W);
          if (Math.abs(p.vy) < 40 && Math.abs(p.vx) < 40) {
            this._explode(p);
            break;
          }
          continue;
        }
        p.x = nx;
        p.y = ny;
        this._explode(p);
        break;
      }
      p.x = nx;
      p.y = ny;
      p.rotation = Math.atan2(p.vy, p.vx);
      if (p.trail.length > 16) p.trail.shift();
      p.trail.push({ x: nx, y: ny });
    }
  }

  _steerDrone(p, h) {
    let best = null;
    let bestD = Infinity;
    for (const u of this.units) {
      if (!u.alive || u.team === p.team) continue;
      const d = Math.hypot(u.x - p.x, u.y - 30 - p.y);
      if (d < bestD) {
        bestD = d;
        best = u;
      }
    }
    if (!best) return;
    const target = Math.atan2(best.y - 30 - p.y, best.x - p.x);
    const cur = Math.atan2(p.vy, p.vx);
    let delta = target - cur;
    while (delta > Math.PI) delta -= TAU;
    while (delta < -Math.PI) delta += TAU;
    const turn = clamp(delta, -2.4 * h, 2.4 * h);
    const speed = Math.hypot(p.vx, p.vy);
    p.vx = Math.cos(cur + turn) * speed;
    p.vy = Math.sin(cur + turn) * speed;
    p.rotation = cur + turn;
  }

  /** 刺球：贴地滚动，撞墙反弹，碰敌即爆 */
  _updateSpike(p, dt) {
    for (const u of this.units) {
      if (!u.alive || u.team === p.team) continue;
      if (this._hitsUnit(u, p.x, p.y, 4)) {
        p.impactUnit = u;
        this._explode(p);
        return;
      }
    }
    let nx = p.x + p.vx * dt;
    const dir = Math.sign(p.vx) || 1;
    if (this.terrain.solidAt(nx + dir * 8, p.y - 6)) {
      p.vx *= -0.45;
      nx = p.x;
    }
    const surf = this.terrain.surfaceBelow(nx, p.y - 10);
    if (surf !== null && surf <= p.y + 14) {
      p.y = surf;
      p.vy = 0;
    } else {
      p.vy += 900 * dt;
      p.y += p.vy * dt;
    }
    p.x = clamp(nx, -20, W + 20);
    const ahead = this.terrain.surfaceBelow(p.x + dir * 10, p.y - 12);
    if (ahead !== null && ahead > p.y + 2) p.vx += dir * 70 * dt;
    p.vx *= 1 - 0.15 * dt;
    p.rotation += (p.vx * dt) / 12;
    if (p.trail.length > 14) p.trail.shift();
    p.trail.push({ x: p.x, y: p.y - 6 });
    if (p.age > 5.5 || Math.abs(p.vx) < 9 || p.x <= -18 || p.x >= W + 18 || p.y > H + 50) {
      if (p.y > H + 40) p.dead = true;
      else this._explode(p);
    }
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
    p.rotation += dt * 20;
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
        this._damageUnit(u, p.weapon.damage * p.damageMul, p.team, { direct: true });
        this.effects.push({ type: "hit", x: round1(p.x), y: round1(p.y), weapon: p.type });
      }
    }
    p.trail.push({ x: p.x, y: p.y });
    if (p.trail.length > 16) p.trail.shift();
    if (p.age > 2.6) p.dead = true;
  }

  /** 锁魂链：钩爪飞出，命中/拉直后爆开并减速 */
  _updateChain(p, dt) {
    for (const u of this.units) {
      if (!u.alive || u.team === p.team) continue;
      if (this._hitsUnit(u, p.x, p.y, 7)) {
        p.impactUnit = u;
        this._explode(p);
        return;
      }
    }
    const speed = Math.hypot(p.vx, p.vy);
    const steps = clamp(Math.ceil((speed * dt) / 6), 1, 8);
    const h = dt / steps;
    for (let i = 0; i < steps && !p.dead; i++) {
      p.vy += p.weapon.gravity * h;
      p.vx += this.wind * 12 * h;
      const nx = p.x + p.vx * h;
      const ny = p.y + p.vy * h;
      if (nx < -80 || nx > W + 80 || ny > H + 80) {
        this._explode(p);
        return;
      }
      if (this.terrain.circleHit(nx, ny, 4)) {
        p.x = nx;
        p.y = ny;
        this._explode(p);
        return;
      }
      p.x = nx;
      p.y = ny;
    }
    const owner = p.owner;
    const ox = owner && owner.alive ? owner.x : p.ox;
    const oy = owner && owner.alive ? owner.y - 44 : p.oy;
    if (Math.hypot(p.x - ox, p.y - oy) >= p.maxLen || p.age > 3.2) {
      this._explode(p);
      return;
    }
    p.rotation = Math.atan2(p.vy, p.vx);
    p.trail.push({ x: p.x, y: p.y });
    if (p.trail.length > 16) p.trail.shift();
  }

  /** 降龙十八掌：金龙蜿蜒游动，命中后爆炸 */
  _updateDragon(p, dt) {
    for (const u of this.units) {
      if (!u.alive || u.team === p.team) continue;
      if (this._hitsUnit(u, p.x, p.y, 6)) {
        p.impactUnit = u;
        this._explode(p);
        return;
      }
    }
    const speed = Math.hypot(p.vx, p.vy) || 1;
    const px = -p.vy / speed;
    const py = p.vx / speed;
    const steps = clamp(Math.ceil((speed * dt) / 6), 1, 8);
    const h = dt / steps;
    for (let i = 0; i < steps && !p.dead; i++) {
      const sway = Math.sin(p.age * 9) * 300;
      p.vx += px * sway * h;
      p.vy += py * sway * h * 0.6;
      p.vy += p.weapon.gravity * h;
      p.vx += this.wind * 12 * h;
      const nx = p.x + p.vx * h;
      const ny = p.y + p.vy * h;
      if (nx < -80 || nx > W + 80 || ny > H + 80) {
        this._explode(p);
        return;
      }
      if (this.terrain.circleHit(nx, ny, 5)) {
        p.x = nx;
        p.y = ny;
        this._explode(p);
        return;
      }
      p.x = nx;
      p.y = ny;
    }
    p.trail.push({ x: p.x, y: p.y });
    if (p.trail.length > 26) p.trail.shift();
    p.rotation = Math.atan2(p.vy, p.vx);
    if (p.age > 3.6) this._explode(p);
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

  /** 爆炸：按武器类型分流（全部 37 把武器在 PvP 中都能正确生效） */
  _explode(p) {
    if (p.dead) return;
    p.dead = true;
    const weapon = p.weapon;
    const radius = (weapon.blast || 0) * p.blastMul;
    const damage = weapon.damage * p.damageMul;
    const type = p.type;
    const kind = p.kind;

    // 万剑归宗：剑丸命中后召唤剑雨
    if (kind === "swordrain") {
      this._spawnSwordRain(p.x, p.y, p.team, damage, radius, p.owner);
      return;
    }
    // 搬山术：落地放置金庚石平台（与单机 placeBlocks 一致）
    if (type === "stonewall") {
      const placed = this.terrain.placeBlocks(p.x, p.y, 4);
      this.effects.push({ type: "stonewall", x: round1(p.x), y: round1(p.y), placed });
      this.effects.push({ type: "terrain", ...this.terrainState() });
      return;
    }
    // 石弹：落地碎裂，两块碎石向两侧飞溅
    if (type === "boulder" && !p.shard) {
      const power = Math.max(radius * 0.8, damage * 0.8);
      if (radius > 0) this.terrain.carve(p.x, p.y, radius * 0.8, power);
      this._explodeArea(p.x, p.y, radius, damage, p.team, { kind: "blast" });
      this.effects.push({ type: "explosion", x: round1(p.x), y: round1(p.y), radius: Math.round(radius), power: Math.round(power), weapon: type });
      for (let i = 0; i < 2; i++) {
        const dir = i === 0 ? -1 : 1;
        this._spawnShard(p, "boulder", 0.35, 0.45, p.x + dir * 6, p.y - 6,
          dir * (180 + this.rng() * 140), -180 - this.rng() * 180);
      }
      return;
    }
    // 陨石：主爆 + 火海 + 四颗陨石从天空砸落
    if (type === "meteor" && !p.shard) {
      const power = Math.max(radius * 0.8, damage * 0.8);
      if (radius > 0) this.terrain.carve(p.x, p.y, radius * 0.8, power);
      this._explodeArea(p.x, p.y, radius, damage, p.team, { kind: "blast" });
      this.effects.push({ type: "explosion", x: round1(p.x), y: round1(p.y), radius: Math.round(radius), power: Math.round(power), weapon: type });
      this._spawnFirePools(p.x, p.y, p.team, type, radius, damage);
      for (let i = 0; i < 4; i++) {
        const tx = p.x + (this.rng() - 0.5) * 230;
        this._spawnShard(p, "meteor", 0.45, 0.6, tx, -150 - this.rng() * 180,
          (this.rng() - 0.5) * 40, 680 + this.rng() * 240);
      }
      return;
    }
    // 毒蘑菇：小爆炸 + 毒雾
    if (type === "poisonshroom") {
      if (radius > 0) this.terrain.carve(p.x, p.y, radius * 0.44, damage * 0.4);
      this._explodeArea(p.x, p.y, radius * 0.55, damage * 0.5, p.team, { kind: "blast" });
      this._poisonBurst(p.x, p.y, radius, damage * 0.4, p.team);
      this.effects.push({ type: "explosion", x: round1(p.x), y: round1(p.y), radius: Math.round(radius * 0.44), power: Math.round(damage * 0.4), weapon: type });
      return;
    }
    // 雷符：落点只降下一道粗雷
    if (type === "thunder") {
      if (radius > 0) this.terrain.carve(p.x, p.y, radius * 0.25, damage * 0.3);
      this._explodeArea(p.x, p.y, radius * 0.3, damage * 0.2, p.team, { kind: "blast" });
      this._spawnSkyBolts(p.x, p.y, p.team, damage, radius, 0);
      this.effects.push({ type: "explosion", x: round1(p.x), y: round1(p.y), radius: Math.round(radius * 0.25), power: Math.round(damage * 0.3), weapon: type });
      return;
    }
    // 信号弹：标记范围内敌人，下一次命中伤害翻倍
    if (type === "flare") {
      this._explodeArea(p.x, p.y, radius, damage, p.team, { kind: "spear" });
      for (const u of this.units) {
        if (!u.alive || u.team === p.team) continue;
        if (Math.hypot(u.x - p.x, u.y - 30 - p.y) <= radius + 80) {
          u.markT = 8;
          u.markMul = 2;
          this.effects.push({ type: "mark", x: round1(u.x), y: round1(u.y - 70), team: p.team, index: u.index });
        }
      }
      this.effects.push({ type: "explosion", x: round1(p.x), y: round1(p.y), radius: 10, power: Math.round(damage), weapon: type });
      return;
    }
    // 西瓜 / 香蕉：主爆 + 分裂小弹
    if (type === "banana") {
      this._explodeArea(p.x, p.y, radius, damage, p.team, { kind: "blast" });
      for (let i = 0; i < 3; i++) {
        this._spawnChild(p, "bananaSmall", 0.55, 220, -275);
      }
      this.effects.push({ type: "explosion", x: round1(p.x), y: round1(p.y), radius: 30, power: 20, weapon: type });
      return;
    }
    if (kind === "split") {
      this._explodeArea(p.x, p.y, radius * 0.4, damage * 0.3, p.team, { kind: "blast" });
      this.effects.push({ type: "explosion", x: round1(p.x), y: round1(p.y), radius: 26, power: 18, weapon: type });
      const count = type === "cluster" ? 5 : 4;
      for (let i = 0; i < count; i++) {
        const a = (i / count) * TAU + (this.rng() - 0.5) * 0.6;
        this._spawnChild(p, "bananaSmall", 0.7, Math.cos(a) * 250, Math.sin(a) * 250 - 120);
      }
      return;
    }
    // 天雷灭世：落点天降大范围雷霆（不毁地形）
    if (kind === "skybolt") {
      this._spawnSkyBolts(p.x, p.y, p.team, damage, radius);
      return;
    }
    // 诛仙阵：苍穹降下巨剑与万剑
    if (kind === "zhuxian") {
      this._spawnSwordFormation(p.x, p.y, p.team, damage, radius);
      return;
    }
    // 毒雾术：只伤单位、不毁地形，中毒持续
    if (kind === "poisoncloud") {
      this._poisonBurst(p.x, p.y, radius, damage, p.team);
      return;
    }
    // 锁魂链：爆开魂火并减速
    if (kind === "chain") {
      this._explodeArea(p.x, p.y, radius, damage, p.team, {
        kind: "chain",
        slow: { dur: weapon.slowDur || 3, mul: weapon.slowMul || 0.35, src: "soulchain" },
      });
      this.effects.push({ type: "explosion", x: round1(p.x), y: round1(p.y), radius: Math.round(radius), power: Math.round(damage), weapon: type });
      return;
    }
    // 呼风唤雨：大范围减速
    if (weapon.slowDur) {
      this._explodeArea(p.x, p.y, radius, damage, p.team, {
        kind: "blast",
        slow: { dur: weapon.slowDur, mul: weapon.slowMul || 0.4 },
      });
      this.effects.push({ type: "explosion", x: round1(p.x), y: round1(p.y), radius: Math.round(radius), power: Math.round(damage), weapon: type });
      return;
    }
    // 引力弹：先把敌人拉向爆心，再结算伤害
    if (type === "gravity") {
      for (const u of this.units) {
        if (!u.alive || u.team === p.team) continue;
        const d = Math.hypot(u.x - p.x, u.y - 30 - p.y);
        if (d < radius + 60) {
          u.vx += Math.sign(p.x - u.x) * 140;
          u.onGround = false;
        }
      }
    }
    const power = Math.max(radius * 0.8, damage * 0.8);
    if (radius > 0) this.terrain.carve(p.x, p.y, radius * 0.8, power);
    this.effects.push({
      type: "explosion", x: round1(p.x), y: round1(p.y),
      radius: Math.round(radius), power: Math.round(power), weapon: type,
    });
    this._spawnFirePools(p.x, p.y, p.team, type, radius, damage);
    const stun = type === "mortar" ? 0.85 : type === "cannon" ? 0.55 : 0;
    this._explodeArea(p.x, p.y, radius, damage, p.team, { kind, stun });
  }

  /** 火焰残留：只有火焰类武器会在地面留下火海 */
  _spawnFirePools(x, y, team, type, radius, damage) {
    const FIRE_WEAPONS = ["fireball", "firebomb", "molotov", "rocket", "meteor"];
    if (!FIRE_WEAPONS.includes(type)) return;
    const pools = type === "molotov" || type === "firebomb" ? 3 : 1;
    for (let i = 0; i < pools; i++) {
      const fx = x + (pools === 1 ? 0 : (i - 1) * radius * 0.55);
      const groundY = this.terrain.surfaceBelow(fx, Math.min(H - 16, y + radius * 0.9));
      if (groundY === null) continue;
      const life = 1.0 + Math.min(1.0, radius / 240);
      const fire = {
        x: fx, y: groundY, r: Math.max(24, radius * (pools > 1 ? 0.38 : 0.5)),
        life, max: life, acc: 0, dot: 0, team,
        damage: Math.max(1, Math.round(damage * 0.05)),
      };
      this.fires.push(fire);
      this.effects.push({
        type: "fire", x: round1(fire.x), y: round1(fire.y),
        r: Math.round(fire.r), life: round2(fire.life), team,
      });
    }
  }

  /** 生成分裂小弹（与单机 bananaSmall 一致） */
  _spawnChild(parent, type, mul, vx, vy) {
    const weapon = {
      ...WEAPONS.banana,
      id: type,
      kind: "banana",
      damage: parent.weapon.damage * mul,
      blast: parent.weapon.blast * (type === "bananaSmall" ? 0.5 : 0.6),
      gravity: 900,
      speed: 600,
    };
    this.projectiles.push({
      id: ++this.projectileSeq,
      type,
      weapon,
      kind: "banana",
      team: parent.team,
      owner: parent.owner,
      x: parent.x + (this.rng() - 0.5) * 12,
      y: parent.y - 4,
      ox: parent.x,
      oy: parent.y,
      vx,
      vy,
      age: 0,
      rotation: Math.atan2(vy, vx),
      fuse: 1.0,
      trail: [],
      hitSet: new Set(),
      returned: false,
      maxLen: 0,
      dead: false,
      damageMul: parent.damageMul,
      blastMul: parent.blastMul,
    });
  }

  /** 生成碎裂子投射物（石弹碎石 / 陨石雨等） */
  _spawnShard(parent, type, damageMul, blastMul, x, y, vx, vy) {
    const base = WEAPONS[type] || WEAPONS.boulder;
    const damage = parent.weapon.damage * (parent.damageMul || 1) * damageMul;
    const blast = parent.weapon.blast * (parent.blastMul || 1) * blastMul;
    this.projectiles.push({
      id: ++this.projectileSeq,
      type,
      weapon: { ...base, damage, blast },
      kind: base.kind || "boulder",
      team: parent.team,
      owner: parent.owner,
      x, y, ox: x, oy: y, vx, vy,
      age: 0,
      rotation: Math.atan2(vy, vx),
      fuse: null,
      trail: [],
      hitSet: new Set(),
      returned: false,
      bounces: 0,
      shard: true,
      maxLen: 0,
      dead: false,
      damageMul: 1,
      blastMul: 1,
    });
  }

  /** 范围伤害（数值对齐单机 _damageUnitsInRadius） */
  _explodeArea(x, y, radius, damage, team, opts = {}) {
    for (const u of this.units) {
      if (!u.alive) continue;
      const topY = u.y - 63;
      const cy = clamp(y, topY, u.y - 6);
      const dx = u.x - x;
      const dy = cy - y;
      const d = Math.hypot(dx, dy);
      const reach = radius + 16;
      if (d >= reach) continue;
      const f = 1 - d / reach;
      const dmg = Math.max(4, Math.round(damage * (0.35 + 0.65 * f)));
      this._damageUnit(u, dmg, team);
      if (u.alive && opts.knock !== false) {
        u.vy = -Math.min(360, 70 + f * damage * 2.4);
        u.onGround = false;
        u.vx += Math.sign(dx || 1) * f * 60;
      }
      if (opts.slow && u.alive) {
        u.slowT = Math.max(u.slowT, opts.slow.dur);
        u.slowMul = opts.slow.mul;
        u.slowSrc = opts.slow.src || null;
        this.effects.push({ type: "slow", x: round1(u.x), y: round1(u.y - 74), team });
      }
      // 震晕：加农炮/迫击炮的冲击波
      if (opts.stun && u.alive) {
        u.stunT = Math.max(u.stunT, opts.stun);
        this.effects.push({ type: "stun", x: round1(u.x), y: round1(u.y - 74), team });
      }
    }
  }

  /** 毒雾爆发：不毁地形，直接伤害并施加中毒 */
  _poisonBurst(x, y, radius, damage, team) {
    const R = Math.max(60, radius || 80);
    this.effects.push({ type: "poisoncloud", x: round1(x), y: round1(y), radius: Math.round(R), team });
    for (const u of this.units) {
      if (!u.alive) continue;
      const topY = u.y - 63;
      const cy = clamp(y, topY, u.y - 6);
      const d = Math.hypot(u.x - x, cy - y);
      const reach = R + 16;
      if (d >= reach) continue;
      const f = 1 - d / reach;
      this._damageUnit(u, Math.max(4, Math.round(damage * (0.35 + 0.65 * f))), team);
      if (u.alive) {
        u.poisonT = Math.max(u.poisonT, 8);
        u.poisonDps = Math.max(u.poisonDps, 8);
        u.poisonTeam = team;
        this.effects.push({ type: "poison", x: round1(u.x), y: round1(u.y - 74), team });
      }
    }
  }

  // ------------------------------------------------------------ 修仙神通
  /** 万剑归宗：飞剑从施法者身体飞出，呈剑雨落向目标 */
  _spawnSwordRain(x, y, team, damage, blast, caster) {
    const srcX = caster ? caster.x : x;
    const srcY = caster ? caster.y - 30 : y - 60;
    const count = 15;
    const G = 1400;
    for (let i = 0; i < count; i++) {
      const tx = x + (this.rng() - 0.5) * 240;
      const ty = y + (this.rng() - 0.5) * 100;
      const flightTime = 1.2 + (i / count) * 0.8 + this.rng() * 0.2;
      const vx = (tx - srcX) / flightTime;
      const vy = (ty - srcY - 0.5 * G * flightTime * flightTime) / flightTime;
      this.swordRain.push({
        x: srcX, y: srcY, tx, ty, vx, vy,
        delay: i * 0.08 + this.rng() * 0.05,
        age: 0,
        damage,
        blast: Math.max(60, blast),
        team,
        hitSet: new Set(),
        stuck: false,
        stuckT: 0,
        stuckAngle: 0,
      });
    }
    this.effects.push({ type: "swordrain", x: round1(x), y: round1(y), team, srcX: round1(srcX), srcY: round1(srcY) });
  }

  _updateSwordRain(dt) {
    for (let i = this.swordRain.length - 1; i >= 0; i--) {
      const s = this.swordRain[i];
      if (s.stuck) {
        s.stuckT += dt;
        if (s.stuckT > 1.6) this.swordRain.splice(i, 1);
        continue;
      }
      if (s.delay > 0) { s.delay -= dt; continue; }
      s.age += dt;
      s.vy += 1400 * dt;
      const steps = clamp(Math.ceil(Math.hypot(s.vx, s.vy) * dt / 6), 1, 8);
      let stuck = false;
      for (let step = 0; step < steps && !stuck; step++) {
        const h = dt / steps;
        s.x += s.vx * h;
        s.y += s.vy * h;
        for (const u of this.units) {
          if (!u.alive || u.team === s.team || s.hitSet.has(u)) continue;
          const dx = s.x - u.x;
          const dy = s.y - (u.y - 28);
          if (dx * dx + dy * dy < 20 * 20) {
            s.hitSet.add(u);
            this._damageUnit(u, s.damage, s.team, { direct: true });
            this.effects.push({ type: "hit", x: round1(s.x), y: round1(s.y), weapon: "swordarray" });
          }
        }
        if (this.terrain.circleHit(s.x, s.y, 4)) {
          s.stuck = true;
          s.stuckT = 0;
          s.stuckAngle = Math.atan2(s.vy, s.vx);
          const tR = round1(Math.max(10, s.blast * 0.28));
          // 飞剑插地：只造成 1 次耐久伤害，土石先开裂再崩塌（与单机一致）
          this.terrain.damage(s.x, s.y, tR, 1);
          this.effects.push({
            type: "swordrainHit", x: round1(s.x), y: round1(s.y), team: s.team,
            radius: tR, hits: 1,
          });
          stuck = true;
        }
      }
      if (stuck) continue;
      if (s.age > 5 || s.y > H + 60 || s.x < -100 || s.x > W + 100) this.swordRain.splice(i, 1);
    }
  }

  /** 天雷：主雷 + 周围落雷（count=0 时只落一道主雷，用于雷符） */
  _spawnSkyBolts(x, y, team, damage, blast, count = 14) {
    const R = Math.max(120, blast || 160);
    const cx = clamp(x, 30, W - 30);
    // 网格地面（忽略云朵平台），保证雷霆能劈到地形
    const groundAt = (px) => {
      const gy = this.terrain.gridSurfaceBelow(px, Math.max(0, y - 6));
      return gy === null ? H - 60 : gy;
    };
    this.skyBolts.push({
      tx: cx, ty: groundAt(cx), delay: 0, t: 0, struck: false, main: true,
      team, damage, radius: Math.max(90, R * 0.62),
    });
    for (let i = 0; i < count; i++) {
      const tx = clamp(cx + (this.rng() * 2 - 1) * R * (0.25 + this.rng() * 0.75), 20, W - 20);
      this.skyBolts.push({
        tx, ty: groundAt(tx),
        delay: 0.06 + i * 0.05 + this.rng() * 0.05,
        t: 0, struck: false, main: false,
        team, damage, radius: Math.max(56, R * 0.34),
      });
    }
    this.effects.push({ type: "skybolt", x: round1(cx), y: round1(groundAt(cx)), radius: Math.round(R), count, team });
  }

  _updateSkyBolts(dt) {
    for (let i = this.skyBolts.length - 1; i >= 0; i--) {
      const b = this.skyBolts[i];
      b.t += dt;
      if (!b.struck && b.t >= b.delay) {
        b.struck = true;
        this._explodeArea(b.tx, b.ty, b.radius, b.damage * (b.main ? 1 : 0.42), b.team, {});
        // 雷霆对地形：主雷 2 次、周边小雷 1 次耐久伤害（弱于爆炸，与单机一致）
        const tR = round1(b.main ? Math.max(28, b.radius * 0.34) : Math.max(11, b.radius * 0.26));
        const tHits = b.main ? 2 : 1;
        this.terrain.damage(b.tx, b.ty + 2, tR, tHits);
        this.effects.push({
          type: "lightningStrike", x: round1(b.tx), y: round1(b.ty),
          radius: Math.round(b.radius), main: b.main, team: b.team,
          terrainR: tR, terrainHits: tHits,
        });
      }
      if (b.t > b.delay + 0.5) this.skyBolts.splice(i, 1);
    }
  }

  /** 诛仙阵：巨剑 + 8 把环绕小剑从天而降（与单机 spawnSwordFormation 一致） */
  _spawnSwordFormation(x, y, team, damage, blast) {
    const R = Math.max(90, (blast || 80) * 0.9);
    const cx = clamp(x, 40, W - 40);
    // 从落点向下查找网格地面（忽略云朵平台），确保巨剑插地能伤到地形
    const groundAt = (px) => {
      const gy = this.terrain.gridSurfaceBelow(px, Math.max(0, y - 6));
      return gy === null ? H - 60 : gy;
    };
    const hitSet = new Set();
    // 主巨剑：从阵图中心探出后直插而下，穿透一切建筑直到地面
    const arrayY = Math.max(72, groundAt(cx) - 360);
    this.swordFormation.push({
      big: true, scale: 2.8, tx: cx, x: cx, y: arrayY - 24,
      vy: 0, maxVy: 2000, accel: 6400,
      emergeT: 0.55, emergeMax: 0.55, emergeSpeed: 62,
      damage, blast, team, gy: groundAt(cx), hitSet,
      // 与客户端表现一致：阵图展开后剑从阵中缓缓探出再插下
      delay: 0.4,
    });
    // 环绕小剑
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * TAU;
      const tx = clamp(cx + Math.cos(a) * R * (0.5 + this.rng() * 0.5), 24, W - 24);
      this.swordFormation.push({
        big: false, scale: 0.85 + this.rng() * 0.3,
        tx, x: tx, y: arrayY + (this.rng() * 14 - 26),
        vy: 0, maxVy: 1500 + this.rng() * 300, accel: 5200,
        emergeT: 0.45, emergeMax: 0.45, emergeSpeed: 48,
        damage, blast, team, gy: groundAt(tx), hitSet,
        delay: 0.46 + i * 0.05,
      });
    }
    this.effects.push({
      type: "formation", x: round1(cx), y: round1(groundAt(cx)),
      radius: Math.round(R), blast: Math.round(blast || 80), team,
    });
  }

  /** 更新诛仙剑阵：巨剑穿建筑沿途伤害，小剑撞停在建筑表面（与单机一致） */
  _updateSwordFormation(dt) {
    for (let i = this.swordFormation.length - 1; i >= 0; i--) {
      const s = this.swordFormation[i];
      // 阵图展开完成前，剑隐藏在阵中
      if (s.delay > 0) {
        s.delay -= dt;
        continue;
      }
      // 缓缓探出：剑尖从阵面慢慢下探
      if (s.emergeT > 0) {
        s.emergeT = Math.max(0, s.emergeT - dt);
        s.y += (s.emergeSpeed || 50) * dt;
        continue;
      }
      // 探出后加速插下
      s.vy = Math.min(s.maxVy || 1900, (s.vy || 0) + (s.accel || 5600) * dt);
      // 按 24px 细分下落，避免 30Hz 步长穿过薄平台或漏判沿途单位
      const n = Math.max(1, Math.ceil((s.vy * dt) / 24));
      let landed = false;
      for (let k = 0; k < n && !landed; k++) {
        const y0 = s.y;
        s.y += (s.vy * dt) / n;
        if (s.big) {
          // 巨剑：穿透建筑，贯穿伤害沿途敌人（单机：0.8 倍伤害，半径 44）
          for (const u of this.units) {
            if (!u.alive || u.team === s.team || s.hitSet.has(u)) continue;
            const dx = s.x - u.x;
            const cy = u.y - 30;
            const segTop = Math.min(y0, s.y);
            const segBot = Math.max(y0, s.y);
            const dy = cy < segTop ? cy - segTop : cy > segBot ? cy - segBot : 0;
            if (dx * dx + dy * dy < 44 * 44) {
              s.hitSet.add(u);
              this._damageUnit(u, s.damage * 0.8, s.team, { direct: true });
              this.effects.push({ type: "formationHit", x: round1(s.x), y: round1(s.y), team: s.team });
            }
          }
          if (s.y >= s.gy - 10) {
            s.y = s.gy - 10;
            // 落地：巨剑对地面造成 1.1 倍范围伤害
            this._explodeArea(s.x, s.gy, s.blast, s.damage * 1.1, s.team, {});
            // 巨剑插地：2 次耐久伤害（弱于爆炸，与单机一致）
            const tR = round1(Math.max(26, s.blast * 0.5));
            this.terrain.damage(s.x, s.gy, tR, 2);
            this.effects.push({
              type: "formationStrike", x: round1(s.x), y: round1(s.gy),
              radius: Math.round(s.blast), big: true, team: s.team,
              terrainR: tR, terrainHits: 2,
            });
            landed = true;
          }
        } else if (this.terrain.circleHit(s.x, s.y, 5) || s.y >= s.gy - 4) {
          // 小剑：撞停在建筑/平台表面，不穿透
          s.y = Math.min(s.y, s.gy - 4);
          this._explodeArea(s.x, s.y + 10, s.blast * 0.55, s.damage * 0.55, s.team, {});
          // 小剑落点：1 次耐久伤害，只在石面上留下裂痕（与单机一致）
          this.terrain.damage(s.x, s.y + 6, 12, 1);
          this.effects.push({
            type: "formationStrike", x: round1(s.x), y: round1(s.y),
            radius: Math.round(s.blast * 0.55), big: false, team: s.team,
            terrainR: 12, terrainHits: 1,
          });
          landed = true;
        }
      }
      if (landed) this.swordFormation.splice(i, 1);
    }
  }

  _updateSpecials(dt) {
    if (this.swordRain.length) this._updateSwordRain(dt);
    if (this.skyBolts.length) this._updateSkyBolts(dt);
    if (this.swordFormation.length) this._updateSwordFormation(dt);
  }

  /** 火焰残留：只灼烧敌方单位，与单机 _updateFires 数值一致 */
  _updateFires(dt) {
    for (let i = this.fires.length - 1; i >= 0; i--) {
      const f = this.fires[i];
      f.life -= dt;
      if (f.life <= 0) {
        this.fires.splice(i, 1);
        continue;
      }
      f.dot += dt;
      if (f.dot < 0.45) continue;
      f.dot = 0;
      for (const u of this.units) {
        if (!u.alive || u.team === f.team) continue;
        if (Math.abs(u.x - f.x) < f.r && Math.abs(u.y - f.y) < 46) {
          this._damageUnit(u, f.damage, f.team);
        }
      }
    }
  }

  // ------------------------------------------------------------ 状态
  _updateStatuses(dt) {
    for (const u of this.units) {
      if (!u.alive) continue;
      if (u.shieldT > 0) {
        u.shieldT -= dt;
        if (u.shieldT <= 0) u.shield = 0;
      }
      if (u.slowT > 0) {
        u.slowT -= dt;
        if (u.slowT <= 0) u.slowSrc = null;
      }
      if (u.markT > 0) u.markT = Math.max(0, u.markT - dt);
      if (u.poisonT > 0) {
        u.poisonT -= dt;
        u.poisonTick = (u.poisonTick || 0) - dt;
        if (u.poisonTick <= 0) {
          u.poisonTick = 0.5;
          const before = u.hp;
          u.hp = Math.max(0, u.hp - u.poisonDps * 0.5);
          if (u.poisonTeam >= 0) {
            this.stats[u.poisonTeam].damage += Math.max(0, before - u.hp);
          }
          if (u.hp <= 0) {
            this._killUnit(u, u.poisonTeam);
            continue;
          }
        }
      }
      if (u.regenT > 0) {
        u.regenT -= dt;
        u.hp = Math.min(u.maxHp, u.hp + u.regenRate * dt);
      }
    }
  }

  // ------------------------------------------------------------ 伤害
  _damageUnit(u, amount, attackerTeam, opts = {}) {
    if (!u.alive) return;
    let dmg = amount;
    if (u.shield > 0) {
      const absorbed = Math.min(u.shield, dmg);
      u.shield -= absorbed;
      dmg -= absorbed;
      if (u.shield <= 0) u.shieldT = 0;
      if (dmg <= 0) {
        this.effects.push({ type: "block", x: round1(u.x), y: round1(u.y - 74), team: u.team });
        return;
      }
      this.effects.push({ type: "block", x: round1(u.x), y: round1(u.y - 74), team: u.team });
    }
    if (u.markT > 0) {
      dmg *= u.markMul || 2;
      u.markT = 0;
      this.effects.push({ type: "markPop", x: round1(u.x), y: round1(u.y - 74), team: attackerTeam });
    }
    const before = u.hp;
    u.hp = Math.max(0, u.hp - dmg);
    if (attackerTeam !== u.team) {
      this.stats[attackerTeam].damage += Math.max(0, before - u.hp);
    }
    this.effects.push({
      type: "damage", x: round1(u.x), y: round1(u.y - 72),
      amount: Math.round(dmg), team: u.team,
    });
    if (u.hp <= 0) this._killUnit(u, attackerTeam);
  }

  _killUnit(u, attackerTeam) {
    if (!u.alive) return;
    u.alive = false;
    u.hp = 0;
    u.onGround = false;
    if (attackerTeam !== u.team) this.stats[attackerTeam].kills += 1;
    this.effects.push({ type: "death", team: u.team, index: u.index, x: round1(u.x), y: round1(u.y) });
    if (this.mode === "realtime") {
      const next = this.activeUnit(u.team);
      if (next && next !== u) {
        this.effects.push({ type: "switch", team: u.team, index: next.index, x: round1(next.x), y: round1(next.y), auto: true });
      }
    }
  }

  // ------------------------------------------------------------ Buff / 补天术
  _applyBuff(w, caster, angle = 0, power = 0.8) {
    const allies = this.units.filter((u) => u.alive && u.team === caster.team);
    if (w.buffType === "shield") {
      for (const u of allies) {
        u.shield = Math.max(u.shield, w.buffVal);
        u.shieldT = w.buffDur;
        this.effects.push({ type: "buff", x: round1(u.x), y: round1(u.y - 40), team: u.team, color: "#ffd25e", text: "护体" });
      }
    } else if (w.buffType === "heal") {
      for (const u of allies) {
        u.regenT = w.buffDur;
        u.regenRate = w.buffVal;
        this.effects.push({ type: "buff", x: round1(u.x), y: round1(u.y - 40), team: u.team, color: "#6affa8", text: "回春" });
      }
    } else if (w.buffType === "teleport") {
      // 瞬移：角度定方向、力度定距离，落点与单机共用 teleportLanding
      const target = teleportLanding(caster.x, angle, power, this.terrain, W);
      if (target) {
        this.effects.push({ type: "teleport", x: round1(caster.x), y: round1(caster.y - 30), team: caster.team });
        caster.x = target.x;
        caster.y = target.y;
        caster.vy = 0;
        caster.vx = 0;
        caster.onGround = true;
        this.effects.push({ type: "teleport", x: round1(caster.x), y: round1(caster.y - 30), team: caster.team });
      }
    } else if (w.buffType === "mend") {
      // 补天术：锚定本回合的时空，下一次敌方攻击结算后回溯
      this.mend = {
        team: caster.team,
        turnNo: this.turnNo,
        terrain: { grid: this.terrain.grid.slice(), hp: this.terrain.hp.slice() },
        units: this.units.map((u) => ({
          u,
          x: u.x, y: u.y, vx: u.vx, vy: u.vy, hp: u.hp, maxHp: u.maxHp,
          alive: u.alive, onGround: u.onGround, facing: u.facing,
          shield: u.shield, shieldT: u.shieldT,
          slowT: u.slowT, slowMul: u.slowMul, slowSrc: u.slowSrc,
          poisonT: u.poisonT, poisonDps: u.poisonDps, poisonTeam: u.poisonTeam,
          regenT: u.regenT, regenRate: u.regenRate, markT: u.markT,
        })),
      };
      for (const u of allies) {
        this.effects.push({ type: "mendAnchor", x: round1(u.x), y: round1(u.y - 40), team: u.team });
      }
    }
  }

  _rewindMend() {
    const snap = this.mend;
    if (!snap) return false;
    this.mend = null;
    for (const s of snap.units) {
      Object.assign(s.u, {
        x: s.x, y: s.y, vx: s.vx, vy: s.vy, hp: s.hp, maxHp: s.maxHp,
        alive: s.alive, onGround: s.onGround, facing: s.facing,
        shield: s.shield, shieldT: s.shieldT,
        slowT: s.slowT, slowMul: s.slowMul, slowSrc: s.slowSrc,
        poisonT: s.poisonT, poisonDps: s.poisonDps, poisonTeam: s.poisonTeam,
        regenT: s.regenT, regenRate: s.regenRate, markT: s.markT,
      });
    }
    if (snap.terrain) {
      this.terrain.grid.set(snap.terrain.grid);
      this.terrain.hp.set(snap.terrain.hp);
    }
    this.effects.push({ type: "mendRewind", x: W / 2, y: H / 2 });
    this.effects.push({ type: "terrain", ...this.terrainState() });
    return true;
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
    // 已有队伍全灭时交给主循环的结算缓冲处理，先不切换回合
    if (this.aliveCount(0) === 0 || this.aliveCount(1) === 0) return;
    if (this._checkTeamWipe()) return;
    const finishedTeam = this.turnTeam;
    this.inputs[0].move = 0;
    this.inputs[1].move = 0;
    this.turnTeam = 1 - finishedTeam;
    this.activeUnit(this.turnTeam);
    this.moveBudget = PVP_MAX_MOVE;
    this.turnLeft = this.turnSeconds;
    this.wind = this._rollWind();
    for (const u of this.units) {
      if (u.team === this.turnTeam) u.fired = false;
    }
    this.actionNo += 1;
    if (this.turnTeam === 0) this.turnNo += 1;
    this.phase = "aim";
    this.resolveT = 0;
    // 补天术：对方这次攻击结算完毕后回溯
    if (this.mend && finishedTeam !== this.mend.team) this._rewindMend();
    this.effects.push({
      type: "turn", team: this.turnTeam, turnNo: this.turnNo,
      actionNo: this.actionNo, wind: this.wind, turnLeft: this.turnSeconds,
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
    // 补天术：本方被对方打至全灭时，先回溯时空再判定
    if (this.mend && this.mode === "turn" && (a === 0 || b === 0)) {
      this._rewindMend();
      if (!this.result) {
        const a2 = this.aliveCount(0);
        const b2 = this.aliveCount(1);
        if (a2 > 0 && b2 > 0) return false;
      }
    }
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
      era: this.era,
      unitCount: this.unitCount,
      weapons: this.weaponPool,
      turnTeam: this.turnTeam,
      turnNo: this.turnNo,
      actionNo: this.actionNo,
      turnLeft: this.mode === "turn"
        ? (this.turnSeconds > 0 ? round1(this.turnLeft) : -1)
        : (PVP_REALTIME_SECONDS - this.battleTime),
      moveBudget: Math.round(this.moveBudget),
      wind: this.wind,
      overtime: this.overtime,
      active: [this.active[0], this.active[1]],
      switchCd: [round1(this.switchCd[0]), round1(this.switchCd[1])],
      time: round2(this.time),
      units: this.units.map((u) => ({
        i: u.i, t: u.team, x: round1(u.x), y: round1(u.y),
        hp: Math.round(u.hp), maxHp: u.maxHp, alive: u.alive,
        facing: u.facing, ammo: u.ammo, cooldown: u.cooldown, turnLock: u.turnLock,
        shield: Math.round(u.shield), shieldT: round1(u.shieldT),
        slowT: round1(u.slowT), poisonT: round1(u.poisonT), regenT: round1(u.regenT),
        markT: round1(u.markT),
      })),
      projectiles: this.projectiles.map((p) => ({
        i: p.id, t: p.team, type: p.type,
        x: round1(p.x), y: round1(p.y), vx: Math.round(p.vx), vy: Math.round(p.vy),
        age: round2(p.age), fuse: p.fuse === null ? null : round2(p.fuse),
        ox: round1(p.ox), oy: round1(p.oy),
        o: p.owner ? p.owner.i : -1,
        chargeT: round2(p.chargeT || 0),
      })),
      result: this.result,
    };
  }

  /** 地形全量快照（重连 / 搬山术 / 补天术回溯用） */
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
