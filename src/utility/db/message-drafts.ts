/**
 * PEU V0.2 P0-3：解耦的群聊消息转草稿资产服务。
 *
 * 严格约束：
 * - 只负责受众校验（首期严格禁止将 private / control 消息复制为项目草稿）、原子写盘与登记 assets；
 * - 绝不修改 tasks.status、绝不修改 tasks.target_artifact_id、绝不隐式新建 Task；
 * - 默认写入应用管理的项目隔离目录 <dataDir>/projects/<projectId>/drafts/<assetId>.<md|txt>；
 *   若项目已配置 assetRootDir，经宿主 realpath 校验后写入 <realRoot>/drafts/<assetId>.<md|txt>；
 *   标题只用于展示（outputLabel / metadata），不可碰撞的 assetId 用于存储；
 * - 重复点击按 (project_id, sourceMessageId, COALESCE(task_id, ''), kind, sha256) 幂等去重；
 * - 若 DB 事务失败，立即清理已落盘文件；清理失败则记录孤儿文件审计日志。
 */
import { isRowAllowedInProjectAudience } from './team-collaboration'
import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { join, resolve, sep } from 'node:path'
import type { Asset, SaveMessageDraftInput, SaveMessageDraftResult } from '../../shared/contracts'
import { parseMessageAudience } from '../../shared/orchestrator-audience'
import { createAsset, getAsset, getNextAssetVersion } from './assets'
import { isPathReadable, newId, withTransaction, type SqlRow } from './store-shared'
import type { AdeStore } from './store'

function resolveDraftsDirectory(
  projectId: string,
  assetRootDir: string,
  dataDir: string
): string {
  const configured = assetRootDir.trim()
  if (configured) {
    if (!existsSync(configured)) {
      throw new Error(`DRAFT_ASSET_DIR_INVALID：项目素材目录不存在：${configured}`)
    }
    let st
    try {
      st = statSync(configured)
    } catch {
      throw new Error(`DRAFT_ASSET_DIR_INVALID：无法访问项目素材目录：${configured}`)
    }
    if (!st.isDirectory()) {
      throw new Error(`DRAFT_ASSET_DIR_INVALID：项目素材路径不是目录：${configured}`)
    }
    const realRoot = realpathSync(configured)
    const draftsDir = resolve(join(realRoot, 'drafts'))
    if (draftsDir !== join(realRoot, 'drafts') || !draftsDir.startsWith(realRoot + sep)) {
      throw new Error('DRAFT_ASSET_DIR_INVALID：草稿目录越界，已拒绝写入')
    }
    return draftsDir
  }
  const base = resolve(dataDir)
  const draftsDir = resolve(join(base, 'projects', projectId, 'drafts'))
  if (!draftsDir.startsWith(base + sep)) {
    throw new Error('DRAFT_ASSET_DIR_INVALID：默认草稿目录越界，已拒绝写入')
  }
  return draftsDir
}

function findExistingDraftAsset(
  store: AdeStore,
  projectId: string,
  sourceMessageId: string,
  taskId: string | null,
  kind: 'document' | 'text',
  sha256: string
): Asset | null {
  const row = store.db
    .prepare(
      `SELECT id FROM assets
        WHERE project_id = ?
          AND json_extract(metadata_json, '$.source') = 'team_message_draft'
          AND json_extract(metadata_json, '$.sourceMessageId') = ?
          AND COALESCE(task_id, '') = ?
          AND kind = ?
          AND sha256 = ?
        LIMIT 1`
    )
    .get(projectId, sourceMessageId, taskId ?? '', kind, sha256) as { id?: string } | undefined
  if (!row?.id) return null
  return getAsset(store, String(row.id))
}

function safeUnlink(store: AdeStore, projectId: string, taskId: string | null, filePath: string): void {
  try {
    if (existsSync(filePath)) unlinkSync(filePath)
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    try {
      store.recordAudit({
        projectId,
        taskId,
        actor: 'host',
        action: 'asset.draft_orphan_cleanup_failed',
        decision: 'blocked',
        reason: `草稿入库回滚后清理孤儿文件失败：${filePath}（${detail}）`,
        metadataJson: JSON.stringify({ filePath, error: detail })
      })
    } catch {
      // 避免掩盖原始数据库异常
    }
  }
}

export function saveMessageDraft(
  store: AdeStore,
  dataDir: string,
  input: SaveMessageDraftInput
): SaveMessageDraftResult {
  const projectId = typeof input.projectId === 'string' ? input.projectId.trim() : ''
  const messageId = typeof input.messageId === 'string' ? input.messageId.trim() : ''
  const title = typeof input.title === 'string' ? input.title.trim() : ''
  if (!projectId) throw new Error('DRAFT_INVALID：projectId 不能为空')
  if (!messageId) throw new Error('DRAFT_INVALID：messageId 不能为空')
  if (!title) throw new Error('DRAFT_INVALID：草稿标题不能为空')

  const project = store.getProject(projectId)
  if (!project) throw new Error(`DRAFT_PROJECT_NOT_FOUND：项目不存在：${projectId}`)

  const msgRow = store.db
    .prepare(
      `SELECT *
         FROM team_messages
        WHERE id = ? AND project_id = ?`
    )
    .get(messageId, projectId) as SqlRow | undefined
  if (!msgRow) {
    throw new Error(`DRAFT_MESSAGE_NOT_FOUND：消息不存在或不属于当前项目：${messageId}`)
  }

  const sourceAudience = parseMessageAudience(msgRow.audience, 'team')
  if (sourceAudience !== 'team' || !isRowAllowedInProjectAudience(store, msgRow)) {
    throw new Error('DRAFT_AUDIENCE_RESTRICTED：受限或私密消息首期禁止保存为项目草稿或复制到更宽受众')
  }

  let body = msgRow.body == null ? '' : String(msgRow.body).trim()
  if (!body && msgRow.source_id) {
    const bot = store.db
      .prepare('SELECT text, audience FROM bot_messages WHERE id = ? AND project_id = ?')
      .get(String(msgRow.source_id), projectId) as { text?: string | null; audience?: string | null } | undefined
    if (bot) {
      const botAudience = parseMessageAudience(bot.audience, 'private')
      if (botAudience !== 'team') {
        throw new Error('DRAFT_AUDIENCE_RESTRICTED：受限或私密消息首期禁止保存为项目草稿或复制到更宽受众')
      }
      body = bot.text == null ? '' : String(bot.text).trim()
    }
  }
  if (!body) {
    throw new Error('DRAFT_MESSAGE_EMPTY：原消息没有可保存的正文内容')
  }

  const taskId = input.taskId != null && String(input.taskId).trim() ? String(input.taskId).trim() : null
  if (taskId) {
    const task = store.getTask(taskId)
    if (!task || task.projectId !== projectId) {
      throw new Error(`DRAFT_TASK_INVALID：目标任务不存在或不属于当前项目：${taskId}`)
    }
  }

  const ext: 'md' | 'txt' = input.format === 'txt' ? 'txt' : 'md'
  const kind: 'document' | 'text' = ext === 'md' ? 'document' : 'text'
  const contentBuffer = Buffer.from(body, 'utf8')
  const sha256 = createHash('sha256').update(contentBuffer).digest('hex')

  // 先做一次只读幂等检查，避免重复点击不必要地写盘。
  const existingBeforeWrite = findExistingDraftAsset(store, projectId, messageId, taskId, kind, sha256)
  if (existingBeforeWrite && isPathReadable(existingBeforeWrite.filePath)) {
    return { asset: existingBeforeWrite, deduplicated: true }
  }

  // 解析来源回合与义务（仅作溯源元数据）
  let sourceTurnId: string | null = null
  let obligationId: string | null = null
  const sourceIdStr = msgRow.source_id == null ? '' : String(msgRow.source_id)
  if (String(msgRow.source_kind ?? '') === 'member_reply' && sourceIdStr.startsWith('member_work_turn:')) {
    const match = /^member_work_turn:([^:]+):reply$/.exec(sourceIdStr)
    if (match?.[1]) {
      sourceTurnId = match[1]
      const turnRow = store.db
        .prepare('SELECT obligation_id FROM member_work_turns WHERE id = ? AND project_id = ?')
        .get(sourceTurnId, projectId) as { obligation_id?: string | null } | undefined
      if (turnRow?.obligation_id) obligationId = String(turnRow.obligation_id)
    }
  }

  const draftsDir = resolveDraftsDirectory(projectId, project.assetRootDir, dataDir)
  mkdirSync(draftsDir, { recursive: true })

  const assetId = newId('ast')
  const targetPath = join(draftsDir, `${assetId}.${ext}`)
  const tmpPath = `${targetPath}.${randomUUID()}.tmp`

  // 原子落盘：先写临时文件，再 rename。
  writeFileSync(tmpPath, contentBuffer)
  try {
    renameSync(tmpPath, targetPath)
  } catch (err) {
    safeUnlink(store, projectId, taskId, tmpPath)
    throw err
  }

  const metadataJson = JSON.stringify({
    source: 'team_message_draft',
    sourceMessageId: messageId,
    sourceTurnId,
    authorMemberId: msgRow.author_member_id == null ? null : String(msgRow.author_member_id),
    obligationId,
    sourceAudience: 'team',
    title,
    outputKind: kind,
    isDraft: true
  })

  // 使用 SQLite SAVEPOINT（嵌套安全），并发唯一键冲突时最多重试 3 次。
  const maxAttempts = 3
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const outcome = withTransaction(store, () => {
        const existing = findExistingDraftAsset(store, projectId, messageId, taskId, kind, sha256)
        if (existing && isPathReadable(existing.filePath)) {
          return { asset: existing, deduplicated: true }
        }

        const versionNo = getNextAssetVersion(store, taskId)
        const asset = createAsset(store, {
          id: assetId,
          projectId,
          taskId,
          versionNo,
          outputLabel: title,
          verificationStatus: 'verified',
          kind,
          filePath: targetPath,
          sha256,
          metadataJson
        })
        return { asset, deduplicated: false }
      })
      if (outcome.deduplicated) {
        safeUnlink(store, projectId, taskId, targetPath)
      }
      return outcome
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const isUniqueConflict =
        message.includes('UNIQUE constraint failed') &&
        (message.includes('assets.task_id') || message.includes('idx_assets_unique_task_draft_version'))
      if (isUniqueConflict && attempt < maxAttempts) {
        continue
      }
      safeUnlink(store, projectId, taskId, targetPath)
      throw err
    }
  }

  safeUnlink(store, projectId, taskId, targetPath)
  throw new Error('DRAFT_VERSION_CONFLICT：并发分配草稿版本号失败，请重试')
}
