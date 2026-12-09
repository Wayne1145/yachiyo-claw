import { type RefCallback, type RefObject, useCallback, useEffect, useRef } from 'react'
import { triggerHaptic } from '@/mobile/haptics'

export interface AppleRubberBandOptions {
  /** Allow elastic overscroll pull at the top edge (default: true, auto-false inside Vaul drawers). */
  allowTop?: boolean
  /** Allow elastic overscroll pull at the bottom edge (default: true). */
  allowBottom?: boolean
  /** Allow vertical elastic bounce even when content fits without scrolling (default: true). */
  alwaysBounce?: boolean
  /** Disable rubber-band behavior dynamically. */
  disabled?: boolean
  /** Maximum damped visual displacement in CSS px (default: 110). */
  maxPullPx?: number
}

const DEFAULT_MAX_PULL_PX = 110
const AXIS_LOCK_SLOP_PX = 6
const AXIS_LOCK_RATIO = 1.25
const RUBBER_BAND_COEFF = 0.55
// Apple UIScrollView elastic snap-back (k=300, c=30.5, m=1 -> ζ ≈ 0.88): crisp, lively, zero jelly wobble.
const SPRING_STIFFNESS = 300
const SPRING_DAMPING = 30.5
const SPRING_MASS = 1
const REST_DISPLACEMENT_PX = 0.25
const REST_VELOCITY_PX_S = 4
const FLING_IMPACT_RATIO = 0.24
const MAX_INJECTED_VELOCITY = 1400
const MIN_FLING_SPEED_PX_S = 280
const VELOCITY_SAMPLE_WINDOW_MS = 80
const SCROLL_VELOCITY_WINDOW_MS = 100
const MAX_STEP_DT_S = 1 / 30
const DEFAULT_FIRST_FRAME_DT_S = 1 / 120
const HAPTIC_PULL_THRESHOLD_PX = 48

// Note: `pre` is intentionally NOT excluded so vertical drags on code blocks still bounce;
// horizontal code scrolling naturally wins via the 1.25x axis-lock ratio.
const EXCLUDED_TARGET_SELECTOR =
  '[data-yachiyo-bounce="block"], [data-yachiyo-tab-swipe="block"], canvas, [role="slider"], input[type="range"]'

const claimedTouchEvents = new WeakSet<Event>()
let activeBouncingContainers = 0

function setGlobalBouncingState(nextActive: boolean): void {
  if (typeof window === 'undefined') return
  const prev = activeBouncingContainers
  activeBouncingContainers = Math.max(0, activeBouncingContainers + (nextActive ? 1 : -1))
  if (prev === 0 && activeBouncingContainers === 1) {
    window.dispatchEvent(new CustomEvent('yachiyo:rubberband-state', { detail: { bouncing: true } }))
  } else if (prev === 1 && activeBouncingContainers === 0) {
    window.dispatchEvent(new CustomEvent('yachiyo:rubberband-state', { detail: { bouncing: false } }))
  }
}

export function prefersReducedMotion(): boolean {
  if (typeof document !== 'undefined' && document.documentElement.dataset.yachiyoReducedMotion === 'true') {
    return true
  }
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches
  } catch {
    return false
  }
}

/**
 * Classic Apple UIScrollView logarithmic rubber-band damping:
 * f(x, d) = (1 - 1 / (x * 0.55 / d + 1)) * d
 */
export function appleRubberBandOffset(
  distance: number,
  dimension: number,
  maxPullPx = DEFAULT_MAX_PULL_PX
): number {
  if (distance === 0) return 0
  const absDistance = Math.abs(distance)
  const safeDimension = Math.max(120, Number.isFinite(dimension) ? dimension : 600)
  const damped = (1 - 1 / ((absDistance * RUBBER_BAND_COEFF) / safeDimension + 1)) * safeDimension
  return Math.sign(distance) * Math.min(maxPullPx, damped)
}

/**
 * Exact inverse of `appleRubberBandOffset` for catching mid-flight bounce-backs with zero jump:
 * x = |y| * d / (0.55 * (d - |y|))
 */
export function inverseAppleRubberBandOffset(offset: number, dimension: number): number {
  if (offset === 0) return 0
  const safeDimension = Math.max(120, Number.isFinite(dimension) ? dimension : 600)
  const absOffset = Math.min(safeDimension * 0.92, Math.abs(offset))
  const raw = (absOffset * safeDimension) / (RUBBER_BAND_COEFF * (safeDimension - absOffset))
  return Math.sign(offset) * raw
}

/** Local derivative dy/dx of `appleRubberBandOffset` at a given damped visual offset. */
function appleRubberBandSlope(offset: number, dimension: number): number {
  const safeDimension = Math.max(120, Number.isFinite(dimension) ? dimension : 600)
  const ratio = Math.min(0.92, Math.abs(offset) / safeDimension)
  return RUBBER_BAND_COEFF * (1 - ratio) * (1 - ratio)
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

function isTargetExcluded(target: EventTarget | null, scroller: HTMLElement): boolean {
  if (!(target instanceof Element)) return false
  const blocked = target.closest(EXCLUDED_TARGET_SELECTOR)
  if (!blocked) return false
  // Allow if the matched element is an ancestor of scroller (e.g. a modal/sheet with tab-swipe="block" hosting scroller).
  return scroller.contains(blocked) && blocked !== scroller
}

interface VelocitySample {
  y: number
  t: number
}

interface ScrollSample {
  top: number
  t: number
}

/**
 * Attaches a 120Hz zero-React-rerender Apple rubber-band overscroll engine to a scroll container.
 * Directly drives `target.style.transform = translate3d(0, dy, 0)` during active pull/spring
 * and calls `removeProperty('transform')` immediately at rest so `position: sticky` stays intact.
 */
export function attachAppleRubberBand(
  scroller: HTMLElement,
  target?: HTMLElement | null,
  options: AppleRubberBandOptions = {}
): () => void {
  const inVaulDrawer = Boolean(scroller.closest('[data-vaul-drawer]'))
  const allowTop = options.allowTop ?? !inVaulDrawer
  const allowBottom = options.allowBottom ?? true
  const alwaysBounce = options.alwaysBounce ?? true
  const maxPullPx = options.maxPullPx ?? DEFAULT_MAX_PULL_PX
  const resolvedTarget = target ?? scroller

  if (options.disabled || (!allowTop && !allowBottom)) {
    return () => undefined
  }

  const hadAttr = scroller.hasAttribute('data-yachiyo-rubberband-container')
  scroller.setAttribute('data-yachiyo-rubberband-container', 'true')

  let offset = 0
  let velocity = 0
  let rafId = 0
  let lastFrameTime = 0
  let bouncingReported = false

  let tracking = false
  let axisLocked: 'none' | 'vertical' | 'horizontal' = 'none'
  let pulling = false
  let startedAtTop = false
  let startedAtBottom = false
  let hapticThresholdFired = false
  let startX = 0
  let startY = 0
  let pullOriginY = 0
  let activeTouchId: number | null = null
  const samples: VelocitySample[] = []

  // Cached per-gesture geometry (avoids layout thrashing on every 120Hz touchmove)
  let cachedClientHeight = scroller.clientHeight || (typeof window !== 'undefined' ? window.innerHeight : 640) || 640
  let cachedScrollHeight = scroller.scrollHeight
  let cachedMaxScroll = Math.max(0, cachedScrollHeight - cachedClientHeight)
  let cachedScrollable = cachedMaxScroll > 1

  // Real-time inertial fling watcher (replaces stale 900ms initial-velocity carry)
  let flingArmed = false
  let lastScrollTop = scroller.scrollTop
  const scrollSamples: ScrollSample[] = []

  const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now())

  const refreshCachedMetrics = () => {
    cachedClientHeight = scroller.clientHeight || (typeof window !== 'undefined' ? window.innerHeight : 640) || 640
    cachedScrollHeight = scroller.scrollHeight
    cachedMaxScroll = Math.max(0, cachedScrollHeight - cachedClientHeight)
    cachedScrollable = cachedMaxScroll > 1
  }

  const reportBouncing = (next: boolean) => {
    if (bouncingReported === next) return
    bouncingReported = next
    setGlobalBouncingState(next)
  }

  const applyTransform = (dy: number) => {
    if (Math.abs(dy) < 0.05) {
      resolvedTarget.style.removeProperty('transform')
      return
    }
    resolvedTarget.style.transform = `translate3d(0, ${dy.toFixed(2)}px, 0)`
  }

  const stopSpring = (resetTransform: boolean) => {
    if (rafId) {
      cancelAnimationFrame(rafId)
      rafId = 0
    }
    lastFrameTime = 0
    if (resetTransform) {
      offset = 0
      velocity = 0
      resolvedTarget.style.removeProperty('transform')
      reportBouncing(false)
    }
  }

  const stepSpring = (timestamp: number) => {
    rafId = 0
    // Advance immediately on the first rAF frame (zero 1-frame release lag).
    const rawDt = lastFrameTime > 0 ? (timestamp - lastFrameTime) / 1000 : DEFAULT_FIRST_FRAME_DT_S
    lastFrameTime = timestamp
    const dt = clamp(rawDt > 0 ? rawDt : DEFAULT_FIRST_FRAME_DT_S, 1 / 240, MAX_STEP_DT_S)

    // Semi-implicit Euler spring integration toward target = 0 (Apple UIScrollView 300/30.5/1, ζ ≈ 0.88).
    const acceleration = (-SPRING_STIFFNESS * offset - SPRING_DAMPING * velocity) / SPRING_MASS
    velocity += acceleration * dt
    offset += velocity * dt

    // Hard-clamp extreme overshoot
    if (Math.abs(offset) > maxPullPx) {
      offset = Math.sign(offset) * maxPullPx
      velocity *= 0.5
    }

    if (Math.abs(offset) < REST_DISPLACEMENT_PX && Math.abs(velocity) < REST_VELOCITY_PX_S) {
      offset = 0
      velocity = 0
      resolvedTarget.style.removeProperty('transform')
      reportBouncing(false)
      return
    }

    applyTransform(offset)
    rafId = requestAnimationFrame(stepSpring)
  }

  const startSpring = (initialVelocity: number) => {
    if (prefersReducedMotion()) {
      stopSpring(true)
      return
    }
    velocity = clamp(initialVelocity, -MAX_INJECTED_VELOCITY, MAX_INJECTED_VELOCITY)
    if (Math.abs(offset) < REST_DISPLACEMENT_PX && Math.abs(velocity) < REST_VELOCITY_PX_S) {
      stopSpring(true)
      return
    }
    reportBouncing(true)
    if (!rafId) {
      lastFrameTime = nowMs()
      rafId = requestAnimationFrame(stepSpring)
    }
  }

  const recordSample = (y: number, now: number) => {
    samples.push({ y, t: now })
    const cutoff = now - VELOCITY_SAMPLE_WINDOW_MS
    while (samples.length > 2 && samples[0].t < cutoff) {
      samples.shift()
    }
  }

  const estimateVelocityPxPerSec = (): number => {
    if (samples.length < 2) return 0
    const first = samples[0]
    const last = samples[samples.length - 1]
    const dtMs = last.t - first.t
    if (dtMs <= 2) return 0
    return ((last.y - first.y) / dtMs) * 1000
  }

  const recordScrollSample = (top: number, now: number) => {
    scrollSamples.push({ top, t: now })
    const cutoff = now - SCROLL_VELOCITY_WINDOW_MS
    while (scrollSamples.length > 3 && scrollSamples[0].t < cutoff) {
      scrollSamples.shift()
    }
    while (scrollSamples.length > 4) {
      scrollSamples.shift()
    }
  }

  const estimateScrollVelocityPxPerSec = (now: number): number => {
    if (scrollSamples.length < 2) return 0
    const last = scrollSamples[scrollSamples.length - 1]
    if (now - last.t > SCROLL_VELOCITY_WINDOW_MS) return 0
    const first = scrollSamples[0]
    const dtMs = last.t - first.t
    if (dtMs <= 1) return 0
    return ((last.top - first.top) / dtMs) * 1000
  }

  const isAtTopCached = () => scroller.scrollTop <= 1
  const isAtBottomCached = () => {
    if (cachedMaxScroll <= 1) return true
    return scroller.scrollTop >= cachedMaxScroll - 1
  }

  const findTrackedTouch = (touches: TouchList): Touch | null => {
    if (activeTouchId === null) return touches[0] ?? null
    for (let i = 0; i < touches.length; i += 1) {
      if (touches[i].identifier === activeTouchId) return touches[i]
    }
    return null
  }

  const onTouchStart = (event: TouchEvent) => {
    if (prefersReducedMotion()) return
    if (event.touches.length !== 1) {
      if (pulling) {
        pulling = false
        tracking = false
        startSpring(0)
      }
      return
    }
    if (isTargetExcluded(event.target, scroller)) return

    const touch = event.touches[0]
    if (!touch) return

    refreshCachedMetrics()
    flingArmed = false
    scrollSamples.length = 0

    // Catch mid-flight spring seamlessly by inverting the current damped offset back into a virtual pull origin.
    const caughtMidFlight = Math.abs(offset) >= REST_DISPLACEMENT_PX
    if (rafId) {
      cancelAnimationFrame(rafId)
      rafId = 0
      lastFrameTime = 0
    }

    tracking = true
    axisLocked = caughtMidFlight ? 'vertical' : 'none'
    pulling = caughtMidFlight
    hapticThresholdFired = Math.abs(offset) >= HAPTIC_PULL_THRESHOLD_PX
    startedAtTop = isAtTopCached()
    startedAtBottom = isAtBottomCached()
    activeTouchId = touch.identifier
    startX = touch.clientX
    startY = touch.clientY
    pullOriginY = caughtMidFlight
      ? touch.clientY - inverseAppleRubberBandOffset(offset, cachedClientHeight)
      : touch.clientY
    lastScrollTop = scroller.scrollTop
    samples.length = 0
    recordSample(touch.clientY, event.timeStamp || nowMs())
  }

  const onTouchMove = (event: TouchEvent) => {
    if (!tracking || prefersReducedMotion()) return
    if (event.touches.length !== 1) {
      tracking = false
      if (pulling) {
        pulling = false
        startSpring(0)
      }
      return
    }
    if (claimedTouchEvents.has(event) && !pulling) return

    const touch = findTrackedTouch(event.touches)
    if (!touch) return

    const now = event.timeStamp || nowMs()
    const totalDx = touch.clientX - startX
    const totalDy = touch.clientY - startY
    recordSample(touch.clientY, now)

    if (axisLocked === 'none') {
      const absDx = Math.abs(totalDx)
      const absDy = Math.abs(totalDy)
      if (absDx < AXIS_LOCK_SLOP_PX && absDy < AXIS_LOCK_SLOP_PX) return
      if (absDy > absDx * AXIS_LOCK_RATIO) {
        axisLocked = 'vertical'
      } else {
        axisLocked = 'horizontal'
        tracking = false
        if (Math.abs(offset) > 0) startSpring(0)
        return
      }
    }

    if (axisLocked !== 'vertical') return

    if (!cachedScrollable && !alwaysBounce) return

    const atTop = isAtTopCached()
    const atBottom = isAtBottomCached()

    if (!pulling) {
      const pullingDownAtTop = totalDy > 0 && allowTop && atTop
      const pullingUpAtBottom = totalDy < 0 && allowBottom && atBottom
      if (!pullingDownAtTop && !pullingUpAtBottom) {
        pullOriginY = touch.clientY
        return
      }
      pulling = true
      const alreadyAtPulledEdge = (pullingDownAtTop && startedAtTop) || (pullingUpAtBottom && startedAtBottom)
      pullOriginY = alreadyAtPulledEdge ? startY + Math.sign(totalDy) * AXIS_LOCK_SLOP_PX : touch.clientY
    }

    const rawPull = touch.clientY - pullOriginY
    // If user reversed direction back into normal scroll range, hand back to native scroll cleanly.
    if (
      (rawPull < 0 && atTop && cachedScrollable && !atBottom) ||
      (rawPull > 0 && atBottom && cachedScrollable && !atTop)
    ) {
      pulling = false
      hapticThresholdFired = false
      offset = 0
      velocity = 0
      resolvedTarget.style.removeProperty('transform')
      reportBouncing(false)
      return
    }

    if ((rawPull > 0 && !allowTop) || (rawPull < 0 && !allowBottom)) {
      offset = 0
      resolvedTarget.style.removeProperty('transform')
      reportBouncing(false)
      return
    }

    claimedTouchEvents.add(event)
    if (event.cancelable) {
      event.preventDefault()
    }

    offset = appleRubberBandOffset(rawPull, cachedClientHeight, maxPullPx)
    if (!hapticThresholdFired && Math.abs(offset) >= HAPTIC_PULL_THRESHOLD_PX) {
      hapticThresholdFired = true
      triggerHaptic('impact-light')
    }
    reportBouncing(true)
    applyTransform(offset)
  }

  const finishTouch = () => {
    if (!tracking && !pulling) return
    const v = estimateVelocityPxPerSec()
    const wasPulling = pulling
    tracking = false
    pulling = false
    axisLocked = 'none'
    activeTouchId = null
    samples.length = 0

    if (wasPulling || Math.abs(offset) >= REST_DISPLACEMENT_PX) {
      // Transfer exact local damped velocity using dy/dx of the rubber-band curve.
      const localSlope = appleRubberBandSlope(offset, cachedClientHeight)
      startSpring(v * localSlope)
      return
    }

    // Arm real-time inertial fling watcher if user flicked inside scroll range.
    if (Math.abs(v) >= MIN_FLING_SPEED_PX_S && cachedScrollable) {
      flingArmed = true
      lastScrollTop = scroller.scrollTop
      scrollSamples.length = 0
      recordScrollSample(lastScrollTop, nowMs())
    }
  }

  const onScroll = () => {
    const now = nowMs()
    const currentTop = scroller.scrollTop
    const deltaTop = currentTop - lastScrollTop
    lastScrollTop = currentTop

    if (tracking || pulling || prefersReducedMotion()) return
    if (!flingArmed) return

    recordScrollSample(currentTop, now)

    const scrollVelocity = estimateScrollVelocityPxPerSec(now)
    // Content movement velocity is opposite to scrollTop change:
    // decreasing scrollTop -> positive content velocity (+dy at top);
    // increasing scrollTop -> negative content velocity (-dy at bottom).
    const contentVelocity = -scrollVelocity

    // Refresh scroll metrics only when actually hitting an edge.
    const atTop = currentTop <= 1
    if (atTop && deltaTop <= 0 && allowTop) {
      flingArmed = false
      scrollSamples.length = 0
      if (contentVelocity >= MIN_FLING_SPEED_PX_S) {
        startSpring(contentVelocity * FLING_IMPACT_RATIO)
      }
      return
    }

    const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
    const atBottom = maxScroll <= 1 || currentTop >= maxScroll - 1
    if (atBottom && deltaTop >= 0 && allowBottom) {
      flingArmed = false
      scrollSamples.length = 0
      if (-contentVelocity >= MIN_FLING_SPEED_PX_S) {
        startSpring(contentVelocity * FLING_IMPACT_RATIO)
      }
    }
  }

  scroller.addEventListener('touchstart', onTouchStart, { passive: true })
  scroller.addEventListener('touchmove', onTouchMove, { passive: false })
  scroller.addEventListener('touchend', finishTouch, { passive: true })
  scroller.addEventListener('touchcancel', finishTouch, { passive: true })
  scroller.addEventListener('scroll', onScroll, { passive: true })

  return () => {
    scroller.removeEventListener('touchstart', onTouchStart)
    scroller.removeEventListener('touchmove', onTouchMove)
    scroller.removeEventListener('touchend', finishTouch)
    scroller.removeEventListener('touchcancel', finishTouch)
    scroller.removeEventListener('scroll', onScroll)
    stopSpring(true)
    if (!hadAttr) {
      scroller.removeAttribute('data-yachiyo-rubberband-container')
    }
  }
}

function isRefObject(value: unknown): value is RefObject<HTMLElement | null> {
  return Boolean(value && typeof value === 'object' && 'current' in value)
}

/**
 * React hook wrapping `attachAppleRubberBand`.
 *
 * Supports both ergonomic patterns:
 * 1. Callback ref: `const bounceRef = useAppleRubberBand({ alwaysBounce: true })` -> `<div ref={bounceRef} />`
 * 2. Existing refs: `useAppleRubberBand(scrollerRef, targetRef, options)` or `useAppleRubberBand(scrollerRef, options)`
 *    (automatically detects conditional late-mounted refs without requiring manual remount keys)
 */
export function useAppleRubberBand<T extends HTMLElement = HTMLElement>(
  options?: AppleRubberBandOptions
): RefCallback<T>
export function useAppleRubberBand<S extends HTMLElement = HTMLElement, T extends HTMLElement = HTMLElement>(
  scrollerRef: RefObject<S | null>,
  targetRefOrOptions?: RefObject<T | null> | AppleRubberBandOptions,
  options?: AppleRubberBandOptions
): void
export function useAppleRubberBand<S extends HTMLElement = HTMLElement, T extends HTMLElement = HTMLElement>(
  scrollerOrOptions?: RefObject<S | null> | AppleRubberBandOptions,
  targetRefOrOptions?: RefObject<T | null> | AppleRubberBandOptions,
  thirdOptions?: AppleRubberBandOptions
): RefCallback<S> | undefined {
  const passedScrollerRef = isRefObject(scrollerOrOptions) ? scrollerOrOptions : null
  const passedTargetRef = isRefObject(targetRefOrOptions) ? targetRefOrOptions : null
  const resolvedOptions: AppleRubberBandOptions = passedScrollerRef
    ? isRefObject(targetRefOrOptions)
      ? (thirdOptions ?? {})
      : (targetRefOrOptions ?? {})
    : ((scrollerOrOptions as AppleRubberBandOptions | undefined) ?? {})

  const { allowTop, allowBottom, alwaysBounce, disabled, maxPullPx } = resolvedOptions
  const optionsKey = `${allowTop ?? ''}|${allowBottom ?? ''}|${alwaysBounce ?? ''}|${disabled ?? ''}|${maxPullPx ?? ''}`

  const callbackCleanupRef = useRef<(() => void) | null>(null)
  const attachedNodeRef = useRef<S | null>(null)

  const refCleanupRef = useRef<(() => void) | null>(null)
  const refAttachedRef = useRef<{ scroller: S | null; target: T | null; optionsKey: string }>({
    scroller: null,
    target: null,
    optionsKey: '',
  })

  // Sync ref-object attachment across conditional renders where ref.current transitions from null -> HTMLElement.
  useEffect(() => {
    if (!passedScrollerRef) return
    const scroller = passedScrollerRef.current
    const target = passedTargetRef?.current ?? null
    const prev = refAttachedRef.current
    if (prev.scroller === scroller && prev.target === target && prev.optionsKey === optionsKey) {
      return
    }
    refCleanupRef.current?.()
    refCleanupRef.current = null
    refAttachedRef.current = { scroller, target, optionsKey }
    if (scroller) {
      refCleanupRef.current = attachAppleRubberBand(scroller, target, {
        allowTop,
        allowBottom,
        alwaysBounce,
        disabled,
        maxPullPx,
      })
    }
  })

  const callbackRef = useCallback<RefCallback<S>>(
    (node) => {
      callbackCleanupRef.current?.()
      callbackCleanupRef.current = null
      attachedNodeRef.current = node
      if (node) {
        callbackCleanupRef.current = attachAppleRubberBand(node, null, {
          allowTop,
          allowBottom,
          alwaysBounce,
          disabled,
          maxPullPx,
        })
      }
    },
    [allowTop, allowBottom, alwaysBounce, disabled, maxPullPx]
  )

  useEffect(() => {
    return () => {
      callbackCleanupRef.current?.()
      callbackCleanupRef.current = null
      attachedNodeRef.current = null
      refCleanupRef.current?.()
      refCleanupRef.current = null
      refAttachedRef.current = { scroller: null, target: null, optionsKey: '' }
    }
  }, [])

  return passedScrollerRef ? undefined : callbackRef
}
