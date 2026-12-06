import * as Sentry from '@sentry/react'
import { AIProviderNoImplementedPaintError, ApiError, BaseError, NetworkError, OCRError } from '@shared/models/errors'
import type {
  Message,
  MessageContentParts,
  ModelProvider,
  Session,
  SessionSettings,
  SessionType,
  Settings,
} from '@shared/types'
import { ModelProviderEnum } from '@shared/types'
import { identity, pickBy } from 'lodash'
import { getModelDisplayName } from '@/packages/model-setting-utils'
import { trackEvent } from '@/utils/track'
import { uiStore } from '../uiStore'

/**
 * Get session-level web browsing setting
 * Returns user's explicit setting if set, otherwise returns default based on provider
 */
export function getSessionWebBrowsing(sessionId: string, provider: string | undefined): boolean {
  const sessionValue = uiStore.getState().sessionWebBrowsingMap[sessionId]
  if (sessionValue !== undefined) {
    return sessionValue
  }
  // Default: true for ChatboxAI, false for others
  return provider === ModelProviderEnum.ChatboxAI
}

/**
 * Track generation event
 */
export function trackGenerateEvent(
  sessionId: string,
  settings: SessionSettings,
  globalSettings: Settings,
  sessionType: SessionType | undefined,
  options?: { operationType?: 'send_message' | 'regenerate' }
) {
  let providerIdentifier: ModelProvider = settings.provider || 'unknown'
  if (settings.provider?.startsWith('custom-provider-')) {
    const providerSettings = globalSettings.providers?.[settings.provider]
    if (providerSettings?.apiHost) {
      try {
        const url = new URL(providerSettings.apiHost)
        providerIdentifier = `custom:${url.hostname}`
      } catch {
        providerIdentifier = `custom:${providerSettings.apiHost}`
      }
    } else {
      providerIdentifier = 'custom:unknown'
    }
  }

  const webBrowsing = getSessionWebBrowsing(sessionId, settings.provider)

  trackEvent('generate', {
    provider: providerIdentifier,
    model: settings.modelId || 'unknown',
    operation_type: options?.operationType || 'unknown',
    web_browsing_enabled: webBrowsing ? 'true' : 'false',
    session_type: sessionType || 'chat',
  })
}

/**
 * Find target message index in session messages or threads
 * @returns Object with messages array and index, or null if not found
 */
export function findTargetMessageIndex(
  session: Session,
  targetMsgId: string
): { messages: Message[]; index: number } | null {
  let messages = session.messages
  let targetMsgIx = messages.findIndex((m) => m.id === targetMsgId)

  if (targetMsgIx <= 0) {
    if (!session.threads) {
      return null
    }
    for (const t of session.threads) {
      messages = t.messages
      targetMsgIx = messages.findIndex((m) => m.id === targetMsgId)
      if (targetMsgIx > 0) {
        break
      }
    }
    if (targetMsgIx <= 0) {
      return null
    }
  }

  return { messages, index: targetMsgIx }
}

/**
 * Initialize target message with generating state
 */
export async function initializeTargetMessage(
  targetMsg: Message,
  settings: SessionSettings,
  globalSettings: Settings,
  sessionType: SessionType | undefined
): Promise<Message> {
  return {
    ...targetMsg,
    cancel: undefined,
    aiProvider: settings.provider,
    model: await getModelDisplayName(settings, globalSettings, sessionType || 'chat'),
    generating: true,
    errorCode: undefined,
    error: undefined,
    errorExtra: undefined,
    status: [],
    firstTokenLatency: undefined,
    isStreamingMode: settings.stream !== false,
  }
}

/**
 * Finalize any tool-call parts still left in `'call'` state so stopped, failed,
 * or archived messages never render forever-spinning tool pills.
 */
export function finalizePendingToolCalls(contentParts: MessageContentParts, reason: string): MessageContentParts {
  if (!contentParts.some((part) => part.type === 'tool-call' && part.state === 'call')) {
    return contentParts
  }
  return contentParts.map((part) =>
    part.type === 'tool-call' && part.state === 'call'
      ? { ...part, state: 'error' as const, result: { error: reason } }
      : part
  )
}

/**
 * Cancel in-flight generations and clear transient streaming/tool-call spinner states
 * before archiving messages into a historical thread.
 */
export function sanitizeArchivedMessages(messages: Message[]): Message[] {
  let changed = false
  const sanitized = messages.map((msg) => {
    msg?.cancel?.()
    const finalizedParts = finalizePendingToolCalls(msg.contentParts || [], 'Generation stopped')
    if (!msg.generating && !msg.cancel && !(msg.status && msg.status.length > 0) && finalizedParts === msg.contentParts) {
      return msg
    }
    changed = true
    return {
      ...msg,
      generating: false,
      cancel: undefined,
      status: [],
      contentParts: finalizedParts,
    }
  })
  return changed ? sanitized : messages
}

/**
 * Handle generation error and return updated message with error info
 */
export function handleGenerationError(err: unknown, targetMsg: Message, settings: SessionSettings): Message {
  const error = !(err instanceof Error) ? new Error(`${err}`) : err
  const isExpectedOCRError = error instanceof OCRError && error.cause instanceof BaseError

  if (
    !(
      error instanceof ApiError ||
      error instanceof NetworkError ||
      error instanceof AIProviderNoImplementedPaintError ||
      isExpectedOCRError
    )
  ) {
    Sentry.captureException(error)
  }

  let errorCode: number | undefined
  if (err instanceof BaseError) {
    errorCode = err.code
  }

  const ocrError = error instanceof OCRError ? error : undefined
  const causeError = ocrError?.cause

  return {
    ...targetMsg,
    generating: false,
    cancel: undefined,
    contentParts: finalizePendingToolCalls(targetMsg.contentParts || [], error.message || 'Tool call failed'),
    errorCode: ocrError ? (causeError instanceof BaseError ? causeError.code : errorCode) : errorCode,
    error: `${error.message}`,
    errorExtra: pickBy(
      {
        aiProvider: ocrError ? ocrError.ocrProvider : settings.provider,
        host:
          error instanceof NetworkError ? error.host : causeError instanceof NetworkError ? causeError.host : undefined,
        responseBody:
          error instanceof ApiError
            ? error.responseBody
            : causeError instanceof ApiError
              ? causeError.responseBody
              : undefined,
        httpStatusCode:
          error instanceof ApiError
            ? error.statusCode
            : causeError instanceof ApiError
              ? causeError.statusCode
              : undefined,
        requestId:
          error instanceof BaseError
            ? error.requestId
            : causeError instanceof BaseError
              ? causeError.requestId
              : undefined,
      },
      identity
    ),
    status: [],
  }
}
