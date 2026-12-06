import { Capacitor, type PluginListenerHandle, registerPlugin } from '@capacitor/core'

export type LiveIslandVendor =
  | 'xiaomi'
  | 'oppo'
  | 'vivo'
  | 'honor'
  | 'huawei'
  | 'samsung'
  | 'meizu'
  | 'google'
  | 'other'
  | 'not_android'

export type LiveIslandProtocol =
  | 'XIAOMI_HYPER_ISLAND'
  | 'ANDROID_LIVE_UPDATES'
  | 'OPPO_FLUID_CLOUD'
  | 'VIVO_ATOMIC_ISLAND'
  | 'HONOR_MAGIC_CAPSULE'
  | 'HUAWEI_LIVE_VIEW'
  | 'SAMSUNG_NOW_BAR'
  | 'MEIZU_FLYME_LIVE'
  | 'STANDARD_ONGOING'
  | 'NOT_ANDROID'

export type LiveIslandSupportTier =
  | 'native_protocol'
  | 'android16_live_updates'
  | 'oem_best_effort'
  | 'standard_ongoing'

export type LiveIslandScene = 'chat' | 'agent' | 'local_model' | 'download' | 'realtime' | 'build' | 'test'

export interface NativeLiveIslandPermissions {
  notificationsGranted: boolean
  focusNotificationGranted: boolean | null
  promotedOngoingGranted: boolean | null
}

export interface NativeLiveIslandCapabilities {
  supported: boolean
  enabled: boolean
  backgroundOnly: boolean
  protocol: LiveIslandProtocol
  supportTier: LiveIslandSupportTier
  vendorName: string
  protocolLabel: string
  romVersion: string
  apiLevel: number
  hasNotificationPermission: boolean
  hasPromotedPermission: boolean
  canShowXiaomiFocus: boolean
  requiresRomWhitelist: boolean
  requiresAndroid16Upgrade: boolean
  promotableVerified?: boolean
  fallbackReason?: string
  // Backwards-compatible fields preserved for existing consumers
  vendor: LiveIslandVendor
  displayName: string
  supportsHyperIsland: boolean
  supportsAndroidLiveUpdates: boolean
  supportsPromotedOngoing: boolean
  permissions: NativeLiveIslandPermissions
}

export type LiveIslandCapabilities = NativeLiveIslandCapabilities

export interface NativeLiveIslandUpsertOptions {
  id?: string
  scene: LiveIslandScene
  title: string
  subtitle?: string
  shortText?: string
  progress?: number
  indeterminate?: boolean
  accentColor?: string
  ongoing?: boolean
  expandOnFirstShow?: boolean
  showChronometer?: boolean
  sessionId?: string
}

export interface NativeLiveIslandUpsertResult {
  posted: boolean
  id: string
  notificationId: number
  protocol: LiveIslandProtocol
}

export interface NativeLiveIslandDismissResult {
  dismissed: boolean
}

export interface NativeLiveIslandTestResult {
  started: boolean
  id: string
  protocol: LiveIslandProtocol
  durationMs: number
}

export interface NativeLiveIslandOpenSettingsResult {
  opened: boolean
  target: string
}

export interface NativeLiveIslandSetEnabledResult {
  enabled: boolean
}

export interface NativeLiveIslandSetBackgroundOnlyResult {
  backgroundOnly: boolean
}

export interface LiveIslandTapTarget {
  id: string
  scene: string
  sessionId: string
}

interface YachiyoLiveIslandPlugin {
  getCapabilities(): Promise<NativeLiveIslandCapabilities>
  setEnabled(options: { enabled: boolean }): Promise<NativeLiveIslandSetEnabledResult>
  setBackgroundOnly(options: { backgroundOnly: boolean }): Promise<NativeLiveIslandSetBackgroundOnlyResult>
  upsert(options: NativeLiveIslandUpsertOptions): Promise<NativeLiveIslandUpsertResult>
  dismiss(options?: { id?: string }): Promise<NativeLiveIslandDismissResult>
  sendTestIsland(): Promise<NativeLiveIslandTestResult>
  openPermissionSettings(): Promise<NativeLiveIslandOpenSettingsResult>
  consumePendingTapTarget(): Promise<Partial<LiveIslandTapTarget>>
  addListener(eventName: 'islandTapped', listener: (target: LiveIslandTapTarget) => void): Promise<PluginListenerHandle>
}

export const MAX_LIVE_ISLAND_SHORT_TEXT_CHARS = 7

export const NOT_ANDROID_LIVE_ISLAND_CAPABILITIES: NativeLiveIslandCapabilities = {
  supported: false,
  enabled: false,
  backgroundOnly: true,
  protocol: 'NOT_ANDROID',
  supportTier: 'standard_ongoing',
  vendorName: '',
  protocolLabel: '',
  romVersion: '',
  apiLevel: 0,
  hasNotificationPermission: false,
  hasPromotedPermission: false,
  canShowXiaomiFocus: false,
  requiresRomWhitelist: false,
  requiresAndroid16Upgrade: false,
  vendor: 'not_android',
  displayName: '',
  supportsHyperIsland: false,
  supportsAndroidLiveUpdates: false,
  supportsPromotedOngoing: false,
  permissions: {
    notificationsGranted: false,
    focusNotificationGranted: null,
    promotedOngoingGranted: null,
  },
}

const VALID_VENDORS = new Set<LiveIslandVendor>([
  'xiaomi',
  'oppo',
  'vivo',
  'honor',
  'huawei',
  'samsung',
  'meizu',
  'google',
  'other',
  'not_android',
])

const VALID_PROTOCOLS = new Set<LiveIslandProtocol>([
  'XIAOMI_HYPER_ISLAND',
  'ANDROID_LIVE_UPDATES',
  'OPPO_FLUID_CLOUD',
  'VIVO_ATOMIC_ISLAND',
  'HONOR_MAGIC_CAPSULE',
  'HUAWEI_LIVE_VIEW',
  'SAMSUNG_NOW_BAR',
  'MEIZU_FLYME_LIVE',
  'STANDARD_ONGOING',
  'NOT_ANDROID',
])

const VALID_SUPPORT_TIERS = new Set<LiveIslandSupportTier>([
  'native_protocol',
  'android16_live_updates',
  'oem_best_effort',
  'standard_ongoing',
])

const VALID_SCENES = new Set<LiveIslandScene>([
  'chat',
  'agent',
  'local_model',
  'download',
  'realtime',
  'build',
  'test',
])

const yachiyoLiveIslandNative = registerPlugin<YachiyoLiveIslandPlugin>('YachiyoLiveIsland')

let cachedCapabilities: NativeLiveIslandCapabilities | undefined
let inflightCapabilities: Promise<NativeLiveIslandCapabilities> | undefined

export function isNativeAndroidLiveIslandSupported(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android'
}

function normalizeVendor(value: unknown): LiveIslandVendor {
  if (typeof value === 'string' && VALID_VENDORS.has(value as LiveIslandVendor)) {
    return value as LiveIslandVendor
  }
  return 'other'
}

function normalizeProtocol(value: unknown): LiveIslandProtocol {
  if (typeof value === 'string' && VALID_PROTOCOLS.has(value as LiveIslandProtocol)) {
    return value as LiveIslandProtocol
  }
  return 'NOT_ANDROID'
}

function normalizeSupportTier(
  value: unknown,
  protocol: LiveIslandProtocol,
  supportsAndroidLiveUpdates: boolean
): LiveIslandSupportTier {
  if (typeof value === 'string' && VALID_SUPPORT_TIERS.has(value as LiveIslandSupportTier)) {
    return value as LiveIslandSupportTier
  }
  if (protocol === 'XIAOMI_HYPER_ISLAND' || protocol === 'HUAWEI_LIVE_VIEW') return 'native_protocol'
  if (supportsAndroidLiveUpdates || protocol === 'ANDROID_LIVE_UPDATES') return 'android16_live_updates'
  if (protocol === 'VIVO_ATOMIC_ISLAND' || protocol === 'MEIZU_FLYME_LIVE') return 'native_protocol'
  if (protocol === 'OPPO_FLUID_CLOUD' || protocol === 'HONOR_MAGIC_CAPSULE' || protocol === 'SAMSUNG_NOW_BAR') {
    return 'oem_best_effort'
  }
  return 'standard_ongoing'
}

function normalizeScene(value: unknown): LiveIslandScene {
  if (typeof value === 'string' && VALID_SCENES.has(value as LiveIslandScene)) {
    return value as LiveIslandScene
  }
  return 'chat'
}

function normalizeTriStateBoolean(value: unknown): boolean | null {
  if (value === true) return true
  if (value === false) return false
  return null
}

function normalizeCapabilities(
  raw: Partial<NativeLiveIslandCapabilities> | null | undefined
): NativeLiveIslandCapabilities {
  if (!raw || typeof raw !== 'object') return NOT_ANDROID_LIVE_ISLAND_CAPABILITIES
  const protocol = normalizeProtocol(raw.protocol)
  if (protocol === 'NOT_ANDROID') return NOT_ANDROID_LIVE_ISLAND_CAPABILITIES

  const rawPerms = raw.permissions && typeof raw.permissions === 'object' ? raw.permissions : undefined
  const notificationsGranted =
    typeof raw.hasNotificationPermission === 'boolean'
      ? raw.hasNotificationPermission
      : rawPerms?.notificationsGranted !== false
  const focusNotificationGranted = normalizeTriStateBoolean(rawPerms?.focusNotificationGranted)
  const promotedOngoingGranted = normalizeTriStateBoolean(rawPerms?.promotedOngoingGranted)
  const supportsHyperIsland = raw.supportsHyperIsland === true || protocol === 'XIAOMI_HYPER_ISLAND'
  const apiLevel =
    typeof raw.apiLevel === 'number' && Number.isFinite(raw.apiLevel) ? Math.max(0, Math.trunc(raw.apiLevel)) : 0
  const supportsAndroidLiveUpdates = raw.supportsAndroidLiveUpdates === true || apiLevel >= 36
  const supportTier = normalizeSupportTier(raw.supportTier, protocol, supportsAndroidLiveUpdates)
  const canShowXiaomiFocus =
    typeof raw.canShowXiaomiFocus === 'boolean'
      ? raw.canShowXiaomiFocus
      : supportsHyperIsland && focusNotificationGranted === true
  const hasPromotedPermission =
    typeof raw.hasPromotedPermission === 'boolean'
      ? raw.hasPromotedPermission
      : (supportsAndroidLiveUpdates && promotedOngoingGranted === true) || canShowXiaomiFocus
  const supported =
    typeof raw.supported === 'boolean'
      ? raw.supported
      : supportTier === 'native_protocol' || supportTier === 'android16_live_updates'
  const supportsPromotedOngoing =
    typeof raw.supportsPromotedOngoing === 'boolean'
      ? raw.supportsPromotedOngoing
      : supportsAndroidLiveUpdates || canShowXiaomiFocus
  const label =
    typeof raw.protocolLabel === 'string' && raw.protocolLabel
      ? raw.protocolLabel
      : typeof raw.displayName === 'string'
        ? raw.displayName
        : ''
  const vendor = normalizeVendor(raw.vendor)
  const vendorName = typeof raw.vendorName === 'string' && raw.vendorName ? raw.vendorName : vendor
  const promotableVerified = typeof raw.promotableVerified === 'boolean' ? raw.promotableVerified : undefined
  const fallbackReason = typeof raw.fallbackReason === 'string' && raw.fallbackReason ? raw.fallbackReason : undefined

  return {
    supported,
    enabled: raw.enabled !== false,
    backgroundOnly: raw.backgroundOnly !== false,
    protocol,
    supportTier,
    vendorName,
    protocolLabel: label,
    romVersion: typeof raw.romVersion === 'string' ? raw.romVersion : '',
    apiLevel,
    hasNotificationPermission: notificationsGranted,
    hasPromotedPermission,
    canShowXiaomiFocus,
    requiresRomWhitelist: raw.requiresRomWhitelist === true,
    requiresAndroid16Upgrade: raw.requiresAndroid16Upgrade === true,
    ...(promotableVerified !== undefined ? { promotableVerified } : {}),
    ...(fallbackReason !== undefined ? { fallbackReason } : {}),
    vendor,
    displayName: label,
    supportsHyperIsland,
    supportsAndroidLiveUpdates,
    supportsPromotedOngoing,
    permissions: {
      notificationsGranted,
      focusNotificationGranted,
      promotedOngoingGranted,
    },
  }
}

export function clampLiveIslandShortText(raw: string | undefined, maxChars = MAX_LIVE_ISLAND_SHORT_TEXT_CHARS): string {
  const collapsed = (raw ?? '').replace(/\s+/g, ' ').trim()
  if (!collapsed) return ''
  const limit = Math.max(1, Math.trunc(maxChars))
  const codePoints = Array.from(collapsed)
  return codePoints.length <= limit ? collapsed : codePoints.slice(0, limit).join('')
}

function clampProgress(value: number | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.max(0, Math.min(100, Math.round(value)))
}

export function resetNativeLiveIslandCapabilitiesCache(): void {
  cachedCapabilities = undefined
  inflightCapabilities = undefined
}

export function getNativeLiveIslandCapabilities(options?: {
  refresh?: boolean
}): Promise<NativeLiveIslandCapabilities> {
  if (!isNativeAndroidLiveIslandSupported() || typeof yachiyoLiveIslandNative?.getCapabilities !== 'function') {
    return Promise.resolve(NOT_ANDROID_LIVE_ISLAND_CAPABILITIES)
  }
  if (!options?.refresh && cachedCapabilities) {
    return Promise.resolve(cachedCapabilities)
  }
  if (!options?.refresh && inflightCapabilities) {
    return inflightCapabilities
  }

  const request = yachiyoLiveIslandNative
    .getCapabilities()
    .then((result) => {
      const normalized = normalizeCapabilities(result)
      cachedCapabilities = normalized
      return normalized
    })
    .catch(() => NOT_ANDROID_LIVE_ISLAND_CAPABILITIES)
    .finally(() => {
      if (inflightCapabilities === request) inflightCapabilities = undefined
    })

  inflightCapabilities = request
  return request
}

export async function setNativeLiveIslandEnabled(enabled: boolean): Promise<NativeLiveIslandSetEnabledResult> {
  const normalized = Boolean(enabled)
  if (!isNativeAndroidLiveIslandSupported() || typeof yachiyoLiveIslandNative?.setEnabled !== 'function') {
    return { enabled: normalized }
  }
  try {
    const result = await yachiyoLiveIslandNative.setEnabled({ enabled: normalized })
    const finalEnabled = result?.enabled ?? normalized
    if (cachedCapabilities && cachedCapabilities.protocol !== 'NOT_ANDROID') {
      cachedCapabilities = { ...cachedCapabilities, enabled: finalEnabled }
    }
    return { enabled: finalEnabled }
  } catch {
    return { enabled: normalized }
  }
}

export async function setNativeLiveIslandBackgroundOnly(
  backgroundOnly: boolean
): Promise<NativeLiveIslandSetBackgroundOnlyResult> {
  const normalized = Boolean(backgroundOnly)
  if (!isNativeAndroidLiveIslandSupported() || typeof yachiyoLiveIslandNative?.setBackgroundOnly !== 'function') {
    return { backgroundOnly: normalized }
  }
  try {
    const result = await yachiyoLiveIslandNative.setBackgroundOnly({ backgroundOnly: normalized })
    const finalValue = result?.backgroundOnly ?? normalized
    if (cachedCapabilities && cachedCapabilities.protocol !== 'NOT_ANDROID') {
      cachedCapabilities = { ...cachedCapabilities, backgroundOnly: finalValue }
    }
    return { backgroundOnly: finalValue }
  } catch {
    return { backgroundOnly: normalized }
  }
}

export async function upsertNativeLiveIsland(
  options: NativeLiveIslandUpsertOptions
): Promise<NativeLiveIslandUpsertResult> {
  const id = (options.id ?? 'active').trim() || 'active'
  if (!isNativeAndroidLiveIslandSupported() || typeof yachiyoLiveIslandNative?.upsert !== 'function') {
    return { posted: false, id, notificationId: 0, protocol: 'NOT_ANDROID' }
  }

  const progress = options.indeterminate ? undefined : clampProgress(options.progress)
  const shortText = clampLiveIslandShortText(options.shortText)
  const title = options.title.replace(/\s+/g, ' ').trim().slice(0, 64) || 'Yachiyo Claw'
  const subtitle = options.subtitle ? options.subtitle.replace(/\s+/g, ' ').trim().slice(0, 120) : ''
  const sessionId = options.sessionId?.trim().slice(0, 96)

  const payload: NativeLiveIslandUpsertOptions = {
    id,
    scene: normalizeScene(options.scene),
    title,
    ...(subtitle ? { subtitle } : {}),
    ...(shortText ? { shortText } : {}),
    ...(progress !== undefined ? { progress } : {}),
    ...(options.indeterminate !== undefined ? { indeterminate: Boolean(options.indeterminate) } : {}),
    ...(options.accentColor ? { accentColor: options.accentColor.trim() } : {}),
    ...(options.ongoing !== undefined ? { ongoing: Boolean(options.ongoing) } : {}),
    ...(options.expandOnFirstShow !== undefined ? { expandOnFirstShow: Boolean(options.expandOnFirstShow) } : {}),
    ...(options.showChronometer !== undefined ? { showChronometer: Boolean(options.showChronometer) } : {}),
    ...(sessionId ? { sessionId } : {}),
  }

  try {
    const result = await yachiyoLiveIslandNative.upsert(payload)
    return {
      posted: result?.posted === true,
      id: typeof result?.id === 'string' && result.id ? result.id : id,
      notificationId:
        typeof result?.notificationId === 'number' && Number.isFinite(result.notificationId)
          ? Math.max(0, Math.trunc(result.notificationId))
          : 0,
      protocol: normalizeProtocol(result?.protocol),
    }
  } catch {
    return { posted: false, id, notificationId: 0, protocol: 'NOT_ANDROID' }
  }
}

export async function dismissNativeLiveIsland(options?: { id?: string }): Promise<NativeLiveIslandDismissResult> {
  if (!isNativeAndroidLiveIslandSupported() || typeof yachiyoLiveIslandNative?.dismiss !== 'function') {
    return { dismissed: false }
  }
  const trimmedId = options?.id?.trim()
  try {
    const result = await yachiyoLiveIslandNative.dismiss(trimmedId ? { id: trimmedId } : {})
    return { dismissed: result?.dismissed === true }
  } catch {
    return { dismissed: false }
  }
}

export async function sendNativeTestLiveIsland(): Promise<NativeLiveIslandTestResult> {
  if (!isNativeAndroidLiveIslandSupported() || typeof yachiyoLiveIslandNative?.sendTestIsland !== 'function') {
    return { started: false, id: 'live-island-test', protocol: 'NOT_ANDROID', durationMs: 0 }
  }
  try {
    const result = await yachiyoLiveIslandNative.sendTestIsland()
    return {
      started: result?.started === true,
      id: typeof result?.id === 'string' && result.id ? result.id : 'live-island-test',
      protocol: normalizeProtocol(result?.protocol),
      durationMs:
        typeof result?.durationMs === 'number' && Number.isFinite(result.durationMs)
          ? Math.max(0, Math.trunc(result.durationMs))
          : 8000,
    }
  } catch {
    return { started: false, id: 'live-island-test', protocol: 'NOT_ANDROID', durationMs: 0 }
  }
}

export async function openNativeLiveIslandPermissionSettings(): Promise<NativeLiveIslandOpenSettingsResult> {
  if (!isNativeAndroidLiveIslandSupported()) {
    return { opened: false, target: 'not_android' }
  }
  if (typeof yachiyoLiveIslandNative?.openPermissionSettings !== 'function') {
    return { opened: false, target: 'none' }
  }
  try {
    const result = await yachiyoLiveIslandNative.openPermissionSettings()
    return {
      opened: result?.opened === true,
      target: typeof result?.target === 'string' ? result.target : 'none',
    }
  } catch {
    return { opened: false, target: 'error' }
  }
}

export async function consumePendingLiveIslandTapTarget(): Promise<LiveIslandTapTarget | null> {
  if (!isNativeAndroidLiveIslandSupported() || typeof yachiyoLiveIslandNative?.consumePendingTapTarget !== 'function') {
    return null
  }
  try {
    const raw = await yachiyoLiveIslandNative.consumePendingTapTarget()
    const id = typeof raw?.id === 'string' ? raw.id.trim() : ''
    const scene = typeof raw?.scene === 'string' ? raw.scene.trim() : ''
    const sessionId = typeof raw?.sessionId === 'string' ? raw.sessionId.trim() : ''
    if (!id && !sessionId) return null
    return { id, scene, sessionId }
  } catch {
    return null
  }
}

export async function addLiveIslandTapListener(
  listener: (target: LiveIslandTapTarget) => void
): Promise<{ remove: () => Promise<void> }> {
  if (!isNativeAndroidLiveIslandSupported() || typeof yachiyoLiveIslandNative?.addListener !== 'function') {
    return { remove: async () => undefined }
  }
  try {
    return await yachiyoLiveIslandNative.addListener('islandTapped', (raw) => {
      const id = typeof raw?.id === 'string' ? raw.id.trim() : ''
      const scene = typeof raw?.scene === 'string' ? raw.scene.trim() : ''
      const sessionId = typeof raw?.sessionId === 'string' ? raw.sessionId.trim() : ''
      if (id || sessionId) {
        listener({ id, scene, sessionId })
      }
    })
  } catch {
    return { remove: async () => undefined }
  }
}
