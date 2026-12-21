import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Asset, TaskExecution } from '../../shared/contracts'
import { genericDocumentExecution } from '../../shared/execution'
import {
  isAcceptedArtifact,
  acceptedArtifactRejectionReason,
  ACCEPTED_ARTIFACT_REJECTION
} from '../acceptance/accepted-artifact'
import {
  ArtifactInputError,
  loadArtifactInputs,
  preflightArtifactInputs,
  withWorkspaceReadRanges,
  type WorkspaceInputReadRange
} from '../executor/artifact-input'
import { AdeStore } from '../db/store'

let tempDir = ''

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = ''
})

function setup() {
  tempDir = mkdtempSync(join(tmpdir(), 'ade-artifact-input-'))
  const store = new AdeStore(':memory:')
  const project = store.createProject({ name: '输入交接', category: '软件' })
  const otherProject = store.createProject({ name: '其他项目', category: '软件' })
  return { store, project, otherProject }
}

function writeTemp(name: string, content: string): string {
  const path = join(tempDir, name)
  writeFileSync(path, content, 'utf-8')
  return path
}

function shaOf(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function createAsset(
  store: AdeStore,
  input: {
    projectId: string
    kind?: Asset['kind']
    name?: string
    content?: string
    taskId?: string | null
    runId?: string | null
    outputKey?: string
  }
): Asset {
  const content = input.content ?? `content for ${input.name ?? Math.random()}`
  const path = writeTemp(input.name ?? `asset-${Math.random().toString(36).slice(2)}.md`, content)
  return store.createAsset({
    projectId: input.projectId,
    kind: input.kind ?? 'document',
    taskId: input.taskId ?? null,
    runId: input.runId ?? null,
    filePath: path,
    sha256: shaOf(path),
    metadataJson: input.outputKey ? JSON.stringify({ outputKey: input.outputKey }) : '{}'
  })
}

function markTaskDone(store: AdeStore, taskId: string): void {
  store.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(taskId)
}

function createMultiOutputProducer(store: AdeStore, projectId: string) {
  const task = store.createTask({
    projectId,
    title: '多产物上游',
    taskType: 'general',
    agentRole: 'coordinator',
    execution: {
      ...genericDocumentExecution([]),
      expectedOutputs: [
        { key: 'brief', kind: 'document', required: true, acceptanceCriteria: [] },
        { key: 'notes', kind: 'text', required: true, acceptanceCriteria: [] },
        { key: 'optional', kind: 'text', required: false, acceptanceCriteria: [] }
      ]
    }
  })
  const brief = createAsset(store, {
    projectId, taskId: task.id, name: 'parent-brief.md', content: 'parent brief body', outputKey: 'brief'
  })
  const notes = createAsset(store, {
    projectId, taskId: task.id, name: 'parent-notes.txt', kind: 'text',
    content: 'parent notes body', outputKey: 'notes'
  })
  const optional = createAsset(store, {
    projectId, taskId: task.id, name: 'parent-optional.txt', kind: 'text',
    content: 'parent optional body', outputKey: 'optional'
  })
  const run = store.createAgentRun({
    taskId: task.id,
    projectId,
    agentRole: 'coordinator',
    status: 'succeeded',
    artifactIds: [brief.id, notes.id, optional.id]
  })
  for (const asset of [brief, notes, optional]) {
    store.db.prepare('UPDATE assets SET run_id = ? WHERE id = ?').run(run.id, asset.id)
  }
  store.updateTask({ taskId: task.id, targetArtifactId: brief.id, actor: 'user' })
  markTaskDone(store, task.id)
  return {
    task,
    run,
    brief: store.getAsset(brief.id)!,
    notes: store.getAsset(notes.id)!,
    optional: store.getAsset(optional.id)!
  }
}

describe('accepted artifact and artifact input handoff', () => {
  it('accepts only a done producer current target or its required multi-output siblings in the same successful run', () => {
    const { store, project, otherProject } = setup()
    try {
      const imported = createAsset(store, { projectId: project.id, name: 'imported.md', content: 'imported material' })
      expect(isAcceptedArtifact(store, project.id, imported)).toBe(true)
      expect(acceptedArtifactRejectionReason(store, otherProject.id, imported))
        .toBe(ACCEPTED_ARTIFACT_REJECTION.projectMismatch)

      const otherImported = createAsset(store, { projectId: otherProject.id, name: 'other.md' })
      expect(isAcceptedArtifact(store, project.id, otherImported)).toBe(false)

      const unplayable = { ...imported, verificationStatus: 'unplayable' as const }
      expect(acceptedArtifactRejectionReason(store, project.id, unplayable))
        .toBe(ACCEPTED_ARTIFACT_REJECTION.unplayable)
      const missing = { ...imported, verificationStatus: 'missing_source' as const }
      expect(acceptedArtifactRejectionReason(store, project.id, missing))
        .toBe(ACCEPTED_ARTIFACT_REJECTION.missingSource)

      const producer = createMultiOutputProducer(store, project.id)
      expect(isAcceptedArtifact(store, project.id, producer.brief)).toBe(true)
      expect(isAcceptedArtifact(store, project.id, producer.notes)).toBe(true)
      expect(acceptedArtifactRejectionReason(store, project.id, producer.optional))
        .toBe(ACCEPTED_ARTIFACT_REJECTION.expectedOutputOptional)

      const oldVersion = createAsset(store, {
        projectId: project.id,
        taskId: producer.task.id,
        runId: producer.run.id,
        kind: 'text',
        name: 'old-notes.txt',
        outputKey: 'notes'
      })
      expect(acceptedArtifactRejectionReason(store, project.id, oldVersion))
        .toBe(ACCEPTED_ARTIFACT_REJECTION.bundleMissing)

      const otherRun = store.createAgentRun({
        taskId: producer.task.id,
        projectId: project.id,
        agentRole: 'coordinator',
        status: 'succeeded',
        artifactIds: []
      })
      const wrongRun = createAsset(store, {
        projectId: project.id,
        taskId: producer.task.id,
        runId: otherRun.id,
        kind: 'text',
        name: 'wrong-run.txt',
        outputKey: 'notes'
      })
      expect(acceptedArtifactRejectionReason(store, project.id, wrongRun))
        .toBe(ACCEPTED_ARTIFACT_REJECTION.runMismatch)

      const pendingProducer = store.createTask({
        projectId: project.id,
        title: '未验收上游',
        agentRole: 'coordinator',
        execution: genericDocumentExecution()
      })
      const draft = createAsset(store, {
        projectId: project.id, taskId: pendingProducer.id, name: 'pending-draft.md'
      })
      expect(acceptedArtifactRejectionReason(store, project.id, draft))
        .toBe(ACCEPTED_ARTIFACT_REJECTION.producerNotDone)

      markTaskDone(store, pendingProducer.id)
      store.updateTask({ taskId: pendingProducer.id, targetArtifactId: draft.id, actor: 'user' })
      expect(isAcceptedArtifact(store, project.id, store.getAsset(draft.id)!)).toBe(true)
      store.db.prepare("UPDATE tasks SET status = 'review' WHERE id = ?").run(pendingProducer.id)
      expect(acceptedArtifactRejectionReason(store, project.id, store.getAsset(draft.id)!))
        .toBe(ACCEPTED_ARTIFACT_REJECTION.producerNotDone)
    } finally {
      store.close()
    }
  })

  it('loads only explicit input IDs, defaults to the parent target, and labels imported material honestly', () => {
    const { store, project } = setup()
    try {
      const producer = createMultiOutputProducer(store, project.id)
      const child = store.createTask({
        projectId: project.id,
        parentTaskId: producer.task.id,
        title: '下游显式选择',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: { ...genericDocumentExecution([]), inputArtifactIds: [producer.notes.id] }
      })
      const explicit = loadArtifactInputs(store, child, child.execution!)
      expect(explicit.artifacts.map(({ id }) => id)).toEqual([producer.notes.id])
      expect(explicit.references.map(({ id }) => id)).toEqual([producer.notes.id])
      expect(explicit.artifacts[0].source).toBe('accepted_input')
      expect(explicit.references[0]).toMatchObject({ status: 'included', delivery: 'sent', source: 'accepted_input' })

      const defaultChild = store.createTask({
        projectId: project.id,
        parentTaskId: producer.task.id,
        title: '下游默认只取父 target',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: genericDocumentExecution([])
      })
      const inherited = loadArtifactInputs(store, defaultChild, defaultChild.execution!)
      expect(inherited.artifacts.map(({ id }) => id)).toEqual([producer.brief.id])
      expect(inherited.artifacts[0].source).toBe('accepted_parent')
      expect(inherited.references).toHaveLength(1)

      const imported = createAsset(store, {
        projectId: project.id, name: 'imported-explicit.md', content: 'imported explicit material'
      })
      const importedChild = store.createTask({
        projectId: project.id,
        title: '显式导入素材',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: { ...genericDocumentExecution([]), inputArtifactIds: [imported.id] }
      })
      const withImported = loadArtifactInputs(store, importedChild, importedChild.execution!)
      expect(withImported.artifacts[0]).toMatchObject({ id: imported.id, source: 'imported_asset' })
      expect(withImported.references[0]).toMatchObject({
        id: imported.id, source: 'imported_asset', status: 'included', delivery: 'sent'
      })

      const rejected = store.createTask({
        projectId: project.id,
        title: '拒绝草稿',
        taskType: 'general',
        agentRole: 'coordinator',
        execution: { ...genericDocumentExecution([]), inputArtifactIds: [producer.optional.id] }
      })
      expect(() => loadArtifactInputs(store, rejected, rejected.execution!)).toThrow(ArtifactInputError)
      try {
        loadArtifactInputs(store, rejected, rejected.execution!)
      } catch (error) {
        expect(error).toMatchObject({ code: 'INPUT_NOT_ACCEPTED' })
      }
    } finally {
      store.close()
    }
  })

  it('preflights inference limits but allows workspace chunked reads of a >64 KiB document', async () => {
    const { store, project } = setup()
    try {
      const importedIds: string[] = []
      for (let index = 0; index < 13; index++) {
        importedIds.push(createAsset(store, {
          projectId: project.id, name: `small-${index}.md`, content: `small input ${index}`
        }).id)
      }
      const task = store.createTask({
        projectId: project.id, title: '数量上限', agentRole: 'coordinator', execution: genericDocumentExecution()
      })
      const tooMany: TaskExecution = { ...task.execution!, inputArtifactIds: importedIds }
      const preflight = preflightArtifactInputs(store, { projectId: project.id }, tooMany)
      expect(preflight.issues).toContainEqual(expect.objectContaining({
        code: 'INPUT_LIMIT_EXCEEDED',
        remediation: expect.stringContaining('缩小选择')
      }))
      expect(() => loadArtifactInputs(store, task, tooMany)).toThrow(/INPUT_LIMIT_EXCEEDED/)
      const one: TaskExecution = { ...task.execution!, inputArtifactIds: [importedIds[0]] }
      expect(preflightArtifactInputs(store, { projectId: project.id }, one).issues).toEqual([])
      expect(loadArtifactInputs(store, task, one).artifacts.map(({ id }) => id)).toEqual([importedIds[0]])

      const largeContent = 'A'.repeat(70_000)
      const large = createAsset(store, { projectId: project.id, name: 'large.md', content: largeContent })
      const inference: TaskExecution = { ...task.execution!, inputArtifactIds: [large.id] }
      expect(preflightArtifactInputs(store, { projectId: project.id }, inference).issues)
        .toContainEqual(expect.objectContaining({ code: 'INPUT_LIMIT_EXCEEDED' }))
      expect(() => loadArtifactInputs(store, task, inference)).toThrow(/INPUT_LIMIT_EXCEEDED/)

      const workspace: TaskExecution = {
        ...task.execution!, runtimeMode: 'workspace', inputArtifactIds: [large.id]
      }
      expect(preflightArtifactInputs(store, { projectId: project.id }, workspace).issues).toEqual([])
      const loaded = loadArtifactInputs(store, task, workspace)
      expect(loaded.artifacts).toEqual([])
      expect(loaded.references[0]).toMatchObject({
        id: large.id, status: 'indexed', delivery: 'indexed', contentHash: large.sha256,
        byteLength: largeContent.length, source: 'imported_asset'
      })
      expect(loaded.references[0]).not.toHaveProperty('sentHash')

      const first = loaded.readChunk(large.id, 0, 16_384)
      expect(first).toMatchObject({
        offset: 0, size: 16_384, nextOffset: 16_384, totalBytes: 70_000,
        eof: false, sha256: large.sha256, content: 'A'.repeat(16_384)
      })
      expect(first.chunkSha256).toBe(createHash('sha256').update(first.content).digest('hex'))
      const second = loaded.readChunk(large.id, first.nextOffset, 50_000)
      expect(second.offset).toBe(16_384)
      expect(second.size).toBe(32_768)
      expect(second.eof).toBe(false)
      expect(second.content).toHaveLength(32_768)
      const third = loaded.readChunk(large.id, second.nextOffset, 50_000)
      expect(third.offset).toBe(49_152)
      expect(third.size).toBe(20_848)
      expect(third.eof).toBe(true)
      expect(third.content).toHaveLength(20_848)
      expect(() => loaded.readChunk(large.id, 70_001, 10)).toThrow(/超出/)
      const asyncFirst = await loaded.readChunkAsync(large.id, 0, 16_384)
      expect(asyncFirst).toEqual(first)
      const asyncTail = await loaded.readChunkAsync(large.id, third.offset, 50_000)
      expect(asyncTail).toEqual(third)
      await expect(loaded.readChunkAsync(large.id, 70_001, 10)).rejects.toThrow(/超出/)

      const ranges: WorkspaceInputReadRange[] = [
        { offset: first.offset, size: first.size, sha256: first.sha256, chunkSha256: first.chunkSha256 },
        { offset: second.offset, size: second.size, sha256: second.sha256, chunkSha256: second.chunkSha256 },
        { offset: third.offset, size: third.size, sha256: third.sha256, chunkSha256: third.chunkSha256 }
      ]
      const trace = withWorkspaceReadRanges(loaded.references, new Map([[large.id, ranges]]))
      expect(trace[0]).toMatchObject({
        delivery: 'read', status: 'included', readBytes: 70_000, readComplete: true
      })
      expect(trace[0].readRanges).toHaveLength(3)

      loaded.assertCurrent()
      writeFileSync(large.filePath, `${largeContent}tampered`, 'utf-8')
      expect(() => loaded.assertCurrent()).toThrow(/在运行期间发生变化/)
      expect(() => loaded.readChunk(large.id, 0, 10)).toThrow(/在运行期间发生变化/)
      await expect(loaded.readChunkAsync(large.id, 0, 10)).rejects.toThrow(/在运行期间发生变化/)
    } finally {
      store.close()
    }
  })
})


describe('D5-A1 multi-parent compatibility', () => {
  it('does not interpret the fail-closed parent sentinel as an implicit input', () => {
    const { store, project } = setup()
    try {
      const producer = createMultiOutputProducer(store, project.id)
      const second = store.createTask({
        projectId: project.id,
        title: '第二上游',
        agentRole: 'coordinator',
        execution: genericDocumentExecution()
      })
      markTaskDone(store, second.id)
      const child = store.createTask({
        projectId: project.id,
        title: '多前置下游未声明输入端口',
        agentRole: 'coordinator',
        dependsOnTaskIds: [producer.task.id, second.id],
        execution: genericDocumentExecution([])
      })
      expect(child.parentTaskId).toBe(child.id)
      const loaded = loadArtifactInputs(store, child, child.execution!)
      expect(loaded.artifacts).toEqual([])
      expect(loaded.references).toEqual([])
    } finally {
      store.close()
    }
  })
})
