# OAW Pack R2 验收记录（2027-01-01）

工作树起点为 R0/R1 `9b3af94`，其父提交和本机已确认的 `origin/dev` 均为 `441ee94a5e52d0df706509518d6b4229fd7cfdc0`。范围仅 R2。此次核对使用本地远端跟踪引用，沿用 R0 已记录的远端核验。

## 执行和审查契约

- 宿主通过 `WorkflowHostDeps.packExecutionFor` 注入项目根、当前批准查询、版本化产物读取和隔离后端。宿主用 `bindPackTools` 试算并将精确 Pack 引用写入确认计划。既有 `getProjectWorkflowHost → WorkflowRunCoordinator.startRun → LangGraph → ExecutorRegistry → ReceiptStore` 负责运行登记、授权、推进、停止、重试和回执。确认 JSON 保存 Pack 引用，无数据库迁移。
- Pack manifest 可登记精确版本的纯工具或 validator，锁定程序字节和 schema，并绑定宿主管理的 runtime ID 及其构建摘要。装包与运行授权各自检查。调用前和收取结果前复核批准、授权和取消状态。现有内置 Kit 入口继续使用原登记与委派。外部 Pack 在产品目录仍显示为静态预检。
- 参数由 argv 数组按字面传递，运行时只可将它交给程序的参数入口，产物引用在字符串端口中传递。宿主核对项目、产物 ID、版本、schema、体积和原始摘要，从可信版本存储读字节，经 schema 检查后写入有界 stdin。参数和结果只跨越字节接口。Pack 文件沿用检查路径、硬链接、符号链接、替换和摘要的 R1 读取方式。工具没有可提交的宿主文件路径。输出由宿主从有界 stdout 解码，禁止重复和保留键，并核对 schema 和精确的标量端口集。
- Validator 声明被核验的 subject 产物输入。回执绑定 Pack、程序、runtime、stdin、stdout、schema、输入版本和 subject。宿主保留 `pass/fail/unknown` 原始判定，只有已登记执行器实际返回的 `pass` 才生成通过位。测试中 `unknown` 留在 `needs_review`。
- 后端负责在调度前建立存储、网络、进程、IPC 和环境隔离，强制 CPU、内存、scratch、进程数和输出上限，且在停止时证明资源已回收。宿主额外实施超时和输出检查。已确认停止的超时可以由调用者显式重试一次，复用原 operation key。停止未确认时后端实例被隔离，意图保持未决，通用对账回调无法放行。失败结果不会进图。
- Skill 查询返回精确批准的 Markdown、Pack 引用和原始 SHA-256。通用 reviewer 策略绑定项目角色、会话、runtime、端点、明确模型和候选摘要，检查实际模型回报，并能要求独立模型。通用 codec 绑定批准的 schema，仅支持严格 JSON 或解除完整 JSON 代码围栏，保留原文摘要、解析载荷摘要和修复证据。现有文章委派复用路由比对，继续执行既有格式和事实门禁。

## 运行证据

macOS x64，Node 24.24.0，pnpm 10.34.10。依赖从只读缓存复制到本工作树后，用 `pnpm install --offline --frozen-lockfile --ignore-scripts --store-dir "$PWD/.tmp-build/r2-store"` 安装。安装后删除该工作树的临时 store 副本以回收空间。

- `/usr/bin/sandbox-exec -p '(version 1) (deny default) (allow process-exec (literal "/usr/bin/true")) (allow file-read* (literal "/usr/bin/true") (subpath "/usr/lib"))' /usr/bin/true` 返回 `sandbox_apply: Operation not permitted`。未启用原生 CLI 后端。
- 合成 SQLite 项目 `p-demo` 的 `p-demo:generic-check:e87b86fc8390ad18` 实际运行了经固定字节审核、无导入、无内存、无循环的 WebAssembly 样例。样例只接收计数，验收执行了不同输入的分支。它通过实际 Workflow 宿主暂存输入和收取回执，隔离后端缺失、超界、超时与资源回收失败通过注入替身覆盖。这个样例只证明受限的 WebAssembly 函数执行及宿主收据链路。
- 合成运行批准者为测试夹具的 `operator`，条目为 `item`，步骤为 `check`，执行器为 `inspect@1.0.0`，输入是 `staged@1`。运行未挂载生产 Task，回执没有外部 effect ID。详细摘要见下表。

| 记录 | 值 |
|---|---|
| Pack manifest SHA-256 | `a22aa9929e8faab253c898024becb73a9f019b54f4db192b68190773b3fcb97b` |
| Pack content SHA-256 | `3dd7d13900deb7fc1e333d25d00f7d1c088dcfd75a0ed025f6bf4b48a9bf2b8a` |
| 输入产物 SHA-256 | `286ef99473842386e093b70e2cb43524734dcd35c826f5b736d6444f65ad4686` |
| 程序 SHA-256 | `b2bc5ee82e50847ab46b3531b6edf7465aedff2bd4a12de5b13c6062592a37f9` |
| stdin SHA-256 | `4270f9d9cefc281dbd01529fcde4cee3864f8d2287b73d62bbeb857ce0b91f1f` |
| stdout SHA-256 | `117367705c6e7ef5d779dd71de15a95ee62339e1ef635f08246f8e1ec99167e2` |
| 回执 operation key | `p-demo:isolated%3Ainspect%401.0.0:p-demo%3Ageneric-check%3Ae87b86fc8390ad18%2Fitem%2Fcheck:0b22d35fb692f04dc6fd531faa907345491ae31b70112b7d2fdc10fb9b54bb9d` |
| 输出产物 `p-demo:generic-check:e87b86fc8390ad18:item:status@1` | `fedce8e8af485c2586f54c43a9b656dc70b41eb9be8c64b69c98391847dd4baf` |
| 输出产物 `p-demo:generic-check:e87b86fc8390ad18:item:pass@1` | `b5bea41b6c623f7c09f1bf24dcae58ebab3c0cdd90ad966bc43a45b44867e12b` |

| 命令 | 结果 |
|---|---|
| `OAW_R2_TEST_EVIDENCE=1 pnpm test --maxWorkers=1 <pack-execution, pack-reviewer, project-pack-catalog, v15-04-confirmation, v15-04-receipts, v15-05b-run-records>` | 6 文件，107 通过。其中 43 项为新增 R2 专项。日志 `.tmp-build/r2-focused-retry.log` 包含完整命令和合成回执。 |
| `pnpm test --maxWorkers=1 <R0 的 18 个回归文件>` | 18 文件，170 通过、2 项真实来源探测跳过。日志 `.tmp-build/r2-final-golden.log` 包含完整命令。 |
| `pnpm run typecheck` | Node、Web 均通过。 |
| `pnpm run build` | main、preload、renderer 全部构建成功。Vite 报既有的 task-selection 混合导入提示。 |
| `git diff --check` 和 `git diff --cached --check` | 空白检查通过。 |

初次运行专项时测试夹具调用了错误的状态方法，随后修正了状态读取和预期状态名。首次组合回归遇到 `ENOSPC`。释放工作树内的缓存副本空间后分组复跑。全量测试和需要本地回环服务的桌面启动集成组未运行。

## 未验收

原生 CLI 沙箱及其文件、网络、进程、凭据和资源限制未在本机建立。生产装配没有注册 Pack 沙箱，缺失或不支持时返回 `PACK_SANDBOX_UNAVAILABLE`。无 shell 回退。跨平台文件读取仍依赖 R1 的受控项目根，未证明可抵抗对抗性宿主进程并发替换父目录。

外部 Pack agent dispatch 仍关闭。Skill、独立 reviewer 和 codec 提供宿主接入边界，尚无经本轮验证的受限 Pack 会话后端。格式解码返回回执所需的证据，现有文章回执走冻结的兼容路径。Pack 字节的历史归档、进程重启后继续外装 Pack 执行及回执账本持久化未在本轮实现。Workflow 运行的既有 SQLite 投影和确认可读。

未进行 Electron 桌面交互、真实模型调用、浏览器/真实来源采集、发布、知识同步、Windows 或 Linux 实机验证。文章迁移和外部效应 adapter 均属后续工作。
