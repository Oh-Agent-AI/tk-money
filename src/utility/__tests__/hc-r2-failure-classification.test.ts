import { describe, expect, it } from 'vitest'
import { MANAGER_ERROR_CODES } from '../../shared/manager-contracts'
import { managerTurnOutcome, thrownManagerTurnOutcome } from '../bot/manager-events'
import type { ManagerTurnResult } from '../bot/manager-turn'

function failedResult(error: NonNullable<ManagerTurnResult['error']>): ManagerTurnResult {
  return {
    projectId: 'project',
    reply: null,
    receipts: [],
    readReceipts: [],
    questions: [],
    claims: [],
    rejectedClaims: [],
    warnings: [],
    continuation: null,
    complete: false,
    stopReason: null,
    budgetState: { modelCalls: 0, toolActions: 0, costUsd: 0, startedAtMs: 0 },
    steps: [],
    error
  }
}

describe('HC-02 Manager 失败分类优先使用结构化事实', () => {
  it('把带 401/403 毫秒耗时的超时按可重试处理，不把自由文本里的数字当 HTTP 状态', () => {
    expect(thrownManagerTurnOutcome(new Error('request timed out after 401 ms'))).toMatchObject({
      kind: 'retryable'
    })
    expect(thrownManagerTurnOutcome(new Error('request timed out after 403 ms'))).toMatchObject({
      kind: 'retryable'
    })
    expect(managerTurnOutcome(failedResult({
      code: MANAGER_ERROR_CODES.CAPABILITY_UNAVAILABLE,
      reason: '模型调用失败：request timed out after 401 ms'
    }))).toMatchObject({ kind: 'retryable' })
  })

  it('只把 auth 当独立词处理，author 等普通文本不误判', () => {
    expect(thrownManagerTurnOutcome(new Error('author metadata was not written'))).toMatchObject({
      kind: 'retryable'
    })
    expect(thrownManagerTurnOutcome(new Error('authentication expired'))).toMatchObject({
      kind: 'manual'
    })
  })

  it('明确 HTTP 401/403 或结构化状态仍进入人工认证处理', () => {
    expect(thrownManagerTurnOutcome(new Error('HTTP 401 Unauthorized'))).toMatchObject({
      kind: 'manual'
    })
    expect(thrownManagerTurnOutcome(new Error('HTTP 403 Forbidden'))).toMatchObject({
      kind: 'manual'
    })
    expect(thrownManagerTurnOutcome({ message: 'upstream refused the request', statusCode: 401 })).toMatchObject({
      kind: 'manual'
    })
    expect(managerTurnOutcome(failedResult({
      code: MANAGER_ERROR_CODES.CAPABILITY_UNAVAILABLE,
      reason: '模型调用失败：网关拒绝',
      httpStatus: 403
    }))).toMatchObject({ kind: 'manual' })
  })

  it('结构化状态优先于文案：明确的非认证 HTTP 状态不被 "HTTP 401" 文案覆盖', () => {
    expect(thrownManagerTurnOutcome({
      message: 'upstream sent HTTP 401 failure but proxy reported final status',
      statusCode: 502
    })).toMatchObject({ kind: 'retryable' })
  })

  it('保留既有计费、权限、运行时未安装的人工处理规则', () => {
    expect(thrownManagerTurnOutcome(new Error('额度不足，请补充授权'))).toMatchObject({ kind: 'manual' })
    expect(thrownManagerTurnOutcome(new Error('运行时 cli_codex 未安装'))).toMatchObject({ kind: 'manual' })
  })
})
