import { useAdeStore } from '@renderer/store/useAdeStore'
import { useManagerSettingsStore } from '@renderer/store/useManagerSettingsStore'
import { describeRuntimeBinding, formatManagerTime } from '@renderer/lib/manager-settings-helpers'
import { runtimeStatusBadges } from '../chat/agent-switcher-helpers'
import { ROLE_META } from '../task-card/meta'

const secondaryButton =
  'rounded-lg border border-border bg-surface px-3 py-1.5 text-xs text-foreground hover:bg-hover disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer'

/** 项目设置 → 运行环境：Manager 与各 Worker 的绑定、最近一次探测结果与真实调用。 */
export function ManagerRuntimeSection() {
  const view = useManagerSettingsStore((s) => s.view)
  const probing = useManagerSettingsStore((s) => s.runtimeProbing)
  const runtimeError = useManagerSettingsStore((s) => s.runtimeError)
  const probeRuntimes = useManagerSettingsStore((s) => s.probeRuntimes)

  if (!view) return null

  return (
    <section
      id="project-settings-runtime"
      data-testid="manager-runtime-section"
      className="rounded-2xl border border-border bg-card p-4 space-y-3 text-xs"
    >
      <header className="flex items-start justify-between gap-3 flex-wrap">
        <div className="space-y-1 min-w-0">
          <h2 className="text-sm font-semibold text-foreground">运行环境</h2>
          <p className="text-[11px] text-fg-subtle leading-relaxed">
            Manager 与各 Worker 角色当前生效的运行时绑定、最近一次探测结果与最近一次真实调用。
            允许保存未就绪的配置；开始受影响的任务前由宿主按统一规则校验并展示缺口（例如
            RUNTIME_UNAVAILABLE），界面不重复判断。
          </p>
          <p data-testid="runtime-probed-at" className="text-[11px] text-fg-muted">
            {view.runtimesProbedAt
              ? `最近一次探测：${formatManagerTime(view.runtimesProbedAt)}（共 ${view.runtimes.length} 个 CLI，读取自探测缓存）`
              : '尚无探测缓存：本次读取设置没有重新探测任何 CLI。'}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className={secondaryButton}
            disabled={probing}
            data-testid="runtime-redetect"
            onClick={() => void probeRuntimes()}
          >
            {probing ? '正在探测…' : '重新探测运行环境'}
          </button>
          <button
            type="button"
            className={secondaryButton}
            data-testid="runtime-open-engine"
            onClick={() => useAdeStore.getState().openSettings('engine')}
          >
            打开执行引擎设置
          </button>
        </div>
      </header>

      {runtimeError && (
        <p
          role="alert"
          data-testid="runtime-error"
          className="rounded-lg border border-rose-500/35 bg-danger-surface px-3 py-2 text-danger-fg break-words"
        >
          运行时探测失败：{runtimeError}。已有费用授权仍可查看与撤销。
        </p>
      )}

      <ul className="space-y-2" data-testid="runtime-binding-list">
        {view.runtimeBindings.map((row) => {
          const role = row.binding.agentRole
          const displayRole = role === 'coordinator' ? 'Manager · 总控 Coordinator' : ROLE_META[role].label
          const badges = row.probe ? runtimeStatusBadges(row.probe) : []
          const lastRealRun = row.lastRealRun ?? null
          return (
            <li
              key={`${role}:${row.binding.runtimeId}:${row.binding.scope}`}
              data-testid={`runtime-binding-${role}`}
              className="rounded-xl border border-border bg-panel/60 p-3 space-y-1.5"
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-semibold text-foreground">{displayRole}</span>
                <span className="text-[11px] text-fg-muted">{describeRuntimeBinding(row)}</span>
                {row.binding.effort ? (
                  <span className="text-[10px] text-fg-subtle">推理强度 {row.binding.effort}</span>
                ) : null}
              </div>
              {row.probe ? (
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] text-foreground">{row.probe.label}</span>
                    {row.probe.version ? (
                      <span className="text-[10px] text-fg-muted font-mono">{row.probe.version}</span>
                    ) : null}
                    {badges.map((badge) => (
                      <span
                        key={badge.label}
                        title={badge.title}
                        className={`text-[10px] px-1.5 py-0.5 rounded-md border ${badge.className}`}
                      >
                        {badge.label}
                      </span>
                    ))}
                  </div>
                  <p className="text-[10px] text-fg-subtle leading-relaxed break-all">{row.probe.note}</p>
                  <p className="text-[10px] text-fg-muted">
                    探测时间：{formatManagerTime(row.probedAt)}
                    {lastRealRun
                      ? ` · 最近一次真实调用：${lastRealRun.ok ? '成功' : '失败'}（${formatManagerTime(lastRealRun.at)}）${
                          lastRealRun.error ? ` · ${lastRealRun.error}` : ''
                        }`
                      : ' · 还没有真实调用记录'}
                  </p>
                </div>
              ) : (
                <p className="text-[11px] text-fg-muted">
                  最近一次探测缓存里没有这个运行时（尚未探测、探测失败或未安装）。绑定的配置已保留，可保存后稍后再试。
                </p>
              )}
            </li>
          )
        })}
      </ul>
      <p className="text-[10px] text-fg-muted leading-relaxed">
        「已安装」只代表命令存在，不等于可用；「最近一次真实调用」与探测分开记录。运行时离线或鉴权缺失时仍可先保存配置，
        受影响的任务开始前会由宿主展示具体缺口。
      </p>
    </section>
  )
}
