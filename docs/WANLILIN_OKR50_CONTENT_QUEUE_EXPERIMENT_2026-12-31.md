# 万里邻每日 50 篇候选：隔离实验、验收和经营计划

## 每日 OKR 与质量护栏
目标：每日产出 **50 篇可以进入人工验收的原创中文候选**，初始频道规划省钱20、教育15、国内父母养老资讯15，实际主题依可用证据调整，不为凑数降标准。不等于发布数。独立指标：① `article_candidate_count`（真实已通过来源/独立审稿、当前版本、无重复候选），② `approved_count`（真正最终人工签收），③ `publish_count`（真实平台回执），另记缺证/审核不通过率、来源可追溯率 100%、重复率、人工退回、生成耗时和实际费用。首期禁止实际发布，不用发布指标的达成来抵扣内容产量，不把模型的审稿 true 当作人工批准。养老/教育实质决策信息严格官方来源+日期、地域和适用限制，过时标识；不自动给具体机构背书。

现有原生 OKR `KrMetricSpec` 仅 platform_metric、cost_per_output、publish_count、task_completion_rate、guardrail_blocks，无候选数/批准数量独立指标；task_completion_rate 按窗口内未取消任务 done 比值，不能代替候选量。当前 UI 实验直接通过原生 `okr.setObjective`、`okr.evaluate` 设定「每日50篇候选」目标与完成率（不是候选数）、禁止发布两项。真实评分完成率0%与发布0条，显示聚合50%仅表示安全KR达成，**绝不代表25篇已生产**。现有日窗口按数据库UTC日期 substr，UI显2026-12-30（本地上海12-31 05:40），正式运营需明确 Asia/Shanghai 或编辑运营地时区与本地日窗口，不能按日期字符串混算。下一阶段增加候选/批准/发布独立指标，合成演练永远排除正式经营统计，目标未达到不能靠安全KR抬高数量。

真实来源未通过公网直连：4090/MiniPC/Mac系统DNS均返回198.18/15 fake-IP（MiniPC额外2001:2::/48）；Dot Cloud computer 限权及网络授权后两次解析 www.gov.uk 都 EAI_AGAIN。未放宽网络或配置，实际直连 adapter 正确 fail closed。来源注册独立：官方数据 adapter（仅已批准的固定来源）、受控真人/浏览器采集、未来经过独立代理设计与验证的无人值守浏览器。每条原始材料保存已审批 URL、检索日期、真实原始 SHA、许可依据、地域、sourceId；以确定性规则提取主文，按来源内容 SHA 和主题建立 provenance，不用一个官方页面硬改写成50个重复帖子。用户确认来源后才可成稿；未来可明确授权确定性技术验收代替逐份来源签收，最终编辑审核另行保留。

## 队列实现与边界
当前 Task-level article-production Kit 固定一张任务一个 item（workflow-kit-service.ts: buildWorkflowRunPlan），不是50 item一张 Task，底层 Run支持多item但生产入口未接。使用5×10个任务波次，stable contentKey=hash(频道/主题ID/来源版本SHA/locale/运营日)；反复提交同一日manifest只认既有 task key，不重复创造相同任务。换版需明确重审；精确哈希去重和语义相似度检查分离，合成fixture仅验证精确去重，不代表语义去重能力。Manager 自动增任务默认 maxAdditionalTasks=20；50篇任务必须5组明确确认/持久每日manifest，不能简单扩大自动新增上限。首期每组虽10待办，仍一次只允许1–2个实际 in-flight workflows。

新增 workflow-capacity.ts: 设备范围是**当前同一Utility DB**，固定 workflow cap 2，项目上限 min(2,已授权 maxConcurrentTaskRuns)。它不是跨独立DB/设备或跨普通Agent/原生session 遥控的全局GPU限流。统计持久 workflow_runs 非终态（含 running, cancelling, paused, needs_review），claiming+无登记运行记录，以及已终态但有未核实stop/仍运行Agent/未结算reservation的任务。新启动在 claimTaskWithFence 同一事务核对容量，拒绝仍todo，不登记/派发/虚扣费；原生旧 claim 内容冲突允许走已有拒绝/收口路径，不能变成新运行。Project Loop cap拒绝不刷人工卡；已准计划任务仍在待办。已终态条目重试同样受host tool容量核对，paused/needs_review 暂保守占位，只有确定性人工收口才能释放；后续需要统一所有 resume/derive/direct run 及普通/native session 的共享模型并发闸门、外部设备共享租约和持久 unknown receipt，才能安全释放 paused 执行槽及共享全设备上限。现有调度按执行顺序挑选；仍需每项目/频道公平轮询与保留/饥饿策略。禁止自动50次并发或将未知调用标为已停止。恢复历史claim保留原有恢复入口；对于升级前已超额的历史claim，需明确恢复/核实与人工收口，不保证自动跨进程接管。

## 已实际测得（合成输入，不计入用户真实每日产量）
BEAR4090 独立测试数据库 `proj_238b4ae3dc62`（非用户真实项目），50 real host task records，5×10波次，省钱20教育15养老15；每条独立合成输入（sourceId、example.test URL、日期、own许可、SHA），实际 SQLite host claim → workflow Run → 3-step article-production（FakeDriver，不调用模型）→ sourceReview/reviewPassed → 候选资产。真正登记50 Run、150模拟步骤；cap峰2、模拟模型并发峰2；第3个并发请求拒绝且不建Run，竞争beforeClaim时已被其他合法claim占槽则原claim rollback，重复启动拒绝；五条故意不通过审稿进入needs_review，无候选/目标资产，测试中模拟用户明确取消五个失败任务后继续，45条待验收、对应135份真实资产，0人工确认、0发布/0外部副作用。单机内存fixture用时2.956秒，持久数据库fixture用时10.103秒，非真实每篇生成速度。持久重开 SQLite 后 read-only ledger 真查50 Run、45×3 outputs、独立验证每条 source 原文SHA/来源许可/时间及资产文件SHA、50 unique task contentKey、45 unique candidate正文SHA，实际合成候选省钱18/教育14/养老13（真实生产候选0）。模拟重复manifest不新增（按现有持久contentKey判定），尚未把dedup变成通用产品能力。真实 Electron app（本分支编译，独立 profile）显示45待验收、5取消、0完成，原生OKR真实评分截图。人工与外部用户不应误认这是50篇真实产量。

持久cap测试：真实磁盘 SQLite reopen 两次，running+paused保留占位，known completed释放，terminal run关联持久未核实stop保留，人工真实fixture清除后释放，已claim未登记跨重启仍占位。真实竞争 `beforeClaim` 另一合法任务先占第二槽，原任务保留todo且无start/run，结算后才启动。已有工作流正常执行和卡片/普通任务调度回归；普通/原生 session 独立窗口不受此workflow cap，不能对全设备宣称全部防护。

## 实际模型容量估算（用此前真实同机样本，不做50次模型调用）
真实公开GOV.UK受控浏览→主体源材料→3步Kit样本耗时约64.7+32.6+64.8=162.1秒（成功的一个真实候选，人工复核有一处应修订歧义，未批准发布）。50篇理论单序列 8,105s≈2h15m；2并发理想≈1h08m，但实际GPU可能吞吐非线性，不能作为SLA。若合格率90%，为得到50候选需约56次尝试/168模型调用，理论单序列≈2h31m，额外采集、核实、审核、排队和返工未计；此前完整正文还曾源审超时180s，跨仓库deadline问题仍待修复。建议阶段0: 1–3真实授权样本验证/天；阶段1: 每组5–10篇、多频道小样本、人工QA；阶段2: 有可靠来源和指标、可控并发与持续回归后每日50。用 P50/P95 单篇真实耗时、GPU队列/显存、错误率衡量，而非合成跑分。

## 上线前必做
1) 可信出站公网与来源审批UI：固定approved host+exact URL、代理端DNS公网pin/私网重绑定防护、端到端TLS、禁直连绕过、确定性source证据，严禁改系统Clash或把fake-IP当公网。
2) 主机统一队列：普通/native workflow全部共享同一个project/device预算；多独立DB/多进程/远程GPU使用中心队列与lease，已取消未知不得释放；真实暂停resume/retry/derive均atomic fence；运维卡片显示capacity等待非失败，日波次去重可恢复。
3) 原生候选/批准/发布独立KR，按运营时区并排显示；独立来源/版本/内容hash ledger，不把fixture/重复/已撤稿/无审核候选计入。源技术验收自动策略必须单独预批准；最终编辑确认与平台发布授权分别记录。
4) 内容预算与真实重试/故障停止，避免非授权付费、重复发布。此次无发布，任何平台效果单独得到明确授权并以真实帖子回执确认。

## Final regression and build receipt
Final 4-file regression: 106 passed, 1 failed (107 total); unchanged baseline 7c6de0e independently reproduces exact B1 expected report text mismatch (extra existing task-status summary line), no capacity failure; D2 73/73, D3 10/10, durable capacity 1/1, ordinary swarm 22/23 with documented baseline fail. Node and Web typecheck both exit0, production electron-vite build exit0. Runtime screenshots were captured from preceding branch build with same renderer code and actual persisted fixture, final build same UI. Synthetic fixture save is opt-in in new empty isolated QA profile, never production DB.
