import type { Message } from '@shared/types'
import { countMessageWords } from '@shared/utils/message'
import { estimateTokensFromMessages } from '@/packages/token'
import platform from '@/platform'
import * as chatStore from '../chatStore'

/**
 * 在当前主题的最后插入一条消息。
 */
export async function insertMessage(sessionId: string, msg: Message) {
  const session = await chatStore.getSession(sessionId)
  if (!session) {
    return
  }
  msg.wordCount = countMessageWords(msg)
  msg.tokenCount = estimateTokensFromMessages([msg])
  return await chatStore.insertMessage(session.id, msg)
}

/**
 * 在某条消息后面插入新消息。如果消息在历史主题中，也能支持插入
 */
export async function insertMessageAfter(sessionId: string, msg: Message, afterMsgId: string) {
  const session = await chatStore.getSession(sessionId)
  if (!session) {
    return
  }
  msg.wordCount = countMessageWords(msg)
  msg.tokenCount = estimateTokensFromMessages([msg])

  await chatStore.insertMessage(sessionId, msg, afterMsgId)
}

/**
 * 根据 id 修改消息。如果消息在历史主题中，也能支持修改
 */
export async function modifyMessage(
  sessionId: string,
  updated: Message,
  refreshCounting?: boolean,
  updateOnlyCache?: boolean
) {
  const session = await chatStore.getSession(sessionId)
  if (!session) {
    return
  }
  if (refreshCounting) {
    updated.wordCount = countMessageWords(updated)
    updated.tokenCount = estimateTokensFromMessages([updated])
    updated.tokenCountMap = undefined
  }

  // 更新消息时间戳
  updated.timestamp = Date.now()
  if (updateOnlyCache) {
    await chatStore.updateMessageCache(sessionId, updated.id, updated)
  } else {
    await chatStore.updateMessage(sessionId, updated.id, updated)
  }
}

/**
 * 流式输出期间的轻量级 UI 更新，仅更新 React Query 缓存触发重渲染。
 * 不涉及 storage 写入，不检查 session 存在性（性能优先）。
 */
export function updateStreamingCache(sessionId: string, message: Message): void {
  message.timestamp = Date.now()
  chatStore.updateMessageCache(sessionId, message.id, message).catch((err) => {
    console.error('Failed to update streaming cache:', err)
  })
}

/**
 * 流式输出期间的持久化写入。用于定时 persist（2s 间隔）和最终 persist。
 * 可选刷新 wordCount/tokenCount。
 */
export async function persistStreamingMessage(
  sessionId: string,
  message: Message,
  options?: { refreshCounting?: boolean; skipCacheUpdate?: boolean }
): Promise<void> {
  if (options?.refreshCounting) {
    message.wordCount = countMessageWords(message)
    message.tokenCount = estimateTokensFromMessages([message])
    message.tokenCountMap = undefined
  }
  message.timestamp = Date.now()
  if (options?.skipCacheUpdate) {
    await chatStore.updateMessage(sessionId, message.id, message, false, { skipCacheUpdate: true })
  } else {
    await chatStore.updateMessage(sessionId, message.id, message)
  }
}

/**
 * 在会话中删除消息。如果消息存在于历史主题中，也能支持删除
 */
export async function removeMessage(sessionId: string, messageId: string) {
  if (platform.type === 'mobile') {
    try {
      await platform.getSessionAttachmentRagController().deleteMessageAttachments(messageId)
    } catch (error) {
      console.warn('Failed to cleanup session attachment RAG entries for message deletion:', error)
    }
  }
  await chatStore.removeMessage(sessionId, messageId)
}
