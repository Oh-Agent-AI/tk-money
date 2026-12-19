/**
 * 历史样本的原件盘点（Workflow Kit V0.1 §4）。
 * LoomKit 文件只作为 JSON 数据读取：节点、边、端口绑定与规格摘要仅用于核对原件是否完好，
 * 任何新图都不需要满足这些数量。内嵌脚本只计数、不加载：这里只做 JSON 解析，不启动子进程，也不做任何动态求值。
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

export const LOOMKIT_ORIGINAL_SHA256 = '41d759191392503c545fc70a40fde288567cf62ae38a92a67f2e9daeb4fe49dc'

export interface LoomKitInventory {
  readonly sha256: string
  readonly protocol: string
  readonly templateVersion: string
  readonly nodes: number
  readonly edges: number
  readonly portBindings: number
  readonly specDigests: number
  readonly steps: number
  readonly embeddedScriptSteps: number
}

interface LoomKitDocument {
  schemaVersion: string
  kit: { slug: string; version: string }
  graph: { nodes: unknown[]; edges: unknown[]; portBindings: unknown[] }
  specs: Record<string, { specSha256: string; canonicalSpecV2: { steps: Array<{ code?: unknown }> } }>
}

export function inventoryLoomKit(path: string): LoomKitInventory {
  const bytes = readFileSync(path)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  if (sha256 !== LOOMKIT_ORIGINAL_SHA256) throw new Error('历史样本与登记的摘要不一致，原件可能被改动')
  const kit = JSON.parse(bytes.toString('utf8')) as LoomKitDocument
  const specs = Object.values(kit.specs)
  const steps = specs.flatMap((spec) => spec.canonicalSpecV2.steps)
  return {
    sha256,
    protocol: kit.schemaVersion,
    templateVersion: kit.kit.version,
    nodes: kit.graph.nodes.length,
    edges: kit.graph.edges.length,
    portBindings: kit.graph.portBindings.length,
    specDigests: specs.filter((spec) => spec.specSha256).length,
    steps: steps.length,
    embeddedScriptSteps: steps.filter((step) => step.code !== undefined).length
  }
}
