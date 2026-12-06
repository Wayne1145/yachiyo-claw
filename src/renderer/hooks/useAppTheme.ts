import { createTheme, type ThemeOptions } from '@mui/material/styles'
import { useLayoutEffect, useMemo } from 'react'
import { setAndroidThemePreference } from '@/platform/native/yachiyo_appearance'
import { settingsStore, useLanguage, useSettingsStore } from '@/stores/settingsStore'
import { uiStore, useUIStore } from '@/stores/uiStore'
import { type Language, Theme } from '../../shared/types'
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
  const language = useLanguage()

  useLayoutEffect(() => {
    switchTheme(forceLight ? Theme.Light : theme)
  }, [forceLight, theme])

  useLayoutEffect(() => {
    platform.onSystemThemeChange(() => {
      if (forceLight) return
      const theme = settingsStore.getState().theme
      switchTheme(theme)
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

    // update material-ui theme
    root.setAttribute('data-theme', realTheme)
    root.setAttribute('data-mantine-color-scheme', realTheme)
    // update tailwindcss theme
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

  const themeObj = useMemo(() => createTheme(getThemeDesign(realTheme, language)), [realTheme, language])
  return themeObj
}

export function getThemeDesign(realTheme: 'light' | 'dark', language: Language): ThemeOptions {
  return {
    shape: {
      borderRadius: 14,
    },
    palette: {
      mode: realTheme,
      ...(realTheme === 'light'
        ? {}
        : {
            // MUI 内部无法处理 css 变量，需要使用具体颜色值
            background: {
              default: '#181d24',
              paper: '#181d24',
            },
          }),
    },
    components: {
      MuiButton: {
        styleOverrides: {
          root: {
            borderRadius: 'var(--yachiyo-r-control)',
            textTransform: 'none',
            transition: 'transform 160ms ease, box-shadow 160ms ease, background-color 160ms ease',
          },
        },
      },
      MuiPaper: {
        styleOverrides: {
          rounded: {
            borderRadius: 'var(--yachiyo-r-surface)',
          },
        },
      },
      MuiSnackbarContent: {
        styleOverrides: {
          root: {
            backgroundColor: realTheme === 'dark' ? '#333333' : undefined,
            color: realTheme === 'dark' ? '#ffffff' : undefined,
          },
        },
      },
    },
    typography: {
      // In Chinese and Japanese the characters are usually larger,
      // so a smaller fontsize may be appropriate.
      ...(language === 'ar'
        ? {
            fontFamily: 'Cairo, Arial, sans-serif',
          }
        : {}),
      fontSize: 14,
    },
    direction: language === 'ar' ? 'rtl' : 'ltr',
    breakpoints: {
      values: {
        xs: 0,
        sm: 640, // 修改sm的值与tailwindcss保持一致
        md: 900,
        lg: 1200,
        xl: 1536,
      },
    },
  }
}
