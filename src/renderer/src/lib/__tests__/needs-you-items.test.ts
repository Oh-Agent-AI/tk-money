import { describe, expect, it } from 'vitest'
import type {
  AccountTrack,
  Approval,
  ExecutorCapability,
  Sku,
  Task,
  WorkbenchSummary
} from '@shared/contracts'
import {
  NEEDS_YOU_KIND_LABEL,
  buildNeedsYouItems,
  groupNeedsYouItems,
  type NeedsYouItemsInput,
  type NeedsYouStoreActions
} from '../needs-you-items'

interface RecordedCall {
  fn: keyof NeedsYouStoreActions
  args: unknown[]
}

function makeActions(calls: RecordedCall[]): NeedsYouStoreActions {
  return {
    resolveApproval: async (...args) => {
      calls.push({ fn: 'resolveApproval', args })
    },
    selectTask: (...args) => {
      calls.push({ fn: 'selectTask', args })
    },
    runTaskExecutor: async (...args) => {
      calls.push({ fn: 'runTaskExecutor', args })
    },
    reviewTask: async (...args) => {
      calls.push({ fn: 'reviewTask', args })
    },
    setPrimaryView: (...args) => {
      calls.push({ fn: 'setPrimaryView', args })
    }
  }
}

let seq = 0

function makeApproval(overrides: Partial<Approval> = {}): Approval {
  seq += 1
  return {
    id: `appr-${seq}`,
    projectId: 'proj-1',
    accountTrackId: null,
    taskId: null,
    artifactId: null,
    copyHash: null,
    kind: 'publish_confirm',
    title: '发布审批',
    detail: '成片已通过合规审片，等待人工确认发布。',
    screenshotPath: null,
    payloadJson: '{}',
    status: 'pending',
    decisionNote: null,
    invalidatedReason: null,
    createdAt: '2026-12-12T08:00:00.000Z',
    resolvedAt: null,
    ...overrides
  }
}

function makeTask(overrides: Partial<Task> = {}): Task {
  seq += 1
  return {
    id: `task-${seq}`,
    projectId: 'proj-1',
    accountTrackId: null,
    skuId: null,
    benchmarkId: null,
    parentTaskId: null,
    sprintId: null,
    addedInSprint: false,
    taskType: 'content',
    title: '剪辑猫咪捏捏乐短片',
    deliverable: '一条 30 秒成片',
    description: '',
    assignee: 'creative-1',
    priority: 'P1',
    blockedReason: null,
    acceptanceCriteria: [],
    reviewFeedback: null,
    publishCopy: null,
    targetArtifactId: null,
    agentRole: 'creative',
    skills: [],
    status: 'needs_you',
    stepCursor: null,
    estimatedCostUsd: 0.2,
    actualCostUsd: 0,
    retryCount: 0,
    outputSummary: null,
    errorMessage: null,
    isDemo: false,
    startedAt: null,
    completedAt: null,
    createdAt: '2026-12-12T07:00:00.000Z',
    updatedAt: '2026-12-12T09:00:00.000Z',
    ...overrides,
    execution: overrides.execution ?? null,
    executionContractError: overrides.executionContractError ?? null
  }
}

function makeAccount(overrides: Partial<AccountTrack> = {}): AccountTrack {
  seq += 1
  return {
    id: `acct-${seq}`,
    projectId: 'proj-1',
    name: '主账号 A',
    platform: 'tiktok',
    accountKind: 'tiktok_official',
    partitionId: 'p-1',
    proxyUrl: null,
    stage: 'selling',
    objectiveTitle: '涨粉',
    objectiveTarget: 10000,
    objectiveCurrent: 5200,
    objectiveUnit: 'followers',
    dailyPublishLimit: 3,
    minPublishIntervalMin: 120,
    dailyBudgetUsd: 20,
    capabilities: {
      canBrowse: true,
      canPublish: true,
      canAttachProduct: true,
      canAutoPublish: false,
      canSpendAds: false
    },
    statusLight: 'idle',
    landingUrlOverride: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-12T00:00:00.000Z',
    ...overrides
  }
}

function makeSku(overrides: Partial<Sku> = {}): Sku {
  seq += 1
  return {
    id: `sku-${seq}`,
    projectId: 'proj-1',
    code: 'NNL-001',
    name: '猫咪捏捏乐',
    category: 'pet-toy',
    tier: 'S',
    grossMarginRate: 0.4,
    sellingPoints: [],
    budgetDailyUsd: 10,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-12T00:00:00.000Z',
    ...overrides
  }
}

function makeCapability(
  overrides: Partial<ExecutorCapability> = {}
): ExecutorCapability {
  seq += 1
  return {
    agentRole: 'creative',
    supported: true,
    supportsPause: false,
    supportsCancel: true,
    supportsRetry: true,
    summary: '',
    ...overrides
  }
}

function makeWorkbench(
  overrides: Partial<
    Pick<
      WorkbenchSummary,
      'pendingApprovals' | 'blockedTasks' | 'failedTasks' | 'reviewTasks'
    >
  > = {}
): WorkbenchSummary {
  const pendingApprovals = overrides.pendingApprovals ?? []
  const blockedTasks = overrides.blockedTasks ?? []
  const failedTasks = overrides.failedTasks ?? []
  const reviewTasks = overrides.reviewTasks ?? []
  return {
    projectId: 'proj-1',
    pendingApprovals,
    blockedTasks,
    failedTasks,
    reviewTasks,
    totalActionCount:
      pendingApprovals.length +
      blockedTasks.length +
      failedTasks.length +
      reviewTasks.length
  }
}

function makeInput(
  workbench: WorkbenchSummary | null,
  options: {
    accounts?: AccountTrack[]
    skus?: Sku[]
    executorCapabilities?: ExecutorCapability[]
    calls?: RecordedCall[]
  } = {}
): NeedsYouItemsInput {
  return {
    workbench,
    accounts: options.accounts ?? [],
    skus: options.skus ?? [],
    executorCapabilities: options.executorCapabilities ?? [],
    runningTaskIds: {},
    actions: makeActions(options.calls ?? [])
  }
}

describe('buildNeedsYouItems: bucket mapping', () => {
  it('maps the four workbench buckets to the four item kinds', () => {
    const input = makeInput(
      makeWorkbench({
        pendingApprovals: [makeApproval()],
        blockedTasks: [makeTask()],
        failedTasks: [makeTask({ status: 'failed' })],
        reviewTasks: [makeTask({ status: 'review' })]
      })
    )
    const items = buildNeedsYouItems(input)

    expect(items.map((i) => i.kind)).toEqual([
      'approval',
      'blocked',
      'failed',
      'review'
    ])
    expect(items.map((i) => NEEDS_YOU_KIND_LABEL[i.kind])).toEqual([
      '待审批',
      '阻塞 · 需补素材',
      '执行失败',
      '待验收'
    ])
    expect(items.every((i) => i.keyResultImpact === null)).toBe(true)
  })

  it('resolves account and SKU labels from the raw lists', () => {
    const acct = makeAccount({ id: 'acct-main', name: '主账号 A' })
    const sku = makeSku({ id: 'sku-nnl', code: 'NNL-001' })
    const task = makeTask({
      accountTrackId: 'acct-main',
      skuId: 'sku-nnl',
      status: 'review'
    })
    const approval = makeApproval({ accountTrackId: 'acct-main' })

    const items = buildNeedsYouItems(
      makeInput(
        makeWorkbench({
          pendingApprovals: [approval],
          reviewTasks: [task]
        }),
        { accounts: [acct], skus: [sku] }
      )
    )

    expect(items).toHaveLength(2)
    expect(items[0].accountLabel).toBe('主账号 A')
    expect(items[0].skuLabel).toBeNull()
    expect(items[1].accountLabel).toBe('主账号 A')
    expect(items[1].skuLabel).toBe('NNL-001')
    expect(items[1].taskId).toBe(task.id)
  })

  it('returns no items when workbench is null or all buckets are empty', () => {
    expect(buildNeedsYouItems(makeInput(null))).toEqual([])
    expect(buildNeedsYouItems(makeInput(makeWorkbench()))).toEqual([])
  })

  it('summarizes each kind from its own source field', () => {
    const approval = makeApproval({ detail: '预算超限 ¥30，等待放行。' })
    const blocked = makeTask({
      status: 'running',
      blockedReason: '缺少实拍素材：鞋底特写槽位未绑定'
    })
    const failed = makeTask({
      status: 'failed',
      errorMessage: 'CLI 执行器返回非零退出码'
    })
    const review = makeTask({
      status: 'review',
      outputSummary: '已产出成片 v3，完播率预估 42%'
    })

    const items = buildNeedsYouItems(
      makeInput(
        makeWorkbench({
          pendingApprovals: [approval],
          blockedTasks: [blocked],
          failedTasks: [failed],
          reviewTasks: [review]
        })
      )
    )

    expect(items[0].summary).toBe('预算超限 ¥30，等待放行。')
    expect(items[1].summary).toBe('缺少实拍素材：鞋底特写槽位未绑定')
    expect(items[2].summary).toBe('CLI 执行器返回非零退出码')
    expect(items[3].summary).toBe('已产出成片 v3，完播率预估 42%')
  })
})

describe('buildNeedsYouItems: urgency', () => {
  it('marks captcha / 2FA approvals urgent and other approvals normal', () => {
    const items = buildNeedsYouItems(
      makeInput(
        makeWorkbench({
          pendingApprovals: [
            makeApproval({ id: 'a-cap', kind: 'captcha_or_2fa' }),
            makeApproval({ id: 'a-pub', kind: 'publish_confirm' })
          ]
        })
      )
    )
    expect(items.map((i) => [i.id, i.urgency])).toEqual([
      ['approval:a-cap', 'urgent'],
      ['approval:a-pub', 'normal']
    ])
  })

  it('marks P0 task items urgent regardless of kind', () => {
    const items = buildNeedsYouItems(
      makeInput(
        makeWorkbench({
          blockedTasks: [makeTask({ priority: 'P0' })],
          failedTasks: [
            makeTask({ priority: 'P0', status: 'failed', retryCount: 0 })
          ],
          reviewTasks: [makeTask({ priority: 'P0', status: 'review' })]
        })
      )
    )
    expect(items.every((i) => i.urgency === 'urgent')).toBe(true)
  })

  it('marks a failed task urgent only when it already retried and failed again', () => {
    const items = buildNeedsYouItems(
      makeInput(
        makeWorkbench({
          failedTasks: [
            makeTask({ id: 't-retried', status: 'failed', retryCount: 2 }),
            makeTask({ id: 't-fresh', status: 'failed', retryCount: 0 })
          ]
        })
      )
    )
    expect(
      Object.fromEntries(items.map((i) => [i.id, i.urgency] as const))
    ).toEqual({
      'failed:t-retried': 'urgent',
      'failed:t-fresh': 'normal'
    })
  })
})

describe('buildNeedsYouItems: waiting on human vs external', () => {
  it('distinguishes needs_you tasks from tasks only carrying a blocked reason', () => {
    const items = buildNeedsYouItems(
      makeInput(
        makeWorkbench({
          blockedTasks: [
            makeTask({ id: 't-human', status: 'needs_you', blockedReason: null }),
            makeTask({
              id: 't-external',
              status: 'running',
              blockedReason: '等待实拍素材回传'
            })
          ]
        })
      )
    )
    expect(items.map((i) => [i.id, i.waitingOn])).toEqual([
      ['blocked:t-human', 'human'],
      ['blocked:t-external', 'external']
    ])
  })

  it('falls back to a default summary when blocked reason is blank', () => {
    const items = buildNeedsYouItems(
      makeInput(
        makeWorkbench({
          blockedTasks: [makeTask({ blockedReason: '  ' })]
        })
      )
    )
    expect(items[0].summary).toBe('任务被标记为等待人工处理')
  })
})

describe('groupNeedsYouItems', () => {
  it('splits into urgent and normal groups, newest first inside each', () => {
    const items = buildNeedsYouItems(
      makeInput(
        makeWorkbench({
          pendingApprovals: [
            makeApproval({
              kind: 'publish_confirm',
              createdAt: '2026-12-12T08:00:00.000Z'
            }),
            makeApproval({
              kind: 'captcha_or_2fa',
              createdAt: '2026-12-12T06:00:00.000Z'
            })
          ],
          reviewTasks: [
            makeTask({
              status: 'review',
              updatedAt: '2026-12-12T10:00:00.000Z'
            }),
            makeTask({
              status: 'review',
              updatedAt: '2026-12-12T11:00:00.000Z'
            })
          ]
        })
      )
    )
    const { urgent, normal } = groupNeedsYouItems(items)

    expect(urgent.map((i) => i.createdAt)).toEqual([
      '2026-12-12T06:00:00.000Z'
    ])
    expect(normal.map((i) => i.createdAt)).toEqual([
      '2026-12-12T11:00:00.000Z',
      '2026-12-12T10:00:00.000Z',
      '2026-12-12T08:00:00.000Z'
    ])
    expect(urgent.length + normal.length).toBe(items.length)
  })
})

describe('buildNeedsYouItems: actions', () => {
  it('approval approve / reject route the note into resolveApproval', async () => {
    const calls: RecordedCall[] = []
    const items = buildNeedsYouItems(
      makeInput(
        makeWorkbench({ pendingApprovals: [makeApproval({ id: 'a-1' })] }),
        { calls }
      )
    )
    const [approve, reject, ...rest] = items[0].actions

    expect(approve).toMatchObject({
      label: '批准放行',
      variant: 'primary',
      recommended: true
    })
    expect(reject).toMatchObject({
      label: '驳回',
      variant: 'danger',
      recommended: false
    })

    await approve.act('同意发布')
    await reject.act('素材需重剪')
    expect(calls).toEqual([
      { fn: 'resolveApproval', args: ['a-1', 'approved', '同意发布'] },
      { fn: 'resolveApproval', args: ['a-1', 'rejected', '素材需重剪'] }
    ])

    const linkAction = rest[0]
    expect(linkAction).toBeUndefined()
  })

  it('adds a related-task action only when the approval has a taskId', () => {
    const calls: RecordedCall[] = []
    const items = buildNeedsYouItems(
      makeInput(
        makeWorkbench({
          pendingApprovals: [
            makeApproval({ id: 'a-t', taskId: 'task-9' }),
            makeApproval({ id: 'a-nt', taskId: null })
          ]
        }),
        { calls }
      )
    )
    const withTask = items[0].actions.find((a) => a.label === '查看关联任务')
    expect(withTask).toBeDefined()
    void withTask!.act()
    expect(calls).toEqual([{ fn: 'selectTask', args: ['task-9'] }])
    expect(
      items[1].actions.find((a) => a.label === '查看关联任务')
    ).toBeUndefined()
  })

  it('offers 去素材工坊 only for footage-related blocked reasons', async () => {
    const calls: RecordedCall[] = []
    const items = buildNeedsYouItems(
      makeInput(
        makeWorkbench({
          blockedTasks: [
            makeTask({ id: 't-footage', blockedReason: '缺少实拍素材' }),
            makeTask({ id: 't-other', blockedReason: '等待外部数据回传' })
          ]
        }),
        { calls }
      )
    )
    const open = items[0].actions.find((a) => a.label === '打开处理')
    expect(items[0].actions.map((a) => a.label)).toEqual([
      '去素材工坊',
      '打开处理'
    ])
    expect(open?.recommended).toBe(true)
    void open!.act()
    expect(calls[0]).toEqual({ fn: 'selectTask', args: ['t-footage'] })

    await items[0].actions[0].act()
    expect(calls[1]).toEqual({ fn: 'setPrimaryView', args: ['studio'] })

    expect(items[1].actions.map((a) => a.label)).toEqual(['打开处理'])
  })

  it('recommends 重试执行 only when the executor capability supports retry', async () => {
    const calls: RecordedCall[] = []
    const items = buildNeedsYouItems(
      makeInput(
        makeWorkbench({
          failedTasks: [
            makeTask({ id: 't-retryable', agentRole: 'creative' }),
            makeTask({ id: 't-manual', agentRole: 'coordinator' })
          ]
        }),
        {
          calls,
          executorCapabilities: [
            makeCapability({ agentRole: 'creative', supportsRetry: true })
          ]
        }
      )
    )
    const retryable = items.find((i) => i.taskId === 't-retryable')!
    expect(retryable.actions.map((a) => [a.label, a.recommended])).toEqual([
      ['重试执行', true],
      ['查看与重试', false]
    ])
    await retryable.actions[0].act()
    expect(calls).toEqual([
      {
        fn: 'runTaskExecutor',
        args: ['t-retryable', { triggeredBy: 'workbench_retry' }]
      }
    ])

    const manual = items.find((i) => i.taskId === 't-manual')!
    expect(manual.actions.map((a) => [a.label, a.variant])).toEqual([
      ['查看与重试', 'primary']
    ])
    expect(manual.actions[0].recommended).toBe(true)
  })

  it('review approve / reject route feedback through reviewTask', async () => {
    const calls: RecordedCall[] = []
    const items = buildNeedsYouItems(
      makeInput(
        makeWorkbench({
          reviewTasks: [makeTask({ id: 't-review', status: 'review', targetArtifactId: 'artifact-camp-v2' })]
        }),
        { calls }
      )
    )
    const [approve, reject, open] = items[0].actions

    expect(approve).toMatchObject({
      label: '验收通过',
      variant: 'primary',
      recommended: true
    })
    expect(reject).toMatchObject({ label: '退回', variant: 'danger' })

    await approve.act('画质与卖点均达标')
    await approve.act()
    await reject.act('第 3 秒出现竞品 logo，退回重剪')
    void open.act()
    // V1.5-02 AT43：验收通过带上列表项显示的候选版本，返工换了候选时宿主拒绝旧审批签收新产物
    expect(calls).toEqual([
      {
        fn: 'reviewTask',
        args: [
          {
            taskId: 't-review',
            decision: 'approve',
            feedback: '画质与卖点均达标',
            actor: 'user',
            candidateArtifactId: 'artifact-camp-v2'
          }
        ]
      },
      {
        fn: 'reviewTask',
        args: [
          { taskId: 't-review', decision: 'approve', actor: 'user', candidateArtifactId: 'artifact-camp-v2' }
        ]
      },
      {
        fn: 'reviewTask',
        args: [
          {
            taskId: 't-review',
            decision: 'reject',
            feedback: '第 3 秒出现竞品 logo，退回重剪',
            actor: 'user',
            candidateArtifactId: 'artifact-camp-v2'
          }
        ]
      },
      { fn: 'selectTask', args: ['t-review'] }
    ])
  })

  it('carries artifact references without inventing KR data', () => {
    const items = buildNeedsYouItems(
      makeInput(
        makeWorkbench({
          pendingApprovals: [
            makeApproval({
              artifactId: 'asset-gen-1',
              screenshotPath: 'D:/shots/a.png'
            })
          ],
          reviewTasks: [
            makeTask({ status: 'review', targetArtifactId: 'asset-gen-2' })
          ]
        })
      )
    )
    expect(items[0].artifactId).toBe('asset-gen-1')
    expect(items[0].screenshotPath).toBe('D:/shots/a.png')
    expect(items[1].artifactId).toBe('asset-gen-2')
    expect(items[1].screenshotPath).toBeNull()
    expect(items.every((i) => i.keyResultImpact === null)).toBe(true)
  })
})
