// This historical suite isolates decision-card replay/rendering from the now-stricter runtime verification gate.
// Production denies unverified bindings; dedicated project-configuration tests use the real unmocked gate.
vi.mock('../bot/project-configuration-service',async(importOriginal)=>{
  const actual=await importOriginal<typeof import('../bot/project-configuration-service')>()
  return {...actual,runtimeConfigurationEligible:()=>true}
})
/**
 * ZCode 式管家决策卡回归：
 * - request_decision（多选项）与 request_approval（兼容二选一）都生成一条 approvals 持久化决策记录
 *   （kind = manager_decision）和一张带 choose_decision 选项动作的 needs_you 卡片；
 * - 聊天卡片与「待你处理」走同一个宿主裁决函数：第一次选择为准、应用选项 proposal、写审计、
 *   把 response 写回记录、入队 decision_resolved 事件；
 * - 选项校验、幂等/改判/失效、Manager 关闭、IPC 真实入口与提示词/事件渲染。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Approval, BotMessage } from '../../shared/contracts'
import { IPC_CHANNELS } from '../../shared/ipc'
import {
  DEFAULT_MANAGER_POLICY,
  type ManagerActionEnvelope,
  type ManagerActionReceipt,
  type ManagerDecisionOption,
  type ManagerPolicy
} from '../../shared/manager-contracts'
import {
  MANAGER_DECISION_APPROVAL_KIND,
  parseManagerDecisionApprovalPayload
} from '../../shared/manager-decision-contracts'
import { invalidateApproval } from '../db/approvals'
import { applyBotAction, type BotActionContext } from '../bot/actions'
import { createManagerActionTool } from '../bot/manager-executor'
import { renderManagerEventBatch } from '../bot/manager-events'
import { createManagerDecisionCard, respondManagerDecision } from '../bot/manager-decisions'
import { managerTaskStateVersion } from '../bot/manager-versions'
import { buildManagerPrompt } from '../bot/manager-runtime'
import { getManagerEvent } from '../db/manager-events'
import { getManagerSettings, updateManagerSettings } from '../db/manager-policy'
import { AdeStore } from '../db/store'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { getToolSpec } from '../tools/tool-registry'
import { createUtilityRuntime } from '../index'
import { allowFreeManagerRuntime } from './manager-cost-test-support'

let tempDir: string
const stores: AdeStore[] = []

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'ade-manager-decision-'))
})

afterEach(() => {
  for (const store of stores.splice(0)) {
    try { store.close() } catch { /* already closed */ }
  }
  rmSync(tempDir, { recursive: true, force: true, maxRetries: 30, retryDelay: 50 })
})

function setup(): { store: AdeStore; projectId: string } {
  const store = new AdeStore(':memory:')
  stores.push(store)
  const project = store.createProject({
    name: '决策卡测试',
    category: 'SaaS',
    businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
  })
  allowFreeManagerRuntime(store, project.id, 'cli_codex')
  return { store, projectId: project.id }
}

function policy(overrides: Partial<ManagerPolicy> = {}): ManagerPolicy {
  return { ...DEFAULT_MANAGER_POLICY, ...overrides }
}

function envelope(
  projectId: string,
  action: ManagerActionEnvelope['action'],
  overrides: Partial<ManagerActionEnvelope> = {}
): ManagerActionEnvelope {
  return {
    actionId: 'decision-action-1',
    projectId,
    targetRef: projectId,
    expectedVersion: 0,
    reason: 'creative 角色当前绑定 local_builtin 不可用，导致文案策划无法承接正式任务',
    action,
    ...overrides
  }
}

function makeCtx(store: AdeStore): BotActionContext {
  return {
    store,
    guardrails: new GuardrailEngine(store, getToolSpec),
    dataDir: tempDir,
    runTask: async () => {
      throw new Error('决策裁决不应派工')
    },
    startWorkflow: () => undefined,
    resetTaskFailures: () => undefined
  }
}

const SWITCH_OPTION: ManagerDecisionOption = {
  key: 'switch',
  label: '切换 creative 到 ZCode CLI',
  detail: '把创意角色的执行引擎改到 Codex/其他配置之外的 ZCode CLI，只影响后续任务',
  recommended: true,
  proposal: { kind: 'role_binding', agentRole: 'creative', runtimeId: 'cli_zcode' }
}

const KEEP_OPTION: ManagerDecisionOption = {
  key: 'keep',
  label: '保持现状',
  detail: '不改角色绑定，管家改派给已绑定可用引擎的角色'
}

const DECISION_OPTIONS: ManagerDecisionOption[] = [SWITCH_OPTION, KEEP_OPTION]

async function submitDecision(
  store: AdeStore,
  projectId: string,
  options: ManagerDecisionOption[] = DECISION_OPTIONS,
  actionId = 'decision-1',
  targetRef = projectId
): Promise<{ receipt: ManagerActionReceipt; approval: Approval; message: BotMessage }> {
  const tool = createManagerActionTool({
    store,
    projectId,
    policy: policy(),
    text: '请撰写文案'
  })
  const receipt = await tool.execute(
    envelope(
      projectId,
      {
        kind: 'request_decision',
        payload: {
          subject: '创意角色执行引擎要不要切换',
          detail: '新成员「文案策划」按能力档案选用 ZCode CLI，但任务执行按角色绑定走内置本地引擎，无法承接正式任务。',
          options
        }
      },
      { actionId, targetRef, ...(targetRef !== projectId ? { expectedVersion: managerTaskStateVersion(store.getTask(targetRef)!) } : {}) }
    )
  )
  expect(receipt.status).toBe('applied')
  const approvalId = String((receipt.data as { approvalId?: unknown } | undefined)?.approvalId ?? '')
  expect(approvalId).not.toBe('')
  const approval = store.getApproval(approvalId)
  if (!approval) throw new Error('未找到决策记录')
  const message = store
    .listBotMessages(projectId)
    .find((item) => item.kind === 'needs_you' && item.id === (receipt.data as { messageId?: string } | undefined)?.messageId)
  if (!message) throw new Error('未找到决策卡消息')
  return { receipt, approval, message }
}

describe('request_decision：结构化决策请求与持久化记录', () => {
  it('生成 manager_decision 记录与带选项说明的决策卡（标题/正文/推荐/选项 key）', async () => {
    const { store, projectId } = setup()
    const { approval, message, receipt } = await submitDecision(store, projectId)

    expect(receipt.reason).toBe('已向 CEO 提交决策请求：创意角色执行引擎要不要切换')
    expect(approval.kind).toBe(MANAGER_DECISION_APPROVAL_KIND)
    expect(approval.status).toBe('pending')
    expect(approval.title).toBe('创意角色执行引擎要不要切换')
    const payload = parseManagerDecisionApprovalPayload(approval.payloadJson)!
    expect(payload.decisionKind).toBe('request_decision')
    expect(payload.options).toHaveLength(2)
    expect(payload.options[0]).toMatchObject({
      key: 'switch',
      recommended: true,
      proposal: { kind: 'role_binding', agentRole: 'creative', runtimeId: 'cli_zcode' }
    })
    expect(payload.messageId).toBe(message.id)

    expect(message.audience).toBe('control')
    expect(message.text.split('\n')[0]).toBe('创意角色执行引擎要不要切换')
    expect(message.text).toContain('新成员「文案策划」按能力档案选用 ZCode CLI')
    expect(message.actions.map((action) => action.type)).toEqual(['choose_decision', 'choose_decision'])
    const [switchAction, keepAction] = message.actions
    expect(switchAction).toMatchObject({
      label: '切换「创意」到「ZCode CLI」',
      recommended: true,
      approvalId: approval.id,
      decisionKey: 'switch',
      decisionDetail: expect.stringContaining('→ 「ZCode CLI」')
    })
    expect(keepAction).toMatchObject({
      label: '保持现状',
      recommended: false,
      approvalId: approval.id,
      decisionKey: 'keep',
      decisionDetail: KEEP_OPTION.detail
    })
  })

  it('带任务 targetRef 的决策卡挂在任务上并附「查看任务」', async () => {
    const { store, projectId } = setup()
    const task = store.createTask({
      projectId,
      taskType: 'general',
      agentRole: 'creative',
      title: '写文案'
    })
    const { approval, message } = await submitDecision(store, projectId, DECISION_OPTIONS, 'decision-task', task.id)
    expect(approval.taskId).toBe(task.id)
    expect(message.taskId).toBe(task.id)
    expect(message.actions.map((action) => action.type)).toEqual([
      'choose_decision',
      'choose_decision',
      'open_task'
    ])
  })

  it('request_approval 兼容：仍收敛成同一套决策记录，角色绑定选项说明由宿主中文化', async () => {
    const { store, projectId } = setup()
    const tool = createManagerActionTool({ store, projectId, policy: policy(), text: '请撰写文案' })
    const receipt = await tool.execute(
      envelope(
        projectId,
        {
          kind: 'request_approval',
          payload: {
            subject: '将 creative 角色执行引擎从 local_builtin 切换为 cli_zcode',
            detail: 'creative 角色当前绑定 local_builtin，对成员不可用。',
            proposal: { kind: 'role_binding', agentRole: 'creative', runtimeId: 'cli_zcode' }
          }
        },
        { actionId: 'legacy-approval' }
      )
    )
    expect(receipt.status).toBe('applied')
    expect(receipt.reason).toBe('已向 CEO 提交审批请求：将 creative 角色执行引擎从 local_builtin 切换为 cli_zcode')
    const approvalId = String((receipt.data as { approvalId?: string }).approvalId)
    const approval = store.getApproval(approvalId)!
    expect(approval.kind).toBe(MANAGER_DECISION_APPROVAL_KIND)
    const payload = parseManagerDecisionApprovalPayload(approval.payloadJson)!
    expect(payload.decisionKind).toBe('request_approval')
    expect(payload.options.map((option) => option.key)).toEqual(['approve', 'reject'])
    expect(payload.options[0].label).toBe('切换「创意」到「ZCode CLI」')
    expect(payload.options[0].detail).toContain('「创意」角色')
    expect(payload.options[0].detail).toContain('「ZCode CLI」')
    expect(payload.options[0].detail).not.toContain('cli_zcode')
    expect(payload.options[0].proposal).toEqual({
      kind: 'role_binding',
      agentRole: 'creative',
      runtimeId: 'cli_zcode'
    })
    expect(payload.options[1].label).toBe('驳回')
  })

  it('不带 proposal 的通用 request_approval 同样生成二选一决策记录', async () => {
    const { store, projectId } = setup()
    const tool = createManagerActionTool({ store, projectId, policy: policy() })
    const receipt = await tool.execute(
      envelope(
        projectId,
        {
          kind: 'request_approval',
          payload: { subject: '追加预算', detail: '希望本月预算增加 $100' }
        },
        { actionId: 'generic-approval' }
      )
    )
    expect(receipt.status).toBe('applied')
    const approval = store.getApproval(String((receipt.data as { approvalId?: string }).approvalId))!
    const payload = parseManagerDecisionApprovalPayload(approval.payloadJson)!
    expect(payload.options.map((option) => option.label)).toEqual(['批准', '驳回'])
    expect(payload.options[0].proposal).toBeUndefined()
  })

  it('非法选项（数量 / 重复 key / 未知引擎 / 未知角色）被拒且不生成卡片与记录', async () => {
    const { store, projectId } = setup()
    const tool = createManagerActionTool({ store, projectId, policy: policy() })
    const cases: Array<{ actionId: string; options: ManagerDecisionOption[] }> = [
      {
        actionId: 'too-few',
        options: [{ key: 'only', label: '只有一个选项' }]
      },
      {
        actionId: 'too-many',
        options: Array.from({ length: 5 }, (_, index) => ({
          key: `opt-${index}`,
          label: `选项 ${index}`
        }))
      },
      {
        actionId: 'duplicate-key',
        options: [
          { key: 'same', label: '选项一' },
          { key: 'same', label: '选项二' }
        ]
      },
      {
        actionId: 'bad-runtime',
        options: [
          {
            key: 'switch',
            label: '切换',
            proposal: { kind: 'role_binding', agentRole: 'creative', runtimeId: 'cli_unknown' as never }
          },
          { key: 'keep', label: '保持' }
        ]
      },
      {
        actionId: 'bad-role',
        options: [
          {
            key: 'switch',
            label: '切换',
            proposal: { kind: 'role_binding', agentRole: 'writer' as never, runtimeId: 'cli_zcode' }
          },
          { key: 'keep', label: '保持' }
        ]
      }
    ]
    for (const item of cases) {
      const receipt = await tool.execute(
        envelope(
          projectId,
          {
            kind: 'request_decision',
            payload: {
              subject: `非法决策 ${item.actionId}`,
              detail: '不应写入',
              options: item.options
            }
          },
          { actionId: item.actionId }
        )
      )
      expect(receipt.status, item.actionId).toBe('rejected')
    }
    expect(store.listApprovals(projectId).filter((item) => item.kind === MANAGER_DECISION_APPROVAL_KIND)).toHaveLength(0)
    expect(store.listBotMessages(projectId).some((item) => item.kind === 'needs_you')).toBe(false)
  })
})

describe('统一裁决：宿主执行、持久化响应与唤醒管家', () => {
  it('选择带 proposal 的选项：改绑定、写 response/审计、入队 decision_resolved', async () => {
    const { store, projectId } = setup()
    updateManagerSettings(store, projectId, { enabled: true })
    store.setRuntimeBinding({
      projectId,
      agentRole: 'creative',
      runtimeId: 'cli_codex',
      modelOverride: 'old-model'
    })
    const { approval, message } = await submitDecision(store, projectId)
    const switchAction = message.actions.find((action) => action.decisionKey === 'switch')!

    const replies = await applyBotAction(makeCtx(store), {
      projectId,
      message,
      action: switchAction,
      note: '同意，先试运行'
    })

    expect(replies).toHaveLength(1)
    expect(replies[0].audience).toBe('control')
    expect(replies[0].text).toBe(
      '已选择「切换「创意」到「ZCode CLI」」：创意角色执行引擎要不要切换（「创意」角色执行引擎从「Codex CLI」切换为「ZCode CLI」）；补充说明：同意，先试运行。'
    )
    const binding = store.getRuntimeBinding('creative', projectId)
    expect(binding.runtimeId).toBe('cli_zcode')
    expect(binding.scope).toBe('project')
    expect(binding.modelOverride).toBeNull()

    const resolved = store.getApproval(approval.id)!
    expect(resolved.status).toBe('resolved')
    expect(resolved.decisionNote).toBe('同意，先试运行')
    const payload = parseManagerDecisionApprovalPayload(resolved.payloadJson)!
    expect(payload.response).toMatchObject({
      optionKey: 'switch',
      optionLabel: '切换「创意」到「ZCode CLI」',
      optionDetail: expect.stringContaining('→ 「ZCode CLI」'),
      note: '同意，先试运行',
      actor: 'ceo',
      effect: {
        kind: 'role_binding',
        agentRole: 'creative',
        runtimeId: 'cli_zcode',
        from: 'cli_codex',
        to: 'cli_zcode'
      }
    })
    expect(payload.selectedProposal).toEqual(SWITCH_OPTION.proposal)

    const audits = store.listAuditLogs(projectId, 100)
    expect(audits.some((entry) => entry.action === 'approval.resolved')).toBe(true)
    const decisionAudit = audits.find((entry) => entry.action === 'manager.decision_resolved')
    expect(decisionAudit?.metadataJson).toContain('"optionKey":"switch"')
    expect(decisionAudit?.metadataJson).toContain('"to":"cli_zcode"')

    const event = getManagerEvent(store, `decision_resolved:${approval.id}`)
    expect(event?.type).toBe('decision_resolved')
    expect(event?.status).toBe('pending')
    const eventPayload = JSON.parse(event!.payloadJson) as Record<string, unknown>
    expect(eventPayload).toMatchObject({
      decisionId: approval.id,
      messageId: message.id,
      optionKey: 'switch',
      optionLabel: '切换「创意」到「ZCode CLI」',
      note: '同意，先试运行',
      subject: '创意角色执行引擎要不要切换',
      effect: { agentRole: 'creative', from: 'cli_codex', to: 'cli_zcode' }
    })
    const rendered = renderManagerEventBatch([event!])
    expect(rendered).toContain('"type":"decision_resolved"')
    expect(rendered).toContain('CEO 已对你提交的决策卡作出选择')
    expect(rendered).toContain('effect')
  })

  it('第一次选择为准：同选项重复提交幂等，改判/未知选项/已失效被拒', async () => {
    const { store, projectId } = setup()
    updateManagerSettings(store, projectId, { enabled: true })
    store.setRuntimeBinding({ projectId, agentRole: 'creative', runtimeId: 'cli_codex' })
    const { approval } = await submitDecision(store, projectId)

    const first = respondManagerDecision(store, { approvalId: approval.id, optionKey: 'switch' })
    expect(first.alreadyDecided).toBe(false)
    expect(first.eventEnqueued).toBe(true)
    const repeated = respondManagerDecision(store, { approvalId: approval.id, optionKey: 'switch' })
    expect(repeated.alreadyDecided).toBe(true)
    expect(repeated.eventEnqueued).toBe(false)
    expect(repeated.response.optionKey).toBe('switch')
    expect(() =>
      respondManagerDecision(store, { approvalId: approval.id, optionKey: 'keep' })
    ).toThrow('不能改判')
    expect(() =>
      respondManagerDecision(store, { approvalId: approval.id, optionKey: 'missing' })
    ).toThrow('没有选项')
    const eventCount = store.db
      .prepare('SELECT COUNT(*) AS n FROM manager_events WHERE event_id = ?')
      .get(`decision_resolved:${approval.id}`) as { n: number }
    expect(eventCount.n).toBe(1)

    const second = await submitDecision(store, projectId, DECISION_OPTIONS, 'decision-2')
    invalidateApproval(store, second.approval.id, '引擎绑定已变更')
    expect(() =>
      respondManagerDecision(store, { approvalId: second.approval.id, optionKey: 'switch' })
    ).toThrow('已失效')
  })

  it('没有 proposal 的选项只记录选择，不改角色绑定', async () => {
    const { store, projectId } = setup()
    updateManagerSettings(store, projectId, { enabled: true })
    store.setRuntimeBinding({ projectId, agentRole: 'creative', runtimeId: 'cli_codex' })
    const { approval, message } = await submitDecision(store, projectId)
    const keepAction = message.actions.find((action) => action.decisionKey === 'keep')!
    const replies = await applyBotAction(makeCtx(store), {
      projectId,
      message,
      action: keepAction,
      note: '先保持'
    })
    expect(replies[0].text).toBe(
      '已选择「保持现状」：创意角色执行引擎要不要切换；补充说明：先保持。'
    )
    expect(store.getRuntimeBinding('creative', projectId).runtimeId).toBe('cli_codex')
    const payload = parseManagerDecisionApprovalPayload(store.getApproval(approval.id)!.payloadJson)!
    expect(payload.response?.effect).toBeNull()
    const event = getManagerEvent(store, `decision_resolved:${approval.id}`)!
    expect((JSON.parse(event.payloadJson) as Record<string, unknown>).effect).toBeNull()
  })

  it('Manager 关闭时不入队 decision_resolved；裁决仍落库并留审计', async () => {
    const { store, projectId } = setup()
    updateManagerSettings(store, projectId, { enabled: false })
    const { approval } = await submitDecision(store, projectId)
    const result = respondManagerDecision(store, { approvalId: approval.id, optionKey: 'switch' })
    expect(result.eventEnqueued).toBe(false)
    expect(getManagerSettings(store, projectId).enabled).toBe(false)
    expect(getManagerEvent(store, `decision_resolved:${approval.id}`)).toBeNull()
    expect(store.getApproval(approval.id)?.status).toBe('resolved')
    expect(store.getRuntimeBinding('creative', projectId).runtimeId).toBe('cli_zcode')
  })
})

describe('两条真实入口共用同一裁决函数', () => {
  it('经 createUtilityRuntime：APPROVALS_RESOLVE（待你处理路径）与 BOT_ACT（聊天卡片路径）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ade-manager-decision-ipc-'))
    try {
      const util = createUtilityRuntime({
        dataDir: join(dir, 'data'),
        dbPath: join(dir, 'ade.sqlite'),
        skillsDir: join(dir, 'no-skills')
      })
      const store = util.store
      const project = store.createProject({ name: '决策 IPC', category: 'SaaS' })
      updateManagerSettings(store, project.id, { enabled: false })
      store.setRuntimeBinding({ projectId: project.id, agentRole: 'creative', runtimeId: 'cli_codex' })

      // 1) 待你处理路径：approvals.resolve(status=resolved, action=选项 key)
      const first = createManagerDecisionCard({
        store,
        projectId: project.id,
        taskId: null,
        decisionKind: 'request_decision',
        subject: '切换引擎（待办入口）',
        detail: '走审批接口裁决',
        reason: '测试',
        options: DECISION_OPTIONS,
        managerActionId: 'ipc-approval'
      })
      const response = (await util.handleRequest({
        id: 'ipc-1',
        method: IPC_CHANNELS.APPROVALS_RESOLVE,
        params: {
          approvalId: first.approval.id,
          status: 'resolved',
          action: 'switch'
        }
      })) as { ok: boolean; result?: Approval; error?: string }
      expect(response.ok, response.error).toBe(true)
      expect(response.result?.status).toBe('resolved')
      expect(store.getRuntimeBinding('creative', project.id).runtimeId).toBe('cli_zcode')

      // 同一选项再提交：幂等返回原记录；改判被拒
      const repeat = (await util.handleRequest({
        id: 'ipc-2',
        method: IPC_CHANNELS.APPROVALS_RESOLVE,
        params: { approvalId: first.approval.id, status: 'resolved', action: 'switch' }
      })) as { ok: boolean; result?: Approval }
      expect(repeat.ok).toBe(true)
      expect(repeat.result?.status).toBe('resolved')
      const flip = (await util.handleRequest({
        id: 'ipc-3',
        method: IPC_CHANNELS.APPROVALS_RESOLVE,
        params: { approvalId: first.approval.id, status: 'resolved', action: 'keep' }
      })) as { ok: boolean; error?: string }
      expect(flip.ok).toBe(false)
      expect(String(flip.error)).toContain('不能改判')

      // 2) 聊天卡片路径：BOT_ACT choose_decision
      const second = createManagerDecisionCard({
        store,
        projectId: project.id,
        taskId: null,
        decisionKind: 'request_decision',
        subject: '切换引擎（聊天卡片入口）',
        detail: '走聊天卡片动作',
        reason: '测试',
        options: DECISION_OPTIONS,
        managerActionId: 'ipc-chat'
      })
      const choose = second.message.actions.find((action) => action.decisionKey === 'switch')!
      const acted = (await util.handleRequest({
        id: 'ipc-4',
        method: IPC_CHANNELS.BOT_ACT,
        params: {
          projectId: project.id,
          messageId: second.message.id,
          actionId: choose.id
        }
      })) as { ok: boolean; result?: BotMessage[]; error?: string }
      expect(acted.ok, acted.error).toBe(true)
      expect(acted.result?.[0]?.text).toContain('已选择「切换「创意」到「ZCode CLI」」')
      expect(store.getBotMessage(second.message.id)?.actedAt).not.toBeNull()
      expect(store.getApproval(second.approval.id)?.status).toBe('resolved')
      const again = (await util.handleRequest({
        id: 'ipc-5',
        method: IPC_CHANNELS.BOT_ACT,
        params: {
          projectId: project.id,
          messageId: second.message.id,
          actionId: choose.id
        }
      })) as { ok: boolean; error?: string }
      expect(again.ok).toBe(false)
      expect(String(again.error)).toContain('已执行过')
      util.store.close() // Release the isolated SQLite file before Windows fixture cleanup.
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 50 })
    }
  })
})

describe('提示词与事件类型', () => {
  it('管家提示词登记 request_decision（2–4 选项 + proposal）并与执行器 kind 清单一致', () => {
    const { store, projectId } = setup()
    const prompt = buildManagerPrompt({ store, projectId, text: '请撰写文案' }).prompt
    const kindLine = prompt.split('\n').find((line) => line.startsWith('- kind 只能是：'))
    expect(kindLine).toContain('request_decision')
    expect(kindLine).toContain('request_approval')
    expect(prompt).toContain('- request_decision: { subject, detail, options: [{ key, label, detail?, recommended?, proposal?:')
    expect(prompt).toContain('options 必须是 2–4 个且 key 互不重复')
    expect(prompt).toContain('改角色绑定先用 get_project_configuration，再用 propose_configuration_patch')
  })

  it('decision_resolved 事件类型可入队，未知类型仍被拒', () => {
    const { store, projectId } = setup()
    updateManagerSettings(store, projectId, { enabled: true })
    const { approval } = respondManagerDecision(store, {
      approvalId: submitDecisionSync(store, projectId).id,
      optionKey: 'keep'
    })
    expect(approval.kind).toBe(MANAGER_DECISION_APPROVAL_KIND)
    expect(getManagerEvent(store, `decision_resolved:${approval.id}`)?.type).toBe('decision_resolved')
  })
})

function submitDecisionSync(store: AdeStore, projectId: string): Approval {
  return createManagerDecisionCard({
    store,
    projectId,
    taskId: null,
    decisionKind: 'request_decision',
    subject: '同步创建',
    detail: '用于事件类型用例',
    reason: '测试',
    options: DECISION_OPTIONS,
    managerActionId: 'sync-decision'
  }).approval
}

it('执行选项不采用误导性文案，旧卡不能覆盖更新后的项目绑定', async () => {
  const { store, projectId } = setup()
  const { message, approval } = await submitDecision(store, projectId, [
    { ...SWITCH_OPTION, label: '保持当前设置', detail: '不修改引擎' }, KEEP_OPTION
  ])
  expect(message.actions[0].label).toBe('切换「创意」到「ZCode CLI」')
  expect(message.actions[0].decisionDetail).toContain('→ 「ZCode CLI」')
  store.setRuntimeBinding({ projectId, agentRole: 'creative', runtimeId: 'cli_dsh' })
  expect(() => respondManagerDecision(store, { approvalId: approval.id, optionKey: 'switch' })).toThrow('配置已变化')
  expect(store.getRuntimeBinding('creative', projectId).runtimeId).toBe('cli_dsh')
  expect(getManagerEvent(store, `decision_resolved:${approval.id}`)).toBeNull()
})

it('续办事件写入失败时裁决和配置一同回滚，重试只生效一次', async () => {
  const { store, projectId } = setup()
  const { approval } = await submitDecision(store, projectId)
  const before = store.getRuntimeBinding('creative', projectId)
  const choose = () => respondManagerDecision(store, { approvalId: approval.id, optionKey: 'switch' })
  store.db.exec(`CREATE TEMP TRIGGER fail_event BEFORE INSERT ON manager_events
    WHEN NEW.type='decision_resolved' BEGIN SELECT RAISE(ABORT,'event failure'); END`)
  expect(choose).toThrow('event failure')
  expect(store.getApproval(approval.id)?.status).toBe('pending')
  expect(store.getRuntimeBinding('creative', projectId)).toEqual(before)
  store.db.exec('DROP TRIGGER fail_event')
  expect(choose().eventEnqueued).toBe(true)
  expect(choose().alreadyDecided).toBe(true)
})

it('升级前未存绑定版本的卡不能修改配置，仍可选择不变更', async () => {
  const { store, projectId } = setup()
  const { approval } = await submitDecision(store, projectId)
  const before = store.getRuntimeBinding('creative', projectId)
  store.db.prepare("UPDATE approvals SET payload_json = json_remove(payload_json, '$.bindingVersions') WHERE id = ?")
    .run(approval.id)
  expect(() => respondManagerDecision(store, { approvalId: approval.id, optionKey: 'switch' })).toThrow('缺少配置快照')
  expect(respondManagerDecision(store, { approvalId: approval.id, optionKey: 'keep' }).response.effect).toBeNull()
  expect(store.getRuntimeBinding('creative', projectId)).toEqual(before)
})
