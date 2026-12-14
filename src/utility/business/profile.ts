import type {
  BusinessDomain,
  BusinessGoal,
  BusinessProfile,
  CreateProjectInput,
  Project,
  ProjectPurpose
} from '../../shared/contracts'

const DOMAINS = new Set<BusinessDomain>([
  'ecommerce',
  'saas_growth',
  'website_monetization',
  'creator'
])

const GOALS = new Set<BusinessGoal>(['awareness', 'traffic', 'conversion', 'revenue'])

const PURPOSES = new Set<ProjectPurpose>(['commerce', 'promotion'])

export function legacyBusinessProfile(): BusinessProfile {
  return {
    domain: 'ecommerce',
    goal: null,
    skillIds: [],
    knowledgeRefs: [],
    purpose: 'commerce'
  }
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
}

export function businessProfileFromInput(
  input: NonNullable<CreateProjectInput['businessProfile']>
): BusinessProfile {
  if (!DOMAINS.has(input.domain)) {
    throw new Error(`未知经营领域「${String(input.domain)}」。`)
  }
  const goal = input.goal == null ? null : input.goal
  if (goal != null && !GOALS.has(goal)) {
    throw new Error(`未知经营目标「${String(goal)}」。可选：认知、流量、转化、收入，或留空待确认。`)
  }
  const purpose =
    input.purpose && PURPOSES.has(input.purpose)
      ? input.purpose
      : input.domain === 'ecommerce'
        ? 'commerce'
        : 'promotion'
  return {
    domain: input.domain,
    goal,
    skillIds: stringList(input.skillIds),
    knowledgeRefs: stringList(input.knowledgeRefs),
    purpose
  }
}

export function serializeBusinessProfile(profile: BusinessProfile): string {
  return JSON.stringify({
    domain: profile.domain,
    goal: profile.goal,
    skillIds: profile.skillIds,
    knowledgeRefs: profile.knowledgeRefs,
    purpose: profile.purpose
  })
}

/**
 * A missing column or NULL JSON is a historical project: ecommerce behavior,
 * goal not stored. A present JSON object is an explicit profile, even when goal is null.
 */
export function readBusinessProfile(raw: unknown): { profile: BusinessProfile; legacy: boolean } {
  if (raw == null || raw === '') {
    return { profile: legacyBusinessProfile(), legacy: true }
  }
  let parsed: unknown
  try {
    parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
  } catch {
    return { profile: legacyBusinessProfile(), legacy: true }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { profile: legacyBusinessProfile(), legacy: true }
  }
  const rec = parsed as Record<string, unknown>
  const domain = DOMAINS.has(rec.domain as BusinessDomain)
    ? (rec.domain as BusinessDomain)
    : 'ecommerce'
  const goal =
    rec.goal == null || rec.goal === ''
      ? null
      : GOALS.has(rec.goal as BusinessGoal)
        ? (rec.goal as BusinessGoal)
        : null
  const purpose = PURPOSES.has(rec.purpose as ProjectPurpose)
    ? (rec.purpose as ProjectPurpose)
    : domain === 'ecommerce'
      ? 'commerce'
      : 'promotion'
  return {
    profile: {
      domain,
      goal,
      skillIds: stringList(rec.skillIds),
      knowledgeRefs: stringList(rec.knowledgeRefs),
      purpose
    },
    legacy: false
  }
}

/** Historical rows and explicit ecommerce projects keep the video commerce baseline. */
export function usesEcommerceBaseline(project: Pick<Project, 'businessProfile' | 'businessProfileLegacy'>): boolean {
  return project.businessProfileLegacy || project.businessProfile.domain === 'ecommerce'
}
