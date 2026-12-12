// OKR 周期日期工具：所有周期日期统一使用 UTC 日历日（YYYY-MM-DD），保证可复算

const DAY_MS = 24 * 60 * 60 * 1000

export function toDayStr(date: Date): string {
  return date.toISOString().slice(0, 10)
}

export function parseDayStr(day: string): Date {
  return new Date(`${day}T00:00:00.000Z`)
}

export function isValidDayStr(day: string | null | undefined): day is string {
  return typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day)
}

export function addDays(day: string, amount: number): string {
  return toDayStr(new Date(parseDayStr(day).getTime() + amount * DAY_MS))
}

/** b − a 的整天数（b 在 a 之后为正） */
export function diffDays(a: string, b: string): number {
  return Math.round((parseDayStr(b).getTime() - parseDayStr(a).getTime()) / DAY_MS)
}

/** 含首尾两天的天数；首尾颠倒或同一天都按 1 处理 */
export function daysBetweenInclusive(a: string, b: string): number {
  return Math.max(1, diffDays(a, b) + 1)
}

export function minDay(a: string, b: string): string {
  return a <= b ? a : b
}

export function maxDay(a: string, b: string): string {
  return a >= b ? a : b
}
