/**
 * This module contains all fundamental operations for chat sessions and messages.
 * It uses react-query for caching.
 * */

import {
  type Message,
  type Session,
  type SessionMeta,
  type SessionMetaPage,
  type SessionMetaRecord,
  type SessionSettings,
  SessionSettingsSchema,
  type Updater,
  type UpdaterFn,
} from '@shared/types'
import { type InfiniteData, useInfiniteQuery, useQuery } from '@tanstack/react-query'
import compact from 'lodash/compact'
import isEmpty from 'lodash/isEmpty'
import { useMemo } from 'react'
import { v4 as uuidv4 } from 'uuid'
import { useShallow } from 'zustand/react/shallow'
import platform from '@/platform'
import storage, { StorageKey } from '@/storage'
import type { SessionMetaStorage } from '@/storage/SessionMetaStorage'
import { sortSessionRecords } from '@/storage/SessionMetaStorage'
import { StorageKeyGenerator } from '@/storage/StoreStorage'
import * as defaults from '../../shared/defaults'
import { getLogger } from '../lib/utils'
import { migrateSession } from '../utils/session-utils'
import { shouldPruneSession } from './sessionPrune'
import { uiStore } from './uiStore'

const log = getLogger('chat-store')

import { clearScrollPositionCache } from '@/components/chat/MessageList'
import { clearCompactionUIState } from './atoms/compactionAtoms'
import { cleanupSessionAtomCache } from './atoms/throttleWriteSessionAtom'
import { inputBoxLinksFamily, inputBoxPreConstructedMessageFamily } from './atoms/uiAtoms'
import { lastUsedModelStore } from './lastUsedModelStore'
import queryClient from './queryClient'
import { cancelPendingNameGeneration } from './session/state'
import { getSessionMeta } from './sessionHelpers'
import { settingsStore, useSettingsStore } from './settingsStore'
import { UpdateQueue } from './updateQueue'

export const QueryKeys = {
  ChatSessionsList: ['chat-sessions-list'],
  ChatSession: (id: string) => ['chat-session', id],
  ChatSessionSettings: (id: string) => ['chat-session-settings', id],
}

// MARK: session meta storage

let _metaStorage: SessionMetaStorage | null = null
let _metaStorageInitPromise: Promise<SessionMetaStorage> | null = null

export async function getMetaStorage(): Promise<SessionMetaStorage> {
  if (_metaStorage) {
    return _metaStorage
  }
  if (!_metaStorageInitPromise) {
    const instance = platform.getSessionMetaStorage()
    _metaStorageInitPromise = instance
      .initialize()
      .then(() => {
        _metaStorage = instance
        return instance
      })
      .catch((error) => {
        _metaStorageInitPromise = null
        throw error
      })
  }
  return _metaStorageInitPromise
}

// MARK: session list operations

type InfiniteSessionData = InfiniteData<SessionMetaPage, number>

async function _listSessionsMetaPage(cursor: number): Promise<SessionMetaPage> {
  console.debug('chatStore', 'listSessionsMetaPage', cursor)
  try {
    const metaStorage = await getMetaStorage()
    return await metaStorage.getPage(cursor)
  } catch (error) {
    log.error('Failed to read session list page from DB:', error)
    throw error
  }
}

const listSessionsMetaQueryOptions = {
  queryKey: QueryKeys.ChatSessionsList,
  queryFn: ({ pageParam }: { pageParam: number }) => _listSessionsMetaPage(pageParam),
  getNextPageParam: (lastPage: SessionMetaPage) => lastPage.nextCursor,
  initialPageParam: 0,
  staleTime: Infinity,
  networkMode: 'always' as const,
}

/** Get all currently cached session metas (flattened from loaded pages). */
export function getCachedSessionsMeta(): SessionMetaRecord[] {
  const data = queryClient.getQueryData<InfiniteSessionData>(QueryKeys.ChatSessionsList)
  if (!data) return []
  return data.pages.flatMap((p) => p.items)
}

/** Get all session metas. Returns cached data if available, otherwise fetches first page. */
export async function listSessionsMeta(): Promise<SessionMetaRecord[]> {
  const cached = getCachedSessionsMeta()
  if (cached.length > 0) return cached
  const data = await queryClient.fetchInfiniteQuery(listSessionsMetaQueryOptions)
  return data.pages.flatMap((p) => p.items)
}

/** Get all session metas from storage, bypassing the paginated cache. */
export async function listAllSessionsMeta(): Promise<SessionMetaRecord[]> {
  const metaStorage = await getMetaStorage()
  return await metaStorage.getAll()
}

export function useSessionList() {
  const result = useInfiniteQuery(listSessionsMetaQueryOptions)
  const sessionMetaList = useMemo(() => result.data?.pages.flatMap((p) => p.items), [result.data])
  return {
    sessionMetaList,
    refetch: result.refetch,
    fetchNextPage: result.fetchNextPage,
    hasNextPage: result.hasNextPage,
    isFetchingNextPage: result.isFetchingNextPage,
  }
}

/**
 * Update the paginated session list cache.
 * Flattens all loaded pages, applies the updater, then re-packs into a single page
 * preserving the nextCursor for further pagination.
 */
export function updateSessionListData(updater: (items: SessionMetaRecord[]) => SessionMetaRecord[]) {
  queryClient.setQueryData<InfiniteSessionData>(QueryKeys.ChatSessionsList, (old) => {
    if (!old || !old.pages.length) return old
    const allItems = old.pages.flatMap((p) => p.items)
    const updated = updater(allItems)
    const lastPage = old.pages[old.pages.length - 1]
    const delta = updated.length - allItems.length
    return {
      pages: [
        {
          items: updated,
          nextCursor: lastPage.nextCursor !== null ? lastPage.nextCursor + delta : null,
          total: (lastPage.total || 0) + delta,
        },
      ],
      pageParams: [0],
    }
  })
}

/** Re-read the first session list page from DB and update cache. Use for bulk operations only. */
export async function refreshSessionListCache() {
  const firstPage = await _listSessionsMetaPage(0)
  queryClient.setQueryData<InfiniteSessionData>(QueryKeys.ChatSessionsList, {
    pages: [firstPage],
    pageParams: [0],
  })
}

// MARK: session operations

// get session
async function _getSessionById(id: string): Promise<Session | null> {
  console.debug('chatStore', 'getSessionById', id)
  const storageKey = StorageKeyGenerator.session(id)
  try {
    const session = await storage.getItem<Session | null>(storageKey, null)
    if (!session) {
      return null
    }
    return migrateSession(session)
  } catch (error) {
    log.error(`Failed to read session from storage (key: ${storageKey}, sessionId: ${id}):`, error)
    // Re-throw to prevent incorrect state
    throw error
  }
}

export const getSessionQueryOptions = (sessionId: string) => ({
  queryKey: QueryKeys.ChatSession(sessionId),
  queryFn: () => _getSessionById(sessionId),
  staleTime: Infinity,
  networkMode: 'always' as const,
})

export async function getSession(sessionId: string) {
  return await queryClient.fetchQuery(getSessionQueryOptions(sessionId))
}

export function useSession(sessionId: string | null) {
  const effectiveSessionId = sessionId && sessionId !== 'new' ? sessionId : null
  const { data: session, ...rest } = useQuery({
    ...getSessionQueryOptions(effectiveSessionId ?? ''),
    enabled: !!effectiveSessionId,
  })
  return { session, ...rest }
}

function _setSessionCache(sessionId: string, updated: Session | null) {
  // 1. update session cache 2. session settings do not use cache now
  queryClient.setQueryData(QueryKeys.ChatSession(sessionId), updated)
}

async function runInChunks<T>(items: T[], chunkSize: number, worker: (item: T) => Promise<void>) {
  for (let i = 0; i < items.length; i += chunkSize) {
    await Promise.all(items.slice(i, i + chunkSize).map((item) => worker(item)))
  }
}

// create session
export async function createSession(newSession: Omit<Session, 'id'>, previousId?: string) {
  console.debug('chatStore', 'createSession', newSession)
  const { chat: lastUsedChatModel, picture: lastUsedPictureModel } = lastUsedModelStore.getState()
  const session = {
    ...newSession,
    id: uuidv4(),
    settings: {
      ...(newSession.type === 'picture' ? lastUsedPictureModel : lastUsedChatModel),
      ...newSession.settings,
    },
  }
  await storage.setItemNow(StorageKeyGenerator.session(session.id), session)

  const metaStorage = await getMetaStorage()
  let sortOrder = Date.now()
  if (previousId) {
    const currentList = getCachedSessionsMeta()
    const prevIndex = currentList.findIndex((s) => s.id === previousId)
    if (prevIndex >= 0) {
      const prevSortOrder = currentList[prevIndex].sortOrder
      const nextSortOrder =
        prevIndex + 1 < currentList.length ? currentList[prevIndex + 1].sortOrder : prevSortOrder - 2000
      sortOrder = (prevSortOrder + nextSortOrder) / 2
    }
  }

  const record: SessionMetaRecord = {
    ...getSessionMeta(session),
    sortOrder,
    createdAt: Date.now(),
  }
  await metaStorage.create(record)

  // Seed the detail cache synchronously before navigation so the session route,
  // shell header, and first-message submission all resolve on frame 0 without a read gap.
  _setSessionCache(session.id, migrateSession(session))
  updateSessionListData((items) => sortSessionRecords([...items, record]))

  return session
}

const MAX_IDLE_SESSION_QUEUES = 24
const sessionUpdateQueues = new Map<string, UpdateQueue<Session>>()

function evictIdleSessionQueues(keepSessionId?: string) {
  if (sessionUpdateQueues.size <= MAX_IDLE_SESSION_QUEUES) {
    return
  }
  for (const [id, queue] of sessionUpdateQueues) {
    if (sessionUpdateQueues.size <= MAX_IDLE_SESSION_QUEUES) {
      break
    }
    if (id !== keepSessionId && queue.isIdle()) {
      sessionUpdateQueues.delete(id)
    }
  }
}

function getOrCreateSessionUpdateQueue(sessionId: string): UpdateQueue<Session> {
  const existing = sessionUpdateQueues.get(sessionId)
  if (existing) {
    // Refresh LRU position
    sessionUpdateQueues.delete(sessionId)
    sessionUpdateQueues.set(sessionId, existing)
    return existing
  }
  // do not use await here to avoid data race
  const queue = new UpdateQueue<Session>(
    () => getSession(sessionId),
    async (session) => {
      if (session) {
        console.debug('chatStore', 'persist session', sessionId)
        await storage.setItemNow(StorageKeyGenerator.session(sessionId), session)
      }
    }
  )
  sessionUpdateQueues.set(sessionId, queue)
  evictIdleSessionQueues(sessionId)
  return queue
}

function isSameBackgroundImage(
  a: Session['backgroundImage'],
  b: Session['backgroundImage']
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  if (a.type !== b.type) return false
  if (a.type === 'storage-key' && b.type === 'storage-key') {
    return a.storageKey === b.storageKey
  }
  if (a.type === 'url' && b.type === 'url') {
    return a.url === b.url
  }
  return false
}

export function haveSessionMetaFieldsChanged(prev: Session, next: Session): boolean {
  return (
    prev.id !== next.id ||
    prev.name !== next.name ||
    prev.starred !== next.starred ||
    prev.hidden !== next.hidden ||
    prev.assistantAvatarKey !== next.assistantAvatarKey ||
    prev.picUrl !== next.picUrl ||
    prev.type !== next.type ||
    !isSameBackgroundImage(prev.backgroundImage, next.backgroundImage)
  )
}

export function getActiveSessionUpdateQueueCount(): number {
  return sessionUpdateQueues.size
}

export async function updateSessionWithMessages(
  sessionId: string,
  updater: Updater<Session>,
  options?: { skipCacheUpdate?: boolean }
) {
  const queue = getOrCreateSessionUpdateQueue(sessionId)
  let needUpdateSessionList = true
  let prevSnapshot: Session | undefined
  const updated = await queue.set((prev) => {
    if (!prev) {
      throw new Error(`Session ${sessionId} not found`)
    }
    prevSnapshot = prev
    if (typeof updater === 'function') {
      return updater(prev)
    } else {
      if (isEmpty(getSessionMeta(updater as SessionMeta))) {
        needUpdateSessionList = false
      }
      return { ...prev, ...updater }
    }
  })
  const metaChanged = !prevSnapshot || haveSessionMetaFieldsChanged(prevSnapshot, updated)
  if (needUpdateSessionList && metaChanged) {
    const newMeta = getSessionMeta(updated)
    const metaStorage = await getMetaStorage()
    await metaStorage.update(sessionId, newMeta)
    updateSessionListData((items) =>
      sortSessionRecords(items.map((s) => (s.id === sessionId ? { ...s, ...newMeta } : s)))
    )
  }
  if (!options?.skipCacheUpdate) {
    _setSessionCache(sessionId, updated)
  }
  evictIdleSessionQueues(sessionId)
  return updated
}

// 这里只能修改messages之外的字段
export async function updateSession(sessionId: string, updater: Updater<Omit<Session, 'messages'>>) {
  return await updateSessionWithMessages(sessionId, (session) => {
    if (!session) {
      throw new Error(`Session ${sessionId} not found`)
    }
    const updated = typeof updater === 'function' ? updater(session) : updater
    return {
      ...session,
      ...updated,
    }
  })
}

// only update session cache without touching storage, for performance sensitive usage
export async function updateSessionCache(sessionId: string, updater: Updater<Session>) {
  let session = queryClient.getQueryData<Session | null>(QueryKeys.ChatSession(sessionId))
  if (session === undefined) {
    session = await getSession(sessionId)
  }
  if (!session) {
    throw new Error(`Session ${sessionId} not found`)
  }
  queryClient.setQueryData(QueryKeys.ChatSession(sessionId), (old: Session | undefined | null) => {
    if (!old) {
      return old
    }
    if (typeof updater === 'function') {
      return updater(old)
    } else {
      return { ...old, ...updater }
    }
  })
}

function cancelActiveSessionGenerations(sessionId: string) {
  const cached = queryClient.getQueryData<Session | null>(QueryKeys.ChatSession(sessionId))
  if (!cached) return
  for (const msg of cached.messages) {
    msg?.cancel?.()
  }
  for (const thread of cached.threads ?? []) {
    for (const msg of thread.messages) {
      msg?.cancel?.()
    }
  }
}

function cleanupSessionRuntimeState(id: string) {
  uiStore.getState().clearSessionWebBrowsing(id)
  uiStore.getState().removeSessionKnowledgeBase(id)
  clearCompactionUIState(id)
  cancelPendingNameGeneration(id)
  inputBoxLinksFamily.remove(id)
  inputBoxPreConstructedMessageFamily.remove(id)
  cleanupSessionAtomCache(id)
  clearScrollPositionCache(id)
  sessionUpdateQueues.delete(id)
  queryClient.removeQueries({ queryKey: QueryKeys.ChatSession(id), exact: true, type: 'inactive' })
}

export async function deleteSession(id: string) {
  console.debug('chatStore', 'deleteSession', id)
  cancelActiveSessionGenerations(id)
  if (platform.type === 'mobile') {
    try {
      await platform.getSessionAttachmentRagController().deleteSessionAttachments(id)
    } catch (error) {
      console.warn('Failed to cleanup session attachment RAG entries for session deletion:', error)
    }
  }
  await storage.removeItem(StorageKeyGenerator.session(id))
  _setSessionCache(id, null)
  const metaStorage = await getMetaStorage()
  await metaStorage.delete(id)
  updateSessionListData((items) => items.filter((session) => session.id !== id))
  // Clean up UI state and caches to prevent memory leaks
  cleanupSessionRuntimeState(id)
}

export async function deleteSessions(ids: string[]) {
  const uniqueIds = [...new Set(ids)]
  if (uniqueIds.length === 0) return

  for (const id of uniqueIds) {
    cancelActiveSessionGenerations(id)
  }

  if (platform.type === 'mobile') {
    await runInChunks(uniqueIds, 10, async (id) => {
      try {
        await platform.getSessionAttachmentRagController().deleteSessionAttachments(id)
      } catch (error) {
        console.warn('Failed to cleanup session attachment RAG entries for session deletion:', error)
      }
    })
  }

  await runInChunks(uniqueIds, 20, async (id) => {
    await storage.removeItem(StorageKeyGenerator.session(id))
  })

  for (const id of uniqueIds) {
    _setSessionCache(id, null)
  }

  const metaStorage = await getMetaStorage()
  await metaStorage.deleteMany(uniqueIds)
  await refreshSessionListCache()

  for (const id of uniqueIds) {
    cleanupSessionRuntimeState(id)
  }
}

/**
 * Removes abandoned drafts created while opening the mobile shell. System prompts do not count as a
 * user message, and a short grace period preserves a just-opened composer. Starred sessions, sessions
 * with branches, and any id in {@link protectedIds} (e.g. scheduled-task sessions) are never removed.
 */
export async function pruneAbandonedEmptySessions(graceMs = 60_000, protectedIds?: ReadonlySet<string>): Promise<number> {
  const cutoff = Date.now() - graceMs
  const records = await listAllSessionsMeta()
  const stale = records.filter((record) => record.createdAt < cutoff)
  const emptyIds: string[] = []
  for (const record of stale) {
    const session = await getSession(record.id)
    if (shouldPruneSession(session, protectedIds?.has(record.id) ?? false)) emptyIds.push(record.id)
  }
  await deleteSessions(emptyIds)
  return emptyIds.length
}

// MARK: session settings operations

function mergeDefaultSessionSettings(session: Pick<Session, 'type' | 'settings'>): SessionSettings {
  if (session.type === 'picture') {
    return SessionSettingsSchema.parse({
      ...defaults.pictureSessionSettings(),
      ...session.settings,
    })
  } else {
    return SessionSettingsSchema.parse({
      ...defaults.chatSessionSettings(),
      ...session.settings,
    })
  }
}

function selectSessionSettingsSlice(session: Session | null | undefined): Pick<Session, 'type' | 'settings'> | null {
  if (!session) {
    return null
  }
  return {
    type: session.type,
    settings: session.settings,
  }
}

// session settings is copied from global settings when session is created, so no need to merge global settings here
export function useSessionSettings(sessionId: string | null) {
  const effectiveSessionId = sessionId && sessionId !== 'new' ? sessionId : null
  // Select only type + settings so TanStack Query structural sharing prevents re-renders on every streaming token.
  const { data: sessionSlice } = useQuery({
    ...getSessionQueryOptions(effectiveSessionId ?? ''),
    enabled: !!effectiveSessionId,
    select: selectSessionSettingsSlice,
  })
  const hasSession = sessionSlice !== null && sessionSlice !== undefined
  const globalFallbackSettings = useSettingsStore(
    useShallow((state) => {
      if (hasSession) {
        return null
      }
      return {
        maxContextMessageCount: state.maxContextMessageCount,
        temperature: state.temperature,
        topP: state.topP,
        maxTokens: state.maxTokens,
        stream: state.stream,
        reasoningStrength: state.reasoningStrength,
        autoCompaction: state.autoCompaction,
      }
    })
  )

  const sessionSettings = useMemo(() => {
    if (!sessionSlice) {
      return SessionSettingsSchema.parse(globalFallbackSettings ?? {})
    }
    return mergeDefaultSessionSettings(sessionSlice)
  }, [sessionSlice, globalFallbackSettings])

  return useMemo(() => ({ sessionSettings }), [sessionSettings])
}

export async function getSessionSettings(sessionId: string) {
  const session = await getSession(sessionId)
  if (!session) {
    const globalSettings = settingsStore.getState().getSettings()
    return SessionSettingsSchema.parse(globalSettings)
  }
  return mergeDefaultSessionSettings(session)
}

// MARK: message operations

// list messages
export async function listMessages(sessionId?: string | null): Promise<Message[]> {
  console.debug('chatStore', 'listMessages', sessionId)
  if (!sessionId) {
    return []
  }
  const session = await getSession(sessionId)
  if (!session) {
    return []
  }
  return session.messages
}

export async function insertMessage(sessionId: string, message: Message, previousId?: string) {
  await updateSessionWithMessages(sessionId, (session) => {
    if (!session) {
      throw new Error(`session ${sessionId} not found`)
    }

    if (previousId) {
      // try to find insert position in message list
      let previousIndex = session.messages.findIndex((m) => m.id === previousId)

      if (previousIndex >= 0) {
        return {
          ...session,
          messages: [
            ...session.messages.slice(0, previousIndex + 1),
            message,
            ...session.messages.slice(previousIndex + 1),
          ],
        } satisfies Session
      }

      // try to find insert position in threads
      if (session.threads) {
        for (const thread of session.threads) {
          previousIndex = thread.messages.findIndex((m) => m.id === previousId)
          if (previousIndex >= 0) {
            return {
              ...session,
              threads: session.threads.map((th) => {
                if (th.id === thread.id) {
                  return {
                    ...thread,
                    messages: [
                      ...thread.messages.slice(0, previousIndex + 1),
                      message,
                      ...thread.messages.slice(previousIndex + 1),
                    ],
                  }
                }
                return th
              }),
            } satisfies Session
          }
        }
      }
    }
    // no previous message, insert to tail of current thread
    return {
      ...session,
      messages: [...session.messages, message],
    } satisfies Session
  })
}

export async function updateMessageCache(sessionId: string, messageId: string, updater: Updater<Message>) {
  return await updateMessage(sessionId, messageId, updater, true)
}

export async function updateMessages(sessionId: string, updater: Updater<Message[]>) {
  return await updateSessionWithMessages(sessionId, (session) => {
    if (!session) {
      throw new Error(`session ${sessionId} not found`)
    }
    const updated = compact(typeof updater === 'function' ? updater(session.messages) : updater)
    return {
      ...session,
      messages: updated,
    }
  })
}

export async function updateMessage(
  sessionId: string,
  messageId: string,
  updater: Updater<Message>,
  onlyUpdateCache?: boolean,
  options?: { skipCacheUpdate?: boolean }
) {
  const applyUpdater = (session: Session | null | undefined) => {
    if (!session) {
      throw new Error(`session ${sessionId} not found`)
    }

    const updateMessages = (messages: Message[]) => {
      return messages.map((m) => {
        if (m.id !== messageId) {
          return m
        }
        const updated = typeof updater === 'function' ? updater(m) : updater
        return {
          ...m,
          ...updated,
        } satisfies Message
      })
    }
    const message = session.messages.find((m) => m.id === messageId)
    if (message) {
      return {
        ...session,
        messages: updateMessages(session.messages),
      }
    }

    // try find message in threads
    if (session.threads) {
      for (const thread of session.threads) {
        const message = thread.messages.find((m) => m.id === messageId)
        if (message) {
          return {
            ...session,
            threads: session.threads.map((th) => {
              if (th.id !== thread.id) {
                return th
              }
              return {
                ...th,
                messages: updateMessages(th.messages),
              }
            }),
          } satisfies Session
        }
      }
    }

    return session
  }

  if (onlyUpdateCache) {
    await updateSessionCache(sessionId, applyUpdater)
  } else if (options) {
    await updateSessionWithMessages(sessionId, applyUpdater, options)
  } else {
    await updateSessionWithMessages(sessionId, applyUpdater)
  }
}

export async function removeMessage(sessionId: string, messageId: string) {
  return await updateSessionWithMessages(sessionId, (session) => {
    if (!session) {
      throw new Error(`session ${sessionId} not found`)
    }

    const messageToDelete =
      session.messages.find((m) => m.id === messageId) ??
      session.threads?.flatMap((thread) => thread.messages).find((m) => m.id === messageId)
    messageToDelete?.cancel?.()
    const isSummaryMessage = messageToDelete?.isSummary === true

    const newMessages = session.messages.filter((m) => m.id !== messageId)
    const newThreads = session.threads?.map((thread) => ({
      ...thread,
      messages: thread.messages.filter((m) => m.id !== messageId),
      compactionPoints: isSummaryMessage
        ? thread.compactionPoints?.filter((cp) => cp.summaryMessageId !== messageId)
        : thread.compactionPoints,
    }))

    const newCompactionPoints = isSummaryMessage
      ? session.compactionPoints?.filter((cp) => cp.summaryMessageId !== messageId)
      : session.compactionPoints

    // Clean up empty fork branches after message removal and auto-switch if needed
    const { messages: finalMessages, messageForksHash: newMessageForksHash } = cleanupEmptyForkBranches(
      session.messageForksHash,
      newMessages,
      newThreads
    )

    return {
      ...session,
      messages: finalMessages,
      threads: newThreads,
      messageForksHash: newMessageForksHash,
      compactionPoints: newCompactionPoints,
    }
  })
}

/**
 * Clean up empty fork branches after message removal.
 * If the current branch (messages after forkMessageId) is empty, remove it from the fork
 * and automatically switch to another branch by loading its messages.
 */
function cleanupEmptyForkBranches(
  messageForksHash: Session['messageForksHash'],
  messages: Message[],
  threads: Session['threads']
): { messages: Message[]; messageForksHash: Session['messageForksHash'] } {
  if (!messageForksHash) {
    return { messages, messageForksHash }
  }

  let resultHash: Session['messageForksHash'] = messageForksHash
  let resultMessages = messages

  for (const [forkMessageId, forkEntry] of Object.entries(messageForksHash)) {
    // Check if fork point exists in messages
    const forkIndexInMessages = resultMessages.findIndex((m) => m.id === forkMessageId)

    if (forkIndexInMessages >= 0) {
      // Fork is in main messages - check if tail is empty fork point 是 user msg，之后的 bot msg 是具体的分叉
      // 当用户这条消息(fork point)是最后一条消息，后面没了 bot msg，则当前分支是空的
      const currentBranchIsEmpty = forkIndexInMessages === resultMessages.length - 1

      if (currentBranchIsEmpty) {
        // Remove current branch from lists
        const remainingLists = forkEntry.lists.filter((_, index) => index !== forkEntry.position)

        if (remainingLists.length <= 1) {
          // Only one or zero branches left - remove the fork and load remaining messages
          const remainingBranchMessages = remainingLists[0]?.messages ?? []
          // Append remaining branch messages after the fork point
          resultMessages = resultMessages.slice(0, forkIndexInMessages + 1).concat(remainingBranchMessages)
          // Remove this fork from hash
          const { [forkMessageId]: _removed, ...rest } = resultHash ?? {}
          resultHash = Object.keys(rest).length ? rest : undefined
        } else {
          // Multiple branches remain - switch to nearest position and load its messages
          const newPosition = Math.min(forkEntry.position, remainingLists.length - 1)
          const newBranchMessages = remainingLists[newPosition]?.messages ?? []

          // Load the new branch's messages
          resultMessages = resultMessages.slice(0, forkIndexInMessages + 1).concat(newBranchMessages)

          // Clear the messages from the loaded branch (since they're now in main messages)
          const updatedLists = remainingLists.map((list, index) =>
            index === newPosition ? { ...list, messages: [] } : list
          )

          resultHash = {
            ...resultHash,
            [forkMessageId]: {
              ...forkEntry,
              position: newPosition,
              lists: updatedLists,
            },
          }
        }
      }
    } else if (threads) {
      // Fork might be in threads - just update the hash without modifying main messages
      for (const thread of threads) {
        const forkIndexInThread = thread.messages.findIndex((m) => m.id === forkMessageId)
        if (forkIndexInThread >= 0) {
          const currentBranchIsEmpty = forkIndexInThread === thread.messages.length - 1
          if (currentBranchIsEmpty) {
            const remainingLists = forkEntry.lists.filter((_, index) => index !== forkEntry.position)
            if (remainingLists.length <= 1) {
              const { [forkMessageId]: _removed, ...rest } = resultHash ?? {}
              resultHash = Object.keys(rest).length ? rest : undefined
            } else {
              const newPosition = Math.min(forkEntry.position, remainingLists.length - 1)
              resultHash = {
                ...resultHash,
                [forkMessageId]: {
                  ...forkEntry,
                  position: newPosition,
                  lists: remainingLists,
                },
              }
            }
          }
          break
        }
      }
    }
  }

  return { messages: resultMessages, messageForksHash: resultHash }
}

// MARK: data recovery operations

/**
 * Recover session list by scanning all session: prefixed keys in storage
 * This will clear the current session list and rebuild it from all found sessions
 */
export async function recoverSessionList() {
  console.debug('chatStore', 'recoverSessionList')

  // Get all storage keys
  const allKeys = await storage.getAllKeys()

  // Filter keys that match the session: prefix
  const sessionKeys = allKeys.filter((key) => key.startsWith('session:'))

  // Fetch all sessions with their first message timestamp
  const sessionsWithTimestamp: Array<{ meta: SessionMeta; timestamp: number }> = []
  const failedKeys: string[] = []

  for (const key of sessionKeys) {
    try {
      const session = await storage.getItem<Session | null>(key, null)
      if (session) {
        const migratedSession = migrateSession(session)
        const firstMessageTimestamp = migratedSession.messages[0]?.timestamp || 0
        sessionsWithTimestamp.push({
          meta: getSessionMeta(migratedSession),
          timestamp: firstMessageTimestamp,
        })
      }
    } catch (error) {
      // Handle cases where IndexedDB fails to read large values
      // This can happen with "DataError: Failed to read large IndexedDB value" in some browsers
      console.error(`Failed to read session "${key}":`, error)
      failedKeys.push(key)
    }
  }

  if (failedKeys.length > 0) {
    console.warn(`chatStore: Failed to recover ${failedKeys.length} sessions due to read errors`)
  }

  // Sort by first message timestamp (older first)
  sessionsWithTimestamp.sort((a, b) => a.timestamp - b.timestamp)

  // Build SessionMetaRecord entries with sortOrder based on message timestamp
  const now = Date.now()
  const records: SessionMetaRecord[] = sessionsWithTimestamp.map((item, i) => ({
    ...item.meta,
    sortOrder: item.timestamp || now - (sessionsWithTimestamp.length - i) * 1000,
    createdAt: item.timestamp || now - (sessionsWithTimestamp.length - i) * 1000,
  }))

  // Write to new DB (clear first to remove orphaned records)
  const metaStorage = await getMetaStorage()
  await metaStorage.clear()
  await metaStorage.createMany(records)
  await refreshSessionListCache()

  console.debug('chatStore', 'recoverSessionList', `Recovered ${records.length} sessions, ${failedKeys.length} failed`)

  return { recovered: records.length, failed: failedKeys.length }
}
