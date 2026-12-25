import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { WorkBrief } from '@shared/work-brief'
import { WorkBriefCard } from './WorkBriefCard'

function brief(overrides: Partial<WorkBrief> = {}): WorkBrief {
  return {
    schemaVersion: 1,
    turnId: 'mwt-d2',
    taskId: 'task-d2',
    projectId: 'proj-d2',
    memberId: 'mem-d2',
    outcome: 'succeeded',
    facts: {
      startedAt: '2026-12-23T08:00:00.000Z',
      finishedAt: '2026-12-23T08:05:00.000Z',
      durationMs: 300_000,
      runIds: ['run-d2'],
      stopReason: null,
      artifacts: [{ artifactId: 'ast-d2', versionNo: 2, sha256: 'sha-d2' }],
      outputSummary: '宿主记录的输出摘要',
      costUsd: null,
      modelCalls: null,
      toolActions: null,
      hostNote: '宿主说明-D2'
    },
    selfReport: {
      done: '自述里写做完了',
      remaining: '还剩收尾',
      issues: [{ type: 'tool_failure', text: '工具失败一次' }],
      needsDecision: '需要管家决定口径',
      nextStep: '建议先补数据',
      outputs: [{ artifactId: 'ast-d2', versionNo: 2 }],
      truncated: false,
      outputsDropped: 0
    },
    selfReportStatus: 'provided',
    managerNote: '管家附言-D2',
    createdAt: '2026-12-23T08:05:00.000Z',
    ...overrides
  }
}

describe('D2 简报卡的分区与文案', () => {
  it('事实与成员自述分区展示、管家附言单独一行、成本未知不显示数字', () => {
    const markup = renderToStaticMarkup(createElement(WorkBriefCard, { brief: brief(), memberLabel: '成员丙' }))
    // 头：成员、结果
    expect(markup).toContain('工作简报')
    expect(markup).toContain('成员丙')
    expect(markup).toContain('完成')
    // 事实分区：耗时、产物版本、宿主说明、输出摘要
    expect(markup).toContain('事实')
    expect(markup).toContain('5 分 0 秒')
    expect(markup).toContain('ast-d2 v2')
    expect(markup).toContain('宿主说明-D2')
    expect(markup).toContain('宿主记录的输出摘要')
    // 成本未知：不出现任何「成本」数字行
    expect(markup).not.toContain('成本：')
    // 自述分区：可见的分区标注「成员自述」（不是藏在 aria-label 里的字样），五项齐全，问题带类型标签
    expect(markup).toContain('>成员自述</p>')
    expect(markup).toContain('>事实</p>')
    expect(markup).toContain('做成了什么：自述里写做完了')
    expect(markup).toContain('没做完：还剩收尾')
    expect(markup).toContain('工具失败')
    expect(markup).toContain('工具失败一次')
    expect(markup).toContain('需要决定：需要管家决定口径')
    expect(markup).toContain('建议下一步：建议先补数据')
    // 管家附言单独一行
    expect(markup).toContain('管家附言：管家附言-D2')
    // 分区各自成段：事实段不含自述内容，自述段不在事实 testid 内
    const factsSection = markup.slice(markup.indexOf('work-brief-facts'), markup.indexOf('work-brief-self-report'))
    expect(factsSection).toContain('宿主说明-D2')
    expect(factsSection).not.toContain('自述里写做完了')
  })

  it('没有自述时写「这一轮成员没有留下自述」；失败结果与停止原因照显示', () => {
    const failed = brief({
      outcome: 'failed',
      selfReport: null,
      selfReportStatus: 'missing',
      facts: {
        startedAt: '2026-12-23T08:00:00.000Z',
        finishedAt: '2026-12-23T08:01:00.000Z',
        durationMs: 60_000,
        runIds: [],
        stopReason: '数据库连接失败',
        artifacts: [],
        outputSummary: null,
        costUsd: 0.25,
        modelCalls: 3,
        toolActions: null,
        hostNote: null
      },
      managerNote: null
    })
    const markup = renderToStaticMarkup(createElement(WorkBriefCard, { brief: failed }))
    expect(markup).toContain('这一轮成员没有留下自述')
    expect(markup).toContain('失败')
    expect(markup).toContain('停止原因：数据库连接失败')
    // 成本已知时才显示
    expect(markup).toContain('成本：$0.2500')
    expect(markup).not.toContain('管家附言')
  })
})
