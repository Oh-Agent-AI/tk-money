import type {
  AgentRole,
  AgentRun,
  AgentRunStatus,
  ApprovalStatus,
  Asset,
  AuditLog,
  RuntimeProviderId,
  Task,
  TaskPriority,
  TaskStatus,
  TaskType
} from '@shared/contracts'

export const ASSIGNEE_PRESETS = ['我', '内容运营', '投手', '运营负责人'] as const

export const TASK_TYPE_LABEL: Record<TaskType, string> = {
  content: '内容生产',
  publish: '发布交付',
  research: '研究拆解',
  compliance: '合规审查',
  general: '常规任务'
}

export const ROLE_META: Record<AgentRole, { label: string; className: string }> = {
  coordinator: {
    label: '总控 Coordinator',
    className: 'bg-indigo-500/15 text-indigo-300 border-indigo-500/30'
  },
  research: {
    label: '爆款拆解 Research',
    className: 'bg-sky-500/15 text-sky-300 border-sky-500/30'
  },
  creative: {
    label: '创意编导 Creative',
    className: 'bg-fuchsia-500/15 text-fuchsia-300 border-fuchsia-500/30'
  },
  compliance: {
    label: '合规风控 Compliance',
    className: 'bg-amber-500/15 text-amber-300 border-amber-500/30'
  },
  channel_tiktok: {
    label: 'TikTok 渠道',
    className: 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30'
  },
  channel_youtube: {
    label: 'YouTube 渠道',
    className: 'bg-rose-500/15 text-rose-300 border-rose-500/30'
  },
  growth_analyst: {
    label: '增长复盘 Analyst',
    className: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
  }
}

export const TASK_STATUS_META: Record<
  TaskStatus,
  { label: string; badgeClass: string; dotClass: string }
> = {
  todo: {
    label: '待开始',
    badgeClass: 'bg-slate-800 text-slate-300 border-slate-700',
    dotClass: 'bg-slate-400'
  },
  running: {
    label: '进行中',
    badgeClass: 'bg-sky-500/15 text-sky-300 border-sky-500/35',
    dotClass: 'bg-sky-400'
  },
  needs_you: {
    label: '进行中 · 等待人工',
    badgeClass: 'bg-amber-500/15 text-amber-300 border-amber-500/35',
    dotClass: 'bg-amber-400'
  },
  review: {
    label: '待验收',
    badgeClass: 'bg-violet-500/15 text-violet-300 border-violet-500/35',
    dotClass: 'bg-violet-400'
  },
  done: {
    label: '已完成',
    badgeClass: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35',
    dotClass: 'bg-emerald-400'
  },
  failed: {
    label: '失败',
    badgeClass: 'bg-rose-500/15 text-rose-300 border-rose-500/35',
    dotClass: 'bg-rose-400'
  },
  cancelled: {
    label: '已取消',
    badgeClass: 'bg-slate-900 text-slate-500 border-slate-800',
    dotClass: 'bg-slate-600'
  }
}

export const STATUS_TRANSITION_OPTIONS: { value: TaskStatus; label: string }[] = [
  { value: 'todo', label: '待开始 (todo)' },
  { value: 'running', label: '进行中 (running)' },
  { value: 'needs_you', label: '进行中 · 等待人工 (needs_you)' },
  { value: 'review', label: '待验收 (review)' },
  { value: 'done', label: '已完成 (done)' },
  { value: 'failed', label: '失败 (failed)' },
  { value: 'cancelled', label: '已取消 (cancelled)' }
]

export const PRIORITY_OPTIONS: { value: TaskPriority; label: string }[] = [
  { value: 'P0', label: 'P0 · 紧急' },
  { value: 'P1', label: 'P1 · 高优' },
  { value: 'P2', label: 'P2 · 常规' }
]

export const RUN_STATUS_META: Record<AgentRunStatus, { label: string; className: string }> = {
  queued: { label: '排队中', className: 'bg-slate-800 text-slate-300 border-slate-700' },
  running: { label: '运行中', className: 'bg-sky-500/15 text-sky-300 border-sky-500/35' },
  succeeded: { label: '成功', className: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35' },
  failed: { label: '失败', className: 'bg-rose-500/15 text-rose-300 border-rose-500/35' },
  cancelled: { label: '已取消', className: 'bg-slate-900 text-slate-400 border-slate-800' }
}

export function getRuntimeBadgeClass(runtimeId: RuntimeProviderId): string {
  if (runtimeId === 'local_builtin') {
    return 'bg-slate-800 text-slate-300 border-slate-700'
  }
  if (runtimeId === 'cli_mmx') {
    return 'bg-fuchsia-500/15 text-fuchsia-300 border-fuchsia-500/30'
  }
  return 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30'
}

export const APPROVAL_STATUS_META: Record<ApprovalStatus, { label: string; className: string }> = {
  pending: { label: '待审批', className: 'bg-amber-500/15 text-amber-300 border-amber-500/35' },
  approved: {
    label: '已批准，待人工发布',
    className: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35'
  },
  rejected: { label: '已驳回', className: 'bg-rose-500/15 text-rose-300 border-rose-500/35' },
  invalidated: {
    label: '已失效（需重新审批）',
    className: 'bg-rose-500/20 text-rose-200 border-rose-500/45'
  }
}

export const AUDIT_DECISION_META: Record<
  AuditLog['decision'],
  { label: string; className: string }
> = {
  allowed: { label: '放行', className: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30' },
  blocked: { label: '拦截', className: 'bg-rose-500/15 text-rose-300 border-rose-500/30' },
  needs_you: { label: '需人工', className: 'bg-amber-500/15 text-amber-300 border-amber-500/30' }
}

export interface InlineFeedback {
  tone: 'success' | 'warning' | 'error'
  text: string
}

export function isTaskInRunningSet(
  runningTaskIds: string[] | Record<string, boolean> | Set<string> | undefined,
  taskId: string
): boolean {
  if (!runningTaskIds) return false
  if (Array.isArray(runningTaskIds)) return runningTaskIds.includes(taskId)
  if (runningTaskIds instanceof Set) return runningTaskIds.has(taskId)
  return Boolean(runningTaskIds[taskId])
}

export function getFileBasename(filePath: string): string {
  const parts = filePath.split(/[\\/]/)
  return parts[parts.length - 1] || filePath
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString()
}

export function formatDuration(startIso: string, endIso: string | null): string | null {
  if (!endIso) return null
  const start = new Date(startIso).getTime()
  const end = new Date(endIso).getTime()
  if (Number.isNaN(start) || Number.isNaN(end) || end < start) return null
  const sec = (end - start) / 1000
  if (sec < 60) return `${sec.toFixed(1)}s`
  return `${Math.floor(sec / 60)}m ${Math.round(sec % 60)}s`
}

export function parseJsonSafe<T>(raw: string | null | undefined): T | null {
  if (!raw) return null
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

export function formatCompactJson(raw: string | null | undefined): string {
  if (!raw) return ''
  const parsed = parseJsonSafe<unknown>(raw)
  if (parsed === null) return raw
  if (typeof parsed === 'string') return parsed
  if (typeof parsed === 'object' && !Array.isArray(parsed)) {
    const entries = Object.entries(parsed as Record<string, unknown>)
    if (entries.length === 0) return '{}'
    return entries
      .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
      .join(', ')
  }
  return JSON.stringify(parsed)
}

export function getArtifactOutputBadge(asset: Asset): { label: string; className: string } {
  if (asset.verificationStatus === 'missing_source') {
    return {
      label: '源文件缺失',
      className: 'bg-rose-500/15 text-rose-300 border-rose-500/35'
    }
  }
  if (asset.verificationStatus === 'unplayable') {
    return {
      label: '不可播放',
      className: 'bg-rose-500/15 text-rose-300 border-rose-500/35'
    }
  }
  if (asset.verificationStatus === 'pending_verification') {
    return {
      label: asset.outputLabel ? `${asset.outputLabel} · 待核验` : '待核验',
      className: 'bg-rose-500/15 text-rose-300 border-rose-500/35'
    }
  }

  const label = asset.outputLabel?.trim()
  if (label) {
    if (label.includes('可编辑剪映草稿')) {
      return {
        label,
        className: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35'
      }
    }
    if (label.includes('FFmpeg') || label.includes('成片')) {
      return {
        label,
        className: 'bg-sky-500/15 text-sky-300 border-sky-500/35'
      }
    }
    if (label.includes('降级') || label.includes('素材包')) {
      return {
        label,
        className: 'bg-amber-500/15 text-amber-300 border-amber-500/35'
      }
    }
    if (label.includes('待核验') || label.includes('缺失')) {
      return {
        label,
        className: 'bg-rose-500/15 text-rose-300 border-rose-500/35'
      }
    }
    return {
      label,
      className: 'bg-slate-800 text-slate-200 border-slate-700'
    }
  }

  switch (asset.kind) {
    case 'generated_video':
      return {
        label: 'FFmpeg 成片',
        className: 'bg-sky-500/15 text-sky-300 border-sky-500/35'
      }
    case 'jianying_draft':
      return {
        label: '降级素材包',
        className: 'bg-amber-500/15 text-amber-300 border-amber-500/35'
      }
    case 'raw_footage':
      return {
        label: '工厂实拍视频',
        className: 'bg-slate-800 text-slate-300 border-slate-700'
      }
    case 'product_image':
      return {
        label: '商品实拍图',
        className: 'bg-slate-800 text-slate-300 border-slate-700'
      }
    case 'audio':
      return {
        label: '音频素材',
        className: 'bg-slate-800 text-slate-300 border-slate-700'
      }
  }
}

export type ProgressTone = 'running' | 'blocked' | 'failed' | 'waiting' | 'success' | 'idle'

export interface ProgressLine {
  tone: ProgressTone
  text: string
}

function trimProgressText(text: string, max = 72): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  if (compact.length <= max) return compact
  return `${compact.slice(0, max - 1)}…`
}

export function buildProgressLine(input: {
  task: Task
  isRunning: boolean
  latestRun: AgentRun | null
  hasPendingApproval: boolean
  hasApprovedApproval: boolean
  publishRecordCount: number
  currentArtifact: Asset | null
}): ProgressLine {
  const { task, isRunning, latestRun, hasPendingApproval, hasApprovedApproval, publishRecordCount, currentArtifact } =
    input

  if (task.blockedReason?.trim()) {
    return { tone: 'blocked', text: `阻塞：${trimProgressText(task.blockedReason)}` }
  }

  if (isRunning || latestRun?.status === 'running') {
    if (latestRun) {
      const runtime = latestRun.modelUsed
        ? `${latestRun.runtimeId} · ${latestRun.modelUsed}`
        : latestRun.runtimeId
      return { tone: 'running', text: `正在执行（${runtime}），完成后自动更新产物与状态` }
    }
    return { tone: 'running', text: '已启动执行，正在等待运行记录写入' }
  }

  if (task.status === 'needs_you') {
    return { tone: 'waiting', text: '执行暂停，等待人工处理后继续' }
  }

  if (latestRun?.status === 'failed' && task.status !== 'review' && task.status !== 'done') {
    const reason = latestRun.errorMessage?.trim()
    return {
      tone: 'failed',
      text: reason
        ? `上次执行失败：${trimProgressText(reason)}`
        : '上次执行失败，可在详情中查看日志并重试'
    }
  }

  if (task.status === 'review') {
    const version = currentArtifact ? ` v${currentArtifact.versionNo}` : ''
    return { tone: 'waiting', text: `已产出${version}，等待人工验收` }
  }

  if (hasPendingApproval) {
    return { tone: 'waiting', text: '发布审批待处理，等待批准或驳回' }
  }

  if (hasApprovedApproval) {
    return { tone: 'waiting', text: '发布已批准，平台发布后请登记内容 ID' }
  }

  if (task.status === 'done') {
    return {
      tone: 'success',
      text:
        publishRecordCount > 0
          ? `已交付，已登记发布 ${publishRecordCount} 条`
          : '已交付'
    }
  }

  if (task.status === 'failed') {
    return { tone: 'failed', text: '任务失败，可在详情中查看运行记录' }
  }

  if (task.status === 'cancelled') {
    return { tone: 'idle', text: '任务已取消，历史产物保留' }
  }

  if (task.status === 'todo') {
    const deliverable = task.deliverable?.trim()
    return {
      tone: 'idle',
      text: deliverable ? `待启动：${trimProgressText(deliverable)}` : '待启动，尚未安排执行'
    }
  }

  return { tone: 'running', text: '进行中' }
}
