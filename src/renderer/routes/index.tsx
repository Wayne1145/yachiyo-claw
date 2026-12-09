import NiceModal from '@ebay/nice-modal-react'
import { ActionIcon, Button, Stack, Text } from '@mantine/core'
import { createMessage, type ReasoningStrength, type Session } from '@shared/types'
import { IconX } from '@tabler/icons-react'
import { createFileRoute } from '@tanstack/react-router'
import { zodValidator } from '@tanstack/zod-adapter'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { z } from 'zod'
import { ScalableIcon } from '@/components/common/ScalableIcon'
import InputBox, { type InputBoxPayload, type InputBoxRef } from '@/components/InputBox/InputBox'
import Page from '@/components/layout/Page'
import { useInAndroidAppShell } from '@/components/yachiyo/AndroidAppShellContext'
import { clearAndroidRetainedState } from '@/components/yachiyo/android-retained-state'
import { attachAppleRubberBand } from '@/components/yachiyo/useAppleRubberBand'
import { YachiyoChatLanding } from '@/components/yachiyo/YachiyoChatLanding'
import { useIsSmallScreen } from '@/hooks/useScreenChange'
import { DEFAULT_CHARACTER, getSessionCharacter } from '@/mobile/character-profiles'
import { navigateToSettings } from '@/modals/Settings'
import { createSession as createSessionStore } from '@/stores/chatStore'
import { switchCurrentSession } from '@/stores/session/crud'
import { submitNewUserMessage } from '@/stores/session/messages'
import { initEmptyChatSession } from '@/stores/sessionHelpers'
import { useSettingsStore } from '@/stores/settingsStore'
import { uiStore, useUIStore } from '@/stores/uiStore'
import '@/static/Block.css'

const CHARACTER_SESSION_MAP_KEY = 'yachiyo.character.sessions.v1'

const LazyMessageLayoutSelector = lazy(() =>
  import('@/components/common/MessageLayoutPreview').then((module) => ({ default: module.MessageLayoutSelector }))
)

function transferNewSessionCharacterBinding(targetSessionId: string): void {
  try {
    const map = JSON.parse(localStorage.getItem(CHARACTER_SESSION_MAP_KEY) || '{}') as Record<string, string>
    const newCharacterId = map.new
    if (!newCharacterId) return
    delete map.new
    map[targetSessionId] = newCharacterId
    localStorage.setItem(CHARACTER_SESSION_MAP_KEY, JSON.stringify(map))
    window.dispatchEvent(new Event('yachiyo-session-character-changed'))
  } catch {
    // Ignore storage errors on restricted environments
  }
}

export const Route = createFileRoute('/')({
  component: Index,
  validateSearch: zodValidator(
    z.object({
      settings: z.string().optional(),
    })
  ),
})

function Index() {
  const { t } = useTranslation()
  const isSmallScreen = useIsSmallScreen()
  const inAndroidAppShell = useInAndroidAppShell()
  const messageLayout = useSettingsStore((s) => s.messageLayout)
  const [tempMessageLayout, setTempMessageLayout] = useState<'left' | 'bubble' | undefined>(undefined)
  const [isLeavingLanding, setIsLeavingLanding] = useState(false)

  const setSettings = useSettingsStore((s) => s.setSettings)
  const newSessionState = useUIStore((s) => s.newSessionState)
  const setNewSessionState = useUIStore((s) => s.setNewSessionState)
  const addSessionKnowledgeBase = useUIStore((s) => s.addSessionKnowledgeBase)
  const setSessionWebBrowsing = useUIStore((s) => s.setSessionWebBrowsing)
  const clearSessionWebBrowsing = useUIStore((s) => s.clearSessionWebBrowsing)
  const inputBoxRef = useRef<InputBoxRef>(null)
  const [landingScrollerEl, setLandingScrollerEl] = useState<HTMLDivElement | null>(null)
  const [landingContentEl, setLandingContentEl] = useState<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!(inAndroidAppShell || isSmallScreen) || !landingScrollerEl || !landingContentEl) return
    return attachAppleRubberBand(landingScrollerEl, landingContentEl, {
      allowTop: true,
      allowBottom: true,
      alwaysBounce: true,
    })
  }, [inAndroidAppShell, isSmallScreen, landingScrollerEl, landingContentEl])

  const [session, setSession] = useState<Session>({
    id: 'new',
    ...initEmptyChatSession(),
  })

  const selectedModel = useMemo(() => {
    if (session.settings?.provider && session.settings?.modelId) {
      return {
        provider: session.settings.provider,
        modelId: session.settings.modelId,
      }
    }
  }, [session.settings?.provider, session.settings?.modelId])

  const handlePickStarterPrompt = useCallback((prompt: string) => {
    inputBoxRef.current?.setInput(prompt)
  }, [])

  const handleReasoningStrengthChange = useCallback((reasoningStrength: ReasoningStrength) => {
    setSession((old) => ({
      ...old,
      settings: {
        ...(old.settings || {}),
        reasoningStrength,
      },
    }))
  }, [])

  const handleSubmit = useCallback(
    async ({ constructedMessage, needGenerating = true, onUserMessageReady }: InputBoxPayload) => {
      setIsLeavingLanding(true)
      try {
        const selectedNewCharacter = getSessionCharacter('new')
        const initialMessages =
          selectedNewCharacter.id !== DEFAULT_CHARACTER.id
            ? [
                createMessage('system', selectedNewCharacter.prompt),
                ...session.messages.filter((message) => message.role !== 'system'),
              ]
            : session.messages

        const newSession = await createSessionStore({
          name: session.name,
          type: 'chat',
          assistantAvatarKey: session.assistantAvatarKey,
          picUrl: session.picUrl,
          backgroundImage: session.backgroundImage,
          messages: initialMessages,
          settings: session.settings,
        })

        // Transfer character binding from "new" draft to the real session
        transferNewSessionCharacterBinding(newSession.id)

        // Transfer knowledge base from newSessionState to the actual session
        if (newSessionState.knowledgeBase) {
          addSessionKnowledgeBase(newSession.id, newSessionState.knowledgeBase)
          // Clear newSessionState after transfer
          setNewSessionState({})
        }

        // Transfer web browsing setting from "new" session to the actual session
        const newSessionWebBrowsing = uiStore.getState().sessionWebBrowsingMap.new
        if (newSessionWebBrowsing !== undefined) {
          setSessionWebBrowsing(newSession.id, newSessionWebBrowsing)
          clearSessionWebBrowsing('new')
        }

        // Clear the 'new' composer draft synchronously BEFORE switchCurrentSession unmounts Index
        // so returning to `/` never resurrects the sent text as a ghost draft.
        inputBoxRef.current?.clearDraft()
        clearAndroidRetainedState('input-box:new')
        localStorage.removeItem('new-chat')
        switchCurrentSession(newSession.id)

        void submitNewUserMessage(newSession.id, {
          newUserMsg: constructedMessage,
          needGenerating,
          onUserMessageReady,
        }).catch((error) => {
          console.error('Failed to submit first user message:', error)
        })
      } catch (error) {
        setIsLeavingLanding(false)
        throw error
      }
    },
    [
      session,
      addSessionKnowledgeBase,
      newSessionState.knowledgeBase,
      setNewSessionState,
      setSessionWebBrowsing,
      clearSessionWebBrowsing,
    ]
  )

  const onSelectModel = useCallback((p: string, m: string) => {
    setSession((old) => ({
      ...old,
      settings: {
        ...(old.settings || {}),
        provider: p,
        modelId: m,
      },
    }))
  }, [])

  const onClickSessionSettings = useCallback(async () => {
    const res: Session = await NiceModal.show('session-settings', {
      session,
      disableAutoSave: true,
    })
    if (res) {
      setSession((old) => ({
        ...old,
        ...res,
      }))
    }
    return true
  }, [session])

  return (
    <Page title="">
      <div className={inAndroidAppShell ? 'yachiyo-chat-session-shell p-0 flex flex-col h-full' : 'p-0 flex flex-col h-full'}>
        {inAndroidAppShell || messageLayout ? (
          <Stack
            ref={setLandingScrollerEl}
            align="center"
            justify="center"
            gap="sm"
            flex={1}
            className={inAndroidAppShell ? 'yachiyo-chat-landing-slot' : undefined}
          >
            <div ref={setLandingContentEl} className="flex flex-1 flex-col items-center justify-center w-full">
              <YachiyoChatLanding
                selectedModel={selectedModel}
                isSmallScreen={isSmallScreen || inAndroidAppShell}
                onPickPrompt={handlePickStarterPrompt}
                exiting={isLeavingLanding}
              />
            </div>
          </Stack>
        ) : (
          <Stack align="center" justify="center" gap="sm" flex={1} p="sm">
            <Stack
              align="center"
              justify="center"
              gap="lg"
              w={isSmallScreen ? '100%' : '80%'}
              maw={386}
              p="xl"
              className="border border-solid border-chatbox-border-primary rounded-lg relative"
            >
              <div className="absolute top-0 right-0">
                <ActionIcon
                  variant="transparent"
                  color="chatbox-tertiary"
                  m={10}
                  onClick={() => setSettings({ messageLayout: 'left' })}
                >
                  <ScalableIcon icon={IconX} size={20} className="text-chatbox-tint-tertiary" />
                </ActionIcon>
              </div>
              <Text size="md" fw="600">
                {t('Message Layout')}
              </Text>
              <Stack gap="sm">
                <Suspense fallback={null}>
                  <LazyMessageLayoutSelector
                    w="100%"
                    size="sm"
                    value={tempMessageLayout || 'left'}
                    onValueChange={(val) => setTempMessageLayout(val)}
                  />
                </Suspense>

                <Text size="xs" c="chatbox-secondary">
                  {t('You can change this setting later in Settings → ')}
                  <a className="cursor-pointer !text-chatbox-tint-brand" onClick={() => navigateToSettings('chat')}>
                    {t('Conversation Settings')}
                  </a>
                </Text>
              </Stack>

              <Button
                variant="filled"
                size="md"
                className="w-full"
                onClick={() => setSettings({ messageLayout: tempMessageLayout || 'left' })}
              >
                {t('Save')}
              </Button>
            </Stack>
          </Stack>
        )}

        {inAndroidAppShell && <div className="yachiyo-message-list-footer-clearance shrink-0" aria-hidden="true" />}

        <div className="yachiyo-chat-composer-wrapper relative shrink-0">
          <Stack gap="sm">
            <InputBox
              ref={inputBoxRef}
              sessionType="chat"
              sessionId="new"
              model={selectedModel}
              reasoningSettings={session.settings}
              onReasoningStrengthChange={handleReasoningStrengthChange}
              onSelectModel={onSelectModel}
              onClickSessionSettings={onClickSessionSettings}
              onSubmit={handleSubmit}
            />
          </Stack>
        </div>
      </div>
    </Page>
  )
}
