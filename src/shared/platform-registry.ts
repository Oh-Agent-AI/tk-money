import type {
  AccountKind,
  AgentRole,
  Platform,
  PlatformProfile
} from './contracts'

/**
 * One registry for every platform the product can name.
 * Opened platforms can be selected when creating an account.
 * A closed platform stays in the same list so opening it later is a registry change.
 * Douyin is intentionally absent. Xiaohongshu is opened for this round.
 *
 * defaultLandingUrl stays null: no landing page has been verified in this change.
 * Existing TikTok and YouTube browser URLs are left at their call sites.
 * Ads spend is off on every row.
 */
export const PLATFORM_REGISTRY: readonly PlatformProfile[] = [
  {
    id: 'tiktok',
    label: 'TikTok',
    defaultLandingUrl: null,
    contentTypes: ['short_video'],
    supportedMetrics: ['followers', 'views', 'completion_rate', 'clicks', 'organic_gmv_usd'],
    skillIds: ['platform-tiktok'],
    accountKinds: ['tiktok_official', 'tiktok_marketing', 'tiktok_affiliate'],
    publishRole: 'channel_tiktok',
    supportsProductAttachment: true,
    adsSpendEnabled: false,
    opened: true
  },
  {
    id: 'youtube_shorts',
    label: 'YouTube Shorts',
    defaultLandingUrl: null,
    contentTypes: ['short_video'],
    supportedMetrics: ['followers', 'views', 'completion_rate', 'clicks'],
    skillIds: ['platform-youtube-shorts'],
    accountKinds: ['youtube_channel'],
    publishRole: 'channel_youtube',
    supportsProductAttachment: true,
    adsSpendEnabled: false,
    opened: true
  },
  {
    id: 'x',
    label: 'X',
    defaultLandingUrl: null,
    contentTypes: ['text', 'image_post'],
    supportedMetrics: ['followers', 'views', 'clicks'],
    skillIds: ['platform-x'],
    accountKinds: ['x_profile'],
    publishRole: 'channel_x',
    supportsProductAttachment: false,
    adsSpendEnabled: false,
    opened: true
  },
  {
    id: 'xiaohongshu',
    label: '小红书',
    defaultLandingUrl: null,
    contentTypes: ['text', 'image_post', 'short_video'],
    supportedMetrics: ['followers', 'views', 'clicks'],
    skillIds: ['platform-xiaohongshu'],
    accountKinds: ['xiaohongshu_profile'],
    publishRole: 'channel_xiaohongshu',
    supportsProductAttachment: false,
    adsSpendEnabled: false,
    opened: true
  },
  {
    id: 'discourse',
    label: 'Discourse',
    defaultLandingUrl: null,
    contentTypes: ['article', 'text'],
    supportedMetrics: ['views', 'clicks'],
    skillIds: [],
    accountKinds: ['discourse_site'],
    publishRole: 'channel_discourse',
    supportsProductAttachment: false,
    adsSpendEnabled: false,
    opened: true
  },
  {
    id: 'owned_site',
    label: '自建站',
    defaultLandingUrl: null,
    contentTypes: ['article', 'text'],
    supportedMetrics: ['views', 'clicks'],
    skillIds: [],
    accountKinds: ['owned_site_account'],
    publishRole: null,
    supportsProductAttachment: false,
    adsSpendEnabled: false,
    opened: false
  }
]

const REGISTRY_BY_ID = new Map<string, PlatformProfile>(
  PLATFORM_REGISTRY.map((profile) => [profile.id, profile])
)

export const ACCOUNT_KIND_LABEL: Record<AccountKind, string> = {
  tiktok_official: 'TikTok 官方店号',
  tiktok_marketing: 'TikTok 营销矩阵号',
  tiktok_affiliate: 'TikTok 达人带货号',
  youtube_channel: 'YouTube Shorts 频道',
  x_profile: 'X 账号',
  xiaohongshu_profile: '小红书账号',
  discourse_site: 'Discourse 站点',
  owned_site_account: '自建站账号'
}

export function listOpenedPlatforms(): PlatformProfile[] {
  return PLATFORM_REGISTRY.filter((profile) => profile.opened)
}

export function getPlatformProfile(platform: string): PlatformProfile | null {
  return REGISTRY_BY_ID.get(platform) ?? null
}

export function unknownPlatformMessage(platform: string): string {
  const parts = PLATFORM_REGISTRY.map((profile) =>
    profile.opened ? `${profile.label}（已开放）` : `${profile.label}（已注册，本轮未开放）`
  )
  return `未知平台「${platform}」。注册表里现有：${parts.join('、')}。抖音不在注册表中。`
}

export function closedPlatformMessage(profile: PlatformProfile): string {
  const opened = listOpenedPlatforms()
    .map((item) => item.label)
    .join('、')
  return `平台「${profile.label}」已在注册表中，但本轮未作为试点开放。当前可以创建的平台：${opened}。`
}

export function assertCreatableAccount(platform: string, accountKind: string): PlatformProfile {
  const profile = getPlatformProfile(platform)
  if (!profile) {
    throw new Error(unknownPlatformMessage(platform))
  }
  if (!profile.opened) {
    throw new Error(closedPlatformMessage(profile))
  }
  if (!profile.accountKinds.includes(accountKind as AccountKind)) {
    const kinds = profile.accountKinds.map((kind) => ACCOUNT_KIND_LABEL[kind] ?? kind).join('、')
    throw new Error(
      `账号类型「${accountKind}」不属于平台「${profile.label}」。可用类型：${kinds}。`
    )
  }
  if (!profile.publishRole) {
    throw new Error(`平台「${profile.label}」还没有发布角色，不能创建账号。`)
  }
  return profile
}

export function requireKnownPlatform(platform: string): PlatformProfile {
  const profile = getPlatformProfile(platform)
  if (!profile) {
    throw new Error(unknownPlatformMessage(platform))
  }
  return profile
}

export function channelRoleForPlatform(platform: string): AgentRole {
  const profile = requireKnownPlatform(platform)
  if (!profile.publishRole) {
    throw new Error(
      `平台「${profile.label}」没有可发布的渠道角色。${profile.opened ? '' : closedPlatformMessage(profile)}`.trim()
    )
  }
  return profile.publishRole
}

/**
 * Configured landing URL only. Returns null when neither the account nor the
 * registry has a checked URL. Callers that still show TikTok or YouTube keep
 * their existing hardcoded pages themselves.
 */
export function accountLandingUrl(
  platform: string,
  override: string | null | undefined
): string | null {
  const trimmed = override?.trim()
  if (trimmed) return trimmed
  return getPlatformProfile(platform)?.defaultLandingUrl ?? null
}

/**
 * Preserve the old short labels for TikTok and YouTube. Other platforms use
 * the registry label so they are not displayed as YouTube.
 */
export function platformDisplayLabel(
  platform: string,
  youtubeLabel: string,
  tiktokLabel = 'TikTok'
): string {
  if (platform === 'tiktok') return tiktokLabel
  if (platform === 'youtube_shorts') return youtubeLabel
  return getPlatformProfile(platform)?.label ?? platform
}

export function isRegisteredPlatform(platform: string): platform is Platform {
  return REGISTRY_BY_ID.has(platform)
}
