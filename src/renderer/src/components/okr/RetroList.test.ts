import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { RetroReport, Retrospective } from '@shared/contracts'
import { RetroList } from './RetroList'

function baseReport(): RetroReport {
  return {
    score: { score: null, verdict: 'no_data', evaluatedCount: 0, missingDataCount: 0 },
    keyResults: [],
    attribution: { heading: '结果归因', lines: ['D7 归因行'] },
    workflow: { heading: '工作流设计', lines: ['D7 工作流行'] },
    goalSetting: { heading: '目标设定', lines: ['D7 目标行'] },
    lessons: [],
    skillRevisionProposals: [],
    nextCycleDraft: null
  }
}

function retro(report: RetroReport): Retrospective {
  return {
    id: 'retro-d7',
    objectiveId: 'obj-d7',
    projectId: 'proj-d7',
    report,
    reviewStatus: 'approved',
    createdAt: '2026-12-26T00:00:00.000Z',
    reviewedAt: null,
    reviewNote: null
  }
}

function renderRetros(report: RetroReport): string {
  return renderToStaticMarkup(
    createElement(RetroList, { retrospectives: [retro(report)], projectId: 'proj-d7', onFeedback: () => {} })
  )
}

describe('D7 复盘详情的工作简报一节', () => {
  it('旧报告没有 workBriefs 字段：界面照常渲染，不出工作简报一节', () => {
    const markup = renderRetros(baseReport())
    expect(markup).toContain('工作流设计')
    expect(markup).toContain('D7 工作流行')
    expect(markup).toContain('结果归因')
    expect(markup).toContain('目标设定')
    expect(markup).not.toContain('工作简报')
  })

  it('有 workBriefs 字段时在「工作流设计」之后渲染这一节', () => {
    const report = baseReport()
    report.workBriefs = {
      heading: '工作简报',
      lines: ['本周期没有工作简报。']
    }
    const markup = renderRetros(report)
    expect(markup).toContain('工作简报')
    expect(markup).toContain('本周期没有工作简报。')
    // 顺序：工作流设计在工作简报之前，工作简报在目标设定之前
    const workflowIndex = markup.indexOf('工作流设计')
    const briefsIndex = markup.indexOf('工作简报')
    const goalIndex = markup.indexOf('目标设定')
    expect(workflowIndex).toBeGreaterThan(-1)
    expect(briefsIndex).toBeGreaterThan(workflowIndex)
    expect(goalIndex).toBeGreaterThan(briefsIndex)
  })

  it('有内容的工作简报一节：成员自述的统计行随章节渲染', () => {
    const report = baseReport()
    report.workBriefs = {
      heading: '工作简报',
      lines: [
        '本期共 2 条工作简报，涉及 1 个任务；结果：完成 1、失败 1、已取消 0、结果不确定 0。',
        '成员报告的问题（出自成员自述）：阻塞 2 次、缺输入 0 次、工具失败 0 次、质量 0 次、范围变化 0 次、其它 0 次。'
      ]
    }
    const markup = renderRetros(report)
    expect(markup).toContain('成员报告的问题（出自成员自述）')
    expect(markup).toContain('本期共 2 条工作简报')
  })
})
