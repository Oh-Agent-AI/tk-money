import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentSessionHandle } from '../agent-session/session-handle'
import type { ZCodeAppServerSessionOptions } from '../agent-session/zcode-app-server-session'
import { AgentSessionService } from '../agent-session/service'
import { AdeStore } from '../db/store'
import { ensureDefaultTeam } from '../db/team-collaboration'
import { inviteTeamMember } from '../db/team-member-lifecycle'
import { resolveZcodeModelSelection } from '../runtime/zcode-provider-runtime'

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

describe('ZCode 会话模型覆盖传递', () => {
  it('支持裸 modelId、providerId/modelId 与 reasoning effort', () => {
    const base = { providerId: 'account:bigmodel-individual-coding-plan', modelId: 'GLM-5.4', reasoningLevel: 'max' }
    expect(resolveZcodeModelSelection(base, 'GLM-5.3')).toMatchObject({ modelId: 'GLM-5.3' })
    expect(resolveZcodeModelSelection(base, 'custom-provider/GLM-X', 'high')).toEqual({
      providerId: 'custom-provider', modelId: 'GLM-X', reasoningLevel: 'high'
    })
  })

  it('成员模型偏好写入 AgentSessionService 创建的 ZCode 驱动，而不是只用服务级默认', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'zcode-model-pass-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const store = new AdeStore(join(dir, 'db.sqlite'), dir)
    cleanups.push(() => store.close())
    const projectId = store.createProject({ name: 'ZCode 模型传递', category: '软件', projectDir: dir }).id
    ensureDefaultTeam(store, projectId)
    const memberId = inviteTeamMember(store, {
      projectId, displayName: 'ZCode 成员', role: 'research', runtimeId: 'cli_zcode'
    }).memberId
    store.db.prepare("UPDATE team_member_runtime_prefs SET model_override = 'GLM-5.3' WHERE member_id = ?").run(memberId)

    const seen: ZCodeAppServerSessionOptions[] = []
    const service = new AgentSessionService(store, {
      dataDir: dir,
      mcpEnabled: false,
      createSession: (driverOptions) => {
        expect(driverOptions).toMatchObject({ runtimeId: 'cli_zcode' })
        const options = driverOptions as ZCodeAppServerSessionOptions
        seen.push(options)
        return {
          capabilities: { streams: true, structuredOutput: false },
          sessionId: 'native-zcode',
          isClosed: false,
          async start() { return { sessionId: 'native-zcode', modelUsed: options.modelSelection?.modelId ?? null } },
          async prompt() { return { stopReason: 'end_turn', text: 'ok' } },
          close() {},
          async waitForExit() {}
        } as unknown as AgentSessionHandle
      }
    })
    cleanups.push(() => service.closeAllAndWait(500))
    const opened = await service.openMemberContext({ projectId, memberId, contextKey: 'direct' })
    expect(opened.session?.modelOverride).toBe('GLM-5.3')
    expect(seen[0]?.modelSelection).toMatchObject({ modelId: 'GLM-5.3' })
  })
})
