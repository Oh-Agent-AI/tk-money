import { describe, expect, it } from 'vitest'
import type { RuntimeBinding, RuntimeInfo, RuntimeProviderId } from '@shared/contracts'
import { BOT_TURN_MODE_HINTS, BOT_TURN_MODE_LABELS, type BotTurnMode } from '@shared/bot-turn-copy'
import { getAgentModelChoices } from '@shared/agent-model-catalog'
import {
  SEED_MODEL_SUGGESTIONS,
  bindingScopeBadge,
  buildCoordinatorBindingInput,
  buildRuntimeOptions,
  coordinatorHasAgent,
  findCoordinatorBinding,
  managerEngineLabel,
  formatSwitcherLabel,
  getSeedModelSuggestions,
  runtimeSourceBadge,
  runtimeStatusBadges,
  runtimeTurnModeBadge,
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

  it('offers agy only the do-not-pass default sentinel and keeps builtin/mmx empty', () => {
    // P3：agy 探测失败时静态兜底只有 default 哨兵（由 agy 自身配置决定模型，不作为 --model 下发）
    expect(getSeedModelSuggestions('cli_agy')).toEqual(['default'])
    expect(
      getAgentModelChoices('cli_agy').find((choice) => choice.id === 'default')?.doNotPassAsFlag
    ).toBe(true)
    expect(getSeedModelSuggestions('local_builtin')).toEqual([])
    expect(getSeedModelSuggestions('cli_mmx')).toEqual([])
  })
})

describe('runtimeSourceBadge', () => {
  it('labels bundled and external DSH sources distinctly', () => {
    expect(runtimeSourceBadge({ source: 'bundled' })).toMatchObject({ label: 'TK-Money 内置' })
    const external = runtimeSourceBadge({ source: 'external' })
    expect(external).toMatchObject({ label: '外部 DSH' })
    expect(external?.title).toContain('不是 TK-Money 自带固定版本')
  })

  it('returns null for other runtimes / old fixtures without guessing a source', () => {
    expect(runtimeSourceBadge({})).toBeNull()
  })
})

describe('runtimeStatusBadges', () => {
  it('marks an auth-ready runtime as installed, not 可用', () => {
    const badges = runtimeStatusBadges({ available: true, authStatus: 'ready' })
    expect(badges.map((b) => b.label)).toEqual(['已安装', '未实测', '鉴权就绪'])
    expect(badges[0].title).toContain('只代表命令存在')
  })

  it('marks a runtime without auth as missing auth', () => {
    const badges = runtimeStatusBadges({
      available: true,
      authStatus: 'missing_auth',
      lastRealRun: { ok: true, at: '2026-12-12T10:00:00.000Z', error: null }
    })
    expect(badges.map((b) => b.label)).toEqual(['已安装', '实测通过', '缺少鉴权'])
    expect(badges[2].className).toContain('amber')
    expect(badges[1].className).toContain('emerald')
  })

  it('marks an uninstalled runtime and omits the badge for unknown auth', () => {
    const badges = runtimeStatusBadges({ available: false, authStatus: 'unknown' })
    expect(badges.map((b) => b.label)).toEqual(['未安装'])
    expect(badges[0].className).toContain('slate')
  })

  it('reflects the last real run: 实测通过 / 实测失败（error as title）/ 未实测', () => {
    const passed = runtimeStatusBadges({
      available: true,
      authStatus: 'unknown',
      lastRealRun: { ok: true, at: '2026-12-12T10:00:00.000Z', error: null }
    })
    expect(passed.map((b) => b.label)).toEqual(['已安装', '实测通过'])
    expect(passed[1].title).toContain('真实推理成功')

    const failed = runtimeStatusBadges({
      available: true,
      authStatus: 'unknown',
      lastRealRun: { ok: false, at: '2026-12-12T10:05:00.000Z', error: 'exited with code 1: boom' }
    })
    expect(failed.map((b) => b.label)).toEqual(['已安装', '实测失败'])
    expect(failed[1].className).toContain('rose')
    expect(failed[1].title).toContain('boom')

    const never = runtimeStatusBadges({ available: true, authStatus: 'unknown' })
    expect(never.map((b) => b.label)).toEqual(['已安装', '未实测'])
    expect(never[1].className).toContain('slate')
    expect(never[1].title).toContain('安装不等于可用')

    // 未安装时不额外给实测徽标（保持「未安装」一个事实即可）
    const notInstalled = runtimeStatusBadges({
      available: false,
      authStatus: 'unknown',
      lastRealRun: { ok: false, at: '2026-12-12T10:05:00.000Z', error: 'old failure' }
    })
    expect(notInstalled.map((b) => b.label)).toEqual(['未安装'])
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
  it('keeps detected brain runtimes in detection order and injects no builtin', () => {
    const options = buildRuntimeOptions([
      makeRuntimeInfo({ id: 'cli_codex' }),
      makeRuntimeInfo({ id: 'cli_agy', available: false }),
      makeRuntimeInfo({ id: 'local_builtin', category: 'builtin' }),
      makeRuntimeInfo({ id: 'cli_gemini' })
    ])
    expect(options.map((o) => o.id)).toEqual(['cli_codex', 'cli_agy', 'cli_gemini'])
    expect(options[0].subtitle).toBe('1.0.0')
    expect(options[0].available).toBe(true)
  })

  it('excludes media runtimes such as MiniMax mmx', () => {
    const options = buildRuntimeOptions([
      makeRuntimeInfo({ id: 'cli_codex' }),
      makeRuntimeInfo({ id: 'cli_mmx', category: 'media', supportsMediaGen: true })
    ])
    expect(options.some((o) => o.id === 'cli_mmx')).toBe(false)
    expect(options.map((o) => o.id)).toEqual(['cli_codex'])
  })

  it('returns an empty list when detection returned nothing (no builtin injected)', () => {
    expect(buildRuntimeOptions([])).toEqual([])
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

  it('宿主给了 botTurnMode 时在状态徽标之后追加模式徽标', () => {
    const options = buildRuntimeOptions([
      makeRuntimeInfo({ id: 'cli_codex', botTurnMode: 'action' }),
      makeRuntimeInfo({ id: 'cli_gemini', botTurnMode: 'oneshot' })
    ])
    const codex = options.find((o) => o.id === 'cli_codex')
    expect(codex?.badges.map((b) => b.label)).toEqual([
      '已安装',
      '未实测',
      '鉴权就绪',
      BOT_TURN_MODE_LABELS.action
    ])
    const gemini = options.find((o) => o.id === 'cli_gemini')
    expect(gemini?.badges.map((b) => b.label)).toEqual([
      '已安装',
      '未实测',
      '鉴权就绪',
      BOT_TURN_MODE_LABELS.oneshot
    ])
  })

  it('旧的探测记录没有 botTurnMode 时不加模式徽标', () => {
    const options = buildRuntimeOptions([makeRuntimeInfo({ id: 'cli_codex' })])
    expect(options[0].badges.some((b) => b.label === BOT_TURN_MODE_LABELS.action)).toBe(false)
    expect(options[0].badges.some((b) => b.label === BOT_TURN_MODE_LABELS.envelope)).toBe(false)
  })
})

describe('runtimeTurnModeBadge', () => {
  it('标签与悬停说明都取自共享模块 bot-turn-copy（不抄第二份）', () => {
    const modes: BotTurnMode[] = ['action', 'envelope', 'oneshot']
    for (const mode of modes) {
      const badge = runtimeTurnModeBadge({ botTurnMode: mode })
      expect(badge?.label).toBe(BOT_TURN_MODE_LABELS[mode])
      expect(badge?.title).toBe(BOT_TURN_MODE_HINTS[mode])
    }
  })

  it('动作模式用 info 色（同「本项目自设」），信封与一次性调用用中性色（同「沿用全局」）', () => {
    expect(runtimeTurnModeBadge({ botTurnMode: 'action' })?.className).toBe(
      bindingScopeBadge('project').className
    )
    expect(runtimeTurnModeBadge({ botTurnMode: 'envelope' })?.className).toBe(
      bindingScopeBadge(null).className
    )
    expect(runtimeTurnModeBadge({ botTurnMode: 'oneshot' })?.className).toBe(
      bindingScopeBadge(null).className
    )
  })

  it('没有 botTurnMode 字段（旧记录）时返回 null，绝不猜测', () => {
    expect(runtimeTurnModeBadge({})).toBeNull()
  })
})

describe('formatSwitcherLabel', () => {
  it('reports 未选择 Agent without a binding', () => {
    expect(formatSwitcherLabel({ binding: null, runtimeInfo: null })).toBe('管家引擎：未配置')
  })

  it('reports 未选择 Agent for local_builtin and cli_mmx regardless of model override', () => {
    expect(
      formatSwitcherLabel({
        binding: { runtimeId: 'local_builtin', modelOverride: 'weird' },
        runtimeInfo: null
      })
    ).toBe('管家引擎：未配置')
    expect(
      formatSwitcherLabel({
        binding: { runtimeId: 'cli_mmx', modelOverride: 'speech-1' },
        runtimeInfo: null
      })
    ).toBe('管家引擎：未配置')
  })

  it('appends the model when one is set and 默认模型 otherwise', () => {
    expect(
      formatSwitcherLabel({
        binding: { runtimeId: 'cli_codex', modelOverride: 'gpt-5.5' },
        runtimeInfo: makeRuntimeInfo({ id: 'cli_codex' })
      })
    ).toBe('管家引擎：Codex · gpt-5.5')
    expect(
      formatSwitcherLabel({
        binding: { runtimeId: 'cli_codex', modelOverride: null },
        runtimeInfo: makeRuntimeInfo({ id: 'cli_codex' })
      })
    ).toBe('管家引擎：Codex · 默认模型')
    expect(
      formatSwitcherLabel({
        binding: { runtimeId: 'cli_codex', modelOverride: '   ' },
        runtimeInfo: makeRuntimeInfo({ id: 'cli_codex' })
      })
    ).toBe('管家引擎：Codex · 默认模型')
  })

  it('marks the label when the bound runtime is not installed locally', () => {
    expect(
      formatSwitcherLabel({
        binding: { runtimeId: 'cli_gemini', modelOverride: 'gemini-2.5-pro' },
        runtimeInfo: makeRuntimeInfo({ id: 'cli_gemini', available: false })
      })
    ).toBe('管家引擎：Gemini · gemini-2.5-pro（未安装）')
  })

  it('does not mark 未安装 when the runtime info is missing or for another runtime', () => {
    expect(
      formatSwitcherLabel({
        binding: { runtimeId: 'cli_agy', modelOverride: null },
        runtimeInfo: null
      })
    ).toBe('管家引擎：Antigravity · 默认模型')
    expect(
      formatSwitcherLabel({
        binding: { runtimeId: 'cli_codex', modelOverride: null },
        runtimeInfo: makeRuntimeInfo({ id: 'cli_codex', available: true })
      })
    ).toBe('管家引擎：Codex · 默认模型')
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

  it('passes effort through only when the caller sets it', () => {
    // undefined = 保留现有档位，不能凭空写一个 null 覆盖掉
    expect(
      buildCoordinatorBindingInput({ runtimeId: 'cli_codex', modelOverride: null })
    ).not.toHaveProperty('effort')
    expect(
      buildCoordinatorBindingInput({
        runtimeId: 'cli_codex',
        modelOverride: null,
        effort: ' high '
      }).effort
    ).toBe('high')
    expect(
      buildCoordinatorBindingInput({
        runtimeId: 'cli_codex',
        modelOverride: null,
        effort: ''
      }).effort
    ).toBeNull()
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

  it('shows 待配置 when the Manager engine is missing or not a usable Agent', () => {
    expect(managerEngineLabel(null, (id) => id)).toBe('待配置')
    expect(managerEngineLabel('local_builtin', (id) => id)).toBe('待配置')
    expect(managerEngineLabel('cli_codex', () => 'Codex')).toBe('Codex')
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

describe('coordinatorHasAgent', () => {
  function coordinatorBindings(runtimeId: RuntimeProviderId): RuntimeBinding[] {
    return [
      {
        agentRole: 'coordinator',
        runtimeId,
        modelOverride: null,
        mediaRuntimeId: null,
        enableAiMediaGen: false,
        scope: 'global',
        updatedAt: '2026-01-01T00:00:00Z'
      }
    ]
  }

  it('is false without a binding or with local_builtin / cli_mmx', () => {
    expect(coordinatorHasAgent([])).toBe(false)
    expect(coordinatorHasAgent(coordinatorBindings('local_builtin'))).toBe(false)
    expect(coordinatorHasAgent(coordinatorBindings('cli_mmx'))).toBe(false)
  })

  it('is true when an external reasoning CLI drives the coordinator', () => {
    expect(coordinatorHasAgent(coordinatorBindings('cli_codex'))).toBe(true)
    expect(coordinatorHasAgent(coordinatorBindings('cli_agy'))).toBe(true)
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
