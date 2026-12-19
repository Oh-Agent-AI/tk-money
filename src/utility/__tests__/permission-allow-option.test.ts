/** REL-03：宿主自动放行时优先选单次允许项，不替驱动记住"总是允许"。 */
import { describe, expect, it } from 'vitest'
import { selectAllowOptionId } from '../guardrails/execution-authorization-context'
import type { DshPermissionOption } from '../agent-session/driver-events'

function option(optionId: string, name: string, kind?: string): DshPermissionOption {
  return { optionId, name, ...(kind ? { kind } : {}) }
}

describe('selectAllowOptionId prefers a one-shot allow', () => {
  it('picks allow_once even when allow_always is offered first', () => {
    const options = [option('always', 'Allow always', 'allow_always'), option('once', 'Allow once', 'allow_once')]
    expect(selectAllowOptionId(options)).toBe('once')
  })

  it('falls back to allow_always only when the driver offers nothing one-shot', () => {
    expect(selectAllowOptionId([option('always', 'Allow always', 'allow_always')])).toBe('always')
    expect(
      selectAllowOptionId([option('always', 'Allow always', 'allow_always'), option('no', 'Reject', 'reject_once')])
    ).toBe('always')
  })

  it('ignores reject options and never treats them as allow', () => {
    const options = [option('reject', 'Reject', 'reject_once'), option('reject-all', 'Always reject', 'reject_always')]
    expect(selectAllowOptionId(options)).toBeNull()
  })

  it('with no option kinds, prefers a plain allow label over one that says always', () => {
    expect(selectAllowOptionId([option('b', 'Allow always'), option('a', 'Allow')])).toBe('a')
    expect(selectAllowOptionId([option('b', 'Allow always')])).toBe('b')
    expect(selectAllowOptionId([option('cn', '总是允许'), option('cn-once', '允许一次')])).toBe('cn-once')
  })

  it('returns an empty id for an empty option list and null when no allow option exists', () => {
    expect(selectAllowOptionId([])).toBe('')
    expect(selectAllowOptionId([option('x', 'Something else')])).toBeNull()
  })
})
