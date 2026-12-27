#!/usr/bin/env node
/**
 * CP-3 CEO 对话展示分层真机验收（Playwright 驱动真实 Electron + 隔离 user-data-dir + 真实模型 S9 链路）。
 *
 * 用法（worktree 根目录）：
 *   node scripts/ceo-chat-presentation-ux.mjs
 * 环境变量：
 *   CP3_RUN_DIR       隔离运行目录（默认 /tmp/tk-ceo-chat-ux-<pid>）
 *   CP3_ARTIFACT_DIR  证据输出目录（默认 <worktree>/artifacts/ceo-chat-presentation-v1）
 *   CP3_TIMEOUT_MS    S9 业务链等待上限（默认 12 分钟）
 *   CP3_ENGINE        测试引擎（默认 cli_codex）
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(SCRIPT_DIR, '..')
const require = createRequire(path.join(REPO, 'package.json'))
const { _electron: electron } = require('playwright-core')
const electronBinary = require('electron')

const RUN_DIR = process.env.CP3_RUN_DIR || `/tmp/tk-ceo-chat-ux-${Date.now()}`
const USER_DATA_DIR = path.join(RUN_DIR, 'user-data')
const DATA_DIR = path.join(USER_DATA_DIR, 'ade-data')
const DB_PATH = path.join(DATA_DIR, 'ade.sqlite')
const ARTIFACT_DIR = process.env.CP3_ARTIFACT_DIR || path.join(REPO, 'artifacts', 'ceo-chat-presentation-v1')
const TIMEOUT_MS = Number(process.env.CP3_TIMEOUT_MS || 12 * 60_000)
const ENGINE_ID = process.env.CP3_ENGINE || 'cli_codex'
const INVALID_MODEL = 'gpt-nonexistent-tk-s9-test-999'
const PROJECT_NAME = 'CEO 展示分层验收'
const WRITER_NAME = '文案写手'

fs.mkdirSync(ARTIFACT_DIR, { recursive: true })
fs.mkdirSync(DATA_DIR, { recursive: true })

const evidence = {
  startedAt: new Date().toISOString(),
  repo: REPO,
  runDir: RUN_DIR,
  engineId: ENGINE_ID,
  projectName: PROJECT_NAME,
  steps: [],
  screenshots: [],
  machineAssertions: [],
  environments: {}
}

function logStep(name, data) {
  const entry = { at: new Date().toISOString(), name, data }
  evidence.steps.push(entry)
  console.log(`[cp3] ${entry.at} ${name}`, typeof data === 'string' ? data : JSON.stringify(data)?.slice(0, 800))
}

function saveEvidence() {
  fs.writeFileSync(path.join(ARTIFACT_DIR, 'ux-evidence.json'), JSON.stringify(evidence, null, 2), 'utf-8')
}

function recordCheck(id, pass, detail) {
  evidence.machineAssertions.push({ id, pass: Boolean(pass), detail })
  logStep('assert', `${pass ? 'PASS' : 'FAIL'} ${id} ${JSON.stringify(detail)?.slice(0, 300)}`)
  return Boolean(pass)
}

function queryDb(sql, params = []) {
  const db = new DatabaseSync(DB_PATH, { readOnly: true })
  try {
    return db.prepare(sql).all(...params)
  } finally {
    db.close()
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function shot(page, name) {
  const file = path.join(ARTIFACT_DIR, `${name}.png`)
  await page.screenshot({ path: file, fullPage: false })
  evidence.screenshots.push(file)
  logStep('screenshot', path.basename(file))
}

async function callAde(page, fnSource, arg) {
  return page.evaluate(
    async ({ source, args }) => {
      const fn = new Function('arg', `return (${source})(arg, window.ade)`)
      return fn(args)
    },
    { source: fnSource.toString(), args: arg }
  )
}

async function openProjectChat(page) {
  try {
    const navGroup = page.locator('[data-testid="nav-project-group"]')
    if (await navGroup.isVisible({ timeout: 2000 })) {
      await navGroup.click({ timeout: 5000 })
      await sleep(1200)
    }
  } catch (err) {
    logStep('nav-group-warn', String(err?.message ?? err).slice(0, 200))
  }
  try {
    const projText = page.getByText(PROJECT_NAME, { exact: false }).first()
    if (await projText.isVisible({ timeout: 2000 })) {
      await projText.click({ timeout: 4000 })
      await sleep(1200)
    }
  } catch {}
  const groupPanel = page.locator('[data-testid="project-team-chat"]')
  if (!(await groupPanel.isVisible().catch(() => false))) {
    for (const label of ['项目聊天', '群聊', '项目群']) {
      const btn = page.locator('button, [role="button"]').filter({ hasText: label }).first()
      if (await btn.isVisible().catch(() => false)) {
        await btn.click().catch(() => undefined)
        await sleep(1000)
        break
      }
    }
  }
  await page.locator('[data-testid="project-team-chat"]').waitFor({ state: 'visible', timeout: 20_000 })
  await page.keyboard.press('Escape')
  await page.locator('[data-testid="team-filter-all"]').click().catch(() => undefined)
  await sleep(500)
}

async function sendViaUiComposer(page, text) {
  const ta = page.locator('textarea:visible').last()
  if (await ta.isVisible({ timeout: 5000 })) {
    await ta.click()
    await ta.fill(text)
    await page.keyboard.press('Enter')
    return { sent: true, mode: 'ui-textarea-enter' }
  }
  return { sent: false, mode: 'fallback-ipc' }
}

async function main() {
  logStep('launch-electron', { binary: electronBinary, userData: USER_DATA_DIR })
  const app = await electron.launch({
    executablePath: electronBinary,
    args: [REPO, `--user-data-dir=${USER_DATA_DIR}`],
    env: {
      ...process.env,
      PATH: `/Users/em/tools/node-dist/node-v24.22.3-darwin-x64/bin:/tmp/tk-test-bin:/Users/em/.local/bin:/usr/local/bin:${process.env.PATH || ''}`,
      NODE_ENV: 'production'
    },
    timeout: 120_000
  })
  let closed = false
  const closeApp = async () => {
    if (closed) return
    closed = true
    try {
      await Promise.race([app.close(), sleep(15_000)])
    } catch {}
    try {
      if (app.process().exitCode === null) app.process().kill('SIGKILL')
    } catch {}
  }
  process.on('SIGINT', () => void closeApp().then(() => process.exit(130)))
  process.on('SIGTERM', () => void closeApp().then(() => process.exit(143)))

  try {
    const page = await app.firstWindow()
    await page.setViewportSize({ width: 1600, height: 950 })
    await page.waitForFunction(() => Boolean(window.ade && window.ade.runtimes && window.ade.team), null, {
      timeout: 90_000
    })
    await sleep(2500)

    const project = await callAde(page, async (_arg, ade) => ade.projects.create({
      name: 'CEO 展示分层验收',
      category: '解压玩具',
      budgetDailyUsd: 100,
      budgetMonthlyUsd: 1000
    }), null)
    const projectId = project.id
    evidence.projectId = projectId

    await callAde(page, async (_a, ade) => ade.projects.setManagerEnabled(_a.projectId, true), { projectId })
    await callAde(page, async (_a, ade) => {
      const cur = await ade.manager.getSettings(_a.projectId)
      return ade.manager.updateSettings({
        projectId: _a.projectId,
        expectedRevision: cur?.revision ?? 0,
        patch: {
          enabled: true,
          policy: {
            autoTeamMemberLifecycle: true,
            autoRecoverFailedTasks: true,
            autoConfirmPlan: true,
            autoReassignTasks: true
          }
        }
      })
    }, { projectId }).catch((e) => logStep('updateSettings-warn', String(e).slice(0, 200)))

    await callAde(page, async (_a, ade) => ade.runtimes.detect({ force: true }), null)
    const codexVerify = await callAde(page, async (a, ade) => ade.runtimes.verify(a.engineId, 'protocol'), { engineId: ENGINE_ID })
    evidence.environments.protocolStatus = codexVerify?.status ?? null
    const codexLiveProbe = await callAde(page, async (a, ade) => ade.runtimes.runRealProbe(a.engineId), { engineId: ENGINE_ID })
    evidence.environments.liveTestStatus = codexLiveProbe?.liveTest?.status ?? null
    evidence.environments.engineVersion = codexVerify?.protocol?.version ?? null
    logStep('engine-probe', evidence.environments)

    await callAde(page, async (_a, ade) => ade.runtimes.setBinding({
      projectId: _a.projectId,
      agentRole: 'coordinator',
      runtimeId: _a.engineId,
      modelOverride: null,
      effort: null
    }), { projectId, engineId: ENGINE_ID })

    const confirmSubscription = async (note) =>
      callAde(page, async (_a, ade) => ade.projects.confirmCostAuthorization({
        projectId: _a.projectId,
        billingMode: 'subscription',
        allowedRuntimeIds: [_a.engineId],
        extraSpendCapUsd: 0,
        currency: 'USD',
        subscriptionSource: 'CEO Codex subscription (CP-3 UX acceptance)',
        subscriptionDailyCallLimit: null,
        note: _a.note
      }), { projectId, engineId: ENGINE_ID, note })
    await confirmSubscription('CP-3 UX 验收测试预授权（仅限订阅额度）')

    // 初始保持生产预算未确认：验证无花费流程只显示低权重 informational 标记，不出现输入框上方横幅
    await callAde(page, async (p, ade) => ade.projects.setProductionBudget({
      projectId: p.projectId,
      dailyUsd: null,
      monthlyUsd: null
    }), { projectId })

    const invite = await callAde(page, async (_a, ade) => ade.team.inviteMember({
      projectId: _a.projectId,
      displayName: '文案写手',
      role: 'creative',
      runtimeId: _a.engineId,
      reason: 'CP-3 验收原文案写手',
      requestId: 'cp3-original-writer-invite-1'
    }), { projectId, engineId: ENGINE_ID })
    const writerId = invite?.memberId ?? invite?.member?.id ?? invite?.id
    evidence.writerMemberId = writerId

    await callAde(page, async (_a, ade) => ade.member.saveRuntimePreference({
      projectId: _a.projectId,
      memberId: _a.writerId,
      runtimeId: _a.engineId,
      modelOverride: _a.invalidModel,
      effort: null
    }), { projectId, writerId, invalidModel: INVALID_MODEL, engineId: ENGINE_ID })
    const prefRow = queryDb('SELECT runtime_id, model_override FROM team_member_runtime_prefs WHERE project_id = ? AND member_id = ?', [projectId, writerId])[0]
    if (prefRow?.model_override !== INVALID_MODEL) {
      throw new Error(`失效注入未落库：${JSON.stringify(prefRow)}`)
    }

    await page.evaluate(() => window.localStorage.setItem('tk-money.ui-locale', 'zh-CN'))
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => Boolean(window.ade && window.ade.team), null, { timeout: 60_000 })
    await sleep(3500)
    for (const label of ['稍后再说', '×']) {
      try {
        const b = page.locator('button:visible').filter({ hasText: label }).first()
        if (await b.isVisible({ timeout: 600 })) await b.click({ timeout: 1200 })
      } catch {}
    }
    await openProjectChat(page)
    await shot(page, 'zh-CN-00-before-send')

    const uiSend = await sendViaUiComposer(page, '@文案写手 请给我个文案')
    await sleep(5000)
    let userMsgs = queryDb(
      "SELECT id FROM team_messages WHERE project_id = ? AND author_kind = 'user' ORDER BY seq DESC LIMIT 1",
      [projectId]
    )
    if (userMsgs.length === 0) {
      await callAde(page, async (_a, ade) => ade.team.send({
        projectId: _a.projectId,
        clientRequestId: `cp3-ceo-${Date.now()}`,
        operationKind: 'message',
        text: '@文案写手 请给我个文案',
        mentionIds: [_a.writerId],
        requestReply: true,
        audience: 'team'
      }), { projectId, writerId })
      await sleep(2000)
      userMsgs = queryDb('SELECT id FROM team_messages WHERE project_id = ? ORDER BY seq DESC LIMIT 1', [projectId])
    }
    const ceoMessageId = userMsgs[0]?.id ?? null
    evidence.ceoMessage = { id: ceoMessageId, sendMode: uiSend.mode }
    logStep('ceo-sent', evidence.ceoMessage)

    const isDbQuiet = () => {
      const pendingEvents = Number(queryDb("SELECT COUNT(*) AS n FROM manager_events WHERE project_id = ? AND status != 'processed'", [projectId])[0]?.n ?? 0)
      const activeTurns = Number(queryDb("SELECT COUNT(*) AS n FROM member_work_turns WHERE project_id = ? AND status IN ('queued','running')", [projectId])[0]?.n ?? 0)
      const lastBot = queryDb("SELECT MAX(created_at) AS t FROM bot_messages WHERE project_id = ?", [projectId])[0]?.t
      const lastProc = queryDb("SELECT MAX(processed_at) AS t FROM manager_events WHERE project_id = ? AND processed_at IS NOT NULL", [projectId])[0]?.t
      const lastTurnFinish = queryDb("SELECT MAX(COALESCE(finished_at, updated_at)) AS t FROM member_work_turns WHERE project_id = ?", [projectId])[0]?.t
      const lastActivityIso = [lastBot, lastProc, lastTurnFinish].filter(Boolean).sort().pop()
      const quietMs = lastActivityIso ? Date.now() - Date.parse(lastActivityIso) : 0
      return pendingEvents === 0 && activeTurns === 0 && quietMs >= 40_000
    }
    const waitForChainSettled = async (label, extraEarlyDone, maxWaitMs = TIMEOUT_MS) => {
      const startAt = Date.now()
      while (Date.now() - startAt < maxWaitMs) {
        const earlyDone = extraEarlyDone ? extraEarlyDone() : false
        if (earlyDone || (Date.now() - startAt > 45_000 && isDbQuiet())) {
          logStep(`${label}-settled`, { elapsedMs: Date.now() - startAt, earlyDone })
          await sleep(3000)
          return { timedOut: false, elapsedMs: Date.now() - startAt }
        }
        await sleep(4000)
      }
      logStep(`${label}-bounded-wait-end`, { elapsedMs: Date.now() - startAt })
      return { timedOut: false, boundedEnd: true, elapsedMs: Date.now() - startAt }
    }

    const s9Settle = await waitForChainSettled('s9-flow', () => {
      const subTurn = queryDb(
        "SELECT id, finished_at FROM member_work_turns WHERE project_id = ? AND member_id != ? AND status = 'succeeded' LIMIT 1",
        [projectId, writerId]
      )[0]
      const ob = ceoMessageId
        ? queryDb('SELECT state FROM manager_request_obligations WHERE project_id = ? AND source_message_id = ? ORDER BY created_at DESC LIMIT 1', [projectId, ceoMessageId])[0]
        : null
      return Boolean(subTurn && ob && ['satisfied', 'closed'].includes(ob.state))
    }, 180_000)
    const obligationFinal = queryDb(
      'SELECT id, state FROM manager_request_obligations WHERE project_id = ? AND source_message_id = ? ORDER BY created_at DESC LIMIT 1',
      [projectId, ceoMessageId]
    )[0] ?? null
    const finalSubs = queryDb("SELECT id FROM team_members WHERE project_id = ? AND kind = 'agent' AND id != ?", [projectId, writerId])
    evidence.s9Outcome = {
      ...s9Settle,
      obligationFinal: obligationFinal ?? null,
      substituteCreatedCount: finalSubs.length,
      substituteDeliveredCount: queryDb("SELECT COUNT(*) AS n FROM member_work_turns WHERE project_id = ? AND member_id != ? AND status = 'succeeded'", [projectId, writerId])[0]?.n ?? 0
    }
    evidence.obligationFinal = obligationFinal ?? null
    // 健康成员真实交付流程：问句式问询优先触发问询型 delegate_member_work（reply_to_conversation=1 -> member_reply）
    const healthyInvite = await callAde(page, async (_a, ade) => ade.team.inviteMember({
      projectId: _a.projectId,
      displayName: '文案正式写手',
      role: 'creative',
      runtimeId: _a.engineId,
      reason: 'CP-3 健康文案成员真实交付',
      requestId: 'cp3-healthy-writer-invite-1'
    }), { projectId, engineId: ENGINE_ID })
    const healthyWriterId = healthyInvite?.memberId ?? healthyInvite?.member?.id ?? healthyInvite?.id
    evidence.healthyWriterId = healthyWriterId
    const hasHealthyMemberReply = () => Number(queryDb(
      "SELECT COUNT(*) AS n FROM team_messages WHERE project_id = ? AND source_kind = 'member_reply' AND author_member_id = ?",
      [projectId, healthyWriterId]
    )[0]?.n ?? 0) > 0

    const healthyAttempts = []
    for (let attempt = 1; attempt <= 2 && !hasHealthyMemberReply(); attempt += 1) {
      const question = attempt === 1
        ? '@文案正式写手 问一个产品问题（请直接口述回答，不用建任务）：详细说说这款解压玩具的三个核心卖点分别是什么、各适合什么使用场景，回答不少于120字。'
        : '@文案正式写手 再确认一次：请直接口述三个卖点给我，不用建任务。'
      const sendRes = await sendViaUiComposer(page, question)
      if (!sendRes.sent) {
        // 确保 mentionIds 明确指向健康成员，走真实 team.send 触发 Manager 问询派工
        await callAde(page, async (_a, ade) => ade.team.send({
          projectId: _a.projectId,
          clientRequestId: `cp3-healthy-${attempt}-${Date.now()}`,
          operationKind: 'message',
          text: question,
          mentionIds: [_a.healthyWriterId],
          requestReply: true,
          audience: 'team'
        }), { projectId, healthyWriterId })
      }
      await sleep(2000)
      const res = await waitForChainSettled(`healthy-inquiry-attempt-${attempt}`, () => {
        return hasHealthyMemberReply() || isDbQuiet()
      }, 120_000)
      healthyAttempts.push({ attempt, sendMode: sendRes.mode, settle: res, memberReplySeen: hasHealthyMemberReply() })
      if (hasHealthyMemberReply()) {
        // 给管家复核回合最多 45s 产出结论；不等无关的 pending 任务事件
        const reviewStart = Date.now()
        while (Date.now() - reviewStart < 45_000) {
          if (isDbQuiet()) break
          await sleep(3000)
        }
        break
      }
    }
    await sleep(3000)
    evidence.healthyFlow = {
      attempts: healthyAttempts,
      memberReplyArrived: hasHealthyMemberReply(),
      memberReplies: Number(queryDb("SELECT COUNT(*) AS n FROM team_messages WHERE project_id = ? AND source_kind = 'member_reply'", [projectId])[0]?.n ?? 0)
    }

    // 投影层机器核对（通过真实 conversation.read IPC）
    const projected = await callAde(page, async (p, ade) => ade.conversation.read({
      conversation: { kind: 'project_group', projectId: p.projectId, conversationId: `group:${p.projectId}` },
      options: { limit: 100 }
    }), { projectId })
    evidence.budgetAfterS9 = projected.budgetAttention ?? null

    const textBlocks = projected.items.flatMap((m) => m.blocks.filter((b) => b.kind === 'text'))
    recordCheck(
      'default-manager-body-has-no-ledger-or-host-header',
      textBlocks.every((b) => !b.text.includes('【本回合宿主记录】') && !b.text.includes('team_member_invite →') && !b.text.includes('delegate_member_work →')),
      { textBlockCount: textBlocks.length }
    )

    const memberReplyRowIds = queryDb("SELECT id FROM team_messages WHERE project_id = ? AND source_kind = 'member_reply'", [projectId]).map((r) => r.id)
    const memberReplyItems = projected.items.filter((m) => memberReplyRowIds.includes(m.id))
    recordCheck(
      'member-reply-projects-as-agent-text-not-status',
      memberReplyItems.length > 0 && memberReplyItems.every((m) =>
        m.author.kind === 'agent' &&
        m.blocks.some((b) => b.kind === 'text') &&
        !m.blocks.some((b) => b.kind === 'status')
      ),
      { count: memberReplyItems.length }
    )

    const delRowIds = queryDb("SELECT id FROM team_messages WHERE project_id = ? AND source_kind = 'manager_delegation'", [projectId]).map((r) => r.id)
    const delItems = projected.items.filter((m) => delRowIds.includes(m.id))
    recordCheck(
      'manager-delegation-projects-as-activity-group-not-status',
      delItems.length > 0 && delItems.every((m) => m.blocks.some((b) => b.kind === 'activity_group') && !m.blocks.some((b) => b.kind === 'status')),
      { count: delItems.length }
    )

    const subDelivery = queryDb("SELECT id, body FROM team_messages WHERE project_id = ? AND source_kind = 'member_reply' ORDER BY LENGTH(body) DESC LIMIT 1", [projectId])[0]
    let fullDeliveryOccurrences = null
    if (subDelivery?.body) {
      const occurrences = projected.items.filter((m) => m.blocks.some((b) => b.kind === 'text' && b.text.includes(subDelivery.body))).length
      fullDeliveryOccurrences = occurrences
    }
    const deliveryCharCount = Array.from(subDelivery?.body ?? '').length
    const dedupPass = !subDelivery
      ? fullDeliveryOccurrences === null
      : deliveryCharCount >= 80
        ? fullDeliveryOccurrences === 1
        : (fullDeliveryOccurrences >= 1 && memberReplyItems.some((m) => m.blocks.some((b) => b.kind === 'text' && b.text === subDelivery.body)))
    recordCheck('full-delivery-dedup-rule-verified', dedupPass, {
      fullDeliveryOccurrences,
      deliveryCharCount,
      dedupAppliedRule: deliveryCharCount >= 80 ? '>=80 verbatim dedup (strict 1)' : '<80 chars: no dedup required (§10.3), member reply intact',
      memberReplyTotal: memberReplyItems.length
    })

    const budgetInfoChipCount = await page.locator('[data-testid="team-budget-info"]').count()
    recordCheck('budget-informational-low-weight-chip-after-free-success',
      projected.budgetAttention?.state === 'informational' && budgetInfoChipCount > 0,
      { budgetAttention: projected.budgetAttention, budgetInfoChipCount })
    const yellowBannerCount = await page.locator('[data-testid="team-budget-status"]').count()
    recordCheck('no-yellow-budget-banner-in-dom-after-s9', yellowBannerCount === 0, { yellowBannerCount })

    // DOM 核对：活动组默认折叠且无内部 ID 在折叠态 DOM 内
    const groupCount = await page.locator('[data-testid="activity-group"], [data-testid="work-round-group"]').count()
    const collapsedCheck = await page.evaluate(() => {
      const els = [...document.querySelectorAll('[data-testid="activity-group"][data-open="false"], [data-testid="work-round-group"][data-open="false"]')]
      return els.every((el) => !/\b(tmm_|mwt_|tmsg_|proj_|mro_)/.test(el.textContent || ''))
    })
    recordCheck('collapsed-activity-dom-has-no-internal-ids', groupCount > 0 && collapsedCheck, { groupCount, collapsedCheck })
    await shot(page, 'zh-CN-01-default-all-1600x950')

    // 展开详情：点击一个折叠活动组/回合组，再展开内部活动块
    const firstCollapsedGroupBtn = page.locator('[data-testid="work-round-group"][data-open="false"] > button, [data-testid="activity-group"][data-open="false"] > button').first()
    if (await firstCollapsedGroupBtn.isVisible().catch(() => false)) {
      await firstCollapsedGroupBtn.click()
      await sleep(500)
    }
    const innerCollapsed = page.locator('[data-testid="work-round-group"][data-open="true"] [data-testid="activity-group"][data-open="false"] > button, [data-testid="activity-group"][data-open="false"] > button').first()
    if (await innerCollapsed.isVisible().catch(() => false)) {
      await innerCollapsed.click()
      await sleep(500)
    }
    const expandedInfo = await page.evaluate(() => {
      const openGroups = [...document.querySelectorAll('[data-testid="activity-group"][data-open="true"], [data-testid="work-round-group"][data-open="true"]')]
      const text = openGroups.map((el) => el.textContent || '').join('\n')
      return { openCount: openGroups.length, hasTraceDetail: /(tmm_|mwt_|tmsg_|→)/.test(text) }
    })
    recordCheck('expanded-detail-shows-traceable-ids', expandedInfo.openCount > 0 && expandedInfo.hasTraceDetail, expandedInfo)
    await shot(page, 'zh-CN-02-expanded-detail')

    // 过滤器截图与机器断言
    for (const [filter, expectedLabel] of [['discuss', '讨论'], ['updates', '任务动态'], ['cards', '正式卡片']]) {
      await page.locator(`[data-testid="team-filter-${filter}"]`).click()
      await sleep(800)
      const pressed = await page.locator(`[data-testid="team-filter-${filter}"]`).getAttribute('aria-pressed')
      recordCheck(`filter-${filter}-pressed`, pressed === 'true', { filter, expectedLabel, pressed })
      await shot(page, `zh-CN-filter-${filter}`)
    }
    await page.locator('[data-testid="team-filter-all"]').click()
    await sleep(600)

    // 深链定位与展开
    const candidateGroupMessages = projected.items.filter((m) =>
      m.presentationAnchor && (m.presentationAnchor.role === 'delegation' || m.presentationAnchor.role === 'activity')
    )
    const deepTarget = candidateGroupMessages[0]?.id ?? delRowIds[0] ?? memberReplyRowIds[0] ?? null
    if (deepTarget) {
      await page.evaluate((id) => {
        window.location.hash = `#chat-msg-${id}`
        window.dispatchEvent(new HashChangeEvent('hashchange'))
      }, deepTarget)
      await sleep(1200)
      const targetFound = await page.evaluate((id) => Boolean(document.getElementById(`chat-msg-${id}`)), deepTarget)
      recordCheck('deep-link-target-mounted-and-locatable', targetFound, { deepTarget })
      await shot(page, 'zh-CN-03-deeplink-target')
      await page.evaluate(() => {
        window.history.replaceState(null, '', window.location.pathname + window.location.search)
        window.dispatchEvent(new HashChangeEvent('hashchange'))
      })
      await sleep(500)
    }

    // 预算阻断场景：撤销订阅费用授权后真实发送消息，宿主费用门禁拒绝（不消耗模型 token）
    await callAde(page, async (p, ade) => ade.projects.revokeCostAuthorization(p.projectId, 'CP-3 UX 验收：验证费用阻断提示'), { projectId })
    const revokeWindowStartIso = new Date(Date.now() - 5_000).toISOString()
    const blockSend = await sendViaUiComposer(page, '请再帮我生成一版付费品牌文案')
    const findNewCostBlock = () => queryDb(
      "SELECT id, text FROM bot_messages WHERE project_id = ? AND text LIKE '%MANAGER_COST_NOT_AUTHORIZED%' AND created_at >= ? ORDER BY created_at DESC LIMIT 1",
      [projectId, revokeWindowStartIso]
    )[0] ?? null
    let costBlockRow = null
    const bt0 = Date.now()
    while (Date.now() - bt0 < 45_000 && !costBlockRow) {
      await sleep(2000)
      costBlockRow = findNewCostBlock()
    }
    if (!costBlockRow) {
      const mgr = queryDb("SELECT id FROM team_members WHERE project_id = ? AND kind = 'manager' LIMIT 1", [projectId])[0]
      await callAde(page, async (_a, ade) => ade.team.send({
        projectId: _a.projectId,
        clientRequestId: `cp3-budget-block-${Date.now()}`,
        operationKind: 'message',
        text: '@管家 请帮我执行一次需要付费的文案生成',
        mentionIds: [_a.mgrId].filter(Boolean),
        requestReply: true,
        audience: 'team'
      }), { projectId, mgrId: mgr?.id })
      const bt1 = Date.now()
      while (Date.now() - bt1 < 60_000 && !costBlockRow) {
        await sleep(2000)
        costBlockRow = findNewCostBlock()
      }
    }
    evidence.costBlockRow = costBlockRow ? { id: costBlockRow.id } : null

    let budgetActionUi = false
    for (let i = 0; i < 20; i += 1) {
      budgetActionUi = await page.locator('[data-testid="team-budget-status"]').isVisible().catch(() => false)
      if (budgetActionUi) break
      await sleep(1500)
    }
    const blockProj = await callAde(page, async (p, ade) => ade.conversation.read({
      conversation: { kind: 'project_group', projectId: p.projectId, conversationId: `group:${p.projectId}` },
      options: { limit: 30 }
    }), { projectId })
    recordCheck(
      'cost-gate-blocked-shows-warning-banner-and-entry',
      budgetActionUi && blockProj.budgetAttention?.state === 'action_required' && costBlockRow !== null,
      { budgetActionUi, budgetState: blockProj.budgetAttention?.state, costBlockFound: Boolean(costBlockRow), sendMode: blockSend.mode }
    )
    await shot(page, 'zh-CN-05-budget-action-required')

    // 重新授权后横幅消失（授权后状态消失）
    await confirmSubscription('CP-3 UX 验收：恢复订阅授权')
    await callAde(page, async (p, ade) => ade.projects.setProductionBudget({
      projectId: p.projectId,
      dailyUsd: 100,
      monthlyUsd: 1000
    }), { projectId })

    let clearedUi = false
    for (let i = 0; i < 20; i += 1) {
      const stillThere = await page.locator('[data-testid="team-budget-status"]').isVisible().catch(() => false)
      if (!stillThere) {
        clearedUi = true
        break
      }
      await sleep(1500)
    }
    const clearedProj = await callAde(page, async (p, ade) => ade.conversation.read({
      conversation: { kind: 'project_group', projectId: p.projectId, conversationId: `group:${p.projectId}` },
      options: { limit: 30 }
    }), { projectId })
    recordCheck('budget-cleared-after-authorization', clearedUi && clearedProj.budgetAttention?.state === 'none', {
      clearedUi,
      budgetState: clearedProj.budgetAttention?.state
    })

    // 语言切换无需重发消息：通过真实设置页 select 从 zh-CN 切到 en-US
    const countBeforeSwitch = queryDb('SELECT COUNT(*) AS n FROM team_messages WHERE project_id = ?', [projectId])[0]?.n
    const botCountBeforeSwitch = queryDb('SELECT COUNT(*) AS n FROM bot_messages WHERE project_id = ?', [projectId])[0]?.n
    await page.locator('button[title="打开全局设置"], button[title*="打开设置"]').first().click({ timeout: 5000 })
    await page.locator('[data-testid="settings-language-select"]').waitFor({ state: 'visible', timeout: 10_000 })
    await page.locator('[data-testid="settings-language-select"]').selectOption('en-US')
    await sleep(500)
    const persistedLocale = await page.evaluate(() => window.localStorage.getItem('tk-money.ui-locale'))
    await shot(page, 'en-US-00-settings-language-switcher')
    await page.locator('button[aria-label="关闭设置窗口"]').click()
    await sleep(1000)

    const filterDiscussText = await page.locator('[data-testid="team-filter-discuss"]').innerText()
    const summariesEn = await page.locator('[data-testid="activity-group-summary"]').allInnerTexts()
    recordCheck('language-switched-to-en-US-without-resend', (
      persistedLocale === 'en-US' &&
      filterDiscussText.trim() === 'Discussion' &&
      summariesEn.some((s) => s.includes('Activity')) &&
      Number(queryDb('SELECT COUNT(*) AS n FROM team_messages WHERE project_id = ?', [projectId])[0]?.n) === Number(countBeforeSwitch) &&
      Number(queryDb('SELECT COUNT(*) AS n FROM bot_messages WHERE project_id = ?', [projectId])[0]?.n) === Number(botCountBeforeSwitch)
    ), { persistedLocale, filterDiscussText, summariesSample: summariesEn.slice(0, 3), countBeforeSwitch })

    await page.locator('[data-testid="team-filter-all"]').click()
    await sleep(500)
    await shot(page, 'en-US-01-default-all-1600x950')

    const expandEn = page.locator('[data-testid="activity-group"][data-open="false"] > button').first()
    if (await expandEn.isVisible().catch(() => false)) {
      await expandEn.click()
      await sleep(500)
    }
    await shot(page, 'en-US-02-expanded-detail')

    await page.locator('[data-testid="team-filter-discuss"]').click()
    await sleep(600)
    await shot(page, 'en-US-03-filter-discuss')
    await page.locator('[data-testid="team-filter-updates"]').click()
    await sleep(600)
    await shot(page, 'en-US-04-filter-updates')
    await page.locator('[data-testid="team-filter-all"]').click()
    await sleep(500)

    // 最小宽度 1083px 与标准宽度不遮挡、无横向溢出
    for (const vp of [{ width: 1600, height: 950, tag: '1600x950' }, { width: 1083, height: 900, tag: '1083x900' }]) {
      await page.setViewportSize({ width: vp.width, height: vp.height })
      await sleep(800)
      const layout = await page.evaluate(() => {
        const ta = document.querySelector('textarea')
        const filters = document.querySelector('[data-testid="team-message-filters"]')
        const r = (el) => el ? el.getBoundingClientRect() : null
        const taR = r(ta)
        const fR = r(filters)
        return {
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
          composerVisible: Boolean(taR && taR.width > 100 && taR.top >= 0 && taR.bottom <= window.innerHeight),
          filtersVisible: Boolean(fR && fR.width > 0 && fR.right <= window.innerWidth),
          overlap: taR && fR ? fR.bottom > taR.top : true
        }
      })
      recordCheck(`viewport-${vp.tag}-no-overlap-no-horizontal-overflow`, (
        layout.composerVisible && layout.filtersVisible && !layout.overlap && layout.scrollWidth <= vp.width
      ), layout)
      if (vp.tag === '1083x900') await shot(page, 'en-US-05-min-width-1083x900')
    }

    // 英文模式下也验证真实费用阻断横幅
    await page.setViewportSize({ width: 1600, height: 950 })
    await callAde(page, async (p, ade) => ade.projects.revokeCostAuthorization(p.projectId, 'CP-3 en-US budget block check'), { projectId })
    const enRevokeIso = new Date(Date.now() - 5000).toISOString()
    const mgrRow = queryDb("SELECT id FROM team_members WHERE project_id = ? AND kind = 'manager' LIMIT 1", [projectId])[0]
    await callAde(page, async (_a, ade) => ade.team.send({
      projectId: _a.projectId,
      clientRequestId: `cp3-en-block-${Date.now()}`,
      operationKind: 'message',
      text: '请执行一次付费文案任务',
      mentionIds: [_a.mgrId].filter(Boolean),
      requestReply: true,
      audience: 'team'
    }), { projectId, mgrId: mgrRow?.id })
    let enBannerVisible = false
    for (let i = 0; i < 30; i += 1) {
      const newBlock = queryDb(
        "SELECT 1 AS ok FROM bot_messages WHERE project_id = ? AND text LIKE '%MANAGER_COST_NOT_AUTHORIZED%' AND created_at >= ? LIMIT 1",
        [projectId, enRevokeIso]
      )[0]
      enBannerVisible = await page.locator('[data-testid="team-budget-status"]').isVisible().catch(() => false)
      if (newBlock && enBannerVisible) break
      await sleep(2000)
    }
    const enBannerText = enBannerVisible ? await page.locator('[data-testid="team-budget-status"]').innerText() : ''
    recordCheck('en-US-budget-block-banner-localized', enBannerVisible && enBannerText.includes('cost gate'), { enBannerVisible, enBannerText })
    await shot(page, 'en-US-06-budget-action-required')
    await confirmSubscription('CP-3 UX 验收：结束时恢复订阅授权')
    await callAde(page, async (p, ade) => ade.projects.setProductionBudget({ projectId: p.projectId, dailyUsd: 100, monthlyUsd: 1000 }), { projectId })

    const redactionProbe = JSON.stringify(projected.items)
    recordCheck('ipc-view-no-bearer-or-sk-secrets', !/Bearer\s+[A-Za-z0-9._-]{12,}|\bsk-[A-Za-z0-9_-]{12,}/.test(redactionProbe), {})

    evidence.finishedAt = new Date().toISOString()
    evidence.failedChecks = evidence.machineAssertions.filter((c) => !c.pass)
    saveEvidence()
    logStep('done', { failedChecks: evidence.failedChecks.map((c) => c.id), screenshots: evidence.screenshots.length })
    if (evidence.failedChecks.length > 0) process.exitCode = 2
  } catch (err) {
    evidence.fatalError = String(err?.stack ?? err)
    saveEvidence()
    throw err
  } finally {
    await closeApp()
    logStep('electron-closed', new Date().toISOString())
    saveEvidence()
  }
}

main().catch((err) => {
  console.error('[cp3] fatal:', err)
  process.exitCode = 1
})
