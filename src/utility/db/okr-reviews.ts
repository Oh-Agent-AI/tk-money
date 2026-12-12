import type {
  KrEvaluation,
  KrEvaluationKind,
  RetroReport,
  RetroReviewStatus,
  Retrospective
} from '../../shared/contracts'
import { newId, nowIso, type SqlRow } from './store-shared'
import { listKeyResults, rowToKrEvaluation, rowToRetrospective } from './okr'
import type { AdeStore } from './store'

// ==================== KR 评分（kr_evaluations） ====================

export interface CreateKrEvaluationInput {
  keyResultId: string
  objectiveId: string
  projectId: string
  kind: KrEvaluationKind
  actual: number | null
  score: number | null
  evidence: KrEvaluation['evidence']
  evaluatedAt?: string
}

export function createKrEvaluation(store: AdeStore, input: CreateKrEvaluationInput): KrEvaluation {
  const id = newId('evl')
  const evaluatedAt = input.evaluatedAt ?? nowIso()
  store.db
    .prepare(
      `INSERT INTO kr_evaluations (
        id, key_result_id, objective_id, project_id, kind, actual, score, evidence_json, evaluated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      id,
      input.keyResultId,
      input.objectiveId,
      input.projectId,
      input.kind,
      input.actual,
      input.score,
      JSON.stringify(input.evidence),
      evaluatedAt
    )
  const row = store.db.prepare('SELECT * FROM kr_evaluations WHERE id = ?').get(id) as SqlRow
  return rowToKrEvaluation(row)
}

export function listKrEvaluations(
  store: AdeStore,
  objectiveId: string,
  kind?: KrEvaluationKind
): KrEvaluation[] {
  const rows = (
    kind
      ? store.db
          .prepare(
            `SELECT * FROM kr_evaluations
             WHERE objective_id = ? AND kind = ?
             ORDER BY evaluated_at ASC, rowid ASC`
          )
          .all(objectiveId, kind)
      : store.db
          .prepare(
            `SELECT * FROM kr_evaluations
             WHERE objective_id = ?
             ORDER BY evaluated_at ASC, rowid ASC`
          )
          .all(objectiveId)
  ) as SqlRow[]
  return rows.map(rowToKrEvaluation)
}

/** 每条 KR 最近的一次评分（不限评分类型），按 KR 排序返回 */
export function getLatestKrEvaluations(store: AdeStore, objectiveId: string): KrEvaluation[] {
  const krs = listKeyResults(store, objectiveId)
  const latest: KrEvaluation[] = []
  for (const kr of krs) {
    const row = store.db
      .prepare(
        `SELECT * FROM kr_evaluations
         WHERE key_result_id = ?
         ORDER BY evaluated_at DESC, rowid DESC
         LIMIT 1`
      )
      .get(kr.id) as SqlRow | undefined
    if (row) latest.push(rowToKrEvaluation(row))
  }
  return latest
}

// ==================== 复盘报告（retrospectives） ====================

export interface CreateRetrospectiveInput {
  objectiveId: string
  projectId: string
  report: RetroReport
  createdAt?: string
}

export function createRetrospective(
  store: AdeStore,
  input: CreateRetrospectiveInput
): Retrospective {
  const id = newId('retro')
  const createdAt = input.createdAt ?? nowIso()
  store.db
    .prepare(
      `INSERT INTO retrospectives (
        id, objective_id, project_id, report_json, review_status, created_at, reviewed_at, review_note
      ) VALUES (?, ?, ?, ?, 'pending', ?, NULL, NULL)`
    )
    .run(id, input.objectiveId, input.projectId, JSON.stringify(input.report), createdAt)
  return getRetrospective(store, id)!
}

export function getRetrospective(store: AdeStore, retroId: string): Retrospective | null {
  const row = store.db.prepare('SELECT * FROM retrospectives WHERE id = ?').get(retroId) as
    | SqlRow
    | undefined
  return row ? rowToRetrospective(row) : null
}

export function listRetrospectives(store: AdeStore, objectiveId: string): Retrospective[] {
  const rows = store.db
    .prepare(
      `SELECT * FROM retrospectives
       WHERE objective_id = ?
       ORDER BY created_at DESC, rowid DESC`
    )
    .all(objectiveId) as SqlRow[]
  return rows.map(rowToRetrospective)
}

export function setRetrospectiveReview(
  store: AdeStore,
  retroId: string,
  status: Exclude<RetroReviewStatus, 'pending'>,
  note?: string | null
): Retrospective {
  store.db
    .prepare(
      `UPDATE retrospectives
       SET review_status = ?, reviewed_at = ?, review_note = ?
       WHERE id = ?`
    )
    .run(status, nowIso(), note ?? null, retroId)
  return getRetrospective(store, retroId)!
}
