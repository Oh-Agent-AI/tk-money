import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { IPC_CHANNELS } from '../../shared/ipc'
import { parseProposedExecution } from '../../shared/execution'
import { AgentSessionService } from '../agent-session/service'
import { executeManagerReadCall } from '../bot/manager-read-tools'
import { checkWorkflowPlanItem } from '../executor/workflow-kit-service'
import { createUtilityRuntime } from '../index'

const selection = { id: 'article-production', version: '3.0.0' }
const directory = 'article-production@3.0.0'
const distribution = join(__dirname, '../../../packs', directory)
const unverified = {
  status: 'needs_you', candidate: null, reasons: ['PACK_CANDIDATE_UNVERIFIED']
}

function setup() {
  vi.stubEnv('ADE_SEED_DEMO', '0')
  vi.stubEnv('ADE_DISABLE_PROTOCOL_REVERIFY', '1')
  vi.stubEnv('ADE_WORKFLOW_KIT_START', '1')
  const dataDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'oaw-r32-')))
  const runtime = createUtilityRuntime({ dataDir, dbPath: ':memory:', skillsDir: join(dataDir, 'no-skills') })
  const { store } = runtime
  const project = store.createProject({ name: 'Candidate project', category: 'fixture' })
  const foreign = store.createProject({ name: 'Other project', category: 'fixture' })
  const packsPath = join(project.projectDir, '.oaw', 'packs')
  const packDir = join(packsPath, directory)
  mkdirSync(packsPath, { recursive: true })
  cpSync(distribution, packDir, { recursive: true })
  const call = (method: string, params: unknown) => runtime.handleRequest({ id: 'r32', method, params })
  const inspect = (params: unknown = { projectId: project.id, ...selection }) =>
    call(IPC_CHANNELS.PROJECTS_PACK_CANDIDATE_STATUS, params)
  const managerRead = (projectId: string, input: unknown) => executeManagerReadCall(store, projectId, {
    callId: 'candidate', tool: 'get_pack_candidate_status', input
  })
  return { store, project, foreign, packDir, call, inspect, managerRead }
}

function withFixture(run: (fixture: ReturnType<typeof setup>) => Promise<void>) {
  return async () => {
    const fixture = setup()
    try {
      await run(fixture)
    } finally {
      fixture.store.close()
    }
  }
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('R3.2 Pack candidate visibility', () => {
  it('projects only exact identity and digests, with fixed blockers despite asserted local approval', withFixture(async (fx) => {
    const marker = 'fixture-private-license-and-token'
    const manifestPath = join(fx.packDir, 'pack.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, license: marker }))
    writeFileSync(join(fx.packDir, 'approval.json'), JSON.stringify({ enabled: true, approvedBy: marker }))
    const response = await fx.inspect({ projectId: fx.project.id, ...selection })
    const expected = {
      status: 'needs_you',
      candidate: { ...selection, manifestHash: expect.stringMatching(/^[a-f0-9]{64}$/), contentHash: expect.stringMatching(/^[a-f0-9]{64}$/) },
      reasons: ['PACK_OPERATOR_AUTHORIZATION_REQUIRED', 'PACK_WORKER_UNAVAILABLE']
    }
    expect(response).toEqual({ id: 'r32', ok: true, result: expected })
    expect(fx.managerRead(fx.project.id, selection)).toMatchObject({ status: 'ok', result: expected })
    expect(JSON.stringify(response)).not.toContain(marker)
    expect(JSON.stringify(response)).not.toContain(fx.project.projectDir)
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, enabled: true, approvedBy: marker }))
    expect(await fx.inspect()).toMatchObject({ ok: true, result: unverified })
  }))

  it('rejects malformed or extra selectors and never searches other projects or versions', withFixture(async (fx) => {
    const params = { projectId: fx.project.id, ...selection }
    for (const invalid of [
      { ...params, id: '../article-production' }, { ...params, id: 'article-production\n' },
      { ...params, version: '../3.0.0' }, { ...params, version: '03.0.0' },
      { ...params, projectId: undefined }, { ...params, root: fx.project.projectDir },
      { ...params, enabled: true, approvedBy: 'owner' }, [params]
    ]) {
      expect(await fx.inspect(invalid)).toEqual({ id: 'r32', ok: false, error: 'PACK_CANDIDATE_REQUEST_INVALID' })
    }
    for (const absent of [
      { ...params, version: '3.0.1' }, { ...params, projectId: 'unknown' }, { ...params, projectId: fx.foreign.id }
    ]) {
      expect(await fx.inspect(absent)).toMatchObject({ ok: true, result: unverified })
    }
    expect(fx.managerRead(fx.foreign.id, selection)).toMatchObject({ status: 'ok', result: unverified })
    expect(fx.managerRead(fx.foreign.id, { ...selection, projectId: fx.project.id })).toMatchObject({ status: 'rejected' })
    const otherPacks = join(fx.foreign.projectDir, '.oaw', 'packs')
    mkdirSync(otherPacks, { recursive: true })
    symlinkSync(fx.packDir, join(otherPacks, directory), 'dir')
    expect(await fx.inspect({ ...params, projectId: fx.foreign.id })).toMatchObject({ ok: true, result: unverified })
  }))

  it('returns a generic status for hash tampering and a traversal entry in a manifest', withFixture(async (fx) => {
    writeFileSync(join(fx.packDir, 'tools', 'check.py'), 'synthetic-tamper-marker')
    expect(await fx.inspect()).toEqual({ id: 'r32', ok: true, result: unverified })
    const manifestPath = join(fx.packDir, 'pack.json')
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, kits: ['kits/../../private.json'] }))
    expect(await fx.inspect()).toEqual({ id: 'r32', ok: true, result: unverified })
  }))

  it('denies ordinary planning and utility task startup even after candidate inspection', withFixture(async (fx) => {
    const open = vi.spyOn(AgentSessionService.prototype, 'openForRun').mockRejectedValue(new Error('Unexpected dispatch'))
    const parsed = parseProposedExecution({
      mode: 'builtin', executorId: 'workflow_kit', inputArtifactIds: [],
      expectedOutputs: [{ key: 'candidate', kind: 'text', required: true, acceptanceCriteria: [] }],
      workflow: {
        method: { source: 'kit', kitId: selection.id, version: selection.version },
        bindings: {
          sourceMaterial: { from: 'literal', value: 'synthetic material' },
          sourceEvidence: { from: 'literal', value: 'synthetic evidence' }
        },
        selectionReason: 'Exact candidate requested'
      }
    }, { skillIds: [] })
    if ('error' in parsed) throw new Error(parsed.error)
    expect(await fx.inspect()).toMatchObject({ ok: true, result: { candidate: selection } })
    const checked = checkWorkflowPlanItem({ store: fx.store, projectId: fx.project.id, execution: parsed.execution })
    expect(checked.trial).toBeNull()
    expect(checked.issues[0]?.resolution).toContain('独立的所有者授权和 Linux 工作节点')
    const task = fx.store.createTask({
      projectId: fx.project.id, title: 'Unapproved candidate task', taskType: 'general',
      agentRole: 'creative', execution: parsed.execution
    })
    expect(await fx.call(IPC_CHANNELS.TASKS_RUN_EXECUTOR, [task.id])).toMatchObject({
      ok: false, error: expect.stringContaining('独立的所有者授权和 Linux 工作节点')
    })
    expect(fx.store.getTask(task.id)?.status).toBe('todo')
    expect(fx.store.listWorkflowRuns({ taskId: task.id })).toEqual([])
    expect(fx.store.listAgentRuns(task.id)).toEqual([])
    expect(open).not.toHaveBeenCalled()
  }))
})
