import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_ENV_READINESS_TIMEOUT_MS,
  checkEnvReadiness,
  clearCachedEnvReadiness,
  getCachedEnvReadiness,
  redactEnvReadinessDetail
} from '../runtime/env-readiness'
import { DshSessionManager, evaluateIdleReclaimGate } from '../agent-session/session-manager'
import type { AgentSessionHandle } from '../agent-session/session-handle'
import { AdeStore } from '../db/store'
import {
  getNeedsYouPreferences,
  markNeedsYouItemsRead,
  setNeedsYouProjectMuted
} from '../db/needs-you-state'
import {
  applyMemoryUpkeep,
  hasMemoryUpkeepUndo,
  previewMemoryUpkeep,
  undoMemoryUpkeep
} from '../memory/memory-upkeep'
import { writeMemoryFileSync } from '../memory/memory-file'
import { runReadOnlyLookAround } from '../bot/look-around'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  clearCachedEnvReadiness()
  vi.useRealTimers()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('OPT-3B 外部凭据与环境就绪体检', () => {
  it('默认 3.5s 超时，区分 env / secret_store / missing / timeout / failed，且脱敏不泄露密钥', () => {
    const seenTimeouts: number[] = []
    const report = checkEnvReadiness({
      env: { OPENAI_API_KEY: 'sk-super-secret-value-1234567890' },
      secretKeysPresent: ['DEEPSEEK_API_KEY'],
      host: 'test-host',
      runner: (spec, timeoutMs) => {
        seenTimeouts.push(timeoutMs)
        if (spec.id === 'cli_op') {
          return { ok: false, timedOut: true, notFound: false, error: 'timed out' }
        }
        return {
          ok: false,
          timedOut: false,
          notFound: false,
          error: 'auth failed with Bearer eyJhbGciOiJIUzI1NiJ9.secret and sk-leak12345678'
        }
      }
    })

    expect(report.timeoutMs).toBe(DEFAULT_ENV_READINESS_TIMEOUT_MS)
    expect(DEFAULT_ENV_READINESS_TIMEOUT_MS).toBe(3_500)
    expect(seenTimeouts.every((ms) => ms === 3_500)).toBe(true)
    expect(report.host).toBe('test-host')

    const byId = new Map(report.items.map((item) => [item.id, item]))
    expect(byId.get('env_openai')?.status).toBe('ready')
    expect(byId.get('env_openai')?.source).toBe('env')
    expect(byId.get('env_openai')?.detail).not.toContain('sk-super-secret')
    expect(byId.get('env_deepseek')?.status).toBe('ready')
    expect(byId.get('env_deepseek')?.source).toBe('secret_store')
    expect(byId.get('env_anthropic')?.status).toBe('missing')
    expect(byId.get('cli_op')?.status).toBe('timeout')
    expect(byId.get('cli_aws')?.status).toBe('failed')
    expect(byId.get('cli_aws')?.detail).toContain('[REDACTED]')
    expect(byId.get('cli_aws')?.detail).not.toContain('sk-leak12345678')
    expect(getCachedEnvReadiness()?.checkedAt).toBe(report.checkedAt)
    expect(redactEnvReadinessDetail('token sk-abcdefgh12345678')).toBe('token [REDACTED]')
  })
})

describe('OPT-4A 空闲会话回收安全门禁', () => {
  it('任一不安全条件命中即拒绝回收；实验休眠默认关闭', () => {
    expect(
      evaluateIdleReclaimGate({
        busy: false,
        visibleInUi: true,
        hasUnsettledWork: false,
        hasActiveSubagents: false
      })
    ).toEqual({ allowed: false, reason: 'visible_in_ui' })

    expect(
      evaluateIdleReclaimGate({
        busy: false,
        visibleInUi: false,
        hasUnsettledWork: true,
        hasActiveSubagents: false
      })
    ).toEqual({ allowed: false, reason: 'unsettled_work' })

    expect(
      evaluateIdleReclaimGate({
        busy: false,
        visibleInUi: false,
        hasUnsettledWork: false,
        hasActiveSubagents: true
      })
    ).toEqual({ allowed: false, reason: 'active_subagents' })

    expect(
      evaluateIdleReclaimGate({
        busy: false,
        visibleInUi: false,
        hasUnsettledWork: false,
        hasActiveSubagents: false,
        resumable: false,
        experimentalHibernateEnabled: true
      })
    ).toEqual({ allowed: false, reason: 'not_resumable' })

    expect(
      evaluateIdleReclaimGate({
        busy: false,
        visibleInUi: false,
        hasUnsettledWork: false,
        hasActiveSubagents: false
      })
    ).toEqual({ allowed: true, reason: null })
  })

  it('DshSessionManager 在 canReclaim 拒绝时不关闭会话，放行后才回收', async () => {
    vi.useFakeTimers()
    let allowed = false
    let closed = false
    const fakeSession = {
      get isClosed() {
        return closed
      },
      close: () => {
        closed = true
      },
      waitForExit: async () => undefined
    } as unknown as AgentSessionHandle

    const manager = new DshSessionManager(
      1_000,
      () => Date.now(),
      () => false,
      {
        canReclaim: () => (allowed ? { allowed: true, reason: null } : { allowed: false, reason: 'visible_in_ui' })
      }
    )
    expect(manager.experimentalHibernateEnabled).toBe(false)

    await manager.acquire('s-1', async () => fakeSession)
    vi.advanceTimersByTime(1_500)
    expect(closed).toBe(false)
    expect(manager.list().length).toBe(1)

    allowed = true
    vi.advanceTimersByTime(1_500)
    expect(closed).toBe(true)
    expect(manager.list().length).toBe(0)
  })
})

describe('OPT-4B NeedsYou 持久化已读与按项目静音', () => {
  it('支持空列表安全标已读、按条目持久化已读与按项目静音', () => {
    const store = new AdeStore(':memory:')
    try {
      // 空列表调用安全不报错
      expect(markNeedsYouItemsRead(store, []).readMap).toEqual({})

      const marked = markNeedsYouItemsRead(store, ['p1:item1', 'p1:item2'])
      expect(Object.keys(marked.readMap).sort()).toEqual(['p1:item1', 'p1:item2'])
      expect(Object.keys(getNeedsYouPreferences(store).readMap).sort()).toEqual(['p1:item1', 'p1:item2'])

      const muted = setNeedsYouProjectMuted(store, 'p1', true)
      expect(muted.mutedProjectIds).toEqual(['p1'])
      expect(getNeedsYouPreferences(store).mutedProjectIds).toEqual(['p1'])

      const unmuted = setNeedsYouProjectMuted(store, 'p1', false)
      expect(unmuted.mutedProjectIds).toEqual([])
    } finally {
      store.close()
    }
  })
})

describe('OPT-4C 记忆定时整理（Diff + Undo）与只读巡检建议', () => {
  it('preview 生成可审查 Diff，apply 去重并更新 MEMORY.md，undo 完整恢复原条目与文件', () => {
    const dir = makeTempDir('opt-4c-mem-')
    const store = new AdeStore(':memory:')
    try {
      const created = store.createProject({
        name: '记忆整理测试项目',
        category: 'SaaS'
      })
      const project = store.setProjectDirectory(created.id, dir)
      store.createProjectMemory({ projectId: project.id, content: '主打北美市场', source: 'ceo' })
      store.createProjectMemory({ projectId: project.id, content: '主打北美市场  ', source: 'ceo' })
      store.createProjectMemory({ projectId: project.id, content: '周三发布新视频', source: 'retro' })
      writeMemoryFileSync(store, project.id)
      const beforeFile = readFileSync(project.memoryPath!, 'utf8')

      const preview = previewMemoryUpkeep(store, project.id)
      expect(preview.hasChanges).toBe(true)
      expect(preview.duplicateEntryIds.length).toBe(1)
      expect(preview.beforeCount).toBe(3)
      expect(preview.afterCount).toBe(2)
      expect(preview.diffLines.some((l) => l.kind === 'removed')).toBe(true)

      const applied = applyMemoryUpkeep(store, project.id)
      expect(applied.applied).toBe(true)
      expect(applied.removedCount).toBe(1)
      expect(applied.undoAvailable).toBe(true)
      expect(hasMemoryUpkeepUndo(store, project.id)).toBe(true)
      expect(store.listProjectMemory(project.id).length).toBe(2)

      const undone = undoMemoryUpkeep(store, project.id)
      expect(undone.restored).toBe(true)
      expect(undone.restoredEntryCount).toBe(3)
      expect(hasMemoryUpkeepUndo(store, project.id)).toBe(false)
      expect(store.listProjectMemory(project.id).length).toBe(3)
      expect(readFileSync(project.memoryPath!, 'utf8')).toBe(beforeFile)
    } finally {
      store.close()
    }
  })

  it('runReadOnlyLookAround 严格只读汇总建议，绝不新建任务或写入数据库', () => {
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({ name: '巡检测试项目', category: 'SaaS' })
      const failed = store.createTask({ projectId: project.id, title: '失败任务', taskType: 'general', agentRole: 'research' })
      store.transitionTask({ taskId: failed.id, toStatus: 'running', actor: 'bot' })
      store.transitionTask({ taskId: failed.id, toStatus: 'failed', actor: 'bot' })
      const review = store.createTask({ projectId: project.id, title: '待验收任务', taskType: 'general', agentRole: 'research' })
      store.transitionTask({ taskId: review.id, toStatus: 'review', actor: 'bot' })

      const taskCountBefore = store.listTasks(project.id).length
      const report = runReadOnlyLookAround(store, project.id)

      expect(report.readOnly).toBe(true)
      expect(report.suggestions.map((s) => s.category)).toEqual(['failed_task', 'review_task'])
      expect(store.listTasks(project.id).length).toBe(taskCountBefore)
    } finally {
      store.close()
    }
  })
})
