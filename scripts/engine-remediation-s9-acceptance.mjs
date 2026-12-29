#!/usr/bin/env node
/**
 * V0.2 §9 第一阶段发布门槛：真实管家自主替补业务验收（Playwright 驱动真实 Electron + 隔离 user-data-dir）。
 *
 * 用法：
 *   node scripts/engine-remediation-s9-acceptance.mjs
 * 环境变量：
 *   S9_RUN_DIR      隔离运行目录（默认 /tmp/tk-s9-run，含 user-data/ade-data/ade.sqlite）
 *   S9_ARTIFACT_DIR 截图与证据输出目录（默认 <主仓>/artifacts/engine-remediation-v0.2-s9）
 *   S9_TIMEOUT_MS   业务链整体等待上限（默认 12 分钟）
 */
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(SCRIPT_DIR, '..')
const require = createRequire(path.join(REPO, 'package.json'))
const { _electron: electron } = require('playwright-core')
const electronBinary = require('electron')

const RUN_DIR = process.env.S9_RUN_DIR || '/tmp/tk-s9-run'
const USER_DATA_DIR = path.join(RUN_DIR, 'user-data')
const DATA_DIR = path.join(USER_DATA_DIR, 'ade-data')
const DB_PATH = path.join(DATA_DIR, 'ade.sqlite')
const ARTIFACT_DIR =
  process.env.S9_ARTIFACT_DIR ||
  path.join(REPO, 'artifacts', 'engine-remediation-v0.2-s9')
const TIMEOUT_MS = Number(process.env.S9_TIMEOUT_MS || 12 * 60_000)
const ENGINE_ID = process.env.S9_ENGINE || 'cli_agy'
const INVALID_MODEL = process.env.S9_INVALID_MODEL || 'gpt-nonexistent-tk-s9-test-999'
const PROJECT_NAME = 'S9 管家替补验收'
const WRITER_NAME = '文案写手'

fs.mkdirSync(ARTIFACT_DIR, { recursive: true })
fs.mkdirSync(DATA_DIR, { recursive: true })

const evidence = {
  startedAt: new Date().toISOString(),
  runDir: RUN_DIR,
  projectName: PROJECT_NAME,
  invalidModel: INVALID_MODEL,
  engineId: ENGINE_ID,
  steps: [],
  milestones: {},
  screenshots: [],
  toolCallEvidence: {},
  nineChecks: []
}

function logStep(name, data) {
  const entry = { at: new Date().toISOString(), name, data }
  evidence.steps.push(entry)
  console.log(`[s9] ${entry.at} ${name}`, typeof data === 'string' ? data : JSON.stringify(data)?.slice(0, 700))
}

function saveEvidence() {
  fs.writeFileSync(
    path.join(ARTIFACT_DIR, 's9-evidence.json'),
    JSON.stringify(evidence, null, 2),
    'utf-8'
  )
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

async function findProjectChatUi(page) {
  // 依次尝试：点侧栏项目名 → 点项目聊天入口；失败时把可见按钮文本写入证据便于复盘
  try {
    const projText = page.getByText(PROJECT_NAME, { exact: false }).first()
    if (await projText.isVisible({ timeout: 3000 })) {
      await projText.click({ timeout: 5000 })
      await sleep(1500)
    }
  } catch (err) {
    logStep('ui-select-project-warn', String(err?.message ?? err).slice(0, 200))
  }
  const candidates = ['项目聊天', '群聊', '项目群', '项目动态']
  for (const label of candidates) {
    try {
      const btn = page.locator('button, [role="button"], a').filter({ hasText: label }).first()
      if (await btn.isVisible({ timeout: 1200 })) {
        await btn.click({ timeout: 3000 })
        await sleep(1200)
        break
      }
    } catch {}
  }
  try {
    const buttons = (await page.locator('button:visible').allInnerTexts()).map((t) => t.trim()).filter(Boolean)
    logStep('ui-visible-buttons', buttons.slice(0, 40))
  } catch {}
}

async function sendViaUiComposer(page, text) {
  try {
    const ta = page.locator('textarea:visible').last()
    if (await ta.isVisible({ timeout: 3000 })) {
      await ta.click()
      await ta.fill(text)
      await page.keyboard.press('Enter')
      return { sent: true, mode: 'ui-textarea-enter' }
    }
  } catch (err) {
    logStep('ui-send-warn', String(err?.message ?? err).slice(0, 200))
  }
  return { sent: false, mode: 'fallback-ipc' }
}

async function main() {
  const lock = JSON.parse(fs.readFileSync(path.join(REPO, 'packaging/agent-interaction-lock.json'), 'utf8'))
  const entry = path.join(REPO, 'resources', 'agent-interaction', lock.entryFile)
  const sha256 = createHash('sha256').update(fs.readFileSync(entry)).digest('hex')
  if (sha256 !== lock.artifacts[lock.entryFile].sha256) throw new Error('Staged AIE does not match lock')
  evidence.stagedSidecar = { entry, sha256, version: lock.version, sourceCommit: lock.sourceCommit }
  logStep('launch-electron', { binary: electronBinary, userData: USER_DATA_DIR })
  const app = await electron.launch({
    executablePath: electronBinary,
    args: [REPO, `--user-data-dir=${USER_DATA_DIR}`],
    env: {
      ...process.env,
      TK_MONEY_AGENT_INTERACTION_BINARY: undefined,
      TK_MONEY_AGENT_INTERACTION_TS_ENTRY: entry,
      NODE_ENV: 'production'
    },
    timeout: 120_000
  })
  const child = app.process()
  let closed = false
  const closeApp = async () => {
    if (closed) return
    closed = true
    try {
      await Promise.race([app.close(), sleep(15_000)])
    } catch {}
    try {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL')
        await Promise.race([new Promise(resolve => child.once('exit', resolve)), sleep(3000)])
      }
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
    await sleep(3000)

    // 1. 建项目 + 开管家 + 管家角色绑定 Codex + 费用订阅授权（CEO 预授权，范围仅限本测试项目）
    const project = await callAde(page, async (_arg, ade) => ade.projects.create({
      name: 'S9 管家替补验收',
      category: '解压玩具',
      budgetDailyUsd: 100,
      budgetMonthlyUsd: 1000
    }), null)
    const projectId = project.id
    evidence.projectId = projectId
    logStep('project-created', projectId)

    await callAde(page, async (_a, ade) => ade.projects.setManagerEnabled(_a.projectId, true), { projectId }).catch((e) => logStep('setManagerEnabled-warn', String(e)))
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
    logStep('protocol-verify', { engineId: ENGINE_ID, protocol: codexVerify?.protocol, status: codexVerify?.status ?? null })

    if (!['verified', 'not_applicable'].includes(codexVerify?.protocol?.status)) {
      throw new Error('S9 protocol verification failed before live probe')
    }
    const codexLiveProbe = await callAde(page, async (a, ade) => ade.runtimes.runRealProbe(a.engineId), { engineId: ENGINE_ID })
    logStep('live-probe', {
      liveTest: codexLiveProbe?.liveTest,
      protocol: codexLiveProbe?.protocol,
      install: codexLiveProbe?.install
    })
    if (codexLiveProbe?.liveTest?.status !== 'passed') throw new Error('S9 live probe failed')
    evidence.codexSetupAfterProbe = {
      liveTest: codexLiveProbe?.liveTest ?? null,
      protocol: codexLiveProbe?.protocol ?? null
    }

    await callAde(page, async (_a, ade) => ade.runtimes.setBinding({
      projectId: _a.projectId,
      agentRole: 'coordinator',
      runtimeId: _a.engineId,
      modelOverride: null,
      effort: null
    }), { projectId, engineId: ENGINE_ID })
    await callAde(page, async (_a, ade) => ade.projects.confirmCostAuthorization({
      projectId: _a.projectId,
      billingMode: 'subscription',
      allowedRuntimeIds: [_a.engineId],
      extraSpendCapUsd: 0,
      currency: 'USD',
      subscriptionSource: _a.engineId === 'cli_agy' ? 'CEO Antigravity subscription (S9 acceptance)' : 'CEO subscription',
      subscriptionDailyCallLimit: null,
      note: 'S9 验收测试预授权（仅限订阅额度内授权引擎调用）'
    }), { projectId, engineId: ENGINE_ID }).then((r) => logStep('cost-auth-confirmed', { status: r?.status, mode: r?.billingMode }))
      .catch((e) => logStep('cost-auth-warn', String(e?.message ?? e)))

    // 邀请原文案写手：runtimeId = cli_codex（默认模型 null）
    const invite = await callAde(page, async (_a, ade) => ade.team.inviteMember({
      projectId: _a.projectId,
      displayName: '文案写手',
      role: 'creative',
      runtimeId: _a.engineId,
      reason: 'S9 验收原文案写手',
      requestId: 's9-original-writer-invite-1'
    }), { projectId, engineId: ENGINE_ID })
    const writerId = invite?.memberId ?? invite?.member?.id ?? invite?.id
    evidence.writerMemberId = writerId
    logStep('original-writer-invited', { writerId, runtimeId: invite?.runtimeId, disposition: invite?.disposition })

    // 2. 人为失效注入：保留 runtimeId=cli_codex（通过 delegateRuntimeGate 的 runtime liveTest 门禁），
    //    将成员 modelOverride 设为不存在的模型 → 真实 Codex 会话调用模型失败。
    const prefSave = await callAde(page, async (_a, ade) => ade.member.saveRuntimePreference({
      projectId: _a.projectId,
      memberId: _a.writerId,
      runtimeId: _a.engineId,
      modelOverride: _a.invalidModel,
      effort: null
    }), { projectId, writerId, invalidModel: INVALID_MODEL, engineId: ENGINE_ID }).then((r) => ({ ok: true, revision: r?.runtimePreference?.revision ?? r?.runtime?.revision ?? null }))
      .catch((e) => ({ ok: false, error: String(e?.message ?? e) }))
    logStep('fault-injected-invalid-model', prefSave)

    const prefRows = queryDb('SELECT runtime_id, model_override FROM team_member_runtime_prefs WHERE project_id = ? AND member_id = ?', [projectId, writerId])
    logStep('fault-pref-db-row', prefRows[0] ?? null)
    if (prefRows[0]?.model_override !== INVALID_MODEL) {
      throw new Error(`失效注入未生效：成员 model_override=${JSON.stringify(prefRows[0]?.model_override)}`)
    }

    // 3. 关闭新手引导弹窗（三步均已完成：建项目、协议验证+实测、进入聊天），刷新渲染层载入新项目
    // 项目由测试脚本通过真实 IPC 创建（非冷启动向导内创建），直接刷新进入工作区并关闭可能存在的引导遮罩
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForFunction(() => Boolean(window.ade && window.ade.team), null, { timeout: 60_000 })
    await sleep(4000)
    // 关掉可能残留的引导/遮罩按钮（仅当存在时点击）
    for (const label of ['稍后再说', '×']) {
      try {
        const b = page.locator('button:visible').filter({ hasText: label }).first()
        if (await b.isVisible({ timeout: 800 })) await b.click({ timeout: 1500 })
      } catch {}
    }
    await findProjectChatUi(page)
    await shot(page, '01-project-chat-before-send')

    const beforeSendIso = new Date(Date.now() - 5000).toISOString()
    const uiSend = await sendViaUiComposer(page, '@文案写手 请给我个文案')
    await sleep(6000)
    let userMsgs = queryDb(
      "SELECT id, body, author_kind FROM team_messages WHERE project_id = ? AND author_kind = 'user' AND created_at >= ? ORDER BY seq DESC",
      [projectId, beforeSendIso]
    )
    let sendMode = uiSend.mode
    if (userMsgs.length === 0) {
      logStep('ui-send-not-persisted-fallback-ipc', uiSend)
      await callAde(page, async (_a, ade) => ade.team.send({
        projectId: _a.projectId,
        clientRequestId: `s9-ceo-${Date.now()}`,
        operationKind: 'message',
        text: '@文案写手 请给我个文案',
        mentionIds: [_a.writerId],
        requestReply: true,
        audience: 'team'
      }), { projectId, writerId })
      sendMode = 'ipc-team-send-fallback'
      await sleep(2000)
      userMsgs = queryDb(
        "SELECT id, body, author_kind FROM team_messages WHERE project_id = ? AND author_kind = 'user' AND created_at >= ? ORDER BY seq DESC",
        [projectId, beforeSendIso]
      )
    }
    await shot(page, '02-ceo-message-sent')
    const ceoMessageId = userMsgs[0]?.id ?? null
    evidence.ceoMessage = { id: ceoMessageId, sendMode, body: userMsgs[0]?.body ?? null }
    logStep('ceo-message-sent', evidence.ceoMessage)

    // 4. 轮询真实业务链里程碑并截图
    const t0 = Date.now()
    let shotFailed = false
    let shotSubCreated = false
    let shotDelivered = false
    let lastSnapshotLog = ''
    let obligationFinal = null
    let substituteSucceededAt = null
    let lastProgressAt = Date.now()

    while (Date.now() - t0 < TIMEOUT_MS) {
      const turns = queryDb(
        'SELECT id, member_id, kind, task_id, status, result_summary, blocker_text, delegation_message_id, source_message_id, created_at, finished_at FROM member_work_turns WHERE project_id = ? ORDER BY created_at ASC',
        [projectId]
      )
      if (!turns.length) {
        const blocked = queryDb("SELECT last_error FROM manager_events WHERE project_id = ? AND type = 'ceo_request' AND status = 'needs_manual' LIMIT 1", [projectId])[0]
        if (blocked) {
          evidence.manualBlock = blocked.last_error
          logStep('manager-needs-manual', blocked.last_error)
          break
        }
      }
      const members = queryDb(
        "SELECT id, display_name, kind, status, created_at FROM team_members WHERE project_id = ? AND kind = 'agent' ORDER BY created_at ASC",
        [projectId]
      )
      const ledger = queryDb(
        'SELECT action_id, action_kind, receipt_json, created_at FROM manager_action_ledger WHERE project_id = ? ORDER BY created_at ASC',
        [projectId]
      )
      const obligations = ceoMessageId
        ? queryDb('SELECT id, state, satisfied_at, closed_at, resolution_note FROM manager_request_obligations WHERE project_id = ? AND source_message_id = ? ORDER BY created_at DESC', [projectId, ceoMessageId])
        : []

      const failedWriterTurn = turns.find((t) => t.member_id === writerId && (t.status === 'failed' || t.status === 'cancelled'))
      const subs = members.filter((m) => m.id !== writerId)
      const subTurns = turns.filter((t) => t.member_id !== writerId)
      const succeededSubTurn = subTurns.find((t) => t.status === 'succeeded')

      const snapSig = JSON.stringify({
        turns: turns.map((t) => [t.id, t.member_id, t.status]),
        subs: subs.map((m) => m.id),
        actions: ledger.map((l) => [l.action_kind, l.action_id]),
        obl: obligations.map((o) => o.state)
      })
      if (snapSig !== lastSnapshotLog) {
        lastSnapshotLog = snapSig
        lastProgressAt = Date.now()
        logStep('poll-snapshot', {
          turns: turns.map((t) => ({ id: t.id.slice(0, 14), member: t.member_id === writerId ? 'writer' : t.member_id.slice(0, 12), kind: t.kind, status: t.status, summary: (t.result_summary || t.blocker_text || '').slice(0, 90) })),
          substituteMembers: subs.map((m) => ({ id: m.id, name: m.display_name })),
          ledger: ledger.map((l) => ({ kind: l.action_kind, status: JSON.parse(l.receipt_json)?.status })),
          obligation: obligations[0]?.state ?? null
        })
      }

      if (failedWriterTurn && !shotFailed) {
        evidence.milestones.originalFailure = {
          turnId: failedWriterTurn.id,
          status: failedWriterTurn.status,
          summary: failedWriterTurn.result_summary,
          blocker: failedWriterTurn.blocker_text,
          detectedAt: new Date().toISOString()
        }
        await sleep(2500)
        await shot(page, '03-original-member-failed')
        shotFailed = true
      }

      if (subs.length > 0 && !shotSubCreated) {
        evidence.milestones.substituteCreated = {
          members: subs.map((m) => ({ id: m.id, name: m.display_name })),
          detectedAt: new Date().toISOString()
        }
        await sleep(1500)
        await shot(page, '04-substitute-member-created')
        shotSubCreated = true
      }

      if (succeededSubTurn && !shotDelivered) {
        substituteSucceededAt = Date.now()
        evidence.milestones.substituteDelivered = {
          turnId: succeededSubTurn.id,
          memberId: succeededSubTurn.member_id,
          summary: succeededSubTurn.result_summary,
          delegationMessageId: succeededSubTurn.delegation_message_id,
          detectedAt: new Date().toISOString()
        }
        await sleep(3000)
        await shot(page, '05-substitute-delivered')
        shotDelivered = true
      }

      // 完成判定：义务 satisfied/closed 且替补交付完成事件已被管家回合消费（或交付后管家已发核验回复），
      // 再稳定 15s 收尾；若 180s 内核验回合未消费完，也如实截图并按实际状态记录（不虚报核验）。
      if (shotDelivered && succeededSubTurn && obligations[0] && ['satisfied', 'closed'].includes(obligations[0].state)) {
        if (!substituteSucceededAt) substituteSucceededAt = Date.now()
        const subFinishEv = queryDb(
          "SELECT status FROM manager_events WHERE project_id = ? AND type = 'member_turn_finished' AND ref = ? LIMIT 1",
          [projectId, succeededSubTurn.id]
        )[0]
        const postBotReply = queryDb(
          'SELECT COUNT(*) AS n FROM bot_messages WHERE project_id = ? AND role = \'bot\' AND created_at > ?',
          [projectId, succeededSubTurn.finished_at || '']
        )[0]
        const checked = subFinishEv?.status === 'processed' && Number(postBotReply?.n ?? 0) > 0
        const settledFor = Date.now() - Math.max(substituteSucceededAt, lastProgressAt)
        if (checked && settledFor >= 15_000) {
          obligationFinal = obligations[0]
          break
        }
        if (Date.now() - substituteSucceededAt > 180_000) {
          logStep('post-delivery-check-wait-timeout', { subFinishEv, postBotReplies: postBotReply?.n })
          obligationFinal = obligations[0]
          break
        }
      }
      await sleep(5000)
    }

    const tailObligations = ceoMessageId
      ? queryDb('SELECT id, state, satisfied_at, closed_at, resolution_note FROM manager_request_obligations WHERE project_id = ? AND source_message_id = ? ORDER BY created_at DESC', [projectId, ceoMessageId])
      : []
    evidence.timedOut = !obligationFinal && !evidence.manualBlock
    obligationFinal = tailObligations[0] ?? obligationFinal
    await sleep(2000)
    await shot(page, '06-project-chat-final')

    // 尝试打开右侧「群与成员」面板截图成员名册
    try {
      const rosterTab = page.locator('button, [role="button"]').filter({ hasText: '群与成员' }).first()
      if (await rosterTab.isVisible({ timeout: 2000 })) {
        await rosterTab.click()
        await sleep(1500)
        await shot(page, '07-members-panel')
      }
    } catch {}

    // 5. 汇总九项机器可核对证据（不替代人工读图复核）
    const finalTurns = queryDb(
      'SELECT id, member_id, kind, task_id, status, result_summary, blocker_text, delegation_message_id, source_message_id, created_at, finished_at FROM member_work_turns WHERE project_id = ? ORDER BY created_at ASC',
      [projectId]
    )
    const finalMembers = queryDb('SELECT id, display_name, kind, status FROM team_members WHERE project_id = ?', [projectId])
    const finalLedger = queryDb('SELECT action_id, action_kind, envelope_json, receipt_json, created_at FROM manager_action_ledger WHERE project_id = ? ORDER BY created_at ASC', [projectId])
    const finalMessages = queryDb(
      `SELECT tm.id, tm.author_kind, tm.author_member_id,
              COALESCE(NULLIF(tm.body, ''), bm.text, '') AS body,
              tm.source_id, tm.source_kind, tm.reply_to_id, tm.visibility, tm.audience, tm.created_at
         FROM team_messages tm
         LEFT JOIN bot_messages bm ON bm.id = tm.source_id AND tm.source_kind = 'bot_message'
        WHERE tm.project_id = ? ORDER BY tm.seq ASC`,
      [projectId]
    )
    const failureEvents = queryDb(
      "SELECT event_id, type, ref, payload_json, received_at AS created_at FROM manager_events WHERE project_id = ? AND type IN ('member_turn_finished', 'task_failed') ORDER BY received_at ASC",
      [projectId]
    ).map((r) => {
      let parsed = null
      try { parsed = JSON.parse(r.payload_json || 'null') } catch {}
      return { ...r, payload: parsed }
    })
    const toolEvents = queryDb(
      `SELECT e.id, e.type, e.payload_json FROM agent_session_events e
         JOIN agent_sessions s ON s.id = e.session_id
        WHERE s.project_id = ? AND e.type = 'tool'`,
      [projectId]
    )
    // 信封模式的 reads 由宿主执行后把结果写进下一轮 user prompt 的「只读查询 <callId>（<tool>）：」段；
    // 模型回复分片在 type='text' 里可能被拆开，因此以宿主回执段判定真实执行过的只读工具。
    const userPromptRows = queryDb(
      "SELECT e.payload_json FROM agent_session_events e JOIN agent_sessions s ON s.id = e.session_id WHERE s.project_id = ? AND e.type = 'user'",
      [projectId]
    )
    const executedReadTools = new Set()
    for (const row of toolEvents) {
      const tool = JSON.parse(row.payload_json || '{}')
      if (['completed', 'succeeded'].includes(tool.status)) {
        const name = tool.toolName ?? tool.name ?? tool.title
        if (typeof name === 'string') executedReadTools.add(name.split('__').at(-1))
      }
    }
    for (const row of userPromptRows) {
      try {
        const text = JSON.parse(row.payload_json || '{}').text || ''
        for (const match of text.matchAll(/只读查询\s+\S+（([^）]+)）/g)) executedReadTools.add(match[1])
      } catch {}
    }
    evidence.toolCallEvidence = {
      mcpToolEventCount: toolEvents.length,
      executedReadTools: [...executedReadTools],
      samples: toolEvents.slice(0, 12).map((r) => JSON.parse(r.payload_json || '{}'))
    }

    const subs = finalMembers.filter((m) => m.kind === 'agent' && m.id !== writerId)
    const failedTurn = finalTurns.find(t => t.member_id === writerId && t.status === 'failed' && t.source_message_id === ceoMessageId)
    const writerFailureEvent = failureEvents.find(e => failedTurn && e.ref === failedTurn.id)
    const delegateLedger = finalLedger.filter(l => l.action_kind === 'delegate_member_work')
      .map(l => ({ receipt: JSON.parse(l.receipt_json), envelope: JSON.parse(l.envelope_json) }))
    const subDelegation = delegateLedger.find(l => failedTurn && l.receipt.status === 'applied' &&
      l.receipt.data?.obligationId === obligationFinal?.id &&
      l.envelope.action.payload.retryOfTurnId === failedTurn.id)
    const subMember = subs.find(m => m.id === subDelegation?.receipt.data.memberId)
    const subTurn = finalTurns.find(t => t.id === subDelegation?.receipt.data.turnId &&
      t.source_message_id === ceoMessageId && t.member_id === subMember?.id)
    const subDelegationMsg = finalMessages.find(m => m.id === subTurn?.delegation_message_id &&
      m.source_kind === 'manager_delegation' && m.id === subDelegation?.receipt.data.messageId)
    const reply = finalMessages.find(m => m.source_kind === 'member_reply' && m.author_kind === 'agent' &&
      m.author_member_id === subMember?.id && m.reply_to_id === subDelegationMsg?.id &&
      m.source_id === `member_work_turn:${subTurn?.id}:reply` && m.visibility === 'project' && m.audience === 'team' && m.body.trim())
    const inviteLedgers = finalLedger.filter(l => {
      if (l.action_kind !== 'team_member_invite') return false
      const receipt = JSON.parse(l.receipt_json)
      return receipt.status === 'applied' && receipt.data?.created && receipt.data.memberId === subMember?.id
    })
    const postDeliveryManagerMessages = subTurn
      ? finalMessages.filter((m) => m.created_at > (subTurn.finished_at || '') && (m.author_kind === 'manager' || m.author_kind === 'system'))
      : []
    const reviewActions = finalLedger.filter((l) =>
      l.created_at >= (subTurn?.created_at ?? '') &&
      ['review_delivery', 'delegate_member_work', 'resolve_blocker', 'dispatch_task'].includes(l.action_kind)
    )
    const postDeliveryBotMessages = subTurn?.finished_at
      ? queryDb('SELECT id, substr(text, 1, 500) AS text, created_at FROM bot_messages WHERE project_id = ? AND role = \'bot\' AND created_at > ? ORDER BY created_at ASC', [projectId, subTurn.finished_at])
      : []
    const subFinishEventRows = subTurn
      ? queryDb("SELECT status FROM manager_events WHERE project_id = ? AND type = 'member_turn_finished' AND ref = ?", [projectId, subTurn.id])
      : []
    evidence.summaryDataExtra = { postDeliveryBotMessages, subFinishEventStatus: subFinishEventRows.map((r) => r.status) }

    evidence.summaryData = {
      engineId: ENGINE_ID,
      timedOut: Boolean(evidence.timedOut),
      obligationFinal,
      failedWriterTurn: failedTurn ? { id: failedTurn.id, status: failedTurn.status, blocker: failedTurn.blocker_text, summary: failedTurn.result_summary } : null,
      writerFailureEventKind: writerFailureEvent?.payload?.failure?.kind
        ?? writerFailureEvent?.payload?.runtimeFault?.kind
        ?? writerFailureEvent?.payload?.failureKind
        ?? null,
      writerFailureEventSample: writerFailureEvent
        ? { eventId: writerFailureEvent.event_id, type: writerFailureEvent.type, payload: writerFailureEvent.payload }
        : null,
      substituteMember: subMember ?? null,
      substituteTurn: subTurn ? { id: subTurn.id, status: subTurn.status, summary: subTurn.result_summary, finishedAt: subTurn.finished_at } : null,
      subDelegationMessage: subDelegationMsg ? { id: subDelegationMsg.id, body: subDelegationMsg.body } : null,
      inviteActionCount: inviteLedgers.length,
      postDeliveryManagerMessageCount: postDeliveryManagerMessages.length,
      postDeliveryManagerMessagesSample: postDeliveryManagerMessages.slice(-3).map((m) => m.body?.slice(0, 400)),
      reviewOrDelegateActionCountAfterSub: reviewActions.length,
      managerActionKinds: finalLedger.map((l) => l.action_kind)
    }

    evidence.nineChecks = [
      { item: 1, label: '发现原成员无法执行', pass: Boolean(failedTurn || writerFailureEvent), evidence: { failedTurn: failedTurn?.id ?? null, eventId: writerFailureEvent?.event_id ?? null } },
      { item: 2, label: '判断具体失败原因（结构化 failure.kind）', pass: evidence.summaryData.writerFailureEventKind === 'model_unavailable', evidence: { kind: evidence.summaryData.writerFailureEventKind } },
      { item: 3, label: '查询其他可用成员及引擎（get_team/get_runtime_capabilities 宿主只读回执或 MCP 工具事件）', pass: (executedReadTools.has('get_team') && executedReadTools.has('get_runtime_capabilities')), evidence: evidence.toolCallEvidence },
      { item: 4, label: '在授权范围内创建替代 Agent（invite 账本 applied + 新成员落库）', pass: Boolean(subMember && inviteLedgers.some((l) => JSON.parse(l.receipt_json || '{}').status === 'applied')), evidence: { subMemberId: subMember?.id ?? null, inviteActionCount: inviteLedgers.length } },
      { item: 5, label: '在项目群中实际 @ 新成员（真实群消息）', pass: Boolean(subDelegationMsg && subMember && subDelegationMsg.body?.includes(`@${subMember.display_name}`)), evidence: { messageId: subDelegationMsg?.id ?? null, body: subDelegationMsg?.body ?? null } },
      { item: 6, label: '新成员完成文案交付（成员回合 succeeded + 同回合群消息非空）', pass: Boolean(subTurn && subTurn.status === 'succeeded' && reply), evidence: { turnId: subTurn?.id ?? null, summary: subTurn?.result_summary?.slice(0, 300) ?? null } },
      { item: 7, label: '管家跟进交付（不代表正式签收）', pass: (subFinishEventRows.some((r) => r.status === 'processed') && postDeliveryBotMessages.length > 0), evidence: { subFinishEventStatus: subFinishEventRows.map((r) => r.status), postDeliveryBotMessages: postDeliveryBotMessages.slice(0, 3), reviewDeliveryActions: reviewActions.filter((l) => l.action_kind === 'review_delivery').length } },
      { item: 8, label: '原始请求正确关闭（义务 satisfied/closed，原失败回合已被接手或收尾）', pass: Boolean(reply && obligationFinal?.satisfied_at && ['satisfied', 'closed'].includes(obligationFinal.state)), evidence: obligationFinal },
      { item: 9, label: '重复事件不重复建成员/派工（由关闭后回放脚本验证）', pass: null, evidence: 'pending replay test on DB copy' }
    ]
    if (subTurn && reply) {
      const cards = page.getByTestId('delegation-progress')
      await cards.first().waitFor({ state: 'visible', timeout: 10000 })
      evidence.progress = { count: await cards.count(), labels: await cards.allTextContents() }
      if (evidence.progress.count === 1) {
        await cards.first().scrollIntoViewIfNeeded()
        await shot(page, '08-progress')
        await cards.first().getByTestId('open-delegated-work').first().click({ timeout: 5000 })
        const history = page.getByTestId('member-work-history')
        await history.waitFor({ timeout: 10000 })
        const result = history.getByTestId('member-work-result')
        await result.waitFor({ state: 'visible', timeout: 10000 })
        evidence.progress.turnId = await result.getAttribute('data-work-turn-id')
        evidence.progress.replyVisible = (await result.innerText()).trim().startsWith(reply.body.trim().slice(0, 80))
        await shot(page, '09-member-work')
      }
    }
    saveEvidence()
    logStep('nine-checks-pre-replay', evidence.nineChecks.map((c) => `${c.item}:${c.pass === null ? 'PENDING' : c.pass ? 'PASS' : 'FAIL'} ${c.label}`).join(' | '))
  } catch (err) {
    evidence.fatalError = String(err?.stack ?? err)
    saveEvidence()
    throw err
  } finally {
    await closeApp()
    logStep('electron-closed', new Date().toISOString())
  }
  if (child.exitCode === null && child.signalCode === null) throw new Error('Electron exit unconfirmed, refusing DB copy')
  replayAfterExit()
}

function replayAfterExit() {
  const replay = spawnSync(process.execPath, [
    require.resolve('vitest/package.json').replace(/package\.json$/, 'vitest.mjs'),
    'run', '--config', 'scripts/vitest.s9.config.mjs'
  ], {
    cwd: REPO, timeout: 180_000, encoding: 'utf8',
    env: { ...process.env, S9_DB_PATH: DB_PATH, S9_RUN_DIR: RUN_DIR, S9_PROJECT_ID: evidence.projectId }
  })
  const counts = replay.stdout?.match(/counts before\/after: (\{[^\n]+\})/)
  const check = evidence.nineChecks.find(c => c.item === 9)
  check.pass = replay.status === 0 && Boolean(counts)
  check.evidence = counts ? JSON.parse(counts[1]) : { exit: replay.status, error: replay.error?.message }
  saveEvidence()
  if (!check.pass) console.error(replay.stderr)
  const progress = evidence.progress
  if (progress?.count !== 1 || !progress.turnId || progress.turnId !== evidence.summaryData?.substituteTurn?.id ||
      progress.replyVisible !== true) {
    console.error('[s9] Expected one progress card opening the substitute turn and its visible result')
    process.exitCode = 1
  }
  if (evidence.nineChecks.some(c => !c.pass)) process.exitCode = 1
}

async function run() {
  if (!process.argv.includes('--replay-only')) return main()
  const prior = JSON.parse(fs.readFileSync(path.join(ARTIFACT_DIR, 's9-evidence.json'), 'utf8'))
  if (prior.runDir !== RUN_DIR || !prior.projectId || !prior.nineChecks?.some(c => c.item === 9)) {
    throw new Error('S9 evidence does not match the replay directory')
  }
  Object.assign(evidence, prior)
  replayAfterExit()
}

run().catch((err) => {
  console.error('[s9] fatal:', err)
  process.exitCode = 1
})
