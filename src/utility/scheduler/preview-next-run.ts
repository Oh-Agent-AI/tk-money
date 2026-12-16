/**
 * ADE-13 持久化调度：next-run 预览与 DST 规则（纯函数，不碰数据库）。
 *
 * 语义（每个本地计划槽位最多执行一次）：
 * - 一天里所有正常的本地 HH:mm：取该时刻唯一的 UTC instant。
 * - 夏令时缺失时段（spring forward）：那个本地时刻不存在，顺延到首个有效时刻。
 *   例：America/New_York 2026-03-08 02:30 不存在，首个有效时刻是 03:00（07:00Z）。
 *   返回的 slotKey 仍是计划的 2026-03-08T02:30，并标 deferredFromMissingLocalTime。
 * - 夏令时重复时段（fall back）：同一个本地 HH:mm 对应两个 UTC instant，只取较早的
 *   一次（fromRepeatedLocalTime=true），较晚的那个永远不算第二次计划槽位。
 *
 * previewNextRun(schedule, now) 返回严格晚于 now 的下一个计划槽位；没有返回 null。
 */
import type {
  ScheduleOccurrence,
  ScheduleTrigger,
  ScheduleTriggerKind
} from '../../shared/scheduler-contracts'
import { SCHEDULE_TRIGGER_KINDS } from '../../shared/scheduler-contracts'

export type ClockInput = Date | string | number

export interface ScheduleTimingRule {
  timezone: string
  trigger: ScheduleTrigger
}

interface LocalParts {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
}

const formatterCache = new Map<string, Intl.DateTimeFormat>()

function formatterFor(timezone: string): Intl.DateTimeFormat {
  const cached = formatterCache.get(timezone)
  if (cached) return cached
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  })
  formatterCache.set(timezone, formatter)
  return formatter
}

export function isValidTimezone(timezone: string): boolean {
  if (typeof timezone !== 'string' || timezone.trim() === '') return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone })
    return true
  } catch {
    return false
  }
}

export function parseClockInput(now: ClockInput): number {
  if (now instanceof Date) return now.getTime()
  if (typeof now === 'number') return now
  return Date.parse(now)
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function partsAt(ms: number, timezone: string): LocalParts {
  const pieces = formatterFor(timezone).formatToParts(new Date(ms))
  let year = 0
  let month = 0
  let day = 0
  let hour = 0
  let minute = 0
  let second = 0
  for (const piece of pieces) {
    if (piece.type === 'year') year = Number(piece.value)
    else if (piece.type === 'month') month = Number(piece.value)
    else if (piece.type === 'day') day = Number(piece.value)
    else if (piece.type === 'hour') hour = Number(piece.value) % 24
    else if (piece.type === 'minute') minute = Number(piece.value)
    else if (piece.type === 'second') second = Number(piece.value)
  }
  return { year, month, day, hour, minute, second }
}

function wallMsOf(parts: { year: number; month: number; day: number; hour: number; minute: number }): number {
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, 0)
}

function offsetMsAt(ms: number, timezone: string): number {
  const p = partsAt(ms, timezone)
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - ms
}

/** 该本地墙上时间对应的所有 UTC 时刻，升序：正常 1 个，重复时段 2 个，缺失时段 0 个。 */
function instantsForLocalWall(wallMs: number, timezone: string): number[] {
  const candidates = new Set<number>()
  for (const probe of [wallMs - 86_400_000, wallMs, wallMs + 86_400_000]) {
    let candidate = wallMs - offsetMsAt(probe, timezone)
    for (let i = 0; i < 2; i += 1) candidate = wallMs - offsetMsAt(candidate, timezone)
    if (wallMsOf(partsAt(candidate, timezone)) === wallMs) candidates.add(candidate)
  }
  return [...candidates].sort((a, b) => a - b)
}

/** 缺失时段的兜底：找到本地墙上时间第一次 >= wallMs 的 UTC instant（首个有效时刻）。 */
function firstValidInstantAtOrAfter(wallMs: number, timezone: string): number | null {
  const lower = wallMs - 26 * 3_600_000
  const upper = wallMs + 26 * 3_600_000
  let hit: number | null = null
  for (let cursor = lower; cursor <= upper; cursor += 300_000) {
    if (wallMsOf(partsAt(cursor, timezone)) >= wallMs) {
      hit = cursor
      break
    }
  }
  if (hit === null) return null
  // 5 分钟步长只用于定位，往回逐分钟找到真正的第一个有效时刻。
  while (hit - 60_000 >= lower && wallMsOf(partsAt(hit - 60_000, timezone)) >= wallMs) {
    hit -= 60_000
  }
  return hit
}

interface ResolvedLocal {
  at: number
  deferred: boolean
  repeated: boolean
}

function resolveLocalWall(wallMs: number, timezone: string): ResolvedLocal | null {
  const candidates = instantsForLocalWall(wallMs, timezone)
  if (candidates.length > 0) {
    return { at: candidates[0]!, deferred: false, repeated: candidates.length > 1 }
  }
  const shifted = firstValidInstantAtOrAfter(wallMs, timezone)
  return shifted === null ? null : { at: shifted, deferred: true, repeated: false }
}

export function localDateAt(ms: number, timezone: string): string {
  const p = partsAt(ms, timezone)
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}`
}

function parseDate(date: string): { year: number; month: number; day: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const check = new Date(Date.UTC(year, month - 1, day))
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) return null
  return { year, month, day }
}

function addLocalDays(date: string, delta: number): string {
  const parsed = parseDate(date)
  if (!parsed) throw new Error('无效日期: ' + date)
  const next = new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day + delta))
  return `${next.getUTCFullYear()}-${pad2(next.getUTCMonth() + 1)}-${pad2(next.getUTCDate())}`
}

function weekdayOf(date: string): number {
  const parsed = parseDate(date)
  if (!parsed) throw new Error('无效日期: ' + date)
  return new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day)).getUTCDay()
}

function parseLocalTime(localTime: string): { hour: number; minute: number } | null {
  const match = /^(\d{2}):(\d{2})$/.exec(localTime)
  if (!match) return null
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null
  return { hour, minute }
}

function slotKeyFor(date: string, time: { hour: number; minute: number }): string {
  return `${date}T${pad2(time.hour)}:${pad2(time.minute)}`
}

function occurrenceFrom(
  date: string,
  time: { hour: number; minute: number },
  timezone: string
): ScheduleOccurrence | null {
  const parsed = parseDate(date)
  if (!parsed) return null
  const wall = Date.UTC(parsed.year, parsed.month - 1, parsed.day, time.hour, time.minute, 0)
  const resolved = resolveLocalWall(wall, timezone)
  if (!resolved) return null
  return {
    at: new Date(resolved.at).toISOString(),
    slotKey: slotKeyFor(date, time),
    deferredFromMissingLocalTime: resolved.deferred,
    fromRepeatedLocalTime: resolved.repeated
  }
}

/** 校验 trigger 形状（纯函数；不抛错）。返回 null 表示合法。 */
export function validateScheduleTrigger(trigger: unknown): string | null {
  if (!trigger || typeof trigger !== 'object' || Array.isArray(trigger)) return '触发条件必须是对象'
  const t = trigger as Record<string, unknown>
  if (typeof t.kind !== 'string' || !(SCHEDULE_TRIGGER_KINDS as readonly string[]).includes(t.kind)) {
    return '触发条件类型必须是 once / daily / weekly'
  }
  if (t.kind === 'once') {
    const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})$/.exec(String(t.localDateTime ?? ''))
    if (!match) return '一次性触发条件需要 YYYY-MM-DDTHH:mm 格式的 localDateTime'
    if (!parseDate(match[1]!)) return '一次性触发条件的日期无效'
    const hour = Number(match[2])
    const minute = Number(match[3])
    if (hour > 23 || minute > 59) return '一次性触发条件的时间无效'
    return null
  }
  if (typeof t.localTime !== 'string' || parseLocalTime(t.localTime) === null) {
    return '周期触发条件需要 HH:mm 格式的 localTime'
  }
  if (t.kind === 'weekly') {
    if (!Array.isArray(t.weekdays) || t.weekdays.length === 0) return '每周触发条件需要非空 weekdays'
    for (const day of t.weekdays) {
      if (!Number.isInteger(day) || day < 0 || day > 6) return 'weekdays 只能是 0–6 的整数'
    }
  }
  return null
}

export function triggerKindOf(trigger: ScheduleTrigger): ScheduleTriggerKind {
  return trigger.kind
}

/**
 * 返回严格晚于 now 的下一个计划槽位（UTC + 计划本地槽位键）。
 * 夏令时缺失槽位顺延到首个有效时刻；重复槽位只返回较早的那一次。
 */
export function previewNextRun(
  schedule: ScheduleTimingRule,
  now: ClockInput
): ScheduleOccurrence | null {
  const timezone = schedule?.timezone
  if (typeof timezone !== 'string' || !isValidTimezone(timezone)) {
    throw new Error('无效时区: ' + String(timezone))
  }
  const triggerError = validateScheduleTrigger(schedule.trigger)
  if (triggerError) throw new Error(triggerError)
  const nowMs = parseClockInput(now)
  if (!Number.isFinite(nowMs)) throw new Error('无效的 now')
  const trigger = schedule.trigger

  if (trigger.kind === 'once') {
    const [date, rawTime] = trigger.localDateTime.split('T')
    const time = parseLocalTime(rawTime!)!
    const occurrence = occurrenceFrom(date!, time, timezone)
    if (!occurrence) return null
    return Date.parse(occurrence.at) > nowMs ? occurrence : null
  }

  const time = parseLocalTime(trigger.localTime)!
  const today = localDateAt(nowMs, timezone)
  const maxDays = trigger.kind === 'weekly' ? 14 : 4
  for (let offset = 0; offset <= maxDays; offset += 1) {
    const date = addLocalDays(today, offset)
    if (trigger.kind === 'weekly' && !trigger.weekdays.includes(weekdayOf(date))) continue
    const occurrence = occurrenceFrom(date, time, timezone)
    if (!occurrence) continue
    if (Date.parse(occurrence.at) > nowMs) return occurrence
  }
  // 超出一周仍找不到是异常输入（weekdays 越界已在校验中拦下）。
  return null
}

/**
 * 从 afterMs 之后（严格）枚举 <= nowMs 的所有计划槽位。用于物化到期检查
 * 与计算 missedCount。最多 limit 个，调用方据长度判断是否截断。
 */
export function previewDueOccurrences(
  schedule: ScheduleTimingRule,
  afterMs: number,
  nowMs: number,
  limit: number = 2000
): ScheduleOccurrence[] {
  const occurrences: ScheduleOccurrence[] = []
  let cursor = afterMs
  while (occurrences.length < limit) {
    const next = previewNextRun(schedule, cursor)
    if (!next) break
    const at = Date.parse(next.at)
    if (at > nowMs) break
    occurrences.push(next)
    cursor = at
  }
  return occurrences
}

/** 本地日窗口：该本地日期 00:00 至下一本地日期 00:00（按 IANA 时区换算成 UTC）。 */
export function localDayWindow(date: string, timezone: string): { start: string; end: string } {
  const startWall = Date.UTC(parseDateRequired(date).year, parseDateRequired(date).month - 1, parseDateRequired(date).day, 0, 0, 0)
  const startResolved = resolveLocalWall(startWall, timezone)
  const next = addLocalDays(date, 1)
  const nextParsed = parseDateRequired(next)
  const nextResolved = resolveLocalWall(Date.UTC(nextParsed.year, nextParsed.month - 1, nextParsed.day, 0, 0, 0), timezone)
  if (!startResolved || !nextResolved) throw new Error('无法计算本地日窗口: ' + date)
  return { start: new Date(startResolved.at).toISOString(), end: new Date(nextResolved.at).toISOString() }
}

function parseDateRequired(date: string): { year: number; month: number; day: number } {
  const parsed = parseDate(date)
  if (!parsed) throw new Error('无效日期: ' + date)
  return parsed
}

/** 一个计划槽位的观察窗口：其本地日 [00:00, 次日 00:00)。 */
export function occurrenceWindow(
  schedule: ScheduleTimingRule,
  occurrence: ScheduleOccurrence
): { start: string; end: string } {
  return localDayWindow(occurrence.slotKey.slice(0, 10), schedule.timezone)
}
