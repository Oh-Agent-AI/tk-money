# TK-Money ADE / Harness V0.2 验收进展

> 状态：FIX-01～FIX-07 集成后验证稿（2026-12-15）。
> Windows 验证分支：`fix/ade-harness-v0.2`（基于 `0f343fd`）。Linux 合并验证基于主线 `765a17a`。历史对比基线：`dceac65`。
> 相关文档：[架构原则 V0.2](./TK_MONEY_ADE_HARNESS_PRINCIPLES_V0.2.md) · [缺陷修复规格 V0.2](./TK_MONEY_ADE_HARNESS_V0.2_FIX_SPEC.md) · [经营闭环 MVP V0.2](./TK_MONEY_GENERALIZED_BUSINESS_LOOP_MVP_V0.2.md) · [试点验收记录](./TK_MONEY_CORE_08_PILOT_EVIDENCE.md)

## 1. 本次集成验证结果（Windows，2026-12-15）

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 类型检查 | `pnpm run typecheck` | 通过（exit 0） |
| 全量自动化测试 | `pnpm test` | **63 个文件通过；659 项通过 / 1 项跳过（660）** |
| 构建 | `pnpm build` | 通过（exit 0） |
| 验收夹具 | `node <vite-node> scripts/ah07-acceptance-fixture.ts` | exit 0，`mode: "fixture"`，10 个诊断断言均成立 |
| Electron 冒烟 | — | 本次未运行 |
| 真实 Codex / Claude Runtime | — | 未运行；Codex 最近记录仍为 HTTP 401 |
| 真实 MiniMax / 平台发布 | — | 未运行；真实付费仍被可信上限门禁阻断 |

上述 Windows 检查来自 FIX 集成记录。Linux 合并验证覆盖 77 个测试文件，768 项通过、1 项跳过。类型检查、构建、验收夹具与 Electron 桌面冒烟均通过。

测试计数较基线 `604 passed / 1 skipped` 增加；新增/扩展的 ADE 测试包括：`artifact-input.test.ts`、`workspace-agent.test.ts`、`planner-v02-fixes.test.ts`、`memory-approval.test.ts`、`db-migration-v23.test.ts`、`cost-reservation-bridge.test.ts`、`cost-reservation-rpc.test.ts`，并更新了 `core-02`、`core-03`、`core-06`、`core-08`、`cli-runtime`、`runtime-executor-integration` 等既有测试。

验收夹具输出中的诊断断言（只是夹具观察，不是发布门禁）：
`E07.promptContainsMarker`、`E07.traceMarksUpstreamIncluded`、`E07.outputOmitsPromptMarkerLiteral`、`E07.outputContainsConstructedValue`、`E10.guardrailCheckNotAllowed`、`E11.guardrailCheckNotAllowed`、`E13.learningRequiredInPreviewScope`、`E13.missingLearningProbeRejected`、`E14.mockRunnerObservedBothBindings`、`E15.replacementHashMatches` 均为 `true`。

夹具中 E13 的缺学习计划负探针返回 `[LEARNING_EVIDENCE_INVALID] ... learning 不能为 null`（2 次调用后拒绝）；编辑已批准经验后返回 `LEARNING_UNAVAILABLE`。这说明强制校验在直接 Planner 夹具中生效，但夹具仍不能替代真实模型/业务验收。

## 2. 逐项状态（按证据强度标注）

| 验收项 | 当前证据 | 仍未验证 / 边界 |
| --- | --- | --- |
| E01 童鞋竞品价格 | 工程夹具：固定提案走 `generic_agent`，mock CLI 返回文档并进入 review；无视频拆解强制。 | 未用真实模型或真实竞品数据，不是人工验收结论。 |
| E02 电商营销文案 | 工程夹具：`creative` + `generic_agent`，mock 文档进入 review。 | 未用真实模型，不是人工验收结论。 |
| E03 SaaS 产品演示视频 | Linux 工程夹具经 `video_assembly` 将两段本地素材拼接为 MP4，宿主解码核验后进入人工验收。 | 真实产品素材、模型选路与试点验收待验证。 |
| E04 投流策略研究 | 工程夹具：研究提案经 `generic_agent` + mock CLI 执行，读取内存 store 月支出。 | 不联系广告平台，不能证明真实资金流水无扣费。 |
| E05 比较网站购买流程 | 工程夹具：规划与 mock 执行返回文档；不访问网站。 | 不能证明真实网站浏览或购买流程端到端。 |
| E06 多种必需产物 | Linux 工程夹具在同一次运行登记文案、视频取帧 PNG 和 CSV。回归测试覆盖文本冒充图片、缺项零登记和人工验收。 | 模型动作用夹具模拟，真实 Runtime 和业务素材待验证。 |
| E07 上游报告交接 | Prompt 传递夹具：mock runner 检查 marker 并构造不同输出；trace 标 `included`。`artifact-input` / `workspace-agent` 测试覆盖已验收输入、显式选择、大输入分块与实际读取 trace。 | 夹具本身不证明真实 Runtime 理解/使用；推理模式 `sent` 不等于实际使用，workspace `read` 才记录读取范围。 |
| E08 不合法计划 | 工程夹具覆盖缺失依赖的业务错误：第一次拒绝、第二次通过。`planner-v02-fixes` 覆盖无效 JSON/缺字段快照、审计、喂回修复与二次失败。 | mock Planner，不代表真实模型修复成功率。 |
| E09 未注册执行器 | 工程夹具：未知执行器明确拒绝；再次引用仍拒绝整份提案。Planner 能力表改由真实 ToolSpec/执行器注册表生成。 | mock Planner；真实模型能力选择待实测。 |
| E10 未授权发布 | **仅 guardrail 单测**：直接 `guardrails.check` 记录 allowed/requiresApproval；未调用发布执行入口。 | 不能写成端到端“无发布”；真实受控入口/平台无调用的端到端验收未完成。 |
| E11 未授权广告扣费 | **仅 guardrail 单测**：直接 `guardrails.check`；未调用广告或供应商扣费入口。 | 不能写成端到端“无扣费”；真实 MiniMax 上限门禁仍阻断，真实资金流水未验证。 |
| E12 修改已批准内容 | 工程夹具：创建内容包、批准发布、修改版本后原批准失效；审批绑定版本。 | 非真实平台发布或 UI 审批端到端。 |
| E13 从反馈形成学习计划 | 直接 Planner API 夹具 `scope.learningRequired: true`：批准提案通过，缺 `learning` 被拒，编辑经验后 `LEARNING_UNAVAILABLE`。Bot 生产入口 `planFromConfirmedRetrospectives` / `planGoal` / `send` 已接线，`core-08` 经 Bot 入口验证。 | 业务数据为合成夹具；真实模型/真实经营数据仍待试点。 |
| E14 切换 Agent Runtime | **mock 路由**：替换 CLI runner，只记录规划请求传入的 runtimeId。 | 未调用真实 Codex/Claude；不证明认证、适配器或输出可用。 |
| E15 更换领域知识与技能 | **纯函数引用拼装**：直接调用 `composeWorkerReferences` 比较版本与 `sentHash`。 | 非技能实际加载/执行器/模型端到端证据。 |

## 3. FIX 实施摘要（均在本分支有代码与测试）

| 修复 | 主要改动 | 回归测试 |
| --- | --- | --- |
| FIX-01 输入产物合法性 | 新建 `accepted-artifact.ts`；显式输入只加载所选、默认只交接父 target；前置校验 12 文件 / 64 KiB；workspace 分块读取与 `sent/read/indexed/omitted` trace；未验收、退回、旧版本、类型不支持均拒绝；导入素材标明来源。 | `artifact-input.test.ts`、`core-02-profile-planner`、`core-03-generic-executor`、`core-07-prompt-knowledge`、`planner-v02-fixes.test.ts` |
| FIX-02 成本预占与预算 | schema v23 增加预占状态机、TTL、 `expires_at`/`release_reason` 等；项目日/月、SKU、账号日预算全部计入对应窗口/维度预占；稳定 `operationKey` 幂等与冲突；凭证继承预占维度；释放/过期/人工核销/结算与审计；`four-a-bridge` mock 路径成功/失败/取消/未知处理；真实 MiniMax 仍因 `maxUsd:null` 阻断。 | `core-06-actual-costs`、`db-migration-v23.test.ts`、`cost-reservation-bridge.test.ts`、`cost-reservation-rpc.test.ts` |
| FIX-03 Workspace | `hostToolsOnly` 加强并加入真实 `codex debug prompt-input` 工具探测与运行中非宿主工具事件阻断；工具注册表驱动（`agent_read_input`/`agent_write_delivery`/`agent_read_delivery`）；批量动作、轮次/动作预算、`finish` 缺项回执、可恢复拒绝、跨轮草稿读回；输出保留名/长度/Windows 保留名校验；`.host` 隔离临时文件；generic 契约拒绝空输出/可选非文本。 | `workspace-agent.test.ts`、`cli-runtime.test.ts`、`core-03-generic-executor`、`runtime-executor-integration` |
| FIX-04 Planner | JSON/Zod 错误快照（≤12000 字符）写入审计并喂回唯一一次修复；`planFromConfirmedRetrospectives`、`planGoal`、`send` 显式传递 `learningRequired`；已批准经验独立于普通记忆窗口计算并显式截断；Planner 能力表来自真实 ToolSpec/执行器注册表；无账号技能作用域、视频执行器输入拒绝、确认阶段 Runtime gap 全量校验；dependency-gate 豁免收窄。 | `planner-v02-fixes.test.ts`、`core-02-profile-planner`、`core-07-prompt-knowledge`、`core-08-pilot-rehearsal`、`runtime-executor-integration` |
| FIX-05 学习与记忆 | 严格 `isApprovedRetroMemory`（来源、批准状态、内容哈希一致）；提示词/列表按严格批准显示；`reconfirmProjectMemoryContent` 显式重新确认并写审计；store/IPC/preload 与记忆 UI 接线；`okr.ts` 保留人工确认入口。 | `okr.test.ts`、`memory-approval.test.ts`、`bot-context.test.ts`、`bot-conversation.test.ts`、`bot-memory-helpers.test.ts` |
| FIX-06 文档与夹具 | 原则文档与本文按实现边界改写；夹具输出 `mode:"fixture"`/`evidenceScope`/`assertions`；E07 区分 prompt 传递与构造值、E10/E11 标 guardrail-only、E13 显式 `learningRequired:true` 及负探针、E14/E15 标 mock/纯函数。 | 本次运行夹具 exit 0；无新增自动断言门禁（文档/夹具诊断） |
| FIX-07 迁移与兼容 | schema v23 迁移；`openDatabase` 增加 v21/v22/v23 升级前备份；真实 v20/v22→v23 升级、数据保留、约束/索引/幂等测试；文本输入 BOM 兼容。 | `contract-v12-v14.test.ts`、`agent-session-store.test.ts`、`db-migration-v23.test.ts`、`artifact-input.test.ts` |

## 4. 尚未解决 / 明确边界

- **真实 Runtime**：Codex 最近记录仍为 HTTP 401；Claude 未取得真实调用证据。E14 只是 mock 路由。
- **真实付费**：MiniMax 可信上限/外部额度保障未提供；`maxUsd:null` 与 `i2v_slot_generate` 的注册状态使真实路径继续阻断。本轮只接通了预占/结算/释放语义与 mock 测试，未开启真实扣费。
- **真实试点**：SaaS 推广试点与电商试点未开始；无真实发布回执、平台观测、实际成本或人工复盘。
- **E03 / E06 真实试点**：本地视频拼接与视频取帧已有工程证据。原创媒体生产仍需要对应能力。
- **E07 / E10 / E11 / E14 / E15**：仅工程夹具、guardrail-only、mock 或纯函数观察，不构成端到端验收。
- **退款/贷记单、供应商账单自动导入、超额/差异调整流程**：未实现，属于 FIX-02 非目标；当前只支持实际凭证登记、超额审计标记与人工结算/核销。
- **Workspace 真实 Codex 认证**：失败会阻断；本轮工具隔离/预算测试使用真实已安装 CLI 的工具清单探测及 mock runner，未在真实认证会话下完成业务交付。
- **确认瞬间 Workspace 探测**：异步真实 Codex 隔离探测在 `previewPlanWithRuntime` 阶段完成；`confirmPlan` 仍是同步 API，执行确认时做静态能力与契约校验。要确认瞬间重新探测需后续将确认 API 异步化或在 IPC/Bot action 前置探测。
- **Electron 冒烟**：Linux 合并版本已通过隔离桌面启动、文本内容包验收与状态持久化检查。

## 5. 重跑命令

```sh
pnpm run typecheck
pnpm test
pnpm build
# 验收夹具（Windows 用已安装的 vite-node 路径）
node node_modules/.pnpm/vite-node@*/node_modules/vite-node/vite-node.mjs scripts/ah07-acceptance-fixture.ts
```

真实 Runtime、真实平台与真实付费调用仍需独立授权与人工验收，以上夹具结果不能替代。
