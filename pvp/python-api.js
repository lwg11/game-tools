/**
 * Python 主服务内部接口客户端
 * ------------------------------------------------------------
 * Node 不直接读写 SQLite：账号、好友、积分、战绩全部通过这里
 * 调用 Python 主服务的内部接口（仅 127.0.0.1 + X-Internal-Key）。
 */
import { API_BASE, INTERNAL_KEY } from "./config.js";

async function call(path, { method = "GET", body, cookie } = {}) {
  if (!INTERNAL_KEY) throw new Error("GT_INTERNAL_KEY 未配置，内部接口不可用");
  const headers = { "X-Internal-Key": INTERNAL_KEY };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (cookie) headers["Cookie"] = cookie;
  let res;
  try {
    res = await fetch(`${API_BASE}/games/api/pvp/internal${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(6000),
    });
  } catch (err) {
    const e = new Error("主服务连接失败");
    e.cause = err;
    throw e;
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `主服务返回 ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

async function publicCall(path, cookie) {
  let res;
  try {
    res = await fetch(`${API_BASE}/games/api/pvp${path}`, {
      headers: { Cookie: cookie || "" },
      signal: AbortSignal.timeout(6000),
    });
  } catch (err) {
    const e = new Error("主服务连接失败");
    e.cause = err;
    throw e;
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `主服务返回 ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

export const pvpApi = {
  /** 好友列表（含待处理申请），使用浏览器原始 Cookie 调公开接口 */
  friendsFull: (cookie) => publicCall("/friends", cookie),
  /** 用浏览器 Cookie 换取账号与 PvP 档案 */
  session: (cookie) => call("/session", { method: "POST", body: { cookie } }),
  /** 批量查询用户资料 */
  users: (ids) => call(`/users?ids=${ids.join(",")}`),
  /** 好友列表（Node 只读，写入仍走公开 REST） */
  friends: (userId) => call(`/friends?user_id=${userId}`),
  /** 对局结算（幂等） */
  result: (payload) => call("/result", { method: "POST", body: payload }),
};
