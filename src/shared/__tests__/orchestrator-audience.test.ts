import { describe, expect, it } from 'vitest'
import {
  audienceAtLeast,
  audienceReadableInTurn,
  DEFAULT_USER_MESSAGE_AUDIENCE,
  orchestratorContextKey,
  readableAudiences
} from '../orchestrator-audience'

describe('orchestrator audience', () => {
  it('默认用户消息团队可读，回复不能放宽来源受众', () => {
    expect(DEFAULT_USER_MESSAGE_AUDIENCE).toBe('team')
    expect(audienceAtLeast('team', 'private')).toBe('private')
    expect(audienceAtLeast('private', 'control')).toBe('private')
    expect(audienceAtLeast('team', 'control')).toBe('control')
  })

  it('公开回合只读 team，管理回合不读 private', () => {
    expect(readableAudiences('team')).toEqual(['team'])
    expect(audienceReadableInTurn('control', 'team')).toBe(false)
    expect(audienceReadableInTurn('private', 'control')).toBe(false)
    expect(audienceReadableInTurn('control', 'private')).toBe(true)
    expect(orchestratorContextKey('team')).toBe('orchestrator:main_chat')
    expect(orchestratorContextKey('control')).toBe('orchestrator:control')
    expect(orchestratorContextKey('private')).toBe('orchestrator:private')
  })
})
