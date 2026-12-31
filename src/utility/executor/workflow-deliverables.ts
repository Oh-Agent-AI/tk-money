import { adaptCompactReviewForV2 } from '../workflow/article-review-compact'
/**
 * 05D D3：把落库的条目输出登记成真实资产（05D 规格 §5 第 1–4 条）。
 *
 * 输入只来自 workflow_item_outputs（迁移 42）里已落库的输出——协调器结算条目时写穿的那份。
 * 登记因此与 Agent 调用完全解耦：资产登记失败可以幂等重试，已成功的付费节点不会重跑；
 * 同一候选重放只登记一次（唯一键 + 内容摘要），同键不同摘要报冲突，合法返工（新的运行或修订）
 * 另起新的候选版本。文本 / JSON 由宿主规范化写入受控目录（dataDir/runs/<运行目录名>/outputs/，
 * 目录名由运行编号清洗而来、不带冒号），
 * 先写文件并核对非空与哈希，再把资产行、输出行的资产回填与任务的目标产物放进同一个事务：
 * 中途崩溃不留可签收的空资产，孤儿文件由 cleanupWorkflowOutputStaging 清理。
 * 候选判定与输出检查（output-checks.ts）在这里与签收闸门共用同一套判据，失败原因定位到
 * itemId 与 outputKey。WorkflowRunId 与 AgentRunId 是不同标识：资产表的 run_id 外键留空，
 * 运行、修订、条目与输出键记在运行交付表与资产 metadataJson 里，不混填。
 * 本文件不含 Kit 的领域内容；Kit 目录与检查清单都从登记的目录按运行行的 Kit 标识取。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Asset, Task } from '../../shared/contracts'
import { WORKFLOW_KIT_EXECUTOR_ID } from '../../shared/execution-contract'
import type { WorkflowRunRow } from '../db/workflow-runs'
import {
  listWorkflowItemOutputs,
  linkWorkflowItemOutputAsset,
  type WorkflowItemOutputRow
} from '../db/workflow-runs'
import { withTransaction } from '../db/store-shared'
import { declaresWorkflowExecution } from '../db/task-lifecycle'
import { fileSha256Sync } from '../acceptance/content-acceptance'
import { builtinKitCatalog } from '../kits'
import type { KitCatalog } from '../workflow/kit-catalog'
import { runOutputChecks } from '../workflow/output-checks'
import { articleDuplicateKeys, checkArticleReviewV2 } from '../workflow/article-review-v2'
import { adaptSegmentReviewForV2 } from '../workflow/article-review-segments'
import { checkArticleV2HostReceipt } from './article-v2-review-receipt'
import { outputKindFor } from './workflow-kit-service'

/** 一次登记的结论：ok=false 时 reason 定位到条目与输出键，资产与候选清单只在 ok 时有值。 */
export interface WorkflowDeliveryOutcome {
  readonly ok: boolean
  readonly reason: string | null
  /** 本次确认的全部必需输出候选（每个冻结条目 × 每个必需输出一份）。 */
  readonly assets: readonly Asset[]
  /** 这次调用新登记的资产份数；0 表示全部重放复用。 */
  readonly registered: number
  /** 重放复用（已登记且一致）的份数。 */
  readonly reused: number
}

interface CandidatePlan {
  readonly row: WorkflowItemOutputRow
  /** 规范化后的文件内容与扩展名。 */
  readonly content: string
  readonly extension: string
  readonly kind: Asset['kind']
}

/**
 * 运行的输出目录名。运行编号里带冒号（项目、Kit、请求摘要之间），冒号在 Windows 上不能做文件名，
 * 所以目录名用清洗后的编号再接上编号的短摘要：不含路径分隔符，不同的运行也不会撞到同一个目录。
 */
export function workflowRunDirName(runId: string): string {
  const digest = createHash('sha256').update(runId).digest('hex').slice(0, 16)
  return `${safeNamePart(runId).slice(0, 64)}-${digest}`
}

/** 输出文件的受控目录：dataDir/runs/<运行目录名>/outputs/。 */
export function workflowOutputsDir(dataDir: string, runId: string): string {
  return join(dataDir, 'runs', workflowRunDirName(runId), 'outputs')
}

/** itemId 与 outputKey 都来自宿主自己的生成器与契约校验；这里再挡一层，防止拼出路径分隔符。 */
function safeNamePart(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]/g, '_')
  return cleaned.length > 0 ? cleaned.slice(0, 120) : '_'
}

/** 按端口 Schema 规范化输出内容：string 端口写文本（类型核对），其余标量写 JSON。 */
function normalizeCandidate(row: WorkflowItemOutputRow): { content: string; extension: string; kind: Asset['kind'] } | string {
  let value: unknown
  try {
    value = JSON.parse(row.valueJson) as unknown
  } catch {
    return `条目 ${row.itemId} 的输出「${row.outputKey}」落库值不是合法 JSON，无法规范化`
  }
  if (row.portSchema === 'string') {
    if (typeof value !== 'string') {
      return `条目 ${row.itemId} 的输出「${row.outputKey}」端口声明为 string，落库值不是文本`
    }
    return { content: `${value}\n`, extension: 'txt', kind: 'text' satisfies Asset['kind'] }
  }
  const kind = outputKindFor(row.portSchema)
  return {
    content: `${JSON.stringify(value)}\n`,
    extension: 'json',
    kind: (kind === 'text' ? 'text' : 'structured_data') as Asset['kind']
  }
}

interface FrozenCoverage {
  readonly declared: readonly string[]
  readonly stored: readonly string[]
}

/** 冻结清单与库里的条目集合必须完全一致：数量相同而 itemId 不同也是不一致（MW11）。 */
function frozenCoverage(store: Parameters<typeof listWorkflowItemOutputs>[0], run: WorkflowRunRow): FrozenCoverage {
  const stored = store.listWorkflowItems(run.id).map((item) => item.itemId)
  return { declared: run.items.map((item) => item.itemId), stored }
}

function coverageProblem(runId: string, coverage: FrozenCoverage): string | null {
  const declared = new Set(coverage.declared)
  const stored = new Set(coverage.stored)
  const missing = coverage.declared.filter((itemId) => !stored.has(itemId))
  const extra = coverage.stored.filter((itemId) => !declared.has(itemId))
  if (missing.length === 0 && extra.length === 0) return null
  const parts: string[] = []
  if (missing.length > 0) parts.push(`冻结清单里的条目没有落库：${missing.join('、')}`)
  if (extra.length > 0) parts.push(`库里出现了冻结清单之外的条目：${extra.join('、')}`)
  return `运行 ${runId} 的条目集合与冻结清单不一致（声明 ${coverage.declared.length} 条、落库 ${coverage.stored.length} 条）：${parts.join('；')}`
}

/**
 * 从落库输出建出候选清单（05D 规格 §5 第 1 条）：required、mustPass、条目覆盖、Schema、内容
 * 逐项核对，任何一项不满足都返回带 itemId 与 outputKey 的原因。mustPass 里只有同时也是
 * Kit outputs 的端口才有落库值可核对（要求为布尔真）；其余端口的通过性由结算缺口与人工验收覆盖。
 */
function planCandidates(
  store: Parameters<typeof listWorkflowItemOutputs>[0],
  task: Task,
  run: WorkflowRunRow,
  catalog: KitCatalog
): { ok: true; candidates: CandidatePlan[] } | { ok: false; reason: string } {
  const coverage = frozenCoverage(store, run)
  const coverageIssue = coverageProblem(run.id, coverage)
  if (coverageIssue) return { ok: false, reason: coverageIssue }

  const execution = task.execution
  if (!execution) return { ok: false, reason: `无法登记交付：任务 ${task.id} 的执行契约读不出来` }
  const outputs = listWorkflowItemOutputs(store, run.id)
  const coveredItems = coverage.declared
  const completedItems = new Set(
    store.listWorkflowItems(run.id).filter((item) => item.state === 'completed').map((item) => item.itemId)
  )
  const lookup = catalog.lookup(run.kitId, run.kitVersion)
  const kitChecks = lookup.status === 'ok' ? lookup.summary.outputs : {}
  const mustPass = new Set(run.kit.acceptance.mustPass)

  // V2 quality gate checks all required values together before any asset is registered.
  if (run.kitId === 'article-production' && ['2.0.0','2.1.0','2.2.0'].includes(run.kitVersion)) {
    // Check only registered, same-project candidates (other tasks); rework of this task is permitted.
    // This is lexical duplicate screening, not a semantic or cross-platform corpus check.
    const existing=store.db.prepare(`SELECT o.value_json FROM workflow_item_outputs o JOIN workflow_runs w ON w.id=o.run_id
      WHERE w.project_id=? AND w.task_id<>? AND o.asset_id IS NOT NULL AND o.output_key='articleCandidate'`).all(run.projectId,task.id) as {value_json:string}[]
    const duplicateKeys=existing.flatMap(row=>{try { const keys=articleDuplicateKeys(JSON.parse(row.value_json));return keys?[keys]:[] }catch{return []}})
    for (const itemId of coveredItems) {
      const itemOutputs: Record<string, unknown> = {}
      for (const row of outputs.filter(row => row.itemId === itemId)) {
        try { itemOutputs[row.outputKey] = JSON.parse(row.valueJson) } catch { return {ok:false, reason:'article v2 output JSON invalid'} }
      }
      const inputs=itemInputs(run,itemId)
      let technicalOutputs:Readonly<Record<string,unknown>>
      try { technicalOutputs=run.kitVersion==='2.2.0'?adaptCompactReviewForV2(inputs,itemOutputs):run.kitVersion==='2.1.0'?adaptSegmentReviewForV2(inputs,itemOutputs):itemOutputs }
      catch(error){return {ok:false,reason:'宿主段落引用核验失败：'+String(error)}}
      const errors=checkArticleReviewV2(inputs,technicalOutputs)
      if (errors.length) return {ok:false,reason:`文章 v2 质量门禁（${itemId}）：${errors.join('；')}`}
      const receiptProblem=checkArticleV2HostReceipt(store,{projectId:run.projectId,taskId:task.id,workflowRunId:run.id,itemId,revision:run.revision},itemOutputs)
      if(receiptProblem)return {ok:false,reason:receiptProblem}
      const keys=articleDuplicateKeys(itemOutputs.articleCandidate)
      if(!keys||duplicateKeys.some(k=>k.title===keys.title||k.body===keys.body))return {ok:false,reason:'文章 v2 与同项目已登记候选标题/正文重复，需人工去重'}
      duplicateKeys.push(keys)
    }
  }
  const candidates: CandidatePlan[] = []
  for (const output of execution.expectedOutputs) {
    if (!output.required) continue
    for (const itemId of coveredItems) {
      const row = outputs.find((candidate) => candidate.itemId === itemId && candidate.outputKey === output.key)
      if (!row) {
        return {
          ok: false,
          reason: `缺少必需输出 ${output.key}：条目 ${itemId} 没有把它结算进运行交付表（运行 ${run.id}）；成功只证明图完成，缺候选不能验收`
        }
      }
      if (!completedItems.has(itemId)) {
        return {
          ok: false,
          reason: `条目 ${itemId} 还没有完成，输出「${output.key}」不能作为候选（当前状态不是 completed）`
        }
      }
      const expectedKind = outputKindFor(row.portSchema)
      if (expectedKind !== output.kind) {
        return {
          ok: false,
          reason: `输出「${output.key}」的端口 Schema 是 ${row.portSchema}（${expectedKind}），任务声明的种类是 ${output.kind}（条目 ${itemId}）；类型不一致不能登记候选`
        }
      }
      if (mustPass.has(run.kit.outputs[row.outputKey]) && row.valueJson !== 'true') {
        return {
          ok: false,
          reason: `mustPass 输出「${output.key}」的落库值不是 true（条目 ${row.itemId}），必须通过的条件没有满足`
        }
      }
      const normalized = normalizeCandidate(row)
      if (typeof normalized === 'string') return { ok: false, reason: normalized }
      const checkIds = kitChecks[output.key]?.checks ?? []
      if (checkIds.length > 0) {
        const result = runOutputChecks(checkIds, JSON.parse(row.valueJson) as unknown, { inputs: itemInputs(run, itemId) })
        if (!result.passed) {
          const detail = result.failures.map((failure) => `${failure.check}：${failure.reason}`).join('；')
          return {
            ok: false,
            reason: `输出「${output.key}」没有通过宿主输出检查（条目 ${row.itemId}）：${detail}`
          }
        }
      }
      candidates.push({ row, ...normalized })
    }
  }
  return { ok: true, candidates }
}

/** 条目输入从冻结清单取（端口名 → 值），供跨输出的检查（如引用核对）使用。 */
function itemInputs(run: WorkflowRunRow, itemId: string): Record<string, unknown> {
  const spec = run.items.find((item) => item.itemId === itemId)
  const input = (spec?.input ?? {}) as Record<string, unknown>
  return input && typeof input === 'object' ? input : {}
}

/** 孤儿暂存清理：删除输出目录里没有任何已回填资产行引用的文件；引用中的文件不动。 */
export function cleanupWorkflowOutputStaging(
  store: Parameters<typeof listWorkflowItemOutputs>[0],
  run: WorkflowRunRow,
  outputsDir: string
): number {
  if (!existsSync(outputsDir)) return 0
  const referenced = new Set(
    listWorkflowItemOutputs(store, run.id)
      .map((row) => row.assetId)
      .filter((assetId): assetId is string => assetId !== null)
  )
  const linkedPaths = new Set<string>()
  for (const assetId of referenced) {
    const row = store.getAsset(assetId)
    if (row?.filePath) linkedPaths.add(row.filePath)
  }
  let removed = 0
  for (const name of readdirSync(outputsDir)) {
    const filePath = join(outputsDir, name)
    if (!statSync(filePath).isFile()) continue
    if (linkedPaths.has(filePath)) continue
    rmSync(filePath, { force: true })
    removed += 1
  }
  return removed
}

function assetMetadata(row: WorkflowItemOutputRow, run: WorkflowRunRow): string {
  return JSON.stringify({
    outputKey: row.outputKey,
    outputKind: outputKindFor(row.portSchema),
    executorId: WORKFLOW_KIT_EXECUTOR_ID,
    workflowRunId: run.id,
    revision: run.revision,
    itemId: row.itemId,
    outputSchema: row.portSchema,
    outputDigest: row.sha256
  })
}

interface ExistingCheck {
  readonly ok: boolean
  readonly reason: string | null
  readonly asset: Asset | null
}

/** 已有回填的候选重放：资产必须在、归属本任务、文件哈希与落库摘要一致，否则按冲突处理。 */
function checkExistingCandidate(
  store: Parameters<typeof listWorkflowItemOutputs>[0],
  task: Task,
  row: WorkflowItemOutputRow,
  run: WorkflowRunRow,
  fileSha256: string
): ExistingCheck {
  if (row.assetId === null) return { ok: true, reason: null, asset: null }
  const asset = store.getAsset(row.assetId)
  if (!asset || asset.taskId !== task.id) {
    return {
      ok: false,
      reason: `输出「${row.outputKey}」已回填的资产 ${row.assetId ?? ''} 不在任务名下（条目 ${row.itemId}）；同键候选的归属不一致，按冲突拒绝`,
      asset: null
    }
  }
  let metadata: Record<string, unknown> = {}
  try {
    metadata = JSON.parse(asset.metadataJson || '{}') as Record<string, unknown>
  } catch {
    metadata = {}
  }
  if (metadata.outputDigest !== row.sha256 || metadata.workflowRunId !== run.id) {
    return {
      ok: false,
      reason: `输出「${row.outputKey}」的资产摘要与落库候选不一致（条目 ${row.itemId}）：同键不同摘要报冲突，内容变化属于另一次运行或修订`,
      asset: null
    }
  }
  if (asset.sha256 !== fileSha256) {
    return {
      ok: false,
      reason: `输出「${row.outputKey}」的资产文件哈希与登记不一致（条目 ${row.itemId}，资产 ${asset.id}）；文件可能已被改动，按冲突拒绝`,
      asset: null
    }
  }
  return { ok: true, reason: null, asset }
}

/**
 * 从落库的条目输出登记真实交付（幂等）：写文件 → 一个事务里建资产、回填运行交付表、
 * 更新任务的目标产物。失败返回 ok=false 与可定位的原因，已成功的部分不回滚已提交的事务；
 * 重复调用时已登记的候选按内容摘要复用，不产生第二份资产。
 */
export function registerWorkflowDeliverables(
  store: Parameters<typeof listWorkflowItemOutputs>[0],
  task: Task,
  run: WorkflowRunRow,
  options: { dataDir?: string; catalog?: KitCatalog; now?: string } = {}
): WorkflowDeliveryOutcome {
  if (!declaresWorkflowExecution(store, task)) {
    return { ok: false, reason: `任务 ${task.id} 没有声明工作流执行，不走工作流交付登记`, assets: [], registered: 0, reused: 0 }
  }
  if (run.taskId !== task.id) {
    return { ok: false, reason: `运行 ${run.id} 不属于任务 ${task.id}，不能给它登记交付`, assets: [], registered: 0, reused: 0 }
  }
  const planned = planCandidates(store, task, run, options.catalog ?? builtinKitCatalog())
  if (!planned.ok) {
    return { ok: false, reason: planned.reason, assets: [], registered: 0, reused: 0 }
  }
  const dataDir = options.dataDir
  if (!dataDir) {
    return { ok: false, reason: '宿主没有提供数据目录，交付文件无处落盘；装配 Workflow 依赖后再重试登记', assets: [], registered: 0, reused: 0 }
  }
  const outputsDir = workflowOutputsDir(dataDir, run.id)
  try {
    // 两个输出名清洗之后可能是同一个文件名（比如只差一个斜杠与一个下划线）：先算出全部文件名核对，
    // 有重名就一份都不写——否则后写的会盖掉先写的，先登记的那份资产就和磁盘对不上了
    const targets = planned.candidates.map((candidate) => ({
      candidate,
      fileName: `${safeNamePart(candidate.row.itemId)}--${safeNamePart(candidate.row.outputKey)}.${candidate.extension}`
    }))
    const named = new Map<string, string>()
    for (const { candidate, fileName } of targets) {
      const label = `条目 ${candidate.row.itemId} 的输出「${candidate.row.outputKey}」`
      const clash = named.get(fileName)
      if (clash !== undefined) {
        return {
          ok: false,
          reason: `${label}与${clash}清洗后是同一个交付文件名（${fileName}）；不能登记候选，请把输出名区分开`,
          assets: [],
          registered: 0,
          reused: 0
        }
      }
      named.set(fileName, label)
    }
    cleanupWorkflowOutputStaging(store, run, outputsDir)
    // 先写文件并逐份核对（非空、真实文件、哈希自洽），全部通过才进事务
    const prepared = targets.map(({ candidate, fileName }) => {
      const filePath = join(outputsDir, fileName)
      mkdirSync(dirname(filePath), { recursive: true })
      writeFileSync(filePath, candidate.content, { encoding: 'utf8' })
      const stat = statSync(filePath)
      if (!stat.isFile() || stat.size <= 0) {
        throw new Error(`输出「${candidate.row.outputKey}」的交付文件为空（条目 ${candidate.row.itemId}），不登记候选`)
      }
      const sha256 = fileSha256Sync(filePath)
      const existing = checkExistingCandidate(store, task, candidate.row, run, sha256)
      if (!existing.ok) throw new Error(existing.reason ?? '候选重放核对失败')
      return { candidate, filePath, sha256, existing: existing.asset }
    })

    let registered = 0
    let reused = 0
    const assets = withTransaction(store, () => {
      const result: Asset[] = []
      for (const entry of prepared) {
        let asset = entry.existing
        if (asset) {
          reused += 1
        } else {
          asset = store.createAsset({
            projectId: task.projectId,
            skuId: task.skuId,
            taskId: task.id,
            // WorkflowRunId 与 AgentRunId 是不同标识：组合交付不属于某一次 Agent 执行，run 外键留空
            runId: null,
            versionNo: store.getNextAssetVersion(task.id),
            verificationStatus: 'pending_verification',
            kind: entry.candidate.kind,
            filePath: entry.filePath,
            sha256: entry.sha256,
            metadataJson: assetMetadata(entry.candidate.row, run)
          })
          if (!linkWorkflowItemOutputAsset(store, run.id, entry.candidate.row.itemId, entry.candidate.row.outputKey, asset.id, asset.versionNo)) {
            throw new Error(
              `输出「${entry.candidate.row.outputKey}」的候选在登记时被并发回填（条目 ${entry.candidate.row.itemId}）；重放将按已有候选复用`
            )
          }
          registered += 1
        }
        result.push(asset)
      }
      // 单产物沿用 targetArtifactId：主交付取第一个必需输出的第一份候选（多产物时清单见运行交付表）。
      // 只有最新一次运行的登记才能改目标产物：旧运行的「幂等重试登记」（MW09 的中断重试）只是把
      // 当年中断的资产行补齐，不许把已被新候选替换掉的旧资产又摆回目标产物上。
      const primaryOutput = task.execution?.expectedOutputs.find(({ required }) => required)
      const primary = primaryOutput
        ? result.find((asset) => {
            const metadata = JSON.parse(asset.metadataJson || '{}') as { outputKey?: string }
            return metadata.outputKey === primaryOutput.key
          })
        : undefined
      const isLatestRun = store.listWorkflowRuns({ taskId: task.id }).at(-1)?.id === run.id
      if (primary && isLatestRun && task.targetArtifactId !== primary.id) {
        store.updateTask({ taskId: task.id, targetArtifactId: primary.id, blockedReason: null, actor: 'bot' })
      }
      return result
    })
    return { ok: true, reason: null, assets, registered, reused }
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
      assets: [],
      registered: 0,
      reused: 0
    }
  }
}

/** 供闸门复用：最新一次运行按输出键登记的候选资产（已回填的），按冻结条目顺序返回。 */
export function workflowDeliveryCandidatesForRun(
  store: Parameters<typeof listWorkflowItemOutputs>[0],
  run: WorkflowRunRow
): Array<{ row: WorkflowItemOutputRow; asset: Asset }> {
  const linked = listWorkflowItemOutputs(store, run.id).filter((row) => row.assetId !== null)
  const result: Array<{ row: WorkflowItemOutputRow; asset: Asset }> = []
  for (const row of linked) {
    const asset = store.getAsset(row.assetId!)
    if (asset) result.push({ row, asset })
  }
  return result
}

/** 读回一份已落库输出的原始值（闸门核对内容时用）；落库值损坏时返回 null。 */
export function workflowOutputValue(row: WorkflowItemOutputRow): unknown | null {
  try {
    return JSON.parse(row.valueJson) as unknown
  } catch {
    return null
  }
}
