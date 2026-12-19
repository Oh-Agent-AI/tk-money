/**
 * V1.5-03 · 执行器注册表与产物隔离（Workflow Kit V0.1 §5.1、§7）。
 * 1. AT01：启动时注入两个同键执行器，冲突项隔离，其他执行器仍可执行；
 * 2. AT02：历史任务按原契约解析，未知版本被阻断且没有任何执行器或模型调用；
 * 3. AT04：其他项目的同摘要产物，读取和缓存复用都被拒绝并留下审计证据。
 */
import { describe, expect, it, vi } from 'vitest'
import { classifyExecution, videoExecution } from '../../shared/execution'
import { ArtifactDigestIndex, ProjectArtifactStore, type ArtifactRecord } from '../../shared/workflow/artifact-scope'
import { ExecutorBlockedError, ExecutorRegistry } from '../../shared/workflow/executor-registry'
import { validateKit, type ExecutorDescriptor } from '../../shared/workflow/kit-contract'
import { createFixtureRegistry, loadFixtureKits, WORKFLOW_KIT_FIXTURE_DIR } from './helpers/workflow-kit-fixture'

const descriptor = (id: string, version: string): ExecutorDescriptor => ({
  id,
  version,
  inputs: {},
  outputs: {},
  effect: 'pure',
  capabilities: [],
  replay: 'safe'
})

describe('AT01 · 同键执行器冲突隔离', () => {
  it('启动时注入两个同键执行器：冲突项隔离，正常插件仍能执行', async () => {
    const registry = new ExecutorRegistry<undefined>()
    const plan = vi.fn(() => 'planned')
    const parseFirst = vi.fn(() => 'first')
    const parseSecond = vi.fn(() => 'second')
    expect([
      registry.register(descriptor('shot.plan', '1.0.0'), plan),
      registry.register(descriptor('book.parse', '1.0.0'), parseFirst),
      registry.register(descriptor('book.parse', '1.0.0'), parseSecond)
    ]).toEqual(['registered', 'registered', 'conflict'])

    expect(registry.lookup('book.parse@1.0.0')).toEqual({
      status: 'conflict',
      key: 'book.parse@1.0.0',
      candidates: [descriptor('book.parse', '1.0.0'), descriptor('book.parse', '1.0.0')]
    })
    expect([...registry.conflicts.keys()]).toEqual(['book.parse@1.0.0'])
    await expect(registry.invoke('book.parse@1.0.0', {}, undefined)).rejects.toMatchObject({ code: 'EXECUTOR_CONFLICT' })
    await expect(registry.invoke('book.parse@1.0.0', {}, undefined)).rejects.toBeInstanceOf(ExecutorBlockedError)
    expect(parseFirst).not.toHaveBeenCalled()
    expect(parseSecond).not.toHaveBeenCalled()
    expect(registry.invocations).toBe(0)

    await expect(registry.invoke('shot.plan@1.0.0', {}, undefined)).resolves.toBe('planned')
    expect(registry.invocations).toBe(1)
  })

  it('注入顺序不决定谁生效：先隔离的键再被注入仍保持隔离', () => {
    const registry = new ExecutorRegistry<undefined>()
    registry.register(descriptor('story.validate', '1.0.0'), () => 'a')
    expect(registry.register(descriptor('story.validate', '1.0.0'), () => 'b')).toBe('conflict')
    expect(registry.register(descriptor('story.validate', '1.0.0'), () => 'c')).toBe('conflict')
    expect(registry.lookup('story.validate@1.0.0')).toMatchObject({ status: 'conflict', candidates: new Array(3).fill(expect.anything()) })
    // 同 id 的其他版本不受影响
    registry.register(descriptor('story.validate', '1.1.0'), () => 'next')
    expect(registry.lookup('story.validate@1.1.0')).toMatchObject({ status: 'ok', descriptor: descriptor('story.validate', '1.1.0') })
  })
})

describe('AT02 · 历史任务与未知版本', () => {
  it('旧任务按原契约解析，历史行不会被新协议改道', () => {
    const historical = (agentRole: 'research' | 'creative' | 'compliance' | 'coordinator') =>
      classifyExecution({ execution: null, executionContractError: null, agentRole })
    expect(historical('research')).toEqual({ kind: 'legacy', executorId: 'video_research' })
    expect(historical('creative')).toEqual({ kind: 'legacy', executorId: 'video_replication' })
    expect(historical('compliance')).toEqual({ kind: 'legacy', executorId: 'video_compliance' })
    expect(historical('coordinator')).toEqual({ kind: 'legacy_unsupported' })

    const execution = videoExecution('video_research')
    expect(classifyExecution({ execution, executionContractError: null, agentRole: 'research' })).toEqual({
      kind: 'run',
      executorId: 'video_research',
      execution
    })
  })

  it('未知版本被阻断，且没有任何执行器或模型调用', async () => {
    const { registry } = createFixtureRegistry()
    const model = vi.fn(() => 'completion')
    registry.register({ ...descriptor('agent.mock', '1.0.0'), effect: 'metered', replay: 'receipt_required' }, model)

    const kits = loadFixtureKits(WORKFLOW_KIT_FIXTURE_DIR, registry)
    const broken = JSON.parse(JSON.stringify(kits.interactiveNovel)) as { steps: Array<{ use?: string }> }
    broken.steps[0].use = 'book.parse@9.9.9'
    expect(validateKit(broken, { resolveExecutor: registry.resolver() })).toEqual([
      expect.objectContaining({ code: 'VERSION_UNKNOWN', path: 'steps.0.use' })
    ])

    expect(registry.lookup('book.parse@9.9.9')).toEqual({
      status: 'unknown_version',
      key: 'book.parse@9.9.9',
      knownVersions: ['1.0.0']
    })
    const input = { source: { bookId: 'book-alpha', chapters: [] }, limit: 3 }
    await expect(registry.invoke('book.parse@9.9.9', input, undefined)).rejects.toMatchObject({ code: 'VERSION_UNKNOWN' })
    await expect(registry.invoke('book.parse', input, undefined)).rejects.toMatchObject({ code: 'VERSION_MISSING' })
    await expect(registry.invoke('story.ghost@1.0.0', input, undefined)).rejects.toMatchObject({ code: 'UNKNOWN_EXECUTOR' })
    expect(registry.invocations).toBe(0)
    expect(model).not.toHaveBeenCalled()
  })
})

describe('AT04 · 产物按项目隔离', () => {
  const record = (projectId: string, artifactId: string, sha256 = 'digest-1'): ArtifactRecord => ({
    projectId,
    artifactId,
    version: 1,
    schema: 'story.graph.v1',
    sha256,
    byteLength: 120
  })

  it('使用其他项目的同摘要产物：读取与缓存复用都拒绝，并留下审计证据', () => {
    const index = new ArtifactDigestIndex()
    const projectB = new ProjectArtifactStore('project-b', index)
    const foreign = projectB.put(record('project-b', 'graph-b'))
    const projectA = new ProjectArtifactStore('project-a', index)

    // 直接引用其他项目的产物
    expect(projectA.read(foreign)).toMatchObject({ status: 'rejected', code: 'SCOPE_DENIED', auditSeq: 1 })
    // 把其他项目的同摘要产物伪造成本项目引用
    const forged = projectA.read({ ...foreign, projectId: 'project-a' })
    expect(forged).toMatchObject({ status: 'rejected', code: 'DANGLING_REF' })
    expect(forged.status === 'rejected' ? forged.message : '').toContain('相同摘要的产物属于项目 project-b')
    // 按摘要做缓存复用
    expect(projectA.reuse('story.graph.v1', foreign.sha256)).toMatchObject({ status: 'rejected', code: 'SCOPE_DENIED' })

    expect(projectA.audit.map((event) => [event.seq, event.action, event.code, event.ownerProjectId, event.sha256])).toEqual([
      [1, 'read', 'SCOPE_DENIED', 'project-b', 'digest-1'],
      [2, 'read', 'DANGLING_REF', 'project-b', 'digest-1'],
      [3, 'reuse', 'SCOPE_DENIED', 'project-b', 'digest-1']
    ])
  })

  it('本项目独立产生的同摘要内容可以读取和复用，来源单独记录', () => {
    const index = new ArtifactDigestIndex()
    const projectB = new ProjectArtifactStore('project-b', index)
    projectB.put(record('project-b', 'graph-b'))
    const projectA = new ProjectArtifactStore('project-a', index)
    const own = projectA.put(record('project-a', 'graph-a'))

    expect(projectA.read(own)).toEqual({ status: 'ok', record: own })
    expect(projectA.reuse('story.graph.v1', own.sha256)).toEqual({ status: 'ok', record: own })
    expect(projectA.audit).toEqual([])
    expect(projectA.reuse('story.graph.v1', 'digest-none').status).toBe('miss')
    expect(projectB.reuse('story.graph.v1', own.sha256)).toMatchObject({ status: 'ok', record: { projectId: 'project-b' } })
    expect(() => projectA.put(record('project-b', 'graph-b2'))).toThrow('不能把项目 project-b 的产物写入项目 project-a')
  })
})
