/**
 * 产物按项目隔离（TK-Money V1.5 · Workflow Kit V0.1 §2、§5；沿用 Rev 1.3 CF-02 的血缘要求）。
 *
 * 节点只能读取本项目的产物：引用属于其他项目，或用其他项目的同摘要产物伪造本项目引用，
 * 读取和缓存复用都拒绝并留下审计证据。摘要相同不等于来源相同，本项目独立产生的同摘要内容单独记录。
 * 纯内存实现，不依赖 node 内置模块；落库迁移与宿主只读摘要另行评估。
 */
import type { ArtifactRef, SchemaRef } from './kit-contract'

export interface ArtifactRecord extends ArtifactRef {
  readonly byteLength: number
}

export type ArtifactAccess =
  | { readonly status: 'ok'; readonly record: ArtifactRecord }
  | { readonly status: 'miss' }
  | {
      readonly status: 'rejected'
      readonly code: 'SCOPE_DENIED' | 'DANGLING_REF'
      readonly message: string
      readonly auditSeq: number
    }

export interface ArtifactScopeAuditEvent {
  readonly seq: number
  readonly projectId: string
  readonly action: 'read' | 'reuse'
  readonly schema: SchemaRef
  readonly sha256: string
  readonly code: 'SCOPE_DENIED' | 'DANGLING_REF'
  /** 被引用产物的实际归属；本项目中不存在时为 null。 */
  readonly ownerProjectId: string | null
}

/** 跨项目的内容摘要索引。命中不等于可用，取用前仍须核对项目。 */
export class ArtifactDigestIndex {
  private readonly records = new Map<string, ArtifactRecord[]>()

  add(record: ArtifactRecord): void {
    const key = `${record.schema}:${record.sha256}`
    this.records.set(key, [...(this.records.get(key) ?? []), record])
  }

  find(schema: SchemaRef, sha256: string): readonly ArtifactRecord[] {
    return this.records.get(`${schema}:${sha256}`) ?? []
  }
}

export class ProjectArtifactStore {
  private readonly own = new Map<string, ArtifactRecord>()
  private readonly auditEvents: ArtifactScopeAuditEvent[] = []

  constructor(
    readonly projectId: string,
    private readonly index = new ArtifactDigestIndex()
  ) {}

  put(record: ArtifactRecord): ArtifactRecord {
    if (record.projectId !== this.projectId) {
      throw new Error(`不能把项目 ${record.projectId} 的产物写入项目 ${this.projectId}`)
    }
    this.own.set(`${record.artifactId}@${record.version}`, record)
    this.index.add(record)
    return record
  }

  read(ref: ArtifactRef): ArtifactAccess {
    if (ref.projectId !== this.projectId) {
      return this.reject(
        'read',
        ref.schema,
        ref.sha256,
        'SCOPE_DENIED',
        `产物引用属于项目 ${ref.projectId}，项目 ${this.projectId} 无权读取`,
        ref.projectId
      )
    }
    const record = this.own.get(`${ref.artifactId}@${ref.version}`)
    if (!record || record.schema !== ref.schema || record.sha256 !== ref.sha256) {
      const owners = [...new Set(this.index.find(ref.schema, ref.sha256).map((hit) => hit.projectId))]
      const owner = owners.length > 0 ? owners.join('、') : null
      const detail = owner ? `；相同摘要的产物属于项目 ${owner}，不能引用` : ''
      return this.reject(
        'read',
        ref.schema,
        ref.sha256,
        'DANGLING_REF',
        `项目 ${this.projectId} 中没有与引用一致的产物（${ref.artifactId}@${ref.version}）${detail}`,
        owner
      )
    }
    return { status: 'ok', record }
  }

  /** 缓存复用：只复用本项目已登记的同摘要产物，命中后仍核对归属。 */
  reuse(schema: SchemaRef, sha256: string): ArtifactAccess {
    const hits = this.index.find(schema, sha256)
    const ownHit = hits.find((hit) => hit.projectId === this.projectId)
    if (ownHit) return { status: 'ok', record: ownHit }
    if (hits.length === 0) return { status: 'miss' }
    const owners = [...new Set(hits.map((hit) => hit.projectId))].join('、')
    return this.reject(
      'reuse',
      schema,
      sha256,
      'SCOPE_DENIED',
      `相同摘要的 ${schema} 产物属于项目 ${owners}，不能跨项目复用`,
      owners
    )
  }

  get audit(): readonly ArtifactScopeAuditEvent[] {
    return this.auditEvents
  }

  private reject(
    action: 'read' | 'reuse',
    schema: SchemaRef,
    sha256: string,
    code: 'SCOPE_DENIED' | 'DANGLING_REF',
    message: string,
    ownerProjectId: string | null
  ): ArtifactAccess {
    const seq = this.auditEvents.length + 1
    this.auditEvents.push({ seq, projectId: this.projectId, action, schema, sha256, code, ownerProjectId })
    return { status: 'rejected', code, message, auditSeq: seq }
  }
}
