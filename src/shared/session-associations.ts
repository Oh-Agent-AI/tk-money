export type SessionAssociationMode = 'summary' | 'read_only'

export interface SessionAssociationSourceRef {
  sessionId: string
  seq: number
}

export interface SessionAssociationView {
  id: string
  projectId: string
  sessionId: string
  sessionTitle: string
  memberId: string
  memberName: string
  mode: SessionAssociationMode
  summary: string
  sourceMessageRefs: SessionAssociationSourceRef[]
  createdAt: string
  revokedAt: string | null
}

export interface SessionAssociationEventView {
  seq: number
  role: 'user' | 'agent'
  text: string
  createdAt: string
}

export interface SessionAssociationReadView extends SessionAssociationView {
  events: SessionAssociationEventView[]
}

export interface CreateSessionAssociationInput {
  projectId: string
  sessionId: string
  mode: string
}
