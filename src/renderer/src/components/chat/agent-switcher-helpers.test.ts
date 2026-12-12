import { describe, expect, it } from 'vitest'
import type { RuntimeInfo, RuntimeProviderId } from '@shared/contracts'
import {
  BUILTIN_SUBTITLE,
  SEED_MODEL_SUGGESTIONS,
  bindingScopeBadge,
  buildCoordinatorBindingInput,
  buildRuntimeOptions,
  coordinatorUsesBuiltin,
  findCoordinatorBinding,
  formatSwitcherLabel,
  getSeedModelSuggestions,
  runtimeStatusBadges,
  runtimeUnavailableReason
} from './agent-switcher-helpers'

function makeRuntimeInfo(overrides: Partial<RuntimeInfo> & { id: RuntimeProviderId }): RuntimeInfo {
  return {
    label: overrides.id,
    category: 'brain',
    available: true,
    version: '1.0.0',
    resolvedPath: null,
    supportsNativeVideo: false,
    supportsStructuredSchema: true,
    supportsMediaGen: false,
    supportsCancel: true,
    authStatus: 'ready',
    note: '',
    ...overrides
  }
}

describe('SEED_MODEL_SUGGESTIONS', () => {
  it('matches the Orca catalog seeds for Codex', () => {
    // Orca catalog-providers/agent-session-option-catalog-claude-codex.ts CODEX_SESSION_OPTION_CATALOG.models
    expect(SEED_MODEL_SUGGESTIONS.cli_codex).toEqual([
      'gpt-5.6-sol',
      'gpt-5.6-terra',
      'gpt-5.6-luna',
      'gpt-5.5',
      'gpt-5.2-codex'
    ])
  })

  it('matches the Orca catalog seeds for Claude', () => {
    // 同文件 CLAUDE_SESSION_OPTION_CATALOG.models
    expect(SEED_MODEL_SUGGESTIONS.cli_claude).toEqual(['fable', 'opus', 'sonnet', 'haiku'])
  })

  it('matches the Orca catalog seeds for Gemini', () => {
    // Orca catalog-providers/agent-session-option-catalog-gemini-cursor.ts GEMINI_SESSION_OPTION_CATALOG.models
    expect(SEED_MODEL_SUGGESTIONS.cli_gemini).toEqual([
      'gemini-3.1-pro-preview',
      'gemini-3.8-flash',
      'gemini-3-flash-preview',
      'gemini-2.5-pro',
      'gemini-3.5-flash-lite'
    ])
  })

  it('keeps Antigravity and builtin empty because Orca ships no seed for them', () => {
    // Orca agent-session-option-catalog-antigravity.ts 中 models: []（模型由账号决定）
    expect(getSeedModelSuggestions('cli_agy')).toEqual([])
    expect(getSeedModelSuggestions('local_builtin')).toEqual([])
    expect(getSeedModelSuggestions('cli_mmx')).toEqual([])
  })
})

describe('runtimeStatusBadges', () => {
  it('marks an auth-ready runtime as available', () => {
    const badges = runtimeStatusBadges({ available: true, authStatus: 'ready' })
    expect(badges.map((b) => b.label)).toEqual(['可用', '鉴权就绪'])
  })

  it('marks a runtime without auth as missing auth', () => {
    const badges = runtimeStatusBadges({ available: true, authStatus: 'missing_auth' })
    expect(badges.map((b) => b.label)).toEqual(['可用', '缺少鉴权'])
    expect(badges[1].className).toContain('amber')
  })

  it('marks an uninstalled runtime and omits the badge for unknown auth', () => {
    const badges = runtimeStatusBadges({ available: false, authStatus: 'unknown' })
    expect(badges.map((b) => b.label)).toEqual(['未安装'])
    expect(badges[0].className).toContain('slate')
  })
})

describe('runtimeUnavailableReason', () => {
  it('uses the detector note when a runtime is unavailable', () => {
    expect(
      runtimeUnavailableReason({ available: false, note: '未检测到 codex CLI' })
    ).toBe('未检测到 codex CLI')
  })

  it('falls back to 未安装 when the note is empty', () => {
    expect(runtimeUnavailableReason({ available: false, note: '' })).toBe('未安装')
  })

  it('returns empty for an available runtime', () => {
    expect(runtimeUnavailableReason({ available: true, note: '任何说明' })).toBe('')
  })
})

describe('buildRuntimeOptions', () => {
  it('puts builtin first and keeps detected brain runtimes in order', () => {
    const options = buildRuntimeOptions([
      makeRuntimeInfo({ id: 'cli_codex' }),
      makeRuntimeInfo({ id: 'cli_agy', available: false }),
      makeRuntimeInfo({ id: 'local_builtin', category: 'builtin' }),
      makeRuntimeInfo({ id: 'cli_gemini' })
    ])
    expect(options.map((o) => o.id)).toEqual([
      'local_builtin',
      'cli_codex',
      'cli_agy',
      'cli_gemini'
    ])
    expect(options[0].isBuiltin).toBe(true)
    expect(options[0].subtitle).toBe(BUILTIN_SUBTITLE)
    expect(options[0].available).toBe(true)
  })

  it('excludes media runtimes such as MiniMax mmx', () => {
    const options = buildRuntimeOptions([
      makeRuntimeInfo({ id: 'cli_codex' }),
      makeRuntimeInfo({ id: 'cli_mmx', category: 'media', supportsMediaGen: true })
    ])
    expect(options.some((o) => o.id === 'cli_mmx')).toBe(false)
    expect(options.map((o) => o.id)).toEqual(['local_builtin', 'cli_codex'])
  })

  it('keeps the builtin fallback even when detection returned nothing', () => {
    const options = buildRuntimeOptions([])
    expect(options).toHaveLength(1)
    expect(options[0].id).toBe('local_builtin')
    expect(options[0].available).toBe(true)
    expect(options[0].badges.map((b) => b.label)).toEqual(['可用'])
  })

  it('maps unavailability and the disabled reason onto the option', () => {
    const options = buildRuntimeOptions([
      makeRuntimeInfo({
        id: 'cli_claude',
        available: false,
        authStatus: 'unknown',
        note: '未检测到 claude CLI'
      })
    ])
    const claude = options.find((o) => o.id === 'cli_claude')
    expect(claude?.available).toBe(false)
    expect(claude?.disabledReason).toBe('未检测到 claude CLI')
    expect(claude?.badges.map((b) => b.label)).toEqual(['未安装'])
  })
})

describe('formatSwitcherLabel', () => {
  it('shows 内置规则 without a binding', () => {
    expect(formatSwitcherLabel({ binding: null, runtimeInfo: null })).toBe('总控：内置规则')
  })

  it('shows 内置规则 for the builtin runtime regardless of model override', () => {
    expect(
      formatSwitcherLabel({
        binding: { runtimeId: 'local_builtin', modelOverride: 'weird' },
        runtimeInfo: null
      })
    ).toBe('总控：内置规则')
  })

  it('appends the model when one is set and 默认模型 otherwise', () => {
    expect(
      formatSwitcherLabel({
        binding: { runtimeId: 'cli_codex', modelOverride: 'gpt-5.5' },
        runtimeInfo: makeRuntimeInfo({ id: 'cli_codex' })
      })
    ).toBe('总控：Codex · gpt-5.5')
    expect(
      formatSwitcherLabel({
        binding: { runtimeId: 'cli_codex', modelOverride: null },
        runtimeInfo: makeRuntimeInfo({ id: 'cli_codex' })
      })
    ).toBe('总控：Codex · 默认模型')
    expect(
      formatSwitcherLabel({
        binding: { runtimeId: 'cli_codex', modelOverride: '   ' },
        runtimeInfo: makeRuntimeInfo({ id: 'cli_codex' })
      })
    ).toBe('总控：Codex · 默认模型')
  })

  it('marks the label when the bound runtime is not installed locally', () => {
    expect(
      formatSwitcherLabel({
        binding: { runtimeId: 'cli_gemini', modelOverride: 'gemini-2.5-pro' },
        runtimeInfo: makeRuntimeInfo({ id: 'cli_gemini', available: false })
      })
    ).toBe('总控：Gemini · gemini-2.5-pro（未安装）')
  })

  it('does not mark 未安装 when the runtime info is missing or for another runtime', () => {
    expect(
      formatSwitcherLabel({
        binding: { runtimeId: 'cli_agy', modelOverride: null },
        runtimeInfo: null
      })
    ).toBe('总控：Antigravity · 默认模型')
    expect(
      formatSwitcherLabel({
        binding: { runtimeId: 'cli_codex', modelOverride: null },
        runtimeInfo: makeRuntimeInfo({ id: 'cli_codex', available: true })
      })
    ).toBe('总控：Codex · 默认模型')
  })
})

describe('buildCoordinatorBindingInput', () => {
  it('targets the coordinator role and keeps media fields off like the settings page', () => {
    const input = buildCoordinatorBindingInput({
      runtimeId: 'cli_codex',
      modelOverride: 'gpt-5.5'
    })
    expect(input).toEqual({
      agentRole: 'coordinator',
      runtimeId: 'cli_codex',
      modelOverride: 'gpt-5.5',
      mediaRuntimeId: null,
      enableAiMediaGen: false
    })
  })

  it('normalizes blank models to null', () => {
    expect(
      buildCoordinatorBindingInput({ runtimeId: 'local_builtin', modelOverride: '  ' })
        .modelOverride
    ).toBeNull()
    expect(
      buildCoordinatorBindingInput({ runtimeId: 'local_builtin', modelOverride: null })
        .modelOverride
    ).toBeNull()
    expect(
      buildCoordinatorBindingInput({ runtimeId: 'cli_claude', modelOverride: ' opus ' })
        .modelOverride
    ).toBe('opus')
  })
})

describe('findCoordinatorBinding', () => {
  it('finds the coordinator binding among all role bindings', () => {
    const binding = findCoordinatorBinding([
      {
        agentRole: 'creative',
        runtimeId: 'local_builtin',
        modelOverride: null,
        mediaRuntimeId: 'cli_mmx',
        enableAiMediaGen: true,
        scope: 'global',
        updatedAt: '2026-01-01T00:00:00Z'
      },
      {
        agentRole: 'coordinator',
        runtimeId: 'cli_codex',
        modelOverride: 'gpt-5.5',
        mediaRuntimeId: null,
        enableAiMediaGen: false,
        scope: 'project',
        updatedAt: '2026-01-02T00:00:00Z'
      }
    ])
    expect(binding?.runtimeId).toBe('cli_codex')
  })

  it('returns null when the coordinator has no binding yet', () => {
    expect(findCoordinatorBinding([])).toBeNull()
  })
})

describe('bindingScopeBadge', () => {
  it('marks a project-scoped binding as 本项目自设', () => {
    const badge = bindingScopeBadge('project')
    expect(badge.label).toBe('本项目自设')
    expect(badge.className).toContain('indigo')
  })

  it('marks a global binding as 沿用全局', () => {
    expect(bindingScopeBadge('global').label).toBe('沿用全局')
  })

  it('treats a missing binding as following the global default', () => {
    expect(bindingScopeBadge(null).label).toBe('沿用全局')
  })
})

describe('coordinatorUsesBuiltin', () => {
  it('is true without any binding or with the builtin runtime', () => {
    expect(coordinatorUsesBuiltin([])).toBe(true)
    expect(
      coordinatorUsesBuiltin([
        {
          agentRole: 'coordinator',
          runtimeId: 'local_builtin',
          modelOverride: null,
          mediaRuntimeId: null,
          enableAiMediaGen: false,
          scope: 'global',
          updatedAt: '2026-01-01T00:00:00Z'
        }
      ])
    ).toBe(true)
  })

  it('is false when an external CLI drives the coordinator', () => {
    expect(
      coordinatorUsesBuiltin([
        {
          agentRole: 'coordinator',
          runtimeId: 'cli_codex',
          modelOverride: 'gpt-5.5',
          mediaRuntimeId: null,
          enableAiMediaGen: false,
          scope: 'project',
          updatedAt: '2026-01-01T00:00:00Z'
        }
      ])
    ).toBe(false)
  })
})

describe('buildCoordinatorBindingInput with projectId', () => {
  it('targets the project override when a projectId is given', () => {
    const input = buildCoordinatorBindingInput({
      runtimeId: 'cli_codex',
      modelOverride: ' gpt-5.5 ',
      projectId: 'p1'
    })
    expect(input.projectId).toBe('p1')
    expect(input.modelOverride).toBe('gpt-5.5')
  })

  it('keeps the global default when no projectId is given', () => {
    expect(
      buildCoordinatorBindingInput({ runtimeId: 'local_builtin', modelOverride: null }).projectId
    ).toBeUndefined()
  })
})
