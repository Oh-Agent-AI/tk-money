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

// 角色徽标是身份色而非状态色：每个角色固定一种色相，浅色主题换成同色系的深色文字
export const ROLE_META: Record<AgentRole, { label: string; className: string }> = {
  coordinator: {
    label: '总控 Coordinator',
    className:
      'bg-indigo-500/15 text-indigo-300 border-indigo-500/30 [.theme-light_&]:bg-indigo-50 [.theme-light_&]:text-indigo-700 [.theme-light_&]:border-indigo-200'
  },
  research: {
    label: '爆款拆解 Research',
    className:
      'bg-sky-500/15 text-sky-300 border-sky-500/30 [.theme-light_&]:bg-sky-50 [.theme-light_&]:text-sky-700 [.theme-light_&]:border-sky-200'
  },
  creative: {
    label: '创意编导 Creative',
    className:
      'bg-fuchsia-500/15 text-fuchsia-300 border-fuchsia-500/30 [.theme-light_&]:bg-fuchsia-50 [.theme-light_&]:text-fuchsia-700 [.theme-light_&]:border-fuchsia-200'
  },
  compliance: {
    label: '合规风控 Compliance',
    className:
      'bg-amber-500/15 text-amber-300 border-amber-500/30 [.theme-light_&]:bg-amber-50 [.theme-light_&]:text-amber-700 [.theme-light_&]:border-amber-200'
  },
  channel_tiktok: {
    label: 'TikTok 渠道',
    className:
      'bg-cyan-500/15 text-cyan-300 border-cyan-500/30 [.theme-light_&]:bg-cyan-50 [.theme-light_&]:text-cyan-700 [.theme-light_&]:border-cyan-200'
  },
  channel_youtube: {
    label: 'YouTube 渠道',
    className:
      'bg-rose-500/15 text-rose-300 border-rose-500/30 [.theme-light_&]:bg-rose-50 [.theme-light_&]:text-rose-700 [.theme-light_&]:border-rose-200'
  },
  channel_x: {
    label: 'X 渠道',
    className:
      'bg-slate-500/15 text-slate-200 border-slate-500/30 [.theme-light_&]:bg-slate-100 [.theme-light_&]:text-slate-700 [.theme-light_&]:border-slate-200'
  },
  channel_xiaohongshu: {
    label: '小红书渠道',
    className:
      'bg-rose-500/15 text-rose-200 border-rose-500/30 [.theme-light_&]:bg-rose-50 [.theme-light_&]:text-rose-700 [.theme-light_&]:border-rose-200'
  },
  channel_discourse: {
    label: 'Discourse 渠道',
    className:
      'bg-amber-500/15 text-amber-200 border-amber-500/30 [.theme-light_&]:bg-amber-50 [.theme-light_&]:text-amber-800 [.theme-light_&]:border-amber-200'
  },
  growth_analyst: {
    label: '增长复盘 Analyst',
    className:
      'bg-emerald-500/15 text-emerald-300 border-emerald-500/30 [.theme-light_&]:bg-emerald-50 [.theme-light_&]:text-emerald-700 [.theme-light_&]:border-emerald-200'
  }
}

export const TASK_STATUS_META: Record<
  TaskStatus,
  { label: string; badgeClass: string; dotClass: string }
> = {
  todo: {
    label: '待开始',
    badgeClass: 'bg-surface text-fg-subtle border-border',
    dotClass: 'bg-fg-muted'
  },
  running: {
    label: '进行中',
    badgeClass: 'bg-info-surface text-info-fg border-info-fg/30',
    dotClass: 'bg-sky-400'
  },
  needs_you: {
    label: '进行中 · 等待人工',
    badgeClass: 'bg-warning-surface text-warning-fg border-warning-fg/30',
    dotClass: 'bg-amber-400'
  },
  review: {
    label: '待验收',
    badgeClass:
      'bg-violet-500/15 text-violet-300 border-violet-500/35 [.theme-light_&]:bg-violet-50 [.theme-light_&]:text-violet-700 [.theme-light_&]:border-violet-200',
    dotClass: 'bg-violet-400'
  },
  done: {
    label: '已完成',
    badgeClass: 'bg-success-surface text-success-fg border-success-fg/30',
    dotClass: 'bg-emerald-400'
  },
  failed: {
    label: '失败',
    badgeClass: 'bg-danger-surface text-danger-fg border-danger-fg/30',
    dotClass: 'bg-rose-400'
  },
  cancelled: {
    label: '已取消',
    badgeClass: 'bg-surface text-fg-muted border-border',
    dotClass: 'bg-border'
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
  queued: { label: '排队中', className: 'bg-surface text-fg-subtle border-border' },
  running: { label: '运行中', className: 'bg-info-surface text-info-fg border-info-fg/30' },
  succeeded: { label: '成功', className: 'bg-success-surface text-success-fg border-success-fg/30' },
  failed: { label: '失败', className: 'bg-danger-surface text-danger-fg border-danger-fg/30' },
  cancelled: { label: '已取消', className: 'bg-surface text-fg-subtle border-border' }
}

export function getRuntimeBadgeClass(runtimeId: RuntimeProviderId): string {
  if (runtimeId === 'local_builtin') {
    return 'bg-surface text-fg-subtle border-border'
  }
  if (runtimeId === 'cli_mmx') {
    return 'bg-fuchsia-500/15 text-fuchsia-300 border-fuchsia-500/30 [.theme-light_&]:bg-fuchsia-50 [.theme-light_&]:text-fuchsia-700 [.theme-light_&]:border-fuchsia-200'
  }
  return 'bg-info-surface text-info-fg border-info-fg/30'
}

export const APPROVAL_STATUS_META: Record<ApprovalStatus, { label: string; className: string }> = {
  pending: { label: '待审批', className: 'bg-warning-surface text-warning-fg border-warning-fg/30' },
  approved: {
    label: '已批准，待人工发布',
    className: 'bg-success-surface text-success-fg border-success-fg/30'
  },
  rejected: { label: '已驳回', className: 'bg-danger-surface text-danger-fg border-danger-fg/30' },
  invalidated: {
    label: '已失效（需重新审批）',
    className: 'bg-danger-surface text-danger-fg border-danger-fg/30'
  },
  resolved: {
    label: '已裁决',
    className: 'bg-success-surface text-success-fg border-success-fg/30'
  }
}

export const AUDIT_DECISION_META: Record<
  AuditLog['decision'],
  { label: string; className: string }
> = {
  allowed: { label: '放行', className: 'bg-success-surface text-success-fg border-success-fg/30' },
  blocked: { label: '拦截', className: 'bg-danger-surface text-danger-fg border-danger-fg/30' },
  needs_you: { label: '需人工', className: 'bg-warning-surface text-warning-fg border-warning-fg/30' }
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
  return d.toLocaleString('zh-CN', { hour12: false })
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
      className: 'bg-danger-surface text-danger-fg border-danger-fg/30'
    }
  }
  if (asset.verificationStatus === 'unplayable') {
    return {
      label: '不可播放',
      className: 'bg-danger-surface text-danger-fg border-danger-fg/30'
    }
  }
  if (asset.verificationStatus === 'pending_verification') {
    return {
      label: asset.outputLabel ? `${asset.outputLabel} · 待核验` : '待核验',
      className: 'bg-danger-surface text-danger-fg border-danger-fg/30'
    }
  }

  const label = asset.outputLabel?.trim()
  if (label) {
    if (label.includes('可编辑剪映草稿')) {
      return {
        label,
        className: 'bg-success-surface text-success-fg border-success-fg/30'
      }
    }
    if (label.includes('FFmpeg') || label.includes('成片')) {
      return {
        label,
        className: 'bg-info-surface text-info-fg border-info-fg/30'
      }
    }
    if (label.includes('降级') || label.includes('素材包')) {
      return {
        label,
        className: 'bg-warning-surface text-warning-fg border-warning-fg/30'
      }
    }
    if (label.includes('待核验') || label.includes('缺失')) {
      return {
        label,
        className: 'bg-danger-surface text-danger-fg border-danger-fg/30'
      }
    }
    return {
      label,
      className: 'bg-surface text-foreground border-border'
    }
  }

  switch (asset.kind) {
    case 'generated_video':
      return {
        label: 'FFmpeg 成片',
        className: 'bg-info-surface text-info-fg border-info-fg/30'
      }
    case 'jianying_draft':
      return {
        label: '降级素材包',
        className: 'bg-warning-surface text-warning-fg border-warning-fg/30'
      }
    case 'raw_footage':
      return {
        label: '工厂实拍视频',
        className: 'bg-surface text-fg-subtle border-border'
      }
    case 'product_image':
      return {
        label: '商品实拍图',
        className: 'bg-surface text-fg-subtle border-border'
      }
    case 'audio':
      return {
        label: '音频素材',
        className: 'bg-surface text-fg-subtle border-border'
      }
    case 'document':
      return {
        label: '文档交付',
        className: 'bg-surface text-foreground border-border'
      }
    case 'image':
      return { label: '图片交付', className: 'bg-surface text-foreground border-border' }
    case 'structured_data':
      return { label: '结构化数据', className: 'bg-surface text-foreground border-border' }
    case 'content_package':
      return { label: '内容包', className: 'bg-surface text-foreground border-border' }
    case 'text':
      return {
        label: '文本交付',
        className: 'bg-surface text-foreground border-border'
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
    if (!currentArtifact) {
      return { tone: 'waiting', text: '已移至待验收，尚未关联交付产物' }
    }
    return { tone: 'waiting', text: `已产出 v${currentArtifact.versionNo}，等待人工验收` }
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
