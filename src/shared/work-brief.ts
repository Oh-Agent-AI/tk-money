/**
 * 成员工作简报（V1.5 第一包：采集、落库、任务卡、交接）。
 *
 * 一条简报挂在一条成员工作回合上，一轮一条，分两段：
 * - 事实段（WorkBriefFacts）只由宿主从库里的运行、任务、产物记录生成，模型改不了；不知道的保持 null，不记成 0。
 * - 自述段（WorkBriefSelfReport）由成员在输出里顺带填，经宿主清洗（sanitizeWorkBriefSelfReport），明确标注是成员的说法。
 *
 * 铁律：简报永远不能让交付失败——成员没填、填错、填了无效内容，交付照常。
 * 类型放 shared 是因为任务卡与看板的渲染层要读；简报没有修改或删除的入口，是事实记录。
 */

export type WorkBriefOutcome = 'succeeded' | 'failed' | 'cancelled' | 'uncertain' | 'waiting_external'

export type WorkBriefIssueType =
  | 'blocked'
  | 'missing_input'
  | 'tool_failure'
  | 'quality'
  | 'scope_change'
  | 'other'

export interface WorkBrief {
  schemaVersion: 1
  turnId: string
  taskId: string
  projectId: string
  memberId: string
  outcome: WorkBriefOutcome
  facts: WorkBriefFacts
  selfReport: WorkBriefSelfReport | null
  selfReportStatus: 'provided' | 'missing' | 'invalid' | 'not_applicable'
  /** 改派时管家写的附言；其它情况为 null */
  managerNote: string | null
  createdAt: string
}

/** 事实段：只由宿主生成 */
export interface WorkBriefFacts {
  startedAt: string | null
  finishedAt: string | null
  durationMs: number | null
  runIds: string[]
  stopReason: string | null
  artifacts: Array<{ artifactId: string; versionNo: number; sha256: string | null }>
  outputSummary: string | null
  costUsd: number | null
  modelCalls: number | null
  toolActions: number | null
  /** 宿主对这一轮的说明，例如「成员被停用，未收尾」 */
  hostNote: string | null
  launchMismatch?: string | null
}

/** 自述段：成员填，宿主清洗 */
export interface WorkBriefSelfReport {
  done: string
  remaining: string | null
  issues: Array<{ type: WorkBriefIssueType; text: string }>
  needsDecision: string | null
  nextStep: string | null
  outputs: Array<{ artifactId: string; versionNo: number }>
  truncated: boolean
  outputsDropped: number
}

/**
 * 成员输出里的自述上限（规格 §2.2 的字段表）。清洗与 JSON Schema 两份契约共用同一组上限，
 * 改动时两处一起改。文本上限按 JS 字符串长度（UTF-16 码元）计，与既有 truncateText 一致。
 */
export const WORK_BRIEF_SELF_REPORT_LIMITS = {
  /** 做成了什么 */
  done: 300,
  /** 还剩什么 */
  remaining: 300,
  /** 单条问题说明 */
  issueText: 200,
  /** 问题最多条数，超出只留前 5 条 */
  issues: 5,
  /** 需要谁决定 */
  needsDecision: 300,
  /** 建议下一步 */
  nextStep: 300,
  /** 引用产物最多个数，超出剔除并计入 outputsDropped */
  outputs: 10
} as const

export const WORK_BRIEF_ISSUE_TYPES: readonly WorkBriefIssueType[] = [
  'blocked',
  'missing_input',
  'tool_failure',
  'quality',
  'scope_change',
  'other'
]

/**
 * 问题类型的中文标签（V1.5 第二包 §2.1：从任务卡挪到 shared 共用）。
 * 任务卡的渲染层不能被 src/utility 引用，而管家侧的唤醒渲染、任务摘要与复盘统计
 * 也要显示同一套标签——放 shared 让两边同源，不要复制成两份。
 */
export const WORK_BRIEF_ISSUE_TYPE_LABELS: Record<WorkBriefIssueType, string> = {
  blocked: '阻塞',
  missing_input: '缺输入',
  tool_failure: '工具失败',
  quality: '质量',
  scope_change: '范围变化',
  other: '其它'
}

/**
 * 结果的中文标签：接手提示词、唤醒渲染、任务摘要与复盘统计共用同一份措辞。
 * uncertain 写「结果不确定」——未知如实说，不冒充成功或失败。
 */
export const WORK_BRIEF_OUTCOME_LABELS: Record<WorkBriefOutcome, string> = {
  succeeded: '完成',
  failed: '失败',
  cancelled: '已取消',
  uncertain: '结果不确定',
  waiting_external: '等待外部条件'
}

/**
 * 成员输出契约里 `brief` 字段的 JSON Schema 片段（规格 §2.2）：
 * 字段齐全的对象结构，所有字段都不必填。推理模式的交付 schema 与工作区模式的动作 schema
 * 共用这一份，保证两条通道同源；zod 侧对 brief 只用 z.unknown() 放行，形状校验由清洗做。
 */
export const WORK_BRIEF_INPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: ['object', 'null'],
  additionalProperties: false,
  properties: {
    done: { type: 'string' },
    remaining: { type: 'string' },
    issues: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: { type: { type: 'string' }, text: { type: 'string' } }
      }
    },
    needsDecision: { type: 'string' },
    nextStep: { type: 'string' },
    outputs: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: { artifactId: { type: 'string' }, versionNo: { type: 'number' } }
      }
    }
  }
}

/**
 * 经宿主清洗后的自述（清洗纯函数的返回、执行器经 transitionTask 的 memberBrief 带给回合收口的形状）。
 * selfReport 为 null 时 status 说明原因：missing=成员没填或全是空白，invalid=成员填了但形状不对。
 */
export interface SanitizedWorkBriefSelfReport {
  selfReport: WorkBriefSelfReport | null
  status: 'provided' | 'missing' | 'invalid'
}

/** 解析成员回合上持久化的 brief_json；形状不对返回 null（旧数据或损坏数据按无简报处理，不抛错）。 */
export function parseWorkBrief(json: string | null | undefined): WorkBrief | null {
  if (!json) return null
  try {
    const parsed = JSON.parse(json) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const record = parsed as Record<string, unknown>
    if (record.schemaVersion !== 1) return null
    if (typeof record.turnId !== 'string' || typeof record.projectId !== 'string' || typeof record.memberId !== 'string') {
      return null
    }
    return parsed as WorkBrief
  } catch {
    return null
  }
}
