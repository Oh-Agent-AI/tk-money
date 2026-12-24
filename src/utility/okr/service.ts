import type {
  KeyResult,
  KrEvaluation,
  KrEvaluationKind,
  MetricSnapshot,
  Objective,
  OkrDraft,
  MetricSource,
  OkrOverview,
  RecordMetricInput,
  Retrospective,
  UpdateKeyResultInput
} from '../../shared/contracts'
import { appendManagerMessage, approveRetroAction, rejectRetroAction } from '../bot/messages'
import type { AdeStore } from '../db/store'
import { getManagerSettings } from '../db/manager-policy'
import { enqueueManagerEvent } from '../db/manager-events'
import type { UpdateKeyResultPatch } from '../db/okr'
import { minDay, toDayStr } from './dates'
import {
  runDueChecksForAllProjects as runAllProjectsDueChecks,
  runDueChecksForProject,
  type DueCheckDeps
} from './due-checks'
import { computeMetric, type MetricWindow } from './metrics'
import { createObjectiveFromDraft } from './objective-setup'
import { buildRetrospective } from './retro'
import { approveRetroById, buildRetroSummary, rejectRetroById } from './review'
import { scoreKeyResult, scoreKeyResults } from './scoring'
import type { OkrDueCheckResult, OkrPostMessage, OkrRuntimeOptions } from './types'
import { parseMetricCsv } from './metric-csv'
import type { MetricCsvImportRequest, MetricCsvImportResult } from '../../shared/metric-csv'

// ==================== OKR 运行时：目标、评分、周报、复盘 ====================

export { createObjectiveFromDraft } from './objective-setup'
export { approveRetroById, rejectRetroById } from './review'
export type { OkrDueCheckResult, OkrPostMessage, OkrRuntimeOptions } from './types'

export function createOkrRuntime(options: OkrRuntimeOptions) {
  const store = options.store
  const now = options.now ?? (() => new Date())
  const postMessage: OkrPostMessage =
    options.postMessage ??
    ((input) =>
      appendManagerMessage(store, {
        projectId: input.projectId,
        kind: input.kind,
        text: input.text,
        actions: input.actions ?? [],
        retrospectiveId: input.retrospectiveId ?? null,
        audience: 'team'
      }))

  function evaluationWindow(objective: Objective, kind: KrEvaluationKind): MetricWindow {
    const today = toDayStr(now())
    // 期末评分看整段周期；周评 / 手动评分最多看到今天（快照语义是累计值）
    const rawEnd = kind === 'cycle_end' ? objective.cycleEnd : minDay(today, objective.cycleEnd)
    return { start: objective.cycleStart, end: minDay(rawEnd, objective.cycleEnd) }
  }

  function evaluateObjective(objective: Objective, kind: KrEvaluationKind): KrEvaluation[] {
    const krs = store.listKeyResults(objective.id)
    const window = evaluationWindow(objective, kind)
    // evaluatedAt 必须用注入时钟：周报节拍（"距上次评分满 7 天"）依赖它，可复算也依赖它
    const evaluatedAt = now().toISOString()
    return krs.map((kr) => {
      const computed = computeMetric(store, kr, window)
      const scored = scoreKeyResult(kr, computed.actual)
      const note = [computed.note, scored.note].filter((n) => n && n.length > 0).join('；')
      return store.createKrEvaluation({
        keyResultId: kr.id,
        objectiveId: objective.id,
        projectId: objective.projectId,
        kind,
        actual: computed.actual,
        score: scored.score,
        evidence: {
          recomputable: computed.actual != null,
          inputs: computed.inputs,
          note
        },
        evaluatedAt
      })
    })
  }

  function getOverview(projectId: string): OkrOverview {
    const objective =
      store.getActiveObjective(projectId) ?? store.getLatestClosedObjective(projectId)
    if (!objective) {
      return {
        objective: null,
        keyResults: [],
        latestEvaluations: [],
        retrospectives: [],
        memory: [],
        score: null
      }
    }
    const keyResults = store.listKeyResults(objective.id)
    const latestEvaluations = store.getLatestKrEvaluations(objective.id)
    return {
      objective,
      keyResults,
      latestEvaluations,
      // 周期进行中也按每条 KR 最近一次评分给出当前得分；一次都没评过就是 null
      score:
        latestEvaluations.length > 0
          ? scoreKeyResults(
              keyResults,
              new Map(latestEvaluations.map((evaluation) => [evaluation.keyResultId, evaluation.score]))
            )
          : null,
      retrospectives: store.listRetrospectives(objective.id),
      memory: store.listProjectMemory(projectId)
    }
  }

  function setObjective(
    projectId: string,
    draft: OkrDraft,
    source: Objective['source'] = 'ceo'
  ): Objective {
    return createObjectiveFromDraft(store, projectId, draft, source, now())
  }

  function recordMetric(
    input: RecordMetricInput,
    source: Exclude<MetricSource, 'legacy_unknown'> = 'manual'
  ): MetricSnapshot {
    const { source: _ignoredSource, ...safeInput } = input
    input = safeInput
    const account = store.getAccountTrack(input.accountTrackId)
    if (!account) {
      throw new Error(`账号轨道不存在: ${input.accountTrackId}`)
    }
    if (account.projectId !== input.projectId) throw new Error('指标账号不属于当前项目')
    const platformVideoId = input.platformVideoId?.trim() || null
    if (platformVideoId) {
      const published = store.listPublishRecords(input.projectId).find(
        (record) => record.accountTrackId === account.id &&
          record.platform === account.platform && record.platformContentId === platformVideoId
      )
      if (!published) throw new Error('内容指标必须关联当前账号已登记的发布内容')
      const sourceTask = store.getTask(published.taskId)
      if (input.skuId && sourceTask?.skuId !== input.skuId) throw new Error('指标的 SKU 与发布记录不符')
      input = { ...input, skuId: sourceTask?.skuId ?? null }
    }
    let completionRate = input.completionRate ?? null
    if (completionRate != null) {
      if (!Number.isFinite(completionRate) || completionRate < 0) {
        throw new Error('完播率不能为负数')
      }
      // 平台后台常显示 0–100 的百分数；超过 1 的值按百分数解释并换算成 0–1，绝不静默存成 25
      if (completionRate > 1) {
        completionRate = completionRate / 100
      }
      if (completionRate > 1) {
        throw new Error(`完播率超出 0–1 范围（换算后为 ${completionRate}）`)
      }
    }
    const snapshot = store.insertMetricSnapshot({
      ...input,
      platformVideoId,
      completionRate,
      source,
      capturedAt: input.capturedAt ?? now().toISOString()
    })
    if (getManagerSettings(store, input.projectId).enabled) {
      const occurredAt = snapshot.capturedAt
      const parsed = Date.parse(occurredAt)
      try {
        enqueueManagerEvent(
          store,
          input.projectId,
          {
            eventId: `metric_updated:${snapshot.id}`,
            type: 'metric_updated',
            ref: snapshot.id,
            occurredAt,
            stateVersion: Number.isFinite(parsed) ? parsed : 0
          },
          {
            accountTrackId: snapshot.accountTrackId,
            skuId: snapshot.skuId,
            platformVideoId: snapshot.platformVideoId
          }
        )
      } catch {
        // 事件投递失败不阻断指标录入。
      }
    }
    return snapshot
  }

  function importMetricsCsv(request: MetricCsvImportRequest): MetricCsvImportResult {
    const parsed = parseMetricCsv(store, request.projectId, request.csvText, {
      timezone: request.timezone,
      fileName: request.fileName
    })
    const snapshotIds: string[] = []
    const failed = [...parsed.failed]
    for (const row of parsed.rows) {
      try {
        const snapshot = recordMetric(row.input, 'csv')
        snapshotIds.push(snapshot.id)
      } catch (error) {
        failed.push({
          row: row.row,
          message: error instanceof Error ? error.message : String(error)
        })
      }
    }
    return { imported: snapshotIds.length, failed, snapshotIds }
  }

  function evaluate(objectiveId: string, kind: KrEvaluationKind = 'manual'): KrEvaluation[] {
    const objective = store.getObjective(objectiveId)
    if (!objective) {
      throw new Error(`目标不存在: ${objectiveId}`)
    }
    return evaluateObjective(objective, kind)
  }

  function updateKeyResult(input: UpdateKeyResultInput): KeyResult {
    const note = (input.note ?? '').trim()
    if (!note) {
      throw new Error('修改已锁定的关键结果必须填写原因（CEO 修改留痕）')
    }
    const existing = store.getKeyResult(input.keyResultId)
    if (!existing) {
      throw new Error(`关键结果不存在: ${input.keyResultId}`)
    }
    const patch: UpdateKeyResultPatch = {}
    for (const [field, value] of [
      ['target', input.target],
      ['baseline', input.baseline],
      ['weight', input.weight]
    ] as const) {
      if (value == null) continue
      if (!Number.isFinite(value)) {
        throw new Error(`${field === 'weight' ? '权重' : field === 'target' ? '目标值' : '基线'}必须是有限数字`)
      }
      patch[field] = value
    }
    const updated = store.updateKeyResultRow(input.keyResultId, patch)
    store.recordAudit({
      projectId: existing.projectId,
      actor: 'ceo',
      action: 'okr.kr_updated',
      eventType: 'okr',
      decision: 'allowed',
      reason: note,
      beforeJson: JSON.stringify({
        target: existing.target,
        baseline: existing.baseline,
        weight: existing.weight
      }),
      afterJson: JSON.stringify({
        target: updated.target,
        baseline: updated.baseline,
        weight: updated.weight
      }),
      metadataJson: JSON.stringify({
        keyResultId: existing.id,
        objectiveId: existing.objectiveId,
        title: existing.title
      })
    })
    return updated
  }

  function closeCycle(objectiveId: string): Retrospective {
    const objective = store.getObjective(objectiveId)
    if (!objective) {
      throw new Error(`目标不存在: ${objectiveId}`)
    }
    if (objective.status === 'active') {
      store.closeObjective(objectiveId, now().toISOString())
    }
    const closed = store.getObjective(objectiveId)!
    // 对已结束的周期再次调用 closeCycle = 重新评分并生成新复盘（CEO 退回后的路径）
    const evaluations = evaluateObjective(closed, 'cycle_end')
    const keyResults = store.listKeyResults(closed.id)
    const scores = new Map(evaluations.map((e) => [e.keyResultId, e.score]))
    const score = scoreKeyResults(keyResults, scores)
    const report = buildRetrospective(store, {
      objective: closed,
      keyResults,
      evaluations,
      score
    })
    const retro = store.createRetrospective({
      objectiveId: closed.id,
      projectId: closed.projectId,
      report
    })
    postMessage({
      projectId: closed.projectId,
      kind: 'retro',
      text: buildRetroSummary(closed, report),
      retrospectiveId: retro.id,
      actions: [approveRetroAction(), rejectRetroAction()]
    })
    store.recordAudit({
      projectId: closed.projectId,
      actor: 'bot',
      action: 'okr.cycle_closed',
      eventType: 'okr',
      decision: 'allowed',
      reason: `周期「${closed.title}」结束，期末评分与复盘已生成（${score.verdict}）`,
      metadataJson: JSON.stringify({
        objectiveId: closed.id,
        retrospectiveId: retro.id,
        evaluationIds: evaluations.map((evaluation) => evaluation.id),
        score: score.score,
        verdict: score.verdict
      })
    })
    return store.getRetrospective(retro.id)!
  }

  function approveRetro(retroId: string, note?: string): Retrospective {
    return approveRetroById(store, retroId, note ?? null)
  }

  function rejectRetro(retroId: string, note?: string): Retrospective {
    return rejectRetroById(store, retroId, note ?? null)
  }

  const dueCheckDeps: DueCheckDeps = { store, now, postMessage, evaluateObjective, closeCycle }

  function runDueChecks(projectId: string): OkrDueCheckResult {
    return runDueChecksForProject(dueCheckDeps, projectId)
  }

  function runDueChecksForAllProjects(): OkrDueCheckResult[] {
    return runAllProjectsDueChecks(dueCheckDeps)
  }

  return {
    getOverview,
    setObjective,
    recordMetric,
    importMetricsCsv,
    evaluate,
    updateKeyResult,
    closeCycle,
    approveRetro,
    rejectRetro,
    runDueChecks,
    runDueChecksForAllProjects
  }
}

export type OkrRuntime = ReturnType<typeof createOkrRuntime>
