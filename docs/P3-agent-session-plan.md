# P3.1 执行计划：Orca 式 Agent 会话（DSH 样板）

> 目标：把 tk-money 的 Agent 接入从「一次性 prompt → JSON」升级为「常驻会话 + 多轮 + 流式事件 + 权限审批 + 可恢复」。
> 参考：[Orca Agent 会话架构调研](./orca-agent-session-architecture.md)
> 范围：DSH（ACP 常驻进程）为样板；mcode/zcode 已按 P3.2 的「每消息一进程 + 会话 id 续接」适配器接入（2026-12-13）；Claude/Codex 后续按同样路径适配。
>
> **2026-12-13 更新（第一期落地后）**：下面写的接入方式有一部分已经变了，以 [Agent 会话层设计](./agent-session-rollout-design.md) §4.11 为准。mcode 不再走每消息一进程的适配器，改走 ACP 常驻驱动（和 DSH 同一个驱动，启动参数不同）；Codex 有自己的常驻驱动（`codex app-server`），不再计划按每轮一个进程适配；只有 zcode 还用 resume 型适配器。驱动统一经 `agent-session/driver-factory.ts` 分派，公共接口是 `AgentSessionHandle`。会话多了 `surface`（Bot 对话 / 面板）、按会话排队、增量合并落库和阶段通道，项目 Bot 的两次模型调用也走这套会话。

## 交付物

1. **会话内核**（utility）
   - `src/utility/runtime/dsh-acp-client.ts`：常驻 ACP 会话（initialize / session-new|resume / prompt / cancel / close）。文件名保留 `dsh`，实现是通用 ACP 客户端。
   - `src/utility/agent-session/cli-resume-session.ts`：resume 型适配器（zcode `--resume` / mcode `exec --session`），每条消息一个进程，事件只有 text / turn-end。
   - `src/utility/agent-session/session-manager.ts`：按 `project + role + runtime` 复用会话，空闲回收。
   - `src/utility/agent-session/service.ts`：权限挂起（`handlePermission`）与事件落库（`recordEvent`）合并在内，不再单拆 permission-broker / event-store 两个文件。
   - `src/utility/agent-session/session-handle.ts`：两种适配器的公共最小接口。
2. **持久化**
   - schema v10：`agent_sessions`、`agent_session_events`。
   - `native_session_id`（DSH sess / mcode mvs / zcode sess）、model、effort、status、last_active。
3. **IPC / preload**
   - `agent-session:open|send|answerPermission|close|list|events`
   - 事件推送：`event:agentSession`。
4. **渲染层**
   - 面板 `AgentSessionPanel`：消息流（text / reasoning / tool / permission / notice）+ 引擎选择器（DSH / ZCode / mcode）。
   - 权限卡：允许一次 / 始终允许 / 拒绝（仅 DSH 会产生权限请求）。
5. **测试**
   - 脚本化 ACP Agent（`dsh-session.test.ts`）：两轮 prompt 复用同一进程；工具事件；权限允许/拒绝；取消；恢复。
   - 脚本化 CLI（`cli-resume-session.test.ts`）：resume 参数按消息传递；失败状态抛错；缺会话 id 一次性告警。

## 验收

- 同一项目连续发两条消息，第二条复用同一 `sessionId`（DSH 不新建进程；zcode/mcode 带 `--resume`/`--session` 续接）。
- 工具调用以独立卡片出现，权限请求出现「允许/拒绝」，选择后 Agent 继续（DSH）。
- 关闭 app 重开，会话能 resume 并显示历史。
- 空闲 10 分钟回收（DSH 关进程；zcode/mcode 无进程，仅回收句柄），保留 session id。
- `pnpm typecheck` 与新增测试通过。

## 实测依据（2026-12-13，本机）

- `mcode exec --output-format json` 返回 `{"sessionId":"mvs_...","status":"succeeded","output":...}`；`--session mvs_...` 续接上下文验证通过。
- zcode CLI 0.18.4 `--help` 明确支持 `--resume <sess_...>` / `-c` / `--json` / `--attach`；headless `-p` 当前因本机未选模型报「Select a model before sending a message」——在 TUI `/model` 选择后即可用，适配器对该输出形状做了防御式解析。
- mcode 还提供 `mcode acp`（原生 ACP server over stdio），zcode 提供 `zcode app-server`（ZCode Protocol）：两者是比 resume 适配器更进一步的候选路径，留作后续增强。

## 不做（本阶段）

- TUI 注入（mcode/zcode 的终端交互形态）。
- mcode 原生 ACP server / zcode app-server 的流式接入（候选 P3.x 增强）。
- MCP / Skills 管理 UI。
- 多账号隔离。
- 跨重启进程保活（先做 resume，不做 reattach）。
