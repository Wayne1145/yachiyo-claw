import type { CompactionPoint, Message } from '@shared/types'
import { useMemo, useRef } from 'react'
import { computeContextAfterCompaction } from '@/packages/context-management/context-builder'
import { useTokenEstimation } from '@/packages/token-estimation/hooks/useTokenEstimation'

const EMPTY_MESSAGES: Message[] = []

export interface UseTaskContextTokensOptions {
  taskId: string
  messages: Message[]
  model?: { provider: string; modelId: string }
  compactionPoints?: CompactionPoint[]
}

export interface UseTaskContextTokensResult {
  contextTokens: number
  currentInputTokens: number
  totalTokens: number
  isCalculating: boolean
  pendingTasks: number
  messageCount: number
}

export function selectStableCompletedContextMessages(
  messages: Message[],
  compactionPoints: CompactionPoint[] | undefined,
  previous: Message[]
): Message[] {
  if (messages.length === 0) {
    return EMPTY_MESSAGES
  }

  const completedMessages = messages.filter((m) => !m.generating)
  if (completedMessages.length === 0) {
    return EMPTY_MESSAGES
  }

  const compactedMessages = computeContextAfterCompaction(completedMessages, compactionPoints)
  const next = compactedMessages.filter((m) => !m.error && !m.errorCode)
  if (next.length === 0) {
    return EMPTY_MESSAGES
  }
  if (previous.length === next.length && previous.every((msg, idx) => msg === next[idx])) {
    return previous
  }
  return next
}

export function useTaskContextTokens(options: UseTaskContextTokensOptions): UseTaskContextTokensResult {
  const { taskId, messages, model, compactionPoints } = options
  const prevContextMessagesRef = useRef<Message[]>(EMPTY_MESSAGES)

  const contextMessages = useMemo(() => {
    const next = selectStableCompletedContextMessages(messages, compactionPoints, prevContextMessagesRef.current)
    prevContextMessagesRef.current = next
    return next
  }, [messages, compactionPoints])

  const shouldEstimate = Boolean(model) && contextMessages.length > 0

  const tokenResult = useTokenEstimation({
    sessionId: shouldEstimate ? taskId : null,
    constructedMessage: undefined,
    contextMessages: shouldEstimate ? contextMessages : EMPTY_MESSAGES,
    model,
    modelSupportToolUseForFile: false,
  })

  return useMemo(() => {
    if (!shouldEstimate) {
      return {
        contextTokens: 0,
        currentInputTokens: 0,
        totalTokens: 0,
        isCalculating: false,
        pendingTasks: 0,
        messageCount: contextMessages.length,
      }
    }

    return {
      contextTokens: tokenResult.contextTokens,
      currentInputTokens: tokenResult.currentInputTokens,
      totalTokens: tokenResult.totalTokens,
      isCalculating: tokenResult.isCalculating,
      pendingTasks: tokenResult.pendingTasks,
      messageCount: contextMessages.length,
    }
  }, [
    shouldEstimate,
    tokenResult.contextTokens,
    tokenResult.currentInputTokens,
    tokenResult.totalTokens,
    tokenResult.isCalculating,
    tokenResult.pendingTasks,
    contextMessages.length,
  ])
}
