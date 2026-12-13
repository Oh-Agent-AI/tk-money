import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ProjectMemoryEntry } from '../../shared/contracts'
import { AdeStore } from '../db/store'
import { createUtilityRuntime } from '../index'
import {
  MEMORY_FILE_HEADER_COMMENT,
  memoryFileError,
  regenerateMemoryFiles,
  renderMemoryMarkdown,
  writeMemoryFile,
  writeMemoryFileSync
} from '../memory/memory-file'
import { memoryEntryDate } from '../memory/prompt-memory'
import { memoryOverview } from '../memory/memory-overview'

const tempDirs: string[] = []

function makeTempDir(prefix = 'tk-money-memory-file-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('MEMORY.md 生成与导出（spec §6.2）', () => {
  it('renderMemoryMarkdown 生成的内容与设计文档 §6.2 示例一致', () => {
    const entries: ProjectMemoryEntry[] = [
      {
        id: 'mem_1',
        projectId: 'proj_1',
        content: '这个客户不要用 AI 口播。',
        source: 'ceo',
        sourceRetrospectiveId: null,
        // 上午十点（UTC）：在 UTC-10 到 UTC+13 的任何时区里都是同一天，期望值不随时区变
        createdAt: '2026-12-08T10:00:00.000Z'
      },
      {
        id: 'mem_2',
        projectId: 'proj_1',
        content: '前 3 秒给鞋底特写完播率提升 12%。',
        source: 'retro',
        sourceRetrospectiveId: 'retro_1',
        createdAt: '2026-12-12T10:00:00.000Z'
      }
    ]

    const md = renderMemoryMarkdown(
      {
        name: '童鞋爆款视频',
        market: 'SEA',
        category: '童鞋',
        budgetDailyUsd: 80,
        budgetMonthlyUsd: 2000
      },
      entries
    )

    expect(md).toBe(
      [
        '<!-- 由 tk-money 根据「记忆」列表生成。手动修改不会同步回应用，请在应用的 Bot 设置里增删。 -->',
        '# 童鞋爆款视频 — 项目记忆',
        '',
        '- 市场：SEA　品类：童鞋',
        '- 日预算上限：$80　月预算上限：$2000',
        '',
        '## CEO 交代',
        '- （2026-12-08）这个客户不要用 AI 口播。',
        '',
        '## 复盘经验',
        '- （2026-12-12）前 3 秒给鞋底特写完播率提升 12%。',
        ''
      ].join('\n')
    )
    expect(md).not.toContain('更新时间')
    expect(md).not.toContain('核心结论与已验证打法')
    expect(md).not.toContain('禁用表达与合规红线')
  })

  it('日期按本地时间算：UTC 时间串在本地已经跨过午夜时写本地的日期，和界面上的时间一致', () => {
    const localDate = (date: Date) =>
      `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
    const lateUtc = new Date(Date.UTC(2026, 11, 13, 23, 30))
    expect(memoryEntryDate(lateUtc.toISOString())).toBe(localDate(lateUtc))
    // 只有日期的串原样返回
    expect(memoryEntryDate('2026-12-08')).toBe('2026-12-08')
  })

  it('memoryPath 为空时直接返回 unchanged 且不报错', async () => {
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({ name: '内存库项目', category: '美妆' })
      expect(project.memoryPath).toBe('')
      expect(await writeMemoryFile(store, project.id)).toEqual({
        changed: false,
        error: null
      })
      expect(memoryFileError(project.id)).toBeNull()
    } finally {
      store.close()
    }
  })

  it('内容没变时不写盘，内容变化或被手改后按列表重写', async () => {
    const dataDir = makeTempDir()
    const store = new AdeStore(join(dataDir, 'ade.sqlite'), dataDir)
    try {
      const project = store.createProject({ name: '防重放写入', category: '童鞋' })
      store.createProjectMemory({
        projectId: project.id,
        content: '首图避免纯白底',
        source: 'ceo',
        createdAt: '2026-12-10T00:00:00.000Z'
      })

      const first = await writeMemoryFile(store, project.id)
      expect(first).toEqual({ changed: true, error: null })

      // 设定较早的 mtime，验证内容未变时不会再次写盘
      const oldTime = new Date('2025-01-01T00:00:00.000Z')
      utimesSync(project.memoryPath, oldTime, oldTime)
      const mtimeBefore = statSync(project.memoryPath).mtimeMs

      const second = await writeMemoryFile(store, project.id)
      expect(second).toEqual({ changed: false, error: null })
      expect(statSync(project.memoryPath).mtimeMs).toBe(mtimeBefore)

      // 模拟用户手动改写 MEMORY.md（头注释还在），再次导出时按列表重写覆盖
      writeFileSync(project.memoryPath, `${MEMORY_FILE_HEADER_COMMENT}\n# 手动乱改的内容\n`, 'utf-8')
      const third = await writeMemoryFile(store, project.id)
      expect(third).toEqual({ changed: true, error: null })
      const content = readFileSync(project.memoryPath, 'utf-8')
      expect(content).toContain('- （2026-12-10）首图避免纯白底')
      expect(content).not.toContain('手动乱改的内容')

      // 手改时连头注释一起删掉就无法和外来文件区分：按外来文件处理，拒绝覆盖（审查 P0 的边界）
      writeFileSync(project.memoryPath, '# 手动乱改且没有头注释\n', 'utf-8')
      const refusedHandEdit = await writeMemoryFile(store, project.id)
      expect(refusedHandEdit.changed).toBe(false)
      expect(refusedHandEdit.error).toContain('不是 tk-money 生成的 MEMORY.md')
    } finally {
      store.close()
    }
  })

  it('写失败不抛异常、记录 memoryFileError 且不重建已删除目录，成功后清掉错误', async () => {
    const dataDir = makeTempDir()
    const store = new AdeStore(join(dataDir, 'ade.sqlite'), dataDir)
    try {
      const project = store.createProject({ name: '写失败恢复', category: '家居' })
      store.createProjectMemory({
        projectId: project.id,
        content: '只在晚间黄金档发布',
        source: 'ceo',
        createdAt: '2026-12-11T00:00:00.000Z'
      })

      // 场景 1：删除项目目录 → 写失败但不抛、不重建目录
      rmSync(project.projectDir, { recursive: true, force: true })
      const failedByMissingDir = await writeMemoryFile(store, project.id)
      expect(failedByMissingDir.changed).toBe(false)
      expect(failedByMissingDir.error).toBeTruthy()
      expect(existsSync(project.projectDir)).toBe(false)
      expect(memoryFileError(project.id)).toBe(failedByMissingDir.error)

      // 场景 2：目录存在，但 MEMORY.md 路径被同名目录占住 → 同样失败并更新错误
      mkdirSync(project.memoryPath, { recursive: true })
      const failedByDirCollision = await writeMemoryFile(store, project.id)
      expect(failedByDirCollision.changed).toBe(false)
      expect(failedByDirCollision.error).toBeTruthy()
      expect(memoryFileError(project.id)).toBe(failedByDirCollision.error)

      // 恢复正常后写入成功，清除之前记录的错误
      rmSync(project.memoryPath, { recursive: true, force: true })
      const recovered = await writeMemoryFile(store, project.id)
      expect(recovered).toEqual({ changed: true, error: null })
      expect(memoryFileError(project.id)).toBeNull()
      expect(readFileSync(project.memoryPath, 'utf-8')).toContain('只在晚间黄金档发布')
    } finally {
      store.close()
    }
  })

  it('目录里已有不是 tk-money 生成的 MEMORY.md 时不覆盖并报原因（2026-12-14 审查 P0）', async () => {
    const dataDir = makeTempDir()
    const customDir = makeTempDir()
    const store = new AdeStore(join(dataDir, 'ade.sqlite'), dataDir)
    try {
      const foreign = '我自己的笔记，别的工具写的，别动'
      writeFileSync(join(customDir, 'MEMORY.md'), foreign, 'utf-8')
      const project = store.createProject({ name: '外来文件项目', category: '童鞋', projectDir: customDir })
      // 创建项目时不覆盖外来文件
      expect(readFileSync(project.memoryPath, 'utf-8')).toBe(foreign)

      // 有记忆要导出：拒绝覆盖，原因记录并经 overview 露出
      store.createProjectMemory({ projectId: project.id, content: '一条 CEO 记忆', source: 'ceo' })
      const refused = await writeMemoryFile(store, project.id)
      expect(refused.changed).toBe(false)
      expect(refused.error).toContain('不是 tk-money 生成的 MEMORY.md')
      expect(refused.error).toContain(project.memoryPath)
      expect(readFileSync(project.memoryPath, 'utf-8')).toBe(foreign)
      expect(memoryFileError(project.id)).toBe(refused.error)
      expect(memoryOverview(store, project.id).memoryFileError).toBe(refused.error)

      // 同步写法同样拒绝
      writeMemoryFileSync(store, project.id)
      expect(readFileSync(project.memoryPath, 'utf-8')).toBe(foreign)

      // 文件换成 tk-money 自己生成的（有头注释）后照常重写；手改内容不保留
      writeFileSync(project.memoryPath, `${MEMORY_FILE_HEADER_COMMENT}\n手改的旧内容`, 'utf-8')
      const rewritten = await writeMemoryFile(store, project.id)
      expect(rewritten.changed).toBe(true)
      expect(readFileSync(project.memoryPath, 'utf-8')).toContain('一条 CEO 记忆')
      expect(readFileSync(project.memoryPath, 'utf-8')).not.toContain('手改的旧内容')
      expect(memoryFileError(project.id)).toBeNull()
    } finally {
      store.close()
    }
  })

  it('regenerateMemoryFiles 重写活跃非演示项目并跳过演示与归档项目；启动时自动触发', async () => {
    const dataDir = makeTempDir()
    const dbPath = join(dataDir, 'ade.sqlite')
    const store = new AdeStore(dbPath, dataDir)
    const oldTemplate = '# 旧模板 — 项目记忆 (MEMORY.md)\n\n## 核心结论与已验证打法\n- 旧内容\n'

    let activeId = ''
    let activeMemoryPath = ''
    let demoMemoryPath = ''
    let archivedMemoryPath = ''

    try {
      const active = store.createProject({ name: '活跃正式项目', category: '童鞋' })
      const demo = store.createProject({ name: '演示项目', category: '玩具', isDemo: true })
      const archived = store.createProject({ name: '已归档项目', category: '美妆' })
      store.db.prepare("UPDATE projects SET status = 'archived' WHERE id = ?").run(archived.id)

      activeId = active.id
      activeMemoryPath = active.memoryPath
      demoMemoryPath = demo.memoryPath
      archivedMemoryPath = archived.memoryPath

      // 全部写回旧模板，模拟升级前遗留文件
      writeFileSync(activeMemoryPath, oldTemplate, 'utf-8')
      writeFileSync(demoMemoryPath, oldTemplate, 'utf-8')
      writeFileSync(archivedMemoryPath, oldTemplate, 'utf-8')

      const results = await regenerateMemoryFiles(store)
      expect(results.map((r) => r.projectId)).toEqual([activeId])
      expect(results[0].result).toEqual({ changed: true, error: null })

      expect(readFileSync(activeMemoryPath, 'utf-8')).toContain('# 活跃正式项目 — 项目记忆')
      expect(readFileSync(activeMemoryPath, 'utf-8')).not.toContain('核心结论与已验证打法')
      // 演示与归档项目保持原样未被改动
      expect(readFileSync(demoMemoryPath, 'utf-8')).toBe(oldTemplate)
      expect(readFileSync(archivedMemoryPath, 'utf-8')).toBe(oldTemplate)

      // 再次把活跃项目改回旧模板，验证 createUtilityRuntime 启动时会自动重写
      writeFileSync(activeMemoryPath, oldTemplate, 'utf-8')
    } finally {
      store.close()
    }

    const runtime = createUtilityRuntime({
      dataDir,
      dbPath,
      skillsDir: join(dataDir, 'empty-skills')
    })
    try {
      // 等待启动异步重写落盘
      await new Promise((r) => setTimeout(r, 80))
      expect(readFileSync(activeMemoryPath, 'utf-8')).toContain('# 活跃正式项目 — 项目记忆')
      expect(readFileSync(demoMemoryPath, 'utf-8')).toBe(oldTemplate)
      expect(readFileSync(archivedMemoryPath, 'utf-8')).toBe(oldTemplate)
    } finally {
      runtime.store.close()
    }
  })
})
