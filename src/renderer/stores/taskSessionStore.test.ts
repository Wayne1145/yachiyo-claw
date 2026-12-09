// @vitest-environment jsdom

import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const cancelTaskGenerationMock = vi.hoisted(() => vi.fn())
vi.mock('./taskSessionActions', () => ({
  cancelTaskGeneration: cancelTaskGenerationMock,
}))

import { queryClient } from './queryClient'
import {
  createTaskSession,
  deleteTaskSession,
  getTaskSession,
  TASK_SESSION_QUERY_KEY,
  updateTaskSession,
} from './taskSessionStore'

describe('task session creation', () => {
  beforeEach(() => {
    cancelTaskGenerationMock.mockClear()
  })

  it('publishes a persisted task to the route cache before returning', async () => {
    const session = await createTaskSession({
      name: 'New Task',
      workingDirectory: 'default',
      messages: [],
    })

    expect(queryClient.getQueryData([TASK_SESSION_QUERY_KEY, session.id])).toEqual(session)
    await expect(getTaskSession(session.id)).resolves.toEqual(session)
  })

  it('patches tokens without reverting unpersisted streamed content', async () => {
    const session = await createTaskSession({ name: 'Streaming', workingDirectory: 'default', messages: [
      { id: 'answer', role: 'assistant', generating: true, contentParts: [{ type: 'text', text: 'before' }] },
    ] })
    const key = [TASK_SESSION_QUERY_KEY, session.id]
    queryClient.setQueryData(key, { ...session, messages: [
      { ...session.messages[0], contentParts: [{ type: 'text', text: 'latest token' }] },
    ] })
    await updateTaskSession(session.id, current => ({ messages: current.messages.map(message => ({
      ...message, tokenCountMap: { default: 3 },
    })) }))
    const stored = await getTaskSession(session.id)
    expect(stored?.messages[0].contentParts).toEqual([{ type: 'text', text: 'latest token' }])
    expect(stored?.messages[0].generating).toBe(true)
  })

  it('evicts the detail query cache when deleting a task session', async () => {
    const session = await createTaskSession({
      name: 'Disposable Task',
      workingDirectory: 'default',
      messages: [],
    })

    expect(queryClient.getQueryData([TASK_SESSION_QUERY_KEY, session.id])).toEqual(session)
    await deleteTaskSession(session.id)
    expect(cancelTaskGenerationMock).toHaveBeenCalledWith(session.id)
    expect(queryClient.getQueryData([TASK_SESSION_QUERY_KEY, session.id])).toBeUndefined()
    await expect(getTaskSession(session.id)).resolves.toBeNull()
  })
})
