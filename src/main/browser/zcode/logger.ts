/**
 * Debug logging is intentionally dropped in the TK-Money adapter.
 * The upstream module only used logger.debug for diagnostics; adding page data
 * or locator details to host logs is unnecessary for this slice.
 */
export const logger = {
  debug: (_message: string, ..._args: unknown[]): void => undefined
}
