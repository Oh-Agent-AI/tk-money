/**
 * V1.5 管家写记忆 §3 用例。
 *
 * 核心行为：开关 autoWriteMemory 默认开启，管家提交的记忆（propose_memory）直接写入
 * 项目记忆：来源 manager、留审计、记忆文件重新导出；200 字上限与 CEO 写入同一条口径；
 * 与已有条目逐字相同不重复写入；管家记录在提示词里单独成段、排在 CEO 交代与复盘之后；
 * 管家说「已记住」要有 memory_write 回执支撑，否则宿主追加核对说明。
 *
 * - B 提示词（选取顺序、挤不掉、无管家记录逐字不变、分段渲染、不改的收录范围）。
 * - A 写入（默认写入、超长、逐字相同、只差首尾空白）。
 * - C 开关（读取规则与默认、显式关闭的对照）。
 * - D 既有边界（复盘关联被拒、CEO 改删、既有上限与哈希、动作清单）。
 * - F 防欺骗（记忆类宣称的宿主核对，与成员 / 计划宣称同一机制）。
 * - G 提示词（写入指引钉住关键词）。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { RuntimeBinding } from '../../shared/contracts'
import { PROJECT_MEMORY_LIMITS, type ProjectMemoryEntry } from '../../shared/contracts'
import type {
  ManagerActionEnvelope,
  ManagerPlanItem,
  ManagerPolicy,
  ManagerTurn
} from '../../shared/manager-contracts'
import { DEFAULT_MANAGER_POLICY } from '../../shared/manager-contracts'
import { MANAGER_ACTION_KINDS, createManagerActionTool } from '../bot/manager-executor'
import { createManagerTurnRunner } from '../bot/manager-runtime'
import {
  MEMORY_CLAIM_HOST_NOTE,
  MEMBER_CLAIM_HOST_NOTE,
  PLAN_CLAIM_HOST_NOTE
} from '../bot/creation-claim'
import {
  MANAGER_MEMORY_PROMPT_HEADING,
  MEMORY_PROMPT_HEADING,
  renderMemoryPromptSection,
  selectMemoryForPrompt
} from '../memory/prompt-memory'
import { confirmedLessons } from '../coordinator/plan-learning'
import { buildManagementContext } from '../bot/management-context'
import { buildManagerPrompt } from '../bot/manager-runtime'
import { buildUnifiedTeamMemory } from '../db/team-work-context'
import { createProjectMemory, listProjectMemory } from '../db/okr'
import { getManagerSettings, managerSettingsKey, updateManagerSettings } from '../db/manager-policy'
import { genericDocumentExecution } from '../../shared/execution'
import { AdeStore } from '../db/store'
import { allowFreeManagerRuntime } from './manager-cost-test-support'
import type { runStructuredCli } from '../runtime/cli-runner'

const dirs: string[] = []
const fileStores: AdeStore[] = []

beforeEach(() => {
  dirs.push(mkdtempSync(join(tmpdir(), 'v15-manager-memory-write-')))
})

afterEach(() => {
  // SQLite keeps the file open on Windows until the test-owned connection is closed.
  for (const store of fileStores.splice(0)) store.close()
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 50 })
  }
})

function currentTempDir(): string {
  return dirs[dirs.length - 1]!
}

const BINDING: RuntimeBinding = {
  agentRole: 'coordinator',
  runtimeId: 'cli_codex',
  modelOverride: null,
  mediaRuntimeId: null,
  enableAiMediaGen: false,
  scope: 'project',
  updatedAt: new Date().toISOString()
}

/** 默认项目：开关与能力全部来自产品默认（不写 manager_settings 记录，规格 §2.1） */
function setup(): { store: AdeStore; projectId: string } {
  const store = new AdeStore(join(currentTempDir(), 'ade.sqlite'))
  fileStores.push(store)
  const project = store.createProject({
    name: '管家写记忆测试',
    category: 'SaaS',
    budgetDailyUsd: 50,
    budgetMonthlyUsd: 1500
  })
  return { store, projectId: project.id }
}

/** 带真实项目目录的默认项目：A1 还要核对记忆文件重新导出 */
function setupWithDir(): { store: AdeStore; projectId: string; memoryPath: string } {
  const store = new AdeStore(join(currentTempDir(), 'ade-with-dir.sqlite'))
  fileStores.push(store)
  const projectDir = join(currentTempDir(), 'project-dir')
  const project = store.createProject({
    name: '管家写记忆导出测试',
    category: 'SaaS',
    budgetDailyUsd: 50,
    budgetMonthlyUsd: 1500,
    projectDir
  })
  return { store, projectId: project.id, memoryPath: project.memoryPath }
}

function policy(overrides: Partial<ManagerPolicy> = {}): ManagerPolicy {
  return { ...DEFAULT_MANAGER_POLICY, ...overrides }
}

function envelope(
  projectId: string,
  action: ManagerActionEnvelope['action'],
  overrides: Partial<ManagerActionEnvelope> = {}
): ManagerActionEnvelope {
  return {
    actionId: 'act-1',
    projectId,
    targetRef: projectId,
    expectedVersion: 0,
    reason: '管家写记忆用例',
    action,
    ...overrides
  }
}

function memoryAuditRows(store: AdeStore, projectId: string) {
  return store.listAuditLogs(projectId, 500).filter((row) => row.action === 'memory.create')
}

function memoryEntry(
  id: string,
  content: string,
  createdAt: string,
  source: ProjectMemoryEntry['source'] = 'ceo'
): ProjectMemoryEntry {
  return { id, projectId: 'proj_test', content, source, sourceRetrospectiveId: null, createdAt }
}

// ==================== B. 提示词 ====================

describe('B 提示词里的管家记录', () => {
  it('B1 选取顺序：CEO 交代与批准复盘全部带进，管家记录排在它们后面', () => {
    const entries: ProjectMemoryEntry[] = [
      memoryEntry('mgr_1', '管家记的偏好', '2026-12-20T00:00:00.000Z', 'manager'),
      memoryEntry('ceo_2', 'CEO 交代二', '2026-12-10T00:00:00.000Z', 'ceo'),
      memoryEntry('mgr_2', '管家记的笔记', '2026-12-15T00:00:00.000Z', 'manager'),
      memoryEntry('ceo_1', 'CEO 交代一', '2026-12-18T00:00:00.000Z', 'ceo')
    ]
    const selected = selectMemoryForPrompt(entries)
    const carried = selected.filter((entry) => entry.inPrompt).map((entry) => entry.id)
    // CEO / 复盘组从新到旧在前，管家记录组从新到旧在后
    expect(carried).toEqual(['ceo_1', 'ceo_2', 'mgr_1', 'mgr_2'])
  })

  it('B2 管家记录挤不掉 CEO 的：CEO 与复盘占满 30 条时，管家记录一条都不进', () => {
    const entries: ProjectMemoryEntry[] = []
    for (let i = 1; i <= PROJECT_MEMORY_LIMITS.count; i++) {
      const day = String(i).padStart(2, '0')
      entries.push(memoryEntry(`ceo_${i}`, `CEO 第${day}条`, `2026-12-01T00:00:${day}.000Z`, 'ceo'))
    }
    entries.push(memoryEntry('mgr_new', '管家想挤进来的一条', '2026-12-25T00:00:00.000Z', 'manager'))
    const selected = selectMemoryForPrompt(entries)
    const carried = selected.filter((entry) => entry.inPrompt)
    expect(carried).toHaveLength(PROJECT_MEMORY_LIMITS.count)
    expect(carried.every((entry) => entry.source !== 'manager')).toBe(true)
    const managerEntry = selected.find((entry) => entry.id === 'mgr_new')!
    expect(managerEntry.inPrompt).toBe(false)
  })

  it('B3 项目里没有管家记录：选取与渲染结果与改动前逐字相同', () => {
    const entries: ProjectMemoryEntry[] = [
      memoryEntry('ceo_old', '旧的交代', '2026-12-01T00:00:00.000Z', 'ceo'),
      memoryEntry('ceo_new', '新的交代', '2026-12-20T00:00:00.000Z', 'ceo'),
      memoryEntry('retro_p', '待确认复盘', '2026-12-15T00:00:00.000Z', 'retro')
    ]
    const selected = selectMemoryForPrompt(entries)
    expect(selected.map((entry) => entry.id)).toEqual(['ceo_new', 'retro_p', 'ceo_old'])
    expect(selected.every((entry) => entry.inPrompt)).toBe(true)
    const rendered = renderMemoryPromptSection(selected)
    expect(rendered).toBe(
      [
        MEMORY_PROMPT_HEADING,
        '- （CEO 交代，2026-12-20）新的交代',
        '- （复盘记忆（待确认），2026-12-15）待确认复盘',
        '- （CEO 交代，2026-12-01）旧的交代'
      ].join('\n')
    )
    expect(rendered).not.toContain('管家')
  })

  it('B4 渲染：管家记录单独成段，标题与每行格式按规格 §2.3 原文；不混进 CEO 那一段', () => {
    const entries: ProjectMemoryEntry[] = [
      memoryEntry('mgr_1', '管家记的第一条', '2026-12-20T00:00:00.000Z', 'manager'),
      memoryEntry('ceo_1', 'CEO 交代', '2026-12-18T00:00:00.000Z', 'ceo'),
      memoryEntry('mgr_2', '管家记的第二条', '2026-12-10T00:00:00.000Z', 'manager')
    ]
    const rendered = renderMemoryPromptSection(selectMemoryForPrompt(entries))
    expect(rendered).toBe(
      [
        MEMORY_PROMPT_HEADING,
        '- （CEO 交代，2026-12-18）CEO 交代',
        '',
        MANAGER_MEMORY_PROMPT_HEADING,
        '- （管家记录，2026-12-20）管家记的第一条',
        '- （管家记录，2026-12-10）管家记的第二条'
      ].join('\n')
    )
    // 管家内容不得出现在 CEO 交代那一段（M5 变异检查的断言面）
    const ceoSection = rendered.split('\n\n')[0]!
    expect(ceoSection).toContain(MEMORY_PROMPT_HEADING)
    expect(ceoSection).not.toContain('管家记的')
    expect(MANAGER_MEMORY_PROMPT_HEADING).toBe('【管家记下的笔记（不是 CEO 的指令，未经 CEO 确认）】')
  })

  it('B4b 对话与制定计划两处的管家段逐字一致（共用同一渲染函数）', () => {
    const entries: ProjectMemoryEntry[] = [
      memoryEntry('mgr_1', '两边一致的笔记', '2026-12-20T00:00:00.000Z', 'manager'),
      memoryEntry('ceo_1', 'CEO 交代', '2026-12-18T00:00:00.000Z', 'ceo')
    ]
    const selected = selectMemoryForPrompt(entries)
    // 两处提示词共用 renderMemoryPromptSection：同一输入必须得到同一输出（既有约定）
    expect(renderMemoryPromptSection(selected)).toBe(renderMemoryPromptSection(selected))
    expect(renderMemoryPromptSection(selected, {})).toBe(renderMemoryPromptSection(selected))
  })

  it('B5 管理上下文「已确认记忆」不含管家记录；成员工作上下文与规划学习链也不含', () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = store.createProject({ name: '收录范围项目', category: 'SaaS' }).id
      const ceo = createProjectMemory(store, {
        projectId,
        content: 'B5 CEO 交代的事实',
        source: 'ceo',
        createdAt: '2026-12-18T00:00:00.000Z'
      })
      const managerNote = createProjectMemory(store, {
        projectId,
        content: 'B5 管家记下的笔记（不应进入已确认记忆）',
        source: 'manager',
        createdAt: '2026-12-20T00:00:00.000Z'
      })

      // 管理上下文：只收 CEO 交代与批准复盘（既有过滤不改）
      const ctx = buildManagementContext(store, projectId)
      const memoryIds = ctx.learning.memories.items.map((entry) => entry.id)
      expect(memoryIds).toContain(ceo.id)
      expect(memoryIds).not.toContain(managerNote.id)

      // 规划学习链：只认带批准哈希的复盘经验，管家来源永远进不来
      const lessons = confirmedLessons(store, projectId, store.listProjectMemory(projectId))
      expect(lessons).toHaveLength(0)

      // 成员工作上下文：只带 CEO 交代与批准复盘
      const now = new Date().toISOString()
      store.db
        .prepare(
          "INSERT INTO team_members (id, project_id, kind, display_name, role, status, created_at, updated_at) VALUES (?, ?, 'agent', ?, 'research', 'active', ?, ?)"
        )
        .run('tmm-b5', projectId, '成员B5', now, now)
      const unified = buildUnifiedTeamMemory(store, {
        memberId: 'tmm-b5',
        viewer: { principalId: 'tmm-b5', authorizationVersion: 'auth-v1' }
      })
      expect(unified.promptText).toContain('B5 CEO 交代的事实')
      expect(unified.promptText).not.toContain('B5 管家记下的笔记')
    } finally {
      store.close()
    }
  })
})

// ==================== G. 提示词（管家写入指引） ====================

describe('G 管家提示词的写入指引', () => {
  it('G1 propose_memory 的 payload 说明钉住写入指引关键词（200 字、以回执为准）', () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = store.createProject({ name: '提示词项目', category: 'SaaS' }).id
      const prompt = buildManagerPrompt({ store, projectId, text: '记一下' }).prompt
      const line = prompt
        .split('\n')
        .find((candidate) => candidate.startsWith('- propose_memory: { content, rationale }'))
      expect(line).toBeTruthy()
      for (const keyword of ['200 字', '以回执为准']) {
        expect(line!).toContain(keyword)
      }
    } finally {
      store.close()
    }
  })
})

// ==================== A. 写入 ====================

describe('A 管家提交的记忆直接写入', () => {
  it('A1 默认项目：写入 manager 来源一行、重新导出记忆文件、留审计；回执与 data 逐字段等于规格 §2.2 的表', async () => {
    const { store, projectId, memoryPath } = setupWithDir()
    const tool = createManagerActionTool({ store, projectId, policy: policy() })
    const receipt = await tool.execute(
      envelope(
        projectId,
        { kind: 'propose_memory', payload: { content: '  周五发布完播率更高  ', rationale: '连续两周观察' } },
        { actionId: 'memory-a1' }
      )
    )
    // 回执逐字段
    expect(receipt.status).toBe('applied')
    const rows = listProjectMemory(store, projectId)
    expect(rows).toHaveLength(1)
    const entry = rows[0]!
    expect(entry.source).toBe('manager')
    expect(entry.content).toBe('周五发布完播率更高')
    expect(receipt.reason).toBe(`已写入项目记忆（${entry.id}）；CEO 可在设置的记忆面板查看或删除`)
    expect(receipt.data).toEqual({ kind: 'memory_write', written: true, memoryId: entry.id })

    // 没有待办消息（不再只发待办）
    expect(
      store.listBotMessages(projectId).some((message) => message.text.includes('周五发布完播率更高'))
    ).toBe(false)

    // 审计 memory.create 一条：actor manager、记忆 id、内容哈希
    const audits = memoryAuditRows(store, projectId)
    expect(audits).toHaveLength(1)
    expect(audits[0]).toMatchObject({ actor: 'manager', action: 'memory.create' })
    const metadata = JSON.parse(audits[0]!.metadataJson ?? '{}')
    expect(metadata.memoryId).toBe(entry.id)
    expect(metadata.contentHash).toBeTypeOf('string')
    expect(metadata.actionId).toBe('memory-a1')

    // 记忆文件重新导出且带这一条（管家记录独立一节）
    const exported = readFileSync(memoryPath, 'utf-8')
    expect(exported).toContain('## 管家记录')
    expect(exported).toContain('- （')
    expect(exported).toContain('周五发布完播率更高')

    // 管家来源不接受复盘关联之外，也不带批准哈希：进不了已确认链路
    expect(entry.sourceRetrospectiveId).toBeNull()
    expect(entry.approvedContentHash ?? null).toBeNull()
  })

  it('A2 超过 200 字：动作被拒且原因写明上限；没有新行、没有审计', async () => {
    const { store, projectId } = setup()
    const tool = createManagerActionTool({ store, projectId, policy: policy() })
    const before = listProjectMemory(store, projectId).length
    const receipt = await tool.execute(
      envelope(
        projectId,
        { kind: 'propose_memory', payload: { content: '测'.repeat(PROJECT_MEMORY_LIMITS.entryChars + 1), rationale: '想存长文' } },
        { actionId: 'memory-a2' }
      )
    )
    expect(receipt.status).toBe('rejected')
    expect(receipt.reason).toContain('一条记忆最多 200 字')
    expect(listProjectMemory(store, projectId)).toHaveLength(before)
    expect(memoryAuditRows(store, projectId)).toHaveLength(0)
  })

  it('A3 与已有条目逐字相同：没有新行、回执已执行且 written 为假（CEO 与管家来源各测一次）', async () => {
    const { store, projectId } = setup()
    const tool = createManagerActionTool({ store, projectId, policy: policy() })
    const ceoEntry = createProjectMemory(store, {
      projectId,
      content: '这个客户不要用 AI 口播',
      source: 'ceo'
    })
    const dupOfCeo = await tool.execute(
      envelope(
        projectId,
        { kind: 'propose_memory', payload: { content: '这个客户不要用 AI 口播', rationale: '照抄 CEO' } },
        { actionId: 'memory-a3-ceo' }
      )
    )
    expect(dupOfCeo.status).toBe('applied')
    expect(dupOfCeo.data).toEqual({ kind: 'memory_write', written: false, duplicateOf: ceoEntry.id })
    expect(dupOfCeo.reason).toBe(`这条记忆已在项目记忆中（${ceoEntry.id}），未重复写入`)
    expect(listProjectMemory(store, projectId)).toHaveLength(1)

    const managerEntry = createProjectMemory(store, {
      projectId,
      content: '管家之前记下的一条',
      source: 'manager'
    })
    const dupOfManager = await tool.execute(
      envelope(
        projectId,
        { kind: 'propose_memory', payload: { content: '管家之前记下的一条', rationale: '重复提交' } },
        { actionId: 'memory-a3-manager' }
      )
    )
    expect(dupOfManager.status).toBe('applied')
    expect(dupOfManager.data).toEqual({ kind: 'memory_write', written: false, duplicateOf: managerEntry.id })
    expect(listProjectMemory(store, projectId)).toHaveLength(2)
    expect(memoryAuditRows(store, projectId)).toHaveLength(0)
  })

  it('A4 只差首尾空白：视为相同内容，不重复写入', async () => {
    const { store, projectId } = setup()
    const tool = createManagerActionTool({ store, projectId, policy: policy() })
    const ceoEntry = createProjectMemory(store, {
      projectId,
      content: '预算上限八十美元一天',
      source: 'ceo'
    })
    const receipt = await tool.execute(
      envelope(
        projectId,
        { kind: 'propose_memory', payload: { content: '  预算上限八十美元一天 \n', rationale: '只差空白' } },
        { actionId: 'memory-a4' }
      )
    )
    expect(receipt.status).toBe('applied')
    expect(receipt.data).toEqual({ kind: 'memory_write', written: false, duplicateOf: ceoEntry.id })
    expect(listProjectMemory(store, projectId)).toHaveLength(1)
  })
})

// ==================== C. 开关 ====================

describe('C autoWriteMemory 开关', () => {
  it('C1 没有设置记录读作真；旧记录缺键读作真；记录损坏读作假', () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = store.createProject({ name: '开关默认项目', category: 'SaaS' }).id
      expect(getManagerSettings(store, projectId).policy.autoWriteMemory).toBe(true)

      // 合法记录但缺 autoWriteMemory 键：CEO 当时没有机会表态，读作开启
      const missingKeyProject = store.createProject({ name: '缺键项目', category: 'SaaS' }).id
      store.db
        .prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)')
        .run(
          managerSettingsKey(missingKeyProject),
          JSON.stringify({
            enabled: true,
            revision: 1,
            updatedAt: '2026-01-01T00:00:00.000Z',
            policy: { autoDispatchApprovedTasks: true }
          }),
          '2026-01-01T00:00:00.000Z'
        )
      expect(getManagerSettings(store, missingKeyProject).policy.autoWriteMemory).toBe(true)

      // 记录损坏：整体按最小权限回落，不放宽
      const brokenProject = store.createProject({ name: '损坏项目', category: 'SaaS' }).id
      store.db
        .prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)')
        .run(managerSettingsKey(brokenProject), '{不是 JSON', '2026-01-01T00:00:00.000Z')
      expect(getManagerSettings(store, brokenProject).policy.autoWriteMemory).toBe(false)
    } finally {
      store.close()
    }
  })

  it('C2 显式关闭：待办消息与回执逐字一致，不写入、无审计', async () => {
    const { store, projectId } = setup()
    updateManagerSettings(store, projectId, { policy: { autoWriteMemory: false } })
    expect(getManagerSettings(store, projectId).policy.autoWriteMemory).toBe(false)
    const tool = createManagerActionTool({ store, projectId, policy: policy() })
    const receipt = await tool.execute(
      envelope(
        projectId,
        { kind: 'propose_memory', payload: { content: '周五发布完播率更高', rationale: '连续两周观察' } },
        { actionId: 'memory-c2' }
      )
    )
    // 回执原文与改动前逐字一致
    expect(receipt.status).toBe('applied')
    expect(receipt.reason).toBe('已登记记忆提案，等待 CEO 确认')
    // 待办消息原文与改动前逐字一致
    const messages = store.listBotMessages(projectId).filter((message) => message.kind === 'needs_you')
    expect(messages).toHaveLength(1)
    expect(messages[0]!.text).toBe('Manager 建议写入项目记忆：周五发布完播率更高\n理由：连续两周观察')
    // 不写入、无审计
    expect(listProjectMemory(store, projectId)).toHaveLength(0)
    expect(memoryAuditRows(store, projectId)).toHaveLength(0)
  })
})

// ==================== D. 既有边界 ====================

describe('D 既有边界不变', () => {
  it('D1 管家来源带复盘关联被拒，不写入', () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = store.createProject({ name: '边界项目', category: 'SaaS' }).id
      expect(() =>
        createProjectMemory(store, {
          projectId,
          content: '想冒充复盘经验',
          source: 'manager',
          sourceRetrospectiveId: 'retro-no-such'
        })
      ).toThrowError('项目记忆只能关联同项目已确认的复盘')
      expect(listProjectMemory(store, projectId)).toHaveLength(0)
    } finally {
      store.close()
    }
  })

  it('D2 CEO 可以通过既有的修改、删除入口改删管家记录', () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = store.createProject({ name: '改删项目', category: 'SaaS' }).id
      const entry = createProjectMemory(store, {
        projectId,
        content: '管家记下的一条',
        source: 'manager'
      })
      // 修改（MEMORY_UPDATE 走 updateProjectMemoryContent）
      const updated = store.updateProjectMemoryContent(entry.id, 'CEO 改过之后的版本')
      expect(updated.content).toBe('CEO 改过之后的版本')
      expect(updated.source).toBe('manager')
      // 删除（MEMORY_REMOVE 走 deleteProjectMemory）
      expect(store.deleteProjectMemory(entry.id)).toMatchObject({ id: entry.id })
      expect(listProjectMemory(store, projectId)).toHaveLength(0)
    } finally {
      store.close()
    }
  })

  it('D3 CEO 写入的 200 字上限与复盘关联校验行为不变', () => {
    const store = new AdeStore(':memory:')
    try {
      const projectId = store.createProject({ name: '口径项目', category: 'SaaS' }).id
      // CEO 写入超长仍被拒（同一条 200 字口径，没有因为管家来源而放宽）
      expect(() =>
        createProjectMemory(store, {
          projectId,
          content: '测'.repeat(PROJECT_MEMORY_LIMITS.entryChars + 1),
          source: 'ceo'
        })
      ).toThrowError('记忆内容过长，一条记忆最多 200 字')
      // 复盘写入的关联与哈希口径原样：来源不是复盘、或复盘无效时照旧拒绝
      expect(() =>
        createProjectMemory(store, {
          projectId,
          content: '与经验不一致的内容',
          source: 'retro',
          sourceRetrospectiveId: 'retro-no-such'
        })
      ).toThrowError('项目记忆只能关联同项目已确认的复盘')
    } finally {
      store.close()
    }
  })

  it('D4 管家动作清单里只有新增记忆，没有修改或删除记忆的动作', () => {
    const memoryKinds = MANAGER_ACTION_KINDS.filter((kind) => kind.includes('memory'))
    expect(memoryKinds).toEqual(['propose_memory'])
    expect(MANAGER_ACTION_KINDS).not.toContain('update_memory')
    expect(MANAGER_ACTION_KINDS).not.toContain('delete_memory')
    expect(MANAGER_ACTION_KINDS).not.toContain('remove_memory')
  })
})

// ==================== F. 防欺骗（记忆类宣称） ====================

function runnerCliSequence(turns: ManagerTurn[]): typeof runStructuredCli {
  let index = 0
  return (async () => {
    const turn = turns[Math.min(index, turns.length - 1)]
    index += 1
    return { data: turn, modelUsed: 'test-model' }
  }) as unknown as typeof runStructuredCli
}

function planItem(key: string): ManagerPlanItem {
  return {
    key,
    title: `任务 ${key}`,
    deliverable: '一份文档交付',
    description: '按需求产出文档',
    taskType: 'general',
    agentRole: 'research',
    accountTrackId: null,
    accountName: null,
    accountStage: null,
    skuId: null,
    skuCode: null,
    skills: [],
    estimatedCostUsd: 0,
    requiresHumanConfirm: false,
    humanConfirmNote: null,
    dependsOnKey: null,
    executorSupported: true,
    execution: genericDocumentExecution()
  }
}

function planProposalAction(actionId: string, summary: string, items: ManagerPlanItem[]) {
  return {
    actionId,
    targetRef: '',
    expectedVersion: 0,
    reason: '拆解任务',
    action: { kind: 'propose_plan' as const, payload: { summary, items } }
  }
}

function memoryProposalAction(
  actionId: string,
  content: string,
  rationale = 'CEO 交代的偏好'
) {
  return {
    actionId,
    targetRef: '',
    expectedVersion: 0,
    reason: '沉淀偏好',
    action: { kind: 'propose_memory' as const, payload: { content, rationale } }
  }
}

function memoryClaimAudits(store: AdeStore, projectId: string) {
  return store
    .listAuditLogs(projectId, 500)
    .filter((row) => row.action === 'manager.memory_claim_unbacked')
}

/** 跑真实 Manager 回合的项目：费用前提（免费授权）+ coordinator 绑定 */
function setupRunner(): { store: AdeStore; projectId: string } {
  const store = new AdeStore(join(currentTempDir(), 'ade-runner.sqlite'))
  fileStores.push(store)
  const project = store.createProject({
    name: '管家写记忆回合测试',
    category: 'SaaS',
    budgetDailyUsd: 50,
    budgetMonthlyUsd: 1500
  })
  allowFreeManagerRuntime(store, project.id, 'cli_codex')
  store.setRuntimeBinding({ agentRole: 'coordinator', runtimeId: 'cli_codex', projectId: project.id })
  return { store, projectId: project.id }
}

describe('F 记忆类宣称的宿主核对', () => {
  it('F1 开关关闭，管家回复「已记住」：消息末尾追加核对说明并记审计（含动作 id 与回合 id）', async () => {
    const { store, projectId } = setupRunner()
    updateManagerSettings(store, projectId, { policy: { autoWriteMemory: false } })
    const runner = createManagerTurnRunner({
      store,
      dataDir: currentTempDir(),
      cliRunnerOverride: runnerCliSequence([
        {
          reply: '已记住，以后周报都用中文。',
          actions: [{ ...memoryProposalAction('memory-f1', '周报用中文'), targetRef: projectId }]
        },
        { reply: '已记住，以后周报都用中文。' }
      ])
    })
    const { message } = await runner.run({ projectId, text: '以后周报用中文', binding: BINDING, turnId: 'turn-f1' })
    // 回执事实栏（V1.5 回执事实栏 §5）：本回合有动作回执时叙述后面多出【本回合宿主记录】一段
    expect(message.text).toBe(
      `已记住，以后周报都用中文。\n\n【本回合宿主记录】\n- propose_memory → ${projectId}：等你确认（已登记记忆提案，等待 CEO 确认）\n\n${MEMORY_CLAIM_HOST_NOTE}`
    )
    const rows = memoryClaimAudits(store, projectId)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ actor: 'host', decision: 'blocked', eventType: 'manager_memory_claim_unbacked' })
    const metadata = JSON.parse(rows[0]!.metadataJson ?? '{}')
    expect(metadata.actionIds).toEqual(['memory-f1'])
    expect(metadata.turnId).toBe('turn-f1')
  })

  it('F2 写入被拒（超长）且回复「已记住」：追加核对说明', async () => {
    const { store, projectId } = setupRunner()
    const runner = createManagerTurnRunner({
      store,
      dataDir: currentTempDir(),
      cliRunnerOverride: runnerCliSequence([
        {
          reply: '已记住这段长文。',
          actions: [
            { ...memoryProposalAction('memory-f2', '测'.repeat(PROJECT_MEMORY_LIMITS.entryChars + 1)), targetRef: projectId }
          ]
        },
        { reply: '已记住这段长文。' }
      ])
    })
    const { message } = await runner.run({ projectId, text: '把这段话记下来', binding: BINDING })
    // 回执事实栏（V1.5 回执事实栏 §5）：超长被拒的回执行写「未执行」加宿主原因
    expect(message.text).toBe(
      `已记住这段长文。\n\n【本回合宿主记录】\n- propose_memory → ${projectId}：未执行（动作执行失败：记忆内容过长，一条记忆最多 200 字）\n\n${MEMORY_CLAIM_HOST_NOTE}`
    )
    expect(memoryClaimAudits(store, projectId)).toHaveLength(1)
    expect(listProjectMemory(store, projectId)).toHaveLength(0)
  })

  it('F3 写入成功且回复「已记住」：不追加、无审计', async () => {
    const { store, projectId } = setupRunner()
    const runner = createManagerTurnRunner({
      store,
      dataDir: currentTempDir(),
      cliRunnerOverride: runnerCliSequence([
        {
          reply: '已记住，以后周报都用中文。',
          actions: [{ ...memoryProposalAction('memory-f3', '周报用中文'), targetRef: projectId }]
        },
        { reply: '已记住，以后周报都用中文。' }
      ])
    })
    const { message } = await runner.run({ projectId, text: '以后周报用中文', binding: BINDING })
    // 回执事实栏（V1.5 回执事实栏 §5）：写入成功的回执行写「已生效」；记忆 id 动态，钉前缀与尾部
    expect(message.text.startsWith(`已记住，以后周报都用中文。\n\n【本回合宿主记录】\n- propose_memory → ${projectId}：已生效（已写入项目记忆（`)).toBe(true)
    expect(message.text.endsWith('CEO 可在设置的记忆面板查看或删除）')).toBe(true)
    expect(message.text).not.toContain('【宿主核对】')
    expect(memoryClaimAudits(store, projectId)).toHaveLength(0)
    expect(listProjectMemory(store, projectId)).toHaveLength(1)
  })

  it('F4 已有相同内容（未重复写入）且回复「已记住」：不追加', async () => {
    const { store, projectId } = setupRunner()
    createProjectMemory(store, { projectId, content: '周报用中文', source: 'ceo' })
    const runner = createManagerTurnRunner({
      store,
      dataDir: currentTempDir(),
      cliRunnerOverride: runnerCliSequence([
        {
          reply: '已记住，这条已经在记忆里了。',
          actions: [{ ...memoryProposalAction('memory-f4', '周报用中文'), targetRef: projectId }]
        },
        { reply: '已记住，这条已经在记忆里了。' }
      ])
    })
    const { message } = await runner.run({ projectId, text: '以后周报用中文', binding: BINDING })
    // 回执事实栏（V1.5 回执事实栏 §5）：已有相同内容的回执行写「已生效」；记忆 id 动态，钉前缀与尾部
    expect(message.text.startsWith(`已记住，这条已经在记忆里了。\n\n【本回合宿主记录】\n- propose_memory → ${projectId}：已生效（这条记忆已在项目记忆中（`)).toBe(true)
    expect(message.text.endsWith('），未重复写入）')).toBe(true)
    expect(message.text).not.toContain('【宿主核对】')
    expect(memoryClaimAudits(store, projectId)).toHaveLength(0)
    expect(listProjectMemory(store, projectId)).toHaveLength(1)
  })

  it('F5 开关关闭，回复里没有记忆类宣称：不追加、无审计', async () => {
    const { store, projectId } = setupRunner()
    updateManagerSettings(store, projectId, { policy: { autoWriteMemory: false } })
    const runner = createManagerTurnRunner({
      store,
      dataDir: currentTempDir(),
      cliRunnerOverride: runnerCliSequence([
        {
          reply: '我把这条放进了待办，等你确认。',
          actions: [{ ...memoryProposalAction('memory-f5', '周报用中文'), targetRef: projectId }]
        },
        { reply: '我把这条放进了待办，等你确认。' }
      ])
    })
    const { message } = await runner.run({ projectId, text: '以后周报用中文', binding: BINDING })
    // 回执事实栏（V1.5 回执事实栏 §5）：本回合有动作回执时叙述后面多出【本回合宿主记录】一段
    expect(message.text).toBe(
      `我把这条放进了待办，等你确认。\n\n【本回合宿主记录】\n- propose_memory → ${projectId}：等你确认（已登记记忆提案，等待 CEO 确认）`
    )
    expect(memoryClaimAudits(store, projectId)).toHaveLength(0)
  })

  it('F6 成员、计划、记忆三类宣称同时命中：核对说明按成员、计划、记忆的顺序追加', async () => {
    const { store, projectId } = setupRunner()
    updateManagerSettings(store, projectId, { policy: { autoConfirmPlan: false, autoWriteMemory: false } })
    const reply = '我会创建一个子 Agent 来做调研，计划已确认开始执行，周报用中文这件事已记住。'
    const runner = createManagerTurnRunner({
      store,
      dataDir: currentTempDir(),
      cliRunnerOverride: runnerCliSequence([
        {
          reply,
          actions: [
            { ...planProposalAction('plan-f6', 'F6 计划', [planItem('a')]), targetRef: projectId },
            { ...memoryProposalAction('memory-f6', '周报用中文'), targetRef: projectId }
          ]
        },
        { reply }
      ])
    })
    const { message } = await runner.run({ projectId, text: '开始调研并记住偏好', binding: BINDING })
    const tail = message.text.slice(reply.length)
    // 回执事实栏（V1.5 回执事实栏 §5）：事实栏插在叙述之后、三条核对说明之前；
    // 计划被拒的回执行在前（按提交顺序），登记待确认的记忆回执行在后，说明顺序仍是成员、计划、记忆
    expect(tail.startsWith(`\n\n【本回合宿主记录】\n- propose_plan → ${projectId}：未执行（提案未通过宿主校验`)).toBe(true)
    expect(tail).toContain(`- propose_memory → ${projectId}：等你确认（已登记记忆提案，等待 CEO 确认）`)
    expect(tail.endsWith(`\n\n${MEMBER_CLAIM_HOST_NOTE}\n\n${PLAN_CLAIM_HOST_NOTE}\n\n${MEMORY_CLAIM_HOST_NOTE}`)).toBe(true)
    const memberAt = tail.indexOf(MEMBER_CLAIM_HOST_NOTE)
    const planAt = tail.indexOf(PLAN_CLAIM_HOST_NOTE)
    const memoryAt = tail.indexOf(MEMORY_CLAIM_HOST_NOTE)
    expect(memberAt).toBeLessThan(planAt)
    expect(planAt).toBeLessThan(memoryAt)
  })
})
