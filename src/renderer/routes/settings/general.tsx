import { SettingsPage, SettingsSection } from '@/components/settings/SettingsPage'
import { useSettingsConfirmation } from '@/components/settings/useSettingsConfirmation'
import { Capacitor } from '@capacitor/core'
import { Alert, Badge, Button, Checkbox, FileButton, Flex, Group, Radio, Stack, Switch, Text, TextInput } from '@mantine/core'
import type { Language, ProviderInfo, Settings } from '@shared/types'
import { type AutoDownloadUpdateMode, DEFAULT_AUTO_DOWNLOAD_UPDATE } from '@shared/types/settings'
import { IconChevronDown, IconInfoCircle } from '@tabler/icons-react'
import { createFileRoute } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AdaptiveSelect } from '@/components/AdaptiveSelect'
import { languageNameMap, languages } from '@/i18n/locales'
import { triggerHaptic } from '@/mobile/haptics'
import platform from '@/platform'
import { router } from '@/router'
import {
  flushAndroidDiagnostics,
  usesAndroidDiagnostics,
  yachiyoDiagnosticsNative,
} from '@/platform/native/yachiyo_diagnostics'
import {
  getNativeLiquidGlassCapabilities,
  type NativeLiquidGlassCapabilities,
} from '@/platform/native/yachiyo_liquid_glass'
import {
  getNativeLiveIslandCapabilities,
  type LiveIslandCapabilities,
  type LiveIslandProtocol,
  type LiveIslandSupportTier,
  openNativeLiveIslandPermissionSettings,
  sendNativeTestLiveIsland,
} from '@/platform/native/yachiyo_live_island'
import {
  getLiveIslandBackgroundOnly,
  isLiveIslandEnabled,
  setLiveIslandBackgroundOnly,
  setLiveIslandEnabled,
} from '@/mobile/live-island-controller'
import { getRustCoreStatus, type RustCoreStatus } from '@/platform/native/yachiyo_rust_core'
import storage, { StorageKey } from '@/storage'
import { getMetaStorage, recoverSessionList } from '@/stores/chatStore'
import { useSettingsStore } from '@/stores/settingsStore'
import {
  checkForUpdates,
  reopenUpdateDialog,
  requestInstallUpdate,
  useUpdateStore,
} from '@/stores/updateStore'

function formatLocalDate(date: Date, withTime = false): string {
  const base = `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`
  return withTime ? `${base}_${date.getHours()}-${date.getMinutes()}` : base
}

export const Route = createFileRoute('/settings/general')({
  component: RouteComponent,
})

function RouteComponent() {
  const { t } = useTranslation()
  const { setSettings, ...settings } = useSettingsStore((state) => state)
  return (
    <SettingsPage title={t('General Settings')} description={t('语言、启动与数据备份')}>
      <SettingsSection title={t('Display Settings')}>
        <AdaptiveSelect
          label={t('Language')}
          value={settings.language}
          data={languages.map((language) => ({ value: language, label: languageNameMap[language] }))}
          onChange={(value) => value && setSettings({ language: value as Language })}
        />
        <Radio.Group
          label={t('Startup Page')}
          value={settings.startupPage}
          onChange={(value) => setSettings({ startupPage: value as 'home' | 'session' })}
        >
          <Flex gap="md" wrap="wrap" mt="xs">
            <Radio label={t('Home Page')} value="home" />
            <Radio label={t('Last Session')} value="session" />
          </Flex>
        </Radio.Group>
      </SettingsSection>
      <LiveIslandSettingsSection />
      <SoftwareUpdateSettingsSection />
      {platform.type !== 'mobile' && (
        <SettingsSection title={t('Network Proxy')}>
          <TextInput
            aria-label={String(t('Network Proxy'))}
            placeholder="socks5://127.0.0.1:6153"
            value={settings.proxy}
            onChange={(event) => setSettings({ proxy: event.currentTarget.value })}
          />
        </SettingsSection>
      )}
      <BackupRestoreRecoverySection />
      <ExportLogsSection />
    </SettingsPage>
  )
}

const SoftwareUpdateSettingsSection = () => {
  const { t } = useTranslation()
  const autoUpdate = useSettingsStore((state) => state.autoUpdate)
  const autoDownloadUpdate = useSettingsStore((state) => state.autoDownloadUpdate ?? DEFAULT_AUTO_DOWNLOAD_UPDATE)
  const setSettings = useSettingsStore((state) => state.setSettings)
  const updateStatus = useUpdateStore((state) => state.status)
  const updateVersion = useUpdateStore((state) => state.version)
  const updateProgress = useUpdateStore((state) => state.progress)

  const handlePrimaryUpdateAction = () => {
    triggerHaptic('selection')
    if (updateStatus === 'downloaded') {
      void requestInstallUpdate()
      return
    }
    if (
      updateStatus === 'available' ||
      updateStatus === 'downloading' ||
      updateStatus === 'permission-required'
    ) {
      reopenUpdateDialog()
      return
    }
    if (platform.type === 'mobile') {
      void checkForUpdates({ manual: true })
      return
    }
    void router.navigate({ to: '/about' })
  }

  const primaryActionLabel =
    updateStatus === 'downloaded'
      ? t('立即安装')
      : updateStatus === 'downloading'
        ? t('正在下载 {{progress}}%', { progress: Math.max(0, Math.min(100, Math.round(updateProgress))) })
        : updateStatus === 'available'
          ? updateVersion
            ? t('发现新版本 v{{version}}', { version: updateVersion })
            : t('查看软件更新')
          : updateStatus === 'permission-required'
            ? t('前往授权')
            : t('检查软件更新')

  return (
    <SettingsSection
      title={t('软件更新与自动更新')}
      description={t('控制自动检查与自动下载策略，也可随时手动检查新版本。')}
    >
      <div className="settings-switch-list" data-testid="general-update-settings">
        <Switch
          label={t('启动时自动检查更新')}
          description={t('应用启动后在后台静默检查官方新版本。')}
          checked={autoUpdate}
          onChange={(event) => {
            triggerHaptic('selection')
            setSettings({ autoUpdate: event.currentTarget.checked })
          }}
        />
      </div>
      <AdaptiveSelect
        label={t('自动下载更新包')}
        value={autoDownloadUpdate}
        data={[
          { value: 'off', label: String(t('关闭（仅提醒）')) },
          { value: 'wifi', label: String(t('仅 Wi-Fi 自动下载（推荐）')) },
          { value: 'always', label: String(t('始终自动下载')) },
        ]}
        onChange={(value) => {
          if (value === 'wifi' || value === 'off' || value === 'always') {
            triggerHaptic('selection')
            setSettings({ autoDownloadUpdate: value as AutoDownloadUpdateMode })
          }
        }}
      />
      <div className="settings-actions">
        <Button
          variant={updateStatus === 'downloaded' || updateStatus === 'available' ? 'filled' : 'light'}
          onClick={handlePrimaryUpdateAction}
        >
          {primaryActionLabel}
        </Button>
        <Button variant="default" onClick={() => void router.navigate({ to: '/about' })}>
          {t('软件更新与关于')}
        </Button>
      </div>
    </SettingsSection>
  )
}

const LIVE_ISLAND_PROTOCOL_LABEL_KEYS: Record<Exclude<LiveIslandProtocol, 'NOT_ANDROID'>, string> = {
  XIAOMI_HYPER_ISLAND: '小米澎湃超级岛',
  OPPO_FLUID_CLOUD: 'ColorOS 流体云',
  VIVO_ATOMIC_ISLAND: 'OriginOS 原子岛',
  HONOR_MAGIC_CAPSULE: 'MagicOS 灵动胶囊',
  HUAWEI_LIVE_VIEW: 'HarmonyOS 实况窗',
  SAMSUNG_NOW_BAR: 'One UI Now Bar',
  MEIZU_FLYME_LIVE: 'Flyme 实况通知',
  ANDROID_LIVE_UPDATES: 'Android 16 Live Updates',
  STANDARD_ONGOING: '标准实时通知',
}

const LIVE_ISLAND_TIER_LABEL_KEYS: Record<LiveIslandSupportTier, string> = {
  native_protocol: '原生协议适配',
  android16_live_updates: 'Android 16 通用实时更新',
  oem_best_effort: '厂商最佳适配',
  standard_ongoing: '标准常驻通知',
}

function resolveLiveIslandBrandHint(
  caps: LiveIslandCapabilities,
  t: (key: string, options?: Record<string, unknown>) => unknown
): string {
  if (caps.supportTier === 'android16_live_updates') {
    return String(t('已通过 Android 16 通用实时更新通道发布，系统支持时会自动提升为状态栏与锁屏实时胶囊。'))
  }
  switch (caps.protocol) {
    case 'XIAOMI_HYPER_ISLAND':
      return String(
        t(
          '小米澎湃 OS 2/3 支持焦点通知超级岛协议；若为侧载安装，系统白名单限制下可能无法开启“焦点通知”开关并回退为普通通知。'
        )
      )
    case 'VIVO_ATOMIC_ISLAND':
      return String(
        t(
          'vivo / iQOO OriginOS 已注入原子岛协议；若系统白名单未放行侧载应用，将回退为进度通知，升级至 OriginOS 6（Android 16）可获原生通用支持。'
        )
      )
    case 'HUAWEI_LIVE_VIEW':
      return String(
        t('华为 HarmonyOS / EMUI 已注入实况窗协议；侧载 APK 若受系统签名白名单限制，将自动回退为标准进度通知。')
      )
    case 'MEIZU_FLYME_LIVE':
      return String(
        t('魅族 Flyme 已注入实况胶囊协议（支持创建、更新与结束状态）；若受系统白名单限制将回退为标准通知。')
      )
    case 'OPPO_FLUID_CLOUD':
      return String(
        t(
          'OPPO / 一加 / 真我 ColorOS 在 Android 15 及以下不开放第三方流体云白名单，当前以增强进度通知展示；升级至 ColorOS 16（Android 16）后自动支持原生胶囊。'
        )
      )
    case 'HONOR_MAGIC_CAPSULE':
      return String(
        t(
          '荣耀 MagicOS 在 Android 15 及以下需合作白名单方可上岛，当前以增强进度通知展示；升级至 MagicOS 10（Android 16）后自动支持原生胶囊。'
        )
      )
    case 'SAMSUNG_NOW_BAR':
      return String(
        t(
          '三星 One UI 7 及以下未开放第三方 Now Bar 接口，当前以增强进度通知展示；升级至 One UI 8（Android 16）后自动映射原生实时胶囊。'
        )
      )
    case 'ANDROID_LIVE_UPDATES':
      return String(t('已通过 Android 16 通用实时更新通道发布，系统支持时会自动提升为状态栏与锁屏实时胶囊。'))
    default:
      if (caps.requiresAndroid16Upgrade && caps.apiLevel > 0) {
        return String(
          t(
            '当前系统版本（Android {{api}}）未开放第三方实时胶囊接口，已以高优先级进度通知展示；升级至 Android 16 后将自动启用通用实时更新。',
            { api: caps.apiLevel }
          )
        )
      }
      if (caps.requiresRomWhitelist) {
        return String(
          t(
            '已发送系统原生实时胶囊协议；非官方应用商店侧载安装时，系统白名单可能限制胶囊展开并自动回退为标准通知。'
          )
        )
      }
      return String(t('当前设备使用标准常驻进度通知展示后台任务状态。'))
  }
}

const LiveIslandSettingsSection = () => {
  const { t } = useTranslation()
  const isAndroidNative = Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android'
  const [enabled, setEnabled] = useState<boolean>(() => isLiveIslandEnabled())
  const [backgroundOnly, setBackgroundOnly] = useState<boolean>(() => getLiveIslandBackgroundOnly())
  const [caps, setCaps] = useState<LiveIslandCapabilities | null>(null)
  const [testing, setTesting] = useState(false)
  const [testNotice, setTestNotice] = useState<'sent' | 'failed' | null>(null)
  const mutationVersionRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (!isAndroidNative) return
    let active = true
    const refresh = (force: boolean) => {
      const requestVersion = mutationVersionRef.current
      void getNativeLiveIslandCapabilities({ refresh: force })
        .then((result) => {
          if (!active || result.protocol === 'NOT_ANDROID') return
          setCaps(result)
          if (requestVersion === mutationVersionRef.current) {
            setEnabled(Boolean(result.enabled))
            setBackgroundOnly(Boolean(result.backgroundOnly))
          }
        })
        .catch(() => undefined)
    }
    refresh(false)
    const onResume = () => {
      if (document.visibilityState === 'visible') refresh(true)
    }
    const onFocus = () => refresh(true)
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onResume)
    return () => {
      active = false
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onResume)
    }
  }, [isAndroidNative])

  if (!isAndroidNative) return null

  const protocolKey =
    caps && caps.protocol !== 'NOT_ANDROID'
      ? LIVE_ISLAND_PROTOCOL_LABEL_KEYS[caps.protocol]
      : '标准实时通知'
  const tierKey = caps ? LIVE_ISLAND_TIER_LABEL_KEYS[caps.supportTier] : '标准常驻通知'
  const isPromotedTier =
    caps?.supportTier === 'native_protocol' || caps?.supportTier === 'android16_live_updates'
  const notificationsBlocked = caps !== null && !caps.hasNotificationPermission
  const xiaomiFocusBlocked =
    caps?.protocol === 'XIAOMI_HYPER_ISLAND' &&
    !caps.canShowXiaomiFocus &&
    caps.permissions.focusNotificationGranted === false
  const promotedBlocked =
    caps?.supportTier === 'android16_live_updates' && !caps.hasPromotedPermission
  const permissionBlocked = notificationsBlocked || xiaomiFocusBlocked || promotedBlocked
  const permissionGranted =
    Boolean(caps?.hasNotificationPermission) &&
    (caps?.promotableVerified === true || caps?.canShowXiaomiFocus === true || caps?.hasPromotedPermission === true)
  const brandHint = caps && caps.protocol !== 'NOT_ANDROID' ? resolveLiveIslandBrandHint(caps, t) : null

  const summaryTone: 'positive' | 'warning' | 'neutral' = !enabled
    ? 'neutral'
    : permissionBlocked
      ? 'warning'
      : permissionGranted
        ? 'positive'
        : 'neutral'
  const summaryText = !enabled
    ? t('已关闭状态栏与锁屏实时活动展示。')
    : notificationsBlocked
      ? t('系统通知权限未开启，实时活动胶囊无法显示。')
      : xiaomiFocusBlocked
        ? t('小米焦点通知（超级岛）权限未开启，请在系统通知设置中允许焦点通知。')
        : promotedBlocked
          ? t('Android 16 实时更新权限未开启，请在系统设置中允许发布实时活动。')
          : caps && caps.protocol !== 'NOT_ANDROID'
            ? `${t(protocolKey)} · ${permissionGranted ? t('已授权') : t(tierKey)}`
            : t('已启用，将在后台自动展示实时进度。')

  const handleToggle = (nextChecked: boolean) => {
    mutationVersionRef.current += 1
    const version = mutationVersionRef.current
    setEnabled(nextChecked)
    void setLiveIslandEnabled(nextChecked).then((finalEnabled) => {
      if (version === mutationVersionRef.current) {
        setEnabled(finalEnabled)
      }
    })
  }

  const handleBackgroundOnlyToggle = (nextChecked: boolean) => {
    mutationVersionRef.current += 1
    const version = mutationVersionRef.current
    setBackgroundOnly(nextChecked)
    void setLiveIslandBackgroundOnly(nextChecked).then((finalValue) => {
      if (version === mutationVersionRef.current) {
        setBackgroundOnly(finalValue)
      }
    })
  }

  const handleSendTest = async () => {
    if (testing) return
    setTesting(true)
    setTestNotice(null)
    try {
      const result = await sendNativeTestLiveIsland()
      if (mountedRef.current) setTestNotice(result.started ? 'sent' : 'failed')
    } catch {
      if (mountedRef.current) setTestNotice('failed')
    } finally {
      if (mountedRef.current) setTesting(false)
    }
  }

  const handleOpenPermissionSettings = () => {
    void openNativeLiveIslandPermissionSettings()
  }

  return (
    <SettingsSection
      title={t('灵动岛 / 超级岛实时活动')}
      description={t('在状态栏胶囊与锁屏实时展示 AI 生成、本地模型与下载进度。')}
    >
      <div className="settings-switch-list" data-testid="live-island-settings">
        <Switch
          label={t('启用实时活动胶囊')}
          checked={enabled}
          onChange={(event) => handleToggle(event.currentTarget.checked)}
        />
        <Switch
          label={t('仅后台显示（推荐）')}
          description={t('仅在切出应用后显示聊天生成胶囊，避免前台对话时通知栏刷屏。')}
          checked={backgroundOnly}
          disabled={!enabled}
          onChange={(event) => handleBackgroundOnlyToggle(event.currentTarget.checked)}
        />
      </div>

      <div className="settings-live-island-summary" data-testid="live-island-status-summary">
        <div className="settings-live-island-summary-copy">
          <span className="settings-live-island-summary-dot" data-tone={summaryTone} aria-hidden="true" />
          <span>{summaryText}</span>
        </div>
        {enabled && permissionBlocked && (
          <Button variant="light" size="xs" color="chatbox-brand" onClick={handleOpenPermissionSettings}>
            {notificationsBlocked
              ? t('前往系统通知设置')
              : xiaomiFocusBlocked
                ? t('开启超级岛权限')
                : t('开启实时活动权限')}
          </Button>
        )}
      </div>

      <details className="settings-inline-disclosure" data-testid="live-island-diagnostics-disclosure">
        <summary>
          <span>{t('协议详情与测试')}</span>
          <IconChevronDown size={16} className="settings-inline-disclosure-chevron" aria-hidden="true" />
        </summary>
        <div className="settings-inline-disclosure-body">
          {caps && caps.protocol !== 'NOT_ANDROID' && (
            <Stack gap="xs">
              <Group gap="xs" wrap="wrap">
                <Badge variant="light" color={isPromotedTier ? 'chatbox-brand' : 'gray'} size="sm">
                  {t(protocolKey)}
                </Badge>
                <Badge
                  variant="light"
                  color={
                    caps.supportTier === 'android16_live_updates'
                      ? 'chatbox-brand'
                      : caps.supportTier === 'native_protocol'
                        ? 'chatbox-success'
                        : 'gray'
                  }
                  size="sm"
                >
                  {t(tierKey)}
                </Badge>
                {caps.apiLevel > 0 && (
                  <Badge variant="outline" color="gray" size="sm">
                    {caps.romVersion ? `${caps.romVersion} · Android API ${caps.apiLevel}` : `Android API ${caps.apiLevel}`}
                  </Badge>
                )}
                {permissionGranted && (
                  <Badge variant="light" color="chatbox-success" size="sm">
                    {t('已授权')}
                  </Badge>
                )}
              </Group>
              {brandHint && (
                <Text size="xs" c="chatbox-tertiary">
                  {brandHint}
                </Text>
              )}
              {caps.promotableVerified && (
                <Text size="xs" c="chatbox-success">
                  {t('当前通道已通过系统实时胶囊资格校验。')}
                </Text>
              )}
            </Stack>
          )}

          <div className="settings-actions">
            <Button
              variant="light"
              size="sm"
              color="chatbox-brand"
              onClick={() => void handleSendTest()}
              loading={testing}
              disabled={testing || !enabled}
            >
              {t('发送测试岛')}
            </Button>
            <Button variant="default" size="sm" onClick={handleOpenPermissionSettings}>
              {t('通知权限设置')}
            </Button>
            {testNotice === 'sent' && (
              <Text size="sm" c="chatbox-success" role="status">
                {t('已发送 8 秒测试胶囊，请查看顶部状态栏或锁屏。')}
              </Text>
            )}
            {testNotice === 'failed' && (
              <Text size="sm" c="chatbox-tertiary" role="status">
                {t('测试通知未发送，请检查系统通知权限。')}
              </Text>
            )}
          </div>
        </div>
      </details>
    </SettingsSection>
  )
}

const MAX_BACKUP_IMPORT_BYTES = 50 * 1024 * 1024
const FORBIDDEN_IMPORT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const ALLOWED_IMPORT_STORAGE_KEYS = new Set<string>([
  StorageKey.Settings,
  StorageKey.MyCopilots,
  StorageKey.ChatSessions,
  StorageKey.ChatSessionSettings,
  StorageKey.PictureSessionSettings,
])

function isAllowedImportStorageKey(key: string): boolean {
  if (!key || FORBIDDEN_IMPORT_KEYS.has(key) || key.startsWith('__')) return false
  if (ALLOWED_IMPORT_STORAGE_KEYS.has(key)) return true
  return key.startsWith('session:') && key.length > 'session:'.length && key.length <= 256
}

function sanitizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeJsonValue)
  if (value && typeof value === 'object') {
    const clean: Record<string, unknown> = Object.create(null)
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_IMPORT_KEYS.has(k)) continue
      clean[k] = sanitizeJsonValue(v)
    }
    return clean
  }
  return value
}

const BackupRestoreRecoverySection = () => {
  const { t } = useTranslation()
  const { confirm, confirmation } = useSettingsConfirmation()
  const importResetRef = useRef<() => void>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const [importTips, setImportTips] = useState('')
  const [exportError, setExportError] = useState('')
  const [exportSuccess, setExportSuccess] = useState(false)
  const [isExporting, setIsExporting] = useState(false)
  const [isImporting, setIsImporting] = useState(false)
  const [isRecovering, setIsRecovering] = useState(false)
  const [recoveryResult, setRecoveryResult] = useState<{
    success: boolean
    recovered?: number
    failed?: number
    error?: string
  } | null>(null)
  const [exportItems, setExportItems] = useState<ExportDataItem[]>([
    ExportDataItem.Setting,
    ExportDataItem.Conversations,
    ExportDataItem.Copilot,
  ])

  const isLoading = isExporting || isImporting

  const handleRecover = async () => {
    setIsRecovering(true)
    setRecoveryResult(null)
    try {
      const result = await recoverSessionList()
      setRecoveryResult({ success: true, recovered: result.recovered, failed: result.failed })
    } catch (error) {
      console.error('Failed to recover session list:', error)
      setRecoveryResult({ success: false, error: String(error) })
    } finally {
      setIsRecovering(false)
    }
  }

  const hasPartialFailure = recoveryResult?.success && recoveryResult.failed && recoveryResult.failed > 0

  const onExport = async () => {
    if (isLoading || exportItems.length === 0) return

    setIsExporting(true)
    setExportError('')
    setExportSuccess(false)
    try {
      const date = new Date()
      const dateStr = formatLocalDate(date)

      const streamingDataGenerator = async function* () {
        yield '{'

        let isFirstItem = true

        // 导出metadata
        if (!isFirstItem) yield ','
        yield `"__exported_items":${JSON.stringify(exportItems)}`
        isFirstItem = false

        if (!isFirstItem) yield ','
        yield `"__exported_at":"${date.toISOString()}"`

        // 获取所有存储的keys
        try {
          const allKeys = await storage.getAllKeys()

          for (const key of allKeys) {
            let shouldExport = false

            // 判断是否需要导出这个key
            if (key === StorageKey.Settings && exportItems.includes(ExportDataItem.Setting)) {
              shouldExport = true
            } else if (key.startsWith('session:') && exportItems.includes(ExportDataItem.Conversations)) {
              shouldExport = true
            } else if (key === StorageKey.MyCopilots && exportItems.includes(ExportDataItem.Copilot)) {
              shouldExport = true
            } else if (key === StorageKey.ChatSessionsList) {
              // Skip: session meta is now exported from DB below
              shouldExport = false
            } else if (key === StorageKey.ChatSessionSettings && exportItems.includes(ExportDataItem.Conversations)) {
              shouldExport = true
            } else if (
              key === StorageKey.PictureSessionSettings &&
              exportItems.includes(ExportDataItem.Conversations)
            ) {
              shouldExport = true
            } else if (key === StorageKey.ConfigVersion) {
              shouldExport = true
            }

            // 跳过不需要导出的key
            if (key === StorageKey.Configs) {
              shouldExport = false // 不导出 uuid
            }

            if (shouldExport) {
              try {
                const value = await storage.getItem(key, null)
                if (value !== null) {
                  // 对settings进行特殊处理，清理敏感数据
                  if (key === StorageKey.Settings) {
                    const cleanedSettings = { ...(value as Settings) }
                    cleanedSettings.licenseDetail = undefined
                    cleanedSettings.licenseInstances = undefined

                    if (!exportItems.includes(ExportDataItem.Key)) {
                      delete cleanedSettings.licenseKey
                      if (cleanedSettings.providers) {
                        cleanedSettings.providers = Object.fromEntries(
                          Object.entries(cleanedSettings.providers).map(([providerKey, provider]) => {
                            const cleanedProvider = { ...(provider as ProviderInfo) }
                            delete cleanedProvider.apiKey
                            delete cleanedProvider.accessKey
                            delete cleanedProvider.secretKey
                            delete cleanedProvider.sessionToken
                            return [providerKey, cleanedProvider]
                          })
                        ) as unknown as { [key: string]: ProviderInfo }
                      }
                    }

                    yield ','
                    yield `"${key}":${JSON.stringify(cleanedSettings)}`
                  } else {
                    yield ','
                    yield `"${key}":${JSON.stringify(value)}`
                  }
                }
              } catch (error) {
                console.warn(`Failed to export key ${key}:`, error)
              }
            }
          }
        } catch (error) {
          console.error('Failed to get storage keys:', error)
        }

        // Export session meta from DB (no longer in key-value storage)
        if (exportItems.includes(ExportDataItem.Conversations)) {
          try {
            const metaStorage = await getMetaStorage()
            const allMeta = await metaStorage.getAll()
            if (allMeta.length > 0) {
              yield ','
              yield `"${StorageKey.ChatSessionsList}":${JSON.stringify(allMeta)}`
            }
          } catch (error) {
            console.error('Failed to export session meta from DB:', error)
          }
        }

        yield '}'
      }

      await platform.exporter.exportStreamingJson(`yachiyo-exported-data-${dateStr}.json`, streamingDataGenerator)
      setExportSuccess(true)
    } catch (error) {
      console.error('Export failed:', error)
      setExportError(error instanceof Error ? error.message : String(t('Export failed')))
    } finally {
      setIsExporting(false)
    }
  }

  const onImport = async (file: File | null) => {
    importResetRef.current?.()
    if (isLoading || !file) return

    if (file.size > MAX_BACKUP_IMPORT_BYTES) {
      setImportTips(String(t('备份文件过大，最大支持 50 MB。')))
      return
    }

    const approved = await confirm(
      `${file.name}\n\n${String(t('Upon import, changes will take effect immediately and existing data will be overwritten'))}`
    )
    if (!approved || !mountedRef.current) return

    const errTip = String(t('Import failed, unsupported data format'))
    setIsImporting(true)
    setImportTips('')

    const reader = new FileReader()
    reader.onload = (event) => {
      void (async () => {
        const rollbackStorage: Array<{ key: string; existed: boolean; value: unknown }> = []
        const createdMetaIds: string[] = []
        let metaStorageRef: Awaited<ReturnType<typeof getMetaStorage>> | null = null
        try {
          const result = event.target?.result
          if (typeof result !== 'string') {
            throw new Error('FileReader result is not string')
          }
          const rawParsed: unknown = JSON.parse(result)
          if (!rawParsed || typeof rawParsed !== 'object' || Array.isArray(rawParsed)) {
            throw new Error('Backup root must be a JSON object')
          }
          const importData = sanitizeJsonValue(rawParsed) as Record<string, unknown>
          const { migrateOnData } = await import('@/stores/migration')
          // 如果导入数据中包含了老的版本号，应该仅仅针对老的版本号进行迁移
          await migrateOnData(
            {
              getData: (key, defaultValue) => {
                if (FORBIDDEN_IMPORT_KEYS.has(key)) return Promise.resolve(defaultValue)
                return Promise.resolve((importData[key] as typeof defaultValue) ?? defaultValue)
              },
              setData: (key, value) => {
                if (!FORBIDDEN_IMPORT_KEYS.has(key)) {
                  importData[key] = sanitizeJsonValue(value)
                }
                return Promise.resolve()
              },
              setAll: (data) => {
                for (const [k, v] of Object.entries(data)) {
                  if (!FORBIDDEN_IMPORT_KEYS.has(k)) {
                    importData[k] = sanitizeJsonValue(v)
                  }
                }
                return Promise.resolve()
              },
            },
            false
          )

          const entriesToImport = Object.entries(importData).filter(([key]) => isAllowedImportStorageKey(key))

          const importedChatSessions = Array.isArray(importData[StorageKey.ChatSessionsList])
            ? (importData[StorageKey.ChatSessionsList] as Array<Record<string, unknown>>).filter(
                (item) => item && typeof item === 'object' && typeof item.id === 'string' && item.id.trim().length > 0
              )
            : undefined

          if (entriesToImport.length === 0 && (!importedChatSessions || importedChatSessions.length === 0)) {
            throw new Error('No supported backup entries found')
          }

          // Snapshot existing values before mutating storage so partial failures can roll back atomically.
          for (const [key] of entriesToImport) {
            const previous = await storage.getItem(key, null)
            rollbackStorage.push({ key, existed: previous !== null, value: previous })
          }

          for (const [key, value] of entriesToImport) {
            await storage.setItemNow(key, value)
          }

          if (importedChatSessions && importedChatSessions.length > 0) {
            const metaStorage = await getMetaStorage()
            metaStorageRef = metaStorage
            for (const item of importedChatSessions) {
              const id = String(item.id)
              const existing = await metaStorage.getById(id)
              if (!existing) {
                await metaStorage.create({
                  ...(item as unknown as Parameters<typeof metaStorage.create>[0]),
                  sortOrder: typeof item.sortOrder === 'number' ? item.sortOrder : Date.now(),
                  createdAt: typeof item.createdAt === 'number' ? item.createdAt : Date.now(),
                })
                createdMetaIds.push(id)
              }
            }
          }

          await Promise.resolve(platform.relaunch()) // 重启应用以生效
          if (mountedRef.current) setIsImporting(false)
        } catch (err) {
          console.error('Import failed:', err)
          // Best-effort atomic rollback of any keys and session metas written before the error.
          for (const snapshot of rollbackStorage) {
            try {
              if (snapshot.existed) {
                await storage.setItemNow(snapshot.key, snapshot.value)
              } else {
                await storage.removeItem(snapshot.key)
              }
            } catch (rollbackErr) {
              console.error('Failed to rollback storage key:', snapshot.key, rollbackErr)
            }
          }
          if (metaStorageRef && createdMetaIds.length > 0) {
            for (const createdId of createdMetaIds) {
              try {
                await metaStorageRef.delete(createdId)
              } catch (rollbackErr) {
                console.error('Failed to rollback session meta:', createdId, rollbackErr)
              }
            }
          }
          if (mountedRef.current) {
            setImportTips(errTip)
            setIsImporting(false)
          }
        }
      })()
    }
    reader.onerror = (event) => {
      console.error('FileReader error while importing backup:', event.target?.error)
      if (mountedRef.current) {
        setImportTips(errTip)
        setIsImporting(false)
      }
    }
    reader.readAsText(file)
  }

  return (
    <>
      <SettingsSection
        title={t('数据备份与恢复')}
        description={t('导出备份、从文件恢复数据，或扫描找回缺失会话。')}
      >
        <div className="settings-row-group">
          <div className="settings-row-item">
            <Text size="sm" fw={600}>
              {t('Data Backup')}
            </Text>
            <div className="settings-checklist">
              {[
                { label: t('Settings'), value: ExportDataItem.Setting },
                { label: t('API 密钥'), value: ExportDataItem.Key },
                { label: t('Chat History'), value: ExportDataItem.Conversations },
                { label: t('自定义助手预设'), value: ExportDataItem.Copilot },
              ].map(({ label, value }) => (
                <Checkbox
                  key={value}
                  checked={exportItems.includes(value)}
                  label={label}
                  disabled={isLoading}
                  onChange={(e) => {
                    const checked = e.currentTarget.checked
                    setExportSuccess(false)
                    if (checked && !exportItems.includes(value)) {
                      setExportItems([...exportItems, value])
                    } else if (!checked) {
                      setExportItems(exportItems.filter((v) => v !== value))
                    }
                  }}
                />
              ))}
            </div>
            <div className="settings-actions">
              <Button
                variant="filled"
                onClick={onExport}
                disabled={isLoading || exportItems.length === 0}
                loading={isExporting}
              >
                {isExporting ? t('Exporting...') : t('Export Selected Data')}
              </Button>
              {exportSuccess && (
                <Text size="sm" c="chatbox-success" role="status">
                  {t('已完成')}
                </Text>
              )}
            </div>
            {exportError && (
              <Alert variant="light" color="red" title={t('Export failed')} icon={<IconInfoCircle />}>
                <Text size="sm">{exportError}</Text>
              </Alert>
            )}
          </div>

          <div className="settings-row-item">
            <div>
              <Text size="sm" fw={600}>
                {t('Data Restore')}
              </Text>
              <Text size="xs" c="chatbox-tertiary" mt={2}>
                {t('Upon import, changes will take effect immediately and existing data will be overwritten')}
              </Text>
            </div>
            {importTips && <Alert variant="light" color="chatbox-warning" title={importTips} icon={<IconInfoCircle />} />}
            <div className="settings-actions">
              <FileButton
                resetRef={importResetRef}
                accept="application/json"
                onChange={(file) => void onImport(file)}
                disabled={isLoading}
              >
                {(props) => (
                  <Button {...props} variant="default" disabled={isLoading} loading={isImporting}>
                    {isImporting ? t('Importing...') : t('Import and Restore')}
                  </Button>
                )}
              </FileButton>
            </div>
          </div>

          <div className="settings-row-item">
            <div>
              <Text size="sm" fw={600}>
                {t('Data Recovery')}
              </Text>
              <Text size="xs" c="chatbox-tertiary" mt={2}>
                {t(
                  'If conversations are missing from the list, use this feature to scan and recover them from storage'
                )}
              </Text>
            </div>
            <div className="settings-actions">
              <Button variant="default" onClick={handleRecover} disabled={isRecovering} loading={isRecovering}>
                {isRecovering ? t('Recovering...') : t('Recover Conversation List')}
              </Button>
            </div>
            {recoveryResult && (
              <Alert
                variant="light"
                color={recoveryResult.success ? (hasPartialFailure ? 'chatbox-warning' : 'chatbox-success') : 'red'}
                title={
                  recoveryResult.success
                    ? t('Recovered {{count}} conversations', { count: recoveryResult.recovered })
                    : t('Recovery failed')
                }
                icon={<IconInfoCircle />}
              >
                {recoveryResult.success ? (
                  <Stack gap="xs">
                    <Text size="sm">{t('The conversation list has been successfully recovered')}</Text>
                    {hasPartialFailure && (
                      <Text size="sm" c="orange">
                        {t('{{count}} conversations could not be recovered due to data read errors', {
                          count: recoveryResult.failed,
                        })}
                      </Text>
                    )}
                  </Stack>
                ) : (
                  <Text size="sm">{recoveryResult.error || t('Unknown error')}</Text>
                )}
              </Alert>
            )}
          </div>
        </div>
      </SettingsSection>
      {confirmation}
    </>
  )
}

enum ExportDataItem {
  Setting = 'setting',
  Key = 'key',
  Conversations = 'conversations',
  Copilot = 'copilot',
}

const AndroidRuntimeDiagnosticsBadges = () => {
  const { t } = useTranslation()
  const [rustStatus, setRustStatus] = useState<RustCoreStatus | null>(null)
  const [glassCaps, setGlassCaps] = useState<NativeLiquidGlassCapabilities | null>(null)

  useEffect(() => {
    if (!(Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android')) return
    let active = true
    void Promise.all([
      getRustCoreStatus().catch(() => null),
      getNativeLiquidGlassCapabilities().catch(() => null),
    ]).then(([rust, glass]) => {
      if (!active) return
      setRustStatus(rust)
      setGlassCaps(glass)
    })
    return () => {
      active = false
    }
  }, [])

  const rustReady = Boolean(rustStatus?.loaded && rustStatus.available && rustStatus.initialized)
  const activeEngineCount = rustStatus
    ? (['storage', 'net', 'agent', 'localIpc'] as const).filter((engine) => rustStatus.engines[engine]).length
    : 0
  const rustLabel = rustReady
    ? rustStatus?.version
      ? t('Rust 本地内核 v{{version}}（{{active}}/4）', { version: rustStatus.version, active: activeEngineCount })
      : t('Rust 本地内核（{{active}}/4）', { active: activeEngineCount })
    : t('Rust 本地内核 · 兼容回退')

  const shaderSuffix = glassCaps?.shaderVersion ? ` · ${glassCaps.shaderVersion}` : ''
  const glassLabel =
    glassCaps?.tier === 'HARDWARE_AGSL'
      ? `${t('AGSL 硬件着色器')} · Android API ${glassCaps.apiLevel}${shaderSuffix}`
      : glassCaps?.tier === 'HARDWARE_BLUR'
        ? `${t('HWUI 硬件模糊')} · Android API ${glassCaps.apiLevel}${shaderSuffix}`
        : glassCaps?.tier === 'SURFACE_FALLBACK'
          ? `${t('轻量透明层')} · Android API ${glassCaps.apiLevel}`
          : null

  const recommendedQualityLabel =
    glassCaps?.recommendedQuality === 'full'
      ? t('极致折射')
      : glassCaps?.recommendedQuality === 'reduced'
        ? t('省电轻量')
        : t('均衡流光')

  if (!rustStatus && !glassLabel) return null

  return (
    <details className="settings-inline-disclosure">
      <summary>
        <span>{t('运行诊断详情')}</span>
        <IconChevronDown size={16} className="settings-inline-disclosure-chevron" aria-hidden="true" />
      </summary>
      <div className="settings-inline-disclosure-body">
        <div className="settings-diagnostics-row" data-testid="android-runtime-diagnostics">
          <span className="settings-diagnostics-label">{t('运行环境诊断')}</span>
          <Group gap="xs" wrap="wrap">
            {rustStatus && (
              <Badge variant="light" color={rustReady ? 'chatbox-success' : 'gray'} size="sm">
                {rustLabel}
              </Badge>
            )}
            {glassLabel && (
              <Badge
                variant="light"
                color={glassCaps?.tier === 'HARDWARE_AGSL' ? 'chatbox-brand' : 'gray'}
                size="sm"
              >
                {glassLabel}
              </Badge>
            )}
            {glassCaps && (glassCaps.powerSaveMode || glassCaps.reducedMotion || glassCaps.thermalThrottled) && (
              <Badge variant="outline" color="gray" size="sm">
                {recommendedQualityLabel}
              </Badge>
            )}
          </Group>
          {rustStatus && !rustReady && rustStatus.error && (
            <Text size="xs" c="chatbox-tertiary">
              {t('Rust 本地内核异常：{{error}}', { error: rustStatus.error })}
            </Text>
          )}
        </div>
      </div>
    </details>
  )
}

const ExportLogsSection = () => {
  const { t } = useTranslation()
  const [isExporting, setIsExporting] = useState(false)
  const [exportResult, setExportResult] = useState<{
    success: boolean
    error?: string
  } | null>(null)

  const handleExportLogs = async () => {
    setIsExporting(true)
    setExportResult(null)
    try {
      if (usesAndroidDiagnostics()) {
        await flushAndroidDiagnostics()
        await yachiyoDiagnosticsNative.share()
        setExportResult({ success: true })
        return
      }
      const logs = await platform.exportLogs()
      if (!logs || logs.trim() === '') {
        setExportResult({ success: true })
        return
      }

      const date = new Date()
      const dateStr = formatLocalDate(date, true)
      await platform.exporter.exportTextFile(`yachiyo-logs-${dateStr}.txt`, logs)
      setExportResult({ success: true })
    } catch (error) {
      console.error('Failed to export logs:', error)
      setExportResult({ success: false, error: String(error) })
    } finally {
      setIsExporting(false)
    }
  }

  return (
    <SettingsSection
      title={t('Diagnostic Logs')}
      description={t(
        usesAndroidDiagnostics()
          ? 'Android 诊断日志最多保留三天，导出时会排除密钥、消息和请求数据。'
          : 'Export application logs for troubleshooting. These logs may be requested by support to help diagnose issues.'
      )}
    >
      <div className="settings-actions">
        <Button variant="light" onClick={handleExportLogs} disabled={isExporting} loading={isExporting}>
          {isExporting ? t('Exporting...') : t('Export Logs')}
        </Button>
        {exportResult?.success && (
          <Text size="sm" c="chatbox-success" role="status">
            {t('已完成')}
          </Text>
        )}
      </div>
      {exportResult && !exportResult.success && (
        <Alert variant="light" color="red" title={t('Export failed')} icon={<IconInfoCircle />}>
          <Text size="sm">{exportResult.error || t('Unknown error')}</Text>
        </Alert>
      )}
      <AndroidRuntimeDiagnosticsBadges />
    </SettingsSection>
  )
}
