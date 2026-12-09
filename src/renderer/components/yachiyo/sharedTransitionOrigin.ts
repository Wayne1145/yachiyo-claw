export interface SharedTransitionOrigin {
  key: string
  left: number
  top: number
  width: number
  height: number
  borderRadius: string
  capturedAt: number
}

const DEFAULT_MAX_AGE_MS = 1500
const MAX_STORED_ORIGINS = 16

const origins = new Map<string, SharedTransitionOrigin>()

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now()
}

/**
 * Captures the bounding rectangle and border-radius of a triggering card/control
 * right before navigation so the destination view can perform a continuous FLIP
 * expansion from the exact source geometry.
 */
export function captureSharedOrigin(key: string, el: HTMLElement | null): void {
  if (!key || !el || typeof window === 'undefined') return
  const rect = el.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return

  let borderRadius = '18px'
  try {
    const computed = window.getComputedStyle(el).borderRadius
    if (computed && computed !== '0px') borderRadius = computed
  } catch {
    // Keep default radius fallback.
  }

  if (origins.has(key)) {
    origins.delete(key)
  } else if (origins.size >= MAX_STORED_ORIGINS) {
    const oldestKey = origins.keys().next().value
    if (oldestKey !== undefined) origins.delete(oldestKey)
  }

  origins.set(key, {
    key,
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
    borderRadius,
    capturedAt: nowMs(),
  })
}

/**
 * Reads and removes a captured transition origin if it is still fresh within `maxAgeMs`.
 */
export function consumeSharedOrigin(key: string, maxAgeMs = DEFAULT_MAX_AGE_MS): SharedTransitionOrigin | null {
  const entry = origins.get(key)
  if (!entry) return null
  origins.delete(key)
  if (nowMs() - entry.capturedAt > maxAgeMs) return null
  return entry
}

/**
 * Reads a captured transition origin without consuming it.
 */
export function peekSharedOrigin(key: string, maxAgeMs = DEFAULT_MAX_AGE_MS): SharedTransitionOrigin | null {
  const entry = origins.get(key)
  if (!entry) return null
  if (nowMs() - entry.capturedAt > maxAgeMs) {
    origins.delete(key)
    return null
  }
  return entry
}

export function clearSharedOrigins(): void {
  origins.clear()
}
