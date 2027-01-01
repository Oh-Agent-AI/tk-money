import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { recordArtifactInputSnapshot, getArtifactInputSnapshotByOwner } from '../db/artifact-input-snapshots'
import { openDatabase, SCHEMA_VERSION } from '../db/schema'
import { AdeStore } from '../db/store'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
})

function makeLegacyV43Database(): { dbPath: string; backupPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-v44-migration-'))
  dirs.push(dir)
  const dbPath = join(dir, 'store.sqlite')
  const store = new AdeStore(dbPath)
  try {
    const project = store.createProject({ name: 'v44 迁移夹具', category: 'SaaS' })
    store.createTask({ projectId: project.id, title: '保留任务', agentRole: 'coordinator' })
  } finally {
    store.close()
  }
  const raw = new DatabaseSync(dbPath)
  try {
    raw.exec('DROP TABLE task_review_instances;')
    raw.exec('ALTER TABLE tasks DROP COLUMN review_target_json;')
    raw.exec('DROP TABLE artifact_input_snapshots;')
    raw.exec('DELETE FROM schema_migrations WHERE version >= 44;')
  } finally {
    raw.close()
  }
  return { dbPath, backupPath: `${dbPath}.before-artifact-input-snapshots-v44.sqlite` }
}

describe('数据库迁移 v44 artifact_input_snapshots_v44', () => {
  it('v43 旧库升级前备份、建表与索引齐全、旧任务保留，重复打开幂等', () => {
    expect(SCHEMA_VERSION).toBe(72)
    const { dbPath, backupPath } = makeLegacyV43Database()
    expect(existsSync(backupPath)).toBe(false)

    const upgraded = openDatabase(dbPath)
    try {
      expect(existsSync(backupPath)).toBe(true)
      expect((upgraded.prepare('SELECT MAX(version) AS version FROM schema_migrations').get() as { version: number }).version).toBe(72)
      expect((upgraded.prepare("SELECT name FROM schema_migrations WHERE version = 44").get() as { name: string }).name)
        .toBe('artifact_input_snapshots_v44')
      const columns = (upgraded.prepare('PRAGMA table_info(artifact_input_snapshots)').all() as Array<Record<string, unknown>>)
        .map((row) => String(row.name))
      expect(columns).toEqual([
        'id', 'project_id', 'task_id', 'owner_kind', 'owner_id', 'execution_revision',
        'dependency_digest', 'baseline_version', 'snapshot_json', 'snapshot_sha256', 'created_at'
      ])
      const indexes = (upgraded.prepare('PRAGMA index_list(artifact_input_snapshots)').all() as Array<Record<string, unknown>>)
        .map((row) => String(row.name))
      expect(indexes).toEqual(expect.arrayContaining([
        'idx_artifact_input_snapshots_task',
        'idx_artifact_input_snapshots_project'
      ]))
      expect((upgraded.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n).toBe(1)
      expect(upgraded.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      upgraded.close()
    }

    const reopened = openDatabase(dbPath)
    try {
      expect((reopened.prepare('SELECT MAX(version) AS version FROM schema_migrations').get() as { version: number }).version).toBe(72)
      expect((reopened.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n).toBe(1)
    } finally {
      reopened.close()
    }
  }, 60_000)

  it('输入快照按 owner 不可重复且不可改写，重复同内容幂等', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-money-v44-snapshot-'))
    dirs.push(dir)
    const store = new AdeStore(join(dir, 'store.sqlite'))
    try {
      const project = store.createProject({ name: 'v44 快照', category: 'SaaS' })
      const task = store.createTask({ projectId: project.id, title: '消费卡', agentRole: 'coordinator' })
      const input = {
        projectId: project.id,
        taskId: task.id,
        ownerKind: 'agent_run' as const,
        ownerId: 'run-snapshot-1',
        executionRevision: task.updatedAt,
        dependencyDigest: '0:2:up',
        baselineVersion: null,
        items: [{
          port: 'source',
          projectId: project.id,
          sourceTaskId: 'up',
          outputKey: 'delivery',
          artifactId: 'ast_1',
          version: 1,
          schema: 'document',
          sha256: 'a'.repeat(64)
        }]
      }
      const first = recordArtifactInputSnapshot(store, input)
      expect(first.created).toBe(true)
      const second = recordArtifactInputSnapshot(store, input)
      expect(second.created).toBe(false)
      expect(second.snapshot.id).toBe(first.snapshot.id)
      expect(getArtifactInputSnapshotByOwner(store, 'agent_run', 'run-snapshot-1')?.items).toEqual(input.items)
      expect(() => recordArtifactInputSnapshot(store, {
        ...input,
        items: [{ ...input.items[0]!, version: 2, artifactId: 'ast_2' }]
      })).toThrow(/不可改写/)
    } finally {
      store.close()
    }
  }, 60_000)
})
