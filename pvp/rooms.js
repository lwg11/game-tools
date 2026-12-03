/**
 * 房间 / 匹配 / 对战管理
 * ------------------------------------------------------------
 * 房间状态：waiting（等人/准备）-> countdown（3 秒倒计时）
 *          -> playing（服务端权威模拟）-> over（结算/可再来一局）
 *
 * 设计要点：
 * - 匹配队列按积分窗口随时间扩大；好友房不计分
 * - 断线保留 60 秒（回合制）/ 30 秒（实时），超时判负
 * - 每局唯一 matchId，交给 Python 幂等结算
 */
import { randomInt } from "node:crypto";
import { BattleCore } from "../site/stone-wars/js/core/battle-core.js";
import { WEAPONS } from "../site/stone-wars/js/levels.js";
import {
  PVP_ERAS, PVP_MAPS, PVP_RECONNECT_REALTIME, PVP_RECONNECT_TURN, PVP_TURN_SECONDS,
  normalizeRoomSettings, pvpMapsForEra, pvpWeaponPool,
} from "../site/stone-wars/js/core/pvp-config.js";
import { SNAPSHOT_EVERY, TICK_MS } from "./config.js";

const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const MODES = new Set(["turn", "realtime"]);
const QUEUE_ERAS = new Set(["random", ...PVP_ERAS.filter((e) => e.id !== "random").map((e) => e.id)]);
const QUEUE_MAX_WAIT = 45;
const ROOM_WAIT_TIMEOUT = 5 * 60 * 1000;
const ROOM_OVER_TIMEOUT = 2 * 60 * 1000;
const CHAT_MAX_LEN = 120;
const CHAT_HISTORY = 50;
const CHAT_INTERVAL = 800;

function jsonSafe(obj) {
  return obj;
}

export class RoomManager {
  /**
   * @param {object} deps
   * @param {(userId:number, obj:object)=>void} deps.sendTo
   * @param {(userId:number)=>boolean} deps.isOnline
   * @param {(userId:number)=>Promise<number[]>} deps.getFriendIds
   * @param {(payload:object)=>Promise<object>} deps.submitResult
   * @param {(userId:number, status:string)=>void} deps.onStatus
   */
  constructor(deps) {
    this.deps = deps;
    this.rooms = new Map();
    this.queues = { turn: [], realtime: [] };
    this.userRoom = new Map();
    this.userQueue = new Map();
    this.botSeq = 0;
    this.timer = setInterval(() => this._tick(), TICK_MS);
    this.timer.unref?.();
  }

  // ------------------------------------------------------------ 队列 / 房间入口
  joinQueue(ws, mode, era) {
    if (!MODES.has(mode)) return this._err(ws, "未知对战模式");
    const pick = QUEUE_ERAS.has(era) ? era : "random";
    if (this.userRoom.has(ws.user.id)) this.leaveRoom(ws);
    const existing = this.userQueue.get(ws.user.id);
    if (existing) return this._err(ws, "已在匹配中，请先取消当前匹配");
    const entry = {
      userId: ws.user.id, name: ws.user.name, rating: ws.profile?.rating || 1000,
      since: Date.now(), ws, mode, era: pick,
    };
    this.queues[mode].push(entry);
    this.userQueue.set(ws.user.id, entry);
    this.deps.onStatus(ws.user.id, "queue");
    this._send(ws, { t: "queue", state: "searching", mode, era: pick, since: entry.since, range: this._range(entry.since) });
  }

  leaveQueue(ws) {
    const entry = this.userQueue.get(ws.user.id);
    if (entry) this._removeQueue(entry);
    this._send(ws, { t: "queue", state: "cancelled", since: 0 });
  }

  createRoom(ws, mode, rawSettings) {
    if (!MODES.has(mode)) return this._err(ws, "未知对战模式");
    if (this.userRoom.has(ws.user.id)) this.leaveRoom(ws);
    this.leaveQueue(ws);
    const normalized = normalizeRoomSettings(rawSettings || {}, "stone");
    if (!normalized.ok) return this._err(ws, normalized.error);
    const room = this._newRoom(mode, false);
    room.era = normalized.settings.era;
    room.settings = normalized.settings;
    room.hostId = ws.user.id;
    const player = this._makePlayer(ws, 0);
    room.players.push(player);
    this.userRoom.set(ws.user.id, room);
    this.deps.onStatus(ws.user.id, "room");
    this._send(ws, {
      t: "room:state", room: this._state(room),
      message: "房间已创建，把房间码发给好友",
    });
  }

  joinRoom(ws, code) {
    code = String(code || "").toUpperCase().trim();
    const room = this.rooms.get(code);
    if (!room) return this._err(ws, "房间不存在或已解散");
    if (this.userRoom.has(ws.user.id) && this.userRoom.get(ws.user.id) !== room) {
      this.leaveRoom(ws);
    }
    const existing = room.players.find((p) => p.userId === ws.user.id);
    if (existing) {
      // 同一玩家重复进房（如刷新页面）：直接视为重连/恢复
      return this.resume(ws, code);
    }
    if (room.status !== "waiting") return this._err(ws, "对局已经开始");
    // 好友进房时自动替换机器人陪练
    if (room.players.length >= 2) {
      const bot = room.players.find((p) => p.isBot);
      if (!bot) return this._err(ws, "房间已满");
      this._removePlayer(room, bot);
    }
    this.leaveQueue(ws);
    const player = this._makePlayer(ws, 1);
    room.players.push(player);
    room.lastAt = Date.now();
    this.userRoom.set(ws.user.id, room);
    this.deps.onStatus(ws.user.id, "room");
    this._broadcastRoom(room);
    if (room.chat.length) {
      this._send(ws, { t: "chat:history", messages: room.chat.slice(-CHAT_HISTORY) });
    }
  }

  /** 房主添加机器人陪练：没有好友时也能立即开局（友谊赛、不计分） */
  addBot(ws) {
    const room = this.userRoom.get(ws.user.id);
    if (!room) return this._err(ws, "你不在房间中");
    if (room.status !== "waiting") return this._err(ws, "对局开始后不能添加机器人");
    if (room.hostId !== ws.user.id) return this._err(ws, "只有房主可以添加机器人");
    if (room.players.some((p) => p.isBot)) return this._err(ws, "房间里已经有机器人了");
    if (room.players.length >= 2) return this._err(ws, "房间已满");
    const bot = {
      userId: -++this.botSeq,
      name: "陪练机器人",
      rating: 1000,
      team: room.players[0]?.team === 0 ? 1 : 0,
      ready: true,
      connected: true,
      ws: null,
      disconnectTimer: null,
      isBot: true,
    };
    room.players.push(bot);
    room.lastAt = Date.now();
    this._broadcastRoom(room);
    if (room.players.every((p) => p.ready)) this._startCountdown(room);
  }

  /** 移除机器人陪练（未开局前可随时移除） */
  removeBot(ws) {
    const room = this.userRoom.get(ws.user.id);
    if (!room) return this._err(ws, "你不在房间中");
    if (room.hostId !== ws.user.id) return this._err(ws, "只有房主可以移除机器人");
    if (room.status !== "waiting" && room.status !== "countdown") {
      return this._err(ws, "对局开始后不能移除机器人");
    }
    const bot = room.players.find((p) => p.isBot);
    if (!bot) return this._err(ws, "房间里没有机器人");
    this._removePlayer(room, bot);
    if (room.status === "countdown") {
      room.status = "waiting";
      room.countdown = 0;
      for (const p of room.players) p.ready = false;
    }
    room.lastAt = Date.now();
    this._broadcastRoom(room);
  }

  leaveRoom(ws) {
    const room = this.userRoom.get(ws.user.id);
    if (!room) return;
    const player = room.players.find((p) => p.userId === ws.user.id);
    if (!player) return;
    if (room.status === "playing") {
      // 主动退出直接判负；结算仍走同一流程
      room.core?.forfeit(player.team, "对手主动退出", "leave");
      this._finishRoom(room);
      return;
    }
    this._removePlayer(room, player);
    if (!room.players.length || room.players.every((p) => p.isBot)) {
      for (const p of room.players) this._removePlayer(room, p);
      this._closeRoom(room, "房间已解散");
      return;
    }
    if (room.hostId === player.userId) room.hostId = room.players[0].userId;
    this._broadcastRoom(room);
    this._send(ws, { t: "room:closed", reason: "已离开房间" });
  }

  /** 房主在等待阶段调整房间设置（时代 / 地图 / 武器 / 族人数） */
  updateSettings(ws, rawSettings) {
    const room = this.userRoom.get(ws.user.id);
    if (!room) return this._err(ws, "你不在房间中");
    if (room.status !== "waiting") return this._err(ws, "对局开始后不能修改设置");
    if (room.hostId !== ws.user.id) return this._err(ws, "只有房主可以修改房间设置");
    const normalized = normalizeRoomSettings(rawSettings || {}, room.settings?.era || room.era || "stone");
    if (!normalized.ok) return this._err(ws, normalized.error);
    room.settings = normalized.settings;
    room.era = normalized.settings.era;
    room.lastAt = Date.now();
    this._broadcastRoom(room);
  }

  setReady(ws, ready) {
    const room = this.userRoom.get(ws.user.id);
    if (!room || room.status !== "waiting") return this._err(ws, "当前无法准备");
    const player = room.players.find((p) => p.userId === ws.user.id);
    if (!player) return;
    player.ready = !!ready;
    room.lastAt = Date.now();
    this._broadcastRoom(room);
    if (room.players.length === 2 && room.players.every((p) => p.ready)) {
      this._startCountdown(room);
    }
  }

  rematch(ws) {
    const room = this.userRoom.get(ws.user.id);
    if (!room || room.status !== "over") return this._err(ws, "当前无法再来一局");
    room.rematch.add(ws.user.id);
    // 机器人自动同意再来一局
    const bot = room.players.find((p) => p.isBot);
    if (bot) room.rematch.add(bot.userId);
    if (room.players.length === 2 && room.players.every((p) => room.rematch.has(p.userId))) {
      room.rematch.clear();
      for (const p of room.players) p.ready = true;
      room.status = "waiting";
      room.core = null;
      this._broadcastRoom(room);
      this._startCountdown(room);
    } else {
      this._send(ws, { t: "room:rematch", waiting: true });
      this._sendRoomExcept(room, ws.user.id, { t: "room:rematch", waiting: true, from: ws.user.name });
    }
  }

  invite(ws, toId, mode) {
    if (!MODES.has(mode)) return this._err(ws, "未知对战模式");
    (async () => {
      const friendIds = await this.deps.getFriendIds(ws.user.id);
      if (!friendIds.includes(Number(toId))) return this._err(ws, "只能邀请好友");
      if (!this.deps.isOnline(Number(toId))) return this._err(ws, "对方不在线");
      let room = this.userRoom.get(ws.user.id);
      if (!room || room.status !== "waiting" || room.mode !== mode) {
        this.createRoom(ws, mode);
        room = this.userRoom.get(ws.user.id);
      }
      if (!room) return;
      this.deps.sendTo(Number(toId), {
        t: "invite",
        from: { id: ws.user.id, name: ws.user.name, rating: ws.profile?.rating || 1000 },
        mode,
        code: room.code,
      });
      this._send(ws, { t: "invite:sent", to: Number(toId), code: room.code });
    })().catch((err) => this._err(ws, err.message || "邀请失败"));
  }

  /** 重连：把新连接挂回原房间 */
  resume(ws, code) {
    code = String(code || "").toUpperCase().trim();
    const room = this.rooms.get(code);
    if (!room) return this._err(ws, "房间不存在或已解散");
    const player = room.players.find((p) => p.userId === ws.user.id);
    if (!player) return this._err(ws, "你不在这个房间");
    if (player.disconnectTimer) {
      clearTimeout(player.disconnectTimer);
      player.disconnectTimer = null;
    }
    player.connected = true;
    player.ws = ws;
    this.userRoom.set(ws.user.id, room);
    this.deps.onStatus(ws.user.id, room.status === "playing" ? "battle" : "room");
    if (room.chat.length) {
      this._send(ws, { t: "chat:history", messages: room.chat.slice(-CHAT_HISTORY) });
    }
    if (room.status === "playing" && room.core) {
      this._send(ws, {
        t: "battle:resume",
        room: this._state(room),
        mode: room.mode,
        map: room.map,
        players: this._players(room),
        you: player.team,
        terrain: room.core.terrainState(),
        state: room.core.snapshot(),
      });
      this._sendRoomExcept(room, ws.user.id, { t: "opponent:online" });
    } else {
      this._send(ws, { t: "room:state", room: this._state(room) });
    }
  }

  // ------------------------------------------------------------ 聊天
  /** 房间内聊天：服务端裁剪长度、过滤控制字符并限流，广播给房间内所有在线玩家 */
  sendChat(ws, raw, quick) {
    const room = this.userRoom.get(ws.user.id);
    if (!room) return this._err(ws, "你不在房间中");
    if (room.closed || room.status === "over") return this._err(ws, "对局已结束");
    const player = room.players.find((p) => p.userId === ws.user.id);
    if (!player) return this._err(ws, "你不在这个房间");
    const text = String(raw == null ? "" : raw)
      .replace(/[\u0000-\u001f\u007f]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, CHAT_MAX_LEN);
    if (!text) return;
    const now = Date.now();
    if (now - (player.chatAt || 0) < CHAT_INTERVAL) {
      return this._err(ws, "发送太快，请稍后再试");
    }
    player.chatAt = now;
    const payload = {
      t: "chat:message",
      from: { id: player.userId, name: player.name },
      team: player.team,
      text,
      quick: quick === true,
      at: now,
    };
    room.chat.push(payload);
    if (room.chat.length > CHAT_HISTORY) room.chat.splice(0, room.chat.length - CHAT_HISTORY);
    room.lastAt = now;
    for (const p of room.players) {
      if (p.ws) this._send(p.ws, payload);
    }
  }

  // ------------------------------------------------------------ 输入
  handleBattleMessage(ws, msg) {
    const room = this.userRoom.get(ws.user.id);
    if (!room || room.status !== "playing" || !room.core) return this._err(ws, "对战尚未开始");
    const player = room.players.find((p) => p.userId === ws.user.id);
    if (!player) return;
    let result = null;
    if (msg.t === "battle:input") {
      room.core.setInput(player.team, msg.move);
      return;
    }
    if (msg.t === "battle:jump") room.core.jump(player.team);
    else if (msg.t === "battle:fire") result = room.core.fire(player.team, msg);
    else if (msg.t === "battle:switch") result = room.core.switchUnit(player.team, msg.index);
    else return;
    if (result && !result.ok) this._err(ws, result.error || "操作无效");
  }

  /** 机器人陪练：轮到自己时朝随机敌人做一次弹道瞄准并开火 */
  _botStep(room) {
    const core = room.core;
    if (!core || core.result) return;
    const bot = room.players.find((p) => p.isBot);
    if (!bot) return;
    const now = Date.now();
    if (room.mode === "turn") {
      if (core.phase !== "aim" || core.turnTeam !== bot.team) return;
      if (room.botTurn !== core.turnNo) {
        room.botTurn = core.turnNo;
        room.botAt = now + 900 + Math.random() * 900;
        room.botMoveUntil = 0;
      }
      if (now < room.botAt) return;
    } else if (now < (room.botAt || 0)) {
      return;
    }
    const u = core.activeUnit(bot.team);
    if (!u || !u.alive) return;
    const targets = core.units.filter((x) => x.team !== bot.team && x.alive);
    if (!targets.length) return;
    let target = targets[Math.floor(Math.random() * targets.length)];
    const dx = target.x - u.x;
    const dist = Math.abs(dx);
    // 回合制先向对手方向推进一段，避免远距离武器打不到
    if (room.mode === "turn" && dist > 620 && core.moveBudget > 10) {
      if (!room.botMoveUntil) {
        room.botMoveUntil = now + 650 + Math.random() * 450;
        core.setInput(bot.team, Math.sign(dx) || 1);
        return;
      }
      if (now < room.botMoveUntil) return;
      core.setInput(bot.team, 0);
      room.botMoveUntil = 0;
      target = targets[Math.floor(Math.random() * targets.length)];
    }
    const ids = core.weaponPool.filter((id) => {
      if ((u.ammo[id] || 0) <= 0) return false;
      if (room.mode === "turn" && core.turnCooldownLeft(u, id) > 0) return false;
      if (room.mode === "realtime" && (u.cooldown[id] || 0) > 0) return false;
      return true;
    });
    if (!ids.length) return;
    const hurt = u.hp < u.maxHp * 0.62;
    const buff = hurt ? ids.find((id) => WEAPONS[id]?.kind === "buff") : null;
    let id = buff;
    if (!id) {
      const rangeOf = (wid) => {
        const w = WEAPONS[wid] || {};
        const g = Number.isFinite(w.gravity) ? w.gravity : 900;
        return g > 0 ? ((w.speed || 600) ** 2) / g : Infinity;
      };
      const reach = ids.filter((wid) => WEAPONS[wid]?.kind !== "buff" && rangeOf(wid) >= dist * 0.7);
      const pool = reach.length ? reach : ids.filter((wid) => WEAPONS[wid]?.kind !== "buff");
      if (!pool.length) id = ids[0];
      else id = pool[Math.floor(Math.random() * pool.length)];
    }
    const weapon = WEAPONS[id] || { speed: 900, gravity: 900 };
    let angle = 0;
    let power = 0.7;
    if (weapon.kind !== "buff") {
      const ox = u.x;
      const oy = u.y - 44;
      const tx = target.x;
      const ty = target.y - 30;
      const g = Number.isFinite(weapon.gravity) ? weapon.gravity : 900;
      const d = Math.hypot(tx - ox, ty - oy);
      const speedRef = Math.max(160, weapon.speed || 600);
      const T = Math.max(0.45, Math.min(2.2, d / (speedRef * 0.72)));
      const vx = (tx - ox) / T;
      const vy = (ty - oy - 0.5 * g * T * T) / T;
      angle = Math.atan2(vy, vx) + (Math.random() - 0.5) * 0.07;
      power = (Math.hypot(vx, vy) / speedRef - 0.5) * 2 + (Math.random() - 0.5) * 0.06;
      power = Math.max(0.08, Math.min(1, power));
    }
    const res = core.fire(bot.team, { weapon: id, angle, power });
    if (res.ok) {
      room.botAt = Date.now() + (room.mode === "turn" ? 600 : 800 + Math.random() * 900);
    }
  }

  // ------------------------------------------------------------ 断线
  onDisconnect(ws) {
    const entry = this.userQueue.get(ws.user.id);
    if (entry && entry.ws === ws) this._removeQueue(entry);
    const room = this.userRoom.get(ws.user.id);
    if (!room) return;
    const player = room.players.find((p) => p.userId === ws.user.id);
    if (!player || player.ws !== ws) return;
    player.connected = false;
    player.ws = null;
    if (room.status === "playing") {
      const limit = room.mode === "realtime" ? PVP_RECONNECT_REALTIME : PVP_RECONNECT_TURN;
      this._sendRoomExcept(room, player.userId, {
        t: "opponent:offline", seconds: limit,
      });
      player.disconnectTimer = setTimeout(() => {
        if (!room.core || room.status !== "playing") return;
        const bothOffline = room.players.every((p) => !p.connected);
        if (bothOffline) room.core.abort("双方掉线");
        else room.core.forfeit(player.team, "对手掉线", "offline");
        this._finishRoom(room);
      }, limit * 1000);
      return;
    }
    // 未开局：直接移除；房主离开则转移
    this._removePlayer(room, player);
    if (!room.players.length || room.players.every((p) => p.isBot)) {
      for (const p of room.players) this._removePlayer(room, p);
      this._closeRoom(room, "房间已解散");
      return;
    }
    if (room.hostId === player.userId) room.hostId = room.players[0].userId;
    this._broadcastRoom(room);
  }

  // ------------------------------------------------------------ 内部：匹配
  _range(since) {
    const waited = Math.floor((Date.now() - since) / 1000);
    if (waited >= QUEUE_MAX_WAIT) return Infinity;
    return Math.min(500, 100 + Math.floor(waited / 5) * 50);
  }

  _removeQueue(entry) {
    const list = this.queues[entry.mode] || [];
    const idx = list.indexOf(entry);
    if (idx >= 0) list.splice(idx, 1);
    if (this.userQueue.get(entry.userId) === entry) this.userQueue.delete(entry.userId);
  }

  _matchQueues(mode) {
    const list = this.queues[mode];
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      for (let j = i + 1; j < list.length; j++) {
        const b = list[j];
        if (a.userId === b.userId) continue;
        if (!this._eraCompatible(a.era, b.era)) continue;
        const range = Math.min(this._range(a.since), this._range(b.since));
        if (Math.abs((a.rating || 1000) - (b.rating || 1000)) > range) continue;
        list.splice(j, 1);
        list.splice(i, 1);
        this.userQueue.delete(a.userId);
        this.userQueue.delete(b.userId);
        this._createMatchedRoom(a, b, mode);
        return true;
      }
    }
    return false;
  }

  _createMatchedRoom(a, b, mode) {
    const room = this._newRoom(mode, true);
    // 一方随机则跟随另一方指定的时代；双方都随机则随机
    room.era = a.era === "random" ? b.era : a.era;
    // 匹配默认：该时代全部武器、3 名族人、地图随机
    room.settings = {
      era: room.era,
      mapKey: "",
      weapons: room.era === "random" ? [] : pvpWeaponPool(room.era),
      unitCount: 3,
      turnSeconds: PVP_TURN_SECONDS,
      noCooldown: false,
      infiniteAmmo: false,
    };
    room.hostId = a.userId;
    for (const [entry, team] of [[a, 0], [b, 1]]) {
      const player = this._makePlayer(entry.ws, team);
      player.ready = true;
      room.players.push(player);
      this.userRoom.set(entry.userId, room);
      this.deps.onStatus(entry.userId, "room");
    }
    for (const p of room.players) {
      this._send(p.ws, {
        t: "match:found",
        code: room.code, mode,
        era: room.era,
        players: this._players(room),
        you: p.team,
        opponent: this._players(room).find((x) => x.team !== p.team),
      });
    }
    this._broadcastRoom(room);
    this._startCountdown(room);
  }

  _eraCompatible(a, b) {
    return !a || !b || a === "random" || b === "random" || a === b;
  }

  // ------------------------------------------------------------ 内部：房间
  _newRoom(mode, rated) {
    const room = {
      code: this._newCode(),
      mode,
      rated,
      era: "random",
      settings: null,
      status: "waiting",
      hostId: null,
      players: [],
      core: null,
      map: null,
      startedAt: 0,
      tickNo: 0,
      countdown: 0,
      createdAt: Date.now(),
      lastAt: Date.now(),
      rematch: new Set(),
      chat: [],
      closed: false,
    };
    this.rooms.set(room.code, room);
    return room;
  }

  _newCode() {
    for (let tries = 0; tries < 50; tries++) {
      let code = "";
      for (let i = 0; i < 6; i++) code += CODE_CHARS[randomInt(CODE_CHARS.length)];
      if (!this.rooms.has(code)) return code;
    }
    return String(Date.now()).slice(-6);
  }

  _makePlayer(ws, team) {
    return {
      userId: ws.user.id,
      name: ws.user.name,
      rating: ws.profile?.rating || 1000,
      team,
      ready: false,
      connected: true,
      ws,
      disconnectTimer: null,
      chatAt: 0,
    };
  }

  _removePlayer(room, player) {
    const idx = room.players.indexOf(player);
    if (idx >= 0) room.players.splice(idx, 1);
    if (player.disconnectTimer) {
      clearTimeout(player.disconnectTimer);
      player.disconnectTimer = null;
    }
    if (this.userRoom.get(player.userId) === room) this.userRoom.delete(player.userId);
  }

  _startCountdown(room) {
    if (room.players.length < 2) return;
    room.status = "countdown";
    room.countdown = 3;
    room.lastAt = Date.now();
    this._broadcastRoom(room);
  }

  _startBattle(room) {
    if (room.players.length < 2) {
      room.status = "waiting";
      return;
    }
    const settings = room.settings || {};
    const era = settings.era && settings.era !== "random" ? settings.era : room.era;
    const pool = era && era !== "random" ? pvpMapsForEra(era) : PVP_MAPS;
    const maps = pool.length ? pool : PVP_MAPS;
    room.map = (settings.mapKey && maps.find((m) => m.key === settings.mapKey))
      || maps[randomInt(maps.length)];
    // 地图决定实际时代；武器白名单必须仍在时代武器池内
    const allowed = pvpWeaponPool(room.map.era);
    const weapons = (settings.weapons || []).filter((id) => allowed.includes(id));
    const finalSettings = {
      era: room.map.era,
      mapKey: room.map.key,
      weapons: weapons.length ? allowed.filter((id) => weapons.includes(id)) : [...allowed],
      unitCount: Math.max(1, Math.min(5, Math.round(Number(settings.unitCount) || 3))),
      turnSeconds: Number(settings.turnSeconds) === 0 ? 0 : PVP_TURN_SECONDS,
      noCooldown: settings.noCooldown === true || settings.noCooldown === "true",
      infiniteAmmo: settings.infiniteAmmo === true || settings.infiniteAmmo === "true",
    };
    room.era = finalSettings.era;
    room.settings = finalSettings;
    room.core = new BattleCore({
      mode: room.mode,
      map: room.map,
      seed: randomInt(1, 2147483647),
      names: room.players.map((p) => p.name),
      settings: finalSettings,
    });
    room.status = "playing";
    room.startedAt = Date.now();
    room.tickNo = 0;
    room.botAt = 0;
    room.botTurn = -1;
    room.rematch.clear();
    for (const p of room.players) {
      p.ready = true;
      if (!p.isBot) this.deps.onStatus(p.userId, "battle");
    }
    for (const p of room.players) {
      this._send(p.ws, {
        t: "battle:start",
        mode: room.mode,
        map: room.map,
        players: this._players(room),
        you: p.team,
        settings: room.settings,
        matchId: `${room.code}-${room.startedAt}`,
        startedAt: room.startedAt,
      });
    }
    this._broadcastState(room);
  }

  _tick() {
    // 匹配
    this._matchQueues("turn");
    this._matchQueues("realtime");
    const now = Date.now();
    for (const room of [...this.rooms.values()]) {
      if (room.closed) continue;
      if (room.status === "countdown") {
        room.countdown -= TICK_MS / 1000;
        if (room.countdown <= 0) this._startBattle(room);
        continue;
      }
      if (room.status === "playing" && room.core) {
        room.core.tick(TICK_MS / 1000);
        room.tickNo += 1;
        this._botStep(room);
        const events = room.core.takeEffects();
        if (events.length) {
          for (const p of room.players) {
            this._send(p.ws, { t: "battle:events", events });
          }
        }
        if (room.tickNo % SNAPSHOT_EVERY === 0) this._broadcastState(room);
        if (room.core.result) this._finishRoom(room);
        continue;
      }
      if (room.status === "waiting" && now - room.lastAt > ROOM_WAIT_TIMEOUT) {
        this._closeRoom(room, "房间超时解散");
      } else if (room.status === "over" && now - room.lastAt > ROOM_OVER_TIMEOUT) {
        this._closeRoom(room, "对局房间已关闭");
      }
    }
  }

  async _finishRoom(room) {
    if (room.status === "over" || room.closed) return;
    if (!room.core || !room.core.result) return;
    room.status = "over";
    room.lastAt = Date.now();
    for (const p of room.players) {
      if (p.disconnectTimer) {
        clearTimeout(p.disconnectTimer);
        p.disconnectTimer = null;
      }
      if (!p.isBot) this.deps.onStatus(p.userId, "room");
    }
    const coreResult = room.core.result;
    const payload = {
      matchId: `${room.code}-${room.startedAt}`,
      mode: room.mode,
      map: room.map?.key || "",
      rated: Boolean(room.rated) && !coreResult.void,
      void: Boolean(coreResult.void),
      winner: coreResult.winner,
      reason: coreResult.reason,
      duration: coreResult.duration,
      players: room.players.map((p) => ({
        userId: p.userId, team: p.team, stats: coreResult.stats[p.team],
      })),
    };
    let settled = null;
    let ratingError = false;
    if (room.rated && !coreResult.void) {
      for (let attempt = 0; attempt < 3 && !settled; attempt++) {
        try {
          settled = await this.deps.submitResult(payload);
        } catch (err) {
          console.error("[pvp] 结算失败:", err.message);
          if (attempt < 2) await new Promise((r) => setTimeout(r, 800));
        }
      }
      if (!settled) ratingError = true;
    }
    const mapIndex = (player) => payload.players.findIndex((x) => x.userId === player.userId);
    for (const p of room.players) {
      const idx = mapIndex(p);
      const mine = idx === 0 ? settled?.delta?.a : settled?.delta?.b;
      const after = idx === 0 ? settled?.rating?.a : settled?.rating?.b;
      const profile = idx === 0 ? settled?.profile?.a : settled?.profile?.b;
      this._send(p.ws, {
        t: "battle:end",
        result: {
          winner: coreResult.winner,
          reason: coreResult.reason,
          reasonKey: coreResult.reasonKey,
          duration: coreResult.duration,
          hpRatio: coreResult.hpRatio,
          rated: Boolean(settled?.rated),
          delta: mine ?? null,
          rating: after ?? p.rating,
          profile: profile || null,
          ratingError,
          you: p.team,
          players: this._players(room),
          stats: coreResult.stats[p.team],
        },
      });
    }
  }

  _closeRoom(room, reason) {
    if (room.closed) return;
    room.closed = true;
    this.rooms.delete(room.code);
    for (const p of room.players) {
      if (p.disconnectTimer) clearTimeout(p.disconnectTimer);
      if (this.userRoom.get(p.userId) === room) this.userRoom.delete(p.userId);
      this._send(p.ws, { t: "room:closed", reason });
    }
  }

  // ------------------------------------------------------------ 内部：消息
  _players(room) {
    return room.players.map((p) => ({
      id: p.userId, name: p.name, rating: p.rating, team: p.team,
      ready: p.ready, connected: p.connected, bot: Boolean(p.isBot),
    }));
  }

  _state(room) {
    return {
      code: room.code, mode: room.mode, rated: room.rated, status: room.status,
      era: room.era, hostId: room.hostId, settings: room.settings,
      players: this._players(room),
    };
  }

  _broadcastRoom(room) {
    for (const p of room.players) {
      this._send(p.ws, { t: "room:state", room: this._state(room) });
    }
  }

  _broadcastState(room) {
    if (!room.core) return;
    const state = room.core.snapshot();
    for (const p of room.players) {
      this._send(p.ws, { t: "battle:state", state });
    }
  }

  _send(ws, obj) {
    if (ws && ws.readyState === ws.OPEN) ws.send(jsonSafe(JSON.stringify(obj)));
  }

  _sendRoomExcept(room, userId, obj) {
    for (const p of room.players) {
      if (p.userId !== userId) this._send(p.ws, obj);
    }
  }

  _err(ws, message) {
    this._send(ws, { t: "error", message });
  }
}
