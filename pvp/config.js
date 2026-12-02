/**
 * PvP 服务配置（全部来自环境变量，默认值适配本地开发）
 */
export const PVP_PORT = Number(process.env.GT_PVP_PORT || 8931);
export const API_BASE = process.env.GT_API || "http://127.0.0.1:8930";
export const INTERNAL_KEY = process.env.GT_INTERNAL_KEY || "";

/** 战斗模拟步长：30Hz */
export const TICK_MS = 33;
/** 快照下发频率：每 2 个 tick 一次（约 15Hz，客户端插值渲染） */
export const SNAPSHOT_EVERY = 2;
/** 心跳间隔 */
export const HEARTBEAT_MS = 30000;
/** 单条消息上限 */
export const MAX_PAYLOAD = 16 * 1024;
/** 每连接每秒消息上限（防止刷包） */
export const MAX_MSG_PER_SEC = 60;
