/** @vitest-environment jsdom */

import { beforeEach, describe, expect, it } from 'vitest'
import {
  applyAppleRubberBandValue,
  clampLive2DTransformToStage,
  clearLive2DTransform,
  computeLive2DGestureTransform,
  DEFAULT_LIVE2D_TRANSFORM,
  formatLive2DScalePercent,
  getLive2DFramingPreset,
  loadLive2DTransform,
  matchLive2DFramingPreset,
  normalizeLive2DTransform,
  PINCH_MIN_SPAN_PX,
  rubberBandLive2DTransformToStage,
  saveLive2DTransform,
} from './live2d-transform'

describe('Live2D transform persistence', () => {
  beforeEach(() => localStorage.clear())

  it('stores transforms per model and restores defaults after reset', () => {
    saveLive2DTransform('a', { offsetX: 0.2, offsetY: -0.1, scale: 1.4 })
    expect(loadLive2DTransform('a')).toEqual({ offsetX: 0.2, offsetY: -0.1, scale: 1.4 })
    expect(loadLive2DTransform('b')).toEqual(DEFAULT_LIVE2D_TRANSFORM)
    expect(clearLive2DTransform('a')).toEqual(DEFAULT_LIVE2D_TRANSFORM)
    expect(loadLive2DTransform('a')).toEqual(DEFAULT_LIVE2D_TRANSFORM)
  })

  it('clamps invalid or extreme transforms before applying them', () => {
    expect(normalizeLive2DTransform({ offsetX: 99, offsetY: Number.NaN, scale: 0 })).toEqual({
      offsetX: 1.5,
      offsetY: 0,
      scale: 0.25,
    })
  })

  it('applies landscape framing only to unsaved transforms, including after resetting', () => {
    const wide = { offsetX: 0, offsetY: 0.34, scale: 1.9 }
    expect(loadLive2DTransform('a', wide)).toEqual(wide)
    saveLive2DTransform('a', DEFAULT_LIVE2D_TRANSFORM)
    expect(loadLive2DTransform('a', wide)).toEqual(DEFAULT_LIVE2D_TRANSFORM)
    clearLive2DTransform('a')
    expect(loadLive2DTransform('a', wide)).toEqual(wide)
  })

  it('clamps stage drag bounds so the character cannot be dragged off-screen', () => {
    const clamped = clampLive2DTransformToStage(
      { offsetX: 5, offsetY: -5, scale: 1 },
      { stageWidth: 400, stageHeight: 800, modelWidth: 400, modelHeight: 800 }
    )
    expect(clamped.offsetX).toBeLessThan(0.9)
    expect(clamped.offsetX).toBeGreaterThan(0.5)
    expect(clamped.offsetY).toBeGreaterThan(-0.9)
    expect(clamped.offsetY).toBeLessThan(-0.5)
  })

  it('provides full/half/closeup framing presets and formats scale percentages', () => {
    const halfPortrait = getLive2DFramingPreset('half', { landscape: false })
    const closeupLandscape = getLive2DFramingPreset('closeup', { landscape: true })
    expect(matchLive2DFramingPreset(halfPortrait, { landscape: false })).toBe('half')
    expect(matchLive2DFramingPreset(closeupLandscape, { landscape: true })).toBe('closeup')
    expect(formatLive2DScalePercent(1)).toBe('100%')
    expect(formatLive2DScalePercent(1.6)).toBe('160%')
    expect(formatLive2DScalePercent(Number.NaN)).toBe('100%')
  })

  it('isolates portrait and landscape framing caches while preserving legacy portrait framing', () => {
    saveLive2DTransform('yachiyo', { offsetX: 0.1, offsetY: 0.2, scale: 1.5 })
    expect(loadLive2DTransform('yachiyo', DEFAULT_LIVE2D_TRANSFORM, 'portrait')).toEqual({
      offsetX: 0.1,
      offsetY: 0.2,
      scale: 1.5,
    })
    const landscapeDefault = getLive2DFramingPreset('half', { landscape: true })
    expect(loadLive2DTransform('yachiyo', landscapeDefault, 'landscape')).toEqual(landscapeDefault)

    saveLive2DTransform('yachiyo', { offsetX: -0.1, offsetY: 0.4, scale: 2.1 }, 'landscape')
    expect(loadLive2DTransform('yachiyo', DEFAULT_LIVE2D_TRANSFORM, 'portrait')).toEqual({
      offsetX: 0.1,
      offsetY: 0.2,
      scale: 1.5,
    })
    expect(loadLive2DTransform('yachiyo', landscapeDefault, 'landscape')).toEqual({
      offsetX: -0.1,
      offsetY: 0.4,
      scale: 2.1,
    })

    clearLive2DTransform('yachiyo', 'landscape')
    expect(loadLive2DTransform('yachiyo', landscapeDefault, 'landscape')).toEqual(landscapeDefault)
    expect(loadLive2DTransform('yachiyo', DEFAULT_LIVE2D_TRANSFORM, 'portrait')).toEqual({
      offsetX: 0.1,
      offsetY: 0.2,
      scale: 1.5,
    })
  })

  it('anchors 2-finger pinch zoom around an off-center focal point without flying off screen', () => {
    const stageRect = { left: 0, top: 0, width: 400, height: 800 }
    // Focal point near top face: y = 160 => focalY = 160 / 800 - 0.5 = -0.3
    const zoomed = computeLive2DGestureTransform({
      startTransform: { offsetX: 0, offsetY: 0, scale: 1 },
      startCenterX: 200,
      startCenterY: 160,
      currentCenterX: 200,
      currentCenterY: 160,
      startDistance: 100,
      currentDistance: 200,
      pinching: true,
      stageRect,
    })
    expect(zoomed.scale).toBeCloseTo(2, 5)
    expect(zoomed.offsetX).toBeCloseTo(0, 5)
    expect(zoomed.offsetY).toBeCloseTo(0.3, 5)
    // Verify screen position of that model anchor point stays glued at focalY = -0.3:
    expect(zoomed.offsetY + zoomed.scale * -0.3).toBeCloseTo(-0.3, 5)
  })

  it('guards close-finger pinch jitter via PINCH_MIN_SPAN_PX and freezes offset drift at 4x clamp', () => {
    const stageRect = { left: 10, top: 20, width: 400, height: 800 }
    const closeFingers = computeLive2DGestureTransform({
      startTransform: { offsetX: 0, offsetY: 0, scale: 1 },
      startCenterX: 210,
      startCenterY: 180,
      currentCenterX: 210,
      currentCenterY: 180,
      startDistance: 10,
      currentDistance: PINCH_MIN_SPAN_PX - 2,
      pinching: true,
      stageRect,
    })
    expect(closeFingers.scale).toBe(1)

    const clampedAtMax = computeLive2DGestureTransform({
      startTransform: { offsetX: 0, offsetY: 0, scale: 3 },
      startCenterX: 210,
      startCenterY: 180,
      currentCenterX: 210,
      currentCenterY: 180,
      startDistance: 100,
      currentDistance: 300,
      pinching: true,
      stageRect,
    })
    expect(clampedAtMax.scale).toBe(4)
    // scaleRatio uses clamped 4 / 3, NOT raw 3x, so offset stays anchored at 400%:
    const focalY = (180 - 20) / 800 - 0.5 // -0.3
    expect(clampedAtMax.offsetY).toBeCloseTo(focalY - (4 / 3) * focalY, 5)
  })

  it('applies Apple asymptotic rubber-band resistance past stage edges without altering in-bounds transforms', () => {
    expect(applyAppleRubberBandValue(0.2, -0.5, 0.5, 0.3)).toBe(0.2)
    const pulled = applyAppleRubberBandValue(1.5, -0.5, 0.5, 0.3)
    expect(pulled).toBeGreaterThan(0.5)
    expect(pulled).toBeLessThan(0.8)

    const bounds = { stageWidth: 400, stageHeight: 800, modelWidth: 400, modelHeight: 800 }
    const inBounds = { offsetX: 0.1, offsetY: -0.1, scale: 1.4 }
    expect(rubberBandLive2DTransformToStage(inBounds, bounds)).toEqual(inBounds)

    const clamped = clampLive2DTransformToStage({ offsetX: 4, offsetY: -4, scale: 1 }, bounds)
    const damped = rubberBandLive2DTransformToStage({ offsetX: 4, offsetY: -4, scale: 1 }, bounds)
    expect(damped.offsetX).toBeGreaterThan(clamped.offsetX)
    expect(damped.offsetX).toBeLessThan(clamped.offsetX + 0.28)
    expect(damped.offsetY).toBeLessThan(clamped.offsetY)
    expect(damped.offsetY).toBeGreaterThan(clamped.offsetY - 0.28)
  })

  it('defers hard scale clamp when allowOvershoot is enabled so pinch rubber-band engages past 4x and 0.25x', () => {
    const stageRect = { left: 0, top: 0, width: 400, height: 800 }
    const bounds = { stageWidth: 400, stageHeight: 800, modelWidth: 400, modelHeight: 800 }

    const rawZoomIn = computeLive2DGestureTransform({
      startTransform: { offsetX: 0, offsetY: 0, scale: 3.5 },
      startCenterX: 200,
      startCenterY: 400,
      currentCenterX: 200,
      currentCenterY: 400,
      startDistance: 100,
      currentDistance: 200,
      pinching: true,
      stageRect,
      allowOvershoot: true,
    })
    expect(rawZoomIn.scale).toBeGreaterThan(4)
    const dampedZoomIn = rubberBandLive2DTransformToStage(rawZoomIn, bounds)
    expect(dampedZoomIn.scale).toBeGreaterThan(4)
    expect(dampedZoomIn.scale).toBeLessThan(4.35)

    const rawZoomOut = computeLive2DGestureTransform({
      startTransform: { offsetX: 0, offsetY: 0, scale: 0.3 },
      startCenterX: 200,
      startCenterY: 400,
      currentCenterX: 200,
      currentCenterY: 400,
      startDistance: 200,
      currentDistance: 100,
      pinching: true,
      stageRect,
      allowOvershoot: true,
    })
    expect(rawZoomOut.scale).toBeLessThan(0.25)
    const dampedZoomOut = rubberBandLive2DTransformToStage(rawZoomOut, bounds)
    expect(dampedZoomOut.scale).toBeLessThan(0.25)
    expect(dampedZoomOut.scale).toBeGreaterThan(0.1)
  })
})
