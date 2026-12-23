# TK-Money DSH 运行时瘦身核心说明（V1.0）

## 核心话

**内置 DSH 不是独立产品发行物，而是 TK-Money ADE 内部的项目管理 Bot 无头引擎；它的产品躯壳、界面与经营能力都属于 ADE 主体。因此 DSH 包只保留引擎启动、会话/回合、模型调用、必要工具适配与传输协议的最小真实加载闭包，桌面 UI、实验功能、文档预览、办公转换、独立客户端能力原则上全部移出发行包。Node 运行时同样由 TK-Money 统一提供，DSH 不再单独携带第二份。裁剪必须以真实启动、真实调用和进程生命周期回归为准；宿主与 DSH 的依赖只有在版本、ABI 和进程边界完全一致时才允许共享。当前实测只有 `zod` 重复，但宿主是 3.25.76、DSH 是 4.6.6，不能合并。**

## 架构边界

| 归属 | 应承载的内容 |
|---|---|
| **TK-Money ADE 主体** | 项目群与私聊 UI、任务看板、成员资料、项目设置、权限/预算/审批、项目目录、记忆与业务事实、浏览器与素材、会话展示、经营证据 |
| **内置 DSH（headless engine）** | 引擎进程启动与退出、最小会话/回合执行、模型 Provider 调用、必要 MCP/工具传输、结果回传与错误语义 |
| **明确移出 DSH 发行包** | 桌面/客户端 UI、实验检查器、文档预览与办公转换、独立连接器界面、语音/媒体等未被 ADE 当前路径启用的可选能力 |
| **能力共享方式** | 由 ADE 通过既有 IPC / MCP / Runtime 适配器提供，不靠 DSH 携带第二套 UI、项目目录、权限或记忆实现 |

“有价值的依赖归 ADE”指产品能力由 ADE 统一实现和复用；不表示子进程可以直接 import renderer 模块，也不表示不同版本的 npm 包可以强行合并。

## Node 运行时收口

目标：**TK-Money 只携带一份受控 Node，DSH 不再拥有自己的 `dsh-runtime/node` 副本。**

当前实测约束：

- Electron `35.7.5` 内置 Node 为 `22.16.0`；现有 `ELECTRON_RUN_AS_NODE=1` 机制可以把它当 Node 子进程使用。
- DSH `0.3.0-rc.3` 声明 `engines.node = ^24.22.3 || >=26.13.1`，因此当前不能直接删除独立 Node 后改跑 Electron 22.16.0。
- 现有 DSH manifest 与校验要求 `nodeExecutable` 位于 runtime 根目录内；收口时需要改为由宿主注入统一 Node，并在启动前核验实际版本与 ABI，而不是继续校验一份 DSH 私有副本。

两条合规实现路径：

1. **优先：升级 Electron 到满足 DSH Node 范围的版本**，DSH 直接使用 `process.execPath + ELECTRON_RUN_AS_NODE=1`，安装包不再携带独立 Node。升级后必须回归 `node:sqlite`、`node-pty`、媒体/语音原生模块和进程树退出。
2. **过渡：TK-Money 统一携带一份 Node 24.22.3**，位置提升到宿主共享运行时，供 DSH 及其他需要 Node 24 的本地子进程共同使用；DSH 目录内不再复制 `node`。这不是保留两份 Node，而是全应用只保留一份。

## 当前实测基线

当前包 `TK-Money-ADE-0.1.0-darwin-x64`（HEAD `c426c8c`）：

| 组成 | 大小 | 说明 |
|---|---:|---|
| 解压后的 `.app` | 约 1.2G | 完整发行目录 |
| `Contents/Resources/dsh-runtime` | 869M | 内置 DSH 与独立 Node 24 |
| └ `dsh-runtime/node_modules` | 748M | DSH 完整传递依赖树 |
| └ `dsh-runtime/node` | 120M | 独立 Node 24 可执行文件 |
| `Contents/Frameworks` | 250M | Electron / Chromium 框架 |
| `Contents/Resources/app` | 66M | 宿主构建产物与生产依赖 |
| ZIP | 407M | 压缩交付包 |
| DMG | 580M | 压缩交付包 |

## 体积目标（预算，非已验收结果）

当前 ZIP 中各组件的实测压缩体积：Electron Frameworks 约 106MiB，DSH runtime 约 242MiB，宿主 app 约 10MiB，签名约 3MiB。其中独立 Node 约 39MiB，LibreOffice kit 约 67MiB，LibreOffice/检查器/文档预览/primitives/sherpa-onnx 与 `lucide-react` 等第一批对象合计可形成百 MiB 级压缩空间。

| 阶段 | 解压后 `.app` 目标 | ZIP 目标 | 口径 |
|---|---:|---:|---|
| 第一批明显裁剪后 | 约 600–700MiB | 约 230–280MiB | 移除已证实不需要的 UI/实验/办公/语音组件、前端重复依赖，并收口唯一 Node |
| 无头引擎理想态 | 约 400–550MiB | 约 150–220MiB | Electron 约 250MiB + 精简宿主 + DSH 最小引擎闭包，不携带第二份 Node |

当前 Electron 固定占约 250MiB 解压体积、约 106MiB ZIP，因此 ZIP 低于约 110MiB 需要更换 Electron/系统 WebView 等架构方案，不属于本轮 DSH 瘦身。若暂时不能升级 Electron 而保留一份共享 Node 24，则上述目标需加回约 120MiB 解压体积、约 39MiB ZIP。DMG 以最终实测为准，不用 ZIP 比例直接承诺。

## 第一批高价值裁剪对象

| 对象 | 大小 | 裁剪前提 |
|---|---:|---|
| `@deepseek-ai/libreoffice-kit-darwin-x64` | 163M | 证明 DSH 入口与 TK-Money 实际场景不加载文档转换组件 |
| `dsh-experimental-inspector` | 29M | 证明启动与工具调用不依赖实验检查器 |
| `dsh-client-ui-sidebar-documentpreview` | 24M | 宿主不嵌入该 UI，且 DSH 不静态加载它 |
| `dsh-client-ui-primitives` | 20M | 同上 |
| `sherpa-onnx-darwin-x64` | 36M | 语音场景未启用且不是 DSH 启动硬依赖 |
| `dsh-experimental-*` 其他组件 | 约 20M+ | 按真实 import / spawn 证据逐项决定 |

这些对象合计已超过 250M，且主要集中在可选功能、实验 UI 和平台二进制。先做加载证据，再做删除，不凭包名猜测。

## 宿主与 DSH 是否真的存在可共用依赖

实测 `Contents/Resources/app/node_modules` 只有四个包：

| 包 | 宿主版本 | DSH 是否重复 | 处理建议 |
|---|---|---|---|
| `lucide-react` 42M | 0.475.0 | 无 | renderer 已由 Vite 打包，应从生产运行时闭包移除 |
| `zustand` 268K | 5.1.0 | 无 | 同上 |
| `playwright-core` 11M | 1.59.1 | 无 | 核对宿主浏览器能力是否需要真实 Node 模块 |
| `zod` 5M | 3.25.76 | 有，DSH 为 4.6.6、约 8.1M | **主版本不同，禁止合并或共享目录** |

因此，“有些 node 依赖可以共用”在当前包里的结论是：

1. 真正重复的顶层包只有 `zod`，但版本不兼容，不能去重。
2. `lucide-react`、`zustand` 属于 renderer 构建依赖，不应再次复制到运行时，这是比“共享”更直接的瘦身。
3. `playwright-core` 需要按主进程真实加载路径核对，不能因为浏览器功能存在就默认保留。
4. DSH 与宿主运行在不同进程和生命周期中，不能为了省空间共享可变安装目录或运行时状态。

## 与 ADE 的接线与适配边界

现有链路已经是 `AgentSessionService → DshAcpSession → DSH --profile acp`，瘦身不应另建第二套业务通道。DSH Headless Core 若保持以下契约，ADE 业务层无需重写：

- ACP over stdio：`initialize`、`session/new`、`session/resume`、`session/prompt`、`session/update`、`session/cancel`、`session/request_permission`。
- 会话与续接：原生 sessionId、`DSH_HOME` / `DSH_AGENTS_HOME`、配置与模型选项、持久化语义不变。
- ADE 工具挂载：继续接受宿主签发的 `mcpServers`，并在 new/resume 都应用；只有真实握手成功才能报 `hostMcpStatus=ready`。
- 生命周期与结算：权限请求、取消根回合、进程树退出、未知费用/结果不伪造成功。

真正需要适配的是：

1. `dsh-runtime.ts` 当前要求 `nodeExecutable` 位于 DSH 根目录内；改为宿主注入统一 Node，并核验实际 Node 版本与 ABI。
2. 包内容变化后，Runtime 指纹、适配器验证记录与能力护照必须重新验证，不能沿用旧 `verified`。
3. 若 Headless Core 改变了 ACP 方法、MCP schema、原生会话存储或权限事件，才需要在现有 `DshAcpSession` 中做协议适配；不得绕过现有授权与结算层。
4. 如果裁剪连 DSH 内置文件/终端工具也移除，需先确认 ADE 是否通过 MCP 补齐；否则保留相应引擎模块。

## 推荐实施顺序

1. **建立加载证据**：记录 DSH 启动、真实短回合、工具调用、关闭和进程退出时的模块加载与二进制调用；区分静态 import、动态 import、可选平台和子进程执行。
2. **先做宿主闭包清理**：移除已由 renderer bundle 携带的纯前端依赖，重新验证构建与桌面启动。
3. **生成独立瘦身暂存件**：不直接改 `resources/dsh-runtime` 原件；从 staging 脚本生成 lite runtime，保留原始 runtime 作为回退。
4. **逐项裁剪高价值对象**：先平台二进制和实验 UI，再普通 JS 包；每一步都重跑真实 DSH 启动与授权路径。
5. **收口唯一 Node 运行时**：优先通过 Electron 升级让 DSH 复用宿主 Node；过渡期最多只保留 TK-Money 统一的一份 Node 24，DSH 不再携带自己的 120M 副本。
6. **验收发行物**：全量回归、真实 Runtime 握手、进程退出、核心群聊/会话/任务场景、打包后独立数据目录冒烟，并记录裁剪前后体积。

## 验收口径

- 以**裁剪后的真实 `.app`** 为准，同时记录 ZIP / DMG 大小，不用目录估算代替实测。
- 所有被裁剪项必须有“不加载或不被当前产品路径调用”的证据；未知依赖保持保留。
- DSH 启动、回合、工具、关闭与宿主授权门禁行为不得改变。
- 宿主与 DSH 的 `zod` 主版本不同，继续隔离安装。
- 失败即回退到原始 runtime，不发行半成品。
