import { describe, expect, it } from 'vitest'
import {
  MANAGER_READ_TOOL_IDS,
  type ManagerReadToolId
} from '../../shared/manager-contracts'
import { executeManagerReadCall } from '../bot/manager-read-tools'
import { getManagementTool } from '../bot/management-tools'
import { AdeStore } from '../db/store'

function setup(): { store: AdeStore; projectId: string } {
  const store = new AdeStore(':memory:')
  const project = store.createProject({
    name: '只读查询测试',
    category: 'SaaS',
    businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
  })
  store.createTask({
    projectId: project.id,
    taskType: 'general',
    agentRole: 'coordinator',
    title: '独特的只读查询目标'
  })
  return { store, projectId: project.id }
}

describe('Manager 只读查询动作执行', () => {
  it('四个只读工具都走既有工具注册表并返回结构化结果', () => {
    const { store, projectId } = setup()
    try {
      for (const tool of MANAGER_READ_TOOL_IDS) {
        expect(getManagementTool(tool)?.risk).toBe('read')
      }
      const search = executeManagerReadCall(store, projectId, {
        callId: 'c1',
        tool: 'search_resources',
        input: { query: '独特', kinds: ['task'], limit: 5 }
      })
      expect(search).toMatchObject({ callId: 'c1', tool: 'search_resources', status: 'ok' })
      const searchResult = search.result as { items: Array<{ title: string; kind: string }> }
      expect(searchResult.items.some((item) => item.title.includes('独特'))).toBe(true)

      const state = executeManagerReadCall(store, projectId, {
        callId: 'c2',
        tool: 'get_project_state',
        input: { includeText: false }
      })
      expect(state.status).toBe('ok')
      expect(state.result).toMatchObject({ text: null })

      const metrics = executeManagerReadCall(store, projectId, {
        callId: 'c3',
        tool: 'query_metrics',
        input: { granularity: 'all' }
      })
      expect(metrics.status).toBe('ok')
    } finally {
      store.close()
    }
  })

  it('输入非法、目标不存在或工具不在白名单时返回结构化拒绝而不抛错', () => {
    const { store, projectId } = setup()
    try {
      const invalid = executeManagerReadCall(store, projectId, {
        callId: 'bad-input',
        tool: 'query_metrics',
        input: { granularity: 'not-a-granularity' }
      })
      expect(invalid.status).toBe('rejected')
      expect(invalid.code).toBe('MANAGEMENT_TOOL_INVALID_INPUT')
      expect(invalid.reason).toContain('参数校验失败')

      const missingArtifact = executeManagerReadCall(store, projectId, {
        callId: 'missing-artifact',
        tool: 'read_artifact',
        input: { artifactId: 'asset_missing' }
      })
      expect(missingArtifact.status).toBe('rejected')
      expect(missingArtifact.code).toBe('MANAGEMENT_ARTIFACT_NOT_FOUND')

      const notReadOnly = executeManagerReadCall(store, projectId, {
        callId: 'wrong-tool',
        tool: 'propose_plan' as unknown as ManagerReadToolId,
        input: {}
      })
      expect(notReadOnly.status).toBe('rejected')
      expect(notReadOnly.code).toBe('MANAGER_READ_TOOL_UNKNOWN')
    } finally {
      store.close()
    }
  })
})
