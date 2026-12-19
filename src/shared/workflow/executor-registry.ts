/**
 * 执行器注册表（TK-Money V1.5 · Workflow Kit V0.1 §5.1）。
 *
 * 注册键是 id 与精确版本。同键重复注册时把冲突项一并隔离，该键不再可调用；缺失或未知版本阻止新调用。
 * 这里不会静默改用其他版本或执行器。纯内存实现，不依赖 node 内置模块；
 * 接通 ADE 时由宿主在真正调用前叠加授权、预算、回执与停止证据，插件无法自行把 Task 改为成功。
 */
import { executorKey, parseExecutorRef, type ExecutorDescriptor } from './kit-contract'

export type ExecutorImplementation<TInput = Record<string, unknown>, TOutput = unknown, TContext = undefined> = (
  input: TInput,
  context: TContext
) => TOutput | Promise<TOutput>

export type ExecutorLookup =
  | { readonly status: 'ok'; readonly descriptor: ExecutorDescriptor }
  | { readonly status: 'conflict'; readonly key: string; readonly candidates: readonly ExecutorDescriptor[] }
  | { readonly status: 'unknown_version'; readonly key: string; readonly knownVersions: readonly string[] }
  | { readonly status: 'unknown_executor'; readonly key: string }
  | { readonly status: 'missing_version'; readonly ref: string }

export type ExecutorBlockCode = 'EXECUTOR_CONFLICT' | 'VERSION_UNKNOWN' | 'UNKNOWN_EXECUTOR' | 'VERSION_MISSING'

export class ExecutorBlockedError extends Error {
  constructor(
    readonly code: ExecutorBlockCode,
    readonly ref: string,
    message: string
  ) {
    super(message)
    this.name = 'ExecutorBlockedError'
  }
}

function blockCode(lookup: Exclude<ExecutorLookup, { status: 'ok' }>): ExecutorBlockCode {
  switch (lookup.status) {
    case 'conflict':
      return 'EXECUTOR_CONFLICT'
    case 'unknown_version':
      return 'VERSION_UNKNOWN'
    case 'missing_version':
      return 'VERSION_MISSING'
    default:
      return 'UNKNOWN_EXECUTOR'
  }
}

function blockMessage(lookup: Exclude<ExecutorLookup, { status: 'ok' }>): string {
  switch (lookup.status) {
    case 'conflict':
      return `执行器「${lookup.key}」有 ${lookup.candidates.length} 个同键注册，冲突项已隔离，不能调用`
    case 'unknown_version':
      return `执行器「${lookup.key}」的该版本未注册（已登记版本：${lookup.knownVersions.join('、')}），不会改用其他版本`
    case 'missing_version':
      return `「${lookup.ref}」没有写明精确版本，应写作 id@version`
    default:
      return `执行器「${lookup.key}」未注册`
  }
}

export class ExecutorRegistry<TContext = undefined> {
  private readonly active = new Map<string, { descriptor: ExecutorDescriptor; impl: unknown }>()
  private readonly quarantined = new Map<string, ExecutorDescriptor[]>()
  private invocationCount = 0

  /** 返回 conflict 表示同键已有注册：原有项与新项一起隔离，该键不再可调用。 */
  register<TInput, TOutput>(
    descriptor: ExecutorDescriptor,
    impl: ExecutorImplementation<TInput, TOutput, TContext>
  ): 'registered' | 'conflict' {
    const key = executorKey(descriptor.id, descriptor.version)
    const existing = this.active.get(key)
    const candidates = this.quarantined.get(key) ?? []
    if (existing || candidates.length > 0) {
      if (existing) {
        candidates.push(existing.descriptor)
        this.active.delete(key)
      }
      candidates.push(descriptor)
      this.quarantined.set(key, candidates)
      return 'conflict'
    }
    this.active.set(key, { descriptor, impl })
    return 'registered'
  }

  lookup(ref: string): ExecutorLookup {
    const key = ref.trim()
    const candidates = this.quarantined.get(key)
    if (candidates) return { status: 'conflict', key, candidates }
    const entry = this.active.get(key)
    if (entry) return { status: 'ok', descriptor: entry.descriptor }
    const parsed = parseExecutorRef(key)
    if (!parsed) return { status: 'missing_version', ref }
    const knownVersions = [...this.active.keys()]
      .filter((activeKey) => activeKey.startsWith(`${parsed.id}@`))
      .map((activeKey) => activeKey.slice(parsed.id.length + 1))
    return knownVersions.length > 0
      ? { status: 'unknown_version', key, knownVersions }
      : { status: 'unknown_executor', key }
  }

  /** 供 validateKit 使用的解析钩子：null 表示未写版本或该版本未注册，'conflict' 表示同键冲突已被隔离。 */
  resolver(): (ref: string) => ExecutorDescriptor | null | 'conflict' {
    return (ref) => {
      const lookup = this.lookup(ref)
      return lookup.status === 'ok' ? lookup.descriptor : lookup.status === 'conflict' ? 'conflict' : null
    }
  }

  /** 只有已登记且无冲突的精确版本才会真正调用；被阻断时不产生任何调用。 */
  async invoke<TOutput = unknown>(ref: string, input: Record<string, unknown>, context: TContext): Promise<TOutput> {
    const key = ref.trim()
    const lookup = this.lookup(key)
    if (lookup.status !== 'ok') throw new ExecutorBlockedError(blockCode(lookup), key, blockMessage(lookup))
    const impl = this.active.get(key)?.impl as ExecutorImplementation<Record<string, unknown>, TOutput, TContext>
    this.invocationCount += 1
    return impl(input, context)
  }

  get conflicts(): ReadonlyMap<string, readonly ExecutorDescriptor[]> {
    return this.quarantined
  }

  /** 真正发生的执行器调用次数；校验与阻断不计入。 */
  get invocations(): number {
    return this.invocationCount
  }
}
