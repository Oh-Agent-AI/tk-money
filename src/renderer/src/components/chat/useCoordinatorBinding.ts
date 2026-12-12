import { useState } from 'react'
import type { RuntimeProviderId } from '@shared/contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { COORDINATOR_ROLE, buildCoordinatorBindingInput } from './agent-switcher-helpers'

/** 面板内成功反馈的固定文案（切换器与 Bot 设置面板共用） */
export const COORDINATOR_SAVE_NOTE = '已保存为本项目的 Agent 配置'
export const COORDINATOR_RESTORE_NOTE = '已恢复沿用全局默认'

/**
 * 保存 / 恢复「当前项目」总控绑定的共用逻辑：切换器与 Bot 设置面板的交互保持一致。
 * 只写当前项目的自设绑定（quiet 保存，不弹全局提示条），成功与失败都由调用方在面板内反馈。
 */
export function useCoordinatorBindingActions(
  projectId: string | null,
  flashSaved: (note: string) => void
) {
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const save = async (
    runtimeId: RuntimeProviderId,
    modelOverride: string,
    effort?: string | null
  ): Promise<boolean> => {
    if (!projectId) {
      setError('请先选择项目，再为本项目配置主 Agent')
      return false
    }
    setSaving(true)
    setError(null)
    try {
      const saved = await useAdeStore
        .getState()
        .setRuntimeBinding(
          buildCoordinatorBindingInput({ runtimeId, modelOverride, effort, projectId }),
          { quiet: true }
        )
      if (saved) {
        flashSaved(COORDINATOR_SAVE_NOTE)
        return true
      }
      setError(useAdeStore.getState().error ?? '保存失败，请稍后重试')
      return false
    } finally {
      setSaving(false)
    }
  }

  const restoreGlobal = async (): Promise<void> => {
    if (!projectId) return
    setSaving(true)
    setError(null)
    try {
      const restored = await useAdeStore
        .getState()
        .clearProjectRuntimeBinding(projectId, COORDINATOR_ROLE)
      if (restored) {
        flashSaved(COORDINATOR_RESTORE_NOTE)
      } else {
        setError(useAdeStore.getState().error ?? '恢复失败，请稍后重试')
      }
    } finally {
      setSaving(false)
    }
  }

  return { saving, error, save, restoreGlobal }
}
