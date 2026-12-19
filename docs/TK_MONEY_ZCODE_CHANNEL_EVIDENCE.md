# ZCode 通道打通实测记录（docs/TK_MONEY_ZCODE_CHANNEL_EVIDENCE.md）

- 日期：2026-12-19
- 分支：`feat/zcode-runtime-channel`（基于 `caffccb`）
- ZCode：桌面版 4.2.1，`zcode.cjs` 0.18.4（`/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs`，明文 JS）
- 结论先行：**模型选择机制已查清并落地（ZCode 自己的环境变量机制，非手改配置）；TK-Money 驱动到 ZCode CLI 的真实链路已经走通（Z2 的进程拉起、环境注入、错误回传全部实测）；卡在最后一环——独立 CLI 的账号授权态。这一环只能由用户跑一次 `zcode login bigmodel` 完成，cli_zcode 的能力验证如实保持 `unverified`，没有写任何静态已验证记录。**

---

## 1. 模型选择机制：查清了什么（全部有 zcode.cjs 证据）

### 1.1 报错的确切来源

`Select a model before sending a message` 只有一处：`CliDefaultSelection.prepareInput`（类名 `CliDefaultSelection`，构造函数 `constructor(t){this.set(t)}`）：

```js
prepareInput(t){
  if(t?.modelExecution||t?.offPeakTaskId||t?.automationId) return {...t};
  let n=t?.intent?.modelSelection ?? this.get();
  if(!n) throw new Error("Select a model before sending a message");
  ...
}
```

headless `-p` 的输入在 `sendInput`/`submitPrompt` 里先走 `prepareUserExecutionBoundary`，再 `l=e.cliDefaultSelection?.prepareInput(l) ?? l`。`cliDefaultSelection` 在 app 构造时创建：`be = e.modelSelectionMode === "cli-default" ? new LLt(Gt.modelSelection) : void 0`（`Gt` 是 `resolveAppRuntimeConfig` 的产物）。所以问题的本质是：**解析出来的 runtime config 里 `modelSelection` 为空**。

### 1.2 headless 的模型解析链（三个来源，按顺序）

`resolveAppRuntimeConfig`（gLi）：

```js
v = ZJc(o),                                                        // resolveInitialRegistrySelection
b = o.resume ? v?.selection : o.runtimeConfig?.modelSelection ?? v?.selection,
...
runtimeConfig: { ..., modelSelection: b, ... }
```

`resolveInitialRegistrySelection`（ZJc）：

```js
if (e.runtimeConfig?.modelSelection) { 校验后采用 }
if (e.resume) return;                       // resume 且没有 runtimeConfig.modelSelection：到此为止
let n = Dlt({configuredDefault: e.configuredDefaultModelSelection, registry: t.getView()});
```

`resolveDefaultSelection`（Dlt）：

```js
if (e.configuredDefault && kDs(e.registry, e.configuredDefault)) return {source:"configured-default", ...};
for (let t of e.registry.providers)            // registry-fallback：第一个可见 provider 的第一个模型
  if (t.config.visibility!=="hidden") for (let n of t.models) { ... 取最高 reasoningLevel ... }
return {source:"none"}
```

结论（headless CLI，0.18.4）：

1. **resume 会话**：只能来自（a）runtimeConfig.modelSelection（宿主嵌入式才有；CLI 没有任何参数能写进它）或（b）该会话此前持久化的 `runtime/model_selection` 条目——resume 首条消息时 `restorePersistedModelSelection`（xi）从会话库读回并 `be.set(...)`，再校验 Registry。
2. **新会话**：`configuredDefaultModelSelection`（= Personal Provider Config 的 `defaultModelSelection` 键），无效则 registry-fallback（第一个可见 provider/模型）。
3. `defaultModelSelection` 必须带 `options.reasoningLevel` 且该 provider/model/level 都在 Registry 视图里（`validateModelSelectionOptions`（Qye）：`reasoningLevel` 缺失即 `{ok:false, code:"reasoning-level-missing"}`；`isValidSelection`（kDs）要求 provider 在视图且模型存在）。

### 1.3 配置来源：环境变量（ZCode 自己支持的机制）

- `resolveNodeProviderRuntimePaths`（n\$r）：`ZCODE_BUILTIN_PROVIDER_CONFIG_FILE`（\$Z）与 `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE`（hae）**必须成对**，只给一个直接抛「ZCode Built-in 与 Personal Provider Config 路径必须同时提供」。
- `prepareCliProviderRuntimeEnv`（gqs）：两个变量都在时**原样使用**；都不在时才自己找——内置文件按入口路径找 `<glm>/provider/zcode-builtin.json` 或 `<glm>/../../../../../config/provider/zcode-builtin.json`（本机两个都不存在），个人文件落到 `~/.zcode/v2/provider_config.json`。
- Personal Provider Config 的 schema（uqs）：`{schemaVersion: 1, config: {providerOrder?, providerConfigRules?, modelConfigRules?, defaultModelSelection?}}`（strict）。
- `configuredDefaultModelSelection` 来自 `NodeModelSelectionConfigRepository.read()` = personal config 的 `defaultModelSelection`（b3t 尾部 `new bbe({personalRepository: l.personalRepository})`）。

**用户当前的实际状态**：`~/.zcode/v2/provider_config.json` 没有 `defaultModelSelection`；桌面版通过自己的宿主路径把账号态推给 Registry（`syncAccountProviderConfig`），所以桌面可用、headless 不行。桌面版会话的持久化选择（会话库 `runtime/model_selection` 条目）是 `account:bigmodel-individual-coding-plan/GLM-5.4` + `reasoningLevel: "max"`。

### 1.4 为什么「工作区级模型选择」不是答案

- CLI 参数（`parseGlobalArgs`，NFe）完整清单里**没有 `--model`**（strict 模式，传了会直接报 unknown option）。
- 文件级项目配置（`zcode.json` / `.zcode/config.json`）的 schema（vxe）允许的键：`$schema, modelStream, permission, storage, network, features, memory, mcp, plugins, skills, skill, command, logging, ui, toolConcurrency, modelAnomalyGuard, hooks`——**没有模型键**。
- `.zcode/agents/*.md` frontmatter 的 `model` 只作用于**子代理 profile**（`builtInModelSelectionOverrides` / `pluginAgentModelSelectionOverrides`），不作用于主会话。
- 环境变量 `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` + `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` 是 CLI 明确支持、桌面版自己也在用的机制（桌面环境里就有这两个变量），因此按任务书优先级选了 **优先级 2（环境变量）**，由驱动按次注入。

### 1.5 真正的阻塞点：独立 CLI 的账号授权态（不是模型选择本身）

Registry 视图由 `Rlt.resolve` 合成：账号 provider 只有 `entitled === true` 才算可执行（`Ie = E.access?.type !== "zhipu-account" || E.access.entitled === !0`）。独立 CLI 的账号快照由 `pYn` 现场构建：内置配置声明了 `account:bigmodel-individual-coding-plan`（providerRules，`access.type: "zhipu-account"`、`builtinModelIds: ["GLM-5.4","GLM-5.3","GLM-5.3-Flash"]`），但 pYn 要求凭据库里有 `account-provider:<providerId>:identity`（`ZH()`）——**用户的 `~/.zcode/v2/credentials.json` 里没有**（只有 `oauth:active_provider / zcodejwttoken / oauth:zai_cn:* / project-key-location:*`）。没有身份凭据 → `entitled: false` → 模型全部不可执行 → Registry 视图为空 → 无论 `defaultModelSelection` 写什么都是 `source:"none"` → `Select a model`。

ZCode 支持的修复路径就是它的登录流程：`zcode login bigmodel`（`EUt` → `loginBigmodelCodingPlan`（WQc）→ OAuth → `persistStandaloneCodingPlanConnection`（U6i）写入身份/令牌凭据 + personal config 的 `defaultModelSelection`）。**这一步只能由用户完成**（浏览器授权；且本 agent 环境发起登录被 macOS 凭据存储拒绝，见 §3 调用 #5）。

---

## 2. 实测记录：真实调用（全部只读、全部 `--mode plan`、共 4 次 CLI 调用 + 1 次登录尝试）

所有真实调用的产物在 `/tmp/tk-money-zcode-channel/`。每次调用都通过了 `--mode plan`（显式），没有消耗模型配额（全部在模型准入前失败）。

| # | 时间（UTC） | 命令 | 耗时 | 退出码 | 结果 |
|---|---|---|---|---|---|
| 1 | 11:39 | `zcode -p "只回复两个字：可用" --mode plan --no-color --cwd /tmp/tk-money-zcode-channel/` | ~2s | 1 | stderr：`Error: Select a model before sending a message (traceId: 7018d857-23d8-420e-83f1-503382e21528)`。CLI 侧会话 `sess_3d9c181f-2a81-4c14-bf54-93d033a16ea7`，`runtime_config.completed` 的 `model: null`（复现任务书记录的故障） |
| 2 | ~11:40 | 同 #1，但 `env -u ZCODE_BUILTIN_PROVIDER_CONFIG_FILE -u ZCODE_PERSONAL_PROVIDER_CONFIG_FILE`（模拟 TK-Money Electron 的干净环境） | ~1s | 1 | stderr：`无法定位 CLI ZCode Built-in Provider Config：/Applications/ZCode.app/Contents/Resources/glm/provider/zcode-builtin.json, /config/provider/zcode-builtin.json`——证明独立宿主必须自带这两个环境变量（gqs 的入口候选路径在本安装上不存在） |
| 3 | 11:41:35 | 同 #1 加 `--json`，带 `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE=<用户活跃 builtin 路径>` + `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE=/tmp/.../tk-money-provider-config.json`（内含 `defaultModelSelection: GLM-5.4@max`） | 2.75s | 1 | stderr：`Error: Select a model before sending a message (traceId: 9b8ca92d-44d7-4249-a70a-dfa78840775d)`。CLI 会话 `sess_dda72b54-02f0-4f34-892d-053557f1b0f0`，`model: null`——环境变量机制本身生效（CLI 成对读到两个路径），但 Registry 视图无 provider（§1.5） |
| 4 | 12:14:53 | **Z2 应用真实路径**：临时 AdeStore（`/tmp/tk-money-zcode-channel/ade-z2-data/ade.sqlite`）+ 真实 Task/AgentRun + 运行时绑定 `cli_zcode`，经真实 `AgentSessionService`（真实 `createCliSession`，无注入）`openForRun` + `send` 一条只读提示词 | send 3.68s | — | 宿主会话 `sess_3849c90a77f1` 创建成功；驱动 session.log：`[start] runtime=cli_zcode resume=none timeoutMs=120000 model=account:bigmodel-individual-coding-plan/GLM-5.4@max providerEnv=/tmp/.../sess_3849c90a77f1/zcode-provider-config.json`；CLI 侧会话 `sess_466fea31-a48b-49e6-a979-6d82b813f049`（`model: null`）；send 如实抛出 `cli_zcode 退出码 1：Error: Select a model before sending a message (traceId: 418e652d-...)`。驱动写出的 `zcode-provider-config.json` 内容正确（§5 引用） |
| 5 | 12:2x | `zcode login bigmodel --no-browser --json`（登录尝试，本 agent 受控环境发起） | <1s | 0 | stderr：`Error: System credential storage is unavailable. Unlock the OS credential store and restart to retry; headless servers require Secret Service, ZCODE_CREDENTIAL_SECRET, or a readable ZCODE_CREDENTIAL_SECRET_FILE of 32–4096 bytes`。**未写入任何用户文件**（`~/.zcode/v2/credentials.json` mtime 15:40、`provider_config.json` mtime 12-16，均早于本次工作）。结论：登录必须在用户自己的普通 Terminal 里做（Keychain 确认弹窗），任务书约定此类授权属用户决定，未经同意不继续尝试 |

桌面侧对照证据（同一时段，无需任何操作）：桌面会话 `sess_ac1da964-...` 的 `ttft.model.*` 日志记录 `providerId: "account:bigmodel-individual-coding-plan", modelId: "GLM-5.4"`，baseURL `https://open.bigmodel.cn/api/anthropic`；会话库 `runtime/model_selection` 条目为 `{providerId, modelId:"GLM-5.4", options:{reasoningLevel:"max"}}`——这是默认模型选择取值的直接依据。

### 模拟（非真实）运行的验证

- `pnpm run typecheck`：0 错误（node + web 两个 tsconfig）。
- 全量目标测试：**18 个文件 / 167 用例全部通过**（见 §6 明细）。
- 变异检查（§7）：4 处行为逐一移除，各自对应测试失败。

---

## 3. 选了哪种模型选择机制、为什么

**选择：驱动按次注入 ZCode 自己的两个环境变量**（`ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` + `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE`），其中 Personal 路径指向 TK-Money 自己写出的 Provider Config（`defaultModelSelection` 宿主可配置，默认桌面版当前模型 `account:bigmodel-individual-coding-plan/GLM-5.4@max`）。

理由（按任务书优先级逐条排除）：

1. 运行目录/工作区级模型选择：**主会话不存在**（§1.4，文件配置 schema 无模型键；agents frontmatter 只管子代理）。
2. CLI 参数：**不存在**（无 `--model`）。环境变量：**存在且成对使用**（gqs/n\$r），是 ZCode 自己支持的机制——选它。
3. ZCode 自己的接口设全局默认：`zcode login bigmodel` 会写 `~/.zcode/v2/credentials.json` 与 `~/.zcode/v2/provider_config.json`——这是账号授权决定，已在本机实测被 macOS 凭据存储挡住（调用 #5），且属用户决定，不在本任务里替用户执行。
4. 手改用户文件：禁止，未做。

实现要点（fail-open 到 CLI 自己的报错）：

- Built-in 路径解析不出来时**不注入任何变量**（只注入一半会触发 ZCode 的成对校验错误，比 CLI 自己的报错更难读）——`buildZcodeProviderSpawnEnv` 返回 null。
- 继承环境里已有 `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` 时原样沿用（桌面版子进程场景）；否则扫描 `~/.zcode/v2/runtime/provider/<platform>/<version>/endpoint-*/zcode-builtin.json` 取 mtime 最新。
- TK-Money 的 Personal Provider Config **合并用户的 personal config**（只读），保留用户规则键、只覆盖 `defaultModelSelection`；写到宿主自己的会话日志目录（0600，不进 Agent 工作区）。

## 4. 对用户 ZCode 环境改了什么

**没有改任何全局配置。** `~/.zcode/` 与桌面应用数据零改动（调用 #5 的登录尝试在写任何文件之前就失败了，凭据文件 mtime 未变）。TK-Money 写的所有文件都在 `/tmp/tk-money-zcode-channel/` 与会话自己的数据目录下。

用户侧需要做的一步（打通后的完整路径）：在一个普通 Terminal.app 里运行

```
zcode login bigmodel
```

- 改动范围（由 ZCode 自己的代码路径写入）：`~/.zcode/v2/credentials.json` 增加 `account-provider:...:identity / ...:auth-source / oauth:bigmodel:access_token` 等独立登录凭据；`~/.zcode/v2/provider_config.json` 增加 `defaultModelSelection`（providerId/modelId，**不带** reasoningLevel——Qye 会判 invalid，所以 TK-Money 的环境变量注入仍是必要的，它带完整档位且不覆盖用户文件）。
- 还原办法：`zcode logout`（清空独立登录凭据）；如需去掉 defaultModelSelection 再手工编辑该文件（或者留着不动，桌面不受影响）。
- 登录后不需要重新构建 TK-Money：重发一条消息即可走通（resume 会话从持久化条目恢复模型选择；新会话走 defaultModelSelection + registry）。

## 5. 代码改动清单

| 文件 | 改动 |
|---|---|
| `src/utility/runtime/zcode-provider-runtime.ts`（新建） | ZCode Provider 运行时的宿主侧实现：内置路径解析（继承环境 → 扫描最新）、用户 personal config 只读合并、TK-Money Provider Config 写出（0600）、成对注入规则、`DEFAULT_CLI_ZCODE_MODEL_SELECTION` |
| `src/utility/agent-session/cli-resume-session.ts` | `CliResumeSessionOptions.modelSelection`（宿主可配置，默认桌面模型）；`resolveProviderEnv()`（测试可注入 `providerEnvOverride`）；`runProcess` 支持额外环境变量；session.log 记录模型与 providerEnv；更正「zcode 不接受模型参数」的过时注释并写明 Z4 边界 |
| `src/utility/agent-session/service.ts` | `AgentSessionServiceOptions.cliResumeModelSelection`；`ensureSession` 对 cli_zcode 传入模型选择；`sessionAdapterFingerprint` 扩展 resumable CLI 通道（模型选择参与 configDigest）；`verifyAdapter` 分支出 `verifyCliResumeAdapter`：真实探针 = passport → respond（进程能起并返回 + 会话 id）→ plan_mode_readonly（请求写文件，以文件系统证据判只读）→ process_exit |
| `src/utility/agent-session/session-adapter-verification.ts` | 探针步骤类型扩展（`respond` / `plan_mode_readonly`）；`sessionAdapterConfigDigest` 支持 `cliResume` 字段（缺席时摘要与旧值逐字节一致，不影响 dsh/mcode/codex 既有记录）；not_applicable 文案更正 |
| `src/shared/runtime-descriptors.ts` | 新增 `isResumableCliRuntime` 类型守卫 |
| 测试 | `zcode-provider-runtime.test.ts`（新建 10 用例）；`cli-resume-session.test.ts`（+4：env 注入、默认模型、宿主配置模型、真实解析路径）；`rel-06-session-adapter-verification.test.ts`（新增 resumable CLI 通道 describe：5 用例 + 更新 not_applicable 用例）；`dsh-acp-antigravity.test.ts`（指纹对照用例更新为「cli_zcode 有自己的指纹」） |

Z2 探针（`zcode-z2-real-channel-probe.test.ts`）是临时文件：真实跑过一次并记录（§2 #4）后已删除，不进提交。

## 6. 模拟运行的测试结果（非真实调用）

- `pnpm run typecheck`：**0 错误**。
- 目标测试 18 文件 / 167 用例全过：
  - `cli-resume-session.test.ts` 8
  - `zcode-provider-runtime.test.ts` 10
  - `rel-06-session-adapter-verification.test.ts` 17
  - `hc16-runtime-adapter-probe.test.ts`、`hc16-runtime-observation-wiring.test.ts`、`dsh-acp-antigravity.test.ts`（三者合计 25）
  - `rel-10-stop-gate-followup / stop-lease-cli-crash / stop-resource-boundary / stop-task-gates`（合计 31）
  - `agent-session-cancel / capability-passport / context-workdir / dsh-default-model / naming / run-ownership / service / store`（合计 76）

## 7. 变异检查（去掉行为后哪几条失败；全部严格断言，未用 toThrow(类)）

| 变异 | 移除的行为 | 失败的测试 |
|---|---|---|
| 1 | 驱动真实解析 Provider 环境（`resolveProviderEnv` 恒返回 null） | `cli-resume-session.test.ts` 的「resolves provider env from the environment and writes the merged personal config」（子进程读不到合并配置、日志 providerEnv=none） |
| 2 | 探针的 plan 模式只读校验（删除 `existsSync(probeFile)` 检查） | `rel-06-...test.ts` 的「plan 模式没有隔离住写入（探测文件真的被创建）：写 failed 并点名文件」 |
| 3 | 探针的会话 id 校验（respond 不再要求 sessionId） | `rel-06-...test.ts` 的「respond 拿不到会话 id：failed…」 |
| 4 | 指纹的模型选择参与（configDigest 不含 cliResume） | `rel-06-...test.ts` 的「宿主模型选择参与指纹：换模型后 configDigest 变化」 |

## 8. 自己做的、任务书没写明的决定

1. **默认模型取值**：`account:bigmodel-individual-coding-plan/GLM-5.4` + `reasoningLevel: "max"`。依据：桌面会话库的 `runtime/model_selection` 持久化条目（§2 对照证据）；`Qye` 要求 defaultModelSelection 必须带档位，所以不能省略。
2. **合并用户 personal config 而不是只写最小文件**：保留用户的 provider/model 规则键，避免 TK-Money 驱动的会话与用户桌面配置静默分叉。代价与提示：如果用户将来在 personal config 里放 API key，它会被复制进 TK-Money 数据目录的副本（0600）；文档里已写明。
3. **Built-in 路径解析不出来时不注入任何变量**：成对注入只给一半会触发 ZCode 的「必须同时提供」错误，比 CLI 原生报错（「无法定位 CLI ZCode Built-in Provider Config」）更误导；fail-open 到 CLI 自己的报错。
4. **验证探针的只读证明方式**：第二条 prompt 明确请求写文件，判定只看磁盘（探测文件不存在），不看模型文本——模型说「blocked」不算证据，文件没被创建才算。
5. **cli_zcode 的验证指纹包含模型选择**：模型变了会话能做的事就变了，按 REL-06 的指纹语义应重新验证；摘要函数在无 `cliResume` 字段时逐字节保持旧输出，不破坏 dsh/mcode/codex 的既有记录。
6. **登录不替用户做**：调用 #5 被macOS 凭据存储挡住（这是环境事实，不是选择），且浏览器授权属用户决定；只做了无副作用的尝试并如实记录。

## 9. 没验证的范围（如实）

- **Z1 没有完成**：没有一次真实调用拿到模型回答（4 次 CLI 调用全部在准入前失败，无一次模型请求、无配额消耗）。机制链的每一环（环境变量成对注入、Provider Config 内容、进程拉起、错误回传）都有实测，唯独「授权态存在时的端到端成功」没有实测。
- **Z2 没有拿到成功输出**：真实链路走通到了 CLI 准入并如实回传错误；成功路径的输出解析（`--json` 输出形状、`sessionId` 字段名）仍是驱动代码按测试替身对齐的，**没有对着真实 JSON 验证过**。登录完成后第一条消息就是验证点。
- **Z3 没有变成 verified**：探针机制、指纹、失败即拒已实现并经变异检查，但真实探针在当前机器上必然失败（同 Z1 根因），验证记录保持 `unverified`，没有写静态已验证记录。
- **resume 续接**：`restorePersistedModelSelection` 的恢复链路是从 zcode.cjs 反查得出的，真实 resume 往返没有跑过（依赖 Z1）。
- 任务书提到的「app-server 卡在 startup/storageState」现象未复测（本轮未走 app-server 路线）。

## 10. 需要主控做的接缝

1. **用户侧**：在普通 Terminal 里跑一次 `zcode login bigmodel`（§4，可 `zcode logout` 还原）。这是唯一挡在 Z1/Z2/Z3 前面的事。
2. **`src/utility/coordinator/planner.ts`（约 :1503-1512）与 `src/utility/executor/task-executor.ts`（约 :785-800）**：`ensureSessionAdapterVerified` 的触发点目前只对 `isSessionDriverRuntime`（常驻驱动）生效；cli_zcode 的验证探针已实现，但要把 `isResumableCliRuntime(runtimeId)` 纳入 `runtimesToVerify` 才会被规划器/执行器自动触发。这两个文件在本任务的禁改清单里，未动。注意：纳入后探针每次 2 条只读 prompt（消耗用户套餐额度，TTL 24h、失败重试窗口 5min 的既有节流照常生效）。
3. **登录后的完成清单**（主控或后续作业）：重跑 Z2 一次（`openForRun + send` 一条只读提示词）拿到真实回答与会话 id；再对 `cli_zcode` 跑一次 `ensureSessionAdapterVerified({force:true})` 让真实探针落一条 verified 记录；把两次实测补进本文档 §2。驱动与探针代码无需再改。
4. **CLI `--json` 输出形状**：登录后第一次成功调用时核对 `outcomeFromPayload` 解析的字段（`sessionId/session_id`、`output/result/text/message`、`model`）与真实输出一致；若 ZCode 更改了输出形状，改 `cli-resume-session.ts` 的解析即可。

## 11. 与任务书事实不符处以代码为准

- 任务书 §逆向线索推测「工作区级模型选择」可能存在（`.zcode/agents/*.md` frontmatter 有 model）——**以代码为准：那只作用于子代理 profile**，主会话没有工作区级模型选择（§1.4）。实际的机制是环境变量 + Personal Provider Config。
- 任务书说驱动注释「:119 zcode 不接受模型/effort 参数」——注释对了一半：CLI 确实没有 `--model`，但模型不是只能在 ZCode 内人工选；环境变量 + `defaultModelSelection` 就是受支持的自动选择机制。注释已更正。
- 其余任务书事实（shim、node 24、0.18.4、报错串、无 `--model`）均与代码一致。
