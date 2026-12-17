# ZCode Browser Use 上游切片

- 上游仓库：<https://github.com/zai-org/ZCode>
- 固定提交：`82a618d43999f50b22115cfba5d602ec2c6b9e8b`（V4.2.0，2026-12-07）
- 许可证：Apache-2.0；上游 LICENSE 的版权行为 `Copyright 2026 Z.AI Co., Ltd`
- 依赖：`playwright-core@1.59.1` 在根 `package.json` / `pnpm-lock.yaml` 固定为精确版本。
- 本项目另有根目录 Apache-2.0 `LICENSE`。本目录中的适配文件仅保留必要版权与来源声明；完整上游 `THIRD-PARTY-NOTICES.md` 未纳入本切片，发布前仍需按实际打包内容完成第三方声明归档。

## 文件映射与改动

| 本目录文件 | 上游文件（`packages/desktop/src/main/browserView/`） | 改动 |
|---|---|---|
| `browserCommandTypes.ts` | `browserCommandTypes.ts` | 仅增加来源与修改声明 |
| `browserCommandInput.ts` | `browserCommandInput.ts` | 改为本地类型导入；移除未使用的 `resolveRefCenter` 及其对 `browserCommandScripts` 的依赖 |
| `browserVirtualClipboard.ts` | `browserVirtualClipboard.ts` | 仅增加来源与修改声明 |
| `browserVirtualClipboardPageScript.ts` | `browserVirtualClipboardPageScript.ts` | 仅增加来源与修改声明 |
| `playwrightInjectedScriptSource.ts` | `playwrightInjectedScriptSource.ts` | 仅增加来源与修改声明；仍从已安装的 `playwright-core@1.59.1` 读取生成脚本文本 |
| `browserPlaywrightDomSnapshot.ts` | `browserPlaywrightDomSnapshot.ts` | 增加 `captureDetailed()` / `captureBrowserDomSnapshotDetailed()`，返回带 `[ref=eN]` 的根 frame 快照；该入口不展开 iframe |
| `browserPlaywrightLocatorExecutor.ts` | `browserPlaywrightLocatorExecutor.ts` | 改为本地类型/日志；复用快照的隔离世界名称，使 `aria-ref` 仅对最近一次快照有效；对隐藏视图增加 rAF 超时回退；`toReversed()` 改为兼容当前 TS lib 的写法 |
| `types.ts`、`logger.ts` | 无直接对应文件 | 仅保留所移植代码需要的窄类型和空操作日志，不引入 `@zcode/shared` 或 ZCode logger |

未复制的上游模块包括 `browserGuestManager.ts`、`facade.ts`、`browserPlaywrightExecutor.ts`、Browser SDK、`node-repl-host`、manifest、Chrome Extension / Headless 后端。

## 宿主边界

- 模型不接触 `ControlledView`、原始 CDP、Playwright selector 或 `BrowserPlaywrightLocatorAction`。模型只收到宿主生成的一次性不透明 ref；动作由宿主构造为 `click`、`fill` 或 `waitFor`。
- `executeSemanticLocatorAction()` 在运行时拒绝其他操作、非 `aria-ref=eN` 的 selector，以及非 `visible/hidden` 的 wait 条件。上游代码中仍保留的其他 action 分支不是模型入口，但后续可以继续裁剪。
- 快照只含主 frame；遇到 iframe 时返回 `iframesOmitted` 并标记 `truncated`，不会静默读取或操作子 frame。
- 如果隔离隐藏宿主窗口不可用，需要真实指针坐标的 `click` 会拒绝；只读的旧文本/语义快照、DOM `fill` 与 `wait` 不依赖该窗口。
