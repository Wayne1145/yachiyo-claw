import { SettingsPage, SettingsSection } from '@/components/settings/SettingsPage'
import { createFileRoute } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { ShortcutConfig } from '@/components/Shortcut'
import { useSettingsStore } from '@/stores/settingsStore'

export const Route = createFileRoute('/settings/hotkeys')({
  component: RouteComponent,
})

function RouteComponent() {
  const { t } = useTranslation()
  const shortcuts = useSettingsStore((state) => state.shortcuts)
  const setSettings = useSettingsStore((state) => state.setSettings)
  return (
    <SettingsPage title={t('Keyboard Shortcuts')}>
      <SettingsSection>
        <div className="settings-hotkeys-wrap">
          <ShortcutConfig shortcuts={shortcuts} setShortcuts={(shortcuts) => setSettings({ shortcuts })} />
        </div>
      </SettingsSection>
    </SettingsPage>
  )
}
