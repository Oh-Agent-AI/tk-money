import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  ArrowRight,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cpu,
  Loader2,
  Play,
  RefreshCw,
  Save,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Wrench
} from 'lucide-react'
import type {
  AgentRole,
  AuditLog,
  RuntimeInfo,
  RuntimeProviderId,
  ToolRiskLevel,
  ToolSpec
} from '@shared/contracts'
import { platformDisplayLabel } from '@shared/platform-registry'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { runtimeRealRunBadge, runtimeSourceBadge } from './chat/agent-switcher-helpers'
import { AgentSessionSettingsSection } from './settings/AgentSessionSettingsSection'
import { BrowserDiagnostics } from './settings/BrowserDiagnostics'

const BINDABLE_ROLES: { role: AgentRole; hint: string }[] = [
  { role: 'coordinator', hint: '总控规划、目标拆解与任务计划预览' },
  { role: 'research', hint: '爆款视频拆解、钩子分析与分镜蓝图' },
  { role: 'creative', hint: '分镜编导、槽位替换与双导出编排' },
  { role: 'compliance', hint: '平台规则、防同质与 AI 披露预检' }
]

const RUNTIME_CATEGORY_LABEL: Record<RuntimeInfo['category'], string> = {
  brain: '推理 CLI',
  media: '媒体 CLI',
  builtin: '内置兜底'
}

const AUTH_STATUS_BADGE: Record<
  RuntimeInfo['authStatus'],
  { label: string; className: string }
> = {
  ready: {
    label: '鉴权就绪',
    className: 'bg-success-surface text-success-fg border-success-fg/30'
  },
  missing_auth: {
    label: '缺少鉴权',
    className: 'bg-warning-surface text-warning-fg border-warning-fg/30'
  },
  unknown: {
    label: '鉴权未知',
    className: 'bg-surface text-fg-subtle border-border'
  }
}

const RUNTIME_FALLBACK_LABEL: Record<RuntimeProviderId, string> = {
  cli_agy: 'Antigravity agy',
  cli_codex: 'Codex CLI',
  cli_claude: 'Claude Code',
  cli_gemini: 'Gemini CLI',
  cli_dsh: 'DeepSeek Harness',
  cli_mcode: 'MiniMax Code',
  cli_zcode: 'ZCode CLI',
  cli_mmx: 'MiniMax mmx',
  local_builtin: '内置本地引擎'
}

interface RoleBindingDraft {
  runtimeId: RuntimeProviderId
  modelOverride: string
  enableAiMediaGen: boolean
}

const RISK_BADGE: Record<ToolRiskLevel, { label: string; className: string }> = {
  read: { label: '只读', className: 'bg-surface text-fg-subtle border-border' },
  write: { label: '写入', className: 'bg-info-surface text-info-fg border-info-fg/30' },
  publish: { label: '发布', className: 'bg-warning-surface text-warning-fg border-warning-fg/30' },
  spend: { label: '花费', className: 'bg-danger-surface text-danger-fg border-danger-fg/30' }
}

/** 工具登记表的实现状态徽标：没有标 status 的（如测试里临时定义的）按「未实现（仅规划）」处理 */
function toolStatusBadge(tool: ToolSpec): { label: string; className: string; title: string } {
  if (tool.status === 'implemented') {
    return {
      label: '已实现',
      className: 'bg-success-surface text-success-fg border-success-fg/30',
      title: '执行器代码真的会调用这个工具。'
    }
  }
  return {
    label: '未实现（仅规划）',
    className: 'bg-surface text-fg-subtle border-border',
    title: '这条工具目前只有名字和描述，没有任何执行器代码会调用它，不要当作可用能力。'
  }
}

/** 已实现工具排在前面，组内保持登记顺序（稳定排序） */
function sortToolsImplementedFirst(tools: ToolSpec[]): ToolSpec[] {
  return [...tools].sort((a, b) => {
    const aImplemented = a.status === 'implemented' ? 0 : 1
    const bImplemented = b.status === 'implemented' ? 0 : 1
    return aImplemented - bImplemented
  })
}

const AUDIT_BADGE: Record<AuditLog['decision'], { label: string; className: string }> = {
  allowed: {
    label: '放行',
    className: 'bg-success-surface text-success-fg border-success-fg/30'
  },
  blocked: {
    label: '拦截',
    className: 'bg-danger-surface text-danger-fg border-danger-fg/30'
  },
  needs_you: {
    label: '需审批',
    className: 'bg-warning-surface text-warning-fg border-warning-fg/30'
  }
}

const ROLE_DISPLAY: Record<AgentRole, string> = {
  coordinator: '总控 Coordinator',
  research: '爆款拆解 Research',
  creative: '创意编导 Creative',
  compliance: '合规风控 Compliance',
  channel_tiktok: 'TikTok 渠道',
  channel_youtube: 'YouTube 渠道',
  channel_x: 'X 渠道',
  channel_xiaohongshu: '小红书渠道',
  growth_analyst: '增长复盘 Analyst'
}

function formatCompactJson(raw: string | null | undefined): string {
  if (!raw) return ''
  try {
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed === 'string') return parsed
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return Object.entries(parsed as Record<string, unknown>)
        .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
        .join(', ')
    }
    return JSON.stringify(parsed)
  } catch {
    return raw
  }
}

export function EngineSettingsContent() {
  const {
    runtimes,
    globalRuntimeBindings,
    detectingRuntimes,
    testingRuntimeId,
    runtimeTestResults,
    detectRuntimes,
    loadGlobalRuntimeBindings,
    setRuntimeBinding,
    testRuntime
  } = useAdeStore()

  const [bindingDrafts, setBindingDrafts] = useState<Record<string, RoleBindingDraft>>({})
  const [savingRole, setSavingRole] = useState<AgentRole | null>(null)
  const [savedRole, setSavedRole] = useState<AgentRole | null>(null)

  // Auto-load at most once per mount. A failed detection keeps
  // runtimes empty and flips detectingRuntimes back to false, which would
  // re-satisfy the guards below on every rerender — an unbounded IPC retry
  // loop. Users can still retry explicitly via the redetect button.
  const autoLoadAttemptedRef = useRef(false)

  useEffect(() => {
    if (autoLoadAttemptedRef.current) return
    autoLoadAttemptedRef.current = true
    if (runtimes.length === 0 && !detectingRuntimes) {
      void detectRuntimes()
    }
    if (globalRuntimeBindings.length === 0) {
      void loadGlobalRuntimeBindings()
    }
  }, [
    runtimes.length,
    globalRuntimeBindings.length,
    detectingRuntimes,
    detectRuntimes,
    loadGlobalRuntimeBindings
  ])

  // Sync per-role drafts from the global default bindings（本页读写的是全局默认）
  useEffect(() => {
    const next: Record<string, RoleBindingDraft> = {}
    for (const { role } of BINDABLE_ROLES) {
      const existing = globalRuntimeBindings.find((b) => b.agentRole === role)
      next[role] = {
        runtimeId: existing?.runtimeId ?? 'local_builtin',
        modelOverride: existing?.modelOverride ?? '',
        enableAiMediaGen: Boolean(existing?.enableAiMediaGen)
      }
    }
    setBindingDrafts(next)
  }, [globalRuntimeBindings])

  const availableExternalCliCount = useMemo(
    () => runtimes.filter((r) => r.id !== 'local_builtin' && r.available).length,
    [runtimes]
  )

  const selectableBrainOptions = useMemo(() => {
    const opts: { id: RuntimeProviderId; label: string }[] = []
    for (const rt of runtimes) {
      if ((rt.category === 'brain' && rt.available) || rt.id === 'local_builtin') {
        opts.push({ id: rt.id, label: rt.label })
      }
    }
    if (!opts.some((o) => o.id === 'local_builtin')) {
      opts.push({ id: 'local_builtin', label: RUNTIME_FALLBACK_LABEL.local_builtin })
    }
    return opts
  }, [runtimes])

  const mmxRuntime = useMemo(
    () => runtimes.find((r) => r.id === 'cli_mmx') ?? null,
    [runtimes]
  )
  const mmxAvailable = Boolean(mmxRuntime?.available)

  const handleRedetectRuntimes = async () => {
    // 手动「重新探测」：绕过后端缓存，真的再探测一遍
    await detectRuntimes({ force: true })
    await loadGlobalRuntimeBindings()
  }

  const updateDraft = (role: AgentRole, patch: Partial<RoleBindingDraft>) => {
    setBindingDrafts((prev) => {
      const base = prev[role] ?? {
        runtimeId: 'local_builtin',
        modelOverride: '',
        enableAiMediaGen: false
      }
      return {
        ...prev,
        [role]: { ...base, ...patch }
      }
    })
  }

  const handleSaveRoleBinding = async (role: AgentRole) => {
    const draft = bindingDrafts[role]
    if (!draft || savingRole) return
    setSavingRole(role)
    try {
      const isCreative = role === 'creative'
      const saved = await setRuntimeBinding({
        agentRole: role,
        runtimeId: draft.runtimeId,
        modelOverride: draft.modelOverride.trim() || null,
        mediaRuntimeId: isCreative && draft.enableAiMediaGen ? 'cli_mmx' : null,
        enableAiMediaGen: isCreative ? draft.enableAiMediaGen : false
      })
      if (saved) {
        setSavedRole(role)
        window.setTimeout(() => {
          setSavedRole((curr) => (curr === role ? null : curr))
        }, 1600)
      }
    } finally {
      setSavingRole(null)
    }
  }

  return (
    <div className="flex-1 min-h-0 overflow-y-auto p-5 space-y-6">
      {/* Section 1: 本机 CLI 探测矩阵 */}
      <section className="space-y-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div>
            <h3 className="text-xs font-semibold text-foreground flex items-center gap-1.5">
              <Terminal className="w-3.5 h-3.5 text-success-fg" />
              本机 CLI 探测矩阵
              <span className="text-[11px] font-normal text-fg-muted">
                （外部已安装 {availableExternalCliCount} /{' '}
                {runtimes.filter((r) => r.id !== 'local_builtin').length}）
              </span>
            </h3>
            <p className="text-[11px] text-fg-muted mt-0.5">
              自动探测本机已安装的命令行 Agent 与媒体
              CLI；未安装时自动回落至内置本地零费用引擎（主 Agent 除外：Bot 必须使用已安装的
              Agent）。「已安装」只代表命令存在，不代表能跑通——用每张卡片右下的「实测一次」真实跑一次推理验证。
            </p>
          </div>

          <button
            type="button"
            disabled={detectingRuntimes}
            onClick={() => void handleRedetectRuntimes()}
            className="px-3 py-1.5 rounded-lg bg-card border border-border hover:bg-hover text-xs font-medium text-fg-subtle hover:text-foreground flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
          >
            <RefreshCw
              className={`w-3.5 h-3.5 text-info-fg ${
                detectingRuntimes ? 'animate-spin' : ''
              }`}
            />
            {detectingRuntimes ? '探测中...' : '重新探测本机 CLI'}
          </button>
        </div>

        {runtimes.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border p-6 text-center space-y-2">
            <div className="text-xs text-fg-muted">
              {detectingRuntimes ? '正在探测本机 CLI 执行引擎...' : '尚未获取本机 CLI 探测结果'}
            </div>
            {!detectingRuntimes && (
              <button
                type="button"
                onClick={() => void handleRedetectRuntimes()}
                className="px-3 py-1.5 rounded-lg bg-primary text-primary-fg hover:opacity-90 text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                立即探测本机 CLI
              </button>
            )}
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {runtimes.map((rt) => {
              const authBadge = AUTH_STATUS_BADGE[rt.authStatus]
              const testRes = runtimeTestResults[rt.id]
              const isTestingThis = testingRuntimeId === rt.id

              return (
                <div
                  key={rt.id}
                  className={`rounded-xl p-3.5 border space-y-2.5 transition-colors ${
                    rt.available
                      ? 'bg-surface border-border'
                      : 'bg-surface border-border opacity-85'
                  }`}
                >
                  {/* Top row: Label + Availability pill + Auth badge */}
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="text-xs font-semibold text-foreground">
                          {rt.label}
                        </span>
                        <span className="text-[10px] px-1.5 py-0.5 rounded-md bg-surface border border-border text-fg-subtle">
                          {RUNTIME_CATEGORY_LABEL[rt.category]}
                        </span>
                        <span className="text-[10px] font-mono text-fg-muted">
                          {rt.id}
                        </span>
                      </div>

                      <div className="flex items-center gap-2 text-[11px] font-mono text-fg-subtle flex-wrap">
                        {(() => {
                          const sourceBadge = runtimeSourceBadge(rt)
                          return sourceBadge ? (
                            <span
                              className={`text-[10px] font-medium px-1.5 py-0.5 rounded-full border ${sourceBadge.className}`}
                              title={sourceBadge.title}
                            >
                              {sourceBadge.label}
                            </span>
                          ) : null
                        })()}
                        <span>{rt.version ?? '未检出版本'}</span>
                        {rt.resolvedPath && (
                          <span
                            className="text-[10px] text-fg-muted truncate max-w-[210px] underline decoration-dotted decoration-border cursor-help"
                            title={`解析路径：${rt.resolvedPath}`}
                          >
                            {rt.resolvedPath}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-1 shrink-0 flex-wrap justify-end">
                      <span
                        className={`text-[10px] font-medium px-2 py-0.5 rounded-full border ${
                          rt.available
                            ? 'bg-success-surface text-success-fg border-success-fg/30'
                            : 'bg-surface text-fg-subtle border-border'
                        }`}
                        title={
                          rt.available
                            ? '本机检测到该 CLI。只代表命令存在，不代表推理能跑通。'
                            : rt.source === 'bundled'
                              ? rt.note || 'TK-Money 内置 DSH 不可用（不会回退到外部版本）。'
                              : '本机没有检测到该 CLI。'
                        }
                      >
                        {rt.available ? '已安装' : rt.source === 'bundled' ? '内置不可用' : '未安装'}
                      </span>
                      {(() => {
                        const realRunBadge = runtimeRealRunBadge(rt)
                        return realRunBadge ? (
                          <span
                            className={`text-[10px] font-medium px-1.5 py-0.5 rounded-full border ${realRunBadge.className}`}
                            title={realRunBadge.title}
                          >
                            {realRunBadge.label}
                          </span>
                        ) : null
                      })()}
                      <span
                        className={`text-[10px] font-medium px-1.5 py-0.5 rounded-full border ${authBadge.className}`}
                      >
                        {authBadge.label}
                      </span>
                    </div>
                  </div>

                  {/* Capability Chips */}
                  <div className="flex items-center gap-1.5 flex-wrap">
                    {rt.supportsNativeVideo && (
                      <span className="text-[10px] font-medium px-2 py-0.5 rounded-md bg-info-surface text-info-fg border border-info-fg/30">
                        原生看片
                      </span>
                    )}
                    {rt.supportsStructuredSchema && (
                      <span className="text-[10px] font-medium px-2 py-0.5 rounded-md bg-info-surface text-info-fg border border-info-fg/30">
                        JSON Schema
                      </span>
                    )}
                    {rt.supportsMediaGen && (
                      <span className="text-[10px] font-medium px-2 py-0.5 rounded-md bg-fuchsia-500/15 text-fuchsia-300 border border-fuchsia-500/30 [.theme-light_&]:bg-fuchsia-50 [.theme-light_&]:text-fuchsia-700 [.theme-light_&]:border-fuchsia-200">
                        视频与口播
                      </span>
                    )}
                    {!rt.supportsNativeVideo &&
                      !rt.supportsStructuredSchema &&
                      !rt.supportsMediaGen && (
                        <span className="text-[10px] px-2 py-0.5 rounded-md bg-surface text-fg-muted border border-border">
                          基础命令行模式
                        </span>
                      )}
                  </div>

                  {/* Note */}
                  {rt.note && (
                    <p className="text-[11px] text-fg-muted leading-relaxed">
                      {rt.note}
                    </p>
                  )}

                  {/* 实测按钮 + 结果行：真实调用一次（推理 CLI 跑最小推理；媒体 CLI 只查安装与鉴权，不计费） */}
                  <div className="pt-1 border-t border-border space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className="text-[10px] text-fg-muted truncate"
                        title={rt.resolvedPath ?? '未在 PATH 中解析到路径'}
                      >
                        {rt.resolvedPath ? '已解析路径（悬停查看完整路径）' : '未解析路径'}
                      </span>
                      <button
                        type="button"
                        disabled={testingRuntimeId !== null}
                        onClick={() => void testRuntime(rt.id)}
                        className="px-2.5 py-1 rounded-md bg-card border border-border hover:bg-hover disabled:opacity-45 text-fg-subtle hover:text-foreground text-[11px] font-medium flex items-center gap-1 transition-colors cursor-pointer shrink-0"
                      >
                        {isTestingThis ? (
                          <Loader2 className="w-3 h-3 animate-spin" />
                        ) : (
                          <Play className="w-3 h-3" />
                        )}
                        {isTestingThis ? '实测中...' : '实测一次'}
                      </button>
                    </div>
                    <p className="text-[10px] text-fg-muted leading-relaxed">
                      {rt.id === 'cli_mmx'
                        ? '媒体引擎只做不计费的安装与鉴权探测，绝不触发视频/语音生成。'
                        : rt.id === 'local_builtin'
                          ? '内置引擎是本地规则流水线，无模型，不需要也无法实测推理。'
                          : '会真实调用一次最小推理（最多等 75 秒），跑通才算可用。'}
                    </p>

                    {testRes && (
                      <div
                        className={`rounded-lg px-2.5 py-2 border text-[11px] space-y-1 ${
                          testRes.ok
                            ? 'bg-success-surface border-success-fg/30 text-success-fg'
                            : 'bg-danger-surface border-danger-fg/30 text-danger-fg'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium flex items-center gap-1">
                            {testRes.ok ? (
                              <CheckCircle2 className="w-3.5 h-3.5 text-success-fg shrink-0" />
                            ) : (
                              <AlertCircle className="w-3.5 h-3.5 text-danger-fg shrink-0" />
                            )}
                            {testRes.ok ? '实测通过' : '实测失败'}
                          </span>
                          <span className="text-[10px] font-mono opacity-80">
                            {testRes.durationMs}ms
                          </span>
                        </div>
                        {testRes.output && (
                          <p
                            className={`text-[11px] break-words ${
                              testRes.ok ? 'text-success-fg' : 'text-danger-fg'
                            }`}
                          >
                            {testRes.output}
                          </p>
                        )}
                        {testRes.error && (
                          <p className="text-[11px] text-danger-fg break-words">
                            {testRes.error}
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </section>

      {/* Section 2: Agent 角色执行引擎绑定表（全局默认） */}
      <section className="space-y-3">
        <div>
          <h3 className="text-xs font-semibold text-foreground flex items-center gap-1.5">
            <Cpu className="w-3.5 h-3.5 text-fg-subtle" />
            Agent 角色执行引擎绑定表（所有项目的默认值）
          </h3>
          <p className="text-[11px] text-fg-muted mt-0.5">
            为每个核心 Agent 角色指定默认调用的 CLI 引擎与可选模型覆写；如所选 CLI
            不可用，可随时切回内置本地引擎（总控 / 主 Agent 除外）。
            这里改的是<b className="text-fg-subtle font-semibold">所有项目的默认值</b>
            ：单个项目可以在对话页的 Bot 设置里为本项目覆盖主 Agent，没有覆盖的项目沿用这里的默认。
          </p>
        </div>

        <div className="space-y-2.5">
          {BINDABLE_ROLES.map(({ role, hint }) => {
            const existing = globalRuntimeBindings.find((b) => b.agentRole === role)
            const draft: RoleBindingDraft = bindingDrafts[role] ?? {
              runtimeId: existing?.runtimeId ?? 'local_builtin',
              modelOverride: existing?.modelOverride ?? '',
              enableAiMediaGen: Boolean(existing?.enableAiMediaGen)
            }

            const isCreative = role === 'creative'
            const isDirty =
              draft.runtimeId !== (existing?.runtimeId ?? 'local_builtin') ||
              (draft.modelOverride.trim() || null) !== (existing?.modelOverride ?? null) ||
              (isCreative &&
                draft.enableAiMediaGen !== Boolean(existing?.enableAiMediaGen))

            const isSavingThis = savingRole === role
            const isSavedThis = savedRole === role

            // 总控是项目 Bot 的主 Agent：内置规则不再是候选；当前停在 local_builtin 时
            // 要如实显示「未选择 Agent」，让用户看见真实状态并改选已安装的 Agent
            const isCoordinator = role === 'coordinator'
            const baseOptions = isCoordinator
              ? selectableBrainOptions.filter((o) => o.id !== 'local_builtin')
              : selectableBrainOptions

            const roleOptions = baseOptions.some((o) => o.id === draft.runtimeId)
              ? baseOptions
              : [
                  ...baseOptions,
                  {
                    id: draft.runtimeId,
                    label:
                      isCoordinator && draft.runtimeId === 'local_builtin'
                        ? '未选择 Agent（Bot 无法回复）'
                        : `${
                            RUNTIME_FALLBACK_LABEL[draft.runtimeId] ?? draft.runtimeId
                          }（当前不可用）`
                  }
                ]

            return (
              <div
                key={role}
                className="rounded-xl bg-surface border border-border p-3.5 space-y-2.5"
              >
                <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-center">
                  {/* Role info */}
                  <div className="md:col-span-4 space-y-0.5">
                    <div className="text-xs font-semibold text-foreground">
                      {ROLE_DISPLAY[role] ?? role}
                    </div>
                    <div className="text-[11px] text-fg-muted">{hint}</div>
                  </div>

                  {/* Runtime selector */}
                  <div className="md:col-span-3 space-y-1">
                    <label
                      htmlFor={`binding-runtime-${role}`}
                      className="text-[10px] text-fg-muted block"
                    >
                      执行引擎
                    </label>
                    <select
                      id={`binding-runtime-${role}`}
                      value={draft.runtimeId}
                      onChange={(e) =>
                        updateDraft(role, {
                          runtimeId: e.target.value as RuntimeProviderId
                        })
                      }
                      className="w-full rounded-lg bg-input border border-border focus:border-border-hover px-2.5 py-1.5 text-xs text-foreground focus:outline-none cursor-pointer"
                    >
                      {roleOptions.map((opt) => (
                        <option key={opt.id} value={opt.id} className="bg-popover text-foreground">
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  {/* Model Override */}
                  <div className="md:col-span-3 space-y-1">
                    <label
                      htmlFor={`binding-model-${role}`}
                      className="text-[10px] text-fg-muted block"
                    >
                      模型覆写（可选）
                    </label>
                    <input
                      id={`binding-model-${role}`}
                      type="text"
                      value={draft.modelOverride}
                      onChange={(e) =>
                        updateDraft(role, { modelOverride: e.target.value })
                      }
                      placeholder="留空使用 CLI 默认模型"
                      className="w-full rounded-lg bg-input border border-border focus:border-border-hover px-2.5 py-1.5 text-xs font-mono text-foreground placeholder:text-fg-muted focus:outline-none"
                    />
                  </div>

                  {/* Save Button */}
                  <div className="md:col-span-2 flex md:justify-end pt-3 md:pt-4">
                    <button
                      type="button"
                      disabled={isSavingThis || (!isDirty && !isSavedThis)}
                      onClick={() => void handleSaveRoleBinding(role)}
                      className={`px-3 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 transition-opacity cursor-pointer disabled:cursor-default ${
                        isSavedThis
                          ? 'bg-success-surface text-success-fg border border-success-fg/30'
                          : isDirty
                            ? 'bg-primary text-primary-fg hover:opacity-90'
                            : 'bg-surface border border-border text-fg-muted'
                      }`}
                    >
                      {isSavingThis ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : isSavedThis ? (
                        <Check className="w-3.5 h-3.5" />
                      ) : (
                        <Save className="w-3.5 h-3.5" />
                      )}
                      {isSavedThis ? '已保存' : '保存'}
                    </button>
                  </div>
                </div>

                {/* Creative explicit MiniMax mmx opt-in */}
                {isCreative && (
                  <div className="pt-2 border-t border-border flex items-center justify-between gap-2 flex-wrap">
                    <label
                      className={`inline-flex items-center gap-2 text-xs select-none ${
                        mmxAvailable || draft.enableAiMediaGen
                          ? 'text-foreground cursor-pointer'
                          : 'text-fg-muted cursor-not-allowed'
                      }`}
                      title={
                        mmxAvailable
                          ? '默认关闭以控制成本（本地 FFmpeg + 工厂实拍零成本兜底）；勾选后允许 Creative 调用 MiniMax mmx CLI 生成非实拍 AI 视频槽位'
                          : '本机未探测到可用的 MiniMax mmx CLI，无法开启 AI 视频槽位生成'
                      }
                    >
                      <input
                        type="checkbox"
                        checked={draft.enableAiMediaGen}
                        disabled={!mmxAvailable && !draft.enableAiMediaGen}
                        onChange={(e) =>
                          updateDraft(role, { enableAiMediaGen: e.target.checked })
                        }
                        className="w-3.5 h-3.5 rounded border-border bg-input accent-foreground focus:ring-border-hover focus:ring-offset-0 cursor-pointer disabled:cursor-not-allowed"
                      />
                      <span>
                        允许调用 MiniMax{' '}
                        <code className="px-1 py-0.5 rounded-md bg-surface border border-border text-fuchsia-300 [.theme-light_&]:text-fuchsia-700 font-mono text-[11px]">
                          mmx
                        </code>{' '}
                        生成非实拍 AI 视频槽位（默认关闭控成本）
                      </span>
                    </label>
                    <span
                      className={`text-[10px] px-1.5 py-0.5 rounded-md border ${
                        mmxAvailable
                          ? 'bg-fuchsia-500/10 text-fuchsia-300 border-fuchsia-500/30 [.theme-light_&]:bg-fuchsia-50 [.theme-light_&]:text-fuchsia-700 [.theme-light_&]:border-fuchsia-200'
                          : 'bg-surface text-fg-muted border-border'
                      }`}
                    >
                      {mmxAvailable ? 'mmx 已就绪' : '未检测到 mmx'}
                    </span>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </section>

      {/* Section 3: Agent 会话（spec §8.2 / §5.4）：起标题与换会话前整理的两个开关 */}
      <AgentSessionSettingsSection />
    </div>
  )
}

function AuditLogSection({ standalone = false }: { standalone?: boolean }) {
  const { auditLogs, refreshAudit } = useAdeStore()
  const [decisionFilter, setDecisionFilter] = useState<'all' | AuditLog['decision']>('all')
  const [refreshing, setRefreshing] = useState(false)

  const filteredLogs = useMemo(() => {
    if (decisionFilter === 'all') return auditLogs
    return auditLogs.filter((l) => l.decision === decisionFilter)
  }, [auditLogs, decisionFilter])

  const handleRefresh = async () => {
    setRefreshing(true)
    try {
      await refreshAudit()
    } finally {
      setRefreshing(false)
    }
  }

  return (
    <section className={standalone ? 'flex-1 min-h-0 flex flex-col' : 'flex flex-col'}>
      <div className="px-5 py-2.5 border-b border-border bg-surface flex items-center justify-between gap-2 shrink-0 flex-wrap">
        <div className="flex items-center gap-1.5 text-xs">
          <span className="text-[11px] text-fg-subtle flex items-center gap-1.5">
            <ShieldCheck className="w-3.5 h-3.5 text-success-fg" />
            审计与活动日志
          </span>
          {(
            [
              { value: 'all', label: `全部 (${auditLogs.length})` },
              { value: 'allowed', label: '放行' },
              { value: 'needs_you', label: '需审批' },
              { value: 'blocked', label: '拦截' }
            ] as const
          ).map((opt) => (
            <button
              key={opt.value}
              type="button"
              onClick={() => setDecisionFilter(opt.value)}
              className={`px-2.5 py-1 rounded-md text-[11px] border transition-colors cursor-pointer ${
                decisionFilter === opt.value
                  ? 'bg-selected border-border-hover text-foreground font-medium'
                  : 'bg-surface border-border text-fg-subtle hover:text-foreground'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <button
          type="button"
          disabled={refreshing}
          onClick={() => void handleRefresh()}
          className="px-2.5 py-1 rounded-md bg-card border border-border hover:bg-hover text-xs text-fg-subtle hover:text-foreground flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          刷新
        </button>
      </div>

      <div
        className={
          standalone ? 'flex-1 min-h-0 overflow-y-auto p-5 space-y-2.5' : 'p-5 space-y-2.5'
        }
      >
        {filteredLogs.length === 0 ? (
          <div className="text-xs text-fg-muted p-8 rounded-xl border border-dashed border-border text-center">
            暂无匹配的审计与活动日志记录
          </div>
        ) : (
          filteredLogs.map((log) => {
            const badge = AUDIT_BADGE[log.decision]
            const beforeStr = formatCompactJson(log.beforeJson)
            const afterStr = formatCompactJson(log.afterJson)
            return (
              <div
                key={log.id}
                className="rounded-xl p-3 bg-surface border border-border space-y-1.5"
              >
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                    {log.decision === 'blocked' ? (
                      <ShieldAlert className="w-3.5 h-3.5 text-danger-fg shrink-0" />
                    ) : (
                      <ShieldCheck className="w-3.5 h-3.5 text-success-fg shrink-0" />
                    )}
                    <span className="text-xs font-medium text-foreground">
                      {log.action}
                    </span>
                    {log.eventType && log.eventType !== log.action && (
                      <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-md bg-info-surface text-info-fg border border-info-fg/30">
                        {log.eventType}
                      </span>
                    )}
                    {log.taskId && (
                      <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-md bg-surface text-fg-subtle border border-border">
                        task:{log.taskId.slice(0, 10)}
                      </span>
                    )}
                  </div>
                  <span
                    className={`text-[10px] font-medium px-1.5 py-0.5 rounded-md border shrink-0 ${badge.className}`}
                  >
                    {badge.label}
                  </span>
                </div>

                {log.reason && (
                  <p className="text-xs text-fg-subtle leading-relaxed break-words">
                    {log.reason}
                  </p>
                )}

                {(beforeStr || afterStr) && (
                  <div className="rounded bg-surface border border-border px-2.5 py-1 text-[10px] font-mono text-fg-subtle flex items-center gap-1.5 flex-wrap break-all">
                    <span className="text-fg-muted">{beforeStr || '∅'}</span>
                    <ArrowRight className="w-3 h-3 text-fg-subtle shrink-0" />
                    <span className="text-foreground">{afterStr || '∅'}</span>
                  </div>
                )}

                <div className="flex items-center justify-between text-[10px] text-fg-muted font-mono pt-0.5">
                  <span>actor: {log.actor}</span>
                  <span>{new Date(log.createdAt).toLocaleString()}</span>
                </div>
              </div>
            )
          })
        )}
      </div>
    </section>
  )
}

function SkillsToolsSection({ standalone = false }: { standalone?: boolean }) {
  const { skills, tools, executorCapabilities } = useAdeStore()
  const [expandedSkillId, setExpandedSkillId] = useState<string | null>(null)

  // 已实现工具排前，未实现（仅规划）排后；组内保持登记顺序
  const sortedTools = useMemo(() => sortToolsImplementedFirst(tools), [tools])
  const implementedToolCount = sortedTools.filter((t) => t.status === 'implemented').length

  return (
    <section
      className={standalone ? 'flex-1 min-h-0 overflow-y-auto p-5 space-y-6' : 'p-5 space-y-6'}
    >
      {/* Section A: ExecutorCapability Status */}
      <div className="space-y-2.5">
        <h3 className="text-xs font-semibold text-foreground flex items-center gap-1.5">
          <Cpu className="w-3.5 h-3.5 text-info-fg" />
          Agent 执行器接入状态 ({executorCapabilities.length})
        </h3>
        {executorCapabilities.length === 0 ? (
          <div className="text-xs text-fg-muted p-4 rounded-xl border border-dashed border-border text-center">
            尚未加载执行器能力列表
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
            {executorCapabilities.map((cap) => (
              <div
                key={cap.agentRole}
                className="rounded-xl p-3 bg-surface border border-border space-y-1.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-foreground">
                    {ROLE_DISPLAY[cap.agentRole] ?? cap.agentRole}
                  </span>
                  <span
                    className={`text-[10px] font-medium px-2 py-0.5 rounded-full border shrink-0 ${
                      cap.supported
                        ? 'bg-success-surface text-success-fg border-success-fg/30'
                        : 'bg-surface text-fg-subtle border-border'
                    }`}
                  >
                    {cap.supported ? '已接入真实执行器' : '仅规划能力'}
                  </span>
                </div>
                <p className="text-[11px] text-fg-muted leading-relaxed">
                  {cap.summary}
                </p>
                <div className="flex items-center gap-1.5 flex-wrap pt-0.5">
                  <span
                    className={`text-[10px] px-1.5 py-0.5 rounded-md border ${
                      cap.supportsRetry
                        ? 'bg-info-surface text-info-fg border-info-fg/30'
                        : 'bg-surface text-fg-muted border-border'
                    }`}
                  >
                    重试: {cap.supportsRetry ? '支持' : '不支持'}
                  </span>
                  <span
                    className={`text-[10px] px-1.5 py-0.5 rounded-md border ${
                      cap.supportsPause
                        ? 'bg-info-surface text-info-fg border-info-fg/30'
                        : 'bg-surface text-fg-muted border-border'
                    }`}
                  >
                    暂停: {cap.supportsPause ? '支持' : '不支持'}
                  </span>
                  <span
                    className={`text-[10px] px-1.5 py-0.5 rounded-md border ${
                      cap.supportsCancel
                        ? 'bg-info-surface text-info-fg border-info-fg/30'
                        : 'bg-surface text-fg-muted border-border'
                    }`}
                  >
                    取消: {cap.supportsCancel ? '支持' : '不支持'}
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Section B: Loaded Markdown Skills */}
      <div className="space-y-2.5">
        <h3 className="text-xs font-semibold text-foreground flex items-center gap-1.5">
          <BookOpen className="w-3.5 h-3.5 text-fg-subtle" />
          已加载 Markdown Skills ({skills.length})
        </h3>
        {skills.length === 0 ? (
          <div className="text-xs text-fg-muted p-4 rounded-xl border border-dashed border-border text-center">
            暂无已加载的 Skill
          </div>
        ) : (
          <div className="space-y-2">
            {skills.map((skill) => {
              const expanded = expandedSkillId === skill.id
              return (
                <div
                  key={skill.id}
                  className="rounded-xl bg-surface border border-border overflow-hidden"
                >
                  <button
                    type="button"
                    onClick={() => setExpandedSkillId(expanded ? null : skill.id)}
                    className="w-full p-3 text-left flex items-start justify-between gap-2 hover:bg-surface-hover transition-colors cursor-pointer"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="text-xs font-semibold text-foreground">
                          {skill.name}
                        </span>
                        <span className="text-[10px] px-1.5 py-0.5 rounded-md bg-info-surface text-info-fg border border-info-fg/30">
                          {skill.scope}
                        </span>
                        {skill.platforms.map((p) => (
                          <span
                            key={p}
                            className="text-[10px] px-1.5 py-0.5 rounded-md bg-surface text-fg-subtle"
                          >
                            {platformDisplayLabel(p, 'YT Shorts')}
                          </span>
                        ))}
                      </div>
                      <p className="text-xs text-fg-muted mt-1">
                        {skill.description}
                      </p>
                    </div>
                    {expanded ? (
                      <ChevronDown className="w-4 h-4 text-fg-subtle shrink-0 mt-0.5" />
                    ) : (
                      <ChevronRight className="w-4 h-4 text-fg-subtle shrink-0 mt-0.5" />
                    )}
                  </button>
                  {expanded && (
                    <div className="px-3 pb-3 pt-2 border-t border-border bg-background space-y-1.5">
                      <div className="text-[10px] font-mono text-fg-muted">
                        {skill.filePath}
                      </div>
                      <pre className="text-[11px] text-fg-subtle whitespace-pre-wrap font-mono max-h-60 overflow-y-auto leading-relaxed">
                        {skill.content}
                      </pre>
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* Section C: Registered Tools */}
      <div className="space-y-2.5">
        <div>
          <h3 className="text-xs font-semibold text-foreground flex items-center gap-1.5">
            <Wrench className="w-3.5 h-3.5 text-success-fg" />
            已注册工具 ({tools.length} · 已实现 {implementedToolCount} · 仅规划{' '}
            {tools.length - implementedToolCount})
          </h3>
          <p className="text-[11px] text-fg-muted mt-0.5">
            只有标「已实现」的工具会被执行器真的调用；「未实现（仅规划）」目前只有名字和描述，不能当作可用能力。
          </p>
        </div>
        {tools.length === 0 ? (
          <div className="text-xs text-fg-muted p-4 rounded-xl border border-dashed border-border text-center">
            暂无已注册工具
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
            {sortedTools.map((tool) => {
              const risk = RISK_BADGE[tool.riskLevel]
              const statusBadge = toolStatusBadge(tool)
              const implemented = tool.status === 'implemented'
              return (
                <div
                  key={tool.name}
                  className={`rounded-xl p-3 bg-surface border border-border space-y-1.5 ${
                    implemented ? '' : 'opacity-75'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-mono font-semibold text-foreground truncate">
                      {tool.name}
                    </span>
                    <div className="flex items-center gap-1 shrink-0">
                      <span
                        className={`text-[10px] font-medium px-1.5 py-0.5 rounded-md border ${statusBadge.className}`}
                        title={statusBadge.title}
                      >
                        {statusBadge.label}
                      </span>
                      <span className="text-[10px] font-mono px-1.5 py-0.5 rounded-md bg-surface border border-border text-fg-subtle">
                        {tool.source}
                      </span>
                      <span
                        className={`text-[10px] font-medium px-1.5 py-0.5 rounded-md border ${risk.className}`}
                      >
                        {risk.label}
                      </span>
                    </div>
                  </div>
                  <p className="text-xs text-fg-muted">{tool.description}</p>
                  <div className="flex items-center gap-1 flex-wrap pt-0.5">
                    {tool.allowedRoles.map((role) => (
                      <span
                        key={role}
                        className="text-[10px] px-1.5 py-0.5 rounded-md bg-surface border border-border text-fg-subtle font-mono"
                      >
                        {role}
                      </span>
                    ))}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>
    </section>
  )
}

export function DiagnosticsSettingsContent() {
  return (
    <div className="flex-1 min-h-0 overflow-y-auto">
      <BrowserDiagnostics />
      <AuditLogSection />
      <SkillsToolsSection />
    </div>
  )
}
