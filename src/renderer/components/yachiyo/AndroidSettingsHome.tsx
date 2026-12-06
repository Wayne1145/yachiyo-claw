import { lazy, type ReactNode, Suspense } from 'react'
import { SettingsNavigation } from '@/components/settings/SettingsNavigation'
import { useAndroidShellLayout } from './android-landscape-layout'
import { AndroidSettingsPanesProvider } from './AndroidSettingsStackSurfaceContext'
import './android-settings-panes.css'

const ThemeCenter = lazy(() => import('./ThemeCenter').then((module) => ({ default: module.ThemeCenter })))

export function AndroidSettingsPanes({ children, home }: { children: ReactNode; home: boolean }) {
  const wide = useAndroidShellLayout() === 'wide'
  return (
    <AndroidSettingsPanesProvider wide={wide}>
      <div className="yachiyo-settings-panes" data-split={wide || undefined}>
        {wide && (
          <aside className="yachiyo-settings-catalog">
            <SettingsNavigation compact widePane selectedRoute={home ? '/settings/themes' : undefined} />
          </aside>
        )}
        <div className="yachiyo-settings-pane-content">{children}</div>
      </div>
    </AndroidSettingsPanesProvider>
  )
}

export function AndroidSettingsHome() {
  const wide = useAndroidShellLayout() === 'wide'
  if (wide) {
    return (
      <div className="yachiyo-settings-detail settings-surface" data-settings-layout="wide">
        <Suspense fallback={null}>
          <ThemeCenter />
        </Suspense>
      </div>
    )
  }
  return (
    <main
      className="yachiyo-settings-home settings-home-host"
      data-settings-layout="stack"
      data-yachiyo-settings-host="true"
    >
      <SettingsNavigation />
    </main>
  )
}
