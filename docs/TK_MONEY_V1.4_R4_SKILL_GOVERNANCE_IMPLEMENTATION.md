# TK-Money V1.4 R4｜M2 技能治理实施记录（SK-01–SK-04）

**实施基线：** `7a6573b`　｜　**范围：** R4 第 20–22 章、M2 的 SK-01 至 SK-04　｜　**日期：** 2026-12-17

本轮按 R4 的优先顺序先落地 M2 技能治理：方法可以改变，执行契约、权限、预算和验收标准不变。该记录只声明确定性代码与本地自动化验证，不把 AT-31 至 AT-35 的真实模型配对试验算作通过。

## 01　逐项落地

| 编号 | 实施内容 | 证据 |
|---|---|---|
| SK-01 | `executor/skill-prompt.ts` 不再写“技能手册（必须遵守）”。先给候选摘要，只有任务显式选择的方法才附正文；平台、领域、角色或项目建议仅进入摘要候选。截断时写明已发送/总字符数、`nextOffset`、`sentHash`、未发送原因，并明确缺失条款不能当作已核实要求。受控工作区新增宿主只读工具 `skill_read`，按 skillId/offset/maxChars 续读可见文档，未知 id 返回 `SKILL_NOT_FOUND`。 | `skill-prompt.test.ts`、`r4-skill-governance.test.ts` 的 SK-01 用例；`promptReferences` 记录 `selectedBy`、`omissionReason`、`nextOffset` |
| SK-02 | 新增 `src/shared/skill-applicability.ts`，规划校验、候选排序与 Worker 装配共用同一解析：无账号可按公开方法指南参考（不授予任何账号、发布或花费权限）；有账号时按平台/阶段匹配并给出不匹配原因；未知或不适配的显式技能仍以 `SKILL_UNAVAILABLE` 返回可改选的修复建议。 | `plan-validation.ts`、`planner.ts`、`skill-prompt.ts`；SK-02 正反例 |
| SK-03 | 两篇领域正文迁入带版本的 `knowledge/domain-knowledge.json`（v2），由 `domain-catalog.ts` 读取；角色只影响候选排序，不再排除领域资料。Worker 不再把平台/领域/角色的默认技能整篇自动注入；规划索引增加候选排序、适用账号与不匹配原因。内置规则模板明确标注“模板假设”，无账号调研不会生成发布任务。 | `domain-catalog.ts`、`knowledge/domain-knowledge.json`；SK-03 与无账号模板用例 |
| SK-04 | 改写 `skills/stage-warmup.md`、`category-apparel-footwear.md`、`replication-fast-clone.md`、`export-jianying-draft.md`、`growth-analysis.md`：把固定时长、频次、必拍镜头、剪映双导出等改成待验证假设／可选方法，补反例与观察窗口；权限和验收仍由当前契约与宿主校验决定。 | `r4-skill-governance.test.ts` 的 SK-04 用语检查；技能加载回归 |

## 02　验证结果

- `pnpm run typecheck`：node 与 web 均通过。
- `pnpm test -- --reporter=dot`：**104 个测试文件通过，1024 项通过，1 项跳过，0 失败**（2026-12-17，最终运行）。
- 新增 `src/utility/__tests__/r4-skill-governance.test.ts`：**10 项通过**，覆盖共享适用性解析、无账号规划、候选摘要与显式正文、截断元数据、`readSkillChunk`、受控工作区 `skill_read` 正反例、版本化领域资料、无账号模板及手册用语。
- 更新受影响断言：`skill-prompt.test.ts`、`core-07-prompt-knowledge.test.ts`、`executor-and-versioning.test.ts`、`planner-v02-fixes.test.ts`（旧“必须遵守”与无账号一律拒绝的期望已按 R4 更新）。
- `pnpm run build`：首次被环境 `%TEMP%` 的 esbuild 清理 Access denied 阻断；将 TEMP/TMP 指向工作区 `.verify/tmp` 后主进程、preload、renderer 生产构建全部通过。
- 本轮无数据库迁移。

## 03　边界与未完成项

- **AT-31 至 AT-35 尚未执行真实模型配对实验。** 本轮只完成确定性实现和本地断言；不报告“方法可替换带来能力提升”。
- **SK-05、SK-06 未实施。** Manager 管理技能整包加载的逐条隔离、完整装配归因/采纳证据仍留给后续里程碑。
- `skill_read` 只在受控工作区动作循环中提供，一次性推理执行器不能续读；截断提示会如实写明缺失部分保持未知。
- 未改桌面 UI、未做真实 Runtime/桌面全流程/72 小时演练，也未作 R4 发布签收。

## 04　回退说明

本轮改动是代码、测试、Skill 手册与新增 `knowledge/domain-knowledge.json`，没有 schema 迁移和外部副作用。需要回退时停止新装配入口并撤销对应改动即可；旧任务仍使用原有 `execution` 回退映射，已保存记录的 `promptReferences` 不会因新代码重写。
