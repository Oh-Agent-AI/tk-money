/**
 * Narrow local types for the ZCode browser slices vendored by TK-Money.
 *
 * Upstream: ZCode 82a618d, packages/shared (BrowserPlaywrightAction et al).
 * Only the fields consumed by the selected locator implementation are kept.
 * This file was created for TK-Money; it is licensed under Apache-2.0.
 */

export type BrowserKeyModifier = 'Alt' | 'Control' | 'ControlOrMeta' | 'Meta' | 'Shift'
export type BrowserMouseButton = 'left' | 'right' | 'middle'
export type BrowserPlaywrightModifier = BrowserKeyModifier

/**
 * Closed host-side shape. Model tools never accept this object directly: the
 * host creates it from a previously issued opaque ref and a fixed operation.
 */
export interface BrowserPlaywrightLocatorAction {
  name: 'locator'
  operation:
    | 'click'
    | 'dblclick'
    | 'fill'
    | 'press'
    | 'selectOption'
    | 'setChecked'
    | 'downloadMedia'
    | 'evaluate'
    | 'count'
    | 'allTextContents'
    | 'isVisible'
    | 'isEnabled'
    | 'waitFor'
    | 'textContent'
    | 'innerText'
    | 'getAttribute'
  selector: string
  value?: string
  force?: boolean
  replace?: boolean
  button?: BrowserMouseButton
  modifiers?: BrowserPlaywrightModifier[]
  checked?: boolean
  state?: 'attached' | 'detached' | 'visible' | 'hidden'
  attribute?: string
  selections?: unknown[]
  arg?: unknown
  expressionKind?: 'function' | 'expression'
  expression?: string
}

export type BrowserPlaywrightAction = BrowserPlaywrightLocatorAction
