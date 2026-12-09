import {
  ActionIcon,
  Alert,
  Badge,
  Button,
  Checkbox,
  Code,
  FileButton,
  Group,
  List,
  Stack,
  Switch,
  Text,
  TextInput,
  Title,
} from '@mantine/core'
import {
  IconAlertTriangle,
  IconArrowBackUp,
  IconArrowLeft,
  IconBrandGithub,
  IconChevronDown,
  IconDownload,
  IconExternalLink,
  IconPuzzle,
  IconRefresh,
  IconSearch,
  IconShieldCheck,
  IconTrash,
  IconUpload,
  IconX,
} from '@tabler/icons-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { isPluginCompatible, type PluginHealth } from '@shared/plugins/lifecycle'
import type { PluginMarketplaceEntry } from '@shared/plugins/marketplace'
import { isPluginCapabilityImplemented, isTrustedUbuntuPlugin } from '@shared/plugins/device-policy'
import { PLUGIN_PACKAGE_LIMITS } from '@shared/plugins/package'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import { useSettingsConfirmation } from '@/components/settings/useSettingsConfirmation'
import { readAgentAudit } from '@/mobile/agent-broker'
import platform from '@/platform'
import { router } from '@/router'
import { pluginDataStore } from '@/plugins/capacitor-stores'
import {
  getPluginGrants,
  pluginHealthStore,
  readPluginAudit,
  reenableDisabledPlugin,
  setPluginGrant,
  usePluginStore,
} from '@/plugins/plugin-manager'
import type { InstalledPluginRecord } from '@/plugins/installer'
import {
  DEFAULT_PLUGIN_MARKETPLACE_URL,
  downloadPluginPackage,
  loadPluginMarketplace,
  marketplacePackage,
  pluginPackageDownloadRequest,
  resolvePluginPackageSource,
} from '@/plugins/package-source'
import { clearPendingPluginInstall, savePendingPluginInstall } from '@/plugins/pending-install'
import {
  readPluginMarketplaceUrl,
  resetPluginMarketplaceUrl,
  savePluginMarketplaceUrl,
} from '@/plugins/marketplace-preferences'
import { describePluginUpdate, findMarketplacePluginUpdates } from '@/plugins/plugin-updates'
import { AdaptiveActionCluster, type AdaptiveActionDescriptor } from './AdaptiveActionCluster'
import { useInAndroidAppShell } from './AndroidAppShellContext'
import { errorCodeFromMessage, formatErrorWithCode, getErrorHelp } from './error-help'

/**
 * Plugin management UI (platform-30 minimal + platform-23 consent).
 *
 * The consent sheet is host-rendered (plugins can never draw anything resembling it), lists each
 * requested capability with the manifest's reason. Device access is never granted during install;
 * a verified plugin must request it again from its detail page.
 */

const CAPABILITY_LABEL_KEYS: Record<string, string> = {
  storage: '本地存储(仅本插件的独立空间)',
  ui: '插件页面(在 /plugin 内渲染界面)',
  tools: '向 Agent 提供工具',
  sandbox: 'Linux 开发环境脚本（高风险）',
  'linux-runtime': 'Ubuntu 发行版运行环境（仅官方签名插件）',
  network: '访问声明的网络域名',
  device: '设备控制(高风险)',
}

const SOURCE_LABEL_KEYS: Record<string, string> = {
  marketplace: '官方市场',
  https: 'HTTPS / GitHub',
  sideload: '本地侧载',
}

type Translate = (key: string, options?: Record<string, unknown>) => string

function capabilityLabel(t: Translate, capability: string): string {
  const key = CAPABILITY_LABEL_KEYS[capability]
  return key ? t(key) : capability
}

function sourceLabel(t: Translate, source: string): string {
  const key = SOURCE_LABEL_KEYS[source]
  return key ? t(key) : source
}

function pluginCenterErrorMessage(t: Translate, cause: unknown, fallback: string): string {
  const message = cause instanceof Error ? cause.message.trim() : ''
  if (!message) return fallback
  const code = errorCodeFromMessage(message)
  const withCode = (value: string) => formatErrorWithCode(value, code)

  const errorHelp = getErrorHelp(code)
  if (errorHelp) return withCode(t(errorHelp.title))

  const marketplaceHttp = /^plugin_marketplace_http_(\d{3})$/i.exec(message)
  if (marketplaceHttp) {
    return withCode(
      marketplaceHttp[1] === '404'
        ? t('插件市场地址不存在或尚未发布，请稍后重试。')
        : t('插件市场暂时无法访问（服务器返回 {{status}}），请稍后重试。', { status: marketplaceHttp[1] })
    )
  }

  const downloadHttp = /^(?:(?:plugin_)?download_http|plugin_package_probe_http|github_release_http)_(\d{3})$/i.exec(
    message
  )
  if (downloadHttp) {
    return withCode(
      downloadHttp[1] === '404'
        ? t('插件下载地址不存在或文件已被移除，请检查地址后重试。')
        : t('插件下载失败（服务器返回 {{status}}），请稍后重试。', { status: downloadHttp[1] })
    )
  }

  const knownMessages: Record<string, string> = {
    plugin_url_must_be_public_https: t('仅支持不含账号信息的公开 HTTPS 插件地址。'),
    plugin_url_private_network_denied: t('为保护本地网络安全，不能从内网地址安装插件。'),
    plugin_redirect_location_unavailable: t('插件下载地址返回了无效跳转，请联系插件作者。'),
    plugin_too_many_redirects: t('插件下载地址跳转次数过多，请检查地址后重试。'),
    plugin_package_size_invalid: t('插件包大小无效或超过允许上限。'),
    plugin_package_too_large: t('插件包超过允许的大小上限。'),
    plugin_package_size_mismatch: t('插件包实际大小与发布信息不一致，已停止安装。'),
    plugin_package_digest_mismatch: t('插件包完整性校验失败，已停止安装。'),
    plugin_download_failed: t('插件下载失败，请检查网络后重试。'),
    plugin_download_cancelled: t('插件下载已取消。'),
    plugin_download_paused: t('插件下载已暂停，可在下载管理中继续。'),
    plugin_download_wait_timeout: t('插件下载等待超时，可在下载管理中查看进度后重试。'),
    plugin_marketplace_too_large: t('插件市场返回的数据超过安全大小限制。'),
    plugin_marketplace_identity_mismatch: t('下载的插件身份与市场信息不一致，已停止安装。'),
    github_repository_invalid: t('GitHub 仓库地址格式不正确。'),
    github_release_plugin_asset_missing: t('最新 GitHub Release 中没有找到可安装的插件 ZIP。'),
    plugin_feature_disabled: t('第三方插件功能已在功能管理中关闭。'),
  }
  if (code && knownMessages[code]) return withCode(knownMessages[code])
  if (cause instanceof SyntaxError) return t('插件市场返回的数据格式无效，请稍后重试。')
  if (/invalid url|failed to fetch|networkerror/i.test(message)) return fallback
  if (code && /^(?:plugin|github|download)_[a-z0-9_.-]+$/i.test(code)) return fallback
  return message
}

function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / 1024 / 1024).toFixed(1)} MB`
}

function pluginCodeBytes(record: InstalledPluginRecord): number {
  const size = (version: InstalledPluginRecord | NonNullable<InstalledPluginRecord['previousVersions']>[number]) =>
    version.unpackedBytes ?? version.manifest.files.reduce((total, file) => total + file.size, 0)
  return size(record) + (record.previousVersions ?? []).reduce((total, version) => total + size(version), 0)
}

interface PluginActivityEntry {
  at?: number
  event?: string
  capability?: string
  toolName?: string
  toolId?: string
  method?: string
  backend?: string
  status?: string
  errorCode?: string
  reason?: string
  message?: string
  failures?: string[]
}

function activityTitle(t: Translate, entry: PluginActivityEntry): string {
  if (entry.event === 'grant')
    return t('已授权 {{capability}}', { capability: capabilityLabel(t, entry.capability ?? t('能力')) })
  if (entry.event === 'revoke')
    return t('已撤销 {{capability}}', { capability: capabilityLabel(t, entry.capability ?? t('能力')) })
  if (entry.event === 'runtime_started') return t('插件运行环境已启动')
  if (entry.event === 'runtime_start_failed') return t('插件启动失败')
  if (entry.event === 'invocation_succeeded') return t('调用成功：{{tool}}', { tool: entry.toolName ?? t('插件工具') })
  if (entry.event === 'invocation_failed') return t('调用失败：{{tool}}', { tool: entry.toolName ?? t('插件工具') })
  if (entry.event === 'invocation_denied' || entry.event === 'capability_denied') return t('插件请求已拒绝')
  if (entry.event === 'uninstall_incomplete') return t('卸载存在残留')
  if (entry.event === 'view_render_failed') return t('插件页面渲染失败')
  if (entry.event) return entry.event
  return entry.toolName ?? entry.toolId ?? entry.method ?? t('插件活动')
}

function activityDetail(t: Translate, entry: PluginActivityEntry): string {
  const details = [
    entry.status,
    entry.backend,
    entry.errorCode,
    entry.reason,
    entry.message,
    entry.failures?.join('; '),
  ]
    .filter(Boolean)
    .join(' · ')
  if (details) return details
  return [entry.status, entry.backend, entry.errorCode].filter(Boolean).join(' · ') || t('已记录')
}

/** Per-plugin detail: grant panel with immediate revoke, health status, bounded activity log. */
function PluginDetail({
  record,
  onChanged,
  onError,
}: {
  record: InstalledPluginRecord
  onChanged: () => Promise<void>
  onError: (message: string) => void
}) {
  const { t: i18nT, i18n } = useTranslation()
  const t = i18nT as Translate
  const { confirm, confirmation } = useSettingsConfirmation()
  const [grants, setGrants] = useState<Array<{ capability: string; state: string; domains?: string[] }>>([])
  const [health, setHealth] = useState<PluginHealth | null>(null)
  const [audit, setAudit] = useState<PluginActivityEntry[]>([])
  const [showAllAudit, setShowAllAudit] = useState(false)
  const [deviceWarningOpen, setDeviceWarningOpen] = useState(false)
  const [deviceRiskAccepted, setDeviceRiskAccepted] = useState(false)
  const rollback = usePluginStore((state) => state.rollback)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const reload = async () => {
    const nextGrants = await getPluginGrants(record)
    const nextHealth = await pluginHealthStore.get(record.manifest.id)
    const entries = [
      ...readPluginAudit(record.manifest.id, 100),
      ...readAgentAudit({ pluginId: record.manifest.id, limit: 100 }),
    ] as PluginActivityEntry[]
    if (!mountedRef.current) return
    setGrants(nextGrants)
    setHealth(nextHealth)
    setAudit(entries.sort((left, right) => (right.at ?? 0) - (left.at ?? 0)).slice(0, 100))
  }
  useEffect(() => {
    void reload().catch(() => undefined)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [record.manifest.id])

  const runDetailAction = (task: () => Promise<void>) => {
    void task()
      .then(async () => {
        await onChanged()
        if (mountedRef.current) await reload()
      })
      .catch((cause) => {
        if (mountedRef.current) {
          onError(pluginCenterErrorMessage(t, cause, t('插件安装失败，请检查插件包后重试。')))
        }
      })
  }

  return (
    <Stack gap="sm" mt="sm">
      {health?.disabledReason && (
          <Alert color="red" title={t('已自动禁用')}>
            <Group justify="space-between" align="center" wrap="wrap" gap="sm">
              <Text size="sm" style={{ flex: '1 1 180px', minWidth: 0, overflowWrap: 'anywhere' }}>
                {health.disabledReason}
                {health.lastError ? t(' · 最近错误: {{error}}', { error: health.lastError }) : ''}
              </Text>
              <Button size="compact-sm" onClick={() => runDetailAction(() => reenableDisabledPlugin(record.manifest.id))}>
                {t('重新启用')}
              </Button>
            </Group>
          </Alert>
      )}
      <Text size="sm" fw={600}>
        {t('能力授权')}
      </Text>
      <Text size="xs" c="dimmed">
        {t('插件运行在独立的执行环境中,无法直接调用系统能力;它只能使用你在这里授权的能力。撤销立即生效。')}
      </Text>
      {grants.map((grant) => {
        const declared = record.manifest.capabilities.find((c) => c.name === grant.capability)
        const isDevice = grant.capability === 'device'
        const unavailable = !isPluginCapabilityImplemented(grant.capability)
        const requiresTrustedSignature = (isDevice && !record.deviceGrantAllowed) ||
          (grant.capability === 'linux-runtime' && !isTrustedUbuntuPlugin(record))
        return (
          <div
            key={grant.capability}
            style={
              isDevice ? { border: '1px solid var(--mantine-color-red-4)', borderRadius: 'var(--yachiyo-r-sm)', padding: 8 } : undefined
            }
          >
            <Group justify="space-between" align="flex-start" wrap="nowrap" gap="md">
              <div style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
                <Text size="sm" fw={isDevice ? 650 : 500} c={isDevice ? 'red' : undefined}>
                  {capabilityLabel(t, grant.capability)}
                </Text>
                <Text size="xs" c="dimmed">
                  {declared?.reason}
                </Text>
                {grant.capability === 'sandbox' && (
                  <Text size="xs" c="orange">
                    {t('可执行命令、联网并修改共享 PRoot 系统镜像；PRoot 不是安全隔离边界。只向可信插件授权。')}
                  </Text>
                )}
                {grant.domains && (
                  <Text size="xs" c="dimmed">
                    {t('允许的域名: {{domains}}', { domains: grant.domains.join(', ') })}
                  </Text>
                )}
                {(unavailable || requiresTrustedSignature) && (
                  <Text size="xs" c="red">
                    {requiresTrustedSignature
                      ? grant.capability === 'linux-runtime'
                        ? t('请从官方插件市场安装 Ubuntu 运行环境后再授权。')
                        : t('设备控制只对市场验签通过的插件开放；本地侧载和未签名插件不能获得此能力。')
                      : t('当前版本尚未开放此能力。')}
                  </Text>
                )}
              </div>
              <Switch
                style={{ flexShrink: 0 }}
                checked={grant.state === 'granted'}
                disabled={unavailable || requiresTrustedSignature}
                onChange={(event) => {
                  const checked = event.currentTarget.checked
                  if (isDevice && checked) {
                    setDeviceRiskAccepted(false)
                    setDeviceWarningOpen(true)
                    return
                  }
                  runDetailAction(() => setPluginGrant(record, grant.capability, checked))
                }}
              />
            </Group>
          </div>
        )
      })}
      <AdaptiveModal
        opened={deviceWarningOpen}
        onClose={() => setDeviceWarningOpen(false)}
        title={t('授予第三方插件设备控制')}
        centered
        className="settings-surface"
      >
        <Stack gap="sm">
          <Alert color="red" title={t('此权限风险极高')}>
            {t('授权了设备权限的第三方插件，能做的事和恶意软件没有本质区别。只应向你完全信任的插件授予。')}
          </Alert>
          <Text size="sm">
            {t(
              '此插件将能够读取当前屏幕上的全部文字内容（包括其他应用里的）、点击和滚动界面元素、代你输入文字、启动任意已安装应用，以及按下返回、主屏和最近任务等系统按键。'
            )}
          </Text>
          <Code block style={{ overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }}>
            {t('插件 ID: {{id}}\n版本: {{version}}\n签名: {{signature}}\n申请理由: {{reason}}', {
              id: record.manifest.id,
              version: record.manifest.version,
              signature: record.signatureVerified ? t('已验证') : t('未验证'),
              reason: record.manifest.capabilities.find((item) => item.name === 'device')?.reason ?? '',
            })}
          </Code>
          <Checkbox
            checked={deviceRiskAccepted}
            onChange={(event) => setDeviceRiskAccepted(event.currentTarget.checked)}
            label={t('我理解此插件可以控制手机并读取其他应用界面，仍然要授予')}
          />
          <AdaptiveModal.Actions>
            <Button variant="default" onClick={() => setDeviceWarningOpen(false)}>
              {t('取消')}
            </Button>
            <Button
              color="red"
              disabled={!deviceRiskAccepted || !record.deviceGrantAllowed}
              onClick={() =>
                void setPluginGrant(record, 'device', true)
                  .then(async () => {
                    if (mountedRef.current) setDeviceWarningOpen(false)
                    await onChanged()
                    if (mountedRef.current) await reload()
                  })
                  .catch((cause) => {
                    if (mountedRef.current) {
                      onError(pluginCenterErrorMessage(t, cause, t('插件安装失败，请检查插件包后重试。')))
                    }
                  })
              }
            >
              {t('授予设备控制')}
            </Button>
          </AdaptiveModal.Actions>
        </Stack>
      </AdaptiveModal>
      <Group justify="space-between">
        <Text size="sm" fw={600}>
          {t('活动日志')}
        </Text>
        {audit.length > 6 && (
          <Button size="xs" variant="subtle" onClick={() => setShowAllAudit((value) => !value)}>
            {showAllAudit ? t('仅看最近') : t('查看全部')}
          </Button>
        )}
      </Group>
      {audit.length === 0 ? (
        <Text size="xs" c="dimmed">
          {t('暂无记录')}
        </Text>
      ) : (
        <List listStyleType="none" spacing={8}>
          {audit.slice(0, showAllAudit ? 100 : 6).map((entry, index) => (
            <List.Item key={`${entry.at ?? 0}:${entry.event ?? entry.toolName ?? entry.toolId ?? index}`}>
              <Group justify="space-between" align="flex-start" wrap="wrap" gap={4}>
                <div style={{ flex: '1 1 180px', minWidth: 0 }}>
                  <Text size="xs" fw={600} lineClamp={1}>
                    {activityTitle(t, entry)}
                  </Text>
                  <Text size="xs" c={entry.status === 'denied' || entry.errorCode ? 'red' : 'dimmed'} lineClamp={2}>
                    {activityDetail(t, entry)}
                  </Text>
                </div>
                <Text size="xs" c="dimmed" style={{ flexShrink: 0 }}>
                  {entry.at ? new Date(entry.at).toLocaleString(i18n.resolvedLanguage) : t('时间未知')}
                </Text>
              </Group>
            </List.Item>
          ))}
        </List>
      )}
      {(record.previousVersions?.length ?? 0) > 0 && (
        <Stack gap={6}>
          <Text size="sm" fw={600}>
            {t('可回退版本')}
          </Text>
          {record.previousVersions?.map((version) => (
            <Group key={`${version.manifest.version}:${version.packageSha256}`} justify="space-between">
              <Text size="xs">v{version.manifest.version}</Text>
              <Button
                size="xs"
                variant="default"
                leftSection={<IconArrowBackUp size={13} />}
                onClick={() => {
                  void (async () => {
                    const approved = await confirm(String(t('回退后所有能力会撤销，需要重新逐项授权。')))
                    if (!approved || !mountedRef.current) return
                    runDetailAction(() => rollback(record.manifest.id, version.manifest.version))
                  })()
                }}
              >
                {t('回退')}
              </Button>
            </Group>
          ))}
          <Text size="xs" c="dimmed">
            {t('回退后所有能力会撤销，需要重新逐项授权。')}
          </Text>
        </Stack>
      )}
      {confirmation}
    </Stack>
  )
}

export function PluginCenter({ focusPluginId }: { focusPluginId?: string } = {}) {
  const { t: i18nT } = useTranslation()
  const t = i18nT as Translate
  const inAndroidAppShell = useInAndroidAppShell()
  const installed = usePluginStore((state) => state.installed)
  const pendingConsent = usePluginStore((state) => state.pendingConsent)
  const refresh = usePluginStore((state) => state.refresh)
  const requestInstall = usePluginStore((state) => state.requestInstall)
  const confirmInstall = usePluginStore((state) => state.confirmInstall)
  const cancelInstall = usePluginStore((state) => state.cancelInstall)
  const uninstall = usePluginStore((state) => state.uninstall)
  const setEnabled = usePluginStore((state) => state.setEnabled)

  const [error, setError] = useState<string | null>(null)
  const [busyAction, setBusyAction] = useState<string | null>(null)
  const [granted, setGranted] = useState<string[]>([])
  const [detailId, setDetailId] = useState<string | null>(focusPluginId ?? null)
  const focusInstalled = !!focusPluginId && installed.some((record) => record.manifest.id === focusPluginId)
  useEffect(() => {
    if (!focusPluginId || !focusInstalled) return
    setDetailId(focusPluginId)
    document.getElementById(`plugin-permissions-${focusPluginId}`)?.scrollIntoView?.({ block: 'start' })
  }, [focusPluginId, focusInstalled])
  const [sourceUrl, setSourceUrl] = useState('')
  const [marketplaceUrl, setMarketplaceUrl] = useState(readPluginMarketplaceUrl)
  const [marketplace, setMarketplace] = useState<PluginMarketplaceEntry[] | null>(null)
  const [marketError, setMarketError] = useState<string | null>(null)
  const [marketAction, setMarketAction] = useState<string | null>(null)
  const [marketSearch, setMarketSearch] = useState('')
  const [notice, setNotice] = useState<string | null>(null)
  const [availableUpdates, setAvailableUpdates] = useState<Map<string, PluginMarketplaceEntry>>(new Map())
  const [pluginStats, setPluginStats] = useState<Record<string, { dataBytes: number; health: PluginHealth | null }>>({})
  const [appVersion, setAppVersion] = useState<string | null>(null)
  const [uninstallTarget, setUninstallTarget] = useState<InstalledPluginRecord | null>(null)
  const mountedRef = useRef(true)
  const updatePackageInputRef = useRef<HTMLInputElement | null>(null)
  const updatePackageKeyRef = useRef<string | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const openUpdatePackagePicker = (key: string) => {
    if (busy) return
    updatePackageKeyRef.current = key
    updatePackageInputRef.current?.click()
  }

  const togglePluginEnabled = (pluginId: string, nextEnabled: boolean) => {
    void setEnabled(pluginId, nextEnabled).catch((cause) => {
      if (mountedRef.current) {
        setError(pluginCenterErrorMessage(t, cause, t('插件安装失败，请检查插件包后重试。')))
      }
    })
  }

  const busy = busyAction !== null
  const marketLoading = marketAction !== null
  const blockingActionLoading = busy || (marketLoading && marketAction !== 'browse-market')

  const openMarketplace = async () => {
    const catalogUrl = marketplaceUrl.trim() || DEFAULT_PLUGIN_MARKETPLACE_URL
    setMarketAction('browse-market')
    setMarketError(null)
    setError(null)
    try {
      const entries = await loadPluginMarketplace(catalogUrl)
      setMarketplace(entries)
      setMarketError(null)
      setMarketplaceUrl(savePluginMarketplaceUrl(catalogUrl))
    } catch (marketLoadError) {
      const message = pluginCenterErrorMessage(t, marketLoadError, t('插件市场加载失败，请检查市场地址后重试。'))
      setMarketError(message)
      if (marketplace !== null) {
        setError(message)
      }
    } finally {
      setMarketAction((current) => (current === 'browse-market' ? null : current))
    }
  }

  useEffect(() => {
    void refresh()
  }, [refresh])

  useEffect(() => {
    // The official store is the primary experience; custom sources remain an advanced option.
    void openMarketplace()
    // The catalog URL is intentionally captured once when the page opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    let active = true
    void Promise.all([
      platform.getVersion().catch(() => null),
      Promise.all(
        installed.map(
          async (record) =>
            [
              record.manifest.id,
              {
                dataBytes: await pluginDataStore.usedBytes(`plugin:${record.manifest.id}:`),
                health: await pluginHealthStore.get(record.manifest.id),
              },
            ] as const
        )
      ),
    ]).then(([version, entries]) => {
      if (!active) return
      setAppVersion(version)
      setPluginStats(Object.fromEntries(entries))
    })
    return () => {
      active = false
    }
  }, [installed])

  useEffect(() => {
    // Capability consent is explicit. Installation never preselects authority on the user's behalf.
    if (pendingConsent) {
      setGranted(pendingConsent.preservedCapabilities)
    }
  }, [pendingConsent])

  const installFromFile = async (file: File | null, actionKey = 'sideload') => {
    if (!file) return
    setError(null)
    setBusyAction(actionKey)
    try {
      if (file.size > PLUGIN_PACKAGE_LIMITS.maxArchiveBytes) throw new Error(t('插件包过大'))
      // Sideload warning is part of the consent sheet below; source marks it unsigned-by-default.
      await requestInstall(new Uint8Array(await file.arrayBuffer()), 'sideload')
    } catch (requestError) {
      setError(pluginCenterErrorMessage(t, requestError, t('插件包无效，请检查文件后重试。')))
    } finally {
      setBusyAction((current) => (current === actionKey ? null : current))
    }
  }

  const installFromUrl = async () => {
    setError(null)
    setNotice(null)
    setBusyAction('install-url')
    try {
      const originalUrl = new URL(sourceUrl.trim()).toString()
      const source = await resolvePluginPackageSource(originalUrl)
      const request = await pluginPackageDownloadRequest(source, t('第三方插件'))
      savePendingPluginInstall({
        schemaVersion: 1,
        state: 'prepared',
        request,
        source: 'https',
        ...(source.sha256 ? { expectedSha256: source.sha256 } : {}),
        updateSource: { kind: 'url', url: originalUrl },
        createdAt: Date.now(),
      })
      const downloaded = await downloadPluginPackage(source, t('第三方插件'))
      try {
        await requestInstall(downloaded.bytes, 'https', {
          ...(source.sha256 ? { expectedSha256: source.sha256 } : {}),
          updateSource: { kind: 'url', url: originalUrl },
          artifactId: downloaded.downloadId,
        })
      } catch (error) {
        clearPendingPluginInstall(downloaded.downloadId)
        await downloaded.cleanup().catch(() => {})
        throw error
      }
    } catch (requestError) {
      setError(pluginCenterErrorMessage(t, requestError, t('插件下载或校验失败，请检查地址后重试。')))
    } finally {
      setBusyAction((current) => (current === 'install-url' ? null : current))
    }
  }

  const installMarketplaceEntry = async (
    entry: PluginMarketplaceEntry,
    marketplaceUrl = DEFAULT_PLUGIN_MARKETPLACE_URL,
    actionKeyOverride?: string
  ) => {
    const actionKey = actionKeyOverride ?? `install-market:${entry.id}:${entry.version}`
    setError(null)
    setNotice(null)
    setBusyAction(actionKey)
    try {
      const source = marketplacePackage(entry, marketplaceUrl)
      if (!source.bundledAssetUrl) {
        const request = await pluginPackageDownloadRequest(source, entry.name)
        savePendingPluginInstall({
          schemaVersion: 1,
          state: 'prepared',
          request,
          source: 'marketplace',
          expectedSha256: entry.sha256,
          signature: entry.signature,
          updateSource: { kind: 'marketplace', url: marketplaceUrl },
          expectedPlugin: { id: entry.id, version: entry.version },
          createdAt: Date.now(),
        })
      }
      const downloaded = await downloadPluginPackage(source, entry.name)
      try {
        await requestInstall(downloaded.bytes, 'marketplace', {
          expectedSha256: entry.sha256,
          signature: entry.signature,
          updateSource: { kind: 'marketplace', url: marketplaceUrl },
          expectedPlugin: { id: entry.id, version: entry.version },
          artifactId: downloaded.downloadId,
        })
        const inspected = usePluginStore.getState().pendingConsent?.verified.manifest
        if (!inspected || inspected.id !== entry.id || inspected.version !== entry.version) {
          await usePluginStore.getState().cancelInstall()
          throw new Error('plugin_marketplace_identity_mismatch')
        }
      } catch (error) {
        clearPendingPluginInstall(downloaded.downloadId)
        await downloaded.cleanup().catch(() => {})
        throw error
      }
    } catch (requestError) {
      setError(pluginCenterErrorMessage(t, requestError, t('市场插件安装失败，请稍后重试。')))
    } finally {
      setBusyAction((current) => (current === actionKey ? null : current))
    }
  }

  const checkAllUpdates = async () => {
    setError(null)
    setNotice(null)
    setMarketAction('check-all-updates')
    try {
      const catalogUrls = new Set(
        installed
          .filter((record) => record.source === 'marketplace' || record.updateSource?.kind === 'marketplace')
          .map((record) => record.updateSource?.url ?? DEFAULT_PLUGIN_MARKETPLACE_URL)
      )
      const updates = new Map<string, PluginMarketplaceEntry>()
      for (const catalogUrl of catalogUrls) {
        const entries = await loadPluginMarketplace(catalogUrl)
        const records = installed.filter(
          (record) => (record.updateSource?.url ?? DEFAULT_PLUGIN_MARKETPLACE_URL) === catalogUrl
        )
        for (const [id, entry] of findMarketplacePluginUpdates(records, entries)) updates.set(id, entry)
      }
      setAvailableUpdates(updates)
      const manualCount = installed.filter(
        (record) => record.source !== 'marketplace' && record.updateSource?.kind !== 'marketplace'
      ).length
      const manualNotice = manualCount > 0 ? t('另有 {{count}} 个非市场插件需单独检查。', { count: manualCount }) : ''
      setNotice(
        updates.size > 0
          ? t('发现 {{count}} 个可用更新。{{manualNotice}}', { count: updates.size, manualNotice })
          : t('市场插件均为最新版本。{{manualNotice}}', { manualNotice })
      )
    } catch (checkError) {
      setError(pluginCenterErrorMessage(t, checkError, t('插件更新检查失败，请稍后重试。')))
    } finally {
      setMarketAction((current) => (current === 'check-all-updates' ? null : current))
    }
  }

  const checkOneUpdate = async (record: InstalledPluginRecord) => {
    const actionKey = `check-update:${record.manifest.id}`
    setError(null)
    setNotice(null)
    if (record.source === 'marketplace' || record.updateSource?.kind === 'marketplace') {
      setMarketAction(actionKey)
      try {
        const catalogUrl = record.updateSource?.url ?? DEFAULT_PLUGIN_MARKETPLACE_URL
        const entries = await loadPluginMarketplace(catalogUrl)
        const candidate = findMarketplacePluginUpdates([record], entries).get(record.manifest.id)
        if (!candidate) {
          setNotice(t('{{name}} 已是最新版本。', { name: record.manifest.displayName }))
          return
        }
        setAvailableUpdates((previous) => new Map(previous).set(record.manifest.id, candidate))
        await installMarketplaceEntry(candidate, catalogUrl, actionKey)
      } catch (checkError) {
        setError(pluginCenterErrorMessage(t, checkError, t('插件更新检查失败，请稍后重试。')))
      } finally {
        setMarketAction((current) => (current === actionKey ? null : current))
      }
      return
    }
    if (record.updateSource?.kind === 'url') {
      setBusyAction(actionKey)
      try {
        const source = await resolvePluginPackageSource(record.updateSource.url)
        const request = await pluginPackageDownloadRequest(
          source,
          t('{{name}} 更新检查', { name: record.manifest.displayName })
        )
        savePendingPluginInstall({
          schemaVersion: 1,
          state: 'prepared',
          request,
          source: 'https',
          ...(source.sha256 ? { expectedSha256: source.sha256 } : {}),
          updateSource: record.updateSource,
          expectedPlugin: { id: record.manifest.id },
          createdAt: Date.now(),
        })
        const downloaded = await downloadPluginPackage(
          source,
          t('{{name}} 更新检查', { name: record.manifest.displayName })
        )
        try {
          await requestInstall(downloaded.bytes, 'https', {
            ...(source.sha256 ? { expectedSha256: source.sha256 } : {}),
            updateSource: record.updateSource,
            expectedPlugin: { id: record.manifest.id },
            artifactId: downloaded.downloadId,
          })
        } catch (error) {
          clearPendingPluginInstall(downloaded.downloadId)
          await downloaded.cleanup().catch(() => {})
          throw error
        }
      } catch (checkError) {
        const message = checkError instanceof Error ? checkError.message : t('插件更新检查失败')
        if (/already installed/i.test(message))
          setNotice(t('{{name}} 已是最新版本。', { name: record.manifest.displayName }))
        else setError(pluginCenterErrorMessage(t, checkError, t('插件更新检查失败，请稍后重试。')))
      } finally {
        setBusyAction((current) => (current === actionKey ? null : current))
      }
      return
    }
    setNotice(t('这个旧版侧载插件没有可验证的更新来源，请手动选择更新包。'))
  }

  const uninstallPlugin = async (record: InstalledPluginRecord) => {
    const actionKey = `uninstall:${record.manifest.id}`
    setError(null)
    setBusyAction(actionKey)
    try {
      await uninstall(record.manifest.id)
    } catch (uninstallError) {
      setError(
        pluginCenterErrorMessage(
          t,
          uninstallError,
          t('卸载未完全完成。插件已停止并移除权限，但仍有文件或数据残留，请稍后重试。')
        )
      )
    } finally {
      setBusyAction((current) => (current === actionKey ? null : current))
    }
  }

  const manifest = pendingConsent?.verified.manifest
  const updating = manifest ? installed.find((record) => record.manifest.id === manifest.id) : undefined
  const updateChanges =
    updating && manifest ? describePluginUpdate(updating, manifest, pendingConsent?.verified.signerKeyId) : null
  const visibleMarketplace = (marketplace ?? []).filter((entry) => {
    const query = marketSearch.trim().toLocaleLowerCase()
    return !query || `${entry.name} ${entry.description} ${entry.id}`.toLocaleLowerCase().includes(query)
  })

  return (
    <main className="settings-surface local-model-center local-model-download-queue">
      <header className="local-model-queue-heading settings-page-heading">
        <Group justify="space-between" align="center" gap="sm" wrap="wrap" w="100%">
          <Group gap="sm" wrap="nowrap" style={{ flex: '1 1 200px', minWidth: 0 }}>
            {!inAndroidAppShell && (
              <ActionIcon
                variant="subtle"
                aria-label={t('返回设置')}
                onClick={() => void router.navigate({ to: '/settings' })}
              >
                <IconArrowLeft />
              </ActionIcon>
            )}
            <div style={{ minWidth: 0 }}>
              <Title order={2}>{t('插件')}</Title>
              <Text size="sm" c="dimmed">
                {t('安装并管理第三方插件，系统能力均通过受控接口调用')}
              </Text>
            </div>
          </Group>
          {installed.length > 0 && (
            <Button
              size="compact-sm"
              variant="default"
              leftSection={<IconRefresh size={15} />}
              loading={marketAction === 'check-all-updates'}
              disabled={blockingActionLoading && marketAction !== 'check-all-updates'}
              onClick={() => void checkAllUpdates()}
            >
              {t('检查全部更新')}
            </Button>
          )}
        </Group>
      </header>

      {(error || notice) && (
        <section className="local-model-queue-row">
          <Stack gap={4}>
            {error && (
              <Text size="xs" c="red" role="alert" style={{ overflowWrap: 'anywhere' }}>
                {error}
              </Text>
            )}
            {notice && (
              <Text size="xs" c="dimmed" role="status" style={{ overflowWrap: 'anywhere' }}>
                {notice}
              </Text>
            )}
          </Stack>
        </section>
      )}

      {installed.length === 0 ? (
        <Stack
          align="center"
          gap={8}
          py="lg"
          px="md"
          style={{
            border: '1px solid var(--yachiyo-border, var(--chatbox-border-primary))',
            borderRadius: 'var(--yachiyo-r-surface, 22px)',
            background: 'var(--yachiyo-surface, var(--chatbox-background-primary))',
            textAlign: 'center',
          }}
        >
          <span
            aria-hidden="true"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: 44,
              height: 44,
              borderRadius: 999,
              background: 'var(--chatbox-background-brand-secondary)',
              color: 'var(--chatbox-tint-brand)',
            }}
          >
            <IconPuzzle size={22} />
          </span>
          <Text fw={650} size="sm">
            {t('尚未安装任何插件')}
          </Text>
          <Text c="dimmed" size="xs" ta="center" style={{ maxWidth: 300, lineHeight: 1.55 }}>
            {t('从下方插件市场一键浏览并安装受控扩展。')}
          </Text>
        </Stack>
      ) : (
        <Group justify="space-between" align="center" px={4}>
          <Text fw={650} size="sm">
            {t('已安装插件')}
          </Text>
          <Badge variant="light">{installed.length}</Badge>
        </Group>
      )}

      {installed.map((record) => {
        const stats = pluginStats[record.manifest.id]
        const compatible = appVersion ? isPluginCompatible(record.manifest, appVersion) : true
        const enabled = record.enabled !== false && !stats?.health?.disabledReason
        const status = !compatible
          ? { label: t('不兼容'), color: 'red' }
          : stats?.health?.disabledReason
            ? { label: t('连续失败已禁用'), color: 'red' }
            : record.enabled === false
              ? { label: t('已停用'), color: 'gray' }
              : { label: t('正常'), color: 'chatbox-success' }
        const signerLabel = record.signerKeyId?.split(':')[0]?.slice(0, 24)
        const available = availableUpdates.get(record.manifest.id)
        const detailLabel = String(detailId === record.manifest.id ? t('收起') : t('权限与活动'))
        const checkUpdateKey = `check-update:${record.manifest.id}`
        const updatePackageKey = `update-package:${record.manifest.id}`
        const checkingThisPlugin = busyAction === checkUpdateKey || marketAction === checkUpdateKey
        const updatingThisPackage = busyAction === updatePackageKey
        const pluginActions: AdaptiveActionDescriptor[] = [
          {
            id: 'enabled',
            label: String(enabled ? t('停用插件') : t('启用插件')),
            priority: 95,
            collapseStrategy: 'keep',
            renderControl: () => (
              <Switch
                size="sm"
                label={enabled ? t('已启用') : t('已停用')}
                checked={enabled}
                onChange={(event) => togglePluginEnabled(record.manifest.id, event.currentTarget.checked)}
              />
            ),
          },
          ...(record.updateSource || record.source === 'marketplace'
            ? [
                {
                  id: 'check-update',
                  label: String(available ? t('查看更新') : t('检查更新')),
                  icon: IconRefresh,
                  priority: 50,
                  collapseStrategy: 'icon-then-overflow' as const,
                  disabled: blockingActionLoading,
                  renderControl: ({ presentation }: { presentation: 'labelled' | 'icon' }) =>
                    presentation === 'labelled' ? (
                      <Button
                        variant="default"
                        leftSection={<IconRefresh size={14} />}
                        loading={checkingThisPlugin}
                        disabled={blockingActionLoading && !checkingThisPlugin}
                        onClick={() => void checkOneUpdate(record)}
                      >
                        {available ? t('查看更新') : t('检查更新')}
                      </Button>
                    ) : (
                      <ActionIcon
                        size={44}
                        variant="default"
                        loading={checkingThisPlugin}
                        disabled={blockingActionLoading && !checkingThisPlugin}
                        aria-label={available ? t('查看更新') : t('检查更新')}
                        onClick={() => void checkOneUpdate(record)}
                      >
                        <IconRefresh size={18} />
                      </ActionIcon>
                    ),
                  menuAction: {
                    disabled: blockingActionLoading,
                    onSelect: () => void checkOneUpdate(record),
                  },
                },
              ]
            : []),
          {
            id: 'update-package',
            label: String(t('更新包')),
            icon: IconUpload,
            priority: 40,
            collapseStrategy: 'icon-then-overflow',
            disabled: busy,
            renderControl: ({ presentation }) =>
              presentation === 'labelled' ? (
                <Button
                  variant="default"
                  leftSection={<IconUpload size={14} />}
                  loading={updatingThisPackage}
                  disabled={busy && !updatingThisPackage}
                  onClick={() => openUpdatePackagePicker(updatePackageKey)}
                >
                  {t('更新包')}
                </Button>
              ) : (
                <ActionIcon
                  size={44}
                  variant="default"
                  loading={updatingThisPackage}
                  disabled={busy && !updatingThisPackage}
                  aria-label={t('更新包')}
                  onClick={() => openUpdatePackagePicker(updatePackageKey)}
                >
                  <IconUpload size={18} />
                </ActionIcon>
              ),
            menuAction: {
              disabled: busy,
              onSelect: () => openUpdatePackagePicker(updatePackageKey),
            },
          },
          {
            id: 'details',
            label: detailLabel,
            icon: IconShieldCheck,
            priority: 70,
            collapseStrategy: 'icon-then-overflow',
            renderControl: ({ presentation }) =>
              presentation === 'labelled' ? (
                <Button
                  variant="default"
                  leftSection={<IconShieldCheck size={15} />}
                  onClick={() => setDetailId(detailId === record.manifest.id ? null : record.manifest.id)}
                >
                  {detailLabel}
                </Button>
              ) : (
                <ActionIcon
                  size={44}
                  variant="default"
                  aria-label={detailLabel}
                  onClick={() => setDetailId(detailId === record.manifest.id ? null : record.manifest.id)}
                >
                  <IconShieldCheck size={18} />
                </ActionIcon>
              ),
            menuAction: {
              onSelect: () => setDetailId(detailId === record.manifest.id ? null : record.manifest.id),
            },
          },
          {
            id: 'open',
            label: String(t('打开')),
            icon: IconExternalLink,
            priority: 100,
            collapseStrategy: 'keep',
            disabled: !enabled || !compatible,
            renderControl: () => (
              <Button
                disabled={!enabled || !compatible}
                leftSection={<IconExternalLink size={16} />}
                onClick={() =>
                  void router.navigate({ to: '/plugin/$pluginId', params: { pluginId: record.manifest.id } })
                }
              >
                {t('打开')}
              </Button>
            ),
          },
          {
            id: 'uninstall',
            label: String(t('卸载插件')),
            icon: IconTrash,
            priority: 10,
            collapseStrategy: 'overflow',
            renderControl: () => (
              <ActionIcon
                size={44}
                color="red"
                variant="subtle"
                aria-label={t('卸载插件 {{name}}', { name: record.manifest.displayName })}
                onClick={() => setUninstallTarget(record)}
              >
                <IconTrash size={16} />
              </ActionIcon>
            ),
            menuAction: {
              onSelect: () => setUninstallTarget(record),
            },
          },
        ]
        return (
          <section id={`plugin-permissions-${record.manifest.id}`} key={record.manifest.id} className="local-model-queue-row">
            <Stack gap="sm">
              <Group justify="space-between" align="flex-start" wrap="wrap" gap="xs">
                <div style={{ flex: '1 1 190px', minWidth: 0 }}>
                  <Group gap={6} wrap="nowrap" align="center">
                    <IconPuzzle size={16} style={{ flexShrink: 0, color: 'var(--yachiyo-accent)' }} aria-hidden="true" />
                    <Text fw={650} lineClamp={1} title={record.manifest.displayName} style={{ minWidth: 0 }}>
                      {record.manifest.displayName}
                    </Text>
                  </Group>
                  <Text size="xs" c="dimmed" lineClamp={2} style={{ overflowWrap: 'anywhere' }}>
                    {record.manifest.id} · v{record.manifest.version} ·{' '}
                    {record.manifest.author?.name ?? t('作者未声明')}
                  </Text>
                  <Text size="xs" c="dimmed" lineClamp={2} style={{ overflowWrap: 'anywhere' }}>
                    {sourceLabel(t, record.source)} ·{' '}
                    {record.signatureVerified
                      ? t('签名者 {{signer}}', { signer: signerLabel ?? t('已验证') })
                      : t('无法验证作者与下载完整性')}
                  </Text>
                  <Text size="xs" c="dimmed" style={{ fontVariantNumeric: 'tabular-nums' }}>
                    {t('代码 {{codeSize}} · 数据 {{dataSize}}', {
                      codeSize: formatBytes(pluginCodeBytes(record)),
                      dataSize: formatBytes(stats?.dataBytes ?? 0),
                    })}
                  </Text>
                </div>
                <Group gap={6} wrap="wrap" justify="flex-end" style={{ flexShrink: 0 }}>
                  {available && (
                    <Badge color="chatbox-brand">{t('可更新至 v{{version}}', { version: available.version })}</Badge>
                  )}
                  <Badge color={status.color} variant="light" size="sm">
                    {status.label}
                  </Badge>
                  <Badge color={record.signatureVerified ? 'chatbox-success' : 'chatbox-warning'} variant="light" size="sm">
                    {record.signatureVerified ? t('已验签') : t('未签名')}
                  </Badge>
                </Group>
              </Group>
              {inAndroidAppShell ? (
                <AdaptiveActionCluster
                  className="yachiyo-plugin-card-actions"
                  ariaLabel={`${record.manifest.displayName} ${String(t('插件操作'))}`}
                  actions={pluginActions}
                />
              ) : (
                <Group gap="xs" justify="flex-end" wrap="wrap">
                  <Switch
                    size="sm"
                    label={enabled ? t('已启用') : t('已停用')}
                    checked={enabled}
                    onChange={(event) => togglePluginEnabled(record.manifest.id, event.currentTarget.checked)}
                  />
                  {(record.updateSource || record.source === 'marketplace') && (
                    <Button
                      size="compact-sm"
                      variant="default"
                      leftSection={<IconRefresh size={14} />}
                      loading={checkingThisPlugin}
                      disabled={blockingActionLoading && !checkingThisPlugin}
                      onClick={() => void checkOneUpdate(record)}
                    >
                      {available ? t('查看更新') : t('检查更新')}
                    </Button>
                  )}
                  <FileButton
                    accept=".zip,application/zip"
                    onChange={(file) => void installFromFile(file, updatePackageKey)}
                  >
                    {(props) => (
                      <Button
                        size="compact-sm"
                        variant="default"
                        leftSection={<IconUpload size={14} />}
                        loading={updatingThisPackage}
                        disabled={busy && !updatingThisPackage}
                        {...props}
                      >
                        {t('更新包')}
                      </Button>
                    )}
                  </FileButton>
                  <Button
                    size="compact-sm"
                    variant="default"
                    onClick={() => setDetailId(detailId === record.manifest.id ? null : record.manifest.id)}
                  >
                    {detailLabel}
                  </Button>
                  <Button
                    disabled={!enabled || !compatible}
                    size="compact-sm"
                    variant="default"
                    onClick={() =>
                      void router.navigate({ to: '/plugin/$pluginId', params: { pluginId: record.manifest.id } })
                    }
                  >
                    {t('打开')}
                  </Button>
                  <ActionIcon
                    color="red"
                    variant="subtle"
                    aria-label={t('卸载插件 {{name}}', { name: record.manifest.displayName })}
                    onClick={() => setUninstallTarget(record)}
                  >
                    <IconTrash size={16} />
                  </ActionIcon>
                </Group>
              )}
            </Stack>
            {detailId === record.manifest.id && (
              <PluginDetail record={record} onChanged={refresh} onError={(msg) => setError(msg)} />
            )}
          </section>
        )
      })}

      {marketplace === null && marketError ? (
        <section className="local-model-queue-row" data-testid="plugin-marketplace-error">
          <Stack gap="sm" align="center" py="md">
            <IconAlertTriangle size={28} stroke={1.6} style={{ color: 'var(--chatbox-tint-warning)' }} aria-hidden="true" />
            <Text fw={650} size="sm">
              {t('插件市场')}
            </Text>
            <Text
              size="xs"
              c="dimmed"
              role="alert"
              ta="center"
              style={{ maxWidth: 320, lineHeight: 1.55, overflowWrap: 'anywhere' }}
            >
              {marketError}
            </Text>
            <Button
              variant="default"
              leftSection={<IconRefresh size={16} />}
              loading={marketAction === 'browse-market'}
              onClick={() => void openMarketplace()}
            >
              {t('重试')}
            </Button>
          </Stack>
        </section>
      ) : null}

      {marketplace && (
        <section className="local-model-queue-row">
          <Stack gap="sm">
            <Group justify="space-between" align="center" wrap="nowrap">
              <Text fw={650}>{t('插件市场')}</Text>
              <Badge variant="light" style={{ flexShrink: 0 }}>
                {marketplace.length}
              </Badge>
            </Group>
            <TextInput
              value={marketSearch}
              onChange={(event) => setMarketSearch(event.currentTarget.value)}
              placeholder={t('搜索插件')}
              leftSection={<IconSearch size={16} />}
              rightSectionWidth={44}
              rightSection={
                marketSearch ? (
                  <ActionIcon
                    variant="subtle"
                    color="gray"
                    size={40}
                    aria-label={t('清除搜索')}
                    onClick={() => setMarketSearch('')}
                  >
                    <IconX size={16} />
                  </ActionIcon>
                ) : null
              }
              aria-label={t('搜索插件')}
            />
            {marketplace.length === 0 ? (
              <Text size="sm" c="dimmed">
                {t('市场暂时没有已验签的插件。')}
              </Text>
            ) : visibleMarketplace.length === 0 ? (
              <Stack align="center" gap="xs" py="md">
                <Text size="sm" c="dimmed">
                  {t('未找到匹配的插件')}
                </Text>
                <Button size="xs" variant="subtle" onClick={() => setMarketSearch('')}>
                  {t('清除搜索')}
                </Button>
              </Stack>
            ) : null}
            {visibleMarketplace.map((entry) => {
              const marketEntryKey = `install-market:${entry.id}:${entry.version}`
              const entryInstalled = installed.some(
                (record) => record.manifest.id === entry.id && record.manifest.version === entry.version,
              )
              return (
                <Group
                  key={`${entry.id}:${entry.version}`}
                  justify="space-between"
                  align="center"
                  wrap="wrap"
                  gap="sm"
                  style={{
                    paddingTop: 8,
                    borderTop: '1px solid var(--settings-line, var(--yachiyo-border))',
                  }}
                >
                  <div style={{ flex: '1 1 190px', minWidth: 0, overflowWrap: 'anywhere' }}>
                    <Text size="sm" fw={600}>
                      {entry.name}{' '}
                      <Text span size="xs" c="dimmed">
                        v{entry.version}
                      </Text>
                    </Text>
                    <Text size="xs" c="dimmed">
                      {entry.description}
                    </Text>
                  </div>
                  <Button
                    size="compact-sm"
                    leftSection={<IconDownload size={14} />}
                    loading={busyAction === marketEntryKey}
                    disabled={entryInstalled || (busy && busyAction !== marketEntryKey)}
                    onClick={() => void installMarketplaceEntry(entry, marketplaceUrl)}
                  >
                    {entryInstalled ? t('已安装') : t('安装')}
                  </Button>
                </Group>
              )
            })}
          </Stack>
        </section>
      )}

      <section className="local-model-queue-row">
        <Stack gap="xs">
          <details className="settings-inline-disclosure" style={{ borderTop: 0, paddingTop: 0 }}>
            <summary className="settings-inline-disclosure-summary">
              <Text span fw={650}>{t('高级与开发者安装')}</Text>
              <IconChevronDown size={18} className="settings-inline-disclosure-chevron" aria-hidden="true" />
            </summary>
            <Stack gap="sm" mt="sm">
              <Group align="flex-end" wrap="wrap" gap="xs">
                <TextInput
                  style={{ flex: '1 1 200px', minWidth: 0 }}
                  label={t('HTTPS 或 GitHub 地址')}
                  placeholder="https://github.com/owner/plugin"
                  value={sourceUrl}
                  onChange={(event) => setSourceUrl(event.currentTarget.value)}
                />
                <Button
                  leftSection={<IconBrandGithub size={15} />}
                  loading={busyAction === 'install-url'}
                  disabled={!sourceUrl.trim() || (busy && busyAction !== 'install-url')}
                  onClick={() => void installFromUrl()}
                >
                  {t('下载并检查')}
                </Button>
              </Group>
              <Group gap="xs" wrap="wrap">
                <FileButton accept=".zip,application/zip" onChange={(file) => void installFromFile(file, 'sideload')}>
                  {(props) => (
                    <Button
                      variant="default"
                      leftSection={<IconUpload size={15} />}
                      loading={busyAction === 'sideload'}
                      disabled={busy && busyAction !== 'sideload'}
                      {...props}
                    >
                      {t('从 ZIP 侧载')}
                    </Button>
                  )}
                </FileButton>
              </Group>
              <Group align="flex-end" gap="xs" wrap="wrap">
                <TextInput
                  style={{ flex: '1 1 220px', minWidth: 0 }}
                  label={t('插件市场地址')}
                  placeholder={DEFAULT_PLUGIN_MARKETPLACE_URL}
                  value={marketplaceUrl}
                  onChange={(event) => setMarketplaceUrl(event.currentTarget.value)}
                />
                <Button
                  variant="default"
                  leftSection={<IconRefresh size={15} />}
                  loading={marketAction === 'browse-market'}
                  disabled={!marketplaceUrl.trim() || (blockingActionLoading && marketAction !== 'browse-market')}
                  onClick={() => void openMarketplace()}
                >
                  {t('浏览插件市场')}
                </Button>
                <Button
                  variant="subtle"
                  color="gray"
                  disabled={blockingActionLoading}
                  onClick={() => {
                    setMarketplaceUrl(resetPluginMarketplaceUrl())
                    setMarketplace(null)
                  }}
                >
                  {t('恢复默认')}
                </Button>
              </Group>
            </Stack>
          </details>
        </Stack>
      </section>

      <AdaptiveModal
        opened={uninstallTarget !== null}
        onClose={() => setUninstallTarget(null)}
        title={t('卸载插件')}
        centered
        className="settings-surface"
      >
        {uninstallTarget && (
          <Stack gap="sm">
            <Text size="sm">
              {t('卸载“{{name}}”会删除所有版本的插件代码、插件数据、凭据和授权记录；为了安全追溯，活动审计会保留。', {
                name: uninstallTarget.manifest.displayName,
              })}
            </Text>
            <Text size="xs" c="dimmed">
              {t('如果只是暂时不使用，可以停用插件并保留数据。')}
            </Text>
            <AdaptiveModal.Actions>
              <Button variant="default" onClick={() => setUninstallTarget(null)}>
                {t('取消')}
              </Button>
              <Button
                variant="light"
                color="chatbox-brand"
                onClick={() => {
                  const targetId = uninstallTarget.manifest.id
                  void setEnabled(targetId, false)
                    .then(() => {
                      if (mountedRef.current) setUninstallTarget(null)
                    })
                    .catch((cause) => {
                      if (mountedRef.current) {
                        setError(pluginCenterErrorMessage(t, cause, t('插件安装失败，请检查插件包后重试。')))
                      }
                    })
                }}
              >
                {t('仅停用并保留数据')}
              </Button>
              <Button
                color="chatbox-error"
                loading={busyAction === `uninstall:${uninstallTarget.manifest.id}`}
                disabled={busy && busyAction !== `uninstall:${uninstallTarget.manifest.id}`}
                onClick={() => void uninstallPlugin(uninstallTarget).finally(() => setUninstallTarget(null))}
              >
                {t('删除并卸载')}
              </Button>
            </AdaptiveModal.Actions>
          </Stack>
        )}
      </AdaptiveModal>

      <AdaptiveModal
        opened={pendingConsent !== null}
        onClose={cancelInstall}
        title={updating ? t('更新插件') : t('安装插件')}
        centered
        className="settings-surface"
      >
        {manifest && (
          <Stack gap="sm">
            <div>
              <Text fw={650}>
                {manifest.displayName}{' '}
                <Text span size="sm" c="dimmed">
                  v{manifest.version}
                </Text>
              </Text>
              <Text size="sm" c="dimmed">
                {manifest.description}
              </Text>
            </div>
            {updating && (
              <Alert color="chatbox-brand" title={`v${updating.manifest.version} → v${manifest.version}`}>
                <Stack gap={4}>
                  <Text size="sm">{t('更新由你确认后才会安装，不会自动运行新代码。')}</Text>
                  {updateChanges?.capabilityChanges.added.map((capability) => (
                    <Text key={`added:${capability}`} size="xs" c="red">
                      {t('新增能力：{{capability}}，需要重新授权', {
                        capability: capabilityLabel(t, capability),
                      })}
                    </Text>
                  ))}
                  {updateChanges?.capabilityChanges.expandedDomains.map((domain) => (
                    <Text key={`domain:${domain}`} size="xs" c="red">
                      {t('新增联网域名：{{domain}}，网络授权将失效', { domain })}
                    </Text>
                  ))}
                  {(updateChanges?.capabilityChanges.removed.length ?? 0) > 0 && (
                    <Text size="xs" c="dimmed">
                      {t('移除能力：{{capabilities}}', {
                        capabilities: updateChanges?.capabilityChanges.removed
                          .map((item) => capabilityLabel(t, item))
                          .join('、'),
                      })}
                    </Text>
                  )}
                  <Text size="xs" c={updateChanges?.signerChanged ? 'red' : 'dimmed'}>
                    {t('发布者签名：{{status}}', {
                      status: updateChanges?.signerChanged ? t('已变化，原授权不会继承') : t('与当前版本一致'),
                    })}
                  </Text>
                  <Text size="xs" c="dimmed">
                    {t('设备控制授权无论能力是否变化都会撤销。')}
                  </Text>
                </Stack>
              </Alert>
            )}
            {!pendingConsent?.verified.signatureVerified && (
              <Alert color="chatbox-warning" variant="light" title={t('无法验证发布者')}>
                {pendingConsent?.verified.source === 'sideload'
                  ? t(
                      '无法验证这个插件来自它声称的作者，也无法确认它在传递过程中没有被替换。请只安装你能独立核对来源的文件。'
                    )
                  : t(
                      '无法验证这个插件来自它声称的作者，也无法确认它在下载过程中没有被替换。HTTPS 只保护连接，不证明作者身份。'
                    )}
              </Alert>
            )}
            {manifest.entry && (
              <Alert color="orange" title={t('此插件包含可执行代码')}>
                {t('插件脚本会在受限 Worker 中运行，但该环境不是独立虚拟机。只安装来源可信、用途明确的插件。')}
              </Alert>
            )}
            {manifest.capabilities.length > 0 ? (
              <Stack gap={6}>
                <Text size="sm" fw={600}>
                  {t('请求的能力')}
                </Text>
                {manifest.capabilities.map((capability) => {
                  const capabilityBlocked =
                    !isPluginCapabilityImplemented(capability.name) || capability.name === 'device' ||
                    (capability.name === 'linux-runtime' && (!pendingConsent || !isTrustedUbuntuPlugin(pendingConsent.verified)))
                  return (
                    <div key={capability.name}>
                      <Checkbox
                        label={capabilityLabel(t, capability.name)}
                        checked={!capabilityBlocked && granted.includes(capability.name)}
                        disabled={capabilityBlocked}
                        onChange={(event) => {
                          // React clears currentTarget after this callback; capture before the state updater runs.
                          const checked = event.currentTarget.checked
                          setGranted((previous) =>
                            checked
                              ? [...previous, capability.name]
                              : previous.filter((name) => name !== capability.name)
                          )
                        }}
                      />
                      <Text size="xs" c="dimmed" pl={30}>
                        {capability.reason}
                        {capability.domains
                          ? t(' · 域名: {{domains}}', { domains: capability.domains.join(', ') })
                          : ''}
                        {capability.name === 'sandbox'
                          ? t(' ·（可执行命令并修改共享 PRoot 系统镜像，仅向可信插件授权）')
                          : ''}
                        {capability.name === 'device'
                          ? t(' ·（安装后需在插件详情中单独授权，且仅支持已验签插件）')
                          : capabilityBlocked
                            ? t(' ·（当前版本尚未开放此第三方能力）')
                            : ''}
                      </Text>
                    </div>
                  )
                })}
              </Stack>
            ) : (
              <Text size="sm" c="dimmed">
                {t('此插件未请求任何能力。')}
              </Text>
            )}
            <AdaptiveModal.Actions>
              <Button variant="default" disabled={busyAction === 'confirm-install'} onClick={cancelInstall}>
                {t('取消')}
              </Button>
              <Button
                loading={busyAction === 'confirm-install'}
                disabled={busy && busyAction !== 'confirm-install'}
                onClick={() => {
                  setBusyAction('confirm-install')
                  void confirmInstall(granted)
                    .catch((confirmError) =>
                      setError(pluginCenterErrorMessage(t, confirmError, t('插件安装失败，请检查插件包后重试。')))
                    )
                    .finally(() => setBusyAction((current) => (current === 'confirm-install' ? null : current)))
                }}
              >
                {updating ? t('确认更新') : t('安装')}
              </Button>
            </AdaptiveModal.Actions>
          </Stack>
        )}
      </AdaptiveModal>
      <input
        ref={updatePackageInputRef}
        type="file"
        accept=".zip,application/zip"
        style={{ display: 'none' }}
        aria-hidden="true"
        tabIndex={-1}
        onChange={(event) => {
          const file = event.currentTarget.files?.[0] ?? null
          event.currentTarget.value = ''
          const key = updatePackageKeyRef.current
          if (file && key) void installFromFile(file, key)
        }}
      />
    </main>
  )
}
