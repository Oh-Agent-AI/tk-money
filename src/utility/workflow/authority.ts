/**
 * 授权发放与撤权（Workflow Kit V0.1 §5「平权与委派」、§7 WK02）。
 *
 * 宿主按项目发放本次运行可用的执行器精确版本与能力清单；试算之后撤销某个授权，
 * 运行时再次核验时拒绝实际调用，并且不会自动改用其他版本或执行器。
 * 快照不延长授权有效期：确认时的依赖清单不等于调用时的许可。
 */
export type AuthorityDenialCode = 'AUTHORITY_REVOKED' | 'NOT_GRANTED' | 'CAPABILITY_MISSING'

export class AuthorityDeniedError extends Error {
  constructor(
    readonly code: AuthorityDenialCode,
    readonly ref: string,
    message: string
  ) {
    super(message)
    this.name = 'AuthorityDeniedError'
  }
}

export interface AuthorityGrantEntries {
  /** 允许调用的执行器精确版本键（`id@version`）。 */
  readonly executors: readonly string[]
  /** 允许 agent 步骤使用的能力名。 */
  readonly capabilities: readonly string[]
}

export class AuthorityGrant {
  private readonly executors: ReadonlySet<string>
  private readonly capabilities: ReadonlySet<string>
  private readonly revokedExecutors = new Set<string>()
  private readonly revokedCapabilities = new Set<string>()

  constructor(
    readonly projectId: string,
    entries: AuthorityGrantEntries
  ) {
    this.executors = new Set(entries.executors)
    this.capabilities = new Set(entries.capabilities)
  }

  revokeExecutor(key: string): void {
    this.revokedExecutors.add(key)
  }

  revokeCapability(name: string): void {
    this.revokedCapabilities.add(name)
  }

  /**
   * 调用前的许可核对：清单内且未被撤销才放行。清单外的键返回 NOT_GRANTED，
   * 调用方不得因此改用其他执行器；没有「找到类似的就放行」的路径。
   */
  allowsExecutor(key: string): { allowed: boolean; denial?: AuthorityDeniedError } {
    if (this.revokedExecutors.has(key)) {
      return {
        allowed: false,
        denial: new AuthorityDeniedError(
          'AUTHORITY_REVOKED',
          key,
          `[AUTHORITY_REVOKED] 执行器「${key}」的授权在试算之后被撤销，运行时核验拒绝本次调用；不会自动改用其他版本或执行器`
        )
      }
    }
    if (!this.executors.has(key)) {
      return {
        allowed: false,
        denial: new AuthorityDeniedError('NOT_GRANTED', key, `[NOT_GRANTED] 执行器「${key}」不在项目 ${this.projectId} 的授权清单内`)
      }
    }
    return { allowed: true }
  }

  allowsCapability(name: string): { allowed: boolean; denial?: AuthorityDeniedError } {
    if (this.revokedCapabilities.has(name)) {
      return {
        allowed: false,
        denial: new AuthorityDeniedError(
          'AUTHORITY_REVOKED',
          name,
          `[AUTHORITY_REVOKED] 能力「${name}」的授权在试算之后被撤销，运行时核验拒绝本次委派`
        )
      }
    }
    if (!this.capabilities.has(name)) {
      return {
        allowed: false,
        denial: new AuthorityDeniedError('CAPABILITY_MISSING', name, `[CAPABILITY_MISSING] 能力「${name}」不在项目 ${this.projectId} 的授权清单内`)
      }
    }
    return { allowed: true }
  }

  get revoked(): readonly string[] {
    return [...this.revokedExecutors].sort()
  }
}
