import type { TaskSession } from '@shared/types'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { v4 as uuidv4 } from 'uuid'
import { createStore, useStore } from 'zustand'
import { combine, persist } from 'zustand/middleware'
import { getLogger } from '@/lib/utils'
import platform from '@/platform'
import type { TaskSessionStorage, TaskSessionUpdate } from '@/storage/TaskSessionStorage'
import { clearCompactionUIState } from '@/stores/atoms/compactionAtoms'
import { queryClient } from '@/stores/queryClient'
import { safeStorage } from '@/stores/safeStorage'

const log = getLogger('task-session-store')

interface TaskSessionUIState {
  currentTaskId: string | null
  initialized: boolean
}

interface TaskSessionUIActions {
  setCurrentTaskId: (id: string | null) => void
  setInitialized: (initialized: boolean) => void
}

export const taskSessionStore = createStore(
  persist(
    combine(
      {
        currentTaskId: null as string | null,
        initialized: false,
      },
      (set) => ({
        setCurrentTaskId: (id: string | null) => set({ currentTaskId: id }),
        setInitialized: (initialized: boolean) => set({ initialized }),
      })
    ),
    {
      name: 'task-session-ui-store',
      version: 0,
      partialize: (state) => ({
        currentTaskId: state.currentTaskId,
      }),
      storage: safeStorage,
    }
  )
)

let storage: TaskSessionStorage | null = null
let initStoragePromise: Promise<void> | null = null

function getStorage(): TaskSessionStorage {
  if (!storage) {
    storage = platform.getTaskSessionStorage()
  }
  return storage
}

async function initializeStore(): Promise<void> {
  const store = taskSessionStore.getState()
  if (store.initialized) return
  if (!initStoragePromise) {
    initStoragePromise = getStorage()
      .initialize()
      .then(() => {
        taskSessionStore.getState().setInitialized(true)
        log.debug('Task session storage initialized')
      })
      .catch((error) => {
        initStoragePromise = null
        log.error('Failed to initialize task session storage:', error)
        throw error
      })
  }
  await initStoragePromise
}

export const TASK_SESSION_QUERY_KEY = 'task-session'
export const TASK_SESSION_LIST_QUERY_KEY = 'task-session-list'

export function useTaskSessionHistory(pageSize: number = 20) {
  return useInfiniteQuery({
    queryKey: [TASK_SESSION_LIST_QUERY_KEY],
    queryFn: async ({ pageParam = 0 }) => {
      const store = taskSessionStore.getState()
      if (!store.initialized) {
        await initializeStore()
      }
      return getStorage().getPage(pageParam, pageSize)
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor,
    initialPageParam: 0,
    staleTime: 1000 * 60 * 5,
    networkMode: 'always',
  })
}

export function useTaskSessionRecord(id: string | null) {
  return useQuery({
    queryKey: [TASK_SESSION_QUERY_KEY, id],
    queryFn: async () => {
      if (!id) return null
      const store = taskSessionStore.getState()
      if (!store.initialized) {
        await initializeStore()
      }
      return getStorage().getById(id)
    },
    enabled: !!id,
    staleTime: 1000 * 60 * 5,
    networkMode: 'always',
  })
}

export async function getTaskSession(id: string): Promise<TaskSession | null> {
  const store = taskSessionStore.getState()
  if (!store.initialized) {
    await initializeStore()
  }
  return getStorage().getById(id)
}

export async function createTaskSession(params: Omit<TaskSession, 'id' | 'createdAt'>): Promise<TaskSession> {
  const store = taskSessionStore.getState()
  if (!store.initialized) {
    await initializeStore()
  }

  const record: TaskSession = {
    id: uuidv4(),
    createdAt: Date.now(),
    ...params,
  }
  await getStorage().create(record)
  // The Android shell and task route mount together after navigation. Seed the detail cache before
  // either observer can issue a read, while the paginated history refreshes in the background.
  queryClient.setQueryData([TASK_SESSION_QUERY_KEY, record.id], record)
  void queryClient.invalidateQueries({ queryKey: [TASK_SESSION_LIST_QUERY_KEY] })
  log.debug('Created task session:', record.id)
  return record
}

export async function listAllTaskSessions(): Promise<TaskSession[]> {
  const store = taskSessionStore.getState()
  if (!store.initialized) {
    await initializeStore()
  }

  const records: TaskSession[] = []
  let cursor = 0
  while (true) {
    const page = await getStorage().getPage(cursor, 100)
    records.push(...page.items)
    if (page.nextCursor === null) return records
    cursor = page.nextCursor
  }
}

export interface UpdateTaskSessionOptions {
  skipCacheUpdate?: boolean
  skipListInvalidation?: boolean
  skipLinkedChatSync?: boolean
}

export async function updateTaskSession(
  id: string,
  updates: TaskSessionUpdate,
  options?: UpdateTaskSessionOptions
): Promise<TaskSession | null> {
  const store = taskSessionStore.getState()
  if (!store.initialized) {
    await initializeStore()
  }

  const updated = await getStorage().update(id, (persisted) => {
    const cached = queryClient.getQueryData<TaskSession>([TASK_SESSION_QUERY_KEY, id])
    const current = cached && (cached.updatedAt ?? 0) >= (persisted.updatedAt ?? 0) ? cached : persisted
    return { ...(typeof updates === 'function' ? updates(current) : updates), updatedAt: Date.now() }
  })
  if (!updated) {
    log.info('Task session not found for update:', id)
  } else {
    if (!options?.skipCacheUpdate) {
      queryClient.setQueryData([TASK_SESSION_QUERY_KEY, id], updated)
    }
    if (!options?.skipListInvalidation) {
      void queryClient.invalidateQueries({ queryKey: [TASK_SESSION_LIST_QUERY_KEY] })
    }
    if (updated.linkedSessionId && !options?.skipLinkedChatSync) {
      try {
        const { syncTaskSessionToChat } = await import('@/mobile/conversation-sync')
        await syncTaskSessionToChat(updated)
      } catch (error) {
        log.error('Failed to sync linked chat session:', error)
      }
    }
  }
  return updated
}

export async function deleteTaskSession(id: string): Promise<void> {
  // Abort any in-flight generation for this task before deleting its persisted record so
  // background tool execution and late stream flushes cannot keep running after deletion.
  await import('./taskSessionActions')
    .then((m) => m.cancelTaskGeneration(id))
    .catch(() => undefined)

  const store = taskSessionStore.getState()
  if (!store.initialized) {
    await initializeStore()
  }

  await getStorage().delete(id)
  queryClient.removeQueries({ queryKey: [TASK_SESSION_QUERY_KEY, id], exact: true })
  queryClient.invalidateQueries({ queryKey: [TASK_SESSION_LIST_QUERY_KEY] })
  clearCompactionUIState(id)
  log.debug('Deleted task session:', id)

  // Clear current task if it's the one being deleted
  if (taskSessionStore.getState().currentTaskId === id) {
    taskSessionStore.getState().setCurrentTaskId(null)
  }
}

export function useCurrentTaskId() {
  return useStore(taskSessionStore, (s) => s.currentTaskId)
}
