import { useMantineTheme } from '@mantine/core'
import { useEffect, useState } from 'react'
import { useUIStore } from '../stores/uiStore'

// Breakpoint values matching the app's Tailwind/responsive scale:
// sm: 640, md: 900, lg: 1200, xl: 1536
const QUERY_DOWN_SM = '(max-width: 639.95px)'
const QUERY_DOWN_MD = '(max-width: 899.95px)'
const QUERY_DOWN_LG = '(max-width: 1199.95px)'
const QUERY_UP_SM = '(min-width: 640px)'
const QUERY_UP_MD = '(min-width: 900px)'
const QUERY_UP_LG = '(min-width: 1200px)'
const QUERY_UP_XL = '(min-width: 1536px)'

function readMediaQuery(query: string): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false
  }
  return Boolean(window.matchMedia(query)?.matches)
}

function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState<boolean>(() => readMediaQuery(query))

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return
    }
    const mediaQueryList = window.matchMedia(query)
    if (!mediaQueryList) {
      return
    }
    setMatches(Boolean(mediaQueryList.matches))

    const onChange = (event: MediaQueryListEvent) => {
      setMatches(Boolean(event.matches))
    }

    // Android 11 WebView (Chromium 83) supports MediaQueryList.addEventListener,
    // while some legacy environments / jsdom mocks only provide addListener.
    if (typeof mediaQueryList.addEventListener === 'function') {
      mediaQueryList.addEventListener('change', onChange)
      return () => mediaQueryList.removeEventListener('change', onChange)
    }
    if (typeof mediaQueryList.addListener === 'function') {
      mediaQueryList.addListener(onChange)
      return () => mediaQueryList.removeListener(onChange)
    }
  }, [query])

  return matches
}

export default function useScreenChange() {
  const setShowSidebar = useUIStore((s) => s.setShowSidebar)
  const realIsSmallScreen = useIsSmallScreen()
  useEffect(() => {
    setShowSidebar(!realIsSmallScreen)
  }, [realIsSmallScreen, setShowSidebar])
}

export function useIsSmallScreen() {
  return useMediaQuery(QUERY_DOWN_SM)
}

export function useScreenDownToMD() {
  return useMediaQuery(QUERY_DOWN_MD)
}

export function useIsLargeScreen() {
  return !useMediaQuery(QUERY_DOWN_LG)
}

export function useSidebarWidth() {
  const mantineTheme = useMantineTheme()
  const scale = mantineTheme.scale ?? 1
  const customWidth = useUIStore((s) => s.sidebarWidth)

  // Always call hooks in the same order
  const sm = useMediaQuery(QUERY_UP_SM)
  const md = useMediaQuery(QUERY_UP_MD)
  const lg = useMediaQuery(QUERY_UP_LG)
  const xl = useMediaQuery(QUERY_UP_XL)

  // If custom width is set, use it
  if (customWidth !== null) {
    return customWidth
  }

  // Otherwise use default responsive width
  if (xl) {
    return 280 * scale
  } else if (lg) {
    return 240 * scale
  } else if (md) {
    return 220 * scale
  } else if (sm) {
    return 200 * scale
  } else {
    return 240 * scale
  }
}

const INPUT_BOX_HEIGHT_XL = Object.freeze({ min: 96, max: 480 })
const INPUT_BOX_HEIGHT_MD = Object.freeze({ min: 72, max: 384 })
const INPUT_BOX_HEIGHT_SM = Object.freeze({ min: 56, max: 288 })
const INPUT_BOX_HEIGHT_XS = Object.freeze({ min: 32, max: 192 })

export function useInputBoxHeight(): { min: number; max: number } {
  const sm = useMediaQuery(QUERY_UP_SM)
  const md = useMediaQuery(QUERY_UP_MD)
  const xl = useMediaQuery(QUERY_UP_XL)
  if (xl) {
    return INPUT_BOX_HEIGHT_XL
  } else if (md) {
    return INPUT_BOX_HEIGHT_MD
  } else if (sm) {
    return INPUT_BOX_HEIGHT_SM
  } else {
    return INPUT_BOX_HEIGHT_XS
  }
}
