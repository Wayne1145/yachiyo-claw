/** @vitest-environment jsdom */

import { beforeEach, describe, expect, it } from 'vitest'
import {
  clampLive2DTransformToStage,
  clearLive2DTransform,
  DEFAULT_LIVE2D_TRANSFORM,
  formatLive2DScalePercent,
  getLive2DFramingPreset,
  loadLive2DTransform,
  matchLive2DFramingPreset,
  normalizeLive2DTransform,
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
})
