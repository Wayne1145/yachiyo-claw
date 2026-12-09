import type { Session, TaskSession } from '@shared/types'
import * as chatStore from '@/stores/chatStore'
import {
  createTaskSession,
  getTaskSession,
  listAllTaskSessions,
  taskSessionStore,
  updateTaskSession,
} from '@/stores/taskSessionStore'
import { getAgentWorkingDirectory } from './agent-broker'
import { copyAgentSessionConfig, getAgentSessionConfig, saveAgentSessionConfig } from './agent-session-config'
import { createChatSessionFromTask, sanitizeBridgedMessage, syncTaskSessionToChat } from './conversation-sync'

async function cancelActiveChatSessionGenerations(
  chat: Session,
  options?: { persistCleanup?: boolean }
): Promise<boolean> {
  let hadActiveGeneration = false
  for (const message of chat.messages) {
    if (
      message.cancel ||
      message.generating ||
      (message.contentParts || []).some((part) => part.type === 'tool-call' && part.state === 'call')
    ) {
      message.cancel?.()
      hadActiveGeneration = true
    }
  }
  for (const thread of chat.threads ?? []) {
    for (const message of thread.messages) {
      if (
        message.cancel ||
        message.generating ||
        (message.contentParts || []).some((part) => part.type === 'tool-call' && part.state === 'call')
      ) {
        message.cancel?.()
        hadActiveGeneration = true
      }
    }
  }

  if (!hadActiveGeneration) {
    return false
  }

  // Yield one microtask so in-flight AbortSignal listeners observe cancellation
  // before we serialize the cleaned stopped snapshot into chatStore.
  await Promise.resolve()

  if (options?.persistCleanup) {
    const cleanedMessages = chat.messages.map((message) => sanitizeBridgedMessage(message))
    const cleanedThreads = chat.threads?.map((thread) => ({
      ...thread,
      messages: thread.messages.map((message) => sanitizeBridgedMessage(message)),
    }))
    await Promise.resolve(
      chatStore.updateSessionWithMessages(chat.id, {
        messages: cleanedMessages,
        ...(cleanedThreads ? { threads: cleanedThreads } : {}),
      })
    ).catch(() => undefined)
  }

  return true
}

export async function findTaskForChatSession(sessionId: string): Promise<TaskSession | null> {
  const tasks = await listAllTaskSessions()
  return tasks.find((task) => task.linkedSessionId === sessionId) || null
}

export async function ensureAgentTaskForChat(sessionId: string): Promise<TaskSession> {
  const chat = await chatStore.getSession(sessionId)
  if (!chat) throw new Error('chat_session_not_found')

  // Stop any in-flight Chat stream and clear transient `generating` flags on the
  // Chat session before copying into Agent mode so async abort writes cannot race.
  await cancelActiveChatSessionGenerations(chat, { persistCleanup: true })

  // Mirror the initiator (Chat) as the single source of truth in its exact array order.
  // Never re-sort by `timestamp`: editing an older message in Chat updates its timestamp
  // to `Date.now()`, which previously teleported edited messages to the end, dropped edits,
  // and resurrected deleted messages from stale task history.
  const mirroredMessages = chat.messages
    .filter((message) => message.role !== 'system')
    .map((message) => sanitizeBridgedMessage(message))
  const workingDirectory = getAgentSessionConfig(sessionId).workingDirectory || getAgentWorkingDirectory()
  const existing = await findTaskForChatSession(sessionId)
  if (existing) {
    const { cancelTaskGeneration, isTaskGenerating } = await import('@/stores/taskSessionActions')
    if (isTaskGenerating()) {
      await cancelTaskGeneration(existing.id)
    }
    return (
      (await updateTaskSession(
        existing.id,
        {
          name: chat.name,
          messages: mirroredMessages,
          ...(chat.settings ? { settings: chat.settings } : {}),
          workingDirectory,
        },
        { skipLinkedChatSync: true }
      )) || existing
    )
  }

  return createTaskSession({
    linkedSessionId: chat.id,
    name: chat.name,
    workingDirectory,
    messages: mirroredMessages,
    ...(chat.settings ? { settings: chat.settings } : {}),
  })
}

export async function ensureChatSessionForTask(taskId: string): Promise<string> {
  // Actively stop any in-flight Agent loop before mirroring Task -> Chat so
  // background steps cannot keep running or overwrite Chat after switching.
  const { cancelTaskGeneration } = await import('@/stores/taskSessionActions')
  await cancelTaskGeneration(taskId)

  const task = await getTaskSession(taskId)
  if (!task) throw new Error('task_session_not_found')

  if (task.linkedSessionId) {
    const linked = await chatStore.getSession(task.linkedSessionId)
    if (linked) {
      await cancelActiveChatSessionGenerations(linked, { persistCleanup: false })
      await syncTaskSessionToChat(task)
      return linked.id
    }
  }

  const chat = await createChatSessionFromTask(task)
  await updateTaskSession(task.id, { linkedSessionId: chat.id }, { skipLinkedChatSync: true })
  return chat.id
}

export async function openChatSessionAsAgent(sessionId: string): Promise<void> {
  const task = await ensureAgentTaskForChat(sessionId)
  copyAgentSessionConfig(sessionId, task.id)
  saveAgentSessionConfig(task.id, { enabled: true, configured: true })
  taskSessionStore.getState().setCurrentTaskId(task.id)
  const { router } = await import('@/router')
  await router.navigate({ to: '/task/$taskId', params: { taskId: task.id } })
}

export async function openTaskSessionAsChat(taskId: string): Promise<void> {
  if (taskSessionStore.getState().currentTaskId === taskId) {
    taskSessionStore.getState().setCurrentTaskId(null)
  }
  const sessionId = await ensureChatSessionForTask(taskId)
  copyAgentSessionConfig(taskId, sessionId)
  saveAgentSessionConfig(sessionId, { enabled: false, allowDangerousForConversation: false })
  const { switchCurrentSession } = await import('@/stores/session/crud')
  switchCurrentSession(sessionId)
}
