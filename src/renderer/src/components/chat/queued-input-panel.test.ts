import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { InputQueueView, QueuedInputItem } from '@shared/chat/input-queue'
import { QueuedInputPanel, summarizeQueuedInputText } from './QueuedInputPanel'

function item(queueItemId: string, position: number, text: string): QueuedInputItem {
  return {
    queueItemId,
    position,
    text,
    clientRequestId: 'cid-' + queueItemId,
    quotedMessageRef: null,
    queuedAt: 1700000000000
  }
}

function makeView(overrides: Partial<InputQueueView> = {}): InputQueueView {
  return { items: [], lastDispatchError: null, ...overrides }
}

describe('QueuedInputPanel 排队列表', () => {
  it('队列为空且无失败说明时不渲染任何内容', () => {
    const html = renderToStaticMarkup(
      createElement(QueuedInputPanel, {
        view: makeView(),
        onCancel: () => undefined
      })
    )
    expect(html).toBe('')
  })

  it('显示「已排队 N 条」、位置序号、原话摘要与取消按钮', () => {
    const html = renderToStaticMarkup(
      createElement(QueuedInputPanel, {
        view: makeView({
          items: [item('q1', 1, '先把报告发我'), item('q2', 2, '再整理下周计划')]
        }),
        onCancel: () => undefined
      })
    )
    expect(html).toContain('已排队 2 条')
    expect(html).toContain('data-testid="queued-input-item-q1"')
    expect(html).toContain('data-testid="queued-input-item-q2"')
    expect(html).toContain('1.')
    expect(html).toContain('2.')
    expect(html).toContain('先把报告发我')
    expect(html).toContain('再整理下周计划')
    expect(html).toContain('data-testid="queued-input-cancel-q1"')
    expect(html).toContain('data-testid="queued-input-cancel-q2"')
    expect(html).toContain('取消')
  })

  it('长原话折叠空白并截断为摘要', () => {
    const long = '第一行\n第二行 ' + '字'.repeat(80)
    const summary = summarizeQueuedInputText(long)
    expect(summary).not.toContain('\n')
    expect(summary.endsWith('…')).toBe(true)
    expect(summary.length).toBe(61)
    const html = renderToStaticMarkup(
      createElement(QueuedInputPanel, {
        view: makeView({ items: [item('q-long', 1, long)] }),
        onCancel: () => undefined
      })
    )
    expect(html).toContain(summary)
    expect(summarizeQueuedInputText('   ')).toBe('（无文字内容）')
  })

  it('lastDispatchError 非空时给出可读提示', () => {
    const html = renderToStaticMarkup(
      createElement(QueuedInputPanel, {
        view: makeView({
          lastDispatchError: { queueItemId: 'q-fail', message: '第二条派发失败', at: 1700000000000 }
        }),
        onCancel: () => undefined
      })
    )
    expect(html).toContain('排队消息发送失败：第二条派发失败')
    expect(html).toContain('data-testid="queued-input-dispatch-error"')
    expect(html).toContain('role="alert"')
    expect(html).not.toContain('已排队')
  })

  it('取消按钮把 queueItemId 原样回调给 onCancel（源码守卫）', () => {
    const repoRoot = resolve(__dirname, '../../../../..')
    const src = readFileSync(
      join(repoRoot, 'src/renderer/src/components/chat/QueuedInputPanel.tsx'),
      'utf8'
    )
    expect(src).toContain('onClick={() => void onCancel(item.queueItemId)}')
  })
})
