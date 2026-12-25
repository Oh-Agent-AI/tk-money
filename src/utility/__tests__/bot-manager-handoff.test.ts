/**
 * 审查特性：管家引擎切换的交接摘要（manager-handoff）。
 * 绑定运行时与上一个管家会话的运行时不一致时，宿主生成并落库结构化交接摘要：
 * 进主聊天上下文（新引擎首回合经既有回灌消费，Manager 自身也可见）+ manager_engine_handoff 审计。
 */
import { describe, expect, it } from 'vitest'
import { AgentSessionService } from '../agent-session/service'
import { appendBotText } from '../bot/messages'
import {
  buildManagerEngineHandoffDocument,
  detectManagerEngineHandoff,
  recordManagerEngineHandoff
} from '../bot/manager-handoff'
import { createAgentSession } from '../db/agent-sessions'
import { AdeStore } from '../db/store'

function setup() {
  const store = new AdeStore(':memory:')
  const project = store.createProject({ name: '交接测试', category: '童鞋' })
  return { store, projectId: project.id }
}

function seedBotSession(store: AdeStore, projectId: string, runtimeId: string): string {
  return createAgentSession(store, {
    projectId,
    agentRole: 'coordinator',
    runtimeId: runtimeId as 'cli_dsh',
    surface: 'bot'
  }).id
}

function seedTask(store: AdeStore, projectId: string, title: string): string {
  const id = `task-${title.slice(0, 12).replace(/\s+/g, '-')}-${Math.random().toString(36).slice(2, 8)}`
  store.db
    .prepare(
      `INSERT INTO tasks (id, project_id, title, task_type, status, agent_role, execution_json, created_at, updated_at)
       VALUES (?, ?, ?, 'general', 'running', 'research', NULL, ?, ?)`
    )
    .run(id, projectId, title, new Date().toISOString(), new Date().toISOString())
  return id
}

describe('管家引擎切换的交接摘要（审查特性）', () => {
  it('从未有过 bot 会话（首回合）不交接', () => {
    const fx = setup()
    try {
      expect(detectManagerEngineHandoff(fx.store, fx.projectId, 'cli_zcode')).toBeNull()
      expect(recordManagerEngineHandoff(fx.store, { projectId: fx.projectId, toRuntimeId: 'cli_zcode' })).toBeNull()
      expect(fx.store.listBotMessages(fx.projectId)).toHaveLength(0)
    } finally {
      fx.store.close()
    }
  })

  it('运行时相同（含续接）不交接', () => {
    const fx = setup()
    try {
      seedBotSession(fx.store, fx.projectId, 'cli_dsh')
      expect(detectManagerEngineHandoff(fx.store, fx.projectId, 'cli_dsh')).toBeNull()
    } finally {
      fx.store.close()
    }
  })

  it('运行时变化时落交接：文档分节（最近结论/待你处理/待审批/进行中）+ 审计 + 幂等', () => {
    const fx = setup()
    try {
      seedBotSession(fx.store, fx.projectId, 'cli_dsh')
      // 种子：最近管家结论、needs_you 任务、待审批、运行中任务
      appendBotText(fx.store, fx.projectId, '结论：系统里目前没有慢回弹猫咪捏捏乐的产品介绍或素材。下一步建议先起草产品介绍供你审阅。')
      const needsYouTaskId = seedTask(fx.store, fx.projectId, 'TOY-SQ-001 快复刻 + 剪映草稿')
      fx.store.updateTaskStatus(needsYouTaskId, 'needs_you')
      const runningTaskId = seedTask(fx.store, fx.projectId, 'YT Shorts 养号短片')
      fx.store.transitionTask({ taskId: runningTaskId, toStatus: 'running', actor: 'bot', reason: '测试' })
      fx.store.createApproval({
        projectId: fx.projectId,
        kind: 'publish_confirm',
        title: '待确认发布：TOY-SQ-001 猫咪捏捏乐挂车片 #1',
        payloadJson: '{}',
        taskId: needsYouTaskId
      })

      const handoff = recordManagerEngineHandoff(fx.store, {
        projectId: fx.projectId,
        toRuntimeId: 'cli_zcode',
        actor: 'host'
      })
      expect(handoff).not.toBeNull()
      expect(handoff!.fromRuntimeId).toBe('cli_dsh')
      expect(handoff!.document).toContain('【管家引擎交接】cli_dsh → cli_zcode')
      expect(handoff!.document).toContain('最近结论与决定')
      expect(handoff!.document).toContain('慢回弹猫咪捏捏乐的产品介绍')
      expect(handoff!.document).toContain('待你处理 1 项')
      expect(handoff!.document).toContain('TOY-SQ-001 快复刻 + 剪映草稿')
      expect(handoff!.document).toContain('进行中 1 项')
      expect(handoff!.document).toContain('待审批 1 项')

      // 交接消息进主聊天（team 受众，可被新引擎回灌消费）
      const messages = fx.store.listBotMessages(fx.projectId)
      expect(messages.at(-1)!.text).toContain('【管家引擎交接】')
      expect(messages.at(-1)!.audience).toBe('team')

      // 审计
      const audits = fx.store.listAuditLogs(fx.projectId, 50)
      const handoffAudit = audits.find((log) => log.action === 'manager.engine_handoff')
      expect(handoffAudit).toBeDefined()
      expect(handoffAudit!.metadataJson).toContain(handoff!.botMessageId)

      // 幂等：同一目标运行时的重复回合不重复交接（最近一条已是本次交接摘要）
      expect(
        recordManagerEngineHandoff(fx.store, { projectId: fx.projectId, toRuntimeId: 'cli_zcode' })
      ).toBeNull()
      expect(fx.store.listAuditLogs(fx.projectId, 50).filter((log) => log.action === 'manager.engine_handoff')).toHaveLength(1)
    } finally {
      fx.store.close()
    }
  })

  it('文档构建器：无未决事项时省略对应分节，不输出空段', () => {
    const fx = setup()
    try {
      const document = buildManagerEngineHandoffDocument(fx.store, fx.projectId, {
        fromRuntimeId: 'cli_dsh',
        toRuntimeId: 'cli_zcode'
      })
      expect(document).toContain('【管家引擎交接】cli_dsh → cli_zcode')
      expect(document).not.toContain('待你处理')
      expect(document).not.toContain('进行中')
      expect(document).not.toContain('待审批')
      expect(document).not.toContain('最近结论与决定')
    } finally {
      fx.store.close()
    }
  })
})
