# V1.5-05B 运行关联落库 · 交付证据

分支 `feat/v1.5-05b-run-records`（基于 `caffccb`）。规格依据：`docs/TK_MONEY_V1.5_ITERATIONS_REV1.3/05_ADE 执行与停止.md` §3.4 / §7.1 / §7.2、`00_共用约束.md` §7.2 / §11.1 / §11.2。

做了什么：`workflow_runs` / `workflow_items` 两张表（迁移 40）；存储层 `src/utility/db/workflow-runs.ts` + `AdeStore` 薄封装；协调器（`src/utility/workflow/run.ts`）的去重裁决、取消意图、租约登记与状态投影全部改走数据库，`store: AdeStore` 成为必填构造参数，不做静默降级。检查点与回执落库、崩溃恢复（AT08）不在本轮。

## 1. 实际运行的命令与结果

环境（每条命令都带）：

```sh
export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"
cd /Users/em/project/tk-money/.worktrees/v1.5-05b-runs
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
6. **租约参数**：持有者 = 协调器实例标识（构造时生成 `coord_<12hex>`），版本从 1 开始，到期 = now + 30 分钟（`DEFAULT_RUN_LEASE_MS`）。规格没有给到期时长；本轮只登记不接管（接管与续期属崩溃恢复轮），30 分钟是保守占位：不干扰本轮任何测试，留给下一轮讨论。
7. **批次状态投影口径**（`workflowBatchStatus`，读时现算，不落库）：取消标记优先 → `cancelled`；全 `completed` → `succeeded`；全 `failed` → `failed`；无 `running`/`waiting_review` 且有 `needs_review` → `needs_review`；其余 → `partial`。规格「可运行项耗尽且仍有待处理项」没有精确定义状态集，我把 `running`/`waiting_review` 归为可运行、`needs_review` 归为待处理；仍在推进的批次（哪怕还没人成功）与混合终态都算 `partial`。已取消但条目全部已完成的运行也标 `cancelled`（取消标记优先于全成功）。
8. **投影写穿时机**：登记事务里全部条目写 `running`；drive 每次停靠（待审、完成、待处理、失败、取消）写；submitDecision / retryItem 把条目推回 `running` 时写；cancelRun 把待审条目改 `cancelled` 时写。写失败即抛错（本实例登记的运行一定有行，写不进去只可能是异常接管），不静默。
9. **外部实例读到的 RunStatus 口径**：`unresolvedCalls: []`、`drives: 0`、`outputs/gaps/pendingReview/receiptRefs/artifactRefs` 缺省。本实例读不到别的实例的内存回执账本与图线程，宁可诚实缺省，不拿本实例数据冒充。`RunStatus` 新增 `batchStatus` 字段（纯增量）。
10. **推进类操作对「库里已有、不在本实例内存」的运行一律抛错**（waitUntilQuiescent、submitDecision、retryItem、deriveRun、以其为父运行的 startRun），消息统一「运行 X（项目 Y）已登记在库，但不在本实例内存里；推进或恢复属下一轮，本实例不能操作它」。选抛错而不是 submitDecision 返回 `rejected` outcome：与 retryItem/deriveRun 现有的错误风格一致，`DecisionOutcome.reason` 联合类型保持不变（规格要求现有行为与错误类型不变）。status / cancelRun 对这类运行仍可用（投影 / 落意图后返回投影）。
11. **去重裁决顺序**照旧：清单校验 → 授权核对 →（新增）taskId 校验 → 计算 requestDigest → 内存去重 → 库去重（比对 digest）→ 父运行未决调用核对 → compile/planHash → 登记事务（撞唯一约束再按库里那行裁决）。taskId 校验放在去重之前：无效 Task 即使 requestId 已存在也拒绝（ fail fast；库存行不受影响）。
12. **registerWorkflowRun 的冲突识别**不用字符串匹配 SQLite 错误消息：插入失败后按（project_id, request_id）再查一次，查到即返回 `REQUEST_ALREADY_BOUND` + 已有行，查不到原样抛（例如 FK 指向不存在的项目）。
13. **测试夹具**：每个 `createRunFixture` 生成临时目录里的 SQLite 文件（不是 `:memory:`，为的是「两个连接打开同一文件」的用例），并把夹具 projectId 登记成真实 `projects` 行（FK 需要）；新增 `disposeRunFixture` 供 afterEach 清理。生产代码目前没有任何地方构造 `WorkflowRunCoordinator`（已 grep 确认），必填 store 只影响测试装配与下一轮的宿主接入口。
14. **v15-04-receipts 的「进程重启」用例按新规格适配**：重启后同一请求现在是 `deduplicated`（不再 `started` + 重新推进），恢复改由持有图线程的实例 `retryItem` 完成；断言没有降义——反而新增了「重启实例从库里投影读到 failed → completed → succeeded 全程与推进实例一致」的断言。这是任务书 B3 明确要求的行为变化，不是放宽。
15. **`ItemRunState` 改为 `WorkflowItemState` 的别名**、threadId 生成收敛到 `workflowThreadId()`：状态词汇与线程标识单一来源，协调器与存储层不会漂移。

## 3. 没验证的范围

- **真实进程级重启 / 双进程**：用的是「同一进程内两个协调器实例（内存独立）」和「两个 AdeStore 连接打开同一数据库文件」来模拟，没有 spawn 两个真实进程，也没有真实退出 Electron 应用再启动。
- **真正的并发竞争时序**：两个连接对同一（项目、requestId）的 INSERT 在测试里是顺序发生的。插入撞约束的裁决路径由 `db-migration-v40.test.ts` 直接两次 `registerWorkflowRun` 覆盖（M2/M8 显示约束在竞争路径上触发），但没有构造两个线程同时 INSERT 的锁竞争测试。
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
