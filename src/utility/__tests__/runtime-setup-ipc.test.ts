import { afterEach, describe, expect, it } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { IPC_CHANNELS } from '../../shared/ipc'
import { createUtilityRuntime } from '../index'

const dirs: string[] = []
const oldSeed = process.env.ADE_SEED_DEMO

afterEach(() => {
  if (oldSeed === undefined) delete process.env.ADE_SEED_DEMO
  else process.env.ADE_SEED_DEMO = oldSeed
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 50 })
})

describe('Runtime setup IPC', () => {
  it('exposes setup state, Binary Path, install plan, auth guard and onboarding through host IPC', async () => {
    process.env.ADE_SEED_DEMO = '0'
    const dir = mkdtempSync(join(tmpdir(), 'tk-runtime-ipc-'))
    dirs.push(dir)
    const util = createUtilityRuntime({
      dbPath: join(dir, 'store.sqlite'),
      dataDir: dir,
      skillsDir: join(process.cwd(), 'skills')
    })
    try {
      const cli = join(dir, 'bin', 'claude')
      mkdirSync(join(dir, 'bin'), { recursive: true })
      writeFileSync(cli, '#!/bin/sh\necho "claude 1.2.3"\n', 'utf-8')
      chmodSync(cli, 0o755)

      const onboarding = await util.handleRequest({
        id: 'onboarding-get',
        method: IPC_CHANNELS.RUNTIMES_ONBOARDING_GET
      })
      expect(onboarding.ok).toBe(true)
      expect((onboarding as { result: { step: string } }).result.step).toBe('create_project')

      const setup = await util.handleRequest({
        id: 'setup-list',
        method: IPC_CHANNELS.RUNTIMES_SETUP_LIST,
        params: { refresh: false }
      })
      expect(setup.ok).toBe(true)
      expect((setup as { result: unknown[] }).result.length).toBe(10)

      const binary = await util.handleRequest({
        id: 'set-binary',
        method: IPC_CHANNELS.RUNTIMES_SETUP_SET_BINARY_PATH,
        params: { runtimeId: 'cli_claude', binaryPath: cli }
      })
      expect(binary.ok).toBe(true)
      expect((binary as { result: { binary: { resolvedPath: string | null } } }).result.binary.resolvedPath).toBe(cli)

      const plan = await util.handleRequest({
        id: 'prepare-install',
        method: IPC_CHANNELS.RUNTIMES_SETUP_PREPARE_INSTALL,
        params: { runtimeId: 'cli_claude' }
      })
      expect(plan.ok).toBe(false)
      expect((plan as { error: string }).error).toContain('自定义 Binary Path')

      const project = util.store.createProject({ name: 'IPC 冷启动', category: '测试' })
      const started = await util.handleRequest({
        id: 'onboarding-start',
        method: IPC_CHANNELS.RUNTIMES_ONBOARDING_START,
        params: {
          projectId: project.id,
          origin: { kind: 'project_team', projectId: project.id }
        }
      })
      expect(started.ok).toBe(true)
      util.store.setRuntimeBinding({
        projectId: project.id,
        agentRole: 'coordinator',
        runtimeId: 'cli_claude'
      })
      const completed = await util.handleRequest({
        id: 'onboarding-complete',
        method: IPC_CHANNELS.RUNTIMES_ONBOARDING_COMPLETE,
        params: { projectId: project.id, runtimeId: 'cli_claude' }
      })
      expect(completed.ok).toBe(true)
      expect((completed as { result: { status: string } }).result.status).toBe('completed')

      const unapprovedProbe = await util.handleRequest({
        id: 'probe-unapproved',
        method: IPC_CHANNELS.RUNTIMES_SETUP_REAL_PROBE,
        params: { runtimeId: 'cli_claude' }
      })
      expect(unapprovedProbe.ok).toBe(false)
      expect((unapprovedProbe as { error: string }).error).toContain('明确确认')

      const auth = await util.handleRequest({
        id: 'auth-prepare',
        method: IPC_CHANNELS.RUNTIMES_SETUP_AUTH_PREPARE,
        params: { runtimeId: 'cli_claude' }
      })
      expect(auth.ok).toBe(true)
      expect((auth as { result: { interaction: { kind: string } } }).result.interaction.kind).toBe('terminal')
    } finally {
      util.store.close()
    }
    // 走真实探测：本机全局装了多个 CLI 时单次就接近 30s，并行回归里更久
  }, 120_000)
})
