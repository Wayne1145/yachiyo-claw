import { Button, Slider, Text } from '@mantine/core'
import { useState } from 'react'
import { Theme } from '@shared/types'
import { IconDeviceMobile, IconMoon, IconSun } from '@tabler/icons-react'
import { LayoutGroup, motion, useReducedMotion } from 'framer-motion'
import { useTranslation } from 'react-i18next'
import { resolveMobileTransition, SPRING_SNAPPY } from '@/components/yachiyo/mobile-motion'
import { useSettingsStore } from '@/stores/settingsStore'
import { SettingsSection } from './SettingsPage'

export function AppearanceSettings() {
  const { t } = useTranslation()
  const reducedMotion = useReducedMotion()
  const theme = useSettingsStore((state) => state.theme)
  const fontSize = useSettingsStore((state) => state.fontSize)
  const setSettings = useSettingsStore((state) => state.setSettings)
  const [fontPreview, setFontPreview] = useState<number>()
  const displayedFont = fontPreview ?? fontSize ?? 14
  return (
    <SettingsSection title={t('Display Settings')}>
      <LayoutGroup id="yachiyo-appearance-mode">
        <div className="settings-appearance-options" role="group" aria-label={String(t('Theme'))}>
          {[
            { value: Theme.System, label: 'Follow System', icon: IconDeviceMobile },
            { value: Theme.Light, label: 'Light Mode', icon: IconSun },
            { value: Theme.Dark, label: 'Dark Mode', icon: IconMoon },
          ].map(({ value, label, icon: Icon }) => {
            const pressed = theme === value
            return (
              <button
                key={value}
                type="button"
                className="settings-appearance-option"
                data-animated-pill="true"
                aria-pressed={pressed}
                onClick={() => setSettings({ theme: value })}
              >
                {pressed && (
                  <motion.span
                    layoutId="yachiyo-appearance-mode-pill"
                    className="settings-appearance-pill"
                    aria-hidden="true"
                    transition={resolveMobileTransition(SPRING_SNAPPY, reducedMotion)}
                  />
                )}
                <span className="settings-appearance-option-content">
                  <Icon size={24} stroke={1.6} aria-hidden="true" />
                  <span>{t(label)}</span>
                </span>
              </button>
            )
          })}
        </div>
      </LayoutGroup>
      <div className="settings-font-control">
        <div className="settings-font-header">
          <Text size="sm" fw={600}>
            {t('Font Size')}
          </Text>
          <div className="settings-font-header-actions">
            {displayedFont !== 14 && (
              <Button
                variant="subtle"
                size="compact-xs"
                color="gray"
                onClick={() => {
                  setFontPreview(undefined)
                  setSettings({ fontSize: 14 })
                }}
              >
                {t('Reset to Default')}
              </Button>
            )}
            <span className="settings-font-value">{displayedFont}px</span>
          </div>
        </div>
        <Slider
          min={10}
          max={22}
          step={1}
          value={displayedFont}
          onChange={setFontPreview}
          onChangeEnd={(value) => {
            setSettings({ fontSize: value })
            setFontPreview(undefined)
          }}
          thumbLabel={String(t('Font Size'))}
        />
        <div className="settings-font-preview" style={{ fontSize: displayedFont }}>
          {t('让 Yachiyo 更适合你')}
        </div>
      </div>
    </SettingsSection>
  )
}
