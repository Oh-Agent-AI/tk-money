/**
 * V1.4 R4 SK-02：技能目录只有“是否适合当前任务参考”的判断，不是权限判断。
 *
 * - 有账号：平台与阶段范围都必须匹配（空数组表示不限）。
 * - 无账号：平台/阶段范围只用来描述适用场景；没有账号并不阻止阅读公开平台指南，
 *   更加不会因此获得任何账号、发布、花费或工作区权限。权限仍由宿主契约和授权决定。
 *
 * Planner、Worker 与 Manager 校验共用这一份解析，避免「规划拒绝、执行接受」的分叉。
 */
export const SKILL_APPLICABILITY_ACCOUNTLESS_NOTE =
  '无账号任务：平台/阶段范围只描述适用场景，可参考已加载的公开方法指南；不授予账号或外部动作权限'

export interface SkillApplicability {
  applicable: boolean
  /** true 表示没有账号范围可校验，仅按公开参考资料处理。 */
  accountless: boolean
  platformMatches: boolean
  stageMatches: boolean
  /** 面向模型和用户的可解释原因；适用时也有说明。 */
  reason: string | null
}

type SkillScopeShape = { platforms: readonly string[]; stages: readonly string[] }
type AccountShape = { platform: string; stage: string }

export function resolveSkillApplicability(
  skill: SkillScopeShape,
  account: AccountShape | null | undefined
): SkillApplicability {
  if (!account) {
    return {
      applicable: true,
      accountless: true,
      platformMatches: true,
      stageMatches: true,
      reason: SKILL_APPLICABILITY_ACCOUNTLESS_NOTE
    }
  }
  const platformMatches = skill.platforms.length === 0 || skill.platforms.includes(account.platform)
  const stageMatches = skill.stages.length === 0 || skill.stages.includes(account.stage)
  const mismatches: string[] = []
  if (!platformMatches) {
    mismatches.push(`账号平台 ${account.platform} 不在技能平台范围 [${skill.platforms.join(', ')}] 内`)
  }
  if (!stageMatches) {
    mismatches.push(`账号阶段 ${account.stage} 不在技能阶段范围 [${skill.stages.join(', ')}] 内`)
  }
  return {
    applicable: mismatches.length === 0,
    accountless: false,
    platformMatches,
    stageMatches,
    reason: mismatches.length > 0 ? mismatches.join('；') : '账号平台与阶段符合技能声明范围'
  }
}

export function skillAppliesToAccount(
  skill: SkillScopeShape,
  account: AccountShape | null | undefined
): boolean {
  return resolveSkillApplicability(skill, account).applicable
}
