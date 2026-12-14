import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { z } from 'zod'
import type {
  AgentRun,
  Asset,
  GuardrailDecision,
  RuntimeBinding,
  SkillMeta,
  Task,
  TaskExecution
} from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import type { GuardrailEngine } from '../guardrails/guardrail-engine'
import { computeFileSha256 } from '../media/ffprobe-ffmpeg'
import { runStructuredCli, type BrainCliRuntimeId } from '../runtime/cli-runner'
import { createAbortError } from '../runtime/run-controller'
import { parseStructuredDelivery } from '../acceptance/structured-data'
import { buildTextContentPackage } from '../acceptance/content-package'
import { composeWorkerReferences } from './skill-prompt'

const GENERIC_TEXT_TOOL = 'generic_text_delivery'

const GenericDeliverySchema = z.object({
  summary: z.string().min(1),
  body: z.string().min(1),
  outputs: z
    .array(
      z.object({
        key: z.string(),
        kind: z.string(),
        path: z.string().nullable().optional(),
        summary: z.string().optional()
      })
    )
    .optional()
})

const GENERIC_DELIVERY_JSON_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'body'],
  properties: {
    summary: { type: 'string' },
    body: { type: 'string' },
    outputs: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['key', 'kind'],
        properties: {
          key: { type: 'string' },
          kind: { type: 'string' },
          path: { type: ['string', 'null'] },
          summary: { type: 'string' }
        }
      }
    }
  }
}

function nowIso(): string {
  return new Date().toISOString()
}

function isBrainCliRuntime(runtimeId: RuntimeBinding['runtimeId']): runtimeId is BrainCliRuntimeId {
  return runtimeId !== 'local_builtin' && runtimeId !== 'cli_mmx'
}

function appendLog(logPath: string, line: string): void {
  try {
    mkdirSync(join(logPath, '..'), { recursive: true })
    appendFileSync(logPath, `[${nowIso()}] ${line}\n`, 'utf-8')
  } catch {
    // The caller also writes the executor log. A second failure here is non-fatal.
  }
}

function pathInsideRoot(root: string, candidate: string): boolean {
  const rootReal = realpathSync(root)
  const absolute = isAbsolute(candidate) ? candidate : resolve(root, candidate)
  let finalPath = resolve(absolute)
  if (existsSync(absolute)) {
    try {
      finalPath = realpathSync(absolute)
    } catch {
      return false
    }
  }
  const rel = relative(rootReal, finalPath)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function outputFor(execution: TaskExecution): { kind: 'text' | 'document' | 'content_package' | 'structured_data'; key: string } {
  const supported = execution.expectedOutputs.filter(
    (output) => output.kind === 'document' || output.kind === 'text' || output.kind === 'content_package' || output.kind === 'structured_data'
  )
  const output = supported.find((item) => item.required) ?? supported[0]
  const kind = output?.kind === 'text' || output?.kind === 'content_package' || output?.kind === 'structured_data' ? output.kind : 'document'
  const key = output?.key.trim().replace(/[^a-zA-Z0-9_-]/g, '') || 'delivery'
  return { kind, key }
}

export async function executeGenericAgentTask(ctx: {
  store: AdeStore
  guardrails: GuardrailEngine
  task: Task
  execution: TaskExecution
  run: AgentRun
  binding: RuntimeBinding
  runWorkDir: string
  logPath: string
  signal: AbortSignal
  cliRunner: typeof runStructuredCli
  skills?: SkillMeta[]
  pauseForGuardrail: (decision: GuardrailDecision) => { task: Task; run: AgentRun }
}): Promise<{ task: Task; run: AgentRun }> {
  const { store, guardrails, task, execution, run, binding, runWorkDir, logPath, signal, cliRunner, skills } =
    ctx

  if (!isBrainCliRuntime(binding.runtimeId)) {
    throw new Error(
      `Runtime 不可用：角色 ${task.agentRole} 当前绑定 ${binding.runtimeId}，通用执行需要可用的 Agent。不会改走视频复刻。`
    )
  }

  for (const artifactId of execution.inputArtifactIds) {
    const asset = store.getAsset(artifactId)
    if (!asset || asset.projectId !== task.projectId) {
      throw new Error(`输入产物 ${artifactId} 不在当前项目，不登记可信结果`)
    }
  }

  const decision = guardrails.check({
    projectId: task.projectId,
    accountTrackId: task.accountTrackId,
    skuId: task.skuId,
    taskId: task.id,
    agentRole: task.agentRole,
    toolName: GENERIC_TEXT_TOOL,
    estimatedCostUsd: 0
  })
  if (!decision.allowed) {
    if (decision.requiresApproval || decision.approvalKind === 'budget_override') {
      return ctx.pauseForGuardrail(decision)
    }
    throw new Error(`护栏拦截通用执行：${decision.reason}`)
  }

  if (signal.aborted) {
    throw createAbortError('Generic run cancelled before the agent call')
  }

  const project = store.getProject(task.projectId)
  const account = task.accountTrackId ? store.getAccountTrack(task.accountTrackId) : null
  const references = composeWorkerReferences(
    { skills: execution.skillIds.length > 0 ? execution.skillIds : task.skills, agentRole: task.agentRole },
    skills,
    project,
    account
  )
  const loadedSkillIds = references.references
    .filter((reference) => reference.kind === 'skill' && reference.status === 'included')
    .map((reference) => reference.id)
  const inputVersion = createHash('sha256')
    .update(
      JSON.stringify({
        title: task.title,
        description: task.description,
        acceptanceCriteria: task.acceptanceCriteria,
        promptReferences: references.references,
        execution
      })
    )
    .digest('hex')

  appendLog(
    logPath,
    `[generic] runtime=${binding.runtimeId} model=${binding.modelOverride ?? 'unknown'} inputVersion=${inputVersion} skills=${loadedSkillIds.join(',') || 'none'} cost=unknown`
  )

  const { kind, key } = outputFor(execution)
  const prompt = [
    '你是内容与推广任务的执行代理。只交付文本或 Markdown 正文。',
    '不要发布到任何平台，不要花费广告预算，不要操作购物车或商品挂车，不要制作视频。',
    '正文由宿主写入本次运行目录。不要声称已经写好了运行目录以外的文件。',
    `任务：${task.title}`,
    `要交付的东西：${task.deliverable || '一篇文本或文档'}`,
    `说明：${task.description || '无'}`,
    task.acceptanceCriteria.length > 0
      ? `验收标准：${task.acceptanceCriteria.join('；')}`
      : '验收标准：正文非空，并与任务目标一致',
    task.reviewFeedback ? `上次退回意见：${task.reviewFeedback}` : '',
    project
      ? `项目：${project.name}；领域：${project.businessProfile.domain}；目标：${project.businessProfile.goal ?? '待确认'}`
      : '',
    references.text,
    '请输出 JSON：summary 是一句结果说明，body 是完整正文。body 不能为空。',
    kind === 'structured_data'
      ? 'body 必须是 JSON 字符串，包含 schemaVersion:1、source（真实来源）、scope（统计口径）、rows（至少一行，所有行列名相同，值只用字符串、数字、布尔值或 null）。未知值用 null。'
      : '',
    '如果无法完成，body 留空，宿主会记为失败，不会改用其他业务。'
  ]
    .filter(Boolean)
    .join('\n')

  store.updateAgentRun(run.id, { promptReferences: references.references, inputVersion })
  const cliRes = await cliRunner({
    runtimeId: binding.runtimeId,
    prompt,
    jsonSchema: GENERIC_DELIVERY_JSON_SCHEMA,
    zodSchema: GenericDeliverySchema,
    workDir: runWorkDir,
    modelOverride: binding.modelOverride,
    effort: binding.effort ?? null,
    logPath,
    signal,
    timeoutMs: 180_000
  })

  if (signal.aborted) {
    throw createAbortError('Generic run cancelled after the agent call')
  }

  const parsed = GenericDeliverySchema.safeParse(cliRes.data)
  if (!parsed.success) {
    throw new Error('Agent 自报完成但没有必需的正文输出，不登记交付')
  }
  const body = parsed.data.body.trim()
  if (!body) {
    throw new Error('Agent 自报完成但没有必需的正文输出，不登记交付')
  }

  for (const output of parsed.data.outputs ?? []) {
    const claimed = output.path?.trim()
    if (!claimed) continue
    if (!pathInsideRoot(runWorkDir, claimed)) {
      throw new Error(`输出路径不在本次 Run 目录内（${claimed}），不登记可信结果`)
    }
  }

  const manifest = kind === 'content_package' ? buildTextContentPackage(task.title, body) : null
  const structured = kind === 'structured_data' ? parseStructuredDelivery(body) : null
  const json = manifest ?? structured
  const extension = json ? 'json' : kind === 'text' ? 'txt' : 'md'
  const filePath = join(runWorkDir, `${key}.${extension}`)
  writeFileSync(filePath, json ? `${JSON.stringify(json)}\n` : `${body}\n`, { encoding: 'utf8', flag: 'wx' })
  if (!pathInsideRoot(runWorkDir, filePath)) {
    throw new Error('交付文件没有留在本次 Run 目录内，不登记可信结果')
  }
  const fileStat = statSync(filePath)
  if (!fileStat.isFile() || fileStat.size <= 0) {
    throw new Error('Agent 自报完成但交付文件为空，不登记可信结果')
  }

  const sha256 = await computeFileSha256(filePath)
  const asset: Asset = store.createAsset({
    projectId: task.projectId,
    skuId: task.skuId,
    taskId: task.id,
    runId: run.id,
    versionNo: store.getNextAssetVersion(task.id),
    inputHash: inputVersion,
    outputLabel: manifest ? '文本内容包' : structured ? '结构化数据' : kind === 'text' ? '文本交付' : '文档交付',
    verificationStatus: 'pending_verification',
    kind,
    filePath,
    sha256,
    durationMs: null,
    metadataJson: JSON.stringify({
      outputKey: key,
      outputKind: kind,
      executorId: 'generic_agent',
      runtimeId: binding.runtimeId,
      modelUsed: cliRes.modelUsed,
      skillIds: loadedSkillIds,
      cost: 'unknown',
      summary: parsed.data.summary.trim()
    })
  })

  store.updateTask({
    taskId: task.id,
    targetArtifactId: asset.id,
    blockedReason: null,
    actor: task.agentRole
  })

  const summary = `${parsed.data.summary.trim()} 费用未知。`
  appendLog(
    logPath,
    `[generic] output=${asset.id} kind=${kind} sha256=${sha256} model=${cliRes.modelUsed ?? 'unknown'} cost=unknown`
  )
  const finalRun = store.updateAgentRun(run.id, {
    status: 'succeeded',
    modelUsed: cliRes.modelUsed ?? binding.modelOverride,
    inputVersion,
    summary,
    artifactIds: [asset.id],
    costUsd: 0,
    finishedAt: nowIso()
  })
  const finalTask = store.transitionTask({
    taskId: task.id,
    toStatus: 'review',
    actor: task.agentRole,
    reason: summary,
    summary
  })
  return { task: finalTask, run: finalRun }
}
