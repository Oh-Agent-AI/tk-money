# V1.5-05B 运行关联落库 · 交付证据

分支 `feat/v1.5-05b-run-records`（基于 `caffccb`）。规格依据：`docs/TK_MONEY_V1.5_ITERATIONS_REV1.3/05_ADE 执行与停止.md` §3.4 / §7.1 / §7.2、`00_共用约束.md` §7.2 / §11.1 / §11.2。

做了什么：`workflow_runs` / `workflow_items` 两张表（迁移 40）；存储层 `src/utility/db/workflow-runs.ts` + `AdeStore` 薄封装；协调器（`src/utility/workflow/run.ts`）的去重裁决、取消意图、租约登记与状态投影全部改走数据库，`store: AdeStore` 成为必填构造参数，不做静默降级。检查点与回执落库、崩溃恢复（AT08）不在本轮。

**阅读提示**：§1–§4 是工人交付时的原始报告，其中第 2 节的决定 6、7、9、14 与第 3 节的部分「没验证」已被主控复审推翻或补测，**以 §5「复审修正」为准**；被取代的条目在原处加了标注，原文未删。

## 1. 实际运行的命令与结果

环境（每条命令都带）：

```sh
export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"
cd .worktrees/v1.5-05b-runs   # 仓库根目录下的作业 worktree
```

| 命令 | 结果 |
|---|---|
| `pnpm run typecheck` | 通过（node + web 两个 tsconfig，无输出即无错误） |
| `pnpm vitest run src/utility/__tests__/db-migration-v23…v40.test.ts`（14 个文件） | 14 files passed，27 tests passed |
| `pnpm vitest run` 13 个既有 Workflow 文件（`v15-03-*` 4 个 + `v15-04-*` 9 个） | 14 files passed，118 tests passed（含新文件时）|
| `pnpm vitest run src/utility/__tests__/v15-05b-run-records.test.ts` | 1 file passed，14 tests passed，无未处理拒绝 |

逐文件通过数（最终验证一轮，单独跑与合跑结果一致）：

- v15-03-executor-registry 6 · v15-03-kit-contract 15 · v15-03-story-graph 7 · v15-03-workflow-kit-fixtures 16（4 文件 44）
- v15-04-approval 2 · v15-04-authority 2 · v15-04-cancel 9 · v15-04-compile 15 · v15-04-confirmation 5 · v15-04-receipts 6 · v15-04-request-boundaries 13 · v15-04-run 5 · v15-04-threads 3（9 文件 60）
- 既有合计 104，与任务书数字一致；新增 v15-05b-run-records 14。合计 118。
- db-migration-v23 2 · v27 1 · v29 2 · v30 2 · v31 1 · v32 2 · v33 2 · v34 2 · v35 2 · v36 2 · v37 2 · v38 2 · v39 1 · v40 1，合计 27。
- 未跑全量 `pnpm test`（任务书禁止）。本机既有失败 `r4-aa08-executor-wiring.test.ts`、`rel-05-native-resources.test.ts` 未触碰。

### 变异检查（去掉行为后跑 `v15-05b-run-records.test.ts`，记录哪些用例失败）

每次变异用临时副本做、跑完立即还原，最终状态已用完整回归确认还原干净。

| 变异 | 结果（去掉 X 后失败的用例） |
|---|---|
| M1 去掉库里去重时的 `request_digest` 绑定比对（不同内容也返回原运行） | 2 条失败：WK05「实例 2 提交不同内容报 REQUEST_CONFLICT」「重启用同一请求提交不同内容报 REQUEST_CONFLICT」 |
| M2 去掉跨实例落库裁决（删去 startRun 的库查询 + registerWorkflowRun 撞约束不再读已有行、原样抛错） | 5+1 条失败：AT07 两条、WK05 两条、取消后再启动返回已取消原运行；v15-04-receipts 的重启用例（报 UNIQUE 约束错误——约束本身成了唯一裁决点，证明它是竞争时的裁决者） |
| M3 取消意图不落库（cancelRun 只置内存标志） | 3 条失败：「实例 1 取消后新实例读到已取消」「取消在途运行时新实例读得到取消标记」「cancelled：取消后的批次保留成功项」 |
| M4 条目停靠不写状态投影（drive 两条路径的写穿去掉） | 6+1 条失败：状态投影 needs_review / succeeded / failed / partial 四条、取消先落库第一条（投影状态对不上）、批次 cancelled；v15-04-receipts 重启用例（读到 running 而非 failed） |
| M5 租约不登记（lease_owner=NULL、lease_version=0、lease_expires_at=NULL） | 2 条失败：AT07 两条（租约持有者正则 `/^coord_/`、版本 1、到期时间非空断言） |
| M6 库里已有但不在内存的运行退回「未登记」拒绝（去掉清楚原因） | 1 条失败：「retryItem / submitDecision / deriveRun 明确拒绝」（正则 `/已登记在库，但不在本实例内存里/` 不匹配） |
| M7 taskId 不校验直接入库 | 1 条失败：「别的项目的 Task 或不存在的 Task 启动被拒」（不存在的 Task 变成 FK 错误而非「Task … 不存在」； Foreign Key 兜底仍在） |
| M8 去掉 `UNIQUE (project_id, request_id)` 约束（schema 里删行） | db-migration-v40 失败（同一（项目、requestId）第二次登记不再返回 `REQUEST_ALREADY_BOUND`）；v15-05b 顺序流程全过——顺序去重由插入前的库查询覆盖，约束的职责是并发竞争时的裁决（M2 已演示约束在竞争路径触发）。真正的并发时序没有测试覆盖，见「没验证的范围」 |

## 2. 自己做的、规格没写明的决定

1. **`workflow_runs.task_id` 带外键 `REFERENCES tasks(id) ON DELETE SET NULL`**。任务书只要求外键指向 projects；给 task_id 加 FK 是为了把「不存在的 Task」挡在库层（变异 M7 显示应用层校验之外还有 FK 兜底）。选 SET NULL 而非 CASCADE：删除 Task 不应删掉批次运行的历史记录。FK 表达不了「Task 必须属于本项目」（需要组合外键），项目匹配仍是应用层校验（startRun 里 `task.projectId !== projectId` 即拒）。
2. **`parent_run_id` 自引用外键 `REFERENCES workflow_runs(id) ON DELETE SET NULL`**。修订链是运行记录的一部分；父运行行被删时子运行保留、引用置空，与第 1 条同一取舍。
3. **启动快照拆成六列**：`kit_json` / `items_json` / `model_config_json` / `budget_json` / `confirmed_json` / `goal`。model/budget 可空，用 JSON `null` 字符串存（`NOT NULL DEFAULT 'null'`），沿用 run_checkpoints 的 JSON 列惯例（`usage_json NOT NULL DEFAULT '{}'`）。没有合成一个大 JSON 列，是为了下一轮恢复时按列读取、也便于排查。
4. **取消意图用单列 `cancel_requested_at`**（null = 无意图）。规格 §7.1 只说「取消标记与时间」，一列同时承载两者，条件更新 `WHERE cancel_requested_at IS NULL` 即实现「尚未有意图才写成功」与幂等。
5. **`workflow_items` 只存任务书列出的最小集**（run_id、item_id、position、thread_id、state、时间戳）。outputs/gaps/error/receiptRefs 不落库：本轮跨实例投影只需要状态；产物与缺口仍以推进实例的内存为准，恢复那轮再决定要不要扩列。`state` 上加 CHECK，收在 §7.1 的六个条目状态。
6. **租约参数**：持有者 = 协调器实例标识（构造时生成 `coord_<12hex>`），版本从 1 开始，到期 = now + 30 分钟（`DEFAULT_RUN_LEASE_MS`）。规格没有给到期时长；本轮只登记不接管（接管与续期属崩溃恢复轮），30 分钟是保守占位：不干扰本轮任何测试，留给下一轮讨论。**→ 已被复审修正推翻：到期时间改为不写（NULL），见 §5.2。**
7. **批次状态投影口径**（`workflowBatchStatus`，读时现算，不落库）：取消标记优先 → `cancelled`；全 `completed` → `succeeded`；全 `failed` → `failed`；无 `running`/`waiting_review` 且有 `needs_review` → `needs_review`；其余 → `partial`。规格「可运行项耗尽且仍有待处理项」没有精确定义状态集，我把 `running`/`waiting_review` 归为可运行、`needs_review` 归为待处理；仍在推进的批次（哪怕还没人成功）与混合终态都算 `partial`。已取消但条目全部已完成的运行也标 `cancelled`（取消标记优先于全成功）。**→ 口径已被复审修正改写：按规格 §7.1 的 Run 词表区分 running / paused / cancelling，推进中与待审不再是 partial，见 §5.1。**
8. **投影写穿时机**：登记事务里全部条目写 `running`；drive 每次停靠（待审、完成、待处理、失败、取消）写；submitDecision / retryItem 把条目推回 `running` 时写；cancelRun 把待审条目改 `cancelled` 时写。写失败即抛错（本实例登记的运行一定有行，写不进去只可能是异常接管），不静默。
9. **外部实例读到的 RunStatus 口径**：`unresolvedCalls: []`、`drives: 0`、`outputs/gaps/pendingReview/receiptRefs/artifactRefs` 缺省。本实例读不到别的实例的内存回执账本与图线程，宁可诚实缺省，不拿本实例数据冒充。`RunStatus` 新增 `batchStatus` 字段（纯增量）。**→ `unresolvedCalls: []` 与 `drives: 0` 是把「读不到」写成了「没有」，已被复审修正改为 `null`，并新增 `source` 字段，见 §5.4。**
10. **推进类操作对「库里已有、不在本实例内存」的运行一律抛错**（waitUntilQuiescent、submitDecision、retryItem、deriveRun、以其为父运行的 startRun），消息统一「运行 X（项目 Y）已登记在库，但不在本实例内存里；推进或恢复属下一轮，本实例不能操作它」。选抛错而不是 submitDecision 返回 `rejected` outcome：与 retryItem/deriveRun 现有的错误风格一致，`DecisionOutcome.reason` 联合类型保持不变（规格要求现有行为与错误类型不变）。status / cancelRun 对这类运行仍可用（投影 / 落意图后返回投影）。
11. **去重裁决顺序**照旧：清单校验 → 授权核对 →（新增）taskId 校验 → 计算 requestDigest → 内存去重 → 库去重（比对 digest）→ 父运行未决调用核对 → compile/planHash → 登记事务（撞唯一约束再按库里那行裁决）。taskId 校验放在去重之前：无效 Task 即使 requestId 已存在也拒绝（ fail fast；库存行不受影响）。
12. **registerWorkflowRun 的冲突识别**不用字符串匹配 SQLite 错误消息：插入失败后按（project_id, request_id）再查一次，查到即返回 `REQUEST_ALREADY_BOUND` + 已有行，查不到原样抛（例如 FK 指向不存在的项目）。
13. **测试夹具**：每个 `createRunFixture` 生成临时目录里的 SQLite 文件（不是 `:memory:`，为的是「两个连接打开同一文件」的用例），并把夹具 projectId 登记成真实 `projects` 行（FK 需要）；新增 `disposeRunFixture` 供 afterEach 清理。生产代码目前没有任何地方构造 `WorkflowRunCoordinator`（已 grep 确认），必填 store 只影响测试装配与下一轮的宿主接入口。
14. **v15-04-receipts 的「进程重启」用例按新规格适配**：重启后同一请求现在是 `deduplicated`（不再 `started` + 重新推进），恢复改由持有图线程的实例 `retryItem` 完成；断言没有降义——反而新增了「重启实例从库里投影读到 failed → completed → succeeded 全程与推进实例一致」的断言。这是任务书 B3 明确要求的行为变化，不是放宽。**→ 「断言没有降义」这个判断不成立，已被复审修正更正：这条用例原本证明的是「新实例接手后从回执续跑」，现在证明不了，属收窄，见 §5.3。**
15. **`ItemRunState` 改为 `WorkflowItemState` 的别名**、threadId 生成收敛到 `workflowThreadId()`：状态词汇与线程标识单一来源，协调器与存储层不会漂移。

## 3. 没验证的范围

- **真实进程级重启 / 双进程**：用的是「同一进程内两个协调器实例（内存独立）」和「两个 AdeStore 连接打开同一数据库文件」来模拟，没有 spawn 两个真实进程，也没有真实退出 Electron 应用再启动。**→ 「两个真实进程登记同一请求」已由主控补测（§5.5）；真实的应用退出再启动仍未测。**
- **真正的并发竞争时序**：两个连接对同一（项目、requestId）的 INSERT 在测试里是顺序发生的。插入撞约束的裁决路径由 `db-migration-v40.test.ts` 直接两次 `registerWorkflowRun` 覆盖（M2/M8 显示约束在竞争路径上触发），但没有构造两个线程同时 INSERT 的锁竞争测试。**→ 主控已用两个真实进程补测，结论是交付时的登记在真实竞争下不成立，已修，见 §5.5。**
- **「先落库再置标志」的顺序性**：同步代码里持久化失败就不会动内存，这个顺序没有用注入 DB 故障的方式单独验证；验证到的是「取消意图必须落库，别的实例才看得到」（M3）。
- **检查点 / 回执落库、崩溃恢复（AT08）、租约过期接管与续期**：按任务书边界不做（`receipts.ts` 与图检查点仍是内存实现）。
- **真实 ADE 执行端口**：全部用模拟端口（并行线正在改 `ade-execution-port.ts` / `src/utility/executor/`，本轮未触碰）。
- **桌面端**：未新增任何 IPC/renderer 入口，`preload` / `main` / `renderer` 未改。
- 既有迁移测试只更新了版本断言（`SCHEMA_VERSION` 精确值与末条迁移名，照 v39 升版时的既有惯例逐条更新，未放宽为「大于等于」），每个文件全部用例跑过。

## 4. 需要主控做的接缝

1. **宿主入口传真实 taskId**：`StartRunOptions.taskId` 已支持校验与落库，但把「图启动挂到已审批 Task」接进 `task-executor.ts` / `task-lifecycle.ts`（本轮禁改）时，入口要把真实 Task id 传给 `startRun`，替换现在的占位符 `${projectId}:task:${requestId}`。
2. **生产装配**：目前没有生产代码构造 `WorkflowRunCoordinator`；下一轮接入时必须提供 `store: AdeStore`（必填，无降级），并决定实例标识/租约时长是否要外置配置。
3. **回执账本落库**（`receipts.ts` 头注「落库方式另行评估」）：跨进程的 `unresolvedCalls`、对账与费用恢复依赖它，建议与 AT08 一起做。
4. **租约的过期接管与续期**：表结构已备好围栏列（owner/version/expires），接管语义（谁可以接管、接管后旧持有者写投影被拒）需要下一轮定义；当前 `updateWorkflowItemState` 还没有租约围栏条件。
5. **批次状态对接签收**：`RunStatus.batchStatus` 已按 §7.1 现算，签收侧（partial 不可整批签收等）在任务签收链路里消费时再核对口径。

## 5. 复审修正（主控，2026-12-19）

逐条验收交付后，在 `feat/v1.5-05b-run-records` 上追加一笔修正提交。下面每一条都是交付里实际存在的问题，不是风格偏好。

### 5.1 批次状态：推进中与待审不再是 `partial`，取消分 `cancelling` / `cancelled`（推翻决定 7）

- **问题**：交付的口径里 `running`、`waiting_review` 的条目都算「可运行」，只要不是全成功、全失败或 needs_review 就报 `partial`。于是一个刚开始跑的批次和一个停在审批等人的批次都读作「部分成功」。
- **依据**：规格 `05_ADE 执行与停止.md` §7.1 的 Run 状态表本来就有 `running`、`paused`、`cancelling`；同节写明「部分成功为 partial」。partial 是终态，不是「还没跑完」。
- **改成**（`workflowBatchStatus`，仍是读时现算）：已记录取消意图时，还有条目在途是 `cancelling`，否则 `cancelled`；未取消时，有条目在途 `running`，没有在途但有待审 `paused`；全完成 `succeeded`、全失败 `failed`；没有在途也没有待审且有 `needs_review` 条目才是 `needs_review`；其余 `partial`。
- **为什么取消要分两种**：取消意图落库之后，在途的付费调用还在跑。这时报 `cancelled` 会让宿主以为已经停了，可以去释放费用风险占用或另起一个运行（规格 §7.1「终态后重跑创建关联新运行」、AT34「未确认期间禁止重派、转交租约或虚报完成」）。
- **变异**：退回旧口径 → 7 条失败（running / paused、cancelling 相关四条、取消停在审批、口径边界）。

### 5.2 租约：到期时间不写，注释改成实情（推翻决定 6，更正代码注释）

- **问题**：登记时写 `lease_expires_at = now + 30 分钟`，但这一轮没有续期也没有接管，也没有任何代码读这个时间。一个跑了 31 分钟的正常运行在库里读起来是「租约已过期」。另外 `workflow-runs.ts` 头注与迁移 40 的注释写着「旧持有者拿旧版本回写会被条件更新拒绝」——这不属实，`updateWorkflowItemState` 没有任何租约条件（§4 第 4 条自己写了）。
- **改成**：`lease_expires_at` 一律 NULL，列保留；`leaseMs` 入参与 `DEFAULT_RUN_LEASE_MS` 删除（没有使用者）；头注与迁移注释改为「这一轮只登记、不围栏；『别的实例不能推进』靠协调器拒绝推进不在自己内存里的运行来保证」。迁移 40 的建表语句加了一条 `request_id` 非空 CHECK（§5.7）——该分支未合并、没有任何库升到 v40，所以直接改这一版迁移，而不是再加一版。
- **变异**：把到期时间写回去 → 2 条失败（AT07 的租约断言、迁移 40）。
- **留给崩溃恢复那一轮**：到期、续期、接管，以及接管后每条写路径（条目投影、取消意图）都要带租约围栏。

### 5.3 AT33 重启用例：如实标明范围被收窄（更正决定 14）

- **问题**：`v15-04-receipts.test.ts` 里「新的协调器实例用相同的（项目、请求）重新启动」原用例证明的是**新实例**接手后从回执续跑、不重复付费。交付改成了新实例拿到 `deduplicated`、由**原实例** `retryItem` 完成续跑，却仍写着「断言没有降义」。原实例还活着的重试不是重启恢复；在真实进程崩溃里没有人能替它重试。
- **这是不是改坏了**：不是。任务书 B3 要求对不在本实例内存里的运行拒绝推进，工人照做了。没有租约心跳之前，新实例分不清「别的实例在推进」和「原实例已经没了」，让它续跑会有两个驾驶者、重复付费的风险。所以拒绝是对的，但必须把代价说清楚。
- **改成**：用例改名为「进程重建后用相同的（项目、请求）再启动：返回库里的原运行，不推进第二份图；原实例重试时回执直接读取」，开头写明证明与不再证明的范围，并显式断言新实例 `retryItem` 被拒、读到的未决调用是 `null`。
- **当前真实状态（须知）**：**推进中的实例崩溃后，运行停在库里的投影上，新实例里不能续跑。** 已付费未完成的条目要等下一轮（检查点与回执落库、租约接管，AT08）才能恢复；届时要把这条用例改回「新实例续跑、不重复付费」。

### 5.4 投影不把「读不到」写成「没有」（推翻决定 9），覆盖对照冻结清单

- **问题**：别的实例读 `status()` 时，条目的 `unresolvedCalls` 是 `[]`、`drives` 是 `0`。`[]` 读起来是「没有未决调用」，而实际是账本对这个实例不可见。宿主若据此判断可以释放费用风险占用，就是未对账的费用风险被掩盖（REL-07「未知不记零」、AGENTS.md「未知费用保持未知」）。另外投影里的批次覆盖 `declared` 与 `tracked` 都取条目行数，行丢了两个数一起缩，WK04 的覆盖对照在投影里是空的。
- **改成**：`RunItemStatus.unresolvedCalls` 与 `drives` 类型改为可空，投影里是 `null`；`RunStatus` 新增 `source: 'memory' | 'stored'` 说明这份状态是谁算的、哪些字段可信。`declared` 取运行行里的冻结清单长度，`tracked` 取条目行数。三处既有测试读取改为先断言非空再取值。
- **变异**：投影记回 `[]` 与 `0` → 2 条失败；`declared` 取行数 → 1 条失败。

### 5.5 真实双进程竞争：交付的登记在真实竞争下不成立，已修

工人如实写了「真正的并发时序没测」。主控补测，方式是两个**真实进程**（各自起一个 vitest 子进程、各自打开同一数据库文件），用文件栅栏让它们几乎同一微秒开始登记同一（项目、requestId），共 40 轮：

| | 40 轮的结果 | 库里的行 |
|---|---|---|
| 修正前 | 40 轮都是 `database is locked` + `ok`，没有一轮走到「已有运行」的裁决 | 40 行运行、40 行条目（没有重复登记） |
| 修正后 | 40 轮都是 `REQUEST_ALREADY_BOUND` + `ok` | 40 行运行、40 行条目 |

- **原因**：打开数据库时没有设 busy timeout（`new DatabaseSync(dbPath)`，WAL，事务用 SAVEPOINT）。后到的 INSERT 先撞上先到者的写锁，而连接默认不等锁，立刻报 `SQLITE_BUSY`，唯一约束根本没机会裁决。头注「唯一约束是两个进程竞争时的裁决者」只在两方错开足够久时成立。
- **不变量没破**：即便在修正前，也没有出现第二份运行——失败的一方什么都没登记。破的是「后到的拿到原运行关联」这个说法：协调器会抛原始的 `database is locked`。
- **改成**：`registerWorkflowRun` 只在这段同步登记期间把**这一条连接**的 busy timeout 设为 500ms，`finally` 里恢复原值。登记事务不到一毫秒，后到的等它提交后唯一约束照常裁决；等锁超过 500ms 照旧抛 `database is locked`，不登记第二份。不改 `openDatabase` 的全局设置，其它写入的行为不变。
- **提交进仓库的用例**（`v15-05b-run-records.test.ts` AT07 两条）：一个真实的工作线程用自己的连接握着同一数据库文件的写锁登记同一请求、150ms 后提交 → 后到的连接等了至少 100ms 后拿到 `REQUEST_ALREADY_BOUND`，连接的 busy timeout 恢复为 0；握锁方 900ms 不提交 → 后到的等了 450–900ms 后如实报 `database is locked`，库里只有握锁方那一行。
- **变异**：去掉临时 busy timeout → 2 条失败（立刻 `database is locked`、3ms 就返回）；去掉恢复 → 2 条失败（连接上留下 500）。
- **没进仓库的那次实测**：双进程栅栏脚本是一次性证据（嵌套起 vitest 子进程，跨平台不稳），跑完已删，没有提交。上面表格里的数字是它当时的输出。
- **仍没处理**：`recordWorkflowCancelIntent`、`updateWorkflowItemState`、`cancelWorkflowReviewItems` 这三条单语句写入在真实跨进程竞争下同样可能拿到 `database is locked`。它们失败即拒（取消没落上会抛错、投影写不上并入条目错误），不会静默，但不是结构化结果。见 §5.10。

### 5.6 跨实例取消对推进中的实例生效（交付里缺的行为）

- **问题**：实例 2 对库里的运行 `cancelRun` 只落了意图；实例 1 内存里的取消标志不变，下一步照常派发付费调用。库里与别的实例读出来已经是「已取消」，调用却还在继续——WF-01 那类问题的跨进程版本。任务书没写这一条，工人也没在「需要主控做的接缝」里提出来。
- **改成**：推进中的实例在五个位置读库同步取消意图——每次派工前（`assertNotCancelled`）、图停靠后、接受决定前、重试前、读状态前。每次是一句主键查询。派工前的检查是同步的，查过之后到落意图之间没有等待，WF-01 的保证不受影响。取消方（不论是不是推进实例）落意图后直接把「停在审批的条目直接结束」落到投影上（条件更新，只动 `waiting_review` 的行），库里的投影立刻说实话。
- **「图停靠后」为什么单独需要**：在途调用就是最后一步时（市场调研夹具），调用返回后图直接结束，没有下一步替它查取消。少了这一步，库里会留下一个「运行已取消、条目已完成、产物已登记」的结果。
- **用例**（5 条）：在途调用返回后即停、后续步骤与委派不再发生；最后一步在途时取消后条目是 `cancelled` 且不登记产物；读状态即同步、批次是 `cancelling`；停在审批的运行被别的实例取消后投影立刻如实；决定与重试入口自己同步（不同步的话 `retryItem` 会在取消后重派一笔付费调用）。
- **变异**：五个同步点各去掉一个，各有 1–2 条对应用例失败；去掉取消方落投影 → 1 条失败。

### 5.7 输入边界与后台线程的拒绝出口

- **`requestId` 不校验**（交付里没有）：空串、纯空白、超长的标识都能成为运行关联的键，空键会让互不相干的两次启动被判成重复或冲突。改成 `startRun` 第一步校验（非字符串 / 空白 → `InvalidRequestIdError`，长度上限 200），同时迁移 40 的表上加 `CHECK (length(trim(request_id)) > 0)`，库层也挡住。变异：去掉校验 → 1 条失败；去掉 CHECK → 1 条失败。
- **失败路径的投影写失败会漏出没人接的拒绝**（交付里 `drive` 的 `catch` 块直接写投影，写失败就从 `catch` 里抛出去，而 `drive` 是 `void` 调用的后台线程）。改成写失败时并进条目错误（`…；条目状态（failed）写回数据库失败：…`），内存状态仍是失败，`waitUntilQuiescent` 照常返回。变异：恢复直接抛 → 1 条失败，vitest 同时报未处理的拒绝。
- 一处名字不实的用例（「取消在途运行时」实际是停在审批之后才取消）已改名，真正的在途取消见 §5.6。

### 5.8 修正后的验证

环境同 §1。

| 命令 | 结果 |
|---|---|
| `pnpm run typecheck` | 通过（node + web） |
| `pnpm vitest run src/utility/__tests__/db-migration-v*.test.ts src/utility/__tests__/v15-03-*.test.ts src/utility/__tests__/v15-04-*.test.ts src/utility/__tests__/v15-05b-*.test.ts` | 28 files passed，157 tests passed（迁移 14 文件 27 条不变；既有 Workflow 13 文件 104 条不变；`v15-05b-run-records` 由 14 条增至 26 条） |
| 全量 `pnpm test` | 未跑（合并进 `feat/v1.5-05-ade-execution` 之后统一跑，见该分支的证据） |

变异检查共 14 项（M-A 至 M-N），每一项都有对应用例失败，明细分列在上面各条里。做法同 §1：临时改源码、跑、从字节副本恢复，最后核对三个源文件与修正后的内容逐字节一致。

**补记（合并时发现）**：`SCHEMA_VERSION` 升到 40 之后，除迁移测试之外还有 7 个文件钉着版本号或迁移清单：`ade-db-maintenance`（5 处）、`agent-session-store`、`bot-manager-cost`、`contract-v12-v14`（版本号 + 迁移清单）、`core-02-profile-planner`、`manager-task-contract`（版本号 + 末条迁移）、`runtime-executor-integration`（版本号 + 迁移版本清单）。工人按任务书只跑了 `db-migration-*.test.ts`，主控的 28 文件回归也不含它们，两边都漏了；是合并后跑更大的回归才暴露的（2 条失败），按上一版 38→39 的惯例全部改成精确的 40 并在清单末尾追加 `[40, 'workflow_run_records_v40']`。这一处说明「升 `SCHEMA_VERSION` 要跑全量」应写进做法，而不是只跑迁移文件。

### 5.9 仍未验证的范围（在 §3 基础上更新）

- 真实的应用退出再启动（只做了协调器实例重建与真实双进程登记）。
- 检查点 / 回执落库、崩溃恢复（AT08）、租约续期与接管：未做。**当前崩溃后运行不能在新实例里续跑**（§5.3）。
- 取消意图、条目投影在真实跨进程竞争下的锁冲突行为（§5.5 末）。
- 真实 ADE 执行端口、桌面端：未涉及。

### 5.10 需要用户决定的事

1. **要不要给数据库连接设全局 busy timeout**。这一轮只在运行登记这一段临时设了 500ms。其它写入（取消意图、条目投影，以及将来任何第二个进程的写入）在锁冲突时仍是立刻报 `database is locked`。设全局（例如 2–5 秒）是 SQLite 多进程的常规做法，代价是别的进程长时间握着写锁时主线程会同步等待那么久。这是应用级决定，没有擅自改 `openDatabase`。

### 5.11 第五轮复审修正 WF-12：请求摘要纳入归属 Task（主控，2026-12-19，`fix/v1.5-05-review-wf09-12`）

- **问题**：WK05 的去重按（项目、requestId）加内容摘要，摘要里没有归属 Task。另一个 Task 用同一个 requestId 提交同样的 Kit、输入、模型配置、预算、目标，被判成同一份请求：`startRun` 不报错，返回第一个 Task 的运行（`deduplicated`），第二个 Task 名下一行也没有。
- **改成**：`runRequestDigest` 增加归属 Task（`task: taskId ?? null`），`startRun` 传入校验过的 `taskId`。内存、库、撞唯一约束三处裁决比的是同一个摘要，不用分别改。不挂 Task 的运行与挂了 Task 的运行摘要也不同。
- **用例**（`v15-05a-coordinator-integration.test.ts` 的 WF-12）：同项目另一个 Task 复用 requestId → `RequestConflictError`（`REQUEST_CONFLICT`），库里只有一行、第二个 Task 名下没有运行；换新 requestId 照常启动；重建协调器实例之后，同 Task 原样重发拿回原运行（`deduplicated`），第三个 Task 复用 requestId 同样报冲突。变异（在 `f7cc30a` 上做）：摘要去掉归属 Task → 用例失败，没有抛冲突；变异时打印了返回的关联，第二个 Task 拿回的是 `deduplicated`、归属第一个 Task 的运行。
- **决定——摘要算法变了，不做旧摘要兼容**：修复前落库的 `request_digest` 不含 Task；同一个 Task 原样重发一个修复前登记的请求，现在报 `REQUEST_CONFLICT` 而不是去重。依据是生产库里没有这样的行：dev（`7486c95`）上没有任何生产代码构造 `WorkflowRunCoordinator` 或调用 `startRun`；集成分支的宿主入口（`workflow-host.ts`）还没合进 dev，四个工具也没登记进工具面。这是查代码得出的，没有打开应用数据库核对。不新增迁移，`SCHEMA_VERSION` 不变。运行标识的算法没动——它决定重启后同一请求得到同一个标识。
