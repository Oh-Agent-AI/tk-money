import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import type { CreateTaskInput } from '../../shared/contracts'
import {
  applyMigrations,
  openDatabase,
  SCHEMA_VERSION
} from '../db/schema'
import { AdeStore } from '../db/store'
import {
  TASK_DEPENDENCY_SOURCE_EXPLICIT,
  TASK_DEPENDENCY_SOURCE_INPUT
} from '../db/task-dependencies'

const tempDirs: string[] = []
const legacyTimestamp = '2026-12-20T00:00:00.000Z'

const legacyTasks = [
  { id: 'task-root', projectId: 'project-a', parentTaskId: null },
  { id: 'task-zero', projectId: 'project-a', parentTaskId: null },
  { id: 'task-single', projectId: 'project-a', parentTaskId: 'task-root' },
  { id: 'task-missing', projectId: 'project-a', parentTaskId: 'task-not-found' },
  { id: 'task-other-project', projectId: 'project-b', parentTaskId: null },
  { id: 'task-cross-project', projectId: 'project-a', parentTaskId: 'task-other-project' },
  { id: 'task-self', projectId: 'project-a', parentTaskId: 'task-self' },
  { id: 'task-cycle-a', projectId: 'project-a', parentTaskId: 'task-cycle-b' },
  { id: 'task-cycle-b', projectId: 'project-a', parentTaskId: 'task-cycle-a' },
  { id: 'task-terminal-self', projectId: 'project-a', parentTaskId: 'task-terminal-self', status: 'done' }
]

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tk-money-v43-d5-a01-'))
  tempDirs.push(dir)
  return dir
}

function scalar(db: DatabaseSync, sql: string): number {
  return Number(Object.values(db.prepare(sql).get() as Record<string, unknown>)[0])
}

function dependencyRows(db: DatabaseSync): Array<Record<string, unknown>> {
  return db.prepare(`
    SELECT project_id, task_id, upstream_task_id, ordinal, source_mask
      FROM task_dependencies
     ORDER BY task_id, ordinal
  `).all() as Array<Record<string, unknown>>
}

function insertLegacyTask(
  db: DatabaseSync,
  task: typeof legacyTasks[number]
): void {
  db.prepare(`
    INSERT INTO tasks (
      id, project_id, parent_task_id, title, description, agent_role, status,
      blocked_reason, created_at, updated_at
    ) VALUES (?, ?, ?, ?, '迁移前说明', 'research', ?, ?, ?, ?)
  `).run(
    task.id,
    task.projectId,
    task.parentTaskId,
    `标题-${task.id}`,
    task.status ?? 'todo',
    task.id === 'task-missing' ? '原有阻塞' : null,
    legacyTimestamp,
    legacyTimestamp
  )
}

function makeLegacyDatabase(): string {
  const dbPath = join(makeTempDir(), 'legacy-v42.sqlite')
  const current = new AdeStore(dbPath)
  current.db.prepare(`
    INSERT INTO projects (id, name, category, created_at, updated_at)
    VALUES ('project-a', '项目 A', '测试', ?, ?), ('project-b', '项目 B', '测试', ?, ?)
  `).run(legacyTimestamp, legacyTimestamp, legacyTimestamp, legacyTimestamp)
  current.db.exec('PRAGMA foreign_keys = OFF')
  for (const task of legacyTasks) insertLegacyTask(current.db, task)
  current.db.exec('PRAGMA foreign_keys = ON')
  current.close()

  const raw = new DatabaseSync(dbPath)
  try {
    raw.exec('PRAGMA foreign_keys = OFF')
    raw.exec('DROP TABLE task_dependencies; DELETE FROM schema_migrations WHERE version >= 43;')
    expect(scalar(raw, 'SELECT MAX(version) FROM schema_migrations')).toBe(42)
  } finally {
    raw.close()
  }
  return dbPath
}

function makeTaskInput(
  projectId: string,
  title: string,
  parentTaskId?: string | null,
  dependsOnTaskIds?: string[]
): CreateTaskInput {
  return {
    projectId,
    title,
    agentRole: 'research',
    parentTaskId,
    ...(dependsOnTaskIds === undefined ? {} : { dependsOnTaskIds })
  } as CreateTaskInput & { dependsOnTaskIds?: string[] }
}

describe('D5 A01：v43 任务依赖迁移与 Store 读写', () => {
  it('旧库保留零父、单父和异常父，备份、重复迁移及重开均不丢边', () => {
    expect(SCHEMA_VERSION).toBe(44)
    const dbPath = makeLegacyDatabase()
    const backupPath = `${dbPath}.before-task-dependencies-v43.sqlite`
    expect(existsSync(backupPath)).toBe(false)

    const upgraded = openDatabase(dbPath)
    let expectedRows: Array<Record<string, unknown>>
    let expectedReasons: Array<Record<string, unknown>>
    try {
      expect(upgraded.prepare('SELECT MAX(version) AS version FROM schema_migrations').get())
        .toMatchObject({ version: 44 })
      expect(upgraded.prepare("SELECT name FROM schema_migrations WHERE version = 43").get())
        .toMatchObject({ name: 'task_dependencies_v43' })
      expect(
        (upgraded.prepare('PRAGMA table_info(task_dependencies)').all() as Array<Record<string, unknown>>)
          .map((row) => row.name)
      ).toEqual(['project_id', 'task_id', 'upstream_task_id', 'ordinal', 'source_mask'])
      expect(
        (upgraded.prepare('PRAGMA index_list(task_dependencies)').all() as Array<Record<string, unknown>>)
          .map((row) => row.name)
      ).toEqual(expect.arrayContaining([
        'idx_task_dependencies_task',
        'idx_task_dependencies_upstream'
      ]))
      expect(
        (upgraded.prepare('PRAGMA foreign_key_list(task_dependencies)').all() as Array<Record<string, unknown>>)
          .map((row) => row.from)
      ).not.toContain('upstream_task_id')

      expect(dependencyRows(upgraded)).toHaveLength(7)
      expect(dependencyRows(upgraded)).toEqual(expect.arrayContaining([
        expect.objectContaining({ task_id: 'task-single', upstream_task_id: 'task-root', ordinal: 0, source_mask: 1 }),
        expect.objectContaining({ task_id: 'task-missing', upstream_task_id: 'task-not-found' }),
        expect.objectContaining({ task_id: 'task-cross-project', upstream_task_id: 'task-other-project' }),
        expect.objectContaining({ task_id: 'task-self', upstream_task_id: 'task-self' }),
        expect.objectContaining({ task_id: 'task-cycle-a', upstream_task_id: 'task-cycle-b' }),
        expect.objectContaining({ task_id: 'task-cycle-b', upstream_task_id: 'task-cycle-a' })
      ]))
      expect(scalar(upgraded, "SELECT COUNT(*) FROM task_dependencies WHERE task_id = 'task-zero'")).toBe(0)
      expect(scalar(upgraded, "SELECT COUNT(*) FROM tasks WHERE description = '迁移前说明'")).toBe(legacyTasks.length)
      expect(() => upgraded.prepare(`
        INSERT INTO task_dependencies (project_id, task_id, upstream_task_id, ordinal, source_mask)
        VALUES ('project-a', 'task-single', 'task-root', 1, 2)
      `).run()).toThrow(/UNIQUE constraint failed/)
      expect(() => upgraded.prepare(`
        INSERT INTO task_dependencies (project_id, task_id, upstream_task_id, ordinal, source_mask)
        VALUES ('project-a', 'task-single', 'task-cycle-a', 0, 2)
      `).run()).toThrow(/UNIQUE constraint failed/)

      for (const taskId of ['task-missing', 'task-cross-project', 'task-self', 'task-cycle-a', 'task-cycle-b']) {
        expect(upgraded.prepare('SELECT blocked_reason FROM tasks WHERE id = ?').get(taskId))
          .toMatchObject({ blocked_reason: expect.stringContaining('历史任务依赖异常') })
      }
      expect(upgraded.prepare("SELECT blocked_reason FROM tasks WHERE id = 'task-missing'").get())
        .toMatchObject({ blocked_reason: expect.stringContaining('原有阻塞') })
      expect(upgraded.prepare("SELECT blocked_reason FROM tasks WHERE id = 'task-zero'").get())
        .toMatchObject({ blocked_reason: null })
      expect(upgraded.prepare("SELECT blocked_reason FROM tasks WHERE id = 'task-terminal-self'").get())
        .toMatchObject({ blocked_reason: null })

      expectedRows = dependencyRows(upgraded)
      expectedReasons = upgraded.prepare('SELECT id, blocked_reason FROM tasks ORDER BY id').all() as Array<Record<string, unknown>>
      applyMigrations(upgraded)
      expect(dependencyRows(upgraded)).toEqual(expectedRows)
      expect(upgraded.prepare('SELECT id, blocked_reason FROM tasks ORDER BY id').all()).toEqual(expectedReasons)
    } finally {
      upgraded.close()
    }

    expect(existsSync(backupPath)).toBe(true)
    const backup = new DatabaseSync(backupPath)
    try {
      expect(scalar(backup, 'SELECT MAX(version) FROM schema_migrations')).toBe(42)
      expect(backup.prepare("SELECT 1 FROM sqlite_master WHERE name = 'task_dependencies'").get()).toBeUndefined()
      expect(scalar(backup, 'SELECT COUNT(*) FROM tasks')).toBe(legacyTasks.length)
    } finally {
      backup.close()
    }

    const reopened = new AdeStore(dbPath)
    try {
      expect(reopened.listTaskDependencies('task-zero')).toEqual([])
      expect(reopened.listTaskDependencies('task-single')).toEqual([{
        projectId: 'project-a',
        taskId: 'task-single',
        upstreamTaskId: 'task-root',
        ordinal: 0,
        sourceMask: TASK_DEPENDENCY_SOURCE_EXPLICIT
      }])
      expect(reopened.listTaskDependencies('task-cycle-a')[0]).toMatchObject({ upstreamTaskId: 'task-cycle-b' })
      expect(reopened.listTaskDependents('project-a', 'task-not-found').map((row) => row.taskId))
        .toEqual(['task-missing'])
      expect(reopened.listTaskDependents('project-a', 'task-other-project').map((row) => row.taskId))
        .toEqual(['task-cross-project'])
      expect(dependencyRows(reopened.db)).toEqual(expectedRows)
      expect(reopened.db.prepare('SELECT id, blocked_reason FROM tasks ORDER BY id').all()).toEqual(expectedReasons)
    } finally {
      reopened.close()
    }
  })

  it('v43 回填失败会整体回滚，解除故障后重开可无损完成', () => {
    const dbPath = makeLegacyDatabase()
    const raw = new DatabaseSync(dbPath)
    try {
      raw.exec(`
        CREATE TABLE task_dependencies (
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          upstream_task_id TEXT NOT NULL,
          ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
          source_mask INTEGER NOT NULL CHECK (source_mask > 0),
          UNIQUE (project_id, task_id, upstream_task_id),
          UNIQUE (project_id, task_id, ordinal)
        );
        CREATE TRIGGER reject_dependency_fixture
        BEFORE INSERT ON task_dependencies
        WHEN NEW.task_id = 'task-cycle-a'
        BEGIN
          SELECT RAISE(ABORT, 'dependency fixture rejection');
        END;
      `)
    } finally {
      raw.close()
    }

    expect(() => openDatabase(dbPath)).toThrow(/迁移 v43 \(task_dependencies_v43\) 失败，已回滚.*dependency fixture rejection/)
    const rolledBack = new DatabaseSync(dbPath)
    try {
      expect(scalar(rolledBack, 'SELECT COUNT(*) FROM schema_migrations WHERE version = 43')).toBe(0)
      expect(scalar(rolledBack, 'SELECT COUNT(*) FROM task_dependencies')).toBe(0)
      expect(scalar(rolledBack, 'SELECT COUNT(*) FROM tasks')).toBe(legacyTasks.length)
      rolledBack.exec('DROP TRIGGER reject_dependency_fixture')
    } finally {
      rolledBack.close()
    }

    const reopened = openDatabase(dbPath)
    try {
      expect(scalar(reopened, 'SELECT COUNT(*) FROM schema_migrations WHERE version = 43')).toBe(1)
      expect(dependencyRows(reopened)).toHaveLength(7)
      expect(scalar(reopened, 'SELECT COUNT(*) FROM tasks')).toBe(legacyTasks.length)
    } finally {
      reopened.close()
    }
  })

  it('Store 同事务写多边、合并来源、失败回滚、清空并回退半写入遗留父', () => {
    const dbPath = join(makeTempDir(), 'store.sqlite')
    let store = new AdeStore(dbPath)
    try {
      const project = store.createProject({ name: '依赖项目', category: '测试' })
      const otherProject = store.createProject({ name: '其他项目', category: '测试' })
      const a = store.createTask(makeTaskInput(project.id, 'A'))
      const b = store.createTask(makeTaskInput(project.id, 'B'))
      const c = store.createTask(makeTaskInput(project.id, 'C'))
      const outsider = store.createTask(makeTaskInput(otherProject.id, '外部任务'))

      expect(store.listTaskDependencies(a.id)).toEqual([])
      expect(a.parentTaskId).toBeNull()
      const legacySingle = store.createTask(makeTaskInput(project.id, '旧单父', a.id))
      expect(legacySingle.parentTaskId).toBe(a.id)
      expect(store.listTaskDependencies(legacySingle.id)).toEqual([{
        projectId: project.id,
        taskId: legacySingle.id,
        upstreamTaskId: a.id,
        ordinal: 0,
        sourceMask: TASK_DEPENDENCY_SOURCE_EXPLICIT
      }])
      const compatible = store.createTask(makeTaskInput(project.id, '新旧一致', a.id, [a.id]))
      expect(compatible.parentTaskId).toBe(a.id)

      const taskCountBeforeConflict = store.listTasks(project.id).length
      expect(() => store.createTask(makeTaskInput(project.id, '新旧冲突', a.id, [b.id])))
        .toThrow(/parentTaskId 与 dependsOnTaskIds 不一致/)
      expect(store.listTasks(project.id)).toHaveLength(taskCountBeforeConflict)
      expect(() => store.createTask(makeTaskInput(project.id, '缺失上游', 'task-missing')))
        .toThrow(/上游任务不存在/)
      expect(() => store.createTask(makeTaskInput(project.id, '跨项目上游', outsider.id)))
        .toThrow(/上游任务不属于当前项目/)
      expect(store.listTasks(project.id)).toHaveLength(taskCountBeforeConflict)

      const multi = store.createTask(makeTaskInput(project.id, '多上游', null, [a.id, b.id]))
      expect(multi.parentTaskId).toBe(multi.id)
      expect(store.listTaskDependencies(multi.id)).toEqual([
        { projectId: project.id, taskId: multi.id, upstreamTaskId: a.id, ordinal: 0, sourceMask: 1 },
        { projectId: project.id, taskId: multi.id, upstreamTaskId: b.id, ordinal: 1, sourceMask: 1 }
      ])
      expect(store.listTaskDependents(project.id, a.id).map((row) => row.taskId))
        .toEqual(expect.arrayContaining([legacySingle.id, compatible.id, multi.id]))
      expect(store.listTaskDependents(otherProject.id, a.id)).toEqual([])

      store.close()
      store = new AdeStore(dbPath)
      expect(store.getTask(multi.id)?.parentTaskId).toBe(multi.id)
      expect(store.listTaskDependencies(multi.id).map((row) => row.upstreamTaskId)).toEqual([a.id, b.id])

      const merged = store.replaceTaskDependencies({
        projectId: project.id,
        taskId: multi.id,
        dependencies: [
          { upstreamTaskId: b.id, sourceMask: TASK_DEPENDENCY_SOURCE_EXPLICIT },
          { upstreamTaskId: b.id, sourceMask: TASK_DEPENDENCY_SOURCE_INPUT },
          { upstreamTaskId: c.id, sourceMask: TASK_DEPENDENCY_SOURCE_INPUT }
        ]
      })
      expect(merged).toEqual([
        { projectId: project.id, taskId: multi.id, upstreamTaskId: b.id, ordinal: 0, sourceMask: 3 },
        { projectId: project.id, taskId: multi.id, upstreamTaskId: c.id, ordinal: 1, sourceMask: 2 }
      ])
      expect(store.getTask(multi.id)?.parentTaskId).toBe(multi.id)

      expect(() => store.replaceTaskDependencies({
        projectId: project.id,
        taskId: multi.id,
        dependencies: [{ upstreamTaskId: a.id }, { upstreamTaskId: 'task-missing' }]
      })).toThrow(/上游任务不存在/)
      expect(store.listTaskDependencies(multi.id)).toEqual(merged)
      expect(store.getTask(multi.id)?.parentTaskId).toBe(multi.id)
      expect(() => store.replaceTaskDependencies({
        projectId: project.id,
        taskId: multi.id,
        dependencies: [{ upstreamTaskId: multi.id }]
      })).toThrow(/任务不能依赖自身/)
      expect(() => store.replaceTaskDependencies({
        projectId: otherProject.id,
        taskId: multi.id,
        dependencies: []
      })).toThrow(/Task not found in project/)
      expect(store.listTaskDependencies(multi.id)).toEqual(merged)

      store.replaceTaskDependencies({
        projectId: project.id,
        taskId: multi.id,
        dependencies: [{ upstreamTaskId: a.id }]
      })
      expect(store.getTask(multi.id)?.parentTaskId).toBe(a.id)
      expect(store.replaceTaskDependencies({ projectId: project.id, taskId: multi.id, dependencies: [] }))
        .toEqual([])
      expect(store.getTask(multi.id)?.parentTaskId).toBeNull()
      expect(store.listTaskDependencies(multi.id)).toEqual([])
      expect(store.listTaskDependents(project.id, a.id).map((row) => row.taskId)).not.toContain(multi.id)

      store.db.prepare('UPDATE tasks SET parent_task_id = ? WHERE id = ?').run(b.id, multi.id)
      expect(store.listTaskDependencies(multi.id)).toEqual([{
        projectId: project.id,
        taskId: multi.id,
        upstreamTaskId: b.id,
        ordinal: 0,
        sourceMask: TASK_DEPENDENCY_SOURCE_EXPLICIT
      }])
      expect(store.listTaskDependents(project.id, b.id).map((row) => row.taskId)).toContain(multi.id)
      store.replaceTaskDependencies({ projectId: project.id, taskId: multi.id, dependencies: [] })
      expect(store.getTask(multi.id)?.parentTaskId).toBeNull()
      expect(store.listTaskDependencies(multi.id)).toEqual([])
    } finally {
      store.close()
    }
  })
})
