import { randomUUID } from 'node:crypto'
import {
  DEFAULT_STAGE_CAPABILITIES,
  type AccountCapabilities,
  type AccountStage,
  type AccountTrack,
  type CreateAccountTrackInput,
  type Platform
} from '../../shared/contracts'
import { normalizeHttpUrl } from '../../shared/landing-url'
import { assertCreatableAccount } from '../../shared/platform-registry'
import { newId, nowIso, type SqlRow } from './store-shared'
import { rowToAccountTrack } from './rows'
import type { AdeStore } from './store'

function defaultObjectiveFor(
  platform: Platform,
  stage: AccountStage
): { title: string; target: number; unit: string } {
  // TikTok and YouTube keep the historical stage targets. Other platforms do not
  // invent follower or GMV numbers; stage only says whether the account is ready.
  if (platform !== 'tiktok' && platform !== 'youtube_shorts') {
    switch (stage) {
      case 'setup':
        return { title: '完成登录、代理与环境分区就绪', target: 1, unit: '项' }
      case 'paused':
        return { title: '人工排查风控/验证码并确认恢复', target: 1, unit: '次' }
      default:
        return { title: '账号可发布；经营目标待确认', target: 1, unit: '项' }
    }
  }
  switch (stage) {
    case 'setup':
      return { title: '完成登录、代理与环境分区就绪', target: 1, unit: '项' }
    case 'warmup':
      return platform === 'youtube_shorts'
        ? { title: '冷启动冲刺 YPP 1,000 订阅（不挂车）', target: 1000, unit: '订阅' }
        : { title: '14 天冷启动养号冲 1,000 粉（禁止挂车）', target: 1000, unit: '粉' }
    case 'limited':
      return platform === 'youtube_shorts'
        ? { title: '关联长视频导流测出 3 条高点击短片', target: 3, unit: '条' }
        : { title: '7 天限额挂车测出 3 条完播 > 30% 爆款', target: 3, unit: '条' }
    case 'selling':
      return { title: '日均挂车 GMV 稳定放量', target: 500, unit: 'USD' }
    case 'scaling':
      return { title: '高潜素材投流 ROAS 稳定 > 2.5', target: 2.5, unit: 'ROAS' }
    case 'paused':
      return { title: '人工排查风控/验证码并确认恢复', target: 1, unit: '次' }
  }
}

// ==================== Account Tracks ====================

export function listAccountTracks(store: AdeStore, projectId: string): AccountTrack[] {
  const rows = store.db
    .prepare('SELECT * FROM account_tracks WHERE project_id = ? ORDER BY created_at ASC')
    .all(projectId) as SqlRow[]
  return rows.map(rowToAccountTrack)
}

export function getAccountTrack(store: AdeStore, accountId: string): AccountTrack | null {
  const row = store.db
    .prepare('SELECT * FROM account_tracks WHERE id = ?')
    .get(accountId) as SqlRow | undefined
  return row ? rowToAccountTrack(row) : null
}

export function createAccountTrack(store: AdeStore, input: CreateAccountTrackInput): AccountTrack {
  const profile = assertCreatableAccount(input.platform, input.accountKind)
  const project = store.db
    .prepare('SELECT name, single_account FROM projects WHERE id = ?')
    .get(input.projectId) as { name?: string; single_account?: number } | undefined
  if (!project) {
    throw new Error(`项目不存在：${input.projectId}`)
  }
  if (Number(project.single_account ?? 0) === 1) {
    const existing = listAccountTracks(store, input.projectId)
    if (existing.length > 0) {
      throw new Error(
        `项目「${project.name ?? input.projectId}」按一个项目一个账号创建，已经有账号「${existing[0].name}」。请另建项目，而不是再添加账号。`
      )
    }
  }

  const rawKey = randomUUID().replace(/-/g, '').slice(0, 12)
  const id = `acct_${rawKey}`
  const partitionId = `persist:acct_${id}`
  const stage: AccountStage = input.stage ?? 'setup'
  const capabilities: AccountCapabilities = { ...DEFAULT_STAGE_CAPABILITIES[stage] }
  if (!profile.supportsProductAttachment) {
    capabilities.canAttachProduct = false
  }
  capabilities.canSpendAds = false
  capabilities.canAutoPublish = false
  const defaultObj = defaultObjectiveFor(input.platform, stage)
  const now = nowIso()
  const landingUrlOverride = input.landingUrlOverride?.trim()
    ? normalizeHttpUrl(input.landingUrlOverride)
    : null

  store.db
    .prepare(
      `INSERT INTO account_tracks (
        id, project_id, name, platform, account_kind, partition_id, proxy_url,
        stage, objective_title, objective_target, objective_current, objective_unit,
        daily_publish_limit, min_publish_interval_min, daily_budget_usd,
        capabilities_json, status_light, landing_url_override, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      input.projectId,
      input.name,
      input.platform,
      input.accountKind,
      partitionId,
      input.proxyUrl ?? null,
      stage,
      input.objectiveTitle ?? defaultObj.title,
      input.objectiveTarget ?? defaultObj.target,
      input.objectiveUnit ?? defaultObj.unit,
      input.dailyPublishLimit ?? 2,
      input.minPublishIntervalMin ?? 180,
      input.dailyBudgetUsd ?? 20,
      JSON.stringify(capabilities),
      stage === 'paused' ? 'needs_you' : 'idle',
      landingUrlOverride,
      now,
      now
    )

  store.db
    .prepare(
      `INSERT INTO stage_runs (id, account_track_id, from_stage, to_stage, note, created_at)
       VALUES (?, ?, NULL, ?, ?, ?)`
    )
    .run(newId('srun'), id, stage, '初始化账号轨道', now)

  return getAccountTrack(store, id)!
}

export function updateAccountStage(store: AdeStore, accountId: string, stage: AccountStage, note?: string): AccountTrack {
  const existing = getAccountTrack(store, accountId)
  if (!existing) {
    throw new Error(`AccountTrack not found: ${accountId}`)
  }

  const capabilities: AccountCapabilities = { ...DEFAULT_STAGE_CAPABILITIES[stage] }
  const now = nowIso()
  const statusLight: AccountTrack['statusLight'] =
    stage === 'paused'
      ? 'needs_you'
      : existing.statusLight === 'needs_you'
        ? 'idle'
        : existing.statusLight

  store.db
    .prepare(
      `UPDATE account_tracks
       SET stage = ?, capabilities_json = ?, status_light = ?, updated_at = ?
       WHERE id = ?`
    )
    .run(stage, JSON.stringify(capabilities), statusLight, now, accountId)

  if (!capabilities.canPublish) {
    store.db.prepare(
      `UPDATE approvals SET status = 'invalidated', invalidated_reason = '账号发布权限已关闭',
         resolved_at = COALESCE(resolved_at, ?)
       WHERE account_track_id = ? AND kind = 'publish_confirm' AND status IN ('pending', 'approved')
         AND task_id NOT IN (SELECT task_id FROM publish_records)`
    ).run(now, accountId)
  }

  store.db
    .prepare(
      `INSERT INTO stage_runs (id, account_track_id, from_stage, to_stage, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    .run(newId('srun'), accountId, existing.stage, stage, note ?? null, now)

  store.recordActivity({
    projectId: existing.projectId,
    accountTrackId: accountId,
    actor: 'user',
    action: 'account.stage_transition',
    eventType: 'account_stage_transition',
    decision: 'allowed',
    reason: `阶段变更: ${existing.stage} -> ${stage}${note ? ` (${note})` : ''}`,
    before: { stage: existing.stage },
    after: { stage },
    metadata: { fromStage: existing.stage, toStage: stage, note: note ?? null }
  })

  return getAccountTrack(store, accountId)!
}

export function updateAccountProxy(store: AdeStore, accountId: string, proxyUrl: string | null): AccountTrack {
  const existing = getAccountTrack(store, accountId)
  if (!existing) {
    throw new Error(`AccountTrack not found: ${accountId}`)
  }

  const now = nowIso()
  store.db
    .prepare('UPDATE account_tracks SET proxy_url = ?, updated_at = ? WHERE id = ?')
    .run(proxyUrl, now, accountId)

  store.recordAudit({
    projectId: existing.projectId,
    accountTrackId: accountId,
    actor: 'user',
    action: 'account.proxy_update',
    eventType: 'account_proxy_update',
    decision: 'allowed',
    reason: proxyUrl ? `更新代理配置` : '清除代理配置',
    metadataJson: JSON.stringify({ hasProxy: Boolean(proxyUrl) })
  })

  return getAccountTrack(store, accountId)!
}
