import { useState } from 'react'
import { CircleAlert, FolderOpen, Loader2 } from 'lucide-react'
import type { Project } from '@shared/contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'

/** 给人看的错误文案：去掉 Electron 给 IPC 错误外面套的那层（同 Agent 会话面板） */
function errorMessage(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err)
  return text.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, '') || '操作失败'
}

/**
 * 项目设置里的「项目目录」一行（spec §9.3）：路径、「打开」、「更换」。
 * 目录被删掉或移走时整行标红并提示（spec §9.3：提示而不重建）；
 * 更换成功后刷新项目列表，不搬文件；失败把原因显示出来。
 */
export function ProjectDirectorySettingsSection({ project }: { project: Project | null }) {
  const [changing, setChanging] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const missing = project?.directoryMissing === true

  const handleOpen = (): void => {
    if (!project) return
    setError(null)
    void window.ade.shell
      .openPath(project.projectDir, true)
      .catch((err) => setError(errorMessage(err)))
  }

  const handleChange = async (): Promise<void> => {
    if (!project || changing) return
    setError(null)
    let picked: string[] = []
    try {
      picked = await window.ade.dialog.pickFiles({ directory: true, title: '选择项目目录' })
    } catch (err) {
      setError(errorMessage(err))
      return
    }
    const directory = picked[0]
    if (!directory) return
    setChanging(true)
    try {
      await window.ade.projects.setDirectory(project.id, directory)
      // 成功后刷新项目列表：projectDir / memoryPath / directoryMissing 都可能变了
      const projects = await window.ade.projects.list()
      useAdeStore.setState({ projects })
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setChanging(false)
    }
  }

  return (
    <section className="rounded-xl border border-border bg-card p-3.5 space-y-2">
      <div className="text-xs font-semibold text-foreground">项目目录</div>
      <p className="text-[10px] text-fg-muted leading-relaxed">
        项目记忆（MEMORY.md）和素材副本放在这里，Agent 会话也在这个目录里工作。
      </p>
      <div
        data-testid="project-directory-row"
        data-missing={missing ? 'true' : undefined}
        className={`flex items-center gap-2 rounded-lg border px-2.5 py-2 ${
          missing ? 'border-danger-fg/40 bg-danger-surface' : 'border-border bg-surface'
        }`}
      >
        <FolderOpen
          className={`w-3.5 h-3.5 shrink-0 ${missing ? 'text-danger-fg' : 'text-fg-muted'}`}
        />
        <span
          data-testid="project-directory-path"
          title={project?.projectDir ?? ''}
          className={`flex-1 min-w-0 truncate text-[11px] font-mono ${
            missing ? 'text-danger-fg' : 'text-fg-subtle'
          }`}
        >
          {project?.projectDir ?? '未选择项目'}
        </span>
        <button
          type="button"
          data-testid="project-directory-open"
          disabled={!project}
          onClick={handleOpen}
          className="px-2 py-1 rounded-md border border-border text-[11px] text-fg-subtle hover:text-foreground hover:border-border-hover transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed shrink-0"
        >
          打开
        </button>
        <button
          type="button"
          data-testid="project-directory-change"
          disabled={!project || changing}
          onClick={() => void handleChange()}
          className="px-2 py-1 rounded-md border border-border text-[11px] text-fg-subtle hover:text-foreground hover:border-border-hover flex items-center gap-1 transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed shrink-0"
        >
          {changing && <Loader2 className="w-3 h-3 animate-spin" />}
          更换
        </button>
      </div>
      {missing && (
        <div className="text-[11px] text-danger-fg flex items-start gap-1.5">
          <CircleAlert className="w-3 h-3 shrink-0 mt-px" />
          <span>项目目录不存在</span>
        </div>
      )}
      {error && (
        <div className="text-[11px] text-danger-fg flex items-start gap-1.5">
          <CircleAlert className="w-3 h-3 shrink-0 mt-px" />
          <span className="min-w-0 break-words">{error}</span>
        </div>
      )}
    </section>
  )
}
