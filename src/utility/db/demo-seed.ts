import type { Project } from '../../shared/contracts'
import { computeCopyHash, todayUtcPrefix, type SqlRow } from './store-shared'
import { KNOWN_DEMO_PROJECT_NAME } from './schema'
import type { AdeStore } from './store'

function addDaysUtcDate(baseDate: string, days: number): string {
  const dt = new Date(`${baseDate}T00:00:00.000Z`)
  dt.setUTCDate(dt.getUTCDate() + days)
  return dt.toISOString().slice(0, 10)
}

// ==================== Demo Seed ====================

export function seedDemoProjectIfEmpty(store: AdeStore): Project | null {
  const countRow = store.db.prepare('SELECT COUNT(*) AS cnt FROM projects').get() as SqlRow
  if (Number(countRow.cnt) > 0) {
    return null
  }

  const project = store.createProject({
    name: KNOWN_DEMO_PROJECT_NAME,
    market: 'SEA',
    category: '玩具 / 解压潮玩',
    budgetDailyUsd: 80,
    budgetMonthlyUsd: 2000,
    isDemo: true
  })

  const skuS = store.createSku({
    projectId: project.id,
    code: 'TOY-SQ-001',
    name: '慢回弹猫咪捏捏乐礼盒装',
    category: '解压玩具',
    tier: 'S',
    grossMarginRate: 0.58,
    sellingPoints: ['食品级硅胶手感', '3秒慢回弹解压音效', '办公室送礼礼盒装'],
    budgetDailyUsd: 35
  })

  store.createSku({
    projectId: project.id,
    code: 'TOY-MG-002',
    name: '磁力金属推牌指尖解压玩具',
    category: '解压玩具',
    tier: 'A',
    grossMarginRate: 0.46,
    sellingPoints: ['CNC 铝合金机械清脆声', '单手盲操 EDC 随身件'],
    budgetDailyUsd: 25
  })

  store.createSku({
    projectId: project.id,
    code: 'TOY-SL-003',
    name: '夜光透明水果史莱姆套装',
    category: '解压玩具',
    tier: 'B',
    grossMarginRate: 0.32,
    sellingPoints: ['不粘手配方', '夜光视觉对比'],
    budgetDailyUsd: 10
  })

  const tkAccount = store.createAccountTrack({
    projectId: project.id,
    name: 'TK-SEA-解压测评01',
    platform: 'tiktok',
    accountKind: 'tiktok_marketing',
    stage: 'selling',
    objectiveTitle: '7 天测出 3 条完播 > 30% 的挂车片',
    objectiveTarget: 3,
    objectiveUnit: '条',
    dailyPublishLimit: 3,
    minPublishIntervalMin: 180,
    dailyBudgetUsd: 35
  })

  const ytAccount = store.createAccountTrack({
    projectId: project.id,
    name: 'YT-Shorts-FidgetLab',
    platform: 'youtube_shorts',
    accountKind: 'youtube_channel',
    stage: 'warmup',
    objectiveTitle: '14 天冷启动冲 1,000 订阅（不挂车）',
    objectiveTarget: 1000,
    objectiveUnit: '订阅',
    dailyPublishLimit: 2,
    minPublishIntervalMin: 240,
    dailyBudgetUsd: 15
  })

  // Set realistic initial progress on demo accounts
  store.db
    .prepare('UPDATE account_tracks SET objective_current = ?, status_light = ? WHERE id = ?')
    .run(1, 'needs_you', tkAccount.id)
  store.db
    .prepare('UPDATE account_tracks SET objective_current = ?, status_light = ? WHERE id = ?')
    .run(240, 'running', ytAccount.id)

  const demoPublishCopy = '【示例】慢回弹猫咪捏捏乐礼盒装 3 秒回弹实测 #解压玩具 #TikTokShop'

  const task1 = store.createTask({
    projectId: project.id,
    accountTrackId: tkAccount.id,
    skuId: skuS.id,
    taskType: 'content',
    title: 'TOY-SQ-001 慢回弹猫咪捏捏乐 3 变体快复刻 + 剪映草稿',
    deliverable: '3 条猫咪捏捏乐挂车变体成片 + 剪映可编辑草稿',
    description:
      '按 Fast Clone 蓝图锁骨架换血肉，强制绑定工厂实拍捏压特写槽位，导出 3 个不同前 3 秒钩子变体及剪映可编辑草稿。',
    assignee: '内容运营（示例）',
    priority: 'P0',
    blockedReason: '等待人工确认挂车发布（示例）',
    acceptanceCriteria: [
      '已绑定工厂实拍捏压特写片段',
      '已勾选 AI 内容披露标签',
      '前 3 秒钩子画质清晰可播放'
    ],
    publishCopy: demoPublishCopy,
    agentRole: 'creative',
    skills: [
      'platform-tiktok',
      'category-toy',
      'stage-conversion',
      'replication-fast-clone',
      'export-jianying-draft'
    ],
    estimatedCostUsd: 1.8,
    isDemo: true
  })
  store.updateTaskStatus(
    task1.id,
    'needs_you',
    '已生成 3 条变体成片与剪映草稿，Compliance 双层门控通过，等待人工确认挂车发布。'
  )

  const task2 = store.createTask({
    projectId: project.id,
    accountTrackId: ytAccount.id,
    skuId: null,
    taskType: 'content',
    title: 'YT Shorts 泛兴趣解压 ASMR 养号短片（禁止挂车）',
    deliverable: '1 条 ASMR 解压养号短片（不挂车）',
    description: '面向成人解压人群的 ASMR 声音合集短片，勾选非儿童向与 AI 内容披露，冲刺 1,000 订阅。',
    assignee: 'Creative Agent（示例）',
    priority: 'P1',
    acceptanceCriteria: ['不附带任何商品挂车链接', '已勾选非儿童向与 AI 披露'],
    agentRole: 'creative',
    skills: ['platform-youtube-shorts', 'category-toy', 'stage-warmup'],
    estimatedCostUsd: 0.6,
    isDemo: true
  })
  store.updateTaskStatus(task2.id, 'running', '正在合成第 2 组 ASMR 音轨与分镜。')

  // Seed 1 active 7-day Sprint containing the demo tasks
  const startDate = todayUtcPrefix()
  const endDate = addDaysUtcDate(startDate, 6)
  store.createSprint({
    projectId: project.id,
    name: 'W1 东南亚解压玩具首批测品',
    goal: '交付首批猫咪捏捏乐挂车测品短片并推进 YT 养号首周发布',
    startDate,
    endDate,
    taskIds: [task1.id, task2.id]
  })

  store.createApproval({
    projectId: project.id,
    accountTrackId: tkAccount.id,
    taskId: task1.id,
    copyHash: computeCopyHash(demoPublishCopy),
    kind: 'publish_confirm',
    title: '待确认发布：TOY-SQ-001 猫咪捏捏乐挂车片 #1',
    detail:
      'Compliance 规则初筛与 VLM 终审已通过（实物外观一致、AI 披露已勾选、非重复画面）。请确认在 TK-SEA-解压测评01 挂车发布。',
    payloadJson: JSON.stringify({
      skuCode: skuS.code,
      variant: 'hook_v1_office_stress',
      attachProduct: true,
      aiDisclosure: true,
      isDemo: true
    })
  })

  store.recordActivity({
    projectId: project.id,
    accountTrackId: tkAccount.id,
    taskId: task1.id,
    actor: 'system',
    action: 'project.seed_demo',
    eventType: 'project_seed_demo',
    decision: 'allowed',
    reason: '初始化 2026 Q4 东南亚解压玩具出海示例项目'
  })

  return store.getProject(project.id)!
}
