import { useEffect, useMemo, useState } from 'react'
import {
  ArrowRight,
  CheckCircle2,
  Circle,
  Loader2,
  Rocket,
  X
} from 'lucide-react'
import type { RuntimeProviderId } from '@shared/runtime-descriptors'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useRuntimeSetupStore } from '@renderer/store/useRuntimeSetupStore'
import { useUiShellStore } from '@renderer/store/useUiShellStore'
import { RuntimeSetupPanel } from './RuntimeSetupPanel'

const primary =
  'rounded-lg bg-primary text-primary-fg px-3 py-1.5 text-xs font-semibold hover:opacity-90 disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer inline-flex items-center gap-1.5 whitespace-nowrap shrink-0'
const secondary =
  'rounded-lg border border-border bg-surface px-3 py-1.5 text-xs text-foreground hover:bg-hover disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer inline-flex items-center gap-1.5 whitespace-nowrap shrink-0'

function ChecklistRow({
  done,
  title,
  detail,
  children
}: {
  done: boolean
  title: string
  detail: string
  children?: React.ReactNode
}) {
  return (
    <div className="rounded-xl border border-border bg-panel/50 p-3 flex items-start gap-2.5">
      {done ? (
        <CheckCircle2 className="w-4 h-4 text-success-fg shrink-0 mt-0.5" />
      ) : (
        <Circle className="w-4 h-4 text-fg-muted shrink-0 mt-0.5" />
      )}
      <div className="min-w-0 flex-1 space-y-1">
        <div className="text-xs font-medium text-foreground">{title}</div>
        <p className="text-[11px] text-fg-muted leading-relaxed break-words">{detail}</p>
        {children ? <div className="flex items-center gap-2 flex-wrap pt-1">{children}</div> : null}
      </div>
    </div>
  )
}

export function RuntimeOnboardingWizard() {
  const {
    wizardOpen,
    onboarding,
    views,
    selectedRuntimeId,
    authStates,
    load,
    refresh,
    selectRuntime,
    setWizardOpen,
    prepareAuth,
    verifyAuth,
    verify,
    runRealProbe,
    skipOnboarding,
    completeOnboarding,
    loadOnboarding
  } = useRuntimeSetupStore()
  const projects = useAdeStore((state) => state.projects)
  const runtimeBindings = useAdeStore((state) => state.runtimeBindings)
  const [bindManager, setBindManager] = useState(true)
  const [busy, setBusy] = useState<string | null>(null)
  const [bindingSaved, setBindingSaved] = useState(false)
  const [completed, setCompleted] = useState(false)

  const projectId = onboarding?.projectId ?? null
  const project = useMemo(
    () => projects.find((item) => item.id === projectId) ?? null,
    [projects, projectId]
  )
  const selectedView = views.find((view) => view.runtimeId === selectedRuntimeId && view.kind === 'agent') ?? null
  const existingManagerBinding = runtimeBindings.find(
    (item) => item.agentRole === 'coordinator' && item.scope === 'project'
  )
  const replacingManager =
    Boolean(existingManagerBinding) && existingManagerBinding?.runtimeId !== selectedRuntimeId
  const auth = selectedRuntimeId ? authStates[selectedRuntimeId] : undefined

  useEffect(() => {
    if (!wizardOpen) return
    setCompleted(false)
    setBindingSaved(false)
    void load({ refresh: true })
    void loadOnboarding()
  }, [wizardOpen, projectId, load, loadOnboarding])

  useEffect(() => {
    if (!wizardOpen || !projectId) return
    void useAdeStore.getState().loadRuntimeBindings(projectId)
  }, [wizardOpen, projectId])

  useEffect(() => {
    if (!selectedRuntimeId) {
      setBindingSaved(false)
      return
    }
    const binding = runtimeBindings.find(
      (item) => item.agentRole === 'coordinator' && item.scope === 'project' && item.runtimeId === selectedRuntimeId
    )
    setBindingSaved(Boolean(binding))
  }, [runtimeBindings, selectedRuntimeId])

  if (!wizardOpen) return null

  const projectName = project?.name ?? '当前项目'
  const binaryReady =
    selectedView?.binary.status === 'installed' ||
    selectedView?.binary.status === 'version_unknown'
  const authReady = selectedView ? selectedView.auth.status !== 'missing_auth' : false
  const protocolReady = selectedView
    ? selectedView.protocol.status === 'verified' || selectedView.protocol.status === 'not_applicable'
    : false

  const run = async (name: string, action: () => Promise<void> | void): Promise<void> => {
    if (busy) return
    setBusy(name)
    try {
      await action()
    } finally {
      setBusy(null)
    }
  }

  const navigateBack = async (): Promise<void> => {
    const origin = onboarding?.origin
    if (!origin || origin.kind === 'global_board') {
      useUiShellStore.getState().setMainView('project-team')
      return
    }
    await useAdeStore.getState().selectProject(origin.projectId)
    if (origin.kind === 'task_runtime_gate') {
      useUiShellStore.getState().setMainView('project-board')
      void useAdeStore.getState().selectTask(origin.taskId)
    } else if (origin.kind === 'project_manager_settings') {
      useUiShellStore.getState().setMainView('project-board')
    } else {
      useUiShellStore.getState().setMainView('project-team')
    }
  }

  const finish = (): void => {
    void run('finish', async () => {
      if (!projectId || !selectedRuntimeId) return
      const result = await completeOnboarding(projectId, selectedRuntimeId)
      if (!result) return
      setCompleted(true)
      await navigateBack()
    })
  }

  const saveManagerBinding = (): void => {
    void run('bind', async () => {
      if (!projectId || !selectedRuntimeId) return
      await useAdeStore.getState().setRuntimeBinding({
        agentRole: 'coordinator',
        runtimeId: selectedRuntimeId,
        projectId
      })
      await useAdeStore.getState().loadRuntimeBindings(projectId)
      setBindingSaved(true)
    })
  }

  const handleSkip = (): void => {
    void run('skip', async () => {
      await skipOnboarding(projectId ?? '')
    })
  }

  return (
    <div
      className="fixed inset-0 z-[60] bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-label="配置项目 AI 管家"
      data-testid="runtime-onboarding-wizard"
    >
      <div className="w-full max-w-3xl max-h-[90vh] rounded-2xl bg-card border border-border shadow-2xl flex flex-col overflow-hidden">
        <header className="px-5 py-4 border-b border-border bg-surface flex items-start justify-between gap-3 shrink-0">
          <div className="flex items-start gap-3">
            <div className="w-9 h-9 rounded-xl bg-info-surface border border-info-fg/30 flex items-center justify-center shrink-0">
              <Rocket className="w-4 h-4 text-info-fg" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-foreground">
                {project ? `配置「${projectName}」的 AI 管家` : '开始使用 TK-Money'}
              </h2>
              <p className="text-[11px] text-fg-subtle mt-0.5">
                创建项目 → 配置或安装 Runtime → 登录与验证 → 绑定项目管家。全程可跳过，未配置前消息仍会保存。
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleSkip}
            disabled={busy !== null}
            aria-label="稍后配置"
            title="稍后配置"
            className="p-1.5 rounded-lg text-fg-subtle hover:text-foreground hover:bg-hover disabled:opacity-45 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </header>

        <div className="flex-1 min-h-0 overflow-y-auto p-5 space-y-4">
          {!projectId ? (
            <div className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                {[
                  ['1', '创建项目', '设定经营目标、市场与品类；不要求先安装 CLI。'],
                  ['2', '配置管家', '安装或选择已有 Runtime，完成登录与连接验证。'],
                  ['3', '开始工作', '在项目工作群输入目标，由你自行发送第一条消息。']
                ].map(([index, title, text]) => (
                  <div key={index} className="rounded-xl border border-border bg-panel/60 p-3 space-y-1">
                    <span className="text-[10px] font-mono text-info-fg">0{index}</span>
                    <div className="text-xs font-medium text-foreground">{title}</div>
                    <p className="text-[11px] text-fg-muted leading-relaxed">{text}</p>
                  </div>
                ))}
              </div>
              <div className="flex items-center justify-between gap-3 flex-wrap">
                <button type="button" className={secondary} onClick={handleSkip}>
                  稍后再说
                </button>
                <button
                  type="button"
                  className={primary}
                  onClick={() => {
                    setWizardOpen(false)
                    useUiShellStore.getState().openCreateModal('project')
                  }}
                >
                  创建第一个项目
                  <ArrowRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className="rounded-xl border border-warning-fg/30 bg-warning-surface px-3 py-2 text-[11px] text-warning-fg leading-relaxed">
                {projectName}：尚未完成 AI 管家配置。可暂存群消息；真实执行前宿主仍会校验 Runtime 与授权。
              </div>

              <ChecklistRow
                done={Boolean(selectedView && binaryReady)}
                title={selectedView ? `1. 已选择 ${selectedView.label}` : '1. 选择或安装一个 Runtime'}
                detail={
                  selectedView
                    ? binaryReady
                      ? `Binary：${selectedView.binary.resolvedPath ?? selectedView.binary.version ?? '已安装'}`
                      : '尚未解析到可执行文件。可在下方安装、填写已有 Binary Path 或暂时跳过。'
                    : '推荐安装与业务匹配的 Agent CLI，或直接使用本机已有的 CLI。'
                }
              />

              <RuntimeSetupPanel
                agentOnly
                selectedRuntimeId={selectedRuntimeId}
                onSelectRuntime={(runtimeId: RuntimeProviderId) => {
                  selectRuntime(runtimeId)
                  setBindingSaved(false)
                }}
              />

              {selectedView ? (
                <>
                  <ChecklistRow
                    done={authReady}
                    title="2. 登录与认证"
                    detail={
                      selectedView.auth.status === 'ready'
                        ? '已检测到可用凭据。'
                        : selectedView.auth.status === 'missing_auth'
                          ? selectedView.auth.detail ?? '尚未登录，需要完成 CLI 登录。'
                          : 'CLI 未报告明确的登录状态。请先在终端完成登录；宿主不会读取或复制你的 token。'
                    }
                  >
                    {selectedView.auth.status !== 'ready' ? (
                      <>
                        <button
                          type="button"
                          className={secondary}
                          disabled={busy !== null}
                          onClick={() => void run('auth', () => { void prepareAuth(selectedView.runtimeId) })}
                        >
                          准备登录
                        </button>
                        {auth?.operationId && auth.phase !== 'succeeded' ? (
                          <button
                            type="button"
                            className={primary}
                            disabled={busy !== null}
                            onClick={() =>
                              void run('auth-check', async () => {
                                if (auth.operationId) {
                                  await window.ade.runtimes.authRespond({
                                    operationId: auth.operationId,
                                    response: ''
                                  })
                                }
                                await verifyAuth(selectedView.runtimeId)
                              })
                            }
                          >
                            我已完成登录并检测
                          </button>
                        ) : null}
                      </>
                    ) : null}
                  </ChecklistRow>
                  {auth?.interaction ? (
                    <p className="text-[11px] text-fg-muted px-1">
                      {auth.interaction.kind === 'terminal' ? auth.interaction.message : '请完成打开的登录流程。'}
                    </p>
                  ) : null}

                  <ChecklistRow
                    done={protocolReady}
                    title="3. 验证 Runtime 连接"
                    detail={
                      selectedView.protocol.status === 'not_applicable'
                        ? selectedView.protocol.detail ?? '该 Runtime 无需常驻会话握手。'
                        : selectedView.protocol.status === 'verified'
                          ? `零提示词协议握手通过${selectedView.protocol.verifiedAt ? ` · ${selectedView.protocol.verifiedAt}` : ''}`
                          : selectedView.protocol.detail ?? '尚未验证协议握手。'
                    }
                  >
                    {!protocolReady ? (
                      <button
                        type="button"
                        className={primary}
                        disabled={busy !== null || !binaryReady}
                        onClick={() =>
                          void run('protocol', async () => {
                            await verify(selectedView.runtimeId, 'protocol')
                          })
                        }
                      >
                        {busy === 'protocol' ? <Loader2 className="w-3 h-3 animate-spin" /> : null}
                        验证连接
                      </button>
                    ) : null}
                  </ChecklistRow>

                  <ChecklistRow
                    done={bindingSaved}
                    title="4. 设为当前项目的管家"
                    detail={
                      replacingManager
                        ? `将替换当前项目已有的管家 Runtime（${existingManagerBinding?.runtimeId}）。不会修改全局默认、其他项目或 Worker 角色。`
                        : '只修改当前项目的 Manager 绑定，不修改全局默认、其他项目或 Worker 角色。'
                    }
                  >
                    <label className="inline-flex items-center gap-1.5 text-[11px] text-fg-muted">
                      <input
                        type="checkbox"
                        checked={bindManager}
                        onChange={(event) => setBindManager(event.target.checked)}
                      />
                      {replacingManager ? '确认替换项目管家' : '设为项目管家'}
                    </label>
                    <button
                      type="button"
                      className={secondary}
                      disabled={busy !== null || !bindManager || !binaryReady}
                      onClick={saveManagerBinding}
                    >
                      {bindingSaved ? '已保存为管家' : replacingManager ? '替换管家绑定' : '保存管家绑定'}
                    </button>
                  </ChecklistRow>

                  <div className="rounded-xl border border-border bg-panel/50 p-3 space-y-2">
                    <div className="text-xs font-medium text-foreground">5. 完成并返回</div>
                    <p className="text-[11px] text-fg-muted">
                      真实实测由你单独点击；完成向导不会自动调用模型、发消息、创建任务或确认计划。
                    </p>
                    <div className="flex items-center gap-2 flex-wrap">
                      <button
                        type="button"
                        className={secondary}
                        disabled={busy !== null || !binaryReady}
                        onClick={() =>
                          void run('real', async () => {
                            await runRealProbe(selectedView.runtimeId)
                            await refresh({ runtimeId: selectedView.runtimeId })
                          })
                        }
                      >
                        实测一次（可能计费）
                      </button>
                      <button
                        type="button"
                        className={primary}
                        disabled={
                          busy !== null ||
                          completed ||
                          !binaryReady ||
                          !authReady ||
                          !protocolReady ||
                          !bindingSaved
                        }
                        data-testid="onboarding-finish"
                        onClick={finish}
                      >
                        {completed ? <CheckCircle2 className="w-3.5 h-3.5" /> : null}
                        {completed ? '已开始' : '开始对话'}
                      </button>
                    </div>
                  </div>
                </>
              ) : (
                <p className="text-[11px] text-fg-muted text-center">
                  在上方选择一个已安装的 Runtime 后，继续登录、验证和绑定。
                </p>
              )}

              {onboarding && onboarding.status !== 'completed' ? (
                <div className="flex items-center justify-start gap-2 flex-wrap pt-1">
                  <button type="button" className={secondary} onClick={handleSkip} disabled={busy !== null}>
                    暂时跳过
                  </button>
                  <span className="text-[10px] text-fg-muted">
                    跳过不会删除项目或消息；可在项目群随时选择“继续配置”。
                  </span>
                </div>
              ) : null}
            </>
          )}
        </div>
      </div>
    </div>
  )
}
