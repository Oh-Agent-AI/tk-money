import { constants as fsConstants, existsSync, statSync } from 'node:fs'
import { copyFile, mkdir, stat, unlink } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import type { Asset, ImportAssetInput, VideoProbeMeta } from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import { computeFileSha256, probeVideo } from '../media/ffprobe-ffmpeg'

const MAX_DUPLICATE_ATTEMPTS = 10_000

export interface CopyAssetToProjectOptions {
  sourcePath: string
  sourceSha256: string
  projectDir: string
  now?: Date
  /** 测试注入用：替换底层拷贝实现以模拟磁盘满、权限拒绝等失败场景 */
  copyFileImpl?: (src: string, dest: string, mode?: number) => Promise<void>
}

export type CopyAssetResult =
  | { ok: true; filePath: string; reused: boolean }
  | { ok: false; error: string }

export interface ImportAssetDeps {
  now?: Date
  probeVideoImpl?: (filePath: string) => Promise<VideoProbeMeta>
  copyFileImpl?: (src: string, dest: string, mode?: number) => Promise<void>
}

/** 生成素材按月分目录名，如 2026-12 */
export function formatAssetYearMonth(date: Date = new Date()): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  return `${year}-${month}`
}

/**
 * 将素材源文件拷贝到 `<projectDir>/assets/<年-月>/<原文件名>`（spec §9.2）：
 * - 同名且 sha256 相同直接复用；
 * - 同名但内容不同（或同名条目不是普通文件）在文件名后加序号，绝不覆盖；
 * - 不会悄悄重建已经不存在的项目目录；
 * - 任何 IO 失败都不抛出，返回 `{ ok: false, error }` 供调用方回退到原路径。
 */
export async function copyAssetToProjectDir(
  options: CopyAssetToProjectOptions
): Promise<CopyAssetResult> {
  const { sourcePath, sourceSha256, projectDir } = options
  if (!projectDir) {
    return { ok: false, error: '项目未配置目录' }
  }

  try {
    let projectStat
    try {
      projectStat = await stat(projectDir)
    } catch {
      return { ok: false, error: `项目目录不存在：${projectDir}` }
    }
    if (!projectStat.isDirectory()) {
      return { ok: false, error: `项目目录不可用，路径不是目录：${projectDir}` }
    }

    const monthDir = join(projectDir, 'assets', formatAssetYearMonth(options.now))
    await mkdir(monthDir, { recursive: true })

    const originalName = basename(sourcePath)
    const ext = extname(originalName)
    const stem = ext ? originalName.slice(0, originalName.length - ext.length) : originalName
    const doCopy = options.copyFileImpl ?? copyFile

    for (let seq = 0; seq < MAX_DUPLICATE_ATTEMPTS; seq++) {
      const candidateName = seq === 0 ? originalName : `${stem}-${seq}${ext}`
      const candidatePath = join(monthDir, candidateName)

      if (existsSync(candidatePath)) {
        try {
          const existingStat = await stat(candidatePath)
          if (existingStat.isFile()) {
            const existingHash = await computeFileSha256(candidatePath)
            if (existingHash === sourceSha256) {
              return { ok: true, filePath: candidatePath, reused: true }
            }
          }
        } catch {
          // 无法读取已有目标文件时顺延序号，避免覆盖或误判
        }
        continue
      }

      try {
        await doCopy(sourcePath, candidatePath, fsConstants.COPYFILE_EXCL)
        return { ok: true, filePath: candidatePath, reused: false }
      } catch (copyErr) {
        const code = (copyErr as NodeJS.ErrnoException)?.code
        if (code === 'EEXIST') {
          continue
        }
        // 非冲突错误：清理可能残留的不完整目标文件
        await unlink(candidatePath).catch(() => {})
        throw copyErr
      }
    }

    return { ok: false, error: '目标目录重名文件过多，无法生成新文件名' }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return { ok: false, error: message.trim() || '拷贝素材到项目目录失败' }
  }
}

/**
 * 导入素材并在 `copyToProject` 为 true 且项目有目录时拷贝副本到项目目录（spec §9.2）。
 * 拷贝失败时回退登记原路径，并在 metadata_json 中记录 copyError，不阻塞导入。
 */
export async function importAssetWithOptionalCopy(
  store: AdeStore,
  input: ImportAssetInput,
  deps?: ImportAssetDeps
): Promise<Asset> {
  if (!input?.filePath || !existsSync(input.filePath)) {
    throw new Error(`Asset file not found: ${input?.filePath ?? '(empty)'}`)
  }

  const sha256 = await computeFileSha256(input.filePath)
  const fileStat = statSync(input.filePath)
  let durationMs: number | null = null
  const metadata: Record<string, unknown> = {
    fileName: basename(input.filePath),
    sizeBytes: fileStat.size,
    ext: extname(input.filePath).toLowerCase()
  }

  if (
    input.kind === 'raw_footage' ||
    input.kind === 'generated_video' ||
    input.kind === 'audio'
  ) {
    try {
      const probe = deps?.probeVideoImpl ?? probeVideo
      const videoMeta = await probe(input.filePath)
      durationMs = videoMeta.durationSec > 0 ? Math.round(videoMeta.durationSec * 1000) : null
      metadata.videoMeta = videoMeta
    } catch {
      // 非视频素材或 ffprobe 失败时保留基础文件信息
    }
  }

  let registeredFilePath = input.filePath
  if (input.copyToProject) {
    const project = store.getProject(input.projectId)
    if (project?.projectDir) {
      const copyResult = await copyAssetToProjectDir({
        sourcePath: input.filePath,
        sourceSha256: sha256,
        projectDir: project.projectDir,
        now: deps?.now,
        copyFileImpl: deps?.copyFileImpl
      })
      if (copyResult.ok) {
        registeredFilePath = copyResult.filePath
        metadata.originalPath = input.filePath
      } else {
        metadata.copyError = copyResult.error
      }
    }
  }

  return store.createAsset({
    projectId: input.projectId,
    skuId: input.skuId ?? null,
    kind: input.kind,
    filePath: registeredFilePath,
    sha256,
    durationMs,
    metadataJson: JSON.stringify(metadata)
  })
}
