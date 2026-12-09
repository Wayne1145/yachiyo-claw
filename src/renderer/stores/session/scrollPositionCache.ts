import type { StateSnapshot } from 'react-virtuoso'

// LRU-like cache with max size to prevent unbounded memory growth.
// Kept zero-dependency (type-only import from react-virtuoso) so chatStore
// never pulls MessageList / Virtuoso / Markdown / KaTeX into the entry chunk.
const MAX_SCROLL_CACHE_SIZE = 100
const sessionScrollPositionCache = new Map<string, StateSnapshot>()

export function getScrollPosition(sessionId: string): StateSnapshot | undefined {
  return sessionScrollPositionCache.get(sessionId)
}

export function setScrollPosition(sessionId: string, snapshot: StateSnapshot): void {
  // Delete and re-add to move to end (most recently used)
  sessionScrollPositionCache.delete(sessionId)
  sessionScrollPositionCache.set(sessionId, snapshot)

  // Evict oldest entries if over limit
  if (sessionScrollPositionCache.size > MAX_SCROLL_CACHE_SIZE) {
    const firstKey = sessionScrollPositionCache.keys().next().value
    if (firstKey !== undefined) {
      sessionScrollPositionCache.delete(firstKey)
    }
  }
}

export function clearScrollPositionCache(sessionId?: string): void {
  if (sessionId === undefined) {
    sessionScrollPositionCache.clear()
    return
  }
  sessionScrollPositionCache.delete(sessionId)
}
