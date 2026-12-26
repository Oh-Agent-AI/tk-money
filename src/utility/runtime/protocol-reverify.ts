/**
 * V1.5 管家自主运营 §5.2：启动后自动重握手。
 *
 * 对象：需要协议（acp / codex_app_server）且协议状态为过期或未验证（不是 failed、不是 not_applicable）
 * 的引擎，且该引擎被角色绑定（runtime_bindings / project_runtime_bindings）或被 active 成员使用
 * （team_member_runtime_prefs / team_members.runtime_binding_ref）。
 * 动作：依次调 runtimeSetup.verify(runtimeId, 'protocol')（零提示词握手，不花 token）。
 * 单飞、不阻塞启动、每个引擎每进程最多一次；写审计 runtime.protocol_reverified / runtime.protocol_reverify_failed。
 *
 * 能力档案 buildRuntimeCapabilityProfile 保持绝对被动：自动重验只在这里（启动任务）触发，不在读档案时触发。
 */
import type { RuntimeProviderId } from '../../shared/contracts'
import { RUNTIME_CLI_IDS } from '../../shared/runtime-cli-descriptors'
import { RUNTIME_DESCRIPTORS } from '../../shared/runtime-descriptors'
import type { AdeStore } from '../db/store'
import { protocolRequired } from './runtime-protocol-state'
import type { RuntimeSetupService } from './runtime-setup-service'

export const REVERIFY_DISABLED_ENV = 'ADE_DISABLE_PROTOCOL_REVERIFY'
export const REVERIFY_ENABLED_ENV = 'ADE_ENABLE_PROTOCOL_REVERIFY'

export interface ProtocolReverifyResult {
  skipped: boolean
  attempted: RuntimeProviderId[]
  verified: RuntimeProviderId[]
  failed: RuntimeProviderId[]
}

interface ReverifyState {
  inFlight: Promise<ProtocolReverifyResult> | null
  attempted: Set<string>
}

const reverifyStates = new WeakMap<object, ReverifyState>()

function stateFor(runtimeSetup: object): ReverifyState {
  let state = reverifyStates.get(runtimeSetup)
  if (!state) {
    state = { inFlight: null, attempted: new Set<string>() }
    reverifyStates.set(runtimeSetup, state)
  }
  return state
}

/** 启动钩子是否默认开启：Electron 或非 test 环境默认开；ADE_DISABLE_PROTOCOL_REVERIFY=1 关闭。 */
export function shouldAutoReverifyProtocolsOnStartup(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (env[REVERIFY_DISABLED_ENV] === '1') return false
  if (env[REVERIFY_ENABLED_ENV] === '1') return true
  if (process.versions.electron) return true
  return env.NODE_ENV !== 'test' && !env.VITEST
}

/** 被角色绑定或 active 成员使用的引擎 id（有序去重）。 */
export function listRuntimesInUse(store: AdeStore): RuntimeProviderId[] {
  const ids = new Set<string>()
  const push = (value: unknown): void => {
    if (typeof value === 'string' && (RUNTIME_CLI_IDS as readonly string[]).includes(value)) ids.add(value)
  }
  const bindingRows = store.db
    .prepare('SELECT runtime_id FROM runtime_bindings')
    .all() as Array<{ runtime_id?: string | null }>
  for (const row of bindingRows) push(row.runtime_id)
  const projectBindingRows = store.db
    .prepare('SELECT runtime_id FROM project_runtime_bindings')
    .all() as Array<{ runtime_id?: string | null }>
  for (const row of projectBindingRows) push(row.runtime_id)
  const prefRows = store.db
    .prepare(
      `SELECT p.runtime_id
         FROM team_member_runtime_prefs p
         JOIN team_members m ON m.id = p.member_id AND m.project_id = p.project_id
        WHERE m.status = 'active' AND p.runtime_id IS NOT NULL`
    )
    .all() as Array<{ runtime_id?: string | null }>
  for (const row of prefRows) push(row.runtime_id)
  const refRows = store.db
    .prepare(
      `SELECT runtime_binding_ref
         FROM team_members
        WHERE status = 'active' AND runtime_binding_ref IS NOT NULL
          AND kind IN ('agent', 'manager')`
    )
    .all() as Array<{ runtime_binding_ref?: string | null }>
  for (const row of refRows) push(row.runtime_binding_ref)
  return [...ids] as RuntimeProviderId[]
}

/**
 * 启动自动重握手。同一 runtimeSetup 实例上的并发调用共享同一个 Promise（单飞）；
 * 同一进程内每个引擎最多尝试一次，不论成败。调用方以 void 方式触发，不阻塞启动。
 */
export function reverifyStaleProtocolsOnStartup(input: {
  store: AdeStore
  runtimeSetup: Pick<RuntimeSetupService, 'listStates' | 'verify'>
  env?: NodeJS.ProcessEnv
}): Promise<ProtocolReverifyResult> {
  const env = input.env ?? process.env
  if (env[REVERIFY_DISABLED_ENV] === '1') {
    return Promise.resolve({ skipped: true, attempted: [], verified: [], failed: [] })
  }
  const state = stateFor(input.runtimeSetup)
  if (state.inFlight) return state.inFlight

  const run = (async (): Promise<ProtocolReverifyResult> => {
    const inUse = listRuntimesInUse(input.store)
    if (inUse.length === 0) {
      return { skipped: false, attempted: [], verified: [], failed: [] }
    }
    const views = await input.runtimeSetup.listStates({ refresh: false })
    const targets: RuntimeProviderId[] = []
    for (const view of views) {
      const runtimeId = view.runtimeId as RuntimeProviderId
      if (!inUse.includes(runtimeId)) continue
      const descriptor = RUNTIME_DESCRIPTORS[runtimeId]
      if (!descriptor || !protocolRequired(descriptor.driverKind)) continue
      // 过期或未验证（resolveRuntimeProtocolState 对两者都返回 unverified）；failed / not_applicable 跳过
      if (view.protocol.status !== 'unverified') continue
      if (state.attempted.has(runtimeId)) continue
      targets.push(runtimeId)
    }
    const attempted: RuntimeProviderId[] = []
    const verified: RuntimeProviderId[] = []
    const failed: RuntimeProviderId[] = []
    for (const runtimeId of targets) {
      state.attempted.add(runtimeId)
      attempted.push(runtimeId)
      try {
        const view = await input.runtimeSetup.verify(runtimeId, 'protocol')
        if (view.protocol.status === 'verified') {
          verified.push(runtimeId)
          input.store.recordActivity({
            actor: 'host',
            action: 'runtime.protocol_reverified',
            eventType: 'runtime_setup',
            decision: 'allowed',
            reason: '启动自动重握手通过',
            metadata: {
              runtimeId,
              engineIdentityKey: view.binary.engineIdentityKey ?? null
            }
          })
        } else {
          failed.push(runtimeId)
          input.store.recordActivity({
            actor: 'host',
            action: 'runtime.protocol_reverify_failed',
            eventType: 'runtime_setup',
            decision: 'blocked',
            reason: view.protocol.detail ?? '启动自动重握手未通过',
            metadata: { runtimeId, protocolStatus: view.protocol.status }
          })
        }
      } catch (error) {
        failed.push(runtimeId)
        const message = error instanceof Error ? error.message : String(error)
        input.store.recordActivity({
          actor: 'host',
          action: 'runtime.protocol_reverify_failed',
          eventType: 'runtime_setup',
          decision: 'blocked',
          reason: message,
          metadata: { runtimeId }
        })
      }
    }
    return { skipped: false, attempted, verified, failed }
  })()

  state.inFlight = run
  return run.finally(() => {
    if (state.inFlight === run) state.inFlight = null
  })
}

type VerifyProtocol = (id: RuntimeProviderId) => Promise<boolean>
const inquiryProbes = new WeakMap<AdeStore, VerifyProtocol>()

/** 每个宿主按引擎合并并发请求。一次失败后至少等待五分钟，禁止用委派循环不断启动 CLI。 */
export function registerInquiryProtocolProbe(store: AdeStore, verify: VerifyProtocol): void {
  const probes = new Map<string, { started: number; pending: Promise<boolean> }>()
  inquiryProbes.set(store, id => {
    const prior = probes.get(id)
    if (prior && Date.now() - prior.started < 300_000) return prior.pending
    const pending = Promise.resolve().then(() => verify(id)).catch(() => false).then(ok => {
      store.recordActivity({
        actor: 'host', eventType: 'runtime_setup',
        action: ok ? 'runtime.protocol_reverified' : 'runtime.protocol_reverify_failed',
        decision: ok ? 'allowed' : 'blocked', reason: '问询委派前零提示词协议复核', metadata: { runtimeId: id }
      })
      return ok
    })
    probes.set(id, { started: Date.now(), pending })
    return pending
  })
}

export async function probeInquiryProtocol(store: AdeStore, id: RuntimeProviderId): Promise<void> {
  if (process.env[REVERIFY_DISABLED_ENV] !== '1' && protocolRequired(RUNTIME_DESCRIPTORS[id].driverKind)) {
    await inquiryProbes.get(store)?.(id)
  }
}
