import type { AgentRole } from './contracts'

const AGENT_ROLE_LABELS: Record<AgentRole, string> = {
  coordinator: '协调',
  research: '研究',
  creative: '创意',
  compliance: '合规',
  channel_tiktok: 'TikTok 渠道',
  channel_youtube: 'YouTube 渠道',
  channel_x: 'X 渠道',
  channel_xiaohongshu: '小红书渠道',
  channel_discourse: 'Discourse 渠道',
  growth_analyst: '增长分析'
}

export function agentRoleLabel(role: AgentRole | string): string {
  return AGENT_ROLE_LABELS[role as AgentRole] ?? role
}
