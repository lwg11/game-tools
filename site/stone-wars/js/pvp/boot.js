/**
 * PvP 大厅入口
 * ------------------------------------------------------------
 * - 登录校验与账号胶囊（复用 assets/js/account.js）
 * - 好友、匹配、房间、战绩全部通过 WebSocket + Python REST
 * - 战斗画面交给 battle.js，本文件只做状态路由与 DOM
 */
import { initAccount, account } from "../../../assets/js/account.js";
import { toast } from "../../../assets/js/ui.js";
import { pvpRank, PVP_ERAS, pvpEraName, pvpMapsForEra, pvpWeaponPool, PVP_TURN_SECONDS, PVP_UNIT_MIN, PVP_UNIT_MAX } from "../core/pvp-config.js";
import { WEAPONS } from "../levels.js";
import { PvpBattleView } from "./battle.js?v=26";

const PVP_BASE = "/games/api/pvp";
const ROOM_KEY = "sw_pvp_room";
const CHAT_MAX = 50;
const QUICK_CHAT = ["打得好！", "小心背后！", "就差一点", "再来一局", "手下留情", "这波稳了"];

const $ = (id) => document.getElementById(id);
const S = {
  me: null,
  profile: null,
  friends: [],
  incoming: [],
  outgoing: [],
  presence: {},
  page: "battle",
  era: "random",
  queueMode: null,
  queueSince: 0,
  queueRange: 0,
  room: null,
  roomCode: null,
  battle: null,
  result: null,
  chat: [],
  chatRoom: null,
  chatOpen: false,
  chatUnread: 0,
  ignoreEnd: false,
  started: false,
};

function esc(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function show(el, visible) {
  if (el) el.hidden = !visible;
}

// ---------------------------------------------------------------- REST
async function pvpApi(path, { method = "GET", body } = {}) {
  let res;
  try {
    res = await fetch(PVP_BASE + path, {
      method,
      credentials: "same-origin",
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error("网络连接失败，请稍后重试");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `请求失败（${res.status}）`);
    err.status = res.status;
    throw err;
  }
  return data;
}

// ---------------------------------------------------------------- WebSocket
let ws = null;
let wsReady = false;
let wsIntentional = false;
let wsRetry = 0;
let wsRetryTimer = null;
let pingTimer = null;
let lastPingAt = 0;
let latency = 0;
let reconnecting = false;
let reconnectSlowTimer = null;

function showReconnect(title, sub) {
  const el = $("pvpReconnect");
  if (!el) return;
  $("pvpReconnectTitle").textContent = title;
  $("pvpReconnectSub").textContent = sub;
  show($("pvpReconnectBack"), false);
  el.hidden = false;
}

function showReconnectFailed(text) {
  $("pvpReconnectTitle").textContent = "重连失败";
  $("pvpReconnectSub").textContent = text;
  show($("pvpReconnectBack"), true);
}

function hideReconnect() {
  reconnecting = false;
  if (reconnectSlowTimer) clearTimeout(reconnectSlowTimer);
  reconnectSlowTimer = null;
  show($("pvpReconnect"), false);
}

function wsSend(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
}

function connectWs() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  // 本地开发时 Python 在 8930、PvP 在 8931，没有 nginx 反代；线上仍走同源
  const localDev = ["127.0.0.1", "localhost"].includes(location.hostname) && location.port === "8930";
  const host = localDev ? `${location.hostname}:8931` : location.host;
  const url = `${proto}//${host}/games/pvp-ws`;
  wsIntentional = false;
  ws = new WebSocket(url);
  ws.onopen = () => {
    wsReady = true;
    wsRetry = 0;
    startPing();
    const pendingRoom = sessionStorage.getItem(ROOM_KEY) || S.roomCode;
    if (pendingRoom) {
      if (reconnecting) showReconnect("正在恢复对局…", "请稍候，恢复成功后才能继续操作");
      wsSend({ t: "room:resume", code: pendingRoom });
    } else if (S.queueMode) {
      wsSend({ t: "queue:join", mode: S.queueMode });
      if (reconnecting) hideReconnect();
    } else if (reconnecting) {
      hideReconnect();
    }
    wsSend({ t: "friend:list" });
  };
  ws.onmessage = (event) => {
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    handleMessage(msg);
  };
  ws.onclose = (event) => {
    wsReady = false;
    stopPing();
    if (wsIntentional) return;
    if (event.code === 4002) {
      toast(event.reason || "账号已在其他设备进入对战");
      return;
    }
    if (S.started) {
      reconnecting = true;
      showReconnect("网络连接已断开，正在重连…", "重连成功后才能继续操作");
      if (reconnectSlowTimer) clearTimeout(reconnectSlowTimer);
      reconnectSlowTimer = setTimeout(() => {
        if (reconnecting) $("pvpReconnectSub").textContent = "重连较慢，请检查网络（仍在自动重试）";
      }, 8000);
    }
    if (S.battle && !S.battle.root.hidden) toast("连接中断，正在重连…");
    scheduleReconnect();
  };
  ws.onerror = () => {};
}

function scheduleReconnect() {
  if (wsRetryTimer || wsIntentional) return;
  wsRetry = Math.min(wsRetry + 1, 5);
  const delay = Math.min(8000, 600 * Math.pow(1.7, wsRetry - 1));
  wsRetryTimer = setTimeout(() => {
    wsRetryTimer = null;
    if (S.started) connectWs();
  }, delay);
}

function closeWs() {
  wsIntentional = true;
  if (wsRetryTimer) clearTimeout(wsRetryTimer);
  wsRetryTimer = null;
  stopPing();
  if (ws) ws.close();
  ws = null;
  wsReady = false;
}

function startPing() {
  stopPing();
  pingTimer = setInterval(() => {
    lastPingAt = Date.now();
    wsSend({ t: "ping" });
  }, 5000);
}

function stopPing() {
  if (pingTimer) clearInterval(pingTimer);
  pingTimer = null;
}

// ---------------------------------------------------------------- 页面路由
function switchPage(page) {
  S.page = page;
  document.querySelectorAll(".pvp-tab").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.tab === page);
  });
  document.querySelectorAll(".pvp-page").forEach((section) => {
    show(section, section.dataset.page === page);
  });
  if (page === "friends") {
    wsSend({ t: "friend:list" });
    renderFriends();
  } else if (page === "records") {
    loadRecords();
    loadLeaderboard();
  }
}

// ---------------------------------------------------------------- 账号与资料
async function loadProfile() {
  const data = await pvpApi("/profile");
  S.me = data.user;
  S.profile = data.profile;
  renderMe();
}

function renderMe() {
  if (!S.me) return;
  const name = S.me.name || "玩家";
  $("pvpAvatar").textContent = name.slice(0, 1).toUpperCase();
  $("pvpName").textContent = name;
  const p = S.profile || {};
  const rank = pvpRank(p.rating || 1000);
  $("pvpRank").textContent = `${rank.name} · ${p.rating || 1000}`;
  $("pvpHeroRank").textContent = rank.name;
  if (document.querySelector(".pvp-tab.active")?.dataset.tab === "records") renderStats();
}

function renderStats() {
  const p = S.profile || {};
  $("pvpStatRating").textContent = p.rating || 1000;
  $("pvpStatPeak").textContent = p.peak || 1000;
  $("pvpStatWinRate").textContent = `${p.winRate || 0}%`;
  $("pvpStatStreak").textContent = p.streak || 0;
}

function showGate() {
  show($("pvpBoot"), false);
  show($("pvpLobby"), false);
  show($("pvpGate"), true);
}

async function startApp(user) {
  if (S.started) return;
  S.started = true;
  show($("pvpGate"), false);
  show($("pvpBoot"), false);
  show($("pvpLobby"), true);
  switchPage("battle");
  try {
    await loadProfile();
  } catch (err) {
    if (err.status === 401) {
      S.started = false;
      showGate();
      return;
    }
    toast(err.message);
  }
  connectWs();
}

// ---------------------------------------------------------------- 消息分发
function handleMessage(msg) {
  switch (msg.t) {
    case "hello":
      if (msg.user) {
        S.me = msg.user;
        S.profile = msg.profile || S.profile;
        renderMe();
      }
      break;
    case "profile":
      if (msg.profile) {
        S.profile = msg.profile;
        renderMe();
      }
      break;
    case "pong":
      if (lastPingAt) latency = Math.max(0, Date.now() - lastPingAt);
      $("pvpPing").textContent = latency ? `${latency}ms` : "";
      break;
    case "friend:list":
      S.friends = msg.friends || [];
      S.incoming = msg.incoming || [];
      S.outgoing = msg.outgoing || [];
      for (const friend of S.friends) {
        S.presence[friend.id] = friend.online ? (friend.status || "lobby") : "offline";
      }
      renderFriends();
      if (S.room) renderInviteSelect(S.room);
      break;
    case "presence":
      if (msg.userId) S.presence[msg.userId] = msg.status;
      renderFriends();
      if (S.room) renderInviteSelect(S.room);
      break;
    case "invite": {
      const from = msg.from || {};
      if (window.confirm(`${from.name || "好友"} 邀请你进行${msg.mode === "realtime" ? "实时" : "回合制"}对战，是否进入房间？`)) {
        wsSend({ t: "room:join", code: msg.code });
      }
      break;
    }
    case "invite:sent": {
      const friend = S.friends.find((f) => f.id === Number(msg.to));
      toast(friend ? `已邀请 ${friend.name}` : "邀请已发送", "ok");
      break;
    }
    case "queue":
      if (msg.state === "searching") {
        S.queueMode = msg.mode;
        S.queueSince = msg.since || Date.now();
        showQueue(msg.mode, S.queueSince, msg.era || S.era);
      } else {
        hideQueue();
      }
      break;
    case "match:found":
      hideQueue();
      S.queueMode = null;
      S.roomCode = msg.code;
      sessionStorage.setItem(ROOM_KEY, msg.code);
      toast(`已找到对手（${pvpEraName(msg.era)}），正在进入房间…`);
      break;
    case "room:state":
      if (msg.message) toast(msg.message);
      renderRoom(msg.room);
      if (reconnecting) hideReconnect();
      break;
    case "room:rematch":
      if (msg.waiting) toast("等待对手确认再来一局…");
      break;
    case "chat:message":
      appendChat(msg);
      break;
    case "chat:history":
      S.chat = (msg.messages || []).slice(-CHAT_MAX);
      if (!S.chatRoom) S.chatRoom = S.roomCode || S.room?.code || null;
      S.chatUnread = 0;
      updateChatBadge();
      renderChats(true);
      break;
    case "room:closed":
      clearRoom();
      hideRoomModal();
      if (reconnecting) hideReconnect();
      if (S.battle && !S.ignoreEnd) {
        S.ignoreEnd = true;
        battleView()?.dispose();
        show($("pvpResult"), false);
        show($("pvpLobby"), true);
      }
      if (msg.reason) toast(msg.reason);
      break;
    case "battle:start":
      onBattleStart(msg);
      if (reconnecting) hideReconnect();
      break;
    case "battle:resume":
      onBattleResume(msg);
      if (reconnecting) hideReconnect();
      break;
    case "battle:state":
      battleView()?.applyState(msg.state);
      break;
    case "battle:events":
      battleView()?.handleEvents(msg.events);
      break;
    case "battle:end":
      onBattleEnd(msg.result);
      if (reconnecting) hideReconnect();
      break;
    case "opponent:offline":
      toast(`对手掉线，等待重连（${msg.seconds}s）`);
      battleView()?.handleEvents([{ type: "skip", team: -1 }]);
      break;
    case "opponent:online":
      toast("对手已重连");
      break;
    case "battle:error":
    case "error":
      if (msg.message) toast(msg.message);
      if (S.queueMode && /匹配|队列/.test(msg.message || "")) hideQueue();
      if (/邀请|在线|好友/.test(msg.message || "")) {
        $("pvpInviteBtn").textContent = "邀请好友";
        if (S.room) renderInviteSelect(S.room);
      }
      if (reconnecting) showReconnectFailed(msg.message || "无法恢复对局，请返回大厅");
      break;
    case "kicked":
      S.started = false;
      closeWs();
      showGate();
      toast(msg.reason || "账号已在其他设备登录");
      break;
    default:
      break;
  }
}

// ---------------------------------------------------------------- 队列
let queueTimer = null;

function queueRange(since) {
  const waited = Math.floor((Date.now() - since) / 1000);
  if (waited >= 45) return Infinity;
  return Math.min(500, 100 + Math.floor(waited / 5) * 50);
}

function showQueue(mode, since, era = S.era) {
  S.queueMode = mode;
  S.queueSince = since;
  setQueueBusy(true);
  show($("pvpQueue"), true);
  $("pvpQueueTitle").textContent = mode === "realtime" ? "正在匹配实时对战" : "正在匹配回合制";
  if (queueTimer) clearInterval(queueTimer);
  const tick = () => {
    const waited = Math.max(0, Math.floor((Date.now() - since) / 1000));
    const range = queueRange(since);
    const eraText = pvpEraName(era);
    $("pvpQueueSub").textContent = range === Infinity
      ? `${eraText} · 已等待 ${waited} 秒 · 已取消分差限制`
      : `${eraText} · 已等待 ${waited} 秒 · 当前分差 ±${range}`;
  };
  tick();
  queueTimer = setInterval(tick, 500);
}

function hideQueue() {
  show($("pvpQueue"), false);
  if (queueTimer) clearInterval(queueTimer);
  queueTimer = null;
  S.queueMode = null;
  setQueueBusy(false);
}

function setQueueBusy(busy) {
  document.querySelectorAll("[data-queue]").forEach((btn) => { btn.disabled = busy; });
  const chips = $("pvpEraChips");
  if (chips) chips.classList.toggle("busy", busy);
}

function joinQueue(mode) {
  if (!wsReady) {
    toast("正在连接对战服务，请稍候");
    connectWs();
    return;
  }
  if (S.queueMode) return toast("已在匹配中，请先取消当前匹配");
  if (S.room) return toast("请先退出当前房间");
  S.queueMode = mode;
  setQueueBusy(true);
  wsSend({ t: "queue:join", mode, era: S.era });
  showQueue(mode, Date.now(), S.era);
}

// 渲染时代选择胶囊（随机 / 石器 / 铁骑 / 火器 / 机械 / 修仙）
function renderEraChips() {
  const host = $("pvpEraChips");
  if (!host) return;
  host.innerHTML = PVP_ERAS.map((era) => (
    `<button class="pvp-era-chip${S.era === era.id ? " active" : ""}" type="button"
      data-era="${era.id}" title="${esc(era.name)}" style="--era:${era.color}">${esc(era.short)}</button>`
  )).join("");
}

function setEra(era) {
  if (S.queueMode) return toast("匹配中不能切换时代，请先取消匹配");
  S.era = era;
  renderEraChips();
}

// ---------------------------------------------------------------- 聊天
function chatTime(at) {
  const d = new Date(at || Date.now());
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function renderChatList(el, forceBottom = false) {
  if (!el) return;
  const stick = forceBottom || el.clientHeight === 0
    || el.scrollHeight - el.scrollTop - el.clientHeight < 24;
  el.textContent = "";
  if (!S.chat.length) {
    const empty = document.createElement("div");
    empty.className = "pvp-chat-empty";
    empty.textContent = "还没有消息，打个招呼吧";
    el.appendChild(empty);
    return;
  }
  for (const msg of S.chat.slice(-CHAT_MAX)) {
    const row = document.createElement("div");
    row.className = "pvp-chat-line";
    if (msg.from?.id === S.me?.id) row.classList.add("me");
    const name = document.createElement("b");
    name.textContent = msg.from?.name || "玩家";
    const text = document.createElement("span");
    text.textContent = msg.text || "";
    const time = document.createElement("time");
    time.textContent = chatTime(msg.at);
    row.append(name);
    if (msg.quick) {
      const voice = document.createElement("em");
      voice.className = "pvp-chat-voice";
      voice.textContent = "语音";
      row.appendChild(voice);
    }
    row.append(text, time);
    el.appendChild(row);
  }
  if (stick) el.scrollTop = el.scrollHeight;
}

function renderChats(forceBottom = false) {
  renderChatList($("pvpRoomChatList"), forceBottom);
  renderChatList($("pvpChatList"), forceBottom);
}

function updateChatBadge() {
  const badge = $("pvpChatBadge");
  if (!badge) return;
  badge.textContent = S.chatUnread > 99 ? "99+" : String(S.chatUnread);
  badge.hidden = !S.chatUnread;
}

function appendChat(msg) {
  if (!msg || typeof msg.text !== "string") return;
  S.chat.push(msg);
  if (S.chat.length > CHAT_MAX) S.chat.splice(0, S.chat.length - CHAT_MAX);
  renderChats();
  if (S.battle && !S.battle.root.hidden) {
    S.battle.showChat?.(msg);
    if (!S.chatOpen && msg.from?.id !== S.me?.id) {
      S.chatUnread += 1;
      updateChatBadge();
    }
  }
}

function resetChat(code) {
  S.chat = [];
  S.chatRoom = code || null;
  S.chatUnread = 0;
  updateChatBadge();
  renderChats(true);
}

function openBattleChat(focus = false) {
  if (!S.battle || S.battle.root.hidden) return;
  show($("pvpChatBackdrop"), true);
  show($("pvpChatPanel"), true);
  S.chatOpen = true;
  S.chatUnread = 0;
  updateChatBadge();
  renderChatList($("pvpChatList"), true);
  if (focus) setTimeout(() => $("pvpChatInput")?.focus(), 20);
}

function closeBattleChat() {
  S.chatOpen = false;
  show($("pvpChatBackdrop"), false);
  show($("pvpChatPanel"), false);
}

function toggleBattleChat() {
  if (S.chatOpen) closeBattleChat();
  else openBattleChat(true);
}

function renderQuickChat() {
  for (const host of [$("pvpRoomChatQuick"), $("pvpChatQuick")]) {
    if (!host) continue;
    host.textContent = "";
    for (const text of QUICK_CHAT) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "pvp-chat-quick-btn";
      btn.dataset.quick = text;
      btn.textContent = text;
      host.appendChild(btn);
    }
  }
}

function sendChat(raw, input, quick = false) {
  const text = String(raw == null ? "" : raw).replace(/\s+/g, " ").trim().slice(0, 120);
  if (!text) return;
  if (!wsReady) return toast("正在连接对战服务，请稍候");
  if (!S.room) return toast("你不在房间中");
  wsSend({ t: "chat:send", text, ...(quick ? { quick: true } : {}) });
  if (input) {
    input.value = "";
    input.focus();
  }
}

// ---------------------------------------------------------------- 房间
function renderRoom(room) {
  if (!room) return;
  S.room = room;
  S.roomCode = room.code;
  sessionStorage.setItem(ROOM_KEY, room.code);
  if (S.chatRoom !== room.code) resetChat(room.code);
  if (room.status === "playing") {
    hideRoomModal();
    return;
  }
  if (room.status === "over") {
    hideRoomModal();
    return;
  }
  show($("pvpRoomModal"), true);
  $("pvpRoomMode").textContent = `${room.rated ? "排位" : "好友房"} · ${room.mode === "realtime" ? "实时开火" : "回合制"}`;
  $("pvpRoomCode").textContent = room.code;
  const self = room.players.find((p) => p.id === S.me?.id);
  const isHost = room.hostId === S.me?.id;
  const hasBot = room.players.some((p) => p.bot);
  const host = $("pvpRoomPlayers");
  host.innerHTML = room.players.map((p) => `
    <div class="pvp-room-player">
      <b>${esc(p.name)}${p.id === S.me?.id ? "（你）" : ""}${p.bot ? '<span class="pvp-bot-tag">机器人</span>' : ""}</b>
      <span class="${p.ready ? "pvp-ready-ok" : ""}">${p.ready ? "已准备" : p.connected ? "未准备" : "离线"}</span>
    </div>`).join("") + (room.players.length < 2 ? `
    <div class="pvp-room-player"><b>等待好友加入…</b><span>也可以添加机器人陪练</span></div>` : "");
  const readyBtn = $("pvpReadyBtn");
  readyBtn.textContent = self?.ready ? "取消准备" : "准备";
  readyBtn.disabled = room.status !== "waiting" || room.players.length < 2;
  $("pvpRoomHint").textContent = room.status === "countdown"
    ? "双方已准备，3 秒后开始…"
    : room.players.length < 2
      ? "把房间码发给好友，或添加机器人陪练。"
      : hasBot
        ? "机器人已就位，准备后开始；好友进房会自动替换机器人，也可手动移除。"
        : "双方准备后立即开始。";
  const canManageBot = isHost && (room.status === "waiting" || room.status === "countdown");
  show($("pvpAddBotBtn"), canManageBot && (hasBot || room.players.length < 2));
  $("pvpAddBotBtn").textContent = hasBot ? "移除机器人" : "添加机器人陪练";
  renderInviteSelect(room);
  renderRoomSettings(room);
}

/** 主题化下拉：关闭除 except 之外的所有菜单 */
function closeDd(except) {
  document.querySelectorAll(".pvp-dd.open").forEach((dd) => {
    if (dd === except) return;
    dd.classList.remove("open");
    const menu = dd.querySelector(".pvp-dd-menu");
    if (menu) menu.hidden = true;
    dd.querySelector(".pvp-dd-btn")?.setAttribute("aria-expanded", "false");
  });
}

/** 主题化下拉：写入选项与当前值 */
function renderDd(id, options, value, disabled) {
  const root = $(id);
  if (!root) return;
  const list = options.length ? options : [{ value: "", label: "暂无" }];
  const current = list.find((o) => String(o.value) === String(value)) || list[0];
  root.dataset.value = current.value;
  root.querySelector(".pvp-dd-value").textContent = current.label;
  const menu = root.querySelector(".pvp-dd-menu");
  menu.innerHTML = list.map((o) => (
    `<button type="button" class="pvp-dd-opt${String(o.value) === String(current.value) ? " active" : ""}" data-dd-value="${esc(o.value)}">${esc(o.label)}</button>`
  )).join("");
  menu.hidden = true;
  const btn = root.querySelector(".pvp-dd-btn");
  btn.disabled = !!disabled;
  btn.setAttribute("aria-expanded", "false");
  root.classList.remove("open");
}

/** 主题化下拉：展开/收起 */
function toggleDd(root) {
  if (!root) return;
  if (root.classList.contains("open")) {
    closeDd();
    return;
  }
  closeDd(root);
  root.classList.add("open");
  root.querySelector(".pvp-dd-menu").hidden = false;
  root.querySelector(".pvp-dd-btn").setAttribute("aria-expanded", "true");
}

/** 房间设置：房主可改，客人只读；改动即时同步给双方 */
function renderRoomSettings(room) {
  const host = $("pvpRoomSettings");
  if (!host) return;
  const isHost = room.hostId === S.me?.id;
  const editable = isHost && room.status === "waiting";
  const settings = room.settings || {};
  const era = settings.era || room.era || "stone";
  const eras = PVP_ERAS.filter((e) => e.id !== "random");
  renderDd("pvpSetEra", eras.map((e) => ({ value: e.id, label: e.name })), era, !editable);

  const maps = pvpMapsForEra(era);
  renderDd(
    "pvpSetMap",
    maps.map((m) => ({ value: m.key, label: m.name })),
    settings.mapKey || (maps[0]?.key || ""),
    !editable,
  );

  const pool = pvpWeaponPool(era);
  const chosen = new Set(settings.weapons?.length ? settings.weapons : pool);
  $("pvpSetWeapons").innerHTML = pool.map((id) => (
    `<label class="pvp-weapon-chip${chosen.has(id) ? " on" : ""}">
      <input type="checkbox" data-weapon="${id}"${chosen.has(id) ? " checked" : ""}${editable ? "" : " disabled"}>
      <span>${esc(WEAPONS[id]?.name || id)}</span>
    </label>`
  )).join("");
  $("pvpSetUnits").textContent = settings.unitCount || 3;
  host.querySelectorAll("[data-unit]").forEach((btn) => { btn.disabled = !editable; });
  renderDd(
    "pvpSetTimer",
    [{ value: "30", label: "30 秒" }, { value: "0", label: "不限时" }],
    String(settings.turnSeconds === 0 ? 0 : PVP_TURN_SECONDS),
    !editable,
  );
  renderDd(
    "pvpSetCooldown",
    [{ value: "0", label: "正常" }, { value: "1", label: "无冷却" }],
    settings.noCooldown ? "1" : "0",
    !editable,
  );
  renderDd(
    "pvpSetAmmo",
    [{ value: "0", label: "正常" }, { value: "1", label: "无限" }],
    settings.infiniteAmmo ? "1" : "0",
    !editable,
  );
  $("pvpSetHint").textContent = editable
    ? "房主可调整时代、场景、武器、族人数与回合限时（最多 5 名）。"
    : "房主设置（只读）：开战后按此配置生成场景与武器栏。";
}

function collectRoomSettings() {
  const room = S.room || {};
  const weapons = [...$("pvpSetWeapons").querySelectorAll("[data-weapon]:checked")].map((el) => el.dataset.weapon);
  return {
    era: $("pvpSetEra").dataset.value || room.settings?.era || "stone",
    mapKey: $("pvpSetMap").dataset.value || "",
    weapons,
    unitCount: Number($("pvpSetUnits").textContent) || 3,
    turnSeconds: Number($("pvpSetTimer").dataset.value) === 0 ? 0 : PVP_TURN_SECONDS,
    noCooldown: $("pvpSetCooldown").dataset.value === "1",
    infiniteAmmo: $("pvpSetAmmo").dataset.value === "1",
  };
}

function hideRoomModal() {
  show($("pvpRoomModal"), false);
}

function clearRoom() {
  S.room = null;
  S.roomCode = null;
  sessionStorage.removeItem(ROOM_KEY);
  resetChat(null);
}

function renderInviteSelect(room) {
  const select = $("pvpInviteSelect");
  const btn = $("pvpInviteBtn");
  const hint = $("pvpInviteHint");
  if (!select || !btn) return;
  const players = room?.players || [];
  const friends = S.friends
    .filter((f) => !players.some((p) => p.id === f.id))
    .map((f) => ({ ...f, online: Boolean(S.presence[f.id] && S.presence[f.id] !== "offline") }))
    .sort((a, b) => Number(b.online) - Number(a.online) || String(a.name || "").localeCompare(String(b.name || "")));
  const online = friends.filter((f) => f.online);
  if (!friends.length) {
    select.innerHTML = `<option value="">暂无好友</option>`;
    btn.disabled = true;
    if (hint) hint.textContent = "还没有好友，先在好友页添加";
    return;
  }
  select.innerHTML = friends.map((f) => {
    const status = !f.online ? "离线" : S.presence[f.id] === "battle" ? "对战中" : S.presence[f.id] === "queue" ? "匹配中" : "在线";
    return `<option value="${f.id}"${f.online ? "" : " disabled"}>${esc(f.name)} · ${status} · ${f.rating || 1000} 分</option>`;
  }).join("");
  if (online.length) select.value = String(online[0].id);
  btn.disabled = !online.length;
  if (hint) {
    hint.textContent = online.length
      ? `可邀请 ${online.length} 位在线好友（对方需停留在联机页）`
      : "好友都不在线；需对方打开联机页后才能邀请";
  }
}

// ---------------------------------------------------------------- 好友
function relationLabel(relation) {
  if (relation === "friend") return "已是好友";
  if (relation === "pending_out") return "已申请";
  if (relation === "pending_in") return "待你处理";
  return "";
}

function renderFriends() {
  const dot = $("pvpFriendDot");
  show(dot, S.incoming.length > 0);
  $("pvpRequestCount").textContent = `${S.incoming.length} 条待处理`;
  $("pvpFriendCount").textContent = `${S.friends.length} / 100`;

  $("pvpRequests").innerHTML = S.incoming.length ? S.incoming.map((r) => `
    <div class="pvp-row">
      <span class="avatar">${esc((r.name || "玩").slice(0, 1))}</span>
      <div class="pvp-row-meta">
        <b>${esc(r.name)}</b>
        <span>${r.rating || 1000} 分${r.message ? " · " + esc(r.message) : ""}</span>
      </div>
      <div class="pvp-row-actions">
        <button class="btn primary" data-accept="${r.id}" type="button">同意</button>
        <button class="btn ghost" data-decline="${r.id}" type="button">拒绝</button>
      </div>
    </div>`).join("") : `<div class="pvp-empty">暂无好友申请</div>`;

  $("pvpFriends").innerHTML = S.friends.length ? S.friends.map((f) => {
    const status = S.presence[f.id] || "offline";
    const online = status !== "offline";
    return `
    <div class="pvp-row">
      <span class="avatar">${esc((f.name || "玩").slice(0, 1))}</span>
      <div class="pvp-row-meta">
        <b>${esc(f.name)}</b>
        <span class="pvp-online ${online ? "" : "off"}">${online ? (status === "battle" ? "对战中" : status === "queue" ? "匹配中" : "在线") : "离线"} · ${f.rating || 1000} 分</span>
      </div>
      <div class="pvp-row-actions">
        <button class="btn" data-invite="${f.id}" type="button" ${online ? "" : "disabled"}>邀请</button>
        <button class="btn ghost" data-delete="${f.id}" type="button">删除</button>
      </div>
    </div>`;
  }).join("") : `<div class="pvp-empty">还没有好友，先搜索昵称添加吧</div>`;

  $("pvpOutgoing").innerHTML = S.outgoing.length ? S.outgoing.map((r) => `
    <div class="pvp-row">
      <span class="avatar">${esc((r.name || "玩").slice(0, 1))}</span>
      <div class="pvp-row-meta"><b>${esc(r.name)}</b><span>等待对方处理</span></div>
    </div>`).join("") : `<div class="pvp-empty">暂无发出的申请</div>`;

  renderInviteSelect(S.room || { players: [] });
}

function bindFriendsEvents() {
  $("pvpSearchResults").addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-add]");
    if (!btn) return;
    btn.disabled = true;
    try {
      const res = await pvpApi("/friends/request", { method: "POST", body: { userId: Number(btn.dataset.add) } });
      toast(res.status === "accepted" ? "已互相添加好友" : "好友申请已发送", "ok");
      wsSend({ t: "friend:list" });
      btn.textContent = res.status === "accepted" ? "已是好友" : "已申请";
      btn.disabled = true;
    } catch (err) {
      toast(err.message);
      btn.disabled = false;
    }
  });
  $("pvpRequests").addEventListener("click", async (e) => {
    const accept = e.target.closest("[data-accept]");
    const decline = e.target.closest("[data-decline]");
    if (!accept && !decline) return;
    try {
      if (accept) {
        await pvpApi("/friends/accept", { method: "POST", body: { id: Number(accept.dataset.accept) } });
        toast("已添加好友", "ok");
      } else {
        await pvpApi("/friends/decline", { method: "POST", body: { id: Number(decline.dataset.decline) } });
      }
      wsSend({ t: "friend:list" });
    } catch (err) {
      toast(err.message);
    }
  });
  $("pvpFriends").addEventListener("click", async (e) => {
    const invite = e.target.closest("[data-invite]");
    const del = e.target.closest("[data-delete]");
    if (invite) {
      wsSend({ t: "invite:send", to: Number(invite.dataset.invite), mode: S.room?.mode || "turn" });
      return;
    }
    if (del) {
      if (!window.confirm("确定删除该好友？")) return;
      try {
        await pvpApi("/friends/delete", { method: "POST", body: { userId: Number(del.dataset.delete) } });
        toast("已删除好友");
        wsSend({ t: "friend:list" });
      } catch (err) {
        toast(err.message);
      }
    }
  });
  $("pvpSearchForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const q = $("pvpSearchInput").value.trim();
    if (!q) return;
    try {
      const data = await pvpApi(`/search?q=${encodeURIComponent(q)}`);
      $("pvpSearchResults").innerHTML = data.entries.length ? data.entries.map((u) => {
        const label = relationLabel(u.relation);
        return `
        <div class="pvp-row">
          <span class="avatar">${esc((u.name || "玩").slice(0, 1))}</span>
          <div class="pvp-row-meta"><b>${esc(u.name)}</b><span>${u.rating || 1000} 分 · ${u.rank || pvpRank(u.rating).name} · ID ${u.id}</span></div>
          <div class="pvp-row-actions">
            ${label ? `<button class="btn" type="button" disabled>${label}</button>`
              : `<button class="btn primary" data-add="${u.id}" type="button">添加</button>`}
          </div>
        </div>`;
      }).join("") : `<div class="pvp-empty">没有找到匹配的玩家</div>`;
    } catch (err) {
      toast(err.message);
    }
  });
}

// ---------------------------------------------------------------- 战绩
let recordSub = "history";

async function loadRecords() {
  try {
    const data = await pvpApi("/records");
    S.profile = data.profile || S.profile;
    renderStats();
    $("pvpRecords").innerHTML = data.records.length ? data.records.map((r) => {
      const resultText = r.result === "win" ? "胜" : r.result === "loss" ? "负" : "平";
      const delta = r.rated ? `${r.delta > 0 ? "+" : ""}${r.delta}` : "友谊赛";
      return `
      <div class="pvp-row pvp-record-row">
        <span class="pvp-record-result ${r.result}">${resultText}</span>
        <div class="pvp-row-meta">
          <b>${esc(r.opponent.name)} · ${r.mode === "realtime" ? "实时" : "回合制"}</b>
          <span>${new Date(r.createdAt * 1000).toLocaleString()} · ${r.reason || ""} · ${Math.round((r.duration || 0) / 60)} 分钟</span>
        </div>
        <span class="pvp-delta ${r.delta > 0 ? "up" : r.delta < 0 ? "down" : ""}">${delta}</span>
      </div>`;
    }).join("") : `<div class="pvp-empty">还没有对战记录</div>`;
  } catch (err) {
    toast(err.message);
  }
}

async function loadLeaderboard() {
  try {
    const data = await pvpApi("/leaderboard");
    $("pvpLeaderboard").innerHTML = data.entries.length ? data.entries.map((e) => `
      <div class="pvp-row">
        <span class="pvp-record-result">#${e.rank}</span>
        <div class="pvp-row-meta">
          <b>${esc(e.name)}${e.me ? "（你）" : ""}</b>
          <span>${e.tier} · ${e.matches} 场 · 胜率 ${e.winRate}%</span>
        </div>
        <b>${e.rating}</b>
      </div>`).join("") : `<div class="pvp-empty">还没有人上榜</div>`;
  } catch (err) {
    toast(err.message);
  }
}

// ---------------------------------------------------------------- 战斗
function battleView() {
  return S.battle;
}

function ensureBattle() {
  if (S.battle) return S.battle;
  S.battle = new PvpBattleView({
    fire: (weapon, angle, power) => wsSend({ t: "battle:fire", weapon, angle, power }),
    input: (move) => wsSend({ t: "battle:input", move }),
    jump: () => wsSend({ t: "battle:jump" }),
    switchUnit: (index) => wsSend({ t: "battle:switch", ...(Number.isInteger(index) ? { index } : {}) }),
    leave: () => {
      wsSend({ t: "room:leave" });
      S.ignoreEnd = true;
      S.battle.dispose();
      clearRoom();
      hideRoomModal();
      show($("pvpLobby"), true);
    },
    end: () => {},
  });
  return S.battle;
}

function onBattleStart(msg) {
  hideQueue();
  hideRoomModal();
  S.ignoreEnd = false;
  S.result = null;
  if (msg.room?.code) S.roomCode = msg.room.code;
  else if (S.room?.code) S.roomCode = S.room.code;
  if (S.roomCode) sessionStorage.setItem(ROOM_KEY, S.roomCode);
  closeBattleChat();
  S.chatUnread = 0;
  updateChatBadge();
  const battle = ensureBattle();
  battle.begin({ ...msg, room: S.room || msg.room });
  battle.setRoom(S.room || msg.room);
  show($("pvpResult"), false);
}

function onBattleResume(msg) {
  hideQueue();
  hideRoomModal();
  S.ignoreEnd = false;
  S.room = msg.room || S.room;
  closeBattleChat();
  S.chatUnread = 0;
  updateChatBadge();
  const battle = ensureBattle();
  battle.begin({ ...msg, room: msg.room });
  battle.setRoom(msg.room || S.room);
  show($("pvpResult"), false);
}

function onBattleEnd(result) {
  if (!result) return;
  S.result = result;
  battleView()?.setResult(result);
  if (S.ignoreEnd) {
    S.ignoreEnd = false;
    return;
  }
  showResult(result);
  if (result.rated) {
    sessionStorage.removeItem(ROOM_KEY);
    clearRoom();
  }
  loadProfile().catch(() => {});
  if (S.page === "records") loadRecords();
}

function showResult(result) {
  const title = $("pvpResultTitle");
  const mine = result.winner === result.you ? "win" : result.winner < 0 ? "draw" : "loss";
  title.textContent = mine === "win" ? "胜利" : mine === "draw" ? "平局" : "失败";
  title.style.color = mine === "win" ? "#7fe0a8" : mine === "draw" ? "#ffd25e" : "#ff9d9d";
  $("pvpResultReason").textContent = result.reason || "对局结束";
  let deltaText = "友谊赛不计分";
  if (result.ratingError) deltaText = "积分结算中，请稍后刷新";
  else if (result.rated && typeof result.delta === "number") {
    deltaText = `${result.delta > 0 ? "+" : ""}${result.delta} 分 · 当前 ${result.rating}`;
  } else if (result.rated) {
    deltaText = `当前 ${result.rating} 分`;
  }
  $("pvpResultDelta").textContent = deltaText;
  const stats = result.stats || {};
  const players = result.players || [];
  const opp = players.find((p) => p.team !== result.you);
  $("pvpResultStats").innerHTML = `
    造成伤害 <b>${stats.damage || 0}</b> · 击杀 <b>${stats.kills || 0}</b><br>
    对手：<b>${esc(opp?.name || "对手")}</b> · ${opp?.rating || 0} 分 · 用时 ${Math.round((result.duration || 0) / 60)} 分钟`;
  const rematch = $("pvpRematchBtn");
  show(rematch, Boolean(S.room) && !S.room.rated);
  show($("pvpResult"), true);
}

// ---------------------------------------------------------------- 事件绑定
function bindUi() {
  $("pvpLoginBtn").addEventListener("click", () => account.open("login"));
  $("pvpTabs").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-tab]");
    if (btn) switchPage(btn.dataset.tab);
  });

  document.querySelectorAll("[data-queue]").forEach((btn) => {
    btn.addEventListener("click", () => joinQueue(btn.dataset.queue));
  });
  $("pvpEraChips").addEventListener("click", (e) => {
    const chip = e.target.closest("[data-era]");
    if (chip) setEra(chip.dataset.era);
  });
  renderEraChips();
  $("pvpQueueCancel").addEventListener("click", () => {
    wsSend({ t: "queue:leave" });
    hideQueue();
  });

  document.querySelectorAll("[data-create-room]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (!wsReady) return toast("正在连接对战服务，请稍候");
      const era = S.era && S.era !== "random" ? S.era : "stone";
      wsSend({
        t: "room:create",
        mode: btn.dataset.createRoom,
        settings: { era, mapKey: "", weapons: [], unitCount: 3, turnSeconds: PVP_TURN_SECONDS, noCooldown: false, infiniteAmmo: false },
      });
    });
  });
  $("pvpRoomSettings").addEventListener("change", (e) => {
    const room = S.room;
    if (!room || room.hostId !== S.me?.id || room.status !== "waiting") return;
    if (!e.target.matches("[data-weapon]")) return;
    const settings = collectRoomSettings();
    if (!settings.weapons.length) {
      toast("至少保留一把武器");
      renderRoomSettings(room);
      return;
    }
    wsSend({ t: "room:settings", settings });
  });
  $("pvpRoomSettings").addEventListener("click", (e) => {
    const ddBtn = e.target.closest(".pvp-dd-btn");
    if (ddBtn && !ddBtn.disabled) {
      toggleDd(ddBtn.closest(".pvp-dd"));
      return;
    }
    const opt = e.target.closest("[data-dd-value]");
    if (opt) {
      const root = opt.closest(".pvp-dd");
      const value = opt.dataset.ddValue;
      closeDd();
      if (!root || root.dataset.value === value) return;
      const room = S.room;
      if (!room || room.hostId !== S.me?.id || room.status !== "waiting") return;
      root.dataset.value = value;
      root.querySelector(".pvp-dd-value").textContent = opt.textContent;
      const settings = collectRoomSettings();
      if (root.id === "pvpSetEra") {
        settings.mapKey = "";
        settings.weapons = [];
      }
      wsSend({ t: "room:settings", settings });
      return;
    }
    const btn = e.target.closest("[data-unit]");
    if (!btn || btn.disabled) return;
    const room = S.room;
    if (!room || room.hostId !== S.me?.id || room.status !== "waiting") return;
    const cur = Number($("pvpSetUnits").textContent) || 3;
    const next = Math.max(PVP_UNIT_MIN, Math.min(PVP_UNIT_MAX, cur + Number(btn.dataset.unit)));
    if (next === cur) return;
    $("pvpSetUnits").textContent = next;
    const settings = collectRoomSettings();
    settings.unitCount = next;
    wsSend({ t: "room:settings", settings });
  });
  document.addEventListener("click", (e) => {
    if (!e.target.closest(".pvp-dd")) closeDd();
  });
  $("pvpJoinForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const code = $("pvpJoinCode").value.trim().toUpperCase();
    if (code.length !== 6) return toast("请输入 6 位房间码");
    if (!wsReady) return toast("正在连接对战服务，请稍候");
    wsSend({ t: "room:join", code });
  });

  $("pvpRoomClose").addEventListener("click", () => {
    wsSend({ t: "room:leave" });
    clearRoom();
    hideRoomModal();
  });
  $("pvpRoomChatForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const input = $("pvpRoomChatInput");
    sendChat(input.value, input);
  });
  renderQuickChat();
  const quickSend = (e) => {
    const btn = e.target.closest("[data-quick]");
    if (btn) sendChat(btn.dataset.quick, null, true);
  };
  $("pvpRoomChatQuick").addEventListener("click", quickSend);
  $("pvpChatQuick").addEventListener("click", quickSend);
  $("pvpChatBtn").addEventListener("click", toggleBattleChat);
  $("pvpChatClose").addEventListener("click", closeBattleChat);
  $("pvpChatBackdrop").addEventListener("click", closeBattleChat);
  $("pvpChatForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const input = $("pvpChatInput");
    sendChat(input.value, input);
  });
  document.addEventListener("keydown", (e) => {
    if (!S.battle || S.battle.root.hidden) return;
    if (e.key === "Escape" && S.chatOpen) {
      closeBattleChat();
      return;
    }
    const tag = e.target?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA") return;
    if (e.key === "Enter") {
      e.preventDefault();
      openBattleChat(true);
    }
  });
  $("pvpReadyBtn").addEventListener("click", () => {
    const self = S.room?.players.find((p) => p.id === S.me?.id);
    wsSend({ t: "room:ready", ready: !self?.ready });
  });
  $("pvpAddBotBtn").addEventListener("click", () => {
    if (!wsReady) return toast("正在连接对战服务，请稍候");
    const hasBot = S.room?.players.some((p) => p.bot);
    wsSend({ t: hasBot ? "room:removebot" : "room:addbot" });
  });
  $("pvpReconnectBack").addEventListener("click", () => {
    hideReconnect();
    sessionStorage.removeItem(ROOM_KEY);
    S.ignoreEnd = true;
    battleView()?.dispose();
    S.room = null;
    S.roomCode = null;
    hideRoomModal();
    show($("pvpResult"), false);
    show($("pvpLobby"), true);
    loadProfile().catch(() => {});
  });
  $("pvpCopyCode").addEventListener("click", async () => {
    const code = S.room?.code;
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      toast("房间码已复制", "ok");
    } catch {
      toast(`房间码：${code}`);
    }
  });
  $("pvpInviteBtn").addEventListener("click", () => {
    const select = $("pvpInviteSelect");
    const opt = select.selectedOptions?.[0];
    const to = Number(select.value);
    if (!to) return toast("暂无可邀请的好友");
    if (opt?.disabled) return toast("该好友不在线，需对方打开联机页");
    const name = (opt?.textContent || "好友").split(" · ")[0];
    wsSend({ t: "invite:send", to, mode: S.room?.mode || "turn" });
    const btn = $("pvpInviteBtn");
    btn.textContent = "邀请中…";
    btn.disabled = true;
    const hint = $("pvpInviteHint");
    if (hint) hint.textContent = `已向 ${name} 发送邀请，等待对方进入…`;
    setTimeout(() => {
      btn.textContent = "邀请好友";
      if (S.room) renderInviteSelect(S.room);
    }, 1800);
  });

  $("pvpBackLobbyBtn").addEventListener("click", () => {
    wsSend({ t: "room:leave" });
    S.ignoreEnd = true;
    battleView()?.dispose();
    clearRoom();
    show($("pvpResult"), false);
    show($("pvpLobby"), true);
    loadProfile().catch(() => {});
  });
  $("pvpRematchBtn").addEventListener("click", () => {
    wsSend({ t: "room:rematch" });
    show($("pvpResult"), false);
    battleView()?.dispose();
    show($("pvpRoomModal"), true);
  });

  $("pvpRecordTabs").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-sub]");
    if (!btn) return;
    recordSub = btn.dataset.sub;
    document.querySelectorAll("#pvpRecordTabs button").forEach((b) => b.classList.toggle("active", b === btn));
    show($("pvpRecords"), recordSub === "history");
    show($("pvpLeaderboard"), recordSub === "rank");
  });

  bindFriendsEvents();
}

// ---------------------------------------------------------------- 启动
/** 弹窗打开时锁定背景滚动（不支持 :has 的浏览器也能生效） */
function watchModalLock() {
  const sync = () => {
    const open = ["pvpRoomModal", "pvpResult"].some((id) => {
      const el = $(id);
      return el && !el.hidden;
    });
    document.body.classList.toggle("pvp-modal-open", open);
  };
  if (typeof MutationObserver === "function") {
    const mo = new MutationObserver(sync);
    ["pvpRoomModal", "pvpResult"].forEach((id) => {
      const el = $(id);
      if (el) mo.observe(el, { attributes: true, attributeFilter: ["hidden"] });
    });
  }
  sync();
}

async function init() {
  bindUi();
  watchModalLock();
  let user = null;
  try {
    user = await initAccount(document.querySelector("[data-account-chip]"));
  } catch {
    user = null;
  }
  window.addEventListener("gt:auth-changed", (e) => {
    const next = e.detail?.user;
    if (next) {
      S.started = false;
      startApp(next);
    } else {
      S.started = false;
      closeWs();
      battleView()?.dispose();
      showGate();
    }
  });
  if (user) {
    startApp(user);
  } else {
    showGate();
  }
}

init();
