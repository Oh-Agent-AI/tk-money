/**
 * OPT-3B：外部凭据与环境就绪体检契约。
 *
 * 体检结果只包含脱敏状态与错误摘要，绝不返回明文凭据值，也不写 .env 文件。
 */

export type EnvReadinessSource = 'env' | 'secret_store' | 'external_cli'
export type EnvReadinessStatus = 'ready' | 'missing' | 'failed' | 'timeout'

export interface EnvReadinessItem {
  id: string
  label: string
  source: EnvReadinessSource
  status: EnvReadinessStatus
  /** 脱敏后的状态或错误说明，禁止包含任何凭据原文 */
  detail: string | null
  checkedAt: string
}

export interface EnvReadinessReport {
  checkedAt: string
  host: string
  timeoutMs: number
  items: EnvReadinessItem[]
  readyCount: number
  missingCount: number
  failedCount: number
}
