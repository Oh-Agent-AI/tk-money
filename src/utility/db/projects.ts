import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { CreateProjectInput, CreateSkuInput, Project, Sku } from '../../shared/contracts'
import { newId, nowIso, type SqlRow } from './store-shared'
import { rowToProject, rowToSku } from './rows'
import type { AdeStore } from './store'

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

  let assetRootDir = input.assetRootDir?.trim() ?? ''
  let memoryPath = ''

  if (assetRootDir) {
    memoryPath = join(assetRootDir, 'MEMORY.md')
  } else if (store.dataDir) {
    const projectDir = join(store.dataDir, 'projects', id)
    assetRootDir = join(projectDir, 'assets')
    memoryPath = join(projectDir, 'MEMORY.md')
  }

  if (memoryPath) {
    const memDir = dirname(memoryPath)
    mkdirSync(memDir, { recursive: true })
    if (assetRootDir) {
      mkdirSync(assetRootDir, { recursive: true })
    }
    if (!existsSync(memoryPath)) {
      const defaultMemory = [
        `# ${input.name} — 项目记忆 (MEMORY.md)`,
        '',
        `- 市场：${market}`,
        `- 品类：${input.category}`,
        `- 日预算上限：$${budgetDailyUsd} / 月预算上限：$${budgetMonthlyUsd}`,
        `- 创建时间：${now}`,
        '',
        '## 核心结论与已验证打法',
        '- （待 Growth Analyst 与 Research Agent 持续沉淀）',
        '',
        '## 禁用表达与合规红线',
        '- 严禁夸大功效、虚构剧情或直接复用竞品原片画面。',
        ''
      ].join('\n')
      writeFileSync(memoryPath, defaultMemory, 'utf-8')
    }
  }

  store.db
    .prepare(
      `INSERT INTO projects (
        id, name, market, category, budget_daily_usd, budget_monthly_usd,
        asset_root_dir, memory_path, status, is_demo, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`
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
      now,
      now
    )

  return getProject(store, id)!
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
