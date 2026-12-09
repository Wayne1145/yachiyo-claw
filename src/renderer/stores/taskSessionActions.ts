import * as defaults from '@shared/defaults'
import { CORE_AGENT_PRINCIPAL } from '@shared/agent'
import type { ChatStreamOptions, ModelStreamPart } from '@shared/models/types'
import { createMessage, type Message, ModelProviderEnum, type TaskSession } from '@shared/types'
import { countMessageWords, getMessageText, sequenceMessages } from '@shared/utils/message'
import { resolveReasoningProviderOptions } from '@shared/utils/reasoning-strength'
import type { ToolSet } from 'ai'
import { v4 as uuidv4 } from 'uuid'
import { createModel, createModelDependencies } from '@/adapters'
import { getLogger } from '@/lib/utils'
import {
  isDeviceOperationOverlayVisible,
  registerBuiltinFeatureLifecycles,
  type SandboxRunState,
  updateDeviceOperationOverlay,
} from '@/features/builtin-lifecycles'
import { registerBuiltinFeatures } from '@/features/builtin-features'
import { getEnabledFeatureIds } from '@/features/feature-runtime'
import { beginAgentRun, type AgentRunLifecycleHandle } from '@/features/lifecycle-runner'
import {
  cancelPendingAgentApprovals,
  onAgentApprovalLifecycle,
  requestAgentDecision,
  setActiveAgentSession,
  setActiveAgentRun,
} from '@/mobile/agent-approval'
import { AgentLoopGuard, AgentLoopStoppedError } from '@/mobile/agent-loop-guard'
import { AgentRunCheckpointStore, type AgentRunCheckpoint } from '@/mobile/agent-run-checkpoints'
import { createAgentRunId, shouldUseDeviceAgent } from '@/mobile/agent-run-policy'
import { getAgentSessionConfig } from '@/mobile/agent-session-config'
import { tryRunLocalAndroidRecipe } from '@/mobile/android-task-recipe'
import { createAgentUsageLedger, resolveDefaultAgentPrice } from '@/mobile/agent-usage-ledger'
import { createUsageTracker } from '@/mobile/usage-statistics'
import { buildAgentIdentityPrompt } from '@/mobile/agent-profile'
import { buildRelevantLongTermMemoryPrompt, rememberDurableUserStatements } from '@/mobile/automatic-memory'
import { getAgentRuntimeSettings } from '@/mobile/agent-runtime-settings'
import {
  isStreamIdleTimeoutError,
  LLM_STREAM_IDLE_TIMEOUT_MS,
  nextAgentStreamPart,
} from '@/mobile/agent-stream-watchdog'
import { convertToModelMessages, injectModelSystemPrompt } from '@/packages/model-calls/message-utils'
import { getModelDisplayName } from '@/packages/model-setting-utils'
import platform from '@/platform'
import { yachiyoDeviceAccessNative } from '@/platform/native/yachiyo_device_access'
import storage from '@/storage'
import { StorageKeyGenerator } from '@/storage/StoreStorage'
import { lastUsedModelStore } from './lastUsedModelStore'
import { queryClient } from './queryClient'
import {
  createInitialState,
  materializeAgentTerminalReply,
  processStreamChunk,
} from './session/stream-chunk-processor'
import { hasStreamingVisibleText, StreamingPersistenceController } from './session/stream-flusher'
import { finalizePendingToolCalls, handleGenerationError } from './session/utils'
import { buildToolsForSession } from './session/tools-builder'
import { settingsStore } from './settingsStore'
import { getTaskSession, TASK_SESSION_QUERY_KEY, taskSessionStore, updateTaskSession } from './taskSessionStore'
import { buildTaskSystemPrompt } from './taskSystemPrompt'
import * as toastActions from './toastActions'
import { uiStore } from './uiStore'
import {
  AGENT_TRANSIENT_STREAM_RETRIES,
  buildAgentRecoveryContext,
  canResumeAgentStreamAfterTools,
  describeAgentStreamError,
  getAgentRetryDelayMs,
  isTransientAgentStreamError,
} from './agent-stream-retry'
import { selectAndroidActiveTools } from '@shared/agent/android-tool-stages'

const log = getLogger('task-session-actions')
// LLM token streams stall-check at 60s; the watchdog pauses automatically while
// a foreground tool call is executing (every tool has its own bounded timeout).
const AGENT_LLM_STREAM_IDLE_TIMEOUT_MS = LLM_STREAM_IDLE_TIMEOUT_MS

// Note: Using a single module-level AbortController means only one task can generate at a time.
// This is intentional — prevents resource contention in the sandbox environment.
// If concurrent task generation is needed in the future, replace with a Map<taskId, AbortController>.
let currentAbortController: AbortController | null = null
let currentAgentRunId: string | null = null
let currentTaskId: string | null = null
let submittingTaskMessage = false
const runCheckpointStore = new AgentRunCheckpointStore()
let recoveryRunning = false

export function isTaskGenerating(): boolean {
  return currentAbortController !== null || submittingTaskMessage
}

export function isTaskIdGenerating(taskId: string): boolean {
  return currentAbortController !== null && currentTaskId === taskId
}

async function clearTaskGeneratingState(taskId: string): Promise<void> {
  const queryKey = [TASK_SESSION_QUERY_KEY, taskId]
  const currentSession = queryClient.getQueryData<TaskSession>(queryKey)
  if (!currentSession) {
    return
  }
  const hasGenerating = currentSession.messages.some(
    (msg) => msg.generating || (msg.contentParts || []).some((part) => part.type === 'tool-call' && part.state === 'call')
  )
  if (!hasGenerating) {
    return
  }

  const sanitize = (messages: Message[]) =>
    messages.map((msg) => {
      const finalizedParts = finalizePendingToolCalls(msg.contentParts || [], 'Generation stopped')
      if (!msg.generating && finalizedParts === msg.contentParts) {
        return msg
      }
      return {
        ...msg,
        generating: false,
        cancel: undefined,
        status: [],
        contentParts: finalizedParts,
      }
    })

  const persisted = await updateTaskSession(taskId, (current) => ({ messages: sanitize(current.messages) }))
  if (persisted) {
    queryClient.setQueryData(queryKey, persisted)
  } else {
    queryClient.setQueryData(queryKey, { ...currentSession, messages: sanitize(currentSession.messages) })
  }
}

export async function cancelTaskGeneration(taskId?: string): Promise<void> {
  const matchesActiveRun = !taskId || currentTaskId === taskId
  const agentRunId = matchesActiveRun ? currentAgentRunId : null
  if (matchesActiveRun && currentAbortController) {
    currentAbortController.abort()
    currentAbortController = null
    currentAgentRunId = null
    currentTaskId = null
  }
  cancelPendingAgentApprovals(agentRunId || taskId)
  if (matchesActiveRun && platform.type !== 'mobile') {
    try {
      await platform.sandboxKill?.()
    } catch (err) {
      log.debug('sandbox kill during cancellation:', err)
    }
  }
  if (taskId) {
    await clearTaskGeneratingState(taskId)
  }
}

export interface SubmitTaskMessageOptions {
  needGenerating?: boolean
  onUserMessageReady?: () => void
}

export async function submitTaskMessage(
  taskId: string,
  content: string | Message,
  options: SubmitTaskMessageOptions = {},
): Promise<void> {
  if (submittingTaskMessage) {
    return
  }
  if (options.needGenerating !== false && currentAbortController !== null) {
    toastActions.add(
      currentTaskId && currentTaskId !== taskId
        ? '另一个 Agent 任务正在运行中，请先停止该任务后再发送。'
        : '当前 Agent 任务正在运行中，请等待完成或先点击停止。'
    )
    return
  }
  submittingTaskMessage = true
  let assistantMessage: Message | undefined
  let messagesWithUser: Message[] = []
  let deviceAgent = false
  const queryKey = [TASK_SESSION_QUERY_KEY, taskId]
  try {
    setActiveAgentSession(taskId)
    let currentSession =
      queryClient.getQueryData<TaskSession>(queryKey) ?? (await getTaskSession(taskId)) ?? undefined
    if (currentSession) {
      queryClient.setQueryData(queryKey, currentSession)
    }
    if (!currentSession) {
      log.error('Task session not found:', taskId)
      throw new Error('task_session_not_found')
    }
    deviceAgent = shouldUseDeviceAgent(platform.type, getAgentSessionConfig(taskId).deviceControlEnabled)

    try {
      const { runTaskCompaction } = await import('./taskCompaction')
      await runTaskCompaction(taskId)
      currentSession = queryClient.getQueryData<TaskSession>(queryKey) ?? currentSession
    } catch (err) {
      log.error('Task compaction failed:', err)
    }

    const userMessage: Message = typeof content === 'string' ? createMessage('user', content) : content
    const userMessageText = getMessageText(userMessage)

    const updated = await updateTaskSession(taskId, (current) => ({
      messages: [...current.messages, userMessage],
    }))
    if (updated) {
      messagesWithUser = updated.messages
      queryClient.setQueryData(queryKey, updated)
    } else {
      messagesWithUser = [...currentSession.messages, userMessage]
      // Persist failed but update cache optimistically so UI stays consistent
      queryClient.setQueryData(queryKey, { ...currentSession, messages: messagesWithUser })
    }
    options.onUserMessageReady?.()

    if (options.needGenerating === false) {
      return
    }

    assistantMessage = createMessage('assistant', '')
    assistantMessage.generating = true
    const createdAssistantMessage = assistantMessage

    const updated2 = await updateTaskSession(taskId, (current) => ({
      messages: [...current.messages, createdAssistantMessage],
    }))
    if (updated2) {
      queryClient.setQueryData(queryKey, updated2)
    } else {
      // Persist failed but update cache optimistically so UI stays consistent
      queryClient.setQueryData(queryKey, { ...currentSession, messages: [...messagesWithUser, createdAssistantMessage] })
    }

    // A confirmed local recipe is resolved before constructing a model or
    // opening a stream. This is the zero-request path for repeated Android work.
    if (deviceAgent) {
      try {
        const localOutcome = await tryRunLocalAndroidRecipe(taskId, userMessageText)
        if (localOutcome.handled) {
          const localMessage: Message = {
            ...createdAssistantMessage,
            generating: false,
            cancel: undefined,
            status: [],
            contentParts: [{ type: 'text', text: localOutcome.message || '本地流程已完成。' }],
          }
          const persisted = await updateTaskSession(
            taskId,
            (current) => ({
              messages: current.messages.map((message) =>
                message.id === createdAssistantMessage.id ? localMessage : message,
              ),
            }),
            { skipLinkedChatSync: true }
          )
          const localSession = queryClient.getQueryData<TaskSession>(queryKey)
          if (persisted) {
            queryClient.setQueryData(queryKey, persisted)
            const { syncTaskSessionToChat } = await import('@/mobile/conversation-sync')
            await syncTaskSessionToChat(persisted)
          } else if (localSession) {
            queryClient.setQueryData(queryKey, {
              ...localSession,
              messages: localSession.messages.map((message) =>
                message.id === createdAssistantMessage.id ? localMessage : message,
              ),
            })
          }
          assistantMessage = undefined
          return
        }
      } catch (error) {
        // A malformed/stale recipe must never prevent the normal model fallback.
        log.debug('local Android recipe skipped:', error)
      }
    }
  } finally {
    submittingTaskMessage = false
  }

  if (assistantMessage) {
    await generateTaskResponse(taskId, assistantMessage, messagesWithUser)
  }
}

function getDefaultModelSettings(sessionSettings?: { provider?: string; modelId?: string }) {
  // 1. Session-level settings (highest priority)
  if (sessionSettings?.provider && sessionSettings?.modelId) {
    return { provider: sessionSettings.provider, modelId: sessionSettings.modelId }
  }
  // 2. Last used task model
  const lastUsedTask = lastUsedModelStore.getState().task
  if (lastUsedTask?.provider && lastUsedTask?.modelId) {
    return { provider: lastUsedTask.provider, modelId: lastUsedTask.modelId }
  }
  // 3. Default chat model (from global settings)
  const settings = settingsStore.getState().getSettings()
  const defaultChat = settings.defaultChatModel
  if (defaultChat?.provider && defaultChat?.model) {
    return { provider: defaultChat.provider, modelId: defaultChat.model }
  }
  // 4. Last used chat model (lowest priority fallback)
  const lastUsedChat = lastUsedModelStore.getState().chat
  if (lastUsedChat?.provider && lastUsedChat?.modelId) {
    return { provider: lastUsedChat.provider, modelId: lastUsedChat.modelId }
  }
  throw new Error('No AI model configured. Please set a default chat model in Settings or start a normal chat first.')
}

async function generateTaskResponse(
  taskId: string,
  targetMsg: Message,
  contextMessages: Message[],
  recovery?: AgentRunCheckpoint,
  transientRetryCount = 0,
  resumeFromPartial = false,
): Promise<void> {
  const queryKey = [TASK_SESSION_QUERY_KEY, taskId]
  const abortController = new AbortController()
  const deviceAgent = shouldUseDeviceAgent(platform.type, getAgentSessionConfig(taskId).deviceControlEnabled)
  // Scope persisted Broker checkpoints to one generated task message. A later
  // user request in the same session must be allowed to perform the same
  // legitimate action again, while retries of this message remain idempotent.
  const agentRunId = createAgentRunId(taskId, targetMsg.id)
  const loopGuard = new AgentLoopGuard()
  if (currentAbortController && currentAbortController !== abortController) {
    currentAbortController.abort()
  }
  currentAbortController = abortController
  currentAgentRunId = agentRunId
  currentTaskId = taskId
  setActiveAgentRun(agentRunId)
  let featureRun: AgentRunLifecycleHandle | undefined
  let completedSuccessfully = false
  let sandboxEnabled = true
  let sandboxUnavailableReason = ''
  let detectedLoopStop: AgentLoopStoppedError | null = null
  let usageReservations = new Map<number, string>()
  let settlePendingUsage: (usage?: unknown, result?: unknown) => Promise<void> = async () => undefined
  let removeApprovalLifecycleListener: (() => void) | undefined
  let streamFlusher: StreamingPersistenceController<Message> | undefined
  let completedModelSteps = 0
  let idleTimedOut = false
  let retryTransientStream = false
  let retryContextMessages = contextMessages
  let retryFromPartial = false

  try {
    await runCheckpointStore.put({
      schemaVersion: 1,
      runId: agentRunId,
      taskId,
      assistantMessageId: targetMsg.id,
      phase: 'preparing',
      currentStep: recovery?.currentStep || 0,
      completedSteps: recovery?.completedSteps || [],
      updatedAt: Date.now(),
    })
    removeApprovalLifecycleListener = onAgentApprovalLifecycle((event) => {
      if (event.runId !== agentRunId) return
      if (event.state === 'requested') {
        void runCheckpointStore.update(agentRunId, {
          phase: 'awaiting_approval',
          pendingApproval: { title: event.title, risk: event.risk, kind: event.kind },
        })
      } else {
        void runCheckpointStore.update(agentRunId, { phase: 'requesting', pendingApproval: undefined })
      }
    })

    const session = queryClient.getQueryData<TaskSession>(queryKey)
    const { provider, modelId } = getDefaultModelSettings(session?.settings)
    const sessionSettings = {
      ...defaults.chatSessionSettings(),
      ...session?.settings,
      provider,
      modelId,
    }
    const dependencies = await createModelDependencies()
    targetMsg = {
      ...targetMsg,
      aiProvider: provider,
      model: await getModelDisplayName(sessionSettings, settingsStore.getState().getSettings(), 'chat'),
    }
    const model = await createModel(sessionSettings, dependencies)
    const knownPrice = resolveDefaultAgentPrice(provider, modelId)
    // Usage powers diagnostics and context UI. Repetition is stopped by AgentLoopGuard,
    // while ordinary request and token counts never terminate a healthy run.
    const usageLedger = createAgentUsageLedger({ priceResolver: () => knownPrice })
    await usageLedger.recoverPendingReservations(Date.now(), agentRunId).catch((error) => {
      log.debug('usage ledger recovery skipped:', error)
    })
    usageReservations = new Map<number, string>()
    settlePendingUsage = async (usage?: unknown, result?: unknown) => {
      for (const [stepNumber, reservationId] of usageReservations) {
        await usageLedger
          .settle(reservationId, { usage: usage as Record<string, unknown> | undefined, result })
          .catch(() => undefined)
        usageReservations.delete(stepNumber)
      }
    }
    registerBuiltinFeatures()
    registerBuiltinFeatureLifecycles()
    const enabledFeatureIds = getEnabledFeatureIds()
    featureRun = await beginAgentRun(
      {
        agentRunId,
        taskId,
        abortSignal: abortController.signal,
        requestAbort: () => abortController.abort(),
        featureOptions: {
          'android-device': { enabled: deviceAgent },
          sandbox: { workingDirectory: session?.workingDirectory },
        },
      },
      enabledFeatureIds
    )
    const sandboxState = featureRun.getFeatureState<SandboxRunState>('sandbox')
    if (sandboxState) {
      sandboxEnabled = sandboxState.enabled
      sandboxUnavailableReason = sandboxState.unavailableReason
    }

    let filteredContext = contextMessages
    try {
      const { buildContext } = await import('@shared/context')
      const { createAttachmentResolver } = await import('./session/attachment-resolver')
      filteredContext = await buildContext(contextMessages, {
        attachmentResolver: createAttachmentResolver(),
        compactionPoints: session?.compactionPoints,
        keepToolCallRounds: 2,
        modelSupportToolUseForFile: model.isSupportToolUse('read-file'),
        maxContextMessageCount: sessionSettings.maxContextMessageCount,
      })
    } catch (err) {
      log.error('Context filtering failed, falling back to non-error messages:', err)
      filteredContext = contextMessages.filter((message) => !message.generating && !message.error && !message.errorCode)
    }

    const workingDir = session?.workingDirectory || '.'
    const latestUserMessage = [...filteredContext].reverse().find((message) => message.role === 'user')
    const latestUserText = latestUserMessage ? getMessageText(latestUserMessage, true, true) : ''
    let relevantMemoryPrompt = ''
    if (latestUserText) {
      try {
        await rememberDurableUserStatements(latestUserText, {
          sessionId: taskId,
          messageId: latestUserMessage?.id,
        })
        relevantMemoryPrompt = await buildRelevantLongTermMemoryPrompt(latestUserText)
      } catch (error) {
        log.warn('Automatic memory update failed:', error)
      }
    }
    const systemMessage: Message = createMessage(
      'system',
      buildTaskSystemPrompt(workingDir, {
        agentIdentity: [buildAgentIdentityPrompt(), relevantMemoryPrompt].filter(Boolean).join('\n\n'),
        deviceAgent,
        enabledFeatureIds,
      }),
    )

    const promptMessages = [systemMessage, ...filteredContext]

    const skillSettings = settingsStore.getState().getSettings().skills
    const enabledSkillNames = enabledFeatureIds.has('skills') ? skillSettings.enabledSkillNames : []
    const inputSessionId = session?.linkedSessionId || taskId
    const uiState = uiStore.getState()
    const webBrowsing = uiState.sessionWebBrowsingMap[inputSessionId] ?? true
    const knowledgeBase = uiState.sessionKnowledgeBaseMap[inputSessionId]

    const { tools, instructions, activeTools } = await buildToolsForSession(model, {
      messages: promptMessages,
      agentSessionId: deviceAgent ? agentRunId : taskId,
      agentApprovalSessionId: deviceAgent ? taskId : undefined,
      featureOptions: {
        'core-agent': { agentMode: true },
        'web-search': { webBrowsing },
        'knowledge-base': { knowledgeBase },
        sandbox: { sandboxEnabled },
        workspace: { sandboxEnabled },
        coding: { projectId: session?.mode === 'coding' ? session.codingProjectId : undefined },
        skills: { enabledSkillNames, sandboxEnabled },
        'android-device': { deviceControlEnabled: deviceAgent },
        camera: { cameraSessionId: taskId },
        mcp: { agentSessionId: deviceAgent ? agentRunId : taskId },
      },
    })
    log.info('Agent toolset prepared', JSON.stringify({
      modelId,
      supportsTools: model.isSupportToolUse(),
      enabledFeatureIds: [...enabledFeatureIds],
      toolCount: Object.keys(tools).length,
      activeToolCount: activeTools?.length ?? Object.keys(tools).length,
    }))

    const runtimeInstructions = sandboxUnavailableReason
      ? `${instructions}\n<sandbox_status>The local Linux sandbox is unavailable for this turn (${sandboxUnavailableReason}). Do not claim to run sandbox commands or skill scripts. Continue with other available tools and explain the limitation only when it affects the request.</sandbox_status>`
      : instructions

    let injectedMessages = injectModelSystemPrompt(
      model.modelId,
      promptMessages,
      runtimeInstructions,
      model.isSupportSystemMessage() ? 'system' : 'user',
    )

    if (!model.isSupportSystemMessage()) {
      injectedMessages = injectedMessages.map((m) => ({ ...m, role: m.role === 'system' ? 'user' : m.role }))
    }

    injectedMessages = sequenceMessages(injectedMessages)

    const coreMessages = await convertToModelMessages(injectedMessages, {
      modelSupportVision: model.isSupportVision(),
      preserveReasoning: model.shouldPreserveReasoning?.() ?? provider === ModelProviderEnum.DeepSeek,
    })
    const firstStepTools = selectAndroidActiveTools(0, coreMessages, activeTools ?? Object.keys(tools))
    log.info('Agent first-step tools', JSON.stringify(firstStepTools))

    targetMsg = {
      ...targetMsg,
      cancel: () => abortController.abort(),
    }
    updateTaskQueryCache(queryKey, targetMsg)

    const chatOptions: ChatStreamOptions = {
      sessionId: taskId,
      signal: abortController.signal,
      providerOptions: resolveReasoningProviderOptions(sessionSettings),
      // A task session is always an Agent loop; phone control only changes which tools are exposed.
      agentMode: true,
      ...(activeTools ? { activeTools } : {}),
      agentLifecycle: {
        beforeRequest: async ({ stepNumber, messages, tools: toolDefinitions, activeTools: visibleTools }) => {
          await runCheckpointStore.update(agentRunId, { phase: 'requesting', currentStep: stepNumber })
          const strategyInstruction = loopGuard.takeStrategyInstruction()
          if (strategyInstruction) {
            messages.push({ role: 'user', content: `<loop_guard>${strategyInstruction}</loop_guard>` })
          }
          const filteredTools = visibleTools?.length
            ? Object.fromEntries(
                visibleTools
                  .map((name) => [name, toolDefinitions?.[name]] as const)
                  .filter(([, value]) => Boolean(value)),
              )
            : toolDefinitions
          const reservation = await usageLedger.reserve({
              provider,
              model: modelId,
              taskId: agentRunId,
              requestId: `${agentRunId}:request:${stepNumber + 1}`,
              attempt: stepNumber + 1,
              messages,
              tools: filteredTools,
              results: messages.filter((message) => message.role === 'tool'),
              price: knownPrice,
            })
          usageReservations.set(stepNumber, reservation.reservationId)
        },
        onStepFinish: async ({ stepNumber, usage, result }) => {
          completedModelSteps += 1
          await runCheckpointStore.addStepResult(agentRunId, stepNumber, result)
          const reservationId = usageReservations.get(stepNumber)
          if (reservationId) {
            await usageLedger
              .settle(reservationId, {
                usage: usage as Record<string, unknown> | undefined,
                result,
              })
              .catch((error) => log.debug('usage ledger settlement skipped:', error))
            usageReservations.delete(stepNumber)
          }

          const warning = loopGuard.observeCompletedStep(result)
          if (!warning) return
          const decision = await requestAgentDecision({
            principal: CORE_AGENT_PRINCIPAL,
            sessionId: taskId,
            runId: agentRunId,
            signal: abortController.signal,
            title: '检测到 Agent 可能陷入循环',
            detail: warning.detail,
            risk: 'safe',
            kind: 'loop',
            alwaysAsk: true,
            rememberConversationApproval: false,
          })
          if (decision === 'deny') {
            detectedLoopStop = new AgentLoopStoppedError(warning)
            abortController.abort()
            throw detectedLoopStop
          }
          if (decision === 'conversation') loopGuard.changeStrategy()
          else loopGuard.continueOnce()
        },
        onFinish: async ({ usage, result }) => settlePendingUsage(usage, result),
        onAbort: async () => settlePendingUsage(),
        onError: async () => settlePendingUsage(),
      },
    }

    if (Object.keys(tools).length > 0) {
      chatOptions.tools = tools as ToolSet
    }

    const stream = model.chatStream(coreMessages, chatOptions) as AsyncGenerator<ModelStreamPart<ToolSet>>

    let processorState = createInitialState(resumeFromPartial ? targetMsg.contentParts : undefined)
    let lastOverlayUpdate = 0

    const streamCallbacks = {
      onFileReceived: async (mediaType: string, base64: string) => {
        const storageKey = StorageKeyGenerator.picture(`${taskId}:${targetMsg.id}`)
        await storage.setBlob(storageKey, `data:${mediaType};base64,${base64}`)
        return storageKey
      },
    }

    const trackUsage = createUsageTracker({ id: `${targetMsg.id}:${uuidv4()}`, provider, model: modelId, mode: 'agent' })
    streamFlusher = new StreamingPersistenceController<Message>({
      persistIntervalMs: 2_000,
      onCacheUpdate: (snapshot) => {
        updateTaskQueryCache(queryKey, snapshot)
      },
      onPersistDraft: async (snapshot) => {
        await persistTaskDraft(taskId, snapshot)
        await runCheckpointStore.update(agentRunId, { phase: 'streaming' })
      },
      onPersistError: (err) => {
        log.warn('Periodic task draft persist failed:', err)
      },
    })

    const iterator = stream[Symbol.asyncIterator]()
    const pendingToolCallIds = new Set<string>()
    while (true) {
      const idleTimeoutMs = pendingToolCallIds.size > 0 ? 0 : AGENT_LLM_STREAM_IDLE_TIMEOUT_MS
      const next = await nextAgentStreamPart(iterator, idleTimeoutMs, () => {
        idleTimedOut = true
        abortController.abort()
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

      const contentParts = [...processorState.contentParts]
      const hasStatus = targetMsg.status !== undefined && targetMsg.status.length > 0
      const shouldClearStatus =
        hasStatus &&
        (hasStreamingVisibleText(contentParts) ||
          chunk.type === 'reasoning-delta' ||
          chunk.type === 'tool-call' ||
          chunk.type === 'tool-result' ||
          chunk.type === 'file')
      targetMsg = {
        ...targetMsg,
        contentParts,
        status: shouldClearStatus ? [] : targetMsg.status,
      }

      const isStructuralChunk =
        chunk.type === 'tool-call' ||
        chunk.type === 'tool-result' ||
        chunk.type === 'tool-error' ||
        chunk.type === 'file' ||
        chunk.type === 'reset'
      streamFlusher.push(targetMsg, isStructuralChunk ? { immediateUi: true } : undefined)

      if (deviceAgent && isDeviceOperationOverlayVisible(agentRunId) && Date.now() - lastOverlayUpdate >= 120) {
        lastOverlayUpdate = Date.now()
        void updateDeviceOperationOverlay(agentRunId, getMessageText(targetMsg, true, true))
      }
    }

    const finalizedReasoningParts = processorState.contentParts.map((part) =>
      part.type === 'reasoning' && part.startTime && !part.duration
        ? { ...part, duration: Date.now() - part.startTime }
        : part
    )

    const finalizedParts = materializeAgentTerminalReply(
      finalizePendingToolCalls(finalizedReasoningParts, 'Tool call did not complete')
    )
    targetMsg = {
      ...targetMsg,
      generating: false,
      cancel: undefined,
      contentParts: finalizedParts,
      status: [],
      finishReason: processorState.finishReason,
      usage: processorState.usage,
      wordCount: countMessageWords({ ...targetMsg, contentParts: finalizedParts }),
    }

    const finalMsg = targetMsg
    const persisted = await streamFlusher.finalize(() =>
      updateTaskSession(
        taskId,
        (current) => ({
          messages: current.messages.map((m) => (m.id === finalMsg.id ? finalMsg : m)),
        }),
        { skipLinkedChatSync: true }
      )
    )
    if (persisted) {
      queryClient.setQueryData(queryKey, persisted)
      // If this run was aborted while switching away from the task to ordinary Chat,
      // do not clobber the linked Chat session with a late background sync.
      const shouldSyncToChat = !abortController.signal.aborted || taskSessionStore.getState().currentTaskId === taskId
      if (shouldSyncToChat) {
        const { syncTaskSessionToChat } = await import('@/mobile/conversation-sync')
        await syncTaskSessionToChat(persisted)
      }
    }
    completedSuccessfully = true
    await runCheckpointStore.finish(agentRunId, 'completed')
  } catch (err) {
    const isIdleTimeout = idleTimedOut || isStreamIdleTimeoutError(err)
    const isUserAborted = abortController.signal.aborted && !isIdleTimeout
    if (!isUserAborted) {
      log.error('Task generation failed:', describeAgentStreamError(err))
    }
    const effectiveCompletedSteps = completedModelSteps + (resumeFromPartial ? 1 : 0)
    retryFromPartial = canResumeAgentStreamAfterTools(effectiveCompletedSteps, targetMsg)
    retryTransientStream =
      !isUserAborted &&
      (effectiveCompletedSteps === 0 || retryFromPartial) &&
      transientRetryCount < AGENT_TRANSIENT_STREAM_RETRIES &&
      (isTransientAgentStreamError(err) || isIdleTimeout)
    if (retryTransientStream && retryFromPartial) {
      const partial = { ...targetMsg, generating: false, cancel: undefined, error: undefined }
      retryContextMessages = buildAgentRecoveryContext(contextMessages, partial)
    }
    if (retryTransientStream) {
      log.warn(
        `Retrying Agent stream after a transient failure (${transientRetryCount + 1}/${AGENT_TRANSIENT_STREAM_RETRIES})`,
      )
    }
    const loopError = err instanceof AgentLoopStoppedError ? err : detectedLoopStop
    const normalizedErrorParts = (targetMsg.contentParts || []).map((part) =>
      part.type === 'reasoning' && part.startTime && !part.duration
        ? { ...part, duration: Date.now() - part.startTime }
        : part
    )
    targetMsg = { ...targetMsg, contentParts: normalizedErrorParts }
    if (!retryTransientStream && !isUserAborted && !loopError && !isIdleTimeout) {
      // Preserve provider status/detail just like ordinary chat, instead of
      // reducing a useful validation error to an unexplained "Status Code 400".
      targetMsg = handleGenerationError(err, targetMsg, { provider: targetMsg.aiProvider })
    }
    const timeoutMessage = '流式响应超时：模型长时间未返回数据，请点击重试。'
    const error = retryTransientStream
      ? undefined
      : loopError
        ? `Agent 已停止：${loopError.warning.detail}`
        : isUserAborted
          ? undefined
          : isIdleTimeout
            ? timeoutMessage
            : targetMsg.error || (err instanceof Error ? err.message : describeAgentStreamError(err))
    const settledContentParts = retryTransientStream
      ? retryFromPartial
        ? targetMsg.contentParts
        : []
      : materializeAgentTerminalReply(
          finalizePendingToolCalls(
            targetMsg.contentParts || [],
            isUserAborted ? 'Generation stopped' : error || 'Tool call failed'
          )
        )
    targetMsg = {
      ...targetMsg,
      generating: retryTransientStream,
      cancel: undefined,
      status: retryTransientStream
        ? [
            {
              type: 'retrying',
              attempt: transientRetryCount + 1,
              maxAttempts: AGENT_TRANSIENT_STREAM_RETRIES,
              error: isIdleTimeout ? timeoutMessage : describeAgentStreamError(err),
            },
          ]
        : [],
      contentParts: settledContentParts,
      wordCount: retryTransientStream
        ? targetMsg.wordCount
        : countMessageWords({ ...targetMsg, contentParts: settledContentParts }),
      error,
    }
    const settledMsg = targetMsg
    const persistSettled = () =>
      updateTaskSession(
        taskId,
        (current) => ({
          messages: current.messages.map((m) => (m.id === settledMsg.id ? settledMsg : m)),
        }),
        { skipLinkedChatSync: true }
      )
    const persisted = streamFlusher ? await streamFlusher.finalize(persistSettled) : await persistSettled()
    if (persisted) {
      queryClient.setQueryData(queryKey, persisted)
      // If this run was aborted while switching away from the task to ordinary Chat,
      // do not clobber the linked Chat session with a late background sync.
      const shouldSyncToChat = !isUserAborted || taskSessionStore.getState().currentTaskId === taskId
      if (shouldSyncToChat) {
        const { syncTaskSessionToChat } = await import('@/mobile/conversation-sync')
        await syncTaskSessionToChat(persisted)
      }
    }
    if (!retryTransientStream) {
      await runCheckpointStore.finish(agentRunId, 'failed').catch(() => undefined)
    }
  } finally {
    streamFlusher?.dispose()
    if (currentAbortController === abortController) {
      currentAbortController = null
      currentTaskId = null
    }
    if (currentAgentRunId === agentRunId) currentAgentRunId = null
    setActiveAgentRun(null)
    setActiveAgentSession(null)
    cancelPendingAgentApprovals(agentRunId)
    removeApprovalLifecycleListener?.()
    abortController.abort()
    const hadVisibleOverlay = isDeviceOperationOverlayVisible(agentRunId)
    await featureRun?.disposeAll().catch((cleanupError) => {
      log.debug('feature Agent-run cleanup failed:', cleanupError)
    })
    if (deviceAgent && hadVisibleOverlay) {
      if (completedSuccessfully && getAgentRuntimeSettings().returnToAppOnComplete) {
        await yachiyoDeviceAccessNative.bringAppToForeground().catch(() => undefined)
      }
    }
    await settlePendingUsage().catch(() => undefined)
    if (retryTransientStream) {
      const retryBackoffController = new AbortController()
      currentAbortController = retryBackoffController
      currentAgentRunId = agentRunId
      currentTaskId = taskId
      const waited = await new Promise<boolean>((resolve) => {
        if (retryBackoffController.signal.aborted) {
          resolve(false)
          return
        }
        const onAbort = () => {
          clearTimeout(timer)
          resolve(false)
        }
        const timer = setTimeout(() => {
          retryBackoffController.signal.removeEventListener('abort', onAbort)
          resolve(true)
        }, getAgentRetryDelayMs(transientRetryCount))
        retryBackoffController.signal.addEventListener('abort', onAbort, { once: true })
      })
      if (currentAbortController === retryBackoffController) {
        currentAbortController = null
        currentTaskId = null
      }
      if (currentAgentRunId === agentRunId) currentAgentRunId = null
      if (waited && !retryBackoffController.signal.aborted) {
        await generateTaskResponse(
          taskId,
          targetMsg,
          retryContextMessages,
          recovery,
          transientRetryCount + 1,
          retryFromPartial,
        )
      } else {
        await clearTaskGeneratingState(taskId)
        await runCheckpointStore.finish(agentRunId, 'failed').catch(() => undefined)
      }
    }
  }
}

async function persistTaskDraft(taskId: string, targetMsg: Message): Promise<void> {
  const draft = { ...targetMsg, cancel: undefined }
  await updateTaskSession(
    taskId,
    (current) => ({
      messages: current.messages.map((message) => (message.id === draft.id ? draft : message)),
    }),
    {
      skipCacheUpdate: true,
      skipListInvalidation: true,
      skipLinkedChatSync: true,
    }
  )
}

/** Restarts interrupted model rounds with the same run id; Broker checkpoints prevent side-effect replay. */
export async function recoverInterruptedAgentRuns(): Promise<number> {
  if (recoveryRunning || currentAbortController) return 0
  recoveryRunning = true
  let recovered = 0
  try {
    const records = (await runCheckpointStore.listActive()).sort((left, right) => left.updatedAt - right.updatedAt)
    for (const record of records) {
      const session = await getTaskSession(record.taskId)
      if (!session) {
        await runCheckpointStore.finish(record.runId, 'failed')
        continue
      }
      const assistantIndex = session.messages.findIndex((message) => message.id === record.assistantMessageId)
      if (assistantIndex < 0) {
        await runCheckpointStore.finish(record.runId, 'failed')
        continue
      }
      const target = session.messages[assistantIndex]
      if (!target.generating) {
        await runCheckpointStore.finish(record.runId, target.error ? 'failed' : 'completed')
        continue
      }
      const resumableTarget = { ...target, generating: true, error: undefined }
      queryClient.setQueryData([TASK_SESSION_QUERY_KEY, record.taskId], session)
      await generateTaskResponse(record.taskId, resumableTarget, session.messages.slice(0, assistantIndex), record)
      recovered += 1
    }
    return recovered
  } finally {
    recoveryRunning = false
  }
}

function updateTaskQueryCache(queryKey: string[], targetMsg: Message): void {
  const currentSession = queryClient.getQueryData<TaskSession>(queryKey)
  if (currentSession) {
    const messages = currentSession.messages.map((m) => (m.id === targetMsg.id ? targetMsg : m))
    queryClient.setQueryData(queryKey, { ...currentSession, messages })
  }
}
