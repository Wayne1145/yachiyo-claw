import {
  animate,
  LayoutGroup,
  motion,
  type MotionValue,
  useMotionValue,
  useMotionValueEvent,
  useReducedMotion,
  useTransform,
} from 'framer-motion'
import {
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import { type AndroidShellTab, getAndroidShellTabs } from '@/mobile/android-app-shell'
import { triggerHaptic } from '@/mobile/haptics'
import { useSettingsStore } from '@/stores/settingsStore'
import { useUpdateStore } from '@/stores/updateStore'
import {
  AndroidDockQuickMenu,
  type DockQuickAction,
  type DockQuickMenuState,
} from './AndroidDockQuickMenu'
import {
  LAYOUT_GROUPS,
  LAYOUT_IDS,
  resolveMobileTransition,
  SPRING_SNAPPY,
  SPRING_TAP,
  TAP_PRESS_ICON_SCALE,
} from './mobile-motion'

type BottomNavigationStyle = CSSProperties & {
  '--yachiyo-tab-count': number
}

export interface BottomNavigationTransition {
  sourceIndex: number
  targetIndex: number
  progress: MotionValue<number>
  source?: 'tap' | 'drag'
}

export interface DockQuickMenuVisibilityState {
  open: boolean
  transitioning: boolean
}

const PRESS_SWELL_DELAY_MS = 90
const LONG_PRESS_DELAY_MS = 380
const SCRUB_SLOP_PX = 8
const MENU_HIT_SLOP_PX = 6

const ICON_VARIANTS = {
  rest: { scale: 1 },
  active: { scale: 1 },
  tap: { scale: TAP_PRESS_ICON_SCALE },
}

interface DockPointerSession {
  pointerId: number
  startTab: AndroidShellTab
  startIndex: number
  startX: number
  startY: number
  lastMovePos: number
  lastMoveTime: number
  gridRect: DOMRect | null
  buttonEl: HTMLElement
  mode: 'pending' | 'scrubbing' | 'menu-drag'
  hoveredIndex: number
  pressTimer: ReturnType<typeof setTimeout> | null
  longPressTimer: ReturnType<typeof setTimeout> | null
}

interface CachedMenuActionRect {
  id: string
  left: number
  right: number
  top: number
  bottom: number
}

function measureDockMenuActionRects(menuEl: HTMLDivElement | null): CachedMenuActionRect[] {
  if (!menuEl) return []
  const items = menuEl.querySelectorAll<HTMLElement>('[data-dock-action-id]')
  const rects: CachedMenuActionRect[] = []
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]
    const id = item.dataset.dockActionId
    if (!id) continue
    const rect = item.getBoundingClientRect()
    rects.push({ id, left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom })
  }
  return rects
}

function hitTestCachedMenuRects(
  rects: readonly CachedMenuActionRect[],
  clientX: number,
  clientY: number
): string | null {
  for (let i = 0; i < rects.length; i += 1) {
    const rect = rects[i]
    if (
      clientX >= rect.left - MENU_HIT_SLOP_PX &&
      clientX <= rect.right + MENU_HIT_SLOP_PX &&
      clientY >= rect.top - MENU_HIT_SLOP_PX &&
      clientY <= rect.bottom + MENU_HIT_SLOP_PX
    ) {
      return rect.id
    }
  }
  return null
}

export function AndroidBottomNavigation({
  activeTab,
  onChange,
  items: providedItems,
  presentationIndex,
  transition,
  reducedMotion,
  vertical = false,
  getQuickActions,
  onQuickMenuStateChange,
}: {
  activeTab: AndroidShellTab
  onChange: (tab: AndroidShellTab) => void
  items?: readonly ReturnType<typeof getAndroidShellTabs>[number][]
  presentationIndex?: MotionValue<number>
  transition?: BottomNavigationTransition
  reducedMotion?: boolean
  vertical?: boolean
  getQuickActions?: (tab: AndroidShellTab) => readonly DockQuickAction[]
  onQuickMenuStateChange?: (state: DockQuickMenuVisibilityState) => void
}) {
  const { t, i18n } = useTranslation()
  const overrides = useSettingsStore((state) => state.featureOverrides)
  const hasSettingsUpdateBadge = useUpdateStore(
    (state) =>
      state.status === 'available' ||
      state.status === 'downloading' ||
      state.status === 'downloaded' ||
      state.status === 'permission-required' ||
      state.status === 'error'
  )
  const defaultItems = useMemo(() => getAndroidShellTabs(overrides), [overrides])
  const items = providedItems ?? defaultItems
  const prefersReducedMotion = useReducedMotion()
  const shouldReduceMotion = reducedMotion ?? Boolean(prefersReducedMotion)
  const activeIndex = items.findIndex((item) => item.id === activeTab)
  const direction = i18n.dir() === 'rtl' ? -1 : 1

  const [pressingIndex, setPressingIndex] = useState<number | null>(null)
  const [scrubIndex, setScrubIndex] = useState<number | null>(null)
  const [quickMenu, setQuickMenu] = useState<DockQuickMenuState | null>(null)
  const [quickMenuTransitioning, setQuickMenuTransitioning] = useState(false)
  const [highlightedActionId, setHighlightedActionId] = useState<string | null>(null)
  const [reselectPulse, setReselectPulse] = useState(0)

  const gridRef = useRef<HTMLDivElement | null>(null)
  const pillRef = useRef<HTMLSpanElement | null>(null)
  const lensInnerRef = useRef<HTMLSpanElement | null>(null)
  const quickMenuRef = useRef<HTMLDivElement | null>(null)
  const cachedMenuRectsRef = useRef<CachedMenuActionRect[] | null>(null)
  const stretchSpringRef = useRef<{
    rafId: number
    lastTime: number
    primary: number
    cross: number
    vPrimary: number
    vCross: number
    targetPrimary: number
    targetCross: number
    holding: boolean
  }>({
    rafId: 0,
    lastTime: 0,
    primary: 1,
    cross: 1,
    vPrimary: 0,
    vCross: 0,
    targetPrimary: 1,
    targetCross: 1,
    holding: false,
  })
  const pointerSessionRef = useRef<DockPointerSession | null>(null)
  const suppressClickTabRef = useRef<AndroidShellTab | null>(null)
  const highlightedActionIdRef = useRef<string | null>(null)
  const quickMenuRefState = useRef<DockQuickMenuState | null>(null)
  const wasLiveDragRef = useRef(false)
  const lastQuickMenuReportRef = useRef<DockQuickMenuVisibilityState>({ open: false, transitioning: false })

  quickMenuRefState.current = quickMenu
  highlightedActionIdRef.current = highlightedActionId

  const isScrubbing = scrubIndex !== null && !shouldReduceMotion
  const isTapTransition = Boolean(transition && transition.source === 'tap')
  const isLiveDrag = Boolean(transition && transition.source !== 'tap' && !shouldReduceMotion)

  // On tap, hand the shared layoutId pill straight to the target slot so Framer Motion springs smoothly
  // (interruptible mid-flight). During finger drag or scrubbing, track delta 1:1.
  const pillOwnerIndex =
    activeIndex < 0
      ? -1
      : isScrubbing && scrubIndex !== null
        ? scrubIndex
        : isTapTransition && !shouldReduceMotion && transition
          ? transition.targetIndex
          : activeIndex

  const fallbackPresentationIndex = useMotionValue(Math.max(0, activeIndex))
  const resolvedPresentationIndex = presentationIndex ?? fallbackPresentationIndex
  const fallbackProgress = useMotionValue(0)
  const resolvedProgress = transition?.progress ?? fallbackProgress

  useEffect(() => {
    if (!presentationIndex) fallbackPresentationIndex.set(Math.max(0, activeIndex))
  }, [activeIndex, fallbackPresentationIndex, presentationIndex])

  useEffect(() => {
    const nextOpen = Boolean(quickMenu)
    const nextTransitioning = quickMenuTransitioning
    const prev = lastQuickMenuReportRef.current
    if (prev.open === nextOpen && prev.transitioning === nextTransitioning) return
    lastQuickMenuReportRef.current = { open: nextOpen, transitioning: nextTransitioning }
    onQuickMenuStateChange?.({ open: nextOpen, transitioning: nextTransitioning })
  }, [onQuickMenuStateChange, quickMenu, quickMenuTransitioning])

  // Safety guard: ensure quickMenuTransitioning can never stall true if Framer Motion skips onAnimationComplete.
  useEffect(() => {
    if (!quickMenuTransitioning) return
    const timer = window.setTimeout(() => {
      setQuickMenuTransitioning(false)
    }, 360)
    return () => window.clearTimeout(timer)
  }, [quickMenuTransitioning])

  const clearPointerTimers = useCallback((session: DockPointerSession | null) => {
    if (!session) return
    if (session.pressTimer) {
      clearTimeout(session.pressTimer)
      session.pressTimer = null
    }
    if (session.longPressTimer) {
      clearTimeout(session.longPressTimer)
      session.longPressTimer = null
    }
  }, [])

  const stopStretchSpring = useCallback((clearStyle: boolean) => {
    const spring = stretchSpringRef.current
    if (spring.rafId) {
      cancelAnimationFrame(spring.rafId)
      spring.rafId = 0
    }
    spring.lastTime = 0
    spring.holding = false
    spring.primary = 1
    spring.cross = 1
    spring.vPrimary = 0
    spring.vCross = 0
    spring.targetPrimary = 1
    spring.targetCross = 1
    if (clearStyle) {
      lensInnerRef.current?.style.removeProperty('transform')
    }
  }, [])

  const kickStretchSpring = useCallback(
    (targetPrimary: number, targetCross: number, holding: boolean) => {
      const inner = lensInnerRef.current
      if (!inner || shouldReduceMotion) {
        stopStretchSpring(true)
        return
      }
      const spring = stretchSpringRef.current
      spring.targetPrimary = targetPrimary
      spring.targetCross = targetCross
      spring.holding = holding

      const step = (timestamp: number) => {
        spring.rafId = 0
        const node = lensInnerRef.current
        if (!node) return
        const dt = Math.min(1 / 30, Math.max(1 / 240, spring.lastTime > 0 ? (timestamp - spring.lastTime) / 1000 : 1 / 120))
        spring.lastTime = timestamp

        // While holding/paused during scrubbing, smoothly relax velocity boost back toward resting press swell.
        const restPrimary = spring.holding ? 1.07 : 1
        const restCross = spring.holding ? 1.04 : 1
        spring.targetPrimary += (restPrimary - spring.targetPrimary) * Math.min(1, dt * 10)
        spring.targetCross += (restCross - spring.targetCross) * Math.min(1, dt * 10)

        const stiffness = 360
        const damping = 32
        const aP = -stiffness * (spring.primary - spring.targetPrimary) - damping * spring.vPrimary
        const aC = -stiffness * (spring.cross - spring.targetCross) - damping * spring.vCross
        spring.vPrimary += aP * dt
        spring.vCross += aC * dt
        spring.primary += spring.vPrimary * dt
        spring.cross += spring.vCross * dt

        const settled =
          !spring.holding &&
          Math.abs(spring.primary - 1) < 0.002 &&
          Math.abs(spring.cross - 1) < 0.002 &&
          Math.abs(spring.vPrimary) < 0.02 &&
          Math.abs(spring.vCross) < 0.02

        if (settled) {
          spring.primary = 1
          spring.cross = 1
          spring.vPrimary = 0
          spring.vCross = 0
          spring.lastTime = 0
          node.style.removeProperty('transform')
          return
        }

        node.style.transform = vertical
          ? `scale3d(${spring.cross.toFixed(4)}, ${spring.primary.toFixed(4)}, 1)`
          : `scale3d(${spring.primary.toFixed(4)}, ${spring.cross.toFixed(4)}, 1)`

        const holdingSettled =
          spring.holding &&
          Math.abs(spring.primary - restPrimary) < 0.002 &&
          Math.abs(spring.cross - restCross) < 0.002 &&
          Math.abs(spring.vPrimary) < 0.02 &&
          Math.abs(spring.vCross) < 0.02
        if (!holdingSettled) {
          spring.rafId = requestAnimationFrame(step)
        } else {
          spring.lastTime = 0
        }
      }

      if (!spring.rafId) {
        spring.lastTime = typeof performance !== 'undefined' ? performance.now() : Date.now()
        spring.rafId = requestAnimationFrame(step)
      }
    },
    [shouldReduceMotion, stopStretchSpring, vertical]
  )

  useEffect(() => {
    return () => {
      clearPointerTimers(pointerSessionRef.current)
      pointerSessionRef.current = null
      stopStretchSpring(false)
    }
  }, [clearPointerTimers, stopStretchSpring])

  const hasTransition = Boolean(transition)
  const hasPresentationIndex = Boolean(presentationIndex)
  const transitionSpan = transition ? Math.max(1, Math.abs(transition.targetIndex - transition.sourceIndex)) : 1

  const syncDragOffset = useCallback(
    (currentPresentationIndex: number) => {
      const node = pillRef.current
      if (!node || !isLiveDrag || isScrubbing) return
      if (activeIndex < 0 || !hasPresentationIndex) {
        node.style.removeProperty('transform')
        return
      }
      const delta = currentPresentationIndex - activeIndex
      if (Math.abs(delta) < 0.0005) {
        node.style.removeProperty('transform')
        return
      }
      node.style.transform = vertical
        ? `translate3d(0, ${(delta * 100).toFixed(3)}%, 0)`
        : `translate3d(${(delta * direction * 100).toFixed(3)}%, 0, 0)`
    },
    [activeIndex, direction, hasPresentationIndex, isLiveDrag, isScrubbing, vertical]
  )

  const syncSwell = useCallback(
    (progressValue: number) => {
      const inner = lensInnerRef.current
      if (!inner) return
      if (shouldReduceMotion) {
        inner.style.removeProperty('transform')
        return
      }
      if (pressingIndex !== null || isScrubbing) {
        inner.style.transform = vertical ? 'scale3d(1.0400, 1.0700, 1)' : 'scale3d(1.0700, 1.0400, 1)'
        return
      }
      if (!hasTransition) {
        inner.style.removeProperty('transform')
        return
      }
      const clamped = Math.max(0, Math.min(1, progressValue))
      const bell = Math.sin(clamped * Math.PI)
      // Volume-preserving liquid droplet stretch: elongates along travel axis while compressing cross axis.
      const primaryStretch = Math.min(0.24, 0.12 + 0.04 * transitionSpan)
      const primaryScale = 1 + primaryStretch * bell
      const crossScale = 1 - 0.06 * bell
      inner.style.transform = vertical
        ? `scale3d(${crossScale.toFixed(4)}, ${primaryScale.toFixed(4)}, 1)`
        : `scale3d(${primaryScale.toFixed(4)}, ${crossScale.toFixed(4)}, 1)`
    },
    [hasTransition, isScrubbing, pressingIndex, shouldReduceMotion, transitionSpan, vertical]
  )

  useMotionValueEvent(resolvedPresentationIndex, 'change', syncDragOffset)
  useMotionValueEvent(resolvedProgress, 'change', syncSwell)

  useLayoutEffect(() => {
    const wasLiveDrag = wasLiveDragRef.current
    wasLiveDragRef.current = isLiveDrag
    if (isLiveDrag) {
      syncDragOffset(resolvedPresentationIndex.get())
    } else if (wasLiveDrag) {
      // Only clear imperative drag offset on live-drag exit; never wipe Framer Motion's in-flight layoutId transform.
      pillRef.current?.style.removeProperty('transform')
    }
  }, [isLiveDrag, resolvedPresentationIndex, syncDragOffset])

  useLayoutEffect(() => {
    if (shouldReduceMotion) {
      stopStretchSpring(true)
      return
    }
    if (!hasTransition && pressingIndex === null && !isScrubbing) {
      if (stretchSpringRef.current.rafId === 0) {
        lensInnerRef.current?.style.removeProperty('transform')
      }
    } else if (hasTransition) {
      stopStretchSpring(false)
      syncSwell(resolvedProgress.get())
    } else {
      syncSwell(resolvedProgress.get())
    }
  }, [hasTransition, isScrubbing, pressingIndex, resolvedProgress, shouldReduceMotion, stopStretchSpring, syncSwell])

  const openQuickMenuForTab = useCallback(
    (tab: AndroidShellTab, buttonEl: HTMLElement) => {
      if (!getQuickActions) return false
      const actions = getQuickActions(tab)
      if (!actions || actions.length === 0) return false
      const rect = buttonEl.getBoundingClientRect()
      const descriptor = items.find((item) => item.id === tab)
      cachedMenuRectsRef.current = null
      setQuickMenuTransitioning(true)
      setHighlightedActionId(null)
      setQuickMenu({
        tab,
        tabLabel: String(t(descriptor?.label ?? tab)),
        anchorRect: {
          left: rect.left,
          top: rect.top,
          width: rect.width,
          height: rect.height,
        },
        actions,
      })
      return true
    },
    [getQuickActions, items, t]
  )

  const closeQuickMenu = useCallback(() => {
    cachedMenuRectsRef.current = null
    setQuickMenu(null)
    setHighlightedActionId(null)
  }, [])

  const handleSelectQuickAction = useCallback(
    (action: DockQuickAction) => {
      cachedMenuRectsRef.current = null
      setQuickMenu(null)
      setHighlightedActionId(null)
      action.onSelect()
    },
    []
  )

  const handleQuickMenuSettled = useCallback(() => {
    if (quickMenuRef.current) {
      cachedMenuRectsRef.current = measureDockMenuActionRects(quickMenuRef.current)
    }
  }, [])

  const resolveSlotIndexAtPointer = useCallback(
    (clientX: number, clientY: number, cachedRect?: DOMRect | null): number => {
      if (items.length === 0) return Math.max(0, activeIndex)
      const rect = cachedRect ?? gridRef.current?.getBoundingClientRect()
      if (!rect) return Math.max(0, activeIndex)
      if (vertical) {
        if (rect.height <= 0) return Math.max(0, activeIndex)
        const ratio = (clientY - rect.top) / rect.height
        return Math.max(0, Math.min(items.length - 1, Math.floor(ratio * items.length)))
      }
      if (rect.width <= 0) return Math.max(0, activeIndex)
      const normalizedX = direction === -1 ? rect.right - clientX : clientX - rect.left
      const ratio = normalizedX / rect.width
      return Math.max(0, Math.min(items.length - 1, Math.floor(ratio * items.length)))
    },
    [activeIndex, direction, items.length, vertical]
  )

  const handleItemPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLButtonElement>, tab: AndroidShellTab, index: number) => {
      if (typeof event.button === 'number' && event.button !== 0) return
      clearPointerTimers(pointerSessionRef.current)

      const buttonEl = event.currentTarget
      // Measure grid bounds once at pointerdown so 120Hz scrubbing pointermove performs zero DOM layout reads.
      const gridRect = gridRef.current?.getBoundingClientRect() ?? null
      const session: DockPointerSession = {
        pointerId: event.pointerId,
        startTab: tab,
        startIndex: index,
        startX: event.clientX,
        startY: event.clientY,
        lastMovePos: vertical ? event.clientY : event.clientX,
        lastMoveTime: event.timeStamp || performance.now(),
        gridRect,
        buttonEl,
        mode: 'pending',
        hoveredIndex: index,
        pressTimer: null,
        longPressTimer: null,
      }
      pointerSessionRef.current = session

      session.pressTimer = setTimeout(() => {
        if (pointerSessionRef.current !== session || session.mode !== 'pending') return
        setPressingIndex(index)
        triggerHaptic('impact-light')
      }, PRESS_SWELL_DELAY_MS)

      if (getQuickActions) {
        session.longPressTimer = setTimeout(() => {
          if (pointerSessionRef.current !== session || session.mode !== 'pending') return
          const opened = openQuickMenuForTab(tab, buttonEl)
          if (!opened) return
          session.mode = 'menu-drag'
          suppressClickTabRef.current = tab
          setPressingIndex(null)
          triggerHaptic('long-press')
          try {
            gridRef.current?.setPointerCapture(session.pointerId)
          } catch {
            // Ignore synthetic pointers without native capture support.
          }
        }, LONG_PRESS_DELAY_MS)
      }
    },
    [clearPointerTimers, getQuickActions, openQuickMenuForTab, vertical]
  )

  const handleGridPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const session = pointerSessionRef.current
      if (!session || session.pointerId !== event.pointerId) return

      if (session.mode === 'menu-drag') {
        if (!cachedMenuRectsRef.current || cachedMenuRectsRef.current.length === 0) {
          cachedMenuRectsRef.current = measureDockMenuActionRects(quickMenuRef.current)
        }
        const hitId = hitTestCachedMenuRects(cachedMenuRectsRef.current, event.clientX, event.clientY)
        if (hitId !== highlightedActionIdRef.current) {
          setHighlightedActionId(hitId)
          if (hitId) triggerHaptic('selection')
        }
        return
      }

      const dx = event.clientX - session.startX
      const dy = event.clientY - session.startY
      const primaryDelta = vertical ? dy : dx
      const crossDelta = vertical ? dx : dy

      if (session.mode === 'pending') {
        if (Math.hypot(dx, dy) < SCRUB_SLOP_PX) return
        // Cancel long-press once finger drifts past slop.
        if (session.longPressTimer) {
          clearTimeout(session.longPressTimer)
          session.longPressTimer = null
        }
        if (Math.abs(primaryDelta) >= Math.abs(crossDelta) && items.length > 1) {
          session.mode = 'scrubbing'
          suppressClickTabRef.current = session.startTab
          setPressingIndex(session.startIndex)
          setScrubIndex(session.startIndex)
          try {
            gridRef.current?.setPointerCapture(session.pointerId)
          } catch {
            // Ignore synthetic pointers without native capture support.
          }
        } else {
          clearPointerTimers(session)
          pointerSessionRef.current = null
          setPressingIndex(null)
          return
        }
      }

      if (session.mode === 'scrubbing') {
        const now = event.timeStamp || performance.now()
        const currentPos = vertical ? event.clientY : event.clientX
        const dt = Math.max(4, now - session.lastMoveTime)
        const speedPxPerSec = Math.abs(currentPos - session.lastMovePos) / (dt / 1000)
        session.lastMovePos = currentPos
        session.lastMoveTime = now

        const nextIndex = resolveSlotIndexAtPointer(event.clientX, event.clientY, session.gridRect)
        if (nextIndex !== session.hoveredIndex) {
          session.hoveredIndex = nextIndex
          setScrubIndex(nextIndex)
          triggerHaptic('selection')
        }

        // Velocity-coupled liquid droplet stretch driven by continuous rAF spring (decays organically if finger pauses,
        // and clamps outer edge slots slightly tighter so the capsule never clips against dock radius).
        if (!shouldReduceMotion) {
          const isEdgeSlot = nextIndex === 0 || nextIndex === items.length - 1
          const maxVelocityStretch = isEdgeSlot ? 0.08 : 0.16
          const velocityStretch = Math.min(maxVelocityStretch, speedPxPerSec / 3200)
          const primaryScale = (isEdgeSlot ? 1.04 : 1.07) + velocityStretch
          const crossScale = Math.max(0.93, 1.04 - velocityStretch * 0.45)
          kickStretchSpring(primaryScale, crossScale, true)
        }
      }
    },
    [clearPointerTimers, items.length, kickStretchSpring, resolveSlotIndexAtPointer, shouldReduceMotion, vertical]
  )

  const finishGridPointer = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
      const session = pointerSessionRef.current
      if (!session || session.pointerId !== event.pointerId) return
      clearPointerTimers(session)
      pointerSessionRef.current = null
      setPressingIndex(null)

      try {
        if (gridRef.current?.hasPointerCapture(event.pointerId)) {
          gridRef.current.releasePointerCapture(event.pointerId)
        }
      } catch {
        // Ignore already-released pointer capture.
      }

      if (session.mode === 'menu-drag') {
        const activeActionId = highlightedActionIdRef.current
        const currentMenu = quickMenuRefState.current
        if (!cancelled && activeActionId && currentMenu) {
          const matched = currentMenu.actions.find((candidate) => candidate.id === activeActionId)
          if (matched) {
            triggerHaptic('confirm')
            handleSelectQuickAction(matched)
          }
        } else if (cancelled) {
          closeQuickMenu()
        }
        return
      }

      if (session.mode === 'scrubbing') {
        const targetItem = items[session.hoveredIndex]
        setScrubIndex(null)
        kickStretchSpring(1, 1, false)
        if (!cancelled && targetItem) {
          triggerHaptic('selection')
          onChange(targetItem.id)
        }
      }
    },
    [clearPointerTimers, closeQuickMenu, handleSelectQuickAction, items, kickStretchSpring, onChange]
  )

  const handleTabClick = useCallback(
    (tab: AndroidShellTab) => {
      if (suppressClickTabRef.current === tab) {
        suppressClickTabRef.current = null
        return
      }
      suppressClickTabRef.current = null
      if (tab === activeTab) {
        setReselectPulse((count) => count + 1)
        triggerHaptic('impact-light')
      } else {
        triggerHaptic('selection')
      }
      onChange(tab)
    },
    [activeTab, onChange]
  )

  const style: BottomNavigationStyle = {
    '--yachiyo-tab-count': Math.max(1, items.length),
  }
  const pillTransition = resolveMobileTransition(SPRING_SNAPPY, shouldReduceMotion)

  return (
    <nav
      className="yachiyo-bottom-nav"
      data-transitioning={transition || isScrubbing ? 'true' : 'false'}
      data-pressing={pressingIndex !== null ? 'true' : undefined}
      data-scrubbing={isScrubbing ? 'true' : undefined}
      data-menu-open={quickMenu ? 'true' : undefined}
      data-orientation={vertical ? 'vertical' : 'horizontal'}
      aria-label={String(t('主导航'))}
    >
      <LayoutGroup id={LAYOUT_GROUPS.bottomNav}>
        <div
          ref={gridRef}
          className="yachiyo-bottom-nav-grid"
          data-glass="chrome"
          style={style}
          onPointerMove={handleGridPointerMove}
          onPointerUp={(event) => finishGridPointer(event, false)}
          onPointerCancel={(event) => finishGridPointer(event, true)}
        >
          {pillOwnerIndex < 0 && <span className="yachiyo-bottom-nav-lens" hidden aria-hidden="true" />}
          {items.map((item, index) => (
            <AndroidBottomNavigationItem
              key={item.id}
              item={item}
              index={index}
              active={activeTab === item.id}
              hostsPill={index === pillOwnerIndex}
              pillDimmed={Boolean(quickMenu && quickMenu.tab === item.id)}
              hasBadge={item.id === 'settings' && hasSettingsUpdateBadge}
              reselectPulse={activeTab === item.id ? reselectPulse : 0}
              pillRef={pillRef}
              lensInnerRef={lensInnerRef}
              pillTransition={pillTransition}
              label={String(t(item.label))}
              transition={transition}
              reducedMotion={shouldReduceMotion}
              onPointerDown={(event) => handleItemPointerDown(event, item.id, index)}
              onContextMenu={(event) => {
                event.preventDefault()
                if (!getQuickActions || quickMenuRefState.current) return
                const opened = openQuickMenuForTab(item.id, event.currentTarget)
                if (opened) {
                  triggerHaptic('long-press')
                }
              }}
              onClick={() => handleTabClick(item.id)}
            />
          ))}
        </div>
      </LayoutGroup>
      <AndroidDockQuickMenu
        menu={quickMenu}
        vertical={vertical}
        reducedMotion={shouldReduceMotion}
        highlightedActionId={highlightedActionId}
        menuRef={quickMenuRef}
        onClose={closeQuickMenu}
        onSelectAction={handleSelectQuickAction}
        onTransitionStateChange={setQuickMenuTransitioning}
        onSettled={handleQuickMenuSettled}
      />
    </nav>
  )
}

function AndroidBottomNavigationItem({
  item,
  index,
  active,
  hostsPill,
  pillDimmed,
  hasBadge,
  reselectPulse,
  pillRef,
  lensInnerRef,
  pillTransition,
  label,
  transition,
  reducedMotion,
  onPointerDown,
  onContextMenu,
  onClick,
}: {
  item: ReturnType<typeof getAndroidShellTabs>[number]
  index: number
  active: boolean
  hostsPill: boolean
  pillDimmed: boolean
  hasBadge: boolean
  reselectPulse: number
  pillRef: React.MutableRefObject<HTMLSpanElement | null>
  lensInnerRef: React.MutableRefObject<HTMLSpanElement | null>
  pillTransition: ReturnType<typeof resolveMobileTransition>
  label: string
  transition?: BottomNavigationTransition
  reducedMotion: boolean
  onPointerDown: (event: ReactPointerEvent<HTMLButtonElement>) => void
  onContextMenu: (event: React.MouseEvent<HTMLButtonElement>) => void
  onClick: () => void
}) {
  const Icon = item.icon
  const fallbackActivation = useMotionValue(active ? 1 : 0)
  const iconBounceScale = useMotionValue(1)
  const prevActiveRef = useRef(active)
  const prevReselectRef = useRef(reselectPulse)

  useEffect(() => fallbackActivation.set(active ? 1 : 0), [active, fallbackActivation])

  // Drive active/reselect icon micro-bounce with authentic SPRING_TAP physics (never remounting the SVG).
  useEffect(() => {
    const becameActive = active && !prevActiveRef.current
    const reselected = reselectPulse !== prevReselectRef.current && reselectPulse > 0
    prevActiveRef.current = active
    prevReselectRef.current = reselectPulse
    if (reducedMotion) {
      iconBounceScale.jump(1)
      return
    }
    if (becameActive || reselected) {
      iconBounceScale.jump(0.86)
      const controls = animate(iconBounceScale, 1, SPRING_TAP)
      return () => controls.stop()
    }
  }, [active, iconBounceScale, reducedMotion, reselectPulse])

  const transitionActivation = useTransform(transition?.progress ?? fallbackActivation, (progress) => {
    if (!transition) return active ? 1 : 0
    if (index === transition.sourceIndex) return 1 - progress
    if (index === transition.targetIndex) return progress
    return 0
  })

  const itemOpacity = useTransform(transitionActivation, [0, 1], [0.76, 1])
  const itemTransform = useTransform(transitionActivation, [0, 1], ['translate3d(0, 1px, 0)', 'translate3d(0, 0, 0)'])
  const supportsColorMix = useMemo(
    () =>
      typeof CSS !== 'undefined' &&
      typeof CSS.supports === 'function' &&
      CSS.supports('color', 'color-mix(in srgb, #000 50%, #fff)'),
    []
  )
  const labelColor = useTransform(transitionActivation, (value) => {
    if (value >= 0.999) return 'var(--yachiyo-tab-active-label-color)'
    if (value <= 0.001) return 'var(--yachiyo-tab-idle-color)'
    if (!supportsColorMix) {
      return value >= 0.5 ? 'var(--yachiyo-tab-active-label-color)' : 'var(--yachiyo-tab-idle-color)'
    }
    return `color-mix(in srgb, var(--yachiyo-tab-active-label-color) ${(value * 100).toFixed(1)}%, var(--yachiyo-tab-idle-color))`
  })
  const iconColor = useTransform(transitionActivation, (value) => {
    if (value >= 0.999) return 'var(--yachiyo-tab-active-icon-color)'
    if (value <= 0.001) return 'var(--yachiyo-tab-idle-color)'
    if (!supportsColorMix) {
      return value >= 0.5 ? 'var(--yachiyo-tab-active-icon-color)' : 'var(--yachiyo-tab-idle-color)'
    }
    return `color-mix(in srgb, var(--yachiyo-tab-active-icon-color) ${(value * 100).toFixed(1)}%, var(--yachiyo-tab-idle-color))`
  })

  return (
    <motion.button
      type="button"
      className="yachiyo-bottom-nav-item"
      data-active={active ? 'true' : 'false'}
      data-pill-host={hostsPill ? 'true' : undefined}
      data-has-badge={hasBadge ? 'true' : undefined}
      aria-current={active ? 'page' : undefined}
      initial={false}
      animate={active && !reducedMotion ? 'active' : 'rest'}
      whileTap={reducedMotion ? undefined : 'tap'}
      onPointerDown={onPointerDown}
      onContextMenu={onContextMenu}
      onClick={onClick}
    >
      {hostsPill && (
        <motion.span
          ref={pillRef}
          layoutId={reducedMotion ? undefined : LAYOUT_IDS.bottomNavPill}
          className="yachiyo-bottom-nav-lens"
          data-dimmed={pillDimmed ? 'true' : undefined}
          transition={pillTransition}
          aria-hidden="true"
        >
          <span ref={lensInnerRef} className="yachiyo-bottom-nav-lens-inner" />
        </motion.span>
      )}
      <motion.span
        className="yachiyo-bottom-nav-item-content"
        style={{
          color: labelColor,
          opacity: itemOpacity,
          transform: reducedMotion ? 'none' : itemTransform,
        }}
      >
        <motion.span
          className="yachiyo-bottom-nav-icon"
          variants={reducedMotion ? undefined : ICON_VARIANTS}
          transition={resolveMobileTransition(SPRING_TAP, reducedMotion)}
          style={{
            position: 'relative',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            lineHeight: 0,
            color: iconColor,
            scale: reducedMotion ? 1 : iconBounceScale,
          }}
          aria-hidden="true"
        >
          <Icon size={22} stroke={active ? 2.1 : 1.75} aria-hidden="true" />
          {hasBadge && (
            <motion.span
              className="yachiyo-bottom-nav-badge-dot"
              initial={reducedMotion ? false : { scale: 0 }}
              animate={{ scale: 1 }}
              transition={resolveMobileTransition(SPRING_TAP, reducedMotion)}
              aria-hidden="true"
            />
          )}
        </motion.span>
        <span>{label}</span>
      </motion.span>
    </motion.button>
  )
}
