import NiceModal from '@ebay/nice-modal-react'
import { ActionIcon, Button, Stack, Text, Title } from '@mantine/core'
import { SystemProviders } from '@shared/defaults'
import type { Session } from '@shared/types'
import {
  IconCircleCheckFilled,
  IconCode,
  IconCompass,
  IconListDetails,
  IconPencil,
  IconX,
} from '@tabler/icons-react'
import { createFileRoute } from '@tanstack/react-router'
import { zodValidator } from '@tanstack/zod-adapter'
import { memo, useCallback, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { z } from 'zod'
import { MessageLayoutSelector } from '@/components/common/MessageLayoutPreview'
import { ScalableIcon } from '@/components/common/ScalableIcon'
import InputBox, { type InputBoxPayload, type InputBoxRef } from '@/components/InputBox/InputBox'
import Page from '@/components/layout/Page'
import { useInAndroidAppShell } from '@/components/yachiyo/AndroidAppShellContext'
import { YachiyoMark } from '@/components/yachiyo/YachiyoMark'
import { useIsSmallScreen } from '@/hooks/useScreenChange'
import { navigateToSettings } from '@/modals/Settings'
import { createSession as createSessionStore } from '@/stores/chatStore'
import { switchCurrentSession } from '@/stores/session/crud'
import { submitNewUserMessage } from '@/stores/session/messages'
import { initEmptyChatSession } from '@/stores/sessionHelpers'
import { useSettingsStore } from '@/stores/settingsStore'
import { uiStore, useUIStore } from '@/stores/uiStore'
import '@/static/Block.css'

export const Route = createFileRoute('/')({
  component: Index,
  validateSearch: zodValidator(
    z.object({
      settings: z.string().optional(),
    })
  ),
})

type StarterPrompt = {
  id: string
  label: string
  prompt: string
  icon: typeof IconListDetails
}

function getTimeGreetingKey(): 'Good morning' | 'Good afternoon' | 'Good evening' {
  const hour = new Date().getHours()
  if (hour >= 5 && hour < 12) return 'Good morning'
  if (hour >= 12 && hour < 18) return 'Good afternoon'
  return 'Good evening'
}

const WelcomeCanvas = memo(
  ({
    selectedModel,
    isSmallScreen,
    onPickPrompt,
  }: {
    selectedModel?: { provider: string; modelId: string }
    isSmallScreen: boolean
    onPickPrompt: (prompt: string) => void
  }) => {
    const { t } = useTranslation()
    const defaultModel = useSettingsStore((state) => state.defaultChatModel)
    const customProviders = useSettingsStore((state) => state.customProviders)

    const activeProviderId = selectedModel?.provider ?? defaultModel?.provider
    const activeModelId = selectedModel?.modelId ?? defaultModel?.model
    const providerName = useMemo(() => {
      if (!activeProviderId) return undefined
      return (
        [...SystemProviders(), ...(customProviders || [])].find((provider) => provider.id === activeProviderId)?.name ||
        activeProviderId
      )
    }, [activeProviderId, customProviders])

    const greetingKey = useMemo(() => getTimeGreetingKey(), [])
    const starterPrompts = useMemo<StarterPrompt[]>(
      () => [
        {
          id: 'clarify',
          label: t('Clarify notes'),
          prompt: t('Organize these rough thoughts into clear takeaways and next steps:\n'),
          icon: IconListDetails,
        },
        {
          id: 'code',
          label: t('Write code'),
          prompt: t('Help me implement this cleanly and explain the key design choices:\n'),
          icon: IconCode,
        },
        {
          id: 'polish',
          label: t('Polish writing'),
          prompt: t('Refine the following text so it reads clearly and concisely:\n'),
          icon: IconPencil,
        },
        {
          id: 'explain',
          label: t('Deep dive'),
          prompt: t('Break down this topic step by step with a concrete example:\n'),
          icon: IconCompass,
        },
      ],
      [t]
    )

    return (
      <div className="yachiyo-chat-landing yachiyo-welcome-canvas">
        <YachiyoMark size={isSmallScreen ? 46 : 52} />
        <div className="yachiyo-welcome-header">
          <Title order={1} className="yachiyo-welcome-title">
            {t(greetingKey)}
          </Title>
          <Text className="yachiyo-welcome-subtitle">{t('What can I help you with today?')}</Text>
        </div>

        {activeProviderId && activeModelId && (
          <div className="yachiyo-model-status">
            <IconCircleCheckFilled size={15} aria-hidden="true" />
            <span>{t(providerName || activeProviderId)}</span>
            <span aria-hidden="true">·</span>
            <span>{activeModelId}</span>
          </div>
        )}

        <div className="yachiyo-welcome-prompts" role="group" aria-label={String(t('Starter prompts'))}>
          {starterPrompts.map((item) => {
            const PromptIcon = item.icon
            return (
              <button
                key={item.id}
                type="button"
                className="yachiyo-welcome-prompt-pill"
                data-starter-prompt={item.id}
                onClick={() => onPickPrompt(item.prompt)}
              >
                <span className="yachiyo-welcome-prompt-icon" aria-hidden="true">
                  <PromptIcon size={14} stroke={1.9} />
                </span>
                <span className="yachiyo-welcome-prompt-text">{item.label}</span>
              </button>
            )
          })}
        </div>
      </div>
    )
  }
)

function Index() {
  const { t } = useTranslation()
  const isSmallScreen = useIsSmallScreen()
  const inAndroidAppShell = useInAndroidAppShell()
  const messageLayout = useSettingsStore((s) => s.messageLayout)
  const [tempMessageLayout, setTempMessageLayout] = useState<'left' | 'bubble' | undefined>(undefined)

  const setSettings = useSettingsStore((s) => s.setSettings)
  const newSessionState = useUIStore((s) => s.newSessionState)
  const setNewSessionState = useUIStore((s) => s.setNewSessionState)
  const addSessionKnowledgeBase = useUIStore((s) => s.addSessionKnowledgeBase)
  const setSessionWebBrowsing = useUIStore((s) => s.setSessionWebBrowsing)
  const clearSessionWebBrowsing = useUIStore((s) => s.clearSessionWebBrowsing)
  const inputBoxRef = useRef<InputBoxRef>(null)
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

  const handleSubmit = useCallback(
    async ({ constructedMessage, needGenerating = true, onUserMessageReady }: InputBoxPayload) => {
      const newSession = await createSessionStore({
        name: session.name,
        type: 'chat',
        assistantAvatarKey: session.assistantAvatarKey,
        picUrl: session.picUrl,
        backgroundImage: session.backgroundImage,
        messages: session.messages,
        settings: session.settings,
      })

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

      switchCurrentSession(newSession.id)
      localStorage.removeItem('new-chat')

      void submitNewUserMessage(newSession.id, {
        newUserMsg: constructedMessage,
        needGenerating,
        onUserMessageReady,
      }).catch((error) => {
        console.error('Failed to submit first user message:', error)
      })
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
      <div className="p-0 flex flex-col h-full">
        {inAndroidAppShell || messageLayout ? (
          <Stack
            align="center"
            justify="center"
            gap="sm"
            flex={1}
            className={inAndroidAppShell ? 'yachiyo-chat-landing-slot' : undefined}
          >
            <WelcomeCanvas
              selectedModel={selectedModel}
              isSmallScreen={isSmallScreen || inAndroidAppShell}
              onPickPrompt={handlePickStarterPrompt}
            />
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
                <MessageLayoutSelector
                  w="100%"
                  size="sm"
                  value={tempMessageLayout || 'left'}
                  onValueChange={(val) => setTempMessageLayout(val)}
                />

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

        <Stack gap="sm">
          <InputBox
            ref={inputBoxRef}
            sessionType="chat"
            sessionId="new"
            model={selectedModel}
            onSelectModel={onSelectModel}
            onClickSessionSettings={onClickSessionSettings}
            onSubmit={handleSubmit}
          />
        </Stack>
      </div>
    </Page>
  )
}
