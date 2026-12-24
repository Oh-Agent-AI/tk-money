import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentRun, Task } from '../../shared/contracts'
import type { TeamMemberView } from '../../shared/team-contracts'
import { TEAM_CONTEXT_SUMMARY_TOPIC } from '../../shared/team-context-contracts'
import type { SessionDriverOptions } from '../agent-session/driver-factory'
import { AgentSessionService } from '../agent-session/service'
import type { AgentPromptOptions, AgentPromptResult, AgentSessionHandle } from '../agent-session/session-handle'
import { SESSION_ADAPTER_VERIFICATION_SOURCE } from '../agent-session/session-adapter-verification'
import { AdeStore } from '../db/store'
import { ensureDefaultTeam, recordTeamSystemEvent, sendTeamMessage as sendTeamMessageOriginal, unpublishTeamMessageReference } from '../db/team-collaboration'
import { replaceRuntimeAdapterObservations } from '../db/runtime-adapter-observations'
import {
  consumeTeamContext,
  ensureTeamContext,
  getTeamContext,
  isTeamWorkMemoryEnabled,
  listTeamContexts,
  listTeamContinuity,
  setTeamWorkMemoryEnabled
} from '../db/team-contexts'
import {
  buildMemberWorkSummaryFromFacts,
  buildTeamContext,
  recoverMemberWorkContext,
  resolveTeamWorkTarget
} from '../db/team-work-context'
import { saveRunCheckpoint } from '../db/run-checkpoints'

const tempDirs: string[] = []
const openServices: AgentSessionService[] = []
const openStores: AdeStore[] = []

function trackStore(store: AdeStore): AdeStore {
  openStores.push(store)
  return store
}

afterEach(async () => {
  for (const service of openServices.splice(0)) {
    try {
      await service.closeAllAndWait(200)
    } catch {
      // 测试清理尽力关闭
    }
  }
  for (const store of openStores.splice(0)) {
    try {
      store.close()
    } catch {
      // 已关闭的库忽略
    }
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  }
})

class FakeDriver implements AgentSessionHandle {
  readonly capabilities = { streams: true, structuredOutput: true } as const
  closed = false
  nativeId = ''
  readonly prompts: string[] = []

  constructor(
    readonly opts: SessionDriverOptions,
    private readonly fleet: FakeFleet
  ) {
    fleet.drivers.push(this)
  }

  get sessionId(): string {
    return this.nativeId
  }

  get isClosed(): boolean {
    return this.closed
  }

  async start(): Promise<{ sessionId: string; modelUsed?: string | null }> {
    this.fleet.startCount += 1
    const resumeId = (this.opts as { resumeSessionId?: string | null }).resumeSessionId ?? null
    if (this.fleet.onStart) {
      const custom = await this.fleet.onStart(this.opts, resumeId, this.fleet)
      this.nativeId = custom
    } else {
      this.nativeId = resumeId ?? `native-init-${++this.fleet.nativeSeq}`
    }
    return { sessionId: this.nativeId, modelUsed: null }
  }

  async prompt(text: string, _options?: AgentPromptOptions): Promise<AgentPromptResult> {
    this.fleet.promptCount += 1
    this.prompts.push(text)
    return { stopReason: 'end_turn', text: `fake-reply:${text}` }
  }

  close(): void {
    this.closed = true
  }

  async waitForExit(): Promise<void> {}
}

interface FakeFleet {
  drivers: FakeDriver[]
  startCount: number
  promptCount: number
  nativeSeq: number
  onStart?: (opts: SessionDriverOptions, resumeId: string | null, fleet: FakeFleet) => Promise<string> | string
}

function createFleet(): FakeFleet {
  return { drivers: [], startCount: 0, promptCount: 0, nativeSeq: 0 }
}

function makeService(store: AdeStore, dataDir: string, fleet: FakeFleet): AgentSessionService {
  const service = new AgentSessionService(store, {
    dataDir,
    mcpEnabled: false,
    createSession: (options) => new FakeDriver(options, fleet)
  })
  openServices.push(service)
  return service
}

interface Fixture {
  dir: string
  dbPath: string
  dataDir: string
  store: AdeStore
  projectId: string
  projectDir: string
  user: TeamMemberView
  manager: TeamMemberView
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-e2-ctx-'))
  tempDirs.push(dir)
  const dbPath = join(dir, 'store.sqlite')
  const dataDir = join(dir, 'data')
  const projectDir = join(dir, 'project')
  mkdirSync(projectDir, { recursive: true })
  const store = trackStore(new AdeStore(dbPath))
  const project = store.createProject({ name: 'E2 成员上下文项目', category: 'SaaS', projectDir })
  const team = ensureDefaultTeam(store, project.id)
  return {
    dir,
    dbPath,
    dataDir,
    store,
    projectId: project.id,
    projectDir,
    user: team.user,
    manager: team.manager
  }
}

function addAgentMember(store: AdeStore, projectId: string, name: string, role = 'research'): TeamMemberView {
  const id = `tmm_${name}_${Math.floor(performance.now() * 1000)}_${Math.random().toString(36).slice(2, 7)}`
  const now = new Date().toISOString()
  store.db.prepare(`
    INSERT INTO team_members (id, project_id, kind, display_name, role, runtime_binding_ref, status, created_at, updated_at)
    VALUES (?, ?, 'agent', ?, ?, 'cli_codex', 'active', ?, ?)
  `).run(id, projectId, name, role, now, now)
  return {
    id,
    projectId,
    kind: 'agent',
    displayName: name,
    role,
    runtimeBindingRef: 'cli_codex',
    status: 'active',
    createdAt: now
  }
}

function makeTask(store: AdeStore, projectId: string, title: string, role: Task['agentRole'] = 'research'): Task {
  return store.createTask({ projectId, title, description: `${title} 描述`, agentRole: role, assignee: '研发' } as Parameters<AdeStore['createTask']>[0])
}

let msgFixtureSeq = 0
function insertTeamMessageFixture(store: AdeStore, input: {
  projectId: string
  body: string
  authorMemberId?: string | null
  principalId?: string
  mode?: 'discuss' | 'ask' | 'notice'
  visibility?: 'project' | 'task' | 'restricted'
  mentionIds?: string[]
  taskId?: string | null
  runId?: string | null
  replyToId?: string | null
  sourceKind?: string
  sourceId?: string | null
}): { id: string; seq: number; changeSeq: number } {
  const maxSeq = Number((store.db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM team_messages WHERE project_id = ?').get(input.projectId) as { m: number }).m)
  const maxChange = Number((store.db.prepare('SELECT COALESCE(MAX(change_seq), 0) AS m FROM team_changes WHERE project_id = ?').get(input.projectId) as { m: number }).m)
  const seq = maxSeq + 1
  const changeSeq = maxChange + 1
  msgFixtureSeq += 1
  const id = `tmsg_fixture_${msgFixtureSeq}`
  const now = new Date().toISOString()
  const visibility = input.visibility ?? 'project'
  const authorMemberId = input.authorMemberId ?? null
  store.db.prepare(`
    INSERT INTO team_messages (
      id, project_id, seq, author_member_id, principal_id, origin_surface, source_kind, source_id,
      revision, mode, visibility, body, reply_to_id, mention_ids_json, task_id, run_id,
      artifact_refs_json, published_to_project_at, client_request_id, operation_kind, payload_hash,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, 'message', NULL, ?, ?)
  `).run(
    id,
    input.projectId,
    seq,
    authorMemberId,
    input.principalId ?? authorMemberId ?? 'user',
    input.taskId ? 'task' : 'project',
    input.sourceKind ?? 'message',
    input.sourceId ?? null,
    input.mode ?? 'discuss',
    visibility,
    input.body,
    input.replyToId ?? null,
    JSON.stringify(input.mentionIds ?? []),
    input.taskId ?? null,
    input.runId ?? null,
    visibility === 'project' ? now : null,
    `client-${id}`,
    now,
    now
  )
  store.db.prepare(`
    INSERT INTO team_changes (id, project_id, change_seq, message_id, revision, op, task_id, created_at)
    VALUES (?, ?, ?, ?, 1, 'upsert', ?, ?)
  `).run(`tchg_fixture_${msgFixtureSeq}`, input.projectId, changeSeq, id, input.taskId ?? null, now)
  return { id, seq, changeSeq }
}

function markRuntimeVerified(
  store: AdeStore,
  service: AgentSessionService,
  runtimeId: string,
  result: 'verified' | 'failed' = 'verified'
): void {
  const fp = service.sessionAdapterFingerprint(runtimeId)
  expect(fp).not.toBeNull()
  replaceRuntimeAdapterObservations(
    store,
    runtimeId,
    [{
      runtime: fp!.runtime,
      adapterVersion: fp!.adapterVersion,
      os: fp!.os,
      configDigest: fp!.configDigest,
      verifiedAt: new Date().toISOString(),
      result,
      reason: result === 'verified' ? null : '探测失败',
      source: SESSION_ADAPTER_VERIFICATION_SOURCE
    }],
    { onlySource: SESSION_ADAPTER_VERIFICATION_SOURCE }
  )
}

function markCodexVerified(store: AdeStore, service: AgentSessionService, result: 'verified' | 'failed' = 'verified'): void {
  markRuntimeVerified(store, service, 'cli_codex', result)
}

describe('D5-E E2 身份会话与工作上下文', () => {
  it('T05：同角色同 Runtime 两成员交替与 fresh 句柄互不替换，旧面板会话保持可用', async () => {
    const f = makeFixture()
    const fleet = createFleet()
    const service = makeService(f.store, f.dataDir, fleet)
    const memberA = addAgentMember(f.store, f.projectId, '研发A')
    const memberB = addAgentMember(f.store, f.projectId, '研发B')

    const legacy = await service.open({ projectId: f.projectId, agentRole: 'research', runtimeId: 'cli_codex' })
    const a1 = await service.open({ projectId: f.projectId, agentRole: 'research', runtimeId: 'cli_codex', memberId: memberA.id, contextKey: 'ctx-a' })
    const b1 = await service.open({ projectId: f.projectId, agentRole: 'research', runtimeId: 'cli_codex', memberId: memberB.id, contextKey: 'ctx-b' })

    expect(new Set([legacy.id, a1.id, b1.id]).size).toBe(3)
    expect(new Set([legacy.nativeSessionId, a1.nativeSessionId, b1.nativeSessionId]).size).toBe(3)
    const bDriver = fleet.drivers.find((d) => d.sessionId === b1.nativeSessionId)!

    const a1Again = await service.open({ projectId: f.projectId, agentRole: 'research', runtimeId: 'cli_codex', memberId: memberA.id, contextKey: 'ctx-a' })
    expect(a1Again.id).toBe(a1.id)
    expect(a1Again.nativeSessionId).toBe(a1.nativeSessionId)

    const aFresh = await service.open({ projectId: f.projectId, agentRole: 'research', runtimeId: 'cli_codex', memberId: memberA.id, contextKey: 'ctx-a', fresh: true })
    expect(aFresh.id).not.toBe(a1.id)
    expect(aFresh.nativeSessionId).not.toBe(a1.nativeSessionId)

    // B 与旧面板会话不受 A 的 fresh 影响
    expect(f.store.getAgentSession(b1.id)?.status).toBe('active')
    expect(bDriver.isClosed).toBe(false)
    expect(f.store.getAgentSession(legacy.id)?.status).toBe('active')
    const legacyAgain = await service.open({ projectId: f.projectId, agentRole: 'research', runtimeId: 'cli_codex' })
    expect(legacyAgain.id).toBe(legacy.id)

    await service.send(b1.id, '只发给成员B的话')
    const aEvents = service.listEvents(aFresh.id).map((e) => JSON.stringify(e.payload)).join('|')
    expect(aEvents).not.toContain('只发给成员B的话')
    expect(bDriver.prompts.some((p) => p.includes('只发给成员B的话'))).toBe(true)

    service.close(aFresh.id)
    expect(f.store.getAgentSession(aFresh.id)?.status).toBe('closed')
    expect(f.store.getAgentSession(b1.id)?.status).toBe('active')
    expect(f.store.getAgentSession(legacy.id)?.status).toBe('active')
  })

  it('T06：同成员并行 A/B，引用 A 后只读 A；无引用模糊追问给选择且不泄露 B 私有标记', async () => {
    const f = makeFixture()
    const fleet = createFleet()
    const service = makeService(f.store, f.dataDir, fleet)
    const member = addAgentMember(f.store, f.projectId, '研发M')
    const B_SECRET = 'B_PRIVATE_MARKER_77e9d1'

    const taskA = makeTask(f.store, f.projectId, '任务A按钮实现')
    const taskB = makeTask(f.store, f.projectId, '任务B私有支线')
    const runA = f.store.createAgentRun({ taskId: taskA.id, runtimeId: 'cli_codex', status: 'succeeded', summary: 'A采用防抖点击方案', artifactIds: [] })
    const runB = f.store.createAgentRun({ taskId: taskB.id, runtimeId: 'cli_codex', status: 'succeeded', summary: `B秘密实现：${B_SECRET}`, artifactIds: [] })
    const artA = f.store.createAsset({ projectId: f.projectId, taskId: taskA.id, runId: runA.id, kind: 'document', filePath: '/tmp/a.md', sha256: 'a'.repeat(64), outputLabel: 'A说明文档', versionNo: 1 })
    const artB = f.store.createAsset({ projectId: f.projectId, taskId: taskB.id, runId: runB.id, kind: 'document', filePath: '/tmp/b.md', sha256: 'b'.repeat(64), outputLabel: `B私密稿-${B_SECRET}`, versionNo: 3 })
    expect(artB.id).not.toBe(artA.id)

    // B 的任务内可见（未公开）消息，包含私有标记；A 不是作者也未被提及
    insertTeamMessageFixture(f.store, {
      projectId: f.projectId,
      body: `B 的任务内私密说明 ${B_SECRET}`,
      authorMemberId: member.id === f.user.id ? null : f.user.id,
      principalId: f.user.id,
      mode: 'discuss',
      visibility: 'task',
      taskId: taskB.id
    })
    const msgA = insertTeamMessageFixture(f.store, {
      projectId: f.projectId,
      body: `任务A实现说明：采用防抖方案`,
      authorMemberId: member.id,
      principalId: member.id,
      mode: 'discuss',
      visibility: 'project',
      taskId: taskA.id,
      runId: runA.id
    })

    ensureTeamContext(f.store, { projectId: f.projectId, memberId: member.id, contextKey: 'ctxA', taskId: taskA.id, runId: runA.id })
    ensureTeamContext(f.store, { projectId: f.projectId, memberId: member.id, contextKey: 'ctxB', taskId: taskB.id, runId: runB.id })

    // 1. 没有引用、没有上下文绑定的模糊追问：两个匹配工作 → 模糊选择，不猜最近线程
    const vague = await service.inquireMemberRun({ projectId: f.projectId, memberId: member.id, question: '刚才为什么这样实现？' })
    expect(vague.status).toBe('needs_selection')
    expect(vague.candidates.map((c) => c.taskId).sort()).toEqual([taskA.id, taskB.id].sort())
    expect(vague.answer ?? '').not.toContain(B_SECRET)
    expect(fleet.promptCount).toBe(0)

    // 2. 引用 A 的消息后：回复链只解析到 A
    const byReply = resolveTeamWorkTarget(f.store, { projectId: f.projectId, memberId: member.id, replyToId: msgA.id, text: '刚才为什么这样实现' })
    expect(byReply).toMatchObject({ status: 'resolved', taskId: taskA.id, runId: runA.id })

    const inquiryA = await service.inquireMemberRun({ projectId: f.projectId, memberId: member.id, messageId: msgA.id, question: '刚才为什么这样实现？' })
    expect(inquiryA.status).toBe('evidence_only')
    expect(inquiryA.answer).toContain(runA.id)
    expect(inquiryA.answer).toContain('防抖')
    expect(inquiryA.answer).not.toContain(B_SECRET)
    expect(inquiryA.answer).not.toContain(runB.id)

    // 3. 绑定在 A 上的上下文追问 A：bundle 全文不含 B 私有标记、不含 B 产物或 Run
    const bundleA = buildTeamContext(f.store, { member: member.id, contextKey: 'ctxA' })
    expect(bundleA.workRef.taskId).toBe(taskA.id)
    expect(bundleA.myWork.runs.map((r) => r.id)).toEqual([runA.id])
    expect(bundleA.myWork.artifacts.map((a) => a.id)).toEqual([artA.id])
    expect(JSON.stringify(bundleA)).not.toContain(B_SECRET)
    expect(JSON.stringify(bundleA)).not.toContain(runB.summary)
    expect(fleet.promptCount).toBe(0)
  })

  it('T07：resume 同原生 ID 记 resumed；返回新 ID 或启动失败记 rebuilt、告知并补摘要，指纹不落原文', async () => {
    const f = makeFixture()
    const member = addAgentMember(f.store, f.projectId, '研发R')
    const task = makeTask(f.store, f.projectId, 'T12 登录实现')
    const run = f.store.createAgentRun({ taskId: task.id, runtimeId: 'cli_codex', status: 'succeeded', summary: '完成 T12 登录表单', artifactIds: [] })

    const fleet1 = createFleet()
    const s1 = makeService(f.store, f.dataDir, fleet1)
    const r0 = await s1.openMemberContext({ projectId: f.projectId, memberId: member.id, contextKey: 'work-t12', agentRole: 'research', runtimeId: 'cli_codex', taskId: task.id })
    expect(r0.session).not.toBeNull()
    const rawNative1 = 'native-thread-secret-Alpha123456'
    fleet1.drivers[0]!.nativeId = rawNative1
    // 用指定原生 ID 重新初始化一条确定的记录
    f.store.db.prepare('UPDATE agent_sessions SET native_session_id = ? WHERE id = ?').run(rawNative1, r0.session!.id)
    const ctxBefore = getTeamContext(f.store, f.projectId, member.id, 'work-t12')!

    // 驻留实例未重启再开同一上下文 → live
    const rLive = await s1.openMemberContext({ projectId: f.projectId, memberId: member.id, contextKey: 'work-t12', agentRole: 'research', runtimeId: 'cli_codex', taskId: task.id })
    expect(rLive.continuity.continuityMode).toBe('live')

    // 进程重启：新 Service（清空驻留句柄），resume 成功返回同原生 ID
    const fleet2 = createFleet()
    const s2 = makeService(f.store, f.dataDir, fleet2)
    const r1 = await s2.openMemberContext({ projectId: f.projectId, memberId: member.id, contextKey: 'work-t12', agentRole: 'research', runtimeId: 'cli_codex', taskId: task.id })
    expect(r1.session?.id).toBe(r0.session!.id)
    expect(r1.continuity.continuityMode).toBe('resumed')
    expect(r1.continuity.reason).toBe('native_resume_id_verified')
    expect(fleet2.drivers[0]!.opts).toMatchObject({ resumeSessionId: rawNative1 })
    expect(JSON.stringify(r1.continuity)).not.toContain(rawNative1)
    expect(r1.continuity.beforeNativeFingerprint).toBe(r1.continuity.afterNativeFingerprint)
    expect(r1.continuity.lastAppliedChangeSeq).toBe(ctxBefore.lastAppliedChangeSeq)

    // 再重启：驱动内部自动新开返回新 ID → rebuilt，不伪称 resumed，补摘要并记 notice
    const fleet3 = createFleet()
    fleet3.onStart = () => 'native-fallback-Beta98765432'
    const s3 = makeService(f.store, f.dataDir, fleet3)
    const r2 = await s3.openMemberContext({ projectId: f.projectId, memberId: member.id, contextKey: 'work-t12', agentRole: 'research', runtimeId: 'cli_codex', taskId: task.id })
    expect(r2.continuity.continuityMode).toBe('rebuilt')
    expect(r2.continuity.reason).toBe('driver_returned_new_native_id')
    expect(r2.continuity.beforeNativeFingerprint).not.toBe(r2.continuity.afterNativeFingerprint)
    expect(r2.continuity.summaryIncluded).toBe(true)
    expect(r2.summaryRef).toBeTruthy()
    expect(r2.summaryText).toContain(run.id)
    expect(getTeamContext(f.store, f.projectId, member.id, 'work-t12')?.summaryRef).toBe(r2.summaryRef)
    expect(s3.listEvents(r2.session!.id).some((e) => e.type === 'notice')).toBe(true)
    expect(JSON.stringify(r2.continuity)).not.toContain('native-fallback-Beta98765432')

    // 再重启：驱动 start 直接抛错 → rebuilt 重建成功且补摘要
    const fleet4 = createFleet()
    fleet4.onStart = (_opts, resumeId) => {
      if (resumeId) throw new Error('模拟原生线程已不存在')
      return 'native-rebuilt-Gamma55555'
    }
    const s4 = makeService(f.store, f.dataDir, fleet4)
    const r3 = await s4.openMemberContext({ projectId: f.projectId, memberId: member.id, contextKey: 'work-t12', agentRole: 'research', runtimeId: 'cli_codex', taskId: task.id })
    expect(r3.session).not.toBeNull()
    expect(r3.session?.status).toBe('active')
    expect(r3.session?.nativeSessionId).toBe('native-rebuilt-Gamma55555')
    expect(r3.continuity.continuityMode).toBe('rebuilt')
    expect(r3.continuity.reason).toContain('native_resume_failed_rebuilt')
    expect(r3.continuity.summaryIncluded).toBe(true)
    expect(r3.summaryRef).toBeTruthy()

    const persisted = listTeamContinuity(f.store, { projectId: f.projectId, memberId: member.id, contextKey: 'work-t12' })
    expect(persisted.some((c) => c.continuityMode === 'resumed')).toBe(true)
    expect(persisted.filter((c) => c.continuityMode === 'rebuilt').length).toBeGreaterThanOrEqual(2)
  })

  it('U03：成员名下同时有 task_run、历史 default 会话与 direct 私聊时，默认只恢复 direct 且不被 task_run 劫持', async () => {
    const f = makeFixture()
    const fleet = createFleet()
    const service = makeService(f.store, f.dataDir, fleet)
    const member = addAgentMember(f.store, f.projectId, '三会话成员')
    const task = makeTask(f.store, f.projectId, 'T-U03 并行任务')
    const run = f.store.createAgentRun({ taskId: task.id, runtimeId: 'cli_codex', status: 'running' })

    const taskRun = await service.openMemberContext({
      projectId: f.projectId,
      memberId: member.id,
      contextKey: `task:${task.id}`,
      taskId: task.id,
      runId: run.id
    })
    expect(taskRun.session?.purpose).toBe('task_run')
    const oldDefault = await service.openMemberContext({ projectId: f.projectId, memberId: member.id, contextKey: 'default' })
    expect(oldDefault.session).not.toBeNull()
    const direct = await service.openMemberContext({ projectId: f.projectId, memberId: member.id, contextKey: 'direct' })
    expect(direct.session).not.toBeNull()
    expect(direct.session?.purpose).toBe('interactive')
    expect(direct.session?.id).not.toBe(taskRun.session?.id)
    expect(direct.session?.id).not.toBe(oldDefault.session?.id)

    const countAfterThree = f.store.listAgentSessions(f.projectId).length
    // 点击「发消息」默认恢复：不传 fresh、不传 taskId/runId
    const restored = await service.openMemberContext({ projectId: f.projectId, memberId: member.id, contextKey: 'direct' })
    expect(restored.session?.id).toBe(direct.session?.id)
    expect(restored.session?.purpose).toBe('interactive')
    expect(restored.continuity.continuityMode).toBe('live')
    expect(getTeamContext(f.store, f.projectId, member.id, 'direct')?.adeSessionId).toBe(direct.session?.id)
    expect(getTeamContext(f.store, f.projectId, member.id, 'default')?.adeSessionId).toBe(oldDefault.session?.id)
    expect(f.store.listAgentSessions(f.projectId)).toHaveLength(countAfterThree)
    expect(fleet.promptCount).toBe(0)

    // 即使遗留 direct 指针异常指向 task_run 会话（先释放原上下文占用以满足 UNIQUE 约束），也不返回 task_run 线程
    f.store.db
      .prepare('UPDATE team_contexts SET ade_session_id = NULL WHERE project_id = ? AND member_id = ? AND context_key = ?')
      .run(f.projectId, member.id, `task:${task.id}`)
    f.store.db
      .prepare("UPDATE team_contexts SET ade_session_id = ? WHERE project_id = ? AND member_id = ? AND context_key = 'direct'")
      .run(taskRun.session!.id, f.projectId, member.id)
    const healed = await service.openMemberContext({ projectId: f.projectId, memberId: member.id, contextKey: 'direct' })
    expect(healed.session?.purpose).toBe('interactive')
    expect(healed.session?.id).toBe(direct.session?.id)
    expect(getTeamContext(f.store, f.projectId, member.id, 'direct')?.adeSessionId).toBe(direct.session?.id)
  })

  it('U18：复用 T07 续接夹具覆盖 contextKey=direct——重启后 resumed，原生不可续接时诚实 rebuilt 并附摘要', async () => {
    const f = makeFixture()
    const member = addAgentMember(f.store, f.projectId, '私聊续接员')
    // 纯讨论私聊无任务/Run 时，摘要以来源可见消息为锚点（buildMemberWorkSummaryFromFacts 规则）
    insertTeamMessageFixture(f.store, {
      projectId: f.projectId,
      body: '成员此前在群里同步过私聊相关背景',
      authorMemberId: f.user.id,
      mentionIds: [member.id],
      visibility: 'project'
    })
    const fleet1 = createFleet()
    const s1 = makeService(f.store, f.dataDir, fleet1)
    const r0 = await s1.openMemberContext({ projectId: f.projectId, memberId: member.id, contextKey: 'direct', runtimeId: 'cli_codex' })
    expect(r0.session).not.toBeNull()
    const rawNative = 'native-direct-ChatResume-20261222'
    fleet1.drivers[0]!.nativeId = rawNative
    f.store.db.prepare('UPDATE agent_sessions SET native_session_id = ? WHERE id = ?').run(rawNative, r0.session!.id)

    // 模拟应用重启：新 Service 无驻留句柄，原生 resume 返回同一原生 ID → resumed
    const fleet2 = createFleet()
    const s2 = makeService(f.store, f.dataDir, fleet2)
    const r1 = await s2.openMemberContext({ projectId: f.projectId, memberId: member.id, contextKey: 'direct' })
    expect(r1.session?.id).toBe(r0.session!.id)
    expect(r1.continuity.continuityMode).toBe('resumed')
    expect(r1.continuity.reason).toBe('native_resume_id_verified')
    expect(fleet2.drivers[0]!.opts).toMatchObject({ resumeSessionId: rawNative })
    expect(fleet2.promptCount).toBe(0)
    expect(getTeamContext(f.store, f.projectId, member.id, 'direct')?.adeSessionId).toBe(r0.session!.id)

    // 再重启：原生驱动返回了新原生 ID → rebuilt，不伪称 resumed，附摘要并落替换 notice
    const fleet3 = createFleet()
    fleet3.onStart = () => 'native-direct-NewFallback-987654'
    const s3 = makeService(f.store, f.dataDir, fleet3)
    const r2 = await s3.openMemberContext({ projectId: f.projectId, memberId: member.id, contextKey: 'direct' })
    expect(r2.session?.id).toBe(r0.session!.id)
    expect(r2.continuity.continuityMode).toBe('rebuilt')
    expect(r2.continuity.reason).toBe('driver_returned_new_native_id')
    expect(r2.continuity.summaryIncluded).toBe(true)
    expect(r2.summaryRef).toBeTruthy()
    expect(r2.summaryText).toBeTruthy()
    expect(fleet3.promptCount).toBe(0)
    expect(s3.listEvents(r2.session!.id).some((e) => e.type === 'notice')).toBe(true)
    expect(getTeamContext(f.store, f.projectId, member.id, 'direct')?.adeSessionId).toBe(r0.session!.id)
  })

  it('T08：已结束 Run 查询零写调用 evidence_only；修改必须授权与新合法 Run，拒绝时不执行', async () => {
    const f = makeFixture()
    const fleet = createFleet()
    const service = makeService(f.store, f.dataDir, fleet)
    const member = addAgentMember(f.store, f.projectId, '研发Q')
    const task = makeTask(f.store, f.projectId, 'T20 主题色')
    const runDone = f.store.createAgentRun({ taskId: task.id, runtimeId: 'cli_codex', status: 'succeeded', summary: '按钮已改为深海蓝', inputVersion: 'iv-1', artifactIds: [] })
    const art = f.store.createAsset({ projectId: f.projectId, taskId: task.id, runId: runDone.id, kind: 'document', filePath: '/tmp/theme.md', sha256: 'c'.repeat(64), outputLabel: '主题说明', versionNo: 2 })
    f.store.db.prepare('UPDATE agent_runs SET artifact_ids_json = ? WHERE id = ?').run(JSON.stringify([art.id]), runDone.id)

    const sessionCountBefore = f.store.listAgentSessions(f.projectId).length
    const runCountBefore = f.store.listAgentRuns(task.id).length

    const query = await service.inquireMemberRun({ projectId: f.projectId, memberId: member.id, runId: runDone.id, question: '刚才做到哪了？' })
    expect(query.status).toBe('evidence_only')
    expect(query.continuity.continuityMode).toBe('evidence_only')
    expect(query.answer).toContain(runDone.id)
    expect(query.answer).toContain('succeeded')
    expect(query.answer).toContain(art.id)
    expect(query.continuity.afterNativeFingerprint).toBeNull()
    expect(fleet.promptCount).toBe(0)
    expect(fleet.startCount).toBe(0)
    expect(f.store.listAgentSessions(f.projectId)).toHaveLength(sessionCountBefore)
    expect(f.store.listAgentRuns(task.id)).toHaveLength(runCountBefore)

    // 未提供新 Run：即使 canModify=true 也 blocked
    const noNewRun = await service.inquireMemberRun({ projectId: f.projectId, memberId: member.id, runId: runDone.id, intent: 'modify', canModify: true, question: '改成绿色' })
    expect(noNewRun.status).toBe('blocked')
    expect(noNewRun.continuity.reason).toBe('NEW_RUN_REQUIRED')
    expect(noNewRun.session).toBeNull()

    // 提供新 Run 但未授权：不执行、不开会话
    const runNew = f.store.createAgentRun({ taskId: task.id, runtimeId: 'cli_codex', status: 'running', inputVersion: 'iv-2' })
    const unauth = await service.inquireMemberRun({ projectId: f.projectId, memberId: member.id, runId: runDone.id, intent: 'modify', newRunId: runNew.id, canModify: false, configurationFingerprint: 'cfg', workDir: f.projectDir })
    expect(unauth.status).toBe('blocked')
    expect(unauth.continuity.reason).toBe('MODIFY_NOT_AUTHORIZED')
    expect(f.store.getAgentSessionRunLink(runNew.id)).toBeNull()
    expect(fleet.promptCount).toBe(0)
    expect(fleet.startCount).toBe(0)

    // 新 Run 指向同一已结束 Run：拒绝
    const sameRun = await service.inquireMemberRun({ projectId: f.projectId, memberId: member.id, runId: runDone.id, intent: 'modify', newRunId: runDone.id, canModify: true })
    expect(sameRun.status).toBe('blocked')

    // 合法新 Run + 授权 → 在新 Run 上打开 task_run 会话，旧 Run 不被重开
    const continued = await service.inquireMemberRun({
      projectId: f.projectId,
      memberId: member.id,
      runId: runDone.id,
      intent: 'modify',
      newRunId: runNew.id,
      canModify: true,
      inputVersion: 'iv-2',
      configurationFingerprint: 'cfg-2',
      workDir: f.projectDir
    })
    expect(continued.status).toBe('continued')
    expect(continued.session?.purpose).toBe('task_run')
    expect(f.store.getAgentSessionRunLink(runNew.id)?.sessionId).toBe(continued.session!.id)
    expect(f.store.getAgentRun(runDone.id)?.status).toBe('succeeded')
    // openMemberContext 只准备会话，不派工、不发模型回合
    expect(fleet.promptCount).toBe(0)
    expect(f.store.listAgentRuns(task.id)).toHaveLength(runCountBefore + 1)
  })

  it('T09：目录/输入/配置/占用/项目不匹配时不串线程、不自动新开规避拒绝', async () => {
    const f = makeFixture()
    const fleet = createFleet()
    const service = makeService(f.store, f.dataDir, fleet)
    const m1 = addAgentMember(f.store, f.projectId, '成员一号')
    const m2 = addAgentMember(f.store, f.projectId, '成员二号')
    const task = makeTask(f.store, f.projectId, '配置与快照任务')
    const run1 = f.store.createAgentRun({ taskId: task.id, runtimeId: 'cli_codex', status: 'running', inputVersion: 'iv-1' })
    const ctxKey = `task:${task.id}`

    const base = await service.openMemberContext({
      projectId: f.projectId,
      memberId: m1.id,
      contextKey: ctxKey,
      runId: run1.id,
      inputVersion: 'iv-1',
      configurationFingerprint: 'cfg-1',
      workDir: f.projectDir
    })
    expect(base.session).not.toBeNull()
    const boundAdeSessionId = getTeamContext(f.store, f.projectId, m1.id, ctxKey)?.adeSessionId
    expect(boundAdeSessionId).toBe(base.session!.id)

    const sessionCountAfterBase = f.store.listAgentSessions(f.projectId).length
    const startCountAfterBase = fleet.startCount

    const otherDir = join(f.dir, 'other-dir')
    mkdirSync(otherDir, { recursive: true })

    const mismatchInputs = [
      { workDir: otherDir },
      { workDir: join(f.dir, 'missing-dir-xyz') },
      { inputVersion: 'iv-changed' },
      { configurationFingerprint: 'cfg-other' }
    ]
    for (const patch of mismatchInputs) {
      const res = await service.openMemberContext({
        projectId: f.projectId,
        memberId: m1.id,
        contextKey: ctxKey,
        runId: run1.id,
        inputVersion: patch.inputVersion ?? 'iv-1',
        configurationFingerprint: patch.configurationFingerprint ?? 'cfg-1',
        workDir: patch.workDir ?? f.projectDir
      })
      expect(res.session).toBeNull()
      expect(res.continuity.continuityMode).toBe('blocked')
    }
    expect(f.store.listAgentSessions(f.projectId)).toHaveLength(sessionCountAfterBase)
    expect(fleet.startCount).toBe(startCountAfterBase)
    expect(getTeamContext(f.store, f.projectId, m1.id, ctxKey)?.adeSessionId).toBe(boundAdeSessionId)

    // 成员2 的会话不能被成员1 的新 Run 通过 sessionId 强行占用
    const m2TaskSession = f.store.createAgentSession({ projectId: f.projectId, agentRole: 'research', runtimeId: 'cli_codex', purpose: 'task_run', nativeSessionId: 'm2-native-task-run' })
    f.store.db.prepare('UPDATE agent_sessions SET member_id = ?, context_key = ? WHERE id = ?').run(m2.id, 'm2-other', m2TaskSession.id)
    const runForM1 = f.store.createAgentRun({ taskId: task.id, runtimeId: 'cli_codex', status: 'running', inputVersion: 'iv-1' })
    await expect(service.openForRun({
      runId: runForM1.id,
      sessionId: m2TaskSession.id,
      memberId: m1.id,
      contextKey: ctxKey,
      inputVersion: 'iv-1',
      configurationFingerprint: 'cfg-any',
      workDir: f.projectDir
    })).rejects.toThrow(/另一个成员/)
    expect(f.store.getAgentSessionRunLink(runForM1.id)).toBeNull()

    // 若 Run 已被绑定到成员2 的 task_run 会话，成员1 走 openMemberContext 得到 blocked 且不新开线程
    f.store.createAgentSessionRunLink({ runId: runForM1.id, sessionId: m2TaskSession.id })
    const crossMember = await service.openMemberContext({ projectId: f.projectId, memberId: m1.id, contextKey: 'm1-cross-attempt', runId: runForM1.id })
    expect(crossMember.session).toBeNull()
    expect(crossMember.continuity.continuityMode).toBe('blocked')
    expect(fleet.startCount).toBe(startCountAfterBase)

    // 跨项目 Run 引用：blocked 且不启动驱动
    const project2 = f.store.createProject({ name: '第二个项目', category: 'SaaS', projectDir: join(f.dir, 'project2') })
    const task2 = makeTask(f.store, project2.id, 'P2 任务')
    const run2p = f.store.createAgentRun({ taskId: task2.id, runtimeId: 'cli_codex', status: 'running' })
    const crossProject = await service.openMemberContext({ projectId: f.projectId, memberId: m1.id, contextKey: 'cp-ctx', runId: run2p.id })
    expect(crossProject.session).toBeNull()
    expect(crossProject.continuity.reason).toBe('RUN_PROJECT_MISMATCH')
    expect(fleet.startCount).toBe(startCountAfterBase)
  })

  it('T10：一成员两上下文独立消费与游标；重启后定向不丢、共享决定各自可见、游标不串用', async () => {
    const f = makeFixture()
    const member = addAgentMember(f.store, f.projectId, '双线上成员')
    const taskA = makeTask(f.store, f.projectId, '工作线 A')
    const taskB = makeTask(f.store, f.projectId, '工作线 B')

    // changeSeq 1：共享正式决定（系统事件）
    const decision = recordTeamSystemEvent(f.store, {
      projectId: f.projectId,
      sourceKind: 'formal_decision',
      sourceId: 'decision-1',
      revision: 1,
      body: '共享正式决定：每页预算上限为三百元'
    })
    const q1 = insertTeamMessageFixture(f.store, {
      projectId: f.projectId,
      body: '定向问题Q1：A 方案请确认？',
      authorMemberId: f.user.id,
      mode: 'ask',
      mentionIds: [member.id],
      taskId: taskA.id,
      visibility: 'project'
    })
    const m3 = insertTeamMessageFixture(f.store, {
      projectId: f.projectId,
      body: '普通群讨论：今天天气不错',
      authorMemberId: f.user.id,
      mode: 'discuss',
      visibility: 'project'
    })
    expect(decision.revision).toBe(1)

    ensureTeamContext(f.store, { projectId: f.projectId, memberId: member.id, contextKey: 'ctx-1', taskId: taskA.id })
    ensureTeamContext(f.store, { projectId: f.projectId, memberId: member.id, contextKey: 'ctx-2', taskId: taskB.id })

    // 构建本身绝不推进游标
    const build1 = buildTeamContext(f.store, { member: member.id, contextKey: 'ctx-1' })
    expect(build1.teamDelta.some((i) => i.text?.includes('共享正式决定'))).toBe(true)
    expect(getTeamContext(f.store, f.projectId, member.id, 'ctx-1')?.lastAppliedChangeSeq).toBe(0)

    // 消费 ctx-1：Q1 未答，游标停在 Q1 之前（changeSeq 1），已处理的普通消息 m3 下次不重复
    const consume1 = consumeTeamContext(f.store, {
      projectId: f.projectId,
      memberId: member.id,
      contextKey: 'ctx-1',
      throughChangeSeq: build1.consumption.throughChangeSeq,
      processedMessageIds: [m3.id],
      receiptKey: 'receipt-ctx1-pass-1'
    })
    expect(consume1.blockedByDirectedMessageId).toBe(q1.id)
    expect(consume1.context.lastAppliedChangeSeq).toBe(1)

    // ctx-2 游标完全独立，未被 ctx-1 的消费推进
    expect(getTeamContext(f.store, f.projectId, member.id, 'ctx-2')?.lastAppliedChangeSeq).toBe(0)

    // 关闭数据库模拟崩溃/重启（无额外回执写入），重开新连接
    f.store.close()
    const reopened = trackStore(new AdeStore(f.dbPath))
    try {
      expect(getTeamContext(reopened, f.projectId, member.id, 'ctx-1')?.lastAppliedChangeSeq).toBe(1)
      expect(getTeamContext(reopened, f.projectId, member.id, 'ctx-2')?.lastAppliedChangeSeq).toBe(0)

      const afterRestart1 = buildTeamContext(reopened, { member: member.id, contextKey: 'ctx-1' })
      // Q1 仍未答：定向不丢；已处理的 m3 不重复出现在增量
      expect(afterRestart1.unansweredDirected.some((i) => i.messageId === q1.id)).toBe(true)
      expect(afterRestart1.teamDelta.some((i) => i.messageId === q1.id)).toBe(true)
      expect(afterRestart1.teamDelta.some((i) => i.messageId === m3.id)).toBe(false)

      // ctx-2 仍从自己的游标读到共享决定与 Q1，未被 ctx-1 的消费影响
      const afterRestart2 = buildTeamContext(reopened, { member: member.id, contextKey: 'ctx-2' })
      expect(afterRestart2.teamDelta.some((i) => i.text?.includes('共享正式决定'))).toBe(true)
      expect(afterRestart2.teamDelta.some((i) => i.messageId === m3.id)).toBe(true)

      // 同一回执重放在重启后幂等返回，不重复推进游标
      const replay = consumeTeamContext(reopened, {
        projectId: f.projectId,
        memberId: member.id,
        contextKey: 'ctx-1',
        throughChangeSeq: build1.consumption.throughChangeSeq,
        processedMessageIds: [m3.id],
        receiptKey: 'receipt-ctx1-pass-1'
      })
      expect(replay.replayed).toBe(true)
      expect(getTeamContext(reopened, f.projectId, member.id, 'ctx-1')?.lastAppliedChangeSeq).toBe(1)

      // 成员回答了 Q1（带 replyToId 的本人回复）后，下一次消费可以越过 Q1，游标推进且不串 ctx-2
      insertTeamMessageFixture(reopened, {
        projectId: f.projectId,
        body: 'Q1 已确认，采用 A 方案',
        authorMemberId: member.id,
        replyToId: q1.id,
        taskId: taskA.id,
        mode: 'discuss',
        visibility: 'project'
      })
      const afterReplyBuild = buildTeamContext(reopened, { member: member.id, contextKey: 'ctx-1' })
      expect(afterReplyBuild.unansweredDirected.some((i) => i.messageId === q1.id)).toBe(false)
      const consume2 = consumeTeamContext(reopened, {
        projectId: f.projectId,
        memberId: member.id,
        contextKey: 'ctx-1',
        throughChangeSeq: afterReplyBuild.consumption.throughChangeSeq,
        receiptKey: 'receipt-ctx1-pass-2'
      })
      expect(consume2.blockedByDirectedMessageId).toBeNull()
      expect(consume2.context.lastAppliedChangeSeq).toBeGreaterThan(q1.changeSeq)
      expect(getTeamContext(reopened, f.projectId, member.id, 'ctx-2')?.lastAppliedChangeSeq).toBe(0)
    } finally {
      reopened.close()
    }
  })

  it('T26（含 E7-02/E7-03 事实恢复）：同成员两任务强退无通知，按事实分别恢复、不标完成不串产物、摘要关联 Run/产物/会话', async () => {
    const f = makeFixture()
    const fleet = createFleet()
    const service = makeService(f.store, f.dataDir, fleet)
    const member = addAgentMember(f.store, f.projectId, '双任务成员')

    const taskA = makeTask(f.store, f.projectId, '任务A界面')
    const taskB = makeTask(f.store, f.projectId, '任务B文案')
    f.store.updateTaskStatus(taskA.id, 'running')
    f.store.updateTaskStatus(taskB.id, 'running')
    const runA = f.store.createAgentRun({ taskId: taskA.id, runtimeId: 'cli_codex', status: 'running', summary: 'A正在实现布局', artifactIds: [] })
    const runB = f.store.createAgentRun({ taskId: taskB.id, runtimeId: 'cli_codex', status: 'running', summary: 'B正在写首版文案', artifactIds: [] })
    const artA = f.store.createAsset({ projectId: f.projectId, taskId: taskA.id, runId: runA.id, kind: 'document', filePath: '/tmp/a-layout.md', sha256: '1'.repeat(64), outputLabel: 'A布局稿v1', versionNo: 1 })
    const artB = f.store.createAsset({ projectId: f.projectId, taskId: taskB.id, runId: runB.id, kind: 'document', filePath: '/tmp/b-copy.md', sha256: '2'.repeat(64), outputLabel: 'B文案初稿v1', versionNo: 1 })
    f.store.db.prepare('UPDATE agent_runs SET artifact_ids_json = ? WHERE id = ?').run(JSON.stringify([artA.id]), runA.id)
    f.store.db.prepare('UPDATE agent_runs SET artifact_ids_json = ? WHERE id = ?').run(JSON.stringify([artB.id]), runB.id)

    saveRunCheckpoint(f.store, {
      projectId: f.projectId, taskId: taskA.id, runId: runA.id, scope: 'worker_workspace',
      scopeKey: `worker:${f.projectId}:${taskA.id}`, attemptKey: 'attempt-a1', status: 'active',
      nextAction: 'A下一步：补充布局测试', pendingActions: [{ id: 'pa-a', kind: 'action', reason: 'A待确认断点' }], usage: {}, budget: {}
    })
    saveRunCheckpoint(f.store, {
      projectId: f.projectId, taskId: taskB.id, runId: runB.id, scope: 'worker_workspace',
      scopeKey: `worker:${f.projectId}:${taskB.id}`, attemptKey: 'attempt-b1', status: 'active',
      nextAction: 'B下一步：校对文案语气', pendingActions: [{ id: 'pa-b', kind: 'action', reason: 'B待确认口吻' }], usage: {}, budget: {}
    })

    const ctxA = 'workline-task-A'
    const ctxB = 'workline-task-B'
    const openA = await service.openMemberContext({ projectId: f.projectId, memberId: member.id, contextKey: ctxA, runId: runA.id })
    const openB = await service.openMemberContext({ projectId: f.projectId, memberId: member.id, contextKey: ctxB, runId: runB.id })
    expect(openA.session).not.toBeNull()
    expect(openB.session).not.toBeNull()
    expect(openA.session!.id).not.toBe(openB.session!.id)

    // A 在崩溃前生成过一次摘要；B 尚未生成摘要。两者游标都不因摘要而推进。
    const preSummaryA = buildMemberWorkSummaryFromFacts(f.store, { projectId: f.projectId, memberId: member.id, contextKey: ctxA })
    expect(preSummaryA.summaryRef).toBeTruthy()
    const ctxARowBefore = getTeamContext(f.store, f.projectId, member.id, ctxA)!
    const ctxBRowBefore = getTeamContext(f.store, f.projectId, member.id, ctxB)!

    // 强退：直接关闭 SQLite（不走 closeSession / 完成通知 / Run 状态更新），丢弃内存中的 service
    f.store.close()

    const reopened = trackStore(new AdeStore(f.dbPath))
    try {
      // 重启服务：进程消失，会话记录被关为 closed，Run/Task 仍保持 running 不被误标完成
      const fleetAfter = createFleet()
      makeService(reopened, f.dataDir, fleetAfter)
      // 宿主启动恢复把中断 Run 标 failed（不标成功）并写入停止未核实原因；任务本身不被标完成
      expect(reopened.getAgentRun(runA.id)?.status).not.toBe('succeeded')
      expect(reopened.getAgentRun(runB.id)?.status).not.toBe('succeeded')
      expect(reopened.getAgentRun(runA.id)?.stopBlockedReason).toBeTruthy()
      expect(reopened.getTask(taskA.id)?.status).not.toBe('done')
      expect(reopened.getTask(taskB.id)?.status).not.toBe('done')

      const recA = recoverMemberWorkContext(reopened, { projectId: f.projectId, memberId: member.id, contextKey: ctxA })
      const recB = recoverMemberWorkContext(reopened, { projectId: f.projectId, memberId: member.id, contextKey: ctxB })

      // A 的事实恢复
      expect(recA.context.taskId).toBe(taskA.id)
      expect(recA.context.runId).toBe(runA.id)
      expect(recA.context.adeSessionId).toBe(ctxARowBefore.adeSessionId)
      expect(recA.context.lastAppliedChangeSeq).toBe(ctxARowBefore.lastAppliedChangeSeq)
      expect(recA.context.summaryRef).toBe(recA.summaryRef)
      expect(recA.bundle.myWork.task?.status).not.toBe('done')
      expect(recA.bundle.myWork.isTaskCompleted).toBe(false)
      expect(recA.bundle.myWork.runs.map((r) => r.id)).toEqual([runA.id])
      expect(recA.bundle.myWork.artifacts.map((a) => a.id)).toEqual([artA.id])
      expect(recA.bundle.myWork.lastCheckpoint?.nextAction).toBe('A下一步：补充布局测试')

      // B 的事实恢复（从不存在摘要恢复，且互不串产物/任务）
      expect(recB.context.taskId).toBe(taskB.id)
      expect(recB.context.runId).toBe(runB.id)
      expect(recB.context.adeSessionId).toBe(ctxBRowBefore.adeSessionId)
      expect(recB.context.lastAppliedChangeSeq).toBe(ctxBRowBefore.lastAppliedChangeSeq)
      expect(recB.summaryRef).toBeTruthy()
      expect(recB.summaryRef).not.toBe(recA.summaryRef)
      expect(recB.bundle.myWork.isTaskCompleted).toBe(false)
      expect(recB.bundle.myWork.runs.map((r) => r.id)).toEqual([runB.id])
      expect(recB.bundle.myWork.artifacts.map((a) => a.id)).toEqual([artB.id])
      expect(recB.bundle.myWork.lastCheckpoint?.nextAction).toBe('B下一步：校对文案语气')
      expect(JSON.stringify(recA.bundle.myWork)).not.toContain(artB.id)
      expect(JSON.stringify(recB.bundle.myWork)).not.toContain(artA.id)

      // 摘要 sourceRefs 关联 Run/产物，且关联当前会话与上下文
      const digestRowA = reopened.db.prepare('SELECT source_refs_json, kind, context_key, payload_json FROM team_memory_digests WHERE id = ?').get(recA.summaryRef!) as Record<string, string>
      const refsA = JSON.parse(digestRowA.source_refs_json) as Array<{ kind: string; id: string }>
      expect(digestRowA.kind).toBe('member_work')
      expect(digestRowA.context_key).toBe(ctxA)
      expect(refsA.some((r) => r.kind === 'run' && r.id === runA.id)).toBe(true)
      expect(refsA.some((r) => r.kind === 'artifact' && r.id === artA.id)).toBe(true)
      expect(refsA.some((r) => r.id === runB.id || r.id === artB.id)).toBe(false)
      expect(recA.bundle.myWork.digest?.facts.length).toBeGreaterThan(0)
      expect(recA.recoveryNotes.join(' ')).toContain(runA.id)

      // E7-03 相关事实去重：同输入摘要幂等重放不新增 revision，游标不变；新事实产生新 revision 且不推进游标
      const cursorBeforeAgain = getTeamContext(reopened, f.projectId, member.id, ctxA)!.lastAppliedChangeSeq
      const again = buildMemberWorkSummaryFromFacts(reopened, { projectId: f.projectId, memberId: member.id, contextKey: ctxA })
      expect(again.replayed).toBe(true)
      expect(again.summaryRef).toBe(recA.summaryRef)

      reopened.updateAgentRun(runA.id, { summary: 'A新增了错误处理分支' })
      const updatedSummary = buildMemberWorkSummaryFromFacts(reopened, { projectId: f.projectId, memberId: member.id, contextKey: ctxA })
      expect(updatedSummary.replayed).toBe(false)
      expect(updatedSummary.record!.digest.revision).toBeGreaterThan(preSummaryA.record!.digest.revision)
      expect(getTeamContext(reopened, f.projectId, member.id, ctxA)!.lastAppliedChangeSeq).toBe(cursorBeforeAgain)
      expect(TEAM_CONTEXT_SUMMARY_TOPIC).toBe('member-work')
      expect(listTeamContexts(reopened, f.projectId, member.id)).toHaveLength(2)
    } finally {
      reopened.close()
    }
  })

  it('增量撤权/权限收紧后只给无正文失效提示，缓存与上下文不再含原正文', async () => {
    const f = makeFixture()
    const member = addAgentMember(f.store, f.projectId, '权限成员')
    const secretBody = '仅曾公开过的敏感方案正文-XYZ9988'
    const sent = sendTeamMessageOriginal(f.store, {
      send: { projectId: f.projectId, clientRequestId: 'pub-sec-1', operationKind: 'message', text: secretBody, publishToProject: true }
    })
    ensureTeamContext(f.store, { projectId: f.projectId, memberId: member.id, contextKey: 'perm-ctx' })
    const before = buildTeamContext(f.store, { member: member.id, contextKey: 'perm-ctx' })
    expect(before.teamDelta.some((i) => i.text === secretBody)).toBe(true)
    expect(before.consumption.throughChangeSeq).toBeGreaterThan(0)

    const consumed = consumeTeamContext(f.store, {
      projectId: f.projectId,
      memberId: member.id,
      contextKey: 'perm-ctx',
      throughChangeSeq: before.consumption.throughChangeSeq,
      receiptKey: 'perm-consume-1'
    })
    expect(consumed.context.lastAppliedChangeSeq).toBe(before.consumption.throughChangeSeq)

    unpublishTeamMessageReference(f.store, { projectId: f.projectId, messageId: sent.messageId })
    const after = buildTeamContext(f.store, { member: member.id, contextKey: 'perm-ctx' })
    expect(after.teamDelta.some((i) => i.kind === 'invalidated')).toBe(true)
    expect(JSON.stringify(after)).not.toContain(secretBody)
    expect(after.teamDelta.filter((i) => i.kind === 'invalidated')).toHaveLength(1)
  })

  it('Codex persistent 仅在用户开启工作记忆且 Runtime 已验证的项目开启，其他保持 ephemeral', async () => {
    const f = makeFixture()

    // 场景 1：Runtime 已验证但用户未开启工作记忆 → ephemeral
    const fleet1 = createFleet()
    const s1 = makeService(f.store, f.dataDir, fleet1)
    markCodexVerified(f.store, s1, 'verified')
    expect(isTeamWorkMemoryEnabled(f.store, f.projectId)).toBe(false)
    await expect(s1.open({ projectId: f.projectId, agentRole: 'research', runtimeId: 'cli_codex', memberId: 'm-p1', contextKey: 'ctx' })).rejects.toThrow(/成员/)
    const m1 = addAgentMember(f.store, f.projectId, 'Codex成员1')
    await s1.open({ projectId: f.projectId, agentRole: 'research', runtimeId: 'cli_codex', memberId: m1.id, contextKey: 'ctx' })
    expect((fleet1.drivers.at(-1)!.opts as { threadPersistence?: string }).threadPersistence).toBe('ephemeral')
    await s1.closeAllAndWait(200)

    // 场景 2：用户开启工作记忆但 Runtime 未验证 → ephemeral
    setTeamWorkMemoryEnabled(f.store, f.projectId, true)
    markCodexVerified(f.store, s1, 'failed')
    const m2 = addAgentMember(f.store, f.projectId, 'Codex成员2')
    await s1.open({ projectId: f.projectId, agentRole: 'research', runtimeId: 'cli_codex', memberId: m2.id, contextKey: 'ctx' })
    expect((fleet1.drivers.at(-1)!.opts as { threadPersistence?: string }).threadPersistence).toBe('ephemeral')

    // 场景 3：开启 + 验证通过 → 长期交互线程 persistent；task_run 仍 ephemeral
    markCodexVerified(f.store, s1, 'verified')
    const m3 = addAgentMember(f.store, f.projectId, 'Codex成员3')
    await s1.open({ projectId: f.projectId, agentRole: 'research', runtimeId: 'cli_codex', memberId: m3.id, contextKey: 'ctx' })
    expect((fleet1.drivers.at(-1)!.opts as { threadPersistence?: string }).threadPersistence).toBe('persistent')

    const task = makeTask(f.store, f.projectId, '临时执行任务')
    const run = f.store.createAgentRun({ taskId: task.id, runtimeId: 'cli_codex', status: 'running' })
    await s1.openForRun({ runId: run.id, memberId: m3.id, contextKey: 'task-run-ctx' })
    expect((fleet1.drivers.at(-1)!.opts as { threadPersistence?: string; sessionPersistence?: string }).threadPersistence).toBe('ephemeral')
    expect((fleet1.drivers.at(-1)!.opts as { sessionPersistence?: string }).sessionPersistence).toBe('ephemeral')
  })

  it('通用 resolveSessionPersistence 统一覆盖 ACP（DSH/MiniMax Code/Antigravity）、Codex 与 ZCode，task_run 与未验证均保持 ephemeral', async () => {
    const f = makeFixture()
    const fleet = createFleet()
    const cliResumeOptions: Array<{ runtimeId: string; sessionPersistence?: string }> = []
    const service = new AgentSessionService(f.store, {
      dataDir: f.dataDir,
      mcpEnabled: false,
      createSession: (options) => new FakeDriver(options, fleet),
      createCliSession: (options) => {
        cliResumeOptions.push({ runtimeId: options.runtimeId, sessionPersistence: options.sessionPersistence })
        return new FakeDriver(options as unknown as SessionDriverOptions, fleet) as unknown as import('../agent-session/cli-resume-session').CliResumeSession
      }
    })
    openServices.push(service)

    const allSessionRuntimes = ['cli_codex', 'cli_dsh', 'cli_mcode', 'cli_agy', 'cli_kimi', 'cli_zcode'] as const
    // 未开启工作记忆时，全部 Runtime 即使已验证也是 ephemeral
    for (const rt of allSessionRuntimes) {
      markRuntimeVerified(f.store, service, rt, 'verified')
      expect(service.resolveSessionPersistence({ projectId: f.projectId, runtimeId: rt, purpose: 'interactive' })).toBe('ephemeral')
    }
    // 开启工作记忆 + 已验证 → 全部 session-capable Runtime 的 interactive 线程升级为 persistent，task_run 仍为 ephemeral
    setTeamWorkMemoryEnabled(f.store, f.projectId, true)
    for (const rt of allSessionRuntimes) {
      expect(service.resolveSessionPersistence({ projectId: f.projectId, runtimeId: rt, purpose: 'interactive' })).toBe('persistent')
      expect(service.resolveSessionPersistence({ projectId: f.projectId, runtimeId: rt, purpose: 'task_run' })).toBe('ephemeral')
    }
    // 未接入会话驱动的 structured_cli（如 cli_claude / cli_gemini）恒为 ephemeral
    expect(service.resolveSessionPersistence({ projectId: f.projectId, runtimeId: 'cli_claude', purpose: 'interactive' })).toBe('ephemeral')

    // 实际透传验证：ACP（cli_agy / cli_mcode / cli_kimi / cli_dsh）与 ZCode（cli_zcode）均收到 sessionPersistence='persistent'
    const member = addAgentMember(f.store, f.projectId, '多Runtime成员')
    await service.open({ projectId: f.projectId, agentRole: 'research', runtimeId: 'cli_agy', memberId: member.id, contextKey: 'ctx-agy' })
    expect((fleet.drivers.at(-1)!.opts as { sessionPersistence?: string }).sessionPersistence).toBe('persistent')

    await service.open({ projectId: f.projectId, agentRole: 'research', runtimeId: 'cli_mcode', memberId: member.id, contextKey: 'ctx-mcode' })
    expect((fleet.drivers.at(-1)!.opts as { sessionPersistence?: string }).sessionPersistence).toBe('persistent')

    await service.open({ projectId: f.projectId, agentRole: 'research', runtimeId: 'cli_kimi', memberId: member.id, contextKey: 'ctx-kimi' })
    expect((fleet.drivers.at(-1)!.opts as { sessionPersistence?: string }).sessionPersistence).toBe('persistent')

    await service.open({ projectId: f.projectId, agentRole: 'research', runtimeId: 'cli_zcode', memberId: member.id, contextKey: 'ctx-zcode' })
    expect(cliResumeOptions.at(-1)).toEqual({ runtimeId: 'cli_zcode', sessionPersistence: 'persistent' })

    // 单个 Runtime 验证失效只降级该 Runtime，不影响其他已验证 Runtime
    markRuntimeVerified(f.store, service, 'cli_agy', 'failed')
    expect(service.resolveSessionPersistence({ projectId: f.projectId, runtimeId: 'cli_agy', purpose: 'interactive' })).toBe('ephemeral')
    expect(service.resolveSessionPersistence({ projectId: f.projectId, runtimeId: 'cli_mcode', purpose: 'interactive' })).toBe('persistent')
  })
})
