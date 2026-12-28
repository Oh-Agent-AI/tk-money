import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterAll, describe, expect, it } from 'vitest'
import { AgentSessionService } from '../agent-session/service'
import { AdeStore } from '../db/store'
import { inviteTeamMember } from '../db/team-member-lifecycle'
import { setTeamWorkMemoryEnabled, isTeamWorkMemoryEnabled } from '../db/team-contexts'
import { freshSessionAdapterVerification, ensureSessionAdapterVerified } from '../agent-session/session-adapter-verification'

const target = process.env.ADE_REAL_D5E_ACCEPTANCE
const resources: Array<() => Promise<void> | void> = []

async function disposeResources(): Promise<void> {
  while (resources.length) await resources.pop()!()
}

afterAll(disposeResources)

function makeService(store: AdeStore, dataDir: string): AgentSessionService {
  const service = new AgentSessionService(store, { dataDir })
  resources.push(async () => {
    await service.closeAllAndWait(500)
  })
  return service
}

describe.skipIf(target !== 'codex' && target !== 'codex-work')('D5-E real Codex persistent conversation', () => {
  const direct = target !== 'codex-work'
  const contextKey = direct ? 'direct' : 'member-work:team'
  it('resumes the verified native thread after the host service restarts', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'tk-d5e-real-codex-'))
    const dbPath = join(dataDir, 'ade.sqlite')
    const store = new AdeStore(dbPath, dataDir)
    resources.push(() => store.close())
    const service = makeService(store, dataDir)
    const verification = await ensureSessionAdapterVerified({ service, store, runtimeId: 'cli_codex', force: true })
    expect(verification.probe).toMatchObject({ started: true, closed: true, processExited: true, outcome: 'verified' })

    const projectId = store.createProject({
      name: '真实 Codex 续接验收', category: '软件', projectDir: dataDir,
      businessProfile: { domain: 'saas_growth', goal: 'traffic', purpose: 'promotion' }
    }).id
    setTeamWorkMemoryEnabled(store, projectId, true)
    const memberId = inviteTeamMember(store, {
      projectId, displayName: 'Codex 续接成员', role: 'research', runtimeId: 'cli_codex',
      responsibility: '只读会话验收', systemPrompt: '不要调用工具，不要修改文件，只回答用户问题。',
      discussOnly: true, separateIdentity: true
    }).memberId
    const opened = await service.openMemberContext({ projectId, memberId, contextKey })
    expect(opened.session?.runtimeId).toBe('cli_codex')
    const fingerprint = service.sessionAdapterFingerprint('cli_codex')
    console.log(JSON.stringify({ persistenceDiagnostics: {
      workMemory: isTeamWorkMemoryEnabled(store, projectId), purpose: opened.session!.purpose,
      fingerprint, verification: fingerprint ? freshSessionAdapterVerification(store, fingerprint) : null
    } }))
    expect(service.resolveSessionPersistence(opened.session!)).toBe('persistent')
    const token = `TK${Math.random().toString(36).slice(2, 10).toUpperCase()}`
    const first = await service.send(opened.session!.id, `记住本次只读验收暗号 ${token}。不要调用工具，只回复：已记住 ${token}`, {
      clientRequestId: 'real-codex-first', expectedProjectId: projectId, expectedMemberId: memberId, direct,
      timeoutMs: 150_000
    })
    if (first.sendState !== 'completed') {
      console.log(JSON.stringify({ firstSendFailure: first, events: store.listAgentSessionEvents(opened.session!.id).slice(-12) }))
      throw new Error(first.message)
    }
    const nativeBefore = store.getAgentSession(opened.session!.id)?.nativeSessionId
    expect(nativeBefore).toBeTruthy()
    await disposeResources()

    const reopenedStore = new AdeStore(dbPath, dataDir)
    resources.push(() => reopenedStore.close())
    const reopenedService = makeService(reopenedStore, dataDir)
    const resumed = await reopenedService.openMemberContext({ projectId, memberId, contextKey })
    expect(resumed.continuity.continuityMode).toBe('resumed')
    expect(resumed.session?.nativeSessionId).toBe(nativeBefore)
    const second = await reopenedService.send(resumed.session!.id, '不要调用工具。本次只读验收暗号是什么？只回复暗号原文。', {
      clientRequestId: 'real-codex-second', expectedProjectId: projectId, expectedMemberId: memberId, direct,
      timeoutMs: 150_000
    })
    expect(second.sendState).toBe('completed')
    if (second.sendState !== 'completed') throw new Error(second.message)
    expect(second.text).toContain(token)
    console.log(JSON.stringify({
      runtime: 'cli_codex', continuity: resumed.continuity.continuityMode,
      adeSessionId: resumed.session!.id, nativeIdMatched: resumed.session?.nativeSessionId === nativeBefore,
      tokenRoundTrip: true, modelUsed: second.modelUsed ?? null
    }))
  }, 300_000)
})

describe.skipIf(target !== 'zcode')('D5-E real ZCode direct conversation', () => {
  it('completes a minimal no-tool direct round trip', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'tk-d5e-real-zcode-'))
    const store = new AdeStore(join(dataDir, 'ade.sqlite'), dataDir)
    resources.push(() => store.close())
    const service = makeService(store, dataDir)
    const projectId = store.createProject({
      name: '真实 ZCode 会话验收', category: '软件', projectDir: dataDir,
      businessProfile: { domain: 'saas_growth', goal: 'traffic', purpose: 'promotion' }
    }).id
    const memberId = inviteTeamMember(store, {
      projectId, displayName: 'ZCode 会话成员', role: 'research', runtimeId: 'cli_zcode',
      responsibility: '只读会话验收', systemPrompt: '不要调用工具，不要修改文件，只回答用户问题。',
      discussOnly: true, separateIdentity: true
    }).memberId
    const opened = await service.openMemberContext({ projectId, memberId, contextKey: 'direct' })
    if (!opened.session) throw new Error(`ZCode session open failed: ${JSON.stringify(opened.continuity)}`)
    expect(opened.session.runtimeId).toBe('cli_zcode')
    const result = await service.send(opened.session!.id, '不要调用工具，只回复 ZCODE_DIRECT_OK。', {
      clientRequestId: 'real-zcode-first', expectedProjectId: projectId, expectedMemberId: memberId, direct: true,
      timeoutMs: 150_000
    })
    if (result.sendState !== 'completed') {
      console.log(JSON.stringify({ zcodeSendFailure: result, events: store.listAgentSessionEvents(opened.session!.id).slice(-12) }))
      throw new Error(result.message)
    }
    expect(result.text).toContain('ZCODE_DIRECT_OK')
    console.log(JSON.stringify({ runtime: 'ZCode 0.18.4', roundTrip: true, modelUsed: result.modelUsed ?? null }))
  }, 300_000)
})
