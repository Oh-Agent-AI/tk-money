/**
 * V1.5-02 AT43 — 交付检查与签收绑定候选版本。
 *
 * 只驱动宿主的两条签收入口（transitionTask 直接完成 / reviewTask 人工验收），不起真实执行器：
 * - 检查失败的候选不能直接完成（Gate A）、不能提交验收（Gate B）、不能被人工签收（Gate C）；
 * - 返工换了候选后，针对旧候选的审批不能签收新候选，即使新候选已通过检查（审批绑定候选版本）；
 * - 由人看过当前候选后验收，宿主对当前候选重新核验并放行；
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
  it('AT43：拖到完成被拒绝；返工换了候选后用旧审批签收再次被拒绝；对当前候选验收才通过', () => {
    const { projectId } = createContentProject()
    const task = store.createTask({
      projectId,
      taskType: 'content',
      title: '制作露营地成片',
      agentRole: 'creative'
    })
    store.transitionTask({ taskId: task.id, toStatus: 'running' })

    // 候选 v1 通过技术核验后提交验收：这次提交（审批）落在 v1 上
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

    // 检查随后失败（探测结论 unplayable）
    store.updateAssetVerificationStatus(v1.id, 'unplayable')

    // 第一次拒绝：检查失败后拖到完成（直接完成路径）
    expect(() =>
      store.transitionTask({ taskId: task.id, toStatus: 'done', actor: 'user' })
    ).toThrow(/检查未通过/)
    // 检查失败的候选也不能被人工签收，哪怕审批针对的就是它
    expect(() =>
      store.reviewTask({ taskId: task.id, decision: 'approve', candidateArtifactId: v1.id })
    ).toThrow(/检查未通过/)
    expect(store.getTask(task.id)!.status).toBe('review')

    // 返工产出 v2 并通过检查，当前候选换成 v2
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

    // 第二次拒绝：用旧审批（针对 v1）签收。v2 已通过检查，拦住它的只可能是审批与候选的绑定
    expect(() =>
      store.reviewTask({
        taskId: task.id,
        decision: 'approve',
        candidateArtifactId: v1.id,
        feedback: '直接签收'
      })
    ).toThrow(/候选版本已变化.*旧审批不能签收/)
    expect(store.getTask(task.id)!.status).toBe('review')
    expect(store.getTask(task.id)!.targetArtifactId).toBe(v2.id)

    const logs = store.listAuditLogs(projectId, 50, task.id)
    expect(logs.some((log) => log.action === 'task.transition_blocked')).toBe(true)
    const blocked = logs.filter((log) => log.action === 'task.review_blocked')
    expect(blocked.some((log) => /检查未通过/.test(String(log.reason ?? '')))).toBe(true)
    const stale = blocked.find((log) => /候选版本已变化/.test(String(log.reason ?? '')))
    expect(stale).toBeTruthy()
    // 两个候选都留在审计里：审批针对的 v1 与任务当前的 v2
    expect(JSON.parse(String(stale?.afterJson ?? '{}'))).toMatchObject({
      approvedCandidateArtifactId: v1.id,
      currentCandidateArtifactId: v2.id
    })

    // 正确版本通过检查、由人看过当前候选后验收：通过
    const done = store.reviewTask({
      taskId: task.id,
      decision: 'approve',
      candidateArtifactId: v2.id,
      feedback: '返工版本画面与节奏达标'
    })
    expect(done.status).toBe('done')
    expect(done.targetArtifactId).toBe(v2.id)
  })

  it('签收请求不带候选时沿用原有核验，带了就必须是当前候选', () => {
    const { projectId } = createContentProject()
    const task = store.createTask({
      projectId,
      taskType: 'content',
      title: '候选绑定边界',
      agentRole: 'creative'
    })
    store.transitionTask({ taskId: task.id, toStatus: 'running' })
    const v1File = writeArtifactFile('bind_v1.mp4', 'bind-video-v1')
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

    // 审批时任务没有绑定候选（null），而任务此刻已绑定：同样是旧审批，拒绝
    expect(() =>
      store.reviewTask({ taskId: task.id, decision: 'approve', candidateArtifactId: null })
    ).toThrow(/候选版本已变化/)
    expect(store.getTask(task.id)!.status).toBe('review')

    // 不带候选的请求（程序化调用、旧客户端）沿用原有核验：对当前候选完整核验后通过
    const done = store.reviewTask({ taskId: task.id, decision: 'approve' })
    expect(done.status).toBe('done')
    expect(done.targetArtifactId).toBe(v1.id)

    // 任务和审批都没有候选（null 对 null）：不做绑定核对
    const bare = store.createTask({
      projectId,
      taskType: 'general',
      title: '没有产物绑定的任务',
      agentRole: 'coordinator'
    })
    store.transitionTask({ taskId: bare.id, toStatus: 'running' })
    store.transitionTask({ taskId: bare.id, toStatus: 'review' })
    expect(
      store.reviewTask({ taskId: bare.id, decision: 'approve', candidateArtifactId: null }).status
    ).toBe('done')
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
      feedback: '清单缺少账号维度，退回补齐',
      candidateArtifactId: store.getTask(task.id)!.targetArtifactId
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
