import {
  ActionIcon,
  Button,
  FileButton,
  Loader,
  Text,
  Textarea,
  UnstyledButton,
} from '@mantine/core'
import { createMessage, ModelProviderEnum, type ReasoningStrength } from '@shared/types'
import { getMessageText } from '@shared/utils/message'
import {
  IconAlertTriangle,
  IconArrowUp,
  IconArrowsMove,
  IconBrain,
  IconCamera,
  IconCameraRotate,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconChevronUp,
  IconCopy,
  IconCpu,
  IconHistory,
  IconMicrophone,
  IconMoodSmile,
  IconPin,
  IconPinFilled,
  IconPlayerPlay,
  IconPlayerStop,
  IconRefresh,
  IconSettings,
  IconUpload,
  IconVolume,
  IconVolumeOff,
  IconX,
} from '@tabler/icons-react'
import { useNavigate } from '@tanstack/react-router'
import { AnimatePresence, LayoutGroup, motion, useReducedMotion } from 'framer-motion'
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
import { AdaptiveSelect } from '@/components/AdaptiveSelect'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import ProviderImageIcon from '@/components/icons/ProviderImageIcon'
import ModelSelector from '@/components/ModelSelector'
import { ReasoningStrengthControl } from '@/components/ReasoningStrengthControl'
import { useProviders } from '@/hooks/useProviders'
import { getAgentSessionConfig, saveAgentSessionConfig } from '@/mobile/agent-session-config'
import { waitForCameraFrame } from '@/mobile/camera-frame'
import { registerCameraCaptureProvider, unregisterCameraCaptureProvider } from '@/mobile/camera-tool'
import { ensureAgentTaskForChat, ensureChatSessionForTask } from '@/mobile/conversation-bridge'
import { applyLive2DPromptToSession } from '@/mobile/interactive-conversation'
import { resolveInteractiveModelSelection, updateInteractiveModelSelection } from '@/mobile/interactive-model-selection'
import { type Live2DUserError, normalizeLive2DError } from '@/mobile/live2d-errors'
import {
  acquireInteractiveBackground,
  BUILT_IN_YACHIYO_MODEL,
  clearInteractiveBackground,
  completeLive2DOnboarding,
  deleteLive2DModel,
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
  saveInteractiveBackground,
  setSelectedLive2DModelId,
  subscribeInteractiveBackgroundChanges,
} from '@/mobile/live2d-models'
import { getLive2DRenderQuality, type Live2DRenderQuality, setLive2DRenderQuality } from '@/mobile/live2d-performance'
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
import {
  getSpeechRecognitionErrorMessage,
  recognizeAndroidSpeech,
  speakText,
  stopAndroidSpeechRecognition,
  stopSpeaking,
} from '@/mobile/speech-runtime'
import { updateSession, useSession } from '@/stores/chatStore'
import { lastUsedModelStore } from '@/stores/lastUsedModelStore'
import { submitNewUserMessage } from '@/stores/session/messages'
import { createEmpty } from '@/stores/sessionActions'
import { useSettingsStore } from '@/stores/settingsStore'
import { cancelTaskGeneration, submitTaskMessage } from '@/stores/taskSessionActions'
import { updateTaskSession, useTaskSessionRecord } from '@/stores/taskSessionStore'
import { AgentWorkspaceSelector } from './AgentConfigurationPanel'
import { AndroidConversationHistory } from './AndroidConversationHistory'
import { AndroidInteractiveChrome } from './AndroidSharedChrome'
import { useAndroidShellLayout } from './android-landscape-layout'
import { useAndroidRetainedState } from './android-retained-state'
import type { AndroidTabPageActivity } from './android-tab-page-activity'
import { CharacterSelector } from './CharacterSelector'
import { Live2DErrorPanel } from './Live2DErrorPanel'
import type { Live2DCompanionMood, Live2DStageHandle, Live2DTapReaction } from './Live2DStage'

const LazyLive2DStage = lazy(() => import('./Live2DStage').then((module) => ({ default: module.Live2DStage })))
import {
  LAYOUT_GROUPS,
  LAYOUT_IDS,
  resolveMobileTransition,
  SPRING_SHEET,
  SPRING_SNAPPY,
} from './mobile-motion'
import { RealtimeVadControl, RealtimeVoiceControls } from './RealtimeVoiceControls'
import { useInteractiveRealtime } from './useInteractiveRealtime'
import './interactive-layout.css'

// Frame the built-in full-body artwork from the waist up on a short landscape stage.
const LANDSCAPE_YACHIYO_FRAME: Live2DTransform = { offsetX: 0, offsetY: 0.34, scale: 1.9 }
const MIN_STAGE_HEIGHT_PX = 180

const CONVERSATION_MODES = [
  { label: '聊天', value: 'chat' },
  { label: 'Agent', value: 'agent' },
  { label: '实时', value: 'realtime' },
] as const

const FRAMING_PRESETS = [
  { id: 'full', label: '全身' },
  { id: 'half', label: '半身' },
  { id: 'closeup', label: '特写' },
] as const

function safeSetPointerCapture(target: Element, pointerId: number): void {
  try {
    target.setPointerCapture?.(pointerId)
  } catch {
    // Synthetic or already-cancelled pointer events can reject capture in Android WebView.
  }
}

function safeReleasePointerCapture(target: Element, pointerId: number): void {
  try {
    if (target.hasPointerCapture?.(pointerId)) {
      target.releasePointerCapture?.(pointerId)
    }
  } catch {
    // Safe no-op when pointer capture was already lost.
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
      return (
        <InteractiveErrorFallback
          error={this.state.error}
          onRetry={() => this.setState({ error: null })}
        />
      )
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

  // The bundled model never depends on IndexedDB or imported ZIPs being readable.
  const [models, setModels] = useState<Live2DModelDescriptor[]>([BUILT_IN_YACHIYO_MODEL])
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
  const [ttsSpeaking, setTtsSpeaking] = useState(false)
  const [bubbleVisible, setBubbleVisible] = useState(false)
  const [bubblePinned, setBubblePinned] = useState(false)
  const [bubbleCopied, setBubbleCopied] = useState(false)
  const [actionTrayOpen, setActionTrayOpen] = useState(false)
  const [activeExpressionToken, setActiveExpressionToken] = useState<string>()
  const [deleteModelTarget, setDeleteModelTarget] = useState<Live2DModelDescriptor | null>(null)
  const [input, setInput] = useAndroidRetainedState(`interactive:${retainedSessionKey}:composer-draft`, '')
  const [agentMode, setAgentMode] = useAndroidRetainedState('interactive:agent-mode', false)
  const [taskId, setTaskId] = useAndroidRetainedState<string | undefined>(
    `interactive:${retainedSessionKey}:agent-task`,
    undefined
  )
  const [submitting, setSubmitting] = useState(false)
  const [recording, setRecording] = useState(false)
  const [voiceTranscript, setVoiceTranscript] = useState('')
  const [notice, setNotice] = useState<string>()
  const [live2dImportError, setLive2dImportError] = useState<Live2DUserError>()
  const [cameraEnabled, setCameraEnabled] = useState(false)
  const [cameraFacing, setCameraFacing] = useState<'user' | 'environment'>('user')
  const [cameraPosition, setCameraPosition] = useState({ x: 0, y: 0 })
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
  const controlsRef = useRef<HTMLElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const live2dTransformSnapshotRef = useRef<Live2DTransform>()
  const videoRef = useRef<HTMLVideoElement>(null)
  const cameraStreamRef = useRef<MediaStream>()
  const backgroundReleaseRef = useRef<() => void>(() => undefined)
  const cameraDragRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    originX: number
    originY: number
    moved: boolean
  }>()
  const suppressCameraClickRef = useRef(false)
  const activityRef = useRef(activity)
  const wasEverActiveRef = useRef(activity === 'active')
  const sessionIdRef = useRef(sessionId)
  const onSessionChangeRef = useRef(onSessionChange)
  const sessionCreationGenerationRef = useRef(0)
  const sessionCreationRef = useRef<Promise<{ id: string }>>()
  const spokenRef = useRef<{ id?: string; length: number }>({ length: 0 })
  const speechQueueRef = useRef<Promise<void>>(Promise.resolve())
  const speechGenerationRef = useRef(0)
  const voiceRecognitionAttemptRef = useRef(0)
  const interactiveRecognitionActiveRef = useRef(false)
  const handledMessageRef = useRef<{ id?: string; markers: Set<string> }>({ markers: new Set() })

  const { session } = useSession(sessionId || null)
  const { data: task } = useTaskSessionRecord(taskId || null)
  const { providers } = useProviders()
  const defaultChatModel = useSettingsStore((state) => state.defaultChatModel)
  const cameraActive = cameraEnabled && activity !== 'inactive'

  const pushStageAudioLevel = useCallback((level: number | undefined) => {
    latestAudioLevelRef.current = level
    stageRef.current?.setAudioLevel?.(level)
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

  activityRef.current = activity
  if (activity === 'active') wasEverActiveRef.current = true
  sessionIdRef.current = sessionId
  onSessionChangeRef.current = onSessionChange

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
    if (activity === 'inactive') return
    const page = pageRef.current
    const controls = controlsRef.current
    if (!page || !controls || typeof ResizeObserver === 'undefined') return

    let disposed = false
    let observedHeader: Element | null = null
    let rafId = 0

    const measure = () => {
      const header = observedHeader || document.querySelector('.yachiyo-interactive-header')
      const bounds = page.getBoundingClientRect()
      if (!(bounds.width > 0) || !(bounds.height > 0)) return
      let top = header ? Math.max(0, header.getBoundingClientRect().bottom - bounds.top) + 12 : 76
      let bottom = Math.max(0, bounds.bottom - controls.getBoundingClientRect().top) + 12
      const minStageHeight = Math.min(MIN_STAGE_HEIGHT_PX, Math.floor(bounds.height * 0.45))
      const maxInsetTotal = Math.max(0, bounds.height - minStageHeight)
      if (top + bottom > maxInsetTotal) {
        bottom = Math.max(0, maxInsetTotal - top)
        if (top > maxInsetTotal) {
          top = maxInsetTotal
          bottom = 0
        }
      }
      page.style.setProperty('--interactive-stage-top', `${Math.round(top)}px`)
      page.style.setProperty('--interactive-stage-bottom', `${Math.round(bottom)}px`)
    }

    const observer = new ResizeObserver(measure)
    observer.observe(page)
    observer.observe(controls)

    let mutationObserver: MutationObserver | undefined
    const attachHeaderIfMounted = (): boolean => {
      if (disposed || observedHeader) return Boolean(observedHeader)
      const header = document.querySelector('.yachiyo-interactive-header')
      if (!header) return false
      observedHeader = header
      observer.observe(header)
      mutationObserver?.disconnect()
      mutationObserver = undefined
      measure()
      return true
    }

    if (!attachHeaderIfMounted()) {
      measure()
      if (typeof MutationObserver !== 'undefined') {
        const portalHost = document.querySelector('.yachiyo-shared-interactive-chrome-host') || document.body
        mutationObserver = new MutationObserver(() => {
          attachHeaderIfMounted()
        })
        mutationObserver.observe(portalHost, { childList: true, subtree: true })
      }
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(() => {
          attachHeaderIfMounted()
        })
      }
    }

    return () => {
      disposed = true
      if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
      mutationObserver?.disconnect()
      observer.disconnect()
    }
  }, [activity])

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
    const nextTransform = loadLive2DTransform(selectedModelId, defaultFrame, stageOrientation)
    setLive2dMoveMode(false)
    setActionTrayOpen(false)
    setActiveExpressionToken(undefined)
    setLive2dTransform(nextTransform)
    setLive2dDraftTransform(nextTransform)
  }, [defaultFrame, selectedModelId, stageOrientation])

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
  const hasQuickActions = modelExpressions.length > 0 || modelMotions.length > 0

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
  const latestText = latestAssistant ? getMessageText(latestAssistant) : ''
  const visibleText = realtime.state !== 'disconnected' ? realtime.text : latestText
  const bubbleText = selectedModel ? hideValidLive2DMarkers(visibleText, selectedModel.actions).trim() : visibleText
  const generating = Boolean(latestAssistant?.generating)
  const stageSpeaking = realtime.state !== 'disconnected' ? realtime.speaking : ttsSpeaking
  const stageMood: Live2DCompanionMood = stageSpeaking
    ? 'speaking'
    : generating || submitting
      ? 'thinking'
      : recording || (realtime.state === 'connected' && !microphoneMuted)
        ? 'listening'
        : 'idle'

  const activeConversationMode = realtimeMode ? 'realtime' : agentMode ? 'agent' : 'chat'

  // Forward optional static outputLevel (e.g. test mocks) without introducing root re-renders in production.
  const realtimeCompatOutputLevel = (realtime as { outputLevel?: number }).outputLevel
  useEffect(() => {
    if (realtime.state !== 'disconnected' && typeof realtimeCompatOutputLevel === 'number') {
      pushStageAudioLevel(muted ? 0 : realtimeCompatOutputLevel)
    }
  }, [muted, pushStageAudioLevel, realtime.state, realtimeCompatOutputLevel])

  useEffect(() => {
    if (!latestAssistant || latestAssistant.id.startsWith('rt-')) {
      return
    }
    const visible = selectedModel ? hideValidLive2DMarkers(latestText, selectedModel.actions) : latestText
    // Sync spoken cursor while muted or in Realtime so unmuting/hanging up never replays stale history messages.
    if (muted || realtime.state !== 'disconnected') {
      if (!generating) {
        spokenRef.current = { id: latestAssistant.id, length: visible.length }
      }
      return
    }
    if (activity !== 'active') {
      return
    }
    if (spokenRef.current.id !== latestAssistant.id) {
      spokenRef.current = { id: latestAssistant.id, length: 0 }
      speechGenerationRef.current += 1
      setTtsSpeaking(false)
      pushStageAudioLevel(undefined)
      speechQueueRef.current = stopSpeaking().catch(() => undefined)
    }
    const pending = visible.slice(spokenRef.current.length)
    let consumed = 0
    const queueSpeech = (segment: string) => {
      const generation = speechGenerationRef.current
      speechQueueRef.current = speechQueueRef.current
        .then(async () => {
          if (generation !== speechGenerationRef.current || muted || activityRef.current !== 'active') return
          await speakText(segment, {
            onStart: () => {
              if (generation === speechGenerationRef.current) setTtsSpeaking(true)
            },
            onAudioLevel: (level) => {
              if (generation === speechGenerationRef.current) pushStageAudioLevel(level)
            },
            onEnd: () => {
              if (generation === speechGenerationRef.current) {
                setTtsSpeaking(false)
                pushStageAudioLevel(undefined)
              }
            },
          })
        })
        .catch(() => {
          if (generation === speechGenerationRef.current) {
            setTtsSpeaking(false)
            pushStageAudioLevel(undefined)
          }
        })
    }
    for (const match of pending.matchAll(/[^.!?\n\u3002\uff01\uff1f]+[.!?\n\u3002\uff01\uff1f]+/g)) {
      const segment = match[0].trim()
      consumed = (match.index || 0) + match[0].length
      if (segment) queueSpeech(segment)
    }
    spokenRef.current.length += consumed
    if (!generating && visible.length > spokenRef.current.length) {
      const tail = visible.slice(spokenRef.current.length).trim()
      spokenRef.current.length = visible.length
      if (tail) queueSpeech(tail)
    }
  }, [activity, generating, latestAssistant, latestText, muted, pushStageAudioLevel, selectedModel, realtime.state])

  useEffect(() => {
    if (!muted) return
    speechGenerationRef.current += 1
    speechQueueRef.current = Promise.resolve()
    setTtsSpeaking(false)
    pushStageAudioLevel(undefined)
    if (wasEverActiveRef.current) void stopSpeaking()
  }, [muted, pushStageAudioLevel])

  const latestAssistantId = latestAssistant?.id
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

  useEffect(() => {
    if (!voiceTranscript || recording) return
    const timeout = window.setTimeout(() => setVoiceTranscript(''), 3000)
    return () => window.clearTimeout(timeout)
  }, [recording, voiceTranscript])

  useEffect(
    () => () => {
      if (bubbleCopyTimerRef.current !== undefined) window.clearTimeout(bubbleCopyTimerRef.current)
      if (streamedActionTimerRef.current !== undefined) window.clearTimeout(streamedActionTimerRef.current)
      streamedActionQueueRef.current = []
      speechGenerationRef.current += 1
      // Preview-only instances never own TTS and must not interrupt the main stage's active playback.
      if (wasEverActiveRef.current) {
        void stopSpeaking()
      }
      voiceRecognitionAttemptRef.current += 1
      if (interactiveRecognitionActiveRef.current) {
        interactiveRecognitionActiveRef.current = false
        void stopAndroidSpeechRecognition()
      }
    },
    []
  )

  const stopTransientResources = useCallback(() => {
    speechGenerationRef.current += 1
    speechQueueRef.current = Promise.resolve()
    setTtsSpeaking(false)
    pushStageAudioLevel(undefined)
    if (wasEverActiveRef.current) {
      void stopSpeaking()
    }

    voiceRecognitionAttemptRef.current += 1
    if (interactiveRecognitionActiveRef.current) {
      interactiveRecognitionActiveRef.current = false
      setRecording(false)
      setVoiceTranscript('')
      void stopAndroidSpeechRecognition()
    }
    setCameraEnabled(false)
  }, [pushStageAudioLevel])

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

  useEffect(() => {
    const video = videoRef.current
    let disposed = false
    let ownedStream: MediaStream | undefined

    const releaseStream = (stream: MediaStream | undefined) => {
      stream?.getTracks().forEach((track) => track.stop())
      if (cameraStreamRef.current === stream) cameraStreamRef.current = undefined
      if (video && (!stream || video.srcObject === stream)) video.srcObject = null
    }

    if (!cameraActive) {
      releaseStream(cameraStreamRef.current)
      return
    }

    void navigator.mediaDevices
      .getUserMedia({ video: { facingMode: { ideal: cameraFacing }, width: { ideal: 1280 } }, audio: false })
      .then((stream) => {
        ownedStream = stream
        if (disposed) {
          releaseStream(stream)
          return
        }
        releaseStream(cameraStreamRef.current)
        cameraStreamRef.current = stream
        if (video) {
          video.srcObject = stream
          void video.play().catch(() => undefined)
        }
      })
      .catch(() => {
        if (disposed) return
        setCameraEnabled(false)
        setNotice(String(t('无法打开摄像头，请授予相机权限')))
      })
    return () => {
      disposed = true
      releaseStream(ownedStream)
    }
  }, [cameraActive, cameraFacing, t])

  const captureCurrentCamera = useCallback(async () => {
    const video = videoRef.current
    if (!video) throw new Error('camera_disabled')
    await waitForCameraFrame(video)
    const scale = Math.min(1, 1280 / video.videoWidth)
    const width = Math.max(1, Math.round(video.videoWidth * scale))
    const height = Math.max(1, Math.round(video.videoHeight * scale))
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d')
    if (!context) throw new Error('camera_canvas_unavailable')
    context.drawImage(video, 0, 0, width, height)
    const dataUrl = canvas.toDataURL('image/jpeg', 0.86)
    return Promise.resolve({
      data: dataUrl.slice(dataUrl.indexOf(',') + 1),
      mediaType: 'image/jpeg' as const,
      width,
      height,
    })
  }, [])

  useEffect(() => {
    if (!cameraActive) return
    const ids = [sessionId, taskId].filter((id): id is string => Boolean(id))
    ids.forEach((id) => registerCameraCaptureProvider(id, captureCurrentCamera))
    return () => ids.forEach((id) => unregisterCameraCaptureProvider(id, captureCurrentCamera))
  }, [cameraActive, captureCurrentCamera, sessionId, taskId])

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
        // Re-queue at head so actions delayed during preview/modal pause are never lost.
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
    if (waitMs === 0) {
      dispatchNext()
    } else {
      streamedActionTimerRef.current = window.setTimeout(dispatchNext, waitMs)
    }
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

  const chooseModel = (model: Live2DModelDescriptor) => {
    setSelectedModelId(model.id)
    setSelectedLive2DModelId(model.id)
    completeLive2DOnboarding()
    setModelPickerOpen(false)
  }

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
      speechGenerationRef.current += 1
      setTtsSpeaking(false)
      pushStageAudioLevel(undefined)
      if (wasEverActiveRef.current) void stopSpeaking()
      voiceRecognitionAttemptRef.current += 1
      interactiveRecognitionActiveRef.current = false
      setRecording(false)
      setVoiceTranscript('')
      void stopAndroidSpeechRecognition()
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
        if (cameraActive) registerCameraCaptureProvider(targetTaskId, captureCurrentCamera)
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

  const triggerQuickAction = useCallback(
    (action: Live2DAction) => {
      if (action.kind === 'expression') {
        if (activeExpressionToken === action.token) {
          setActiveExpressionToken(undefined)
          void stageRef.current?.resetExpression().catch(() => undefined)
          return
        }
        setActiveExpressionToken(action.token)
      }
      void stageRef.current?.perform(action).catch(() => undefined)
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

  const replayBubbleSpeech = useCallback(() => {
    if (!bubbleText || realtime.state !== 'disconnected') return
    if (ttsSpeaking) {
      speechGenerationRef.current += 1
      speechQueueRef.current = Promise.resolve()
      setTtsSpeaking(false)
      pushStageAudioLevel(undefined)
      void stopSpeaking()
      return
    }
    if (muted) setMuted(false)
    const generation = ++speechGenerationRef.current
    speechQueueRef.current = stopSpeaking()
      .catch(() => undefined)
      .then(async () => {
        if (generation !== speechGenerationRef.current || activityRef.current !== 'active') return
        await speakText(bubbleText, {
          onStart: () => {
            if (generation === speechGenerationRef.current) setTtsSpeaking(true)
          },
          onAudioLevel: (level) => {
            if (generation === speechGenerationRef.current) pushStageAudioLevel(level)
          },
          onEnd: () => {
            if (generation === speechGenerationRef.current) {
              setTtsSpeaking(false)
              pushStageAudioLevel(undefined)
            }
          },
        })
      })
      .catch(() => {
        if (generation === speechGenerationRef.current) {
          setTtsSpeaking(false)
          pushStageAudioLevel(undefined)
        }
      })
  }, [bubbleText, muted, pushStageAudioLevel, realtime.state, ttsSpeaking])

  const formatActionLabel = useCallback(
    (action: Live2DAction) => {
      const labelKey = typeof getLive2DActionLabelKey === 'function' ? getLive2DActionLabelKey(action) : action.token
      return String(t(labelKey))
    },
    [t]
  )

  const live2dTransformRef = useRef(live2dTransform)
  live2dTransformRef.current = live2dTransform
  const isLandscapeStage = shellLayout !== 'portrait'
  const activeFramingPreset = live2dMoveMode
    ? matchLive2DFramingPreset(live2dDraftTransform, { landscape: isLandscapeStage })
    : undefined

  const startLive2DMoveMode = () => {
    resetTransformRequested.current = false
    const snapshot = stageRef.current?.getTransform() ?? live2dTransformRef.current
    live2dTransformSnapshotRef.current = snapshot
    setLive2dDraftTransform(snapshot)
    setActionTrayOpen(false)
    setLive2dMoveMode(true)
  }

  const cancelLive2DMoveMode = useCallback(() => {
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
    setLive2dTransform(defaultFrame)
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
          onClick={() => setHistoryOpen(true)}
        >
          <IconHistory size={20} />
        </ActionIcon>
      )}
      <button
        type="button"
        className="yachiyo-interactive-title"
        data-glass="chrome"
        data-live={stageSpeaking || realtime.state === 'connected' ? 'true' : 'false'}
        onClick={() => setModelPickerOpen(true)}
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
        onClick={() => setSettingsOpen(true)}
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

      <section className="yachiyo-interactive-scene">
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
            onTapReaction={handleTapReaction}
            onExpressionReset={handleExpressionReset}
            onFallbackToBuiltIn={() => chooseModel(BUILT_IN_YACHIYO_MODEL)}
            activity={activity === 'active' && (settingsOpen || modelPickerOpen) ? 'preview' : activity}
            transform={live2dTransform}
            editMode={live2dMoveMode}
          />
        </Suspense>

        {hasQuickActions && !live2dMoveMode && (
          <div
            className="yachiyo-live2d-action-hud"
            data-yachiyo-tab-swipe="block"
            data-open={actionTrayOpen ? 'true' : 'false'}
          >
            <button
              type="button"
              className="yachiyo-live2d-action-toggle"
              data-glass="chrome"
              aria-expanded={actionTrayOpen}
              aria-controls="interactive-live2d-actions"
              aria-label={String(t('表情与动作'))}
              onClick={() => setActionTrayOpen((open) => !open)}
            >
              <IconMoodSmile size={16} aria-hidden="true" />
              <span>{t('表情')}</span>
              {actionTrayOpen ? (
                <IconChevronUp size={14} aria-hidden="true" />
              ) : (
                <IconChevronDown size={14} aria-hidden="true" />
              )}
            </button>
            <AnimatePresence initial={false}>
              {actionTrayOpen && (
                <motion.div
                  id="interactive-live2d-actions"
                  className="yachiyo-live2d-action-tray"
                  data-glass="sheet"
                  role="region"
                  aria-label={String(t('表情与动作'))}
                  initial={reducedMotion ? false : { opacity: 0, y: -8, scale: 0.96 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: -6, scale: 0.96 }}
                  transition={sheetTransition}
                >
                  {modelExpressions.length > 0 && (
                    <div className="yachiyo-live2d-action-group">
                      {modelMotions.length > 0 && (
                        <span className="yachiyo-live2d-action-group-label">{t('表情')}</span>
                      )}
                      <LayoutGroup id="yachiyo-interactive-expressions">
                        <div className="yachiyo-live2d-action-chips">
                          {modelExpressions.map((action) => {
                            const active = activeExpressionToken === action.token
                            return (
                              <button
                                key={`expr-${action.token}`}
                                type="button"
                                className="yachiyo-live2d-action-chip"
                                data-active={active ? 'true' : 'false'}
                                aria-pressed={active}
                                onClick={() => triggerQuickAction(action)}
                              >
                                {active && (
                                  <motion.span
                                    layoutId="interactive-expression-pill"
                                    className="yachiyo-live2d-action-chip-pill"
                                    transition={springTransition}
                                    aria-hidden="true"
                                  />
                                )}
                                <span className="yachiyo-live2d-action-chip-label">{formatActionLabel(action)}</span>
                              </button>
                            )
                          })}
                        </div>
                      </LayoutGroup>
                    </div>
                  )}
                  {modelMotions.length > 0 && (
                    <div className="yachiyo-live2d-action-group">
                      <span className="yachiyo-live2d-action-group-label">{t('动作')}</span>
                      <div className="yachiyo-live2d-action-chips">
                        {modelMotions.map((action) => (
                          <button
                            key={`motion-${action.token}`}
                            type="button"
                            className="yachiyo-live2d-action-chip"
                            data-kind="motion"
                            onClick={() => triggerQuickAction(action)}
                          >
                            <IconPlayerPlay size={12} aria-hidden="true" />
                            <span className="yachiyo-live2d-action-chip-label">{formatActionLabel(action)}</span>
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        )}

        {live2dMoveMode && (
          <div
            className="yachiyo-live2d-move-panel"
            data-glass="chrome"
            role="dialog"
            aria-modal="false"
            aria-label={String(t('Live2D 移动模式'))}
            data-yachiyo-tab-swipe="block"
          >
            <div className="yachiyo-live2d-move-header">
              <div className="yachiyo-live2d-move-copy">
                <Text fw={700}>{t('Live2D 移动模式')}</Text>
                <Text size="xs" c="dimmed">
                  {t('单指拖动模型，双指缩放模型。')}
                </Text>
              </div>
              <span className="yachiyo-live2d-scale-pill" aria-label={String(t('当前缩放比例'))}>
                {formatLive2DScalePercent(live2dDraftTransform.scale)}
              </span>
            </div>
            <LayoutGroup id="yachiyo-live2d-framing-presets">
              <div className="yachiyo-live2d-preset-row" role="group" aria-label={String(t('取景预设'))}>
                {FRAMING_PRESETS.map((preset) => {
                  const active = activeFramingPreset === preset.id
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      className="yachiyo-live2d-preset-pill"
                      data-active={active ? 'true' : 'false'}
                      aria-pressed={active}
                      onClick={() => applyFramingPreset(preset.id)}
                    >
                      {active && (
                        <motion.span
                          layoutId="interactive-framing-pill"
                          className="yachiyo-live2d-preset-indicator"
                          transition={springTransition}
                          aria-hidden="true"
                        />
                      )}
                      <span className="yachiyo-live2d-preset-label">{t(preset.label)}</span>
                    </button>
                  )
                })}
              </div>
            </LayoutGroup>
            <div className="yachiyo-live2d-move-actions">
              <Button variant="subtle" color="gray" onClick={cancelLive2DMoveMode}>
                {t('取消')}
              </Button>
              <Button variant="light" color="gray" leftSection={<IconRefresh size={14} />} onClick={resetLive2DMoveMode}>
                {t('居中重置')}
              </Button>
              <Button className="yachiyo-primary-button" onClick={saveLive2DMoveMode}>
                {t('保存')}
              </Button>
            </div>
          </div>
        )}

        {cameraActive && (
          <div
            className="yachiyo-camera-preview"
            data-yachiyo-tab-swipe="block"
            style={{ transform: `translate(${cameraPosition.x}px, ${cameraPosition.y}px)` }}
            onPointerDown={(event) => {
              if (activityRef.current !== 'active' || event.isPrimary === false || event.button !== 0) return
              suppressCameraClickRef.current = false
              cameraDragRef.current = {
                pointerId: event.pointerId,
                startX: event.clientX,
                startY: event.clientY,
                originX: cameraPosition.x,
                originY: cameraPosition.y,
                moved: false,
              }
              safeSetPointerCapture(event.currentTarget, event.pointerId)
            }}
            onPointerMove={(event) => {
              const drag = cameraDragRef.current
              if (!drag || drag.pointerId !== event.pointerId) return
              const dx = event.clientX - drag.startX
              const dy = event.clientY - drag.startY
              if (!drag.moved && Math.hypot(dx, dy) >= 4) drag.moved = true
              setCameraPosition({ x: drag.originX + dx, y: drag.originY + dy })
            }}
            onPointerUp={(event) => {
              const drag = cameraDragRef.current
              if (!drag || drag.pointerId !== event.pointerId) return
              suppressCameraClickRef.current = drag.moved
              cameraDragRef.current = undefined
              safeReleasePointerCapture(event.currentTarget, event.pointerId)
            }}
            onPointerCancel={(event) => {
              const drag = cameraDragRef.current
              if (!drag || drag.pointerId !== event.pointerId) return
              suppressCameraClickRef.current = drag.moved
              cameraDragRef.current = undefined
            }}
            onLostPointerCapture={(event) => {
              const drag = cameraDragRef.current
              if (!drag || drag.pointerId !== event.pointerId) return
              suppressCameraClickRef.current = drag.moved
              cameraDragRef.current = undefined
            }}
            onClick={() => {
              if (suppressCameraClickRef.current) {
                suppressCameraClickRef.current = false
                return
              }
              setCameraFacing(cameraFacing === 'user' ? 'environment' : 'user')
            }}
          >
            <video ref={videoRef} muted playsInline draggable={false} />
            <button
              type="button"
              className="yachiyo-camera-preview-close"
              aria-label={String(t('关闭摄像头'))}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation()
                setCameraEnabled(false)
              }}
            >
              <IconX size={14} aria-hidden="true" />
            </button>
            <span className="yachiyo-camera-preview-hint" aria-hidden="true">
              <IconCameraRotate size={12} />
            </span>
          </div>
        )}

        {bubbleText && (
          <aside
            className="yachiyo-interactive-response"
            data-glass="chrome"
            data-expanded={bubbleVisible}
            data-pinned={bubblePinned ? 'true' : 'false'}
          >
            <div className="yachiyo-interactive-response-header">
              <button
                type="button"
                className="yachiyo-interactive-response-toggle"
                aria-expanded={bubbleVisible}
                aria-controls="interactive-latest-response"
                onClick={() => {
                  const next = !bubbleVisible
                  setBubbleVisible(next)
                  setBubblePinned(next)
                }}
              >
                <span
                  className="yachiyo-interactive-response-status"
                  data-active={generating || stageSpeaking ? 'true' : 'false'}
                  aria-hidden="true"
                />
                <span>{generating ? t('正在回复…') : t('最新回复')}</span>
                {bubbleVisible ? (
                  <IconChevronDown size={15} aria-hidden="true" />
                ) : (
                  <IconChevronUp size={15} aria-hidden="true" />
                )}
              </button>
              <div className="yachiyo-interactive-response-actions">
                <button
                  type="button"
                  className="yachiyo-interactive-response-action"
                  aria-label={String(bubbleCopied ? t('已复制') : t('复制回复'))}
                  title={String(bubbleCopied ? t('已复制') : t('复制回复'))}
                  onClick={() => void copyBubbleText()}
                >
                  {bubbleCopied ? <IconCheck size={15} aria-hidden="true" /> : <IconCopy size={15} aria-hidden="true" />}
                </button>
                {realtime.state === 'disconnected' && !generating && (
                  <button
                    type="button"
                    className="yachiyo-interactive-response-action"
                    data-active={ttsSpeaking ? 'true' : 'false'}
                    aria-label={String(ttsSpeaking ? t('停止朗读') : t('重播语音'))}
                    title={String(ttsSpeaking ? t('停止朗读') : t('重播语音'))}
                    onClick={replayBubbleSpeech}
                  >
                    {ttsSpeaking ? (
                      <IconPlayerStop size={15} aria-hidden="true" />
                    ) : (
                      <IconVolume size={15} aria-hidden="true" />
                    )}
                  </button>
                )}
                <button
                  type="button"
                  className="yachiyo-interactive-response-action"
                  data-active={bubblePinned ? 'true' : 'false'}
                  aria-pressed={bubblePinned}
                  aria-label={String(bubblePinned ? t('取消固定字幕') : t('固定字幕'))}
                  title={String(bubblePinned ? t('取消固定字幕') : t('固定字幕'))}
                  onClick={() => {
                    const nextPinned = !bubblePinned
                    setBubblePinned(nextPinned)
                    if (nextPinned) setBubbleVisible(true)
                  }}
                >
                  {bubblePinned ? (
                    <IconPinFilled size={15} aria-hidden="true" />
                  ) : (
                    <IconPin size={15} aria-hidden="true" />
                  )}
                </button>
              </div>
            </div>
            {bubbleVisible && (
              <div id="interactive-latest-response" className="yachiyo-interactive-response-text">
                {bubbleText}
              </div>
            )}
          </aside>
        )}

        {voiceTranscript && (
          <div className="yachiyo-live-transcript" data-glass="chrome" aria-live="polite">
            {voiceTranscript}
          </div>
        )}

        {notice && (
          <button
            type="button"
            className="yachiyo-interactive-notice"
            data-glass="chrome"
            onClick={() => setNotice(undefined)}
          >
            <span>{notice}</span>
            <IconX size={14} aria-hidden="true" />
          </button>
        )}
      </section>

      <footer
        ref={controlsRef}
        className="yachiyo-interactive-controls"
        data-glass="chrome"
        data-yachiyo-tab-swipe="block"
      >
        <div className="yachiyo-interactive-composer-toolbar">
          <LayoutGroup id={LAYOUT_GROUPS.interactiveModes}>
            <div
              className="yachiyo-interactive-mode-control"
              role="group"
              aria-label={String(t('对话模式'))}
            >
              {CONVERSATION_MODES.map((item) => {
                const active = activeConversationMode === item.value
                return (
                  <button
                    key={item.value}
                    type="button"
                    className="yachiyo-interactive-mode-option"
                    data-active={active ? 'true' : 'false'}
                    aria-pressed={active}
                    onClick={() =>
                      void changeConversationMode(item.value).catch(() => setNotice(String(t('切换模式失败'))))
                    }
                  >
                    {active && (
                      <motion.span
                        layoutId={LAYOUT_IDS.interactiveModePill}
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
          <>
            <div className="yachiyo-interactive-composer-row">
              <button
                type="button"
                className="yachiyo-interactive-round-button yachiyo-interactive-mic"
                aria-label={String(t(recording ? '松开发送' : '按住说话'))}
                data-yachiyo-tab-swipe="block"
                data-recording={recording ? 'true' : 'false'}
                onPointerDown={(event) => {
                  if (realtime.state !== 'disconnected') return
                  if (activityRef.current !== 'active' || interactiveRecognitionActiveRef.current) return
                  safeSetPointerCapture(event.currentTarget, event.pointerId)
                  const attempt = ++voiceRecognitionAttemptRef.current
                  interactiveRecognitionActiveRef.current = true
                  setRecording(true)
                  setVoiceTranscript('')
                  void recognizeAndroidSpeech({
                    onPartial: (text) => {
                      if (voiceRecognitionAttemptRef.current === attempt) setVoiceTranscript(text)
                    },
                  })
                    .then((text) => {
                      if (voiceRecognitionAttemptRef.current !== attempt || !text) return
                      setVoiceTranscript(text)
                      void submit(text)
                    })
                    .catch((error) => {
                      if (voiceRecognitionAttemptRef.current !== attempt) return
                      const message = getSpeechRecognitionErrorMessage(error)
                      const httpFailure = message.match(/^语音识别 API 请求失败（HTTP (.+)）。$/)
                      setNotice(
                        String(
                          httpFailure
                            ? t('语音识别 API 请求失败（HTTP {{status}}）。', { status: httpFailure[1] })
                            : t(message)
                        )
                      )
                    })
                    .finally(() => {
                      if (voiceRecognitionAttemptRef.current === attempt) {
                        interactiveRecognitionActiveRef.current = false
                        setRecording(false)
                      }
                    })
                }}
                onPointerUp={(event) => {
                  if (realtime.state !== 'disconnected') return
                  setRecording(false)
                  void stopAndroidSpeechRecognition()
                  safeReleasePointerCapture(event.currentTarget, event.pointerId)
                }}
                onPointerCancel={() => {
                  if (realtime.state !== 'disconnected') return
                  setRecording(false)
                  void stopAndroidSpeechRecognition()
                }}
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
                placeholder={String(t('输入消息'))}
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
            <div className="yachiyo-interactive-composer-hint" role="status">
              {recording ? t('松开发送') : generating ? t('正在回复…') : t('按住麦克风说话，或输入消息')}
            </div>
          </>
        )}
      </footer>

      <AdaptiveModal
        opened={realtimeConfigurationOpen}
        onClose={() => setRealtimeConfigurationOpen(false)}
        title={String(t('配置实时通话'))}
        centered
      >
        <Text size="sm">{t('请先配置 Realtime API 地址、模型和密钥，才能开始实时通话。')}</Text>
        <div className="yachiyo-realtime-config-actions">
          <Button variant="subtle" onClick={() => setRealtimeConfigurationOpen(false)}>
            {t('稍后设置')}
          </Button>
          <Button
            className="yachiyo-primary-button"
            onClick={() => {
              setRealtimeConfigurationOpen(false)
              void navigate({ to: '/settings/realtime' })
            }}
          >
            {t('去配置')}
          </Button>
        </div>
      </AdaptiveModal>

      <AdaptiveModal
        opened={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        withCloseButton={false}
        title={
          <div className="yachiyo-interactive-sheet-heading">
            <Text fw={650}>{t('交互设置')}</Text>
            <ActionIcon
              size={44}
              radius="xl"
              variant="subtle"
              aria-label={String(t('关闭交互设置'))}
              onClick={() => setSettingsOpen(false)}
            >
              <IconX size={20} />
            </ActionIcon>
          </div>
        }
        centered
      >
        <div className="yachiyo-interactive-settings">
          {(() => {
            const realtimeSection = (
              <section
                key="realtime"
                className="yachiyo-interactive-settings-group"
                data-glass="card"
                aria-label={String(t('实时通话设置'))}
              >
                <h3>{t('实时通话设置')}</h3>
                <RealtimeVadControl
                  value={vadThreshold}
                  level={(realtime as { inputLevel?: number }).inputLevel}
                  subscribeLevel={realtime.subscribeInputLevel}
                  connected={realtime.state !== 'disconnected'}
                  onChange={(value) => {
                    setVadThreshold(value)
                    saveRealtimeSettings({ ...getRealtimeSettings(), vadThreshold: value })
                  }}
                />
                <button
                  type="button"
                  className="yachiyo-interactive-setting-row"
                  onClick={() => {
                    setSettingsOpen(false)
                    void navigate({ to: '/settings/realtime' })
                  }}
                >
                  <span>{t('配置实时通话 API')}</span>
                  <IconChevronRight size={16} aria-hidden="true" />
                </button>
              </section>
            )
            const conversationSection = (
              <section
                key="conversation"
                className="yachiyo-interactive-settings-group"
                data-glass="card"
                aria-label={String(t('对话设置'))}
              >
                <h3>{t('对话设置')}</h3>
                {!realtimeMode && (
                  <>
                    <div className="yachiyo-interactive-setting-row">
                      <span>{t('AI 模型')}</span>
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
                        position="bottom-end"
                        transitionProps={{ transition: 'fade-down', duration: 180 }}
                      >
                        <UnstyledButton
                          className="yachiyo-interactive-llm-selector"
                          aria-label={String(t('切换模型：{{model}}', { model: conversationModelName }))}
                          title={conversationModelName}
                        >
                          {conversationModel?.provider === ModelProviderEnum.Local ? (
                            <IconCpu size={18} aria-hidden="true" />
                          ) : conversationModel ? (
                            <ProviderImageIcon size={18} provider={conversationModel.provider} />
                          ) : (
                            <IconBrain size={18} aria-hidden="true" />
                          )}
                          <span>{conversationModelName}</span>
                          <IconChevronDown size={14} aria-hidden="true" />
                        </UnstyledButton>
                      </ModelSelector>
                    </div>
                    <div className="yachiyo-interactive-setting-row">
                      <span>{t('推理强度')}</span>
                      <ReasoningStrengthControl
                        settings={agentMode ? task?.settings : session?.settings}
                        onChange={(value) => void updateReasoningStrength(value)}
                        compact
                      />
                    </div>
                  </>
                )}
                <div className="yachiyo-interactive-setting-row">
                  <span>{t('切换人格')}</span>
                  <CharacterSelector sessionId={sessionId} />
                </div>
              </section>
            )
            const workspaceSection =
              agentMode || realtimeMode ? (
                <div key="workspace" className="yachiyo-interactive-settings-workspace">
                  <AgentWorkspaceSelector sessionId={taskId || sessionId} />
                </div>
              ) : null
            const mediaSection = (
              <section
                key="media"
                className="yachiyo-interactive-settings-group"
                data-glass="card"
                aria-label={String(t('声音与画面'))}
              >
                <h3>{t('声音与画面')}</h3>
                <button
                  type="button"
                  className="yachiyo-interactive-setting-row"
                  aria-label={String(muted ? t('取消静音') : t('静音'))}
                  aria-pressed={!muted}
                  onClick={() => setMuted(!muted)}
                >
                  {muted ? <IconVolumeOff size={20} /> : <IconVolume size={20} />}
                  <span>{t('语音播放')}</span>
                  <small>{muted ? t('已关闭') : t('已开启')}</small>
                </button>
                <button
                  type="button"
                  className="yachiyo-interactive-setting-row"
                  aria-label={String(t('摄像头'))}
                  aria-pressed={cameraEnabled}
                  onClick={() => {
                    if (realtimeMode) toggleRealtimeCamera()
                    else setCameraEnabled(!cameraEnabled)
                    setSettingsOpen(false)
                  }}
                >
                  <IconCamera size={20} />
                  <span>{t('摄像头')}</span>
                  <small>{cameraEnabled ? t('已开启') : t('已关闭')}</small>
                </button>
                <button
                  type="button"
                  className="yachiyo-interactive-setting-row"
                  onClick={() => {
                    setSettingsOpen(false)
                    startLive2DMoveMode()
                  }}
                >
                  <IconArrowsMove size={20} />
                  <span>{t('调整角色位置')}</span>
                  <IconChevronRight size={16} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="yachiyo-interactive-setting-row"
                  onClick={() => {
                    setSettingsOpen(false)
                    setModelPickerOpen(true)
                  }}
                >
                  <IconSettings size={20} />
                  <span>{t('形象与背景')}</span>
                  <IconChevronRight size={16} aria-hidden="true" />
                </button>
              </section>
            )
            return realtimeMode
              ? [realtimeSection, conversationSection, workspaceSection, mediaSection]
              : [conversationSection, workspaceSection, mediaSection, realtimeSection]
          })()}
        </div>
      </AdaptiveModal>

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

      <AdaptiveModal
        opened={modelPickerOpen}
        onClose={() => {
          setDeleteModelTarget(null)
          setModelPickerOpen(false)
        }}
        withCloseButton={false}
        title={
          <div className="yachiyo-interactive-sheet-heading">
            <Text fw={650}>{t('形象与背景')}</Text>
            <ActionIcon
              size={44}
              radius="xl"
              variant="subtle"
              aria-label={String(t('关闭形象设置'))}
              onClick={() => {
                setDeleteModelTarget(null)
                setModelPickerOpen(false)
              }}
            >
              <IconX size={20} />
            </ActionIcon>
          </div>
        }
        className="yachiyo-live2d-picker-modal"
        centered
      >
        <div className="yachiyo-live2d-picker">
          {deleteModelTarget && (
            <section className="yachiyo-live2d-delete-confirm" role="alertdialog" aria-label={String(t('确认删除'))}>
              <Text size="sm" fw={600}>
                {t('确认删除')}
              </Text>
              <Text size="sm">
                {t('确定要删除自定义形象“{{name}}”吗？删除后无法恢复。', { name: deleteModelTarget.name })}
              </Text>
              <div className="yachiyo-live2d-delete-confirm-actions">
                <Button variant="subtle" color="gray" onClick={() => setDeleteModelTarget(null)}>
                  {t('取消')}
                </Button>
                <Button
                  color="red"
                  onClick={() => {
                    const target = deleteModelTarget
                    setDeleteModelTarget(null)
                    void deleteLive2DModel(target.id).then(async () => {
                      const remaining = await listLive2DModels()
                      setModels(remaining)
                      if (target.id === selectedModelId) {
                        setSelectedModelId(BUILT_IN_YACHIYO_MODEL.id)
                        setSelectedLive2DModelId(BUILT_IN_YACHIYO_MODEL.id)
                      }
                    })
                  }}
                >
                  {t('删除')}
                </Button>
              </div>
            </section>
          )}
          <Text size="sm" c="dimmed" className="yachiyo-live2d-picker-description">
            {t('选择内置模型，或导入包含 .model3.json 的 ZIP 模型包。')}
          </Text>
          {live2dImportError && <Live2DErrorPanel error={live2dImportError} />}
          <AdaptiveSelect
            className="yachiyo-live2d-quality-control"
            label={t('显示质量')}
            value={renderQuality}
            allowDeselect={false}
            data={[
              { value: 'performance', label: t('省电（1x）') },
              { value: 'balanced', label: t('均衡（最高 1.75x）') },
              { value: 'high', label: t('高清（最高 2.5x）') },
              { value: 'native', label: t('原生分辨率（跟随屏幕像素）') },
              { value: 'supersample', label: t('超采样（最高 4x，较高显存）') },
            ]}
            onChange={(value) => {
              if (!value) return
              const quality = value as Live2DRenderQuality
              setRenderQuality(quality)
              setLive2DRenderQuality(quality)
            }}
          />
          <Text size="xs" c="dimmed">
            {t(
              '原生模式不再限制安卓清晰度；超采样会增加显存和耗电。最终细节取决于模型原始纹理，硬件不足时自动降低渲染质量。'
            )}
          </Text>
          {renderInfo && (
            <Text size="xs" c="dimmed">
              {t('实际渲染：{{width}} × {{height}} · {{scale}}x', {
                ...renderInfo,
                scale: renderInfo.scale.toFixed(2),
              })}
            </Text>
          )}
          <div className="yachiyo-live2d-model-list" data-glass="card">
            {models.map((model) => (
              <div
                key={model.id}
                className="yachiyo-live2d-model-row"
                data-selected={model.id === selectedModel.id ? 'true' : 'false'}
              >
                <button
                  type="button"
                  className="yachiyo-live2d-model-select"
                  onClick={() => chooseModel(model)}
                >
                  {model.avatar ? (
                    <img src={model.avatar} alt="" />
                  ) : (
                    <span className="yachiyo-live2d-model-placeholder" />
                  )}
                  <span className="yachiyo-live2d-model-copy">
                    <strong>{model.name}</strong>
                    <small>{t('{{actionCount}} 个表情/动作', { actionCount: model.actions.length })}</small>
                  </span>
                </button>
                {!model.builtIn && (
                  <ActionIcon
                    variant="subtle"
                    color="red"
                    size={44}
                    aria-label={String(t('删除 {{name}}', { name: model.name }))}
                    onClick={() => setDeleteModelTarget(model)}
                  >
                    <IconX size={18} />
                  </ActionIcon>
                )}
              </div>
            ))}
          </div>
          <FileButton accept="application/zip,.zip" onChange={importModel}>
            {(props) => (
              <Button {...props} className="yachiyo-live2d-import-button" leftSection={<IconUpload size={18} />}>
                {t('导入 Live2D ZIP')}
              </Button>
            )}
          </FileButton>
          <FileButton
            accept="image/png,image/jpeg,image/webp"
            onChange={(file) => {
              if (!file) return
              void saveInteractiveBackground(file)
                .then(({ url, persisted }) => {
                  adoptBackgroundUrl(url)
                  if (!persisted) {
                    setNotice(String(t('背景图片过大，无法持久保存，仅本次生效')))
                  }
                })
                .catch(() => {
                  setNotice(String(t('背景图片过大，无法持久保存，仅本次生效')))
                })
            }}
          >
            {(props) => (
              <Button {...props} className="yachiyo-live2d-background-button" variant="light">
                {t('更换交互背景')}
              </Button>
            )}
          </FileButton>
          {background && (
            <Button
              variant="subtle"
              color="gray"
              onClick={() => {
                adoptBackgroundUrl('')
                void clearInteractiveBackground()
              }}
            >
              {t('恢复默认背景')}
            </Button>
          )}
        </div>
      </AdaptiveModal>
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
