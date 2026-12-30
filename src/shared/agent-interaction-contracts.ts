import engineLock from '../../packaging/agent-interaction-lock.json'
import { z } from 'zod'

export const AGENT_INTERACTION_PROTOCOL_VERSION = 'agent-interaction/v1' as const
export type AgentInteractionProtocolVersion = typeof AGENT_INTERACTION_PROTOCOL_VERSION

export type AgentInteractionBackend = 'legacy' | 'agent-interaction-ts' | 'agent-interaction-rs'

export const AGENT_INTERACTION_PROTOCOL_SOURCE = {
  repository: engineLock.repository,
  commit: engineLock.sourceCommit,
  schemaFile: 'protocol/v1.schema.json',
  schemaSha256: engineLock.artifacts['protocol-v1.schema.json'].sha256,
  coreVersion: engineLock.coreVersion,
  adapterVersion: engineLock.adapterVersion,
  compatibility: 'backward-compatible within agent-interaction/v1; verified against sidecar server.ts and schema.ts at sourceCommit'
} as const

export const DEFAULT_CONTROL_FRAME_BYTES = 1_048_576
export const MAX_CONTROL_FRAME_BYTES = 8_388_608

export const STOP_STATES = ['requested', 'turn_ended', 'process_exited', 'tree_cleared', 'unknown'] as const
export type AgentInteractionStopState = (typeof STOP_STATES)[number]

export const ENGINE_FAILURE_KINDS = [
  'schema_incompatible',
  'rate_limited',
  'engine_not_installed',
  'engine_unavailable',
  'quota_exhausted',
  'auth_required',
  'permission_denied',
  'model_unavailable',
  'agent_execution_failed',
  'result_unknown',
  'timeout',
  'cancelled',
  'unknown'
] as const
export type AgentInteractionFailureKind = (typeof ENGINE_FAILURE_KINDS)[number]

export const PROTOCOL_ERROR_CODES = [
  'unsupported_version',
  'unknown_method',
  'invalid_params',
  'backpressure',
  'stale_generation',
  'session_not_found',
  'capability_unsupported',
  'engine_unavailable',
  'engine_not_installed',
  'auth_required',
  'permission_denied',
  'model_unavailable',
  'result_unknown',
  'process_exit_unproven',
  'internal_error'
] as const
export type AgentInteractionProtocolErrorCode = (typeof PROTOCOL_ERROR_CODES)[number]

export const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/)
const isoTimestampSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)

export const openToolCallSchema = z.object({
  providerToolCallId: z.string().min(1),
  toolName: z.string().min(1),
  status: z.enum(['unknown', 'running'])
})
export type AgentInteractionOpenToolCall = z.infer<typeof openToolCallSchema>

export const stopReceiptSchema = z.object({
  state: z.enum(STOP_STATES),
  openToolCalls: z.array(openToolCallSchema),
  lastConfirmedTurnId: z.string().nullable(),
  lastConfirmedTurnStatus: z.string().nullable(),
  evidenceRef: z.string().optional()
})
export type AgentInteractionStopReceipt = z.infer<typeof stopReceiptSchema>

export const resumeProofSchema = z.object({
  verifiedAt: isoTimestampSchema,
  method: z.enum(['thread_resume_rpc', 'session_load_rpc', 'journal_cursor', 'none']),
  detailRef: z.string().optional()
})
export type AgentInteractionResumeProof = z.infer<typeof resumeProofSchema>

export const sessionRecoverResultSchema = z.object({
  outcome: z.enum(['resumed', 'recreated', 'unrecoverable']),
  nativeSessionId: z.string().nullable(),
  resumeProof: resumeProofSchema,
  lastConfirmedTurnId: z.string().nullable(),
  lastConfirmedTurnStatus: z.string().nullable(),
  replayFromSeq: z.number().int().nonnegative(),
  openToolCalls: z.array(openToolCallSchema)
})
export type AgentInteractionRecoverResult = z.infer<typeof sessionRecoverResultSchema>

export const agentInteractionEventSchema = z.object({
  protocolVersion: z.literal(AGENT_INTERACTION_PROTOCOL_VERSION),
  runtimeId: z.string().min(1),
  backend: z.enum(['agent-interaction-ts', 'agent-interaction-rs']),
  coreVersion: z.string().min(1),
  adapterVersion: z.string().min(1),
  sessionId: z.string().min(1),
  nativeSessionId: z.string().nullable(),
  generation: z.string().min(1),
  turnId: z.string().nullable(),
  attemptId: z.string().nullable(),
  seq: z.number().int().min(1),
  observedAt: isoTimestampSchema,
  attribution: z.enum(['known', 'unknown']),
  kind: z.string().min(1),
  durable: z.boolean(),
  payload: z.unknown(),
  diagnosticRef: z.string().optional()
})
export type AgentInteractionEvent = z.infer<typeof agentInteractionEventSchema>

export const journalAckSchema = z.object({
  accepted: z.boolean(),
  deduplicated: z.boolean(),
  hostSeq: z.number().int().nonnegative()
})
export type AgentInteractionJournalAck = z.infer<typeof journalAckSchema>

export const runtimeModelsResultSchema = z.object({
  runtimeId: z.string().min(1),
  models: z.array(z.object({
    id: z.string().min(1),
    label: z.string(),
    provider: z.string().optional(),
    description: z.string().optional(),
    effortOptions: z.array(z.string()).optional(),
    defaultEffort: z.string().optional(),
    serviceTiers: z.array(z.string()).optional(),
    isDefault: z.boolean().optional()
  })),
  effortOptions: z.array(z.string())
})
export type AgentInteractionRuntimeModelsResult = z.infer<typeof runtimeModelsResultSchema>

export const approvalRequestSchema = z.object({
  requestId: z.string().min(1),
  sessionId: z.string().min(1),
  generation: z.string().min(1),
  attemptId: z.string().min(1),
  toolName: z.string().min(1),
  resourceRef: z.string(),
  paramsDigest: sha256HexSchema,
  grantVersion: z.union([z.string(), z.number()]),
  issuedAt: isoTimestampSchema,
  expiresAt: isoTimestampSchema,
  reasonSummary: z.string().optional(),
  toolKind: z.string().optional(),
  options: z.array(z.object({
    optionId: z.string().min(1),
    name: z.string(),
    kind: z.string().nullable().optional()
  })).optional(),
  // sidecar 已脱敏的 ACP toolCall 事实；rawInput 只作不可信权限绑定评估输入，不执行其中内容
  toolCall: z.object({
    kind: z.string().optional(),
    title: z.string().optional(),
    rawInput: z.unknown().optional()
  }).optional()
})
export type AgentInteractionApprovalRequest = z.infer<typeof approvalRequestSchema>

export const approvalDecisionSchema = z.object({
  decision: z.enum(['allow_once', 'allow_session', 'reject', 'cancel']),
  requestId: z.string().min(1),
  generation: z.string().min(1),
  paramsDigest: sha256HexSchema,
  grantVersion: z.union([z.string(), z.number()]).optional(),
  optionId: z.string().min(1).optional()
})
export type AgentInteractionApprovalDecision = z.infer<typeof approvalDecisionSchema>

export const hostMcpServerInputSchema = z.object({
  name: z.string().min(1),
  url: z.string().min(1),
  token: z.string().optional()
})
export type AgentInteractionHostMcpServer = z.infer<typeof hostMcpServerInputSchema>

export const initializeResultSchema = z.object({
  protocolVersion: z.literal(AGENT_INTERACTION_PROTOCOL_VERSION),
  backend: z.enum(['agent-interaction-ts', 'agent-interaction-rs']),
  coreVersion: z.string().min(1),
  adapterVersion: z.string().min(1),
  capabilities: z.object({
    runtimes: z.array(z.object({
      runtimeId: z.string().min(1),
      supported: z.boolean(),
      adapterVersion: z.string(),
      engineVersion: z.string().nullable(),
      capabilities: z.record(z.unknown()),
      coreVersion: z.string()
    })),
    protocolFeatures: z.record(z.unknown()),
    frameLimits: z.object({
      defaultControlBytes: z.number().int().positive(),
      maxControlBytes: z.number().int().positive()
    })
  })
})
export type AgentInteractionInitializeResult = z.infer<typeof initializeResultSchema>

export const sessionOpenResultSchema = z.object({
  sessionId: z.string().min(1),
  generation: z.string().min(1),
  nativeSessionId: z.string().nullable(),
  backend: z.enum(['agent-interaction-ts', 'agent-interaction-rs']),
  coreVersion: z.string().min(1),
  adapterVersion: z.string().min(1),
  engineVersion: z.string().nullable(),
  hostMcp: z.object({
    status: z.enum(['not_configured', 'ready', 'pending', 'failed']),
    toolCount: z.number().int().nonnegative().nullable()
  }),
  modelUsed: z.string().nullable().optional(),
  launch: z.unknown().optional()
})
export type AgentInteractionSessionOpenResult = z.infer<typeof sessionOpenResultSchema>

export const agentInteractionTokenUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative().optional(),
  cachedInputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  reasoningOutputTokens: z.number().int().nonnegative().optional(),
  totalTokens: z.number().int().nonnegative().optional(),
  contextWindow: z.number().int().nonnegative().optional()
})
export type AgentInteractionWireTokenUsage = z.infer<typeof agentInteractionTokenUsageSchema>

export type AgentInteractionMcpHandshakeParams = {
  sessionId: string
  nativeSessionId?: string
}

export const sessionSendResultSchema = z.object({
  sessionId: z.string().min(1),
  generation: z.string().min(1),
  attemptId: z.string().min(1),
  accepted: z.boolean(),
  nativeTurnId: z.string().nullable(),
  deduplicated: z.boolean().optional(),
  cancelledBeforeDispatch: z.boolean().optional()
})
export type AgentInteractionSessionSendResult = z.infer<typeof sessionSendResultSchema>

export function canDisplaySafeStopped(state: AgentInteractionStopState): boolean {
  return state === 'tree_cleared'
}

export function isSafeStopReceiptForDisplay(receipt: AgentInteractionStopReceipt): boolean {
  return canDisplaySafeStopped(receipt.state)
}
