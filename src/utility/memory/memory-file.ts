import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Project, ProjectMemoryEntry } from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import { memoryEntryDate } from './prompt-memory'

export interface MemoryFileWriteResult {
  changed: boolean
  error: string | null
}

export type MemoryMarkdownProject = Pick<
  Project,
  'name' | 'market' | 'category' | 'budgetDailyUsd' | 'budgetMonthlyUsd'
>

export const MEMORY_FILE_HEADER_COMMENT =
  '<!-- 由 tk-money 根据「记忆」列表生成。手动修改不会同步回应用，请在应用的 Bot 设置里增删。 -->'

/** 进程内记录：projectId -> 上一次写入 MEMORY.md 失败的原因（成功时清掉） */
const lastMemoryFileErrors = new Map<string, string>()

function formatMemoryLine(entry: ProjectMemoryEntry): string {
  const singleLine = entry.content.replace(/\r?\n+/g, ' ').trim()
  return `- （${memoryEntryDate(entry.createdAt)}）${singleLine}`
}

function formatWriteError(err: unknown): string {
  const detail = err instanceof Error ? err.message : String(err)
  return detail.trim() || '写入 MEMORY.md 失败'
}

function makeTempMemoryPath(dir: string): string {
  return join(dir, `.MEMORY.md.${process.pid}.${randomUUID()}.tmp`)
}

/**
 * 按设计文档 §6.2 的格式生成 MEMORY.md 文本。
 * 同步纯函数，供 createProject、writeMemoryFileSync 与 writeMemoryFile 共用。
 */
export function renderMemoryMarkdown(
  project: MemoryMarkdownProject,
  entries: readonly ProjectMemoryEntry[]
): string {
  const ceoEntries = entries.filter((entry) => entry.source === 'ceo')
  const retroEntries = entries.filter((entry) => entry.source !== 'ceo')

  const lines: string[] = [
    MEMORY_FILE_HEADER_COMMENT,
    `# ${project.name} — 项目记忆`,
    '',
    `- 市场：${project.market}\u3000品类：${project.category}`,
    `- 日预算上限：$${project.budgetDailyUsd}\u3000月预算上限：$${project.budgetMonthlyUsd}`,
    '',
    '## CEO 交代',
    ...ceoEntries.map(formatMemoryLine),
    '',
    '## 复盘经验',
    ...retroEntries.map(formatMemoryLine),
    ''
  ]

  return lines.join('\n')
}

/**
 * 同步写入项目的 MEMORY.md（供 createProject / setProjectDirectory 等同步流程调用）。
 * 写失败时不抛出，返回 `{ changed: false, error }` 并记录错误供 memoryFileError 读取。
 */
export function writeMemoryFileSync(store: AdeStore, projectId: string): MemoryFileWriteResult {
  const project = store.getProject(projectId)
  if (!project || !project.memoryPath) {
    return { changed: false, error: null }
  }

  const entries = store.listProjectMemory(projectId)
  const content = renderMemoryMarkdown(project, entries)
  const memoryPath = project.memoryPath
  const dir = dirname(memoryPath)
  let tempPath: string | null = null

  try {
    let dirStat
    try {
      dirStat = statSync(dir)
    } catch {
      throw new Error(`项目目录不存在，无法写入 MEMORY.md：${dir}`)
    }
    if (!dirStat.isDirectory()) {
      throw new Error(`项目目录不可用，路径不是目录：${dir}`)
    }

    if (existsSync(memoryPath)) {
      const existing = readFileSync(memoryPath, 'utf-8')
      if (existing === content) {
        lastMemoryFileErrors.delete(projectId)
        return { changed: false, error: null }
      }
    }

    tempPath = makeTempMemoryPath(dir)
    writeFileSync(tempPath, content, 'utf-8')
    renameSync(tempPath, memoryPath)
    tempPath = null

    lastMemoryFileErrors.delete(projectId)
    return { changed: true, error: null }
  } catch (err) {
    if (tempPath) {
      try {
        if (existsSync(tempPath)) {
          unlinkSync(tempPath)
        }
      } catch {
        // 清理临时文件失败不影响返回原始错误
      }
    }
    const error = formatWriteError(err)
    lastMemoryFileErrors.set(projectId, error)
    return { changed: false, error }
  }
}

/**
 * 异步导出项目的 MEMORY.md：
 * - memoryPath 为空时直接返回 `{ changed: false, error: null }`；
 * - 内容与现有文件一致时不落盘（`changed: false`）；
 * - 变化时先写临时文件再改名，不重建已丢失的项目目录；
 * - 写失败不抛错，记录原因供 memoryFileError 读取；成功后清除之前记录的原因。
 */
export async function writeMemoryFile(
  store: AdeStore,
  projectId: string
): Promise<MemoryFileWriteResult> {
  // 在首次 await 之前完成数据库读取，避免异步等待期间 store 关闭导致读库异常
  const project = store.getProject(projectId)
  if (!project || !project.memoryPath) {
    return { changed: false, error: null }
  }

  const entries = store.listProjectMemory(projectId)
  const content = renderMemoryMarkdown(project, entries)
  const memoryPath = project.memoryPath
  const dir = dirname(memoryPath)
  let tempPath: string | null = null

  try {
    let dirStat
    try {
      dirStat = await stat(dir)
    } catch {
      throw new Error(`项目目录不存在，无法写入 MEMORY.md：${dir}`)
    }
    if (!dirStat.isDirectory()) {
      throw new Error(`项目目录不可用，路径不是目录：${dir}`)
    }

    try {
      const existing = await readFile(memoryPath, 'utf-8')
      if (existing === content) {
        lastMemoryFileErrors.delete(projectId)
        return { changed: false, error: null }
      }
    } catch (readErr) {
      const code = (readErr as NodeJS.ErrnoException)?.code
      if (code !== 'ENOENT') {
        throw readErr
      }
    }

    tempPath = makeTempMemoryPath(dir)
    await writeFile(tempPath, content, 'utf-8')
    await rename(tempPath, memoryPath)
    tempPath = null

    lastMemoryFileErrors.delete(projectId)
    return { changed: true, error: null }
  } catch (err) {
    if (tempPath) {
      await unlink(tempPath).catch(() => {})
    }
    const error = formatWriteError(err)
    lastMemoryFileErrors.set(projectId, error)
    return { changed: false, error }
  }
}

/** 读取某项目上一次写 MEMORY.md 失败的原因；未失败或尚未写入时返回 null */
export function memoryFileError(projectId: string): string | null {
  return lastMemoryFileErrors.get(projectId) ?? null
}

/**
 * 为所有未归档且非演示项目重新生成一次 MEMORY.md。
 * 启动时调用一次：升级后首次启动会替换旧模板，内容未变的项目不会重复写盘。
 */
export async function regenerateMemoryFiles(
  store: AdeStore
): Promise<Array<{ projectId: string; result: MemoryFileWriteResult }>> {
  const targets = store
    .listProjects()
    .filter((project) => !project.isDemo && project.status !== 'archived')

  return Promise.all(
    targets.map(async (project) => ({
      projectId: project.id,
      result: await writeMemoryFile(store, project.id)
    }))
  )
}
