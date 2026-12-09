import NiceModal from '@ebay/nice-modal-react'
import { Box, Button, Loader } from '@mantine/core'
import type { Message, ModelProvider } from '@shared/types'
import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useStore } from 'zustand'
import MessageList, { type MessageListRef } from '@/components/chat/MessageList'
import { ErrorBoundary } from '@/components/common/ErrorBoundary'
import InputBox, { type InputBoxRef } from '@/components/InputBox/InputBox'
import Header from '@/components/layout/Header'
import Page from '@/components/layout/Page'
import ThreadHistoryDrawer from '@/components/session/ThreadHistoryDrawer'
import { useInAndroidAppShell } from '@/components/yachiyo/AndroidAppShellContext'
import { attachAppleRubberBand } from '@/components/yachiyo/useAppleRubberBand'
import { YachiyoChatLanding } from '@/components/yachiyo/YachiyoChatLanding'
import { useIsSmallScreen } from '@/hooks/useScreenChange'
import { updateSession as updateSessionStore, useSession } from '@/stores/chatStore'
import { lastUsedModelStore } from '@/stores/lastUsedModelStore'
import { modifyMessage, submitNewUserMessage } from '@/stores/session/messages'
import { removeCurrentThread, startNewThread } from '@/stores/session/threads'
import { getAllMessageList } from '@/stores/sessionHelpers'

export const Route = createFileRoute('/session/$sessionId')({
  component: RouteComponent,
})

function RouteComponent() {
  const { t } = useTranslation()
  const { sessionId: currentSessionId } = Route.useParams()
  const navigate = useNavigate()
  const isSmallScreen = useIsSmallScreen()
  const inAndroidAppShell = useInAndroidAppShell()
  const { session: currentSession, isPending, isFetching, isError, refetch } = useSession(currentSessionId)
  const setLastUsedChatModel = useStore(lastUsedModelStore, (state) => state.setChatModel)
  const setLastUsedPictureModel = useStore(lastUsedModelStore, (state) => state.setPictureModel)

  const currentMessageList = useMemo(() => (currentSession ? getAllMessageList(currentSession) : []), [currentSession])
  const hasVisibleMessages = useMemo(
    () => currentMessageList.some((m: Message) => m.role !== 'system'),
    [currentMessageList]
  )
  const lastGeneratingMessage = useMemo(
    () => currentMessageList.find((m: Message) => m.generating),
    [currentMessageList]
  )

  const messageListRef = useRef<MessageListRef>(null)
  const inputBoxRef = useRef<InputBoxRef>(null)
  const [landingScrollerEl, setLandingScrollerEl] = useState<HTMLDivElement | null>(null)
  const [landingContentEl, setLandingContentEl] = useState<HTMLDivElement | null>(null)

  useEffect(() => {
    if (hasVisibleMessages || !(inAndroidAppShell || isSmallScreen) || !landingScrollerEl || !landingContentEl) return
    return attachAppleRubberBand(landingScrollerEl, landingContentEl, {
      allowTop: true,
      allowBottom: true,
      alwaysBounce: true,
    })
  }, [hasVisibleMessages, inAndroidAppShell, isSmallScreen, landingScrollerEl, landingContentEl])

  const handlePickStarterPrompt = useCallback((prompt: string) => {
    inputBoxRef.current?.setInput(prompt)
  }, [])
  // Keep latest session & generating message in refs so InputBox callback props remain
  // referentially stable across 30–80 tok/s streaming ticks, preserving memo(InputBox).
  const currentSessionRef = useRef(currentSession)
  currentSessionRef.current = currentSession
  const lastGeneratingMessageRef = useRef(lastGeneratingMessage)
  lastGeneratingMessageRef.current = lastGeneratingMessage

  const goHome = useCallback(() => {
    navigate({ to: '/', replace: true })
  }, [navigate])

  const sessionProvider = currentSession?.settings?.provider
  const sessionModelId = currentSession?.settings?.modelId
  const sessionType = currentSession?.type

  // currentSession变化时（包括session settings变化），存下当前的settings作为新Session的默认值
  useEffect(() => {
    if (!sessionProvider || !sessionModelId) return
    if (sessionType === 'chat') {
      setLastUsedChatModel(sessionProvider, sessionModelId)
    } else if (sessionType === 'picture') {
      setLastUsedPictureModel(sessionProvider, sessionModelId)
    }
  }, [sessionProvider, sessionModelId, sessionType, setLastUsedChatModel, setLastUsedPictureModel])

  const onSelectModel = useCallback((provider: ModelProvider, modelId: string) => {
    const session = currentSessionRef.current
    if (!session) {
      return
    }
    void updateSessionStore(session.id, {
      settings: {
        ...(session.settings || {}),
        provider,
        modelId,
      },
    })
  }, [])

  const onStartNewThread = useCallback(() => {
    const session = currentSessionRef.current
    if (!session) {
      return false
    }
    void startNewThread(session.id)
    return true
  }, [])

  const onRollbackThread = useCallback(() => {
    const session = currentSessionRef.current
    if (!session) {
      return false
    }
    void removeCurrentThread(session.id)
    return true
  }, [])

  const onSubmit = useCallback(
    async ({
      constructedMessage,
      needGenerating = true,
      onUserMessageReady,
    }: {
      constructedMessage: Message
      needGenerating?: boolean
      onUserMessageReady?: () => void
    }) => {
      messageListRef.current?.setIsNewMessage(true)

      const session = currentSessionRef.current
      if (!session) {
        return
      }
      // Use 'auto' instead of 'instant' (Chromium 83-107 throws TypeError on behavior: 'instant').
      messageListRef.current?.scrollToBottom('auto')

      await submitNewUserMessage(session.id, {
        newUserMsg: constructedMessage,
        needGenerating,
        onUserMessageReady,
      })
    },
    []
  )

  const onClickSessionSettings = useCallback(() => {
    const session = currentSessionRef.current
    if (!session) {
      return false
    }
    void NiceModal.show('session-settings', {
      session,
    })
    return true
  }, [])

  const onStopGenerating = useCallback(() => {
    const session = currentSessionRef.current
    if (!session) {
      return false
    }
    const generatingMsg = lastGeneratingMessageRef.current
    if (generatingMsg?.generating) {
      generatingMsg.cancel?.()
      const finalizedParts = (generatingMsg.contentParts || []).map((part) =>
        part.type === 'tool-call' && part.state === 'call'
          ? { ...part, state: 'error' as const, result: { error: 'Generation stopped' } }
          : part
      )
      void modifyMessage(
        session.id,
        {
          ...generatingMsg,
          generating: false,
          cancel: undefined,
          status: [],
          contentParts: finalizedParts,
        },
        true
      )
    }
    return true
  }, [])

  const model = useMemo(() => {
    if (!sessionModelId || !sessionProvider) {
      return undefined
    }
    return {
      provider: sessionProvider,
      modelId: sessionModelId,
    }
  }, [sessionProvider, sessionModelId])

  return currentSession ? (
    <div className="yachiyo-chat-session-shell flex flex-col h-full">
      <Header session={currentSession} />

      {hasVisibleMessages ? (
        /* MessageList 设置 key，确保每个 session 对应新的 MessageList 实例 */
        <MessageList ref={messageListRef} key={`message-list${currentSessionId}`} currentSession={currentSession} />
      ) : (
        <div
          ref={setLandingScrollerEl}
          className={
            inAndroidAppShell
              ? 'yachiyo-chat-landing-slot flex flex-1 min-h-0 flex-col overflow-y-auto'
              : 'flex flex-1 min-h-0 flex-col overflow-y-auto'
          }
        >
          <div ref={setLandingContentEl} className="flex flex-1 flex-col items-center justify-center">
            <YachiyoChatLanding
              selectedModel={model}
              isSmallScreen={isSmallScreen || inAndroidAppShell}
              onPickPrompt={handlePickStarterPrompt}
            />
          </div>
          {inAndroidAppShell && <div className="yachiyo-message-list-footer-clearance shrink-0" aria-hidden="true" />}
        </div>
      )}

      <Box className="yachiyo-chat-composer-wrapper relative shrink-0">
        {/* <ScrollButtons /> */}
        <ErrorBoundary name="session-inputbox">
          <InputBox
            ref={inputBoxRef}
            key={`input-box${currentSession.id}`}
            sessionId={currentSession.id}
            sessionType={currentSession.type}
            model={model}
            onStartNewThread={onStartNewThread}
            onRollbackThread={onRollbackThread}
            onSelectModel={onSelectModel}
            onClickSessionSettings={onClickSessionSettings}
            generating={!!lastGeneratingMessage}
            onSubmit={onSubmit}
            onStopGenerating={onStopGenerating}
          />
        </ErrorBoundary>
      </Box>
      <ThreadHistoryDrawer session={currentSession} />
    </div>
  ) : isPending || isFetching ? (
    <div
      className="yachiyo-chat-session-shell flex h-full flex-col items-center justify-center px-4"
      style={{
        paddingTop: 'calc(var(--yachiyo-header-height, 56px) + 16px)',
        paddingBottom: 'calc(var(--yachiyo-dock-height, 74px) + 16px)',
      }}
    >
      <Loader size="sm" color="chatbox-brand" />
    </div>
  ) : isError ? (
    <Page title="">
      <div
        className="flex flex-1 flex-col items-center justify-center min-h-[60vh] px-4 text-center"
        style={{
          paddingTop: 'calc(var(--yachiyo-header-height, 56px) + 16px)',
          paddingBottom: 'calc(var(--yachiyo-dock-height, 74px) + 16px)',
        }}
      >
        <div className="mb-4 text-xl font-semibold text-chatbox-tint-primary">{t('Failed to load')}</div>
        <div className="flex items-center">
          <Button variant="filled" radius="xl" mih={44} className="mr-3" onClick={() => void refetch()}>
            {t('Retry')}
          </Button>
          <Button variant="outline" radius="xl" mih={44} onClick={goHome}>
            {t('Back to HomePage')}
          </Button>
        </div>
      </div>
    </Page>
  ) : (
    <Page title="">
      <div
        className="flex flex-1 flex-col items-center justify-center min-h-[60vh] px-4 text-center"
        style={{
          paddingTop: 'calc(var(--yachiyo-header-height, 56px) + 16px)',
          paddingBottom: 'calc(var(--yachiyo-dock-height, 74px) + 16px)',
        }}
      >
        <div className="mb-4 text-2xl font-semibold text-chatbox-tint-primary">{t('Conversation not found')}</div>
        <Button variant="outline" radius="xl" mih={44} onClick={goHome}>
          {t('Back to HomePage')}
        </Button>
      </div>
    </Page>
  )
}
