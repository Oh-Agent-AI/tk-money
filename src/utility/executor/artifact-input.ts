import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs'
import type { Asset, PromptReferenceTrace, Task, TaskExecution } from '../../shared/contracts'
import { parseContentPackage } from '../acceptance/content-package'
import { parseStructuredDelivery } from '../acceptance/structured-data'
import type { AdeStore } from '../db/store'

export const TEXT_INPUT_KINDS: ReadonlySet<Asset['kind']> = new Set(['document', 'text', 'structured_data', 'content_package'])
const MAX_INPUT_BYTES = 64 * 1024
const MAX_INPUT_FILES = 12

type InputArtifact = {
  id: string
  kind: Asset['kind']
  version: number
  sha256: string
  content: string
}

function readInput(asset: Asset, remaining: number): Buffer {
  let fd: number | undefined
  try {
    fd = openSync(asset.filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size < 1 || stat.size > remaining) {
      throw new Error(`输入产物 ${asset.id} 不是可读的非空文件，或超过本次输入大小限制`)
    }
    const bytes = Buffer.alloc(stat.size + 1)
    let count = 0
    while (count < bytes.length) {
      const read = readSync(fd, bytes, count, bytes.length - count, count)
      if (!read) break
      count += read
    }
    if (count !== stat.size) throw new Error(`输入产物 ${asset.id} 在读取期间发生变化`)
    return bytes.subarray(0, count)
  } catch (error) {
    if (error instanceof Error && 'code' in error) {
      throw new Error(`输入产物 ${asset.id} 的文件缺失或不可读`)
    }
    throw error
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export function loadArtifactInputs(store: AdeStore, task: Task, execution: TaskExecution): {
  artifacts: InputArtifact[]
  references: PromptReferenceTrace[]
  assertCurrent: () => void
} {
  const explicit = new Set(execution.inputArtifactIds)
  const parentAtStart = task.parentTaskId ? store.getTask(task.parentTaskId) : null
  const parentAssetId = parentAtStart?.targetArtifactId ?? null
  const parentAsset = parentAssetId ? store.getAsset(parentAssetId) : null
  const acceptedIds = new Set<string>()
  if (parentAsset) {
    acceptedIds.add(parentAsset.id)
    if (parentAsset.runId && parentAtStart?.execution?.executorId === 'generic_agent' &&
        parentAtStart.execution.expectedOutputs.length > 1) {
      const parentRun = store.getAgentRun(parentAsset.runId)
      if (parentRun?.taskId !== parentAtStart.id || parentRun.status !== 'succeeded') {
        throw new Error('上游已验收交付清单不可用')
      }
      for (const id of parentRun.artifactIds) acceptedIds.add(id)
    }
  }
  const references: PromptReferenceTrace[] = []
  for (const id of acceptedIds) {
    const asset = store.getAsset(id)
    if (!asset) throw new Error(`上游产物 ${id} 不存在`)
    if (TEXT_INPUT_KINDS.has(asset.kind)) {
      explicit.add(id)
    } else {
      references.push({
        kind: 'artifact', id, version: String(asset.versionNo), status: 'omitted',
        source: 'accepted_parent', contentHash: asset.sha256
      })
    }
  }

  if (explicit.size > MAX_INPUT_FILES) throw new Error(`一次最多加载 ${MAX_INPUT_FILES} 个输入产物`)

  const artifacts: InputArtifact[] = []
  let remaining = MAX_INPUT_BYTES
  const inspect = (id: string): Asset => {
    const asset = store.getAsset(id)
    if (!asset || asset.projectId !== task.projectId) {
      throw new Error(`输入产物 ${id} 不在当前项目，不登记可信结果`)
    }
    if (asset.taskId && asset.taskId === parentAtStart?.id && !acceptedIds.has(asset.id)) {
      throw new Error(`输入产物 ${id} 不是上游已验收的版本`)
    }
    if (asset.verificationStatus === 'missing_source' || asset.verificationStatus === 'unplayable') {
      throw new Error(`输入产物 ${id} 当前不可用`)
    }
    return asset
  }

  for (const id of explicit) {
    const asset = inspect(id)
    if (!TEXT_INPUT_KINDS.has(asset.kind)) throw new Error(`输入产物 ${id} 的类型 ${asset.kind} 暂无文本交接能力`)
    const bytes = readInput(asset, remaining)
    remaining -= bytes.length
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    if (sha256 !== asset.sha256) throw new Error(`输入产物 ${id} 的文件哈希已改变，请重新登记或规划`)

    let content: string
    try {
      content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    } catch {
      throw new Error(`输入产物 ${id} 不是可读的 UTF-8 文本`)
    }
    if (!content.trim() || content.includes(String.fromCharCode(0))) {
      throw new Error(`输入产物 ${id} 不包含可用文本`)
    }
    try {
      if (asset.kind === 'structured_data') parseStructuredDelivery(content)
      if (asset.kind === 'content_package') parseContentPackage(content)
    } catch (error) {
      throw new Error(`输入产物 ${id} 不符合登记的格式`, { cause: error })
    }
    artifacts.push({ id, kind: asset.kind, version: asset.versionNo, sha256, content })
    references.push({
      kind: 'artifact', id, version: String(asset.versionNo), status: 'included',
      source: acceptedIds.has(id) ? 'accepted_parent' : 'task_input',
      contentHash: sha256, sentHash: sha256, sentChars: content.length
    })
  }

  return {
    artifacts,
    references,
    assertCurrent: () => {
      if (parentAtStart) {
        const parent = store.getTask(parentAtStart.id)
        if (parent?.status !== 'done' || parent.targetArtifactId !== parentAssetId) {
          throw new Error('上游验收状态或交付版本在运行期间发生变化，请重新执行')
        }
      }
      for (const artifact of artifacts) {
        const asset = inspect(artifact.id)
        if (asset.versionNo !== artifact.version || asset.sha256 !== artifact.sha256 ||
            createHash('sha256').update(readInput(asset, MAX_INPUT_BYTES)).digest('hex') !== artifact.sha256) {
          throw new Error(`输入产物 ${artifact.id} 在运行期间发生变化，请重新执行`)
        }
      }
    }
  }
}
