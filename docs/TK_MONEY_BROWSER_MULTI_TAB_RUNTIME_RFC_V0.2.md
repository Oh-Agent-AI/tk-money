> **已取代（Superseded）**：本文“Worker 拥有 Tab、Context 属于 Grant、Worker 结束关闭 Tab”的设计已被 [RFC V0.3](TK_MONEY_BROWSER_MULTI_TAB_RUNTIME_RFC_V0.3.md) 修正。请以 V0.3 为实施依据；以下内容仅保留作历史比较。

# TK-Money 多 Tab 浏览器运行时架构 RFC V0.2

- 日期：2026-12-17
- 状态：Proposed，待实施
- 基线：`ecca2cd6a6f757620db208acbb18b344cd2a6431`
- 范围：Browser Harness 内部从“单 Grant 单页面”升级为 Run 级共享 Context 下的多 Tab
- 本文修订说明：收窄 V1 范围，补齐 Context 生命周期、Tab 级操作队列、隐藏宿主窗口、Worker 身份和兼容接口。**V1 不实现多个并发 Worker 共享同一个 Grant。**

## 1. 决策摘要

保留 BrowserHarness 单例、BrowserGrant 的 Run 级授权、Workspace Agent 和现有 `leaseId` 工具入口，不新增 Planner、Agent 或 Permission Manager。

引入三个明确的运行时对象：

```text
BrowserHarness
  └─ BrowserGrant (Run)
       └─ BrowserContext (1:1 Grant；持有一个 Electron Session)
            └─ BrowserTab (1:N；每个 Tab 一个 WebContentsView)
                 └─ BrowserLease (一个活动 Lease 只控制一个 Tab)
```

核心约束：

1. BrowserHarness 是 Main 进程单例；页面不是单例。
2. 一个 Grant 只有一个 Context，但可以有多个 Tab。
3. 一个 Grant 下的多个 Tab 共享 Cookie/Storage，页面状态、语义 ref、CDP 租约、操作队列完全隔离。
4. 不同 Grant 永不共享 Electron Session。
5. V1 中一个 Grant 对应一个 Run/Worker；`workerId` 由宿主从 Run 派生，不能由模型或 Tool 输入提供。
6. Context 生命周期绑定 Grant/Run，不绑定“当前活动 Tab 数”。
7. 同一 Tab 内的 navigate、snapshot、screenshot、click、fill、wait、close 全部串行；不同 Tab 可以并行。
8. Grant 撤销、过期、Run 结束或应用退出必须清理全部下属 Tab、Lease、CDP 连接、监听器和隐藏宿主窗口。

## 2. 基线事实与问题

基线 `ecca2cd6` 中：

- `BrowserHarness.open(grantId)` 对同一 Grant 反复调用会得到多个 Lease，但都指向同一个 `ResearchSessionRecord.view`；因此第二次“打开浏览器”并不会得到第二个页面。
- Grant 由 `generic-agent.ts` 按 Run 创建并在 Run 结束时撤销；当前没有“多个 Worker 共享一个 Grant”的真实调用路径。
- `worker-collaboration-wiring.ts` 会为协作范围生成宿主 Worker 身份，但该身份尚未传入 BrowserHarness 或 Workspace 浏览器工具。
- `ResearchSessionRecord` 同时持有 Electron Session、WebContentsView、页面 revision、语义 ref、CDP Lease 和动作队列；它混合了 Context 与 Tab 两种生命周期。
- `withActionLock` / `actionTail` 目前只包住 `performAction`（click/fill/wait）。`navigate`、`snapshot`、`screenshot` 没有经过同一把锁。
- 为实现真实 pointer click，当前会话还持有一个惰性创建的透明隐藏 `BrowserWindow`（`semanticHostWindow`）以及对应的挂载关系；这部分也必须纳入 Tab 资源生命周期。

因此 V1 要解决的是：**同一 Run/Grant 内多个独立 Tab 的隔离、串行和清理**，而不是先承诺一个尚不存在的多 Worker 共享授权模型。

## 3. 数据模型

以下为进程内运行时记录，不要求新增数据库表或数据库迁移。

### 3.1 BrowserGrant

保持 Run 级授权职责，不增加页面类字段。`sessionId` 继续保留，作为 Context 的兼容别名：

```ts
interface BrowserGrant {
  id: string
  kind: 'research'
  projectId: string
  taskId: string
  runId: string
  /** V1: 与 BrowserContext.contextId 相同 */
  sessionId: string
  allowedOrigins: string[]
  allowedCapabilities: BrowserCapability[]
  expiresAt: string
  policyVersion: string
}
```

`sessionId` 与 `contextId` 是同一标识，不建立第二个独立身份源。展示层如需 `contextId`，使用同一个值。

### 3.2 BrowserContextRecord

一个 Grant 一个 Context；Context 持有一个 Electron Session、一份 Context 级网络安全策略和该 Context 下的 Tab 集合。Context 不持有当前页面或 DOM 状态。

```ts
interface BrowserContextRecord {
  contextId: string
  sessionId: string
  grantId: string
  session: Electron.Session
  policy: BrowserSessionPolicyHandle
  tabIds: Set<string>
  allowedOrigins: string[]
  status: 'active' | 'closing' | 'closed'
  createdAt: string
}
```

Context 的 partition 继续使用 `research-${contextId}`。V1 不把账号浏览器、不同账号或不同租户放进同一个 Context；账号浏览器接入另行设计。

### 3.3 BrowserTabRecord

Tab 拥有页面状态和页面级资源：

```ts
interface BrowserTabRecord {
  tabId: string
  contextId: string
  grantId: string
  /** 宿主派生；V1 一个 Run 只有一个 Worker，见 §4 */
  workerId: string
  view: WebContentsView
  webContentsId: number
  currentUrl: string
  currentTitle: string
  pageRevision: string | null
  semanticRefs: Map<string, SemanticRefBinding>
  semanticRevision: string | null
  cdpLease: ElectronDebuggerLease | null
  actionAbort: AbortController | null
  actionTail: Promise<void>
  /** 仅 pointer click 按需创建的透明隐藏宿主窗口；由本 Tab 独占 */
  semanticHostWindow: BrowserWindow | null
  uninstallWcPolicy: () => void
  status: 'active' | 'closing' | 'closed'
  createdAt: string
  closedAt?: string
}
```

每个 Tab 一个独立 WebContentsView；不能通过复用同一个 view 模拟多 Tab。`actionTail`、revision、ref 表、CDP 连接和 abort controller 都不得在 Tab 之间共享。

### 3.4 BrowserLease

```ts
interface BrowserLease {
  leaseId: string
  grantId: string
  contextId: string
  tabId: string
  /** 宿主派生，不由模型提交 */
  workerId: string
  projectId: string
  taskId: string
  runId: string
  state: 'active' | 'released' | 'expired'
  createdAt: string
  expiresAt: string
  /** 兼容展示字段：不是路由或授权依据，以 Tab 的当前值为准 */
  pageRevision?: string | null
  url?: string | null
}
```

V1 采用 **一个 Tab 同一时刻最多一个活动 Lease**。每次 `browser_open` 创建新 Tab 和新 Lease；不得再返回一个指向已有 Tab 的第二 Lease。所有后续工具通过 `leaseId` 定位 Tab；禁止全局 `currentTab`。

### 3.5 Harness 内部映射

```ts
grants:   Map<GrantId, GrantRecord>
contexts: Map<ContextId, BrowserContextRecord>
tabs:     Map<TabId, BrowserTabRecord>
leases:   Map<LeaseId, LeaseRecord>
```

`close(leaseId)` 永远按 Lease 解析所属 Tab，再按 Tab 所属 Context 检查清理；所有路由都从已记录的关联关系得到，不能由模型传 `tabId` 直接改路由。

## 4. Worker 身份与 V1 范围

V1 的边界是“一个 Grant = 一个 Run = 一个 Worker”，所以不使用模型提供的 `workerId`：

- Main 根据已校验的 Grant/run 派生宿主键（建议 `run:<runId>`；作为 `BrowserLease.workerId` 的 V1 值）。
- Tool input 和 `browser_open` 参数不接受 `workerId`。`BrowserWorkspaceBridge` 只注入宿主已知的 `grantId`；Main 不信任客户端额外字段。
- `workerId` 写入 Lease、Tab、Navigation/Action Receipt 和审计事件，便于后续追踪。
- 以后若要支持多个并发 Worker 共享一个 Grant，必须先落地真实并行 Worker 执行模型、宿主签发的 WorkerScope/worker token、Worker 结束事件和跨 Worker 授权；不能只把 `workerId` 作为普通参数补进来。

## 5. 同一 Tab 的操作队列与状态一致

这是 V1 的必要条件，不是可选优化。实现统一的 `enqueueTabOperation(tab, kind, fn)`，至少覆盖：

- `navigate`
- `snapshot`（含语义快照）
- `screenshot`
- `click`
- `fill`
- `wait`
- `close`

规则：

1. 同一 Tab 的操作按入队顺序执行；操作完成（成功、失败、超时或取消）后才释放队列。
2. 不同 Tab 的队列相互独立，可并行。
3. `close` 先把 Tab 标记为 `closing`，阻止新操作入队，取消当前操作并等待收尾；其他 Tab 继续运行。
4. Tab 的 `actionAbort` 只能取消当前 Tab 的在途操作；Run/Worker 取消遍历该 Worker 的全部 Tab，逐个取消，不能误取消其他 Grant 的 Tab。
5. 每条操作返回/失败后都核对所属 Lease、Grant、Tab、revision；不能把 A Tab 的结果挂到 B Tab 的回执上。
6. revision、映射 ref、语义快照和回执都带 `tabId`。跨 Tab 使用 ref 必须返回 `BROWSER_STALE_REF`、`BROWSER_TAB_MISMATCH` 或更具体的宿主错误，不能把错误只归因于 revision 过期。

## 6. 工具接口与兼容性

继续使用现有工具和 `leaseId` 句柄：

| 工具 | V1 语义 |
|---|---|
| `browser_open` | 校验 Grant/能力/配额 → 取得或创建 Context → 创建新 Tab → 签发 Lease |
| `browser_navigate` | 操作 `leaseId` 对应 Tab |
| `browser_snapshot` | 观察并签发该 Tab 的 revision/ref |
| `browser_screenshot` | 截取该 Tab 并绑定 revision |
| `browser_click` / `browser_fill` / `browser_wait` | 在该 Tab 的队列中执行 |
| `browser_close` | 关闭该 Lease 的 Tab；不关闭同 Context 的其他 Tab、不自动销毁 Context |

返回值采用增补式兼容：

```ts
// 现有结果仍保留
{ ok: true, result: { lease: BrowserLease } }
// V1 额外提供
{ ok: true, result: {
  lease: BrowserLease,
  tab: {
    tabId: string
    contextId: string
    workerId: string
    status: 'active'
    url: string
  }
} }
```

不要把现有 `{ lease }` 扁平替换成只返回 `tabId/leaseId`，否则会破坏 Workspace Bridge 和已有测试。Snapshot、Navigation Receipt、Action Receipt、Screenshot Receipt 增加 `tabId`、`contextId`、`workerId` 字段（兼容旧字段）。`browser_list_tabs`、Tab 转移、人工接管和 Studio 多 Tab 预览不在 V1 接口范围。

## 7. 资源、网络与清理顺序

- Session 级权限/请求/下载/导航策略在 Context 创建时安装一次，由 Context 持有卸载句柄。
- 每个 Tab 只拥有自己的 WebContents 级导航策略；关闭一个 Tab 不得卸载仍被其他 Tab 使用的 Context 级策略。
- 每个 Tab 独立持有 CDP lease；关闭 Tab 时释放该 lease，验证 `debugger.isAttached() === false` 或诊断并清理。
- pointer click 的透明隐藏宿主窗口由 Tab 独占、惰性创建；关闭 Tab 时先释放页面和 CDP，再关闭宿主窗口。不得把多个 Tab 当作同一个窗口的同一视图复用；只读快照不需要创建宿主窗口。
- Context 生命周期绑定 Grant：`browser_close` 关闭 Tab 后，只要 Grant 仍有效，Context 保持存活，以保证已登录的 Cookie/Storage 还能被同一 Grant 下的后续 Tab 使用。Context 只在 Grant 撤销/过期、Run 结束、显式 `closeContext` 或应用退出时销毁。
- 撤销/过期/结束的清理顺序：停止新操作 → 标记结束 → 取消并等待在途操作 → 释放各 Tab 的 CDP/策略/视图/宿主窗口 → 释放 Context 策略 → 清理 Session Storage → 移除映射 → 记录终态回执。
- BrowserHarness.dispose() 清理所有 Grant、Lease、Tab、Context、CDP、网络监听器和宿主窗口；进程重启后不恢复旧 Grant、旧 Lease 或旧页面，旧授权不能复活。
- 每次 Grant 设置 Tab 配额（建议默认 4，宿主可配置；超出返回 `BROWSER_TAB_LIMIT`），超限时不得创建 view、窗口或 Session，防止无限资源增长。

## 8. 明确不在 V1 范围

- 多个并发 Worker 共享同一个 Grant。
- WorkerScope 到 BrowserHarness 的完整身份系统；V1 只使用宿主派生的单 Worker Run 身份。
- 账号浏览器统一、人工接管、Studio 多 Tab 预览。
- iframe/OOPIF、滚动、上传下载、多供应商浏览器、分布式运行时。
- 数据库持久化 Session/Tab/授权、崩溃后恢复旧页面、跨重启重放操作。
- 新建 Browser Planner、Browser Agent 或 Permission Manager。

V1 的增量仅是 Tab/Context 运行时边界，不扩大现有网络权限、origin 限制或浏览器能力。

## 9. 渐进实施步骤

### Phase A：契约与内部对象拆分

- 先新增内部 ContextRecord/TabRecord 类型与映射，保留现有 Grant、Session Policy。
- 把 `ResearchSessionRecord` 的页面状态移入 Tab；在一个 Tab 的范围内先保证行为等价。
- 新增按 Tab 的完整操作队列；现有 `actionTail` 从 Session 移入 Tab。
- 不改变任何外部工具返回值，旧单 Tab 测试全部通过。

### Phase B：每次 open 创建独立 Tab

- `browser_open` 从“取得已有 Session 的另一个 Lease”改为“创建新 Tab + 新 Lease”。
- 同一 Grant 的第二次 open 必须得到新的 `tabId`、新的 WebContentsView 和独立 revision/ref。
- `browser_close` 只关闭该 Tab；Context 保持到 Grant 结束。
- `tabId`、`contextId`、`workerId` 以增补字段进入 Lease 和回执；旧 `{ lease }` 仍保留。

### Phase C：宿主收口与生命周期

- 将 Run 级取消/结束事件接到该 Grant 的 Tab 清理；V1 只有一个 Worker，所以 Run 清理即该 Worker 清理。
- Grant 撤销/过期、lease 失效、Tab 配额和异常退出一并接入。
- 隐藏宿主窗口、CDP 和 Context/ Tab 策略的清理顺序纳入回归。

### Phase D：真实 Electron 多 Tab 验收

- 至少 3 个 Tab 并行访问不同自建测试页；验证导航串扰为零、revision/ref 隔离、回执归属正确。
- 同 Context Cookie 共享与不同 Context Cookie 隔离分别验证。
- 关闭一个 Tab 后其他 Tab 继续工作；Grant 撤销后全部 Tab、CDP、窗口、监听器清空。
- 不把多 Worker 共享 Grant 的模拟并发当作本阶段完成证据；该能力单独立项。

## 10. 验收矩阵

| ID | 场景 | 必须的证据 |
|---|---|---|
| MT-01 | 同 Grant 连续两次 open | 两个不同 tabId/leaseId/WebContentsView，同一 contextId |
| MT-02 | 多 Tab 交错 navigate | 各 Tab URL/title/revision 互不覆盖 |
| MT-03 | 用 Tab A 的 ref 操作 Tab B | 拒绝，错误明确归属 Tab/ref |
| MT-04 | 同 Tab navigate/snapshot/click 同时提交 | 顺序与入队一致；不同 Tab 可并行 |
| MT-05 | 关闭 Tab A1 | A2/A3 与 Context 继续可用；Context Cookie 仍在 |
| MT-06 | 不同 Grant 的会话 | Electron Session 不同，Cookie/Storage 不共享 |
| MT-07 | Grant 撤销/过期 | 全部 Lease 失效、全部 Tab 关闭、CDP/窗口/监听器清理 |
| MT-08 | 动作执行中取消/关闭 | 仅对应 Tab 取消；其他 Tab 继续；不产生成功假回执 |
| MT-09 | Snapshot/click/screenshot | 回执含正确 tabId/contextId/workerId；无跨 Tab 归属 |
| MT-10 | 只读 Grant 与交互测试 Grant | 旧只读能力不升级；交互仍受显式本地测试契约约束 |
| MT-11 | 崩溃/退出/重启 | 资源保持可清理；重启后不恢复旧授权或旧页面 |
| MT-12 | 超出 Tab 配额 | 拒绝且不创建 view/Session/窗口 |

## 11. 实施前需冻结的参数

- `maxTabsPerGrant` 的具体默认值（本文建议 4）及是否允许配置覆盖。
- V1 的 `workerId` 字符串格式（建议 `run:<runId>`），并保证 UI/回执仅把它作为审计字段。
- 每 Tab 一个独立隐藏宿主窗口（推荐，隔离最清晰）；如果实现中改为 Context 级共享窗口，必须补视图层级/命中测试/关闭时序的专门验证，不能默认认为可复用。

除以上参数外，V1 不再等待新的产品能力定义：先完成单 Worker 多 Tab 的可靠隔离，再考虑多 Worker 共享 Grant。
