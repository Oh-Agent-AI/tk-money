# AIE 旧驱动退役记录

本批从 `origin/dev` 的 `46e921f` 快进整合 `4285464`，接入已发布的 AIE 0.6.9。Codex 会话由 AIE 承载，源码边界检查覆盖旧 Codex 驱动及停用的 ZCode 逐消息驱动。

TK-Money 删除 `cli-resume-session.ts`、专用测试注入点和空的 resumable CLI 路由分类。ZCode 常驻会话继续使用 `ZCodeAppServerSession`，由它声明所需的会话选项。已有数据库、历史会话和验证记录格式保持兼容。

| 旧测试覆盖 | 本批保留的验证 |
| --- | --- |
| 逐消息启动 CLI、拼接 `--resume` 和解析最终 JSON | 归档旧命令约定。现行 ZCode 夹具验证原生会话创建、续接、流式输出和终态错误。 |
| Provider 环境与模型选择 | 保留 Provider 配置、宿主模型透传和适配器指纹测试。 |
| 无根取消能力 | 用最小会话替身验证服务返回 false，并确认原回合正常完成。 |
| Stop Run 进程回收 | 使用真实 ZCode App Server 夹具进程，模拟原生关闭未确认，验证宿主回收进程并确认退出。 |
| 临时/持久会话及能力声明 | 统一测试注入口，继续验证会话持久策略和未验证能力的状态。 |

DSH、Kimi、Antigravity 和 MiniMax Code 的默认生产分流仍需逐项验收。模型发现和一次性执行继续引用宿主 ACP 客户端。ZCode 常驻 App Server 的 AIE 适配仍待实施。对应入口完成迁移和验收后才能删除相关代码。
