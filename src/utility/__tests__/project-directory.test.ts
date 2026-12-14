import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Project, SetProjectDirectoryResult } from '../../shared/contracts'
import { IPC_CHANNELS } from '../../shared/ipc'
import { AdeStore } from '../db/store'
import { createUtilityRuntime } from '../index'

const tempDirs: string[] = []

function makeTempDir(prefix = 'tk-money-proj-dir-'): string {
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

describe('项目目录创建与更换（spec §9.1、§9.3）', () => {
  it('不传 projectDir 时落在默认位置，两个路径字段含义统一且生成新版 MEMORY.md', () => {
    const dataDir = makeTempDir()
    const store = new AdeStore(join(dataDir, 'ade.sqlite'), dataDir)
    try {
      const project = store.createProject({
        name: '默认目录项目',
        market: 'SEA',
        category: '童鞋',
        budgetDailyUsd: 80,
        budgetMonthlyUsd: 2000
      })

      const expectedDir = resolve(join(dataDir, 'projects', project.id))
      expect(project.projectDir).toBe(expectedDir)
      expect(project.memoryPath).toBe(join(expectedDir, 'MEMORY.md'))
      expect(project.assetRootDir).toBe(join(expectedDir, 'assets'))
      expect(existsSync(project.assetRootDir)).toBe(true)
      expect(existsSync(project.memoryPath)).toBe(true)

      const content = readFileSync(project.memoryPath, 'utf-8')
      expect(content).toContain('# 默认目录项目 — 项目记忆')
      expect(content).toContain('## CEO 交代')
      expect(content).toContain('## 复盘经验')
      expect(content).not.toContain('核心结论与已验证打法')
      expect(content).not.toContain('禁用表达与合规红线')
      expect(content).not.toContain('创建时间')
    } finally {
      store.close()
    }
  })

  it('传入 projectDir 时统一使用 <dir>/MEMORY.md 与 <dir>/assets，并保留目录中原有文件', () => {
    const dataDir = makeTempDir()
    const customParent = makeTempDir()
    const customDir = join(customParent, '自选 项目目录')
    const store = new AdeStore(join(dataDir, 'ade.sqlite'), dataDir)
    try {
      // 先准备一个含已有文件的目录
      const existingDir = makeTempDir()
      const userNote = join(existingDir, 'notes.txt')
      writeFileSync(userNote, 'CEO 自己的资料', 'utf-8')

      const p1 = store.createProject({
        name: '自选已有目录',
        category: '家居',
        projectDir: existingDir
      })
      expect(p1.projectDir).toBe(resolve(existingDir))
      expect(p1.memoryPath).toBe(join(resolve(existingDir), 'MEMORY.md'))
      expect(p1.assetRootDir).toBe(join(resolve(existingDir), 'assets'))
      expect(existsSync(p1.memoryPath)).toBe(true)
      expect(existsSync(p1.assetRootDir)).toBe(true)
      expect(readFileSync(userNote, 'utf-8')).toBe('CEO 自己的资料')

      // 含空格与中文的新建目录同样支持
      const p2 = store.createProject({
        name: '中文目录项目',
        category: '美妆',
        projectDir: customDir
      })
      expect(p2.projectDir).toBe(resolve(customDir))
      expect(existsSync(p2.memoryPath)).toBe(true)
      expect(existsSync(p2.assetRootDir)).toBe(true)
    } finally {
      store.close()
    }
  })

  it('相对路径与不可写路径会被拒绝，且数据库不留下项目记录', () => {
    const dataDir = makeTempDir()
    const store = new AdeStore(join(dataDir, 'ade.sqlite'), dataDir)
    try {
      const blockingFile = join(dataDir, 'not-a-directory.txt')
      writeFileSync(blockingFile, 'plain file', 'utf-8')

      expect(() =>
        store.createProject({
          name: '相对路径项目',
          category: '鞋服',
          projectDir: 'relative/project/dir'
        })
      ).toThrow(/绝对路径/)

      // 路径本身是普通文件
      expect(() =>
        store.createProject({
          name: '文件当目录',
          category: '鞋服',
          projectDir: blockingFile
        })
      ).toThrow(/不是目录/)

      // 父路径是普通文件（跨平台必定不可创建/不可写）
      expect(() =>
        store.createProject({
          name: '父路径不可写',
          category: '鞋服',
          projectDir: join(blockingFile, 'nested')
        })
      ).toThrow(/无法创建项目目录|不可写/)

      // 目录内已有名为 assets 的普通文件
      const conflictDir = makeTempDir()
      writeFileSync(join(conflictDir, 'assets'), 'not a dir', 'utf-8')
      expect(() =>
        store.createProject({
          name: 'assets 冲突',
          category: '鞋服',
          projectDir: conflictDir
        })
      ).toThrow(/assets/)

      expect(store.listProjects()).toHaveLength(0)
    } finally {
      store.close()
    }
  })

  it('一个目录只能归一个项目管：创建与更换都拒绝（大小写不敏感，2026-12-14 审查 P0）', () => {
    const dataDir = makeTempDir()
    const store = new AdeStore(join(dataDir, 'ade.sqlite'), dataDir)
    try {
      const shared = makeTempDir()
      const first = store.createProject({ name: '先来的项目', category: '童鞋', projectDir: shared })
      expect(first.projectDir).toBe(resolve(shared))

      // 同一路径再建一个：拒绝
      expect(() =>
        store.createProject({ name: '后来的项目', category: '童鞋', projectDir: shared })
      ).toThrow(/已被项目「先来的项目」使用/)

      // Windows 路径不分大小写：换成另一种写法也要拒（本机盘符已是大写时跳过这个变体）
      const resolved = resolve(shared)
      const altCase =
        resolved.charAt(0) === resolved.charAt(0).toLowerCase()
          ? resolved.charAt(0).toUpperCase() + resolved.slice(1)
          : resolved
      if (altCase !== resolved) {
        expect(() =>
          store.createProject({ name: '换个写法的项目', category: '童鞋', projectDir: altCase })
        ).toThrow(/已被项目「先来的项目」使用/)
      }

      // 已有项目更换到别人的目录：拒绝
      const second = store.createProject({ name: '另一个项目', category: '童鞋' })
      expect(() => store.setProjectDirectory(second.id, shared)).toThrow(
        /已被项目「先来的项目」使用/
      )

      // 自己重新指回自己的目录（路径写法不变）允许
      expect(store.setProjectDirectory(first.id, shared).projectDir).toBe(resolved)
      // 数据库没有留下被拒绝的项目
      expect(store.listProjects()).toHaveLength(2)
    } finally {
      store.close()
    }
  })

  it('setProjectDirectory 更新字段、建目录并重写 MEMORY.md，但不搬动旧目录文件', () => {
    const dataDir = makeTempDir()
    const newDir = join(makeTempDir(), 'switched-dir')
    const store = new AdeStore(join(dataDir, 'ade.sqlite'), dataDir)
    try {
      const project = store.createProject({
        name: '换目录测试',
        market: 'US',
        category: '宠物',
        budgetDailyUsd: 120,
        budgetMonthlyUsd: 3000
      })
      const oldProjectDir = project.projectDir
      const oldMemoryPath = project.memoryPath
      const oldAssetFile = join(project.assetRootDir, '2026-12', 'clip.mp4')
      const oldAssetRecord = store.createAsset({
        projectId: project.id,
        kind: 'raw_footage',
        filePath: oldAssetFile,
        sha256: 'abc123'
      })
      const oldExtraFile = join(oldProjectDir, 'ceo-draft.txt')
      writeFileSync(oldExtraFile, '保留在旧目录', 'utf-8')

      store.createProjectMemory({
        projectId: project.id,
        content: '不要承诺七天见效',
        source: 'ceo',
        createdAt: '2026-12-10T08:00:00.000Z'
      })

      const updated = store.setProjectDirectory(project.id, newDir)
      expect(updated.projectDir).toBe(resolve(newDir))
      expect(updated.memoryPath).toBe(join(resolve(newDir), 'MEMORY.md'))
      expect(updated.assetRootDir).toBe(join(resolve(newDir), 'assets'))
      expect(updated.updatedAt >= project.updatedAt).toBe(true)

      // 新目录已建 assets/ 并写入包含最新记忆的 MEMORY.md
      expect(existsSync(updated.assetRootDir)).toBe(true)
      const newMemoryContent = readFileSync(updated.memoryPath, 'utf-8')
      expect(newMemoryContent).toContain('# 换目录测试 — 项目记忆')
      expect(newMemoryContent).toContain('- （2026-12-10）不要承诺七天见效')

      // 旧目录文件原样不动，素材记录仍指原路径
      expect(existsSync(oldMemoryPath)).toBe(true)
      expect(readFileSync(oldExtraFile, 'utf-8')).toBe('保留在旧目录')
      expect(existsSync(join(updated.projectDir, 'ceo-draft.txt'))).toBe(false)
      expect(store.getAsset(oldAssetRecord.id)?.filePath).toBe(oldAssetFile)
    } finally {
      store.close()
    }
  })

  it('setProjectDirectory 在项目不存在或目录非法时抛错，且不改动原项目记录', () => {
    const dataDir = makeTempDir()
    const store = new AdeStore(join(dataDir, 'ade.sqlite'), dataDir)
    try {
      expect(() => store.setProjectDirectory('proj_missing', makeTempDir())).toThrow(/项目不存在/)

      const project = store.createProject({ name: '原项目', category: '数码' })
      const blockingFile = join(dataDir, 'file-marker.txt')
      writeFileSync(blockingFile, 'x', 'utf-8')

      expect(() => store.setProjectDirectory(project.id, 'relative/dir')).toThrow(/绝对路径/)
      expect(() => store.setProjectDirectory(project.id, blockingFile)).toThrow(/不是目录/)
      expect(() => store.setProjectDirectory(project.id, '')).toThrow(/不能为空/)

      const after = store.getProject(project.id)!
      expect(after.projectDir).toBe(project.projectDir)
      expect(after.memoryPath).toBe(project.memoryPath)
      expect(after.assetRootDir).toBe(project.assetRootDir)
    } finally {
      store.close()
    }
  })

  it('通过 RPC PROJECTS_SET_DIRECTORY 更换目录后，PROJECTS_LIST 的 directoryMissing 与实际目录一致', async () => {
    const dataDir = makeTempDir()
    const runtime = createUtilityRuntime({
      dataDir,
      dbPath: join(dataDir, 'ade.sqlite'),
      skillsDir: join(dataDir, 'empty-skills')
    })
    try {
      const created = runtime.store.createProject({ name: 'RPC 换目录', category: '美妆' })
      const targetDir = makeTempDir()

      const res = await runtime.handleRequest({
        id: 'set-dir-1',
        method: IPC_CHANNELS.PROJECTS_SET_DIRECTORY,
        params: { projectId: created.id, directory: targetDir }
      })
      expect(res.ok).toBe(true)
      const payload = res.result as SetProjectDirectoryResult
      expect(payload.memoryFileError).toBeNull()
      expect(payload.project.projectDir).toBe(resolve(targetDir))

      const listOk = await runtime.handleRequest({
        id: 'list-1',
        method: IPC_CHANNELS.PROJECTS_LIST
      })
      const foundOk = (listOk.result as Project[]).find((p) => p.id === created.id)!
      expect(foundOk.directoryMissing).toBe(false)

      rmSync(targetDir, { recursive: true, force: true })
      const listMissing = await runtime.handleRequest({
        id: 'list-2',
        method: IPC_CHANNELS.PROJECTS_LIST
      })
      const foundMissing = (listMissing.result as Project[]).find((p) => p.id === created.id)!
      expect(foundMissing.directoryMissing).toBe(true)
    } finally {
      runtime.store.close()
    }
  })
})
