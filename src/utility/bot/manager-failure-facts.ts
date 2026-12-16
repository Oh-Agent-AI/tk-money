/**
 * Manager 失败分类用到的结构化事实。
 *
 * 运行时异常、HTTP 客户端异常或宿主错误可能自带 HTTP 状态、错误名或错误码；
 * 这些事实优先于自由文案。异常只有 message 时 facts 为空，由 manager-events 的文案兜底处理。
 */

export interface ManagerFailureFacts {
  /** 明确的 HTTP 响应状态（100..599）。 */
  httpStatus?: number
  /** 异常类型名（例如 UnauthorizedError、TimeoutError）。 */
  errorName?: string
  /** 异常的业务错误码（例如 ETIMEDOUT、AUTH_EXPIRED）。 */
  errorCode?: string
  /** 异常链上出现过的 message（仅用于无结构化事实时的文案兜底）。 */
  messages: string[]
}

function asHttpStatus(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599) return value
  if (typeof value === 'string' && /^[1-5]\d{2}$/.test(value.trim())) return Number(value.trim())
  return undefined
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim() !== '') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

/**
 * 从异常对象（含 cause / response 链）读取结构化的状态、类型与错误码。
 * 顶层字段优先；遇到循环引用或过深嵌套停止，避免不可信异常对象拖垮分类。
 */
export function readManagerFailureFacts(error: unknown): ManagerFailureFacts {
  const facts: ManagerFailureFacts = { messages: [] }
  const seen = new Set<unknown>()

  const visit = (value: unknown, depth: number): void => {
    if (depth > 4 || value === null || typeof value !== 'object' || seen.has(value)) return
    seen.add(value)
    const record = value as Record<string, unknown>
    if (typeof record.message === 'string' && record.message.trim() !== '') {
      facts.messages.push(record.message)
    }

    if (facts.httpStatus === undefined) {
      for (const key of ['httpStatus', 'httpStatusCode', 'statusCode', 'status']) {
        const status = asHttpStatus(record[key])
        if (status !== undefined) {
          facts.httpStatus = status
          break
        }
      }
    }

    if (facts.errorName === undefined) {
      for (const key of ['errorName', 'name', 'type']) {
        const name = typeof record[key] === 'string' ? (record[key] as string).trim() : ''
        // 普通 Error 的 name='Error' 不携带信息；让 cause 的真实类型名有机会被读到。
        if (name !== '' && name !== 'Error') {
          facts.errorName = name
          break
        }
      }
    }

    if (facts.errorCode === undefined) {
      for (const key of ['errorCode', 'code']) {
        const code = asNonEmptyString(record[key])
        if (code !== undefined) {
          facts.errorCode = code
          break
        }
      }
    }

    visit(record.cause, depth + 1)
    visit(record.response, depth + 1)
  }

  visit(error, 0)
  return facts
}
