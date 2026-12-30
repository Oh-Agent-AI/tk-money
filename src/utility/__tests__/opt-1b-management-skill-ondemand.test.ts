import { afterEach, describe, expect, it } from 'vitest'
import { AdeStore } from '../db/store'
import { buildManagerPrompt } from '../bot/manager-runtime'
import { executeManagerReadCall } from '../bot/manager-read-tools'
import { loadManagementSkills, MANAGEMENT_SKILL_IDS } from '../skills/management-skill-registry'
import path from 'node:path'

const stores: AdeStore[] = []
afterEach(() => {
  for (const store of stores.splice(0)) {
    try { store.close() } catch { /* already closed */ }
  }
})

function setup() {
  const store = new AdeStore(':memory:')
  stores.push(store)
  const projectId = store.createProject({ name: 'OPT-1B 技能按需加载', category: 'SaaS' }).id
  return { store, projectId }
}

const SKILLS_DIR = path.resolve(__dirname, '../../../skills')

describe('OPT-1B 管理技能按需加载', () => {
  it('普通跟进回合只注入目录桩，系统提示词明显短于全量正文注入', () => {
    const { store, projectId } = setup()
    const bundle = loadManagementSkills(path.join(SKILLS_DIR, 'management'))
    const fullBodies = bundle.skills.map((skill) => skill.content).join('\n')
    const followup = buildManagerPrompt({
      store,
      projectId,
      text: '继续跟进当前进度',
      skillsDir: SKILLS_DIR
    })
    expect(followup.prompt).toContain('【管理技能目录')
    expect(followup.skillAssembly.recommended).toEqual([])
    expect(followup.skillAssembly.sent.every((item) => item.delivery === 'stub')).toBe(true)
    expect(followup.skillAssembly.read).toEqual([])
    for (const skill of bundle.skills) {
      expect(followup.prompt).toContain(skill.id)
      expect(followup.prompt).toContain('何时读取：')
      expect(followup.prompt).not.toContain(skill.content)
    }
    expect(followup.prompt).toContain('安全红线常驻')
    expect(followup.prompt).toContain('发布、花费/扣费、删除任务或成员')
    const estimatedFull = followup.prompt.length + fullBodies.length
    expect(followup.prompt.length).toBeLessThan(estimatedFull * 0.85)
    expect(estimatedFull - followup.prompt.length).toBeGreaterThan(1500)
    expect(Math.round(fullBodies.length / 4)).toBeGreaterThan(400)
  })

  it('规划回合注入至多 1 篇相关技能全文，目录桩仍带触发条件', () => {
    const { store, projectId } = setup()
    const planning = buildManagerPrompt({
      store,
      projectId,
      text: '请制定计划并拆解任务',
      skillsDir: SKILLS_DIR
    })
    expect(planning.skillAssembly.recommended).toEqual(['task-decomposition'])
    expect(planning.skillAssembly.sent.filter((item) => item.delivery === 'full')).toEqual([
      { id: 'task-decomposition', delivery: 'full' }
    ])
    const skill = loadManagementSkills(path.join(SKILLS_DIR, 'management')).skills.find((item) => item.id === 'task-decomposition')!
    expect(planning.prompt).toContain(skill.content)
    for (const id of MANAGEMENT_SKILL_IDS) {
      expect(planning.prompt).toContain(`何时读取：`)
      expect(planning.prompt).toContain(id)
    }
  })

  it('read_management_skill 按需读取全文并记入实际读取审计', () => {
    const { store, projectId } = setup()
    const receipt = executeManagerReadCall(store, projectId, {
      callId: 'read-skill-1',
      tool: 'read_management_skill',
      input: { skillId: 'delivery-review' }
    }, { skillsDir: SKILLS_DIR })
    expect(receipt.status).toBe('ok')
    const result = receipt.result as { id: string; content: string; delivery: string }
    expect(result.id).toBe('delivery-review')
    expect(result.delivery).toBe('read')
    expect(result.content).toContain('交付验收与复盘')
    const audit = store.db
      .prepare("SELECT action, metadata_json FROM audit_logs WHERE action = 'manager.management_skill_read' ORDER BY created_at DESC LIMIT 1")
      .get() as { action: string; metadata_json: string } | undefined
    expect(audit?.action).toBe('manager.management_skill_read')
    expect(audit?.metadata_json).toContain('delivery-review')
  })
})
