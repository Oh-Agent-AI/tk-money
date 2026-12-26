# 回执事实栏 证据文档

规格依据：`docs/TK_MONEY_V1.5_MANAGER_RECEIPT_FACTS_SPEC_V0.1.md`（未改动）。本包不升 schema、不写迁移、不改宣称核对的检测与文案、不改回执的生成与执行器。

## 1. 基线与提交

- 开发基线：`ed95d12`（规格提交，`dev b113a98` 之上一个提交）。
- 实现提交：`a5b0658`（Render the host-recorded action facts section in manager turn messages），证据文档随后单独提交。
- 分支 `feat/v1.5-manager-receipt-facts`，在独立 worktree 开发；未 push、未合并，未使用 stash / reset。
- 基线 `SCHEMA_VERSION = 59`，未改动（C3 实测）。

## 2. 改动文件

| 文件 | 改动 |
|---|---|
| `src/utility/bot/manager-runtime.ts` | 新增事实栏纯函数 `renderTurnActionFactsSection`（导出）与辅助函数；接进 `renderTurnMessage`；`OUTPUT_CONTRACT` 新增一句提示词。其余区域未动。 |
| `src/utility/__tests__/v1.5-manager-receipt-facts.test.ts` | 新增，18 条用例（A1–A12、B1–B2、C1–C3）。 |
| `src/utility/__tests__/v1.5-team-lifecycle-claim-guard.test.ts` | 既有用例 C8 断言改形（见 §6 第 1 条）。 |
| `src/utility/__tests__/v1.5-manager-memory-write.test.ts` | 既有用例 F1–F6 断言改形（见 §6 第 2–7 条）。 |
| `src/utility/__tests__/v1.5-plan-auto-confirm.test.ts` | 既有用例 F1–F4 断言改形（见 §6 第 8–11 条）。 |
| `src/utility/__tests__/quote-reply-manager-control.test.ts` | 「Manager 可见回复不含机器回执」断言改形（见 §6 第 12 条）。 |

未触碰：`creation-claim.ts`、`manager-turn.ts`、`manager-executor.ts`、`manager-actions.ts`、`manager-contracts.ts`、`schema.ts`、账本与审计。

## 3. 规格 §2 各条落点

- **§2.1 事实栏**：`renderTurnActionFactsSection(receipts, steps)`（manager-runtime.ts，`MANAGER_TURN_FACTS_HEADER = '【本回合宿主记录】'`）。数据来源为本回合全部动作回执；每行按 `actionId` 在 `steps[].turn.actions` 提案里回查 `kind` 与 `targetRef`，找不到提案写「动作 {actionId}」；状态词按规格表（`applied` → 已生效，`data.outcome === 'waiting'` → 已生效，等在跑的回合结束后生效，`approval_required` → 等你确认，`rejected` → 未执行，`conflict` → 未执行（版本已变））；`reason` 有内容时括号跟在状态词后、截到 300 字加「…」；`issues` 不进这一段；最多 20 行、超出写「另有 N 条未列出」；每行内容截到 400 字加「…」（解读见 §9.1）。接入点：`renderTurnMessage` 在叙述正文之后、`【需要你确认】`之前插入该段；没有动作回执时不插入，消息与改动前逐字一致。纯函数：不读库、不读时钟。
- **§2.2 宣称核对位置不变**：`guardMemberClaimReply` 与 `creation-claim.ts` 三段说明、三类检测逐字未动（git diff 核对 + 既有 claim-guard 逐字用例实测通过）。结果顺序：叙述 → 【本回合宿主记录】→【需要你确认】→ … →【宿主核对】（A10 实测）。
- **§2.3 提示词**：`OUTPUT_CONTRACT` 数组在「- reply 只写给用户看的短结论…」一句之后新增「- 宿主会把本回合每个动作的真实结果附在你的回复后面，CEO 看得到。不要自己罗列回执；写你做了什么、为什么、接下来等什么。」；未改动任何被既有用例逐字钉住的句子（B2 + `v1.5-team-lifecycle-prompt` 实测）。`stripMachineReceiptText` 未动（A12 实测剥掉模型自贴的【管理动作回执】）。
- **§2.4 不变量**：确定性（A11）、宿主生成（每行只来自回执与提案；A12 另证模型贴的 actionId 不会借宿主段落回流）、无回执逐字不变（A4）、宣称核对不变（C1 + 既有用例）、指纹与 schema 不变（C2、C3）。

## 4. `result.receipts` 与步骤回执的聚合关系

- **读代码得出**（`manager-turn.ts` 的 `runManagerTurn`）：每个动作回执都同时 push 进 `stepReceipts` 与 `receipts`（五处：格式不合格提案、幂等重放、预算耗尽待办、授权拒绝、无工具/工具执行），返回时 `result.receipts` 即这些回执按时间顺序的全量聚合，`result.steps[].receipts` 是逐步快照。两者在当前代码里不会分叉。
- **实现口径**：渲染仍按规格把 `result.receipts` 与各步骤回执合并、按 `actionId` 去重、保持首次出现顺序（防御两处将来分叉），并实测钉住（A8：同一 `actionId` 分别出现在 `result.receipts` 与某步骤里 → 只列一次，首次出现的回执胜出）。

## 5. 新用例（`v1.5-manager-receipt-facts.test.ts`，18 条，全部实测通过）

| 用例 | 内容 | 结果 |
|---|---|---|
| A1 | 一个生效回执：消息含【本回合宿主记录】与「propose_memory → 项目 id：已生效（已写入项目记忆…）」，叙述在前 | 通过 |
| A2 | 四种状态各一个：四行状态词与规格 §2.1 表逐字一致，顺序与回执顺序一致 | 通过 |
| A3 | `applied` 且 `data.outcome === 'waiting'` → 「已生效，等在跑的回合结束后生效」 | 通过 |
| A4 | 没有动作回执：消息与改动前形状逐字一致（叙述 + 【需要你确认】，无事实栏） | 通过 |
| A5 | 25 个回执 → 20 行 + 「另有 5 条未列出」，第 21 条起不出现 | 通过 |
| A6 | `reason` 500 字 → 截到 300 字加「…」 | 通过 |
| A7 | 找不到提案的 `actionId` → 「动作 {actionId}」，不抛错 | 通过 |
| A8 | 同一 `actionId` 在 `result.receipts` 与步骤里 → 只列一次，首次出现胜出 | 通过 |
| A9 | 只读查询回执不出现（纯函数层返回空段 + 回合级只发 reads 的消息逐字不变、不含 callId） | 通过 |
| A10 | 段落位置：叙述之后、【需要你确认】之前；【宿主核对】说明追加在整段之后 | 通过 |
| A11 | 连续渲染两次逐字相同（含 waiting、长 reason、conflict 的混合输入） | 通过 |
| A12 | 模型自贴【管理动作回执】段仍被剥掉；宿主记录照常出现；模型贴的 actionId 不出现 | 通过 |
| B1 | `buildManagerPrompt` 输出约定含新增一句 | 通过 |
| B2 | 输出约定被逐字钉住的句子不变 | 通过 |
| C1 | 三段【宿主核对】说明文案逐字不变（追加位置由 A10 验证） | 通过 |
| C2 | `sessionAdapterConfigDigest` 输入行为不变（同一输入同摘要、cliResume 仍参与） | 通过 |
| C3 | `SCHEMA_VERSION` 仍是 59 | 通过 |

写法照既有两份测试：纯函数用例直接构造 `ManagerTurnResult`；回合级用例走 `createManagerTurnRunner` + 脚本化 CLI + `allowFreeManagerRuntime`。先写用例确认失败（12 条红：事实栏相关全红，B2/C1–C3 不变量当时已绿），再实现。

## 6. 改动的既有用例（12 条，逐条）

口径按规格 §5「形状随宿主读出形状变化」：回合里有动作回执的用例，消息在叙述后面多出【本回合宿主记录】一段；没有动作回执的用例逐字不变。断言改形都保持原验证意图（核对说明逐字、审计 metadata、无说明时确实无说明）。

1. `v1.5-team-lifecycle-claim-guard.test.ts` C8（约 253 行）：原 `message.text` 全等 `${claimed}\n\n${MEMBER_CLAIM_HOST_NOTE}`。本回合有被门禁挡下的邀请回执（实测状态是 `approval_required`，原因「Manager 已关闭…（TEAM_MANAGER_AUTO_DISABLED）」），事实行插在两者之间。改为 `startsWith(claimed + '\n\n【本回合宿主记录】\n- team_member_invite → ${projectId}：等你确认（Manager 已关闭')` + `endsWith('\n\n' + MEMBER_CLAIM_HOST_NOTE)`；审计 metadata 断言（hasInviteReceipt=true 等）不变。
2. `v1.5-manager-memory-write.test.ts` F1（约 648 行）：全等改为含事实行 `- propose_memory → ${projectId}：已生效（已登记记忆提案，等待 CEO 确认）` 的全等（该回执原因无动态 id，保留逐字强度）；审计断言不变。
3. 同文件 F2（约 673 行）：全等改为含事实行 `…：未执行（动作执行失败：记忆内容过长，一条记忆最多 200 字）` 的全等。
4. 同文件 F3（约 692 行）：原全等 `toBe(reply)`（不追加）。写入成功的回执原因含动态记忆 id，改为 `startsWith(reply + 事实栏前缀 + '已生效（已写入项目记忆（')` + `endsWith('CEO 可在设置的记忆面板查看或删除）')` + `not.toContain('【宿主核对】')`。
5. 同文件 F4（约 712 行）：同 F3 手法，钉「这条记忆已在项目记忆中（」前缀与「），未重复写入）」尾部 + 无核对说明。
6. 同文件 F5（约 732 行）：全等改为含事实行 `- propose_memory → ${projectId}：已生效（已登记记忆提案，等待 CEO 确认）` 的全等，无核对说明。
7. 同文件 F6（约 756 行）：原 `tail` 全等三条说明。事实栏插进 tail 前部（计划被拒行 + 记忆登记行），改为 `tail.startsWith('\n\n【本回合宿主记录】\n- propose_plan → ${projectId}：未执行（提案未通过宿主校验')` + `toContain(记忆事实行)` + `endsWith(三条说明)` + 三条说明顺序仍是成员、计划、记忆。
8. `v1.5-plan-auto-confirm.test.ts` F1（约 931 行）：原全等。事实行 `- propose_plan → ${projectId}：已生效（已生成计划预览 plan_…`（预览与消息 id 动态），改 `startsWith` + `endsWith('，创建时等待 CEO 确认，当前状态请查看计划卡片）\n\n' + PLAN_CLAIM_HOST_NOTE)`；审计 metadata 断言不变。
9. 同文件 F2（约 967 行）：同手法，钉「已生效（计划未能自动确认（SKU 超出所选范围）」前缀与「等待 CEO 处理；可修正后重新提交计划）」尾部；`data` 的 `autoConfirmed: false / blockedBy: 'confirm_rejected'` 断言与审计断言不变。
10. 同文件 F3（约 988 行）：原全等 `toBe(PLAN_CLAIM_REPLY)`（不追加）。自动确认成功回执为 applied，改 `startsWith(事实栏前缀 + '已生效（计划已自动确认并开始执行：预览 plan_')` + `endsWith('，创建 1 个任务。CEO 可随时查看计划或在任务卡上取消）')` + 无核对说明 + 任务数断言不变。
11. 同文件 F4（约 1008 行）：原全等（不追加）。开关关闭时 propose_plan 回执仍 applied（停在计划卡），改事实行前缀/尾部 + 无核对说明 + 审计为空断言不变。
12. `quote-reply-manager-control.test.ts`「项目群 Manager 回复只保留用户可读结论」（约 521–527 行）：原断言消息全等 `已暂停研究员的问询。` 且整条消息 `not.toMatch(/memberId|task_|tmm_/)`。停用回执 applied，事实行由宿主写入 `pause_member_work → tmm_…：已生效（Manager 已暂停「研究员」的问询。）`，targetRef 本来就是宿主记录的成员 id。改为：消息 `startsWith(叙述 + 事实栏头 + '- pause_member_work → ')` + `endsWith('：已生效（Manager 已暂停「研究员」的问询。）')`；泄漏正则收窄到叙述部分（`split('\n\n【本回合宿主记录】')[0]`），叙述全等且不匹配该正则；`not.toContain('【管理动作回执】')`、`not.toContain('pause-visible')` 原样保留（实测仍成立——事实行只写 kind 与 targetRef，不写 actionId）。

按规格 §5 预期不需要改、实测确实通过的既有用例：`manager-settings.test.ts`（约 430 行断言不含【管理动作回执】）、`bot-manager-runtime.test.ts`（约 169–179 行小节级包含断言）、`v1.5-plan-auto-confirm.test.ts` F5（两条说明顺序 indexOf 断言）、`v1.5-manager-defaults.test.ts` E4（说明常量逐字）。

## 7. 验证（实测）

命令均在 worktree 根目录执行（PATH 按规格 §4 注入）：

| 命令 | 结果 |
|---|---|
| `pnpm run typecheck` | 通过（node + web 两段无报错） |
| `pnpm test v1.5-manager-receipt-facts` | 18 passed (18) |
| `pnpm test bot-manager-runtime v1.5-team-lifecycle-claim-guard v1.5-manager-memory-write v1.5-plan-auto-confirm` | 80 passed（6 个文件，含 renderer 侧 plan-auto-confirm 设置用例） |
| `pnpm test v1.5-manager-defaults manager-settings quote-reply-manager-control v1.5-team-lifecycle-prompt` | 87 passed (87) |
| `pnpm test bot-management-turn bot-management-tools bot-manager-read-tools` | 31 passed (31) |
| `pnpm run build` | 通过（main / preload / renderer，2105 modules） |
| `git diff --check` | 干净 |

清单外补充（自检用，因扫描发现这些文件同时含动作回执与消息全等断言）：`pnpm test bot-runtime v15-05d-d5-e05-planning` → 56 passed。

未跑全量（规格 §4：由集成方统一补跑）。

## 8. 变异检查 M1–M8（实测）

脚本流程：核对目标文件 md5 等于 HEAD 版本 → 备份 → 逐条「改 → 跑 `pnpm test v1.5-manager-receipt-facts` → 从备份拷回」，结束后 md5 与备份比对一致，备份只在脚本最后退出时清理（还原步骤不删备份）。开变异前未变异的树已全绿（§7）。全部 8 条都按预期失败，还原后 md5 与 HEAD 一致。

| 编号 | 变异 | 抓到的用例（规格指定） | 同轮额外失败 |
|---|---|---|---|
| M1 | 只列生效的回执（非 applied 直接 continue） | A2 | A6、A7、A8（被拒/等确认/冲突行消失连带失败，符合变异语义） |
| M2 | 没有回执也渲染标题（空段返回标题） | A4 | A9 两条（纯函数层与回合级） |
| M3 | waiting 不标注（一律返回「已生效」） | A3 | 无 |
| M4 | 超过 20 条不截断（去掉 slice） | A5 | 无 |
| M5 | 把只读回执也列进去（renderTurnMessage 把 readReceipts 映射为拒绝回执传入） | A9（回合级） | 无 |
| M6 | 段落放到【需要你确认】之后 | A10 | 无 |
| M7 | 去掉按 actionId 去重 | A8 | 无 |
| M8 | 去掉提示词那一句 | B1 | 无 |

## 9. 未验证范围与解读待确认

### 未验证范围

- 真实模型与真机（规格 §6.4/§6.5 的真机验收：建成员、改派任务、被拒派工的实际截图）未做，打包验收归集成方；截图不入库。
- CEO 读到事实栏后对管家宣称的信任变化，只能真机看。
- 全量回归未跑（本机另有并行任务且规格明确由集成方补跑）。

### 解读与待确认

1. **「每行其余部分不超过 400 字」**：实现为整行内容（标签 + 状态词 + 原因）超过 400 字时截到 400 字加「…」；`reason` 先按 300 字截断，所以常规回执不触发，只有超长 `targetRef` 之类才命中。A6 的 300 字口径不受影响（实测）。
2. **「另有 N 条未列出」**按列表项渲染为「- 另有 N 条未列出」，与清单行同形（推断口径，规格只给了文字）。
3. **计划停在计划卡时事实行写「已生效」**：实测确认规格 §6.1 的推断——开关关闭或带目标提案的 `propose_plan` 回执状态是 `applied`，原因写明「已生成计划预览…等待 CEO 确认」。CEO 会看到「已生效」字样与原因并陈；是否要为这类回执单独措辞，留给后续包。
4. **提示词新句位置**：插在 `OUTPUT_CONTRACT` 的「- reply 只写给用户看的短结论…」之后（主题相邻），未动任何被逐字钉住的句子（B2 与 `v1.5-team-lifecycle-prompt` 实测）。规格说「放在 OUTPUT_CONTRACT 附近」，两种读法（数组内 / 数组旁）都满足。
5. **quote-reply 用例的 id 泄漏正则**收窄到模型叙述部分（§6 第 12 条）：事实栏是宿主生成的，targetRef 是宿主本来就记录的 id，不算模型泄漏；模型叙述仍不得出现 id。
6. **conflict 行的双层括号**：状态词「未执行（版本已变）」后跟原因括号，呈现为「未执行（版本已变）（版本冲突：预期 3，当前 5）」——原因原样引用、状态词按规格表逐字所致（A2 钉住）。
7. **未知回执状态**：`ManagerActionStatus` 只有四种；防御分支对未知状态跳过该行不渲染（实现注释已说明），将来契约扩展时需要同步状态词表。

## 复核记录（集成方，2026-12-26）

对 `a5b0658` + `5c7eeae` 复核后追加一笔修正。以下是复核方实际运行与实际测得的。

**复核项与结果**

- 在交付的头上重跑工人列出的定向组：全部通过（17 个文件）。
- 12 条被改的既有用例逐条看过：都是「精确相等」改成「钉前后缀，叙述部分仍精确相等」，原断言的意图都保留——核对说明仍在整条消息末尾、审计条数与元数据不变、无说明时确实没有说明。引用回复那条把「不许出现 id」的范围收窄到模型叙述部分：事实行里的目标 id 是宿主写的（规格 §2.1 的设计），模型叙述里仍不许出现 `memberId` / `task_` / `tmm_`，这一句原样保留在叙述部分上。
- 交付的改动里没有本机绝对路径、真实 id。

**补上的一处：等 CEO 拍板的提案写成「等你确认」**

- 工人核对并如实报告了规格 §6 第 1 条：计划停在计划卡等 CEO 时，回执按 `applied` 记，事实行写成「已生效（…等待 CEO 确认）」。复核时发现同一形态还有两种——审批请求、开关关闭时登记的记忆提案。对 CEO 来说这三件事都还没定，写「已生效」自相矛盾。
- 改法：按提案种类与结构化字段判断，不解析原因文本——`request_approval`；`propose_plan` 且 `data.autoConfirmed` 为假；`propose_memory` 且 `data.kind` 不是 `memory_write`（写入与去重两条路径都带这个字段）。命中写「等你确认」，其余 `applied` 照「已生效」。查不到提案时无从判断种类，只按回执状态写。
- 用例：新增 A13（六种形状逐行断言，外加查不到提案的回退）；既有 7 处期望从「已生效」改成「等你确认」（plan-auto-confirm F1 / F2 / F4，memory-write F1 / F5 / F6，本文件 A10）。
- 变异（实测）：让这条规则恒不命中 → A13 与上述 7 条全部失败。从备份拷回并比对 md5。
- 修正后的验证：`pnpm run typecheck` 通过；同一组 17 个文件 209 个用例全绿（多出的 1 条是 A13）。

**没有做的**：`propose_work_order` 等其它可能也「登记后等 CEO」的动作没有逐一核对回执数据，仍按「已生效」加宿主原因写；原因文本里会说明在等谁。
