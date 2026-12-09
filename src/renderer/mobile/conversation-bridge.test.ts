/**
 * @vitest-environment jsdom
 */
import type { Message, Session, TaskSession } from '@shared/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  updateSessionWithMessages: vi.fn(),
  createSession: vi.fn(),
  switchCurrentSession: vi.fn(),
  getTaskSession: vi.fn(),
  listAllTaskSessions: vi.fn(),
  createTaskSession: vi.fn(),
  updateTaskSession: vi.fn(),
  cancelTaskGeneration: vi.fn(),
  isTaskGenerating: vi.fn(),
  setCurrentTaskId: vi.fn(),
  currentTaskId: null as string | null,
  navigate: vi.fn(),
}))

vi.mock('@/router', () => ({
  router: { navigate: mocks.navigate },
}))

vi.mock('@/stores/chatStore', () => ({
  getSession: mocks.getSession,
  updateSessionWithMessages: mocks.updateSessionWithMessages,
  createSession: mocks.createSession,
}))

vi.mock('@/stores/sessionActions', () => ({
  switchCurrentSession: mocks.switchCurrentSession,
}))

vi.mock('@/stores/taskSessionActions', () => ({
  cancelTaskGeneration: mocks.cancelTaskGeneration,
  isTaskGenerating: mocks.isTaskGenerating,
}))

vi.mock('@/stores/taskSessionStore', () => ({
  createTaskSession: mocks.createTaskSession,
  getTaskSession: mocks.getTaskSession,
  listAllTaskSessions: mocks.listAllTaskSessions,
  updateTaskSession: mocks.updateTaskSession,
  taskSessionStore: {
    getState: () => ({
      currentTaskId: mocks.currentTaskId,
      setCurrentTaskId: (id: string | null) => {
        mocks.currentTaskId = id
        mocks.setCurrentTaskId(id)
      },
    }),
  },
}))

vi.mock('./agent-broker', () => ({
  getAgentWorkingDirectory: () => '/workspace',
}))

vi.mock('./agent-session-config', () => ({
  copyAgentSessionConfig: vi.fn(),
  getAgentSessionConfig: () => ({ workingDirectory: '/workspace' }),
  saveAgentSessionConfig: vi.fn(),
}))

import { ensureAgentTaskForChat, ensureChatSessionForTask, openTaskSessionAsChat } from './conversation-bridge'

describe('mobile conversation bridge (Chat <-> Agent round-trip integrity)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.currentTaskId = null
    mocks.isTaskGenerating.mockReturnValue(false)
    mocks.cancelTaskGeneration.mockResolvedValue(undefined)
    mocks.navigate.mockResolvedValue(undefined)
  })

  it('preserves initiator array order (never sorts by edited timestamp), mirrors edits, does not resurrect deletions, and cancels active chat stream', async () => {
    const cancelSpy = vi.fn()
    const editedFirstUser: Message = {
      id: 'm1',
      role: 'user',
      // Editing an old message in Chat bumps its timestamp to Date.now() (newer than m2/m3).
      timestamp: 9_999_999,
      contentParts: [{ type: 'text', text: 'Edited first prompt' }],
    }
    const secondAssistant: Message = {
      id: 'm2',
      role: 'assistant',
      timestamp: 2_000,
      contentParts: [{ type: 'text', text: 'Original assistant reply' }],
    }
    const activeStreamAssistant: Message = {
      id: 'm4',
      role: 'assistant',
      timestamp: 4_000,
      generating: true,
      cancel: cancelSpy,
      contentParts: [{ type: 'text', text: 'Partial stream...' }],
    }
    const chat: Session = {
      id: 'chat-1',
      name: 'Chat',
      messages: [
        { id: 'sys', role: 'system', contentParts: [{ type: 'text', text: 'Persona' }] },
        editedFirstUser,
        secondAssistant,
        activeStreamAssistant,
      ],
    } as Session

    const staleExistingTask: TaskSession = {
      id: 'task-1',
      linkedSessionId: 'chat-1',
      name: 'Old task',
      workingDirectory: '/workspace',
      createdAt: 1_000,
      messages: [
        { id: 'm1', role: 'user', timestamp: 1_000, contentParts: [{ type: 'text', text: 'Stale unedited prompt' }] },
        secondAssistant,
        // m3 was deleted in Chat — must NOT resurrect!
        { id: 'm3', role: 'user', timestamp: 3_000, contentParts: [{ type: 'text', text: 'Deleted ghost message' }] },
      ],
    }

    mocks.getSession.mockResolvedValue(chat)
    mocks.listAllTaskSessions.mockResolvedValue([staleExistingTask])
    mocks.updateTaskSession.mockImplementation((_id, patch) => Promise.resolve({ ...staleExistingTask, ...patch }))

    const result = await ensureAgentTaskForChat('chat-1')

    expect(cancelSpy).toHaveBeenCalledTimes(1)
    expect(mocks.updateTaskSession).toHaveBeenCalledWith(
      'task-1',
      expect.objectContaining({
        messages: expect.any(Array),
      }),
      { skipLinkedChatSync: true }
    )

    // Exact Chat order preserved: m1 stays FIRST despite timestamp=9_999_999, edits mirrored, m3 deleted!
    expect(result.messages.map((m) => m.id)).toEqual(['m1', 'm2', 'm4'])
    expect(result.messages[0].contentParts).toEqual([{ type: 'text', text: 'Edited first prompt' }])
    expect(result.messages[2].generating).toBe(false)
    expect(result.messages[2].cancel).toBeUndefined()
  })

  it('cancels active Agent generation and clears currentTaskId before switching Agent -> Chat', async () => {
    const callOrder: string[] = []
    mocks.currentTaskId = 'task-active'
    mocks.cancelTaskGeneration.mockImplementation(() => {
      callOrder.push('cancelTaskGeneration')
      return Promise.resolve()
    })

    const task: TaskSession = {
      id: 'task-active',
      linkedSessionId: 'chat-linked',
      name: 'Agent task',
      workingDirectory: '/workspace',
      createdAt: 1_000,
      messages: [
        { id: 'u1', role: 'user', timestamp: 5_000, contentParts: [{ type: 'text', text: 'First' }] },
        { id: 'a1', role: 'assistant', timestamp: 1_000, contentParts: [{ type: 'text', text: 'Second' }] },
      ],
    }
    const chatCancelSpy = vi.fn()
    const linkedChat: Session = {
      id: 'chat-linked',
      name: 'Chat',
      messages: [
        { id: 'sys', role: 'system', contentParts: [{ type: 'text', text: 'Persona' }] },
        { id: 'old', role: 'assistant', generating: true, cancel: chatCancelSpy, contentParts: [] },
      ],
    } as Session

    mocks.getTaskSession.mockImplementation(() => {
      callOrder.push('getTaskSession')
      return Promise.resolve(task)
    })
    mocks.getSession.mockResolvedValue(linkedChat)
    mocks.updateSessionWithMessages.mockImplementation((_id, patch) => {
      callOrder.push('updateSessionWithMessages')
      return Promise.resolve({ ...linkedChat, ...patch })
    })

    await openTaskSessionAsChat('task-active')

    expect(mocks.setCurrentTaskId).toHaveBeenCalledWith(null)
    expect(callOrder).toEqual(['cancelTaskGeneration', 'getTaskSession', 'updateSessionWithMessages'])
    expect(chatCancelSpy).toHaveBeenCalledTimes(1)
    // Task message order preserved without re-sorting by timestamp!
    const syncPatch = mocks.updateSessionWithMessages.mock.calls[0][1] as { messages: Message[] }
    expect(syncPatch.messages.map((m) => m.id)).toEqual(['sys', 'u1', 'a1'])
    expect(mocks.switchCurrentSession).toHaveBeenCalledWith('chat-linked')
  })

  it('cancels in-flight task generation even when calling ensureChatSessionForTask directly', async () => {
    const task: TaskSession = {
      id: 'task-direct',
      linkedSessionId: 'chat-direct',
      name: 'Direct task',
      workingDirectory: '/workspace',
      createdAt: 1_000,
      messages: [{ id: 'u1', role: 'user', contentParts: [{ type: 'text', text: 'Hi' }] }],
    }
    mocks.getTaskSession.mockResolvedValue(task)
    mocks.getSession.mockResolvedValue({ id: 'chat-direct', name: 'Chat', messages: [] })
    mocks.updateSessionWithMessages.mockResolvedValue({ id: 'chat-direct', name: 'Direct task', messages: task.messages })

    const sessionId = await ensureChatSessionForTask('task-direct')
    expect(mocks.cancelTaskGeneration).toHaveBeenCalledWith('task-direct')
    expect(sessionId).toBe('chat-direct')
  })
})
