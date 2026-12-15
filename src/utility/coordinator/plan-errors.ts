/** 确认阶段拒绝输入契约时使用，message 与 code 都保留机器可读错误码。 */
export class PlanInputError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(`${code}: ${message}`)
    this.name = 'PlanInputError'
  }
}
