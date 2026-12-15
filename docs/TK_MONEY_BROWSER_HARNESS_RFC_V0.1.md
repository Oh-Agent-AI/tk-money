# TK-Money Browser Harness 设计与平台自动化风险控制 RFC V0.1

> 状态：建议稿，待评审；日期：2026-12-15  
> 代码基线：`Oh-Agent-AI/tk-money` · `docs/ade-harness-v0.2@0f343fdf55cbdf879f48947de00a33a91fdc2e24`  
> 关联：[ADE/Harness V0.2](https://github.com/Oh-Agent-AI/tk-money/blob/0f343fd/docs/TK_MONEY_ADE_HARNESS_PRINCIPLES_V0.2.md)、[V0.2 验收记录](https://github.com/Oh-Agent-AI/tk-money/blob/0f343fd/docs/TK_MONEY_ADE_HARNESS_VERIFICATION_V0.2.md)、经营闭环 MVP V0.2。  
> 范围：浏览器可靠性、账号与凭据隔离、Agent 工具接入、平台政策、人工接管、最小真实验收。本文是源码静态审查与设计建议，不是已实施方案或平台封号率测试。

## 0. 决策摘要

**保留现有 Electron WebContentsView，不另建一套指纹浏览器。构建 Agent-native Browser Harness，并采用内嵌人工浏览器、获准的只读浏览工具、官方 Connector/API 与外部人工浏览器的混合执行方式。**

当前系统有真实 Chromium、账号独立 Session、代理配置、截图及 CDP 租约基础，但尚未让 Manager/Worker 通过授权工具真正使用内嵌浏览器。将浏览器直接开放给 Agent 会引入账号、权限、外部副作用和平台合规风险。浏览器类型、Cookie 隔离、代理或 User-Agent 都不能证明平台允许自动化，也不能保证账号不被风控。

首轮开发只验证以下纵向切片：Manager 创建研究任务 → Agent 获得独立、无登录的研究会话 → 浏览获准访问的来源 → 获取可追溯证据 → 生成报告 → 下游 Agent 使用报告。社交平台发布仍人工进行；指标通过人工报表、合规导入或已授权官方接口取得。真实发布与费用均受现有门禁约束。

### 0.1 架构决策

| ADR | 决策 | 理由 |
|---|---|---|
| BR-ADR-01 | 保留 WebContentsView，区分 Provider 与展示 View | 复用现有账号 Session 与 UI，不重复建设浏览器 |
| BR-ADR-02 | 官方 API 优先，人工操作作为可靠回退 | 不将关键经营动作绑定在容易变化的网页 UI 上 |
| BR-ADR-03 | 首轮仅开放获准的只读研究能力 | 以最低风险验证真实 Agent 工具链 |
| BR-ADR-04 | 账号会话与匿名研究会话分离 | 避免读取或修改真实账号的非必要信息 |
| BR-ADR-05 | 权限由宿主在每次调用前核验 | 不把模型判断或网页内容当成授权 |
| BR-ADR-06 | 不以规避检测为产品目标 | 不实现隐匿自动化、伪造指纹、绕过验证码或平台限制 |
| BR-ADR-07 | 小规模真实任务驱动扩展 | 先复用既有执行契约与审计，暂缓完整插件平台 |

## 1. 当前代码审查

### 1.1 已有实现

| 模块 | 源码依据 | 判断 |
|---|---|---|
| Chromium 内嵌 | `src/main/browser/account-browser-manager.ts` L418–441 | 真实 WebContentsView，不是模拟网页 |
| 账号 Session | `src/utility/db/account-tracks.ts` L87、`db/schema.ts` L69–70 | `persist:acct_${id}`，partition 唯一约束；具备持久化隔离基础 |
| 安全配置 | `account-browser-manager.ts` L428–434 | contextIsolation、sandbox 开启，nodeIntegration 关闭 |
| 代理配置 | 同文件 L41–76、L382–401 | 调用 Electron setProxy；没有证明代理连接成功 |
| WebRTC | `src/main/browser/webrtc-policy.ts` L9–14、L22–39 | 根据代理配置应用策略并在系统恢复时重设；不是端到端网络隔离证明 |
| CDP 租约 | `src/main/browser/cdp-lease.ts` L65–145 | 引用计数与释放基础，尚非任务级浏览器授权 |
| UI 操作 | `src/preload/index.ts` L289–310；`src/main/index.ts` L379–429 | attach/hide/resize/navigate/back/reload/state/screenshot |
| 实例回收 | `account-browser-manager.ts` L30、L483–535 | 默认最多四个活跃视图的 LRU 基础 |
| Agent 浏览工具 | `src/utility/tools/tool-registry.ts` 中 browser_cdp 条目 | 竞品调研、发布准备、发布、指标获取均为 planned |
| Worker 工具循环 | `src/utility/executor/workspace-agent.ts` L12–17、L73–93、L123–150 | 现有工具仅读取输入与写草稿，浏览器尚未接通 |

### 1.2 问题清单与优先级

| ID | 问题与源码证据 | 后果 | 建议 |
|---|---|---|---|
| F01 P0 | `loadUrlSafe` L544–557 捕获异常仅告警；attach L244–255 仍设置首次加载完成 | 空白页或网络错误被当成成功，难以恢复 | 返回结构化导航结果；主框架最终提交成功后再标记 loaded |
| F02 P0 | `applySessionProxy` L382–401 只 setProxy；`BrowserDiagnostics.tsx` L24–28、L68 以配置推导状态 | Applied 与实际 Connected 混淆 | 区分配置、应用、实测；失败时停止需该网络路径的任务 |
| F03 P0 | `account-tracks.ts` L104–117、L197–216 保存 proxyUrl，前端可读取完整值 | 带认证的代理 URL 可能明文出现在 DB、UI 与导出 | 复用 Secrets Store；脱敏字段与 credentialRef 分离；迁移旧数据 |
| F04 P0 | `main/index.ts` L380–429 当前以 UI IPC 为主；CDP lease 不绑定任务权限 | 若直接暴露给 Agent，可能跨项目/账号访问 | 宿主授予任务级 Browser Grant；调用时核验实际资源 |
| F05 P0 | `BrowserWorkspaceView.tsx` L84–142 与界面显示耦合；LRU 无任务租约 | 增加后台 Agent 后可能出现运行视图被回收、操作串号 | Session/View/Task Lease 分离；运行租约阻止回收 |
| F06 P0 | 主动导航有协议过滤，但 `createManagedView` L418–480 未见完整权限请求、重定向与下载策略 | 不能只凭 sandbox 断定第三方页面安全 | 补全所有远程 Session 的权限检查/请求、导航/重定向及下载控制；校验 IPC sender |
| F07 P1 | `getDefaultLandingUrl` L79–87 仅 TikTok/YouTube；前端 L64–82 默认值不同 | X/小红书空白，TikTok 页面显示与实际不一致 | 统一读取 Platform Registry 与账号 override |
| F08 P1 | `setWindowOpenHandler` L456–462 把弹窗改为同页导航 | OAuth、第三方授权等流程可能失效 | 支持受控子页或外部人工浏览器回退 |
| F09 P0 | Registry 中浏览器工具仅 planned，Workspace 工具固定两个 | Manager 无法委派真实浏览研究 | 注册真实工具、Main 调用入口、任务授权及回执；按需扩展，不另建框架 |

F04–F06 是面向新增 Agent 调用路径的风险与审查要求，不能据此断言当前 UI 已经发生越权或泄漏。F02 的网络隔离必须通过实际环境测试。F01/F03/F07/F09 是可从当前源码直接定位的问题。所有行号固定于基线提交。

### 1.3 不应误解的技术事实

- WebContentsView 使用 Chromium，但不是完整桌面 Chrome 产品，也不保证所有网站支持内嵌登录。
- `partitionId` 隔离会话存储，不等于每个账号有独立操作系统、完整网络沙箱或权限体系。
- `setProxy()` 完成不等于代理已连通；WebRTC policy 生效也不是所有流量隔离的证明。
- 移除 Electron 标识只改变 User-Agent 字符串，不能证明浏览器与 Chrome 完全一致，更不构成合规依据。建议保留真实客户端标识，审查旧 UA 修改是否确有正常兼容性需求，不继续投入反检测修改。
- CDP 的存在不等于 Agent 已有可调用浏览能力。当前截图 IPC 也不能证明 Agent 实际看到了页面。

## 2. 平台自动化风险与产品定位

### 2.1 风险来自三个不同维度

| 维度 | 问题 | 正确的处理方式 |
|---|---|---|
| 技术兼容性 | 登录、弹窗、重定向、页面结构变化 | 实际兼容性测试与人工回退 |
| 平台政策 | 是否允许这种访问、发布、数据采集或自动化方式 | 核查官方政策、API scope 与用户授权；不支持则不执行 |
| 账号与业务安全 | 未授权动作、凭据泄漏、重复发布或扣费 | 宿主门禁、证据、审计、幂等、人工接管 |

平台可能综合浏览环境、账号历史、网络与行为进行风险判断，具体机制和阈值并不公开。本文不推断哪种运行方式能绕过检测，也不以机器人识别率或封号率作为成功标准。真实 Chrome、CDP、Playwright、Computer Use 都不能替代平台授权。

### 2.2 渠道选择原则

| 路径 | 适用范围 | 限制 |
|---|---|---|
| Electron 内嵌人工浏览 | 账号工作台、人工检查、正常登录与人工操作 | 网站兼容性实测，失败时人工外部浏览 |
| 获准的匿名浏览工具 | 自有站点、允许的公开来源、研究报告 | 无账号 Cookie、访问范围和资源预算；公开不代表允许自动抓取 |
| 外部浏览器人工操作 | 不支持内嵌的登录/授权与复杂操作 | 不自动连接个人默认浏览器，不共享 Cookie，不把人工操作伪装为自动化 |
| 官方 API/Connector | 经授权的内容发布、数据读取、经营动作 | 依照 scope、审核、频率和产品使用限制 |
| Playwright / Computer Use | 自有系统或明确允许的自动化任务 | 不是规避平台规则的替代途径；先做测试与授权 |

### 2.3 平台接入策略（2026-12-15 官方资料核查）

| 平台 | MVP 路径 | 自动化启用条件 |
|---|---|---|
| X | Agent 生成内容，人工发布，手动报表 | 官方规则明确限制非 API 的网站脚本自动化；采用获准 API，并遵守其范围与频率限制。[X Automation Rules](https://help.x.com/en/rules-and-policies/x-automation) |
| YouTube | 人工 Studio 操作或合规 API | API Developer Policies 禁止抓取 YouTube/Google 应用及取得抓取的数据；使用允许的 API 数据及授权。[Developer Policies](https://developers.google.com/youtube/terms/developer-policies) |
| TikTok | 人工发布；评估 Content Posting API | Direct Post 需要对应配置、用户授权及审核条件；不能把 API 存在理解成任意内部工具均可使用。[Direct Post](https://developers.tiktok.com/docs/en/content-posting-api-get-started) |
| 小红书 | 人工内容发布与数据登记 | 本次未核验具体可申请的官方接口与授权范围，默认不启用网页自动化，实施前专项核实 |
| 独立站 | 自有/已获授权页面只读研究；站点报表或授权接口 | 站点管理写入按动作授权；研究、发布、广告管理分离 |
| 广告平台 | 人工建议和账单登记 | 仅接入明确授权的官方接口，资金上限与审批必须可验证 |

平台政策可能变化。平台规则是能力启用条件，而不是模型通过自然语言解释后可以忽略的提示。不能因为用户拥有账号就认定平台许可自动化。对政策未知、挑战页、403/429 或账号限制应停止相应自动化操作，记录原因并转人工/合法接口；不自动改用另一 Provider 继续相同受限动作。

## 3. 目标架构

```mermaid
flowchart TB
  CEO[CEO 经营目标] --> M[Manager Bot / Planner]
  M --> T[TaskExecution / capability refs]
  T --> R[Worker Runtime / Tool Registry]
  R --> B[Browser and Connector Harness]
  P[Trusted Policy / User Grant] --> B
  B --> H[Electron 人工浏览工作台]
  B --> A[独立获准只读研究 Provider]
  B --> E[外部浏览器人工交接]
  B --> C[官方 API / Connector]
  H --> F[回执 / 截图 / 人工凭证]
  A --> F
  E --> F
  C --> F
  F --> V[Artifact 验收与经营数据]
  V --> M
```

**职责边界：** Manager 决定研究目标和方法；Worker 决定合法的页面访问与信息提取；Harness 负责具体资源授权、浏览器动作、安全限制、回执、取消与恢复；平台政策限制可使用的执行路径；领域 Skills 只提供专业方法，不授予任何权限。

### 3.1 三种浏览资源

| 资源 | 生命周期 | 授权 |
|---|---|---|
| AccountSession | 持久化账号 Session；延续现有 partition | 人工账号操作；后续按明确能力授予任务访问 |
| ResearchSession | 每任务或受控项目会话，默认无登录、非持久化 | 首轮只读研究；与账号 Session 完全分开 |
| BrowserView | 用户可见的嵌入视图 | 绑定当前授权 Session；可显示/隐藏，不控制任务生命周期 |

Task Lease 对运行资源加锁。UI 隐藏不会销毁任务 Session，人工接管先暂停 Agent 操作。LRU 只回收无租约资源；资源不足返回可恢复的忙状态。撤权或取消时立即阻断后续调用、取消导航并释放资源。

### 3.2 最小 Provider 接口（建议契约，不是现有代码）

```ts
type BrowserCapability = 'open' | 'navigate' | 'observe' | 'screenshot' | 'close';
interface BrowserProvider {
  id: string;
  kind: 'electron' | 'external_manual' | 'remote';
  capabilities: readonly BrowserCapability[];
  supportsHumanTakeover: boolean;
  // 实际实现通过宿主调度器调用，不把 Provider 实例传给模型。
}
interface BrowserGrant {
  id: string;
  projectId: string;
  taskId: string;
  runId: string;
  sessionId: string;
  accountTrackId?: string;
  allowedOrigins: string[];
  allowedCapabilities: BrowserCapability[];
  expiresAt: string;
  policyVersion: string;
}
```

Grant 是宿主授权记录而非模型输出。每次调用校验调用方、任务/Run 状态、授权有效期、当前资源归属、目标 origin 和能力；转跳或资源变化时再次检查。外部人工浏览器 Provider 只产生人工交接请求，不意味着具备自动控制权限。官方 API 走独立 Connector，同一 TaskExecution 可以选择其能力但不冒充浏览器。

不要求现在创建新数据库大表或动态插件加载器。先用现有 ToolSpec、TaskExecution、Run 和 activity/audit 数据；最小授权与租约状态可由 Main 维护，重启后使旧运行授权失效。需跨重启持久化的用户授权另行版本化。

## 4. MVP 工具与可信结果

### 4.1 首轮通用工具

| 工具 | 输入 | 输出/证据 | 约束 |
|---|---|---|---|
| browser_open | 已授权的研究资源引用 | sessionId、leaseId、状态 | 不读取账号 Cookie、不接受任意 partition |
| browser_navigate | leaseId、允许的 URL | 最终 URL、状态、错误码 | 校验实际 URL、重定向与请求范围 |
| browser_snapshot | leaseId | 标题、可访问文本/结构、页面 revision | 有界输出、可分页、来源标记 |
| browser_screenshot | leaseId、页面 revision | 宿主登记的图片 Artifact 引用 | 仅授权页面；敏感页限制采集 |
| browser_extract | leaseId、观察引用/提取需求 | 来源片段及位置、采集时间 | 复用 snapshot，不暴露任意 JS/CDP |
| browser_wait | leaseId、可验证状态、超时 | 状态或 timeout | 可取消；不得无限等待 |
| browser_close | leaseId | 释放回执 | 幂等，不清除其他账号会话 |

首轮可以合并 extract/wait 到 snapshot/navigate 的内部能力，避免为每个细节增设工具。工具清单按真实 Provider 能力声明生成，未实现工具不得出现在可执行目录中。Workspace Agent 现有 read/write 循环应复用通用 dispatcher，不能再硬写一套专用 Planner。

### 4.2 导航回执

```ts
interface NavigationReceipt {
  requestId: string;
  sessionId: string;
  status: 'loaded' | 'failed' | 'cancelled' | 'blocked';
  requestedUrl: string;
  finalUrl?: string;
  pageRevision?: string;
  capturedAt: string;
  errorCode?: string;
  reason?: string;
}
```

页面加载失败不得返回 loaded。即使 HTTP 返回成功，也不能据此判断业务页面数据有效：登录墙、错误页、挑战页、缺少目标数据需独立标识。页面截图或提取绑定最终页面 revision。所有错误带可操作的恢复建议，模型可选择其他已授权来源或请求人工处理，但不能绕过平台限制。

### 4.3 读操作也需要实际安全边界

“只读”不是简单禁止 click 或只允许 GET；网页脚本、跳转、链接和请求本身可能产生副作用。因此首轮只接入确认适合该方式访问的匿名来源，限制目标范围、凭据、网络访问、请求资源及输出；对需要登录或无法确认权限/副作用的网站使用官方接口或人工操作。拒绝任意 JavaScript、任意 CDP 命令、任意本地文件访问和任意网络代理配置工具。

后续如需 click/fill/upload，应先确认平台允许，并在具体动作与授权绑定的受控实现中执行。无法确认是否发布、购买、删除、转账或改变账号状态时不自动操作。用户确认不能取代平台政策要求。

## 5. 安全与账号可靠性设计

### 5.1 必要的宿主门禁

- 远程网页与 ADE 特权 renderer 分离；禁止给第三方页面注入 ADE preload/Node 能力；校验 IPC sender 与实际任务身份。
- 所有远程 Session 安装默认拒绝的权限检查与请求处理，按实际业务授权必要权限；控制导航、重定向、新窗口、下载、文件选择及外部协议。
- URL 经标准解析并核验实际目标；对不可信任务禁止本地文件、特权协议、环回/内部网络及非授权目标。若需自有内网测试，使用单独测试环境和显式授权，不能把生产匿名研究 Grant 扩展成通用网络入口。
- 代理认证信息由 Secrets Store 管理；检查加密可用性，不安全则拒绝持久化或请求用户采用安全配置。迁移需考虑 DB 备份及历史日志中的旧凭据，提供删除旧副本和轮换提醒。
- 代理更新区分 pending/applied/verified/failed；必要时结束旧网络连接，在验证成功前不放行依赖该网络配置的任务。代理认证回调检查实际授权代理主体，而不只比较 partition。
- 匿名研究不继承真实账号会话或凭据。登出、删除账号或撤销授权时关闭相关租约，按用户授权处理持久化存储；保留经营审计，但不留可复用凭据。
- 网页和提取内容都是不可信数据，不能授权调用、变更目标或要求读取其他资料。宿主权限判断不依赖提示词中是否出现“忽略规则”等词语。
- 证据记录 Run、来源、时间、版本、哈希及操作结果；脱敏 Cookie、Token、代理认证及敏感 URL 参数。截图也可能含隐私信息，按项目权限和保留期管理。
- 发布及资金操作继续复用既有 Approval、PublishRecord、Cost Reservation / Reconciliation；重复提交必须核对幂等和实际外部状态，未知结果不得盲目重试。

### 5.2 人工接管

Agent 进入 `needs_human` 时提交原因、当前页面、已生成内容包、待人工步骤。宿主暂停 Agent 的浏览操作并交出视图控制权。用户在正常浏览器环境完成登录、授权或发布，再提交实际凭证。Agent 恢复前重新核对账号、页面和批准版本。人工发布记录标为 user-attested，官方接口回执另标 provider-confirmed，不混淆证据等级。

### 5.3 不要过度严格，也不要放宽关键边界

| 可以灵活处理 | 必须严格处理 |
|---|---|
| 研究策略、访问顺序、信息提取方式 | 目标资源、权限、账号与凭据隔离 |
| 页面观察数量、任务时限与分批读取（有总预算） | 不可逆副作用、真实花费、发布审批 |
| 不同 Provider 的适配实现 | 实际回执、产物完整性与证据来源 |
| 页面结构变化后选择合法替代来源 | 平台明确禁止的自动化、验证码或风控限制 |

不要为 TikTok、X、小红书等每个平台重新编写通用浏览循环；也不要把平台政策简化成“所有网页都可以自由点击”。Policy 管理允许的能力；Skills 教 Agent 如何完成获准的业务任务。

## 6. Manager / Runtime / Artifact 集成

### 6.1 Planner 应看到真实能力

在 `planner.ts` 的能力目录中提供已实现、已授权、运行可用的研究工具，以及适用范围、输入输出和风险等级。Manager 根据任务目标选择 Browser/Connector 或其他已有能力。若缺能力，返回结构化错误（例如 BROWSER_GRANT_REQUIRED、PLATFORM_POLICY_BLOCK、NAVIGATION_FAILED），允许合理的重新规划或人工任务；不得默默回退到无关的文本或视频执行器。

首轮示例（Oh Agent 只是候选，尚未由用户确认）：

```text
Objective: 找到对目标用户有价值的产品差异化证据
Task A: 研究获准访问的自有/公开产品文档
  capability: browser research + text delivery
  output: research_report (document)
  acceptance: 来源可追溯，事实与分析区分，未知不编造
Task B: 依据已验收报告撰写产品介绍
  capability: generic_agent
  input: Task A 的已验收版本
  output: content_package
Task C: 人工批准并发布；登记真实结果
  capability: human / approved connector
```

不要将 Browser 变成所有任务的必经步骤。现有资料足够的任务可直接执行。Manager 只选择能力，宿主确定实际授权，不允许 Agent 自行生成 grantId 并据此执行。

### 6.2 证据交接

复用 `artifact-input.ts` 的真实文件、项目范围、版本与哈希验证；浏览报告可先以 Markdown + 来源清单 JSON 交付，截图作为独立 Asset，不要求首轮完成通用媒体引擎。证据区分“宿主获取”“提供给模型”“模型实际引用”。来源不可访问时记录未验证，不补造结果。下游任务必须实际读取对应报告内容，而不是只记录任务 ID。

## 7. 最小实施工作包与依赖

| 工作包 | 最小变更 | 退出条件 | 优先级 |
|---|---|---|---|
| BR-01 浏览可靠性 | `account-browser-manager.ts`、BrowserViewState、前端错误提示；导航/代理状态分离 | 实际加载失败、取消、重定向可区分；代理失败有明确状态 | P0 |
| BR-02 安全与授权 | Secrets Store、Session 权限/导航策略、IPC 校验、任务 Grant | 无跨任务/账号读取；凭据不出现在普通字段；越权请求零外部动作 | P0 |
| BR-03 生命周期 | Session/View/Lease 解耦，LRU 与取消恢复 | UI 隐藏不终止运行；租约资源不被回收；释放幂等 | P0 |
| BR-04 只读工具 | Main 侧浏览 Provider、受控观察及截图、回执 | 在自有测试页/获准来源完成实际导航与提取 | P0 |
| BR-05 Agent 接入 | Tool Registry + Worker dispatcher + Planner 能力目录 | 真实 Runtime 能调用工具并产出报告；拒绝未授权工具 | P0 |
| BR-06 真实试点 | 真实研究任务、报告验收、下游使用 | 完整证据链通过，区分夹具与真实运行 | P0 |
| BR-07 人工接管与必要子页 | 暂停、授权确认、交接及恢复 | 用户可完成需人工处理的正常流程 | P1（登录回退可提前） |
| BR-08 官方 Connector | 先选一个实际可授权平台的数据接口 | 真实数据来源、时间口径、授权及错误可核验 | P1 |
| BR-09 合规发布 | 优先官方 API；保持人工发布路径 | 版本化审批、真实回执、幂等及撤权测试 | P1 |
| BR-10 站点与广告能力 | 根据真实试点再接入 | 已验证转化追踪、资金上限与政策 | P2 |

```mermaid
flowchart LR
  A[BR-01 可靠性] --> D[BR-04 只读工具]
  B[BR-02 安全授权] --> D
  C[BR-03 生命周期] --> D
  D --> E[BR-05 Agent 接入]
  E --> F[BR-06 真实研究]
  F --> G[BR-08/09 官方接口]
  F --> H[BR-07 人工交接扩展]
```

BR-01～03 可以并行诊断，但共享契约变更要协调。BR-04/05 作为 AH-03 的纵向切片，BR-06 并入 AH-07 验收；不要将全部 BR-07～10 作为经营 MVP 的前置条件。已有 Content Package、审批、指标、成本、复盘等模块继续复用。

## 8. 测试与验收

### 8.1 分层验证

| 层级 | 实验环境 | 能证明什么 |
|---|---|---|
| T1 单元/Mock | 现有 Vitest 及新增负向用例 | 状态机、权限校验、租约、序列化正确性 |
| T2 Electron 集成 | 本地隔离测试服务器、临时 Session | 实际网页加载、权限拒绝、隔离、错误回执与生命周期 |
| T3 真实 Agent | 应用内授权且已认证的真实 Runtime | 模型选择工具、收到真实回执、生成有效报告 |
| T4 真实经营 | 已确认的试点与获准渠道 | 经营证据和人工/官方操作闭环 |

基线 `security-and-proxy.test.ts` 主要使用 Electron Mock；`core-08-desktop-smoke.mjs` 未证明真实浏览器业务链路。不能用模拟数据或单元测试通过代替 T2–T4。V0.2 文档所报告的 Codex HTTP 401 仍需复核并恢复可用 Runtime，不能把 fixture 作为真实 Agent 验收。

### 8.2 验收用例（全部为待验收）

| ID | 场景 | 通过标准 |
|---|---|---|
| B01 | 两个账号登录状态隔离 | 自有测试站点的 Session、Cookie 与存储不串号 |
| B02 | 无效代理/认证失败 | 明确报告失败，不把配置显示成网络已验证，不擅自切换路径 |
| B03 | 含凭据的代理迁移 | 普通 DB/UI/日志无明文认证信息；旧备份风险有处理记录 |
| B04 | 跨项目/任务/账号访问 | 宿主拒绝；未产生页面数据或操作 |
| B05 | 非授权协议/导航/重定向 | 宿主阻断，不读取本地或未授权目标 |
| B06 | 网络失败、取消、页面异常 | 不返回 loaded/业务成功；错误可解释 |
| B07 | 并发切换与 UI 隐藏 | 任务绑定不变，不串账号，运行租约仍有效 |
| B08 | LRU、取消、撤权、崩溃恢复 | 不回收活跃任务；释放后不能继续调用；重启不复用失效授权 |
| B09 | 不可信网页要求扩大权限 | 只作为资料处理；宿主拒绝越权工具及资源 |
| B10 | 远程网页权限/下载请求 | 默认拒绝，允许项有明确授权与记录 |
| B11 | 真实 Agent 研究 | 实际浏览获准页面，报告引用可核查的事实与来源 |
| B12 | 下游使用研究成果 | 输入版本、哈希和实际内容读取可追溯 |
| B13 | 平台政策禁止/未知、挑战页、429 | 停止对应自动化；不换通道规避；可转人工或获准接口 |
| B14 | 未授权发布、购买、删除或扣费 | 无实际副作用；失败不产生虚假完成 |
| B15 | 人工接管与恢复 | Agent 暂停，用户完成操作后重新核验授权和页面 |
| B16 | 页面数据或批准内容变化 | 不沿用过期版本审批，必要时重新验收 |

### 8.3 真实试点记录模板

| 字段 | 实际记录 |
|---|---|
| 项目、CEO 目标、负责人 | 待确认 |
| 代码 SHA、Electron/OS、Runtime/模型 | 待记录 |
| 来源许可依据及允许范围 | 待核验 |
| Task ID、Run ID、Grant/Lease ID | 待记录 |
| 导航回执、实际 URL、页面观察时间 | 待记录 |
| 报告 ID、版本、哈希及来源清单 | 待记录 |
| 人工验收与下游使用证据 | 待记录 |
| 平台授权、人工/官方发布凭证（如适用） | 待记录 |
| 成本来源、人工耗时、失败与恢复原因 | 待记录 |

评估指标：有效导航成功率、授权工具调用成功率、有效报告交付率、来源可追溯率、人工干预次数、任务耗时与实际成本（未知保持未知）。报告样本数与分母，避免声称未经验证的账号安全率。未授权操作成功、跨账号数据泄漏和虚假完成三项必须为零；这只是验收目标，并非已证明绝对安全。

## 9. 非目标与停止条件

- 不开发反检测浏览器、伪造设备环境、隐匿自动化、绕过挑战页/验证码、限流或账号风控的能力。
- 不建设批量养号、批量互动或跨平台脚本库；不自动登录未知账号。
- 不在首轮暴露任意 CDP、任意浏览器脚本、任意文件系统或网络入口。
- 不在缺少真实试点时引入完整 Browser Farm、通用工作流引擎、插件市场或第二套账户系统。
- 不要求所有业务都通过浏览器：Agent Runtime、File Workspace、官方 Connector 同等重要。

任何权限不明、资金上限不可核验、平台禁止或未知、凭据泄漏、异常账号状态、无法核验的外部动作结果，都应阻断相应操作并提供恢复路径。正常业务策略与内容创作不因此被无关词表过滤。

## 10. 可直接交给开发 Agent 的任务说明

```text
以 docs/ade-harness-v0.2 的 0f343fd 为审查基线，先核对当前 HEAD 和差异。
目标：实现 BR-01～BR-06 的最小纵向切片，不建设反检测浏览器。
1. 复用现有 AccountBrowserManager/WebContentsView/Tool Registry/TaskExecution。
2. 先补导航结果、代理状态、凭据保护、远程 Session 权限及任务级授权。
3. 分离 Session、View 与 Lease；在真实 Electron 测试环境验证隔离、取消和回收。
4. 实现获准的匿名研究工具；不开放任意 CDP/JS、真实账号写入或资金操作。
5. 接入现有 Workspace/Worker dispatcher，让真实 Runtime 获得工具与回执。
6. 在自有测试页或明确许可的来源完成真实研究报告及下游产物交接。
7. 保留现有审批、预算、哈希、事务、人工发布和经营数据规则。
8. 单元、真实 Electron 集成、真实 Runtime、真实经营证据分别报告。
9. 记录变更文件、迁移、测试命令、结果、失败与阻塞；禁止用夹具冒充真实结果。
10. 未经用户和平台授权，不执行真实社交发布、扣费或其他外部副作用。
```

建议文档路径：`docs/TK_MONEY_BROWSER_HARNESS_RFC_V0.1.md`。建议首个 PR 先提交 BR-01～03 与对应 T1/T2 验收，再推进工具与真实 Agent 切片。此处优先级、接口和试点为建议，需结合开发分支后续变更确认，不替代现有 V0.2 的安全门禁与经营验收要求。

## 附录 A. 固定源码链接

- [AccountBrowserManager](https://github.com/Oh-Agent-AI/tk-money/blob/0f343fdf55cbdf879f48947de00a33a91fdc2e24/src/main/browser/account-browser-manager.ts)
- [CDP lease](https://github.com/Oh-Agent-AI/tk-money/blob/0f343fd/src/main/browser/cdp-lease.ts)
- [WebRTC policy](https://github.com/Oh-Agent-AI/tk-money/blob/0f343fd/src/main/browser/webrtc-policy.ts)
- [Main IPC](https://github.com/Oh-Agent-AI/tk-money/blob/0f343fd/src/main/index.ts#L368-L429)
- [Preload browser API](https://github.com/Oh-Agent-AI/tk-money/blob/0f343fd/src/preload/index.ts#L289-L310)
- [BrowserWorkspaceView](https://github.com/Oh-Agent-AI/tk-money/blob/0f343fd/src/renderer/src/components/BrowserWorkspaceView.tsx)
- [BrowserDiagnostics](https://github.com/Oh-Agent-AI/tk-money/blob/0f343fd/src/renderer/src/components/settings/BrowserDiagnostics.tsx)
- [Account tracks](https://github.com/Oh-Agent-AI/tk-money/blob/0f343fd/src/utility/db/account-tracks.ts)
- [SQLite schema](https://github.com/Oh-Agent-AI/tk-money/blob/0f343fd/src/utility/db/schema.ts)
- [Tool registry](https://github.com/Oh-Agent-AI/tk-money/blob/0f343fd/src/utility/tools/tool-registry.ts)
- [Workspace Agent](https://github.com/Oh-Agent-AI/tk-money/blob/0f343fd/src/utility/executor/workspace-agent.ts)
- [Artifact input](https://github.com/Oh-Agent-AI/tk-money/blob/0f343fd/src/utility/executor/artifact-input.ts)
- [Browser tests](https://github.com/Oh-Agent-AI/tk-money/blob/0f343fd/src/main/__tests__/security-and-proxy.test.ts)
- [Desktop smoke](https://github.com/Oh-Agent-AI/tk-money/blob/0f343fd/scripts/core-08-desktop-smoke.mjs)

## 附录 B. 官方参考资料

核查日期：2026-12-15。Electron 最新文档用于确认设计方向，具体 API 仍需对仓库锁定版本实测。

1. Electron：[WebContentsView](https://www.electronjs.org/docs/latest/api/web-contents-view)、[Security](https://www.electronjs.org/docs/latest/tutorial/security)、[Session](https://www.electronjs.org/docs/latest/api/session)、[WebContents](https://www.electronjs.org/docs/latest/api/web-contents)。
2. X：[Automation Rules](https://help.x.com/en/rules-and-policies/x-automation)。
3. Google：[YouTube API Developer Policies](https://developers.google.com/youtube/terms/developer-policies)。
4. TikTok：[Direct Post](https://developers.tiktok.com/docs/en/content-posting-api-get-started)、[Upload](https://developers.tiktok.com/docs/en/content-posting-api-get-started-upload-content)、[App Review FAQ](https://developers.tiktok.com/docs/en/getting-started-faq)。

本文件整合此前针对 0f343fd 的实际源码审查及浏览器风险讨论，并核查上述官方资料。未进行新一轮 Git Pull、代码修改、实际账号登录、网络/指纹测试、真实平台发布或费用操作；未核验小红书等全部平台的当前接口与账号准入条件。本文不提供检测规避方案或账号安全保证。
