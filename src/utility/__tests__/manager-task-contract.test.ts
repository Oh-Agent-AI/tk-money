import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { GoalRef } from '../../shared/manager-contracts'
import { applyMigrations, openDatabase, SCHEMA_VERSION } from '../db/schema'
import { AdeStore } from '../db/store'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-task-contract-'))
  tempDirs.push(dir)
  return dir
}

function tableColumns(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>)
    .map((row) => String(row.name))
}

function migrationRows(db: DatabaseSync): Array<{ version: number; name: string }> {
  return (db.prepare('SELECT version, name FROM schema_migrations ORDER BY version ASC').all() as Array<Record<string, unknown>>)
    .map((row) => ({ version: Number(row.version), name: String(row.name) }))
}

function setupProject(store: AdeStore): string {
  return store.createProject({ name: '任务契约测试项目', category: '推广' }).id
}

/** 把当前 v24 库还原成 v23 结构：去掉 v24 新增的三列，并把 schema_migrations 停回 23。 */
function downgradeTaskContractToV23(dbPath: string): void {
  const db = new DatabaseSync(dbPath)
  try {
    expect(tableColumns(db, 'tasks')).toEqual(expect.arrayContaining(['objective_id', 'contributes_to', 'input_refs']))
    db.exec(`
      ALTER TABLE tasks DROP COLUMN objective_id;
      ALTER TABLE tasks DROP COLUMN contributes_to;
      ALTER TABLE tasks DROP COLUMN input_refs;
      DELETE FROM schema_migrations WHERE version >= 24;
    `)
  } finally {
    db.close()
  }
}

describe('Manager 任务契约落库（SPEC V1.1 §7.3）', () => {
  it('v23 旧库升级到 v24：升级前备份保留、旧任务原样保留、新列为 NULL 且重复迁移幂等', () => {
    expect(SCHEMA_VERSION).toBe(72)
    const dir = makeTempDir()
    const dbPath = join(dir, 'ade.sqlite')
    const first = new AdeStore(dbPath)
    let projectId = ''
    let taskId = ''
    try {
      projectId = setupProject(first)
      const task = first.createTask({
        projectId,
        taskType: 'general',
        agentRole: 'coordinator',
        title: '历史任务：保持原样',
        description: '升级前就存在的任务描述',
        priority: 'P0'
      })
      taskId = task.id
    } finally {
      first.close()
    }

    downgradeTaskContractToV23(dbPath)
    const raw = new DatabaseSync(dbPath)
    try {
      expect(tableColumns(raw, 'tasks')).not.toContain('contributes_to')
      expect(tableColumns(raw, 'tasks')).not.toContain('input_refs')
      expect(tableColumns(raw, 'tasks')).not.toContain('objective_id')
      expect(raw.prepare('SELECT id FROM tasks WHERE id = ?').get(taskId)).toMatchObject({ id: taskId })
    } finally {
      raw.close()
    }
    expect(existsSync(dbPath + '.before-task-contract-v24.sqlite')).toBe(false)

    const upgraded = openDatabase(dbPath)
    try {
      const migrations = migrationRows(upgraded)
      expect(migrations.filter((row) => row.version >= 24)).toEqual([
        { version: 24, name: 'manager_task_contract_v24' },
        { version: 25, name: 'agent_run_cost_unknown_v25' },
        { version: 26, name: 'manager_runtime_state_v26' },
        { version: 27, name: 'manager_event_recovery_v27' },
        { version: 28, name: 'cost_authorization_v28' },
        { version: 29, name: 'plan_preview_persistence_v29' },
        { version: 30, name: 'runtime_adapter_observations_v30' },
        { version: 31, name: 'long_run_checkpoints_v31' },
        { version: 32, name: 'work_order_core_v32' },
        { version: 33, name: 'work_order_acceptance_v33' },
        { version: 34, name: 'work_order_blockers_v34' },
        { version: 35, name: 'worker_collaboration_v35' },
        { version: 36, name: 'scheduler_hooks_v36' },
        { version: 37, name: 'agent_session_run_links_v37' },
        { version: 38, name: 'worker_lease_stop_gate_v38' },
        { version: 39, name: 'run_stop_block_v39' },
        { version: 40, name: 'workflow_run_records_v40' },
        { version: 41, name: 'workflow_task_starts_v41' },
        { version: 42, name: 'workflow_item_outputs_v42' },
        { version: 43, name: 'task_dependencies_v43' },
        { version: 44, name: 'artifact_input_snapshots_v44' },
        { version: 45, name: 'task_quality_reviews_v45' },
        { version: 46, name: 'task_quality_report_evidence_v46' },
        { version: 47, name: 'team_discussion_and_handoff_v47' },
        { version: 48, name: 'team_memory_index_v48' },
        { version: 49, name: 'team_contexts_v49' },
        { version: 50, name: 'team_deliveries_v50' },
        { version: 51, name: 'chat_send_requests_v51' },
        { version: 52, name: 'team_member_authority_v52' },
        { version: 53, name: 'bot_message_quoted_refs_v53' },
        { version: 54, name: 'project_chat_audience_v54' },
        { version: 55, name: 'session_ownership_and_associations_v55' },
        { version: 56, name: 'member_work_turns_v56' },
        { version: 57, name: 'member_execution_pauses_v57' },
        { version: 58, name: 'member_execution_pause_action_v58' },
        { version: 59, name: 'member_work_brief_v59' },
        { version: 60, name: 'context_search_index_v60' },
        { version: 61, name: 'manager_autonomous_operations_v61' },
        { version: 62, name: 'agent_interaction_receipts_v62' },
        { version: 63, name: 'project_execution_unification_v63' },
        { version: 64, name: 'scheduler_precheck_grace_v64' },
        { version: 65, name: 'member_collab_aie_match_v65' },
        { version: 66, name: 'controlled_publish_v66' },
        { version: 67, name: 'night_shift_v67' },
        { version: 68, name: 'feishu_channel_v68' },
        { version: 69, name: 'publish_after_approval_v69' },

        { version: 70, name: 'dual_dsh_engine_v70' },
        { version: 71, name: 'knowledge_sync_outbox_v71' },
        { version: 72, name: 'workflow_review_snapshot_v72' }
      ])
      expect(migrations).toHaveLength(SCHEMA_VERSION)
      expect(tableColumns(upgraded, 'tasks')).toEqual(expect.arrayContaining([
        'objective_id', 'contributes_to', 'input_refs'
      ]))
      expect(upgraded.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      expect(upgraded.prepare('SELECT name FROM projects WHERE id = ?').get(projectId))
        .toMatchObject({ name: '任务契约测试项目' })
      expect(upgraded.prepare('SELECT title, description, priority, objective_id, contributes_to, input_refs FROM tasks WHERE id = ?').get(taskId))
        .toMatchObject({
          title: '历史任务：保持原样',
          description: '升级前就存在的任务描述',
          priority: 'P0',
          objective_id: null,
          contributes_to: null,
          input_refs: null
        })

      // 重复迁移幂等
      const before = migrationRows(upgraded).length
      applyMigrations(upgraded)
      expect(migrationRows(upgraded)).toHaveLength(before)
    } finally {
      upgraded.close()
    }

    // 升级前备份存在且可打开，备份里仍是旧结构并保留任务
    const backupPath = dbPath + '.before-task-contract-v24.sqlite'
    expect(existsSync(backupPath)).toBe(true)
    const backup = new DatabaseSync(backupPath)
    try {
      expect(tableColumns(backup, 'tasks')).not.toContain('contributes_to')
      expect(backup.prepare('SELECT title FROM tasks WHERE id = ?').get(taskId))
        .toMatchObject({ title: '历史任务：保持原样' })
    } finally {
      backup.close()
    }

    const store = new AdeStore(dbPath)
    try {
      const legacy = store.getTask(taskId)!
      expect(legacy.title).toBe('历史任务：保持原样')
      expect(legacy.objectiveId).toBeNull()
      expect(legacy.contributesTo).toBeNull()
      expect(legacy.inputRefs).toBeNull()
    } finally {
      store.close()
    }
  })

  it('新字段读写往返：支持两种 GoalRef、未提供为 NULL、更新时 undefined 保持/null 清空', () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'ade.sqlite')
    const store = new AdeStore(dbPath)
    try {
      const projectId = setupProject(store)

      // 未提供任何新字段：读回为 null，库里是 NULL 而不是空串
      const bare = store.createTask({
        projectId, taskType: 'general', agentRole: 'coordinator', title: '未声明契约'
      })
      expect(bare.objectiveId).toBeNull()
      expect(bare.contributesTo).toBeNull()
      expect(bare.inputRefs).toBeNull()
      const rawBare = store.db.prepare('SELECT objective_id, contributes_to, input_refs FROM tasks WHERE id = ?')
        .get(bare.id) as Record<string, unknown>
      expect(rawBare).toEqual({ objective_id: null, contributes_to: null, input_refs: null })

      // 写入两种 GoalRef kind 与输入引用
      const refs: GoalRef[] = [
        { kind: 'existing_kr', id: 'kr_existing_1' },
        { kind: 'proposed_kr', key: 'kr_gmv_q1' }
      ]
      const full = store.createTask({
        projectId,
        taskType: 'general',
        agentRole: 'coordinator',
        title: '带契约的任务',
        objectiveId: 'obj_scale_sea',
        contributesTo: refs,
        inputRefs: ['asset_brief_1', 'task_upstream_2']
      })
      expect(full.objectiveId).toBe('obj_scale_sea')
      expect(full.contributesTo).toEqual(refs)
      expect(full.inputRefs).toEqual(['asset_brief_1', 'task_upstream_2'])
      expect(store.getTask(full.id)?.contributesTo).toEqual(refs)
      const listed = store.listTasks(projectId).find((item) => item.id === full.id)!
      expect(listed.objectiveId).toBe('obj_scale_sea')
      expect(listed.contributesTo).toEqual(refs)
      expect(listed.inputRefs).toEqual(['asset_brief_1', 'task_upstream_2'])

      // 更新时未提及新字段：保持原值
      const renamed = store.updateTask({ taskId: full.id, title: '带契约的任务（改名）' })
      expect(renamed.title).toBe('带契约的任务（改名）')
      expect(renamed.objectiveId).toBe('obj_scale_sea')
      expect(renamed.contributesTo).toEqual(refs)
      expect(renamed.inputRefs).toEqual(['asset_brief_1', 'task_upstream_2'])

      // 更新为另一组 GoalRef，显式 null 清空 objectiveId 与 inputRefs
      const replaced = store.updateTask({
        taskId: full.id,
        objectiveId: null,
        contributesTo: [{ kind: 'proposed_kr', key: 'kr_retention' }],
        inputRefs: null
      })
      expect(replaced.objectiveId).toBeNull()
      expect(replaced.contributesTo).toEqual([{ kind: 'proposed_kr', key: 'kr_retention' }])
      expect(replaced.inputRefs).toBeNull()

      // 空数组与 null 区分：空数组是明确声明“没有”，读回仍是 []
      const emptied = store.updateTask({ taskId: full.id, contributesTo: [], inputRefs: [] })
      expect(emptied.contributesTo).toEqual([])
      expect(emptied.inputRefs).toEqual([])
      const rawEmptied = store.db.prepare('SELECT contributes_to, input_refs FROM tasks WHERE id = ?')
        .get(full.id) as Record<string, unknown>
      expect(rawEmptied).toEqual({ contributes_to: '[]', input_refs: '[]' })
    } finally {
      store.close()
    }
  })

  it('非法输入在写入前报错；库内非法 JSON 在读取时报错且不静默降级', () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'ade.sqlite')
    const store = new AdeStore(dbPath)
    try {
      const projectId = setupProject(store)
      const baseInput = {
        projectId, taskType: 'general' as const, agentRole: 'coordinator' as const, title: '校验任务'
      }

      // 写入校验：contributesTo 非数组 / 非法项；inputRefs 非数组 / 非字符串
      expect(() => store.createTask({
        ...baseInput,
        contributesTo: { kind: 'existing_kr', id: 'kr_1' } as unknown as GoalRef[]
      })).toThrow(/contributesTo 必须是 GoalRef 数组/)
      expect(() => store.createTask({
        ...baseInput,
        contributesTo: [{ kind: 'existing_kr', id: '  ' }]
      })).toThrow(/contributesTo\[0\].*existing_kr.*非空 id/)
      expect(() => store.createTask({
        ...baseInput,
        contributesTo: [{ kind: 'unknown', id: 'x' } as unknown as GoalRef]
      })).toThrow(/contributesTo\[0\].*kind 必须是 existing_kr 或 proposed_kr/)
      expect(() => store.createTask({
        ...baseInput,
        inputRefs: 'asset_1' as unknown as string[]
      })).toThrow(/inputRefs 必须是字符串数组/)
      expect(() => store.createTask({
        ...baseInput,
        inputRefs: ['ok', 42 as unknown as string]
      })).toThrow(/inputRefs\[1\] 必须是字符串/)
      expect(store.listTasks(projectId)).toHaveLength(0)

      // 合法的先落库，再验证非法更新不会写坏既有值
      const task = store.createTask({
        ...baseInput,
        objectiveId: 'obj_1',
        contributesTo: [{ kind: 'existing_kr', id: 'kr_1' }],
        inputRefs: ['asset_1']
      })
      expect(() => store.updateTask({
        taskId: task.id,
        contributesTo: [{ kind: 'proposed_kr', key: '' }]
      })).toThrow(/contributesTo\[0\].*proposed_kr.*非空 key/)
      expect(() => store.updateTask({
        taskId: task.id,
        inputRefs: [null as unknown as string]
      })).toThrow(/inputRefs\[0\] 必须是字符串/)
      expect(store.getTask(task.id)?.objectiveId).toBe('obj_1')
      expect(store.getTask(task.id)?.contributesTo).toEqual([{ kind: 'existing_kr', id: 'kr_1' }])
      expect(store.getTask(task.id)?.inputRefs).toEqual(['asset_1'])

      // 直接损坏库内 JSON：读取必须报出明确错误
      const corrupt = (column: string, value: string) => {
        store.db.prepare(`UPDATE tasks SET ${column} = ? WHERE id = ?`).run(value, task.id)
      }
      corrupt('contributes_to', '{not json')
      expect(() => store.getTask(task.id)).toThrow(/contributes_to 不是合法 JSON/)
      expect(() => store.listTasks(projectId)).toThrow(/contributes_to 不是合法 JSON/)
      corrupt('contributes_to', '')
      expect(() => store.getTask(task.id)).toThrow(/contributes_to 不是合法 JSON/)
      corrupt('contributes_to', '{"kind":"existing_kr","id":"kr_1"}')
      expect(() => store.getTask(task.id)).toThrow(/contributes_to 必须是 GoalRef 数组/)
      corrupt('contributes_to', '[{"kind":"existing_kr","id":""}]')
      expect(() => store.getTask(task.id)).toThrow(/contributes_to\[0\].*existing_kr/)
      // 重置 contributes_to，避免掩盖 input_refs 的校验错误
      corrupt('contributes_to', '[]')
      corrupt('input_refs', 'not-json')
      expect(() => store.getTask(task.id)).toThrow(/input_refs 不是合法 JSON/)
      corrupt('input_refs', '{"a":1}')
      expect(() => store.getTask(task.id)).toThrow(/input_refs 必须是字符串数组/)
      corrupt('input_refs', '[1]')
      expect(() => store.getTask(task.id)).toThrow(/input_refs\[0\] 必须是字符串/)

      // 恢复 NULL 才是合法的“未声明”
      store.db.prepare('UPDATE tasks SET contributes_to = NULL, input_refs = NULL WHERE id = ?').run(task.id)
      const restored = store.getTask(task.id)!
      expect(restored.contributesTo).toBeNull()
      expect(restored.inputRefs).toBeNull()
    } finally {
      store.close()
    }
  })
})
