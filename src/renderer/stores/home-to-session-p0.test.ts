import type { Message, Session, SessionMetaPage, SessionMetaRecord } from '@shared/types'
import { onlineManager } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'

function createUserMessage(id: string, text: string): Message {
  return {
    id,
    role: 'user',
    contentParts: [{ type: 'text', text }],
    timestamp: Date.now(),
  }
}

describe('Home -> createSession -> /session/$sessionId first-message P0 regression', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    onlineManager.setOnline(true)
    const lsStore = new Map<string, string>()
    const localStorageMock = {
      getItem: (key: string) => lsStore.get(key) ?? null,
      setItem: (key: string, value: string) => {
        lsStore.set(key, value)
      },
      removeItem: (key: string) => {
        lsStore.delete(key)
      },
      clear: () => {
        lsStore.clear()
      },
      key: (index: number) => [...lsStore.keys()][index] ?? null,
      get length() {
        return lsStore.size
      },
    }
    vi.stubGlobal('localStorage', localStorageMock)
  })

  it('seeds React Query cache synchronously on createSession and immediately resolves the first "你好" message even when offline', async () => {
    const kv = new Map<string, string>()
    const metaRecords: SessionMetaRecord[] = []

    const metaStorage = {
      initialize: vi.fn(() => Promise.resolve()),
      getPage: vi.fn(
        (): Promise<SessionMetaPage> =>
          Promise.resolve({ items: [...metaRecords], nextCursor: null, total: metaRecords.length })
      ),
      getAll: vi.fn(() => Promise.resolve([...metaRecords])),
      getById: vi.fn((id: string) => Promise.resolve(metaRecords.find((item) => item.id === id) ?? null)),
      create: vi.fn((record: SessionMetaRecord) => {
        metaRecords.push(record)
        return Promise.resolve()
      }),
      createMany: vi.fn((records: SessionMetaRecord[]) => {
        metaRecords.push(...records)
        return Promise.resolve()
      }),
      update: vi.fn((id: string, updates: Partial<SessionMetaRecord>) => {
        const index = metaRecords.findIndex((item) => item.id === id)
        if (index < 0) return Promise.resolve(null)
        metaRecords[index] = { ...metaRecords[index], ...updates }
        return Promise.resolve(metaRecords[index])
      }),
      delete: vi.fn((id: string) => {
        const index = metaRecords.findIndex((item) => item.id === id)
        if (index >= 0) metaRecords.splice(index, 1)
        return Promise.resolve()
      }),
      deleteMany: vi.fn((ids: string[]) => {
        const set = new Set(ids)
        for (let i = metaRecords.length - 1; i >= 0; i--) {
          if (set.has(metaRecords[i].id)) metaRecords.splice(i, 1)
        }
        return Promise.resolve()
      }),
      clear: vi.fn(() => {
        metaRecords.length = 0
        return Promise.resolve()
      }),
      count: vi.fn(() => Promise.resolve(metaRecords.length)),
    }

    const platformMock = {
      type: 'mobile' as const,
      getStorageType: () => 'MOBILE_SQLITE',
      setStoreValue: vi.fn((key: string, value: unknown) => {
        kv.set(key, JSON.stringify(value))
        return Promise.resolve()
      }),
      getStoreValue: vi.fn((key: string) => {
        const raw = kv.get(key)
        return Promise.resolve(raw ? JSON.parse(raw) : null)
      }),
      delStoreValue: vi.fn((key: string) => {
        kv.delete(key)
        return Promise.resolve()
      }),
      getAllStoreValues: vi.fn(() =>
        Promise.resolve(Object.fromEntries([...kv.entries()].map(([k, v]) => [k, JSON.parse(v)])))
      ),
      getAllStoreKeys: vi.fn(() => Promise.resolve([...kv.keys()])),
      setAllStoreValues: vi.fn(() => Promise.resolve()),
      setStoreBlob: vi.fn(() => Promise.resolve()),
      getStoreBlob: vi.fn(() => Promise.resolve(null)),
      delStoreBlob: vi.fn(() => Promise.resolve()),
      listStoreBlobKeys: vi.fn(() => Promise.resolve([])),
      getSessionMetaStorage: () => metaStorage,
    }

    vi.doMock('@/platform', () => ({ default: platformMock }))
    vi.doMock('@/components/chat/MessageList', () => ({ clearScrollPositionCache: vi.fn() }))
    vi.doMock('./session/state', () => ({ cancelPendingNameGeneration: vi.fn() }))
    vi.doMock('./sessionHelpers', () => ({
      getSessionMeta: (s: Partial<Session>) => ({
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
    const { default: queryClient } = await import('./queryClient')
    queryClient.clear()

    // Simulate offline / local-model device state (where TanStack Query default networkMode:'online' would pause!)
    onlineManager.setOnline(false)

    // 1. User types "你好" on Home and creates a new session
    const created = await chatStore.createSession({
      name: 'Untitled',
      type: 'chat',
      messages: [],
      settings: { provider: 'local', modelId: 'gemma-4-e4b' },
    })

    // 2. Detail cache MUST be seeded synchronously BEFORE navigation mounts /session/$sessionId
    const cachedAtFrameZero = queryClient.getQueryData<Session | null>(chatStore.QueryKeys.ChatSession(created.id))
    expect(cachedAtFrameZero).not.toBeNull()
    expect(cachedAtFrameZero).not.toBeUndefined()
    expect(cachedAtFrameZero?.id).toBe(created.id)
    expect(cachedAtFrameZero?.type).toBe('chat')

    // 3. Query options MUST run with networkMode:'always' so local SQLite reads NEVER pause offline
    const opts = chatStore.getSessionQueryOptions(created.id)
    expect(opts.networkMode).toBe('always')

    // 4. First user message "你好" is inserted immediately into the new session
    const helloMsg = createUserMessage('msg-hello', '你好')
    await chatStore.insertMessage(created.id, helloMsg)

    const sessionAfterInsert = await chatStore.getSession(created.id)
    expect(sessionAfterInsert).not.toBeNull()
    expect(sessionAfterInsert?.messages).toHaveLength(1)
    expect(sessionAfterInsert?.messages[0]?.contentParts).toEqual([{ type: 'text', text: '你好' }])

    // 5. Even after clearing React Query cache (cold deep-link while offline), SQLite read resolves cleanly
    queryClient.clear()
    const reloadedOffline = await chatStore.getSession(created.id)
    expect(reloadedOffline).not.toBeNull()
    expect(reloadedOffline?.id).toBe(created.id)
    expect(reloadedOffline?.messages[0]?.contentParts).toEqual([{ type: 'text', text: '你好' }])

    // 6. Observer on QueryKeys.ChatSession(created.id) immediately resolves data without entering "not found"
    const observerState = queryClient.getQueryState<Session | null>(chatStore.QueryKeys.ChatSession(created.id))
    expect(observerState?.status).toBe('success')
    expect(observerState?.data?.id).toBe(created.id)
    expect(observerState?.fetchStatus).toBe('idle')
  })

  it('never writes null tombstones into storage when BaseStorage.getItem misses with initialValue=null', async () => {
    const kv = new Map<string, unknown>()
    const setStoreValue = vi.fn((key: string, value: unknown) => {
      kv.set(key, value)
      return Promise.resolve()
    })
    const getStoreValue = vi.fn((key: string) => Promise.resolve(kv.get(key) ?? null))

    vi.doMock('@/platform', () => ({
      default: {
        getStorageType: () => 'MOBILE_SQLITE',
        setStoreValue,
        getStoreValue,
        delStoreValue: vi.fn(() => Promise.resolve()),
        getAllStoreValues: vi.fn(() => Promise.resolve({})),
        getAllStoreKeys: vi.fn(() => Promise.resolve([])),
        setAllStoreValues: vi.fn(() => Promise.resolve()),
        setStoreBlob: vi.fn(() => Promise.resolve()),
        getStoreBlob: vi.fn(() => Promise.resolve(null)),
        delStoreBlob: vi.fn(() => Promise.resolve()),
        listStoreBlobKeys: vi.fn(() => Promise.resolve([])),
      },
    }))

    const { default: BaseStorage } = await import('@/storage/BaseStorage')
    const baseStorage = new BaseStorage()

    // Missing session read with initialValue = null must NOT persist "null" back into SQLite
    const missing = await baseStorage.getItem<Session | null>('session:does-not-exist', null)
    expect(missing).toBeNull()
    expect(setStoreValue).not.toHaveBeenCalled()

    // Missing non-null default (e.g. configVersion = 0) still persists as expected
    const version = await baseStorage.getItem<number>('configVersion', 0)
    expect(version).toBe(0)
    expect(setStoreValue).toHaveBeenCalledWith('configVersion', 0)
  })
})
