import type { RuntimeProviderId } from './contracts'

/** 模型栏的一项 */
export interface RuntimeModelOption {
  readiness?: import('./model-readiness').ModelReadiness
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

/** 模型列表探测失败的结构化分类 */
export type RuntimeModelListErrorKind =
  | 'not_installed'
  | 'auth_required'
  | 'timeout'
  | 'empty'
  | 'invalid_config'
  | 'unsupported'
  | 'engine_error'

/** 同一配置指纹下最近一次在线探测成功的模型快照 */
export interface RuntimeModelLastGood {
  models: RuntimeModelOption[]
  verifiedAt: string | null
}

/** 某个运行时当前可选的模型 */
export interface RuntimeModelListView {
  runtimeId: RuntimeProviderId
  /**
   * probed = 运行时自己列出的可用模型（唯一权威：静态目录里的模型可能已经不在列表里）；
   * catalog = 静态目录兜底（运行时没有列表，或本次在线探测未成功）。
   */
  source: 'probed' | 'catalog'
  models: RuntimeModelOption[]
  /** 探测失败的原因；成功或未探测时为 null */
  error: string | null
  /** 本次结果的真实探测成功时间（ISO 字符串）；catalog 兜底时为 null，历史成功时间见 lastGood.verifiedAt */
  verifiedAt?: string | null
  /** 本次探测失败的结构化分类；成功或非探测兜底为 null/缺省 */
  errorKind?: RuntimeModelListErrorKind | null
  /**
   * 同一 configFingerprint 下最近一次成功探测的历史结果，仅供界面展示最近可见列表与时间。
   * 注意：source='catalog' 时顶层 models 仍是静态目录兜底，lastGood 不代表当前账号/端点在线可用，
   * 禁止把 lastGood 或缓存命中当作在线验证结论。
   */
  lastGood?: RuntimeModelLastGood | null
  /** 本次结果对应的隔离配置指纹（账号/凭据引用哈希、Base URL、CLI 身份与配置等） */
  configFingerprint?: string
}

