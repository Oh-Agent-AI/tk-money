export interface StagedArtifactExpectation {
  sha256: string
  sizeBytes: number
  mode?: string
}

export interface StagedAgentInteractionLock {
  lockVersion: number
  protocolVersion: string
  implementation: string
  version: string
  sourceCommit: string
  entryFile: string
  artifacts: Record<string, StagedArtifactExpectation>
}

export const REPO_ROOT: string
export const DEFAULT_LOCK_PATH: string
export function sha256Buffer(buf: Uint8Array): string
export function loadAgentInteractionLock(lockPath?: string): StagedAgentInteractionLock
export function verifyStagedAgentInteraction(outDir: string, lock: StagedAgentInteractionLock): { ok: true; entryFile: string }
export function stageAgentInteraction(input: {
  fromDir: string | null
  outDir?: string
  lock: StagedAgentInteractionLock
}): { ok: true; entryFile: string }
