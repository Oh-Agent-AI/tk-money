import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { RuntimeFallbackSection } from './RuntimeFallbackSection'

describe('预批准备选引擎链设置', () => {
  it('说明只在确认额度耗尽或登录失效时切换，空链不允许自动切换', () => {
    const html = renderToStaticMarkup(createElement(RuntimeFallbackSection, { projectId: 'p1' }))
    expect(html).toContain('预批准备选引擎链')
    expect(html).toContain('仅在确认额度耗尽或需要重新登录时')
    expect(html).toContain('超时或费用未知时不会自动切换')
    expect(html).toContain('空链表示不允许自动切换')
    expect(html).toContain('data-testid="runtime-fallback-section"')
  })
})
