import { DelegationRefusedError } from '../workflow/ade-execution-port'
import { GrantCheckError } from './protocol'

const packCodes = new Set([
  'PACK_TIMEOUT', 'PACK_RESOURCE_LIMIT', 'PACK_OUTPUT_LIMIT', 'PACK_STOP_UNCONFIRMED',
  'PACK_CANCELLED', 'PACK_SANDBOX_UNAVAILABLE', 'PACK_SANDBOX_BUSY', 'PACK_SANDBOX_FAILED',
  'PACK_RUNTIME_CHANGED', 'PACK_TOOL_EXIT', 'PACK_INPUT_INVALID', 'PACK_OUTPUT_INVALID',
  'PACK_SUBJECT_INVALID', 'PACK_FINGERPRINT_INVALID', 'PACK_DISPATCH_BLOCKED',
  'PACK_HOST_APPROVAL_CHANGED', 'PACK_APPROVAL_INVALID', 'PACK_TASK_NOT_APPROVED',
  'PACK_TOOL_NOT_AUTHORIZED', 'PACK_SEAL_REQUIRED', 'PACK_UNIQUE_OUTPUT_INVALID'
])
const workflowStates = new Set(['running', 'waiting_review', 'needs_review', 'completed', 'failed', 'cancelled'])
const sourceCodes = new Set(['PACK_ARTIFACT_INVALID', 'PACK_ASSET_INVALID'])
const modelCodes = new Set([
  'PACK_TEXT_ROUTE_INVALID', 'PACK_TEXT_ROUTE_UNAVAILABLE', 'PACK_TEXT_BINDING_MISMATCH',
  'PACK_TEXT_RUNTIME_MISMATCH', 'PACK_TEXT_RUN_INVALID', 'PACK_TEXT_RUN_CHANGED',
  'PACK_TEXT_ROUTE_CHANGED', 'PACK_TEXT_SESSION_INVALID', 'PACK_TEXT_REQUEST_LIMIT',
  'PACK_TEXT_CREDENTIAL_UNAVAILABLE', 'PACK_TEXT_REPLY_INVALID', 'PACK_TEXT_MODEL_MISMATCH',
  'PACK_TEXT_TIMEOUT', 'PACK_TEXT_CANCELLED', 'PACK_TEXT_TRANSPORT_FAILED', 'PACK_TEXT_HTTP_REJECTED',
  'PACK_TEXT_RESPONSE_LIMIT', 'PACK_MODEL_OUTPUT_LIMIT', 'PACK_MODEL_OUTPUT_INVALID',
  'PACK_REVIEWER_BINDING_REQUIRED', 'PACK_REVIEWER_ROUTE_CHANGED', 'PACK_REVIEWER_MODEL_CHANGED',
  'PACK_AGENT_EVIDENCE_REQUIRED', 'PACK_AUTHOR_RECEIPT_REQUIRED', 'PACK_AGENT_UNAVAILABLE',
  'SESSION_OPEN_FAILED', 'REVIEWER_ROUTE_CHANGED', 'REVIEWER_BINDING_REQUIRED'
])

function errorToken(error: unknown, kind: 'policy' | 'workflow' | 'message' = 'message'): string {
  try {
    if (!(error instanceof Error)) return ''
    const key = kind === 'workflow' && error instanceof DelegationRefusedError ? 'code' :
      kind === 'policy' && error instanceof GrantCheckError ? 'reason' : 'message'
    const value = Object.getOwnPropertyDescriptor(error, key)?.value
    if (key === 'reason') return value === 'expired' ? 'GRANT_EXPIRED' : 'GRANT_SCOPE_OR_TIME'
    return typeof value === 'string' ? value : ''
  } catch {
    return ''
  }
}

export class FirstFailure {
  private first?: string

  policy(error: unknown) {
    if (this.first) return
    switch (errorToken(error, 'policy')) {
      case 'REVOKED': this.first = 'policy.revoked'; return
      case 'CLOCK_CHANGED': this.first = 'policy.clock_changed'; return
      case 'STALE_AUTHORITY': this.first = 'policy.stale'; return
      case 'GRANT_EXPIRED': this.first = 'policy.expired'; return
      case 'GRANT_SCOPE_OR_TIME':
      case 'AUTHORITY_CHANGED':
      case 'SIGNATURE': this.first = 'policy.authority_mismatch'; return
      default: this.first = 'policy.unavailable'
    }
  }

  workflow(error: unknown, state: unknown) {
    if (this.first) return
    const code = errorToken(error, 'workflow')
    const suffix = typeof state === 'string' && workflowStates.has(state) ? state : 'other_state'
    if (packCodes.has(code)) this.first = 'pack.' + code + '.' + suffix
    else if (sourceCodes.has(code)) this.first = 'source.' + code + '.' + suffix
    else if (modelCodes.has(code)) this.first = 'model.' + code + '.' + suffix
    else this.first = 'workflow.' + suffix
  }

  fixture(error: unknown) {
    if (this.first) return
    switch (errorToken(error)) {
      case 'RUN_CORRELATION': this.first = 'fixture.run_correlation'; return
      case 'FIXTURE_OUTPUT': this.first = 'fixture.output'; return
      case 'WORKFLOW_RECEIPT': this.first = 'fixture.workflow_receipt'; return
      default: this.first = 'fixture.other'
    }
  }

  modelRequest(error: unknown) {
    this.first ??= errorToken(error) === 'FIXTURE_MODEL' ? 'model.fixture_model' : 'model.fixture_request'
  }

  deadline() { this.first ??= 'fixture.deadline' }
  revision() { this.first ??= 'fixture.revision' }
  consumption() { this.first ??= 'policy.consumption_unconfirmed' }
  runLink() { this.first ??= 'other.run_link' }

  unknownLine() {
    return 'R33_UNKNOWN ' + (this.first ?? 'other.unclassified')
  }
}
