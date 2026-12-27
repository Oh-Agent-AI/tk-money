import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { probeAcpModelList } from '../src/utility/runtime/model-probes/acp-model-probe'
import { probeAgyModelsCli } from '../src/utility/runtime/model-probes/agy-models-probe'
import { listRuntimeModels } from '../src/utility/runtime/model-list'

/**
 * P3 本机真机模型目录探测（手动执行）：
 *   pnpm exec vitest run --config scripts/vitest.p3.manual.config.mjs scripts/p3-model-probe.manual.test.ts
 * 不在 src/ 下，全量 pnpm test 不会拉起真机模型进程。
 * 已安装口径：codex 0.178.0、agy 1.6.4、bundled dsh；claude/gemini/mcode/kimi 本机未安装（不在此实测）。
 */
describe('P3 本机真机模型探测（手动验收）', () => {
  it('cli_codex 0.178.0：codex app-server model/list 实测返回模型与逐模型 effort', async () => {
    const startedAt = Date.now()
    const view = await listRuntimeModels('cli_codex', { force: true })
    const durationMs = Date.now() - startedAt
    const defaultModels = view.models.filter((m) => m.isDefault)
    const summary = {
      source: view.source,
      error: view.error,
      durationMs,
      modelCount: view.models.length,
      defaultModels: defaultModels.map((m) => m.id),
      firstFive: view.models.slice(0, 5).map((m) => ({
        id: m.id,
        label: m.label,
        effortOptions: m.effortOptions,
        defaultEffort: m.defaultEffort ?? null,
        serviceTiers: m.serviceTiers
      }))
    }
    console.log('[p3-manual] cli_codex:', JSON.stringify(summary, null, 2))
    expect(view.source).toBe('probed')
    expect(view.error).toBeNull()
    expect(view.models.length).toBeGreaterThan(0)
    expect(view.models.some((m) => (m.effortOptions?.length ?? 0) > 0)).toBe(true)
  }, 40_000)

  it('cli_agy 1.6.4：分别实测 ACP 宣告与 agy models，再实测 listRuntimeModels 聚合结果', async () => {
    let acpSummary: Record<string, unknown>
    const acpStart = Date.now()
    try {
      const acp = await probeAcpModelList('cli_agy', { timeoutMs: 20_000 })
      acpSummary = {
        ok: true,
        durationMs: Date.now() - acpStart,
        modelCount: acp.models.length,
        currentModelId: acp.currentModelId,
        effortOptions: acp.effortOptions,
        allIds: acp.models.map((m) => m.id)
      }
    } catch (error) {
      acpSummary = {
        ok: false,
        durationMs: Date.now() - acpStart,
        error: error instanceof Error ? error.message : String(error)
      }
    }

    let cliSummary: Record<string, unknown>
    const cliStart = Date.now()
    try {
      const cli = await probeAgyModelsCli({ timeoutMs: 15_000 })
      cliSummary = {
        ok: true,
        durationMs: Date.now() - cliStart,
        modelCount: cli.length,
        firstFiveIds: cli.slice(0, 5).map((m) => m.id)
      }
    } catch (error) {
      cliSummary = {
        ok: false,
        durationMs: Date.now() - cliStart,
        error: error instanceof Error ? error.message : String(error)
      }
    }

    const startedAt = Date.now()
    const view = await listRuntimeModels('cli_agy', { force: true })
    const durationMs = Date.now() - startedAt
    console.log(
      '[p3-manual] cli_agy sources:',
      JSON.stringify({ acp: acpSummary, cli: cliSummary }, null, 2)
    )
    console.log(
      '[p3-manual] cli_agy listRuntimeModels:',
      JSON.stringify(
        {
          source: view.source,
          error: view.error,
          durationMs,
          modelCount: view.models.length,
          firstFiveIds: view.models.slice(0, 5).map((m) => m.id)
        },
        null,
        2
      )
    )
    expect(view.source).toBe('probed')
    expect(view.models.length).toBeGreaterThan(0)
  }, 70_000)

  it('cli_dsh bundled：现有 DshAcpSession ACP 探测实测（成功或真实 error）', async () => {
    const startedAt = Date.now()
    const view = await listRuntimeModels('cli_dsh', { force: true })
    const durationMs = Date.now() - startedAt
    console.log(
      '[p3-manual] cli_dsh:',
      JSON.stringify(
        {
          source: view.source,
          durationMs,
          error: view.error,
          modelCount: view.models.length,
          modelIds: view.models.map((m) => m.id)
        },
        null,
        2
      )
    )
    expect(view.source === 'probed' ? view.error === null : typeof view.error === 'string').toBe(true)
  }, 45_000)

  it('cli_zcode / cli_gemini：确认返回 catalog + error:null 且不拉起子进程', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'p3-no-spawn-manual-'))
    try {
      const marker = join(dir, 'spawned.marker')
      const scriptPath = join(dir, 'fake.mjs')
      writeFileSync(scriptPath, `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(marker)}, 'spawned')\n`)
      const commandOverride = {
        executable: process.execPath,
        prefixArgs: [scriptPath],
        resolvedPath: scriptPath
      }
      for (const runtimeId of ['cli_zcode', 'cli_gemini'] as const) {
        const view = await listRuntimeModels(runtimeId, { force: true, commandOverride })
        console.log(
          `[p3-manual] ${runtimeId}:`,
          JSON.stringify({ source: view.source, error: view.error, modelCount: view.models.length })
        )
        expect(view.source).toBe('catalog')
        expect(view.error).toBeNull()
      }
      expect(existsSync(marker)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 15_000)
})
