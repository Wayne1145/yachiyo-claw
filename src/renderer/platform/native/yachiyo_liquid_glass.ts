import { Capacitor, type PluginListenerHandle, registerPlugin } from '@capacitor/core'
import type { LiquidGlassQuality } from '@shared/types/settings'

export type NativeLiquidGlassActiveTier = 'HARDWARE_AGSL' | 'HARDWARE_BLUR' | 'SURFACE_FALLBACK'
export type NativeLiquidGlassTier = NativeLiquidGlassActiveTier | 'NOT_ANDROID'
export type NativeLiquidGlassScheme = 'light' | 'dark'
export type NativeLiquidGlassRecommendedQuality = Exclude<LiquidGlassQuality, 'auto'>
export type NativeLiquidGlassShape = 'capsule' | 'circle' | 'rounded-rect'
export type NativeLiquidGlassRole = 'nav' | 'header' | 'composer' | 'control' | 'popover' | 'sheet' | 'card'

export interface NativeLiquidGlassCapabilities {
  tier: NativeLiquidGlassTier
  supportsAgsl: boolean
  supportsRenderEffect: boolean
  supportsCrossWindowBlur: boolean
  apiLevel: number
  recommendedQuality: NativeLiquidGlassRecommendedQuality
  powerSaveMode: boolean
  reducedMotion: boolean
  thermalThrottled: boolean
  shaderVersion: string
}

export interface NativeLiquidGlassOverlayOptions {
  enabled: boolean
  scheme: NativeLiquidGlassScheme
  quality: LiquidGlassQuality
  /** Directional specular rim intensity (clamped 0..1). */
  rimIntensity?: number
}

export interface NativeLiquidGlassOverlayResult {
  applied: boolean
  activeTier: NativeLiquidGlassTier
  crossWindowBlurApplied: boolean
}

export interface NativeLiquidGlassRegion {
  id: string
  /** CSS viewport coordinates in dp/CSS px (scaled by device density natively). */
  x: number
  y: number
  width: number
  height: number
  cornerRadius: number
  shape: NativeLiquidGlassShape
  role?: NativeLiquidGlassRole
}

export interface NativeLiquidGlassRegionsResult {
  applied: boolean
  regionCount: number
  activeTier: NativeLiquidGlassTier
}

export interface NativeLiquidGlassClearResult {
  cleared: boolean
}

export interface NativeLiquidGlassStateEvent {
  nativeOverlayActive: boolean
  degraded: boolean
  activeTier: NativeLiquidGlassTier
  effectiveQuality: NativeLiquidGlassRecommendedQuality
  thermalThrottled: boolean
  powerSaveMode: boolean
  reason: string
  capabilities?: NativeLiquidGlassCapabilities
}

interface YachiyoLiquidGlassPlugin {
  getCapabilities(): Promise<NativeLiquidGlassCapabilities>
  configureOverlay(options: NativeLiquidGlassOverlayOptions): Promise<NativeLiquidGlassOverlayResult>
  setRegions(options: { regions: NativeLiquidGlassRegion[] }): Promise<NativeLiquidGlassRegionsResult>
  clearRegions(): Promise<NativeLiquidGlassClearResult>
  addListener?(
    eventName: 'stateChanged',
    listener: (event: Partial<NativeLiquidGlassStateEvent>) => void
  ): Promise<PluginListenerHandle>
}

export const MAX_NATIVE_LIQUID_GLASS_REGIONS = 24

export const NOT_ANDROID_LIQUID_GLASS_CAPABILITIES: NativeLiquidGlassCapabilities = {
  tier: 'NOT_ANDROID',
  supportsAgsl: false,
  supportsRenderEffect: false,
  supportsCrossWindowBlur: false,
  apiLevel: 0,
  recommendedQuality: 'balanced',
  powerSaveMode: false,
  reducedMotion: false,
  thermalThrottled: false,
  shaderVersion: '',
}

const yachiyoLiquidGlassNative = registerPlugin<YachiyoLiquidGlassPlugin>('YachiyoLiquidGlass')

let cachedCapabilities: NativeLiquidGlassCapabilities | undefined
let inflightCapabilities: Promise<NativeLiquidGlassCapabilities> | undefined

function isNativeAndroid(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android'
}

function normalizeTier(value: unknown): NativeLiquidGlassTier {
  if (value === 'HARDWARE_AGSL' || value === 'HARDWARE_BLUR' || value === 'SURFACE_FALLBACK') return value
  return 'NOT_ANDROID'
}

function normalizeRecommendedQuality(value: unknown): NativeLiquidGlassRecommendedQuality {
  if (value === 'full' || value === 'balanced' || value === 'reduced') return value
  return 'balanced'
}

function normalizeCapabilities(raw: Partial<NativeLiquidGlassCapabilities> | null | undefined): NativeLiquidGlassCapabilities {
  if (!raw || typeof raw !== 'object') return NOT_ANDROID_LIQUID_GLASS_CAPABILITIES
  const tier = normalizeTier(raw.tier)
  if (tier === 'NOT_ANDROID') return NOT_ANDROID_LIQUID_GLASS_CAPABILITIES
  return {
    tier,
    supportsAgsl: raw.supportsAgsl === true,
    supportsRenderEffect: raw.supportsRenderEffect === true,
    supportsCrossWindowBlur: raw.supportsCrossWindowBlur === true,
    apiLevel: typeof raw.apiLevel === 'number' && Number.isFinite(raw.apiLevel) ? Math.max(0, Math.trunc(raw.apiLevel)) : 0,
    recommendedQuality: normalizeRecommendedQuality(raw.recommendedQuality),
    powerSaveMode: raw.powerSaveMode === true,
    reducedMotion: raw.reducedMotion === true,
    thermalThrottled: raw.thermalThrottled === true,
    shaderVersion: typeof raw.shaderVersion === 'string' ? raw.shaderVersion : '',
  }
}

function normalizeStateEvent(
  raw: Partial<NativeLiquidGlassStateEvent> | null | undefined
): NativeLiquidGlassStateEvent {
  const activeTier = normalizeTier(raw?.activeTier)
  const effectiveQuality = normalizeRecommendedQuality(raw?.effectiveQuality)
  const thermalThrottled = raw?.thermalThrottled === true
  const powerSaveMode = raw?.powerSaveMode === true
  const nativeOverlayActive = raw?.nativeOverlayActive === true
  const degraded =
    raw?.degraded === true ||
    thermalThrottled ||
    powerSaveMode ||
    effectiveQuality === 'reduced' ||
    activeTier === 'SURFACE_FALLBACK'
  const rawCaps = raw?.capabilities
  const normalizedCaps = rawCaps ? normalizeCapabilities(rawCaps) : undefined
  return {
    nativeOverlayActive,
    degraded,
    activeTier,
    effectiveQuality,
    thermalThrottled,
    powerSaveMode,
    reason: typeof raw?.reason === 'string' ? raw.reason : '',
    ...(normalizedCaps && normalizedCaps.tier !== 'NOT_ANDROID' ? { capabilities: normalizedCaps } : {}),
  }
}

function clampFinite(value: number | undefined, min: number, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.min(max, Math.max(min, value))
}

function sanitizeRegion(region: NativeLiquidGlassRegion): NativeLiquidGlassRegion | null {
  const id = region.id.trim()
  if (!id) return null
  if (
    !Number.isFinite(region.x) ||
    !Number.isFinite(region.y) ||
    !Number.isFinite(region.width) ||
    !Number.isFinite(region.height) ||
    region.width <= 0 ||
    region.height <= 0
  ) {
    return null
  }
  const cornerRadius = Number.isFinite(region.cornerRadius) ? Math.max(0, region.cornerRadius) : 0
  const shape: NativeLiquidGlassShape =
    region.shape === 'capsule' || region.shape === 'circle' || region.shape === 'rounded-rect'
      ? region.shape
      : 'rounded-rect'
  return {
    id,
    x: region.x,
    y: region.y,
    width: region.width,
    height: region.height,
    cornerRadius,
    shape,
    ...(region.role ? { role: region.role } : {}),
  }
}

export function resetNativeLiquidGlassCapabilitiesCache(): void {
  cachedCapabilities = undefined
  inflightCapabilities = undefined
}

export function getNativeLiquidGlassCapabilities(
  options?: { refresh?: boolean }
): Promise<NativeLiquidGlassCapabilities> {
  if (!isNativeAndroid()) return Promise.resolve(NOT_ANDROID_LIQUID_GLASS_CAPABILITIES)
  if (!options?.refresh && cachedCapabilities) return Promise.resolve(cachedCapabilities)
  if (!options?.refresh && inflightCapabilities) return inflightCapabilities

  const request = yachiyoLiquidGlassNative
    .getCapabilities()
    .then((result) => {
      const normalized = normalizeCapabilities(result)
      cachedCapabilities = normalized
      return normalized
    })
    .catch(() => NOT_ANDROID_LIQUID_GLASS_CAPABILITIES)
    .finally(() => {
      if (inflightCapabilities === request) inflightCapabilities = undefined
    })

  inflightCapabilities = request
  return request
}

export async function configureNativeLiquidGlassOverlay(
  options: NativeLiquidGlassOverlayOptions
): Promise<NativeLiquidGlassOverlayResult> {
  if (!isNativeAndroid()) {
    return { applied: false, activeTier: 'NOT_ANDROID', crossWindowBlurApplied: false }
  }

  const rimIntensity = clampFinite(options.rimIntensity, 0, 1)

  const payload: NativeLiquidGlassOverlayOptions = {
    enabled: Boolean(options.enabled),
    scheme: options.scheme === 'dark' ? 'dark' : 'light',
    quality: options.quality,
    ...(rimIntensity !== undefined ? { rimIntensity } : {}),
  }

  try {
    const result = await yachiyoLiquidGlassNative.configureOverlay(payload)
    return {
      applied: result?.applied === true,
      activeTier: normalizeTier(result?.activeTier),
      crossWindowBlurApplied: result?.crossWindowBlurApplied === true,
    }
  } catch {
    return { applied: false, activeTier: 'NOT_ANDROID', crossWindowBlurApplied: false }
  }
}

export async function setNativeLiquidGlassRegions(
  regions: readonly NativeLiquidGlassRegion[]
): Promise<NativeLiquidGlassRegionsResult> {
  if (!isNativeAndroid()) {
    return { applied: false, regionCount: 0, activeTier: 'NOT_ANDROID' }
  }

  const sanitized: NativeLiquidGlassRegion[] = []
  for (const region of regions) {
    if (sanitized.length >= MAX_NATIVE_LIQUID_GLASS_REGIONS) break
    const valid = sanitizeRegion(region)
    if (valid) sanitized.push(valid)
  }

  try {
    const result = await yachiyoLiquidGlassNative.setRegions({ regions: sanitized })
    return {
      applied: result?.applied === true,
      regionCount:
        typeof result?.regionCount === 'number' && Number.isFinite(result.regionCount)
          ? Math.max(0, Math.trunc(result.regionCount))
          : sanitized.length,
      activeTier: normalizeTier(result?.activeTier),
    }
  } catch {
    return { applied: false, regionCount: 0, activeTier: 'NOT_ANDROID' }
  }
}

export async function clearNativeLiquidGlassRegions(): Promise<NativeLiquidGlassClearResult> {
  if (!isNativeAndroid()) return { cleared: false }
  try {
    const result = await yachiyoLiquidGlassNative.clearRegions()
    return { cleared: result?.cleared === true }
  } catch {
    return { cleared: false }
  }
}

export async function onNativeLiquidGlassStateChanged(
  listener: (event: NativeLiquidGlassStateEvent) => void
): Promise<PluginListenerHandle> {
  if (!isNativeAndroid() || typeof yachiyoLiquidGlassNative.addListener !== 'function') {
    return { remove: async () => undefined }
  }
  try {
    return await yachiyoLiquidGlassNative.addListener('stateChanged', (raw) => {
      const normalized = normalizeStateEvent(raw)
      if (normalized.capabilities) {
        cachedCapabilities = normalized.capabilities
      }
      listener(normalized)
    })
  } catch {
    return { remove: async () => undefined }
  }
}
