import type { StateSnapshot } from 'react-virtuoso'
import { beforeEach, describe, expect, it } from 'vitest'
import { clearScrollPositionCache, getScrollPosition, setScrollPosition } from './scrollPositionCache'

function makeSnapshot(scrollTop: number): StateSnapshot {
  return { ranges: [], scrollTop }
}

describe('scrollPositionCache', () => {
  beforeEach(() => {
    clearScrollPositionCache()
  })

  it('stores, retrieves, and clears per-session scroll snapshots', () => {
    const snap = makeSnapshot(420)
    setScrollPosition('sess-a', snap)
    expect(getScrollPosition('sess-a')).toBe(snap)

    clearScrollPositionCache('sess-a')
    expect(getScrollPosition('sess-a')).toBeUndefined()
  })

  it('evicts the least-recently updated entry beyond the 100-session cap', () => {
    for (let i = 0; i < 100; i++) {
      setScrollPosition(`sess-${i}`, makeSnapshot(i))
    }
    // Refresh sess-0 so sess-1 becomes the oldest entry.
    setScrollPosition('sess-0', makeSnapshot(999))
    setScrollPosition('sess-100', makeSnapshot(100))

    expect(getScrollPosition('sess-0')?.scrollTop).toBe(999)
    expect(getScrollPosition('sess-1')).toBeUndefined()
    expect(getScrollPosition('sess-100')?.scrollTop).toBe(100)
  })
})
