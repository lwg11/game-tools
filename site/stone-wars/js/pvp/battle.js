/**
 * PvP 战斗表现层
 * ------------------------------------------------------------
 * 只负责渲染与输入：
 * - 地形用同一份 Terrain 代码按服务端下发的 map 重建，爆炸事件时本地 carve
 * - 单位复用单机 Unit 的绘制，位置/血量以服务端快照为准
 * - 瞄准、移动、跳跃、开火全部通过回调交给网络层上报
 */
import { Terrain } from "../terrain.js?v=3";
import { Unit } from "../unit.js";
import { Projectile } from "../projectile.js";
import { ERAS, THEMES, WEAPONS, WORLD } from "../levels.js";
import { weaponIcon } from "../icons.js";
import { PVP_SPAWNS, PVP_UNIT_HP, pvpWeaponPool } from "../core/pvp-config.js";
import { teleportLanding } from "../common.js";
import { drawHeldWeapon } from "../weapon-art.js";
import { SWORD_VIOLET, drawSwordShape, drawFormationArray, drawSwordAura } from "../cultivation.js?v=3";
import { toast } from "../../../assets/js/ui.js";

const W = WORLD.w;
const H = WORLD.h;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const CHAT_BUBBLE_CHARS = 20;
const CHAT_BUBBLE_LIFE = 4.5;

/** 武器栏显示名与简述 */
function weaponLabel(id) {
  const w = WEAPONS[id] || {};
  return { name: w.name || id, damage: w.damage || 0, blast: w.blast || 0 };
}

export class PvpBattleView {
  /**
   * @param {object} handlers
   * @param {(weapon:string, angle:number, power:number)=>void} handlers.fire
   * @param {(move:number)=>void} handlers.input
   * @param {()=>void} handlers.jump
   * @param {()=>void} handlers.switchUnit
   * @param {(result:object)=>void} handlers.end
   * @param {()=>void} handlers.leave
   */
  constructor(handlers) {
    this.handlers = handlers;
    this.canvas = document.getElementById("pvpCanvas");
    this.ctx = this.canvas.getContext("2d");
    this.root = document.getElementById("pvpBattle");
    this.mode = "turn";
    this.you = 0;
    this.map = null;
    this.room = null;
    this.state = null;
    this.result = null;
    this.terrain = null;
    this.theme = THEMES.day;
    this.units = new Map();
    this.projectiles = [];
    this.swordRain = [];
    this.skyBolts = [];
    this.swordFormation = [];
    this.formationArrays = [];
    this.fires = [];
    this.particles = [];
    this.rings = [];
    this.texts = [];
    this.chatBubbles = [];
    this.glows = [];
    this.screenFlash = 0;
    this.flashColor = "#ffd08a";
    this.shake = 0;
    this.time = 0;
    this.lastTs = 0;
    this.raf = null;
    this.terrainDirty = false;
    this.selectedWeapon = null;
    this.moveDir = 0;
    this.flip = false;
    this.weaponBarExpanded = false;
    this._wtIconId = null;
    this.lastTurnTeam = -1;
    this.bannerTimer = 0;
    this.eraId = "stone";
    this.unitCount = 3;
    this.weaponPool = [];
    this.aim = {
      active: false, angle: -0.6, power: 0.7,
      startWorld: null, currentWorld: null, dragLen: 0, maxDrag: 0,
    };
    this.view = {
      terrain: null,
      era: ERAS.stone,
      time: 0,
      turnTeam: 0,
      moveBudget: 150,
      cheatRealtime: true,
      cheatGod: false,
      aiAim: null,
      aim: this.aim,
      selectedWeapon: null,
      sfx: { jump() {}, hit() {} },
      addText() {},
      onUnitDeath() {},
      isActiveUnit: (u) => this._isActiveUnit(u),
      drawHeldWeapon: (ctx, type, x, y, angle, scale) => this._drawWeapon(ctx, type, x, y, angle, scale),
    };
    this._bindInput();
  }

  // ------------------------------------------------------------ 生命周期
  begin(data) {
    this.mode = data.mode === "realtime" ? "realtime" : "turn";
    this.you = Number(data.you) || 0;
    // 视角统一：无论自己是哪一方，我方永远显示在左侧
    this.flip = this.you === 1;
    // 默认朝向对手（瞬移等技能在未拖动时也能看到正确方向的落点预览）
    this.aim.angle = this.flip ? -Math.PI + 0.6 : -0.6;
    this.map = data.map;
    this.room = data.room || this.room;
    this.result = null;
    this.state = null;
    this.projectiles = [];
    this.swordRain = [];
    this.skyBolts = [];
    this.swordFormation = [];
    this.formationArrays = [];
    this.fires = [];
    this.particles = [];
    this.rings = [];
    this.texts = [];
    this.chatBubbles = [];
    this.glows = [];
    this.screenFlash = 0;
    this.shake = 0;
    this.aim.active = false;
    this.aim.startWorld = null;
    this.aim.currentWorld = null;
    this.moveDir = 0;
    this.lastTurnTeam = -1;
    this.terrain = new Terrain({ ...this.map, player: [], enemies: [] });
    if (data.terrain) this.applyTerrain(data.terrain);
    this.theme = THEMES[this.map.theme] || THEMES.day;
    const settings = data.settings || data.room?.settings || this.room?.settings || {};
    this.eraId = settings.era && ERAS[settings.era] ? settings.era : this.map.era;
    this.infiniteAmmo = Boolean(settings.infiniteAmmo);
    this.unitCount = clamp(Math.round(Number(settings.unitCount) || 3), 1, 5);
    this.weaponPool = (Array.isArray(settings.weapons) && settings.weapons.length
      ? settings.weapons
      : pvpWeaponPool(this.eraId)
    ).filter((id) => WEAPONS[id]);
    if (!this.weaponPool.length) this.weaponPool = [...pvpWeaponPool(this.eraId)];
    this.view.terrain = this.terrain;
    this.view.era = ERAS[this.eraId] || ERAS.stone;
    this.selectedWeapon = this.weaponPool[0];
    this.view.selectedWeapon = this.selectedWeapon;
    this._buildUnits(data.players || []);
    this._buildWeapons();
    this._setTeamNames(data.players || []);
    this.root.hidden = false;
    document.body.classList.add("pvp-in-battle");
    this.weaponBarExpanded = false;
    this._syncWeaponBar();
    const modeLabel = document.getElementById("pvpModeLabel");
    if (modeLabel) modeLabel.textContent = this.mode === "realtime" ? "实时开火" : "回合制";
    // 只在开局用横幅提示一次，不再常驻悬浮徽标
    this._banner(this.mode === "realtime" ? "实时开火 · 开始" : "战斗开始");
    if (!this.raf) {
      this.lastTs = performance.now();
      this.raf = requestAnimationFrame((ts) => this._loop(ts));
    }
    if (data.state) this.applyState(data.state);
  }

  applyTerrain(payload) {
    if (!this.terrain || !payload?.grid) return;
    const grid = Uint8Array.from(atob(payload.grid), (c) => c.charCodeAt(0));
    const hp = payload.hp ? Uint8Array.from(atob(payload.hp), (c) => c.charCodeAt(0)) : null;
    if (grid.length === this.terrain.grid.length) this.terrain.grid.set(grid);
    if (hp && hp.length === this.terrain.hp.length) this.terrain.hp.set(hp);
    this.terrainDirty = true;
  }

  /** 战斗内聊天：在对应玩家出战族人的头顶显示气泡，超长截断 */
  showChat(msg) {
    const team = Number(msg?.team);
    if (!msg || (team !== 0 && team !== 1)) return;
    const raw = String(msg.text || "").trim();
    if (!raw) return;
    const text = raw.length > CHAT_BUBBLE_CHARS ? `${raw.slice(0, CHAT_BUBBLE_CHARS)}…` : raw;
    this.chatBubbles = this.chatBubbles.filter((b) => b.team !== team);
    this.chatBubbles.push({
      team,
      text,
      quick: Boolean(msg.quick),
      life: CHAT_BUBBLE_LIFE,
      max: CHAT_BUBBLE_LIFE,
    });
  }

  _buildUnits(players) {
    this.units.clear();
    const spawns = PVP_SPAWNS;
    for (let team = 0; team < 2; team++) {
      const player = players.find((p) => p.team === team);
      const name = player ? player.name : `玩家${team + 1}`;
      const xs = spawns[team] || spawns[0];
      for (let i = 0; i < this.unitCount; i++) {
        const x = xs[i] ?? xs[xs.length - 1] + (i - xs.length + 1) * 46 * (team ? -1 : 1);
        // 双方外观沿用单机：我方 = 玩家配色，敌方 = 野人配色（皮肤/头带/装束都不同）
        const unit = new Unit(
          this.view, team, x, 300,
          "grunt", PVP_UNIT_HP, i, `${name}·${i + 1}`,
        );
        unit.tx = unit.x;
        unit.ty = unit.y;
        // 联机血条加长，便于观察高伤害武器（诛仙阵等）打掉的血量
        unit.hpBarW = 60;
        // 我方血条始终绿色，敌方始终红色（与单机一致）
        unit.hpFriendly = team === this.you;
        this.units.set(team * this.unitCount + i, unit);
      }
    }
  }

  _setTeamNames(players) {
    // 左侧始终是自己，右侧是对手
    const me = players.find((p) => p.team === this.you);
    const opp = players.find((p) => p.team !== this.you);
    document.getElementById("pvpNameA").textContent = me ? me.name : "我方";
    document.getElementById("pvpNameB").textContent = opp ? opp.name : "对手";
  }

  _buildWeapons() {
    const host = document.getElementById("pvpWeapons");
    if (!host) return;
    host.innerHTML = "";
    this.weaponPool.forEach((id, index) => {
      const info = weaponLabel(id);
      const card = document.createElement("button");
      card.type = "button";
      card.className = "weapon-card";
      card.dataset.weapon = id;
      card.innerHTML = `${weaponIcon(id)}<span class="w-name">${info.name}</span>`
        + `<span class="w-ammo">×0</span><span class="w-key">${index + 1}</span><span class="w-cool"></span>`;
      // 长按技能卡显示详情
      let tipTimer = null;
      let startX = 0;
      let startY = 0;
      card.addEventListener("pointerdown", (e) => {
        clearTimeout(tipTimer);
        startX = e.clientX;
        startY = e.clientY;
        tipTimer = setTimeout(() => {
          this._showWeaponTip(card, id);
          card._tipJustShown = true;
          setTimeout(() => { card._tipJustShown = false; }, 700);
        }, 420);
      });
      card.addEventListener("pointermove", (e) => {
        if (!tipTimer) return;
        if (Math.hypot(e.clientX - startX, e.clientY - startY) > 10) {
          clearTimeout(tipTimer);
          tipTimer = null;
        }
      });
      ["pointerup", "pointercancel", "pointerleave"].forEach((ev) => {
        card.addEventListener(ev, () => { clearTimeout(tipTimer); tipTimer = null; });
      });
      card.addEventListener("click", () => {
        if (card._tipJustShown) { card._tipJustShown = false; return; }
        if (!this._activeUnit() || this.result) return;
        this.selectedWeapon = id;
        this.view.selectedWeapon = id;
        this.weaponBarExpanded = false;
        this._syncWeaponBar();
        this._refreshWeapons();
      });
      host.appendChild(card);
    });
    this._refreshWeapons();
  }

  _syncWeaponBar() {
    const bar = document.getElementById("pvpWeaponBar");
    if (!bar) return;
    bar.classList.toggle("collapsed", !this.weaponBarExpanded);
    bar.classList.toggle("expanded", this.weaponBarExpanded);
    if (!this.weaponBarExpanded) this._hideWeaponTip();
  }

  applyState(state) {
    if (!state) return;
    this.state = state;
    this.view.turnTeam = state.turnTeam;
    this.view.moveBudget = state.moveBudget;
    if (state.turnTeam !== this.lastTurnTeam) {
      this.lastTurnTeam = state.turnTeam;
      this.moveDir = 0;
      this.aim.active = false;
      if (this.mode === "turn" && !this.result) {
        this._banner(state.turnTeam === this.you ? "你的回合" : "对方回合", true);
      }
    }
    for (const su of state.units || []) {
      const unit = this.units.get(su.i);
      if (!unit) continue;
      if (Math.abs(unit.tx - su.x) > 90 || Math.abs(unit.ty - su.y) > 120) {
        unit.x = su.x;
        unit.y = su.y;
      }
      unit.tx = su.x;
      unit.ty = su.y;
      if (su.hp < unit.hp) unit.flash = 0.18;
      unit.hp = su.hp;
      unit.maxHp = su.maxHp;
      unit.alive = su.alive;
      unit.facing = su.facing || unit.facing;
      unit.shield = su.shield || 0;
      unit.shieldT = su.shieldT || 0;
      unit.slowT = su.slowT || 0;
      unit.slowSrc = unit.slowT > 0 ? "soulchain" : null;
      unit.poisonT = su.poisonT || 0;
      unit.regenT = su.regenT || 0;
      unit.markT = su.markT || 0;
    }
    this._applyProjectiles(state.projectiles || []);
    this._updateHud();
  }

  _applyProjectiles(list) {
    const seen = new Set();
    for (const p of list) {
      seen.add(p.i);
      let cur = this.projectiles.find((x) => x.i === p.i);
      if (!cur) {
        // 复用单机 Projectile 的绘制，保证弹道外观与单机完全一致
        cur = new Projectile({}, p.type, p.x, p.y, p.vx, p.vy, p.t);
        cur.i = p.i;
        cur.tx = p.x;
        cur.ty = p.y;
        cur.fuse = typeof p.fuse === "number" ? p.fuse : null;
        cur.age = p.age || 0;
        this.projectiles.push(cur);
      } else {
        cur.tx = p.x;
        cur.ty = p.y;
        cur.vx = p.vx;
        cur.vy = p.vy;
        if (typeof p.fuse === "number") cur.fuse = p.fuse;
        if (typeof p.age === "number") cur.age = p.age;
      }
      // 记录服务器快照点，渲染时用速度外推补足 20Hz 网络间隔
      cur.snapX = p.x;
      cur.snapY = p.y;
      cur.snapT = performance.now();
      // 降龙十八掌蓄力状态：锁定在施法者手心
      if (typeof p.o === "number" && p.o >= 0) cur.chargeHost = this.units.get(p.o) || null;
      if (typeof p.chargeT === "number") {
        cur.chargeT = p.chargeT;
        cur.chargeMax = 0.72;
      }
    }
    this.projectiles = this.projectiles.filter((p) => seen.has(p.i));
  }

  handleEvents(events) {
    for (const ev of events || []) {
      if (ev.type === "explosion") {
        if (this.terrain && ev.radius > 0) {
          this.terrain.carve(ev.x, ev.y, ev.radius * 0.8, ev.power);
          this.terrainDirty = true;
        }
        this._spawnExplosion(
          ev.x, ev.y, ev.radius || 30,
          ev.weapon || null, WEAPONS[ev.weapon]?.kind || null,
        );
        this.shake = Math.max(this.shake, Math.min(26, (ev.radius || 30) * 0.19));
      } else if (ev.type === "hit") {
        this._spawnHit(ev.x, ev.y);
      } else if (ev.type === "shot") {
        this._spawnHit(ev.x, ev.y);
        // 降龙十八掌：施法者手掌做蓄力动作
        if (ev.weapon === "dragonpalm") {
          const unit = this.units.get(ev.team * this.unitCount + ev.index);
          if (unit) { unit.castT = 0.72; unit.castMax = 0.72; }
        }
      } else if (ev.type === "dragoncharge") {
        // 蓄力完成：掌心元气爆发一圈
        this.rings.push({ x: ev.x, y: ev.y, r: 70, life: 0.35, max: 0.35, color: "rgba(255,225,150,.8)" });
        this._spawnFormationSparks(ev.x, ev.y, 18, "#ffd25e");
        this._spawnFormationSparks(ev.x, ev.y, 8, "#8affc0");
        this.shake = Math.max(this.shake, 4);
      } else if (ev.type === "damage") {
        this._pushText(ev.x, ev.y, `-${ev.amount}`, ev.team === this.you ? "#ff9f93" : "#ffe08a");
      } else if (ev.type === "block") {
        this._pushText(ev.x, ev.y, "格挡", "#ffd25e");
      } else if (ev.type === "mark") {
        this._pushText(ev.x, ev.y, "标记", "#ffd25e");
      } else if (ev.type === "markPop") {
        this._pushText(ev.x, ev.y, "破绽", "#ff8a5a");
      } else if (ev.type === "slow") {
        this._pushText(ev.x, ev.y, "减速", "#b48ce8");
      } else if (ev.type === "poison") {
        this._pushText(ev.x, ev.y, "中毒", "#8aff6a");
      } else if (ev.type === "stun") {
        this._pushText(ev.x, ev.y, "震晕", "#ffd08a");
      } else if (ev.type === "terrain") {
        this.applyTerrain(ev);
      } else if (ev.type === "swordrain") {
        this._spawnSwordRainFx(ev);
      } else if (ev.type === "swordrainHit") {
        if (this.terrain && ev.radius > 0) {
          this.terrain.damage(ev.x, ev.y, ev.radius, ev.hits || 1);
          this.terrainDirty = true;
        }
        this._spawnHit(ev.x, ev.y);
      } else if (ev.type === "skybolt") {
        this._spawnSkyBoltFx(ev);
      } else if (ev.type === "lightningStrike") {
        this._spawnExplosion(ev.x, ev.y, ev.radius * 0.4, "skylightning", "blast", "#fff8c8");
        if (this.terrain && ev.terrainR > 0) {
          this.terrain.damage(ev.x, ev.y + 2, ev.terrainR, ev.terrainHits || 1);
          this.terrainDirty = true;
        }
        this.shake = Math.max(this.shake, ev.main ? 10 : 5);
      } else if (ev.type === "formation") {
        this._spawnFormationFx(ev);
      } else if (ev.type === "formationHit") {
        // 巨剑穿透命中：粉紫剑芒（与单机 spawnParticles 一致）
        this._spawnFormationSparks(ev.x, ev.y, 8, "#ff6a9a");
      } else if (ev.type === "formationStrike") {
        // 落点特效由本地剑阵动画负责，这里补震屏与地形耐久伤害
        if (this.terrain && ev.terrainR > 0) {
          this.terrain.damage(ev.x, ev.big ? ev.y : ev.y + 6, ev.terrainR, ev.terrainHits || 1);
          this.terrainDirty = true;
        }
        this.shake = Math.max(this.shake, ev.big ? 12 : 4);
      } else if (ev.type === "poisoncloud") {
        this._spawnPoisonFx(ev);
      } else if (ev.type === "fire") {
        this.fires.push({
          x: ev.x, y: ev.y, r: ev.r || 30, life: ev.life || 1.4,
          max: ev.life || 1.4, acc: 0,
        });
      } else if (ev.type === "stonewall") {
        this._pushText(ev.x, ev.y - 30, ev.placed ? "搬山" : "落石", "#c8b8a8");
        this._spawnBurst(ev.x, ev.y, 22, "#c8b8a8");
      } else if (ev.type === "buff") {
        this._pushText(ev.x, ev.y - 40, ev.text || "增益", ev.color || "#ffd25e");
        for (let i = 0; i < 10; i++) {
          const a = Math.random() * Math.PI * 2;
          this.particles.push({
            x: ev.x, y: ev.y,
            vx: Math.cos(a) * 60, vy: Math.sin(a) * 60 - 30,
            life: 0.5, max: 0.5, size: 2.6, color: ev.color || "#ffd25e",
          });
        }
      } else if (ev.type === "teleport") {
        this._spawnBurst(ev.x, ev.y, 24, "#6fe8ff");
        this._spawnHit(ev.x, ev.y);
      } else if (ev.type === "mendAnchor") {
        this._pushText(ev.x, ev.y - 40, "补天锚定", "#a8ffd8");
      } else if (ev.type === "mendRewind") {
        this._banner("补天回溯");
        this.rings.push({ x: ev.x, y: ev.y, r: 280, life: 0.6, max: 0.6, color: "#a8ffd8" });
      } else if (ev.type === "death") {
        this._pushText(ev.x, ev.y - 70, "倒下", "#ffb3b3");
        this._spawnBurst(ev.x, ev.y - 20, 18, "#ffb3b3");
      } else if (ev.type === "turn") {
        this.aim.active = false;
        this.aim.startWorld = null;
        this.aim.currentWorld = null;
        this.moveDir = 0;
      } else if (ev.type === "skip") {
        this._banner(ev.team === this.you ? "超时，本回合空过" : "对方超时");
      } else if (ev.type === "overtime") {
        this._banner("进入加时");
      } else if (ev.type === "switch") {
        this._pushText(ev.x, ev.y - 70, "切换", "#8fe6ff");
      } else if (ev.type === "wind") {
        this._toast(`风向变化：${ev.wind > 0 ? "→" : "←"} ${Math.abs(ev.wind).toFixed(1)}`);
      }
    }
  }

  setResult(result) {
    this.result = result;
    this.aim.active = false;
    this.moveDir = 0;
    this.handlers.input?.(0);
    if (result && result.winner >= 0) {
      this._banner(result.winner === this.you ? "胜利" : "失败");
    } else {
      this._banner("平局");
    }
  }

  dispose() {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = null;
    this.root.hidden = true;
    document.body.classList.remove("pvp-in-battle");
  }

  setRoom(room) {
    this.room = room;
  }

  // ------------------------------------------------------------ 输入
  _bindInput() {
    const canvas = this.canvas;
    canvas.addEventListener("pointerdown", (e) => {
      if (!this._canAct()) return;
      e.preventDefault();
      canvas.setPointerCapture?.(e.pointerId);
      const p = this._canvasPoint(e);
      this.aim.active = true;
      this.aim.startWorld = p;
      this.aim.currentWorld = p;
      this.aim.dragLen = 0;
      this.aim.maxDrag = 0;
      this.aim.power = 0.1;
      // 拖动瞄准时自动收起武器栏，避免遮挡弹道（与单机一致）
      if (this.weaponBarExpanded) {
        this.weaponBarExpanded = false;
        this._syncWeaponBar();
      }
      document.getElementById("pvpWeaponBar")?.classList.add("aiming");
    });
    canvas.addEventListener("pointermove", (e) => {
      if (!this.aim.active) return;
      e.preventDefault();
      const u = this._activeUnit();
      if (!u) return;
      const p = this._canvasPoint(e);
      this.aim.currentWorld = p;
      const dx = p.x - this.aim.startWorld.x;
      const dy = p.y - this.aim.startWorld.y;
      const len = Math.hypot(dx, dy);
      this.aim.dragLen = len;
      this.aim.maxDrag = Math.max(this.aim.maxDrag, len);
      if (len >= 32) {
        const raw = Math.atan2(dy, dx);
        let delta = raw - this.aim.angle;
        while (delta > Math.PI) delta -= Math.PI * 2;
        while (delta < -Math.PI) delta += Math.PI * 2;
        this.aim.angle += delta * 0.22;
      }
      this.aim.power = clamp((len - 58) / 470, 0.1, 1);
      u.facing = Math.cos(this.aim.angle) >= 0 ? 1 : -1;
    });
    const release = (e) => {
      if (!this.aim.active) return;
      e.preventDefault();
      const tapWorld = this.aim.startWorld;
      const tap = this.aim.maxDrag < 40;
      const angle = this.aim.angle;
      const power = this.aim.power;
      this.aim.active = false;
      this.aim.startWorld = null;
      this.aim.currentWorld = null;
      this.aim.dragLen = 0;
      this.aim.maxDrag = 0;
      document.getElementById("pvpWeaponBar")?.classList.remove("aiming");
      if (tap) {
        const mate = this._teammateAt(tapWorld);
        if (mate) {
          this._requestSwitch(mate.index);
          return;
        }
        toast("按住朝射击方向拖远一点，松手发射");
        return;
      }
      this.handlers.fire?.(this.selectedWeapon, angle, power);
    };
    canvas.addEventListener("pointerup", release);
    canvas.addEventListener("pointercancel", () => {
      this.aim.active = false;
      this.aim.startWorld = null;
      this.aim.currentWorld = null;
      document.getElementById("pvpWeaponBar")?.classList.remove("aiming");
    });
    canvas.addEventListener("contextmenu", (e) => e.preventDefault());

    const pad = this.root.querySelector(".touch-pad");
    pad.querySelectorAll("[data-move]").forEach((btn) => {
      const raw = btn.dataset.move === "left" ? -1 : 1;
      const set = (on) => {
        // 画面镜像后，屏幕上的左右要与实际移动方向一致
        const dir = raw * (this.flip ? -1 : 1);
        if (!on) {
          if (this.moveDir === dir) this._sendMove(0);
          return;
        }
        if (!this._canAct()) return;
        this._sendMove(dir);
      };
      btn.addEventListener("pointerdown", (e) => { e.preventDefault(); set(true); });
      btn.addEventListener("pointerup", () => set(false));
      btn.addEventListener("pointerleave", () => set(false));
      btn.addEventListener("pointercancel", () => set(false));
    });
    document.getElementById("pvpWeaponToggle")?.addEventListener("click", () => {
      this.weaponBarExpanded = !this.weaponBarExpanded;
      this._syncWeaponBar();
    });
    document.getElementById("pvpJump").addEventListener("pointerdown", (e) => {
      e.preventDefault();
      if (this._canAct()) this.handlers.jump?.();
    });
    document.getElementById("pvpLeaveBtn").addEventListener("click", () => {
      if (window.confirm("确定退出对局？退出会判负。")) this.handlers.leave?.();
    });

    window.addEventListener("keydown", (e) => {
      if (this.root.hidden) return;
      const typing = ["INPUT", "TEXTAREA"].includes(e.target?.tagName);
      if (typing) return;
      if (["a", "arrowleft"].includes(e.key.toLowerCase())) this._sendMove(this.flip ? 1 : -1);
      else if (["d", "arrowright"].includes(e.key.toLowerCase())) this._sendMove(this.flip ? -1 : 1);
      else if (["w", "arrowup", " "].includes(e.key.toLowerCase())) {
        if (this._canAct()) this.handlers.jump?.();
      } else if (e.key.toLowerCase() === "q") {
        this._requestSwitch();
      } else {
        const n = Number(e.key);
        if (n >= 1 && n <= 9) {
          const ids = this.weaponPool;
          if (ids[n - 1]) {
            this.selectedWeapon = ids[n - 1];
            this.view.selectedWeapon = this.selectedWeapon;
            this.weaponBarExpanded = false;
            this._syncWeaponBar();
            this._refreshWeapons();
          }
        }
      }
    });
    window.addEventListener("keyup", (e) => {
      if (this.root.hidden) return;
      if (["INPUT", "TEXTAREA"].includes(e.target?.tagName)) return;
      if (["a", "arrowleft", "d", "arrowright"].includes(e.key.toLowerCase())) this._sendMove(0);
    });
  }

  _sendMove(dir) {
    if (this.moveDir === dir) return;
    this.moveDir = dir;
    this.handlers.input?.(dir);
  }

  _canAct() {
    if (!this.state || this.result) return false;
    if (this.mode === "turn") {
      return this.state.phase === "aim" && this.state.turnTeam === this.you;
    }
    return this.state.phase === "live";
  }

  /** 切换出战族人：可由按钮、Q 键或点击队友触发；不满足条件时给出提示 */
  _requestSwitch(index = null) {
    if (!this.state || this.result) return;
    if (this.mode === "turn" && (this.state.phase !== "aim" || this.state.turnTeam !== this.you)) {
      return this._toast("还没轮到你");
    }
    if (this.mode === "realtime" && this.state.phase !== "live") return;
    if (this.mode === "realtime" && (this.state.switchCd?.[this.you] || 0) > 0) {
      return this._toast("切换冷却中");
    }
    this.handlers.switchUnit?.(Number.isInteger(index) ? index : null);
  }

  /** 画布轻点时查找可切换的队友（与单机一致） */
  _teammateAt(p) {
    if (!p || !this.state) return null;
    const activeIdx = this.state.active?.[this.you] ?? 0;
    for (const u of this.units.values()) {
      if (u.team !== this.you || !u.alive || u.index === activeIdx) continue;
      if (Math.hypot(u.x - p.x, u.y - 30 - p.y) < 60) return u;
    }
    return null;
  }

  _activeUnit() {
    if (!this.state) return this.units.get(this.you * this.unitCount) || null;
    const idx = this.state.active?.[this.you] ?? 0;
    return this.units.get(this.you * this.unitCount + idx) || null;
  }

  _activeUnitForTeam(team) {
    if (!this.state) return null;
    const idx = this.state.active?.[team] ?? 0;
    return this.units.get(team * this.unitCount + idx) || null;
  }

  _isActiveUnit(u) {
    if (!this.state || this.result) return false;
    const idx = this.state.active?.[u.team];
    if (idx !== u.index) return false;
    if (this.mode === "realtime") return true;
    return u.team === this.state.turnTeam;
  }

  _canvasPoint(e) {
    const rect = this.canvas.getBoundingClientRect();
    const screenX = ((e.clientX - rect.left) / rect.width) * W;
    // 敌方视角时画面镜像，指针坐标需要换算回世界坐标
    return {
      x: this.flip ? W - screenX : screenX,
      y: ((e.clientY - rect.top) / rect.height) * H,
    };
  }

  _drawWeapon(ctx, type, x, y, angle, scale) {
    drawHeldWeapon(ctx, type, x, y, angle, scale);
  }

  // ------------------------------------------------------------ HUD
  _updateHud() {
    const s = this.state;
    if (!s) return;
    const timer = document.getElementById("pvpTimer");
    const modeLabel = document.getElementById("pvpModeLabel");
    const turnNo = document.getElementById("pvpTurnNo");
    if (this.mode === "turn") {
      timer.textContent = s.turnLeft < 0 ? "不限时" : `${Math.max(0, Math.ceil(s.turnLeft))}s`;
      if (s.phase === "flying") modeLabel.textContent = "弹道结算";
      else if (s.phase === "over") modeLabel.textContent = "对局结束";
      else modeLabel.textContent = s.turnTeam === this.you ? "你的回合" : "对方回合";
      turnNo.parentElement.hidden = false;
      turnNo.textContent = s.turnNo || 1;
    } else {
      const left = Math.max(0, Math.ceil(s.turnLeft));
      timer.textContent = `${String(Math.floor(left / 60)).padStart(2, "0")}:${String(left % 60).padStart(2, "0")}`;
      modeLabel.textContent = s.phase === "live" ? "实时对战" : "对局结束";
      turnNo.parentElement.hidden = true;
    }
    const windArrow = document.getElementById("pvpWindArrow");
    const windVal = document.getElementById("pvpWindVal");
    if (windArrow) windArrow.style.transform = `rotate(${s.wind > 0 ? 90 : s.wind < 0 ? -90 : 0}deg)`;
    if (windVal) windVal.textContent = Math.abs(s.wind).toFixed(1);

    // 族人名字与血量绘制在各自头顶，中上方不再重复显示信息
    this._refreshWeapons();
  }

  _refreshWeapons() {
    const host = document.getElementById("pvpWeapons");
    if (!host) return;
    const active = this._activeUnit();
    const s = this.state;
    const su = s && active ? s.units.find((u) => u.i === active.team * this.unitCount + active.index) : null;
    host.querySelectorAll("[data-weapon]").forEach((card) => {
      const id = card.dataset.weapon;
      const ammoEl = card.querySelector(".w-ammo");
      const coolEl = card.querySelector(".w-cool");
      const ammo = su?.ammo?.[id] ?? 0;
      const cd = su?.cooldown?.[id] || 0;
      const lock = Math.max(0, (su?.turnLock?.[id] || 0) - (s?.turnNo || 1));
      if (ammoEl) {
        ammoEl.textContent = lock > 0 ? `${lock}回合` : cd > 0 ? `${Math.ceil(cd)}s` : (this.infiniteAmmo || ammo >= 9999 ? "∞" : `×${ammo}`);
      }
      card.classList.toggle("selected", id === this.selectedWeapon);
      card.classList.toggle("empty", (!this.infiniteAmmo && ammo <= 0 && ammo < 9999) || cd > 0 || lock > 0);
      if (coolEl) coolEl.style.display = cd > 0 || lock > 0 ? "block" : "none";
    });
    const icon = document.getElementById("pvpWtIcon");
    if (icon && this._wtIconId !== this.selectedWeapon) {
      icon.innerHTML = weaponIcon(this.selectedWeapon);
      this._wtIconId = this.selectedWeapon;
    }
    const ammoTag = document.getElementById("pvpWtAmmo");
    if (ammoTag) {
      const n = su?.ammo?.[this.selectedWeapon] ?? 0;
      ammoTag.textContent = su ? (this.infiniteAmmo || n >= 9999 ? "∞" : String(n)) : "";
    }
    const selAmmo = su?.ammo?.[this.selectedWeapon] ?? 0;
    const selCd = su?.cooldown?.[this.selectedWeapon] || 0;
    const selLock = Math.max(0, (su?.turnLock?.[this.selectedWeapon] || 0) - (s?.turnNo || 1));
    document.getElementById("pvpWeaponToggle")?.classList.toggle(
      "empty",
      (!this.infiniteAmmo && selAmmo <= 0 && selAmmo < 9999) || selCd > 0 || selLock > 0
    );
  }

  /** 长按技能卡：显示技能详情 */
  _showWeaponTip(card, id) {
    const w = WEAPONS[id];
    const tip = document.getElementById("pvpWeaponTooltip");
    if (!w || !tip) return;
    const meta = [`伤害 ${w.damage}`];
    if (w.blast) meta.push(`范围 ${w.blast}`);
    tip.innerHTML = `<strong>${w.name}</strong>`
      + `<span class="wt-meta">${meta.join(" · ")}</span>`
      + `<span class="wt-desc">${w.desc || ""}</span>`;
    tip.classList.add("show");
    const rect = card.getBoundingClientRect();
    const tw = tip.offsetWidth;
    const th = tip.offsetHeight;
    const left = clamp(rect.left + rect.width / 2 - tw / 2, 8, window.innerWidth - tw - 8);
    let top = rect.top - th - 8;
    if (top < 8) top = rect.bottom + 8;
    tip.style.left = `${left}px`;
    tip.style.top = `${top}px`;
    clearTimeout(this._weaponTipHideTimer);
    this._weaponTipHideTimer = setTimeout(() => this._hideWeaponTip(), 2800);
  }

  _hideWeaponTip() {
    clearTimeout(this._weaponTipHideTimer);
    document.getElementById("pvpWeaponTooltip")?.classList.remove("show");
  }

  _banner(text, compact = false) {
    const el = document.getElementById("pvpBanner");
    if (!el) return;
    const txt = document.getElementById("pvpBannerText");
    if (txt) txt.textContent = text;
    el.classList.toggle("compact", compact);
    el.classList.add("show");
    clearTimeout(this.bannerTimer);
    this.bannerTimer = setTimeout(() => el.classList.remove("show"), 1500);
  }

  _toast(text) {
    toast(text);
  }

  // ------------------------------------------------------------ 渲染
  _loop(ts) {
    const dt = Math.min(0.05, Math.max(0, (ts - this.lastTs) / 1000));
    this.lastTs = ts;
    this.time += dt;
    this.view.time = this.time;
    for (const unit of this.units.values()) {
      unit.x += (unit.tx - unit.x) * Math.min(1, dt * 16);
      unit.y += (unit.ty - unit.y) * Math.min(1, dt * 16);
      unit.flash = Math.max(0, (unit.flash || 0) - dt);
      if (unit.castT > 0) unit.castT = Math.max(0, unit.castT - dt);
      unit.walkPhase += Math.abs(unit.x - unit.tx) > 2 ? dt * 8 : 0;
      unit.hoverH = this.eraId === "cultivation"
        ? 8 + Math.sin(this.time * 2 + unit.index) * 3
        : 0;
    }
    for (const p of this.projectiles) {
      // 蓄力中：不做快照外推，锁定在施法者手心
      if (p.chargeT > 0) {
        p.age += dt;
        if (p.chargeHost) {
          p.x += (p.snapX - p.x) * Math.min(1, dt * 20);
          p.y += (p.snapY - p.y) * Math.min(1, dt * 20);
        }
        continue;
      }
      // 以最近快照为锚点做短时外推，避免 20Hz 状态包造成弹道跳动
      const age = Math.min(0.12, (performance.now() - (p.snapT || performance.now())) / 1000);
      const ex = (p.snapX ?? p.x) + (p.vx || 0) * age;
      const ey = (p.snapY ?? p.y) + (p.vy || 0) * age;
      const k = Math.min(1, dt * 20);
      p.x += (ex - p.x) * k;
      p.y += (ey - p.y) * k;
      p.rotation = Math.atan2(p.vy || 0, p.vx || 0);
      p.age += dt;
      if (typeof p.fuse === "number") p.fuse = Math.max(0, p.fuse - dt);
      p.trail.push({ x: p.x, y: p.y });
      if (p.trail.length > (p.kind === "laser" ? 8 : 16)) p.trail.shift();
    }
    this._updateSwordRainFx(dt);
    this._updateSkyBoltFx(dt);
    this._updateFormationFx(dt);
    this._updateFireFx(dt);
    this._updateEffects(dt);
    for (const b of this.chatBubbles) b.life -= dt;
    this.chatBubbles = this.chatBubbles.filter((b) => b.life > 0);
    if (this.terrainDirty && this.terrain) {
      this.terrain.redraw(this.theme);
      this.terrainDirty = false;
    }
    this._draw();
    this.raf = requestAnimationFrame((next) => this._loop(next));
  }

  _draw() {
    const ctx = this.ctx;
    const theme = this.theme || THEMES.day;
    ctx.save();
    if (this.shake > 0.2) {
      ctx.translate((Math.random() - 0.5) * this.shake, (Math.random() - 0.5) * this.shake);
      this.shake *= 0.9;
    }
    // 我方永远在左侧：2 号位玩家把整个世界水平镜像
    if (this.flip) {
      ctx.translate(W, 0);
      ctx.scale(-1, 1);
    }
    const sky = ctx.createLinearGradient(0, 0, 0, H);
    const colors = theme.sky || ["#1b2230", "#0d1118"];
    colors.forEach((color, i) => sky.addColorStop(colors.length === 1 ? 0 : i / (colors.length - 1), color));
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, W, H);
    // 远山剪影
    this._ridge(ctx, H * 0.58, theme.far || "#2b2433", 40);
    this._ridge(ctx, H * 0.66, theme.mid || "#211b28", 58);
    this._ridge(ctx, H * 0.75, theme.near || "#17131c", 76);
    if (this.terrain) {
      if (this.terrain.canvas) ctx.drawImage(this.terrain.canvas, 0, 0);
      this.terrain.drawPlatforms(ctx, theme);
    }
    // 单位（Unit.draw 对敌方单位使用 aiAim 表现瞄准，这里补上本端瞄准信息）
    const units = [...this.units.values()].sort((a, b) => (a.y - b.y));
    for (const unit of units) {
      const active = this._isActiveUnit(unit);
      unit.aiAim = active && unit.team === 1 && this.aim.active
        ? { angle: this.aim.angle, weapon: { id: this.selectedWeapon } }
        : null;
      try { unit.draw(ctx, this.view); } catch { /* 单个单位绘制失败不影响整局 */ }
      // 状态光环（护盾 / 中毒 / 回春）
      if (unit.alive && unit.shield > 0) {
        ctx.save();
        ctx.strokeStyle = "rgba(255,210,94,.65)";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.ellipse(unit.x, unit.y - 34, 24, 34, 0, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }
      if (unit.alive && unit.poisonT > 0) {
        ctx.save();
        ctx.globalCompositeOperation = "lighter";
        ctx.fillStyle = "rgba(138,255,106,.18)";
        ctx.beginPath();
        ctx.arc(unit.x, unit.y - 34, 26, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
      if (unit.alive && unit.regenT > 0) {
        ctx.save();
        ctx.globalCompositeOperation = "lighter";
        ctx.fillStyle = "rgba(106,255,168,.2)";
        ctx.beginPath();
        ctx.arc(unit.x, unit.y - 34, 22, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
    }
    // 火焰残留
    this._drawFireFx(ctx);
    // 弹道（直接复用单机 Projectile.draw，外观完全一致）
    for (const p of this.projectiles) {
      try { p.draw(ctx); } catch { /* 单个弹道绘制异常不影响整局 */ }
    }
    // 修仙神通特效
    this._drawSwordRainFx(ctx);
    this._drawSkyBoltFx(ctx);
    this._drawFormationFx(ctx);
    // 瞄准预览与力度轮盘（与单机一致：拖动时显示；瞬移常驻落点预览）
    const teleportAim = WEAPONS[this.selectedWeapon]?.buffType === "teleport";
    if (this._canAct() && (this.aim.active || teleportAim)) this._drawPlayerAim(ctx);
    this._drawGlows(ctx);
    // 粒子（与单机一致：烟雾先画，火光/火星使用加色混合）
    const ordered = this.particles.slice().sort((a, b) => (a.kind === "smoke" ? 0 : 1) - (b.kind === "smoke" ? 0 : 1));
    for (const pt of ordered) {
      const maxLife = pt.maxLife || pt.max;
      const a = clamp(pt.life / maxLife, 0, 1);
      ctx.globalAlpha = a;
      if (pt.kind === "smoke") {
        ctx.fillStyle = pt.color;
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, pt.size * (2 - a), 0, Math.PI * 2);
        ctx.fill();
      } else if (pt.kind === "fire") {
        ctx.globalCompositeOperation = "lighter";
        const r = pt.size * (0.45 + a * 0.85);
        ctx.globalAlpha = a * 0.35;
        ctx.fillStyle = "#ff7a2a";
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, r * 1.7, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = a;
        ctx.fillStyle = pt.color;
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = a * 0.9;
        ctx.fillStyle = "#fff4c8";
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, r * 0.42, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalCompositeOperation = "source-over";
      } else if (pt.kind === "spark") {
        ctx.globalCompositeOperation = "lighter";
        ctx.fillStyle = pt.color;
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, Math.max(0.8, pt.size * a), 0, Math.PI * 2);
        ctx.fill();
        ctx.globalCompositeOperation = "source-over";
      } else if (pt.kind === "gas") {
        ctx.globalCompositeOperation = "lighter";
        const r = pt.size * (1.7 - a * 0.7);
        const gg = ctx.createRadialGradient(pt.x, pt.y, 0, pt.x, pt.y, r);
        gg.addColorStop(0, "rgba(138,255,106,.16)");
        gg.addColorStop(0.6, "rgba(110,220,90,.10)");
        gg.addColorStop(1, "rgba(90,180,70,0)");
        ctx.fillStyle = gg;
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, r, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalCompositeOperation = "source-over";
      } else if (pt.kind === "chain") {
        ctx.strokeStyle = pt.color;
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        ctx.ellipse(pt.x, pt.y, Math.max(1.5, pt.size), Math.max(1, pt.size * 0.62), 0, 0, Math.PI * 2);
        ctx.stroke();
      } else if (pt.kind === "dirt") {
        ctx.fillStyle = pt.color;
        ctx.fillRect(pt.x, pt.y, pt.size, pt.size);
      } else {
        ctx.fillStyle = pt.color;
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, pt.size * (0.6 + a * 0.6), 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;
    for (const ring of this.rings) {
      const t = 1 - ring.life / ring.max;
      if (ring.r1 !== undefined) {
        // 单机 explode 的双层冲击波：从 r0 扩散到 r1，透明度随进度衰减
        const radius = ring.r0 + (ring.r1 - ring.r0) * t;
        ctx.globalAlpha = Math.max(0, (1 - t) * 0.7);
        ctx.strokeStyle = ring.color;
        ctx.lineWidth = 3 * (1 - t) + 1;
        ctx.beginPath();
        ctx.arc(ring.x, ring.y, radius, 0, Math.PI * 2);
        ctx.stroke();
        continue;
      }
      ctx.globalAlpha = Math.max(0, ring.life / ring.max) * 0.8;
      ctx.strokeStyle = ring.color;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.arc(ring.x, ring.y, ring.r * (0.2 + t * 1.4), 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    if (this.screenFlash > 0.004) {
      ctx.save();
      ctx.globalCompositeOperation = "lighter";
      ctx.globalAlpha = this.screenFlash;
      ctx.fillStyle = this.flashColor;
      ctx.fillRect(0, 0, W, H);
      ctx.restore();
    }
    // 诛仙阵阵图置于最上层，盖住单位与粒子特效
    this._drawFormationArrays(ctx);
    ctx.restore();
    // 对话气泡：画在人物头顶，不参与镜像，保证文字方向正确
    this._drawChatBubbles(ctx);
    // 文字不参与镜像，避免倒着显示
    ctx.save();
    for (const t of this.texts) {
      ctx.globalAlpha = Math.max(0, t.life / t.max);
      ctx.fillStyle = t.color;
      ctx.font = "bold 17px " + (getComputedStyle(document.body).fontFamily || "sans-serif");
      ctx.textAlign = "center";
      const tx = this.flip ? W - t.x : t.x;
      ctx.fillText(t.text, tx, t.y - (1 - t.life / t.max) * 26);
    }
    ctx.globalAlpha = 1;
    ctx.restore();
  }

  _ridge(ctx, baseY, color, amp) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(0, H);
    ctx.lineTo(0, baseY);
    const step = W / 7;
    for (let i = 0; i <= 7; i++) {
      const y = baseY - Math.sin(i * 1.7 + 0.6) * amp - Math.cos(i * 0.8) * amp * 0.4;
      ctx.lineTo(i * step, y);
    }
    ctx.lineTo(W, H);
    ctx.closePath();
    ctx.fill();
  }

  /** 镜像画布下的文字需要再翻一次，保证方向正确 */
  _txt(ctx, text, x, y) {
    if (this.flip) {
      ctx.save();
      ctx.translate(x, y);
      ctx.scale(-1, 1);
      ctx.fillText(text, 0, 0);
      ctx.restore();
    } else {
      ctx.fillText(text, x, y);
    }
  }

  /** 聊天气泡：画在人物头顶（屏幕坐标，不随镜头镜像） */
  _drawChatBubbles(ctx) {
    if (!this.chatBubbles.length) return;
    const family = getComputedStyle(document.body).fontFamily || "sans-serif";
    for (const b of this.chatBubbles) {
      const unit = this._activeUnitForTeam(b.team);
      if (!unit || !unit.alive) continue;
      const alpha = Math.min(1, b.life / 0.6);
      const x = clamp(this.flip ? W - unit.x : unit.x, 8, W - 8);
      const y = clamp(unit.y - 94, 40, H - 20);
      this._drawChatBubble(ctx, x, y, b, family, alpha);
    }
  }

  _drawChatBubble(ctx, x, y, bubble, family, alpha) {
    const textFont = `700 14px ${family}`;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.font = textFont;
    const textW = ctx.measureText(bubble.text).width;
    const tagW = bubble.quick ? 36 : 0;
    const w = Math.min(W - 16, Math.max(64, textW + 20 + tagW));
    const h = 28;
    const left = clamp(x - w / 2, 8, W - w - 8);
    const top = y - h;
    this._roundRect(ctx, left, top, w, h, 9);
    ctx.fillStyle = "rgba(10, 12, 17, 0.92)";
    ctx.fill();
    ctx.strokeStyle = bubble.quick ? "rgba(255, 210, 122, 0.55)" : "rgba(255, 255, 255, 0.2)";
    ctx.lineWidth = 1.2;
    ctx.stroke();
    const tailX = clamp(x, left + 10, left + w - 10);
    ctx.beginPath();
    ctx.moveTo(tailX - 5, top + h - 0.5);
    ctx.lineTo(tailX + 5, top + h - 0.5);
    ctx.lineTo(tailX, top + h + 7);
    ctx.closePath();
    ctx.fillStyle = "rgba(10, 12, 17, 0.92)";
    ctx.fill();
    let cx = left + 10;
    if (bubble.quick) {
      this._roundRect(ctx, cx, top + 8, 30, 12, 4);
      ctx.fillStyle = "rgba(255, 210, 122, 0.22)";
      ctx.fill();
      ctx.fillStyle = "#ffd27a";
      ctx.font = `700 10px ${family}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("语音", cx + 15, top + 14);
      cx += tagW;
    }
    ctx.fillStyle = "#f5f1e6";
    ctx.font = textFont;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(bubble.text, cx, top + h / 2 + 0.5);
    ctx.restore();
  }

  _roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  /** 瞄准辅助线 + 力度轮盘（与单机 _drawPlayerAim 完全一致） */
  _drawPlayerAim(ctx) {
    const u = this._activeUnit();
    if (!u || !u.alive) return;
    const w = WEAPONS[this.selectedWeapon];
    if (!w) return;
    const su = this.state?.units?.find((x) => x.i === u.team * this.unitCount + u.index);
    const ammo = su?.ammo?.[this.selectedWeapon];
    if (typeof ammo === "number" && ammo <= 0) return;
    const isTeleport = w.buffType === "teleport";
    const ox = u.x;
    const oy = u.y - 44;
    const pts = isTeleport ? [] : this._previewPath(ox, oy, this.aim.angle, this.aim.power, w, this.you);
    ctx.save();
    if (isTeleport) {
      // 瞬移：虚线与落点标记，角度定方向、力度定距离
      const target = teleportLanding(u.x, this.aim.angle, this.aim.power, this.terrain, W);
      if (target) {
        ctx.strokeStyle = "#6fe8ff";
        ctx.globalAlpha = 0.8;
        ctx.lineWidth = 2;
        ctx.setLineDash([7, 6]);
        ctx.beginPath();
        ctx.moveTo(u.x, u.y - 44);
        ctx.lineTo(target.x, target.y - 24);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = 0.9;
        ctx.beginPath();
        ctx.arc(target.x, target.y - 24, 15, 0, Math.PI * 2);
        ctx.stroke();
        ctx.globalAlpha = 0.55;
        ctx.beginPath();
        ctx.arc(target.x, target.y - 24, 5, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = 0.95;
        ctx.fillStyle = "#bff6ff";
        ctx.font = '700 11px "PingFang SC", "Microsoft YaHei", sans-serif';
        ctx.textAlign = "center";
        this._txt(ctx, "瞬移落点", target.x, target.y - 46);
      }
    } else {
    // 引导线 + 强调点，手机上也能看清落点
    ctx.strokeStyle = w.color || "#ffd27c";
    ctx.globalAlpha = 0.26;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    pts.forEach((p, i) => {
      if (i === 0) ctx.moveTo(p.x, p.y);
      else ctx.lineTo(p.x, p.y);
    });
    ctx.stroke();
    ctx.fillStyle = w.color || "#ffd27c";
    for (let i = 3; i < pts.length; i += 4) {
      const f = i / pts.length;
      ctx.globalAlpha = 0.45 + 0.5 * (1 - f);
      ctx.beginPath();
      ctx.arc(pts[i].x, pts[i].y, i === 3 ? 4.5 : 3.4, 0, Math.PI * 2);
      ctx.fill();
    }
    const end = pts[pts.length - 1];
    if (end) {
      ctx.globalAlpha = 0.75;
      ctx.strokeStyle = w.color || "#ffd27c";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(end.x, end.y, 10, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(end.x - 14, end.y);
      ctx.lineTo(end.x - 6, end.y);
      ctx.moveTo(end.x + 6, end.y);
      ctx.lineTo(end.x + 14, end.y);
      ctx.moveTo(end.x, end.y - 14);
      ctx.lineTo(end.x, end.y - 6);
      ctx.moveTo(end.x, end.y + 6);
      ctx.lineTo(end.x, end.y + 14);
      ctx.stroke();
    }
    }
    // 力度条
    const bw = 54;
    const bx = u.x - bw / 2;
    const by = u.y - 116;
    ctx.globalAlpha = 0.85;
    ctx.fillStyle = "rgba(8,10,14,.65)";
    ctx.fillRect(bx - 1, by - 1, bw + 2, 7);
    ctx.fillStyle = this.aim.power > 0.82 ? "#ff8a5a" : "#ffd27c";
    ctx.fillRect(bx, by, bw * this.aim.power, 5);

    // 虚拟摇杆：显示在按下点，拖动方向就是射击方向
    const j = this.aim.startWorld;
    const c = this.aim.currentWorld;
    if (j && c) {
      const dx = c.x - j.x;
      const dy = c.y - j.y;
      const len = Math.hypot(dx, dy);
      const ring = 160;
      const dirX = len > 0.001 ? dx / len : 1;
      const dirY = len > 0.001 ? dy / len : 0;
      const knobR = Math.max(30, ring * this.aim.power);
      const kx = j.x + dirX * knobR;
      const ky = j.y + dirY * knobR;
      ctx.save();
      ctx.globalAlpha = 0.42;
      ctx.fillStyle = "rgba(8, 10, 14, 0.55)";
      ctx.beginPath();
      ctx.arc(j.x, j.y, ring + 8, 0, Math.PI * 2);
      ctx.fill();
      ctx.globalAlpha = 0.65;
      ctx.strokeStyle = "rgba(255, 215, 140, 0.45)";
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(j.x, j.y, ring, 0, Math.PI * 2);
      ctx.stroke();
      // 力度弧
      ctx.globalAlpha = 0.95;
      ctx.strokeStyle = this.aim.power > 0.82 ? "#ff8a5a" : "#ffd27c";
      ctx.lineWidth = 5;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.arc(j.x, j.y, ring, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * this.aim.power);
      ctx.stroke();
      // 十二方向刻度
      ctx.globalAlpha = 0.34;
      ctx.strokeStyle = "#ffe0ad";
      ctx.lineWidth = 1.6;
      for (let i = 0; i < 12; i++) {
        const a = (i / 12) * Math.PI * 2;
        const inner = i % 3 === 0 ? ring - 10 : ring - 6;
        ctx.beginPath();
        ctx.moveTo(j.x + Math.cos(a) * inner, j.y + Math.sin(a) * inner);
        ctx.lineTo(j.x + Math.cos(a) * ring, j.y + Math.sin(a) * ring);
        ctx.stroke();
      }
      ctx.globalAlpha = 0.7;
      ctx.strokeStyle = w.color || "#ffd27c";
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(j.x, j.y);
      ctx.lineTo(kx, ky);
      ctx.stroke();
      if (len > ring) {
        ctx.globalAlpha = 0.42;
        ctx.fillStyle = "#ffe0ad";
        ctx.beginPath();
        ctx.arc(c.x, c.y, 5, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 0.96;
      const knob = ctx.createRadialGradient(kx - 5, ky - 5, 2, kx, ky, 23);
      knob.addColorStop(0, "#fff3cf");
      knob.addColorStop(1, "#e9a53c");
      ctx.fillStyle = knob;
      ctx.beginPath();
      ctx.arc(kx, ky, 23, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "rgba(80, 50, 20, 0.7)";
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.globalAlpha = 0.94;
      ctx.fillStyle = "#ffe0ad";
      ctx.font = '700 12px "PingFang SC", "Microsoft YaHei", sans-serif';
      ctx.textAlign = "center";
      const deg = ((this.aim.angle * 180) / Math.PI).toFixed(0);
      this._txt(ctx, `${deg}° · 力度 ${Math.round(this.aim.power * 100)}%`, j.x, Math.min(j.y + ring + 20, H - 12));
      ctx.restore();
    }
    ctx.restore();
  }

  /** 与单机 _previewPath 一致：含风、重力、地形与敌人碰撞 */
  _previewPath(sx, sy, angle, power, weapon, team) {
    const speed = weapon.speed * (0.5 + 0.5 * power);
    let vx = Math.cos(angle) * speed;
    let vy = Math.sin(angle) * speed;
    let x = sx;
    let y = sy;
    const pts = [];
    const dt = 1 / 45;
    const maxT = weapon.id === "spike" ? 1.3 : 3;
    const wind = this.state?.wind || 0;
    const list = [...this.units.values()];
    for (let t = 0; t < maxT; t += dt) {
      vx += wind * 27 * dt;
      vy += weapon.gravity * dt;
      x += vx * dt;
      y += vy * dt;
      pts.push({ x, y });
      if (x < -40 || x > W + 40 || y > H + 40) break;
      if (this.terrain && this.terrain.circleHit(x, y, 3)) break;
      const hit = list.some((u) => {
        if (!u.alive || u.team === team) return false;
        const dx = x - u.x;
        const dy = y - (u.y - 28);
        return dx * dx + dy * dy < 22 * 22;
      });
      if (hit) break;
    }
    return pts;
  }

  // ------------------------------------------------------------ 修仙神通视觉（服务端只下行判定，视觉本地复刻）
  _spawnSwordRainFx(ev) {
    const srcX = ev.srcX;
    const srcY = ev.srcY;
    const count = 15;
    const G = 1400;
    for (let i = 0; i < count; i++) {
      const tx = ev.x + (Math.random() - 0.5) * 240;
      const ty = ev.y + (Math.random() - 0.5) * 100;
      const flightTime = 1.2 + (i / count) * 0.8 + Math.random() * 0.2;
      this.swordRain.push({
        x: srcX, y: srcY,
        vx: (tx - srcX) / flightTime,
        vy: (ty - srcY - 0.5 * G * flightTime * flightTime) / flightTime,
        delay: i * 0.08 + Math.random() * 0.05,
        age: 0, stuck: false, stuckT: 0, angle: 0,
      });
    }
    this.rings.push({ x: srcX, y: srcY, r: 100, life: 0.35, max: 0.35, color: "#ffd25e" });
  }

  _updateSwordRainFx(dt) {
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
      s.x += s.vx * dt;
      s.y += s.vy * dt;
      s.angle = Math.atan2(s.vy, s.vx);
      if (this.terrain && this.terrain.circleHit(s.x, s.y, 4)) {
        s.stuck = true;
        s.stuckT = 0;
        this._spawnHit(s.x, s.y);
      }
      if (s.age > 5 || s.y > H + 60) this.swordRain.splice(i, 1);
    }
  }

  _drawSwordRainFx(ctx) {
    if (!this.swordRain.length) return;
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    for (const s of this.swordRain) {
      if (s.delay > 0) continue;
      ctx.save();
      ctx.translate(s.x, s.y);
      ctx.rotate(s.angle || Math.PI / 2);
      ctx.fillStyle = "#ffd25e";
      ctx.shadowColor = "#ffd25e";
      ctx.shadowBlur = 8;
      ctx.beginPath();
      ctx.moveTo(10, 0);
      ctx.lineTo(-2, -2.5);
      ctx.lineTo(-8, 0);
      ctx.lineTo(-2, 2.5);
      ctx.closePath();
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.strokeStyle = "#d8a03a";
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(-2, -3.5);
      ctx.lineTo(-2, 3.5);
      ctx.stroke();
      ctx.restore();
    }
    ctx.restore();
  }

  _spawnSkyBoltFx(ev) {
    const R = Math.max(120, ev.radius || 160);
    const makeSegs = (tx, ty, jitter) => {
      const segs = [];
      const top = -30;
      const n = Math.max(4, Math.floor((ty - top) / 46));
      for (let i = 0; i <= n; i++) {
        const yy = top + ((ty - top) * i) / n;
        const xx = i === 0 || i === n ? tx : tx + (Math.random() - 0.5) * 2 * jitter;
        segs.push({ x: xx, y: yy });
      }
      return segs;
    };
    // 与服务端一致：劈在网格地形上，忽略云朵平台
    const groundAt = (px) => this.terrain?.gridSurfaceBelow(px, 0) ?? H - 60;
    const mainY = typeof ev.y === "number" ? ev.y : groundAt(ev.x);
    this.skyBolts.push({
      tx: ev.x, ty: mainY, delay: 0, t: 0, struck: false, main: true,
      segs: makeSegs(ev.x, mainY, 26), radius: Math.max(90, R * 0.62),
    });
    const count = Number.isFinite(ev.count) ? ev.count : 14;
    for (let i = 0; i < count; i++) {
      const tx = clamp(ev.x + (Math.random() * 2 - 1) * R * (0.25 + Math.random() * 0.75), 20, W - 20);
      const ty = groundAt(tx);
      this.skyBolts.push({
        tx, ty, delay: 0.06 + i * 0.05 + Math.random() * 0.05, t: 0,
        struck: false, main: false, segs: makeSegs(tx, ty, 14),
        radius: Math.max(56, R * 0.34),
      });
    }
    this.shake = Math.max(this.shake, 8);
  }

  _updateSkyBoltFx(dt) {
    for (let i = this.skyBolts.length - 1; i >= 0; i--) {
      const b = this.skyBolts[i];
      b.t += dt;
      if (!b.struck && b.t >= b.delay) {
        b.struck = true;
        this._spawnExplosion(b.tx, b.ty, 24, "skylightning", "blast", "#fff8c8");
        this.shake = Math.max(this.shake, b.main ? 10 : 4);
      }
      if (b.t > b.delay + 0.45) this.skyBolts.splice(i, 1);
    }
  }

  _drawSkyBoltFx(ctx) {
    if (!this.skyBolts.length) return;
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    for (const b of this.skyBolts) {
      if (!b.struck) continue;
      const k = clamp(1 - (b.t - b.delay) / 0.35, 0, 1);
      const layers = [
        [b.main ? 20 : 11, `rgba(255,236,140,${0.5 * k})`],
        [b.main ? 13 : 7, `rgba(255,246,200,${0.65 * k})`],
        [b.main ? 7 : 4.2, `rgba(255,255,255,${0.95 * k})`],
      ];
      for (const [lw, col] of layers) {
        ctx.strokeStyle = col;
        ctx.lineWidth = lw;
        ctx.lineJoin = "round";
        ctx.beginPath();
        b.segs.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
        ctx.stroke();
      }
      const g = ctx.createRadialGradient(b.tx, b.ty, 0, b.tx, b.ty, b.radius);
      g.addColorStop(0, `rgba(255,255,230,${0.5 * k})`);
      g.addColorStop(1, "rgba(255,248,200,0)");
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(b.tx, b.ty, b.radius, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  _spawnFormationFx(ev) {
    const R = Math.max(90, (ev.radius || 80) * 0.9);
    const blast = ev.blast || ev.radius || 80;
    // 服务端下发的是网格地面落点（忽略云平台），保证巨剑插地能伤到地形
    const gy = typeof ev.y === "number" ? ev.y : (this.terrain?.gridSurfaceBelow(ev.x, 0) ?? H - 60);
    // 攻击区域上空先展开一圈阵图，剑从阵中缓缓探出（与单机一致）
    const arrayY = Math.max(72, gy - 360);
    this.formationArrays.push({ x: ev.x, y: arrayY, R, t: 0, life: 2.6, seed: Math.random() * 10 });
    this.swordFormation.push({
      tx: ev.x, x: ev.x, y: arrayY - 24, vy: 0, maxVy: 2000, accel: 6400, big: true, scale: 4.2, blast,
      emergeT: 0.55, emergeMax: 0.55, emergeSpeed: 62,
      gy, stuck: false, stuckT: 0, fade: 1.8, trail: [],
      delay: 0.4, spawned: false,
    });
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2;
      const tx = clamp(ev.x + Math.cos(a) * R * (0.5 + Math.random() * 0.5), 24, W - 24);
      this.swordFormation.push({
        tx, x: tx, y: arrayY + (Math.random() * 14 - 26), vy: 0,
        maxVy: 1500 + Math.random() * 300, accel: 5200,
        emergeT: 0.45, emergeMax: 0.45, emergeSpeed: 48,
        big: false, scale: 1.15 + Math.random() * 0.4, blast,
        gy, stuck: false, stuckT: 0, fade: 0.9 + Math.random() * 0.4, trail: [],
        delay: 0.46 + i * 0.05, spawned: false,
      });
    }
    this.rings.push({ x: ev.x, y: arrayY, r: R * 1.15, life: 0.5, max: 0.5, color: "rgba(255,150,210,.7)" });
    this._spawnFormationSparks(ev.x, arrayY, 22, "#ff8ab8");
    this.shake = Math.max(this.shake, 8);
  }

  /** 剑阵下落：巨剑穿透建筑，小剑撞停在建筑/平台表面（与单机 _updateSwordFormation 一致） */
  _updateFormationFx(dt) {
    // 上空阵图独立计时，先于剑展开，最后消散
    for (let i = this.formationArrays.length - 1; i >= 0; i--) {
      const a = this.formationArrays[i];
      a.t += dt;
      if (a.t > a.life) this.formationArrays.splice(i, 1);
    }
    for (let i = this.swordFormation.length - 1; i >= 0; i--) {
      const s = this.swordFormation[i];
      if (s.stuck) {
        s.stuckT += dt;
        if (s.stuckT > s.fade) this.swordFormation.splice(i, 1);
        continue;
      }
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
      if (!s.spawned) {
        // 剑离阵的瞬间：阵中爆发一圈涟漪与粒子
        s.spawned = true;
        this.rings.push({ x: s.x, y: s.y, r: (s.big ? 46 : 22) * 1.15, life: 0.22, max: 0.22, color: "rgba(255,150,210,.6)" });
        this._spawnFormationSparks(s.x, s.y, s.big ? 16 : 6, "#ff8ab8");
      }
      // 探出后加速插下
      s.vy = Math.min(s.maxVy || 1900, (s.vy || 0) + (s.accel || 5600) * dt);
      s.y += s.vy * dt;
      s.trail.push({ x: s.x, y: s.y });
      if (s.trail.length > 10) s.trail.shift();
      if (s.big) {
        if (s.y >= s.gy - 10) {
          s.y = s.gy - 10;
          s.stuck = true;
          s.stuckT = 0;
          this.rings.push({ x: s.x, y: s.gy, r: s.blast * 1.1, life: 0.4, max: 0.4, color: "rgba(255,106,154,.75)" });
          this._spawnFormationSparks(s.x, s.gy, 26, "#ff6a9a");
          this._spawnFormationSparks(s.x, s.gy, 12, "#ffd8e8");
          this.shake = Math.max(this.shake, 12);
        }
      } else if ((this.terrain && this.terrain.circleHit(s.x, s.y, 5)) || s.y >= s.gy - 4) {
        s.y = Math.min(s.y, s.gy - 4);
        s.stuck = true;
        s.stuckT = 0;
        this.rings.push({ x: s.x, y: s.y, r: s.blast * 0.55, life: 0.25, max: 0.25, color: "rgba(255,106,154,.6)" });
        this._spawnFormationSparks(s.x, s.y, 8, "#ff6a9a");
      }
    }
  }

  _spawnFormationSparks(x, y, count, color) {
    for (let i = 0; i < count; i++) {
      const a = Math.random() * Math.PI * 2;
      const sp = 60 + Math.random() * 230;
      this.particles.push({
        x, y,
        vx: Math.cos(a) * sp,
        vy: Math.sin(a) * sp - 70,
        life: 0.35 + Math.random() * 0.4,
        max: 0.75,
        size: 2 + Math.random() * 2.2,
        color,
      });
    }
  }

  /** 绘制所有上空阵图（渲染末尾调用，保证阵图位于屏幕顶层） */
  _drawFormationArrays(ctx) {
    for (const a of this.formationArrays) drawFormationArray(ctx, a);
  }

  _drawFormationFx(ctx) {
    if (!this.swordFormation.length) return;
    for (const s of this.swordFormation) {
      // 等待与探出阶段不绘制剑气
      if (!s.stuck && s.delay <= 0 && s.emergeT <= 0) drawSwordAura(ctx, s);
      ctx.save();
      ctx.translate(s.x, s.y);
      let alpha = 1;
      if (s.stuck) alpha = clamp(1 - s.stuckT / s.fade, 0, 1);
      else if (s.delay > 0) alpha = 0;
      else if (s.emergeT > 0) alpha = clamp(0.15 + (1 - s.emergeT / (s.emergeMax || 1)) * 0.85, 0, 1);
      ctx.globalAlpha = alpha;
      // 剑尖朝下，复用单机完整剑形（剑刃 + 剑格 + 剑柄 + 剑珠）
      ctx.rotate(Math.PI / 2);
      drawSwordShape(ctx, s.scale, SWORD_VIOLET);
      ctx.restore();
      if (!s.stuck && s.trail.length > 1) {
        ctx.save();
        ctx.globalCompositeOperation = "lighter";
        ctx.strokeStyle = s.big ? "rgba(255,106,154,.5)" : "rgba(255,150,180,.35)";
        ctx.lineWidth = s.big ? 5 : 2.5;
        ctx.beginPath();
        s.trail.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
        ctx.stroke();
        ctx.restore();
      }
    }
  }

  _updateFireFx(dt) {
    for (let i = this.fires.length - 1; i >= 0; i--) {
      const f = this.fires[i];
      f.life -= dt;
      if (f.life <= 0) {
        this.fires.splice(i, 1);
        continue;
      }
      f.acc += dt;
      if (f.acc < 0.06) continue;
      f.acc = 0;
      const a = Math.random() * Math.PI * 2;
      const rr = Math.random() * f.r * 0.85;
      this.particles.push({
        x: f.x + Math.cos(a) * rr,
        y: f.y + Math.sin(a) * rr * 0.22 - 2,
        vx: (Math.random() - 0.5) * 40,
        vy: -35 - Math.random() * 70,
        life: 0.3 + Math.random() * 0.48, max: 0.78,
        size: 4 + Math.random() * 6,
        color: Math.random() < 0.5 ? "#ffb347" : "#ff6a2a",
      });
      if (Math.random() < 0.28) {
        this.particles.push({
          x: f.x + (Math.random() - 0.5) * f.r * 1.2,
          y: f.y - Math.random() * 18,
          vx: (Math.random() - 0.5) * 36,
          vy: -30 - Math.random() * 60,
          life: 0.5 + Math.random() * 0.6, max: 1.1,
          size: 8 + Math.random() * 8,
          color: "rgba(70,62,55,.38)",
        });
      }
    }
  }

  _drawFireFx(ctx) {
    if (!this.fires.length) return;
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    for (const f of this.fires) {
      const k = clamp(f.life / f.max, 0, 1);
      const pulse = 0.85 + Math.sin(this.time * 9 + f.x) * 0.15;
      const g = ctx.createRadialGradient(f.x, f.y, 0, f.x, f.y, f.r * pulse);
      g.addColorStop(0, `rgba(255,150,60,${0.35 * k})`);
      g.addColorStop(1, "rgba(255,90,30,0)");
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.ellipse(f.x, f.y - 4, f.r * 0.8, f.r * 0.32, 0, 0, Math.PI * 2);
      ctx.fill();
      for (let i = 0; i < 3; i++) {
        const fx = f.x + Math.sin(this.time * 7 + i * 2.1) * f.r * 0.3;
        ctx.fillStyle = `rgba(255,${150 + i * 30},60,${0.32 * k})`;
        ctx.beginPath();
        ctx.ellipse(fx, f.y - 10 - i * 6, 8 - i * 1.5, 18, 0, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.restore();
  }

  _spawnPoisonFx(ev) {    const R = Math.max(60, ev.radius || 80);
    for (let i = 0; i < 26; i++) {
      const a = Math.random() * Math.PI * 2;
      const rr = Math.random() * R * 0.9;
      this.particles.push({
        x: ev.x + Math.cos(a) * rr,
        y: ev.y + Math.sin(a) * rr * 0.45,
        vx: (Math.random() - 0.5) * 36,
        vy: -6 - Math.random() * 20,
        life: 1.2 + Math.random() * 1.2, max: 2.4,
        size: 16 + Math.random() * 18,
        color: "#8aff6a",
      });
    }
    this.rings.push({ x: ev.x, y: ev.y, r: R, life: 0.5, max: 0.5, color: "#8aff6a" });
  }

  /** 爆炸中心辉光（复刻单机 _drawGlows） */
  _drawGlows(ctx) {
    if (!this.glows.length) return;
    ctx.save();
    ctx.globalCompositeOperation = "lighter";
    for (const g of this.glows) {
      const k = Math.max(0, g.life / g.max);
      const r = g.r * (1.5 - k * 0.5);
      const grad = ctx.createRadialGradient(g.x, g.y, 0, g.x, g.y, r);
      grad.addColorStop(0, g.color);
      grad.addColorStop(1, "rgba(0,0,0,0)");
      ctx.globalAlpha = k * 0.85;
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(g.x, g.y, r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  /** 轻量色光爆发（传送/落石/倒下等非爆炸事件） */
  _spawnBurst(x, y, radius, color = "#ffb15c") {
    const count = Math.min(34, 12 + Math.round(radius * 0.28));
    for (let i = 0; i < count; i++) {
      const a = Math.random() * Math.PI * 2;
      const sp = 40 + Math.random() * (radius * 2.4);
      this.particles.push({
        x, y,
        vx: Math.cos(a) * sp,
        vy: Math.sin(a) * sp - 40,
        life: 0.45 + Math.random() * 0.5,
        max: 0.95,
        size: 2 + Math.random() * 3.5,
        color: i % 3 === 0 ? "#fff0c8" : i % 3 === 1 ? color : "#ff7a3d",
      });
    }
    this.rings.push({ x, y, r: radius * 1.4, life: 0.42, max: 0.42, color });
  }

  /** 爆炸特效：逐项复刻单机 explode 的粒子/冲击波/辉光/闪光 */
  _spawnExplosion(x, y, radius, weaponType = null, kind = null, override = null) {
    const beam = kind === "laser";
    const cultFx = {
      sword:      { ring: "#a8d8ff", glow: "rgba(168,216,255,.75)", flash: "#a8d8ff", spark: "#d8ecff" },
      fireball:   { ring: "#ff8a4a", glow: "rgba(255,138,74,.75)",  flash: "#ff8a4a", spark: "#ffd15c" },
      thunder:    { ring: "#ffe95c", glow: "rgba(255,233,92,.8)",   flash: "#ffe95c", spark: "#fff8c8" },
      swordarray: { ring: "#ffd25e", glow: "rgba(255,210,94,.7)",  flash: "#ffd25e", spark: "#fff0b8" },
      dragonpalm: { ring: "#ff8a5a", glow: "rgba(255,138,90,.8)",   flash: "#ff8a5a", spark: "#ffd25e" },
      shieldcharm:{ ring: "#ffd25e", glow: "rgba(255,210,94,.75)",  flash: "#ffd25e", spark: "#fff8c8" },
      soulchain:  { ring: "#b48ce8", glow: "rgba(180,140,232,.75)", flash: "#b48ce8", spark: "#d8b8ff" },
      teleport:   { ring: "#6fe8ff", glow: "rgba(111,232,255,.75)", flash: "#6fe8ff", spark: "#d8f4ff" },
      poisonmist: { ring: "#8aff6a", glow: "rgba(138,255,106,.7)",  flash: "#8aff6a", spark: "#d8ffc8" },
      heal:       { ring: "#6affa8", glow: "rgba(106,255,168,.7)",  flash: "#6affa8", spark: "#d8ffe8" },
      storm:      { ring: "#6ac8ff", glow: "rgba(106,200,255,.75)", flash: "#6ac8ff", spark: "#d8ecff" },
      skylightning:{ ring: "#fff8c8", glow: "rgba(255,248,200,.8)", flash: "#fff8c8", spark: "#ffffff" },
      formation:  { ring: "#ff6a9a", glow: "rgba(255,106,154,.75)", flash: "#ff6a9a", spark: "#ffd8e8" },
      mend:       { ring: "#a8ffd8", glow: "rgba(168,255,216,.75)", flash: "#a8ffd8", spark: "#d8ffe8" },
    }[weaponType];
    this.shake = Math.max(this.shake, Math.min(26, radius * 0.19));
    const ringColor = override || (cultFx ? cultFx.ring : beam ? "#9ff4ff" : "#ffe0a0");
    const ringColor2 = override || (cultFx ? cultFx.glow : beam ? "rgba(110,230,255,.7)" : "rgba(255,170,90,.7)");
    this.rings.push({ x, y, r0: radius * 0.25, r1: radius * 1.55, life: 0.34, max: 0.34, color: ringColor });
    this.rings.push({ x, y, r0: radius * 0.1, r1: radius * 2.1, life: 0.55, max: 0.55, color: ringColor2 });
    this.glows.push({
      x, y, r: radius * 1.15, life: 0.34, max: 0.34,
      color: override || (cultFx ? cultFx.glow : beam ? "rgba(120,240,255,.75)" : "rgba(255,190,110,.75)"),
    });
    if (radius >= 80) {
      this.screenFlash = Math.max(this.screenFlash, Math.min(0.42, radius / 420));
      this.flashColor = override || (cultFx ? cultFx.flash : beam ? "#9ff4ff" : "#ffd08a");
    }
    const rand = (a, b) => a + Math.random() * (b - a);
    const TAU = Math.PI * 2;
    // ---- 修仙武器特殊爆炸特效（与单机一致） ----
    if (cultFx) {
      if (weaponType === "thunder") {
        this.rings.push({ x, y: y - 200, r0: 4, r1: radius * 1.8, life: 0.28, max: 0.28, color: "#fff8c8" });
        for (let i = 0; i < 16; i++) {
          const a = rand(0, TAU);
          const sp = rand(200, 600);
          this.particles.push({
            x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp - 100,
            life: rand(0.2, 0.5), maxLife: 0.5, size: rand(1.5, 3),
            color: "#fff8c8", kind: "spark", gravity: 200,
          });
        }
        this.particles.push({
          x, y: y - 100, vx: 0, vy: 800,
          life: 0.15, maxLife: 0.15, size: radius * 0.8,
          color: "rgba(255,248,200,.6)", kind: "fire", gravity: 0,
        });
      }
      if (weaponType === "dragonpalm") {
        for (let i = 0; i < 4; i++) {
          this.rings.push({ x, y, r0: radius * (0.15 + i * 0.12), r1: radius * (1.0 + i * 0.45), life: 0.38 + i * 0.1, max: 0.38 + i * 0.1, color: `rgba(255,${160 + i * 25},${70 + i * 20},${0.65 - i * 0.12})` });
        }
        for (let i = 0; i < 24; i++) {
          const t = i / 24;
          const a = t * TAU * 2.5;
          const r = radius * (0.2 + t * 0.8);
          this.particles.push({
            x: x + Math.cos(a) * r, y: y + Math.sin(a) * r * 0.5,
            vx: Math.cos(a) * 200, vy: Math.sin(a) * 140 - 50,
            life: rand(0.3, 0.8), maxLife: 0.8, size: rand(2, 6),
            color: Math.random() < 0.4 ? "#ffd25e" : "#ff8a5a", kind: "fire", gravity: -50,
          });
        }
        for (let i = 0; i < 8; i++) {
          const a = rand(-0.5, 0.5);
          const sp = rand(300, 600);
          this.particles.push({
            x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp,
            life: rand(0.15, 0.35), maxLife: 0.35, size: rand(2, 4),
            color: "#ffd25e", kind: "spark", gravity: 100,
          });
        }
      }
      if (weaponType === "swordarray") {
        this.rings.push({ x, y, r0: radius * 0.3, r1: radius * 1.8, life: 0.3, max: 0.3, color: "rgba(168,216,255,.6)" });
        this.rings.push({ x, y, r0: radius * 0.15, r1: radius * 1.3, life: 0.45, max: 0.45, color: "rgba(200,230,255,.5)" });
        for (let i = 0; i < 12; i++) {
          const a = (i / 12) * TAU + rand(-0.15, 0.15);
          const sp = rand(250, 550);
          this.particles.push({
            x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp - 80,
            life: rand(0.25, 0.5), maxLife: 0.5, size: rand(2, 4),
            color: Math.random() < 0.5 ? "#a8d8ff" : "#d8ecff", kind: "spark", gravity: 300,
          });
        }
        this.particles.push({
          x, y: y - 60, vx: 0, vy: 600,
          life: 0.2, maxLife: 0.2, size: radius * 0.6,
          color: "rgba(168,216,255,.5)", kind: "fire", gravity: 0,
        });
      }
      if (weaponType === "shieldcharm") {
        for (let i = 0; i < 8; i++) {
          const a = (i / 8) * TAU;
          this.particles.push({
            x: x + Math.cos(a) * 10, y: y + Math.sin(a) * 10,
            vx: Math.cos(a) * 120, vy: Math.sin(a) * 120 - 60,
            life: rand(0.3, 0.6), maxLife: 0.6, size: rand(2, 4),
            color: "#ffd25e", kind: "spark", gravity: -20,
          });
        }
      }
      if (weaponType === "soulchain") {
        for (let i = 0; i < 14; i++) {
          const a = rand(0, TAU);
          const sp = rand(100, 350);
          this.particles.push({
            x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp - 50,
            life: rand(0.3, 0.6), maxLife: 0.6, size: rand(2, 4),
            color: Math.random() < 0.5 ? "#b48ce8" : "#d8b8ff", kind: "spark", gravity: -30,
          });
        }
        for (let i = 0; i < 10; i++) {
          const a = (i / 10) * TAU + rand(-0.2, 0.2);
          const sp = rand(180, 420);
          this.particles.push({
            x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp - 80,
            life: rand(0.35, 0.7), maxLife: 0.7, size: rand(2.5, 4.5),
            color: i % 2 ? "#8a5ab8" : "#d8b8ff", kind: "chain", gravity: 520,
          });
        }
      }
      if (weaponType === "sword") {
        for (let i = 0; i < 8; i++) {
          const a = rand(0, TAU);
          const sp = rand(150, 400);
          this.particles.push({
            x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp,
            life: rand(0.15, 0.35), maxLife: 0.35, size: rand(1, 2.5),
            color: "#d8ecff", kind: "spark", gravity: 200,
          });
        }
      }
    }
    // 泥土 / 火焰 / 火星 / 黑烟（与单机 explode 完全一致）
    const dirtCount = kind === "spear" ? 10 : Math.min(44, 12 + Math.floor(radius * 0.32));
    for (let i = 0; i < dirtCount; i++) {
      this.particles.push({
        x: x + rand(-6, 6), y: y + rand(-6, 6),
        vx: rand(-280, 280), vy: rand(-360, -40),
        life: rand(0.5, 1.3), maxLife: 1.3, size: rand(2, 7),
        color: this.theme?.dirt?.[1] || "#6b5a44", kind: "dirt", gravity: 900,
      });
    }
    const fireCount = kind === "spear" ? 6 : Math.min(44, 12 + Math.floor(radius * 0.3));
    for (let i = 0; i < fireCount; i++) {
      this.particles.push({
        x: x + rand(-8, 8), y: y + rand(-8, 8),
        vx: rand(-230, 230), vy: rand(-300, 20),
        life: rand(0.26, 0.78), maxLife: 0.78, size: rand(4, 13),
        color: beam
          ? (Math.random() < 0.5 ? "#9ff4ff" : "#5fd4ff")
          : (Math.random() < 0.5 ? "#ffd15c" : "#ff6a2a"),
        kind: "fire", gravity: -60,
      });
    }
    const sparkCount = Math.min(30, 6 + Math.floor(radius * 0.2));
    for (let i = 0; i < sparkCount; i++) {
      const a = rand(0, TAU);
      const sp = rand(160, 520);
      this.particles.push({
        x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp - 60,
        life: rand(0.18, 0.42), maxLife: 0.42, size: rand(1.2, 2.6),
        color: override || (beam ? "#d8fbff" : "#ffe8a8"), kind: "spark", gravity: 260,
      });
    }
    for (let i = 0; i < (kind === "spear" ? 3 : 12); i++) {
      this.particles.push({
        x: x + rand(-18, 18), y: y + rand(-18, 18),
        vx: rand(-80, 80), vy: rand(-120, -10),
        life: rand(0.6, 1.2), maxLife: 1.2, size: rand(10, 24),
        color: "rgba(60,55,50,.45)", kind: "smoke", gravity: -30,
      });
    }
  }

  _spawnHit(x, y) {
    for (let i = 0; i < 5; i++) {
      const a = Math.random() * Math.PI * 2;
      this.particles.push({
        x, y,
        vx: Math.cos(a) * 50, vy: Math.sin(a) * 50 - 20,
        life: 0.3, max: 0.3, size: 2, color: "#ffe8b0",
      });
    }
  }

  _pushText(x, y, text, color) {
    this.texts.push({ x, y, text, color, life: 1.1, max: 1.1 });
  }

  _updateEffects(dt) {
    for (const p of this.particles) {
      p.life -= dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vy += (p.gravity != null ? p.gravity : 320) * dt;
      p.vx *= 0.985;
      if (p.kind === "dirt" && p.gravity > 0 && this.terrain) {
        const gy = this.terrain.surfaceBelow(p.x, p.y - 4);
        if (gy !== null && p.y > gy) {
          p.y = gy;
          p.vy *= -0.25;
          p.vx *= 0.6;
          if (Math.abs(p.vy) < 10) p.vy = 0;
        }
      }
    }
    this.particles = this.particles.filter((p) => p.life > 0);
    for (const r of this.rings) r.life -= dt;
    this.rings = this.rings.filter((r) => r.life > 0);
    for (const g of this.glows) g.life -= dt;
    this.glows = this.glows.filter((g) => g.life > 0);
    for (const t of this.texts) t.life -= dt;
    this.texts = this.texts.filter((t) => t.life > 0);
    if (this.screenFlash > 0) this.screenFlash = Math.max(0, this.screenFlash - dt * 2.2);
  }
}
