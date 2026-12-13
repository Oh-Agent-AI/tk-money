import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { RetroReport } from '../../shared/contracts'
import { AdeStore } from '../db/store'
import { approveRetroById } from '../okr/review'

// ==================== 复盘确认后重写 MEMORY.md（spec §6.2、§7.1） ====================
//
// 复盘是记忆的另一个来源：确认复盘时经验直接写进记忆列表，不经过 RPC 那一层，
// 所以这里要单独验一次「经验进列表的同时 MEMORY.md 也更新」。

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('复盘确认后重写 MEMORY.md', () => {
  it('确认复盘：经验进记忆列表，MEMORY.md 的「复盘经验」一节同步出现；重复确认不重复写', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-money-retro-memory-'))
    tempDirs.push(dir)
    const store = new AdeStore(join(dir, 'ade.sqlite'), dir)
    try {
      const project = store.createProject({ name: '复盘项目', category: '解压玩具' })
      const objective = store.createObjective({
        projectId: project.id,
        title: '首月跑通三条带货视频',
        cycleStart: '2026-11-01',
        cycleEnd: '2026-11-30',
        source: 'ceo'
      })
      // 只用到 lessons；其余各节与这里验的事无关
      const report = {
        lessons: ['开头三秒必须出现产品特写', '口播不要用 AI 声音']
      } as unknown as RetroReport
      const retro = store.createRetrospective({ objectiveId: objective.id, projectId: project.id, report })

      // 确认之前：MEMORY.md 已经有「复盘经验」一节，只是还没有条目
      const before = readFileSync(project.memoryPath, 'utf8')
      expect(before).toContain('## 复盘经验')
      expect(before).not.toContain('开头三秒必须出现产品特写')

      const approved = approveRetroById(store, retro.id)
      expect(approved.reviewStatus).toBe('approved')
      const entries = store.listProjectMemory(project.id)
      expect(entries.map((entry) => entry.source)).toEqual(['retro', 'retro'])
      expect(entries.map((entry) => entry.content).sort()).toEqual(
        ['口播不要用 AI 声音', '开头三秒必须出现产品特写'].sort()
      )

      const after = readFileSync(project.memoryPath, 'utf8')
      expect(after).toContain('## 复盘经验')
      expect(after).toContain('开头三秒必须出现产品特写')
      expect(after).toContain('口播不要用 AI 声音')
      // 经验不算 CEO 交代
      const ceoSection = after.split('## 复盘经验')[0]
      expect(ceoSection).not.toContain('开头三秒必须出现产品特写')

      // 再确认一次是幂等的：不重复写经验，文件也不变
      approveRetroById(store, retro.id)
      expect(store.listProjectMemory(project.id)).toHaveLength(2)
      expect(readFileSync(project.memoryPath, 'utf8')).toBe(after)
    } finally {
      store.close()
    }
  })
})
