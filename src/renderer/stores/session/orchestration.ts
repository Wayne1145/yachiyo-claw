import { buildContext } from '@shared/context'
import { ChatboxAIAPIError, NetworkError, OCRError } from '@shared/models/errors'
import type { ChatStreamOptions, ModelStreamPart } from '@shared/models/types'
import { type Message, type MessageContentParts, ModelProviderEnum } from '@shared/types'
import { getMessageText, sequenceMessages } from '@shared/utils/message'
import { resolveReasoningProviderOptions } from '@shared/utils/reasoning-strength'
import type { ToolSet } from 'ai'
import { v4 as uuidv4 } from 'uuid'
import { t } from 'i18next'
import { createModel, createModelDependencies } from '@/adapters'
import { getLogger } from '@/lib/utils'
import { getDisabledAgentCapabilityPrompt } from '@/mobile/agent-disabled-prompt'
import {
  isStreamIdleTimeoutError,
  LLM_STREAM_IDLE_TIMEOUT_MS,
  nextAgentStreamPart,
} from '@/mobile/agent-stream-watchdog'
import { buildRelevantLongTermMemoryPrompt, rememberDurableUserStatements } from '@/mobile/automatic-memory'
import { type ChatLiveIslandTracker, createChatLiveIslandTracker } from '@/mobile/live-island-controller'
import { buildSharedUserContextPrompt } from '@/mobile/shared-user-context'
import { createUsageTracker } from '@/mobile/usage-statistics'
import { convertToModelMessages, injectModelSystemPrompt } from '@/packages/model-calls/message-utils'
import { estimateTokensFromMessages } from '@/packages/token'
import platform from '@/platform'
import storage from '@/storage'
import { StorageKeyGenerator } from '@/storage/StoreStorage'
import { SESSION_ATTACHMENT_RAG_LOG_PREFIX } from '../../../shared/session-attachment-rag/logging'
import * as chatStore from '../chatStore'
import { settingsStore } from '../settingsStore'
import { uiStore } from '../uiStore'
import { createAttachmentResolver } from './attachment-resolver'
import { applyLegacyToolFallback } from './legacy-tool-fallback'
import { persistStreamingMessage, updateStreamingCache } from './messages'
import { getOCRModel, ocrImagesInMessages } from './ocr-helper'
import { createInitialState, processStreamChunk } from './stream-chunk-processor'
import { hasStreamingVisibleText, StreamingPersistenceController } from './stream-flusher'
import { buildToolsForSession } from './tools-builder'
import {
  finalizePendingToolCalls,
  findTargetMessageIndex,
  getSessionWebBrowsing,
  handleGenerationError,
  initializeTargetMessage,
  trackGenerateEvent,
} from './utils'

const log = getLogger('session-orchestration')

function finalizeReasoningDurationsImmutable(contentParts: MessageContentParts): MessageContentParts {
  const now = Date.now()
  let changed = false
  const next = contentParts.map((part) => {
    if (part.type === 'reasoning' && part.startTime && !part.duration) {
      changed = true
      return { ...part, duration: now - part.startTime }
    }
    return part
  })
  return changed ? next : contentParts
}

async function refreshSessionAttachmentStatuses(messages: Message[]): Promise<Message[]> {
  if (platform.type !== 'mobile') {
    return messages
  }

  const ids = Array.from(
    new Set(
      messages.flatMap((message) =>
        (message.files ?? [])
          .filter((file) => file.sessionAttachmentId)
          .map((file) => file.sessionAttachmentId as number)
      )
    )
  )

  if (ids.length === 0) {
    return messages
  }

  const controller = platform.getSessionAttachmentRagController()
  const attachments = await controller.getAttachments(ids)
  log.debug(
    `${SESSION_ATTACHMENT_RAG_LOG_PREFIX} Refreshed attachment statuses: count=${attachments.length}, statuses=${attachments
      .map((attachment) => `${attachment.id}:${attachment.indexStatus ?? attachment.status}`)
      .join(',')}`
  )
  const availabilityMap = new Map(attachments.map((attachment) => [attachment.id, attachment.availability]))
  const indexStatusMap = new Map(attachments.map((attachment) => [attachment.id, attachment.indexStatus]))
  const chunkCountMap = new Map(attachments.map((attachment) => [attachment.id, attachment.chunkCount]))
  const totalChunksMap = new Map(attachments.map((attachment) => [attachment.id, attachment.totalChunks]))
  const embeddedChunksMap = new Map(attachments.map((attachment) => [attachment.id, attachment.embeddedChunks]))
  const indexingStageMap = new Map(attachments.map((attachment) => [attachment.id, attachment.indexingStage]))

  return messages.map((message) => {
    if (!message.files?.length) {
      return message
    }

    const files = message.files.map((file) => {
      if (!file.sessionAttachmentId) {
        return file
      }
      return {
        ...file,
        sessionAttachmentAvailability:
          availabilityMap.get(file.sessionAttachmentId) ?? file.sessionAttachmentAvailability,
        sessionAttachmentIndexStatus: indexStatusMap.get(file.sessionAttachmentId) ?? file.sessionAttachmentIndexStatus,
        sessionAttachmentStatus: indexStatusMap.get(file.sessionAttachmentId) ?? file.sessionAttachmentStatus,
        sessionAttachmentChunkCount: chunkCountMap.get(file.sessionAttachmentId) ?? file.sessionAttachmentChunkCount,
        sessionAttachmentTotalChunks: totalChunksMap.get(file.sessionAttachmentId) ?? file.sessionAttachmentTotalChunks,
        sessionAttachmentEmbeddedChunks:
          embeddedChunksMap.get(file.sessionAttachmentId) ?? file.sessionAttachmentEmbeddedChunks,
        sessionAttachmentIndexingStage:
          indexingStageMap.get(file.sessionAttachmentId) ?? file.sessionAttachmentIndexingStage,
      }
    })

    return { ...message, files }
  })
}

export async function orchestrateGeneration(
  sessionId: string,
  targetMsg: Message,
  options?: { operationType?: 'send_message' | 'regenerate' }
) {
  const session = await chatStore.getSession(sessionId)
  const settings = await chatStore.getSessionSettings(sessionId)
  const globalSettings = settingsStore.getState().getSettings()
  const configs = await platform.getConfig()

  if (!session || !settings) {
    return
  }

  trackGenerateEvent(sessionId, settings, globalSettings, session.type, options)

  const startTime = Date.now()
  let firstTokenLatency: number | undefined
  const persistInterval = 2000

  const controller = new AbortController()
  let idleTimedOut = false
  let streamFlusher: StreamingPersistenceController<Message> | undefined
  let liveIslandTracker: ChatLiveIslandTracker | undefined
  let liveIslandFinished = false

  targetMsg = {
    ...(await initializeTargetMessage(targetMsg, settings, globalSettings, session.type)),
    cancel: () => controller.abort(),
  }

  await persistStreamingMessage(sessionId, targetMsg)
  // Restore non-serializable cancel handle in cache right after persisting so Stop works
  // during pre-stream phases (OCR, legacy web search, MCP tool loading, model init).
  updateStreamingCache(sessionId, targetMsg)

  const found = findTargetMessageIndex(session, targetMsg.id)
  if (!found) {
    targetMsg = { ...targetMsg, generating: false, cancel: undefined, status: [] }
    await persistStreamingMessage(sessionId, targetMsg)
    return
  }
  const { messages, index: targetMsgIx } = found

  try {
    const dependencies = await createModelDependencies()
    const model = await createModel(settings, dependencies)
    const sessionKnowledgeBaseMap = uiStore.getState().sessionKnowledgeBaseMap
    const knowledgeBase = sessionKnowledgeBaseMap[sessionId]
    const webBrowsing = getSessionWebBrowsing(sessionId, settings.provider)

    const attachmentResolver = createAttachmentResolver()
    const messagesForPrompt = await refreshSessionAttachmentStatuses(messages.slice(0, targetMsgIx))
    let promptMsgs = await buildContext(messagesForPrompt, {
      attachmentResolver,
      compactionPoints: session.compactionPoints,
      modelSupportToolUseForFile: model.isSupportToolUse('read-file'),
      maxContextMessageCount: settings.maxContextMessageCount,
    })

    const infoParts: MessageContentParts = []

    if (
      !model.isSupportVision() &&
      promptMsgs.some((m) => m.contentParts.some((c) => c.type === 'image' && !c.ocrResult))
    ) {
      const ocrResult = getOCRModel(globalSettings, configs, dependencies)
      if (!ocrResult) {
        throw ChatboxAIAPIError.fromCodeName('model_not_support_image_2', 'model_not_support_image_2')
      }
      try {
        await ocrImagesInMessages(promptMsgs, ocrResult.model)
      } catch (err) {
        throw new OCRError(ocrResult.providerName, err instanceof Error ? err : new Error(`${err}`))
      }
      infoParts.push({
        type: 'info',
        text: t('Current model {{modelName}} does not support image input, using OCR to process images', {
          modelName: model.modelId,
        }),
      })
    }

    const { promptMsgs: updatedMsgs, fallbackToolCallPart } = await applyLegacyToolFallback({
      model,
      promptMsgs,
      knowledgeBase,
      webBrowsing,
      signal: controller.signal,
    })
    promptMsgs = updatedMsgs

    const { tools, instructions: toolInstructions } = await buildToolsForSession(model, {
      messages: promptMsgs,
      agentSessionId: sessionId,
      featureOptions: {
        'core-agent': { agentMode: false },
        'web-search': { webBrowsing },
        'knowledge-base': { knowledgeBase },
        sandbox: { sandboxEnabled: false },
        workspace: { sandboxEnabled: false },
        skills: { enabledSkillNames: [], sandboxEnabled: false },
        'android-device': { deviceControlEnabled: false },
        camera: { cameraSessionId: sessionId },
        mcp: { agentSessionId: sessionId },
      },
    })
    const latestUserMessage = [...promptMsgs].reverse().find((message) => message.role === 'user')
    const latestUserText = latestUserMessage ? getMessageText(latestUserMessage, true, true) : ''
    let relevantMemoryPrompt = ''
    if (latestUserText) {
      try {
        await rememberDurableUserStatements(latestUserText, {
          sessionId,
          messageId: latestUserMessage?.id,
        })
        relevantMemoryPrompt = await buildRelevantLongTermMemoryPrompt(latestUserText)
      } catch (error) {
        log.warn('Automatic memory update failed:', error)
      }
    }
    const instructions = [
      buildSharedUserContextPrompt(),
      relevantMemoryPrompt,
      toolInstructions,
      getDisabledAgentCapabilityPrompt(sessionId),
    ]
      .filter(Boolean)
      .join('\n\n')

    let injectedMessages = injectModelSystemPrompt(
      model.modelId,
      promptMsgs,
      instructions,
      model.isSupportSystemMessage() ? 'system' : 'user'
    )

    if (!model.isSupportSystemMessage()) {
      injectedMessages = injectedMessages.map((m) => ({ ...m, role: m.role === 'system' ? 'user' : m.role }))
    }

    injectedMessages = sequenceMessages(injectedMessages)

    const coreMessages = await convertToModelMessages(injectedMessages, {
      modelSupportVision: model.isSupportVision(),
      preserveReasoning: model.shouldPreserveReasoning?.() ?? settings.provider === ModelProviderEnum.DeepSeek,
    })

    targetMsg = {
      ...targetMsg,
      cancel: () => controller.abort(),
    }
    updateStreamingCache(sessionId, targetMsg)

    if (controller.signal.aborted) {
      throw new DOMException('The request was aborted.', 'AbortError')
    }

    const chatOptions: ChatStreamOptions = {
      sessionId: session.id,
      signal: controller.signal,
      providerOptions: resolveReasoningProviderOptions(settings),
    }

    if (Object.keys(tools).length > 0) {
      chatOptions.tools = tools as ToolSet
    }

    const stream = model.chatStream(coreMessages, chatOptions) as AsyncGenerator<ModelStreamPart<ToolSet>>

    let processorState = createInitialState(fallbackToolCallPart ? [fallbackToolCallPart] : undefined)

    const streamCallbacks = {
      onFileReceived: async (mediaType: string, base64: string) => {
        const storageKey = StorageKeyGenerator.picture(`${session.id}:${targetMsg.id}`)
        await storage.setBlob(storageKey, `data:${mediaType};base64,${base64}`)
        return storageKey
      },
    }

    const trackUsage = createUsageTracker({ id: `${targetMsg.id}:${uuidv4()}`, provider: String(settings.provider), model: model.modelId, mode: 'chat' })
    // Pass sessionId so Live Island deep-links back to this chat and respects backgroundOnly gating.
    liveIslandTracker = createChatLiveIslandTracker({
      sessionId,
      modelLabel: model.modelId || settings.modelId || String(settings.provider),
    })
    liveIslandTracker.start()
    let liveIslandChars = 0
    streamFlusher = new StreamingPersistenceController<Message>({
      persistIntervalMs: persistInterval,
      onCacheUpdate: (snapshot) => {
        updateStreamingCache(sessionId, snapshot)
      },
      onPersistDraft: (snapshot) => persistStreamingMessage(sessionId, snapshot, { skipCacheUpdate: true }),
      onPersistError: (err) => {
        log.warn('Periodic streaming persist failed:', err)
      },
    })

    const pendingToolCallIds = new Set<string>()
    const iterator = stream[Symbol.asyncIterator]()
    while (true) {
      const idleTimeoutMs = pendingToolCallIds.size > 0 ? 0 : LLM_STREAM_IDLE_TIMEOUT_MS
      const next = await nextAgentStreamPart(iterator, idleTimeoutMs, () => {
        idleTimedOut = true
        controller.abort()
      })
      if (next.done) break
      const chunk = next.value

      if (chunk.type === 'tool-call') {
        pendingToolCallIds.add(chunk.toolCallId)
      } else if (chunk.type === 'tool-result' || chunk.type === 'tool-error') {
        pendingToolCallIds.delete(chunk.toolCallId)
      } else if (chunk.type === 'reset') {
        pendingToolCallIds.clear()
      }

      trackUsage(chunk)
      if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
        liveIslandChars += chunk.text.length
        liveIslandTracker.onChunk({
          approxChars: liveIslandChars,
          reasoning: chunk.type === 'reasoning-delta',
          elapsedMs: Date.now() - startTime,
        })
      } else if (chunk.type === 'tool-call') {
        liveIslandTracker.onChunk({
          approxChars: liveIslandChars,
          toolName: chunk.toolName,
          elapsedMs: Date.now() - startTime,
        })
      }
      const result = await processStreamChunk(chunk, processorState, streamCallbacks)
      processorState = result.state

      if (result.skipUpdate) {
        if (result.statusChunk && result.statusChunk.type === 'status') {
          targetMsg = {
            ...targetMsg,
            status: result.statusChunk.status ? [result.statusChunk.status] : [],
          }
          streamFlusher.push(targetMsg, { immediateUi: true })
        }
        continue
      }

      const contentParts = [...infoParts, ...processorState.contentParts]
      const needsTextCheck = !firstTokenLatency || (targetMsg.status !== undefined && targetMsg.status.length > 0)
      const hasVisibleText = needsTextCheck && hasStreamingVisibleText(contentParts)
      const isFirstVisibleToken = !firstTokenLatency && hasVisibleText
      if (isFirstVisibleToken) {
        firstTokenLatency = Date.now() - startTime
      }

      targetMsg = {
        ...targetMsg,
        contentParts,
        status: hasVisibleText ? [] : targetMsg.status,
        firstTokenLatency,
      }

      const isStructuralChunk =
        isFirstVisibleToken ||
        chunk.type === 'tool-call' ||
        chunk.type === 'tool-result' ||
        chunk.type === 'tool-error' ||
        chunk.type === 'file' ||
        chunk.type === 'reset'
      // Emit the first visible token and structural chunks immediately (0ms TTFT overhead),
      // and coalesce steady-state text/reasoning bursts through a single animation frame.
      streamFlusher.push(targetMsg, isStructuralChunk ? { immediateUi: true } : undefined)
    }

    const completedParts = finalizeReasoningDurationsImmutable([...infoParts, ...processorState.contentParts])

    targetMsg = {
      ...targetMsg,
      generating: false,
      cancel: undefined,
      contentParts: finalizePendingToolCalls(completedParts, 'Tool call did not complete'),
      tokensUsed: targetMsg.tokensUsed ?? estimateTokensFromMessages([...promptMsgs, targetMsg]),
      status: [],
      finishReason: processorState.finishReason,
      usage: processorState.usage,
    }

    const finalMsg = targetMsg
    await streamFlusher.finalize(() => persistStreamingMessage(sessionId, finalMsg, { refreshCounting: true }))
    liveIslandFinished = true
    liveIslandTracker.finish()
  } catch (err: unknown) {
    const runFinalPersist = (persistFn: () => Promise<void>) =>
      streamFlusher ? streamFlusher.finalize(persistFn) : persistFn()
    const isIdleTimeout = idleTimedOut || isStreamIdleTimeoutError(err)

    if (controller.signal.aborted && !isIdleTimeout) {
      liveIslandFinished = true
      liveIslandTracker?.finish({ aborted: true })
      const abortedParts = finalizeReasoningDurationsImmutable(targetMsg.contentParts || [])
      targetMsg = {
        ...targetMsg,
        generating: false,
        cancel: undefined,
        contentParts: finalizePendingToolCalls(abortedParts, 'Generation stopped'),
        status: [],
      }
      const abortedMsg = targetMsg
      await runFinalPersist(() => persistStreamingMessage(sessionId, abortedMsg, { refreshCounting: true }))
      return
    }

    liveIslandFinished = true
    liveIslandTracker?.finish({ failed: true })
    const effectiveError = isIdleTimeout
      ? new NetworkError('流式响应超时：模型长时间未返回数据，请点击重试。', '')
      : err
    targetMsg = handleGenerationError(
      effectiveError,
      {
        ...targetMsg,
        contentParts: finalizeReasoningDurationsImmutable(targetMsg.contentParts || []),
      },
      settings
    )
    const errorMsg = targetMsg
    await runFinalPersist(() => persistStreamingMessage(sessionId, errorMsg, { refreshCounting: true }))
  } finally {
    if (!liveIslandFinished) {
      liveIslandTracker?.finish({ aborted: true })
    }
    streamFlusher?.dispose()
  }
}
