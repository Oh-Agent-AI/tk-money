import { createHash } from 'node:crypto'
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExecutorRegistry } from '../../shared/workflow/executor-registry'
import type { PackInstallApproval } from '../../shared/workflow/pack-contract'
import { workflowKitCatalogListing } from '../executor/workflow-kit-service'
import { WORKFLOW_KIT_PLANNING_ENV } from '../coordinator/workflow-kit-policy'
import { inspectProjectPack } from '../workflow/pack-manifest'
import { buildProjectPackCatalog } from '../workflow/project-pack-catalog'

const tempRoots: string[] = []
const kitFile = 'kits/report.json'
const version = '1.0.0'

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

function project() {
  const projectRoot = mkdtempSync(join(tmpdir(), 'oaw-pack-'))
  tempRoots.push(projectRoot)
  return { projectRoot, projectId: projectRoot }
}

function write(path: string, value: string) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, value)
}

function reportKit(id = 'local-report', use?: string) {
  const ports = { id: 'compose', in: { text: '$input.source' }, out: { report: 'string' } }
  const step = use
    ? { ...ports, type: 'tool', use }
    : { ...ports, type: 'agent', goal: 'Write a short report', requires: ['agent_session_execution'] }
  return {
    id, version, inputs: { source: 'string' }, steps: [step],
    outputs: { report: 'compose.report' }, acceptance: { required: ['report'], mustPass: [] }
  }
}

function fixture(
  context: ReturnType<typeof project>,
  id = 'reports',
  kit: unknown = reportKit(),
  patch: Record<string, unknown> = {},
  lockPatch: Record<string, unknown> = {}
) {
  const dir = join(context.projectRoot, '.oaw', 'packs', `${id}@${version}`)
  const manifest = { id, version, manifestVersion: 1, hostApi: '1', license: 'project-owned', kits: [kitFile], lock: 'lock.json', ...patch }
  const skills = manifest as { skills?: Array<{ path: string }>; schemas?: Array<{ path: string }> }
  const files = [
    [kitFile, JSON.stringify(kit)],
    ...(skills.skills ?? []).map(({ path }) => [path, '# Approved Skill']),
    ...(skills.schemas ?? []).map(({ path }) => [path, '{"type":"string"}'])
  ].map(([path, content]) => {
    write(join(dir, path!), content!)
    return { path, sha256: createHash('sha256').update(content!).digest('hex') }
  })
  write(join(dir, 'pack.json'), JSON.stringify(manifest))
  write(join(dir, 'lock.json'), JSON.stringify({ lockVersion: 1, hostApi: '1', files, ...lockPatch }))
  const inspect = () => inspectProjectPack(context.projectRoot, { id, version })
  const approve = (): PackInstallApproval => ({
    projectId: context.projectId, approvedBy: 'operator', enabled: true, pack: inspect().snapshot.ref
  })
  return { dir, inspect, approve }
}

describe('R1 project Pack static installation', () => {
  it('requires a scoped approval, locks data assets, and preserves the production listing', () => {
    vi.stubEnv(WORKFLOW_KIT_PLANNING_ENV, '1')
    const before = workflowKitCatalogListing()
    const context = project()
    const kit = reportKit()
    const pack = fixture(context, 'reports', {
      ...kit, steps: [{ ...kit.steps[0], skills: ['reports.compose@1.0.0'] }]
    }, {
      skills: [{ id: 'reports.compose', version, path: 'skills/compose/SKILL.md' }],
      schemas: [{ id: 'reports.text@1', path: 'schemas/text.schema.json' }]
    })
    expect(buildProjectPackCatalog({ ...context, approvals: [] })).toEqual([])
    const approval = pack.approve()
    expect(buildProjectPackCatalog({ ...project(), approvals: [approval] })).toEqual([])
    expect(buildProjectPackCatalog({ ...context, approvals: [{ ...approval, approvedBy: '' }] })).toEqual([])
    const [entry] = buildProjectPackCatalog({ ...context, approvals: [approval] })
    expect(entry).toMatchObject({ status: 'installed', kits: [{ id: 'local-report', available: false }] })
    if (entry?.status !== 'installed') throw new Error('Pack installation failed')
    expect(entry.kits[0]?.unavailableReasons.map(({ code }) => code)).toEqual(['PACK_STATIC_ONLY'])
    expect(entry.snapshot.ref).toEqual(approval.pack)
    expect(entry.snapshot.files).toHaveLength(3)
    expect(Object.isFrozen(entry.snapshot.files[0])).toBe(true)
    expect(Object.isFrozen(entry.snapshot.manifest.skills![0])).toBe(true)
    expect(workflowKitCatalogListing()).toEqual(before)
    expect(before.kits.map(({ id, version }) => `${id}@${version}`)).toEqual([
      'article-production@1.0.0', 'article-production@2.0.0', 'article-production@2.1.0',
      'article-production@2.2.0', 'research-report@1.0.0'
    ])
  })

  it('rejects file or lock drift, and quarantines approved same-version changes', () => {
    const context = project()
    const pack = fixture(context)
    const old = pack.approve()
    write(join(pack.dir, kitFile), '{}')
    expect(buildProjectPackCatalog({ ...context, approvals: [old] })).toMatchObject([
      { status: 'rejected', reason: 'Pack lock hash mismatch for kits/report.json' }
    ])
    const changed = fixture(context, 'reports', { ...reportKit(), description: 'Changed' }).approve()
    expect(buildProjectPackCatalog({ ...context, approvals: [old] })).toMatchObject([{ status: 'rejected' }])
    expect(buildProjectPackCatalog({ ...context, approvals: [old, { ...old, enabled: false }] }))
      .toMatchObject([{ status: 'disabled' }])
    expect(buildProjectPackCatalog({ ...context, approvals: [{ ...old, enabled: false }, changed] }))
      .toMatchObject([{ status: 'quarantined' }])
  })

  it('quarantines Kit collisions and leaves independent Packs available for inspection', () => {
    const context = project()
    const approvals = [
      fixture(context).approve(),
      fixture(context, 'other').approve(),
      fixture(context, 'builtin-copy', reportKit('article-production')).approve(),
      fixture(context, 'clean', reportKit('independent-report')).approve()
    ]
    expect(buildProjectPackCatalog({ ...context, approvals }).map(({ status }) => status))
      .toEqual(['quarantined', 'quarantined', 'quarantined', 'installed'])
  })

  it.each([
    ['missing@1.0.0', 'KIT_INVALID'],
    ['external@1.0.0', 'EXTERNAL_EFFECT_NOT_ALLOWED'],
    ['pure@1.0.0', 'PACK_TOOL_NOT_AUTHORIZED']
  ])('only inspects tool reference %s without invoking the registry', (ref, diagnostic) => {
    const context = project()
    const executors = new ExecutorRegistry()
    for (const effect of ['pure', 'external'] as const) {
      executors.register({
        id: effect, version, effect, capabilities: [],
        inputs: { text: 'string' }, outputs: { report: 'string' }, replay: 'safe'
      }, () => { throw new Error('unexpected invocation') })
    }
    const pack = fixture(context, 'reports', reportKit('local-report', ref))
    const [entry] = buildProjectPackCatalog({ ...context, approvals: [pack.approve()], executors })
    expect(entry).toMatchObject({
      status: 'installed',
      kits: [{ available: false, unavailableReasons: expect.arrayContaining([
        expect.objectContaining({ code: diagnostic }),
        expect.objectContaining({ code: 'PACK_TOOL_NOT_AUTHORIZED' })
      ]) }]
    })
    expect(executors.invocations).toBe(0)
  })

  it('flags an unresolved exact Skill version', () => {
    const context = project()
    const kit = reportKit()
    const pack = fixture(context, 'reports', { ...kit, steps: [{ ...kit.steps[0], skills: ['extract@2.0.0'] }] })
    expect(buildProjectPackCatalog({ ...context, approvals: [pack.approve()] })).toMatchObject([{
      status: 'installed', kits: [{ unavailableReasons: expect.arrayContaining([
        expect.objectContaining({ code: 'PACK_SKILL_UNAVAILABLE' })
      ]) }]
    }])
  })

  it.each([
    { manifestVersion: 2 }, { hostApi: '2' }, { kits: ['/absolute.json'] },
    { kits: ['kits/../report.json'] }, { kits: ['kits/a\\report.json'] },
    { kits: ['kits/c:report.json'] }, { kits: ['kits/con.json'] }, { kits: [kitFile, kitFile] },
    { kits: ['kits/script.mjs'] }, { tools: [{ descriptor: 'tools/run.json' }] },
    { validators: [{ id: 'check', tool: 'check@1.0.0' }] }, { adapters: [] }
  ])('rejects unsupported manifest data %j', (patch) => {
    expect(fixture(project(), 'reports', reportKit(), patch).inspect).toThrow()
  })

  it.each([
    { lockVersion: 2 }, { hostApi: '2' }, { files: [] },
    { files: [{ path: 'kits/other.json', sha256: '0'.repeat(64) }] },
    { files: Array(2).fill({ path: kitFile, sha256: '0'.repeat(64) }) },
    { dependencies: ['remote-tool@1.0.0'] }
  ])('rejects unsupported or incomplete lock data %j', (patch) => {
    expect(fixture(project(), 'reports', reportKit(), {}, patch).inspect).toThrow()
  })

  it('rejects invalid Kit structure and oversized files', () => {
    expect(fixture(project(), 'reports', { id: 'report', version, steps: [] }).inspect).toThrow(/failed validation/)
    const pack = fixture(project())
    write(join(pack.dir, kitFile), ' '.repeat(256 * 1024 + 1))
    expect(pack.inspect).toThrow(/bounded regular file/)
  })

  it('rejects linked Pack ancestors and files even when bytes match the lock', () => {
    const context = project()
    const pack = fixture(context)
    const approval = pack.approve()
    const external = fixture(project())
    rmSync(join(pack.dir, 'kits'), { recursive: true })
    symlinkSync(join(external.dir, 'kits'), join(pack.dir, 'kits'), 'junction')
    const catalog = () => buildProjectPackCatalog({ ...context, approvals: [approval] })
    expect(catalog()).toMatchObject([{ status: 'rejected', reason: expect.stringContaining('link') }])
    rmSync(join(pack.dir, 'kits'))
    mkdirSync(join(pack.dir, 'kits'))
    linkSync(join(external.dir, kitFile), join(pack.dir, kitFile))
    expect(catalog()).toMatchObject([{ status: 'rejected', reason: expect.stringContaining('single link') }])
  })
})
