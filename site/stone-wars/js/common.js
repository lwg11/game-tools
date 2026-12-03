/**
 * 石器大战 · 回合制物理对战 · 公共常量与工具（从 game.js 原样搬移）
 */
import { WORLD } from "./levels.js";
export const W = WORLD.w;
export const H = WORLD.h;
export const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
export const rand = (a, b) => a + Math.random() * (b - a);
export const TAU = Math.PI * 2;

/**
 * 瞬移落点（单机 / 联机 / 服务端共用同一公式）
 * 沿瞄准方向水平位移 120~380px，落在目标 x 的地表。
 * @returns {{x:number,y:number,dist:number}|null}
 */
export function teleportLanding(x, angle, power, terrain, worldW = W) {
  const p = clamp(Number(power) || 0, 0.1, 1);
  const dist = 120 + p * 260;
  const a = Number.isFinite(angle) ? angle : 0;
  const tx = clamp(x + Math.cos(a) * dist, 40, worldW - 40);
  const gy = terrain?.surfaceBelow ? terrain.surfaceBelow(tx, 0) : null;
  if (gy === null || gy === undefined) return null;
  return { x: tx, y: gy, dist };
}
