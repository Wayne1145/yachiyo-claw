// Shared state for debouncing/deduplicating name generation requests.
// Isolated here to avoid circular imports between naming.ts and other session modules.

// Key format: `name-${sessionId}` or `thread-${sessionId}`
export const pendingNameGenerations = new Map<string, ReturnType<typeof setTimeout>>()
export const activeNameGenerations = new Set<string>()

/**
 * Cancel any scheduled background name/thread-name timers for a deleted session.
 */
export function cancelPendingNameGeneration(sessionId: string): void {
  for (const key of [`name-${sessionId}`, `thread-${sessionId}`]) {
    const existing = pendingNameGenerations.get(key)
    if (existing) {
      clearTimeout(existing)
      pendingNameGenerations.delete(key)
    }
  }
}
