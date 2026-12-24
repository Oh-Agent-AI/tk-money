import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { Task } from '@shared/contracts'
import { ArtifactVersionList } from './ArtifactVersionList'

describe('ArtifactVersionList 空产物状态（UX-08）', () => {
  it('空状态只保留一个“前往素材工坊”主 CTA，不重复渲染大按钮', () => {
    const html = renderToStaticMarkup(
      createElement(ArtifactVersionList, {
        task: { id: 'task-1', projectId: 'project-1' } as Task,
        linkedArtifacts: [],
        onOpenStudio: vi.fn(),
        onFeedback: vi.fn()
      })
    )
    expect(html).toContain('该任务尚未关联产物版本')
    expect((html.match(/<button[^>]*>[\s\S]*?前往素材工坊[\s\S]*?<\/button>/g) ?? []).length).toBe(1)
    expect(html).not.toContain('在素材工坊中生产产物')
    expect(html.split('<button').length - 1).toBe(1)
  })
})
