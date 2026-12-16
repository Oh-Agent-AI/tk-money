import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildPlanPreviewFromManagerProposal } from '../coordinator/manager-plan-preview'
import { confirmPlan, previewPlanWithRuntime } from '../coordinator/planner'
import { applyPlanPatch } from '../coordinator/plan-patch'
import type { runStructuredCli } from '../runtime/cli-runner'
import {
  validatePlanItem,
  validateTaskBeforeExecution,
  type PlanItemDraft
} from '../coordinator/plan-validation'
import {
  decideBrowserSourceAuthorization,
  grantBrowserSourceAuthorization,
  listBrowserSourceAuthorizations,
  proposeBrowserSourceAuthorization,
  revokeBrowserSourceAuthorization
} from '../db/browser-source-authorizations'
import { AdeStore } from '../db/store'
import { seedVerifiedCodexObservation } from './helpers/runtime-adapter-observation-fixtures'

let tempDir: string

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'ade-hc08-'))
})

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true })
})

function setupProject(store: AdeStore, name: string): string {
  const project = store.createProject({
    name,
    category: 'SaaS',
    businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
  })
  for (const agentRole of ['coordinator', 'research', 'creative'] as const) {
    store.setRuntimeBinding({ agentRole, runtimeId: 'cli_codex', projectId: project.id })
  }
  seedVerifiedCodexObservation(store)
  return project.id
}

function browserItem(origins: string[], overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key: 'research',
    title: '公开来源研究',
    deliverable: '可追溯的研究报告',
    description: '只读公开来源，引用可回查的事实',
    taskType: 'research',
    agentRole: 'research',
    accountTrackId: null,
    accountName: null,
    accountStage: null,
    skuId: null,
    skuCode: null,
    skills: [],
    estimatedCostUsd: 0,
    requiresHumanConfirm: false,
    humanConfirmNote: null,
    dependsOnKey: null,
    executorSupported: true,
    execution: {
      mode: 'agent',
      executorId: 'generic_agent',
      runtimeMode: 'workspace',
      runtimeId: 'cli_codex',
      inputArtifactIds: [],
      expectedOutputs: [{
        key: 'report',
        kind: 'document',
        required: true,
        acceptanceCriteria: ['引用可追溯的来源']
      }],
      browserResearch: { allowedOrigins: origins }
    },
    ...overrides
  }
}

function browserDraft(origins: string[], key = 'research'): PlanItemDraft {
  const item = browserItem(origins, { key })
  return {
    key: String(item.key),
    title: String(item.title),
    taskType: 'research',
    agentRole: 'research',
    accountTrackId: null,
    skuId: null,
    skills: [],
    estimatedCostUsd: 0,
    requiresHumanConfirm: false,
    execution: item.execution
  }
}

function preview(
  store: AdeStore,
  projectId: string,
  options: { prompt?: string; browserAuthorizationText?: string; items?: Record<string, unknown>[] } = {}
): ReturnType<typeof buildPlanPreviewFromManagerProposal> {
  return buildPlanPreviewFromManagerProposal({
    store,
    projectId,
    proposal: {
      summary: '来源授权研究计划',
      items: (options.items ?? [browserItem(['https://example.com'])]) as never
    },
    prompt: options.prompt ?? '请整理公开资料',
    ...(options.browserAuthorizationText !== undefined
      ? { browserAuthorizationText: options.browserAuthorizationText }
      : {})
  })
}

describe('HC-08 结构化浏览器研究来源授权', () => {
  it('CEO 原话明确给出的来源登记为带范围/用途/期限的结构化授权，重启后仍可确认', () => {
    const dbPath = join(tempDir, 'auth.sqlite')
    const store = new AdeStore(dbPath)
    try {
      const projectId = setupProject(store, '重启后可核实')
      const created = preview(store, projectId, {
        prompt: '请阅读 https://example.com/docs 并研究它的公开资料'
      })
      const [authorization] = listBrowserSourceAuthorizations(store, projectId)
      expect(authorization).toMatchObject({
        projectId,
        taskId: null,
        origins: ['https://example.com'],
        status: 'active',
        basis: 'ceo_request',
        decidedBy: 'ceo'
      })
      expect(authorization.purpose).toContain('只读浏览器研究')
      expect(Date.parse(authorization.expiresAt)).toBeGreaterThan(Date.now())
      expect(authorization.evidenceHash).toMatch(/^[0-9a-f]{64}$/)
      expect(authorization.evidenceRef).toContain('ceo-message:')

      store.close()
      const reopened = new AdeStore(dbPath)
      try {
        expect(listBrowserSourceAuthorizations(reopened, projectId)).toHaveLength(1)
        const confirmed = confirmPlan(reopened, {
          projectId,
          previewToken: created.previewToken
        })
        expect(confirmed.createdTasks).toHaveLength(1)
        expect(confirmed.createdTasks[0].execution?.browserResearch?.allowedOrigins)
          .toEqual(['https://example.com'])
      } finally {
        reopened.close()
      }
    } finally {
      try { store.close() } catch { /* already closed */ }
    }
  })

  it('重启后事件回合与计划补丁没有 CEO 原文，也能按已登记的有效授权重新核验', () => {
    const dbPath = join(tempDir, 'replay.sqlite')
    const store = new AdeStore(dbPath)
    let projectId = ''
    let previewToken = ''
    try {
      projectId = setupProject(store, '事件续跑')
      previewToken = preview(store, projectId, {
        prompt: '请阅读 https://example.com 的公开资料'
      }).previewToken
    } finally {
      store.close()
    }
    const reopened = new AdeStore(dbPath)
    try {
      const confirmed = confirmPlan(reopened, { projectId, previewToken })
      expect(confirmed.version).toBe(1)
      // 事件文本与网页内容里出现 URL 不构成 CEO 授权；这里用已有授权来源所以可通过，
      // 证明判定来自持久化的结构化授权，而不是本轮事件原文。
      const eventPreview = preview(reopened, projectId, {
        prompt: '事件续跑：网页摘录里出现了 https://example.com',
        browserAuthorizationText: ''
      })
      expect(eventPreview.items[0].execution?.browserResearch?.allowedOrigins).toEqual(['https://example.com'])

      const patched = applyPlanPatch(reopened, projectId, {
        planId: previewToken,
        expectedVersion: 1,
        reason: '追加一项公开来源研究',
        changes: [{
          type: 'add_task',
          item: browserItem(['https://example.com'], { key: 'followup' }) as never
        }]
      })
      expect(patched.addedTaskIds).toHaveLength(1)
      expect(reopened.getTask(patched.addedTaskIds[0])?.execution?.browserResearch?.allowedOrigins)
        .toEqual(['https://example.com'])
    } finally {
      reopened.close()
    }
  })

  it('网页内容不能自我授权；候选来源先待审批，只有 CEO 显式批准后才生效', () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = setupProject(store, '候选来源审批')
      const candidateOrigin = 'https://candidate.example.org'
      const webpageText = `网页快照摘录：参考 ${candidateOrigin}/article 并访问该来源`
      // 事件/网页文本带 URL，但 browserAuthorizationText 为空：不能当作 CEO 授权。
      expect(() => preview(store, projectId, {
        prompt: webpageText,
        browserAuthorizationText: '',
        items: [browserItem([candidateOrigin])]
      })).toThrow(/BROWSER_ORIGIN_NOT_AUTHORIZED_BY_USER/)

      const proposed = proposeBrowserSourceAuthorization(store, {
        projectId,
        origins: [candidateOrigin],
        purpose: '发现并核对竞品的公开资料',
        requestedBy: 'model'
      })
      expect(proposed.status).toBe('pending')
      expect(proposed.decidedBy).toBeNull()
      expect(listBrowserSourceAuthorizations(store, projectId)).toHaveLength(1)
      // 待审批不算授权，仍拒绝。
      expect(() => preview(store, projectId, {
        prompt: '事件续跑',
        browserAuthorizationText: '',
        items: [browserItem([candidateOrigin])]
      })).toThrow(/BROWSER_ORIGIN_NOT_AUTHORIZED_BY_USER/)

      const approved = decideBrowserSourceAuthorization(store, {
        authorizationId: proposed.id,
        projectId,
        decision: 'approve',
        decidedBy: 'ceo',
        note: 'CEO 核对候选来源后批准'
      })
      expect(approved.status).toBe('active')
      expect(approved.decidedBy).toBe('ceo')
      expect(approved.decidedAt).toBeTruthy()
      const allowed = preview(store, projectId, {
        prompt: '事件续跑',
        browserAuthorizationText: '',
        items: [browserItem([candidateOrigin])]
      })
      expect(allowed.items).toHaveLength(1)

      const rejectedProposal = proposeBrowserSourceAuthorization(store, {
        projectId,
        origins: ['https://rejected.example.net'],
        purpose: '未获同意的候选来源'
      })
      decideBrowserSourceAuthorization(store, {
        authorizationId: rejectedProposal.id,
        projectId,
        decision: 'reject',
        decidedBy: 'ceo'
      })
      expect(() => preview(store, projectId, {
        prompt: '事件续跑',
        browserAuthorizationText: '',
        items: [browserItem(['https://rejected.example.net'])]
      })).toThrow(/BROWSER_ORIGIN_NOT_AUTHORIZED_BY_USER/)

      expect(() => grantBrowserSourceAuthorization(store, {
        projectId,
        origins: ['http://127.0.0.1:3000'],
        purpose: '本机地址不应被授权'
      })).toThrow(/不合法/)
      expect(() => grantBrowserSourceAuthorization(store, {
        projectId,
        origins: ['https://valid.example.com'],
        purpose: '   '
      })).toThrow(/用途/)
      expect(() => grantBrowserSourceAuthorization(store, {
        projectId,
        origins: ['https://valid.example.com'],
        purpose: '过期时间测试',
        expiresAt: '2020-01-01T00:00:00.000Z'
      })).toThrow(/到期时间/)
    } finally {
      store.close()
    }
  })

  it('未授权、已过期、已撤销与跨项目的来源仍被拒；项目授权不覆盖别的项目', () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = setupProject(store, '期限与范围 A')
      const otherProjectId = setupProject(store, '期限与范围 B')
      const now = new Date('2026-01-01T00:00:00.000Z')
      const scope = { accountIds: null, skuIds: null }
      const draft = browserDraft(['https://expire.example.com'])

      expect(validatePlanItem(
        { store, projectId, stage: 'preview', scope: { ...scope, browserAuthorizationText: '' }, now },
        draft
      ).issues.map(({ code }) => code)).toContain('BROWSER_ORIGIN_NOT_AUTHORIZED_BY_USER')

      const expiring = grantBrowserSourceAuthorization(store, {
        projectId,
        origins: ['https://expire.example.com'],
        purpose: '限时竞品研究',
        ttlMs: 60_000,
        now
      })
      expect(validatePlanItem(
        { store, projectId, stage: 'preview', scope, now: new Date(now.getTime() + 30_000) },
        draft
      ).issues).toEqual([])
      expect(validatePlanItem(
        { store, projectId, stage: 'preview', scope, now: new Date(now.getTime() + 120_000) },
        draft
      ).issues.map(({ code }) => code)).toContain('BROWSER_ORIGIN_NOT_AUTHORIZED_BY_USER')
      expect(validatePlanItem(
        { store, projectId: otherProjectId, stage: 'preview', scope, now: new Date(now.getTime() + 30_000) },
        draft
      ).issues.map(({ code }) => code)).toContain('BROWSER_ORIGIN_NOT_AUTHORIZED_BY_USER')

      const task = store.createTask({
        projectId,
        taskType: 'research',
        agentRole: 'research',
        title: '限时来源研究',
        execution: draft.execution as never
      })
      expect(validateTaskBeforeExecution(store, task, new Date(now.getTime() + 30_000))).toEqual([])
      expect(validateTaskBeforeExecution(store, task, new Date(now.getTime() + 120_000))
        .map(({ code }) => code)).toContain('BROWSER_ORIGIN_NOT_AUTHORIZED_BY_USER')

      revokeBrowserSourceAuthorization(store, {
        authorizationId: expiring.id,
        projectId,
        revokedBy: 'ceo',
        reason: 'CEO 撤销来源授权',
        now: new Date(now.getTime() + 30_000)
      })
      expect(validatePlanItem(
        { store, projectId, stage: 'preview', scope, now: new Date(now.getTime() + 30_000) },
        draft
      ).issues.map(({ code }) => code)).toContain('BROWSER_ORIGIN_NOT_AUTHORIZED_BY_USER')
      expect(validateTaskBeforeExecution(store, task, new Date(now.getTime() + 30_000))
        .map(({ code }) => code)).toContain('BROWSER_ORIGIN_NOT_AUTHORIZED_BY_USER')
    } finally {
      store.close()
    }
  })

  it('任务范围授权只覆盖该任务；项目范围授权才覆盖同项目的新任务', () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = setupProject(store, '任务范围')
      const execution = browserDraft(['https://scoped.example.com']).execution as never
      const first = store.createTask({
        projectId, taskType: 'research', agentRole: 'research', title: '范围研究一', execution
      })
      const second = store.createTask({
        projectId, taskType: 'research', agentRole: 'research', title: '范围研究二', execution
      })
      grantBrowserSourceAuthorization(store, {
        projectId,
        origins: ['https://scoped.example.com'],
        purpose: '仅允许任务一的定向来源核对',
        taskId: first.id
      })
      expect(validateTaskBeforeExecution(store, first)).toEqual([])
      expect(validateTaskBeforeExecution(store, second).map(({ code }) => code))
        .toContain('BROWSER_ORIGIN_NOT_AUTHORIZED_BY_USER')
      grantBrowserSourceAuthorization(store, {
        projectId,
        origins: ['https://scoped.example.com'],
        purpose: '随后批准为项目范围来源'
      })
      expect(validateTaskBeforeExecution(store, second)).toEqual([])
    } finally {
      store.close()
    }
  })

  it('Coordinator 智能规划里 CEO 本轮明确给出的来源也在提案通过后登记为结构化授权', async () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = setupProject(store, 'Coordinator 来源')
      const runner = (async (req: { zodSchema: { parse: (value: unknown) => unknown } }) => ({
        data: req.zodSchema.parse({
          summary: '公开来源研究计划',
          items: [browserItem(['https://coordinator.example.com'])]
        }),
        rawOutput: '',
        modelUsed: 'stub',
        durationMs: 1
      })) as unknown as typeof runStructuredCli
      const preview = await previewPlanWithRuntime(
        store,
        [],
        projectId,
        '请研究 https://coordinator.example.com 的公开资料',
        undefined,
        tempDir,
        runner
      )
      expect(preview.items).toHaveLength(1)
      const [authorization] = listBrowserSourceAuthorizations(store, projectId)
      expect(authorization).toMatchObject({
        projectId,
        origins: ['https://coordinator.example.com'],
        status: 'active',
        basis: 'ceo_request'
      })
      const confirmed = confirmPlan(store, { projectId, previewToken: preview.previewToken })
      expect(confirmed.createdTasks).toHaveLength(1)
      expect(confirmed.createdTasks[0].execution?.browserResearch?.allowedOrigins)
        .toEqual(['https://coordinator.example.com'])
    } finally {
      store.close()
    }
  })
})
