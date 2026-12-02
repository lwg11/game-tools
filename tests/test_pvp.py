# -*- coding: utf-8 -*-
"""PvP 账号/好友/结算接口单元测试（零第三方依赖）。

覆盖：
- 未登录拦截、档案初始化
- 好友申请 / 同意 / 删除 / 搜索 / 拉黑
- 内部接口密钥校验
- ELO 结算、幂等、友谊赛不计分、同对手 24h 防刷
- 战绩与排行榜
"""
import http.client
import json
import os
import shutil
import sys
import tempfile
import threading
import unittest
import uuid

_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
_TMP = tempfile.mkdtemp(prefix="gt-pvp-test-")

os.environ.setdefault("GT_DB", os.path.join(_TMP, "test.db"))
os.environ.setdefault("GT_ROOT", os.path.join(_ROOT, "site"))
os.environ.setdefault("GT_HOST", "127.0.0.1")
os.environ.setdefault("GT_PORT", "1")
os.environ.setdefault("GT_INTERNAL_KEY", "pvp-test-key")
sys.path.insert(0, os.path.join(_ROOT, "server"))

import app  # noqa: E402

_SERVER = None
_KEY = "pvp-test-key"


def _get_server():
    global _SERVER
    if _SERVER is None:
        _SERVER = app.ThreadingServer(("127.0.0.1", 0), app.Handler)
        threading.Thread(target=_SERVER.serve_forever, daemon=True).start()
    return _SERVER


def tearDownModule():
    if _SERVER is not None:
        _SERVER.shutdown()
        _SERVER.server_close()
    shutil.rmtree(_TMP, ignore_errors=True)


class PvpTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        app.init_db()
        cls.server = _get_server()
        cls.port = cls.server.server_address[1]

    def setUp(self):
        app._login_hits.clear()
        self.tag = uuid.uuid4().hex[:8]

    # ---------------- HTTP 工具
    def request(self, method, path, body=None, cookie=None, headers=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=15)
        payload = None
        hdrs = {}
        if body is not None:
            payload = body if isinstance(body, (str, bytes)) else json.dumps(body)
            hdrs["Content-Type"] = "application/json"
        if cookie:
            hdrs["Cookie"] = cookie
        if headers:
            hdrs.update(headers)
        conn.request(method, path, payload, hdrs)
        resp = conn.getresponse()
        data = resp.read()
        set_cookie = resp.getheader("Set-Cookie")
        status = resp.status
        conn.close()
        try:
            obj = json.loads(data.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            obj = None
        return status, obj, set_cookie

    def new_user(self, prefix="P"):
        name = "%s%s" % (prefix, self.tag)
        phone = "139%08d" % (int(uuid.uuid4().hex[:8], 16) % 10 ** 8)
        status, obj, set_cookie = self.request(
            "POST", "/games/api/register",
            {"username": name, "password": "pass123456", "phone": phone},
        )
        self.assertEqual(status, 200, obj)
        cookie = set_cookie.split(";")[0]
        return {"name": name, "cookie": cookie, "id": obj["user"]["id"]}

    # ---------------- 档案
    def test_profile_requires_login(self):
        status, obj, _ = self.request("GET", "/games/api/pvp/profile")
        self.assertEqual(status, 401)
        self.assertIn("登录", obj["error"])

    def test_profile_initialized(self):
        u = self.new_user()
        status, obj, _ = self.request("GET", "/games/api/pvp/profile", cookie=u["cookie"])
        self.assertEqual(status, 200, obj)
        self.assertEqual(obj["profile"]["rating"], 1000)
        self.assertEqual(obj["profile"]["rank"], "白银")
        self.assertEqual(obj["profile"]["placementLeft"], 5)

    # ---------------- 好友
    def test_friend_full_flow(self):
        a = self.new_user("A")
        b = self.new_user("B")
        # 搜索
        status, obj, _ = self.request(
            "GET", "/games/api/pvp/search?q=" + b["name"], cookie=a["cookie"])
        self.assertEqual(status, 200, obj)
        self.assertEqual(obj["entries"][0]["id"], b["id"])
        self.assertEqual(obj["entries"][0]["relation"], "none")
        # A 申请 B
        status, obj, _ = self.request(
            "POST", "/games/api/pvp/friends/request", {"userId": b["id"]}, a["cookie"])
        self.assertEqual(status, 200, obj)
        self.assertEqual(obj["status"], "pending")
        # B 看到申请
        status, obj, _ = self.request("GET", "/games/api/pvp/friends", cookie=b["cookie"])
        self.assertEqual(status, 200, obj)
        self.assertEqual(len(obj["incoming"]), 1)
        req_id = obj["incoming"][0]["id"]
        # B 同意
        status, obj, _ = self.request(
            "POST", "/games/api/pvp/friends/accept", {"id": req_id}, b["cookie"])
        self.assertEqual(status, 200, obj)
        # 双方好友列表
        for me, other in ((a, b), (b, a)):
            status, obj, _ = self.request("GET", "/games/api/pvp/friends", cookie=me["cookie"])
            self.assertEqual(status, 200, obj)
            self.assertEqual([f["id"] for f in obj["friends"]], [other["id"]])
        # 重复申请
        status, obj, _ = self.request(
            "POST", "/games/api/pvp/friends/request", {"userId": b["id"]}, a["cookie"])
        self.assertEqual(status, 400)
        # 删除好友
        status, obj, _ = self.request(
            "POST", "/games/api/pvp/friends/delete", {"userId": b["id"]}, a["cookie"])
        self.assertEqual(status, 200, obj)
        status, obj, _ = self.request("GET", "/games/api/pvp/friends", cookie=a["cookie"])
        self.assertEqual(obj["friends"], [])

    def test_search_fuzzy_name_and_id(self):
        a = self.new_user("S")
        b = self.new_user("Zz")
        # 昵称中间片段也能命中（不再只支持前缀）
        mid = b["name"][2:6]
        status, obj, _ = self.request(
            "GET", "/games/api/pvp/search?q=" + mid, cookie=a["cookie"])
        self.assertEqual(status, 200, obj)
        self.assertIn(b["id"], [e["id"] for e in obj["entries"]])
        # "#ID" 写法也能命中
        status, obj, _ = self.request(
            "GET", "/games/api/pvp/search?q=%23" + str(b["id"]), cookie=a["cookie"])
        self.assertEqual(status, 200, obj)
        self.assertIn(b["id"], [e["id"] for e in obj["entries"]])
        # 纯数字昵称不会被 ID 查询吞掉
        numeric = "9527" + str(int(uuid.uuid4().hex[:4], 16))
        phone = "137%08d" % (int(uuid.uuid4().hex[:8], 16) % 10 ** 8)
        status, obj, set_cookie = self.request(
            "POST", "/games/api/register",
            {"username": numeric, "password": "pass123456", "phone": phone},
        )
        self.assertEqual(status, 200, obj)
        numeric_id = obj["user"]["id"]
        status, obj, _ = self.request(
            "GET", "/games/api/pvp/search?q=" + numeric, cookie=a["cookie"])
        self.assertEqual(status, 200, obj)
        self.assertIn(numeric_id, [e["id"] for e in obj["entries"]])

    def test_mutual_request_auto_accepts(self):
        a = self.new_user("A")
        b = self.new_user("B")
        self.request("POST", "/games/api/pvp/friends/request", {"userId": b["id"]}, a["cookie"])
        status, obj, _ = self.request(
            "POST", "/games/api/pvp/friends/request", {"userId": a["id"]}, b["cookie"])
        self.assertEqual(status, 200, obj)
        self.assertEqual(obj["status"], "accepted")

    def test_blocked_user_cannot_request(self):
        a = self.new_user("A")
        b = self.new_user("B")
        status, obj, _ = self.request(
            "POST", "/games/api/pvp/friends/block", {"userId": b["id"]}, a["cookie"])
        self.assertEqual(status, 200, obj)
        status, obj, _ = self.request(
            "POST", "/games/api/pvp/friends/request", {"userId": b["id"]}, a["cookie"])
        self.assertEqual(status, 400)

    # ---------------- 内部鉴权
    def test_internal_requires_key(self):
        u = self.new_user()
        status, obj, _ = self.request(
            "POST", "/games/api/pvp/internal/session", {"cookie": u["cookie"]},
            headers={"X-Internal-Key": "wrong"})
        self.assertEqual(status, 403)
        status, obj, _ = self.request(
            "POST", "/games/api/pvp/internal/session", {"cookie": u["cookie"]},
            headers={"X-Internal-Key": _KEY})
        self.assertEqual(status, 200, obj)
        self.assertEqual(obj["user"]["id"], u["id"])

    # ---------------- 结算
    def _result(self, a, b, match_id, winner=0, rated=True, void=False):
        payload = {
            "matchId": match_id,
            "mode": "turn",
            "map": "hills",
            "rated": rated,
            "void": void,
            "winner": winner,
            "duration": 90,
            "players": [
                {"userId": a["id"], "team": 0, "stats": {"damage": 120, "kills": 2}},
                {"userId": b["id"], "team": 1, "stats": {"damage": 60, "kills": 0}},
            ],
        }
        return self.request(
            "POST", "/games/api/pvp/internal/result", payload,
            headers={"X-Internal-Key": _KEY})

    def test_elo_and_idempotent(self):
        a = self.new_user("A")
        b = self.new_user("B")
        match_id = "m" + self.tag
        status, obj, _ = self._result(a, b, match_id)
        self.assertEqual(status, 200, obj)
        self.assertTrue(obj["rated"])
        self.assertEqual(obj["delta"], {"a": 20, "b": -20})
        self.assertEqual(obj["rating"], {"a": 1020, "b": 980})
        # 重复上报：不重复扣分
        status, obj, _ = self._result(a, b, match_id)
        self.assertEqual(status, 200, obj)
        self.assertTrue(obj.get("duplicate"))
        self.assertEqual(obj["rating"], {"a": 1020, "b": 980})
        # 档案
        status, obj, _ = self.request("GET", "/games/api/pvp/profile", cookie=a["cookie"])
        self.assertEqual(obj["profile"]["rating"], 1020)
        self.assertEqual(obj["profile"]["wins"], 1)
        self.assertEqual(obj["profile"]["placementLeft"], 4)

    def test_friendly_unrated(self):
        a = self.new_user("A")
        b = self.new_user("B")
        status, obj, _ = self._result(a, b, "f" + self.tag, rated=False)
        self.assertEqual(status, 200, obj)
        self.assertFalse(obj["rated"])
        self.assertEqual(obj["delta"], {"a": 0, "b": 0})
        status, obj, _ = self.request("GET", "/games/api/pvp/profile", cookie=a["cookie"])
        self.assertEqual(obj["profile"]["rating"], 1000)
        self.assertEqual(obj["profile"]["matches"], 0)
        # 友谊赛仍进战绩
        status, obj, _ = self.request("GET", "/games/api/pvp/records", cookie=a["cookie"])
        self.assertEqual(status, 200, obj)
        self.assertEqual(len(obj["records"]), 1)
        self.assertFalse(obj["records"][0]["rated"])
        self.assertEqual(obj["records"][0]["result"], "win")

    def test_anti_farm(self):
        a = self.new_user("A")
        b = self.new_user("B")
        for i in range(3):
            status, obj, _ = self._result(a, b, "a%s_%d" % (self.tag, i))
            self.assertEqual(status, 200, obj)
            self.assertTrue(obj["rated"])
        status, obj, _ = self._result(a, b, "a%s_3" % self.tag)
        self.assertEqual(status, 200, obj)
        self.assertFalse(obj["rated"])

    def test_leaderboard_and_records(self):
        a = self.new_user("A")
        b = self.new_user("B")
        self._result(a, b, "l" + self.tag)
        status, obj, _ = self.request("GET", "/games/api/pvp/leaderboard", cookie=a["cookie"])
        self.assertEqual(status, 200, obj)
        me = [e for e in obj["entries"] if e["userId"] == a["id"]]
        self.assertTrue(me)
        self.assertTrue(me[0]["me"])
        status, obj, _ = self.request("GET", "/games/api/pvp/records", cookie=b["cookie"])
        self.assertEqual(status, 200, obj)
        self.assertEqual(obj["records"][0]["result"], "loss")
        self.assertEqual(obj["records"][0]["delta"], -20)


if __name__ == "__main__":
    unittest.main()
