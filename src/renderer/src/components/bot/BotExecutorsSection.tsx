import { Settings } from 'lucide-react'
import type { AgentRole } from '@shared/contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { RUNTIME_SHORT_NAME } from '@renderer/components/chat/agent-switcher-helpers'

/** 第 1 波仍然全局共用的执行角色：面板里只读展示当前生效的运行时与模型 */
const EXECUTOR_ROLES: { role: AgentRole; label: string }[] = [
  { role: 'research', label: '调研' },
  { role: 'creative', label: '创意' },
  { role: 'compliance', label: '合规' }
]

/** Bot 设置面板的「执行 Agent（全局共用）」一节：只读，修改要去设置 → 执行引擎 */
export function BotExecutorsSection() {
  const runtimeBindings = useAdeStore((s) => s.runtimeBindings)
  const openSettings = useAdeStore((s) => s.openSettings)

  return (
    <section className="rounded-xl border border-slate-800 bg-slate-900/40 p-3 space-y-2">
      <div className="text-xs font-semibold text-slate-200">执行 Agent（全局共用）</div>
      <p className="text-[10px] text-slate-500 leading-relaxed">
        干活的调研、创意、合规 Agent 第 1 波所有项目共用一份；下面是当前生效的引擎与模型。
      </p>
      <div className="rounded-lg bg-slate-950/70 border border-slate-800/80 px-2.5 py-2 space-y-1">
        {EXECUTOR_ROLES.map(({ role, label }) => {
          const binding = runtimeBindings.find((b) => b.agentRole === role) ?? null
          const runtimeId = binding?.runtimeId ?? 'local_builtin'
          const model = binding?.modelOverride?.trim()
          return (
            <div key={role} className="flex items-center justify-between gap-2 text-[11px]">
              <span className="text-slate-300 shrink-0">{label}</span>
              <span className="text-slate-400 font-mono truncate min-w-0">
                {RUNTIME_SHORT_NAME[runtimeId] ?? runtimeId}
                {' · '}
                {runtimeId === 'local_builtin' || !model ? '默认模型' : model}
              </span>
            </div>
          )
        })}
      </div>
      <button
        type="button"
        onClick={() => openSettings('engine')}
        className="text-[11px] text-slate-400 hover:text-indigo-300 underline decoration-dotted underline-offset-2 transition-colors cursor-pointer flex items-center gap-1"
      >
        <Settings className="w-3 h-3" />
        在设置里修改全局默认
      </button>
    </section>
  )
}
