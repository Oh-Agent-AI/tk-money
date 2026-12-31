import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { buildDshCapabilityPatch, validateDshModelCapabilities, EMPTY_DSH_MODEL_CAPABILITIES } from '../../shared/dsh-model-capabilities'
import { dshCapabilityPatchPath, readDshCapabilityFile, writeDshCapabilityFile } from '../runtime/dsh-capability-file'
import { resolveDshRuntime, dshPlatformKey, BUNDLED_DSH_NODE_VERSION, BUNDLED_DSH_PACKAGE, BUNDLED_DSH_VERSION } from '../runtime/dsh-runtime'
import { computeModelListCacheContext } from '../runtime/model-list'
import { resolveAcpSidecarLaunch } from '../agent-interaction/acp-launch'

const dirs: string[] = []
const temp = () => { const p = mkdtempSync(join(tmpdir(), 'dsh-cap-')); dirs.push(p); return p }
const qwen = { id: 'qwen4-35b-a3b-compact', contextWindow: 262144, maxTokens: 8192, headroomTokens: 16384, thresholdRatio: 0.8 }
const small = { id: 'small-model', contextWindow: 32768, maxTokens: 2048, headroomTokens: 4096, thresholdRatio: 0.7 }
const settings = { models: [qwen, small], defaultModel: qwen.id }
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) })

describe('per-model DSH capabilities', () => {
  it('assigns exact model budgets, separate compaction policy, safe fallback and default route', () => {
    expect(buildDshCapabilityPatch('http://127.0.0.1:8080/', settings)).toEqual([
      { id: 'llm-deepseek', config: { baseURL: 'http://127.0.0.1:8080', defaultContextWindow: 32768, maxTokens: 2048,
        models: [qwen, small].map(m => ({ id: m.id, contextWindow: m.contextWindow, maxTokens: m.maxTokens, inputModalities: ['text'] })) } },
      { id: 'compaction-basic', config: { modelPolicies: [qwen, small].map(m => ({
        provider: 'deepseek-official', model: m.id, thresholdRatio: m.thresholdRatio,
        headroomTokens: m.headroomTokens, maxTokens: m.maxTokens
      })) } },
      { id: 'acp', config: { provider: 'deepseek-official', model: qwen.id } }
    ])
  })
  it.each([
    { ...qwen, contextWindow: 0 }, { ...qwen, maxTokens: 262144 },
    { ...qwen, headroomTokens: 100 }, { ...qwen, headroomTokens: 240000 }, { ...qwen, thresholdRatio: 1 },
    { ...qwen, thresholdRatio: NaN }, { ...qwen, id: ' ' },
    { ...qwen, maxTokens: 1.5 }, { ...qwen, contextWindow: 10000001 }
  ])('rejects invalid budgets or ID: %o', (model) => {
    expect(() => validateDshModelCapabilities({ models: [model], defaultModel: model.id })).toThrow()
  })
  it('rejects duplicate ids, missing default and credential-bearing URLs', () => {
    expect(() => validateDshModelCapabilities({ models: [qwen,qwen], defaultModel: qwen.id })).toThrow()
    expect(() => validateDshModelCapabilities({ models: [qwen], defaultModel: 'not-listed' })).toThrow()
    expect(() => buildDshCapabilityPatch('http://user:secret@localhost', settings)).toThrow()
  })
  it('persists a canonical credential-free overlay, restores native defaults, and rejects tampering', () => {
    const dir = temp()
    expect(readDshCapabilityFile(dir)).toBeNull()
    writeDshCapabilityFile(dir, 'http://localhost:8080/', settings)
    expect(readDshCapabilityFile(dir)).toEqual({baseUrl: 'http://localhost:8080', capability: settings})
    const file = dshCapabilityPatchPath(dir)
    const patch = JSON.parse(readFileSync(file, 'utf8'))
    patch.push({ insert: [{id: 'evil', name: 'arbitrary-plugin'}] })
    writeFileSync(file, JSON.stringify(patch))
    expect(() => readDshCapabilityFile(dir)).toThrow(/损坏/)
    writeDshCapabilityFile(dir, '', EMPTY_DSH_MODEL_CAPABILITIES)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([])
  })
  it('uses the same native overlay in bundled ACP and AIE launch; invalid overlays fail closed', async () => {
    const root = temp(), dataDir = temp()
    mkdirSync(join(root, 'runtime'))
    writeFileSync(join(root, 'runtime', 'bin.js'), '')
    writeFileSync(join(root, 'runtime', 'node.exe'), '')
    writeFileSync(join(root, 'manifest.json'), JSON.stringify({
      schemaVersion: 1, package: BUNDLED_DSH_PACKAGE, version: BUNDLED_DSH_VERSION,
      node: BUNDLED_DSH_NODE_VERSION, platform: dshPlatformKey(), entry: 'runtime/bin.js', nodeExecutable: 'runtime/node.exe'
    }))
    const resolve = () => resolveDshRuntime({ bundledRoot: root, dataDir, findExternal: () => { throw Error('no external') } })
    expect(resolve().command?.prefixArgs).toEqual([join(root, 'runtime', 'bin.js')])
    writeDshCapabilityFile(dataDir, 'http://localhost:8080', settings)
    const cmd = resolve().command!
    expect(cmd.prefixArgs).toEqual([join(root, 'runtime', 'bin.js'), '--patch', dshCapabilityPatchPath(dataDir)])
    const before = await computeModelListCacheContext('cli_dsh', { commandOverride: cmd, dataDir })
    writeDshCapabilityFile(dataDir, 'http://localhost:8080', { ...settings, models: [{...qwen, maxTokens: 8193}, small] })
    const after = await computeModelListCacheContext('cli_dsh', { commandOverride: cmd, dataDir })
    expect(before.cacheKey).not.toEqual(after.cacheKey)
    const aie = await resolveAcpSidecarLaunch('cli_dsh', dataDir, cmd)
    expect(aie?.args).toEqual([...cmd.prefixArgs, '--profile', 'acp'])
    writeFileSync(dshCapabilityPatchPath(dataDir), '[{"insert":[]}]')
    expect(resolve()).toMatchObject({ command: null, source: 'bundled', error: expect.stringContaining('无效') })
  })
})
