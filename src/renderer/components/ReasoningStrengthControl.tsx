import { ActionIcon, Menu, Stack, Text, Tooltip } from '@mantine/core'
import { IconBrain, IconCheck, IconChevronDown } from '@tabler/icons-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ReasoningStrength, SessionSettings } from '@shared/types'
import {
  getSessionReasoningStrength,
  mapReasoningStrength,
  REASONING_STRENGTHS,
} from '@shared/utils/reasoning-strength'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import { useInAndroidAppShell } from '@/components/yachiyo/AndroidAppShellContext'
import { useAndroidPagerGestureLock } from '@/components/yachiyo/android-pager-gesture-lock'
import { useIsSmallScreen } from '@/hooks/useScreenChange'

const LABELS: Record<ReasoningStrength, string> = {
  off: '不思考',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  max: 'MAX',
}

export function ReasoningStrengthControl({
  settings,
  onChange,
  compact = false,
  display = 'icon',
}: {
  settings?: SessionSettings
  onChange: (strength: ReasoningStrength) => void
  compact?: boolean
  display?: 'icon' | 'label'
}) {
  const { t } = useTranslation()
  const isSmallScreen = useIsSmallScreen()
  const inAndroidAppShell = useInAndroidAppShell()
  const useMobileSheet = isSmallScreen || inAndroidAppShell
  const [sheetOpened, setSheetOpened] = useState(false)
  useAndroidPagerGestureLock(useMobileSheet && sheetOpened)

  const value = getSessionReasoningStrength(settings) || 'medium'
  const mapping = mapReasoningStrength(value, settings?.provider, settings?.modelId)
  const label = t(LABELS[value])
  const mappingNote = mapping.exact ? '' : t('（当前模型或提供商会自行映射）')

  const triggerControl =
    display === 'label' ? (
      <button
        type="button"
        className="yachiyo-composer-reasoning"
        aria-label={String(t('推理强度：{{label}}', { label }))}
        aria-expanded={useMobileSheet ? sheetOpened : undefined}
        data-mapped={mapping.exact ? 'false' : 'true'}
        onClick={useMobileSheet ? () => setSheetOpened(true) : undefined}
      >
        <span>{label}</span>
        <IconChevronDown size={13} stroke={2} />
      </button>
    ) : (
      <ActionIcon
        variant="subtle"
        color={mapping.exact ? 'gray' : 'yellow'}
        size={useMobileSheet ? 44 : compact ? 28 : 32}
        aria-label={String(t('推理强度'))}
        aria-expanded={useMobileSheet ? sheetOpened : undefined}
        style={{ flex: '0 0 auto' }}
        onClick={useMobileSheet ? () => setSheetOpened(true) : undefined}
      >
        <IconBrain size={compact ? 17 : 19} />
      </ActionIcon>
    )

  if (useMobileSheet) {
    return (
      <>
        {triggerControl}
        <AdaptiveModal opened={sheetOpened} onClose={() => setSheetOpened(false)} title={t('推理强度')} size="sm">
          <Stack gap="xs">
            <div className="overflow-hidden rounded-2xl border border-solid border-chatbox-border-primary bg-[var(--flow-field-fill,var(--chatbox-background-secondary))]">
              {REASONING_STRENGTHS.map((strength, index) => {
                const isSelected = value === strength
                return (
                  <button
                    key={strength}
                    type="button"
                    className={
                      index > 0
                        ? 'flex min-h-[48px] w-full cursor-pointer items-center justify-between border-0 border-t border-solid border-chatbox-border-primary bg-transparent px-4 py-2.5 text-left outline-none transition-colors active:bg-chatbox-background-secondary [-webkit-tap-highlight-color:transparent]'
                        : 'flex min-h-[48px] w-full cursor-pointer items-center justify-between border-0 bg-transparent px-4 py-2.5 text-left outline-none transition-colors active:bg-chatbox-background-secondary [-webkit-tap-highlight-color:transparent]'
                    }
                    onClick={() => {
                      onChange(strength)
                      setSheetOpened(false)
                    }}
                  >
                    <Text size="sm" fw={isSelected ? 600 : 400} c={isSelected ? 'chatbox-brand' : 'chatbox-primary'}>
                      {t(LABELS[strength])}
                    </Text>
                    {isSelected && <IconCheck size={18} className="shrink-0 text-chatbox-tint-brand" />}
                  </button>
                )
              })}
            </div>
            <Text size="xs" c="dimmed" px="xs">
              {t('部分模型可能使用固定思考模式。')}
            </Text>
          </Stack>
        </AdaptiveModal>
      </>
    )
  }

  return (
    <Menu withinPortal position="top-end" shadow="md">
      <Menu.Target>
        <Tooltip
          label={t('推理强度：{{label}}{{mappingNote}}', { label, mappingNote })}
          withArrow
          disabled={useMobileSheet}
        >
          {triggerControl}
        </Tooltip>
      </Menu.Target>
      <Menu.Dropdown className="yachiyo-composer-popover yachiyo-composer-reasoning-menu" miw={170}>
        <Menu.Label>{t('推理强度')}</Menu.Label>
        {REASONING_STRENGTHS.map((strength) => (
          <Menu.Item
            key={strength}
            onClick={() => onChange(strength)}
            rightSection={value === strength ? <IconCheck size={14} /> : undefined}
          >
            <Text size="sm">{t(LABELS[strength])}</Text>
          </Menu.Item>
        ))}
        <Text size="xs" c="dimmed" px="sm" py={4}>
          {t('部分模型可能使用固定思考模式。')}
        </Text>
      </Menu.Dropdown>
    </Menu>
  )
}
