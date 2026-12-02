# 石器大战 · 真人对战（PvP）产品设计与技术方案

> 版本：v1.0（规划稿）  
> 日期：2026-12-02  
> 范围：为 `site/stone-wars` 新增「好友系统 + 随机匹配 + 1v1 真人对战」，支持「回合制」与「实时开火」两种模式。  
> 结论先行：**新增 Node.js + Colyseus 独立 PvP 服务，Python 主服务继续做账号/存档/社交数据的唯一写入口；抽出一套浏览器与 Node 共用的无头战斗核心，由服务端权威结算。**

---

## 0. 摘要

### 0.1 产品结论

| 项目 | 结论 |
|---|---|
| 对战人数 | 1v1，每人控制 3 名族人（沿用单机 3v3 阵容） |
| 对战模式 | 回合制（主推，先上线）＋ 实时开火（二期完成，同一赛季内提供） |
| 社交 | 好友搜索/申请/同意/删除/拉黑；在线状态；好友邀请约战；6 位房间码 |
| 匹配 | 按积分匹配，等待越久扩大分差；匹配成功自动进房 |
| 排位 | ELO 积分、段位、赛季软重置、战绩与排行榜 |
| 账号 | PvP 必须登录；游客只能继续玩单机 |
| 公平性 | 双方统一竞技武器池；PvP 禁用金手指、疯狂模式、关卡进度加成 |

### 0.2 技术结论

| 项目 | 结论 |
|---|---|
| PvP 服务 | Node.js 20/22 LTS + Colyseus（MIT），独立 systemd 服务，监听 127.0.0.1:8931 |
| 主服务 | 现有 Python 标准库 HTTP + SQLite，继续负责账号、会话、好友、战绩、积分持久化 |
| 战斗判定 | 服务端跑无头战斗核心，权威计算伤害/地形/胜负；客户端只负责操作与表现 |
| 回合制同步 | 服务端回合状态机 + 行动提交 + 弹道结果广播；地形按「挖洞事件 + 全量快照」同步 |
| 实时同步 | 服务端 30Hz 模拟、20Hz 快照；客户端本机预测 + 远端插值 + 位置校正 |
| 部署 | nginx 增加 `/games/pvp-ws` WebSocket 反代与 `/games/pvp-api/`；不改动 80/8090 既有站点 |
| 降级 | Node 服务异常时 PvP 入口提示维护，单机、账号、存档完全不受影响 |

### 0.3 为什么不是「直接在现有 Python 服务里加个接口」

单机版的核心资产是 `terrain.js`（可破坏地形）、`projectile.js`（弹道）、`unit.js`（单位状态）和 `game.js` 里的爆炸/技能结算。这些逻辑全部是 JavaScript：

- 如果 PvP 服务改用 Python 重写弹道与地形，等于把最核心的玩法复制一遍，后续每次改武器都要改两套，必然漂移。
- 如果服务端不做权威判定、只做消息转发，实时开火模式无法防止改伤害、改位置、改冷却，匹配排位没有公平性可言。
- Node.js 可以直接复用现有 ES Module；Colyseus 又已经把房间、匹配、状态同步、断线重连做掉，避免自研一套长连接基础设施。

因此选择 Node.js 作为 PvP 运行时的唯一新增组件，而不是把实时能力硬塞进 Python。

---

## 1. 现状与调研

### 1.1 当前工程可复用资产

| 资产 | 位置 | 对 PvP 的价值 |
|---|---|---|
| 账号/会话 | `server/app.py`：`users`、`sessions`、`gt_session` Cookie、30 天会话 | 直接复用登录态，PvP 不另做账号 |
| 进度存档 | `site/assets/js/progress.js` + `progress` 表 | 单机进度不受影响；PvP 战绩单独建表 |
| 可破坏地形 | `site/stone-wars/js/terrain.js`：`mulberry32` 种子生成、`carve()`、`snapshot()/restore()` | 同种子可生成同地图；快照只有 80×45 网格，体积极小 |
| 弹道 | `site/stone-wars/js/projectile.js` | 物理计算基本确定，视觉随机不影响结算 |
| 单位 | `site/stone-wars/js/unit.js` | 血量/护盾/减速/中毒/击退等状态齐全 |
| 渲染/音效 | `game.js`、`sfx.js`、`icons.js` | PvP 战斗继续复用同一套画面与操作 |
| 部署 | `deploy/deploy.py`、`deploy/nginx-game-tools.conf`、systemd | 可增量加入第二个服务，不影响既有站点 |
| 冒烟测试 | `tools/smoke.mjs` | 已有 Node 侧 DOM/Canvas stub 经验，可直接用于无头战斗测试 |

关键数据事实：

- 地形网格 `WORLD = { w: 1280, h: 720, tile: 16, cols: 80, rows: 45 }`，`grid` + `hp` 各 3600 字节；一次全量地形快照约 7.2KB，WebSocket 传输成本可以忽略。
- 地形生成使用 `mulberry32(level.seed)`，`carve()` 使用 `hash2(c, r, seed)` 做边缘扰动，**同种子 + 同操作 = 同结果**。
- 弹道更新只依赖风、重力、地形与单位碰撞；`Math.random` 主要出现在粒子、音效噪声和 AI 决策里，不影响伤害结算。
- 单机回合状态：`phase = aim / flying / enemyWait / enemyMove / over`，`turnTeam = 0/1`，每回合移动预算 `maxMove = 150`，开火后进入 `flying`，弹道清空后 `_finishShot()` 切回合。
- 单机大量能力是「客户端 AI + 客户端结算」：`_enemyDecide()`、`_enemyFire()`、`_damageUnitsInRadius()`、`explode()` 全部跑在浏览器里，PvP 不能直接沿用。

### 1.2 开源方案调研与对比

| 方案 | 语言/部署 | 房间与状态同步 | 匹配 | 社交 | 结论 |
|---|---|---|---|---|---|
| **Colyseus** | Node.js，MIT，可自托管 | 内置 Room、Schema 增量同步、断线重连、房间筛选 | 内置 join/joinOrCreate，可扩展队列 | 不管好友，需自建 | **选用**。最贴合「JS 玩法 + 权威房间 + 快速上线」 |
| Nakama | Go + PostgreSQL/CockroachDB，Apache-2.0 | 实时多人、权威逻辑（Go/Lua/TS Runtime） | 内置 ELO 匹配 | 内置好友/群组/聊天/排行榜 | 功能全但偏重，单机小项目引入 Postgres 与 Go 运行时成本过高 |
| Socket.IO / ws 自研 | Node.js | 需要自己写房间、状态同步、重连、序列化 | 自己写 | 自己写 | 可控但重复造轮子，至少多出数周基础设施工作 |
| PlayroomKit / WebRTC | 浏览器 P2P | 依赖 WebRTC，NAT 穿透复杂 | 弱 | 弱 | 移动端不稳定、服务端无法权威判定，不适合排位 |
| Python `websockets` / aiohttp | Python 独立进程 | 需自研房间与同步 | 自研 | 自研 | 能解决推送，但无法复用 JS 弹道做权威判定 |

Colyseus 的能力边界与项目匹配点：

- 房间生命周期、房间 ID、`joinById`、`allowReconnection` 正是好友约战和断线重连需要的。
- Schema 增量同步适合同步单位血量、位置、回合状态；地形这种大块二进制数据用自定义消息更合适。
- 客户端 SDK 是纯 JS，现有 `site/stone-wars` 不需要引入前端框架。
- 自托管、MIT、无强制云服务；版本需要锁定，避免升级破坏 API。

### 1.3 同步模型调研

| 模型 | 原理 | 优点 | 缺点 | 适用性 |
|---|---|---|---|---|
| 确定性锁步（Lockstep） | 只同步输入，各端跑同一套确定性模拟 | 流量极小 | 要求逐位确定；浮点三角函数跨浏览器/CPU 不保证一致；作弊成本低 | 不适合浏览器跨端排位 |
| 服务端权威 + 快照 | 服务端跑模拟，客户端收状态并渲染 | 公平、防作弊、可回放 | 需要服务端跑玩法逻辑 | **选用** |
| 客户端权威 + 转发 | 客户端算完结果发给对方 | 实现最快 | 改伤害/改地形无法防 | 只适合纯好友娱乐，不作为主方案 |
| P2P | 玩家直连 | 延迟低 | NAT、移动网络、作弊、断线处理都难 | 不采用 |

结论：**服务端权威**。回合制可以做得更轻（只在开火时由服务端结算），实时开火则需要持续模拟与快照。

### 1.4 匹配算法调研

| 算法 | 特点 | 适用 |
|---|---|---|
| Elo | 简单、可解释、1v1 成熟 | **首版选用** |
| Glicko-2 | 增加评分不确定度 RD 与波动率，新号收敛更快 | 玩家量上来后升级 |
| TrueSkill | 贝叶斯、适合 N:N 队伍 | 未来做 2v2/3v3 时考虑 |

首版用 Elo 足够：1v1、玩家规模小、需要快速看到分数变化。数据库保留 `rating / peak_rating / matches / placement_left`，后续换 Glicko-2 不需要改表结构。

### 1.5 好友系统调研结论

成熟社交系统的共同规则：

- 好友关系必须**双向同意**：一方申请，另一方接受后建立；不能单向写入。
- 好友申请是独立记录，带**过期时间**，避免长期堆积。
- 拉黑是**单向且无需对方同意**，优先级高于好友关系；拉黑后自动解除好友并互不可见。
- 在线状态分为：在线大厅、匹配中、房间中、战斗中、离线。
- 邀请必须带房间标识与有效期，接受后直接进房；过期邀请自动失效。

本方案按上述规则设计。

### 1.6 同类游戏参考

- **Hedgewars**（开源回合制炮兵游戏）：官方服务器只负责房间列表、聊天和组局，实际对局由玩家之间传输；这验证了「社交/房间服务」与「战斗模拟」可以拆开，但也说明纯 P2P 对浏览器与移动端不友好。
- **Worms Armageddon HTML5 Clone**：单机复刻为主，说明这类玩法的地形/弹道/回合状态可以完整在浏览器实现；PvP 需要补齐的是权威层，而不是重写玩法。
- 商业化产品普遍采用「服务端房间 + 服务端结算 + 客户端表现」的结构，排位模式不接受客户端上报伤害。

---

## 2. 产品设计

### 2.1 设计原则

1. **单机零影响**：PvP 是新增入口，不改关卡、进度、金手指与现有存档结构；PvP 服务挂掉时单机照常玩。
2. **公平优先**：PvP 双方使用同一套竞技武器池与同一张地图种子；等级、关卡星级、疯狂模式加成不带入 PvP。
3. **移动端优先**：所有新界面按竖屏手机设计，PC 只做增强；操作沿用现有拖动瞄准、左右移动、跳跃。
4. **低门槛**：登录后一键匹配；好友约战用 6 位房间码，不依赖外部社交软件。
5. **可断线**：回合制允许 60 秒内重连；实时模式允许 30 秒内重连；异常退出有明确结算规则。

### 2.2 对战模式与规则

#### 模式 A：回合制（首版主推）

| 项目 | 规则 |
|---|---|
| 阵容 | 双方各 3 名族人，血量/武器按竞技预设生成 |
| 地图 | 服务端从 PvP 地图池随机；同一局双方使用同一 `seed` |
| 回合 | 双方轮流行动；每次行动限时 30 秒 |
| 行动内容 | 当前单位可左右移动/跳跃（总位移 ≤ 150px），然后使用 1 次武器或技能 |
| 风 | 每回合开始时由服务端重新生成，客户端显示 |
| 胜负 | 一方 3 人全部倒下即负；达到 20 个行动回合后按剩余总血量百分比判定 |
| 平局 | 血量百分比相同则进入 3 回合加时；仍相同判平局，双方不计胜场、积分不变 |
| 超时 | 30 秒未开火自动结束该回合（视为空过），连续 2 次空过判负 |
| 投降 | 暂停菜单可投降，判负并记录 |

#### 模式 B：实时开火（二期完成）

| 项目 | 规则 |
|---|---|
| 阵容 | 双方各 3 名族人；同一时刻只有 1 名「当前出战」单位可移动/开火 |
| 切换 | 点击「切换」轮换到下一名存活族人，切换冷却 3 秒；当前单位倒下自动切到下一名 |
| 操作 | 左右移动、跳跃、按住拖动瞄准、松手开火；武器按冷却时间限制 |
| 地图 | 同回合制，使用 PvP 地图池 |
| 时长 | 3 分钟；最后 30 秒显示「决胜时刻」提示 |
| 胜负 | 一方全灭即负；时间到按剩余总血量百分比判定；相同则比较总伤害，仍相同判平局 |
| 超时/掉线 | 掉线 30 秒未回判负；服务器异常则整局作废、不计分 |

#### 两种模式的差异

| 维度 | 回合制 | 实时开火 |
|---|---|---|
| 节奏 | 慢，重算角度与地形 | 快，重走位与冷却管理 |
| 网络要求 | 低，几百毫秒可玩 | 较高，建议 <150ms |
| 服务端负载 | 低，仅开火时模拟 | 中，持续 tick |
| 首版 | 是 | 第二阶段 |
| 竞技性 | 高，适合排位 | 中，适合娱乐/好友 |

#### 竞技武器池（首版）

为保证服务端可稳定复现，首版 PvP 只启用「弹道确定、无随机落点、无回合回溯」的武器：

- 石器：石矛、石弹、火雷、回旋镖（确定轨迹）
- 铁骑：弓箭、重锤、标枪
- 火器：火枪、榴弹、火箭
- 机械：电磁炮、机甲炮
- 修仙：御剑诀、火球术（仅直线/抛物线类）

首版**不进入 PvP**：万剑归宗、天雷灭世、诛仙阵、补天术、瞬移等随机落点或回溯类技能。原因：这些技能依赖 `Math.random` 或复杂时序，服务端复现成本高，容易造成两端结果不一致；二期用「服务端随机种子 + 事件下发」的方式再开放。

### 2.3 核心用户流程

#### 入口与登录

1. 关卡选择页顶部新增「对战大厅」按钮。
2. 未登录：点击后弹出既有登录/注册弹窗；登录成功自动进入大厅。
3. 已登录：直接进入大厅，顶部显示昵称、段位、积分。

#### 好友流程

1. 大厅 →「好友」→ 搜索昵称或用户 ID。
2. 发送申请（可附一句留言，限 30 字）。
3. 对方在大厅看到红点；进入「好友申请」同意/拒绝。
4. 同意后进入好友列表，显示在线状态与当前状态（大厅/匹配中/战斗中/离线）。
5. 好友在线时，可点「邀请对战」；对方收到弹窗，60 秒内接受即进房。

#### 好友约战

1. A 选择「好友对战」→ 选择模式（回合制/实时）→ 选择时代/地图（或随机）。
2. 服务端创建房间，返回 6 位房间码；A 可邀请在线好友，也可复制房间码。
3. B 接受邀请或输入房间码进房。
4. 双方点「准备」，3 秒倒计时后开始；房主可踢人、解散房间。
5. 房间 5 分钟无人准备自动解散。
6. 好友对战默认**不计分**，结算页显示「友谊赛」。

#### 随机匹配

1. 选择模式（回合制/实时）→「开始匹配」。
2. 进入匹配队列，显示已等待时间与当前匹配范围；可随时取消。
3. 匹配成功：双方收到「已找到对手」，10 秒内自动进入战斗房间；有人未进房则另一方重新排队。
4. 进入战斗前显示双方昵称/段位/积分，3 秒倒计时。

#### 战斗与结算

1. 战斗页显示双方 3 名族人、血量、当前回合/计时、风向、延迟。
2. 回合制：轮到自己时高亮当前单位；顶部显示 30 秒倒计时环。
3. 实时：顶部显示剩余时间、武器冷却、切换冷却。
4. 结束：胜/负/平、积分变化、本局数据（伤害、击杀、回合数/时长）、对手信息。
5. 结算按钮：再来一局（好友房）、加好友、返回大厅。
6. 匹配对局结束后，双方回到大厅；可选择「继续匹配」直接重新排队。

### 2.4 对战大厅信息架构

```
对战大厅
├── 顶部：昵称 / 段位 / 积分 / 设置
├── 主卡片
│   ├── 快速匹配（回合制）      [开始匹配]
│   ├── 实时开火（二期）        [开始匹配]
│   └── 好友对战                [创建房间] [输入房间码]
├── 好友
│   ├── 好友列表（在线优先）
│   ├── 好友申请（红点）
│   └── 添加好友（搜索）
├── 我的战绩
│   ├── 最近 20 场
│   └── 胜率 / 连胜 / 最高积分
└── 排行榜（PvP 积分榜）
```

移动端用底部 Tab 切换「对战 / 好友 / 战绩」；PC 端左侧导航 + 右侧内容。

### 2.5 好友系统规则

| 项目 | 规则 |
|---|---|
| 好友上限 | 100 人 |
| 申请上限 | 每人待处理申请 50 条；重复申请不重复创建 |
| 申请有效期 | 7 天，过期自动失效 |
| 删除好友 | 双向删除，立即生效 |
| 拉黑 | 单向；自动解除好友；双方互不出现在搜索/申请/邀请中 |
| 搜索 | 支持昵称前缀与用户 ID 精确搜索；不展示手机号 |
| 邀请 | 仅在线好友可邀请；邀请 60 秒有效；被邀请人可拒绝 |
| 隐私 | 不向非好友展示在线状态与战绩详情 |

### 2.6 匹配与段位

#### 匹配队列

- 按模式分队列：`turn`、`realtime`。
- 初始分差窗口 ±100；每等待 5 秒扩大 50；最大 ±500；等待超过 45 秒后取消分差限制。
- 同一对手 24 小时内连续匹配到 3 次后，本局不计分（防止互刷）。
- 匹配成功但一方 10 秒未进房：取消本次匹配，另一方保留排队优先权。
- 队列中不做 AI 填充；首版只匹配真人。后续可在休闲模式提供「AI 陪练」，必须明确标注。

#### 积分规则（ELO）

- 初始分：1000。
- K 值：前 5 场 40，之后 32。
- 期望胜率：`Ea = 1 / (1 + 10^((Rb - Ra) / 400))`。
- 胜方加分：`K × (1 - Ea)`；负方扣分：`K × (0 - Ea)`，对称计算。
- 积分下限 100；不设上限。
- 平局：双方积分不变，胜场/负场都不增加。
- 掉线判负：正常扣分；服务器故障/双方同时掉线：整局作废，不扣分。
- 投降：正常判负扣分。
- 好友对战：不计分。

#### 段位

| 段位 | 积分 |
|---|---|
| 青铜 | < 900 |
| 白银 | 900 - 1099 |
| 黄金 | 1100 - 1299 |
| 铂金 | 1300 - 1499 |
| 钻石 | 1500 - 1699 |
| 王者 | ≥ 1700 |

赛季：每 3 个月一次软重置，`新积分 = 1000 + (旧积分 - 1000) × 0.5`；保留最高积分与历史战绩。

### 2.7 结算与战绩

结算页展示：

- 结果：胜利 / 失败 / 平局 / 对手掉线
- 积分变化：`+18` / `-14`（友谊赛显示「友谊赛不计分」）
- 本局数据：造成伤害、击杀数、剩余族人、回合数或时长
- 对手：昵称、段位、积分
- 操作：再来一局（好友房）、加好友、返回大厅

战绩页展示最近 20 场：时间、模式、对手、结果、积分变化、时长。排行榜展示积分前 50，按积分降序，积分相同按胜率。

### 2.8 断线与异常处理

| 场景 | 回合制 | 实时开火 |
|---|---|---|
| 短暂掉线 | 60 秒内可重连，回到原房间与回合 | 30 秒内可重连，回到原对局 |
| 重连失败 | 判负，正常扣分 | 判负，正常扣分 |
| 主动退出 | 判负；二次确认 | 判负；二次确认 |
| 一方长时间不操作 | 30 秒/回合自动空过；连续 2 次判负 | 单位原地不动，不额外惩罚 |
| 服务端重启 | 进行中对局作废，不扣分，客户端提示 | 同左 |
| 对手掉线 | 显示「对手重连中」倒计时 | 同左 |
| 双方都掉线 | 对局作废，不扣分 | 同左 |

### 2.9 公平性与反作弊

- 服务端权威：伤害、血量、地形、胜负全部由服务端计算；客户端上报的 HP/地形一律不采信。
- 输入校验：回合归属、单位存活、武器是否在竞技池、弹药/冷却、移动位移上限、角度/力度范围。
- 位置校验：回合制提交位置时检查是否在地面/平台上、总位移是否超预算；异常则拒绝并要求客户端回正。
- 房间隔离：PvP 客户端禁用金手指入口；即使本地改内存，服务端也不接受非法武器/伤害。
- 频率限制：每连接每秒消息数上限；重复开火、重复提交直接丢弃。
- 会话校验：WebSocket 握手校验 `gt_session`；一个账号同一时间只允许一个 PvP 战斗连接，后连接踢掉旧连接。
- 结算幂等：每局有唯一 `matchId`，重复上报只生效一次，防止刷分。
- 举报/封禁：首版提供「举报」入口，记录对局 ID；管理员在后台查看，暂不做自动封禁。

### 2.10 首版明确不做

- 2v2 / 3v3 多人组队
- 观战、回放分享、局内语音
- 局内文字聊天（仅保留快捷短语：加油、打得好、GG）
- 赛季奖励皮肤、商城、好友亲密度
- 跨服/分区
- 断线后续局 AI 托管（掉线直接按规则判负/等待重连）

---

## 3. 技术架构

### 3.1 总体拓扑

```
浏览器（手机/PC）
  │  HTTPS / WSS  同源
  ▼
nginx :8092（既有，仅增量 location）
  ├── /games/*            → 127.0.0.1:8930  Python 主服务（静态站点 + 账号/进度/好友/战绩 API）
  └── /games/pvp-ws       → 127.0.0.1:8931  Node PvP 服务（Colyseus WebSocket）
      /games/pvp-api/*    → 127.0.0.1:8931  Node PvP 服务（健康检查/在线状态内部查询）
                              │
                              ├── 内部 HTTP → Python 127.0.0.1:8930
                              │     · 会话校验
                              │     · 用户资料/好友列表
                              │     · 对局结果与积分结算
                              └── 内存房间状态（对局中）
```

数据流原则：

- **Python 是唯一数据库写入口**：好友、积分、战绩、对局记录全部由 Python 写 SQLite。
- **Node 只持有对局中的临时状态**：房间、单位位置、弹道、匹配队列、在线状态；对局结束把结果提交给 Python。
- Node 不直接读写 SQLite，避免两个进程同时写库；Node 重启最多丢进行中对局，不影响账号与战绩。
- 静态资源、账号 Cookie、CSP 全部沿用现有链路，不新增跨域。

### 3.2 服务职责

| 服务 | 职责 | 不负责 |
|---|---|---|
| Python 主服务 | 账号、会话、好友关系、好友申请、PvP 资料、积分结算、战绩/排行榜、内部鉴权接口 | 实时房间、战斗模拟、在线状态 |
| Node PvP 服务 | WebSocket、在线状态、邀请推送、匹配队列、房间生命周期、权威战斗模拟、断线重连 | 账号密码、好友数据持久化、积分计算 |
| nginx | TLS/端口、WebSocket 升级、路径分流、超时配置 | 业务逻辑 |

### 3.3 目录规划

```
site/stone-wars/
  index.html                 新增对战大厅/好友/匹配/结算等页面区块
  style.css                  新增 PvP 样式（或拆 pvp.css）
  js/
    game.js                  增加 online 模式适配（不破坏单机流程）
    pvp/
      net.js                 Colyseus 客户端封装、重连、消息订阅
      lobby.js               对战大厅 UI 与状态
      friends.js             好友列表/申请/搜索/邀请 UI
      matchmaking.js         匹配队列 UI 与倒计时
      room.js                好友房创建/加入/准备
      battle-online.js       在线战斗控制器（回合制/实时两套）
      result.js              结算页
    core/                    新增：浏览器与 Node 共用的无头核心
      rng.js                 mulberry32 / hash2
      terrain-core.js        地形生成、碰撞、carve、快照
      unit-core.js           单位状态与物理（不含绘制）
      projectile-core.js     弹道与命中（不含绘制）
      battle.js              回合制/实时战斗状态机
      pvp-rules.js           竞技武器池、地图池、计时与胜负规则

pvp/                         新增：Node PvP 服务
  package.json
  server.js                  Colyseus 启动、鉴权、房间注册、内部 API
  auth.js                    Cookie → Python 会话校验（带缓存）
  lobby-room.js              在线状态、邀请、匹配队列入口
  battle-room.js             战斗房间（回合制/实时）
  matchmaker.js              匹配队列与扩圈算法
  presence.js                在线状态与好友邀请
  http-internal.js           健康检查、在线状态查询
  config.js                  端口、密钥、Python 内部地址

deploy/
  game-tools-pvp.service     新增 systemd 单元
  nginx-game-tools.conf      增加 pvp-ws / pvp-api 配置
  deploy.py                  增加 pvp 构建与上传、Node 检查、密钥注入
```

### 3.4 共享无头战斗核心

这是整个方案的技术核心。目标：**同一套规则，浏览器与 Node 都能跑；服务端跑权威，客户端跑表现。**

#### 需要从现有代码中拆出的部分

| 模块 | 现状 | 改造 |
|---|---|---|
| `terrain.js` | 构造时 `document.createElement("canvas")`，生成与绘制耦合 | 增加 `headless` 选项；无头模式跳过 canvas 与 `redraw()`，只保留 `grid/hp/platforms` 与碰撞/`carve` |
| `unit.js` | 状态 + 绘制 + 依赖 `game.sfx/addText/onUnitDeath` | 抽出 `UnitCore`：状态更新、受伤、死亡、跳跃、平台承载；绘制留在 `Unit` |
| `projectile.js` | 弹道 + 命中 + 绘制 + 调用 `game.explode` | 抽出 `ProjectileCore`：飞行、碰撞、命中判定；通过 `battle.emit("impact")` 通知表现层 |
| `game.explode()` | 视觉特效与伤害结算混在一个 200+ 行方法 | 拆为 `applyExplosion()`（纯规则：挖地形、范围伤害、击退、状态）与 `playExplosionFx()`（客户端视觉） |
| `cultivation.js` | 大量随机落点/时序技能 | 首版 PvP 不启用这些技能；二期将随机源改为服务端种子并下发事件 |
| `game.js` 回合状态机 | 与 UI、AI、渲染强耦合 | 抽出 `Battle` 状态机：`beginTurn / commitTurn / tick / finish`；客户端只订阅状态 |

#### 无头核心 API 草案

```js
const battle = new Battle({
  seed,                  // 地图种子
  mode: "turn",          // turn | realtime
  era: "stone",          // 时代
  map: { theme, style, hardFloor },
  players: [
    { userId: 1, name: "阿石", units: [...], loadout: [...] },
    { userId: 2, name: "铁牙", units: [...], loadout: [...] },
  ],
});

battle.start();

// 回合制
battle.beginTurn(team, now);
battle.commitTurn(team, {
  unitId,
  positions: [{ id, x, y, facing }],  // 客户端本地移动后的位置
  fire: { weaponId, angle, power },
});
battle.tick(dt);          // 推进弹道/火焰/状态，直到结算完成

// 实时
battle.setInput(team, { seq, left, right, jump, aimAngle, power, fire, switchUnit });
battle.tick(dt);          // 固定 1/30 秒

// 查询
battle.getSnapshot();     // units / projectiles / phase / wind / deadline
battle.getTerrainSnapshot(); // grid + hp + platforms（Uint8Array）
battle.onEvent((evt) => {}); // shot / impact / carve / damage / death / turnEnd / matchEnd
```

约束：

- 所有影响结算的随机数必须来自注入的 `rng`，不能直接调用 `Math.random`。
- 核心模块不能访问 `document`、`window`、`canvas`、`Audio`。
- 渲染层只消费事件与快照，不反向改状态。
- 先写 Node 侧测试，再接入客户端；任何规则改动必须同时跑单机回归与 PvP 核心测试。

### 3.5 回合制同步设计

#### 时序

```
服务端                                  玩家 A 客户端                玩家 B 客户端
  │ turnStart(team=A, wind, deadline) ───────▶ 显示"你的回合"          显示"对方回合"
  │                                          │ 本地移动（150px 内）     │ 只读
  │                                          │ 瞄准/选武器              │
  │ ◀── commitTurn(positions + fire) ────────┤                        │
  │ 校验回合/存活/位移/武器/冷却               │                        │
  │ 运行 ProjectileCore 直到结算               │                        │
  │ 广播 shot(trajectory) / impact / carve ──▶ 播放弹道与爆炸           ▶ 播放弹道与爆炸
  │ 广播 state(units, hp) ───────────────────▶ 校正血量                 ▶ 校正血量
  │ turnEnd / 下一回合 ──────────────────────▶                        ▶
```

#### 关键规则

- 移动由客户端本地完成，提交时携带当前单位的最终位置；服务端只校验「总位移 ≤ 150px、位置在地面/平台附近、单位存活、轮到该队」。
- 开火由服务端模拟：客户端只上传 `weaponId / angle / power`，服务端用同一套 `ProjectileCore` 算出命中、伤害与地形变化。
- 地形变化以 `carve(x, y, radius, power)` 事件广播；客户端在本地 `Terrain` 上执行同样的 `carve()`，并重绘。
- 每次 `turnStart` 附带完整地形版本号；客户端发现版本不连续时请求全量地形快照。
- 重连时服务端直接下发完整 `Terrain.snapshot()`（约 7.2KB）与单位状态，客户端覆盖本地状态。
- 回合倒计时由服务端计时，客户端只做展示；到点服务端广播 `turnTimeout` 并切换回合。

#### 为什么不做「客户端上报伤害」

- 改一个数字就能秒杀对手，排位毫无意义。
- 服务端模拟的成本很低：一局最多几十次开火，每次弹道几百个步进，Node 单进程可轻松承载。
- 服务端权威后才能做回放、校验与举报取证。

### 3.6 实时开火同步设计

#### 服务端循环

- 固定步长 `1/30s` 模拟；每 50ms（20Hz）向房间广播一次快照。
- 输入消息：`{ seq, left, right, jump, aimAngle, power, fire, switchUnit }`，客户端按 20Hz 发送。
- 服务端对每个玩家只保留最新的输入状态；`fire` 作为一次性事件处理并清空。
- 服务端校验武器冷却、弹药、切换冷却、单位存活；不合法输入直接忽略。
- 快照内容：双方 3 个单位的 `x/y/hp/alive/active/shield/stun`、当前弹道物、风向、剩余时间。

#### 客户端表现

- 本机当前单位：本地预测移动（复用 `UnitCore` 的移动/跳跃逻辑），收到服务端快照后按阈值校正：
  - 误差 < 8px：不处理；
  - 8~40px：1~2 帧平滑插值；
  - > 40px：直接吸附并提示网络波动。
- 远端单位：保留 100ms 快照缓冲，在两个快照间线性插值。
- 弹道物：以服务端快照为准，客户端只做位置插值；爆炸由 `impact` 事件触发视觉。
- 瞄准：本地实时显示瞄准线；开火时发送 `aimAngle/power`，服务端按收到时刻的状态结算。

#### 延迟与公平

- 单台服务器、同区域玩家，目标 RTT < 80ms；超过 150ms 显示黄色延迟，超过 250ms 显示红色。
- 首版不做延迟补偿（弹道飞行时间通常 >0.5 秒，且服务端按开火时刻状态结算，已足够公平）。
- 若后续玩家分布变广，再增加「按 RTT 回溯服务端状态」的 lag compensation。

### 3.7 房间与匹配状态机

#### 房间状态

```
waiting（好友房等待）
  ├── 双方加入 → ready → countdown(3s) → loading → battle → result → rematch/waiting
  └── 5 分钟未准备 → closed

queue（匹配）
  ├── queued → matched(10s 进房窗口) → loading → battle → result → closed
  └── cancel → queued 移除
```

#### 匹配队列实现

```text
joinQueue(user, mode):
  profile = pythonInternal.getProfile(user.id)      // 带 30s 缓存
  queue[mode].push({ userId, rating, joinedAt })

loop every 1s:
  for each pair (a, b) in queue[mode]:
    waitA = now - a.joinedAt
    waitB = now - b.joinedAt
    window = min(100 + 50 * floor(wait / 5s), 500)
    if abs(a.rating - b.rating) <= window:
      remove both
      room = createBattleRoom({ a, b, mode })
      notify(a, "matched", room.id)
      notify(b, "matched", room.id)
      break
  // 等待超过 45s：允许任意分差
```

细节：

- 同一玩家不能同时在两个队列。
- 匹配成功后 10 秒未进房，房间销毁，另一方重新入队并保留等待时间。
- 连续遇到同一对手 3 次及以上的对局标记为「不计分」。
- 队列状态通过 `lobby` 房间的定向消息推送，不广播全量玩家列表。

### 3.8 好友与在线状态

#### 在线状态

- 客户端登录后建立 WebSocket，加入 `lobby` 房间。
- 服务端维护 `Map<userId, { status, roomId, socketId, lastSeen }>`。
- 状态变更：`online` → `in_queue` → `in_room` → `in_battle` → `online` → `offline`。
- 好友列表由 Python REST 返回基础数据，Python 再向 Node 内部接口批量查询在线状态；Node 不可用时全部显示离线。
- 好友状态变化通过 `lobby` 房间定向推送给其好友（只推给在线的好友连接）。

#### 邀请

```
A → Node: inviteFriend(friendId, roomId, mode)
Node 校验: A 与 friendId 是好友、A 在房间、房间未开始、friendId 在线
Node → B: friend.invite { from, roomId, mode, expiresAt }
B 接受 → Node 校验后 joinById(roomId)
B 拒绝/超时 → 通知 A
```

邀请不落库，60 秒过期；离线好友不可邀请，避免"离线消息"复杂度。

### 3.9 鉴权与内部接口

#### WebSocket 鉴权

1. 浏览器与站点同源，握手自动携带 `gt_session` Cookie（HttpOnly）。
2. Colyseus `onAuth` 读取原始 `Cookie` 头。
3. Node 调用 Python 内部接口校验会话：
   - `POST /games/api/internal/pvp/session`
   - 请求头 `X-Internal-Key: <共享密钥>`，仅允许 127.0.0.1。
   - Python 按现有 `_current_user()` 逻辑解析 Cookie、查 `sessions`，返回 `{ id, username, isAdmin }`。
4. Node 对 `tokenHash` 做 60 秒内存缓存，减少内部请求。
5. 校验失败返回 401；客户端弹出登录框。

安全约束：

- 校验 WebSocket `Origin`，只允许本站域名。
- 内部接口只监听 127.0.0.1，并校验共享密钥；密钥由部署脚本生成，写入 `/opt/game-tools/.env`（600 权限）。
- 不在日志中打印 Cookie/Token。
- 每个账号同时只允许一个战斗连接；新连接登录时踢掉旧连接。

#### 内部接口清单

| 方法 | 路径 | 用途 |
|---|---|---|
| POST | `/games/api/internal/pvp/session` | 校验 Cookie，返回用户 |
| GET | `/games/api/internal/pvp/profile?userId=` | 查询积分/段位/战绩摘要 |
| GET | `/games/api/internal/pvp/profiles?ids=1,2` | 批量查询（匹配/房间展示） |
| POST | `/games/api/internal/pvp/result` | 提交对局结果，计算 ELO 并落库（幂等） |
| GET | `/games/api/internal/pvp/friends?userId=` | 查询好友 ID 列表（邀请校验） |

Node → Python 内部接口统一带 `X-Internal-Key`；Python 只接受 `127.0.0.1` 来源。

### 3.10 数据模型

全部新增表放在现有 SQLite 中，由 `init_db()` 增量创建（`CREATE TABLE IF NOT EXISTS`），不影响旧表。

```sql
-- PvP 资料（与 users 一对一）
CREATE TABLE IF NOT EXISTS pvp_profiles (
    user_id        INTEGER PRIMARY KEY,
    rating         INTEGER NOT NULL DEFAULT 1000,
    peak_rating    INTEGER NOT NULL DEFAULT 1000,
    matches        INTEGER NOT NULL DEFAULT 0,
    wins           INTEGER NOT NULL DEFAULT 0,
    losses         INTEGER NOT NULL DEFAULT 0,
    draws          INTEGER NOT NULL DEFAULT 0,
    streak         INTEGER NOT NULL DEFAULT 0,
    placement_left INTEGER NOT NULL DEFAULT 5,
    updated_at     INTEGER NOT NULL DEFAULT 0
);

-- 对局记录
CREATE TABLE IF NOT EXISTS pvp_matches (
    id             TEXT PRIMARY KEY,          -- Node 生成的 UUID
    mode           TEXT NOT NULL,             -- turn | realtime
    room_id        TEXT NOT NULL,
    player_a       INTEGER NOT NULL,
    player_b       INTEGER NOT NULL,
    winner_id      INTEGER,                   -- NULL = 平局/作废
    result         TEXT NOT NULL,             -- a_win | b_win | draw | aborted
    reason         TEXT NOT NULL,             -- finish | timeout | surrender | disconnect | server_abort
    rating_a_before INTEGER NOT NULL,
    rating_b_before INTEGER NOT NULL,
    rating_a_after  INTEGER NOT NULL,
    rating_b_after  INTEGER NOT NULL,
    duration_sec   INTEGER NOT NULL DEFAULT 0,
    turns          INTEGER NOT NULL DEFAULT 0,
    created_at     INTEGER NOT NULL,
    ended_at       INTEGER NOT NULL
);

-- 好友关系：双向各存一行，查询简单
CREATE TABLE IF NOT EXISTS pvp_friends (
    user_id    INTEGER NOT NULL,
    friend_id  INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, friend_id)
);

-- 好友申请
CREATE TABLE IF NOT EXISTS pvp_friend_requests (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    from_user   INTEGER NOT NULL,
    to_user     INTEGER NOT NULL,
    message     TEXT NOT NULL DEFAULT '',
    status      TEXT NOT NULL DEFAULT 'pending', -- pending | accepted | rejected | expired
    created_at  INTEGER NOT NULL,
    expires_at  INTEGER NOT NULL,
    UNIQUE (from_user, to_user, status)
);

-- 拉黑（单向）
CREATE TABLE IF NOT EXISTS pvp_blocks (
    user_id    INTEGER NOT NULL,
    blocked_id INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, blocked_id)
);

CREATE INDEX IF NOT EXISTS idx_pvp_matches_a ON pvp_matches(player_a, ended_at DESC);
CREATE INDEX IF NOT EXISTS idx_pvp_matches_b ON pvp_matches(player_b, ended_at DESC);
CREATE INDEX IF NOT EXISTS idx_pvp_requests_to ON pvp_friend_requests(to_user, status);
```

说明：

- `pvp_profiles` 在用户首次进入 PvP 时懒创建，或注册时创建；两种都可以，建议懒创建，避免改动注册流程。
- `pvp_matches.rating_*` 记录前后分数，便于战绩页展示与争议核查。
- 好友关系双向写两行，删除时两行一起删；查询 `WHERE user_id = ?` 即可。

### 3.11 HTTP 与 WebSocket 协议

#### 面向浏览器的 Python REST

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/pvp/profile` | 我的 PvP 资料（无则返回初始值） |
| GET | `/api/pvp/friends` | 好友列表 + 在线状态 |
| GET | `/api/pvp/friends/requests` | 收到的申请 |
| POST | `/api/pvp/friends/search` | `{ q }` 搜索用户 |
| POST | `/api/pvp/friends/request` | `{ toUserId, message }` |
| POST | `/api/pvp/friends/respond` | `{ requestId, accept }` |
| DELETE | `/api/pvp/friends/{userId}` | 删除好友 |
| POST | `/api/pvp/friends/block` | `{ userId }` 拉黑 |
| GET | `/api/pvp/history?limit=20` | 最近战绩 |
| GET | `/api/pvp/leaderboard` | 积分榜前 50 |

以上接口沿用现有 `api.js` 的请求封装与 `gt_session` 鉴权；未登录返回 401，前端拉起登录弹窗。

#### Colyseus 房间消息

| 方向 | 事件 | 载荷 | 说明 |
|---|---|---|---|
| C→S | `queue.join` | `{ mode }` | 加入匹配队列 |
| C→S | `queue.cancel` | `{}` | 取消匹配 |
| S→C | `queue.status` | `{ state, waitedSec, range }` | 队列状态 |
| S→C | `match.found` | `{ roomId, mode, opponent }` | 匹配成功 |
| C→S | `room.create` | `{ mode, era, mapId }` | 创建好友房 |
| C→S | `room.join` | `{ code }` | 房间码加入 |
| C→S | `room.ready` | `{ ready }` | 准备 |
| C→S | `room.invite` | `{ friendId }` | 邀请好友 |
| S→C | `room.state` | `{ players, ready, hostId }` | 房间状态 |
| S→C | `friend.invite` | `{ from, roomId, mode, expiresAt }` | 好友邀请 |
| S→C | `friend.presence` | `{ userId, status }` | 好友状态变化 |
| S→C | `battle.start` | `{ mode, seed, era, map, players, deadline }` | 战斗开始 |
| S→C | `turn.start` | `{ team, unitId, wind, deadline }` | 回合开始 |
| S→C | `turn.shot` | `{ team, weaponId, trajectory }` | 开火弹道 |
| S→C | `turn.impact` | `{ x, y, radius, damage }` | 命中/爆炸 |
| S→C | `turn.carve` | `{ x, y, radius, power, version }` | 地形变化 |
| S→C | `turn.timeout` | `{ team }` | 回合超时 |
| S→C | `battle.state` | `{ units, wind, phase, deadline }` | 状态校正 |
| S→C | `battle.end` | `{ winner, reason, ratingDelta }` | 结算 |
| C→S | `turn.commit` | `{ unitId, positions, fire }` | 回合制提交行动 |
| C→S | `rt.input` | `{ seq, left, right, jump, aim, fire, switchUnit }` | 实时输入 |
| C→S | `battle.surrender` | `{}` | 投降 |
| C→S | `battle.rematch` | `{}` | 再来一局（好友房） |

#### 快照与地形同步

- 回合制：`turn.shot` 附带 40~80 个轨迹采样点；`turn.carve` 按事件顺序应用；每回合开始带 `terrainVersion`。
- 实时：`battle.state` 以 20Hz 下发；地形变化用 `turn.carve` 事件，重连用全量快照。
- 全量地形快照：`{ version, grid: base64, hp: base64, platforms }`，约 10KB（base64 后），仅重连/版本不连续时发送。

### 3.12 部署方案

#### 服务器要求

- 现有 Python 服务保持不变。
- 新增 Node.js 20/22 LTS 运行时。部署脚本先检查 `node -v`；缺失时中止并给出安装提示，不擅自改系统源。
- Node 服务只监听 `127.0.0.1:8931`，由 nginx 对外。
- 新增 systemd 单元 `game-tools-pvp.service`，用户 `gametools`，`Restart=always`。

#### nginx 增量配置

```nginx
# WebSocket：必须透传 Upgrade / Connection
location /games/pvp-ws {
    proxy_pass http://127.0.0.1:8931;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $http_host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_read_timeout 120s;
    proxy_send_timeout 120s;
    proxy_buffering off;
}

# 健康检查 / 内部只读状态（可选对外开放）
location /games/pvp-api/ {
    proxy_pass http://127.0.0.1:8931/;
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_read_timeout 30s;
}
```

不影响现有 `location /games/`：nginx 会优先匹配更长的 `/games/pvp-ws` 与 `/games/pvp-api/` 前缀。

#### systemd

```ini
[Unit]
Description=Stone Wars PvP Server
After=network.target

[Service]
Type=simple
User=gametools
WorkingDirectory=/opt/game-tools/pvp
Environment=NODE_ENV=production
Environment=PORT=8931
Environment=PYTHON_API=http://127.0.0.1:8930
EnvironmentFile=/opt/game-tools/.env
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

#### 部署脚本改动

1. `deploy.py` 增加 Node 版本检查（`node -v`，要求 >= 20）。
2. 本地用 esbuild 将 `pvp/server.js` 打成单文件（或上传 `pvp/` 并执行 `npm ci --omit=dev`）；优先单文件，减少服务器依赖。
3. 上传 `pvp` 产物到 `/opt/game-tools/pvp`，上传 `game-tools-pvp.service`。
4. 生成/保留内部密钥，写入 `/opt/game-tools/.env`（600）。
5. `systemctl daemon-reload && systemctl restart game-tools-pvp`。
6. 健康检查：`curl http://127.0.0.1:8931/healthz` 返回 200。
7. 失败时不影响 `game-tools` 主服务；前端 PvP 入口显示维护提示。
8. 旧版本 pvp 产物备份到 `backups/`，沿用现有保留 20 份策略。

#### 前端连接

- 页面用 `location.protocol === "https:" ? "wss" : "ws"` 拼接同源地址。
- CSP 现有 `connect-src 'self'` 已允许同源 WebSocket；不需要放宽。
- 连接失败自动重试（指数退避，最多 5 次），并显示「对战服务连接中」。

### 3.13 可观测性与运维

- Node 日志：连接/断开、匹配入队/成功、房间创建/销毁、对局结束、异常；不打印 Cookie。
- 指标（日志即可，首版不做 Prometheus）：在线人数、队列人数、进行中房间数、平均匹配时长、异常断开率。
- Python 后台：新增 PvP 对局数、活跃玩家、积分分布摘要（复用现有 admin 页面风格）。
- 健康检查：`/healthz` 检查进程与 Python 内部接口连通性。
- 故障隔离：Node 挂掉 → PvP 入口提示，单机、账号、进度、排行榜不受影响。

### 3.14 容量估算

| 项目 | 估算 |
|---|---|
| 单房间内存 | 6 个单位 + 少量弹道 + 地形 7.2KB，< 1MB |
| 实时快照 | 每帧约 300~800 字节，20Hz 约 6~16KB/s/客户端 |
| 100 并发对局 | 约 1.6MB/s 下行，Node 单进程可承载 |
| SQLite 写入 | 仅对局结束写一次，远低于现有心跳/进度写入 |
| 匹配队列 | 内存数组，按模式分队列，O(n²) 配对在千级队列可接受；超过 1000 人再优化为分桶 |

---

## 4. 实施计划

> 按项目规范：每个阶段是独立功能点，单独提交；每阶段可单独部署与回滚。

### 阶段 1：无头战斗核心与测试

**交付**

- `js/core/rng.js`、`terrain-core.js`、`unit-core.js`、`projectile-core.js`、`battle.js`、`pvp-rules.js`。
- `tools/pvp-core-test.mjs`：固定种子、固定角度/力度，断言弹道落点、伤害、地形变化。
- 现有单机引用逐步切到 core，但保持行为不变；先做到「单机渲染层复用 core」。

**验收**

- `node tools/pvp-core-test.mjs` 全部通过。
- `node tools/smoke.mjs` 5/5 通过。
- 同一输入连续跑 100 次结果完全一致（伤害、地形网格哈希）。

### 阶段 2：PvP 服务骨架与鉴权

**交付**

- `pvp/` Node 服务、Colyseus 房间注册、`/healthz`。
- Python 内部接口：会话校验、资料查询。
- nginx 与 systemd 配置、deploy.py 增量上传。
- 前端 `pvp/net.js` 连接测试页（可先隐藏入口）。

**验收**

- 未登录连接被拒绝；登录后可连接并收到 `lobby.ready`。
- 重启主服务不影响 PvP 静态页；重启 PvP 服务不影响单机。
- 服务器上其他站点无变化。

### 阶段 3：好友系统

**交付**

- SQLite 新表与 Python REST：搜索、申请、同意/拒绝、删除、拉黑、列表。
- 前端好友页：列表、申请红点、搜索、操作确认。
- 单元测试：重复申请、过期、拉黑、上限。

**验收**

- 两个账号可完成「搜索 → 申请 → 同意 → 列表可见」。
- 拉黑后互相搜不到、邀请失败。
- 游客点击好友入口被引导登录。

### 阶段 4：在线状态与邀请

**交付**

- `lobby` 房间、presence 映射、好友状态推送。
- 邀请创建/接受/拒绝/过期；房间码加入。
- 前端邀请弹窗、房间等待页、准备倒计时。

**验收**

- 好友上线/下线/进房状态实时变化。
- 邀请 60 秒过期；重复接受不重复进房。
- 双方准备后 3 秒进入战斗加载。

### 阶段 5：回合制匹配与对战

**交付**

- 匹配队列、扩圈、取消、匹配成功进房。
- 回合制房间：回合状态机、移动提交、服务端弹道结算、地形同步、超时、投降、断线重连。
- 前端在线战斗控制器与结算页。

**验收**

- 双端完整打完一局；血量/地形/胜负一致。
- 30 秒超时自动切回合；掉线 60 秒内重连恢复。
- 客户端改本地伤害不影响服务端结果（手工验证）。

### 阶段 6：积分、战绩与排行榜

**交付**

- ELO 结算、段位、战绩表、排行榜。
- 结算页积分变化；战绩页；排行榜页。
- 防刷分规则（同对手 3 次不计分）。

**验收**

- 胜/负/平积分计算与单元测试一致。
- 同一 `matchId` 重复提交只生效一次。
- 排行榜与后台数据一致。

### 阶段 7：实时开火模式

**交付**

- 服务端 30Hz tick、输入处理、快照广播。
- 客户端预测/插值/校正；切换单位；武器冷却。
- 实时模式匹配队列与结算。

**验收**

- 局域网/同区域双端对局流畅；RTT 200ms 下可玩。
- 位置不同步在 2 秒内自动校正。
- 掉线 30 秒判负；重连恢复。

### 阶段 8：体验打磨与上线

**交付**

- 移动端适配（安全区、矮屏、横屏提示）。
- 网络状态提示、重连弹窗、错误兜底。
- 快捷短语（加油/打得好/GG）。
- 举报入口、后台对局查询。
- 压测与日志告警。

**验收**

- 手机真机完整跑通登录 → 匹配 → 对战 → 结算。
- 主服务与 PvP 服务分别重启，互不影响。
- 部署后无控制台错误，单机玩法回归通过。

---

## 5. 测试与验收

### 5.1 自动化

| 类型 | 工具 | 覆盖 |
|---|---|---|
| 战斗核心单测 | Node ESM + 断言 | 同种子地形、弹道落点、伤害、挖洞、回合切换、胜负 |
| Python 单测 | `unittest` | 好友状态机、申请过期、拉黑、ELO 计算、结算幂等 |
| 集成测试 | Node 脚本 + 两个 WS 客户端 | 匹配 → 房间 → 回合提交 → 结算 → 积分落库 |
| 冒烟 | `tools/smoke.mjs` | 单机 5 个入口不回归 |
| 前端 UI | 浏览器手工 + Playwright（已有依赖） | 大厅、好友、匹配、战斗、结算 |

### 5.2 关键验收清单

- [ ] 未登录不能进入 PvP；登录后大厅正常显示。
- [ ] 好友搜索、申请、同意、删除、拉黑全部可用。
- [ ] 在线状态在 3 秒内同步；邀请 60 秒过期。
- [ ] 匹配 30 秒内能找到对手（测试环境双账号）。
- [ ] 回合制完整对局：移动、跳跃、开火、地形破坏、伤害、胜负一致。
- [ ] 回合超时、投降、掉线重连、对手掉线提示均正确。
- [ ] ELO 计算正确；重复结算不重复加分。
- [ ] 实时开火完整对局：移动、射击、切换、冷却、胜负。
- [ ] PvP 服务重启只影响进行中对局，单机与账号无影响。
- [ ] 手机竖屏可完成全部操作；PC 键鼠可玩。

---

## 6. 风险与应对

| 风险 | 影响 | 应对 |
|---|---|---|
| 服务器没有 Node 运行时 | PvP 无法部署 | 部署前检查；提供安装说明；不自动改系统源 |
| 现有玩法与 core 拆分引入回归 | 单机出问题 | 分阶段拆分；每步跑 smoke + 专项 headless；PvE 不切 core 也可以先只让 Node 用 core |
| 实时模式位置不同步 | 体验差、判定争议 | 服务端权威 + 定期快照校正；先小范围测试；延迟高时提示 |
| 修仙大招随机逻辑无法复现 | 两端结果不一致 | 首版竞技武器池排除；二期改为服务端随机种子 + 事件下发 |
| 玩家量少匹配慢 | 等待流失 | 扩圈到任意分差；显示等待提示；后续加 AI 陪练（明确标注） |
| 作弊/互刷 | 排位失真 | 服务端结算、同对手限制、举报与后台核查 |
| SQLite 多进程写入冲突 | 数据损坏 | Node 不直接写库，全部走 Python 内部接口 |
| Colyseus 版本升级破坏 API | 维护成本 | 锁定版本与 lockfile；升级前跑集成测试 |
| 断线重连状态丢失 | 对局体验差 | 服务端持有房间状态；重连下发全量快照；超时判负规则明确 |

### 备选方案

- 如果服务器无法安装 Node：改用 Python `websockets` 独立网关，仅实现「回合制 + 客户端上报位置 + 服务端简化校验」的降级版；实时开火模式暂缓。该方案公平性较弱，不作为首选。
- 如果 Colyseus 集成成本高于预期：退到 `ws` 自研房间层，但需要自行实现重连、序列化、匹配队列，不建议。

---

## 7. 待确认的产品决策

以下 5 点会直接影响排期与实现细节，建议在开工前确认：

1. **实时开火的阵容**：本方案按「3v3、同一时刻 1 人出战、3 秒切换」设计；如果希望更轻量，可改为「1v1 单兵实时对决」。
2. **竞技武器池**：首版排除随机落点/回溯类修仙技能，是否接受？还是要求 PvP 也必须全技能？
3. **地图与时代**：首版用「PvP 地图池随机 + 双方同时代」；是否需要好友房自定义时代/地图？
4. **赛季与奖励**：首版只做积分/段位/排行榜，不做赛季皮肤与奖励，是否可以？
5. **Node 运行时**：服务器是否允许安装 Node.js 20/22 LTS 并新增一个独立 systemd 服务？这是首选方案的前提。

---

## 8. 参考来源

- [Colyseus 官方网站](https://colyseus.io/)：MIT、Node.js 权威多人框架、房间/匹配/状态同步/断线重连
- [Colyseus 文档：入门](https://docs.colyseus.io/#getting-started)：Rooms & Matchmaking、状态同步、SDK
- [Colyseus 文档：断线重连](https://docs.colyseus.io/room/reconnection)：自动重连、`reconnectionToken`、重连窗口
- [Colyseus 文档：部署](https://docs.colyseus.io/deployment/)：Node.js LTS、PM2、Nginx 自托管
- [Nakama 官方介绍](https://heroiclabs.com/nakama/index.html)：开源游戏后端、好友/排行榜/匹配
- [Nakama 文档](https://heroiclabs.com/docs/index.html)：账号、社交、匹配、排行榜
- [Nakama 部署要求（DigitalOcean）](https://heroiclabs.com/docs/nakama/guides/deployment/digital-ocean/)：4GB 内存起步，适合中大型部署
- [Hedgewars 服务器说明](https://www.hedgewars.org/node/6902)：服务器只负责房间列表/聊天/组局，不参与实际对局
- [Hedgewars 官网](https://www.hedgewars.org/about.html)：开源回合制炮兵游戏
- [Worms Armageddon HTML5 Clone](https://awesomeopensource.com/project/CiaranMcCann/Worms-Armageddon-HTML5-Clone)：浏览器端回合制炮兵复刻参考
- [Lockstep 协议说明](https://vectree.io/c/lockstep-protocol)：逐位确定性要求与跨平台风险
- [SnapNet：Lockstep 网络架构](https://www.snapnet.dev/blog/netcode-architectures-part-1-lockstep/)：确定性模拟的工程难点
- [Glicko-2 与匹配系统](https://www.syntaqx.com/books/gaming/matchmaking)：Elo/Glicko-2/TrueSkill 对比
- [TrueSkill 官方](https://trueskill.org/)：贝叶斯评分、适合队伍模式
- [好友/在线状态/聊天设计](https://www.syntaqx.com/books/gaming/social-systems)：双向好友、申请过期、拉黑优先
- [nginx WebSocket 代理官方文档](https://nginx.org/en/docs/http/websocket.html)：Upgrade/Connection 头
- [nginx WebSocket 生产配置](https://www.getpagespeed.com/server-setup/nginx/nginx-websocket-proxy)：超时、`map $http_upgrade`、负载均衡粘性
- [WebSocket 负载均衡与粘性会话](https://websocket.org/guides/infrastructure/nginx)：多实例时必须粘性路由
