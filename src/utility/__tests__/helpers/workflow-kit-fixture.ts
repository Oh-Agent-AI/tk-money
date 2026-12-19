/**
 * 三组验收夹具的公共入口（Workflow Kit V0.1 §6）。
 * 新定义以 JSON 数据保存在 fixtures/workflow-kit/kits，加载时经过同一份运行时校验器；
 * 模拟执行器登记进同一个注册表。04 的 LangGraph 运行直接复用这里的加载与断言。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseKit, type WorkflowKit } from '../../../shared/workflow/kit-contract'
import { ExecutorRegistry } from '../../../shared/workflow/executor-registry'
import * as ecommerce from '../fixtures/workflow-kit/ecommerce-video'
import * as novel from '../fixtures/workflow-kit/interactive-novel'

export const WORKFLOW_KIT_FIXTURE_DIR = join(process.cwd(), 'src', 'utility', '__tests__', 'fixtures', 'workflow-kit')
/** 历史样本的原件：只读保存，仅用于盘点（Workflow Kit V0.1 §4）。 */
export const LOOMKIT_ORIGINAL_NAME = 'ecom-viral-v2.loomkit'
export const LOOMKIT_ORIGINAL_PATH = join(WORKFLOW_KIT_FIXTURE_DIR, 'loomkit', LOOMKIT_ORIGINAL_NAME)

export const KIT_FILES = {
  ecommerceVideo: 'ecommerce-video.json',
  interactiveNovel: 'interactive-novel.json',
  marketResearch: 'market-research.json'
} as const

export type FixtureRegistry = ExecutorRegistry<undefined>

/** 登记三组夹具的全部模拟执行器；fault 只作用于电商视频。市场调研没有工具步骤。 */
export function createFixtureRegistry(fault: ecommerce.VideoFault = {}): {
  registry: FixtureRegistry
  video: ReturnType<typeof ecommerce.mockExecutors>
} {
  const registry = new ExecutorRegistry<undefined>()
  const video = ecommerce.mockExecutors(fault)
  for (const { descriptor, impl } of [...video.entries, ...novel.mockExecutors()]) {
    registry.register(descriptor, impl)
  }
  return { registry, video }
}

/** 加载一份 Kit 定义文件：JSON 数据经运行时校验器，有任何诊断即拒绝。 */
export function loadKitFile(file: string, registry?: FixtureRegistry): WorkflowKit {
  return parseKit(JSON.parse(readFileSync(file, 'utf8')), { resolveExecutor: registry?.resolver() })
}

export function loadFixtureKits(
  dir: string = WORKFLOW_KIT_FIXTURE_DIR,
  registry?: FixtureRegistry
): Record<keyof typeof KIT_FILES, WorkflowKit> {
  return {
    ecommerceVideo: loadKitFile(join(dir, 'kits', KIT_FILES.ecommerceVideo), registry),
    interactiveNovel: loadKitFile(join(dir, 'kits', KIT_FILES.interactiveNovel), registry),
    marketResearch: loadKitFile(join(dir, 'kits', KIT_FILES.marketResearch), registry)
  }
}
