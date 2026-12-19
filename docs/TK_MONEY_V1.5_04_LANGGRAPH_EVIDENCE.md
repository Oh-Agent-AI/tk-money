# V1.5-04 · LangGraph 独立验证 · 证据记录

分支 `feat/v1.5-04-langgraph`（基于 `feat/v1.5-03-workflow-kit-contract` 的提交 f596e86），未 push。
主依据：`docs/TK_MONEY_V1.5_WORKFLOW_KIT_SPEC_V0.1.md` §5、§6、§7；迭代包 04 文档仅在不冲突处沿用。
本记录只写实际运行过的命令与真实得到的结果。

## 1. 依赖与版本

| 项 | 值 | 来源 |
|---|---|---|
| Node | v24.22.3（`$HOME/tools/node-dist/node-v24.22.3-darwin-x64`） | 每条命令前 `export PATH=...` |
| pnpm | 10.34.10 | 同上 |
| @langchain/langgraph | 1.8.1（devDependencies，精确版本） | `pnpm add -D @langchain/langgraph` |
| @langchain/core | 1.5.6（devDependencies，精确版本；langgraph 1.8.1 的 peer 依赖要求） | `pnpm add -D @langchain/core` |
| 传递依赖 | @langchain/langgraph-checkpoint 1.2.3、@langchain/langgraph-sdk 1.18.3、@langchain/protocol 0.0.21 | pnpm-lock.yaml |
| 安装顺序 | `pnpm install --frozen-lockfile --offline` 成功（5.8s）；`pnpm add -D @langchain/langgraph` 因全局 `.npmrc` 指向的 `registry.npm.taobao.org` 证书过期而失败，改用环境变量 `npm_config_registry=https://registry.npmmirror.com` 重试成功，未改任何 `.npmrc` | 命令输出 |

## 2. 落点与文件

- `src/utility/workflow/`（新）：`canonical.ts`（稳定序列化与 sha256）、`compile.ts`（validateKit 前置的编译计划）、`confirmation.ts`（试算 + planHash + 确认快照）、`receipts.ts`（operationKey + 意图/回执 + 对账钩子）、`authority.ts`（授权清单与撤权）、`ade-execution-port.ts`（ADE 执行端口接口）、`graph.ts`（Kit → LangGraph StateGraph）、`run.ts`（运行协调器）。
- `src/shared/workflow/kit-contract.ts`（改）：agent 步骤新增可选 `runtime` / `skills` / `budget` / `timeoutMs` / `acceptance` 与诊断码 `RUNTIME_UNKNOWN`；全部可省略。
- `src/utility/__tests__/v15-04-*.test.ts`（新，7 个文件 35 个用例）与 `helpers/workflow-run-fixture.ts`（模拟 ADE 端口、授权、协调器装配）。
- 未触碰：`src/utility/executor/task-executor.ts`、`src/utility/bot/`、Project Loop、IPC、渲染层；无数据库迁移；检查点用内存 `MemorySaver`。

## 3. 实际运行的命令与结果

~~~sh
pnpm install --frozen-lockfile --offline                 # 成功
pnpm add -D @langchain/langgraph                          # 首次失败（taobao 证书过期），npm_config_registry 覆盖后成功
pnpm add -D @langchain/core                               # 成功
pnpm run typecheck                                        # 0 错误（node + web 两个工程）
pnpm vitest run src/utility/__tests__/v15-04-*.test.ts src/utility/__tests__/v15-03-*.test.ts
# Test Files 12 passed (12); Tests 86 passed (86)
# 其 中 v15-03 共 44 个用例全部保持通过；v15-04 共 42 个用例（首轮 35 个 + 复核修正时新增 7 个）
~~~

未跑全量 `pnpm test`（按任务书；本机全量约 15–20 分钟且有 13 个环境相关的既有失败文件）。

**复核修正（2026-12-19，验收时发现并补上，提交见分支历史）**。首轮交付对照 V0.1 原文有五处偏差，已修正，并各有一条对原实现会失败的测试：

1. 没有取消路径，§5「停止与对账」的第一句无法表达 → 新增 `cancelRun`。
2. agent 委派不走意图与回执，端口返回的执行引用被丢弃 → 委派与计量工具共用同一个「意图 → 调用 → 回执」包装，执行引用写进回执。
3. `runId` 用进程内自增序号，嵌进 operationKey 后重启即变，与「稳定 operationKey」相悖 → 改由（项目、Kit、请求、父运行）决定。
4. 审批去重键不含停靠点：同一候选先后经过两个 review 步骤时，第二个会被误判成重复，条目卡死 → 去重键含停靠点。
5. WK01 要求附三组输出摘要，原文只有描述 → 补实测摘要（见 §4 WK01）。

验证方式：把 `run.ts`、`graph.ts`、`confirmation.ts`、`receipts.ts` 临时换回首轮版本只跑新增的 7 个用例，**7 个全部失败**，同文件里原有的 5 个用例照常通过；换回修正版后 86 个全部通过。

**审核修正（2026-12-19，dev `00fb951` 的第三方审核发现，分支 `fix/v1.5-review-p0`）**。上面那轮复核我自己漏掉了两处输入边界，都在 `run.ts` 里，审核方做了故障注入并复现，我在原代码上按同样方式重跑确认属实：

1. **重复 itemId 让条目无声丢失（P0-02，违反 §5 第 4 步「缺项单列，禁止无声丢弃」）**。条目状态用 `Map` 按 itemId 登记，重复的标识互相覆盖：两本小说的清单里第二本沿用第一本的 itemId 时，启动成功、关联里只有 1 个条目，状态里却列出 2 个共用同一条线程、都报第一本完成，第二本整本丢失。→ 清单在试算（`planRun`）与启动（`startRun`）两个入口先过闸：空标识 `EmptyItemIdError`、重复标识 `DuplicateItemIdError`（列出重复的键与位置）；登记条目状态时核对登记数等于清单数；运行状态新增 `coverage`（声明数、登记数、各状态数量）。
2. **同一 requestId 换内容会拿回旧运行（P0-03）**。去重只认（项目、requestId），不比对请求内容：用第一本书启动后，拿同一个 requestId 提交第二本书，返回 `deduplicated` 和第一本书的运行，连 `planHash` 都不是这次确认的那一份。→ 启动时计算请求内容摘要（模板、输入清单、模型配置、预算、目标五段与 planHash 同源，另含父运行关联），与已登记运行的摘要不一致时抛 `RequestConflictError`（`REQUEST_CONFLICT`），一致才返回原运行。

~~~sh
pnpm vitest run src/utility/__tests__/v15-04-request-boundaries.test.ts
# 修正后：Test Files 1 passed; Tests 12 passed
# 把 run.ts、confirmation.ts 临时换回 dev 00fb951 的版本：Tests 10 failed | 2 passed
#   （通过的 2 条是既有正确行为的回归守卫：内容相同返回原运行、各项目的 requestId 空间互不相干）
pnpm vitest run src/utility/__tests__/v15-0[34]-*.test.ts
# Test Files 13 passed (13); Tests 98 passed (98)      ← 03 共 44 个、04 共 54 个（42 + 本次 12）
pnpm run typecheck                                       # 0 错误
pnpm test                                                # 全量，本机 PATH 带 ffmpeg / ffprobe
# 修正分支：            Tests 2 failed | 1830 passed | 3 skipped (1835)
# 同环境下干净的 dev 00fb951：Tests 2 failed | 1810 passed | 3 skipped (1815)
#   两轮失败的是同样两条既有用例（r4-aa08-executor-wiring:243、rel-05-native-resources:444）；多出的 20 条全部通过
~~~

写测试时改过一次断言方式：最初用 `toThrow(错误类)`，而原版代码里这个类还不存在，`toThrow(undefined)` 等于「抛任何错都算」，原版抛的 planHash 失配也让两条用例空过。改成严格的 `instanceof` 断言，并给重复清单造一份「逐段相符」的确认快照（planHash 核对本来能通过），这样被拒只能归因于清单校验。

**复审修正（第二轮，2026-12-19，dev `ae183d0` 的复审，分支 `fix/v1.5-review-followup`）**。上一轮我仍然漏了两处，复现后修正：

1. **对账等待期间被取消的运行仍会发起付费调用（WF-01，P0）**。`runMetered` 在对账钩子上等待，回来后不再查取消：合成步骤的意图落定后崩溃，重试时对账钩子在对账期间取消运行并答复「外部未执行」，结果计量合成又执行了一次；agent 委派同理被重新委派一次。事后条目显示 `cancelled`、未决调用为 0，从状态上看不出有过这次调用。→ 对账结论先落账，再查一次取消，然后才落意图并发起调用。对账结论落账是这次一并补上的：确认「已执行」时回执登记入账（原先只交给当前步骤，这笔调用会一直算未决并挡住派生修订）；确认「未执行」时记为 `not_executed`。实现与测试见 §4「停止与对账」。
2. **空清单可以启动（WF-05，P2）**。上一轮我注意到了，判断「零条目不会产生付费调用」就没有处理；但空启动会占掉 requestId，多半也是上游筛选出错。→ `EmptyRunItemsError`，试算与启动两个入口都拒绝（WK04）。

同批修的还有费用侧的 WF-06（已绑定真实凭证的预占在过期前也能释放）和人工对账入口的 IPC / 面板接线，记录在 `docs/TK_MONEY_ADE_HARNESS_V0.2_FIX_SPEC.md` 的状态转换里。

~~~sh
pnpm vitest run src/utility/__tests__/v15-0[34]-*.test.ts
# Test Files 13 passed (13); Tests 104 passed (104)     ← 04 共 60 个（54 + 本次 6）
# 把 run.ts、confirmation.ts、receipts.ts 临时换回 dev ae183d0 的版本：Tests 6 failed | 98 passed（失败的正是本次新增的 6 条）
pnpm run typecheck                                       # 0 错误
pnpm test                                                # 全量，本机 PATH 带 ffmpeg / ffprobe
# 本分支：        Tests 2 failed | 1849 passed | 3 skipped (1854)
# 基线 ae183d0：  Tests 2 failed | 1830 passed | 3 skipped (1835)
#   失败的是同样两条既有用例（r4-aa08-executor-wiring:243、rel-05-native-resources:444）；多出的 19 条全部通过
~~~

费用面板的改动没有做桌面点击验证：只做了静态渲染测试（`ProjectCostReservation.test.ts`，按预占状态与是否绑定凭证断言渲染出哪些动作）、纯函数测试和 RPC 测试。

**复审修正（第三轮，2026-12-19，`caffccb` 的复审，分支 `fix/v1.5-review-wf07-08`，基于合并后的 dev `f49441b`）**。复审确认前两轮的六个问题都已修复；另做了故障注入，发现两个在 `ae183d0` 上就存在的问题：

1. **对账期间撤销授权，仍然可以执行（WF-07，P1）**。`invokeTool` / `invokeAgent` 只在进入 `runMetered` 之前核对授权；对账钩子等待期间授权被撤销，回来后仍然落意图、发起调用。上一轮修取消时补的是「对账 `await` 之后重查取消」，同一个间隙上我漏了授权。→ 调用方把这一步的授权核对作为回调交给 `runMetered`，对账等待之后再核对一次，不新增权限管理器：确认「未执行」时，先落对账结论，再查取消、查授权，才落意图并发起调用；确认「已执行」时，回执先入账再核对授权（这一条是我的决定，理由见 §4）。实现与测试见 §4「对账等待期间的撤权」。
2. **人工释放后收到迟到的未知金额凭证，仍可重新预占（WF-08，P1）**。已释放的预占收到金额未知的迟到凭证时撤回释放、回到待对账；护栏对「已绑定凭证而未结算」的预占一律拒绝重新预占。记录在 `docs/TK_MONEY_ADE_HARNESS_V0.2_FIX_SPEC.md` 的状态转换里（`released → expired`），测试在 `fix-01-expired-reservation-reentry.test.ts`。不新增状态枚举，也不做数据迁移。

~~~sh
pnpm vitest run src/utility/__tests__/v15-0[34]-*.test.ts
# Test Files 13 passed (13); Tests 107 passed (107)     ← 04 共 63 个（60 + WF-07 的 4 条）
pnpm vitest run cost reservation guardrail
# Test Files 11 passed (11); Tests 72 passed (72)        ← 含 WF-08 的 2 条
pnpm run typecheck                                       # 0 错误
pnpm test                                                # 全量，本机 PATH 带 ffmpeg / ffprobe
# 本分支：        Tests 2 failed | 1855 passed | 3 skipped (1860)
# 基线 f49441b：  Tests 2 failed | 1849 passed | 3 skipped (1854)
#   失败的是同样两条既有用例（r4-aa08-executor-wiring:243、rel-05-native-resources:444）；多出的 6 条全部通过
~~~

变异检查 4 项，每一项都有对应用例失败：

| 去掉的行为 | 失败的用例 |
|---|---|
| `runMetered` 落意图之前不核对授权 | 撤权组的 3 条（执行器、能力、授权恢复后重试） |
| 对账确认「已执行」时不核对授权 | `对账确认外部已执行时授权已被撤销：回执照常入账，这一步不再继续` |
| 已释放的预占不因迟到的未知金额凭证撤回释放 | `人工确认未扣费并释放之后，供应商迟到的凭证金额未知：撤回释放、重新待对账，供应商不会被调第二次` |
| 护栏不拦「已绑定凭证而未结算」的预占 | `修复之前留下的「已释放却绑定了金额未知凭证」的旧记录：护栏同样拦住同一业务键的重新预占` |

## 4. 验收编号 → 实现与测试

### AT05 · 非法连接在编译阶段逐项定位，无副作用

实现：`compileKit` 先走共享层 `validateKit`（全部诊断一次返回、定位到 `steps.N.字段`），有诊断即整体拒收，不构建图、不调用任何执行器。测试（`v15-04-compile.test.ts`）：

- `依赖环被定位，编译拒绝，没有触发任何执行`（DEPENDENCY_CYCLE，registry.invocations=0、端口请求=0）
- `未知端口被定位；非法条件与类型错配被逐条报出`（UNKNOWN_PORT / UNSUPPORTED_CONDITION / SCHEMA_MISMATCH）
- `同一份定义里的多类语义问题一次性全部报出，不做部分编译`（三类语义诊断同批返回；注：结构性错误沿用 03 口径「只报结构问题」短路）
- `三组夹具的合法定义编译为计划；编译本身零副作用、可重复`（entry/terminal/metered/review/依赖序断言，两次编译结果一致）
- `结构错误的定义不会走到执行路径：重复步骤 ID 在编译前被拒收`
- `没有注册表时仍能校验结构与引用，计量标记按未登记处理`

### AT06 · planHash 绑定与已启动快照

实现：`planRun` 把模板、实际依赖、能力、模型配置、输入版本、预算、目标六段摘要绑定为 planHash；`startRun` 每次按当前状态重算并逐段比对（`PlanHashMismatchError` 携带失配段名）；启动时深拷贝快照（`frozenCopy`）。测试（`v15-04-confirmation.test.ts`）：

- `试算列出停靠点、计量操作与未知项，全程零副作用`
- `六段绑定任一变化都改变 planHash，可以定位到具体段`（含依赖版本变化：未登记版本先被 VERSION_UNKNOWN 拒绝，登记后依赖段摘要变化）
- `试算后改变模型配置，旧的 planHash 不能启动`（modelConfig / inputs 段失配分别验证）
- `已启动的运行使用启动时快照：之后改动输入与配置都不影响它，也不影响派生的修订`（启动后外部改输入对象 → 派生修订成功且 planHash 一致；同样改动走全新启动被拒）
- `启动请求按（项目、requestId）去重：重复请求返回同一运行，不启动第二份图`

### AT32 · 暂停、独立推进、顺序汇聚

实现：图线程按条目独立推进（threadId=`runId:itemId`）；登记后 `startRun` 立即返回运行关联，条目线程在后台推进；条目暂停（needs_review 或审批 interrupt）时不占宿主调度槽；汇聚按冻结清单顺序、缺项单列。测试（`v15-04-run.test.ts` AT32 组）：

- `A-s3 待审期间 B 全程可推进，调研任务在等待窗口内完成；恢复后两份各合成一次`——断言：调度事件顺序 `dispatch:video-task → registered → parked → dispatch:research-task → completed → resumed`；A 停靠时 9 镜质检结论已在条目输出、A-s3 hard_fail 列出全部三种硬错误且未放行；B-s2 首检可返工；等待窗口内调研任务完成且 compose 次数为 0；派生修订后各自停在审批；批准后 `composeCalls = { A: 1, B: 1 }`、成片顺序与冻结清单一致、`assertOutcome(redo=['A-s3'] / ['B-s2'])` 无问题、两组结论互不串片、status().items 保持冻结顺序。

### AT33 · 回执重放与恢复

实现：付费调用（描述符 `effect: 'metered'` 的工具步骤，以及全部 agent 委派）先落意图（`recordIntent`，幂等）再调用再写回执；图状态只保存 operationKey 引用；恢复路径：已有回执直接读取；只有意图 → 必须先对账（`Reconciler`），确认已执行则采纳回执、未执行才重发；未配置对账钩子时拒绝盲目重发（`OutcomeUnknownError`）。测试（`v15-04-receipts.test.ts`）：

- `重启后重试同一线程：已完成的调用直接读取回执，合成只发生一次`（回执后崩溃 → retryItem → composeCalls 仍为 1、receiptRefs 指向同一 operationKey、产物 sha256 = digestOf(回执输出)）
- `只有意图没有回执时先对账：外部未执行才重发，且只重发一次`
- `对账确认外部已执行：采纳当时的回执，不再重新调用`（composeCalls 终值为 0）
- `未配置对账钩子时保持未知：拒绝盲目重发，费用风险不被掩盖`
- `agent 委派同样是付费调用：回执后崩溃，重试不重复委派，执行引用留在回执里`——委派（要调用模型）和计量工具共用同一个包装；回执里保存端口的 `executionRef`；重试后停在审批，端口只收到过一次请求。
- `新的协调器实例用相同的（项目、请求）重新启动：运行标识不变，回执直接读取，不重复付费或委派`——协调器的内存状态全部丢失、只留宿主账本（回执存储）时，用同一个请求重新启动得到同一个 `runId`，新图线程里的委派与合成都从回执读取，端口请求与合成次数都不增加。

**停止与对账（§5 第三个边界，`v15-04-cancel.test.ts`）**。协调器层面的语义已落地并用模拟端口验证：

- `cancelRun`：停在审批的条目标记 `cancelled`、清掉待审；在途的条目在下一个步骤被 `RunCancelledError` 拒绝后停下；取消之后不再开始任何新的工具调用或 agent 委派。
- 在途调用照常写回执；只有意图没有回执的调用通过 `status().items[].unresolvedCalls` 对外可见，宿主据此保留费用风险占用。
- 取消后 `retryItem` 抛错、`submitDecision` 返回 `run_cancelled`，没有任何自动重派；需要继续由人派生新修订。
- 父运行（任何运行，不限于已取消的）有结果未明的调用时，`deriveRun` 抛 `UnresolvedCallsError`：不能用新修订绕过对账另起一笔。
- 回执引用随每次停靠暴露：等待审批、失败、取消的条目也能看到已付费调用的 operationKey（失败或取消时从检查点读出）。
- 授权清单按项目发放：别的项目的 `AuthorityGrant` 启动即被拒。

**对账等待期间的取消（复审修正，`v15-04-cancel.test.ts`「停止与对账 · 对账等待期间的取消」组）**。首轮的取消路径漏了一处：`runMetered` 在对账钩子上等待，回来后不再查取消，直接落新的意图并发起调用。对账期间被取消的运行仍会发起一次付费调用——计量合成执行一次，或 agent 被重新委派一次；事后条目显示 `cancelled`、未决调用为 0，从状态上看不出有过这次调用。现在的顺序是：对账结论先落账 → 再查一次取消 → 才落意图并发起调用（意图与调用之间没有等待，所以查过之后不存在再被取消的间隙；检查放在落意图之前，否则会留下一笔从未发出的「未决调用」）。

- 对账确认「已执行」：带回的回执登记入账（operationKey 必须与这笔调用一致，否则拒绝采纳），调用不再算结果未明。首轮这里只把回执交给当前步骤、没有入账，这笔调用会一直算未决并挡住派生修订，一并修正。
- 对账确认「未执行」：记为 `not_executed`，调用有了结论；运行未取消则照常重发（`recordIntent` 再次登记同一键时作废该结论），运行已取消则不重发，这笔调用也不再挡住之后由人派生的修订。
- `对账期间运行被取消：确认外部未执行也不重发，计量合成不再发生，这笔调用已了结`（合成次数为 0；`unresolvedCalls` 为空；账本状态 `not_executed`；取消后不能再重试；可以派生修订 2）
- `对账期间运行被取消：agent 委派同样不再发起，后续步骤也不开始`（端口请求 0、执行器调用数与崩溃前相同）
- `对账确认外部已执行时运行已被取消：采纳回执、不再调用，条目停在当前步骤`（合成次数 0；账本状态 `recorded`，输出是对账带回的回执）
- `对账带回的回执不是这笔调用：拒绝采纳，不把别的操作的结果安到这笔上`
- `对账结论落回账本：未执行记为 not_executed，重新登记意图后作废；已执行的回执入账`（`ReceiptStore` 单元行为）
- 取消前已经发出的调用照常写回执：见上面「取消时在途的委派照常写回执」那条既有用例，未改动。

**对账等待期间的撤权（第三轮复审修正 WF-07，`v15-04-cancel.test.ts`「停止与对账 · 对账等待期间的撤权」组）**。上一轮修取消时补的是「对账 `await` 之后重查取消」，同一个间隙上漏了授权：`invokeTool` / `invokeAgent` 只在进入 `runMetered` 之前核对授权清单，对账钩子等待期间授权被撤销，回来后仍然落意图、发起调用。现在调用方把「这一步的授权核对」作为一个回调交给 `runMetered`，对账等待之后、落意图之前再核对一次，用的是同一份 `AuthorityGrant`，没有新增任何权限管理器。

- 对账确认「未执行」：对账结论先落账 → 查取消 → 查授权 → 才落意图并发起调用。授权已被撤销则这一步以 `[AUTHORITY_REVOKED]` 失败，没有新的付费调用，账本状态 `not_executed`，不留一笔从未发出的「未决调用」。
- 对账确认「已执行」：回执先入账，再核对授权；授权已被撤销则这一步同样不往下走。先入账再拒绝——外部确实执行过，对账结论不因撤权丢失，这笔调用不会一直算结果未明；授权恢复后重试读到的是入账的回执。**这一条是我的决定，复审报告只要求在重新登记意图之前核对**：与「进入步骤时授权已被撤销则整步拒绝」保持同一条规则。
- `对账期间执行器的授权被撤销：确认外部未执行也不再调用，条目因撤权失败，这笔调用已了结`（合成次数 0；`unresolvedCalls` 为空；账本状态 `not_executed`）
- `对账期间能力的授权被撤销：agent 委派同样不再发起，后续步骤也不开始`（端口请求 0、执行器调用数与崩溃前相同）
- `对账确认外部已执行时授权已被撤销：回执照常入账，这一步不再继续`（合成次数 0；账本状态 `recorded`，输出是对账带回的回执）
- `授权恢复之后重试：不再重复对账，合成恰好发生一次，结果已明`（对账钩子只被调用 1 次；合成次数 `{ A: 1 }`）

### WK01 · 通用层不带领域判断

- 运行部分（`v15-04-run.test.ts` WK01 组）：三组夹具（调研/小说/视频）与一个内联新领域（`hello-pipeline`：新工具 `text.compose@1.0.0` + 新能力 `polish` + 新模板 + 测试数据）走同一个 `WorkflowRunCoordinator.startRun`；新领域运行全程未改通用层。
- 静态部分（`v15-04-compile.test.ts`）：`src/utility/workflow/` 全部源码不匹配 `/video\.|story\.|book\.|research\.|shot|小说|镜头|调研/`；Runtime 名单直接取自 `RUNTIME_PROVIDER_IDS`（去掉 `cli_` 前缀）加上 `minimax`，通用层源码里不得出现其中任何一个（增补要求：LangGraph 相关代码不出现具体 Runtime 名字；以后新增 Runtime 时检查自动跟上）。
- 附代码差异：新增领域用例只在测试文件内新增执行器描述、能力实现、模板对象与条目数据；`git diff` 中通用层无任何领域分支。
- **三组输出摘要（实测，2026-12-19）**。三组夹具各经 `startRun` 跑一遍，下表是真实的运行结果；输出以内容摘要的前 12 位表示，完整值是 `digestOf(输出)`：

| 夹具 | 运行标识 / planHash | 条目 | 状态 | 输出（sha256 前 12 位） | 缺口 | 回执步骤 | 产物 |
|---|---|---|---|---|---|---|---|
| 市场调研 `market-research` | `p-demo:market-research:269f266715b4cf68` / `84aa53eaefdf` | batch-1 | completed | review `ecc9ce4741a4` | — | extract、review | review:research.review.v1 |
| 互动小说 `fiction-preview` | `p-demo:fiction-preview:70e2cd9e8ff9f61a` / `0da2ab2c8a75` | book-alpha | needs_review | report `a6edcdce9e2e` | 必需输出「preview」缺失；步骤「pack」被跳过 | adapt | — |
| 同上 | | book-beta | completed | preview `1d355d3d7469`、report `66c00ae00b88` | — | adapt | preview:story.package.v1、report:story.report.v1 |
| 电商视频 `ecommerce-video` | `p-demo:ecommerce-video:aca3ce080fe2516e` / `da85df78bcf0` | A | completed | video `42dfb0c58751`、verdicts `d62b2c70febf` | — | generate、compose | video:video.render.v1、verdicts:video.qc.v1 |
| 同上 | | B | completed | video `00e54ca56284`、verdicts `4c74bea6fa7b` | — | generate、compose | video:video.render.v1、verdicts:video.qc.v1 |

调用证据：调研夹具工具调用 0 次、委派 2 次（extract 1、review 1），结论「复购率=pending_verification、新增来源=verified」；小说夹具工具调用 5 次、委派 2 次（adapt 2），book-alpha 的第一条问题是 `STORY_DEAD_END`（`book-alpha:ch2` 的分支 `b3` 指向不存在的场景），book-beta 的回放路径止于 `book-beta:end-good`；视频夹具工具调用 6 次、委派 2 次（generate 2），两款商品各停在审批、批准后各合成一次（`composeCalls = { A: 1, B: 1 }`），A 的成片顺序是 A-s1…A-s10。三个运行的 `unresolvedCalls` 都是 0。

### WK02 · 撤权

实现：`AuthorityGrant`（项目 × 执行器精确版本 × 能力清单，`revokeExecutor` / `revokeCapability`）；工具调用与 agent 委派前运行时核验，拒绝时不提供任何替代路径。测试（`v15-04-authority.test.ts`）：

- `撤销质检工具的授权后视频条目被阻断；小说与调研条目在同一项目里照常完成`——先试算确认再撤权（快照不延长有效期）；条目失败且错误含 `AUTHORITY_REVOKED` / `shot.qc@1.0.0` / 「不会自动改用其他版本」；未批准的 `shot.qc@0.9.0` 作为诱饵登记、从未被调用；上游生成委派照常发生、下游合成未执行；同项目的小说条目与调研条目完成。
- `撤掉 agent 能力的授权时，委派请求同样被运行时核验拒绝`

### WK03 · 审批绑定

实现：审批停靠点以（候选摘要、修订号、停靠点）绑定；`submitDecision` 先查幂等集（同一候选在同一停靠点的同一动作只推进一次），再核对候选摘要（旧候选拒绝 `stale_candidate`）；图节点恢复后就绪再核一次。测试（`v15-04-approval.test.ts`）：

- `返工后提交旧候选的审批被拒绝；同一新候选重复确认只推进一次`——修订 1 待审（旧候选摘要 D1）→ 修复后派生修订 2（停靠点摘要 D2 ≠ D1）→ 用 D1 提交被拒、运行仍停在同一点 → 用 D2 提交被接受、合成一次 → 再次提交 D2 返回 `duplicate`、drives 不再增加、compose 仍为 1 → 修订 1 快照未被覆盖。
- `同一候选先后经过两个审批停靠点：第二个停靠点的决定不算重复，同一停靠点重复提交才是重复`——去重键含停靠点：同一份候选（摘要相同）先后停在 first-review 与 second-review，两次批准都被接受并各自推进；两个停靠点都过完再提交才返回 `duplicate`。

### WK04 · 条目标识与批次覆盖（审核补充）

实现：`confirmation.ts` 的 `assertValidItems` 在试算与启动两个入口拒绝空标识与重复标识（比较标识时去掉首尾空白）；`run.ts` 登记条目状态时核对登记数等于清单数；`RunStatus.coverage` 报告声明数、登记数与各状态数量。测试（`v15-04-request-boundaries.test.ts` WK04 组）：

- `试算入口：重复 itemId 抛出 DuplicateItemIdError，并列出重复的键与位置`（`duplicates = [{ itemId: 'book-alpha', indexes: [0, 1] }]`，零委派）
- `启动入口：重复 itemId 被拒绝，不登记运行，不发出任何委派`（确认快照与重复清单逐段相符，仍然被拒；换合法清单后两本各自完成、线程不同）
- `清单校验先于去重：已存在的 requestId 下提交重复清单，按无效清单拒绝而不是返回原运行`
- `空 itemId（空串、纯空白、非字符串）在试算与启动两个入口都被拒绝`
- `两份条目只有首尾空白不同也算同一个键：试算与启动都拒绝`
- `空清单在试算与启动两个入口都被拒绝：不占 requestId，不登记运行`（复审修正：`EmptyRunItemsError`；不是数组同样拒绝；同一个 requestId 带上真实清单可以正常启动）
- `运行状态报告批次覆盖：冻结清单的每个条目都有归属，各状态数量之和等于清单数量`（小说一本待处理、一本完成 → `needs_review: 1, completed: 1`；视频运行取消后两个条目都计为 `cancelled`）

### WK05 · requestId 绑定请求内容（审核补充）

实现：`confirmation.ts` 的 `runRequestDigest` 取模板、输入清单、模型配置、预算、目标五段（与 planHash 同源）加父运行关联；`startRun` 在去重命中时比对已登记运行的内容摘要，不一致抛 `RequestConflictError`（`code = 'REQUEST_CONFLICT'`，带运行标识与两份摘要），一致才返回原运行。测试（同文件 WK05 组）：

- `内容相同的重复请求返回原运行（对象可以不同），不启动第二份图`
- `同一 requestId 换一份条目清单：报 REQUEST_CONFLICT，原运行不受影响`（原条目没被换掉、没有多发出委派；原内容再来一次仍然幂等）
- `条目顺序、模型配置、预算、目标任一不同都算不同的请求`
- `换一份 Kit 复用同一 requestId 也是冲突`
- `父运行关联不同也是不同的请求：用父运行自己的 requestId 派生修订被拒绝`（换新 requestId 派生修订照常可以）
- `别的项目各有各的 requestId 空间`

## 5. Agent 委派（增补要求）

**端口**：`src/utility/workflow/ade-execution-port.ts` 定义唯一出口 `AdeExecutionPort.executeAgent(request)`。请求字段：projectId、taskId、workflowRunId、itemId、nodeId、goal、requires、runtime、skills、acceptance、inputs（端口解析后的值）、outputs（SchemaRef 声明）、budget、timeoutMs、revision；返回 executionRef（执行引用）、output、artifacts。字段与 `shared/execution-contract.ts` 的 TaskExecution 对应：skills ↔ skillIds、budget ↔ 费用上限（正数）、acceptance ↔ acceptanceCriteria、runtime ↔ runtimeId / preferred+fallback。运行层 `run.ts:invokeAgent` 组装请求并先核验能力授权；测试经 `helpers/workflow-run-fixture.ts` 的模拟端口委派 03 夹具的模拟 Agent，端口记录全部请求并可注入故障。

**三种选择方式在模拟端口里的表现**：

1. 指定单个 Runtime（字符串）：原样透传（`v15-04-run.test.ts` 新领域用例断言 `request.runtime === runtimeA`）。
2. 省略 runtime、只写 requires：请求不带 runtime，由宿主按能力自动选择（调研夹具运行断言 `runtime === undefined` 且 `requires === ['evidence_citation']`）。
3. `{ preferred, fallback }`：原样透传（断言 `request.runtime` deep-equal `{ preferred: [runtimeA], fallback: [runtimeB] }`）。

**委派的回执与引用**：agent 委派是付费调用，经与计量工具相同的包装——operationKey 由项目、`delegate:<步骤>`、`<运行>/<条目>/<步骤>` 和请求摘要组成，请求摘要覆盖 goal、requires、runtime、skills、budget、timeoutMs、acceptance、修订号与解析后的输入；先落意图、再调用端口、再写回执，回执保存端口的 `executionRef`，图状态只保存 operationKey。重试或重启时回执已存在就直接读取，不再委派；只有意图时先对账。试算把全部 agent 步骤列进 `meteredOps` 与 `unknowns`（委派费用未知，等待明确额度）。

**留给 05 的部分**：按能力实际可用性选择 Runtime；切换备用前先对账（上一次调用结果未知时不得直接切换；04 里未决调用已通过 `unresolvedCalls` 暴露、并阻断派生修订，备用切换可以接在同一处）；嵌套委派的深度 / 并发 / 累计费用上限；把端口请求映射成真实 Task 契约与授权核对。04 内 Runtime ID 合法性已校验（`RUNTIME_PROVIDER_IDS` 白名单，未登记报 `RUNTIME_UNKNOWN`，不做替代）。

## 6. 独立 thread：结论与证据

实现对比在 `v15-04-threads.test.ts`（通用批次场景，条目名 b1–b5 为实验数据）：

- **方案 A（Send，单线程）**：`一项等待时其余项的结论已提交；恢复只重放被中断实例，汇聚按冻结顺序执行一次`——被中断超步里同批其他条目的结论已提交；恢复后汇聚恰好执行一次且按冻结清单排序；完成条目的 produce/assess 不重放。
- **多项同时等待的实测**：`多项同时等待时单值 resume 送到全部中断实例；逐项决定必须用 interrupt id 映射`——同一超步两个 interrupt 时，`Command({ resume: 单值 })` 让两个实例拿到同一个值；逐项决定必须按 interrupt id 的映射下发。
- **方案 B（独立持久化 thread）**：`逐项线程各自提交；等待项独立恢复；重启后只需恢复等待线程`——每条目独立 threadId；等待项暂停时其余条目结果已提交、缺项按冻结顺序单列；用「全新图实例 + 同一检查点器」模拟重启，只恢复等待线程，其余条目零重放（调用次数仍为 1）。

**结论：两者都采用，按等待形态分工。** 短批次且无独立等待 → Send（语义正确、无重放开销、单线程内汇聚简单）；需要独立等待的项（人工审批、外部回调）→ 独立持久化 thread（逐项恢复、逐项提交、重启隔离；且天然避免「同一线程多项等待时单值 resume 无法逐项路由」的限制）。运行协调器按此落地：条目 = 独立线程（`runId:itemId`），条目内部的短批次才用 Send。

实验中还量得两条 LangGraph.js 1.8.1 的边界事实（写进实现约束）：

1. Send 派生的节点经静态边进入下一节点时拿到的是全局状态而非 Send 参数——逐项数据链必须在每一跳用 `Command({ goto: Send })` 传递并声明 `ends`。
2. 依赖分布在不同超步时，汇合节点会对每次触发重复执行，必须在节点内做就绪检查（未就绪返回空对象）；同超步父级只触发一次。

## 7. 未验证清单

1. SQLite/桌面检查点（`SqliteSaver` 类持久化）：未实现，按任务书允许留空；重启模拟用「新图实例 + 共享内存检查点器」代替，覆盖语义但不覆盖落盘、锁竞争与异常退出。
2. 真实进程崩溃（kill -9、断电）：只注入了节点级异常（`SimulatedCrashError`）；进程级退出后的恢复属桌面验证。
3. 真实模型、真实付费调用、发布：全部模拟（任务书禁止）。
4. 停止的宿主裁决链路：协调器层面已落地取消（停止新派工、在途写回执、未决调用对外可见、不重派、未对账不得派生修订，见 §4），但没有验证的部分仍在——后代进程退出未确认的判定、租约与费用风险占用的实际保留、应用重启 / TTL 到期 / 跨日不解除阻断，这些状态由宿主与 ADE 持有，留给 05/06。
5. 并发配额与费用恢复（AT10–15、AT35）：属迭代 06。
6. 条目级增量重算：派生修订目前整支重跑条目图，只重做的效果依赖夹具执行器自身的去重语义（qc 对已通过镜头返回原结论）；「只重算受影响产物」的通用缓存复用机制留给 06（§5.6）。
7. 桌面端到端（UI、IPC、看板）：不在本轮范围。
8. workflow 子图步骤（type: 'workflow'）：编译计划保留其形状，执行时明确拒绝（`UnsupportedStepError`），子图展开规则未纳入本轮。
9. 运行记录没有持久化：`runId` 与 operationKey 已可跨重启复现，回执存储也能跨实例共享，但协调器的运行登记（Kit、条目、确认快照）只在内存里；真实重启后要用相同的（项目、requestId）重新启动才能接上，旧运行的 `retryItem` / `status` 不可用。**WK05 的冲突检测同样只在一个协调器实例内有效**：重启后拿同一个 requestId 提交不同内容会得到同一个 `runId`，新实例查不出冲突；运行登记落库（06A）时要把内容摘要一并持久化。
10. 输出与 SchemaRef 的一致性校验：Schema 目前只是名称（如 `story.graph.v1`），运行层不校验步骤返回值是否符合声明的输出 Schema；下游只保证读到已完成步骤的输出，内容校验由各夹具里的显式校验步骤（质检、story.validate）承担。接 ADE 时需要复用现有产物校验入口。

## 8. 回退方式

- 运行入口与图编译是独立实验层：删除 `src/utility/workflow/` 与 `src/utility/__tests__/v15-04-*.test.ts`、`helpers/workflow-run-fixture.ts`，普通任务入口即恢复原状（它们不依赖本层）。
- `kit-contract.ts` 的 agent 步骤新字段全部可选、向后兼容：回退只需还原该文件与 `package.json` / `pnpm-lock.yaml`（移除 @langchain/langgraph、@langchain/core）。
- 回退后 03 的 44 个用例应保持通过（基线在依赖安装后、动工前复核过一次）。

## 9. 解读与待确认

1. **输出端口取值约定**：非标量端口 = 执行器整个返回值；标量端口 = 返回对象同名字段（如布尔通过位）。这是从 03 夹具执行器的实际形状反推的（`qc` 的 verdicts 端口携带完整报告对象、`passed` 是伴随布尔），已写成数据驱动的规则并注明；05 接真实执行器时按端口 Schema 组织。
2. **budget 读作费用上限**（单个正数），TaskExecution 的工具轮次上限（maxToolTurns 等）视为宿主侧配置，未放进 Kit；若需要结构化预算对象，字段形状需在冻结协议前调整。
3. **派生修订**目前整支重跑条目图（沿用同一确认快照与输入），增量性来自执行器语义；与 §5.6「只重算受影响的产物」的完整机制（缓存复用、失效定位）留待 06 落地。
4. **调度演示**中的「调度槽」是测试内建的符号化模型（布尔 + 事件顺序），证明的是登记即返回、等待不阻塞派发；真实并发额度与租约属 05/06。
5. **同一线程多审批**：审批停靠点可以先后出现多次（见 WK03 的两个停靠点用例），但同一超步里同时等待多个停靠点时协调器只取 `__interrupt__[0]`；并行等待的宿主交互形态未验证。
6. **runtime 的 preferred / fallback 是列表**：`{ preferred: [...], fallback: [...] }`，不接受单个字符串（`preferred: 'xxx'` 报 INVALID_FIELD）。用户的架构描述只写了 `{ preferred, fallback }`，没有定形状；列表是超集，冻结协议前需要确认。
7. **运行标识的稳定性依赖 requestId**：`runId` 由（项目、Kit、请求、父运行）的摘要决定，同一个 requestId 重启后得到同一个运行；调用方需要保证一次逻辑启动只对应一个 requestId。
8. **去重键含停靠点**：WK03 的「对同一新候选重复确认只能推进一次」落在「同一候选 × 同一停靠点 × 同一动作」上；同一候选之后经过另一个停靠点算新的决定。
9. **itemId 就是业务键**：规格只定义了「稳定 itemId 对齐」，契约里没有第二个键字段，所以「重复业务键」按重复 itemId 拦截。标识不同、输入完全相同的两份条目**不拦**——「同一份输入出 N 个候选」是合法用法（标识带上候选序号即可）；要不要把它也当成重复提交拒绝，需要用户定。
10. **首尾空白不同的标识算同一个键**：`'book-alpha'` 与 `' book-alpha'` 判为重复；单个带首尾空白的标识原样使用，不改写调用方给的值。
