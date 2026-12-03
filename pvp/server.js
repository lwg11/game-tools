/**
 * 石器大战 · PvP 服务入口
 * ------------------------------------------------------------
 * - WebSocket 与静态站点同源（nginx /games/pvp-ws -> 127.0.0.1:8931）
 * - 握手时把浏览器 Cookie 交给 Python 主服务校验，不在这里解析会话
 * - 一个账号同一时间只保留一个战斗连接，后连接踢掉旧连接
 * - 账号/好友/积分/战绩的唯一写入口仍然是 Python + SQLite
 */
import http from "node:http";
import { WebSocketServer } from "ws";
import { MAX_MSG_PER_SEC, MAX_PAYLOAD, PVP_PORT, HEARTBEAT_MS } from "./config.js";
import { pvpApi } from "./python-api.js";
import { Presence } from "./presence.js";
import { RoomManager } from "./rooms.js";

const connections = new Map(); // userId -> ws
const presence = new Presence();
const startedAt = Date.now();

function json(obj) {
  return JSON.stringify(obj);
}

function send(ws, obj) {
  if (ws && ws.readyState === ws.OPEN) ws.send(json(obj));
}

function rejectUpgrade(socket, status, text) {
  try {
    socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch { /* 忽略 */ }
  socket.destroy();
}

/** 同源校验：防止跨站 WebSocket 劫持 */
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    // 只比较主机名：允许同机不同端口（本地开发 Python/PvP 分端口），
    // 跨站域名依然会被拒绝，可防止跨站 WebSocket 劫持。
    return new URL(origin).hostname === new URL(`http://${req.headers.host}`).hostname;
  } catch {
    return false;
  }
}

function onlineCount() {
  let n = 0;
  for (const ws of connections.values()) {
    if (ws.readyState === ws.OPEN) n++;
  }
  return n;
}

/** 好友在线状态变化：只推给好友，避免泄露给陌生人 */
async function notifyFriends(userId, status) {
  try {
    const data = await pvpApi.friends(userId);
    for (const friend of data.friends || []) {
      const peer = connections.get(friend.id);
      if (peer) send(peer, { t: "presence", userId, status });
    }
  } catch { /* 主服务暂时不可用时忽略 */ }
}

// ---------------------------------------------------------------- 房间管理
const rooms = new RoomManager({
  sendTo: (userId, obj) => {
    const ws = connections.get(userId);
    if (ws) send(ws, obj);
  },
  isOnline: (userId) => connections.has(userId),
  getFriendIds: async (userId) => {
    const data = await pvpApi.friends(userId);
    return (data.friends || []).map((f) => f.id);
  },
  submitResult: (payload) => pvpApi.result(payload),
  onStatus: (userId, status) => {
    presence.set(userId, status);
    notifyFriends(userId, status);
  },
});

// ---------------------------------------------------------------- HTTP
const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  if (url.pathname === "/healthz" || url.pathname === "/") {
    const body = json({
      ok: true,
      service: "stone-wars-pvp",
      online: onlineCount(),
      uptime: Math.floor((Date.now() - startedAt) / 1000),
    });
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(body);
    return;
  }
  res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
  res.end(json({ error: "not found" }));
});

// ---------------------------------------------------------------- WebSocket
const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD });

server.on("upgrade", async (req, socket, head) => {
  socket.on("error", () => {});
  if (!sameOrigin(req)) {
    rejectUpgrade(socket, 403, "Forbidden");
    return;
  }
  let auth;
  try {
    auth = await pvpApi.session(req.headers.cookie || "");
  } catch (err) {
    const status = err.status === 401 ? 401 : 503;
    rejectUpgrade(socket, status, status === 401 ? "Unauthorized" : "Service Unavailable");
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.user = auth.user;
    ws.profile = auth.profile;
    ws.cookie = req.headers.cookie || "";
    ws.status = "lobby";
    ws.isAlive = true;
    ws.msgWindow = { start: Date.now(), count: 0 };
    wss.emit("connection", ws, req);
  });
});

wss.on("connection", (ws) => {
  const userId = ws.user.id;
  // 单账号单连接：新连接上线时踢掉旧连接
  const old = connections.get(userId);
  if (old && old !== ws) {
    send(old, { t: "kicked", reason: "账号已在其他设备进入对战" });
    old.close(4002, "kicked");
  }
  connections.set(userId, ws);
  presence.set(userId, "lobby");

  send(ws, { t: "hello", user: ws.user, profile: ws.profile, serverTime: Date.now() });
  notifyFriends(userId, "lobby");

  ws.on("pong", () => { ws.isAlive = true; });
  ws.on("message", (raw) => {
    // 频率限制：超限直接断开，避免刷包拖垮服务
    const now = Date.now();
    if (now - ws.msgWindow.start > 1000) {
      ws.msgWindow = { start: now, count: 0 };
    }
    ws.msgWindow.count++;
    if (ws.msgWindow.count > MAX_MSG_PER_SEC) {
      ws.close(4008, "too many messages");
      return;
    }
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg.t !== "string") return;
    handleMessage(ws, msg).catch((err) => {
      console.error("[pvp] message error:", err);
      send(ws, { t: "error", message: "服务器处理失败" });
    });
  });
  ws.on("close", () => {
    // 已被同账号新连接取代：不重复清理在线状态
    if (connections.get(userId) !== ws) return;
    connections.delete(userId);
    presence.remove(userId);
    rooms.onDisconnect(ws);
    notifyFriends(userId, "offline");
  });
  ws.on("error", () => {});
});

/** 消息分发（好友/匹配/房间在后续模块接入） */
async function handleMessage(ws, msg) {
  switch (msg.t) {
    case "ping":
      return send(ws, { t: "pong", serverTime: Date.now() });
    case "profile:refresh": {
      const data = await pvpApi.users([ws.user.id]);
      const user = data.users && data.users[0];
      if (user) {
        ws.profile = user;
        return send(ws, { t: "profile", profile: user });
      }
      return;
    }
    case "friend:list": {
      const data = await pvpApi.friendsFull(ws.cookie);
      const friends = (data.friends || []).map((f) => ({
        ...f,
        online: connections.has(f.id),
        status: presence.get(f.id),
      }));
      return send(ws, {
        t: "friend:list",
        friends,
        incoming: data.incoming || [],
        outgoing: data.outgoing || [],
        limits: data.limits || {},
      });
    }
    case "queue:join":
      return rooms.joinQueue(ws, msg.mode, msg.era);
    case "queue:leave":
      return rooms.leaveQueue(ws);
    case "room:create":
      return rooms.createRoom(ws, msg.mode, msg.settings);
    case "room:settings":
      return rooms.updateSettings(ws, msg.settings);
    case "chat:send":
      return rooms.sendChat(ws, msg.text, msg.quick);
    case "room:addbot":
      return rooms.addBot(ws);
    case "room:removebot":
      return rooms.removeBot(ws);
    case "room:join":
      return rooms.joinRoom(ws, msg.code);
    case "room:leave":
      return rooms.leaveRoom(ws);
    case "room:ready":
      return rooms.setReady(ws, msg.ready);
    case "room:rematch":
      return rooms.rematch(ws);
    case "room:resume":
      return rooms.resume(ws, msg.code);
    case "invite:send":
      return rooms.invite(ws, msg.to, msg.mode);
    case "battle:input":
    case "battle:jump":
    case "battle:fire":
    case "battle:switch":
      return rooms.handleBattleMessage(ws, msg);
    default:
      return send(ws, { t: "error", message: "未知消息" });
  }
}

// ---------------------------------------------------------------- 心跳
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    try { ws.ping(); } catch { /* 忽略 */ }
  }
}, HEARTBEAT_MS);

server.listen(PVP_PORT, "127.0.0.1", () => {
  console.log(`[pvp] listening on 127.0.0.1:${PVP_PORT}`);
});

function shutdown() {
  clearInterval(heartbeat);
  for (const ws of wss.clients) {
    try { ws.close(1001, "server shutdown"); } catch { /* 忽略 */ }
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
