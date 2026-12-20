import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  KNOWN_DEMO_PROJECT_NAME,
  SCHEMA_SQL,
  SCHEMA_VERSION,
  applyMigrations
} from '../db/schema'
import { AdeStore, computeCopyHash } from '../db/store'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'

describe('Board, Sprint, State Machine, Approval Binding & Legacy Migration (P0)', () => {
  let tempDir: string
  let store: AdeStore

  function createTempArtifactFile(fileName: string, content = 'mock-video-bytes'): string {
    const filePath = join(tempDir, fileName)
    writeFileSync(filePath, content, 'utf-8')
    return filePath
  }

  function sha256Of(filePath: string): string {
    return createHash('sha256').update(readFileSync(filePath)).digest('hex')
  }

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'ade-board-lifecycle-'))
    store = new AdeStore(':memory:')
  })

  afterEach(() => {
    store.close()
    rmSync(tempDir, { recursive: true, force: true })
  })

  it('upgrades a legacy v1 SQLite database incrementally without data loss and isolates demo vs real projects', () => {
    const legacyDbPath = join(tempDir, 'legacy.sqlite')
    const rawDb = new DatabaseSync(legacyDbPath)
    rawDb.exec('PRAGMA foreign_keys = ON;')
    // Create ONLY the legacy schema (no sprints, no publish_records, no is_demo, no verification_status)
    rawDb.exec(SCHEMA_SQL)

    const now = '2026-11-01T10:00:00.000Z'
    // 1. Insert legacy seeded demo project + legacy task + legacy asset + legacy approval + legacy audit log
    rawDb
      .prepare(
        `INSERT INTO projects (
          id, name, market, category, budget_daily_usd, budget_monthly_usd,
          asset_root_dir, memory_path, status, created_at, updated_at
        ) VALUES (?, ?, 'SEA', '玩具', 80, 2000, '', '', 'active', ?, ?)`
      )
      .run('proj_legacy_demo', KNOWN_DEMO_PROJECT_NAME, now, now)

    rawDb
      .prepare(
        `INSERT INTO tasks (
          id, project_id, account_track_id, sku_id, parent_task_id,
          title, description, agent_role, skills_json, status,
          estimated_cost_usd, actual_cost_usd, retry_count, created_at, updated_at
        ) VALUES ('task_legacy_demo', 'proj_legacy_demo', NULL, NULL, NULL,
                  '旧示例任务', 'desc', 'creative', '[]', 'todo', 1.2, 0, 0, ?, ?)`
      )
      .run(now, now)

    rawDb
      .prepare(
        `INSERT INTO assets (
          id, project_id, sku_id, kind, file_path, sha256, duration_ms, metadata_json, created_at
        ) VALUES ('ast_legacy_demo', 'proj_legacy_demo', NULL, 'generated_video', '/legacy/demo.mp4', 'deadbeef', 15000, '{}', ?)`
      )
      .run(now)

    rawDb
      .prepare(
        `INSERT INTO approvals (
          id, project_id, account_track_id, task_id, kind, title, detail,
          screenshot_path, payload_json, status, decision_note, created_at, resolved_at
        ) VALUES ('appr_legacy', 'proj_legacy_demo', NULL, 'task_legacy_demo', 'publish_confirm',
                  '旧发布审批', 'detail', NULL, '{}', 'pending', NULL, ?, NULL)`
      )
      .run(now)

    rawDb
      .prepare(
        `INSERT INTO audit_logs (
          id, project_id, account_track_id, task_id, actor, action, decision, reason, metadata_json, created_at
        ) VALUES ('aud_legacy', 'proj_legacy_demo', NULL, 'task_legacy_demo', 'system', 'legacy.action', 'allowed', 'legacy reason', '{}', ?)`
      )
      .run(now)

    // 2. Insert a real user project + task + asset (must NEVER be marked as demo)
    rawDb
      .prepare(
        `INSERT INTO projects (
          id, name, market, category, budget_daily_usd, budget_monthly_usd,
          asset_root_dir, memory_path, status, created_at, updated_at
        ) VALUES ('proj_real_client', '真实客户-北美露营灯', 'US', '户外', 120, 3000, '', '', 'active', ?, ?)`
      )
      .run(now, now)

    rawDb
      .prepare(
        `INSERT INTO tasks (
          id, project_id, account_track_id, sku_id, parent_task_id,
          title, description, agent_role, skills_json, status,
          estimated_cost_usd, actual_cost_usd, retry_count, created_at, updated_at
        ) VALUES ('task_real_client', 'proj_real_client', NULL, NULL, NULL,
                  '真实项目主图脚本', 'real desc', 'creative', '[]', 'running', 2.0, 0, 0, ?, ?)`
      )
      .run(now, now)

    rawDb
      .prepare(
        `INSERT INTO assets (
          id, project_id, sku_id, kind, file_path, sha256, duration_ms, metadata_json, created_at
        ) VALUES ('ast_real_client', 'proj_real_client', NULL, 'raw_footage', '/real/footage.mp4', 'cafebabe', 9000, '{}', ?)`
      )
      .run(now)

    // Apply incremental migrations twice to verify idempotency
    applyMigrations(rawDb)
    applyMigrations(rawDb)

    const migrationRows = rawDb
      .prepare('SELECT version, name FROM schema_migrations ORDER BY version ASC')
      .all() as Array<Record<string, unknown>>
    const expectedVersions = Array.from({ length: SCHEMA_VERSION }, (_, idx) => idx + 1)
    expect(migrationRows.map((r) => Number(r.version))).toEqual(expectedVersions)
    rawDb.close()

    // Open migrated DB via AdeStore
    const migratedStore = new AdeStore(legacyDbPath)
    try {
      const demoProject = migratedStore.getProject('proj_legacy_demo')
      const realProject = migratedStore.getProject('proj_real_client')
      expect(demoProject).not.toBeNull()
      expect(demoProject!.isDemo).toBe(true)
      expect(realProject).not.toBeNull()
      expect(realProject!.isDemo).toBe(false)

      const demoTask = migratedStore.getTask('task_legacy_demo')
      const realTask = migratedStore.getTask('task_real_client')
      expect(demoTask!.isDemo).toBe(true)
      expect(demoTask!.taskType).toBe('content')
      expect(realTask!.isDemo).toBe(false)
      expect(realTask!.assignee).toBe('未指派')

      const demoAsset = migratedStore.getAsset('ast_legacy_demo')
      const realAsset = migratedStore.getAsset('ast_real_client')
      expect(demoAsset!.verificationStatus).toBe('pending_verification')
      expect(demoAsset!.versionNo).toBe(1)
      expect(realAsset!.verificationStatus).toBe('pending_verification')

      const approvals = migratedStore.listApprovals('proj_legacy_demo')
      expect(approvals).toHaveLength(1)
      expect(approvals[0].id).toBe('appr_legacy')
      expect(approvals[0].artifactId).toBeNull()
      expect(approvals[0].invalidatedReason).toBeNull()

      const logs = migratedStore.listAuditLogs('proj_legacy_demo', 20, 'task_legacy_demo')
      expect(logs).toHaveLength(1)
      expect(logs[0].eventType).toBe('audit')
    } finally {
      migratedStore.close()
    }
  })

  it('seeds demo project with isDemo flags and 1 active 7-day Sprint containing seeded tasks', () => {
    const demo = store.seedDemoProjectIfEmpty()
    expect(demo).not.toBeNull()
    expect(demo!.isDemo).toBe(true)

    const activeSprint = store.getActiveSprint(demo!.id)
    expect(activeSprint).not.toBeNull()
    expect(activeSprint!.name).toBe('W1 东南亚解压玩具首批测品')
    expect(activeSprint!.status).toBe('active')

    const tasks = store.listTasks(demo!.id)
    expect(tasks.length).toBeGreaterThanOrEqual(2)
    for (const task of tasks) {
      expect(task.isDemo).toBe(true)
      expect(task.sprintId).toBe(activeSprint!.id)
      expect(task.addedInSprint).toBe(false)
    }
  })

  it('enforces server-side task state machine & review gate (missing artifacts, missing disk files, reject feedback, publish drag block)', () => {
    const project = store.createProject({ name: 'State Machine Project', category: '玩具' })
    const account = store.createAccountTrack({
      projectId: project.id,
      name: 'TK-SM-01',
      platform: 'tiktok',
      accountKind: 'tiktok_marketing',
      stage: 'selling'
    })

    // 1. Content task without artifact cannot move to review or directly to done
    const contentTask = store.createTask({
      projectId: project.id,
      accountTrackId: account.id,
      taskType: 'content',
      title: '制作解压捏捏乐成片',
      deliverable: '1 条 15s 成片 MP4',
      agentRole: 'creative',
      blockedReason: '缺少工厂实拍素材'
    })

    // Blocked task cannot transition to running without clearing blocker or bypassReason
    expect(() =>
      store.transitionTask({ taskId: contentTask.id, toStatus: 'running' })
    ).toThrow(/阻塞/)

    // Clear blocker via updateTask -> transition to running succeeds and sets startedAt
    store.updateTask({ taskId: contentTask.id, blockedReason: null })
    const runningTask = store.transitionTask({ taskId: contentTask.id, toStatus: 'running' })
    expect(runningTask.status).toBe('running')
    expect(runningTask.startedAt).not.toBeNull()

    // Cannot move to review without artifact
    expect(() =>
      store.transitionTask({ taskId: contentTask.id, toStatus: 'review' })
    ).toThrow(/产物/)

    // Cannot jump directly from running -> done without review
    expect(() =>
      store.transitionTask({ taskId: contentTask.id, toStatus: 'done' })
    ).toThrow(/待验收/)

    // Attach real file on disk -> transition to review succeeds
    const videoFile = createTempArtifactFile('content_v1.mp4', 'valid-mp4-data')
    const artifact = store.createAsset({
      projectId: project.id,
      taskId: contentTask.id,
      versionNo: store.getNextAssetVersion(contentTask.id),
      kind: 'generated_video',
      filePath: videoFile,
      sha256: sha256Of(videoFile),
      outputLabel: 'MP4 成片 v1'
    })
    expect(artifact.versionNo).toBe(1)

    const inReview = store.transitionTask({ taskId: contentTask.id, toStatus: 'review' })
    expect(inReview.status).toBe('review')

    // Delete file on disk -> listTaskArtifacts flags missing_source, approve & transition done both fail!
    unlinkSync(videoFile)
    const listedArtifacts = store.listTaskArtifacts(contentTask.id)
    expect(listedArtifacts).toHaveLength(1)
    expect(listedArtifacts[0].verificationStatus).toBe('missing_source')

    expect(() =>
      store.reviewTask({ taskId: contentTask.id, decision: 'approve', feedback: 'looks good' })
    ).toThrow(/missing_source|缺失/)
    expect(store.getAsset(artifact.id)!.verificationStatus).toBe('missing_source')

    expect(() =>
      store.transitionTask({ taskId: contentTask.id, toStatus: 'done' })
    ).toThrow(/missing_source|缺失/)

    // Reject requires non-empty feedback
    expect(() =>
      store.reviewTask({ taskId: contentTask.id, decision: 'reject', feedback: '   ' })
    ).toThrow(/退回理由/)

    // Reject returns the task to todo. It must not sit in running with no live run.
    const rejectedTask = store.reviewTask({
      taskId: contentTask.id,
      decision: 'reject',
      feedback: '前 3 秒钩子画面节奏偏慢，需重新剪辑',
      candidateArtifactId: store.getTask(contentTask.id)!.targetArtifactId
    })
    expect(rejectedTask.status).toBe('todo')
    expect(store.listAgentRuns(contentTask.id).filter((run) => run.status === 'running')).toHaveLength(0)
    expect(rejectedTask.reviewFeedback).toBe('前 3 秒钩子画面节奏偏慢，需重新剪辑')
    const rejectLogs = store.listAuditLogs(project.id, 20, contentTask.id)
    expect(rejectLogs.some((l) => l.eventType === 'review_rejected')).toBe(true)

    // Restore file on disk, move back to review. A readable file without probe evidence is not acceptable.
    writeFileSync(videoFile, 'repaired-mp4-data', 'utf-8')
    store.db
      .prepare('UPDATE assets SET sha256 = ? WHERE id = ?')
      .run(sha256Of(videoFile), artifact.id)
    store.transitionTask({ taskId: contentTask.id, toStatus: 'review' })
    expect(() =>
      store.reviewTask({ taskId: contentTask.id, decision: 'approve', feedback: '还没有技术核验' })
    ).toThrow(/技术核验|时长|不可播放|缺失/)
    store.db
      .prepare("UPDATE assets SET verification_status = 'verified', duration_ms = 15000 WHERE id = ?")
      .run(artifact.id)
    const approvedTask = store.reviewTask({
      taskId: contentTask.id,
      decision: 'approve',
      feedback: '钩子节奏与实物特写已达标'
    })
    expect(approvedTask.status).toBe('done')
    expect(approvedTask.completedAt).not.toBeNull()
    expect(approvedTask.reviewFeedback).toBe('钩子节奏与实物特写已达标')
    expect(store.getAsset(artifact.id)!.verificationStatus).toBe('verified')

    const approveLogs = store.listAuditLogs(project.id, 20, contentTask.id)
    expect(approveLogs.some((l) => l.eventType === 'review_approved')).toBe(true)

    // 2. Research task without artifact cannot move to review
    const researchTask = store.createTask({
      projectId: project.id,
      taskType: 'research',
      title: '拆解竞品 TOP5 钩子',
      agentRole: 'research'
    })
    expect(() =>
      store.transitionTask({ taskId: researchTask.id, toStatus: 'review' })
    ).toThrow(/产物/)

    // 3. Publish task CANNOT be dragged to done without a registered PublishRecord
    const publishTask = store.createTask({
      projectId: project.id,
      accountTrackId: account.id,
      taskType: 'publish',
      title: '发布挂车片 #1',
      targetArtifactId: artifact.id,
      publishCopy: '初版发布文案',
      agentRole: 'channel_tiktok'
    })
    expect(() =>
      store.transitionTask({ taskId: publishTask.id, toStatus: 'done' })
    ).toThrow(/PublishRecord|发布记录/)
  })

  it('binds publish approval to account + artifact + copyHash and auto-invalidates on any modification', () => {
    const project = store.createProject({ name: 'Approval Binding Project', category: '玩具' })
    const acct1 = store.createAccountTrack({
      projectId: project.id,
      name: 'TK-Account-A',
      platform: 'tiktok',
      accountKind: 'tiktok_marketing',
      stage: 'selling'
    })
    const acct2 = store.createAccountTrack({
      projectId: project.id,
      name: 'TK-Account-B',
      platform: 'tiktok',
      accountKind: 'tiktok_marketing',
      stage: 'selling'
    })

    const video1Path = createTempArtifactFile('pub_v1.mp4')
    const video2Path = createTempArtifactFile('pub_v2.mp4')
    const asset1 = store.createAsset({
      projectId: project.id,
      kind: 'generated_video',
      filePath: video1Path,
      sha256: sha256Of(video1Path),
      verificationStatus: 'verified',
      durationMs: 15000
    })
    const asset2 = store.createAsset({
      projectId: project.id,
      kind: 'generated_video',
      filePath: video2Path,
      sha256: sha256Of(video2Path),
      verificationStatus: 'verified',
      durationMs: 15000
    })

    const pubTask = store.createTask({
      projectId: project.id,
      accountTrackId: acct1.id,
      taskType: 'publish',
      title: '发布解压玩具挂车短片',
      publishCopy: '原版挂车文案 #fidget',
      targetArtifactId: asset1.id,
      agentRole: 'channel_tiktok'
    })

    // Request approval -> task becomes needs_you with blockedReason '等待发布审批'
    const appr1 = store.requestPublishApproval(pubTask.id, 'operator-alice')
    expect(appr1.kind).toBe('publish_confirm')
    expect(appr1.accountTrackId).toBe(acct1.id)
    expect(appr1.artifactId).toBe(asset1.id)
    expect(appr1.copyHash).toBe(computeCopyHash('原版挂车文案 #fidget'))
    expect(store.getTask(pubTask.id)!.status).toBe('needs_you')
    expect(store.getTask(pubTask.id)!.blockedReason).toBe('等待发布审批')

    // Approve appr1
    const approved1 = store.resolveApproval(appr1.id, 'approved', '文案与成片均合规')
    expect(approved1.status).toBe('approved')
    expect(store.getTask(pubTask.id)!.status).toBe('needs_you')
    expect(store.getTask(pubTask.id)!.blockedReason).toBe('已批准，待人工发布并登记')

    // Case 1: Mutating publishCopy invalidates appr1 and blocks registerPublish
    store.updateTask({ taskId: pubTask.id, publishCopy: '临时改后的文案 #fidget' })
    const invalidated1 = store.getApproval(appr1.id)!
    expect(invalidated1.status).toBe('invalidated')
    expect(invalidated1.invalidatedReason).toContain('发布文案')

    // Cannot re-approve an invalidated approval
    expect(() => store.resolveApproval(appr1.id, 'approved')).toThrow(/失效/)

    // registerPublish must be blocked until re-approved
    expect(() =>
      store.registerPublish({
        taskId: pubTask.id,
        accountTrackId: acct1.id,
        artifactId: asset1.id,
        platformContentId: 'tt_9001'
      })
    ).toThrow(/失效/)

    // Case 2: Re-approve then change accountTrackId -> invalidated
    const appr2 = store.requestPublishApproval(pubTask.id)
    store.resolveApproval(appr2.id, 'approved')
    store.updateTask({ taskId: pubTask.id, accountTrackId: acct2.id })
    expect(store.getApproval(appr2.id)!.status).toBe('invalidated')
    expect(store.getApproval(appr2.id)!.invalidatedReason).toContain('目标账号')
    expect(() =>
      store.registerPublish({
        taskId: pubTask.id,
        accountTrackId: acct2.id,
        artifactId: asset1.id,
        platformContentId: 'tt_9002'
      })
    ).toThrow(/失效/)

    // Case 3: Re-approve then change targetArtifactId -> invalidated
    const appr3 = store.requestPublishApproval(pubTask.id)
    store.resolveApproval(appr3.id, 'approved')
    store.updateTask({ taskId: pubTask.id, targetArtifactId: asset2.id })
    expect(store.getApproval(appr3.id)!.status).toBe('invalidated')
    expect(store.getApproval(appr3.id)!.invalidatedReason).toContain('关联产物')
    expect(() =>
      store.registerPublish({
        taskId: pubTask.id,
        accountTrackId: acct2.id,
        artifactId: asset2.id,
        platformContentId: 'tt_9003'
      })
    ).toThrow(/失效/)

    // Activity logs record all invalidations
    const logs = store.listAuditLogs(project.id, 50, pubTask.id)
    expect(logs.filter((l) => l.eventType === 'approval_invalidated')).toHaveLength(3)
  })

  it('deduplicates publish registrations by (accountTrackId, platformContentId) and counts only PublishRecords', () => {
    const project = store.createProject({ name: 'Publish Counting Project', category: '玩具' })
    const account = store.createAccountTrack({
      projectId: project.id,
      name: 'TK-Dedup-01',
      platform: 'tiktok',
      accountKind: 'tiktok_marketing',
      stage: 'limited',
      objectiveTitle: '测出 3 条高完播挂车片',
      objectiveTarget: 3,
      objectiveUnit: '条'
    })

    const videoPath = createTempArtifactFile('dedup_v1.mp4')
    const asset = store.createAsset({
      projectId: project.id,
      kind: 'generated_video',
      filePath: videoPath,
      sha256: sha256Of(videoPath),
      verificationStatus: 'verified',
      durationMs: 15000
    })

    const task = store.createTask({
      projectId: project.id,
      accountTrackId: account.id,
      taskType: 'publish',
      title: '人工发布猫咪捏捏乐片 #1',
      publishCopy: '慢回弹解压神器',
      targetArtifactId: asset.id,
      agentRole: 'channel_tiktok'
    })

    const appr = store.requestPublishApproval(task.id)
    store.resolveApproval(appr.id, 'approved', '允许发布')

    // Approving MUST NOT increment getDailyPublishCount
    expect(store.getDailyPublishCount(account.id)).toBe(0)
    expect(store.getAccountTrack(account.id)!.objectiveCurrent).toBe(0)

    // First registration creates PublishRecord, marks task done, increments counts to 1
    const first = store.registerPublish({
      taskId: task.id,
      accountTrackId: account.id,
      artifactId: asset.id,
      platformContentId: '74500991122',
      publishedUrl: 'https://www.tiktok.com/@dedup/video/74500991122',
      registeredBy: 'ops-bob'
    })
    expect(first.deduplicated).toBe(false)
    expect(first.record.platformContentId).toBe('74500991122')
    expect(first.record.source).toBe('manual_registration')
    expect(first.record.registeredBy).toBe('ops-bob')
    expect(store.getTask(task.id)!.status).toBe('done')
    expect(store.getTask(task.id)!.blockedReason).toBeNull()
    expect(store.getDailyPublishCount(account.id)).toBe(1)
    expect(store.getAccountTrack(account.id)!.objectiveCurrent).toBe(1)

    // Duplicate registration of same (accountTrackId, platformContentId) returns deduplicated=true without incrementing
    const second = store.registerPublish({
      taskId: task.id,
      accountTrackId: account.id,
      artifactId: asset.id,
      platformContentId: '74500991122',
      publishedUrl: 'https://www.tiktok.com/@dedup/video/74500991122',
      registeredBy: 'ops-bob'
    })
    expect(second.deduplicated).toBe(true)
    expect(second.record.id).toBe(first.record.id)
    expect(store.getDailyPublishCount(account.id)).toBe(1)
    expect(store.getAccountTrack(account.id)!.objectiveCurrent).toBe(1)
    expect(store.listPublishRecords(project.id, task.id)).toHaveLength(1)
  })

  it('enforces single active sprint, tracks addedInSprint, and closes sprint with dispositions, preserved history & immutable SprintSnapshot', () => {
    const project = store.createProject({ name: 'Sprint Lifecycle Project', category: '玩具' })
    const account = store.createAccountTrack({
      projectId: project.id,
      name: 'TK-Sprint-01',
      platform: 'tiktok',
      accountKind: 'tiktok_marketing',
      stage: 'selling',
      objectiveTitle: '本周测出 3 条爆款片',
      objectiveTarget: 3,
      objectiveUnit: '条'
    })

    // Create 4 initial backlog tasks
    const contentDoneTask = store.createTask({
      projectId: project.id,
      accountTrackId: account.id,
      taskType: 'content',
      title: '完成的内容任务（含 2 份核验产物）',
      agentRole: 'creative'
    })
    const publishDoneTask = store.createTask({
      projectId: project.id,
      accountTrackId: account.id,
      taskType: 'publish',
      title: '完成的发布任务',
      publishCopy: '周期内发布文案',
      agentRole: 'channel_tiktok'
    })
    const backlogReturnTask = store.createTask({
      projectId: project.id,
      accountTrackId: account.id,
      taskType: 'content',
      title: '未完成-移回待办池',
      agentRole: 'creative'
    })
    const carryOverTask = store.createTask({
      projectId: project.id,
      accountTrackId: account.id,
      taskType: 'content',
      title: '未完成-结转至下周期',
      agentRole: 'creative'
    })

    // Start Sprint 1
    const sprint1 = store.createSprint({
      projectId: project.id,
      name: 'W1 测品周期',
      goal: '交付 2 份核验产物并完成 1 次人工发布登记',
      startDate: '2026-12-12',
      endDate: '2026-12-18',
      taskIds: [contentDoneTask.id, publishDoneTask.id, backlogReturnTask.id, carryOverTask.id]
    })
    expect(sprint1.status).toBe('active')
    expect(store.getTask(contentDoneTask.id)!.addedInSprint).toBe(false)

    // Single active sprint enforcement
    expect(() =>
      store.createSprint({
        projectId: project.id,
        name: 'W2 并行非法周期',
        goal: '不应允许',
        startDate: '2026-12-12',
        endDate: '2026-12-18'
      })
    ).toThrow(/仅允许一个进行中周期/)

    // Adding a task into active sprint marks addedInSprint = true
    const cancelTask = store.createTask({
      projectId: project.id,
      accountTrackId: account.id,
      taskType: 'general',
      title: '周期内临时插入-后取消',
      agentRole: 'coordinator'
    })
    const movedIntoSprint = store.updateTask({ taskId: cancelTask.id, sprintId: sprint1.id })
    expect(movedIntoSprint.sprintId).toBe(sprint1.id)
    expect(movedIntoSprint.addedInSprint).toBe(true)

    // Record AgentRun history (initial failed run + retry run) on carryOverTask
    const run1 = store.createAgentRun({
      taskId: carryOverTask.id,
      triggeredBy: 'user',
      status: 'running',
      inputVersion: 'bp_v1'
    })
    store.updateAgentRun(run1.id, {
      status: 'failed',
      errorMessage: 'FFmpeg timeout'
    })
    const run2 = store.createAgentRun({
      taskId: carryOverTask.id,
      triggeredBy: 'user',
      status: 'running',
      inputVersion: 'bp_v1',
      retryOfRunId: run1.id
    })
    expect(store.getTask(carryOverTask.id)!.retryCount).toBe(1)

    // Complete contentDoneTask via reviewTask with 2 distinct readable artifacts
    const mp4Path = createTempArtifactFile('sprint_done.mp4')
    const draftPath = createTempArtifactFile('sprint_draft_meta.json', '{}')
    const mp4Asset = store.createAsset({
      projectId: project.id,
      taskId: contentDoneTask.id,
      versionNo: 1,
      kind: 'generated_video',
      filePath: mp4Path,
      sha256: sha256Of(mp4Path),
      verificationStatus: 'verified',
      durationMs: 15000
    })
    store.createAsset({
      projectId: project.id,
      taskId: contentDoneTask.id,
      versionNo: 1,
      kind: 'jianying_draft',
      filePath: draftPath,
      sha256: sha256Of(draftPath)
    })
    store.transitionTask({ taskId: contentDoneTask.id, toStatus: 'running' })
    store.transitionTask({ taskId: contentDoneTask.id, toStatus: 'review' })
    store.reviewTask({ taskId: contentDoneTask.id, decision: 'approve', feedback: '全部通过' })

    // Complete publishDoneTask via approval + registerPublish
    store.updateTask({ taskId: publishDoneTask.id, targetArtifactId: mp4Asset.id })
    const pubAppr = store.requestPublishApproval(publishDoneTask.id)
    store.resolveApproval(pubAppr.id, 'approved')
    store.registerPublish({
      taskId: publishDoneTask.id,
      accountTrackId: account.id,
      artifactId: mp4Asset.id,
      platformContentId: 'tt_sprint_01'
    })

    // Missing disposition must be rejected
    expect(() =>
      store.closeSprint({
        sprintId: sprint1.id,
        dispositions: {
          [backlogReturnTask.id]: 'move_to_backlog'
        }
      })
    ).toThrow(/未完成任务指定去向/)

    // carry_over without nextSprint must be rejected
    expect(() =>
      store.closeSprint({
        sprintId: sprint1.id,
        dispositions: {
          [backlogReturnTask.id]: 'move_to_backlog',
          [carryOverTask.id]: 'carry_over',
          [cancelTask.id]: 'cancel'
        }
      })
    ).toThrow(/nextSprint/)

    // Close sprint properly with all 3 dispositions + nextSprint
    const { snapshot, nextSprint } = store.closeSprint({
      sprintId: sprint1.id,
      dispositions: {
        [backlogReturnTask.id]: 'move_to_backlog',
        [carryOverTask.id]: 'carry_over',
        [cancelTask.id]: 'cancel'
      },
      nextSprint: {
        name: 'W2 放量周期',
        goal: '推进结转任务与新一轮挂车测试',
        startDate: '2026-12-19',
        endDate: '2026-12-25'
      },
      actor: 'lead-ops'
    })

    // Verify old sprint closed and new sprint active
    const closedSprint1 = store.getSprint(sprint1.id)!
    expect(closedSprint1.status).toBe('closed')
    expect(closedSprint1.closedAt).not.toBeNull()
    expect(nextSprint).not.toBeNull()
    expect(nextSprint!.status).toBe('active')
    expect(store.getActiveSprint(project.id)!.id).toBe(nextSprint!.id)

    // Verify task dispositions
    expect(store.getTask(backlogReturnTask.id)!.sprintId).toBeNull()

    const carried = store.getTask(carryOverTask.id)!
    expect(carried.id).toBe(carryOverTask.id) // original ID preserved!
    expect(carried.sprintId).toBe(nextSprint!.id)
    expect(carried.addedInSprint).toBe(false)
    // AgentRun history preserved on carried-over task!
    const preservedRuns = store.listAgentRuns(carried.id)
    expect(preservedRuns).toHaveLength(2)
    expect(preservedRuns.map((r) => r.id)).toContain(run1.id)
    expect(preservedRuns.map((r) => r.id)).toContain(run2.id)

    expect(store.getTask(cancelTask.id)!.status).toBe('cancelled')

    // Verify immutable SprintSnapshot accuracy
    expect(snapshot.sprintId).toBe(sprint1.id)
    expect(snapshot.deliveredArtifactCount).toBe(2)
    expect(snapshot.registeredPublishCount).toBe(1)
    expect(snapshot.completedTaskCount).toBe(2)
    expect(snapshot.carriedOverCount).toBe(1)
    expect(snapshot.returnedToBacklogCount).toBe(1)
    expect(snapshot.cancelledCount).toBe(1)

    const parsedSnapshot = JSON.parse(snapshot.snapshotJson) as {
      accountStageProgress: Array<{ accountTrackId: string; stage: string; objectiveCurrent: number }>
      tasks: Array<{ taskId: string; statusAtClose: string }>
    }
    expect(parsedSnapshot.accountStageProgress).toHaveLength(1)
    expect(parsedSnapshot.accountStageProgress[0].accountTrackId).toBe(account.id)
    expect(parsedSnapshot.accountStageProgress[0].stage).toBe('selling')
    expect(parsedSnapshot.accountStageProgress[0].objectiveCurrent).toBe(1)
    expect(parsedSnapshot.tasks).toHaveLength(5)

    // Snapshot is queryable from store
    const snapshots = store.listSprintSnapshots(project.id)
    expect(snapshots).toHaveLength(1)
    expect(snapshots[0].id).toBe(snapshot.id)
  })

  it('supports idempotent plan confirmations, artifact versioning, and unified workbench summary isolated by project', () => {
    const projectA = store.createProject({ name: 'Project A', category: '玩具' })
    const projectB = store.createProject({ name: 'Project B', category: '鞋服' })

    // Plan confirmation idempotency
    store.savePlanConfirmation('tok_abc', projectA.id, ['task_1', 'task_2'])
    store.savePlanConfirmation('tok_abc', projectA.id, ['task_999'])
    const confirmation = store.getPlanConfirmation('tok_abc')
    expect(confirmation).not.toBeNull()
    expect(confirmation!.taskIds).toEqual(['task_1', 'task_2'])
    expect(store.getPlanConfirmation('tok_missing')).toBeNull()

    // Artifact version numbering by taskId and benchmarkId
    const tContent = store.createTask({
      projectId: projectA.id,
      taskType: 'content',
      title: '待验收任务',
      agentRole: 'creative'
    })
    const f1 = createTempArtifactFile('ver1.mp4')
    expect(store.getNextAssetVersion(tContent.id)).toBe(1)
    store.createAsset({
      projectId: projectA.id,
      taskId: tContent.id,
      versionNo: 1,
      kind: 'generated_video',
      filePath: f1,
      sha256: sha256Of(f1),
      metadataJson: JSON.stringify({ benchmarkId: 'bm_100' })
    })
    expect(store.getNextAssetVersion(tContent.id)).toBe(2)
    expect(store.getNextAssetVersion(null, 'bm_100')).toBe(2)

    // Populate workbench summary states in project A
    store.transitionTask({ taskId: tContent.id, toStatus: 'review' })

    const tBlocked = store.createTask({
      projectId: projectA.id,
      taskType: 'content',
      title: '缺素材阻塞任务',
      blockedReason: '缺少实拍视频',
      agentRole: 'creative'
    })
    store.transitionTask({ taskId: tBlocked.id, toStatus: 'needs_you' })

    const tFailed = store.createTask({
      projectId: projectA.id,
      taskType: 'content',
      title: '导出失败任务',
      agentRole: 'creative'
    })
    store.transitionTask({
      taskId: tFailed.id,
      toStatus: 'failed',
      reason: 'FFmpeg exit code 1'
    })

    store.createApproval({
      projectId: projectA.id,
      taskId: tBlocked.id,
      kind: 'publish_confirm',
      title: '待审批任务 A'
    })

    // Add noise in project B to confirm strict project isolation
    store.createTask({
      projectId: projectB.id,
      taskType: 'general',
      title: '项目 B 失败任务',
      agentRole: 'coordinator'
    })
    store.createApproval({
      projectId: projectB.id,
      kind: 'first_spend',
      title: '项目 B 审批'
    })

    const summaryA = store.getWorkbenchSummary(projectA.id)
    expect(summaryA.projectId).toBe(projectA.id)
    expect(summaryA.pendingApprovals).toHaveLength(1)
    expect(summaryA.blockedTasks.map((t) => t.id)).toEqual([tBlocked.id])
    expect(summaryA.failedTasks.map((t) => t.id)).toEqual([tFailed.id])
    expect(summaryA.reviewTasks.map((t) => t.id)).toEqual([tContent.id])
    expect(summaryA.totalActionCount).toBe(4)
  })

  it('enforces project monthly budget circuit breaker (80% warn, 100% block with budget_override) and syncs cost_entries with tasks.actualCostUsd', () => {
    const project = store.createProject({
      name: 'Monthly Budget Project',
      category: '玩具',
      budgetDailyUsd: 100,
      budgetMonthlyUsd: 10
    })
    const task = store.createTask({
      projectId: project.id,
      taskType: 'content',
      title: '月度预算测试任务',
      agentRole: 'creative',
      estimatedCostUsd: 2.5
    })
    const guardrails = new GuardrailEngine(store, getToolSpec)

    // Historical entry from a previous month must NOT count toward current month spend
    store.db
      .prepare(
        `INSERT INTO cost_entries (
          id, project_id, sku_id, account_track_id, task_id,
          provider, model, amount_usd, created_at
        ) VALUES ('cost_prev_month', ?, NULL, NULL, NULL, 'ade_executor', 'creative', 50, '2025-01-15T00:00:00.000Z')`
      )
      .run(project.id)

    expect(store.getMonthlySpend({ projectId: project.id })).toBe(0)
    expect(store.getTask(task.id)!.actualCostUsd).toBe(0)

    // Recording cost updates both cost_entries and tasks.actual_cost_usd transactionally
    store.recordCost({
      projectId: project.id,
      taskId: task.id,
      provider: 'ade_executor',
      model: 'creative',
      amountUsd: 7.5
    })
    expect(store.getMonthlySpend({ projectId: project.id })).toBeCloseTo(7.5, 5)
    expect(store.getTask(task.id)!.actualCostUsd).toBeCloseTo(7.5, 5)

    // 7.5 + 1.0 = 8.5 / 10 => 85% monthly utilization (daily is only 8.5%) => allowed with 80% warning
    const warnDecision = guardrails.check({
      projectId: project.id,
      taskId: task.id,
      agentRole: 'creative',
      toolName: 'export_jianying_and_ffmpeg',
      estimatedCostUsd: 1.0
    })
    expect(warnDecision.allowed).toBe(true)
    expect(warnDecision.requiresApproval).toBe(false)
    expect(warnDecision.budgetUtilizationPct).toBe(85)
    expect(warnDecision.reason).toContain('80%')
    expect(warnDecision.reason).toContain(`项目月度(${project.name})`)

    // 7.5 + 2.5 = 10.0 / 10 => 100% monthly utilization => blocked with budget_override
    const blockDecision = guardrails.check({
      projectId: project.id,
      taskId: task.id,
      agentRole: 'creative',
      toolName: 'export_jianying_and_ffmpeg',
      estimatedCostUsd: 2.5
    })
    expect(blockDecision.allowed).toBe(false)
    expect(blockDecision.requiresApproval).toBe(true)
    expect(blockDecision.approvalKind).toBe('budget_override')
    expect(blockDecision.budgetUtilizationPct).toBe(100)
    expect(blockDecision.reason).toContain(`项目月度(${project.name})`)
    expect(blockDecision.reason).toContain('熔断')
  })

  it('enforces minPublishIntervalMin cooldown on consecutive publishes and allows after cooldown or when interval is 0', () => {
    const project = store.createProject({ name: 'Publish Cooldown Project', category: '玩具' })
    const guardrails = new GuardrailEngine(store, getToolSpec)

    const enableAutoPublish = (accountId: string): void => {
      const acct = store.getAccountTrack(accountId)!
      store.db
        .prepare('UPDATE account_tracks SET capabilities_json = ? WHERE id = ?')
        .run(JSON.stringify({ ...acct.capabilities, canAutoPublish: true }), accountId)
    }

    const registerApprovedPublish = (
      accountId: string,
      platformContentId: string,
      publishedAt: string
    ): void => {
      const videoPath = createTempArtifactFile(`${platformContentId}.mp4`)
      const asset = store.createAsset({
        projectId: project.id,
        kind: 'generated_video',
        filePath: videoPath,
        sha256: sha256Of(videoPath),
        verificationStatus: 'verified',
        durationMs: 15000
      })
      const pubTask = store.createTask({
        projectId: project.id,
        accountTrackId: accountId,
        taskType: 'publish',
        title: `发布任务 ${platformContentId}`,
        publishCopy: `文案 ${platformContentId}`,
        targetArtifactId: asset.id,
        agentRole: 'channel_tiktok'
      })
      const appr = store.requestPublishApproval(pubTask.id)
      store.resolveApproval(appr.id, 'approved', '允许发布')
      store.registerPublish({
        taskId: pubTask.id,
        accountTrackId: accountId,
        artifactId: asset.id,
        platformContentId,
        publishedAt
      })
    }

    // 1. Account with 120 min cooldown: no prior publish => allowed (with canAutoPublish)
    const cooldownAcct = store.createAccountTrack({
      projectId: project.id,
      name: 'TK-Cooldown-120',
      platform: 'tiktok',
      accountKind: 'tiktok_marketing',
      stage: 'selling',
      dailyPublishLimit: 5,
      minPublishIntervalMin: 120
    })
    enableAutoPublish(cooldownAcct.id)
    expect(store.getLastPublishTimestamp(cooldownAcct.id)).toBeNull()

    const firstCheck = guardrails.check({
      projectId: project.id,
      accountTrackId: cooldownAcct.id,
      agentRole: 'channel_tiktok',
      toolName: 'tiktok_studio_publish',
      isPublishAction: true
    })
    expect(firstCheck.allowed).toBe(true)

    // Register a publish 30 minutes ago => within 120-min cooldown => blocked!
    const thirtyMinAgo = new Date(Date.now() - 30 * 60_000).toISOString()
    registerApprovedPublish(cooldownAcct.id, 'tt_cool_1', thirtyMinAgo)
    expect(store.getLastPublishTimestamp(cooldownAcct.id)).toBe(thirtyMinAgo)

    const blockedInCooldown = guardrails.check({
      projectId: project.id,
      accountTrackId: cooldownAcct.id,
      agentRole: 'channel_tiktok',
      toolName: 'tiktok_studio_publish',
      isPublishAction: true
    })
    expect(blockedInCooldown.allowed).toBe(false)
    expect(blockedInCooldown.requiresApproval).toBe(false)
    expect(blockedInCooldown.reason).toContain('120')
    expect(blockedInCooldown.reason).toContain('30')

    // 2. Account whose last publish was beyond its 60-min cooldown => allowed!
    const passedCooldownAcct = store.createAccountTrack({
      projectId: project.id,
      name: 'TK-Cooldown-60',
      platform: 'tiktok',
      accountKind: 'tiktok_marketing',
      stage: 'selling',
      dailyPublishLimit: 5,
      minPublishIntervalMin: 60
    })
    enableAutoPublish(passedCooldownAcct.id)
    const sixtyFiveMinAgo = new Date(Date.now() - 65 * 60_000).toISOString()
    registerApprovedPublish(passedCooldownAcct.id, 'tt_cool_2', sixtyFiveMinAgo)

    const allowedAfterCooldown = guardrails.check({
      projectId: project.id,
      accountTrackId: passedCooldownAcct.id,
      agentRole: 'channel_tiktok',
      toolName: 'tiktok_studio_publish',
      isPublishAction: true
    })
    expect(allowedAfterCooldown.allowed).toBe(true)

    // 3. Account with minPublishIntervalMin === 0 => immediate consecutive publish allowed!
    const zeroIntervalAcct = store.createAccountTrack({
      projectId: project.id,
      name: 'TK-NoCooldown',
      platform: 'tiktok',
      accountKind: 'tiktok_marketing',
      stage: 'selling',
      dailyPublishLimit: 5,
      minPublishIntervalMin: 0
    })
    enableAutoPublish(zeroIntervalAcct.id)
    registerApprovedPublish(zeroIntervalAcct.id, 'tt_cool_3', new Date().toISOString())

    const allowedWithZeroInterval = guardrails.check({
      projectId: project.id,
      accountTrackId: zeroIntervalAcct.id,
      agentRole: 'channel_tiktok',
      toolName: 'tiktok_studio_publish',
      isPublishAction: true
    })
    expect(allowedWithZeroInterval.allowed).toBe(true)
  })
})
