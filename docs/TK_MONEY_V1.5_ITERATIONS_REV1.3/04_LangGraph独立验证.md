# V1.5 / 04　LangGraph独立验证

P0 · CF-03、AC-07 · dev 027bf46 · 待实施

**前置**　03

**本轮交付**　在 Utility 中编译十镜模拟图。分别测试暂停一镜、独立任务推进和模拟回执重放。只开放开发入口，记录检查点方案和失败原因。

**回退**　移除实验入口，普通任务不依赖 LangGraph。

### 3.1 技术选型

优先以 TypeScript 和 LangGraph.js 在 Utility 进程做 AC-07 验证。本文 Runner 指 LangGraph 适配器。图分支、汇合、检查点和中断恢复由 LangGraph 承担。宿主控制项目任务、并发额度、实际执行与对账。SQLite 检查点先做桌面验证，覆盖打包、锁竞争、异常退出与升级。验证失败时保留普通任务入口，记录失败原因后再决定存储适配方案。

### 3.4 试点必须解决的调度问题

现有循环等待 runTask 返回。长图启动后应持久化运行关联并返回已接收状态，等待结果时释放调度执行槽，允许其他就绪任务继续。保留任务占用标记，避免重复派工。图完成后由宿主按 runId 与 revision 幂等更新 Task 并通知 Manager。人工等待期间不得一直占用推理名额，停止未确认的排他资源仍须保留。

### 6.2 编译示例与规则

定义使用 JSON，允许从受限 YAML 导入。运行前编译为不可变计划。以下为一项输入的最小示例，批次层负责遍历书籍，章节映射在解析后展开。

~~~json
{
  "id": "book-to-interactive-story",
  "version": "1.0.0",
  "input": {"book": "book.source.v1"},
  "nodes": [
    {"id":"parse","use":"book.parse@1.0.0","in":{"source":"$input.book"}},
    {"id":"people","use":"story.characters@1.0.0","in":{"book":"parse.structure"}},
    {"id":"events","use":"story.events@1.0.0","in":{"book":"parse.structure"}},
    {"id":"merge","use":"story.merge@1.0.0","in":{"characters":"people.list","events":"events.list"}},
    {"id":"write","use":"story.adapt@1.0.0","in":{"bible":"merge.bible"}},
    {"id":"check","use":"story.validate@1.0.0","in":{"graph":"write.graph","bible":"merge.bible"}},
    {"id":"pack","use":"story.compile@1.0.0","in":{"graph":"write.graph","report":"check.report"},"when":{"eq":["check.passed",true]}}
  ],
  "requiredOutputs": {"story":"pack.package","validation":"check.report"}
}
~~~

**编译规则**

1. 解析所有端口和条件引用并推导依赖。禁止未知执行器、未知字段、同名节点、跨项目引用、循环和类型错配。条件仅支持白名单 eq、and、or、exists，不执行代码。
2. 普通依赖默认全部成功后汇合。条件为假标记 skipped。必需输出因跳过而缺失时进入 needs_review，禁止以空结果成功。分支合流用显式择一端口，要求恰好一个有效来源。
3. 章节 map 以稳定 chapterId 展开，输入必须为有上限的有序清单。reduce 按原章节序合并。缺一章就列出缺口，禁止静默缩减范围。超上限时先拆批。
4. 可选修复策略编译为带计数上限的条件回边，用户自定义任意环仍禁止。默认最多两轮，仅修复失败子图，每轮重新校验，保留原版和校验报告。样例未配置自动修复，失败直接待审。
5. 固定定义摘要、插件版本、提示词、模型配置、知识版本、输入清单、费用上限和授权引用。授权引用在运行时重新验证，快照不延长有效期。
6. 试算输出可执行项、排除原因、最大展开规模、预计成本范围、未知价格、外部动作与需审事项。试算不得触发付费模型或发布。

**并行与人工等待**　短时同批计算可使用 Send。需要独立等待的镜头或书籍采用独立持久化 thread，宿主按窗口启动，单个 thread 只允许一个推进者。汇聚按固定清单核对。审核节点只做中断和读取决策，付费生成放在之前的独立节点。审核绑定产物版本、qcEpoch 与请求 ID，旧版本决定无效。只改一个镜头时新建该项派生运行，沿用其他已验证产物。

## 本轮验收

| 编号 | 操作 | 通过条件 |
|---|---|---|
| AT05 | 图中加入环、未知端口、非法条件 | 编译阶段逐项定位，无副作用 |
| AT06 | 试算后改变模型或输入 | 原 planHash 不能启动，已启动快照不变 |
| AT32 | 两份各十镜素材，第三镜暂停 | 其余镜头能完成，其他 Task 可派发，分组无串片，恢复后按序合成一次 |
| AT33 | 收到付费回执后、图写入前崩溃 | 重启不重复付费，未知先对账，回执和产物引用一致 |

交付时附提交号、测试命令、实测结果、未验证范围和回退记录。模拟与真实执行分列。
