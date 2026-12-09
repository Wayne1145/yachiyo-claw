import type { Message, Session, TaskSession } from '@shared/types'
import { countMessageWords } from '@shared/utils/message'
import * as chatStore from '@/stores/chatStore'
import { materializeAgentTerminalReply } from '@/stores/session/stream-chunk-processor'
import { finalizePendingToolCalls } from '@/stores/session/utils'
import { initEmptyChatSession } from '@/stores/sessionHelpers'

/**
 * Strips transient runtime/streaming state (`generating`, `cancel`, `status`,
 * pending `call` tool pills) and materializes any legacy `agent_complete` /
 * `agent_blocked` reply text before mirroring a message across Chat <-> Agent.
 * Returns the original object untouched when already clean.
 */
export function sanitizeBridgedMessage(message: Message): Message {
  const existingParts = message.contentParts || []
  const finalizedParts = finalizePendingToolCalls(existingParts, 'Generation stopped')
  const normalizedParts =
    message.role === 'assistant' ? materializeAgentTerminalReply(finalizedParts) : finalizedParts
  const partsChanged = normalizedParts !== existingParts
  const hasTransientState = Boolean(
    message.generating || message.cancel || (message.status && message.status.length > 0)
  )

  if (!partsChanged && !hasTransientState) {
    return message
  }

  return {
    ...message,
    ...(hasTransientState ? { generating: false, cancel: undefined, status: [] } : {}),
    contentParts: normalizedParts,
    ...(partsChanged ? { wordCount: countMessageWords({ ...message, contentParts: normalizedParts }) } : {}),
  }
}

export function mergeTaskMessagesIntoChat(chat: Pick<Session, 'messages'>, taskMessages: Message[]): Message[] {
  const systemMessages = chat.messages.filter((message) => message.role === 'system').slice(0, 1)
  return [
    ...systemMessages,
    ...taskMessages
      .filter((message) => message.role !== 'system')
      .map((message) => sanitizeBridgedMessage(message)),
  ]
}

export async function syncTaskSessionToChat(task: TaskSession): Promise<Session | null> {
  if (!task.linkedSessionId) return null
  const chat = await chatStore.getSession(task.linkedSessionId)
  if (!chat) return null

  return chatStore.updateSessionWithMessages(chat.id, {
    name: task.name,
    messages: mergeTaskMessagesIntoChat(chat, task.messages),
    settings: task.settings || chat.settings,
  })
}

export function createChatSessionFromTask(task: TaskSession): Promise<Session> {
  const emptyChat = initEmptyChatSession()
  return chatStore.createSession({
    ...emptyChat,
    name: task.name,
    messages: mergeTaskMessagesIntoChat(emptyChat, task.messages),
    settings: task.settings || emptyChat.settings,
  })
}
