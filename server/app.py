#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
石器游戏厅 - 后端服务
=================================
仅依赖 Python 3.6+ 标准库，负责：
1. 静态站点托管（/games/ 前缀）
2. 账号注册 / 登录 / 登出（PBKDF2 密码哈希 + 服务端会话）
3. 每个账号、每款游戏的关卡进度云端存档
4. 游玩场次/活跃追踪 + 后台管理（固定管理员 15755782911）

运行：
    python3 app.py
环境变量：
    GT_HOST  监听地址，默认 127.0.0.1（由 nginx 反向代理）
    GT_PORT  监听端口，默认 8930
    GT_ROOT  静态站点目录，默认 ../site
    GT_DB    SQLite 数据文件，默认 ./data/game-tools.db
"""

import hashlib
import hmac
import json
import mimetypes
import os
import re
import secrets
import socketserver
import sqlite3
import sys
import threading
import time
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import urlparse, unquote, parse_qs
import urllib.request
import base64

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import crypto as gt_crypto

APP_NAME = "石器游戏厅"
PREFIX = "/games"
GAME_IDS = {"stone-wars", "pvz", "carrot", "pokemon", "vice-city", "need-for-speed"}
SESSION_COOKIE = "gt_session"
SESSION_TTL = 30 * 24 * 3600          # 30 天
PBKDF2_ROUNDS = 150000
MAX_BODY = 128 * 1024                 # 请求体上限 128KB（进度数据足够）
USERNAME_RE = re.compile(r"^[\w\u4e00-\u9fa5-]{2,20}$", re.UNICODE)
PHONE_RE = re.compile(r"^1[3-9]\d{9}$")

# 固定管理员：此手机号绑定的账号永远拥有管理权限，且不可被解除
FIXED_ADMIN_PHONE = "15755782911"

# 首页可配置展示的游戏（顺序即默认顺序）
HOME_GAMES = [
    {"id": "stone-wars", "title": "石器大战"},
    {"id": "pvz", "title": "植物大战僵尸加强版"},
    {"id": "carrot", "title": "保卫萝卜"},
    {"id": "pokemon", "title": "精灵宝可梦"},
    {"id": "vice-city", "title": "罪恶都市"},
    {"id": "need-for-speed", "title": "霓虹海岸竞速"},
]

# IP 归属地缓存（免费接口，超时/失败一律「未知」，不影响主流程）
_ip_region_cache = {}
_ip_region_lock = threading.Lock()


BASE_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT_DIR = os.environ.get("GT_ROOT") or os.path.abspath(os.path.join(BASE_DIR, "..", "site"))
DB_PATH = os.environ.get("GT_DB") or os.path.join(BASE_DIR, "data", "game-tools.db")
HOST = os.environ.get("GT_HOST", "127.0.0.1")
PORT = int(os.environ.get("GT_PORT", "8930"))
# PvP 内部接口密钥：仅 Node PvP 服务持有；未配置时内部接口直接关闭
INTERNAL_KEY = os.environ.get("GT_INTERNAL_KEY", "")
# 本地开发：页面跑在 8930、PvP 服务跑在 8931，需要放开跨端口 WebSocket；
# 线上由 nginx 同源反代 /games/pvp-ws，保持 connect-src 'self' 即可
DEV_MODE = os.environ.get("GT_DEV", "") not in ("", "0", "false", "False")

# ---------------------------------------------------------------- PvP 规则常量
PVP_INITIAL_RATING = 1000
PVP_RATING_FLOOR = 100
PVP_PLACEMENT_MATCHES = 5
PVP_FRIEND_LIMIT = 100
PVP_REQUEST_LIMIT = 50
PVP_REQUEST_TTL = 7 * 24 * 3600
PVP_REMATCH_WINDOW = 24 * 3600
PVP_ANTI_FARM_LIMIT = 3

# 登录失败限流：ip -> [时间戳]
_login_hits = {}
_login_lock = threading.Lock()


# ---------------------------------------------------------------- 数据库
def db_connect():
    """每个请求创建独立连接，避免多线程共享 sqlite 连接的问题。"""
    conn = sqlite3.connect(DB_PATH, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    return conn


def init_db():
    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
    conn = db_connect()
    try:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT NOT NULL UNIQUE COLLATE NOCASE,
                phone TEXT,
                pass_hash TEXT NOT NULL,
                salt TEXT NOT NULL,
                created_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS sessions (
                token_hash TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL,
                expires_at INTEGER NOT NULL,
                created_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS progress (
                user_id INTEGER NOT NULL,
                game_id TEXT NOT NULL,
                data TEXT NOT NULL,
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (user_id, game_id)
            );
            CREATE TABLE IF NOT EXISTS prefs (
                user_id INTEGER PRIMARY KEY,
                data TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
            """
        )
        # 兼容旧数据库：逐步补齐新字段/新表（脚本可重复执行）
        columns = [row[1] for row in conn.execute("PRAGMA table_info(users)").fetchall()]
        if "phone" not in columns:
            conn.execute("ALTER TABLE users ADD COLUMN phone TEXT")
        if "is_admin" not in columns:
            conn.execute("ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0")
        if "register_ip" not in columns:
            conn.execute("ALTER TABLE users ADD COLUMN register_ip TEXT")
        if "last_login_ip" not in columns:
            conn.execute("ALTER TABLE users ADD COLUMN last_login_ip TEXT")
        if "last_active_at" not in columns:
            conn.execute("ALTER TABLE users ADD COLUMN last_active_at INTEGER NOT NULL DEFAULT 0")
        conn.execute(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_users_phone ON users(phone) WHERE phone IS NOT NULL"
        )
        conn.execute(
            """CREATE TABLE IF NOT EXISTS user_plays (
                user_id INTEGER NOT NULL,
                game_id TEXT NOT NULL,
                plays INTEGER NOT NULL DEFAULT 0,
                last_play INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (user_id, game_id)
            )"""
        )
        conn.execute(
            """CREATE TABLE IF NOT EXISTS config (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL,
                updated_at INTEGER NOT NULL DEFAULT 0
            )"""
        )
        conn.execute(
            """CREATE TABLE IF NOT EXISTS user_online_time (
                user_id INTEGER PRIMARY KEY,
                total_seconds INTEGER NOT NULL DEFAULT 0,
                last_heartbeat INTEGER NOT NULL DEFAULT 0,
                updated_at INTEGER NOT NULL DEFAULT 0
            )"""
        )
        # ---------------- PvP：档案 / 好友 / 拉黑 / 对局
        conn.execute(
            """CREATE TABLE IF NOT EXISTS pvp_profiles (
                user_id INTEGER PRIMARY KEY,
                rating INTEGER NOT NULL DEFAULT 1000,
                peak_rating INTEGER NOT NULL DEFAULT 1000,
                matches INTEGER NOT NULL DEFAULT 0,
                wins INTEGER NOT NULL DEFAULT 0,
                losses INTEGER NOT NULL DEFAULT 0,
                draws INTEGER NOT NULL DEFAULT 0,
                streak INTEGER NOT NULL DEFAULT 0,
                best_streak INTEGER NOT NULL DEFAULT 0,
                placement_left INTEGER NOT NULL DEFAULT 5,
                updated_at INTEGER NOT NULL DEFAULT 0
            )"""
        )
        conn.execute(
            """CREATE TABLE IF NOT EXISTS pvp_friends (
                user_a INTEGER NOT NULL,
                user_b INTEGER NOT NULL,
                created_at INTEGER NOT NULL,
                PRIMARY KEY (user_a, user_b)
            )"""
        )
        conn.execute(
            """CREATE TABLE IF NOT EXISTS pvp_friend_requests (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                from_id INTEGER NOT NULL,
                to_id INTEGER NOT NULL,
                message TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT 'pending',
                created_at INTEGER NOT NULL,
                expires_at INTEGER NOT NULL
            )"""
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_pvp_req_to ON pvp_friend_requests(to_id, status, expires_at)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_pvp_req_from ON pvp_friend_requests(from_id, status)"
        )
        conn.execute(
            """CREATE TABLE IF NOT EXISTS pvp_blocks (
                user_id INTEGER NOT NULL,
                blocked_id INTEGER NOT NULL,
                created_at INTEGER NOT NULL,
                PRIMARY KEY (user_id, blocked_id)
            )"""
        )
        conn.execute(
            """CREATE TABLE IF NOT EXISTS pvp_matches (
                id TEXT PRIMARY KEY,
                mode TEXT NOT NULL,
                map TEXT NOT NULL,
                player_a INTEGER NOT NULL,
                player_b INTEGER NOT NULL,
                winner INTEGER NOT NULL DEFAULT -1,
                rated INTEGER NOT NULL DEFAULT 0,
                rating_a_before INTEGER NOT NULL DEFAULT 0,
                rating_b_before INTEGER NOT NULL DEFAULT 0,
                rating_a_after INTEGER NOT NULL DEFAULT 0,
                rating_b_after INTEGER NOT NULL DEFAULT 0,
                reason TEXT NOT NULL DEFAULT '',
                duration INTEGER NOT NULL DEFAULT 0,
                stats_a TEXT NOT NULL DEFAULT '{}',
                stats_b TEXT NOT NULL DEFAULT '{}',
                created_at INTEGER NOT NULL
            )"""
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_pvp_match_a ON pvp_matches(player_a, created_at)"
        )
        conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_pvp_match_b ON pvp_matches(player_b, created_at)"
        )
        conn.commit()
    finally:
        conn.close()


def hash_password(password, salt_hex):
    """PBKDF2-HMAC-SHA256，返回十六进制摘要。"""
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), bytes.fromhex(salt_hex), PBKDF2_ROUNDS)
    return dk.hex()


def token_hash(token):
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def mask_phone(phone):
    """手机号脱敏：138****8888"""
    if not phone:
        return ""
    if len(phone) == 11:
        return phone[:3] + "****" + phone[7:]
    return phone[:3] + "****"


def ip_region(ip):
    """根据 IP 显示归属地：局域网直接标注，公网走免费接口（带缓存，失败返回「未知」）。"""
    if not ip:
        return "未知"
    ip = ip.strip()
    if ip in ("127.0.0.1", "::1", "::", "0.0.0.0") or ip.startswith("127."):
        return "本地网络"
    if ":" in ip:
        return "未知（IPv6）"
    parts = ip.split(".")
    if len(parts) != 4:
        return "未知"
    try:
        nums = tuple(int(p) for p in parts)
    except ValueError:
        return "未知"
    if not all(0 <= n <= 255 for n in nums):
        return "未知"
    if nums[0] == 10 or (nums[0] == 172 and 16 <= nums[1] <= 31) or (nums[0] == 192 and nums[1] == 168) or (nums[0] == 169 and nums[1] == 254):
        return "本地网络"
    with _ip_region_lock:
        hit = _ip_region_cache.get(ip)
    if hit is not None:
        return hit
    region = "未知"
    try:
        from urllib.parse import quote
        url = "http://whois.pconline.com.cn/ipJson.jsp?ip=%s&json=true" % quote(ip)
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0)"})
        with urllib.request.urlopen(req, timeout=2) as resp:
            text = resp.read().decode("gbk", "ignore")
        start, end = text.find("{"), text.rfind("}")
        if start >= 0 and end > start:
            data = json.loads(text[start:end + 1])
            region = str(data.get("region") or data.get("regiondesc") or "未知").strip() or "未知"
    except Exception:
        region = "未知"
    with _ip_region_lock:
        if len(_ip_region_cache) >= 2048:
            _ip_region_cache.clear()
        _ip_region_cache[ip] = region
    return region


def summarize_progress(game_id, data):
    """把进度 JSON 压成后台展示用的小摘要。"""
    if not isinstance(data, dict):
        return {}
    if game_id in ("stone-wars", "pvz", "carrot"):
        return {
            "unlocked": data.get("unlocked", 1),
            "stars": len(data.get("stars") or {}),
            "cleared": len(data.get("cleared") or {}),
            "endlessBest": data.get("endlessBest", 0),
        }
    if game_id == "pokemon":
        return {
            "caught": len(data.get("caught") or {}),
            "questsDone": data.get("questsDone", 0),
            "money": data.get("money", 0),
        }
    if game_id == "vice-city":
        return {
            "missionsDone": data.get("missionsDone", 0),
            "money": data.get("money", 0),
            "weapons": len(data.get("weapons") or []),
        }
    if game_id == "need-for-speed":
        return {
            "racesDone": data.get("racesDone", 0),
            "wins": data.get("wins", 0),
            "bestLap": data.get("bestLap", 0),
        }
    return {}


# ---------------------------------------------------------------- PvP 数据帮助
def pvp_rank_name(rating):
    """积分 -> 段位（与前端 pvp-config.js 保持一致）。"""
    r = int(rating or PVP_INITIAL_RATING)
    if r < 900:
        return "青铜"
    if r < 1100:
        return "白银"
    if r < 1300:
        return "黄金"
    if r < 1500:
        return "铂金"
    if r < 1700:
        return "钻石"
    return "王者"


def pvp_ensure_profile(conn, user_id):
    """保证每个参与 PvP 的账号都有一条档案，返回该行。"""
    now = int(time.time())
    conn.execute(
        "INSERT OR IGNORE INTO pvp_profiles(user_id, rating, peak_rating, placement_left, updated_at) "
        "VALUES (?,?,?,?,?)",
        (user_id, PVP_INITIAL_RATING, PVP_INITIAL_RATING, PVP_PLACEMENT_MATCHES, now),
    )
    return conn.execute("SELECT * FROM pvp_profiles WHERE user_id = ?", (user_id,)).fetchone()


def pvp_profile_dict(row):
    if not row:
        return {
            "rating": PVP_INITIAL_RATING,
            "peak": PVP_INITIAL_RATING,
            "matches": 0, "wins": 0, "losses": 0, "draws": 0,
            "streak": 0, "bestStreak": 0, "placementLeft": PVP_PLACEMENT_MATCHES,
            "rank": pvp_rank_name(PVP_INITIAL_RATING),
            "winRate": 0.0,
        }
    matches = row["matches"] or 0
    wins = row["wins"] or 0
    return {
        "rating": int(row["rating"]),
        "peak": int(row["peak_rating"]),
        "matches": matches,
        "wins": wins,
        "losses": row["losses"] or 0,
        "draws": row["draws"] or 0,
        "streak": row["streak"] or 0,
        "bestStreak": row["best_streak"] or 0,
        "placementLeft": row["placement_left"] or 0,
        "rank": pvp_rank_name(row["rating"]),
        "winRate": round(wins / matches * 100, 1) if matches else 0.0,
    }


def pvp_user_info(conn, user_id):
    """用户基础资料 + PvP 档案（供好友/排行/内部接口复用）。"""
    row = conn.execute("SELECT id, username FROM users WHERE id = ?", (user_id,)).fetchone()
    if not row:
        return None
    prof = conn.execute("SELECT * FROM pvp_profiles WHERE user_id = ?", (user_id,)).fetchone()
    return {"id": row["id"], "name": row["username"], **pvp_profile_dict(prof)}


def pvp_friend_count(conn, user_id):
    row = conn.execute(
        "SELECT COUNT(*) AS c FROM pvp_friends WHERE user_a = ? OR user_b = ?",
        (user_id, user_id),
    ).fetchone()
    return row["c"] if row else 0


def pvp_accept_request(conn, request_row, now):
    """把一条待处理申请转为好友关系，并清理双方其他待处理申请。"""
    f, t = request_row["from_id"], request_row["to_id"]
    a, b = pvp_pair(f, t)
    if pvp_friend_count(conn, f) >= PVP_FRIEND_LIMIT:
        raise ApiError(400, "对方好友已满")
    if pvp_friend_count(conn, t) >= PVP_FRIEND_LIMIT:
        raise ApiError(400, "你的好友已满")
    conn.execute(
        "INSERT OR IGNORE INTO pvp_friends(user_a, user_b, created_at) VALUES (?,?,?)",
        (a, b, now),
    )
    conn.execute(
        "UPDATE pvp_friend_requests SET status='declined' WHERE id<>? AND status='pending' "
        "AND ((from_id=? AND to_id=?) OR (from_id=? AND to_id=?))",
        (request_row["id"], f, t, t, f),
    )
    conn.execute(
        "UPDATE pvp_friend_requests SET status='accepted' WHERE id=?",
        (request_row["id"],),
    )


def pvp_pair(a, b):
    """好友关系统一按 (小 id, 大 id) 存储。"""
    a, b = int(a), int(b)
    return (a, b) if a < b else (b, a)


def pvp_relation(conn, me, other):
    """返回 me 与 other 的关系：friend / pending_out / pending_in / blocked / none。"""
    now = int(time.time())
    if conn.execute(
        "SELECT 1 FROM pvp_blocks WHERE (user_id=? AND blocked_id=?) OR (user_id=? AND blocked_id=?)",
        (me, other, other, me),
    ).fetchone():
        return "blocked"
    a, b = pvp_pair(me, other)
    if conn.execute("SELECT 1 FROM pvp_friends WHERE user_a=? AND user_b=?", (a, b)).fetchone():
        return "friend"
    row = conn.execute(
        "SELECT from_id FROM pvp_friend_requests WHERE status='pending' AND expires_at>? "
        "AND ((from_id=? AND to_id=?) OR (from_id=? AND to_id=?)) LIMIT 1",
        (now, me, other, other, me),
    ).fetchone()
    if row:
        return "pending_out" if row["from_id"] == me else "pending_in"
    return "none"


def pvp_expected(ra, rb):
    return 1.0 / (1.0 + 10 ** ((rb - ra) / 400.0))


def pvp_k_factor(profile_row):
    """前 5 场用 K=40 快速定位，之后 K=32。"""
    return 40 if (profile_row["placement_left"] or 0) > 0 else 32


# ---------------------------------------------------------------- HTTP 帮助
class ApiError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message


class Handler(BaseHTTPRequestHandler):
    server_version = "StoneArcade/1.0"
    protocol_version = "HTTP/1.1"

    # ---------------- 基础响应
    def _send(self, status, body, content_type="application/json; charset=utf-8", headers=None):
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "same-origin")
        self.send_header("X-Frame-Options", "SAMEORIGIN")
        extra = dict(headers or {})
        extra.setdefault("Cache-Control", "no-store")  # API 不缓存；静态文件自带缓存策略
        for k, v in extra.items():
            self.send_header(k, v)
        self.end_headers()
        try:
            self.wfile.write(body)
        except ConnectionError:
            pass

    def _json(self, status, obj, headers=None):
        self._send(status, json.dumps(obj, ensure_ascii=False), "application/json; charset=utf-8", headers)

    # ---------------- 请求分发
    def do_GET(self):
        self._route("GET")

    def do_HEAD(self):
        self._route("HEAD")

    def do_POST(self):
        self._route("POST")

    def do_PUT(self):
        self._route("PUT")

    def _route(self, method):
        parsed = urlparse(self.path)
        path = unquote(parsed.path)
        try:
            if path == PREFIX:
                self.send_response(301)
                self.send_header("Location", PREFIX + "/")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            if path.startswith(PREFIX + "/api/"):
                self._handle_api(method, path[len(PREFIX + "/api"):])
                return
            if path == PREFIX + "/healthz":
                self._json(200, {"ok": True, "time": int(time.time())})
                return
            if method in ("GET", "HEAD") and (path == PREFIX + "/" or path.startswith(PREFIX + "/")):
                self._serve_static(path, head=(method == "HEAD"))
                return
            self._json(404, {"error": "未找到该路径"})
        except ApiError as exc:
            self._json(exc.status, {"error": exc.message})
        except ConnectionError:
            # 客户端提前断开（含 BrokenPipe / ConnectionReset / ConnectionAborted）
            pass
        except Exception as exc:  # 兜底，避免线程异常导致连接悬挂
            sys.stderr.write("unhandled error: %r\n" % (exc,))
            try:
                self._json(500, {"error": "服务器内部错误"})
            except Exception:
                pass

    # ---------------- 静态文件
    def _serve_static(self, path, head=False):
        rel = path[len(PREFIX) + 1:]
        if not rel or rel.endswith("/"):
            rel += "index.html"
        # 防目录穿越
        target = os.path.abspath(os.path.join(ROOT_DIR, rel))
        if not target.startswith(os.path.abspath(ROOT_DIR) + os.sep) and target != os.path.abspath(ROOT_DIR):
            raise ApiError(403, "禁止访问")
        if os.path.isdir(target):
            target = os.path.join(target, "index.html")
        if not os.path.isfile(target):
            # 单页应用回退：无扩展名的路径返回首页
            if "." not in os.path.basename(target):
                target = os.path.join(ROOT_DIR, "index.html")
            if not os.path.isfile(target):
                raise ApiError(404, "文件不存在")
        ctype = mimetypes.guess_type(target)[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype in ("application/javascript", "application/json", "image/svg+xml"):
            ctype += "; charset=utf-8"
        cache = "no-cache" if target.endswith(".html") else "public, max-age=300"
        headers = {"Cache-Control": cache}
        data = None
        # 大体积静态资源：存在同名 .gz 且客户端支持时下发 gzip
        zpath = target + ".gz"
        if "gzip" in (self.headers.get("Accept-Encoding") or "") and os.path.isfile(zpath):
            with open(zpath, "rb") as fh:
                data = fh.read()
            headers["Content-Encoding"] = "gzip"
            headers["Vary"] = "Accept-Encoding"
            headers["Cache-Control"] = "public, max-age=31536000"
        if target.endswith(".html"):
            connect = "connect-src 'self'"
            if DEV_MODE:
                connect += " ws://127.0.0.1:8931 ws://localhost:8931"
            headers["Content-Security-Policy"] = (
                "default-src 'self'; img-src 'self' data:; "
                "style-src 'self' 'unsafe-inline'; script-src 'self'; "
                + connect
                + "; font-src 'self'; media-src 'self' blob:"
            )
        if data is None:
            with open(target, "rb") as fh:
                data = fh.read()
        self._send(200, b"" if head else data, ctype, headers)

    # ---------------- API
    def _handle_api(self, method, sub):
        if sub == "/register" and method == "POST":
            return self._api_register()
        if sub == "/crypto-key" and method == "GET":
            return self._api_crypto_key()
        if sub == "/login" and method == "POST":
            return self._api_login()
        if sub == "/logout" and method == "POST":
            return self._api_logout()
        if sub == "/bind-phone" and method == "POST":
            return self._api_bind_phone()
        if sub == "/change-password" and method == "POST":
            return self._api_change_password()
        if sub == "/change-username" and method == "POST":
            return self._api_change_username()
        if sub == "/me" and method == "GET":
            return self._api_me()
        if sub == "/progress" and method == "PUT":
            return self._api_save_progress()
        if sub == "/prefs" and method == "PUT":
            return self._api_save_prefs()
        if sub == "/track" and method == "POST":
            return self._api_track()
        if sub == "/heartbeat" and method == "POST":
            return self._api_heartbeat()
        if sub == "/leaderboard" and method == "GET":
            return self._api_leaderboard()
        if sub == "/config" and method == "GET":
            return self._api_config()
        # ---------------- PvP 对外接口（登录账号）
        if sub == "/pvp/profile" and method == "GET":
            return self._api_pvp_profile()
        if sub == "/pvp/friends" and method == "GET":
            return self._api_pvp_friends()
        if sub == "/pvp/friends/request" and method == "POST":
            return self._api_pvp_friend_request()
        if sub == "/pvp/friends/accept" and method == "POST":
            return self._api_pvp_friend_accept()
        if sub == "/pvp/friends/decline" and method == "POST":
            return self._api_pvp_friend_decline()
        if sub == "/pvp/friends/delete" and method == "POST":
            return self._api_pvp_friend_delete()
        if sub == "/pvp/friends/block" and method == "POST":
            return self._api_pvp_friend_block()
        if sub == "/pvp/search" and method == "GET":
            return self._api_pvp_search()
        if sub == "/pvp/records" and method == "GET":
            return self._api_pvp_records()
        if sub == "/pvp/leaderboard" and method == "GET":
            return self._api_pvp_leaderboard()
        # ---------------- PvP 内部接口（仅 127.0.0.1 Node 服务）
        if sub == "/pvp/internal/session" and method == "POST":
            return self._api_pvp_internal_session()
        if sub == "/pvp/internal/users" and method == "GET":
            return self._api_pvp_internal_users()
        if sub == "/pvp/internal/friends" and method == "GET":
            return self._api_pvp_internal_friends()
        if sub == "/pvp/internal/result" and method == "POST":
            return self._api_pvp_internal_result()
        if sub == "/admin/stats" and method == "GET":
            return self._api_admin_stats()
        if sub == "/admin/users" and method == "GET":
            return self._api_admin_users()
        if sub == "/admin/users/admin" and method == "PUT":
            return self._api_admin_toggle()
        if sub == "/admin/users/password" and method == "PUT":
            return self._api_admin_reset_password()
        if sub == "/admin/ip-region" and method == "GET":
            return self._api_admin_ip_region()
        if sub == "/admin/config" and method == "GET":
            return self._api_admin_config()
        if sub == "/admin/config" and method == "PUT":
            return self._api_admin_save_config()
        raise ApiError(404, "接口不存在")

    def _read_json(self):
        try:
            length = int(self.headers.get("Content-Length") or "0")
        except ValueError:
            raise ApiError(400, "请求长度无效")
        if length <= 0:
            raise ApiError(400, "请求体为空")
        if length > MAX_BODY:
            raise ApiError(413, "请求体过大")
        raw = self.rfile.read(length)
        try:
            data = json.loads(raw.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            raise ApiError(400, "JSON 格式错误")
        if not isinstance(data, dict):
            raise ApiError(400, "请求格式错误")
        return data

    def _discard_body(self):
        """请求体未使用时也要读掉，避免 keep-alive 连接里残留内容污染下一个请求。"""
        try:
            length = int(self.headers.get("Content-Length") or "0")
        except ValueError:
            length = 0
        if 0 < length <= MAX_BODY:
            try:
                self.rfile.read(length)
            except Exception:
                pass

    def _check_origin(self):
        """同源校验：只比较主机名，兼容反向代理时 Host 带/不带端口的情况。"""
        origin = self.headers.get("Origin")
        if not origin:
            return
        host = self.headers.get("Host", "")
        parsed = urlparse(origin)
        host_name = host.split(":")[0].strip().lower()
        if parsed.hostname and parsed.hostname.strip().lower() != host_name:
            raise ApiError(403, "来源不被允许")

    def _client_ip(self):
        """nginx 反向代理后 client_address 永远是 127.0.0.1，登录限流需读取真实 IP。"""
        real = self.headers.get("X-Real-IP")
        if real:
            return real.strip()[:64]
        forwarded = self.headers.get("X-Forwarded-For")
        if forwarded:
            return forwarded.split(",")[0].strip()[:64]
        return self.client_address[0]

    def _current_user(self):
        return self._user_from_cookie(self.headers.get("Cookie"))

    def _user_from_cookie(self, cookie_header):
        """根据 Cookie 头解析登录用户；PvP 服务内部鉴权也复用这一逻辑。"""
        if not cookie_header:
            return None
        try:
            cookie = SimpleCookie()
            cookie.load(cookie_header)
            morsel = cookie.get(SESSION_COOKIE)
        except Exception:
            return None
        if not morsel:
            return None
        conn = db_connect()
        try:
            row = conn.execute(
                "SELECT u.id, u.username, u.phone, u.is_admin, s.expires_at FROM sessions s "
                "JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?",
                (token_hash(morsel.value),),
            ).fetchone()
        finally:
            conn.close()
        if not row or row["expires_at"] < int(time.time()):
            return None
        user = {
            "id": row["id"],
            "username": row["username"],
            "phone": row["phone"],
            # 固定管理员：绑定指定手机号的账号永远拥有管理权
            "is_admin": bool(row["is_admin"]) or row["phone"] == FIXED_ADMIN_PHONE,
        }
        return user

    def _require_internal(self):
        """内部接口：仅 Node PvP 服务持有密钥，未配置密钥时一律拒绝。"""
        key = self.headers.get("X-Internal-Key") or ""
        if not INTERNAL_KEY or not hmac.compare_digest(key, INTERNAL_KEY):
            raise ApiError(403, "内部接口禁止访问")

    def _require_admin(self):
        user = self._current_user()
        if not user:
            raise ApiError(401, "请先登录")
        if not user.get("is_admin"):
            raise ApiError(403, "需要管理员权限")
        return user

    def _touch_active(self, user_id):
        conn = db_connect()
        try:
            conn.execute("UPDATE users SET last_active_at = ? WHERE id = ?", (int(time.time()), user_id))
            conn.commit()
        finally:
            conn.close()

    def _create_session(self, user_id):
        token = secrets.token_urlsafe(32)
        now = int(time.time())
        conn = db_connect()
        try:
            conn.execute("DELETE FROM sessions WHERE expires_at < ?", (now,))
            conn.execute(
                "INSERT INTO sessions(token_hash, user_id, expires_at, created_at) VALUES (?,?,?,?)",
                (token_hash(token), user_id, now + SESSION_TTL, now),
            )
            conn.commit()
        finally:
            conn.close()
        return token

    def _session_cookie(self, token):
        return "%s=%s; Path=%s; HttpOnly; SameSite=Lax; Max-Age=%d" % (
            SESSION_COOKIE, token, PREFIX, SESSION_TTL
        )

    def _api_crypto_key(self):
        key = gt_crypto.get_key()
        return self._json(200, key.public_jwk())

    def _decrypt_password(self, data):
        pw = data.get("password")
        if pw is None:
            return ""
        if isinstance(pw, str) and len(pw) >= 200 and re.match(r'^[A-Za-z0-9+/=]+$', pw):
            try:
                raw = base64.b64decode(pw)
                plain = gt_crypto.get_key().decrypt(raw)
                return plain.decode("utf-8")
            except Exception:
                raise ApiError(400, "密码解密失败，请刷新页面重试")
        return str(pw)

    # ---- 注册
    def _api_register(self):
        self._check_origin()
        data = self._read_json()
        username = str(data.get("username", "")).strip()
        phone = str(data.get("phone", "")).strip()
        password = self._decrypt_password(data)
        if not USERNAME_RE.match(username):
            raise ApiError(400, "用户名需为 2-20 位中文、字母、数字、下划线或短横线")
        if PHONE_RE.match(username):
            raise ApiError(400, "用户名不能是手机号格式")
        if not phone:
            raise ApiError(400, "手机号必填")
        if not PHONE_RE.match(phone):
            raise ApiError(400, "请输入正确的 11 位手机号")
        if len(password) < 6 or len(password) > 72:
            raise ApiError(400, "密码长度需为 6-72 位")
        salt = secrets.token_hex(16)
        pass_hash = hash_password(password, salt)
        register_ip = self._client_ip()
        conn = db_connect()
        try:
            try:
                cur = conn.execute(
                    "INSERT INTO users(username, phone, pass_hash, salt, created_at, register_ip) VALUES (?,?,?,?,?,?)",
                    (username, phone or None, pass_hash, salt, int(time.time()), register_ip),
                )
            except sqlite3.IntegrityError:
                conn.rollback()
                if phone and conn.execute("SELECT 1 FROM users WHERE phone = ?", (phone,)).fetchone():
                    raise ApiError(409, "该手机号已被绑定")
                raise ApiError(409, "该用户名已被注册")
            conn.commit()
            user_id = cur.lastrowid
        finally:
            conn.close()
        token = self._create_session(user_id)
        self._json(200, {"user": {"id": user_id, "username": username, "phone": mask_phone(phone)}},
                   {"Set-Cookie": self._session_cookie(token)})

    # ---- 登录：仅支持手机号
    def _api_login(self):
        self._check_origin()
        data = self._read_json()
        phone = str(data.get("phone") or data.get("identifier") or "").strip()
        password = self._decrypt_password(data)
        if not phone:
            raise ApiError(400, "请输入手机号")
        if not PHONE_RE.match(phone):
            raise ApiError(400, "请输入正确的 11 位手机号")
        ip = self._client_ip()
        now = time.time()
        with _login_lock:
            hits = [t for t in _login_hits.get(ip, []) if now - t < 300]
            if len(hits) >= 12:
                raise ApiError(429, "尝试次数过多，请 5 分钟后再试")
            _login_hits[ip] = hits
        conn = db_connect()
        try:
            row = conn.execute(
                "SELECT id, username, phone, pass_hash, salt FROM users WHERE phone = ?",
                (phone,),
            ).fetchone()
        finally:
            conn.close()
        ok = False
        if row:
            calc = hash_password(password, row["salt"])
            ok = hmac.compare_digest(calc, row["pass_hash"])
        if not ok:
            with _login_lock:
                _login_hits.setdefault(ip, []).append(now)
            raise ApiError(401, "手机号或密码不正确")
        with _login_lock:
            _login_hits.pop(ip, None)
        token = self._create_session(row["id"])
        conn = db_connect()
        try:
            conn.execute("UPDATE users SET last_login_ip = ?, last_active_at = ? WHERE id = ?",
                        (ip, int(time.time()), row["id"]))
            conn.commit()
        finally:
            conn.close()
        self._json(200, {"user": {"id": row["id"], "username": row["username"], "phone": mask_phone(row["phone"])}},
                   {"Set-Cookie": self._session_cookie(token)})

    # ---- 绑定手机号（不做验证码，手机号全局唯一）
    def _api_bind_phone(self):
        self._check_origin()
        user = self._current_user()
        if not user:
            raise ApiError(401, "请先登录")
        data = self._read_json()
        phone = str(data.get("phone", "")).strip()
        if not PHONE_RE.match(phone):
            raise ApiError(400, "请输入正确的 11 位手机号")
        conn = db_connect()
        try:
            row = conn.execute("SELECT phone FROM users WHERE id = ?", (user["id"],)).fetchone()
            if not row:
                raise ApiError(401, "账号不存在")
            if row["phone"]:
                if row["phone"] == phone:
                    safe_user = {"id": user["id"], "username": user["username"],
                                 "phone": mask_phone(phone), "is_admin": user.get("is_admin", False)}
                    return self._json(200, {"user": safe_user, "phone": mask_phone(phone)})
                raise ApiError(409, "当前账号已绑定其他手机号")
            try:
                conn.execute("UPDATE users SET phone = ? WHERE id = ?", (phone, user["id"]))
            except sqlite3.IntegrityError:
                conn.rollback()
                raise ApiError(409, "该手机号已被绑定")
            conn.commit()
            updated = {"id": user["id"], "username": user["username"], "phone": mask_phone(phone)}
            self._json(200, {"user": updated})
        finally:
            conn.close()

    # ---- 修改密码（需验证旧密码）
    def _api_change_password(self):
        self._check_origin()
        user = self._current_user()
        if not user:
            raise ApiError(401, "请先登录")
        data = self._read_json()
        old_password = self._decrypt_password({"password": data.get("oldPassword")})
        new_password = self._decrypt_password({"password": data.get("newPassword")})
        if len(new_password) < 6 or len(new_password) > 72:
            raise ApiError(400, "新密码长度需为 6-72 位")
        conn = db_connect()
        try:
            row = conn.execute(
                "SELECT pass_hash, salt FROM users WHERE id = ?", (user["id"],)
            ).fetchone()
            if not row:
                raise ApiError(401, "账号不存在")
            calc = hash_password(old_password, row["salt"])
            if not hmac.compare_digest(calc, row["pass_hash"]):
                raise ApiError(401, "原密码不正确")
            new_salt = secrets.token_hex(16)
            new_hash = hash_password(new_password, new_salt)
            conn.execute(
                "UPDATE users SET pass_hash = ?, salt = ? WHERE id = ?",
                (new_hash, new_salt, user["id"]),
            )
            conn.commit()
        finally:
            conn.close()
        return self._json(200, {"ok": True})

    # ---- 修改用户名
    def _api_change_username(self):
        self._check_origin()
        user = self._current_user()
        if not user:
            raise ApiError(401, "请先登录")
        data = self._read_json()
        new_username = str(data.get("username") or "").strip()
        if not USERNAME_RE.match(new_username):
            raise ApiError(400, "用户名需为 2-20 位中文、字母、数字、下划线或短横线")
        if PHONE_RE.match(new_username):
            raise ApiError(400, "用户名不能是手机号格式")
        if new_username.lower() == user["username"].lower():
            return self._json(200, {"ok": True, "user": user})
        conn = db_connect()
        try:
            try:
                conn.execute(
                    "UPDATE users SET username = ? WHERE id = ?",
                    (new_username, user["id"]),
                )
                conn.commit()
            except sqlite3.IntegrityError:
                conn.rollback()
                raise ApiError(409, "该用户名已被使用")
            updated = {"id": user["id"], "username": new_username, "phone": mask_phone(user.get("phone") or "")}
        finally:
            conn.close()
        return self._json(200, {"ok": True, "user": updated})

    # ---- 登出
    def _api_logout(self):
        self._check_origin()
        self._discard_body()
        cookie_header = self.headers.get("Cookie")
        if cookie_header:
            try:
                cookie = SimpleCookie()
                cookie.load(cookie_header)
                morsel = cookie.get(SESSION_COOKIE)
                if morsel:
                    conn = db_connect()
                    try:
                        conn.execute("DELETE FROM sessions WHERE token_hash = ?", (token_hash(morsel.value),))
                        conn.commit()
                    finally:
                        conn.close()
            except Exception:
                pass
        self._json(200, {"ok": True},
                   {"Set-Cookie": "%s=; Path=%s; HttpOnly; SameSite=Lax; Max-Age=0" % (SESSION_COOKIE, PREFIX)})

    # ---- 当前用户 + 全部进度 + 偏好设置
    def _api_me(self):
        user = self._current_user()
        if not user:
            self._json(200, {"user": None, "progress": {}, "prefs": {}})
            return
        conn = db_connect()
        try:
            rows = conn.execute("SELECT game_id, data, updated_at FROM progress WHERE user_id = ?", (user["id"],)).fetchall()
            pref_row = conn.execute("SELECT data FROM prefs WHERE user_id = ?", (user["id"],)).fetchone()
        finally:
            conn.close()
        self._touch_active(user["id"])
        progress = {}
        for row in rows:
            try:
                progress[row["game_id"]] = json.loads(row["data"])
            except ValueError:
                continue
        prefs = {}
        if pref_row:
            try:
                prefs = json.loads(pref_row["data"])
            except ValueError:
                prefs = {}
            if not isinstance(prefs, dict):
                prefs = {}
        # 对外脱敏手机号
        safe_user = {
            "id": user["id"],
            "username": user["username"],
            "phone": mask_phone(user.get("phone") or ""),
            "is_admin": user.get("is_admin", False),
        }
        self._json(200, {"user": safe_user, "progress": progress, "prefs": prefs})

    # ---- 保存进度（整份覆盖）
    def _api_save_progress(self):
        self._check_origin()
        user = self._current_user()
        if not user:
            raise ApiError(401, "请先登录")
        data = self._read_json()
        game_id = str(data.get("gameId", ""))
        progress = data.get("data")
        if game_id not in GAME_IDS:
            raise ApiError(400, "未知游戏")
        if not isinstance(progress, dict):
            raise ApiError(400, "进度格式错误")
        encoded = json.dumps(progress, ensure_ascii=False, separators=(",", ":"))
        if len(encoded.encode("utf-8")) > 96 * 1024:
            raise ApiError(413, "进度数据过大")
        now = int(time.time())
        conn = db_connect()
        try:
            conn.execute(
                "INSERT INTO progress(user_id, game_id, data, updated_at) VALUES (?,?,?,?) "
                "ON CONFLICT(user_id, game_id) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at",
                (user["id"], game_id, encoded, now),
            )
            conn.commit()
        finally:
            conn.close()
        self._json(200, {"ok": True, "updatedAt": now})

    # ---- 保存偏好设置（与已有内容合并）
    def _api_save_prefs(self):
        self._check_origin()
        user = self._current_user()
        if not user:
            raise ApiError(401, "请先登录")
        data = self._read_json()
        prefs = data.get("data")
        if not isinstance(prefs, dict):
            raise ApiError(400, "偏好设置格式错误")
        conn = db_connect()
        try:
            row = conn.execute("SELECT data FROM prefs WHERE user_id = ?", (user["id"],)).fetchone()
            merged = {}
            if row:
                try:
                    merged = json.loads(row["data"])
                except ValueError:
                    merged = {}
                if not isinstance(merged, dict):
                    merged = {}
            merged.update(prefs)
            encoded = json.dumps(merged, ensure_ascii=False, separators=(",", ":"))
            if len(encoded.encode("utf-8")) > 16 * 1024:
                raise ApiError(413, "偏好设置过大")
            now = int(time.time())
            conn.execute(
                "INSERT INTO prefs(user_id, data, updated_at) VALUES (?,?,?) "
                "ON CONFLICT(user_id) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at",
                (user["id"], encoded, now),
            )
            conn.commit()
        finally:
            conn.close()
        self._json(200, {"ok": True, "prefs": merged, "updatedAt": now})

    # ---- 游玩追踪：进入一次游戏记一场（未登录忽略）
    def _api_track(self):
        self._check_origin()
        user = self._current_user()
        if not user:
            return self._json(200, {"ok": True, "guest": True})
        data = self._read_json()
        game_id = str(data.get("gameId", ""))
        if game_id not in GAME_IDS:
            raise ApiError(400, "未知游戏")
        now = int(time.time())
        conn = db_connect()
        try:
            conn.execute(
                "INSERT INTO user_plays(user_id, game_id, plays, last_play) VALUES (?,?,1,?) "
                "ON CONFLICT(user_id, game_id) DO UPDATE SET plays=plays+1, last_play=excluded.last_play",
                (user["id"], game_id, now),
            )
            conn.execute("UPDATE users SET last_active_at = ? WHERE id = ?", (now, user["id"]))
            conn.commit()
        finally:
            conn.close()
        return self._json(200, {"ok": True})

    # ---- 心跳：累计在线时长（登录用户每 60s 上报一次）
    HEARTBEAT_INTERVAL = 60  # 秒，与前端上报间隔一致
    HEARTBEAT_MAX_GAP = 180  # 单次最多累计 3 分钟，防止长时间挂起后一次性刷量

    def _api_heartbeat(self):
        self._check_origin()
        user = self._current_user()
        if not user:
            raise ApiError(401, "请先登录")
        self._discard_body()
        now = int(time.time())
        conn = db_connect()
        try:
            row = conn.execute(
                "SELECT total_seconds, last_heartbeat FROM user_online_time WHERE user_id = ?",
                (user["id"],),
            ).fetchone()
            if row:
                last = row["last_heartbeat"] or 0
                gap = max(0, now - last)
                # 只累计合理区间内的时长（防挂起/防刷）
                add = min(gap, self.HEARTBEAT_MAX_GAP) if gap > 0 else 0
                total = (row["total_seconds"] or 0) + add
                conn.execute(
                    "UPDATE user_online_time SET total_seconds = ?, last_heartbeat = ?, updated_at = ? "
                    "WHERE user_id = ?",
                    (total, now, now, user["id"]),
                )
            else:
                conn.execute(
                    "INSERT INTO user_online_time(user_id, total_seconds, last_heartbeat, updated_at) "
                    "VALUES (?, 0, ?, ?)",
                    (user["id"], now, now),
                )
            conn.execute("UPDATE users SET last_active_at = ? WHERE id = ?", (now, user["id"]))
            conn.commit()
        finally:
            conn.close()
        return self._json(200, {"ok": True})

    # ================================================================ PvP 对外
    def _pvp_require_user(self):
        user = self._current_user()
        if not user:
            raise ApiError(401, "请先登录后再进行对战")
        return user

    def _api_pvp_profile(self):
        user = self._pvp_require_user()
        conn = db_connect()
        try:
            row = pvp_ensure_profile(conn, user["id"])
            conn.commit()
            prof = pvp_profile_dict(row)
        finally:
            conn.close()
        return self._json(200, {
            "user": {"id": user["id"], "name": user["username"]},
            "profile": prof,
        })

    def _api_pvp_friends(self):
        user = self._pvp_require_user()
        now = int(time.time())
        conn = db_connect()
        try:
            conn.execute(
                "UPDATE pvp_friend_requests SET status='expired' WHERE status='pending' AND expires_at<=?",
                (now,),
            )
            pairs = conn.execute(
                "SELECT user_a, user_b, created_at FROM pvp_friends WHERE user_a=? OR user_b=?",
                (user["id"], user["id"]),
            ).fetchall()
            friends = []
            for row in pairs:
                other = row["user_b"] if row["user_a"] == user["id"] else row["user_a"]
                info = pvp_user_info(conn, other)
                if info:
                    info["since"] = row["created_at"]
                    friends.append(info)
            friends.sort(key=lambda e: e["name"])
            incoming = [
                {
                    "id": r["id"], "from": r["from_id"], "name": r["name"],
                    "rating": r["rating"] or PVP_INITIAL_RATING,
                    "message": r["message"], "createdAt": r["created_at"],
                }
                for r in conn.execute(
                    "SELECT r.id, r.from_id, r.message, r.created_at, u.username AS name, p.rating "
                    "FROM pvp_friend_requests r JOIN users u ON u.id=r.from_id "
                    "LEFT JOIN pvp_profiles p ON p.user_id=r.from_id "
                    "WHERE r.to_id=? AND r.status='pending' AND r.expires_at>? ORDER BY r.created_at DESC",
                    (user["id"], now),
                ).fetchall()
            ]
            outgoing = [
                {
                    "id": r["id"], "to": r["to_id"], "name": r["name"],
                    "rating": r["rating"] or PVP_INITIAL_RATING,
                    "message": r["message"], "createdAt": r["created_at"],
                }
                for r in conn.execute(
                    "SELECT r.id, r.to_id, r.message, r.created_at, u.username AS name, p.rating "
                    "FROM pvp_friend_requests r JOIN users u ON u.id=r.to_id "
                    "LEFT JOIN pvp_profiles p ON p.user_id=r.to_id "
                    "WHERE r.from_id=? AND r.status='pending' AND r.expires_at>? ORDER BY r.created_at DESC",
                    (user["id"], now),
                ).fetchall()
            ]
            conn.commit()
        finally:
            conn.close()
        return self._json(200, {
            "friends": friends,
            "incoming": incoming,
            "outgoing": outgoing,
            "limits": {"friends": PVP_FRIEND_LIMIT, "requests": PVP_REQUEST_LIMIT},
        })

    def _api_pvp_friend_request(self):
        self._check_origin()
        user = self._pvp_require_user()
        data = self._read_json()
        target_id = data.get("userId")
        username = str(data.get("username") or "").strip()
        message = str(data.get("message") or "").strip()[:30]
        now = int(time.time())
        conn = db_connect()
        try:
            if target_id is None and username:
                row = conn.execute("SELECT id FROM users WHERE username = ?", (username,)).fetchone()
                target_id = row["id"] if row else None
            try:
                target_id = int(target_id)
            except (TypeError, ValueError):
                raise ApiError(404, "找不到该玩家")
            if target_id == user["id"]:
                raise ApiError(400, "不能添加自己为好友")
            target = conn.execute("SELECT id, username FROM users WHERE id = ?", (target_id,)).fetchone()
            if not target:
                raise ApiError(404, "找不到该玩家")
            relation = pvp_relation(conn, user["id"], target_id)
            if relation == "friend":
                raise ApiError(400, "你们已经是好友")
            if relation == "blocked":
                raise ApiError(400, "无法添加该玩家")
            row = conn.execute(
                "SELECT * FROM pvp_friend_requests WHERE status='pending' AND expires_at>? "
                "AND ((from_id=? AND to_id=?) OR (from_id=? AND to_id=?)) ORDER BY id DESC LIMIT 1",
                (now, user["id"], target_id, target_id, user["id"]),
            ).fetchone()
            if row:
                if row["from_id"] == user["id"]:
                    return self._json(200, {"ok": True, "status": "pending", "requestId": row["id"]})
                # 对方已经申请过：直接互相成为好友
                pvp_accept_request(conn, row, now)
                conn.commit()
                return self._json(200, {"ok": True, "status": "accepted", "requestId": row["id"]})
            if pvp_friend_count(conn, user["id"]) >= PVP_FRIEND_LIMIT:
                raise ApiError(400, "你的好友已满")
            if pvp_friend_count(conn, target_id) >= PVP_FRIEND_LIMIT:
                raise ApiError(400, "对方好友已满")
            pending = conn.execute(
                "SELECT COUNT(*) AS c FROM pvp_friend_requests WHERE to_id=? AND status='pending' AND expires_at>?",
                (target_id, now),
            ).fetchone()["c"]
            if pending >= PVP_REQUEST_LIMIT:
                raise ApiError(400, "对方待处理申请过多，请稍后再试")
            cur = conn.execute(
                "INSERT INTO pvp_friend_requests(from_id, to_id, message, status, created_at, expires_at) "
                "VALUES (?,?,?,?,?,?)",
                (user["id"], target_id, message, "pending", now, now + PVP_REQUEST_TTL),
            )
            conn.commit()
            return self._json(200, {"ok": True, "status": "pending", "requestId": cur.lastrowid})
        finally:
            conn.close()

    def _api_pvp_friend_accept(self):
        self._check_origin()
        user = self._pvp_require_user()
        data = self._read_json()
        now = int(time.time())
        conn = db_connect()
        try:
            try:
                req_id = int(data.get("id"))
            except (TypeError, ValueError):
                raise ApiError(400, "申请编号无效")
            row = conn.execute(
                "SELECT * FROM pvp_friend_requests WHERE id=? AND to_id=? AND status='pending'",
                (req_id, user["id"]),
            ).fetchone()
            if not row:
                raise ApiError(404, "申请不存在或已处理")
            if row["expires_at"] <= now:
                conn.execute("UPDATE pvp_friend_requests SET status='expired' WHERE id=?", (req_id,))
                conn.commit()
                raise ApiError(400, "申请已过期")
            pvp_accept_request(conn, row, now)
            conn.commit()
        finally:
            conn.close()
        return self._json(200, {"ok": True})

    def _api_pvp_friend_decline(self):
        self._check_origin()
        user = self._pvp_require_user()
        data = self._read_json()
        conn = db_connect()
        try:
            try:
                req_id = int(data.get("id"))
            except (TypeError, ValueError):
                raise ApiError(400, "申请编号无效")
            conn.execute(
                "UPDATE pvp_friend_requests SET status='declined' WHERE id=? AND to_id=? AND status='pending'",
                (req_id, user["id"]),
            )
            conn.commit()
        finally:
            conn.close()
        return self._json(200, {"ok": True})

    def _api_pvp_friend_delete(self):
        self._check_origin()
        user = self._pvp_require_user()
        data = self._read_json()
        try:
            other = int(data.get("userId"))
        except (TypeError, ValueError):
            raise ApiError(400, "玩家编号无效")
        a, b = pvp_pair(user["id"], other)
        conn = db_connect()
        try:
            conn.execute("DELETE FROM pvp_friends WHERE user_a=? AND user_b=?", (a, b))
            conn.commit()
        finally:
            conn.close()
        return self._json(200, {"ok": True})

    def _api_pvp_friend_block(self):
        self._check_origin()
        user = self._pvp_require_user()
        data = self._read_json()
        try:
            other = int(data.get("userId"))
        except (TypeError, ValueError):
            raise ApiError(400, "玩家编号无效")
        if other == user["id"]:
            raise ApiError(400, "不能拉黑自己")
        now = int(time.time())
        a, b = pvp_pair(user["id"], other)
        conn = db_connect()
        try:
            conn.execute(
                "INSERT OR IGNORE INTO pvp_blocks(user_id, blocked_id, created_at) VALUES (?,?,?)",
                (user["id"], other, now),
            )
            conn.execute("DELETE FROM pvp_friends WHERE user_a=? AND user_b=?", (a, b))
            conn.execute(
                "UPDATE pvp_friend_requests SET status='declined' WHERE status='pending' "
                "AND ((from_id=? AND to_id=?) OR (from_id=? AND to_id=?))",
                (user["id"], other, other, user["id"]),
            )
            conn.commit()
        finally:
            conn.close()
        return self._json(200, {"ok": True})

    def _api_pvp_search(self):
        user = self._pvp_require_user()
        q = (parse_qs(urlparse(self.path).query).get("q") or [""])[0].strip()
        # 兼容 "#123" 这种带井号的 ID 写法
        q = q.lstrip("#").strip()
        if not q:
            return self._json(200, {"entries": []})
        conn = db_connect()
        try:
            rows = []
            if q.isdigit():
                rows = conn.execute(
                    "SELECT id, username FROM users WHERE id=? LIMIT 5", (int(q),)
                ).fetchall()
            # 昵称模糊匹配：完整昵称里的任意一段都能搜到，数字昵称也不会被 ID 查询吞掉
            like = "%" + q + "%"
            for row in conn.execute(
                "SELECT id, username FROM users WHERE username LIKE ? LIMIT 10",
                (like,),
            ).fetchall():
                if all(row["id"] != r["id"] for r in rows):
                    rows.append(row)
            rows = rows[:10]
            entries = []
            for row in rows:
                if row["id"] == user["id"]:
                    continue
                relation = pvp_relation(conn, user["id"], row["id"])
                if relation == "blocked":
                    continue
                info = pvp_user_info(conn, row["id"])
                if not info:
                    continue
                info["relation"] = relation
                entries.append(info)
        finally:
            conn.close()
        return self._json(200, {"entries": entries})

    def _api_pvp_records(self):
        user = self._pvp_require_user()
        conn = db_connect()
        try:
            prof = pvp_profile_dict(pvp_ensure_profile(conn, user["id"]))
            rows = conn.execute(
                "SELECT m.*, ua.username AS name_a, ub.username AS name_b, "
                "pa.rating AS rating_a, pb.rating AS rating_b "
                "FROM pvp_matches m "
                "LEFT JOIN users ua ON ua.id=m.player_a "
                "LEFT JOIN users ub ON ub.id=m.player_b "
                "LEFT JOIN pvp_profiles pa ON pa.user_id=m.player_a "
                "LEFT JOIN pvp_profiles pb ON pb.user_id=m.player_b "
                "WHERE m.player_a=? OR m.player_b=? ORDER BY m.created_at DESC LIMIT 20",
                (user["id"], user["id"]),
            ).fetchall()
            conn.commit()
        finally:
            conn.close()
        records = []
        for r in rows:
            me_is_a = r["player_a"] == user["id"]
            my_before = r["rating_a_before"] if me_is_a else r["rating_b_before"]
            my_after = r["rating_a_after"] if me_is_a else r["rating_b_after"]
            opp_name = r["name_b"] if me_is_a else r["name_a"]
            opp_rating = (r["rating_b"] if me_is_a else r["rating_a"]) or PVP_INITIAL_RATING
            my_team = 0 if me_is_a else 1
            if r["winner"] < 0:
                result = "draw"
            elif r["winner"] == my_team:
                result = "win"
            else:
                result = "loss"
            stats = {}
            try:
                stats = json.loads(r["stats_a"] if me_is_a else r["stats_b"]) or {}
            except ValueError:
                stats = {}
            records.append({
                "id": r["id"],
                "mode": r["mode"],
                "map": r["map"],
                "result": result,
                "rated": bool(r["rated"]),
                "delta": (my_after - my_before) if r["rated"] else 0,
                "rating": my_after or my_before,
                "opponent": {"name": opp_name or "对手", "rating": opp_rating},
                "reason": r["reason"],
                "duration": r["duration"],
                "stats": stats,
                "createdAt": r["created_at"],
            })
        return self._json(200, {"profile": prof, "records": records})

    def _api_pvp_leaderboard(self):
        user = self._pvp_require_user()
        conn = db_connect()
        try:
            rows = conn.execute(
                "SELECT p.*, u.username FROM pvp_profiles p JOIN users u ON u.id=p.user_id "
                "ORDER BY p.rating DESC, p.matches DESC, p.wins DESC LIMIT 50"
            ).fetchall()
        finally:
            conn.close()
        entries = []
        for i, row in enumerate(rows, 1):
            prof = pvp_profile_dict(row)
            entries.append({
                "rank": i,
                "userId": row["user_id"],
                "name": row["username"],
                "rating": prof["rating"],
                "tier": prof["rank"],
                "matches": prof["matches"],
                "wins": prof["wins"],
                "winRate": prof["winRate"],
                "me": row["user_id"] == user["id"],
            })
        return self._json(200, {"entries": entries})

    # ================================================================ PvP 内部
    def _api_pvp_internal_session(self):
        self._require_internal()
        data = self._read_json()
        user = self._user_from_cookie(str(data.get("cookie") or ""))
        if not user:
            raise ApiError(401, "会话无效")
        conn = db_connect()
        try:
            prof = pvp_profile_dict(pvp_ensure_profile(conn, user["id"]))
            conn.commit()
        finally:
            conn.close()
        return self._json(200, {
            "user": {"id": user["id"], "name": user["username"]},
            "profile": prof,
        })

    def _api_pvp_internal_users(self):
        self._require_internal()
        raw = (parse_qs(urlparse(self.path).query).get("ids") or [""])[0]
        ids = []
        for part in raw.split(","):
            try:
                ids.append(int(part))
            except ValueError:
                continue
        ids = ids[:20]
        conn = db_connect()
        try:
            users = [u for u in (pvp_user_info(conn, uid) for uid in ids) if u]
        finally:
            conn.close()
        return self._json(200, {"users": users})

    def _api_pvp_internal_friends(self):
        self._require_internal()
        try:
            uid = int((parse_qs(urlparse(self.path).query).get("user_id") or ["0"])[0])
        except ValueError:
            uid = 0
        conn = db_connect()
        try:
            pairs = conn.execute(
                "SELECT user_a, user_b FROM pvp_friends WHERE user_a=? OR user_b=?",
                (uid, uid),
            ).fetchall()
            friends = []
            for row in pairs:
                other = row["user_b"] if row["user_a"] == uid else row["user_a"]
                info = pvp_user_info(conn, other)
                if info:
                    friends.append(info)
        finally:
            conn.close()
        return self._json(200, {"friends": friends})

    def _api_pvp_internal_result(self):
        """对局结算：服务端唯一写入口，幂等（同一 matchId 只生效一次）。"""
        self._require_internal()
        data = self._read_json()
        match_id = str(data.get("matchId") or "")[:64]
        mode = str(data.get("mode") or "")
        players = data.get("players")
        if not match_id or mode not in ("turn", "realtime") or not isinstance(players, list) or len(players) != 2:
            raise ApiError(400, "结算参数错误")
        try:
            ua, ub = int(players[0].get("userId")), int(players[1].get("userId"))
            team_a = int(players[0].get("team", 0))
            team_b = int(players[1].get("team", 1))
        except (TypeError, ValueError):
            raise ApiError(400, "结算玩家无效")
        if ua == ub or team_a == team_b:
            raise ApiError(400, "结算玩家无效")
        try:
            winner = int(data.get("winner", -1))
        except (TypeError, ValueError):
            winner = -1
        if winner not in (-1, 0, 1):
            winner = -1
        rated = bool(data.get("rated")) and not bool(data.get("void"))
        try:
            duration = max(0, min(3600, int(data.get("duration") or 0)))
        except (TypeError, ValueError):
            duration = 0
        stats_a = players[0].get("stats") if isinstance(players[0].get("stats"), dict) else {}
        stats_b = players[1].get("stats") if isinstance(players[1].get("stats"), dict) else {}
        now = int(time.time())
        conn = db_connect()
        try:
            cur = conn.execute(
                "INSERT OR IGNORE INTO pvp_matches(id, mode, map, player_a, player_b, winner, rated, "
                "reason, duration, stats_a, stats_b, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                (
                    match_id, mode, str(data.get("map") or "")[:32], ua, ub, winner,
                    1 if rated else 0, str(data.get("reason") or "")[:80], duration,
                    json.dumps(stats_a, ensure_ascii=False), json.dumps(stats_b, ensure_ascii=False), now,
                ),
            )
            if cur.rowcount == 0:
                row = conn.execute("SELECT * FROM pvp_matches WHERE id=?", (match_id,)).fetchone()
                prof_a = pvp_profile_dict(conn.execute(
                    "SELECT * FROM pvp_profiles WHERE user_id=?", (row["player_a"],)).fetchone())
                prof_b = pvp_profile_dict(conn.execute(
                    "SELECT * FROM pvp_profiles WHERE user_id=?", (row["player_b"],)).fetchone())
                return self._json(200, {
                    "ok": True, "duplicate": True, "matchId": match_id,
                    "rated": bool(row["rated"]),
                    "delta": {"a": row["rating_a_after"] - row["rating_a_before"],
                              "b": row["rating_b_after"] - row["rating_b_before"]},
                    "rating": {"a": row["rating_a_after"], "b": row["rating_b_after"]},
                    "profile": {"a": prof_a, "b": prof_b},
                })
            prof_a_row = pvp_ensure_profile(conn, ua)
            prof_b_row = pvp_ensure_profile(conn, ub)
            # 24 小时内同一对手第 3 场起不计分，防止互刷
            if rated:
                recent = conn.execute(
                    "SELECT COUNT(*) AS c FROM pvp_matches WHERE rated=1 AND id<>? AND created_at>=? "
                    "AND ((player_a=? AND player_b=?) OR (player_a=? AND player_b=?))",
                    (match_id, now - PVP_REMATCH_WINDOW, ua, ub, ub, ua),
                ).fetchone()["c"]
                if recent >= PVP_ANTI_FARM_LIMIT:
                    rated = False
            ra0, rb0 = int(prof_a_row["rating"]), int(prof_b_row["rating"])
            ra1, rb1 = ra0, rb0
            if rated and winner >= 0:
                score_a = 1.0 if winner == team_a else 0.0
                ea = pvp_expected(ra0, rb0)
                ra1 = max(PVP_RATING_FLOOR, int(round(ra0 + pvp_k_factor(prof_a_row) * (score_a - ea))))
                rb1 = max(PVP_RATING_FLOOR, int(round(rb0 + pvp_k_factor(prof_b_row) * ((1 - score_a) - (1 - ea)))))
            # 只有计分对局才更新战绩；友谊赛/作废局只落对局记录
            if rated:
                for uid, before, after, won, draw in (
                    (ua, ra0, ra1, winner == team_a and winner >= 0, winner < 0),
                    (ub, rb0, rb1, winner == team_b and winner >= 0, winner < 0),
                ):
                    prof = conn.execute("SELECT * FROM pvp_profiles WHERE user_id=?", (uid,)).fetchone()
                    streak = (prof["streak"] or 0)
                    if draw:
                        streak = 0
                    elif won:
                        streak = max(1, streak + 1) if streak >= 0 else 1
                    else:
                        streak = min(-1, streak - 1) if streak <= 0 else -1
                    best = max(prof["best_streak"] or 0, streak)
                    conn.execute(
                        "UPDATE pvp_profiles SET rating=?, peak_rating=?, matches=matches+1, "
                        "wins=wins+?, losses=losses+?, draws=draws+?, streak=?, best_streak=?, "
                        "placement_left=MAX(0, placement_left-1), updated_at=? WHERE user_id=?",
                        (
                            after, max(prof["peak_rating"] or 0, after),
                            1 if won else 0, 1 if (not won and not draw) else 0, 1 if draw else 0,
                            streak, best, now, uid,
                        ),
                    )
            conn.execute(
                "UPDATE pvp_matches SET rated=?, rating_a_before=?, rating_b_before=?, "
                "rating_a_after=?, rating_b_after=? WHERE id=?",
                (1 if rated else 0, ra0, rb0, ra1, rb1, match_id),
            )
            conn.commit()
            prof_a = pvp_profile_dict(conn.execute(
                "SELECT * FROM pvp_profiles WHERE user_id=?", (ua,)).fetchone())
            prof_b = pvp_profile_dict(conn.execute(
                "SELECT * FROM pvp_profiles WHERE user_id=?", (ub,)).fetchone())
        finally:
            conn.close()
        return self._json(200, {
            "ok": True, "matchId": match_id, "rated": rated,
            "delta": {"a": ra1 - ra0, "b": rb1 - rb0},
            "rating": {"a": ra1, "b": rb1},
            "profile": {"a": prof_a, "b": prof_b},
        })

    # ---- 排行榜：登录可见，游客不可见
    def _api_leaderboard(self):
        user = self._current_user()
        if not user:
            raise ApiError(401, "登录后查看排行榜")
        game = (urlparse(self.path).query.split("game=")[-1].split("&")[0] if "game=" in self.path else "").strip()
        if game not in GAME_IDS:
            raise ApiError(400, "未知游戏")
        conn = db_connect()
        try:
            prog_rows = conn.execute(
                "SELECT p.user_id, p.data, u.username FROM progress p "
                "JOIN users u ON u.id = p.user_id WHERE p.game_id = ?",
                (game,),
            ).fetchall()
            play_rows = conn.execute(
                "SELECT user_id, plays FROM user_plays WHERE game_id = ?", (game,)
            ).fetchall()
        finally:
            conn.close()
        plays_map = {r["user_id"]: r["plays"] for r in play_rows}
        entries = []
        for r in prog_rows:
            try:
                data = json.loads(r["data"])
            except ValueError:
                continue
            score, detail = self._leaderboard_score(game, data)
            entries.append({
                "userId": r["user_id"],
                "username": r["username"],
                "score": score,
                "detail": detail,
                "plays": plays_map.get(r["user_id"], 0),
            })
        entries.sort(key=lambda e: (-e["score"], -e["plays"], e["username"]))
        for i, e in enumerate(entries, 1):
            e["rank"] = i
        return self._json(200, {"game": game, "entries": entries[:50]})

    def _leaderboard_score(self, game, data):
        """根据游戏类型计算排行分数与展示文案。返回 (分数, 文案)。
        分数以核心指标为主，次要指标作为同分时的排序依据。
        """
        if not isinstance(data, dict):
            return 0, "无进度"
        # 关卡制：石器大战 / 植物大战僵尸 / 保卫萝卜 —— 按最高关卡排名
        if game in ("stone-wars", "pvz", "carrot"):
            unlocked = int(data.get("unlocked") or 1)
            stars = sum(int(v) for v in (data.get("stars") or {}).values())
            cleared = len(data.get("cleared") or {})
            endless = int(data.get("endlessBest") or 0)
            score = unlocked * 1000 + stars * 10 + cleared * 5 + endless
            parts = [f"第 {unlocked} 关", f"{stars}★"]
            if endless > 0:
                parts.append(f"无尽 {endless}")
            return score, " · ".join(parts)
        # 收集制：精灵宝可梦 —— 按图鉴收集数排名
        if game == "pokemon":
            caught = len(data.get("caught") or {})
            quests = int(data.get("questsDone") or 0)
            wins = int(data.get("wins") or 0)
            score = caught * 1000 + quests * 10 + wins
            return score, f"图鉴 {caught} · 委托 {quests}"
        # 任务制：罪恶都市 —— 按主线任务完成数排名
        if game == "vice-city":
            missions = int(data.get("missionsDone") or 0)
            taxi = int(data.get("taxiDone") or 0)
            weapons = len(data.get("weapons") or [])
            score = missions * 1000 + taxi * 10 + weapons
            return score, f"任务 {missions}/10 · 出租 {taxi}"
        # 竞速制：霓虹海岸 —— 按胜场排名
        if game == "need-for-speed":
            wins = int(data.get("wins") or 0)
            races = int(data.get("racesDone") or 0)
            best = float(data.get("bestLap") or 0)
            score = wins * 1000 + races * 10 + (1000.0 / best if best > 0 else 0)
            detail = f"胜场 {wins} · 场次 {races}"
            if best > 0:
                detail += f" · 最佳 {best:.1f}s"
            return int(score), detail
        return 0, "有进度"

    # ---- 首页展示配置
    def _home_games(self):
        known = [g["id"] for g in HOME_GAMES]
        conn = db_connect()
        try:
            row = conn.execute("SELECT value FROM config WHERE key = 'home_games'").fetchone()
        finally:
            conn.close()
        if row:
            try:
                ids = json.loads(row["value"])
            except ValueError:
                ids = None
            if isinstance(ids, list) and ids:
                filtered = [g for g in ids if g in known]
                if filtered:
                    return filtered
        return list(known)

    def _api_config(self):
        return self._json(200, {"games": self._home_games()})

    # ---- 后台：统计总览
    def _api_admin_stats(self):
        self._require_admin()
        conn = db_connect()
        try:
            total = conn.execute("SELECT COUNT(*) FROM users").fetchone()[0]
            admin_count = conn.execute(
                "SELECT COUNT(*) FROM users WHERE is_admin = 1 OR phone = ?", (FIXED_ADMIN_PHONE,)
            ).fetchone()[0]
            week = int(time.time()) - 7 * 24 * 3600
            reg_week = conn.execute("SELECT COUNT(*) FROM users WHERE created_at >= ?", (week,)).fetchone()[0]
            active_week = conn.execute("SELECT COUNT(*) FROM users WHERE last_active_at >= ?", (week,)).fetchone()[0]
            plays = conn.execute("SELECT COALESCE(SUM(plays),0) FROM user_plays").fetchone()[0]
            game_rows = conn.execute(
                "SELECT game_id, SUM(plays) FROM user_plays GROUP BY game_id ORDER BY 2 DESC"
            ).fetchall()
        finally:
            conn.close()
        return self._json(200, {
            "totalUsers": total,
            "adminCount": admin_count,
            "registrationsWeek": reg_week,
            "activeWeek": active_week,
            "totalPlays": plays,
            "gamePlays": [{"game": r[0], "plays": r[1]} for r in game_rows],
            "fixedAdminPhone": FIXED_ADMIN_PHONE,
        })

    # ---- 后台：账号列表（含 IP / 活跃 / 每款游戏场次与进度）
    def _api_admin_users(self):
        self._require_admin()
        conn = db_connect()
        try:
            rows = conn.execute(
                "SELECT id, username, phone, is_admin, created_at, register_ip, last_login_ip, last_active_at "
                "FROM users ORDER BY created_at DESC"
            ).fetchall()
            play_rows = conn.execute("SELECT user_id, game_id, plays, last_play FROM user_plays").fetchall()
            prog_rows = conn.execute("SELECT user_id, game_id, data, updated_at FROM progress").fetchall()
            online_rows = conn.execute("SELECT user_id, total_seconds FROM user_online_time").fetchall()
        finally:
            conn.close()
        online_map = {r["user_id"]: r["total_seconds"] or 0 for r in online_rows}
        plays_map = {}
        for r in play_rows:
            plays_map.setdefault(r["user_id"], {})[r["game_id"]] = {"plays": r["plays"], "lastPlay": r["last_play"]}
        prog_map = {}
        for r in prog_rows:
            try:
                data = json.loads(r["data"])
            except ValueError:
                continue
            prog_map.setdefault(r["user_id"], {})[r["game_id"]] = {
                "updatedAt": r["updated_at"], "progress": summarize_progress(r["game_id"], data)
            }
        out = []
        for u in rows:
            games = []
            gm = plays_map.get(u["id"], {})
            pm = prog_map.get(u["id"], {})
            for gid in sorted(set(gm) | set(pm)):
                entry = {"game": gid, "plays": (gm.get(gid) or {}).get("plays", 0)}
                last = (gm.get(gid) or {}).get("lastPlay", 0)
                if last:
                    entry["lastPlay"] = last
                if gid in pm:
                    entry["updatedAt"] = pm[gid]["updatedAt"]
                    entry["progress"] = pm[gid]["progress"]
                games.append(entry)
            out.append({
                "id": u["id"],
                "username": u["username"],
                "phone": u["phone"],
                "is_admin": bool(u["is_admin"]) or u["phone"] == FIXED_ADMIN_PHONE,
                "createdAt": u["created_at"],
                "registerIp": u["register_ip"] or "",
                "lastLoginIp": u["last_login_ip"] or "",
                "lastActiveAt": u["last_active_at"] or 0,
                "onlineSeconds": online_map.get(u["id"], 0),
                "games": games,
            })
        return self._json(200, {"users": out})

    # ---- 后台：管理员重置密码
    def _api_admin_reset_password(self):
        self._check_origin()
        admin = self._require_admin()
        data = self._read_json()
        user_id = int(data.get("userId") or 0)
        new_password = self._decrypt_password(data)
        if len(new_password) < 6 or len(new_password) > 72:
            raise ApiError(400, "密码长度需为 6-72 位")
        conn = db_connect()
        try:
            row = conn.execute("SELECT id, username FROM users WHERE id = ?", (user_id,)).fetchone()
            if not row:
                raise ApiError(404, "账号不存在")
            new_salt = secrets.token_hex(16)
            new_hash = hash_password(new_password, new_salt)
            conn.execute(
                "UPDATE users SET pass_hash = ?, salt = ? WHERE id = ?",
                (new_hash, new_salt, user_id),
            )
            # 重置后强制下线：删除该用户所有会话
            conn.execute("DELETE FROM sessions WHERE user_id = ?", (user_id,))
            conn.commit()
        finally:
            conn.close()
        return self._json(200, {"ok": True, "userId": user_id})

    # ---- 后台：IP 归属地（按需查询，避免列表页被外网接口拖慢）
    def _api_admin_ip_region(self):
        self._require_admin()
        ip = ""
        for part in urlparse(self.path).query.split("&"):
            k, _, v = part.partition("=")
            if unquote(k) == "ip":
                ip = unquote(v)
                break
        ip = ip.strip()[:64]
        return self._json(200, {"ip": ip, "region": ip_region(ip)})

    # ---- 后台：设置 / 取消管理员
    def _api_admin_toggle(self):
        self._check_origin()
        admin = self._require_admin()
        data = self._read_json()
        user_id = int(data.get("userId") or 0)
        make = bool(data.get("admin"))
        conn = db_connect()
        try:
            row = conn.execute("SELECT id, username, phone FROM users WHERE id = ?", (user_id,)).fetchone()
            if not row:
                raise ApiError(404, "账号不存在")
            if not make:
                if row["phone"] == FIXED_ADMIN_PHONE:
                    raise ApiError(403, "固定管理员 %s 不能取消管理权限" % FIXED_ADMIN_PHONE)
                if row["id"] == admin["id"]:
                    raise ApiError(403, "不能取消自己的管理权限")
            conn.execute("UPDATE users SET is_admin = ? WHERE id = ?", (1 if make else 0, user_id))
            conn.commit()
        finally:
            conn.close()
        return self._json(200, {"ok": True, "userId": user_id, "admin": make})

    # ---- 后台：首页游戏配置
    def _api_admin_config(self):
        self._require_admin()
        visible = self._home_games()
        return self._json(200, {
            "games": [
                {"id": g["id"], "title": g["title"], "visible": g["id"] in visible}
                for g in HOME_GAMES
            ],
            "order": visible,
            "fixedAdminPhone": FIXED_ADMIN_PHONE,
        })

    def _api_admin_save_config(self):
        self._check_origin()
        self._require_admin()
        data = self._read_json()
        ids = data.get("games")
        if not isinstance(ids, list):
            raise ApiError(400, "games 必须是数组")
        known = {g["id"] for g in HOME_GAMES}
        cleaned = [g for g in ids if g in known]
        if not cleaned:
            raise ApiError(400, "至少保留一款游戏")
        now = int(time.time())
        conn = db_connect()
        try:
            conn.execute(
                "INSERT INTO config(key, value, updated_at) VALUES ('home_games',?,?) "
                "ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
                (json.dumps(cleaned, ensure_ascii=False), now),
            )
            conn.commit()
        finally:
            conn.close()
        return self._json(200, {"ok": True, "games": cleaned})

    def log_message(self, fmt, *args):
        # 只记录错误与 API 写操作，避免静态日志刷屏
        if args and str(args[0]).startswith(("4", "5")):
            sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))


class ThreadingServer(socketserver.ThreadingMixIn, HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main():
    init_db()
    mimetypes.add_type("application/javascript", ".js")
    mimetypes.add_type("image/svg+xml", ".svg")
    mimetypes.add_type("application/manifest+json", ".webmanifest")
    httpd = ThreadingServer((HOST, PORT), Handler)
    sys.stderr.write("%s 已启动: http://%s:%d%s/  静态目录=%s\n" % (APP_NAME, HOST, PORT, PREFIX, ROOT_DIR))
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
