# DSH Model Capability Configuration / 验收（2026-12-31）

## 范围

- 设置 → 密钥 → DeepSeek API Base URL → 内置 DSH 模型能力。可配置多个实际 API 模型 ID、逐模型 contextWindow、默认 maxTokens、压缩 headroomTokens、thresholdRatio，以及 ACP 默认模型。
- 当前适配的是随 Oh Agent Work 分发的 DSH 0.3.0-rc.3 的 `deepseek-official` Messages API-key 路由。它允许该端点提供 Qwen 等第三方模型，不是假定此端点实际是 DeepSeek。暂不增加第二套 LLM 引擎或多端点凭据管理。
- 新增行提供 256K/8K 示例模板；参数需依据部署实际能力确认，不声称自动探测。模型配置为空时使用原生目录和默认行为。外置 DSH 自己管理配置。
- 对 Strata（本次实际运行模型）：
  - Base URL: `http://192.168.3.2:8080`（同机用 `http://127.0.0.1:8080`，不是 `/v1`）
  - model: `qwen4-35b-a3b-compact`
  - contextWindow: 262144
  - maxTokens: 8192（适配器每请求默认输出预算，不是任务级绝对限额）
  - headroomTokens: 16384
  - thresholdRatio: 0.8（DSH 还会根据输出和预留约束压力门槛）
  - 高风险/长任务需根据实际部署调节。切换模型配置后结束运行中的任务并重启应用；既有会话不会被悄悄改写。

## 接线

Renderer / preload / Main IPC → 原有 safeStorage 仍仅管理 API Key 与 Base URL。Main 独立生成不含密钥的原生 Cordis JSON patch：`ade-data/dsh/oh-agent-model-capabilities.json`，不覆盖用户 DSH 的 home/profile patch，不修改供应商包。固定 `--patch` 参数随内置 DSH ResolvedCommand 流入 AIE 和直接 ACP/model probe。

配置支持严格校验与原子落盘。重复 ID、非法地址、错误预算、压缩空间不足及非本系统生成结构被拒绝。模型列表与就绪缓存包含配置修订指纹；旧缓存不应跨配置使用。API 地址与保存的模型目录必须匹配，不把旧地址的凭据注入新目录。恢复官方会清空自定义配置。

## 验收

- 6 个专项文件，94 通过 / 2 跳过（既有真实 AIE 环境条件）；Node/Web TypeScript 通过；Electron 生产构建通过。
- 真机实际打开 Electron 设置页：新增并保存 4090 配置、关闭并再次打开、IPC 拒绝非法预算、恢复官方，均通过。脚本 `scripts/dsh-model-capabilities-ui.mjs` 使用新临时 profile。
- Windows RTX4090，真实官方 DSH 0.3.0-rc.3 + Node 24.22.3 + 本地 Strata Qwen：ACP `usage_update.size=262144`；真实 Messages HTTP 请求 `max_tokens=8192`、状态 200、回复 CAPABILITY_OK；同一个生产 launch descriptor 再通过锁定的 AIE 0.7.9 实际发出模型请求，模型和 max_tokens 正确、200、end_turn。
- 原生 `--dump-config` 实际解析了逐模型 0.8 / 16384 压缩策略。未制造 200K+ 的长对话，因此**没有声称真正触发过压缩或完成超长会话压力测试**。
- 真机脚本默认跳过。设置 `ADE_DSH_CAPABILITY_LIVE=1`、已锁定 DSH runtime/Node 路径、全新隔离数据目录及进程级测试密钥环境变量后可复验；可选 `ADE_DSH_CAPABILITY_REQUIRE_AIE=1` 要求验证锁定 AIE。仅访问本机 8080，记录模型名、请求预算、HTTP 状态与非敏感回执。不得把 API key 放入代码、命令输出或截图。
- 不改运行中的正式程序、现有模型启动配置或外部 DSH，不推送、不合并 dev。
