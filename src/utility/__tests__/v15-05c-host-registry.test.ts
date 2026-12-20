/**
 * V1.5-05C（C1）· 协调器登记处的契约回归。
 *
 * getProjectWorkflowHost 按（store 实例，projectId）记忆化：同一连接同一项目两次取到
 * 同一个协调器，工具找到的才是正在推进运行的实例；不同项目各有各的回执账本与授权清单。
 * 依赖全部从参数进来（本测试注入假会话服务与夹具注册表），store 关闭或 dispose 之后
 * 不留下还能被取用的死实例。
 */
import { describe, expect, it } from 'vitest'
import { AdeStore } from '../db/store'
import {
  disposeProjectWorkflowHost,
  getProjectWorkflowHost,
  type WorkflowHostDeps
} from '../executor/workflow-host'
import type { DelegationAgentSessions } from '../executor/workflow-agent-delegation'
import type { AuthorityGrantEntries } from '../workflow/authority'
import { createFixtureRegistry } from './helpers/workflow-kit-fixture'

/** 从不真正打开会话的替身：登记处的装配契约测试不会用到它。 */
class UnusedSessions implements DelegationAgentSessions {
  async openForRun(): Promise<never> {
    throw new Error('登记处契约测试不打开会话')
  }
  async send(): Promise<never> {
    throw new Error('登记处契约测试不发送回合')
  }
  cancelRun(): boolean {
    return false
  }
  async stopRun(): Promise<never> {
    throw new Error('登记处契约测试不停止回合')
  }
  sessionAdapterFingerprint(): null {
    return null
  }
  close(): void {}
}

describe('V1.5-05C C1 · 协调器登记处', () => {
  it('同一（store，projectId）两次取到同一个协调器实例；依赖来自注入的授权清单来源', () => {
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({ name: '登记处', category: 'SaaS' })
      // 清单来源由装配点决定：这里按项目名字记录一次调用，登记处按它构造授权清单
      const askedFor: string[] = []
      const deps: WorkflowHostDeps = {
        registry: createFixtureRegistry({}).registry,
        sessions: new UnusedSessions(),
        dataDir: '/tmp/tk-05c-host-registry-unused',
        authorityFor: (projectId) => {
          askedFor.push(projectId)
          const entries: AuthorityGrantEntries = {
            executors: ['shot.plan@1.0.0'],
            capabilities: ['agent_session_execution']
          }
          return entries
        }
      }
      const first = getProjectWorkflowHost(store, project.id, deps)
      const second = getProjectWorkflowHost(store, project.id, deps)
      expect(second).toBe(first)
      expect(second.coordinator).toBe(first.coordinator)
      expect(second.receiptStore).toBe(first.receiptStore)
      expect(second.port).toBe(first.port)
      expect(second.grant.projectId).toBe(project.id)
      // 创建时问一次授权清单来源；记忆化命中不再为「取宿主」重问
      expect(askedFor).toEqual([project.id])
      // 授权清单确实来自注入的来源：清单内的执行器放行，清单外的按 NOT_GRANTED 拒绝
      expect(second.grant.allowsExecutor('shot.plan@1.0.0').allowed).toBe(true)
      expect(second.grant.allowsExecutor('other@9.9.9').denial?.code).toBe('NOT_GRANTED')
      // 05D D2：每次授权核对都重读来源——装配点后来收回的能力，在途运行下一次核对就被拒，不必销毁协调器
      expect(askedFor.length).toBe(3)
      expect(new Set(askedFor)).toEqual(new Set([project.id]))
    } finally {
      store.close()
    }
  })

  it('同一（store，projectId）换一份依赖对象是装配错误：抛出，不静默沿用第一份', () => {
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({ name: '登记处', category: 'SaaS' })
      getProjectWorkflowHost(store, project.id, depsFor())
      expect(() => getProjectWorkflowHost(store, project.id, depsFor())).toThrow(/另一份依赖/)
    } finally {
      store.close()
    }
  })

  it('不同项目互不影响：各自的宿主、回执账本与授权清单，协调器也不是同一个', () => {
    const store = new AdeStore(':memory:')
    try {
      const a = store.createProject({ name: '项目 A', category: 'SaaS' })
      const b = store.createProject({ name: '项目 B', category: 'SaaS' })
      const deps = depsFor()
      const hostA = getProjectWorkflowHost(store, a.id, deps)
      const hostB = getProjectWorkflowHost(store, b.id, deps)
      expect(hostA).not.toBe(hostB)
      expect(hostA.coordinator).not.toBe(hostB.coordinator)
      expect(hostA.receiptStore).not.toBe(hostB.receiptStore)
      expect(hostA.grant.projectId).toBe(a.id)
      expect(hostB.grant.projectId).toBe(b.id)
      // 再取一次：各自的记忆化不受另一个项目影响
      expect(getProjectWorkflowHost(store, a.id, deps)).toBe(hostA)
      expect(getProjectWorkflowHost(store, b.id, deps)).toBe(hostB)
    } finally {
      store.close()
    }
  })

  it('不存在的项目不给建宿主；dispose 之后取到的是新的协调器，旧实例不再被返回', () => {
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({ name: '登记处', category: 'SaaS' })
      const deps = depsFor()
      expect(() => getProjectWorkflowHost(store, 'p-not-there', deps)).toThrow(/p-not-there.*不存在/)

      const first = getProjectWorkflowHost(store, project.id, deps)
      disposeProjectWorkflowHost(store, project.id)
      const second = getProjectWorkflowHost(store, project.id, deps)
      expect(second).not.toBe(first)
      expect(second.coordinator).not.toBe(first.coordinator)

      // 清空全部项目：这个项目下一次取到的宿主也不是刚才那个
      disposeProjectWorkflowHost(store)
      expect(getProjectWorkflowHost(store, project.id, deps)).not.toBe(second)
    } finally {
      store.close()
    }
  })

  it('store 关闭后不能取用：已记忆化的宿主被丢弃并抛出明确错误，不再返回指向已关闭库的实例', () => {
    const store = new AdeStore(':memory:')
    const project = store.createProject({ name: '登记处', category: 'SaaS' })
    const deps = depsFor()
    const host = getProjectWorkflowHost(store, project.id, deps)
    expect(host.projectId).toBe(project.id)
    store.close()
    expect(() => getProjectWorkflowHost(store, project.id, deps)).toThrow(/宿主数据库已关闭/)
  })
})

function depsFor(sessions: DelegationAgentSessions = new UnusedSessions()): WorkflowHostDeps {
  return {
    registry: createFixtureRegistry({}).registry,
    sessions,
    dataDir: '/tmp/tk-05c-host-registry-unused',
    authorityFor: () => ({ executors: ['shot.plan@1.0.0'], capabilities: ['agent_session_execution'] })
  }
}
