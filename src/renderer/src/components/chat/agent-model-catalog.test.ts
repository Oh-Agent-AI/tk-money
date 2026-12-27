import { describe, expect, it } from 'vitest'
import {
  AGENT_MODEL_CATALOG,
  filterAgentModelChoices,
  getAgentEffortChoices,
  getAgentModelChoices
} from '@shared/agent-model-catalog'
import { SEED_MODEL_SUGGESTIONS } from './agent-switcher-helpers'

describe('agent model catalog', () => {
  it('uses the same ids as the legacy seed list', () => {
    for (const [runtimeId, choices] of Object.entries(AGENT_MODEL_CATALOG)) {
      expect(SEED_MODEL_SUGGESTIONS[runtimeId as keyof typeof SEED_MODEL_SUGGESTIONS]).toEqual(
        choices?.map((choice) => choice.id)
      )
    }
  })

  it('marks a default model only where the catalog states one', () => {
    const claudeDefaults = getAgentModelChoices('cli_claude').filter((choice) => choice.isDefault)
    expect(claudeDefaults.map((choice) => choice.id)).toEqual(['sonnet'])
    expect(getAgentModelChoices('cli_codex').some((choice) => choice.isDefault)).toBe(false)
  })

  it('returns an empty list for runtimes whose models are account-decided', () => {
    // cli_agy 静态兜底只有 Config default 哨兵（不作为 --model 下发）；cli_mmx / local_builtin 无种子
    expect(getAgentModelChoices('cli_agy').map((choice) => choice.id)).toEqual(['default'])
    expect(getAgentModelChoices('cli_agy')[0]?.doNotPassAsFlag).toBe(true)
    expect(getAgentModelChoices('cli_mcode')).toEqual([])
    expect(getAgentModelChoices('cli_mmx')).toEqual([])
    expect(getAgentModelChoices('local_builtin')).toEqual([])
  })

  it('keeps the kimi static fallback in provider/model form without flag-sending default', () => {
    const kimi = getAgentModelChoices('cli_kimi')
    expect(kimi.map((choice) => choice.id)).toEqual([
      'default',
      'kimi-code/kimi-for-coding',
      'kimi-code/k3'
    ])
    expect(kimi[0]?.doNotPassAsFlag).toBe(true)
    expect(kimi.some((choice) => choice.isDefault)).toBe(false)
  })

  it('filters by id and label case-insensitively, ignoring separators', () => {
    const codex = getAgentModelChoices('cli_codex')
    expect(filterAgentModelChoices(codex, 'gpt56sol').map((c) => c.id)).toEqual(['gpt-5.6-sol'])
    expect(filterAgentModelChoices(codex, 'LUNA').map((c) => c.id)).toEqual(['gpt-5.6-luna'])
    expect(filterAgentModelChoices(codex, '  ')).toHaveLength(codex.length)
    expect(filterAgentModelChoices(codex, 'no-such-model')).toEqual([])
  })

  it('keeps every catalog entry uniquely identified', () => {
    for (const choices of Object.values(AGENT_MODEL_CATALOG)) {
      const ids = (choices ?? []).map((choice) => choice.id)
      expect(new Set(ids).size).toBe(ids.length)
    }
  })
})

describe('agent effort catalog', () => {
  it('caps codex effort per model like Orca', () => {
    expect(getAgentEffortChoices('cli_codex', 'gpt-5.6-sol').map((c) => c.id)).toEqual([
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
      'ultra'
    ])
    expect(getAgentEffortChoices('cli_codex', 'gpt-5.5').map((c) => c.id)).toEqual([
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh'
    ])
  })

  it('offers no effort for models without a ceiling or runtimes without effort', () => {
    expect(getAgentEffortChoices('cli_claude', 'haiku')).toEqual([])
    expect(getAgentEffortChoices('cli_gemini', 'gemini-2.5-pro')).toEqual([])
    expect(getAgentEffortChoices('cli_agy', null)).toEqual([])
  })

  it('falls back to the runtime-wide levels for an unknown model id', () => {
    expect(getAgentEffortChoices('cli_claude', 'my-custom-model').map((c) => c.id)).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max'
    ])
  })
})

it('prefers actual model effort options over static ceilings and honors an empty declaration', () => {
  const options = [{ id: 'future', label: 'Future', effortOptions: ['low', 'high'] }]
  expect(getAgentEffortChoices('cli_codex', 'future', options).map(c => c.id)).toEqual(['low', 'high'])
  expect(getAgentEffortChoices('cli_codex', 'future', [{ ...options[0], effortOptions: [] }])).toEqual([])
})
