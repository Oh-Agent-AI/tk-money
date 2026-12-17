# TK-Money × ZCode Browser Use 切片实施记录 V0.1

- 日期：2026-12-17
- 基线：`main@4cf0695`（在 `26ccef1` 的切片之上继续实施）
- 上游：ZCode `82a618d43999f50b22115cfba5d602ec2c6b9e8b`（V4.2.0）
- 范围：RFC 的 ZB-00～ZB-02 最小纵向切片、ZB-03 的宿主层受控动作能力，以及宿主显式开启的本地测试交互 Planner/Workspace 契约。

## 已实现

### 1. 上游依赖与来源

- 在根依赖固定 `playwright-core@1.59.1`；没有引入 ZCode monorepo 包或 `@zcode/shared`。
- 移植文件、改动与许可证边界见 [zcode/UPSTREAM.md](../src/main/browser/zcode/UPSTREAM.md)。上游根 license 为 Apache-2.0，上游没有根 `NOTICE` 文件；Playwright 的许可证与 NOTICE 随已安装依赖保留。
- `cdp-lease.ts` 的 `sendCommand` 增加可选 `sessionId`，透传给 Electron 35 已有的 CDP debugger API。

### 2. 语义快照

- `browser_snapshot` 保留原有 `text/offset/totalChars/links/headings/truncated` 等只读字段，并新增可选的 `semantic`：
  `ariaTree`、`elements[{ref, role, name}]`、`pageRevision`、`url`、`title`、`truncated`、`iframesOmitted`、`source`。
- ARIA 树来自 ZCode 的 Playwright injected script；本机 Electron 35.7.5 / Chromium 134.0.6998.205 实测可用。
- **iframe 首版不支持**：只读取主 frame；存在 iframe 时 `iframesOmitted > 0` 且 `truncated=true`，不返回跨 frame 文本，不接受跨 frame 动作。不会静默假装已支持。
- 语义结果按 UTF-8 限制在 16 kB、最多 200 个元素；超出时截断并如实标记。
- 语义失败不破坏旧文本快照：保留旧字段并返回 `semanticError: BROWSER_SEMANTIC_SNAPSHOT_FAILED`，同时清除该会话的旧 ref。语义快照本身只使用 CDP 与模拟视口，不需要创建可见宿主窗口（只读观察不会触发交互窗口）。

### 3. 宿主签发的 ref 与动作

- 宿主把 Playwright 的 `aria-ref=eN` 替换成一次性不透明 `bref_*`，并绑定当前 session、`pageRevision`、role/name。
- 每次 `browser_snapshot` 重新签发 ref；成功执行任何一个动作后立即推进 page epoch 并清空 ref。旧 revision、旧 ref、已使用 ref 均拒绝。
- 动作能力独立于旧只读能力：`BROWSER_CAPABILITIES` 与 `BROWSER_TOOL_NAMES` 仍只含原来的五个；新增 `click / fill / wait` 与 `browser_click / browser_fill / browser_wait`，必须显式写入 Grant。
- 已实现宿主层 `click`、`fill`、`wait(visible|hidden)`；动作对象由宿主构造，模型不能传 selector、CDP、JavaScript 或任意 action。适配层运行时只允许 `click`、`fill`、`waitFor` 与 `aria-ref=eN`。
- 一次只允许一个动作进入会话动作队列；并发调用同一 snapshot 时只有第一个可消费 ref。

### 4. 回执、日志与取消

- 新增 `BrowserActionResultReceipt`：operationId、kind、grant/lease/session/project/task/run、targetRef、前后 URL/revision、applied/blocked/failed/unknown、时间、错误码/原因与 evidenceRefs。
- 动作值（fill 的 `value`）不进入回执或审计日志。
- 动作派发前先在 `<dataDir>/browser-evidence/<sessionId>/actions/<operationId>.json` 写入 `unknown` 状态；结束后原子更新为最终状态（同路径覆盖）。如果进程崩溃，留下的 `unknown` 回执不会被当作成功，也不会自动重试。
- 取消或会话关闭会中止动作；超时、拒绝、未知结果分别返回不同状态。动作抛错时按 `unknown` 处理，提示需要重新观察/对账，不自动重放。

### 5. 隐藏宿主的真实渲染/输入面

实测发现只创建但不挂载的 WebContentsView 虽然有 DOM，但 `innerWidth=0`，且隐藏文档不发 rAF，导致真实指针动作无法完成。实现改为：

- `main/index.ts` 提供隔离的透明隐藏 `BrowserWindow` 工厂（不加载 preload、sandbox、无 Node 集成、无任务栏入口、不可聚焦）。
- `BrowserHarness` 在首次需要真实指针坐标的 `click` 时把研究视图挂到该独立隐藏窗口并用 `showInactive()` 显示，不挂到可见的 app window，也不抢焦点；关闭/撤销/退出时一并关闭。`fill`、`wait` 与只读语义快照仍走无窗口的 CDP/DOM 路径。
- 设置固定 1280×900 的模拟视口，视图启用 `backgroundThrottling:false`；Playwright 动作探针在隐藏文档没有 rAF 时使用有限计时回退。
- 主窗口关闭时释放 BrowserHarness，避免透明宿主窗口在 Windows 上让应用变成不可见后台进程。

### 6. 模型侧本地测试交互入口

- `browserResearch` 增加可选 `allowInteractionTest?: boolean`，并同步到执行契约 shape、严格解析/规范化、计划校验、Worker 策略指纹和 Planner 提示；旧任务不带该字段时语义完全不变。
- 该模式只允许 localhost / 127.0.0.1 / 私网测试 origin；公开 origin 即使填写 flag 也被解析器拒绝。Plan 校验和 Grant 签发都要求宿主显式设置 `ADE_BROWSER_RESEARCH_ALLOW_PRIVATE=1`；模型、网页内容和普通计划文本都无法打开宿主开关。
- 开启后，Generic Agent 为本 Run 签发的 Grant 才会额外包含 `click/fill/wait`；Workspace 授权只有同时看到契约 flag 与全部交互能力时，才把 `browser_click/browser_fill/browser_wait` 放进操作集合。三者为 `write` 风险级别，仍受任务级授权与 Guardrail 约束。
- Planner 仅在该宿主开关打开时提示 `allowInteractionTest=true` 与本地 origin 用法。`browser.harness.createGrant` Main 入口按持久化任务契约与宿主开关复核能力，不再由 Utility 任意申请。
- 交互测试流水线已用真实 Workspace loop 验证（假模型响应，经真实工具校验/授权/RPC 调度）：创建含交互能力的 Grant → `browser_open` → `browser_navigate` → `browser_snapshot` → `browser_click` → 交付 → 完成。

## 验证（实际执行）

环境：Windows，Node v22.19.0，pnpm 11.21.0，Electron 35.7.5，Chromium 134.0.6998.205。

| 命令 | 结果 |
|---|---|
| `pnpm add -E playwright-core@1.59.1` | 通过；根依赖与 lock 固定为 1.59.1 |
| `pnpm run typecheck` | 通过（node + web 均退出 0） |
| `pnpm test`（含新增交互契约的浏览器相关 8 个测试文件） | **51 passed / 51** |
| `$env:TEMP=<workspace>/.tmp-build; pnpm run build` | 通过；主进程、preload、renderer 均产出 |
| `node scripts/run-browser-use-spike.mjs` | **通过**，真实 Electron + WebContentsView + 真实 Playwright 注入/CDP |

### 真实 Electron Spike 证据

`scripts/browser-use-spike.ts` 在自建本地测试页上实际执行并返回 `ok:true`：

- 语义快照含 9 个可操作 ref；`iframe` 被披露为 `iframesOmitted:1`，iframe 内按钮未混入主 frame 元素，iframe 容器本身也不签发动作 ref；`display:none` 的隐藏按钮未被列入。
- 真实 `fill` 写入值且回执不含该值；回执 JSON 落盘。
- 真实 `click` 触发页面事件处理器，结果从 `idle` 变为 `clicked:verified-value`。
- 同名重复按钮得到不同 ref；先后点击分别命中第一个、第二个按钮（`first` / `second`）。
- 点击 `Go to next page` 后页面实际导航到 `/next`，新快照绑定新 URL 和新页面语义树。
- 旧 revision 被拒 `BROWSER_STALE_REVISION`；动作后旧 ref 被拒 `BROWSER_SEMANTIC_SNAPSHOT_REQUIRED`；只读 Grant 发起 click 被拒 `BROWSER_CAPABILITY_DENIED`。
- 关闭 lease 后 `webContents.debugger.isAttached() === false`；隐藏窗口关闭；Spike 退出码 0。

未运行/未验证：完整 UI 人工验收、真实外部模型调用（本轮为真实 Workspace/Guardrail/RPC 链路 + 合成模型响应）、账号浏览器与人工接管、OOPIF/iframe 动作、持久化 Artifact 登记、Code-Act 对照、打包后安装包许可证归档。

## 当前边界与后续门禁

1. **本地测试契约已进入 Planner/Workspace，但还没有真实外部模型与 UI 验收**。入口由宿主环境开关 `ADE_BROWSER_RESEARCH_ALLOW_PRIVATE=1` 控制（不是产品 UI/CEO 审批页），只适用于自有机器的本地测试站点；普通用户任务和公开来源不可用。真实外部模型、桌面审批体验与生产授权仍待完成。
2. **iframe/OOPIF 未纳入**。本轮明确返回 `iframesOmitted`，不提供子 frame 文本或动作；后续需按 frame 实际 origin 单独授权并验证 sessionId/清理。
3. **副作用门禁仍是下一阶段**。click/fill 不是天然只读；当前只在自有本地测试页验证，不能直接用于账号后台、提交发布、付款或删除。生产用途需要批准、对账、人工确认与更细的风险分类。
4. **回执是文件级初始版本**。有派发前 `unknown` 记录与最终状态，但尚未接入现有 Asset/DB 证据表，也还没有跨进程自动对账器；`Audit` 仍是内存列表。
5. **全量回归状态（不是一次全绿结果）**：在加入交互契约前，`pnpm test` 跑完 138 个文件，135 个通过、3 个超时（`db-migration-v29`、`management-skills`、`project-directory`），共 1289 passed / 1 skipped；这三个文件单独重跑 22/22 通过。以 `pnpm test --testTimeout=20000` 再跑，仍有 3 个超时且换成了 `db-migration-v33`、`r4-m5-workorder-acceptance`、`cost-authorization-section`，共 1291 passed / 1 skipped；单独重跑 21/21 通过。加入交互契约后最新浏览器相关 8 个文件为 **51/51 通过**，类型检查通过；未再完整重跑 138 文件全量。
