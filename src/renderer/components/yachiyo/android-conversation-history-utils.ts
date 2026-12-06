export type HistoryGroupKey = 'pinned' | 'today' | 'yesterday' | 'week' | 'older'

export interface HistoryRecordLike {
  id: string
  kind: 'chat' | 'task'
  name: string
  timestamp: number
  shared: boolean
  starred: boolean
  linkedTaskId?: string
  modelLabel?: string
  messageCount?: number
}

export interface HistoryRecordGroup<T extends HistoryRecordLike> {
  key: HistoryGroupKey
  labelKey: '置顶' | '今天' | '昨天' | '近 7 天' | '更早'
  items: T[]
}

const GROUP_LABEL_KEYS: Record<HistoryGroupKey, HistoryRecordGroup<HistoryRecordLike>['labelKey']> = {
  pinned: '置顶',
  today: '今天',
  yesterday: '昨天',
  week: '近 7 天',
  older: '更早',
}

const GROUP_ORDER: readonly HistoryGroupKey[] = ['pinned', 'today', 'yesterday', 'week', 'older']

export function startOfLocalDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

export function classifyHistoryBucket(record: Pick<HistoryRecordLike, 'starred' | 'timestamp'>, now = new Date()): HistoryGroupKey {
  if (record.starred) return 'pinned'
  const todayStart = startOfLocalDay(now)
  if (record.timestamp >= todayStart) return 'today'
  const yesterdayStart = todayStart - 86_400_000
  if (record.timestamp >= yesterdayStart) return 'yesterday'
  const weekStart = todayStart - 6 * 86_400_000
  if (record.timestamp >= weekStart) return 'week'
  return 'older'
}

export function groupHistoryRecords<T extends HistoryRecordLike>(
  records: readonly T[],
  now = new Date()
): HistoryRecordGroup<T>[] {
  const buckets: Record<HistoryGroupKey, T[]> = {
    pinned: [],
    today: [],
    yesterday: [],
    week: [],
    older: [],
  }

  for (const record of records) {
    buckets[classifyHistoryBucket(record, now)].push(record)
  }

  return GROUP_ORDER.filter((key) => buckets[key].length > 0).map((key) => ({
    key,
    labelKey: GROUP_LABEL_KEYS[key],
    items: buckets[key],
  }))
}

export function formatCompactModelLabel(modelId?: string): string | undefined {
  if (!modelId) return undefined
  const trimmed = modelId.trim()
  if (!trimmed) return undefined
  const withoutProvider = trimmed.includes('/') ? trimmed.slice(trimmed.lastIndexOf('/') + 1) : trimmed
  return withoutProvider.length > 26 ? `${withoutProvider.slice(0, 24)}…` : withoutProvider
}

export function formatHistoryTimestamp(timestamp: number, now: Date, locale: string): string {
  const date = new Date(timestamp)
  if (Number.isNaN(date.getTime())) return ''
  const todayStart = startOfLocalDay(now)
  const yesterdayStart = todayStart - 86_400_000
  const weekStart = todayStart - 6 * 86_400_000

  if (timestamp >= todayStart) {
    return date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
  }
  if (timestamp >= yesterdayStart) {
    return date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })
  }
  if (timestamp >= weekStart) {
    return date.toLocaleDateString(locale, { month: 'short', day: 'numeric' })
  }
  return date.toLocaleDateString(locale, {
    year: date.getFullYear() === now.getFullYear() ? undefined : 'numeric',
    month: 'short',
    day: 'numeric',
  })
}
