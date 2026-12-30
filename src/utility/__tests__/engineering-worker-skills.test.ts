import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { genericDocumentExecution } from '../../shared/execution'
import { CODEX_WORKSPACE_ADAPTER_RUNTIME } from '../../shared/runtime-adapter-capability'
import { resolveSkillApplicability } from '../../shared/skill-applicability'
import { parseManagerAction } from '../bot/manager-actions'
import { buildPlanPreviewFromManagerProposal } from '../coordinator/manager-plan-preview'
import { confirmPlan } from '../coordinator/planner'
import { AdeStore } from '../db/store'
import { composeWorkerReferences, readSkillChunk } from '../executor/skill-prompt'
import { loadSkillsFromDir } from '../skills/skill-loader'

const skillIds = [
  'engineering-architecture-review',
  'engineering-surface-verification',
  'engineering-overnight-handoff'
]
const skillsDir = join(process.cwd(), 'skills')

describe('versioned Worker engineering methods', () => {
  it('loads each method once in the flat catalog alongside existing scoped guides', () => {
    const catalog = loadSkillsFromDir(skillsDir)
    const account = { platform: 'x', stage: 'warmup' }
    for (const id of skillIds) {
      const entries = catalog.filter((skill) => skill.id === id)
      expect(entries).toHaveLength(1)
      const [skill] = entries
      expect(skill).toMatchObject({
        filePath: join(skillsDir, `${id}.md`),
        scope: 'custom',
        version: '1.0.0',
        platforms: [],
        stages: []
      })
      expect(skill.content.length).toBeGreaterThan(0)
      expect(resolveSkillApplicability(skill, null)).toMatchObject({ applicable: true, accountless: true })
      expect(resolveSkillApplicability(skill, account)).toMatchObject({ applicable: true, accountless: false })
    }
    const existingGuide = catalog.find(({ id }) => id === 'research-competitor-teardown')!
    expect(resolveSkillApplicability(existingGuide, account).applicable).toBe(false)
    expect(resolveSkillApplicability(existingGuide, null).applicable).toBe(true)
  })

  it('carries the Manager selection into an accountless task and indexes other project methods for on-demand reading', () => {
    const catalog = loadSkillsFromDir(skillsDir)
    const [chosen, suggested, unlisted] = skillIds
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({
        name: '工程验收',
        category: '软件',
        businessProfile: { domain: 'saas_growth', skillIds: [suggested] }
      })
      store.setRuntimeBinding({
        projectId: project.id,
        agentRole: 'research',
        runtimeId: CODEX_WORKSPACE_ADAPTER_RUNTIME
      })
      const action = parseManagerAction({
        kind: 'propose_plan',
        payload: {
          summary: '调查交付链路',
          items: [{
            key: 'investigate',
            title: '调查交付链路',
            description: '追踪入口与状态边界',
            deliverable: '附证据的路径说明',
            taskType: 'research',
            agentRole: 'research',
            accountTrackId: null,
            skuId: null,
            skills: [chosen],
            estimatedCostUsd: 0,
            requiresHumanConfirm: false,
            humanConfirmNote: null,
            dependsOnKey: null,
            execution: genericDocumentExecution()
          }]
        }
      })
      if (!action.ok) throw new Error(action.reason)
      if (action.value.kind !== 'propose_plan') throw new Error('Expected a Manager plan proposal')

      const preview = buildPlanPreviewFromManagerProposal({
        store, projectId: project.id, proposal: action.value.payload, skills: catalog
      })
      expect(preview.items[0]).toMatchObject({
        accountTrackId: null,
        skills: [chosen],
        execution: { skillIds: [chosen] }
      })
      const confirmation = confirmPlan(store, { previewToken: preview.previewToken, projectId: project.id })
      expect(confirmation.createdTaskIds).toHaveLength(1)
      const task = store.getTask(confirmation.createdTaskIds[0])!
      expect(task).toMatchObject({ accountTrackId: null, skills: [chosen] })

      const worker = composeWorkerReferences(task, catalog, project, null, { allowSkillRead: true })
      expect(worker.references).toContainEqual(expect.objectContaining({
        id: chosen, version: '1.0.0', status: 'included', selectedBy: 'chosen'
      }))
      const document = worker.skillDocuments.find(({ id }) => id === suggested)!
      expect(worker.references).toContainEqual(expect.objectContaining({
        id: suggested, version: '1.0.0', status: 'indexed', selectedBy: 'domain_suggested',
        contentHash: document.contentHash
      }))
      expect(worker.text).toContain('skill_read')
      expect(worker.text).not.toContain(document.content)
      expect(worker.skillDocuments.some(({ id }) => id === unlisted)).toBe(false)
      expect(readSkillChunk(document, 0)).toMatchObject({
        skillId: suggested, content: document.content, contentHash: document.contentHash, eof: true
      })
    } finally {
      store.close()
    }
  })
})
