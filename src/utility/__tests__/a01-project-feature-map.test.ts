import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FEATURE_MAP_LIMITS, PROJECT_FEATURE_MAP_SCHEMA } from '../../shared/feature-map'
import { IPC_CHANNELS } from '../../shared/ipc'
import { MANAGER_READ_TOOL_IDS } from '../../shared/manager-contracts'
import { genericDocumentExecution } from '../../shared/execution'
import { executeManagementTool, getManagementTool } from '../bot/management-tools'
import { executeManagerReadCall } from '../bot/manager-read-tools'
import { buildManagerPrompt, MANAGER_TURN_JSON_SCHEMA } from '../bot/manager-runtime'
import { AdeStore } from '../db/store'
import { buildGenericAgentPrompt } from '../executor/generic-agent'
import { createUtilityRuntime } from '../index'
import {
  formatFeatureMapPromptSection,
  loadProjectFeatureMapsFromDir,
  queryProjectFeatureMap,
  queryReviewTaskFeatureMap,
  resolvePinnedFeatureMap
} from '../verification/feature-map'

const tempDirs: string[] = []
const stores: AdeStore[] = []

function makeTempDir(prefix = 'ade-a01-feature-map-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

beforeEach(() => {
  // clean per-test via tempDirs
})

afterEach(() => {
  for (const store of stores.splice(0)) store.close()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function validMapObject(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: PROJECT_FEATURE_MAP_SCHEMA,
    mapId: 'orders-smoke',
    version: '1.0.0',
    title: 'Orders Smoke Map',
    description: 'Core order creation and cancellation checks',
    appType: 'web',
    checks: [
      {
        id: 'create-order',
        title: 'Create order and verify reload persistence',
        runner: 'playwright_loopback',
        entry: { route: '/orders/new', surface: 'web', method: 'UI' },
        preconditions: ['Loopback site listening on 127.0.0.1'],
        steps: [
          { action: 'fill', target: '#item-name', value: 'Lamp' },
          { action: 'fill', target: '#quantity', value: '2' },
          { action: 'submit', target: '#submit-btn' }
        ],
        assertions: [
          { kind: 'text_visible', target: '#order-status', expected: 'Created: Lamp x2', description: 'Created banner visible' }
        ],
        edgeBehaviors: {
          exception: 'Empty item shows #form-error',
          cancellation: 'Cancel button clears form',
          persistence: 'Order remains visible after reload'
        },
        evidenceRequirements: [
          { kind: 'evidence_manifest', required: true, redactSensitive: true },
          { kind: 'screenshot', required: true }
        ]
      }
    ],
    ...overrides
  }
}

function setupProject(withFeaturesDir = true) {
  const dataDir = makeTempDir('ade-a01-data-')
  const projectDir = makeTempDir('ade-a01-proj-')
  const store = new AdeStore(join(dataDir, 'ade.sqlite'), dataDir)
  stores.push(store)
  const project = store.createProject({
    name: 'Feature Map Project',
    category: 'SaaS',
    projectDir,
    businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
  })
  const featuresDir = join(projectDir, 'verification', 'features')
  if (withFeaturesDir) {
    mkdirSync(featuresDir, { recursive: true })
  }
  return { store, dataDir, projectDir, project, featuresDir }
}

describe('Work Package A · Project Feature Map 加载、校验与稳定 Hash', () => {
  it('正常加载 JSON 与 MD 功能映射，并计算跨键序/换行符稳定的 SHA-256 哈希', () => {
    const { store, project, featuresDir } = setupProject(true)
    const mapObj = validMapObject()
    writeFileSync(join(featuresDir, 'orders.json'), JSON.stringify(mapObj, null, 2), 'utf8')

    const mdMapObj = validMapObject({
      mapId: 'orders-md-check',
      version: '2.0.0',
      title: 'Markdown Map'
    })
    const mdContent = [
      '# Markdown Verification Map',
      '',
      'Declarative notes only.',
      '',
      '```json feature-map',
      JSON.stringify(mdMapObj, null, 2),
      '```',
      ''
    ].join('\r\n')
    writeFileSync(join(featuresDir, 'orders-md.md'), mdContent, 'utf8')

    const queried = queryProjectFeatureMap(store, project.id)
    expect(queried.available).toBe(true)
    expect(queried.status).toBe('ok')
    expect(queried.diagnostics).toEqual([])
    expect(queried.maps.map((m) => m.mapId)).toEqual(['orders-md-check', 'orders-smoke'])

    const jsonRes = queryProjectFeatureMap(store, project.id, { mapId: 'orders-smoke' })
    expect(jsonRes.selectedMap?.definitionHash).toMatch(/^[a-f0-9]{64}$/)
    const hash1 = jsonRes.selectedMap!.definitionHash
    expect(jsonRes.reviewTargetBinding).toEqual({
      checkDefinitionId: 'orders-smoke',
      checkIds: ['create-order'],
      featureMap: {
        mapId: 'orders-smoke',
        version: '1.0.0',
        definitionHash: hash1,
        sourcePath: 'orders.json'
      }
    })

    // Reorder JSON object keys and use compact formatting: hash must stay identical!
    const reordered = {
      checks: mapObj.checks,
      appType: mapObj.appType,
      description: mapObj.description,
      title: mapObj.title,
      version: mapObj.version,
      mapId: mapObj.mapId,
      schema: mapObj.schema
    }
    writeFileSync(join(featuresDir, 'orders.json'), JSON.stringify(reordered), 'utf8')
    const hash2 = queryProjectFeatureMap(store, project.id, { mapId: 'orders-smoke' }).selectedMap!.definitionHash
    expect(hash2).toBe(hash1)

    // Semantic change (version or assertion) must change hash!
    writeFileSync(
      join(featuresDir, 'orders.json'),
      JSON.stringify(validMapObject({ version: '1.0.1' }), null, 2),
      'utf8'
    )
    const hash3 = queryProjectFeatureMap(store, project.id, { mapId: 'orders-smoke' }).selectedMap!.definitionHash
    expect(hash3).not.toBe(hash1)
  })

  it('无 map 的旧项目兼容：缺少 verification/features/ 时返回 absent 且不报错', () => {
    const { store, project } = setupProject(false)
    const res = queryProjectFeatureMap(store, project.id)
    expect(res.available).toBe(false)
    expect(res.status).toBe('absent')
    expect(res.maps).toEqual([])
    expect(res.diagnostics).toEqual([])

    // Manager read-tool returns ok with available=false
    const readReceipt = executeManagerReadCall(store, project.id, {
      callId: 'fm-legacy',
      tool: 'get_feature_map',
      input: {}
    })
    expect(readReceipt.status).toBe('ok')
    expect(readReceipt.result).toMatchObject({ available: false, status: 'absent', maps: [] })
  })

  it('严格作用域与安全防护：拒绝路径越界、符号链接、超限文件、重复 ID 与可执行脚本字段', () => {
    const { store, project, featuresDir } = setupProject(true)
    const outsideDir = makeTempDir('ade-a01-outside-')
    const outsideFile = join(outsideDir, 'escaped.json')
    writeFileSync(outsideFile, JSON.stringify(validMapObject({ mapId: 'escaped-map' })), 'utf8')

    // 1. Query path traversal rejected
    for (const badPath of ['../escaped.json', '/etc/passwd', 'sub\\orders.json', 'orders.js']) {
      const escaped = queryProjectFeatureMap(store, project.id, { relativePath: badPath })
      expect(escaped.status).toBe('invalid')
      expect(escaped.diagnostics.some((d) => d.code === 'FEATURE_MAP_PATH_ESCAPE')).toBe(true)
    }

    // 2. Symlink file inside verification/features/ rejected
    let symlinkCreated = false
    try {
      symlinkSync(outsideFile, join(featuresDir, 'link-escape.json'))
      symlinkCreated = true
    } catch {
      // Skip symlink creation if platform forbids symlinks
    }

    // 3. Oversized file rejected
    writeFileSync(
      join(featuresDir, 'oversized.json'),
      JSON.stringify(validMapObject({ mapId: 'oversized', description: 'x'.repeat(FEATURE_MAP_LIMITS.maxFileBytes + 1024) })),
      'utf8'
    )

    // 4. Executable / script payload rejected
    writeFileSync(
      join(featuresDir, 'with-script.json'),
      JSON.stringify(validMapObject({ mapId: 'with-script', script: 'process.exit(1)' })),
      'utf8'
    )
    writeFileSync(
      join(featuresDir, 'with-eval-selector.json'),
      JSON.stringify(validMapObject({
        mapId: 'with-eval',
        checks: [{
          ...(validMapObject().checks as Record<string, unknown>[])[0],
          steps: [{ action: 'click', target: '#btn >> eval=alert(1)' }]
        }]
      })),
      'utf8'
    )
    writeFileSync(
      join(featuresDir, 'with-js-md.md'),
      '# Bad MD\n<script>alert(1)</script>\n```json feature-map\n' + JSON.stringify(validMapObject({ mapId: 'bad-md' })) + '\n```\n',
      'utf8'
    )

    // 5. Duplicate check ID rejected
    const baseCheck = (validMapObject().checks as Record<string, unknown>[])[0]!
    writeFileSync(
      join(featuresDir, 'dup-checks.json'),
      JSON.stringify(validMapObject({ mapId: 'dup-checks', checks: [baseCheck, { ...baseCheck }] })),
      'utf8'
    )

    // 6. Duplicate mapId across two files quarantined
    writeFileSync(join(featuresDir, 'dup-a.json'), JSON.stringify(validMapObject({ mapId: 'colliding-map' })), 'utf8')
    writeFileSync(join(featuresDir, 'dup-b.json'), JSON.stringify(validMapObject({ mapId: 'colliding-map' })), 'utf8')

    // 7. One clean map still loads cleanly while all bad files are diagnosed/rejected
    writeFileSync(join(featuresDir, 'clean.json'), JSON.stringify(validMapObject({ mapId: 'clean-map' })), 'utf8')

    const loaded = loadProjectFeatureMapsFromDir(project.projectDir)
    expect(loaded.maps.map((m) => m.mapId)).toEqual(['clean-map'])
    const codes = new Set(loaded.diagnostics.map((d) => d.code))
    expect(codes.has('FEATURE_MAP_FILE_TOO_LARGE')).toBe(true)
    expect(codes.has('FEATURE_MAP_SCRIPT_FORBIDDEN')).toBe(true)
    expect(codes.has('FEATURE_MAP_SCHEMA_INVALID')).toBe(true)
    expect(codes.has('FEATURE_MAP_DUPLICATE_CHECK_ID')).toBe(true)
    expect(codes.has('FEATURE_MAP_DUPLICATE_MAP_ID')).toBe(true)
    if (symlinkCreated) {
      expect(codes.has('FEATURE_MAP_SYMLINK_FORBIDDEN')).toBe(true)
    }
    expect(loaded.maps.some((m) => m.mapId === 'colliding-map')).toBe(false)
    expect(loaded.maps.some((m) => m.mapId === 'escaped-map')).toBe(false)
  })

  it('Manager 只读工具、独立 Reviewer 查询、提示词注入与 Utility IPC 入口同源可用', async () => {
    const { store, dataDir, project, featuresDir } = setupProject(true)
    writeFileSync(join(featuresDir, 'orders.json'), JSON.stringify(validMapObject(), null, 2), 'utf8')

    // 1. MANAGER_READ_TOOL_IDS / tool registry / JSON schema / prompt sync
    expect(MANAGER_READ_TOOL_IDS).toContain('get_feature_map')
    expect(getManagementTool('get_feature_map')?.risk).toBe('read')
    const bundle = buildManagerPrompt({ store, projectId: project.id, text: '查询功能映射' })
    const enumValues = (
      (((MANAGER_TURN_JSON_SCHEMA.properties as Record<string, unknown>).reads as Record<string, unknown>)
        .items as Record<string, unknown>).properties as Record<string, { enum: string[] }>
    ).tool.enum
    expect(enumValues).toContain('get_feature_map')
    expect(bundle.prompt).toContain('- get_feature_map:')
    expect(bundle.toolReceipts.map((r) => r.toolId)).toEqual([
      'get_project_state',
      'query_metrics',
      'search_resources'
    ])

    // 2. Manager read call returns binding snippet
    const toolRes = executeManagementTool('get_feature_map', { mapId: 'orders-smoke' }, { store, projectId: project.id })
    expect(toolRes.ok).toBe(true)
    if (!toolRes.ok) throw new Error(toolRes.error)
    const queried = toolRes.result as ReturnType<typeof queryProjectFeatureMap>
    expect(queried.reviewTargetBinding?.featureMap.mapId).toBe('orders-smoke')

    // 3. Independent reviewer task query + prompt section
    const target = store.createTask({
      projectId: project.id,
      taskType: 'general',
      agentRole: 'coordinator',
      title: '构建订单页',
      execution: genericDocumentExecution()
    })
    const reviewer = store.createTask({
      projectId: project.id,
      taskType: 'general',
      agentRole: 'coordinator',
      title: '独立功能映射验证',
      execution: genericDocumentExecution(),
      reviewTarget: {
        targetTaskId: target.id,
        required: true,
        independentReviewer: true,
        ...queried.reviewTargetBinding!
      }
    })
    const reviewerMap = queryReviewTaskFeatureMap(store, reviewer.id)
    expect(reviewerMap.available).toBe(true)
    expect(reviewerMap.matchedChecks.map((c) => c.id)).toEqual(['create-order'])

    const pinned = resolvePinnedFeatureMap(store, project.id, reviewer.reviewTarget!.featureMap!, reviewer.reviewTarget!.checkIds)
    expect(pinned.ok).toBe(true)
    if (!pinned.ok) throw new Error(pinned.reason)
    const prompt = buildGenericAgentPrompt({
      task: reviewer,
      outputs: [{ key: 'review_evidence', kind: 'document', required: true, acceptanceCriteria: [] }],
      workspace: false,
      acceptanceCriteria: [],
      project,
      referencesText: '',
      reviewCandidateRef: 'rcand_demo',
      featureMapPromptSection: formatFeatureMapPromptSection(pinned.map, pinned.matchedChecks, 'rcand_demo')
    })
    expect(prompt).toContain('已绑定项目功能映射')
    expect(prompt).toContain(pinned.map.definitionHash)

    // 4. Utility RPC PROJECTS_GET_FEATURE_MAP
    const runtime = createUtilityRuntime({
      dataDir,
      dbPath: join(dataDir, 'ade.sqlite'),
      skillsDir: join(dataDir, 'empty-skills')
    })
    try {
      const rpc = await runtime.handleRequest({
        id: 'fm-rpc-1',
        method: IPC_CHANNELS.PROJECTS_GET_FEATURE_MAP,
        params: { projectId: project.id, query: { mapId: 'orders-smoke' } }
      })
      expect(rpc.ok).toBe(true)
      expect((rpc.result as ReturnType<typeof queryProjectFeatureMap>).selectedMap?.definitionHash)
        .toBe(pinned.map.definitionHash)
    } finally {
      runtime.store.close()
    }
  })
})
