import { AnimatePresence, animate, motion, type Variants, useMotionValue, useReducedMotion, useTransform } from 'framer-motion'
import {
  forwardRef,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { normalizeAndroidShellPathname } from '@/mobile/android-app-shell'
import { triggerHaptic } from '@/mobile/haptics'
import { router } from '@/router'
import { useAndroidRetainedScroll } from './android-retained-state'
import {
  AndroidSettingsPanesProvider,
  useAndroidSettingsPanesContext,
} from './AndroidSettingsStackSurfaceContext'
import {
  REDUCED_TRANSITION,
  resolveMobileTransition,
  SPRING_SETTINGS_PUSH,
} from './mobile-motion'
import { attachAppleRubberBand } from './useAppleRubberBand'

export { AndroidSettingsPanesProvider, useAndroidSettingsPanesContext }

const EMPTY_SETTINGS_SEARCH: Record<string, unknown> = {}
const EDGE_SWIPE_ZONE_PX = 28
const EDGE_SWIPE_SLOP_PX = 8
const EDGE_SWIPE_COMMIT_RATIO = 0.35
const EDGE_SWIPE_COMMIT_VELOCITY = 550
const EDGE_COMMIT_RESET_FALLBACK_MS = 600

const SELF_MANAGED_RUBBERBAND_SELECTOR = '[data-yachiyo-rubberband-self], [data-yachiyo-rubberband-container]'
const MANAGED_SETTINGS_SCROLLER_SELECTOR = '.yachiyo-settings-detail, .yachiyo-settings-home, .yachiyo-workspace'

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

function isDocumentRtl(): boolean {
  if (typeof document === 'undefined') return false
  return document.documentElement.dir === 'rtl' || document.dir === 'rtl'
}

/**
 * Attaches 120Hz Apple rubber-band to a settings scroll container only once real scrollable
 * content has mounted AND is not already self-managed (prevents double-attachment on `/about`
 * and prevents accidentally attaching to a non-scrollable outer page during lazy Suspense fallback).
 */
function attachManagedSettingsRubberBand(host: HTMLElement): () => void {
  let detach: (() => void) | null = null
  let observer: MutationObserver | null = null
  let rafId = 0
  let disposed = false

  const tryAttach = (): boolean => {
    if (disposed || detach) return true
    if (host.matches(SELF_MANAGED_RUBBERBAND_SELECTOR) || host.querySelector(SELF_MANAGED_RUBBERBAND_SELECTOR)) {
      return true
    }
    const scroller = host.querySelector<HTMLElement>(MANAGED_SETTINGS_SCROLLER_SELECTOR)
    if (!scroller) return false
    // Transform the inner content element rather than the scroll viewport itself so
    // sticky headers keep working and top/bottom Liquid Glass bars never expose dark gaps.
    const innerTarget =
      scroller.firstElementChild instanceof HTMLElement ? scroller.firstElementChild : null
    detach = attachAppleRubberBand(scroller, innerTarget, { alwaysBounce: true })
    return true
  }

  if (!tryAttach() && typeof MutationObserver !== 'undefined') {
    observer = new MutationObserver(() => {
      if (disposed || rafId) return
      // Defer one animation frame so freshly mounted lazy children run their own useEffect
      // (and stamp data-yachiyo-rubberband-container if self-managed) before we inspect.
      rafId = window.requestAnimationFrame(() => {
        rafId = 0
        if (tryAttach()) {
          observer?.disconnect()
          observer = null
        }
      })
    })
    observer.observe(host, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-yachiyo-rubberband-self', 'data-yachiyo-rubberband-container'],
    })
  }

  return () => {
    disposed = true
    if (rafId) {
      window.cancelAnimationFrame(rafId)
      rafId = 0
    }
    observer?.disconnect()
    observer = null
    detach?.()
    detach = null
  }
}

function SettingsDetailContent({
  direction,
  animateEnter,
  reducedMotion,
  children,
}: {
  direction: 'forward' | 'back'
  animateEnter: boolean
  reducedMotion: boolean
  children: ReactNode
}) {
  const contentRef = useRef<HTMLDivElement | null>(null)
  const transition = resolveMobileTransition(SPRING_SETTINGS_PUSH, reducedMotion)
  const rtl = isDocumentRtl()

  useEffect(() => {
    const host = contentRef.current
    if (!host) return
    return attachManagedSettingsRubberBand(host)
  }, [])

  const initialNudge =
    !animateEnter || reducedMotion
      ? false
      : direction === 'forward'
        ? { opacity: 0.9, x: rtl ? -14 : 14 }
        : { opacity: 0.9, x: rtl ? 12 : -12 }

  return (
    <motion.div
      ref={contentRef}
      className="yachiyo-settings-stack-detail-body"
      style={{ width: '100%', height: '100%', minHeight: 0 }}
      initial={initialNudge}
      animate={{ opacity: 1, x: 0 }}
      transition={transition}
    >
      {children}
    </motion.div>
  )
}

function SettingsStackPage({
  pathname,
  entryKey,
  direction,
  isDetail,
  enableFullSlide,
  canEdgeSwipeToHome,
  wide,
  edgeCommitted,
  onEdgeProgress,
  onEdgeCommit,
  onEdgePop,
  children,
}: {
  pathname: string
  entryKey: string
  direction: 'forward' | 'back'
  isDetail: boolean
  enableFullSlide: boolean
  canEdgeSwipeToHome?: boolean
  wide: boolean
  edgeCommitted?: boolean
  onEdgeProgress?: (progress: number | null) => void
  onEdgeCommit?: () => void
  onEdgePop?: () => void
  children: ReactNode
}) {
  const scrollRef = useAndroidRetainedScroll(`settings-stack:${entryKey}`)
  const reducedMotion = Boolean(useReducedMotion())
  const transition = resolveMobileTransition(SPRING_SETTINGS_PUSH, reducedMotion)
  const localRef = useRef<HTMLDivElement | null>(null)
  const initialEntryKeyRef = useRef(entryKey)
  const prevEntryKeyRef = useRef(entryKey)
  const dragX = useMotionValue(0)
  const prevEdgeCommittedRef = useRef(Boolean(edgeCommitted))
  const edgeGestureRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    width: number
    rtl: boolean
    active: boolean
    lastX: number
    lastTime: number
    velocity: number
  } | null>(null)

  const assignRefs = useCallback(
    (node: HTMLDivElement | null) => {
      localRef.current = node
      ;(scrollRef as React.MutableRefObject<HTMLDivElement | null>).current = node
    },
    [scrollRef]
  )

  // Synchronously reset drag offset on route entryKey change (never replay aborted-pop bounce on a new route);
  // only spring back to 0 when the SAME route reverts edgeCommitted after the fallback timeout (aborted pop).
  useLayoutEffect(() => {
    const keyChanged = prevEntryKeyRef.current !== entryKey
    const wasCommitted = prevEdgeCommittedRef.current
    prevEntryKeyRef.current = entryKey
    prevEdgeCommittedRef.current = Boolean(edgeCommitted)

    if (keyChanged) {
      edgeGestureRef.current = null
      dragX.stop()
      dragX.jump(0)
      return
    }

    if (wasCommitted && !edgeCommitted && dragX.get() !== 0) {
      void animate(dragX, 0, {
        ...SPRING_SETTINGS_PUSH,
      })
    }
  }, [dragX, edgeCommitted, entryKey])

  const canEdgeSwipe =
    isDetail && enableFullSlide && Boolean(canEdgeSwipeToHome) && !wide && !reducedMotion && Boolean(onEdgePop)

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!canEdgeSwipe || event.button !== 0) return
      const host = localRef.current
      if (!host) return
      const rect = host.getBoundingClientRect()
      if (rect.width <= 0) return
      const rtl = getComputedStyle(host).direction === 'rtl' || isDocumentRtl()
      const edgeOffset = rtl ? rect.right - event.clientX : event.clientX - rect.left
      if (edgeOffset < 0 || edgeOffset > EDGE_SWIPE_ZONE_PX) return

      edgeGestureRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        width: rect.width,
        rtl,
        active: false,
        lastX: event.clientX,
        lastTime: event.timeStamp || performance.now(),
        velocity: 0,
      }
    },
    [canEdgeSwipe]
  )

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const gesture = edgeGestureRef.current
      if (!gesture || gesture.pointerId !== event.pointerId) return
      const signedDx = (event.clientX - gesture.startX) * (gesture.rtl ? -1 : 1)
      const dy = event.clientY - gesture.startY

      if (!gesture.active) {
        if (Math.abs(dy) > Math.abs(signedDx) * 1.1 && Math.abs(dy) > EDGE_SWIPE_SLOP_PX) {
          edgeGestureRef.current = null
          return
        }
        if (signedDx < EDGE_SWIPE_SLOP_PX) return
        gesture.active = true
        try {
          localRef.current?.setPointerCapture(event.pointerId)
        } catch {
          // Ignore synthetic pointers.
        }
      }

      event.stopPropagation()
      const now = event.timeStamp || performance.now()
      const dt = Math.max(1, now - gesture.lastTime)
      gesture.velocity = (((event.clientX - gesture.lastX) * (gesture.rtl ? -1 : 1)) / dt) * 1000
      gesture.lastX = event.clientX
      gesture.lastTime = now

      const clamped = Math.max(0, Math.min(gesture.width, signedDx))
      const signedTranslate = gesture.rtl ? -clamped : clamped
      dragX.set(signedTranslate)
      onEdgeProgress?.(clamped / Math.max(1, gesture.width))
    },
    [dragX, onEdgeProgress]
  )

  const finishEdgeGesture = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
      const gesture = edgeGestureRef.current
      if (!gesture || gesture.pointerId !== event.pointerId) return
      edgeGestureRef.current = null
      try {
        if (localRef.current?.hasPointerCapture(event.pointerId)) {
          localRef.current.releasePointerCapture(event.pointerId)
        }
      } catch {
        // Ignore already released capture.
      }
      if (!gesture.active) return

      event.stopPropagation()
      const currentDistance = Math.abs(dragX.get())
      const ratio = currentDistance / Math.max(1, gesture.width)
      const shouldCommit = !cancelled && (ratio >= EDGE_SWIPE_COMMIT_RATIO || gesture.velocity >= EDGE_SWIPE_COMMIT_VELOCITY)

      const signedVelocity = gesture.rtl ? -gesture.velocity : gesture.velocity

      if (shouldCommit && onEdgePop) {
        triggerHaptic('selection')
        const targetX = gesture.rtl ? -gesture.width : gesture.width
        void animate(dragX, targetX, {
          ...SPRING_SETTINGS_PUSH,
          velocity: signedVelocity,
          onUpdate: (val) => onEdgeProgress?.(Math.min(1, Math.abs(val) / Math.max(1, gesture.width))),
          onComplete: () => {
            // Lock underlay revealed (0%, scrim 0) until router navigation actually flips isDetail -> false,
            // preventing any frame where home bounces back to -28% before unmounting.
            onEdgeCommit?.()
            onEdgePop()
          },
        })
        return
      }

      void animate(dragX, 0, {
        ...SPRING_SETTINGS_PUSH,
        velocity: signedVelocity,
        onUpdate: (val) => onEdgeProgress?.(Math.min(1, Math.abs(val) / Math.max(1, gesture.width))),
        onComplete: () => {
          onEdgeProgress?.(null)
        },
      })
    },
    [dragX, onEdgeCommit, onEdgePop, onEdgeProgress]
  )

  const rtl = isDocumentRtl()
  const enterEdgeX = rtl ? '-100%' : '100%'
  const exitEdgeX = rtl ? '-100%' : '100%'

  const initialState = reducedMotion
    ? { opacity: 1, x: 0 }
    : enableFullSlide
      ? { opacity: 1, x: enterEdgeX }
      : direction === 'forward'
        ? { opacity: 0.78, x: rtl ? -14 : 14 }
        : { opacity: 0.82, x: rtl ? 12 : -12 }

  // Foreground exit shares SPRING_SETTINGS_PUSH with the L0 parallax underlay so both curves stay in lockstep.
  const exitState = edgeCommitted
    ? { x: exitEdgeX, opacity: 1, transition: { duration: 0 } }
    : reducedMotion
      ? { opacity: 0, transition: REDUCED_TRANSITION }
      : enableFullSlide
        ? {
            x: exitEdgeX,
            opacity: 1,
            transition,
          }
        : { opacity: 0, transition: REDUCED_TRANSITION }

  const isL1ToL2Swap = enableFullSlide && entryKey !== initialEntryKeyRef.current

  // Separate outer enter/exit percentage slide layer from inner pixel dragX layer so Framer Motion
  // never fights % vs px transforms on one node, and never strips inline transform on a managed GPU layer.
  return (
    <motion.div
      ref={assignRefs}
      className="yachiyo-settings-stack-page"
      data-detail={isDetail ? 'true' : undefined}
      initial={initialState}
      animate={{ opacity: 1, x: 0 }}
      exit={exitState}
      transition={transition}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={(event) => finishEdgeGesture(event, false)}
      onPointerCancel={(event) => finishEdgeGesture(event, true)}
      data-settings-path={pathname}
      data-settings-active="true"
      data-edge-swipe-home={canEdgeSwipe ? 'true' : 'false'}
    >
      <motion.div
        className="yachiyo-settings-stack-drag-layer"
        style={{ width: '100%', height: '100%', minHeight: 0, x: dragX }}
      >
        <SettingsDetailContent
          key={entryKey}
          direction={direction}
          animateEnter={isL1ToL2Swap}
          reducedMotion={reducedMotion}
        >
          {children}
        </SettingsDetailContent>
      </motion.div>
    </motion.div>
  )
}

export const AndroidSettingsStackSurface = forwardRef<
  AndroidSettingsStackHandle,
  {
    pathname: string
    search?: Record<string, unknown>
    homeContent?: ReactNode
    onEdgePop?: () => void
    children: ReactNode
  }
>(function AndroidSettingsStackSurface(
  { pathname, search = EMPTY_SETTINGS_SEARCH, homeContent, onEdgePop, children },
  ref
) {
  const normalizedPath = normalizeAndroidShellPathname(pathname)
  const key = settingsEntryKey(normalizedPath, search)
  const panes = useAndroidSettingsPanesContext()
  const wide = panes?.wide ?? false
  const reducedMotion = Boolean(useReducedMotion())
  const hasPersistentHome = Boolean(homeContent) && !wide
  const isDetail = normalizedPath !== '/settings'
  const rtl = isDocumentRtl()

  const entriesRef = useRef<AndroidSettingsStackEntry[]>([{ key, pathname: normalizedPath, search }])
  const prevWideRef = useRef(wide)
  const poppingRef = useRef(false)
  const homeHostRef = useRef<HTMLDivElement | null>(null)
  const keyRef = useRef(key)
  keyRef.current = key
  const committedKeyRef = useRef<string | null>(null)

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

  // Project the stack synchronously so L2 routes (e.g. /settings/provider/$id or /about -> /settings/downloads)
  // never expose L0-parallax edge swipe when popping would land on another detail page rather than /settings.
  const projectedEntries: readonly AndroidSettingsStackEntry[] = (() => {
    const nextEntry: AndroidSettingsStackEntry = { key, pathname: normalizedPath, search }
    if (normalizedPath === '/settings' || prevWideRef.current !== wide) return [nextEntry]
    const current = entriesRef.current
    if (existing >= 0) return current.slice(0, existing + 1)
    const top = current[current.length - 1]
    if (top && top.pathname === normalizedPath) return [...current.slice(0, -1), nextEntry]
    if (wide && current.length === 1 && current[0].pathname === '/settings' && normalizedPath === '/settings/themes') {
      return [nextEntry]
    }
    return [...current, nextEntry]
  })()
  const projectedPopTarget =
    projectedEntries.length >= 2 ? projectedEntries[projectedEntries.length - 2] : null
  const popTargetIsHome =
    isDetail &&
    getSettingsDepth(normalizedPath) <= 2 &&
    (projectedPopTarget ? projectedPopTarget.pathname === '/settings' : true)

  // Single continuous MotionValue drives L0 underlay parallax + scrim (0 = covered by detail, 1 = revealed home).
  // Never toggles style between MotionValue and undefined so Framer Motion never resets springs or flashes black.
  const homeRevealMv = useMotionValue(isDetail ? 0 : 1)
  const edgeDraggingRef = useRef(false)
  const [edgeCommitted, setEdgeCommitted] = useState(false)
  const homeX = useTransform(homeRevealMv, [0, 1], [rtl ? '28%' : '-28%', '0%'])
  const homeScale = useTransform(homeRevealMv, [0, 1], [0.965, 1])
  const homeScrimOpacity = useTransform(homeRevealMv, [0, 1], [0.14, 0])

  const handleEdgeProgress = useCallback(
    (progress: number | null) => {
      if (progress === null) {
        edgeDraggingRef.current = false
        homeRevealMv.stop()
        homeRevealMv.set(0)
        return
      }
      edgeDraggingRef.current = true
      homeRevealMv.stop()
      homeRevealMv.set(Math.max(0, Math.min(1, progress)))
    },
    [homeRevealMv]
  )

  const handleEdgeCommit = useCallback(() => {
    committedKeyRef.current = keyRef.current
    edgeDraggingRef.current = false
    setEdgeCommitted(true)
    homeRevealMv.stop()
    homeRevealMv.set(1)
  }, [homeRevealMv])

  // Immediately invalidate edgeCommitted during render if the route key already moved off the committed entry.
  const effectiveEdgeCommitted = edgeCommitted && committedKeyRef.current === key

  // Synchronously clear edge commit/drag state whenever we leave detail OR land on a different entryKey (e.g. L2 -> L1).
  useLayoutEffect(() => {
    const keyMoved = committedKeyRef.current !== null && key !== committedKeyRef.current
    if (!isDetail || keyMoved) {
      committedKeyRef.current = null
      edgeDraggingRef.current = false
      setEdgeCommitted(false)
    }
  }, [isDetail, key])

  // Drive L0 underlay reveal/cover continuously on the exact same SPRING_SETTINGS_PUSH curve as foreground.
  const homeCovered = isDetail && !effectiveEdgeCommitted
  useEffect(() => {
    if (!hasPersistentHome || edgeDraggingRef.current) return
    const targetReveal = homeCovered ? 0 : 1
    if (reducedMotion) {
      homeRevealMv.stop()
      homeRevealMv.jump(targetReveal)
      return
    }
    if (Math.abs(homeRevealMv.get() - targetReveal) < 0.001) {
      homeRevealMv.jump(targetReveal)
      return
    }
    const controls = animate(homeRevealMv, targetReveal, SPRING_SETTINGS_PUSH)
    return () => {
      controls.stop()
    }
  }, [hasPersistentHome, homeCovered, homeRevealMv, reducedMotion])

  // Safety fallback ONLY if the committed route stayed unchanged (e.g. pop aborted by a dirty guard).
  useEffect(() => {
    if (!isDetail || !effectiveEdgeCommitted) return
    const timer = window.setTimeout(() => {
      committedKeyRef.current = null
      edgeDraggingRef.current = false
      setEdgeCommitted(false)
    }, EDGE_COMMIT_RESET_FALLBACK_MS)
    return () => window.clearTimeout(timer)
  }, [effectiveEdgeCommitted, isDetail])

  // Attach rubber-band scrolling to persistent L0 home container (skipping if self-managed).
  useEffect(() => {
    if (!hasPersistentHome) return
    const host = homeHostRef.current
    if (!host) return
    return attachManagedSettingsRubberBand(host)
  }, [hasPersistentHome])

  // Sync inert attribute on persistent L0 underlay when a detail page covers it.
  useEffect(() => {
    const host = homeHostRef.current
    if (!host) return
    host.inert = isDetail && !effectiveEdgeCommitted
  }, [effectiveEdgeCommitted, isDetail])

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

  const popStack = useCallback(async () => {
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
  }, [])

  useImperativeHandle(
    ref,
    () => ({
      canPop: () => entriesRef.current.length > 1,
      reset: () => {
        const top = entriesRef.current[entriesRef.current.length - 1]
        if (top) entriesRef.current = [top]
      },
      pop: popStack,
    }),
    [popStack]
  )

  const handleEdgePop = useCallback(() => {
    if (onEdgePop) {
      onEdgePop()
      return
    }
    void popStack().then((handled) => {
      if (!handled) {
        void router.navigate({ to: '/settings', search: {}, replace: true })
      }
    })
  }, [onEdgePop, popStack])

  // Persistent L0 (AndroidSettingsHome) mode: true iOS spatial Push/Pop with parallax underlay and edge swipe-back.
  // Detail uses stable key="detail" inside AnimatePresence so L1 <-> L2 NEVER mounts two live <Outlet /> trees.
  if (hasPersistentHome) {
    return (
      <div className="yachiyo-settings-stack" data-direction={direction} data-detail-active={isDetail ? 'true' : 'false'}>
        <motion.div
          ref={homeHostRef}
          className="yachiyo-settings-stack-home"
          initial={false}
          aria-hidden={homeCovered || undefined}
          data-settings-path="/settings"
          data-settings-active={homeCovered ? 'false' : 'true'}
          style={reducedMotion ? undefined : { x: homeX, scale: homeScale }}
        >
          {homeContent}
          <motion.div
            className="yachiyo-settings-stack-scrim"
            aria-hidden="true"
            initial={{ opacity: 0 }}
            style={{ opacity: reducedMotion ? 0 : homeScrimOpacity }}
          />
        </motion.div>

        <AnimatePresence initial={false}>
          {isDetail && (
            <SettingsStackPage
              key="detail"
              pathname={normalizedPath}
              entryKey={key}
              direction={direction}
              isDetail
              enableFullSlide
              canEdgeSwipeToHome={popTargetIsHome}
              wide={wide}
              edgeCommitted={effectiveEdgeCommitted}
              onEdgeProgress={handleEdgeProgress}
              onEdgeCommit={handleEdgeCommit}
              onEdgePop={handleEdgePop}
            >
              {children}
            </SettingsStackPage>
          )}
        </AnimatePresence>
      </div>
    )
  }

  // Fallback single-Outlet mode (wide split-pane or standalone tests without persistent homeContent).
  return (
    <div className="yachiyo-settings-stack" data-direction={direction}>
      <SettingsStackPage
        key={key}
        pathname={normalizedPath}
        entryKey={key}
        direction={direction}
        isDetail={isDetail}
        enableFullSlide={false}
        wide={wide}
      >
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
  const transition = reducedMotion ? REDUCED_TRANSITION : { duration: 0.2, ease: [0.22, 1, 0.36, 1] as const }
  const exitTransition = reducedMotion ? REDUCED_TRANSITION : { duration: 0.14, ease: [0.22, 1, 0.36, 1] as const }
  const variants: Variants = {
    enter: (custom: number) => ({
      x: reducedMotion ? 0 : custom > 0 ? 12 : -12,
      opacity: reducedMotion ? 1 : 0,
    }),
    center: { x: 0, opacity: 1 },
    exit: (custom: number) => ({
      x: reducedMotion ? 0 : custom > 0 ? -10 : 10,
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
