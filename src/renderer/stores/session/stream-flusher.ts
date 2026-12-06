import type { MessageContentParts } from '@shared/types'

export interface StreamingFlusherOptions<T> {
  /** Apply the latest snapshot to the live in-memory UI cache. */
  onCacheUpdate: (value: T) => void
  /** Persist an intermediate draft snapshot to durable storage. */
  onPersistDraft: (value: T) => Promise<void>
  /** Optional handler invoked if an intermediate draft persist rejects. */
  onPersistError?: (error: unknown) => void
  /** Calm minimum cadence (ms) between intermediate disk/IndexedDB draft flushes. Default: 2000ms. */
  persistIntervalMs?: number
  /** Fallback UI coalesce delay (ms) when requestAnimationFrame is unavailable or hidden. Default: 16ms. */
  uiCoalesceMs?: number
  /** Immediately flush unpersisted drafts when the document becomes hidden or unloads. Default: true. */
  flushOnHidden?: boolean
}

export interface StreamingPushOptions {
  /** Emit to the UI cache immediately instead of coalescing to the next frame. */
  immediateUi?: boolean
  /** Trigger an intermediate draft persist immediately (respecting single-flight serialization). */
  immediatePersist?: boolean
}

/**
 * Zero-allocation check matching `getMessageText(msg, true, true).length > 0`
 * so hot 30-80 tok/s streaming loops avoid concatenating the whole message on every chunk.
 */
export function hasStreamingVisibleText(parts: MessageContentParts | undefined): boolean {
  if (!parts || parts.length === 0) {
    return false
  }
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]
    if ((part.type === 'text' || part.type === 'reasoning') && part.text.length > 0) {
      return true
    }
    if (part.type === 'image') {
      return true
    }
  }
  return false
}

/**
 * Coordinates high-speed LLM streaming (30-80+ tok/s) across UI cache updates and durable persistence:
 * - Coalesces rapid token updates to at most one UI cache emission per animation frame.
 * - Throttles intermediate storage checkpoints at a calm cadence with single-flight locking so
 *   slow SQLite/IndexedDB I/O can never accumulate a write backlog or stall token consumption.
 * - Immediately flushes unpersisted drafts when the page transitions to `hidden` or `pagehide`.
 * - Guarantees deterministic ordering on `finalize()` (waits for any in-flight draft write before
 *   persisting the authoritative final completed/aborted/errored snapshot).
 */
export class StreamingPersistenceController<T> {
  private readonly onCacheUpdate: (value: T) => void
  private readonly onPersistDraft: (value: T) => Promise<void>
  private readonly onPersistError?: (error: unknown) => void
  private readonly persistIntervalMs: number
  private readonly uiCoalesceMs: number

  private latestValue: T | undefined
  private uiDirty = false
  private persistDirty = false
  private disposed = false

  private rafId: number | undefined
  private uiTimer: ReturnType<typeof setTimeout> | undefined
  private persistTimer: ReturnType<typeof setTimeout> | undefined

  private lastPersistStartedAt = 0
  private inFlightPersist: Promise<void> | null = null
  private pendingForcedPersist = false
  private removeLifecycleListeners: (() => void) | undefined

  constructor(options: StreamingFlusherOptions<T>) {
    this.onCacheUpdate = options.onCacheUpdate
    this.onPersistDraft = options.onPersistDraft
    this.onPersistError = options.onPersistError
    this.persistIntervalMs = Math.max(0, options.persistIntervalMs ?? 2_000)
    this.uiCoalesceMs = Math.max(0, options.uiCoalesceMs ?? 16)
    this.lastPersistStartedAt = Date.now()

    if (options.flushOnHidden !== false) {
      this.attachLifecycleListeners()
    }
  }

  private attachLifecycleListeners(): void {
    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        this.flushCacheNow()
        void this.flushDraftNow()
      }
    }
    const handlePageHide = () => {
      this.flushCacheNow()
      void this.flushDraftNow()
    }

    const hasDocument = typeof document !== 'undefined' && typeof document.addEventListener === 'function'
    const hasWindow = typeof window !== 'undefined' && typeof window.addEventListener === 'function'

    if (hasDocument) {
      document.addEventListener('visibilitychange', handleVisibilityChange)
    }
    if (hasWindow) {
      window.addEventListener('pagehide', handlePageHide)
    }

    this.removeLifecycleListeners = () => {
      if (hasDocument) {
        document.removeEventListener('visibilitychange', handleVisibilityChange)
      }
      if (hasWindow) {
        window.removeEventListener('pagehide', handlePageHide)
      }
    }
  }

  private cancelScheduledUi(): void {
    if (this.rafId !== undefined && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(this.rafId)
      this.rafId = undefined
    }
    if (this.uiTimer !== undefined) {
      clearTimeout(this.uiTimer)
      this.uiTimer = undefined
    }
  }

  private cancelScheduledPersist(): void {
    if (this.persistTimer !== undefined) {
      clearTimeout(this.persistTimer)
      this.persistTimer = undefined
    }
  }

  private scheduleUiFlush(): void {
    if (this.disposed || this.rafId !== undefined || this.uiTimer !== undefined) {
      return
    }
    const canUseRaf =
      typeof window !== 'undefined' &&
      typeof window.requestAnimationFrame === 'function' &&
      (typeof document === 'undefined' || document.visibilityState !== 'hidden')

    if (canUseRaf) {
      this.rafId = window.requestAnimationFrame(() => {
        this.rafId = undefined
        this.flushCacheNow()
      })
      return
    }

    this.uiTimer = setTimeout(() => {
      this.uiTimer = undefined
      this.flushCacheNow()
    }, this.uiCoalesceMs)
  }

  private scheduleCalmPersist(): void {
    if (this.disposed || !this.persistDirty) {
      return
    }
    if (this.inFlightPersist) {
      // Single-flight: when the active write finishes, it will re-check persistDirty.
      return
    }

    const elapsed = Date.now() - this.lastPersistStartedAt
    if (elapsed >= this.persistIntervalMs) {
      this.cancelScheduledPersist()
      void this.runDraftPersist()
      return
    }

    if (this.persistTimer === undefined) {
      const delay = Math.max(0, this.persistIntervalMs - elapsed)
      this.persistTimer = setTimeout(() => {
        this.persistTimer = undefined
        if (!this.disposed && this.persistDirty) {
          void this.runDraftPersist()
        }
      }, delay)
    }
  }

  private runDraftPersist(): Promise<void> {
    if (this.disposed || !this.persistDirty || this.latestValue === undefined) {
      return this.inFlightPersist ?? Promise.resolve()
    }
    if (this.inFlightPersist) {
      return this.inFlightPersist
    }

    const snapshot = this.latestValue
    this.persistDirty = false
    this.pendingForcedPersist = false
    this.lastPersistStartedAt = Date.now()

    let rawPromise: Promise<void>
    try {
      rawPromise = Promise.resolve(this.onPersistDraft(snapshot))
    } catch (syncError) {
      rawPromise = Promise.reject(syncError)
    }

    const writePromise = rawPromise
      .catch((error) => {
        this.onPersistError?.(error)
      })
      .finally(() => {
        if (this.inFlightPersist === writePromise) {
          this.inFlightPersist = null
        }
        if (this.disposed || !this.persistDirty) {
          return
        }
        if (this.pendingForcedPersist) {
          void this.runDraftPersist()
        } else {
          this.scheduleCalmPersist()
        }
      })

    this.inFlightPersist = writePromise
    return writePromise
  }

  /** Record a new streaming snapshot and schedule coalesced UI + calm draft persistence. */
  push(value: T, options?: StreamingPushOptions): void {
    if (this.disposed) {
      return
    }
    this.latestValue = value
    this.uiDirty = true
    this.persistDirty = true

    if (options?.immediateUi) {
      this.flushCacheNow()
    } else {
      this.scheduleUiFlush()
    }

    if (options?.immediatePersist) {
      void this.flushDraftNow()
    } else {
      this.scheduleCalmPersist()
    }
  }

  /** Immediately flush any pending coalesced UI cache update. */
  flushCacheNow(): void {
    this.cancelScheduledUi()
    if (!this.uiDirty || this.latestValue === undefined) {
      return
    }
    this.uiDirty = false
    this.onCacheUpdate(this.latestValue)
  }

  /** Immediately flush any unpersisted draft snapshot, waiting for any in-flight write first. */
  async flushDraftNow(): Promise<void> {
    if (this.disposed) {
      if (this.inFlightPersist) {
        await this.inFlightPersist
      }
      return
    }
    this.cancelScheduledPersist()
    if (this.inFlightPersist) {
      if (this.persistDirty) {
        this.pendingForcedPersist = true
      }
      await this.inFlightPersist
      if (!this.disposed && this.persistDirty) {
        await this.runDraftPersist()
      }
      return
    }
    if (this.persistDirty) {
      await this.runDraftPersist()
    }
  }

  /**
   * Stop all intermediate timers/listeners, wait for any in-flight draft write to finish so
   * stale writes cannot overtake the final state, and execute the authoritative final persist.
   */
  async finalize<R>(finalPersist: () => Promise<R>): Promise<R> {
    this.dispose()
    if (this.inFlightPersist) {
      await this.inFlightPersist
    }
    return await finalPersist()
  }

  /** Cancel scheduled timers/frames and detach document lifecycle listeners. */
  dispose(): void {
    if (this.disposed) {
      return
    }
    this.disposed = true
    this.cancelScheduledUi()
    this.cancelScheduledPersist()
    this.removeLifecycleListeners?.()
    this.removeLifecycleListeners = undefined
  }
}
