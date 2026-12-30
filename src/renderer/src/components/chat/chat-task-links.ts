import type { AgentRole, BotMessage, Task, TaskStatus } from '@shared/contracts'
import type { ChatMessage } from '@shared/chat/contracts'

export interface LinkedTaskChip {
  taskId: string
  title: string
  status: TaskStatus | null
  agentRole: AgentRole | null
}

const TASK_ID_TOKEN_RE = /\btask_[a-zA-Z0-9_-]{6,}\b/g
const STRUCTURED_BOT_KINDS = new Set<BotMessage['kind']>([
  'plan',
  'progress',
  'needs_you',
  'report',
  'retro'
])

export function extractLinkedTasksForMessage(input: {
  message: ChatMessage
  sourceBot: BotMessage | null
  tasks?: readonly Task[]
  currentTaskId?: string | null
  structuredOnly: boolean
  plainText: string
}): LinkedTaskChip[] {
  const { message, sourceBot, tasks = [], currentTaskId, structuredOnly, plainText } = input
  if (message.author.kind === 'user' || structuredOnly) return []
  if (sourceBot && STRUCTURED_BOT_KINDS.has(sourceBot.kind)) return []

  const taskById = new Map<string, Task>()
  for (const task of tasks) taskById.set(task.id, task)

  const seen = new Set<string>()
  const chips: LinkedTaskChip[] = []

  const pushTask = (taskId: string | null | undefined, fallbackLabel?: string): void => {
    if (!taskId) return
    const normalized = taskId.trim()
    if (!normalized || normalized === currentTaskId || seen.has(normalized)) return
    const task = taskById.get(normalized)
    if (!task && !fallbackLabel) return
    seen.add(normalized)
    chips.push({
      taskId: normalized,
      title: task?.title ?? fallbackLabel ?? normalized,
      status: task?.status ?? null,
      agentRole: task?.agentRole ?? null
    })
  }

  for (const action of sourceBot?.actions ?? []) {
    if (action.type === 'open_task' && action.taskId) {
      pushTask(action.taskId, action.label && action.label !== '查看任务' ? action.label : undefined)
    }
  }

  if (message.taskId) {
    pushTask(message.taskId)
  }

  if (plainText) {
    for (const match of plainText.matchAll(TASK_ID_TOKEN_RE)) {
      const token = match[0]
      if (taskById.has(token)) {
        pushTask(token)
      }
    }
  }

  return chips
}
