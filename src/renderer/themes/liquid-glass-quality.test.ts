/** @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  applyLiquidGlassQuality,
  getLiquidGlassQualitySnapshot,
  LIQUID_GLASS_QUALITY_STORAGE_KEY,
  LIQUID_GLASS_RESOLVED_QUALITY_STORAGE_KEY,
  observeLiquidGlassQuality,
  readLiquidGlassQualityPreference,
  resolveLiquidGlassQuality,
  resolveLiquidGlassQualityDecision,
  setLiquidGlassQualityPreference,
  setLiquidGlassThermalThrottled,
  setNativeLiquidGlassCapabilities,
  subscribeLiquidGlassQuality,
  type LiquidGlassCapabilities,
} from './liquid-glass-quality'

const capable: LiquidGlassCapabilities = {
  supportsBackdropFilter: true,
  supportsSvgDisplacement: true,
  prefersReducedMotion: false,
  prefersReducedTransparency: false,
  prefersHighContrast: false,
  forcedColors: false,
  saveData: false,
  androidMajorVersion: 15,
  deviceMemoryGb: 8,
  hardwareConcurrency: 8,
}

describe('Liquid Glass quality', () => {
  beforeEach(() => {
    localStorage.clear()
    setNativeLiquidGlassCapabilities(undefined)
    delete document.documentElement.dataset.yachiyoLiquidGlassQuality
    delete document.documentElement.dataset.yachiyoLiquidGlassQualityPreference
    delete document.documentElement.dataset.yachiyoLiquidGlassHardware
    delete document.documentElement.dataset.yachiyoLiquidGlassThermal
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('honors explicit quality choices on capable devices', () => {
    expect(resolveLiquidGlassQuality('full', capable)).toBe('full')
    expect(resolveLiquidGlassQuality('balanced', capable)).toBe('balanced')
    expect(resolveLiquidGlassQuality('reduced', capable)).toBe('reduced')
  })

  it('uses capability hints for automatic quality', () => {
    expect(resolveLiquidGlassQuality('auto', capable)).toBe('full')
    expect(resolveLiquidGlassQuality('auto', { ...capable, androidMajorVersion: 13, hardwareConcurrency: 6, deviceMemoryGb: 6 })).toBe('full')
    expect(resolveLiquidGlassQuality('auto', { ...capable, deviceMemoryGb: 4 })).toBe('balanced')
    expect(resolveLiquidGlassQuality('auto', { ...capable, hardwareConcurrency: 4 })).toBe('balanced')
    expect(resolveLiquidGlassQuality('auto', { ...capable, androidMajorVersion: 12 })).toBe('balanced')
    expect(resolveLiquidGlassQuality('auto', { ...capable, hardwareConcurrency: 3 })).toBe('reduced')
    expect(resolveLiquidGlassQuality('auto', { ...capable, deviceMemoryGb: 2 })).toBe('reduced')
    expect(resolveLiquidGlassQuality('auto', { ...capable, saveData: true })).toBe('reduced')
  })

  it('always reduces transparency when the platform or user requires it', () => {
    expect(resolveLiquidGlassQuality('full', { ...capable, supportsBackdropFilter: false })).toBe('reduced')
    expect(resolveLiquidGlassQuality('full', { ...capable, prefersReducedTransparency: true })).toBe('reduced')
    expect(resolveLiquidGlassQuality('full', { ...capable, supportsSvgDisplacement: false })).toBe('balanced')
    expect(resolveLiquidGlassQuality('auto', { ...capable, forcedColors: true })).toBe('reduced')
  })

  it('unlocks full refraction on flagship Android 13+ while downgrading older or constrained devices', () => {
    expect(resolveLiquidGlassQuality('auto', { ...capable, supportsSvgDisplacement: false })).toBe('balanced')
    expect(resolveLiquidGlassQuality('auto', { ...capable, prefersReducedMotion: true })).toBe('balanced')
    expect(resolveLiquidGlassQuality('auto', { ...capable, androidMajorVersion: 12 })).toBe('balanced')
    expect(resolveLiquidGlassQuality('auto', { ...capable, androidMajorVersion: undefined, supportsSvgDisplacement: false })).toBe('balanced')
    expect(resolveLiquidGlassQuality('auto', { ...capable, androidMajorVersion: undefined, deviceMemoryGb: 4 })).toBe('full')
  })

  it('mirrors requested and resolved quality for first-paint attributes', () => {
    expect(applyLiquidGlassQuality('auto', capable)).toBe('full')
    expect(document.documentElement.dataset.yachiyoLiquidGlassQualityPreference).toBe('auto')
    expect(document.documentElement.dataset.yachiyoLiquidGlassQuality).toBe('full')
    expect(document.documentElement.dataset.yachiyoLiquidGlassFallback).toBe('none')
    expect(localStorage.getItem(LIQUID_GLASS_QUALITY_STORAGE_KEY)).toBe('auto')
    expect(localStorage.getItem(LIQUID_GLASS_RESOLVED_QUALITY_STORAGE_KEY)).toBe('full')

    expect(applyLiquidGlassQuality('auto', { ...capable, androidMajorVersion: 12 })).toBe('balanced')
    expect(document.documentElement.dataset.yachiyoLiquidGlassFallback).toBe('android-version')
  })

  it('re-resolves quality when an accessibility media preference changes', () => {
    const matches = new Map<string, boolean>()
    const listeners = new Map<string, Set<() => void>>()
    vi.stubGlobal('CSS', { supports: () => true })
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: matches.get(query) ?? false,
      media: query,
      onchange: null,
      addEventListener: (_type: string, listener: () => void) => {
        const queryListeners = listeners.get(query) ?? new Set<() => void>()
        queryListeners.add(listener)
        listeners.set(query, queryListeners)
      },
      removeEventListener: (_type: string, listener: () => void) => listeners.get(query)?.delete(listener),
      addListener: undefined,
      removeListener: undefined,
      dispatchEvent: () => true,
    }))

    const stop = observeLiquidGlassQuality('balanced')
    expect(document.documentElement.dataset.yachiyoLiquidGlassQuality).toBe('balanced')

    const forcedColorsQuery = '(forced-colors: active)'
    matches.set(forcedColorsQuery, true)
    for (const listener of listeners.get(forcedColorsQuery) ?? []) listener()
    expect(document.documentElement.dataset.yachiyoLiquidGlassQuality).toBe('reduced')
    expect(document.documentElement.dataset.yachiyoLiquidGlassFallback).toBe('forced-colors')

    stop()
    expect(listeners.get(forcedColorsQuery)).toHaveLength(0)
  })

  it('notifies subscribers and updates active observers when quality preference changes live', () => {
    const matches = new Map<string, boolean>()
    const listeners = new Map<string, Set<() => void>>()
    vi.stubGlobal('CSS', { supports: () => true })
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: matches.get(query) ?? false,
      media: query,
      onchange: null,
      addEventListener: (_type: string, listener: () => void) => {
        const queryListeners = listeners.get(query) ?? new Set<() => void>()
        queryListeners.add(listener)
        listeners.set(query, queryListeners)
      },
      removeEventListener: (_type: string, listener: () => void) => listeners.get(query)?.delete(listener),
      addListener: undefined,
      removeListener: undefined,
      dispatchEvent: () => true,
    }))

    const received: string[] = []
    const unsubscribe = subscribeLiquidGlassQuality((snapshot) => {
      received.push(`${snapshot.preference}:${snapshot.quality}`)
    })
    const stop = observeLiquidGlassQuality('balanced')

    expect(setLiquidGlassQualityPreference('full', capable)).toBe('full')
    expect(readLiquidGlassQualityPreference()).toBe('full')
    expect(getLiquidGlassQualitySnapshot(capable).quality).toBe('full')
    expect(getLiquidGlassQualitySnapshot({ ...capable, supportsSvgDisplacement: false }).quality).toBe('balanced')
    expect(received.at(-1)).toBe('full:full')

    // Re-triggering a media query must respect the live 'full' preference rather than stale 'balanced'.
    const reducedMotionQuery = '(prefers-reduced-motion: reduce)'
    for (const listener of listeners.get(reducedMotionQuery) ?? []) listener()
    expect(document.documentElement.dataset.yachiyoLiquidGlassQualityPreference).toBe('full')

    localStorage.clear()
    expect(readLiquidGlassQualityPreference()).toBe('auto')
    expect(getLiquidGlassQualitySnapshot(capable)).toMatchObject({ preference: 'auto', quality: 'full' })
    expect(getLiquidGlassQualitySnapshot({ ...capable, androidMajorVersion: 12 })).toMatchObject({
      preference: 'auto',
      quality: 'balanced',
    })

    unsubscribe()
    stop()
  })

  it('integrates Android AGSL hardware capabilities, power-saver, and thermal throttling', () => {
    vi.stubGlobal('CSS', { supports: () => true })
    expect(
      resolveLiquidGlassQualityDecision('auto', {
        ...capable,
        deviceMemoryGb: undefined,
        hardwareConcurrency: undefined,
        nativeHardwareTier: 'HARDWARE_AGSL',
        nativeSupportsAgsl: true,
        nativeSupportsRenderEffect: true,
      })
    ).toEqual({ quality: 'full', reason: 'none' })

    expect(
      resolveLiquidGlassQualityDecision('auto', {
        ...capable,
        nativeHardwareTier: 'HARDWARE_AGSL',
        nativeSupportsAgsl: true,
        nativePowerSaveMode: true,
      })
    ).toEqual({ quality: 'reduced', reason: 'power-saver' })

    expect(
      resolveLiquidGlassQualityDecision('auto', {
        ...capable,
        nativeHardwareTier: 'HARDWARE_AGSL',
        nativeSupportsAgsl: true,
        nativeThermalThrottled: true,
      })
    ).toEqual({ quality: 'balanced', reason: 'thermal-throttled' })

    // Explicit 'full' and 'balanced' must also honor native OS power-saver and severe thermal throttling
    // so CSS never remains in ultra-thin hardware-agsl fill while the native AGSL overlay is disabled.
    expect(
      resolveLiquidGlassQualityDecision('full', {
        ...capable,
        nativeHardwareTier: 'HARDWARE_AGSL',
        nativeSupportsAgsl: true,
        nativePowerSaveMode: true,
      })
    ).toEqual({ quality: 'reduced', reason: 'power-saver' })

    expect(
      resolveLiquidGlassQualityDecision('balanced', {
        ...capable,
        nativeHardwareTier: 'HARDWARE_AGSL',
        nativeSupportsAgsl: true,
        nativePowerSaveMode: true,
      })
    ).toEqual({ quality: 'reduced', reason: 'power-saver' })

    expect(
      resolveLiquidGlassQualityDecision('full', {
        ...capable,
        nativeHardwareTier: 'HARDWARE_AGSL',
        nativeSupportsAgsl: true,
        nativeThermalThrottled: true,
      })
    ).toEqual({ quality: 'balanced', reason: 'thermal-throttled' })

    expect(
      resolveLiquidGlassQualityDecision('balanced', {
        ...capable,
        nativeHardwareTier: 'HARDWARE_AGSL',
        nativeSupportsAgsl: true,
        nativeThermalThrottled: true,
      })
    ).toEqual({ quality: 'balanced', reason: 'thermal-throttled' })

    setNativeLiquidGlassCapabilities({
      tier: 'HARDWARE_AGSL',
      supportsAgsl: true,
      supportsRenderEffect: true,
      supportsCrossWindowBlur: true,
      apiLevel: 35,
      recommendedQuality: 'full',
      powerSaveMode: false,
      reducedMotion: false,
      thermalThrottled: false,
      shaderVersion: 'agsl-glisse-v1',
    })
    expect(document.documentElement.dataset.yachiyoLiquidGlassHardware).toBe('hardware-agsl')
    expect(getLiquidGlassQualitySnapshot()).toMatchObject({
      quality: 'full',
      hardwareTier: 'HARDWARE_AGSL',
      shaderVersion: 'agsl-glisse-v1',
    })

    setNativeLiquidGlassCapabilities(undefined)
    expect(document.documentElement.dataset.yachiyoLiquidGlassHardware).toBeUndefined()
    expect(document.documentElement.dataset.yachiyoLiquidGlassThermal).toBeUndefined()
  })

  it('acts as the single global writer of data-yachiyo-liquid-glass-thermal across power-saver, thermal, and degraded states', () => {
    vi.stubGlobal('CSS', { supports: () => true })

    // Cold-start or live power-saver mode sets thermal="throttled" even when thermalThrottled=false.
    setNativeLiquidGlassCapabilities({
      tier: 'HARDWARE_AGSL',
      supportsAgsl: true,
      supportsRenderEffect: true,
      supportsCrossWindowBlur: true,
      apiLevel: 35,
      recommendedQuality: 'reduced',
      powerSaveMode: true,
      reducedMotion: false,
      thermalThrottled: false,
      shaderVersion: 'agsl-glisse-v1',
    })
    expect(document.documentElement.dataset.yachiyoLiquidGlassThermal).toBe('throttled')
    expect(document.documentElement.dataset.yachiyoLiquidGlassQuality).toBe('reduced')

    // Cold-start severe thermal throttle sets thermal="throttled" immediately without needing tracker mount.
    setNativeLiquidGlassCapabilities({
      tier: 'HARDWARE_AGSL',
      supportsAgsl: true,
      supportsRenderEffect: true,
      supportsCrossWindowBlur: true,
      apiLevel: 35,
      recommendedQuality: 'reduced',
      powerSaveMode: false,
      reducedMotion: false,
      thermalThrottled: true,
      shaderVersion: 'agsl-glisse-v1',
    })
    expect(document.documentElement.dataset.yachiyoLiquidGlassThermal).toBe('throttled')
    expect(document.documentElement.dataset.yachiyoLiquidGlassQuality).toBe('balanced')

    // Nominal recovery clears data-yachiyo-liquid-glass-thermal cleanly.
    setNativeLiquidGlassCapabilities({
      tier: 'HARDWARE_AGSL',
      supportsAgsl: true,
      supportsRenderEffect: true,
      supportsCrossWindowBlur: true,
      apiLevel: 35,
      recommendedQuality: 'full',
      powerSaveMode: false,
      reducedMotion: false,
      thermalThrottled: false,
      shaderVersion: 'agsl-glisse-v1',
    })
    expect(document.documentElement.dataset.yachiyoLiquidGlassThermal).toBeUndefined()

    // Explicit nativeDegraded flag also enforces thermal="throttled" fallback.
    applyLiquidGlassQuality('full', {
      ...capable,
      nativeHardwareTier: 'HARDWARE_AGSL',
      nativeSupportsAgsl: true,
      nativeDegraded: true,
    })
    expect(document.documentElement.dataset.yachiyoLiquidGlassThermal).toBe('throttled')

    // Live thermal override helper sets and clears data-yachiyo-liquid-glass-thermal consistently.
    expect(setLiquidGlassThermalThrottled(true)).toBe('balanced')
    expect(document.documentElement.dataset.yachiyoLiquidGlassThermal).toBe('throttled')
    expect(getLiquidGlassQualitySnapshot()).toMatchObject({
      quality: 'balanced',
      reason: 'thermal-throttled',
      thermalThrottled: true,
    })

    expect(setLiquidGlassThermalThrottled(false)).toBe('full')
    expect(document.documentElement.dataset.yachiyoLiquidGlassThermal).toBeUndefined()
    expect(getLiquidGlassQualitySnapshot().thermalThrottled).toBe(false)
  })
})
