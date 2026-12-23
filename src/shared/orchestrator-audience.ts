/** V1.5 项目聊天受众与总控会话键。宿主判定，界面和模型不能自报。 */

export const MESSAGE_AUDIENCES = ['team', 'control', 'private'] as const
export type MessageAudience = (typeof MESSAGE_AUDIENCES)[number]

/** D-1：新的用户消息默认团队可读。改默认只动这一处。 */
export const DEFAULT_USER_MESSAGE_AUDIENCE: MessageAudience = 'team'

export const ORCHESTRATOR_CONTEXT_KEYS = {
  team: 'orchestrator:main_chat',
  control: 'orchestrator:control',
  private: 'orchestrator:private'
} as const

export type OrchestratorContextKey = (typeof ORCHESTRATOR_CONTEXT_KEYS)[MessageAudience]

const AUDIENCE_RANK: Record<MessageAudience, number> = {
  team: 0,
  control: 1,
  private: 2
}

export function isMessageAudience(value: unknown): value is MessageAudience {
  return value === 'team' || value === 'control' || value === 'private'
}

export function parseMessageAudience(value: unknown, fallback: MessageAudience = 'private'): MessageAudience {
  return isMessageAudience(value) ? value : fallback
}

/** 取更窄的受众。private 窄于 control，control 窄于 team。 */
export function narrowerAudience(left: MessageAudience, right: MessageAudience): MessageAudience {
  return AUDIENCE_RANK[left] >= AUDIENCE_RANK[right] ? left : right
}

/** 回复不得比来源更宽。 */
export function audienceAtLeast(requested: MessageAudience, floor: MessageAudience): MessageAudience {
  return narrowerAudience(requested, floor)
}

export function readableAudiences(turnAudience: MessageAudience): readonly MessageAudience[] {
  if (turnAudience === 'private') return ['team', 'control', 'private']
  if (turnAudience === 'control') return ['team', 'control']
  return ['team']
}

export function audienceReadableInTurn(messageAudience: MessageAudience, turnAudience: MessageAudience): boolean {
  return readableAudiences(turnAudience).includes(messageAudience)
}

export function orchestratorContextKey(audience: MessageAudience): OrchestratorContextKey {
  return ORCHESTRATOR_CONTEXT_KEYS[audience]
}

export function isOrchestratorContextKey(value: string | null | undefined): value is OrchestratorContextKey {
  return value === ORCHESTRATOR_CONTEXT_KEYS.team
    || value === ORCHESTRATOR_CONTEXT_KEYS.control
    || value === ORCHESTRATOR_CONTEXT_KEYS.private
}

export function projectConversationKey(projectId: string): string {
  return `group:${projectId}`
}

export function isUserVisibleRestrictedAudience(audience: MessageAudience): boolean {
  return audience === 'control' || audience === 'private'
}
