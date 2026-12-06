import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clampLiveIslandShortText,
  consumePendingLiveIslandTapTarget,
  dismissNativeLiveIsland,
  getNativeLiveIslandCapabilities,
  NOT_ANDROID_LIVE_ISLAND_CAPABILITIES,
  openNativeLiveIslandPermissionSettings,
  resetNativeLiveIslandCapabilitiesCache,
  sendNativeTestLiveIsland,
  setNativeLiveIslandBackgroundOnly,
  setNativeLiveIslandEnabled,
  upsertNativeLiveIsland,
} from './yachiyo_live_island'

const bridgeState = vi.hoisted(() => ({
  platform: 'android',
  native: true,
  plugin: {
    getCapabilities: vi.fn(),
    setEnabled: vi.fn(),
    setBackgroundOnly: vi.fn(),
    upsert: vi.fn(),
    dismiss: vi.fn(),
    sendTestIsland: vi.fn(),
    openPermissionSettings: vi.fn(),
    consumePendingTapTarget: vi.fn(),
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

describe('YachiyoLiveIsland native bridge', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetNativeLiveIslandCapabilitiesCache()
    bridgeState.platform = 'android'
    bridgeState.native = true
    bridgeState.plugin.getCapabilities.mockResolvedValue({
      supported: true,
      enabled: true,
      backgroundOnly: true,
      protocol: 'XIAOMI_HYPER_ISLAND',
      supportTier: 'native_protocol',
      vendorName: 'Xiaomi / Redmi / POCO',
      protocolLabel: '小米澎湃超级岛',
      romVersion: 'OS2.0.105.0',
      apiLevel: 35,
      hasNotificationPermission: true,
      hasPromotedPermission: true,
      canShowXiaomiFocus: true,
      requiresRomWhitelist: false,
      requiresAndroid16Upgrade: false,
      vendor: 'xiaomi',
      displayName: '小米澎湃超级岛',
      supportsHyperIsland: true,
      supportsAndroidLiveUpdates: false,
      supportsPromotedOngoing: true,
      permissions: {
        notificationsGranted: true,
        focusNotificationGranted: true,
        promotedOngoingGranted: null,
      },
    })
    bridgeState.plugin.setEnabled.mockResolvedValue({ enabled: true })
    bridgeState.plugin.setBackgroundOnly.mockResolvedValue({ backgroundOnly: false })
    bridgeState.plugin.upsert.mockResolvedValue({
      posted: true,
      id: 'chat-1',
      notificationId: 52123,
      protocol: 'XIAOMI_HYPER_ISLAND',
    })
    bridgeState.plugin.dismiss.mockResolvedValue({ dismissed: true })
    bridgeState.plugin.sendTestIsland.mockResolvedValue({
      started: true,
      id: 'live-island-test',
      protocol: 'XIAOMI_HYPER_ISLAND',
      durationMs: 8000,
    })
    bridgeState.plugin.openPermissionSettings.mockResolvedValue({
      opened: true,
      target: 'xiaomi_channel_notifications',
    })
    bridgeState.plugin.consumePendingTapTarget.mockResolvedValue({
      id: 'chat:sess-42',
      scene: 'chat',
      sessionId: 'sess-42',
    })
  })

  it('probes and caches honest multi-brand capabilities until explicitly refreshed', async () => {
    const first = await getNativeLiveIslandCapabilities()
    const second = await getNativeLiveIslandCapabilities()

    expect(first).toEqual({
      supported: true,
      enabled: true,
      backgroundOnly: true,
      protocol: 'XIAOMI_HYPER_ISLAND',
      supportTier: 'native_protocol',
      vendorName: 'Xiaomi / Redmi / POCO',
      protocolLabel: '小米澎湃超级岛',
      romVersion: 'OS2.0.105.0',
      apiLevel: 35,
      hasNotificationPermission: true,
      hasPromotedPermission: true,
      canShowXiaomiFocus: true,
      requiresRomWhitelist: false,
      requiresAndroid16Upgrade: false,
      vendor: 'xiaomi',
      displayName: '小米澎湃超级岛',
      supportsHyperIsland: true,
      supportsAndroidLiveUpdates: false,
      supportsPromotedOngoing: true,
      permissions: {
        notificationsGranted: true,
        focusNotificationGranted: true,
        promotedOngoingGranted: null,
      },
    })
    expect(second).toEqual(first)
    expect(bridgeState.plugin.getCapabilities).toHaveBeenCalledTimes(1)

    await getNativeLiveIslandCapabilities({ refresh: true })
    expect(bridgeState.plugin.getCapabilities).toHaveBeenCalledTimes(2)
  })

  it('degrades safely outside native Android without touching the Capacitor plugin', async () => {
    bridgeState.native = false
    bridgeState.platform = 'web'

    await expect(getNativeLiveIslandCapabilities()).resolves.toEqual(NOT_ANDROID_LIVE_ISLAND_CAPABILITIES)
    await expect(setNativeLiveIslandEnabled(false)).resolves.toEqual({ enabled: false })
    await expect(setNativeLiveIslandBackgroundOnly(false)).resolves.toEqual({ backgroundOnly: false })
    await expect(upsertNativeLiveIsland({ id: 'chat-1', scene: 'chat', title: 'Generating' })).resolves.toEqual({
      posted: false,
      id: 'chat-1',
      notificationId: 0,
      protocol: 'NOT_ANDROID',
    })
    await expect(dismissNativeLiveIsland({ id: 'chat-1' })).resolves.toEqual({ dismissed: false })
    await expect(sendNativeTestLiveIsland()).resolves.toEqual({
      started: false,
      id: 'live-island-test',
      protocol: 'NOT_ANDROID',
      durationMs: 0,
    })
    await expect(openNativeLiveIslandPermissionSettings()).resolves.toEqual({
      opened: false,
      target: 'not_android',
    })
    await expect(consumePendingLiveIslandTapTarget()).resolves.toBeNull()

    expect(bridgeState.plugin.getCapabilities).not.toHaveBeenCalled()
    expect(bridgeState.plugin.upsert).not.toHaveBeenCalled()
    expect(bridgeState.plugin.dismiss).not.toHaveBeenCalled()
  })

  it('clamps shortText to 7 code points, clamps progress, and forwards sessionId', async () => {
    expect(clampLiveIslandShortText('🚀'.repeat(9))).toBe('🚀'.repeat(7))
    expect(clampLiveIslandShortText('  正在生成回复内容  ')).toBe('正在生成回复内')

    await upsertNativeLiveIsland({
      id: 'chat:sess-7',
      scene: 'chat',
      title: '  Yachiyo   回复中  ',
      subtitle: 'Gemma 4 E4B\n48 tok/s',
      shortText: '1234567890',
      progress: 145.6,
      ongoing: true,
      sessionId: 'sess-7',
    })

    expect(bridgeState.plugin.upsert).toHaveBeenCalledWith({
      id: 'chat:sess-7',
      scene: 'chat',
      title: 'Yachiyo 回复中',
      subtitle: 'Gemma 4 E4B 48 tok/s',
      shortText: '1234567',
      progress: 100,
      ongoing: true,
      sessionId: 'sess-7',
    })
  })

  it('updates cached enabled/backgroundOnly flags, reads tap targets, and survives rejections', async () => {
    await getNativeLiveIslandCapabilities()
    bridgeState.plugin.setEnabled.mockResolvedValueOnce({ enabled: false })
    bridgeState.plugin.setBackgroundOnly.mockResolvedValueOnce({ backgroundOnly: false })

    await expect(setNativeLiveIslandEnabled(false)).resolves.toEqual({ enabled: false })
    await expect(setNativeLiveIslandBackgroundOnly(false)).resolves.toEqual({ backgroundOnly: false })
    const cached = await getNativeLiveIslandCapabilities()
    expect(cached.enabled).toBe(false)
    expect(cached.backgroundOnly).toBe(false)

    await expect(consumePendingLiveIslandTapTarget()).resolves.toEqual({
      id: 'chat:sess-42',
      scene: 'chat',
      sessionId: 'sess-42',
    })

    resetNativeLiveIslandCapabilitiesCache()
    bridgeState.plugin.getCapabilities.mockRejectedValueOnce(new Error('UNIMPLEMENTED'))
    bridgeState.plugin.upsert.mockRejectedValueOnce(new Error('UNIMPLEMENTED'))
    bridgeState.plugin.dismiss.mockRejectedValueOnce(new Error('UNIMPLEMENTED'))
    bridgeState.plugin.sendTestIsland.mockRejectedValueOnce(new Error('UNIMPLEMENTED'))
    bridgeState.plugin.openPermissionSettings.mockRejectedValueOnce(new Error('UNIMPLEMENTED'))

    await expect(getNativeLiveIslandCapabilities()).resolves.toEqual(NOT_ANDROID_LIVE_ISLAND_CAPABILITIES)
    await expect(upsertNativeLiveIsland({ scene: 'agent', title: 'Running' })).resolves.toEqual({
      posted: false,
      id: 'active',
      notificationId: 0,
      protocol: 'NOT_ANDROID',
    })
    await expect(dismissNativeLiveIsland()).resolves.toEqual({ dismissed: false })
    await expect(sendNativeTestLiveIsland()).resolves.toEqual({
      started: false,
      id: 'live-island-test',
      protocol: 'NOT_ANDROID',
      durationMs: 0,
    })
    await expect(openNativeLiveIslandPermissionSettings()).resolves.toEqual({
      opened: false,
      target: 'error',
    })
  })
})
