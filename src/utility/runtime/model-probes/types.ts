import type { ResolvedCommand } from '../cli-detector'

export interface ModelProbeOptions {
  /** 测试注入：跳过 CLI 解析，直接用给定命令启动假进程 */
  commandOverride?: ResolvedCommand
  workDir?: string
  logPath?: string
  dataDir?: string
  /** 探测阶段超时（毫秒）；进程回收另给优雅期，整体仍受有界上限约束 */
  timeoutMs?: number
  /** 仅作为探测上下文记录；探测只读目录，不下发模型修改配置 */
  modelOverride?: string | null
  /** 外部取消（如并行来源已先成功）：触发后立即回收子进程 */
  signal?: AbortSignal
}
