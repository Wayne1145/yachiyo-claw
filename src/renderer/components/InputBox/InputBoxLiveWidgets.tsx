import { Flex, Loader, Text } from '@mantine/core'
import type { Message, Session, SessionSettings } from '@shared/types'
import { formatNumber } from '@shared/utils'
import { getMessageText } from '@shared/utils/message'
import { IconArrowUp } from '@tabler/icons-react'
import { useQuery } from '@tanstack/react-query'
import { memo, useEffect, useMemo, useRef } from 'react'
import { ContextUsageBar } from '@/components/common/ContextUsageBar'
import { speakText } from '@/mobile/speech-runtime'
import { getContextMessageIds } from '@/packages/context-management/context-builder'
import { useContextTokens } from '@/packages/context-management/context-tokens'
import { getSessionQueryOptions, useSession } from '@/stores/chatStore'
import { CompressionModal } from '../common/CompressionModal'
import { ScalableIcon } from '../common/ScalableIcon'
import { MobileTokenUsageSection } from './MobileToolsSheetSections'
import TokenCountMenu from './TokenCountMenu'

function selectLatestFinishedAssistant(session: Session | null): string | null {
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

/**
 * Isolated subscriber for auto-speaking completed assistant replies.
 * Uses TanStack Query `select` returning a primitive string so 30–80 tok/s
 * streaming updates never trigger re-renders in InputBox or this subscriber.
 */
export const AutoSpeakSubscriber = memo(function AutoSpeakSubscriber({
  sessionId,
  enabled,
}: {
  sessionId?: string
  enabled: boolean
}) {
  const effectiveSessionId = enabled && sessionId && sessionId !== 'new' ? sessionId : null
  const { data: latestFinished } = useQuery({
    ...getSessionQueryOptions(effectiveSessionId ?? ''),
    enabled: Boolean(effectiveSessionId),
    select: selectLatestFinishedAssistant,
  })
  const initializedSessionRef = useRef<string | null>(null)
  const spokenIdRef = useRef<string | undefined>(undefined)

  useEffect(() => {
    if (!effectiveSessionId) {
      initializedSessionRef.current = null
      spokenIdRef.current = undefined
      return
    }
    if (initializedSessionRef.current !== effectiveSessionId) {
      initializedSessionRef.current = effectiveSessionId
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
  }, [effectiveSessionId, latestFinished])

  return null
})

type ComposerTokenProps = {
  sessionId?: string
  isNewSession: boolean
  generating: boolean
  settings: SessionSettings
  model?: { provider: string; modelId: string }
  modelSupportToolUseForFile: boolean
  constructedMessage?: Message
  effectiveContextWindow: number | null
}

/**
 * Isolated context usage progress bar. Pauses session subscription during active
 * streaming (`generating === true`) and keeps the last known count so 30–80 tok/s
 * token updates cause zero re-renders.
 */
export const ComposerContextUsageBar = memo(function ComposerContextUsageBar({
  sessionId,
  isNewSession,
  generating,
  settings,
  model,
  modelSupportToolUseForFile,
  constructedMessage,
  effectiveContextWindow,
}: ComposerTokenProps) {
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
 * Mounted ONLY when the mobile `+` tools sheet is open, so `useSession` and
 * `useContextTokens` incur zero cost during normal chat & streaming.
 */
export const MobileToolsTokenUsagePanel = memo(function MobileToolsTokenUsagePanel({
  sessionId,
  isNewSession,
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
}: Omit<ComposerTokenProps, 'generating'> & {
  onCompressClick?: () => void
  autoCompactionEnabled: boolean
  isCompacting: boolean
  contextWindowKnown: boolean
  onAutoCompactionChange?: (enabled: boolean) => void
}) {
  const { session } = useSession(!isNewSession ? sessionId || null : null)
  const currentContextMessageIds = useMemo(() => {
    if (isNewSession || !session?.messages.length) return null
    return getContextMessageIds(session, settings.maxContextMessageCount)
  }, [isNewSession, session, settings.maxContextMessageCount])
  const { contextTokens, currentInputTokens, totalTokens, isCalculating, pendingTasks, messageCount } =
    useContextTokens({
      sessionId: sessionId || null,
      session,
      settings,
      model,
      modelSupportToolUseForFile,
      constructedMessage,
    })

  return (
    <MobileTokenUsageSection
      currentInputTokens={currentInputTokens}
      contextTokens={contextTokens}
      totalTokens={totalTokens}
      isCalculating={isCalculating}
      pendingTasks={pendingTasks}
      totalContextMessages={messageCount}
      contextWindow={effectiveContextWindow ?? undefined}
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
export const DesktopTokenCountPanel = memo(function DesktopTokenCountPanel({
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
}: ComposerTokenProps & {
  onCompressClick?: () => void
  autoCompactionEnabled: boolean
  isCompacting: boolean
  contextWindowKnown: boolean
  onAutoCompactionChange?: (enabled: boolean) => void
}) {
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
      currentMessageCount={currentContextMessageIds?.length ?? 0}
      maxContextMessageCount={settings.maxContextMessageCount}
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
