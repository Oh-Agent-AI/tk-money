# Worker 工程技能（Package C）

三个可选方法随现有 Worker 目录加载，当前版本均为 `1.0.0`。空的 `platforms` 和 `stages` 允许有账号或无账号的工程任务参考。方法正文变更时更新对应的 `version`，计划仍用稳定的 Skill ID 选择方法。

| Skill ID | 交付 |
| --- | --- |
| `engineering-architecture-review` | 带源码和运行证据的架构调查；有授权且实际独立分派时附评审引用。 |
| `engineering-surface-verification` | 真实用户入口的逐场景结果、回执和清理状态。 |
| `engineering-overnight-handoff` | 当前负责人、可查回执以及续跑和停止条件。 |

## 实际调用路径

1. 在项目的 Manager 聊天中提出具体任务和验收条件，例如「调查当前版本的交付链路，计划中将 `engineering-architecture-review` 写入该 Worker 任务的 `skills`，交付附源码位置和实际检查回执」。也可在应用的技能目录中查找 ID。
2. Manager 的 `propose_plan` 将方法 ID 交给宿主。宿主以当前技能目录校验，沿既有计划确认和任务执行流程传给 Worker。项目已有 `businessProfile.skillIds` 也可用作候选来源。项目推荐和计划显式选用可分别在 Worker 方法引用记录中核对。
3. Worker 收到已选方法的正文或片段。执行器提供 `skill_read` 时，可按需读取本任务可见的方法，例如 `{"skillId":"engineering-surface-verification","offset":0,"maxChars":4000}`，如有后续片段则用返回的 `nextOffset`。运行的 `promptReferences` 记录索引与正文发送状态；实际读取看 `skill_read` 回执或工作区审计记录。
4. 跨夜交接写入既有任务交付。若需要定时检查，由有权限的操作者使用已有 Scheduler，核对 schedule ID、下一次触发时间和可用的检查回执。验证任务实际启动或完成时，查看对应的任务运行或交付回执。

## 灵感来源

方法正文为独立编写。上游仅作为设计灵感，未复制代码或正文，无复制材料需要附带许可声明。

- 架构调查与批判性评审。[poteto/how](https://github.com/poteto/how)
- 工程验证与跨夜交接。上游参考提交为 `af458a9b16b38f5777f6961c27cd628910380dfa`。[Cursor pstack](https://github.com/cursor/plugins/tree/af458a9b16b38f5777f6961c27cd628910380dfa/pstack)
