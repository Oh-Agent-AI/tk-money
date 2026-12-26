export class TeamDeliveryDispatchError extends Error {
  constructor(
    readonly phase: 'before_send' | 'after_send' | 'unknown',
    message: string,
    readonly reasonCode?: string,
    /** 由宿主门禁复核触发的拒绝：按原门禁规则延后/阻断/取消，而不是普通重试 */
    readonly gateOutcome?: 'defer' | 'block' | 'cancel'
  ) {
    super(message)
    this.name = 'TeamDeliveryDispatchError'
  }
}
