import type { ScheduledAgentTask } from '@/mobile/scheduled-agent-tasks'

const MAX_VALID_DATE_MS = 8_640_000_000_000_000

export function isValidScheduleTimestamp(value: unknown): value is number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return false
  if (Math.abs(value) > MAX_VALID_DATE_MS) return false
  return !Number.isNaN(new Date(value).getTime())
}

export function normalizeBcp47Locale(raw?: string): string {
  if (typeof raw !== 'string') return 'en'
  // Strip POSIX encoding/modifier suffixes (e.g. "zh_CN.UTF-8@euro") and normalize underscores.
  const cleaned = raw
    .trim()
    .split(/[.@]/, 1)[0]
    .replace(/_/g, '-')
    .replace(/[^A-Za-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')

  if (!cleaned || /^(c|posix)$/i.test(cleaned)) return 'en'

  const candidates = [cleaned]
  const primary = cleaned.split('-')[0]
  if (primary && primary !== cleaned) candidates.push(primary)

  for (const candidate of candidates) {
    try {
      const canonical =
        typeof Intl !== 'undefined' && typeof Intl.getCanonicalLocales === 'function'
          ? Intl.getCanonicalLocales(candidate)[0]
          : candidate
      if (!canonical) continue
      if (typeof Intl !== 'undefined' && typeof Intl.DateTimeFormat?.supportedLocalesOf === 'function') {
        const supported = Intl.DateTimeFormat.supportedLocalesOf([canonical])
        if (supported.length > 0) return supported[0]
      } else {
        new Intl.DateTimeFormat(canonical)
        return canonical
      }
    } catch {
      // Try next fallback candidate.
    }
  }
  return 'en'
}

export interface SafeDateFormatter {
  format: (timestamp: unknown, fallback?: string) => string
}

function formatFallbackClock(date: Date): string {
  const hours = String(date.getHours()).padStart(2, '0')
  const minutes = String(date.getMinutes()).padStart(2, '0')
  return `${hours}:${minutes}`
}

function formatFallbackDateTime(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d} ${formatFallbackClock(date)}`
}

export function createSafeDateTimeFormatter(
  locale: string,
  options: Intl.DateTimeFormatOptions
): SafeDateFormatter {
  const normalized = normalizeBcp47Locale(locale)
  let formatter: Intl.DateTimeFormat | undefined
  try {
    formatter = new Intl.DateTimeFormat(normalized, options)
  } catch {
    try {
      formatter = new Intl.DateTimeFormat('en', options)
    } catch {
      formatter = undefined
    }
  }

  const clockOnly = Boolean(options.hour && !options.dateStyle && !options.month && !options.day)

  return {
    format: (timestamp: unknown, fallback = '--:--') => {
      if (!isValidScheduleTimestamp(timestamp)) return fallback
      try {
        if (formatter) return formatter.format(timestamp)
      } catch {
        // Fall through to deterministic numeric fallback.
      }
      const date = new Date(timestamp)
      return clockOnly ? formatFallbackClock(date) : formatFallbackDateTime(date)
    },
  }
}

export function safeTimestampToIso(timestamp: unknown): string | undefined {
  if (!isValidScheduleTimestamp(timestamp)) return undefined
  try {
    return new Date(timestamp).toISOString()
  } catch {
    return undefined
  }
}

export function isInactiveSchedule(task: ScheduledAgentTask): boolean {
  return !task.enabled || task.nativeStatus === 'paused' || task.nativeStatus === 'cancelled'
}

function localDay(timestamp: number): number | null {
  if (!isValidScheduleTimestamp(timestamp)) return null
  const date = new Date(timestamp)
  date.setHours(0, 0, 0, 0)
  const ms = date.getTime()
  return Number.isFinite(ms) ? ms : null
}

export interface ScheduleGroup {
  day: number | null
  tasks: ScheduledAgentTask[]
}

export function groupScheduleAgenda(tasks: ScheduledAgentTask[]): ScheduleGroup[] {
  const upcoming = new Map<number, ScheduledAgentTask[]>()
  const inactive: ScheduledAgentTask[] = []
  const sorted = [...tasks].sort((left, right) => {
    const leftAt = isValidScheduleTimestamp(left.runAt) ? left.runAt : Number.POSITIVE_INFINITY
    const rightAt = isValidScheduleTimestamp(right.runAt) ? right.runAt : Number.POSITIVE_INFINITY
    return leftAt - rightAt
  })

  for (const task of sorted) {
    if (isInactiveSchedule(task)) {
      inactive.push(task)
      continue
    }
    const day = localDay(task.runAt)
    if (day === null) {
      inactive.push(task)
      continue
    }
    const group = upcoming.get(day) ?? []
    group.push(task)
    upcoming.set(day, group)
  }
  const groups: ScheduleGroup[] = [...upcoming].map(([day, items]) => ({ day, tasks: items }))
  if (inactive.length) groups.push({ day: null, tasks: inactive.reverse() })
  return groups
}

export function scheduleStatusLabel(task: ScheduledAgentTask): string {
  if (task.nativeStatus === 'awaiting-approval') return '等待审批'
  if (task.nativeStatus === 'awaiting-foreground') return '等待应用打开'
  if (task.status === 'running' || task.nativeStatus === 'claimed') return '运行中'
  if (task.status === 'failed') return '失败'
  if (task.status === 'completed') return '已完成'
  if (isInactiveSchedule(task)) return '已暂停'
  return '等待中'
}

export function formatScheduleResult(result: unknown): string {
  if (typeof result !== 'string') return ''
  try {
    const parsed: unknown = JSON.parse(result)
    if (parsed && typeof parsed === 'object' && 'text' in parsed && typeof parsed.text === 'string') return parsed.text
  } catch {
    // Older schedules can have plain-text results instead of the native JSON envelope.
  }
  return result
}

export function groupHeading(day: number, now: Date, locale: string): string {
  if (!isValidScheduleTimestamp(day)) return ''
  const normalizedLocale = normalizeBcp47Locale(locale)
  const today = localDay(now.getTime())
  let offset: 0 | 1 | undefined
  if (today !== null) {
    const tomorrow = new Date(today)
    tomorrow.setDate(tomorrow.getDate() + 1)
    if (day === today) offset = 0
    else if (day === tomorrow.getTime()) offset = 1
  }

  if (offset !== undefined) {
    try {
      if (typeof Intl !== 'undefined' && typeof Intl.RelativeTimeFormat === 'function') {
        return new Intl.RelativeTimeFormat(normalizedLocale, { numeric: 'auto' }).format(offset, 'day')
      }
    } catch {
      try {
        return new Intl.RelativeTimeFormat('en', { numeric: 'auto' }).format(offset, 'day')
      } catch {
        // Fall through to absolute date formatter.
      }
    }
  }

  const formatter = createSafeDateTimeFormatter(normalizedLocale, {
    weekday: 'long',
    month: 'short',
    day: 'numeric',
  })
  return formatter.format(day, '')
}
