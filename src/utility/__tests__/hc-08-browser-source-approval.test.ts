import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { IPC_CHANNELS } from '../../shared/ipc'
import { createUtilityRuntime } from '../index'
import {
  browserSourceOriginsAuthorizedFor,
  decideBrowserSourceAuthorization,
  listActiveBrowserSourceAuthorizations,
  listBrowserSourceAuthorizations,
  listBrowserSourceCandidates,
  revokeBrowserSourceAuthorization,
  submitBrowserSourceCandidate
} from '../db/browser-source-authorizations'
import { AdeStore } from '../db/store'

let tempDir: string

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'ade-hc08-approval-'))
})

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true })
})

function setupStore(): { store: AdeStore; projectId: string; otherProjectId: string } {
  const store = new AdeStore(':memory:')
  const project = store.createProject({ name: '候选发现测试', category: 'SaaS' })
  const other = store.createProject({ name: '另一个项目', category: 'SaaS' })
  return { store, projectId: project.id, otherProjectId: other.id }
}

function candidateInput(projectId: string, origins: string[], overrides: Record<string, unknown> = {}) {
  return {
    projectId,
    origins,
    purpose: '核对竞品公开资料',
    requestReason: '搜索发现公开来源，需要 CEO 确认是否允许只读研究',
    requestedByKind: 'model' as const,
    requestedById: 'research-planner',
    ...overrides
  }
}

describe('HC-08 宿主候选发现 API', () => {
  it('标准化 origin、对来源证据做宿主哈希、pending 不授予权限并写审计', () => {
    const { store, projectId } = setupStore()
    try {
      const evidence = '搜索结果：竞品公开定价页，标题 Pricing — Example'
      const result = submitBrowserSourceCandidate(store, {
        projectId,
        origins: [
          'https://www.Example.com/pricing?utm_source=x',
          'https://www.example.com/about',
          'https://www.example.com',
          'https://another.example.org/path'
        ],
        purpose: '核对竞品公开定价',
        requestReason: '阅读公开披露的价格信息',
        requestedByKind: 'worker',
        requestedById: 'research-worker-2',
        evidenceRef: 'search:query-123',
        evidenceText: evidence
      })
      expect(result.created).toBe(true)
      expect(result.candidate).toMatchObject({
        projectId,
        taskId: null,
        origins: ['https://www.example.com', 'https://another.example.org'],
        status: 'pending',
        basis: 'ceo_approval',
        source: 'candidate_discovery',
        requestedBy: 'worker:research-worker-2',
        requestReason: '阅读公开披露的价格信息',
        evidenceRef: 'search:query-123',
        evidenceHash: createHash('sha256').update(evidence, 'utf8').digest('hex'),
        revision: 1,
        decidedBy: null,
        decidedAt: null
      })
      expect(result.candidate!.purpose).toBe('核对竞品公开定价')
      expect(Date.parse(result.candidate!.expiresAt)).toBeGreaterThan(Date.now())
      expect(browserSourceOriginsAuthorizedFor(store, projectId).size).toBe(0)
      expect(listActiveBrowserSourceAuthorizations(store, projectId)).toEqual([])
      expect(listBrowserSourceCandidates(store, projectId)).toHaveLength(1)

      const audit = store.listAuditLogs(projectId, 50)
        .find((entry) => entry.action === 'browser_source.candidate_submitted')
      expect(audit?.decision).toBe('needs_you')
      expect(JSON.parse(audit!.afterJson!)).toMatchObject({
        authorizationId: result.candidate!.id,
        evidenceHash: result.candidate!.evidenceHash,
        requestedByKind: 'worker'
      })
    } finally {
      store.close()
    }
  })

  it('严格校验 origin、用途理由、期限、申请方与同项目工单范围', () => {
    const { store, projectId, otherProjectId } = setupStore()
    try {
      expect(() => submitBrowserSourceCandidate(store, candidateInput(projectId, ['http://127.0.0.1:3000']))).toThrow(/不合法/)
      expect(() => submitBrowserSourceCandidate(store, candidateInput(projectId, ['not-a-url']))).toThrow(/不合法/)
      expect(() => submitBrowserSourceCandidate(store, candidateInput(projectId, []))).toThrow(/候选输入不合法/)
      expect(() => submitBrowserSourceCandidate(store, candidateInput(projectId, ['https://ok.example.com'], { requestReason: '   ' }))).toThrow(/候选输入不合法/)
      expect(() => submitBrowserSourceCandidate(store, candidateInput(projectId, ['https://ok.example.com'], { requestedByKind: 'internet' }))).toThrow(/候选输入不合法/)
      expect(() => submitBrowserSourceCandidate(store, candidateInput(projectId, ['https://ok.example.com'], { expiresAt: '2020-01-01T00:00:00.000Z' }))).toThrow(/到期时间/)
      expect(() => submitBrowserSourceCandidate(store, candidateInput(projectId, ['https://ok.example.com'], { evidenceHash: 'deadbeef' }))).toThrow(/候选输入不合法/)
      const otherTask = store.createTask({
        projectId: otherProjectId, taskType: 'research', agentRole: 'research', title: '别项目的任务'
      })
      expect(() => submitBrowserSourceCandidate(store, candidateInput(projectId, ['https://ok.example.com'], { taskId: otherTask.id }))).toThrow(/任务范围/)
      expect(() => submitBrowserSourceCandidate(store, candidateInput('missing-project', ['https://ok.example.com']))).toThrow(/项目不存在/)
      expect(listBrowserSourceAuthorizations(store, projectId)).toEqual([])
    } finally {
      store.close()
    }
  })

  it('同项目/工单范围内按已有效授权和待审批候选去重，不重复建候选', () => {
    const { store, projectId } = setupStore()
    try {
      const first = submitBrowserSourceCandidate(store, candidateInput(projectId, ['https://dedupe.example.com']))
      expect(first.created).toBe(true)
      const duplicate = submitBrowserSourceCandidate(store, candidateInput(projectId, ['https://dedupe.example.com'], {
        requestReason: '再次提交同样的来源'
      }))
      expect(duplicate.created).toBe(false)
      expect(duplicate.candidate).toBeNull()
      expect(duplicate.skippedOrigins).toEqual(['https://dedupe.example.com'])
      expect(duplicate.existingAuthorizations.map((authorization) => authorization.id))
        .toEqual([first.candidate!.id])
      expect(listBrowserSourceAuthorizations(store, projectId)).toHaveLength(1)

      decideBrowserSourceAuthorization(store, {
        authorizationId: first.candidate!.id,
        projectId,
        decision: 'approve',
        decidedBy: 'ceo'
      })
      const again = submitBrowserSourceCandidate(store, candidateInput(projectId, ['https://dedupe.example.com']))
      expect(again.created).toBe(false)
      expect(again.existingAuthorizations[0].status).toBe('active')
      expect(again.message).toContain('有效授权')

      // 仅对新 origin 建立候选，已被有效授权覆盖的部分跳过。
      const mixed = submitBrowserSourceCandidate(store, candidateInput(projectId, [
        'https://dedupe.example.com',
        'https://fresh.example.com'
      ]))
      expect(mixed.created).toBe(true)
      expect(mixed.candidate!.origins).toEqual(['https://fresh.example.com'])
      expect(mixed.skippedOrigins).toEqual(['https://dedupe.example.com'])
      expect(listBrowserSourceAuthorizations(store, projectId)).toHaveLength(2)
      expect(store.listAuditLogs(projectId, 50)
        .filter((entry) => entry.action === 'browser_source.candidate_submitted')).toHaveLength(2)
    } finally {
      store.close()
    }
  })

  it('CEO 决定受版本保护；拒绝/撤销后不授权，且有效期或状态不对时拒绝决定', () => {
    const { store, projectId } = setupStore()
    try {
      const candidate = submitBrowserSourceCandidate(store, candidateInput(projectId, ['https://decision.example.com'])).candidate!
      expect(() => revokeBrowserSourceAuthorization(store, {
        authorizationId: candidate.id, projectId, revokedBy: 'ceo'
      })).toThrow(/只有有效授权可以撤销/)
      expect(() => decideBrowserSourceAuthorization(store, {
        authorizationId: candidate.id, projectId, decision: 'approve', decidedBy: 'model' as never
      })).toThrow(/只有 CEO 可以决定/)

      const rejected = decideBrowserSourceAuthorization(store, {
        authorizationId: candidate.id,
        projectId,
        decision: 'reject',
        decidedBy: 'ceo',
        expectedRevision: 1,
        note: '来源不相关'
      })
      expect(rejected).toMatchObject({
        status: 'rejected', revision: 2, decidedBy: 'ceo', decisionNote: '来源不相关'
      })
      expect(rejected.decidedAt).toBeTruthy()
      expect(browserSourceOriginsAuthorizedFor(store, projectId).size).toBe(0)
      expect(() => decideBrowserSourceAuthorization(store, {
        authorizationId: candidate.id, projectId, decision: 'approve', decidedBy: 'ceo'
      })).toThrow(/已决定/)

      const next = submitBrowserSourceCandidate(store, candidateInput(projectId, ['https://decision.example.com'])).candidate!
      expect(next.id).not.toBe(candidate.id)
      const approved = decideBrowserSourceAuthorization(store, {
        authorizationId: next.id, projectId, decision: 'approve', decidedBy: 'ceo', expectedRevision: 1
      })
      expect(approved.status).toBe('active')
      expect(approved.revision).toBe(2)
      expect(() => revokeBrowserSourceAuthorization(store, {
        authorizationId: next.id, projectId, revokedBy: 'ceo', expectedRevision: 1
      })).toThrow(/刷新/)
      const revoked = revokeBrowserSourceAuthorization(store, {
        authorizationId: next.id, projectId, revokedBy: 'ceo', reason: 'CEO 收回权限', expectedRevision: 2
      })
      expect(revoked).toMatchObject({
        status: 'revoked', revision: 3, revokedBy: 'ceo', revocationReason: 'CEO 收回权限'
      })
      expect(revoked.revokedAt).toBeTruthy()
      expect(browserSourceOriginsAuthorizedFor(store, projectId).size).toBe(0)
      const actions = store.listAuditLogs(projectId, 100).map((entry) => entry.action)
      expect(actions).toContain('browser_source.authorization_rejected')
      expect(actions).toContain('browser_source.authorization_revoked')
    } finally {
      store.close()
    }
  })
})

describe('HC-08 浏览器来源 IPC handler', () => {
  it('list / submit / approve / reject / revoke 走 utility handler，严格拒绝无效 projectId 与输入', async () => {
    const runtime = createUtilityRuntime({
      dataDir: tempDir,
      dbPath: join(tempDir, 'ade.sqlite'),
      skillsDir: join(tempDir, 'skills')
    })
    let seq = 0
    const call = (method: string, params: unknown) =>
      runtime.handleRequest({ id: String(++seq), method, params })
    try {
      const projectId = runtime.store.createProject({ name: 'IPC 授权项目', category: 'SaaS' }).id
      const otherProjectId = runtime.store.createProject({ name: 'IPC 别的项目', category: 'SaaS' }).id

      const listed = await call(IPC_CHANNELS.BROWSER_SOURCE_AUTHORIZATIONS_LIST, { projectId })
      expect(listed.ok).toBe(true)
      expect(listed.result).toEqual([])
      expect((await call(IPC_CHANNELS.BROWSER_SOURCE_CANDIDATES_LIST, { projectId })).result).toEqual([])

      const submitted = await call(IPC_CHANNELS.BROWSER_SOURCE_CANDIDATES_SUBMIT, candidateInput(projectId, [
        'https://ipc.example.com'
      ], { requestedByKind: 'operator', requestedById: 'ops-1' }))
      expect(submitted.ok).toBe(true)
      const candidate = (submitted.result as { candidate: { id: string; status: string; revision: number } }).candidate
      expect(candidate).toMatchObject({ status: 'pending', revision: 1 })

      expect((await call(IPC_CHANNELS.BROWSER_SOURCE_CANDIDATES_LIST, { projectId })).result)
        .toHaveLength(1)
      expect((await call(IPC_CHANNELS.BROWSER_SOURCE_AUTHORIZATIONS_LIST, { projectId })).result)
        .toHaveLength(1)
      expect((await call(IPC_CHANNELS.BROWSER_SOURCE_AUTHORIZATIONS_LIST, { projectId: otherProjectId })).result)
        .toEqual([])

      const wrongProject = await call(IPC_CHANNELS.BROWSER_SOURCE_AUTHORIZATIONS_APPROVE, {
        projectId: otherProjectId, authorizationId: candidate.id
      })
      expect(wrongProject.ok).toBe(false)
      expect(wrongProject.error).toContain('不存在')
      const stale = await call(IPC_CHANNELS.BROWSER_SOURCE_AUTHORIZATIONS_APPROVE, {
        projectId, authorizationId: candidate.id, expectedRevision: 99
      })
      expect(stale.ok).toBe(false)
      expect(stale.error).toContain('刷新')
      const forged = await call(IPC_CHANNELS.BROWSER_SOURCE_AUTHORIZATIONS_APPROVE, {
        projectId, authorizationId: candidate.id, decidedBy: 'ceo'
      })
      expect(forged.ok).toBe(false)

      const approved = await call(IPC_CHANNELS.BROWSER_SOURCE_AUTHORIZATIONS_APPROVE, {
        projectId, authorizationId: candidate.id, expectedRevision: 1, note: 'CEO 在设置页点击批准'
      })
      expect(approved.ok).toBe(true)
      expect(approved.result).toMatchObject({
        status: 'active', decidedBy: 'ceo', revision: 2, decisionNote: 'CEO 在设置页点击批准'
      })
      expect((await call(IPC_CHANNELS.BROWSER_SOURCE_CANDIDATES_LIST, { projectId })).result).toEqual([])
      const afterApprove = runtime.store.listAuditLogs(projectId, 100)
      expect(afterApprove.some((entry) => entry.action === 'browser_source.authorization_approved'
        && entry.actor === 'ceo')).toBe(true)

      const revoked = await call(IPC_CHANNELS.BROWSER_SOURCE_AUTHORIZATIONS_REVOKE, {
        projectId, authorizationId: candidate.id, expectedRevision: 2, reason: '停止这个来源'
      })
      expect(revoked.ok).toBe(true)
      expect(revoked.result).toMatchObject({ status: 'revoked', revision: 3, revokedBy: 'ceo' })
      expect(browserSourceOriginsAuthorizedFor(runtime.store, projectId).size).toBe(0)

      const second = await call(IPC_CHANNELS.BROWSER_SOURCE_CANDIDATES_SUBMIT, candidateInput(projectId, [
        'https://ipc-reject.example.com'
      ]))
      expect(second.ok).toBe(true)
      const secondId = (second.result as { candidate: { id: string } }).candidate.id
      const rejected = await call(IPC_CHANNELS.BROWSER_SOURCE_AUTHORIZATIONS_REJECT, {
        projectId, authorizationId: secondId, expectedRevision: 1, note: '不需要'
      })
      expect(rejected.ok).toBe(true)
      expect(rejected.result).toMatchObject({ status: 'rejected', revision: 2, decidedBy: 'ceo' })

      // 严格校验 projectId 与输入：缺字段、未知字段、跨项目 taskId、过期期限都不能写入。
      expect((await call(IPC_CHANNELS.BROWSER_SOURCE_AUTHORIZATIONS_LIST, {})).ok).toBe(false)
      expect((await call(IPC_CHANNELS.BROWSER_SOURCE_AUTHORIZATIONS_LIST, { projectId: 'nope' })).ok).toBe(false)
      expect((await call(IPC_CHANNELS.BROWSER_SOURCE_CANDIDATES_SUBMIT, { ...candidateInput(projectId, ['https://bad.example.com']), requestReason: '' })).ok).toBe(false)
      expect((await call(IPC_CHANNELS.BROWSER_SOURCE_CANDIDATES_SUBMIT, { ...candidateInput(projectId, ['https://bad.example.com']), status: 'active' })).ok).toBe(false)
      expect((await call(IPC_CHANNELS.BROWSER_SOURCE_CANDIDATES_SUBMIT, { ...candidateInput(projectId, ['https://bad.example.com']), expiresAt: '2020-01-01T00:00:00.000Z' })).ok).toBe(false)
      expect((await call(IPC_CHANNELS.BROWSER_SOURCE_AUTHORIZATIONS_REVOKE, { projectId, authorizationId: 'missing-id' })).ok).toBe(false)
      expect((await call(IPC_CHANNELS.BROWSER_SOURCE_AUTHORIZATIONS_APPROVE, { projectId, authorizationId: candidate.id })).ok).toBe(false)
      expect((await call(IPC_CHANNELS.BROWSER_SOURCE_AUTHORIZATIONS_REVOKE, { projectId: 'nope', authorizationId: candidate.id })).ok).toBe(false)
      expect((await call(IPC_CHANNELS.BROWSER_SOURCE_CANDIDATES_SUBMIT, candidateInput(projectId, ['https://bad.example.com'], { taskId: 'missing-task' }))).ok).toBe(false)
      expect(listBrowserSourceAuthorizations(runtime.store, projectId)).toHaveLength(2)
    } finally {
      runtime.store.close()
    }
  })
})
