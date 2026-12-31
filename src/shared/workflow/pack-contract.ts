/** R1 accepts data-only packs under a trusted project root. */
export interface PackIdentity {
  readonly id: string
  readonly version: string
}

export interface PackRef extends PackIdentity {
  readonly manifestHash: string
  /** Binds the raw manifest and lock; the lock in turn binds every referenced file. */
  readonly contentHash: string
}

export interface PackManifest extends PackIdentity {
  readonly manifestVersion: 1
  readonly hostApi: '1'
  readonly license: string
  readonly kits: readonly string[]
  readonly skills?: ReadonlyArray<PackIdentity & { readonly path: string }>
  readonly schemas?: ReadonlyArray<{ readonly id: string; readonly path: string }>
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
