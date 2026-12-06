import { ActionIcon } from '@mantine/core'
import { IconChevronLeft } from '@tabler/icons-react'
import { createFileRoute, Outlet, useRouter, useRouterState } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { Toaster } from 'sonner'
import Page from '@/components/layout/Page'
import { SettingsNavigation } from '@/components/settings/SettingsNavigation'
import { useInAndroidAppShell } from '@/components/yachiyo/AndroidAppShellContext'
import { useIsSmallScreen } from '@/hooks/useScreenChange'
import { normalizeAndroidShellPathname, resolveSettingsBackTarget } from '@/mobile/android-app-shell'
import { getLastNonSettingsLocation } from '@/modals/Settings'
import '@/components/settings/settings.css'

export const Route = createFileRoute('/settings')({ component: RouteComponent })

function RouteComponent() {
  const { t } = useTranslation()
  const router = useRouter()
  const isSmallScreen = useIsSmallScreen()
  const inAndroidAppShell = useInAndroidAppShell()
  const pathname = useRouterState({ select: (state) => state.location.pathname })
  const handleBack = () => {
    const parentPath = resolveSettingsBackTarget(pathname, { isSmallScreen, inAndroidAppShell })
    if (parentPath) {
      void router.navigate({ to: parentPath as '/settings', search: {}, replace: true })
      return
    }
    const returnLocation = getLastNonSettingsLocation()
    if (returnLocation) {
      void router.navigate({
        to: returnLocation.pathname as '/',
        search: returnLocation.search as never,
        replace: true,
      })
      return
    }
    void router.navigate({ to: '/', search: {}, replace: true })
  }
  return (
    <Page
      title={t('Settings')}
      left={
        <ActionIcon
          className="controls"
          variant="subtle"
          size={44}
          radius="xl"
          aria-label={String(t('Back'))}
          onClick={handleBack}
        >
          <IconChevronLeft size={22} />
        </ActionIcon>
      }
    >
      <SettingsRoot />
      <Toaster richColors position="bottom-center" style={{ zIndex: 2147483647 }} />
    </Page>
  )
}

function SettingsRoot() {
  const pathname = useRouterState({ select: (state) => state.location.pathname })
  const isSmallScreen = useIsSmallScreen()
  const inAndroidAppShell = useInAndroidAppShell()
  const isHome = normalizeAndroidShellPathname(pathname) === '/settings'
  if (inAndroidAppShell)
    return (
      <div className="settings-surface">
        <Outlet />
      </div>
    )
  return (
    <div className="settings-layout settings-surface">
      {!isSmallScreen && !isHome && (
        <aside className="settings-sidebar">
          <SettingsNavigation compact />
        </aside>
      )}
      <div className="settings-content">
        <Outlet />
      </div>
    </div>
  )
}
