import {
  ActionIcon,
  Box,
  Button,
  Center,
  Code,
  Collapse,
  Flex,
  Loader,
  ScrollArea,
  Stack,
  Text,
  Transition,
} from '@mantine/core'
import { TASK_DEFAULT_DIRECTORY } from '@shared/constants/task'
import type { Message, MessageToolCallPart, TaskSession } from '@shared/types'
import { formatNumber } from '@shared/utils'
import {
  IconArrowUp,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconFolder,
  IconLayoutSidebarLeftExpand,
  IconMenu2,
  IconReload,
  IconRocket,
  IconX,
} from '@tabler/icons-react'
import { useQueryClient } from '@tanstack/react-query'
import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { trackJkClickEvent } from '@/analytics/jk'
import { JK_EVENTS, JK_PAGE_NAMES } from '@/analytics/jk-events'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import Divider from '@/components/common/Divider'
import { ScalableIcon } from '@/components/common/ScalableIcon'
import TaskMessageRenderer from '@/components/chat/Message'
import { MessageAttachmentGrid } from '@/components/chat/MessageAttachmentGrid'
import { ScrollToBottomButton } from '@/components/chat/MessageNavigation'
import { ImageInStorage } from '@/components/Image'
import InputBox, { type InputBoxPayload, type InputBoxRef } from '@/components/InputBox'
import TokenCountMenu from '@/components/InputBox/TokenCountMenu'
import { ReasoningStrengthControl } from '@/components/ReasoningStrengthControl'
import WindowControls from '@/components/layout/WindowControls'
import { BlockCodeCollapsedStateProvider } from '@/components/Markdown'
import Markdown from '@/components/Markdown'
import DirectoryMenu from '@/components/task/DirectoryMenu'
import { useInAndroidAppShell } from '@/components/yachiyo/AndroidAppShellContext'
import { attachAppleRubberBand } from '@/components/yachiyo/useAppleRubberBand'
import { YachiyoChatLanding } from '@/components/yachiyo/YachiyoChatLanding'
import { getActiveAgentSession } from '@/mobile/agent-approval'
import { getAgentSessionConfig } from '@/mobile/agent-session-config'
import { triggerHaptic } from '@/mobile/haptics'
import useNeedRoomForWinControls from '@/hooks/useNeedRoomForWinControls'
import { useProviders } from '@/hooks/useProviders'
import { useIsSmallScreen } from '@/hooks/useScreenChange'
import { useTaskContextTokens } from '@/hooks/useTaskContextTokens'
import {
  getModelContextWindowSync,
  getProviderModelContextWindowSync,
  useModelRegistryVersion,
} from '@/packages/model-registry'
import platform from '@/platform'
import { useSession } from '@/stores/chatStore'
import { lastUsedModelStore } from '@/stores/lastUsedModelStore'
import * as settingActions from '@/stores/settingActions'
import { useSettingsStore } from '@/stores/settingsStore'
import {
  formatAgentTerminalMarkdown,
  hasVisibleTextAfterLastWorkTool,
  isAgentTerminalTool,
} from '@/stores/session/stream-chunk-processor'
import { cancelTaskGeneration, isTaskGenerating, isTaskIdGenerating, submitTaskMessage } from '@/stores/taskSessionActions'
import { scheduleGenerateTaskName } from '@/stores/taskSessionNaming'
import {
  TASK_SESSION_QUERY_KEY,
  taskSessionStore,
  updateTaskSession,
  useTaskSessionRecord,
} from '@/stores/taskSessionStore'
import { useUIStore } from '@/stores/uiStore'

/** Exclude DeepSeek models ≤ v3.2 (chat, v3, v3.1, v3.2, r1, reasoner) */
export const Route = createFileRoute('/task/$taskId')({
  component: TaskSessionRoute,
})

const TASK_ROUTE_SAFE_AREA_STYLE = {
  paddingTop: 'calc(var(--yachiyo-header-height, 56px) + 16px)',
  paddingBottom: 'calc(var(--yachiyo-dock-height, 74px) + 16px)',
} as const

function TaskSessionRoute() {
  const { taskId } = Route.useParams()
  const { t } = useTranslation()
  const navigate = useNavigate()
  const inAndroidAppShell = useInAndroidAppShell()
  const isSmallScreen = useIsSmallScreen()
  const isCompactViewport = inAndroidAppShell || isSmallScreen
  const { data: session, isFetching } = useTaskSessionRecord(taskId)

  useEffect(() => {
    taskSessionStore.getState().setCurrentTaskId(taskId)
  }, [taskId])

  if (isFetching && !session) {
    return (
      <Center h="100%" px="md" style={TASK_ROUTE_SAFE_AREA_STYLE}>
        <Loader size="lg" />
      </Center>
    )
  }

  if (!session) {
    return (
      <Center h="100%" px="md" style={TASK_ROUTE_SAFE_AREA_STYLE}>
        <Stack align="center" gap="md">
          <Text fw={600} size="lg" ta="center">
            {t('Task not found')}
          </Text>
          <Button
            variant="outline"
            radius="xl"
            mih={44}
            onClick={() => navigate({ to: isCompactViewport ? '/' : '/task', replace: true })}
          >
            {isCompactViewport ? t('Back to HomePage') : t('Back to Tasks')}
          </Button>
        </Stack>
      </Center>
    )
  }

  return <TaskChat key={session.id} session={session} />
}

interface ToolCallInfo {
  type: 'tool-call'
  toolName: string
  state: 'call' | 'result' | 'error'
  toolCallId: string
  args: unknown
  result?: unknown
}

function formatToolLabel(toolName: string, args: unknown): string {
  const a = args as Record<string, unknown> | null
  switch (toolName) {
    case 'sandbox_bash':
      return a?.command ? `$ ${String(a.command)}` : 'bash'
    case 'sandbox_read':
      return a?.file_path ? `Read ${String(a.file_path)}` : 'Read file'
    case 'sandbox_write':
      return a?.file_path ? `Write ${String(a.file_path)}` : 'Write file'
    case 'sandbox_edit':
      return a?.file_path ? `Edit ${String(a.file_path)}` : 'Edit file'
    case 'sandbox_grep':
      return a?.pattern ? `grep "${String(a.pattern)}"` : 'grep'
    case 'sandbox_ls':
      return `ls ${a?.path ? String(a.path) : '.'}`
    case 'sandbox_find':
      return a?.pattern ? `find "${String(a.pattern)}"` : 'find'
    case 'web_search':
      return a?.query ? `Search "${String(a.query)}"` : 'Web Search'
    case 'parse_link':
      return a?.url ? `Read ${String(a.url)}` : 'Parse Link'
    default:
      return toolName
  }
}

function ToolResultDisplay({ tc }: { tc: ToolCallInfo }) {
  if ((tc.state !== 'result' && tc.state !== 'error') || tc.result === undefined) return null

  const result = tc.result
  const resultStr = typeof result === 'string' ? result : null
  const resultObj = typeof result === 'object' && result !== null ? (result as Record<string, unknown>) : null

  if (tc.state === 'error') {
    const errorMessage =
      resultStr ||
      (resultObj && typeof resultObj.error === 'string'
        ? resultObj.error
        : resultObj && typeof resultObj.message === 'string'
          ? resultObj.message
          : JSON.stringify(result))
    return (
      <Text size="xs" c="red" className="font-mono" style={{ whiteSpace: 'pre-wrap' }}>
        {errorMessage}
      </Text>
    )
  }

  if (resultStr && (resultStr.startsWith('Error') || resultStr.startsWith('Sandbox not available'))) {
    return (
      <Text size="xs" c="red" className="font-mono" style={{ whiteSpace: 'pre-wrap' }}>
        {resultStr}
      </Text>
    )
  }

  if (resultObj && 'exitCode' in resultObj) {
    const stdout = String(resultObj.stdout ?? '')
    const stderr = String(resultObj.stderr ?? '')
    const exitCode = Number(resultObj.exitCode ?? 0)
    return (
      <Stack gap={4}>
        {stdout && (
          <Code block className="text-xs max-h-[300px] overflow-auto">
            {stdout}
          </Code>
        )}
        {stderr && (
          <Code block className="text-xs max-h-[200px] overflow-auto" color="yellow">
            {stderr}
          </Code>
        )}
        {exitCode !== 0 && (
          <Text size="xs" c="red" className="font-mono">
            Exit code: {exitCode}
          </Text>
        )}
      </Stack>
    )
  }

  if (resultObj && 'content' in resultObj) {
    const content = String(resultObj.content ?? '')
    if (!content) return null
    return (
      <Code block className="text-xs max-h-[300px] overflow-auto">
        {content}
      </Code>
    )
  }

  if (resultStr) {
    return (
      <Text size="xs" c="dimmed" className="font-mono">
        {resultStr}
      </Text>
    )
  }

  return null
}

function ToolCallItem({ tc }: { tc: ToolCallInfo }) {
  const [expanded, setExpanded] = useState(false)
  const label = formatToolLabel(tc.toolName, tc.args)
  const hasResult = (tc.state === 'result' || tc.state === 'error') && tc.result !== undefined
  const isRunning = tc.state === 'call'
  const isError = tc.state === 'error'

  return (
    <Box className="border-l-2 border-[var(--chatbox-border-primary)] pl-2 py-0.5 min-w-0">
      {hasResult ? (
        <button
          type="button"
          aria-expanded={expanded}
          className="flex w-full items-center gap-1.5 min-w-0 min-h-[40px] py-1 px-0 border-0 bg-transparent text-left cursor-pointer select-none"
          onClick={() => setExpanded((v) => !v)}
        >
          {isRunning ? (
            <Loader size={10} className="shrink-0" />
          ) : isError ? (
            <Box className="shrink-0" c="red">
              <IconX size={12} />
            </Box>
          ) : (
            <Box className="shrink-0" c="dimmed">
              <IconCheck size={12} />
            </Box>
          )}
          <Box className="shrink-0" c="dimmed">
            {expanded ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
          </Box>
          <Text size="xs" c="dimmed" className="font-mono" truncate>
            {label}
          </Text>
        </button>
      ) : (
        <Flex align="center" gap={6} className="select-none min-w-0 min-h-[36px] py-1">
          {isRunning ? (
            <Loader size={10} className="shrink-0" />
          ) : isError ? (
            <Box className="shrink-0" c="red">
              <IconX size={12} />
            </Box>
          ) : (
            <Box className="shrink-0" c="dimmed">
              <IconCheck size={12} />
            </Box>
          )}
          <Text size="xs" c="dimmed" className="font-mono" truncate>
            {label}
          </Text>
        </Flex>
      )}
      {hasResult && (
        <Collapse in={expanded}>
          <Box mt={4} ml={16}>
            <ToolResultDisplay tc={tc} />
          </Box>
        </Collapse>
      )}
    </Box>
  )
}

function TaskMessageBubble({
  message,
  sessionName,
  onRetry,
}: {
  message: Message
  sessionName?: string
  onRetry?: () => void
}) {
  const { t } = useTranslation()
  const isUser = message.role === 'user'
  const hasVisibleReply = useMemo(
    () => (isUser ? true : hasVisibleTextAfterLastWorkTool(message.contentParts)),
    [isUser, message.contentParts]
  )
  const hasContent = message.contentParts.some((part) => {
    if (part.type === 'tool-call') {
      if (isAgentTerminalTool(part.toolName)) {
        if (part.state === 'error') return true
        if (part.state === 'result' && !hasVisibleReply) {
          return Boolean(formatAgentTerminalMarkdown(part as MessageToolCallPart))
        }
        return false
      }
      return true
    }
    return part.type === 'image' || (part.type === 'text' && Boolean((part as { type: 'text'; text?: string }).text))
  })
  const hasStreamingTerminalTool =
    !isUser &&
    Boolean(message.generating) &&
    !hasVisibleReply &&
    message.contentParts.some(
      (part) => part.type === 'tool-call' && isAgentTerminalTool(part.toolName) && part.state === 'call'
    )
  const onCodeCopy = useCallback(() => {
    trackJkClickEvent(JK_EVENTS.COPY_CODE_CLICK, {
      pageName: JK_PAGE_NAMES.TASK_PAGE,
      content: sessionName,
    })
  }, [sessionName])
  const onPreviewWebpage = useCallback(() => {
    trackJkClickEvent(JK_EVENTS.PREVIEW_WEBPAGE_CLICK, {
      pageName: JK_PAGE_NAMES.TASK_PAGE,
      content: sessionName,
    })
  }, [sessionName])

  return (
    <Flex justify={isUser ? 'flex-end' : 'flex-start'} w="100%">
      {isUser ? (
        <Box className="yachiyo-agent-user-message rounded-xl px-4 py-2.5 max-w-[85%]">
          <Stack gap={6}>
            {message.contentParts.map((part, i) => {
              if (part.type === 'tool-call') {
                return <ToolCallItem key={(part as ToolCallInfo).toolCallId} tc={part as ToolCallInfo} />
              }
              if (part.type === 'text') {
                const text = (part as { type: 'text'; text: string }).text
                if (!text) return null
                return (
                  <Text key={i} size="sm" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                    {text}
                  </Text>
                )
              }
              if (part.type === 'image') {
                return (
                  <Box key={`${part.storageKey}-${i}`} className="h-36 max-w-56 overflow-hidden rounded-lg">
                    <ImageInStorage storageKey={part.storageKey} className="h-full w-full object-cover" />
                  </Box>
                )
              }
              return null
            })}
          </Stack>
          {(message.files?.length || message.links?.length) && (
            <MessageAttachmentGrid files={message.files} links={message.links} align="end" />
          )}
          {message.generating && !hasContent && (
            <Flex align="center" gap="xs">
              <Loader size="xs" />
              <Text size="sm" c="dimmed">
                {t('Generating...')}
              </Text>
            </Flex>
          )}
          {message.error && (
            <Text size="sm" c="red">
              {message.error}
            </Text>
          )}
        </Box>
      ) : (
        <Box className="max-w-[90%]">
          <Stack gap={6}>
            {message.contentParts.map((part, i) => {
              if (part.type === 'tool-call') {
                const toolPart = part as MessageToolCallPart
                if (isAgentTerminalTool(toolPart.toolName)) {
                  if (toolPart.state === 'error') {
                    return <ToolCallItem key={toolPart.toolCallId} tc={part as ToolCallInfo} />
                  }
                  if (toolPart.state === 'result' && !hasVisibleReply) {
                    const fallbackMarkdown = formatAgentTerminalMarkdown(toolPart)
                    if (!fallbackMarkdown) return null
                    return (
                      <Markdown
                        key={`${toolPart.toolCallId}-terminal`}
                        uniqueId={`${message.id}-terminal-${toolPart.toolCallId}`}
                        generating={false}
                        onCodeCopy={onCodeCopy}
                        onPreviewWebpage={onPreviewWebpage}
                      >
                        {fallbackMarkdown}
                      </Markdown>
                    )
                  }
                  return null
                }
                return <ToolCallItem key={(part as ToolCallInfo).toolCallId} tc={part as ToolCallInfo} />
              }
              if (part.type === 'text') {
                const text = (part as { type: 'text'; text: string }).text
                if (!text) return null
                return (
                  <Markdown
                    key={i}
                    uniqueId={`${message.id}-${i}`}
                    generating={message.generating}
                    onCodeCopy={onCodeCopy}
                    onPreviewWebpage={onPreviewWebpage}
                  >
                    {text}
                  </Markdown>
                )
              }
              if (part.type === 'image') {
                return (
                  <Box key={`${part.storageKey}-${i}`} className="h-40 max-w-64 overflow-hidden rounded-lg">
                    <ImageInStorage storageKey={part.storageKey} className="h-full w-full object-cover" />
                  </Box>
                )
              }
              return null
            })}
          </Stack>
          {(message.files?.length || message.links?.length) && (
            <MessageAttachmentGrid files={message.files} links={message.links} align="start" />
          )}
          {hasStreamingTerminalTool ? (
            <Flex align="center" gap="xs" mt={4}>
              <Loader size="xs" />
              <Text size="sm" c="dimmed">
                {t('Organizing reply...')}
              </Text>
            </Flex>
          ) : (
            message.generating &&
            !hasContent && (
              <Flex align="center" gap="xs">
                <Loader size="xs" />
                <Text size="sm" c="dimmed">
                  {t('Generating...')}
                </Text>
              </Flex>
            )
          )}
          {message.error && (
            <Stack gap="xs" mt={4}>
              <Text size="sm" c="red">
                {message.error}
              </Text>
              {onRetry && (
                <Flex>
                  <Button
                    variant="light"
                    color="red"
                    size="xs"
                    radius="xl"
                    leftSection={<IconReload size={14} />}
                    onClick={onRetry}
                  >
                    {t('Retry')}
                  </Button>
                </Flex>
              )}
            </Stack>
          )}
        </Box>
      )}
    </Flex>
  )
}

function DesktopTaskComposerFooter({
  session,
  model,
  onSelectDirectory,
  onReasoningStrength,
}: {
  session: TaskSession
  model?: { provider: string; modelId: string }
  onSelectDirectory: (path: string) => Promise<void>
  onReasoningStrength: (
    reasoningStrength: NonNullable<NonNullable<TaskSession['settings']>['reasoningStrength']>
  ) => Promise<void>
}) {
  const { t } = useTranslation()
  const modelRegistryVersion = useModelRegistryVersion()
  const { contextTokens, currentInputTokens, totalTokens, isCalculating, pendingTasks, messageCount } =
    useTaskContextTokens({
      taskId: session.id,
      messages: session.messages,
      model,
      compactionPoints: session.compactionPoints,
    })

  const { providers } = useProviders()
  const providerModelInfo = useMemo(() => {
    if (!model) return undefined
    const providerInfo = providers.find((p) => p.id === model.provider)
    return (providerInfo?.models || providerInfo?.defaultSettings?.models)?.find((m) => m.modelId === model.modelId)
  }, [providers, model])

  const contextWindow = useMemo(() => {
    void modelRegistryVersion
    if (providerModelInfo?.contextWindow) {
      return providerModelInfo.contextWindow
    }
    if (model?.provider && model?.modelId) {
      const providerWindow = getProviderModelContextWindowSync(model.provider, model.modelId)
      if (providerWindow !== null) return providerWindow
    }
    if (model?.modelId) return getModelContextWindowSync(model.modelId)
    return null
  }, [model?.modelId, model?.provider, providerModelInfo?.contextWindow, modelRegistryVersion])

  const tokenPercentage = useMemo(() => {
    if (!contextWindow || contextWindow <= 0) return null
    return Math.round((totalTokens / contextWindow) * 100)
  }, [totalTokens, contextWindow])

  return (
    <Flex align="center" justify="space-between" wrap="wrap" gap="xs">
      <DirectoryMenu currentDirectory={session.workingDirectory} onSelect={onSelectDirectory} />
      <Flex align="center" gap={4} wrap="wrap">
        <ReasoningStrengthControl settings={session.settings} onChange={onReasoningStrength} compact />
        <TokenCountMenu
          currentInputTokens={currentInputTokens}
          contextTokens={contextTokens}
          totalTokens={totalTokens}
          isCalculating={isCalculating}
          pendingTasks={pendingTasks}
          totalContextMessages={messageCount}
          contextWindow={contextWindow ?? undefined}
        >
          <Flex
            align="center"
            gap="2"
            className={[
              'text-xs cursor-pointer hover:text-chatbox-tint-secondary',
              'transition-colors px-2 py-1 rounded-lg',
              'hover:bg-[var(--chatbox-background-tertiary)]',
              tokenPercentage && tokenPercentage > 80 ? 'text-red-500' : 'text-chatbox-tint-tertiary',
            ].join(' ')}
          >
            <ScalableIcon icon={IconArrowUp} size={14} />
            {isCalculating && <Loader size={10} />}
            <Text span size="xs" className="whitespace-nowrap" c="inherit">
              {isCalculating ? '~' : ''}
              {formatNumber(totalTokens)}
              {contextWindow ? ` / ${formatNumber(contextWindow)}` : ''}
              {tokenPercentage !== null ? ` (${tokenPercentage}%)` : ''}
            </Text>
          </Flex>
        </TokenCountMenu>
        {providerModelInfo && !providerModelInfo.capabilities?.includes('tool_use') && (
          <Text size="xs" c="dimmed">
            {`${t('Chat only')}: ${t('This model does not support Agent tools')}`}
          </Text>
        )}
      </Flex>
    </Flex>
  )
}

function TaskChat({ session }: { session: NonNullable<ReturnType<typeof useTaskSessionRecord>['data']> }) {
  const inAndroidAppShell = useInAndroidAppShell()
  const mobileAgentConfig = getAgentSessionConfig(session.id)
  const { session: linkedChat } = useSession(session.linkedSessionId || null)

  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const inputBoxRef = useRef<InputBoxRef>(null)
  const messageListContainerRef = useRef<HTMLDivElement>(null)
  const scrollAreaRef = useRef<HTMLDivElement>(null)
  const scrollContentStackRef = useRef<HTMLDivElement>(null)
  const shouldAutoScrollRef = useRef(true)
  const isUserTouchingRef = useRef(false)
  const scrollRafRef = useRef<number | undefined>(undefined)
  const footerScrollRafRef = useRef<number | undefined>(undefined)
  const prevFooterClearanceRef = useRef(0)
  const [atBottom, setAtBottom] = useState(true)
  const [pendingDirectory, setPendingDirectory] = useState<string | null>(null)
  const [pendingRetry, setPendingRetry] = useState<{ failedMessageId: string; discardedCount: number } | null>(null)
  const showSidebar = useUIStore((s) => s.showSidebar)
  const setShowSidebar = useUIStore((s) => s.setShowSidebar)
  const isSmallScreen = useIsSmallScreen()
  const { needRoomForMacWindowControls } = useNeedRoomForWinControls()
  const defaultChatModel = useSettingsStore((state) => state.defaultChatModel)

  const generating = session.messages.some((m) => m.generating)
  const sessionRef = useRef(session)
  sessionRef.current = session
  const generatingRef = useRef(generating)
  generatingRef.current = generating
  const visibleMessages = useMemo(
    () => session.messages.filter((message) => !inAndroidAppShell || message.role !== 'system'),
    [session.messages, inAndroidAppShell]
  )

  // Model state from session settings or lastUsedModelStore.task
  const model = useMemo(() => {
    if (session.settings?.provider && session.settings?.modelId) {
      return { provider: session.settings.provider, modelId: session.settings.modelId }
    }
    const lastUsedTask = lastUsedModelStore.getState().task
    if (lastUsedTask?.provider && lastUsedTask?.modelId) {
      return lastUsedTask
    }
    if (defaultChatModel?.provider && defaultChatModel?.model) {
      return { provider: defaultChatModel.provider, modelId: defaultChatModel.model }
    }
    const lastUsedChat = lastUsedModelStore.getState().chat
    if (lastUsedChat?.provider && lastUsedChat?.modelId) {
      return lastUsedChat
    }
    return undefined
  }, [defaultChatModel, session.settings?.provider, session.settings?.modelId])

  const reasoningSettings = useMemo(
    () => ({ ...(session.settings || {}), provider: model?.provider, modelId: model?.modelId }),
    [session.settings, model?.provider, model?.modelId]
  )

  const handleSelectModel = useCallback(
    async (provider: string, modelId: string) => {
      const current = sessionRef.current
      const updated = await updateTaskSession(current.id, {
        settings: { ...(current.settings || {}), provider, modelId },
      })
      if (updated) {
        queryClient.setQueryData([TASK_SESSION_QUERY_KEY, current.id], updated)
      }
      lastUsedModelStore.getState().setTaskModel(provider, modelId)
    },
    [queryClient]
  )

  const handleReasoningStrength = useCallback(
    async (reasoningStrength: NonNullable<NonNullable<typeof session.settings>['reasoningStrength']>) => {
      const current = sessionRef.current
      const updated = await updateTaskSession(current.id, {
        settings: { ...(current.settings || {}), reasoningStrength },
      })
      if (updated) queryClient.setQueryData([TASK_SESSION_QUERY_KEY, current.id], updated)
    },
    [queryClient]
  )

  const applyDirectoryChange = useCallback(
    async (path: string) => {
      const current = sessionRef.current
      if (path === current.workingDirectory) return
      platform.sandboxReset?.()
      const updated = await updateTaskSession(current.id, {
        workingDirectory: path,
        messages: [],
      })
      if (updated) {
        queryClient.setQueryData([TASK_SESSION_QUERY_KEY, current.id], updated)
      }
    },
    [queryClient]
  )

  const handleSelectDirectory = useCallback(
    async (path: string) => {
      const current = sessionRef.current
      if (path === current.workingDirectory) return
      if (current.messages.length > 0) {
        setPendingDirectory(path)
        return
      }
      await applyDirectoryChange(path)
    },
    [applyDirectoryChange]
  )

  const handleSend = useCallback(async ({ constructedMessage, needGenerating, onUserMessageReady }: InputBoxPayload) => {
    if (generatingRef.current) return
    shouldAutoScrollRef.current = true
    setAtBottom(true)
    await submitTaskMessage(sessionRef.current.id, constructedMessage, { needGenerating, onUserMessageReady })
  }, [])

  const handleStop = useCallback(() => {
    void cancelTaskGeneration(sessionRef.current.id)
    return true
  }, [])

  const handlePickStarterPrompt = useCallback((prompt: string) => {
    inputBoxRef.current?.setInput(prompt)
  }, [])

  const executeRetryMessage = useCallback(
    async (failedMessageId: string) => {
      if (generatingRef.current) return
      const current = sessionRef.current
      const failedIndex = current.messages.findIndex((m) => m.id === failedMessageId)
      if (failedIndex < 0) return
      let userIndex = -1
      for (let i = failedIndex - 1; i >= 0; i -= 1) {
        if (current.messages[i].role === 'user') {
          userIndex = i
          break
        }
      }
      if (userIndex < 0) return
      const prevUserMessage = current.messages[userIndex]
      const trimmedMessages = current.messages.slice(0, userIndex)
      const updated = await updateTaskSession(current.id, { messages: trimmedMessages })
      if (updated) {
        queryClient.setQueryData([TASK_SESSION_QUERY_KEY, current.id], updated)
      }
      const retryMessage: Message = {
        ...prevUserMessage,
        id: `${prevUserMessage.id}-retry-${Date.now()}`,
        timestamp: Date.now(),
      }
      shouldAutoScrollRef.current = true
      setAtBottom(true)
      await submitTaskMessage(current.id, retryMessage, { needGenerating: true })
    },
    [queryClient]
  )

  const handleRetryMessage = useCallback(
    async (failedMessageId: string) => {
      if (generatingRef.current) return
      const current = sessionRef.current
      const failedIndex = current.messages.findIndex((m) => m.id === failedMessageId)
      if (failedIndex < 0) return
      const discardedCount = current.messages
        .slice(failedIndex + 1)
        .filter((candidate) => candidate.role !== 'system').length
      if (discardedCount > 0) {
        setPendingRetry({ failedMessageId, discardedCount })
        return
      }
      await executeRetryMessage(failedMessageId)
    },
    [executeRetryMessage]
  )

  const handleScrollToBottom = useCallback(() => {
    if (inAndroidAppShell || isSmallScreen) triggerHaptic('impact-light')
    shouldAutoScrollRef.current = true
    setAtBottom(true)
    const viewport = scrollAreaRef.current?.querySelector<HTMLElement>(
      '[data-radix-scroll-area-viewport], .mantine-ScrollArea-viewport'
    )
    if (!viewport) return
    if (typeof viewport.scrollTo === 'function') {
      viewport.scrollTo({ top: viewport.scrollHeight, behavior: 'smooth' })
    } else {
      viewport.scrollTop = viewport.scrollHeight
    }
  }, [inAndroidAppShell, isSmallScreen])

  useEffect(() => {
    if (!(inAndroidAppShell || isSmallScreen)) return
    const viewport = scrollAreaRef.current?.querySelector<HTMLElement>(
      '[data-radix-scroll-area-viewport], .mantine-ScrollArea-viewport'
    )
    const target = scrollContentStackRef.current
    if (!viewport || !target) return
    return attachAppleRubberBand(viewport, target, { allowTop: true, allowBottom: true })
  }, [inAndroidAppShell, isSmallScreen])

  useEffect(() => {
    const thisTaskActive =
      isTaskIdGenerating(session.id) || (isTaskGenerating() && getActiveAgentSession() === session.id)
    if (!thisTaskActive && session.messages.some((m) => m.generating)) {
      void cancelTaskGeneration(session.id)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.id])

  useEffect(() => {
    const viewport = scrollAreaRef.current?.querySelector<HTMLElement>(
      '[data-radix-scroll-area-viewport], .mantine-ScrollArea-viewport'
    )
    if (!viewport) return
    let lastScrollTop: number | null = viewport.scrollTop
    const syncScrollState = () => {
      const scrollTop = viewport.scrollTop
      const distanceFromBottom = viewport.scrollHeight - scrollTop - viewport.clientHeight
      const scrolledUp = lastScrollTop !== null && scrollTop < lastScrollTop - 2
      lastScrollTop = scrollTop
      if (scrolledUp) {
        shouldAutoScrollRef.current = false
      } else if (!isUserTouchingRef.current && distanceFromBottom < 16) {
        shouldAutoScrollRef.current = true
      }
      const nearBottom = distanceFromBottom < 80
      setAtBottom((prev) => (prev === nearBottom ? prev : nearBottom))
    }
    const onTouchStart = () => {
      isUserTouchingRef.current = true
      shouldAutoScrollRef.current = false
    }
    const onTouchEnd = () => {
      isUserTouchingRef.current = false
      const distanceFromBottom = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight
      if (distanceFromBottom < 16) {
        shouldAutoScrollRef.current = true
      }
      const nearBottom = distanceFromBottom < 80
      setAtBottom((prev) => (prev === nearBottom ? prev : nearBottom))
    }
    viewport.addEventListener('scroll', syncScrollState, { passive: true })
    viewport.addEventListener('touchstart', onTouchStart, { passive: true })
    viewport.addEventListener('touchend', onTouchEnd, { passive: true })
    viewport.addEventListener('touchcancel', onTouchEnd, { passive: true })
    viewport.addEventListener('pointerdown', onTouchStart, { passive: true })
    viewport.addEventListener('pointerup', onTouchEnd, { passive: true })
    viewport.addEventListener('pointercancel', onTouchEnd, { passive: true })
    return () => {
      viewport.removeEventListener('scroll', syncScrollState)
      viewport.removeEventListener('touchstart', onTouchStart)
      viewport.removeEventListener('touchend', onTouchEnd)
      viewport.removeEventListener('touchcancel', onTouchEnd)
      viewport.removeEventListener('pointerdown', onTouchStart)
      viewport.removeEventListener('pointerup', onTouchEnd)
      viewport.removeEventListener('pointercancel', onTouchEnd)
    }
  }, [])

  useEffect(() => {
    if (!shouldAutoScrollRef.current || isUserTouchingRef.current) return
    if (scrollRafRef.current !== undefined) {
      cancelAnimationFrame(scrollRafRef.current)
    }
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = undefined
      if (scrollAreaRef.current && shouldAutoScrollRef.current && !isUserTouchingRef.current) {
        const viewport = scrollAreaRef.current.querySelector<HTMLElement>(
          '[data-radix-scroll-area-viewport], .mantine-ScrollArea-viewport'
        )
        if (viewport) {
          viewport.scrollTop = viewport.scrollHeight
        }
      }
    })
    return () => {
      if (scrollRafRef.current !== undefined) {
        cancelAnimationFrame(scrollRafRef.current)
        scrollRafRef.current = undefined
      }
    }
  }, [session.messages])

  useEffect(() => {
    const element = messageListContainerRef.current
    if (!element || !inAndroidAppShell) return
    const shell = element.closest('.yachiyo-mobile-shell')
    const sessionShell = element.closest('.yachiyo-chat-session-shell') ?? shell
    const header = shell?.querySelector<HTMLElement>('.yachiyo-mobile-header-drawer')
    const composer = sessionShell?.querySelector<HTMLElement>('.yachiyo-chat-composer-wrapper')
    // Match ordinary chat's header & footer clearance, including expanded Agent controls.
    const measure = () => {
      const viewportRect = element.getBoundingClientRect()
      const headerRect = header?.getBoundingClientRect()
      const headerOverlap =
        headerRect && headerRect.height > 0 && viewportRect.height > 0
          ? Math.max(0, Math.ceil(headerRect.bottom - viewportRect.top))
          : 0
      const measuredHeader = headerOverlap > 0 ? headerOverlap + 10 : 0
      element.style.setProperty('--yachiyo-message-header-clearance', `${measuredHeader}px`)

      const composerRect = composer?.getBoundingClientRect()
      const composerOverlap =
        composerRect && composerRect.height > 0 && viewportRect.height > 0
          ? Math.max(0, Math.ceil(viewportRect.bottom - composerRect.top))
          : 0
      const nextFooterClearance = composerOverlap > 0 ? composerOverlap + 12 : 0
      element.style.setProperty('--yachiyo-message-footer-clearance', `${nextFooterClearance}px`)
      if (
        nextFooterClearance > prevFooterClearanceRef.current &&
        prevFooterClearanceRef.current > 0 &&
        shouldAutoScrollRef.current &&
        !isUserTouchingRef.current
      ) {
        if (footerScrollRafRef.current !== undefined) cancelAnimationFrame(footerScrollRafRef.current)
        footerScrollRafRef.current = requestAnimationFrame(() => {
          footerScrollRafRef.current = undefined
          const viewport = scrollAreaRef.current?.querySelector<HTMLElement>(
            '[data-radix-scroll-area-viewport], .mantine-ScrollArea-viewport'
          )
          if (viewport) viewport.scrollTop = viewport.scrollHeight
        })
      }
      prevFooterClearanceRef.current = nextFooterClearance
    }
    measure()
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure)
    observer?.observe(element)
    if (header) observer?.observe(header)
    if (composer) observer?.observe(composer)
    window.addEventListener('resize', measure)
    window.addEventListener('orientationchange', measure)
    window.visualViewport?.addEventListener('resize', measure)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', measure)
      window.removeEventListener('orientationchange', measure)
      window.visualViewport?.removeEventListener('resize', measure)
      if (footerScrollRafRef.current !== undefined) {
        cancelAnimationFrame(footerScrollRafRef.current)
        footerScrollRafRef.current = undefined
      }
      element.style.removeProperty('--yachiyo-message-header-clearance')
      element.style.removeProperty('--yachiyo-message-footer-clearance')
    }
  }, [inAndroidAppShell])

  // Auto-naming trigger
  useEffect(() => {
    const autoGenerateTitle = settingActions.getAutoGenerateTitle()
    if (!autoGenerateTitle) return

    const hasGeneratingMessage = session.messages.some((msg) => msg.generating)
    const hasAssistantReply = session.messages.some((msg) => msg.role === 'assistant' && !msg.generating)
    if (hasGeneratingMessage || !hasAssistantReply) return

    if (session.name === 'New Task') {
      scheduleGenerateTaskName(session.id)
    }
  }, [session])

  return (
    <Flex
      direction="column"
      h="100%"
      className={
        inAndroidAppShell ? 'yachiyo-chat-session-shell flex flex-col h-full overflow-hidden' : 'yachiyo-task-chat overflow-hidden'
      }
    >
      {!inAndroidAppShell && (
        <Flex h={48} align="center" px="md" className="shrink-0 title-bar">
          {(!showSidebar || isSmallScreen) && (
            <Flex align="center" className={needRoomForMacWindowControls ? 'pl-20' : ''}>
              <ActionIcon
                className="controls"
                variant="subtle"
                size={isSmallScreen ? 24 : 20}
                color={isSmallScreen ? 'chatbox-secondary' : 'chatbox-tertiary'}
                mr="xs"
                onClick={() => setShowSidebar(!showSidebar)}
              >
                {isSmallScreen ? <IconMenu2 /> : <IconLayoutSidebarLeftExpand />}
              </ActionIcon>
            </Flex>
          )}
          <Flex
            align="center"
            flex={1}
            className="min-w-0"
            {...(isSmallScreen ? { justify: 'center', pl: 28, pr: 8 } : {})}
          >
            <Text fw={600} size="18px" lineClamp={1}>
              {session.name}
            </Text>
          </Flex>
          <WindowControls className="-mr-3 ml-2" />
        </Flex>
      )}
      {!inAndroidAppShell && <Divider />}

      <BlockCodeCollapsedStateProvider defaultCollapsed={false}>
        <Box ref={messageListContainerRef} className="relative flex flex-1 flex-col min-h-0">
          <ScrollArea
            flex={1}
            ref={scrollAreaRef}
            type="auto"
            className={inAndroidAppShell ? 'yachiyo-android-message-list min-h-0' : undefined}
          >
            <Stack
              ref={scrollContentStackRef}
              gap={inAndroidAppShell ? 0 : 'sm'}
              maw={inAndroidAppShell ? 896 : 800}
              mx="auto"
              py={inAndroidAppShell ? 0 : 'md'}
              px={inAndroidAppShell ? 0 : 'md'}
              className="min-h-full"
            >
              {inAndroidAppShell && visibleMessages.length > 0 && (
                <div className="yachiyo-message-list-header-clearance" aria-hidden="true" />
              )}
              {visibleMessages.length === 0 &&
                (inAndroidAppShell ? (
                  <Stack align="center" justify="center" gap="sm" flex={1} className="yachiyo-chat-landing-slot">
                    <YachiyoChatLanding
                      selectedModel={model}
                      isSmallScreen={isSmallScreen || inAndroidAppShell}
                      onPickPrompt={handlePickStarterPrompt}
                    />
                  </Stack>
                ) : (
                  <Center py="xl">
                    <Stack align="center" gap="md">
                      {session.workingDirectory === TASK_DEFAULT_DIRECTORY ? (
                        <>
                          <Box
                            className="flex items-center justify-center rounded-full"
                            style={{ width: 72, height: 72, backgroundColor: 'var(--chatbox-background-secondary)' }}
                          >
                            <IconRocket size={48} className="text-[var(--mantine-color-dimmed)]" stroke={1.5} />
                          </Box>
                          <Text c="dimmed" size="md" ta="center">
                            {t('Send a message to start. Choose a working directory for file access.')}
                          </Text>
                        </>
                      ) : (
                        <>
                          <Box
                            className="flex items-center justify-center rounded-full"
                            style={{ width: 72, height: 72, backgroundColor: 'var(--chatbox-background-secondary)' }}
                          >
                            <IconFolder size={48} className="text-[var(--mantine-color-dimmed)]" stroke={1.5} />
                          </Box>
                          <Text c="dimmed" size="md" ta="center">
                            {inAndroidAppShell
                              ? mobileAgentConfig.deviceControlEnabled
                                ? t('描述你希望手机完成的事情，Agent 会观察界面并调用设备工具。')
                                : t('描述你希望完成的任务，Agent 可使用内部工具、Skills、MCP 和 Linux 沙箱。')
                              : t('Send a message to start working in this directory.')}
                          </Text>
                          <Text c="dimmed" size="xs" ta="center" className="font-mono">
                            {session.workingDirectory}
                          </Text>
                        </>
                      )}
                    </Stack>
                  </Center>
                ))}
              {visibleMessages.map((msg, index) => {
                const canRetry =
                  msg.role === 'assistant' &&
                  Boolean(msg.error) &&
                  !generating &&
                  visibleMessages.slice(0, index).some((candidate) => candidate.role === 'user')
                return inAndroidAppShell ? (
                  <Stack key={msg.id} gap={0}>
                    <TaskMessageRenderer
                      id={msg.id}
                      sessionId={session.linkedSessionId || session.id}
                      sessionName={linkedChat?.name || session.name}
                      sessionType="chat"
                      msg={msg}
                      buttonGroup={msg.role === 'assistant' ? 'copy-only' : 'none'}
                      readOnly
                      assistantAvatarKey={linkedChat?.assistantAvatarKey}
                      sessionPicUrl={linkedChat?.picUrl}
                    />
                    {canRetry && (
                      <Flex px="md" pb="xs">
                        <Button
                          variant="light"
                          color="red"
                          size="sm"
                          mih={44}
                          radius="xl"
                          leftSection={<IconReload size={15} />}
                          onClick={() => void handleRetryMessage(msg.id)}
                        >
                          {t('Retry')}
                        </Button>
                      </Flex>
                    )}
                  </Stack>
                ) : (
                  <TaskMessageBubble
                    key={msg.id}
                    message={msg}
                    sessionName={session.name}
                    onRetry={canRetry ? () => void handleRetryMessage(msg.id) : undefined}
                  />
                )
              })}
              {inAndroidAppShell && <div className="yachiyo-message-list-footer-clearance" aria-hidden="true" />}
            </Stack>
          </ScrollArea>
          {inAndroidAppShell && (
            <Transition mounted={!atBottom && visibleMessages.length > 0} transition="slide-up">
              {(transitionStyle) => (
                <ScrollToBottomButton inAndroidAppShell onClick={handleScrollToBottom} style={transitionStyle} />
              )}
            </Transition>
          )}
        </Box>
      </BlockCodeCollapsedStateProvider>

      <Box
        className={
          inAndroidAppShell ? 'yachiyo-chat-composer-wrapper relative shrink-0' : 'yachiyo-task-composer py-3 px-4 shrink-0'
        }
      >
        <Box maw={inAndroidAppShell ? undefined : 800} mx="auto">
          <Stack gap={4} className={inAndroidAppShell ? undefined : 'yachiyo-task-composer-panel'}>
            <InputBox
              key={session.id}
              ref={inputBoxRef}
              sessionType="chat"
              sessionId={session.linkedSessionId || session.id}
              taskId={session.id}
              generating={generating}
              model={model}
              fullWidth={!inAndroidAppShell}
              reasoningSettings={reasoningSettings}
              onReasoningStrengthChange={handleReasoningStrength}
              onSelectModel={handleSelectModel}
              onSubmit={handleSend}
              onStopGenerating={handleStop}
            />
            {!inAndroidAppShell && (
              <DesktopTaskComposerFooter
                session={session}
                model={model}
                onSelectDirectory={handleSelectDirectory}
                onReasoningStrength={handleReasoningStrength}
              />
            )}
          </Stack>
        </Box>
      </Box>
      {pendingRetry !== null && (
        <AdaptiveModal
          opened
          onClose={() => setPendingRetry(null)}
          title={t('Retry this turn?')}
          centered
          size="sm"
        >
          <Stack gap="sm">
            <Text size="sm">
              {t('Retrying this message will remove {{count}} subsequent message(s). Continue?', {
                count: pendingRetry.discardedCount,
              })}
            </Text>
            <AdaptiveModal.Actions>
              <Button variant="default" mih={44} onClick={() => setPendingRetry(null)}>
                {t('Cancel')}
              </Button>
              <Button
                color="red"
                mih={44}
                onClick={() => {
                  const targetId = pendingRetry.failedMessageId
                  setPendingRetry(null)
                  void executeRetryMessage(targetId)
                }}
              >
                {t('Retry')}
              </Button>
            </AdaptiveModal.Actions>
          </Stack>
        </AdaptiveModal>
      )}
      {pendingDirectory !== null && (
        <AdaptiveModal
          opened
          onClose={() => setPendingDirectory(null)}
          title={t('Switch Working Directory')}
          centered
          size="sm"
        >
          <Stack gap="sm">
            <Text size="sm">
              {t('Switching the working directory will clear the current task messages and reset the sandbox.')}
            </Text>
            <Text size="xs" c="dimmed" className="font-mono" style={{ overflowWrap: 'anywhere' }}>
              {pendingDirectory}
            </Text>
            <AdaptiveModal.Actions>
              <Button variant="default" onClick={() => setPendingDirectory(null)}>
                {t('Cancel')}
              </Button>
              <Button
                color="red"
                onClick={() => {
                  const target = pendingDirectory
                  setPendingDirectory(null)
                  if (target) void applyDirectoryChange(target)
                }}
              >
                {t('Switch')}
              </Button>
            </AdaptiveModal.Actions>
          </Stack>
        </AdaptiveModal>
      )}
    </Flex>
  )
}
