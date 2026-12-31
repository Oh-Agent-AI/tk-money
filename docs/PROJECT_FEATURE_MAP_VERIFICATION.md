# Project Feature Map 与受控 Playwright 验证指南（工作包 A）

## 1. 目录约定与格式

在项目目录下放置严格校验的声明式功能映射：

```
<projectDir>/verification/features/
  ├── orders-loopback-smoke.json
  └── orders-manual-checklist.md
```

- 仅支持 `.json` 与 `.md`（含唯一 ```` ```json feature-map ```` 声明块）。
- 固定包含：`schema: "project-feature-map/v1"`、`mapId`、`version`、`checks[]`（含固定 `id`、`entry`、`preconditions`、`steps`、`assertions`、`edgeBehaviors.{exception,cancellation,persistence}`、`evidenceRequirements`）。
- **安全边界**：只解析声明式数据，严禁 `script`/`eval`/`command`/`shell`/`javascript:` 等可执行字段；严格限制在 `<projectDir>/verification/features/` 作用域内，拒绝路径越界、符号链接、超限文件与重复 `mapId`/`check.id`。
- **兼容旧项目**：没有 `verification/features/` 目录的旧项目原样运行；未显式填写 `reviewTarget.featureMap` 的普通 `checkDefinitionId` 质检不受影响。

参考示例见：
- `docs/examples/verification/features/orders-loopback-smoke.json`
- `docs/examples/verification/features/orders-manual-checklist.md`

## 2. 按需查询入口

- **Manager 只读工具**：在 `reads` 中调用 `get_feature_map`（入参 `{ mapId?, checkIds?, relativePath?, includeChecks? }`）。返回摘要列表、匹配检查项、稳定 `definitionHash`，以及可直接复用的 `reviewTargetBinding`。
- **独立 Reviewer**：
  - 宿主在任务执行期按需通过 `queryReviewTaskFeatureMap(store, reviewTaskId)` 查询。
  - 当任务显式绑定 `reviewTarget.featureMap` 时，`generic-agent` 会在独立质检提示词中注入只读声明数据与版本/哈希约束。
- **桌面 / Utility RPC**：`IPC_CHANNELS.PROJECTS_GET_FEATURE_MAP`（`window.ade.projects.getFeatureMap(projectId, query?)`）。

## 3. 显式 Opt-in 绑定现有 D5 质检门禁

在 `reviewTarget` 中显式传入 `featureMap`（同时 `checkDefinitionId === featureMap.mapId` 且 `checkIds` 非空）：

```json
{
  "taskKey": "build_orders_ui",
  "required": true,
  "independentReviewer": true,
  "checkDefinitionId": "orders-loopback-smoke",
  "checkIds": ["entry-and-create-persist", "validation-error-handling", "cancel-draft-no-persist"],
  "featureMap": {
    "mapId": "orders-loopback-smoke",
    "version": "1.0.0",
    "definitionHash": "<64-char sha256 from get_feature_map>",
    "sourcePath": "orders-loopback-smoke.json"
  }
}
```

宿主在**创建/计划补丁、启动/会话独立性核验、报告登记（`registerTaskReviewReport`）与最终签收（`reviewTask` / `transitionTask` / `updateTaskStatus`）**全链路复核：
1. 磁盘上的实时 Feature Map 仍存在且 `version` + `definitionHash` 未漂移；映射变更后旧定义/旧审批不可复用。
2. `review_report`（`review-report/v1`）与 `review_evidence`（`verification-evidence/v1`）中的 `definitionBinding` 和 `candidateRef` 与当前候选及绑定完全一致。
3. 无证据、证据文件哈希被篡改、包含未脱敏 Cookie/凭据，或环境/浏览器不可用（`environment.ok=false` / `browserAvailable=false`）时禁止 `pass`。

## 4. 受控本地 Loopback Playwright 验证入口

使用已有 `playwright-core` 依赖运行受控本地合成站点验证（严格仅限 `127.0.0.1` loopback、拦截并中止所有非同源/公网请求、清空 Cookie、不写入生产凭据/PII）：

```bash
node scripts/run-feature-verification.mjs \
  --synthetic \
  --project-dir docs/examples \
  --map-id orders-loopback-smoke \
  --output-dir /tmp/tk-money-feature-verify
```

如果当前机器缺少真实 Chromium 浏览器可执行文件，适配器会诚实输出 `verdict: "inconclusive"` 与 `environment.browserAvailable: false`，绝不伪造 `pass`。
合成站点仅用于验证适配器。CLI 产物无法作为候选应用的 D5 通过证据。

## 5. 普通 D5 宿主验证

功能映射绑定中选择了 `playwright_loopback` 检查时，普通 `generic_agent` 质检 Run 进入宿主验证。任务需要：

- 明确确认的计划或仍有效的 CEO / 计划执行授权，且仍绑定目标当前候选、独立质检实例和精确的映射路径、版本、摘要与检查项。工作区质检使用现有独立 WorkerScope 及其租约。
- `runtimeMode: "workspace"`、现有交互测试开关 `ADE_BROWSER_RESEARCH_ALLOW_PRIVATE=1` 和声明了交互测试的浏览器任务契约。只允许一个规范化的 HTTP 环回 origin，且当前 Grant 必须精确匹配项目、账号、任务、Run、scope、origin 和交互能力。
- 必需交付项仅包含 `review_evidence` 和 `review_report`。混合映射中的人工项目保留 `inconclusive`，等待独立检查。
- 宿主提供有效的运行候选凭证。凭证匹配上述授权、审查实例、映射以及候选 Run、版本和完整产物摘要。

宿主在签发 Grant 前、调用 Playwright 前、浏览器操作前和登记时复核授权与候选。取消或失效后丢弃结果，重复执行不会生成第二组交付。报告与证据通过已有密封宿主回执写入 D5，并进入现有 Task / Approval 签收。应用凭证以实际供给的产物版本与摘要标识，`commitSha` 留空。

**通用应用供给边界**。对于非静态 HTML Kit，仓库仍没有可信的通用候选部署租约来源。宿主依赖 `HostFeatureVerificationDependencies.lookupRunningCandidate` 是一个只读查询，供集成方查询已存在的独占监听保留记录。提供方必须能够证明监听服务持续由该候选产物提供，并在候选替换、监听权丢失、撤销或过期时丢弃证明。它不启动服务，不接受模型提供的地址、提交号或在跑声明。对于未提供可信租约、也未声明下述受限静态 Kit 的质检 Run，返回 `FEATURE_VERIFICATION_PROVISIONING_REQUIRED`，不会签发浏览器 Grant、打开浏览器或创建通过报告。


## 6. P0-1 静态 HTML 交付验证 Kit（实机宿主入口）

参考 [pstack verification](https://github.com/cursor/plugins/blob/main/pstack/docs/guide/06-verify-and-ship.md)、[project-local verification example](https://github.com/poteto/verification-skill-example) 和 [Playwright trace viewer](https://playwright.dev/docs/trace-viewer)。借鉴项目内可重复的 launch、doctor、drive、evidence、cleanup 和明确断言，不复刻这些项目代码，也不再造一套任务系统。

在项目现有功能映射内显式声明 `"candidateProvisioning": {"kind":"single_html_artifact"}`（见 `docs/examples/verification/features/static-html-document.json`）。该声明参与原有 map version/hash，绑定现有 ReviewTarget。只支持 web / 根路径 / 每项真实 playwright_loopback / observe、wait、reload、navigate("/") / 必需截图；不支持模型提供命令、脚本或自行声称已启动。候选必须是目标 Run 的唯一已核验、归属此项目/任务/Run、版本和 SHA-256 完全一致的非空 UTF-8 .html 文档，最大 1 MiB。宿主读取一次并独占服务该字节快照，拒绝脚本、主动内容、网络属性、外部资源、凭据与明显 PII；实际浏览器上下文禁用 JavaScript，CSP 拒绝连接/表单/资源/导航元素，既有 Playwright 拦截所有异源请求。仅接受已确认、显式交互测试授权的单一非特权 `http://127.0.0.1:PORT`；独占绑定失败（含端口被占用）即停止，而非探测未知服务。非 GET/HEAD 根路径、非授权 Host、过期/取消均不提供内容。

- **launch/doctor**：由 Utility 宿主从冻结产物真实建立监听；核对身份、摘要和独占端口，禁止使用环境 URL 或任意 shell。租约仅在此进程内、30 分钟上限。
- **drive/evidence**：普通 D5 Generic review 自动进入既有 Playwright 入口，用真实 Chromium；无浏览器为 inconclusive，不允许注入假 launcher。每次操作及登记前复核当前候选、授权、WorkerScope 与 live grant。证据清单保留既有 definition hash、断言、图像及其 SHA；额外 `staticHostBinding` 绑定 project/reviewTask/run/instance/targetTask/targetRun、candidate id/version/sha 与独占供给 id、来源及 JS 禁用。宿主 receipt 再冻结 report 和 manifest 的 artifact id/version/sha；原 TaskReviewInstance、D5 报告、人工最终签收不变。
- **cleanup**：成功、失败、过期、取消均关闭本次独占 listener，不碰其他服务；旧授权、候选替换、文件篡改或重复登记保持 fail closed。截图必需时为空/缺失不能 PASS。真实候选判定与 synthetic fixture / manual observation 不混用。该 Kit 只验证静态候选实际浏览器渲染、断言与 reload，不宣称验证任意 Electron、SPA、API 或生产数据持久化。

## 7. 下一阶段生产 Full App Provisioner SPEC（尚未实现）

继续使用同一 ProjectFeatureMap、WorkerScope、D5 质检及证据/回执；不要新建调度器。仅允许用户/管理员在项目策略登记受版本控制的宿主 launch/doctor/cleanup 配方（明确工具、工作目录、参数模板、只读输入、环境 allowlist、资源预算和超时），模型只选择已审核 recipe ID+版本/hash。宿主以独立 worktree/容器，从批准版本/产物 digest 构建，签发独占实际监听和进程身份/租约（含 build receipt，不能以 HEAD 或“在跑”自报证明），对端口、进程树、artifact hash 持续复验；必须禁止继承真实用户凭据、外网/LAN、真实发布、跨任务数据和持久副作用，按任务撤销/cancel 清理。doctor 必须使用 scoped read-only health/assertions 并能证明服务实际来自候选；过期、监听替换、unknown 均 inconclusive。浏览器 trace 后续作为受限私有证据类型，默认不收集请求正文/密钥/session/未脱敏页面，审计可查看截图、DOM、断言和网络摘要，不强制上传公网 trace viewer。CLI/API/桌面验证适配器采用相同 host evidence contract，并分别验证可观察行为；编译通过只能作为一条检查证据，不能替代用户验收。
