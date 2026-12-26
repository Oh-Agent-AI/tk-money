# TK-Money V1.5 管家自主运营（Manager Autonomous Operations V1.0）· 集成证据

规格：`docs/TK_MONEY_V1.5_MANAGER_AUTONOMOUS_OPERATIONS_SPEC_V0.1.md`。
基线：`dev` `25666e8`；集成分支 `feat/v1.5-manager-autonomous-operations`（worktree `.worktrees/mao-spec`），规格提交 `27acb00`。
最终代码冻结树：`21054b3`（集成分支合并 `dev` `d1e830f` 之后的合并提交；全量回归在其上 0 失败，见 §四。`2343db1` 是合并 dev 之前的冻结树，其上全量也 0 失败；最后的证据文档提交是 docs-only，不改代码树）。

四个工作包各自的证据文档（独立文件，保留原样）：

- 包 A：`docs/TK_MONEY_V1.5_MAO_A_EVIDENCE.md`
- 包 B：`docs/TK_MONEY_V1.5_MAO_B_EVIDENCE.md`
- 包 C：`docs/TK_MONEY_V1.5_MAO_C_EVIDENCE.md`
- 包 D：`docs/TK_MONEY_V1.5_MAO_D_EVIDENCE.md`

## 一、提交图

| 顺序 | 提交 | 内容 |
|---|---|---|
| 1 | `27acb00` | 规格提交（dev `25666e8` + 新 SPEC） |
| 2 | `a3dabd6` | 包 A 分支头 `feat/v1.5-mao-a-identity`：`MANAGER_DUTY` 常驻块、新技能 `autonomous-operations`、三处提示词改写 |
| 3 | `1940b55` | 合并 A（无冲突） |
| 4 | `3d93e99` | 包 C 分支头 `feat/v1.5-mao-c-delegation`：`delegate_member_work`、宿主渲染 @ 消息、成员回复、群聊动态、迁移 61、版本钉子 |
| 5 | `72c0ec0` | 合并 C（无冲突） |
| 6 | `e8cb263` | 包 B 分支头 `feat/v1.5-mao-b-verify`：能力结论四档 `stale`、引擎身份 `engineIdentityKey`、启动自动重握手、真实成功刷新、交付实测、绑定门、去重 |
| 7 | `d317965` | 合并 B（唯一冲突 `manager-executor.ts`，手工解，见 §二） |
| 8 | `8fedb48` | 集成修正：C 的委派测试夹具补 `engineIdentityKey` 与 `MEMBER_DELIVERY_CONTRACT_VERSION`（否则被 B 的交付实测门拒） |
| 9 | `9a82add` | 集成修正：`v1.5-manager-team-roster` C1 比较去掉 B 新加的 `engineLiveTest` 并断言其存在 |
| 10 | `178bd36` | 包 D 分支头 `feat/v1.5-mao-d-obligation`：义务状态机、失败再入、事件文本、【未完成的 CEO 请求】、开场简报、MAO-11 审计 |
| 11 | `31aa347` | 合并 D（无冲突） |
| 12 | `3616881` | 集成修正：`delegate_member_work` 缺省来源消息改走 `ceo_request` 事件 payload 的 `obligationId` → 义务来源（补用例 D4b） |
| 13 | `1c54e91` | 集成修正：B2 测试在并行负载下超默认 5 秒，显式 20 秒超时 |
| 14 | `2343db1` | 集成修正：非推理引擎（`local_builtin`/`cli_mmx`）豁免交付实测绑定门；更新两处全量里暴露的旧断言/漏钉子（`runtime-cli-lifecycle` 文案、`runtime-executor-integration` 迁移列表补 61） |
| 15 | `74f9a4c` | 集成证据文档（`2343db1` 全量结果） |
| 16 | `21054b3` | 合并 `dev` `d1e830f`（蜂群调度 A/B、zcode 风格管家决策卡、secrets 缓存共 15 个提交）；冲突手工解（`manager-events.ts`、`manager-runtime.ts`，见 §二.9）；**最终代码冻结树** |

## 二、集成的决定与解释

1. **合并 B 时 `manager-executor.ts` 的冲突**（`d317965`）：C 在 `performTeamMemberInvite` 之前加了 `recordMemberLifecycleNotice`（建成员 / 停用的群聊系统动态）；B 把 `performTeamMemberInvite` 改成「只读预检 `prepareTeamMemberInviteReadiness`（manager 开关 / Runtime / 预算 / 去重 / 工具授权）→ 事务外自动交付实测 → 事务内建成员」并新增 `findDuplicateMemberCandidates` 等。两边的 import 与函数都保留：C 的 `recordMemberLifecycleNotice` 保留，B 的预检与去重块保留；`recordMemberLifecycleNotice` 仍挂在 `createManagerActionTool` 的回执后钩子（`team_member_invite` / `team_member_deactivate` applied 后），它使用的回执字段（`memberId`、`displayName`、`created`、`status`）两边都一致。
2. **C 的委派测试夹具对齐 B 的门**（`8fedb48`）：C 的包先于 B 写成，夹具 `seedProtocol` / `seedLiveTest` 没带 B 新增的 `engineIdentityKey` / `contractVersion`，合并后被 `delegate_member_work` 的引擎门判为 `not_run` 而拒绝（8 条失败）。修法是夹具按 `buildRuntimeCapabilityProfile` 同口径写身份（`computeEngineIdentityKey`）与 `MEMBER_DELIVERY_CONTRACT_VERSION`，不是放宽产品门禁。
3. **D 指出的真实流程缺口：委派缺省来源消息**（`3616881`）：真实群聊发送时 `routeTeamSend` 先落占位 `team_messages` 行（`source_id` 为 NULL），`bot.send` 返回后才在 `linkAndCompleteBotResult` 回填 `source_id = userBot.id`；管家回合跑在 `bot.send` 内部，所以 C 的 `resolveDelegateSourceMessageId` 仅靠 `team_messages.id = ref` 或 `source_id = ref` 映射都会失败（模型省略 `sourceMessageId` 时被拒 `SOURCE_MESSAGE_REQUIRED`）。集成改为先读本回合 `ceo_request` 事件 payload 的 `obligationId`，经 D 的 `findObligationForCeoEvent` 拿到义务的 `sourceMessageId`（团队消息 id，D 建义务时用 `resolveCeoRequestSourceMessageId` 优先取 `teamSourceMessageId` 占位 id），再退回原映射（并补 `source_kind='bot_message'` 投影映射）。补用例 D4b：团队消息 `source_id` 为 NULL + 事件 payload 带 `obligationId` → 委派 applied，回合与委派消息的 `reply_to_id` 都指向该团队消息 id。
4. **非推理引擎豁免交付实测门**（`2343db1`）：全量暴露 `v15-05d-d5-e-ipc-integration` 的手工邀请（IPC `TEAM_MEMBER_INVITE`）在新门禁下失败——未指定引擎时 `pickTeamMemberRuntime` 回落到 `local_builtin`（默认角色绑定），而 `local_builtin` 不是推理引擎、永远不会通过「交付实测」。口径：绑定门只约束**推理引擎**的绑定；`local_builtin` / `cli_mmx` 是「尚未配置引擎」的成员（既有 `pending_runtime` 路线），允许创建；真正委派时 `memberEngineWorkReadiness` / `delegateRuntimeGate` 仍以 `verdict = unavailable` 拒绝。改在 `evaluateMemberEngineDeliveryVerification`：非推理引擎 `verified = true`（不改 verdict / liveTestStatus）。
5. **B 的 `get_team` 字段与团队层摘要**（`9a82add`）：B 在 `get_team` 的成员条目上加了 `engineLiveTest`（规格 §5.3），而 `buildManagementContext` 的团队层仍是原摘要；`v1.5-manager-team-roster` C1 的「逐项相同」断言因此失败。修法：用例比较时去掉 `engineLiveTest` 比基础字段，并逐成员断言 `engineLiveTest` 存在且 `runtimeId` 与成员一致；产品侧不改（管理上下文不重复算每个成员的实测状态，需要时模型用 `get_team` / `get_runtime_capabilities`）。
6. **B2 超时**（`1c54e91`）：B2 写 4 个假 CLI、`detectInstalledRuntimes()` 起版本探测、并行走两遍重验；单跑约 2–4.7 秒，24 文件并行时超默认 5 秒。给该用例显式 20 秒超时（不放宽任何断言）。
7. **全量暴露的两处旧断言 / 漏钉子**（`2343db1`）：`runtime-cli-lifecycle` 断言协议过期提示含「路径或版本已变化」——B 的 `resolveRuntimeProtocolState` 已按规格改成「引擎身份已变化，记录过期，需要重新握手验证。」（更新断言为新文案，实现不改）；`runtime-executor-integration` 的迁移版本列表漏了 61（补 61）。
8. **规格 §12 的待确认项按建议默认值实现**（用户「请开始执行」未逐项回复，各包证据文档记了各自的解读）：
   - 待确认 1（管家发起创建 / 换绑时自动实测）：B 在 `performTeamMemberInvite` 事务外先做只读预检，再对未通过交付实测的引擎调用既有 `authorizeManagerModelCall` 接预算与费用授权，自动跑一次 `runMemberDeliveryLiveTest`；费用门禁拒绝 → `approval_required` 回执 + 待办卡（`TEAM_DELIVERY_TEST_APPROVAL_REQUIRED`）；失败 → `rejected`（`MEMBER_RUNTIME_NOT_VERIFIED`）带原因。
   - 待确认 2（迁移 61）：两表 + `member_work_turns` 五列（规格四列之外加了 `delegation_message_id` 供成员回复 / 失败消息 `reply_to_id`）；`SCHEMA_VERSION` 60 → 61；版本钉子更新（各包证据有清单）。
   - 待确认 3（新动作 `delegate_member_work` 与 `assign_member_work` 并存）：`assign_member_work` 原语义与回执不动。
   - 待确认 4（`MANAGER_DUTY` 第六个带键块）：`duty` 为带键块，`LEDGER_BLOCK_KEYS` 加入；会话上下文台账相关断言从五个说明块更新为六个。
   - 待确认 5–9：交付实测取代最小 JSON 推理成为 `runRealProbe` 默认 runner（`testRuntimeConnectivity` 保留）；引擎身份 `engineIdentityKey`（内置 DSH 用版本 + 入口/清单内容哈希，外部 CLI 用路径 + 版本；旧记录无身份按过期）；绑定门与去重收紧；`sourceMessageId` 可省略（宿主从 `ceo_request` 事件兜底，见 §二.3）；「已满足」只由宿主事实写入（`satisfied` 只由关联任务 `done` / 被签收或问询回合 `succeeded` 写入，管家回复自称不算）。
   - 待确认 10（MAO-11）：只出审计清单（包 D 证据文档），未改任何确认门槛。
9. **合并 dev `d1e830f` 的冲突与合并后验证**（`21054b3`）：准备合 dev 时发现 `dev = origin/dev = d1e830f`，比分支基线 `25666e8` 多 15 个提交（蜂群调度 A/B、zcode 风格管家决策卡 `request_decision` / `decision_resolved`、secrets 缓存等）。`git merge dev` 后两处冲突手工解：`bot/manager-events.ts` 保留我们的「继续解决」块并加上 dev 的 `decision_resolved`、`task_blocked` 两段；`bot/manager-runtime.ts` 的 `OUTPUT_CONTRACT` kind 清单合并为同时含 `request_decision` 与 `delegate_member_work`，expectedVersion 行同样合并（`request_decision` 的 `ACTION_PAYLOAD_GUIDE` 条目自动并入）。合并后 `pnpm run typecheck` 通过；定向 42 文件 641 条全过（我们的 24 个测试文件 + dev 改过的 19 个测试文件，含 `v1.5-manager-decision-card`、`v1.5-swarm-*` 等）；随后在冻结的合并树 `21054b3` 上跑全量，0 失败（见 §四）。

## 三、验证记录（集成方实际运行）

环境：`export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"`（Node 24.22.3；vitest 3.2.7），在 `.worktrees/mao-spec` 运行。

| 轮次 | 树 | 命令 | 结果 |
|---|---|---|---|
| 包 A 独立复跑 | `feat/v1.5-mao-a-identity`（`a3dabd6`） | `pnpm test bot-turn-ledger bot-turn bot-manager-runtime bot-manager-events bot-runtime management-skills v16-manager-member-loop v1.5-runtime-capability-profile` | 8 文件 193 条全过 |
| 包 C 独立复跑 | `feat/v1.5-mao-c-delegation`（`3d93e99`） | `pnpm test v1.5-manager-delegation db-migration-v61 bot-manager-actions bot-manager-policy bot-manager-executor bot-manager-runtime` | 6 文件 83 条全过 |
| 包 B 独立复跑 | `feat/v1.5-mao-b-verify`（`e8cb263`） | `pnpm test v1.5-mao-b-verify v1.5-runtime-capability-profile runtime-setup-ipc v1.5-host-policy-defaults v1.5-member-runtime-by-profile agent-session-service bot-manager-executor bot-management-tools` | 8 文件 145 条全过 |
| 包 D 独立复跑 | `feat/v1.5-mao-d-obligation`（`178bd36`） | `pnpm test v1.5-mao-d-obligations v1.5-manager-delegation manager-event-recovery bot-manager-events opening-brief bot-management-context` | 6 文件 58 条全过 |
| 集成 A+C | `72c0ec0` | `pnpm run typecheck`；定向 13 文件 | typecheck 通过；246 条全过 |
| 集成 A+B+C | `8fedb48` | `pnpm run typecheck`；定向 19 文件 | typecheck 通过；352 条全过（首轮 8 条失败 = 夹具未带身份 / 契约版本，修后全过） |
| 集成 A+B+C+D | `2343db1` 前 | 定向 24 文件 | 418 条中 1 条失败（B2 超时）；加超时后连同交付门测试 4 文件 48 条全过 |
| 全量第一轮（发现问题） | `1c54e91`（冻结） | `node node_modules/vitest/vitest.mjs run`（带磁盘守护，日志 `/tmp/mao-full-regression.log`） | 396 文件 3865 条：**3 失败 / 3855 通过 / 7 跳过**（1144.52 秒；最低磁盘余量约 6.7GiB，守护未触发）— 三条见 §二.3–7 |
| 全量最终轮 | `2343db1`（冻结） | 同上 | **392 文件通过 / 4 跳过（396）；3858 条通过 / 7 跳过 / 0 失败（3865）；1485.31 秒；磁盘最低约 6.4 GiB；EXIT_CODE=0** |
| 合并 dev 后定向 | `21054b3` | `pnpm run typecheck`；定向 42 文件（我们的 24 + dev 改过的 19，去重后 42） | typecheck 通过；641 条全过 |
| 合并树全量（最终） | `21054b3`（冻结） | `node node_modules/vitest/vitest.mjs run`（带磁盘守护，日志 `/tmp/mao-full-regression.log`） | **397 文件通过 / 4 跳过（401）；3917 条通过 / 7 跳过 / 0 失败（3924）；1058.63 秒；磁盘最低约 4.95 GiB；EXIT_CODE=0** |

各包的变异检查结果见各自证据文档（A：M1–M4；B：M5–M12；C：M13–M16、M20–M21；D：M17a/M17b/M18/M19a/M19b + 自定 3 项；全部 KILLED）。

## 四、最终全量回归

两次全量（命令均为 `node node_modules/vitest/vitest.mjs run`，带磁盘守护，`EXIT_CODE=0`）：

| 树 | 说明 | 文件 | 用例 | 耗时 | 磁盘最低余量 |
|---|---|---|---|---|---|
| `2343db1` | 合并 dev 之前（A+B+C+D + 集成修正） | 392 通过 / 4 跳过（396） | 3858 通过 / 7 跳过 / 0 失败（3865） | 1485.31 秒 | 约 6.4 GiB |
| `21054b3` | **合并 dev `d1e830f` 之后（最终代码冻结树）** | 397 通过 / 4 跳过（401） | 3917 通过 / 7 跳过 / 0 失败（3924） | 1058.63 秒 | 约 4.95 GiB |

说明：第一轮（`1c54e91`）的 3 条失败已修在 `2343db1`（见 §二.3–7）；合并 dev 后多出的 5 个测试文件、52 条用例来自 dev 的蜂群调度与决策卡提交，全部通过（见 §二.9）。两次全量的 4 个跳过文件一致（环境门控：真实机器 / 真实模型类用例）。最后一笔证据文档提交是 docs-only 提交，不改代码树。

## 五、未验证范围

- 真机验收（规格 §10：@ 成员正常路径、故障路径复现原截图、升级后自动重握、失败再入）尚未执行；需要从新 dev 打包重启、真实引擎与真实模型。
- 真实模型是否按技能与提示词稳定选择策略未验证。
- 自动重握手在真实启动时的耗时与竞争、交付实测的真实花费与时长未验证。
- 新 `source_kind`（`manager_delegation`、`member_reply`、`delegation_failed`、`team_member_joined`、`team_member_deactivated`）的渲染层展示未做桌面点验。
- 推送到 `origin/dev`、清理旧 worktree 未做（合入 dev 按用户「可以合」执行；推送等用户发话）。

## dev 增量复核 · 管家排障与替补

本节以 `dev` 的 `b6518bb` 加本地修改为基线。上文的冻结树和全量回归结论只适用于原版本。

### 验收场景

在群里点名文案写手，请其给出一条文案。测试注入原成员引擎不可用的观测，并预先开启项目自动组队、授权免费使用替补引擎。群聊经 `routeTeamSend` 进入管家，模型返回值由脚本提供。测试要求第二次模型调用能看到宿主拒绝原因，后续模型调用能看到新成员 ID。只有该 ID 被用于真实委派和消息提及、替补回复关联委派消息且原请求满足时，整轮测试才通过。

| 范围 | 已验证或已实现的边界 |
| --- | --- |
| AUT-01、02 | 问询回执提供所需能力和已授权候选。运行中的宿主可在委派前对已安装、已登录且授权的会话引擎做零提示词协议复核，同一引擎五分钟内复用结果。关闭自动重验时不启动探测。 |
| AUT-03、07 | 单次问询可显式指定 temporaryRuntimeId。限 CEO 明确列出的免费或订阅引擎，复用团队投递计费和发送前复核。已验证原生会话可用于未做结构化交付实测的问询。正式任务不接受此覆盖。 |
| AUT-04 | 同一轮调度中，宿主能定位到引擎的不可用异常只隔离该引擎。已启动任务不取消，其他引擎可继续。无可靠范围的异常和预算阻断保留原停止规则。 |
| AUT-05、06 | 沿用组队授权、查重、独立身份理由和真实群聊提及。接手失败问询需原 sourceMessageId 和 retryOfTurnId。发送前明确失败可以重派，空回复、发送结果不明和取消不可直接重派。禁止重复接手。 |
| AUT-08、09、11 | 管家技能说明替补和跟进方法。两条任务派发入口复用状态、计划、依赖和执行能力检查。旧入口仍保留，未全面迁移业务规则。 |
| AUT-10 | 周期扫描在失败问询的原事件处理结束、请求仍需跟进且均已满 15 分钟后补提醒，每个请求至多一次。领取前再次检查是否已有接手或待决策事项。不自动重复调用成员。 |
| AUT-12 | 完成模拟模型与故障注入。环境检测到 codex-cli 0.172.0-alpha.2，未找到 agy、dsh、zcode 或 claude。未做真实异构模型、Electron 人工点验或真实经营交付。 |

### 复核命令

```sh
pnpm run typecheck
pnpm test v1.5-mao v1.5-manager-delegation v1.5-swarm v1.5-member-runtime-by-profile v1.5-team-lifecycle v1.5-manager-decision-card v16-manager-member-loop management-skills manager-event-recovery manager-cost-gate v1.5-task-control-contract hc16-runtime v15-05d-plan-entry-points v15-d5e-b2-runtime-and-routing rel-06-session-adapter-verification
pnpm test v1.5-mao-d-obligations
git diff --check
```

Node 与 Web 类型检查通过。定向回归 21 个文件、292 条通过，其中请求义务文件单跑 21 条通过，已计入上述总数。差异空白检查通过。未运行全量回归。
