# V0.2 第一阶段验收报告（P0-a / G2 / G14 / P2 与 §9 真机发布门槛）

> 日期：2026-12-27  
> 被测代码分支：`feat/engine-interaction-v0.2-r2`（含 `9a6cf25` 基线、P0-a `c849037`、G14 `8130b91`、G2 `21a50f5`、P2 `d3734db` 及本阶段真机根因修复链）  
> 证据目录（本地未跟踪，不入库）：`artifacts/engine-remediation-v0.2-s9-agy/`（截图 01–06、`s9-nine-checks.json`、隔离运行库副本位于 `/tmp/tk-s9-agy-run`）  
> 隐私说明：本文不含真实用户项目数据、密钥或本机绝对用户路径；隔离库内项目/成员/消息 id 均为本次临时隔离测试生成。

## 1. 实施内容清单

| 包 | 提交 | 交付摘要 |
|---|---|---|
| 方案基线 | `1acb509`、`da4cf7a` 等 | 入库 V0.2 方案与第二阶段分包任务书（含并行文件边界） |
| P0-a Codex 双路径补全 | `c849037` | `requiresPromptSchema` 改为 9 关键字白名单 + fail-safe（任何未知约束关键字一律走 Prompt）；12 条真实业务契约快照断言（3 条原生：`CONNECTIVITY_INFERENCE`、`STORYBOARD_ENRICHMENT`、`CREATIVE_SCRIPT_POLISH`；其余走 Prompt）；提取 `codex-errors.ts` 统一额度判定，一次性与会话车道共用 |
| G14 Runtime 解析统一 | `8130b91` | `resolveRuntimeForTaskLike` 统一五级解析；迁移 `plan-validation`/`planner`/`preflight`/`apply-review`；`resolveTaskRuntime` 原返回与执行端语义不变；执行器拒绝原因附解析来源与目标 Runtime，不静默换引擎 |
| G2 非原生 schema 车道契约 | `21a50f5` | `service.ts` 对 `structuredOutput !== true` 驱动在 prompt 末尾统一拼完整 JSON Schema（首次与修复回合均生效，user 事件只存原话）；一次性 `cli_zcode`（CLI transport）与 `cli_gemini` 补拼 `[OUTPUT CONTRACT]` |
| P2 错误分类与自主恢复 | `d3734db` | 新增 `src/shared/engine-failure.ts`（13 种 `EngineFailureKind`、attached `failure` 挂接、`classifyEngineFailure`、`RUNTIME_ERROR_MATCHERS`、`engineRecoveryPolicy`）；驱动/会话/执行器挂接；`task_failed` 与 `member_turn_finished` payload 带 `failure`/`failureKind` 且事件渲染可见；`get_team` 增 `targetRuntime`/`lastFailureKind`/`failureKind`，`get_runtime_capabilities` 增 `failureKind`/`recoveryHint`；管家提示词补恢复与授权边界指引；幂等/边界测试 46 条（3 个新文件共 46 条） |
| 跨包断言对齐 | `dbc7f24` | 额度提示两车道统一为 `中文提示\n原始错误：<原文>`，P0-a 断言对齐并补 `readAttachedEngineFailure(...).kind === 'quota_exhausted'` |
| 真机根因修复 R1 | `d7b5fa3` | 问询确定性引擎/模型拒绝错误（含 `stop==='error'`）落 `failed`（此前误落 `uncertain` 导致 `canRetryInquiry` 拒绝替补接手）；`timeout`/`result_unknown`/`unknown` 保持 `uncertain` 先对账；显式 `sourceMessageId` 支持按 `source_id` 映射团队消息；修正 2 处 G14 漏跑的 `plan-preview-*` 旧不同源测试夹具 |
| 真机根因修复 R2 | `afabb4e` | 回合进行中 `team_messages.source_id` 尚未由 `bot.send` 回填时，显式 `sourceMessageId` 还可经义务表 `source_event_id`（`ceo_request:<botMsgId>`）反查到真实 `tmsg_` id |
| agy 一次性实测修复 + 模型分类 | `f9a5de1` | `cli_agy` 一次性参数增加 `--settings '{"permissions":{"deny":["command(*)"]}}'`（修复 12-26 以来 agy 模型试跑 `run_command` 被自动拒绝导致空输出/缺 summary、body 的根因）；`Unknown model ID` 归类为 `model_unavailable` |
| 问询回合终态即时唤醒管家 | `9a91f5d` | 修复成员问询事件永久滞留 `pending` 的系统缺口（10 分钟 `windowMs` 频控返回 `rate_limited` 后无定时器重试，且问询 `wakeWorkflow=false` 不触发工作流收尾回调）：`drain` 增 `ignoreWindowMs`（仅跳窗口合并，不忽略 `next_attempt_at` 退避），问询回合真实终态入队事件后 100ms 防抖经 `ManagerTurnGate` 串行唤醒 `processManagerEvents` |
| ACP 权限拒绝回包协议修复 | `6664167` | `handlePermission` 非 allow 时优先选 `request.options` 中 `reject_once`/`reject_always` 的 `selected` 选项，仅无 reject 选项时兜底 `'cancelled'`（原代码一律回 `cancelled` 把权限拒绝当成整回合取消，导致 agy 挂起 2 分钟以上不结算） |

## 2. 测试与变异验证记录

环境前缀：`PATH` 首位放 Node v24.22.3（`~/tools/node-dist/node-v24.22.3-darwin-x64/bin`），并加入 `/tmp/tk-test-bin`（内含指向 `~/tools/ffmpeg-evermeet` 的 `ffmpeg`/`ffprobe` 符号链接）与 `~/.local/bin`（`agy`）。

- 类型与构建：`pnpm run typecheck`（node + web）✅；`pnpm run build`（main/preload/renderer）✅；`git diff --check` ✅（各提交前均跑过，最终全量后复核）。
- 各包定向测试：
  - P0-a 子任务自报：`codex-schema-compatibility`（148 条）+ `cli-runtime`（41 条）+ `codex-app-server-session`（18 条）= 207 通过；13 个契约相关文件 283 通过。
  - G14 子任务自报：`runtime-resolution-unification`（11 条）及相邻套件通过（最初 3 个 ffmpeg 文件失败系子任务 PATH 缺 ffmpeg，主 Agent 补 `ffmpeg` 后全量回归确认通过）。
  - P2 子任务自报：3 个新测试文件（23 + 13 + 10 = 46 条）及 A–H 批次共约 700+ 条定向用例通过。
  - 合并树跨包定向：18 个核心测试文件（428 条，修正跨包额度断言后 179 条复跑通过）；本轮根因修复后 163 条、149 条、70 条、82 条批次全部通过。
- 变异检查（均先变红、恢复字节一致后复绿）：
  - P0-a 3 项（白名单键检查移除 → 75 红；`additionalProperties` 反转 → 18 红；会话额度分支删除 → 6 红）。
  - G14 3 项（成员偏好顺序下移 → 6 红；`resolveTaskRuntime` 忽略成员偏好 → 3 红；preflight 读回角色绑定 → 2 红）。
  - G2 2 项（会话拼契约条件禁用 → 2 红；CLI 拼契约条件禁用 → 2 红）。
  - P2 5 项（quota/rate 合并 → 3 红；`Individual quota reached` 去匹配 → 2 红；auth 自动重试 → 3 红；事件去 `failure` → 1 红；提示词去渲染 → 1 红）。
  - 真机根因修复新增 5 项（去确定性失败判定 → 红；去显式 `source_id` 映射 → 红；把 `timeout` 误归为确定性失败 → 红；`ignoreWindowMs` 失效 → 红；唤醒钩子禁用 → 红；ACP reject 分支禁用 → 红，共 6 项全过）。
- 全量回归：
  - 预-P2 基线（P0-a+G14+G2）全量：404 文件，4098 过 / 2 败 / 7 跳过。仅 2 败均为 `plan-preview-persistence.test.ts` 与 `plan-preview-runtime-ux.test.ts` 中钉死 `execution.runtimeId` 的草稿去测角色绑定撤销（G14 定向清单漏跑这两个文件，属旧不同源断言），已在 `d7b5fa3` 按未钉 `runtimeId` 草稿修正夹具并单测通过。
  - 最终 Phase 1 提交的全量回归：见第 5 节回填（在冻结树执行）。

## 3. §9 真机验收过程与发现的根因

真机驱动方式：Playwright `_electron` 启动本仓 `pnpm run build` 的真实 Electron 应用，参数 `--user-data-dir=<隔离目录>`（位于 `/tmp/tk-s9-agy-run/user-data`，**不触碰用户真实数据目录**）。所有预置条件通过 `window.ade` 真实 IPC 完成：

- 建项目、开启 Manager、确认订阅费用授权（`status=active`，origin=ceo）；
- `runtimes.verify(引擎, 'protocol')` 走宿主真实零提示词握手与适配器验证 → `verified`；
- `runtimes.runRealProbe(引擎)` 走真实 `runMemberDeliveryLiveTest` → `liveTest.status = 'passed'`；
- `team.inviteMember` 创建原文案写手，`member.saveRuntimePreference` 注入非法 `modelOverride = gpt-nonexistent-tk-s9-test-999`（该注入保留 runtime 级 liveTest/可用性档案不变，因此能通过 `delegateRuntimeGate` 委派预检，在真实模型会话里失败）；
- 在项目聊天**真实 textarea 输入并按 Enter 发送** `@文案写手 请给我个文案`（日志记录 `sendMode: 'ui-textarea-enter'`）；
- 脚本按里程碑自动截图并轮询真实库状态；关闭应用后在隔离库**副本**上运行 `scripts/engine-remediation-s9-replay.test.ts` 做第 9 项真实回放。

### 真机跑出的四个真实根因（全部已修复并回归）

1. **确定性模型失败被误标 `uncertain`**（Codex 轮 + agy 轮）：导致 `canRetryInquiry`（只认 `failed`）拒绝管家的 `retryOfTurnId` 替补委派（`INVALID_INQUIRY_RETRY`），第一轮中管家如实报告「替补接手未成功」。修复后确定性模型/引擎/授权拒绝落 `failed`，`timeout`/`unknown` 保持 `uncertain`。
2. **显式 `sourceMessageId` 漏映射与 `source_id` 回填时序**：模型显式传 `ceo_request.ref`（bot 消息 id）首回合被拒 `SOURCE_MESSAGE_NOT_FOUND`；一是显式分支漏做 `source_id` 映射，二是回合进行中 `source_id` 尚未回填，需经义务 `source_event_id` 反查。两处已修（修复后本轮未再出现该首回合拒绝）。
3. **问询回合完成事件无人即时唤醒管家**：`member_turn_finished` 在 Manager 回合内的 `tool.execute` pump 中产生，本回合已领完事件；回合外 10 分钟窗口频控又无定时器重试、问询不启动工作流回调，事件滞留 `pending`。修复即时唤醒后，原成员失败 → 管家自动恢复、替补交付 → 管家自动做交付后核验均即时接续（无需 CEO 再发消息或等 10 分钟）。
4. **ACP 权限拒绝回 `'cancelled'` 导致 agy 挂死**：替补 agy 尝试 `ls` 被宿主拒后，收到 `'cancelled'` 而非 reject option，会话 2 分钟以上无任何新事件。修复选 reject 后，真实 agy 复测从「>150s 挂死」变为 **5.8s `end_turn` 正常结算**；叠加问询提示词直答不调工具后，替补一次通过交付文案。

### 引擎额度口径（如实记录）

- 12-27 08:00 前后 Codex 0.178.0 额度曾恢复（实测 `codex exec` 成功），第二轮 Codex 完整业务链跑到：管家委派 → 原成员模型失败 → 管家自主建替补 → 替补 Codex 真实写出文案 → 义务 `satisfied`；但因当时尚无「即时唤醒修复」，替补交付后的核验事件停在 `pending`（未满足第 7 项，未计为通过）。
- 随后 Codex 额度在 01:44 UTC（08:44 本地）前再次触顶（报错 `You’ve hit your usage limit... try again at 10:52 AM`），分类器正确判为 `quota_exhausted` 并给中文提示，`liveTest` 如实记 `failed`，后续邀请被宿主 `MEMBER_RUNTIME_NOT_VERIFIED` 门禁正确拦截（验证了额度门禁的真实性）。
- 按 V0.2 §9 允许「改用可用引擎」的条款，最终完整九项在 **`cli_agy`（Antigravity 1.6.4，管家与替补均使用该引擎的真实 ACP 会话）** 上完成全链路通过。Codex 完整九项留待额度恢复后可同脚本复跑（脚本支持 `S9_ENGINE=cli_codex`）。

## 4. §9 九项验收结果（全部 PASS）

数据来自 `artifacts/engine-remediation-v0.2-s9-agy/s9-nine-checks.json` 与 01–06 截图读图复核：

| # | 验收项 | 结果 | 实测证据摘要 |
|---|---|---|---|
| 1 | 发现原成员无法执行 | ✅ PASS | 原文案写手回合状态 `failed`（消息 `Unknown model ID...`），`member_turn_finished` 事件 `status=processed`；截图 03 群聊显示 `未完成（failed）` |
| 2 | 判断具体失败原因 | ✅ PASS | 事件 payload `failure.kind = model_unavailable`（`failure` 摘要与 `failureKind` 均带）；管家回复明确说出「因配置了不可用的模型（未知模型 ID）无法打开会话」 |
| 3 | 查询其他可用成员及引擎 | ✅ PASS | 恢复窗口宿主真实执行并回喂了 `get_team` 与 `get_runtime_capabilities` 两个只读查询（事件流 `user` 回执段含 `read_team_after_fail` 等真实结果）；管家据此判断团队内无其他可用执行成员、Antigravity 默认配置已通过实测 |
| 4 | 在授权范围内创建替代 Agent | ✅ PASS | `team_member_invite` 动作账本 `status=applied`，新成员「文案替补」（`runtime=cli_agy`）真实落库；邀请审计 `mode=work, readiness=ready`；订阅预算预授权 active，未碰受保护操作 |
| 5 | 在项目群中实际 @ 新成员 | ✅ PASS | `delegate_member_work` 账本回执 `messageId` 对应真实 `team_messages` 行（`source_kind=manager_delegation`），正文含 `@文案替补 ...`；截图 05 可见群消息 |
| 6 | 新成员完成文案交付 | ✅ PASS | 替补回合 `status=succeeded`；`author_kind=agent` 的 `member_reply` 群消息真实写入（含完整中英双语短视频脚本正文，截图 05 全文可见） |
| 7 | 管家检查交付结果 | ✅ PASS | 替补的 `member_turn_finished` 事件被管家核验回合消费（`status=processed`）；核验后管家发出新回复确认结构完整并主动提醒「亲肤安全、无异味、可水洗」属通用占位卖点须以商品实际材质为准（无虚报）；截图 06 可见核验全文 |
| 8 | 原始请求正确关闭 | ✅ PASS | 替补委派 envelope 的 `retryOfTurnId` 精确等于原失败回合 id；`canRetryInquiry` 已转为 false（`inquirySuccessor` 生效）；`manager_request_obligations.state = satisfied` |
| 9 | 重复事件不重复建成员/派工 | ✅ PASS | 关闭 Electron 后在隔离库副本跑 `pnpm exec vitest run --config scripts/vitest.s9.config.mjs`：重放真实失败事件（`duplicate:true`）与全部 3 个已执行动作 `actionId`（2 次 delegate + 1 次 invite）后，`team_members=4`、`member_work_turns=2`、`team_messages=9`、`manager_action_ledger=3`、`manager_events=3` 与重放前完全一致 |

### UI/UX 读图观察（已读 02/03/04/05/06 截图）

- 正向：顶栏人数从 `3 人` 实时变为 `4 人`；失败系统行显示 `failed` 与分类标识；管家回复附带清晰的 `【本回合宿主记录】` 回执；右侧输入舱显示当前管家引擎 `Antigravity · 默认模型`。
- 改进候选（非本阶段门槛阻塞项，建议后续 UI 打磨包处理）：
  1. `member_reply`（成员交付正文）与 `manager_delegation`（`@` 委派）当前在时间线里都带灰色 `任务动态` 标签，视觉上把长文案正文显示成了一条缩进较深的任务动态行，且 Markdown 表格/标题符号在紧凑文本中显得密集（`讨论` 筛选可能因此漏掉成员文案正文）。建议把 `member_reply` 归为成员对话气泡（正文卡片/气泡展示）或明确区分「成员回复」与「系统动态」标签。
  2. 首轮存在模型偶发自写 `actionId`（如 `act_delegate_copywriter_2`）与非零 `expectedVersion` 导致首次 `delegate_member_work` 版本冲突、模型第二次重试才成功的情况（宿主冲突门禁工作正常且管家能自愈，非阻断）。可在提示词示例中更明确标注成员 `expectedVersion` 取值来源。

## 5. 最终冻结树全量回归

（在主 Agent 完成最终提交后填入冻结树 `pnpm test` 的实际通过/失败/跳过数字与命令。）
