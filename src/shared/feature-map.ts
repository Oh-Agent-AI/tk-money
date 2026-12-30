/**
 * Versioned Project Feature Map — shared contracts, pure validation helpers,
 * and canonical hashing rules (Work Package A).
 *
 * Keep this file free of Node built-ins and Zod: both tsconfig.node.json and
 * tsconfig.web.json compile src/shared.
 *
 * Security boundary:
 * - Feature maps are strictly declarative JSON / Markdown data under
 *   <projectDir>/verification/features/.
 * - No arbitrary shell commands, JavaScript, eval expressions, or external URLs
 *   are allowed in map content.
 */

export const PROJECT_FEATURE_MAP_SCHEMA = 'project-feature-map/v1' as const
export const FEATURE_MAP_RELATIVE_DIR = 'verification/features' as const

export const FEATURE_MAP_LIMITS = {
  maxFileBytes: 256 * 1024,
  maxTotalBytes: 2 * 1024 * 1024,
  maxFiles: 64,
  maxDirectoryDepth: 4,
  maxChecksPerMap: 100,
  maxStepsPerCheck: 40,
  maxAssertionsPerCheck: 40,
  maxEvidenceRequirementsPerCheck: 16,
  maxStepTimeoutMs: 15_000
} as const

export type FeatureMapAppType = 'web' | 'desktop' | 'api' | 'workflow' | 'general'
export type FeatureMapRunnerKind = 'playwright_loopback' | 'manual_or_agent'

export type FeatureMapStepAction =
  | 'navigate'
  | 'click'
  | 'fill'
  | 'select'
  | 'submit'
  | 'cancel'
  | 'reload'
  | 'wait'
  | 'observe'

export const FEATURE_MAP_STEP_ACTIONS: readonly FeatureMapStepAction[] = [
  'navigate',
  'click',
  'fill',
  'select',
  'submit',
  'cancel',
  'reload',
  'wait',
  'observe'
]

export type FeatureMapAssertionKind =
  | 'text_visible'
  | 'text_absent'
  | 'element_visible'
  | 'element_hidden'
  | 'url_path'
  | 'value_equals'
  | 'count_equals'
  | 'persisted_after_reload'
  | 'state_label'
  | 'custom_observation'

export const FEATURE_MAP_ASSERTION_KINDS: readonly FeatureMapAssertionKind[] = [
  'text_visible',
  'text_absent',
  'element_visible',
  'element_hidden',
  'url_path',
  'value_equals',
  'count_equals',
  'persisted_after_reload',
  'state_label',
  'custom_observation'
]

export type FeatureMapEvidenceKind =
  | 'screenshot'
  | 'dom_snapshot'
  | 'assertion_log'
  | 'evidence_manifest'
  | 'network_summary'
  | 'observation_note'

export const FEATURE_MAP_EVIDENCE_KINDS: readonly FeatureMapEvidenceKind[] = [
  'screenshot',
  'dom_snapshot',
  'assertion_log',
  'evidence_manifest',
  'network_summary',
  'observation_note'
]

export interface FeatureMapEntrypoint {
  /** Relative route path starting with '/', e.g. '/' or '/orders/new'. */
  route: string
  surface?: string
  method?: 'GET' | 'POST' | 'UI' | 'IPC'
  description?: string
}

export interface FeatureMapStep {
  action: FeatureMapStepAction
  /** Relative route for navigate, or bounded safe CSS/id/data-testid selector for UI steps. */
  target?: string
  value?: string
  label?: string
  expectedUrlPath?: string
  timeoutMs?: number
}

export interface FeatureMapAssertion {
  kind: FeatureMapAssertionKind
  target?: string
  expected?: string | number | boolean
  description: string
}

export interface FeatureMapEdgeBehaviors {
  exception: string
  cancellation: string
  persistence: string
}

export interface FeatureMapEvidenceRequirement {
  kind: FeatureMapEvidenceKind
  required: boolean
  description?: string
  redactSensitive?: boolean
}

export interface FeatureMapCheck {
  id: string
  title: string
  entry: FeatureMapEntrypoint
  preconditions: string[]
  steps: FeatureMapStep[]
  assertions: FeatureMapAssertion[]
  edgeBehaviors: FeatureMapEdgeBehaviors
  evidenceRequirements: FeatureMapEvidenceRequirement[]
  runner?: FeatureMapRunnerKind
}

export interface ProjectFeatureMapDocument {
  schema: typeof PROJECT_FEATURE_MAP_SCHEMA
  mapId: string
  version: string
  title: string
  description?: string
  appType?: FeatureMapAppType
  /** Explicit host-only candidate serving, limited to a single immutable HTML artifact. */
  candidateProvisioning?: { kind: 'single_html_artifact' }
  checks: FeatureMapCheck[]
}

export interface LoadedProjectFeatureMap extends ProjectFeatureMapDocument {
  /** Relative POSIX path inside <projectDir>/verification/features/, e.g. 'orders-smoke.json'. */
  sourcePath: string
  sourceFormat: 'json' | 'md'
  /** Stable canonical SHA-256 hex digest of the validated map definition (and MD notes if present). */
  definitionHash: string
  bytes: number
  /** Normalized markdown notes (data only) when loaded from a .md map file. */
  notes?: string
}

export interface FeatureMapDiagnostic {
  code:
    | 'FEATURE_MAP_PATH_ESCAPE'
    | 'FEATURE_MAP_SYMLINK_FORBIDDEN'
    | 'FEATURE_MAP_FILE_TOO_LARGE'
    | 'FEATURE_MAP_TOTAL_SIZE_EXCEEDED'
    | 'FEATURE_MAP_FILE_LIMIT_EXCEEDED'
    | 'FEATURE_MAP_DEPTH_EXCEEDED'
    | 'FEATURE_MAP_UNSUPPORTED_FORMAT'
    | 'FEATURE_MAP_PARSE_ERROR'
    | 'FEATURE_MAP_SCHEMA_INVALID'
    | 'FEATURE_MAP_SCRIPT_FORBIDDEN'
    | 'FEATURE_MAP_DUPLICATE_CHECK_ID'
    | 'FEATURE_MAP_DUPLICATE_MAP_ID'
    | 'FEATURE_MAP_NOT_FOUND'
    | 'FEATURE_MAP_DRIFT'
    | 'FEATURE_MAP_CHECK_NOT_FOUND'
    | 'FEATURE_MAP_PROJECT_DIR_MISSING'
  severity: 'error' | 'warning'
  sourcePath?: string
  mapId?: string
  message: string
}

export interface ProjectFeatureMapSummary {
  mapId: string
  version: string
  title: string
  description?: string
  appType?: FeatureMapAppType
  candidateProvisioning?: { kind: 'single_html_artifact' }
  sourcePath: string
  sourceFormat: 'json' | 'md'
  definitionHash: string
  checkIds: string[]
  checkCount: number
  runners: FeatureMapRunnerKind[]
}

export interface ProjectFeatureMapQueryInput {
  mapId?: string
  checkIds?: string[]
  relativePath?: string
  includeChecks?: boolean
}

export interface ProjectFeatureMapQueryResult {
  available: boolean
  status: 'ok' | 'absent' | 'invalid'
  projectId: string
  featuresDir: string | null
  maps: ProjectFeatureMapSummary[]
  selectedMap: LoadedProjectFeatureMap | null
  matchedChecks: FeatureMapCheck[]
  /** Ready-to-use explicit opt-in binding snippet for reviewTarget when selectedMap is resolved. */
  reviewTargetBinding: {
    checkDefinitionId: string
    checkIds: string[]
    featureMap: {
      mapId: string
      version: string
      definitionHash: string
      sourcePath: string
    }
  } | null
  diagnostics: FeatureMapDiagnostic[]
  reason?: string
}

export const FEATURE_MAP_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/
export const FEATURE_MAP_HASH_REGEX = /^[a-f0-9]{64}$/i

/** Keys forbidden anywhere inside a feature map to prevent executable payloads. */
export const FORBIDDEN_FEATURE_MAP_KEYS: ReadonlySet<string> = new Set([
  'script',
  'scripts',
  'eval',
  'exec',
  'command',
  'commands',
  'shell',
  'js',
  'javascript',
  'code',
  'function',
  'handler',
  'pageEvaluate',
  'evaluate'
])

/** Relative route check: must start with '/', never protocol-relative '//', never javascript:/data:/http(s):. */
export function isSafeFeatureMapRoute(route: string): boolean {
  const trimmed = route.trim()
  if (!trimmed || trimmed.length > 512) return false
  if (trimmed.includes('\0') || /[\r\n]/.test(trimmed)) return false
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return false
  if (/^(?:javascript|data|vbscript|file|http|https):/i.test(trimmed)) return false
  if (trimmed.includes('\\')) return false
  return true
}

/**
 * Safe CSS / id / data-testid selector validator for declarative Playwright steps.
 * Rejects eval/function engines, javascript: schemes, and excessively long strings.
 */
export function isSafeFeatureMapSelector(selector: string): boolean {
  const trimmed = selector.trim()
  if (!trimmed || trimmed.length > 256) return false
  if (trimmed.includes('\0') || /[\r\n]/.test(trimmed)) return false
  if (/\b(?:javascript|vbscript|data)\s*:/i.test(trimmed)) return false
  if (/>>\s*(?:_?eval|js|function)\s*=/i.test(trimmed)) return false
  if (/\b(?:eval|Function|window\.|document\.)\b/.test(trimmed)) return false
  // Allow standard CSS selector chars: letters, digits, #, ., -, _, :, [, ], =, ', ", spaces, >, +, ~, *, comma, parens
  return /^[a-zA-Z0-9#.\-_:\[\]='"\s>+~*,()\/]+$/.test(trimmed)
}

/** Validates a normalized relative POSIX path inside verification/features/. */
export function isSafeFeatureMapSourcePath(relativePath: string): boolean {
  const trimmed = relativePath.trim()
  if (!trimmed || trimmed.length > 256) return false
  if (trimmed.includes('\0') || trimmed.includes('\\')) return false
  if (trimmed.startsWith('/') || /^[a-zA-Z]:/.test(trimmed)) return false
  const segments = trimmed.split('/')
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) return false
  return /\.(?:json|md)$/i.test(trimmed)
}

/** Recursively sort object keys (preserving array order) for deterministic canonical JSON. */
export function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJsonValue)
  if (!value || typeof value !== 'object') return value
  const record = value as Record<string, unknown>
  const entries = Object.entries(record)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, item]) => [key, canonicalizeJsonValue(item)])
  return Object.fromEntries(entries)
}

/** Checks if a feature map check requires structured evidence manifest / real browser artifacts to pass. */
export function checkRequiresStructuredEvidence(check: FeatureMapCheck): boolean {
  if (check.runner === 'playwright_loopback') return true
  return check.evidenceRequirements.some(
    (req) =>
      req.required &&
      (req.kind === 'screenshot' ||
        req.kind === 'dom_snapshot' ||
        req.kind === 'assertion_log' ||
        req.kind === 'evidence_manifest')
  )
}
