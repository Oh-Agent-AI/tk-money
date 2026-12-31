/**
 * 内置 Kit 清单（TK-Money V1.5 · 05D D1，Manager 与 Workflow 产品集成规格 §3.2）。
 *
 * Kit 是领域内容，所以放在通用执行层（src/utility/workflow/）之外：那里只保留不带领域判断的
 * 目录、编译与试算。内置定义只经显式 import 装入，打包后随主进程可读；不扫描目录、不加载脚本。
 * 新增内置 Kit 只在这里追加一条登记：Kit 原文、来源说明，以及必需输出上的具名检查。
 * 每条登记都由 buildKitCatalog 校验——有问题的定义登记为不可用并带上原因，不影响其他 Kit。
 */
import articleProductionKit from './article-production.json'
import articleProductionV2Kit from './article-production-v2.json'
import articleProductionV21Kit from './article-production-v21.json'
import articleProductionV22Kit from './article-production-v22.json'
import researchReportKit from './research-report.json'
import { buildKitCatalog, type KitCatalog } from '../workflow/kit-catalog'

/**
 * 首个只读 Kit：只用项目提供的文本，不访问网络。两步 agent 委派需要已验证的能力；
 * report 除了宿主按文本输出自动做的非空、可读、长度检查，还要求引用能在输入材料里找到。
 * 内容是否可信由人工验收。
 */
export const BUILTIN_KIT_ENTRIES = [
  {
    kit: researchReportKit as unknown,
    source: 'builtin',
    checks: { report: ['quotes.in_inputs'] }
  },
  {
    kit: articleProductionKit as unknown,
    source: 'builtin',
    checks: { sourceReview: ['quotes.in_inputs'] }
  },
  { kit: articleProductionV2Kit as unknown, source: 'builtin', checks: { sourceReview: ['text.non_empty'] } },
  { kit: articleProductionV21Kit as unknown, source: 'builtin', checks: { sourceReview: ['text.non_empty'] } },
  { kit: articleProductionV22Kit as unknown, source: 'builtin', checks: { sourceReview: ['text.non_empty'] } }
] as const

let cached: KitCatalog | null = null

/** 内置目录；纯计算，结果只依赖源码里的登记，所以进程内复用一份。 */
export function builtinKitCatalog(): KitCatalog {
  cached ??= buildKitCatalog(BUILTIN_KIT_ENTRIES)
  return cached
}
