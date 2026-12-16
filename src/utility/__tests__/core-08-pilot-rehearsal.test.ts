import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { genericTextPackageExecution } from '../../shared/execution'
import { assembleContentPackage } from '../acceptance/assemble-content-package'
import { createBotRuntime } from '../bot/runtime'
import { confirmPlan } from '../coordinator/planner'
import { applyMigrations } from '../db/schema'
import { AdeStore } from '../db/store'
import { runTaskExecutor } from '../executor/task-executor'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { createOkrRuntime } from '../okr/service'
import { getToolSpec } from '../tools/tool-registry'

describe('CORE-08 isolated rehearsal (synthetic observations and release receipts)', () => {
  it('reuses one delivery-to-review loop for SaaS and video, and audits only approved lessons in the next plan', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'ade-pilot-rehearsal-'))
    const store = new AdeStore(':memory:')
    try {
      const okr = createOkrRuntime({ store })
      function scene(ecommerce: boolean) {
        const project = store.createProject({
          name: ecommerce ? '视频夹具项目' : 'SaaS 夹具项目',
          category: ecommerce ? '鞋服' : '软件',
          businessProfile: ecommerce
            ? { domain: 'ecommerce', purpose: 'commerce', goal: 'traffic' }
            : { domain: 'saas_growth', purpose: 'promotion', goal: 'traffic' }
        })
        const account = store.createAccountTrack({
          projectId: project.id, name: '测试账号',
          platform: ecommerce ? 'tiktok' : 'x',
          accountKind: ecommerce ? 'tiktok_marketing' : 'x_profile',
          stage: ecommerce ? 'selling' : 'warmup'
        })
        const content = store.createTask({
          projectId: project.id, title: ecommerce ? '鞋服样片' : '软件导览',
          taskType: ecommerce ? 'content' : 'general', agentRole: 'creative', accountTrackId: account.id,
          execution: ecommerce ? undefined : genericTextPackageExecution([], [])
        })
        const release = store.createTask({
          projectId: project.id, title: '人工发布', taskType: 'publish',
          agentRole: ecommerce ? 'channel_tiktok' : 'channel_x',
          accountTrackId: account.id, parentTaskId: content.id
        })
        const objective = okr.setObjective(project.id, {
          objectiveTitle: ecommerce ? '样片观测' : '导览观测',
          cycleDays: 7,
          keyResults: [{
            title: '观测点击量', dataSource: '隔离夹具', direction: 'higher', unit: '次',
            baseline: 0, target: 10, weight: 1,
            metric: { kind: 'platform_metric', field: 'clicks', aggregate: 'latest' }
          }]
        })
        return { project, account, content, release, objective }
      }

      const saas = scene(false)
      const retail = scene(true)
      store.setRuntimeBinding({ agentRole: 'creative', runtimeId: 'cli_codex' })
      store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex' })
      const draft = await runTaskExecutor({
        store, dataDir, guardrails: new GuardrailEngine(store, getToolSpec), taskId: saas.content.id,
        cliRunnerOverride: async (request) => ({
          data: request.zodSchema.parse({ summary: '隔离文案夹具', body: '介绍产品的一个已确认功能。' }),
          durationMs: 1, rawOutput: '', modelUsed: 'fixture-agent'
        })
      })
      expect(draft.task.status).toBe('review')
      const textAsset = store.getAsset(draft.run.artifactIds[0])!
      expect(textAsset.kind).toBe('content_package')

      const path = join(dataDir, 'video-fixture.mp4')
      execFileSync('ffmpeg', [
        '-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=64x48:d=1',
        '-threads', '1', '-c:v', 'mpeg4', path
      ])
      const video = store.createAsset({
        projectId: retail.project.id, taskId: retail.content.id, kind: 'generated_video', filePath: path,
        durationMs: 1000, verificationStatus: 'verified',
        sha256: createHash('sha256').update(readFileSync(path)).digest('hex')
      })
      const videoPackage = await assembleContentPackage(store, dataDir, {
        taskId: retail.content.id, type: 'short_video', body: '样片背景说明。', assetIds: [video.id],
        videoRequirements: { width: 64, height: 48, minDurationMs: 900, maxDurationMs: 1100 }
      })

      for (const [pilot, asset, count, platformContentId, publishedUrl] of [
        [saas, textAsset, 8, '123456', 'https://x.com/fixture/status/123456'],
        [retail, videoPackage, 4, '890123', 'https://www.tiktok.com/@fixture/video/890123']
      ] as const) {
        store.updateTask({ taskId: pilot.release.id, targetArtifactId: asset.id })
        expect(() => store.requestPublishApproval(pilot.release.id)).toThrow(/已人工验收/)
        store.reviewTask({ taskId: pilot.content.id, decision: 'approve' })
        const approval = store.requestPublishApproval(pilot.release.id)
        const approved = store.resolveApproval(approval.id, 'approved')
        const receipt = store.registerPublish({
          taskId: pilot.release.id, accountTrackId: pilot.account.id, artifactId: asset.id,
          platformContentId, publishedUrl, publishedAt: approved.resolvedAt!, evidenceRef: 'SYNTHETIC-REHEARSAL'
        })
        expect(receipt.record.manualReceipt?.approvalId).toBe(approval.id)
        okr.recordMetric({
          projectId: pilot.project.id, accountTrackId: pilot.account.id, platformVideoId: platformContentId,
          clicks: count, valueType: 'period_total', periodStart: pilot.objective.cycleStart,
          periodEnd: pilot.objective.cycleStart, evidenceRef: 'SYNTHETIC-REHEARSAL'
        })
        expect(okr.evaluate(pilot.objective.id)[0]?.actual).toBe(count)
      }

      const unapproved = okr.closeCycle(saas.objective.id)
      expect(store.listProjectMemory(saas.project.id)).toEqual([])
      expect(() => store.createProjectMemory({
        projectId: saas.project.id, content: '不得提前写入', sourceRetrospectiveId: unapproved.id
      })).toThrow(/已确认/)
      okr.rejectRetro(unapproved.id, '夹具：重新核对指标来源')
      expect(() => okr.approveRetro(unapproved.id)).toThrow(/待审阅/)
      const saasRetro = okr.closeCycle(saas.objective.id)
      okr.approveRetro(saasRetro.id)
      const saasMemories = store.listProjectMemory(saas.project.id)
      expect(saasMemories.every((memory) => memory.sourceRetrospectiveId === saasRetro.id)).toBe(true)
      const retailRetro = okr.closeCycle(retail.objective.id)
      okr.approveRetro(retailRetro.id)
      const retailMemory = store.listProjectMemory(retail.project.id)[0]
      expect(() => store.createProjectMemory({
        projectId: saas.project.id, content: '不得跨项目导入', sourceRetrospectiveId: retailRetro.id
      })).toThrow(/同项目/)

      const cited = saasMemories[0]
      expect(cited.approvedContentHash).toMatch(/^[a-f0-9]{64}$/)
      // Reconstruct the pre-migration column state and verify a matching approved report backs the old entry.
      store.db.prepare('UPDATE project_memory SET approved_content_hash = NULL WHERE id = ?').run(cited.id)
      store.db.prepare('DELETE FROM schema_migrations WHERE version = 21').run()
      applyMigrations(store.db)
      expect(store.getProjectMemory(cited.id)?.approvedContentHash).toBe(cited.approvedContentHash)

      const draftNext = async (memoryId: string, requireLearning = false) => {
        const bot = createBotRuntime({
          store,
          guardrails: new GuardrailEngine(store, getToolSpec),
          dataDir,
          getSkills: () => [],
          cliRunnerOverride: async (request) => {
            if (requireLearning) {
              expect(request.prompt).toContain('当前明确要求制定经验驱动的计划')
              expect(request.prompt).toContain('learning 不得为空')
            }
            const approvedIndex = request.prompt.split('\n').find((line) => line.startsWith('可引用的已批准经验：'))
            expect(approvedIndex).not.toContain(retailMemory.id)
            if (store.getProjectMemory(cited.id)?.approvedContentHash) expect(request.prompt).toContain(cited.id)
            return {
              data: request.zodSchema.parse({
                summary: '增加实际使用流程演示',
                learning: {
                  evidenceRefs: [memoryId],
                  hypotheses: ['加入实际使用步骤可以改善点击量。'],
                  verificationPlan: '保持观测窗一致，比较两轮已登记内容的点击量。'
                },
                items: [{
                  key: 'followup', title: '导览步骤对照', description: '按首轮口径比较链接点击',
                  deliverable: '两轮点击量记录', taskType: 'general', agentRole: 'creative',
                  accountTrackId: saas.account.id, skuId: null, skills: [], estimatedCostUsd: 0,
                  requiresHumanConfirm: false, humanConfirmNote: null, dependsOnKey: null,
                  execution: { mode: 'agent', executorId: 'generic_agent', runtimeId: null, inputArtifactIds: [], expectedOutputs: [{ key: 'brief', kind: 'document', required: true, acceptanceCriteria: [] }] }
                }]
              }),
              rawOutput: '', durationMs: 1, modelUsed: 'fixture-planner'
            }
          }
        })
        // FIX-04.2: 显式生产入口强制 learningRequired=true；普通目标也走 Bot 默认 planner。
        return requireLearning
          ? bot.planFromConfirmedRetrospectives(saas.project.id, '上次效果一般，这次试试产品演示内容。')
          : bot.planGoal(saas.project.id, '上次效果一般，这次试试产品演示内容。')
      }
      await expect(draftNext(retailMemory.id)).rejects.toThrow(/本次未提供/)
      const stale = await draftNext(cited.id)
      const current = await draftNext(cited.id, true)
      expect(current.scope.learningRequired).toBe(true)
      expect(current.learning).toMatchObject({
        evidence: [{ memoryId: cited.id, retrospectiveId: saasRetro.id, contentHash: cited.approvedContentHash }],
        hypotheses: [expect.stringContaining('改善点击量')],
        verificationPlan: expect.stringContaining('两轮')
      })
      const confirmed = confirmPlan(store, { projectId: saas.project.id, previewToken: current.previewToken })
      expect(confirmed.createdTasks).toHaveLength(1)
      const audit = store.listAuditLogs(saas.project.id).find((log) => log.action === 'coordinator.plan_confirm')
      expect(JSON.parse(audit!.metadataJson).learning).toEqual(current.learning)

      // INT-14：新预览会替代同项目旧待确认版本，旧令牌在结构上先被拒绝。
      expect(() => confirmPlan(store, { projectId: saas.project.id, previewToken: stale.previewToken })).toThrow(/已被新版本替代/)
      // 仍要验证「预览后修改已批准经验」的确认防线：用当前版本生成一份新预览，再修改经验。
      const memoryBound = await draftNext(cited.id)
      store.updateProjectMemoryContent(cited.id, '修订后的同项目观察：按相同窗口比较链接点击。')
      expect(() => confirmPlan(store, { projectId: saas.project.id, previewToken: memoryBound.previewToken })).toThrow(/经验已修改/)
      expect(store.getProjectMemory(cited.id)?.approvedContentHash).toBeNull()
      await expect(draftNext(cited.id)).rejects.toThrow(/本次未提供/)
      store.updateProjectMemoryContent(cited.id, cited.content)
      expect(store.getProjectMemory(cited.id)?.approvedContentHash).toBeNull()
      await expect(draftNext(cited.id)).rejects.toThrow(/本次未提供/)
      expect(() => okr.rejectRetro(saasRetro.id)).toThrow(/已确认/)
    } finally {
      store.close()
      rmSync(dataDir, { recursive: true, force: true })
    }
  })
})
