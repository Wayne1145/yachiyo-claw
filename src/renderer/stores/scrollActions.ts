import type { Message } from '@shared/types'
import platform from '@/platform'
import { getSession } from './chatStore'
import { getAllMessageList } from './sessionHelpers'
import { uiStore } from './uiStore'

/**
 * Resolves a message's Virtuoso item index matching `MessageList.tsx`'s visible-message
 * filtering (`role !== 'system'` on Android/mobile) and last-turn `[user, assistant]` grouping.
 */
export function findMessageRenderIndex(
  messages: readonly Pick<Message, 'id' | 'role'>[],
  msgId: string,
  options?: { hideSystemMessages?: boolean }
): number {
  const visible = options?.hideSystemMessages ? messages.filter((message) => message.role !== 'system') : messages

  let latestUserIndex = -1
  for (let i = visible.length - 1; i >= 0; i--) {
    if (visible[i].role === 'user') {
      latestUserIndex = i
      break
    }
  }

  const shouldGroupLastTurn =
    latestUserIndex >= 0 &&
    (latestUserIndex === visible.length - 1 ||
      (latestUserIndex + 1 < visible.length && visible[latestUserIndex + 1].role === 'assistant'))

  let renderIndex = 0
  for (let i = 0; i < visible.length; i++) {
    if (shouldGroupLastTurn && i === latestUserIndex) {
      const pairedAssistant =
        latestUserIndex + 1 < visible.length && visible[latestUserIndex + 1].role === 'assistant'
      if (visible[i].id === msgId || (pairedAssistant && visible[i + 1].id === msgId)) {
        return renderIndex
      }
      if (pairedAssistant) {
        i++
      }
      renderIndex++
      continue
    }
    if (visible[i].id === msgId) {
      return renderIndex
    }
    renderIndex++
  }

  return -1
}

// scrollToMessage 滚动到指定消息，如果消息不存在则返回 false
export async function scrollToMessage(
  sessionId: string,
  msgId: string,
  align: 'start' | 'center' | 'end' = 'start',
  behavior: 'auto' | 'smooth' = 'auto' // 'auto' 立即滚动到指定位置，'smooth' 平滑滚动到指定位置
): Promise<boolean> {
  const session = await getSession(sessionId)
  if (!session) {
    return false
  }
  const currentMessages = getAllMessageList(session)
  if (!currentMessages) {
    return false
  }
  const index = findMessageRenderIndex(currentMessages, msgId, {
    hideSystemMessages: platform.type === 'mobile',
  })
  if (index === -1) {
    return false
  }
  scrollToIndex(index, align, behavior)
  return true
}

export function scrollToIndex(
  index: number | 'LAST',
  align: 'start' | 'center' | 'end' = 'start',
  behavior: 'auto' | 'smooth' = 'auto' // 'auto' 立即滚动到指定位置，'smooth' 平滑滚动到指定位置
) {
  const virtuoso = uiStore.getState().messageScrolling
  virtuoso?.current?.scrollToIndex({ index, align, behavior })
}

export function scrollToTop(behavior: 'auto' | 'smooth' = 'auto') {
  clearAutoScroll()
  return scrollToIndex(0, 'start', behavior)
}

export function scrollToBottom(behavior: 'auto' | 'smooth' = 'auto') {
  clearAutoScroll()
  return scrollToIndex('LAST', 'end', behavior)
}

let autoScrollTask: {
  id: string
  task: {
    msgId: string
    align: 'start' | 'center' | 'end'
    behavior: 'auto' | 'smooth'
  }
} | null = null

export function startAutoScroll(
  msgId: string,
  align: 'start' | 'center' | 'end' = 'start',
  behavior: 'auto' | 'smooth' = 'auto' // 'auto' 立即滚动到指定位置，'smooth' 平滑滚动到指定位置
): string {
  const newTask = { msgId, align, behavior }
  const newId = JSON.stringify(newTask)
  if (autoScrollTask) {
    if (autoScrollTask.id === newId) {
      return autoScrollTask.id
    } else {
      clearAutoScroll()
    }
  }
  autoScrollTask = {
    id: newId,
    task: newTask,
  }
  return newId
}

export function clearAutoScroll(id?: string) {
  if (!autoScrollTask) {
    return true
  }
  if (id && id !== autoScrollTask.id) {
    return false
  }
  autoScrollTask = null
  return true
}

export function getMessageListViewportHeight() {
  const messageListElement = uiStore.getState().messageListElement
  if (!messageListElement) {
    return 0
  }
  return messageListElement.current?.clientHeight ?? 0
}
