/**
 * V1.5「CEO 看得懂的错误与不再误报的结果待核对」用例（规格 §3）。
 *
 * A 组：错误解释器是纯函数，按规格表顺序给一句人话，原文一个字不改地留在 detail；
 * B 组：暂停卡先说人话，本来就是中文或原文为空时逐字不变；
 * C 组：交接视图只在读取时不再把「回合已结束的管家模型调用」算作在途未知，不写库；
 * D 组：不变量（schema 不升、指纹输入不变、设置页仍见原文）。
 *
 * 测试里的事件、任务与请求 id 都是假 id，不指向任何真实数据。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Task } from '../../shared/contracts'
import { explainManagerError } from '../bot/manager-error-explainer'
import { postManagerEventBlockedCard } from '../bot/manager-events'
import {
  claimManagerEvents,
  enqueueManagerEvent,
  failManagerEvents,
  getManagerEvent,
  listManagerEventsNeedingManual,
  type ManagerEventRecord
} from '../db/manager-events'
import { SCHEMA_VERSION } from '../db/schema'
import { AdeStore } from '../db/store'
import { buildTaskHandoff, getTaskHandoff } from '../db/task-handoffs'
import { sessionAdapterConfigDigest } from '../agent-session/session-adapter-verification'

let tempDir: string
const stores: AdeStore[] = []

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'ade-ceo-error-handoff-'))
})

afterEach(() => {
  for (const store of stores.splice(0)) {
    try {
      store.close()
    } catch {
      // already closed
    }
  }
  rmSync(tempDir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
})

const T0 = Date.parse('2026-12-15T10:00:00.000Z')
const iso = (ms: number): string => new Date(ms).toISOString()

function setup(): { store: AdeStore; projectId: string } {
  const store = new AdeStore(':memory:')
  stores.push(store)
  const project = store.createProject({
    name: 'CEO 错误与交接测试',
    category: 'SaaS',
    businessProfile: { domain: 'saas_growth', goal: null, purpose: 'promotion' }
  })
  return { store, projectId: project.id }
}

/** 造一条已转人工阻塞的事件：lastError 与 attemptCount 与真实失败路径一致。 */
function seedBlockedEvent(
  store: AdeStore,
  projectId: string,
  options: { eventId: string; lastError: string | null; ref?: string }
): ManagerEventRecord {
  enqueueManagerEvent(store, projectId, {
    eventId: options.eventId,
    type: 'task_failed',
    ref: options.ref ?? 'msg-1',
    occurredAt: iso(T0),
    stateVersion: 1
  })
  const [claim] = claimManagerEvents(store, projectId, [options.eventId], 'turn-seed')
  failManagerEvents(store, projectId, [claim!], { error: options.lastError ?? '', manual: true })
  if (options.lastError === null) {
    // failManagerEvents 写不出 NULL；失败原因未记录的行（真实的「原文为空」）就是 last_error 为 NULL
    store.db.prepare('UPDATE manager_events SET last_error = NULL WHERE event_id = ?').run(options.eventId)
  }
  return getManagerEvent(store, options.eventId)!
}

/** 改动前（基线）的卡片文本，用于「逐字一致」比对。 */
function baselineCardText(event: { eventId: string; type: string; ref: string; lastError: string | null; attemptCount: number }): string {
  return [
    'Manager 事件处理已暂停，需要你处理。',
    `事件：${event.eventId}（${event.type}，关联 ${event.ref}）`,
    `原因：${event.lastError ?? '自动处理失败'}`,
    `已自动尝试 ${event.attemptCount} 次。处理完原因后，前往项目看板的「项目设置」重试。`
  ].join('\n')
}

function needsYouCards(store: AdeStore, projectId: string): Array<{ text: string; taskId: string | null; actions: Array<{ type: string }> }> {
  return store.listBotMessages(projectId).filter((message) => message.kind === 'needs_you')
}

/** 真实库里那种检查点条目的形状：管家模型调用费用未知、预占 0、无回执。 */
function managerModelCallUnknown(requestId: string, provider: string): Record<string, unknown> {
  return { requestId, provider, status: 'unknown', reservedUsd: 0, amountUsd: null, receiptRef: null }
}

let checkpointSeq = 0

function insertCheckpoint(
  store: AdeStore,
  projectId: string,
  input: {
    id: string
    taskId: string
    scope: 'manager_event' | 'worker_workspace'
    status: 'active' | 'waiting' | 'completed' | 'cancelled' | 'superseded'
    externalRequests: Array<Record<string, unknown>>
  }
): void {
  const now = new Date().toISOString()
  checkpointSeq += 1
  store.db.prepare(`
    INSERT INTO run_checkpoints (
      id, project_id, task_id, scope, scope_key, seq, attempt_key, status,
      accepted_outputs_json, external_requests_json, pending_actions_json, next_action, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, '[]', NULL, ?, ?)
  `).run(
    input.id,
    projectId,
    input.taskId,
    input.scope,
    `${input.scope}:${projectId}:${input.taskId}`,
    checkpointSeq,
    `attempt-${checkpointSeq}`,
    input.status,
    JSON.stringify(input.externalRequests),
    now,
    now
  )
}

function makeTask(store: AdeStore, projectId: string, title: string): Task {
  return store.createTask({
    projectId,
    title,
    taskType: 'general',
    agentRole: 'coordinator'
  })
}

// ==================== A. 解释器 ====================

describe('V1.5 CEO 错误解释器', () => {
  it('A1 空值给「自动处理失败」，没有建议也没有技术细节', () => {
    for (const raw of [null, undefined, ''] as Array<string | null | undefined>) {
      const explained = explainManagerError(raw)
      expect(explained.summary).toBe('自动处理失败')
      expect(explained.hint).toBeNull()
      expect(explained.detail).toBeNull()
    }
  })

  it('A2 缺密钥的英文原文命中登录行，原文完整留在技术细节', () => {
    const explained = explainManagerError('DEEPSEEK_API_KEY is not set')
    expect(explained.summary).toBe('管家引擎缺少登录授权或密钥')
    expect(explained.hint).toBe('到设置里给这个引擎重新登录，或给管家换一个引擎')
    expect(explained.detail).toBe('DEEPSEEK_API_KEY is not set')
  })

  it('A3 「no API key」同样命中登录行', () => {
    const explained = explainManagerError('no API key for provider route')
    expect(explained.summary).toBe('管家引擎缺少登录授权或密钥')
    expect(explained.detail).toBe('no API key for provider route')
  })

  it('A4 额度类错误命中额度行', () => {
    const explained = explainManagerError('429 Too Many Requests: quota exceeded')
    expect(explained.summary).toBe('管家引擎的额度用完了')
    expect(explained.hint).toBe('等额度恢复，或给管家换一个引擎')
    expect(explained.detail).toBe('429 Too Many Requests: quota exceeded')
  })

  it('A5 超时命中超时行，建议是可以在项目设置里重试', () => {
    const explained = explainManagerError('Request timeout after 60000ms')
    expect(explained.summary).toBe('管家引擎响应超时')
    expect(explained.hint).toBe('可以在项目设置里重试')
    expect(explained.detail).toBe('Request timeout after 60000ms')
  })

  it('A6 「缺少必填字段」先于含汉字规则命中，走格式行', () => {
    const explained = explainManagerError('缺少必填字段 summary 和 body')
    expect(explained.summary).toBe('管家引擎返回的内容不符合宿主约定的格式')
    expect(explained.hint).toBe('这是引擎输出与宿主约定不匹配，不是你的操作问题。可以在项目设置里重试；仍失败就给管家换一个引擎')
    expect(explained.detail).toBe('缺少必填字段 summary 和 body')
  })

  it('A7 RUNTIME_ 前缀命中引擎不可用行', () => {
    const explained = explainManagerError('RUNTIME_UNAVAILABLE: cli_dsh')
    expect(explained.summary).toBe('管家引擎当前不可用')
    expect(explained.hint).toBe('到设置里检查这个引擎的安装与验证状态')
    expect(explained.detail).toBe('RUNTIME_UNAVAILABLE: cli_dsh')
  })

  it('A8 JSON 解析错误命中格式行', () => {
    const explained = explainManagerError('Unexpected token < in JSON at position 0')
    expect(explained.summary).toBe('管家引擎返回的内容不符合宿主约定的格式')
    expect(explained.detail).toBe('Unexpected token < in JSON at position 0')
  })

  it('A9 宿主自己的中文说明原样返回，不套第二层翻译', () => {
    for (const raw of ['费用授权已撤销', 'CLI 超时', 'MANAGER_ACTION_STALE_VERSION：任务状态已变化，请重试']) {
      const explained = explainManagerError(raw)
      expect(explained.summary).toBe(raw)
      expect(explained.hint).toBeNull()
      expect(explained.detail).toBeNull()
    }
  })

  it('A10 无法识别的错误落到兜底行，原文在技术细节里', () => {
    const explained = explainManagerError('flaky failure')
    expect(explained.summary).toBe('自动处理失败（引擎返回了无法识别的错误）')
    expect(explained.hint).toBeNull()
    expect(explained.detail).toBe('flaky failure')
  })

  it('A11 超过 300 字的原文在技术细节里截断并带省略号标记', () => {
    const raw = `DEEPSEEK_API_KEY is not set and ${'a'.repeat(468)}`
    expect(raw.length).toBe(500)
    const explained = explainManagerError(raw)
    const detail = explained.detail ?? ''
    expect([...detail].length).toBe(301)
    expect(detail.endsWith('…')).toBe(true)
    // 截断发生在第 300 个字符处，前面正是原文开头的连续字母段
    expect(detail.endsWith('aa…')).toBe(true)
    expect(detail.startsWith('DEEPSEEK_API_KEY')).toBe(true)
    expect(raw.startsWith(detail.slice(0, -1))).toBe(true)
  })

  it('A12 同时命中登录与额度时登录优先', () => {
    const explained = explainManagerError('unauthorized: quota exceeded for api key')
    expect(explained.summary).toBe('管家引擎缺少登录授权或密钥')
    expect(explained.hint).toBe('到设置里给这个引擎重新登录，或给管家换一个引擎')
  })

  it('A13 纯函数：同样的输入两次调用逐字相同', () => {
    for (const raw of ['DEEPSEEK_API_KEY is not set', '缺少必填字段 summary 和 body', '费用授权已撤销', null, 'flaky failure']) {
      expect(JSON.stringify(explainManagerError(raw))).toBe(JSON.stringify(explainManagerError(raw)))
    }
  })

  it('A14 状态码只在作为独立数字出现时才算：长数字里的 401 / 403 / 429 不触发翻译', () => {
    for (const raw of ['prompt used 14290 tokens', 'request id 14031 rejected by upstream', 'trace 94011']) {
      const explained = explainManagerError(raw)
      expect(explained.summary).toBe('自动处理失败（引擎返回了无法识别的错误）')
      expect(explained.hint).toBeNull()
      expect(explained.detail).toBe(raw)
    }
    // 独立出现的状态码仍然算：前后不是数字即可（斜杠、冒号、空格都行）
    expect(explainManagerError('HTTP/401').summary).toBe('管家引擎缺少登录授权或密钥')
    expect(explainManagerError('upstream returned 403: forbidden').summary).toBe('管家引擎缺少登录授权或密钥')
    expect(explainManagerError('status 429, retry later').summary).toBe('管家引擎的额度用完了')
  })
})

// ==================== B. 暂停卡 ====================

describe('V1.5 暂停卡说人话', () => {
  it('B1 英文技术原文：原因行是人话，建议与技术细节依次跟在后面', () => {
    const { store, projectId } = setup()
    const record = seedBlockedEvent(store, projectId, { eventId: 'ev-b1', lastError: 'DEEPSEEK_API_KEY is not set' })
    postManagerEventBlockedCard(store, record)
    const cards = needsYouCards(store, projectId)
    expect(cards).toHaveLength(1)
    const lines = cards[0]!.text.split('\n')
    expect(lines).toContain('原因：管家引擎缺少登录授权或密钥')
    expect(lines).toContain('建议：到设置里给这个引擎重新登录，或给管家换一个引擎')
    expect(lines).toContain('技术细节（排查用）：DEEPSEEK_API_KEY is not set')
    const indexOf = (prefix: string): number => lines.findIndex((line) => line.startsWith(prefix))
    const reasonAt = indexOf('原因：')
    const hintAt = indexOf('建议：')
    const detailAt = indexOf('技术细节（排查用）：')
    expect(reasonAt).toBeGreaterThanOrEqual(0)
    expect(hintAt).toBeGreaterThan(reasonAt)
    expect(detailAt).toBeGreaterThan(hintAt)
  })

  it('B2 本来就是中文的原因：卡片与改动前逐字一致，没有建议与技术细节行', () => {
    const { store, projectId } = setup()
    const record = seedBlockedEvent(store, projectId, { eventId: 'ev-b2', lastError: '费用授权已撤销：此后不再发起新的自动化调用' })
    postManagerEventBlockedCard(store, record)
    const cards = needsYouCards(store, projectId)
    expect(cards).toHaveLength(1)
    expect(cards[0]!.text).toBe(baselineCardText(record))
    expect(cards[0]!.text).not.toContain('建议：')
    expect(cards[0]!.text).not.toContain('技术细节（排查用）：')
  })

  it('B3 原文为空：卡片与改动前逐字一致', () => {
    const { store, projectId } = setup()
    const record = seedBlockedEvent(store, projectId, { eventId: 'ev-b3', lastError: null })
    postManagerEventBlockedCard(store, record)
    const cards = needsYouCards(store, projectId)
    expect(cards).toHaveLength(1)
    expect(cards[0]!.text).toBe(baselineCardText(record))
  })

  it('B4 事件行、重试行与关联任务的打开动作不变', () => {
    const { store, projectId } = setup()
    const task = makeTask(store, projectId, '关联失败任务')
    const record = seedBlockedEvent(store, projectId, {
      eventId: 'ev-b4',
      lastError: 'Request timeout after 60000ms',
      ref: task.id
    })
    postManagerEventBlockedCard(store, record)
    const cards = needsYouCards(store, projectId)
    expect(cards).toHaveLength(1)
    const lines = cards[0]!.text.split('\n')
    expect(lines).toContain(`事件：ev-b4（task_failed，关联 ${task.id}）`)
    expect(lines).toContain('已自动尝试 1 次。处理完原因后，前往项目看板的「项目设置」重试。')
    expect(cards[0]!.taskId).toBe(task.id)
    expect(cards[0]!.actions.some((action) => action.type === 'open_task')).toBe(true)
  })

  it('B5 缺少必填字段：原因行是人话，原文降为技术细节', () => {
    const { store, projectId } = setup()
    const record = seedBlockedEvent(store, projectId, { eventId: 'ev-b5', lastError: '缺少必填字段 summary 和 body' })
    postManagerEventBlockedCard(store, record)
    const cards = needsYouCards(store, projectId)
    expect(cards).toHaveLength(1)
    const lines = cards[0]!.text.split('\n')
    expect(lines).toContain('原因：管家引擎返回的内容不符合宿主约定的格式')
    expect(lines).toContain('技术细节（排查用）：缺少必填字段 summary 和 body')
    expect(cards[0]!.text).not.toContain('原因：缺少必填字段')
  })
})

// ==================== C. 交接视图 ====================

describe('V1.5 交接视图不再误报管家模型调用', () => {
  it('C1 已完成检查点上的 manager_model_call 未知不再算在途', () => {
    const { store, projectId } = setup()
    const task = makeTask(store, projectId, '已收口任务')
    insertCheckpoint(store, projectId, {
      id: 'cp-c1',
      taskId: task.id,
      scope: 'manager_event',
      status: 'completed',
      externalRequests: [managerModelCallUnknown('manager_model_call:turn-t1:1', 'stub_engine')]
    })
    const view = buildTaskHandoff(store, projectId, task.id)
    expect(view.unknownInFlight).toEqual([])
    expect(view.unknownInFlight.some((item) => item.kind === 'external_request')).toBe(false)
  })

  it('C1b 已取消与已取代的检查点同样不算在途', () => {
    const { store, projectId } = setup()
    const task = makeTask(store, projectId, '多检查点任务')
    for (const status of ['cancelled', 'superseded'] as const) {
      insertCheckpoint(store, projectId, {
        id: `cp-c1-${status}`,
        taskId: task.id,
        scope: 'manager_event',
        status,
        externalRequests: [managerModelCallUnknown(`manager_model_call:turn-${status}:1`, 'stub_engine')]
      })
    }
    const view = buildTaskHandoff(store, projectId, task.id)
    expect(view.unknownInFlight).toEqual([])
  })

  it('C2 回合还在进行（active / waiting）时管家模型的未知照旧列出', () => {
    const { store, projectId } = setup()
    const task = makeTask(store, projectId, '进行中任务')
    for (const status of ['active', 'waiting'] as const) {
      insertCheckpoint(store, projectId, {
        id: `cp-c2-${status}`,
        taskId: task.id,
        scope: 'manager_event',
        status,
        externalRequests: [managerModelCallUnknown(`manager_model_call:turn-c2-${status}:1`, 'stub_engine')]
      })
    }
    const view = buildTaskHandoff(store, projectId, task.id)
    expect(view.unknownInFlight).toHaveLength(2)
    for (const item of view.unknownInFlight) {
      expect(item.kind).toBe('external_request')
      expect(item.label).toBe('stub_engine 结果待核对')
      expect(item.reason).toBe('外部请求状态为 unknown，不得重复发起')
    }
  })

  it('C3 已完成检查点上非管家的业务外部请求仍在清单里', () => {
    const { store, projectId } = setup()
    const task = makeTask(store, projectId, '有发布请求的任务')
    insertCheckpoint(store, projectId, {
      id: 'cp-c3',
      taskId: task.id,
      scope: 'worker_workspace',
      status: 'completed',
      externalRequests: [
        { requestId: 'req-publish-1', provider: 'mmx', status: 'unknown', reservedUsd: 1, amountUsd: null, receiptRef: null }
      ]
    })
    const view = buildTaskHandoff(store, projectId, task.id)
    expect(view.unknownInFlight).toHaveLength(1)
    expect(view.unknownInFlight[0]).toMatchObject({
      kind: 'external_request',
      id: 'cp-c3:req-publish-1',
      label: 'mmx 结果待核对'
    })
  })

  it('C4 费用预占待对账照旧列出', () => {
    const { store, projectId } = setup()
    const task = makeTask(store, projectId, '有预占的任务')
    const now = new Date().toISOString()
    store.db.prepare(`
      INSERT INTO production_cost_reservations (
        id, project_id, task_id, tool_name, provider, operation_key, max_usd, estimate_usd,
        cap_evidence_ref, created_at, status, expires_at, updated_at
      ) VALUES ('resv-c4', ?, ?, 'video', 'mmx', 'op-c4', 1, 1, 'cap-c4', ?, 'reserved', ?, ?)
    `).run(projectId, task.id, now, new Date(Date.now() + 86_400_000).toISOString(), now)
    const view = buildTaskHandoff(store, projectId, task.id)
    expect(view.unknownInFlight.some((item) => item.kind === 'reservation' && item.label === 'mmx 费用预占待对账')).toBe(true)
  })

  it('C5 停止结果未核实照旧列出', () => {
    const { store, projectId } = setup()
    const task = makeTask(store, projectId, '停止未确认的任务')
    store.db.prepare("UPDATE tasks SET blocked_reason = ? WHERE id = ?")
      .run('停止未确认（外部请求未回执）', task.id)
    const view = buildTaskHandoff(store, projectId, task.id)
    expect(view.unknownInFlight.some((item) => item.kind === 'stop' && item.label === '停止结果未核实')).toBe(true)
    expect(view.stopBlocked).toBe(true)
  })

  it('C6 读取交接不写库：检查点原文与各表行数逐字不变', () => {
    const { store, projectId } = setup()
    const task = makeTask(store, projectId, '只读交接任务')
    insertCheckpoint(store, projectId, {
      id: 'cp-c6',
      taskId: task.id,
      scope: 'manager_event',
      status: 'completed',
      externalRequests: [managerModelCallUnknown('manager_model_call:turn-c6:1', 'stub_engine')]
    })
    insertCheckpoint(store, projectId, {
      id: 'cp-c6-worker',
      taskId: task.id,
      scope: 'worker_workspace',
      status: 'waiting',
      externalRequests: [
        { requestId: 'req-publish-2', provider: 'mmx', status: 'unknown', reservedUsd: 1, amountUsd: null, receiptRef: null }
      ]
    })
    const snapshotBefore = store.db
      .prepare('SELECT id, external_requests_json, status, scope FROM run_checkpoints ORDER BY id')
      .all()
    const tableCountsBefore = ['run_checkpoints', 'task_handoffs', 'bot_messages', 'audit_logs', 'production_cost_reservations']
      .map((table) => ({ table, n: Number((store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n) }))

    const view = getTaskHandoff(store, projectId, task.id)

    const snapshotAfter = store.db
      .prepare('SELECT id, external_requests_json, status, scope FROM run_checkpoints ORDER BY id')
      .all()
    expect(snapshotAfter).toEqual(snapshotBefore)
    const tableCountsAfter = ['run_checkpoints', 'task_handoffs', 'bot_messages', 'audit_logs', 'production_cost_reservations']
      .map((table) => ({ table, n: Number((store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n) }))
    expect(tableCountsAfter).toEqual(tableCountsBefore)
    // worker 检查点上的业务请求不受影响，管家调用被排除
    expect(view.current.unknownInFlight.map((item) => item.id)).toEqual(['cp-c6-worker:req-publish-2'])
  })

  it('C7 已交付任务带真实形状的种子：在途未知为空数组', () => {
    const { store, projectId } = setup()
    const task = makeTask(store, projectId, '已交付任务')
    store.db.prepare("UPDATE tasks SET status = 'done' WHERE id = ?").run(task.id)
    insertCheckpoint(store, projectId, {
      id: 'cp-c7',
      taskId: task.id,
      scope: 'manager_event',
      status: 'completed',
      externalRequests: [
        managerModelCallUnknown('manager_model_call:turn-c7:1', 'stub_engine'),
        managerModelCallUnknown('manager_model_call:turn-c7:2', 'stub_engine')
      ]
    })
    const result = getTaskHandoff(store, projectId, task.id)
    expect(result.current.unknownInFlight).toEqual([])
    expect(Array.isArray(result.current.unknownInFlight)).toBe(true)
  })
})

// ==================== D. 不变量 ====================

describe('V1.5 不变量', () => {
  it('D2 schema 不升、会话适配器指纹的输入名单不变', () => {
    expect(SCHEMA_VERSION).toBe(60)
    // 钉住摘要的负载格式：换了输入名单或拼装方式，这个值就会变
    expect(sessionAdapterConfigDigest({ mcpToolNames: ['probe_tool_a', 'probe_tool_b'] }))
      .toBe('sha256:f4540485011fa692af6c6fe92dd25ab170ba6385d5e21aef5e0ca3c0c08b43ab')
  })

  it('D3 设置页读到的 lastError 仍是原文，不经解释器改写', () => {
    const { store, projectId } = setup()
    seedBlockedEvent(store, projectId, { eventId: 'ev-d3', lastError: 'DEEPSEEK_API_KEY is not set' })
    const blocked = listManagerEventsNeedingManual(store, projectId)
    expect(blocked).toHaveLength(1)
    expect(blocked[0]!.lastError).toBe('DEEPSEEK_API_KEY is not set')
  })
})
