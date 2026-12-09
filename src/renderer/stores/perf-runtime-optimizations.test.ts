// @vitest-environment jsdom

import type { Message, Session, SessionMeta } from '@shared/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getModelLogoCacheSizeForTest, getModelLogoConfig } from '@/utils/modelLogo'
import { hasStreamingVisibleText, StreamingPersistenceController } from './session/stream-flusher'
import { UpdateQueue } from './updateQueue'

function createSessionFixture(id: string, overrides?: Partial<Session>): Session {
  return {
    id,
    name: `Session ${id}`,
    type: 'chat',
    messages: [
      {
        id: `msg-${id}-1`,
        role: 'user',
        contentParts: [{ type: 'text', text: 'hello' }],
      },
    ],
    ...overrides,
  }
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('StreamingPersistenceController (30-80 tok/s streaming pipeline)', () => {
  const originalRaf = window.requestAnimationFrame
  const originalCancelRaf = window.cancelAnimationFrame

  beforeEach(() => {
    vi.useFakeTimers()
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    window.requestAnimationFrame = originalRaf
    window.cancelAnimationFrame = originalCancelRaf
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    })
  })

  it('coalesces rapid token bursts into one UI frame update and flushes structural chunks immediately', () => {
    const rafQueue = new Map<number, FrameRequestCallback>()
    let nextRafId = 1
    window.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      const id = nextRafId++
      rafQueue.set(id, cb)
      return id
    })
    window.cancelAnimationFrame = vi.fn((id: number) => {
      rafQueue.delete(id)
    })

    const cacheUpdates: string[] = []
    const persistedDrafts: string[] = []
    const flusher = new StreamingPersistenceController<string>({
      persistIntervalMs: 2_000,
      onCacheUpdate: (val) => cacheUpdates.push(val),
      onPersistDraft: (val) => {
        persistedDrafts.push(val)
        return Promise.resolve()
      },
    })

    // Simulate 50 tokens arriving within a single 16ms frame.
    for (let i = 1; i <= 50; i++) {
      flusher.push(`token-${i}`)
    }

    expect(cacheUpdates).toEqual([])
    expect(rafQueue.size).toBe(1)

    // Fire animation frame -> only the latest snapshot is emitted to React Query.
    const callbacks = [...rafQueue.values()]
    rafQueue.clear()
    for (const cb of callbacks) {
      cb(16)
    }

    expect(cacheUpdates).toEqual(['token-50'])
    expect(persistedDrafts).toEqual([])

    // Structural chunks (e.g. tool-call / status) emit immediately without waiting for rAF.
    flusher.push('tool-call-snapshot', { immediateUi: true })
    expect(cacheUpdates).toEqual(['token-50', 'tool-call-snapshot'])

    flusher.dispose()
  })

  it('throttles intermediate persistence with single-flight locking so slow disk I/O never overlaps', async () => {
    const inFlightWrites: Array<{ value: string; deferred: ReturnType<typeof createDeferred<void>> }> = []
    const flusher = new StreamingPersistenceController<string>({
      persistIntervalMs: 2_000,
      onCacheUpdate: vi.fn(),
      onPersistDraft: (value) => {
        const deferred = createDeferred<void>()
        inFlightWrites.push({ value, deferred })
        return deferred.promise
      },
    })

    flusher.push('draft-1')
    expect(inFlightWrites).toHaveLength(0)

    // Advance 2000ms -> first draft persist starts.
    await vi.advanceTimersByTimeAsync(2_000)
    expect(inFlightWrites).toHaveLength(1)
    expect(inFlightWrites[0].value).toBe('draft-1')

    // More tokens arrive while disk write #1 is STILL in flight past another 4000ms.
    flusher.push('draft-2')
    await vi.advanceTimersByTimeAsync(2_000)
    flusher.push('draft-3')
    await vi.advanceTimersByTimeAsync(2_000)

    // Single-flight guarantee: still only 1 write in flight!
    expect(inFlightWrites).toHaveLength(1)

    // Finish write #1 -> next calm write coalesces directly to the latest snapshot ('draft-3').
    inFlightWrites[0].deferred.resolve()
    await vi.advanceTimersByTimeAsync(0)

    expect(inFlightWrites).toHaveLength(2)
    expect(inFlightWrites[1].value).toBe('draft-3')

    inFlightWrites[1].deferred.resolve()
    flusher.dispose()
  })

  it('flushes unpersisted drafts immediately when visibilitychange transitions to hidden', async () => {
    const persisted: string[] = []
    const flusher = new StreamingPersistenceController<string>({
      persistIntervalMs: 2_000,
      onCacheUpdate: vi.fn(),
      onPersistDraft: (val) => {
        persisted.push(val)
        return Promise.resolve()
      },
    })

    flusher.push('unsaved-stream-output')
    expect(persisted).toEqual([])

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden',
    })
    document.dispatchEvent(new Event('visibilitychange'))
    await Promise.resolve()

    expect(persisted).toEqual(['unsaved-stream-output'])
    flusher.dispose()
  })

  it('orders finalize() strictly after any in-flight draft write so stale drafts never overwrite final state', async () => {
    const events: string[] = []
    const draftDeferred = createDeferred<void>()

    const flusher = new StreamingPersistenceController<string>({
      persistIntervalMs: 1_000,
      onCacheUpdate: vi.fn(),
      onPersistDraft: async (val) => {
        events.push(`draft-start:${val}`)
        await draftDeferred.promise
        events.push(`draft-end:${val}`)
      },
    })

    flusher.push('partial-draft')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(events).toEqual(['draft-start:partial-draft'])

    let finalized = false
    const finalizePromise = flusher.finalize(() => {
      events.push('final-persist')
      finalized = true
      return Promise.resolve('done')
    })

    await Promise.resolve()
    expect(finalized).toBe(false)

    draftDeferred.resolve()
    const result = await finalizePromise
    expect(result).toBe('done')
    expect(events).toEqual(['draft-start:partial-draft', 'draft-end:partial-draft', 'final-persist'])
  })

  it('hasStreamingVisibleText detects visible content without string allocations', () => {
    expect(hasStreamingVisibleText(undefined)).toBe(false)
    expect(hasStreamingVisibleText([])).toBe(false)
    expect(hasStreamingVisibleText([{ type: 'text', text: '' }])).toBe(false)
    expect(hasStreamingVisibleText([{ type: 'reasoning', text: '' }])).toBe(false)
    expect(
      hasStreamingVisibleText([
        { type: 'tool-call', state: 'call', toolCallId: 't1', toolName: 'search', args: {} },
      ])
    ).toBe(false)
    expect(hasStreamingVisibleText([{ type: 'text', text: 'Hi' }])).toBe(true)
    expect(hasStreamingVisibleText([{ type: 'reasoning', text: 'Thinking' }])).toBe(true)
    expect(hasStreamingVisibleText([{ type: 'image', storageKey: 'picture:1' }])).toBe(true)
  })
})

describe('UpdateQueue idle tracking', () => {
  it('reports busy while queued or flushing and idle once settled', async () => {
    const persistDeferred = createDeferred<void>()
    const queue = new UpdateQueue<{ count: number }>(
      { count: 0 },
      async () => {
        await persistDeferred.promise
      }
    )

    expect(queue.isIdle()).toBe(true)
    expect(queue.hasPendingWork()).toBe(false)

    const updatePromise = queue.set((prev) => ({ count: (prev?.count ?? 0) + 1 }))
    expect(queue.isIdle()).toBe(false)
    expect(queue.hasPendingWork()).toBe(true)

    // Allow microtask flush to start and block on persistDeferred
    await Promise.resolve()
    expect(queue.isIdle()).toBe(false)

    persistDeferred.resolve()
    await updatePromise

    expect(queue.isIdle()).toBe(true)
    expect(queue.hasPendingWork()).toBe(false)
  })
})

describe('chatStore meta-diffing, cache fast-path, LRU eviction & session cleanup', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.unmock('@/platform')
    vi.unmock('@/storage')
    vi.unmock('./session/scrollPositionCache')
    vi.unmock('./sessionHelpers')
  })

  async function loadIsolatedChatStore(initialSessions: Record<string, Session>) {
    const storedSessions = new Map<string, Session>(
      Object.entries(initialSessions).map(([id, sess]) => [`session:${id}`, sess])
    )
    const metaStorageMock = {
      initialize: vi.fn(() => Promise.resolve()),
      getPage: vi.fn(() => Promise.resolve({ items: [], nextCursor: null, total: 0 })),
      getAll: vi.fn(() => Promise.resolve([])),
      create: vi.fn(() => Promise.resolve()),
      update: vi.fn(() => Promise.resolve()),
      delete: vi.fn(() => Promise.resolve()),
      deleteMany: vi.fn(() => Promise.resolve()),
    }

    const storageMock = {
      getItem: vi.fn((key: string, defaultValue: unknown) => Promise.resolve(storedSessions.get(key) ?? defaultValue)),
      setItem: vi.fn((key: string, value: Session) => {
        storedSessions.set(key, value)
        return Promise.resolve()
      }),
      setItemNow: vi.fn((key: string, value: Session) => {
        storedSessions.set(key, value)
        return Promise.resolve()
      }),
      removeItem: vi.fn((key: string) => {
        storedSessions.delete(key)
        return Promise.resolve()
      }),
      getAllKeys: vi.fn(() => Promise.resolve([...storedSessions.keys()])),
    }

    vi.doMock('@/platform', () => ({
      default: {
        type: 'web',
        getSessionMetaStorage: () => metaStorageMock,
        ensureShortcutConfig: vi.fn(),
        ensureProxyConfig: vi.fn(),
        ensureAutoLaunch: vi.fn(),
        appLog: vi.fn(() => Promise.resolve()),
      },
    }))

    vi.doMock('@/storage', () => ({
      default: storageMock,
      StorageKey: { Settings: 'settings', ConfigVersion: 'configVersion' },
    }))

    const clearScrollPositionCacheMock = vi.fn()
    vi.doMock('./session/scrollPositionCache', () => ({
      clearScrollPositionCache: clearScrollPositionCacheMock,
    }))

    vi.doMock('./sessionHelpers', () => ({
      getSessionMeta: (s: SessionMeta) => ({
        ...(s.id !== undefined ? { id: s.id } : {}),
        ...(s.name !== undefined ? { name: s.name } : {}),
        ...(s.starred !== undefined ? { starred: s.starred } : {}),
        ...(s.hidden !== undefined ? { hidden: s.hidden } : {}),
        ...(s.assistantAvatarKey !== undefined ? { assistantAvatarKey: s.assistantAvatarKey } : {}),
        ...(s.picUrl !== undefined ? { picUrl: s.picUrl } : {}),
        ...(s.backgroundImage !== undefined ? { backgroundImage: s.backgroundImage } : {}),
        ...(s.type !== undefined ? { type: s.type } : {}),
      }),
    }))

    const chatStore = await import('./chatStore')
    const compactionAtoms = await import('./atoms/compactionAtoms')
    const sessionState = await import('./session/state')
    const queryClientModule = await import('./queryClient')

    return {
      chatStore,
      compactionAtoms,
      sessionState,
      queryClient: queryClientModule.default,
      metaStorageMock,
      storageMock,
      clearScrollPositionCacheMock,
    }
  }

  it('skips metaStorage.update when only messages change, and updates meta when name or starred changes', async () => {
    const s1 = createSessionFixture('s1')
    const { chatStore, metaStorageMock } = await loadIsolatedChatStore({ s1 })

    expect(
      chatStore.haveSessionMetaFieldsChanged(s1, {
        ...s1,
        messages: [...s1.messages, { id: 'm2', role: 'assistant', contentParts: [{ type: 'text', text: 'stream' }] }],
      })
    ).toBe(false)
    expect(chatStore.haveSessionMetaFieldsChanged(s1, { ...s1, name: 'Renamed' })).toBe(true)
    expect(chatStore.haveSessionMetaFieldsChanged(s1, { ...s1, starred: true })).toBe(true)

    // Message-only update should NOT touch metaStorage!
    await chatStore.updateMessage('s1', 'msg-s1-1', { contentParts: [{ type: 'text', text: 'updated' }] })
    expect(metaStorageMock.update).not.toHaveBeenCalled()

    // Meta update (rename) MUST update metaStorage!
    await chatStore.updateSession('s1', { name: 'Renamed Chat' })
    expect(metaStorageMock.update).toHaveBeenCalledTimes(1)
    expect(metaStorageMock.update).toHaveBeenCalledWith('s1', expect.objectContaining({ name: 'Renamed Chat' }))
  })

  it('fast-paths updateSessionCache from queryClient memory without hitting storage', async () => {
    const s1 = createSessionFixture('s1')
    const { chatStore, queryClient, storageMock } = await loadIsolatedChatStore({ s1 })

    queryClient.setQueryData(chatStore.QueryKeys.ChatSession('s1'), s1)
    storageMock.getItem.mockClear()

    await chatStore.updateSessionCache('s1', (prev) => {
      if (!prev) {
        throw new Error('missing session')
      }
      return {
        ...prev,
        messages: [
          ...prev.messages,
          { id: 'stream-1', role: 'assistant', contentParts: [{ type: 'text', text: 'fast-path' }] },
        ],
      }
    })

    expect(storageMock.getItem).not.toHaveBeenCalled()
    const cached = queryClient.getQueryData<Session>(chatStore.QueryKeys.ChatSession('s1'))
    expect(cached?.messages).toHaveLength(2)
  })

  it('caps idle sessionUpdateQueues via LRU eviction and cleans up compaction/naming state on deleteSession', async () => {
    const fixtures: Record<string, Session> = {}
    for (let i = 0; i < 35; i++) {
      const id = `sess-${i}`
      fixtures[id] = createSessionFixture(id)
    }
    const { chatStore, compactionAtoms, sessionState, clearScrollPositionCacheMock } =
      await loadIsolatedChatStore(fixtures)

    for (let i = 0; i < 35; i++) {
      const id = `sess-${i}`
      await chatStore.updateMessage(id, `msg-${id}-1`, { contentParts: [{ type: 'text', text: `v-${i}` }] })
    }

    // Idle queues must be capped cleanly at MAX_IDLE_SESSION_QUEUES (24).
    expect(chatStore.getActiveSessionUpdateQueueCount()).toBeLessThanOrEqual(24)

    // Verify deleteSession cleans up compaction state and pending name timers.
    compactionAtoms.setCompactionUIState('sess-34', { status: 'running', streamingText: 'summary...' })
    const timer = setTimeout(() => undefined, 60_000)
    sessionState.pendingNameGenerations.set('name-sess-34', timer)

    await chatStore.deleteSession('sess-34')

    expect(compactionAtoms.getCompactionUIState('sess-34')).toEqual({
      status: 'idle',
      error: null,
      streamingText: '',
    })
    expect(sessionState.pendingNameGenerations.has('name-sess-34')).toBe(false)
    expect(clearScrollPositionCacheMock).toHaveBeenCalledWith('sess-34')
  })
})

describe('Cold-start settings hydration priming', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.unmock('@/platform')
    vi.unmock('@/storage')
  })

  it('hydrates from a primed startup snapshot without reading settings from storage a second time', async () => {
    const storageMock = {
      getItem: vi.fn(() => Promise.resolve({ providers: { openai: { apiKey: 'from-disk' } }, __version: 8 })),
      setItem: vi.fn(() => Promise.resolve()),
      setItemNow: vi.fn(() => Promise.resolve()),
      removeItem: vi.fn(() => Promise.resolve()),
    }

    vi.doMock('@/platform', () => ({
      default: {
        type: 'mobile',
        ensureShortcutConfig: vi.fn(),
        ensureProxyConfig: vi.fn(),
        ensureAutoLaunch: vi.fn(),
        appLog: vi.fn(() => Promise.resolve()),
      },
    }))
    vi.doMock('@/storage', () => ({
      default: storageMock,
      StorageKey: { Settings: 'settings' },
    }))

    const { initSettingsStore, primeSettingsStoreHydrationSnapshot, settingsStore } = await import('./settingsStore')

    primeSettingsStoreHydrationSnapshot({
      providers: { openai: { apiKey: 'from-probe' } },
      __version: 8,
    })

    const hydrated = await initSettingsStore()
    expect(storageMock.getItem).not.toHaveBeenCalled()
    expect(hydrated.providers?.openai?.apiKey).toBe('from-probe')
    expect(settingsStore.getState().providers?.openai?.apiKey).toBe('from-probe')
  })
})

describe('Hook reference stability and bounded LRU caches', () => {
  afterEach(() => {
    vi.unmock('@/packages/token-estimation/hooks/useTokenEstimation')
  })

  it('selectStableCompletedContextMessages keeps the exact array reference during streaming token updates', async () => {
    vi.resetModules()
    vi.doMock('@/packages/token-estimation/hooks/useTokenEstimation', () => ({
      useTokenEstimation: vi.fn(),
    }))
    const { selectStableCompletedContextMessages } = await import('@/hooks/useTaskContextTokens')

    const userMsg: Message = { id: 'u1', role: 'user', contentParts: [{ type: 'text', text: 'Write code' }] }
    const doneAssistant: Message = { id: 'a1', role: 'assistant', contentParts: [{ type: 'text', text: 'Sure' }] }
    const streamingToken1: Message = {
      id: 'a2',
      role: 'assistant',
      generating: true,
      contentParts: [{ type: 'text', text: 'He' }],
    }
    const streamingToken2: Message = {
      id: 'a2',
      role: 'assistant',
      generating: true,
      contentParts: [{ type: 'text', text: 'Hello world' }],
    }
    const finishedAssistant: Message = {
      id: 'a2',
      role: 'assistant',
      generating: false,
      contentParts: [{ type: 'text', text: 'Hello world!' }],
    }

    const first = selectStableCompletedContextMessages([userMsg, doneAssistant, streamingToken1], undefined, [])
    const second = selectStableCompletedContextMessages([userMsg, doneAssistant, streamingToken2], undefined, first)

    // Reference identity MUST stay identical while streaming so token estimation does not re-run per token.
    expect(second).toBe(first)
    expect(second).toHaveLength(2)

    // Once generating completes, the new completed message is included immediately.
    const third = selectStableCompletedContextMessages([userMsg, doneAssistant, finishedAssistant], undefined, second)
    expect(third).not.toBe(second)
    expect(third).toHaveLength(3)
  })

  it('bounds model logo regex lookup cache size via LRU eviction', () => {
    const first = getModelLogoConfig('gpt-5-turbo')
    const second = getModelLogoConfig('gpt-5-turbo')
    expect(first).toBeDefined()
    expect(second).toBe(first)

    for (let i = 0; i < 400; i++) {
      getModelLogoConfig(`synthetic-model-${i}`)
    }
    expect(getModelLogoCacheSizeForTest()).toBeLessThanOrEqual(256)
  })
})

describe('throttleWriteSessionAtom per-session serialization', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.unmock('@/storage')
  })

  it('serializes concurrent timer and visibilitychange flushes for the same session without losing updates', async () => {
    const db = new Map<string, Session | null>()
    db.set('session:race-1', createSessionFixture('race-1', { name: 'v0' }))

    const firstWriteStarted = createDeferred<void>()
    const firstWriteGate = createDeferred<void>()
    let setItemCallCount = 0
    const storageMock = {
      getItem: vi.fn((key: string, defaultValue: unknown) => Promise.resolve(db.get(key) ?? defaultValue)),
      setItemNow: vi.fn(async (key: string, value: Session | null) => {
        setItemCallCount += 1
        if (setItemCallCount === 1) {
          firstWriteStarted.resolve()
          await firstWriteGate.promise
        }
        db.set(key, value)
      }),
    }
    vi.doMock('@/storage', () => ({ default: storageMock }))

    const { getDefaultStore } = await import('jotai')
    const { createSessionAtom, flushSessionAtomWriteQueueForTest } = await import('./atoms/throttleWriteSessionAtom')

    const store = getDefaultStore()
    const sessAtom = createSessionAtom('race-1')
    await Promise.resolve()

    // Enqueue update #1 ('+A') and start flush #1 (blocks inside setItemNow #1).
    store.set(sessAtom, (prev) => (prev ? { ...prev, name: `${prev.name}+A` } : prev))
    const flush1 = flushSessionAtomWriteQueueForTest()
    await firstWriteStarted.promise

    // While flush #1 is in-flight, enqueue update #2 ('+B') and trigger flush #2 (simulating visibilitychange).
    store.set(sessAtom, (prev) => (prev ? { ...prev, name: `${prev.name}+B` } : prev))
    const flush2 = flushSessionAtomWriteQueueForTest()
    await Promise.resolve()

    // Flush #2 must wait for flush #1 before writing.
    expect(setItemCallCount).toBe(1)

    firstWriteGate.resolve()
    await Promise.all([flush1, flush2])

    expect(setItemCallCount).toBe(2)
    expect(db.get('session:race-1')?.name).toBe('v0+A+B')
  })

  it('aborts an in-flight flush when cleanupSessionAtomCache deletes the session', async () => {
    const flushReadStarted = createDeferred<void>()
    const readGate = createDeferred<Session | null>()
    const setItemNow = vi.fn(() => Promise.resolve())
    let readCall = 0
    const storageMock = {
      getItem: vi.fn(() => {
        readCall += 1
        if (readCall === 1) {
          return Promise.resolve(createSessionFixture('del-1'))
        }
        flushReadStarted.resolve()
        return readGate.promise
      }),
      setItemNow,
    }
    vi.doMock('@/storage', () => ({ default: storageMock }))

    const { getDefaultStore } = await import('jotai')
    const { cleanupSessionAtomCache, createSessionAtom, flushSessionAtomWriteQueueForTest } = await import(
      './atoms/throttleWriteSessionAtom'
    )

    const store = getDefaultStore()
    const sessAtom = createSessionAtom('del-1')
    await Promise.resolve()

    store.set(sessAtom, (prev) => (prev ? { ...prev, name: 'should-not-resurrect' } : prev))
    const pendingFlush = flushSessionAtomWriteQueueForTest()
    await flushReadStarted.promise

    // Delete session while flush's storage.getItem is in flight.
    cleanupSessionAtomCache('del-1')
    readGate.resolve(createSessionFixture('del-1'))
    await pendingFlush

    expect(setItemNow).not.toHaveBeenCalled()
  })

  it('prevents stale async hydration from overwriting a synchronous cold-start write', async () => {
    const hydrationGate = createDeferred<Session | null>()
    const storageMock = {
      getItem: vi.fn(() => hydrationGate.promise),
      setItemNow: vi.fn(() => Promise.resolve()),
    }
    vi.doMock('@/storage', () => ({ default: storageMock }))

    const { getDefaultStore } = await import('jotai')
    const { cleanupSessionAtomCache, createSessionAtom } = await import('./atoms/throttleWriteSessionAtom')

    const store = getDefaultStore()
    const sessAtom = createSessionAtom('cold-write-1')

    // Trigger initial read (starts async storage.getItem) then synchronously write fresh state before hydration resolves.
    expect(store.get(sessAtom)).toBeNull()
    const freshSession = createSessionFixture('cold-write-1', { name: 'Fresh Cold Write' })
    store.set(sessAtom, freshSession)
    expect(store.get(sessAtom)?.name).toBe('Fresh Cold Write')

    // Now the stale initial storage.getItem resolves with older data (or null) — it MUST NOT clobber the write.
    hydrationGate.resolve(createSessionFixture('cold-write-1', { name: 'Stale Storage Value' }))
    await Promise.resolve()
    await Promise.resolve()

    expect(store.get(sessAtom)?.name).toBe('Fresh Cold Write')
    cleanupSessionAtomCache('cold-write-1')
  })
})
