# AIE 0.6.10 候选锁与验证状态保留记录

记录日期：2026-12-28。用户要求「0.6.10 锁的验证状态先保留」后的落盘状态说明。

## 状态摘要

- AIE 源码分支 `feat/acp-runtime-model-discovery` 提交 `d3106c93b55e224705982324162b0eb5ffb87732`（`feat(acp): discover native models through the sidecar`，基于 `v0.6.9` `9d081fb`，`ts/package.json` 版本 `0.6.10`）**已推送到 GitHub**，但 **`0.6.10` 尚未打 tag、未发布 Github Release**（当前 Latest Release 仍是 `v0.6.9`）。因此 `0.6.10` 宿主锁仅作为本地候选验证状态保留，**未作为正式锁提交**。
- AIE 0.6.10 本地确定性构建产物：`agent-interaction-ts-0.6.10.cjs`，SHA-256 `3824cdb23c7626e14461ec94d04c0849094b201f896dc56d754272cff8bc35e4`，大小 `1073827` 字节；schema 与 `0.6.6`–`0.6.9` 相同（`31966eb6...`）。
- 候选锁（未提交）位于容器 `/workspace/tk-money-acp-candidate/packaging/agent-interaction-lock.json`（detached HEAD `3979776`，工作区仅此一处未提交修改），锁文件 SHA-256 `93f675df65a678ff0517da4c259fe72fb197afadd99c029782a53a342ea1b1aa`，`sourceCommit` = `d3106c93b55e224705982324162b0eb5ffb87732`，`version/coreVersion/adapterVersion` = `0.6.10`，入口哈希与构建产物一致。
- 容器验证证据（保留在容器 `/workspace/shared/aie-0.6.10-candidate-d3106c9/` 快照目录，含 `README.txt` 与 `SHA256SUMS`）：
  - AIE 全量 `aie-acp-verified.log`：50 个测试文件 / 278 测试全过（07:55；此前 07:48 中间日志里 `models: false` 描述符断言失败已在 `d3106c9` 中修正）。
  - 宿主候选验证 `tk-acp-candidate-final.log`（1 文件 10 测试过）、`tk-acp-final.log`（4 文件 57 测试过）、`tk-acp-build.log`（构建成功）、`tk-acp-final-type.log`/`tk-acp-web.log`（空输出 = 无类型错误）。
  - 候选 worktree 暂存资源 `/workspace/tk-money-acp-candidate/resources/agent-interaction` 为 `0.6.10`。
- 相关宿主分支：`feat/aie-acp-production-routes`（容器 `/workspace/tk-money-retirement`，HEAD `39797767e449a52eadcbfab79adc452cad27a73d`，在 `ab4f868` 之上 2 个提交：`a9868a7` 默认 ACP 会话走 AIE 并路由 headless prompts、`3979776` ACP 启动预算与模型发现回退），尚未推送到 GitHub；其提交已同步保留到本仓库本地引用 `refs/remotes/container/feat-aie-acp-production-routes`。
- 容器 `/workspace/tk-money-latest` 中的两份未跟踪 spec 已处理：`TK_MONEY_V1.5_AIE_MIGRATION_AND_LEGACY_RETIREMENT_SPEC_V1.0.md`（与本地已提交的 `0abf2e2` 版本 SHA 一致 `97d1f340...`）与 `TK_MONEY_V1.5_MEMBER_WORKSPACE_AND_CEO_INTERVENTION_SPEC_V1.0.md`（SHA `b75a75cd...`）现已随本提交保留在本地分支 docs 中。

## 完整候选锁 JSON（可逐字节还原）

```json
{
  "lockVersion": 1,
  "protocolVersion": "agent-interaction/v1",
  "implementation": "agent-interaction-ts",
  "version": "0.6.10",
  "coreVersion": "0.6.10",
  "adapterVersion": "0.6.10",
  "repository": "https://github.com/Oh-Agent-AI/agent-interaction-engine",
  "sourceCommit": "d3106c93b55e224705982324162b0eb5ffb87732",
  "entryFile": "agent-interaction-ts-0.6.10.cjs",
  "schemaFile": "protocol-v1.schema.json",
  "artifacts": {
    "agent-interaction-ts-0.6.10.cjs": {
      "sha256": "3824cdb23c7626e14461ec94d04c0849094b201f896dc56d754272cff8bc35e4",
      "sizeBytes": 1073827,
      "mode": "0755"
    },
    "protocol-v1.schema.json": {
      "sha256": "31966eb6419f958e7346c41e3d23136a7034a3efd52a022cabd1711e5337c57f",
      "sizeBytes": 30597,
      "mode": "0644"
    },
    "THIRD_PARTY_NOTICES": {
      "sha256": "70b6f8f6da3aa835bccc3f98cf7ddb58934d09f4594686a63f94c182082a0e67",
      "sizeBytes": 2908,
      "mode": "0644"
    },
    "Orca-LICENSE": {
      "sha256": "ff1b611f80580d49f4b97e93a97b24eb050b0671b26b8afe16341fab699112f3",
      "sizeBytes": 1070,
      "mode": "0644"
    }
  }
}
```
