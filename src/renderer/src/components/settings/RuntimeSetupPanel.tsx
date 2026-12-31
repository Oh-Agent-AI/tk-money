import { ModelObservation } from './ModelObservation'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertCircle,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  Loader2,
  RefreshCw,
  Terminal,
  X
} from 'lucide-react'
import type { EnvReadinessReport } from '@shared/env-readiness'
import type { RuntimeProviderId } from '@shared/runtime-descriptors'
import type {
  RuntimeInstallLogs,
  RuntimeInstallPlan,
  RuntimeInstallState,
  RuntimeSetupStatus,
  RuntimeSetupView
} from '@shared/runtime-setup-contracts'
import { useRuntimeSetupStore } from '@renderer/store/useRuntimeSetupStore'

const STATUS_BADGE: Record<RuntimeSetupStatus, { label: string; className: string }> = {
  not_installed: { label: '未安装', className: 'bg-surface text-fg-subtle border-border' },
  invalid_path: { label: '路径无效', className: 'bg-danger-surface text-danger-fg border-danger-fg/30' },
  installed: { label: '已安装', className: 'bg-primary/15 text-primary border-primary/30' },
  version_unknown: { label: '版本未知', className: 'bg-warning-surface text-warning-fg border-warning-fg/30' },
  unsupported: { label: '版本不支持', className: 'bg-danger-surface text-danger-fg border-danger-fg/30' },
  auth_missing: { label: '待登录', className: 'bg-warning-surface text-warning-fg border-warning-fg/30' },
  protocol_unverified: { label: '待验证连接', className: 'bg-warning-surface text-warning-fg border-warning-fg/30' },
  ready: { label: '已就绪', className: 'bg-success-surface text-success-fg border-success-fg/30' },
  last_real_run_failed: { label: '实测失败', className: 'bg-danger-surface text-danger-fg border-danger-fg/30' },
  installing: { label: '安装中', className: 'bg-info-surface text-info-fg border-info-fg/30' },
  uncertain: { label: '结果待核对', className: 'bg-danger-surface text-danger-fg border-danger-fg/30' }
}

const AUTH_LABEL = {
  ready: '已登录',
  missing_auth: '待登录',
  unknown: '未验证'
} as const

const PROTOCOL_LABEL = {
  not_applicable: '无需握手',
  unverified: '待验证',
  verified: '已验证',
  failed: '失败'
} as const

const button =
  'rounded-lg border border-border bg-surface px-2.5 py-1.5 text-[11px] text-foreground hover:bg-hover disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer inline-flex items-center gap-1 whitespace-nowrap shrink-0'
const inputClass =
  'w-full min-w-0 rounded-lg bg-input border border-border px-2.5 py-1.5 text-[11px] font-mono text-foreground placeholder:text-fg-muted focus:outline-none focus:border-border-hover'

function RuntimeCard({
  view,
  plans,
  onPrepareInstall,
  onCancelPlan,
  selected = false,
  onSelect
}: {
  view: RuntimeSetupView
  plans: Record<string, RuntimeInstallPlan>
  onPrepareInstall: (runtimeId: RuntimeProviderId) => void
  onCancelPlan: (runtimeId: RuntimeProviderId) => void
  selected?: boolean
  onSelect?: (runtimeId: RuntimeProviderId) => void
}) {
  const {
    setBinaryPath,
    startInstall,
    cancelInstall,
    getInstallState,
    getInstallLogs,
    verify,
    runRealProbe,
    prepareAuth,
    verifyAuth,
    cancelAuth,
    authStates,
    refresh
  } = useRuntimeSetupStore()
  const [binaryDraft, setBinaryDraft] = useState(view.binary.overridePath ?? '')
  const [activeOp, setActiveOp] = useState<RuntimeInstallState | null>(view.activeInstall)
  const [logs, setLogs] = useState<RuntimeInstallLogs | null>(null)
  const [showManual, setShowManual] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [copied, setCopied] = useState<string | null>(null)

  useEffect(() => {
    setBinaryDraft(view.binary.overridePath ?? '')
  }, [view.binary.overridePath])

  useEffect(() => {
    if (view.activeInstall) setActiveOp(view.activeInstall)
  }, [view.activeInstall])

  useEffect(() => {
    if (!activeOp || activeOp.status !== 'running') return
    let cancelled = false
    const timer = window.setInterval(() => {
      void (async () => {
        const next = await getInstallState(activeOp.operationId)
        if (cancelled || !next) return
        setActiveOp(next)
        if (next.status !== 'running') {
          window.clearInterval(timer)
          await refresh({ runtimeId: view.runtimeId })
          const log = await getInstallLogs(next.operationId)
          if (!cancelled) setLogs(log)
        }
      })()
    }, 1_000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [activeOp?.operationId, activeOp?.status, getInstallState, getInstallLogs, refresh, view.runtimeId])

  const run = async (name: string, action: () => Promise<unknown>): Promise<void> => {
    if (busy) return
    setBusy(name)
    try {
      await action()
    } finally {
      setBusy(null)
    }
  }

  const badge = STATUS_BADGE[view.status]
  const plan = plans[view.runtimeId]
  const auth = authStates[view.runtimeId]
  const installBusy = activeOp?.status === 'running'

  const copyCommand = async (command: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(command)
      setCopied(command)
      window.setTimeout(() => setCopied(null), 1_500)
    } catch {
      setCopied(null)
    }
  }

  return (
    <article
      className={`rounded-xl border bg-surface p-3.5 space-y-2.5 ${
        selected ? 'border-primary ring-1 ring-primary' : 'border-border'
      }`}
      data-testid={`runtime-setup-card-${view.runtimeId}`}
      data-runtime-status={view.status}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex items-center gap-1.5 flex-wrap">
            <h4 className="text-xs font-semibold text-foreground">{view.label}</h4>
            <span className="text-[10px] font-mono text-fg-muted">{view.runtimeId}</span>
            {view.binary.overridePath ? (
              <span className="text-[10px] px-1.5 py-0.5 rounded border border-info-fg/30 bg-info-surface text-info-fg">
                自定义路径
              </span>
            ) : null}
          </div>
          <p className="text-[10px] text-fg-subtle">
            {view.connection}
            {view.binary.version ? ` · ${view.binary.version}` : ''}
            {view.binary.minimumVersion ? ` · 最低 ${view.binary.minimumVersion}` : ''}
          </p>
        </div>
        <span className={`text-[10px] px-2 py-0.5 rounded-full border shrink-0 ${badge.className}`}>
          {badge.label}
        </span>
      </div>

      <div className="grid grid-cols-2 gap-2 text-[10px]">
        <div className="rounded-lg bg-panel/60 border border-border px-2 py-1.5">
          <span className="text-fg-muted block">Binary</span>
          <span className="text-foreground break-all">
            {view.binary.resolvedPath ?? view.binary.reason ?? '未解析'}
          </span>
        </div>
        <div className="rounded-lg bg-panel/60 border border-border px-2 py-1.5">
          <span className="text-fg-muted block">登录 · 协议</span>
          <span className="text-foreground">
            {AUTH_LABEL[view.auth.status]} · {PROTOCOL_LABEL[view.protocol.status]}
          </span>
          {view.realRun ? (
            <span className={view.realRun.ok ? 'text-success-fg block' : 'text-danger-fg block'}>
              实测：{view.realRun.ok ? '通过' : view.realRun.error ?? '失败'}
            </span>
          ) : null}
          <span
            className={`block ${
              view.liveTest.status === 'passed'
                ? 'text-success-fg'
                : view.liveTest.status === 'failed'
                  ? 'text-danger-fg'
                  : 'text-fg-muted'
            }`}
          >
            历史交付实测：
            {view.liveTest.status === 'passed'
              ? `通过（${view.liveTest.at}）`
              : view.liveTest.status === 'failed'
                ? `失败（${view.liveTest.at ?? '时间未知'}）：${view.liveTest.detail ?? '未知原因'}`
                : '未执行'}
          </span>
          {view.accountObservation !== undefined && (
            <span className="block text-fg-muted">
              {view.accountObservation?.authStatus === 'expired' ? '登录失效，请重新登录'
                : view.accountObservation?.authStatus === 'missing' ? '未登录'
                : view.accountObservation?.accountPresent ? '检测到账户，实际访问待验证' : '无法确认账户状态'}
              {view.accountObservation?.quotaStatus === 'exhausted' ? ' · 额度已用尽' : ' · 额度未知'}
              {view.accountObservation?.detail && ` · ${view.accountObservation.detail}`}
            </span>
          )}
          {(view.runtimeId === 'cli_dsh' || view.runtimeId === 'cli_dsh_external') && view.binary.source && (
            <span className="block text-fg-muted">
              {view.binary.source === 'bundled' ? '内置 DSH · 独立配置和凭据，不继承外部登录' : '外部 DSH · 使用外部配置和登录'}
            </span>
          )}
          <span className="block">默认模型 · <ModelObservation sample={view.modelReadiness} /></span>
        </div>
      </div>

      {view.binary.reason && view.status !== 'ready' ? (
        <p className="text-[10px] text-fg-muted leading-relaxed">{view.binary.reason}</p>
      ) : null}
      {view.auth.status === 'missing_auth' && view.auth.detail ? (
        <p className="text-[11px] text-warning-fg leading-relaxed">{view.auth.detail}</p>
      ) : null}
      {view.protocol.detail && view.protocol.status !== 'not_applicable' ? (
        <p className="text-[10px] text-fg-muted leading-relaxed">{view.protocol.detail}</p>
      ) : null}

      {view.status === 'uncertain' ? (
        <div className="rounded-lg border border-danger-fg/30 bg-danger-surface px-2.5 py-2 text-[11px] text-danger-fg flex items-center justify-between gap-2">
          <span>安装结果未明，先重新检测以核对二进制状态，不自动重复执行安装器。</span>
          <button
            type="button"
            className={button}
            disabled={busy !== null}
            onClick={() => void run('refresh', () => refresh({ runtimeId: view.runtimeId }))}
          >
            重新检测
          </button>
        </div>
      ) : null}

      {plan ? (
        <div className="rounded-lg border border-info-fg/30 bg-info-surface/60 p-2.5 space-y-1.5 text-[10px]">
          <div className="text-[11px] font-medium text-foreground">确认安装计划</div>
          <div className="text-fg-muted break-all">来源：{plan.sourceUrl}</div>
          <pre className="whitespace-pre-wrap break-all rounded bg-panel p-2 font-mono text-foreground">
            {plan.displayCommand}
          </pre>
          <div className="text-fg-muted">
            目标目录：{plan.installDir} · 不使用 sudo · 不改 shell profile · 不自动登录或发送模型请求
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              className={button}
              disabled={busy !== null}
              onClick={() =>
                void run('start', async () => {
                  const op = await startInstall(plan)
                  if (op) setActiveOp(op)
                  onCancelPlan(view.runtimeId)
                })
              }
            >
              <Download className="w-3 h-3" />
              确认并安装
            </button>
            <button type="button" className={button} onClick={() => onCancelPlan(view.runtimeId)}>
              取消
            </button>
          </div>
        </div>
      ) : null}

      {activeOp ? (
        <div className="rounded-lg border border-border bg-panel/60 p-2.5 space-y-1.5 text-[10px]">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-foreground">
              安装操作：{activeOp.status}
              {activeOp.error ? ` · ${activeOp.error}` : ''}
            </span>
            <div className="flex gap-1.5">
              {activeOp.status === 'running' ? (
                <button
                  type="button"
                  className={button}
                  onClick={() => void cancelInstall(activeOp.operationId)}
                >
                  取消安装
                </button>
              ) : (
                <button
                  type="button"
                  className={button}
                  onClick={() => void run('logs', async () => setLogs(await getInstallLogs(activeOp.operationId)))}
                >
                  查看日志
                </button>
              )}
            </div>
          </div>
          {activeOp.status === 'running' ? (
            <div className="flex items-center gap-1.5 text-info-fg">
              <Loader2 className="w-3 h-3 animate-spin" />
              正在执行官方安装器；可取消，最多保留 64 KiB 脱敏日志。
            </div>
          ) : null}
          {logs ? (
            <div className="space-y-1">
              <div className="flex items-center justify-between text-fg-muted">
                <span>日志{logs.truncated ? '（仅尾部）' : ''}</span>
                <button type="button" onClick={() => setLogs(null)} className="underline cursor-pointer">
                  收起
                </button>
              </div>
              <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all rounded bg-card p-2 font-mono text-fg-subtle">
                {logs.text || '暂无日志'}
              </pre>
            </div>
          ) : null}
        </div>
      ) : null}

      {view.runtimeId !== 'cli_dsh' && <div className="space-y-1.5 pt-1 border-t border-border">
        <label className="text-[10px] text-fg-muted block" htmlFor={`binary-${view.runtimeId}`}>
          Binary Path（绝对路径或命令名）
        </label>
        <div className="flex gap-1.5">
          <input
            id={`binary-${view.runtimeId}`}
            data-testid={`binary-path-input-${view.runtimeId}`}
            className={inputClass}
            value={binaryDraft}
            placeholder={view.binary.resolvedPath ?? '例如 ~/.local/bin/codex'}
            onChange={(event) => setBinaryDraft(event.target.value)}
          />
          <button
            type="button"
            className={button}
            disabled={busy !== null}
            onClick={() => void run('binary', () => setBinaryPath(view.runtimeId, binaryDraft.trim() || null))}
          >
            保存并检测
          </button>
          {view.binary.overridePath ? (
            <button
              type="button"
              className={button}
              disabled={busy !== null}
              onClick={() => void run('binary', () => setBinaryPath(view.runtimeId, null))}
            >
              清除
            </button>
          ) : null}
        </div>
      </div>}

      <div className="flex items-center gap-1.5 flex-wrap">
        {view.install.available && !plan && !installBusy &&
        (view.binary.status === 'not_installed' ||
          view.binary.status === 'invalid_path' ||
          view.binary.status === 'version_unknown' ||
          view.binary.status === 'unsupported') ? (
          <button
            type="button"
            className={button}
            disabled={busy !== null}
            onClick={() => onPrepareInstall(view.runtimeId)}
          >
            <Download className="w-3 h-3" />
            安装 CLI
          </button>
        ) : null}
        {view.manualInstall.commands.length > 0 ? (
          <button type="button" className={button} onClick={() => setShowManual((value) => !value)}>
            <Terminal className="w-3 h-3" />
            手动安装方式
          </button>
        ) : null}
        {view.auth.status !== 'ready' ? (
          <button
            type="button"
            className={button}
            disabled={busy !== null}
            onClick={() => void run('auth', () => prepareAuth(view.runtimeId))}
          >
            准备登录
          </button>
        ) : null}
        {auth && (auth.phase === 'waiting_user' || auth.phase === 'verifying' || auth.phase === 'failed') ? (
          <>
            <button
              type="button"
              className={button}
              disabled={busy !== null}
              onClick={() => void run('auth', async () => {
                if (auth.operationId) await window.ade.runtimes.authRespond({ operationId: auth.operationId, response: '' })
                await verifyAuth(view.runtimeId)
              })}
            >
              <CheckCircle2 className="w-3 h-3" />
              我已登录
            </button>
            {auth.operationId ? (
              <button type="button" className={button} onClick={() => void cancelAuth(auth.operationId!)}>
                取消登录
              </button>
            ) : null}
          </>
        ) : null}
        {view.runtimeId === 'cli_codex' && (
          <button type="button" className={button} disabled={busy !== null}
            onClick={() => void run('account', () => verify(view.runtimeId, 'auth'))}>
            {busy === 'account' ? '检查中…' : '检查账户'}
          </button>
        )}
        {view.protocol.status === 'unverified' || view.protocol.status === 'failed' ? (
          <button
            type="button"
            className={button}
            disabled={
              busy !== null ||
              (view.binary.status !== 'installed' && view.binary.status !== 'version_unknown')
            }
            onClick={() => void run('verify', () => verify(view.runtimeId, 'protocol'))}
          >
            <CheckCircle2 className="w-3 h-3" />
            验证连接
          </button>
        ) : null}
        {onSelect && view.kind === 'agent' ? (
          <button
            type="button"
            className={`${button} ${selected ? 'border-primary text-primary' : ''}`}
            disabled={view.binary.status !== 'installed' && view.binary.status !== 'version_unknown'}
            onClick={() => onSelect(view.runtimeId)}
          >
            {selected ? <CheckCircle2 className="w-3 h-3" /> : null}
            {selected ? '已选择' : '选择此 Runtime'}
          </button>
        ) : null}
        <button
          type="button"
          className={button}
          disabled={
            busy !== null ||
            (view.binary.status !== 'installed' && view.binary.status !== 'version_unknown')
          }
          onClick={() => void run('real', () => runRealProbe(view.runtimeId))}
        >
          实测一次
        </button>
        <a
          href={view.manualInstall.documentationUrl}
          target="_blank"
          rel="noreferrer"
          className="text-[10px] text-info-fg hover:underline inline-flex items-center gap-1 cursor-pointer"
          onClick={(event) => {
            event.preventDefault()
            window.open(view.manualInstall.documentationUrl, '_blank', 'noopener,noreferrer')
          }}
          title={view.manualInstall.documentationUrl}
        >
          <ExternalLink className="w-3 h-3" />
          安装文档
        </a>
      </div>

      {showManual ? (
        <div className="space-y-1.5">
          {view.manualInstall.commands.map((command) => (
            <div key={command} className="flex items-center gap-2 rounded-lg border border-border bg-panel px-2 py-1.5">
              <code className="text-[10px] font-mono text-fg-subtle break-all flex-1">{command}</code>
              <button type="button" className={button} onClick={() => void copyCommand(command)}>
                <Copy className="w-3 h-3" />
                {copied === command ? '已复制' : '复制'}
              </button>
            </div>
          ))}
        </div>
      ) : null}

      {auth?.interaction ? (
        <p className="text-[10px] text-fg-muted leading-relaxed">{auth.interaction.kind === 'terminal' ? auth.interaction.message : '请在打开的登录页面完成认证。'}</p>
      ) : null}
      {auth?.error ? <p className="text-[10px] text-danger-fg">{auth.error}</p> : null}
    </article>
  )
}

export function RuntimeSetupPanel({
  onSelectRuntime,
  selectedRuntimeId,
  agentOnly = false
}: {
  onSelectRuntime?: (runtimeId: RuntimeProviderId) => void
  selectedRuntimeId?: RuntimeProviderId | null
  agentOnly?: boolean
}) {
  const { views, loading, refreshing, error, setError, load, refresh, prepareInstall } = useRuntimeSetupStore()
  const [plans, setPlans] = useState<Record<string, RuntimeInstallPlan>>({})
  const [envReport, setEnvReport] = useState<EnvReadinessReport | null>(null)
  const [envChecking, setEnvChecking] = useState(false)
  const attempted = useRef(false)

  useEffect(() => {
    if (attempted.current) return
    attempted.current = true
    void load({ refresh: false })
  }, [load])

  const { agentViews, mediaViews } = useMemo(() => {
    const sorted = [...views].sort((a, b) => a.label.localeCompare(b.label))
    return {
      agentViews: sorted.filter((view) => view.kind === 'agent'),
      mediaViews: agentOnly ? [] : sorted.filter((view) => view.kind === 'media')
    }
  }, [views, agentOnly])
  const hasAny = agentViews.length > 0 || mediaViews.length > 0

  const prepare = (runtimeId: RuntimeProviderId): void => {
    void (async () => {
      const plan = await prepareInstall(runtimeId)
      if (plan) setPlans((current) => ({ ...current, [runtimeId]: plan }))
    })()
  }

  return (
    <section id="project-settings-runtime-cli" className="space-y-3" data-testid="runtime-setup-panel">
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div>
          <h3 className="text-xs font-semibold text-foreground flex items-center gap-1.5">
            <Terminal className="w-3.5 h-3.5 text-success-fg" />
            Agent Runtime 与 CLI 生命周期
          </h3>
          <p className="text-[11px] text-fg-muted mt-0.5">
            分别核对安装、登录、协议和真实调用；安装与登录不会自动发送模型请求。
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            className={button}
            disabled={envChecking}
            data-testid="runtime-env-readiness-check"
            onClick={() => {
              setEnvChecking(true)
              void window.ade.runtimes
                .checkEnvReadiness()
                .then((report) => setEnvReport(report))
                .catch((err) => setError(err instanceof Error ? err.message : String(err)))
                .finally(() => setEnvChecking(false))
            }}
          >
            {envChecking ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <CheckCircle2 className="w-3.5 h-3.5" />}
            {envChecking ? '正在体检…' : '凭据与环境体检'}
          </button>
          <button
            type="button"
            className={button}
            disabled={refreshing}
            data-testid="runtime-cli-refresh"
            onClick={() => void refresh({ forceShell: true })}
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            {refreshing ? '正在刷新…' : '刷新 CLI 与 PATH'}
          </button>
        </div>
      </div>

      {envReport ? (
        <div
          data-testid="runtime-env-readiness-report"
          className="rounded-xl border border-border bg-panel/60 p-3 space-y-2 text-[11px]"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-foreground">
              环境与凭据体检（{envReport.host} · 就绪 {envReport.readyCount} / 缺失 {envReport.missingCount} / 异常 {envReport.failedCount}）
            </span>
            <button
              type="button"
              className="text-fg-muted hover:text-foreground cursor-pointer"
              onClick={() => setEnvReport(null)}
              aria-label="收起体检结果"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
            {envReport.items.map((item) => (
              <div
                key={item.id}
                className="flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-surface/60 px-2.5 py-1.5"
              >
                <span className="truncate font-medium text-foreground">{item.label}</span>
                <span
                  className={`shrink-0 text-[10px] px-1.5 py-0.5 rounded border ${
                    item.status === 'ready'
                      ? 'bg-success-surface text-success-fg border-success-fg/30'
                      : item.status === 'missing'
                        ? 'bg-surface text-fg-subtle border-border'
                        : 'bg-danger-surface text-danger-fg border-danger-fg/30'
                  }`}
                  title={item.detail ?? undefined}
                >
                  {item.status === 'ready'
                    ? '就绪'
                    : item.status === 'missing'
                      ? '未配置'
                      : item.status === 'timeout'
                        ? '超时'
                        : '失败'}
                </span>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {error ? (
        <div role="alert" className="rounded-lg border border-danger-fg/30 bg-danger-surface px-3 py-2 text-[11px] text-danger-fg flex justify-between gap-2">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)} className="shrink-0 cursor-pointer" aria-label="关闭 Runtime 错误">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      ) : null}

      {loading && !hasAny ? (
        <div className="rounded-xl border border-dashed border-border p-6 flex items-center justify-center gap-2 text-xs text-fg-muted">
          <Loader2 className="w-4 h-4 animate-spin" />
          正在读取 Runtime 状态…
        </div>
      ) : !hasAny ? (
        <div className="rounded-xl border border-dashed border-border p-6 text-center text-xs text-fg-muted">
          <AlertCircle className="w-4 h-4 mx-auto mb-1" />
          尚无 Runtime 探测结果。
          <button type="button" className={`${button} mt-2`} onClick={() => void load({ refresh: true })}>
            立即检测
          </button>
        </div>
      ) : (
        <div className="space-y-4">
          {agentViews.length > 0 ? (
            <div className="space-y-2">
              {mediaViews.length > 0 ? (
                <div className="text-[11px] font-medium text-fg-subtle">Agent Runtime</div>
              ) : null}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {agentViews.map((view) => (
                  <RuntimeCard
                    key={view.runtimeId}
                    view={view}
                    plans={plans}
                    onPrepareInstall={prepare}
                    selected={selectedRuntimeId === view.runtimeId}
                    onSelect={onSelectRuntime}
                    onCancelPlan={(runtimeId) => {
                      setPlans((current) => {
                        const next = { ...current }
                        delete next[runtimeId]
                        return next
                      })
                    }}
                  />
                ))}
              </div>
            </div>
          ) : null}
          {mediaViews.length > 0 ? (
            <div className="space-y-2">
              <div className="text-[11px] font-medium text-fg-subtle">媒体依赖（独立工具，不作为项目管家）</div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {mediaViews.map((view) => (
                  <RuntimeCard
                    key={view.runtimeId}
                    view={view}
                    plans={plans}
                    onPrepareInstall={prepare}
                    selected={selectedRuntimeId === view.runtimeId}
                    onSelect={onSelectRuntime}
                    onCancelPlan={(runtimeId) => {
                      setPlans((current) => {
                        const next = { ...current }
                        delete next[runtimeId]
                        return next
                      })
                    }}
                  />
                ))}
              </div>
            </div>
          ) : null}
        </div>
      )}
    </section>
  )
}
