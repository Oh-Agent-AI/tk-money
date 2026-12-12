import { useState, type FormEvent } from 'react'
import {
  Bot,
  ChevronDown,
  Clapperboard,
  FolderPlus,
  Globe,
  Layers,
  Loader2,
  Package,
  Plus,
  Radio,
  Settings,
  Target,
  X
} from 'lucide-react'
import type {
  AccountKind,
  AccountStage,
  AccountTrack,
  BotStatus,
  MarketRegion,
  Platform,
  SkuTier
} from '@shared/contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useBotStore } from '@renderer/store/useBotStore'
import { useOkrStore } from '@renderer/store/useOkrStore'
import { useNeedsYouItems } from '@renderer/lib/useNeedsYouItems'
import {
  objectiveScoreBadge,
  objectiveScoreFromOverview,
  verdictBadge
} from '@renderer/components/okr/okr-helpers'

const STAGE_META: Record<
  AccountStage,
  { label: string; badgeClass: string }
> = {
  setup: {
    label: '建号',
    badgeClass: 'bg-slate-800 text-slate-300 border-slate-700'
  },
  warmup: {
    label: '养号',
    badgeClass: 'bg-sky-500/15 text-sky-300 border-sky-500/30'
  },
  limited: {
    label: '受限/试点带货',
    badgeClass: 'bg-amber-500/15 text-amber-300 border-amber-500/30'
  },
  selling: {
    label: '带货期',
    badgeClass: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
  },
  scaling: {
    label: '放量期',
    badgeClass: 'bg-violet-500/15 text-violet-300 border-violet-500/30'
  },
  paused: {
    label: '已暂停',
    badgeClass: 'bg-rose-500/15 text-rose-300 border-rose-500/30'
  }
}

const STATUS_DOT: Record<AccountTrack['statusLight'], string> = {
  idle: 'bg-slate-500',
  running: 'bg-sky-400 shadow-[0_0_8px_rgba(56,189,248,0.8)] animate-pulse',
  needs_you: 'bg-amber-400 shadow-[0_0_8px_rgba(251,191,36,0.9)] animate-pulse',
  error: 'bg-rose-500 shadow-[0_0_8px_rgba(244,63,94,0.8)]',
  done: 'bg-emerald-400'
}

const TIER_BADGE: Record<SkuTier, string> = {
  S: 'bg-amber-500/20 text-amber-300 border-amber-500/40',
  A: 'bg-indigo-500/20 text-indigo-300 border-indigo-500/40',
  B: 'bg-slate-800 text-slate-300 border-slate-700'
}

const BOT_STATE_META: Record<
  BotStatus['state'],
  { label: string; dotClass: string }
> = {
  idle: {
    label: '空闲',
    dotClass: 'bg-slate-500'
  },
  planning: {
    label: '制定计划中',
    dotClass: 'bg-sky-400 shadow-[0_0_8px_rgba(56,189,248,0.8)] animate-pulse'
  },
  running: {
    label: '执行中',
    dotClass: 'bg-sky-400 shadow-[0_0_8px_rgba(56,189,248,0.8)] animate-pulse'
  },
  waiting: {
    label: '等你处理',
    dotClass: 'bg-amber-400 shadow-[0_0_8px_rgba(251,191,36,0.9)] animate-pulse'
  },
  paused: {
    label: '已暂停',
    dotClass: 'bg-rose-400'
  }
}

export function LeftSidebar() {
  const {
    projects,
    selectedProjectId,
    skus,
    assets,
    accounts,
    selectedAccountId,
    loading,
    selectProject,
    createProject,
    createAccount,
    createSku,
    selectAccount,
    setCenterView,
    setPrimaryView
  } = useAdeStore()

  const botStatus = useBotStore((s) => s.status)
  const botProfile = useBotStore((s) => s.profile)
  const okrOverview = useOkrStore((s) => s.overview)
  const needsYouItems = useNeedsYouItems()
  const needsYouCount = needsYouItems.length

  const selectedProject = projects.find((p) => p.id === selectedProjectId) ?? null

  // 侧栏入口行的目标与评分：评分结论取自后端复盘报告，不在前端另算
  const okrObjective = okrOverview?.objective ?? null
  const okrBadge = okrObjective
    ? (objectiveScoreBadge(objectiveScoreFromOverview(okrOverview)) ?? verdictBadge(null))
    : null

  // New project form state
  const [showNewProject, setShowNewProject] = useState(false)
  const [projName, setProjName] = useState('')
  const [projMarket, setProjMarket] = useState<MarketRegion>('US')
  const [projCategory, setProjCategory] = useState('')
  const [projDailyBudget, setProjDailyBudget] = useState('100')

  // New account form state
  const [showNewAccount, setShowNewAccount] = useState(false)
  const [accName, setAccName] = useState('')
  const [accPlatform, setAccPlatform] = useState<Platform>('tiktok')
  const [accKind, setAccKind] = useState<AccountKind>('tiktok_affiliate')
  const [accProxy, setAccProxy] = useState('')
  const [accStage, setAccStage] = useState<AccountStage>('warmup')

  // SKU 与素材 collapsible group state
  const [materialGroupOpen, setMaterialGroupOpen] = useState(false)
  const [showNewSku, setShowNewSku] = useState(false)
  const [skuCode, setSkuCode] = useState('')
  const [skuName, setSkuName] = useState('')
  const [skuTier, setSkuTier] = useState<SkuTier>('S')
  const [skuMarginPct, setSkuMarginPct] = useState('45')
  const [skuBudget, setSkuBudget] = useState('30')

  const handleCreateProject = async (e: FormEvent) => {
    e.preventDefault()
    if (!projName.trim() || !projCategory.trim()) return
    const daily = Number(projDailyBudget) || 50
    const created = await createProject({
      name: projName.trim(),
      market: projMarket,
      category: projCategory.trim(),
      budgetDailyUsd: daily,
      budgetMonthlyUsd: daily * 30
    })
    if (created) {
      setProjName('')
      setProjCategory('')
      setShowNewProject(false)
    }
  }

  const handlePlatformChange = (platform: Platform) => {
    setAccPlatform(platform)
    if (platform === 'youtube_shorts') {
      setAccKind('youtube_channel')
    } else if (accKind === 'youtube_channel') {
      setAccKind('tiktok_affiliate')
    }
  }

  const handleCreateAccount = async (e: FormEvent) => {
    e.preventDefault()
    if (!selectedProjectId || !accName.trim()) return
    const created = await createAccount({
      projectId: selectedProjectId,
      name: accName.trim(),
      platform: accPlatform,
      accountKind: accKind,
      proxyUrl: accProxy.trim() ? accProxy.trim() : null,
      stage: accStage
    })
    if (created) {
      setAccName('')
      setAccProxy('')
      setShowNewAccount(false)
    }
  }

  const handleCreateSku = async (e: FormEvent) => {
    e.preventDefault()
    if (!selectedProjectId || !skuCode.trim() || !skuName.trim()) return
    const marginVal = Math.max(0, Math.min(100, Number(skuMarginPct) || 40)) / 100
    const created = await createSku({
      projectId: selectedProjectId,
      code: skuCode.trim(),
      name: skuName.trim(),
      tier: skuTier,
      grossMarginRate: marginVal,
      budgetDailyUsd: Number(skuBudget) || 20
    })
    if (created) {
      setSkuCode('')
      setSkuName('')
      setShowNewSku(false)
    }
  }

  const openAccountInBrowser = (accountId: string) => {
    void selectAccount(accountId)
    setPrimaryView('browser')
  }

  const openSkuForm = () => {
    setMaterialGroupOpen(true)
    setShowNewSku(true)
  }

  const isEmptyProject =
    Boolean(selectedProject) && !loading && accounts.length === 0 && skus.length === 0

  const botMeta = botStatus ? BOT_STATE_META[botStatus.state] : null
  // 侧栏显示 Bot 的名字；介绍还没加载出来时回退到「项目 Bot」；悬停说明用一句话定位
  const botName = botProfile?.name?.trim() || '项目 Bot'
  const botTagline = botProfile?.tagline?.trim() || ''

  const openBotSettings = () => setPrimaryView('bot')

  return (
    <aside className="w-[280px] shrink-0 h-full flex flex-col bg-slate-950 border-r border-slate-800/80 select-none">
      {/* Project Selector */}
      <div className="p-3 border-b border-slate-800/80">
        <div className="flex items-center justify-between mb-2">
          <div className="flex items-center gap-1.5">
            <Layers className="w-3.5 h-3.5 text-indigo-400" />
            <span className="text-[11px] font-medium uppercase tracking-wider text-slate-400">
              当前项目
            </span>
            {selectedProject?.isDemo && (
              <span
                className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-500/20 text-amber-300 border border-amber-500/40"
                title="该项目及其初始任务、审批为内置示例数据，非真实线上运营结果"
              >
                示例
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={() => setShowNewProject((v) => !v)}
            className="text-xs text-indigo-400 hover:text-indigo-300 flex items-center gap-1 transition-colors cursor-pointer"
          >
            {showNewProject ? (
              <>
                <X className="w-3.5 h-3.5" />
                收起
              </>
            ) : (
              <>
                <FolderPlus className="w-3.5 h-3.5" />
                新建项目
              </>
            )}
          </button>
        </div>

        <div className="relative">
          <select
            aria-label="选择当前项目"
            value={selectedProjectId ?? ''}
            onChange={(e) => {
              if (e.target.value) void selectProject(e.target.value)
            }}
            className="w-full appearance-none bg-slate-900 border border-slate-800 hover:border-slate-700 rounded-lg px-3 py-2 pr-8 text-sm font-medium text-slate-100 focus:outline-none focus:border-indigo-500 transition-colors cursor-pointer"
          >
            {projects.length === 0 ? (
              <option value="">{loading ? '正在加载项目…' : '暂无项目，请先新建'}</option>
            ) : (
              projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.isDemo ? '[示例] ' : ''}
                  {p.name} ({p.market})
                </option>
              ))
            )}
          </select>
          <ChevronDown className="w-4 h-4 text-slate-400 pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2" />
        </div>

        {selectedProject && (
          <div className="mt-2 flex items-center justify-between gap-2 text-[11px] text-slate-400 px-0.5">
            <span className="truncate">
              {selectedProject.category} · 日预算 ${selectedProject.budgetDailyUsd}
            </span>
            <span className="font-mono text-slate-500 shrink-0">
              素材 {assets.length}
            </span>
          </div>
        )}

        {showNewProject && (
          <form
            onSubmit={handleCreateProject}
            className="mt-2.5 p-2.5 rounded-lg bg-slate-900/90 border border-slate-800 space-y-2"
          >
            <input
              type="text"
              placeholder="项目名称，如 美区家居带货"
              value={projName}
              onChange={(e) => setProjName(e.target.value)}
              required
              className="w-full bg-slate-950 border border-slate-800 rounded-md px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
            />
            <div className="grid grid-cols-2 gap-2">
              <select
                value={projMarket}
                onChange={(e) => setProjMarket(e.target.value as MarketRegion)}
                className="bg-slate-950 border border-slate-800 rounded-md px-2 py-1.5 text-xs text-slate-100 focus:outline-none focus:border-indigo-500"
              >
                <option value="US">美区 (US)</option>
                <option value="SEA">东南亚 (SEA)</option>
                <option value="OTHER">其他市场</option>
              </select>
              <input
                type="number"
                min={1}
                placeholder="日预算 $"
                value={projDailyBudget}
                onChange={(e) => setProjDailyBudget(e.target.value)}
                className="bg-slate-950 border border-slate-800 rounded-md px-2 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
              />
            </div>
            <input
              type="text"
              placeholder="核心类目，如 3C数码 / 美妆个护"
              value={projCategory}
              onChange={(e) => setProjCategory(e.target.value)}
              required
              className="w-full bg-slate-950 border border-slate-800 rounded-md px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
            />
            <button
              type="submit"
              className="w-full bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium py-1.5 rounded-md transition-colors cursor-pointer"
            >
              创建并切换
            </button>
          </form>
        )}
      </div>

      {/* Scrollable Body */}
      <div className="flex-1 overflow-y-auto px-3 py-3 space-y-5">
        {/* Empty Project Quick Onboarding Card */}
        {isEmptyProject && (
          <div className="rounded-xl bg-indigo-950/30 border border-indigo-500/30 p-3 space-y-2">
            <div className="text-xs font-semibold text-indigo-200">
              新项目准备清单
            </div>
            <p className="text-[11px] text-slate-400 leading-relaxed">
              先完善账号轨道、主推 SKU 并导入实拍素材，项目 Bot 即可开始拆解与执行。
            </p>
            <div className="grid grid-cols-1 gap-1.5 pt-0.5">
              <button
                type="button"
                onClick={() => setShowNewAccount(true)}
                className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700/80 text-xs text-slate-200 flex items-center gap-1.5 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5 text-emerald-400" />
                1. 添加账号轨道
              </button>
              <button
                type="button"
                onClick={openSkuForm}
                className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700/80 text-xs text-slate-200 flex items-center gap-1.5 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5 text-amber-400" />
                2. 添加核心 SKU
              </button>
              <button
                type="button"
                onClick={() => setPrimaryView('studio')}
                className="w-full px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700/80 text-xs text-slate-200 flex items-center gap-1.5 cursor-pointer"
              >
                <Clapperboard className="w-3.5 h-3.5 text-indigo-400" />
                3. 打开素材工坊导入实拍
              </button>
            </div>
          </div>
        )}

        {/* 项目 Bot Row */}
        <div
          role="button"
          tabIndex={0}
          onClick={() => setCenterView('chat')}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              setCenterView('chat')
            }
          }}
          className="w-full rounded-xl p-2.5 border bg-slate-900/45 border-slate-800/80 hover:bg-slate-900/80 hover:border-slate-700 transition-all cursor-pointer text-left focus:outline-none focus:ring-1 focus:ring-indigo-500"
          title={botTagline ? `${botName}：${botTagline}` : '与项目 Bot 对话'}
        >
          <div className="flex items-center justify-between gap-1.5">
            <div className="flex items-center gap-1.5 min-w-0">
              <span
                className={`w-2 h-2 rounded-full shrink-0 ${
                  botMeta ? botMeta.dotClass : 'bg-slate-700'
                }`}
                title={botMeta ? `Bot 状态: ${botMeta.label}` : 'Bot 状态暂未连接'}
              />
              <span className="text-xs font-semibold text-slate-100 flex items-center gap-1.5 min-w-0">
                <Bot className="w-3.5 h-3.5 text-indigo-400 shrink-0" />
                <span className="truncate">{botName}</span>
              </span>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              {botMeta && (
                <span className="text-[10px] font-medium px-1.5 py-0.5 rounded border bg-slate-800 text-slate-300 border-slate-700">
                  {botMeta.label}
                </span>
              )}
              {needsYouCount > 0 && (
                <span
                  className="px-1.5 py-0.2 rounded-full text-[10px] font-semibold font-mono leading-4 bg-amber-500/20 text-amber-300 border border-amber-500/40"
                  title={`${needsYouCount} 项待你处理`}
                >
                  {needsYouCount}
                </span>
              )}
              <button
                type="button"
                title="Bot 介绍与 Agent 配置"
                aria-label="打开 Bot 设置"
                onClick={(e) => {
                  e.stopPropagation()
                  openBotSettings()
                }}
                className="p-1 rounded-md text-slate-400 hover:text-indigo-300 hover:bg-indigo-500/15 transition-colors cursor-pointer shrink-0"
              >
                <Settings className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </div>

        {/* 目标与考核 Row：目标标题（截断）+ 得分结论徽标 */}
        <button
          type="button"
          onClick={() => setPrimaryView('okr')}
          className="w-full rounded-xl p-2.5 border bg-slate-900/45 border-slate-800/80 hover:bg-slate-900/80 hover:border-slate-700 transition-all cursor-pointer text-left focus:outline-none focus:ring-1 focus:ring-indigo-500"
          title="查看本周期目标、关键结果评分与复盘"
        >
          <div className="flex items-center justify-between gap-1.5">
            <div className="flex items-center gap-1.5 min-w-0">
              <Target className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
              <span className="text-xs font-semibold text-slate-100 shrink-0">
                目标与考核
              </span>
              <span className="text-[11px] text-slate-400 truncate min-w-0 flex-1">
                {okrObjective ? okrObjective.title : '未设定目标'}
              </span>
            </div>
            {okrBadge && (
              <span
                className={`text-[10px] font-medium px-1.5 py-0.5 rounded border shrink-0 ${okrBadge.className}`}
                title="O 评分结论（来自最近一次复盘）"
              >
                {okrBadge.label}
              </span>
            )}
          </div>
        </button>

        {/* Account Tracks Section */}
        <section>
          <div className="flex items-center justify-between mb-2">
            <div className="flex items-center gap-1.5">
              <Radio className="w-3.5 h-3.5 text-emerald-400" />
              <h2 className="text-xs font-semibold text-slate-200 tracking-wide">
                账号轨道
              </h2>
              <span className="text-[11px] text-slate-500 font-mono">
                {accounts.length}
              </span>
            </div>
            {selectedProjectId && (
              <button
                type="button"
                onClick={() => setShowNewAccount((v) => !v)}
                className="text-xs text-slate-400 hover:text-indigo-300 flex items-center gap-0.5 transition-colors cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                添加账号
              </button>
            )}
          </div>

          {showNewAccount && selectedProjectId && (
            <form
              onSubmit={handleCreateAccount}
              className="mb-3 p-2.5 rounded-lg bg-slate-900/90 border border-slate-800 space-y-2"
            >
              <input
                type="text"
                placeholder="账号昵称，如 @us_home_01"
                value={accName}
                onChange={(e) => setAccName(e.target.value)}
                required
                className="w-full bg-slate-950 border border-slate-800 rounded-md px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
              />
              <div className="grid grid-cols-2 gap-1.5">
                <select
                  value={accPlatform}
                  onChange={(e) => handlePlatformChange(e.target.value as Platform)}
                  className="bg-slate-950 border border-slate-800 rounded-md px-2 py-1.5 text-xs text-slate-100 focus:outline-none focus:border-indigo-500"
                >
                  <option value="tiktok">TikTok</option>
                  <option value="youtube_shorts">YT Shorts</option>
                </select>
                <select
                  value={accStage}
                  onChange={(e) => setAccStage(e.target.value as AccountStage)}
                  className="bg-slate-950 border border-slate-800 rounded-md px-2 py-1.5 text-xs text-slate-100 focus:outline-none focus:border-indigo-500"
                >
                  <option value="setup">建号 (setup)</option>
                  <option value="warmup">养号 (warmup)</option>
                  <option value="limited">受限/试点带货 (limited)</option>
                  <option value="selling">带货期 (selling)</option>
                  <option value="scaling">放量期 (scaling)</option>
                  <option value="paused">已暂停 (paused)</option>
                </select>
              </div>
              <select
                value={accKind}
                onChange={(e) => setAccKind(e.target.value as AccountKind)}
                className="w-full bg-slate-950 border border-slate-800 rounded-md px-2 py-1.5 text-xs text-slate-100 focus:outline-none focus:border-indigo-500"
              >
                {accPlatform === 'tiktok' ? (
                  <>
                    <option value="tiktok_affiliate">TikTok 达人带货号</option>
                    <option value="tiktok_official">TikTok 官方店号</option>
                    <option value="tiktok_marketing">TikTok 营销矩阵号</option>
                  </>
                ) : (
                  <option value="youtube_channel">YouTube Shorts 频道</option>
                )}
              </select>
              <input
                type="text"
                placeholder="独立代理（可选）如 socks5://127.0.0.1:7890"
                value={accProxy}
                onChange={(e) => setAccProxy(e.target.value)}
                className="w-full bg-slate-950 border border-slate-800 rounded-md px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500 font-mono"
              />
              <div className="flex gap-1.5">
                <button
                  type="submit"
                  className="flex-1 bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium py-1.5 rounded-md transition-colors cursor-pointer"
                >
                  保存账号
                </button>
                <button
                  type="button"
                  onClick={() => setShowNewAccount(false)}
                  className="px-2.5 bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs rounded-md transition-colors cursor-pointer"
                >
                  取消
                </button>
              </div>
            </form>
          )}

          {loading && accounts.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-800 p-4 text-center">
              <p className="text-xs text-slate-500 flex items-center justify-center gap-1.5">
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                正在加载项目…
              </p>
            </div>
          ) : accounts.length === 0 ? (
            <div className="rounded-xl border border-dashed border-slate-800 p-4 text-center space-y-2">
              <p className="text-xs text-slate-500">
                暂无账号轨道，创建独立隔离沙盒后即可开始执行
              </p>
              {selectedProjectId && (
                <button
                  type="button"
                  onClick={() => setShowNewAccount(true)}
                  className="px-2.5 py-1 rounded-md bg-slate-900 hover:bg-slate-800 border border-slate-700 text-xs text-indigo-300 cursor-pointer"
                >
                  + 添加第一个账号
                </button>
              )}
            </div>
          ) : (
            <div className="space-y-2">
              {accounts.map((acc) => {
                const selected = acc.id === selectedAccountId
                const stageMeta = STAGE_META[acc.stage]
                const progressPct =
                  acc.objectiveTarget > 0
                    ? Math.min(
                        100,
                        Math.round((acc.objectiveCurrent / acc.objectiveTarget) * 100)
                      )
                    : 0

                return (
                  <div
                    key={acc.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => openAccountInBrowser(acc.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        openAccountInBrowser(acc.id)
                      }
                    }}
                    className={`w-full text-left rounded-xl p-2.5 border transition-all cursor-pointer focus:outline-none focus:ring-1 focus:ring-indigo-500 ${
                      selected
                        ? 'bg-slate-900 border-indigo-500/70 shadow-[0_0_0_1px_rgba(99,102,241,0.25)]'
                        : 'bg-slate-900/45 border-slate-800/80 hover:bg-slate-900/80 hover:border-slate-700'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1.5 mb-1.5">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span
                          className={`w-2 h-2 rounded-full shrink-0 ${STATUS_DOT[acc.statusLight]}`}
                          title={`状态: ${acc.statusLight}`}
                        />
                        <span className="text-xs font-semibold text-slate-100 truncate">
                          {acc.name}
                        </span>
                        <span
                          className={`text-[10px] font-medium px-1.5 py-0.5 rounded border shrink-0 ${stageMeta.badgeClass}`}
                        >
                          {stageMeta.label}
                        </span>
                      </div>
                      <button
                        type="button"
                        title="在账号浏览器中打开此账号"
                        aria-label={`在账号浏览器中打开 ${acc.name}`}
                        onClick={(e) => {
                          e.stopPropagation()
                          openAccountInBrowser(acc.id)
                        }}
                        className="p-1 rounded-md text-slate-400 hover:text-indigo-300 hover:bg-indigo-500/15 transition-colors cursor-pointer shrink-0"
                      >
                        <Globe className="w-3.5 h-3.5" />
                      </button>
                    </div>

                    {/* One-line objective with progress */}
                    <div>
                      <div className="flex items-center justify-between text-[11px] mb-1">
                        <span className="text-slate-400 truncate pr-2">
                          {acc.objectiveTitle}
                        </span>
                        <span className="text-slate-300 font-mono shrink-0">
                          {acc.objectiveCurrent}/{acc.objectiveTarget} {acc.objectiveUnit}
                        </span>
                      </div>
                      <div className="h-1.5 w-full rounded-full bg-slate-800 overflow-hidden">
                        <div
                          className={`h-full rounded-full transition-all ${
                            selected ? 'bg-indigo-400' : 'bg-emerald-500/80'
                          }`}
                          style={{ width: `${progressPct}%` }}
                        />
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </section>

        {/* SKU 与素材 Collapsible Group */}
        <section className="rounded-xl border border-slate-800/80 bg-slate-900/30">
          <button
            type="button"
            onClick={() => setMaterialGroupOpen((v) => !v)}
            aria-expanded={materialGroupOpen}
            className="w-full flex items-center justify-between gap-1.5 px-2.5 py-2 text-left cursor-pointer hover:bg-slate-900/60 rounded-xl transition-colors"
          >
            <div className="flex items-center gap-1.5">
              <Package className="w-3.5 h-3.5 text-amber-400" />
              <h2 className="text-xs font-semibold text-slate-200 tracking-wide">
                SKU 与素材
              </h2>
              <span className="text-[11px] text-slate-500 font-mono">
                {skus.length} · {assets.length}
              </span>
            </div>
            <ChevronDown
              className={`w-4 h-4 text-slate-400 shrink-0 transition-transform ${
                materialGroupOpen ? 'rotate-180' : ''
              }`}
            />
          </button>

          {materialGroupOpen && (
            <div className="px-2.5 pb-2.5 space-y-3 border-t border-slate-800/80 pt-2.5">
              {/* SKU Pool */}
              <div>
                <div className="flex items-center justify-between mb-2">
                  <span className="text-[11px] font-medium text-slate-400">
                    SKU 选品池
                  </span>
                  {selectedProjectId && (
                    <button
                      type="button"
                      onClick={() => setShowNewSku((v) => !v)}
                      className="text-xs text-slate-400 hover:text-indigo-300 flex items-center gap-0.5 transition-colors cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      添加 SKU
                    </button>
                  )}
                </div>

                {showNewSku && selectedProjectId && (
                  <form
                    onSubmit={handleCreateSku}
                    className="mb-3 p-2.5 rounded-lg bg-slate-900/90 border border-slate-800 space-y-2"
                  >
                    <div className="grid grid-cols-2 gap-1.5">
                      <input
                        type="text"
                        placeholder="编码 如 SKU-01"
                        value={skuCode}
                        onChange={(e) => setSkuCode(e.target.value)}
                        required
                        className="bg-slate-950 border border-slate-800 rounded-md px-2 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500 font-mono"
                      />
                      <select
                        value={skuTier}
                        onChange={(e) => setSkuTier(e.target.value as SkuTier)}
                        className="bg-slate-950 border border-slate-800 rounded-md px-2 py-1.5 text-xs text-slate-100 focus:outline-none focus:border-indigo-500"
                      >
                        <option value="S">S 级主推</option>
                        <option value="A">A 级潜力</option>
                        <option value="B">B 级测款</option>
                      </select>
                    </div>
                    <input
                      type="text"
                      placeholder="商品名称，如 磁吸感应夜灯"
                      value={skuName}
                      onChange={(e) => setSkuName(e.target.value)}
                      required
                      className="w-full bg-slate-950 border border-slate-800 rounded-md px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
                    />
                    <div className="grid grid-cols-2 gap-1.5">
                      <input
                        type="number"
                        min={1}
                        max={99}
                        placeholder="毛利率 %"
                        value={skuMarginPct}
                        onChange={(e) => setSkuMarginPct(e.target.value)}
                        className="bg-slate-950 border border-slate-800 rounded-md px-2 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
                      />
                      <input
                        type="number"
                        min={1}
                        placeholder="日预算 $"
                        value={skuBudget}
                        onChange={(e) => setSkuBudget(e.target.value)}
                        className="bg-slate-950 border border-slate-800 rounded-md px-2 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-indigo-500"
                      />
                    </div>
                    <div className="flex gap-1.5">
                      <button
                        type="submit"
                        className="flex-1 bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium py-1.5 rounded-md transition-colors cursor-pointer"
                      >
                        加入选品池
                      </button>
                      <button
                        type="button"
                        onClick={() => setShowNewSku(false)}
                        className="px-2.5 bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs rounded-md transition-colors cursor-pointer"
                      >
                        取消
                      </button>
                    </div>
                  </form>
                )}

                {skus.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-slate-800 p-3 text-center space-y-2">
                    <p className="text-[11px] text-slate-500">
                      暂无 SKU，添加核心爆款以便 Bot 匹配卖点
                    </p>
                    {selectedProjectId && (
                      <button
                        type="button"
                        onClick={() => setShowNewSku(true)}
                        className="px-2.5 py-1 rounded-md bg-slate-900 hover:bg-slate-800 border border-slate-700 text-xs text-amber-300 cursor-pointer"
                      >
                        + 添加 SKU
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    {skus.map((sku) => (
                      <div
                        key={sku.id}
                        className="rounded-lg px-2.5 py-2 bg-slate-900/45 border border-slate-800/70 flex items-center justify-between gap-2"
                      >
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span
                              className={`text-[10px] font-bold px-1.5 py-0.2 rounded border ${TIER_BADGE[sku.tier]}`}
                            >
                              {sku.tier}
                            </span>
                            <span className="text-xs font-medium text-slate-200 truncate">
                              {sku.name}
                            </span>
                          </div>
                          <div className="text-[11px] text-slate-500 font-mono mt-0.5">
                            {sku.code} · 日预算 ${sku.budgetDailyUsd}
                          </div>
                        </div>
                        <div className="text-right shrink-0">
                          <div className="text-xs font-semibold text-emerald-400 flex items-center gap-0.5 justify-end">
                            {Math.round(sku.grossMarginRate * 100)}%
                          </div>
                          <div className="text-[10px] text-slate-500">毛利率</div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Materials Entry */}
              <div className="rounded-lg border border-dashed border-slate-800 p-2.5 flex items-center justify-between gap-2 bg-slate-900/30">
                <div className="text-[11px] text-slate-400">
                  {assets.length > 0
                    ? `已导入 ${assets.length} 个素材，可在素材工坊管理`
                    : '尚未导入工厂实拍素材'}
                </div>
                <button
                  type="button"
                  onClick={() => setPrimaryView('studio')}
                  className="px-2 py-1 rounded-md bg-indigo-500/15 hover:bg-indigo-500/25 border border-indigo-500/30 text-[11px] text-indigo-300 shrink-0 cursor-pointer"
                >
                  导入素材
                </button>
              </div>
            </div>
          )}
        </section>
      </div>
    </aside>
  )
}
