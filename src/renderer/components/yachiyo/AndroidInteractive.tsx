import { ActionIcon, Loader, Textarea } from '@mantine/core'
import { createMessage, ModelProviderEnum, type ReasoningStrength } from '@shared/types'
import { getMessageText } from '@shared/utils/message'
import {
  IconAlertTriangle,
  IconArrowUp,
  IconChevronDown,
  IconChevronRight,
  IconHistory,
  IconMicrophone,
  IconPlayerStop,
  IconRefresh,
  IconSettings,
} from '@tabler/icons-react'
import { useNavigate } from '@tanstack/react-router'
import { LayoutGroup, motion, useReducedMotion } from 'framer-motion'
import {
  Component,
  type ErrorInfo,
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import ModelSelector from '@/components/ModelSelector'
import { useProviders } from '@/hooks/useProviders'
import { getAgentSessionConfig, saveAgentSessionConfig } from '@/mobile/agent-session-config'
import { type CameraCapture, registerCameraCaptureProvider } from '@/mobile/camera-tool'
import { ensureAgentTaskForChat, ensureChatSessionForTask } from '@/mobile/conversation-bridge'
import { triggerHaptic } from '@/mobile/haptics'
import { applyLive2DPromptToSession } from '@/mobile/interactive-conversation'
import { resolveInteractiveModelSelection, updateInteractiveModelSelection } from '@/mobile/interactive-model-selection'
import { type Live2DUserError, normalizeLive2DError } from '@/mobile/live2d-errors'
import {
  acquireInteractiveBackground,
  BUILT_IN_YACHIYO_MODEL,
  completeLive2DOnboarding,
  deleteLive2DModel,
  getInitialLive2DModelsSync,
  getLive2DActionLabelKey,
  getSelectedLive2DModelId,
  hideValidLive2DMarkers,
  importLive2DModel,
  type Live2DAction,
  type Live2DModelDescriptor,
  listLive2DModels,
  loadInteractiveBackground,
  parseLive2DActionMarkers,
  retainInteractiveBackground,
  setSelectedLive2DModelId,
  subscribeInteractiveBackgroundChanges,
} from '@/mobile/live2d-models'
import { getLive2DRenderQuality } from '@/mobile/live2d-performance'
import {
  clearLive2DTransform,
  DEFAULT_LIVE2D_TRANSFORM,
  formatLive2DScalePercent,
  getLive2DFramingPreset,
  type Live2DFramingPresetId,
  type Live2DOrientation,
  type Live2DTransform,
  loadLive2DTransform,
  matchLive2DFramingPreset,
  saveLive2DTransform,
} from '@/mobile/live2d-transform'
import { getRealtimeApiKey, getRealtimeSettings, saveRealtimeSettings } from '@/mobile/realtime-settings'
import { updateSession, useSession } from '@/stores/chatStore'
import { lastUsedModelStore } from '@/stores/lastUsedModelStore'
import { submitNewUserMessage } from '@/stores/session/messages'
import { createEmpty } from '@/stores/sessionActions'
import { useSettingsStore } from '@/stores/settingsStore'
import { cancelTaskGeneration, submitTaskMessage } from '@/stores/taskSessionActions'
import { updateTaskSession, useTaskSessionRecord } from '@/stores/taskSessionStore'
import { AndroidConversationHistory } from './AndroidConversationHistory'
import { AndroidInteractiveChrome } from './AndroidSharedChrome'
import { useAndroidShellLayout } from './android-landscape-layout'
import { useAndroidRetainedState } from './android-retained-state'
import type { AndroidTabPageActivity } from './android-tab-page-activity'
import { InteractiveCameraPiP } from './interactive/InteractiveCameraPiP'
import { InteractiveSettingsSheet } from './interactive/InteractiveSettingsSheet'
import { InteractiveStageOverlays } from './interactive/InteractiveStageOverlays'
import { Live2DModelPickerSheet } from './interactive/Live2DModelPickerSheet'
import { useInteractiveSpeech } from './interactive/useInteractiveSpeech'
import { useInteractiveStageMetrics } from './interactive/useInteractiveStageMetrics'
import type { Live2DCompanionMood, Live2DStageHandle, Live2DTapReaction } from './Live2DStage'
import { LAYOUT_GROUPS, LAYOUT_IDS, resolveMobileTransition, SPRING_SHEET, SPRING_SNAPPY } from './mobile-motion'
import { RealtimeVoiceControls } from './RealtimeVoiceControls'
import { useInteractiveRealtime } from './useInteractiveRealtime'
import './interactive-layout.css'

const LazyLive2DStage = lazy(() => import('./Live2DStage').then((module) => ({ default: module.Live2DStage })))

// Frame the built-in full-body artwork from the waist up on a short landscape stage.
const LANDSCAPE_YACHIYO_FRAME: Live2DTransform = { offsetX: 0, offsetY: 0.34, scale: 1.9 }

const CONVERSATION_MODES = [
  { label: '聊天', value: 'chat' },
  { label: 'Agent', value: 'agent' },
  { label: '实时', value: 'realtime' },
] as const

const INTERACTIVE_QUICK_ACTION_EVENT = 'yachiyo:interactive-quick-action'
const INTERACTIVE_PENDING_ACTION_KEY = `yachiyo:pending-quick-action:${INTERACTIVE_QUICK_ACTION_EVENT}`
const QUICK_ACTION_TTL_MS = 5_000

function consumePendingQuickAction(storageKey: string): string | undefined {
  if (typeof sessionStorage === 'undefined') return undefined
  try {
    const raw = sessionStorage.getItem(storageKey)
    if (!raw) return undefined
    sessionStorage.removeItem(storageKey)
    const parsed = JSON.parse(raw) as { action?: unknown; ts?: unknown }
    if (typeof parsed.action !== 'string') return undefined
    if (typeof parsed.ts !== 'number' || !Number.isFinite(parsed.ts)) return undefined
    if (Date.now() - parsed.ts > QUICK_ACTION_TTL_MS) return undefined
    return parsed.action
  } catch {
    try {
      sessionStorage.removeItem(storageKey)
    } catch {
      // Ignore storage removal errors in restricted WebViews.
    }
    return undefined
  }
}

function clearPendingQuickAction(storageKey: string): void {
  if (typeof sessionStorage === 'undefined') return
  try {
    sessionStorage.removeItem(storageKey)
  } catch {
    // Ignore storage removal errors in restricted WebViews.
  }
}

interface InteractiveErrorBoundaryState {
  error: Error | null
}

class InteractiveErrorBoundary extends Component<
  { children: ReactNode; resetKey?: string },
  InteractiveErrorBoundaryState
> {
  state: InteractiveErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: unknown): InteractiveErrorBoundaryState {
    return { error: error instanceof Error ? error : new Error(String(error)) }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[AndroidInteractive] caught rendering error:', error, info.componentStack)
  }

  componentDidUpdate(prevProps: { resetKey?: string }) {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null })
    }
  }

  render() {
    if (this.state.error) {
      return <InteractiveErrorFallback error={this.state.error} onRetry={() => this.setState({ error: null })} />
    }
    return this.props.children
  }
}

function InteractiveErrorFallback({ error, onRetry }: { error: Error; onRetry: () => void }) {
  const { t } = useTranslation()
  return (
    <main className="yachiyo-interactive-page yachiyo-interactive-fallback-host">
      <section className="yachiyo-interactive-error-fallback" role="alert" data-glass="card">
        <span className="yachiyo-interactive-error-icon" aria-hidden="true">
          <IconAlertTriangle size={24} />
        </span>
        <h2>{t('交互舞台暂时不可用')}</h2>
        <p>{t('页面渲染遇到意外错误，可以点击重试恢复，不影响已保存的对话记录。')}</p>
        {error.message && <code className="yachiyo-interactive-error-detail">{error.message}</code>}
        <button type="button" className="yachiyo-interactive-error-retry" onClick={onRetry}>
          <IconRefresh size={16} aria-hidden="true" />
          <span>{t('重新加载')}</span>
        </button>
      </section>
    </main>
  )
}

export interface AndroidInteractiveProps {
  sessionId?: string
  onSessionChange: (sessionId: string) => void
  historyDock?: HTMLElement | null
  activity?: AndroidTabPageActivity
}

function AndroidInteractiveContent({
  sessionId,
  onSessionChange,
  historyDock,
  activity = 'active',
}: AndroidInteractiveProps) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const reducedMotion = useReducedMotion()
  const retainedSessionKey = sessionId || 'new'

  // Seed synchronously from localStorage registry so cold starts with a custom model never spin up & tear down built-in WebGL first.
  const [models, setModels] = useState<Live2DModelDescriptor[]>(() =>
    typeof getInitialLive2DModelsSync === 'function' ? getInitialLive2DModelsSync() : [BUILT_IN_YACHIYO_MODEL]
  )
  const [selectedModelId, setSelectedModelId] = useState(getSelectedLive2DModelId)
  const shellLayout = useAndroidShellLayout()
  const stageOrientation: Live2DOrientation = shellLayout !== 'portrait' ? 'landscape' : 'portrait'
  const defaultFrame =
    stageOrientation === 'landscape' && selectedModelId === BUILT_IN_YACHIYO_MODEL.id
      ? LANDSCAPE_YACHIYO_FRAME
      : DEFAULT_LIVE2D_TRANSFORM

  const [modelPickerOpen, setModelPickerOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [realtimeMode, setRealtimeMode] = useAndroidRetainedState('interactive:realtime-mode', false)
  const [realtimeConfigurationOpen, setRealtimeConfigurationOpen] = useState(false)
  const [microphoneMuted, setMicrophoneMuted] = useState(false)
  const [vadThreshold, setVadThreshold] = useState(() => getRealtimeSettings().vadThreshold)
  const [inputFocused, setInputFocused] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [muted, setMuted] = useState(false)
  const [bubbleVisible, setBubbleVisible] = useState(false)
  const [bubblePinned, setBubblePinned] = useState(false)
  const [bubbleCopied, setBubbleCopied] = useState(false)
  const [activeExpressionToken, setActiveExpressionToken] = useState<string>()
  const [input, setInput] = useAndroidRetainedState(`interactive:${retainedSessionKey}:composer-draft`, '')
  const [agentMode, setAgentMode] = useAndroidRetainedState('interactive:agent-mode', false)
  const [taskId, setTaskId] = useAndroidRetainedState<string | undefined>(
    `interactive:${retainedSessionKey}:agent-task`,
    undefined
  )
  const [submitting, setSubmitting] = useState(false)
  const [notice, setNotice] = useState<string>()
  const [live2dImportError, setLive2dImportError] = useState<Live2DUserError>()
  const [cameraEnabled, setCameraEnabled] = useState(false)
  const [background, setBackground] = useState('')
  const [renderQuality, setRenderQuality] = useState(getLive2DRenderQuality)
  const [renderInfo, setRenderInfo] = useState<{ width: number; height: number; scale: number }>()
  const [live2dTransform, setLive2dTransform] = useState<Live2DTransform>(() =>
    loadLive2DTransform(selectedModelId, defaultFrame, stageOrientation)
  )
  const [live2dDraftTransform, setLive2dDraftTransform] = useState<Live2DTransform>(() =>
    loadLive2DTransform(selectedModelId, defaultFrame, stageOrientation)
  )
  const [live2dMoveMode, setLive2dMoveMode] = useState(false)

  const resetTransformRequested = useRef(false)
  const bubbleCopyTimerRef = useRef<number>()
  const streamedActionQueueRef = useRef<Live2DAction[]>([])
  const streamedActionTimerRef = useRef<number>()
  const lastStreamedActionAtRef = useRef(0)
  const stageRef = useRef<Live2DStageHandle>(null)
  const latestAudioLevelRef = useRef<number | undefined>(undefined)
  const pageRef = useRef<HTMLElement>(null)
  const sceneRef = useRef<HTMLElement>(null)
  const controlsRef = useRef<HTMLElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const scalePillRef = useRef<HTMLSpanElement>(null)
  const live2dTransformSnapshotRef = useRef<Live2DTransform>()
  const live2dTransformRef = useRef(live2dTransform)
  const live2dMoveModeRef = useRef(live2dMoveMode)
  const live2dDraftTransformRef = useRef(live2dDraftTransform)
  const prevModelIdRef = useRef(selectedModelId)
  const prevOrientationRef = useRef<Live2DOrientation>(stageOrientation)
  const orientationDraftsRef = useRef<Partial<Record<Live2DOrientation, Live2DTransform>>>({})
  const captureCameraRef = useRef<(() => Promise<CameraCapture>) | undefined>(undefined)
  const backgroundReleaseRef = useRef<() => void>(() => undefined)
  const activityRef = useRef(activity)
  const wasEverActiveRef = useRef(activity === 'active')
  const sessionIdRef = useRef(sessionId)
  const onSessionChangeRef = useRef(onSessionChange)
  const sessionCreationGenerationRef = useRef(0)
  const sessionCreationRef = useRef<Promise<{ id: string }>>()
  const handledMessageRef = useRef<{ id?: string; markers: Set<string> }>({ markers: new Set() })
  const submitVoiceRef = useRef<(text: string) => Promise<void>>(async () => undefined)

  live2dTransformRef.current = live2dTransform
  live2dMoveModeRef.current = live2dMoveMode
  live2dDraftTransformRef.current = live2dDraftTransform
  activityRef.current = activity
  if (activity === 'active') wasEverActiveRef.current = true
  sessionIdRef.current = sessionId
  onSessionChangeRef.current = onSessionChange

  const { session } = useSession(sessionId || null)
  const { data: task } = useTaskSessionRecord(taskId || null)
  const { providers } = useProviders()
  const defaultChatModel = useSettingsStore((state) => state.defaultChatModel)
  const cameraActive = cameraEnabled && activity !== 'inactive'

  const pushStageAudioLevel = useCallback((level: number | undefined) => {
    latestAudioLevelRef.current = level
    stageRef.current?.setAudioLevel?.(level)
  }, [])

  const handleLiveScaleChange = useCallback((scale: number) => {
    if (scalePillRef.current) {
      scalePillRef.current.textContent = formatLive2DScalePercent(scale)
    }
  }, [])

  const handleCameraProviderChange = useCallback((provider: () => Promise<CameraCapture>) => {
    captureCameraRef.current = provider
  }, [])

  const handleCloseCamera = useCallback(() => {
    setCameraEnabled(false)
  }, [])

  const handleUnmute = useCallback(() => {
    setMuted(false)
  }, [])

  const realtime = useInteractiveRealtime({
    sessionId,
    taskId,
    agentMode,
    active: activity === 'active' && realtimeMode,
    cameraActive,
    muted,
    microphoneMuted,
    vadThreshold,
    onTaskId: setTaskId,
    onError: setNotice,
    onOutputLevel: pushStageAudioLevel,
  })

  const stageMetrics = useInteractiveStageMetrics(pageRef, controlsRef, activity, live2dMoveMode)

  const selectedModel = useMemo(
    () => models.find((model) => model.id === selectedModelId) || models[0],
    [models, selectedModelId]
  )
  const modelExpressions = useMemo(
    () => (selectedModel?.actions || []).filter((action) => action.kind === 'expression'),
    [selectedModel]
  )
  const modelMotions = useMemo(
    () => (selectedModel?.actions || []).filter((action) => action.kind === 'motion'),
    [selectedModel]
  )

  const conversationModel = useMemo(() => {
    const lastUsed = lastUsedModelStore.getState()
    return resolveInteractiveModelSelection({
      mode: agentMode ? 'agent' : 'chat',
      chatSettings: session?.settings,
      taskSettings: task?.settings,
      lastUsedChat: lastUsed.chat,
      lastUsedTask: lastUsed.task,
      defaultChat:
        defaultChatModel?.provider && defaultChatModel.model
          ? { provider: defaultChatModel.provider, modelId: defaultChatModel.model }
          : undefined,
    })
  }, [agentMode, defaultChatModel, session?.settings, task?.settings])

  const conversationModelName = useMemo(() => {
    if (!conversationModel) return t('选择模型')
    const provider = providers.find((item) => item.id === conversationModel.provider)
    const model = (provider?.models || provider?.defaultSettings?.models)?.find(
      (item) => item.modelId === conversationModel.modelId
    )
    return model?.nickname || conversationModel.modelId
  }, [conversationModel, providers, t])

  const messages = agentMode ? task?.messages || [] : session?.messages || []
  const latestAssistant = [...messages].reverse().find((message) => message.role === 'assistant')
  const latestAssistantId = latestAssistant?.id
  const latestText = latestAssistant ? getMessageText(latestAssistant) : ''
  const visibleText = realtime.state !== 'disconnected' ? realtime.text : latestText
  const bubbleText = selectedModel ? hideValidLive2DMarkers(visibleText, selectedModel.actions).trim() : visibleText
  const generating = Boolean(latestAssistant?.generating)

  const handleSubmitVoice = useCallback((text: string) => submitVoiceRef.current(text), [])

  const {
    ttsSpeaking,
    recording,
    voiceTranscript,
    stopSpeechAndRecognition,
    replayBubbleSpeech,
    handleMicPointerDown,
    handleMicPointerUp,
    handleMicPointerCancel,
  } = useInteractiveSpeech({
    activity,
    activityRef,
    wasEverActiveRef,
    latestAssistantId,
    latestText,
    bubbleText,
    generating,
    muted,
    realtimeState: realtime.state,
    selectedModel,
    onUnmute: handleUnmute,
    onAudioLevel: pushStageAudioLevel,
    onSubmitVoice: handleSubmitVoice,
    onNotice: setNotice,
  })

  const stageSpeaking = realtime.state !== 'disconnected' ? realtime.speaking : ttsSpeaking
  const stageMood: Live2DCompanionMood = stageSpeaking
    ? 'speaking'
    : generating || submitting
      ? 'thinking'
      : recording || (realtime.state === 'connected' && !microphoneMuted)
        ? 'listening'
        : 'idle'

  const activeConversationMode = realtimeMode ? 'realtime' : agentMode ? 'agent' : 'chat'

  const adoptBackgroundUrl = useCallback((nextUrl: string, nextRelease?: () => void) => {
    const previousRelease = backgroundReleaseRef.current
    const release =
      nextRelease ??
      (nextUrl && typeof retainInteractiveBackground === 'function'
        ? retainInteractiveBackground(nextUrl)
        : () => undefined)
    backgroundReleaseRef.current = release
    setBackground(nextUrl)
    // Release old reference after committing the new one so the live blob is never revoked mid-paint.
    previousRelease()
  }, [])

  useEffect(() => {
    if (historyDock) setHistoryOpen(false)
  }, [historyDock])

  useEffect(() => {
    if (activity !== 'active') return

    const applyQuickAction = (action: unknown) => {
      if (action === 'appearance') {
        setSettingsOpen(false)
        setModelPickerOpen(true)
      } else if (action === 'settings') {
        setModelPickerOpen(false)
        setSettingsOpen(true)
      }
    }

    const pending = consumePendingQuickAction(INTERACTIVE_PENDING_ACTION_KEY)
    if (pending) applyQuickAction(pending)

    const onQuickAction = (event: Event) => {
      clearPendingQuickAction(INTERACTIVE_PENDING_ACTION_KEY)
      const detail = (event as CustomEvent<{ action?: unknown }>).detail
      applyQuickAction(detail?.action)
    }
    window.addEventListener(INTERACTIVE_QUICK_ACTION_EVENT, onQuickAction)
    return () => window.removeEventListener(INTERACTIVE_QUICK_ACTION_EVENT, onQuickAction)
  }, [activity])

  useEffect(() => {
    if (!agentMode || !sessionId || taskId || activity !== 'active') return
    let cancelled = false
    void ensureAgentTaskForChat(sessionId)
      .then((linked) => {
        if (!cancelled) setTaskId(linked.id)
      })
      .catch(() => {
        if (!cancelled) setNotice(String(t('Agent 会话初始化失败')))
      })
    return () => {
      cancelled = true
    }
  }, [activity, agentMode, sessionId, setTaskId, t, taskId])

  useEffect(() => {
    let disposed = false
    void listLive2DModels()
      .then((available) => {
        if (!disposed) setModels(available)
      })
      .catch((reason) => {
        if (!disposed) setLive2dImportError(normalizeLive2DError(reason, { phase: 'storage' }))
      })
    return () => {
      disposed = true
    }
  }, [])

  useEffect(() => {
    let disposed = false
    const unsubscribe =
      typeof subscribeInteractiveBackgroundChanges === 'function'
        ? subscribeInteractiveBackgroundChanges((url) => {
            if (!disposed) adoptBackgroundUrl(url)
          })
        : () => undefined

    if (typeof acquireInteractiveBackground === 'function') {
      void acquireInteractiveBackground()
        .then(({ url, release }) => {
          if (disposed) {
            release()
            return
          }
          if (url) adoptBackgroundUrl(url, release)
          else release()
        })
        .catch(() => undefined)
    } else if (typeof loadInteractiveBackground === 'function') {
      void loadInteractiveBackground()
        .then((url) => {
          if (!disposed && url) setBackground(url)
        })
        .catch(() => undefined)
    }

    return () => {
      disposed = true
      unsubscribe()
      backgroundReleaseRef.current()
      backgroundReleaseRef.current = () => undefined
    }
  }, [adoptBackgroundUrl])

  useEffect(() => {
    const prevModelId = prevModelIdRef.current
    const prevOrientation = prevOrientationRef.current
    prevModelIdRef.current = selectedModelId
    prevOrientationRef.current = stageOrientation

    if (prevModelId !== selectedModelId) {
      orientationDraftsRef.current = {}
      const nextTransform = loadLive2DTransform(selectedModelId, defaultFrame, stageOrientation)
      setLive2dMoveMode(false)
      setActiveExpressionToken(undefined)
      setLive2dTransform(nextTransform)
      setLive2dDraftTransform(nextTransform)
      return
    }

    if (prevOrientation !== stageOrientation) {
      // Preserve unsaved framing drafts across screen rotation while in move mode instead of discarding user work.
      if (live2dMoveModeRef.current) {
        const currentDraft = stageRef.current?.getTransform() ?? live2dDraftTransformRef.current
        orientationDraftsRef.current[prevOrientation] = currentDraft
        const nextDraft =
          orientationDraftsRef.current[stageOrientation] ??
          loadLive2DTransform(selectedModelId, defaultFrame, stageOrientation)
        setLive2dTransform(nextDraft)
        setLive2dDraftTransform(nextDraft)
        return
      }
      const nextTransform = loadLive2DTransform(selectedModelId, defaultFrame, stageOrientation)
      setLive2dTransform(nextTransform)
      setLive2dDraftTransform(nextTransform)
    }
  }, [defaultFrame, selectedModelId, stageOrientation])

  // Sync blur when Android Back dismisses the soft keyboard without firing textarea.onBlur (prevents 15fps lowPower lock).
  useEffect(() => {
    if (!inputFocused || typeof window === 'undefined' || !window.visualViewport) return
    const viewport = window.visualViewport
    let keyboardWasOpen = window.innerHeight - viewport.height >= 120
    const onViewportResize = () => {
      const keyboardHeight = Math.max(0, window.innerHeight - viewport.height)
      if (keyboardHeight >= 120) {
        keyboardWasOpen = true
        return
      }
      if (keyboardWasOpen && keyboardHeight < 80) {
        keyboardWasOpen = false
        inputRef.current?.blur()
        setInputFocused(false)
      }
    }
    viewport.addEventListener('resize', onViewportResize)
    return () => viewport.removeEventListener('resize', onViewportResize)
  }, [inputFocused])

  useEffect(() => {
    const generation = ++sessionCreationGenerationRef.current
    if (activity !== 'active' || sessionId) return

    const creation = sessionCreationRef.current ?? createEmpty('chat')
    sessionCreationRef.current = creation
    void creation
      .then((created) => {
        if (
          generation !== sessionCreationGenerationRef.current ||
          activityRef.current !== 'active' ||
          sessionIdRef.current
        ) {
          return
        }
        onSessionChangeRef.current(created.id)
      })
      .catch(() => {
        if (activityRef.current === 'active') setNotice(String(t('会话初始化失败，请重新打开此页面')))
      })
      .finally(() => {
        if (sessionCreationRef.current === creation) sessionCreationRef.current = undefined
      })

    return () => {
      if (sessionCreationGenerationRef.current === generation) sessionCreationGenerationRef.current += 1
    }
  }, [activity, sessionId, t])

  // Forward optional static outputLevel (e.g. test mocks) without introducing root re-renders in production.
  const realtimeCompatOutputLevel = (realtime as { outputLevel?: number }).outputLevel
  useEffect(() => {
    if (realtime.state !== 'disconnected' && typeof realtimeCompatOutputLevel === 'number') {
      pushStageAudioLevel(muted ? 0 : realtimeCompatOutputLevel)
    }
  }, [muted, pushStageAudioLevel, realtime.state, realtimeCompatOutputLevel])

  const actionTurnId =
    realtime.state !== 'disconnected'
      ? realtime.turnId || (realtime.text ? `realtime:${sessionId || 'call'}` : undefined)
      : latestAssistantId

  useEffect(() => {
    void actionTurnId
    setBubblePinned(false)
  }, [actionTurnId])

  useEffect(() => {
    void actionTurnId
    if (!bubbleText) {
      setBubbleVisible(false)
      return
    }
    setBubbleVisible(true)
    if (generating || stageSpeaking || bubblePinned) return
    const timeout = window.setTimeout(() => setBubbleVisible(false), 5000)
    return () => window.clearTimeout(timeout)
  }, [actionTurnId, bubblePinned, bubbleText, generating, stageSpeaking])

  useEffect(
    () => () => {
      if (bubbleCopyTimerRef.current !== undefined) window.clearTimeout(bubbleCopyTimerRef.current)
      if (streamedActionTimerRef.current !== undefined) window.clearTimeout(streamedActionTimerRef.current)
      streamedActionQueueRef.current = []
    },
    []
  )

  const stopTransientResources = useCallback(() => {
    stopSpeechAndRecognition()
    setCameraEnabled(false)
  }, [stopSpeechAndRecognition])

  useEffect(() => {
    if (activity !== 'inactive') return
    stopTransientResources()
  }, [activity, stopTransientResources])

  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') stopTransientResources()
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    if (document.visibilityState === 'hidden') onVisibilityChange()
    return () => document.removeEventListener('visibilitychange', onVisibilityChange)
  }, [stopTransientResources])

  const clearStreamedActionQueue = useCallback(() => {
    streamedActionQueueRef.current = []
    if (streamedActionTimerRef.current !== undefined) {
      window.clearTimeout(streamedActionTimerRef.current)
      streamedActionTimerRef.current = undefined
    }
  }, [])

  const pumpStreamedActionQueue = useCallback(() => {
    if (streamedActionTimerRef.current !== undefined) return
    if (activityRef.current !== 'active') return
    const next = streamedActionQueueRef.current.shift()
    if (!next) return
    const now = performance.now()
    const waitMs = Math.max(0, 850 - (now - lastStreamedActionAtRef.current))
    const dispatchNext = () => {
      streamedActionTimerRef.current = undefined
      if (activityRef.current !== 'active') {
        streamedActionQueueRef.current.unshift(next)
        return
      }
      lastStreamedActionAtRef.current = performance.now()
      if (next.kind === 'expression') setActiveExpressionToken(next.token)
      void stageRef.current?.perform(next)
      if (streamedActionQueueRef.current.length > 0) {
        streamedActionTimerRef.current = window.setTimeout(() => {
          streamedActionTimerRef.current = undefined
          pumpStreamedActionQueue()
        }, 850)
      }
    }
    if (waitMs === 0) dispatchNext()
    else streamedActionTimerRef.current = window.setTimeout(dispatchNext, waitMs)
  }, [])

  useEffect(() => {
    if (activity === 'inactive') {
      clearStreamedActionQueue()
      return
    }
    if (activity !== 'active' || !selectedModel || !actionTurnId) return

    if (handledMessageRef.current.id !== actionTurnId) {
      handledMessageRef.current = { id: actionTurnId, markers: new Set() }
      clearStreamedActionQueue()
    }

    const markerEvents = parseLive2DActionMarkers(visibleText, selectedModel.actions)
    let added = false
    markerEvents.forEach((event) => {
      const markerId = `${event.index}:${event.marker}`
      if (handledMessageRef.current.markers.has(markerId)) return
      handledMessageRef.current.markers.add(markerId)
      streamedActionQueueRef.current.push(event.action)
      added = true
    })

    if (added || streamedActionQueueRef.current.length > 0) {
      pumpStreamedActionQueue()
    }
  }, [actionTurnId, activity, clearStreamedActionQueue, pumpStreamedActionQueue, selectedModel, visibleText])

  const chooseModel = useCallback((model: Live2DModelDescriptor) => {
    setSelectedModelId(model.id)
    setSelectedLive2DModelId(model.id)
    completeLive2DOnboarding()
    setModelPickerOpen(false)
  }, [])

  const handleDeleteModel = useCallback(
    async (target: Live2DModelDescriptor) => {
      try {
        await deleteLive2DModel(target.id)
        const remaining = await listLive2DModels()
        setModels(remaining)
        if (target.id === selectedModelId) {
          setSelectedModelId(BUILT_IN_YACHIYO_MODEL.id)
          setSelectedLive2DModelId(BUILT_IN_YACHIYO_MODEL.id)
        }
      } catch (error) {
        const diagnostic = normalizeLive2DError(error, { phase: 'storage', resource: target.name })
        setLive2dImportError(diagnostic)
        setNotice(`${String(t(diagnostic.title))} (${diagnostic.code})`)
      }
    },
    [selectedModelId, t]
  )

  const importModel = async (file: File | null) => {
    if (!file) return
    setLive2dImportError(undefined)
    setNotice(String(t('正在导入 Live2D 模型…')))
    try {
      const imported = await importLive2DModel(file)
      setModels(await listLive2DModels())
      chooseModel(imported)
      setNotice(String(t('模型已导入')))
    } catch (error) {
      const diagnostic = normalizeLive2DError(error, { phase: 'import', resource: file.name })
      setLive2dImportError(diagnostic)
      setNotice(`${String(t(diagnostic.title))} (${diagnostic.code})`)
    }
  }

  const toggleAgent = async (value: string) => {
    if (!sessionId) return
    if (value === 'agent') {
      const config = getAgentSessionConfig(sessionId)
      const agentTask = await ensureAgentTaskForChat(sessionId)
      saveAgentSessionConfig(agentTask.id, { ...config, enabled: true, configured: true })
      setTaskId(agentTask.id)
      setAgentMode(true)
      if (!config.configured) setSettingsOpen(true)
    } else {
      if (taskId) await ensureChatSessionForTask(taskId)
      setAgentMode(false)
    }
  }

  const checkRealtimeConfiguration = async () => {
    try {
      const settings = getRealtimeSettings()
      if (settings.endpoint.trim() && settings.model.trim() && (await getRealtimeApiKey())) return true
    } catch {
      // Invalid or unavailable secure credentials require configuration, never a silent fallback.
    }
    setRealtimeConfigurationOpen(true)
    return false
  }

  const changeConversationMode = async (value: string) => {
    if (value === 'realtime') {
      setRealtimeMode(true)
      if (cameraEnabled) saveRealtimeSettings({ ...getRealtimeSettings(), video: true })
      inputRef.current?.blur()
      setInputFocused(false)
      stopSpeechAndRecognition()
      await checkRealtimeConfiguration()
    } else {
      await realtime.stop()
      setRealtimeMode(false)
      await toggleAgent(value)
    }
  }

  const toggleRealtimeCall = async () => {
    if (realtime.state !== 'disconnected') {
      await realtime.stop()
      return
    }
    if (!sessionId || !(await checkRealtimeConfiguration())) return
    if (generating) {
      setNotice(String(t('请先停止当前回复，再开始通话')))
      return
    }
    setNotice(undefined)
    try {
      await applyLive2DPromptToSession(sessionId, selectedModel.actions)
      await realtime.start()
    } catch {
      setNotice(String(t('实时通话连接失败')))
    }
  }

  const toggleRealtimeCamera = () => {
    if (!cameraEnabled) saveRealtimeSettings({ ...getRealtimeSettings(), video: true })
    setCameraEnabled(!cameraEnabled)
  }

  const selectConversationModel = async (provider: string, modelId: string) => {
    try {
      await updateInteractiveModelSelection({
        mode: agentMode ? 'agent' : 'chat',
        sessionId,
        taskId,
        chatSettings: session?.settings,
        taskSettings: task?.settings,
        provider,
        modelId,
      })
      const selectedInfo = providers
        .find((item) => item.id === provider)
        ?.models?.find((item) => item.modelId === modelId)
      if (agentMode && !selectedInfo?.capabilities?.includes('tool_use')) {
        setNotice(String(t('该模型仅支持聊天，当前不会调用 Agent 工具。')))
      }
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(t('模型切换失败')))
    }
  }

  const updateReasoningStrength = async (reasoningStrength: ReasoningStrength) => {
    if (agentMode && taskId) {
      await updateTaskSession(taskId, { settings: { ...(task?.settings || {}), reasoningStrength } })
    } else if (sessionId) {
      await updateSession(sessionId, { settings: { ...(session?.settings || {}), reasoningStrength } })
    }
  }

  const submit = async (value = input) => {
    const text = value.trim()
    if (!text || !sessionId || !selectedModel || submitting) return
    // Blur immediately on submit so lowPower (15fps) never stays stuck during AI reply & lip-sync.
    inputRef.current?.blur()
    setInputFocused(false)
    setSubmitting(true)
    setInput('')
    try {
      await applyLive2DPromptToSession(sessionId, selectedModel.actions)
      if (realtime.state === 'connected') {
        await realtime.sendText(text)
      } else if (agentMode) {
        const agentTask = taskId ? task : await ensureAgentTaskForChat(sessionId)
        const targetTaskId = agentTask?.id || taskId
        if (!targetTaskId) throw new Error(String(t('Agent 会话初始化失败')))
        setTaskId(targetTaskId)
        if (cameraActive && captureCameraRef.current) {
          registerCameraCaptureProvider(targetTaskId, captureCameraRef.current)
        }
        await submitTaskMessage(targetTaskId, text)
      } else {
        await submitNewUserMessage(sessionId, {
          newUserMsg: createMessage('user', text),
          needGenerating: true,
        })
      }
    } catch {
      setInput(text)
      setNotice(String(t('消息发送失败，请检查模型设置后重试')))
    } finally {
      setSubmitting(false)
    }
  }
  submitVoiceRef.current = submit

  const triggerQuickAction = useCallback(
    (action: Live2DAction) => {
      if (action.kind === 'expression') {
        if (activeExpressionToken === action.token) {
          setActiveExpressionToken(undefined)
          void stageRef.current?.resetExpression({ allowPreview: true }).catch(() => undefined)
          return
        }
        setActiveExpressionToken(action.token)
      }
      void stageRef.current?.perform(action, { allowPreview: true }).catch(() => undefined)
    },
    [activeExpressionToken]
  )

  const handleTapReaction = useCallback((reaction: Live2DTapReaction) => {
    if (reaction.action?.kind === 'expression') {
      setActiveExpressionToken(reaction.action.token)
    }
  }, [])

  const handleExpressionReset = useCallback(() => {
    setActiveExpressionToken(undefined)
  }, [])

  const copyBubbleText = useCallback(async () => {
    if (!bubbleText) return
    try {
      await navigator.clipboard.writeText(bubbleText)
      setBubbleCopied(true)
      if (bubbleCopyTimerRef.current !== undefined) window.clearTimeout(bubbleCopyTimerRef.current)
      bubbleCopyTimerRef.current = window.setTimeout(() => setBubbleCopied(false), 1600)
    } catch {
      setBubbleCopied(false)
    }
  }, [bubbleText])

  const formatActionLabel = useCallback(
    (action: Live2DAction) => {
      const labelKey = typeof getLive2DActionLabelKey === 'function' ? getLive2DActionLabelKey(action) : action.token
      return String(t(labelKey))
    },
    [t]
  )

  const isLandscapeStage = shellLayout !== 'portrait'
  const activeFramingPreset = live2dMoveMode
    ? matchLive2DFramingPreset(live2dDraftTransform, { landscape: isLandscapeStage })
    : undefined

  const startLive2DMoveMode = () => {
    resetTransformRequested.current = false
    orientationDraftsRef.current = {}
    const snapshot = stageRef.current?.getTransform() ?? live2dTransformRef.current
    live2dTransformSnapshotRef.current = snapshot
    setLive2dDraftTransform(snapshot)
    setLive2dMoveMode(true)
  }

  const cancelLive2DMoveMode = useCallback(() => {
    orientationDraftsRef.current = {}
    const snapshot = live2dTransformSnapshotRef.current ?? live2dTransformRef.current
    stageRef.current?.setTransform(snapshot)
    setLive2dTransform(snapshot)
    setLive2dDraftTransform(snapshot)
    setLive2dMoveMode(false)
  }, [])

  useEffect(() => {
    if (
      !live2dMoveMode ||
      activity !== 'active' ||
      settingsOpen ||
      modelPickerOpen ||
      historyOpen ||
      realtimeConfigurationOpen
    ) {
      return
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      cancelLive2DMoveMode()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    activity,
    cancelLive2DMoveMode,
    historyOpen,
    live2dMoveMode,
    modelPickerOpen,
    realtimeConfigurationOpen,
    settingsOpen,
  ])

  const applyFramingPreset = (preset: Live2DFramingPresetId) => {
    const target = getLive2DFramingPreset(preset, { landscape: isLandscapeStage })
    resetTransformRequested.current = false
    stageRef.current?.setTransform(target, { animate: true })
    setLive2dDraftTransform(target)
  }

  const saveLive2DMoveMode = () => {
    const current = stageRef.current?.getTransform() ?? live2dDraftTransform
    const otherOrientation: Live2DOrientation = stageOrientation === 'portrait' ? 'landscape' : 'portrait'
    const otherDraft = orientationDraftsRef.current[otherOrientation]
    if (otherDraft) {
      saveLive2DTransform(selectedModelId, otherDraft, otherOrientation)
    }
    orientationDraftsRef.current = {}
    if (
      resetTransformRequested.current &&
      current.scale === defaultFrame.scale &&
      current.offsetX === defaultFrame.offsetX &&
      current.offsetY === defaultFrame.offsetY
    ) {
      clearLive2DTransform(selectedModelId, stageOrientation)
      setLive2dTransform(defaultFrame)
      setLive2dDraftTransform(defaultFrame)
    } else {
      const saved = saveLive2DTransform(selectedModelId, current, stageOrientation)
      setLive2dTransform(saved)
      setLive2dDraftTransform(saved)
    }
    setLive2dMoveMode(false)
  }

  const resetLive2DMoveMode = () => {
    resetTransformRequested.current = true
    stageRef.current?.setTransform(defaultFrame, { animate: true })
    setLive2dDraftTransform(defaultFrame)
  }

  const headerSubtitle =
    realtime.state === 'connected'
      ? t('实时通话中')
      : stageSpeaking
        ? t('正在说话')
        : generating
          ? t('正在思考')
          : t('切换形象')

  const interactiveChrome = (
    <AndroidInteractiveChrome>
      {!historyDock && (
        <ActionIcon
          className="yachiyo-interactive-chrome-icon"
          data-glass="chrome"
          size={44}
          variant="subtle"
          aria-label={String(t('会话记录'))}
          title={t('会话记录')}
          onClick={() => {
            triggerHaptic('selection')
            setHistoryOpen(true)
          }}
        >
          <IconHistory size={20} />
        </ActionIcon>
      )}
      <button
        type="button"
        className="yachiyo-interactive-title"
        data-glass="chrome"
        data-live={stageSpeaking || realtime.state === 'connected' ? 'true' : 'false'}
        onClick={() => {
          triggerHaptic('selection')
          setModelPickerOpen(true)
        }}
        aria-label={String(t('切换形象'))}
      >
        <strong>
          <span className="yachiyo-interactive-title-name">{selectedModel?.name || t('交互式对话')}</span>
          <IconChevronDown size={14} aria-hidden="true" />
        </strong>
        <span className="yachiyo-interactive-title-sub">
          <i className="yachiyo-interactive-title-dot" aria-hidden="true" />
          {headerSubtitle}
        </span>
      </button>
      <ActionIcon
        className="yachiyo-interactive-chrome-icon"
        data-glass="chrome"
        size={44}
        variant="subtle"
        aria-label={String(t('交互设置'))}
        title={t('交互设置')}
        onClick={() => {
          triggerHaptic('selection')
          setSettingsOpen(true)
        }}
      >
        <IconSettings size={20} />
      </ActionIcon>
    </AndroidInteractiveChrome>
  )

  if (!selectedModel) {
    return (
      <main className="yachiyo-interactive-page" data-activity={activity}>
        {interactiveChrome}
        <div className="yachiyo-interactive-loading">
          <Loader color="chatbox-brand" />
        </div>
      </main>
    )
  }

  const springTransition = resolveMobileTransition(SPRING_SNAPPY, reducedMotion)
  const sheetTransition = resolveMobileTransition(SPRING_SHEET, reducedMotion)

  return (
    <main ref={pageRef} className="yachiyo-interactive-page" data-activity={activity}>
      {interactiveChrome}

      <section ref={sceneRef} className="yachiyo-interactive-scene">
        <div
          className="yachiyo-interactive-backdrop"
          style={background ? { backgroundImage: `url(${background})` } : undefined}
        />
        <Suspense
          fallback={<div className="yachiyo-live2d-stage" data-ready="false" data-error="false" aria-hidden="true" />}
        >
          <LazyLive2DStage
            ref={stageRef}
            model={selectedModel}
            speaking={stageSpeaking}
            mood={stageMood}
            activeExpressionToken={activeExpressionToken}
            muted={muted}
            lowPower={inputFocused && !stageSpeaking}
            quality={renderQuality}
            onReady={() => {
              if (latestAudioLevelRef.current !== undefined) {
                stageRef.current?.setAudioLevel?.(latestAudioLevelRef.current)
              }
            }}
            onRenderInfo={setRenderInfo}
            onTransformChange={setLive2dDraftTransform}
            onLiveScaleChange={handleLiveScaleChange}
            onTapReaction={handleTapReaction}
            onExpressionReset={handleExpressionReset}
            onFallbackToBuiltIn={() => chooseModel(BUILT_IN_YACHIYO_MODEL)}
            activity={activity === 'active' && (settingsOpen || modelPickerOpen) ? 'preview' : activity}
            transform={live2dTransform}
            editMode={live2dMoveMode}
          />
        </Suspense>

        <InteractiveCameraPiP
          active={cameraActive}
          activityRef={activityRef}
          sceneRef={sceneRef}
          topInset={stageMetrics.topInset}
          bottomInset={stageMetrics.bottomInset}
          sessionId={sessionId}
          taskId={taskId}
          onCaptureProviderChange={handleCameraProviderChange}
          onClose={handleCloseCamera}
          onError={setNotice}
        />

        <InteractiveStageOverlays
          live2dMoveMode={live2dMoveMode}
          live2dDraftTransform={live2dDraftTransform}
          scalePillRef={scalePillRef}
          activeFramingPreset={activeFramingPreset}
          onApplyFramingPreset={applyFramingPreset}
          onCancelMoveMode={cancelLive2DMoveMode}
          onResetMoveMode={resetLive2DMoveMode}
          onSaveMoveMode={saveLive2DMoveMode}
          bubbleText={bubbleText}
          bubbleVisible={bubbleVisible}
          bubblePinned={bubblePinned}
          bubbleCopied={bubbleCopied}
          generating={generating}
          stageSpeaking={stageSpeaking}
          ttsSpeaking={ttsSpeaking}
          realtimeConnected={realtime.state !== 'disconnected'}
          onToggleBubble={() => {
            const next = !bubbleVisible
            setBubbleVisible(next)
            setBubblePinned(next)
          }}
          onCopyBubble={() => void copyBubbleText()}
          onReplayBubble={replayBubbleSpeech}
          onTogglePinBubble={() => {
            const nextPinned = !bubblePinned
            setBubblePinned(nextPinned)
            if (nextPinned) setBubbleVisible(true)
          }}
          voiceTranscript={voiceTranscript}
          notice={notice}
          onDismissNotice={() => setNotice(undefined)}
          reducedMotion={reducedMotion}
          springTransition={springTransition}
          sheetTransition={sheetTransition}
        />
      </section>

      <footer
        ref={controlsRef}
        className="yachiyo-interactive-controls"
        data-glass="chrome"
        data-yachiyo-tab-swipe="block"
        data-hidden={live2dMoveMode ? 'true' : 'false'}
        style={live2dMoveMode ? { display: 'none' } : undefined}
        aria-hidden={live2dMoveMode || undefined}
      >
        <div className="yachiyo-interactive-composer-toolbar">
          <LayoutGroup id={LAYOUT_GROUPS.interactiveModes}>
            <div className="yachiyo-interactive-mode-control" role="group" aria-label={String(t('对话模式'))}>
              {CONVERSATION_MODES.map((item) => {
                const active = activeConversationMode === item.value
                return (
                  <button
                    key={item.value}
                    type="button"
                    className="yachiyo-interactive-mode-option"
                    data-active={active ? 'true' : 'false'}
                    aria-pressed={active}
                    onClick={() => {
                      triggerHaptic('selection')
                      void changeConversationMode(item.value).catch(() => setNotice(String(t('切换模式失败'))))
                    }}
                  >
                    {active && (
                      <motion.span
                        layoutId={reducedMotion ? undefined : LAYOUT_IDS.interactiveModePill}
                        className="yachiyo-interactive-mode-pill"
                        transition={springTransition}
                        aria-hidden="true"
                      />
                    )}
                    <span className="yachiyo-interactive-mode-label">{t(item.label)}</span>
                  </button>
                )
              })}
            </div>
          </LayoutGroup>

          {realtimeMode ? (
            <button
              type="button"
              className="yachiyo-interactive-model-shortcut"
              onClick={() => void navigate({ to: '/settings/realtime' })}
              aria-label={String(t('配置实时通话 API'))}
            >
              <span>{getRealtimeSettings().model}</span>
              <IconChevronRight size={14} aria-hidden="true" />
            </button>
          ) : (
            <ModelSelector
              onSelect={(provider, modelId) => void selectConversationModel(String(provider), modelId)}
              selectedProviderId={conversationModel?.provider}
              selectedModelId={conversationModel?.modelId}
              modelFilter={(model, providerId) =>
                !agentMode ||
                providerId === ModelProviderEnum.Yachiyo ||
                providerId === ModelProviderEnum.Local ||
                Boolean(model.capabilities?.includes('tool_use'))
              }
              position="top-end"
              transitionProps={{ transition: 'fade-up', duration: 180 }}
            >
              <button
                type="button"
                className="yachiyo-interactive-model-shortcut"
                aria-label={String(t('切换模型：{{model}}', { model: conversationModelName }))}
              >
                <span>{conversationModelName}</span>
                <IconChevronDown size={14} aria-hidden="true" />
              </button>
            </ModelSelector>
          )}
        </div>

        {realtimeMode ? (
          <RealtimeVoiceControls
            state={realtime.state}
            speaking={realtime.speaking}
            microphoneMuted={microphoneMuted}
            cameraEnabled={cameraEnabled}
            muted={muted}
            level={(realtime as { inputLevel?: number }).inputLevel}
            subscribeLevel={realtime.subscribeInputLevel}
            onCall={() => void toggleRealtimeCall()}
            onMicrophone={() => setMicrophoneMuted(!microphoneMuted)}
            onCamera={toggleRealtimeCamera}
            onMute={() => setMuted(!muted)}
          />
        ) : (
          <div className="yachiyo-interactive-composer-row">
            <button
              type="button"
              className="yachiyo-interactive-round-button yachiyo-interactive-mic"
              aria-label={String(t(recording ? '松开发送' : '按住说话'))}
              data-yachiyo-bounce="block"
              data-yachiyo-tab-swipe="block"
              data-recording={recording ? 'true' : 'false'}
              onPointerDown={(event) => {
                triggerHaptic('impact-light')
                handleMicPointerDown(event)
              }}
              onPointerUp={(event) => {
                triggerHaptic('selection')
                handleMicPointerUp(event)
              }}
              onPointerCancel={handleMicPointerCancel}
              onContextMenu={(event) => event.preventDefault()}
            >
              {recording ? <IconPlayerStop size={22} /> : <IconMicrophone size={22} />}
            </button>
            <Textarea
              ref={inputRef}
              className="yachiyo-interactive-keyboard-input"
              data-yachiyo-tab-swipe="block"
              value={input}
              onChange={(event) => setInput(event.currentTarget.value)}
              onFocus={() => setInputFocused(true)}
              onBlur={() => setInputFocused(false)}
              placeholder={String(
                recording ? t('松开发送') : generating ? t('正在回复…') : t('按住说话，或输入消息')
              )}
              autosize
              minRows={1}
              maxRows={4}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  void submit()
                }
              }}
            />
            <button
              type="button"
              className="yachiyo-interactive-round-button yachiyo-interactive-send"
              aria-label={String(t(generating ? '停止生成' : '发送消息'))}
              disabled={!generating && (!input.trim() || submitting)}
              onClick={() => {
                triggerHaptic('impact-light')
                if (generating) {
                  if (agentMode) void cancelTaskGeneration(taskId)
                  else latestAssistant?.cancel?.()
                } else {
                  void submit()
                }
              }}
            >
              {generating ? <IconPlayerStop size={19} /> : <IconArrowUp size={22} />}
            </button>
          </div>
        )}
      </footer>

      <InteractiveSettingsSheet
        opened={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        realtimeConfigurationOpen={realtimeConfigurationOpen}
        onCloseRealtimeConfiguration={() => setRealtimeConfigurationOpen(false)}
        onNavigateRealtimeSettings={() => void navigate({ to: '/settings/realtime' })}
        realtimeMode={realtimeMode}
        agentMode={agentMode}
        sessionId={sessionId}
        taskId={taskId}
        conversationModel={conversationModel}
        conversationModelName={conversationModelName}
        onSelectConversationModel={(provider, modelId) => void selectConversationModel(provider, modelId)}
        reasoningSettings={agentMode ? task?.settings : session?.settings}
        onUpdateReasoningStrength={(value) => void updateReasoningStrength(value)}
        vadThreshold={vadThreshold}
        onChangeVadThreshold={setVadThreshold}
        realtimeInputLevel={(realtime as { inputLevel?: number }).inputLevel}
        subscribeInputLevel={realtime.subscribeInputLevel}
        realtimeConnected={realtime.state !== 'disconnected'}
        muted={muted}
        onToggleMuted={() => setMuted(!muted)}
        cameraEnabled={cameraEnabled}
        onToggleCamera={() => {
          if (realtimeMode) toggleRealtimeCamera()
          else setCameraEnabled(!cameraEnabled)
        }}
        onStartMoveMode={startLive2DMoveMode}
        onOpenModelPicker={() => setModelPickerOpen(true)}
        modelExpressions={modelExpressions}
        modelMotions={modelMotions}
        activeExpressionToken={activeExpressionToken}
        onTriggerQuickAction={triggerQuickAction}
        formatActionLabel={formatActionLabel}
        springTransition={springTransition}
      />

      {(historyOpen || historyDock) && (
        <AndroidConversationHistory
          opened={historyOpen || Boolean(historyDock)}
          dock={historyDock}
          mode={agentMode ? 'agent' : 'chat'}
          currentId={sessionId}
          onClose={() => setHistoryOpen(false)}
          onSelectSession={onSessionChange}
        />
      )}

      <Live2DModelPickerSheet
        opened={modelPickerOpen}
        onClose={() => setModelPickerOpen(false)}
        models={models}
        selectedModelId={selectedModel.id}
        renderQuality={renderQuality}
        onChangeRenderQuality={setRenderQuality}
        renderInfo={renderInfo}
        importError={live2dImportError}
        background={background}
        onChooseModel={chooseModel}
        onDeleteModel={handleDeleteModel}
        onImportModel={importModel}
        onAdoptBackground={(url) => adoptBackgroundUrl(url)}
        onNotice={setNotice}
      />
    </main>
  )
}

export function AndroidInteractive(props: AndroidInteractiveProps) {
  return (
    <InteractiveErrorBoundary resetKey={props.sessionId}>
      <AndroidInteractiveContent {...props} />
    </InteractiveErrorBoundary>
  )
}
