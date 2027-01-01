import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  PROJECT_MEMORY_LIMITS,
  type AppSettings,
  type Project,
  type ProjectMemoryEntry,
  type ProjectMemoryOverview,
  type SetProjectDirectoryResult
} from '../../shared/contracts'
import { IPC_CHANNELS } from '../../shared/ipc'
import { createUtilityRuntime } from '../index'
import { applyMigrations, SCHEMA_VERSION } from '../db/schema'
import { AdeStore } from '../db/store'
import { memoryFileError, writeMemoryFile } from '../memory/memory-file'
import { memoryOverview } from '../memory/memory-overview'
import { selectMemoryForPrompt } from '../memory/prompt-memory'

const tempDirs: string[] = []

function makeTempDir(prefix = 'tk-money-contract-v12-v14-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeMemoryEntry(
  id: string,
  content: string,
  createdAt: string,
  source: ProjectMemoryEntry['source'] = 'ceo'
): ProjectMemoryEntry {
  return {
    id,
    projectId: 'proj_test',
    content,
    source,
    sourceRetrospectiveId: null,
    createdAt
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('v12-v14 契约层迁移、记忆、标题、设置与 RPC', () => {
  it('v11 升级到 v14：新列新表到位，旧行 title / work_dir 保持为空且幂等', () => {
    expect(SCHEMA_VERSION).toBe(72)
    const dir = makeTempDir()
    const dbPath = join(dir, 'ade.sqlite')

    let sessionId = ''
    const first = new AdeStore(dbPath, dir)
    try {
      const project = first.createProject({ name: '迁移测试项目', category: '童鞋' })
      const session = first.createAgentSession({
        projectId: project.id,
        agentRole: 'coordinator',
        runtimeId: 'cli_dsh',
        surface: 'panel'
      })
      sessionId = session.id

      // 降回 v11，模拟旧版应用留下的数据库
      first.db.exec('ALTER TABLE agent_sessions DROP COLUMN title')
      first.db.exec('ALTER TABLE agent_sessions DROP COLUMN title_source')
      first.db.exec('ALTER TABLE agent_sessions DROP COLUMN work_dir')
      first.db.exec('DROP TABLE app_settings')
      first.db.prepare('DELETE FROM schema_migrations WHERE version > 11').run()
    } finally {
      first.close()
    }

    const reopened = new AdeStore(dbPath, dir)
    try {
      // 再次执行迁移应幂等
      applyMigrations(reopened.db)

      const migrations = (
        reopened.db
          .prepare('SELECT version, name FROM schema_migrations WHERE version >= 12 ORDER BY version ASC')
          .all() as Array<Record<string, unknown>>
      ).map((r) => [Number(r.version), String(r.name)])
      expect(migrations).toEqual([
        [12, 'agent_session_titles_v12'],
        [13, 'agent_session_work_dir_v13'],
        [14, 'app_settings_v14'],
        [15, 'business_profile_and_platform_account_v15'],
        [16, 'task_execution_contract_v16'],
        [17, 'manual_publish_receipt_v17'],
        [18, 'metric_observations_v18'],
        [19, 'verified_costs_and_budget_v19'],
        [20, 'prompt_reference_trace_v20'],
        [21, 'approved_memory_snapshot_v21'],
        [22, 'production_cost_reservations_v22'],
        [23, 'cost_reservation_lifecycle_v23'],
        [24, 'manager_task_contract_v24'],
        [25, 'agent_run_cost_unknown_v25'],
        [26, 'manager_runtime_state_v26'],
        [27, 'manager_event_recovery_v27'],
        [28, 'cost_authorization_v28'],
        [29, 'plan_preview_persistence_v29'],
        [30, 'runtime_adapter_observations_v30'],
        [31, 'long_run_checkpoints_v31'],
        [32, 'work_order_core_v32'],
        [33, 'work_order_acceptance_v33'],
        [34, 'work_order_blockers_v34'],
        [35, 'worker_collaboration_v35'],
        [36, 'scheduler_hooks_v36'],
        [37, 'agent_session_run_links_v37'],
        [38, 'worker_lease_stop_gate_v38'],
        [39, 'run_stop_block_v39'],
        [40, 'workflow_run_records_v40'],
        [41, 'workflow_task_starts_v41'],
        [42, 'workflow_item_outputs_v42'],
        [43, 'task_dependencies_v43'],
        [44, 'artifact_input_snapshots_v44'],
        [45, 'task_quality_reviews_v45'],
        [46, 'task_quality_report_evidence_v46'],
        [47, 'team_discussion_and_handoff_v47'],
        [48, 'team_memory_index_v48'],
        [49, 'team_contexts_v49'],
        [50, 'team_deliveries_v50'],
        [51, 'chat_send_requests_v51'],
        [52, 'team_member_authority_v52'],
        [53, 'bot_message_quoted_refs_v53'],
        [54, 'project_chat_audience_v54'],
        [55, 'session_ownership_and_associations_v55'],
        [56, 'member_work_turns_v56'],
        [57, 'member_execution_pauses_v57'],
        [58, 'member_execution_pause_action_v58'],
        [59, 'member_work_brief_v59'],
        [60, 'context_search_index_v60'],
        [61, 'manager_autonomous_operations_v61'],
        [62, 'agent_interaction_receipts_v62'],
        [63, 'project_execution_unification_v63'],
        [64, 'scheduler_precheck_grace_v64'],
        [65, 'member_collab_aie_match_v65'],
        [66, 'controlled_publish_v66'],
        [67, 'night_shift_v67'],
        [68, 'feishu_channel_v68'],
        [69, 'publish_after_approval_v69'],

        [70, 'dual_dsh_engine_v70'],
        [71, 'knowledge_sync_outbox_v71'],
        [72, 'workflow_review_snapshot_v72']
      ])

      const sessionColumns = (
        reopened.db.prepare('PRAGMA table_info(agent_sessions)').all() as Array<Record<string, unknown>>
      ).map((c) => String(c.name))
      expect(sessionColumns).toEqual(
        expect.arrayContaining(['title', 'title_source', 'work_dir'])
      )

      const settingsColumns = (
        reopened.db.prepare('PRAGMA table_info(app_settings)').all() as Array<Record<string, unknown>>
      ).map((c) => String(c.name))
      expect(settingsColumns).toEqual(['key', 'value', 'updated_at'])

      // 旧行不回填：title / titleSource / workDir 均为空
      const legacy = reopened.getAgentSession(sessionId)!
      expect(legacy.title).toBeNull()
      expect(legacy.titleSource).toBeNull()
      expect(legacy.workDir).toBeNull()
    } finally {
      reopened.close()
    }
  })

  it('项目记忆支持增改删与 source，且超长内容在保存时被拦下', () => {
    const dir = makeTempDir()
    const store = new AdeStore(join(dir, 'ade.sqlite'), dir)
    try {
      const project = store.createProject({ name: '记忆测试', category: '家居' })

      const retroEntry = store.createProjectMemory({
        projectId: project.id,
        content: '前 3 秒钩子留存更高',
        createdAt: '2026-12-10T00:00:00.000Z'
      })
      expect(retroEntry.source).toBe('retro')

      const ceoEntry = store.createProjectMemory({
        projectId: project.id,
        content: '这个客户不要用 AI 口播',
        source: 'ceo',
        createdAt: '2026-12-11T00:00:00.000Z'
      })
      expect(ceoEntry.source).toBe('ceo')

      // 修改内容不改变 source 和 createdAt
      const updated = store.updateProjectMemoryContent(ceoEntry.id, '这个客户禁止 AI 口播和虚拟人')
      expect(updated.content).toBe('这个客户禁止 AI 口播和虚拟人')
      expect(updated.source).toBe('ceo')
      expect(updated.createdAt).toBe(ceoEntry.createdAt)

      // 超过 200 字或空串拦下
      expect(() =>
        store.createProjectMemory({
          projectId: project.id,
          content: '字'.repeat(PROJECT_MEMORY_LIMITS.entryChars + 1),
          source: 'ceo'
        })
      ).toThrow()
      expect(() => store.updateProjectMemoryContent(ceoEntry.id, '   ')).toThrow()

      // overview 统计正确
      const overview = memoryOverview(store, project.id)
      expect(overview.entries).toHaveLength(2)
      expect(overview.entries.every((e) => e.inPrompt)).toBe(true)
      expect(overview.carriedCount).toBe(2)
      expect(overview.omittedCount).toBe(0)
      expect(overview.limitCount).toBe(PROJECT_MEMORY_LIMITS.count)
      expect(overview.limitChars).toBe(PROJECT_MEMORY_LIMITS.totalChars)
      expect(overview.memoryFileError).toBeNull()

      // 删除返回被删条目，重复删返回 null
      const removed = store.deleteProjectMemory(retroEntry.id)
      expect(removed?.id).toBe(retroEntry.id)
      expect(store.deleteProjectMemory(retroEntry.id)).toBeNull()
      expect(store.listProjectMemory(project.id).map((e) => e.id)).toEqual([ceoEntry.id])
    } finally {
      store.close()
    }
  })

  it('selectMemoryForPrompt 遵守从新到旧、30 条上限、2000 字上限（以字数为准）与挤掉规则', () => {
    // 1. 条数上限：35 条短条目乱序传入 → 最新 30 条进入，最旧 5 条被挤掉
    const shortEntries: ProjectMemoryEntry[] = []
    for (let i = 1; i <= 35; i++) {
      const day = String(i).padStart(2, '0')
      shortEntries.push(makeMemoryEntry(`m_${i}`, `记忆第${day}条`, `2026-11-01T00:00:${day}.000Z`))
    }
    const byCount = selectMemoryForPrompt(shortEntries)
    expect(byCount[0].id).toBe('m_35')
    expect(byCount.filter((e) => e.inPrompt).map((e) => e.id)).toEqual(
      Array.from({ length: 30 }, (_, idx) => `m_${35 - idx}`)
    )
    expect(byCount.filter((e) => !e.inPrompt).map((e) => e.id)).toEqual([
      'm_5',
      'm_4',
      'm_3',
      'm_2',
      'm_1'
    ])

    // 2. 字数上限优先于条数上限：15 条各 200 字（未超 30 条，但总计 3000 字）→ 最新 10 条（2000 字）进入
    const longEntries: ProjectMemoryEntry[] = []
    for (let i = 1; i <= 15; i++) {
      const sec = String(i).padStart(2, '0')
      longEntries.push(
        makeMemoryEntry(`l_${i}`, '测'.repeat(200), `2026-12-01T00:00:${sec}.000Z`)
      )
    }
    const byChars = selectMemoryForPrompt(longEntries)
    expect(byChars.filter((e) => e.inPrompt)).toHaveLength(10)
    expect(byChars.filter((e) => !e.inPrompt).map((e) => e.id)).toEqual([
      'l_5',
      'l_4',
      'l_3',
      'l_2',
      'l_1'
    ])

    // 3. 触及字数上限后，更旧的短条目不会越过被挤掉的较新条目插队进入
    const cutoffEntries: ProjectMemoryEntry[] = [
      makeMemoryEntry('oldest_short', '短'.repeat(20), '2026-12-01T00:00:01.000Z'),
      makeMemoryEntry('mid_overflow', '中'.repeat(100), '2026-12-01T00:00:02.000Z'),
      ...Array.from({ length: 10 }, (_, idx) =>
        makeMemoryEntry(
          `new_${idx}`,
          '新'.repeat(195),
          `2026-12-01T00:00:${String(10 + idx).padStart(2, '0')}.000Z`
        )
      )
    ]
    const cutoffResult = selectMemoryForPrompt(cutoffEntries)
    const byId = new Map(cutoffResult.map((e) => [e.id, e.inPrompt]))
    expect(byId.get('new_9')).toBe(true)
    expect(byId.get('new_0')).toBe(true)
    expect(byId.get('mid_overflow')).toBe(false)
    expect(byId.get('oldest_short')).toBe(false)
  })

  it('Agent 会话标题优先显示存的名，user 改名后不被 model 覆盖，work_dir 可落库', () => {
    const dir = makeTempDir()
    const store = new AdeStore(join(dir, 'ade.sqlite'), dir)
    try {
      const project = store.createProject({ name: '会话测试', category: '鞋服' })
      const session = store.createAgentSession({
        projectId: project.id,
        agentRole: 'coordinator',
        runtimeId: 'cli_dsh',
        surface: 'panel'
      })
      store.appendAgentSessionEvent(session.id, 'user', { text: '帮我分析东南亚童鞋爆款视频结构' })

      // 未存标题：显示第一条用户消息，titleSource 为 null
      let summaries = store.listAgentSessionSummaries(project.id, 'panel')
      expect(summaries).toHaveLength(1)
      expect(summaries[0].title).toBe('帮我分析东南亚童鞋爆款视频结构')
      expect(summaries[0].titleSource).toBeNull()
      expect(summaries[0].lastMessagePreview).toBe('帮我分析东南亚童鞋爆款视频结构')

      // Agent 起名：列表显示保存的标题，来源 model
      store.updateAgentSessionTitle(session.id, '东南亚童鞋爆款结构分析', 'model')
      summaries = store.listAgentSessionSummaries(project.id, 'panel')
      expect(summaries[0].title).toBe('东南亚童鞋爆款结构分析')
      expect(summaries[0].titleSource).toBe('model')

      // CEO 改名：来源变为 user，且后续 model 写入不得覆盖
      store.updateAgentSessionTitle(session.id, 'CEO 手动标题', 'user')
      store.updateAgentSessionTitle(session.id, '迟到的模型标题', 'model')
      summaries = store.listAgentSessionSummaries(project.id, 'panel')
      expect(summaries[0].title).toBe('CEO 手动标题')
      expect(summaries[0].titleSource).toBe('user')

      // 记录工作目录
      const withDir = store.setAgentSessionWorkDir(session.id, project.projectDir)
      expect(withDir.workDir).toBe(project.projectDir)
      expect(store.getAgentSession(session.id)?.workDir).toBe(project.projectDir)
    } finally {
      store.close()
    }
  })

  it('应用设置默认均为 true，支持部分改写与持久化；botSummarize 已退役不再读写', () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'ade.sqlite')

    const first = new AdeStore(dbPath, dir)
    try {
      expect(first.getAppSettings()).toEqual({
        agentAutoName: true
      })

      const partial = first.updateAppSettings({ agentAutoName: false })
      expect(partial).toEqual({
        agentAutoName: false
      })
    } finally {
      first.close()
    }

    const reopened = new AdeStore(dbPath, dir)
    try {
      expect(reopened.getAppSettings()).toEqual({
        agentAutoName: false
      })
    } finally {
      reopened.close()
    }
  })

  it('L11 设置半边：库里的旧 botSummarize 行不动、不迁移，读回的对象里没有它', () => {
    const dir = makeTempDir()
    const store = new AdeStore(join(dir, 'ade.sqlite'), dir)
    try {
      // 旧版本写下的设置行：读设置时被忽略，写设置时不清理（不迁移）
      store.db
        .prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)')
        .run('botSummarize', 'false', '2026-12-01T00:00:00.000Z')
      expect(store.getAppSettings()).toEqual({ agentAutoName: true })

      const after = store.updateAppSettings({ agentAutoName: false })
      expect(after).toEqual({ agentAutoName: false })
      const rows = store.db
        .prepare("SELECT value FROM app_settings WHERE key = 'botSummarize'")
        .all() as Array<{ value?: unknown }>
      expect(rows).toHaveLength(1)
      expect(String(rows[0]!.value)).toBe('false')
    } finally {
      store.close()
    }
  })

  it('工具进程 RPC 覆盖记忆、设置、项目目录缺失检查与目录更换', async () => {
    const dir = makeTempDir()
    const runtime = createUtilityRuntime({
      dataDir: dir,
      dbPath: join(dir, 'ade.sqlite'),
      skillsDir: join(dir, 'empty-skills')
    })

    try {
      const created = runtime.store.createProject({ name: 'RPC 项目', category: '美妆' })
      expect(created.projectDir).toBe(dirname(created.memoryPath))

      // PROJECTS_LIST：目录存在时 directoryMissing 为 false，删掉后为 true
      const listBefore = await runtime.handleRequest({
        id: '1',
        method: IPC_CHANNELS.PROJECTS_LIST
      })
      expect(listBefore.ok).toBe(true)
      const projBefore = (listBefore.result as Project[]).find((p) => p.id === created.id)!
      expect(projBefore.directoryMissing).toBe(false)

      rmSync(created.projectDir, { recursive: true, force: true })
      const listAfter = await runtime.handleRequest({
        id: '2',
        method: IPC_CHANNELS.PROJECTS_LIST
      })
      const projAfter = (listAfter.result as Project[]).find((p) => p.id === created.id)!
      expect(projAfter.directoryMissing).toBe(true)

      // MEMORY_ADD / LIST / UPDATE / REMOVE
      const added = await runtime.handleRequest({
        id: '3',
        method: IPC_CHANNELS.MEMORY_ADD,
        params: { projectId: created.id, content: '只投东南亚市场' }
      })
      expect(added.ok).toBe(true)
      const addedOverview = added.result as ProjectMemoryOverview
      expect(addedOverview.carriedCount).toBe(1)
      expect(addedOverview.entries[0].source).toBe('ceo')
      expect(addedOverview.entries[0].inPrompt).toBe(true)

      const entryId = addedOverview.entries[0].id
      const updated = await runtime.handleRequest({
        id: '4',
        method: IPC_CHANNELS.MEMORY_UPDATE,
        params: { id: entryId, content: '首期只投越南和泰国' }
      })
      expect(updated.ok).toBe(true)
      expect((updated.result as ProjectMemoryOverview).entries[0].content).toBe('首期只投越南和泰国')

      const removed = await runtime.handleRequest({
        id: '5',
        method: IPC_CHANNELS.MEMORY_REMOVE,
        params: { id: entryId }
      })
      expect(removed.ok).toBe(true)
      expect((removed.result as ProjectMemoryOverview).entries).toHaveLength(0)

      // SETTINGS_GET / SETTINGS_UPDATE：botSummarize 已退役（会话上下文注入规格 §6.7 → L11），
      // 传它不再起作用，读回的对象里也没有它
      const settingsRes = await runtime.handleRequest({
        id: '6',
        method: IPC_CHANNELS.SETTINGS_UPDATE,
        params: { agentAutoName: false, botSummarize: true }
      })
      expect(settingsRes.ok).toBe(true)
      expect(settingsRes.result as AppSettings).toEqual({
        agentAutoName: false
      })
      expect('botSummarize' in (settingsRes.result as AppSettings)).toBe(false)

      // 目录被删之后写不进去：不重建目录，原因记在 memoryFileError 里（spec §9.3）
      const lostWrite = await writeMemoryFile(runtime.store, created.id)
      expect(lostWrite.changed).toBe(false)
      expect(lostWrite.error).toContain('项目目录不存在')
      expect(memoryFileError(created.id)).toBe(lostWrite.error)
      expect(existsSync(created.projectDir)).toBe(false)

      // PROJECTS_SET_DIRECTORY：目录存在且可写就成功，记忆文件和素材目录指到新目录，旧目录不重建
      const setDirRes = await runtime.handleRequest({
        id: '7',
        method: IPC_CHANNELS.PROJECTS_SET_DIRECTORY,
        params: { projectId: created.id, directory: dir }
      })
      expect(setDirRes.ok).toBe(true)
      const setDir = setDirRes.result as SetProjectDirectoryResult
      expect(setDir.project.projectDir).toBe(resolve(dir))
      expect(setDir.project.memoryPath).toBe(join(dir, 'MEMORY.md'))
      expect(setDir.memoryFileError).toBeNull()
      expect(memoryFileError(created.id)).toBeNull()
      expect(existsSync(join(dir, 'MEMORY.md'))).toBe(true)
      expect(existsSync(join(dir, 'assets'))).toBe(true)
      expect(existsSync(created.projectDir)).toBe(false)

      // AGENT_SESSION_RENAME：会话不存在时报错，不静默成功
      const renameRes = await runtime.handleRequest({
        id: '8',
        method: IPC_CHANNELS.AGENT_SESSION_RENAME,
        params: { sessionId: 'sess_any', title: '新名字' }
      })
      expect(renameRes.ok).toBe(false)
      expect(renameRes.error).toContain('not found')

      // 并发两次新增（2026-12-14 审查 P1）：导出按项目串行，MEMORY.md 必须两条都有，
      // 不能让旧快照最后落盘把新内容盖掉
      const [conc1, conc2] = await Promise.all([
        runtime.handleRequest({
          id: '9',
          method: IPC_CHANNELS.MEMORY_ADD,
          params: { projectId: created.id, content: '并发记忆甲' }
        }),
        runtime.handleRequest({
          id: '10',
          method: IPC_CHANNELS.MEMORY_ADD,
          params: { projectId: created.id, content: '并发记忆乙' }
        })
      ])
      expect(conc1.ok).toBe(true)
      expect(conc2.ok).toBe(true)
      const concFile = readFileSync((setDir.project.memoryPath), 'utf-8')
      expect(concFile).toContain('并发记忆甲')
      expect(concFile).toContain('并发记忆乙')
    } finally {
      runtime.store.close()
    }
  })
})
