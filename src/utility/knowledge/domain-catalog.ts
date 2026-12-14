import type { AgentRole, Project } from '../../shared/contracts'

interface DomainKnowledge {
  id: string
  title: string
  version: string
  source: string
  body: string
  roles: readonly AgentRole[]
}

const SAAS: DomainKnowledge = {
  id: 'saas-promotion',
  title: 'SaaS 推广的首轮观测',
  version: '1',
  source: 'docs/TK_MONEY_GENERALIZED_BUSINESS_LOOP_MVP_V0.2.md §7–11',
  roles: ['coordinator', 'creative', 'research', 'compliance', 'growth_analyst'],
  body: [
    '先确认目标用户、使用场景、证据和一个可核验的经营目标。用户没提供的产品能力、客户、价格和表现不能写成事实。',
    '第一轮选一个明确的行动号召和一项可检验假设。保留待发正文、链接和内容包版本，后续数据关联真实发布 ID。',
    '区分平台曝光、点击与独立站访问。记录统计周期、来源和粒度，缺失保留未知。样本不足时仅提出下一轮假设，不承诺增长或归因。'
  ].join('\n')
}

const ECOMMERCE: DomainKnowledge = {
  id: 'ecommerce-video',
  title: '电商视频的产物与经营证据',
  version: '1',
  source: 'docs/TK_MONEY_MVP_BUSINESS_LOOP_IMPLEMENTATION_PLAN_V0.1.md §5.2–5.5',
  roles: ['research', 'creative', 'compliance', 'coordinator'],
  body: [
    '分镜保留来源和版本。制作时以实际商品素材核对外观、颜色、用途和声明，竞品证据只用于结构研究。',
    '成片应可解码、满足约定尺寸和时长、无占位。可播放性属于技术检查，画面是否符合经营目标仍由人验收。',
    '以验收过的成片版本发起人工发布审批。记录真实发布回执、实际观测窗口和费用；未采集值不能充作零。'
  ].join('\n')
}

export function selectDomainKnowledge(
  project: Pick<Project, 'businessProfile' | 'businessProfileLegacy'> | null,
  role?: AgentRole
): { entries: DomainKnowledge[]; unavailable: string[] } {
  if (!project) return { entries: [], unavailable: [] }
  const domain = project.businessProfile.domain
  const entry = project.businessProfileLegacy || domain === 'ecommerce'
    ? ECOMMERCE
    : domain === 'saas_growth' ? SAAS : null
  // Built-in public documents are selected by domain. Unrecognized text is a reference,
  // never a local path to read and never another project's private memory.
  const unavailable = [...new Set(project.businessProfile.knowledgeRefs)].filter((id) => id !== entry?.id)
  return { entries: entry && (!role || entry.roles.includes(role)) ? [entry] : [], unavailable }
}

export function defaultDomainSkillIds(
  project: Pick<Project, 'businessProfile'>,
  role: AgentRole
): string[] {
  if (project.businessProfile.domain !== 'saas_growth') return []
  if (role === 'research' || role === 'growth_analyst' || role === 'compliance') return ['growth-analysis']
  if (role === 'creative' || role === 'coordinator') return ['content-copywriting']
  return []
}
