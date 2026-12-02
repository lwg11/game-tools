/**
 * PvP 战斗表现层
 * ------------------------------------------------------------
 * 只负责渲染与输入：
 * - 地形用同一份 Terrain 代码按服务端下发的 map 重建，爆炸事件时本地 carve
 * - 单位复用单机 Unit 的绘制，位置/血量以服务端快照为准
 * - 瞄准、移动、跳跃、开火全部通过回调交给网络层上报
 */
import { Terrain } from "../terrain.js";
import { Unit } from "../unit.js";
import { ERAS, THEMES, WEAPONS, WORLD } from "../levels.js";
import { weaponIcon } from "../icons.js";
import { pvpWeaponPool } from "../core/pvp-config.js";
import { toast } from "../../../assets/js/ui.js";

const W = WORLD.w;
const H = WORLD.h;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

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
    this.particles = [];
    this.rings = [];
    this.texts = [];
    this.shake = 0;
    this.time = 0;
    this.lastTs = 0;
    this.raf = null;
    this.terrainDirty = false;
    this.selectedWeapon = null;
    this.moveDir = 0;
    this.flip = false;
    this.weaponBarExpanded = false;
    this.lastTurnTeam = -1;
    this.bannerTimer = 0;
    this.aim = {
      active: false, angle: -0.6, power: 0.7,
      startWorld: null, dragLen: 0, maxDrag: 0,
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
    this.map = data.map;
    this.room = data.room || this.room;
    this.result = null;
    this.state = null;
    this.projectiles = [];
    this.particles = [];
    this.rings = [];
    this.texts = [];
    this.shake = 0;
    this.aim.active = false;
    this.moveDir = 0;
    this.lastTurnTeam = -1;
    this.terrain = new Terrain({ ...this.map, player: [], enemies: [] });
    if (data.terrain) this.applyTerrain(data.terrain);
    this.theme = THEMES[this.map.theme] || THEMES.day;
    this.view.terrain = this.terrain;
    this.view.era = ERAS[this.map.era] || ERAS.stone;
    this.selectedWeapon = pvpWeaponPool(this.map.era)[0];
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
    document.getElementById("pvpRealtimeBadge")?.classList.toggle("show", this.mode === "realtime");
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

  _buildUnits(players) {
    this.units.clear();
    for (let team = 0; team < 2; team++) {
      const player = players.find((p) => p.team === team);
      const name = player ? player.name : `玩家${team + 1}`;
      for (let i = 0; i < 3; i++) {
        const unit = new Unit(
          this.view, team,
          team === 0 ? 84 + i * 56 : 1196 - i * 56, 300,
          "grunt", 100, i, `${name}·${i + 1}`,
        );
        // 双方都是玩家配色：覆盖敌方默认皮肤
        if (team === 1) {
          unit.skin = "#e2a06b";
          unit.cloth = { stone: "#8c5a3a", iron: "#8c99a6", gun: "#b5533a", mech: "#2f7f8c" }[this.map.era] || "#8c5a3a";
          unit.band = "#ffcf7a";
          unit.scale = 1;
          unit.mount = false;
        }
        unit.tx = unit.x;
        unit.ty = unit.y;
        // 我方血条始终绿色，敌方始终红色（与单机一致）
        unit.hpFriendly = team === this.you;
        this.units.set(team * 3 + i, unit);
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
    pvpWeaponPool(this.map.era).forEach((id, index) => {
      const info = weaponLabel(id);
      const card = document.createElement("button");
      card.type = "button";
      card.className = "weapon-card";
      card.dataset.weapon = id;
      card.innerHTML = `${weaponIcon(id)}<span class="w-name">${info.name}</span>`
        + `<span class="w-ammo">×0</span><span class="w-key">${index + 1}</span><span class="w-cool"></span>`;
      card.addEventListener("click", () => {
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
        this._banner(state.turnTeam === this.you ? "你的回合" : "对方回合");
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
        cur = { ...p, x: p.x, y: p.y, tx: p.x, ty: p.y };
        this.projectiles.push(cur);
      } else {
        cur.tx = p.x;
        cur.ty = p.y;
        cur.vx = p.vx;
        cur.vy = p.vy;
        cur.type = p.type;
        cur.t = p.t;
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
        this._spawnExplosion(ev.x, ev.y, ev.radius || 30);
        this.shake = Math.min(14, 5 + (ev.radius || 30) * 0.06);
      } else if (ev.type === "hit") {
        this._spawnHit(ev.x, ev.y);
      } else if (ev.type === "shot") {
        this._spawnHit(ev.x, ev.y);
      } else if (ev.type === "death") {
        this._pushText(ev.x, ev.y - 70, "倒下", "#ffb3b3");
        this._spawnExplosion(ev.x, ev.y - 20, 18, "#ffb3b3");
      } else if (ev.type === "turn") {
        this.aim.active = false;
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
      this.aim.dragLen = 0;
      this.aim.maxDrag = 0;
      this.aim.power = 0.1;
    });
    canvas.addEventListener("pointermove", (e) => {
      if (!this.aim.active) return;
      e.preventDefault();
      const u = this._activeUnit();
      if (!u) return;
      const p = this._canvasPoint(e);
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
      const tap = this.aim.maxDrag < 40;
      const angle = this.aim.angle;
      const power = this.aim.power;
      this.aim.active = false;
      this.aim.startWorld = null;
      this.aim.dragLen = 0;
      this.aim.maxDrag = 0;
      if (tap) {
        toast("按住朝射击方向拖远一点，松手发射");
        return;
      }
      this.handlers.fire?.(this.selectedWeapon, angle, power);
    };
    canvas.addEventListener("pointerup", release);
    canvas.addEventListener("pointercancel", () => {
      this.aim.active = false;
      this.aim.startWorld = null;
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
    document.getElementById("pvpSwitchBtn").addEventListener("click", () => {
      if (this._canAct()) this.handlers.switchUnit?.();
    });
    document.getElementById("pvpLeaveBtn").addEventListener("click", () => {
      if (window.confirm("确定退出对局？退出会判负。")) this.handlers.leave?.();
    });

    window.addEventListener("keydown", (e) => {
      if (this.root.hidden) return;
      if (["a", "arrowleft"].includes(e.key.toLowerCase())) this._sendMove(this.flip ? 1 : -1);
      else if (["d", "arrowright"].includes(e.key.toLowerCase())) this._sendMove(this.flip ? -1 : 1);
      else if (["w", "arrowup", " "].includes(e.key.toLowerCase())) {
        if (this._canAct()) this.handlers.jump?.();
      } else {
        const n = Number(e.key);
        if (n >= 1 && n <= 6) {
          const ids = pvpWeaponPool(this.map?.era);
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

  _activeUnit() {
    if (!this.state) return this.units.get(this.you * 3) || null;
    const idx = this.state.active?.[this.you] ?? 0;
    return this.units.get(this.you * 3 + idx) || null;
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
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(angle);
    ctx.strokeStyle = "#e6d3a8";
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(28 * (scale || 1), 0);
    ctx.stroke();
    ctx.fillStyle = "#ffd27c";
    ctx.beginPath();
    ctx.arc(28 * (scale || 1), 0, 3.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  // ------------------------------------------------------------ HUD
  _updateHud() {
    const s = this.state;
    if (!s) return;
    const timer = document.getElementById("pvpTimer");
    const modeLabel = document.getElementById("pvpModeLabel");
    const turnNo = document.getElementById("pvpTurnNo");
    if (this.mode === "turn") {
      timer.textContent = `${Math.max(0, Math.ceil(s.turnLeft))}s`;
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

    const active = this._activeUnit();
    const activeName = document.getElementById("pvpActiveName");
    activeName.textContent = active ? `出战：${active.name}` : "等待出战";
    const moveBar = document.getElementById("pvpMoveBar");
    if (this.mode === "turn") {
      moveBar.parentElement.hidden = false;
      moveBar.style.width = `${Math.max(0, Math.round((s.moveBudget / 150) * 100))}%`;
      moveBar.style.background = s.moveBudget > 40 ? "#7fe0a8" : "#ff9a5c";
    } else {
      moveBar.parentElement.hidden = true;
    }
    const switchBtn = document.getElementById("pvpSwitchBtn");
    const alive = s.units.filter((u) => u.t === this.you && u.alive).length;
    switchBtn.hidden = alive <= 1;
    if (this.mode === "realtime" && s.switchCd?.[this.you] > 0) {
      switchBtn.textContent = `切换 ${Math.ceil(s.switchCd[this.you])}`;
      switchBtn.disabled = true;
    } else {
      switchBtn.textContent = "切换";
      switchBtn.disabled = false;
    }
    this._refreshWeapons();
  }

  _refreshWeapons() {
    const host = document.getElementById("pvpWeapons");
    if (!host) return;
    const active = this._activeUnit();
    const s = this.state;
    const su = s && active ? s.units.find((u) => u.i === active.team * 3 + active.index) : null;
    host.querySelectorAll("[data-weapon]").forEach((card) => {
      const id = card.dataset.weapon;
      const ammoEl = card.querySelector(".w-ammo");
      const coolEl = card.querySelector(".w-cool");
      const ammo = su?.ammo?.[id] ?? 0;
      const cd = su?.cooldown?.[id] || 0;
      if (ammoEl) ammoEl.textContent = cd > 0 ? `${Math.ceil(cd)}s` : `×${ammo}`;
      card.classList.toggle("selected", id === this.selectedWeapon);
      card.classList.toggle("empty", ammo <= 0 || cd > 0);
      if (coolEl) coolEl.style.display = cd > 0 ? "block" : "none";
    });
    const icon = document.getElementById("pvpWtIcon");
    if (icon) icon.innerHTML = weaponIcon(this.selectedWeapon);
    const ammoTag = document.getElementById("pvpWtAmmo");
    if (ammoTag) ammoTag.textContent = su ? String(su.ammo?.[this.selectedWeapon] ?? 0) : "";
    const info = document.getElementById("pvpWeaponInfo");
    if (info) {
      const w = weaponLabel(this.selectedWeapon);
      info.textContent = `${w.name} · 伤害 ${w.damage} · 范围 ${w.blast}`;
    }
  }

  _banner(text) {
    const el = document.getElementById("pvpBanner");
    if (!el) return;
    const txt = document.getElementById("pvpBannerText");
    if (txt) txt.textContent = text;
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
      unit.walkPhase += Math.abs(unit.x - unit.tx) > 2 ? dt * 8 : 0;
    }
    for (const p of this.projectiles) {
      p.x += (p.tx - p.x) * Math.min(1, dt * 22);
      p.y += (p.ty - p.y) * Math.min(1, dt * 22);
    }
    this._updateEffects(dt);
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
    // 弹道
    for (const p of this.projectiles) this._drawProjectile(ctx, p);
    // 瞄准预览
    if (this.aim.active) this._drawAimPreview(ctx);
    // 单位（Unit.draw 对敌方单位使用 aiAim 表现瞄准，这里补上本端瞄准信息）
    const units = [...this.units.values()].sort((a, b) => (a.y - b.y));
    for (const unit of units) {
      const active = this._isActiveUnit(unit);
      unit.aiAim = active && unit.team === 1 && this.aim.active
        ? { angle: this.aim.angle, weapon: { id: this.selectedWeapon } }
        : null;
      try { unit.draw(ctx, this.view); } catch { /* 单个单位绘制失败不影响整局 */ }
    }
    // 粒子
    for (const pt of this.particles) {
      const alpha = Math.max(0, pt.life / pt.max);
      ctx.globalAlpha = alpha;
      ctx.fillStyle = pt.color;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, pt.size * (0.6 + alpha * 0.6), 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
    for (const ring of this.rings) {
      const t = 1 - ring.life / ring.max;
      ctx.globalAlpha = Math.max(0, ring.life / ring.max) * 0.8;
      ctx.strokeStyle = ring.color;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.arc(ring.x, ring.y, ring.r * (0.2 + t * 1.4), 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    ctx.restore();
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

  _drawProjectile(ctx, p) {
    const w = WEAPONS[p.type] || {};
    const color = w.color || "#ffd27c";
    ctx.save();
    const speed = Math.hypot(p.vx || 0, p.vy || 0) || 1;
    ctx.strokeStyle = color;
    ctx.globalAlpha = 0.35;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(p.x, p.y);
    ctx.lineTo(p.x - (p.vx / speed) * 26, p.y - (p.vy / speed) * 26);
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.fillStyle = color;
    ctx.shadowColor = color;
    ctx.shadowBlur = 12;
    ctx.beginPath();
    ctx.arc(p.x, p.y, 5, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  _drawAimPreview(ctx) {
    const u = this._activeUnit();
    if (!u) return;
    const weapon = WEAPONS[this.selectedWeapon] || {};
    const speed = (weapon.speed || 620) * (0.5 + 0.5 * this.aim.power);
    let x = u.x + Math.cos(this.aim.angle) * 26;
    let y = u.y - 44 + Math.sin(this.aim.angle) * 26;
    let vx = Math.cos(this.aim.angle) * speed;
    let vy = Math.sin(this.aim.angle) * speed;
    const g = weapon.gravity || 0;
    const wind = this.state?.wind || 0;
    ctx.save();
    ctx.strokeStyle = "rgba(255, 226, 170, 0.55)";
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 9]);
    ctx.beginPath();
    ctx.moveTo(x, y);
    const h = 1 / 45;
    for (let i = 0; i < 40; i++) {
      vx += wind * 27 * h;
      vy += g * h;
      x += vx * h;
      y += vy * h;
      if (y > H || x < 0 || x > W) break;
      ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.restore();
  }

  _spawnExplosion(x, y, radius, color = "#ffb15c") {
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
      p.vy += 320 * dt;
      p.vx *= 0.985;
    }
    this.particles = this.particles.filter((p) => p.life > 0);
    for (const r of this.rings) r.life -= dt;
    this.rings = this.rings.filter((r) => r.life > 0);
    for (const t of this.texts) t.life -= dt;
    this.texts = this.texts.filter((t) => t.life > 0);
  }
}
