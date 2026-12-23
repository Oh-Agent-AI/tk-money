import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it } from 'vitest'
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
    expect(html).toContain('真实实测：未执行')
    expect(html).toContain('已就绪')
    expect(html).toContain('data-testid="binary-path-input-cli_codex"')
    expect(html).not.toContain('本机 CLI 探测矩阵')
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
})
