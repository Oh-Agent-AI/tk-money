import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { dirname } from 'node:path'
import type { CreateProjectInput, CreateSkuInput, Project, Sku } from '../../shared/contracts'
import { businessProfileFromInput, serializeBusinessProfile } from '../business/profile'
import { writeMemoryFileSync } from '../memory/memory-file'
import { createAccountTrack } from './account-tracks'
import { initializeTeamProject } from './team-collaboration'
import { newId, nowIso, withTransaction, type SqlRow } from './store-shared'
import { rowToProject, rowToSku } from './rows'
import type { AdeStore } from './store'

// ==================== 项目目录校验 ====================

/**
 * 校验用户指定的项目目录（spec §9.1、§9.3）：
 * 必须是绝对路径，且通过「写临时文件再删除」确认可写。
 * 失败时抛出说清楚原因的中文错误。
 */
export function validateProjectDirectory(rawDir: string): string {
  const trimmed = typeof rawDir === 'string' ? rawDir.trim() : ''
  if (!trimmed) {
    throw new Error('项目目录不能为空')
  }
  if (!isAbsolute(trimmed)) {
    throw new Error(`项目目录必须是绝对路径：${trimmed}`)
  }

  const resolvedDir = resolve(trimmed)
  if (existsSync(resolvedDir)) {
    let dirStat
    try {
      dirStat = statSync(resolvedDir)
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      throw new Error(`无法访问项目目录（${resolvedDir}）：${detail}`)
    }
    if (!dirStat.isDirectory()) {
      throw new Error(`项目目录不可用，该路径已存在且不是目录：${resolvedDir}`)
    }
  } else {
    try {
      mkdirSync(resolvedDir, { recursive: true })
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      throw new Error(`无法创建项目目录（${resolvedDir}）：${detail}`)
    }
  }

  const probePath = join(resolvedDir, `.tk-money-write-probe-${process.pid}-${randomUUID()}.tmp`)
  try {
    writeFileSync(probePath, '', 'utf-8')
    unlinkSync(probePath)
  } catch (err) {
    try {
      if (existsSync(probePath)) {
        unlinkSync(probePath)
      }
    } catch {
      // 清理探针文件失败不掩盖原始写失败原因
    }
    const detail = err instanceof Error ? err.message : String(err)
    throw new Error(`项目目录不可写（${resolvedDir}）：${detail}`)
  }

  return resolvedDir
}

/**
 * 一个目录只能归一个项目管（2026-12-14 审查 P0）：两个项目共用同一目录时，
 * 各自的 MEMORY.md 和 assets/ 会互相覆盖。Windows 路径不分大小写，比较前统一解析并转小写。
 */
function assertDirectoryNotShared(
  store: AdeStore,
  resolvedDir: string,
  selfId: string | null
): void {
  const key = resolvedDir.toLowerCase()
  for (const other of store.listProjects()) {
    if (other.id === selfId) continue
    const others: string[] = []
    if (other.memoryPath) others.push(dirname(other.memoryPath))
    if (other.assetRootDir) others.push(dirname(other.assetRootDir))
    if (others.some((dir) => dir && resolve(dir).toLowerCase() === key)) {
      throw new Error(
        `项目目录已被项目「${other.name}」使用，每个项目的目录不能相同：${resolvedDir}`
      )
    }
  }
}

function ensureAssetsDirectory(assetRootDir: string): void {
  if (existsSync(assetRootDir)) {
    let dirStat
    try {
      dirStat = statSync(assetRootDir)
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      throw new Error(`无法访问项目素材目录（${assetRootDir}）：${detail}`)
    }
    if (!dirStat.isDirectory()) {
      throw new Error(`项目目录下的 assets 路径已存在且不是目录：${assetRootDir}`)
    }
    return
  }

  try {
    mkdirSync(assetRootDir, { recursive: true })
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new Error(`无法创建项目素材目录（${assetRootDir}）：${detail}`)
  }
}

// ==================== Projects ====================

export function listProjects(store: AdeStore): Project[] {
  const rows = store.db
    .prepare('SELECT * FROM projects ORDER BY created_at DESC')
    .all() as SqlRow[]
  return rows.map(rowToProject)
}

export function getProject(store: AdeStore, projectId: string): Project | null {
  const row = store.db
    .prepare('SELECT * FROM projects WHERE id = ?')
    .get(projectId) as SqlRow | undefined
  return row ? rowToProject(row) : null
}

export function createProject(store: AdeStore, input: CreateProjectInput & { isDemo?: boolean }): Project {
  const id = newId('proj')
  const now = nowIso()
  const market = input.market ?? 'SEA'
  const budgetDailyUsd = input.budgetDailyUsd ?? 50
  const budgetMonthlyUsd = input.budgetMonthlyUsd ?? 1500
  const isDemo = input.isDemo ? 1 : 0

  const requestedDir = input.projectDir?.trim() || input.assetRootDir?.trim() || ''
  let assetRootDir = ''
  let memoryPath = ''

  if (requestedDir) {
    const projectDir = validateProjectDirectory(requestedDir)
    assertDirectoryNotShared(store, projectDir, null)
    memoryPath = join(projectDir, 'MEMORY.md')
    assetRootDir = join(projectDir, 'assets')
    ensureAssetsDirectory(assetRootDir)
  } else if (store.dataDir) {
    const projectDir = resolve(join(store.dataDir, 'projects', id))
    memoryPath = join(projectDir, 'MEMORY.md')
    assetRootDir = join(projectDir, 'assets')
    mkdirSync(projectDir, { recursive: true })
    mkdirSync(assetRootDir, { recursive: true })
  }

  const storedProfile = input.businessProfile
    ? serializeBusinessProfile(businessProfileFromInput(input.businessProfile))
    : null
  const singleAccount = input.singleAccount ? 1 : 0

  const created = withTransaction(store, () => {
    store.db
      .prepare(
        `INSERT INTO projects (
          id, name, market, category, budget_daily_usd, budget_monthly_usd,
          asset_root_dir, memory_path, status, is_demo, business_profile_json,
          single_account, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.name,
        market,
        input.category,
        budgetDailyUsd,
        budgetMonthlyUsd,
        assetRootDir,
        memoryPath,
        isDemo,
        storedProfile,
        singleAccount,
        now,
        now
      )

    initializeTeamProject(store, id)
    store.db.prepare(`
      INSERT OR IGNORE INTO project_orchestrator_config_state (project_id, config_version, updated_at)
      VALUES (?, 1, ?)
    `).run(id, now)

    if (input.initialAccount) {
      createAccountTrack(store, { ...input.initialAccount, projectId: id })
    }

    return getProject(store, id)!
  })

  if (memoryPath) {
    writeMemoryFileSync(store, id)
  }

  return getProject(store, created.id)!
}

/**
 * 更换项目目录（spec §9.3）：
 * 校验目录为绝对路径且可写 → 创建目录与 assets/ → 更新 memory_path、asset_root_dir、updated_at → 重写 MEMORY.md。
 * 不搬移旧目录里的任何文件。
 */
export function setProjectDirectory(
  store: AdeStore,
  projectId: string,
  directory: string
): Project {
  const existing = getProject(store, projectId)
  if (!existing) {
    throw new Error(`项目不存在：${projectId}`)
  }

  const resolvedDir = validateProjectDirectory(directory)
  assertDirectoryNotShared(store, resolvedDir, projectId)
  const memoryPath = join(resolvedDir, 'MEMORY.md')
  const assetRootDir = join(resolvedDir, 'assets')
  ensureAssetsDirectory(assetRootDir)

  store.db
    .prepare(
      `UPDATE projects
       SET memory_path = ?, asset_root_dir = ?, updated_at = ?
       WHERE id = ?`
    )
    .run(memoryPath, assetRootDir, nowIso(), projectId)

  writeMemoryFileSync(store, projectId)

  return getProject(store, projectId)!
}

// ==================== SKUs ====================

export function listSkus(store: AdeStore, projectId: string): Sku[] {
  const rows = store.db
    .prepare(
      `SELECT * FROM skus WHERE project_id = ?
       ORDER BY CASE tier WHEN 'S' THEN 0 WHEN 'A' THEN 1 ELSE 2 END, created_at ASC`
    )
    .all(projectId) as SqlRow[]
  return rows.map(rowToSku)
}

export function getSku(store: AdeStore, skuId: string): Sku | null {
  const row = store.db.prepare('SELECT * FROM skus WHERE id = ?').get(skuId) as SqlRow | undefined
  return row ? rowToSku(row) : null
}

export function createSku(store: AdeStore, input: CreateSkuInput): Sku {
  const id = newId('sku')
  const now = nowIso()
  store.db
    .prepare(
      `INSERT INTO skus (
        id, project_id, code, name, category, tier, gross_margin_rate,
        selling_points_json, budget_daily_usd, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      input.projectId,
      input.code,
      input.name,
      input.category ?? '',
      input.tier ?? 'A',
      input.grossMarginRate ?? 0.35,
      JSON.stringify(input.sellingPoints ?? []),
      input.budgetDailyUsd ?? 20,
      now,
      now
    )

  return getSku(store, id)!
}
