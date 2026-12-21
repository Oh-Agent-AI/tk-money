import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { assembleContentPackage } from '../acceptance/assemble-content-package'
import { bindUpstreamArtifact } from '../bot/task-selection'
import { AdeStore } from '../db/store'
import { runTaskExecutor } from '../executor/task-executor'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'ade-core-05-'))
  const store = new AdeStore(':memory:')
  const projectId = store.createProject({ name: '发布试点', category: '推广' }).id
  const account = store.createAccountTrack({
    projectId, name: '运营号', platform: 'x', accountKind: 'x_profile', stage: 'warmup'
  })
  const content = store.createTask({
    projectId, title: '内容', taskType: 'general', agentRole: 'coordinator', accountTrackId: account.id
  })
  const publish = store.createTask({
    projectId, title: '发布', taskType: 'publish', agentRole: 'channel_x',
    parentTaskId: content.id, accountTrackId: account.id
  })
  async function version(body: string, destinationUrl = 'https://example.com/product') {
    const asset = await assembleContentPackage(store, dir, {
      taskId: content.id, type: 'text', body, assetIds: [], destinationUrl, hashtags: ['#发布']
    })
    store.updateTask({ taskId: publish.id, targetArtifactId: asset.id })
    return asset
  }

  return { store, account, projectId, content, publish, version, close: () => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  } }
}

describe('CORE-05 manual publishing', () => {
  it('requires accepted text and records the matching version, evidence and actual time without an MP4', async () => {
    const f = setup()
    try {
      const asset = await f.version('这是一条待发布的介绍。')
      expect(() => f.store.requestPublishApproval(f.publish.id)).toThrow(/已人工验收/)
      f.store.reviewTask({ taskId: f.content.id, decision: 'approve' })
      const approval = f.store.requestPublishApproval(f.publish.id)
      expect(JSON.parse(approval.payloadJson!)).toMatchObject({
        platform: 'x',
        packageBinding: {
          version: asset.versionNo, fileHash: asset.sha256, body: '这是一条待发布的介绍。',
          destinationUrl: 'https://example.com/product', hashtags: ['#发布']
        }
      })
      const approved = f.store.resolveApproval(approval.id, 'approved')
      expect(f.store.getTask(f.publish.id)?.status).toBe('needs_you')
      expect(f.store.listPublishRecords(f.projectId)).toEqual([])

      const input = {
        taskId: f.publish.id, accountTrackId: f.account.id, artifactId: asset.id,
        platformContentId: '123456', publishedUrl: 'https://x.com/account/status/123456',
        publishedAt: approved.resolvedAt!, evidenceRef: '平台导出记录 #123456', registeredBy: '运营员'
      }
      expect(() => f.store.registerPublish({ ...input, evidenceRef: '' })).toThrow(/证据/)
      expect(() => f.store.registerPublish({ ...input, publishedUrl: 'https://youtube.com/shorts/123456' })).toThrow(/目标平台/)
      expect(() => f.store.registerPublish({ ...input, publishedAt: '2000-01-01T00:00:00Z' })).toThrow(/审批通过后/)
      const first = f.store.registerPublish(input)
      expect(first.record).toMatchObject({
        source: 'manual_registration', artifactId: asset.id, publishedAt: approved.resolvedAt,
        manualReceipt: {
          approvalId: approval.id, artifactVersion: asset.versionNo, evidenceRef: input.evidenceRef,
          contentHash: JSON.parse(approval.payloadJson!).packageBinding.contentHash
        }
      })
      expect(f.store.getTask(f.publish.id)?.status).toBe('done')
      expect(f.store.registerPublish(input)).toMatchObject({ record: { id: first.record.id }, deduplicated: true })
      const other = f.store.createTask({
        projectId: f.projectId, title: '另一发布任务', taskType: 'publish',
        agentRole: 'channel_x', accountTrackId: f.account.id
      })
      expect(() => f.store.registerPublish({ ...input, taskId: other.id })).toThrow(/其他任务/)
      expect(f.store.listPublishRecords(f.projectId)).toHaveLength(1)
    } finally {
      f.close()
    }
  })

  it('blocks edited files, withdrawn approvals, paused accounts and old accepted versions', async () => {
    const f = setup()
    try {
      const first = await f.version('第一版')
      f.store.reviewTask({ taskId: f.content.id, decision: 'approve' })
      const pending = f.store.requestPublishApproval(f.publish.id)
      const bytes = readFileSync(first.filePath)
      writeFileSync(first.filePath, bytes.toString().replace('第一版', '被改动'))
      expect(() => f.store.resolveApproval(pending.id, 'approved')).toThrow(/哈希/)
      writeFileSync(first.filePath, bytes)
      f.store.resolveApproval(pending.id, 'approved')
      expect(f.store.resolveApproval(pending.id, 'invalidated').status).toBe('invalidated')
      const secondApproval = f.store.requestPublishApproval(f.publish.id)
      f.store.resolveApproval(secondApproval.id, 'approved')
      f.store.updateAccountStage(f.account.id, 'paused')
      expect(f.store.getApproval(secondApproval.id)?.status).toBe('invalidated')
      expect(() => f.store.requestPublishApproval(f.publish.id)).toThrow(/canPublish/)
      f.store.updateAccountStage(f.account.id, 'warmup')
      const thirdApproval = f.store.requestPublishApproval(f.publish.id)
      f.store.resolveApproval(thirdApproval.id, 'approved')
      f.store.transitionTask({ taskId: f.content.id, toStatus: 'todo' })
      expect(f.store.getApproval(thirdApproval.id)?.status).toBe('invalidated')
      const second = await f.version('第二版', 'https://example.com/changed')
      f.store.reviewTask({ taskId: f.content.id, decision: 'approve' })
      f.store.updateTask({ taskId: f.publish.id, targetArtifactId: first.id })
      expect(() => f.store.requestPublishApproval(f.publish.id)).toThrow(/已人工验收/)
      f.store.updateTask({ taskId: f.publish.id, targetArtifactId: second.id, publishCopy: '审批时另写正文' })
      expect(() => f.store.requestPublishApproval(f.publish.id)).toThrow(/不一致/)
    } finally {
      f.close()
    }
  })

  it('requires a fresh approval before registering again after a completed publish task is reopened', async () => {
    const f = setup()
    try {
      const asset = await f.version('可再次发布的版本')
      f.store.reviewTask({ taskId: f.content.id, decision: 'approve' })
      const firstApproval = f.store.requestPublishApproval(f.publish.id)
      const approvedFirst = f.store.resolveApproval(firstApproval.id, 'approved')
      const base = {
        taskId: f.publish.id, accountTrackId: f.account.id, artifactId: asset.id,
        publishedAt: approvedFirst.resolvedAt!
      }
      const first = f.store.registerPublish({
        ...base, platformContentId: '111111', publishedUrl: 'https://x.com/account/status/111111',
        evidenceRef: 'first-publish'
      })
      f.store.transitionTask({ taskId: f.publish.id, toStatus: 'todo' })
      f.store.transitionTask({
        taskId: f.publish.id, toStatus: 'needs_you', reason: '重新打开任务，等待新的发布审批'
      })
      expect(() => f.store.registerPublish({
        ...base, platformContentId: '222222', publishedUrl: 'https://x.com/account/status/222222',
        evidenceRef: 'second-publish'
      })).toThrow(/审批/)
      const secondApproval = f.store.requestPublishApproval(f.publish.id)
      const approvedSecond = f.store.resolveApproval(secondApproval.id, 'approved')
      const second = f.store.registerPublish({
        taskId: f.publish.id, accountTrackId: f.account.id, artifactId: asset.id,
        platformContentId: '222222', publishedUrl: 'https://x.com/account/status/222222',
        publishedAt: approvedSecond.resolvedAt!, evidenceRef: 'second-publish'
      })
      expect(second.record.id).not.toBe(first.record.id)
      expect(f.store.listPublishRecords(f.projectId)).toHaveLength(2)
    } finally {
      f.close()
    }
  })

  it('binds the accepted content package through the real compliance executor for publish approval', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ade-core-05-real-compliance-'))
    const store = new AdeStore(':memory:')
    try {
      const projectId = store.createProject({ name: '真实合规内容包链', category: '推广' }).id
      const account = store.createAccountTrack({
        projectId, name: '运营号', platform: 'x', accountKind: 'x_profile', stage: 'warmup'
      })
      const content = store.createTask({
        projectId, title: '内容', taskType: 'general', agentRole: 'coordinator', accountTrackId: account.id
      })
      const asset = await assembleContentPackage(store, dir, {
        taskId: content.id, type: 'text', body: '经过合规复核的内容包', assetIds: []
      })
      store.reviewTask({ taskId: content.id, decision: 'approve' })
      const compliance = store.createTask({
        projectId, title: '合规复核', taskType: 'compliance', agentRole: 'compliance',
        parentTaskId: content.id, accountTrackId: account.id
      })
      store.setRuntimeBinding({ agentRole: 'compliance', runtimeId: 'local_builtin', projectId })
      const executed = await runTaskExecutor({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: dir,
        taskId: compliance.id
      })
      expect(executed.run.status, executed.run.errorMessage ?? undefined).toBe('succeeded')
      expect(executed.task.status).toBe('review')
      expect(store.getTask(compliance.id)?.targetArtifactId).toBe(asset.id)

      store.reviewTask({
        taskId: compliance.id, decision: 'approve', actor: 'user', feedback: '合规复核通过'
      })
      expect(store.getTask(compliance.id)?.status).toBe('done')
      const publish = store.createTask({
        projectId, title: '发布', taskType: 'publish', agentRole: 'channel_x',
        parentTaskId: compliance.id, accountTrackId: account.id
      })
      bindUpstreamArtifact(store, store.getTask(publish.id)!)
      expect(store.getTask(publish.id)?.targetArtifactId).toBe(asset.id)
      const approval = store.requestPublishApproval(publish.id)
      expect(approval.artifactId).toBe(asset.id)
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('accepts an accepted content package behind an intermediate compliance task', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ade-core-05-chain-'))
    const store = new AdeStore(':memory:')
    try {
      const projectId = store.createProject({ name: '标准计划链', category: '推广' }).id
      const account = store.createAccountTrack({
        projectId, name: '运营号', platform: 'x', accountKind: 'x_profile', stage: 'warmup'
      })
      const content = store.createTask({
        projectId, title: '内容', taskType: 'general', agentRole: 'creative', accountTrackId: account.id
      })
      const compliance = store.createTask({
        projectId, title: '合规复核', taskType: 'compliance', agentRole: 'compliance',
        parentTaskId: content.id, accountTrackId: account.id
      })
      const publish = store.createTask({
        projectId, title: '发布', taskType: 'publish', agentRole: 'channel_x',
        parentTaskId: compliance.id, accountTrackId: account.id
      })
      const asset = await assembleContentPackage(store, dir, {
        taskId: content.id, type: 'text', body: '标准链内容', assetIds: []
      })
      store.reviewTask({ taskId: content.id, decision: 'approve' })
      store.updateTask({ taskId: compliance.id, targetArtifactId: asset.id })
      store.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(compliance.id)
      bindUpstreamArtifact(store, store.getTask(publish.id)!)
      expect(store.getTask(publish.id)?.targetArtifactId).toBe(asset.id)
      const approval = store.requestPublishApproval(publish.id)
      expect(approval.artifactId).toBe(asset.id)
      expect(JSON.parse(approval.payloadJson!)).toMatchObject({
        packageBinding: { body: '标准链内容', version: asset.versionNo }
      })
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
