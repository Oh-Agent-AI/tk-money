# 管家写记忆 证据文档（V1.5）

规格：`docs/TK_MONEY_V1.5_MANAGER_MEMORY_WRITE_SPEC_V0.1.md`（唯一依据，本包未修改规格）。
开发分支：`feat/v1.5-manager-memory-write`；基线提交 `d7c8a36`（=「改派 + 取消进行中任务」包复核后的头 `a4cff94` + 本包规格提交）。
代码与用例提交：`3264532`；证据文档单独提交于其后。

## 1. 改动文件（26 个，均在提交 `3264532`）

实现（12 个）：

- `src/shared/contracts.ts` — `ProjectMemorySource` 增加 `'manager'`。
- `src/shared/manager-contracts.ts` — `ManagerPolicy` 增加可选键 `autoWriteMemory`（缺省读产品默认 true，损坏回落 false）。
- `src/utility/db/okr.ts` — `createProjectMemory` 的 200 字上限对 CEO 与管家来源同时强制；`rowToProjectMemoryEntry` 按存值读回 `manager` 来源（无存值约束，不需要迁移）。
- `src/utility/db/manager-policy.ts` — `defaultManagerPolicy()`（true）、`minimalPermissionSettings()`（false）、`parseSettings`（缺键读 true、损坏最小权限）、`updateManagerSettings`（写整行）。
- `src/utility/bot/manager-policy.ts` — `mergePolicy` 补齐该键，输出形状与持久化读取一致。
- `src/utility/bot/manager-settings-service.ts` — IPC patch schema 增加 `autoWriteMemory: booleanPatch`（`.strict()` 未放宽）。
- `src/utility/bot/manager-executor.ts` — `propose_memory` 分支：开关事务内重读；关闭时待办消息与回执逐字同改动前；开启时去重 → 写入（`createProjectMemory`，来源 `manager`）→ 审计 `memory.create`（actor `manager`，带记忆 id、内容哈希、动作 id、理由）→ 回执带 `data: { kind: 'memory_write', written, memoryId | duplicateOf }`；事务提交后 `writeMemoryFile` 重新导出（与 CEO 手动添加同一路径，写失败不挡保存）。
- `src/utility/bot/manager-runtime.ts` — `propose_memory` 的 payload 提示词补写入指引；`guardMemberClaimReply` 接入记忆宣称核对（传 `turnId`），顺序成员、计划、记忆。
- `src/utility/bot/creation-claim.ts` — `MEMORY_CLAIM_HOST_NOTE`（规格 §2.5 原文逐字）、`detectMemoryClaim`、`memoryWriteBacking`、`recordMemoryClaimUnbackedAudit`（审计 `manager.memory_claim_unbacked`，带动作 id 与回合 id）。
- `src/utility/memory/prompt-memory.ts` — `selectMemoryForPrompt` 分组选取（CEO/复盘在前、管家在后，组内从新到旧，30 条 / 2000 字不变）；`renderMemoryPromptSection` 增加管家段（标题与每行格式按规格 §2.3 原文，没有管家记录时不输出）。
- `src/utility/memory/memory-file.ts` — `renderMemoryMarkdown` 为管家记录增加条件一节 `## 管家记录`（没有管家记录时输出逐字节不变，见「解读与待确认」第 2 条）。
- `src/utility/bot/management-context.ts` — 「已确认记忆」过滤改写为 `ceo || (retro && approvedRetro)`（运行时口径不变，类型收窄用；管家记录不进）。
- `src/renderer/src/lib/manager-settings-helpers.ts` — `AUTO_POLICY_KEYS`（含一键撤销遍历）、`MANAGER_POLICY_META`（label/impact 按规格 §2.1 原文）、草稿构造补齐。
- `src/renderer/src/components/bot/bot-memory-helpers.ts` — `memorySourceLabel` / `memoryEntrySourceLabel` 增加「管家记录」，不再把管家来源错标成复盘类文案。

用例（8 个）：

- `src/utility/__tests__/v1.5-manager-memory-write.test.ts`（新增，23 条用例，见 §3）。
- `src/renderer/src/components/settings/v1.5-manager-memory-write-manager-settings-ui.test.ts`（新增，E2 四条）。
- `src/renderer/src/components/bot/bot-memory-helpers.test.ts`（补管家记录标签断言）。
- 既有用例处置五处（见 §4）。

文档（4 个，原句保留、紧跟一条注明，见 §5）。

## 2. 规格 §2 落点

| 规格条目 | 落点 | 说明 |
|---|---|---|
| §2.1 开关 `autoWriteMemory` 默认 true | `db/manager-policy.ts` 全部读取规则、`shared/manager-contracts.ts` 可选键、`bot/manager-policy.ts` mergePolicy、`bot/manager-settings-service.ts` schema、`renderer manager-settings-helpers.ts` | 与基线上 `autoConfirmPlan` 同一写法；界面文案按 §2.1 原文 |
| §2.2 写入规则 1–4 | `manager-executor.ts` `propose_memory` 分支 | 1 空内容 / 2 超 200 字由 `createProjectMemory` 对管家与 CEO 同一口径强制（抛错 → 整单 rejected、事务回滚、无审计）；3 逐字相同（去首尾空白）不写入、回执 applied 且 `written:false` 带 `duplicateOf`；4 其余写入 |
| §2.2 写入时三条 | 同上 | `createProjectMemory` 来源 `manager`；事务提交后 `writeMemoryFile`（CEO 手动添加同一路径）；审计 `memory.create` 在分支内（`createProjectMemory` 本身不写审计） |
| §2.2 回执表 | 同上 | 逐字段断言见 A1 / A3 / C2 |
| §2.3 选取与渲染 | `prompt-memory.ts` | 分组选取 + 管家段；「不改的收录范围」三处未改：管理上下文（既有过滤，类型收窄不改口径）、成员工作上下文（manager 来源既不进 `ceo` 分支也不进批准复盘分支）、规划学习链（只认批准哈希） |
| §2.4 界面 | `bot-memory-helpers.ts`、`manager-settings-helpers.ts` | 面板来源标签不再把管家记录错标；管家记录沿用既有编辑/删除入口（CEO 可改删）；`ProjectMemorySettingsSection.tsx` 无按来源区分的提示需要改（「确认新版本」按钮只对无哈希复盘显示，管家记录不出现） |
| §2.5 提示词 | `manager-runtime.ts` ACTION_PAYLOAD_GUIDE | 什么时候写 / 不要写 / 200 字以内 / 以回执为准 |
| §2.5 核对说明 | `creation-claim.ts` + `manager-runtime.ts` | 逐字原文、空一行追加、审计 `manager.memory_claim_unbacked`（动作 id、回合 id）、顺序成员→计划→记忆、审计失败不挡消息；CEO 前缀命令「记住：…」在进入管家回合前处理，不经过该核对（未改动） |
| §2.6 不变量 1–6 | D 组用例逐条钉住 | 管家只能新增（D4）；CEO 的不被挤掉（B2）；来源分得清（B4 / E1 / 审计断言）；关闭即原样（C2，逐字断言）；CEO 可改可删（D2）；既有边界不变（B5 / D1 / D3） |

## 3. §3 用例逐条（新文件 `src/utility/__tests__/v1.5-manager-memory-write.test.ts`，23 条全部通过；界面用例 4+2 条）

| 用例 | 断言内容 | 结果 |
|---|---|---|
| A1 | 默认项目写入：`project_memory` +1 行、来源 `manager`、内容去首尾空白；记忆文件含该条（`## 管家记录` 节）；审计 `memory.create` 一条（actor `manager`、memoryId、contentHash、actionId）；无待办消息；回执 reason 与 `data` 逐字段等于 §2.2 表 | 实测通过 |
| A2 | 201 字：rejected、原因含「一条记忆最多 200 字」、无新行、无审计 | 实测通过 |
| A3 | 与已有条目（CEO 来源、管家来源各一次）逐字相同：无新行、applied 且 `written:false` 带 `duplicateOf`、无审计 | 实测通过 |
| A4 | 只差首尾空白视为相同：无新行、`written:false` | 实测通过 |
| B1 | 选取顺序：CEO/复盘在前、管家在后（组内从新到旧） | 实测通过 |
| B2 | CEO/复盘占满 30 条时管家记录一条不进（`inPrompt:false`） | 实测通过 |
| B3 | 没有管家记录时选取与渲染与改动前逐字相同（含「渲染里不出现管家字样」） | 实测通过 |
| B4 | 管家段标题与每行格式逐字等于 §2.3 原文；管家内容不进 CEO 段 | 实测通过 |
| B4b | 对话与制定计划两处共用同一渲染函数，同一输入同一输出 | 实测通过 |
| B5 | 管理上下文「已确认记忆」不含管家记录（含 CEO 对照）；规划学习链 `confirmedLessons` 为空；成员工作上下文 promptText 含 CEO 内容、不含管家内容 | 实测通过 |
| C1 | 无记录读 true；旧记录缺键读 true；损坏记录读 false | 实测通过 |
| C2 | 显式关闭：待办消息原文逐字 `Manager 建议写入项目记忆：…\n理由：…`、回执原文逐字「已登记记忆提案，等待 CEO 确认」、不写入、无审计 | 实测通过 |
| D1 | 管家来源带复盘关联被拒（`项目记忆只能关联同项目已确认的复盘`）、不写入 | 实测通过 |
| D2 | CEO 经既有 `updateProjectMemoryContent` / `deleteProjectMemory` 改删管家记录 | 实测通过 |
| D3 | CEO 200 字上限、复盘关联校验行为不变 | 实测通过 |
| D4 | `MANAGER_ACTION_KINDS` 中含 memory 的只有 `propose_memory`，无修改/删除记忆动作 | 实测通过 |
| F1 | 开关关闭 + 回复「已记住」：追加核对说明（逐字）、审计一条（actor `host`、`blocked`、metadata 含 actionIds 与 turnId） | 实测通过 |
| F2 | 写入被拒（超长）+ 回复「已记住」：追加 | 实测通过 |
| F3 | 写入成功 + 回复「已记住」：不追加、无审计、确实写入一行 | 实测通过 |
| F4 | 已有相同内容 + 回复「已记住」：不追加 | 实测通过 |
| F5 | 开关关闭、回复无记忆宣称：不追加、无审计 | 实测通过 |
| F6 | 成员、计划、记忆三类宣称同时命中：说明按成员、计划、记忆顺序追加 | 实测通过 |
| G1 | 管家提示词 `propose_memory` 行含「200 字」「以回执为准」（`buildManagerPrompt` 装配后的实际文本） | 实测通过 |
| E1（renderer） | `memoryEntrySourceLabel({ source: 'manager' })` = 「管家记录」，不含「复盘」；`memorySourceLabel('manager')` 同 | 实测通过（`bot-memory-helpers.test.ts`） |
| E2（renderer，4 条） | 新开关在 `AUTO_POLICY_KEYS`、旧快照缺键按 false 起草、testid/label/impact 渲染原文、切换后 patch 只含改动键、撤销授权把该键一并关掉 | 实测通过（`v1.5-manager-memory-write-manager-settings-ui.test.ts`） |

## 4. 既有用例与文档处置清单

既有用例（按任务书列出的波及面逐条）：

| 文件 | 处置 | 断言是否放宽 |
|---|---|---|
| `src/utility/__tests__/v1.5-manager-defaults.test.ts` `minimalPolicy()` 夹具 | 补 `autoWriteMemory: false`（形状随宿主读出形状变化：`minimalPermissionSettings()` 多了一个键） | 否，期望形状随宿主更新 |
| `src/renderer/src/lib/__tests__/manager-defaults-ui.test.ts` 两个快照夹具 | `defaultSnapshot` 补 `autoWriteMemory: true`、`explicitOffSnapshot` 补 `false` | 否 |
| `src/renderer/src/store/useManagerSettingsStore.test.ts` 「撤销自动管理权限」patch 期望 | 补 `autoWriteMemory: false` | 否 |
| `src/utility/__tests__/v1.5-task-control-policy-switch.test.ts` E2 损坏记录 `toEqual` | 期望对象补 `autoWriteMemory: false` | 否 |
| `src/utility/__tests__/bot-manager-executor.test.ts` 第 371 行用例 | 按规格 §5 改成开关关闭对照：`updateManagerSettings` 增加 `policy: { autoWriteMemory: false }`（Manager 关闭对照保留），原断言一条未动；默认写入由新文件 A1 覆盖 | 否 |
| `src/renderer/src/components/settings/v1.5-plan-auto-confirm-manager-settings-ui.test.ts`、`v1.5-task-control-manager-settings-ui.test.ts` | 未改：其夹具缺该键时草稿按最严格兜底 false，与存值相等，patch 精确比较不受影响（实测通过） | — |
| `bot-remember.test.ts`、`memory-approval.test.ts`、`contract-v12-v14.test.ts`（selectMemoryForPrompt 上限用例）等 | 保留未改，实测通过（B3 钉住「没有管家记录时逐字相同」；上限用例夹具全是 CEO 来源，分组选取不影响） | — |

文档（规格 §5，原句保留、紧跟一条注明，不改写不删除）：

- `docs/spec-项目Bot.md` §7.1 来源表与「Bot 自己不能写记忆」：紧跟注明（2026-12-25 用户决定放开；管家可以新增，来源标为管家记录并留痕；仍不能改写或删除已有条目）。
- `docs/spec-项目Bot.md` §10 权限边界表（「Bot 不能改自己的介绍和记忆」所在行）：表后紧跟注明（管家可新增记忆；仍不能改写或删除已有条目，也不能改自己的介绍）。
- `docs/spec-管家记忆与项目目录.md` §6.3 末段：紧跟注明；对照表「管家自己写记忆：不采用」行：紧跟注明。
- `docs/TK_MONEY_BUSINESS_MANAGER_AGENT_SPEC_V1.2.md:685`（管理动作真实执行器行，「propose_memory 只生成待 CEO 处理消息」）：紧跟注明。
- `docs/spec-管家动作化与Agent通道.md` §14「给管家写记忆的工具」条目：条目下紧跟注明。
- 每条注明均指向《TK_MONEY_V1.5_MANAGER_MEMORY_WRITE_SPEC_V0.1.md》为准。

## 5. 验证命令与结果（全部实测）

```
export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"
pnpm run typecheck   # 通过（node + web，两轮：初轮发现管理上下文摘要类型收窄问题并修复后复跑通过）
pnpm test v1.5-manager-memory-write bot-manager-executor bot-remember
# 4 个文件 40 条用例全部通过
pnpm test prompt-memory memory manager-settings manager-policy v1.5-manager-defaults
# 15 个文件 154 条用例全部通过
pnpm test src/renderer/src
# 76 个文件 670 条用例全部通过
pnpm run build       # 通过（renderer 2103 modules）
git diff --check     # 干净
```

补充 targeted 批次（防波及）：`bot-manager-runtime / v1.5-plan-auto-confirm / bot-conversation / quote-reply-manager-control` 83 条全部通过。

## 6. 全量回归（一次，工作树冻结后）

- 启动前核对：磁盘可用 4.1Gi（> 3Gi）、1 分钟负载 6.42（< 12）、`pgrep -f full-regression.sh` 无输出；运行过程中未改任何文件。
- 结果：**366 个测试文件通过、4 个跳过（共 370）；3422 条用例通过、8 条跳过（共 3430）；失败 0**；退出码 0。
- 跳过的 4 个文件均为真实机器验收用例（`real-d5e-runtime-acceptance`、`real-machine-adapter-probe`、`real-machine-dsh02-ade-mcp`、`real-manager-orchestrator-acceptance`），按既有约定在无真机环境时跳过，与本包改动无关。

## 7. 变异检查（M1–M8，脚本：备份 → 改 → 跑 → 从备份拷回 → 比对 md5）

未变异的树先确认全绿（即第 6 节全量）；每轮还原后逐文件比对 md5 等于 HEAD 版本，全部「RESTORE OK」；备份只在脚本最后退出时清理。变异前代码提交 `3264532` 已落库。

| 编号 | 变异 | 实测失败用例 | 结论 |
|---|---|---|---|
| M1 | 开关开启仍走待办分支（条件恒真） | A1（另连带 A2–A4、F3、F4：写入路径整体关闭，均为同一被测行为） | 符合预期（A1 应失败） |
| M2 | 管家来源不强制 200 字 | A2（另连带 F2：同一被拒路径） | 符合预期 |
| M3 | 去掉重复内容判断 | A3、A4（另连带 F4：同一支撑路径） | 符合预期 |
| M4 | 选取顺序改回纯按时间 | B1、B2 | 符合预期（B4 渲染按来源分段，输出不受纯时间排序影响，未失败——渲染断言由 M5 覆盖） |
| M5 | 管家记录混进 CEO 段 | B4 | 符合预期 |
| M6 | 面板把管家记录显示成复盘类文案 | E1 | 符合预期 |
| M7 | 去掉记忆宣称核对 | F1、F2（另连带 F6：同一核对路径） | 符合预期 |
| M8 | 开关默认值改假 | A1、C1（另连带 A2–A4、F3、F4：默认项目退回待办路径） | 符合预期 |

## 8. 未验证范围与解读待确认

未验证范围（实测无法覆盖，只读代码 / 推断）：

- 真实模型行为：管家会不会乱写、写的时机与措辞是否合适，只能真机看（规格 §6.4 的真机验收四条未执行，截图与记录按规格放 `artifacts/`，不入库）。
- Electron 真机界面：设置页开关与记忆面板的实际点击交互未手工验证，界面结论来自 SSR 渲染与纯函数断言。
- 「记住：」前缀命令路径与管家写记忆路径的并存表现未在真机联调。

解读与待确认：

1. **超长回执的实现路径**：200 字校验复用 `createProjectMemory` 抛错（与 CEO 写入同一条文案），回执经执行器外层 catch 变为 `rejected`，reason 为「动作执行失败：记忆内容过长，一条记忆最多 200 字」——含规格要求的「一条记忆最多 200 字」，但带固定前缀；未单独构造无前缀的原因文本。如需逐字原文回执，需要把校验提到分支内。
2. **MEMORY.md 增加了条件一节**：规格 §2.2 只要求「记忆文件重新导出」，§2.6 不变量 3 的「来源分得清」只列了提示词、面板、审计。管家条目若不加节会落在「## 复盘经验」下（既有分组按 `source !== 'ceo'`），对 CEO 是误导性标注，因此加了仅在有管家记录时输出的 `## 管家记录` 节；没有管家记录的项目导出逐字节不变（`memory-file.test.ts` 既有格式用例未动、通过）。如认为超出规格范围，可回退该节而不影响其余交付。
3. **记忆宣称的支撑口径**：`memory_write` 回执 `written:true` 与 `written:false`（已有相同内容）都算支撑（按任务书原文）；开关关闭时的 applied 回执不带 `data`，不算支撑；被拒（超长）回执非 applied，不算支撑。
4. **开关关闭时提示词不裁剪**：`propose_memory` 的 payload 提示词是静态文本（与 `autoConfirmPlan` 的提示词同一先例），关闭开关后管家仍会看到「直接写入」的说法，但回执会如实告诉它只登记了待办；宣称核对兜住「已记住」。
5. **D3 的既有规则**以既有用例保留为主（`memory-approval` / `contract-v12-v14` / `retro-memory-file` 等全量通过），新文件里只加了三条直接断言作快速对照。
6. **未加每日条数上限、管家记录不进成员上下文**：与规格 §6.2 / §6.3 一致，未做扩展。

## 9. 集成方复核（在 `c53039b` 上）

| 项 | 怎么做的 | 结果 |
|---|---|---|
| 提交面 | 读 `d7c8a36..3264532` 的源码改动（写入分支、选取与渲染分段、导出文件、宣称核对、开关各落点、四份旧规格的注明）；对新增行扫描本机路径与真实项目 id | 与规格 §2 一致：开关关闭的待办消息与回执与改动前逐字一致；去重先于写入；审计写在分支里；记忆文件在事务提交之后导出、失败不挡保存；三类宣称核对的顺序是成员、计划、记忆。四份被推翻的旧规格只有新增的注明行，原句一行未动。扫描无命中 |
| 既有用例处置 | 读处置清单 | `bot-manager-executor.test.ts` 那条改成开关关闭的对照，断言未动；其余是夹具随宿主读出形状补新键 |
| 定向自跑 | `pnpm test v1.5-manager-memory-write bot-manager-executor bot-remember prompt-memory memory manager-settings manager-policy v1.5-manager-defaults v1.5-task-control v1.5-plan-auto-confirm v1.5-cost-default v1.5-team-lifecycle bot-memory-helpers manager-defaults-ui useManagerSettingsStore bot-conversation quote-reply-manager-control` | 32 个文件、331 条全部通过（实测） |
| 第 2 条解读（导出文件加「管家记录」一节） | 找钉住「没有管家记录时导出逐字节不变」的用例，并做变异确认 | 钉子已存在：`memory-file.test.ts` 的格式用例拿只有 CEO 与复盘的记忆逐字节比对。把「有管家记录才输出那一节」改成无条件输出后，这条用例失败（见下表）。不需要补用例 |
| 变异抽查 | 四处，脚本先核对目标文件与 HEAD 一致，改后跑用例，`finally` 里从备份拷回并再次比对 HEAD | 见下表，四处都被对应用例抓到，跑完工作树干净（实测） |
| 全量回归 | 没有重跑 | §6 那次在冻结的 `3264532` 上、0 失败；之后只有证据文档的提交 |

| 变异 | 抓到它的用例 |
|---|---|
| 选取顺序改回纯按时间（管家记录可以挤掉 CEO 的） | B1、B2 |
| 管家来源不强制 200 字上限 | A2、F2 |
| 去掉记忆宣称核对 | F1、F2、F6 |
| 没有管家记录也输出「管家记录」一节 | `memory-file.test.ts` 的格式用例 |

没有产生修正提交。
