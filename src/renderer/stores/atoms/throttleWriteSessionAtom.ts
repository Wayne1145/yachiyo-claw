import type { Session } from '@shared/types'
import { atom, getDefaultStore, type SetStateAction, type WritableAtom } from 'jotai'
import storage from '@/storage'
import { StorageKeyGenerator } from '@/storage/StoreStorage'

const MAX_CACHED_SESSION_ATOMS = 32
const sessionAtomCache = new Map<string, WritableAtom<Session | null, [SetStateAction<Session | null>], void>>()
/** Tracks session atoms written synchronously before initial async hydration resolves so stale reads never clobber writes. */
const dirtySessionAtoms = new WeakSet<WritableAtom<Session | null, [SetStateAction<Session | null>], void>>()

function evictOldestAtomEntry<T>(cache: Map<string, T>, maxEntries: number, preserveKey?: string) {
  if (cache.size <= maxEntries) {
    return
  }
  for (const key of cache.keys()) {
    if (cache.size <= maxEntries) {
      break
    }
    if (key !== preserveKey) {
      cache.delete(key)
    }
  }
}

const _createSessionAtom = (sessionId: string) => {
  const existing = sessionAtomCache.get(sessionId)
  if (existing) {
    // Refresh LRU order
    sessionAtomCache.delete(sessionId)
    sessionAtomCache.set(sessionId, existing)
    return existing
  }

  const at = atom<Session | null>(null)
  sessionAtomCache.set(sessionId, at)
  evictOldestAtomEntry(sessionAtomCache, MAX_CACHED_SESSION_ATOMS, sessionId)
  // 第一次初始化的时候，从本地存储读取
  const store = getDefaultStore()
  void storage.getItem(StorageKeyGenerator.session(sessionId), null).then((value) => {
    if (sessionAtomCache.get(sessionId) === at && !dirtySessionAtoms.has(at)) {
      store.set(at, value)
    }
  })
  return at
}

class WriteQueue {
  private queue: {
    sessionId: string
    update: SetStateAction<Session | null>
  }[] = []
  private flushInterval = 2000
  private timer: ReturnType<typeof setTimeout> | null = null
  /** Per-session promise chain serializing read-modify-write flushes so timer + visibilitychange never race. */
  private inFlightBySession = new Map<string, Promise<void>>()
  /** Monotonic per-session counter incremented on delete so in-flight flushes never resurrect deleted sessions. */
  private sessionGeneration = new Map<string, number>()

  constructor() {
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden' && this.queue.length > 0) {
          void this.flush()
        }
      })
    }
  }

  flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.queue.length === 0) {
      return Promise.resolve()
    }
    const groupedItems = this.queue.reduce(
      (acc, item) => {
        if (!acc[item.sessionId]) {
          acc[item.sessionId] = []
        }
        acc[item.sessionId].push(item)
        return acc
      },
      {} as Record<string, typeof this.queue>
    )
    this.queue.length = 0

    const flushPromises: Promise<void>[] = []
    for (const [sessionId, items] of Object.entries(groupedItems)) {
      const expectedGeneration = this.sessionGeneration.get(sessionId) ?? 0
      const previous = this.inFlightBySession.get(sessionId) ?? Promise.resolve()
      const next = previous
        .catch(() => undefined)
        .then(async () => {
          if ((this.sessionGeneration.get(sessionId) ?? 0) !== expectedGeneration) {
            return
          }
          let storageItem = await storage.getItem<Session | null>(StorageKeyGenerator.session(sessionId), null)
          if ((this.sessionGeneration.get(sessionId) ?? 0) !== expectedGeneration) {
            return
          }
          for (const { update } of items) {
            if (typeof update === 'function') {
              storageItem = update(storageItem)
            } else {
              storageItem = update
            }
          }
          if ((this.sessionGeneration.get(sessionId) ?? 0) !== expectedGeneration) {
            return
          }
          await storage.setItemNow(StorageKeyGenerator.session(sessionId), storageItem)
        })

      const tracked = next.finally(() => {
        if (this.inFlightBySession.get(sessionId) === tracked) {
          this.inFlightBySession.delete(sessionId)
        }
      })
      this.inFlightBySession.set(sessionId, tracked)
      flushPromises.push(tracked)
    }

    return Promise.all(flushPromises).then(() => undefined)
  }

  dropSession(sessionId: string) {
    this.sessionGeneration.set(sessionId, (this.sessionGeneration.get(sessionId) ?? 0) + 1)
    if (this.queue.length === 0) {
      return
    }
    this.queue = this.queue.filter((item) => item.sessionId !== sessionId)
    if (this.queue.length === 0 && this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  push(sessionId: string, update: SetStateAction<Session | null>) {
    this.queue.push({ sessionId, update })
    if (!this.timer) {
      this.timer = setTimeout(() => {
        void this.flush()
      }, this.flushInterval)
    }
  }
}
const writeQueue = new WriteQueue()

export function flushSessionAtomWriteQueueForTest(): Promise<void> {
  return writeQueue.flush()
}

const throttleWriteSessionAtomCache = new Map<
  string,
  WritableAtom<Session | null, [SetStateAction<Session | null>], void>
>()

export function createSessionAtom(sessionId: string) {
  const existing = throttleWriteSessionAtomCache.get(sessionId)
  if (existing) {
    throttleWriteSessionAtomCache.delete(sessionId)
    throttleWriteSessionAtomCache.set(sessionId, existing)
    return existing
  }

  const throttleWriteSessionAtom = atom(
    (get) => {
      // init 从 storage 读取
      return get(_createSessionAtom(sessionId))
    },
    (_get, set, update: SetStateAction<Session | null>) => {
      const baseAtom = _createSessionAtom(sessionId)
      dirtySessionAtoms.add(baseAtom)
      writeQueue.push(sessionId, update)
      set(baseAtom, update)
    }
  )
  throttleWriteSessionAtomCache.set(sessionId, throttleWriteSessionAtom)
  evictOldestAtomEntry(throttleWriteSessionAtomCache, MAX_CACHED_SESSION_ATOMS, sessionId)
  return throttleWriteSessionAtom
}

/**
 * Clean up session atom caches when a session is deleted to prevent memory leaks.
 * Should be called from deleteSession in chatStore.
 */
export function cleanupSessionAtomCache(sessionId: string) {
  writeQueue.dropSession(sessionId)
  sessionAtomCache.delete(sessionId)
  throttleWriteSessionAtomCache.delete(sessionId)
}
