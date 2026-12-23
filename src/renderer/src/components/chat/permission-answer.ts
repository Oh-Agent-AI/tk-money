import type { AnswerPermissionHandler } from './transcript-types'

export function permissionAnswerErrorMessage(result: unknown): string | null {
  if (result === false) {
    return '权限答复未生效：请求可能已过期、已处理或授权已撤销，请确认当前状态后重试。'
  }
  if (
    result &&
    typeof result === 'object' &&
    'answered' in result &&
    (result as { answered?: unknown }).answered === false
  ) {
    return '权限答复未生效：请求可能已过期、已处理或授权已撤销，请确认当前状态后重试。'
  }
  return null
}

export async function submitRuntimePermissionAnswer(
  handler: AnswerPermissionHandler,
  sessionId: string,
  requestId: string | number,
  optionId: string | null
): Promise<string | null> {
  try {
    const result = await handler(sessionId, requestId, optionId)
    return permissionAnswerErrorMessage(result)
  } catch (err) {
    return err instanceof Error ? err.message : String(err)
  }
}
