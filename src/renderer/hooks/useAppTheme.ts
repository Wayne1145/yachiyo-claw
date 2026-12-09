import { useLayoutEffect } from 'react'
import { setAndroidThemePreference } from '@/platform/native/yachiyo_appearance'
import { settingsStore, useSettingsStore } from '@/stores/settingsStore'
import { uiStore, useUIStore } from '@/stores/uiStore'
import { Theme } from '../../shared/types'
import platform from '../platform'

export const switchTheme = async (theme: Theme) => {
  let finalTheme = 'light' as 'light' | 'dark'
  if (theme === Theme.System) {
    finalTheme = (await platform.shouldUseDarkColors()) ? 'dark' : 'light'
  } else {
    finalTheme = theme === Theme.Dark ? 'dark' : 'light'
  }
  uiStore.setState({
    realTheme: finalTheme,
  })
  // Persist both the raw setting and the resolved theme: the early-paint script
  // in index.html re-resolves 'system' live so a system light/dark change made
  // while the app was closed cannot paint one frame in the stale theme.
  localStorage.setItem('theme-setting', theme === Theme.System ? 'system' : finalTheme)
  localStorage.setItem('initial-theme', finalTheme)
  // Keep the native window/splash scheme in sync with the in-app setting.
  void setAndroidThemePreference(theme === Theme.System ? 'system' : finalTheme).catch(() => undefined)
}

export default function useAppTheme(forceLight = false) {
  const theme = useSettingsStore((state) => state.theme)
  const realTheme = useUIStore((state) => state.realTheme)

  useLayoutEffect(() => {
    switchTheme(forceLight ? Theme.Light : theme)
  }, [forceLight, theme])

  useLayoutEffect(() => {
    return platform.onSystemThemeChange(() => {
      if (forceLight) return
      const currentTheme = settingsStore.getState().theme
      switchTheme(currentTheme)
    })
  }, [forceLight])

  useLayoutEffect(() => {
    const root = document.documentElement
    const previousTheme = root.getAttribute('data-theme')
    const isFlipping = Boolean(previousTheme && previousTheme !== realTheme)
    let frame1 = 0
    let frame2 = 0

    if (isFlipping) {
      // Suppress per-element CSS color transitions across the document during a
      // Light/Dark flip so Android WebView repaints in a single crisp frame.
      root.dataset.themeSwitch = 'swap'
    }

    root.setAttribute('data-theme', realTheme)
    root.setAttribute('data-mantine-color-scheme', realTheme)
    if (realTheme === 'dark') {
      root.classList.add('dark')
    } else {
      root.classList.remove('dark')
    }

    if (isFlipping && typeof requestAnimationFrame === 'function') {
      frame1 = requestAnimationFrame(() => {
        frame2 = requestAnimationFrame(() => {
          delete root.dataset.themeSwitch
        })
      })
    } else if (isFlipping) {
      delete root.dataset.themeSwitch
    }

    return () => {
      if (frame1 && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame1)
      if (frame2 && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame2)
      delete root.dataset.themeSwitch
    }
  }, [realTheme])

  return realTheme
}
