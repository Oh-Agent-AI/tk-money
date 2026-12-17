# TK-Money 共享 Tab 浏览器运行时架构 RFC V0.3

- 日期：2026-12-17
- 状态：Proposed，待实施
- 基线：`ecca2cd6a6f757620db208acbb18b344cd2a6431`
- 取代：[RFC V0.2](TK_MONEY_BROWSER_MULTI_TAB_RUNTIME_RFC_V0.2.md) 中“Worker 拥有 Tab、Worker 结束关闭 Tab、Context 属于 Grant”的设计
- 核心原则：**Worker 使用 Tab，不拥有 Tab；BrowserContext 属于协作范围，Lease 才属于 Worker。**

## 1. 决策摘要

```text
Manager
  └─ WorkOrder / collaboration scope
       └─ BrowserContext（一个 Electron Session，协作级浏览器环境）
            ├─ Tab A ── 临时控制 Lease ── Worker A
            ├─ Tab A ── 临时控制 Lease ── Worker B（Worker A 释放后）
            ├─ Tab B
            └─ Tab C
```

- 一个 Grant 仍只授权一个 Run 的访问范围、能力和次数，不拥有 Context 或 Tab。
- 一个 Context 可包含多个 Tab；同一个协作范围内的 Worker 可以按权限访问这些 Tab。
- Worker 与 Tab 不是固定一对一关系：一个 Worker 可同时持有多个 Tab 的 Lease；一个 Tab 可以先后由多个 Worker 使用。
- 一个 Tab 同一时刻最多一个活动控制 Lease。
- **释放 Lease 不关闭 Tab。** Worker 完成、失败或被取消，只释放该 Worker 的 Lease；Tab 和 Context 留给同一协作范围继续使用。
- WorkOrder/协作范围结束、Grant 所属的独立 Run 结束（run-scoped 模式）、Context 显式关闭或空闲清理时，才关闭 Tab 和 Context。
- Context 在 WorkOrder 范围内共享 Cookie/Storage；不同 Context 必须隔离。跨账号、跨租户、跨项目不能共享 Context。

## 2. 当前代码核对结果（必须先读）

基线 `ecca2cd6` 的 Worker Collaboration 已有以下可复用设施：

| 现有设施 | 核对结果 | 复用方式 |
|---|---|---|
| `collab_worker_scopes` / `WorkerScope` | 已有 `orderId`、`taskId`、`runId`、`workerId`、`status`、预算 | 作为 Worker 身份与协作范围的权威来源；不新建 Worker 或协作系统 |
| `collab_resource_leases` / `WorkerResourceLease` | `WORKER_RESOURCE_KINDS` 已包含 `browser_page`；表有 `scope_id`、`order_id`、`resource_kind`、`resource_key`、`lease_token`、`fence`、TTL、状态；部分唯一索引保证同一资源只有一个 `held` | 作为协作模式下 Tab 控制权的持久化来源；**无需为该资源类型新增表或迁移** |
| `claimWorkerResourceLease` | 可按 WorkerScope 领取资源；其他 scope 已持有时返回 `WORKER_LEASE_FENCE_CONFLICT`；过期后可接管，`fence + 1` | 直接用于 `browser_attach` 的互斥与接管；`resource_key` 用全局唯一的 `browser-tab:<tabId>` |
| `releaseWorkerResourceLease` | 按 `leaseId + leaseToken` 释放 | 用于 `browser_release` 与 Worker 结束释放；不得关闭 Tab |
| `closeWorkerScope` | 关闭 scope 时自动把该 scope 的 `held` 资源租约置为 `released` | 正好符合“Worker 结束只释放 Lease”；但必须让 Main 及时失效内存 handle，并且每次操作前重新复核 |
| `renewWorkerResourceLease` | 有 TTL 与 token/fence 校验 | 可用于浏览器 Lease 续期；不能依赖它代替逐动作检查 |
| `GenericAgentCollaborationGuard` | 当前只续/查 `collaboration.lease` 的单个 `account` lease | 需要扩展为可校验多个资源 Lease（尤其 `browser_page`），或由 Browser 专用 host 回调承担 |

以下接口**不能原样复用**，必须修改：

1. **当前 `BrowserHarness` 的 Lease 是内存 Grant-bound 租约，Context 由 Grant 的 `sessionId` 决定。** 这与“Context 属于协作范围、Grant 只做授权”不一致。协作模式下的 `BrowserLease.leaseId` 应直接使用 `collab_resource_leases.id`（或保存 1:1 的 `resourceLeaseId`），Main 只保存执行 handle；不能形成“Worker Resource Lease”和“Browser Lease”两套互不关联的所有权事实。
2. **`browser_page` 的 `resourceKey` 目前只做非空校验（`normalizeLeaseResourceKey` 对其他类型直接返回 key）。** Worker B 如果拿到一个 tabId，仅靠 claim 冲突无法证明它属于同一个协作范围。Browser 层必须在 claim 前校验 Tab 所属 Context/协作范围/可见性，且 `resourceKey` 必须规范化成全局唯一的 `browser-tab:<tabId>`。
3. **WorkerScope 结束后 DB 只会把 Lease 改为 `released`，不会通知 Main 停止正在执行的 CDP 操作。** 需增加 host 侧失效通知，并且每个会改变浏览器状态的操作在派发前重新确认 Lease 仍 held、token/fence 未变。旧 Worker 迟到的动作不能仅靠“内存里还以为有 Lease”继续执行。
4. **当前 Session 级网络策略绑定某个 Grant 的 `allowedOrigins`，Tab 级策略在创建 WebContents 时安装。** 共享 Context 后，不能固定使用创建者 Grant 或某个 Worker 的 Grant 作为整份 Session 策略；Tab 的导航/操作权限还必须随当前 Lease 持有者切换。
5. **目前没有 WorkOrder/协作范围级的浏览器来源授权。** WorkerScope 只记录协作范围，不记录可访问的浏览器 origin。共享 Context 的来源上限必须由宿主从已确认范围内任务契约（`browserResearch.allowedOrigins`）显式计算，不能取任意 Worker 请求的并集，也不能由模型写入。这个策略是本 RFC 实施前必须补齐的宿主契约，不是新 Permission Manager。
6. **没有 WorkerScope 的独立 Run 不能被破坏。** 当前浏览器研究可以在不属于 WorkOrder 的任务中使用；这类 Run 没有 WorkerScope，继续采用 Run-scoped Context（生命周期绑 Grant/Run），不把 Collaboration Resource Lease 强加给它。

## 3. 对象模型

### 3.1 BrowserGrant

Grant 继续由 Main 按 Run 签发，版本为同一 Run 的访问上限：

```ts
interface BrowserGrant {
  id: string
  projectId: string
  taskId: string
  runId: string
  allowedOrigins: string[]
  allowedCapabilities: BrowserCapability[]
  expiresAt: string
  policyVersion: string
  /** 兼容旧字段，不再决定协作 Context 的身份 */
  sessionId?: string
}
```

Grant 不再拥有 Context / Tab。新协作模式的路由必须以 `contextId + tabId + leaseId` 为准，不能按 `grant.sessionId` 查找；字段 `sessionId` 只保留历史回执兼容，后续可移除。

### 3.2 BrowserContext

```ts
type BrowserContextScope =
  | { kind: 'work_order'; collaborationScopeId: string } // 当前可对应 work_orders.id
  | { kind: 'run'; runId: string }                       // 独立 Run 兼容模式

interface BrowserContextRecord {
  contextId: string
  scope: BrowserContextScope
  session: Electron.Session       // partition: research-${contextId}
  policy: BrowserSessionPolicyHandle
  allowedOrigins: string[]        // 宿主计算的范围级上限
  tabIds: Set<string>
  status: 'active' | 'closing' | 'closed'
  createdAt: string
  lastActivityAt: string
}
```

- 协作模式：一个 WorkOrder（或等价的现有协作范围）一个 Context，首次有该范围内获得授权的 Worker 打开浏览器时创建。
- 独立 Run：一个 Run/ Grant 一个 Context，沿用现有语义；Grant 撤销或 Run 结束即关闭。
- Context 创建时由宿主确定 `allowedOrigins`：只取该协作范围内已确认任务契约的显式 `browserResearch.allowedOrigins` 的宿主计算并集；每次 Worker 授权仍只能收窄到该 Worker 自己的 Grant。不得把网页内容、模型文本或未确认候选加入。
- 不同 Context 永远不共享 Electron Session；账号浏览器不属于该 Context 体系。

### 3.3 BrowserTab

```ts
interface BrowserTabRecord {
  tabId: string
  contextId: string
  createdByWorkerId: string
  createdByGrantId: string        // 仅审计，不是所有权
  /** run-scoped Context 下为 private；协作 Context 默认 collaboration */
  sharedScope: 'private' | 'collaboration'
  view: WebContentsView
  webContentsId: number
  currentUrl: string
  currentTitle: string
  pageRevision: string | null
  semanticRefs: Map<string, SemanticRefBinding> // 绑定 tabId + leaseId + controlEpoch + revision
  semanticRevision: string | null
  controlEpoch: number            // 每次 attach/release/lease fence 变化时递增
  cdpLease: ElectronDebuggerLease | null
  actionAbort: AbortController | null
  actionTail: Promise<void>
  semanticHostWindow: BrowserWindow | null
  uninstallWcPolicy: () => void
  status: 'active' | 'closing' | 'closed'
  createdAt: string
  closedAt?: string
}
```

- Tab 属于 Context，不属于创建它的 Worker 或 Grant；`createdByWorkerId` 只用于审计。
- 每次控制权变化（release、attach 成功、fence 变化）递增 `controlEpoch` 并清空旧 ref。新持有者不能使用上一任的 ref；必须重新 `browser_snapshot`。
- 每个 Tab 一个独立 WebContentsView、独立 CDP lease、独立操作队列、独立 revision / 语义状态、独立隐藏宿主窗口（仅 pointer click 按需创建）。这些状态不能跨 Tab 共享。

### 3.4 BrowserLease

```ts
interface BrowserLease {
  /** 协作模式下即 collab_resource_leases.id */
  leaseId: string
  resourceLeaseId?: string
  tabId: string
  contextId: string
  workerId: string
  scopeId?: string                // WorkerScope.id（协作模式）
  grantId: string
  projectId: string
  taskId: string
  runId: string
  state: 'active' | 'released' | 'expired'
  acquiredAt: string
  expiresAt: string
  fence: number                   // 仅宿主内部使用，不暴露给模型
}
```

- 模型可见的只有 `leaseId/tabId/contextId/workerId/state/expiresAt`；`leaseToken/fence` 是 host 内部值，不写入模型 prompt 或公开 tool schema。
- 同一个 Tab 同一时刻最多一个 `held` 的 `browser_page` 资源 Lease；Worker 可以同时持有多把不同 Tab 的 Lease。
- `browser_release` 是控制权的释放，不关闭页面；`browser_close` 才是关闭 Tab。
- 协作模式的 Lease 持久事实以 `collab_resource_leases` 为准；Main 的 `BrowserLease` 只是执行句柄和只读视图。两者用同一 `leaseId`（或明确的一对一 `resourceLeaseId`）关联，禁止只更新其中一边。

## 4. Worker 身份与协作范围

- 协作模式使用现有 `WorkerScope.workerId` / `scopeId` / `orderId`；不从模型参数取 `workerId`。
- Main 的 `BrowserHarness` 不能直接读 Utility 的 SQLite。通过现有 UtilityBridge/Main RPC 的宿主内部控制面完成：
  - 取得/确认当前 WorkerScope、协作范围与该 Worker 的 Grant；
  - `claimWorkerResourceLease(scopeId, 'browser_page', 'browser-tab:<tabId>', ttlMs)`；
  - 操作前 `assert`（leaseId + leaseToken + fence + scope + status + expiresAt）；
  - `browser_release` / Worker 结束时 `releaseWorkerResourceLease`；
  - WorkerScope 关闭时触发 Main 失效对应 BrowserLease/handle。
- 这些宿主内部字段不进入 LLM 的 tool input；LLM 只能提交 `leaseId`、`tabId` 等可见句柄，最终归属和 token 由 Main/Utility 宿主解析。
- 早期兼容：没有 WorkerScope 的独立 Run 继续用 Grant-bound 的内存 Lease，不要求创建伪 WorkerScope。

## 5. 权限与共享安全

**共享资源不等于共享权限。** 对一个浏览器操作的有效授权是：

```text
Context 范围策略 ∩ 当前 Worker Grant ∩ 当前 Lease 持有状态
```

- Context 的 `allowedOrigins` 是范围级上限（§3.2）；任何 Worker 的 Grant 仍按其 `allowedOrigins` 和 `allowedCapabilities` 检查。
- `browser_attach(tabId)` 前必须验证：
  1. WorkerScope 与 Tab 的 Context/协作范围匹配；
  2. 当前 URL 属于该 Worker Grant 的 `allowedOrigins`；
  3. Worker Grant 有需要的 capabilities 且未过期/撤销；
  4. 无其他 `held` Lease（唯一索引 + 应用层校验）；
  5. Tab 状态 `active` 且属于可见的 `sharedScope`。
- 领取失败时返回明确的 busy / fence conflict，并保留持有者信息，不得偷偷共用。
- Tab 的导航策略不能固定为创建者 Grant：在 Lease 转移时重新安装/更新 WebContents 导航策略与当前持有者的 Grant 绑定，并复查初始 `currentUrl`。旧 Worker 的任何未派发动作必须被 token/fence 检查拒绝。
- Grant 撤销/过期：
  - 立即失效该 Grant 的所有活动动作和 Lease；
  - 协作 Context 下，不关闭仍可由其他有效 Grant 使用的 Tab/Context；
  - 独立 Run-scoped Context 下，同时关闭全部 Tab 与 Context；
  - 若需要撤销的是整个协作范围的信任，宿主显式调用 `closeContext(scopeId)`，不把单个 Grant 撤销误当作全 Context 撤销。
- `browser_list_tabs` 只返回当前 Worker 可访问 Context 内、通过其 Grant 来源检查且对其可见的 Tab；不泄露其他 Context/Tab 的标题、URL 或存在性。
- `sharedScope` 由宿主/Context 决定，模型不能从 `private` 自升为 `collaboration`。

## 6. 生命周期

### 6.1 协作模式

| 事件 | Context | Tab | Lease | 说明 |
|---|---|---|---|---|
| Worker A `browser_open` | 首次创建（WorkOrder 范围） | 创建新 Tab | claim `browser_page` 成功 | 初始 `about:blank`，随后 `navigate` 做来源校验 |
| Worker A `browser_release` | 保留 | 保留 | 释放 | 清 ref、递增 controlEpoch；不关闭页面 |
| Worker A 完成/失败/取消/Scope 关闭 | 保留 | 保留 | 释放该 Worker 所有 held Lease | 取消其正在执行的动作；其他 Worker 不受影响 |
| Worker B `browser_attach` | 保留 | 保留 | 新 Lease，fence 递增 | 必须满足权限与可见性；返回 `snapshotRequired: true` |
| Worker B 完成 | 保留 | 保留 | 释放 | 同 A |
| WorkOrder/协作结束 | 关闭 | 全部关闭 | 全部释放 | 清 Session Storage、监听器、宿主窗口、CDP |
| Grant 撤销（单个 Worker） | 通常保留 | 保留（若其他 Worker 可用） | 该 Grant 的 Lease 失效 | 只在 run-scoped Context 下销毁 Context |
| 整个范围策略撤销 / `closeContext` | 关闭 | 全部关闭 | 全部失效 | 宿主显式操作或范围进入终态 |

### 6.2 独立 Run 模式

与现有行为兼容：Context 绑 Grant；Grant 结束、撤销、过期即关闭全部 Tab/Context。此时才允许 `BrowserLease` 只由内存 Grant 管理，不创建 WorkerScope。

### 6.3 空闲与配额

- 需设置 `maxTabsPerContext`（建议默认 4，宿主可配置）与无 Lease 的 Tab 空闲清理 TTL；
- 仍有 held Lease 的 Tab 不得被空闲回收；
- WorkOrder 终态、Context 显式关闭或应用退出必须清理全部 Tab/Context；
- `dispose()` 仍需清空 CDP、策略监听器、隐藏宿主窗口与所有映射；
- V1 不持久化 Tab/Context 供重启恢复，不能恢复旧 Grant、旧 Lease 或旧页面。

## 7. 操作队列与取消

- 每个 Tab 一个 `enqueueTabOperation`，覆盖 `navigate`、`snapshot`、`screenshot`、`click`、`fill`、`wait`、`release`、`close`、`attach` 切换控制权。不同 Tab 的队列并行。
- 当前 `actionTail` 只包住 `performAction`，`navigate`/`snapshot`/`screenshot` 仍是游离的；必须按 §7 统一，不能只把字段搬到 TabRecord。
- 任何状态变更或结果登记前，检查 `leaseId -> tabId/contextId -> resource lease(scopeId, token, fence)` 仍匹配。Worker A 的迟到动作在 B 接管后必须失败，不得写入页面或 A 的回执/ A 的 Evidence。
- `browser_release`：停止该 Lease 的新操作；等待队列中已经派发的动作落定或取消；确认 outcome 后再释放；避免把未知结果误报为成功。
- `close` 先标记 `closing`，阻止新入队，取消当前操作并清理；不能影响其他 Tab 或 Context。
- `browser_attach` 成功后清空该 Tab 的语义 ref 并递增 `controlEpoch`；不会复用旧 Worker 的 ref 或语义快照归属。旧 snapshot/receipt 仍作为证据可读，但不是新 Worker 的操作授权。

## 8. 工具接口

保留已有工具，新增三个管理工具；不引入全局 `currentTab`。

| 工具 | V1 职责 |
|---|---|
| `browser_open` | 新建 Tab，claim 控制 Lease；**保持空输入 `{}`**（或仅宿主内部提供 grant） |
| `browser_list_tabs` | 列出当前 Worker 可访问/可见的 Tab（只读） |
| `browser_attach` | 领取已有 Tab 的控制 Lease；成功后要求重新快照 |
| `browser_release` | 释放当前 Lease，保留 Tab |
| `browser_close` | 关闭当前 Lease 对应的 Tab（拥有有效 Lease 才能关闭） |
| `browser_navigate` | 操作 `leaseId` 对应 Tab |
| `browser_snapshot` | 取得 Tab 快照并签发绑定新控制轮次的 ref |
| `browser_screenshot` | 保留现有工具 |
| `browser_click` / `browser_fill` / `browser_wait` | 保留现有工具；wait 为 read 风险级 |

接口约束：

- `browser_open` 暂不接受模型传入的 `url`；仍由 `browser_navigate` 单独做来源与能力校验，避免把 open/navigate 两种能力混在一起。后续若加可选 url，必须同时要求 navigate 能力并走相同校验。
- `browser_attach` 只接受 `tabId`，不能接受 `workerId`、`scopeId`、`leaseToken` 或 `fence`；这些由宿主注入。
- 返回结构保持向后兼容：保留现有 `result.lease` 包装，在其旁增补 `tab: {tabId, contextId, workerId, createdByWorkerId, sharedScope, status, url}`；并返回 `snapshotRequired` 标志。
- 所有页面工具继续只接受 `leaseId`，宿主解析所属 Tab；猜测 `tabId` 无法直接绕过 Lease 或 Grant。
- `browser_attach`/`list` 的功能必须受当前 Granted context 范围控制；不能因模型知道 tabId 就允许跨 Context 访问。
- `browser_wait` 改为 `read` 风险级（不改变外部状态），但仍需显式能力与有效 Lease。
- BrowserGrant 的 capabilities 继续逐项授权；是否允许 attach/share 只读 tab 等能力需在 ToolSpec/Grant 中明确，不能靠工具存在推定授权。

## 9. 证据与审计

- Navigation Receipt、Action Receipt、Snapshot、Screenshot 追加 `contextId`、`tabId`、`workerId`、`scopeId`（有则填）、`leaseId`、`controlEpoch`；旧字段保留。
- 审计必须能识别“何时从 Worker A 的控制权切换到 Worker B”，但旧 A 的证据不删除、不重写归属。
- 派发前 `unknown` 回执与 fence 校验结合：Lease 已失效时不得把旧动作结果登记到新持有者；真正的 unknown 要等重新观察/对账，不自动重放。
- 本 RFC 不新增数据库证据表；统一 Evidence 留给后续 BC-03 范围，但字段设计必须提前预留 `tabId/workerId/controlEpoch`。

## 10. 验收矩阵

| ID | 场景 | 必须证据 |
|---|---|---|
| MT-01 | Worker A open → release → Worker B attach 同一 Tab | Tab 持续存在；A 的 Lease released；B 获得新 Lease 且 fence 增加；DOM/URL 保留 |
| MT-02 | A 仍持 Lease 时 B attach | 被拒 busy/fence conflict；不得共享控制权 |
| MT-03 | B 接管后使用 A 的旧 ref | 拒绝；B 必须先 snapshot；`controlEpoch` 变化 |
| MT-04 | Worker A 完成/取消 | A 的 Lease 释放、其在途动作取消；Tab 不关闭；B 可接管 |
| MT-05 | Grant A 撤销、B Grant 有效 | A 的 Lease/动作立即失效；Tab/Context 保留给 B（共享 Context 模式） |
| MT-06 | WorkOrder/协作范围结束 | 全部 Tab、Context、Lease、CDP、窗口、监听器清理 |
| MT-07 | 独立 Run 的 Grant 撤销/结束 | 该 Run Context 全部清理；不误关闭其他 Run/WorkOrder 资源 |
| MT-08 | Worker B 的 Grant 来源不含 Tab 当前 origin | attach 被拒；篡改/跨 Context tabId 也被拒 |
| MT-09 | Worker A 释放后未 attach 的空闲 Tab | 超过空闲 TTL 可回收；有 held Lease 的 Tab 不得回收 |
| MT-10 | WorkerScope 结束但 Main 尚未收到主动通知 | 每次工具操作前的 token/fence 复核仍阻止旧 Worker；不依赖消息及时性 |
| MT-11 | 同 Context 多 Worker Cookie 与不同 Context 隔离 | 同 Context 共享登录态；不同 Context 不自动登录 |
| MT-12 | 同 Tab 并发操作、跨 Tab 并行 | 同 Tab 队列全量覆盖 navigate/snapshot/click/screenshot/release；不同 Tab 不串行 |
| MT-13 | snapshot/action/receipt 归属 | 带正确 contextId/tabId/workerId/scopeId/controlEpoch；无跨 Tab 回执 |
| MT-14 | 配额、应用退出、崩溃 | 不泄漏 view/Context/CDP/window/policy；重启不恢复旧授权 |
| MT-15 | 旧浏览器只读/交互测试回归 | 原 51 项浏览器测试继续通过，旧 Grant 不升级 |

## 11. 实施切片（先契约后代码）

### Phase 0：确认共享范围与策略契约

- 明确 `collaborationScopeId` 的现有载体：以 WorkOrder（`collab_worker_scopes.order_id`）为协作范围，不新建任务系统。
- 定义宿主如何从该 WorkOrder 下已确认任务契约计算 Context 的 `allowedOrigins`；没有该策略时不得启用跨 Grant 的共享 Context。
- 明确独立 Run 的 run-scoped Context 兼容路径。
- 明确 Main ↔ Utility 的 host-only RPC：claim/assert/renew/release browser_page lease；token/fence 不入模型输入。
- 把 `browser_page` 的 key 规范为 `browser-tab:<tabId>`，并规定 attach 前校验同一 Context 范围。

### Phase 1：复用 Worker Resource Lease

- 复用现有 `collab_resource_leases` 的 `browser_page` 行与唯一索引；不新建第二大持久 Lease 表。
- Main 的 `BrowserLease` 与资源 Lease 1:1 关联，不维护独立的所有权事实。
- 扩展 `GenericAgentCollaborationGuard` 或增加 Browser host 回调：续期、逐动作复核多把资源 Lease；WorkerScope 结束时释放并通知 Main。
- 验证 `fence`：A 释放、B 接管后 A 的迟到动作被拒。
- 此阶段不改变页面模型，以单 Tab 把 Lease 语义打通。

### Phase 2：Context 与 Tab 解耦

- 引入协作模式 Context（WorkOrder 范围）和独立 run-scoped Context；Grant 仅作为授权。
- Worker 结束/取消只释放 Lease，不关闭协作 Context 的 Tab。
- 关闭 Lease 不丢弃 Tab 页面；新持有者重新快照。
- Context 级策略与 Tab 级策略按当前持有 Grant 分离，Tab 转移时重新验证来源并更新导航策略。

### Phase 3：管理工具接入

- 增加 `browser_list_tabs`、`browser_attach`、`browser_release`；`browser_open` 每次新建 Tab。
- 保持旧 `{lease}` 兼容并在返回中增补 Tab 信息；`browser_close` 只关闭该 Tab。
- 完成 attach 权限、sharedScope、并发和 ref/epoch 失效。
- 接入 ToolSpec、Workspace Bridge、状态回执、审计字段；不新增独立 Browser Planner/Agent/Permission Manager。

### Phase 4：生命周期、空闲回收与真实 Electron 验收

- 接入 WorkOrder 终态/协作范围结束、空闲 TTL、Tab 配额与 `dispose()` 全清。
- 真实验证 Worker A open → release → Worker B attach → B 继续在同一个真实 Electron 页面执行。
- 验证失联/崩溃/过期 fence、跨 Context、Cookie 共享与隔离；并跑完原 51 项浏览器回归。

## 12. 仍需冻结的参数与边界

1. WorkOrder 级 `allowedOrigins` 的来源计算与生效时间（建议：已确认任务契约的明确来源并集，宿主计算；不取模型提案候选）。
2. 协作范围身份是否直接使用 `work_orders.id`（当前 WorkerScope 有 `order_id`；建议直接复用）。
3. Context 空闲 TTL、Tab 空闲 TTL、`maxTabsPerContext` 的默认值与可配置方式。
4. `sharedScope` 的默认：建议协作 Context 的 Tab 为 `collaboration`，独立 run-scoped Context 为 `private`；不允许模型参数修改。
5. Main 侧 BrowserLease 超时与 DB WorkerResourceLease TTL 的同步策略（同一 TTL 或 Main 每次 assert 都以 DB 为准）。
6. `browser_attach` 是否要求 `snapshotRequired` 后首个动作必须为 snapshot；建议宿主在 attach 响应中明确返回标志，未快照前拒绝 action，避免旧 ref 被误用。
7. `browser_list_tabs` 的展示字段最小化（tabId/url/title/status/createdByWorkerId），禁止泄露其他 Context 的存在。

## 13. 最终边界

V1 只解决“同一协作范围内的 Tab 可在 Worker 间交接控制权”，不新增 Browser Planner、Permission Manager、Agent、任务系统或第二套资源租约。Worker 的结束不是 Tab 的结束；Grant 的撤销停止该 Grant 的访问，但只有当协作范围或 run-scoped 生命周期真正终止时才关闭共享 Context。共享范围与授权始终由宿主判定，模型永远只能操作宿主已经分配并仍有效的 Lease。

## 14. 当前迭代进度（2026-12-17）

本轮完成了 Host 核心数据模型的第一片，**不是 RFC 全量完成**：

- 已将 `BrowserHarness` 的 Session 级记录拆成 `BrowserContextRecord`（Electron Session + Context 策略）与 `BrowserTabRecord`（WebContentsView + pageRevision + ref + CDP + 队列）。
- `browser_open` 每次调用现在创建独立 `tabId`、独立 `WebContentsView` 和独立 Lease；同一 Grant 的多个 Tab 共用一个 Context。
- 新增 Harness 方法 `release(leaseId)`、`attach(grantId, tabId)`、`listTabs(grantId)`：release 保留页面，attach 要求无其他 active Lease 且当前 URL 在 Grant 内，成功 attach 后清空旧 ref；close 只关闭对应 Tab，Context 保留到 Grant 撤销/过期。
- `BrowserLease`、Snapshot、语义快照、Navigation/Screenshot/Action Receipt 已增补 `contextId/tabId/workerId`（`workerId` 由宿主传入；无协作时回退为 `run:<runId>`）。
- 新增 `contextScopeId` / `workerId` 宿主 Grant 字段：同一 `contextScopeId`（由 WorkerScope 的 `work_order:<orderId>` 派生）的多个 Grant 共享一个 Context；一个 Grant 撤销只移除自己的 Lease/授权，其他 Grant 仍可继续使用 Tab。独立 Run 不提供 scope 时仍按 Grant 隔离。
- `browser_list_tabs`、`browser_attach`、`browser_release` 已进入共享工具契约、ToolSpec、Workspace 授权、Bridge grantId 注入和 Main RPC；`browser_wait` 的风险级已调整为 `read`。
- 新增跨 Grant 共享 Context、Worker B 在 Worker A release 后 attach 的测试；当前相关 10 个测试文件 **87/87 通过**，`typecheck`、`build` 与真实 Electron Spike 通过。
- 已接入 `collab_resource_leases.browser_page`：新增 Utility 内部 IPC（claim/assert/release），Main 在 `open` 成功后为 `browser-tab:<tabId>` 领取资源 Lease，在 `attach` 前先 claim、失败释放，后续每个带协作 scope 的页面工具调用前 assert/续期，release/close/revoke 释放。Utility claim 校验 WorkerScope active、`workerId` 一致及 `contextScopeId === work_order:<orderId>`；Main 保存 1:1 的 browserLeaseId → resourceLeaseId/leaseToken/fence 映射。
- 新增 `browser_page` 持久层回归：同 key 唯一持有者、冲突返回 holder、release 后接管 fence +1、`closeWorkerScope` 自动释放。
- 同一 Tab 的串行队列已扩展到 `navigate` 与 `snapshot`/`screenshot`（原先只有 click/fill/wait）；新增用例验证 snapshot 会等待同 Tab 的在途导航完成而不是读取半导航页面。
- 新增 `maxTabsPerContext`（默认 4，宿主可配置）：超限返回 `BROWSER_TAB_LIMIT` 且不创建 WebContentsView；close 后释放名额。
- 真实 Electron Spike 已扩展为跨 Grant 交接：两个不同 workerId 的 Grant 共用 `work_order:spike-shared` Context；Worker A 导航并取得语义 ref → `browser_release` → Worker B 通过 `browser_attach` 接管同一真实页面 → A 的旧 ref 被拒 → B 重新 snapshot 后在其上成功 click → 撤销 A 不影响 B → 撤销 B 关闭 Tab。
- Main 的 Broker 客户端与 Utility 的 browser_page 处理函数已抽取为可测试模块；新增同 IPC 方法/载荷契约的 in-process round-trip 测试（通过真实 WorkerScope/`collab_resource_leases` 数据），覆盖 claim/assert/busy/释放/fence 接管/旧 token 失效/错误 worker 拒绝。
- 新增 `idleTabTtlMs`（默认 10 分钟）：open/list 时清理超过 TTL 且无 active Lease 的 Tab；有 active Lease 的 Tab 不受影响，Context 保持供后续 Tab 使用。
- 真实 Electron Spike 新增并行多 Tab：同 Context 两个 Tab 同时导航到不同本地页并同时 snapshot，revision 与语义内容各自独立；关闭一个后另一个仍存活。
- WorkerScope 结束关闭后，Utility 通过 Main RPC `browser.harness.workerEnded` 主动通知 Main 释放该 `workerScopeId` 对应的 Browser 内存 Lease；即使通知丢失，下一次浏览器操作的 assert 仍是安全兜底。
- Diff review 修复：`attach` 进入 Tab 队列，等待上一持有者在途操作收束后才安装新 Lease；release/revoke/expire 会取消在途导航并递增 controlEpoch，navigate/snapshot/screenshot/action 在每个 await 返回后复核 Lease；旧 Worker 的过期结果会以 `BROWSER_LEASE_RELEASED` 作废。
- Diff review 修复：attach 后更新 Tab 当前 workerId（lease、snapshot、navigation/action/screenshot 回执一致），并补齐 `scopeId` / `controlEpoch` 宿主归属字段；失败的 attach 与超限 open 不再提前注册 Grant。
- Diff review 修复：带 workerScopeId 的活跃 Lease 缺少资源租约映射时 fail-closed；open 后 claim 抛错会关闭未托管 Tab；release 失败保留映射以便重试；`browser_close` 的工具描述改为“关闭 Tab”，与 `browser_release` 区分。
- Main 创建协作 Grant 前新增 `BROWSER_WORKER_SCOPE_VERIFY` Utility 权威校验：要求 scopeId/workerId/contextScopeId 齐全且 WorkerScope active、project/task/run/order 均匹配，同时返回由该 WorkOrder 当前已确认基线任务契约计算的 allowedOrigins 并集。
- 共享 Context 的 `allowedOrigins` 固定为宿主传入的 WorkOrder 级策略：Grant 只能取子集；新 Grant 的策略不一致会被拒绝；Grant 撤销不缩小 Context 上限。缺少该策略的协作 Grant 拒绝签发。
- 新增真实 Electron UtilityProcess 边界 Spike（`scripts/run-browser-utility-boundary-spike.mjs`）：通过 fork 的 `out/main/utility.js` 实测 WorkerScope 身份校验、WorkOrder 来源并集、claim/assert/release、busy、fence+1 接管与旧 token 失效。
- 新增宿主专用 `browser.harness.closeContext` RPC / `closeContextForScope`：可显式关闭指定 project + contextScopeId 的整个 Context，撤销该范围全部 Grant、释放对应 browser_page 资源租约并销毁全部 Tab；用于来源策略变化后的重建。Utility 客户端已提供 `closeBrowserContext`。
- 新增 `idleContextTtlMs`（默认 30 分钟）：在无任何 active Lease 的 Context 上按最后活动时间回收，销毁 Tab/Context；下次同 Grant 的 open 可按当前固定策略重建 Context。有 active Lease 的 Context 不会被回收。
- 真实 Electron 浏览器 Spike 的并行 Tab 场景提升到默认上限 4 个：四个 Tab 同时导航、各自取得独立 tabId 的导航回执与四个不同 pageRevision、分别核对 page/next 内容；关闭一个后保留其余三个。
- Utility 的 WorkOrder 关闭/状态转换 IPC 在结果进入 `closed` / `cancelled` 时，会通过 Main RPC 自动调用 `browser.harness.closeContext`；真实 UtilityProcess 边界 Spike 现通过取消 WorkOrder 验证该终态清理触发（`terminalCloseContext.called=true`）。

尚未完成（下一迭代优先项）：

1. 来源策略在 Context 创建后变化会以 `BROWSER_CONTEXT_POLICY_MISMATCH` 拒绝新 Grant；宿主 RPC `closeContext` 与 WorkOrder 终态自动关闭已接线，但自动钩子只覆盖 Utility 的 WorkOrder close/transition IPC，直接调用 DB 层的内部路径不会触发；前台仍没有手动重建按钮。
2. Tab 与 Context 的空闲回收依赖下一次 open/list 的 sweep，没有独立定时清理器；Context TTL 的默认值尚需产品侧确认。
3. 尚未在真实 Electron 并发中验证「旧 Worker 的延迟 CDP 动作在接管后被拒」；已有 release 期间取消导航/快照作废的单测和每 Tab 串行队列，但已派发到页面的动作无法撤回。
4. 真实 Electron Spike 已覆盖 4 个并行 Tab、UtilityProcess 资源边界与跨 Grant 接管；前台 UI 接入尚未验证。
