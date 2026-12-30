import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeSetupView } from '@shared/runtime-setup-contracts'
import type { Project } from '@shared/contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useRuntimeSetupStore } from '@renderer/store/useRuntimeSetupStore'
import { RuntimeSetupPanel } from './RuntimeSetupPanel'
import { RuntimeOnboardingWizard } from './RuntimeOnboardingWizard'

function view(overrides: Partial<RuntimeSetupView> = {}): RuntimeSetupView {
  const runtimeId = overrides.runtimeId ?? 'cli_codex'
  return {
    runtimeId,
    label: 'Codex CLI (codex)',
    kind: 'agent',
    driverKind: 'codex_app_server',
    connection: 'Codex app-server',
    binary: {
      status: 'installed',
      resolvedPath: '/usr/local/bin/codex',
      version: '0.178.0',
      minimumVersion: null,
      overridePath: null,
      source: 'external',
      reason: null
    },
    auth: {
      status: 'ready',
      detail: null,
      methods: ['browser', 'terminal', 'credentials'],
      documentationUrl: 'https://developers.openai.com/codex/cli/authentication/'
    },
    protocol: {
      status: 'verified',
      detail: '零提示词协议握手通过。',
      verifiedAt: '2026-12-23T00:00:00.000Z',
      binaryPath: '/usr/local/bin/codex',
      version: '0.178.0'
    },
    status: 'ready',
    realRun: null,
    liveTest: { status: 'not_run', at: null, detail: null },
    install: {
      available: true,
      sourceUrl: 'https://chatgpt.com/codex/install.sh',
      documentationUrl: 'https://developers.openai.com/codex/cli/',
      reason: null
    },
    manualInstall: {
      commands: ['npm i -g @openai/codex'],
      documentationUrl: 'https://developers.openai.com/codex/cli/'
    },
    activeInstall: null,
    updatedAt: '2026-12-23T00:00:00.000Z',
    ...overrides
  }
}

const initialState = { ...useRuntimeSetupStore.getInitialState() }
const initialAdeState = {
  projects: useAdeStore.getInitialState().projects,
  selectedProjectId: useAdeStore.getInitialState().selectedProjectId,
  runtimeBindings: useAdeStore.getInitialState().runtimeBindings
}

function seedRuntimeState(partial: Partial<ReturnType<typeof useRuntimeSetupStore.getState>>): void {
  Object.assign(useRuntimeSetupStore.getInitialState(), partial)
  useRuntimeSetupStore.setState(partial)
}

function seedAdeState(partial: Pick<ReturnType<typeof useAdeStore.getState>, 'projects' | 'selectedProjectId' | 'runtimeBindings'>): void {
  Object.assign(useAdeStore.getInitialState(), partial)
  useAdeStore.setState(partial)
}

describe('Runtime lifecycle UI', () => {
  beforeEach(() => {
    Object.assign(useRuntimeSetupStore.getInitialState(), initialState)
    useRuntimeSetupStore.setState(initialState, true)
    seedAdeState(initialAdeState)
  })

  it('renders one unified setup panel with separate Binary, Auth, Protocol and RealRun states', () => {
    seedRuntimeState({
      views: [view()],
      loading: false
    })
    const html = renderToStaticMarkup(createElement(RuntimeSetupPanel))
    expect(html).toContain('Agent Runtime 与 CLI 生命周期')
    expect(html).toContain('Binary Path')
    expect(html).toContain('登录 · 协议')
    expect(html).toContain('历史交付实测：未执行')
    expect(html).toContain('已就绪')
    expect(html).toContain('data-testid="binary-path-input-cli_codex"')
    expect(html).not.toContain('本机 CLI 探测矩阵')
  })

  it('keeps account observations returned by verification visible on the runtime card', async () => {
    const accountObservation = {
      accountPresent: true, authStatus: 'unknown', quotaStatus: 'unknown', checkedAt: '2026-12-25T08:30:00.000Z'
    } as const
    const verify = vi.fn().mockResolvedValue(view({ accountObservation }))
    const setupList = vi.fn().mockResolvedValue([view()])
    useRuntimeSetupStore.setState({ views: [view()] })
    vi.stubGlobal('window', { ade: { runtimes: { verify, setupList } } })
    try {
      await useRuntimeSetupStore.getState().verify('cli_codex', 'auth')
      expect(useRuntimeSetupStore.getState().views[0]?.accountObservation).toEqual(accountObservation)
      expect(setupList).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('shows the persisted live test result: passed with time, failed with reason (D5)', () => {
    seedRuntimeState({
      views: [
        view({ liveTest: { status: 'passed', at: '2026-12-25T08:30:00.000Z', detail: null } }),
        view({
          runtimeId: 'cli_agy',
          label: 'Antigravity CLI (agy)',
          liveTest: { status: 'failed', at: '2026-12-25T09:00:00.000Z', detail: '模型返回了不合法的 JSON' }
        })
      ],
      loading: false
    })
    const html = renderToStaticMarkup(createElement(RuntimeSetupPanel))
    expect(html).toContain('历史交付实测：通过（2026-12-25T08:30:00.000Z）')
    expect(html).toContain('历史交付实测：失败（2026-12-25T09:00:00.000Z）：模型返回了不合法的 JSON')
  })

  it('renders Kimi Code through the unified CLI install/auth/protocol flow', () => {
    const base = view()
    seedRuntimeState({
      views: [view({
        runtimeId: 'cli_kimi',
        label: 'Kimi Code CLI (kimi)',
        driverKind: 'acp',
        connection: 'ACP 常驻',
        binary: {
          ...base.binary,
          status: 'not_installed',
          resolvedPath: null,
          version: null,
          reason: '未找到 kimi 可执行文件。'
        },
        auth: {
          status: 'unknown',
          detail: null,
          methods: ['deviceCode', 'credentials'],
          documentationUrl: 'https://www.kimi.com/code/docs/en/kimi-code-cli/guides/getting-started.html'
        },
        protocol: {
          ...base.protocol,
          status: 'unverified',
          detail: '尚未执行零提示词协议握手。',
          verifiedAt: null,
          binaryPath: null,
          version: null
        },
        status: 'not_installed',
        install: {
          available: true,
          sourceUrl: 'https://code.kimi.ai/kimi-code/install.sh',
          documentationUrl: 'https://www.kimi.com/code/docs/en/kimi-code-cli/guides/getting-started.html',
          reason: null
        },
        manualInstall: {
          commands: ['npm install -g @moonshot-ai/kimi-code'],
          documentationUrl: 'https://www.kimi.com/code/docs/en/kimi-code-cli/guides/getting-started.html'
        }
      })],
      loading: false
    })
    const html = renderToStaticMarkup(createElement(RuntimeSetupPanel))
    expect(html).toContain('data-testid="runtime-setup-card-cli_kimi"')
    expect(html).toContain('Kimi Code CLI (kimi)')
    expect(html).toContain('未安装')
    expect(html).toContain('未验证')
    expect(html).toContain('待验证')
  })

  it('shows the fresh-start three-step welcome without requiring a CLI', () => {
    seedRuntimeState({
      wizardOpen: true,
      onboarding: {
        schemaVersion: 1,
        status: 'not_started',
        projectId: null,
        activeRuntimeId: null,
        step: 'create_project',
        origin: { kind: 'global_board' },
        updatedAt: '2026-12-23T00:00:00.000Z',
        skippedAt: null,
        completedAt: null
      },
      views: []
    })
    const html = renderToStaticMarkup(createElement(RuntimeOnboardingWizard))
    expect(html).toContain('创建第一个项目')
    expect(html).toContain('配置管家')
    expect(html).toContain('稍后再说')
  })

  it('shows project onboarding choices and allows skipping without sending a message', () => {
    const project = { id: 'p1', name: '冷启动项目' } as Project
    seedAdeState({ projects: [project], selectedProjectId: 'p1', runtimeBindings: [] })
    seedRuntimeState({
      wizardOpen: true,
      onboarding: {
        schemaVersion: 1,
        status: 'skipped',
        projectId: 'p1',
        activeRuntimeId: null,
        step: 'complete',
        origin: { kind: 'project_team', projectId: 'p1' },
        updatedAt: '2026-12-23T00:00:00.000Z',
        skippedAt: '2026-12-23T00:00:00.000Z',
        completedAt: null
      },
      views: [view({ status: 'not_installed', binary: {
        status: 'not_installed',
        resolvedPath: null,
        version: null,
        minimumVersion: null,
        overridePath: null,
        source: null,
        reason: '未找到可执行文件'
      }, protocol: { status: 'unverified', detail: null, verifiedAt: null } })],
      selectedRuntimeId: null
    })
    const html = renderToStaticMarkup(createElement(RuntimeOnboardingWizard))
    expect(html).toContain('配置「冷启动项目」的 AI 管家')
    expect(html).toContain('选择或安装一个 Runtime')
    expect(html).toContain('暂时跳过')
    expect(html).toContain('继续配置')
    expect(html).toContain('runtime-setup-panel')
    expect(html).toContain('未安装')
  })

  it('renders uncertain recovery banner without activeInstall and excludes media CLI in agentOnly onboarding mode', () => {
    const mediaView = view({
      runtimeId: 'cli_mmx',
      label: 'MiniMax CLI (mmx)',
      kind: 'media',
      status: 'ready'
    })
    const uncertainView = view({
      runtimeId: 'cli_claude',
      label: 'Claude Code (claude)',
      kind: 'agent',
      status: 'uncertain',
      activeInstall: null
    })
    seedRuntimeState({ views: [mediaView, uncertainView], loading: false })

    const settingsHtml = renderToStaticMarkup(createElement(RuntimeSetupPanel))
    expect(settingsHtml).toContain('安装结果未明，先重新检测以核对二进制状态')
    expect(settingsHtml).toContain('媒体依赖（独立工具，不作为项目管家）')
    expect(settingsHtml).toContain('MiniMax CLI (mmx)')

    const wizardPanelHtml = renderToStaticMarkup(
      createElement(RuntimeSetupPanel, { agentOnly: true, onSelectRuntime: () => undefined })
    )
    expect(wizardPanelHtml).toContain('Claude Code (claude)')
    expect(wizardPanelHtml).not.toContain('MiniMax CLI (mmx)')
  })
})
