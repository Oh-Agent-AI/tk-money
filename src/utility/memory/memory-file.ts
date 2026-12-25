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

/** 目录里已有一份不是 tk-money 生成的 MEMORY.md 时（2026-12-14 审查 P0）：不覆盖，报这个原因 */
export const MEMORY_FILE_OWNERSHIP_NOTE = '目录里已有一份不是 tk-money 生成的 MEMORY.md，没有覆盖'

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

/** 旧版 tk-money 在创建项目时写入的模板标题（没有生成头注释，但确实是 tk-money 生成的） */
const LEGACY_MEMORY_TITLE_RE = /^# .+ — 项目记忆 \(MEMORY\.md\)/

/**
 * 目录里已有的 MEMORY.md 必须是 tk-money 自己生成的才允许覆盖：
 * 现版本认开头的生成头注释；升级前的旧模板（首行是「# … — 项目记忆 (MEMORY.md)」）也算自家文件。
 * 手改过内容但保留头注释的照旧覆盖（手改本来就不保留，spec §6.2）；
 * 用户自己的同名文件（代码仓库、别的工具的记忆文件）一律不碰。
 */
function assertOwnedByTkMoney(existing: string, memoryPath: string): void {
  const firstLine = existing.split(/\r?\n/, 1)[0] ?? ''
  if (existing.startsWith(MEMORY_FILE_HEADER_COMMENT) || LEGACY_MEMORY_TITLE_RE.test(firstLine)) {
    return
  }
  throw new Error(`${MEMORY_FILE_OWNERSHIP_NOTE}：${memoryPath}。请更换项目目录，或手动处理后重试`)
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
  const retroEntries = entries.filter((entry) => entry.source === 'retro')
  // 管家记录（V1.5 管家写记忆）单独成节，不混进复盘经验；没有管家记录时不输出这一节，
  // 既有项目的导出内容逐字节不变（规格只要求重新导出，本节是「来源分得清」的延伸）。
  const managerEntries = entries.filter((entry) => entry.source === 'manager')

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
    ...retroEntries.map(formatMemoryLine)
  ]
  if (managerEntries.length > 0) {
    lines.push('', '## 管家记录', ...managerEntries.map(formatMemoryLine))
  }
  lines.push('')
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
      // 只覆盖自己生成的文件；CEO 选的目录里可能有他自己的 MEMORY.md（2026-12-14 审查 P0）
      assertOwnedByTkMoney(existing, memoryPath)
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
 * 异步导出项目的 MEMORY.md（按项目串行执行，见 exportQueues）：
 * - memoryPath 为空时直接返回 `{ changed: false, error: null }`；
 * - 内容与现有文件一致时不落盘（`changed: false`）；
 * - 现有文件不是 tk-money 生成的（没有生成头注释）时不覆盖，报原因；
 * - 变化时先写临时文件再改名，不重建已丢失的项目目录；
 * - 写失败不抛错，记录原因供 memoryFileError 读取；成功后清除之前记录的原因。
 */
export async function writeMemoryFile(
  store: AdeStore,
  projectId: string
): Promise<MemoryFileWriteResult> {
  // 同一个项目的导出按调用顺序串行（2026-12-14 审查 P1）：异步写入先读库再落盘，
  // 连续两次写入若并发，旧快照可能最后完成，把新内容盖掉。串行后最后一次写一定基于最新的库。
  const previous = exportQueues.get(projectId) ?? Promise.resolve()
  const result = previous.then(() => writeMemoryFileInner(store, projectId))
  const tail = result.then(
    () => undefined,
    () => undefined
  )
  exportQueues.set(projectId, tail)
  void tail.then(() => {
    if (exportQueues.get(projectId) === tail) exportQueues.delete(projectId)
  })
  return result
}

/** projectId → 该项目上一次排队的导出；导出按调用顺序串行执行 */
const exportQueues = new Map<string, Promise<void>>()

async function writeMemoryFileInner(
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
      // 只覆盖自己生成的文件；CEO 选的目录里可能有他自己的 MEMORY.md（2026-12-14 审查 P0）
      assertOwnedByTkMoney(existing, memoryPath)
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
