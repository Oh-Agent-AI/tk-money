# P0-2 组织复盘到规则沉淀 — Terminal Feedback
基线 a09e7afbfeca1982e88733806fe96343f1f19cb0（ABCD + Discourse integration），独立分支 feat/learning-feedback-20261231。仅本地，未推送、未合并、未修改用户规则或运行中的服务。

## 为什么不是第二套记忆
原生 Organization Learning 已有 TeamDigest memory_candidate、host facts / model inferences、source ref 内容令牌、项目级政策与批准 revision/inputHash、去重/墓碑/频次、retro + project_memory 晋升、技能与回归治理 Task、撤回。已有 E7 任务与 Run 完成同步，但普通成功无宿主失败证据时明确跳过，直接 reviewTask 签收亦无自动学习入口。本次仅扩展原链路；没有新的数据库/任务系统、模型调用、生产规则自动写入或私人聊天采集。借鉴 brainmaxxing reflect/ruminate/meditate 的复盘→证据→可复用行为，但稳定防错来自规则/test/lint，不来自模型自信解释。

## 新的终态事实门
- Host transitionTask 与 direct reviewTask acceptance 均触发同一 collectTerminalLearningOnTaskClosure；保留原 member work / E7 / 手工 collect 入口，复用版本哈希幂等，重复触发无新增候选。候选事务失败只记录安全审计，显式重采集可重试，任务不回滚。
- 同项目、不受限任务，最新真实 Run 必须归属相同任务并有有效结束时间，状态匹配 Task 的终态。成功必须 done+succeeded、无 unresolved stop block，并且真实当前目标/Run artifact 归属于项目/任务/run、verified、有效版本/hash。只验证路径位于该项目资产根、非空正规文件、2MB 以内、真实 SHA256；不将文件正文写入学习候选。不满足证据直接跳过；旧版失败抽取保持原行为，无真实 Run 的旧问题不会伪装成终态 receipt。
- 持久化复用已有 LearningCandidateMeta 的可选 terminalFeedback：sourceRunId/outcome/finishedAt/stopBlocked、phenomenon、rootCause + status（未核实或不适用）、proposedFix、verification、suggestedRule、ruleKind、riskScope=project、evidence artifactId/version/sha256。结构字段进入审核面板；既有 digest sourceRefs/内容令牌继续做跨项目权限、版本和批准哈希检查。
- Soft knowledge：已核实成功结果不等于已知因果，建议保留可复验交付；必须人类批准才经既有 retro/project_memory 路径召回。候选或晋升记忆再次读取时校验终态最新 Run 和实际文件哈希；丢失、篡改、source version、重跑或 policy/权限变化阻断召回，而不是删除旧审批。
- Hard guard：只有现有宿主失败+最新失败 Run 匹配明确候选模式时提出 regression_check。即便审批通过只建立现有治理 Task 与提案文档，不晋升项目记忆，也不自动召回为有效规则；需要独立验证与代码审查方可实施。规则/验收目标均标为提案；不能称已修复或已证明根因。
- 五类 synthetic 失败例：180s deadline 未贯通→传递剩余预算；空截图→非空及可视验收；未知/失败回执→只对账不重发；无证据金额→未知非零，幂等账本；并发上限→原子领取/重启验证。这是确定性的提案分类，不是对所有运行事件的自动诊断，不启用规则。

## 验收实际结果
BEAR4090 Node 22.18.0，无 AGY/Codex 本机 CLI PATH，直接在独立 clone 开发。锁文件及 package.json SHA 与已有 26d6d0b checkout 逐一吻合，使用现有依赖 junction，不安装或改动依赖。4 个目标文件 41/41 pass（organization-learning 18; E7 12; board-and-lifecycle 9; renderer learning-candidate-helpers 2），单 worker 30s/test。新 7 用例：真实 reviewTask 验收→proposed→人工批准→召回、重复及重启→同 ID、文件字节变动不改 DB 也立即停止召回；跨项目、未审/缺失/篡改回执被拒；五种 synthetic 失败均通过真实 transitionTask 自动采集一次，手工重采集复用 ID，批准只创建治理 Task，无 memoryId/有效召回。旧 E7 unknown receipts、扣费和旧审批等全过。Node/web TypeScript exit 0。UI 新增字段类型检查通过，但未做真实桌面视觉验收，不声称完成全套回归，也未调用或测试任何真实生产业务。

## 后续取舍
高量项目的学习候选可能触发已有频次上限（不绕过），更多候选经显式后续扫描。大型资产不做在线全量重哈希；应先由宿主生成小型可信签收报告，以安全受限的标准证据验收，不把大文件判作成功原因。失败原因非因果证明：只有后续独立复现、修复和回归证据，才能经管理员审核、D5 task + code review 实现 hard guard。归纳跨任务重复相同规则可再延续现有去重，而不是无界新记忆。