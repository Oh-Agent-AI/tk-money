/**
 * V1.5-02 AT43 — 交付检查与签收绑定候选版本。
 *
 * 只驱动宿主的两条签收入口（transitionTask 直接完成 / reviewTask 人工验收），不起真实执行器：
 * - 检查失败的候选不能直接完成（Gate A）、不能提交验收（Gate B）、不能被人工签收（Gate C）；
 * - 返工产生通过检查的新候选并重新绑定后，验收路径按当前候选重新核验并放行；
 * - 验收退回记录被退回的候选版本。
 */
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AdeStore } from '../db/store'

let tempDir: string
let store: AdeStore

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'tk-money-v15-02-at43-'))
  store = new AdeStore(':memory:')
})

afterEach(() => {
  store.close()
  rmSync(tempDir, { recursive: true, force: true })
})

function sha256Of(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function writeArtifactFile(fileName: string, content = 'video-bytes-v1'): string {
  const filePath = join(tempDir, fileName)
  writeFileSync(filePath, content, 'utf-8')
  return filePath
}

interface CreatedProject {
  projectId: string
}

function createContentProject(): CreatedProject {
  const project = store.createProject({ name: 'V1.5-02 交付检查', category: 'SaaS' })
  return { projectId: project.id }
}

describe('V1.5-02 AT43 检查失败不能签收，只有通过检查的版本能提交验收', () => {
  it('检查失败后拖到完成被拒绝，返工出通过检查的新候选后才能签收', () => {
    const { projectId } = createContentProject()
    const task = store.createTask({
      projectId,
      taskType: 'content',
      title: '制作露营地成片',
      agentRole: 'creative'
    })
    store.transitionTask({ taskId: task.id, toStatus: 'running' })

    // 候选 v1 通过技术核验后提交验收（审批先落在 v1 上）
    const v1File = writeArtifactFile('camp_v1.mp4', 'camp-video-v1')
    const v1 = store.createAsset({
      projectId,
      taskId: task.id,
      versionNo: store.getNextAssetVersion(task.id),
      kind: 'generated_video',
      filePath: v1File,
      sha256: sha256Of(v1File),
      verificationStatus: 'verified',
      durationMs: 15_000
    })
    store.updateTask({ taskId: task.id, targetArtifactId: v1.id, actor: 'creative' })
    store.transitionTask({ taskId: task.id, toStatus: 'review', actor: 'creative' })

    // 检查随后失败（探测结论 unplayable）：未决失败不能被任何路径放行
    store.updateAssetVerificationStatus(v1.id, 'unplayable')

    // 第一次拒绝：检查失败后拖到完成（直接完成路径）
    expect(() =>
      store.transitionTask({ taskId: task.id, toStatus: 'done', actor: 'user' })
    ).toThrow(/检查未通过/)
    // 第二次拒绝：用旧审批（仍停留在 v1 的验收状态）签收失败候选（人工验收路径）
    expect(() =>
      store.reviewTask({ taskId: task.id, decision: 'approve', feedback: '直接签收' })
    ).toThrow(/检查未通过/)
    expect(task.status === 'review' || store.getTask(task.id)!.status === 'review').toBe(true)

    const blockedLogs = store.listAuditLogs(projectId, 50, task.id)
    expect(blockedLogs.some((log) => log.action === 'task.transition_blocked')).toBe(true)
    expect(blockedLogs.some((log) => log.action === 'task.review_blocked')).toBe(true)

    // 返工产出 v2 并通过检查，重新绑定当前候选后验收路径按新候选重新核验放行
    const v2File = writeArtifactFile('camp_v2.mp4', 'camp-video-v2')
    const v2 = store.createAsset({
      projectId,
      taskId: task.id,
      versionNo: store.getNextAssetVersion(task.id),
      kind: 'generated_video',
      filePath: v2File,
      sha256: sha256Of(v2File),
      verificationStatus: 'verified',
      durationMs: 16_000
    })
    store.updateTask({ taskId: task.id, targetArtifactId: v2.id, actor: 'creative' })
    const done = store.reviewTask({
      taskId: task.id,
      decision: 'approve',
      feedback: '返工版本画面与节奏达标'
    })
    expect(done.status).toBe('done')
    expect(done.targetArtifactId).toBe(v2.id)
  })

  it('检查失败的候选不能提交验收，通过检查的版本才能提交', () => {
    const { projectId } = createContentProject()
    const task = store.createTask({
      projectId,
      taskType: 'content',
      title: '撰写试玩节选脚本',
      agentRole: 'creative'
    })
    store.transitionTask({ taskId: task.id, toStatus: 'running' })

    const failedFile = writeArtifactFile('script_v1.mp4', 'broken-video')
    const failed = store.createAsset({
      projectId,
      taskId: task.id,
      versionNo: store.getNextAssetVersion(task.id),
      kind: 'generated_video',
      filePath: failedFile,
      sha256: sha256Of(failedFile),
      verificationStatus: 'unplayable'
    })
    store.updateTask({ taskId: task.id, targetArtifactId: failed.id, actor: 'creative' })

    expect(() =>
      store.transitionTask({ taskId: task.id, toStatus: 'review', actor: 'creative' })
    ).toThrow(/检查未通过/)
    expect(store.getTask(task.id)!.status).toBe('running')

    // 返工后的新候选通过检查：可以提交验收
    const goodFile = writeArtifactFile('script_v2.mp4', 'good-video')
    const good = store.createAsset({
      projectId,
      taskId: task.id,
      versionNo: store.getNextAssetVersion(task.id),
      kind: 'generated_video',
      filePath: goodFile,
      sha256: sha256Of(goodFile),
      verificationStatus: 'verified',
      durationMs: 12_000
    })
    store.updateTask({ taskId: task.id, targetArtifactId: good.id, actor: 'creative' })
    const submitted = store.transitionTask({ taskId: task.id, toStatus: 'review', actor: 'creative' })
    expect(submitted.status).toBe('review')
  })

  it('检查失败未决（源文件缺失）的通用任务不能直接完成；验收退回记录被退回的候选版本', () => {
    const { projectId } = createContentProject()
    const task = store.createTask({
      projectId,
      taskType: 'general',
      title: '整理投放素材清单',
      agentRole: 'coordinator'
    })
    store.transitionTask({ taskId: task.id, toStatus: 'running' })

    // 源文件登记后删除：missing_source 且当前仍不可读，属于检查失败未决
    const missingFile = writeArtifactFile('list_v1.csv', 'sku,note')
    const asset = store.createAsset({
      projectId,
      taskId: task.id,
      versionNo: store.getNextAssetVersion(task.id),
      kind: 'document',
      filePath: missingFile,
      sha256: sha256Of(missingFile),
      verificationStatus: 'missing_source'
    })
    store.updateTask({ taskId: task.id, targetArtifactId: asset.id, actor: 'coordinator' })
    rmSync(missingFile)

    expect(() =>
      store.transitionTask({ taskId: task.id, toStatus: 'review', actor: 'coordinator' })
    ).toThrow(/检查未通过/)
    expect(() =>
      store.transitionTask({ taskId: task.id, toStatus: 'done', actor: 'user' })
    ).toThrow(/检查未通过/)

    // 源文件恢复可读后，检查失败未决解除，可以提交验收；人工退回时记录被退回的候选版本
    writeArtifactFile('list_v1.csv', 'sku,note')
    store.transitionTask({ taskId: task.id, toStatus: 'review', actor: 'coordinator' })
    const rejected = store.reviewTask({
      taskId: task.id,
      decision: 'reject',
      feedback: '清单缺少账号维度，退回补齐'
    })
    expect(rejected.status).toBe('todo')
    const rejectLog = store
      .listAuditLogs(projectId, 50, task.id)
      .find((log) => log.action === 'task.review_rejected')
    expect(rejectLog).toBeTruthy()
    const after = JSON.parse(String(rejectLog?.afterJson ?? '{}')) as {
      rejectedArtifactId?: string | null
      rejectedArtifactVersionNo?: number | null
    }
    expect(after.rejectedArtifactId).toBe(asset.id)
    expect(after.rejectedArtifactVersionNo).toBe(asset.versionNo)
  })
})
