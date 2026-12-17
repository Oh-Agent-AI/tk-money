/**
 * TK-Money 与 DSH 之间的凭据供给白名单契约。
 *
 * 用户凭据仍由主进程的现有安全配置（SecretsStore / Electron safeStorage）保存；
 * Utility 进程只通过主进程 RPC 按白名单读取，再以子进程环境变量显式注入 DSH，
 * 不写入源码、普通日志或用户不可见临时文件，也不把任意密钥暴露给模型。
 * 内置与外置 DSH 共用同一份供给规则（同一来源、同一覆盖方式）。
 */

/** 允许从 TK-Money 安全配置供给 DSH 子进程的凭据键（白名单，不随调用方扩展）。 */
export const DSH_PROVISIONED_CREDENTIAL_KEYS = ['DEEPSEEK_API_KEY'] as const

export type DshProvisionedCredentialKey = (typeof DSH_PROVISIONED_CREDENTIAL_KEYS)[number]

/** 从安全配置读取到的 DSH 凭据集合；只包含已配置的非空键。 */
export type DshProvisionedCredentials = Partial<Record<DshProvisionedCredentialKey, string>>

/** Utility -> Main RPC 方法名：按白名单读取已保存的 DSH 凭据。 */
export const DSH_CREDENTIAL_RPC_METHOD = 'dsh:resolve-credentials'
