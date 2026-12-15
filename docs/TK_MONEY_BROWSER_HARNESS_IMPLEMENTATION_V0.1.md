# TK-Money Browser Harness 实施记录 V0.1

> 日期：2026-12-15
> 基线：`fix/ade-harness-v0.2` 分支最新提交 `0f343fd`（已核对 `git fetch --all` 无更新）
> 关联：`docs/TK_MONEY_BROWSER_HARNESS_RFC_V0.1.md`
> 性质：**源码实施与 T1（单元 / Mock）验证记录**。不是真实平台、真实账号、真实 Runtime 或真实经营的验收报告。

## 0. 结论

本轮在现有 Electron `WebContentsView`、`AccountBrowserManager`、`TaskExecution`、`ToolSpec`、Workspace Agent 与审计/产物链上，实现了 BR-01～BR-05 的最小纵向切片：

```
Host 签发 BrowserGrant（task/run/origin/capability/TTL）
  → 匿名、内存 partition 的 ResearchSession
  → BrowserLease
  → browser_open / browser_navigate / browser_snapshot / browser_screenshot / browser_close
  → NavigationReceipt / pageRevision 绑定证据
  → Workspace Agent 工具循环 + 审计
  → 文本交付继续走既有验收（pending_verification → review）
```

未完成、未验收的内容集中列在第 5 节，禁止将本文的 T1 结果解读为 T2～T4 已通过。

## 1. 按 RFC 工作包

| 工作包 | 本轮实施 | 证据 |
|---|---|---|
| BR-01 浏览可靠性 | `loadUrlSafe` 改为返回 `NavigationReceipt`；loaded/failed/cancelled/blocked 分开；失败不写 loaded、不设置初始加载成功；最终 URL 再次校验；记录 `pageRevision`；`BrowserViewState` 增加 `navigation` / `proxyStatus`；UI 显示失败码与原因 | `account-browser-manager.ts`、`BrowserWorkspaceView.tsx`、`BrowserDiagnostics.tsx`、`security-and-proxy.test.ts` 新增用例 |
| BR-02 安全与授权 | 任务级 `BrowserGrant`；匿名内存 Session；默认拒绝权限、请求、下载、弹窗、webview；URL 规范化 + origin/私网限制；IPC sender 顶层 frame 校验；代理凭据进入 `SecretsStore`；旧 DB 中带 userinfo 的 proxyUrl 启动迁移；代理认证回调校验 host/port | `browser-harness.ts`、`session-policy.ts`、`proxy-credentials.ts`、`main/index.ts`、`secrets.ts` |
| BR-03 生命周期 | Grant/Session/Lease/View 分离；`browser_close` 幂等；租约到期、Grant 撤销/到期、Run 结束撤销；撤销时 stop 导航并关闭视图；临时视图不挂 UI 窗口；`AccountBrowserManager` 增加账号租约，LRU 跳过持租约账号 | `browser-harness.ts`、`account-browser-manager.ts`、`browser-harness.test.ts` |
| BR-04 只读工具 | Main 侧 `BrowserHarness` 实现 5 个只读工具；固定宿主 DOM 提取脚本（不接受模型 JS/CDP）；有界分页快照；截图写 `browser-evidence/<sessionId>/*.png` 并记录 sha256 / 宽高 / pageRevision | `browser-harness.ts`、`browser-security.test.ts`、`browser-harness.test.ts` |
| BR-05 Agent 接入 | `ToolSpec` 登记 5 个 implemented 的 `browser_*`；`resolveWorkspaceTools` 在宿主 Grant 存在时按角色开放；`workspace-agent.ts` 异步分发并写 `runtime.workspace_tool` 回执；`generic-agent.ts` 申请/撤销 Grant 并写 `browser.grant_created` / `browser.grant_revoked` activity；Planner 能力目录与 `browserResearch` 契约校验 | `tool-registry.ts`、`workspace-tools.ts`、`workspace-agent.ts`、`generic-agent.ts`、`planner.ts`、`browser-research.test.ts` |
| BR-06 真实试点 | **未进行**。只完成了自有 MOCK 主通道下的 workspace 工具环（fake cliRunner + fake Main RPC transport） | 不声称通过 |
| BR-07～10 | 未实施（本轮非目标） | — |

## 2. 新增 / 修改的关键契约

### 2.1 TaskExecution

```ts
browserResearch?: { allowedOrigins: string[] }
```

这是**宿主授权的输入契约**，不是权限本身。字段经过以下门禁：

1. `parseTaskExecution` 用 `normalizeResearchOrigins` 归一化并拒绝非 http(s)、带凭据、环回/私网/本地地址；
2. `classifyExecution` 只接受 `generic_agent` + `runtimeMode === 'workspace'` + `agentRole === 'research'`；
3. Planner 只在用户需求文本出现该 origin 主机名时才接受提案（预览与确认各检查一次），否则返回 `BROWSER_ORIGIN_NOT_AUTHORIZED_BY_USER`；
4. Main 的 `browser.harness.createGrant` 会回读持久化的 Task 与 AgentRun：任务必须属于该项目、角色 research、workspace 契约、Run 仍在 running，并以**持久化契约的 origins** 为准（不接受调用方自行扩大）；
5. Grant 由 Main 内存保存，带随机 id、sessionId、到期时间与 policyVersion，**重启即失效**。模型输出中不存在可自行填写的 grantId 字段。

### 2.2 BrowserGrant / Session / Lease

`src/shared/browser-harness.ts` 定义 `BrowserGrant`、`NavigationReceipt`、`BrowserLease`、`BrowserSnapshot`、`BrowserScreenshotReceipt`、`BrowserProxyStatus` 等类型。

- Research Session 的 partition 为 `research-<sessionId>`，**不带 persist:**，只在内存中，不读取任何账号 Cookie / partition。
- `browser_open` 不接受模型提供的 grantId：`createBrowserWorkspaceBridge` 在宿主侧把 grantId 注入已通过 `.strict()` 校验的空输入对象，模型无法伪造或改用别的 Grant。
- `browser_snapshot` / `browser_screenshot` 可带 `expectedRevision`；不一致返回 `BROWSER_STALE_REVISION`，绑定失效。
- `browser_close` 幂等；对未知 lease 也返回 `alreadyReleased: true`，不会清任何账号会话。
- 撤销/到期时：后续调用 `BROWSER_GRANT_REVOKED` / `BROWSER_LEASE_RELEASED` / `BROWSER_LEASE_EXPIRED`；进行中的导航被 stop；有租约的会话不会被 LRU 回收；最后一个租约关闭才关闭视图。

### 2.3 BrowserViewState

只增加可选字段，旧调用方与测试不变：

```ts
navigation?: NavigationReceipt | null
proxyStatus?: BrowserProxyStatus
```

`proxyStatus.state` 为 `direct | configured | applied | verified | failed`。`setProxy` 成功只能得到 `applied`；只有调用 `verifyProxyConnectivity()`（新增 IPC `BROWSER_VERIFY_PROXY`）实际走 session 请求且收到 2xx/3xx 才写 `verified`，否则写 `failed` 与 `lastError`。UI 已去掉“配置了代理就当作已验证”的暗示，并新增“验证代理”按钮。

### 2.4 代理凭据

- `AccountTrack.proxyUrl` 进入 DB 前由 Main 拆分：`sanitizeProxyForStorage` 仅保留 `http://host:port`；username/password 写入 `SecretsStore`（`proxy_credential:<accountId>`）。
- `AccountTrack.proxyCredentialRef` 仅返回引用，不回显明文；`ACCOUNTS_LIST` / `ACCOUNTS_CREATE` / `ACCOUNTS_UPDATE_PROXY` 由 Main 包装。
- 启动后 `migrateLegacyProxyCredentials` 扫描旧 `proxy_url`，有 userinfo 的迁移到 Secrets Store 并把普通字段改为脱敏 URL。
- 代理认证 `app.on('login')` 回调现在同时比较 session 与 host/port，不再只看 partition。
- 若 `safeStorage` 不可用且未显式允许不安全回退，保存凭据会抛错；更新失败会恢复原凭据。
- 旧备份文件/日志中的凭据清理与轮换提醒**未实施**。

### 2.5 IPC sender

Main 所有 `ipcMain.handle` 改为经 `handleIpc`：校验 `event.sender === mainWindow.webContents`、顶层 frame（`senderFrame.top === senderFrame`）、URL 为 app 的 file:// 或 dev server URL。子 frame 与其它 renderer 的调用被拒绝。

### 2.6 默认拒绝的远程 Session 策略

`session-policy.ts`：

- `setPermissionRequestHandler` 一律 callback(false)；`setPermissionCheckHandler` / `setDevicePermissionHandler` 一律 false；
- `will-download` preventDefault；
- `webRequest.onBeforeRequest`：research 的 mainFrame 必须在 allowedOrigins；所有 resource 拒绝私网/环回地址；account session 拒绝 http(s)/ws(wss) 以外协议；
- `will-navigate` / `will-redirect` 再次校验（防止 redirect 绕过）；`will-attach-webview` preventDefault；`setWindowOpenHandler` 默认 deny（account 手工浏览保留既有同窗口打开回调）。

> 测试只证明这些 handler 的调用行为，不证明 Chromium 没有其他网络路径；真实网络隔离仍需 T2。

### 2.7 其它显式决定

- 删除 `buildCleanChromeUserAgent`：不再剥离 Electron 标识（RFC §1.3 / BR-ADR-06，不做反检测）。
- 匿名研究禁止私网/环回 origin 是默认值；只有显式环境变量 `ADE_BROWSER_RESEARCH_ALLOW_PRIVATE=1` 才放开，仅用于隔离测试环境，Planner 无法设置。
- 截图路径 `<dataDir>/browser-evidence/<sessionId>/<screenshotId>.png`，写入 flag wx、mode 0600，回执含 sha256/宽高/bytes/pageRevision。**尚未登记为资产（Asset）或新的 DB 证据表**；目前靠 workspace 工具 activity/回执与文件本身留痕。

## 3. 测试（T1 单元 / Mock）

新增：

| 文件 | 用例数 | 覆盖 |
|---|---:|---|
| `src/main/__tests__/browser-harness.test.ts` | 10 | grant 校验；origin 越权；loaded/failed/cancelled/blocked 回执；redirect 最终 URL 复查；snapshot 分页与 revision；screenshot 文件与 sha；租约共享/关闭；期限与撤销；默认拒绝 handler |
| `src/main/__tests__/browser-security.test.ts` | 8 | URL/私网/origin 规范化；默认拒绝策略；导航/重定向/弹窗/webview；代理凭据拆分与 SecretsStore 脱敏落盘 |
| `src/utility/__tests__/browser-research.test.ts` | 4 | 契约门禁；ToolSpec/capability；workspace open→navigate→snapshot→screenshot→deliver→finish；无 Grant 时拒绝浏览器工具 |
| `src/main/__tests__/security-and-proxy.test.ts`（追加） | +5 | 失败导航回执；成功回执；proxy applied≠verified；lease 不被 LRU 回收；verifyProxy 失败/成功 |

运行（本机 Windows，Node 22+，仓库既有脚本）：

```powershell
pnpm run typecheck   # 通过（node + web）
pnpm test            # 66 files / 686 passed / 1 skipped（最后一次全量运行）
```

说明：全量测试包含并发进行的 V0.2 缺陷修复测试；本记录只对本轮浏览器相关的新用例负责。早前一次全量运行曾出现 4 个 skill-prompt 相关失败、单独重跑与随后完整重跑均通过，属于未复现的间歇性失败，未据此宣称零 flake。

`pnpm build` 通过：本机默认 %TEMP% 下 esbuild 清理临时文件会报 Access is denied，把 TEMP/TMP 指向工作区临时目录后构建成功（main/preload/renderer 全部产出）；该 temp 目录已清理。

## 4. 验收矩阵（RFC §8.2，仅按本轮实际证据）

| ID | 本轮状态 | 说明 |
|---|---|---|
| B01 | 未做 T2 | 账号仍用既有 `persist:acct_*`；匿名研究用 `research-*` 内存 partition（单测只验证 partition/策略接线，不是真实 Cookie 隔离实验） |
| B02 | T1 部分 | applied/verified/failed 状态机与失败路径有单测；真实代理环境未测 |
| B03 | T1 部分 | 拆分 + SecretsStore 落盘单测；旧库迁移函数存在但无集成测试；备份/轮换未做 |
| B04 | T1 部分 | 单测覆盖 grant origin/capability/lease 越权；Main 回读 task/run 与持久化契约 origins（无独立集成测试） |
| B05 | T1 | URL 解析拒绝 javascript:/file:/带凭据；origin 不允许 blocked；私网 blocked；will-navigate/will-redirect 测试 |
| B06 | T1 | loadURL reject → failed；ERR_ABORTED → cancelled；policy block → blocked；超时/stop 分支已实现未单独测试 |
| B07 | T1 | lease 不阻止 UI hide；hide 不销毁 Session；LRU 跳过持租约账号（账号维度单测） |
| B08 | T1 部分 | 到期、撤销、幂等关闭单测；进程重启失效来自内存 Map 设计，未做重启集成验证 |
| B09 | 未验证 | 网页错误码 / 回执作为不可信数据返回，提示词声明资料不能授权；无对抗端到端用例 |
| B10 | T1 | permission request/check、下载、window.open、webview 的默认拒绝单测 |
| B11 | **未验收** | 只有 fake cliRunner + fake Main RPC；无真实 Runtime / 模型 / 页面 T3 |
| B12 | 未变化 | 沿用既有验收与 artifact 交接测试；本轮未新增真实下游试读 |
| B13 | 未实施 | 平台政策门禁只有设计，未接入执行路径 |
| B14 | 设计保证 + T1 | 5 个 browser 工具均为 read risk，未加 write/click/fill/upload 路径；没有真实副作用测试 |
| B15 | 未实施 | 无人工接管暂停/恢复流程 |
| B16 | T1 | expectedRevision 过期快照/截图被拒；页面导航后 revision 变化 |

### RFC §1.2 问题清单对应

- F01 已改：结构化导航回执，失败不再当作 loaded。
- F02 已改（T1）：配置/应用/实测分离，新增 verifyProxyConnectivity 与 UI 验证入口。
- F03 已改（T1）：凭据 Secrets Store；普通字段脱敏；旧数据启动迁移；UI/DB 明文不再新增。
- F04 已改：每次调用校验 grant/lease 归属与能力；Main 回读 task/run；IPC sender 校验；首个任务是匿名研究 Grant，未对账号会话开放。
- F05 已改：Session/View/Lease 分离；租约防 LRU；hide 不销毁；撤销/到期释放。
- F06 已改：所有远程 Session（含账号）权限、下载、window、webview、导航与请求的默认拒绝策略。
- F07 未做：landing URL 统一仍保持旧行为（PR 未改此问题，单测明确旧 URL）。
- F08 未做（保留原同窗口行为，新窗口一律拒绝；无 OAuth/子页支持）。
- F09 已改：ToolSpec + Workspace dispatcher + Planner capability + 回执；仅 5 个只读工具。

## 5. 未做 / 已知边界（必须与“已实现”分开读）

1. **T2 Electron 真实集成未运行**：本轮所有 BrowserHarness 测试用 `vi.mock('electron')`；未在真实 Chromium 上验证导航事件时序、`executeJavaScript` 的 DOM 提取、`capturePage`、Session 权限 handler 的实际生效。尝试：现有 `core-08-desktop-smoke.mjs` 使用 POSIX electron 路径与 Linux headless flags，Windows 无法直接运行；适配 `electron.exe` 并清除强制 `ELECTRON_RUN_AS_NODE=1` 后，最小 Electron 主脚本仍提前退出（exit code -2147483645，无输出）。所以 T2 未通过，需在可用桌面会话单独补跑。
2. **T3 真实 Agent 未运行**：没有连接真实 Codex、没有真实模型调用；`workspace-agent` 的新循环沿用原有 `cliRunner` 接口并 only 用 fake runner 测过。
3. **T4 真实经营 / 平台来源授权未做**：没有用户确认的真实来源清单，也没有平台政策核验。
4. **BR-06 真实试点未开始**；本文件不提供真实研究报告、真实价格或账号安全声明。
5. **Grant 只存在内存**；主进程重启后全部失效（符合 RFC），但没有“重启不复用失效授权”的集成测试。
6. **没有实际 Asset 登记**：截图是主机证据回执 + 文件，不是 Asset 表记录；下游目前凭 workspace 工具回执引用，未写通用证据表。
7. **未实现 browser_wait / browser_extract 独立工具**（按 RFC 允许，等价能力只在 navigate/snapshot 内）。
8. `goBack` / `reload` 仍是旧 UI 动作，没有返回结构化回执。
9. **Planner**：只有模型驱动的 `previewPlanWithRuntime` 会产出 `browserResearch`；基于规则的 `previewPlan` 没有浏览器研究任务模板，其他角色/推理模式一律 block。
10. 不校验 run 的每个后续工具调用时任务状态（只在 createGrant 时校验 run running）；撤销依赖 `revokeGrant` 与 TTL。
11. **平台政策/风控挑战页/429 识别与停止** 未实现（RFC B13）；不构成合规自动化。
12. **没有 UI 入口** 去“为研究任务签发来源 Grant / 查看 Grant 列表”；目前由任务执行宿主路径自动签发。
13. 没有跨重启持久化的用户授权版本化记录。
14. 早期那次 skill-prompt 间歇性失败未定位（见第 3 节）。

## 6. 运行与使用

需要：任务契约同时满足 `agentRole: research`、`execution.executorId: generic_agent`、`execution.runtimeMode: 'workspace'`、当前 role 绑定 `cli_codex`（workspace 能力探测通过），并且用户需求里出现要研究的 hostname：

```ts
const execution = {
  ...genericDocumentExecution(),
  runtimeMode: 'workspace',
  browserResearch: { allowedOrigins: ['https://docs.example.com'] }
}
```

工具输入示例（模型每轮不再传 grantId）：

```json
{"actions":[
  {"action":"tool","toolId":"browser_open","input":{}},
  {"action":"tool","toolId":"browser_navigate","input":{"leaseId":"ble_...","url":"https://docs.example.com/page"}},
  {"action":"tool","toolId":"browser_snapshot","input":{"leaseId":"ble_...","offset":0,"maxChars":8000}},
  {"action":"tool","toolId":"browser_screenshot","input":{"leaseId":"ble_...","expectedRevision":"..."}},
  {"action":"tool","toolId":"browser_close","input":{"leaseId":"ble_..."}}
]}
```

仅隔离测试环境允许本地 HTTP 测试页时：在启动 Main 前设 `ADE_BROWSER_RESEARCH_ALLOW_PRIVATE=1`；生产不应设置。

## 7. 文件索引

新增：

- `src/shared/browser-harness.ts`
- `src/main/browser/session-policy.ts`
- `src/main/browser/browser-harness.ts`
- `src/main/browser/proxy-credentials.ts`
- `src/main/__tests__/browser-harness.test.ts`
- `src/main/__tests__/browser-security.test.ts`
- `src/utility/browser/main-rpc.ts`
- `src/utility/browser/browser-client.ts`
- `src/utility/__tests__/browser-research.test.ts`
- 本文件

修改（与浏览器相关）：

- `src/main/browser/account-browser-manager.ts`、`src/main/index.ts`、`src/main/utility-bridge.ts`
- `src/shared/contracts.ts`、`src/shared/execution.ts`、`src/shared/ipc.ts`、`src/preload/index.ts`
- `src/renderer/src/components/settings/BrowserDiagnostics.tsx`、`src/renderer/src/components/BrowserWorkspaceView.tsx`
- `src/utility/tools/tool-registry.ts`、`src/utility/executor/workspace-tools.ts`、`src/utility/executor/workspace-agent.ts`、`src/utility/executor/generic-agent.ts`、`src/utility/coordinator/planner.ts`、`src/utility/index.ts`
- `src/main/__tests__/security-and-proxy.test.ts`（追加 5 用例）

## 8. 与 Manager V1.2 的集成验证

集成分支基于 Manager 主线 `765a17a`、媒体交付提交 `98063b5` 与 Browser Harness `11cab39`。Manager 新增任务和计划补丁须显式声明执行契约。Manager 预览与计划确认共用执行器、输入、Runtime 和浏览器来源检查，Coordinator 预览保留逐条修复提示。

浏览器来源以 CEO 当前请求中的完整 HTTP(S) URL 为依据，比较协议、主机和端口。工作流事件和历史消息提供上下文，不能签发新来源。联合夹具从 Manager 提案和 CEO 确认进入 Worker，覆盖宿主签发授权、打开、导航、读取快照、截图、保存报告和运行结束撤销授权。模型与浏览器 RPC 在该夹具中均为模拟。

同期修复了 Manager 模型错误导致事件丢失的问题。失败事件回到待处理队列。Manager 装配已有项目会话摘录用于跟进指代，数字声明校验失败时由宿主提示核验经营结论。派工回执明确说明启动顺序由调度器决定，原契约重试与提交替代计划分开。

真实 Runtime 与 Electron 浏览联合验收、截图证据登记、KR 数据来源可测量性、Manager 费用授权和实际经营试点仍待验证或实施。

Linux 集成检查通过 80 个测试文件，795 项通过、1 项跳过。类型检查、构建、AH-07 工程夹具和隔离 Electron 桌面启动及持久化检查通过。
