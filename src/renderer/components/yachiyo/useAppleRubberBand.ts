import { type RefCallback, type RefObject, useCallback, useEffect, useRef } from 'react'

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
const SPRING_STIFFNESS = 320
const SPRING_DAMPING = 35
const SPRING_MASS = 1
const REST_DISPLACEMENT_PX = 0.25
const REST_VELOCITY_PX_S = 4
const FLING_VELOCITY_RATIO = 0.18
const MAX_INJECTED_VELOCITY = 1400
const MIN_FLING_SPEED_PX_S = 320
const FLING_WATCH_WINDOW_MS = 900
const VELOCITY_SAMPLE_WINDOW_MS = 80
const MAX_STEP_DT_S = 1 / 30

const EXCLUDED_TARGET_SELECTOR =
  '[data-yachiyo-bounce="block"], [data-yachiyo-tab-swipe="block"], canvas, [role="slider"], input[type="range"], pre'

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

function prefersReducedMotion(): boolean {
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
  let startX = 0
  let startY = 0
  let pullOriginY = 0
  let activeTouchId: number | null = null
  const samples: VelocitySample[] = []

  // Fling-to-edge aftershock state
  let flingVelocity = 0
  let flingExpiresAt = 0
  let lastScrollTop = scroller.scrollTop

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
    if (!lastFrameTime) {
      lastFrameTime = timestamp
      rafId = requestAnimationFrame(stepSpring)
      return
    }
    const rawDt = (timestamp - lastFrameTime) / 1000
    lastFrameTime = timestamp
    const dt = Math.min(MAX_STEP_DT_S, Math.max(0.001, rawDt))

    // Semi-implicit Euler spring integration toward target = 0 (Apple UIScrollView 290/28/1)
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
      lastFrameTime = 0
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

  const isAtTop = () => scroller.scrollTop <= 1
  const isAtBottom = () => {
    const maxScroll = scroller.scrollHeight - scroller.clientHeight
    if (maxScroll <= 1) return true
    return scroller.scrollTop >= maxScroll - 1
  }
  const canScrollVertically = () => scroller.scrollHeight > scroller.clientHeight + 1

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

    // Cancel any active fling watcher on fresh touch.
    flingVelocity = 0
    flingExpiresAt = 0

    // Catch mid-flight spring seamlessly if user grabs during bounce-back.
    if (rafId) {
      cancelAnimationFrame(rafId)
      rafId = 0
      lastFrameTime = 0
    }

    tracking = true
    axisLocked = 'none'
    pulling = Math.abs(offset) >= REST_DISPLACEMENT_PX
    startedAtTop = isAtTop()
    startedAtBottom = isAtBottom()
    activeTouchId = touch.identifier
    startX = touch.clientX
    startY = touch.clientY
    pullOriginY = touch.clientY
    lastScrollTop = scroller.scrollTop
    samples.length = 0
    recordSample(touch.clientY, event.timeStamp || performance.now())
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

    const now = event.timeStamp || performance.now()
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

    const scrollable = canScrollVertically()
    if (!scrollable && !alwaysBounce) return

    if (!pulling) {
      const pullingDownAtTop = totalDy > 0 && allowTop && isAtTop()
      const pullingUpAtBottom = totalDy < 0 && allowBottom && isAtBottom()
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
    if ((rawPull < 0 && isAtTop() && scrollable && !isAtBottom()) || (rawPull > 0 && isAtBottom() && scrollable && !isAtTop())) {
      pulling = false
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

    const dimension = scroller.clientHeight || window.innerHeight || 640
    offset = appleRubberBandOffset(rawPull, dimension, maxPullPx)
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
      startSpring(v * FLING_VELOCITY_RATIO)
      return
    }

    // Arm fling-to-edge impact watcher if user flicked briskly inside scroll range.
    if (Math.abs(v) >= MIN_FLING_SPEED_PX_S && canScrollVertically()) {
      flingVelocity = v
      flingExpiresAt = (typeof performance !== 'undefined' ? performance.now() : Date.now()) + FLING_WATCH_WINDOW_MS
      lastScrollTop = scroller.scrollTop
    }
  }

  const onScroll = () => {
    const currentTop = scroller.scrollTop
    const deltaTop = currentTop - lastScrollTop
    lastScrollTop = currentTop

    if (!flingVelocity || tracking || pulling || prefersReducedMotion()) return
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
    if (now > flingExpiresAt) {
      flingVelocity = 0
      return
    }

    // Fling downward (content moving down, scrollTop decreasing -> positive velocity) hitting top edge
    if (flingVelocity > 0 && deltaTop <= 0 && allowTop && isAtTop()) {
      const impulse = flingVelocity * FLING_VELOCITY_RATIO
      flingVelocity = 0
      flingExpiresAt = 0
      startSpring(impulse)
      return
    }

    // Fling upward (content moving up, scrollTop increasing -> negative velocity) hitting bottom edge
    if (flingVelocity < 0 && deltaTop >= 0 && allowBottom && isAtBottom()) {
      const impulse = flingVelocity * FLING_VELOCITY_RATIO
      flingVelocity = 0
      flingExpiresAt = 0
      startSpring(impulse)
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
  const cleanupRef = useRef<(() => void) | null>(null)
  const attachedNodeRef = useRef<S | null>(null)

  useEffect(() => {
    if (!passedScrollerRef) return
    const scroller = passedScrollerRef.current
    if (!scroller) return
    const cleanup = attachAppleRubberBand(scroller, passedTargetRef?.current ?? null, {
      allowTop,
      allowBottom,
      alwaysBounce,
      disabled,
      maxPullPx,
    })
    return cleanup
  }, [passedScrollerRef, passedTargetRef, allowTop, allowBottom, alwaysBounce, disabled, maxPullPx])

  const callbackRef = useCallback<RefCallback<S>>(
    (node) => {
      cleanupRef.current?.()
      cleanupRef.current = null
      attachedNodeRef.current = node
      if (node) {
        cleanupRef.current = attachAppleRubberBand(node, null, {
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
      cleanupRef.current?.()
      cleanupRef.current = null
      attachedNodeRef.current = null
    }
  }, [])

  return passedScrollerRef ? undefined : callbackRef
}
