import { useEffect, useState, type FormEvent } from 'react'
import { FolderPlus, Package, Radio, X } from 'lucide-react'
import type {
  AccountKind,
  AccountStage,
  BusinessDomain,
  BusinessGoal,
  MarketRegion,
  Platform,
  ProjectPurpose,
  SkuTier
} from '@shared/contracts'
import {
  ACCOUNT_KIND_LABEL,
  getPlatformProfile,
  listOpenedPlatforms
} from '@shared/platform-registry'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useGlobalPortfolioStore } from '@renderer/store/useGlobalPortfolioStore'
import { useUiShellStore, type CreateModalKind } from '@renderer/store/useUiShellStore'
import { useRuntimeSetupStore } from '@renderer/store/useRuntimeSetupStore'

const MODAL_META: Record<
  Exclude<CreateModalKind, null>,
  { title: string; subtitle: string; icon: typeof FolderPlus }
> = {
  project: {
    title: '新建项目空间',
    subtitle: '一个项目对应一个账号。推广项目可以不填 SKU。',
    icon: FolderPlus
  },
  account: {
    title: '添加账号轨道',
    subtitle: '为当前项目创建独立浏览器分区与代理隔离账号',
    icon: Radio
  },
  sku: {
    title: '添加主推 SKU',
    subtitle: '记录商品编码、毛利率与日预算，便于 Agent 匹配卖点',
    icon: Package
  }
}

const INPUT_CLASS =
  'w-full bg-input border border-border focus:border-border-hover rounded-lg px-3 py-2 text-xs text-foreground placeholder:text-fg-muted focus:outline-none transition-colors'

const LABEL_CLASS = 'block text-[11px] font-medium text-fg-subtle mb-1'

/**
 * Unified modal for creating a Project, AccountTrack, or Sku.
 * Driven by `useUiShellStore.activeCreateModal`.
 */
export function CreateEntityModal() {
  const activeCreateModal = useUiShellStore((s) => s.activeCreateModal)
  const openCreateModal = useUiShellStore((s) => s.openCreateModal)

  const selectedProjectId = useAdeStore((s) => s.selectedProjectId)
  const projects = useAdeStore((s) => s.projects)
  const accounts = useAdeStore((s) => s.accounts)
  const createProject = useAdeStore((s) => s.createProject)
  const createAccount = useAdeStore((s) => s.createAccount)
  const createSku = useAdeStore((s) => s.createSku)

  const selectedProject =
    projects.find((p) => p.id === selectedProjectId) ?? null

  const [submitting, setSubmitting] = useState(false)

  // Project form state
  const [projName, setProjName] = useState('')
  const [projMarket, setProjMarket] = useState<MarketRegion>('US')
  const [projCategory, setProjCategory] = useState('')
  const [projDailyBudget, setProjDailyBudget] = useState('100')
  // 可选的项目目录（spec §9.1）：不填用应用数据目录下的默认位置
  const [projDir, setProjDir] = useState('')
  const [projDirError, setProjDirError] = useState<string | null>(null)
  const [projDomain, setProjDomain] = useState<BusinessDomain>('ecommerce')
  const [projGoal, setProjGoal] = useState<BusinessGoal | ''>('')
  const [projPurpose, setProjPurpose] = useState<ProjectPurpose>('commerce')
  const [projSingleAccount, setProjSingleAccount] = useState(true)
  const [firstAccountName, setFirstAccountName] = useState('')
  const [firstAccountPlatform, setFirstAccountPlatform] = useState<Platform>('tiktok')
  const [firstAccountKind, setFirstAccountKind] = useState<AccountKind>('tiktok_affiliate')
  const [firstAccountLanding, setFirstAccountLanding] = useState('')

  // Account form state
  const [accName, setAccName] = useState('')
  const [accPlatform, setAccPlatform] = useState<Platform>('tiktok')
  const [accKind, setAccKind] = useState<AccountKind>('tiktok_affiliate')
  const [accLanding, setAccLanding] = useState('')
  const [accError, setAccError] = useState<string | null>(null)
  const [accProxy, setAccProxy] = useState('')
  const [accStage, setAccStage] = useState<AccountStage>('warmup')

  // SKU form state
  const [skuCode, setSkuCode] = useState('')
  const [skuName, setSkuName] = useState('')
  const [skuTier, setSkuTier] = useState<SkuTier>('S')
  const [skuMarginPct, setSkuMarginPct] = useState('45')
  const [skuBudget, setSkuBudget] = useState('30')

  useEffect(() => {
    if (!activeCreateModal) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        openCreateModal(null)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [activeCreateModal, openCreateModal])

  // 每次打开项目表单都重置目录草稿与上次的失败原因
  useEffect(() => {
    if (activeCreateModal === 'project') {
      setProjDir('')
      setProjDirError(null)
    }
  }, [activeCreateModal])

  if (!activeCreateModal) return null

  const meta = MODAL_META[activeCreateModal]
  const HeaderIcon = meta.icon

  const handleClose = () => {
    if (!submitting) {
      openCreateModal(null)
    }
  }

  /** 「选择」打开系统的目录选择框，取返回的第一个路径 */
  const handlePickProjectDir = async () => {
    const picked = await window.ade.dialog.pickFiles({ directory: true, title: '选择项目目录' })
    if (picked && picked.length > 0) {
      setProjDir(picked[0])
    }
  }

  const handleCreateProject = async (e: FormEvent) => {
    e.preventDefault()
    if (!projName.trim() || !projCategory.trim() || submitting) return
    const daily = Number(projDailyBudget) || 50
    setSubmitting(true)
    setProjDirError(null)
    try {
      const opened = listOpenedPlatforms()
      const firstProfile = getPlatformProfile(firstAccountPlatform) ?? opened[0]
      const created = await createProject({
        name: projName.trim(),
        market: projMarket,
        category: projCategory.trim(),
        budgetDailyUsd: daily,
        budgetMonthlyUsd: daily * 30,
        // 不填就用默认位置（spec §9.1）；目录不可写等原因在这里显示，对话框不关
        projectDir: projDir.trim() ? projDir.trim() : undefined,
        singleAccount: projSingleAccount,
        businessProfile: {
          domain: projDomain,
          goal: projGoal === '' ? null : projGoal,
          purpose: projPurpose,
          skillIds: [],
          knowledgeRefs: []
        },
        initialAccount:
          projSingleAccount && firstAccountName.trim() && firstProfile
            ? {
                name: firstAccountName.trim(),
                platform: firstProfile.id,
                accountKind: firstProfile.accountKinds.includes(firstAccountKind)
                  ? firstAccountKind
                  : firstProfile.accountKinds[0],
                landingUrlOverride: firstAccountLanding.trim() || null,
                stage: 'setup'
              }
            : undefined
      })
      if (created) {
        await useRuntimeSetupStore.getState().startOnboarding(created.id, {
          kind: 'project_team',
          projectId: created.id
        })
        setProjName('')
        setProjCategory('')
        setProjMarket('US')
        setProjDailyBudget('100')
        setProjDir('')
        setProjDomain('ecommerce')
        setProjGoal('')
        setProjPurpose('commerce')
        setProjSingleAccount(true)
        setFirstAccountName('')
        setFirstAccountPlatform('tiktok')
        setFirstAccountKind('tiktok_affiliate')
        setFirstAccountLanding('')
        openCreateModal(null)
      } else {
        // createProject 失败时把原因记进了全局 error，取来显示在本表单里（剥掉 IPC 的包装层，同其他面板）
        const raw = useAdeStore.getState().error ?? '创建项目失败'
        setProjDirError(raw.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, ''))
      }
    } finally {
      setSubmitting(false)
    }
  }

  const handlePlatformChange = (platform: Platform) => {
    setAccPlatform(platform)
    const kinds = getPlatformProfile(platform)?.accountKinds ?? []
    if (!kinds.includes(accKind) && kinds[0]) {
      setAccKind(kinds[0])
    }
  }

  const handleFirstPlatformChange = (platform: Platform) => {
    setFirstAccountPlatform(platform)
    const kinds = getPlatformProfile(platform)?.accountKinds ?? []
    if (!kinds.includes(firstAccountKind) && kinds[0]) {
      setFirstAccountKind(kinds[0])
    }
  }

  const handleDomainChange = (domain: BusinessDomain) => {
    setProjDomain(domain)
    setProjPurpose(domain === 'ecommerce' ? 'commerce' : 'promotion')
  }

  const handleCreateAccount = async (e: FormEvent) => {
    e.preventDefault()
    if (!selectedProjectId || !accName.trim() || submitting) return
    setSubmitting(true)
    setAccError(null)
    try {
      const created = await createAccount({
        projectId: selectedProjectId,
        name: accName.trim(),
        platform: accPlatform,
        accountKind: accKind,
        proxyUrl: accProxy.trim() ? accProxy.trim() : null,
        stage: accStage,
        landingUrlOverride: accLanding.trim() || null
      })
      if (created) {
        setAccName('')
        setAccProxy('')
        setAccPlatform('tiktok')
        setAccKind('tiktok_affiliate')
        setAccStage('warmup')
        setAccLanding('')
        setAccError(null)
        if (selectedProject) {
          void useGlobalPortfolioStore.getState().refreshProject(selectedProject)
        }
        openCreateModal(null)
      } else {
        const raw = useAdeStore.getState().error ?? '添加账号失败'
        setAccError(raw.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, ''))
      }
    } finally {
      setSubmitting(false)
    }
  }

  const handleCreateSku = async (e: FormEvent) => {
    e.preventDefault()
    if (!selectedProjectId || !skuCode.trim() || !skuName.trim() || submitting) return
    const marginVal = Math.max(0, Math.min(100, Number(skuMarginPct) || 40)) / 100
    setSubmitting(true)
    try {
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
        setSkuTier('S')
        setSkuMarginPct('45')
        setSkuBudget('30')
        if (selectedProject) {
          void useGlobalPortfolioStore.getState().refreshProject(selectedProject)
        }
        openCreateModal(null)
      }
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      onClick={handleClose}
      className="fixed inset-0 z-50 bg-black/50 backdrop-blur-[2px] flex items-center justify-center p-4"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={meta.title}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md max-h-[85vh] overflow-y-auto rounded-2xl bg-popover border border-border shadow-2xl"
      >
        {/* Header */}
        <div className="px-5 py-4 border-b border-border flex items-start justify-between gap-3">
          <div className="flex items-start gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-surface border border-border flex items-center justify-center shrink-0 text-foreground">
              <HeaderIcon className="w-4 h-4" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-foreground">{meta.title}</h2>
              <p className="text-[11px] text-fg-muted mt-0.5 leading-relaxed">
                {meta.subtitle}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={handleClose}
            aria-label="关闭弹窗"
            className="p-1 rounded-md text-fg-subtle hover:text-foreground hover:bg-hover transition-colors cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5">
          {activeCreateModal === 'project' ? (
            <form onSubmit={(e) => void handleCreateProject(e)} className="space-y-3">
              <div>
                <label className={LABEL_CLASS}>项目名称</label>
                <input
                  type="text"
                  placeholder="项目名称，如 美区家居带货"
                  value={projName}
                  onChange={(e) => setProjName(e.target.value)}
                  required
                  autoFocus
                  className={INPUT_CLASS}
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className={LABEL_CLASS}>目标市场</label>
                  <select
                    value={projMarket}
                    onChange={(e) => setProjMarket(e.target.value as MarketRegion)}
                    className={INPUT_CLASS}
                  >
                    <option value="US">美区 (US)</option>
                    <option value="SEA">东南亚 (SEA)</option>
                    <option value="OTHER">其他市场</option>
                  </select>
                </div>
                <div>
                  <label className={LABEL_CLASS}>日预算 (USD)</label>
                  <input
                    type="number"
                    min={1}
                    placeholder="日预算 $"
                    value={projDailyBudget}
                    onChange={(e) => setProjDailyBudget(e.target.value)}
                    className={INPUT_CLASS}
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className={LABEL_CLASS}>经营领域</label>
                  <select
                    value={projDomain}
                    onChange={(e) => handleDomainChange(e.target.value as BusinessDomain)}
                    className={INPUT_CLASS}
                  >
                    <option value="ecommerce">电商</option>
                    <option value="saas_growth">产品推广</option>
                    <option value="creator">内容创作</option>
                    <option value="website_monetization">站点变现（仅配置）</option>
                  </select>
                </div>
                <div>
                  <label className={LABEL_CLASS}>经营目标</label>
                  <select
                    value={projGoal}
                    onChange={(e) => setProjGoal(e.target.value as BusinessGoal | '')}
                    className={INPUT_CLASS}
                  >
                    <option value="">待确认</option>
                    <option value="awareness">认知</option>
                    <option value="traffic">流量</option>
                    <option value="conversion">转化</option>
                    <option value="revenue">收入</option>
                  </select>
                </div>
              </div>
              <p className="text-[10px] text-fg-muted leading-relaxed">
                目标留空时，KR 只会请你确认，不会填入 GMV 或涨粉数字。站点变现和广告花费这次不自动执行。
              </p>

              <div>
                <label className={LABEL_CLASS}>使用分类</label>
                <select
                  value={projPurpose}
                  onChange={(e) => setProjPurpose(e.target.value as ProjectPurpose)}
                  className={INPUT_CLASS}
                >
                  <option value="commerce">带货经营</option>
                  <option value="promotion">内容推广</option>
                </select>
                <p className="text-[10px] text-fg-muted mt-1 leading-relaxed">
                  分类只作标记。计划和 KR 按领域与目标决定，推广项目可以不填 SKU。
                </p>
              </div>

              <div>
                <label className={LABEL_CLASS}>核心类目或推广对象</label>
                <input
                  type="text"
                  placeholder="例如你要推广的产品、栏目或类目"
                  value={projCategory}
                  onChange={(e) => setProjCategory(e.target.value)}
                  required
                  className={INPUT_CLASS}
                />
              </div>

              {/* 项目目录（可选，spec §9.1）：填路径或点「选择」，不填用默认位置 */}
              <div>
                <label className={LABEL_CLASS}>项目目录（可选）</label>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    data-testid="create-project-directory-input"
                    placeholder="项目目录的完整路径"
                    value={projDir}
                    onChange={(e) => setProjDir(e.target.value)}
                    className={`${INPUT_CLASS} font-mono`}
                  />
                  <button
                    type="button"
                    data-testid="create-project-directory-pick"
                    onClick={() => void handlePickProjectDir()}
                    className="px-3 py-2 rounded-lg bg-surface hover:bg-surface-hover border border-border text-xs font-medium text-foreground transition-colors cursor-pointer shrink-0"
                  >
                    选择
                  </button>
                </div>
                <p className="text-[10px] text-fg-muted mt-1.5 leading-relaxed">
                  不填就用应用数据目录下的默认位置
                </p>
                <p className="text-[10px] text-fg-muted leading-relaxed">
                  Agent 会话会在这个目录里工作。如果目录里已经有其他文件，tk-money
                  只会在里面新增 MEMORY.md 和 assets/
                </p>
                {projDirError && (
                  <p className="text-[11px] text-danger-fg mt-1.5 break-words">{projDirError}</p>
                )}
              </div>

              <label className="flex items-start gap-2 text-[11px] text-fg-subtle leading-relaxed">
                <input
                  type="checkbox"
                  checked={projSingleAccount}
                  onChange={(e) => setProjSingleAccount(e.target.checked)}
                  className="mt-0.5"
                />
                <span>一个项目只放一个账号。已有的多账号项目不受影响。</span>
              </label>

              {projSingleAccount && (
                <div className="space-y-3 rounded-lg border border-border bg-surface px-3 py-3">
                  <p className="text-[11px] font-medium text-foreground">第一个账号（可选）</p>
                  <div>
                    <label className={LABEL_CLASS}>账号名称</label>
                    <input
                      type="text"
                      placeholder="账号名称"
                      value={firstAccountName}
                      onChange={(e) => setFirstAccountName(e.target.value)}
                      className={INPUT_CLASS}
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className={LABEL_CLASS}>平台</label>
                      <select
                        value={firstAccountPlatform}
                        onChange={(e) => handleFirstPlatformChange(e.target.value as Platform)}
                        className={INPUT_CLASS}
                      >
                        {listOpenedPlatforms().map((profile) => (
                          <option key={profile.id} value={profile.id}>
                            {profile.label}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className={LABEL_CLASS}>账号类型</label>
                      <select
                        value={firstAccountKind}
                        onChange={(e) => setFirstAccountKind(e.target.value as AccountKind)}
                        className={INPUT_CLASS}
                      >
                        {(getPlatformProfile(firstAccountPlatform)?.accountKinds ?? []).map((kind) => (
                          <option key={kind} value={kind}>
                            {ACCOUNT_KIND_LABEL[kind]}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                  <div>
                    <label className={LABEL_CLASS}>落地页（可选）</label>
                    <input
                      type="text"
                      placeholder="留空表示还没有核对过的默认地址"
                      value={firstAccountLanding}
                      onChange={(e) => setFirstAccountLanding(e.target.value)}
                      className={`${INPUT_CLASS} font-mono`}
                    />
                  </div>
                </div>
              )}

              <div className="pt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={handleClose}
                  className="px-3.5 py-2 rounded-lg bg-surface hover:bg-surface-hover border border-border text-xs font-medium text-foreground transition-colors cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="px-4 py-2 rounded-lg bg-primary text-primary-fg hover:opacity-90 disabled:opacity-50 text-xs font-semibold transition-opacity cursor-pointer"
                >
                  {submitting ? '正在创建...' : '创建并切换'}
                </button>
              </div>
            </form>
          ) : !selectedProjectId ? (
            <div className="space-y-4 text-center py-4">
              <p className="text-xs text-fg-subtle">
                当前未选择项目，请先新建或选择一个项目后再添加。
              </p>
              <div className="flex items-center justify-center gap-2">
                <button
                  type="button"
                  onClick={() => openCreateModal('project')}
                  className="px-3.5 py-2 rounded-lg bg-primary text-primary-fg text-xs font-semibold cursor-pointer"
                >
                  去新建项目
                </button>
                <button
                  type="button"
                  onClick={handleClose}
                  className="px-3.5 py-2 rounded-lg bg-surface border border-border text-xs text-foreground cursor-pointer"
                >
                  关闭
                </button>
              </div>
            </div>
          ) : activeCreateModal === 'account' ? (
            <form onSubmit={(e) => void handleCreateAccount(e)} className="space-y-3">
              {selectedProject?.singleAccount &&
                accounts.some((account) => account.projectId === selectedProject.id) && (
                  <p className="text-[11px] text-warning-fg leading-relaxed">
                    这个项目已经有一个账号。一个项目对应一个账号，请另建项目。
                  </p>
                )}
              {selectedProject && (
                <div className="px-2.5 py-1.5 rounded-lg bg-surface border border-border text-[11px] text-fg-subtle">
                  所属项目：<span className="font-medium text-foreground">{selectedProject.name}</span>
                </div>
              )}

              <div>
                <label className={LABEL_CLASS}>账号昵称</label>
                <input
                  type="text"
                  placeholder="账号昵称，如 @us_home_01"
                  value={accName}
                  onChange={(e) => setAccName(e.target.value)}
                  required
                  autoFocus
                  className={INPUT_CLASS}
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className={LABEL_CLASS}>平台</label>
                  <select
                    value={accPlatform}
                    onChange={(e) => handlePlatformChange(e.target.value as Platform)}
                    className={INPUT_CLASS}
                  >
                    {listOpenedPlatforms().map((profile) => (
                      <option key={profile.id} value={profile.id}>
                        {profile.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className={LABEL_CLASS}>当前阶段</label>
                  <select
                    value={accStage}
                    onChange={(e) => setAccStage(e.target.value as AccountStage)}
                    className={INPUT_CLASS}
                  >
                    <option value="setup">建号 (setup)</option>
                    <option value="warmup">养号 (warmup)</option>
                    <option value="limited">受限/试点带货 (limited)</option>
                    <option value="selling">带货期 (selling)</option>
                    <option value="scaling">放量期 (scaling)</option>
                    <option value="paused">已暂停 (paused)</option>
                  </select>
                </div>
              </div>

              <div>
                <label className={LABEL_CLASS}>账号类型</label>
                <select
                  value={accKind}
                  onChange={(e) => setAccKind(e.target.value as AccountKind)}
                  className={INPUT_CLASS}
                >
                  {(getPlatformProfile(accPlatform)?.accountKinds ?? []).map((kind) => (
                    <option key={kind} value={kind}>
                      {ACCOUNT_KIND_LABEL[kind]}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className={LABEL_CLASS}>落地页（可选）</label>
                <input
                  type="text"
                  placeholder="留空表示还没有核对过的默认地址"
                  value={accLanding}
                  onChange={(e) => setAccLanding(e.target.value)}
                  className={`${INPUT_CLASS} font-mono`}
                />
              </div>

              <div>
                <label className={LABEL_CLASS}>独立代理（可选）</label>
                <input
                  type="text"
                  placeholder="独立代理（可选）如 socks5://127.0.0.1:7890"
                  value={accProxy}
                  onChange={(e) => setAccProxy(e.target.value)}
                  className={`${INPUT_CLASS} font-mono`}
                />
              </div>

              {accError && <p className="text-[11px] text-danger-fg break-words">{accError}</p>}

              <div className="pt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={handleClose}
                  className="px-3.5 py-2 rounded-lg bg-surface hover:bg-surface-hover border border-border text-xs font-medium text-foreground transition-colors cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={
                    submitting ||
                    Boolean(
                      selectedProject?.singleAccount &&
                        accounts.some((account) => account.projectId === selectedProject.id)
                    )
                  }
                  className="px-4 py-2 rounded-lg bg-primary text-primary-fg hover:opacity-90 disabled:opacity-50 text-xs font-semibold transition-opacity cursor-pointer"
                >
                  {submitting ? '保存中...' : '保存账号'}
                </button>
              </div>
            </form>
          ) : (
            <form onSubmit={(e) => void handleCreateSku(e)} className="space-y-3">
              {selectedProject && (
                <div className="px-2.5 py-1.5 rounded-lg bg-surface border border-border text-[11px] text-fg-subtle">
                  所属项目：<span className="font-medium text-foreground">{selectedProject.name}</span>
                  {!selectedProject.businessProfileLegacy &&
                  selectedProject.businessProfile.domain !== 'ecommerce' ? (
                    <span className="block mt-1 text-fg-muted">这个推广项目可以不添加 SKU。</span>
                  ) : null}
                </div>
              )}

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className={LABEL_CLASS}>SKU 编码</label>
                  <input
                    type="text"
                    placeholder="编码 如 SKU-01"
                    value={skuCode}
                    onChange={(e) => setSkuCode(e.target.value)}
                    required
                    autoFocus
                    className={`${INPUT_CLASS} font-mono`}
                  />
                </div>
                <div>
                  <label className={LABEL_CLASS}>选品分级</label>
                  <select
                    value={skuTier}
                    onChange={(e) => setSkuTier(e.target.value as SkuTier)}
                    className={INPUT_CLASS}
                  >
                    <option value="S">S 级主推</option>
                    <option value="A">A 级潜力</option>
                    <option value="B">B 级测款</option>
                  </select>
                </div>
              </div>

              <div>
                <label className={LABEL_CLASS}>商品名称</label>
                <input
                  type="text"
                  placeholder="商品名称，如 磁吸感应夜灯"
                  value={skuName}
                  onChange={(e) => setSkuName(e.target.value)}
                  required
                  className={INPUT_CLASS}
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className={LABEL_CLASS}>毛利率 (%)</label>
                  <input
                    type="number"
                    min={1}
                    max={99}
                    placeholder="毛利率 %"
                    value={skuMarginPct}
                    onChange={(e) => setSkuMarginPct(e.target.value)}
                    className={INPUT_CLASS}
                  />
                </div>
                <div>
                  <label className={LABEL_CLASS}>日预算 (USD)</label>
                  <input
                    type="number"
                    min={1}
                    placeholder="日预算 $"
                    value={skuBudget}
                    onChange={(e) => setSkuBudget(e.target.value)}
                    className={INPUT_CLASS}
                  />
                </div>
              </div>

              <div className="pt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={handleClose}
                  className="px-3.5 py-2 rounded-lg bg-surface hover:bg-surface-hover border border-border text-xs font-medium text-foreground transition-colors cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="px-4 py-2 rounded-lg bg-primary text-primary-fg hover:opacity-90 disabled:opacity-50 text-xs font-semibold transition-opacity cursor-pointer"
                >
                  {submitting ? '添加中...' : '加入选品池'}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  )
}
