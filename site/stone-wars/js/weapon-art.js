/**
 * 石器大战 · 手持武器绘制（单机与 PvP 共用）
 * 由 game.js 的 drawHeldWeapon 抽出，保证两端外观完全一致
 */
import { TAU, rand } from "./common.js";

export function drawHeldWeapon(ctx, type, x, y, angle, scale) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(angle);
    const s = scale || 1;
    ctx.lineCap = "round";
    if (type === "spear") {
      ctx.strokeStyle = "#b99767";
      ctx.lineWidth = 2.6;
      ctx.beginPath();
      ctx.moveTo(-12, 0);
      ctx.lineTo(38, 0);
      ctx.stroke();
      ctx.fillStyle = "#e5d9c0";
      ctx.beginPath();
      ctx.moveTo(38, -3.5);
      ctx.lineTo(52, 0);
      ctx.lineTo(38, 3.5);
      ctx.closePath();
      ctx.fill();
    } else if (type === "boulder") {
      ctx.fillStyle = "#8f6a49";
      ctx.strokeStyle = "#3a2417";
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(16, 0, 8 * s, 0, TAU);
      ctx.fill();
      ctx.stroke();
    } else if (type === "grenade") {
      ctx.fillStyle = "#5f6b53";
      ctx.strokeStyle = "#242b20";
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(16, 0, 7 * s, 0, TAU);
      ctx.fill();
      ctx.stroke();
      ctx.strokeStyle = "#c9a36a";
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(19, -6);
      ctx.quadraticCurveTo(24, -11, 20, -14);
      ctx.stroke();
    } else if (type === "banana") {
      ctx.strokeStyle = "#ffe15c";
      ctx.lineWidth = 5;
      ctx.beginPath();
      ctx.arc(18, 0, 8 * s, Math.PI * 0.15, Math.PI * 0.95);
      ctx.stroke();
    } else if (type === "spike") {
      ctx.fillStyle = "#8799a9";
      ctx.strokeStyle = "#2c3540";
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(17, 0, 6.5 * s, 0, TAU);
      ctx.fill();
      ctx.stroke();
      ctx.strokeStyle = "#c7d3dd";
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * TAU;
        ctx.beginPath();
        ctx.moveTo(17 + Math.cos(a) * 6, Math.sin(a) * 6);
        ctx.lineTo(17 + Math.cos(a) * 10, Math.sin(a) * 10);
        ctx.stroke();
      }
    } else if (type === "boomerang") {
      ctx.strokeStyle = "#e8b96a";
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.moveTo(8, -7);
      ctx.lineTo(18, 0);
      ctx.lineTo(8, 7);
      ctx.stroke();
    } else if (type === "meteor") {
      ctx.fillStyle = "#7d4a3a";
      ctx.strokeStyle = "#3a1e17";
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(18, 0, 7 * s, 0, TAU);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "rgba(255,140,60,.7)";
      ctx.beginPath();
      ctx.arc(18, 0, 3 * s, 0, TAU);
      ctx.fill();
    } else if (type === "crossbow") {
      ctx.strokeStyle = "#8a6a45";
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(-10, 0);
      ctx.lineTo(34, 0);
      ctx.stroke();
      ctx.strokeStyle = "#c7d3dd";
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.arc(24, 0, 12, -Math.PI * 0.62, Math.PI * 0.62);
      ctx.stroke();
      ctx.strokeStyle = "#e8eef4";
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(31, -10);
      ctx.lineTo(20, 0);
      ctx.lineTo(31, 10);
      ctx.stroke();
    } else if (type === "cannon") {
      ctx.fillStyle = "#3e4650";
      ctx.strokeStyle = "#151a20";
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.roundRect ? ctx.roundRect(-4, -7 * s, 38, 14 * s, 4) : ctx.rect(-4, -7 * s, 38, 14 * s);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "#6d7883";
      ctx.beginPath();
      ctx.arc(34, 0, 8 * s, 0, TAU);
      ctx.fill();
      ctx.stroke();
    } else if (type === "firebomb") {
      ctx.fillStyle = "#a8502c";
      ctx.strokeStyle = "#3a1c12";
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(20, 0, 8 * s, 0, TAU);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "#ffb04a";
      ctx.globalAlpha = 0.8 + Math.sin(performance.now() / 120) * 0.2;
      ctx.beginPath();
      ctx.arc(20, -10, 3 * s, 0, TAU);
      ctx.fill();
      ctx.globalAlpha = 1;
    } else if (type === "rifle") {
      ctx.strokeStyle = "#6f4a2c";
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.moveTo(-8, 2);
      ctx.lineTo(14, 0);
      ctx.stroke();
      ctx.strokeStyle = "#2e3338";
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(12, 0);
      ctx.lineTo(46, 0);
      ctx.stroke();
      ctx.strokeStyle = "#b9c4cf";
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(42, 0);
      ctx.lineTo(50, 0);
      ctx.stroke();
    } else if (type === "mortar") {
      ctx.strokeStyle = "#4d5761";
      ctx.lineWidth = 9;
      ctx.beginPath();
      ctx.moveTo(2, 8);
      ctx.lineTo(26, -10);
      ctx.stroke();
      ctx.strokeStyle = "#8d99a5";
      ctx.lineWidth = 5;
      ctx.beginPath();
      ctx.moveTo(4, 7);
      ctx.lineTo(24, -8);
      ctx.stroke();
      ctx.fillStyle = "#353c44";
      ctx.beginPath();
      ctx.ellipse(4, 9, 5, 3, 0, 0, TAU);
      ctx.fill();
    } else if (type === "rocket") {
      ctx.fillStyle = "#4f5a65";
      ctx.strokeStyle = "#1d2329";
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.roundRect ? ctx.roundRect(-4, -5, 34, 10, 3) : ctx.rect(-4, -5, 34, 10);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "#e8503a";
      ctx.beginPath();
      ctx.moveTo(30, -5);
      ctx.lineTo(40, 0);
      ctx.lineTo(30, 5);
      ctx.closePath();
      ctx.fill();
    } else if (type === "laser" || type === "railgun") {
      const col = type === "laser" ? "#6fe8ff" : "#b48cff";
      ctx.fillStyle = "#2c3a44";
      ctx.strokeStyle = "#11181e";
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.roundRect ? ctx.roundRect(-6, -6, 38, 12, 3) : ctx.rect(-6, -6, 38, 12);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = col;
      ctx.shadowColor = col;
      ctx.shadowBlur = 12;
      if (type === "laser") {
        ctx.beginPath();
        ctx.roundRect ? ctx.roundRect(16, -3, 18, 6, 3) : ctx.rect(16, -3, 18, 6);
        ctx.fill();
      } else {
        ctx.fillRect(18, -4.5, 20, 2.4);
        ctx.fillRect(18, 2.1, 20, 2.4);
      }
      ctx.shadowBlur = 0;
    } else if (type === "watermelon") {
      ctx.fillStyle = "#4a8c3f";
      ctx.strokeStyle = "#2c5c26";
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(18, 0, 8 * s, 0, TAU);
      ctx.fill();
      ctx.stroke();
      ctx.strokeStyle = "#7ed957";
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(12, -4);
      ctx.quadraticCurveTo(18, 0, 24, -4);
      ctx.moveTo(11, 2);
      ctx.quadraticCurveTo(18, 6, 25, 2);
      ctx.stroke();
    } else if (type === "durian") {
      ctx.fillStyle = "#c8b45a";
      ctx.strokeStyle = "#6a5a2a";
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(18, 0, 7 * s, 0, TAU);
      ctx.fill();
      ctx.stroke();
      ctx.strokeStyle = "#8a7a3a";
      for (let i = 0; i < 8; i++) {
        const a = (i / 8) * TAU;
        ctx.beginPath();
        ctx.moveTo(18 + Math.cos(a) * 6, Math.sin(a) * 6);
        ctx.lineTo(18 + Math.cos(a) * 10, Math.sin(a) * 10);
        ctx.stroke();
      }
    } else if (type === "poisonshroom") {
      ctx.fillStyle = "#b48ce8";
      ctx.strokeStyle = "#5c3a8a";
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(18, -2, 7 * s, Math.PI, 0);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "#e8dff0";
      ctx.fillRect(15, -2, 6, 8);
    } else if (type === "flail") {
      ctx.strokeStyle = "#a8b0ba";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(8, 0);
      ctx.lineTo(20, 0);
      ctx.stroke();
      ctx.fillStyle = "#7d8a96";
      ctx.strokeStyle = "#3d4550";
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(28, 0, 6 * s, 0, TAU);
      ctx.fill();
      ctx.stroke();
    } else if (type === "flare") {
      ctx.fillStyle = "#ffd25e";
      ctx.shadowColor = "#ffd25e";
      ctx.shadowBlur = 8;
      ctx.beginPath();
      ctx.moveTo(18, -8);
      ctx.lineTo(22, 0);
      ctx.lineTo(18, 8);
      ctx.lineTo(14, 0);
      ctx.closePath();
      ctx.fill();
      ctx.shadowBlur = 0;
    } else if (type === "molotov") {
      ctx.fillStyle = "#ff6a3a";
      ctx.strokeStyle = "#8a2a1a";
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(20, 0, 7 * s, 0, TAU);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "#ffb04a";
      ctx.beginPath();
      ctx.arc(20, -9, 3 * s, 0, TAU);
      ctx.fill();
    } else if (type === "cluster") {
      ctx.fillStyle = "#e8a0ff";
      ctx.strokeStyle = "#8a4a9a";
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(18, 0, 6 * s, 0, TAU);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "#c87add";
      for (let i = 0; i < 4; i++) {
        const a = (i / 4) * TAU + 0.4;
        ctx.beginPath();
        ctx.arc(18 + Math.cos(a) * 9, Math.sin(a) * 9, 2.5, 0, TAU);
        ctx.fill();
      }
    } else if (type === "drone") {
      ctx.fillStyle = "#6fe8d8";
      ctx.strokeStyle = "#2a8a7a";
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(20, 0, 5 * s, 0, TAU);
      ctx.fill();
      ctx.stroke();
      ctx.strokeStyle = "#2a8a7a";
      ctx.lineWidth = 1.2;
      for (let i = 0; i < 4; i++) {
        const a = (i / 4) * TAU + 0.78;
        ctx.beginPath();
        ctx.moveTo(20 + Math.cos(a) * 5, Math.sin(a) * 5);
        ctx.lineTo(20 + Math.cos(a) * 10, Math.sin(a) * 10);
        ctx.stroke();
      }
    } else if (type === "gravity") {
      ctx.fillStyle = "#d88cff";
      ctx.strokeStyle = "#6a3a9a";
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(18, 0, 7 * s, 0, TAU);
      ctx.fill();
      ctx.stroke();
      ctx.strokeStyle = "#b46add";
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(18, 0, 11, 0, TAU);
      ctx.stroke();
    } else if (type === "sword") {
      // 飞剑：手持时剑光微闪
      ctx.globalCompositeOperation = "lighter";
      const sg = ctx.createRadialGradient(18, 0, 0, 18, 0, 18);
      sg.addColorStop(0, "rgba(168,216,255,.3)");
      sg.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = sg;
      ctx.beginPath();
      ctx.arc(18, 0, 18, 0, TAU);
      ctx.fill();
      ctx.globalCompositeOperation = "source-over";
      ctx.fillStyle = "#e8f4ff";
      ctx.shadowColor = "#a8d8ff";
      ctx.shadowBlur = 10;
      ctx.beginPath();
      ctx.moveTo(18, -14);
      ctx.lineTo(21, 8);
      ctx.lineTo(18, 12);
      ctx.lineTo(15, 8);
      ctx.closePath();
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.strokeStyle = "rgba(255,255,255,.7)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(18, -12);
      ctx.lineTo(18, 10);
      ctx.stroke();
      ctx.strokeStyle = "#8ab8d8";
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(12, 8);
      ctx.lineTo(24, 8);
      ctx.stroke();
    } else if (type === "fireball") {
      // 火球术：手持时火焰跳动
      ctx.globalCompositeOperation = "lighter";
      const fg = ctx.createRadialGradient(20, 0, 0, 20, 0, 20);
      fg.addColorStop(0, "rgba(255,106,58,.35)");
      fg.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = fg;
      ctx.beginPath();
      ctx.arc(20, 0, 20, 0, TAU);
      ctx.fill();
      ctx.globalCompositeOperation = "source-over";
      ctx.fillStyle = "#ff6a3a";
      ctx.shadowColor = "#ff6a3a";
      ctx.shadowBlur = 12;
      ctx.beginPath();
      ctx.arc(20, 0, 8 * s, 0, TAU);
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.fillStyle = "#ffb04a";
      ctx.beginPath();
      ctx.arc(20, 0, 4 * s, 0, TAU);
      ctx.fill();
      ctx.fillStyle = "#fff4c8";
      ctx.beginPath();
      ctx.arc(20, 0, 2 * s, 0, TAU);
      ctx.fill();
    } else if (type === "thunder") {
      // 雷符：手持时电弧微闪
      ctx.globalCompositeOperation = "lighter";
      const tg = ctx.createRadialGradient(18, 0, 0, 18, 0, 18);
      tg.addColorStop(0, "rgba(255,233,92,.35)");
      tg.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = tg;
      ctx.beginPath();
      ctx.arc(18, 0, 18, 0, TAU);
      ctx.fill();
      ctx.globalCompositeOperation = "source-over";
      ctx.fillStyle = "#ffe95c";
      ctx.strokeStyle = "#b8a020";
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.arc(18, 0, 7 * s, 0, TAU);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = "#fff8c8";
      ctx.beginPath();
      ctx.moveTo(20, -9);
      ctx.lineTo(15, 1);
      ctx.lineTo(19, 1);
      ctx.lineTo(16, 9);
      ctx.lineTo(22, -1);
      ctx.lineTo(18, -1);
      ctx.closePath();
      ctx.fill();
    } else if (type === "swordarray") {
      // 万剑归宗：手持时多把金色飞剑环绕，剑尖朝前
      ctx.globalCompositeOperation = "lighter";
      const sg = ctx.createRadialGradient(18, 0, 0, 18, 0, 26);
      sg.addColorStop(0, "rgba(255,205,92,.3)");
      sg.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = sg;
      ctx.beginPath();
      ctx.arc(18, 0, 26, 0, TAU);
      ctx.fill();
      ctx.globalCompositeOperation = "source-over";
      const spin = performance.now() / 250;
      // 4 把环绕小剑（剑尖朝前）
      for (let i = 0; i < 4; i++) {
        const a = (i / 4) * TAU + spin;
        ctx.save();
        ctx.translate(18 + Math.cos(a) * 12, Math.sin(a) * 8);
        ctx.rotate(Math.sin(performance.now() / 400 + i) * 0.2);
        ctx.fillStyle = "#ffd25e";
        ctx.shadowColor = "#ffd25e";
        ctx.shadowBlur = 6;
        ctx.beginPath();
        ctx.moveTo(8, 0);
        ctx.lineTo(-2, -2);
        ctx.lineTo(-6, 0);
        ctx.lineTo(-2, 2);
        ctx.closePath();
        ctx.fill();
        ctx.shadowBlur = 0;
        ctx.restore();
      }
      // 中心主剑（金色）
      ctx.fillStyle = "#fff3c8";
      ctx.shadowColor = "#ffd25e";
      ctx.shadowBlur = 10;
      ctx.beginPath();
      ctx.moveTo(26, 0);
      ctx.lineTo(14, -3.5);
      ctx.lineTo(8, 0);
      ctx.lineTo(14, 3.5);
      ctx.closePath();
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.strokeStyle = "#d8a03a";
      ctx.lineWidth = 1.4;
      ctx.beginPath();
      ctx.moveTo(14, -4.5);
      ctx.lineTo(14, 4.5);
      ctx.stroke();
    } else if (type === "dragonpalm") {
      // 降龙十八掌：手持时龙形虚影缠绕
      ctx.globalCompositeOperation = "lighter";
      const dg = ctx.createRadialGradient(20, 0, 0, 20, 0, 28);
      dg.addColorStop(0, "rgba(255,160,80,.35)");
      dg.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = dg;
      ctx.beginPath();
      ctx.arc(20, 0, 28, 0, TAU);
      ctx.fill();
      // 龙形虚影（小波浪）
      ctx.strokeStyle = "rgba(255,160,80,.4)";
      ctx.lineWidth = 3;
      ctx.beginPath();
      for (let i = 0; i <= 12; i++) {
        const t = i / 12;
        const px = 2 + t * 30;
        const py = Math.sin(t * 8 + performance.now() / 300) * 5;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.stroke();
      ctx.globalCompositeOperation = "source-over";
      // 龙首能量球
      ctx.fillStyle = "#ff8a5a";
      ctx.shadowColor = "#ff8a5a";
      ctx.shadowBlur = 14;
      ctx.beginPath();
      ctx.arc(20, 0, 10 * s, 0, TAU);
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.fillStyle = "#ffd25e";
      ctx.beginPath();
      ctx.arc(20, 0, 5 * s, 0, TAU);
      ctx.fill();
      ctx.fillStyle = "#fff4c8";
      ctx.beginPath();
      ctx.arc(20, 0, 2 * s, 0, TAU);
      ctx.fill();
    } else if (type === "shieldcharm") {
      // 护体符：手持时金光环绕
      ctx.globalCompositeOperation = "lighter";
      const hg = ctx.createRadialGradient(18, 0, 0, 18, 0, 20);
      hg.addColorStop(0, "rgba(255,210,94,.3)");
      hg.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = hg;
      ctx.beginPath();
      ctx.arc(18, 0, 20, 0, TAU);
      ctx.fill();
      ctx.globalCompositeOperation = "source-over";
      ctx.fillStyle = "#ffd25e";
      ctx.shadowColor = "#ffd25e";
      ctx.shadowBlur = 10;
      ctx.beginPath();
      ctx.moveTo(18, -9);
      ctx.lineTo(26, -3);
      ctx.lineTo(26, 3);
      ctx.lineTo(18, 9);
      ctx.lineTo(10, 3);
      ctx.lineTo(10, -3);
      ctx.closePath();
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.fillStyle = "#fff8c8";
      ctx.beginPath();
      ctx.arc(18, 0, 3, 0, TAU);
      ctx.fill();
    } else if (type === "soulchain") {
      // 锁魂链：手持一小段锁链，末端鬼火钩爪
      ctx.globalCompositeOperation = "lighter";
      const cg = ctx.createRadialGradient(22, 0, 0, 22, 0, 18);
      cg.addColorStop(0, "rgba(180,140,232,.3)");
      cg.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = cg;
      ctx.beginPath();
      ctx.arc(22, 0, 18, 0, TAU);
      ctx.fill();
      ctx.globalCompositeOperation = "source-over";
      // 链条：几个交替方向的椭圆环串在一起
      for (let i = 0; i < 4; i++) {
        const px = 6 + i * 5.2;
        const py = Math.sin(i * 1.4 + performance.now() / 400) * 1.4;
        ctx.save();
        ctx.translate(px, py);
        ctx.rotate(i % 2 ? Math.PI / 2 : 0);
        ctx.strokeStyle = i % 2 ? "#d8b8ff" : "#b48ce8";
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        ctx.ellipse(0, 0, 4.4, 2.7, 0, 0, TAU);
        ctx.stroke();
        ctx.restore();
      }
      // 末端钩爪（弯钩）+ 魂火
      ctx.strokeStyle = "#e0ccff";
      ctx.lineWidth = 2;
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.arc(27, 0, 4, Math.PI * 0.2, Math.PI * 1.25);
      ctx.stroke();
      ctx.fillStyle = "#d8b8ff";
      ctx.beginPath();
      ctx.arc(30, 0, 2.2, 0, TAU);
      ctx.fill();
    } else if (type === "teleport") {
      // 瞬移：手持时空间裂缝微光
      ctx.globalCompositeOperation = "lighter";
      const tg = ctx.createRadialGradient(18, 0, 0, 18, 0, 16);
      tg.addColorStop(0, "rgba(111,232,255,.35)");
      tg.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = tg;
      ctx.beginPath();
      ctx.arc(18, 0, 16, 0, TAU);
      ctx.fill();
      ctx.globalCompositeOperation = "source-over";
      ctx.strokeStyle = "rgba(200,240,255,.8)";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(18, -8);
      ctx.lineTo(24, 0);
      ctx.lineTo(18, 8);
      ctx.lineTo(12, 0);
      ctx.closePath();
      ctx.stroke();
    } else if (type === "poisonmist") {
      // 毒雾术：手持时毒雾缭绕
      ctx.globalCompositeOperation = "lighter";
      const pg = ctx.createRadialGradient(18, 0, 0, 18, 0, 18);
      pg.addColorStop(0, "rgba(138,255,106,.3)");
      pg.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = pg;
      ctx.beginPath();
      ctx.arc(18, 0, 18, 0, TAU);
      ctx.fill();
      ctx.globalCompositeOperation = "source-over";
      ctx.fillStyle = "#8aff6a";
      ctx.beginPath();
      ctx.arc(18, 0, 6, 0, TAU);
      ctx.fill();
      for (let i = 0; i < 4; i++) {
        const a = (i / 4) * TAU + performance.now() / 600;
        ctx.fillStyle = "rgba(180,255,150,.5)";
        ctx.beginPath();
        ctx.arc(18 + Math.cos(a) * 10, Math.sin(a) * 10, 1.5, 0, TAU);
        ctx.fill();
      }
    } else if (type === "heal") {
      // 回春术：手持时生命之光
      ctx.globalCompositeOperation = "lighter";
      const hg = ctx.createRadialGradient(18, 0, 0, 18, 0, 18);
      hg.addColorStop(0, "rgba(106,255,168,.35)");
      hg.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = hg;
      ctx.beginPath();
      ctx.arc(18, 0, 18, 0, TAU);
      ctx.fill();
      ctx.globalCompositeOperation = "source-over";
      ctx.fillStyle = "#6affa8";
      ctx.fillRect(16, -6, 4, 12);
      ctx.fillRect(12, -2, 12, 4);
    } else if (type === "storm") {
      // 呼风唤雨：手持时风暴漩涡
      ctx.globalCompositeOperation = "lighter";
      const sg = ctx.createRadialGradient(18, 0, 0, 18, 0, 20);
      sg.addColorStop(0, "rgba(106,200,255,.3)");
      sg.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = sg;
      ctx.beginPath();
      ctx.arc(18, 0, 20, 0, TAU);
      ctx.fill();
      ctx.globalCompositeOperation = "source-over";
      ctx.strokeStyle = "rgba(180,230,255,.7)";
      ctx.lineWidth = 1.5;
      for (let i = 0; i < 2; i++) {
        ctx.beginPath();
        for (let t = 0; t <= 1; t += 0.15) {
          const a = t * TAU + performance.now() / 400 + i * 1.5;
          const r = 3 + t * 9;
          const px = 18 + Math.cos(a) * r;
          const py = Math.sin(a) * r;
          if (t === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.stroke();
      }
    } else if (type === "skylightning") {
      // 天雷灭世：手持时雷光闪烁
      ctx.globalCompositeOperation = "lighter";
      const lg = ctx.createRadialGradient(18, 0, 0, 18, 0, 22);
      lg.addColorStop(0, "rgba(255,255,255,.4)");
      lg.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = lg;
      ctx.beginPath();
      ctx.arc(18, 0, 22, 0, TAU);
      ctx.fill();
      ctx.globalCompositeOperation = "source-over";
      ctx.fillStyle = "#fff";
      ctx.beginPath();
      ctx.arc(18, 0, 5, 0, TAU);
      ctx.fill();
      ctx.strokeStyle = "rgba(255,255,255,.7)";
      ctx.lineWidth = 1.2;
      for (let i = 0; i < 3; i++) {
        const a = rand(0, TAU);
        ctx.beginPath();
        ctx.moveTo(18, 0);
        ctx.lineTo(18 + Math.cos(a) * rand(8, 14), Math.sin(a) * rand(8, 14));
        ctx.stroke();
      }
    } else if (type === "formation") {
      // 诛仙阵：手持时剑阵旋转
      ctx.globalCompositeOperation = "lighter";
      const fg = ctx.createRadialGradient(18, 0, 0, 18, 0, 20);
      fg.addColorStop(0, "rgba(255,106,154,.3)");
      fg.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = fg;
      ctx.beginPath();
      ctx.arc(18, 0, 20, 0, TAU);
      ctx.fill();
      ctx.globalCompositeOperation = "source-over";
      for (let i = 0; i < 4; i++) {
        const a = (i / 4) * TAU + performance.now() / 500;
        ctx.save();
        ctx.translate(18, 0);
        ctx.rotate(a);
        ctx.fillStyle = "#ff6a9a";
        ctx.beginPath();
        ctx.moveTo(0, -10);
        ctx.lineTo(2.5, 6);
        ctx.lineTo(0, 9);
        ctx.lineTo(-2.5, 6);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
      }
    } else if (type === "mend") {
      // 补天术：手持时青绿生命之光 + 星辰环绕
      ctx.globalCompositeOperation = "lighter";
      const mg = ctx.createRadialGradient(18, 0, 0, 18, 0, 22);
      mg.addColorStop(0, "rgba(168,255,216,.4)");
      mg.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = mg;
      ctx.beginPath();
      ctx.arc(18, 0, 22, 0, TAU);
      ctx.fill();
      ctx.globalCompositeOperation = "source-over";
      // 星形核心
      ctx.fillStyle = "#a8ffd8";
      ctx.shadowColor = "#a8ffd8";
      ctx.shadowBlur = 12;
      ctx.beginPath();
      for (let i = 0; i < 5; i++) {
        const a = (i / 5) * TAU - Math.PI / 2;
        const a2 = ((i + 0.5) / 5) * TAU - Math.PI / 2;
        const r1 = 9, r2 = 4;
        if (i === 0) ctx.moveTo(18 + Math.cos(a) * r1, Math.sin(a) * r1);
        else ctx.lineTo(18 + Math.cos(a) * r1, Math.sin(a) * r1);
        ctx.lineTo(18 + Math.cos(a2) * r2, Math.sin(a2) * r2);
      }
      ctx.closePath();
      ctx.fill();
      ctx.shadowBlur = 0;
      // 环绕光点
      for (let i = 0; i < 4; i++) {
        const a = (i / 4) * TAU + performance.now() / 400;
        ctx.fillStyle = "rgba(200,255,230,.6)";
        ctx.beginPath();
        ctx.arc(18 + Math.cos(a) * 14, Math.sin(a) * 14, 1.5, 0, TAU);
        ctx.fill();
      }
    } else if (type === "stonewall") {
      // 搬山术：手持时巨石虚影 + 土石碎光
      ctx.globalCompositeOperation = "lighter";
      const sg = ctx.createRadialGradient(18, 0, 0, 18, 0, 20);
      sg.addColorStop(0, "rgba(200,184,168,.45)");
      sg.addColorStop(1, "rgba(0,0,0,0)");
      ctx.fillStyle = sg;
      ctx.beginPath();
      ctx.arc(18, 0, 20, 0, TAU);
      ctx.fill();
      ctx.globalCompositeOperation = "source-over";
      // 不规则石块核心
      ctx.fillStyle = "#8a7a6c";
      ctx.strokeStyle = "#3a322c";
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      const rockR = 8;
      for (let i = 0; i < 7; i++) {
        const a = (i / 7) * TAU;
        const rr = rockR * (0.8 + ((i * 37) % 10) / 28);
        const px = 18 + Math.cos(a) * rr;
        const py = Math.sin(a) * rr;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      // 土石碎光
      for (let i = 0; i < 5; i++) {
        const a = (i / 5) * TAU + performance.now() / 500;
        ctx.fillStyle = "rgba(220,200,180,.5)";
        ctx.beginPath();
        ctx.arc(18 + Math.cos(a) * 13, Math.sin(a) * 13, 1.4, 0, TAU);
        ctx.fill();
      }
    } else {
      // 默认木棒
      ctx.strokeStyle = "#7c5330";
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.moveTo(-8, 0);
      ctx.lineTo(22, 0);
      ctx.stroke();
      ctx.fillStyle = "#6b4225";
      ctx.beginPath();
      ctx.arc(25, 0, 5.5 * s, 0, TAU);
      ctx.fill();
    }
    ctx.restore();
}

