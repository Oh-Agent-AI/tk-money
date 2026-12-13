import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Asset } from '../../shared/contracts'
import { IPC_CHANNELS } from '../../shared/ipc'
import { copyAssetToProjectDir, importAssetWithOptionalCopy } from '../assets/import-copy'
import { AdeStore } from '../db/store'
import { createUtilityRuntime } from '../index'
import { computeFileSha256 } from '../media/ffprobe-ffmpeg'

const tempDirs: string[] = []

function makeTempDir(prefix = 'tk-money-asset-copy-'): string {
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

describe('导入素材拷贝到项目目录（spec §9.2）', () => {
  it('copyToProject 为 true 时拷贝到 <projectDir>/assets/<年-月>/<原文件名>，登记副本并记录原路径', async () => {
    const dataDir = makeTempDir()
    const customProjectDir = makeTempDir()
    const sourceDir = makeTempDir()
    const sourceFile = join(sourceDir, 'hero-shot.png')
    writeFileSync(sourceFile, Buffer.from('fake-png-content-v1'))

    const store = new AdeStore(join(dataDir, 'ade.sqlite'), dataDir)
    try {
      const project = store.createProject({
        name: '素材拷贝项目',
        category: '童鞋',
        projectDir: customProjectDir
      })

      const fixedDate = new Date(2026, 11, 14) // 2026-12
      const asset = await importAssetWithOptionalCopy(
        store,
        {
          projectId: project.id,
          kind: 'product_image',
          filePath: sourceFile,
          copyToProject: true
        },
        { now: fixedDate }
      )

      const expectedCopyPath = join(project.projectDir, 'assets', '2026-12', 'hero-shot.png')
      expect(asset.filePath).toBe(expectedCopyPath)
      expect(existsSync(expectedCopyPath)).toBe(true)
      expect(await computeFileSha256(expectedCopyPath)).toBe(asset.sha256)
      expect(await computeFileSha256(sourceFile)).toBe(asset.sha256)

      const meta = JSON.parse(asset.metadataJson) as Record<string, unknown>
      expect(meta.originalPath).toBe(sourceFile)
      expect(meta.copyError).toBeUndefined()
    } finally {
      store.close()
    }
  })

  it('同名且 sha256 相同直接复用；同名但内容不同顺延序号，绝不覆盖已有文件', async () => {
    const projectDir = makeTempDir()
    const sourceDirA = makeTempDir()
    const sourceDirB = makeTempDir()
    const sourceDirC = makeTempDir()

    const fileA = join(sourceDirA, 'clip.jpg')
    const fileA2 = join(sourceDirB, 'clip.jpg')
    const fileB = join(sourceDirC, 'clip.jpg')
    writeFileSync(fileA, 'content-alpha')
    writeFileSync(fileA2, 'content-alpha') // 与 fileA 内容相同
    writeFileSync(fileB, 'content-beta') // 同名但内容不同

    const hashA = await computeFileSha256(fileA)
    const hashB = await computeFileSha256(fileB)
    const fixedDate = new Date(2026, 11, 14)

    // 首次拷贝
    const first = await copyAssetToProjectDir({
      sourcePath: fileA,
      sourceSha256: hashA,
      projectDir,
      now: fixedDate
    })
    expect(first).toEqual({
      ok: true,
      filePath: join(projectDir, 'assets', '2026-12', 'clip.jpg'),
      reused: false
    })

    // 同名同 sha256 → 复用原副本
    const reused = await copyAssetToProjectDir({
      sourcePath: fileA2,
      sourceSha256: hashA,
      projectDir,
      now: fixedDate
    })
    expect(reused).toEqual({
      ok: true,
      filePath: join(projectDir, 'assets', '2026-12', 'clip.jpg'),
      reused: true
    })

    // 同名不同内容 → 顺延序号为 clip-1.jpg，原文件不被覆盖
    const numbered = await copyAssetToProjectDir({
      sourcePath: fileB,
      sourceSha256: hashB,
      projectDir,
      now: fixedDate
    })
    expect(numbered).toEqual({
      ok: true,
      filePath: join(projectDir, 'assets', '2026-12', 'clip-1.jpg'),
      reused: false
    })
    expect(readFileSync(join(projectDir, 'assets', '2026-12', 'clip.jpg'), 'utf-8')).toBe(
      'content-alpha'
    )
    expect(readFileSync(join(projectDir, 'assets', '2026-12', 'clip-1.jpg'), 'utf-8')).toBe(
      'content-beta'
    )

    // 再来一个同内容 fileB → 命中已存在的 clip-1.jpg 直接复用
    const reusedNumbered = await copyAssetToProjectDir({
      sourcePath: fileB,
      sourceSha256: hashB,
      projectDir,
      now: fixedDate
    })
    expect(reusedNumbered).toEqual({
      ok: true,
      filePath: join(projectDir, 'assets', '2026-12', 'clip-1.jpg'),
      reused: true
    })
  })

  it('拷贝失败或项目目录已丢失时回退登记原路径并记录 copyError，不阻塞导入', async () => {
    const dataDir = makeTempDir()
    const sourceDir = makeTempDir()
    const sourceFile = join(sourceDir, 'product.png')
    writeFileSync(sourceFile, 'image-bytes')

    const store = new AdeStore(join(dataDir, 'ade.sqlite'), dataDir)
    try {
      const project = store.createProject({ name: '回退测试', category: '美妆' })

      // 场景 1：底层拷贝失败（如磁盘满）
      const fallbackAsset = await importAssetWithOptionalCopy(
        store,
        {
          projectId: project.id,
          kind: 'product_image',
          filePath: sourceFile,
          copyToProject: true
        },
        {
          copyFileImpl: async () => {
            throw new Error('ENOSPC: 磁盘空间不足')
          }
        }
      )
      expect(fallbackAsset.filePath).toBe(sourceFile)
      const meta1 = JSON.parse(fallbackAsset.metadataJson) as Record<string, unknown>
      expect(meta1.copyError).toContain('ENOSPC')
      expect(meta1.originalPath).toBeUndefined()

      // 场景 2：项目目录已被删除 → 回退原路径，不悄悄重建项目目录
      rmSync(project.projectDir, { recursive: true, force: true })
      const missingDirAsset = await importAssetWithOptionalCopy(store, {
        projectId: project.id,
        kind: 'product_image',
        filePath: sourceFile,
        copyToProject: true
      })
      expect(missingDirAsset.filePath).toBe(sourceFile)
      expect(existsSync(project.projectDir)).toBe(false)
      const meta2 = JSON.parse(missingDirAsset.metadataJson) as Record<string, unknown>
      expect(String(meta2.copyError ?? '')).toContain('项目目录不存在')
    } finally {
      store.close()
    }
  })

  it('不勾选 copyToProject 或项目无目录时保持现状：只登记原路径且不拷贝', async () => {
    const dataDir = makeTempDir()
    const sourceDir = makeTempDir()
    const sourceFile = join(sourceDir, 'keep-original.png')
    writeFileSync(sourceFile, 'original-image')

    // 1. copyToProject 为 false / 未传
    const store = new AdeStore(join(dataDir, 'ade.sqlite'), dataDir)
    try {
      const project = store.createProject({ name: '不拷贝项目', category: '家居' })
      const asset = await importAssetWithOptionalCopy(store, {
        projectId: project.id,
        kind: 'product_image',
        filePath: sourceFile,
        copyToProject: false
      })
      expect(asset.filePath).toBe(sourceFile)
      const meta = JSON.parse(asset.metadataJson) as Record<string, unknown>
      expect(meta.originalPath).toBeUndefined()
      expect(meta.copyError).toBeUndefined()
    } finally {
      store.close()
    }

    // 2. 内存库项目没有 projectDir，即使 copyToProject 为 true 也不拷贝
    const memStore = new AdeStore(':memory:')
    try {
      const memProject = memStore.createProject({ name: '无目录项目', category: '家居' })
      expect(memProject.projectDir).toBe('')
      const asset = await importAssetWithOptionalCopy(memStore, {
        projectId: memProject.id,
        kind: 'product_image',
        filePath: sourceFile,
        copyToProject: true
      })
      expect(asset.filePath).toBe(sourceFile)
      const meta = JSON.parse(asset.metadataJson) as Record<string, unknown>
      expect(meta.originalPath).toBeUndefined()
      expect(meta.copyError).toBeUndefined()
    } finally {
      memStore.close()
    }
  })

  it('ASSETS_IMPORT RPC 接线在 copyToProject 为 true 时返回副本路径', async () => {
    const dataDir = makeTempDir()
    const customDir = makeTempDir()
    const sourceDir = makeTempDir()
    const sourceFile = join(sourceDir, 'rpc-asset.png')
    writeFileSync(sourceFile, 'rpc-image-bytes')

    const runtime = createUtilityRuntime({
      dataDir,
      dbPath: join(dataDir, 'ade.sqlite'),
      skillsDir: join(dataDir, 'empty-skills')
    })
    try {
      const project = runtime.store.createProject({
        name: 'RPC 素材项目',
        category: '童鞋',
        projectDir: customDir
      })

      const res = await runtime.handleRequest({
        id: 'import-copy-1',
        method: IPC_CHANNELS.ASSETS_IMPORT,
        params: {
          projectId: project.id,
          kind: 'product_image',
          filePath: sourceFile,
          copyToProject: true
        }
      })
      expect(res.ok).toBe(true)
      const asset = res.result as Asset
      expect(asset.filePath.startsWith(join(project.projectDir, 'assets'))).toBe(true)
      expect(existsSync(asset.filePath)).toBe(true)
      const meta = JSON.parse(asset.metadataJson) as Record<string, unknown>
      expect(meta.originalPath).toBe(sourceFile)
    } finally {
      runtime.store.close()
    }
  })
})
