import { ActionIcon, Box, Button, Center, Code, Collapse, Flex, Loader, ScrollArea, Stack, Text } from '@mantine/core'
import { TASK_DEFAULT_DIRECTORY } from '@shared/constants/task'
import type { Message } from '@shared/types'
import { formatNumber } from '@shared/utils'
import {
  IconArrowUp,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconFolder,
  IconLayoutSidebarLeftExpand,
  IconMenu2,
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
import { ImageInStorage } from '@/components/Image'
import InputBox, { type InputBoxPayload } from '@/components/InputBox'
import TokenCountMenu from '@/components/InputBox/TokenCountMenu'
import { ReasoningStrengthControl } from '@/components/ReasoningStrengthControl'
import WindowControls from '@/components/layout/WindowControls'
import { BlockCodeCollapsedStateProvider } from '@/components/Markdown'
import Markdown from '@/components/Markdown'
import DirectoryMenu from '@/components/task/DirectoryMenu'
import { useInAndroidAppShell } from '@/components/yachiyo/AndroidAppShellContext'
import { YachiyoChatLanding } from '@/components/yachiyo/YachiyoChatLanding'
import { getAgentSessionConfig } from '@/mobile/agent-session-config'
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
import { cancelTaskGeneration, isTaskGenerating, submitTaskMessage } from '@/stores/taskSessionActions'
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

function TaskSessionRoute() {
  const { taskId } = Route.useParams()
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { data: session, isFetching } = useTaskSessionRecord(taskId)

  useEffect(() => {
    taskSessionStore.getState().setCurrentTaskId(taskId)
  }, [taskId])

  if (isFetching && !session) {
    return (
      <Center h="100%">
        <Loader size="lg" />
      </Center>
    )
  }

  if (!session) {
    return (
      <Center h="100%">
        <Stack align="center" gap="md">
          <Text fw={600} size="lg">
            {t('Task not found')}
          </Text>
          <Button variant="outline" onClick={() => navigate({ to: '/task' })}>
            {t('Back to Tasks')}
          </Button>
        </Stack>
      </Center>
    )
  }

  return <TaskChat session={session} />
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

function TaskMessageBubble({ message, sessionName }: { message: Message; sessionName?: string }) {
  const { t } = useTranslation()
  const isUser = message.role === 'user'
  const hasContent = message.contentParts.some(
    (part) =>
      part.type === 'tool-call' ||
      part.type === 'image' ||
      (part.type === 'text' && Boolean((part as { type: 'text'; text?: string }).text))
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
      )}
    </Flex>
  )
}

function TaskChat({ session }: { session: NonNullable<ReturnType<typeof useTaskSessionRecord>['data']> }) {
  const modelRegistryVersion = useModelRegistryVersion()
  const inAndroidAppShell = useInAndroidAppShell()
  const mobileAgentConfig = getAgentSessionConfig(session.id)
  const { session: linkedChat } = useSession(session.linkedSessionId || null)

  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const scrollAreaRef = useRef<HTMLDivElement>(null)
  const shouldAutoScrollRef = useRef(true)
  const [pendingDirectory, setPendingDirectory] = useState<string | null>(null)
  const showSidebar = useUIStore((s) => s.showSidebar)
  const setShowSidebar = useUIStore((s) => s.setShowSidebar)
  const isSmallScreen = useIsSmallScreen()
  const { needRoomForMacWindowControls } = useNeedRoomForWinControls()
  const defaultChatModel = useSettingsStore((state) => state.defaultChatModel)

  const generating = session.messages.some((m) => m.generating)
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
    if (providerModelInfo?.contextWindow) {
      return providerModelInfo.contextWindow
    }

    if (model?.provider && model?.modelId) {
      const providerWindow = getProviderModelContextWindowSync(model.provider, model.modelId)
      if (providerWindow !== null) return providerWindow
    }

    // Fallback: provider-agnostic lookup (same as compaction detector)
    if (model?.modelId) return getModelContextWindowSync(model.modelId)
    return null
  }, [model?.modelId, model?.provider, providerModelInfo?.contextWindow, modelRegistryVersion])

  const tokenPercentage = useMemo(() => {
    if (!contextWindow || contextWindow <= 0) return null
    return Math.round((totalTokens / contextWindow) * 100)
  }, [totalTokens, contextWindow])

  const handleSelectModel = useCallback(
    async (provider: string, modelId: string) => {
      const updated = await updateTaskSession(session.id, {
        settings: { ...(session.settings || {}), provider, modelId },
      })
      if (updated) {
        queryClient.setQueryData([TASK_SESSION_QUERY_KEY, session.id], updated)
      }
      lastUsedModelStore.getState().setTaskModel(provider, modelId)
    },
    [session.id, session.settings, queryClient]
  )

  const handleReasoningStrength = useCallback(
    async (reasoningStrength: NonNullable<NonNullable<typeof session.settings>['reasoningStrength']>) => {
      const updated = await updateTaskSession(session.id, {
        settings: { ...(session.settings || {}), reasoningStrength },
      })
      if (updated) queryClient.setQueryData([TASK_SESSION_QUERY_KEY, session.id], updated)
    },
    [session.id, session.settings, queryClient]
  )

  const applyDirectoryChange = useCallback(
    async (path: string) => {
      if (path === session.workingDirectory) return
      platform.sandboxReset?.()
      const updated = await updateTaskSession(session.id, {
        workingDirectory: path,
        messages: [],
      })
      if (updated) {
        queryClient.setQueryData([TASK_SESSION_QUERY_KEY, session.id], updated)
      }
    },
    [session.id, session.workingDirectory, queryClient]
  )

  const handleSelectDirectory = useCallback(
    async (path: string) => {
      if (path === session.workingDirectory) return
      if (session.messages.length > 0) {
        setPendingDirectory(path)
        return
      }
      await applyDirectoryChange(path)
    },
    [applyDirectoryChange, session.messages.length, session.workingDirectory]
  )

  const handleSend = useCallback(
    async ({ constructedMessage, needGenerating, onUserMessageReady }: InputBoxPayload) => {
      if (generating) return
      shouldAutoScrollRef.current = true
      await submitTaskMessage(session.id, constructedMessage, { needGenerating, onUserMessageReady })
    },
    [generating, session.id]
  )

  const handleStop = useCallback(() => {
    void cancelTaskGeneration(session.id)
    return true
  }, [session.id])

  useEffect(() => {
    if (!isTaskGenerating() && session.messages.some((m) => m.generating)) {
      void cancelTaskGeneration(session.id)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session.id])

  useEffect(() => {
    const viewport = scrollAreaRef.current?.querySelector(
      '[data-radix-scroll-area-viewport], .mantine-ScrollArea-viewport'
    )
    if (!viewport) return
    const onScroll = () => {
      const distanceFromBottom = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight
      shouldAutoScrollRef.current = distanceFromBottom < 80
    }
    viewport.addEventListener('scroll', onScroll, { passive: true })
    return () => viewport.removeEventListener('scroll', onScroll)
  }, [])

  useEffect(() => {
    if (!shouldAutoScrollRef.current) return
    requestAnimationFrame(() => {
      if (scrollAreaRef.current && shouldAutoScrollRef.current) {
        const viewport = scrollAreaRef.current.querySelector(
          '[data-radix-scroll-area-viewport], .mantine-ScrollArea-viewport'
        )
        if (viewport) {
          viewport.scrollTop = viewport.scrollHeight
        }
      }
    })
  }, [session.messages])

  useEffect(() => {
    const element = scrollAreaRef.current
    if (!element || !inAndroidAppShell) return
    const header = element.closest('.yachiyo-mobile-shell')?.querySelector('.yachiyo-mobile-header-drawer')
    // Match ordinary chat's header clearance, including the expanded Agent controls.
    const measure = () => {
      const overlap = header
        ? Math.max(0, header.getBoundingClientRect().bottom - element.getBoundingClientRect().top + 10)
        : 0
      element.style.setProperty('--yachiyo-message-header-clearance', `${overlap}px`)
    }
    measure()
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure)
    observer?.observe(element)
    if (header) observer?.observe(header)
    window.addEventListener('resize', measure)
    window.addEventListener('orientationchange', measure)
    window.visualViewport?.addEventListener('resize', measure)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', measure)
      window.removeEventListener('orientationchange', measure)
      window.visualViewport?.removeEventListener('resize', measure)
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
      className={inAndroidAppShell ? 'flex flex-col h-full overflow-hidden' : 'yachiyo-task-chat overflow-hidden'}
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
        <ScrollArea
          flex={1}
          ref={scrollAreaRef}
          type="auto"
          className={inAndroidAppShell ? 'yachiyo-android-message-list min-h-0' : undefined}
        >
          <Stack
            gap={inAndroidAppShell ? 0 : 'sm'}
            maw={inAndroidAppShell ? 896 : 800}
            mx="auto"
            py={inAndroidAppShell ? 0 : 'md'}
            px={inAndroidAppShell ? 0 : 'md'}
            className="min-h-full"
          >
            {inAndroidAppShell && <div className="yachiyo-message-list-header-clearance" aria-hidden="true" />}
            {visibleMessages.length === 0 &&
              (inAndroidAppShell ? (
                <Stack align="center" justify="center" gap="sm" flex={1} className="yachiyo-chat-landing-slot">
                  <YachiyoChatLanding />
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
            {visibleMessages.map((msg) =>
              inAndroidAppShell ? (
                <TaskMessageRenderer
                  key={msg.id}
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
              ) : (
                <TaskMessageBubble key={msg.id} message={msg} sessionName={session.name} />
              )
            )}
          </Stack>
        </ScrollArea>
      </BlockCodeCollapsedStateProvider>

      <Box className={inAndroidAppShell ? 'relative shrink-0' : 'yachiyo-task-composer py-3 px-4 shrink-0'}>
        <Box maw={inAndroidAppShell ? undefined : 800} mx="auto">
          <Stack gap={4} className={inAndroidAppShell ? undefined : 'yachiyo-task-composer-panel'}>
            <InputBox
              sessionType="chat"
              sessionId={session.linkedSessionId || session.id}
              generating={generating}
              model={model}
              fullWidth={!inAndroidAppShell}
              reasoningSettings={{ ...session.settings, provider: model?.provider, modelId: model?.modelId }}
              onReasoningStrengthChange={handleReasoningStrength}
              onSelectModel={handleSelectModel}
              onSubmit={handleSend}
              onStopGenerating={handleStop}
            />
            {!inAndroidAppShell && (
              <Flex align="center" justify="space-between" wrap="wrap" gap="xs">
                <DirectoryMenu currentDirectory={session.workingDirectory} onSelect={handleSelectDirectory} />
                <Flex align="center" gap={4} wrap="wrap">
                  <ReasoningStrengthControl settings={session.settings} onChange={handleReasoningStrength} compact />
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
            )}
          </Stack>
        </Box>
      </Box>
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
