/**
 * PvP 服务联调测试
 * ------------------------------------------------------------
 * 启动临时 Python 主服务（临时数据库）+ Node PvP 服务，验证：
 * - WebSocket 握手使用浏览器 Cookie 鉴权
 * - hello / ping / profile:refresh 协议
 * - 无 Cookie 连接被拒绝
 *
 * 运行：node tools/pvp-server-test.mjs
 */
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import WebSocket from "../pvp/node_modules/ws/index.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "gt-pvp-it-"));
const INTERNAL_KEY = "it-" + Math.random().toString(36).slice(2);

let passed = 0;
const failures = [];
function check(name, cond, detail = "") {
  if (cond) passed++;
  else failures.push(`${name}${detail ? " :: " + detail : ""}`);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

function waitFor(fn, timeout = 15000, interval = 100) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const timer = setInterval(async () => {
      if (Date.now() - start > timeout) {
        clearInterval(timer);
        reject(new Error("waitFor timeout"));
        return;
      }
      try {
        if (await fn()) {
          clearInterval(timer);
          resolve();
        }
      } catch { /* 继续等 */ }
    }, interval);
  });
}

function connect(url, cookie) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, cookie ? { headers: { Cookie: cookie } } : undefined);
    const timer = setTimeout(() => reject(new Error("ws connect timeout")), 8000);
    ws.on("open", () => { clearTimeout(timer); resolve(ws); });
    ws.on("unexpected-response", (_req, res) => {
      clearTimeout(timer);
      reject(new Error("HTTP " + res.statusCode));
    });
    ws.on("error", (err) => { clearTimeout(timer); reject(err); });
  });
}

function collect(ws) {
  const queue = [];
  ws.on("message", (raw) => {
    try { queue.push(JSON.parse(raw.toString())); } catch { /* 忽略 */ }
  });
  return queue;
}

async function take(queue, pred, timeout = 5000) {
  await waitFor(() => queue.some(pred), timeout, 40);
  const idx = queue.findIndex(pred);
  return queue.splice(idx, 1)[0];
}

async function httpJson(url, options) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data, headers: res.headers };
}

let py, nodeProc;
let stage = "初始化";
try {
  stage = "启动 Python 服务";
  const pyPort = await freePort();
  const pvpPort = await freePort();
  py = spawn("python", [path.join(ROOT, "server", "app.py")], {
    cwd: ROOT,
    env: {
      ...process.env,
      GT_DB: path.join(TMP, "test.db"),
      GT_ROOT: path.join(ROOT, "site"),
      GT_HOST: "127.0.0.1",
      GT_PORT: String(pyPort),
      GT_INTERNAL_KEY: INTERNAL_KEY,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  py.stderr.on("data", () => {});
  await waitFor(async () => (await httpJson(`http://127.0.0.1:${pyPort}/games/healthz`)).status === 200);
  check("Python 主服务启动", true);

  // 注册两个账号，拿到会话 Cookie
  const tag = Math.random().toString(36).slice(2, 8);
  async function register(prefix) {
    const r = await httpJson(`http://127.0.0.1:${pyPort}/games/api/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username: prefix + tag,
        password: "pass123456",
        phone: "139" + String(Math.floor(Math.random() * 1e8)).padStart(8, "0"),
      }),
    });
    if (r.status !== 200) throw new Error("register failed " + JSON.stringify(r.data));
    return { cookie: (r.headers.get("set-cookie") || "").split(";")[0], user: r.data.user };
  }
  const a = await register("甲");
  const b = await register("乙");
  check("账号注册成功", Boolean(a.cookie && b.cookie));

  stage = "启动 Node PvP 服务";
  nodeProc = spawn(process.execPath, [path.join(ROOT, "pvp", "server.js")], {
    cwd: path.join(ROOT, "pvp"),
    env: {
      ...process.env,
      GT_PVP_PORT: String(pvpPort),
      GT_API: `http://127.0.0.1:${pyPort}`,
      GT_INTERNAL_KEY: INTERNAL_KEY,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  nodeProc.stdout.on("data", () => {});
  nodeProc.stderr.on("data", () => {});
  await waitFor(async () => (await httpJson(`http://127.0.0.1:${pvpPort}/healthz`)).status === 200);
  check("Node PvP 服务启动", true);

  const url = `ws://127.0.0.1:${pvpPort}/games/pvp-ws`;
  stage = "WebSocket 鉴权与心跳";
  const wsA = await connect(url, a.cookie);
  const msgsA = collect(wsA);
  const helloA = await take(msgsA, (m) => m.t === "hello");
  check("握手返回 hello", helloA.t === "hello" && helloA.user.id === a.user.id, JSON.stringify(helloA));
  check("hello 带积分档案", helloA.profile && helloA.profile.rating === 1000);

  wsA.send(JSON.stringify({ t: "ping" }));
  const pong = await take(msgsA, (m) => m.t === "pong");
  check("ping/pong", pong.t === "pong" && typeof pong.serverTime === "number");

  wsA.send(JSON.stringify({ t: "profile:refresh" }));
  const prof = await take(msgsA, (m) => m.t === "profile");
  check("档案刷新", prof.t === "profile" && prof.profile.id === a.user.id);

  // 无 Cookie 必须被拒绝
  let rejected = false;
  try { await connect(url); } catch { rejected = true; }
  check("无登录态连接被拒绝", rejected);

  const wsB = await connect(url, b.cookie);
  const msgsB = collect(wsB);
  await take(msgsB, (m) => m.t === "hello");

  // 好友：A 申请，B 同意
  stage = "好友申请与在线状态";
  const reqRes = await httpJson(`http://127.0.0.1:${pyPort}/games/api/pvp/friends/request`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: a.cookie },
    body: JSON.stringify({ userId: b.user.id }),
  });
  check("好友申请成功", reqRes.status === 200 && reqRes.data.status === "pending", JSON.stringify(reqRes.data));
  const listB = await httpJson(`http://127.0.0.1:${pyPort}/games/api/pvp/friends`, {
    headers: { Cookie: b.cookie },
  });
  const requestId = listB.data.incoming?.[0]?.id;
  const accept = await httpJson(`http://127.0.0.1:${pyPort}/games/api/pvp/friends/accept`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: b.cookie },
    body: JSON.stringify({ id: requestId }),
  });
  check("好友申请被接受", accept.status === 200, JSON.stringify(accept.data));

  wsA.send(JSON.stringify({ t: "friend:list" }));
  const friendList = await take(msgsA, (m) => m.t === "friend:list");
  check("好友列表含对方", friendList.friends.some((f) => f.id === b.user.id));
  check("好友在线状态为 true", friendList.friends.find((f) => f.id === b.user.id)?.online === true);

  // 匹配：双方进入同模式队列，积分相同应立即匹配
  stage = "匹配与开局";
  wsA.send(JSON.stringify({ t: "queue:join", mode: "turn", era: "cultivation" }));
  wsB.send(JSON.stringify({ t: "queue:join", mode: "turn", era: "random" }));
  const foundA = await take(msgsA, (m) => m.t === "match:found", 8000);
  const foundB = await take(msgsB, (m) => m.t === "match:found", 8000);
  check("双方匹配成功", foundA.code === foundB.code, `${foundA.code} vs ${foundB.code}`);
  check("匹配沿用指定时代", foundA.era === "cultivation" && foundB.era === "cultivation", `${foundA.era}/${foundB.era}`);
  const code = foundA.code;

  const startA = await take(msgsA, (m) => m.t === "battle:start", 10000);
  const startB = await take(msgsB, (m) => m.t === "battle:start", 10000);
  check("倒计时后开始对战", startA.t === "battle:start" && startA.you === 0 && startB.you === 1, JSON.stringify(startA));
  check("对战地图包含种子", Boolean(startA.map?.seed && startA.map?.era));
  check("对战地图匹配所选时代", startA.map?.era === "cultivation", startA.map?.era);

  // 指定族人切换：index 透传到 BattleCore
  wsA.send(JSON.stringify({ t: "battle:switch", index: 2 }));
  let sawSwitch = false;
  await waitFor(() => {
    sawSwitch = msgsA.some((m) => m.t === "battle:state" && m.state.active?.[0] === 2);
    return sawSwitch;
  }, 8000, 60).catch(() => null);
  check("联机指定族人切换生效", sawSwitch);

  // 回合制权限：B 非当前回合开火应被拒绝
  stage = "回合权限与结算";
  wsB.send(JSON.stringify({ t: "battle:fire", weapon: "spear", angle: 0, power: 0.8 }));
  const denied = await take(msgsB, (m) => m.t === "error", 5000).catch(() => null);
  check("非行动方开火被拒绝", Boolean(denied && /轮到你/.test(denied.message)), JSON.stringify(denied));

  // A 开火，等待回合切换
  const pool = startA.map.era;
  const weapon = { stone: "spear", iron: "crossbow", gun: "rifle", mech: "laser", cultivation: "sword" }[pool] || "spear";
  wsA.send(JSON.stringify({ t: "battle:fire", weapon, angle: 0.15, power: 0.9 }));
  await waitFor(() => msgsA.some((m) => m.t === "battle:state" && m.state.turnTeam === 1), 15000, 60);
  check("开火后切换到对方回合", true);

  // B 主动退出：A 判胜并触发积分结算
  wsB.send(JSON.stringify({ t: "room:leave" }));
  const endA = await take(msgsA, (m) => m.t === "battle:end", 10000);
  check("结算胜负正确", endA.result.winner === 0, JSON.stringify(endA.result));
  check("匹配对局计分", endA.result.rated === true);
  check("ELO 加分 +20", endA.result.delta === 20, JSON.stringify(endA.result));

  const profRes = await httpJson(`http://127.0.0.1:${pyPort}/games/api/pvp/profile`, {
    headers: { Cookie: a.cookie },
  });
  check("积分已落库", profRes.data.profile?.rating === 1020, JSON.stringify(profRes.data.profile));
  const recordRes = await httpJson(`http://127.0.0.1:${pyPort}/games/api/pvp/records`, {
    headers: { Cookie: a.cookie },
  });
  check("战绩已落库", recordRes.data.records?.[0]?.result === "win");

  // 机器人陪练：房主没有好友时也能开局
  stage = "机器人陪练";
  wsA.send(JSON.stringify({
    t: "room:create", mode: "turn",
    settings: { era: "stone", mapKey: "", weapons: [], unitCount: 2, infiniteAmmo: true },
  }));
  const createdBotRoom = await take(
    msgsA,
    (m) => m.t === "room:state" && m.room?.code && m.room.code !== code,
    8000,
  );
  check("机器人房间创建成功", Boolean(createdBotRoom.room?.code));
  check("无限弹药设置已同步到房间", createdBotRoom.room.settings?.infiniteAmmo === true, JSON.stringify(createdBotRoom.room.settings));
  wsA.send(JSON.stringify({ t: "room:addbot" }));
  const botRoom = await take(msgsA, (m) => m.t === "room:state" && m.room.players.some((p) => p.bot), 8000);
  check("房间可添加机器人", botRoom.room.players.some((p) => p.bot && p.ready), JSON.stringify(botRoom.room.players));
  wsA.send(JSON.stringify({ t: "room:removebot" }));
  const botRemoved = await take(
    msgsA,
    (m) => m.t === "room:state" && m.room.players.length === 1 && !m.room.players.some((p) => p.bot),
    8000,
  );
  check("准备前可移除机器人", !botRemoved.room.players.some((p) => p.bot), JSON.stringify(botRemoved.room.players));
  wsA.send(JSON.stringify({ t: "room:addbot" }));
  await take(msgsA, (m) => m.t === "room:state" && m.room.players.some((p) => p.bot), 8000);
  wsA.send(JSON.stringify({ t: "room:ready", ready: true }));
  const botStart = await take(msgsA, (m) => m.t === "battle:start", 12000);
  check("机器人自动准备并开局", Boolean(botStart.players?.some((p) => p.bot)), JSON.stringify(botStart.players));
  check("无限弹药设置传递到开局", botStart.settings?.infiniteAmmo === true, JSON.stringify(botStart.settings));
  wsA.send(JSON.stringify({ t: "battle:fire", weapon: "spear", angle: 0.1, power: 0.9 }));
  await waitFor(() => msgsA.some((m) => m.t === "battle:state" && m.state.turnTeam === 1), 20000, 60);
  check("机器人回合开始", true);
  const botShot = await take(
    msgsA,
    (m) => m.t === "battle:events" && m.events.some((e) => e.type === "shot" && e.team === 1),
    10000,
  ).catch(() => null);
  check("机器人会自动开火", Boolean(botShot), JSON.stringify(botShot));
  wsA.send(JSON.stringify({ t: "room:leave" }));
  await take(msgsA, (m) => m.t === "battle:end", 8000).catch(() => null);

  // 房间聊天：广播、进房历史、长度裁剪与限流
  stage = "房间聊天";
  // 清掉机器人房间遗留的状态消息，避免拿到旧房间码
  for (let i = msgsA.length - 1; i >= 0; i--) {
    if (msgsA[i].t === "room:state") msgsA.splice(i, 1);
  }
  wsA.send(JSON.stringify({ t: "room:create", mode: "turn", settings: { era: "stone" } }));
  const chatRoom = await take(
    msgsA,
    (m) => m.t === "room:state" && m.room?.code && m.room.code !== code,
    8000,
  );
  wsA.send(JSON.stringify({ t: "chat:send", text: "你好\n<吃我一矛>" }));
  const chatA = await take(msgsA, (m) => m.t === "chat:message", 5000);
  check("房主可发送聊天", chatA.text === "你好 <吃我一矛>", JSON.stringify(chatA));
  check("聊天带发送者信息", chatA.from?.id === a.user.id && chatA.at > 0, JSON.stringify(chatA));

  wsB.send(JSON.stringify({ t: "room:join", code: chatRoom.room.code }));
  const historyB = await take(msgsB, (m) => m.t === "chat:history", 5000).catch(() => null);
  check("进房收到聊天历史", Boolean(historyB?.messages?.some((m) => m.text === "你好 <吃我一矛>")), JSON.stringify(historyB));

  wsB.send(JSON.stringify({ t: "chat:send", text: "  <b>收到</b>  " }));
  const chatB = await take(msgsA, (m) => m.t === "chat:message" && m.from?.id === b.user.id, 5000);
  check("聊天广播给对方", chatB.text === "<b>收到</b>", JSON.stringify(chatB));

  await new Promise((r) => setTimeout(r, 900));
  wsA.send(JSON.stringify({ t: "chat:send", text: "x".repeat(200) }));
  const longChat = await take(msgsB, (m) => m.t === "chat:message" && m.text.startsWith("xxx"), 5000);
  check("聊天超长被裁剪", longChat.text.length === 120, String(longChat.text.length));

  wsB.send(JSON.stringify({ t: "chat:send", text: "打得好！", quick: true }));
  const quickChat = await take(msgsA, (m) => m.t === "chat:message" && m.quick === true, 5000);
  check("快捷语音可发送", quickChat.text === "打得好！" && quickChat.quick === true, JSON.stringify(quickChat));

  wsA.send(JSON.stringify({ t: "chat:send", text: "又一条" }));
  const tooFast = await take(msgsA, (m) => m.t === "error" && /太快/.test(m.message), 3000).catch(() => null);
  check("聊天发送限流生效", Boolean(tooFast), JSON.stringify(tooFast));
  wsA.send(JSON.stringify({ t: "room:leave" }));
  wsB.send(JSON.stringify({ t: "room:leave" }));

  // 同账号第二个连接踢掉旧连接
  stage = "同账号互踢";
  const wsA2 = await connect(url, a.cookie);
  const msgsA2 = collect(wsA2);
  const helloA2 = await take(msgsA2, (m) => m.t === "hello");
  check("新连接可登录", helloA2.t === "hello");
  const kicked = await take(msgsA, (m) => m.t === "kicked", 5000).catch(() => null);
  check("旧连接收到踢下线通知", kicked && kicked.t === "kicked", JSON.stringify(kicked));

  wsA2.close();
  wsA.close();
  wsB.close();
} catch (err) {
  failures.push(`流程异常（${stage}）：${err.message}`);
} finally {
  if (nodeProc) nodeProc.kill();
  if (py) py.kill();
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\nPvP 服务联调：${passed} 通过，${failures.length} 失败`);
if (failures.length) {
  for (const f of failures) console.error(" ✗ " + f);
  process.exit(1);
}
console.log("✓ 全部通过");
