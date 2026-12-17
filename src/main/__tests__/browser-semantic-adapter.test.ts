import { describe, expect, it, vi } from 'vitest'
import {
  createZCodeControlledView,
  executeSemanticLocatorAction,
  parseSemanticElements
} from '../browser/semantic-adapter'

describe('semantic snapshot parsing', () => {
  it('parses role, decoded accessible name and aria-ref while deduplicating refs', () => {
    const raw = [
      '- generic [active] [ref=e1]:',
      '  - button "Say \\"hi\\"" [ref=e2]',
      '  - heading "Example" [level=1] [ref=e3]',
      '  - img "Picture" [ref=e2]',
      '  - textbox "Search query" [ref=e4]: value',
      '  - text: not an element ref [ref=e5]'
    ].join('\n')
    const elements = parseSemanticElements(raw)
    expect(elements).toEqual([
      { internalRef: 'e1', role: 'generic', name: '' },
      { internalRef: 'e2', role: 'button', name: 'Say "hi"' },
      { internalRef: 'e3', role: 'heading', name: 'Example' },
      { internalRef: 'e4', role: 'textbox', name: 'Search query' },
      { internalRef: 'e5', role: 'text', name: '' }
    ])
  })

  it('ignores lines without a numeric Playwright ref', () => {
    expect(parseSemanticElements('- button "No ref"\n- generic [ref=bad]')).toEqual([])
  })

  it('discloses iframe text in the tree but never issues an actionable ref for its wrapper', () => {
    expect(parseSemanticElements('- iframe "Third party frame" [ref=e9]\n- button "Safe" [ref=e10]')).toEqual([
      { internalRef: 'e10', role: 'button', name: 'Safe' }
    ])
  })
})

describe('ZCode ControlledView adapter', () => {
  it('forwards CDP sessionId and evaluates scripts in a user-gesture context', async () => {
    const sendCommand = vi.fn(async () => ({ value: 1 }))
    const executeJavaScript = vi.fn(async () => 'ok')
    const webContents = {
      loadURL: vi.fn(async () => undefined),
      getURL: () => 'https://example.com/',
      getTitle: () => 'Example',
      navigationHistory: { canGoBack: () => false, canGoForward: () => false, goBack: vi.fn(), goForward: vi.fn() },
      reload: vi.fn(),
      executeJavaScript,
      sendInputEvent: vi.fn()
    }
    const view = createZCodeControlledView(webContents as any, { sendCommand, release: vi.fn() } as any)
    await view.cdp.send('Runtime.evaluate', { expression: '1' }, 'session-7')
    expect(sendCommand).toHaveBeenCalledWith('Runtime.evaluate', { expression: '1' }, 'session-7')
    await view.webContents.executeJavaScript('document.title')
    expect(executeJavaScript).toHaveBeenCalledWith('document.title', true)
    expect(view.webContents.getURL()).toBe('https://example.com/')
  })

  it('rejects evaluate, raw selectors and unsupported wait conditions at the host boundary', async () => {
    const view = {} as any
    const evaluate = {
      name: 'locator' as const,
      operation: 'evaluate' as const,
      selector: 'aria-ref=e1',
      expression: 'document.cookie'
    }
    await expect(executeSemanticLocatorAction(view, evaluate, 1_000)).rejects.toThrow('SEMANTIC_ACTION_NOT_ALLOWED')
    await expect(executeSemanticLocatorAction(view, {
      name: 'locator', operation: 'click', selector: 'button'
    }, 1_000)).rejects.toThrow('SEMANTIC_ACTION_NOT_ALLOWED')
    await expect(executeSemanticLocatorAction(view, {
      name: 'locator', operation: 'waitFor', selector: 'aria-ref=e1', state: 'attached'
    }, 1_000)).rejects.toThrow('SEMANTIC_ACTION_NOT_ALLOWED')
  })
})
