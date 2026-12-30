import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Asset, Task } from '@shared/contracts'
import type { TaskWorkActionView } from '@shared/d5d-board-contracts'
import { useAdeStore } from '@renderer/store/useAdeStore'
import { useUiShellStore } from '@renderer/store/useUiShellStore'
import { openTaskWorkProjectChat, resolveTaskWorkAction } from './TaskDetailDrawer'

const initialAdeState = useAdeStore.getState()
const initialUiState = useUiShellStore.getState()

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    projectId: 'project-1',
    accountTrackId: null,
    skuId: null,
    benchmarkId: null,
    parentTaskId: null,
    sprintId: null,
    addedInSprint: false,
    taskType: 'general',
    title: '集成任务',
    deliverable: '',
    description: '',
    assignee: 'Codex',
    priority: 'P1',
    blockedReason: null,
    acceptanceCriteria: [],
    reviewFeedback: null,
    publishCopy: null,
    targetArtifactId: null,
    reviewTarget: null,
    agentRole: 'coordinator',
    skills: [],
    execution: null,
    executionContractError: null,
    status: 'todo',
    stepCursor: null,
    estimatedCostUsd: 0,
    actualCostUsd: 0,
    actualCostRecorded: true,
    retryCount: 0,
    outputSummary: null,
    errorMessage: null,
    isDemo: false,
    startedAt: null,
    completedAt: null,
    createdAt: '2026-12-22T00:00:00.000Z',
    updatedAt: '2026-12-22T00:00:00.000Z',
    ...overrides
  }
}

function action(overrides: Partial<TaskWorkActionView> = {}): TaskWorkActionView {
  return {
    kind: 'reconcile_stop',
    label: '核实停止',
    targetKind: 'task',
    targetId: 'task-1',
    ...overrides
  }
}

afterEach(() => {
  useAdeStore.setState(initialAdeState)
  useUiShellStore.setState(initialUiState)
})

describe('D5-D 任务工作上下文快捷动作', () => {
  it('本任务停止核实与本项目恢复入口不因没有关联任务或报告而误禁用', () => {
    const currentTask = task()
    const stop = resolveTaskWorkAction(action(), currentTask, [currentTask], [], false)
    expect(stop.disabled).toBe(false)
    expect(stop.isSelfTask).toBe(true)

    const resume = resolveTaskWorkAction(action({
      kind: 'resume_project',
      label: '恢复项目',
      targetKind: 'project',
      targetId: 'project-1'
    }), currentTask, [currentTask], [], false)
    expect(resume.disabled).toBe(false)
    expect(resume.isProjectAction).toBe(true)
  })

  it('跨项目目标与过期上下文仍禁用，同项目上游可正常定位', () => {
    const currentTask = task()
    const upstream = task({ id: 'upstream-1', title: '上游 C', status: 'review' })
    const crossProject = resolveTaskWorkAction(action({
      kind: 'resume_project',
      targetKind: 'project',
      targetId: 'project-2'
    }), currentTask, [currentTask], [], false)
    expect(crossProject.disabled).toBe(true)

    const openUpstream = action({ kind: 'open_upstream', targetId: 'upstream-1' })
    expect(resolveTaskWorkAction(openUpstream, currentTask, [currentTask, upstream], [], false))
      .toMatchObject({ disabled: false, linkedTask: { id: 'upstream-1' } })
    expect(resolveTaskWorkAction(openUpstream, currentTask, [currentTask, upstream], [], true).disabled)
      .toBe(true)
  })

  it('恢复项目快捷动作关闭抽屉并露出原管家恢复入口', () => {
    useAdeStore.setState({ selectedTaskId: 'task-1' })
    useUiShellStore.setState({ mainView: 'project-board' })

    openTaskWorkProjectChat()

    expect(useUiShellStore.getState().mainView).toBe('project-team')
    expect(useAdeStore.getState().selectedTaskId).toBeNull()
  })

  it('refreshProjectOperationalData 静默刷新后台返工后的 v2 候选，不清空 error 或切到 loading', async () => {
    const v1Task = task({ id: 'task-1', status: 'review', targetArtifactId: 'asset-v1' })
    const v2Task = task({ id: 'task-1', status: 'review', targetArtifactId: 'asset-v2' })
    const v2Asset: Asset = {
      id: 'asset-v2',
      projectId: 'project-1',
      skuId: null,
      taskId: 'task-1',
      runId: 'run-2',
      versionNo: 2,
      inputHash: 'hash-v2',
      outputLabel: '推广文案 v2',
      verificationStatus: 'pending_verification',
      kind: 'document',
      filePath: '/tmp/copy-v2.md',
      sha256: 'sha-v2',
      durationMs: null,
      metadataJson: '{}',
      createdAt: '2026-12-29T00:00:00.000Z'
    }
    const previousWindow = (globalThis as { window?: unknown }).window
    ;(globalThis as { window?: unknown }).window = {
      ade: {
        tasks: { list: vi.fn().mockResolvedValue([v2Task]) },
        publish: { list: vi.fn().mockResolvedValue([]) },
        approvals: { list: vi.fn().mockResolvedValue([]) },
        workbench: { summary: vi.fn().mockResolvedValue(null) },
        accounts: { list: vi.fn().mockResolvedValue([]) },
        assets: { list: vi.fn().mockResolvedValue([v2Asset]) },
        audit: { list: vi.fn().mockResolvedValue([]) }
      }
    }
    try {
      useAdeStore.setState({
        selectedProjectId: 'project-1',
        tasks: [v1Task],
        assets: [],
        loading: false,
        error: '保留现有提示'
      })
      await useAdeStore.getState().refreshProjectOperationalData('project-1')
      const next = useAdeStore.getState()
      expect(next.tasks[0]?.targetArtifactId).toBe('asset-v2')
      expect(next.assets.map((a) => a.id)).toEqual(['asset-v2'])
      expect(next.loading).toBe(false)
      expect(next.error).toBe('保留现有提示')
    } finally {
      ;(globalThis as { window?: unknown }).window = previousWindow
    }
  })
})
