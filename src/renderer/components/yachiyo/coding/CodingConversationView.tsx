import { Alert, Button, Group, Loader, Text, Textarea } from '@mantine/core'
import { IconPlayerStop, IconRobot, IconSend, IconWand } from '@tabler/icons-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { createMessage, type Message, type MessageToolCallPart } from '@shared/types'
import { getMessageText } from '@shared/utils/message'
import Markdown from '@/components/Markdown'
import { cancelTaskGeneration, submitTaskMessage } from '@/stores/taskSessionActions'
import { useTaskSessionRecord } from '@/stores/taskSessionStore'
import { MessageProjectCards } from '../ProjectPreviewCard'
import { useAppleRubberBand } from '../useAppleRubberBand'
import {
  EMPTY_MESSAGES,
  formatCodingError,
  isTouchDeviceViewport,
  type QueuedAiPrompt,
  toolCallDisplayLabel,
  type WorkspaceTabId,
} from './coding-utils'

export function CodingConversationView({
  taskId,
  hasFailedBuild,
  queuedPrompt,
  onConsumeQueuedPrompt,
  onRequestBuildErrorPrompt,
  onSwitchTab,
}: {
  taskId: string
  hasFailedBuild: boolean
  queuedPrompt: QueuedAiPrompt | null
  onConsumeQueuedPrompt: () => void
  onRequestBuildErrorPrompt: () => Promise<string>
  onSwitchTab: (tab: WorkspaceTabId) => void
}) {
  const { t } = useTranslation()
  const { data: session } = useTaskSessionRecord(taskId)
  const [input, setInput] = useState('')
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState('')
  const viewportRef = useRef<HTMLDivElement>(null)
  const messagesRef = useRef<HTMLDivElement>(null)
  const shouldAutoScrollRef = useRef(true)
  const lastConsumedPromptIdRef = useRef('')
  useAppleRubberBand(viewportRef, messagesRef, { alwaysBounce: true })

  const messages = (session?.messages ?? EMPTY_MESSAGES) as readonly Message[]
  const lastMessage = messages[messages.length - 1]
  const isStreaming = Boolean(messages.some((item) => item.generating))
  const scrollTrigger = `${messages.length}:${lastMessage?.id ?? ''}:${lastMessage ? getMessageText(lastMessage).length : 0}:${lastMessage?.error ?? ''}:${lastMessage?.contentParts?.length ?? 0}`

  useEffect(() => {
    if (!scrollTrigger || !shouldAutoScrollRef.current) return
    requestAnimationFrame(() => {
      const viewport = viewportRef.current
      if (viewport && shouldAutoScrollRef.current) {
        viewport.scrollTop = viewport.scrollHeight
      }
    })
  }, [scrollTrigger])

  const dispatchText = useCallback(
    async (rawText: string) => {
      const trimmed = rawText.trim()
      if (!trimmed || sending || isStreaming) return
      setSending(true)
      setSendError('')
      shouldAutoScrollRef.current = true
      const message = createMessage('user', trimmed)
      setInput('')
      try {
        await submitTaskMessage(taskId, message, { needGenerating: true })
      } catch (reason) {
        setInput(trimmed)
        setSendError(formatCodingError(reason, t) || String(t('发送失败，请重试。')))
      } finally {
        setSending(false)
      }
    },
    [isStreaming, sending, t, taskId]
  )

  const handleStopGeneration = useCallback(async () => {
    await cancelTaskGeneration(taskId).catch(() => undefined)
  }, [taskId])

  useEffect(() => {
    if (!queuedPrompt || queuedPrompt.id === lastConsumedPromptIdRef.current) return
    lastConsumedPromptIdRef.current = queuedPrompt.id
    onConsumeQueuedPrompt()
    if (queuedPrompt.autoSend && !sending && !isStreaming) {
      void dispatchText(queuedPrompt.text)
    } else {
      setInput(queuedPrompt.text)
    }
  }, [dispatchText, isStreaming, onConsumeQueuedPrompt, queuedPrompt, sending])

  const quickPrompts = useMemo(
    () => [
      {
        id: 'fix-build',
        label: String(t('修复构建报错')),
        highlight: hasFailedBuild,
        action: async () => {
          const prompt = await onRequestBuildErrorPrompt()
          setInput(prompt)
        },
      },
      {
        id: 'mobile-fit',
        label: String(t('优化移动端适配')),
        highlight: false,
        action: () => {
          setInput(String(t('请检查当前项目的移动端响应式布局、触控目标和深浅色适配，并提出最小改动方案。')))
        },
      },
      {
        id: 'unit-tests',
        label: String(t('补充单元测试')),
        highlight: false,
        action: () => {
          setInput(String(t('请为当前项目的核心逻辑补充简洁可靠的单元测试，并说明运行方式。')))
        },
      },
      {
        id: 'explain-structure',
        label: String(t('解释项目结构')),
        highlight: false,
        action: () => {
          setInput(String(t('请概览当前项目的目录结构、入口文件、依赖与构建流程。')))
        },
      },
    ],
    [hasFailedBuild, onRequestBuildErrorPrompt, t]
  )

  const visiblePrompts = useMemo(() => {
    if (messages.length === 0) return quickPrompts
    if (hasFailedBuild) return quickPrompts.filter((chip) => chip.id === 'fix-build')
    return []
  }, [hasFailedBuild, messages.length, quickPrompts])

  return (
    <div className="coding-chat-pane">
      {isStreaming && (
        <div className="coding-stream-status" data-glass="chrome" role="status">
          <span className="coding-status-dot" data-tone="building" aria-hidden="true" />
          <span className="coding-stream-status-text">{t('AI 正在编写与分析…')}</span>
          <button type="button" className="coding-stream-stop" onClick={() => void handleStopGeneration()}>
            <IconPlayerStop size={13} aria-hidden="true" />
            <span>{t('停止')}</span>
          </button>
        </div>
      )}

      <div
        ref={viewportRef}
        className="coding-chat-scroll"
        onScroll={(event) => {
          const el = event.currentTarget
          shouldAutoScrollRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
        }}
      >
        <div ref={messagesRef} className="coding-chat-messages">
          {!messages.length && (
            <div className="coding-chat-empty">
              <div className="coding-chat-empty-mark" aria-hidden="true">
                <IconRobot size={24} />
              </div>
              <p>{t('开始与 Agent 对话，描述你要实现的功能。')}</p>
            </div>
          )}
          {messages.map((message, msgIndex) => {
            const text = getMessageText(message, true, false)
            const reasoningParts = (message.contentParts || []).filter((part) => part.type === 'reasoning')
            const toolCallParts = (message.contentParts || []).filter(
              (part): part is MessageToolCallPart => part.type === 'tool-call'
            )
            const previousUserMessage =
              message.role === 'assistant'
                ? messages
                    .slice(0, msgIndex)
                    .reverse()
                    .find((candidate) => candidate.role === 'user')
                : undefined
            return (
              <article key={message.id} className="coding-message" data-role={message.role}>
                {message.role === 'assistant' && (
                  <div className="coding-message-meta">
                    <span>{t('AI 编程助手')}</span>
                    {message.generating && <span className="coding-message-live-dot" aria-hidden="true" />}
                  </div>
                )}

                {reasoningParts.length > 0 && (
                  <details className="coding-reasoning-details">
                    <summary>{t('思考过程')}</summary>
                    <div className="coding-reasoning-body">
                      {reasoningParts.map((part, idx) => (
                        <Text key={`${message.id}-r-${idx}`} size="xs" c="dimmed" style={{ whiteSpace: 'pre-wrap' }}>
                          {part.text}
                        </Text>
                      ))}
                    </div>
                  </details>
                )}

                {toolCallParts.length > 0 && (
                  <div className="coding-tool-chips">
                    {toolCallParts.map((part) => {
                      const info = toolCallDisplayLabel(part, t)
                      const tone = part.state === 'error' ? 'failed' : part.state === 'result' ? 'ready' : 'building'
                      const stateLabel =
                        part.state === 'error' ? t('执行出错') : part.state === 'result' ? t('已完成') : t('执行中')
                      return (
                        <div key={part.toolCallId} className="coding-tool-chip" data-tone={tone}>
                          <i className="coding-status-dot" data-tone={tone} aria-hidden="true" />
                          <span className="coding-tool-chip-name">{info.label}</span>
                          <span className="coding-tool-chip-state">{stateLabel}</span>
                          {info.actionTab && info.actionLabelKey && part.state === 'result' && (
                            <button
                              type="button"
                              className="coding-tool-chip-link"
                              onClick={() => {
                                if (info.actionTab) onSwitchTab(info.actionTab)
                              }}
                            >
                              {t(info.actionLabelKey)}
                            </button>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}

                {text ? (
                  message.role === 'assistant' ? (
                    <div className="coding-message-markdown">
                      <Markdown uniqueId={message.id} generating={Boolean(message.generating)}>
                        {text}
                      </Markdown>
                    </div>
                  ) : (
                    <div className="coding-user-bubble">{text}</div>
                  )
                ) : message.generating ? (
                  <Text size="sm" c="dimmed">
                    {t('正在工作...')}
                  </Text>
                ) : null}

                {message.error && (
                  <Alert color="red" role="alert" mt="xs" className="coding-message-error">
                    <Group justify="space-between" align="center" gap="xs" wrap="wrap">
                      <Text size="xs" style={{ flex: '1 1 160px', minWidth: 0, overflowWrap: 'anywhere' }}>
                        {message.error}
                      </Text>
                      {previousUserMessage && !isStreaming && (
                        <Button
                          className="coding-chat-retry-btn"
                          size="compact-md"
                          variant="light"
                          color="red"
                          onClick={() => void dispatchText(getMessageText(previousUserMessage, true, false))}
                        >
                          {t('重试')}
                        </Button>
                      )}
                    </Group>
                  </Alert>
                )}

                <MessageProjectCards message={message} sessionName={session?.name} />
              </article>
            )
          })}
        </div>
      </div>

      {visiblePrompts.length > 0 && (
        <div
          className="coding-prompt-chips"
          role="group"
          aria-label={String(t('AI 编程'))}
          data-yachiyo-tab-swipe="block"
        >
          {visiblePrompts.map((chip) => (
            <button
              key={chip.id}
              type="button"
              className="coding-prompt-chip"
              data-glass="chrome"
              data-highlight={chip.highlight ? 'true' : 'false'}
              onClick={() => void chip.action()}
            >
              {chip.highlight && <IconWand size={13} aria-hidden="true" />}
              <span>{chip.label}</span>
            </button>
          ))}
        </div>
      )}

      {sendError && (
        <Alert color="red" role="alert" className="coding-inline-alert">
          <Group justify="space-between" align="center" gap="xs" wrap="nowrap">
            <Text size="xs" style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
              {sendError}
            </Text>
            <Button
              className="coding-chat-retry-btn"
              size="compact-md"
              variant="light"
              color="red"
              disabled={!input.trim() || sending || isStreaming}
              onClick={() => void dispatchText(input)}
            >
              {t('重试')}
            </Button>
          </Group>
        </Alert>
      )}

      <div className="coding-composer-shell" data-glass="chrome">
        <Textarea
          className="coding-composer-input"
          autosize
          minRows={1}
          maxRows={5}
          placeholder={String(t('描述要实现或修改的内容'))}
          value={input}
          onChange={(event) => setInput(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault()
              void dispatchText(input)
              return
            }
            if (event.key === 'Enter' && !event.shiftKey && !isTouchDeviceViewport()) {
              event.preventDefault()
              void dispatchText(input)
            }
          }}
        />
        {isStreaming ? (
          <button
            type="button"
            className="coding-composer-send coding-composer-stop"
            aria-label={String(t('停止生成'))}
            onClick={() => void handleStopGeneration()}
          >
            <IconPlayerStop size={18} aria-hidden="true" />
          </button>
        ) : (
          <button
            type="button"
            className="coding-composer-send"
            aria-label={String(t('发送'))}
            disabled={!input.trim() || sending}
            onClick={() => void dispatchText(input)}
          >
            {sending ? <Loader size={16} color="white" /> : <IconSend size={18} aria-hidden="true" />}
          </button>
        )}
      </div>
    </div>
  )
}
