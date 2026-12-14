# 任务拆分：跨境带货内容 ADE（对应 PRD v0.3）

> 基于 [prd-crossborder-ade-v0.3.md](./prd-crossborder-ade-v0.3.md) 拆分 · 2026-12-11
> 原则：**Phase 0 先跑真业务止损，MVP 优先复用 `4A-creative-team` 已有视频引擎与 `stablyai/orca` 浏览器工程模式，严控关键路径。**

---

## 总览与里程碑依赖

```mermaid
flowchart LR
  M0["M0: Phase 0 共创试点与规则核实<br/>(3-4周)"]
  M1["M1: 桌面底座与数据核心<br/>(W1-W2)"]
  M2["M2: 账号浏览器沙箱与护栏<br/>(W3-W4)"]
  M3["M3: Agent编排 + 4A复刻引擎接入<br/>(W5-W7)"]
  M4["M4: TikTok/YT双渠道执行与复盘<br/>(W7-W8)"]
  M5["M5: 三栏UI + 批注回流 + 打包验收<br/>(W9-W10)"]
  M0 --> M1 --> M2 --> M3 --> M4 --> M5
```

---

## M0：Phase 0 共创试点与规则核实（3–4 周，开发前置门控）

> **目标**：写业务代码前，用最小成本验证真实成交、账号风控边界与客户付费意愿。

| ID | 任务 | 关键产出 / 动作 | 验收标准 | 依赖 |
|---|---|---|---|---|
| **T0.1** | 拍板 §13 待决策项 | 确定首发市场（美区或东南亚单国）、计费模式（网关充值/BYOK/服务包）、默认保守护栏参数（日上限/间隔/阈值） | 书面签字确认 | 无 |
| **T0.2** | 目标站点平台规则书面核实 | 核实 TikTok 1+4 绑店号挂车/达人门槛/日发布上限；核实 YouTube YPP 门槛、Shopee/Lazada 商品库、Data API v3 上传配额与公开视频审核流程 | 产出 `platform-tiktok.md` 与 `platform-youtube-shorts.md` 初稿 | T0.1 |
| **T0.3** | 2–3 家工厂收费共创试点 | 每家选 10–15 个主推 SKU（鞋服、玩具各一组）；直接用 `4A-creative-team` 脚本 + 人工半自动跑通「竞品拆解 → Fast Clone 复刻 → 剪映微调 → 发 TikTok & YT Shorts → 回收数据」 | 拿到单条合格素材真实成本、播放/转化、退货率、原达人佣金基线；至少 1 家愿按月付费 | T0.2 |
| **T0.4** | Electron 账号环境风控实测 | 搭建最小 Electron `WebContentsView` + `fromPartition` + 静态住宅代理 + WebRTC 防泄漏 + 短租约 CDP 原型，跑 1–2 个真实测试号 7 天 | 连续 7 天登录态稳定、无异常风控弹窗与 0 播放限流 | T0.1 |

---

## M1：桌面 ADE 底座与持久化核心（MVP 第 1–2 周）

> **目标**：跑通 Electron Main ↔ `utilityProcess` 双进程骨架、SQLite 状态库与本地密钥安全。

| ID | 任务 | 关键产出 / 动作 | 验收标准 | 依赖 |
|---|---|---|---|---|
| **T1.1** | 工程脚手架与打包链路 | 初始化 `electron-vite` + Electron 45 + React 19 + TS + Tailwind + zustand；配置 `electron-builder` 与内置跨平台 `ffmpeg` 二进制 | `dev` 启动与 Win/Mac 离线安装包构建通过，内置 `ffmpeg -version` 可调通 | M0 |
| **T1.2** | 双进程架构与类型安全 IPC | Electron Main（UI + 浏览器）↔ `utilityProcess`（TS 编排核心）通信协议（JSON-RPC/IPC）；支持 `utilityProcess` 崩溃自动拉起不拖垮 UI | 强杀 `utilityProcess` 后 2 秒内自动恢复连接，UI 无白屏 | T1.1 |
| **T1.3** | SQLite 核心 Schema 与迁移 | 基于 Node 24 原生 `node:sqlite` 建表：`projects`、`skus`、`assets`、`benchmarks`、`account_tracks`、`stage_runs`、`tasks`（DAG + 游标）、`artifacts`、`approvals`、`cost_ledger`、`metric_snapshots`、`audit_logs` | 迁移脚本可重复执行；支持 WAL 模式与关键外键约束 | T1.2 |
| **T1.4** | 钥匙串与本地资产目录 | 封装 Electron `safeStorage` 存 API Key 与账号敏感配置（渲染层拿不到明文）；定义本地项目目录结构（`MEMORY.md`、实拍素材路径 + 哈希索引） | 磁盘无明文密钥；素材移动/重复导入可按哈希识别 | T1.3 |

---

## M2：账号浏览器沙箱与护栏引擎（MVP 第 3–4 周）

> **目标**：做出安全、省内存的多账号隔离容器，以及 Agent 无法绕过的底座硬护栏。

| ID | 任务 | 关键产出 / 动作 | 验收标准 | 依赖 |
|---|---|---|---|---|
| **T2.1** | 多账号浏览器容器 | 实现 `WebContentsView` + `session.fromPartition('persist:acct_<id>')` 一号一分区；绑定独立代理；清洗 `Electron/` UA；支持首次人工接管登录与登录态持久化 | 2 个账号同开登录不同 TikTok 账户，Cookie/Storage 完全隔离，重启免重新登录 | T1.2 |
| **T2.2** | 浏览器工程护栏（借鉴 Orca） | ① 代理下强制 WebRTC `disable_non_proxied_udp`（休眠/唤醒重校验）；② 引用计数式 `acquireElectronDebugger` 按需 CDP 租约（用完即 detach）；③ 后台分区空闲内存回收与最大活跃数限制；④ 如需带鉴权 SOCKS5，加轻量本地转发 Sidecar | WebRTC 泄漏检测通过；CDP 执行完自动 detach；开 5 个分区后台自动挂起回收内存 | T2.1 |
| **T2.3** | 护栏引擎（Tool 层硬拦截） | 在 Tool 调用入口强制校验：① Agent 角色权限矩阵；② 账号当前阶段能力开关（如 `Warmup` 禁用挂车）；③ 项目/SKU/账号三级预算熔断（80% 预警、100% 锁死）；④ 单号日发布上限与最小间隔锁；⑤ 全量写操作审计日志 | 单元测试覆盖所有越权/超预算/超频次场景，100% 拦截且落审计表 | T1.3 |
| **T2.4** | `Needs you` 审批与异常接管中心 | 统一审批状态机（发布确认 / 阶段跃迁 / 预算触顶 / 验证码与 2FA）；触发异常时自动冻结该账号写操作、截屏存证并推送审批卡片；人工在右栏浏览器处理完可一键续跑 | 模拟验证码/超预算可立刻停机并弹窗，人工确认后任务从断点继续 | T2.2, T2.3 |

---

## M3：Agent 编排引擎、Skill 体系与 `4A-creative-team` 能力接入（MVP 第 5–7 周）

> **目标**：把「竞品拆解 → 两档复刻 → 剪映草稿双导出 → 双层合规审片」整条内容生产能力作为标准 Agent + Skill + Tool 跑通。

| ID | 任务 | 关键产出 / 动作 | 验收标准 | 依赖 |
|---|---|---|---|---|
| **T3.1** | 任务 DAG 引擎与 Tool 注册表 | 实现持久化任务队列（断电重启续跑、退避重试最多 2 次 + 切备用模型、按账号通道串行锁）；实现 Tool 注册表（Schema、风险等级、成本预估函数） | 任务执行中断后重启可从原步骤游标恢复，无重复扣费 | T1.3, T2.3 |
| **T3.2** | Coordinator 主协调 Agent + `conductor` 协议 | 实现主协调 Agent：读项目目标 + 账号阶段 + `MEMORY.md` → 拆 DAG → 成本预估 → 派单；落地 `4A-creative-team` 的 `conductor` 协议（阶段结束压缩 Context，异常按需加载诊断） | 输入自然语言目标（如场景 A），自动为不同阶段账号拆出不同类型子任务 | T3.1 |
| **T3.3** | 9 个内置 Markdown Skill 落地 | 按统一 Frontmatter 与结构编写并加载 9 个 Skill：`platform-tiktok`、`platform-youtube-shorts`、`category-apparel-footwear`、`category-toy`、`research-competitor-teardown`、`replication-fast-clone`、`export-jianying-draft`、`stage-warmup`、`stage-conversion`；支持用户新增自有 `FACTORY_PLAYBOOK.md` | 修改 Skill 文件无需重启代码即可生效，变更可追溯版本 | T3.2 |
| **T3.4** | Research Agent + 两档爆款拆解（复用 `4A`） | 迁移/封装 `4A-creative-team` 抽帧与证据分析脚本；实现 **Fast Clone**（默认：抽帧 + Whisper + 钩子/节奏/槽位）与 **Pro Clone**（S 级：多维导演分析 + 运动宫格）；输出标准分镜蓝图 + `visual_lock.json` + SKU S/A/B 分级 | 输入 1 条竞品视频，3 分钟内产出可执行分镜蓝图与 `visual_lock.json`（Fast 模式） | T3.1, T3.3 |
| **T3.5** | Creative Agent + 复刻与剪映双导出（复用 `4A`） | 迁移 `4A-creative-team` 多模型适配器（MiniMax / ComfyUI / Runway / TTS）与 `replication_video_planner` 模型物理约束守门；新增 **`factory_footage_slot` 实拍优先槽位替换**（禁复用竞品帧）+ 防同质多变体派生；接入 `generate_capcut_draft.py` 实现 **剪映草稿 + FFmpeg 双导出** | 给定蓝图 + 3 段工厂实拍，一次输出 3 条差异化 mp4 + 3 份可在剪映正常打开的草稿 | T3.4 |
| **T3.6** | Compliance Agent（双层审片门控） | 借鉴 `kill-boring` 实现两层门控：① 确定性初筛（同账号 30 天 + 跨账号 + 竞品样本音视频哈希查重、违禁词库、AI 标注字段）；② VLM 终审（商品一致性、无低质重复、无夸大/侵权、YouTube 非儿童向、前 3 秒钩子质量）；不通过则打回 Creative 局部重试或降级 | 5 项违规测试样本 100% 拦截；通过后才允许进入待发布池 | T3.5 |

---

## M4：双渠道执行、数据回收与复盘闭环（MVP 第 7–8 周）

> **目标**：打通 TikTok 与 YouTube Shorts 的安全发布、定时数据回收、真实净贡献归因与阶段跃迁。

| ID | 任务 | 关键产出 / 动作 | 验收标准 | 依赖 |
|---|---|---|---|---|
| **T4.1** | TikTok Channel Operator | 确定性 CDP 脚本优先 + VLM 兜底：进 TikTok Studio → 上传成片 → 填多语言文案标签 → 挂小黄车（仅限允许挂车阶段）→ 勾 AI 标注 → 暂停发 `Needs you` 人工点确认发布；断电重启前先核对后台是否已发防重复；定时抓取播放/完播/点击/GMV | 完整跑通预填与人工确认发布；重复触发同一任务不产生重复视频 | T2.4, T3.6 |
| **T4.2** | YouTube Shorts Channel Operator | 接入 **YouTube Data API v3**（合规上传 + 拉取播放/订阅/YPP 进度）；实现每日配额计数护栏；Studio 半自动挂 Shopee/Lazada/Shopify 商品标签；Warmup 阶段支持关联长视频导流 | 成功通过 API 上传 Shorts 并回写视频 ID 与次日数据；配额耗尽自动排队不报错 | T2.4, T3.6 |
| **T4.3** | Growth Analyst Agent & 归因/跃迁 | 落地归因计算（单素材净贡献 = GMV × 毛利率 − 制作成本 − 投流花费；分开统计自然流与 GMV Max；计算达人佣金节省额）；产出高潜素材榜与投流建议单；检测到粉丝/播放达标自动发 `Needs you` 阶段跃迁卡片；复盘写回 `MEMORY.md` | 给定模拟/真实回流数据，账本核算准确；达标后自动触发阶段切换审批卡 | T4.1, T4.2 |

---

## M5：去极客化三栏 UI、批注回流与打包验收（MVP 第 9–10 周）

> **目标**：面向非技术工厂运营交付“双击即用”的桌面端体验。

| ID | 任务 | 关键产出 / 动作 | 验收标准 | 依赖 |
|---|---|---|---|---|
| **T5.1** | 三栏主工作台 UI | **左栏**：项目树 → SKU 分级与账号轨道（平台/阶段/进度条/状态灯/预算与配额余量）；**中栏**：Coordinator 对话流 + 任务树卡片 + `Needs you` 内联审批卡；**右栏**：随选中对象动态切换（视频审阅 / 实时账号浏览器 / 数据与高潜榜） | 运营 10 分钟内可独立完成建项目、派任务、审片、确认发布 | T3.2, T4.3 |
| **T5.2** | 时间轴批注回流 + 一键打开剪映 | 右栏视频播放器支持在某一秒画面或某句脚本打批注，点击发送回传给 Creative Agent 仅重做该槽位并重合成；提供「一键在剪映中打开草稿」按钮 | 局部返工只重跑对应 shot，不重复消耗整条视频生成费 | T3.5, T5.1 |
| **T5.3** | 首启向导与自动更新 | 4 步首启向导（登录/充值或填 Key → 选本地素材目录 → 建首个项目 → 添加首个账号并人工登录）；接入 `electron-updater` 自动更新与崩溃日志上报 | 非技术运营在干净 Windows/macOS 机器上双击安装并跑通首启，全程无命令行 | T5.1 |
| **T5.4** | 端到端联调与试点验收 | 跑通断电续跑、三级预算熔断、超频次拦截、双平台发布幂等、验证码人工接管 5 大高危用例；交付 Phase 0 试点工厂实测验收 | 违规/封号 = 0；单条合格素材成本低于试点基线；至少 1 个账号完成 Warmup → Selling | T5.2, T5.3 |

---

## 关键路径与并行建议（2–3 人小团队）

- **并行线 A（Electron 底座 + 浏览器 + UI）**：`T1.1 → T1.2 → T2.1 → T2.2 → T4.1/T4.2 → T5.1/T5.2/T5.3`
- **并行线 B（Agent 编排 + `4A` 复刻引擎迁移 + 护栏）**：`T1.3/T1.4 → T2.3/T2.4 → T3.1/T3.2/T3.3 → T3.4/T3.5/T3.6 → T4.3`
- **最大风险前置**：`T0.3`（试点跑通转化）与 `T0.4`（Electron 风控实测）必须在投入 M1–M5 全量开发前拿到明确绿灯。
