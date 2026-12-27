import type { RuntimeProviderId } from './contracts'

/** 模型栏的一项 */
export interface RuntimeModelOption {
  id: string
  label: string
  description?: string
  /** 该模型宣告的可用推理强度档位（Codex supportedReasoningEfforts / Claude supportedEffortLevels 等） */
  effortOptions?: string[]
  /** 运行时宣告的默认推理强度 */
  defaultEffort?: string | null
  /** 运行时或目录标记的默认模型 */
  isDefault?: boolean
  /** Codex model/list 返回的 serviceTiers id 列表 */
  serviceTiers?: string[]
  /**
   * 哨兵模型（如 kimi/agy 的 'default'）：表示使用引擎自身默认配置，
   * 消费方不得把它原样作为 `--model default` 下发，应视作留空（null）。
   */
  doNotPassAsFlag?: boolean
}

/** 某个运行时当前可选的模型 */
export interface RuntimeModelListView {
  runtimeId: RuntimeProviderId
  /**
   * probed = 运行时自己列出的可用模型（唯一权威：静态目录里的模型可能已经不在列表里）；
   * catalog = 静态目录兜底（运行时没有列表，或探测失败）。
   */
  source: 'probed' | 'catalog'
  models: RuntimeModelOption[]
  /** 探测失败的原因；成功或未探测时为 null */
  error: string | null
  /** 最近一次真实探测成功的时间（ISO 字符串）；catalog 或从未探测时为 null/缺省 */
  verifiedAt?: string | null
}

