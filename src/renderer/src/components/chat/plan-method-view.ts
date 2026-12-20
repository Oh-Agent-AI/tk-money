/**
 * 05D D4：计划卡的执行方法视图（规格 §6「界面最小交付」）。
 *
 * 纯函数视图模型：从 PlanPreviewItem 的执行契约（D1 盖章的静态试算 workflowTrial）
 * 推导卡片上「普通执行 / 已选模板 / 临时流程」、选择理由、输入与人工步骤这几行文字。
 * 临时流程属 M1（草稿分支还没有执行入口），类型上区分、如实显示「暂不可用」，
 * 不在这里实现 M1；「提取为模板」属 M2，同样不出现在计划卡上。
 */
import type { PlanPreviewItem } from '@shared/contracts'
import type { WorkflowBinding } from '@shared/execution-contract'

/** 执行方法三选一；与规格 §6 的措辞一致，不另造状态名。 */
export type PlanMethodKind = '普通执行' | '已选模板' | '临时流程'

export interface PlanMethodView {
  readonly kind: PlanMethodKind
  /** Kit 的 id@精确版本；普通执行与临时流程为 null。 */
  readonly kitRef: string | null
  /** Manager 给出的选择理由；没有执行契约时为 null（卡片不显示这一行）。 */
  readonly selectionReason: string | null
  /** 输入行：「端口 ← 来源」；来自 D1 盖章的静态试算。 */
  readonly inputLines: readonly string[]
  /** 人工步骤行：「步骤（可选动作）」。 */
  readonly humanStepLines: readonly string[]
  /** 预计费用（普通执行沿用 item.estimatedCostUsd；试算摘要不另行计价）。 */
  readonly estimatedCostUsd: number
  /** 临时流程（M1）暂不可用的说明；其余为 null。 */
  readonly unavailableReason: string | null
}

/** 绑定的来源侧写：字面量写值，资产写版本引用；task 绑定属 D5，出现时如实写引用。 */
function bindingSourceText(binding: WorkflowBinding): string {
  if (binding.from === 'literal') return `字面量（${String(binding.value)}）`
  if (binding.from === 'asset') return `资产 ${binding.artifactId} v${binding.version}`
  return `任务 ${binding.taskKey} 的 ${binding.outputKey}`
}

/**
 * 从计划项推导执行方法视图。没有工作流字段的项是普通执行——理由、输入与人工步骤
 * 都是 null / 空，卡片上不额外画区块。
 */
export function planMethodViewOf(item: PlanPreviewItem): PlanMethodView {
  const method = item.execution?.workflow?.method ?? null
  if (!method) {
    return {
      kind: '普通执行',
      kitRef: null,
      selectionReason: null,
      inputLines: [],
      humanStepLines: [],
      estimatedCostUsd: item.estimatedCostUsd,
      unavailableReason: null
    }
  }
  if (method.source === 'draft') {
    // 临时流程属 M1：这里只在类型上区分并如实说明暂不可用，不给任何可点的入口
    return {
      kind: '临时流程',
      kitRef: null,
      selectionReason: item.execution?.workflow?.selectionReason ?? null,
      inputLines: [],
      humanStepLines: [],
      estimatedCostUsd: item.estimatedCostUsd,
      unavailableReason: '临时流程暂不可用：草稿图（M1）还没有开放，确认计划不会按它执行。'
    }
  }
  const trial = item.workflowTrial ?? null
  // 输入按「端口 ← 来源」去重后列出（05 一个输入一个条目，重复条目不重复刷行）
  const inputLines: string[] = []
  const seenInputs = new Set<string>()
  for (const entry of trial?.items ?? []) {
    for (const input of entry.inputs) {
      const line = `${input.port} ← ${input.from === 'literal' ? '字面量' : '资产'}`
      if (!seenInputs.has(line)) {
        seenInputs.add(line)
        inputLines.push(line)
      }
    }
  }
  return {
    kind: '已选模板',
    kitRef: `${method.kitId}@${method.version}`,
    selectionReason: item.execution?.workflow?.selectionReason ?? null,
    inputLines,
    humanStepLines: (trial?.humanDocks ?? []).map(
      (dock) => `步骤 ${dock.stepId}（可选动作 ${dock.actions.join(' / ') || '无'}）`
    ),
    estimatedCostUsd: item.estimatedCostUsd,
    unavailableReason: null
  }
}
