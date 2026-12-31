/** Versioned Pack data under a trusted project root. */
export interface PackIdentity {
  readonly id: string
  readonly version: string
}

export interface PackRef extends PackIdentity {
  readonly manifestHash: string
  /** Binds the raw manifest and lock; the lock in turn binds every referenced file. */
  readonly contentHash: string
}

export interface ProjectPackCandidateRequest extends PackIdentity {
  readonly projectId: string
}

export type PackCandidateStatus = { readonly status: 'needs_you' } & (
  | {
      readonly candidate: PackRef
      readonly reasons: readonly ['PACK_OPERATOR_AUTHORIZATION_REQUIRED', 'PACK_WORKER_UNAVAILABLE']
    }
  | {
      readonly candidate: null
      readonly reasons: readonly ['PACK_CANDIDATE_UNVERIFIED']
    }
)

export interface PackManifest extends PackIdentity {
  readonly manifestVersion: 1
  readonly hostApi: '1'
  readonly license: string
  readonly kits: readonly string[]
  readonly skills?: ReadonlyArray<PackIdentity & { readonly path: string }>
  readonly schemas?: ReadonlyArray<{ readonly id: string; readonly path: string }>
  readonly tools?: readonly PackTool[]
  readonly agents?: readonly PackAgent[]
  readonly data?: readonly string[]
  readonly lock: 'lock.json'
}

export interface PackLockedFile {
  readonly path: string
  readonly sha256: string
}

export interface PackLock {
  readonly lockVersion: 1
  readonly hostApi: '1'
  readonly files: readonly PackLockedFile[]
}

export interface PackSnapshot {
  readonly ref: PackRef
  readonly lockHash: string
  readonly manifest: PackManifest
  readonly files: readonly PackLockedFile[]
}

/** Supplied by the trusted host. Retain disabled approvals to detect version reuse. */
export interface PackInstallApproval {
  readonly projectId: string
  readonly approvedBy: string
  readonly enabled: boolean
  readonly pack: PackRef
}

/** Exact model wire schema and (for review) direct input from the writer node. */
export interface PackAgent {
  readonly step: string
  readonly outputSchema: string
  readonly authorInput?: string
}

/** Host-owned projection of a direct string field from a published JSON string output. */
export interface PackContentFingerprint {
  readonly sourceOutput: string
  readonly field: string
  readonly digestPort: string
  readonly algorithm: 'strip-punctuation-js-whitespace-lowercase-sha256'
}

/** Pure isolated invocation. Pack values are staged as bytes, never host paths. */
export interface PackTool extends PackIdentity {
  readonly kind: 'tool' | 'validator'
  readonly path: string
  /** Host-managed runtime identity and pinned build digest. */
  readonly runtime: string
  readonly runtimeHash?: string
  readonly argv: readonly string[]
  readonly artifacts?: Readonly<Record<string, string>>
  /** Inputs staged as strict UTF-8 instead of parsed JSON, with the same reference and schema checks. */
  readonly textArtifacts?: readonly string[]
  /** A validator can seal a scalar workflow input instead of a staged artifact. */
  readonly valueSubject?: { readonly input: string; readonly output: string }
  /** Read-only clock snapshot supplied by the host, in milliseconds. */
  readonly clock?: true
  /** Host-generated quality receipt output port. */
  readonly receipt?: string
  /** Host-generated digest ports to compare within this project's Kit lineage. */
  readonly contentFingerprints?: readonly PackContentFingerprint[]
  /** Validator target. Must name an exact staged artifact input. */
  readonly subject?: string
  readonly outputSchema: string
  readonly timeoutMs: number
}
