import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { AdeStore } from '../src/utility/db/store'
import { enqueueManagerEvent } from '../src/utility/db/manager-events'
import { getManagerSettings } from '../src/utility/db/manager-policy'
import { createManagerActionTool } from '../src/utility/bot/manager-executor'
import type { ManagerActionEnvelope } from '../src/shared/manager-contracts'

/**
 * §9 第 9 条：在真实 Electron 业务验收产出的隔离 DB **副本**上回放真实事件与真实 Manager 动作。
 * 只读复制原库文件（app 已关闭），所有验证在副本上执行，不改业务验收原始证据库。
 */
describe('§9 第 9 条真实隔离库回放幂等', () => {
  it('同一失败事件与同一 actionId 重放不会重复建成员/派工/发群消息', async () => {
    const srcDb = process.env.S9_DB_PATH || '/tmp/tk-s9-run/user-data/ade-data/ade.sqlite'
    const runDir = process.env.S9_RUN_DIR || '/tmp/tk-s9-run'
    if (!fs.existsSync(srcDb)) throw new Error('S9_DB_PATH must point to an existing S9 database')
    fs.mkdirSync(runDir, { recursive: true })
    const replayDir = fs.mkdtempSync(path.join(runDir, 'replay-copy-'))
    const replayDbPath = path.join(replayDir, 'ade.sqlite')
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(srcDb + suffix)) fs.copyFileSync(srcDb + suffix, replayDbPath + suffix)
    }

    const store = new AdeStore(replayDbPath, path.join(replayDir, 'ade-data'))
    try {
      const projects = store.db.prepare('SELECT id FROM projects ORDER BY created_at DESC LIMIT 1').all() as Array<{ id: string }>
      const projectId = process.env.S9_PROJECT_ID || projects[0]?.id
      expect(projectId).toBeTruthy()
      if (!projectId) return

      const countOf = (table: string): number =>
        Number((store.db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE project_id = ?`).get(projectId) as { c: number }).c)
      const tables = ['team_members', 'member_work_turns', 'team_messages', 'manager_action_ledger', 'manager_events']
      const beforeCounts = Object.fromEntries(tables.map((t) => [t, countOf(t)]))

      // 1. 真实失败事件重放：取业务链里真实入库的 member_turn_finished（或 task_failed）事件再入队
      const failureEvent = store.db
        .prepare("SELECT event_id, type, ref, payload_json, state_version, occurred_at FROM manager_events WHERE project_id = ? AND (type = 'task_failed' OR (type = 'member_turn_finished' AND json_extract(payload_json, '$.outcome') = 'failed')) ORDER BY received_at ASC LIMIT 1")
        .get(projectId) as
        | { event_id: string; type: string; ref: string; payload_json: string | null; state_version: number; occurred_at: string }
        | undefined
      expect(failureEvent).toBeTruthy()
      if (failureEvent) {
        const payload = failureEvent.payload_json ? JSON.parse(failureEvent.payload_json) : undefined
        const replayResult = enqueueManagerEvent(
          store,
          projectId,
          {
            eventId: failureEvent.event_id,
            type: failureEvent.type as never,
            ref: failureEvent.ref,
            occurredAt: failureEvent.occurred_at || new Date().toISOString(),
            stateVersion: failureEvent.state_version ?? 0
          },
          payload
        )
        expect(replayResult.duplicate).toBe(true)
        expect(replayResult.inserted).toBe(false)
      }

      // 2. 真实已执行 Manager 动作（invite / delegate_member_work）同 actionId 重放：走真实 createManagerActionTool
      const actionRows = store.db
        .prepare("SELECT envelope_json, receipt_json FROM manager_action_ledger WHERE project_id = ? AND action_kind IN ('team_member_invite', 'delegate_member_work') ORDER BY created_at ASC")
        .all(projectId) as Array<{ envelope_json: string; receipt_json: string }>
      const policy = getManagerSettings(store, projectId).policy
      const tool = createManagerActionTool({
        store,
        projectId,
        policy,
        liveAuthorization: () => {
          const settings = getManagerSettings(store, projectId)
          return {
            revision: settings.revision,
            policy: settings.policy,
            managerEnabled: settings.enabled,
            paused: false
          } as never
        }
      })
      const kinds = actionRows.map(row => JSON.parse(row.envelope_json).action.kind)
      expect(kinds).toContain('team_member_invite')
      expect(kinds.filter(kind => kind === 'delegate_member_work').length).toBeGreaterThanOrEqual(2)
      const replayedKinds: string[] = []
      for (const row of actionRows) {
        const envelope = JSON.parse(row.envelope_json) as ManagerActionEnvelope
        const receipt = await tool.execute(envelope)
        expect(receipt.actionId).toBe(envelope.actionId)
        expect(receipt).toEqual(JSON.parse(row.receipt_json))
        replayedKinds.push(`${envelope.action.kind}:${receipt.status}`)
      }

      const afterCounts = Object.fromEntries(tables.map((t) => [t, countOf(t)]))
      console.log('[s9-replay] counts before/after:', JSON.stringify({ beforeCounts, afterCounts, replayedKinds }))
      expect(afterCounts).toEqual(beforeCounts)
    } finally {
      store.close()
      fs.rmSync(replayDir, { recursive: true, force: true })
    }
  }, 120_000)
})
