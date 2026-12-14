# Spec：项目配置与文件资源管理

> 版本 v0.2 · 2026-12-14 · 状态：设计稿。四条方向 Bear 已定（第 12 节标「已定」），其余条目待审阅，尚未实施
> 承接：[管家上下文与记忆、Agent 会话标题、项目目录 v0.3](spec-管家记忆与项目目录.md)（第 9 节项目目录、9.4 留给另起设计的三样、第 12 节第 6、7、10–14 条）· [Bot spec v0.4](spec-项目Bot.md) · [实施文档：UI 布局重构](实施文档-UI布局重构-Orca骨架与ZCode视觉.md)（右栏的页签）
> 调研依据：Orca 源码（本机克隆 `C:\Users\gold3\Code\orca` @ `52d6215c`）、ZCode 安装包（`resources/app.asar` 和 `resources/glm/zcode.cjs`，2026-12-07 构建）、Claude Code 的 worktree 文档、其它产品的网页调研。出处见附录 A；读代码核对、实测和未测项见附录 B。
> 文中的「现状」按 2026-12-14 的代码核对：`feat/ui-orca-zcode-layout` @ `ff5ac82`。承接的那份设计稿按工作区里的 v0.3 读，当时还没有提交。
> 第 0 节是结论，第 12 节是需要 Bear 决定的事。v0.2 相对 v0.1 改了什么，逐条列在附录 C。

## 0. 一页结论

现在有三处缺口：

1. **项目建完之后改不了。** 名称、市场、类目、预算只在新建时填一次，之后没有改的入口，也没有归档和删除。
2. **文件分散在各处，数据库里记的是绝对路径。** 素材和竞品视频登记的是原来的位置；抽帧、成片、日志在数据目录。文件一挪，只有一个地方会发现，没有修复的入口。
3. **Agent 写了什么，CEO 看不到、退不回。** Agent 会话在项目目录里工作（v0.3 定的），写文件不再逐条批准（本稿第 12 节第 2 条已定），但界面上没有任何地方列出改了什么，更没有撤销。

本稿承接 v0.3 的第 9 节，把项目配置和文件资源补齐。原则是：**项目目录属于 CEO；数据库记事实，文件留在磁盘上；写入放开之后，安全网是 git——每轮开始留一份快照，每轮结束看得到 diff，改坏了能退回；应用登记过的文件应用负责，没登记的不碰。**

| 部分 | 做法 | 向谁学 |
|---|---|---|
| 项目设置 | 右栏的「管家配置」扩成「项目设置」：基本信息、项目目录在前面，管家的设置跟在后面。建完能改 | ZCode 的项目管理 |
| 项目目录 | 沿用 v0.3 第 9 节。本稿补：哪些目录不收、两个项目不能共用一个目录、目录丢了怎么表现、git 仓库的初始化按钮 | Orca、ZCode |
| Agent 的写入 | 放开（已定）：Codex 由沙箱限制在项目目录内，DSH 和 MiniMax Code 不再逐条询问。安全网是快照和撤销 | Claude Code 的沙箱边界 |
| 导入素材 | 沿用 v0.3 第 12 节第 7 条（拷贝到 `assets/`，可取消）。本稿定文件名、留档和拷贝失败时的做法 | — |
| 文件和数据库 | 浏览文件只保留素材与资料库（已定，不加文件树）。路径断了标「源文件缺失」，加一个「重新定位」 | 现状的 `missing_source` |
| 每轮的变更 | 每轮开始给项目目录拍一份 git 快照；每轮结束，对话里一行「本轮变更 N 个文件」，可展开看每个文件的 diff，可撤销本轮的文件改动（已定：git diff 必须有） | Orca 的检查点与回退、ZCode 的改动汇总与撤销 |
| git worktree | Agent 会话可选「在独立副本里运行」，默认关（已定）。创建、护栏、合并回项目目录照 Orca 的做法，砍掉 PR 和归档 | Orca 的 worktree 流程 |

## 1. 范围

### 1.1 目标

| # | 目标 |
|---|---|
| 1 | 项目建完之后能改：名称、市场、类目、预算、目录 |
| 2 | Agent 会话能写项目目录，Codex 也一样，写入范围限于项目目录 |
| 3 | 每一轮 Agent 会话之后，看得到项目目录里改了什么（diff），改坏了能退回 |
| 4 | 需要隔离时，一个 Agent 会话可以整个在一个独立的 git worktree 里跑，做完合回项目目录 |
| 5 | 文件被挪走或删掉之后，应用指得出来、接得回去 |
| 6 | 数据目录里的东西有数：哪些是应用写的，哪些能清 |

### 1.2 非目标

- 文件树。浏览文件只有素材与资料库（已定）。
- 执行任务（调研、创意、合规）的输出目录迁进项目目录，和它们的审批方式（沿用现状）。
- 文件的在线编辑、拖动移动、多选、内容搜索、把文件拖进对话。
- 对话本身的回退（Orca、ZCode 都能连消息一起回退；本稿只回退文件）。
- worktree 的休眠、归档与恢复、按第一条消息改分支名、初始化脚本、被忽略文件的拷贝清单、共享目录、PR 流程、多仓库、嵌套、端口面板。都记在 8.7，等有真实需要再做。
- 删除项目、归档项目、项目的导出与备份。
- v0.3 已经定了的不改：Agent 会话直接在项目目录里工作、指路写在消息里而不写 `AGENTS.md`、不在项目目录下建每个会话一个的子目录。

### 1.3 与 v0.3 的分工

| v0.3 | 本稿 |
|---|---|
| 9.1 创建时选目录 | 沿用。补目录规则和 git 初始化（5.1） |
| 9.2 目录里有什么、Agent 在哪里工作 | 沿用。写权限的放开和细则在这里（5.6） |
| 9.3 设置里一行项目目录、目录丢失 | 并入「项目设置」页签；目录丢失的处理展开成 5.4 |
| 9.4 留给另起设计的三样 | 每轮的变更（第 7 节）和 worktree（第 8 节）在本稿设计；文件树按已定的决定不做 |
| 第 12 节第 13 条 Codex 只读 | 推翻：放开写权限（第 12 节第 2 条已定） |
| 8.4 新会话的指路 | 加一句写入约定（5.6） |
| 10.1 的 `work_dir` | 沿用；开 worktree 时记的是副本的路径 |

## 2. 现状（2026-12-14，按代码核对）

### 2.1 项目建完之后改不了

- 新建对话框只有四项：名称、目标市场（默认 US）、日预算（默认填 100）、核心类目。月预算按日预算 × 30 算出来，没有单独填的地方（`src/renderer/src/components/shell/CreateEntityModal.tsx`）。
- 项目的接口只有列出和创建（`PROJECTS_LIST`、`PROJECTS_CREATE`）。`Project.status` 有 `active` 和 `archived` 两个值，但只写过 `active`。没有改、归档、删除。
- 建完之后还能按项目改的，只有管家的介绍、主 Agent 和执行 Agent 的绑定，在右栏的「管家配置」里。
- 目录的两个字段 `assetRootDir`、`memoryPath` 的含义随传不传而变（v0.3 的 2.4）。
- 数据目录固定是 `<用户数据目录>/ade-data`，界面上没有改它的地方，也没有打开它的入口。

### 2.2 文件都在哪

| 东西 | 位置 | 谁写 | 数据库怎么记 | 清理 |
|---|---|---|---|---|
| 导入的素材（实拍、商品图） | 原地不动 | CEO | `assets.file_path`（绝对路径）、`sha256` | 无 |
| 竞品视频 | 原地不动 | CEO | `benchmarks.source_url`，字段名叫 URL，存的是本地路径 | 无 |
| 竞品抽帧 | `<数据目录>/benchmarks/<竞品id>/keyframes/` | 应用 | 分镜里的 `keyframePath` | 再次抽帧前清掉旧的帧 |
| 生成的成片、剪映草稿 | `<数据目录>/replications/<竞品id>/v<版本>_<标记>/` | 应用 | `assets.file_path`，带版本号和输入哈希 | 无 |
| Agent 会话的日志 | `<数据目录>/agent-sessions/<会话id>/session.log` | 应用 | 不记 | 删除会话时删 |
| 管家调用和任务执行的日志、结构化输出 | `<数据目录>/runs/<id>/` 下的 `run.log`、`output.json`、`schema.json` | 应用 | 输出的内容入库，文件留着 | 无 |
| `MEMORY.md`、`assets/` | `<数据目录>/projects/<项目id>/` | 应用 | 不记 | 无 |

审批记录里有一列 `screenshot_path`，「待你处理」面板会读它并显示「含截图」，但现在没有代码往里写。

真实库上只数了条数和大小（附录 B）：`runs/` 有 7 个目录、14 个文件，一共 1 MB；`agent-sessions/` 和 `projects/` 各 1 MB；`benchmarks/` 和 `replications/` 还没有，整条生产链没有在真实库上跑过。现在谈不上占空间，但除了会话目录和重新抽帧，没有任何清理，只会涨。

### 2.3 界面上怎么看文件

- 「素材与资料库」是主画布的一个全局视图，按数据库里的记录列，不按磁盘。页签是全部、工厂实拍、商品图、竞品与分镜蓝图、成片与剪映草稿；可以按项目筛选和搜索；每一行有核验状态（已核验、待核验、源文件缺失、不可播放），可以在资源管理器中显示。
- 右栏「选品与资产」里关于文件只有一行「已导入 N 个素材 · M 份竞品蓝图」和一个跳到素材库的按钮。
- 蓝图微调里，生成的产物有「打开剪映草稿目录」和打开成片所在位置两个按钮。
- 没有按目录看的文件树。右栏现在是三个页签：浏览器、选品与资产、管家配置；有竞品蓝图时多一个蓝图微调。
- 选择文件的对话框只能选文件，不能选目录。

### 2.4 路径写死在三个地方

- `assets.file_path`、`benchmarks.source_url`、分镜里的 `keyframePath` 和 `boundAssetPath`。都是绝对路径，文件一挪就断。
- 现在只有一个地方发现断了：读任务的产物列表时文件读不到，就标成「源文件缺失」（`listTaskArtifacts`）。发现之后没有修复的入口。
- 竞品视频丢了没有提示。任务执行时跳过这条竞品，换一条源文件还在的（`src/utility/executor/task-executor.ts`）。

### 2.5 Agent 与文件

- **Agent 会话**现在的工作目录是 `<数据目录>/agent-sessions/<会话id>`，里面只有日志。v0.3 第 9 节把它改成项目目录。
- **写权限**各家不同。Codex 的会话固定是只读沙箱，代码注释写明只服务不需要工具的回合（`src/utility/agent-session/codex-app-server-session.ts`）。DSH 和 MiniMax Code 的会话，每个权限请求弹一张卡等 CEO 批准；**管家的会话不传审批函数，权限请求一律取消**（`src/utility/agent-session/service.ts`），所以管家今天完全不碰工具。
- **权限请求里没有路径。** ACP 的 `session/request_permission` 只带会话 id、工具调用的标题和 id、一组选项（`src/utility/runtime/dsh-acp-client.ts`）。应用没法按「写在项目目录里」过滤，只能整单放行或整单拒绝。
- **执行任务**（调研、创意、合规）用一次性的 CLI，工作目录是 `runs/<运行id>`，靠 `--add-dir` 把素材所在的目录加进来。Agent 的回答写进 `output.json`，应用读出来入库。
- **应用今天完全不依赖 git**：源码里没有任何 git 调用，依赖里也没有 git 库。本机装了 git 2.51（附录 B）。

### 2.6 安全边界

- 图片、视频、音频的预览走 `ade-media://`：只放行 11 种扩展名，路径必须在允许列表里。允许列表的根只有数据目录，其余是 CEO 亲手选过的文件（`src/main/media-protocol.ts`）。项目目录在数据目录之外时，里面的图片和视频预览不出来。
- 「打开」和「在资源管理器中显示」走 `shell.openPath`：必须是绝对路径；在文件夹中显示不设限；直接打开时拦住 24 种可执行或脚本的扩展名。

## 3. 调研结论

### 3.1 Orca：每轮之前留快照，改动分三层给人看

- **快照（检查点）每轮都做，无条件做**：凡是能回退的 Agent（Claude、Codex、ACP），在把你的消息发出去之前，先给工作目录拍一份 git 快照。干净时直接记 `HEAD` 的树；脏时用一份**私有的临时 index**（`GIT_INDEX_FILE` 指到 `.git/orca-checkpoint-index-<uuid>`，对象先进隔离目录）把全部文件打包成一个 commit（`git commit-tree`），钉在 `refs/orca/checkpoints/<会话哈希>/turn-<轮次哈希>` 下。**全程不碰用户的分支、HEAD、index 和工作区。** 未跟踪的文件算进去，被忽略的不算；工作目录本身在被忽略的目录里时退化为只记已跟踪文件。
- **不挡正事**：预算 5 秒，超时两次就冷却 5 分钟不再拍；git 不在或目录不是 git 仓库时记一个「缺失」状态，消息照发。没有仓库时**不替用户 `git init`**（技能文档原话 "never git init a user's folder"）。
- **每会话最多留 30 份**（总共 50 行），记在 SQLite（哪一轮、哪个 ref、什么状态），多余的自动清，删除会话连 ref 一起删。
- **回退锚在你发的消息上**：勾选「同时回退文件」。恢复用私有 index 做 `git restore`，动每一个文件之前先把现状逐字节备份，失败时按备份原样退回；快照之后新出现的未跟踪文件也收进备份再删。对话里那条消息之后的记录一起回退。
- **每轮的改动汇总不是从 git 来的**，是从 Agent 的工具调用流（Edit、Write、apply_patch）拼的，单轮最多列 20 个文件。**对比视图才是真 git diff**：未提交的（暂存、未暂存、未跟踪）加和基准分支的比较；图片可以对比，二进制显示「二进制文件已变更」，单侧读取上限 10 MB，1 万行以上的 diff 不自动加载。
- git 状态是应用自己轮询加文件监听得来的，不是 Agent 上报的。
- **Orca 自己的东西不进工作区**：附件和草稿放在应用数据目录；写进工作目录的只有给各家 Agent 的指路文件。工作区的显示名、评论、置顶都存在应用配置里。

### 3.2 ZCode：改动汇总在对话里，撤销前先核对

- 每一轮下面一行改动汇总：改了几个文件，可展开，能打开对比、能「撤销」；会话还在运行或有请求没答完时撤销按钮锁定。
- **撤销前重新核对每个文件现在的内容**：被外部改过的、快照缺失或读不出的、用 shell 命令改的，都列出来不能退；只要有不安全的，**一个文件都不写**。另一个确认文案写明「ZCode 写之前会再核对当前内容；如果别的进程改过文件，就不会写」。
- 项目是一组文件夹，第一次用先问「信任」；文件夹丢了条目保留并标「文件夹缺失」；删除项目不碰磁盘。worktree 是输入框里的可选开关，默认不开。

### 3.3 Orca 的 worktree 流程

- **入口不在聊天框**：侧栏右键「Parent & Children → New Child Worktree…」，或在新建对话框里选「嵌套在……下面」；对话内分叉永远留在同一个 worktree。基准分支默认取仓库的基准分支，不是父分支的 HEAD。
- **创建是后台任务**：对话框关掉就开始建，界面显示阶段（准备工作区 → 取基准分支 → 建 worktree → 检出文件 N%）和取消；聊天场景立刻开一个占位页，检出完成前消息先排队。失败就地显示，可重试。
- **一个 worktree 容多个会话**（终端、聊天都绑在上面），删除时停掉全部进程，停不干净（10 秒）就拒绝删除，除非强制。归档是删检出、留分支和元数据，可恢复；会话的记录不在删除范围里。
- **分支名** = 前缀 + 净化的名字（前缀可设为 git 用户名或自定义）；第一条消息开工后自动改成语义化短名，只改分支和显示名——**改文件夹名在所有平台都被关掉了**，Windows 的 cwd 锁是明说的原因。
- **没有「合并回基准」这个动作**：回路是和基准分支比 diff → rebase 或 fast-forward → 开 PR → `gh` 合并 → 清理扫描（已合并、无改动、不活跃；被脏文件、未推送提交、活会话挡住）。本地没有 apply/copy，也没有「把未提交改动搬到另一个 worktree」。
- **护栏**：分支已被别处检出、删除遇未提交改动（给 Force Delete）、git 锁住（提示 `git worktree unlock`）、删除失败的残留显示红色角标、prunable 的进清理页。
- **环境一致**：`.worktreeinclude` 只拷被 git 忽略的文件（预算 2 GB、5 万项）；`orca.yaml` 的共享目录用 junction/symlink；初始化脚本第一次跑要过信任弹窗。端口是 30 秒后台扫描，不为 worktree 分配端口。
- 对非专家的说明文案：「Orca 是 worktree 原生的。不是在一个检出里分支和暂存，而是每个任务都有自己的仓库磁盘副本。这就是并行的 Agent 不会互相踩文件的原因。」

### 3.4 Claude Code 和 worktree 类的产品

- **Claude Code**（文档本助手打开核对过）：`claude --worktree <名字>` 在仓库根的 `.claude/worktrees/<名字>/` 下建一个检出，分支叫 `worktree-<名字>`。它会拦住指向主检出的编辑和 git 命令。干净的 worktree 在退出时自动删，旧的按 `cleanupPeriodDays` 清扫。全新检出里依赖要重装，被忽略的文件不在，所以它做了 `.worktreeinclude`，只拷贝被 git 忽略的小文件。
- **Cursor、Vibe Kanban、Claude Squad、Conductor**：基本单元都是「一个检出、一个分支、一个会话」，生命周期都是创建、看 diff、合并或开 PR、归档、清理。这几条来自调研助手读的官方文档和 README，没有逐条复核（附录 B）。

### 3.5 取与不取

| 做法 | 谁这样做 | 取不取 | 理由 |
|---|---|---|---|
| 每轮开始无条件拍快照，私有 index，不碰用户分支 | Orca | 取 | 写入放开之后的安全网 |
| 预算和冷却（5 秒、两次超时冷却 5 分钟），失败不挡发送 | Orca | 取，预算放宽到 10 秒 | 项目目录常有视频 |
| 每会话 30 份、多余的清、删会话连 ref 删 | Orca | 取 | 不清理 refs 会把用户的仓库撑大 |
| 撤销前重新核对，有不安全的一个都不写 | ZCode | 取 | 比 Orca 的「逐文件备份、失败再退」更简单，也更稳 |
| 每轮改动汇总 | Orca、ZCode | 取，改成从 git 快照对比得出 | tk-money 看不到各家 Agent 的工具调用流 |
| diff 视图的限额（20 个文件、10 MB、1 万行不自动加载） | Orca | 取 | 现成的数字 |
| 非指数目、二进制、图片对比的处理 | Orca | 取 | 同上 |
| 不替用户的目录 `git init` | Orca | 取，加一个手动的初始化按钮 | 不动用户的目录，但要知道 git 的好 |
| worktree 从对话开子副本（Orca 是侧栏右键） | Orca | 改：tk-money 在会话的选择器里开 | tk-money 没有侧栏的 worktree 列表 |
| 一个 worktree 容多个会话 | Orca | 不取：一个会话一个副本 | 简单，够用 |
| 归档与恢复、休眠、按第一条消息改分支名、初始化脚本、`.worktreeinclude` 拷贝、共享目录、PR、端口面板 | Orca | 这一稿不取（8.7） | 没有真实需要之前都是负担 |
| 信任文件夹 | ZCode | 换成创建时的一句话说明 | 目录是 CEO 自己选的 |
| 文件树放在右栏 | Orca | 不取（已定） | 浏览文件只保留素材与资料库 |
| 文件拖进对话 | Orca | 不做 | 输入框现在的附件是登记过的素材 |
| worktree 做成默认 | Orca | 不取（已定）：可选，默认关 | tk-money 的项目多数不是代码仓库 |

## 4. 原则与目录布局

五条原则：

1. **项目目录属于 CEO。** 应用只写 4.1 表里的东西，写之前说好；绝不替它 `git init`，除非 CEO 点了初始化按钮。
2. **数据库记事实，文件在磁盘上。** 两者之间是路径，路径会断。断了要看得出来、接得回去。
3. **应用登记过的文件，应用负责。** 应用不挪它、不改它，除非 CEO 让它改。没登记的文件，应用只列目录，点了预览才读，不删。
4. **应用生成的成片只增不改。** 新版本写新目录，旧版本不动（现状）。
5. **改动要可追溯。** Agent 会话的每一轮开始都有快照，结束都有变更行；放开的写权限靠它兜底。

### 4.1 项目目录里有什么

```
项目目录/
├── MEMORY.md      项目记忆的导出
├── assets/        导入素材时勾选「拷贝到项目目录」，应用写在这里
└── 其余的文件     Agent 会话写出的，或 CEO 自己放的
```

| 路径 | 谁写 | 应用的态度 |
|---|---|---|
| `MEMORY.md` | 应用（v0.3 第 6 节） | 记忆或基本信息变了就重写，不删。素材库详情里标「由应用维护」 |
| `assets/<年-月>/<原文件名>` | 应用，导入素材时 | 登记过的文件，按原则 3 处理（6.3） |
| `.git/` | CEO 点「初始化 git 仓库」后由应用建一次；之后是 git 自己的 | 快照和 diff 都放在里面。不列在素材库和资源管理器提示里 |
| 其余 | Agent 会话（写入已放开，5.6）或 CEO | 只列目录，点了预览才读，不删 |

- 不写 `AGENTS.md`，不建每个会话一个的子目录（v0.3 的 9.2）。
- 日志、结构化输出、生成的成片留在数据目录（6.4）。
- worktree 的检出不在项目目录里，在数据目录的 `worktrees/` 下（8.3）。

## 5. 项目配置

### 5.1 新建项目

沿用 v0.3 的 9.1：对话框多一项「项目目录」，可选；不选就用数据目录下的默认位置；选目录就是授权，对话框里写明「Agent 会话会在这个目录里工作」；创建前验证是绝对路径并且可写。本稿补：

- **目录里已经有东西时**，提示里列出应用会写的东西，就是 4.1 的表，不再只是「会新增 `MEMORY.md`」。
- **四个位置不收**：盘符根或文件系统根目录、用户主目录、系统目录（Windows、`/usr`）、程序目录（`Program Files`）。提示「请选一个专门放这个项目的文件夹」。理由是 Agent 会话要在这个目录里工作。
- **两个项目不能指向同一个目录。** 输入时查一遍，重复就拦下，并指出是哪个项目在用。一个项目的目录在另一个项目的目录里面或外面，不拦。
- **从这一步起统一两个字段的含义**（v0.3 的 9.1）：项目目录是 `memoryPath` 所在的目录，`assetRootDir` 是它下面的 `assets/`。

### 5.2 项目设置

右栏的「管家配置」改名为「项目设置」。v0.3 里说的「Bot 设置面板加一行项目目录」「加一节记忆」，都在这个页签里。内容从上到下：

| 节 | 内容 | 来源 |
|---|---|---|
| 基本信息 | 名称、目标市场、核心类目、日预算。月预算仍按日预算 × 30 算 | 新增 |
| 项目目录 | 路径，「打开」，「更换」；git 仓库的状态和「初始化 git 仓库」按钮（5.7）。目录不在时标红（5.4） | v0.3 的 9.3 |
| Agent 写入 | 一句话说明现状（5.6）和「允许 Agent 直接写入」开关 | 新增 |
| 管家的介绍 | 名字、定位、工作方式说明 | 现状 |
| 记忆 | 项目记忆的增、改、删 | v0.3 的 6.5 |
| 主 Agent | 本项目自设 | 现状 |
| 执行 Agent | 全局共用，只读 | 现状 |

- 基本信息改了直接生效，不弹确认。写一条审计日志。
- 名称改了，`MEMORY.md` 的标题在下次生成时跟着改。
- 页签的名字、「打开」按钮的提示，和别处提到这个模块的文案保持一致，都写在 `src/renderer/src/lib/workspace-views.ts`。
- 左栏管家一行上的齿轮不动，点了打开这个页签。
- 不另开页签的理由：右栏现在最多四个页签；基本信息、目录、管家都是「这个项目的设置」，放在一起找起来最快。

### 5.3 更换目录

- 点「更换」打开目录选择框，验证和创建时一样。**不搬文件**（v0.3）：旧目录里的东西留在原处，登记过的素材路径不变。
- 换了之后：`MEMORY.md` 在新目录里重新生成，旧的留着不删。之后新建的 Agent 会话在新目录里工作，已有的会话仍在自己的 `work_dir` 里续接（v0.3 的 10.1）。
- 确认框里把这三件事写明，外加第四件：git 快照留在旧仓库里，新目录要点「初始化 git 仓库」才重新开始记。

### 5.4 目录丢了

三个时点检查：启动之后、打开「项目设置」时、Agent 会话启动之前。

| 时点 | 目录不在时的表现 |
|---|---|
| 启动之后 | 状态栏一条「项目「X」的目录找不到了」，点开直达「项目设置」 |
| 打开「项目设置」 | 那一行标红，「打开」变灰，保留「更换」 |
| Agent 会话启动之前 | 这条消息不发送。对话里一条红色的提示「项目目录不存在：<路径>」，旁边一个「去设置」。不悄悄新建目录，也不换到别的目录 |

- 素材库照常显示，图片预览不出来。数据库里的东西不受影响。
- 目录又出现了（比如移动硬盘插回来），下一次检查时自动恢复，不用点任何东西。

### 5.5 导入素材

沿用 v0.3 第 12 节第 7 条：导入的对话框里勾选「同时拷贝一份到项目目录」，默认勾上。本稿定细则：

- **存放**：`assets/<年-月>/<原文件名>`。重名不覆盖，后面加 `-2`、`-3`。同一次导入里校验值相同的文件只拷一份。
- **留档**：登记的路径是副本；原来的路径记在这条素材的 `metadataJson` 里（`sourcePath`），素材库的详情里显示。
- **记住选择**：勾不勾记在本机，下一次默认沿用。不进项目配置。
- **拷贝失败**（空间不够、路径太长）：这一条退回「只登记原路径」，导入结果里写明，不影响其余的文件。
- **竞品视频不拷贝**：拆解用的抽帧已经在数据目录里，原视频只在任务执行时还会再读。
- 项目目录不存在时，勾选框变灰并注明原因，这一次只登记原路径。

### 5.6 Agent 的写入（已定：放开，仅项目目录内）

- **Codex**：`thread/start` 的 `sandbox` 从 `read-only` 改成 `workspace-write`。工作目录就是项目目录（开 worktree 时是副本目录），可写范围就是它，目录外的写入被沙箱直接拒绝。`approvalPolicy` 保持 `never`，不弹审批。这几个参数名在本机的 Codex 0.175.0 上核对过（附录 B）。
- **DSH 和 MiniMax Code**：会话服务不再把权限请求交给 CEO，改为自动选择放行的选项（现在的代码是：管家会话一律取消，面板会话人工批准，`src/utility/agent-session/service.ts`）。**限制要说清楚**：权限请求里没有路径（2.5），「仅项目目录内」对这两家没有机器强制，靠的是指路里的写入约定、它们自己的写入策略和第 7 节的安全网。实现时先查这两家的启动参数里有没有沙箱或工作目录限制可用，有就设上（附录 B 列为未核实）。
- **管家也一样放开**（已定）：`surface = 'bot'` 的会话同样自动放行。管家从「只能对话」变成「能读写项目目录」——这是 v0.3 没有的变化，Bot spec 的输出约定不改，事实仍以数据库为准。
- **设置**：「项目设置」里一个开关「允许 Agent 直接写入（不再逐条询问）」，默认开（已定）。关上就回到现状：Codex 只读，ACP 两家逐条批准。开和关都只影响之后新开的原生会话。
- **指路里加一句写入约定**，接在 v0.3 的 8.4 那一行后面：「不要覆盖或删除已有的文件；新内容写新文件或新文件夹。」这是约定，不是强制。
- 一次性的任务执行（`runs/<id>`）不改：审批方式沿用现状。

### 5.7 git 仓库

- 「项目设置」的项目目录一节显示 git 状态：不是仓库 / 是仓库（当前分支、未提交改动数）/ git 未安装。
- **「初始化 git 仓库」按钮**：只在不是仓库时出现。点开一个确认框，写明「会在 <目录> 里运行 `git init`，并写一份 `.gitignore`（忽略 `assets/`、`node_modules/`）」。确认才执行。已有的 `.gitignore` 不动，只往里补缺的行。
- **为什么要有仓库**：第 7 节的快照、diff 和撤销都依赖它。不是仓库时第 7 节降级运行（7.5）。
- git 未安装：按钮换成一条提示「未检测到 git，变更记录和撤销不可用」，不拦别的功能。

## 6. 文件与数据库

### 6.1 一个入口：素材与资料库

- 浏览文件只有素材与资料库（已定）。它按数据库里的记录列：品类、项目、关键词、核验状态；文件树不做。
- 「Agent 写了什么」的查看入口是对话里的每轮变更行和 diff（第 7 节），不是文件树。
- 素材行上加「查看本轮变更」：这条素材如果出现在某一轮的变更里，从素材库跳到那一轮的展开。这一项做在素材库详情里，不新开视图。

### 6.2 路径断了

- 读素材时文件不在：状态是「源文件缺失」（素材库已有这个状态）。
- **重新定位**：点开文件选择框，选到新的位置。先重新算校验值。和原来一样的，状态回到原来的；不一样的，提示「这和原来登记的不是同一个文件」，CEO 仍然选择替换时，状态记成「待核验」。
- 适用范围只有 `assets.file_path`。竞品视频和分镜里的关键帧这一稿不做：竞品视频丢了按现状换一条，关键帧可以重新抽帧。

### 6.3 登记过的文件

- 素材库里登记的文件，应用不挪、不改名、不删（原则 3）。要整理，CEO 在资源管理器里做；删完素材库会标「源文件缺失」，可以重新定位（6.2）。
- `MEMORY.md` 由应用维护，手改不同步回应用（v0.3 第 12 节第 4 条）。

### 6.4 生成物留在数据目录

- 成片和剪映草稿不迁进项目目录（v0.3 的非目标）。理由有三条：每个版本的目录结构由渲染引擎定（`shots/`、`capcut_draft/`、`ffmpeg_output/`、`storyboard.json`）；它们是任务的产物，按任务和竞品登记在数据库里；搬进去会让 `replications/<竞品id>/v<版本>_…` 这一层出现在 CEO 的项目文件夹里。
- 这一稿只沿用现有的入口：任务产物卡和蓝图微调里的「打开所在位置」「打开剪映草稿目录」。
- 生成的成片不清（6.5）。

### 6.5 占用与清理

- 现状：数据目录只增不减。`runs/`、`benchmarks/`、`replications/` 没有任何清理；只有会话目录在删除会话时删，删不掉的在下次启动时补删。
- 全局设置的「诊断」旁边加一节「存储」：列出数据目录各个子目录的大小（`runs`、`agent-sessions`、`benchmarks`、`replications`、`projects`、`worktrees`），一个「打开数据目录」按钮，一个「清理日志」按钮。
- 「清理日志」删的是 30 天前的 `runs/<id>` 里的日志和结构化输出。生成的成片、抽帧、素材副本、worktree 不清。
- 不自动清。清理之前列出来有几项、共多大，确认后再删。

## 7. 每轮的变更（已定：git diff 必须有）

### 7.1 快照

- **哪些会话**：Agent 会话和管家的会话，每一条消息发送之前。一次性的任务调用不拍（它们在 `runs/<id>` 里，产物入库）。
- **怎么做**：Orca 的办法（3.1）——git 仓库里用私有临时 index 把全部文件（未跟踪的算，被忽略的不算）打包成一个 commit，钉在 `refs/tk-money/checkpoints/<会话id哈希>/turn-<轮次哈希>` 下；**不碰 CEO 的分支、HEAD、index 和工作区**。目录干净时只记树，不建 commit。
- **不挡正事**：预算 10 秒（Orca 5 秒；项目目录常有视频，放宽），超时两次冷却 5 分钟；git 不在、不是仓库时记「缺失」，消息照发。快照的成败在会话事件里有一条记录，界面上不单独显示，只影响撤销能不能用。
- **保留**：每会话最多 30 份（Orca 的数字），多的从 ref 上删；删除会话连 ref 一起删，不让 CEO 的仓库里留下死引用。

### 7.2 变更行

- **怎么算**：这一轮结束时，对比本轮开始时的快照和当前磁盘（git diff，用私有 index，同 7.1）。新增、修改、删除，各文件带增删行数；二进制只报「已变更」。
- **怎么显示**：对话流里一行「本轮变更 3 个文件（+42 −7）」，可以展开：每个文件一节，文本显示统一 diff，图片左右对比（旧版本经临时文件走媒体白名单），二进制显示「二进制文件已变更」。落库为这条会话的事件，重开面板还在。没有变化时不显示这一行。
- **限额**（Orca 的数字）：一轮最多列 20 个文件，多的显示「还有 N 个」；单文件 diff 读取上限 10 MB，超过显示「文件太大，只列名字」；1 万行以上的 diff 不自动展开，点「加载」才算。
- **大文件的代价**：`assets/` 默认在 `.gitignore` 里（5.7），素材不进快照；CEO 自己放进项目目录的大文件会拖慢第一次快照，超时就按 7.1 跳过并如实标注。

### 7.3 撤销本轮的文件改动

- **入口**：变更行上的「撤销」。只回退文件，不动对话（ZCode 的做法；Orca 是连消息一起回退，那是对话层的功能，本稿不做）。
- **撤销前逐个核对**：每个文件的当前内容必须和这一轮结束时一致（ZCode 的安全检查）。对不上的（CEO 或后一轮又改过、文件读不出、快照缺失）列出来说明原因；**只要有一个不安全，一个文件都不写**。
- **怎么写**：把这一轮开始时的快照恢复到这些文件（私有 index + `git restore`，不碰分支和 HEAD）；动手之前先把现状逐字节备份，失败时按备份退回（Orca 的做法）。
- **新出现的文件**：这一轮里 Agent 新建的文件，撤销时删除；删除前也收进备份。
- 撤销在会话还在运行时不可用（ZCode：按钮锁定）。

### 7.4 变更的权威来源

变更行以 git 为准，不以 Agent 的报告为准。CEO 同一时间自己改了文件，也会出现在变更里；撤销的核对逻辑（7.3）保证这种情况不会误伤。

### 7.5 没有 git 时

- 项目目录不是 git 仓库，或 git 未安装：变更行降级为清单对比（发消息前后各列一次目录，报新增、修改、删除的文件名，没有 diff、没有撤销），行尾注明「未启用 git，无法对比和撤销」；项目设置里的初始化按钮提示一次。
- 降级的清单跳过 `.git` 和 `node_modules`，超过 2 万个文件或 5 秒没做完就放弃，写「项目目录太大，本轮没有统计」。

## 8. git worktree（已定：可选，默认关）

### 8.1 什么时候用

一个会话要长跑、要试一条高风险的思路、或者要和别的会话并行改文件时，把它整个放进一个独立的 git worktree：独立目录、独立分支，项目目录不受影响，做完合回来。日常会话不用它，默认全在项目目录里工作。

### 8.2 前提

- 项目目录是 git 仓库（5.7），git 已安装。不满足时选择器里的开关变灰并注明原因。
- 只对「Agent 会话」开放；管家的会话始终在项目目录里（管家是管全局的，不该躲在副本里）。
- **会话和 worktree 一比一**：开副本的会话终身用自己的副本，中途不换（和会话绑定 Agent 的规则一致）。

### 8.3 创建

- **入口**：会话选择器（Agent、模型旁边）加一个开关「在独立副本中运行」，默认关，只在发第一条消息前可改（之后锁定，和运行时选择器一样）。
- **动作**：第一条消息发送时创建。串行化：同一项目同时只建一个；失败就回滚（删掉刚建的目录和分支），消息不发送，对话里显示错误和「重试」。
- **位置**：`<数据目录>/worktrees/<项目id>/<分支短名>`。不在项目目录里，不进素材库。
- **分支**：`tk/<会话id 前 8 位>`。不做按第一条消息改名（Orca 有，依赖模型调用，等标题的决定一起）。
- **基准**：项目目录当前检出的分支（Orca 用仓库的基准分支，这里没有别的基准可取）。
- **进度**：实时回合块里显示阶段（准备 → 建副本 → 检出 → 开始会话），像 Orca 的清单。
- **不做**：初始化脚本、`.worktreeinclude` 式的被忽略文件拷贝、共享目录。副本里没有 `assets/` 的内容（它在忽略清单里，本就不进 git）；需要素材的会话不该开副本。这条限制写进开关的说明里。

### 8.4 在副本里工作

- 会话的工作目录是副本（`work_dir` 记它，v0.3 的 10.1）。快照、变更行、撤销（第 7 节）在副本里照常工作，副本天生是 git 仓库。
- 对话头部显示「副本 · <分支名>」，旁边的「打开」在资源管理器里开副本目录。
- 项目目录不受影响；素材库里登记的路径（多在项目目录或原位置）在副本里读不到——不是副本的错，是素材本来就不在 git 里。

### 8.5 合回项目目录

- **入口**：会话头部一个「合并回项目目录」，只在副本分支领先时可用。
- **动作**：在项目目录做一次 fast-forward 合并（副本分支是从项目目录的 HEAD 长出来的，领先时 ff 一定成立）。
- **护栏**：项目目录有未提交改动时拒绝，列出改动的文件，先处理再合；合并失败（项目目录的分支被外部动过、不再是 ff）如实报错，不强制，提示「项目目录的历史已经分叉，需要在终端里手动合并」。
- **合并后**：界面上提供「删除副本」：删目录；分支已合并，一并删。副本里有未提交改动时拒绝并列出，CEO 可选「强制删除」（改动即弃，二次确认）。

### 8.6 删除会话时

- 删除一个开着副本的会话：确认框多一项「同时删除独立副本」。勾上删目录；分支已合并就删，没合并就保留分支并写明（不丢提交）。不勾就都留着，等启动时的清扫（下一条）。
- **清扫**：启动时把 `worktrees/<项目id>/` 下没有对应会话记录的目录按 Orca 的 prunable 逻辑清掉（目录没了登记还在的、登记没了目录还在的）；有未提交改动的留下并记一条日志。

### 8.7 这一稿不做的（等真实需要）

归档与恢复、休眠、按第一条消息改分支名、初始化脚本和信任弹窗、`.worktreeinclude` 拷贝、共享目录、PR（`gh`）、冲突预览、rebase/cherry-pick、一个副本多个会话、嵌套、端口面板、worktree 列表侧栏、状态色和评论。这些都是 Orca 为重度并行配的；tk-money 的并行单元是会话，一比一够用。

## 9. 数据与接口

### 9.1 数据

- 表不加列。快照不是新表：会话事件加两种类型——`checkpoint`（这一轮开始时的 ref 和状态）和 `files`（这一轮的变更汇总），`payload_json` 里各存所需字段。随会话级联删除；ref 的清理在删除会话的逻辑里做（7.1）。
- 项目的目录沿用 v0.3 的 10.2：`Project.projectDir` 由 `memoryPath` 算出来。
- 素材的 `metadataJson` 里多一个 `sourcePath`（5.5）。不改结构。
- v0.3 的 `agent_sessions.work_dir` 沿用；开副本的会话记副本路径。

### 9.2 类型（`src/shared/contracts.ts`）

- `Project`、`CreateProjectInput`：v0.3 已列的 `projectDir`。
- `UpdateProjectInput`：`projectId`，加 `name`、`market`、`category`、`budgetDailyUsd` 里要改的项。
- `AgentSessionEventType`：加 `'checkpoint'`、`'files'`。
- `TurnFileChange`：`{ path, status: 'added' | 'modified' | 'removed', additions, deletions, binary }`。
- `OpenAgentSessionInput`：加 `worktree?: boolean`。

### 9.3 接口

| 接口 | 作用 |
|---|---|
| `dialog.pickFiles({ directory: true })` | v0.3 已列。选目录时不把路径加进媒体允许列表 |
| `projects.update(projectId, patch)` | 新。改基本信息，月预算跟着算，写审计日志 |
| `projects.setDirectory(projectId, directory)` | v0.3 已列。不搬文件 |
| `projects.initGit(projectId)` | 新。确认后 `git init` + 补 `.gitignore` |
| `projects.gitStatus(projectId)` | 新。是否仓库、分支、未提交改动数、git 是否可用 |
| `agentSession.turnDiff(sessionId, seq)` | 新。取某一轮的文件 diff（7.2） |
| `agentSession.undoFiles(sessionId, seq)` | 新。撤销某一轮的文件改动（7.3），先核对再写 |
| `agentSession.mergeWorktree(sessionId)` | 新。8.5 |
| `assets.relocate(assetId, newPath)` | 新。重新定位（6.2） |
| `storage.usage()` / `storage.cleanLogs()` | 新。6.5 |
| `shell.openPath(path, true)` | 已有 |

会话的收发接口不变；`open` 多收一个 `worktree` 布尔。快照和变更由会话服务在回合前后自己落事件，不经渲染层。

### 9.4 后端改动点

- `src/utility/db/projects.ts`：`updateProject`；目录的四条验证规则（5.1）；`setDirectory`；`initGit`、`gitStatus`。
- `src/utility/index.ts`（`ASSETS_IMPORT`）：拷贝到 `assets/`，写 `sourcePath`；`relocate`。
- 新增 `src/utility/git/`：快照（私有 index + commit-tree + update-ref）、diff、恢复（含备份）、worktree 的建删合、git 探测。所有 git 调用走 `spawn`，不引 git 库（现状没有 git 依赖）。
- `src/utility/agent-session/service.ts`：发消息前拍快照、结束后算变更、落 `checkpoint` / `files` 事件；`onPermission` 自动放行（5.6）；`undoFiles`、`mergeWorktree`；启动前检查项目目录（5.4）；启动时清扫 worktree（8.6）；开副本的会话 cwd 取副本路径。
- 新增 `src/utility/storage/`：占用统计，清理日志。
- `src/main/index.ts`：目录选择框；项目目录加进媒体允许列表的根（变更行里预览图片用）。
- `src/shared/ipc.ts`、`src/preload/index.ts`：接线。

### 9.5 前端改动点

- `CreateEntityModal.tsx`：项目目录一项（v0.3 已列）。
- `RightPanel.tsx`：「管家配置」改名「项目设置」，内容按 5.2 重排。
- `AgentSessionPanel.tsx`：变更行与展开 diff、「撤销」、worktree 开关、副本头、「合并回项目目录」、目录不存在时的提示。
- `ConversationComposer.tsx`：worktree 开关放进选择器一组（沿用现有槽位机制）。
- `GlobalAssetLibrary.tsx`：素材详情的「查看本轮变更」「重新定位」；导入对话框的勾选框和结果。
- `StatusBar.tsx`：目录找不到的那一条。
- `SettingsModal.tsx`：「存储」一节。

## 10. 与现有文档的关系

| 文档 | 原文 | 本稿 |
|---|---|---|
| v0.3 的 9.3 | Bot 设置面板加一行项目目录 | 并入「项目设置」页签（5.2） |
| v0.3 的 9.4 | 本轮写入、文件页、git worktree 另起设计 | 本稿设计前两样（文件树按已定不做，改为 git 变更行）；worktree 也设计在本稿 |
| v0.3 第 12 节第 13 条 | Codex 的会话保持只读 | 推翻（已定）：`workspace-write`，沙箱限于项目目录 |
| v0.3 的 8.4 | 指路：项目目录、`MEMORY.md`、`assets/` | 加一句写入约定（5.6） |
| v0.3 第 12 节第 7 条 | 导入时拷贝素材，默认勾上 | 默认值不改，补细则（5.5） |
| Bot spec §6.4 | 每回合带项目事实 | 不变；管家现在还能读写项目目录（5.6），输出约定不变 |
| 实施文档（右栏页签） | 浏览器、选品与资产、管家配置、蓝图微调 | 管家配置改名项目设置；不加文件页签（已定） |

## 11. 实施顺序与验收

每一步都能单独上线。

| 步 | 内容 | 退出标准 |
|---|---|---|
| 1 项目目录与项目设置 | 和 v0.3 的第 4 步合并做：创建时选目录，「项目设置」页签，基本信息可改，Agent 会话在项目目录里工作 | 改名称和预算后重开应用仍在；目录在四个不收的位置时被拦下；两个项目填同一个目录时第二个被拦下；把目录改名后重启，状态栏出现那一条，Agent 会话发消息时提示去设置；目录改回来后自动恢复 |
| 2 写入放开 | 5.6、5.7 | Codex 会话在项目目录里写出文件；目录外的写入被沙箱拒绝（验证一条）；DSH 会话写入不再弹卡；开关关上后回到逐条批准；「初始化 git 仓库」建出仓库和 `.gitignore`，已有的不动 |
| 3 每轮的变更 | 第 7 节 | DSH 会话改一个文件，变更行的文件名、增删行数和 `git diff` 一致；图片能对比；「撤销」后文件回到本轮开始前的内容，逐字节一致；CEO 在撤销前改过文件时全部拒绝并列出原因；非 git 目录降级为清单行；超过 30 份快照时旧的被清 |
| 4 重新定位与存储 | 6.2、6.5 | 素材挪走后标「源文件缺失」，重新定位选原文件后恢复，选别的文件时按「待核验」处理；设置里的大小和资源管理器里看到的一致；清理后 `runs/` 里只剩 30 天内的 |
| 5 worktree | 第 8 节 | 开着开关的会话在副本里工作，项目目录无变化；「合并回项目目录」后文件出现在项目目录；有未提交改动时拒绝并列出；删除会话连副本删，未合并的分支保留；启动清扫删掉孤儿副本 |

验证分两层，都通过才算完：

- **单元测试**（临时目录加假驱动）：四条目录规则；快照的建立、预算超时、冷却、ref 清理；变更对比的新增、修改、删除、二进制和限额；撤销的核对（外部改过、快照缺失）、备份与失败回退；worktree 的创建回滚、ff 合并、护栏、清扫；拷贝的重名、去重和失败回退；重新定位的校验值相同和不同两条路。
- **真实运行**（本机真实配置，DSH 为主）：新建一个测试项目并选一个真实目录，初始化 git，让 DSH 写两个文件、改一个、删一个，在变更行里核对 diff、撤销其中一轮、再让 Agent 重做；开一个副本会话走完「工作 → 合回 → 删副本」。造出来的测试项目和目录事后删除。

## 12. 待 Bear 决策

已定的四条来自 2026-12-14 的回复，原话记在括号里；其余按默认值做，随时可改。

| # | 问题 | 状态 |
|---|---|---|
| 1 | Agent 会话的工作目录 | **已定**：项目目录本身（「项目目录本身」）。v0.3 第 12 节第 10 条就此关闭 |
| 2 | Agent（含管家）的写权限 | **已定**：放开，限项目目录内（「Codex 等bot 和agent 要放开写权限（仅项目目录内）」）。推翻 v0.3 第 12 节第 13 条。设置开关默认开。ACP 两家无法按路径强制（2.5），安全网是第 7 节 |
| 3 | 文件树 | **已定**：不做，浏览文件只保留素材与资料库（「只保留素材与资料库」）。v0.1 第 8 节的文件页整节撤销 |
| 4 | git 与 worktree | **已定**：diff 必须有；worktree 照 Orca 做，可选、默认关（「参考orca的设计，如果它做了，我们可以做，不作为默认配置，但是我们要知道文档变更了啥，git diff很重要」） |
| 5 | 「管家配置」扩成「项目设置」，还是另开一个页签或弹窗 | 默认：合并成一个页签（5.2） |
| 6 | 哪些目录不收 | 默认：根目录、用户主目录、系统目录、程序目录（5.1） |
| 7 | 两个项目能不能用同一个目录 | 默认：不能（5.1） |
| 8 | 目录丢失时，会话里正要发出的那条消息 | 默认：不发送，提示去设置（5.4） |
| 9 | 导入素材时默认拷不拷贝到项目目录 | 默认：沿用 v0.3 第 12 节第 7 条，勾上可取消。那边的复审意见仍然有效：素材多是视频，文件大，可以先不做 |
| 10 | 「初始化 git 仓库」按钮与默认 `.gitignore`（忽略 `assets/`、`node_modules/`） | 默认：做，确认后才执行（5.7）。不替用户静默 init（Orca 的原则） |
| 11 | 快照预算 10 秒、每会话 30 份 | 默认：按 7.1。嫌慢或嫌大都可以再调 |
| 12 | 撤销只回退文件、不动对话 | 默认：是（7.3）。连消息一起回退以后另议 |
| 13 | 「合并回项目目录」按钮 | 默认：做，ff 合并，失败如实报错（8.5）。Orca 自己不做本地合并（走 PR），这里没有 PR 可走，所以给按钮 |
| 14 | 删除会话时的副本与分支 | 默认：勾选删副本；未合并的分支保留并写明（8.6） |
| 15 | 素材丢了以后能不能重新定位 | 默认：做，只管 `assets`（6.2） |
| 16 | 生成的成片迁不迁进项目目录 | 默认：不迁（6.4） |
| 17 | 日志清不清 | 默认：不自动清，设置里手动清（6.5） |

## 13. 风险与对策

| 风险 | 对策 |
|---|---|
| 放开写入后，Agent 删了或覆盖了文件 | 每轮开始有快照，结束有变更行，改坏可撤销（第 7 节）；指路里写明不覆盖（5.6）；ACP 两家无法按路径强制（2.5），这是已知边界，写在设置开关的说明里 |
| 项目目录里的视频拖慢快照 | `assets/` 在忽略清单（5.7）；预算 10 秒，超时跳过并如实标注（7.1） |
| 快照在 CEO 的仓库里堆对象 | 每会话 30 份上限，删除会话连 ref 删（7.1） |
| 撤销误伤 CEO 后来的改动 | 逐文件核对，有一个不安全就全部不写（7.3，ZCode 的做法） |
| worktree 副本里的会话读不到素材 | 素材不进 git；开关说明里写明（8.3） |
| 合并把项目目录弄乱 | 只做 ff；项目目录脏时拒绝；失败不强制（8.5） |
| 更换目录后，旧的会话续接失败 | 每条会话记下自己的 `work_dir`，旧会话不迁移（v0.3，未测） |
| 拷贝的素材占两份空间 | 可以取消勾选；导入结果里写明拷了几份（5.5） |
| 媒体允许列表的根多了，会不会多放出文件 | 根只加项目目录，且只放行媒体扩展名，其余照旧拒绝（2.6） |
| 删除项目时怎么处理目录 | 这一稿没有删除项目。以后做的时候不动项目目录（v0.3 的 9.3） |

## 14. 不做的事

- 文件树、文件页签、文件的拖动移动、多选、在线编辑、内容搜索、文件监听、把文件拖进对话。
- git 状态面板、按 git 状态着色、暂存、提交、推送（CEO 自己的 git 工具做这些；应用只做快照、diff、撤销、worktree）。
- 对话本身的回退。
- worktree 的归档恢复、休眠、改分支名、初始化脚本、被忽略文件拷贝、共享目录、PR、冲突预览、rebase/cherry-pick、一副本多会话、嵌套、端口面板（8.7）。
- 执行任务的输出目录迁进项目目录，和它们的审批方式。
- 竞品视频和分镜里关键帧的重新定位。
- 删除项目、归档项目。它们牵涉账号、任务、会话和项目目录怎么处理，另议。
- 项目的导出与备份。
- 在项目目录里写 `AGENTS.md`，或在项目目录下建每个会话一个的子目录（v0.3 的 15）。
- 迁移已有项目的目录。

## 附录 A：出处索引

Orca（路径相对 `C:\Users\gold3\Code\orca` @ `52d6215c`；检查点与 worktree 两组出处来自子代理对源码的通读，本助手未逐条复核，见附录 B）：

| 主题 | 文件 |
|---|---|
| 快照的时机、私有 index、commit 与 ref、预算与冷却 | `src/main/native-chat/checkpoints/git-checkpoint-capture.ts`、`rewind-checkpoint-capture-transaction.ts`、`git-checkpoint-seed.ts`、`rewind-checkpoint-budget.ts`、`rewind-checkpoint-host.ts` |
| 快照的存储与保留 | `rewind-checkpoint-sqlite.ts`、`rewind-checkpoint-budget.ts`（30/50/60） |
| 回退：恢复、备份、未跟踪文件 | `git-checkpoint-restore.ts`、`git-checkpoint-raw-backup.ts`、`rewind-checkpoint-restore-transaction.ts`、`git-checkpoint-clean-discovery.ts`、`src/renderer/src/components/native-chat/messages/actions/NativeChatRewindDialog.tsx` |
| 每轮改动汇总（工具调用流）与 diff 视图 | `src/shared/native-chat/tools/native-chat-edit-cards.ts`、`src/renderer/src/components/native-chat/tools/diffs/NativeChatTurnDiffRollup.tsx`、`src/renderer/src/components/editor/combined-diff/CombinedDiffViewer.tsx`、`src/main/git/source-control/diffs/file-diff.ts` |
| 二进制与限额 | `src/shared/file-preview/binary-buffer.ts`、`src/main/git/source-control/diffs/git-show-max-bytes.ts`、`combined-diff-on-demand-load.ts` |
| 不替用户 git init；等用户自己 init 后升级 | `src/cli/skills/bundled-skill-guides.ts:5018`、`src/main/ipc/worktrees/listing/folder-repo-git-upgrade.ts` |
| worktree 的创建、进度、护栏 | `src/main/runtime/workspaces/creation/runtime-local-worktree-create.ts`、`runtime-worktree-create-git.ts`、`src/renderer/src/components/worktree-creation/WorktreeCreationPanel.tsx`、`PendingNativeChatCreation.tsx` |
| 子 worktree 的入口与血缘 | `src/renderer/src/components/sidebar/workspace-actions/context-menu/WorktreeContextMenuSubMenus.tsx`、`src/shared/worktree/lineage-types.ts` |
| 会话与 worktree 的绑定、删除时的进程清理 | `src/main/native-chat/agent-session-journal/database/journal-database-schema.ts`、`src/main/runtime/workspaces/removal/worktree-teardown.ts`、`structured-session-worktree-teardown.ts` |
| 归档保留分支；合回靠 PR；清理扫描 | `src/main/runtime/workspaces/archive/runtime-workspace-archive.ts`、`src/main/github/client/merge/merge-pr.ts`、`src/main/ipc/workspace-cleanup/workspace-cleanup-candidate.ts` |
| 分支命名与自动改名（文件夹改名被关） | `src/main/ipc/worktrees/creation/worktree-branch-name.ts`、`src/main/agent-hooks/first-work/first-work-rename-runtime.ts`、`worktree-folder-rename-target.ts` |
| 环境一致：`.worktreeinclude`、共享目录、setup 信任 | `src/main/git/worktrees/content-paths/worktree-include-file.ts`、`worktree-shared-directories.ts`、`src/renderer/src/components/sidebar/workspace-creation/hook-trust/OrcaYamlTrustDialog.tsx` |
| 右栏文件面板、拖进对话（本稿不取，留作出处） | `src/renderer/src/components/right-sidebar/file-explorer/panel/FileExplorer.tsx`、`src/renderer/src/lib/files/drop/workspace-file-drag.ts` |
| 写进工作区的指路文件；附件在应用数据目录 | `src/main/acp/launch/acp-instructions.ts`、`src/main/native-chat/conversation-files/native-chat-scratch-folder.ts` |

ZCode（2026-12-07 构建的安装包，界面文案和内核）：

| 主题 | 位置 |
|---|---|
| 改动汇总行与撤销（锁定、重新核对、不安全全不写） | 界面文案 `chat.changeSummary.*`（`filesChanged`、`rewindDialog.safeTitle/unsafeTitle`、`rewindDialog.reason.externalModified/bashIgnored/checkpointMissing`、`rewindDialog.cannotApply`） |
| 项目是一组文件夹、信任、文件夹缺失、删除不碰磁盘 | 界面文案 `project.*`（如 `project.trustFoldersTitle`、`project.reason.missing`） |
| Git 面板、上一轮的改动 | 界面文案 `git.*`（如 `git.empty.lastTurnTitle`） |
| worktree 开关、管理页、删除时的拦截 | 界面文案 `git.managedWorktree.*`、`chat.message.fork.toWorktree` |

外部文档：

- Claude Code：[Worktrees](https://code.claude.com/docs/en/worktrees)、[Best practices](https://code.claude.com/docs/en/best-practices)
- Cursor：[Cursor 3 的 worktree 与 best-of-n 公告](https://forum.cursor.com/t/cursor-3-worktrees-best-of-n/156507)
- Vibe Kanban：[仓库](https://github.com/BloopAI/vibe-kanban)、[创建工作区](https://vibekanban.com/docs/workspaces/creating-workspaces)、[管理工作区](https://vibekanban.com/docs/workspaces/managing-workspaces)
- Claude Squad：[仓库](https://github.com/smtg-ai/claude-squad)
- Conductor：[文档](https://www.conductor.build/docs)、[工作流](https://www.conductor.build/docs/workflow)
- GitHub Copilot coding agent：[About the coding agent](https://docs.github.com/en/copilot/concepts/agents/coding-agent/about-coding-agent)
- OpenAI Codex：[Introducing Codex](https://openai.com/index/introducing-codex/)
- git：[git-worktree](https://git-scm.com/docs/git-worktree)

## 附录 B：读代码核对、实测与未测

读代码核对（2026-12-14，tk-money @ `ff5ac82`）：

| 结论 | 位置 |
|---|---|
| 新建项目只有名称、市场、日预算、类目；月预算 = 日预算 × 30 | `src/renderer/src/components/shell/CreateEntityModal.tsx:101-124` |
| 项目的接口只有列出和创建 | `src/shared/ipc.ts:74-79` |
| `Project.status` 有 `active` 和 `archived`；`Benchmark.sourceUrl`、`Asset.filePath` | `src/shared/contracts.ts:255-333` |
| `assetRootDir` 的含义随传不传而变 | `src/utility/db/projects.ts:32-41` |
| 数据目录固定在用户数据目录下；媒体允许列表的根只有它 | `src/main/index.ts:509`、`:513` |
| 导入素材只登记原路径、校验值和视频元信息 | `src/utility/index.ts:245-276` |
| 竞品视频登记的是本地路径 | `src/utility/index.ts:305` |
| 竞品视频不在时换一条源文件还在的 | `src/utility/executor/task-executor.ts:769-773` |
| 抽帧目录；一次性 CLI 靠 `--add-dir` 读别的目录 | `src/utility/executor/task-executor.ts:798-821`、`src/utility/runtime/cli-runner.ts:137` |
| 抽帧前清掉旧的帧 | `src/utility/media/ffprobe-ffmpeg.ts:167-172` |
| 成片写进不覆盖旧版本的版本目录 | `src/utility/replication/four-a-bridge.ts:292-301` |
| 一次性调用的结构化输出写进 `output.json` | `src/utility/runtime/cli-runner.ts:786-795` |
| 读不到文件时标 `missing_source`，没有修复入口 | `src/utility/db/assets.ts:90-107` |
| 审批截图那一列只有读取方，没有写入方 | `src/utility/db/approvals.ts:43-57`、`src/renderer/src/lib/needs-you-items.ts:175` |
| 会话目录在删除会话时删，删不掉的在启动时补删；此外没有清理 | `src/utility/agent-session/service.ts:173-197`、`:256` |
| Agent 会话的工作目录和日志 | `src/utility/agent-session/service.ts:468-470` |
| Codex 的会话是只读沙箱、审批永不询问 | `src/utility/agent-session/codex-app-server-session.ts:25-26`、`:317-322` |
| 权限请求只有标题、工具 id 和选项，没有路径 | `src/utility/runtime/dsh-acp-client.ts:318-350` |
| ACP 会话的权限请求：批准才放行，其余取消 | `src/utility/runtime/dsh-acp-client.ts:472-502` |
| 管家的会话不传审批函数，权限请求一律取消 | `src/utility/agent-session/service.ts:472-474` |
| 应用源码里没有任何 git 调用或 git 依赖 | 全库检索（附录 B 实测一栏） |
| 媒体放行 11 种扩展名；直接打开拦 24 种 | `src/main/media-protocol.ts:8-20`、`:22-46` |
| `shell.openPath` 的校验 | `src/main/media-protocol.ts:119-137` |
| 选择文件的对话框只能选文件；选中的文件逐个放行 | `src/main/index.ts:420-440` |
| 右栏的页签 | `src/renderer/src/components/right-panel/RightPanel.tsx:23-33` |
| 素材库的页签和核验状态 | `src/renderer/src/components/library/GlobalAssetLibrary.tsx:40-44`、`:60-72` |
| 素材库的导入只登记原路径 | `src/renderer/src/components/library/GlobalAssetLibrary.tsx:329-356` |
| 「选品与资产」里只有一行统计和跳转 | `src/renderer/src/components/right-panel/ProjectAssetsPanel.tsx:246-270` |
| 打开草稿目录和成片所在位置 | `src/renderer/src/components/ReplicationStudio.tsx:1083-1099` |
| 全局设置只有执行引擎、密钥、诊断三页 | `src/renderer/src/components/SettingsModal.tsx:79-138` |

实测（2026-12-14，本机）：

| 项目 | 结果 |
|---|---|
| 真实数据目录（只数条数和大小，没有打开内容） | `runs/`：7 个目录、14 个文件、1 MB，文件名只有 `run.log`、`output.json`、`schema.json`；`agent-sessions/`：6 个目录、6 个文件、1 MB；`projects/`：2 个目录、2 个文件、1 MB；没有 `benchmarks/` 和 `replications/`；数据库 520 KB |
| git | 本机 `git version 2.51.0.windows.1`；`init.defaultBranch` 未设（5.7 的 init 命令要显式带 `-b main` 或事后处理） |
| Codex 0.175.0 的 `thread/start` 参数（`codex app-server generate-json-schema` 导出后读，导出的临时文件已删） | `sandbox`：`read-only`、`workspace-write`、`danger-full-access`；`approvalPolicy`：`untrusted`、`on-request`、`never`，或一个细分的对象；另有 `cwd`、`config`、`developerInstructions`、`ephemeral` |
| Orca 的文件面板出处（v0.1 查过） | 附录 A 里文件面板一组和 `src/utility` 各条逐个确认存在 |

子代理读源码、本助手未逐条复核的（Orca @ `52d6215c`）：

- 3.1 的检查点机制（时机、私有 index、ref 命名、预算 5 秒、30 份上限、恢复与备份）和 3.3 的 worktree 流程（入口、进度、绑定、护栏、环境一致），全部来自调研助手对 Orca 源码的通读，出处列在附录 A。设计数字（30 份、5 秒、10 MB、20 个文件、1 万行）都取自那里；本稿对预算做的唯一改动是放宽到 10 秒并写明理由。
- ZCode 的撤销文案是我自己从安装包里读的（附录 A 第二张表）。

没核实：

- DSH 和 MiniMax Code 的启动参数里有没有沙箱或工作目录限制（5.6 的实现前检查）。
- `workspace-write` 下如果要扩大可写范围，Codex `config` 里的键名没有核对（本稿用不到：可写范围就是工作目录）。
- Windows 上私有 index + `commit-tree` 在只读属性的文件、被占用文件（Office 锁）面前的表现，沿 Orca 的结论，没有在本机试。
- Electron 的回收站、网络位置和可移动盘的相关行为不在本稿范围内了（文件页撤销），不再列出。
- Cursor、Vibe Kanban、Claude Squad、Conductor、Copilot coding agent、Codex cloud 的做法来自调研助手读的文档和 README，本助手没有逐条再打开。
- 各家 Agent 读不读工作目录里的 `AGENTS.md`，沿用 v0.3 附录 B 的结论：没有在本机试。

## 附录 C：v0.2 相对 v0.1 改了什么

v0.2 的每一处改动都来自 Bear 2026-12-14 的四条回复（第 12 节第 1–4 条）。逐条：

| # | v0.1 | v0.2 | 原因 |
|---|---|---|---|
| 1 | 第 12 节把「Agent 会话在项目目录里工作」列为默认值待确认 | 定案（第 12 节第 1 条） | 已定 |
| 2 | 5.6：Codex 保持只读，开关默认关；ACP 两家逐条批准 | 5.6 重写：Codex `workspace-write`，ACP 两家自动放行，管家也放开；开关默认开；写明 ACP 无路径可依、安全网是第 7 节 | 已定「放开写权限（仅项目目录内）」 |
| 3 | 第 8 节右栏「文件」页：懒加载树、预览、新建文件夹、改名、删除进回收站 | 整节撤销；6.1 改为「一个入口：素材与资料库」；6.3 收缩为「登记过的文件应用不挪不改不删」；8.3 的路径校验随文件页删除 | 已定「只保留素材与资料库」 |
| 4 | 第 12 节第 15 条：git worktree 不做；第 7 节的每轮变化靠目录清单对比，无 diff 无撤销 | 第 7 节重写：每轮快照（git）、变更行带真 diff、可撤销；新增第 8 节：可选的 worktree（默认关），创建、合回、护栏、清扫；第 12 节第 4、10–14 条为配套决定 | 已定「git diff 很重要」「worktree 参考 Orca，可选不做默认」 |
| 5 | 7.2 的限额沿用 Orca 数字但没有出处表 | 出处补进附录 A（检查点、回退、diff 限额、worktree 流程） | 新增了两轮 Orca 源码调研 |
| 6 | 没有变更记录 | 新增本附录 | Bear 要求能看出文档变了什么 |
| 7 | 非目标里有「把文件拖进对话」「删除项目」等 | 保留，另加「对话本身的回退」「git 状态面板」两项不做（14） | 与新设计对齐 |
| 8 | 6.1「两个入口」表 | 改为「一个入口」表 | 已定第 3 条 |
| 9 | 5.7（git 仓库）不存在 | 新增：状态行、初始化按钮、git 未安装的提示 | 支撑第 7 节 |
| 10 | 3.4 取与不取表里 worktree 一行是「不做」 | 改为「可选，默认关」，并新增 worktree 流程的取舍行（3.5） | 已定第 4 条 |
