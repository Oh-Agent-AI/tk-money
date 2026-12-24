import type { RuntimeProviderId } from './contracts'

/** 模型栏的一项 */
export interface RuntimeModelOption {
  id: string
  label: string
  description?: string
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
}

