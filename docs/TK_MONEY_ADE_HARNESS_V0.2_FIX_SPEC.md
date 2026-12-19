# TK-Money ADE/Harness V0.2 缺陷修复规格

> **状态：FIX-01～FIX-07 已在 `fix/ade-harness-v0.2` 实现并通过集成验证；真实 Runtime、真实付费与真实试点仍待验证。** 验证结果见 [验收进展 V0.2](./TK_MONEY_ADE_HARNESS_VERIFICATION_V0.2.md)。  
> 日期：2026-12-15  
> 基线：分支 `docs/ade-harness-v0.2`，提交 `0f343fd`  
> 关联文档：[架构原则 V0.2](./TK_MONEY_ADE_HARNESS_PRINCIPLES_V0.2.md) · [验收进展 V0.2](./TK_MONEY_ADE_HARNESS_VERIFICATION_V0.2.md) · [V0.1 原则与改造清单](./TK_MONEY_ADE_HARNESS_PRINCIPLES_V0.1.md)

本规格只修复 V0.2 已实现能力中的正确性、安全性和证据链问题，不扩大架构范围，不新建 Agent Marketplace、通用 Workflow Engine、领域包平台或统一 Runtime 框架。目标是让现有 AH 工作包（AH-01 至 AH-07）在进入真实试点前先完成“安全与正确性收口”。

---

## 1. 问题清单

| 编号 | 问题 | 严重度 | 影响 |
|---|---|---|---|
| X-01 | `artifact-input` 允许未验收、被退回或已被新版本替代的资产作为显式输入；Planner 列出资产不带验收状态 | 高 | 未批准内容可进入下游 Prompt 和 trace，被标成“已核验输入” |
| X-02 | 多产物父任务的全部文本产物被自动加入子任务输入；合法上游 >64 KiB 或 >12 文件时下游必失败 | 高 | 合法任务无法执行；显式选择一个产物也无法避免 |
| X-03 | 成本预占未计入 SKU/账号预算；预占无时间窗口、状态、释放、TTL、结算；归属维度和幂等键不可靠 | 高 | 可突破 SKU/账号限额；失败后额度永久占用；重试可能重复扣费 |
| X-04 | `hostToolsOnly` 是 Codex 特性黑名单，不是真实工具隔离 | 高 | 模型可能调用未禁用的原生工具，绕过受控工作区入口 |
| X-05 | Workspace Agent 的轮次、错误处理、跨轮上下文与输出键安全性不足 | 中高 | 多输出合法契约无法完成；一次格式错误即结束；每轮无状态 |
| X-06 | JSON/Zod 不合法的计划没有被保存或喂回修复；只有业务校验失败才有快照 | 高 | AH-01“保留原提案并修复”对常见模型错误不成立 |
| X-07 | `learningRequired` 生产路径不可达；E13 夹具没有使用该标志 | 高 | “明确要求复盘驱动的计划”无法真正强制 |
| X-08 | 已批准经验被普通记忆窗口截断；编辑后清空哈希且无重新确认路径；记忆展示仅检查 hash 是否存在 | 中 | 模型可能误把待确认经验当批准经验，或无法引用已有经验 |
| X-09 | Planner/执行能力表、Runtime 能力、技能作用域、输入产物与确认校验不一致 | 中 | 模型看到的能力与真实授权冲突；部分输入被声明但未交付 |
| X-10 | 迁移备份缺 v21/v22；验收文档对 E07/E10/E11/E14/E15 及“退款/超额对账”的表述强于证据 | 中/低 | 升级不可回退；验收结论被高估 |
| X-11 | 输出键可撞宿主 `schema.json`/`output.json`；BOM 文本被误判格式不符；依赖门豁免过宽 | 低/中低 | 合法契约在模型调用后失败；部分合法 JSON 被拒 |

---

## 2. 总目标与非目标

### 2.1 总目标

- **G1**：只有已验收版本能作为受支持输入进入执行；Prompt、trace、验收使用同一事实。
- **G2**：成本预占与已发生费用按同一口径核对项目、账号、SKU、日/月窗口；预占有明确生命周期与恢复路径。
- **G3**：Workspace 工具隔离可验证，多产物契约可完成，错误可反馈，跨轮状态可恢复。
- **G4**：结构不合法的计划也能保留受限快照并参与一次修复；学习强制在生产入口真实生效。
- **G5**：能力、技能、Runtime 与输入校验来自同一注册表和同一个 helper，不再各写一份。
- **G6**：验收文档只陈述代码和测试真实证明的事；安全/资金门禁不放宽。
- **G7**：所有修复有自动化回归测试，迁移可回退。

### 2.2 非目标

- 不开放真实自动发布、自动广告扣费、绕过审批或真实 MiniMax 扣费。
- 不实现退款/贷记单、供应商账单 API 自动导入、完整 MGR-01～MGR-04 管理能力。
- 不新增平台 Connector、Executor、Runtime 类型；不建设 Agent Marketplace。
- 不把 1 MiB、64 KiB、8 轮等保护上限简单删除；只补前置校验、分页/批量能力与恢复路径。
- 不把工程夹具结果描述成真实 Runtime 或真实经营验收。

---

## 3. FIX-01 输入产物合法性与交接

### 3.1 现状

- `artifact-input.ts` 的 `inspect` 只拒绝 `missing_source` 和 `unplayable`；显式输入只要是同项目/可文本交接即通过。
- Planner 的产物索引取最近 20 个，不带 `verificationStatus`、产生任务状态、版本是否当前 target。
- 多产物父任务会把 `parentRun.artifactIds` 全部加入 `explicit`，再与 64 KiB/12 文件上限冲突。

### 3.2 需求

**FIX-01.1 定义唯一的“已验收产物”判定**

新增共享 helper（建议 `src/utility/acceptance/accepted-artifact.ts`）：

```ts
isAcceptedArtifact(store, projectId, asset): boolean
```

判定规则：

1. 资产属于当前项目，且 `verificationStatus` 不是 `missing_source`/`unplayable`。
2. 若 `asset.taskId` 为 null（导入素材）：允许作为显式输入，但必须提示“导入/未绑定任务”，不得标为“已验收上游”。
3. 若 `asset.taskId` 存在：
   - 产生任务必须存在、属于同项目、`status === 'done'`；
   - 且满足以下之一：
     - `producer.targetArtifactId === asset.id`；或
     - 该资产属于产生任务最近一次成功验收 Run 的 `artifactIds`，且该 Run 与 producer 当前 targetArtifactId 的 Run 相同，并检查该资产在当前任务执行契约的预期输出中（仅多产物 Run）。
4. 任何被拒绝的资产返回原因码，不得沉默。

**FIX-01.2 Planner 和执行使用同一判定**

- Planner 的产物索引必须带：`id, kind, versionNo, verificationStatus, taskId, taskStatus, isAccepted`。
- 只把 `isAccepted` 的产物放入“可引用输入”列表；未验收项可显示但标记不可选。
- `inputArtifactIds` 校验调用 `isAcceptedArtifact`，失败返回结构化错误码 `INPUT_NOT_ACCEPTED`。
- 运行时 `loadArtifactInputs`、`assertDelivery` 前的检查复用 helper，禁止只检查 `projectId`/`kind`。

**FIX-01.3 显式输入优先，默认只交接父 target**

- 若任务声明了非空 `inputArtifactIds`：**只加载这些 ID**，不再自动附加父任务兄弟产物。
- 若 `inputArtifactIds` 为空且有父任务：
  - 默认只交接 `parent.targetArtifactId`（仍受文本类和大小限制）；
  - 需要父任务其他已验收产物时，由模型显式写入 `inputArtifactIds`。
- 删除“多产物父任务自动把 run.artifactIds 全部加入 explicit”的行为。

**FIX-01.4 大小/数量前置校验与恢复路径**

- 约束保持：推理模式最多 12 个文本输入、合计 64 KiB；单文件 1 MiB 交付上限不变。
- 规划/确认阶段即按最终输入集合计算字节数与数量；超限返回 `INPUT_LIMIT_EXCEEDED`，附 `remediation`（缩小选择/摘要/使用受控工作区读取），不得等模型已调用后才失败。
- Workspace 模式通过 `agent_read_input` 支持分块读取（见 FIX-03）：输入 `{artifactId, offset?, maxBytes?}`，宿主按字节范围返回并记录已读范围；不能把整个大文件预先拼进每轮 prompt。Agent 需读取完整文件时由宿主控制总预算并提示。
- 推理模式无法分页时，必须通过前置错误给出明确修复路径，不能静默截断。

**FIX-01.5 Trace 区分发送与读取**

- PromptReferenceTrace / workspace 审计必须区分：
  - `sent`：进入 prompt；
  - `read`：Workspace 工具实际读取（记录 offset/size/sha256）；
  - `omitted`：因权限/类型/大小未提供。
- 推理模式只能声称 `sent`，不得在 UI/验收文档中写成“实际使用”或“已读取”。
- 父任务多产物只标记实际被选中的 ID；未选中的不进入 trace。

### 3.3 验收

- [ ] 同项目另一任务 `pending_verification` 草稿不能通过 `inputArtifactIds` 校验（规划、确认、执行三处都拒绝）。
- [ ] 被退回任务/id 已不是 producer 当前 target 的旧版本资产被拒。
- [ ] 父任务多产物：子任务显式选择 1 个时只加载 1 个；不选择时只加载父 target。
- [ ] 13 个文本产物或 >64 KiB 文档的前置校验返回结构化错误；显式只选一个可运行。
- [ ] Workspace 可分段读取大输入，记录已读范围；`sent`/`read`/`omitted` 可区分。
- [ ] 导入素材（`taskId=null`）可显式使用，但 trace 不得标作“已验收上游”。

---

## 4. FIX-02 成本预占与预算闭环

### 4.1 现状

- `guardrail-engine` 只给项目日/月 scope 加了 `pendingProductionUsd`；SKU/账号 scope 仍只取 `getDailySpend`。
- `pendingProductionUsd` 无日/月窗口过滤，无 TTL、状态、释放。
- `four-a-bridge` 只调用 `reserveProduction`，没有成功结算/失败释放；`maxUsd:null`、工具 planned 使真实路径全阻断。
- 预占的 `account_track_id`/`sku_id` 已存在于表结构，但结算时没有继承/校验。
- 幂等键由 runId/runTag 组成，重试不会复用。

### 4.2 需求

**FIX-02.1 预占状态机与表结构（迁移 v23）**

为 `production_cost_reservations` 增加：

- `status TEXT NOT NULL CHECK(status IN ('reserved','settled','released','expired'))`
- `expires_at TEXT NOT NULL`（创建时间 + 可配置 TTL，默认 24 小时）
- `resolved_at TEXT`、`release_reason TEXT`
- `updated_at TEXT NOT NULL`

状态转换（全部写审计）：

- `reserved → settled`：关联可信实际凭证且 `amount_usd` 已知；或人工确认结算。
- `reserved → released`：调用前失败、供应商明确拒单/取消且可证明未扣费、或人工核销并填写原因。**已绑定真实凭证的预占不能释放**（2026-12-19 复审修正 WF-06：供应商已经回执时金额可能还未知，释放等于宣称「未扣费」，同一业务键随后会重新预占、再调一次供应商；只能按实际金额结算，任何未结算状态下都一样）。
- `reserved → expired`：TTL 到期仍无结果；从“活跃预算占用”扣除但进入“待对账”列表，不静默删除。
- `expired → released`（2026-12-19 审核修正 FIX-01 补充）：过期不等于没执行。同一业务键（项目、供应商、operationKey）存在未对账的 `expired` 预占时不得重新预占，否则 TTL 一过就会对同一笔供应商操作再调一次。人工向供应商核实「该调用未执行、未扣费」并带 `confirmNotCharged` 明确确认后可以释放（必填原因，写审计）；已绑定凭证的只能按实际金额结算。释放后同一业务键可以重新预占；需要新候选时使用新的 operationKey。这个确认已接入 IPC（`PROJECT_COSTS_RESERVATION_RELEASE`，只认布尔 `true`）与费用面板（过期且无凭证的预占显示「核实未扣费（释放）」）。
- `released → expired`（2026-12-19 复审修正 WF-08）：「已释放」是人工宣称「供应商未执行、未扣费」。释放之后供应商迟到的凭证到了而金额未知，这个结论就被推翻了（调用确实执行了）：预占撤回释放、回到待对账，不能再按未扣费释放，同一业务键不能重新预占，只能按实际金额结算（`released → settled` 照旧）。护栏同时兜底：同一业务键下只要有一笔已绑定凭证而未结算的预占，不论它是什么状态都拒绝重新预占——修复之前留下的「已释放却绑定了凭证」的旧记录也不会再放行。不新增状态枚举，也不做数据迁移。
- `expired/released → settled`：迟到真实凭证仍可登记，重算/记录对账差异并写审计。
- `settled` 不得重复结算；如需调整走新的凭证/调整流程。

**FIX-02.2 预占计入所有预算维度与窗口**

- `pendingProductionUsd(store, scope, window)`：
  - 只统计 `status='reserved'` 且 `created_at` 落在窗口内（日：UTC 当日；月：UTC 当月）；
  - 支持 `accountTrackId`、`skuId` 过滤；
  - 已关联 `amount_usd` 已知凭证的预占不再以 max 值计入（实际费用由花费查询计入）。
- Guardrail 的项目日/月、SKU 日、账号日预算全部加对应维度预占。
- 预算校验必须同时用于 `check()` 与 `reserveProduction()`；预留成功后再次校验不能突破任一 scope。
- 修改时间窗口规则时必须同步更新 `getDailySpend/getMonthlySpend`，保持“发生在窗口内”口径一致。

**FIX-02.3 预占幂等与业务键**

- 新增可选输入 `operationKey`；稳定键由调用方提供，至少包含 `projectId、taskId、provider、shotId/步骤、输入内容哈希`，不得只含 runId/runTag。
- 相同 `(projectId, provider, operationKey)`：
  - 参数/上限一致 → 返回已有 `reservationId`，不得重复插入；
  - 参数不一致 → 返回结构化冲突错误；
  - 已 `released/expired` 时按策略允许新预占，但必须保留旧记录与原因。
- 向支持幂等键的供应商调用时透传同一业务键；不支持时明确记录风险。

**FIX-02.4 结算、释放、自动化与归属**

- `reserveProduction` 返回 `reservationId`（包括幂等命中路径，不只是新建路径）。
- `four-a-bridge` 必须按以下结构执行（仍在支付门禁内）：

```text
reserve → 调用外部生成
  ├─ 成功并得到实际回执 → recordActualCost({reservationId, ...}) → settled
  ├─ 明确失败/取消且未产生费用 → releaseReservation(id, reason) → released
  └─ 结果未知/超时 → 保持 reserved 或转待对账；不得静默释放
```

- 任何异常路径不得遗留悬挂预占；至少进入待对账状态并在 UI/API 可见。
- `recordActualCost` 校验 reservation 的 project/provider/account_track/sku/task/run 与调用者一致；凭证继承 reservation 的 `account_track_id`、`sku_id`、`task_id`、`run_id`，不得改用任务当前绑定。
- 现有“未知金额凭证”仍按原规则阻断；已接预占的未知金额凭证计入预占而非永久失败。
- 预占/凭证跨币种遵循 FIX-02 之外已实现的 `amountUsd` 折算；超额仍入账并记录 `exceededApprovedCap` 审计，不阻断已发生的真实费用登记。

**FIX-02.5 UI/API 最小可运维路径**

- 新增只读列表接口：`listProductionReservations(projectId, scope?)`，返回状态、上限、已创建/到期时间、task/run、receipt。
- 新增操作：人工核销 `releaseReservation`（必须原因）、人工结算 `settleReservation`；写审计；仅用户角色可调用。
- 成本面板显示“待对账/已预占”项；登记凭证表单可选已有 reservationId；不要求一次做完复杂财务工作台。
- 真实 MiniMax 路径仍保持阻断，直到可信 `maxUsd` 与 `capEvidenceRef` 提供；本规格不伪造额度。

### 4.3 验收

- [ ] 同一 SKU/账号连续两次各预占接近日上限的金额，第二次被拒；项目、SKU、账号三种 scope 都覆盖。
- [ ] 日切/月切后旧预占不再计入对应窗口；`expired` 转为待对账，不静默消失。
- [ ] 失败/取消释放后预算恢复；成功结算后以实际 USD 金额入账，不重复计入 max 预占。
- [ ] `recordActualCost` 使用未绑定 task 的 reservation 时仍保留 account/sku 维度；维度不一致被拒。
- [ ] 同 operationKey 重试返回同一 reservation；不同参数冲突报错；不存在 runId 驱动的重复扣费窗口。
- [ ] `four-a-bridge` 成功、超时、明确失败、取消四条路径各有测试，并验证审计与待对账列表。
- [ ] 真实支付仍未开放：缺可信 max/capEvidence/工具未实现时始终阻断，测试不得用测试夹具冒充真实扣费。

---

## 5. FIX-03 Workspace Agent：工具隔离、循环与契约

### 5.1 现状

- `hostToolsOnly` 只按 Codex 特性黑名单禁用部分工具；本机 features list 仍见 `computer_use`、`browser_use_external`、`browser_use_full_cdp_access`、`unified_exec_tty` 等启用。
- `workspace-agent` 固定两个工具分支，最多 8 轮、每轮一个动作，`finish` 占一轮；错误即终止；每轮 `--ephemeral` 新进程无上下文。
- 输出 key 与 `schema.json`/`output.json` 冲突；无保留名/长度校验。

### 5.2 需求

**FIX-03.1 真正的原生工具隔离**

- 新增 Runtime 能力声明（Adapter 提供）：`supportsWorkspace`、`nativeToolIsolation: 'allowlist' | 'none' | 'unverified'`。
- `hostToolsOnly` 不得再作为唯一安全依据。必须满足至少一种：
  1. Runtime 提供显式工具 allowlist/no-tools 配置，实际生效工具仅为宿主注册的 workspace 工具；
  2. 使用隔离的 `CODEX_HOME`/进程/配置，禁用所有非宿主工具并探测验证；
  3. Runtime 声明 `nativeToolIsolation:'unverified'` 时不得进入 workspace 模式，并给出结构化错误。
- 运行器必须监控 CLI 事件；发现未授权的原生工具调用即拒绝该次运行、记录审计、不登记产物。
- 规划确认前执行能力探测；旧版 Codex 不支持所需 flag 或用户自定义配置导致能力不可用时，提前拒绝并给修复建议。
- 增加真实 CLI 工具清单探测/集成测试（不能用仅断言 argv 的测试替代）。

**FIX-03.2 工具注册表驱动**

- 不再在 `workspace-agent.ts` 写死工具分支；建立 `WorkspaceTool` 注册项（id、风险、输入 schema、处理函数、权限/大小限制）。
- 初始工具：
  - `agent_read_input`：支持 `artifactId, offset?, maxBytes?`，返回分块和总大小/哈希；只读已验收输入。
  - `agent_write_delivery`：按已声明交付 key 写入草稿。
  - `agent_read_delivery`：按 key 分块读回当前草稿，支持修改。
- 可用工具列表由 `ToolSpec.allowedRoles`、任务契约和 Runtime 能力取交集，并在 prompt 中明确列出；未注册工具/越权角色返回结构化错误。

**FIX-03.3 轮次/动作预算与完成语义**

- 工具预算不再用“一轮只能一个动作”的隐式限制：
  - 一个模型回合可包含 1..N 个动作（建议上限 8），宿主顺序校验/执行；每个工具调用计入预算，`finish` 不占工具预算。
  - 系统配置/执行契约提供 `maxToolTurns`（默认 8，范围 1..32）与每回合/每次运行最大动作数；规划确认时验证必需输出数量 ≤ 允许动作预算。
  - 达到上限前无法完成时返回 `WORKSPACE_BUDGET_EXHAUSTED`，保留已 staged 草稿与审计，不无声失败。
- `finish` 时若缺必需输出，不得直接抛错终止；返回 `MISSING_OUTPUTS` 收据列出缺失 key，还有预算则继续，预算耗尽才失败。
- 格式错误、未知 key、读取未授权输入等可恢复错误返回错误收据并继续（每 Run 最多 2 次可恢复拒绝，之后失败）。安全违规（越权/路径逃逸/伪造哈希/取消/超时）立即终止并保持阻断。

**FIX-03.4 跨轮状态**

- 同一 Run 内下一轮必须能看到：上一轮动作、错误收据、已写草稿列表与哈希；支持 `agent_read_delivery` 读取完整草稿（分块，有上限）。
- 不再依赖每轮全新的 `--ephemeral` 进程从零开始；若 Runtime 支持持久 session，使用同一 session/thread；否则宿主在下一轮 prompt 中注入有界状态与回执，禁止只传 key/hash。
- 保证注入的状态不把"已读输入"误显示为“实际使用”。

**FIX-03.5 输出键与宿主文件安全**

- 宿主临时文件放入 `.host/` 或独立目录，不再占用交付键命名空间；输出 key 禁止 `schema`、`output`、`stage`、`turn-*`、`.host` 等保留名。
- 输出 key 校验：ASCII `[A-Za-z0-9_-]{1,64}`；拒绝 Windows 保留名（CON、PRN、AUX、NUL、COM1..、LPT1..）和路径分隔符；规划确认前校验，不能等调用模型后才失败。
- 交付写入使用独占文件、真实路径检查、哈希校验与清理策略；异常路径清理本次 Run 的临时草稿但不删除已登记产物。

**FIX-03.6 契约前置校验**

- `generic_agent` 至少有一个 required 输出；所有声明的输出 kind 必须属于该执行器支持集合，否则 `classifyExecution` 拒绝，不得把零输出或唯一可选非文本输出改成必需 document。
- 输出数量、key 合法性、输入数量/大小、Runtime/工作区模式在确认任务前校验并给出结构化错误。

### 5.3 验收

- [ ] `codex features` 每个平台/版本检查 + 运行事件监控：未授权原生工具调用被拦截，测试覆盖 `computer_use`/browser/`unified_exec_tty` 这类未禁特性。
- [ ] 8 个必需输出在 2 个回合内可完成；8 轮上限不再导致必然失败；缺必需输出 finish 得到错误收据并可继续。
- [ ] 一次未知 key/格式错误后可修复；超出可恢复次数或安全违规才终止。
- [ ] 第二轮可读回上一轮草稿并修改；每轮 prompt 可见动作/错误/草稿状态。
- [ ] `schema`/`output`/Windows 保留名 key 在计划确认或契约校验被拒。
- [ ] 大文档通过 `agent_read_input` 分块读取并记录已读范围；不再预先把全部输入塞进 prompt。
- [ ] Runtime 不支持隔离或缺少工作区能力时规划/确认阶段拒绝，而不是运行到一半失败。

---

## 6. FIX-04 Planner 重规划、上下文与能力一致性

### 6.1 现状

- JSON/Zod 错误在 `runStructuredCli` 内部抛出，`cliRes` 未赋值，审计 `proposal` 为空，修复 prompt 无坏提案。
- `learningRequired` 只被 core-08 测试手动传入；Bot 默认调用不传。
- 已批准经验从被截断的 `planMemories.filter(inPrompt)` 计算。
- Planner 资产索引无状态；能力表仍是旧角色表；无账号任务技能作用域校验短板；视频执行器接受但不用 `inputArtifactIds`；确认只对 pinned/workspace 重查 runtime。

### 6.2 需求

**FIX-04.1 结构化错误与修复轨迹**

- `StructuredCliError`/`runStructuredCli` 在 JSON 解析或 Zod 校验失败时附带受限原始输出和解析结果（截断上限，如 12,000 字符）与结构化 issues。
- Planner 在 `cliRes` 为空时也能将快照与 issues 写入 `plan.proposal_rejected` 审计，并把快照喂入一次修复 prompt。
- 第二次仍失败时保留最终提案（原始/修复后）与原因；截断要显式记录 `truncated:true`，不得把空字符串当快照。
- 修复只能一次；修复后仍须完整重新校验（不能沿用旧通过结果）。

**FIX-04.2 `learningRequired` 的生产入口**

- 提供显式入口（UI 按钮/Bot 命令/IPC 参数）"基于已确认复盘规划下一轮"，它把 `PlanScope.learningRequired=true` 传入规划并写入 plan preview/audit。不要恢复按自然语言关键词猜测意图。
- Bot 的默认 planner 调用不得丢失该标志；如果无法确定用户是否要求复盘驱动，应弹出明确确认，而不是假定 false/true。
- `learningRequired=true` 且没有可引用已批准经验时返回结构化错误 `LEARNING_UNAVAILABLE`（含缺失原因与可选操作）；模型返回 `learning:null` 时必须拒绝并允许触发修复/最终失败。
- E13 夹具与 Bot 端到端测试都必须通过真实入口传 `learningRequired=true`。

**FIX-04.3 已批准经验不被普通记忆窗口挤出**

- `lessons` 从项目全部已批准记忆独立计算（不受 `selectMemoryForPrompt` 的 30 条/2000 字/单条 200 字影响）；上限作为独立可配置常量。
- 若可引用经验超过规划提示上限，必须明示截断数量和规则并写入 trace；不能静默让模型“不知道存在”。
- 普通 CEO 记忆与批准经验分别计量/渲染；`learningRequired` 不因窗口被挤满而误报无经验。

**FIX-04.4 能力、技能与 Runtime 校验一源化**

- Planner 展示的执行能力从实际 `ToolSpec`/`ExecutorCapability`/Runtime Adapter 能力生成；明确列出每个 executor 的 `allowedRoles`、可交付输出、Runtime 约束，禁止再展示与真实授权矛盾的旧角色表。
- 技能校验：
  - 无账号任务只接受 `platforms.length===0 && stages.length===0` 的通用技能；
  - 账号任务按平台/阶段校验；
  - Worker 的 `composeSkills` 使用同一函数，不能放行 Planner 拒绝的技能。
- `inputArtifactIds`：
  - 仅 `generic_agent` 可声明非空；视频/专用执行器声明时规划确认直接返回 `INPUTS_UNSUPPORTED_BY_EXECUTOR`，除非后端实现实际传阅并记录。
  - 校验使用 FIX-01 的 `isAcceptedArtifact`。
- 确认阶段对所有可自动执行契约无条件调用 `executionRuntimeGapReason`（不只是 pinned/workspace）；预览后 Runtime 绑定变化必须拒绝或重新规划。

**FIX-04.5 依赖门与确认状态**

- `dependency-gate` 的“任务自有 targetAsset”豁免限定为 `generic_agent` 重试/显式重新读取上游的路径，且重新校验上游 target 未变化；其他执行器仍必须保持上下游版本一致。
- 保留 `validatePlanGraph` / selection 闭合 / 任务生命周期不变。

### 6.3 验收

- [ ] 无效 JSON（缺字段、语法错误、schema 失败）会保留受限快照、写审计、喂回修复；修复成功/二次失败两条路径都有测试。
- [ ] Bot/UI 显式触发第二轮时 `learningRequired` 真实传入；未带学习计划的模型输出被拒并有一次修复机会；无经验时返回结构化错误。
- [ ] CEO 记忆占满提示窗口时已批准经验仍可被引用；超上限时 warning/trace 携带截断信息。
- [ ] 能力列表与实际 `generic_text_delivery` 等工具授权一致；无账号任务不能加载 stage/platform 限定技能。
- [ ] 视频执行器声明 `inputArtifactIds` 被拒；确认阶段 Runtime 绑定变成 `local_builtin` 时不能在未检查的情况下创建可自动执行任务。
- [ ] dependency-gate 在父任务换版后，除允许的 generic 重试路径外仍阻止旧自有产物继续使用。

---

## 7. FIX-05 学习、记忆与批准状态

### 7.1 需求

**FIX-05.1 记忆展示按“有效批准”而非 hash 存在**

- `prompt-memory` 的 source label：
  - `source==='retro'` 且存在 `sourceRetrospectiveId`、该复盘 `approved`、`approvedContentHash` 非空、且 `approvedContentHash === sha256(content)` → “复盘经验”；
  - 其余 retro（无来源 ID、hash 为空、hash 不匹配、复盘非 approved）→ “复盘记忆（待确认）”；
  - CEO 记忆仍标“CEO 交代”。
- `confirmedLessons`、Worker 提示词与 Planner 经验列表使用同一判定函数（建议 `isApprovedRetroMemory`）。

**FIX-05.2 编辑后重新确认/版本化**

- 更新已批准 retro 记忆内容：
  - 清空 `approvedContentHash`，状态转为待确认，保留原内容在审计（已有）；
  - 产品提供显式“确认此修改为新版本”操作（仅用户，须填写确认说明）；
  - 确认时记录新的 `approvedContentHash`、前后内容、操作者与时间，并写入审计；
  - 未确认前不得被 `confirmedLessons`/Planner 引用。
- 改回原文也保持待确认，直到显式重新确认；不得静默恢复哈希。
- 批准复盘创建记忆时继续校验内容必须等于已批准 lesson；重复批准不覆盖后来编辑的记忆。

**FIX-05.3 历史迁移与兼容**

- v21 回填 `approved_content_hash` 的规则通过真实旧库测试验证：只固定复盘原文一致且从未编辑的记忆；编辑/未关联/非批准保持 NULL。
- 记忆升级语义变化需生成升级前备份（见 FIX-07）。

### 7.2 验收

- [ ] 无来源 ID/无 hash/hash 不匹配的 retro 记忆在提示词里为“待确认”，不进入 `confirmedLessons`。
- [ ] 编辑已批准记忆后不再可引用；显式重新确认后以新 hash 可引用；历史与审计可回看原版/新版。
- [ ] 复盘重复 approve 不恢复被编辑记忆的批准状态；旧 v20 库升级测试覆盖各类记忆。

---

## 8. FIX-06 验收文档与夹具真实性

### 8.1 需求

- `docs/TK_MONEY_ADE_HARNESS_PRINCIPLES_V0.2.md`：
  - 删除/修改尚未实现的断言（如“账号及 SKU 预算已共同校验预占”“退款/超额对账已实现”），改为准确描述已实现边界与待办；
  - 7 个 AH 工作包的“最小交付/验收”与代码状态对齐。
- `docs/TK_MONEY_ADE_HARNESS_VERIFICATION_V0.2.md`：
  - E07 改名/标注为“Prompt 传递夹具”，不声称真实使用证据；
  - E10/E11 标注为“仅 guardrail 单测”，不得写作“无发布/无扣费端到端验收”；若保留验收，必须走真实受控入口并断言无调用；
  - E13 必须带 `learningRequired=true` 并通过生产入口；
  - E14 标为“mock 路由”，E15 标为“纯函数引用拼装”，E03/E06 图片场景继续标“待验”；
  - 列出真实阻塞：Codex 401、MiniMax 无可信上限、真实试点未开始；
  - 测试数量以实际运行为准，写清运行环境与未运行项。
- `scripts/ah07-acceptance-fixture.ts`：
  - 不把夹具输出当作通过/失败门禁；若保留为证据采集器，输出应带明确的 `mode:"fixture"` 和 `assertions` 结果；
  - E13 调用 `previewPlanWithRuntime` 时传 `learningRequired:true`；
  - E07 增加至少区分 prompt 中包含 marker 与输出派生 marker（例如返回的构造值而非直接回显）的断言，并明确它仍是 mock；
  - 脚本不得访问真实平台/凭据；继续保持临时 SQLite + `mkdtemp` 清理。

### 8.2 验收

- [ ] 文档逐条列出与实际代码/测试一致的验收状态；不存在“实现了”但代码只有夹具证据的条目。
- [ ] 代码评审能通过文档快速找到每个验收项对应的测试名/脚本项/未完成原因。
- [ ] 任何“通过”的验收项在 CI/本地可重复执行；真实未完成项标记为未验证。

---

## 9. FIX-07 数据库迁移、备份与兼容

### 9.1 需求

- 新增预占生命周期迁移（预计 v23）：
  - 先备份已有 v21/v22 数据；`openDatabase()` 的 `.before-*.sqlite` 备份机制覆盖所有会改变语义的迁移（至少 v18、v19、v21、v22、v23），并记录备份失败原因（不静默忽略）。
  - 旧预占行按 receipt 状态回填：有 receipt 且 `amount_usd` 已知 → `settled`；无 receipt 或金额未知 → `reserved`，给合理 `expires_at`/`created_at`。
- 增加真实旧库升级测试：
  - 构造 v20 结构（无 approved_content_hash、无 production_cost_reservations）并包含历史记忆、成本数据；
  - 运行迁移到当前版本，验证列、表、索引、回填语义、外键、旧数据保留；再验证重复 open 幂等；
  - 验证备份文件生成与内容可打开。
- BOM 兼容：`artifact-input` 读取文本时不要保留 UTF-8 BOM（或解析前剥离前导 U+FEFF），哈希仍按原始字节校验；补 BOM 内容包/结构化数据输入测试。
- 迁移版本号增加后同步更新所有硬编码 `SCHEMA_VERSION` 断言、迁移清单测试与文档；不破坏旧库兼容。

### 9.2 验收

- [ ] 真实 v20 库可一步升级到 v23，数据不丢、约束正确、备份存在。
- [ ] v21 语义回填与 v22/v23 新表/列均通过幂等升级测试。
- [ ] BOM 文件可读取/解析且哈希仍验证通过。
- [ ] 迁移失败时有明确错误、事务回滚和升级前备份可恢复。

---

## 10. FIX-08 测试矩阵与完成定义

### 10.1 必增测试用例

| 编号 | 场景 | 测试文件建议 |
|---|---|---|
| T-01 | 未验收/被退回/旧版本输入被 Planner、确认、运行时拒绝 | `core-03/04/07` 新用例 |
| T-02 | 显式选择优先；父多产物不自动全量注入；大文件/13 文件前置错误 | `core-03-generic-executor`、`artifact-input` 新测试 |
| T-03 | SKU/账号预算计入预占并可跨 scope 超限阻断 | `core-06-actual-costs` / `okr` |
| T-04 | 预占 TTL、跨日/月、失败释放、结算继承维度、业务幂等键、four-a-bridge 四路径 | `core-06-actual-costs` 新用例 |
| T-05 | 原生工具隔离探测/未授权工具事件拒绝 | `cli-runtime` + 集成测试 |
| T-06 | Workspace 批量动作、完成缺项反馈、错误修复、跨轮草稿回读、轮次耗尽 | `core-03-generic-executor` 新用例 |
| T-07 | 输出保留名/长度/Windows 保留名、BOM 解析 | `core-03`/`core-04` |
| T-08 | 无效 JSON/缺字段快照与修复；二次失败保留 | `core-02-profile-planner` |
| T-09 | `learningRequired` 经 Bot/UI 入口生效、模型缺 learning 被拒、无经验结构化错误 | `core-08`、`bot-runtime`/API 新用例 |
| T-10 | 记忆窗口挤满时经验仍可用；编辑清 hash、重新确认；提示词标签 | `okr`、`core-07` |
| T-11 | 能力表与实际工具授权一致；无账号技能限制；视频 executor 输入拒绝；确认时 Runtime 变化 | `core-02`、`core-03`、`core-07` |
| T-12 | v20→当前迁移、备份、幂等；v21 回填历史；BOM | `schema`/`contract-v12-v14`、`core-06` |
| T-13 | 验收夹具/文档声明与实际一致（可用 fixture 输出字段断言） | `scripts/ah07-acceptance-fixture.ts` 或新测试 |

### 10.2 完成定义（DoD）

- [ ] FIX-01～FIX-07 中所有 P0 需求有代码、迁移、审计和测试；P1 需求可分批但不留“假完成”。
- [ ] `pnpm run typecheck`、`pnpm test`、`pnpm build` 全部通过；测试数量、跳过项及环境写入验收文档。
- [ ] 新测试覆盖所有拒绝路径，而非只测快乐路径；旧测试删除/改写必须说明需求变化。
- [ ] 安全/资金/发布硬门禁不放宽；真实 MiniMax/自动发布仍保持阻断，直到可信上限/授权到位。
- [ ] UI 错误信息包含结构化错误码、可操作修复建议；不出现静默丢任务、静默截断或“无法继续”的无出路状态。
- [ ] 文档与验收证据逐项对应代码/测试；工程夹具不冒充真实 Runtime/真实经营验收。
- [ ] 不包含任何真实扣费/真实平台发布测试；所有外部依赖使用可审计 mock/临时目录。

---

## 11. 与现有 AH 工作包的映射

| 本规格 | 对应 AH 工作包 | 说明 |
|---|---|---|
| FIX-01 输入合法性/交接 | AH-04 | 修复“真实上游文件提供给下游”的验收证据与大小/选择问题 |
| FIX-02 预占/预算 | AH-06 | 修复成本/上限/预占/对账的实现缺陷 |
| FIX-03 Workspace | AH-03 | 修复受控 Runtime 的工具隔离、循环与契约 |
| FIX-04 Planner 重规划/上下文 | AH-01 / AH-02 | 结构化错误、重规划、能力一源化 |
| FIX-05 学习/记忆 | AH-06 | 结构化学习与批准经验版本 |
| FIX-06 文档验收 | AH-07 | 证据真实性、夹具边界 |
| FIX-07 迁移 | 横切 | 升级兼容与可回退 |
| MGR-01～MGR-04 / MGR-06 | 不在本规格 | 按 V0.2 后续规划推进；本规格只保证现有 Manager 输入/契约可信 |

---

## 12. 建议实施顺序（建议拆成 3 个小 PR/评审）

1. **PR-A（P0 正确性）**：FIX-01 + FIX-02 迁移/预占 + FIX-04.1 结构化错误快照 + FIX-07 备份/BOM。先修“证据链、预算账、修复轨迹”，补 T-01/T-02/T-03/T-04/T-08/T-12。
2. **PR-B（P0 安全与学习）**：FIX-03 Workspace 隔离/协议/轮次 + FIX-04.2/4.3/4.4 + FIX-05 记忆批准。补 T-05/T-06/T-07/T-09/T-10/T-11。
3. **PR-C（证据收口）**：FIX-06 文档/夹具纠正 + 真实 Runtime 认证与试点准备；不新增架构。补 T-13，更新验收记录。

每阶段合并前必须满足对应测试与类型/构建检查；真实试点的启动仍以认证恢复、资金上限和人工授权就绪为前提。
