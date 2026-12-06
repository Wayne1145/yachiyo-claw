import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearNativeLiquidGlassRegions,
  configureNativeLiquidGlassOverlay,
  getNativeLiquidGlassCapabilities,
  MAX_NATIVE_LIQUID_GLASS_REGIONS,
  type NativeLiquidGlassStateEvent,
  NOT_ANDROID_LIQUID_GLASS_CAPABILITIES,
  onNativeLiquidGlassStateChanged,
  resetNativeLiquidGlassCapabilitiesCache,
  setNativeLiquidGlassRegions,
} from './yachiyo_liquid_glass'

const bridgeState = vi.hoisted(() => ({
  platform: 'android',
  native: true,
  stateListeners: new Set<(event: Partial<NativeLiquidGlassStateEvent>) => void>(),
  plugin: {
    getCapabilities: vi.fn(),
    configureOverlay: vi.fn(),
    setRegions: vi.fn(),
    clearRegions: vi.fn(),
    addListener: vi.fn(),
  },
}))

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    getPlatform: vi.fn(() => bridgeState.platform),
    isNativePlatform: vi.fn(() => bridgeState.native),
  },
  registerPlugin: vi.fn(() => bridgeState.plugin),
}))

describe('YachiyoLiquidGlass bridge', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetNativeLiquidGlassCapabilitiesCache()
    bridgeState.platform = 'android'
    bridgeState.native = true
    bridgeState.plugin.getCapabilities.mockResolvedValue({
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
    bridgeState.plugin.configureOverlay.mockResolvedValue({
      applied: true,
      activeTier: 'HARDWARE_AGSL',
      crossWindowBlurApplied: true,
    })
    bridgeState.plugin.setRegions.mockResolvedValue({
      applied: true,
      regionCount: 1,
      activeTier: 'HARDWARE_AGSL',
    })
    bridgeState.plugin.clearRegions.mockResolvedValue({ cleared: true })
    bridgeState.stateListeners.clear()
    bridgeState.plugin.addListener.mockImplementation(
      async (_eventName: string, cb: (event: Partial<NativeLiquidGlassStateEvent>) => void) => {
        bridgeState.stateListeners.add(cb)
        return {
          remove: async () => {
            bridgeState.stateListeners.delete(cb)
          },
        }
      }
    )
  })

  it('probes and caches Android AGSL capabilities until refreshed', async () => {
    const first = await getNativeLiquidGlassCapabilities()
    const second = await getNativeLiquidGlassCapabilities()

    expect(first).toEqual({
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
    expect(second).toEqual(first)
    expect(bridgeState.plugin.getCapabilities).toHaveBeenCalledTimes(1)

    await getNativeLiquidGlassCapabilities({ refresh: true })
    expect(bridgeState.plugin.getCapabilities).toHaveBeenCalledTimes(2)
  })

  it('degrades safely outside native Android without calling the plugin', async () => {
    bridgeState.native = false
    bridgeState.platform = 'web'

    await expect(getNativeLiquidGlassCapabilities()).resolves.toEqual(NOT_ANDROID_LIQUID_GLASS_CAPABILITIES)
    await expect(
      configureNativeLiquidGlassOverlay({ enabled: true, scheme: 'dark', quality: 'full' })
    ).resolves.toEqual({
      applied: false,
      activeTier: 'NOT_ANDROID',
      crossWindowBlurApplied: false,
    })
    await expect(
      setNativeLiquidGlassRegions([
        { id: 'nav', x: 12, y: 700, width: 320, height: 64, cornerRadius: 32, shape: 'capsule', role: 'nav' },
      ])
    ).resolves.toEqual({
      applied: false,
      regionCount: 0,
      activeTier: 'NOT_ANDROID',
    })
    await expect(clearNativeLiquidGlassRegions()).resolves.toEqual({ cleared: false })
    expect(bridgeState.plugin.getCapabilities).not.toHaveBeenCalled()
    expect(bridgeState.plugin.configureOverlay).not.toHaveBeenCalled()
    expect(bridgeState.plugin.setRegions).not.toHaveBeenCalled()
    expect(bridgeState.plugin.clearRegions).not.toHaveBeenCalled()
  })

  it('clamps rimIntensity and drops non-finite values before crossing the bridge', async () => {
    await configureNativeLiquidGlassOverlay({
      enabled: true,
      scheme: 'dark',
      quality: 'full',
      rimIntensity: -0.4,
    })

    expect(bridgeState.plugin.configureOverlay).toHaveBeenCalledWith({
      enabled: true,
      scheme: 'dark',
      quality: 'full',
      rimIntensity: 0,
    })

    await configureNativeLiquidGlassOverlay({
      enabled: true,
      scheme: 'light',
      quality: 'full',
      rimIntensity: Number.NaN,
    })

    expect(bridgeState.plugin.configureOverlay).toHaveBeenLastCalledWith({
      enabled: true,
      scheme: 'light',
      quality: 'full',
    })
  })

  it('filters malformed regions and enforces the 24-region cap', async () => {
    const validRegions = Array.from({ length: MAX_NATIVE_LIQUID_GLASS_REGIONS + 4 }, (_, index) => ({
      id: `region-${index}`,
      x: index * 4,
      y: 12,
      width: 120,
      height: 48,
      cornerRadius: -5,
      shape: 'capsule' as const,
      role: 'control' as const,
    }))
    await setNativeLiquidGlassRegions([
      { id: '   ', x: 0, y: 0, width: 100, height: 40, cornerRadius: 12, shape: 'capsule' },
      { id: 'zero', x: 0, y: 0, width: 0, height: 40, cornerRadius: 12, shape: 'capsule' },
      { id: 'nan', x: Number.NaN, y: 0, width: 100, height: 40, cornerRadius: 12, shape: 'capsule' },
      ...validRegions,
    ])

    const callArg = bridgeState.plugin.setRegions.mock.calls[0]?.[0]
    expect(callArg.regions).toHaveLength(MAX_NATIVE_LIQUID_GLASS_REGIONS)
    expect(callArg.regions[0]).toEqual({
      id: 'region-0',
      x: 0,
      y: 12,
      width: 120,
      height: 48,
      cornerRadius: 0,
      shape: 'capsule',
      role: 'control',
    })
  })

  it('returns safe fallback values when the native plugin rejects', async () => {
    bridgeState.plugin.getCapabilities.mockRejectedValueOnce(new Error('UNIMPLEMENTED'))
    bridgeState.plugin.configureOverlay.mockRejectedValueOnce(new Error('UNIMPLEMENTED'))
    bridgeState.plugin.setRegions.mockRejectedValueOnce(new Error('UNIMPLEMENTED'))
    bridgeState.plugin.clearRegions.mockRejectedValueOnce(new Error('UNIMPLEMENTED'))

    await expect(getNativeLiquidGlassCapabilities()).resolves.toEqual(NOT_ANDROID_LIQUID_GLASS_CAPABILITIES)
    await expect(
      configureNativeLiquidGlassOverlay({ enabled: true, scheme: 'light', quality: 'balanced' })
    ).resolves.toEqual({
      applied: false,
      activeTier: 'NOT_ANDROID',
      crossWindowBlurApplied: false,
    })
    await expect(setNativeLiquidGlassRegions([])).resolves.toEqual({
      applied: false,
      regionCount: 0,
      activeTier: 'NOT_ANDROID',
    })
    await expect(clearNativeLiquidGlassRegions()).resolves.toEqual({ cleared: false })
  })

  it('forwards native thermal/power stateChanged events and updates cached capabilities', async () => {
    const received: NativeLiquidGlassStateEvent[] = []
    const handle = await onNativeLiquidGlassStateChanged((event) => {
      received.push(event)
    })

    expect(bridgeState.plugin.addListener).toHaveBeenCalledWith('stateChanged', expect.any(Function))
    for (const cb of bridgeState.stateListeners) {
      cb({
        nativeOverlayActive: false,
        degraded: true,
        activeTier: 'SURFACE_FALLBACK',
        effectiveQuality: 'reduced',
        thermalThrottled: true,
        powerSaveMode: false,
        reason: 'thermal',
        capabilities: {
          tier: 'HARDWARE_AGSL',
          supportsAgsl: true,
          supportsRenderEffect: true,
          supportsCrossWindowBlur: true,
          apiLevel: 35,
          recommendedQuality: 'reduced',
          powerSaveMode: false,
          reducedMotion: false,
          thermalThrottled: true,
          shaderVersion: 'agsl-specular-rim-v3',
        },
      })
    }

    expect(received).toHaveLength(1)
    expect(received[0]).toMatchObject({
      nativeOverlayActive: false,
      degraded: true,
      activeTier: 'SURFACE_FALLBACK',
      effectiveQuality: 'reduced',
      thermalThrottled: true,
      reason: 'thermal',
    })

    // Cached capabilities reflect the thermal event without another bridge round-trip.
    const cached = await getNativeLiquidGlassCapabilities()
    expect(cached.thermalThrottled).toBe(true)
    expect(cached.recommendedQuality).toBe('reduced')
    expect(bridgeState.plugin.getCapabilities).not.toHaveBeenCalled()

    await handle.remove()
    expect(bridgeState.stateListeners.size).toBe(0)
  })

  it('returns a safe no-op listener handle outside native Android', async () => {
    bridgeState.native = false
    bridgeState.platform = 'web'
    const handle = await onNativeLiquidGlassStateChanged(() => undefined)
    await expect(handle.remove()).resolves.toBeUndefined()
    expect(bridgeState.plugin.addListener).not.toHaveBeenCalled()
  })
})
