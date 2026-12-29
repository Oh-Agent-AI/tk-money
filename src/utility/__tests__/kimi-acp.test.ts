import { describe, expect, it } from 'vitest'
import { RUNTIME_CLI_DESCRIPTORS, RUNTIME_CLI_IDS } from '../../shared/runtime-cli-descriptors'
import { RUNTIME_DESCRIPTORS } from '../../shared/runtime-descriptors'
import {
  ACP_LAUNCH_PROFILES,
  DSH_ACP_SESSION_ADAPTER_VERSION,
  dshAcpSessionCapabilitySnapshot
} from '../runtime/dsh-acp-client'
import { sessionAdapterVersion } from '../agent-session/driver-factory'
import { AIE_SESSION_DRIVER_ADAPTER_VERSION } from '../agent-interaction/session-driver'

describe('Kimi Code ACP runtime wiring', () => {
  it('declares Kimi Code as a persistent ACP runtime with the kimi binary', () => {
    expect(RUNTIME_CLI_IDS).toContain('cli_kimi')
    expect(RUNTIME_DESCRIPTORS.cli_kimi).toEqual({
      sessionAttachment: 'persistent',
      driverKind: 'acp',
      sessionOrder: 6,
      toolChannel: 'session'
    })
    expect(RUNTIME_CLI_DESCRIPTORS.cli_kimi).toMatchObject({
      runtimeId: 'cli_kimi',
      kind: 'agent',
      driverKind: 'acp',
      binaryNames: ['kimi'],
      version: { args: ['--version'] }
    })
    expect(RUNTIME_CLI_DESCRIPTORS.cli_kimi.installer).toMatchObject({
      strategy: 'official_script',
      posixUrl: 'https://code.kimi.ai/kimi-code/install.sh',
      windowsUrl: 'https://code.kimi.ai/kimi-code/install.ps1'
    })
    expect(RUNTIME_CLI_DESCRIPTORS.cli_kimi.manualInstall.commands.darwin).toContain(
      'npm install -g @moonshot-ai/kimi-code'
    )
  })

  it('launches kimi acp and uses the shared ACP session adapter contract', () => {
    expect(ACP_LAUNCH_PROFILES.cli_kimi).toMatchObject({
      resolveId: 'cli_kimi',
      extraArgs: ['acp'],
      label: 'Kimi Code'
    })
    const snapshot = dshAcpSessionCapabilitySnapshot('cli_kimi')
    expect(snapshot.runtimeId).toBe('cli_kimi')
    expect(snapshot.adapterVersion).toBe(DSH_ACP_SESSION_ADAPTER_VERSION)
    expect(sessionAdapterVersion('cli_kimi')).toBe(AIE_SESSION_DRIVER_ADAPTER_VERSION)
    expect(sessionAdapterVersion('cli_kimi', 'legacy')).toBe(DSH_ACP_SESSION_ADAPTER_VERSION)
  })
})
