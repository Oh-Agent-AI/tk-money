import { randomUUID } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'
import { debuglog } from 'node:util'
import { z } from 'zod'
import type { AgentRole, AgentSession, AgentSessionSendResult } from '../../shared/contracts'
import type { AdeStore } from '../db/store'
import { digestOf } from '../workflow/canonical'
import { parsePackJson } from '../workflow/pack-manifest'
import type { AgentSendOptions } from './service'
import type { AgentRunStopResult } from './stop-result'

export const RESTRICTED_TEXT_RUNTIME = 'local_builtin' as const
const PROTOCOL = 'openai-chat-text/v1'
const MAX_BYTES = 256 * 1024
const MAX_TIMEOUT_MS = 120_000
const DEFAULT_OUTPUT_TOKENS = 8192
const MAX_APPROVED_OUTPUT_TOKENS = 16_384

export interface ApprovedTextRoute {
  readonly id: string
  readonly revision: number
  readonly approvedBy: string
  readonly enabled: boolean
  readonly projectId: string
  readonly role: AgentRole
  readonly provider: 'openai-chat-text/v1'
  readonly model: string
  readonly timeoutMs?: number
  /** Optional operator-owned route capability and authorized ceiling, not agent-supplied. */
  readonly outputBudget?: { readonly maxOutputTokens: number; readonly modelMaxOutputTokens: number; readonly authorizedMaxOutputTokens: number }
  /** Exact URL with a literal IP. For TLS, the certificate must cover that IP. */
  readonly url: string
  readonly allowPlainHttp?: boolean
  /** Trusted synthetic responder on a private Unix socket. No TCP fallback. */
  readonly fixtureSocket?: string
  /** Host-only resolver, called at dispatch. Rotate the route revision when its configuration changes. */
  readonly credential?: () => string
}

const count = z.number().int().nonnegative().safe()
const outputBudgetSchema = z.object({
  maxOutputTokens: z.number().int().positive().max(MAX_APPROVED_OUTPUT_TOKENS),
  modelMaxOutputTokens: z.number().int().positive().safe(),
  authorizedMaxOutputTokens: z.number().int().positive().safe()
}).strict().refine(budget => budget.maxOutputTokens <= Math.min(budget.modelMaxOutputTokens, budget.authorizedMaxOutputTokens))
const metric = z.number().finite().nonnegative()
// Strata's documented llama.cpp-compatible timing envelope is transport metadata only.
// Do not pass any of these values (or reasoning text) into the output or receipt.
const timings = z.object({
  cache_n: count,
  prompt_n: count,
  prompt_ms: metric,
  prompt_per_token_ms: metric.nullable(),
  prompt_per_second: metric.nullable(),
  predicted_n: count,
  predicted_ms: metric.nullable(),
  predicted_per_token_ms: metric.nullable(),
  predicted_per_second: metric.nullable(),
  draft_n: count.optional(),
  draft_n_accepted: count.optional()
}).strict()
const reply = z.object({
  id: z.string().min(1),
  object: z.literal('chat.completion'),
  created: count,
  model: z.string(),
  system_fingerprint: z.string().nullable().optional(),
  service_tier: z.string().nullable().optional(),
  timings: timings.optional(),
  choices: z.tuple([z.object({
    index: z.literal(0),
    finish_reason: z.literal('stop'),
    logprobs: z.null().optional(),
    message: z.object({
      role: z.literal('assistant'),
      content: z.string().min(1),
      reasoning_content: z.string().max(MAX_BYTES).optional(),
      refusal: z.null().optional()
    }).strict()
  }).strict()]),
  usage: z.object({
    prompt_tokens: count,
    completion_tokens: count,
    total_tokens: count,
    prompt_tokens_details: z.object({ cached_tokens: count.optional() }).strict().nullable().optional(),
    completion_tokens_details: z.object({ reasoning_tokens: count.optional() }).strict().nullable().optional()
  }).strict().nullable().optional()
}).strict()

/** Only fixed categories from untrusted envelopes. No property names, provider values,
 * raw text, Zod messages or credentials are retained in a failure receipt. The strict
 * reply schema remains the only successful decoding path. */
function decodeReply(bytes: Buffer) {
  let value: unknown
  try { value = parsePackJson(bytes) } catch { throw Error('PACK_TEXT_REPLY_JSON_INVALID') }
  const parsed = reply.safeParse(value)
  if (parsed.success) return parsed.data
  if (parsed.error.issues.some(issue => issue.code === 'unrecognized_keys')) throw Error('PACK_TEXT_REPLY_UNKNOWN_FIELDS')
  const choice = value && typeof value === 'object' && 'choices' in value && Array.isArray(value.choices) &&
    value.choices.length === 1 ? value.choices[0] : undefined
  if (choice && typeof choice === 'object') {
    if (choice.finish_reason === 'length') throw Error('PACK_TEXT_REPLY_TRUNCATED')
    if (choice.finish_reason !== 'stop') throw Error('PACK_TEXT_REPLY_FINISH_INVALID')
    const message = choice.message
    if (message && typeof message === 'object' &&
        (message.content === null || message.content === undefined || message.content === '')) {
      throw Error('PACK_TEXT_REPLY_CONTENT_MISSING')
    }
  }
  throw Error('PACK_TEXT_REPLY_SCHEMA_INVALID')
}

interface Turn {
  session: AgentSession
  hash: string
  controller: AbortController
  pending?: Promise<AgentSessionSendResult>
  dispatched: boolean
  responseComplete: boolean
}

function routeUrl(route: ApprovedTextRoute): URL {
  let url: URL
  try { url = new URL(route.url) } catch { throw Error('PACK_TEXT_ROUTE_INVALID') }
  const ip = url.hostname.replace(/^\[|\]$/g, '')
  const loopback = ip === '127.0.0.1' || ip === '::1'
  const privateV4 = isIP(ip) === 4 && /^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(ip)
  const plain = url.protocol === 'http:' && route.allowPlainHttp === true &&
    (loopback || (privateV4 && !route.credential))
  if (!isIP(ip) || url.href !== route.url || url.username || url.password || url.search || url.hash ||
      url.pathname === '/' || (url.protocol !== 'https:' && !plain)) throw Error('PACK_TEXT_ROUTE_INVALID')
  return url
}

/** One host-owned, stateless text turn. Never enters the ordinary AgentSessionService or a driver. */
export class RestrictedTextSessions {
  private readonly byRun = new Map<string, Turn>()

  constructor(
    private readonly store: AdeStore,
    private readonly routesFor: (projectId: string) => readonly ApprovedTextRoute[]
  ) {}

  resolve(projectId: string, role: AgentRole) {
    const routes = this.routesFor(projectId).filter((route) => route.projectId === projectId && route.role === role)
    const route = routes[0]
    if (routes.length !== 1 || !route || route.enabled !== true) throw Error('PACK_TEXT_ROUTE_UNAVAILABLE')
    if (route.provider !== PROTOCOL || !/^[a-zA-Z0-9._-]{1,96}$/.test(route.id) ||
        !Number.isSafeInteger(route.revision) || route.revision < 1 || !route.approvedBy.trim() ||
        !route.model.trim() || route.model.length > 256) throw Error('PACK_TEXT_ROUTE_INVALID')
    const url = routeUrl(route)
    if (route.fixtureSocket !== undefined &&
        (process.platform === 'win32' || url.href !== 'http://127.0.0.1/v1/chat/completions' || route.credential ||
         !route.fixtureSocket.startsWith('/') || !route.model.startsWith('fixture-'))) {
      throw Error('PACK_TEXT_ROUTE_INVALID')
    }
    const timeoutMs = route.timeoutMs ?? MAX_TIMEOUT_MS
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) throw Error('PACK_TEXT_ROUTE_INVALID')
    const budget = route.outputBudget === undefined ? undefined : outputBudgetSchema.safeParse(route.outputBudget)
    if (budget && !budget.success) throw Error('PACK_TEXT_OUTPUT_BUDGET_INVALID')
    const configuredBudget = budget?.data
    const maxOutputTokens = configuredBudget?.maxOutputTokens ?? DEFAULT_OUTPUT_TOKENS
    const binding = this.store.getRuntimeBinding(role, projectId)
    if (binding.scope !== 'project' || binding.agentRole !== role || binding.runtimeId !== RESTRICTED_TEXT_RUNTIME ||
        binding.modelOverride !== route.model || binding.endpointId || binding.effort) {
      throw Error('PACK_TEXT_BINDING_MISMATCH')
    }
    const hash = digestOf({
      protocol: PROTOCOL, url: url.href, binding, id: route.id, revision: route.revision,
      approvedBy: route.approvedBy, timeoutMs, authenticated: Boolean(route.credential),
      fixtureSocket: route.fixtureSocket,
      ...(configuredBudget === undefined ? {} : { outputBudget: configuredBudget })
    })
    return { url, hash, timeoutMs, maxOutputTokens, credential: route.credential, model: route.model, fixtureSocket: route.fixtureSocket }
  }

  openRestrictedForRun(runId: string, expectedHash: string): AgentSession {
    const run = this.store.getAgentRun(runId)
    const task = run && this.store.getTask(run.taskId)
    if (!run || !task || run.runtimeId !== RESTRICTED_TEXT_RUNTIME || run.triggeredBy !== 'workflow_delegation' ||
        run.status !== 'running' || task.projectId !== run.projectId || this.byRun.has(runId)) {
      throw Error('PACK_TEXT_RUN_INVALID')
    }
    const route = this.resolve(run.projectId, run.agentRole)
    if (route.hash !== expectedHash) throw Error('PACK_TEXT_ROUTE_CHANGED')
    const id = randomUUID()
    const now = new Date().toISOString()
    const session: AgentSession = Object.freeze({
      id, nativeSessionId: id, projectId: run.projectId, agentRole: run.agentRole, runtimeId: run.runtimeId,
      modelOverride: route.model, effort: null, endpointId: null, status: 'active', title: null,
      titleSource: null, workDir: null, createdAt: now, updatedAt: now, lastActiveAt: now,
      surface: 'bot', purpose: 'task_run', ownerKind: 'run', ownerRef: runId
    })
    this.byRun.set(runId, { session, hash: route.hash, controller: new AbortController(), dispatched: false, responseComplete: false })
    return session
  }

  assertCurrent(session: AgentSession) {
    const turn = this.byRun.get(session.ownerRef ?? '')
    const route = this.resolve(session.projectId, session.agentRole)
    if (turn?.session !== session || turn.hash !== route.hash) throw Error('PACK_TEXT_ROUTE_CHANGED')
    return route
  }

  send(session: AgentSession, prompt: string, options: AgentSendOptions): Promise<AgentSessionSendResult> {
    const turn = this.byRun.get(options.runId ?? '')
    if (!turn || turn.session !== session || turn.pending) throw Error('PACK_TEXT_SESSION_INVALID')
    const route = this.assertCurrent(session)
    turn.pending = this.complete(turn, route, prompt, options)
    return turn.pending
  }

  private async complete(turn: Turn, route: ReturnType<RestrictedTextSessions['resolve']>, prompt: string, options: AgentSendOptions) {
    const body = Buffer.from(JSON.stringify({
      model: route.model, messages: [{ role: 'user', content: prompt }], stream: false, max_tokens: route.maxOutputTokens
    }))
    if (body.length > MAX_BYTES) throw Error('PACK_TEXT_REQUEST_LIMIT')
    const deadline = new AbortController()
    const timeout = Math.min(options.timeoutMs ?? route.timeoutMs, route.timeoutMs)
    const timer = setTimeout(() => deadline.abort(), timeout)
    const signal = AbortSignal.any([turn.controller.signal, deadline.signal, ...(options.signal ? [options.signal] : [])])
    try {
      signal.throwIfAborted()
      let key: string | undefined
      try {
        // Node HTTP debug output can include request headers.
        if (route.credential && ['http', 'https', 'tls'].some((name) => debuglog(name).enabled)) throw Error()
        key = route.credential?.()
        if (route.credential && (!key || !/^[a-zA-Z0-9._~+/=-]{1,8192}$/.test(key))) throw Error()
      } catch { throw Error('PACK_TEXT_CREDENTIAL_UNAVAILABLE') }
      const bytes = await postText(route.url, body, key, signal, turn, route.fixtureSocket)
      const { model, choices, usage } = decodeReply(bytes)
      if (key && (choices[0].message.content.includes(key) || choices[0].message.reasoning_content?.includes(key))) {
        throw Error('PACK_TEXT_REPLY_CREDENTIAL_ECHO')
      }
      if (model !== route.model) throw Error('PACK_TEXT_MODEL_MISMATCH')
      return {
        stopReason: 'end_turn', text: choices[0].message.content, modelUsed: model,
        ...(usage ? { usage: { inputTokens: usage.prompt_tokens, outputTokens: usage.completion_tokens,
          totalTokens: usage.total_tokens, cachedInputTokens: usage.prompt_tokens_details?.cached_tokens,
          reasoningOutputTokens: usage.completion_tokens_details?.reasoning_tokens, costStatus: 'unknown' as const } } : {})
      }
    } catch (error) {
      if (deadline.signal.aborted) throw Error('PACK_TEXT_TIMEOUT')
      if (signal.aborted) throw new DOMException('PACK_TEXT_CANCELLED', 'AbortError')
      if (error instanceof Error && /^PACK_TEXT_[A-Z_]+$/.test(error.message)) throw error
      throw Error('PACK_TEXT_REPLY_INVALID')
    } finally {
      clearTimeout(timer)
    }
  }

  async stopRun(runId: string): Promise<AgentRunStopResult> {
    const turn = this.byRun.get(runId)
    turn?.controller.abort()
    await turn?.pending?.catch(() => undefined)
    // Socket closure only proves local teardown. The server may still be generating or charging.
    const confirmed = !!turn && (!turn.dispatched || turn.responseComplete)
    return {
      runId, outcome: confirmed ? 'stopped' : 'unknown', confirmed, scope: 'session',
      mechanism: 'local_close', descendants: confirmed ? 'released' : 'unknown',
      stage: confirmed ? 'stopped' : 'unknown', inFlight: turn?.pending ? 'settled' : 'none'
    }
  }

  close(session: AgentSession): void {
    const runId = session.ownerRef ?? ''
    const turn = this.byRun.get(runId)
    if (turn?.session !== session) return
    turn.controller.abort()
    this.byRun.delete(runId)
  }
}

function postText(url: URL, body: Buffer, key: string | undefined, signal: AbortSignal, turn: Turn,
  fixtureSocket?: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const request = url.protocol === 'https:' ? httpsRequest : httpRequest
    let bytes: Buffer | undefined
    let complete = false
    let failure = 'PACK_TEXT_TRANSPORT_FAILED'
    const req = request(url, {
      method: 'POST', agent: false, signal, rejectUnauthorized: true,
      socketPath: fixtureSocket,
      maxHeaderSize: 8192,
      headers: {
        'content-type': 'application/json', 'content-length': body.length, accept: 'application/json',
        connection: 'close', ...(key ? { authorization: `Bearer ${key}` } : {})
      }
    }, (res) => {
      res.on('error', () => undefined)
      res.once('end', () => { complete = res.complete })
      const valid = res.statusCode === 200 && /^application\/json(?:\s*;|$)/i.test(res.headers['content-type'] ?? '') &&
        !res.headers['content-encoding']
      if (!valid) failure = 'PACK_TEXT_HTTP_REJECTED'
      const chunks: Buffer[] = []
      let length = 0
      res.on('data', (chunk: Buffer) => {
        length += chunk.length
        if (length > MAX_BYTES) {
          failure = 'PACK_TEXT_RESPONSE_LIMIT'
          req.destroy()
          return
        }
        if (valid) chunks.push(chunk)
      })
      if (valid) res.once('end', () => { bytes = Buffer.concat(chunks) })
    })
    req.on('error', () => undefined)
    req.once('close', () => {
      turn.responseComplete = complete
      if (bytes && turn.responseComplete && !signal.aborted) resolve(bytes)
      else reject(Error(failure))
    })
    turn.dispatched = true
    req.end(body)
  })
}
