import { Flex, Loader, Text } from '@mantine/core'
import type { Message, Session, SessionSettings } from '@shared/types'
import { formatNumber } from '@shared/utils'
import { getMessageText } from '@shared/utils/message'
import { IconArrowUp } from '@tabler/icons-react'
import { useQuery } from '@tanstack/react-query'
import { memo, useEffect, useMemo, useRef } from 'react'
import { ContextUsageBar } from '@/components/common/ContextUsageBar'
import { useTaskContextTokens } from '@/hooks/useTaskContextTokens'
import { speakText } from '@/mobile/speech-runtime'
import { getContextMessageIds } from '@/packages/context-management/context-builder'
import { useContextTokens } from '@/packages/context-management/context-tokens'
import { getSessionQueryOptions, useSession } from '@/stores/chatStore'
import { getTaskSession, TASK_SESSION_QUERY_KEY, useTaskSessionRecord } from '@/stores/taskSessionStore'
import { CompressionModal } from '../common/CompressionModal'
import { ScalableIcon } from '../common/ScalableIcon'
import { MobileTokenUsageSection } from './MobileToolsSheetSections'
import TokenCountMenu from './TokenCountMenu'

const EMPTY_MESSAGES: Message[] = []

function selectLatestFinishedAssistant(session: { messages?: Message[] } | null | undefined): string | null {
  if (!session?.messages?.length) return null
  for (let i = session.messages.length - 1; i >= 0; i -= 1) {
    const message = session.messages[i]
    if (message.role === 'assistant') {
      if (message.generating) return null
      const text = getMessageText(message).trim()
      return `${message.id}\0${text}`
    }
  }
  return null
}

function useAutoSpeakEffect(effectiveId: string | null, isSuccess: boolean, latestFinished: string | null | undefined) {
  const initializedSessionRef = useRef<string | null>(null)
  const spokenIdRef = useRef<string | undefined>(undefined)

  useEffect(() => {
    if (!effectiveId) {
      initializedSessionRef.current = null
      spokenIdRef.current = undefined
      return
    }
    // Wait for the initial session query to settle before arming auto-speak;
    // otherwise a cold-loaded session resolves with a historical reply after
    // initializedSessionRef was already stamped and speaks old history aloud.
    if (!isSuccess) {
      return
    }
    if (initializedSessionRef.current !== effectiveId) {
      initializedSessionRef.current = effectiveId
      // Never auto-read historical messages when opening a session or enabling auto-speak.
      spokenIdRef.current = latestFinished ? latestFinished.slice(0, latestFinished.indexOf('\0')) : undefined
      return
    }
    if (!latestFinished) return
    const separatorIndex = latestFinished.indexOf('\0')
    if (separatorIndex <= 0) return
    const assistantId = latestFinished.slice(0, separatorIndex)
    const text = latestFinished.slice(separatorIndex + 1)
    if (assistantId === spokenIdRef.current) return
    spokenIdRef.current = assistantId
    if (text) void speakText(text)
  }, [effectiveId, isSuccess, latestFinished])
}

const TaskAutoSpeakSubscriber = memo(function TaskAutoSpeakSubscriber({
  taskId,
  enabled,
}: {
  taskId: string
  enabled: boolean
}) {
  const effectiveTaskId = enabled && taskId ? taskId : null
  const { data: latestFinished, isSuccess } = useQuery({
    queryKey: [TASK_SESSION_QUERY_KEY, effectiveTaskId],
    queryFn: () => (effectiveTaskId ? getTaskSession(effectiveTaskId) : Promise.resolve(null)),
    enabled: Boolean(effectiveTaskId),
    staleTime: 1000 * 60 * 5,
    networkMode: 'always',
    select: selectLatestFinishedAssistant,
  })
  useAutoSpeakEffect(effectiveTaskId, isSuccess, latestFinished)
  return null
})

const SessionAutoSpeakSubscriber = memo(function SessionAutoSpeakSubscriber({
  sessionId,
  enabled,
}: {
  sessionId?: string
  enabled: boolean
}) {
  const effectiveSessionId = enabled && sessionId && sessionId !== 'new' ? sessionId : null
  const { data: latestFinished, isSuccess } = useQuery({
    ...getSessionQueryOptions(effectiveSessionId ?? ''),
    enabled: Boolean(effectiveSessionId),
    select: selectLatestFinishedAssistant,
  })
  useAutoSpeakEffect(effectiveSessionId, isSuccess, latestFinished)
  return null
})

/**
 * Isolated subscriber for auto-speaking completed assistant replies (Chat & Agent Task).
 * Uses TanStack Query `select` returning a primitive string so 30–80 tok/s
 * streaming updates never trigger re-renders in InputBox or this subscriber.
 */
export const AutoSpeakSubscriber = memo(function AutoSpeakSubscriber({
  sessionId,
  taskId,
  enabled,
}: {
  sessionId?: string
  taskId?: string
  enabled: boolean
}) {
  if (taskId) {
    return <TaskAutoSpeakSubscriber taskId={taskId} enabled={enabled} />
  }
  return <SessionAutoSpeakSubscriber sessionId={sessionId} enabled={enabled} />
})

type ComposerTokenProps = {
  sessionId?: string
  taskId?: string
  isNewSession: boolean
  generating: boolean
  settings: SessionSettings
  model?: { provider: string; modelId: string }
  modelSupportToolUseForFile: boolean
  constructedMessage?: Message
  effectiveContextWindow: number | null
}

const TaskComposerContextUsageBar = memo(function TaskComposerContextUsageBar({
  taskId,
  generating,
  model,
  effectiveContextWindow,
}: {
  taskId: string
  generating: boolean
  model?: { provider: string; modelId: string }
  effectiveContextWindow: number | null
}) {
  const { data: taskSession } = useTaskSessionRecord(!generating ? taskId : null)
  const { totalTokens } = useTaskContextTokens({
    taskId,
    messages: !generating ? (taskSession?.messages ?? EMPTY_MESSAGES) : EMPTY_MESSAGES,
    model,
    compactionPoints: taskSession?.compactionPoints,
  })
  const lastKnownTotalRef = useRef(0)
  if (!generating) {
    lastKnownTotalRef.current = totalTokens
  }
  const displayedTokens = generating ? lastKnownTotalRef.current : totalTokens
  return <ContextUsageBar used={displayedTokens} limit={effectiveContextWindow} />
})

const SessionComposerContextUsageBar = memo(function SessionComposerContextUsageBar({
  sessionId,
  isNewSession,
  generating,
  settings,
  model,
  modelSupportToolUseForFile,
  constructedMessage,
  effectiveContextWindow,
}: Omit<ComposerTokenProps, 'taskId'>) {
  const { session } = useSession(!isNewSession && !generating ? sessionId || null : null)
  const { totalTokens } = useContextTokens({
    sessionId: !generating ? sessionId || null : null,
    session,
    settings,
    model,
    modelSupportToolUseForFile,
    constructedMessage,
  })
  const lastKnownTotalRef = useRef(0)
  if (!generating) {
    lastKnownTotalRef.current = totalTokens
  }
  const displayedTokens = generating ? lastKnownTotalRef.current : totalTokens
  return <ContextUsageBar used={displayedTokens} limit={effectiveContextWindow} />
})

/**
 * Isolated context usage progress bar. Pauses session subscription during active
 * streaming (`generating === true`) and keeps the last known count so 30–80 tok/s
 * token updates cause zero re-renders.
 */
export const ComposerContextUsageBar = memo(function ComposerContextUsageBar(props: ComposerTokenProps) {
  if (props.taskId) {
    return (
      <TaskComposerContextUsageBar
        taskId={props.taskId}
        generating={props.generating}
        model={props.model}
        effectiveContextWindow={props.effectiveContextWindow}
      />
    )
  }
  return <SessionComposerContextUsageBar {...props} />
})

type MobileToolsTokenUsagePanelProps = ComposerTokenProps & {
  onCompressClick?: () => void
  autoCompactionEnabled: boolean
  isCompacting: boolean
  contextWindowKnown: boolean
  onAutoCompactionChange?: (enabled: boolean) => void
}

const TaskMobileToolsTokenUsagePanel = memo(function TaskMobileToolsTokenUsagePanel({
  taskId,
  generating,
  settings,
  model,
  effectiveContextWindow,
  onCompressClick,
  autoCompactionEnabled,
  isCompacting,
  contextWindowKnown,
  onAutoCompactionChange,
}: MobileToolsTokenUsagePanelProps & { taskId: string }) {
  const { data: taskSession } = useTaskSessionRecord(!generating ? taskId : null)
  const { contextTokens, currentInputTokens, totalTokens, isCalculating, pendingTasks, messageCount } =
    useTaskContextTokens({
      taskId,
      messages: !generating ? (taskSession?.messages ?? EMPTY_MESSAGES) : EMPTY_MESSAGES,
      model,
      compactionPoints: taskSession?.compactionPoints,
    })
  const lastKnownRef = useRef({ contextTokens: 0, currentInputTokens: 0, totalTokens: 0, messageCount: 0 })
  if (!generating) {
    lastKnownRef.current = { contextTokens, currentInputTokens, totalTokens, messageCount }
  }
  const stats = generating ? lastKnownRef.current : { contextTokens, currentInputTokens, totalTokens, messageCount }

  return (
    <MobileTokenUsageSection
      currentInputTokens={stats.currentInputTokens}
      contextTokens={stats.contextTokens}
      totalTokens={stats.totalTokens}
      isCalculating={!generating && isCalculating}
      pendingTasks={generating ? 0 : pendingTasks}
      totalContextMessages={stats.messageCount}
      contextWindow={effectiveContextWindow ?? undefined}
      currentMessageCount={stats.messageCount}
      maxContextMessageCount={settings.maxContextMessageCount}
      onCompressClick={onCompressClick}
      autoCompactionEnabled={autoCompactionEnabled}
      isCompacting={isCompacting}
      contextWindowKnown={contextWindowKnown}
      onAutoCompactionChange={onAutoCompactionChange}
    />
  )
})

const SessionMobileToolsTokenUsagePanel = memo(function SessionMobileToolsTokenUsagePanel({
  sessionId,
  isNewSession,
  generating,
  settings,
  model,
  modelSupportToolUseForFile,
  constructedMessage,
  effectiveContextWindow,
  onCompressClick,
  autoCompactionEnabled,
  isCompacting,
  contextWindowKnown,
  onAutoCompactionChange,
}: Omit<MobileToolsTokenUsagePanelProps, 'taskId'>) {
  const { session } = useSession(!isNewSession && !generating ? sessionId || null : null)
  const currentContextMessageIds = useMemo(() => {
    if (isNewSession || !session?.messages.length) return null
    return getContextMessageIds(session, settings.maxContextMessageCount)
  }, [isNewSession, session, settings.maxContextMessageCount])
  const { contextTokens, currentInputTokens, totalTokens, isCalculating, pendingTasks, messageCount } =
    useContextTokens({
      sessionId: !generating ? sessionId || null : null,
      session,
      settings,
      model,
      modelSupportToolUseForFile,
      constructedMessage,
    })
  const lastKnownRef = useRef({
    contextTokens: 0,
    currentInputTokens: 0,
    totalTokens: 0,
    messageCount: 0,
    currentMessageCount: 0,
  })
  const currentMessageCount = currentContextMessageIds?.length ?? 0
  if (!generating) {
    lastKnownRef.current = { contextTokens, currentInputTokens, totalTokens, messageCount, currentMessageCount }
  }
  const stats = generating
    ? lastKnownRef.current
    : { contextTokens, currentInputTokens, totalTokens, messageCount, currentMessageCount }

  return (
    <MobileTokenUsageSection
      currentInputTokens={stats.currentInputTokens}
      contextTokens={stats.contextTokens}
      totalTokens={stats.totalTokens}
      isCalculating={!generating && isCalculating}
      pendingTasks={generating ? 0 : pendingTasks}
      totalContextMessages={stats.messageCount}
      contextWindow={effectiveContextWindow ?? undefined}
      currentMessageCount={stats.currentMessageCount}
      maxContextMessageCount={settings.maxContextMessageCount}
      onCompressClick={onCompressClick}
      autoCompactionEnabled={autoCompactionEnabled}
      isCompacting={isCompacting}
      contextWindowKnown={contextWindowKnown}
      onAutoCompactionChange={onAutoCompactionChange}
    />
  )
})

/**
 * Mounted ONLY when the mobile `+` tools sheet is open, so `useSession` and
 * `useContextTokens` incur zero cost during normal chat & streaming.
 */
export const MobileToolsTokenUsagePanel = memo(function MobileToolsTokenUsagePanel(
  props: MobileToolsTokenUsagePanelProps
) {
  if (props.taskId) {
    return <TaskMobileToolsTokenUsagePanel {...props} taskId={props.taskId} />
  }
  return <SessionMobileToolsTokenUsagePanel {...props} />
})

type DesktopTokenCountPanelProps = ComposerTokenProps & {
  onCompressClick?: () => void
  autoCompactionEnabled: boolean
  isCompacting: boolean
  contextWindowKnown: boolean
  onAutoCompactionChange?: (enabled: boolean) => void
}

const DesktopTokenCountBadge = memo(function DesktopTokenCountBadge({
  currentInputTokens,
  contextTokens,
  displayedTotal,
  isCalculating,
  pendingTasks,
  messageCount,
  effectiveContextWindow,
  currentMessageCount,
  maxContextMessageCount,
  onCompressClick,
  autoCompactionEnabled,
  isCompacting,
  contextWindowKnown,
  onAutoCompactionChange,
}: {
  currentInputTokens: number
  contextTokens: number
  displayedTotal: number
  isCalculating: boolean
  pendingTasks: number
  messageCount: number
  effectiveContextWindow: number | null
  currentMessageCount: number
  maxContextMessageCount?: number
  onCompressClick?: () => void
  autoCompactionEnabled: boolean
  isCompacting: boolean
  contextWindowKnown: boolean
  onAutoCompactionChange?: (enabled: boolean) => void
}) {
  const tokenPercentage = useMemo(() => {
    if (!effectiveContextWindow || effectiveContextWindow <= 0) return null
    return Math.round((displayedTotal / effectiveContextWindow) * 100)
  }, [displayedTotal, effectiveContextWindow])

  return (
    <TokenCountMenu
      currentInputTokens={currentInputTokens}
      contextTokens={contextTokens}
      totalTokens={displayedTotal}
      isCalculating={isCalculating}
      pendingTasks={pendingTasks}
      totalContextMessages={messageCount}
      contextWindow={effectiveContextWindow ?? undefined}
      currentMessageCount={currentMessageCount}
      maxContextMessageCount={maxContextMessageCount}
      onCompressClick={onCompressClick}
      autoCompactionEnabled={autoCompactionEnabled}
      isCompacting={isCompacting}
      contextWindowKnown={contextWindowKnown}
      onAutoCompactionChange={onAutoCompactionChange}
    >
      <Flex
        align="center"
        gap="2"
        className={`shrink-0 text-xs cursor-pointer hover:text-chatbox-tint-secondary transition-colors px-2 py-1 rounded-lg hover:bg-[var(--chatbox-background-tertiary)] ${
          tokenPercentage && tokenPercentage > 80 ? 'text-red-500' : 'text-chatbox-tint-tertiary'
        }`}
      >
        <ScalableIcon icon={IconArrowUp} size={14} />
        {isCalculating && <Loader size={10} />}
        <Text span size="xs" className="whitespace-nowrap" c="inherit">
          {isCalculating ? '~' : ''}
          {formatNumber(displayedTotal)}
          {tokenPercentage !== null && tokenPercentage > 10 && ` (${tokenPercentage}%)`}
        </Text>
      </Flex>
    </TokenCountMenu>
  )
})

const TaskDesktopTokenCountPanel = memo(function TaskDesktopTokenCountPanel({
  taskId,
  generating,
  settings,
  model,
  effectiveContextWindow,
  onCompressClick,
  autoCompactionEnabled,
  isCompacting,
  contextWindowKnown,
  onAutoCompactionChange,
}: DesktopTokenCountPanelProps & { taskId: string }) {
  const { data: taskSession } = useTaskSessionRecord(!generating ? taskId : null)
  const { contextTokens, currentInputTokens, totalTokens, isCalculating, pendingTasks, messageCount } =
    useTaskContextTokens({
      taskId,
      messages: !generating ? (taskSession?.messages ?? EMPTY_MESSAGES) : EMPTY_MESSAGES,
      model,
      compactionPoints: taskSession?.compactionPoints,
    })
  const lastKnownTotalRef = useRef(0)
  if (!generating) {
    lastKnownTotalRef.current = totalTokens
  }
  const displayedTotal = generating ? lastKnownTotalRef.current : totalTokens
  return (
    <DesktopTokenCountBadge
      currentInputTokens={currentInputTokens}
      contextTokens={contextTokens}
      displayedTotal={displayedTotal}
      isCalculating={!generating && isCalculating}
      pendingTasks={generating ? 0 : pendingTasks}
      messageCount={messageCount}
      effectiveContextWindow={effectiveContextWindow}
      currentMessageCount={messageCount}
      maxContextMessageCount={settings.maxContextMessageCount}
      onCompressClick={onCompressClick}
      autoCompactionEnabled={autoCompactionEnabled}
      isCompacting={isCompacting}
      contextWindowKnown={contextWindowKnown}
      onAutoCompactionChange={onAutoCompactionChange}
    />
  )
})

const SessionDesktopTokenCountPanel = memo(function SessionDesktopTokenCountPanel({
  sessionId,
  isNewSession,
  generating,
  settings,
  model,
  modelSupportToolUseForFile,
  constructedMessage,
  effectiveContextWindow,
  onCompressClick,
  autoCompactionEnabled,
  isCompacting,
  contextWindowKnown,
  onAutoCompactionChange,
}: Omit<DesktopTokenCountPanelProps, 'taskId'>) {
  const { session } = useSession(!isNewSession && !generating ? sessionId || null : null)
  const currentContextMessageIds = useMemo(() => {
    if (isNewSession || !session?.messages.length) return null
    return getContextMessageIds(session, settings.maxContextMessageCount)
  }, [isNewSession, session, settings.maxContextMessageCount])
  const { contextTokens, currentInputTokens, totalTokens, isCalculating, pendingTasks, messageCount } =
    useContextTokens({
      sessionId: !generating ? sessionId || null : null,
      session,
      settings,
      model,
      modelSupportToolUseForFile,
      constructedMessage,
    })
  const lastKnownTotalRef = useRef(0)
  if (!generating) {
    lastKnownTotalRef.current = totalTokens
  }
  const displayedTotal = generating ? lastKnownTotalRef.current : totalTokens
  return (
    <DesktopTokenCountBadge
      currentInputTokens={currentInputTokens}
      contextTokens={contextTokens}
      displayedTotal={displayedTotal}
      isCalculating={!generating && isCalculating}
      pendingTasks={generating ? 0 : pendingTasks}
      messageCount={messageCount}
      effectiveContextWindow={effectiveContextWindow}
      currentMessageCount={currentContextMessageIds?.length ?? 0}
      maxContextMessageCount={settings.maxContextMessageCount}
      onCompressClick={onCompressClick}
      autoCompactionEnabled={autoCompactionEnabled}
      isCompacting={isCompacting}
      contextWindowKnown={contextWindowKnown}
      onAutoCompactionChange={onAutoCompactionChange}
    />
  )
})

/**
 * Isolated desktop token usage button & menu. Pauses session subscription while
 * streaming so InputBox stays completely immune to streaming token re-renders.
 */
export const DesktopTokenCountPanel = memo(function DesktopTokenCountPanel(props: DesktopTokenCountPanelProps) {
  if (props.taskId) {
    return <TaskDesktopTokenCountPanel {...props} taskId={props.taskId} />
  }
  return <SessionDesktopTokenCountPanel {...props} />
})

/**
 * Mounted ONLY when the compression modal is opened, keeping `useSession`
 * completely out of InputBox's normal render path.
 */
export const SessionCompressionModal = memo(function SessionCompressionModal({
  sessionId,
  opened,
  onClose,
}: {
  sessionId?: string
  opened: boolean
  onClose: () => void
}) {
  const { session } = useSession(opened && sessionId && sessionId !== 'new' ? sessionId : null)
  if (!opened || !session) return null
  return <CompressionModal opened={opened} onClose={onClose} session={session} />
})
