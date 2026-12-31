# OAW Pack R0 / R1 验收记录（2026-12-31）

## R0 基线

隔离分支 `feat/pack-r0-r1-20261231`。开工时 `HEAD`、本地 `dev`、本地远端跟踪引用 `origin/dev` 均为 `441ee94a5e52d0df706509518d6b4229fd7cfdc0`。已有未跟踪规格文件和 `.codex-run/`。本机 `git ls-remote origin refs/heads/dev` 遇到 DNS 失败，随后经 GitHub connector 对比同仓库远端 `dev`，结果为 identical（ahead 0、behind 0），见 `remote-connector.log`。用 `git cat-file -t` 核对 `79c6668`、`e2e6d3e`、`a90256b`，本机均无对象。候选差异、v71 兼容、outbox 回执及镜像重启无法复验，仍是历史缺口。未访问其他项目资料。

| 内置 Kit | 目录规范化 SHA-256 | 安装基线行为 |
|---|---|---|
| article-production@1.0.0 | `3583cb79d81b46fc3509f7f5e18efd724a2f29df3bda65e68a3a1434845c5086` | 三步旧版、引文检查 |
| article-production@2.0.0 | `46df57bc5d1a40089257efa2e1ae6551efa845d7b60faf6f5b5a6816f358e229` | 三步、独立合规审稿和精确引文门禁 |
| article-production@2.1.0 | `bce5e066f7a5d333a33e65d34754ad799e6d9f797ea69d555187deee12b16f61` | 三步、宿主重建段落证据，Manager 默认文章版本 |
| article-production@2.2.0 | `8ef1aadab291dc3a973f5689d79df6a1ab43b105c5c7e2125e1f60d204158cf1` | 三步、紧凑索引审稿，显式选用 |
| research-report@1.0.0 | `5790cd8f7cd23682afb815320083be855ae971ba1cdc65565eb8cc558abc24a4` | 两步委派、宿主核对引用 |

目录哈希使用仓库 `digestOf` 计算。文件原始 SHA-256、测试命令和版本见日志。基线的 LangGraph 锁定为 1.8.1。SQLite 源码基线为 v70，v66 是受控发布，v67–69 分别是夜班、飞书、批准后发布，v70 是双 DSH。运行了临时 SQLite 迁移和重开测试，包含 v65 到 v66 的旧记录保留、备份和幂等，以及旧版到 v70 的迁移日志断言。复验使用本地构造的数据。

历史引用与本轮执行证据分开记录：

- [V2 质量门禁](ARTICLE_REVIEW_V2_QUALITY_GATE_2026-12-31.md) 记录独立会话绑定和模型回报摘要。严格原文检查拒绝了盲审中改写引号字符的结果。
- [V2.1 段落证据](ARTICLE_REVIEW_V21_SEGMENTS_2026-12-31.md) 记录一次模型盲审，8 个断言判断和 12 个引用定位。文档区分了单次模型审稿与完整三节点实跑。
- [V2.2 远程证据](ARTICLE_V22_REAL_REMOTE_REVIEW_EVIDENCE_2026-12-31.md) 记录过一次技术通过、停在人工审核的运行，以及结构输出和语义问题。历史测试通过测试专用代理接入真实模型。
- [发布约定](PUBLISH_AFTER_APPROVAL_20261231.md) 规定私有可读回执保持 submitted。本轮以合成运输层、临时 DB 复验授权、结果不明对账、重启和幂等。规格提到的历史私有频道实际回执和知识 v1 applied/duplicate（id1 rev1）及镜像检索均只保留为历史陈述，原始回执未重新核验。

## R1 静态契约

`inspectProjectPack` 预览宿主选定项目下 `.oaw/packs/<id>@<version>/` 的数据和摘要。`buildProjectPackCatalog` 使用宿主提供的项目根及可信批准记录生成该项目的静态安装视图。批准绑定项目、精确版本、原始 manifest SHA-256 和包含 lock SHA-256 的内容摘要。调用方须保留已禁用的历史批准，同一版本的不同摘要才能持续隔离。相同 Kit 版本跨 Pack 重名时隔离冲突 Pack，内置 Kit ID 保留给现有宿主。

R1 支持 `manifestVersion: 1`、`hostApi: "1"` 的 Kit JSON、Skill Markdown 和 schema JSON。lock 逐项覆盖声明文件的原始 SHA-256。只读取声明文件，检查跨平台路径形式、符号链接/目录跳转、硬链接、文件大小、文件替换和摘要。宿主须提供受控且在预检期间稳定的目录。跨平台 Node 文件检查未证明可抵抗并发替换父目录的对抗性进程。

目录复用现有 Kit 校验、编译和执行器查询。Pack 条目只返回元数据，所有外装 Kit 标为静态预检。工具声明、adapter 和 validator 声明在当前严格 manifest 中会被拒绝。Kit 中的工具引用保留诊断，已登记工具也不会获准调用。schema 与 Skill 只做静态读取及冻结，未接入运行时验证和提示装配。现有生产目录和启动路径仅使用内置 Kit。R1 没有桌面安装入口、批准持久化、不可变包文件归档或外装工具运行时。

## 验证记录

环境为 macOS x64、Node 24.22.3、缓存 pnpm 10.34.10。从本机缓存副本运行 `pnpm install --offline --frozen-lockfile --ignore-scripts --store-dir /tmp/oaw-pack-r0-r1-20261231/store`，仅在当前 worktree 装依赖。原始输出在 `/tmp/oaw-pack-r0-r1-20261231/`。

| 命令 | 范围 | 日志 |
|---|---|---|
| `pnpm test <18 个旧链文件>` | 改动前基线，170 通过、2 项真实来源探测跳过 | `r0-golden.log` |
| `pnpm test <R1 专项 + 同一组旧链文件>` | 19 个文件，197 通过、2 跳过。覆盖 Pack 静态目录、四个规划入口、文章检查、来源授权、交付、合成发布和迁移 | `verification-tests.log` |
| `pnpm test <downstream、workflow-start、ipc-entry>` | 本地回环复跑 102 通过、1 失败。启动 73 项、IPC 7 项及文章 v2/v2.1/v2.2 的 12 项均通过 | `workflow-entry-points-loopback.log` |
| `pnpm run typecheck` | Node、Web 均通过 | `typecheck-final.log` |
| `pnpm run build` | main、preload、renderer 均构建成功。Vite 报现有 task-selection 混合导入提示 | `build.log` |
| `git diff --check` | 补丁空白检查 | `final-status.log` |

首次运行宿主入口组时，沙箱内 57 通过、46 失败。临时基线导出中的 V2.1 正向用例诊断显示 `listen EPERM 127.0.0.1`，委派尚未发出。使用原测试、模型替身与临时 SQLite 获准重跑本地回环。诊断输出见 `baseline-diagnostic.log`。复跑唯一失败是 Night Shift 报表的 reserved/pending 预期 1、实测 0。使用未经改动的 `441ee94` 源码和同样的回环权限筛选复跑，重现同一失败，12 个文章用例全部通过，见 `baseline-loopback-targeted.log`。本轮保留现有 Night Shift 代码和测试。

本轮未访问生产 SQLite 或账号，未调用真实 AI、论坛发布、知识同步或真实来源采集。全量套件、Windows 实机、Electron 桌面操作和 R2–R11 不在本轮验证范围。
