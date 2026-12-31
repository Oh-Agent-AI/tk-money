import { readFileSync, mkdirSync, renameSync, writeFileSync, rmSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { buildDshCapabilityPatch, EMPTY_DSH_MODEL_CAPABILITIES, validateDshModelCapabilities, type DshModelCapabilities } from '../../shared/dsh-model-capabilities'

export function dshCapabilityPatchPath(dataDir: string): string {
  return join(dataDir, 'dsh', 'oh-agent-model-capabilities.json')
}

/** Only accept our generated native patch, never arbitrary executable plugin rows. */
export function readDshCapabilityFile(dataDir: string): { baseUrl: string; capability: DshModelCapabilities } | null {
  let raw: string
  try { raw = readFileSync(dshCapabilityPatchPath(dataDir), 'utf8') }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null; throw e }
  if (raw.length > 128 * 1024) throw new Error('DSH 模型配置文件过大')
  try {
    const patch = JSON.parse(raw)
    if (Array.isArray(patch) && patch.length === 0) return { baseUrl: '', capability: EMPTY_DSH_MODEL_CAPABILITIES }
    const provider = patch[0].config
    const policies = patch[1].config.modelPolicies
    const baseUrl = provider.baseURL
    if (typeof baseUrl !== 'string' || !Array.isArray(policies) || !Array.isArray(provider.models)) throw new Error()
    const capability = validateDshModelCapabilities({
      defaultModel: patch[2].config.model,
      models: provider.models.map((m: { id: string; contextWindow: number; maxTokens: number }) => {
        const p = policies.find((p: { model: string }) => p.model === m.id)
        return { id: m.id, contextWindow: m.contextWindow, maxTokens: m.maxTokens,
          headroomTokens: p?.headroomTokens, thresholdRatio: p?.thresholdRatio }
      })
    })
    if (!isDeepStrictEqual(patch, buildDshCapabilityPatch(baseUrl, capability)) ||
        raw !== JSON.stringify(patch, null, 2) + '\n') throw new Error()
    return { baseUrl, capability }
  } catch { throw new Error('DSH 模型配置损坏或包含未知字段，请在设置中重新保存') }
}

/** Revision of exact managed metadata, not endpoint credentials. */
export function dshCapabilityRevision(path: string): string | null {
  try {
    const raw = readFileSync(path)
    return raw.length <= 128 * 1024 ? createHash('sha256').update(raw).digest('hex') : 'oversize'
  } catch { return null }
}

/** Atomic managed overlay, separate from DSH's own profile/home patches, no credentials. */
export function writeDshCapabilityFile(dataDir: string, baseUrl: string, raw: unknown): void {
  const patch = buildDshCapabilityPatch(baseUrl, raw)
  const path = dshCapabilityPatchPath(dataDir)
  mkdirSync(dirname(path), { recursive: true })
  const temp = path + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(temp, JSON.stringify(patch, null, 2) + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    renameSync(temp, path)
  } finally { rmSync(temp, { force: true }) }
}
