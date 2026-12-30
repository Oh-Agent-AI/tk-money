import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { assembleArticlePackage } from '../acceptance/assemble-article-package'
import { assembleContentPackage } from '../acceptance/assemble-content-package'
import { parseContentPackage, readContentPackage } from '../acceptance/content-package'
import { AdeStore } from '../db/store'

const evidenceHash = createHash('sha256').update('synthetic-source').digest('hex')

function articleInput(taskId: string, body: string) {
  return {
    taskId,
    title: '海外家庭顾问测试稿',
    summary: '合成摘要，仅用于本地验收。',
    bodyMarkdown: body,
    categoryKey: 'family-advisor',
    tags: ['wanlilin'],
    locale: 'zh-CN',
    jurisdictions: ['US'],
    sources: [{
      sourceId: 'src-1',
      canonicalUrl: 'https://example.com/public-source',
      retrievedAt: '2026-12-30T00:00:00.000Z',
      evidenceHash,
      permission: 'public_authorized' as const
    }],
    attribution: { authorId: 'editorial', editorialDisclosure: '合成测试稿，非真实用户署名。' }
  }
}

describe('A1 article candidate review', () => {
  it('keeps schemaVersion 1 packages readable and versions articles independently', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ade-a1-'))
    const store = new AdeStore(':memory:')
    try {
      const projectId = store.createProject({ name: '文章试点', category: '社区' }).id
      const account = store.createAccountTrack({
        projectId, name: 'Discourse 站', platform: 'discourse', accountKind: 'discourse_site', stage: 'warmup'
      })
      const content = store.createTask({
        projectId, title: '文章', taskType: 'general', agentRole: 'coordinator', accountTrackId: account.id
      })
      const legacy = await assembleContentPackage(store, dir, {
        taskId: content.id, type: 'text', body: '旧文本包仍应可读', assetIds: []
      })
      expect(readContentPackage(legacy).schemaVersion).toBe(1)
      expect(parseContentPackage(JSON.stringify(readContentPackage(legacy))).schemaVersion).toBe(1)

      const first = await assembleArticlePackage(store, dir, articleInput(content.id, '第一版正文'))
      expect(readContentPackage(first)).toMatchObject({ schemaVersion: 2, type: 'article', bodyMarkdown: '第一版正文' })
      expect(() => store.reviewTask({ taskId: content.id, decision: 'approve', actor: 'bot' })).toThrow(/用户/)
      expect(store.reviewTask({ taskId: content.id, decision: 'approve', actor: 'user' }).status).toBe('done')

      const publish = store.createTask({
        projectId, title: '发布', taskType: 'publish', agentRole: 'channel_discourse',
        parentTaskId: content.id, accountTrackId: account.id
      })
      store.updateTask({ taskId: publish.id, targetArtifactId: first.id })
      const approval = store.requestPublishApproval(publish.id)
      store.resolveApproval(approval.id, 'approved', undefined, 'user')
      expect(() => store.resolveApproval(approval.id, 'approved', undefined, 'bot')).toThrow(/已裁决|用户/)

      store.db.prepare(`UPDATE tasks SET status = 'todo', completed_at = NULL WHERE id = ?`).run(content.id)
      const second = await assembleArticlePackage(store, dir, articleInput(content.id, '第二版正文，旧批准应失效'))
      expect(second.versionNo).toBeGreaterThan(first.versionNo)
      const stale = store.getApproval(approval.id)
      expect(stale?.status).toBe('invalidated')
      expect(() => store.resolveApproval(approval.id, 'approved')).toThrow(/失效/)
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects unknown source permission and unauthorized publish approval', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ade-a1-perm-'))
    const store = new AdeStore(':memory:')
    try {
      const projectId = store.createProject({ name: '文章权限', category: '社区' }).id
      const account = store.createAccountTrack({
        projectId, name: 'Discourse 站', platform: 'discourse', accountKind: 'discourse_site', stage: 'warmup'
      })
      const content = store.createTask({
        projectId, title: '文章', taskType: 'general', agentRole: 'coordinator', accountTrackId: account.id
      })
      await expect(assembleArticlePackage(store, dir, {
        ...articleInput(content.id, '正文'),
        sources: [{ ...articleInput(content.id, '正文').sources[0], permission: 'unknown' }]
      })).rejects.toThrow(/许可未知/)

      const asset = await assembleArticlePackage(store, dir, articleInput(content.id, '可审正文'))
      store.reviewTask({ taskId: content.id, decision: 'approve' })
      const publish = store.createTask({
        projectId, title: '发布', taskType: 'publish', agentRole: 'channel_discourse',
        parentTaskId: content.id, accountTrackId: account.id
      })
      store.updateTask({ taskId: publish.id, targetArtifactId: asset.id })
      const approval = store.requestPublishApproval(publish.id)
      expect(() => store.resolveApproval(approval.id, 'approved', undefined, 'member')).toThrow(/用户/)
      expect(store.getApproval(approval.id)?.status).toBe('pending')
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('blocks article acceptance while a required independent review is outstanding', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ade-a1-d5-'))
    const store = new AdeStore(':memory:')
    try {
      const projectId = store.createProject({ name: '文章质检', category: '社区' }).id
      const content = store.createTask({
        projectId, title: '文章', taskType: 'general', agentRole: 'coordinator'
      })
      store.createTask({
        projectId, title: '独立审稿', taskType: 'general', agentRole: 'compliance',
        reviewTarget: {
          targetTaskId: content.id,
          required: true,
          independentReviewer: true,
          checkDefinitionId: 'article-quality-v1',
          checkIds: ['sources', 'originality']
        }
      })
      await assembleArticlePackage(store, dir, articleInput(content.id, '待独立审稿的正文'))
      expect(() => store.reviewTask({ taskId: content.id, decision: 'approve', actor: 'user' })).toThrow(/质检|QUALITY|独立|REVIEW/)
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
