import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { RetroReport, Task } from '../../shared/contracts'
import {
  TEAM_DIGEST_SUBJECT_NONE,
  type SaveTeamDigestInput,
  type TeamDigestPayload,
  type TeamDigestViewer
} from '../../shared/team-memory-contracts'
import { sendTeamMessage } from '../db/team-collaboration'
import { resolveApproval } from '../db/approvals'
import { updateProjectMemoryContent } from '../db/okr'
import { AdeStore } from '../db/store'
import {
  TeamMemoryError,
  computeTeamDigestInputHash,
  computeTeamDigestLogicalKey,
  getMemberWorkDigest,
  getTeamBrief,
  getTeamDigest,
  listMemoryIndex,
  saveTeamDigest,
  splitTeamDigestByPermissionScope,
  transitionTeamDigestState
} from '../db/team-memory'
import { approveRetroById } from '../okr/review'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
})

interface Fixture {
  store: AdeStore
  projectId: string
  projectDir: string
  memoryPath: string
  userId: string
  managerId: string
  alice: string
  bob: string
  charlie: string
  pubTask: Task
  restTask: Task
  pubMsgId: string
  taskMsgId: string
  restMsgId: string
  assetId: string
  runId: string
}

function addMember(store: AdeStore, projectId: string, id: string, kind: 'user' | 'manager' | 'agent' = 'agent'): string {
  const now = '2026-12-22T09:00:00.000Z'
  store.db.prepare(`
    INSERT INTO team_members (id, project_id, kind, display_name, role, runtime_binding_ref, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'dev', NULL, 'active', ?, ?)
  `).run(id, projectId, kind, id, now, now)
  return id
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

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-e07-memory-'))
  dirs.push(dir)
  const projectDir = join(dir, 'project')
  const store = new AdeStore(join(dir, 'store.sqlite'))
  const project = store.createProject({ name: 'E7-01 团队记忆', category: 'SaaS', projectDir })
  const members = store.db.prepare('SELECT id, kind FROM team_members WHERE project_id = ?').all(project.id) as Array<{ id: string; kind: string }>
  const userId = members.find((m) => m.kind === 'user')!.id
  const managerId = members.find((m) => m.kind === 'manager')!.id
  const alice = addMember(store, project.id, 'tmm_alice')
  const bob = addMember(store, project.id, 'tmm_bob')
  const charlie = addMember(store, project.id, 'tmm_charlie')

  const pubTask = store.createTask({ projectId: project.id, title: '公开任务', agentRole: 'research' })
  const restTask = store.createTask({ projectId: project.id, title: '受限任务', agentRole: 'research' })
  linkRestrictedWorkOrder(store, project.id, restTask)

  const pubMsgId = sendTeamMessage(store, {
    send: { projectId: project.id, clientRequestId: 'm-pub', operationKind: 'message', text: '公开决定 ALPHA', taskId: pubTask.id, publishToProject: true, mode: 'discuss' },
    authorMemberId: alice
  }).messageId
  const taskMsgId = sendTeamMessage(store, {
    send: { projectId: project.id, clientRequestId: 'm-task', operationKind: 'message', text: '任务内讨论 BRAVO', taskId: pubTask.id, publishToProject: false, mentionIds: [bob], mode: 'discuss' },
    authorMemberId: alice
  }).messageId
  const restMsgId = sendTeamMessage(store, {
    send: { projectId: project.id, clientRequestId: 'm-rest', operationKind: 'message', text: '受限细节 SECRET', taskId: restTask.id, publishToProject: false, mode: 'discuss' },
    authorMemberId: alice
  }).messageId

  const asset = store.createAsset({ projectId: project.id, taskId: pubTask.id, kind: 'document', filePath: join(projectDir, 'a.md'), sha256: 'a'.repeat(64), versionNo: 1 })
  const run = store.createAgentRun({ taskId: pubTask.id, projectId: project.id, agentRole: 'research', summary: '完成调研' })

  const memoryPath = join(projectDir, 'MEMORY.md')
  if (!readdirSync(projectDir).includes('MEMORY.md')) writeFileSync(memoryPath, '', 'utf-8')

  return {
    store, projectId: project.id, projectDir, memoryPath, userId, managerId,
    alice, bob, charlie, pubTask, restTask, pubMsgId, taskMsgId, restMsgId,
    assetId: asset.id, runId: run.id
  }
}

function viewer(fixture: Fixture, principalId: string, overrides: Partial<TeamDigestViewer> = {}): TeamDigestViewer {
  return { principalId, authorizationVersion: 'auth-v1', ...overrides }
}

function payload(text: string, refs: number[] = [0]): TeamDigestPayload {
  return { facts: [{ text, refs }], suggestions: [], openQuestions: [], nextActions: [] }
}

function baseInput(fixture: Fixture, overrides: Partial<SaveTeamDigestInput> = {}): SaveTeamDigestInput {
  return {
    projectId: fixture.projectId,
    kind: 'chat',
    contextKey: 'ctx-main',
    audienceRef: 'project',
    topic: 'topic-main',
    sourceRefs: [{ kind: 'message', id: fixture.pubMsgId, version: 1 }],
    payload: payload('公开事实'),
    origin: 'host',
    policyVersion: 'policy-1',
    authorizationVersion: 'auth-v1',
    ...overrides
  }
}

function expectTeamError(fn: () => unknown, code: string): void {
  try {
    fn()
  } catch (err) {
    expect(err).toBeInstanceOf(TeamMemoryError)
    expect((err as TeamMemoryError).code).toBe(code)
    return
  }
  throw new Error(`预期抛出 ${code}，但没有抛错`)
}

describe('D5-E E7-01 TeamDigest 契约、幂等与版本（§7A.3 / T25）', () => {
  it('TeamDigest 契约字段完整往返；空主体使用稳定常量；refs 下标与跨项目/版本来源在保存时严格校验', () => {
    const f = makeFixture()
    try {
      const result = saveTeamDigest(f.store, baseInput(f, {
        kind: 'member_work',
        subjectMemberId: '   ',
        contextKey: 'ctx-1',
        audienceRef: 'project',
        topic: 'progress',
        planVersion: 3,
        coveredSeq: { from: 2, through: 9 },
        payload: {
          facts: [{ text: '完成调研', refs: [0] }],
          suggestions: ['继续补充证据'],
          openQuestions: ['何时上线？'],
          nextActions: ['整理产物'],
          why: '基于已完成运行',
          appliesWhen: '下一轮规划前'
        },
        sourceRefs: [{ kind: 'run', id: f.runId, version: 1 }]
      }), { now: '2026-12-22T10:00:00.000Z' })

      expect(result.replayed).toBe(false)
      expect(result.record.digest).toMatchObject({
        kind: 'member_work',
        projectId: f.projectId,
        contextKey: 'ctx-1',
        audienceRef: 'project',
        revision: 1,
        policyVersion: 'policy-1',
        planVersion: 3,
        coveredSeq: { from: 2, through: 9 },
        origin: 'host',
        state: 'current',
        updatedAt: '2026-12-22T10:00:00.000Z'
      })
      expect(result.record.digest).not.toHaveProperty('subjectMemberId')
      const rawSubject = f.store.db.prepare('SELECT subject_member_id FROM team_memory_digests WHERE id = ?')
        .get(result.record.digest.id) as { subject_member_id: string }
      expect(rawSubject.subject_member_id).toBe(TEAM_DIGEST_SUBJECT_NONE)

      // 非空主体往返
      const withSubject = saveTeamDigest(f.store, baseInput(f, { subjectMemberId: f.alice, topic: 'work' })).record
      expect(withSubject.digest.subjectMemberId).toBe(f.alice)
      expect(withSubject.topic).toBe('work')

      // refs 下标必须存在（指向 sourceRefs 的有效下标）
      expectTeamError(() => saveTeamDigest(f.store, baseInput(f, {
        topic: 'bad-refs',
        payload: payload('越界引用', [1])
      })), 'TEAM_DIGEST_INVALID_REF')
      expectTeamError(() => saveTeamDigest(f.store, baseInput(f, {
        topic: 'neg-refs',
        payload: payload('负下标', [-1])
      })), 'TEAM_DIGEST_INVALID_REF')

      // 来源必须属于当前项目
      const other = f.store.createProject({ name: '别的项目', category: 'SaaS' })
      const otherMsg = sendTeamMessage(f.store, {
        send: { projectId: other.id, clientRequestId: 'other-1', operationKind: 'message', text: '别的项目消息', mode: 'discuss' }
      }).messageId
      expectTeamError(() => saveTeamDigest(f.store, baseInput(f, {
        sourceRefs: [{ kind: 'message', id: otherMsg, version: 1 }]
      })), 'TEAM_DIGEST_SOURCE_INVALID')
      expectTeamError(() => saveTeamDigest(f.store, baseInput(f, {
        sourceRefs: [{ kind: 'artifact', id: f.assetId, version: 99 }]
      })), 'TEAM_DIGEST_SOURCE_INVALID')
      // 非项目成员主体拒绝
      expectTeamError(() => saveTeamDigest(f.store, baseInput(f, {
        subjectMemberId: 'tmm_missing'
      })), 'TEAM_DIGEST_SUBJECT_INVALID')
    } finally {
      f.store.close()
    }
  })

  it('inputHash 覆盖规范化来源版本、策略、提取模板、计划版本且不含时间或正文；逻辑键含六元组', () => {
    const sourceRefs = [{ kind: 'message' as const, id: 'm1', version: 2 }]
    const h0 = computeTeamDigestInputHash({ sourceRefs, policyVersion: 'p1', extractionTemplateVersion: 't1', planVersion: 1 })
    expect(h0).toMatch(/^[0-9a-f]{64}$/)
    expect(computeTeamDigestInputHash({ sourceRefs: [...sourceRefs], policyVersion: 'p1', extractionTemplateVersion: 't1', planVersion: 1 })).toBe(h0)
    expect(computeTeamDigestInputHash({ sourceRefs: [{ ...sourceRefs[0]!, version: 3 }], policyVersion: 'p1', extractionTemplateVersion: 't1', planVersion: 1 })).not.toBe(h0)
    expect(computeTeamDigestInputHash({ sourceRefs, policyVersion: 'p2', extractionTemplateVersion: 't1', planVersion: 1 })).not.toBe(h0)
    expect(computeTeamDigestInputHash({ sourceRefs, policyVersion: 'p1', extractionTemplateVersion: 't2', planVersion: 1 })).not.toBe(h0)
    expect(computeTeamDigestInputHash({ sourceRefs, policyVersion: 'p1', extractionTemplateVersion: 't1', planVersion: 2 })).not.toBe(h0)

    const k1 = computeTeamDigestLogicalKey({ projectId: 'p', kind: 'chat', subjectMemberId: '', contextKey: 'c', audienceRef: 'a', topic: 't' })
    const k2 = computeTeamDigestLogicalKey({ projectId: 'p', kind: 'chat', subjectMemberId: null, contextKey: 'c', audienceRef: 'a', topic: 't' })
    expect(k1).toBe(k2)
    expect(k1).not.toBe(computeTeamDigestLogicalKey({ projectId: 'p', kind: 'chat', subjectMemberId: 'm2', contextKey: 'c', audienceRef: 'a', topic: 't' }))
    expect(k1).not.toBe(computeTeamDigestLogicalKey({ projectId: 'p', kind: 'chat', subjectMemberId: '', contextKey: 'c', audienceRef: 'a', topic: 'other' }))
  })

  it('同逻辑键同 inputHash 重放返回原结果（不追加行、不更新时间与正文）；不同 inputHash 换版且唯一 current', () => {
    const f = makeFixture()
    try {
      const first = saveTeamDigest(f.store, baseInput(f, { payload: payload('第一版正文') }), { now: '2026-12-22T10:00:00.000Z' })
      const replay = saveTeamDigest(f.store, baseInput(f, { payload: payload('迟到重试带来的不同正文') }), { now: '2026-12-22T12:00:00.000Z' })
      expect(replay.replayed).toBe(true)
      expect(replay.record.digest.id).toBe(first.record.digest.id)
      expect(replay.record.digest.revision).toBe(1)
      expect(replay.record.digest.updatedAt).toBe('2026-12-22T10:00:00.000Z')
      expect(replay.record.digest.payload.facts[0]!.text).toBe('第一版正文')
      expect((f.store.db.prepare('SELECT COUNT(*) AS n FROM team_memory_digests').get() as { n: number }).n).toBe(1)

      // 策略版本变化 → 新 inputHash → revision 条件更新
      const second = saveTeamDigest(f.store, baseInput(f, {
        policyVersion: 'policy-2',
        expectedRevision: 1,
        payload: payload('第二版正文')
      }), { now: '2026-12-22T11:00:00.000Z' })
      expect(second.replayed).toBe(false)
      expect(second.record.digest.revision).toBe(2)
      expect(second.record.digest.state).toBe('current')
      const states = f.store.db.prepare('SELECT revision, state FROM team_memory_digests ORDER BY revision').all()
      expect(states).toEqual([
        { revision: 1, state: 'superseded' },
        { revision: 2, state: 'current' }
      ])
      const currentCount = f.store.db.prepare("SELECT COUNT(*) AS n FROM team_memory_digests WHERE logical_key = ? AND state = 'current'")
        .get(computeTeamDigestLogicalKey({ projectId: f.projectId, kind: 'chat', subjectMemberId: null, contextKey: 'ctx-main', audienceRef: 'project', topic: 'topic-main' })) as { n: number }
      expect(currentCount.n).toBe(1)

      // 迟到提交携带旧 expectedRevision：拒绝且不产生孤儿行
      expectTeamError(() => saveTeamDigest(f.store, baseInput(f, {
        policyVersion: 'policy-3',
        expectedRevision: 1
      })), 'TEAM_DIGEST_REVISION_CONFLICT')
      // 携带迟到旧 inputHash 重放（同键同 inputHash 已在 revision 1 记录中，但非最新且带 expectedRevision 0）：
      // expectedRevision=1 已过期，同样被条件更新拦截
      expectTeamError(() => saveTeamDigest(f.store, baseInput(f, {
        policyVersion: 'policy-1',
        expectedRevision: 1,
        payload: payload('第一版正文')
      })), 'TEAM_DIGEST_REVISION_CONFLICT')
      expect((f.store.db.prepare('SELECT COUNT(*) AS n FROM team_memory_digests').get() as { n: number }).n).toBe(2)
    } finally {
      f.store.close()
    }
  })

  it('正式 current 仅宿主/用户可写；模型解释默认 proposed，未经宿主核实不能升级为 current', () => {
    const f = makeFixture()
    try {
      expectTeamError(() => saveTeamDigest(f.store, baseInput(f, { origin: 'model', state: 'current' })), 'TEAM_DIGEST_MODEL_CURRENT_FORBIDDEN')
      const modelDraft = saveTeamDigest(f.store, baseInput(f, {
        origin: 'model',
        audienceRef: 'member:' + f.alice,
        audienceMemberIds: [f.alice],
        payload: payload('模型解释草稿')
      })).record
      expect(modelDraft.digest.state).toBe('proposed')
      expect(modelDraft.digest.origin).toBe('model')

      const alicesDefault = listMemoryIndex(f.store, {
        projectId: f.projectId,
        viewer: viewer(f, f.alice),
        audienceRef: modelDraft.digest.audienceRef
      })
      expect(alicesDefault.items).toHaveLength(0)
      expectTeamError(() => transitionTeamDigestState(f.store, {
        projectId: f.projectId,
        id: modelDraft.digest.id,
        state: 'current',
        expectedRevision: 1
      }), 'TEAM_DIGEST_MODEL_CURRENT_FORBIDDEN')
      const promoted = transitionTeamDigestState(f.store, {
        projectId: f.projectId,
        id: modelDraft.digest.id,
        state: 'current',
        expectedRevision: 1,
        hostVerified: true
      })
      expect(promoted.digest.state).toBe('current')
    } finally {
      f.store.close()
    }
  })
})

describe('D5-E E7-01 受众、来源权限与版本读取过滤', () => {
  it('按当前受众与请求人活跃状态过滤；被屏蔽摘要不泄露正文、主题或来源正文', () => {
    const f = makeFixture()
    try {
      const narrow = saveTeamDigest(f.store, baseInput(f, {
        audienceRef: 'pair:alice-bob',
        audienceMemberIds: [f.alice, f.bob],
        payload: payload('仅二人可见 PAYLOAD_SECRET'),
        topic: '窄受众主题SECRET'
      })).record

      const alicePage = listMemoryIndex(f.store, { projectId: f.projectId, viewer: viewer(f, f.alice) })
      expect(alicePage.items.map((i) => i.digest.id)).toEqual([narrow.digest.id])
      expect(alicePage.authorizationVersion).toBe('auth-v1')
      expect(alicePage.asOf).toBeTruthy()

      const charliePage = listMemoryIndex(f.store, { projectId: f.projectId, viewer: viewer(f, f.charlie) })
      expect(charliePage.items).toEqual([])
      expect(charliePage.withheld).toEqual([{ id: narrow.digest.id, reason: 'audience_forbidden' }])
      expect(JSON.stringify(charliePage)).not.toContain('PAYLOAD_SECRET')
      expect(JSON.stringify(charliePage)).not.toContain('窄受众主题SECRET')

      // 停用成员即使原在受众中也不可读
      f.store.db.prepare("UPDATE team_members SET status = 'inactive' WHERE id = ?").run(f.bob)
      const bobPage = listMemoryIndex(f.store, { projectId: f.projectId, viewer: viewer(f, f.bob) })
      expect(bobPage.items).toEqual([])
      expect(bobPage.deniedReason).toBe('principal_not_active')
      expect(JSON.stringify(bobPage)).not.toContain('PAYLOAD_SECRET')
      expect(getTeamDigest(f.store, { projectId: f.projectId, id: narrow.digest.id, viewer: viewer(f, f.bob) }).withheldReason).toBe('principal_not_active')

      // 授权版本不符的预期校验拒绝旧版本结果
      const staleAuthPage = listMemoryIndex(f.store, {
        projectId: f.projectId,
        viewer: viewer(f, f.alice, { authorizationVersion: 'auth-v2' }),
        expectedAuthorizationVersion: 'auth-v1'
      })
      expect(staleAuthPage.items).toEqual([])
      expect(staleAuthPage.deniedReason).toBe('authorization_version_mismatch')
    } finally {
      f.store.close()
    }
  })

  it('来源权限按请求人动态核对：task 消息的作者/提及/宿主授权与撤权、受限工单来源的实时裁剪', () => {
    const f = makeFixture()
    try {
      const taskScoped = saveTeamDigest(f.store, baseInput(f, {
        audienceRef: 'task-group',
        audienceMemberIds: [f.alice, f.bob, f.charlie],
        sourceRefs: [{ kind: 'message', id: f.taskMsgId, version: 1 }],
        payload: payload('任务内事实 BRAVO'),
        topic: 'task-msg'
      })).record

      expect(listMemoryIndex(f.store, { projectId: f.projectId, viewer: viewer(f, f.alice) }).items.map((i) => i.digest.id)).toContain(taskScoped.digest.id)
      expect(listMemoryIndex(f.store, { projectId: f.projectId, viewer: viewer(f, f.bob) }).items.map((i) => i.digest.id)).toContain(taskScoped.digest.id)
      // charlie 既非作者也未被提及、无 task 授权 → 不可见
      const charlieNoGrant = listMemoryIndex(f.store, { projectId: f.projectId, viewer: viewer(f, f.charlie) })
      expect(charlieNoGrant.items).toHaveLength(0)
      expect(charlieNoGrant.withheld).toEqual([{ id: taskScoped.digest.id, reason: 'source_forbidden' }])
      expect(JSON.stringify(charlieNoGrant)).not.toContain('BRAVO')
      // 宿主授予 task 读取范围后可读；撤去 grant 后下一次读取立即拒绝
      const charlieWithGrant = viewer(f, f.charlie, { grantedTaskIds: [f.pubTask.id] })
      expect(listMemoryIndex(f.store, { projectId: f.projectId, viewer: charlieWithGrant }).items).toHaveLength(1)
      expect(listMemoryIndex(f.store, { projectId: f.projectId, viewer: viewer(f, f.charlie, { grantedTaskIds: [] }) }).items).toHaveLength(0)

      // 受限消息来源：窄受众包含两人，但只有持有受限任务授权的人能读
      const restScoped = saveTeamDigest(f.store, baseInput(f, {
        audienceRef: 'rest-pair',
        audienceMemberIds: [f.alice, f.charlie],
        sourceRefs: [{ kind: 'message', id: f.restMsgId, version: 1 }],
        payload: payload('受限摘要 SECRET'),
        topic: 'restricted-msg'
      })).record
      expect(listMemoryIndex(f.store, {
        projectId: f.projectId,
        viewer: viewer(f, f.alice, { grantedRestrictedTaskIds: [f.restTask.id] })
      }).items.map((i) => i.digest.id)).toEqual(expect.arrayContaining([taskScoped.digest.id, restScoped.digest.id]))
      const charlieRest = listMemoryIndex(f.store, { projectId: f.projectId, viewer: viewer(f, f.charlie) })
      expect(charlieRest.items).toEqual([])
      expect(charlieRest.withheld).toHaveLength(2)
      expect(JSON.stringify(charlieRest)).not.toContain('SECRET')

      // 受限 task / run 来源同样需要 grantedRestrictedTaskIds
      const restRun = saveTeamDigest(f.store, baseInput(f, {
        kind: 'member_work',
        subjectMemberId: f.alice,
        audienceRef: 'member:' + f.alice,
        audienceMemberIds: [f.alice],
        sourceRefs: [{ kind: 'task', id: f.restTask.id, version: 1 }],
        payload: payload('受限任务进度'),
        topic: 'rest-task-work'
      })).record
      expect(listMemoryIndex(f.store, { projectId: f.projectId, viewer: viewer(f, f.alice) }).items).toHaveLength(1) // 仅 taskScoped
      expect(listMemoryIndex(f.store, {
        projectId: f.projectId,
        viewer: viewer(f, f.alice, { grantedRestrictedTaskIds: [f.restTask.id] })
      }).items.map((i) => i.digest.id)).toHaveLength(3)
      expect(getMemberWorkDigest(f.store, {
        projectId: f.projectId,
        subjectMemberId: f.alice,
        viewer: viewer(f, f.alice, { grantedRestrictedTaskIds: [f.restTask.id] })
      }).items.map((i) => i.digest.id)).toEqual([restRun.digest.id])
    } finally {
      f.store.close()
    }
  })

  it('读取核对来源版本、内容指纹与失效状态：任一引用失效整条屏蔽且不泄露其他有效引用内容', () => {
    const f = makeFixture()
    try {
      const mixedRefDigest = saveTeamDigest(f.store, baseInput(f, {
        sourceRefs: [
          { kind: 'message', id: f.pubMsgId, version: 1 },
          { kind: 'artifact', id: f.assetId, version: 1 }
        ],
        payload: {
          facts: [{ text: '公开来源事实 FACT_OK', refs: [0] }, { text: '产物事实', refs: [1] }],
          suggestions: [], openQuestions: [], nextActions: []
        },
        topic: 'multi-ref'
      })).record

      // 产物换版：整条摘要屏蔽（不拆 refs 下标、不返回半截 payload）
      f.store.db.prepare('UPDATE assets SET version_no = 2, sha256 = ? WHERE id = ?').run('b'.repeat(64), f.assetId)
      const afterArtifactBump = listMemoryIndex(f.store, { projectId: f.projectId, viewer: viewer(f, f.alice) })
      expect(afterArtifactBump.items).toEqual([])
      expect(afterArtifactBump.withheld).toEqual([{ id: mixedRefDigest.digest.id, reason: 'source_version_mismatch' }])
      expect(JSON.stringify(afterArtifactBump)).not.toContain('FACT_OK')

      // 提交新版本 sourceRefs 生成新 revision 后可重新读取
      const rebuilt = saveTeamDigest(f.store, baseInput(f, {
        sourceRefs: [
          { kind: 'message', id: f.pubMsgId, version: 1 },
          { kind: 'artifact', id: f.assetId, version: 2 }
        ],
        topic: 'multi-ref',
        expectedRevision: 1
      })).record
      expect(rebuilt.digest.revision).toBe(2)
      expect(listMemoryIndex(f.store, { projectId: f.projectId, viewer: viewer(f, f.alice) }).items).toHaveLength(1)

      // 无整型版本列的 task 内容被修改 → 来源指纹变化同样屏蔽
      const taskDigest = saveTeamDigest(f.store, baseInput(f, {
        sourceRefs: [{ kind: 'task', id: f.pubTask.id, version: 1 }],
        topic: 'task-ref'
      })).record
      f.store.db.prepare("UPDATE tasks SET status = 'done', updated_at = '2026-12-22T12:00:00.000Z' WHERE id = ?").run(f.pubTask.id)
      const afterTaskEdit = listMemoryIndex(f.store, { projectId: f.projectId, viewer: viewer(f, f.alice), topic: 'task-ref' })
      expect(afterTaskEdit.items).toEqual([])
      expect(afterTaskEdit.withheld).toEqual([{ id: taskDigest.digest.id, reason: 'source_version_mismatch' }])

      // message revision 变化
      f.store.db.prepare("UPDATE team_messages SET revision = 2, body = '新公开正文' WHERE id = ?").run(f.pubMsgId)
      expect(listMemoryIndex(f.store, { projectId: f.projectId, viewer: viewer(f, f.alice), topic: 'topic-main' }).items).toHaveLength(0)

      // 来源删除 → source_missing（单独引用当前版本产物，排除其他来源干扰）
      saveTeamDigest(f.store, baseInput(f, {
        sourceRefs: [{ kind: 'artifact', id: f.assetId, version: 2 }],
        topic: 'art-only'
      }))
      f.store.db.prepare('DELETE FROM assets WHERE id = ?').run(f.assetId)
      const afterDelete = listMemoryIndex(f.store, { projectId: f.projectId, viewer: viewer(f, f.alice), topic: 'art-only' })
      expect(afterDelete.items).toEqual([])
      expect(afterDelete.withheld[0]?.reason).toBe('source_missing')
    } finally {
      f.store.close()
    }
  })

  it('decision 作废与 memory 复盘批准撤销/哈希变化立即阻断对应摘要召回，原哈希逻辑不被改写', () => {
    const f = makeFixture()
    try {
      const approval = f.store.createApproval({ projectId: f.projectId, taskId: f.pubTask.id, kind: 'stage_transition', title: '阶段批准' })
      resolveApproval(f.store, approval.id, 'approved', '同意上线')
      const decisionDigest = saveTeamDigest(f.store, baseInput(f, {
        sourceRefs: [{ kind: 'decision', id: approval.id, version: 1 }],
        topic: 'decision-src'
      })).record
      expect(listMemoryIndex(f.store, { projectId: f.projectId, viewer: viewer(f, f.alice), topic: 'decision-src' }).items).toHaveLength(1)
      f.store.db.prepare("UPDATE approvals SET status = 'invalidated' WHERE id = ?").run(approval.id)
      const invalidDecision = listMemoryIndex(f.store, { projectId: f.projectId, viewer: viewer(f, f.alice), topic: 'decision-src' })
      expect(invalidDecision.items).toEqual([])
      expect(invalidDecision.withheld).toEqual([{ id: decisionDigest.digest.id, reason: 'source_invalidated' }])

      const objective = f.store.createObjective({ projectId: f.projectId, title: '目标', cycleStart: '2026-11-01', cycleEnd: '2026-11-30', source: 'ceo' })
      const retro = f.store.createRetrospective({ objectiveId: objective.id, projectId: f.projectId, report: { lessons: ['复盘经验'] } as unknown as RetroReport })
      approveRetroById(f.store, retro.id, '通过')
      const approved = f.store.listProjectMemory(f.projectId).find((m) => m.source === 'retro')!
      const originalHash = approved.approvedContentHash
      expect(originalHash).toBeTruthy()

      const memDigest = saveTeamDigest(f.store, baseInput(f, {
        kind: 'memory_candidate',
        sourceRefs: [{ kind: 'memory', id: approved.id, version: 1 }],
        payload: payload(approved.content),
        topic: 'approved-mem'
      })).record
      expect(listMemoryIndex(f.store, { projectId: f.projectId, viewer: viewer(f, f.alice), topic: 'approved-mem' }).items).toHaveLength(1)

      // 编辑后哈希清空且批准状态判定不通过 → 摘要屏蔽；project_memory 行本身未被本模块改动
      updateProjectMemoryContent(f.store, approved.id, '改过的复盘内容')
      const afterMemEdit = listMemoryIndex(f.store, { projectId: f.projectId, viewer: viewer(f, f.alice), topic: 'approved-mem' })
      expect(afterMemEdit.items).toEqual([])
      expect(afterMemEdit.withheld).toEqual([{ id: memDigest.digest.id, reason: 'source_invalidated' }])
      const row = f.store.db.prepare('SELECT approved_content_hash, source_retrospective_id FROM project_memory WHERE id = ?').get(approved.id) as { approved_content_hash: string | null; source_retrospective_id: string }
      expect(row.approved_content_hash).toBeNull()
      expect(row.source_retrospective_id).toBe(retro.id)
    } finally {
      f.store.close()
    }
  })

  it('混合权限拆分：project 受众拒绝混合受限来源；拆分后 refs 正确重映射、无引用字段只进最高权限组', () => {
    const f = makeFixture()
    try {
      const mixedInput = baseInput(f, {
        sourceRefs: [
          { kind: 'message', id: f.pubMsgId, version: 1 },
          { kind: 'message', id: f.restMsgId, version: 1 }
        ]
      })
      expectTeamError(() => saveTeamDigest(f.store, {
        ...mixedInput,
        payload: { facts: [{ text: '混合事实', refs: [0, 1] }], suggestions: [], openQuestions: [], nextActions: [] }
      }), 'TEAM_DIGEST_AUDIENCE_TOO_WIDE')

      const complex = baseInput(f, {
        sourceRefs: [
          { kind: 'message', id: f.pubMsgId, version: 1 },
          { kind: 'message', id: f.restMsgId, version: 1 }
        ],
        payload: {
          facts: [
            { text: '纯公开事实 PUBLIC_ONLY', refs: [0] },
            { text: '纯受限事实 RESTRICTED_ONLY', refs: [1] },
            { text: '跨来源事实 CROSS_FACT', refs: [0, 1] }
          ],
          suggestions: ['可能含受限线索的建议 SUGGEST_SECRET'],
          openQuestions: ['未答问题'],
          nextActions: ['下一步']
        },
        audienceRef: 'project'
      })
      const splits = splitTeamDigestByPermissionScope(f.store, complex)
      expect(splits).toHaveLength(2)
      const publicPart = splits.find((s) => s.audienceRef === 'project')!
      const restrictedPart = splits.find((s) => s.audienceRef !== 'project')!
      expect(publicPart.payload.facts.map((fact) => fact.text)).toEqual(['纯公开事实 PUBLIC_ONLY'])
      expect(publicPart.payload.suggestions).toEqual([])
      expect(publicPart.sourceRefs).toEqual([{ kind: 'message', id: f.pubMsgId, version: 1 }])

      // 受限组 refs 重映射：CROSS_FACT 的 refs [0,1] 重排后指向该组内正确的两个 sourceRef
      const crossFact = restrictedPart.payload.facts.find((fact) => fact.text.includes('CROSS_FACT'))!
      const crossSourceIds = crossFact.refs.map((idx) => {
        expect(idx).toBeLessThan(restrictedPart.sourceRefs.length)
        return restrictedPart.sourceRefs[idx]!.id
      })
      expect(crossSourceIds).toEqual([f.pubMsgId, f.restMsgId])
      expect(restrictedPart.payload.suggestions).toEqual(['可能含受限线索的建议 SUGGEST_SECRET'])
      expect(restrictedPart.audienceMemberIds!.length).toBeGreaterThan(0)

      // 拆分结果均可保存，且读取时按权限自然隔离
      const savedIds = splits.map((part) => saveTeamDigest(f.store, {
        ...part,
        audienceMemberIds: part.audienceRef === 'project' ? undefined : [f.alice]
      }).record.digest.id)
      expect(savedIds).toHaveLength(2)

      // 无受限授权的 alice 只能看到公开拆分，跨来源事实与受限建议都不泄漏
      const alicePlain = listMemoryIndex(f.store, { projectId: f.projectId, viewer: viewer(f, f.alice) })
      expect(alicePlain.items).toHaveLength(1)
      expect(JSON.stringify(alicePlain)).toContain('PUBLIC_ONLY')
      expect(JSON.stringify(alicePlain)).not.toContain('RESTRICTED_ONLY')
      expect(JSON.stringify(alicePlain)).not.toContain('CROSS_FACT')
      expect(JSON.stringify(alicePlain)).not.toContain('SUGGEST_SECRET')

      // 有受限授权的 alice 两者都可见；撤权并切新 authorizationVersion 后受限部分消失
      const aliceGranted = listMemoryIndex(f.store, {
        projectId: f.projectId,
        viewer: viewer(f, f.alice, { grantedRestrictedTaskIds: [f.restTask.id] })
      })
      expect(aliceGranted.items).toHaveLength(2)
      const aliceRevoked = listMemoryIndex(f.store, {
        projectId: f.projectId,
        viewer: viewer(f, f.alice, { authorizationVersion: 'auth-v2', grantedRestrictedTaskIds: [] })
      })
      expect(aliceRevoked.items).toHaveLength(1)
      expect(JSON.stringify(aliceRevoked)).not.toContain('CROSS_FACT')

      // 防御纵深：project 受众摘要的来源事后变为受限时，即使请求人有受限授权也不下发
      const taskProjectDigest = saveTeamDigest(f.store, baseInput(f, {
        sourceRefs: [{ kind: 'run', id: f.runId, version: 1 }],
        topic: 'run-later-restricted'
      })).record
      expect(getTeamDigest(f.store, { projectId: f.projectId, id: taskProjectDigest.digest.id, viewer: viewer(f, f.alice) }).item).not.toBeNull()
      linkRestrictedWorkOrder(f.store, f.projectId, f.pubTask)
      const afterRestrict = getTeamDigest(f.store, {
        projectId: f.projectId,
        id: taskProjectDigest.digest.id,
        viewer: viewer(f, f.alice, { grantedRestrictedTaskIds: [f.pubTask.id] })
      })
      expect(afterRestrict.item).toBeNull()
      expect(afterRestrict.withheldReason).toBe('source_forbidden')
    } finally {
      f.store.close()
    }
  })

  it('忘记后停止召回且同键重放不复活；仅明确重新保存才恢复', () => {
    const f = makeFixture()
    try {
      const saved = saveTeamDigest(f.store, baseInput(f, { payload: payload('待忘记秘密 FORGET_ME') }), { now: '2026-12-22T10:00:00.000Z' }).record
      const forgotten = transitionTeamDigestState(f.store, {
        projectId: f.projectId,
        id: saved.digest.id,
        state: 'forgotten',
        expectedRevision: 1
      })
      expect(forgotten.digest.state).toBe('forgotten')
      expect(forgotten.digest.payload.facts).toEqual([])

      expect(listMemoryIndex(f.store, { projectId: f.projectId, viewer: viewer(f, f.alice) }).items).toEqual([])
      expect(listMemoryIndex(f.store, { projectId: f.projectId, viewer: viewer(f, f.alice), states: ['forgotten'] }).items).toEqual([])
      expect(getTeamDigest(f.store, { projectId: f.projectId, id: saved.digest.id, viewer: viewer(f, f.alice) }).item).toBeNull()

      // 同键同 inputHash 重放：返回原 forgotten 记录，不插新行、不恢复 current
      const replay = saveTeamDigest(f.store, baseInput(f, { payload: payload('待忘记秘密 FORGET_ME') }), { now: '2026-12-23T10:00:00.000Z' })
      expect(replay.replayed).toBe(true)
      expect(replay.record.digest.state).toBe('forgotten')
      expect(listMemoryIndex(f.store, { projectId: f.projectId, viewer: viewer(f, f.alice) }).items).toEqual([])
      expect((f.store.db.prepare('SELECT COUNT(*) AS n FROM team_memory_digests').get() as { n: number }).n).toBe(1)

      // 同键旧 inputHash 之外的历史版本重放也不能复活；不同 inputHash 默认拒绝
      expectTeamError(() => saveTeamDigest(f.store, baseInput(f, {
        policyVersion: 'policy-2',
        payload: payload('旧批次迟到结果')
      })), 'TEAM_DIGEST_FORGOTTEN')
      const explicitResave = saveTeamDigest(f.store, baseInput(f, {
        policyVersion: 'policy-2',
        allowExplicitResave: true,
        payload: payload('用户明确重新保存的新事实')
      }))
      expect(explicitResave.record.digest.revision).toBe(2)
      expect(explicitResave.record.digest.state).toBe('current')
      const recalled = listMemoryIndex(f.store, { projectId: f.projectId, viewer: viewer(f, f.alice) })
      expect(JSON.stringify(recalled)).not.toContain('FORGET_ME')
      expect(JSON.stringify(recalled)).toContain('用户明确重新保存的新事实')
    } finally {
      f.store.close()
    }
  })

  it('团队简报按需合成：cacheKey 含项目、请求人、授权版本、计划版本与来源版本；不落共享 TEAM_SUMMARY.md', () => {
    const f = makeFixture()
    try {
      saveTeamDigest(f.store, baseInput(f, { topic: 'pub-topic' }))
      saveTeamDigest(f.store, baseInput(f, {
        audienceRef: 'rest-brief',
        audienceMemberIds: [f.alice],
        sourceRefs: [{ kind: 'message', id: f.restMsgId, version: 1 }],
        payload: payload('受限简报内容 BRIEF_SECRET'),
        topic: 'rest-topic',
        planVersion: 7
      }))

      const briefGranted = getTeamBrief(f.store, {
        projectId: f.projectId,
        viewer: viewer(f, f.alice, { grantedRestrictedTaskIds: [f.restTask.id] })
      })
      const briefNoGrant = getTeamBrief(f.store, { projectId: f.projectId, viewer: viewer(f, f.alice) })
      const briefBob = getTeamBrief(f.store, { projectId: f.projectId, viewer: viewer(f, f.bob) })
      const briefOtherAuth = getTeamBrief(f.store, {
        projectId: f.projectId,
        viewer: viewer(f, f.alice, { authorizationVersion: 'auth-v2', grantedRestrictedTaskIds: [f.restTask.id] })
      })
      const briefPlan7 = getTeamBrief(f.store, {
        projectId: f.projectId,
        viewer: viewer(f, f.alice, { grantedRestrictedTaskIds: [f.restTask.id] }),
        planVersion: 7
      })

      expect(briefGranted.items).toHaveLength(2)
      expect(briefNoGrant.items).toHaveLength(1)
      expect(briefNoGrant.missingReasons.length).toBeGreaterThan(0)
      expect(JSON.stringify(briefNoGrant)).not.toContain('BRIEF_SECRET')
      expect(briefPlan7.items).toHaveLength(1)

      const keys = [briefGranted.cacheKey, briefNoGrant.cacheKey, briefBob.cacheKey, briefOtherAuth.cacheKey, briefPlan7.cacheKey]
      expect(new Set(keys).size).toBe(keys.length)

      // 项目目录内绝不生成共享 TEAM_SUMMARY.md，用户 MEMORY.md 不被改写
      const files = readdirSync(f.projectDir)
      expect(files).not.toContain('TEAM_SUMMARY.md')
      expect(existsSyncSafe(f.memoryPath)).toBe(true)
      const originalMemoryText = readFileSync(f.memoryPath, 'utf-8')
      getTeamBrief(f.store, { projectId: f.projectId, viewer: viewer(f, f.bob) })
      expect(readFileSync(f.memoryPath, 'utf-8')).toBe(originalMemoryText)
      expect(existsSyncSafe(join(f.projectDir, 'TEAM_SUMMARY.md'))).toBe(false)
    } finally {
      f.store.close()
    }
  })

  it('游标分页只返回请求人可见项，不在分页边界漏项或重复', () => {
    const f = makeFixture()
    try {
      for (let i = 0; i < 5; i += 1) {
        saveTeamDigest(f.store, baseInput(f, { topic: `page-${i}`, contextKey: `ctx-${i}` }), { now: `2026-12-22T10:0${i}:00.000Z` })
      }
      saveTeamDigest(f.store, baseInput(f, {
        topic: 'hidden',
        contextKey: 'ctx-hidden',
        audienceRef: 'hidden-aud',
        audienceMemberIds: [f.alice]
      }), { now: '2026-12-22T10:09:00.000Z' })

      const seen: string[] = []
      let cursor: string | undefined
      do {
        const page = listMemoryIndex(f.store, {
          projectId: f.projectId,
          viewer: viewer(f, f.bob),
          limit: 2,
          cursor
        })
        for (const item of page.items) seen.push(item.topic)
        cursor = page.nextCursor
        if (!page.hasMore) break
      } while (cursor)
      expect(new Set(seen).size).toBe(5)
      expect(seen).not.toContain('hidden')
    } finally {
      f.store.close()
    }
  })
})

function existsSyncSafe(path: string): boolean {
  try {
    readFileSync(path)
    return true
  } catch {
    return false
  }
}
