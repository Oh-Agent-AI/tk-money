import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type {
  AgentRun,
  PlanPreview,
  RuntimeBinding,
  RuntimeTestResult,
  SkillMeta,
  StoryboardBlueprint
} from '../../shared/contracts'
import { IPC_CHANNELS } from '../../shared/ipc'
import { confirmPlan, previewPlanWithRuntime } from '../coordinator/planner'
import { SCHEMA_SQL, SCHEMA_VERSION, applyMigrations } from '../db/schema'
import { AdeStore } from '../db/store'
import {
  cancelTaskRun,
  getExecutorCapabilities,
  runTaskExecutor
} from '../executor/task-executor'
import { GuardrailEngine } from '../guardrails/guardrail-engine'
import { createUtilityRuntime } from '../index'
import { runFastCloneReplication } from '../replication/four-a-bridge'
import { readRunLogTail, type StructuredCliRequest, type StructuredCliResult } from '../runtime/cli-runner'
import { setLocalProcessStopEvidence } from '../agent-session/stop-result'
import { createAbortError } from '../runtime/run-controller'
import { getToolSpec } from '../tools/tool-registry'

const execFileAsync = promisify(execFile)

const MOCK_SKILLS: SkillMeta[] = [
  'platform-tiktok',
  'platform-youtube-shorts',
  'category-toy',
  'research-competitor-teardown',
  'replication-fast-clone',
  'export-jianying-draft',
  'stage-warmup',
  'stage-conversion'
].map((id) => ({
  id,
  name: id,
  description: `Mock skill ${id}`,
  scope: 'custom',
  filePath: `/skills/${id}/SKILL.md`,
  platforms: ['tiktok', 'youtube_shorts'],
  stages: ['warmup', 'limited', 'selling', 'scaling'],
  content: `# ${id}`
}))

async function synthesizeTestVideo(outPath: string, durationSec = 2.5): Promise<void> {
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-f',
      'lavfi',
      '-i',
      `color=c=#1d4ed8:s=720x1280:r=30:d=${durationSec}`,
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=520:sample_rate=48000:duration=${durationSec}`,
      '-map',
      '0:v:0',
      '-map',
      '1:a:0',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '96k',
      outPath
    ],
    { timeout: 30_000, windowsHide: true }
  )
}

function buildV3Database(dbPath: string): void {
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA foreign_keys = ON;')
  db.exec('BEGIN;')
  db.exec(SCHEMA_SQL)

  // Apply only v1..v3 schema (without v4 runtime_bindings or agent_runs runtime columns)
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sprints (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      goal TEXT NOT NULL DEFAULT '',
      start_date TEXT NOT NULL,
      end_date TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL,
      closed_at TEXT
    );
    CREATE TABLE IF NOT EXISTS sprint_snapshots (
      id TEXT PRIMARY KEY,
      sprint_id TEXT NOT NULL REFERENCES sprints(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      goal TEXT NOT NULL DEFAULT '',
      start_date TEXT NOT NULL,
      end_date TEXT NOT NULL,
      delivered_artifact_count INTEGER NOT NULL DEFAULT 0,
      registered_publish_count INTEGER NOT NULL DEFAULT 0,
      completed_task_count INTEGER NOT NULL DEFAULT 0,
      carried_over_count INTEGER NOT NULL DEFAULT 0,
      returned_to_backlog_count INTEGER NOT NULL DEFAULT 0,
      cancelled_count INTEGER NOT NULL DEFAULT 0,
      snapshot_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_runs (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      agent_role TEXT NOT NULL,
      triggered_by TEXT NOT NULL DEFAULT 'user',
      status TEXT NOT NULL DEFAULT 'queued',
      input_version TEXT,
      summary TEXT,
      artifact_ids_json TEXT NOT NULL DEFAULT '[]',
      error_message TEXT,
      cost_usd REAL NOT NULL DEFAULT 0,
      retry_of_run_id TEXT REFERENCES agent_runs(id) ON DELETE SET NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT
    );
    CREATE TABLE IF NOT EXISTS publish_records (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      account_track_id TEXT NOT NULL REFERENCES account_tracks(id) ON DELETE CASCADE,
      artifact_id TEXT REFERENCES assets(id) ON DELETE SET NULL,
      platform TEXT NOT NULL,
      platform_content_id TEXT NOT NULL,
      published_url TEXT,
      source TEXT NOT NULL DEFAULT 'manual_registration',
      registered_by TEXT NOT NULL DEFAULT 'user',
      published_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(account_track_id, platform_content_id)
    );
    CREATE TABLE IF NOT EXISTS plan_confirmations (
      preview_token TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      task_ids_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );
  `)

  // Add v2 columns on core tables
  db.exec(`
    ALTER TABLE projects ADD COLUMN is_demo INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE assets ADD COLUMN task_id TEXT;
    ALTER TABLE assets ADD COLUMN run_id TEXT;
    ALTER TABLE assets ADD COLUMN version_no INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE assets ADD COLUMN input_hash TEXT;
    ALTER TABLE assets ADD COLUMN output_label TEXT;
    ALTER TABLE assets ADD COLUMN verification_status TEXT NOT NULL DEFAULT 'pending_verification';
    ALTER TABLE tasks ADD COLUMN benchmark_id TEXT;
    ALTER TABLE tasks ADD COLUMN sprint_id TEXT;
    ALTER TABLE tasks ADD COLUMN added_in_sprint INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE tasks ADD COLUMN task_type TEXT NOT NULL DEFAULT 'content';
    ALTER TABLE tasks ADD COLUMN deliverable TEXT NOT NULL DEFAULT '';
    ALTER TABLE tasks ADD COLUMN assignee TEXT NOT NULL DEFAULT '未指派';
    ALTER TABLE tasks ADD COLUMN priority TEXT NOT NULL DEFAULT 'P1';
    ALTER TABLE tasks ADD COLUMN blocked_reason TEXT;
    ALTER TABLE tasks ADD COLUMN acceptance_criteria_json TEXT NOT NULL DEFAULT '[]';
    ALTER TABLE tasks ADD COLUMN review_feedback TEXT;
    ALTER TABLE tasks ADD COLUMN publish_copy TEXT;
    ALTER TABLE tasks ADD COLUMN target_artifact_id TEXT;
    ALTER TABLE tasks ADD COLUMN is_demo INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE tasks ADD COLUMN started_at TEXT;
    ALTER TABLE tasks ADD COLUMN completed_at TEXT;
    ALTER TABLE approvals ADD COLUMN artifact_id TEXT;
    ALTER TABLE approvals ADD COLUMN copy_hash TEXT;
    ALTER TABLE approvals ADD COLUMN invalidated_reason TEXT;
    ALTER TABLE audit_logs ADD COLUMN event_type TEXT NOT NULL DEFAULT 'audit';
    ALTER TABLE audit_logs ADD COLUMN before_json TEXT;
    ALTER TABLE audit_logs ADD COLUMN after_json TEXT;
  `)

  const now = '2026-12-01T00:00:00.000Z'
  db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
    1,
    'base_schema_v1',
    now
  )
  db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
    2,
    'board_sprints_runs_publish_p0_v2',
    now
  )
  db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
    3,
    'legacy_demo_and_assets_backfill_v3',
    now
  )

  db.prepare(
    `INSERT INTO projects (
      id, name, market, category, budget_daily_usd, budget_monthly_usd,
      asset_root_dir, memory_path, status, is_demo, created_at, updated_at
    ) VALUES ('proj_v3', 'Legacy V3 Project', 'SEA', '解压玩具', 50, 1500, '', '', 'active', 0, ?, ?)`
  ).run(now, now)

  db.prepare(
    `INSERT INTO tasks (
      id, project_id, title, description, agent_role, skills_json, status,
      estimated_cost_usd, actual_cost_usd, retry_count, created_at, updated_at
    ) VALUES ('task_v3', 'proj_v3', 'V3 Research Task', 'desc', 'research', '[]', 'done', 0.5, 0.5, 0, ?, ?)`
  ).run(now, now)

  db.prepare(
    `INSERT INTO agent_runs (
      id, task_id, project_id, agent_role, triggered_by, status,
      summary, artifact_ids_json, cost_usd, started_at, finished_at
    ) VALUES ('run_v3_legacy', 'task_v3', 'proj_v3', 'research', 'user', 'succeeded', 'v3 ok', '[]', 0.5, ?, ?)`
  ).run(now, now)

  db.exec('COMMIT;')
  db.close()
}

describe('Schema v4, Runtime Bindings, CLI-Augmented Executor, Cancellation & Planner Integration', () => {
  let tempRoot: string
  let sampleVideoPath: string

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'tk-money-rt-int-'))
    sampleVideoPath = join(tempRoot, 'competitor_sample.mp4')
    await synthesizeTestVideo(sampleVideoPath, 2.5)
  }, 60_000)

  afterAll(() => {
    if (tempRoot && existsSync(tempRoot)) {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  it(
    'upgrades a v3 SQLite DB incrementally to the latest schema, preserving legacy agent_runs with runtimeId=local_builtin and creating runtime_bindings',
    () => {
    expect(SCHEMA_VERSION).toBe(72)

      const v3DbPath = join(tempRoot, 'legacy_v3.sqlite')
      buildV3Database(v3DbPath)

      // Run migrations directly twice to ensure idempotency
      const rawDb = new DatabaseSync(v3DbPath)
      applyMigrations(rawDb)
      applyMigrations(rawDb)
      const versions = (
        rawDb
          .prepare('SELECT version FROM schema_migrations ORDER BY version ASC')
          .all() as Array<Record<string, unknown>>
      ).map((r) => Number(r.version))
      expect(versions).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72])
      const v23Migration = rawDb
        .prepare('SELECT name FROM schema_migrations WHERE version = 23')
        .get() as Record<string, unknown> | undefined
      expect(v23Migration?.name).toBe('cost_reservation_lifecycle_v23')
      const taskColumns = (
        rawDb.prepare('PRAGMA table_info(tasks)').all() as Array<Record<string, unknown>>
      ).map((column) => String(column.name))
      expect(taskColumns).toContain('execution_json')
      const legacyExecution = rawDb
        .prepare('SELECT execution_json FROM tasks WHERE id = ?')
        .get('task_v3') as { execution_json: string | null }
      expect(legacyExecution.execution_json).toBeNull()
      const botTables = (
        rawDb
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('bot_messages', 'bot_state') ORDER BY name ASC"
          )
          .all() as Array<Record<string, unknown>>
      ).map((r) => String(r.name))
      expect(botTables).toEqual(['bot_messages', 'bot_state'])
      const botMessageColumns = (
        rawDb.prepare('PRAGMA table_info(bot_messages)').all() as Array<
          Record<string, unknown>
        >
      ).map((c) => String(c.name))
      expect(botMessageColumns).toContain('acted_at')
      // v7：OKR 相关新表与新列必须存在
      const okrTables = (
        rawDb
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('objectives', 'key_results', 'kr_evaluations', 'retrospectives', 'project_memory') ORDER BY name ASC"
          )
          .all() as Array<Record<string, unknown>>
      ).map((r) => String(r.name))
      expect(okrTables).toEqual([
        'key_results',
        'kr_evaluations',
        'objectives',
        'project_memory',
        'retrospectives'
      ])
      expect(botMessageColumns).toContain('retro_id')
      // v8：项目 Bot 介绍、按项目的执行引擎覆盖两张新表，以及 bot_messages.generated_by / project_memory.source 新列
      const v8Tables = (
        rawDb
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('bot_profiles', 'project_runtime_bindings') ORDER BY name ASC"
          )
          .all() as Array<Record<string, unknown>>
      ).map((r) => String(r.name))
      expect(v8Tables).toEqual(['bot_profiles', 'project_runtime_bindings'])
      expect(botMessageColumns).toContain('generated_by')
      const memoryColumns = (
        rawDb.prepare('PRAGMA table_info(project_memory)').all() as Array<
          Record<string, unknown>
        >
      ).map((c) => String(c.name))
      expect(memoryColumns).toContain('source')
      const bindingColumns = (
        rawDb.prepare('PRAGMA table_info(project_runtime_bindings)').all() as Array<
          Record<string, unknown>
        >
      ).map((c) => String(c.name))
      expect(bindingColumns).toEqual(
        expect.arrayContaining([
          'project_id',
          'agent_role',
          'runtime_id',
          'model_override',
          'effort',
          'updated_at'
        ])
      )
      // v9：全局默认绑定表也要有 effort 列
      const globalBindingColumns = (
        rawDb.prepare('PRAGMA table_info(runtime_bindings)').all() as Array<
          Record<string, unknown>
        >
      ).map((c) => String(c.name))
      expect(globalBindingColumns).toContain('effort')
      // v10：常驻会话与事件流
      const v10Tables = (
        rawDb
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('agent_sessions', 'agent_session_events') ORDER BY name ASC"
          )
          .all() as Array<Record<string, unknown>>
      ).map((r) => String(r.name))
      expect(v10Tables).toEqual(['agent_session_events', 'agent_sessions'])
      const sessionColumns = (
        rawDb.prepare('PRAGMA table_info(agent_sessions)').all() as Array<
          Record<string, unknown>
        >
      ).map((c) => String(c.name))
      expect(sessionColumns).toEqual(
        expect.arrayContaining([
          'project_id',
          'agent_role',
          'runtime_id',
          'native_session_id',
          'model_override',
          'effort',
          'status',
          'last_active_at'
        ])
      )
      // v11：会话按界面分开（bot / panel）；v10 的旧记录在迁移里统一补成 panel
      expect(sessionColumns).toContain('surface')
      const surfaceColumn = (
        rawDb.prepare('PRAGMA table_info(agent_sessions)').all() as Array<Record<string, unknown>>
      ).find((c) => String(c.name) === 'surface')
      expect(surfaceColumn).toBeDefined()
      expect(Number(surfaceColumn!.notnull)).toBe(1)
      expect(String(surfaceColumn!.dflt_value).replace(/'/g, '')).toBe('panel')
      rawDb.close()

      const store = new AdeStore(v3DbPath, tempRoot)
      try {
        const legacyRun = store.getAgentRun('run_v3_legacy')
        expect(legacyRun).not.toBeNull()
        expect(legacyRun!.status).toBe('succeeded')
        expect(legacyRun!.runtimeId).toBe('local_builtin')
        expect(legacyRun!.modelUsed).toBeNull()
        expect(legacyRun!.logPath).toBeNull()

        // Default bindings return all 4 roles set to local_builtin
        const defaults = store.listRuntimeBindings()
        expect(defaults.map((b) => b.agentRole)).toEqual([
          'coordinator',
          'research',
          'creative',
          'compliance'
        ])
        expect(defaults.every((b) => b.runtimeId === 'local_builtin')).toBe(true)
        expect(defaults.every((b) => b.enableAiMediaGen === false)).toBe(true)
      } finally {
        store.close()
      }
    },
    30_000
  )

  it('round-trips setRuntimeBinding / listRuntimeBindings and records runtime_binding_updated Activity', () => {
    const store = new AdeStore(':memory:')
    try {
      const updated = store.setRuntimeBinding({
        agentRole: 'creative',
        runtimeId: 'cli_agy',
        modelOverride: 'gemini-3-pro',
        mediaRuntimeId: 'cli_mmx',
        enableAiMediaGen: true
      })

      expect(updated.agentRole).toBe('creative')
      expect(updated.runtimeId).toBe('cli_agy')
      expect(updated.modelOverride).toBe('gemini-3-pro')
      expect(updated.mediaRuntimeId).toBe('cli_mmx')
      expect(updated.enableAiMediaGen).toBe(true)
      expect(updated.updatedAt).toBeTruthy()

      const fetched = store.getRuntimeBinding('creative')
      expect(fetched).toEqual(updated)

      const allBindings = store.listRuntimeBindings()
      expect(allBindings).toHaveLength(4)
      expect(allBindings.find((b) => b.agentRole === 'creative')).toEqual(updated)
      expect(allBindings.find((b) => b.agentRole === 'research')?.runtimeId).toBe('local_builtin')

      // Upsert existing binding to change modelOverride back to null
      const reUpdated = store.setRuntimeBinding({
        agentRole: 'creative',
        runtimeId: 'cli_codex',
        modelOverride: '',
        mediaRuntimeId: null,
        enableAiMediaGen: false
      })
      expect(reUpdated.runtimeId).toBe('cli_codex')
      expect(reUpdated.modelOverride).toBeNull()
      expect(reUpdated.enableAiMediaGen).toBe(false)

      const logs = store.listAuditLogs(undefined, 20)
      const bindingLogs = logs.filter((l) => l.eventType === 'runtime_binding_updated')
      expect(bindingLogs.length).toBeGreaterThanOrEqual(2)
    } finally {
      store.close()
    }
  })

  it(
    'runs research, creative (with mmx fallback), and compliance via bound cli_agy + cliRunnerOverride, recording runtimeId, modelUsed, and readable logPath',
    async () => {
      const dataDir = join(tempRoot, 'cli-agy-exec')
      const store = new AdeStore(join(dataDir, 'ade.sqlite'), dataDir)
      const guardrails = new GuardrailEngine(store, getToolSpec)

      try {
        // Capabilities honestly expose supportsCancel: true for research/creative/compliance
        const caps = getExecutorCapabilities()
        expect(caps.find((c) => c.agentRole === 'research')?.supportsCancel).toBe(true)
        expect(caps.find((c) => c.agentRole === 'creative')?.supportsCancel).toBe(true)
        expect(caps.find((c) => c.agentRole === 'compliance')?.supportsCancel).toBe(true)
        expect(caps.find((c) => c.agentRole === 'channel_tiktok')?.supportsCancel).toBe(false)

        const project = store.createProject({
          name: 'CLI Agy Integration Project',
          market: 'SEA',
          category: '解压玩具'
        })
        const sku = store.createSku({
          projectId: project.id,
          code: 'TOY-AGY-01',
          name: '硅胶慢回弹小猫',
          tier: 'S',
          sellingPoints: ['3秒慢回弹', '食品级硅胶']
        })
        const account = store.createAccountTrack({
          projectId: project.id,
          name: 'TK-SEA-AGY-01',
          platform: 'tiktok',
          accountKind: 'tiktok_marketing',
          stage: 'selling'
        })
        const benchmark = store.createBenchmark({
          projectId: project.id,
          platform: 'tiktok',
          sourceUrl: sampleVideoPath,
          title: '爆款解压猫竞品',
          cloneMode: 'fast'
        })

        // Bind research, creative, compliance to cli_agy
        store.setRuntimeBinding({
          agentRole: 'research',
          runtimeId: 'cli_agy',
          modelOverride: 'agy-video-pro'
        })
        store.setRuntimeBinding({
          agentRole: 'creative',
          runtimeId: 'cli_agy',
          modelOverride: 'agy-copy-v1',
          mediaRuntimeId: 'cli_mmx',
          enableAiMediaGen: true
        })
        store.setRuntimeBinding({
          agentRole: 'compliance',
          runtimeId: 'cli_agy',
          modelOverride: 'agy-audit-v1'
        })

        // 1. Research task with cli_agy enrichment
        const capturedResearchReqs: StructuredCliRequest<unknown>[] = []
        const researchCliMock = async <T,>(
          req: StructuredCliRequest<T>
        ): Promise<StructuredCliResult<T>> => {
          capturedResearchReqs.push(req as StructuredCliRequest<unknown>)
          const payload = {
            hookSummary: 'AI增强钩子：0-1s 超近景慢回弹捏压反差，直接拉高完播率',
            pacingNotes: 'AI节奏建议：前2秒切3个微距角度，中段绑定工厂实拍',
            visualLock: {
              mustKeep: ['保留首屏特写挤压节奏', '保持 9:16 居中主体'],
              mustNot: ['禁止保留竞品水印与文字贴片'],
              postOnly: ['多语种字幕与小黄车角标']
            },
            shots: [
              {
                shotId: 'S01',
                visualDesc: 'AI增强画面：办公室工位特写，单手用力捏压慢回弹猫咪',
                scriptLine: '压力大到崩溃？捏一下这只3秒回弹小猫试试！',
                role: 'hook' as const,
                slotType: 'ai_generated' as const
              },
              {
                shotId: 'S02',
                visualDesc: 'AI增强画面：工厂实拍微距展示食品级硅胶表面纹理',
                scriptLine: '源头工厂直拍，食品级硅胶随便揉不变形！',
                role: 'product_demo' as const,
                slotType: 'factory_footage_slot' as const
              },
              {
                shotId: 'S03',
                visualDesc: 'AI增强画面：礼盒多色款式展示，底部留白给购物车锚点',
                scriptLine: '东南亚限时特惠就在左下角小黄车，立刻抢！',
                role: 'cta' as const,
                slotType: 'ai_generated' as const
              }
            ]
          }
          return {
            data: req.zodSchema.parse(payload),
            rawOutput: JSON.stringify(payload),
            modelUsed: 'agy-video-pro-2026',
            durationMs: 42
          }
        }

        const researchTask = store.createTask({
          projectId: project.id,
          skuId: sku.id,
          benchmarkId: benchmark.id,
          taskType: 'research',
          title: 'CLI 竞品拆解',
          agentRole: 'research'
        })

        const researchRes = await runTaskExecutor({
          store,
          guardrails,
          dataDir,
          taskId: researchTask.id,
          cliRunnerOverride: researchCliMock
        })

        expect(researchRes.run.status).toBe('succeeded')
        expect(researchRes.run.runtimeId).toBe('cli_agy')
        expect(researchRes.run.modelUsed).toBe('agy-video-pro-2026')
        expect(researchRes.run.logPath).toBeTruthy()
        expect(existsSync(researchRes.run.logPath!)).toBe(true)
        const researchLog = readRunLogTail(researchRes.run.logPath)
        expect(researchLog).toContain('runtime=cli_agy')
        expect(researchLog).toContain('[research] CLI enriched')

        // Verify addDirs (video dir + keyframes dir) and keyframes imagePaths were passed
        expect(capturedResearchReqs).toHaveLength(1)
        expect(capturedResearchReqs[0].runtimeId).toBe('cli_agy')
        expect(capturedResearchReqs[0].addDirs!.length).toBeGreaterThanOrEqual(2)
        expect(capturedResearchReqs[0].imagePaths!.length).toBeGreaterThan(0)

        // Verify blueprint in DB was genuinely enriched
        const enrichedBm = store.getBenchmark(benchmark.id)!
        const enrichedBp = JSON.parse(enrichedBm.blueprintJson!) as StoryboardBlueprint
        expect(enrichedBp.hookSummary).toContain('AI增强钩子')
        expect(enrichedBp.shots[0].scriptLine).toContain('3秒回弹小猫')
        expect(enrichedBp.shots[1].slotType).toBe('factory_footage_slot')
        // 如实标注：骨架仍是模板，镜头描述与口播由模型改写
        expect(enrichedBp.analysisSource).toBe('model_enriched')
        expect(researchRes.run.costUsd).toBeNull()
        expect(researchRes.run.summary).toMatch(
          /^已为竞品视频「爆款解压猫竞品」抽取 \d+ 帧；分镜骨架按片长套用模板，3 镜的画面描述与口播由 cli_agy \/ agy-video-pro-2026 根据关键帧改写$/
        )
        const researchEvidence = store.listTaskArtifacts(researchTask.id)
        expect(researchEvidence).toHaveLength(1)
        expect(researchEvidence[0].outputLabel).toBe(
          '抽帧证据与分镜蓝图（骨架为模板，镜头描述由 cli_agy 改写）'
        )

        // 2. Creative task: polishes script via CLI + attempts mmx.
        //    先只给工厂实拍槽位 S02 绑定真实素材：前置扫描放行，S01/S03 走 MMX 且必然失败，
        //    占位成片必须被拒绝并转 needs_you，绝不登记成资产。
        const creativeCliMock = async <T,>(
          req: StructuredCliRequest<T>
        ): Promise<StructuredCliResult<T>> => {
          const payload = {
            hookSummary: '润色后东南亚爆款钩子：工位解压3秒慢回弹',
            shots: enrichedBp.shots.map((s) => ({
              shotId: s.shotId,
              visualDesc: `[SEA本地化] ${s.visualDesc}`,
              scriptLine: `[SEA爆款口播] ${s.scriptLine}`
            }))
          }
          return {
            data: req.zodSchema.parse(payload),
            rawOutput: JSON.stringify(payload),
            modelUsed: 'agy-copy-v1-live',
            durationMs: 35
          }
        }

        let mmxAttempts = 0
        const failingMmxMock = async () => {
          mmxAttempts += 1
          throw new Error('Simulated MiniMax quota limit')
        }

        const partialBoundBp: StoryboardBlueprint = {
          ...enrichedBp,
          shots: enrichedBp.shots.map((s) =>
            s.slotType === 'factory_footage_slot' ? { ...s, boundAssetPath: sampleVideoPath } : s
          )
        }
        store.updateBenchmarkBlueprint(benchmark.id, partialBoundBp)

        const creativeTask = store.createTask({
          projectId: project.id,
          accountTrackId: account.id,
          skuId: sku.id,
          benchmarkId: benchmark.id,
          taskType: 'content',
          title: 'CLI 润色 + 复刻导出',
          agentRole: 'creative'
        })

        const creativeFail = await runTaskExecutor({
          store,
          guardrails,
          dataDir,
          taskId: creativeTask.id,
          cliRunnerOverride: creativeCliMock,
          mmxGeneratorOverride: failingMmxMock
        })

        expect(creativeFail.run.status).toBe('failed')
        expect(creativeFail.task.status).toBe('needs_you')
        expect(creativeFail.task.blockedReason).toBe(
          '有 2 个镜头没有真实画面（S01、S03）：请为这些镜头绑定真实素材后重试'
        )
        expect(creativeFail.run.errorMessage).toBe(creativeFail.task.blockedReason)
        expect(creativeFail.run.costUsd).toBeNull()
        expect(creativeFail.task.targetArtifactId).toBeNull()
        expect(store.listTaskArtifacts(creativeTask.id)).toHaveLength(0)
        // MMX 确实为 S01/S03 尝试过并失败
        expect(mmxAttempts).toBeGreaterThanOrEqual(2)

        // Uninjected paid media must stop before the provider, even in the manual studio path.
        await expect(runFastCloneReplication({
          store,
          guardrails,
          dataDir,
          input: {
            projectId: project.id,
            benchmarkId: benchmark.id,
            enableAiMediaGen: true,
            mediaRuntimeId: 'cli_mmx',
            exportTarget: 'ffmpeg'
          }
        })).rejects.toThrow(/付费生成已暂停/)
        expect(store.listTaskArtifacts(creativeTask.id)).toHaveLength(0)

        // Direct runFastCloneReplication（默认 warn 策略）照常导出，但必须逐镜上报占位
        const directRepl = await runFastCloneReplication({
          store,
          guardrails,
          dataDir,
          input: {
            projectId: project.id,
            benchmarkId: benchmark.id,
            enableAiMediaGen: true,
            mediaRuntimeId: 'cli_mmx',
            exportTarget: 'ffmpeg'
          },
          mmxGeneratorOverride: failingMmxMock
        })
        expect(directRepl.mp4Path).toBeTruthy()
        expect(directRepl.warnings.some((w) => w.includes('MiniMax Hailuo'))).toBe(true)
        expect(directRepl.placeholderShotIds).toEqual(['S01', 'S03'])

        // 3. 全部镜头绑定真实素材后重试：执行器放行并给出如实的成功摘要
        store.updateBenchmarkBlueprint(benchmark.id, {
          ...partialBoundBp,
          shots: partialBoundBp.shots.map((s) => ({ ...s, boundAssetPath: sampleVideoPath }))
        })
        const creativeRes = await runTaskExecutor({
          store,
          guardrails,
          dataDir,
          taskId: creativeTask.id,
          retryOfRunId: creativeFail.run.id,
          cliRunnerOverride: creativeCliMock
        })

        expect(creativeRes.run.status).toBe('succeeded')
        expect(creativeRes.run.runtimeId).toBe('cli_agy')
        expect(creativeRes.run.modelUsed).toBe('agy-copy-v1-live')
        expect(creativeRes.task.status).toBe('review')
        expect(creativeRes.run.costUsd).toBeNull()
        // 成功摘要必须说清楚画面都是真实镜头，不能把没验证的草稿说成"成片与草稿"
        expect(creativeRes.run.summary).toContain('均为真实画面')
        expect(creativeRes.run.summary).toContain('待人工验收')
        expect(creativeRes.task.targetArtifactId).not.toBeNull()
        const acceptedCreative = store.reviewTask({
          taskId: creativeTask.id,
          decision: 'approve',
          feedback: '成片可接受'
        })
        expect(acceptedCreative.status).toBe('done')

        const polishedBp = JSON.parse(
          store.getBenchmark(benchmark.id)!.blueprintJson!
        ) as StoryboardBlueprint
        expect(polishedBp.shots[0].scriptLine).toContain('[SEA爆款口播]')

        // 3. Compliance task: first passes with cli_agy audit, then fails when AI detects watermark
        const complianceTask = store.createTask({
          projectId: project.id,
          accountTrackId: account.id,
          skuId: sku.id,
          parentTaskId: creativeTask.id,
          taskType: 'compliance',
          title: 'CLI 双层合规终审',
          publishCopy: '慢回弹小猫解压神器 #TikTokShop',
          agentRole: 'compliance'
        })

        const compliancePassMock = async <T,>(
          req: StructuredCliRequest<T>
        ): Promise<StructuredCliResult<T>> => {
          const payload = {
            passed: true,
            issues: [],
            hookScore: 88,
            summary: '前3秒构图冲击力强，无竞品水印与夸大功效表达'
          }
          return {
            data: req.zodSchema.parse(payload),
            rawOutput: JSON.stringify(payload),
            modelUsed: 'agy-audit-v1-live',
            durationMs: 28
          }
        }

        const compPass = await runTaskExecutor({
          store,
          guardrails,
          dataDir,
          taskId: complianceTask.id,
          cliRunnerOverride: compliancePassMock
        })
        expect(compPass.run.status).toBe('succeeded')
        expect(compPass.run.runtimeId).toBe('cli_agy')
        expect(compPass.run.modelUsed).toBe('agy-audit-v1-live')
        expect(compPass.run.logPath).toBeTruthy()
        expect(readRunLogTail(compPass.run.logPath)).toContain('hookScore=88')
        expect(compPass.task.status).toBe('review')
        expect(compPass.task.outputSummary).toContain('钩子评分 88/100')

        // AI compliance rejection combines into needs_you + failed run
        const complianceRejectMock = async <T,>(
          req: StructuredCliRequest<T>
        ): Promise<StructuredCliResult<T>> => {
          const payload = {
            passed: false,
            issues: ['第 2 秒右上角疑似残留竞品贴纸水印'],
            hookScore: 42,
            summary: '检测到竞品水印风险，建议重新替换 S01 镜头'
          }
          return {
            data: req.zodSchema.parse(payload),
            rawOutput: JSON.stringify(payload),
            modelUsed: 'agy-audit-v1-live',
            durationMs: 31
          }
        }

        const compReject = await runTaskExecutor({
          store,
          guardrails,
          dataDir,
          taskId: complianceTask.id,
          retryOfRunId: compPass.run.id,
          cliRunnerOverride: complianceRejectMock
        })
        expect(compReject.run.status).toBe('failed')
        expect(compReject.run.runtimeId).toBe('cli_agy')
        expect(compReject.run.modelUsed).toBe('agy-audit-v1-live')
        expect(compReject.task.status).toBe('needs_you')
        expect(compReject.task.blockedReason).toContain('竞品贴纸水印')
      } finally {
        store.close()
      }
    },
    90_000
  )

  it(
    'cancels an in-flight AgentRun via cancelTaskRun, transitions run to cancelled, and preserves prior artifacts without marking task failed',
    async () => {
      const dataDir = join(tempRoot, 'cancel-run-case')
      const store = new AdeStore(join(dataDir, 'ade.sqlite'), dataDir)
      const guardrails = new GuardrailEngine(store, getToolSpec)

      try {
        const project = store.createProject({
          name: 'Cancel Run Project',
          market: 'US',
          category: '解压玩具'
        })
        const benchmark = store.createBenchmark({
          projectId: project.id,
          platform: 'tiktok',
          sourceUrl: sampleVideoPath,
          title: '可取消拆解竞品',
          cloneMode: 'fast'
        })

        // Seed a prior artifact on the task so we can prove cancellation never corrupts or overwrites it
        const priorFilePath = join(dataDir, 'prior_evidence.jpg')
        writeFileSync(priorFilePath, 'prior-artifact-bytes', 'utf-8')

        const researchTask = store.createTask({
          projectId: project.id,
          benchmarkId: benchmark.id,
          taskType: 'research',
          title: '长耗时竞品拆解（将被取消）',
          agentRole: 'research'
        })
        const priorAsset = store.createAsset({
          projectId: project.id,
          taskId: researchTask.id,
          versionNo: 1,
          kind: 'product_image',
          filePath: priorFilePath,
          sha256: 'prior_sha_123',
          verificationStatus: 'verified'
        })
        store.updateTask({
          taskId: researchTask.id,
          targetArtifactId: priorAsset.id
        })

        store.setRuntimeBinding({
          agentRole: 'research',
          runtimeId: 'cli_codex',
          modelOverride: 'o4-mini'
        })

        let notifyStarted!: () => void
        const cliStarted = new Promise<void>((resolve) => {
          notifyStarted = resolve
        })

        const hangingCliMock = async <T,>(
          req: StructuredCliRequest<T>
        ): Promise<StructuredCliResult<T>> => {
          notifyStarted()
          // 模拟真实 cli-runner：子进程已启动且尚未退出；取消后确认子进程退出再拒绝。
          setLocalProcessStopEvidence(req.signal, {
            started: true,
            processExited: false,
            detail: '测试子进程已启动'
          })
          return await new Promise<StructuredCliResult<T>>((_resolve, reject) => {
            const abortWith = () => {
              setLocalProcessStopEvidence(req.signal, {
                started: true,
                processExited: true,
                detail: '测试子进程在取消后已退出'
              })
              reject(createAbortError('Cancelled by test'))
            }
            if (req.signal?.aborted) {
              abortWith()
              return
            }
            req.signal?.addEventListener('abort', abortWith, { once: true })
          })
        }

        const execPromise = runTaskExecutor({
          store,
          guardrails,
          dataDir,
          taskId: researchTask.id,
          cliRunnerOverride: hangingCliMock
        })

        // Wait until the CLI invocation is actively in-flight
        await cliStarted
        const inFlightRuns = store.listAgentRuns(researchTask.id)
        expect(inFlightRuns).toHaveLength(1)
        const activeRunId = inFlightRuns[0].id
        expect(inFlightRuns[0].status).toBe('running')

        // Cancel the active run：先持久化停止阻断并请求停止，不提前把 Run 标成 cancelled
        const cancelRes = cancelTaskRun(store, activeRunId)
        expect(cancelRes.cancelled).toBe(true)
        expect(cancelRes.run?.status).toBe('running')
        expect(cancelRes.run?.stopBlockedReason ?? '').toContain('停止未确认')

        // Await executor settlement
        const settled = await execPromise
        expect(settled.run.id).toBe(activeRunId)
        expect(settled.run.status).toBe('cancelled')
        expect(settled.run.runtimeId).toBe('cli_codex')

        // The cancelled run is finished. The task returns to todo instead of a phantom running
        // state; retryCount stays 0, errorMessage stays null, and the prior artifact is intact.
        expect(settled.task.status).toBe('todo')
        expect(settled.task.retryCount).toBe(0)
        expect(settled.task.errorMessage).toBeNull()
        expect(settled.task.targetArtifactId).toBe(priorAsset.id)
        expect(existsSync(priorFilePath)).toBe(true)

        // Verify run_cancelled Activity was logged
        const logs = store.listAuditLogs(project.id, 30, researchTask.id)
        expect(logs.some((l) => l.eventType === 'run_cancelled')).toBe(true)
      } finally {
        store.close()
      }
    },
    60_000
  )

  it('uses mocked CLI in previewPlanWithRuntime when coordinator is bound to cli_codex and rejects instead of downgrading when CLI throws', async () => {
    const dataDir = join(tempRoot, 'coord-runtime-case')
    const store = new AdeStore(join(dataDir, 'ade.sqlite'), dataDir)

    try {
      const project = store.createProject({
        name: 'Coordinator Runtime Project',
        market: 'SEA',
        category: '解压玩具'
      })
      const sku = store.createSku({
        projectId: project.id,
        code: 'TOY-CD-01',
        name: '磁力解压推牌',
        tier: 'S'
      })
      const sellingAcct = store.createAccountTrack({
        projectId: project.id,
        name: 'TK-Selling-Codex',
        platform: 'tiktok',
        accountKind: 'tiktok_marketing',
        stage: 'selling'
      })
      const warmupAcct = store.createAccountTrack({
        projectId: project.id,
        name: 'YT-Warmup-Codex',
        platform: 'youtube_shorts',
        accountKind: 'youtube_channel',
        stage: 'warmup'
      })

      store.setRuntimeBinding({
        agentRole: 'coordinator',
        runtimeId: 'cli_codex',
        modelOverride: 'gpt-5-codex'
      })

      // 1. The initial proposal is out of scope. The model must repair it before preview.
      let capturedRuntimeId = ''
      const repairPrompts: string[] = []
      const codexPlanMock = async <T,>(
        req: StructuredCliRequest<T>
      ): Promise<StructuredCliResult<T>> => {
        capturedRuntimeId = req.runtimeId
        repairPrompts.push(req.prompt)
        const payload = {
          summary: 'Codex 智能规划：优先为 TK-Selling-Codex 产出高完播快复刻与合规终审。',
          items: [
            {
              key: 'codex_creative_1',
              title: '[TK-Selling-Codex] 磁力推牌快复刻变体',
              deliverable: '成片 MP4 + 剪映草稿',
              description: '突出 CNC 金属声响与单手盲操特写',
              taskType: 'content' as const,
              agentRole: 'creative' as const,
              accountTrackId: sellingAcct.id,
              skuId: sku.id,
              skills: ['platform-tiktok', 'replication-fast-clone'],
              estimatedCostUsd: 1.25,
              requiresHumanConfirm: false,
              humanConfirmNote: null,
              dependsOnKey: null,
              execution: { mode: 'agent', executorId: 'video_replication', runtimeId: null, inputArtifactIds: [], expectedOutputs: [{ key: 'video', kind: 'video', required: true, acceptanceCriteria: [] }] }
            },
            {
              key: 'codex_compliance_1',
              title: '[TK-Selling-Codex] 挂车前合规终审',
              deliverable: '合规审核报告',
              description: '核验实物一致性与跨号防同质',
              taskType: 'compliance' as const,
              agentRole: 'compliance' as const,
              accountTrackId: sellingAcct.id,
              skuId: sku.id,
              skills: ['platform-tiktok'],
              estimatedCostUsd: 0.2,
              requiresHumanConfirm: false,
              humanConfirmNote: null,
              dependsOnKey: 'codex_creative_1',
              execution: { mode: 'agent', executorId: 'video_compliance', runtimeId: null, inputArtifactIds: [], expectedOutputs: [{ key: 'audit', kind: 'document', required: true, acceptanceCriteria: [] }] }
            },
            {
              key: 'out_of_scope_sneak',
              title: '[YT-Warmup-Codex] 范围外账号偷渡任务',
              deliverable: '不应出现',
              description: '应被底座护栏拦截',
              taskType: 'content' as const,
              agentRole: 'creative' as const,
              accountTrackId: warmupAcct.id,
              skuId: sku.id,
              skills: ['platform-youtube-shorts'],
              estimatedCostUsd: 0.5,
              requiresHumanConfirm: false,
              humanConfirmNote: null,
              dependsOnKey: null,
              execution: { mode: 'agent', executorId: 'video_replication', runtimeId: null, inputArtifactIds: [], expectedOutputs: [{ key: 'video', kind: 'video', required: true, acceptanceCriteria: [] }] }
            }
          ]
        }
        if (repairPrompts.length === 2) payload.items.pop()
        return {
          data: req.zodSchema.parse(payload),
          rawOutput: JSON.stringify(payload),
          modelUsed: 'gpt-5-codex',
          durationMs: 50
        }
      }

      const cliPreview = await previewPlanWithRuntime(
        store,
        MOCK_SKILLS,
        project.id,
        '本周围绕磁力推牌冲刺带货转化',
        { accountTrackIds: [sellingAcct.id], skuIds: [sku.id] },
        dataDir,
        codexPlanMock
      )

      expect(capturedRuntimeId).toBe('cli_codex')
      expect(cliPreview.summary).toContain('cli_codex')
      expect(cliPreview.summary).toContain('Codex 智能规划')
      expect(repairPrompts).toHaveLength(2)
      expect(repairPrompts[1]).toContain('ACCOUNT_OUT_OF_SCOPE')
      expect(repairPrompts[1]).toContain('out_of_scope_sneak')
      expect(cliPreview.items).toHaveLength(2)
      expect(cliPreview.items.every((i) => i.accountTrackId === sellingAcct.id)).toBe(true)
      expect(cliPreview.warnings.some((w) => w.includes('Agent 修复后已通过'))).toBe(true)
      // Zero tasks created prior to confirmPlan
      expect(store.listTasks(project.id)).toHaveLength(0)

      // Confirm cached CLI preview idempotently
      const firstConfirm = confirmPlan(store, {
        previewToken: cliPreview.previewToken,
        projectId: project.id
      })
      expect(firstConfirm.deduplicated).toBe(false)
      expect(firstConfirm.createdTasks).toHaveLength(2)
      expect(firstConfirm.createdTasks[1].parentTaskId).toBe(firstConfirm.createdTasks[0].id)

      const secondConfirm = confirmPlan(store, {
        previewToken: cliPreview.previewToken,
        projectId: project.id
      })
      expect(secondConfirm.deduplicated).toBe(true)
      expect(secondConfirm.createdTasks.map((t) => t.id)).toEqual(
        firstConfirm.createdTasks.map((t) => t.id)
      )

      // 2. When the CLI throws, previewPlanWithRuntime rejects: the rule plan is only a
      //    reference baseline for the agent and is never handed to the CEO on its own
      const failingCliMock = async <T,>(): Promise<StructuredCliResult<T>> => {
        throw new Error('Codex CLI authentication expired')
      }

      await expect(
        previewPlanWithRuntime(
          store,
          MOCK_SKILLS,
          project.id,
          '生成计划预览测试',
          { accountTrackIds: [sellingAcct.id], skuIds: [sku.id] },
          dataDir,
          failingCliMock
        )
      ).rejects.toThrow('Codex CLI authentication expired')
    } finally {
      store.close()
    }
  })

  it(
    'exposes the 6 new runtime & run-log/cancel IPC channels cleanly over createUtilityRuntime',
    async () => {
    const rpcDir = join(tempRoot, 'runtime-rpc')
    const runtime = createUtilityRuntime({
      dataDir: rpcDir,
      dbPath: join(rpcDir, 'rpc.sqlite'),
      skillsDir: join(tempRoot, 'no-skills')
    })

    try {
      const getBindingsRes = await runtime.handleRequest({
        id: 'r1',
        method: IPC_CHANNELS.RUNTIMES_GET_BINDINGS
      })
      expect(getBindingsRes.ok).toBe(true)
      const initialBindings = getBindingsRes.result as RuntimeBinding[]
      expect(initialBindings).toHaveLength(4)

      const setBindingRes = await runtime.handleRequest({
        id: 'r2',
        method: IPC_CHANNELS.RUNTIMES_SET_BINDING,
        params: {
          agentRole: 'research',
          runtimeId: 'cli_agy',
          modelOverride: 'gemini-3-pro'
        }
      })
      expect(setBindingRes.ok).toBe(true)
      expect((setBindingRes.result as RuntimeBinding).runtimeId).toBe('cli_agy')

      const setupListRes = await runtime.handleRequest({
        id: 'r3',
        method: IPC_CHANNELS.RUNTIMES_SETUP_LIST,
        params: { refresh: false }
      })
      expect(setupListRes.ok).toBe(true)
      expect(Array.isArray(setupListRes.result)).toBe(true)

      // Reset research to local_builtin and execute a quick task to verify TASKS_GET_RUN_LOG & TASKS_CANCEL_RUN
      await runtime.handleRequest({
        id: 'r4',
        method: IPC_CHANNELS.RUNTIMES_SET_BINDING,
        params: { agentRole: 'research', runtimeId: 'local_builtin' }
      })

      const project = runtime.store.listProjects()[0]
      const bm = runtime.store.createBenchmark({
        projectId: project.id,
        platform: 'tiktok',
        sourceUrl: sampleVideoPath,
        title: 'RPC Log Benchmark',
        cloneMode: 'fast'
      })
      const task = runtime.store.createTask({
        projectId: project.id,
        benchmarkId: bm.id,
        taskType: 'research',
        title: 'RPC 日志测试任务',
        agentRole: 'research'
      })

      const execRes = await runtime.handleRequest({
        id: 'r5',
        method: IPC_CHANNELS.TASKS_RUN_EXECUTOR,
        params: { taskId: task.id }
      })
      expect(execRes.ok).toBe(true)
      const { run } = execRes.result as { run: AgentRun }
      expect(run.logPath).toBeTruthy()

      const logRes = await runtime.handleRequest({
        id: 'r6',
        method: IPC_CHANNELS.TASKS_GET_RUN_LOG,
        params: { runId: run.id }
      })
      expect(logRes.ok).toBe(true)
      const logPayload = logRes.result as { runId: string; log: string; logPath: string | null }
      expect(logPayload.runId).toBe(run.id)
      expect(logPayload.logPath).toBe(run.logPath)
      expect(logPayload.log).toContain('[executor] start')

      // Cancelling an already succeeded run returns cancelled: false cleanly
      const cancelFinishedRes = await runtime.handleRequest({
        id: 'r7',
        method: IPC_CHANNELS.TASKS_CANCEL_RUN,
        params: { runId: run.id }
      })
      expect(cancelFinishedRes.ok).toBe(true)
      expect(
        (cancelFinishedRes.result as { cancelled: boolean; run: AgentRun | null }).cancelled
      ).toBe(false)

      // Coordinator preview works async over RPC
      const previewRes = await runtime.handleRequest({
        id: 'r8',
        method: IPC_CHANNELS.COORDINATOR_PREVIEW,
        params: { projectId: project.id, prompt: '本周测试计划' }
      })
      expect(previewRes.ok).toBe(true)
      expect((previewRes.result as PlanPreview).previewToken).toMatch(/^plan_/)

      // Agent 会话 IPC：列表/事件/关闭在 utility 运行时里已装配
      const sessionsRes = await runtime.handleRequest({
        id: 'r9',
        method: IPC_CHANNELS.AGENT_SESSION_LIST,
        params: { projectId: project.id }
      })
      expect(sessionsRes).toMatchObject({ ok: true, result: [] })

      const sessionEventsRes = await runtime.handleRequest({
        id: 'r10',
        method: IPC_CHANNELS.AGENT_SESSION_EVENTS,
        params: { sessionId: 'sess_missing' }
      })
      expect(sessionEventsRes).toMatchObject({ ok: true, result: [] })

      const sessionCloseRes = await runtime.handleRequest({
        id: 'r11',
        method: IPC_CHANNELS.AGENT_SESSION_CLOSE,
        params: { sessionId: 'sess_missing' }
      })
      expect(sessionCloseRes).toMatchObject({ ok: true, result: { closed: true } })
    } finally {
      runtime.store.close()
    }
  },
  30_000)
})
