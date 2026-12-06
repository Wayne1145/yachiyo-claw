import { normalizeAndroidShellPathname } from '@/mobile/android-app-shell'
import { router } from '@/router'
import { AnimatePresence, motion, type Variants, useReducedMotion } from 'framer-motion'
import { forwardRef, type ReactNode, useImperativeHandle, useLayoutEffect, useRef } from 'react'
import { useAndroidRetainedScroll } from './android-retained-state'
import {
  AndroidSettingsPanesProvider,
  useAndroidSettingsPanesContext,
} from './AndroidSettingsStackSurfaceContext'
import { REDUCED_TRANSITION, resolveMobileTransition, SPRING_SHEET, SPRING_SNAPPY } from './mobile-motion'

export { AndroidSettingsPanesProvider, useAndroidSettingsPanesContext }

const EMPTY_SETTINGS_SEARCH: Record<string, unknown> = {}

interface AndroidSettingsStackEntry {
  key: string
  pathname: string
  search: Record<string, unknown>
}

export interface AndroidSettingsStackHandle {
  pop: () => Promise<boolean>
  canPop: () => boolean
  reset: () => void
}

function settingsEntryKey(pathname: string, search: Record<string, unknown>): string {
  return `${pathname}:${JSON.stringify(search)}`
}

function SettingsStackPage({
  pathname,
  entryKey,
  direction,
  children,
}: {
  pathname: string
  entryKey: string
  direction: 'forward' | 'back'
  children: ReactNode
}) {
  const scrollRef = useAndroidRetainedScroll(`settings-stack:${entryKey}`)
  const reducedMotion = Boolean(useReducedMotion())
  const transition = resolveMobileTransition(SPRING_SHEET, reducedMotion)

  const initialState = reducedMotion
    ? { opacity: 1, x: 0, scale: 1 }
    : direction === 'forward'
      ? { opacity: 0.72, x: 24, scale: 0.994 }
      : { opacity: 0.78, x: -18, scale: 0.992 }

  return (
    <motion.div
      ref={scrollRef}
      className="yachiyo-settings-stack-page"
      initial={initialState}
      animate={{ opacity: 1, x: 0, scale: 1 }}
      transition={transition}
      onAnimationComplete={() => {
        const node = scrollRef.current
        if (!node) return
        node.style.removeProperty('transform')
      }}
      data-settings-path={pathname}
      data-settings-active="true"
    >
      {children}
    </motion.div>
  )
}

export const AndroidSettingsStackSurface = forwardRef<
  AndroidSettingsStackHandle,
  {
    pathname: string
    search?: Record<string, unknown>
    children: ReactNode
  }
>(function AndroidSettingsStackSurface({ pathname, search = EMPTY_SETTINGS_SEARCH, children }, ref) {
  const normalizedPath = normalizeAndroidShellPathname(pathname)
  const key = settingsEntryKey(normalizedPath, search)
  const panes = useAndroidSettingsPanesContext()
  const wide = panes?.wide ?? false
  const entriesRef = useRef<AndroidSettingsStackEntry[]>([{ key, pathname: normalizedPath, search }])
  const prevWideRef = useRef(wide)
  const poppingRef = useRef(false)
  const previousEntry = entriesRef.current[entriesRef.current.length - 1]
  const existing = entriesRef.current.findIndex((entry) => entry.key === key)
  const direction: 'forward' | 'back' =
    existing >= 0
      ? existing < entriesRef.current.length - 1
        ? 'back'
        : 'forward'
      : previousEntry && getSettingsDepth(normalizedPath) < getSettingsDepth(previousEntry.pathname)
        ? 'back'
        : 'forward'

  useLayoutEffect(() => {
    const isCatalogSwitch = panes?.consumeCatalogSwitch() ?? false
    const layoutChanged = prevWideRef.current !== wide
    prevWideRef.current = wide
    const nextEntry: AndroidSettingsStackEntry = { key, pathname: normalizedPath, search }

    // Returning to Settings Home always clears any deeper stack entries.
    if (normalizedPath === '/settings') {
      entriesRef.current = [nextEntry]
      return
    }

    // Switching top-level categories in wide split-pane or rotating portrait <-> wide
    // starts a fresh stack rooted at the active section so Back never steps through stale siblings.
    if (isCatalogSwitch || layoutChanged) {
      entriesRef.current = [nextEntry]
      return
    }

    const current = entriesRef.current
    const index = current.findIndex((entry) => entry.key === key)
    if (index >= 0) {
      entriesRef.current = current.slice(0, index + 1)
      return
    }

    // In-place search param updates on the same pathname (e.g. stripping ?import=... or ?install=...)
    // must replace the top entry rather than pushing a duplicate that causes a back-button loop.
    const top = current[current.length - 1]
    if (top && top.pathname === normalizedPath) {
      entriesRef.current = [...current.slice(0, -1), nextEntry]
      return
    }

    // In wide mode, /settings already displays ThemeCenter; moving directly to /settings/themes
    // should replace rather than push a duplicate ThemeCenter step onto the back stack.
    if (wide && current.length === 1 && current[0].pathname === '/settings' && normalizedPath === '/settings/themes') {
      entriesRef.current = [nextEntry]
      return
    }

    const appended = [...current, nextEntry]
    if (appended.length > 8) {
      entriesRef.current =
        appended[0]?.pathname === '/settings' ? [appended[0], ...appended.slice(-7)] : appended.slice(-8)
    } else {
      entriesRef.current = appended
    }
  }, [key, normalizedPath, panes, search, wide])

  useImperativeHandle(
    ref,
    () => ({
      canPop: () => entriesRef.current.length > 1,
      reset: () => {
        const top = entriesRef.current[entriesRef.current.length - 1]
        if (top) entriesRef.current = [top]
      },
      pop: async () => {
        if (poppingRef.current) return true
        const entries = entriesRef.current
        if (entries.length <= 1) return false
        const target = entries[entries.length - 2]
        poppingRef.current = true
        try {
          await router.navigate({ to: target.pathname as '/', search: target.search as never, replace: true })
          return true
        } finally {
          poppingRef.current = false
        }
      },
    }),
    []
  )

  // An Outlet is live router content, not a frozen page snapshot. Keeping previous
  // Outlets mounted duplicates the current form and its effects on every navigation.
  return (
    <div className="yachiyo-settings-stack" data-direction={direction}>
      <SettingsStackPage key={key} pathname={normalizedPath} entryKey={key} direction={direction}>
        {children}
      </SettingsStackPage>
    </div>
  )
})

function getSettingsDepth(pathname: string): number {
  const normalized = normalizeAndroidShellPathname(pathname)
  if (normalized === '/settings') return 0
  return normalized.split('/').filter(Boolean).length
}

function useSettingsNavigationDirection(pathname: string): 1 | -1 {
  const normalized = normalizeAndroidShellPathname(pathname)
  const previousPathRef = useRef(normalized)
  const previousDepth = getSettingsDepth(previousPathRef.current)
  const nextDepth = getSettingsDepth(normalized)
  const direction: 1 | -1 = nextDepth >= previousDepth ? 1 : -1
  useLayoutEffect(() => {
    previousPathRef.current = normalized
  }, [normalized])
  return direction
}

export function AndroidSettingsChromeTransition({
  pathname,
  className,
  children,
}: {
  pathname: string
  className: string
  children: ReactNode
}) {
  const normalized = normalizeAndroidShellPathname(pathname)
  const reducedMotion = Boolean(useReducedMotion())
  const direction = useSettingsNavigationDirection(normalized)
  const transition = reducedMotion ? REDUCED_TRANSITION : SPRING_SNAPPY
  const exitTransition = reducedMotion ? REDUCED_TRANSITION : { duration: 0.14, ease: [0.22, 1, 0.36, 1] as const }
  const variants: Variants = {
    enter: (custom: number) => ({
      x: reducedMotion ? 0 : custom * 14,
      scale: reducedMotion ? 1 : 0.985,
      opacity: reducedMotion ? 1 : 0,
    }),
    center: { x: 0, scale: 1, opacity: 1 },
    exit: (custom: number) => ({
      x: reducedMotion ? 0 : custom * -10,
      scale: reducedMotion ? 1 : 0.985,
      opacity: 0,
      pointerEvents: 'none',
      transition: exitTransition,
    }),
  }

  return (
    <div className={className}>
      <AnimatePresence initial={false} custom={direction}>
        <motion.div
          key={normalized}
          className="yachiyo-settings-chrome-layer"
          variants={variants}
          initial="enter"
          animate="center"
          exit="exit"
          custom={direction}
          transition={transition}
        >
          {children}
        </motion.div>
      </AnimatePresence>
    </div>
  )
}
