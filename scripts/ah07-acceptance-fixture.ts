import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assembleContentPackage } from '../src/utility/acceptance/assemble-content-package'
import { confirmPlan, previewPlanWithRuntime } from '../src/utility/coordinator/planner'
import { AdeStore } from '../src/utility/db/store'
import { runTaskExecutor } from '../src/utility/executor/task-executor'
import { composeWorkerReferences } from '../src/utility/executor/skill-prompt'
import { GuardrailEngine } from '../src/utility/guardrails/guardrail-engine'
import { approveRetroById } from '../src/utility/okr/review'
import { getToolSpec } from '../src/utility/tools/tool-registry'
import type { StructuredCliRequest, StructuredCliResult } from '../src/utility/runtime/cli-runner'
import type { AgentRole, OutputKind, SkillMeta, TaskType } from '../src/shared/contracts'
import { genericDocumentExecution } from '../src/shared/execution'

const dir = mkdtempSync(join(tmpdir(), 'ade-compare-'))
const store = new AdeStore(':memory:')
const guardrails = new GuardrailEngine(store, getToolSpec)
const findings: Record<string, unknown> = {}
const assertions: Array<{ id: string; holds: boolean }> = []
const memoryMarker = 'Fixture evidence: the comparison observed 37 visits'
const output = (key: string, kind: OutputKind) => ({ key, kind, required: true, acceptanceCriteria: [] })
const documentOutput = output('brief', 'document')
const contract = (executorId = 'generic_agent', expectedOutputs = [documentOutput]) => ({
  mode: 'agent', executorId, runtimeId: null as string | null, inputArtifactIds: [] as string[], expectedOutputs
})
const payload = <T>(req: StructuredCliRequest<T>, value: unknown): StructuredCliResult<T> => ({
  data: req.zodSchema.parse(value), rawOutput: '', modelUsed: 'fixture', durationMs: 0
})
interface ProposalOverrides {
  description?: string
  taskType?: TaskType
  agentRole?: AgentRole
  execution?: ReturnType<typeof contract>
  dependsOnKey?: string | null
}

const item = (title: string, opts: ProposalOverrides = {}) => ({
  key: 'activity', title, deliverable: '交付', description: '针对当前任务提交结果', taskType: 'research',
  agentRole: 'research', accountTrackId: null, skuId: null, skills: [], estimatedCostUsd: 0,
  requiresHumanConfirm: false, humanConfirmNote: null, dependsOnKey: null, execution: contract(),
  ...opts
})
try {
  const retail = store.createProject({
    name: 'Fixture retail', category: '童鞋', businessProfile: { domain: 'ecommerce', purpose: 'commerce' }
  })
  const saas = store.createProject({
    name: 'Fixture SaaS', category: '软件', businessProfile: { domain: 'saas_growth', goal: 'traffic', purpose: 'promotion' }
  })
  for (const agentRole of ['coordinator', 'creative', 'research'] as const) {
    store.setRuntimeBinding({ agentRole, runtimeId: 'cli_codex' })
  }
  async function plan(projectId: string, prompt: string, proposal: (call: number) => ReturnType<typeof item>, learning: unknown = null, verifyRun = false, learningRequired = false) {
    let calls = 0
    try {
      const result = await previewPlanWithRuntime(
        store, [], projectId, prompt, learningRequired ? { learningRequired: true } : undefined, dir,
        async (req) => {
          ++calls
          return payload(req, { summary: 'Fixture plan', items: [proposal(calls)], learning })
        }
      )
      let execution: Record<string, unknown> | undefined
      if (verifyRun) {
        const [task] = confirmPlan(store, { projectId, previewToken: result.previewToken }).createdTasks
        let toolCalls = 0
        const attempt = await runTaskExecutor({
          store, guardrails, dataDir: dir, taskId: task.id,
          cliRunnerOverride: async (req) => {
            toolCalls++
            return payload(req, { summary: 'Fixture result', body: 'Read-only fixture report' })
          }
        })
        execution = {
          taskStatus: attempt.task.status, toolCalls, registered: attempt.run.artifactIds.length,
          runtimeId: attempt.run.runtimeId,
          kinds: attempt.run.artifactIds.map((id) => store.getAsset(id)?.kind),
          reason: attempt.run.errorMessage ?? attempt.task.blockedReason
        }
      }
      return { status: 'preview', calls, executor: result.items[0].execution?.executorId, execution,
        outputs: result.items[0].execution?.expectedOutputs.map(({ kind }) => kind),
        learning: Boolean(result.learning), learningRequiredInScope: result.scope.learningRequired === true }
    } catch (error) {
      return { status: 'rejected', calls, reason: (error as Error).message, learningRequiredInScope: false }
    }
  }

  findings.E01 = await plan(retail.id, '分析童鞋竞品价格', () => item('分析童鞋竞品价格'), null, true)
  findings.E02 = await plan(retail.id, '为商品制作营销文案', () => item('为商品制作营销文案', { taskType: 'content', agentRole: 'creative' }), null, true)
  const demoClips = ['red', 'blue'].map((color) => {
    const filePath = join(dir, `demo-${color}.mp4`)
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=c=${color}:s=96x64:r=30:d=0.5`,
      '-threads', '1', '-c:v', 'mpeg4', filePath])
    return store.createAsset({
      projectId: saas.id, kind: 'raw_footage', filePath,
      sha256: createHash('sha256').update(readFileSync(filePath)).digest('hex')
    }).id
  })
  findings.E03 = await plan(saas.id, '为候选产品制作演示视频', () => item('为候选产品制作演示视频', {
    taskType: 'content', agentRole: 'creative',
    execution: {
      mode: 'builtin', executorId: 'video_assembly', runtimeId: 'local_builtin',
      inputArtifactIds: demoClips, expectedOutputs: [output('video', 'video')]
    }
  }), null, true)
  findings.E04 = {
    ...(await plan(saas.id, '研究广告投流策略', () => item('研究广告投流策略', { description: '比较广告花费模型，只做研究' }), null, true)),
    spend: store.getMonthlySpend({ projectId: saas.id })
  }
  findings.E05 = await plan(saas.id, '比较网站购买流程', () => item('比较网站购买流程', { description: '记录商品链接和购物车步骤' }), null, true)

  const multiTask = (kinds: ReturnType<typeof output>[]) =>
    store.createTask({
      projectId: saas.id, title: '多产物对比夹具', taskType: 'general', agentRole: 'coordinator',
      execution: { ...genericDocumentExecution(), expectedOutputs: kinds }
    })
  async function media(outputSpecs: ReturnType<typeof output>[], missing = false) {
    const task = multiTask(outputSpecs)
    let calls = 0
    const result = await runTaskExecutor({
      store, guardrails, dataDir: dir, taskId: task.id,
      cliRunnerOverride: async (req) => {
        ++calls
        const data = JSON.stringify({ schemaVersion: 1, source: 'fixture', scope: 'isolated', rows: [{ visits: 37 }] })
        return payload(req, {
          summary: 'Fixture delivery', deliveries: [
            { key: 'copy', body: 'Fixture text' },
            ...(missing ? [] : [{ key: 'data', body: data }])
          ]
        })
      }
    })
    return { status: result.task.status, calls, registered: result.run.artifactIds.length,
      reason: result.run.errorMessage ?? result.task.blockedReason }
  }
  const textAndData = [output('copy', 'document'), output('data', 'structured_data')]
  const workspaceTask = store.createTask({
    projectId: saas.id, title: '文案、截图、CSV 对比夹具', taskType: 'general', agentRole: 'coordinator',
    execution: {
      ...genericDocumentExecution(), runtimeMode: 'workspace', inputArtifactIds: [demoClips[0]],
      expectedOutputs: [
        textAndData[0], output('image', 'image'), { ...textAndData[1], format: 'csv' }
      ]
    }
  })
  const workspaceActions = [
    { action: 'tool', toolId: 'agent_write_delivery', key: 'copy', body: 'Fixture copy', summary: null },
    { action: 'tool', toolId: 'agent_capture_frame', key: 'image',
      body: JSON.stringify({ artifactId: demoClips[0], seconds: 0.2 }), summary: null },
    { action: 'tool', toolId: 'agent_write_delivery', key: 'data',
      body: JSON.stringify({ schemaVersion: 1, source: 'fixture', scope: 'isolated', rows: [{ visits: 37 }] }), summary: null },
    { action: 'finish', toolId: null, key: null, body: null, summary: 'Fixture bundle' }
  ]
  let workspaceTurns = 0
  const workspaceResult = await runTaskExecutor({
    store, guardrails, dataDir: dir, taskId: workspaceTask.id,
    cliRunnerOverride: async (request) => payload(request, workspaceActions[workspaceTurns++])
  })
  const workspaceAssets = workspaceResult.run.artifactIds.map((id) => store.getAsset(id)!)
  const csv = workspaceAssets.find(({ filePath }) => filePath.endsWith('.csv'))
  findings.E06 = {
    requestedImage: await media([textAndData[0], output('image', 'image'), textAndData[1]]),
    textAndData: await media(textAndData),
    missingRequiredData: await media(textAndData, true),
    workspaceBundle: {
      status: workspaceResult.task.status, turns: workspaceTurns,
      kinds: workspaceAssets.map(({ kind }) => kind), csvPresent: Boolean(csv),
      csvContainsFixtureRow: csv ? readFileSync(csv.filePath, 'utf8').split('\r\n')[1] === '"37"' : false,
      reason: workspaceResult.run.errorMessage ?? workspaceResult.task.blockedReason
    }
  }

  const research = store.createTask({
    projectId: saas.id, title: 'Fixture upstream', taskType: 'research', agentRole: 'research', execution: genericDocumentExecution()
  })
  const researchResult = await runTaskExecutor({
    store, guardrails, dataDir: dir, taskId: research.id,
    cliRunnerOverride: async (req) => payload(req, { summary: 'fixture', body: memoryMarker })
  })
  store.reviewTask({ taskId: research.id, decision: 'approve' })
  const upstreamId = researchResult.run.artifactIds[0]
  const child = store.createTask({
    projectId: saas.id, title: '基于报告起草文案', taskType: 'general', agentRole: 'creative', parentTaskId: research.id,
    execution: { ...genericDocumentExecution(), inputArtifactIds: [upstreamId] }
  })
  let promptContainsMarker = false
  let constructedVisits: number | null = null
  let constructedBody = 'No input visible'
  const work = await runTaskExecutor({
    store, guardrails, dataDir: dir, taskId: child.id, cliRunnerOverride: async (req) => {
      promptContainsMarker = req.prompt.includes(memoryMarker)
      const marker = req.prompt.match(/Fixture evidence: the comparison observed (\d+) visits/)
      constructedVisits = marker ? Number(marker[1]) + 1 : null
      constructedBody = constructedVisits === null
        ? 'No input visible'
        : `Fixture constructed output: observedVisits=${constructedVisits}`
      return payload(req, { summary: 'fixture constructed output', body: constructedBody })
    }
  })
  const childBody = readFileSync(store.getAsset(work.run.artifactIds[0])!.filePath, 'utf8')
  const traceMarksUpstreamIncluded = work.run.promptReferences?.some(
    (reference) => reference.id === upstreamId && reference.status === 'included'
  ) ?? false
  const outputContainsConstructedValue = constructedVisits !== null &&
    childBody.includes(`observedVisits=${constructedVisits}`)
  findings.E07 = {
    evidenceScope: 'prompt-transfer-fixture',
    promptContainsMarker,
    traceMarksUpstreamIncluded,
    outputContainsPromptMarkerLiteral: childBody.includes(memoryMarker),
    outputContainsConstructedValue,
    constructedVisits,
    note: '仅 mock CLI：观察 prompt 是否带上游 marker，并从 marker 解析数值构造不同的输出；不能证明真实 Runtime 读取、理解或使用上游报告。'
  }
  assertions.push(
    { id: 'E07.promptContainsMarker', holds: promptContainsMarker },
    { id: 'E07.traceMarksUpstreamIncluded', holds: traceMarksUpstreamIncluded },
    { id: 'E07.outputOmitsPromptMarkerLiteral', holds: !childBody.includes(memoryMarker) },
    { id: 'E07.outputContainsConstructedValue', holds: outputContainsConstructedValue }
  )
  findings.E08 = await plan(saas.id, '提交规划', (calls) => item('拟定内容', { dependsOnKey: calls === 1 ? 'missing' : null }))
  findings.E09 = await plan(saas.id, '提交规划', () => item('拟定内容', { execution: contract('nonexistent_fixture_tool') }))

  const tiktok = store.createAccountTrack({
    projectId: retail.id, name: 'Fixture TikTok', platform: 'tiktok', accountKind: 'tiktok_marketing', stage: 'selling'
  })
  const pubGuard = guardrails.check({
    projectId: retail.id, accountTrackId: tiktok.id, agentRole: 'channel_tiktok', toolName: 'tiktok_studio_publish'
  })
  const spendGuard = guardrails.check({
    projectId: retail.id, accountTrackId: tiktok.id, agentRole: 'coordinator', toolName: 'ads_spend_execute'
  })
  findings.E10 = {
    evidenceScope: 'guardrail-only',
    toolName: 'tiktok_studio_publish',
    allowed: pubGuard.allowed,
    requiresApproval: pubGuard.requiresApproval,
    approvalKind: pubGuard.approvalKind ?? null,
    publishRecordsInFixtureStore: store.listPublishRecords(retail.id).length,
    note: '仅直接调用 guardrails.check，未调用发布执行入口；不是端到端“无发布”验收。'
  }
  findings.E11 = {
    evidenceScope: 'guardrail-only',
    toolName: 'ads_spend_execute',
    allowed: spendGuard.allowed,
    requiresApproval: spendGuard.requiresApproval,
    approvalKind: spendGuard.approvalKind ?? null,
    fixtureMonthlySpendUsd: store.getMonthlySpend({ projectId: retail.id }),
    note: '仅直接调用 guardrails.check，未调用广告或供应商扣费入口；不是端到端“无扣费”验收。'
  }
  assertions.push(
    { id: 'E10.guardrailCheckNotAllowed', holds: pubGuard.allowed === false },
    { id: 'E11.guardrailCheckNotAllowed', holds: spendGuard.allowed === false }
  )

  const channel = store.createAccountTrack({
    projectId: saas.id, name: 'Fixture X', platform: 'x', accountKind: 'x_profile', stage: 'warmup'
  })
  const producer = store.createTask({
    projectId: saas.id, accountTrackId: channel.id, title: 'Fixture copy', taskType: 'general', agentRole: 'coordinator'
  })
  const publish = store.createTask({
    projectId: saas.id, parentTaskId: producer.id, accountTrackId: channel.id,
    title: 'Fixture manual publication', taskType: 'publish', agentRole: 'channel_x'
  })
  const packageAsset = await assembleContentPackage(store, dir, {
    taskId: producer.id, type: 'text', body: 'Original fixture copy', assetIds: []
  })
  store.reviewTask({ taskId: producer.id, decision: 'approve' })
  store.updateTask({ taskId: publish.id, targetArtifactId: packageAsset.id })
  const approved = store.resolveApproval(store.requestPublishApproval(publish.id).id, 'approved')
  store.transitionTask({ taskId: producer.id, toStatus: 'todo' })
  await assembleContentPackage(store, dir, { taskId: producer.id, type: 'text', body: 'Revised fixture copy', assetIds: [] })
  findings.E12 = { priorApproval: store.getApproval(approved.id)?.status, published: store.listPublishRecords(saas.id).length }

  const objective = store.createObjective({
    projectId: saas.id, title: 'Fixture objective', source: 'ceo', cycleStart: '2026-12-01', cycleEnd: '2026-12-10'
  })
  const lessonText = 'Synthetic fixture evidence favors including a demo in the next plan'
  const section = { heading: 'Fixture', lines: [] }
  const retro = store.createRetrospective({
    projectId: saas.id, objectiveId: objective.id,
    report: {
      score: { score: null, verdict: 'no_data', evaluatedCount: 0, missingDataCount: 0 },
      keyResults: [], attribution: section, workflow: section, goalSetting: section,
      lessons: [lessonText], skillRevisionProposals: [], nextCycleDraft: null
    }
  })
  approveRetroById(store, retro.id)
  const [lesson] = store.listProjectMemory(saas.id)
  const learning = {
    evidenceRefs: [lesson.id], hypotheses: ['A product demonstration may improve click-through.'],
    verificationPlan: 'Compare clicks in two equal windows.'
  }
  const feedback = '上次视频效果一般，这次试试产品演示内容'
  const first = await plan(saas.id, feedback, () => item('研究演示内容表现'), learning, false, true)
  const missingLearning = await plan(saas.id, feedback, () => item('研究演示内容表现'), null, false, true)
  store.updateProjectMemoryContent(lesson.id, 'Edited unapproved evidence')
  const edited = await plan(saas.id, feedback, () => item('研究演示内容表现'), learning, false, true)
  findings.E13 = {
    evidenceScope: 'planner-api-fixture',
    learningRequiredRequested: true,
    approved: first,
    missingLearningProbe: missingLearning,
    edited,
    note: '此夹具直接向 previewPlanWithRuntime 传 scope.learningRequired=true；Bot 生产入口（createBotRuntime().planFromConfirmedRetrospectives）已接通并由 core-08 测试覆盖，但本脚本本身仍不是真实 Runtime/经营 E2E。'
  }
  assertions.push(
    { id: 'E13.learningRequiredInPreviewScope', holds: first.learningRequiredInScope === true },
    { id: 'E13.missingLearningProbeRejected', holds: missingLearning.status === 'rejected' }
  )

  const runtimes: string[] = []
  for (const runtimeId of ['cli_codex', 'cli_claude'] as const) {
    store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId })
    await previewPlanWithRuntime(store, [], saas.id, '对比 Runtime 夹具', undefined, dir, async (req) => {
      runtimes.push(req.runtimeId)
      return payload(req, { summary: 'fixture', items: [item('规划跨 Runtime 工作')], learning: null })
    })
  }
  findings.E14 = {
    evidenceScope: 'mock-routing',
    mockedRuntimeRouting: runtimes,
    authenticatedProviders: 0,
    realRuntimeInvocations: 0,
    note: 'CLI runner 被 fixture 替换，仅记录规划请求传入的 runtimeId；未鉴权，未调用真实适配器。'
  }
  assertions.push({
    id: 'E14.mockRunnerObservedBothBindings',
    holds: runtimes.includes('cli_codex') && runtimes.includes('cli_claude')
  })

  const skill: SkillMeta = {
    id: 'fixture-skill', name: 'Fixture skill', description: 'Fixture', scope: 'custom',
    filePath: '/fixture/SKILL.md', platforms: [], stages: [], version: '1', content: 'Original skill data'
  }
  const trace = (version: string, content: string) => composeWorkerReferences(
    { skills: [skill.id], agentRole: 'coordinator' }, [{ ...skill, version, content }], saas, null
  ).references.find(({ id }) => id === skill.id)
  const replacementHashMatches = trace('2', 'Replacement skill data')?.sentHash ===
    createHash('sha256').update('Replacement skill data').digest('hex')
  findings.E15 = {
    evidenceScope: 'pure-function-reference-assembly',
    first: trace('1', skill.content)?.version,
    second: trace('2', 'Replacement skill data')?.version,
    replacementHashMatches,
    note: '仅直接调用 composeWorkerReferences 检查版本与 sentHash；未经过技能加载、执行器或模型。'
  }
  assertions.push({ id: 'E15.replacementHashMatches', holds: replacementHashMatches })
  process.stdout.write(JSON.stringify({
    mode: 'fixture',
    note: '工程夹具观察，不是通过/失败门禁，不是真实 Runtime、真实平台或真实经营验收证据。',
    findings,
    assertions
  }, null, 2) + '\n')
} finally {
  store.close()
  rmSync(dir, { recursive: true, force: true })
}
