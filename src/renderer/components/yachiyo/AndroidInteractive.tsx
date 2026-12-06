import {
  ActionIcon,
  Button,
  FileButton,
  Loader,
  SegmentedControl,
  Select,
  Text,
  Textarea,
  UnstyledButton,
} from '@mantine/core'
import { createMessage, ModelProviderEnum, type ReasoningStrength } from '@shared/types'
import { getMessageText } from '@shared/utils/message'
import {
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
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import { ReasoningStrengthControl } from '@/components/ReasoningStrengthControl'
import ProviderImageIcon from '@/components/icons/ProviderImageIcon'
import ModelSelector from '@/components/ModelSelector'
import { useProviders } from '@/hooks/useProviders'
import { getAgentSessionConfig, saveAgentSessionConfig } from '@/mobile/agent-session-config'
import { registerCameraCaptureProvider, unregisterCameraCaptureProvider } from '@/mobile/camera-tool'
import { ensureAgentTaskForChat, ensureChatSessionForTask } from '@/mobile/conversation-bridge'
import { applyLive2DPromptToSession } from '@/mobile/interactive-conversation'
import { resolveInteractiveModelSelection, updateInteractiveModelSelection } from '@/mobile/interactive-model-selection'
import {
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
  saveInteractiveBackground,
  setSelectedLive2DModelId,
} from '@/mobile/live2d-models'
import { type Live2DUserError, normalizeLive2DError } from '@/mobile/live2d-errors'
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
import {
  getSpeechRecognitionErrorMessage,
  recognizeAndroidSpeech,
  speakText,
  stopAndroidSpeechRecognition,
  stopSpeaking,
} from '@/mobile/speech-runtime'
import { useSession } from '@/stores/chatStore'
import { updateSession } from '@/stores/chatStore'
import { lastUsedModelStore } from '@/stores/lastUsedModelStore'
import { submitNewUserMessage } from '@/stores/session/messages'
import { createEmpty } from '@/stores/sessionActions'
import { useSettingsStore } from '@/stores/settingsStore'
import { cancelTaskGeneration, submitTaskMessage } from '@/stores/taskSessionActions'
import { updateTaskSession, useTaskSessionRecord } from '@/stores/taskSessionStore'
import { AndroidConversationHistory } from './AndroidConversationHistory'
import { AgentWorkspaceSelector } from './AgentConfigurationPanel'
import { AndroidInteractiveChrome } from './AndroidSharedChrome'
import { CharacterSelector } from './CharacterSelector'
import {
  type Live2DCompanionMood,
  Live2DStage,
  type Live2DStageHandle,
  type Live2DTapReaction,
} from './Live2DStage'
import { Live2DErrorPanel } from './Live2DErrorPanel'
import { useAndroidRetainedState } from './android-retained-state'
import { useInteractiveRealtime } from './useInteractiveRealtime'
import { waitForCameraFrame } from '@/mobile/camera-frame'
import { getRealtimeApiKey, getRealtimeSettings, saveRealtimeSettings } from '@/mobile/realtime-settings'
import { RealtimeVoiceControls, RealtimeVadControl } from './RealtimeVoiceControls'
import { useNavigate } from '@tanstack/react-router'
import './interactive-layout.css'
import type { AndroidTabPageActivity } from './android-tab-page-activity'
import { useAndroidShellLayout } from './android-landscape-layout'

// Frame the built-in full-body artwork from the waist up on a short landscape stage.
const LANDSCAPE_YACHIYO_FRAME: Live2DTransform = { offsetX: 0, offsetY: 0.34, scale: 1.9 }

export function AndroidInteractive({
  sessionId,
  onSessionChange,
  historyDock,
  activity = 'active',
}: {
  sessionId?: string
  onSessionChange: (sessionId: string) => void
  historyDock?: HTMLElement | null
  activity?: AndroidTabPageActivity
}) {
  const { t } = useTranslation()
  const navigate = useNavigate()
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
  const resetTransformRequested = useRef(false)
  const [live2dMoveMode, setLive2dMoveMode] = useState(false)
  const bubbleCopyTimerRef = useRef<number>()
  const streamedActionQueueRef = useRef<Live2DAction[]>([])
  const streamedActionTimerRef = useRef<number>()
  const lastStreamedActionAtRef = useRef(0)
  const stageRef = useRef<Live2DStageHandle>(null)
  const pageRef = useRef<HTMLElement>(null)
  const controlsRef = useRef<HTMLElement>(null)
  const live2dTransformSnapshotRef = useRef<Live2DTransform>()
  const videoRef = useRef<HTMLVideoElement>(null)
  const cameraStreamRef = useRef<MediaStream>()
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
  })

  activityRef.current = activity
  sessionIdRef.current = sessionId
  onSessionChangeRef.current = onSessionChange

  useEffect(() => {
    if (historyDock) setHistoryOpen(false)
  }, [historyDock])

  useEffect(() => {
    if (!agentMode || !sessionId || taskId || activity !== 'active') return
    let cancelled = false
    // Resolve the selected chat's own task. Carry the mode across history, never another project's tool context.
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
    const page = pageRef.current
    const controls = controlsRef.current
    const header = document.querySelector('.yachiyo-interactive-header')
    if (!page || !controls || !header || typeof ResizeObserver === 'undefined') return
    const measure = () => {
      const bounds = page.getBoundingClientRect()
      const top = Math.max(0, header.getBoundingClientRect().bottom - bounds.top) + 12
      const bottom = Math.max(0, bounds.bottom - controls.getBoundingClientRect().top) + 12
      page.style.setProperty('--interactive-stage-top', `${top}px`)
      page.style.setProperty('--interactive-stage-bottom', `${bottom}px`)
    }
    const observer = new ResizeObserver(measure)
    for (const element of [page, controls, header]) observer.observe(element)
    measure()
    return () => observer.disconnect()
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
    if (typeof loadInteractiveBackground === 'function') {
      void loadInteractiveBackground()
        .then((url) => {
          if (!disposed && url) setBackground(url)
        })
        .catch(() => undefined)
    }
    return () => {
      disposed = true
    }
  }, [])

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

  useEffect(() => {
    if (
      !latestAssistant ||
      latestAssistant.id.startsWith('rt-') ||
      muted ||
      activity !== 'active' ||
      realtime.state !== 'disconnected'
    )
      return
    if (spokenRef.current.id !== latestAssistant.id) {
      spokenRef.current = { id: latestAssistant.id, length: 0 }
      speechGenerationRef.current += 1
      setTtsSpeaking(false)
      speechQueueRef.current = stopSpeaking().catch(() => undefined)
    }
    const visible = selectedModel ? hideValidLive2DMarkers(latestText, selectedModel.actions) : latestText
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
            onEnd: () => {
              if (generation === speechGenerationRef.current) setTtsSpeaking(false)
            },
          })
        })
        .catch(() => {
          if (generation === speechGenerationRef.current) setTtsSpeaking(false)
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
  }, [activity, generating, latestAssistant, latestText, muted, selectedModel, realtime.state])

  useEffect(() => {
    if (!muted) return
    speechGenerationRef.current += 1
    speechQueueRef.current = Promise.resolve()
    setTtsSpeaking(false)
    void stopSpeaking()
  }, [muted])

  const latestAssistantId = latestAssistant?.id

  useEffect(() => {
    void latestAssistantId
    setBubblePinned(false)
  }, [latestAssistantId])

  useEffect(() => {
    void latestAssistantId
    if (!bubbleText) {
      setBubbleVisible(false)
      return
    }
    setBubbleVisible(true)
    if (generating || ttsSpeaking || bubblePinned) return
    const timeout = window.setTimeout(() => setBubbleVisible(false), 5000)
    return () => window.clearTimeout(timeout)
  }, [bubblePinned, bubbleText, generating, latestAssistantId, ttsSpeaking])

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
      void stopSpeaking()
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
    void stopSpeaking()

    voiceRecognitionAttemptRef.current += 1
    if (interactiveRecognitionActiveRef.current) {
      interactiveRecognitionActiveRef.current = false
      setRecording(false)
      setVoiceTranscript('')
      void stopAndroidSpeechRecognition()
    }
    setCameraEnabled(false)
  }, [])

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
    const next = streamedActionQueueRef.current.shift()
    if (!next) return
    const now = performance.now()
    const waitMs = Math.max(0, 850 - (now - lastStreamedActionAtRef.current))
    const dispatchNext = () => {
      streamedActionTimerRef.current = undefined
      if (activityRef.current !== 'active') return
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
    if (activity !== 'active' || !selectedModel || !latestAssistant) {
      if (activity === 'inactive') clearStreamedActionQueue()
      return
    }
    if (handledMessageRef.current.id !== latestAssistant.id) {
      handledMessageRef.current = { id: latestAssistant.id, markers: new Set() }
      clearStreamedActionQueue()
    }
    const markerEvents = parseLive2DActionMarkers(latestText, selectedModel.actions)
    let added = false
    markerEvents.forEach((event) => {
      const markerId = `${event.index}:${event.marker}`
      if (handledMessageRef.current.markers.has(markerId)) return
      handledMessageRef.current.markers.add(markerId)
      streamedActionQueueRef.current.push(event.action)
      added = true
    })
    if (added) pumpStreamedActionQueue()
  }, [activity, clearStreamedActionQueue, latestAssistant, latestText, pumpStreamedActionQueue, selectedModel])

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
      /* Invalid or unavailable secure credentials require configuration, never a silent fallback. */
    }
    setRealtimeConfigurationOpen(true)
    return false
  }
  const changeConversationMode = async (value: string) => {
    if (value === 'realtime') {
      setRealtimeMode(true)
      if (cameraEnabled) saveRealtimeSettings({ ...getRealtimeSettings(), video: true })
      setInputFocused(false)
      speechGenerationRef.current += 1
      setTtsSpeaking(false)
      void stopSpeaking()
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
        // The first request can build its tools before React commits the new task id.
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
          onEnd: () => {
            if (generation === speechGenerationRef.current) setTtsSpeaking(false)
          },
        })
      })
      .catch(() => {
        if (generation === speechGenerationRef.current) setTtsSpeaking(false)
      })
  }, [bubbleText, muted, realtime.state, ttsSpeaking])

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

  const interactiveChrome = (
    <AndroidInteractiveChrome>
      {!historyDock && (
        <ActionIcon
          size={44}
          variant="subtle"
          aria-label={String(t('会话记录'))}
          title={t('会话记录')}
          onClick={() => setHistoryOpen(true)}
        >
          <IconHistory size={21} />
        </ActionIcon>
      )}
      <button
        type="button"
        className="yachiyo-interactive-title"
        onClick={() => setModelPickerOpen(true)}
        aria-label={String(t('切换形象'))}
      >
        <strong>
          {selectedModel?.name || t('交互式对话')} <IconChevronDown size={14} />
        </strong>
        <span>{t('切换形象')}</span>
      </button>
      <ActionIcon
        size={44}
        variant="subtle"
        aria-label={String(t('交互设置'))}
        title={t('交互设置')}
        onClick={() => setSettingsOpen(true)}
      >
        <IconSettings size={21} />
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

  return (
    <main ref={pageRef} className="yachiyo-interactive-page" data-activity={activity}>
      {interactiveChrome}

      <section className="yachiyo-interactive-scene">
        <div
          className="yachiyo-interactive-backdrop"
          style={background ? { backgroundImage: `url(${background})` } : undefined}
        />
        <Live2DStage
          ref={stageRef}
          model={selectedModel}
          speaking={stageSpeaking}
          mood={stageMood}
          audioLevel={0}
          muted={muted}
          lowPower={inputFocused}
          quality={renderQuality}
          onRenderInfo={setRenderInfo}
          onTransformChange={setLive2dDraftTransform}
          onTapReaction={handleTapReaction}
          onFallbackToBuiltIn={() => chooseModel(BUILT_IN_YACHIYO_MODEL)}
          activity={activity === 'active' && (settingsOpen || modelPickerOpen) ? 'preview' : activity}
          transform={live2dTransform}
          editMode={live2dMoveMode}
        />
        {hasQuickActions && !live2dMoveMode && (
          <div className="yachiyo-live2d-action-hud" data-yachiyo-tab-swipe="block" data-open={actionTrayOpen ? 'true' : 'false'}>
            <button
              type="button"
              className="yachiyo-live2d-action-toggle"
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
            {actionTrayOpen && (
              <div
                id="interactive-live2d-actions"
                className="yachiyo-live2d-action-tray"
                role="region"
                aria-label={String(t('表情与动作'))}
              >
                {modelExpressions.length > 0 && (
                  <div className="yachiyo-live2d-action-group">
                    {modelMotions.length > 0 && <span className="yachiyo-live2d-action-group-label">{t('表情')}</span>}
                    <div className="yachiyo-live2d-action-chips">
                      {modelExpressions.map((action) => (
                        <button
                          key={`expr-${action.token}`}
                          type="button"
                          className="yachiyo-live2d-action-chip"
                          data-active={activeExpressionToken === action.token ? 'true' : 'false'}
                          aria-pressed={activeExpressionToken === action.token}
                          onClick={() => triggerQuickAction(action)}
                        >
                          {formatActionLabel(action)}
                        </button>
                      ))}
                    </div>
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
                          <span>{formatActionLabel(action)}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
        {live2dMoveMode && (
          <div
            className="yachiyo-live2d-move-panel"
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
            <div className="yachiyo-live2d-preset-row" role="group" aria-label={String(t('取景预设'))}>
              {(
                [
                  { id: 'full', label: t('全身') },
                  { id: 'half', label: t('半身') },
                  { id: 'closeup', label: t('特写') },
                ] as const
              ).map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  className="yachiyo-live2d-preset-pill"
                  data-active={activeFramingPreset === preset.id ? 'true' : 'false'}
                  aria-pressed={activeFramingPreset === preset.id}
                  onClick={() => applyFramingPreset(preset.id)}
                >
                  {preset.label}
                </button>
              ))}
            </div>
            <div className="yachiyo-live2d-move-actions">
              <Button variant="subtle" color="gray" onClick={cancelLive2DMoveMode}>
                {t('取消')}
              </Button>
              <Button variant="light" color="gray" leftSection={<IconRefresh size={14} />} onClick={resetLive2DMoveMode}>
                {t('居中重置')}
              </Button>
              <Button onClick={saveLive2DMoveMode}>{t('保存')}</Button>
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
              event.currentTarget.setPointerCapture(event.pointerId)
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
              if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                event.currentTarget.releasePointerCapture(event.pointerId)
              }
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
          <aside className="yachiyo-interactive-response" data-expanded={bubbleVisible} data-pinned={bubblePinned ? 'true' : 'false'}>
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
                <span className="yachiyo-interactive-response-status" data-active={generating || stageSpeaking ? 'true' : 'false'} aria-hidden="true" />
                <span>{generating ? t('正在回复…') : t('最新回复')}</span>
                {bubbleVisible ? <IconChevronDown size={15} aria-hidden="true" /> : <IconChevronUp size={15} aria-hidden="true" />}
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
                    {ttsSpeaking ? <IconPlayerStop size={15} aria-hidden="true" /> : <IconVolume size={15} aria-hidden="true" />}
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
                  {bubblePinned ? <IconPinFilled size={15} aria-hidden="true" /> : <IconPin size={15} aria-hidden="true" />}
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
          <div className="yachiyo-live-transcript" aria-live="polite">
            {voiceTranscript}
          </div>
        )}
        {notice && (
          <button type="button" className="yachiyo-interactive-notice" onClick={() => setNotice(undefined)}>
            {notice}
            <IconX size={14} />
          </button>
        )}
      </section>

      <footer ref={controlsRef} className="yachiyo-interactive-controls" data-yachiyo-tab-swipe="block">
        <div className="yachiyo-interactive-composer-toolbar">
          <SegmentedControl
            className="yachiyo-interactive-mode-control"
            aria-label={String(t('对话模式'))}
            size="xs"
            value={realtimeMode ? 'realtime' : agentMode ? 'agent' : 'chat'}
            data={[
              { label: t('聊天'), value: 'chat' },
              { label: t('Agent'), value: 'agent' },
              { label: t('实时'), value: 'realtime' },
            ]}
            onChange={(value) => void changeConversationMode(value).catch(() => setNotice(String(t('切换模式失败'))))}
          />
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
            level={realtime.inputLevel}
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
                  event.currentTarget.setPointerCapture(event.pointerId)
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
                      // The speech runtime formats HTTP failures before this UI can translate them.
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
                  if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                    event.currentTarget.releasePointerCapture(event.pointerId)
                  }
                }}
                onPointerCancel={() => {
                  if (realtime.state !== 'disconnected') return
                  setRecording(false)
                  void stopAndroidSpeechRecognition()
                }}
                onContextMenu={(event) => event.preventDefault()}
              >
                {recording ? <IconPlayerStop size={24} /> : <IconMicrophone size={24} />}
              </button>
              <Textarea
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
                  } else void submit()
                }}
              >
                {generating ? <IconPlayerStop size={20} /> : <IconArrowUp size={24} />}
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
              <section key="realtime" className="yachiyo-interactive-settings-group" aria-label={String(t('实时通话设置'))}>
                <h3>{t('实时通话设置')}</h3>
                <RealtimeVadControl
                  value={vadThreshold}
                  level={realtime.inputLevel}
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
              <section key="conversation" className="yachiyo-interactive-settings-group" aria-label={String(t('对话设置'))}>
                <h3>{t('对话设置')}</h3>
                {!realtimeMode && (
                  <>
                    <div className="yachiyo-interactive-setting-row">
                      <span>{t('AI 模型')}</span>{' '}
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
                {(agentMode || realtimeMode) && <AgentWorkspaceSelector sessionId={taskId || sessionId} />}
              </section>
            )
            const mediaSection = (
              <section key="media" className="yachiyo-interactive-settings-group" aria-label={String(t('声音与画面'))}>
                <h3>{t('声音与画面')}</h3>
                <button
                  type="button"
                  className="yachiyo-interactive-setting-row"
                  aria-label={String(muted ? t('取消静音') : t('静音'))}
                  aria-pressed={!muted}
                  onClick={() => setMuted(!muted)}
                >
                  {muted ? <IconVolumeOff size={21} /> : <IconVolume size={21} />}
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
                  <IconCamera size={21} />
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
                  <IconArrowsMove size={21} />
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
                  <IconSettings size={21} />
                  <span>{t('形象与背景')}</span>
                  <IconChevronRight size={16} aria-hidden="true" />
                </button>
              </section>
            )
            return realtimeMode
              ? [realtimeSection, conversationSection, mediaSection]
              : [conversationSection, mediaSection, realtimeSection]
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
        onClose={() => setModelPickerOpen(false)}
        withCloseButton={false}
        title={
          <div className="yachiyo-interactive-sheet-heading">
            <Text fw={650}>{t('形象与背景')}</Text>
            <ActionIcon
              size={44}
              radius="xl"
              variant="subtle"
              aria-label={String(t('关闭形象设置'))}
              onClick={() => setModelPickerOpen(false)}
            >
              <IconX size={20} />
            </ActionIcon>
          </div>
        }
        className="yachiyo-live2d-picker-modal"
        centered
      >
        <div className="yachiyo-live2d-picker">
          <Text size="sm" c="dimmed" className="yachiyo-live2d-picker-description">
            {t('选择内置模型，或导入包含 .model3.json 的 ZIP 模型包。')}
          </Text>
          {live2dImportError && <Live2DErrorPanel error={live2dImportError} />}
          <Select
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
          {models.map((model) => (
            <div
              key={model.id}
              className="yachiyo-live2d-model-row"
              data-selected={model.id === selectedModel.id ? 'true' : 'false'}
            >
              <button
                type="button"
                className="flex min-w-0 flex-1 items-center gap-3 bg-transparent border-0 p-0 text-left text-inherit cursor-pointer"
                onClick={() => chooseModel(model)}
              >
                {model.avatar ? <img src={model.avatar} alt="" /> : <span className="yachiyo-live2d-model-placeholder" />}
                <span className="flex min-w-0 flex-1 flex-col">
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
                  setBackground(url)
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
                setBackground('')
                void clearInteractiveBackground()
              }}
            >
              {t('恢复默认背景')}
            </Button>
          )}
        </div>
      </AdaptiveModal>

      <AdaptiveModal
        opened={Boolean(deleteModelTarget)}
        onClose={() => setDeleteModelTarget(null)}
        title={String(t('确认删除'))}
        centered
      >
        <Text size="sm">
          {t('确定要删除自定义形象“{{name}}”吗？删除后无法恢复。', { name: deleteModelTarget?.name ?? '' })}
        </Text>
        <div className="yachiyo-realtime-config-actions">
          <Button variant="subtle" color="gray" onClick={() => setDeleteModelTarget(null)}>
            {t('取消')}
          </Button>
          <Button
            color="red"
            onClick={() => {
              const target = deleteModelTarget
              setDeleteModelTarget(null)
              if (!target) return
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
      </AdaptiveModal>
    </main>
  )
}
