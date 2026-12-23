import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Task } from '../../shared/contracts'
import {
  TEAM_DIGEST_SUBJECT_NONE,
  type TeamDigestPayload,
  type TeamDigestViewer,
  type TeamMemoryModelRequest,
  type TeamMemoryModelResult
} from '../../shared/team-memory-contracts'
import { sendTeamMessage, setTeamSyncEnabled } from '../db/team-collaboration'
import { confirmCostAuthorization, revokeCostAuthorization } from '../db/cost-authorization'
import { setBotPaused } from '../db/bot-state'
import { consumeTeamContext, ensureTeamContext } from '../db/team-contexts'
import { AdeStore } from '../db/store'
import {
  TeamMemoryError,
  exportTeamMemoryIndex,
  forgetTeamMemory,
  getCachedTeamBrief,
  getMemberWorkDigest,
  getTeamBrief,
  getTeamMemoryTopicMeta,
  listMemoryIndex,
  markTeamDigestsStale,
  mergeTeamTopicMemory,
  revokeTeamMemoryAccess,
  saveTeamDigest,
  saveUserTeamMemory,
  correctTeamMemory,
  transitionTeamDigestState
} from '../db/team-memory'
import { getTeamMemorySettings, setTeamMemorySettings } from '../db/team-memory-settings'
import {
  getTeamMemoryJobStats,
  listTeamMemoryIntents,
  reconcileTeamMemoryIntents,
  runTeamMemoryExtraction,
  syncTeamMemoryTrigger,
  triggerTeamMemory
} from '../db/team-memory-jobs'
import { buildTeamContext, buildUnifiedTeamMemory } from '../db/team-work-context'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
})

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function occurrenceCount(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1
}

interface Fixture {
  dir: string
  dbPath: string
  store: AdeStore
  projectId: string
  projectDir: string
  userId: string
  managerId: string
  alice: string
  bob: string
}

function addMember(store: AdeStore, projectId: string, id: string, kind: 'user' | 'manager' | 'agent' = 'agent', status = 'active'): string {
  const now = '2026-12-22T09:00:00.000Z'
  store.db.prepare(`
    INSERT INTO team_members (id, project_id, kind, display_name, role, runtime_binding_ref, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'dev', NULL, ?, ?, ?)
  `).run(id, projectId, kind, `成员-${id}`, status, now, now)
  return id
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-e07-jobs-'))
  dirs.push(dir)
  const dbPath = join(dir, 'store.sqlite')
  const projectDir = join(dir, 'project')
  const store = new AdeStore(dbPath)
  const project = store.createProject({ name: 'E7 记忆任务验收', category: 'SaaS', projectDir })
  setTeamSyncEnabled(store, project.id, true)
  const members = store.db.prepare('SELECT id, kind FROM team_members WHERE project_id = ?').all(project.id) as Array<{ id: string; kind: string }>
  const userId = members.find((m) => m.kind === 'user')!.id
  const managerId = members.find((m) => m.kind === 'manager')!.id
  const alice = addMember(store, project.id, 'tmm_e7_alice')
  const bob = addMember(store, project.id, 'tmm_e7_bob')
  return { dir, dbPath, store, projectId: project.id, projectDir, userId, managerId, alice, bob }
}

function viewer(f: Fixture, principalId: string, overrides: Partial<TeamDigestViewer> = {}): TeamDigestViewer {
  return { principalId, authorizationVersion: 'auth-v1', ...overrides }
}

function linkRestrictedWorkOrder(store: AdeStore, projectId: string, task: Task): void {
  const now = '2026-12-22T09:10:00.000Z'
  const orderId = `wo-${task.id}`
  store.db.prepare(`
    INSERT INTO work_orders (id, project_id, title, owner_id, state, revision, baseline_version, created_at, updated_at)
    VALUES (?, ?, '受限工单', 'manager', 'active', 1, 1, ?, ?)
  `).run(orderId, projectId, now, now)
  store.db.prepare(`
    INSERT INTO work_order_baselines (
      order_id, version, project_id, title, owner_id, original_ref_json, intent_json,
      constraints_json, pending_authorizations_json, approved_by, approved_at, created_at
    ) VALUES (?, 1, ?, '受限工单', 'manager', '{}', '{}', '[]', '[]', 'user', ?, ?)
  `).run(orderId, projectId, now, now)
  store.db.prepare(`
    INSERT INTO work_order_task_links (id, task_id, order_id, project_id, baseline_version, purpose, criterion_ids_json, supports_json, purpose_note, created_at, updated_at)
    VALUES (?, ?, ?, ?, 1, 'direct', '[]', '[]', '受限', ?, ?)
  `).run(`wol-${task.id}`, task.id, orderId, projectId, now, now)
}

function insertTeamMessage(
  store: AdeStore,
  options: {
    projectId: string
    authorMemberId: string | null
    body: string
    mode?: 'discuss' | 'ask' | 'notice'
    visibility?: 'project' | 'task' | 'restricted'
    mentionIds?: string[]
    taskId?: string | null
    seq?: number
    sourceKind?: string
    createdAt?: string
  }
): { id: string; seq: number } {
  const now = options.createdAt ?? '2026-12-22T10:00:00.000Z'
  const maxSeq = Number((store.db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM team_messages WHERE project_id = ?').get(options.projectId) as { m: number }).m)
  const seq = options.seq ?? maxSeq + 1
  const id = `tmsg_${seq}_${Math.random().toString(36).slice(2, 8)}`
  const visibility = options.visibility ?? 'project'
  const publishedAt = visibility === 'project' ? now : null
  store.db.prepare(`
    INSERT INTO team_messages (
      id, project_id, seq, author_member_id, principal_id, origin_surface, source_kind, source_id,
      revision, mode, visibility, body, reply_to_id, mention_ids_json, task_id, run_id, artifact_refs_json,
      published_to_project_at, client_request_id, operation_kind, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 1, ?, ?, ?, NULL, ?, ?, NULL, '[]', ?, NULL, 'message', ?, ?)
  `).run(
    id, options.projectId, seq, options.authorMemberId, options.authorMemberId ?? 'system',
    options.taskId ? 'task' : 'project', options.sourceKind ?? 'message',
    options.mode ?? 'discuss', visibility, options.body,
    JSON.stringify(options.mentionIds ?? []), options.taskId ?? null, publishedAt, now, now
  )
  const maxChange = Number((store.db.prepare('SELECT COALESCE(MAX(change_seq), 0) AS m FROM team_changes WHERE project_id = ?').get(options.projectId) as { m: number }).m)
  store.db.prepare(`
    INSERT INTO team_changes (id, project_id, change_seq, message_id, revision, op, task_id, created_at)
    VALUES (?, ?, ?, ?, 1, 'upsert', ?, ?)
  `).run(`tch_${maxChange + 1}_${id}`, options.projectId, maxChange + 1, id, options.taskId ?? null, now)
  return { id, seq }
}

function insertApprovedApproval(store: AdeStore, projectId: string, id: string, title: string): string {
  const now = '2026-12-22T11:00:00.000Z'
  store.db.prepare(`
    INSERT INTO approvals (id, project_id, kind, title, detail, payload_json, status, decision_note, created_at, resolved_at)
    VALUES (?, ?, 'plan_change', ?, '正式确认详情', '{}', 'approved', 'CEO 确认', ?, ?)
  `).run(id, projectId, title, now, now)
  return id
}

function setupPayg(store: AdeStore, projectId: string, extraCap = 10, perCallCap = 0.2): void {
  confirmCostAuthorization(store, {
    projectId,
    billingMode: 'pay_as_you_go',
    allowedRuntimeIds: ['cli_codex'],
    extraSpendCapUsd: extraCap,
    perCallCapUsd: perCallCap,
    perCallCapEvidenceRef: 'test-cap-evidence'
  })
}

function validPayload(marker: string): TeamDigestPayload {
  return {
    facts: [{ text: marker, refs: [0] }],
    suggestions: ['模型建议：需单独确认，不能直接当决定'],
    openQuestions: [],
    nextActions: []
  }
}

function expectTeamErrorCode(fn: () => unknown, code: string): void {
  try {
    fn()
  } catch (err) {
    expect(err).toBeInstanceOf(TeamMemoryError)
    expect((err as TeamMemoryError).code).toBe(code)
    return
  }
  throw new Error(`预期抛出 ${code}`)
}

describe('D5-E E7 触发同步与 H7 低成本同步', () => {
  it('默认关闭额外提炼/外发/后台合并；简报与宿主摘要无模型更新；触发覆盖 idle/轮换/检查点/新成员/换Runtime/重启', async () => {
    const f = makeFixture()
    try {
      const defaults = getTeamMemorySettings(f.store, f.projectId)
      expect(defaults.generateLearnedMemory).toBe(false)
      expect(defaults.allowExternalExtraction).toBe(false)
      expect(defaults.backgroundConsolidation).toBe(false)

      const task = f.store.createTask({ projectId: f.projectId, title: 'T 同步任务', agentRole: 'research' })
      f.store.db.prepare('UPDATE tasks SET assignee = ? WHERE id = ?').run(f.alice, task.id)
      f.store.createAgentRun({ taskId: task.id, projectId: f.projectId, agentRole: 'research', summary: '调研产物已完成' })

      const driverCalls: TeamMemoryModelRequest[] = []
      let releaseModel!: (value: TeamMemoryModelResult) => void
      const hanging = new Promise<TeamMemoryModelResult>((resolve) => { releaseModel = resolve })
      const driver = {
        external: true,
        runtimeId: 'cli_codex',
        extract: (req: TeamMemoryModelRequest) => { driverCalls.push(req); return hanging }
      }

      // 默认设置下同步触发更新宿主摘要与简报，模型零调用
      const syncResult = syncTeamMemoryTrigger(f.store, {
        projectId: f.projectId, trigger: 'task_end', memberId: f.alice, taskId: task.id
      })
      expect(syncResult.modelCalls).toBe(0)
      expect(syncResult.hostDigestId).not.toBeNull()
      expect(getMemberWorkDigest(f.store, {
        projectId: f.projectId, viewer: viewer(f, f.alice), subjectMemberId: f.alice
      }).items.length).toBeGreaterThan(0)

      // 退出/重启不等模型：backgroundModel=true 且设置已开启时，sync 立即返回，background 仍在等待驱动
      setTeamMemorySettings(f.store, f.projectId, { backgroundConsolidation: true, generateLearnedMemory: true, allowExternalExtraction: true })
      setupPayg(f.store, f.projectId, 10, 0.2)
      const triggered = triggerTeamMemory(f.store, {
        projectId: f.projectId,
        trigger: 'restart',
        memberId: f.alice,
        nativeSessionAvailable: false,
        backgroundModel: true,
        extraction: { stream: { type: 'member', memberId: f.alice }, purpose: 'memory_candidate', topic: 'restart-learned' }
      }, driver)
      expect(triggered.sync.continuityMode).toBe('rebuilt')
      expect(triggered.sync.hostDigestId).not.toBeNull()
      expect(triggered.sync.summaryFailures).toEqual([])
      expect(triggered.background).not.toBeNull()
      // 同步触发本身未被模型阻塞返回；同时已有一条在途模型调用
      expect(driverCalls).toHaveLength(1)
      const contRows = f.store.db.prepare('SELECT continuity_mode, summary_included FROM team_continuity_records WHERE project_id = ?')
        .all(f.projectId) as Array<{ continuity_mode: string; summary_included: number }>
      expect(contRows[0]).toMatchObject({ continuity_mode: 'rebuilt', summary_included: 1 })

      // 其余触发类型同步幂等可恢复
      for (const trig of ['idle', 'rotate', 'checkpoint', 'new_member', 'runtime_change'] as const) {
        const r = syncTeamMemoryTrigger(f.store, { projectId: f.projectId, trigger: trig, memberId: f.bob, contextKey: `ctx-${trig}` })
        expect(r.modelCalls).toBe(0)
      }

      releaseModel({ payload: validPayload('重启提炼结果'), costUsd: 0 })
      const bgResult = await triggered.background!
      expect(['committed', 'expired', 'forgotten_blocked']).toContain(bgResult.status)

      // 摘要失败不回滚业务：已批准审批与消息保持原状
      const approvalId = insertApprovedApproval(f.store, f.projectId, 'appr_keep_biz', '预算正式批准')
      const bizMsg = sendTeamMessage(f.store, {
        send: { projectId: f.projectId, clientRequestId: 'biz-keep-1', operationKind: 'message', text: '业务原话不能回滚', publishToProject: true },
        authorMemberId: f.userId
      })
      expect(bizMsg.status).not.toBe('blocked')
      const badSync = syncTeamMemoryTrigger(f.store, {
        projectId: f.projectId, trigger: 'task_end', memberId: 'nonexistent-member-xyz'
      })
      expect(badSync.summaryFailures.length).toBeGreaterThan(0)
      expect((f.store.db.prepare('SELECT status FROM approvals WHERE id = ?').get(approvalId) as { status: string }).status).toBe('approved')
      expect((f.store.db.prepare('SELECT body FROM team_messages WHERE id = ?').get(bizMsg.messageId) as { body: string }).body).toBe('业务原话不能回滚')
    } finally {
      f.store.close()
    }
  })
})

describe('D5-E T27 同输入去重、在途并发、新消息留批与超时重试', () => {
  it('chat 阈值触发：两连接同输入至多一在途；冻结上界之后的新消息留到下一批；无新事实不再调用', async () => {
    const f = makeFixture()
    let store2: AdeStore | null = null
    try {
      setTeamMemorySettings(f.store, f.projectId, {
        backgroundConsolidation: true,
        allowExternalExtraction: true,
        chatThresholdCount: 4
      })
      setupPayg(f.store, f.projectId, 10, 0.5)

      const firstBatch = Array.from({ length: 5 }, (_, i) =>
        insertTeamMessage(f.store, { projectId: f.projectId, authorMemberId: f.alice, body: `第一批讨论 ${i + 1}` })
      )
      const frozenMaxSeq = firstBatch[firstBatch.length - 1]!.seq

      const gate = deferred<TeamMemoryModelResult>()
      const calls: TeamMemoryModelRequest[] = []
      let secondBatchCalls = 0
      const driver = {
        external: true,
        runtimeId: 'cli_codex',
        extract: (req: TeamMemoryModelRequest) => {
          calls.push(req)
          if (calls.length === 1) return gate.promise
          secondBatchCalls += 1
          return Promise.resolve({ payload: validPayload(`第二批摘要 ${secondBatchCalls}`), costUsd: 0.2 })
        }
      }

      const input = {
        projectId: f.projectId,
        trigger: 'chat_threshold' as const,
        stream: { type: 'chat' as const },
        purpose: 'consolidation' as const,
        now: '2026-12-22T12:00:00.000Z'
      }
      const p1 = runTeamMemoryExtraction(f.store, input, driver)
      expect(calls).toHaveLength(1)

      // 提炼进行中到达新消息（seq > 冻结上界）
      const newMsg = insertTeamMessage(f.store, { projectId: f.projectId, authorMemberId: f.bob, body: '提炼中新增的消息 NEW_DURING_EXTRACT', createdAt: '2026-12-22T12:00:05.000Z' })
      expect(newMsg.seq).toBeGreaterThan(frozenMaxSeq)

      // 同连接并发重触发：直接命中在途，不调用驱动
      const concurrent = await runTeamMemoryExtraction(f.store, input, driver)
      expect(concurrent.status).toBe('in_flight')
      expect(concurrent.modelCalled).toBe(false)
      expect(calls).toHaveLength(1)

      // 第二个 SQLite 连接并发重触发同一输入：同样只看到一个在途，零新增调用
      store2 = new AdeStore(f.dbPath)
      const concurrentOtherConn = await runTeamMemoryExtraction(store2, input, driver)
      expect(concurrentOtherConn.status).toBe('in_flight')
      expect(concurrentOtherConn.intentId).toBe(concurrent.intentId)
      expect(calls).toHaveLength(1)

      gate.resolve({ payload: validPayload('第一批群摘要事实 FIRST_DIGEST_FACT'), costUsd: 0.2 })
      const r1 = await p1
      expect(r1.status).toBe('committed')
      expect(r1.coveredSeq?.through).toBe(frozenMaxSeq)

      const chatPage = listMemoryIndex(f.store, {
        projectId: f.projectId, viewer: viewer(f, f.alice), kind: 'chat', states: ['proposed']
      })
      expect(chatPage.items).toHaveLength(1)
      expect(chatPage.items[0]!.digest.coveredSeq?.through).toBe(frozenMaxSeq)
      expect(JSON.stringify(chatPage.items[0]!.digest.payload)).not.toContain('NEW_DURING_EXTRACT')

      // 下一批包含提炼中到达的新消息
      const r2 = await runTeamMemoryExtraction(f.store, input, driver)
      expect(r2.status).toBe('committed')
      expect(calls).toHaveLength(2)
      expect(calls[1]!.sourceRefs.some((r) => r.id === newMsg.id)).toBe(true)
      expect(calls[1]!.sourceRefs.some((r) => firstBatch.some((b) => b.id === r.id))).toBe(false)
      expect(r2.coveredSeq?.through).toBe(newMsg.seq)

      // 无新事实：跳过模型
      const r3 = await runTeamMemoryExtraction(f.store, input, driver)
      expect(r3.modelCalled).toBe(false)
      expect(r3.status).toBe('skipped')
      expect(r3.reason).toBe('NO_NEW_FACTS')
      expect(calls).toHaveLength(2)

      // 同步空闲触发只记待处理区间，不推进模型游标、不调用模型
      insertTeamMessage(f.store, { projectId: f.projectId, authorMemberId: f.alice, body: '待空闲合并的新消息' })
      const syncChat = syncTeamMemoryTrigger(f.store, { projectId: f.projectId, trigger: 'chat_idle' })
      expect(syncChat.pendingInterval?.count).toBe(1)
      expect(getTeamMemoryJobStats(f.store, f.projectId).modelDispatched).toBe(2)
    } finally {
      store2?.close()
      f.store.close()
    }
  })

  it('超时/回执未知：失败不推进 coveredSeq、禁止盲目重发；确认未扣费后才重试成功', async () => {
    const f = makeFixture()
    try {
      setTeamMemorySettings(f.store, f.projectId, {
        backgroundConsolidation: true,
        allowExternalExtraction: true,
        chatThresholdCount: 2
      })
      setupPayg(f.store, f.projectId, 5, 0.4)
      insertTeamMessage(f.store, { projectId: f.projectId, authorMemberId: f.alice, body: '超时测试消息一' })
      insertTeamMessage(f.store, { projectId: f.projectId, authorMemberId: f.alice, body: '超时测试消息二' })

      const gate = deferred<TeamMemoryModelResult>()
      let calls = 0
      const driver = {
        external: true,
        runtimeId: 'cli_codex',
        extract: (): Promise<TeamMemoryModelResult> => {
          calls += 1
          if (calls === 1) return gate.promise
          return Promise.resolve({ payload: validPayload('重试成功摘要'), costUsd: 0.4 })
        }
      }
      const input = {
        projectId: f.projectId,
        trigger: 'chat_threshold' as const,
        stream: { type: 'chat' as const },
        purpose: 'consolidation' as const,
        now: '2026-12-22T12:00:00.000Z'
      }
      const p = runTeamMemoryExtraction(f.store, input, driver)
      expect(calls).toBe(1)
      gate.reject(new Error('request timed out after 30s'))
      const first = await p
      expect(first.status).toBe('pending_reconciliation')
      expect(first.reason).toBe('TIMEOUT_UNKNOWN_RECEIPT')
      expect(first.coveredSeq).toBeNull()

      let stats = getTeamMemoryJobStats(f.store, f.projectId)
      expect(stats.cursors[`chat:${f.projectId}:project`] ?? 0).toBe(0)
      expect(stats.unknownCostCount).toBe(1)
      expect(stats.reservedForUnknownUsd).toBeCloseTo(0.4)
      expect(stats.settledCostUsd).toBe(0)
      expect(listTeamMemoryIntents(f.store, f.projectId)).toHaveLength(1)

      // 未对账前重触发：零新增模型调用
      const blockedRetry = await runTeamMemoryExtraction(f.store, input, driver)
      expect(blockedRetry.status).toBe('pending_reconciliation')
      expect(calls).toBe(1)

      // 对账确认未扣费后可重试一次成功
      const rec = reconcileTeamMemoryIntents(f.store, {
        projectId: f.projectId,
        receipts: [{ intentId: blockedRetry.intentId!, status: 'not_charged' }]
      })
      expect(rec.settledCostUsd).toBe(0)
      stats = getTeamMemoryJobStats(f.store, f.projectId)
      expect(stats.unknownCostCount).toBe(0)
      expect(stats.reservedForUnknownUsd).toBe(0)

      const retryOk = await runTeamMemoryExtraction(f.store, input, driver)
      expect(retryOk.status).toBe('committed')
      expect(calls).toBe(2)
      expect(getTeamMemoryJobStats(f.store, f.projectId).settledCostUsd).toBeCloseTo(0.4)
      expect(getTeamMemoryJobStats(f.store, f.projectId).modelDispatched).toBe(2)
    } finally {
      f.store.close()
    }
  })
})

describe('D5-E T28 同主题合并、冲突、v1/v2 换版与 stale/superseded', () => {
  it('确认约束优先推断、建议与正式决定分开、相反建议保留来源，v1 迟到不覆盖 v2，换版标旧过期', () => {
    const f = makeFixture()
    try {
      const msgV1 = insertTeamMessage(f.store, { projectId: f.projectId, authorMemberId: f.userId, body: 'v1 讨论：每页 200 字' })
      const msgSugA = insertTeamMessage(f.store, { projectId: f.projectId, authorMemberId: f.alice, body: '建议 A 来源' })
      const msgSugB = insertTeamMessage(f.store, { projectId: f.projectId, authorMemberId: f.bob, body: '建议 B 来源' })

      // 同版本两个不同正式表述：不采用最后一句，留待确认
      const conflictFormal = mergeTeamTopicMemory(f.store, {
        projectId: f.projectId,
        kind: 'chat',
        contextKey: 'topic-std',
        audienceRef: 'project',
        topic: 'std-mobile',
        authorizationVersion: 'auth-v1',
        candidates: [
          {
            sourceRefs: [{ kind: 'message', id: msgV1.id, version: 1 }], origin: 'host', trust: 'formal', slot: 'font', planVersion: 1,
            payload: { facts: [{ text: '字号 14px', refs: [0] }], suggestions: [], openQuestions: [], nextActions: [] }
          },
          {
            sourceRefs: [{ kind: 'message', id: msgSugA.id, version: 1 }], origin: 'user', trust: 'confirmed', slot: 'font', planVersion: 1,
            payload: { facts: [{ text: '字号 16px', refs: [0] }], suggestions: [], openQuestions: [], nextActions: [] }
          }
        ]
      })
      expect(conflictFormal.record.digest.payload.facts.map((x) => x.text)).not.toContain('字号 16px')
      expect(conflictFormal.record.digest.payload.openQuestions.some((q) => q.includes('font'))).toBe(true)

      // v1 正式约束 + 模型相反建议 + 两条相反建议
      const m1 = mergeTeamTopicMemory(f.store, {
        projectId: f.projectId,
        kind: 'chat',
        contextKey: 'topic-std',
        audienceRef: 'project',
        topic: 'std-merge',
        authorizationVersion: 'auth-v1',
        candidates: [
          {
            sourceRefs: [{ kind: 'message', id: msgV1.id, version: 1 }], origin: 'host', trust: 'formal', slot: 'page-words', planVersion: 1,
            payload: { facts: [{ text: '正式标准：每页 200 字 STD_V1_FACT', refs: [0] }], suggestions: [], openQuestions: [], nextActions: [] }
          },
          {
            sourceRefs: [{ kind: 'message', id: msgSugA.id, version: 1 }], origin: 'model', trust: 'suggestion', slot: 'page-words', stance: 'against', planVersion: 1,
            payload: { facts: [], suggestions: ['建议改成每页 500 字 SUG_A_WORDS'], openQuestions: [], nextActions: [] }
          },
          {
            sourceRefs: [{ kind: 'message', id: msgSugB.id, version: 1 }], origin: 'user', trust: 'suggestion', slot: 'tone',
            payload: { facts: [], suggestions: ['用温暖口吻 TONE_A'], openQuestions: [], nextActions: [] }
          },
          {
            sourceRefs: [{ kind: 'message', id: msgSugA.id, version: 1 }], origin: 'model', trust: 'suggestion', slot: 'tone',
            payload: { facts: [], suggestions: ['用严肃口吻 TONE_B'], openQuestions: [], nextActions: [] }
          }
        ]
      })
      const text = JSON.stringify(m1.record.digest.payload)
      // 修正 payload facts text 时 clean 字串
      expect(m1.record.digest.payload.facts.some((x) => x.text.includes('每页 200 字'))).toBe(true)
      expect(m1.record.digest.payload.facts.every((x) => !x.text.includes('SUG_A_WORDS'))).toBe(true)
      expect(m1.record.digest.payload.suggestions).toEqual(expect.arrayContaining(['建议改成每页 500 字 SUG_A_WORDS', '用温暖口吻 TONE_A', '用严肃口吻 TONE_B']))
      expect(text).toContain('TONE_A')
      expect(m1.conflicts.some((c) => c.kind === 'suggestion_vs_formal' && c.slot === 'page-words')).toBe(true)
      expect(m1.conflicts.filter((c) => c.kind === 'suggestion_conflict' && c.slot === 'tone')).toHaveLength(1)
      expect(m1.record.digest.state).toBe('current')

      const lk = computeLogicalKeyOf(f, m1.record.topic, 'chat', 'topic-std')
      const meta = getTeamMemoryTopicMeta(f.store, f.projectId, lk)
      expect(meta).not.toBeNull()
      expect(meta!.suggestionSources).toHaveLength(m1.record.digest.payload.suggestions.length)
      expect(meta!.suggestionSources.some((s) => s.sourceRefs.some((r) => r.id === msgSugB.id))).toBe(true)

      // 正式换版 v2：仅 v2 生效
      f.store.db.prepare('INSERT INTO plan_confirmations (preview_token, project_id, task_ids_json, version, created_at) VALUES (?, ?, ?, ?, ?)')
        .run('pt-v2', f.projectId, '[]', 2, '2026-12-22T11:30:00.000Z')
      const appr2 = insertApprovedApproval(f.store, f.projectId, 'appr_std_v2', '确认每页 300 字标准')
      const m2 = mergeTeamTopicMemory(f.store, {
        projectId: f.projectId,
        kind: 'chat',
        contextKey: 'topic-std',
        audienceRef: 'project',
        topic: 'std-merge',
        authorizationVersion: 'auth-v1',
        candidates: [
          {
            sourceRefs: [{ kind: 'decision', id: appr2, version: 1 }], origin: 'host', trust: 'formal', slot: 'page-words', planVersion: 2,
            payload: { facts: [{ text: '正式标准：每页 300 字 STD_V2_FACT', refs: [0] }], suggestions: [], openQuestions: [], nextActions: [] }
          },
          {
            sourceRefs: [{ kind: 'message', id: msgV1.id, version: 1 }], origin: 'host', trust: 'formal', slot: 'page-words', planVersion: 1,
            payload: { facts: [{ text: '正式标准：每页 200 字 STD_V1_FACT', refs: [0] }], suggestions: [], openQuestions: [], nextActions: [] }
          }
        ]
      })
      expect(m2.record.digest.revision).toBe(2)
      expect(m2.record.digest.planVersion).toBe(2)
      expect(m2.record.digest.payload.facts).toHaveLength(1)
      expect(m2.record.digest.payload.facts[0]!.text).toContain('每页 300 字')
      expect(m2.conflicts.some((c) => c.kind === 'late_version_ignored')).toBe(true)

      // v1 模型旧结果迟到：直接 saveTeamDigest 同逻辑键也不覆盖 current v2
      const lateV1 = saveTeamDigest(f.store, {
        projectId: f.projectId,
        kind: 'chat',
        contextKey: 'topic-std',
        audienceRef: 'project',
        topic: 'std-merge',
        sourceRefs: [{ kind: 'message', id: msgV1.id, version: 1 }],
        payload: { facts: [{ text: '迟到 v1 覆盖尝试 LATE_V1_OVERWRITE', refs: [0] }], suggestions: [], openQuestions: [], nextActions: [] },
        origin: 'model',
        policyVersion: 'e7-topic-merge-v1',
        planVersion: 1,
        authorizationVersion: 'auth-v1'
      })
      expect(lateV1.ignoredStale).toBe(true)
      const currentRows = listMemoryIndex(f.store, { projectId: f.projectId, viewer: viewer(f, f.alice), topic: 'std-merge' }).items
      expect(currentRows).toHaveLength(1)
      expect(JSON.stringify(currentRows[0]!.digest.payload)).toContain('每页 300 字')
      expect(JSON.stringify(currentRows[0]!.digest.payload)).not.toContain('LATE_V1_OVERWRITE')

      // 来源内容/权限变化后 revalidate 标 stale，默认 current 查询不再返回
      f.store.db.prepare("UPDATE team_messages SET body = body || '（已修改）' WHERE id = ?").run(msgV1.id)
      const staleIds = markTeamDigestsStale(f.store, { projectId: f.projectId })
      expect(staleIds.length).toBeGreaterThan(0)
      const afterStale = listMemoryIndex(f.store, { projectId: f.projectId, viewer: viewer(f, f.alice), topic: 'std-merge', states: ['current'] })
      expect(afterStale.items).toHaveLength(0)
    } finally {
      f.store.close()
    }
  })
})

function computeLogicalKeyOf(f: Fixture, topic: string, kind: 'chat' | 'member_work' | 'memory_candidate', contextKey: string): string {
  const row = f.store.db
    .prepare('SELECT logical_key FROM team_memory_digests WHERE project_id = ? AND topic = ? AND kind = ? AND context_key = ? LIMIT 1')
    .get(f.projectId, topic, kind, contextKey) as { logical_key: string }
  return row.logical_key
}

describe('D5-E T29 撤权后查询/提示/导出/缓存无受限标记', () => {
  it('受限摘要缓存后撤权并切独立成员：所有读取面均不泄漏受限正文，不复用受限缓存', () => {
    const f = makeFixture()
    try {
      const restTask = f.store.createTask({ projectId: f.projectId, title: '受限任务', agentRole: 'research' })
      linkRestrictedWorkOrder(f.store, f.projectId, restTask)
      const restMsg = insertTeamMessage(f.store, {
        projectId: f.projectId, authorMemberId: f.alice, body: '受限消息 RESTRICTED_BODY_SECRET',
        visibility: 'restricted', taskId: restTask.id
      })

      const narrow = saveTeamDigest(f.store, {
        projectId: f.projectId, kind: 'chat', subjectMemberId: null, contextKey: 'ctx-r', audienceRef: 'pair-alice',
        audienceMemberIds: [f.alice], topic: 'rest-topic',
        sourceRefs: [{ kind: 'message', id: restMsg.id, version: 1 }],
        payload: { facts: [{ text: '受限摘要正文 RESTRICTED_DIGEST_SECRET', refs: [0] }], suggestions: [], openQuestions: [], nextActions: [] },
        origin: 'host', state: 'current', policyVersion: 'p1', authorizationVersion: 'auth-v1'
      }).record
      expect(narrow.digest.id).toBeTruthy()

      const aliceGranted = viewer(f, f.alice, { grantedRestrictedTaskIds: [restTask.id] })
      const firstCached = getCachedTeamBrief(f.store, { projectId: f.projectId, viewer: aliceGranted })
      expect(JSON.stringify(firstCached)).toContain('RESTRICTED_DIGEST_SECRET')
      expect(firstCached.fromCache).toBe(false)
      const secondCached = getCachedTeamBrief(f.store, { projectId: f.projectId, viewer: aliceGranted })
      expect(secondCached.fromCache).toBe(true)
      expect(JSON.stringify(secondCached)).toContain('RESTRICTED_DIGEST_SECRET')

      const alicePromptGranted = buildUnifiedTeamMemory(f.store, {
        memberId: f.alice, viewer: aliceGranted
      })
      expect(alicePromptGranted.promptText).toContain('RESTRICTED_DIGEST_SECRET')

      // 撤权：宿主清缓存，请求人授权版本变化且移除受限工单授权
      revokeTeamMemoryAccess(f.store, f.projectId)
      const aliceRevoked = viewer(f, f.alice, { authorizationVersion: 'auth-v2', grantedRestrictedTaskIds: [] })
      expect(JSON.stringify(listMemoryIndex(f.store, { projectId: f.projectId, viewer: aliceRevoked }))).not.toContain('RESTRICTED')
      const afterRevokeBrief = getCachedTeamBrief(f.store, { projectId: f.projectId, viewer: aliceRevoked })
      expect(afterRevokeBrief.fromCache).toBe(false)
      expect(JSON.stringify(afterRevokeBrief)).not.toContain('RESTRICTED_DIGEST_SECRET')
      expect(afterRevokeBrief.missingReasons.length).toBeGreaterThan(0)
      const afterRevokePrompt = buildUnifiedTeamMemory(f.store, { memberId: f.alice, viewer: aliceRevoked })
      expect(afterRevokePrompt.promptText).not.toContain('RESTRICTED_DIGEST_SECRET')
      const exported = exportTeamMemoryIndex(f.store, { projectId: f.projectId, viewer: aliceRevoked, includePayload: true })
      expect(JSON.stringify(exported)).not.toContain('RESTRICTED_DIGEST_SECRET')

      // 切独立成员 bob：既看不到受限摘要，也不复用 alice 的上下文/线程
      const bobViewer = viewer(f, f.bob, { authorizationVersion: 'auth-v2', grantedRestrictedTaskIds: [restTask.id] })
      expect(listMemoryIndex(f.store, { projectId: f.projectId, viewer: bobViewer }).items).toHaveLength(0)
      const bobPrompt = buildUnifiedTeamMemory(f.store, { memberId: f.bob, viewer: bobViewer })
      expect(bobPrompt.promptText).not.toContain('RESTRICTED_DIGEST_SECRET')
      expect(bobPrompt.contextKey).not.toBe('ctx-r')
      expect(getTeamDigestHidden(f, narrow.digest.id, bobViewer)).toBe(true)
    } finally {
      f.store.close()
    }
  })
})

function getTeamDigestHidden(f: Fixture, id: string, v: TeamDigestViewer): boolean {
  const row = f.store.db.prepare('SELECT * FROM team_memory_digests WHERE id = ?').get(id) as { id: string } | undefined
  return Boolean(row) && listMemoryIndex(f.store, { projectId: f.projectId, viewer: v }).items.every((i) => i.digest.id !== id)
}

describe('D5-E T30 群摘要到 100、工作线程到 92、95 未答仍到、建议不转决定、处理不重复', () => {
  it('coveredSeq 到 100 不吞掉 seq 95 未答问题或 deliveries；摘要建议不转决定；重复触发不重复处理', async () => {
    const f = makeFixture()
    try {
      setTeamMemorySettings(f.store, f.projectId, {
        backgroundConsolidation: true, allowExternalExtraction: true, chatThresholdCount: 20
      })
      setupPayg(f.store, f.projectId, 5, 0.2)

      const baseSeq = Number((f.store.db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM team_messages WHERE project_id = ?').get(f.projectId) as { m: number }).m)
      // 让新插入消息的 seq 从 baseSeq+1 起：第 95 条 seq = baseSeq + 95
      let msg95Id = ''
      let msg100Seq = 0
      let msg92ChangeSeq = 92
      for (let i = 1; i <= 100; i += 1) {
        const m = insertTeamMessage(f.store, {
          projectId: f.projectId,
          authorMemberId: i === 95 ? f.alice : f.bob,
          body: i === 95 ? '第95条未答提问 QUESTION_95_KEEP' : `群消息 ${i}`,
          mode: i === 95 ? 'ask' : 'discuss',
          mentionIds: i === 95 ? [f.alice] : []
        })
        if (i === 92) {
          msg92ChangeSeq = Number((f.store.db.prepare('SELECT change_seq FROM team_changes WHERE message_id = ?').get(m.id) as { change_seq: number }).change_seq)
        }
        if (i === 95) msg95Id = m.id
        if (i === 100) msg100Seq = m.seq
      }

      // 工作线程消费游标设在 92 对应的 change_seq
      const changeSeq92 = msg92ChangeSeq
      ensureTeamContext(f.store, { projectId: f.projectId, memberId: f.alice, contextKey: 'default' })
      f.store.db.prepare('UPDATE team_contexts SET last_applied_change_seq = ? WHERE project_id = ? AND member_id = ?')
        .run(changeSeq92, f.projectId, f.alice)

      // 为 seq 95 建投递记录（若 E4 表已存在），状态 queued 表示尚未送达/消费
      const tableExists = Boolean(f.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'team_deliveries'").get())
      if (tableExists) {
        f.store.db.prepare(`
          INSERT INTO team_deliveries (
            id, project_id, message_id, recipient_member_id, context_key, state, root_message_id,
            created_at, updated_at
          ) VALUES ('td_q95', ?, ?, ?, 'default', 'queued', ?, '2026-12-22T10:00:00.000Z', '2026-12-22T10:00:00.000Z')
        `).run(f.projectId, msg95Id, f.alice, msg95Id)
      }

      const calls: TeamMemoryModelRequest[] = []
      const driver = {
        external: true,
        runtimeId: 'cli_codex',
        extract: (req: TeamMemoryModelRequest): Promise<TeamMemoryModelResult> => {
          calls.push(req)
          return Promise.resolve({
            payload: {
              facts: [{ text: '群摘要已完成', refs: [0] }],
              suggestions: ['未确认建议 SUGGESTION_NOT_DECISION'],
              openQuestions: [],
              nextActions: []
            },
            costUsd: 0.1
          })
        }
      }
      const res = await runTeamMemoryExtraction(f.store, {
        projectId: f.projectId, trigger: 'chat_threshold', stream: { type: 'chat' }, purpose: 'consolidation'
      }, driver)
      expect(res.status).toBe('committed')
      expect(res.coveredSeq?.through).toBe(msg100Seq)

      const chatDigest = listMemoryIndex(f.store, {
        projectId: f.projectId, viewer: viewer(f, f.alice), kind: 'chat', states: ['proposed']
      }).items[0]!
      expect(chatDigest.digest.coveredSeq?.through).toBe(msg100Seq)
      expect(chatDigest.digest.payload.suggestions).toContain('未确认建议 SUGGESTION_NOT_DECISION')
      expect(chatDigest.digest.payload.facts.every((fact) => !fact.text.includes('SUGGESTION_NOT_DECISION'))).toBe(true)

      // 95 未答仍到：简报与统一提示词都包含，且只出现一次
      const brief = getTeamBrief(f.store, { projectId: f.projectId, viewer: viewer(f, f.alice) })
      const q95Matches = (brief.unanswered ?? []).filter((u) => u.messageId === msg95Id)
      expect(q95Matches).toHaveLength(1)
      if (tableExists) expect(q95Matches[0]!.deliveryState).toBe('queued')
      const unified = buildUnifiedTeamMemory(f.store, { memberId: f.alice, viewer: viewer(f, f.alice) })
      expect(occurrenceCount(unified.promptText, 'QUESTION_95_KEEP')).toBe(1)

      // 即使工作线程游标跨过 95（已读消费但未答复、投递仍 queued），简报未答列表仍保留它
      consumeTeamContext(f.store, {
        projectId: f.projectId, memberId: f.alice, contextKey: 'default',
        throughChangeSeq: Number((f.store.db.prepare('SELECT COALESCE(MAX(change_seq),0) AS m FROM team_changes WHERE project_id = ?').get(f.projectId) as { m: number }).m),
        processedMessageIds: [msg95Id]
      })
      const briefAfterConsume = getTeamBrief(f.store, { projectId: f.projectId, viewer: viewer(f, f.alice) })
      expect((briefAfterConsume.unanswered ?? []).filter((u) => u.messageId === msg95Id)).toHaveLength(1)
      expect((briefAfterConsume.unanswered ?? []).filter((u) => u.messageId === msg95Id)[0]!.body).toContain('QUESTION_95_KEEP')

      // 处理不重复：同批输入重触发不重复调用模型，也不新增同 inputHash 摘要
      const again = await runTeamMemoryExtraction(f.store, {
        projectId: f.projectId, trigger: 'chat_idle', stream: { type: 'chat' }, purpose: 'consolidation'
      }, driver)
      expect(again.modelCalled).toBe(false)
      expect(calls).toHaveLength(1)
      const sameHashCount = f.store.db
        .prepare('SELECT COUNT(*) AS n FROM team_memory_digests WHERE input_hash = ? AND origin = ?')
        .get(chatDigest.digest.inputHash, 'model') as { n: number }
      expect(sameHashCount.n).toBe(1)
    } finally {
      f.store.close()
    }
  })
})

describe('D5-E T31 离线/退组/无运行/无身份子代理简报', () => {
  it('保留合法历史署名与可验证成果，无工作标无记录，不伪造子代理成员、不泄私人笔记与越权子任务摘要', () => {
    const f = makeFixture()
    try {
      const offline = addMember(f.store, f.projectId, 'tmm_offline_worker')
      const departed = addMember(f.store, f.projectId, 'tmm_departed_worker')
      const noWork = addMember(f.store, f.projectId, 'tmm_nowork_worker')
      const privateNoteMarker = 'PRIVATE_SESSION_NOTE_9f8e7d'

      const offlineTask = f.store.createTask({ projectId: f.projectId, title: '离线成员任务', agentRole: 'research' })
      f.store.db.prepare("UPDATE tasks SET assignee = ?, status = 'done', output_summary = '离线成员公开成果' WHERE id = ?").run(offline, offlineTask.id)
      f.store.db.prepare("UPDATE team_members SET status = 'inactive' WHERE id = ?").run(departed)
      f.store.db.prepare('UPDATE team_members SET display_name = ? WHERE id = ?').run('前成员署名保留', departed)

      // 私人会话事件笔记（绝不进入简报/提示词/导出）
      const session = f.store.createAgentSession({
        projectId: f.projectId, agentRole: 'research', runtimeId: 'cli_codex'
      })
      f.store.db.prepare('UPDATE agent_sessions SET member_id = ? WHERE id = ?').run(f.alice, session.id)
      f.store.db.prepare(`
        INSERT INTO agent_session_events (id, session_id, seq, type, payload_json, created_at)
        VALUES (?, ?, 1, 'message', ?, '2026-12-22T10:00:00.000Z')
      `).run('ase_priv_1', session.id, JSON.stringify({ text: privateNoteMarker }))

      // 父任务 + 无独立 team_members 身份的受限子任务
      const parentTask = f.store.createTask({ projectId: f.projectId, title: '父任务', agentRole: 'research' })
      const childTask = f.store.createTask({ projectId: f.projectId, title: '子代理子任务', agentRole: 'research' })
      f.store.db.prepare("UPDATE tasks SET parent_task_id = ?, assignee = 'external-worker-no-identity', status = 'done', output_summary = 'CHILD_RESTRICTED_SUMMARY_X' WHERE id = ?")
        .run(parentTask.id, childTask.id)
      linkRestrictedWorkOrder(f.store, f.projectId, childTask)
      const bobPrivateTask = f.store.createTask({ projectId: f.projectId, title: 'bob 私有任务', agentRole: 'research' })
      linkRestrictedWorkOrder(f.store, f.projectId, bobPrivateTask)
      insertTeamMessage(f.store, {
        projectId: f.projectId, authorMemberId: f.alice, body: 'ALICE_TASK_PRIVATE_MARKER',
        visibility: 'task', taskId: bobPrivateTask.id
      })

      const bobViewer = viewer(f, f.bob)
      const brief = getTeamBrief(f.store, { projectId: f.projectId, viewer: bobViewer })
      const members = brief.members ?? []
      const ids = members.map((m) => m.memberId)
      expect(ids).toContain(offline)
      expect(ids).toContain(departed)
      expect(ids).toContain(noWork)
      expect(ids).not.toContain('external-worker-no-identity')
      expect(members).toHaveLength(new Set(ids).size)

      expect(members.find((m) => m.memberId === offline)).toMatchObject({ isOffline: true, progress: 'completed' })
      expect(members.find((m) => m.memberId === offline)!.displayName).toBe('成员-tmm_offline_worker')
      expect(members.find((m) => m.memberId === departed)).toMatchObject({ departed: true, memberStatus: 'inactive', displayName: '前成员署名保留' })
      expect(members.find((m) => m.memberId === noWork)).toMatchObject({ progress: 'no_verified_record', reason: '暂无可验证记录' })

      // bob 无 childTask 受限授权：父任务可见但子任务结果不可见
      const parentForBob = (brief.parentTaskResults ?? []).find((p) => p.parentTaskId === parentTask.id)
      expect(parentForBob).toBeTruthy()
      expect(parentForBob!.childResults).toEqual([])
      expect(JSON.stringify(brief)).not.toContain('CHILD_RESTRICTED_SUMMARY_X')
      expect(JSON.stringify(brief)).not.toContain(privateNoteMarker)
      expect(JSON.stringify(brief)).not.toContain('ALICE_TASK_PRIVATE_MARKER')

      // bob 获得 childTask 受限授权后，仅在父任务受限成果下看到子任务摘要
      const briefGranted = getTeamBrief(f.store, {
        projectId: f.projectId, viewer: viewer(f, f.bob, { grantedRestrictedTaskIds: [childTask.id] })
      })
      const parentGranted = (briefGranted.parentTaskResults ?? []).find((p) => p.parentTaskId === parentTask.id)
      expect(parentGranted!.childResults.map((c) => c.summary)).toContain('CHILD_RESTRICTED_SUMMARY_X')
      expect(JSON.stringify(briefGranted)).not.toContain(privateNoteMarker)

      const bobPrompt = buildUnifiedTeamMemory(f.store, { memberId: f.bob, viewer: bobViewer })
      expect(bobPrompt.promptText).not.toContain(privateNoteMarker)
      expect(bobPrompt.promptText).not.toContain('CHILD_RESTRICTED_SUMMARY_X')
      const exp = exportTeamMemoryIndex(f.store, { projectId: f.projectId, viewer: bobViewer, includePayload: true })
      expect(JSON.stringify(exp)).not.toContain(privateNoteMarker)
    } finally {
      f.store.close()
    }
  })
})

describe('D5-E T32 三入口同源去重、超预算与关闭学习记忆', () => {
  it('三入口同源同版只注入一次；useLearnedMemory=false 不注入学习但保留正式约束；超预算约束仍在', () => {
    const f = makeFixture()
    try {
      f.store.db.prepare('INSERT INTO plan_confirmations (preview_token, project_id, task_ids_json, version, created_at) VALUES (?, ?, ?, 5, ?)')
        .run('pt-t32', f.projectId, '[]', '2026-12-22T09:00:00.000Z')
      const task = f.store.createTask({ projectId: f.projectId, title: '约束任务 T32', agentRole: 'research' })
      f.store.db.prepare('UPDATE tasks SET assignee = ? WHERE id = ?').run(f.bob, task.id)
      const msg = insertTeamMessage(f.store, { projectId: f.projectId, authorMemberId: f.alice, body: '共享来源消息源 SHARED_SRC_BODY' })
      const ref = [{ kind: 'message' as const, id: msg.id, version: 1 }]

      saveTeamDigest(f.store, {
        projectId: f.projectId, kind: 'member_work', subjectMemberId: f.bob, contextKey: 'other-ctx', audienceRef: `member:${f.bob}`,
        topic: 'mw-shared', sourceRefs: ref,
        payload: { facts: [{ text: '成员摘要同源内容 DUP_SHARED_MARK', refs: [0] }], suggestions: [], openQuestions: [], nextActions: [] },
        origin: 'host', state: 'current', policyVersion: 'p1', authorizationVersion: 'auth-v1'
      })
      saveTeamDigest(f.store, {
        projectId: f.projectId, kind: 'chat', subjectMemberId: null, contextKey: 'ctx-brief', audienceRef: 'project',
        topic: 'chat-shared', sourceRefs: ref,
        payload: { facts: [{ text: '简报同源内容 DUP_SHARED_MARK', refs: [0] }], suggestions: [], openQuestions: [], nextActions: [] },
        origin: 'host', state: 'current', policyVersion: 'p1', authorizationVersion: 'auth-v1'
      })
      saveTeamDigest(f.store, {
        projectId: f.projectId, kind: 'memory_candidate', subjectMemberId: null, contextKey: 'default', audienceRef: 'project',
        topic: 'learned-pref', sourceRefs: ref,
        payload: { facts: [{ text: '可选学习记忆 LEARNED_OPTIONAL_MARK', refs: [0] }], suggestions: [], openQuestions: [], nextActions: [] },
        origin: 'model', policyVersion: 'p-learn', authorizationVersion: 'auth-v1'
      })
      // 模型 learning 草稿需宿主核实后转 current 才是可加载长期学习项
      const learnedProposed = listMemoryIndex(f.store, {
        projectId: f.projectId, viewer: viewer(f, f.bob), kind: 'memory_candidate', states: ['proposed']
      }).items[0]!
      transitionTeamDigestState(f.store, {
        projectId: f.projectId, id: learnedProposed.digest.id, state: 'current',
        expectedRevision: learnedProposed.digest.revision, hostVerified: true
      })
      f.store.createProjectMemory({ projectId: f.projectId, content: 'CEO正式约束 FACT_CEO_KEEP', source: 'ceo' })

      const v = viewer(f, f.bob)
      const on = buildUnifiedTeamMemory(f.store, { memberId: f.bob, contextKey: 'other-ctx', viewer: v, useLearnedMemory: true })
      expect(occurrenceCount(on.promptText, 'DUP_SHARED_MARK')).toBe(1)
      expect(on.includedSourceKeys.filter((k) => k === `message:${msg.id}:1`)).toHaveLength(1)
      expect(on.deduplicatedSourceCount).toBeGreaterThanOrEqual(1)
      expect(on.promptText).toContain('LEARNED_OPTIONAL_MARK')
      expect(on.promptText).toContain('FACT_CEO_KEEP')
      expect(on.constraintsText).toContain('生效计划版本=5')

      const off = buildUnifiedTeamMemory(f.store, { memberId: f.bob, contextKey: 'other-ctx', viewer: v, useLearnedMemory: false })
      expect(off.promptText).not.toContain('LEARNED_OPTIONAL_MARK')
      expect(off.promptText).not.toContain('可选学习记忆（非正式约束）')
      expect(off.promptText).toContain('FACT_CEO_KEEP')
      expect(off.promptText).toContain('生效计划版本=5')
      expect(off.promptText).toContain('约束任务 T32')

      const overBudget = buildUnifiedTeamMemory(f.store, {
        memberId: f.bob, contextKey: 'other-ctx', viewer: v, useLearnedMemory: true, budgetChars: 5
      })
      expect(overBudget.promptText).toContain('生效计划版本=5')
      expect(overBudget.promptText).toContain('FACT_CEO_KEEP')
      expect(overBudget.promptText).toContain('约束任务 T32')
      expect(overBudget.promptText).not.toContain('LEARNED_OPTIONAL_MARK')
      expect(overBudget.omittedLearnedCount + overBudget.omittedOverBudgetCount).toBeGreaterThan(0)

      // 已注入过的来源版本通过 excludeSourceKeys 不再次注入
      const repeatTurn = buildUnifiedTeamMemory(f.store, {
        memberId: f.bob, contextKey: 'other-ctx', viewer: v, useLearnedMemory: true, excludeSourceKeys: on.includedSourceKeys
      })
      expect(repeatTurn.promptText).not.toContain('LEARNED_OPTIONAL_MARK')
    } finally {
      f.store.close()
    }
  })
})

describe('D5-E T33 / H7 用户纠正、忘记、防重放与墓碑非内容', () => {
  it('保存/纠正/忘记后刷新、重启、重放与迟到提炼都不复活；导出与 DB 清正文，业务审批保留，外部记忆单列', async () => {
    const f = makeFixture()
    let store2: AdeStore | null = null
    try {
      setTeamMemorySettings(f.store, f.projectId, {
        generateLearnedMemory: true, allowExternalExtraction: true, chatThresholdCount: 1
      })
      setupPayg(f.store, f.projectId, 10, 0.2)
      const approvalId = insertApprovedApproval(f.store, f.projectId, 'appr_h7_keep', '发布审批记录')
      const sourceMsg = insertTeamMessage(f.store, { projectId: f.projectId, authorMemberId: f.userId, body: '用户明确偏好来源消息' })

      const saved = saveUserTeamMemory(f.store, {
        projectId: f.projectId, actorMemberId: f.userId, topic: 'pref-page-size',
        payload: { facts: [{ text: '初始偏好 OLD_PREF_TEXT', refs: [0] }], suggestions: [], openQuestions: [], nextActions: [] },
        sourceRefs: [{ kind: 'message', id: sourceMsg.id, version: 1 }],
        authorizationVersion: 'auth-v1'
      })
      const corrected = correctTeamMemory(f.store, {
        projectId: f.projectId, actorMemberId: f.userId, topic: 'pref-page-size',
        payload: { facts: [{ text: '纠正后偏好正文 PREF_SECRET_300 每页300字', refs: [0] }], suggestions: [], openQuestions: [], nextActions: [] },
        sourceRefs: [{ kind: 'message', id: sourceMsg.id, version: 1 }],
        authorizationVersion: 'auth-v1', expectedRevision: saved.record.digest.revision
      })
      expect(corrected.record.digest.revision).toBe(2)
      const recalledBefore = listMemoryIndex(f.store, { projectId: f.projectId, viewer: viewer(f, f.userId), topic: 'pref-page-size' })
      expect(JSON.stringify(recalledBefore)).toContain('PREF_SECRET_300')
      expect(JSON.stringify(recalledBefore)).not.toContain('OLD_PREF_TEXT')

      const exportPath = join(f.dir, 'memory-index-export.json')
      const exportedWithBody = exportTeamMemoryIndex(f.store, {
        projectId: f.projectId, viewer: viewer(f, f.userId), filePath: exportPath, includePayload: true
      })
      expect(JSON.stringify(exportedWithBody)).toContain('PREF_SECRET_300')
      expect(readFileSync(exportPath, 'utf-8')).toContain('PREF_SECRET_300')

      // 启动同逻辑键的在途模型提炼（迟到结果）
      const gate = deferred<TeamMemoryModelResult>()
      let driverCalls = 0
      const driver = {
        external: true,
        runtimeId: 'cli_codex',
        extract: (): Promise<TeamMemoryModelResult> => { driverCalls += 1; return gate.promise }
      }
      const lateJob = runTeamMemoryExtraction(f.store, {
        projectId: f.projectId, trigger: 'manual', stream: { type: 'chat' }, purpose: 'memory_candidate',
        topic: 'pref-page-size', contextKey: 'default'
      }, driver)
      expect(driverCalls).toBe(1)

      const forgotten = forgetTeamMemory(f.store, {
        projectId: f.projectId, actorMemberId: f.userId, digestIds: [corrected.record.digest.id]
      })
      expect(forgotten.businessEvidencePreserved).toBe(true)
      expect(forgotten.tombstonesWritten).toBeGreaterThan(0)
      expect(forgotten.externalMemory.verified).toBe(false)
      expect(forgotten.externalMemory.canGuaranteeErasure).toBe(false)
      expect(forgotten.externalMemory.note).toContain('外部 Runtime')
      expect(forgotten.exportsRewritten).toContain(exportPath)
      expect(forgotten.externalMemory.externalSessions.length).toBeGreaterThanOrEqual(0)

      // 立即刷新与文件导出无正文；DB 内所有 revision payload 已清空
      expect(listMemoryIndex(f.store, { projectId: f.projectId, viewer: viewer(f, f.userId), topic: 'pref-page-size' }).items).toEqual([])
      expect(readFileSync(exportPath, 'utf-8')).not.toContain('PREF_SECRET_300')
      expect(readFileSync(exportPath, 'utf-8')).not.toContain('OLD_PREF_TEXT')
      const rawPayloads = f.store.db.prepare("SELECT payload_json FROM team_memory_digests WHERE topic = 'pref-page-size'").all() as Array<{ payload_json: string }>
      expect(rawPayloads.length).toBeGreaterThanOrEqual(2)
      for (const row of rawPayloads) expect(row.payload_json).not.toContain('PREF_SECRET_300')

      // 墓碑只存非内容标识
      const tombstoneRow = f.store.db.prepare("SELECT value FROM app_settings WHERE key = ?").get(`team_memory_tombstones:${f.projectId}`) as { value: string }
      expect(tombstoneRow.value).not.toContain('PREF_SECRET_300')
      expect(tombstoneRow.value).not.toContain('pref-page-size')
      expect(tombstoneRow.value).toContain('logicalKey')

      // 业务审批与聊天证据保留
      expect((f.store.db.prepare('SELECT status FROM approvals WHERE id = ?').get(approvalId) as { status: string }).status).toBe('approved')
      expect((f.store.db.prepare('SELECT body FROM team_messages WHERE id = ?').get(sourceMsg.id) as { body: string }).body).toBe('用户明确偏好来源消息')

      // 迟到提炼完成也不能复活
      gate.resolve({ payload: { facts: [{ text: '迟到复活 PREF_SECRET_300', refs: [0] }], suggestions: [], openQuestions: [], nextActions: [] }, costUsd: 0.1 })
      const lateResult = await lateJob
      expect(lateResult.status).toBe('forgotten_blocked')
      expect(listMemoryIndex(f.store, { projectId: f.projectId, viewer: viewer(f, f.userId), topic: 'pref-page-size' }).items).toEqual([])

      // 重启（关闭并重开 SQLite）后仍不复活
      f.store.close()
      store2 = new AdeStore(f.dbPath)
      const viewer2 = { principalId: f.userId, authorizationVersion: 'auth-v1' }
      expect(listMemoryIndex(store2, { projectId: f.projectId, viewer: viewer2, topic: 'pref-page-size' }).items).toEqual([])
      const exportAfterRestart = exportTeamMemoryIndex(store2, { projectId: f.projectId, viewer: viewer2, includePayload: true })
      expect(JSON.stringify(exportAfterRestart)).not.toContain('PREF_SECRET_300')
      expect(JSON.stringify(exportAfterRestart.entries)).not.toContain('每页300字')

      // 重放普通写入不能复活；显式重新保存才恢复，且不携带旧正文
      expectTeamErrorCode(() => saveUserTeamMemory(store2!, {
        projectId: f.projectId, actorMemberId: f.userId, topic: 'pref-page-size',
        payload: { facts: [{ text: '重放旧偏好 PREF_SECRET_300', refs: [0] }], suggestions: [], openQuestions: [], nextActions: [] },
        sourceRefs: [{ kind: 'message', id: sourceMsg.id, version: 1 }],
        authorizationVersion: 'auth-v1'
      }), 'TEAM_DIGEST_FORGOTTEN')

      const resaved = saveUserTeamMemory(store2, {
        projectId: f.projectId, actorMemberId: f.userId, topic: 'pref-page-size', explicitResave: true,
        payload: { facts: [{ text: '明确重新保存的新偏好 RESAVE_NEW_OK', refs: [0] }], suggestions: [], openQuestions: [], nextActions: [] },
        sourceRefs: [{ kind: 'message', id: sourceMsg.id, version: 1 }],
        authorizationVersion: 'auth-v1'
      })
      expect(resaved.record.digest.state).toBe('current')
      const afterResave = listMemoryIndex(store2, { projectId: f.projectId, viewer: viewer2, topic: 'pref-page-size' })
      expect(JSON.stringify(afterResave)).toContain('RESAVE_NEW_OK')
      expect(JSON.stringify(afterResave)).not.toContain('PREF_SECRET_300')
      expect((store2.db.prepare('SELECT status FROM approvals WHERE id = ?').get(approvalId) as { status: string }).status).toBe('approved')
    } finally {
      store2?.close()
      // f.store 可能已在测试中途关闭；安全兜底
      try { f.store.close() } catch { /* ignore */ }
    }
  })
})

describe('D5-E T34 配额未知/不足/关闭/禁外发/暂停/未授权零新增调用', () => {
  it('各门禁独立生效且零模型调用；事实与简报仍可查', async () => {
    const f = makeFixture()
    try {
      const m1 = addMember(f.store, f.projectId, 'tmm_m1')
      const m2 = addMember(f.store, f.projectId, 'tmm_m2')
      const m3 = addMember(f.store, f.projectId, 'tmm_m3')
      const m4 = addMember(f.store, f.projectId, 'tmm_m4')
      const m5 = addMember(f.store, f.projectId, 'tmm_m5')
      const m6 = addMember(f.store, f.projectId, 'tmm_m6')
      const m7 = addMember(f.store, f.projectId, 'tmm_m7')
      const members = [m1, m2, m3, m4, m5, m6, m7]
      for (const m of members) {
        const t = f.store.createTask({ projectId: f.projectId, title: `门禁任务 ${m}`, agentRole: 'research' })
        f.store.db.prepare('UPDATE tasks SET assignee = ? WHERE id = ?').run(m, t.id)
      }

      let externalCalls = 0
      const driver = {
        external: true,
        runtimeId: 'cli_codex',
        extract: (): Promise<TeamMemoryModelResult> => {
          externalCalls += 1
          return Promise.resolve({ payload: validPayload('提炼结果'), costUsd: 0.2 })
        }
      }
      const baseSettings = {
        generateLearnedMemory: true, allowExternalExtraction: true, backgroundConsolidation: true
      }
      const runFor = (memberId: string, overrides: Partial<Parameters<typeof runTeamMemoryExtraction>[1]> = {}) =>
        runTeamMemoryExtraction(f.store, {
          projectId: f.projectId, trigger: 'manual',
          stream: { type: 'member', memberId },
          purpose: 'memory_candidate',
          ...overrides
        } as Parameters<typeof runTeamMemoryExtraction>[1], driver)

      // 1) 关闭 generateLearnedMemory
      setTeamMemorySettings(f.store, f.projectId, { ...baseSettings, generateLearnedMemory: false })
      setupPayg(f.store, f.projectId, 10, 0.2)
      const offRes = await runFor(m1)
      expect(offRes.status).toBe('skipped')
      expect(offRes.reason).toBe('SETTINGS_DISABLED')
      expect(externalCalls).toBe(0)
      expect(getTeamMemoryJobStats(f.store, f.projectId).modelDispatched).toBe(0)

      // 2) 禁外发
      setTeamMemorySettings(f.store, f.projectId, { ...baseSettings, allowExternalExtraction: false })
      const extRes = await runFor(m2)
      expect(extRes.reason).toBe('EXTERNAL_EXTRACTION_DISABLED')
      expect(externalCalls).toBe(0)

      // 3) 暂停（记忆设置暂停与 bot 暂停都阻断模型，事实仍可读）
      setTeamMemorySettings(f.store, f.projectId, { ...baseSettings, paused: true })
      const pauseRes = await runFor(m3)
      expect(pauseRes.reason).toBe('PAUSED')
      setTeamMemorySettings(f.store, f.projectId, { ...baseSettings, paused: false })
      setBotPaused(f.store, f.projectId, true)
      const botPauseRes = await runFor(m3)
      expect(botPauseRes.reason).toBe('PAUSED')
      setBotPaused(f.store, f.projectId, false)
      expect(externalCalls).toBe(0)
      expect(getTeamBrief(f.store, { projectId: f.projectId, viewer: viewer(f, f.alice) }).members!.length).toBeGreaterThan(0)

      // 4) 配额未知：订阅 dailyCallLimit=null 不可观测 -> 零调用；显式 knownRemainingUsd=null 也零调用
      confirmCostAuthorization(f.store, {
        projectId: f.projectId, billingMode: 'subscription', allowedRuntimeIds: ['cli_codex'],
        extraSpendCapUsd: 0, subscriptionSource: '外部订阅', subscriptionDailyCallLimit: null
      })
      setTeamMemorySettings(f.store, f.projectId, { ...baseSettings, dailyModelCallLimit: null })
      const quotaUnknownSub = await runFor(m4)
      expect(quotaUnknownSub.reason).toBe('QUOTA_UNKNOWN')
      setupPayg(f.store, f.projectId, 10, 0.2)
      const quotaUnknownUsd = await runFor(m4, { knownRemainingUsd: null })
      expect(quotaUnknownUsd.reason).toBe('QUOTA_UNKNOWN')
      expect(externalCalls).toBe(0)

      // 5) 配额不足：剩余金额小于单次可信上限；订阅当日剩余次数为 0
      const quotaLowUsd = await runFor(m5, { knownRemainingUsd: 0.1 })
      expect(quotaLowUsd.reason).toBe('QUOTA_INSUFFICIENT')
      const quotaLowCalls = await runFor(m5, { knownRemainingCalls: 0 })
      expect(quotaLowCalls.reason).toBe('QUOTA_INSUFFICIENT')
      expect(externalCalls).toBe(0)

      // 6) 未授权与授权撤销
      revokeCostAuthorization(f.store, f.projectId)
      const unauth = await runFor(m6)
      expect(unauth.reason).toBe('UNAUTHORIZED')
      expect(externalCalls).toBe(0)
      setupPayg(f.store, f.projectId, 10, 0.2)

      // 7) 正向对照：门禁全部满足时调用发生一次并计费
      const ok = await runFor(m7)
      expect(ok.status).toBe('committed')
      expect(ok.modelCalled).toBe(true)
      expect(externalCalls).toBe(1)
      expect(getTeamMemoryJobStats(f.store, f.projectId).modelDispatched).toBe(1)
      expect(getTeamMemoryJobStats(f.store, f.projectId).settledCostUsd).toBeCloseTo(0.2)
      // 已批准业务事实仍正常查询
      expect(listMemoryIndex(f.store, { projectId: f.projectId, viewer: viewer(f, m7), states: ['current', 'proposed'] }).items.length).toBeGreaterThan(0)
    } finally {
      f.store.close()
    }
  })

  it('订阅日调用上限计数把未知/在途调用算入，不把未知当 0 或免费', async () => {
    const f = makeFixture()
    try {
      setTeamMemorySettings(f.store, f.projectId, {
        generateLearnedMemory: true, allowExternalExtraction: true, dailyModelCallLimit: 1
      })
      confirmCostAuthorization(f.store, {
        projectId: f.projectId, billingMode: 'subscription', allowedRuntimeIds: ['cli_codex'],
        extraSpendCapUsd: 0, subscriptionSource: 'plan', subscriptionDailyCallLimit: 1
      })
      const memberId = addMember(f.store, f.projectId, 'tmm_sub_worker')
      const task = f.store.createTask({ projectId: f.projectId, title: '订阅任务', agentRole: 'research' })
      f.store.db.prepare('UPDATE tasks SET assignee = ? WHERE id = ?').run(memberId, task.id)

      const gate = deferred<TeamMemoryModelResult>()
      let calls = 0
      const driver = {
        external: true, runtimeId: 'cli_codex',
        extract: () => { calls += 1; return gate.promise }
      }
      const p1 = runTeamMemoryExtraction(f.store, {
        projectId: f.projectId, trigger: 'manual', stream: { type: 'member', memberId }
      }, driver)
      // 第一次调用挂起/超时回执未知后，第二次不同成员同样受每日 1 次上限约束（在途即占用次数）
      gate.reject(new Error('timeout without receipt'))
      const r1 = await p1
      expect(r1.status).toBe('pending_reconciliation')
      const otherMember = addMember(f.store, f.projectId, 'tmm_sub_worker_2')
      const task2 = f.store.createTask({ projectId: f.projectId, title: '订阅任务2', agentRole: 'research' })
      f.store.db.prepare('UPDATE tasks SET assignee = ? WHERE id = ?').run(otherMember, task2.id)
      const r2 = await runTeamMemoryExtraction(f.store, {
        projectId: f.projectId, trigger: 'manual', stream: { type: 'member', memberId: otherMember }
      }, driver)
      expect(r2.status).toBe('skipped')
      expect(r2.reason).toBe('QUOTA_INSUFFICIENT')
      expect(calls).toBe(1)
      expect(getTeamMemoryJobStats(f.store, f.projectId).modelDispatched).toBe(1)
    } finally {
      f.store.close()
    }
  })
})

describe('D5-E T35 回执未知重启重触发与对账幂等', () => {
  it('调用发出后回执未知：重启重触发不重复调用/扣费，未知预占非零；回执到达后幂等结算不重复提炼', async () => {
    const f = makeFixture()
    let store2: AdeStore | null = null
    try {
      setTeamMemorySettings(f.store, f.projectId, {
        backgroundConsolidation: true, allowExternalExtraction: true, chatThresholdCount: 1
      })
      setupPayg(f.store, f.projectId, 10, 0.5)
      insertTeamMessage(f.store, { projectId: f.projectId, authorMemberId: f.alice, body: 'T35 群消息 A' })
      insertTeamMessage(f.store, { projectId: f.projectId, authorMemberId: f.alice, body: 'T35 群消息 B' })

      let calls1 = 0
      const driver1 = {
        external: true, runtimeId: 'cli_codex',
        extract: (): Promise<TeamMemoryModelResult> => {
          calls1 += 1
          return Promise.reject(new Error('connection reset after request dispatched'))
        }
      }
      const input = {
        projectId: f.projectId, trigger: 'chat_threshold' as const,
        stream: { type: 'chat' as const }, purpose: 'consolidation' as const
      }
      const r1 = await runTeamMemoryExtraction(f.store, input, driver1)
      expect(r1.status).toBe('pending_reconciliation')
      expect(r1.intentId).not.toBeNull()
      expect(calls1).toBe(1)
      const stats1 = getTeamMemoryJobStats(f.store, f.projectId)
      expect(stats1.modelDispatched).toBe(1)
      expect(stats1.settledCostUsd).toBe(0)
      expect(stats1.unknownCostCount).toBe(1)
      expect(stats1.reservedForUnknownUsd).toBeCloseTo(0.5)
      expect(stats1.reservedForUnknownUsd).toBeGreaterThan(0)
      expect(stats1.cursors[`chat:${f.projectId}:project`] ?? 0).toBe(0)

      // 重启：关闭原连接并重新打开数据库，再重触发同一任务
      f.store.close()
      store2 = new AdeStore(f.dbPath)
      let callsAfterRestart = 0
      const driver2 = {
        external: true, runtimeId: 'cli_codex',
        extract: (): Promise<TeamMemoryModelResult> => { callsAfterRestart += 1; return Promise.resolve({ payload: validPayload('不应执行'), costUsd: 0.5 }) }
      }
      const r2 = await runTeamMemoryExtraction(store2, input, driver2)
      expect(r2.status).toBe('pending_reconciliation')
      expect(r2.reason).toBe('RECEIPT_UNKNOWN')
      expect(r2.intentId).toBe(r1.intentId)
      expect(callsAfterRestart).toBe(0)
      expect(getTeamMemoryJobStats(store2, f.projectId).modelDispatched).toBe(1)
      expect(getTeamMemoryJobStats(store2, f.projectId).reservedForUnknownUsd).toBeGreaterThan(0)

      // 对账仍未知：仍阻塞重发且不扣费入账
      reconcileTeamMemoryIntents(store2, {
        projectId: f.projectId, receipts: [{ intentId: r1.intentId!, status: 'still_unknown' }]
      })
      expect(getTeamMemoryJobStats(store2, f.projectId).pendingReconciliationCount).toBe(1)
      const r3 = await runTeamMemoryExtraction(store2, input, driver2)
      expect(r3.modelCalled).toBe(false)
      expect(callsAfterRestart).toBe(0)

      // 对账确认 settled + 返回原结果：直接落结果不再调模型，金额只记一次，重复回执幂等
      const digestsBefore = Number((store2.db.prepare('SELECT COUNT(*) AS n FROM team_memory_digests').get() as { n: number }).n)
      const settle1 = reconcileTeamMemoryIntents(store2, {
        projectId: f.projectId,
        receipts: [{
          intentId: r1.intentId!, status: 'settled', costUsd: 0.35, receiptRef: 'rcpt-ext-1',
          result: { payload: validPayload('对账补回群摘要'), costUsd: 0.35 }
        }]
      })
      expect(settle1.settledCostUsd).toBeCloseTo(0.35)
      expect(settle1.reservedForUnknownUsd).toBe(0)
      expect(getTeamMemoryJobStats(store2, f.projectId).unknownCostCount).toBe(0)
      expect(callsAfterRestart).toBe(0)
      const digestsAfter = Number((store2.db.prepare('SELECT COUNT(*) AS n FROM team_memory_digests').get() as { n: number }).n)
      expect(digestsAfter).toBe(digestsBefore + 1)

      const settle2 = reconcileTeamMemoryIntents(store2, {
        projectId: f.projectId,
        receipts: [{ intentId: r1.intentId!, status: 'settled', costUsd: 0.35, receiptRef: 'rcpt-ext-1' }]
      })
      expect(settle2.settledCostUsd).toBeCloseTo(0.35)

      // 同一输入再触发：不重复提炼、不新增模型调用
      const r4 = await runTeamMemoryExtraction(store2, input, driver2)
      expect(r4.modelCalled).toBe(false)
      expect(callsAfterRestart).toBe(0)

      // 也覆盖“模型返回结果但 costUsd=null 未知费用”：摘要可暂存但回执费用未知、重触发零调用
      insertTeamMessage(store2, { projectId: f.projectId, authorMemberId: f.alice, body: 'T35 第三批新消息' })
      let callsNullCost = 0
      const driverNullCost = {
        external: true, runtimeId: 'cli_codex',
        extract: (): Promise<TeamMemoryModelResult> => {
          callsNullCost += 1
          return Promise.resolve({ payload: validPayload('未知费用摘要'), costUsd: null })
        }
      }
      const r5 = await runTeamMemoryExtraction(store2, input, driverNullCost)
      expect(r5.status).toBe('committed')
      expect(r5.reason).toBe('COMMITTED_COST_UNKNOWN')
      expect(callsNullCost).toBe(1)
      const st5 = getTeamMemoryJobStats(store2, f.projectId)
      expect(st5.unknownCostCount).toBe(1)
      expect(st5.reservedForUnknownUsd).toBeGreaterThan(0)
      const r6 = await runTeamMemoryExtraction(store2, input, driverNullCost)
      expect(r6.status).toBe('pending_reconciliation')
      expect(r6.modelCalled).toBe(false)
      expect(callsNullCost).toBe(1)
    } finally {
      try { f.store.close() } catch { /* ignore */ }
      try { store2?.close() } catch { /* ignore */ }
    }
  })
})
