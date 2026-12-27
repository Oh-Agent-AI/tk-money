# CEO 对话展示分层 CP-0～CP-3 验收记录

> 执行日期：2026-12-27（Asia/Shanghai）  
> Worktree：`/Users/em/project/tk-money/.worktrees/engine-v0.2-phase2`  
> 分支：`feat/engine-interaction-v0.2-phase2`（未 push、未合并 `dev`）  
> 规格：`docs/TK_MONEY_V1.5_CEO_CHAT_PRESENTATION_AND_CODEX_PARITY_SPEC_V1.0.md`（正文 V1.1）§7～§13、§15、§17、§18

## 1. 提交基线

- 交接基线：`5c39f330ace5a522acfc4efa6865a13150614d7d`
- CP-0～CP-2 主实现：`4d9b789`（`feat(chat): CEO 对话展示分层 CP-0~CP-2 落地`）
- 真机问题修复与异常回退：`68a1d50`（`fix(chat): 授权更新后收敛旧费用阻断卡并在单条投影异常时回退原文`）
- CP-3 脚本与机器证据 JSON：`0dc30fc`
- 数据库：无 schema 迁移，`SCHEMA_VERSION` 不变（61）。

## 2. 环境与边界核对

- Node `v24.22.3`、pnpm `10.34.10`、Electron `35.7.5`、macOS（darwin x64）。
- worktree 下 `node_modules`、`resources` 为既有软链：未执行 `pnpm install`，未 `git add` / 修改 / 删除 `resources`（`?? resources` 保持原样）。
- 主仓 `/Users/em/project/tk-money` 保持在 `dev` 分支，未在主仓改代码。
- Orca 只读参照 `/Users/em/tools/refs/orca` 保持 HEAD `99f17c31cc7728076669424de344a822e7bd67e1`，未修改、未安装依赖、未 pull。
- 未 push 分支、未合并 `dev`。

## 3. 自动化验证命令与结果

环境前缀：`export PATH="/Users/em/tools/node-dist/node-v24.22.3-darwin-x64/bin:/tmp/tk-test-bin:/Users/em/.local/bin:$PATH"`，`typecheck` 与管道/日志组合均带 `set -o pipefail`。

| 命令 | 结果 |
|---|---|
| `pnpm run typecheck`（`tsc --noEmit -p tsconfig.node.json` + `tsconfig.web.json`） | 通过，0 类型错误（最终源码 `68a1d50`） |
| `pnpm run build`（`electron-vite build`：main / preload / renderer） | 通过，产出更新到 `out/`（最终源码 `68a1d50`） |
| 定向测试：`chat-presentation-v11`、`chat-presentation-enrichment`、`chat-presentation-reader`、`engine-failure-copy`、`i18n`、`ceo-presentation-ui` 及既有 `chat-message-projector`、`chat-conversation-reader`、`chat-group-filter`、`chat-presentation-grouping`、`chat-components`、`unified-chat-architecture`、`ProjectTeamChatPanel`、`review-group-ui`、`v1.5-manager-receipt-facts` | 全部通过（新增 6 个测试文件合计 41+2 条断言用例，含既有回归无失败） |
| `pnpm test`（最终全量回归，于源码提交 `68a1d50` 运行；其后 `0dc30fc` 仅新增脚本/.gitignore/JSON，无 `src/` 变更） | **Test Files: 419 passed / 4 skipped（共 423）；Tests: 4309 passed / 7 skipped（共 4316）；0 failed；EXIT_CODE=0**；耗时 1101.80s |
| 上一轮全量回归（`4d9b789`） | 419 passed / 4 skipped 文件；4307 passed / 7 skipped 用例；EXIT_CODE=0 |

默认跳过的 7 条用例来自 4 个显式真机/实引擎 opt-in 测试文件（`real-d5e-runtime-acceptance`、`real-machine-adapter-probe`、`real-machine-dsh02-ade-mcp`、`real-manager-orchestrator-acceptance`），属既有默认跳过项，非本次失败。

### 变异测试（规格 §18.1）

临时注入变异、跑对应测试后从原文件恢复，6/6 均被抓红（测试退出码非零）：

1. 删除 Manager 文本拆分（恢复原文本直出）→ `chat-presentation-v11.test.ts` 变红。
2. `member_reply` 恢复统一 `status` 投影 → `chat-presentation-v11.test.ts` 变红。
3. 去掉失败诊断脱敏 → `engine-failure-copy.test.ts` 变红。
4. 放宽精确去重的受众一致条件 → `chat-presentation-enrichment.test.ts` 变红。
5. 移除 `en-US` 中一条失败资源键 → `i18n.test.ts` 变红（双语键集合/资源校验）。
6. 在失败卡注入“立即重试”按钮 → `ceo-presentation-ui.test.ts` 变红（含 `result_unknown` 不重试断言）。

### 500 条混合消息性能基线（规格 §19）

- 测试：`chat-presentation-enrichment.test.ts` 末尾用例（500 条混合锚点/角色消息，走 `applyDeliveryDeduplication` + `buildWorkRoundDisplayItems`）。
- 实测：总耗时 **4.84～5.58 ms**，`heapUsed` 增量 **约 1.49～1.51 MB**，输出条目的源消息顺序与 `seq` 完全一致；阈值断言 `< 1000 ms`。

## 4. CP-3 真实 Electron 隔离真机验收

### 运行命令与环境

```bash
node scripts/ceo-chat-presentation-ux.mjs
# 默认参数：ENGINE=cli_codex，隔离 RUN_DIR=/tmp/tk-ceo-chat-ux-1798356619570
# 证据输出：worktree/artifacts/ceo-chat-presentation-v1/
```

- Electron 使用 `pnpm run build` 的真实产物启动，参数 `--user-data-dir=/tmp/tk-ceo-chat-ux-1798356619570/user-data`，隔离数据库为该目录下 `ade-data/ade.sqlite`。
- 隔离项目：`CEO 展示分层验收`（`projectId = proj_2281578ad855`）；测试期间使用脚本对该项目显式确认/撤销/恢复的订阅费用预授权，结束后已恢复订阅授权及生产预算确认，脚本结束后正常关闭 Electron。
- 实测引擎：`cli_codex`（二进制 `/usr/local/bin/codex`），版本 `codex-cli 0.178.0`，协议预检 `ready`、真实实测 `liveTest = passed`。
- 消息发送方式：CEO 请求与中文预算阻断消息均通过真实 UI 输入框输入并按 Enter 发送（`ui-textarea-enter`），中文预算阻断在输入框发送后真实触发宿主费用门禁拒绝；英文预算阻断通过真实 `team.send` IPC（带显式 `mentionIds`）触发；所有终态与计数均直接只读查询 SQLite 及调用 `conversation.read` IPC 核对，未向截图库手插任何最终展示数据。

### 真实业务链结果（如实记录）

- 原成员 `文案写手` 被注入失效模型 `gpt-nonexistent-tk-s9-test-999`（已核对 `team_member_runtime_prefs.model_override` 落库），真实执行失败，失败事件 `member_turn_finished` 带 `failure.kind = model_unavailable`。
- 本轮 Manager 模型对失效成员的处理选择了**“管家自己直接补写一版文案”**而不是新建替代成员：义务最终状态为 `satisfied`（`timedOut: false`），`substituteCreatedCount = 0`、`substituteDeliveredCount = 0`。这是宿主允许的真实 Manager 决策分支，展示层如实显示失败卡与管家补充结论，不伪装成已建替补。
- 为覆盖真实 `member_reply` 与长交付去重，脚本随后邀请健康成员 `文案正式写手` 并发出问句式问询：真实走 `delegate_member_work` 问询委派（`reply_to_conversation = 1`）并由真实 Codex 回合成功交付，落库 **2 条真实 `member_reply`**（其中最长一条 **397 字**），管家长回复逐字引用后默认视图仅出现 **1 次**完整正文。
- S9“新建替补成员”九项链路本身在同一代码基线此前的真机证据 `artifacts/engine-remediation-v0.2-s9-codex/s9-evidence.json`（`cli_codex`、模型失效注入）中为 **9/9 通过**；本次 CP-3 未重跑出“新建替补”分支（模型自选代写），已在未重测项中列明。

### 19/19 机器断言全部通过（`failedChecks: []`）

| 断言 ID | 结果 | 关键实测数据 |
|---|---|---|
| `default-manager-body-has-no-ledger-or-host-header` | PASS | 9 个正文 `text` 块均无 `【本回合宿主记录】` / 动作账本行 |
| `member-reply-projects-as-agent-text-not-status` | PASS | 2 条真实 `member_reply` 全为 Agent 作者 + `text`，无 `status` |
| `manager-delegation-projects-as-activity-group-not-status` | PASS | 3 条 `manager_delegation` 全为 `activity_group`，无 `status` |
| `full-delivery-dedup-rule-verified` | PASS | 397 字交付在默认全部视图出现 **1 次** |
| `budget-informational-low-weight-chip-after-free-success` | PASS | `budgetAttention.state='informational'`，头部低权重标记 1 个 |
| `no-yellow-budget-banner-in-dom-after-s9` | PASS | 输入框上方黄色预算横幅 0 个 |
| `collapsed-activity-dom-has-no-internal-ids` | PASS | 6 个活动组/回合组折叠态 DOM 文本均无 `tmm_`/`mwt_`/`tmsg_`/`proj_`/`mro_` |
| `expanded-detail-shows-traceable-ids` | PASS | 展开后可见原始委派 instruction、动作 kind 与 `tmm_`/`mwt_`/`tmsg_` 对应关系 |
| `filter-discuss-pressed` / `filter-updates-pressed` / `filter-cards-pressed` | PASS | 三个过滤切换 `aria-pressed="true"` |
| `deep-link-target-mounted-and-locatable` | PASS | `#chat-msg-<id>` 深链目标在 DOM 中可定位 |
| `cost-gate-blocked-shows-warning-banner-and-entry` | PASS | 撤销授权后 UI 输入框发送真实触发 `MANAGER_COST_NOT_AUTHORIZED`，显示警告横幅与入口 |
| `budget-cleared-after-authorization` | PASS | 重新授权后 `budgetAttention.state='none'`，横幅消失（旧未 `acted_at` 卡不再误阻断） |
| `language-switched-to-en-US-without-resend` | PASS | 设置页 `selectOption('en-US')` 后 `localStorage` 持久化，筛选栏变 `Discussion`，活动摘要变 `Activity`，切换前后群消息与管家消息计数不变（无重发） |
| `viewport-1600x950-no-overlap-no-horizontal-overflow` | PASS | `scrollWidth=1600`、输入框与筛选栏可见且不重叠 |
| `viewport-1083x900-no-overlap-no-horizontal-overflow` | PASS | `scrollWidth=1083`、无横向溢出、输入框/筛选栏无遮挡 |
| `en-US-budget-block-banner-localized` | PASS | 英文下预算阻断横幅显示 `A paid action is blocked by the cost gate...` 及 `View approval` / `Budget settings` |
| `ipc-view-no-bearer-or-sk-secrets` | PASS | 投影 IPC 序列化内容无 Bearer token / `sk-` 密钥 |

### 截图与证据文件（PNG 保留在本地产物目录，按规格不跟踪进 git）

默认/展开/过滤/深链/预算与双语言、窗口宽度对应文件：

- 中文：`zh-CN-00-before-send.png`、`zh-CN-01-default-all-1600x950.png`、`zh-CN-02-expanded-detail.png`、`zh-CN-filter-discuss.png`、`zh-CN-filter-updates.png`、`zh-CN-filter-cards.png`、`zh-CN-03-deeplink-target.png`、`zh-CN-05-budget-action-required.png`
- 英文：`en-US-00-settings-language-switcher.png`（设置弹窗 `Language / 语言` 选择器）、`en-US-01-default-all-1600x950.png`（免重发切换）、`en-US-02-expanded-detail.png`、`en-US-03-filter-discuss.png`、`en-US-04-filter-updates.png`、`en-US-05-min-width-1083x900.png`、`en-US-06-budget-action-required.png`
- 机器证据：`ux-evidence.json`（已入库）

截图人工复核结论：默认视图正文、成员交付与失败摘要分层清晰；活动组/委派摘要默认折叠为一行且含 `@目标`；展开后能看到脱敏详情与完整原始 instruction；英文模式下新增 UI 组件（活动组、失败卡、诊断按钮、预算提示、筛选按钮）均为英文，模型正文/成员交付/成员名保持原文（旧有非本期范围的硬编码文案如 `管家`、`任务动态` 里程碑文本、`messageAudienceLabel` 受众标签不在 §3 翻译范围内）。

## 5. 未实施 / 未重测项

- 阶段 2 及之后的 OI-0～OI-7（独立 `agent-interaction` 仓库、`agent-interaction/v1` sidecar、H1～H5 硬契约、AC-11～AC-14、ACP 端口化解耦、Rust 评估）均未开始，按 §16.1 门禁待阶段 1 验收确认后推进。
- 本轮真机未触发 Manager “新建替代成员”分支（Manager 自选直接代写并把义务关闭为 `satisfied`）；如需专门留存该分支的 CP-3 截图，可在后续单独重跑 S9 替补脚本指向展示证据目录。
- AC-12 协作时延指标属于低时延专项（OI-6），本期未做 p50 对比。
