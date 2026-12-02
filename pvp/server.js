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

const connections = new Map(); // userId -> ws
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
    return new URL(origin).host === req.headers.host;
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

  send(ws, { t: "hello", user: ws.user, profile: ws.profile, serverTime: Date.now() });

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
    if (connections.get(userId) === ws) connections.delete(userId);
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
