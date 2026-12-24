import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { ProjectMemoryEntry, RetroReport } from '../../shared/contracts'
import { AdeStore } from '../db/store'
import { reconfirmProjectMemoryContent, updateProjectMemoryContent } from '../db/okr'
import { approveRetroById } from '../okr/review'
import {
  assertPlanLearningCurrent,
  confirmedLessons,
  validatePlanLearning
} from '../coordinator/plan-learning'
import {
  isApprovedRetroMemory,
  renderMemoryPromptSection,
  selectMemoryForPrompt,
  withMemoryApproval
} from '../memory/prompt-memory'

// ==================== 学习、记忆与批准状态（FIX-05） ====================
//
// “已批准 retro 记忆”必须同时满足：source=retro、有 sourceRetrospectiveId、来源复盘存在且同项目、
// 复盘 reviewStatus=approved、approvedContentHash 非空且等于当前 content 的 sha256。
// 编辑后 hash 清空，改回原文也不自动恢复；只有显式 reconfirmProjectMemoryContent（必填说明）能写回新 hash。

const sha256 = (content: string): string => createHash('sha256').update(content).digest('hex')

function withStore(run: (store: AdeStore) => void): void {
  const store = new AdeStore(':memory:')
  try {
    run(store)
  } finally {
    store.close()
  }
}

function setupApprovedRetro(
  store: AdeStore,
  lessons = ['开头三秒先给产品特写', '口播不用 AI 声音']
): {
  project: ReturnType<AdeStore['createProject']>
  objective: ReturnType<AdeStore['createObjective']>
  retro: ReturnType<AdeStore['createRetrospective']>
  memories: ProjectMemoryEntry[]
} {
  const project = store.createProject({
    name: '记忆批准测试项目',
    category: '解压玩具',
    budgetDailyUsd: 50,
    budgetMonthlyUsd: 500
  })
  const objective = store.createObjective({
    projectId: project.id,
    title: '首个经营周期',
    cycleStart: '2026-11-01',
    cycleEnd: '2026-11-30',
    source: 'ceo'
  })
  const report = { lessons } as unknown as RetroReport
  const pending = store.createRetrospective({ objectiveId: objective.id, projectId: project.id, report })
  const retro = approveRetroById(store, pending.id, '同意写入项目记忆')
  const memories = store.listProjectMemory(project.id)
  return { project, objective, retro, memories }
}

function promptLine(rendered: string, content: string): string {
  const line = rendered.split('\n').find((candidate) => candidate.endsWith(`）${content}`))
  if (!line) throw new Error(`提示词中没有找到记忆行: ${content}`)
  return line
}

function expectPending(store: AdeStore, projectId: string, memory: ProjectMemoryEntry): void {
  const entries = selectMemoryForPrompt(store.listProjectMemory(projectId))
  expect(isApprovedRetroMemory(store, projectId, memory)).toBe(false)
  expect(confirmedLessons(store, projectId, entries).some((lesson) => lesson.memory.id === memory.id)).toBe(false)
  const rendered = renderMemoryPromptSection(entries, { store })
  expect(promptLine(rendered, memory.content)).toContain('复盘记忆（待确认）')
  expect(promptLine(rendered, memory.content)).not.toContain('复盘经验')
  // 不传 store 时只认 withMemoryApproval 的盖章；盖章结果必须与现算一致
  const stamped = renderMemoryPromptSection(selectMemoryForPrompt(withMemoryApproval(store, entries)))
  expect(stamped).toBe(rendered)
}

describe('严格批准判定（FIX-05.1）', () => {
  it('仅来源复盘同项目且已批准、hash 非空且等于当前内容 sha256 的 retro 记忆可引用', () => {
    withStore((store) => {
      const { project, retro, memories } = setupApprovedRetro(store)
      expect(memories).toHaveLength(2)
      for (const memory of memories) {
        expect(memory.source).toBe('retro')
        expect(memory.sourceRetrospectiveId).toBe(retro.id)
        expect(memory.approvedContentHash).toBe(sha256(memory.content))
        expect(isApprovedRetroMemory(store, project.id, memory)).toBe(true)
      }

      const lessons = confirmedLessons(store, project.id, memories)
      expect(lessons).toHaveLength(2)
      expect(
        lessons.map(({ memory, retrospectiveId, contentHash }) => ({
          id: memory.id,
          retrospectiveId,
          contentHash
        }))
      ).toEqual(
        memories.map((memory) => ({
          id: memory.id,
          retrospectiveId: retro.id,
          contentHash: sha256(memory.content)
        }))
      )

      const ceo = store.createProjectMemory({ projectId: project.id, content: 'CEO 的明确交代', source: 'ceo' })
      expect(isApprovedRetroMemory(store, project.id, ceo)).toBe(false)
      expect(confirmedLessons(store, project.id, [...memories, ceo])).toHaveLength(2)

      const other = store.createProject({ name: '别的项目', category: '解压玩具' })
      expect(confirmedLessons(store, other.id, memories)).toEqual([])
      expect(memories.every((memory) => !isApprovedRetroMemory(store, other.id, memory))).toBe(true)
      // 即使内存对象被当成别的项目，来源复盘仍属于原项目 → 不能成为该项目经验
      expect(isApprovedRetroMemory(store, other.id, { ...memories[0], projectId: other.id })).toBe(false)
    })
  })

  it('hash 缺失/不匹配、无来源 ID、来源复盘缺失/未批准/跨项目、CEO 记忆都不进入 confirmedLessons，提示词标待确认', () => {
    withStore((store) => {
      const { project, retro, memories } = setupApprovedRetro(store)
      const target = memories[0]

      // hash 缺失
      store.db.prepare('UPDATE project_memory SET approved_content_hash = NULL WHERE id = ?').run(target.id)
      expectPending(store, project.id, store.getProjectMemory(target.id)!)

      // hash 不匹配（内容没变，但 hash 不是当前内容的 sha256）
      store.db
        .prepare('UPDATE project_memory SET approved_content_hash = ? WHERE id = ?')
        .run(sha256('另一个版本的内容'), target.id)
      expectPending(store, project.id, store.getProjectMemory(target.id)!)

      // 恢复 hash，确认基线有效
      store.db
        .prepare('UPDATE project_memory SET approved_content_hash = ? WHERE id = ?')
        .run(sha256(target.content), target.id)
      expect(isApprovedRetroMemory(store, project.id, store.getProjectMemory(target.id)!)).toBe(true)

      // 无来源 ID
      store.db.prepare('UPDATE project_memory SET source_retrospective_id = NULL WHERE id = ?').run(target.id)
      expectPending(store, project.id, store.getProjectMemory(target.id)!)
      store.db
        .prepare('UPDATE project_memory SET source_retrospective_id = ? WHERE id = ?')
        .run(retro.id, target.id)

      // 来源复盘不存在
      store.db
        .prepare('UPDATE project_memory SET source_retrospective_id = ? WHERE id = ?')
        .run('retro_missing', target.id)
      expectPending(store, project.id, store.getProjectMemory(target.id)!)
      store.db
        .prepare('UPDATE project_memory SET source_retrospective_id = ? WHERE id = ?')
        .run(retro.id, target.id)

      // 来源复盘未批准（pending / rejected）
      for (const status of ['pending', 'rejected']) {
        store.db.prepare('UPDATE retrospectives SET review_status = ? WHERE id = ?').run(status, retro.id)
        expectPending(store, project.id, store.getProjectMemory(target.id)!)
      }
      store.db.prepare("UPDATE retrospectives SET review_status = 'approved' WHERE id = ?").run(retro.id)
      expect(isApprovedRetroMemory(store, project.id, store.getProjectMemory(target.id)!)).toBe(true)

      // 来源复盘属于另一个项目（同项目的要求不满足）
      const other = store.createProject({ name: '另一个项目', category: '解压玩具' })
      const otherObjective = store.createObjective({
        projectId: other.id,
        title: '别的周期',
        cycleStart: '2026-11-01',
        cycleEnd: '2026-11-30',
        source: 'ceo'
      })
      const otherRetro = store.createRetrospective({
        objectiveId: otherObjective.id,
        projectId: other.id,
        report: { lessons: [target.content] } as unknown as RetroReport
      })
      approveRetroById(store, otherRetro.id)
      store.db
        .prepare('UPDATE project_memory SET source_retrospective_id = ? WHERE id = ?')
        .run(otherRetro.id, target.id)
      expectPending(store, project.id, store.getProjectMemory(target.id)!)
      store.db
        .prepare('UPDATE project_memory SET source_retrospective_id = ? WHERE id = ?')
        .run(retro.id, target.id)

      // CEO 记忆永远不算已批准复盘经验
      const ceo = store.createProjectMemory({ projectId: project.id, content: 'CEO 明确交代', source: 'ceo' })
      expect(isApprovedRetroMemory(store, project.id, ceo)).toBe(false)
      expect(
        confirmedLessons(store, project.id, store.listProjectMemory(project.id)).some(
          (lesson) => lesson.memory.id === ceo.id
        )
      ).toBe(false)
    })
  })

  it('提示词来源标签：CEO 交代、复盘经验、复盘记忆（待确认）；缺少验证上下文时 fail-closed', () => {
    withStore((store) => {
      const { retro, project, memories } = setupApprovedRetro(store)
      const ceo = store.createProjectMemory({
        projectId: project.id,
        content: '这个客户不用 AI 口播',
        source: 'ceo'
      })

      const entries = selectMemoryForPrompt(store.listProjectMemory(project.id))
      const verified = renderMemoryPromptSection(entries, { store })
      expect(promptLine(verified, ceo.content)).toContain('CEO 交代')
      for (const memory of memories) expect(promptLine(verified, memory.content)).toContain('复盘经验')
      expect(verified).not.toContain('复盘记忆（待确认）')

      // 不传 store、未盖章：retro 一律按待确认（安全默认），CEO 仍是 CEO 交代
      const unverified = renderMemoryPromptSection(entries)
      for (const memory of memories) {
        expect(promptLine(unverified, memory.content)).toContain('复盘记忆（待确认）')
      }
      expect(promptLine(unverified, ceo.content)).toContain('CEO 交代')
      expect(unverified).not.toContain('复盘经验')

      // withMemoryApproval 盖章后与传 store 现算逐字一致
      const stamped = renderMemoryPromptSection(selectMemoryForPrompt(withMemoryApproval(store, entries)))
      expect(stamped).toBe(verified)

      // 一条变为无效只改它自己的标签
      const invalid = memories[0]
      store.db
        .prepare('UPDATE project_memory SET approved_content_hash = ? WHERE id = ?')
        .run('0'.repeat(64), invalid.id)
      const mixed = renderMemoryPromptSection(
        selectMemoryForPrompt(store.listProjectMemory(project.id)),
        { store }
      )
      expect(promptLine(mixed, invalid.content)).toContain('复盘记忆（待确认）')
      const stillValid = memories.find((memory) => memory.id !== invalid.id)!
      expect(promptLine(mixed, stillValid.content)).toContain('复盘经验')
      expect(promptLine(mixed, ceo.content)).toContain('CEO 交代')
      expect(retro.reviewStatus).toBe('approved')
    })
  })
})

describe('编辑与显式重新确认（FIX-05.2）', () => {
  it('编辑清空 hash、写审计；重复 approve 复盘不恢复；显式确认后写新 hash 并重新可引用', () => {
    withStore((store) => {
      const { project, retro, memories } = setupApprovedRetro(store)
      const target = memories.find((memory) => memory.content === '开头三秒先给产品特写')!
      const originalHash = target.approvedContentHash!
      const editedContent = '开头三秒先给产品实拍特写'

      const edited = updateProjectMemoryContent(store, target.id, editedContent)
      expect(edited.content).toBe(editedContent)
      expect(edited.approvedContentHash).toBeNull()
      const editAudit = store.listAuditLogs(project.id, 50).find((log) => log.action === 'memory.update')!
      expect(editAudit).toBeTruthy()
      expect(JSON.parse(editAudit.beforeJson!)).toMatchObject({
        id: target.id,
        content: target.content,
        approvedContentHash: originalHash
      })
      expect(JSON.parse(editAudit.afterJson!)).toMatchObject({
        id: target.id,
        content: editedContent,
        approvedContentHash: null
      })
      expectPending(store, project.id, store.getProjectMemory(target.id)!)

      // 旧的已确认计划引用失效
      const oldLearning = {
        evidence: [{ memoryId: target.id, retrospectiveId: retro.id, contentHash: originalHash }],
        hypotheses: ['假设'],
        verificationPlan: '看下一轮完播率'
      }
      expect(() => assertPlanLearningCurrent(store, project.id, oldLearning)).toThrow('已修改或删除')

      // 重复 approve 同一复盘：幂等，不重建/恢复被编辑的记忆
      const reapplied = approveRetroById(store, retro.id, '再次确认复盘')
      expect(reapplied.reviewStatus).toBe('approved')
      expect(store.listProjectMemory(project.id)).toHaveLength(memories.length)
      expect(store.getProjectMemory(target.id)).toMatchObject({
        content: editedContent,
        approvedContentHash: null
      })
      expect(
        confirmedLessons(store, project.id, store.listProjectMemory(project.id)).some(
          (lesson) => lesson.memory.id === target.id
        )
      ).toBe(false)

      // 必须填写确认说明，失败时不得改变记忆
      expect(() => reconfirmProjectMemoryContent(store, target.id, { note: '   ' })).toThrow('确认说明')
      expect(store.getProjectMemory(target.id)!.approvedContentHash).toBeNull()

      const note = '已核对真人实拍版本，确认为新的批准版本'
      const reconfirmed = reconfirmProjectMemoryContent(store, target.id, { note })
      const newHash = sha256(editedContent)
      expect(newHash).not.toBe(originalHash)
      expect(reconfirmed.content).toBe(editedContent)
      expect(reconfirmed.approvedContentHash).toBe(newHash)

      const lessons = confirmedLessons(store, project.id, store.listProjectMemory(project.id))
      const cited = lessons.find((lesson) => lesson.memory.id === target.id)
      expect(cited?.memory.content).toBe(editedContent)
      expect(cited?.retrospectiveId).toBe(retro.id)
      expect(cited?.contentHash).toBe(newHash)
      expect(
        validatePlanLearning(
          { evidenceRefs: [target.id], hypotheses: ['新版本下一次仍用实拍'], verificationPlan: '下一轮完播率' },
          lessons
        )
      ).toMatchObject({ evidence: [{ memoryId: target.id, retrospectiveId: retro.id, contentHash: newHash }] })

      const rendered = renderMemoryPromptSection(
        selectMemoryForPrompt(store.listProjectMemory(project.id)),
        { store }
      )
      expect(promptLine(rendered, editedContent)).toContain('复盘经验')
      expect(promptLine(rendered, editedContent)).not.toContain('待确认')

      // 旧 hash 的计划仍不可用；新 hash 可通过当前性校验
      expect(() => assertPlanLearningCurrent(store, project.id, oldLearning)).toThrow('已修改或删除')
      const newLearning = {
        ...oldLearning,
        evidence: [{ memoryId: target.id, retrospectiveId: retro.id, contentHash: newHash }]
      }
      expect(() => assertPlanLearningCurrent(store, project.id, newLearning)).not.toThrow()

      // 审计：操作者、时间、说明、前后内容与 hash；原批准内容仍能从编辑审计回看
      const logs = store.listAuditLogs(project.id, 100)
      const reconfirmLog = logs.find((log) => log.action === 'memory.reconfirm')!
      expect(reconfirmLog).toBeTruthy()
      expect(reconfirmLog.eventType).toBe('project_memory_reconfirmed')
      expect(reconfirmLog.actor).toBe('user')
      expect(reconfirmLog.reason).toBe(note)
      expect(reconfirmLog.createdAt).toBeTruthy()
      expect(JSON.parse(reconfirmLog.beforeJson!)).toMatchObject({
        id: target.id,
        content: editedContent,
        approvedContentHash: null
      })
      expect(JSON.parse(reconfirmLog.afterJson!)).toMatchObject({
        id: target.id,
        content: editedContent,
        approvedContentHash: newHash
      })
      const metadata = JSON.parse(reconfirmLog.metadataJson!)
      expect(metadata).toMatchObject({
        memoryId: target.id,
        retrospectiveId: retro.id,
        note,
        confirmedBy: 'user',
        previousContent: editedContent,
        newContent: editedContent,
        previousApprovedContentHash: null,
        newApprovedContentHash: newHash
      })
      expect(Number.isNaN(Date.parse(metadata.confirmedAt))).toBe(false)
      expect(JSON.parse(editAudit.beforeJson!).content).toBe(target.content)
      const approvalLog = logs.find((log) => log.action === 'okr.retro_approved')!
      expect(JSON.parse(approvalLog.metadataJson!).evidence).toEqual(
        expect.arrayContaining([expect.objectContaining({ memoryId: target.id, contentHash: originalHash })])
      )

      // 再次确认已批准版本是幂等的，不重复写审计
      const auditCount = logs.length
      const idempotent = reconfirmProjectMemoryContent(store, target.id, { note: '重复提交' })
      expect(idempotent.approvedContentHash).toBe(newHash)
      expect(store.listAuditLogs(project.id, 100)).toHaveLength(auditCount)
    })
  })

  it('改回原文/改回已确认内容仍保持待确认，直到再次显式确认', () => {
    withStore((store) => {
      const { project, memories } = setupApprovedRetro(store)
      const target = memories.find((memory) => memory.content === '开头三秒先给产品特写')!
      const originalContent = target.content
      const originalHash = target.approvedContentHash!
      const editedContent = '开头三秒先给产品实拍特写'

      updateProjectMemoryContent(store, target.id, editedContent)
      reconfirmProjectMemoryContent(store, target.id, { note: '确认实拍版本' })

      // 改回复盘原文：hash 仍为 NULL，不静默恢复旧批准
      const reverted = updateProjectMemoryContent(store, target.id, originalContent)
      expect(reverted.content).toBe(originalContent)
      expect(reverted.approvedContentHash).toBeNull()
      expectPending(store, project.id, store.getProjectMemory(target.id)!)

      // 显式再次确认后才按当前内容的 sha256 写回
      const reconfirmed = reconfirmProjectMemoryContent(store, target.id, {
        note: '改回原文，重新确认原版'
      })
      expect(reconfirmed.approvedContentHash).toBe(originalHash)
      expect(
        confirmedLessons(store, project.id, store.listProjectMemory(project.id)).some(
          (lesson) => lesson.memory.id === target.id
        )
      ).toBe(true)
    })
  })

  it('重新确认只适用于来源复盘同项目且已批准的 retro 记忆；CEO/无来源/未批准/不存在均拒绝', () => {
    withStore((store) => {
      const { project, retro } = setupApprovedRetro(store)
      const ceo = store.createProjectMemory({ projectId: project.id, content: 'CEO 交代', source: 'ceo' })
      expect(() => reconfirmProjectMemoryContent(store, ceo.id, { note: '确认' })).toThrow(
        '只有关联了已批准复盘的 retro 记忆'
      )
      expect(() => reconfirmProjectMemoryContent(store, 'mem_missing', { note: '确认' })).toThrow(
        '项目记忆不存在'
      )

      const unlinked = store.createProjectMemory({
        projectId: project.id,
        content: '无来源的 retro 记忆',
        source: 'retro'
      })
      expect(() => reconfirmProjectMemoryContent(store, unlinked.id, { note: '确认' })).toThrow(
        '只有关联了已批准复盘的 retro 记忆'
      )

      const linked = store.listProjectMemory(project.id).find((memory) => memory.sourceRetrospectiveId === retro.id)!
      store.db.prepare("UPDATE retrospectives SET review_status = 'pending' WHERE id = ?").run(retro.id)
      expect(() => reconfirmProjectMemoryContent(store, linked.id, { note: '确认' })).toThrow(
        '来源复盘尚未批准'
      )
      expect(store.getProjectMemory(linked.id)!.approvedContentHash).toBe(linked.approvedContentHash)

      // 自定义操作者写入审计
      store.db.prepare("UPDATE retrospectives SET review_status = 'approved' WHERE id = ?").run(retro.id)
      updateProjectMemoryContent(store, linked.id, '人工修订版内容')
      const reconfirmed = reconfirmProjectMemoryContent(store, linked.id, { note: '主管确认', actor: 'ceo' })
      expect(reconfirmed.approvedContentHash).toBe(sha256('人工修订版内容'))
      expect(
        store.listAuditLogs(project.id, 100).find((log) => log.action === 'memory.reconfirm')?.actor
      ).toBe('ceo')
    })
  })
})

describe('v20 → v21 历史迁移回填', () => {
  const tempDirs: string[] = []
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  // 该用例用文件库把 schema 降回 v20 再重开，会把 v21 之后的全部迁移重跑一遍：单跑约 3.5s，
  // 全量并发下实测 11s+，默认 5s 超时会被负载抖动打穿。断言不变，只显式给出上限。
  it('只固定未编辑且与复盘原文一致的记忆；编辑/无审计/未批准/无来源/原文不符保持 NULL，之后可编辑与显式确认', { timeout: 30_000 }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-money-memory-approval-'))
    tempDirs.push(dir)
    const dbPath = join(dir, 'ade.sqlite')
    const untouchedContent = '未编辑且与复盘原文一致的经验'
    const editedContent = '被编辑后已改回原文的经验'
    const mismatchContent = '与复盘原文不一致的经验'
    const pendingContent = '来源复盘未批准的经验'
    const noSourceContent = '无来源的 retro 记忆'
    const missingRetroContent = '来源复盘不存在的经验'
    const ceoContent = 'CEO 交代的内容'
    let projectId = ''
    let approvedRetroId = ''
    let store = new AdeStore(dbPath, dir)
    try {
      const project = store.createProject({ name: '迁移项目', category: '解压玩具' })
      projectId = project.id
      const objective = store.createObjective({
        projectId: project.id,
        title: '旧版周期',
        cycleStart: '2026-11-01',
        cycleEnd: '2026-11-30',
        source: 'ceo'
      })
      const approved = store.createRetrospective({
        objectiveId: objective.id,
        projectId: project.id,
        report: {
          lessons: [untouchedContent, editedContent, '另一条未被写入记忆的经验']
        } as unknown as RetroReport
      })
      store.setRetrospectiveReview(approved.id, 'approved', '同意')
      approvedRetroId = approved.id
      const pending = store.createRetrospective({
        objectiveId: objective.id,
        projectId: project.id,
        report: { lessons: [pendingContent] } as unknown as RetroReport
      })

      // 直接造 v20 形态的旧记忆行（尚无 approved_content_hash 列 / 全为 NULL）
      const insert = store.db.prepare(
        `INSERT INTO project_memory (
           id, project_id, content, source, source_retrospective_id, created_at, approved_content_hash
         ) VALUES (?, ?, ?, ?, ?, ?, NULL)`
      )
      const at = '2026-12-01T00:00:00.000Z'
      insert.run('mem_untouched', project.id, untouchedContent, 'retro', approved.id, at)
      insert.run('mem_edited_back', project.id, editedContent, 'retro', approved.id, at)
      insert.run('mem_mismatch', project.id, mismatchContent, 'retro', approved.id, at)
      insert.run('mem_pending_retro', project.id, pendingContent, 'retro', pending.id, at)
      insert.run('mem_no_source', project.id, noSourceContent, 'retro', null, at)
      insert.run('mem_missing_retro', project.id, missingRetroContent, 'retro', 'retro_missing', at)
      insert.run('mem_ceo', project.id, ceoContent, 'ceo', null, at)

      // 编辑过的记忆曾改回原文：内容与 lesson 一致，但审计里留有 memory.update 记录
      store.recordAudit({
        projectId: project.id,
        actor: 'user',
        action: 'memory.update',
        eventType: 'project_memory_updated',
        decision: 'allowed',
        reason: '人工修改项目记忆',
        beforeJson: JSON.stringify({ id: 'mem_edited_back', content: editedContent, approvedContentHash: null }),
        afterJson: JSON.stringify({ id: 'mem_edited_back', content: '临时修改版', approvedContentHash: null })
      })
      store.recordAudit({
        projectId: project.id,
        actor: 'user',
        action: 'memory.update',
        eventType: 'project_memory_updated',
        decision: 'allowed',
        reason: '人工改回原文',
        beforeJson: JSON.stringify({ id: 'mem_edited_back', content: '临时修改版', approvedContentHash: null }),
        afterJson: JSON.stringify({ id: 'mem_edited_back', content: editedContent, approvedContentHash: null })
      })

      // 降回 v20：去掉 v21 增加的列并删掉 21 及之后的迁移记录
      store.db.exec('ALTER TABLE project_memory DROP COLUMN approved_content_hash')
      store.db.prepare('DELETE FROM schema_migrations WHERE version >= 21').run()
    } finally {
      store.close()
    }

    // 重新打开触发迁移回填
    store = new AdeStore(dbPath, dir)
    try {
      expect(store.getProjectMemory('mem_untouched')!.approvedContentHash).toBe(sha256(untouchedContent))
      expect(store.getProjectMemory('mem_edited_back')!.approvedContentHash).toBeNull()
      expect(store.getProjectMemory('mem_mismatch')!.approvedContentHash).toBeNull()
      expect(store.getProjectMemory('mem_pending_retro')!.approvedContentHash).toBeNull()
      expect(store.getProjectMemory('mem_no_source')!.approvedContentHash).toBeNull()
      expect(store.getProjectMemory('mem_missing_retro')!.approvedContentHash).toBeNull()
      expect(store.getProjectMemory('mem_ceo')!.approvedContentHash).toBeNull()

      const lessons = confirmedLessons(store, projectId, store.listProjectMemory(projectId))
      expect(lessons).toHaveLength(1)
      expect(lessons[0]).toMatchObject({
        memory: expect.objectContaining({ id: 'mem_untouched', content: untouchedContent }),
        retrospectiveId: approvedRetroId,
        contentHash: sha256(untouchedContent)
      })

      let rendered = renderMemoryPromptSection(
        selectMemoryForPrompt(store.listProjectMemory(projectId)),
        { store }
      )
      expect(promptLine(rendered, untouchedContent)).toContain('复盘经验')
      for (const content of [editedContent, mismatchContent, pendingContent, noSourceContent, missingRetroContent]) {
        expect(promptLine(rendered, content)).toContain('复盘记忆（待确认）')
      }
      expect(promptLine(rendered, ceoContent)).toContain('CEO 交代')

      // 迁移后当前 hash 不匹配的场景仍不可引用
      store.db
        .prepare('UPDATE project_memory SET approved_content_hash = ? WHERE id = ?')
        .run(sha256('迁移后被换掉的内容'), 'mem_mismatch')
      expectPending(store, projectId, store.getProjectMemory('mem_mismatch')!)

      // 迁移后编辑：hash 清空，原内容仍能在 memory.update 审计回看
      const newContent = '迁移后编辑的新版本经验'
      const edited = updateProjectMemoryContent(store, 'mem_untouched', newContent)
      expect(edited.approvedContentHash).toBeNull()
      expect(confirmedLessons(store, projectId, store.listProjectMemory(projectId))).toEqual([])
      const updateAudit = store.listAuditLogs(projectId, 100).find((log) => log.action === 'memory.update')!
      expect(JSON.parse(updateAudit.beforeJson!)).toMatchObject({
        id: 'mem_untouched',
        content: untouchedContent,
        approvedContentHash: sha256(untouchedContent)
      })

      // 显式重新确认后有新 hash 并可引用
      const reconfirmed = reconfirmProjectMemoryContent(store, 'mem_untouched', {
        note: '迁移后确认编辑的新版本'
      })
      expect(reconfirmed.approvedContentHash).toBe(sha256(newContent))
      const afterLessons = confirmedLessons(store, projectId, store.listProjectMemory(projectId))
      expect(afterLessons).toHaveLength(1)
      expect(afterLessons[0]).toMatchObject({
        memory: expect.objectContaining({ id: 'mem_untouched', content: newContent }),
        retrospectiveId: approvedRetroId,
        contentHash: sha256(newContent)
      })
      rendered = renderMemoryPromptSection(
        selectMemoryForPrompt(store.listProjectMemory(projectId)),
        { store }
      )
      expect(promptLine(rendered, newContent)).toContain('复盘经验')
    } finally {
      store.close()
    }
  })
})
