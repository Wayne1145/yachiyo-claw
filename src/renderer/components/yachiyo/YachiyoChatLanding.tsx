import { Text, Title } from '@mantine/core'
import { SystemProviders } from '@shared/defaults'
import { IconCircleCheckFilled, IconCode, IconCompass, IconListDetails, IconPencil } from '@tabler/icons-react'
import { motion, useReducedMotion } from 'framer-motion'
import { memo, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { triggerHaptic } from '@/mobile/haptics'
import { useSettingsStore } from '@/stores/settingsStore'
import { YachiyoMark } from './YachiyoMark'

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

export interface YachiyoChatLandingProps {
  selectedModel?: { provider: string; modelId: string }
  isSmallScreen?: boolean
  onPickPrompt?: (prompt: string) => void
  exiting?: boolean
}

export const YachiyoChatLanding = memo(function YachiyoChatLanding({
  selectedModel,
  isSmallScreen = false,
  onPickPrompt,
  exiting = false,
}: YachiyoChatLandingProps) {
  const { t } = useTranslation()
  const reduceMotion = useReducedMotion()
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
    <motion.div
      className="yachiyo-chat-landing yachiyo-welcome-canvas"
      initial={reduceMotion ? false : { opacity: 0, y: 8 }}
      animate={exiting ? { opacity: 0, y: -8 } : { opacity: 1, y: 0 }}
      transition={reduceMotion ? { duration: 0.01 } : { duration: 0.14, ease: 'easeOut' }}
    >
      <YachiyoMark size={isSmallScreen ? 46 : 52} />
      <div className="yachiyo-welcome-header">
        <Title order={1} className="yachiyo-welcome-title">
          {t(greetingKey)}
        </Title>
        <Text className="yachiyo-welcome-subtitle">{t('What can I help you with today?')}</Text>
      </div>

      {activeProviderId && activeModelId && (
        <div className="yachiyo-model-status">
          <IconCircleCheckFilled size={15} aria-hidden="true" className="shrink-0" style={{ flexShrink: 0 }} />
          <span className="shrink-0">{t(providerName || activeProviderId)}</span>
          <span aria-hidden="true" className="shrink-0">
            ·
          </span>
          <span className="min-w-0 truncate">{activeModelId}</span>
        </div>
      )}

      {onPickPrompt && (
        <div className="yachiyo-welcome-prompts" role="group" aria-label={String(t('Starter prompts'))}>
          {starterPrompts.map((item) => {
            const PromptIcon = item.icon
            return (
              <button
                key={item.id}
                type="button"
                className="yachiyo-welcome-prompt-pill"
                data-starter-prompt={item.id}
                onClick={() => {
                  triggerHaptic('selection')
                  onPickPrompt(item.prompt)
                }}
              >
                <span className="yachiyo-welcome-prompt-icon" aria-hidden="true">
                  <PromptIcon size={14} stroke={1.9} />
                </span>
                <span className="yachiyo-welcome-prompt-text">{item.label}</span>
              </button>
            )
          })}
        </div>
      )}
    </motion.div>
  )
})
