import { describe, expect, it } from 'vitest'
import {
  classifyHistoryBucket,
  formatCompactModelLabel,
  formatHistoryTimestamp,
  groupHistoryRecords,
  type HistoryRecordLike,
} from './android-conversation-history-utils'

const NOW = new Date(2026, 11, 6, 15, 30, 0) // Dec 6, 2026 15:30 local
const DAY_MS = 86_400_000

function makeRecord(id: string, overrides: Partial<HistoryRecordLike> = {}): HistoryRecordLike {
  return {
    id,
    kind: 'chat',
    name: id,
    timestamp: NOW.getTime() - 1000,
    shared: false,
    starred: false,
    ...overrides,
  }
}

describe('android-conversation-history-utils', () => {
  it('groups starred items into Pinned and non-starred items into Today, Yesterday, Past 7 days, and Earlier', () => {
    const startOfToday = new Date(2026, 11, 6, 0, 0, 0).getTime()
    const records: HistoryRecordLike[] = [
      makeRecord('pinned-old', { starred: true, timestamp: startOfToday - 30 * DAY_MS }),
      makeRecord('today-1', { timestamp: startOfToday + 3600_000 }),
      makeRecord('yesterday-1', { timestamp: startOfToday - 2 * 3600_000 }),
      makeRecord('week-1', { timestamp: startOfToday - 4 * DAY_MS }),
      makeRecord('older-1', { timestamp: startOfToday - 14 * DAY_MS }),
    ]

    const groups = groupHistoryRecords(records, NOW)
    expect(groups.map((g) => [g.key, g.labelKey, g.items.map((i) => i.id)])).toEqual([
      ['pinned', '置顶', ['pinned-old']],
      ['today', '今天', ['today-1']],
      ['yesterday', '昨天', ['yesterday-1']],
      ['week', '近 7 天', ['week-1']],
      ['older', '更早', ['older-1']],
    ])
  })

  it('omits empty buckets and classifies boundary timestamps accurately', () => {
    const startOfToday = new Date(2026, 11, 6, 0, 0, 0).getTime()
    expect(classifyHistoryBucket({ starred: false, timestamp: startOfToday }, NOW)).toBe('today')
    expect(classifyHistoryBucket({ starred: false, timestamp: startOfToday - 1 }, NOW)).toBe('yesterday')
    expect(classifyHistoryBucket({ starred: false, timestamp: startOfToday - DAY_MS - 1 }, NOW)).toBe('week')
    expect(classifyHistoryBucket({ starred: false, timestamp: startOfToday - 6 * DAY_MS - 1 }, NOW)).toBe('older')

    const groups = groupHistoryRecords([makeRecord('only-today')], NOW)
    expect(groups.map((g) => g.key)).toEqual(['today'])
  })

  it('formats compact model labels and handles invalid timestamps safely', () => {
    expect(formatCompactModelLabel('openai/gpt-5.6')).toBe('gpt-5.6')
    expect(formatCompactModelLabel('  ')).toBeUndefined()
    expect(formatCompactModelLabel('very-long-model-identifier-with-quantization-q4_k_m')).toHaveLength(25)
    expect(formatHistoryTimestamp(NOW.getTime(), NOW, 'en-US')).toMatch(/\d{1,2}:\d{2}/)
    expect(formatHistoryTimestamp(Number.NaN, NOW, 'en-US')).toBe('')
  })
})
