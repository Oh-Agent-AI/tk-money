import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { assembleContentPackage } from '../acceptance/assemble-content-package'
import { buildTextContentPackage, packageMedia, readContentPackage } from '../acceptance/content-package'
import { AdeStore } from '../db/store'
import { genericDocumentExecution } from '../../shared/execution'

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'ade-content-package-'))
  const store = new AdeStore(':memory:')
  const projectId = store.createProject({ name: '试点', category: '推广' }).id
  const taskId = store.createTask({ projectId, title: '内容试点', taskType: 'general', agentRole: 'coordinator' }).id
  return { dir, store, projectId, taskId, close: () => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  } }
}

function sha(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

// 1x1 GIF, decoded using actual FFmpeg.
const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')

describe('CORE-04 managed content packages', () => {
  it('requires a human, preserves ordered image versions and rechecks the bytes on review', async () => {
    const f = fixture()
    try {
      const images = ['first.gif', 'second.gif'].map((name) => {
        const filePath = join(f.dir, name)
        writeFileSync(filePath, gif)
        return f.store.createAsset({
          projectId: f.projectId, kind: 'product_image', filePath, sha256: sha(filePath)
        })
      })
      const input = {
        taskId: f.taskId, type: 'image_post', body: '这是一条图文', assetIds: images.map((image) => image.id).reverse()
      }
      const first = await assembleContentPackage(f.store, f.dir, input)
      const newer = await assembleContentPackage(f.store, f.dir, { ...input, body: '第二版图文' })
      expect(newer.versionNo).toBe(first.versionNo + 1)
      expect(packageMedia(readContentPackage(newer)).map((item) => item.assetId)).toEqual(input.assetIds)
      expect(readContentPackage(newer).contentHash).not.toBe(readContentPackage(first).contentHash)
      expect(() => f.store.updateTaskStatus(f.taskId, 'done')).toThrow(/人工验收/)
      expect(() => f.store.reviewTask({ taskId: f.taskId, decision: 'approve', actor: 'bot' })).toThrow(/用户/)
      writeFileSync(images[0].filePath, 'different')
      expect(() => f.store.reviewTask({ taskId: f.taskId, decision: 'approve' })).toThrow(/哈希/)
      writeFileSync(images[0].filePath, gif)
      expect(f.store.reviewTask({ taskId: f.taskId, decision: 'approve' }).status).toBe('done')
    } finally {
      f.close()
    }
  })

  it('rejects cross-project, fake image and a non-HTTP link without registering a package', async () => {
    const f = fixture()
    try {
      const foreign = f.store.createProject({ name: '其他', category: '推广' })
      const filePath = join(f.dir, 'fake.png')
      writeFileSync(filePath, 'not an image')
      const fake = f.store.createAsset({ projectId: f.projectId, kind: 'image', filePath, sha256: sha(filePath) })
      const other = f.store.createAsset({ projectId: foreign.id, kind: 'image', filePath, sha256: sha(filePath) })
      const input = { taskId: f.taskId, type: 'image_post', body: '图文', assetIds: [] as string[] }
      await expect(assembleContentPackage(f.store, f.dir, { ...input, assetIds: [other.id] })).rejects.toThrow(/当前项目/)
      await expect(assembleContentPackage(f.store, f.dir, { ...input, assetIds: [fake.id] })).rejects.toThrow()
      await expect(assembleContentPackage(f.store, f.dir, { ...input, type: 'text', destinationUrl: 'file:///tmp/page' })).rejects.toThrow()
      expect(f.store.listTaskArtifacts(f.taskId)).toEqual([])
      expect(f.store.getTask(f.taskId)?.status).toBe('todo')
    } finally {
      f.close()
    }
  })

  it('checks short-video properties and rejects black-only media', async () => {
    const f = fixture()
    try {
      const videos = ['red', 'black'].map((color) => {
        const filePath = join(f.dir, color + '.mp4')
        execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=' + color + ':s=64x48:d=1',
          '-threads', '1', '-c:v', 'mpeg4', filePath])
        return f.store.createAsset({
          projectId: f.projectId, filePath, sha256: sha(filePath), kind: 'generated_video',
          durationMs: 1000, verificationStatus: 'verified'
        })
      })
      const input = {
        taskId: f.taskId, type: 'short_video', body: '', assetIds: [videos[0].id],
        videoRequirements: { width: 64, height: 48, minDurationMs: 900, maxDurationMs: 1100 }
      }
      await expect(assembleContentPackage(f.store, f.dir, { ...input, assetIds: [videos[1].id] })).rejects.toThrow(/全黑/)
      await expect(assembleContentPackage(f.store, f.dir, {
        ...input, videoRequirements: { ...input.videoRequirements, width: 65 }
      })).rejects.toThrow(/分辨率/)
      await expect(assembleContentPackage(f.store, f.dir, input)).resolves.toMatchObject({ kind: 'content_package' })
      expect(f.store.reviewTask({ taskId: f.taskId, decision: 'approve' }).status).toBe('done')
    } finally {
      f.close()
    }
  })

  it('rejects a manual content package that would replace a required structured delivery', async () => {
    const f = fixture()
    try {
      const execution = {
        ...genericDocumentExecution([]),
        expectedOutputs: [{
          key: 'metrics', kind: 'structured_data' as const, required: true, acceptanceCriteria: []
        }]
      }
      const task = f.store.createTask({
        projectId: f.projectId, title: '结构化交付', taskType: 'general',
        agentRole: 'coordinator', execution
      })
      await expect(assembleContentPackage(f.store, f.dir, {
        taskId: task.id, type: 'text', body: '不能替代结构化数据', assetIds: []
      })).rejects.toThrow(/结构化/)
      expect(f.store.listTaskArtifacts(task.id)).toEqual([])
    } finally {
      f.close()
    }
  })

  it('rejects an oversized text content package before it is written', () => {
    expect(() => buildTextContentPackage('超长', 'x'.repeat(1024 * 1024))).toThrow(/1 MiB/)
  })

  it('rejects black video even when a longer audio track stretches the container duration', async () => {
    const f = fixture()
    try {
      const videoPath = join(f.dir, 'black.mp4')
      const audioPath = join(f.dir, 'silence.m4a')
      const muxedPath = join(f.dir, 'black-with-audio.mp4')
      execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=64x48:d=1',
        '-threads', '1', '-c:v', 'mpeg4', videoPath])
      execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo',
        '-t', '5', '-c:a', 'aac', audioPath])
      execFileSync('ffmpeg', ['-v', 'error', '-i', videoPath, '-i', audioPath, '-c', 'copy', muxedPath])
      const video = f.store.createAsset({
        projectId: f.projectId, filePath: muxedPath, sha256: sha(muxedPath),
        kind: 'generated_video', durationMs: 5000, verificationStatus: 'verified'
      })
      await expect(assembleContentPackage(f.store, f.dir, {
        taskId: f.taskId, type: 'short_video', body: '', assetIds: [video.id],
        videoRequirements: { width: 64, height: 48, minDurationMs: 900, maxDurationMs: 1100 }
      })).rejects.toThrow(/全黑/)
    } finally {
      f.close()
    }
  })
})
