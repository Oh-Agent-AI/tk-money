import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runTaskExecutor } from '../executor/task-executor'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { AdeStore } from '../db/store'
import { getToolSpec } from '../tools/tool-registry'

let tempDir: string

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'ade-hc03-compliance-'))
})

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true })
})

describe('HC-03 warmup 合规复核可以读取关联 SKU 的内部产物', () => {
  it('warmup 账号的合规任务引用 SKU、无可发布文案时不被误拦，仍完成产物可读性与查重初筛', async () => {
    const store = new AdeStore(':memory:')
    try {
      const project = store.createProject({ name: 'HC-03 合规', category: '解压玩具' })
      const account = store.createAccountTrack({
        projectId: project.id,
        name: 'TK-HC03-Warmup',
        platform: 'tiktok',
        accountKind: 'tiktok_marketing',
        stage: 'warmup'
      })
      const sku = store.createSku({ projectId: project.id, code: 'HC03-SKU', name: '商品资料', tier: 'A' })
      store.setRuntimeBinding({ agentRole: 'compliance', runtimeId: 'local_builtin', projectId: project.id })
      const task = store.createTask({
        projectId: project.id,
        accountTrackId: account.id,
        skuId: sku.id,
        taskType: 'compliance',
        agentRole: 'compliance',
        title: '养号期内部商品素材复核'
      })
      const filePath = join(tempDir, 'clip.mp4')
      writeFileSync(filePath, 'verified-video-fixture-for-compliance')
      const video = store.createAsset({
        projectId: project.id,
        skuId: sku.id,
        taskId: task.id,
        kind: 'generated_video',
        filePath,
        sha256: createHash('sha256').update(readFileSync(filePath)).digest('hex'),
        verificationStatus: 'verified',
        durationMs: 15_000,
        versionNo: 1
      })
      store.updateTask({ taskId: task.id, targetArtifactId: video.id, actor: 'compliance' })
      const result = await runTaskExecutor({
        store,
        guardrails: new GuardrailEngine(store, getToolSpec),
        dataDir: tempDir,
        taskId: task.id
      })
      expect(result.run.status, result.run.errorMessage ?? undefined).toBe('succeeded')
      expect(result.task.status).toBe('review')
      expect(result.run.summary).toContain('合规初审通过')
    } finally {
      store.close()
    }
  })
})
