const openStateByKey = new Map<string, boolean>()

export function getRememberedOpen(key: string | undefined, fallback: boolean): boolean {
  if (!key) return fallback
  return openStateByKey.get(key) ?? fallback
}

export function setRememberedOpen(key: string | undefined, open: boolean): void {
  if (!key) return
  openStateByKey.set(key, open)
}

export function clearDisclosureStateForTests(): void {
  openStateByKey.clear()
}
