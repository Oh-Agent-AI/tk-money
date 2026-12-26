# 管家团队名册 证据（V1.5）

规格：`docs/TK_MONEY_V1.5_MANAGER_TEAM_ROSTER_SPEC_V0.1.md`。本文只记实际做过与实际测得的；「读代码得出」「推断」单独标注。

## 基线与提交

- 开发基线：`38fea34`（= `dev b113a98` + 本包规格提交），分支 `feat/v1.5-manager-team-roster`，未合并、未 push。
- 代码与用例提交：`da8da44`（feat(v1.5): add the manager team roster layer and the get_team read tool），8 个文件，+828/−17。
- 证据文档提交：见分支最新一笔（本文自身）。
- `SCHEMA_VERSION` 保持 59，无新增迁移（schema.ts 未改动，D2 用例断言）。

## 改动文件

| 文件 | 改动 |
|---|---|
| `src/utility/bot/management-context.ts` | 团队层类型与装配（`ManagementMemberSummary` / `ManagementTeamLayer` / `buildManagementTeamRoster`）、`MANAGEMENT_CONTEXT_LIMITS.members: 50` 与 `memberLimit` 选项、任务摘要加 `assigneeName`、渲染【团队】段与任务行执行人名字 |
| `src/utility/bot/management-tools.ts` | `get_team` 工具（zod strict schema、两支路径、`MANAGEMENT_MEMBER_NOT_FOUND` 错误码）、登记进 `MANAGEMENT_TOOL_IDS` / `MANAGEMENT_TOOLS` / `MANAGEMENT_TOOL_MAP`；`get_project_state` 描述里补「团队」 |
| `src/shared/manager-contracts.ts` | `MANAGER_READ_TOOL_IDS` 追加 `get_team` |
| `src/utility/bot/manager-runtime.ts` | 三处登记：回合输出 JSON Schema 的 `tool` 枚举、`OUTPUT_CONTRACT` 的「tool 只能是 …」、`READ_TOOL_GUIDE` 新增 `get_team` 入参指引 |
| `src/utility/bot/manager-read-tools.ts` | 未改动（按 `MANAGER_READ_TOOL_IDS` 自动生效，C6 用例核对放行） |
| `src/utility/__tests__/v1.5-manager-team-roster.test.ts` | 新用例文件（24 个用例） |
| `src/utility/__tests__/bot-management-context.test.ts` | 标题清单补【团队】（既有八项不动） |
| `src/utility/__tests__/v1.5-work-brief-read.test.ts` | B4 的执行人断言随任务行形状更新（逐条见下） |
| `src/utility/__tests__/bot-manager-read-tools.test.ts` | 标题「五个只读工具」→「六个只读工具」 |

`src/utility/bot/manager-read-tools.ts`、`src/utility/db/schema.ts`、MCP 工具名单（`ADE_MCP_TOOL_DEFINITIONS` / `ADE_BOT_TOOL_NAMES` / Workflow 工具名）均未改动——D1 用例断言这三份名单不含 `get_team`（实测：用例通过）。

## 规格 §2 落点

- **§2.1 团队层**：`buildManagementTeamRoster(store, projectId, limit)`（management-context.ts）是团队层与 `get_team` 共用的唯一装配路径。名册来自 `listTeamMemberDirectory` + `listTeamMembers`（取 kind），去掉 `kind='manager'`；负责人（user）排最前，其余按 `displayName`（同名字典序按 memberId 稳定排序）。在办任务数 = 项目内 `assigneeMemberId` 等于该成员且状态属 `MANAGEMENT_MEMBER_OPEN_TASK_STATUSES`（todo/running/needs_you/review）的任务数；回合数 = `listOpenMemberWorkTurnsForMember` 条数；最近简报 = 复用同文件 `latestBriefSummaries`（同一取行口径），取该成员在办任务里 map 的第一个值（即全局最新一条）。上限默认 50，`BuildManagementContextOptions.memberLimit` 可覆盖，超限走既有 `buildIndex`（标 truncated、写「更早的没有带」）。装配位置在资源层之后，`ManagementContext.team` 排在 resource 与 finance 之间。
- **§2.2 渲染**：【团队】在【资源】之后、【财务】之前；成员行格式 `- {displayName}（id=…，#shortId，agent|负责人，角色 …，状态 …，引擎 …，在办任务 N，进行中回合 N，最近简报 结果|无）：{responsibility}`，角色/职责/引擎为空时那一项不写（空串在摘要层归一为 null），职责为空时连冒号一起省略，没有成员时只有 `- （暂无）`。任务行执行人写 `执行人 {displayName}（{memberId}）`，按 `assigneeMemberId` 在名册里找不到时退回只写 id。八个既有标题与顺序不变。
- **§2.3 get_team**：入参 `{ memberId?: string }`（strict）。省略 `memberId` 返回 `{ members, total, truncated, truncationNote }`，与团队层同一装配路径、同一默认上限；带 `memberId` 返回 `{ member, openTasks, total, truncated, truncationNote }`，`openTasks` 最多 20 条、按 `managerTaskStateVersion` 从新到旧（同版本按 updatedAt 从新到旧、再按任务 id 稳定排序）；单成员查找在未截断的全量名册（`roster.all`）里做，不会被上限挡住真实成员。成员不存在、属于别的项目、或为管家那一行 → `MANAGEMENT_MEMBER_NOT_FOUND`，文案「成员不存在或不属于当前项目」。登记四处：`MANAGER_READ_TOOL_IDS`、management-tools 注册表、manager-runtime 三处清单；`manager-read-tools` 按 `MANAGER_READ_TOOL_IDS` 自动放行（C6 实测 ok）。工具说明与 READ_TOOL_GUIDE 均写明「派工、改派、暂停或继续成员的工作之前先看团队，用这里的成员 id；不要凭印象写成员 id」。不进每回合预取（C7：toolReceipts 仍为三个）。
- **§2.4 不变量**：只读（C5 实测，见「解读与待确认」第 1 条）；事实不加工（计数与简报全部来自既有函数）；既有段落不变（B4）；指纹不变（D1，读代码得出指纹只吃三份 MCP/信封名单，实测名单不含新工具）；不升 schema（D2 实测 59）。

## §3 用例（新文件 `src/utility/__tests__/v1.5-manager-team-roster.test.ts`，24 个，实测全绿）

- **A 团队层**：A1 三行且字段与库里一致、负责人最前其余按显示名；A2 管家行不在名册；A3 四个在办状态各算一个、终态与别人归属不算；A4 queued/running 各算一个、succeeded 不算；A5 两任务各有简报取较新、无简报为 null；A6 `memberLimit: 2` 造三成员 → truncated + 「更早的没有带」+ total 3；A7 只有负责人一行；A8 停用成员照常列出（inactive、在办任务与回合按种子实际数 1/1）。
- **B 渲染**：B1 三个成员各一行，行内有显示名、成员 id、引擎、在办任务数；B2 任务行 `执行人 显示名（成员 id）`、名册里找不到执行人时退回只写 id；B3 空名册只出 `- （暂无）`、字段为空的那一项不出现（用合成的最小成员对象直接断言整行逐字）；B4 九个标题（八个既有 + 【团队】）都存在且相对顺序不变；B5 team 层类型上必需（`@ts-expect-error` 钉住）且渲染对缺层旧形状不抛错、不出【团队】段。
- **C get_team**：C1 省略参数与团队层逐项相同；C1b 超过默认上限 50 时同样截断（52 个名册条目 → items 50、total 52、truncated）；C2 单成员返回在办任务清单、21 个在办任务只带 20 条、按状态版本从新到旧、计数不截断；C3 不存在 / 跨项目 / 管家行三路都 `MANAGEMENT_MEMBER_NOT_FOUND` 且失败回执不带数据；C4 strict 多传键被拒；C5 预热后调用前后库逐字节不变（快照含 team_members、四张成员表、member_work_turns、tasks、audit_logs、app_settings）；C6 对 `MANAGER_READ_TOOL_IDS` 每项断言注册表 risk=read、提示词、JSON Schema 枚举、输出约定、READ_TOOL_GUIDE 五处同源，且宿主只读通道放行 `get_team`；C7 预取仍三个；C8 指引钉「成员 id」关键词。
- **D 不变量**：D1 三份指纹输入名单不含 `get_team`（实测）；D2 `SCHEMA_VERSION === 59`（实测）；**D3 由下述验证命令覆盖**（既有管理上下文、管理工具、只读通道、结构化输出等用例全绿），不单设用例。

## 改了的既有用例（逐条）

1. `bot-management-context.test.ts`（第一个用例内的标题循环）：标题数组从八项补为九项（插入【团队】，位置在【资源】与【财务】之间）；既有八项与其顺序未动。该文件其余断言未动。
2. `v1.5-work-brief-read.test.ts` B4：`expect(briefedLine).toContain(\`执行人 ${fx.memberId}\`)` → `expect(briefedLine).toContain(\`执行人 简报成员（${fx.memberId}）\`)`。同一用例里「没有简报、没有执行人的任务行与改动前逐字一致」的逐字相等断言**未动且仍通过**（实测：该文件 33 个用例全绿）；「没有执行人」的行确实逐字不变（渲染只多执行人名字这一项，规格 §5 的口径）。
3. `bot-manager-read-tools.test.ts`：标题「五个只读工具都走既有工具注册表并返回结构化结果」→「六个只读工具…」（`MANAGER_READ_TOOL_IDS` 现为六项）；用例体未动。
4. 未改动、核对过的：`v1.5-work-brief.test.ts` F4（id 带 brief 的工具仍只有 `get_task_briefs`，`get_team` 不含该词，无需动）；`structured-repair.test.ts`（JSON Schema 与 zod 两边都从 `MANAGER_READ_TOOL_IDS` 派生，自动同源）；`bot-management-tools.test.ts`（规格 §5 所述「按 toolId 逐个喂空入参的穷举」在当前文件里不存在——文件里是一份固定的非法入参清单，不含穷举循环；以实际代码为准，无需处置）。

## 验证命令与结果（全部实测）

```
pnpm run typecheck                                   # 通过（node + web 两份 tsconfig）
pnpm test v1.5-manager-team-roster                   # 1 个文件 24 个用例全绿
pnpm test bot-management-context v1.5-work-brief-read v1.5-work-brief
                                                     # 3 个文件 65 个用例全绿
pnpm test bot-management-tools bot-manager-read-tools structured-repair bot-manager-runtime bot-management-turn
                                                     # 5 个文件 59 个用例全绿
pnpm test v15-05d-plan-entry-points v16-manager-member-loop
                                                     # 2 个文件 33 个用例全绿
pnpm run build                                       # 通过（2105 个模块，renderer 产物正常生成）
git diff --check                                     # 干净
```

未跑全量（规格 §4：全量由集成方统一补跑）。机器上有其他 worktree 并行作业，以上均为定向运行。

## 变异表 M1–M10（提交 `da8da44` 之后执行；每次「备份 → 改 → 跑 `pnpm test v1.5-manager-team-roster` → 从备份拷回 → 比对 md5」，脚本开跑前核对目标文件 md5 等于 HEAD，备份只在脚本退出时清理；终检四个目标文件均与 HEAD 逐字节一致）

| 编号 | 变异 | 抓到它的用例（实测失败） |
|---|---|---|
| M1 | 名册不去掉管家那一行 | A2、C3（另 A1/A6/A7/C1b 连带失败） |
| M2 | 在办任务数把 done 也算进去 | A3 |
| M3 | 回合数不算 queued | A4（A8 连带） |
| M4 | 最近简报取较旧的那条（ORDER BY DESC→ASC） | A5 |
| M5 | 超限不标 truncated（buildIndex 置 false） | A6（C1b 连带） |
| M6 | 任务行仍只写 id | B2 |
| M7a | 漏登记回合输出 JSON Schema 的 tool 枚举 | C6 |
| M7b | 漏登记 OUTPUT_CONTRACT「tool 只能是 …」 | C6 |
| M7c | 漏登记 READ_TOOL_GUIDE | C6（C8 连带） |
| M8 | get_team 对不属于本项目的成员照常返回（查不到时回退首行） | C3 |
| M9 | 渲染里去掉【团队】段 | B1（B3/B4/B5 连带） |
| M10 | 上限对 get_team 不生效（limit 传 MAX_SAFE_INTEGER） | C1b |

M7 按规格要求三处各试一次（JSON Schema 枚举、输出约定句、READ_TOOL_GUIDE），均被 C6 抓到。

## 未验证范围

- 真实模型拿到名册后会不会真的用它派工、不再凭印象写成员 id（规格 §6.5）：只能真机验证。
- 真机验收三项（规格 §6.6：让管家「看看团队里都有谁」、只说名字的改派回执 applied、事件回合里任务行看得出执行人名字）：本环境未打包真机，未验证。
- 渲染文本只多一个【团队】段对真实推理质量的影响：未验证。

## 解读与待确认

1. **「只读」的口径**（复核后已改，见文末「复核记录」）：工人交付的版本里名册取自 `listTeamMemberDirectory` / `listTeamMembers`，这两个函数内部会 `ensureDefaultTeam`（开写事务、缺行时补建默认两行），所以当时的 C5 是「先预热、再对账」。复核把它换成了不带补建的只读路径，并新增 C5b。项目状态的**首次装配**仍会写一次——写的是管家的成员画像（业务层 `getManagerAuthorityBotProfile` 的既有行为，A2 之前就在），不在本包范围。
2. **B5 改成了「类型上必须有」**（规格允许的备选口径）：`ManagementContext.team` 是必需属性，测试里用 `@ts-expect-error` 钉住「缺层对象过不了类型检查」；同时渲染端留了运行时兜底（`if (ctx.team)`），缺层旧形状不抛错也不出【团队】段——两条都实测。
3. **M10 的种子口径**：`get_team` 的入参只有 `memberId`（strict，规格 §2.3），没有把 `memberLimit` 传进工具的通道，「memberLimit 为 2 的种子」无法让工具感知到 2。改为让上限在 get_team 路径上真实生效：C1b 铺 52 个名册条目（51 个执行成员 + 自动负责人行），超过默认上限 50，断言截断到 50、total 52、truncated——M10 变异（上限传 MAX_SAFE_INTEGER）被它抓到。意图（上限对 get_team 生效）不变，手段与规格表格的字面描述不同。
4. **get_team 的上限取值**：工具内部用 `MANAGEMENT_CONTEXT_LIMITS.members`（50），与团队层默认一致；`get_project_state` 的 zod options 未加 `memberLimit`（规格未要求，按最小工具面处理）。若集成方希望预取/工具也能自定义成员上限，需要另开小包。
5. **排序细则**：规格只说「user 最前，其余按 displayName」；同名成员按 memberId 稳定排序（实现补充，避免同名时顺序漂移）。
6. **最近简报的「最新」口径**：沿用 `latestBriefSummaries` 的取行口径（finished_at / created_at / id 从新到旧），成员的最近简报取其在办任务里全局最新的一条；简报行 finished_at 相同时由该函数的既有 tie-break 决定，不另立口径。
7. **空字段归一**：`TeamMemberSummary` 的 role/responsibility/runtimeId 是非空字符串，摘要层把空串归一为 null（渲染「为空的字段不写那一项」）；成员行里「状态」「在办任务」「进行中回合」「最近简报」四项恒在。
8. **任务行执行人名字的来源**：`assigneeName` 来自装配时的名册映射（`assigneeMemberId` → displayName）；找不到（成员被删、跨项目 id）时任务行退回只写 id——与改动前逐字一致（既有用例实测）。
9. **渲染里【团队】段没有条数头行**：规格 §2.2 的模板只有标题与成员行（B3「只有一行 - （暂无）」也印证），未仿照其他层加「共 N 个」头行；截断时经既有 `pushTruncation` 输出【已截断】行。

## 复核记录（集成方，2026-12-26）

对 `da8da44` + `1c08525` 复核后追加一笔修正。以下是复核方实际运行与实际测得的。

**复核项与结果**

- 在交付的头上重跑：`pnpm run typecheck` 通过；11 个定向文件 181 个用例全绿（与工人所报一致）。
- 三处既有用例的改动逐条看过：标题清单补【团队】、「五个」改「六个」、B4 的执行人断言——都是形状随宿主读出形状变化，没有放宽（B4 仍断言成员 id，且比原来多断言了显示名）。
- 独立重跑两个工人报的变异：M1（名册不排除管家那一行）7 个用例失败，含 C3；M6（任务行只写 id）B2 失败。两次都从备份拷回并比对 md5。
- 交付的改动里没有本机绝对路径、真实项目 / 成员 id。

**发现并修掉的一处**

- 规格 §2.4 的不变量写的是「团队层与工具都不写库」，交付版本里名册取自 `listTeamMembers` / `listTeamMemberDirectory`，两者都会调 `ensureDefaultTeam`——每次调用开一个写事务，缺默认团队行时插入两行。`get_project_state` 是每回合预取的只读工具（`risk: 'read'`），它的调用图里不该有补建。
- 改法：`team-collaboration.ts` 新增 `listTeamMembersReadOnly`，`team-member-lifecycle.ts` 新增 `listTeamMemberDirectoryReadOnly`（摘要的取法与原目录相同），`buildManagementTeamRoster` 改用这两个。
- 用例：新增 C5b——只拿掉负责人那一行（管家那一行留给业务层），团队层与 `get_team` 都不会把它建出来，调用前后库逐字节不变。C5 去掉了对名册的预热依赖，只保留业务层画像的那一次预热，注释写明原因。文件头与 B3 的注释同步改准。
- 变异：把两个只读函数改回委托给带补建的版本 → 只有 C5b 失败（实测）。还原后 md5 一致。
- 修正后的验证：`pnpm run typecheck` 通过；同一组 11 个文件 182 个用例全绿（多出的 1 条是 C5b）。

**用探针查清、没有改的一处**

- 新建项目时 `createProject` 就自带默认团队两行，所以补建在正常库上是空操作。
- 项目状态的首次装配确实会写库：`team_member_lifecycle` 与 `team_member_profiles` 各多一行（管家的成员画像，`reason: "manager profile"`）。这是业务层 `getManagerAuthorityBotProfile` 的既有行为，与团队层无关，本包不动它；要让「只读工具」做到严格意义上的首次调用零写入，得单独处理这一处。
