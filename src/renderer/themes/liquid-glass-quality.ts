import type { LiquidGlassQuality } from '@shared/types/settings'
import { getLogger } from '@/lib/utils'
import type { NativeLiquidGlassCapabilities, NativeLiquidGlassTier } from '@/platform/native/yachiyo_liquid_glass'

const log = getLogger('flow-glass-quality')
let lastLoggedDecision: string | undefined

export type ResolvedLiquidGlassQuality = Exclude<LiquidGlassQuality, 'auto'>

export interface LiquidGlassCapabilities {
  supportsBackdropFilter: boolean
  supportsSvgDisplacement: boolean
  prefersReducedMotion: boolean
  prefersReducedTransparency: boolean
  prefersHighContrast: boolean
  forcedColors: boolean
  saveData: boolean
  androidMajorVersion?: number
  deviceMemoryGb?: number
  hardwareConcurrency?: number
  nativeHardwareTier?: NativeLiquidGlassTier
  nativeSupportsAgsl?: boolean
  nativeSupportsRenderEffect?: boolean
  nativePowerSaveMode?: boolean
  nativeThermalThrottled?: boolean
  nativeDegraded?: boolean
  nativeShaderVersion?: string
}

export const LIQUID_GLASS_QUALITY_STORAGE_KEY = 'yachiyo:appearance:liquid-glass-quality:v1'
export const LIQUID_GLASS_RESOLVED_QUALITY_STORAGE_KEY = 'yachiyo:appearance:liquid-glass-resolved-quality:v1'

export type LiquidGlassFallbackReason =
  | 'none'
  | 'missing-backdrop-filter'
  | 'missing-svg-displacement'
  | 'reduced-transparency'
  | 'high-contrast'
  | 'forced-colors'
  | 'save-data'
  | 'power-saver'
  | 'thermal-throttled'
  | 'reduced-motion'
  | 'android-version'
  | 'hardware-concurrency'
  | 'device-memory'
  | 'unknown-hardware'

export interface LiquidGlassQualityDecision {
  quality: ResolvedLiquidGlassQuality
  reason: LiquidGlassFallbackReason
}

export interface LiquidGlassQualitySnapshot extends LiquidGlassQualityDecision {
  preference: LiquidGlassQuality
  hardwareTier: NativeLiquidGlassTier
  thermalThrottled: boolean
  shaderVersion?: string
}

const qualityListeners = new Set<(snapshot: LiquidGlassQualitySnapshot) => void>()
let currentPreference: LiquidGlassQuality | undefined
let currentSnapshot: LiquidGlassQualitySnapshot | undefined
let cachedNativeCapabilities: NativeLiquidGlassCapabilities | undefined
let thermalThrottledOverride: boolean | undefined

function hardwareTierToDataAttribute(tier: NativeLiquidGlassTier): string | undefined {
  if (tier === 'HARDWARE_AGSL') return 'hardware-agsl'
  if (tier === 'HARDWARE_BLUR') return 'hardware-blur'
  if (tier === 'SURFACE_FALLBACK') return 'surface-fallback'
  return undefined
}

function apiLevelToAndroidMajorVersion(apiLevel: number): number | undefined {
  if (apiLevel >= 35) return 15
  if (apiLevel === 34) return 14
  if (apiLevel === 33) return 13
  if (apiLevel >= 31) return 12
  if (apiLevel === 30) return 11
  return undefined
}

export function parseLiquidGlassQualityPreference(value: string | null | undefined): LiquidGlassQuality {
  if (value === 'full' || value === 'balanced' || value === 'reduced' || value === 'auto') return value
  return 'auto'
}

export function readLiquidGlassQualityPreference(): LiquidGlassQuality {
  try {
    const stored = localStorage.getItem(LIQUID_GLASS_QUALITY_STORAGE_KEY)
    if (stored !== null) return parseLiquidGlassQualityPreference(stored)
    return 'auto'
  } catch {
    return currentPreference ?? 'auto'
  }
}

export function getCachedNativeLiquidGlassCapabilities(): NativeLiquidGlassCapabilities | undefined {
  return cachedNativeCapabilities
}

export function getLiquidGlassQualitySnapshot(
  capabilities?: LiquidGlassCapabilities
): LiquidGlassQualitySnapshot {
  const preference = readLiquidGlassQualityPreference()
  if (capabilities === undefined && currentSnapshot && currentSnapshot.preference === preference) {
    return currentSnapshot
  }
  const effectiveCapabilities = capabilities ?? detectLiquidGlassCapabilities()
  const decision = resolveLiquidGlassQualityDecision(preference, effectiveCapabilities)
  return {
    preference,
    ...decision,
    hardwareTier: effectiveCapabilities.nativeHardwareTier ?? 'NOT_ANDROID',
    thermalThrottled: effectiveCapabilities.nativeThermalThrottled === true,
    ...(effectiveCapabilities.nativeShaderVersion ? { shaderVersion: effectiveCapabilities.nativeShaderVersion } : {}),
  }
}

export function subscribeLiquidGlassQuality(
  listener: (snapshot: LiquidGlassQualitySnapshot) => void
): () => void {
  qualityListeners.add(listener)
  return () => {
    qualityListeners.delete(listener)
  }
}

function notifyLiquidGlassQualityListeners(snapshot: LiquidGlassQualitySnapshot): void {
  for (const listener of qualityListeners) {
    listener(snapshot)
  }
}

export function resolveLiquidGlassQuality(
  preference: LiquidGlassQuality,
  capabilities: LiquidGlassCapabilities
): ResolvedLiquidGlassQuality {
  return resolveLiquidGlassQualityDecision(preference, capabilities).quality
}

export function resolveLiquidGlassQualityDecision(
  preference: LiquidGlassQuality,
  capabilities: LiquidGlassCapabilities
): LiquidGlassQualityDecision {
  if (!capabilities.supportsBackdropFilter) return { quality: 'reduced', reason: 'missing-backdrop-filter' }
  if (capabilities.prefersReducedTransparency) return { quality: 'reduced', reason: 'reduced-transparency' }
  if (capabilities.forcedColors) return { quality: 'reduced', reason: 'forced-colors' }
  if (capabilities.prefersHighContrast) return { quality: 'reduced', reason: 'high-contrast' }
  if (preference === 'reduced') return { quality: 'reduced', reason: 'none' }
  // Native OS power-saver forces the Android AGSL/RenderEffect overlay off regardless of preference;
  // align WebView quality to 'reduced' so flow-glass CSS immediately leaves ultra-thin AGSL fill.
  if (capabilities.nativePowerSaveMode) return { quality: 'reduced', reason: 'power-saver' }
  if (preference === 'balanced') {
    return capabilities.nativeThermalThrottled
      ? { quality: 'balanced', reason: 'thermal-throttled' }
      : { quality: 'balanced', reason: 'none' }
  }
  if (preference === 'full') {
    if (capabilities.nativeThermalThrottled) return { quality: 'balanced', reason: 'thermal-throttled' }
    return capabilities.supportsSvgDisplacement || capabilities.nativeSupportsAgsl
      ? { quality: 'full', reason: 'none' }
      : { quality: 'balanced', reason: 'missing-svg-displacement' }
  }

  if (capabilities.saveData) return { quality: 'reduced', reason: 'save-data' }
  if (capabilities.deviceMemoryGb !== undefined && capabilities.deviceMemoryGb <= 2)
    return { quality: 'reduced', reason: 'device-memory' }
  if (capabilities.hardwareConcurrency !== undefined && capabilities.hardwareConcurrency < 4)
    return { quality: 'reduced', reason: 'hardware-concurrency' }
  if (capabilities.nativeThermalThrottled) return { quality: 'balanced', reason: 'thermal-throttled' }
  // Balanced blurs only the floating chrome; content surfaces stay solid paper.
  // Flagship Android 13+ devices with native AGSL or SVG displacement and ample cores/RAM unlock
  // full convex-bezel refraction automatically while suspending displacement during
  // live tab drags; older Android (<= 12) and mid-range GPUs stay on balanced.
  if (capabilities.androidMajorVersion !== undefined && capabilities.androidMajorVersion < 13)
    return { quality: 'balanced', reason: 'android-version' }
  if (capabilities.prefersReducedMotion) return { quality: 'balanced', reason: 'reduced-motion' }
  if (!capabilities.supportsSvgDisplacement && !capabilities.nativeSupportsAgsl)
    return { quality: 'balanced', reason: 'missing-svg-displacement' }
  if (capabilities.nativeSupportsAgsl) {
    if (capabilities.hardwareConcurrency !== undefined && capabilities.hardwareConcurrency < 6)
      return { quality: 'balanced', reason: 'hardware-concurrency' }
    if (capabilities.deviceMemoryGb !== undefined && capabilities.deviceMemoryGb < 6)
      return { quality: 'balanced', reason: 'device-memory' }
    return { quality: 'full', reason: 'none' }
  }
  if (capabilities.hardwareConcurrency === undefined || capabilities.deviceMemoryGb === undefined)
    return { quality: 'balanced', reason: 'unknown-hardware' }
  if (capabilities.hardwareConcurrency < 6) return { quality: 'balanced', reason: 'hardware-concurrency' }
  const minimumFullMemoryGb = capabilities.androidMajorVersion !== undefined ? 6 : 4
  if (capabilities.deviceMemoryGb < minimumFullMemoryGb) return { quality: 'balanced', reason: 'device-memory' }

  return { quality: 'full', reason: 'none' }
}

type NavigatorWithPerformanceHints = Navigator & {
  deviceMemory?: number
  connection?: {
    saveData?: boolean
    addEventListener?: (type: 'change', listener: () => void) => void
    removeEventListener?: (type: 'change', listener: () => void) => void
  }
}

const LIQUID_GLASS_CAPABILITY_MEDIA_QUERIES = [
  '(prefers-reduced-motion: reduce)',
  '(prefers-reduced-transparency: reduce)',
  '(prefers-contrast: more)',
  '(forced-colors: active)',
] as const

function mediaMatches(query: string): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(query).matches
}

export function detectLiquidGlassCapabilities(): LiquidGlassCapabilities {
  const runtimeNavigator = typeof navigator === 'undefined' ? undefined : (navigator as NavigatorWithPerformanceHints)
  const supportsBackdropFilter =
    typeof CSS !== 'undefined' &&
    (CSS.supports('backdrop-filter', 'blur(1px)') || CSS.supports('-webkit-backdrop-filter', 'blur(1px)'))
  const displacementElement =
    typeof document === 'undefined'
      ? undefined
      : document.createElementNS('http://www.w3.org/2000/svg', 'feDisplacementMap')
  const supportsSvgDisplacement =
    supportsBackdropFilter &&
    typeof CSS !== 'undefined' &&
    (CSS.supports('backdrop-filter', 'url("#yachiyo-flow-capability-test") blur(1px)') ||
      CSS.supports('-webkit-backdrop-filter', 'url("#yachiyo-flow-capability-test") blur(1px)')) &&
    Boolean(displacementElement && 'scale' in displacementElement)
  const androidMatch = runtimeNavigator?.userAgent.match(/Android\s+(\d+)/i)
  const parsedAndroidMajor = androidMatch?.[1] ? Number.parseInt(androidMatch[1], 10) : undefined
  const nativeCaps = cachedNativeCapabilities && cachedNativeCapabilities.tier !== 'NOT_ANDROID' ? cachedNativeCapabilities : undefined

  const effectiveThermalThrottled =
    thermalThrottledOverride !== undefined ? thermalThrottledOverride : nativeCaps?.thermalThrottled

  return {
    supportsBackdropFilter,
    supportsSvgDisplacement,
    prefersReducedMotion: mediaMatches('(prefers-reduced-motion: reduce)') || nativeCaps?.reducedMotion === true,
    prefersReducedTransparency: mediaMatches('(prefers-reduced-transparency: reduce)'),
    prefersHighContrast: mediaMatches('(prefers-contrast: more)'),
    forcedColors: mediaMatches('(forced-colors: active)'),
    saveData: runtimeNavigator?.connection?.saveData === true,
    androidMajorVersion: parsedAndroidMajor ?? (nativeCaps ? apiLevelToAndroidMajorVersion(nativeCaps.apiLevel) : undefined),
    deviceMemoryGb: runtimeNavigator?.deviceMemory,
    hardwareConcurrency: runtimeNavigator?.hardwareConcurrency,
    ...(effectiveThermalThrottled !== undefined ? { nativeThermalThrottled: effectiveThermalThrottled } : {}),
    ...(nativeCaps
      ? {
          nativeHardwareTier: nativeCaps.tier,
          nativeSupportsAgsl: nativeCaps.supportsAgsl,
          nativeSupportsRenderEffect: nativeCaps.supportsRenderEffect,
          nativePowerSaveMode: nativeCaps.powerSaveMode,
          nativeThermalThrottled: effectiveThermalThrottled === true,
          nativeShaderVersion: nativeCaps.shaderVersion,
        }
      : {}),
  }
}

export function applyLiquidGlassQuality(
  preference: LiquidGlassQuality,
  capabilities = detectLiquidGlassCapabilities()
): ResolvedLiquidGlassQuality {
  const decision = resolveLiquidGlassQualityDecision(preference, capabilities)
  const resolved = decision.quality
  const hardwareTier = capabilities.nativeHardwareTier ?? 'NOT_ANDROID'
  const thermalThrottled = capabilities.nativeThermalThrottled === true
  const thermalOrPowerDegraded =
    thermalThrottled || capabilities.nativePowerSaveMode === true || capabilities.nativeDegraded === true
  const decisionKey = `${resolved}:${decision.reason}:${hardwareTier}:${thermalOrPowerDegraded ? 'throttled' : 'nominal'}`
  currentPreference = preference
  const snapshot: LiquidGlassQualitySnapshot = {
    preference,
    ...decision,
    hardwareTier,
    thermalThrottled,
    ...(capabilities.nativeShaderVersion ? { shaderVersion: capabilities.nativeShaderVersion } : {}),
  }
  currentSnapshot = snapshot

  if (decisionKey !== lastLoggedDecision) {
    lastLoggedDecision = decisionKey
    log.info(`quality=${resolved} fallback=${decision.reason} hardware=${hardwareTier} thermal=${thermalOrPowerDegraded ? 'throttled' : 'nominal'}`)
  }

  if (typeof document !== 'undefined') {
    document.documentElement.dataset.yachiyoLiquidGlassQualityPreference = preference
    document.documentElement.dataset.yachiyoLiquidGlassQuality = resolved
    document.documentElement.dataset.yachiyoLiquidGlassFallback = decision.reason
    const hardwareAttr = hardwareTierToDataAttribute(hardwareTier)
    if (hardwareAttr) document.documentElement.dataset.yachiyoLiquidGlassHardware = hardwareAttr
    else delete document.documentElement.dataset.yachiyoLiquidGlassHardware
    // Single global writer for `data-yachiyo-liquid-glass-thermal`: driven directly by global
    // capability/state snapshots so region-tracker mount/unmount cycles (`stop()`) and cold-start
    // power-save/thermal states can never race, miss, or wipe the fallback attribute.
    if (thermalOrPowerDegraded) document.documentElement.dataset.yachiyoLiquidGlassThermal = 'throttled'
    else delete document.documentElement.dataset.yachiyoLiquidGlassThermal
  }

  try {
    localStorage.setItem(LIQUID_GLASS_QUALITY_STORAGE_KEY, preference)
    localStorage.setItem(LIQUID_GLASS_RESOLVED_QUALITY_STORAGE_KEY, resolved)
  } catch {
    // The attributes still apply for this session when the early-paint mirror is unavailable.
  }

  notifyLiquidGlassQualityListeners(snapshot)
  return resolved
}

export function setNativeLiquidGlassCapabilities(
  capabilities: NativeLiquidGlassCapabilities | undefined
): ResolvedLiquidGlassQuality {
  cachedNativeCapabilities = capabilities && capabilities.tier !== 'NOT_ANDROID' ? capabilities : undefined
  thermalThrottledOverride = undefined
  const preference = readLiquidGlassQualityPreference()
  currentPreference = preference
  return applyLiquidGlassQuality(preference)
}

export function setLiquidGlassThermalThrottled(throttled: boolean): ResolvedLiquidGlassQuality {
  thermalThrottledOverride = throttled
  const preference = readLiquidGlassQualityPreference()
  currentPreference = preference
  return applyLiquidGlassQuality(preference)
}

export function setLiquidGlassQualityPreference(
  preference: LiquidGlassQuality,
  capabilities = detectLiquidGlassCapabilities()
): ResolvedLiquidGlassQuality {
  return applyLiquidGlassQuality(preference, capabilities)
}

export function observeLiquidGlassQuality(preference: LiquidGlassQuality): () => void {
  currentPreference = preference
  const update = () => applyLiquidGlassQuality(currentPreference ?? preference)
  update()

  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => undefined

  const mediaQueries = LIQUID_GLASS_CAPABILITY_MEDIA_QUERIES.map((query) => window.matchMedia(query))
  for (const mediaQuery of mediaQueries) {
    if (typeof mediaQuery.addEventListener === 'function') mediaQuery.addEventListener('change', update)
    else mediaQuery.addListener?.(update)
  }

  const runtimeNavigator = typeof navigator === 'undefined' ? undefined : (navigator as NavigatorWithPerformanceHints)
  runtimeNavigator?.connection?.addEventListener?.('change', update)

  return () => {
    for (const mediaQuery of mediaQueries) {
      if (typeof mediaQuery.removeEventListener === 'function') mediaQuery.removeEventListener('change', update)
      else mediaQuery.removeListener?.(update)
    }
    runtimeNavigator?.connection?.removeEventListener?.('change', update)
  }
}
