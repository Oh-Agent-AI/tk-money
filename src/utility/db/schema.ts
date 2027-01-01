import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import {
  DEFAULT_BOT_INSTRUCTIONS,
  DEFAULT_BOT_NAME,
  DEFAULT_BOT_TAGLINE
} from '../../shared/bot-profile'
import { RUNTIME_PROVIDER_IDS } from '../../shared/runtime-descriptors'
import { backfillContextIndex, ensureContextSearchTable } from '../search/context-index'
import { CONTEXT_TOKENIZER_ID } from '../search/tokenize'

import { migrateFeishuChannel } from '../feishu/schema'

export const KNOWN_DEMO_PROJECT_NAME = '2026 Q4 东南亚解压玩具出海'

export const SCHEMA_VERSION = 72

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  market TEXT NOT NULL DEFAULT 'SEA',
  category TEXT NOT NULL,
  budget_daily_usd REAL NOT NULL DEFAULT 50,
  budget_monthly_usd REAL NOT NULL DEFAULT 1500,
  asset_root_dir TEXT NOT NULL DEFAULT '',
  memory_path TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS skus (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '',
  tier TEXT NOT NULL DEFAULT 'A',
  gross_margin_rate REAL NOT NULL DEFAULT 0.35,
  selling_points_json TEXT NOT NULL DEFAULT '[]',
  budget_daily_usd REAL NOT NULL DEFAULT 20,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS assets (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  sku_id TEXT REFERENCES skus(id) ON DELETE SET NULL,
  kind TEXT NOT NULL,
  file_path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  duration_ms INTEGER,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS benchmarks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  source_url TEXT NOT NULL,
  account_handle TEXT,
  title TEXT NOT NULL,
  clone_mode TEXT NOT NULL DEFAULT 'fast',
  blueprint_json TEXT,
  visual_lock_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS account_tracks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  platform TEXT NOT NULL,
  account_kind TEXT NOT NULL,
  partition_id TEXT NOT NULL UNIQUE,
  proxy_url TEXT,
  stage TEXT NOT NULL DEFAULT 'setup',
  objective_title TEXT NOT NULL,
  objective_target REAL NOT NULL DEFAULT 0,
  objective_current REAL NOT NULL DEFAULT 0,
  objective_unit TEXT NOT NULL DEFAULT '',
  daily_publish_limit INTEGER NOT NULL DEFAULT 2,
  min_publish_interval_min INTEGER NOT NULL DEFAULT 180,
  daily_budget_usd REAL NOT NULL DEFAULT 20,
  capabilities_json TEXT NOT NULL,
  status_light TEXT NOT NULL DEFAULT 'idle',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS stage_runs (
  id TEXT PRIMARY KEY,
  account_track_id TEXT NOT NULL REFERENCES account_tracks(id) ON DELETE CASCADE,
  from_stage TEXT,
  to_stage TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  account_track_id TEXT REFERENCES account_tracks(id) ON DELETE SET NULL,
  sku_id TEXT REFERENCES skus(id) ON DELETE SET NULL,
  parent_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  agent_role TEXT NOT NULL,
  skills_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'todo',
  step_cursor TEXT,
  estimated_cost_usd REAL NOT NULL DEFAULT 0,
  actual_cost_usd REAL NOT NULL DEFAULT 0,
  retry_count INTEGER NOT NULL DEFAULT 0,
  output_summary TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  account_track_id TEXT REFERENCES account_tracks(id) ON DELETE SET NULL,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  screenshot_path TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending',
  decision_note TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT
);

CREATE TABLE IF NOT EXISTS cost_entries (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  sku_id TEXT REFERENCES skus(id) ON DELETE SET NULL,
  account_track_id TEXT REFERENCES account_tracks(id) ON DELETE SET NULL,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  amount_usd REAL NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS metric_snapshots (
  id TEXT PRIMARY KEY,
  account_track_id TEXT NOT NULL REFERENCES account_tracks(id) ON DELETE CASCADE,
  sku_id TEXT REFERENCES skus(id) ON DELETE SET NULL,
  platform_video_id TEXT,
  followers INTEGER NOT NULL DEFAULT 0,
  views INTEGER NOT NULL DEFAULT 0,
  completion_rate REAL NOT NULL DEFAULT 0,
  clicks INTEGER NOT NULL DEFAULT 0,
  organic_gmv_usd REAL NOT NULL DEFAULT 0,
  paid_gmv_usd REAL NOT NULL DEFAULT 0,
  ad_spend_usd REAL NOT NULL DEFAULT 0,
  captured_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  account_track_id TEXT REFERENCES account_tracks(id) ON DELETE SET NULL,
  task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  decision TEXT NOT NULL,
  reason TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_skus_project ON skus(project_id);
CREATE INDEX IF NOT EXISTS idx_assets_project ON assets(project_id);
CREATE INDEX IF NOT EXISTS idx_benchmarks_project ON benchmarks(project_id);
CREATE INDEX IF NOT EXISTS idx_account_tracks_project ON account_tracks(project_id);
CREATE INDEX IF NOT EXISTS idx_stage_runs_account ON stage_runs(account_track_id);
CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id);
CREATE INDEX IF NOT EXISTS idx_tasks_account ON tasks(account_track_id);
CREATE INDEX IF NOT EXISTS idx_approvals_project_status ON approvals(project_id, status);
CREATE INDEX IF NOT EXISTS idx_cost_entries_project_date ON cost_entries(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_cost_entries_sku_date ON cost_entries(sku_id, created_at);
CREATE INDEX IF NOT EXISTS idx_cost_entries_account_date ON cost_entries(account_track_id, created_at);
CREATE INDEX IF NOT EXISTS idx_metric_snapshots_account ON metric_snapshots(account_track_id, captured_at);
CREATE INDEX IF NOT EXISTS idx_audit_logs_project_date ON audit_logs(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_logs_account_date ON audit_logs(account_track_id, created_at);
`

const P0_NEW_TABLES_SQL = `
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
  cost_usd REAL,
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
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);
`

const P0_NEW_INDEXES_SQL = `
CREATE INDEX IF NOT EXISTS idx_sprints_project_status ON sprints(project_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sprints_single_active ON sprints(project_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_sprint_snapshots_project ON sprint_snapshots(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_agent_runs_task ON agent_runs(task_id, started_at);
CREATE INDEX IF NOT EXISTS idx_agent_runs_project ON agent_runs(project_id, started_at);
CREATE INDEX IF NOT EXISTS idx_publish_records_project ON publish_records(project_id, published_at);
CREATE INDEX IF NOT EXISTS idx_publish_records_task ON publish_records(task_id);
CREATE INDEX IF NOT EXISTS idx_publish_records_account_date ON publish_records(account_track_id, published_at);
CREATE INDEX IF NOT EXISTS idx_assets_task ON assets(task_id);
CREATE INDEX IF NOT EXISTS idx_assets_run ON assets(run_id);
CREATE INDEX IF NOT EXISTS idx_tasks_sprint ON tasks(sprint_id);
CREATE INDEX IF NOT EXISTS idx_approvals_task ON approvals(task_id, status);
CREATE INDEX IF NOT EXISTS idx_audit_logs_task ON audit_logs(task_id, created_at);
`

const RUNTIME_V4_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS runtime_bindings (
  agent_role TEXT PRIMARY KEY,
  runtime_id TEXT NOT NULL,
  model_override TEXT,
  media_runtime_id TEXT,
  enable_ai_media_gen INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
`

const BOT_V5_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS bot_messages (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL DEFAULT '',
  plan_json TEXT,
  pre_flight_json TEXT,
  actions_json TEXT,
  task_id TEXT,
  run_id TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bot_state (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  paused INTEGER NOT NULL DEFAULT 0,
  pending_plan_token TEXT,
  updated_at TEXT NOT NULL
);
`

const BOT_V5_INDEXES_SQL = `
CREATE INDEX IF NOT EXISTS idx_bot_messages_project_date ON bot_messages(project_id, created_at);
`

const OKR_V7_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS objectives (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  cycle_start TEXT NOT NULL,
  cycle_end TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  source TEXT NOT NULL DEFAULT 'bot_draft',
  created_at TEXT NOT NULL,
  closed_at TEXT
);

CREATE TABLE IF NOT EXISTS key_results (
  id TEXT PRIMARY KEY,
  objective_id TEXT NOT NULL REFERENCES objectives(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  metric_json TEXT NOT NULL DEFAULT '{}',
  direction TEXT NOT NULL DEFAULT 'higher',
  baseline REAL NOT NULL DEFAULT 0,
  target REAL NOT NULL DEFAULT 0,
  unit TEXT NOT NULL DEFAULT '',
  data_source TEXT NOT NULL DEFAULT '',
  weight REAL NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS kr_evaluations (
  id TEXT PRIMARY KEY,
  key_result_id TEXT NOT NULL REFERENCES key_results(id) ON DELETE CASCADE,
  objective_id TEXT NOT NULL REFERENCES objectives(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  actual REAL,
  score REAL,
  evidence_json TEXT NOT NULL DEFAULT '{}',
  evaluated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS retrospectives (
  id TEXT PRIMARY KEY,
  objective_id TEXT NOT NULL REFERENCES objectives(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  report_json TEXT NOT NULL DEFAULT '{}',
  review_status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  reviewed_at TEXT,
  review_note TEXT
);

CREATE TABLE IF NOT EXISTS project_memory (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  content TEXT NOT NULL,
  source_retrospective_id TEXT,
  created_at TEXT NOT NULL
);
`

const OKR_V7_INDEXES_SQL = `
CREATE INDEX IF NOT EXISTS idx_objectives_project_status ON objectives(project_id, status);
CREATE INDEX IF NOT EXISTS idx_key_results_objective ON key_results(objective_id);
CREATE INDEX IF NOT EXISTS idx_kr_evaluations_objective ON kr_evaluations(objective_id, evaluated_at);
CREATE INDEX IF NOT EXISTS idx_kr_evaluations_kr ON kr_evaluations(key_result_id, evaluated_at);
CREATE INDEX IF NOT EXISTS idx_retrospectives_project ON retrospectives(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_project_memory_project ON project_memory(project_id, created_at);
`

// v8：项目 Bot 的介绍与按项目的执行引擎覆盖。runtime_bindings（全局默认）保持不变。
const BOT_V8_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS bot_profiles (
  project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  tagline TEXT NOT NULL DEFAULT '',
  instructions TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS project_runtime_bindings (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  agent_role TEXT NOT NULL,
  runtime_id TEXT NOT NULL,
  model_override TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, agent_role)
);
`

// v10：常驻 Agent 会话（一个项目/角色一个会话）与会话事件流。
const AGENT_SESSION_V10_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS agent_sessions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  agent_role TEXT NOT NULL,
  runtime_id TEXT NOT NULL,
  native_session_id TEXT,
  model_override TEXT,
  effort TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_active_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agent_sessions_project
  ON agent_sessions(project_id, last_active_at DESC);

CREATE TABLE IF NOT EXISTS agent_session_events (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (session_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_agent_session_events_session
  ON agent_session_events(session_id, seq ASC);
`

// v14：应用级开关设置表（key/value）
const APP_SETTINGS_V14_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`

interface MigrationSpec {
  version: number
  name: string
  up: (db: DatabaseSync) => void
  /** 重建被外键引用的表时，在外键关闭的状态下执行（事务外切换）。 */
  disableForeignKeys?: boolean
  /** 若指定，仅校验这些迁移涉及的表的外键完整性，避免历史旧库其他表既有悬空引用阻断升级。 */
  foreignKeyCheckTables?: readonly string[]
}

function getTableColumns(db: DatabaseSync, tableName: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<Record<string, unknown>>
  return new Set(rows.map((row) => String(row.name)))
}

function addColumnIfMissing(
  db: DatabaseSync,
  tableName: string,
  columnName: string,
  columnDefinition: string
): void {
  const columns = getTableColumns(db, tableName)
  if (!columns.has(columnName)) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${columnDefinition};`)
  }
}

const MIGRATIONS: MigrationSpec[] = [
  {
    version: 1,
    name: 'base_schema_v1',
    up: (db) => {
      db.exec(SCHEMA_SQL)
    }
  },
  {
    version: 2,
    name: 'board_sprints_runs_publish_p0_v2',
    up: (db) => {
      db.exec(P0_NEW_TABLES_SQL)

      // projects
      addColumnIfMissing(db, 'projects', 'is_demo', 'INTEGER NOT NULL DEFAULT 0')

      // assets
      addColumnIfMissing(db, 'assets', 'task_id', 'TEXT')
      addColumnIfMissing(db, 'assets', 'run_id', 'TEXT')
      addColumnIfMissing(db, 'assets', 'version_no', 'INTEGER NOT NULL DEFAULT 1')
      addColumnIfMissing(db, 'assets', 'input_hash', 'TEXT')
      addColumnIfMissing(db, 'assets', 'output_label', 'TEXT')
      addColumnIfMissing(
        db,
        'assets',
        'verification_status',
        "TEXT NOT NULL DEFAULT 'pending_verification'"
      )

      // tasks
      addColumnIfMissing(db, 'tasks', 'benchmark_id', 'TEXT')
      addColumnIfMissing(db, 'tasks', 'sprint_id', 'TEXT')
      addColumnIfMissing(db, 'tasks', 'added_in_sprint', 'INTEGER NOT NULL DEFAULT 0')
      addColumnIfMissing(db, 'tasks', 'task_type', "TEXT NOT NULL DEFAULT 'content'")
      addColumnIfMissing(db, 'tasks', 'deliverable', "TEXT NOT NULL DEFAULT ''")
      addColumnIfMissing(db, 'tasks', 'assignee', "TEXT NOT NULL DEFAULT '未指派'")
      addColumnIfMissing(db, 'tasks', 'priority', "TEXT NOT NULL DEFAULT 'P1'")
      addColumnIfMissing(db, 'tasks', 'blocked_reason', 'TEXT')
      addColumnIfMissing(db, 'tasks', 'acceptance_criteria_json', "TEXT NOT NULL DEFAULT '[]'")
      addColumnIfMissing(db, 'tasks', 'review_feedback', 'TEXT')
      addColumnIfMissing(db, 'tasks', 'publish_copy', 'TEXT')
      addColumnIfMissing(db, 'tasks', 'target_artifact_id', 'TEXT')
      addColumnIfMissing(db, 'tasks', 'is_demo', 'INTEGER NOT NULL DEFAULT 0')
      addColumnIfMissing(db, 'tasks', 'started_at', 'TEXT')
      addColumnIfMissing(db, 'tasks', 'completed_at', 'TEXT')

      // approvals
      addColumnIfMissing(db, 'approvals', 'artifact_id', 'TEXT')
      addColumnIfMissing(db, 'approvals', 'copy_hash', 'TEXT')
      addColumnIfMissing(db, 'approvals', 'invalidated_reason', 'TEXT')

      // audit_logs
      addColumnIfMissing(db, 'audit_logs', 'event_type', "TEXT NOT NULL DEFAULT 'audit'")
      addColumnIfMissing(db, 'audit_logs', 'before_json', 'TEXT')
      addColumnIfMissing(db, 'audit_logs', 'after_json', 'TEXT')

      db.exec(P0_NEW_INDEXES_SQL)
    }
  },
  {
    version: 3,
    name: 'legacy_demo_and_assets_backfill_v3',
    up: (db) => {
      // Only mark known seeded demo project as is_demo = 1; never touch real user projects
      db.prepare('UPDATE projects SET is_demo = 1 WHERE name = ?').run(KNOWN_DEMO_PROJECT_NAME)

      // Cascade is_demo = 1 to tasks belonging to demo projects
      db.exec(`
        UPDATE tasks
        SET is_demo = 1
        WHERE project_id IN (SELECT id FROM projects WHERE is_demo = 1);
      `)

      // Ensure legacy assets remain readable with pending_verification status
      db.exec(`
        UPDATE assets
        SET verification_status = 'pending_verification'
        WHERE verification_status IS NULL OR TRIM(verification_status) = '';
      `)
    }
  },
  {
    version: 4,
    name: 'agent_runtime_bindings_and_run_metadata_v4',
    up: (db) => {
      db.exec(RUNTIME_V4_TABLES_SQL)

      // Extend agent_runs with runtime metadata (existing rows default to 'local_builtin')
      addColumnIfMissing(db, 'agent_runs', 'runtime_id', "TEXT NOT NULL DEFAULT 'local_builtin'")
      addColumnIfMissing(db, 'agent_runs', 'model_used', 'TEXT')
      addColumnIfMissing(db, 'agent_runs', 'log_path', 'TEXT')
    }
  },
  {
    version: 5,
    name: 'bot_messages_and_bot_state_v5',
    up: (db) => {
      db.exec(BOT_V5_TABLES_SQL)
      db.exec(BOT_V5_INDEXES_SQL)
    }
  },
  {
    version: 6,
    name: 'bot_messages_acted_at_v6',
    up: (db) => {
      // 卡片上的操作只能执行一次：处理结果落库，重启后旧卡片不会重新变成可点
      addColumnIfMissing(db, 'bot_messages', 'acted_at', 'TEXT')
    }
  },
  {
    version: 7,
    name: 'okr_tables_v7',
    up: (db) => {
      db.exec(OKR_V7_TABLES_SQL)
      db.exec(OKR_V7_INDEXES_SQL)
      // kind = 'retro' 的复盘卡片通过这一列指向对应的复盘报告
      addColumnIfMissing(db, 'bot_messages', 'retro_id', 'TEXT')
    }
  },
  {
    version: 8,
    name: 'bot_profile_and_project_bindings_v8',
    up: (db) => {
      db.exec(BOT_V8_TABLES_SQL)
      // 外部 Agent 生成的消息记下“Agent · 模型”；内置规则生成的消息为 NULL
      addColumnIfMissing(db, 'bot_messages', 'generated_by', 'TEXT')
      // 项目记忆的来源：'ceo'（CEO 交代）或 'retro'（复盘经验，默认）
      addColumnIfMissing(db, 'project_memory', 'source', "TEXT NOT NULL DEFAULT 'retro'")
    }
  },
  {
    version: 9,
    name: 'runtime_binding_effort_v9',
    up: (db) => {
      // 推理强度：与 model 一样属于「这个角色跑这个 Agent 时」的会话参数。
      // 全局默认和项目覆盖各存一份；NULL = 交给 CLI 自己的默认。
      addColumnIfMissing(db, 'runtime_bindings', 'effort', 'TEXT')
      addColumnIfMissing(db, 'project_runtime_bindings', 'effort', 'TEXT')
    }
  },
  {
    version: 10,
    name: 'agent_sessions_and_events_v10',
    up: (db) => {
      // 常驻会话与事件流：native_session_id 用于 session/resume，事件按 seq 重放。
      db.exec(AGENT_SESSION_V10_TABLES_SQL)
    }
  },
  {
    version: 11,
    name: 'agent_session_surface_v11',
    up: (db) => {
      // 会话按界面分开：bot = 项目 Bot 的 JSON 回合，panel = 会话面板的自由对话。
      // 旧记录都是面板会话，统一补成 panel。
      addColumnIfMissing(db, 'agent_sessions', 'surface', "TEXT NOT NULL DEFAULT 'panel'")
    }
  },
  {
    version: 12,
    name: 'agent_session_titles_v12',
    up: (db) => {
      // 会话标题与来源（model / user）；为空时读列表按首条用户消息现算，不回填旧行。
      addColumnIfMissing(db, 'agent_sessions', 'title', 'TEXT')
      addColumnIfMissing(db, 'agent_sessions', 'title_source', 'TEXT')
    }
  },
  {
    version: 13,
    name: 'agent_session_work_dir_v13',
    up: (db) => {
      // 会话启动 Agent 时的工作目录；为空表示沿用升级前默认目录，不回填旧行。
      addColumnIfMissing(db, 'agent_sessions', 'work_dir', 'TEXT')
    }
  },
  {
    version: 14,
    name: 'app_settings_v14',
    up: (db) => {
      // 应用级设置键值表（例如 Agent 自动起名、换会话前整理摘要等开关）。
      db.exec(APP_SETTINGS_V14_TABLES_SQL)
    }
  },
  {
    version: 15,
    name: 'business_profile_and_platform_account_v15',
    up: (db) => {
      // NULL business_profile_json = historical ecommerce project. Do not backfill a goal.
      addColumnIfMissing(db, 'projects', 'business_profile_json', 'TEXT')
      addColumnIfMissing(db, 'projects', 'single_account', 'INTEGER NOT NULL DEFAULT 0')
      addColumnIfMissing(db, 'account_tracks', 'landing_url_override', 'TEXT')
    }
  },
  {
    version: 16,
    name: 'task_execution_contract_v16',
    up: (db) => {
      // NULL means a historical task. Do not backfill a role-derived contract.
      addColumnIfMissing(db, 'tasks', 'execution_json', 'TEXT')
    }
  },
  {
    version: 17,
    name: 'manual_publish_receipt_v17',
    up: (db) => {
      addColumnIfMissing(db, 'publish_records', 'manual_receipt_json', 'TEXT')
      db.exec('CREATE INDEX IF NOT EXISTS idx_publish_platform_content ON publish_records(platform, platform_content_id)')
    }
  },
  {
    version: 18,
    name: 'metric_observations_v18',
    up: (db) => {
      db.exec(`
        CREATE TABLE metric_snapshots_v18 (
          id TEXT PRIMARY KEY,
          account_track_id TEXT NOT NULL REFERENCES account_tracks(id) ON DELETE CASCADE,
          sku_id TEXT REFERENCES skus(id) ON DELETE SET NULL,
          platform_video_id TEXT,
          followers INTEGER,
          views INTEGER,
          completion_rate REAL,
          clicks INTEGER,
          organic_gmv_usd REAL,
          paid_gmv_usd REAL,
          ad_spend_usd REAL,
          captured_at TEXT NOT NULL,
          completed_views INTEGER,
          completion_views INTEGER,
          scope TEXT NOT NULL,
          value_type TEXT NOT NULL,
          period_start TEXT,
          period_end TEXT,
          observed_date TEXT NOT NULL,
          timezone TEXT NOT NULL,
          source TEXT NOT NULL,
          currency TEXT,
          evidence_ref TEXT,
          observation_key TEXT UNIQUE
        );

        INSERT INTO metric_snapshots_v18 (
          id, account_track_id, sku_id, platform_video_id, followers, views, completion_rate, clicks,
          organic_gmv_usd, paid_gmv_usd, ad_spend_usd, captured_at, scope, value_type,
          observed_date, timezone, source, currency
        )
        SELECT id, account_track_id, sku_id, platform_video_id,
          CASE WHEN (platform_video_id IS NOT NULL AND TRIM(platform_video_id) != '') OR sku_id IS NOT NULL
               THEN NULL ELSE NULLIF(followers, 0) END,
          NULLIF(views, 0),
          NULLIF(completion_rate, 0), NULLIF(clicks, 0), NULLIF(organic_gmv_usd, 0),
          NULLIF(paid_gmv_usd, 0), NULLIF(ad_spend_usd, 0), captured_at,
          CASE WHEN platform_video_id IS NOT NULL AND TRIM(platform_video_id) != '' THEN 'content'
               WHEN sku_id IS NOT NULL THEN 'sku' ELSE 'account' END,
          'point_in_time', substr(captured_at, 1, 10), 'UTC', 'legacy_unknown',
          CASE WHEN organic_gmv_usd != 0 OR paid_gmv_usd != 0 OR ad_spend_usd != 0 THEN 'USD' ELSE NULL END
        FROM metric_snapshots;

        INSERT INTO metric_snapshots_v18 (
          id, account_track_id, sku_id, platform_video_id, followers, captured_at, scope, value_type,
          observed_date, timezone, source, currency
        )
        SELECT 'legacy-followers-' || id, account_track_id, NULL, NULL, followers, captured_at,
          'account', 'point_in_time', substr(captured_at, 1, 10), 'UTC', 'legacy_unknown', NULL
        FROM metric_snapshots
        WHERE followers > 0
          AND (sku_id IS NOT NULL OR (platform_video_id IS NOT NULL AND TRIM(platform_video_id) != ''));

        DROP TABLE metric_snapshots;
        ALTER TABLE metric_snapshots_v18 RENAME TO metric_snapshots;
        CREATE INDEX idx_metric_snapshots_account ON metric_snapshots(account_track_id, observed_date);
      `)
    }
  },
  {
    version: 19,
    name: 'verified_costs_and_budget_v19',
    up: (db) => {
      addColumnIfMissing(db, 'projects', 'production_budget_confirmed', 'INTEGER NOT NULL DEFAULT 0')
      addColumnIfMissing(db, 'tasks', 'actual_cost_recorded', 'INTEGER NOT NULL DEFAULT 0')
      addColumnIfMissing(db, 'agent_runs', 'actual_cost_recorded', 'INTEGER NOT NULL DEFAULT 0')
      db.exec(`
        CREATE TABLE cost_entries_v19 (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          sku_id TEXT REFERENCES skus(id) ON DELETE SET NULL,
          account_track_id TEXT REFERENCES account_tracks(id) ON DELETE SET NULL,
          task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
          run_id TEXT REFERENCES agent_runs(id) ON DELETE SET NULL,
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          amount_usd REAL,
          amount REAL,
          currency TEXT,
          category TEXT NOT NULL DEFAULT 'production',
          source TEXT NOT NULL DEFAULT 'legacy_unknown',
          evidence_ref TEXT,
          occurred_at TEXT,
          minutes REAL,
          reason TEXT,
          created_at TEXT NOT NULL
        );
        INSERT INTO cost_entries_v19 (
          id, project_id, sku_id, account_track_id, task_id, provider, model, amount_usd, amount, currency, created_at
        ) SELECT id, project_id, sku_id, account_track_id, task_id, provider, model,
                 amount_usd, amount_usd, 'USD', created_at FROM cost_entries;
        DROP TABLE cost_entries;
        ALTER TABLE cost_entries_v19 RENAME TO cost_entries;
        CREATE INDEX idx_cost_entries_project_date ON cost_entries(project_id, created_at);
        CREATE INDEX idx_cost_entries_sku_date ON cost_entries(sku_id, created_at);
        CREATE INDEX idx_cost_entries_account_date ON cost_entries(account_track_id, created_at);
        CREATE INDEX idx_cost_entries_occurred ON cost_entries(project_id, category, occurred_at);
        CREATE UNIQUE INDEX idx_cost_bill_ref ON cost_entries(project_id, category, provider, evidence_ref)
          WHERE evidence_ref IS NOT NULL;
        UPDATE tasks SET actual_cost_recorded = 1
          WHERE EXISTS (SELECT 1 FROM cost_entries WHERE task_id = tasks.id AND amount_usd IS NOT NULL);
        UPDATE agent_runs SET actual_cost_recorded = 1 WHERE cost_usd > 0;
      `)
    }
  },
  {
    version: 20,
    name: 'prompt_reference_trace_v20',
    up: (db) => addColumnIfMissing(db, 'agent_runs', 'prompt_references_json', 'TEXT')
  },
  {
    version: 21,
    name: 'approved_memory_snapshot_v21',
    up: (db) => {
      addColumnIfMissing(db, 'project_memory', 'approved_content_hash', 'TEXT')
      const rows = db.prepare(`
        SELECT memory.id, memory.content, retro.report_json
          FROM project_memory memory JOIN retrospectives retro
            ON retro.id = memory.source_retrospective_id AND retro.project_id = memory.project_id
         WHERE memory.source = 'retro' AND retro.review_status = 'approved'
           AND NOT EXISTS (
             SELECT 1 FROM audit_logs audit
              WHERE audit.project_id = memory.project_id AND audit.action = 'memory.update'
                AND CASE WHEN json_valid(audit.before_json) THEN json_extract(audit.before_json, '$.id') END = memory.id
           )
      `).all()
      const pin = db.prepare('UPDATE project_memory SET approved_content_hash = ? WHERE id = ?')
      for (const row of rows) {
        const content = String(row.content)
        const value = String(row.report_json)
        let lessons: unknown
        try {
          lessons = JSON.parse(value)?.lessons
        } catch {
          continue
        }
        if (Array.isArray(lessons) && lessons.some((lesson) => typeof lesson === 'string' && lesson.trim() === content)) {
          pin.run(createHash('sha256').update(content).digest('hex'), String(row.id))
        }
      }
    }
  },
  {
    version: 22,
    name: 'production_cost_reservations_v22',
    up: (db) => db.exec(`
      CREATE TABLE IF NOT EXISTS production_cost_reservations (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
        run_id TEXT REFERENCES agent_runs(id) ON DELETE SET NULL,
        account_track_id TEXT REFERENCES account_tracks(id) ON DELETE SET NULL,
        sku_id TEXT REFERENCES skus(id) ON DELETE SET NULL,
        tool_name TEXT NOT NULL,
        provider TEXT NOT NULL,
        operation_key TEXT NOT NULL,
        max_usd REAL NOT NULL CHECK (max_usd > 0),
        estimate_usd REAL,
        cap_evidence_ref TEXT NOT NULL,
        receipt_id TEXT UNIQUE REFERENCES cost_entries(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        UNIQUE (project_id, provider, operation_key)
      );
      CREATE INDEX IF NOT EXISTS idx_cost_reservation_project ON production_cost_reservations(project_id);
    `)
  },
  {
    version: 23,
    name: 'cost_reservation_lifecycle_v23',
    up: (db) => {
      // v22 的表级 UNIQUE(project_id, provider, operation_key) 会阻止失败后以同一业务键重新预占，
      // 因此 v23 需要重建表，把唯一性改为“活跃/已结算预占唯一”的部分唯一索引。
      addColumnIfMissing(
        db,
        'production_cost_reservations',
        'status',
        "TEXT NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved','settled','released','expired'))"
      )
      addColumnIfMissing(db, 'production_cost_reservations', 'expires_at', "TEXT NOT NULL DEFAULT ''")
      addColumnIfMissing(db, 'production_cost_reservations', 'resolved_at', 'TEXT')
      addColumnIfMissing(db, 'production_cost_reservations', 'release_reason', 'TEXT')
      addColumnIfMissing(db, 'production_cost_reservations', 'updated_at', "TEXT NOT NULL DEFAULT ''")

      // 只回填旧行（新列都落在默认空值上）。有 receipt 且金额已知 => settled；
      // 无 receipt 或金额未知 => reserved；TTL 默认创建时间 + 24h。
      const now = new Date().toISOString()
      db.prepare(`
        UPDATE production_cost_reservations
        SET status = CASE WHEN receipt_id IS NOT NULL AND EXISTS (
              SELECT 1 FROM cost_entries entry
               WHERE entry.id = production_cost_reservations.receipt_id AND entry.amount_usd IS NOT NULL
            ) THEN 'settled' ELSE 'reserved' END,
            expires_at = COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '+1 day'), created_at, ?),
            resolved_at = CASE WHEN receipt_id IS NOT NULL AND EXISTS (
              SELECT 1 FROM cost_entries entry
               WHERE entry.id = production_cost_reservations.receipt_id AND entry.amount_usd IS NOT NULL
            ) THEN COALESCE((
              SELECT entry.created_at FROM cost_entries entry
               WHERE entry.id = production_cost_reservations.receipt_id
            ), created_at) ELSE NULL END,
            updated_at = CASE WHEN receipt_id IS NOT NULL AND EXISTS (
              SELECT 1 FROM cost_entries entry
               WHERE entry.id = production_cost_reservations.receipt_id AND entry.amount_usd IS NOT NULL
            ) THEN COALESCE((
              SELECT entry.created_at FROM cost_entries entry
               WHERE entry.id = production_cost_reservations.receipt_id
            ), created_at) ELSE COALESCE(created_at, ?) END
        WHERE expires_at = '' OR updated_at = ''
      `).run(now, now)

      db.exec(`
        DROP TABLE IF EXISTS production_cost_reservations_v23;
        CREATE TABLE production_cost_reservations_v23 (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
          run_id TEXT REFERENCES agent_runs(id) ON DELETE SET NULL,
          account_track_id TEXT REFERENCES account_tracks(id) ON DELETE SET NULL,
          sku_id TEXT REFERENCES skus(id) ON DELETE SET NULL,
          tool_name TEXT NOT NULL,
          provider TEXT NOT NULL,
          operation_key TEXT NOT NULL,
          max_usd REAL NOT NULL CHECK (max_usd > 0),
          estimate_usd REAL,
          cap_evidence_ref TEXT NOT NULL,
          receipt_id TEXT UNIQUE REFERENCES cost_entries(id) ON DELETE SET NULL,
          created_at TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'reserved'
            CHECK (status IN ('reserved', 'settled', 'released', 'expired')),
          expires_at TEXT NOT NULL,
          resolved_at TEXT,
          release_reason TEXT,
          updated_at TEXT NOT NULL
        );
        INSERT INTO production_cost_reservations_v23 (
          id, project_id, task_id, run_id, account_track_id, sku_id, tool_name, provider,
          operation_key, max_usd, estimate_usd, cap_evidence_ref, receipt_id, created_at,
          status, expires_at, resolved_at, release_reason, updated_at
        )
        SELECT id, project_id, task_id, run_id, account_track_id, sku_id, tool_name, provider,
               operation_key, max_usd, estimate_usd, cap_evidence_ref, receipt_id, created_at,
               status, expires_at, resolved_at, release_reason, updated_at
          FROM production_cost_reservations;
        DROP TABLE production_cost_reservations;
        ALTER TABLE production_cost_reservations_v23 RENAME TO production_cost_reservations;
        CREATE INDEX IF NOT EXISTS idx_cost_reservation_project
          ON production_cost_reservations(project_id);
        CREATE INDEX IF NOT EXISTS idx_cost_reservation_project_status
          ON production_cost_reservations(project_id, status);
        CREATE INDEX IF NOT EXISTS idx_cost_reservation_scope
          ON production_cost_reservations(project_id, account_track_id, sku_id, status);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_cost_reservation_active_operation
          ON production_cost_reservations(project_id, provider, operation_key)
          WHERE status IN ('reserved', 'settled');
      `)
    }
  },
  {
    version: 24,
    name: 'manager_task_contract_v24',
    up: (db) => {
      // 经营型 Manager 任务契约（SPEC V1.1 §7.3）：任务为什么存在、贡献哪条 KR、引用了哪些输入。
      // 三列都可空：NULL 表示历史任务或未声明，不回填旧行。
      // contributes_to 与 input_refs 存 JSON 文本，非法内容在读取时报错，不静默丢弃。
      addColumnIfMissing(db, 'tasks', 'objective_id', 'TEXT')
      addColumnIfMissing(db, 'tasks', 'contributes_to', 'TEXT')
      addColumnIfMissing(db, 'tasks', 'input_refs', 'TEXT')
    }
  },
  {
    version: 25,
    name: 'agent_run_cost_unknown_v25',
    disableForeignKeys: true,
    up: (db) => {
      // SPEC V1.1 §9.3：实际成本未知时保持 unknown，不得登记成 0。
      // 重建 agent_runs 去掉 cost_usd 的 NOT NULL 约束，让「未知」可以写成 NULL；
      // 旧版本把未知写成 0（实际成本未登记）的行还原为 NULL，已登记的真实成本保持原值。
      // 该表被 cost_entries 与 production_cost_reservations 的外键引用，重建期间临时关闭外键。
      db.exec(`
        CREATE TABLE agent_runs_v25 (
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
          cost_usd REAL,
          retry_of_run_id TEXT REFERENCES agent_runs(id) ON DELETE SET NULL,
          started_at TEXT NOT NULL,
          finished_at TEXT,
          runtime_id TEXT NOT NULL DEFAULT 'local_builtin',
          model_used TEXT,
          log_path TEXT,
          actual_cost_recorded INTEGER NOT NULL DEFAULT 0,
          prompt_references_json TEXT
        );
        INSERT INTO agent_runs_v25 (
          id, task_id, project_id, agent_role, triggered_by, status, input_version, summary,
          artifact_ids_json, error_message, cost_usd, retry_of_run_id, started_at, finished_at,
          runtime_id, model_used, log_path, actual_cost_recorded, prompt_references_json
        )
        SELECT id, task_id, project_id, agent_role, triggered_by, status, input_version, summary,
               artifact_ids_json, error_message,
               CASE WHEN cost_usd = 0 AND actual_cost_recorded = 0 THEN NULL ELSE cost_usd END,
               retry_of_run_id, started_at, finished_at,
               runtime_id, model_used, log_path, actual_cost_recorded, prompt_references_json
          FROM agent_runs;
        DROP TABLE agent_runs;
        ALTER TABLE agent_runs_v25 RENAME TO agent_runs;
        CREATE INDEX IF NOT EXISTS idx_agent_runs_task ON agent_runs(task_id, started_at);
        CREATE INDEX IF NOT EXISTS idx_agent_runs_project ON agent_runs(project_id, started_at);
      `)
    }
  },
  {
    version: 26,
    name: 'manager_runtime_state_v26',
    up: (db) => {
      // 计划版本计数（SPEC V1.1 §7.4）：单调递增、持久化在计划维度。
      addColumnIfMissing(db, 'plan_confirmations', 'version', 'INTEGER NOT NULL DEFAULT 1')

      // 跨回合幂等账本（SPEC V1.1 §7.2）：只记已应用（applied）的管理动作。
      // 同一项目里一个 actionId 只生效一次；依赖判断与恢复/新增任务上限也从这里累计。
      // 恢复/新增任务计数与动作写入同一事务，跨回合不会归零。
      db.exec(`
        CREATE TABLE IF NOT EXISTS manager_action_ledger (
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          action_id TEXT NOT NULL,
          action_kind TEXT NOT NULL,
          target_ref TEXT NOT NULL,
          envelope_json TEXT NOT NULL,
          receipt_json TEXT NOT NULL,
          recovery_attempts INTEGER NOT NULL DEFAULT 0,
          added_tasks INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          PRIMARY KEY (project_id, action_id)
        );
        CREATE INDEX IF NOT EXISTS idx_manager_action_ledger_project_kind
          ON manager_action_ledger(project_id, action_kind, created_at);

        CREATE TABLE IF NOT EXISTS manager_plan_tasks (
          plan_id TEXT NOT NULL,
          task_key TEXT NOT NULL,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          created_at TEXT NOT NULL,
          PRIMARY KEY (plan_id, task_key),
          FOREIGN KEY (plan_id) REFERENCES plan_confirmations(preview_token) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_manager_plan_tasks_task
          ON manager_plan_tasks(task_id);

        CREATE TABLE IF NOT EXISTS manager_events (
          event_id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          type TEXT NOT NULL,
          ref TEXT NOT NULL,
          occurred_at TEXT NOT NULL,
          state_version INTEGER NOT NULL,
          payload_json TEXT NOT NULL DEFAULT '{}',
          status TEXT NOT NULL DEFAULT 'pending'
            CHECK (status IN ('pending', 'processing', 'processed')),
          turn_id TEXT,
          received_at TEXT NOT NULL,
          processed_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_manager_events_pending
          ON manager_events(project_id, status, occurred_at);
        CREATE INDEX IF NOT EXISTS idx_manager_events_processed
          ON manager_events(project_id, processed_at);
      `)
    }
  },
  {
    version: 27,
    name: 'manager_event_recovery_v27',
    up: (db) => {
      // TK-Money V1.3 INT-15：事件收件箱加上租约、尝试次数、退避与人工阻塞状态。
      // processing 行带租约版本：提交结果与迟到回执都按「处理者 + 租约版本」做条件更新；
      // 旧版本卡在 processing 的行没有租约（lease_expires_at 为 NULL），启动时按过期租约恢复。
      // 旧事件原样保留，已处理 / 待处理的行状态不变。
      // 已经是新结构（例如迁移记录被删后重跑）时不重建，保留行上的尝试次数与退避时间。
      if (!getTableColumns(db, 'manager_events').has('lease_version')) {
        db.exec(`
          CREATE TABLE manager_events_v27 (
            event_id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            type TEXT NOT NULL,
            ref TEXT NOT NULL,
            occurred_at TEXT NOT NULL,
            state_version INTEGER NOT NULL,
            payload_json TEXT NOT NULL DEFAULT '{}',
            status TEXT NOT NULL DEFAULT 'pending'
              CHECK (status IN ('pending', 'processing', 'processed', 'needs_manual')),
            turn_id TEXT,
            received_at TEXT NOT NULL,
            processed_at TEXT,
            attempt_count INTEGER NOT NULL DEFAULT 0,
            lease_version INTEGER NOT NULL DEFAULT 0,
            lease_expires_at TEXT,
            next_attempt_at TEXT,
            last_error TEXT
          );
          INSERT INTO manager_events_v27 (
            event_id, project_id, type, ref, occurred_at, state_version, payload_json,
            status, turn_id, received_at, processed_at
          )
          SELECT event_id, project_id, type, ref, occurred_at, state_version, payload_json,
                 status, turn_id, received_at, processed_at
            FROM manager_events;
          DROP TABLE manager_events;
          ALTER TABLE manager_events_v27 RENAME TO manager_events;
        `)
      }
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_manager_events_pending
          ON manager_events(project_id, status, occurred_at);
        CREATE INDEX IF NOT EXISTS idx_manager_events_processed
          ON manager_events(project_id, processed_at);
        CREATE INDEX IF NOT EXISTS idx_manager_events_recovery
          ON manager_events(status, lease_expires_at);
        -- 每次领取留一行：一条事件被哪些回合处理过、各自怎么结束。事件行只记最近一个回合，
        -- 重试要把此前所有回合已生效的动作都交代给模型，所以单独记这份历史。
        CREATE TABLE IF NOT EXISTS manager_event_attempts (
          event_id TEXT NOT NULL REFERENCES manager_events(event_id) ON DELETE CASCADE,
          turn_id TEXT NOT NULL,
          attempt_count INTEGER NOT NULL DEFAULT 0,
          lease_version INTEGER NOT NULL DEFAULT 0,
          started_at TEXT NOT NULL,
          ended_at TEXT,
          outcome TEXT
            CHECK (outcome IN ('processed', 'rescheduled', 'needs_manual', 'stale')),
          error TEXT,
          PRIMARY KEY (event_id, turn_id)
        );
        CREATE INDEX IF NOT EXISTS idx_manager_event_attempts_turn
          ON manager_event_attempts(turn_id);
      `)
      // 动作幂等账本记住是哪个回合应用的：崩溃后重试时把已生效的回执回喂给模型，只继续未完成的部分。
      addColumnIfMissing(db, 'manager_action_ledger', 'turn_id', 'TEXT')
    }
  },
  {
    version: 28,
    name: 'cost_authorization_v28',
    up: (db) => {
      // TK-Money V1.3 INT-16：自动化费用授权。Manager / Worker 对外部运行时的调用先过这张表：
      // 计费方式、允许的运行时、额外支出上限、按量付费的单次可信上限或订阅额度来源。
      // 已有的项目逐个打上「待确认计费方式」：旧版的预算数值零可能只是没启用金额检查，
      // 不能据此推导出付费同意；要由 CEO 明确确认后才生效。
      const now = new Date().toISOString()
      db.exec(`
        CREATE TABLE IF NOT EXISTS project_cost_authorizations (
          project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
          status TEXT NOT NULL DEFAULT 'unconfirmed'
            CHECK (status IN ('unconfirmed', 'active', 'revoked')),
          billing_mode TEXT
            CHECK (billing_mode IN ('free', 'subscription', 'pay_as_you_go')),
          allowed_runtimes_json TEXT NOT NULL DEFAULT '[]',
          extra_spend_cap_usd REAL NOT NULL DEFAULT 0 CHECK (extra_spend_cap_usd >= 0),
          currency TEXT NOT NULL DEFAULT 'USD',
          per_call_cap_usd REAL,
          per_call_cap_evidence_ref TEXT,
          subscription_source TEXT,
          subscription_daily_call_limit INTEGER,
          authorization_id TEXT NOT NULL UNIQUE,
          origin TEXT NOT NULL
            CHECK (origin IN ('ceo', 'migration', 'none')),
          decided_at TEXT NOT NULL,
          revoked_at TEXT,
          note TEXT,
          updated_at TEXT NOT NULL
        );
      `)
      // 已有项目逐个打标记；迁移记录被删后重跑时不覆盖已有行
      db.prepare(
        `INSERT OR IGNORE INTO project_cost_authorizations (
           project_id, status, billing_mode, allowed_runtimes_json, extra_spend_cap_usd, currency,
           per_call_cap_usd, per_call_cap_evidence_ref, subscription_source, subscription_daily_call_limit,
           authorization_id, origin, decided_at, revoked_at, note, updated_at
         )
         SELECT id, 'unconfirmed', NULL, '[]', 0, 'USD', NULL, NULL, NULL, NULL,
                'unconfirmed:' || id, 'migration', ?, NULL,
                '旧版项目的预算数值零可能只是未启用金额检查；迁移时标记为待确认，未自动推导付费同意',
                ?
           FROM projects`
      ).run(now, now)
      // 每笔预占与费用记下是哪份授权下产生的，以及费用的来源（按量付费 / 订阅 / 免费）
      addColumnIfMissing(db, 'production_cost_reservations', 'authorization_id', 'TEXT')
      addColumnIfMissing(db, 'cost_entries', 'authorization_id', 'TEXT')
      addColumnIfMissing(db, 'cost_entries', 'cost_source', 'TEXT')
    }
  },
  {
    version: 29,
    name: 'plan_preview_persistence_v29',
    up: (db) => {
      // TK-Money V1.3 INT-14：计划预览的持久化快照。SQLite 是真值来源，内存缓存只做加速。
      // plan_confirmations 保持原样：确认记录仍是已确认计划的版本来源，预览状态单独记在这里。
      // confirm_result_json 存最近一次确认尝试的类型化回执（成功 / 部分跳过 / 零任务 / 失败），
      // 供卡片在重启后不依赖消息 actedAt 也能读出真实结果。
      db.exec(`
        CREATE TABLE IF NOT EXISTS plan_previews (
          preview_token TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          version INTEGER NOT NULL DEFAULT 1,
          content_hash TEXT NOT NULL,
          preview_json TEXT NOT NULL,
          source TEXT NOT NULL DEFAULT 'coordinator'
            CHECK (source IN ('coordinator', 'manager', 'goal')),
          input_versions_json TEXT NOT NULL DEFAULT '[]',
          authorization_revision TEXT,
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending'
            CHECK (status IN ('pending', 'confirmed', 'cancelled', 'expired', 'superseded')),
          superseded_by TEXT,
          confirm_result_json TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_plan_previews_project_status
          ON plan_previews(project_id, status, created_at);
        CREATE INDEX IF NOT EXISTS idx_plan_previews_expiry
          ON plan_previews(status, expires_at);
      `)
    }
  },
  {
    version: 30,
    name: 'runtime_adapter_observations_v30',
    up: (db) => {
      // HC-16：宿主 Runtime 适配器观测指纹。只由宿主主体（utility/db/runtime-adapter-observations.ts）
      // 写入，模型输出、网页、用户原文或执行契约都不能成为观测来源。新表为纯增量，不改既有表。
      db.exec(`
        CREATE TABLE IF NOT EXISTS runtime_adapter_observations (
          id TEXT PRIMARY KEY,
          runtime TEXT NOT NULL,
          adapter_version TEXT NOT NULL,
          os TEXT NOT NULL,
          config_digest TEXT NOT NULL,
          verified_at TEXT NOT NULL,
          result TEXT NOT NULL CHECK (result IN ('verified', 'failed', 'unverified')),
          reason TEXT,
          source TEXT NOT NULL,
          recorded_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_runtime_adapter_observations_runtime
          ON runtime_adapter_observations(runtime, recorded_at);
      `)
    }
  },
  {
    version: 31,
    name: 'long_run_checkpoints_v31',
    up: (db) => {
      // TK-Money V1.4 R4 AA-05：长程执行检查点。所有列都是新增表，不改旧表。
      // 一个 scope_key 是一次持续续跑的逻辑线；seq 递增保留每次尝试的证据；
      // (scope, scope_key, attempt_key) 是幂等键：同一 attempt 重放不会重复计费。
      // lease_version 是围栏：旧处理者拿着过期版本回写会被条件更新拒绝。
      db.exec(`
        CREATE TABLE IF NOT EXISTS run_checkpoints (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
          run_id TEXT REFERENCES agent_runs(id) ON DELETE SET NULL,
          scope TEXT NOT NULL CHECK (scope IN ('manager_event', 'worker_workspace')),
          scope_key TEXT NOT NULL,
          seq INTEGER NOT NULL,
          attempt_key TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'active'
            CHECK (status IN ('active', 'waiting', 'completed', 'cancelled', 'superseded')),
          input_version TEXT,
          baseline_version TEXT,
          accepted_outputs_json TEXT NOT NULL DEFAULT '[]',
          usage_json TEXT NOT NULL DEFAULT '{}',
          budget_json TEXT NOT NULL DEFAULT '{}',
          external_requests_json TEXT NOT NULL DEFAULT '[]',
          pending_actions_json TEXT NOT NULL DEFAULT '[]',
          next_action TEXT,
          progress_json TEXT NOT NULL DEFAULT '[]',
          policy_fingerprint TEXT,
          config_fingerprint TEXT,
          reason TEXT,
          lease_owner TEXT,
          lease_version INTEGER NOT NULL DEFAULT 0,
          lease_expires_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          finished_at TEXT,
          UNIQUE (scope, scope_key, attempt_key),
          UNIQUE (scope, scope_key, seq)
        );
        CREATE INDEX IF NOT EXISTS idx_run_checkpoints_scope
          ON run_checkpoints(scope, scope_key, seq);
        CREATE INDEX IF NOT EXISTS idx_run_checkpoints_project
          ON run_checkpoints(project_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_run_checkpoints_task
          ON run_checkpoints(task_id, created_at);
      `)
    }
  },
  {
    version: 32,
    name: 'work_order_core_v32',
    up: (db) => {
      // TK-Money V1.4 R4 M5-A（PM-01–PM-05）：需求工单、不可变基线、条件、任务关联、
      // 生命周期事件与确认幂等账本。全部为新增表，不改既有表。
      db.exec(`
        CREATE TABLE IF NOT EXISTS work_orders (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          title TEXT NOT NULL,
          owner_id TEXT NOT NULL,
          state TEXT NOT NULL DEFAULT 'draft'
            CHECK (state IN ('draft', 'clarifying', 'pending_confirmation', 'active', 'paused', 'in_review', 'closed', 'cancelled')),
          revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
          baseline_version INTEGER NOT NULL DEFAULT 0 CHECK (baseline_version >= 0),
          plan_id TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          confirmed_at TEXT,
          last_transition_at TEXT,
          closed_at TEXT,
          cancelled_at TEXT,
          paused_at TEXT,
          CHECK (length(trim(title)) > 0),
          CHECK (length(trim(owner_id)) > 0)
        );
        CREATE INDEX IF NOT EXISTS idx_work_orders_project_state
          ON work_orders(project_id, state, updated_at);

        CREATE TABLE IF NOT EXISTS work_order_proposals (
          id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          status TEXT NOT NULL DEFAULT 'draft'
            CHECK (status IN ('draft', 'pending_confirmation', 'confirmed', 'superseded', 'cancelled')),
          target_baseline_version INTEGER NOT NULL CHECK (target_baseline_version >= 1),
          content_json TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          submitted_at TEXT,
          confirmed_at TEXT,
          confirmed_by TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_work_order_proposals_order
          ON work_order_proposals(order_id, created_at);

        CREATE TABLE IF NOT EXISTS work_order_baselines (
          order_id TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
          version INTEGER NOT NULL CHECK (version >= 1),
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          title TEXT NOT NULL,
          owner_id TEXT NOT NULL,
          original_ref_json TEXT NOT NULL,
          intent_json TEXT NOT NULL,
          constraints_json TEXT NOT NULL DEFAULT '[]',
          plan_id TEXT,
          deadline TEXT,
          timezone TEXT,
          pending_authorizations_json TEXT NOT NULL DEFAULT '[]',
          approved_by TEXT NOT NULL,
          approved_at TEXT NOT NULL,
          source_proposal_id TEXT,
          created_at TEXT NOT NULL,
          PRIMARY KEY (order_id, version)
        );
        CREATE INDEX IF NOT EXISTS idx_work_order_baselines_order_project
          ON work_order_baselines(order_id, project_id);

        CREATE TABLE IF NOT EXISTS work_order_criteria (
          order_id TEXT NOT NULL,
          baseline_version INTEGER NOT NULL,
          id TEXT NOT NULL,
          ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
          required INTEGER NOT NULL CHECK (required IN (0, 1)),
          statement TEXT NOT NULL,
          method TEXT NOT NULL DEFAULT '',
          scope TEXT NOT NULL,
          source TEXT NOT NULL,
          target_json TEXT NOT NULL,
          window_json TEXT,
          verifier TEXT NOT NULL DEFAULT '',
          PRIMARY KEY (order_id, baseline_version, id),
          FOREIGN KEY (order_id, baseline_version)
            REFERENCES work_order_baselines(order_id, version) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_work_order_criteria_order
          ON work_order_criteria(order_id, baseline_version);

        CREATE TABLE IF NOT EXISTS work_order_task_links (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          order_id TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          baseline_version INTEGER NOT NULL,
          purpose TEXT NOT NULL CHECK (purpose IN ('direct', 'support', 'exploration')),
          criterion_ids_json TEXT NOT NULL DEFAULT '[]',
          supports_json TEXT NOT NULL DEFAULT '[]',
          purpose_note TEXT NOT NULL DEFAULT '',
          question TEXT,
          stop_condition TEXT,
          review_at TEXT,
          resource_limit TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          FOREIGN KEY (order_id, baseline_version)
            REFERENCES work_order_baselines(order_id, version) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_work_order_task_links_order
          ON work_order_task_links(order_id, baseline_version);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_work_order_task_links_task
          ON work_order_task_links(task_id);

        CREATE TABLE IF NOT EXISTS work_order_transitions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          order_id TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
          seq INTEGER NOT NULL CHECK (seq >= 1),
          action TEXT NOT NULL,
          from_state TEXT NOT NULL,
          to_state TEXT NOT NULL,
          from_revision INTEGER NOT NULL,
          to_revision INTEGER NOT NULL,
          baseline_version INTEGER NOT NULL,
          actor TEXT NOT NULL,
          reason TEXT,
          metadata_json TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL,
          UNIQUE (order_id, seq)
        );
        CREATE INDEX IF NOT EXISTS idx_work_order_transitions_order
          ON work_order_transitions(order_id, seq);

        CREATE TABLE IF NOT EXISTS work_order_requests (
          request_id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
          proposal_id TEXT NOT NULL,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          request_kind TEXT NOT NULL DEFAULT 'confirm' CHECK (request_kind IN ('confirm')),
          fingerprint TEXT NOT NULL,
          response_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_work_order_requests_order
          ON work_order_requests(order_id, created_at);

        CREATE TRIGGER IF NOT EXISTS trg_work_order_baselines_no_update
        BEFORE UPDATE ON work_order_baselines
        BEGIN
          SELECT RAISE(ABORT, 'work_order_baselines is append-only');
        END;
        CREATE TRIGGER IF NOT EXISTS trg_work_order_baselines_no_delete
        BEFORE DELETE ON work_order_baselines
        BEGIN
          SELECT RAISE(ABORT, 'work_order_baselines is append-only');
        END;
        CREATE TRIGGER IF NOT EXISTS trg_work_order_criteria_no_update
        BEFORE UPDATE ON work_order_criteria
        BEGIN
          SELECT RAISE(ABORT, 'work_order_criteria is append-only');
        END;
        CREATE TRIGGER IF NOT EXISTS trg_work_order_criteria_no_delete
        BEFORE DELETE ON work_order_criteria
        BEGIN
          SELECT RAISE(ABORT, 'work_order_criteria is append-only');
        END;
      `)
    }
  },
  {
    version: 33,
    name: 'work_order_acceptance_v33',
    up: (db) => {
      // TK-Money V1.4 R4 M5-C（PM-12–PM-15）：验收证据、归因观察、签收快照、
      // 待复核标记与验收争议。除给条件追加参考分权重外，全部为新增表。
      addColumnIfMissing(db, 'work_order_criteria', 'weight', 'REAL NOT NULL DEFAULT 1')
      db.exec(`
        CREATE TABLE IF NOT EXISTS work_order_evidence (
          id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          baseline_version INTEGER NOT NULL CHECK (baseline_version >= 1),
          criterion_id TEXT NOT NULL,
          version INTEGER NOT NULL CHECK (version >= 1),
          source_event_key TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('number', 'boolean', 'artifact', 'manual')),
          evidence_hash TEXT NOT NULL,
          scope TEXT NOT NULL,
          source TEXT NOT NULL,
          unit TEXT,
          window_json TEXT,
          query_json TEXT NOT NULL DEFAULT '{}',
          actual_value_json TEXT,
          artifact_id TEXT REFERENCES assets(id) ON DELETE SET NULL,
          signed_by TEXT NOT NULL,
          observed_at TEXT NOT NULL,
          note TEXT,
          status TEXT NOT NULL DEFAULT 'active'
            CHECK (status IN ('active', 'revoked', 'superseded')),
          revoked_at TEXT,
          revoked_by TEXT,
          revocation_reason TEXT,
          superseded_by TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (order_id, criterion_id, source_event_key),
          UNIQUE (order_id, baseline_version, criterion_id, version)
        );
        CREATE INDEX IF NOT EXISTS idx_work_order_evidence_order
          ON work_order_evidence(order_id, baseline_version, criterion_id);

        CREATE TABLE IF NOT EXISTS work_order_metric_observations (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          order_id TEXT REFERENCES work_orders(id) ON DELETE CASCADE,
          criterion_id TEXT,
          source_event_key TEXT NOT NULL,
          metric_key TEXT NOT NULL,
          value REAL NOT NULL,
          unit TEXT NOT NULL DEFAULT '',
          observed_at TEXT NOT NULL,
          window_start TEXT,
          window_end TEXT,
          attribution TEXT NOT NULL DEFAULT 'pending_attribution'
            CHECK (attribution IN ('pending_attribution', 'attributed')),
          source TEXT NOT NULL,
          source_ref TEXT,
          payload_json TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (source_event_key),
          CHECK ((attribution = 'pending_attribution' AND order_id IS NULL)
            OR (attribution = 'attributed' AND order_id IS NOT NULL))
        );
        CREATE INDEX IF NOT EXISTS idx_work_order_metric_observations_order
          ON work_order_metric_observations(order_id, metric_key);
        CREATE INDEX IF NOT EXISTS idx_work_order_metric_observations_project
          ON work_order_metric_observations(project_id, attribution);

        CREATE TABLE IF NOT EXISTS work_order_acceptances (
          id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          baseline_version INTEGER NOT NULL,
          verdict TEXT NOT NULL CHECK (verdict IN ('achieved', 'partial', 'not_achieved', 'unverifiable')),
          results_json TEXT NOT NULL,
          evidence_refs_json TEXT NOT NULL DEFAULT '[]',
          checks_json TEXT NOT NULL DEFAULT '{}',
          signed_by TEXT NOT NULL,
          signed_at TEXT NOT NULL,
          reason TEXT,
          snapshot_hash TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_work_order_acceptances_order
          ON work_order_acceptances(order_id, signed_at);

        CREATE TRIGGER IF NOT EXISTS trg_work_order_acceptances_no_update
        BEFORE UPDATE ON work_order_acceptances
        BEGIN
          SELECT RAISE(ABORT, 'work_order_acceptances is append-only');
        END;
        CREATE TRIGGER IF NOT EXISTS trg_work_order_acceptances_no_delete
        BEFORE DELETE ON work_order_acceptances
        BEGIN
          SELECT RAISE(ABORT, 'work_order_acceptances is append-only');
        END;

        CREATE TABLE IF NOT EXISTS work_order_acceptance_reviews (
          id TEXT PRIMARY KEY,
          acceptance_id TEXT NOT NULL REFERENCES work_order_acceptances(id) ON DELETE CASCADE,
          order_id TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
          code TEXT NOT NULL
            CHECK (code IN ('evidence_revoked', 'evidence_version_changed', 'baseline_changed', 'manual')),
          detail TEXT,
          evidence_id TEXT,
          notified_to TEXT,
          created_at TEXT NOT NULL,
          resolved_at TEXT,
          resolved_by TEXT,
          resolution TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_work_order_acceptance_reviews_order
          ON work_order_acceptance_reviews(order_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_work_order_acceptance_reviews_acceptance
          ON work_order_acceptance_reviews(acceptance_id);

        CREATE TABLE IF NOT EXISTS work_order_acceptance_disputes (
          id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
          criterion_id TEXT,
          required INTEGER NOT NULL DEFAULT 1 CHECK (required IN (0, 1)),
          statement TEXT NOT NULL,
          raised_by TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
          created_at TEXT NOT NULL,
          resolved_at TEXT,
          resolved_by TEXT,
          resolution TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_work_order_acceptance_disputes_order
          ON work_order_acceptance_disputes(order_id, status);
      `)
    }
  },
  {
    version: 34,
    name: 'work_order_blockers_v34',
    up: (db) => {
      // TK-Money V1.4 R4 M5-D（PM-09–PM-11）：工单阻塞、sourceEventId 幂等账本与复查运行状态。
      // 全部为新增表；不改既有表结构与数据。
      db.exec(`
        CREATE TABLE IF NOT EXISTS work_order_blockers (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          order_id TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
          source_event_id TEXT NOT NULL,
          source_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
          kind TEXT NOT NULL CHECK (kind IN (
            'task_failed', 'delivery_rejected', 'cancellation_gap', 'coverage_gap',
            'evidence_invalidated', 'evidence_version_changed', 'data_updated',
            'recheck_due', 'manual'
          )),
          facts_json TEXT NOT NULL DEFAULT '[]',
          reason TEXT NOT NULL,
          criterion_ids_json TEXT NOT NULL DEFAULT '[]',
          task_ids_json TEXT NOT NULL DEFAULT '[]',
          owner TEXT NOT NULL,
          decide_by TEXT,
          next_check TEXT NOT NULL,
          state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'resolved')),
          merge_key TEXT NOT NULL DEFAULT '',
          alternatives_json TEXT NOT NULL DEFAULT '[]',
          resolution_ref TEXT,
          resolution_kind TEXT CHECK (resolution_kind IS NULL OR resolution_kind IN ('evidence', 'task', 'coverage')),
          resolution_note TEXT,
          resolution_json TEXT,
          resolved_at TEXT,
          resolved_by TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          CHECK (state <> 'resolved' OR resolution_ref IS NOT NULL)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_work_order_blockers_source_event
          ON work_order_blockers(source_event_id);
        CREATE INDEX IF NOT EXISTS idx_work_order_blockers_order_state
          ON work_order_blockers(order_id, state);
        CREATE INDEX IF NOT EXISTS idx_work_order_blockers_next_check
          ON work_order_blockers(order_id, next_check);
        CREATE INDEX IF NOT EXISTS idx_work_order_blockers_merge
          ON work_order_blockers(order_id, merge_key, state);

        CREATE TABLE IF NOT EXISTS work_order_blocker_events (
          source_event_id TEXT PRIMARY KEY,
          blocker_id TEXT NOT NULL REFERENCES work_order_blockers(id) ON DELETE CASCADE,
          kind TEXT NOT NULL,
          occurred_at TEXT NOT NULL,
          payload_json TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_work_order_blocker_events_blocker
          ON work_order_blocker_events(blocker_id);

        CREATE TABLE IF NOT EXISTS work_order_recheck_runs (
          order_id TEXT PRIMARY KEY REFERENCES work_orders(id) ON DELETE CASCADE,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          last_checked_at TEXT NOT NULL,
          last_plan_hash TEXT,
          last_event_keys_json TEXT NOT NULL DEFAULT '[]',
          run_count INTEGER NOT NULL DEFAULT 0 CHECK (run_count >= 0),
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_work_order_recheck_runs_project
          ON work_order_recheck_runs(project_id, last_checked_at);
      `)
    }
  },
  {
    version: 35,
    name: 'worker_collaboration_v35',
    up: (db) => {
      // TK-Money V1.4 R4 AA-08：多 Worker 独立运行范围、资源租约、产物共享/读取与协作消息。
      // 全部为新增表；不改既有表结构或数据。
      db.exec(`
        CREATE TABLE IF NOT EXISTS collab_worker_scopes (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          order_id TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          run_id TEXT REFERENCES agent_runs(id) ON DELETE SET NULL,
          worker_id TEXT NOT NULL CHECK (length(trim(worker_id)) > 0),
          workspace_dir TEXT NOT NULL CHECK (length(trim(workspace_dir)) > 0),
          input_version TEXT NOT NULL CHECK (length(trim(input_version)) > 0),
          input_hash TEXT NOT NULL,
          input_manifest_json TEXT NOT NULL DEFAULT '{}',
          baseline_version INTEGER NOT NULL CHECK (baseline_version >= 1),
          budget_json TEXT NOT NULL DEFAULT '{}',
          usage_json TEXT NOT NULL DEFAULT '{}',
          status TEXT NOT NULL DEFAULT 'active'
            CHECK (status IN ('active', 'completed', 'cancelled')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          closed_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_collab_worker_scopes_order
          ON collab_worker_scopes(order_id, status, created_at);
        CREATE INDEX IF NOT EXISTS idx_collab_worker_scopes_task
          ON collab_worker_scopes(task_id, status);
        CREATE INDEX IF NOT EXISTS idx_collab_worker_scopes_project
          ON collab_worker_scopes(project_id, created_at);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_collab_worker_scopes_workspace
          ON collab_worker_scopes(workspace_dir);

        CREATE TABLE IF NOT EXISTS collab_resource_leases (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          order_id TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
          scope_id TEXT NOT NULL REFERENCES collab_worker_scopes(id) ON DELETE CASCADE,
          resource_kind TEXT NOT NULL
            CHECK (resource_kind IN ('account', 'file_write', 'browser_page', 'publish_target')),
          resource_key TEXT NOT NULL CHECK (length(trim(resource_key)) > 0),
          lease_token TEXT NOT NULL,
          fence INTEGER NOT NULL CHECK (fence >= 1),
          status TEXT NOT NULL DEFAULT 'held'
            CHECK (status IN ('held', 'released', 'expired')),
          acquired_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          released_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_collab_resource_leases_held
          ON collab_resource_leases(resource_kind, resource_key) WHERE status = 'held';
        CREATE INDEX IF NOT EXISTS idx_collab_resource_leases_scope
          ON collab_resource_leases(scope_id, status);
        CREATE INDEX IF NOT EXISTS idx_collab_resource_leases_resource
          ON collab_resource_leases(resource_kind, resource_key, fence);

        CREATE TABLE IF NOT EXISTS collab_artifact_shares (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          order_id TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
          source_scope_id TEXT NOT NULL REFERENCES collab_worker_scopes(id) ON DELETE CASCADE,
          source_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          target_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          artifact_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
          artifact_version_no INTEGER NOT NULL CHECK (artifact_version_no >= 1),
          artifact_sha256 TEXT NOT NULL,
          series_key TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
          created_at TEXT NOT NULL,
          revoked_at TEXT,
          revoked_by TEXT,
          revoke_reason TEXT
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_collab_artifact_shares_active
          ON collab_artifact_shares(artifact_id, target_task_id) WHERE status = 'active';
        CREATE INDEX IF NOT EXISTS idx_collab_artifact_shares_target
          ON collab_artifact_shares(target_task_id, status);
        CREATE INDEX IF NOT EXISTS idx_collab_artifact_shares_source
          ON collab_artifact_shares(source_task_id, status);
        CREATE INDEX IF NOT EXISTS idx_collab_artifact_shares_artifact
          ON collab_artifact_shares(artifact_id);

        CREATE TABLE IF NOT EXISTS collab_artifact_reads (
          id TEXT PRIMARY KEY,
          share_id TEXT NOT NULL REFERENCES collab_artifact_shares(id) ON DELETE CASCADE,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          order_id TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
          reader_scope_id TEXT NOT NULL REFERENCES collab_worker_scopes(id) ON DELETE CASCADE,
          reader_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          artifact_id TEXT NOT NULL,
          artifact_version_no INTEGER NOT NULL CHECK (artifact_version_no >= 1),
          sha256 TEXT NOT NULL,
          observed_sha256 TEXT,
          byte_length INTEGER,
          status TEXT NOT NULL
            CHECK (status IN ('valid', 'stale', 'revoked', 'failed')),
          error_code TEXT,
          error_message TEXT,
          read_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_collab_artifact_reads_share
          ON collab_artifact_reads(share_id, read_at);
        CREATE INDEX IF NOT EXISTS idx_collab_artifact_reads_reader
          ON collab_artifact_reads(reader_scope_id, status, read_at);

        CREATE TABLE IF NOT EXISTS collab_messages (
          id TEXT PRIMARY KEY,
          request_id TEXT NOT NULL UNIQUE,
          seq INTEGER NOT NULL CHECK (seq >= 1),
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          order_id TEXT NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
          kind TEXT NOT NULL DEFAULT 'request'
            CHECK (kind IN ('request', 'response', 'notice')),
          message_version INTEGER NOT NULL DEFAULT 1 CHECK (message_version >= 1),
          source_scope_id TEXT NOT NULL REFERENCES collab_worker_scopes(id) ON DELETE CASCADE,
          source_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          source_worker_id TEXT NOT NULL,
          target_scope_id TEXT REFERENCES collab_worker_scopes(id) ON DELETE SET NULL,
          target_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
          target_worker_id TEXT,
          baseline_version INTEGER NOT NULL CHECK (baseline_version >= 1),
          artifact_refs_json TEXT NOT NULL DEFAULT '[]',
          question TEXT NOT NULL CHECK (length(trim(question)) > 0),
          status TEXT NOT NULL DEFAULT 'unread'
            CHECK (status IN ('unread', 'read', 'completed', 'cancelled')),
          result TEXT,
          result_json TEXT,
          reply_to_request_id TEXT,
          fingerprint TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          read_at TEXT,
          read_by_scope_id TEXT,
          completed_at TEXT,
          completed_by_scope_id TEXT,
          UNIQUE (order_id, seq),
          CHECK (target_scope_id IS NOT NULL OR target_task_id IS NOT NULL OR target_worker_id IS NOT NULL)
        );
        CREATE INDEX IF NOT EXISTS idx_collab_messages_order
          ON collab_messages(order_id, seq);
        CREATE INDEX IF NOT EXISTS idx_collab_messages_target_scope
          ON collab_messages(target_scope_id, status, created_at);
        CREATE INDEX IF NOT EXISTS idx_collab_messages_target_task
          ON collab_messages(target_task_id, status, created_at);
      `)
    }
  },
  {
    version: 36,
    name: 'scheduler_hooks_v36',
    up: (db) => {
      // TK-Money V1.4 R4 M4 — ADE-13 持久化调度 / ADE-14 生命周期 Hooks。
      // 全部为新增表；不改既有 manager_events 路径或其它表结构。
      db.exec(`
        CREATE TABLE IF NOT EXISTS scheduler_schedules (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          order_id TEXT REFERENCES work_orders(id) ON DELETE SET NULL,
          name TEXT NOT NULL CHECK (length(trim(name)) > 0),
          purpose TEXT NOT NULL CHECK (length(trim(purpose)) > 0),
          trigger_json TEXT NOT NULL,
          timezone TEXT NOT NULL,
          rule_version INTEGER NOT NULL DEFAULT 1 CHECK (rule_version >= 1),
          executor TEXT NOT NULL CHECK (executor IN ('manager')),
          required_scopes_json TEXT NOT NULL DEFAULT '[]',
          cost_limit_usd REAL NOT NULL DEFAULT 0 CHECK (cost_limit_usd >= 0),
          enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
          missed_policy TEXT NOT NULL DEFAULT 'coalesce'
            CHECK (missed_policy IN ('coalesce', 'run_each')),
          next_run_at TEXT,
          last_scheduled_slot TEXT,
          last_receipt_json TEXT,
          depends_on_schedule_ids_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          disabled_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_scheduler_schedules_due
          ON scheduler_schedules(enabled, next_run_at);
        CREATE INDEX IF NOT EXISTS idx_scheduler_schedules_project
          ON scheduler_schedules(project_id, enabled);
        CREATE INDEX IF NOT EXISTS idx_scheduler_schedules_order
          ON scheduler_schedules(order_id);

        CREATE TABLE IF NOT EXISTS scheduler_checks (
          check_key TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          order_id TEXT REFERENCES work_orders(id) ON DELETE SET NULL,
          order_version INTEGER NOT NULL DEFAULT 0 CHECK (order_version >= 0),
          purpose TEXT NOT NULL,
          window_start TEXT NOT NULL,
          window_end TEXT NOT NULL,
          rule_version INTEGER NOT NULL DEFAULT 0 CHECK (rule_version >= 0),
          schedule_id TEXT REFERENCES scheduler_schedules(id) ON DELETE SET NULL,
          required_scopes_json TEXT NOT NULL DEFAULT '[]',
          status TEXT NOT NULL DEFAULT 'candidate'
            CHECK (status IN ('candidate', 'queued', 'consumed', 'blocked', 'cancelled')),
          missed_count INTEGER NOT NULL DEFAULT 0 CHECK (missed_count >= 0),
          sources_json TEXT NOT NULL DEFAULT '[]',
          queued_event_id TEXT,
          last_gate_code TEXT,
          last_gate_reason TEXT,
          lease_owner TEXT,
          lease_version INTEGER NOT NULL DEFAULT 0 CHECK (lease_version >= 0),
          lease_expires_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          consumed_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_scheduler_checks_project
          ON scheduler_checks(project_id, status, created_at);
        CREATE INDEX IF NOT EXISTS idx_scheduler_checks_event
          ON scheduler_checks(queued_event_id);
        CREATE INDEX IF NOT EXISTS idx_scheduler_checks_lease
          ON scheduler_checks(status, lease_expires_at);

        CREATE TABLE IF NOT EXISTS scheduler_occurrences (
          id TEXT PRIMARY KEY,
          schedule_id TEXT NOT NULL REFERENCES scheduler_schedules(id) ON DELETE CASCADE,
          slot_key TEXT NOT NULL,
          scheduled_for TEXT NOT NULL,
          check_key TEXT NOT NULL REFERENCES scheduler_checks(check_key) ON DELETE CASCADE,
          missed INTEGER NOT NULL DEFAULT 0 CHECK (missed IN (0, 1)),
          created_at TEXT NOT NULL,
          UNIQUE (schedule_id, slot_key)
        );
        CREATE INDEX IF NOT EXISTS idx_scheduler_occurrences_check
          ON scheduler_occurrences(check_key);
        CREATE INDEX IF NOT EXISTS idx_scheduler_occurrences_schedule
          ON scheduler_occurrences(schedule_id, scheduled_for);

        CREATE TABLE IF NOT EXISTS scheduler_external_receipts (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          schedule_id TEXT NOT NULL REFERENCES scheduler_schedules(id) ON DELETE CASCADE,
          occurrence_id TEXT NOT NULL REFERENCES scheduler_occurrences(id) ON DELETE CASCADE,
          check_key TEXT NOT NULL,
          external_action_key TEXT NOT NULL UNIQUE CHECK (length(trim(external_action_key)) > 0),
          status TEXT NOT NULL CHECK (status IN ('succeeded', 'failed', 'unknown')),
          amount_usd REAL,
          receipt_json TEXT NOT NULL DEFAULT '{}',
          recorded_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_scheduler_external_receipts_schedule
          ON scheduler_external_receipts(schedule_id, recorded_at);
        CREATE INDEX IF NOT EXISTS idx_scheduler_external_receipts_check
          ON scheduler_external_receipts(check_key);

        CREATE TABLE IF NOT EXISTS lifecycle_hook_sources (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          label TEXT NOT NULL DEFAULT '',
          secret TEXT NOT NULL,
          enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          disabled_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_lifecycle_hook_sources_project
          ON lifecycle_hook_sources(project_id, enabled);

        CREATE TABLE IF NOT EXISTS lifecycle_hook_deliveries (
          id TEXT PRIMARY KEY,
          source_id TEXT NOT NULL REFERENCES lifecycle_hook_sources(id) ON DELETE CASCADE,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          replay_id TEXT NOT NULL,
          received_at TEXT NOT NULL,
          decision TEXT NOT NULL CHECK (decision IN ('accepted', 'rejected')),
          code TEXT NOT NULL,
          reason TEXT NOT NULL DEFAULT '',
          payload_hash TEXT NOT NULL,
          payload_json TEXT NOT NULL DEFAULT '{}',
          check_key TEXT,
          UNIQUE (source_id, replay_id)
        );
        CREATE INDEX IF NOT EXISTS idx_lifecycle_hook_deliveries_project
          ON lifecycle_hook_deliveries(project_id, received_at);
        CREATE INDEX IF NOT EXISTS idx_lifecycle_hook_deliveries_check
          ON lifecycle_hook_deliveries(check_key);
      `)
    }
  },
  {
    version: 37,
    name: 'agent_session_run_links_v37',
    up: (db) => {
      // SPEC V0.1 EQ-09：业务 Run 与原生根 Session 的显式归属（一 Run 一条根会话链接），
      // 以及与交互式 panel/bot 聊天分开的用途。旧会话一律视为 interactive。
      addColumnIfMissing(
        db,
        'agent_sessions',
        'purpose',
        "TEXT NOT NULL DEFAULT 'interactive' CHECK (purpose IN ('interactive', 'task_run'))"
      )
      db.exec(`
        CREATE TABLE IF NOT EXISTS agent_session_run_links (
          run_id TEXT PRIMARY KEY REFERENCES agent_runs(id) ON DELETE CASCADE,
          session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          input_version TEXT,
          configuration_fingerprint TEXT,
          work_dir TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_agent_session_run_links_session
          ON agent_session_run_links(session_id);
        CREATE INDEX IF NOT EXISTS idx_agent_session_run_links_task
          ON agent_session_run_links(task_id);
        CREATE INDEX IF NOT EXISTS idx_agent_session_run_links_project
          ON agent_session_run_links(project_id);
      `)
    }
  },
  {
    version: 38,
    name: 'worker_lease_stop_gate_v38',
    up: (db) => {
      // REL-10：停止结果未核实/在途未结算时给现有资源租约加释放阻断标记，
      // 阻止过期自动接管与普通释放；不新增资源表或资源管理系统。
      addColumnIfMissing(db, 'collab_resource_leases', 'release_blocked_reason', 'TEXT')
      addColumnIfMissing(db, 'collab_resource_leases', 'release_blocked_at', 'TEXT')
    }
  },
  {
    version: 39,
    name: 'run_stop_block_v39',
    up: (db) => {
      // 停止阻断事实持久化在 AgentRun（不依赖可编辑的 Task 状态或 blockedReason）；
      // 同时回填 v38 未覆盖的升级前遗留 active scope + held 租约。
      addColumnIfMissing(db, 'agent_runs', 'stop_blocked_reason', 'TEXT')
      addColumnIfMissing(db, 'agent_runs', 'stop_blocked_at', 'TEXT')
      const now = new Date().toISOString()
      const legacyReason = '升级前遗留 active scope + held 租约：停止/崩溃后的执行状态未核实，需人工对账'
      db.prepare(
        `UPDATE agent_runs
         SET stop_blocked_reason = COALESCE(stop_blocked_reason, (SELECT t.blocked_reason FROM tasks t WHERE t.id = agent_runs.task_id)),
             stop_blocked_at = COALESCE(stop_blocked_at, (SELECT t.updated_at FROM tasks t WHERE t.id = agent_runs.task_id))
         WHERE id IN (
           SELECT r.id FROM agent_runs r JOIN tasks t ON t.id = r.task_id
           WHERE (t.blocked_reason LIKE '停止未确认（%' OR t.blocked_reason LIKE '在途操作未结算（%')
             AND r.id = (
               SELECT r2.id FROM agent_runs r2
               WHERE r2.task_id = r.task_id
               ORDER BY r2.started_at DESC, r2.rowid DESC LIMIT 1
             )
         )`
      ).run()
      db.prepare(
        `UPDATE agent_runs
         SET stop_blocked_reason = COALESCE(stop_blocked_reason, ?),
             stop_blocked_at = COALESCE(stop_blocked_at, ?)
         WHERE id IN (
           SELECT DISTINCT s.run_id FROM collab_worker_scopes s
           WHERE s.status = 'active' AND s.run_id IS NOT NULL
         )`
      ).run(legacyReason, now)
      db.prepare(
        `UPDATE collab_resource_leases
         SET release_blocked_reason = COALESCE(release_blocked_reason, COALESCE(
               (SELECT r.stop_blocked_reason FROM collab_worker_scopes s JOIN agent_runs r ON r.id = s.run_id WHERE s.id = collab_resource_leases.scope_id),
               (SELECT t.blocked_reason FROM collab_worker_scopes s JOIN tasks t ON t.id = s.task_id WHERE s.id = collab_resource_leases.scope_id),
               ?
             )),
             release_blocked_at = COALESCE(release_blocked_at, ?)
         WHERE status = 'held'
           AND scope_id IN (
             SELECT s.id FROM collab_worker_scopes s
             WHERE s.status = 'active' AND (
               EXISTS (SELECT 1 FROM agent_runs r WHERE r.id = s.run_id AND r.stop_blocked_reason IS NOT NULL)
               OR (s.run_id IS NOT NULL AND EXISTS (SELECT 1 FROM agent_runs r WHERE r.id = s.run_id))
               OR EXISTS (
                 SELECT 1 FROM tasks t
                 WHERE t.id = s.task_id
                   AND (t.blocked_reason LIKE '停止未确认（%' OR t.blocked_reason LIKE '在途操作未结算（%')
               )
             )
           )`
      ).run(legacyReason, now)
    }
  },
  {
    version: 40,
    name: 'workflow_run_records_v40',
    up: (db) => {
      // V1.5-05B：Workflow 运行的关联记录落库（05 规格 §7.2「任务关联」「批次清单」）。
      // (project_id, request_id) 唯一是「项目内请求幂等」的落点，也是两个进程竞争同一请求时的裁决者；
      // 租约三列（持有者、版本、到期时间）这一轮只登记、不围栏：列先留出，到期 / 续期 / 接管
      // 与带租约围栏的条件更新留给崩溃恢复那一轮一起设计，现在到期时间一律为空；
      // 启动快照（Kit、条目清单、模型配置、预算、确认快照、目标）现在就存，下一轮崩溃恢复直接用。
      // 条目状态是投影：协调器每次停靠写回，读的时候另算批次汇总，不另存会漂移的运行状态。
      db.exec(`
        CREATE TABLE IF NOT EXISTS workflow_runs (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
          parent_run_id TEXT REFERENCES workflow_runs(id) ON DELETE SET NULL,
          request_id TEXT NOT NULL CHECK (length(trim(request_id)) > 0),
          request_digest TEXT NOT NULL,
          kit_id TEXT NOT NULL,
          kit_version TEXT NOT NULL,
          plan_hash TEXT NOT NULL,
          revision INTEGER NOT NULL,
          cancel_requested_at TEXT,
          lease_owner TEXT,
          lease_version INTEGER NOT NULL DEFAULT 0,
          lease_expires_at TEXT,
          kit_json TEXT NOT NULL,
          items_json TEXT NOT NULL,
          model_config_json TEXT NOT NULL DEFAULT 'null',
          budget_json TEXT NOT NULL DEFAULT 'null',
          confirmed_json TEXT NOT NULL,
          goal TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (project_id, request_id)
        );
        CREATE INDEX IF NOT EXISTS idx_workflow_runs_project
          ON workflow_runs(project_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_workflow_runs_task
          ON workflow_runs(task_id);
        CREATE TABLE IF NOT EXISTS workflow_items (
          run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
          item_id TEXT NOT NULL,
          position INTEGER NOT NULL,
          thread_id TEXT NOT NULL,
          state TEXT NOT NULL DEFAULT 'running'
            CHECK (state IN ('running', 'waiting_review', 'needs_review', 'completed', 'failed', 'cancelled')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (run_id, item_id)
        );
        CREATE INDEX IF NOT EXISTS idx_workflow_items_run
          ON workflow_items(run_id, position);
      `)
    }
  },
  {
    version: 41,
    name: 'workflow_task_starts_v41',
    up: (db) => {
      // 05D D2：工作流任务的启动记录（05D 规格 §4.2「任务认领与运行登记之间保留可恢复的启动记录」、
      // §9「Task 方法快照」）。一行是一次启动：启动请求号、请求内容摘要、已批准的确认快照与目标。
      // 请求号在 (project_id, id) 上唯一，与 workflow_runs 的 (project_id, request_id) 对齐；
      // 同一任务同一内容按 attempt 区分——重试同一次启动复用同一行，上一次运行已经结束后的
      // 重新执行另起一行。state 记录启动进行到哪一步：claiming 是已认领、还没登记运行——登记先于
      // 任何外部效果，所以没有运行行就什么都没发生，可以安全重试；registered 是已登记；failed 是
      // 确定性拒绝，不再自动重试。settled_key 是最近一次回写到 Task 的运行状态，状态回写靠它幂等。
      db.exec(`
        CREATE TABLE IF NOT EXISTS workflow_task_starts (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          request_digest TEXT NOT NULL,
          attempt INTEGER NOT NULL DEFAULT 1,
          kit_id TEXT NOT NULL,
          kit_version TEXT NOT NULL,
          plan_hash TEXT NOT NULL,
          confirmed_json TEXT NOT NULL,
          goal TEXT NOT NULL DEFAULT '',
          state TEXT NOT NULL DEFAULT 'claiming'
            CHECK (state IN ('claiming', 'registered', 'failed')),
          run_id TEXT,
          failure_reason TEXT,
          settled_key TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (project_id, id)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_task_starts_attempt
          ON workflow_task_starts(task_id, request_digest, attempt);
        CREATE INDEX IF NOT EXISTS idx_workflow_task_starts_project
          ON workflow_task_starts(project_id, state);
      `)
    }
  },
  {
    version: 42,
    name: 'workflow_item_outputs_v42',
    up: (db) => {
      // 05D D3：条目输出的落库（05D 规格 §9「运行交付」）。协调器结算条目时，把 Kit outputs
      // 声明的输出（输出名、端口 Schema、内容摘要、规范化值、字节数）与条目状态在同一个事务里
      // 写进来：输出内容不再只存在于推进实例的内存里，资产登记改从这份落库数据幂等重试，
      // 不重跑已成功的付费节点。(run_id, item_id, output_key) 唯一：同一候选重放只写一次，
      // 同键不同摘要在写入层报冲突；合法返工另起运行行，天然产生新的候选。
      // asset_id / asset_version 由宿主登记真实资产后回填（WorkflowRunId 与 AgentRunId 是不同
      // 标识，资产表的外键不混填；运行、修订、条目与输出键的对应关系记在这里）。
      db.exec(`
        CREATE TABLE IF NOT EXISTS workflow_item_outputs (
          run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
          revision INTEGER NOT NULL,
          item_id TEXT NOT NULL,
          output_key TEXT NOT NULL,
          port_schema TEXT NOT NULL,
          sha256 TEXT NOT NULL,
          byte_length INTEGER NOT NULL,
          value_json TEXT NOT NULL,
          asset_id TEXT REFERENCES assets(id),
          asset_version INTEGER,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (run_id, item_id, output_key)
        );
        CREATE INDEX IF NOT EXISTS idx_workflow_item_outputs_run
          ON workflow_item_outputs(run_id, item_id);
        CREATE INDEX IF NOT EXISTS idx_workflow_item_outputs_asset
          ON workflow_item_outputs(asset_id);
      `)
    }
  },
  {
    version: 43,
    name: 'task_dependencies_v43',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS task_dependencies (
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          upstream_task_id TEXT NOT NULL,
          ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
          source_mask INTEGER NOT NULL CHECK (source_mask > 0),
          UNIQUE (project_id, task_id, upstream_task_id),
          UNIQUE (project_id, task_id, ordinal)
        );
        CREATE INDEX IF NOT EXISTS idx_task_dependencies_task
          ON task_dependencies(project_id, task_id, ordinal);
        CREATE INDEX IF NOT EXISTS idx_task_dependencies_upstream
          ON task_dependencies(project_id, upstream_task_id, task_id);
      `)
      db.prepare(`
        INSERT INTO task_dependencies (project_id, task_id, upstream_task_id, ordinal, source_mask)
        SELECT project_id, id, parent_task_id, 0, 1
          FROM tasks
         WHERE parent_task_id IS NOT NULL
        ON CONFLICT(project_id, task_id, upstream_task_id)
        DO UPDATE SET source_mask = task_dependencies.source_mask | excluded.source_mask
      `).run()
      db.prepare(`
        UPDATE tasks
           SET parent_task_id = tasks.id
         WHERE (SELECT COUNT(*) FROM task_dependencies d WHERE d.task_id = tasks.id) > 1
      `).run()

      const reason = '历史任务依赖异常：上游缺失、跨项目或依赖成环；请修复 task_dependencies 中的关系后重试'
      db.prepare(`
        WITH RECURSIVE dependency_walk(root_task_id, task_id, upstream_task_id, path) AS (
          SELECT task_id, task_id, upstream_task_id, ',' || task_id || ','
            FROM task_dependencies
          UNION ALL
          SELECT walk.root_task_id, next.task_id, next.upstream_task_id,
                 walk.path || next.task_id || ','
            FROM dependency_walk walk
            JOIN task_dependencies next ON next.task_id = walk.upstream_task_id
           WHERE instr(walk.path, ',' || next.task_id || ',') = 0
        )
        UPDATE tasks
           SET blocked_reason = CASE
             WHEN blocked_reason IS NULL OR trim(blocked_reason) = '' THEN ?
             WHEN instr(blocked_reason, ?) > 0 THEN blocked_reason
             ELSE blocked_reason || '；' || ?
           END
         WHERE status NOT IN ('done', 'cancelled')
           AND (
             EXISTS (
               SELECT 1
                 FROM task_dependencies dependency
                 LEFT JOIN tasks upstream ON upstream.id = dependency.upstream_task_id
                WHERE dependency.task_id = tasks.id
                  AND (upstream.id IS NULL OR upstream.project_id <> tasks.project_id)
             )
             OR id IN (
               SELECT root_task_id FROM dependency_walk WHERE upstream_task_id = root_task_id
             )
           )
      `).run(reason, reason, reason)
    }
  },
  {
    version: 44,
    name: 'artifact_input_snapshots_v44',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS artifact_input_snapshots (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          owner_kind TEXT NOT NULL CHECK (owner_kind IN ('agent_run', 'workflow_start', 'workflow_run')),
          owner_id TEXT NOT NULL,
          execution_revision TEXT NOT NULL,
          dependency_digest TEXT NOT NULL,
          baseline_version INTEGER,
          snapshot_json TEXT NOT NULL,
          snapshot_sha256 TEXT NOT NULL,
          created_at TEXT NOT NULL,
          UNIQUE (owner_kind, owner_id)
        );
        CREATE INDEX IF NOT EXISTS idx_artifact_input_snapshots_task
          ON artifact_input_snapshots(task_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_artifact_input_snapshots_project
          ON artifact_input_snapshots(project_id, created_at);
      `)
    }
  },
  {
    version: 45,
    name: 'task_quality_reviews_v45',
    up: (db) => {
      const taskColumns = db.prepare('PRAGMA table_info(tasks)').all() as Array<Record<string, unknown>>
      if (!taskColumns.some((column) => String(column.name) === 'review_target_json')) {
        db.exec('ALTER TABLE tasks ADD COLUMN review_target_json TEXT')
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS task_review_instances (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          review_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          target_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          candidate_ref TEXT NOT NULL,
          candidate_key TEXT NOT NULL,
          target_run_id TEXT,
          target_revision INTEGER NOT NULL,
          candidate_artifact_id TEXT NOT NULL,
          candidate_version_no INTEGER NOT NULL,
          artifacts_json TEXT NOT NULL,
          artifacts_sha256 TEXT NOT NULL,
          attempt INTEGER NOT NULL CHECK (attempt >= 1),
          status TEXT NOT NULL CHECK (status IN ('active', 'superseded', 'cancelled')),
          reviewer_run_id TEXT,
          reviewer_session_id TEXT,
          report_artifact_id TEXT,
          verdict TEXT CHECK (verdict IN ('pass', 'changes_required', 'inconclusive')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (review_task_id, candidate_key, attempt)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_task_review_active
          ON task_review_instances(review_task_id) WHERE status = 'active';
        CREATE INDEX IF NOT EXISTS idx_task_review_target
          ON task_review_instances(target_task_id, status, attempt);
        CREATE INDEX IF NOT EXISTS idx_task_review_project
          ON task_review_instances(project_id, created_at);
      `)
    }
  },
  {
    version: 46,
    name: 'task_quality_report_evidence_v46',
    up: (db) => {
      const columns = (db.prepare('PRAGMA table_info(task_review_instances)').all() as Array<Record<string, unknown>>)
        .map((column) => String(column.name))
      if (!columns.includes('report_sha256')) {
        db.exec('ALTER TABLE task_review_instances ADD COLUMN report_sha256 TEXT')
      }
      if (!columns.includes('evidence_json')) {
        db.exec('ALTER TABLE task_review_instances ADD COLUMN evidence_json TEXT')
      }
    }
  },
  {
    version: 47,
    name: 'team_discussion_and_handoff_v47',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS team_members (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          kind TEXT NOT NULL CHECK (kind IN ('user', 'manager', 'agent')),
          display_name TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT '',
          runtime_binding_ref TEXT,
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_team_members_single_principal
          ON team_members(project_id, kind) WHERE kind IN ('user', 'manager');
        CREATE INDEX IF NOT EXISTS idx_team_members_project
          ON team_members(project_id, status);

        CREATE TABLE IF NOT EXISTS team_project_settings (
          project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
          sync_enabled INTEGER NOT NULL DEFAULT 0 CHECK (sync_enabled IN (0, 1)),
          enabled_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS team_messages (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          seq INTEGER NOT NULL CHECK (seq >= 1),
          author_member_id TEXT REFERENCES team_members(id) ON DELETE SET NULL,
          principal_id TEXT NOT NULL,
          origin_surface TEXT NOT NULL CHECK (origin_surface IN ('task', 'project', 'system')),
          source_kind TEXT NOT NULL DEFAULT 'message',
          source_id TEXT,
          revision INTEGER NOT NULL DEFAULT 1,
          mode TEXT NOT NULL DEFAULT 'discuss' CHECK (mode IN ('discuss', 'ask', 'notice')),
          visibility TEXT NOT NULL DEFAULT 'project' CHECK (visibility IN ('project', 'task', 'restricted')),
          body TEXT,
          reply_to_id TEXT REFERENCES team_messages(id) ON DELETE SET NULL,
          mention_ids_json TEXT NOT NULL DEFAULT '[]',
          task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
          run_id TEXT REFERENCES agent_runs(id) ON DELETE SET NULL,
          artifact_refs_json TEXT NOT NULL DEFAULT '[]',
          published_to_project_at TEXT,
          client_request_id TEXT,
          operation_kind TEXT NOT NULL DEFAULT 'message',
          payload_hash TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (project_id, seq)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_team_messages_idempotency
          ON team_messages(project_id, operation_kind, principal_id, client_request_id)
          WHERE client_request_id IS NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_team_messages_source
          ON team_messages(project_id, source_kind, source_id, revision)
          WHERE source_kind <> 'message' AND source_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_team_messages_project_seq
          ON team_messages(project_id, seq);
        CREATE INDEX IF NOT EXISTS idx_team_messages_task
          ON team_messages(project_id, task_id, seq);
        CREATE INDEX IF NOT EXISTS idx_team_messages_published
          ON team_messages(project_id, published_to_project_at, seq);
        CREATE INDEX IF NOT EXISTS idx_team_messages_reply
          ON team_messages(reply_to_id);

        CREATE TABLE IF NOT EXISTS team_changes (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          change_seq INTEGER NOT NULL CHECK (change_seq >= 1),
          message_id TEXT NOT NULL REFERENCES team_messages(id) ON DELETE CASCADE,
          revision INTEGER NOT NULL,
          op TEXT NOT NULL CHECK (op IN ('upsert', 'remove')),
          task_id TEXT,
          created_at TEXT NOT NULL,
          UNIQUE (project_id, change_seq),
          UNIQUE (project_id, message_id, revision, op)
        );
        CREATE INDEX IF NOT EXISTS idx_team_changes_project_seq
          ON team_changes(project_id, change_seq);

        CREATE TABLE IF NOT EXISTS task_handoffs (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          dedup_key TEXT NOT NULL,
          assignment_version INTEGER NOT NULL,
          run_id TEXT,
          event_id TEXT NOT NULL,
          plan_version INTEGER,
          candidate_artifact_id TEXT,
          snapshot_json TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'current' CHECK (status IN ('current', 'superseded')),
          invalid_reason TEXT,
          created_at TEXT NOT NULL,
          UNIQUE (task_id, dedup_key)
        );
        CREATE INDEX IF NOT EXISTS idx_task_handoffs_task
          ON task_handoffs(project_id, task_id, created_at);
      `)
    }
  },
  {
    version: 48,
    name: 'team_memory_index_v48',
    up: (db) => {
      // E7-01：只新增团队摘要索引表；不改动 project_memory、retrospectives、team_messages 或磁盘 MEMORY.md。
      // subject_member_id 存逻辑键归一化主体（空主体用稳定常量），故不加 team_members 外键。
      db.exec(`
        CREATE TABLE IF NOT EXISTS team_memory_digests (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          kind TEXT NOT NULL CHECK (kind IN ('member_work', 'chat', 'memory_candidate')),
          subject_member_id TEXT NOT NULL,
          context_key TEXT NOT NULL,
          audience_ref TEXT NOT NULL,
          audience_member_ids_json TEXT NOT NULL DEFAULT '[]',
          topic TEXT NOT NULL,
          logical_key TEXT NOT NULL,
          source_refs_json TEXT NOT NULL,
          source_tokens_json TEXT NOT NULL,
          input_hash TEXT NOT NULL,
          policy_version TEXT NOT NULL,
          extraction_template_version TEXT NOT NULL DEFAULT 'v1',
          plan_version INTEGER,
          covered_seq_from INTEGER,
          covered_seq_through INTEGER,
          origin TEXT NOT NULL CHECK (origin IN ('host', 'model', 'user')),
          state TEXT NOT NULL CHECK (state IN ('proposed', 'current', 'stale', 'superseded', 'forgotten')),
          payload_json TEXT NOT NULL,
          revision INTEGER NOT NULL CHECK (revision >= 1),
          authorization_version TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (logical_key, revision),
          CHECK (covered_seq_from IS NULL OR covered_seq_through IS NULL OR covered_seq_from <= covered_seq_through)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_team_memory_digests_single_current
          ON team_memory_digests(logical_key) WHERE state = 'current';
        CREATE INDEX IF NOT EXISTS idx_team_memory_digests_project_state
          ON team_memory_digests(project_id, state, kind, updated_at);
        CREATE INDEX IF NOT EXISTS idx_team_memory_digests_context
          ON team_memory_digests(project_id, context_key, subject_member_id, state);
        CREATE INDEX IF NOT EXISTS idx_team_memory_digests_project_topic
          ON team_memory_digests(project_id, topic, state);
      `)
    }
  },
  {
    version: 49,
    name: 'team_contexts_v49',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS team_contexts (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          member_id TEXT NOT NULL REFERENCES team_members(id) ON DELETE CASCADE,
          context_key TEXT NOT NULL,
          task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
          run_id TEXT REFERENCES agent_runs(id) ON DELETE SET NULL,
          ade_session_id TEXT REFERENCES agent_sessions(id) ON DELETE SET NULL,
          last_applied_change_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_applied_change_seq >= 0),
          plan_version INTEGER NOT NULL DEFAULT 0 CHECK (plan_version >= 0),
          summary_ref TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (project_id, member_id, context_key)
        );
        CREATE INDEX IF NOT EXISTS idx_team_contexts_project_member
          ON team_contexts(project_id, member_id, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_team_contexts_task
          ON team_contexts(project_id, task_id);
        CREATE INDEX IF NOT EXISTS idx_team_contexts_run
          ON team_contexts(project_id, run_id);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_team_contexts_session
          ON team_contexts(ade_session_id) WHERE ade_session_id IS NOT NULL;

        CREATE TABLE IF NOT EXISTS team_continuity_records (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          member_id TEXT NOT NULL,
          context_key TEXT NOT NULL,
          continuity_mode TEXT NOT NULL CHECK (continuity_mode IN ('live', 'resumed', 'rebuilt', 'evidence_only', 'blocked')),
          reason TEXT NOT NULL,
          ade_session_id TEXT,
          before_native_fingerprint TEXT,
          after_native_fingerprint TEXT,
          last_applied_change_seq INTEGER NOT NULL DEFAULT 0,
          evidence_refs_json TEXT NOT NULL DEFAULT '[]',
          summary_ref TEXT,
          summary_included INTEGER NOT NULL DEFAULT 0 CHECK (summary_included IN (0, 1)),
          next_action TEXT,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_team_continuity_context
          ON team_continuity_records(project_id, member_id, context_key, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_team_continuity_session
          ON team_continuity_records(project_id, ade_session_id);

        CREATE TABLE IF NOT EXISTS team_context_consumptions (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          member_id TEXT NOT NULL,
          context_key TEXT NOT NULL,
          from_change_seq INTEGER NOT NULL,
          through_change_seq INTEGER NOT NULL,
          receipt_key TEXT NOT NULL,
          processed_message_ids_json TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL,
          UNIQUE (project_id, receipt_key),
          CHECK (from_change_seq <= through_change_seq)
        );
        CREATE INDEX IF NOT EXISTS idx_team_context_consumptions_context
          ON team_context_consumptions(project_id, member_id, context_key, created_at ASC);
      `)
      addColumnIfMissing(db, 'team_project_settings', 'work_memory_enabled', 'INTEGER NOT NULL DEFAULT 0')
      addColumnIfMissing(db, 'agent_sessions', 'member_id', 'TEXT')
      addColumnIfMissing(db, 'agent_sessions', 'context_key', 'TEXT')
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_agent_sessions_member_context
          ON agent_sessions(project_id, member_id, context_key, status);
      `)
    }
  },
  {
    version: 50,
    name: 'team_deliveries_v50',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS team_deliveries (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          message_id TEXT NOT NULL REFERENCES team_messages(id) ON DELETE CASCADE,
          recipient_member_id TEXT NOT NULL REFERENCES team_members(id) ON DELETE CASCADE,
          context_key TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('queued', 'processing', 'deferred', 'processed', 'blocked', 'cancelled', 'uncertain')),
          reason_code TEXT,
          attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
          lease_until TEXT,
          dispatch_intent TEXT,
          dispatched_at TEXT,
          receipt_received_at TEXT,
          receipt_reply_text TEXT,
          turn_ref TEXT,
          ade_session_id TEXT,
          native_session_id TEXT,
          reply_message_id TEXT,
          root_message_id TEXT NOT NULL,
          auto_round INTEGER NOT NULL DEFAULT 0 CHECK (auto_round >= 0),
          message_revision INTEGER NOT NULL DEFAULT 1,
          last_error TEXT,
          processed_at TEXT,
          reconciled_at TEXT,
          reconcile_count INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE (message_id, recipient_member_id, context_key)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_team_deliveries_dispatch_intent
          ON team_deliveries(dispatch_intent) WHERE dispatch_intent IS NOT NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_team_deliveries_reply_message
          ON team_deliveries(reply_message_id) WHERE reply_message_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_team_deliveries_project_state
          ON team_deliveries(project_id, state, created_at, id);
        CREATE INDEX IF NOT EXISTS idx_team_deliveries_recipient
          ON team_deliveries(project_id, recipient_member_id, context_key, state);
        CREATE INDEX IF NOT EXISTS idx_team_deliveries_message
          ON team_deliveries(message_id);
        CREATE INDEX IF NOT EXISTS idx_team_deliveries_native_state
          ON team_deliveries(native_session_id, state);
        CREATE INDEX IF NOT EXISTS idx_team_deliveries_root
          ON team_deliveries(root_message_id);
      `)
      addColumnIfMissing(db, 'team_messages', 'request_reply', 'INTEGER NOT NULL DEFAULT 0')
      addColumnIfMissing(db, 'team_messages', 'manager_pending_reason', 'TEXT')
    }
  },
  {
    version: 51,
    name: 'chat_send_requests_v51',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS chat_send_requests (
          id TEXT PRIMARY KEY,
          channel TEXT NOT NULL,
          scope TEXT NOT NULL,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          client_request_id TEXT NOT NULL,
          payload_hash TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('pending', 'dispatched', 'completed', 'failed', 'uncertain')),
          dispatched_at TEXT,
          turn_id TEXT,
          user_ref_id TEXT,
          result_json TEXT,
          error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          completed_at TEXT,
          UNIQUE (channel, scope, project_id, client_request_id)
        );
        CREATE INDEX IF NOT EXISTS idx_chat_send_requests_channel_state
          ON chat_send_requests(channel, state, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_chat_send_requests_turn
          ON chat_send_requests(turn_id) WHERE turn_id IS NOT NULL;
      `)
    }
  },
  {
    version: 52,
    name: 'team_member_authority_v52',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS team_member_profiles (
          member_id TEXT PRIMARY KEY REFERENCES team_members(id) ON DELETE CASCADE,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          tagline TEXT NOT NULL DEFAULT '',
          instructions TEXT NOT NULL DEFAULT '',
          revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_team_member_profiles_project
          ON team_member_profiles(project_id);

        CREATE TABLE IF NOT EXISTS team_member_runtime_prefs (
          member_id TEXT PRIMARY KEY REFERENCES team_members(id) ON DELETE CASCADE,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          runtime_id TEXT CHECK (runtime_id IS NULL OR runtime_id IN (
            ${RUNTIME_PROVIDER_IDS.map((id) => `'${id}'`).join(', ')}
          )),
          model_override TEXT,
          effort TEXT,
          endpoint_id TEXT,
          revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_team_member_runtime_prefs_project
          ON team_member_runtime_prefs(project_id, runtime_id);

        CREATE TABLE IF NOT EXISTS team_member_lifecycle (
          member_id TEXT PRIMARY KEY REFERENCES team_members(id) ON DELETE CASCADE,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          short_id TEXT,
          scope TEXT NOT NULL DEFAULT 'project',
          mode TEXT NOT NULL DEFAULT 'work' CHECK (mode IN ('discuss', 'work')),
          discuss_only INTEGER NOT NULL DEFAULT 0 CHECK (discuss_only IN (0, 1)),
          tools_json TEXT NOT NULL DEFAULT '[]',
          estimated_cost_usd REAL NOT NULL DEFAULT 0 CHECK (estimated_cost_usd >= 0),
          created_by TEXT NOT NULL DEFAULT 'user',
          request_id TEXT,
          deactivation_json TEXT,
          reason TEXT NOT NULL DEFAULT '',
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_team_member_lifecycle_project_short_id
          ON team_member_lifecycle(project_id, short_id);

        CREATE TABLE IF NOT EXISTS team_member_task_grants (
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          member_id TEXT NOT NULL REFERENCES team_members(id) ON DELETE CASCADE,
          task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          granted_by TEXT NOT NULL DEFAULT 'user',
          created_at TEXT NOT NULL,
          PRIMARY KEY (project_id, member_id, task_id)
        );
        CREATE INDEX IF NOT EXISTS idx_team_member_task_grants_task
          ON team_member_task_grants(task_id);
        CREATE INDEX IF NOT EXISTS idx_team_member_task_grants_project_task
          ON team_member_task_grants(project_id, task_id);
      `)
      addColumnIfMissing(db, 'tasks', 'assignee_member_id', 'TEXT REFERENCES team_members(id) ON DELETE SET NULL')
      addColumnIfMissing(
        db,
        'team_messages',
        'author_kind',
        "TEXT CHECK (author_kind IS NULL OR author_kind IN ('user', 'manager', 'agent', 'system'))"
      )
      addColumnIfMissing(db, 'team_messages', 'author_name_snapshot', 'TEXT')
      addColumnIfMissing(db, 'agent_sessions', 'endpoint_id', 'TEXT')
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_tasks_assignee_member
          ON tasks(project_id, assignee_member_id);
      `)

      const now = new Date().toISOString()
      type LegacyParsed = {
        hadRaw: boolean
        corrupt: boolean
        obj: Record<string, unknown> | null
        assignedTaskIds: string[]
      }
      const legacyByMember = new Map<string, LegacyParsed>()
      const sanitizeTagline = (raw: unknown): { value: string; changed: boolean } => {
        if (typeof raw !== 'string') return { value: '', changed: raw !== undefined && raw !== null }
        // eslint-disable-next-line no-control-regex
        const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
        const points = [...cleaned]
        const value = points.length > 120 ? points.slice(0, 120).join('') : cleaned
        return { value, changed: value !== raw }
      }
      const cleanOptional = (raw: unknown, max: number): string | null => {
        if (typeof raw !== 'string') return null
        const trimmed = raw.trim()
        return trimmed && [...trimmed].length <= max ? trimmed : null
      }
      const validRuntime = (raw: unknown): string | null =>
        typeof raw === 'string' && (RUNTIME_PROVIDER_IDS as readonly string[]).includes(raw.trim())
          ? raw.trim()
          : null
      const defaultShort = (memberId: string): string =>
        createHash('sha256').update(memberId).digest('hex').slice(0, 6)
      const writeAudit = (
        projectId: string,
        action: string,
        reason: string,
        metadata: Record<string, unknown>
      ): void => {
        db.prepare(
          `INSERT INTO audit_logs (
             id, project_id, actor, action, event_type, decision, reason, metadata_json, created_at
           ) VALUES (?, ?, 'system', ?, 'member_migration', 'allowed', ?, ?, ?)`
        ).run(
          `aud_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
          projectId,
          action,
          reason,
          JSON.stringify(metadata),
          now
        )
      }

      // 1. 补齐默认 user / manager 成员行，并按矩阵确定 Manager 显示名。
      const projects = db.prepare('SELECT id FROM projects ORDER BY created_at ASC, id ASC').all() as Array<{ id: string }>
      for (const project of projects) {
        const pid = String(project.id)
        for (const [kind, fallbackName, role] of [
          ['user', '用户', 'user'],
          ['manager', '管家', 'manager']
        ] as const) {
          const found = db
            .prepare('SELECT id FROM team_members WHERE project_id = ? AND kind = ? ORDER BY created_at ASC, rowid ASC LIMIT 1')
            .get(pid, kind) as { id?: string } | undefined
          if (!found?.id) {
            const id = `tmm_${createHash('sha256').update(`${pid}:${kind}`).digest('hex').slice(0, 24)}`
            db.prepare(
              `INSERT INTO team_members (id, project_id, kind, display_name, role, runtime_binding_ref, status, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, NULL, 'active', ?, ?)`
            ).run(id, pid, kind, fallbackName, role, now, now)
          }
        }
        const botRow = db.prepare('SELECT * FROM bot_profiles WHERE project_id = ?').get(pid) as
          | Record<string, unknown>
          | undefined
        const manager = db
          .prepare("SELECT id, display_name FROM team_members WHERE project_id = ? AND kind = 'manager' ORDER BY created_at ASC, rowid ASC LIMIT 1")
          .get(pid) as { id: string; display_name: string }
        const botName = botRow && typeof botRow.name === 'string' ? botRow.name.trim() : ''
        const existingMgr = String(manager.display_name ?? '').trim()
        const mgrName =
          botName && botName !== DEFAULT_BOT_NAME
            ? botName
            : existingMgr && existingMgr !== '管家' && existingMgr !== DEFAULT_BOT_NAME
              ? existingMgr
              : DEFAULT_BOT_NAME
        if (manager.display_name !== mgrName) {
          db.prepare('UPDATE team_members SET display_name = ?, updated_at = ? WHERE id = ?')
            .run(mgrName, now, manager.id)
        }
      }

      // 2. 资料、运行偏好、生命周期与授权 JSON 迁移。
      const memberRows = db.prepare('SELECT * FROM team_members ORDER BY project_id, created_at, rowid').all() as Array<Record<string, unknown>>
      const legacySettingStmt = db.prepare('SELECT value FROM app_settings WHERE key = ?')
      for (const member of memberRows) {
        const mid = String(member.id)
        const pid = String(member.project_id)
        const kind = String(member.kind)
        const rawKey = `team_member_profile:${pid}:${mid}`
        const settingRow = legacySettingStmt.get(rawKey) as { value?: unknown } | undefined
        const rawValue = settingRow && typeof settingRow.value === 'string' ? settingRow.value : null
        let obj: Record<string, unknown> | null = null
        let corrupt = false
        if (rawValue !== null) {
          try {
            const parsed: unknown = JSON.parse(rawValue)
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              obj = parsed as Record<string, unknown>
            } else {
              corrupt = true
            }
          } catch {
            corrupt = true
          }
        }
        const assignedTaskIds = obj && Array.isArray(obj.assignedTaskIds)
          ? obj.assignedTaskIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
          : []
        legacyByMember.set(mid, { hadRaw: rawValue !== null, corrupt, obj, assignedTaskIds })

        if (corrupt) {
          writeAudit(pid, 'member.migration_profile_json_corrupt', '成员历史资料 JSON 损坏，已安全降级为空资料且不迁移任何额外权限', {
            memberId: mid,
            key: rawKey
          })
        }

        let tagline = ''
        let instructions = ''
        let runtimeId: string | null = null
        let modelOverride: string | null = null
        let effort: string | null = null
        let endpointId: string | null = null
        let shortId = defaultShort(mid)
        let scope = 'project'
        let mode = 'work'
        let discussOnly = 0
        let toolsJson = '[]'
        let estimatedCost = 0
        let createdBy = 'user'
        let requestId: string | null = null
        let deactivationJson: string | null = null
        let lifecycleReason = ''
        let revision = 0

        if (kind === 'manager') {
          const botRow = db.prepare('SELECT * FROM bot_profiles WHERE project_id = ?').get(pid) as
            | Record<string, unknown>
            | undefined
          const tag = sanitizeTagline(botRow ? botRow.tagline : DEFAULT_BOT_TAGLINE)
          tagline = tag.value
          instructions = String(botRow ? botRow.instructions ?? '' : DEFAULT_BOT_INSTRUCTIONS).replace(/\u0000/g, '')
          const coord = db
            .prepare("SELECT * FROM project_runtime_bindings WHERE project_id = ? AND agent_role = 'coordinator'")
            .get(pid) as Record<string, unknown> | undefined
          runtimeId = validRuntime(coord?.runtime_id)
          modelOverride = coord?.model_override == null ? null : String(coord.model_override)
          effort = coord?.effort == null ? null : String(coord.effort)
          if (obj) {
            endpointId = cleanOptional(obj.endpointId, 128)
            if (typeof obj.shortId === 'string' && obj.shortId.trim()) shortId = obj.shortId.trim().slice(0, 64)
          }
        } else {
          const tag = sanitizeTagline(obj ? obj.responsibility : '')
          tagline = tag.value
          if (tag.changed && obj) {
            writeAudit(pid, 'member.migration_tagline_sanitized', '成员历史 tagline 超长或含控制字符，已截断/清洗', {
              memberId: mid
            })
          }
          instructions = typeof obj?.systemPrompt === 'string' ? obj.systemPrompt.replace(/\u0000/g, '') : ''
          runtimeId = validRuntime(obj?.runtimeId)
          if (!runtimeId && !obj && !corrupt) {
            runtimeId = validRuntime(member.runtime_binding_ref)
          }
          modelOverride = cleanOptional(obj?.modelOverride, 200)
          effort = cleanOptional(obj?.effort, 80)
          endpointId = cleanOptional(obj?.endpointId, 128)
          if (obj && typeof obj.shortId === 'string' && obj.shortId.trim()) shortId = obj.shortId.trim().slice(0, 64)
          if (obj && typeof obj.scope === 'string' && obj.scope.trim()) scope = obj.scope.trim().slice(0, 128)
          if (obj && (obj.mode === 'discuss' || obj.mode === 'work')) mode = obj.mode
          discussOnly = obj && obj.discussOnly === true ? 1 : 0
          if (obj && Array.isArray(obj.tools)) {
            const cleanTools = obj.tools.filter((tool): tool is string => typeof tool === 'string').slice(0, 128)
            toolsJson = JSON.stringify(cleanTools)
          }
          if (obj && typeof obj.estimatedCostUsd === 'number' && Number.isFinite(obj.estimatedCostUsd) && obj.estimatedCostUsd >= 0) {
            estimatedCost = obj.estimatedCostUsd
          }
          if (obj && typeof obj.createdBy === 'string' && obj.createdBy.trim()) createdBy = obj.createdBy.trim()
          requestId = cleanOptional(obj?.requestId, 200)
          lifecycleReason = typeof obj?.reason === 'string' ? obj.reason : ''
          if (obj && obj.deactivation && typeof obj.deactivation === 'object' && !Array.isArray(obj.deactivation)) {
            const d = obj.deactivation as Record<string, unknown>
            if (d.strategy === 'wait' || d.strategy === 'handoff' || d.strategy === 'cancel') {
              deactivationJson = JSON.stringify({
                strategy: d.strategy,
                reason: typeof d.reason === 'string' ? d.reason : '',
                at: typeof d.at === 'string' ? d.at : '',
                outcome: typeof d.outcome === 'string' ? d.outcome : '',
                handoffToMemberId: typeof d.handoffToMemberId === 'string' && d.handoffToMemberId ? d.handoffToMemberId : null
              })
            }
          }
          if (obj && typeof obj.profileRevision === 'number' && Number.isInteger(obj.profileRevision) && obj.profileRevision >= 0) {
            revision = obj.profileRevision
          }
        }

        db.prepare(
          `INSERT INTO team_member_profiles (member_id, project_id, tagline, instructions, revision, updated_at)
           VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(member_id) DO NOTHING`
        ).run(mid, pid, tagline, instructions, revision, now)
        db.prepare(
          `INSERT INTO team_member_runtime_prefs (
             member_id, project_id, runtime_id, model_override, effort, endpoint_id, revision, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(member_id) DO NOTHING`
        ).run(mid, pid, runtimeId, modelOverride, effort, endpointId, revision, now)
        db.prepare(
          `INSERT INTO team_member_lifecycle (
             member_id, project_id, short_id, scope, mode, discuss_only, tools_json,
             estimated_cost_usd, created_by, request_id, deactivation_json, reason, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(member_id) DO NOTHING`
        ).run(
          mid, pid, shortId, scope, mode, discussOnly, toolsJson, estimatedCost,
          createdBy, requestId, deactivationJson, lifecycleReason, now
        )
      }

      // 3. 授权无损迁移：把每个成员迁移前的实际授权任务全集写入显式 grants，
      //    再回填唯一确定的 assignee_member_id，数学上保证前后集合严格相等。
      const tasks = db.prepare('SELECT id, project_id, assignee FROM tasks').all() as Array<Record<string, unknown>>
      const taskIdsByProject = new Map<string, Set<string>>()
      for (const t of tasks) {
        const pid = String(t.project_id)
        if (!taskIdsByProject.has(pid)) taskIdsByProject.set(pid, new Set())
        taskIdsByProject.get(pid)!.add(String(t.id))
      }
      const contexts = db.prepare('SELECT project_id, member_id, task_id FROM team_contexts WHERE task_id IS NOT NULL').all() as Array<Record<string, unknown>>
      const contextTasksByMember = new Map<string, string[]>()
      for (const ctx of contexts) {
        const key = String(ctx.member_id)
        const list = contextTasksByMember.get(key) ?? []
        list.push(String(ctx.task_id))
        contextTasksByMember.set(key, list)
      }
      const activeScopes = db.prepare("SELECT project_id, worker_id, task_id FROM collab_worker_scopes WHERE status = 'active'").all() as Array<Record<string, unknown>>
      const scopeTasksByMember = new Map<string, string[]>()
      for (const s of activeScopes) {
        const key = String(s.worker_id)
        const list = scopeTasksByMember.get(key) ?? []
        list.push(String(s.task_id))
        scopeTasksByMember.set(key, list)
      }

      const agentsByProject = new Map<string, Array<{ id: string; display_name: string }>>()
      for (const m of memberRows) {
        if (String(m.kind) !== 'agent') continue
        const pid = String(m.project_id)
        const list = agentsByProject.get(pid) ?? []
        list.push({ id: String(m.id), display_name: String(m.display_name) })
        agentsByProject.set(pid, list)
      }

      const insertGrant = db.prepare(
        `INSERT OR IGNORE INTO team_member_task_grants (project_id, member_id, task_id, granted_by, created_at)
         VALUES (?, ?, ?, 'migration', ?)`
      )
      for (const member of memberRows) {
        const mid = String(member.id)
        const pid = String(member.project_id)
        const mname = String(member.display_name)
        const projectTaskIds = taskIdsByProject.get(pid) ?? new Set<string>()
        const agents = agentsByProject.get(pid) ?? []
        const sameNameCount = agents.filter((a) => a.display_name === mname).length
        const preSet = new Set<string>()
        for (const id of legacyByMember.get(mid)?.assignedTaskIds ?? []) {
          if (projectTaskIds.has(id)) preSet.add(id)
        }
        for (const id of contextTasksByMember.get(mid) ?? []) {
          if (projectTaskIds.has(id)) preSet.add(id)
        }
        for (const t of tasks) {
          if (String(t.project_id) !== pid) continue
          const assignee = String(t.assignee ?? '')
          if (assignee === mid || (sameNameCount === 1 && assignee === mname)) {
            preSet.add(String(t.id))
          }
        }
        for (const id of scopeTasksByMember.get(mid) ?? []) {
          if (projectTaskIds.has(id)) preSet.add(id)
        }
        for (const taskId of preSet) insertGrant.run(pid, mid, taskId, now)
      }

      for (const t of tasks) {
        const pid = String(t.project_id)
        const tid = String(t.id)
        const assignee = String(t.assignee ?? '')
        const agents = agentsByProject.get(pid) ?? []
        const byId = agents.find((a) => a.id === assignee)
        const byName = assignee ? agents.filter((a) => a.display_name === assignee) : []
        const target = byId ?? (byName.length === 1 ? byName[0] : null)
        if (target) {
          db.prepare('UPDATE tasks SET assignee_member_id = ? WHERE id = ? AND assignee_member_id IS NULL')
            .run(target.id, tid)
        }
      }

      // 4. 历史 team_messages 作者快照回填（孤儿不伪装成 system）。
      const defaultNamesByProject = new Map<string, { user: string; manager: string }>()
      for (const p of projects) {
        const pid = String(p.id)
        const u = db.prepare("SELECT display_name FROM team_members WHERE project_id = ? AND kind = 'user' ORDER BY created_at ASC LIMIT 1").get(pid) as { display_name?: string } | undefined
        const m = db.prepare("SELECT display_name FROM team_members WHERE project_id = ? AND kind = 'manager' ORDER BY created_at ASC LIMIT 1").get(pid) as { display_name?: string } | undefined
        defaultNamesByProject.set(pid, {
          user: u?.display_name || '用户',
          manager: m?.display_name || '管家'
        })
      }
      const msgRows = db.prepare('SELECT * FROM team_messages').all() as Array<Record<string, unknown>>
      const updateMsgStmt = db.prepare('UPDATE team_messages SET author_kind = ?, author_name_snapshot = ? WHERE id = ?')
      const memberByIdStmt = db.prepare('SELECT kind, display_name FROM team_members WHERE id = ?')
      for (const row of msgRows) {
        const pid = String(row.project_id)
        const sourceKind = String(row.source_kind ?? 'message')
        const originSurface = String(row.origin_surface ?? '')
        const operationKind = String(row.operation_kind ?? 'message')
        const principalId = String(row.principal_id ?? '')
        const existingKind = typeof row.author_kind === 'string' ? row.author_kind : ''
        const existingSnap = typeof row.author_name_snapshot === 'string' ? row.author_name_snapshot : ''
        let kind: 'user' | 'manager' | 'agent' | 'system' = 'agent'
        let name = '成员'
        const memberRow = row.author_member_id == null
          ? undefined
          : (memberByIdStmt.get(String(row.author_member_id)) as { kind?: string; display_name?: string } | undefined)
        if (memberRow?.kind && (memberRow.kind === 'user' || memberRow.kind === 'manager' || memberRow.kind === 'agent')) {
          kind = memberRow.kind
          name = String(memberRow.display_name || '')
        } else if (sourceKind === 'bot_message') {
          let role: string | null = null
          if (row.source_id != null) {
            const bot = db.prepare('SELECT role FROM bot_messages WHERE id = ?').get(String(row.source_id)) as { role?: string } | undefined
            role = bot?.role ?? null
          }
          if (role === 'user' || role === 'assistant' || role === 'bot') {
            kind = role === 'user' ? 'user' : 'manager'
          } else {
            kind = existingKind === 'user' || existingKind === 'manager' || existingKind === 'agent'
              ? existingKind
              : 'manager'
          }
          name = existingSnap || (kind === 'user' ? (defaultNamesByProject.get(pid)?.user ?? '用户') : (defaultNamesByProject.get(pid)?.manager ?? '管家'))
        } else if (
          operationKind === 'system' ||
          (originSurface === 'system' && !['message', 'bot_message', 'quote', 'handoff'].includes(sourceKind)) ||
          (row.author_member_id === null && !['message', 'bot_message', 'quote', 'handoff'].includes(sourceKind) && (principalId === 'host' || principalId === 'system'))
        ) {
          kind = 'system'
          name = existingSnap || '系统'
        } else {
          const userPrincipal = row.author_member_id === null && (principalId === 'user' || principalId === defaultUserId(db, pid))
          kind = existingKind === 'user' || existingKind === 'manager' || existingKind === 'agent'
            ? existingKind
            : userPrincipal
              ? 'user'
              : 'agent'
          name = existingSnap || (kind === 'user' ? '用户' : kind === 'manager' ? '管家' : '已移除成员')
        }
        updateMsgStmt.run(kind, name, String(row.id))
      }

      // 5. 已迁移的半截资料 JSON 清除，杜绝后续双源回读与二次启动覆盖。
      db.prepare("DELETE FROM app_settings WHERE key GLOB 'team_member_profile:*'").run()
    }
  },
  {
    version: 53,
    name: 'bot_message_quoted_refs_v53',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS bot_message_quoted_refs (
          bot_message_id TEXT PRIMARY KEY REFERENCES bot_messages(id) ON DELETE CASCADE,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          quoted_message_id TEXT NOT NULL,
          quoted_project_id TEXT NOT NULL,
          target_member_id TEXT REFERENCES team_members(id) ON DELETE SET NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_bot_message_quoted_refs_project_quote
          ON bot_message_quoted_refs(project_id, quoted_message_id);
      `)
    }
  },
  {
    version: 54,
    name: 'project_chat_audience_v54',
    up: (db) => {
      migrateProjectChatAudienceV54(db)
    }
  },
  {
    version: 55,
    name: 'session_ownership_and_associations_v55',
    up: (db) => {
      migrateSessionOwnershipV55(db)
    }
  },
  {
    version: 56,
    name: 'member_work_turns_v56',
    up: (db) => {
      migrateMemberWorkTurnsV56(db)
    }
  },
  {
    version: 57,
    name: 'member_execution_pauses_v57',
    up: (db) => {
      migrateMemberExecutionPausesV57(db)
    }
  },
  {
    version: 58,
    name: 'member_execution_pause_action_v58',
    up: (db) => {
      migrateMemberExecutionPauseActionV58(db)
    }
  },
  {
    version: 59,
    name: 'member_work_brief_v59',
    up: (db) => {
      migrateMemberWorkBriefV59(db)
    }
  },
  {
    version: 60,
    name: 'context_search_index_v60',
    up: (db) => {
      migrateContextSearchIndexV60(db)
    }
  },
  {
    version: 61,
    name: 'manager_autonomous_operations_v61',
    up: (db) => {
      migrateManagerAutonomousOperationsV61(db)
    }
  },
  {
    version: 62,
    name: 'agent_interaction_receipts_v62',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS agent_interaction_receipts (
          host_seq INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL,
          generation TEXT NOT NULL,
          event_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          attempt_id TEXT,
          runtime_id TEXT NOT NULL,
          kind TEXT NOT NULL,
          event_digest TEXT NOT NULL,
          recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(session_id, generation, event_id),
          UNIQUE(session_id, generation, seq)
        );
      `)
    }
  },
  {
    version: 63,
    name: 'project_execution_unification_v63',
    disableForeignKeys: true,
    foreignKeyCheckTables: [
      'manager_request_obligations',
      'manager_obligation_links',
      'task_execution_authorizations'
    ],
    up: (db) => {
      migrateProjectExecutionUnificationV63(db)
    }
  },
  {
    version: 64,
    name: 'scheduler_precheck_grace_v64',
    disableForeignKeys: true,
    foreignKeyCheckTables: [
      'scheduler_schedules',
      'scheduler_checks',
      'scheduler_occurrences'
    ],
    up: (db) => {
      migrateSchedulerPrecheckGraceV64(db)
    }
  },
  {
    version: 65,
    name: 'member_collab_aie_match_v65',
    up: (db) => {
      migrateMemberCollabAieMatchV65(db)
    }
  },
  {
    version: 66,
    name: 'controlled_publish_v66',
    up: (db) => {
      migrateControlledPublishV66(db)
    }
  },
  {
    version: 67,
    name: 'night_shift_v67',
    up: (db) => db.exec(`
      CREATE TABLE IF NOT EXISTS night_shift_plans (
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL,
        plan_json TEXT NOT NULL,
        pinned_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS night_shift_cycles (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        cycle_id TEXT NOT NULL,
        epoch INTEGER NOT NULL,
        plan_json TEXT NOT NULL,
        start_at TEXT NOT NULL,
        cutoff_at TEXT NOT NULL,
        report_at TEXT NOT NULL,
        phase TEXT NOT NULL CHECK(phase IN ('running','closed','stopped')),
        reason TEXT,
        generated_at TEXT,
        report_json TEXT,
        PRIMARY KEY(project_id,cycle_id)
      );
      CREATE TABLE IF NOT EXISTS night_shift_admissions (
        project_id TEXT NOT NULL,
        cycle_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        lease_id TEXT NOT NULL UNIQUE,
        lease_until TEXT NOT NULL,
        task_digest TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('reserved','registered','rejected','unknown')),
        run_id TEXT,
        reason TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY(project_id,cycle_id,task_id),
        FOREIGN KEY(project_id,cycle_id) REFERENCES night_shift_cycles(project_id,cycle_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_night_shift_task ON night_shift_admissions(project_id,task_id);
    `)
  },
  {
    version: 68,
    name: 'feishu_channel_v68',
    up: migrateFeishuChannel
  },
  {
    version: 69,
    name: 'publish_after_approval_v69',
    up: (db) => {
      addColumnIfMissing(db, 'publish_targets', 'dispatch_after_approval', 'INTEGER NOT NULL DEFAULT 0 CHECK (dispatch_after_approval IN (0, 1))')
    }
  },
  {
    version: 70,
    name: 'dual_dsh_engine_v70',
    up: (db) => {
      // Old cli_dsh could mean either source. Unknown native IDs remain readable history,
      // never automatically resume against a different DSH home.
      addColumnIfMissing(db, 'agent_sessions', 'dsh_native_source', "TEXT CHECK (dsh_native_source IN ('bundled', 'external'))")
      // SQLite CHECK constraints are immutable: rebuild this one leaf table, preserving every row.
      db.exec(`
        CREATE TABLE team_member_runtime_prefs_v70 (
          member_id TEXT PRIMARY KEY REFERENCES team_members(id) ON DELETE CASCADE,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          runtime_id TEXT CHECK (runtime_id IS NULL OR runtime_id IN (
            ${RUNTIME_PROVIDER_IDS.map(id => "'"+id+"'").join(', ')}
          )),
          model_override TEXT, effort TEXT, endpoint_id TEXT,
          revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0), updated_at TEXT NOT NULL
        );
        INSERT INTO team_member_runtime_prefs_v70 (member_id,project_id,runtime_id,model_override,effort,endpoint_id,revision,updated_at)
        SELECT member_id,project_id,runtime_id,model_override,effort,endpoint_id,revision,updated_at FROM team_member_runtime_prefs;
        DROP TABLE team_member_runtime_prefs;
        ALTER TABLE team_member_runtime_prefs_v70 RENAME TO team_member_runtime_prefs;
        CREATE INDEX idx_team_member_runtime_prefs_project ON team_member_runtime_prefs(project_id, runtime_id);
      `)
    }
  },
  {
    version: 71,
    name: 'knowledge_sync_outbox_v71',
    up: (db) => db.exec(`CREATE TABLE IF NOT EXISTS knowledge_sync_outbox_v1 (
      id TEXT PRIMARY KEY, scope TEXT NOT NULL CHECK (scope='knowledge_sync_confirm'),
      project_id TEXT NOT NULL, document_id INTEGER NOT NULL, revision INTEGER NOT NULL,
      binding_json TEXT NOT NULL, revoked_operation_id TEXT, event_json TEXT NOT NULL, event_hash TEXT NOT NULL,
      approval_hash TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('pending','approved','sending','unknown','blocked','invalidated','applied')),
      approved_at TEXT, attempt INTEGER NOT NULL DEFAULT 0, lease_token TEXT, lease_until INTEGER, receipt_json TEXT,
      last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(document_id,revision)
    )`)
  },
  {
    version: 72,
    name: 'workflow_review_snapshot_v72',
    up: (db) => db.exec(`CREATE TABLE IF NOT EXISTS workflow_review_snapshots (
      run_id TEXT NOT NULL, item_id TEXT NOT NULL, revision INTEGER NOT NULL,
      step_id TEXT NOT NULL, interrupt_id TEXT NOT NULL, snapshot_json TEXT NOT NULL,
      sha256 TEXT NOT NULL, byte_length INTEGER NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY(run_id,item_id,revision,step_id),
      FOREIGN KEY(run_id,item_id) REFERENCES workflow_items(run_id,item_id) ON DELETE CASCADE
    )`)
  }
]

function migrateSessionOwnershipV55(db: DatabaseSync): void {
  addColumnIfMissing(db, 'agent_sessions', 'owner_kind', "TEXT NOT NULL DEFAULT 'legacy'")
  addColumnIfMissing(db, 'agent_sessions', 'owner_ref', "TEXT NOT NULL DEFAULT ''")
  db.exec(`
    UPDATE agent_sessions
       SET owner_kind = 'member', owner_ref = member_id
     WHERE member_id IS NOT NULL
       AND owner_kind = 'legacy';
    UPDATE agent_sessions
       SET owner_kind = 'manager', owner_ref = project_id
     WHERE member_id IS NULL
       AND surface = 'bot'
       AND context_key LIKE 'orchestrator:%'
       AND owner_kind = 'legacy';
    UPDATE agent_sessions
       SET owner_kind = 'run', owner_ref = (
         SELECT l.run_id FROM agent_session_run_links l WHERE l.session_id = agent_sessions.id
       )
     WHERE purpose = 'task_run'
       AND EXISTS (SELECT 1 FROM agent_session_run_links l WHERE l.session_id = agent_sessions.id);
    UPDATE agent_sessions
       SET owner_ref = id
     WHERE owner_ref = '';
    -- schema 54 允许同一归属留下多条 active 交互会话。建唯一索引前关掉较旧的重复行，保留最近活跃的一条。
    UPDATE agent_sessions
       SET status = 'closed',
           updated_at = COALESCE(updated_at, last_active_at, created_at)
     WHERE id IN (
       SELECT id FROM (
         SELECT id,
                ROW_NUMBER() OVER (
                  PARTITION BY project_id, owner_kind, owner_ref, agent_role, surface, purpose,
                               IFNULL(context_key, ''), runtime_id, IFNULL(model_override, ''),
                               IFNULL(effort, ''), IFNULL(endpoint_id, '')
                  ORDER BY last_active_at DESC, updated_at DESC, created_at DESC, id DESC
                ) AS rn
           FROM agent_sessions
          WHERE status = 'active' AND purpose = 'interactive'
       ) ranked
       WHERE rn > 1
     );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_agent_sessions_active_owner
      ON agent_sessions(
        project_id, owner_kind, owner_ref, agent_role, surface, purpose, IFNULL(context_key, ''),
        runtime_id, IFNULL(model_override, ''), IFNULL(effort, ''), IFNULL(endpoint_id, '')
      )
      WHERE status = 'active' AND purpose = 'interactive';
    CREATE INDEX IF NOT EXISTS idx_agent_sessions_owner
      ON agent_sessions(project_id, owner_kind, owner_ref, surface);

    CREATE TABLE IF NOT EXISTS session_associations (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
      mode TEXT NOT NULL CHECK (mode IN ('summary', 'read_only')),
      created_at TEXT NOT NULL,
      revoked_at TEXT,
      source_message_refs_json TEXT NOT NULL DEFAULT '[]'
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_session_associations_active
      ON session_associations(project_id, session_id)
      WHERE revoked_at IS NULL;

    CREATE TABLE IF NOT EXISTS agent_session_lineage (
      child_session_id TEXT PRIMARY KEY REFERENCES agent_sessions(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      parent_kind TEXT NOT NULL CHECK (parent_kind IN ('session', 'turn')),
      parent_ref TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_agent_session_lineage_parent
      ON agent_session_lineage(project_id, parent_kind, parent_ref);
  `)
  addColumnIfMissing(db, 'session_associations', 'source_message_refs_json', "TEXT NOT NULL DEFAULT '[]'")
}

function migrateMemberWorkTurnsV56(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS member_work_turns (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      member_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('task', 'inquiry')),
      task_id TEXT,
      manager_action_id TEXT,
      title TEXT NOT NULL DEFAULT '',
      instruction_text TEXT NOT NULL DEFAULT '',
      prompt_digest TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed', 'cancelled', 'uncertain')),
      result_summary TEXT,
      artifact_refs_json TEXT NOT NULL DEFAULT '[]',
      blocker_text TEXT,
      confirmation_status TEXT NOT NULL CHECK (confirmation_status IN (
        'pending_manager', 'manager_confirmed', 'manager_rework', 'escalated_human', 'unconfirmed_manager_off'
      )),
      session_id TEXT,
      run_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      finished_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_member_work_turns_action
      ON member_work_turns(project_id, manager_action_id)
      WHERE manager_action_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_member_work_turns_project
      ON member_work_turns(project_id, confirmation_status, status);
    CREATE INDEX IF NOT EXISTS idx_member_work_turns_task
      ON member_work_turns(task_id, status);
  `)
}

function migrateMemberExecutionPausesV57(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS member_execution_pauses (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      member_id TEXT NOT NULL,
      target_kind TEXT NOT NULL CHECK (target_kind IN ('task', 'inquiry', 'session')),
      task_id TEXT,
      turn_id TEXT,
      session_id TEXT,
      run_id TEXT,
      status TEXT NOT NULL CHECK (status IN ('pausing', 'paused', 'continued')),
      stop_confirmed_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_member_execution_pauses_member
      ON member_execution_pauses(project_id, member_id, status);
    CREATE INDEX IF NOT EXISTS idx_member_execution_pauses_task
      ON member_execution_pauses(task_id, status);
  `)
}

function migrateMemberExecutionPauseActionV58(db: DatabaseSync): void {
  addColumnIfMissing(db, 'member_execution_pauses', 'action_id', 'TEXT')
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_member_execution_pauses_action
      ON member_execution_pauses(project_id, action_id);
  `)
}

// v59：成员工作回合挂一条结构化工作简报（一轮一条）。可空、默认 NULL：
// 迁移前已收口的旧行没有简报，界面上不显示简报卡、看板不计数，也不回填。
function migrateMemberWorkBriefV59(db: DatabaseSync): void {
  addColumnIfMissing(db, 'member_work_turns', 'brief_json', 'TEXT')
}

// v60：会话上下文检索的 FTS5 索引表（规格 §6.1/§6.8）。源表是唯一事实，索引只用于查找：
// 建表后从六个源表全量回填，版本键（分词方案标识）记进 app_settings，方案变了全量重建。
// 回填在迁移自己的事务里完成（applyMigrations 以 BEGIN 包住每个迁移）。
function migrateContextSearchIndexV60(db: DatabaseSync): void {
  ensureContextSearchTable(db)
  backfillContextIndex(db)
  db.prepare(
    `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run('contextIndexVersion', CONTEXT_TOKENIZER_ID, new Date().toISOString())
}

// v61：管家自主运营（规格 §5.6）。两张表记录 CEO 请求义务与关联；成员工作回合加列记录
// 来源 CEO 消息、预期结果、是否回群聊、义务与委派消息。可空或有默认值，旧行保持 null / 0，不回填。
function migrateManagerAutonomousOperationsV61(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS manager_request_obligations (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      source_message_id TEXT NOT NULL,
      source_event_id TEXT,
      designated_member_id TEXT,
      state TEXT NOT NULL DEFAULT 'open' CHECK (state IN
        ('open','answered','in_progress','needs_followup','waiting_ceo','satisfied','closed')),
      replied_at TEXT,
      satisfied_at TEXT,
      closed_at TEXT,
      resolution_note TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (project_id, source_message_id)
    );
    CREATE INDEX IF NOT EXISTS idx_manager_obligations_project_state
      ON manager_request_obligations(project_id, state, updated_at);

    CREATE TABLE IF NOT EXISTS manager_obligation_links (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      obligation_id TEXT NOT NULL REFERENCES manager_request_obligations(id) ON DELETE CASCADE,
      link_kind TEXT NOT NULL CHECK (link_kind IN ('task','member_turn','delegation_message','artifact')),
      link_ref TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (obligation_id, link_kind, link_ref)
    );
    CREATE INDEX IF NOT EXISTS idx_manager_obligation_links_obligation
      ON manager_obligation_links(obligation_id);
  `)
  addColumnIfMissing(db, 'member_work_turns', 'source_message_id', 'TEXT')
  addColumnIfMissing(db, 'member_work_turns', 'expected_result', 'TEXT')
  addColumnIfMissing(db, 'member_work_turns', 'reply_to_conversation', 'INTEGER NOT NULL DEFAULT 0')
  addColumnIfMissing(db, 'member_work_turns', 'obligation_id', 'TEXT')
  addColumnIfMissing(db, 'member_work_turns', 'delegation_message_id', 'TEXT')
}

// v63：项目执行统一（PEU V0.2）。
// 1. tasks 增加来源溯源列（origin_kind / source_message_id / obligation_id）与活跃轻量任务唯一索引。
// 2. 新增 task_execution_authorizations 持久化执行授权表（origin_kind 仅作来源标记，不判权限）。
// 3. 重建 manager_request_obligations：移除表级 UNIQUE (project_id, source_message_id)，增加 obligation_kind 与 parent_obligation_id，
//    仅对 primary request 保留唯一约束，允许同一 source_message_id 追加 delivery_followup 后续义务。
// 4. 为消息草稿资产（source='team_message_draft'）建立版本唯一与重复点击去重部分唯一索引。
function migrateProjectExecutionUnificationV63(db: DatabaseSync): void {
  addColumnIfMissing(
    db,
    'tasks',
    'origin_kind',
    "TEXT NOT NULL DEFAULT 'manual' CHECK (origin_kind IN ('plan', 'lightweight_delegation', 'manual', 'chat_promotion'))"
  )
  addColumnIfMissing(db, 'tasks', 'source_message_id', 'TEXT')
  addColumnIfMissing(db, 'tasks', 'obligation_id', 'TEXT')

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_tasks_project_origin
      ON tasks(project_id, origin_kind, status);
    CREATE INDEX IF NOT EXISTS idx_tasks_project_obligation
      ON tasks(project_id, obligation_id);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_unique_active_lightweight_source
      ON tasks(project_id, source_message_id)
      WHERE source_message_id IS NOT NULL
        AND origin_kind IN ('lightweight_delegation', 'chat_promotion')
        AND status <> 'cancelled';

    CREATE TABLE IF NOT EXISTS task_execution_authorizations (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      status TEXT NOT NULL CHECK (status IN ('pending_confirmation', 'authorized', 'revoked', 'superseded')),
      proposal_hash TEXT NOT NULL,
      expected_version INTEGER NOT NULL,
      granted_by TEXT CHECK (granted_by IN ('ceo', 'manager_policy', 'plan_confirmation')),
      request_id TEXT,
      reason TEXT,
      payload_json TEXT NOT NULL DEFAULT '{}',
      granted_at TEXT,
      revoked_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_task_exec_auth_task_status
      ON task_execution_authorizations(task_id, status, updated_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_task_exec_auth_request
      ON task_execution_authorizations(project_id, request_id)
      WHERE request_id IS NOT NULL;
  `)

  const tableRow = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'manager_request_obligations'")
    .get() as { sql?: string } | undefined
  if (tableRow?.sql) {
    const hasKindCol = getTableColumns(db, 'manager_request_obligations').has('obligation_kind')
    const hasTableLevelUnique = /UNIQUE\s*\(\s*project_id\s*,\s*source_message_id\s*\)/i.test(tableRow.sql)
    if (!hasKindCol || hasTableLevelUnique) {
      db.exec(`
        DROP TABLE IF EXISTS manager_request_obligations_v63;
        CREATE TABLE manager_request_obligations_v63 (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          source_message_id TEXT NOT NULL,
          source_event_id TEXT,
          designated_member_id TEXT,
          state TEXT NOT NULL DEFAULT 'open' CHECK (state IN
            ('open','answered','in_progress','needs_followup','waiting_ceo','satisfied','closed')),
          replied_at TEXT,
          satisfied_at TEXT,
          closed_at TEXT,
          resolution_note TEXT,
          obligation_kind TEXT NOT NULL DEFAULT 'request' CHECK (obligation_kind IN ('request', 'delivery_followup')),
          parent_obligation_id TEXT REFERENCES manager_request_obligations(id) ON DELETE SET NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO manager_request_obligations_v63 (
          id, project_id, source_message_id, source_event_id, designated_member_id,
          state, replied_at, satisfied_at, closed_at, resolution_note,
          obligation_kind, parent_obligation_id, created_at, updated_at
        )
        SELECT id, project_id, source_message_id, source_event_id, designated_member_id,
               state, replied_at, satisfied_at, closed_at, resolution_note,
               ${hasKindCol ? 'obligation_kind, parent_obligation_id' : "'request', NULL"},
               created_at, updated_at
          FROM manager_request_obligations;
        DROP TABLE manager_request_obligations;
        ALTER TABLE manager_request_obligations_v63 RENAME TO manager_request_obligations;
      `)
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_manager_obligations_project_state
        ON manager_request_obligations(project_id, state, updated_at);
      CREATE INDEX IF NOT EXISTS idx_manager_obligations_parent
        ON manager_request_obligations(parent_obligation_id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_manager_obligations_unique_request
        ON manager_request_obligations(project_id, source_message_id)
        WHERE obligation_kind = 'request';
    `)
  }

  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_assets_unique_task_draft_version
      ON assets(task_id, version_no)
      WHERE task_id IS NOT NULL
        AND json_extract(metadata_json, '$.source') = 'team_message_draft';
    CREATE UNIQUE INDEX IF NOT EXISTS idx_assets_unique_message_draft_dedup
      ON assets(
        project_id,
        json_extract(metadata_json, '$.sourceMessageId'),
        COALESCE(task_id, ''),
        kind,
        sha256
      )
      WHERE json_extract(metadata_json, '$.source') = 'team_message_draft';
  `)
}

/** v64：调度前置检查、错过宽限，以及 skipped_precheck / skipped_missed_grace 状态。幂等。 */
function migrateSchedulerPrecheckGraceV64(db: DatabaseSync): void {
  addColumnIfMissing(db, 'scheduler_schedules', 'precheck_command', 'TEXT')
  addColumnIfMissing(db, 'scheduler_schedules', 'precheck_timeout_ms', 'INTEGER')
  addColumnIfMissing(db, 'scheduler_schedules', 'missed_run_grace_minutes', 'INTEGER')
  addColumnIfMissing(
    db,
    'scheduler_occurrences',
    'skip_status',
    "TEXT NOT NULL DEFAULT 'materialized' CHECK (skip_status IN ('materialized', 'skipped_missed_grace', 'skipped_precheck'))"
  )

  const checkSql = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'scheduler_checks'")
    .get() as { sql?: string } | undefined
  const alreadyExpanded = typeof checkSql?.sql === 'string' && checkSql.sql.includes('skipped_precheck')
  if (alreadyExpanded) return

  db.exec(`
    CREATE TABLE scheduler_checks_v64 (
      check_key TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      order_id TEXT REFERENCES work_orders(id) ON DELETE SET NULL,
      order_version INTEGER NOT NULL DEFAULT 0 CHECK (order_version >= 0),
      purpose TEXT NOT NULL,
      window_start TEXT NOT NULL,
      window_end TEXT NOT NULL,
      rule_version INTEGER NOT NULL DEFAULT 0 CHECK (rule_version >= 0),
      schedule_id TEXT REFERENCES scheduler_schedules(id) ON DELETE SET NULL,
      required_scopes_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'candidate'
        CHECK (status IN ('candidate', 'queued', 'consumed', 'blocked', 'cancelled', 'skipped_precheck', 'skipped_missed_grace')),
      missed_count INTEGER NOT NULL DEFAULT 0 CHECK (missed_count >= 0),
      sources_json TEXT NOT NULL DEFAULT '[]',
      queued_event_id TEXT,
      last_gate_code TEXT,
      last_gate_reason TEXT,
      lease_owner TEXT,
      lease_version INTEGER NOT NULL DEFAULT 0 CHECK (lease_version >= 0),
      lease_expires_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      consumed_at TEXT
    );
    INSERT INTO scheduler_checks_v64 (
      check_key, project_id, order_id, order_version, purpose, window_start, window_end,
      rule_version, schedule_id, required_scopes_json, status, missed_count, sources_json,
      queued_event_id, last_gate_code, last_gate_reason, lease_owner, lease_version,
      lease_expires_at, created_at, updated_at, consumed_at
    )
    SELECT
      check_key, project_id, order_id, order_version, purpose, window_start, window_end,
      rule_version, schedule_id, required_scopes_json, status, missed_count, sources_json,
      queued_event_id, last_gate_code, last_gate_reason, lease_owner, lease_version,
      lease_expires_at, created_at, updated_at, consumed_at
    FROM scheduler_checks;
    DROP TABLE scheduler_checks;
    ALTER TABLE scheduler_checks_v64 RENAME TO scheduler_checks;
    CREATE INDEX IF NOT EXISTS idx_scheduler_checks_project
      ON scheduler_checks(project_id, status, created_at);
    CREATE INDEX IF NOT EXISTS idx_scheduler_checks_event
      ON scheduler_checks(queued_event_id);
    CREATE INDEX IF NOT EXISTS idx_scheduler_checks_lease
      ON scheduler_checks(status, lease_expires_at);
  `)
}

/** v65：成员提问/进度/指示、完工三分、事件优先级、启动回执。幂等，保留旧数据。 */
function migrateMemberCollabAieMatchV65(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS member_questions (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      member_id TEXT NOT NULL,
      turn_id TEXT,
      task_id TEXT,
      question TEXT NOT NULL,
      blocking INTEGER NOT NULL DEFAULT 0,
      options_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'open'
        CHECK (status IN ('open', 'answered', 'escalated', 'cancelled')),
      answer TEXT,
      answered_by TEXT,
      decision_id TEXT,
      checkpoint_json TEXT,
      created_at TEXT NOT NULL,
      answered_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_member_questions_project
      ON member_questions(project_id, status, created_at);
    CREATE TABLE IF NOT EXISTS member_notes (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      member_id TEXT NOT NULL,
      turn_id TEXT,
      text TEXT NOT NULL,
      requested_delivery TEXT NOT NULL CHECK (requested_delivery IN ('steer', 'next_turn')),
      receipt_status TEXT NOT NULL CHECK (receipt_status IN ('steered', 'queued_next_turn')),
      created_at TEXT NOT NULL,
      consumed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_member_notes_pending
      ON member_notes(project_id, member_id, consumed_at, created_at);
  `)
  addColumnIfMissing(db, 'member_work_turns', 'progress_note', 'TEXT')
  addColumnIfMissing(db, 'member_work_turns', 'progress_stage', 'TEXT')
  addColumnIfMissing(db, 'member_work_turns', 'progress_updated_at', 'TEXT')
  addColumnIfMissing(db, 'member_work_turns', 'completion_outcome', 'TEXT')
  addColumnIfMissing(db, 'member_work_turns', 'pending_json', 'TEXT')
  addColumnIfMissing(db, 'member_work_turns', 'files_modified_json', "TEXT NOT NULL DEFAULT '[]'")
  addColumnIfMissing(db, 'member_work_turns', 'question_checkpoint_json', 'TEXT')
  addColumnIfMissing(db, 'manager_events', 'priority', "TEXT NOT NULL DEFAULT 'normal'")
  addColumnIfMissing(db, 'agent_runs', 'launch_requested_json', 'TEXT')
  addColumnIfMissing(db, 'agent_runs', 'launch_effective_json', 'TEXT')
}

/** v66：受控发布目标、外部效果操作账本，以及 publish_records 的站点命名空间列。幂等，保留旧数据。 */
function migrateControlledPublishV66(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS publish_targets (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      account_track_id TEXT NOT NULL UNIQUE REFERENCES account_tracks(id) ON DELETE CASCADE,
      connector_id TEXT NOT NULL,
      connector_version TEXT NOT NULL,
      site_id TEXT NOT NULL,
      site_url TEXT NOT NULL,
      category_id TEXT NOT NULL,
      api_username TEXT NOT NULL,
      credential_ref TEXT NOT NULL,
      mode TEXT NOT NULL DEFAULT 'review_then_publish',
      auto_publish_enabled INTEGER NOT NULL DEFAULT 0,
      target_review_capability TEXT NOT NULL DEFAULT 'unavailable',
      policy_version TEXT NOT NULL DEFAULT '1',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS external_effect_operations (
      id TEXT PRIMARY KEY,
      operation_key TEXT NOT NULL UNIQUE,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      account_track_id TEXT NOT NULL REFERENCES account_tracks(id) ON DELETE CASCADE,
      artifact_id TEXT NOT NULL,
      artifact_version INTEGER NOT NULL,
      content_hash TEXT NOT NULL,
      connector_id TEXT NOT NULL,
      site_id TEXT NOT NULL,
      category_id TEXT NOT NULL,
      action TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      attempt INTEGER NOT NULL DEFAULT 1,
      lease_owner TEXT,
      lease_expires_at TEXT,
      status TEXT NOT NULL,
      receipt_json TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_publish_targets_project ON publish_targets(project_id);
    CREATE INDEX IF NOT EXISTS idx_external_effect_task ON external_effect_operations(task_id, created_at);
  `)
  addColumnIfMissing(db, 'publish_records', 'connector_id', 'TEXT')
  addColumnIfMissing(db, 'publish_records', 'site_namespace', 'TEXT')
  addColumnIfMissing(db, 'publish_records', 'post_id', 'TEXT')
  addColumnIfMissing(db, 'publish_records', 'operation_key', 'TEXT')
  addColumnIfMissing(db, 'publish_records', 'outcome', 'TEXT')
  addColumnIfMissing(db, 'publish_records', 'artifact_version', 'INTEGER')
  addColumnIfMissing(db, 'publish_records', 'content_hash', 'TEXT')
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_publish_connector_site_external
      ON publish_records(connector_id, site_namespace, platform_content_id)
      WHERE connector_id IS NOT NULL AND site_namespace IS NOT NULL;
  `)
}

function migrateProjectChatAudienceV54(db: DatabaseSync): void {
  addColumnIfMissing(
    db,
    'bot_messages',
    'conversation_key',
    'TEXT'
  )
  addColumnIfMissing(
    db,
    'bot_messages',
    'audience',
    "TEXT NOT NULL DEFAULT 'private' CHECK (audience IN ('team', 'control', 'private'))"
  )
  addColumnIfMissing(
    db,
    'team_messages',
    'audience',
    "TEXT NOT NULL DEFAULT 'team' CHECK (audience IN ('team', 'control', 'private'))"
  )
  addColumnIfMissing(db, 'project_runtime_bindings', 'endpoint_id', 'TEXT')
  addColumnIfMissing(db, 'runtime_bindings', 'endpoint_id', 'TEXT')
  db.exec(`
    CREATE TABLE IF NOT EXISTS project_orchestrator_config_state (
      project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
      config_version INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_bot_messages_conversation
      ON bot_messages(project_id, conversation_key, created_at);
    CREATE INDEX IF NOT EXISTS idx_team_messages_audience
      ON team_messages(project_id, audience, seq);
  `)

  const now = new Date().toISOString()
  const projects = db.prepare('SELECT id FROM projects').all() as Array<{ id: string }>
  const insertConfig = db.prepare(`
    INSERT OR IGNORE INTO project_orchestrator_config_state (project_id, config_version, updated_at)
    VALUES (?, 1, ?)
  `)
  for (const project of projects) insertConfig.run(project.id, now)

  // 已被项目聊天引用的 bot 行进入当前会话，受众为 team。用户消息的 source_kind='message' 也算引用。
  db.exec(`
    UPDATE bot_messages
       SET conversation_key = 'group:' || project_id,
           audience = 'team'
     WHERE id IN (
       SELECT source_id FROM team_messages
        WHERE source_id IS NOT NULL
          AND source_kind IN ('bot_message', 'message')
     )
  `)

  const archived = db.prepare(`
    SELECT id, project_id, kind, plan_json, actions_json, task_id, acted_at, created_at
      FROM bot_messages
     WHERE conversation_key IS NULL
  `).all() as Array<{
    id: string
    project_id: string
    kind: string
    plan_json: string | null
    actions_json: string | null
    task_id: string | null
    acted_at: string | null
    created_at: string
  }>

  for (const row of archived) {
    if (!legacyCardStillActionable(db, row, now)) continue
    db.prepare(`
      UPDATE bot_messages
         SET conversation_key = ?, audience = 'private'
       WHERE id = ? AND conversation_key IS NULL
    `).run(`group:${row.project_id}`, row.id)
    projectLegacyPrivateCard(db, row, now)
  }

  db.prepare(`
    UPDATE agent_sessions
       SET status = 'retired_legacy', updated_at = ?
     WHERE surface = 'bot'
       AND IFNULL(purpose, 'interactive') = 'interactive'
       AND member_id IS NULL
       AND status <> 'retired_legacy'
  `).run(now)

  auditManagerPrefMismatch(db, now)
}

function legacyCardStillActionable(
  db: DatabaseSync,
  row: {
    kind: string
    plan_json: string | null
    actions_json: string | null
    task_id: string | null
    acted_at: string | null
  },
  now: string
): boolean {
  if (row.kind === 'summary') return false
  if (row.kind === 'plan') {
    const token = planPreviewToken(row.plan_json)
    if (!token) return false
    const preview = db.prepare(
      'SELECT status, expires_at FROM plan_previews WHERE preview_token = ?'
    ).get(token) as { status?: string; expires_at?: string } | undefined
    return preview?.status === 'pending' && (!preview.expires_at || preview.expires_at > now)
  }

  const approvalIds = approvalIdsFromActions(row.actions_json)
  if (approvalIds.length > 0) {
    const pending = approvalIds.some((id) => {
      const approval = db.prepare('SELECT status FROM approvals WHERE id = ?').get(id) as { status?: string } | undefined
      return approval?.status === 'pending'
    })
    if (pending) return true
    if (row.kind !== 'needs_you') return false
  }

  if (row.kind === 'needs_you' || actionCount(row.actions_json) > 0) {
    if (row.acted_at && approvalIds.length === 0 && row.kind !== 'needs_you') return false
    if (!row.task_id) return row.kind === 'needs_you' && !row.acted_at
    const task = db.prepare('SELECT status FROM tasks WHERE id = ?').get(row.task_id) as { status?: string } | undefined
    return task?.status === 'needs_you' || task?.status === 'review' || task?.status === 'failed'
  }
  return false
}

function planPreviewToken(planJson: string | null): string | null {
  if (!planJson) return null
  try {
    const parsed = JSON.parse(planJson) as { previewToken?: unknown }
    return typeof parsed.previewToken === 'string' && parsed.previewToken.trim() ? parsed.previewToken : null
  } catch {
    return null
  }
}

function approvalIdsFromActions(actionsJson: string | null): string[] {
  if (!actionsJson) return []
  try {
    const parsed = JSON.parse(actionsJson) as Array<{ approvalId?: unknown; payload?: { approvalId?: unknown } }>
    if (!Array.isArray(parsed)) return []
    const ids: string[] = []
    for (const action of parsed) {
      const direct = typeof action?.approvalId === 'string' ? action.approvalId : null
      const nested = typeof action?.payload?.approvalId === 'string' ? action.payload.approvalId : null
      if (direct) ids.push(direct)
      if (nested) ids.push(nested)
    }
    return ids
  } catch {
    return []
  }
}

function actionCount(actionsJson: string | null): number {
  if (!actionsJson) return 0
  try {
    const parsed = JSON.parse(actionsJson) as unknown
    return Array.isArray(parsed) ? parsed.length : 0
  } catch {
    return 0
  }
}

function projectLegacyPrivateCard(
  db: DatabaseSync,
  row: { id: string; project_id: string; created_at: string },
  now: string
): void {
  const existing = db.prepare(`
    SELECT id FROM team_messages
     WHERE project_id = ? AND source_kind = 'bot_message' AND source_id = ?
     LIMIT 1
  `).get(row.project_id, row.id) as { id?: string } | undefined
  if (existing?.id) {
    db.prepare(`
      UPDATE team_messages
         SET audience = 'private', visibility = 'restricted', task_id = NULL, published_to_project_at = NULL
       WHERE id = ?
    `).run(existing.id)
    return
  }
  const manager = db.prepare(`
    SELECT id, display_name FROM team_members
     WHERE project_id = ? AND kind = 'manager'
     ORDER BY created_at ASC LIMIT 1
  `).get(row.project_id) as { id?: string; display_name?: string } | undefined
  const seqRow = db.prepare(
    'SELECT COALESCE(MAX(seq), 0) AS seq FROM team_messages WHERE project_id = ?'
  ).get(row.project_id) as { seq: number }
  const messageId = `tmsg_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  db.prepare(`
    INSERT INTO team_messages (
      id, project_id, seq, author_member_id, author_kind, author_name_snapshot, principal_id, origin_surface,
      source_kind, source_id, revision, mode, visibility, audience, body, reply_to_id,
      mention_ids_json, task_id, run_id, artifact_refs_json, published_to_project_at,
      client_request_id, operation_kind, payload_hash, request_reply, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 'manager', ?, 'host', 'project', 'bot_message', ?, 1, 'notice', 'restricted', 'private', NULL, NULL,
      '[]', NULL, NULL, '[]', NULL, NULL, 'message', NULL, 0, ?, ?)
  `).run(
    messageId,
    row.project_id,
    Number(seqRow.seq) + 1,
    manager?.id ?? null,
    manager?.display_name ?? '管家',
    row.id,
    row.created_at || now,
    now
  )
  const changeSeqRow = db.prepare(
    'SELECT COALESCE(MAX(change_seq), 0) AS seq FROM team_changes WHERE project_id = ?'
  ).get(row.project_id) as { seq: number }
  db.prepare(`
    INSERT INTO team_changes (id, project_id, change_seq, message_id, revision, op, task_id, created_at)
    VALUES (?, ?, ?, ?, 1, 'upsert', NULL, ?)
  `).run(`tchg_${randomUUID().replace(/-/g, '').slice(0, 12)}`, row.project_id, Number(changeSeqRow.seq) + 1, messageId, now)
}

function auditManagerPrefMismatch(db: DatabaseSync, now: string): void {
  const hasPrefs = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'team_member_runtime_prefs'"
  ).get()
  if (!hasPrefs) return
  const rows = db.prepare(`
    SELECT m.id AS member_id, m.project_id, p.runtime_id, p.model_override, p.effort, p.endpoint_id
      FROM team_members m
      JOIN team_member_runtime_prefs p ON p.member_id = m.id
     WHERE m.kind = 'manager'
  `).all() as Array<{
    member_id: string
    project_id: string
    runtime_id: string | null
    model_override: string | null
    effort: string | null
    endpoint_id: string | null
  }>
  const insertAudit = db.prepare(`
    INSERT INTO audit_logs (id, project_id, actor, action, decision, reason, metadata_json, created_at)
    VALUES (?, ?, 'host', 'orchestrator.config_pref_mismatch', 'allowed', ?, ?, ?)
  `)
  for (const row of rows) {
    const projectBinding = db.prepare(`
      SELECT runtime_id, model_override, effort, endpoint_id
        FROM project_runtime_bindings
       WHERE project_id = ? AND agent_role = 'coordinator'
    `).get(row.project_id) as {
      runtime_id?: string
      model_override?: string | null
      effort?: string | null
      endpoint_id?: string | null
    } | undefined
    const globalBinding = projectBinding ?? db.prepare(`
      SELECT runtime_id, model_override, effort, endpoint_id
        FROM runtime_bindings WHERE agent_role = 'coordinator'
    `).get() as {
      runtime_id?: string
      model_override?: string | null
      effort?: string | null
      endpoint_id?: string | null
    } | undefined
    if (!globalBinding?.runtime_id) continue
    const same =
      (row.runtime_id ?? null) === (globalBinding.runtime_id ?? null) &&
      (row.model_override ?? null) === (globalBinding.model_override ?? null) &&
      (row.effort ?? null) === (globalBinding.effort ?? null) &&
      (row.endpoint_id ?? null) === (globalBinding.endpoint_id ?? null)
    if (same) continue
    const already = db.prepare(`
      SELECT 1 FROM audit_logs
       WHERE project_id = ? AND action = 'orchestrator.config_pref_mismatch'
       LIMIT 1
    `).get(row.project_id)
    if (already) continue
    insertAudit.run(
      `aud_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      row.project_id,
      'Manager 成员偏好与 coordinator 绑定不一致，后续以绑定为准',
      JSON.stringify({
        memberId: row.member_id,
        prefRuntimeId: row.runtime_id,
        bindingRuntimeId: globalBinding.runtime_id
      }),
      now
    )
  }
}

function defaultUserId(db: DatabaseSync, projectId: string): string | null {
  const row = db
    .prepare("SELECT id FROM team_members WHERE project_id = ? AND kind = 'user' ORDER BY created_at ASC LIMIT 1")
    .get(projectId) as { id?: string } | undefined
  return row?.id ? String(row.id) : null
}

export function applyMigrations(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `)

  const appliedRows = db
    .prepare('SELECT version, name FROM schema_migrations')
    .all() as Array<Record<string, unknown>>
  // The three independent pre-release v67 migrations had distinct identities.
  // A journal row with an unexpected identity must never silently skip a table migration.
  for (const row of appliedRows) {
    const version = Number(row.version)
    if (version < 67) continue
    const expected = MIGRATIONS.find(migration => migration.version === version)
    if (!expected || row.name !== expected.name) {
      throw new Error('P0 迁移版本名称不匹配：v' + version + ' (' + String(row.name) + ')，拒绝静默升级')
    }
  }
  const appliedVersions = new Set(appliedRows.map((row) => Number(row.version)))

  for (const migration of MIGRATIONS) {
    if (appliedVersions.has(migration.version)) {
      continue
    }

    let foreignKeysTemporarilyOff = false
    if (migration.disableForeignKeys) {
      const fkRow = db.prepare('PRAGMA foreign_keys').get() as Record<string, unknown> | undefined
      const enabled = fkRow ? Number(Object.values(fkRow)[0]) === 1 : false
      if (enabled) {
        db.exec('PRAGMA foreign_keys = OFF')
        foreignKeysTemporarilyOff = true
      }
    }

    db.exec('BEGIN')
    try {
      migration.up(db)
      if (migration.disableForeignKeys) {
        const violations = migration.foreignKeyCheckTables
          ? migration.foreignKeyCheckTables.flatMap((table) =>
              db.prepare(`PRAGMA foreign_key_check(${table})`).all()
            )
          : db.prepare('PRAGMA foreign_key_check').all()
        if (violations.length > 0) {
          throw new Error(`外键完整性检查失败: ${JSON.stringify(violations.slice(0, 3))}`)
        }
      }
      db.prepare(
        'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)'
      ).run(migration.version, migration.name, new Date().toISOString())
      db.exec('COMMIT')
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // 保留原始迁移错误；回滚失败时也不静默成功。
      }
      const detail = err instanceof Error ? err.message : String(err)
      throw new Error(`迁移 v${migration.version} (${migration.name}) 失败，已回滚: ${detail}`)
    } finally {
      if (foreignKeysTemporarilyOff) {
        db.exec('PRAGMA foreign_keys = ON')
      }
    }
  }

  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_associations'").get()) {
    addColumnIfMissing(db, 'session_associations', 'source_message_refs_json', "TEXT NOT NULL DEFAULT '[]'")
  }
}

/** Preserve known, unreleased branch QA DBs. No published migration <=66 is renumbered.
 * Back up before changing only the journal identity, verify the actual prior schema first.
 * Never guess the meaning of an unknown/conflicting journal row.
 */
function normalizeP0LocalV67(db:DatabaseSync,dbPath:string):void {
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get())return
  const row=db.prepare('SELECT name FROM schema_migrations WHERE version=67').get() as {name:string}|undefined
  if(!row||row.name==='night_shift_v67')return
  const tables=(name:string)=>Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))
  let canonical:{version:number;name:string}
  if(row.name==='feishu_channel_v67'){
    if(!['feishu_channel_receipts','feishu_manager_results','feishu_approval_challenges'].every(tables))throw new Error('本地飞书 v67 数据库结构不完整，拒绝自动重排迁移')
    canonical={version:68,name:'feishu_channel_v68'}
  }else if(row.name==='publish_after_approval_v67'){
    if(!tables('publish_targets')||!db.prepare('PRAGMA table_info(publish_targets)').all().some(column=>column.name==='dispatch_after_approval'))throw new Error('本地发布 v67 数据库缺少已批准发布列，拒绝自动重排迁移')
    canonical={version:69,name:'publish_after_approval_v69'}
  }else throw new Error('未知的本地 v67 迁移标识，拒绝升级：'+row.name)
  if(db.prepare('SELECT 1 FROM schema_migrations WHERE version>=68').get())throw new Error('本地 v67 迁移与集成迁移版本冲突，拒绝自动重排')
  const backup=dbPath+'.before-p0-local-v67-lineage.sqlite'
  if(!existsSync(backup))db.prepare('VACUUM INTO ?').run(backup)
  db.exec('BEGIN IMMEDIATE')
  try{
    const changed=db.prepare('UPDATE schema_migrations SET version=?,name=? WHERE version=67 AND name=?').run(canonical.version,canonical.name,row.name)
    if(changed.changes!==1)throw Error('本地 v67 迁移标识已发生并发变化')
    db.exec('COMMIT')
  }catch(err){db.exec('ROLLBACK');throw err}
}
export function openDatabase(dbPath: string): DatabaseSync {
  const existing = dbPath !== ':memory:' && existsSync(dbPath)
  const db = new DatabaseSync(dbPath)
  if (existing) {
    try { normalizeP0LocalV67(db,dbPath) } catch(err) { db.close();throw err }
    const hasSchema = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get()
    const hasTable = (name: string): boolean => Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
    )
    const hasMetrics = hasTable('metric_snapshots')
    const hasCostEntries = hasTable('cost_entries')
    const hasProjectMemory = hasTable('project_memory')
    const hasReservations = hasTable('production_cost_reservations')
    // v22/v23 即使旧库还没有预占表（例如 v20 一步升级）也要在语义升级前留一份可回退备份。
    const hasReservationHistory = Boolean(hasSchema) || hasReservations
    const backups = [
      { exists: hasMetrics, version: 18, suffix: 'metrics-v18' },
      { exists: hasCostEntries, version: 19, suffix: 'costs-v19' },
      { exists: hasProjectMemory, version: 21, suffix: 'memory-v21' },
      { exists: hasReservationHistory, version: 22, suffix: 'reservations-v22' },
      { exists: hasReservationHistory, version: 23, suffix: 'reservations-v23' },
      { exists: hasSchema, version: 24, suffix: 'task-contract-v24' },
      { exists: hasSchema, version: 25, suffix: 'agent-run-cost-v25' },
      // v27 重建事件收件箱表，升级前留一份可回退备份
      { exists: hasSchema, version: 27, suffix: 'manager-events-v27' },
      // v28 给预占与费用加列、给旧项目打待确认标记，升级前留一份可回退备份
      { exists: hasSchema, version: 28, suffix: 'cost-authorization-v28' },
      // v29 新增计划预览持久化表，升级前留一份可回退备份
      { exists: hasSchema, version: 29, suffix: 'plan-previews-v29' },
      // v30 新增宿主 Runtime 适配器观测指纹表，升级前留一份可回退备份
      { exists: hasSchema, version: 30, suffix: 'runtime-adapter-observations-v30' },
      // v31 新增长程执行检查点表，升级前留一份可回退备份
      { exists: hasSchema, version: 31, suffix: 'run-checkpoints-v31' },
      // v32 新增需求工单、基线、条件、任务关联与确认幂等账本，升级前留一份可回退备份
      { exists: hasSchema, version: 32, suffix: 'work-orders-v32' },
      // v33 新增验收证据、归因观察、签收快照与待复核标记，升级前留一份可回退备份
      { exists: hasSchema, version: 33, suffix: 'work-order-acceptance-v33' },
      // v34 新增工单阻塞、blocker sourceEvent 账本与复查运行状态，升级前留一份可回退备份
      { exists: hasSchema, version: 34, suffix: 'work-order-blockers-v34' },
      // v35 新增 Worker 独立 scope、资源租约、产物共享与协作消息表，升级前留一份可回退备份
      { exists: hasSchema, version: 35, suffix: 'worker-collaboration-v35' },
      // v36 新增持久化调度、候选检查/租约/逐笔回执与生命周期 hook 来源/重放账本，升级前留一份可回退备份
      { exists: hasSchema, version: 36, suffix: 'scheduler-hooks-v36' },
      // v37 新增业务 Run ↔ 根 Session 归属链接与会话用途，升级前留一份可回退备份
      { exists: hasSchema, version: 37, suffix: 'agent-session-links-v37' },
      // v38 给协作资源租约增加停止未核实时的释放阻断标记，升级前留一份可回退备份
      { exists: hasSchema, version: 38, suffix: 'worker-lease-stop-gate-v38' },
      // v39 给 AgentRun 增加停止阻断事实并回填遗留阻断记录，升级前留一份可回退备份
      { exists: hasSchema, version: 39, suffix: 'run-stop-block-v39' },
      // v40 新增 Workflow 运行关联与条目清单表，升级前留一份可回退备份
      { exists: hasSchema, version: 40, suffix: 'workflow-run-records-v40' },
      // v41 新增工作流任务的启动记录表，升级前留一份可回退备份
      { exists: hasSchema, version: 41, suffix: 'workflow-task-starts-v41' },
      // v42 新增工作流条目输出表（运行交付），升级前留一份可回退备份
      { exists: hasSchema, version: 42, suffix: 'workflow-item-outputs-v42' },
      // v43 回填任务依赖并保留异常旧父，升级前留一份可回退备份
      { exists: hasSchema, version: 43, suffix: 'task-dependencies-v43' },
      // v44 新增任务输入端口快照表，升级前留一份可回退备份
      { exists: hasSchema, version: 44, suffix: 'artifact-input-snapshots-v44' },
      { exists: hasSchema, version: 45, suffix: 'task-quality-reviews-v45' },
      { exists: hasSchema, version: 46, suffix: 'task-quality-report-evidence-v46' },
      { exists: hasSchema, version: 47, suffix: 'team-discussion-and-handoff-v47' },
      { exists: hasSchema, version: 48, suffix: 'team-memory-index-v48' },
      { exists: hasSchema, version: 49, suffix: 'team-contexts-v49' },
      { exists: hasSchema, version: 50, suffix: 'team-deliveries-v50' },
      { exists: hasSchema, version: 51, suffix: 'chat-send-requests-v51' },
      { exists: hasSchema, version: 52, suffix: 'team-member-authority-v52' },
      { exists: hasSchema, version: 53, suffix: 'bot-message-quotes-v53' },
      { exists: hasSchema, version: 54, suffix: 'project-chat-audience-v54' },
      { exists: hasSchema, version: 55, suffix: 'session-ownership-associations-v55' },
      { exists: hasSchema, version: 56, suffix: 'member-work-turns-v56' },
      { exists: hasSchema, version: 57, suffix: 'member-execution-pauses-v57' },
      { exists: hasSchema, version: 58, suffix: 'member-execution-pause-action-v58' },
      { exists: hasSchema, version: 59, suffix: 'member-work-brief-v59' },
      { exists: hasSchema, version: 60, suffix: 'context-search-index-v60' },
      { exists: hasSchema, version: 61, suffix: 'manager-obligations-v61' },
      { exists: hasSchema, version: 62, suffix: 'agent-interaction-receipts-v62' },
      { exists: hasSchema, version: 63, suffix: 'project-execution-unification-v63' },
      { exists: hasSchema, version: 64, suffix: 'scheduler-precheck-grace-v64' },
      { exists: hasSchema, version: 65, suffix: 'member-collab-aie-match-v65' },
      { exists: hasSchema, version: 66, suffix: 'controlled-publish-v66' },
      { exists: hasSchema, version: 67, suffix: 'night-shift-v67' },
      { exists: hasSchema, version: 68, suffix: 'feishu-channel-v68' },
      { exists: hasSchema, version: 69, suffix: 'publish-after-approval-v69' },
      { exists: hasSchema, version: 70, suffix: 'dual-dsh-engine-v70' },
      { exists: hasSchema, version: 71, suffix: 'knowledge-sync-outbox-v71' },
      { exists: hasSchema, version: 72, suffix: 'workflow-review-snapshot-v72' }
    ]
    for (const migration of backups) {
      if (migration.exists && (!hasSchema ||
        !db.prepare('SELECT 1 FROM schema_migrations WHERE version = ?').get(migration.version))) {
        const backup = `${dbPath}.before-${migration.suffix}.sqlite`
        if (!existsSync(backup)) {
          try {
            db.prepare('VACUUM INTO ?').run(backup)
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err)
            try {
              db.close()
            } catch {
              // ignore close errors; original backup failure is more useful
            }
            throw new Error(`迁移前备份失败 (${migration.suffix} → ${backup}): ${detail}`)
          }
        }
      }
    }
  }
  db.exec('PRAGMA journal_mode = WAL;')
  db.exec('PRAGMA foreign_keys = ON;')
  try {
    db.exec(SCHEMA_SQL)
    applyMigrations(db)
    // Accept databases opened by the initial, unreleased v67 build.
    migrateFeishuChannel(db)
  } catch (err) {
    try {
      db.close()
    } catch {
      // keep the original migration error
    }
    throw err
  }
  return db
}
