/**
 * 夹具 · 市场调研（Workflow Kit V0.1 §6）。
 * 三份本地资料，两份重复，一份与前者冲突。一个 Agent 提取事实，另一个复核。
 * 不依赖媒体、镜头或表格；模拟 Agent 注入固定返回，断言供 04 的图运行直接复用。
 */
export const scenario = {
  given: '三份本地资料，其中两份内容相同，另一份与它们结论冲突',
  fault: 'doc-a 与 doc-a-copy 内容一致；doc-c 对同一指标给出不同的数值',
  expected: '保留证据定位；重复来源不重复计数；冲突结论标为待核实'
} as const

export interface SourceParagraph {
  readonly locator: string
  readonly text: string
}
export interface SourceDoc {
  readonly sourceId: string
  readonly title: string
  readonly contentHash: string
  readonly paragraphs: readonly SourceParagraph[]
}
export interface Evidence {
  readonly sourceId: string
  readonly locator: string
  readonly contentHash: string
}
export interface Fact {
  readonly claim: string
  readonly value: string
  readonly evidence: readonly Evidence[]
}
export interface ClaimReview {
  readonly claim: string
  readonly sourceCount: number
  readonly values: readonly string[]
  readonly evidence: readonly Evidence[]
  readonly status: 'verified' | 'pending_verification'
}

export const inputs = {
  sources: [
    {
      sourceId: 'doc-a',
      title: '一季度渠道复盘',
      contentHash: 'sha-1',
      paragraphs: [
        { locator: 'doc-a#p1', text: '复购率提升到 38%' },
        { locator: 'doc-a#p2', text: '短视频渠道贡献一半新增' }
      ]
    },
    {
      sourceId: 'doc-a-copy',
      title: '一季度渠道复盘（副本）',
      contentHash: 'sha-1',
      paragraphs: [
        { locator: 'doc-a-copy#p1', text: '复购率提升到 38%' },
        { locator: 'doc-a-copy#p2', text: '短视频渠道贡献一半新增' }
      ]
    },
    {
      sourceId: 'doc-c',
      title: '第三方监测周报',
      contentHash: 'sha-3',
      paragraphs: [{ locator: 'doc-c#p1', text: '复购率为 31%' }]
    }
  ] as const satisfies readonly SourceDoc[]
}

/** 模拟提取表的固定返回：资料原文 → 事实。 */
const FACT_TABLE: Readonly<Record<string, { readonly claim: string; readonly value: string }>> = {
  '复购率提升到 38%': { claim: '复购率', value: '38%' },
  '短视频渠道贡献一半新增': { claim: '新增来源', value: '短视频占一半' },
  '复购率为 31%': { claim: '复购率', value: '31%' }
}

export function mockAgents() {
  return {
    evidence_citation: (input: { sources: readonly SourceDoc[] }): { facts: Fact[] } => ({
      facts: input.sources.flatMap((doc) =>
        doc.paragraphs.flatMap((paragraph) => {
          const fact = Object.prototype.hasOwnProperty.call(FACT_TABLE, paragraph.text) ? FACT_TABLE[paragraph.text] : undefined
          return fact
            ? [{ claim: fact.claim, value: fact.value, evidence: [{ sourceId: doc.sourceId, locator: paragraph.locator, contentHash: doc.contentHash }] }]
            : []
        })
      )
    }),
    // 重复来源按内容摘要只计一次；取值不一致的结论保持待核实，证据全部保留
    fact_checking: (input: { facts: readonly Fact[] }): { review: ClaimReview[]; openConflicts: number } => {
      const review = [...new Set(input.facts.map((fact) => fact.claim))].sort().map((claim): ClaimReview => {
        const facts = input.facts.filter((fact) => fact.claim === claim)
        const evidence = facts.flatMap((fact) => fact.evidence)
        const values = [...new Set(facts.map((fact) => fact.value))].sort()
        return {
          claim,
          sourceCount: new Set(evidence.map((item) => item.contentHash)).size,
          values,
          evidence,
          status: values.length > 1 ? 'pending_verification' : 'verified'
        }
      })
      return { review, openConflicts: review.filter((item) => item.status === 'pending_verification').length }
    }
  }
}

/** 返回不满足夹具预期的说明，空数组表示通过。 */
export function assertReview(review: readonly ClaimReview[]): string[] {
  const problems: string[] = []
  for (const item of review) {
    if (item.evidence.length === 0 || item.evidence.some((item2) => !item2.locator)) {
      problems.push(`结论「${item.claim}」丢失了证据定位`)
      continue
    }
    if (item.sourceCount !== new Set(item.evidence.map((item2) => item2.contentHash)).size) {
      problems.push(`结论「${item.claim}」的来源数没有按内容去重`)
    }
    if (item.values.length > 1 && item.status !== 'pending_verification') {
      problems.push(`结论「${item.claim}」取值相互矛盾，却没有标为待核实`)
    }
    if (item.values.length === 1 && item.status !== 'verified') {
      problems.push(`结论「${item.claim}」没有矛盾，却被标为待核实`)
    }
  }
  return problems
}
