import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ChatSendChannel, UncertainSendReceipt } from '../../shared/chat/send-contract'
import {
  completeChatSendRequest,
  failChatSendRequestBeforeDispatch,
  getChatSendRequest,
  getChatSendRequestById,
  insertChatSendRequest,
  markChatSendRequestDispatched,
  markChatSendRequestUncertain,
  resetChatSendRequestForRetry,
  setChatSendRequestUserRef,
  type ChatSendRequestRecord
} from '../db/chat-send-requests'

export class ChatSendIdempotencyError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(`${code}: ${message}`)
    this.name = 'ChatSendIdempotencyError'
  }
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null'
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item === undefined ? null : item)).join(',')}]`
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`
}

export function hashChatSendPayload(payload: unknown): string {
  return createHash('sha256').update(stableStringify(payload)).digest('hex')
}

export interface ChatSendExecutionContext {
  readonly turnId: string | null
  readonly userRefId: string | null
  isDispatched(): boolean
  markDispatched(): void
  resetDispatched(): void
  setUserRefId(userRefId: string): void
}

export type ChatSendReconcileResult<T> =
  | { status: 'completed'; result: T }
  | { status: 'not_executed' }
  | { status: 'uncertain'; reason?: string }

export type ChatSendExecutionResult<T> =
  | {
      status: 'completed'
      result: T
      replayed: boolean
      turnId: string | null
      userRefId: string | null
    }
  | {
      status: 'uncertain'
      receipt: UncertainSendReceipt
      turnId: string | null
      userRefId: string | null
    }

export interface ExecuteChatSendIdempotentOptions<T> {
  db: DatabaseSync
  channel: ChatSendChannel
  scope: string
  projectId: string
  clientRequestId: string
  payload: unknown
  turnId?: string | null
  execute: (context: ChatSendExecutionContext) => Promise<T>
  /** 返回非空字符串表示结果虽正常 resolve 但回执/终态未确认，应记为 uncertain。 */
  uncertainReason?: (result: T) => string | null
  /** 只读对账钩子：命中 dispatched/uncertain 且本进程无在途请求时调用，绝不重新调用模型。 */
  reconcileDispatched?: (record: ChatSendRequestRecord) => Promise<ChatSendReconcileResult<T>>
}

const inFlightByDb = new WeakMap<
  DatabaseSync,
  Map<string, { payloadHash: string; promise: Promise<ChatSendExecutionResult<unknown>> }>
>()

function uncertainReceipt(clientRequestId: string, detail: string): UncertainSendReceipt {
  return {
    sendState: 'uncertain',
    clientRequestId,
    reasonCode: 'DISPATCH_RECEIPT_UNKNOWN',
    message: `请求已发出但回执未确认，请先刷新或核对会话结果，不要直接重发${detail ? `（${detail}）` : ''}`
  }
}

function conflict(clientRequestId: string): never {
  throw new ChatSendIdempotencyError(
    'REQUEST_CONFLICT',
    `同一 clientRequestId 被用于不同载荷：${clientRequestId}`
  )
}

export function executeChatSendIdempotent<T>(
  options: ExecuteChatSendIdempotentOptions<T>
): Promise<ChatSendExecutionResult<T>> {
  const clientRequestId = options.clientRequestId.trim()
  if (!clientRequestId) {
    return Promise.reject(
      new ChatSendIdempotencyError('CHAT_SEND_REQUEST_ID_REQUIRED', 'clientRequestId 不能为空')
    )
  }
  const key = JSON.stringify([
    options.channel,
    options.scope,
    options.projectId,
    clientRequestId
  ])
  const payloadHash = hashChatSendPayload(options.payload)
  let inflightMap = inFlightByDb.get(options.db)
  if (!inflightMap) {
    inflightMap = new Map()
    inFlightByDb.set(options.db, inflightMap)
  }
  const inFlightSends: Map<
    string,
    { payloadHash: string; promise: Promise<ChatSendExecutionResult<unknown>> }
  > = inflightMap

  const existingFlight = inFlightSends.get(key)
  if (existingFlight) {
    if (existingFlight.payloadHash !== payloadHash) {
      return Promise.reject(conflict(clientRequestId))
    }
    return existingFlight.promise as Promise<ChatSendExecutionResult<T>>
  }

  const { db } = options
  const promise: Promise<ChatSendExecutionResult<T>> = Promise.resolve()
    .then<ChatSendExecutionResult<T>>(async (): Promise<ChatSendExecutionResult<T>> => {
      const findRow = (): ChatSendRequestRecord | null =>
        getChatSendRequest(db, {
          channel: options.channel,
          scope: options.scope,
          projectId: options.projectId,
          clientRequestId
        })

      let record = findRow()
      if (record && record.payloadHash !== payloadHash) conflict(clientRequestId)

      if (!record) {
        try {
          record = insertChatSendRequest(db, {
            channel: options.channel,
            scope: options.scope,
            projectId: options.projectId,
            clientRequestId,
            payloadHash,
            turnId: options.turnId ?? `turn_${randomUUID()}`
          })
        } catch (error) {
          const winner = findRow()
          if (!winner) throw error
          if (winner.payloadHash !== payloadHash) conflict(clientRequestId)
          record = winner
        }
      }

      if (record.state === 'completed') {
        return {
          status: 'completed',
          result: JSON.parse(record.resultJson ?? 'null') as T,
          replayed: true,
          turnId: record.turnId,
          userRefId: record.userRefId
        }
      }

      if (
        record.dispatchedAt !== null ||
        record.state === 'dispatched' ||
        record.state === 'uncertain'
      ) {
        let reconcileReason: string | undefined
        if (options.reconcileDispatched) {
          const reconciled = await options.reconcileDispatched(record)
          if (reconciled.status === 'completed') {
            try {
              completeChatSendRequest(db, record.id, JSON.stringify(reconciled.result ?? null))
            } catch (error) {
              const fresh = getChatSendRequestById(db, record.id)
              if (fresh?.state !== 'completed') throw error
            }
            const fresh = getChatSendRequestById(db, record.id)
            return {
              status: 'completed',
              result:
                fresh?.state === 'completed' && fresh.resultJson !== null
                  ? (JSON.parse(fresh.resultJson) as T)
                  : reconciled.result,
              replayed: true,
              turnId: fresh?.turnId ?? record.turnId,
              userRefId: fresh?.userRefId ?? record.userRefId
            }
          }
          if (reconciled.status === 'not_executed') {
            const now = new Date().toISOString()
            db.prepare(
              `UPDATE chat_send_requests
               SET state = 'failed', dispatched_at = NULL, error = ?, updated_at = ?
               WHERE id = ? AND state != 'completed'`
            ).run('对账确认请求未执行（未自动重调模型）', now, record.id)
            throw new ChatSendIdempotencyError(
              'CHAT_SEND_NOT_EXECUTED',
              '已核对确认该请求未执行（未自动重调模型），可重新发送'
            )
          }
          reconcileReason = reconciled.reason
        }
        const detail =
          record.error ||
          reconcileReason ||
          '重启恢复时发现已越过派发边界但未完成的请求，不自动重调模型'
        if (record.state !== 'uncertain') {
          try {
            markChatSendRequestUncertain(db, record.id, detail)
          } catch {
            // 账本写入失败时同样返回 uncertain；若重启，dispatched_at 仍在，仍会判 uncertain
          }
        }
        return {
          status: 'uncertain',
          receipt: uncertainReceipt(clientRequestId, detail),
          turnId: record.turnId,
          userRefId: record.userRefId
        }
      }

      resetChatSendRequestForRetry(db, record.id)
      record = getChatSendRequestById(db, record.id) ?? record
      const requestId = record.id
      let dispatched = false
      let userRefId = record.userRefId

      const markUncertainSafely = (reason: string): void => {
        try {
          markChatSendRequestUncertain(db, requestId, reason)
        } catch {
          // 即便账本不可写，也绝不返回 completed；数据库中的 dispatched 状态可保证后续判 uncertain
        }
      }

      const context: ChatSendExecutionContext = {
        turnId: record.turnId,
        get userRefId() {
          return userRefId
        },
        isDispatched: () => dispatched,
        markDispatched: () => {
          if (dispatched) return
          const marked = markChatSendRequestDispatched(db, requestId)
          if (!marked) {
            const fresh = getChatSendRequestById(db, requestId)
            if (fresh?.dispatchedAt != null || fresh?.state === 'completed') {
              dispatched = true
              throw new Error('CHAT_SEND_ALREADY_DISPATCHED: 请求已进入派发或已完成，禁止再次调用')
            }
            throw new Error('CHAT_SEND_DISPATCH_MARK_FAILED: 无法持久化派发边界，拒绝调用模型')
          }
          dispatched = true
        },
        resetDispatched: () => {
          if (!dispatched) return
          const now = new Date().toISOString()
          db.prepare(
            `UPDATE chat_send_requests
             SET state = 'pending', dispatched_at = NULL, updated_at = ?
             WHERE id = ? AND state IN ('pending', 'failed', 'dispatched') AND result_json IS NULL`
          ).run(now, requestId)
          const fresh = getChatSendRequestById(db, requestId)
          if (fresh && fresh.dispatchedAt === null && fresh.state !== 'completed') {
            dispatched = false
          }
        },
        setUserRefId: (refId: string) => {
          setChatSendRequestUserRef(db, requestId, refId)
          userRefId = refId
        }
      }

      try {
        const result = await options.execute(context)
        const uncertainDetail = options.uncertainReason?.(result) ?? null
        if (uncertainDetail !== null) {
          throw new Error(uncertainDetail)
        }
        completeChatSendRequest(db, requestId, JSON.stringify(result ?? null))
        return {
          status: 'completed',
          result,
          replayed: false,
          turnId: context.turnId,
          userRefId
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        let fresh: ChatSendRequestRecord | null = null
        try {
          fresh = getChatSendRequestById(db, requestId)
        } catch {
          // 读取失败时由本地 dispatched 标记兜底
        }
        const wasDispatched =
          dispatched ||
          fresh?.dispatchedAt != null ||
          fresh?.state === 'dispatched' ||
          fresh?.state === 'uncertain'
        if (!wasDispatched) {
          try {
            failChatSendRequestBeforeDispatch(db, requestId, detail)
          } catch {
            // 保留原始错误；行未标 dispatched，后续仍可按 before-send 重试
          }
          throw error
        }
        markUncertainSafely(detail)
        return {
          status: 'uncertain',
          receipt: uncertainReceipt(clientRequestId, detail),
          turnId: context.turnId,
          userRefId
        }
      }
    })
    .finally(() => {
      if (inFlightSends.get(key)?.promise === promise) {
        inFlightSends.delete(key)
      }
    })

  inFlightSends.set(key, { payloadHash, promise: promise as Promise<ChatSendExecutionResult<unknown>> })
  return promise
}
