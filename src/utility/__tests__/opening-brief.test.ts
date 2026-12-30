import { afterEach, describe, expect, it } from 'vitest'
import type { PlanPreview } from '../../shared/contracts'
import { MANAGER_READ_TOOL_IDS } from '../../shared/manager-contracts'
import { projectConversationKey } from '../../shared/orchestrator-audience'
import {
  BRIEF_CEO_QUOTE_CHARS,
  BRIEF_END_LINE_FALLBACK,
  BRIEF_END_LINE_WITH_TOOLS,
  BRIEF_OBJECTIVE_MAX_LINES,
  BRIEF_PENDING_MAX_LINES,
  BRIEF_PLAN_MAX_LINES,
  BRIEF_REJECTED_MAX_LINES,
  BRIEF_TASK_MAX_LINES,
  BRIEF_TITLE_CHARS,
  BRIEF_TRUNCATED_NOTICE,
  OPENING_BRIEF_MAX_CHARS,
  buildOpeningBrief,
  openingBriefText,
  renderOpeningBrief,
  renderRelatedContextSection
} from '../bot/opening-brief'
import { collectRelatedContext } from '../search/context-query'
import { savePlanPreview } from '../db/plan-previews'
import { savePlanConfirmation } from '../db/analytics'
import { createMemberWorkTurn, finishMemberWorkTurn } from '../db/member-work-turns'
import { inviteTeamMember } from '../db/team-member-lifecycle'
import { ensureDefaultTeam, sendTeamMessage } from '../db/team-collaboration'
import { createBotMessage } from '../db/bot-messages'
import { AdeStore } from '../db/store'

// ==================== 开场简报（会话上下文注入规格 §6.7 → §11 L 组） ====================
//
// 本文件只测简报本体（buildOpeningBrief / renderOpeningBrief / renderRelatedContextSection）
// 与它在库上的取数、上限、受众口径；回合层三个入口的判定在 bot-turn / bot-manager-runtime /
// bot-manager-handoff 各自的文件里（L1、L4、L6、L7、L10、L11）。全部用内存库，不调模型。

const stores: AdeStore[] = []

afterEach(() => {
  for (const store of stores.splice(0).reverse()) {
    try {
      store.close()
    } catch {
      // 内存库关不上就关不上
    }
  }
})

function newStore(): AdeStore {
  const store = new AdeStore(':memory:')
  stores.push(store)
  return store
}

const NOW = '2026-12-26T10:00:00.000Z'

/** 各节都有数据的项目：目标、Sprint、已确认计划、待确认预览、带简报与评论的任务、待决、否决、CEO 原话 */
function seedFullProject(store: AdeStore): {
  projectId: string
  objectiveId: string
  sprintId: string
  confirmedToken: string
  pendingToken: string
  runningTaskId: string
  needsYouTaskId: string
  approvalId: string
  ceoMessageId: string
} {
  const project = store.createProject({
    name: '简报测试项目',
    category: '解压玩具',
    budgetDailyUsd: 50,
    budgetMonthlyUsd: 500
  })
  const projectId = project.id
  ensureDefaultTeam(store, projectId)
  const objective = store.createObjective({
    projectId,
    title: '把解压玩具做出三条挂车短片并跑通投放',
    cycleStart: '2026-12-01',
    cycleEnd: '2026-12-31',
    source: 'ceo',
    createdAt: NOW
  })
  const sprint = store.createSprint({
    projectId,
    name: 'Sprint 12-04',
    goal: '三条短片上线',
    startDate: '2026-12-04',
    endDate: '2026-12-18'
  })
  const runningTask = store.createTask({ projectId, taskType: 'general', agentRole: 'research', title: '竞品拆解' })
  const invited = inviteTeamMember(store, {
    projectId,
    displayName: '简报研究员',
    role: 'research',
    runtimeId: 'cli_codex'
  })
  store.updateTaskStatus(runningTask.id, 'running')
  store.updateTask({ taskId: runningTask.id, assignee: '简报研究员', assigneeMemberId: invited.memberId! })
  const turn = createMemberWorkTurn(store, {
    projectId,
    memberId: invited.memberId!,
    managerActionId: `brief-assign-${runningTask.id}`,
    kind: 'task',
    taskId: runningTask.id,
    title: '竞品拆解',
    instructionText: '拆三条竞品挂车短片'
  })
  finishMemberWorkTurn(store, turn.id, {
    status: 'succeeded',
    selfReport: {
      selfReport: {
        done: '三条竞品挂车短片已拆完，结论写进了拆解报告',
        remaining: null,
        issues: [],
        needsDecision: null,
        nextStep: null,
        outputs: [],
        truncated: false,
        outputsDropped: 0
      },
      status: 'provided'
    }
  })
  // 任务卡评论（team_messages 带 task_id、audience team）
  sendTeamMessage(store, {
    send: {
      projectId,
      clientRequestId: `comment-${runningTask.id}`,
      operationKind: 'message',
      text: '达人档期排到下周三了，先拍前两条',
      mode: 'discuss',
      taskId: runningTask.id
    }
  })
  const needsYouTask = store.createTask({ projectId, taskType: 'general', agentRole: 'research', title: '等你确认封面方案' })
  store.updateTaskStatus(needsYouTask.id, 'needs_you')
  const approval = store.createApproval({
    projectId,
    kind: 'publish_confirm',
    title: '待确认发布：猫咪捏捏乐挂车片 #1',
    payloadJson: '{}'
  })
  // 被否掉的审批是另一条（已裁决的历史记录，不属于「待审批明细」，team 回合也可见）
  const rejectedApproval = store.createApproval({
    projectId,
    kind: 'publish_confirm',
    title: '被否的发布：露骨压缩挂车片 #0',
    payloadJson: '{}'
  })
  const confirmedToken = 'plan-conf-token-1'
  savePlanConfirmation(store, confirmedToken, projectId, [runningTask.id])
  const pendingToken = 'plan-pending-token-2'
  const preview: PlanPreview = {
    previewToken: pendingToken,
    projectId,
    prompt: '做一个新计划',
    scope: {},
    summary: '追加两条印尼市场的对比短片',
    items: [],
    totalEstimatedCostUsd: 0,
    accountStageSnapshot: {},
    warnings: [],
    createdAt: NOW,
    okrDraft: null
  }
  savePlanPreview(store, { preview, now: new Date(NOW), ttlMs: 86_400_000 })
  // CEO 的否决：审批被否 + 验收被退回，各一条
  store.recordActivity({
    projectId,
    actor: 'user',
    action: 'approval.rejected',
    eventType: 'approval_rejected',
    decision: 'blocked',
    reason: '封面太乱，重做',
    metadata: { approvalId: rejectedApproval.id }
  })
  store.recordActivity({
    projectId,
    actor: 'user',
    action: 'task.review_rejected',
    eventType: 'task_review_rejected',
    decision: 'blocked',
    reason: '脚本与拆解结论对不上，退回重写',
    metadata: {},
    taskId: runningTask.id
  })
  // CEO 原话（项目聊天里的 user 行）
  const ceoMessage = createBotMessage(store, {
    projectId,
    role: 'user',
    kind: 'text',
    text: '日预算先压到 $80，封面你来定',
    generatedBy: null,
    createdAt: NOW,
    audience: 'team',
    conversationKey: projectConversationKey(projectId)
  })
  return {
    projectId,
    objectiveId: objective.id,
    sprintId: sprint.id,
    confirmedToken,
    pendingToken,
    runningTaskId: runningTask.id,
    needsYouTaskId: needsYouTask.id,
    approvalId: approval.id,
    ceoMessageId: ceoMessage.id
  }
}

describe('开场简报的取数与渲染（§6.7 → L2）', () => {
  it('L2 夹具有对应数据时每一节都出现并带记录 id；空项目时节省略，只剩末行', () => {
    const store = newStore()
    const seeded = seedFullProject(store)
    const brief = buildOpeningBrief(store, seeded.projectId, 'team', { now: NOW })

    const titles = brief.sections.map((section) => section.title)
    expect(titles).toEqual([
      '目标与周期',
      '计划状态',
      '进行中的任务',
      '等 CEO 决定的事',
      '最近被否决的做法',
      '预算',
      'CEO 最近的原话'
    ])
    const text = renderOpeningBrief({ ...brief, hasToolChannel: true })
    // 全文以【开场简报】开头
    expect(text.startsWith('【开场简报】')).toBe(true)
    // 各节标题
    for (const title of titles) expect(text).toContain(`【${title}】`)
    // 目标与周期：目标 id + Sprint id
    expect(text).toContain(`- 经营目标 ${seeded.objectiveId}：把解压玩具做出三条挂车短片并跑通投放`)
    expect(text).toContain(`- 当前 Sprint ${seeded.sprintId}`)
    // 计划状态：已确认 + 待确认，各带记录 id
    expect(text).toContain(`- 已确认的计划 ${seeded.confirmedToken}`)
    expect(text).toContain(`- 待确认的计划预览 ${seeded.pendingToken}`)
    expect(text).toContain('追加两条印尼市场的对比短片')
    // 进行中的任务：任务 id、执行人、最新简报一句、最新评论一句
    expect(text).toContain(`- [running] ${seeded.runningTaskId}「竞品拆解」执行人：简报研究员`)
    expect(text).toContain('最新简报：完成：三条竞品挂车短片已拆完')
    expect(text).toContain('最新评论（用户）：达人档期排到下周三了')
    // 等 CEO 决定：needs_you 的任务带指向；team 回合没有待审批明细（L8 的另一半在下面）
    expect(text).toContain(`- 任务等你处理 ${seeded.needsYouTaskId}「等你确认封面方案」`)
    expect(text).not.toContain(seeded.approvalId)
    // 最近被否决的做法：两条否决都在，理由与指向齐备（被否的审批 id 是历史记录，team 可见）
    expect(text).toContain('审批被否')
    expect(text).toContain('验收被退回')
    expect(text).toContain('封面太乱，重做')
    expect(text).toContain('脚本与拆解结论对不上')
    // 预算一行
    expect(text).toContain('【预算】')
    expect(text).toContain('今日 $0 / $50，本月 $0 / $500')
    // CEO 原话带消息 id
    expect(text).toContain(`CEO（${seeded.ceoMessageId}）：日预算先压到 $80`)
    // 有工具通道时的末行
    expect(text).toContain('细节用 ade_context_search、ade_context_read 查')

    // 空项目：除预算（上限与已花费总是有值）之外的节全部省略，只剩标题、预算与末行
    const emptyStore = newStore()
    const emptyProject = emptyStore.createProject({ name: '空项目', category: '玩具' })
    const emptyBrief = buildOpeningBrief(emptyStore, emptyProject.id, 'team', { now: NOW })
    expect(emptyBrief.sections.map((section) => section.title)).toEqual(['预算'])
    const emptyText = renderOpeningBrief({ ...emptyBrief, hasToolChannel: false })
    expect(emptyText.startsWith('【开场简报】')).toBe(true)
    for (const title of titles.filter((name) => name !== '预算')) {
      expect(emptyText).not.toContain(`【${title}】`)
    }
    // 没有工具通道时的末行指向只读查询：点的都是信封车道里模型真能提交的 reads
    expect(emptyText.endsWith(BRIEF_END_LINE_FALLBACK)).toBe(true)
    expect(emptyText).not.toContain('ade_context_search')
    for (const match of BRIEF_END_LINE_FALLBACK.matchAll(/([a-z_]+)/g)) {
      if (match[1] !== 'reads') expect(MANAGER_READ_TOOL_IDS).toContain(match[1])
    }
    // 兜底车道上取不到更早的聊天：末行照实说，不指一个用不上的工具
    expect(BRIEF_END_LINE_FALLBACK).toContain('更早的聊天这条车道查不了')
  })

  it('L2 CEO 原话最新的排在最前；标题与执行人截到一行放得下，后面的节不被一个长标题挤掉', () => {
    const store = newStore()
    const project = store.createProject({ name: '顺序项目', category: '解压玩具' })
    const projectId = project.id
    ensureDefaultTeam(store, projectId)
    for (const [index, text] of ['最早的原话', '居中的原话', '最新的原话'].entries()) {
      createBotMessage(store, {
        projectId,
        role: 'user',
        kind: 'text',
        text,
        generatedBy: null,
        createdAt: new Date(Date.parse(NOW) + index * 1000).toISOString(),
        audience: 'team',
        conversationKey: projectConversationKey(projectId)
      })
    }
    const sections = buildOpeningBrief(store, projectId, 'team', { now: NOW }).sections
    const quotes = sections.find((section) => section.title === 'CEO 最近的原话')!
    expect(quotes.lines.map((line) => line.slice(line.lastIndexOf('：') + 1))).toEqual([
      '最新的原话',
      '居中的原话',
      '最早的原话'
    ])

    // 300 字的标题出现在四个节里：都截到 BRIEF_TITLE_CHARS（省略号算在内）
    const longTitle = '长'.repeat(300)
    store.createObjective({
      projectId,
      title: longTitle,
      cycleStart: '2026-12-01',
      cycleEnd: '2026-12-31',
      source: 'ceo'
    })
    const running = store.createTask({ projectId, taskType: 'general', agentRole: 'research', title: longTitle })
    store.updateTaskStatus(running.id, 'running')
    const needsYou = store.createTask({ projectId, taskType: 'general', agentRole: 'research', title: longTitle })
    store.updateTaskStatus(needsYou.id, 'needs_you')
    store.createApproval({ projectId, kind: 'publish_confirm', title: longTitle, payloadJson: '{}' })

    const text = renderOpeningBrief(buildOpeningBrief(store, projectId, 'private', { now: NOW }))
    const clamped = `${'长'.repeat(BRIEF_TITLE_CHARS - 1)}…`
    for (const prefix of [`- [running] ${running.id}「`, `- 任务等你处理 ${needsYou.id}「`]) {
      expect(text).toContain(`${prefix}${clamped}`)
    }
    expect(text).toMatch(new RegExp(`- 经营目标 [a-z0-9_]+：${clamped}（2026-12-01`))
    expect(text).toMatch(new RegExp(`- 待审批 [a-z0-9_]+「${clamped}」（publish_confirm）`))
    // 没有哪一行带着没截断的标题
    for (const line of text.split('\n')) expect(line).not.toContain('长'.repeat(BRIEF_TITLE_CHARS))
  })
})

describe('开场简报的上限（§6.7 → L3）', () => {
  it('L3 各节行数与总量都不超上限，超出的截掉或截断', () => {
    const store = newStore()
    const project = store.createProject({
      name: '上限测试项目',
      category: '解压玩具',
      budgetDailyUsd: 50,
      budgetMonthlyUsd: 500
    })
    const projectId = project.id
    ensureDefaultTeam(store, projectId)

    // 目标节：目标 + Sprint 最多 2 行
    store.createObjective({
      projectId,
      title: '上限目标',
      cycleStart: '2026-12-01',
      cycleEnd: '2026-12-31',
      source: 'ceo'
    })
    store.createSprint({ projectId, name: 'S1', goal: 'G', startDate: '2026-12-04', endDate: '2026-12-18' })

    // 计划状态节最多 5 行：1 条已确认 + 6 条待确认预览 → 预览只带 4 条
    const runningTask = store.createTask({ projectId, taskType: 'general', agentRole: 'research', title: '占位任务' })
    savePlanConfirmation(store, 'plan-conf-cap', projectId, [runningTask.id])
    for (let i = 1; i <= 6; i++) {
      savePlanPreview(store, {
        preview: {
          previewToken: `plan-prev-cap-${i}`,
          projectId,
          prompt: 'p',
          scope: {},
          summary: `预览 ${i}`,
          items: [],
          totalEstimatedCostUsd: 0,
          accountStageSnapshot: {},
          warnings: [],
          createdAt: NOW,
          okrDraft: null
        },
        now: new Date(Date.parse(NOW) + i * 1000),
        // 不挤掉旧的 pending（supersede 关掉才能同时存在多条）
        supersedePending: false,
        ttlMs: 86_400_000
      })
    }

    // 任务节最多 10 行：种 14 个 running 任务
    for (let i = 1; i <= 14; i++) {
      const task = store.createTask({ projectId, taskType: 'general', agentRole: 'research', title: `任务-${i}` })
      store.updateTaskStatus(task.id, 'running')
    }

    // 等 CEO 决定节最多 5 行：6 个 needs_you 任务；待审批只在 private 回合列
    for (let i = 1; i <= 6; i++) {
      const task = store.createTask({ projectId, taskType: 'general', agentRole: 'research', title: `待决-${i}` })
      store.updateTaskStatus(task.id, 'needs_you')
    }
    for (let i = 1; i <= 3; i++) {
      store.createApproval({ projectId, kind: 'publish_confirm', title: `待审批-${i}`, payloadJson: '{}' })
    }

    // 否决节最多 3 行：5 条否决审计
    for (let i = 1; i <= 5; i++) {
      store.recordActivity({
        projectId,
        actor: 'user',
        action: 'task.review_rejected',
        eventType: 'task_review_rejected',
        decision: 'blocked',
        reason: `否决理由-${i}`,
        metadata: {}
      })
    }

    // CEO 原话：8 条，其中一条远超 200 字
    for (let i = 1; i <= 7; i++) {
      createBotMessage(store, {
        projectId,
        role: 'user',
        kind: 'text',
        text: `原话-${i}`,
        generatedBy: null,
        createdAt: new Date(Date.parse(NOW) + i * 1000).toISOString(),
        audience: 'team',
        conversationKey: projectConversationKey(projectId)
      })
    }
    createBotMessage(store, {
      projectId,
      role: 'user',
      kind: 'text',
      text: '长'.repeat(400),
      generatedBy: null,
      createdAt: NOW,
      audience: 'team',
      conversationKey: projectConversationKey(projectId)
    })

    const sections = buildOpeningBrief(store, projectId, 'team', { now: NOW }).sections
    const byTitle = new Map(sections.map((section) => [section.title, section.lines]))
    expect(byTitle.get('目标与周期')!.length).toBeLessThanOrEqual(BRIEF_OBJECTIVE_MAX_LINES)
    expect(byTitle.get('计划状态')!.length).toBeLessThanOrEqual(BRIEF_PLAN_MAX_LINES)
    expect(byTitle.get('计划状态')).toHaveLength(BRIEF_PLAN_MAX_LINES)
    expect(byTitle.get('进行中的任务')!.length).toBeLessThanOrEqual(BRIEF_TASK_MAX_LINES)
    expect(byTitle.get('进行中的任务')).toHaveLength(BRIEF_TASK_MAX_LINES)
    expect(byTitle.get('等 CEO 决定的事')!.length).toBeLessThanOrEqual(BRIEF_PENDING_MAX_LINES)
    expect(byTitle.get('等 CEO 决定的事')).toHaveLength(BRIEF_PENDING_MAX_LINES)
    expect(byTitle.get('最近被否决的做法')!.length).toBeLessThanOrEqual(BRIEF_REJECTED_MAX_LINES)
    expect(byTitle.get('最近被否决的做法')).toHaveLength(BRIEF_REJECTED_MAX_LINES)

    // CEO 原话：最多 5 条、每条不超 200 字、整节不超 1000 字符
    const quoteLines = byTitle.get('CEO 最近的原话')!
    expect(quoteLines.length).toBeLessThanOrEqual(5)
    for (const line of quoteLines) {
      const quotePart = line.slice(line.indexOf('：') + 1)
      const chars = [...quotePart].length
      expect(chars).toBeLessThanOrEqual(BRIEF_CEO_QUOTE_CHARS)
    }
    const quoteSectionChars = [...quoteLines.join('\n')].length
    expect(quoteSectionChars).toBeLessThanOrEqual(1_000)

    // 渲染后的全量不超 4,000 字符；超限时截到上限以内
    const text = renderOpeningBrief(buildOpeningBrief(store, projectId, 'team', { now: NOW }), {
      maxChars: OPENING_BRIEF_MAX_CHARS
    })
    expect([...text].length).toBeLessThanOrEqual(OPENING_BRIEF_MAX_CHARS)
    // 渲染层的截断真的生效：给一个极小的上限
    const clamped = renderOpeningBrief(buildOpeningBrief(store, projectId, 'team', { now: NOW }), { maxChars: 40 })
    expect([...clamped].length).toBeLessThanOrEqual(40)
  })

  it('L3 全量超过上限时从最后一行起整行少带：末行永远在、不截半行、留的是最新的 CEO 原话、加一句说明', () => {
    const store = newStore()
    const project = store.createProject({
      name: '超限项目',
      category: '解压玩具',
      budgetDailyUsd: 50,
      budgetMonthlyUsd: 500
    })
    const projectId = project.id
    ensureDefaultTeam(store, projectId)
    store.createObjective({
      projectId,
      title: '超限项目的目标',
      cycleStart: '2026-12-01',
      cycleEnd: '2026-12-31',
      source: 'ceo'
    })
    // 任务节：10 个 running 任务，各带一条工作简报与一条任务卡评论
    const invited = inviteTeamMember(store, {
      projectId,
      displayName: '超限研究员',
      role: 'research',
      runtimeId: 'cli_codex'
    })
    for (let i = 1; i <= 10; i += 1) {
      const task = store.createTask({
        projectId,
        taskType: 'general',
        agentRole: 'research',
        title: `超限任务-${i}`
      })
      store.updateTaskStatus(task.id, 'running')
      store.updateTask({ taskId: task.id, assignee: '超限研究员', assigneeMemberId: invited.memberId! })
      const turn = createMemberWorkTurn(store, {
        projectId,
        memberId: invited.memberId!,
        managerActionId: `overflow-assign-${i}`,
        kind: 'task',
        taskId: task.id,
        title: `超限任务-${i}`,
        instructionText: `做第 ${i} 件事`
      })
      finishMemberWorkTurn(store, turn.id, {
        status: 'succeeded',
        selfReport: {
          selfReport: {
            done: `第 ${i} 件事做完了，结论写进了报告，${'细节说明。'.repeat(12)}`,
            remaining: null,
            issues: [],
            needsDecision: null,
            nextStep: null,
            outputs: [],
            truncated: false,
            outputsDropped: 0
          },
          status: 'provided'
        }
      })
      sendTeamMessage(store, {
        send: {
          projectId,
          clientRequestId: `overflow-comment-${i}`,
          operationKind: 'message',
          text: `评论 ${i}：${'达人这边说档期紧。'.repeat(6)}`,
          mode: 'discuss',
          taskId: task.id
        }
      })
    }
    // 计划状态：1 条已确认 + 4 条待确认预览（摘要 80 字截满）
    savePlanConfirmation(store, 'overflow-conf', projectId, [])
    for (let i = 1; i <= 4; i += 1) {
      const preview: PlanPreview = {
        previewToken: `overflow-prev-${i}`,
        projectId,
        prompt: 'p',
        scope: {},
        summary: `预览 ${i}：${'把对标账号最近四周的爆款按题材归类。'.repeat(4)}`,
        items: [],
        totalEstimatedCostUsd: 0,
        accountStageSnapshot: {},
        warnings: [],
        createdAt: NOW,
        okrDraft: null
      }
      savePlanPreview(store, {
        preview,
        now: new Date(Date.parse(NOW) + i * 1000),
        supersedePending: false,
        ttlMs: 86_400_000
      })
    }
    // 否决：3 条
    for (let i = 1; i <= 3; i += 1) {
      store.recordActivity({
        projectId,
        actor: 'user',
        action: 'task.review_rejected',
        eventType: 'task_review_rejected',
        decision: 'blocked',
        reason: `超限项目的否决理由-${i}`,
        metadata: {}
      })
    }
    // CEO 原话：5 条，各 200 字，越靠后越新
    for (let i = 1; i <= 5; i += 1) {
      createBotMessage(store, {
        projectId,
        role: 'user',
        kind: 'text',
        text: `原话-${i}${'话'.repeat(196)}`,
        generatedBy: null,
        createdAt: new Date(Date.parse(NOW) + i * 1000).toISOString(),
        audience: 'team',
        conversationKey: projectConversationKey(projectId)
      })
    }

    const brief = buildOpeningBrief(store, projectId, 'team', { now: NOW })
    const untruncated = [
      '【开场简报】',
      ...brief.sections.flatMap((section) => [`【${section.title}】`, ...section.lines])
    ].join('\n')
    // 夹具本身超限，否则下面测不到少带
    expect([...untruncated].length + [...BRIEF_END_LINE_WITH_TOOLS].length + 1).toBeGreaterThan(
      OPENING_BRIEF_MAX_CHARS
    )
    const allQuotes = brief.sections.find((section) => section.title === 'CEO 最近的原话')!.lines
    expect(allQuotes.length).toBe(4) // 节内 1,000 字符上限先收掉第 5 条

    for (const hasToolChannel of [true, false]) {
      const text = renderOpeningBrief({ ...brief, hasToolChannel })
      const lines = text.split('\n')
      const endLine = hasToolChannel ? BRIEF_END_LINE_WITH_TOOLS : BRIEF_END_LINE_FALLBACK
      expect([...text].length).toBeLessThanOrEqual(OPENING_BRIEF_MAX_CHARS)
      // 末行永远在，说明紧挨在它前面
      expect(lines.at(-1)).toBe(endLine)
      expect(lines.at(-2)).toBe(BRIEF_TRUNCATED_NOTICE)
      // 只少带整行：带出来的每一行都是原简报里的整行、节标题、说明或末行
      const whole = new Set([
        '【开场简报】',
        BRIEF_TRUNCATED_NOTICE,
        endLine,
        ...brief.sections.flatMap((section) => [`【${section.title}】`, ...section.lines])
      ])
      for (const line of lines) expect(whole.has(line)).toBe(true)
      // 没有带光的节标题（标题后面至少跟着它的一行）
      for (const [index, line] of lines.entries()) {
        if (!/^【.+】$/.test(line) || line === '【开场简报】') continue
        expect(lines[index + 1]).toBeDefined()
        expect(/^【.+】$/.test(lines[index + 1]!) || lines[index + 1] === BRIEF_TRUNCATED_NOTICE).toBe(false)
      }
      // 节表自下而上去：只少带到 CEO 原话，前面的节都在
      for (const title of ['目标与周期', '计划状态', '进行中的任务', '等 CEO 决定的事', '最近被否决的做法', '预算']) {
        expect(lines).toContain(`【${title}】`)
      }
      expect(lines).toContain(brief.sections.find((section) => section.title === '预算')!.lines[0])
      // 留下的是最新的那几条（最新在前，从后面少带）
      const keptQuotes = lines.filter((line) => line.includes(' CEO（'))
      expect(keptQuotes.length).toBeGreaterThan(0)
      expect(keptQuotes.length).toBeLessThan(allQuotes.length)
      expect(keptQuotes).toEqual(allQuotes.slice(0, keptQuotes.length))
      expect(keptQuotes[0]).toContain('原话-5')
      // 没超限就不加说明
      expect(
        renderOpeningBrief({ sections: brief.sections.slice(0, 1), hasToolChannel })
      ).not.toContain(BRIEF_TRUNCATED_NOTICE)
    }
  })
})

describe('开场简报与相关记录的受众（§6.5/§6.7 → L8）', () => {
  it('L8 team 回合的简报不含待审批明细与 private/control 消息；control 回合带待审批明细、不带 private；private 回合都带；相关记录同口径', () => {
    const store = newStore()
    const project = store.createProject({
      name: '受众简报项目',
      category: '解压玩具',
      budgetDailyUsd: 50,
      budgetMonthlyUsd: 500
    })
    const projectId = project.id
    ensureDefaultTeam(store, projectId)
    store.createApproval({ projectId, kind: 'publish_confirm', title: 'APPROVAL-MARKER 待审批明细', payloadJson: '{}' })
    const needsYou = store.createTask({ projectId, taskType: 'general', agentRole: 'research', title: 'NEEDS-YOU-MARKER' })
    store.updateTaskStatus(needsYou.id, 'needs_you')
    createBotMessage(store, {
      projectId,
      role: 'user',
      kind: 'text',
      text: '公开的原话 TEAM-QUOTE-MARKER',
      generatedBy: null,
      createdAt: NOW,
      audience: 'team',
      conversationKey: projectConversationKey(projectId)
    })
    createBotMessage(store, {
      projectId,
      role: 'user',
      kind: 'text',
      text: '私密的原话 PRIVATE-QUOTE-MARKER',
      generatedBy: null,
      createdAt: NOW,
      audience: 'private',
      conversationKey: projectConversationKey(projectId)
    })

    createBotMessage(store, {
      projectId,
      role: 'user',
      kind: 'text',
      text: '控制线程的原话 CONTROL-QUOTE-MARKER',
      generatedBy: null,
      createdAt: NOW,
      audience: 'control',
      conversationKey: projectConversationKey(projectId)
    })

    // team 回合：待审批明细与 private/control 原话都不出现；needs_you（不算待审批明细）出现
    const teamText = openingBriefText(store, projectId, 'team', { hasToolChannel: true, now: NOW })!
    expect(teamText).toContain('NEEDS-YOU-MARKER')
    expect(teamText).not.toContain('APPROVAL-MARKER')
    expect(teamText).toContain('TEAM-QUOTE-MARKER')
    expect(teamText).not.toContain('PRIVATE-QUOTE-MARKER')
    expect(teamText).not.toContain('CONTROL-QUOTE-MARKER')

    // control 回合：待审批明细带（D-1 只挡 team）；team 与 control 的原话带，private 的不带
    const controlText = openingBriefText(store, projectId, 'control', { hasToolChannel: true, now: NOW })!
    expect(controlText).toContain('APPROVAL-MARKER')
    expect(controlText).toContain('TEAM-QUOTE-MARKER')
    expect(controlText).toContain('CONTROL-QUOTE-MARKER')
    expect(controlText).not.toContain('PRIVATE-QUOTE-MARKER')

    // private 回合：都带
    const privateText = openingBriefText(store, projectId, 'private', { hasToolChannel: true, now: NOW })!
    expect(privateText).toContain('APPROVAL-MARKER')
    expect(privateText).toContain('PRIVATE-QUOTE-MARKER')

    // 相关记录同口径（检索层自己的闸在 context-query.test.ts 钉过，这里钉简报的接线）：
    // 用一条 team 可读的群消息确认渲染层把种类、时间、记录 id 都写上
    sendTeamMessage(store, {
      send: {
        projectId,
        clientRequestId: 'l8-team',
        operationKind: 'message',
        text: '群里的公开记录 RELATED-TEAM-MARKER',
        mode: 'discuss'
      }
    })
    const teamRelated = renderRelatedContextSection(
      collectRelatedContext(store, {
        projectId,
        query: 'RELATED-TEAM-MARKER',
        audience: 'team'
      })
    )
    expect(teamRelated).not.toBeNull()
    expect(teamRelated).toContain('【相关记录（检索所得，不是全部）】')
    expect(teamRelated).toContain('RELATED-TEAM-MARKER')
    // 每条带种类、时间、记录 id
    expect(teamRelated).toMatch(/- 群消息 [a-z0-9_]+（\d{4}-\d{2}-\d{2}T/)

    // 相关记录的受众闸（M31 针这里）：team 回合查不到 private 消息，private 回合查得到
    const teamPrivateHit = collectRelatedContext(store, {
      projectId,
      query: 'PRIVATE-QUOTE-MARKER',
      audience: 'team'
    })
    expect(teamPrivateHit.items).toHaveLength(0)
    const privateHit = collectRelatedContext(store, {
      projectId,
      query: 'PRIVATE-QUOTE-MARKER',
      audience: 'private'
    })
    expect(privateHit.items).toHaveLength(1)
    // control 消息同理：team 查不到，control 查得到
    expect(
      collectRelatedContext(store, { projectId, query: 'CONTROL-QUOTE-MARKER', audience: 'team' }).items
    ).toHaveLength(0)
    expect(
      collectRelatedContext(store, { projectId, query: 'CONTROL-QUOTE-MARKER', audience: 'control' }).items
    ).toHaveLength(1)

    // 渲染层：相关记录空时不给空标题
    expect(
      renderRelatedContextSection({ matched: 'none', items: [], totalChars: 0, truncated: false })
    ).toBeNull()
  })
})
