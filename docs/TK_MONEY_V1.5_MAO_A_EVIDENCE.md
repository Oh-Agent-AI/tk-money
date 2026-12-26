# V1.5 管家自主运营 包 A 证据（MAO-01、02 提示词、03）

基线：`27acb00`（分支 `feat/v1.5-mao-a-identity`）。规格：`docs/TK_MONEY_V1.5_MANAGER_AUTONOMOUS_OPERATIONS_SPEC_V0.1.md`（未修改）。

## 改了什么

### 1. `MANAGER_DUTY` 常驻说明块
- `src/utility/bot/manager-runtime.ts`：新增并导出 `MANAGER_DUTY`，文字为规格 §1.1 原文六段（段落以单换行拼接，不改语义）。
- `buildManagerPrompt` 的 `segments` 在 `{ text: PLATFORM_RULES }` 之后插入 `{ key: 'duty', text: MANAGER_DUTY }`（现在是十段装配；带键说明块由五个变六个）。
- `src/utility/bot/turn-ledger.ts`：`LEDGER_BLOCK_KEYS` 加入 `'duty'`，由既有会话上下文台账按原生会话去重。
- 同步更新 `manager-runtime.ts` 中「九段」注释为「十段」。

### 2. 新管理技能 `autonomous-operations`
- 新增 `skills/management/autonomous-operations.md`：
  - frontmatter：`id: autonomous-operations`、`name: 自主运营与问题解决`、`scope: custom`、`version: 1`、`platforms: []`、`stages: []`。
  - 正文：六项管理责任表；§4.4「情况 → 策略」表；升级边界（只有涉及额外授权、重要经营决策、缺少外部凭据，或可行方案耗尽时才请求 CEO 介入）；尊重 CEO 指定成员并说明变化、不要默默换人；先用 `get_team` 查重、优先复用/修复旧成员再新建；返工/换人前先 `get_task_briefs`；失败后继续解决；简单且紧急任务由管家自行完成的判断条件。
- `src/utility/skills/management-skill-registry.ts`：`MANAGEMENT_SKILL_IDS` 末尾加入 `'autonomous-operations'`（原有四个 id 顺序不变）；白名单注释改为不写死数量。
- `skills/management/agent-delegation.md`：仅补一句指向 `autonomous-operations` 的恢复与替代顺序说明，未重写该文件。

### 3. 三处提示词改写
- `src/utility/bot/manager-runtime.ts` `READ_TOOL_GUIDE` 的 `get_runtime_capabilities` 行：删掉「结论是降级或不可用的引擎不要派给它新工作」，改为规格 §4.3 的参考式表述（不可用会被宿主拒绝；记录过期/降级按原因处理；不要把事放下或把技术问题交给 CEO；liveTest 为 not_run 表示交付能力未验证，派工前先完成实测）。
- `src/utility/bot/management-tools.ts` `get_runtime_capabilities` 工具描述：同步改为相同表述。
- `src/utility/bot/runtime.ts`「这条消息指定的成员」段：标题改为「【这条消息指定的成员（用户点名，优先派给他）】」，并按规格 §4.3 增加一行指引（先查成员与引擎；确实不能工作时在授权内换人、补新成员或自己处理并说明变化，不要默默换人）。
- `src/utility/bot/manager-events.ts` `renderManagerEventBatch`：对 `member_turn_finished` / `task_failed` 事件增加「继续解决」职责句（只改提示文本；不新增【原 CEO 请求】段，不改事件 payload）。

未触碰：`OUTPUT_CONTRACT` kind 清单、`ACTION_PAYLOAD_GUIDE`、`ceo_request` 入队与义务、runtime/capability/schema/member-work-turns 文件、规格文档。

## 用例（规格 §8 A 组）

| 用例 | 落点 | 断言 |
|---|---|---|
| A1 | `src/utility/__tests__/bot-manager-runtime.test.ts`「A1 MANAGER_DUTY …」 | `segments[0]` 为平台规则、`segments[1]` 为 `{ key: 'duty', text: MANAGER_DUTY }`、`segments[2]` 为 skills；`prompt` 含 `MANAGER_DUTY`；同原生会话首回合发送含全文且台账块集合含 `duty`，第二回合 `duty` 被裁掉并带【常驻说明】 |
| A1 基线 | `src/utility/__tests__/bot-turn-ledger.test.ts`、`bot-manager-runtime.test.ts` | 合成装配更新为十段、说明块断言更新为六个（含 `duty`）；原有首回合/第二回合/换会话/修复/重启续接/压缩清账断言全部保留并改成新真实值 |
| A2 | `src/utility/__tests__/management-skills.test.ts`「A2 …」两条 | `MANAGEMENT_SKILL_IDS` 精确等于五个 id 且含 `autonomous-operations`；加载 5 条技能；正文含六项职责、策略表关键行、升级边界、指定成员、「不要默默换人」、`get_team` 查重、复用/修旧成员、`get_task_briefs`、继续解决；`agent-delegation` 指向新技能 |
| A3 | `src/utility/__tests__/v16-manager-member-loop.test.ts` 两处提示词用例 | 指定成员段标题为「用户点名，优先派给他」，含「不要默默换人」指引，不含「仅供参考，不构成直接投递」 |
| A4 | `src/utility/__tests__/v1.5-runtime-capability-profile.test.ts`「B7 / A4 …」 | 工具描述与 `READ_TOOL_GUIDE` 都不含旧句「降级或不可用的引擎不要派给它新工作」，含「结论只作判断参考」「不要把事放下，也不要把技术问题交给 CEO」「liveTest 为 not_run」「派工前先完成实测」 |
| A5 | `src/utility/__tests__/bot-manager-events.test.ts`「A5 …」 | `member_turn_finished` 与 `task_failed` 事件批次文本均含「继续解决」职责句；无关事件（`task_review_ready`）不带 |

说明：A1 的台账行为同时由更新的 `bot-turn-ledger.test.ts` 覆盖（`duty` 进入块集合，第二回合被裁剪）。`management-skills.test.ts` 中写死的旧数量/名单断言（如 `0/4`、`3/4`、四个技能、缺一条后剩余数）已全部按五个技能更新，未删除断言。

## 实际运行命令与结果

环境前缀（每次命令前）：

```bash
export PATH="$HOME/tools/ffmpeg-evermeet/ffmpeg:$HOME/tools/ffmpeg-evermeet/ffprobe:$HOME/tools/node-dist/node-v24.22.3-darwin-x64/bin:$PATH"
```

| 时间点 | 命令 | 结果 |
|---|---|---|
| 基线（改前） | `pnpm test bot-turn-ledger bot-turn bot-manager-runtime bot-manager-events bot-runtime management-skills` | 7 个测试文件 / 155 用例全部通过（含被过滤器带出的 `bot-turn-mode`） |
| 改后 | `pnpm run typecheck` | 通过（node + web） |
| 改后 | `pnpm test bot-turn-ledger bot-turn bot-manager-runtime bot-manager-events bot-runtime management-skills v16-manager-member-loop v1.5-runtime-capability-profile` | 9 个测试文件 / 198 用例全部通过 |
| 提交后、变异前 | `pnpm test src/utility/__tests__/bot-manager-runtime.test.ts src/utility/__tests__/management-skills.test.ts src/utility/__tests__/v16-manager-member-loop.test.ts src/utility/__tests__/v1.5-runtime-capability-profile.test.ts` | 4 个测试文件 / 85 用例全部通过 |
| 改后 | `pnpm run build` | 成功（main、preload、renderer 均构建完成；仅既有动态导入提示） |
| 改后 | `git diff --check` | 退出码 0 |

未运行全量 `pnpm test`（按任务书要求）。

## 变异结果（M1–M4）

变异脚本为临时文件（`/tmp/mao-a-mutations.mjs`，未提交），流程：确认未变异树绿 → 备份目标文件（记录 SHA-256）→ 写入变异 → 用显式 PATH 启动子进程运行目标用例 → `finally` 拷回原文件并比对 SHA-256。变异前未提交改动已先提交；未使用 `git checkout --` 还原。

| 编号 | 变异 | 命令 | 结果 |
|---|---|---|---|
| M1 | 移除 `segments` 里的 `{ key: 'duty', text: MANAGER_DUTY }` | `pnpm test src/utility/__tests__/bot-manager-runtime.test.ts -t "A1 MANAGER_DUTY"` | 退出码 1，A1 在 `segments[1]` 断言处失败；还原哈希一致 |
| M2 | `MANAGEMENT_SKILL_IDS` 不加 `autonomous-operations` | `pnpm test src/utility/__tests__/management-skills.test.ts -t "A2"` | 退出码 1，2 条 A2 失败（名单少一项；`missing healthy fixture skill`）；还原哈希一致 |
| M3 | 指定成员段保留旧标题「仅供参考，不构成直接投递」 | `pnpm test src/utility/__tests__/v16-manager-member-loop.test.ts` | 退出码 1，标题断言失败；还原哈希一致 |
| M4 | `READ_TOOL_GUIDE` 与工具描述都改回「降级或不可用的引擎不要派给它新工作」 | `pnpm test src/utility/__tests__/v1.5-runtime-capability-profile.test.ts -t "B7 / A4"` | 退出码 1，旧句命中断言失败；还原哈希一致 |

变异结束后 `git status --short` 仅剩 `?? resources`（worktree 软链，未 add），`git diff --check` 退出码 0。

## 解读与待确认

1. **`MANAGER_DUTY` 文字格式**：使用 §1.1 原文六段，以单换行拼接（`join('\n')`），未加【】标题，以保持「原文」；如需段落间空行可调整。
2. **事件提示的最后一句**：规格 §4.3 右列末尾「原请求与已尝试的方案见【原 CEO 请求】段（有则附带）」属于包 D 的【原 CEO 请求】段；本包按任务书只补「继续解决」职责句，未加该段及其引用，待包 D 合入后再由 D 补全。
3. **`LEDGER_BLOCK_KEYS` 顺序**：`duty` 放在数组首位；台账按键查表，不影响行为。`LEDGER_STANDING_GUIDE_LINE` 的既有文案未改（未点名「管家职责」），按「不改 V0.4 台账文案」保守处理；如需在指引行列出职责块可后续统一调整。
4. **技能命名与措辞**：`name` 取「自主运营与问题解决」，`description` 概括授权内自主组织团队与故障处理；正文中「简单且紧急」判断条件拆成四条可核对条件，属于对规格 §4.4 的展开而非新增规则。
5. **`agent-delegation.md` 指针位置**：放在「1. 能力评估」末尾，写明恢复与替代顺序并指向 `autonomous-operations`，未改其他内容。
6. **旧断言更新**：`v1.5-runtime-capability-profile.test.ts` 的 B7 原本断言旧措辞，按新规格改为参考式表述并标为 B7 / A4；`management-skills.test.ts` 中写死四技能数量的断言按五技能更新，属规格 §4.2 明确要求随包更新的基线。

## 没验证的东西

- 未跑全量 `pnpm test`（任务书要求包 A 不跑全量；包 C 升 schema 后才跑）。
- 未做真机 / 桌面交互验证，未验证真实模型在收到新提示词与技能后的策略选择；这属于规格 §10 真机验收与后续集成方。
- 未实现也未验证包 B/C/D 的机制（能力四档、引擎身份、自动重验、交付实测、`delegate_member_work`、请求义务、【原 CEO 请求】段）；本包仅改提示词文本与技能，不涉及这些行为。
- 未验证新技能在渲染层或技能列表 UI 的展示（仅验证管理技能加载器与提示词装配）。
