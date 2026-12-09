/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { triggerHaptic } from '@/mobile/haptics'
import {
  captureSharedOrigin,
  clearSharedOrigins,
  consumeSharedOrigin,
  peekSharedOrigin,
} from './sharedTransitionOrigin'
import { appleRubberBandOffset, attachAppleRubberBand } from './useAppleRubberBand'

function createTouchEvent(type: string, x: number, y: number, identifier = 1): Event {
  const event = new Event(type, { bubbles: true, cancelable: true })
  const touch = { identifier, clientX: x, clientY: y }
  Object.defineProperty(event, 'touches', { value: type === 'touchend' || type === 'touchcancel' ? [] : [touch] })
  return event
}

describe('useAppleRubberBand, sharedTransitionOrigin & haptics', () => {
  afterEach(() => {
    document.body.innerHTML = ''
    clearSharedOrigins()
  })

  it('applies Apple UIScrollView logarithmic damping capped at maxPullPx', () => {
    expect(appleRubberBandOffset(0, 800)).toBe(0)
    const small = appleRubberBandOffset(40, 800)
    const medium = appleRubberBandOffset(160, 800)
    const huge = appleRubberBandOffset(2000, 800)

    expect(small).toBeGreaterThan(0)
    expect(small).toBeLessThan(40)
    expect(medium).toBeGreaterThan(small)
    expect(huge).toBeLessThanOrEqual(110)
    expect(appleRubberBandOffset(-160, 800)).toBeCloseTo(-medium, 4)
  })

  it('marks container, pulls elastically at boundary, emits yachiyo:rubberband-state, and clears transform on cleanup', () => {
    const scroller = document.createElement('div')
    const target = document.createElement('div')
    scroller.appendChild(target)
    document.body.appendChild(scroller)

    Object.defineProperty(scroller, 'clientHeight', { value: 600, configurable: true })
    Object.defineProperty(scroller, 'scrollHeight', { value: 600, configurable: true })
    scroller.scrollTop = 0

    const events: boolean[] = []
    const onState = (e: Event) => events.push(Boolean((e as CustomEvent<{ bouncing: boolean }>).detail?.bouncing))
    window.addEventListener('yachiyo:rubberband-state', onState)

    const detach = attachAppleRubberBand(scroller, target, { alwaysBounce: true })
    expect(scroller.getAttribute('data-yachiyo-rubberband-container')).toBe('true')

    scroller.dispatchEvent(createTouchEvent('touchstart', 100, 100))
    scroller.dispatchEvent(createTouchEvent('touchmove', 102, 180))

    expect(target.style.transform).toContain('translate3d(0,')
    expect(events).toEqual([true])

    detach()
    expect(target.style.transform).toBe('')
    expect(scroller.getAttribute('data-yachiyo-rubberband-container')).toBeNull()
    expect(events).toEqual([true, false])
    window.removeEventListener('yachiyo:rubberband-state', onState)
  })

  it('respects horizontal axis lock so horizontal swipes never trigger vertical rubber-band', () => {
    const scroller = document.createElement('div')
    const target = document.createElement('div')
    scroller.appendChild(target)
    document.body.appendChild(scroller)

    Object.defineProperty(scroller, 'clientHeight', { value: 600, configurable: true })
    Object.defineProperty(scroller, 'scrollHeight', { value: 600, configurable: true })

    const detach = attachAppleRubberBand(scroller, target)
    scroller.dispatchEvent(createTouchEvent('touchstart', 100, 100))
    scroller.dispatchEvent(createTouchEvent('touchmove', 190, 120))
    expect(target.style.transform).toBe('')
    detach()
  })

  it('exempts canvas / blocked targets and disables top pull inside Vaul drawers', () => {
    const drawer = document.createElement('div')
    drawer.setAttribute('data-vaul-drawer', '')
    const scroller = document.createElement('div')
    const canvas = document.createElement('canvas')
    scroller.appendChild(canvas)
    drawer.appendChild(scroller)
    document.body.appendChild(drawer)

    Object.defineProperty(scroller, 'clientHeight', { value: 500, configurable: true })
    Object.defineProperty(scroller, 'scrollHeight', { value: 500, configurable: true })

    const detach = attachAppleRubberBand(scroller)

    // Canvas target is exempted.
    canvas.dispatchEvent(createTouchEvent('touchstart', 50, 50))
    canvas.dispatchEvent(createTouchEvent('touchmove', 50, 140))
    expect(scroller.style.transform).toBe('')

    // Inside Vaul drawer, pulling down at top is yielded to Vaul dismiss.
    scroller.dispatchEvent(createTouchEvent('touchstart', 50, 50))
    scroller.dispatchEvent(createTouchEvent('touchmove', 50, 140))
    expect(scroller.style.transform).toBe('')

    // Inside Vaul drawer, pulling up at bottom still bounces cleanly.
    scroller.dispatchEvent(createTouchEvent('touchend', 50, 140))
    scroller.dispatchEvent(createTouchEvent('touchstart', 50, 300))
    scroller.dispatchEvent(createTouchEvent('touchmove', 50, 210))
    expect(scroller.style.transform).toContain('translate3d(0, -')

    detach()
  })

  it('captures, peeks, and consumes sharedTransitionOrigin safely', () => {
    const card = document.createElement('div')
    card.style.borderRadius = '22px'
    document.body.appendChild(card)
    vi.spyOn(card, 'getBoundingClientRect').mockReturnValue({
      left: 16,
      top: 120,
      width: 358,
      height: 88,
      right: 374,
      bottom: 208,
      x: 16,
      y: 120,
      toJSON: () => ({}),
    })

    captureSharedOrigin('coding-project:demo', card)
    const peeked = peekSharedOrigin('coding-project:demo')
    expect(peeked?.width).toBe(358)
    expect(peeked?.borderRadius).toBe('22px')

    const consumed = consumeSharedOrigin('coding-project:demo')
    expect(consumed?.left).toBe(16)
    expect(consumeSharedOrigin('coding-project:demo')).toBeNull()
  })

  it('silently no-ops triggerHaptic on non-native environments', () => {
    expect(() => triggerHaptic('selection')).not.toThrow()
    expect(() => triggerHaptic('long-press')).not.toThrow()
    expect(() => triggerHaptic('confirm')).not.toThrow()
  })
})
