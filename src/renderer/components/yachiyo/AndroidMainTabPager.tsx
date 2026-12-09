import { Capacitor } from '@capacitor/core'
import { Keyboard } from '@capacitor/keyboard'
import { IconAlertTriangle, IconMessageCircle, IconRefresh } from '@tabler/icons-react'
import {
  animate,
  motion,
  type MotionValue,
  useMotionValue,
  useMotionValueEvent,
  useReducedMotion,
  useTransform,
} from 'framer-motion'
import {
  Component,
  type ErrorInfo,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import type { AndroidShellTab } from '@/mobile/android-app-shell'
import { triggerHaptic } from '@/mobile/haptics'
import {
  AndroidBottomNavigation,
  type BottomNavigationTransition,
  type DockQuickMenuVisibilityState,
} from './AndroidBottomNavigation'
import type { DockQuickAction } from './AndroidDockQuickMenu'
import {
  appendAndroidPagerSample,
  type AndroidPagerAxisDecision,
  type AndroidPagerPositionSample,
  estimateAndroidPagerVelocity,
  resolveAndroidPagerAxis,
  resolveAndroidPagerTargetIndex,
  rubberBandAndroidPagerOffset,
  shouldCommitAndroidPagerTransition,
} from './android-main-tab-pager-physics'
import { hasOpenAndroidPagerBlockingLayer, useAndroidPagerGesturesLocked } from './android-pager-gesture-lock'
import {
  type AndroidPagerPagePresentation,
  AndroidPagerPagePresentationProvider,
} from './android-pager-page-presentation'
import type { AndroidTabPageActivity } from './android-tab-page-activity'

export type AndroidPagerPhase = 'idle' | 'tracking' | 'settling' | 'routing'

export interface AndroidTabTransitionSnapshot {
  sourceId: AndroidShellTab
  sourceIndex: number
  targetId: AndroidShellTab
  targetIndex: number
  progress: MotionValue<number>
  velocity: MotionValue<number>
  direction: -1 | 1
  requestSource: 'tap' | 'drag'
  transactionId: number
}

export interface AndroidPagerInteractionState {
  systemGestureInsetsCssPx: { left: number; right: number }
  touchExplorationEnabled: boolean
}

export interface AndroidMainTabPagerItem {
  id: AndroidShellTab
  label: string
  icon: React.ComponentType<{
    size?: number | string
    stroke?: number | string
    color?: string
    className?: string
  }>
  order: number
  route: string
}

interface AndroidPagerTransition {
  sourceIndex: number
  targetIndex: number
  targetTab: AndroidShellTab
  source: 'tap' | 'drag'
}

interface ActivePointerGesture {
  pointerId: number
  startX: number
  startY: number
  baseOffset: number
  axis: AndroidPagerAxisDecision
  samples: AndroidPagerPositionSample[]
  resumeTarget: boolean
}

interface AndroidTabErrorBoundaryProps {
  resetKey: string
  variant: 'source' | 'preview'
  onReturnToChat?: () => void
  titleText: string
  previewFallbackText: string
  retryLabel: string
  returnToChatLabel: string
  children: ReactNode
}

interface AndroidTabErrorBoundaryState {
  error: Error | null
  retryCount: number
  capturedResetKey: string
}

export class AndroidTabErrorBoundary extends Component<AndroidTabErrorBoundaryProps, AndroidTabErrorBoundaryState> {
  state: AndroidTabErrorBoundaryState = {
    error: null,
    retryCount: 0,
    capturedResetKey: this.props.resetKey,
  }

  static getDerivedStateFromError(error: Error): Partial<AndroidTabErrorBoundaryState> {
    return { error }
  }

  static getDerivedStateFromProps(
    props: AndroidTabErrorBoundaryProps,
    state: AndroidTabErrorBoundaryState
  ): Partial<AndroidTabErrorBoundaryState> | null {
    if (props.resetKey !== state.capturedResetKey) {
      return {
        error: null,
        capturedResetKey: props.resetKey,
      }
    }
    return null
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`[AndroidTabErrorBoundary:${this.props.variant}] Render error:`, error, info.componentStack)
  }

  private handleRetry = () => {
    this.setState((current) => ({
      error: null,
      retryCount: current.retryCount + 1,
    }))
  }

  private handleReturnToChat = () => {
    this.setState({ error: null })
    this.props.onReturnToChat?.()
  }

  render() {
    const { error, retryCount } = this.state
    const { variant, onReturnToChat, titleText, previewFallbackText, retryLabel, returnToChatLabel, children } =
      this.props

    if (!error) {
      return <div className="yachiyo-tab-error-slot" key={retryCount}>{children}</div>
    }

    const detail = error.message?.trim() || String(error)

    if (variant === 'preview') {
      return (
        <div className="yachiyo-tab-error-boundary yachiyo-tab-error-boundary-preview" role="status">
          <div className="yachiyo-tab-error-card" data-glass="card">
            <div className="yachiyo-tab-error-icon" aria-hidden="true">
              <IconAlertTriangle size={20} />
            </div>
            <strong>{previewFallbackText}</strong>
            <p className="yachiyo-tab-error-detail">{detail}</p>
          </div>
        </div>
      )
    }

    return (
      <div className="yachiyo-tab-error-boundary" role="alert">
        <div className="yachiyo-tab-error-card" data-glass="card">
          <div className="yachiyo-tab-error-icon" aria-hidden="true">
            <IconAlertTriangle size={24} />
          </div>
          <h2>{titleText}</h2>
          <p className="yachiyo-tab-error-detail">{detail}</p>
          <div className="yachiyo-tab-error-actions">
            <button type="button" className="yachiyo-tab-error-btn yachiyo-tab-error-btn-primary" onClick={this.handleRetry}>
              <IconRefresh size={18} aria-hidden="true" />
              <span>{retryLabel}</span>
            </button>
            {onReturnToChat && (
              <button
                type="button"
                className="yachiyo-tab-error-btn yachiyo-tab-error-btn-secondary"
                onClick={this.handleReturnToChat}
              >
                <IconMessageCircle size={18} aria-hidden="true" />
                <span>{returnToChatLabel}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    )
  }
}

const BLOCKED_GESTURE_SELECTOR = [
  'button',
  'a',
  'input',
  'textarea',
  'select',
  '[contenteditable="true"]',
  '[role="button"]',
  '[role="dialog"]',
  '[role="listbox"]',
  '[role="menu"]',
  '[role="slider"]',
  '[role="switch"]',
  '[data-menu-dropdown]',
  '[data-rmiz-modal-overlay]',
  '[data-vaul-drawer]',
  '[data-yachiyo-tab-swipe="block"]',
].join(',')

// Apple WWDC23 `.smooth` (ζ ≈ 1.0, zero full-page overshoot) + velocity inheritance on flick release.
const TAP_SPRING = { type: 'spring' as const, mass: 0.9, stiffness: 480, damping: 42 }
const FLICK_SPRING = { type: 'spring' as const, mass: 0.92, stiffness: 420, damping: 40 }

const INLINE_NON_SCROLLABLE_TAGS = new Set([
  'SPAN',
  'STRONG',
  'EM',
  'B',
  'I',
  'U',
  'SMALL',
  'MARK',
  'CODE',
  'A',
  'IMG',
  'SVG',
  'PATH',
  'CIRCLE',
  'RECT',
  'LINE',
  'POLYLINE',
  'POLYGON',
  'G',
  'BR',
  'LABEL',
])

function gestureStartsInBlockedElement(event: ReactPointerEvent<HTMLElement>): boolean {
  const stopAt = event.currentTarget
  const path = event.nativeEvent.composedPath()
  for (let i = 0; i < path.length; i += 1) {
    const target = path[i]
    if (target === stopAt) break
    if (!(target instanceof Element)) continue
    if (target.matches(BLOCKED_GESTURE_SELECTOR)) return true
    if (!(target instanceof HTMLElement)) continue
    if (target.matches('pre, table')) return true
    if (INLINE_NON_SCROLLABLE_TAGS.has(target.tagName)) continue
    if (target.scrollLeft > 0) return true
    const inlineOverflowX = target.style.overflowX
    if (inlineOverflowX === 'auto' || inlineOverflowX === 'scroll') {
      if (target.scrollWidth > target.clientWidth + 1) return true
      continue
    }
    if (target.scrollWidth > target.clientWidth + 1) {
      const overflowX = getComputedStyle(target).overflowX
      if (overflowX === 'auto' || overflowX === 'scroll') return true
    }
  }
  return false
}

function isKeyboardInput(element: Element | null): element is HTMLElement {
  return Boolean(
    element instanceof HTMLElement &&
      (element.matches('input:not([type="button"]):not([type="checkbox"]):not([type="radio"]), textarea') ||
        element.isContentEditable)
  )
}

function safeReleasePointerCapture(element: HTMLElement | null, pointerId: number): void {
  if (!element) return
  try {
    if (element.hasPointerCapture(pointerId)) {
      element.releasePointerCapture(pointerId)
    }
  } catch {
    // Ignore when pointer capture was already released or the element detached.
  }
}

function safeSetPointerCapture(element: HTMLElement | null, pointerId: number): void {
  if (!element) return
  try {
    element.setPointerCapture(pointerId)
  } catch {
    // Ignore synthetic or detached pointers.
  }
}

export function AndroidMainTabPager({
  activeTab,
  items,
  children,
  renderSource,
  renderPreview,
  onChange,
  onPreloadTab,
  beforeChange,
  onReselectTab,
  onTransitionChange,
  onReturnToChat,
  sourceResetKey,
  interactionState,
  verticalNavigation = false,
  getQuickActions,
  onQuickMenuStateChange,
}: {
  activeTab: AndroidShellTab
  items: readonly AndroidMainTabPagerItem[]
  children: ReactNode
  renderSource?: (activity: AndroidTabPageActivity) => ReactNode
  renderPreview: (tab: AndroidShellTab) => ReactNode
  onChange: (tab: AndroidShellTab) => Promise<void> | void
  onPreloadTab?: (tab: AndroidShellTab) => void
  beforeChange?: (targetTab: AndroidShellTab) => Promise<boolean> | boolean
  onReselectTab?: (tab: AndroidShellTab) => Promise<void> | void
  onTransitionChange?: (snapshot: AndroidTabTransitionSnapshot | undefined) => void
  onReturnToChat?: () => void
  sourceResetKey?: string
  interactionState?: AndroidPagerInteractionState
  verticalNavigation?: boolean
  getQuickActions?: (tab: AndroidShellTab) => readonly DockQuickAction[]
  onQuickMenuStateChange?: (state: DockQuickMenuVisibilityState) => void
}) {
  const { t, i18n } = useTranslation()
  const reducedMotion = Boolean(useReducedMotion())
  const gesturesLocked = useAndroidPagerGesturesLocked()
  const trackRef = useRef<HTMLDivElement>(null)
  const sourcePageRef = useRef<HTMLDivElement>(null)
  const rtlRef = useRef(false)
  const pointerRef = useRef<ActivePointerGesture>()
  const animationRef = useRef<Array<ReturnType<typeof animate>>>([])
  const keyboardCleanupRef = useRef<() => void>()
  const keyboardDismissalInProgressRef = useRef(false)
  const transactionRef = useRef(0)
  const widthRef = useRef(1)
  const sourceIndexRef = useRef(0)
  const targetIndexRef = useRef<number>()
  const targetBaseRef = useRef(0)
  const phaseRef = useRef<AndroidPagerPhase>('idle')
  const prevActiveTabRef = useRef<AndroidShellTab>(activeTab)
  const drivePresentationFromOffsetRef = useRef(true)
  const driveProgressFromOffsetRef = useRef(true)
  const [phase, setPhase] = useState<AndroidPagerPhase>('idle')
  const [transition, setTransition] = useState<AndroidPagerTransition>()
  const offset = useMotionValue(0)
  const progress = useMotionValue(0)
  const presentationIndex = useMotionValue(0)
  const releaseVelocity = useMotionValue(0)
  const targetBase = useMotionValue(0)

  // Cache RTL direction on mount and language change so 120Hz pointermove never calls getComputedStyle.
  useLayoutEffect(() => {
    const node = trackRef.current
    const docRtl = typeof document !== 'undefined' && (document.documentElement.dir === 'rtl' || document.dir === 'rtl')
    rtlRef.current = i18n.dir() === 'rtl' || docRtl || (node ? getComputedStyle(node).direction === 'rtl' : false)
  }, [i18n, i18n.language])

  // Soft rubber-band damping beyond the target bounds instead of a hard 2px flat clamp on high-velocity flicks.
  const resolveVisualOffset = useCallback((value: number) => {
    if (targetIndexRef.current === undefined) return value
    const targetOffset = -targetBaseRef.current
    const lower = Math.min(0, targetOffset)
    const upper = Math.max(0, targetOffset)
    if (value < lower) {
      return lower + rubberBandAndroidPagerOffset(value - lower, Math.max(120, widthRef.current))
    }
    if (value > upper) {
      return upper + rubberBandAndroidPagerOffset(value - upper, Math.max(120, widthRef.current))
    }
    return value
  }, [])

  const targetTransform = useTransform([offset, targetBase], (values) => {
    const currentOffset = resolveVisualOffset(Number(values[0]))
    const currentTargetBase = Number(values[1])
    return reducedMotion ? 'translate3d(0, 0, 0)' : `translate3d(${currentOffset + currentTargetBase}px, 0, 0)`
  })
  const targetOpacity = useTransform(progress, [0, 1], [reducedMotion ? 0 : 1, 1])
  const seamTransform = useTransform([offset, targetBase], (values) => {
    const currentOffset = Number(values[0])
    const currentTargetBase = Number(values[1])
    const boundary = currentTargetBase >= 0 ? currentOffset + currentTargetBase : currentOffset
    return `translate3d(${boundary}px, 0, 0)`
  })
  const activeIndex = items.findIndex((item) => item.id === activeTab)
  const sourceActivity: AndroidTabPageActivity =
    phase === 'idle' ? 'active' : phase === 'routing' ? 'inactive' : 'preview'

  sourceIndexRef.current = activeIndex

  const resetSourceInlineStyles = useCallback(() => {
    const node = sourcePageRef.current
    if (!node) return
    node.style.removeProperty('transform')
    node.style.removeProperty('opacity')
  }, [])

  const syncSourceInlineStyles = useCallback(
    (offsetValue: number, progressValue: number) => {
      const node = sourcePageRef.current
      if (!node) return
      if (phaseRef.current === 'idle') {
        node.style.removeProperty('transform')
        node.style.removeProperty('opacity')
        return
      }
      if (reducedMotion) {
        node.style.transform = 'translate3d(0, 0, 0)'
        node.style.opacity = String(Math.max(0, Math.min(1, 1 - progressValue)))
      } else {
        const visualOffset = resolveVisualOffset(offsetValue)
        node.style.transform = `translate3d(${visualOffset}px, 0, 0)`
        node.style.removeProperty('opacity')
      }
    },
    [reducedMotion, resolveVisualOffset]
  )

  const updatePhase = useCallback((nextPhase: AndroidPagerPhase) => {
    phaseRef.current = nextPhase
    setPhase(nextPhase)
  }, [])

  const stopAnimations = useCallback(() => {
    for (const animation of animationRef.current) animation.stop()
    animationRef.current = []
  }, [])

  const updateProgressFromOffset = useCallback(
    (value: number) => {
      const targetIndex = targetIndexRef.current
      const sourceIndex = sourceIndexRef.current
      if (targetIndex === undefined) {
        progress.set(0)
        if (drivePresentationFromOffsetRef.current) presentationIndex.set(sourceIndex)
        syncSourceInlineStyles(value, 0)
        return
      }
      const nextProgress = Math.max(0, Math.min(1, Math.abs(value) / Math.max(1, widthRef.current)))
      if (driveProgressFromOffsetRef.current) progress.set(nextProgress)
      if (drivePresentationFromOffsetRef.current) {
        presentationIndex.set(sourceIndex + (targetIndex - sourceIndex) * nextProgress)
      }
      syncSourceInlineStyles(value, nextProgress)
    },
    [presentationIndex, progress, syncSourceInlineStyles]
  )

  useMotionValueEvent(offset, 'change', updateProgressFromOffset)
  useMotionValueEvent(progress, 'change', (value) => {
    if (reducedMotion && phaseRef.current !== 'idle') {
      syncSourceInlineStyles(offset.get(), value)
    }
  })

  const clearTransition = useCallback(
    (committedIndex = sourceIndexRef.current) => {
      phaseRef.current = 'idle'
      stopAnimations()
      targetIndexRef.current = undefined
      targetBaseRef.current = 0
      targetBase.set(0)
      offset.set(0)
      progress.set(0)
      presentationIndex.set(committedIndex)
      drivePresentationFromOffsetRef.current = true
      driveProgressFromOffsetRef.current = true
      resetSourceInlineStyles()
      setTransition(undefined)
      setPhase('idle')
    },
    [offset, presentationIndex, progress, resetSourceInlineStyles, stopAnimations, targetBase]
  )

  // Guaranteed DOM cleanup whenever the pager rests at idle, plus aborting stale transitions on external route jumps.
  useLayoutEffect(() => {
    const previousActiveTab = prevActiveTabRef.current
    prevActiveTabRef.current = activeTab
    if (sourcePageRef.current) {
      sourcePageRef.current.dataset.activeTab = activeTab
    }
    if (phase !== 'idle') {
      if (activeTab !== previousActiveTab && activeTab !== transition?.targetTab) {
        transactionRef.current += 1
        const activeGesture = pointerRef.current
        pointerRef.current = undefined
        if (activeGesture) {
          safeReleasePointerCapture(trackRef.current, activeGesture.pointerId)
        }
        clearTransition(activeIndex >= 0 ? activeIndex : 0)
        return
      }
      syncSourceInlineStyles(offset.get(), progress.get())
      return
    }
    phaseRef.current = 'idle'
    stopAnimations()
    offset.set(0)
    progress.set(0)
    targetBase.set(0)
    resetSourceInlineStyles()
  }, [
    activeIndex,
    activeTab,
    clearTransition,
    offset,
    phase,
    progress,
    resetSourceInlineStyles,
    stopAnimations,
    syncSourceInlineStyles,
    targetBase,
    transition?.targetTab,
  ])

  useEffect(() => {
    if (!transition) {
      onTransitionChange?.(undefined)
      return
    }
    const sourceId = items[transition.sourceIndex]?.id
    if (!sourceId) return
    onTransitionChange?.({
      sourceId,
      sourceIndex: transition.sourceIndex,
      targetId: transition.targetTab,
      targetIndex: transition.targetIndex,
      progress,
      velocity: releaseVelocity,
      direction: targetBaseRef.current < 0 ? -1 : 1,
      requestSource: transition.source,
      transactionId: transactionRef.current,
    })
  }, [items, onTransitionChange, progress, releaseVelocity, transition])

  useEffect(() => {
    if (transition) return
    offset.set(0)
    progress.set(0)
    presentationIndex.set(activeIndex)
  }, [activeIndex, offset, presentationIndex, progress, transition])

  useEffect(
    () => () => {
      stopAnimations()
      keyboardCleanupRef.current?.()
    },
    [stopAnimations]
  )

  const dismissKeyboardForCommit = useCallback(async () => {
    const focusedElement = document.activeElement
    const track = trackRef.current
    if (!track || !isKeyboardInput(focusedElement)) return
    const frozenTrack = track

    keyboardCleanupRef.current?.()
    keyboardDismissalInProgressRef.current = true
    const measuredHeight = track.clientHeight
    if (measuredHeight > 0) {
      track.style.height = `${measuredHeight}px`
    }
    track.dataset.keyboardSettling = 'true'
    focusedElement.blur()

    if (!Capacitor.isNativePlatform()) {
      keyboardDismissalInProgressRef.current = false
      track.style.removeProperty('height')
      delete track.dataset.keyboardSettling
      return
    }

    await new Promise<void>((resolve) => {
      let completed = false
      let listenerHandle: Awaited<ReturnType<typeof Keyboard.addListener>> | undefined
      const timeout = window.setTimeout(finish, 300)
      function finish() {
        if (completed) return
        completed = true
        window.clearTimeout(timeout)
        if (listenerHandle) void listenerHandle.remove().catch(() => undefined)
        keyboardDismissalInProgressRef.current = false
        frozenTrack.style.removeProperty('height')
        delete frozenTrack.dataset.keyboardSettling
        keyboardCleanupRef.current = undefined
        resolve()
      }
      keyboardCleanupRef.current = finish
      void Keyboard.addListener('keyboardDidHide', finish)
        .then((handle) => {
          if (completed) void handle.remove().catch(() => undefined)
          else listenerHandle = handle
        })
        .catch(() => undefined)
      void Keyboard.hide().catch(finish)
    })
  }, [])

  const setTarget = useCallback(
    (targetIndex: number, source: AndroidPagerTransition['source'], width: number) => {
      const sourceIndex = sourceIndexRef.current
      const targetTab = items[targetIndex]?.id
      if (!targetTab || targetIndex === sourceIndex) return false
      const rtl = rtlRef.current
      const logicalDirection = Math.sign(targetIndex - sourceIndex) || 1
      const visualDirection = rtl ? -logicalDirection : logicalDirection
      targetIndexRef.current = targetIndex
      targetBaseRef.current = visualDirection * width
      targetBase.set(targetBaseRef.current)
      setTransition({ sourceIndex, targetIndex, targetTab, source })
      // Immediately start chunk/route preloading as soon as a target tab is engaged (zero wait for slide settle).
      onPreloadTab?.(targetTab)
      return true
    },
    [items, onPreloadTab, targetBase]
  )

  const settle = useCallback(
    async (
      commit: boolean,
      velocity: number,
      source: AndroidPagerTransition['source'],
      skipBeforeChangeCheck = false
    ) => {
      const targetIndex = targetIndexRef.current
      const targetTab = targetIndex === undefined ? undefined : items[targetIndex]?.id
      const transaction = ++transactionRef.current
      stopAnimations()
      updatePhase('settling')

      let shouldCommit = Boolean(commit && targetIndex !== undefined && targetTab)
      if (shouldCommit && targetTab && !skipBeforeChangeCheck && beforeChange) {
        const guardResult = beforeChange(targetTab)
        const allowed = typeof guardResult === 'boolean' ? guardResult : await guardResult
        if (transaction !== transactionRef.current) return
        if (!allowed) shouldCommit = false
      }

      if (!shouldCommit || targetIndex === undefined || !targetTab) {
        drivePresentationFromOffsetRef.current = false
        driveProgressFromOffsetRef.current = !reducedMotion
        const animations = reducedMotion
          ? [
              animate(progress, 0, { duration: 0.16, ease: [0.23, 1, 0.32, 1] }),
              animate(presentationIndex, sourceIndexRef.current, { duration: 0.16, ease: [0.23, 1, 0.32, 1] }),
            ]
          : [
              animate(offset, 0, { ...TAP_SPRING, velocity }),
              animate(presentationIndex, sourceIndexRef.current, { ...TAP_SPRING, velocity: 0 }),
            ]
        animationRef.current = animations
        await Promise.all(animations)
        if (transaction === transactionRef.current) clearTransition()
        return
      }

      const targetOffset = -targetBaseRef.current
      // Trigger target chunk/route preload in parallel with the slide animation so mount is instantaneous.
      onPreloadTab?.(targetTab)
      const keyboardDismissal = dismissKeyboardForCommit()
      if (reducedMotion) {
        driveProgressFromOffsetRef.current = false
        offset.set(0)
        drivePresentationFromOffsetRef.current = false
        const progressAnimation = animate(progress, 1, { duration: 0.16, ease: [0.23, 1, 0.32, 1] })
        const presentationAnimation = animate(presentationIndex, targetIndex, {
          duration: 0.16,
          ease: [0.23, 1, 0.32, 1],
        })
        animationRef.current = [progressAnimation, presentationAnimation]
        await Promise.all([progressAnimation, presentationAnimation])
      } else {
        driveProgressFromOffsetRef.current = true
        drivePresentationFromOffsetRef.current = source === 'drag'
        const offsetAnimation = animate(offset, targetOffset, {
          ...(source === 'drag' && Math.abs(velocity) >= 650 ? FLICK_SPRING : TAP_SPRING),
          velocity,
        })
        const animations = [offsetAnimation]
        if (source === 'tap') animations.push(animate(presentationIndex, targetIndex, TAP_SPRING))
        animationRef.current = animations
        await Promise.all(animations)
      }
      await keyboardDismissal
      if (transaction !== transactionRef.current) return

      updatePhase('routing')
      try {
        await onChange(targetTab)
      } catch {
        if (transaction !== transactionRef.current) return
        const recoveryAnimation = animate(offset, 0, TAP_SPRING)
        animationRef.current = [recoveryAnimation]
        await recoveryAnimation
        if (transaction === transactionRef.current) clearTransition()
        return
      }
      if (transaction !== transactionRef.current) return
      clearTransition(targetIndex)
    },
    [
      beforeChange,
      clearTransition,
      dismissKeyboardForCommit,
      items,
      offset,
      onChange,
      onPreloadTab,
      presentationIndex,
      progress,
      reducedMotion,
      stopAnimations,
      updatePhase,
    ]
  )

  const commitTapNavigation = useCallback(
    (tab: AndroidShellTab, targetIndex: number) => {
      if (sourceIndexRef.current < 0) {
        const transaction = ++transactionRef.current
        void Promise.resolve(onChange(tab))
          .then(() => transaction === transactionRef.current)
          .catch(() => undefined)
        return
      }
      const width = Math.max(1, trackRef.current?.clientWidth ?? widthRef.current)
      widthRef.current = width
      stopAnimations()
      if (!setTarget(targetIndex, 'tap', width)) return
      updatePhase('settling')
      void settle(true, 0, 'tap', true)
    },
    [onChange, setTarget, settle, stopAnimations, updatePhase]
  )

  const requestTab = useCallback(
    (tab: AndroidShellTab) => {
      const targetIndex = items.findIndex((item) => item.id === tab)
      if (targetIndex < 0) return

      if (targetIndex === sourceIndexRef.current) {
        if (targetIndexRef.current === undefined) {
          void Promise.resolve(onReselectTab?.(tab)).catch(() => undefined)
          return
        }
        stopAnimations()
        updatePhase('settling')
        void settle(false, 0, 'tap', true)
        return
      }

      if (beforeChange) {
        const guardResult = beforeChange(tab)
        if (guardResult === false) return
        if (guardResult !== true) {
          const pendingTransaction = ++transactionRef.current
          void guardResult
            .then((allowed) => {
              if (!allowed || pendingTransaction !== transactionRef.current) return
              commitTapNavigation(tab, targetIndex)
            })
            .catch(() => undefined)
          return
        }
      }

      commitTapNavigation(tab, targetIndex)
    },
    [beforeChange, commitTapNavigation, items, onReselectTab, settle, stopAnimations, updatePhase]
  )

  const cancelPointerGesture = useCallback(() => {
    pointerRef.current = undefined
  }, [])

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.pointerType !== 'touch') return
      if (!event.isPrimary) {
        const activeGesture = pointerRef.current
        if (activeGesture) {
          pointerRef.current = undefined
          safeReleasePointerCapture(event.currentTarget, activeGesture.pointerId)
          void settle(false, 0, 'drag', true)
        }
        return
      }
      if (
        sourceIndexRef.current < 0 ||
        gesturesLocked ||
        interactionState?.touchExplorationEnabled ||
        hasOpenAndroidPagerBlockingLayer() ||
        gestureStartsInBlockedElement(event)
      ) {
        return
      }
      const rect = event.currentTarget.getBoundingClientRect()
      const leftInset = (interactionState?.systemGestureInsetsCssPx.left ?? 0) + 8
      const rightInset = (interactionState?.systemGestureInsetsCssPx.right ?? 0) + 8
      if (event.clientX - rect.left <= leftInset || rect.right - event.clientX <= rightInset) return

      stopAnimations()
      transactionRef.current += 1
      widthRef.current = Math.max(1, event.currentTarget.clientWidth)
      pointerRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        baseOffset: offset.get(),
        axis: 'pending',
        samples: [{ position: event.clientX, time: event.timeStamp }],
        resumeTarget: targetIndexRef.current !== undefined,
      }
    },
    [gesturesLocked, interactionState, offset, settle, stopAnimations]
  )

  const onPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const gesture = pointerRef.current
      if (!gesture || gesture.pointerId !== event.pointerId) return
      const dx = event.clientX - gesture.startX
      const dy = event.clientY - gesture.startY
      if (gesture.axis === 'pending') {
        gesture.axis = resolveAndroidPagerAxis(dx, dy)
        if (gesture.axis === 'vertical') {
          cancelPointerGesture()
          if (gesture.resumeTarget) void settle(true, 0, transition?.source ?? 'tap')
          else if (offset.get() !== 0) void settle(false, 0, 'drag', true)
          return
        }
        if (gesture.axis === 'pending') return
        safeSetPointerCapture(event.currentTarget, event.pointerId)
        updatePhase('tracking')
      }

      const rawOffset = gesture.baseOffset + dx
      const rtl = rtlRef.current
      const targetIndex = resolveAndroidPagerTargetIndex({
        sourceIndex: sourceIndexRef.current,
        offset: rawOffset,
        itemCount: items.length,
        rtl,
      })
      if (targetIndex === undefined) {
        targetIndexRef.current = undefined
        setTransition(undefined)
        targetBase.set(0)
        offset.set(rubberBandAndroidPagerOffset(rawOffset, widthRef.current))
      } else {
        if (targetIndexRef.current !== targetIndex) setTarget(targetIndex, 'drag', widthRef.current)
        drivePresentationFromOffsetRef.current = true
        offset.set(rawOffset)
      }
      gesture.samples = appendAndroidPagerSample(gesture.samples, {
        position: event.clientX,
        time: event.timeStamp,
      })
      event.preventDefault()
    },
    [cancelPointerGesture, items.length, offset, setTarget, settle, targetBase, transition?.source, updatePhase]
  )

  const finishPointerGesture = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>, cancelled = false) => {
      const gesture = pointerRef.current
      if (!gesture || gesture.pointerId !== event.pointerId) return
      pointerRef.current = undefined
      if (gesture.axis !== 'horizontal') {
        if (gesture.resumeTarget) void settle(true, 0, transition?.source ?? 'tap')
        else if (offset.get() !== 0) void settle(false, 0, 'drag', true)
        return
      }
      safeReleasePointerCapture(event.currentTarget, event.pointerId)
      const releaseSamples = cancelled
        ? gesture.samples
        : appendAndroidPagerSample(gesture.samples, {
            position: event.clientX,
            time: event.timeStamp,
          })
      const velocity = cancelled ? 0 : estimateAndroidPagerVelocity(releaseSamples)
      releaseVelocity.set(velocity)
      const commit =
        !cancelled &&
        targetIndexRef.current !== undefined &&
        shouldCommitAndroidPagerTransition({ offset: offset.get(), velocity, width: widthRef.current })
      if (commit) triggerHaptic('selection')
      void settle(commit, velocity, 'drag')
    },
    [offset, releaseVelocity, settle, transition?.source]
  )

  useEffect(() => {
    const activeGesture = pointerRef.current
    if (!activeGesture || (!gesturesLocked && !interactionState?.touchExplorationEnabled)) return
    pointerRef.current = undefined
    safeReleasePointerCapture(trackRef.current, activeGesture.pointerId)
    void settle(false, 0, 'drag', true)
  }, [gesturesLocked, interactionState?.touchExplorationEnabled, settle])

  useEffect(() => {
    const abortForEnvironmentChange = () => {
      if (keyboardDismissalInProgressRef.current) return
      const activeGesture = pointerRef.current
      if (!activeGesture && targetIndexRef.current === undefined) return
      transactionRef.current += 1
      pointerRef.current = undefined
      if (activeGesture) {
        safeReleasePointerCapture(trackRef.current, activeGesture.pointerId)
      }
      stopAnimations()
      clearTransition()
    }
    const onVisibilityChange = () => {
      if (document.hidden) abortForEnvironmentChange()
    }
    window.addEventListener('resize', abortForEnvironmentChange)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.removeEventListener('resize', abortForEnvironmentChange)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [clearTransition, stopAnimations])

  const transitionPair = useMemo<BottomNavigationTransition | undefined>(
    () =>
      transition
        ? {
            sourceIndex: transition.sourceIndex,
            targetIndex: transition.targetIndex,
            progress,
            source: transition.source,
          }
        : undefined,
    [progress, transition]
  )
  const transitionDirection: -1 | 1 = transition && targetBaseRef.current < 0 ? -1 : 1
  const sourcePagePresentation = useMemo<AndroidPagerPagePresentation>(
    () => ({
      role: 'source',
      transitioning: Boolean(transition),
      direction: transitionDirection,
      progress: transition ? progress : undefined,
    }),
    [progress, transition, transitionDirection]
  )
  const targetPagePresentation = useMemo<AndroidPagerPagePresentation>(
    () => ({
      role: 'target',
      transitioning: true,
      direction: transitionDirection,
      progress,
    }),
    [progress, transitionDirection]
  )

  const errorCopy = useMemo(
    () => ({
      titleText: String(t('页面渲染遇到问题')),
      previewFallbackText: String(t('页面预览暂不可用')),
      retryLabel: String(t('重试')),
      returnToChatLabel: String(t('返回聊天')),
    }),
    [t]
  )

  return (
    <>
      <div
        ref={trackRef}
        className="yachiyo-mobile-content yachiyo-main-tab-pager"
        data-phase={phase}
        data-reduced-motion={reducedMotion ? 'true' : 'false'}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={(event) => finishPointerGesture(event)}
        onPointerCancel={(event) => finishPointerGesture(event, true)}
        onLostPointerCapture={(event) => {
          // Chromium bubbles the descendant's implicit-capture loss when capture moves to this track.
          if (event.target === event.currentTarget) finishPointerGesture(event, true)
        }}
      >
        <div ref={sourcePageRef} className="yachiyo-main-tab-page yachiyo-main-tab-page-source">
          <AndroidPagerPagePresentationProvider value={sourcePagePresentation}>
            <AndroidTabErrorBoundary
              resetKey={sourceResetKey ?? activeTab}
              variant="source"
              onReturnToChat={onReturnToChat}
              {...errorCopy}
            >
              {renderSource ? renderSource(sourceActivity) : children}
            </AndroidTabErrorBoundary>
          </AndroidPagerPagePresentationProvider>
        </div>
        {transition && (
          <motion.div
            className="yachiyo-main-tab-page yachiyo-main-tab-page-target"
            style={{ transform: targetTransform, opacity: targetOpacity }}
            aria-hidden="true"
            ref={(node) => {
              if (node) node.inert = true
            }}
          >
            <AndroidPagerPagePresentationProvider value={targetPagePresentation}>
              <AndroidTabErrorBoundary
                resetKey={`preview:${transition.targetTab}`}
                variant="preview"
                {...errorCopy}
              >
                {renderPreview(transition.targetTab)}
              </AndroidTabErrorBoundary>
            </AndroidPagerPagePresentationProvider>
          </motion.div>
        )}
        {transition && (
          <motion.span
            className="yachiyo-main-tab-seam"
            style={{ opacity: progress, transform: seamTransform }}
            aria-hidden
          />
        )}
      </div>
      <AndroidBottomNavigation
        activeTab={activeTab}
        items={items}
        onChange={requestTab}
        vertical={verticalNavigation}
        presentationIndex={presentationIndex}
        transition={transitionPair}
        reducedMotion={reducedMotion}
        getQuickActions={getQuickActions}
        onQuickMenuStateChange={onQuickMenuStateChange}
      />
    </>
  )
}

export type AndroidPagerPresentationIndex = MotionValue<number>
