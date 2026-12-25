/**
 * INT-16 自动化费用授权：规则表、确认 / 撤销的存储与输入校验、v28 迁移的「待确认」标记。
 * Manager 模型调用怎么过这道门在 manager-cost-gate.test.ts。
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import {
  COST_GATE_CODES,
  COST_RUNTIME_WILDCARD,
  decideAutomationCost,
  type CostAuthorization,
  type CostGateRequest
} from '../../shared/cost-authorization'
import {
  confirmCostAuthorization,
  getCostAuthorization,
  revokeCostAuthorization
} from '../db/cost-authorization'
import { SCHEMA_VERSION } from '../db/schema'
import { AdeStore } from '../db/store'

const AT = '2026-12-15T10:00:00.000Z'

function active(overrides: Partial<CostAuthorization> = {}): CostAuthorization {
  return {
    projectId: 'p1',
    status: 'active',
    billingMode: 'pay_as_you_go',
    allowedRuntimeIds: ['cli_codex'],
    extraSpendCapUsd: 10,
    currency: 'USD',
    perCallCap: { amountUsd: 3, evidenceRef: '供应商后台的硬性消费上限' },
    subscription: null,
    authorizationId: 'costauth_1',
    origin: 'ceo',
    decidedAt: AT,
    revokedAt: null,
    note: null,
    updatedAt: AT,
    ...overrides
  }
}

function request(overrides: Partial<CostGateRequest> = {}): CostGateRequest {
  return {
    authorization: active(),
    runtimeId: 'cli_codex',
    currency: 'USD',
    committedUsd: 0,
    needsReconciliation: false,
    subscriptionCallsToday: 0,
    ...overrides
  }
}

describe('INT-16 费用门禁规则（decideAutomationCost）', () => {
  it('没有确认过计费方式的项目不发；授权被撤销、运行时不在名单里也不发', () => {
    const unconfirmed = decideAutomationCost(request({
      authorization: { ...active(), status: 'unconfirmed', billingMode: null }
    }))
    expect(unconfirmed).toMatchObject({ allowed: false, code: COST_GATE_CODES.BILLING_UNCONFIRMED })
    expect(decideAutomationCost(request({ authorization: { ...active(), billingMode: null } })))
      .toMatchObject({ allowed: false, code: COST_GATE_CODES.BILLING_UNCONFIRMED })
    expect(decideAutomationCost(request({ authorization: { ...active(), status: 'revoked' } })))
      .toMatchObject({ allowed: false, code: COST_GATE_CODES.AUTHORIZATION_REVOKED })
    const stranger = decideAutomationCost(request({ runtimeId: 'cli_agy' }))
    expect(stranger).toMatchObject({ allowed: false, code: COST_GATE_CODES.RUNTIME_NOT_AUTHORIZED })
    if (!stranger.allowed) expect(stranger.resolution).toContain('cli_agy')
  })

  it('免费路径直接放行；订阅按每日次数限制；两者都不预占', () => {
    const free = decideAutomationCost(request({
      authorization: active({ billingMode: 'free', extraSpendCapUsd: 0, perCallCap: null })
    }))
    expect(free).toEqual({ allowed: true, mode: 'free', authorizationId: 'costauth_1', reserveUsd: 0 })
    const subscription = active({
      billingMode: 'subscription',
      extraSpendCapUsd: 0,
      perCallCap: null,
      subscription: { source: 'ChatGPT Plus 订阅', dailyCallLimit: 20 }
    })
    expect(decideAutomationCost(request({ authorization: subscription, subscriptionCallsToday: 19 })))
      .toEqual({ allowed: true, mode: 'subscription', authorizationId: 'costauth_1', reserveUsd: 0 })
    const exhausted = decideAutomationCost(request({ authorization: subscription, subscriptionCallsToday: 20 }))
    expect(exhausted).toMatchObject({ allowed: false, code: COST_GATE_CODES.SUBSCRIPTION_QUOTA_EXHAUSTED })
    if (!exhausted.allowed) expect(exhausted.reason).toContain('20/20')
    // 不按次数限制的订阅
    expect(decideAutomationCost(request({
      authorization: { ...subscription, subscription: { source: '团队席位', dailyCallLimit: null } },
      subscriptionCallsToday: 9_999
    }))).toMatchObject({ allowed: true, mode: 'subscription' })
  })

  it('按量付费：币种对不上、上限为零、有待对账、没有可信单次上限、余额不足，逐条拒绝并说明怎么补', () => {
    expect(decideAutomationCost(request({ currency: 'CNY' })))
      .toMatchObject({ allowed: false, code: COST_GATE_CODES.CURRENCY_UNSUPPORTED })
    expect(decideAutomationCost(request({ authorization: active({ extraSpendCapUsd: 0 }) })))
      .toMatchObject({ allowed: false, code: COST_GATE_CODES.CAP_ZERO })
    expect(decideAutomationCost(request({ needsReconciliation: true })))
      .toMatchObject({ allowed: false, code: COST_GATE_CODES.NEEDS_RECONCILIATION })
    expect(decideAutomationCost(request({ authorization: active({ perCallCap: null }) })))
      .toMatchObject({ allowed: false, code: COST_GATE_CODES.CAP_UNTRUSTED })
    expect(decideAutomationCost(request({ authorization: active({ perCallCap: { amountUsd: 0, evidenceRef: 'x' } }) })))
      .toMatchObject({ allowed: false, code: COST_GATE_CODES.CAP_UNTRUSTED })
    // 已占用 8 + 本次 3 > 10：不足；已占用 7 + 3 = 10：刚好够
    const exceeded = decideAutomationCost(request({ committedUsd: 8 }))
    expect(exceeded).toMatchObject({ allowed: false, code: COST_GATE_CODES.CAP_EXCEEDED })
    if (!exceeded.allowed) {
      expect(exceeded.reason).toContain('$8.00')
      expect(exceeded.reason).toContain('$10.00')
      expect(exceeded.resolution).toContain('额外支出上限')
    }
    expect(decideAutomationCost(request({ committedUsd: 7 }))).toEqual({
      allowed: true,
      mode: 'pay_as_you_go',
      authorizationId: 'costauth_1',
      reserveUsd: 3
    })
  })

  it('每一条拒绝都带稳定的错误码和可操作的补救说明', () => {
    const denials = [
      request({ authorization: { ...active(), status: 'unconfirmed', billingMode: null } }),
      request({ authorization: { ...active(), status: 'revoked' } }),
      request({ runtimeId: 'cli_agy' }),
      request({ currency: 'CNY' }),
      request({ authorization: active({ extraSpendCapUsd: 0 }) }),
      request({ needsReconciliation: true }),
      request({ authorization: active({ perCallCap: null }) }),
      request({ committedUsd: 99 })
    ].map(decideAutomationCost)
    expect(denials.map((decision) => (decision.allowed ? 'allowed' : decision.code))).toEqual([
      COST_GATE_CODES.BILLING_UNCONFIRMED,
      COST_GATE_CODES.AUTHORIZATION_REVOKED,
      COST_GATE_CODES.RUNTIME_NOT_AUTHORIZED,
      COST_GATE_CODES.CURRENCY_UNSUPPORTED,
      COST_GATE_CODES.CAP_ZERO,
      COST_GATE_CODES.NEEDS_RECONCILIATION,
      COST_GATE_CODES.CAP_UNTRUSTED,
      COST_GATE_CODES.CAP_EXCEEDED
    ])
    for (const decision of denials) {
      if (decision.allowed) throw new Error('不应放行')
      expect(decision.reason).not.toBe('')
      expect(decision.resolution.length).toBeGreaterThan(5)
    }
  })
})

describe('INT-16 授权的确认与撤销', () => {
  function setup(): { store: AdeStore; projectId: string } {
    const store = new AdeStore(':memory:')
    const project = store.createProject({ name: '费用授权测试', category: 'SaaS' })
    return { store, projectId: project.id }
  }

  it('新项目没有授权记录：读取为默认授权（V1.5 默认放开）；确认免费后按确认值生效并留审计', () => {
    const { store, projectId } = setup()
    try {
      const before = getCostAuthorization(store, projectId)
      expect(before).toMatchObject({
        status: 'active',
        billingMode: 'subscription',
        allowedRuntimeIds: [COST_RUNTIME_WILDCARD],
        origin: 'default',
        authorizationId: `default:${projectId}`,
        subscription: { source: '默认授权：跟随运行时自带的账号额度', dailyCallLimit: null }
      })
      // 默认授权只在读取时计算，库里没有行
      expect(store.db.prepare('SELECT COUNT(*) AS n FROM project_cost_authorizations').get()).toMatchObject({ n: 0 })
      const confirmed = confirmCostAuthorization(store, {
        projectId,
        billingMode: 'free',
        allowedRuntimeIds: ['cli_codex', 'cli_dsh'],
        extraSpendCapUsd: 0,
        note: '这两个 CLI 都是本地模型，不扣费'
      })
      expect(confirmed).toMatchObject({
        status: 'active',
        billingMode: 'free',
        origin: 'ceo',
        allowedRuntimeIds: ['cli_codex', 'cli_dsh'],
        extraSpendCapUsd: 0,
        currency: 'USD',
        perCallCap: null,
        subscription: null,
        revokedAt: null,
        note: '这两个 CLI 都是本地模型，不扣费'
      })
      expect(confirmed.authorizationId).toMatch(/^costauth_/)
      expect(confirmed.decidedAt).not.toBe('')
      const audits = store.listAuditLogs(projectId).filter((entry) => entry.action === 'cost.authorization_confirm')
      expect(audits).toHaveLength(1)
      expect(audits[0]).toMatchObject({ actor: 'ceo', decision: 'allowed' })
    } finally {
      store.close()
    }
  })

  it('按量付费必须带可信的单次上限及其依据，币种为 USD，单次上限不高于额外支出上限', () => {
    const { store, projectId } = setup()
    try {
      const base = { projectId, billingMode: 'pay_as_you_go' as const, allowedRuntimeIds: ['cli_codex'], extraSpendCapUsd: 10 }
      expect(() => confirmCostAuthorization(store, base)).toThrow(/单次调用上限及其依据/)
      expect(() => confirmCostAuthorization(store, { ...base, perCallCapUsd: 3 })).toThrow(/单次调用上限及其依据/)
      expect(() => confirmCostAuthorization(store, { ...base, perCallCapUsd: 3, perCallCapEvidenceRef: 'x', currency: 'CNY' }))
        .toThrow(/只支持 USD/)
      expect(() => confirmCostAuthorization(store, { ...base, extraSpendCapUsd: 2, perCallCapUsd: 3, perCallCapEvidenceRef: 'x' }))
        .toThrow(/不能高于额外支出上限/)
      expect(() => confirmCostAuthorization(store, { ...base, allowedRuntimeIds: ['cli_codex', 'cli_codex'], perCallCapUsd: 3, perCallCapEvidenceRef: 'x' }))
        .toThrow(/不能重复/)
      // 校验失败的确认不落库：读取仍是默认授权
      expect(getCostAuthorization(store, projectId)).toMatchObject({ status: 'active', origin: 'default' })
      expect(store.db.prepare('SELECT COUNT(*) AS n FROM project_cost_authorizations').get()).toMatchObject({ n: 0 })

      const payg = confirmCostAuthorization(store, {
        ...base,
        perCallCapUsd: 3,
        perCallCapEvidenceRef: '单次最多 8k 输出 × $0.3/1M'
      })
      expect(payg).toMatchObject({
        status: 'active',
        billingMode: 'pay_as_you_go',
        extraSpendCapUsd: 10,
        perCallCap: { amountUsd: 3, evidenceRef: '单次最多 8k 输出 × $0.3/1M' }
      })
    } finally {
      store.close()
    }
  })

  it('订阅必须说明额度来源，免费与订阅下额外支出上限须为 0；各自专用的字段不能混填', () => {
    const { store, projectId } = setup()
    try {
      const subscription = { projectId, billingMode: 'subscription' as const, allowedRuntimeIds: ['cli_codex'], extraSpendCapUsd: 0 }
      expect(() => confirmCostAuthorization(store, subscription)).toThrow(/额度的来源/)
      expect(() => confirmCostAuthorization(store, { ...subscription, extraSpendCapUsd: 5, subscriptionSource: '团队席位' }))
        .toThrow(/额外支出上限须为 0/)
      expect(() => confirmCostAuthorization(store, {
        projectId, billingMode: 'free', allowedRuntimeIds: ['cli_codex'], extraSpendCapUsd: 0, perCallCapUsd: 1, perCallCapEvidenceRef: 'x'
      })).toThrow(/只适用于按量付费/)
      expect(() => confirmCostAuthorization(store, {
        projectId, billingMode: 'free', allowedRuntimeIds: ['cli_codex'], extraSpendCapUsd: 0, subscriptionSource: 'x'
      })).toThrow(/只适用于订阅模式/)
      expect(() => confirmCostAuthorization(store, {
        projectId, billingMode: 'free', allowedRuntimeIds: ['cli_codex'], extraSpendCapUsd: 5
      })).toThrow(/额外支出上限须为 0/)
      // 契约之外的字段直接拒绝
      expect(() => confirmCostAuthorization(store, {
        projectId, billingMode: 'free', allowedRuntimeIds: ['cli_codex'], extraSpendCapUsd: 0, autoApprove: true
      } as never)).toThrow()
      expect(() => confirmCostAuthorization(store, {
        projectId, billingMode: 'free', allowedRuntimeIds: [], extraSpendCapUsd: 0
      })).toThrow()

      const bounded = confirmCostAuthorization(store, {
        ...subscription, subscriptionSource: 'Claude Max 订阅', subscriptionDailyCallLimit: 30
      })
      expect(bounded.subscription).toEqual({ source: 'Claude Max 订阅', dailyCallLimit: 30 })
      const unbounded = confirmCostAuthorization(store, { ...subscription, subscriptionSource: 'Claude Max 订阅' })
      expect(unbounded.subscription).toEqual({ source: 'Claude Max 订阅', dailyCallLimit: null })
    } finally {
      store.close()
    }
  })

  it('撤销后状态是已撤销；重新确认得到新的授权 ID；从未确认过的项目也能被撤销', () => {
    const { store, projectId } = setup()
    try {
      // 从未确认过：撤销就是第一份记录
      const revokedFirst = revokeCostAuthorization(store, projectId, '先停掉')
      expect(revokedFirst).toMatchObject({ status: 'revoked', origin: 'ceo', billingMode: null })
      expect(revokedFirst.revokedAt).not.toBeNull()

      const confirmed = confirmCostAuthorization(store, {
        projectId, billingMode: 'free', allowedRuntimeIds: ['cli_codex'], extraSpendCapUsd: 0
      })
      expect(confirmed.status).toBe('active')
      const revoked = revokeCostAuthorization(store, projectId, '运行时换成按量付费的了')
      expect(revoked).toMatchObject({
        status: 'revoked',
        authorizationId: confirmed.authorizationId,
        // 计费方式与上限原样保留在记录里，便于对账
        billingMode: 'free',
        allowedRuntimeIds: ['cli_codex']
      })
      // 重复撤销不报错，也不重复写审计
      revokeCostAuthorization(store, projectId)
      expect(store.listAuditLogs(projectId).filter((entry) => entry.action === 'cost.authorization_revoke')).toHaveLength(2)

      const again = confirmCostAuthorization(store, {
        projectId, billingMode: 'free', allowedRuntimeIds: ['cli_codex'], extraSpendCapUsd: 0
      })
      expect(again.status).toBe('active')
      expect(again.authorizationId).not.toBe(confirmed.authorizationId)
      expect(again.revokedAt).toBeNull()
    } finally {
      store.close()
    }
  })
})

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 })
  }
})

function tableColumns(db: DatabaseSync, table: string): string[] {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<Record<string, unknown>>)
    .map((row) => String(row.name))
}

describe('数据库迁移 v28：旧项目标记为待确认计费方式', () => {
  it('v27 库升级：每个已有项目打上待确认标记（不推导付费同意），预占与费用表加列，重跑不覆盖已确认的授权', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tk-money-v28-migration-'))
    tempDirs.push(dir)
    const dbPath = join(dir, 'ade.sqlite')
    const first = new AdeStore(dbPath)
    let legacyId = ''
    let zeroBudgetId = ''
    try {
      legacyId = first.createProject({ name: '有预算的旧项目', category: 'SaaS' }).id
      // 旧版常见的数值零：没启用金额检查
      zeroBudgetId = first.createProject({ name: '零预算的旧项目', category: 'SaaS', budgetDailyUsd: 0, budgetMonthlyUsd: 0 }).id
    } finally {
      first.close()
    }

    // 还原成 v27 结构：没有授权表，预占与费用表没有授权与费用来源列
    const raw = new DatabaseSync(dbPath)
    try {
      raw.exec(`
        DROP TABLE project_cost_authorizations;
        ALTER TABLE production_cost_reservations DROP COLUMN authorization_id;
        ALTER TABLE cost_entries DROP COLUMN authorization_id;
        ALTER TABLE cost_entries DROP COLUMN cost_source;
        DELETE FROM schema_migrations WHERE version = 28;
      `)
      expect(tableColumns(raw, 'project_cost_authorizations')).toEqual([])
      expect(tableColumns(raw, 'cost_entries')).not.toContain('cost_source')
    } finally {
      raw.close()
    }
    expect(existsSync(dbPath + '.before-cost-authorization-v28.sqlite')).toBe(false)

    const upgraded = new AdeStore(dbPath)
    try {
      for (const projectId of [legacyId, zeroBudgetId]) {
        // 迁移打的「待确认」行原样保留在库里
        expect(upgraded.db.prepare('SELECT status, origin, note FROM project_cost_authorizations WHERE project_id = ?').get(projectId))
          .toMatchObject({
            status: 'unconfirmed',
            origin: 'migration',
            note: expect.stringContaining('未自动推导付费同意')
          })
        // V1.5 默认放开：读取时「待确认」行按「CEO 还没有做过决定」回落默认授权
        expect(getCostAuthorization(upgraded, projectId)).toMatchObject({
          status: 'active',
          billingMode: 'subscription',
          origin: 'default',
          allowedRuntimeIds: [COST_RUNTIME_WILDCARD],
          revokedAt: null
        })
      }
      expect(tableColumns(upgraded.db, 'project_cost_authorizations')).toEqual([
        'project_id', 'status', 'billing_mode', 'allowed_runtimes_json', 'extra_spend_cap_usd', 'currency',
        'per_call_cap_usd', 'per_call_cap_evidence_ref', 'subscription_source', 'subscription_daily_call_limit',
        'authorization_id', 'origin', 'decided_at', 'revoked_at', 'note', 'updated_at'
      ])
      expect(tableColumns(upgraded.db, 'production_cost_reservations')).toContain('authorization_id')
      expect(tableColumns(upgraded.db, 'cost_entries')).toEqual(expect.arrayContaining(['authorization_id', 'cost_source']))
      expect(upgraded.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
      const foreignKeys = upgraded.db.prepare('PRAGMA foreign_key_list(project_cost_authorizations)').all() as Array<Record<string, unknown>>
      expect(foreignKeys.map((row) => [String(row.table), String(row.on_delete)])).toEqual([['projects', 'CASCADE']])
      expect(upgraded.db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get()).toMatchObject({ n: SCHEMA_VERSION })

      // 旧数据原样保留；数值零没有被改写
      expect(upgraded.getProject(zeroBudgetId)).toMatchObject({ budgetDailyUsd: 0, budgetMonthlyUsd: 0 })

      // 升级后新建的项目没有标记行，读取同样回落默认授权
      const fresh = upgraded.createProject({ name: '升级后新建', category: 'SaaS' })
      expect(upgraded.db.prepare('SELECT COUNT(*) AS n FROM project_cost_authorizations WHERE project_id = ?').get(fresh.id))
        .toMatchObject({ n: 0 })
      expect(getCostAuthorization(upgraded, fresh.id)).toMatchObject({ status: 'active', origin: 'default' })

      // 未知状态与计费方式被约束拒绝
      expect(() => upgraded.db.exec("UPDATE project_cost_authorizations SET billing_mode = 'whatever'"))
        .toThrow(/CHECK/)
      confirmCostAuthorization(upgraded, {
        projectId: legacyId, billingMode: 'free', allowedRuntimeIds: ['cli_codex'], extraSpendCapUsd: 0
      })
    } finally {
      upgraded.close()
    }

    expect(existsSync(dbPath + '.before-cost-authorization-v28.sqlite')).toBe(true)
    const backup = new DatabaseSync(dbPath + '.before-cost-authorization-v28.sqlite')
    try {
      expect(tableColumns(backup, 'project_cost_authorizations')).toEqual([])
      expect(backup.prepare('SELECT COUNT(*) AS n FROM projects').get()).toMatchObject({ n: 2 })
    } finally {
      backup.close()
    }

    // 删掉 v28 迁移记录后重跑：已确认的授权不被覆盖；另一个旧项目不重复打标记，
    // 还没有任何记录的项目（升级后新建的）这时才补上标记
    const rawAgain = new DatabaseSync(dbPath)
    let freshId = ''
    try {
      freshId = String((rawAgain.prepare("SELECT id FROM projects WHERE name = '升级后新建'").get() as { id: string }).id)
      rawAgain.prepare('DELETE FROM schema_migrations WHERE version = 28').run()
    } finally {
      rawAgain.close()
    }
    const reopened = new AdeStore(dbPath)
    try {
      expect(getCostAuthorization(reopened, legacyId)).toMatchObject({ status: 'active', origin: 'ceo', billingMode: 'free' })
      // 没做过决定的两个项目：迁移标记保留，读取回落默认授权
      expect(reopened.db.prepare('SELECT status, origin FROM project_cost_authorizations WHERE project_id = ?').get(zeroBudgetId))
        .toMatchObject({ status: 'unconfirmed', origin: 'migration' })
      expect(getCostAuthorization(reopened, zeroBudgetId)).toMatchObject({ status: 'active', origin: 'default' })
      expect(getCostAuthorization(reopened, freshId)).toMatchObject({ status: 'active', origin: 'default' })
      expect(reopened.db.prepare('SELECT COUNT(*) AS n FROM project_cost_authorizations').get()).toMatchObject({ n: 3 })
      expect(reopened.db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get()).toMatchObject({ n: SCHEMA_VERSION })
      expect(reopened.db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      reopened.close()
    }
  })
})
