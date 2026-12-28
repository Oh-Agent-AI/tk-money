# 全量回归提速：媒体测试串行隔离 + 主套件并行化验证记录

> 日期：2026-12-28  
> 背景与问题：近期全量 `pnpm test` 墙钟耗时约 27–28 分钟，需判断“是否删测试”或找到真正的瓶颈。  
> 原则：不为了凑速度删测试断言；保留媒体测试（含 ffmpeg/libx264）原有的串行保护，只让不需要串行的其余测试并行跑。

## 1. 实测数据定位根因（未删测试前的分析）

### 1.1 测试数量增长约 1%，墙钟却涨了约 40%

解析本机保留的历次全量日志：

| 运行日志 | 通过文件数（总文件数） | 通过测试数 | 总墙钟 | 测试体耗时合计 | 模块加载（collect）合计 |
|---|---|---|---|---|---|
| `/tmp/tk-ai-full-test-clean.log`（早基线） | 424 (428) | 4358 | **1162.0s（19.4 分钟）** | 770.6s | 239.3s |
| `/tmp/tk-aie-full-test.log` | 427 (433) | 4377 | 1675.8s（27.9 分钟） | 1090.9s | 364.4s |
| `/tmp/tk-aie-t2c-full-test.log` | 427 (434) | 4381 | 1622.2s（27.0 分钟） | 1060.6s | 350.4s |
| `/tmp/tk-aie-recovery-full-test2.log`（本轮修复后全绿串行基线） | 429 (436) | 4392 | **1644.1s（27.4 分钟）** | 1105.6s | 338.8s |

- 文件数仅 +1.4%、测试数仅 +0.7%，但测试体总耗时从 771s 升到 1061～1106s（+38～43%）。
- 逐文件对比涨幅前 25 名，绝大多数测试数完全不变（如 `15->15`、`73->73`），耗时普遍从 5–14s 升到 8–21s（整体慢 30–60%）。
- 机器硬件为 **6 物理核 / 12 逻辑核**，分析时系统 load average 在 **11～17.8**（外部并行进程也在占用 CPU/IO）。系统繁忙时同批测试整体变慢。

### 1.2 直接瓶颈是 `fileParallelism: false` 全局一刀切串行

- 原 `vitest.config.ts` 设 `fileParallelism: false`，注释原因仅为“少数调 ffmpeg/libx264 的套件并行时 x264 抢不到线程偶发失败”。实测每次只有一个 worker（`node (vitest 1)`）按顺序跑完所有文件；总墙钟 ≈ 测试体总时长（~1090s）+ 模块加载总时长（~350s）+ 进程准备（~50s）全部串行叠加。
- 逐文件统计分类占比（基于 `/tmp/tk-aie-recovery-full-test.log` 428 个通过文件）：

| 类别 | 文件数 | 测试数 | 测试体耗时合计 | 占测试体总耗时 |
|---|---|---|---|---|
| 全部 | 428 | 4393 | 1090s | 100% |
| 提到 `ffmpeg`/`ffprobe`/`libx264` 的文件（其中真正 exec ffmpeg 的只有 8 个） | 12 | — | **53.8s** | ~4.9% |
| `db-migration-*` 迁移测试 | 34 | 57 | **89.4s** | 8.2% |
| 前端 `src/renderer/**` 测试 | 82 | 704 | **4.1s** | 0.4% |
| 本轮 T1/T2-c 新增的 AIE 测试文件 | 5 | — | **~5.5s** | ~0.5% |

### 1.3 为什么不靠删测试提速

- 退役 legacy 驱动专属测试（`codex-app-server-session` 7.2s、`codex-schema-compatibility` 4.1s、`engine-failure-drivers` 4.1s、`cli-resume-session` 1.1s、`p5-driver-stop-verdict` 0.02s）**全部加起来只有 16.6 秒（占总时长 <1%）**，属于 T4 架构收尾动作，对提速毫无实质帮助。
- 大量迁移/权限/幂等测试刚在同一轮帮我们抓出了 `268779b` 漏改 40+ 处 schema 断言的问题，删它们会直接降低抓 bug 能力。

## 2. 本次实施的并行化方案

1. **`scripts/serial-test-files.mjs`**：单一事实来源，串行名单共 **13 个文件**（12 个提到 `ffmpeg`/`ffprobe`/`libx264` 的文件——含 8 个真启动 ffmpeg 的文件 + 4 个仅字符串提及的文件——加上修改全局 `process.env.PATH` 并起大量 CLI 探针进程的 `runtime-cli-lifecycle.test.ts`）。
2. **`scripts/check-parallel-test-split.mjs`**：每次 `pnpm test` 前自动检查：
   - 全仓任何内容匹配 `ffmpeg|ffprobe|libx264`（忽略大小写）的 `*.test.ts` 文件都必须在串行名单中，否则退出码 1 并给出需添加的文件清单（防止未来新增媒体测试被带进并行套件引发 x264 抢线程）；
   - 名单内文件必须存在且无重复。
3. **`scripts/run-tests.mjs`**（`package.json` 的 `test` 脚本指向它）：
   - 前置依次运行 `check-legacy-boundary.mjs` 和 `check-parallel-test-split.mjs`，任一非零即退出；
   - **不带参数（`pnpm test`）**：第 1 步以 `TK_MONEY_TEST_PHASE=main` 跑 `vitest run`（配置 `fileParallelism: true, maxWorkers: 4`，排除串行名单（13 个）文件）；主套件 exit 0 后才进入第 2 步以 `TK_MONEY_TEST_PHASE=serial-media`（`fileParallelism: false, maxWorkers: 1`）单独运行串行名单（13 个）文件（此时主套件 worker 已全部退出，物理上没有任何并行测试与 ffmpeg 抢线程）；第 2 步失败同样非零退出；最后打印主套件、媒体组与总墙钟秒数。
   - **带参数（`pnpm test <文件>` / `pnpm test -t xxx`）**：透传给单次 `vitest run`（`TK_MONEY_TEST_PHASE=passthrough`），与原有单文件调试习惯兼容（`AGENTS.md` 已同步）。
   - 子进程统一用 `process.execPath` 直接执行 `vitest/vitest.mjs`（不经过 shell，Windows 与 macOS 一致），不靠环境命令 `pipefail` 也能保证失败退出码透传。
4. **验证结果目标**：媒体测试本身与主套件没有共享端口（全仓无 `.listen(固定端口)`、`pkill`、`killall` 写法，静态扫描确认）和固定 `/tmp` 文件写入冲突（无 `writeFileSync('/tmp/...` 字面量固定路径），但仍在合并前做完整全量实测验证；若出现个别共享资源冲突文件，会把它们补入串行名单后重跑到全绿。

## 3. 实测结果（完成后回填）

| 项目 | 结果 |
|---|---|
| 拆分守卫正向 / 反向测试 | PASS；临时放入一个含 `'ffmpeg'` 的未列名单 `.test.ts` 时退出码为 `1` 并准确指出文件名（临时文件已删除） |
| 单文件透传 `pnpm test src/utility/__tests__/windows-codex.test.ts` | 1 文件 / 5 测试通过（前置守卫同时运行通过） |
| 并行首跑实测 `pnpm test`（`maxWorkers: 4` + 媒体组串行，启动时 load avg 1/5/15min = `10.94 / 17.82 / 17.73`） | **环境磁盘满中断（非断言失败）**：第 1 步并行主套件只跑了 **449.90s（7.5 分钟）**（对照同树串行全量总墙钟 **1644.07s**，仅主套件 wall 就快了约 3.3 倍）；结果 `Test Files 5 failed \| 412 passed \| 7 skipped (424)`、`Tests 1 failed \| 4265 passed \| 14 skipped (4280)`。5 处失败全部是 **`ENOSPC: no space left on device`**（4 处写 vite 缓存文件失败 + 1 处测试 `afterEach` 清理临时目录遇 `No space left`），**没有任何测试断言失败**；`run-tests.mjs` 按 fail-fast 在第一步非零后退出（`PARALLEL_FULL_TEST_EXIT=1`），未跑第 2 步媒体组。失败后 `df -h` 实测 `/System/Volumes/Data` 仅剩 **1.4GB 可用（100% 容量）** |
| 清理磁盘后并行复跑 #2（`maxWorkers: 4`，串行名单仍只有 12 个媒体文件） | **主套件 423/424 文件过**，仅 `runtime-cli-lifecycle.test.ts` 在高负载下第 1 个异步用例超默认 5s 后未收尾污染后续 `process.env.PATH` 断言（2 个失败用例）；并行主套件 wall 465.2s（7.8 分钟），串行媒体组按 fail-fast 未跑；运行末尾 load avg 达 209。结论：该文件修改全局 `process.env.PATH` 且起真实 shell/CLI 探针，应归入串行名单 |
| **并行全量复跑 #3（最终验证，全绿）** | **全部通过，退出码 `PARALLEL_TEST3_EXIT=0`**：① 并行主套件 **423 个文件**：`Test Files 416 passed \| 7 skipped (423)`、`Tests 4272 passed \| 14 skipped (4286)`，vitest `Duration 413.87s`（runner 计 **415.0s**）；② 单独串行组 **13 个文件**（12 个 ffmpeg 相关 + `runtime-cli-lifecycle.test.ts`）：`Test Files 13 passed (13)`、`Tests 120 passed \| 1 skipped (121)`，vitest `Duration 82.74s`（含进程启动计 **83.7s**）。**runner 总墙钟 = 498.7 秒（8 分 19 秒）**。两步合计 **429 passed \| 7 skipped (436) 文件、4392 passed \| 15 skipped (4407) 测试**——与同树串行基线（`429 passed \| 7 skipped (436)`、`4392 passed \| 15 skipped (4407)`）**逐项一致，零删减断言、零少跑测试**。同树对照：串行全量 **1644.07s（27 分 24 秒）→ 并行方案 498.7s（8 分 19 秒），提速 3.3 倍（-69.7%，节省 19 分 05 秒）**。串行组 12 个 ffmpeg 相关文件全程无 x264 并发失败（媒体串行隔离有效） |
