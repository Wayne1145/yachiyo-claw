import { Button, Group, Loader, Progress, Stack, Text } from '@mantine/core'
import {
  IconArrowsExchange,
  IconBolt,
  IconCheck,
  IconDownload,
  IconPlayerPause,
  IconShieldCheck,
  IconWorld,
  IconX,
} from '@tabler/icons-react'
import { type CSSProperties, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import platform from '@/platform'
import { router } from '@/router'
import { add as addToast } from '@/stores/toastActions'
import {
  cancelUpdateDownload,
  downloadUpdate,
  formatUpdateBytes,
  formatUpdateEta,
  formatUpdatePackageSummary,
  formatUpdateRouteSummary,
  formatUpdateSpeed,
  getUpdateDialogCopy,
  openUpdateInstallPermissionSettings,
  parseUntrustedHttpsHref,
  pauseUpdateDownload,
  refreshUpdateDownloadSource,
  requestInstallUpdate,
  retryUpdateAction,
  sanitizeUpdateExternalHref,
  selectUpdateApkVariant,
  switchUpdateDownloadSource,
  useUpdateStore,
} from '@/stores/updateStore'

const GLASS_CARD_STYLE: CSSProperties = {
  borderRadius: 'var(--yachiyo-r-control, 14px)',
  border: '1px solid var(--chatbox-border-primary)',
  background: 'var(--flow-group-fill, var(--chatbox-background-secondary))',
  padding: '10px 12px',
  WebkitTapHighlightColor: 'transparent',
}

const NOTES_PANEL_STYLE: CSSProperties = {
  ...GLASS_CARD_STYLE,
  padding: '12px 14px',
  maxHeight: 230,
  overflowY: 'auto',
  overflowX: 'hidden',
  fontSize: 13,
  lineHeight: 1.6,
  color: 'var(--chatbox-tint-primary)',
  wordBreak: 'break-word',
}

const ACTION_BUTTON_STYLE: CSSProperties = {
  WebkitTapHighlightColor: 'transparent',
  minHeight: 44,
}

export function MobileUpdateDialog() {
  const { t, i18n } = useTranslation()
  const status = useUpdateStore((state) => state.status)
  const progress = useUpdateStore((state) => state.progress)
  const bytesDownloaded = useUpdateStore((state) => state.bytesDownloaded)
  const bytesTotal = useUpdateStore((state) => state.bytesTotal)
  const bytesPerSecond = useUpdateStore((state) => state.bytesPerSecond)
  const version = useUpdateStore((state) => state.version)
  const error = useUpdateStore((state) => state.error)
  const notes = useUpdateStore((state) => state.notes)
  const apk = useUpdateStore((state) => state.apk)
  const variants = useUpdateStore((state) => state.variants)
  const sourceMode = useUpdateStore((state) => state.sourceMode)
  const activeSourceKind = useUpdateStore((state) => state.activeSourceKind)
  const activeSourceHost = useUpdateStore((state) => state.activeSourceHost)
  const switchingSource = useUpdateStore((state) => state.switchingSource)
  const paused = useUpdateStore((state) => state.paused)
  const dismissedVersion = useUpdateStore((state) => state.dismissedVersion)
  const dialogOpen = useUpdateStore((state) => state.dialogOpen)
  const dismiss = useUpdateStore((state) => state.dismiss)
  const visibleStatus = ['available', 'downloading', 'downloaded', 'permission-required', 'error'].includes(status)
  const opened =
    platform.type === 'mobile' &&
    (dialogOpen || (Boolean(version) && dismissedVersion !== version && visibleStatus))
  const [pendingExternalLink, setPendingExternalLink] = useState<{ url: string; host: string } | null>(null)

  useEffect(() => {
    if (opened) {
      void refreshUpdateDownloadSource()
    } else {
      setPendingExternalLink(null)
    }
  }, [opened])

  const copy = getUpdateDialogCopy(i18n.language)
  const route = formatUpdateRouteSummary(sourceMode, activeSourceKind, activeSourceHost, i18n.language)
  const packageSummary = formatUpdatePackageSummary(apk, i18n.language)
  const speedText = formatUpdateSpeed(bytesPerSecond)
  const remainingBytes = Math.max(0, bytesTotal - bytesDownloaded)
  const etaText = status === 'downloading' ? formatUpdateEta(remainingBytes, bytesPerSecond, i18n.language) : ''
  const transferredLine =
    bytesDownloaded > 0 && bytesTotal > 0
      ? `${formatUpdateBytes(bytesDownloaded)} / ${formatUpdateBytes(bytesTotal)}`
      : bytesDownloaded > 0
        ? formatUpdateBytes(bytesDownloaded)
        : ''
  const title =
    status === 'checking'
      ? t('检查软件更新')
      : status === 'up-to-date'
        ? t('已是最新版本')
        : status === 'error' && !version
          ? t('检查更新失败')
          : version
            ? t('发现新版本 v{{version}}', { version })
            : t('软件更新')

  const leadCopy =
    status === 'checking'
      ? t('正在检测最新官方版本与最快下载线路…')
      : status === 'up-to-date'
        ? t('当前已安装最新正式版本，无需更新。')
        : status === 'permission-required'
          ? copy.permissionLead
          : status === 'downloading'
            ? copy.downloadingLead
            : status === 'downloaded'
              ? copy.downloadedLead
              : status === 'error'
                ? copy.errorLead
                : copy.availableLead

  const showRouteControls = status === 'available' || status === 'downloading' || status === 'error'
  const showProgressBar = status === 'downloading' || (status === 'available' && paused && progress > 0)

  const handleDismiss = () => {
    const shouldHintReentry =
      status === 'available' ||
      status === 'downloading' ||
      status === 'downloaded' ||
      status === 'permission-required' ||
      status === 'error'
    dismiss()
    if (shouldHintReentry) {
      addToast(String(t('可随时在「设置顶部 · 软件更新」或长按底栏「设置」继续更新')))
    }
  }

  const handleOpenDownloads = () => {
    dismiss()
    void router.navigate({ to: '/settings/downloads' })
  }

  const actionButtons = (
    <>
      {status === 'up-to-date' ? (
        <Button radius="xl" style={ACTION_BUTTON_STYLE} onClick={dismiss}>
          {t('知道了')}
        </Button>
      ) : (
        <Button variant="default" radius="xl" style={ACTION_BUTTON_STYLE} onClick={handleDismiss}>
          {status === 'downloading'
            ? copy.backgroundAction
            : status === 'checking'
              ? t('后台检查')
              : t('稍后')}
        </Button>
      )}
      {status === 'available' && (
        <>
          {paused && (
            <Button
              variant="subtle"
              color="chatbox-error"
              radius="xl"
              style={ACTION_BUTTON_STYLE}
              leftSection={<IconX size={15} />}
              onClick={() => void cancelUpdateDownload()}
            >
              {t('取消下载')}
            </Button>
          )}
          <Button radius="xl" style={ACTION_BUTTON_STYLE} onClick={() => void downloadUpdate()}>
            {paused ? copy.resumeAction : t('下载更新')}
          </Button>
        </>
      )}
      {status === 'downloading' && (
        <>
          <Button
            variant="subtle"
            color="chatbox-error"
            radius="xl"
            style={ACTION_BUTTON_STYLE}
            leftSection={<IconX size={15} />}
            onClick={() => void cancelUpdateDownload()}
          >
            {t('取消下载')}
          </Button>
          <Button
            variant="default"
            radius="xl"
            style={ACTION_BUTTON_STYLE}
            leftSection={<IconDownload size={15} />}
            onClick={handleOpenDownloads}
          >
            {copy.openDownloadsAction}
          </Button>
          <Button
            variant="light"
            radius="xl"
            style={ACTION_BUTTON_STYLE}
            leftSection={<IconPlayerPause size={15} />}
            onClick={() => void pauseUpdateDownload()}
          >
            {copy.pauseAction}
          </Button>
        </>
      )}
      {status === 'downloaded' && (
        <Button radius="xl" style={ACTION_BUTTON_STYLE} onClick={() => void requestInstallUpdate()}>
          {t('安装更新')}
        </Button>
      )}
      {status === 'permission-required' && (
        <Button radius="xl" style={ACTION_BUTTON_STYLE} onClick={() => void openUpdateInstallPermissionSettings()}>
          {t('前往授权')}
        </Button>
      )}
      {status === 'error' && (
        <Button radius="xl" style={ACTION_BUTTON_STYLE} onClick={() => void retryUpdateAction()}>
          {t('重试')}
        </Button>
      )}
    </>
  )

  return (
    <AdaptiveModal
      opened={opened}
      onClose={handleDismiss}
      title={title}
      centered
      size="md"
      className="settings-surface"
    >
      <Stack gap="sm">
        <Text size="sm" c="chatbox-secondary" style={{ lineHeight: 1.5 }}>
          {leadCopy}
        </Text>

        {status === 'checking' && (
          <div data-glass="card" style={GLASS_CARD_STYLE}>
            <Group gap="sm" wrap="nowrap" align="center">
              <Loader size="sm" color="chatbox-brand" />
              <Text size="xs" c="chatbox-secondary" style={{ lineHeight: 1.45 }}>
                {t('正在并行测速并核验官方发布信息…')}
              </Text>
            </Group>
          </div>
        )}

        {status === 'up-to-date' && (
          <div data-glass="card" style={GLASS_CARD_STYLE}>
            <Group gap="sm" wrap="nowrap" align="center">
              <span
                aria-hidden="true"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  width: 28,
                  height: 28,
                  borderRadius: 999,
                  flexShrink: 0,
                  background: 'var(--settings-positive-soft, rgba(31, 122, 76, 0.12))',
                  color: 'var(--settings-positive, #1f7a4c)',
                }}
              >
                <IconCheck size={16} />
              </span>
              <Text size="xs" fw={600} c="chatbox-primary" style={{ lineHeight: 1.45 }}>
                {t('当前已是最新版本')}
              </Text>
            </Group>
          </div>
        )}

        {packageSummary && (
          <Stack gap={6}>
            <Group justify="space-between" gap="xs" wrap="wrap" style={{ paddingLeft: 2, paddingRight: 2 }}>
              <Text size="xs" c="chatbox-tertiary">
                {copy.packageLabel}
              </Text>
              <Text size="xs" fw={600} c="chatbox-secondary" style={{ fontVariantNumeric: 'tabular-nums' }}>
                {packageSummary}
              </Text>
            </Group>
            {status === 'available' && !paused && variants.length > 1 && (
              <Group gap={6} wrap="wrap">
                {variants.slice(0, 3).map((variant) => {
                  const selected = apk?.url === variant.url
                  return (
                    <Button
                      key={variant.url}
                      size="compact-sm"
                      radius="xl"
                      variant={selected ? 'light' : 'default'}
                      color={selected ? 'chatbox-brand' : undefined}
                      style={{ minHeight: 44, WebkitTapHighlightColor: 'transparent' }}
                      onClick={() => selectUpdateApkVariant(variant.url)}
                    >
                      {formatUpdatePackageSummary(variant, i18n.language)}
                    </Button>
                  )
                })}
              </Group>
            )}
          </Stack>
        )}

        {showRouteControls && (
          <div data-glass="card" style={GLASS_CARD_STYLE}>
            <Group justify="space-between" align="center" gap="xs" wrap="wrap">
              <Group gap={8} wrap="nowrap" align="center" style={{ flex: '1 1 170px', minWidth: 0 }}>
                <span
                  aria-hidden="true"
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    width: 30,
                    height: 30,
                    borderRadius: 999,
                    flexShrink: 0,
                    background: route.isMirror
                      ? 'var(--chatbox-background-brand-secondary)'
                      : 'var(--chatbox-background-tertiary)',
                    color: route.isMirror ? 'var(--chatbox-tint-brand)' : 'var(--chatbox-tint-secondary)',
                  }}
                >
                  {route.isMirror ? <IconBolt size={16} /> : <IconWorld size={16} />}
                </span>
                <Stack gap={1} style={{ minWidth: 0, flex: 1 }}>
                  <Text size="xs" fw={650} c="chatbox-primary" truncate>
                    {route.title}
                  </Text>
                  <Text size="xs" c="chatbox-tertiary" style={{ lineHeight: 1.35, overflowWrap: 'anywhere' }}>
                    {route.detail}
                  </Text>
                </Stack>
              </Group>
              <Button
                size="compact-sm"
                variant="default"
                radius="xl"
                loading={switchingSource}
                leftSection={<IconArrowsExchange size={14} />}
                style={{
                  flexShrink: 0,
                  minHeight: 44,
                  WebkitTapHighlightColor: 'transparent',
                }}
                onClick={() => void switchUpdateDownloadSource()}
              >
                {switchingSource ? copy.switchingRoute : route.switchLabel}
              </Button>
            </Group>
          </div>
        )}

        {notes && (
          <Stack gap={4}>
            <Text fw={600} size="sm">
              {t('更新日志')}
            </Text>
            <div data-glass="card" className="mobile-update-notes" style={NOTES_PANEL_STYLE}>
              <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                components={{
                  h1: ({ children }) => (
                    <h3 style={{ fontSize: 15, fontWeight: 650, margin: '8px 0 6px', lineHeight: 1.35 }}>{children}</h3>
                  ),
                  h2: ({ children }) => (
                    <h4 style={{ fontSize: 14, fontWeight: 650, margin: '8px 0 5px', lineHeight: 1.35 }}>{children}</h4>
                  ),
                  h3: ({ children }) => (
                    <h5 style={{ fontSize: 13.5, fontWeight: 600, margin: '6px 0 4px', lineHeight: 1.4 }}>
                      {children}
                    </h5>
                  ),
                  p: ({ children }) => <p style={{ margin: '0 0 8px', lineHeight: 1.6 }}>{children}</p>,
                  ul: ({ children }) => (
                    <ul style={{ margin: '4px 0 8px', paddingLeft: 18, listStyleType: 'disc' }}>{children}</ul>
                  ),
                  ol: ({ children }) => (
                    <ol style={{ margin: '4px 0 8px', paddingLeft: 18, listStyleType: 'decimal' }}>{children}</ol>
                  ),
                  li: ({ children }) => <li style={{ margin: '3px 0', lineHeight: 1.55 }}>{children}</li>,
                  code: ({ children }) => (
                    <code
                      style={{
                        fontSize: 12,
                        padding: '1px 5px',
                        borderRadius: 6,
                        background: 'var(--chatbox-background-tertiary)',
                      }}
                    >
                      {children}
                    </code>
                  ),
                  pre: ({ children }) => (
                    <pre
                      style={{
                        overflowX: 'auto',
                        margin: '6px 0',
                        padding: '8px 10px',
                        borderRadius: 10,
                        background: 'var(--chatbox-background-tertiary)',
                        fontSize: 12,
                        lineHeight: 1.5,
                      }}
                    >
                      {children}
                    </pre>
                  ),
                  table: ({ children }) => (
                    <div style={{ overflowX: 'auto', margin: '6px 0' }}>
                      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>{children}</table>
                    </div>
                  ),
                  th: ({ children }) => (
                    <th
                      style={{
                        textAlign: 'left',
                        padding: '5px 8px',
                        borderBottom: '1px solid var(--chatbox-border-primary)',
                        fontWeight: 600,
                      }}
                    >
                      {children}
                    </th>
                  ),
                  td: ({ children }) => (
                    <td style={{ padding: '5px 8px', borderBottom: '1px solid var(--chatbox-border-primary)' }}>
                      {children}
                    </td>
                  ),
                  // Allowlisted official repo HTTPS links open directly; other HTTPS links require explicit
                  // full-host confirmation; non-HTTPS schemes (intent:, javascript:, file:, http:) render plain text.
                  a: ({ href, children }) => {
                    const trustedHref = sanitizeUpdateExternalHref(href)
                    if (trustedHref) {
                      return (
                        <a
                          href={trustedHref}
                          style={{
                            color: 'var(--chatbox-tint-brand)',
                            textDecoration: 'underline',
                            textUnderlineOffset: 2,
                          }}
                          onClick={(event) => {
                            event.preventDefault()
                            void platform.openLink(trustedHref)
                          }}
                        >
                          {children}
                        </a>
                      )
                    }
                    const externalHttps = parseUntrustedHttpsHref(href)
                    if (!externalHttps) return <span>{children}</span>
                    return (
                      <a
                        href={externalHttps.url}
                        style={{
                          color: 'var(--chatbox-tint-secondary)',
                          textDecoration: 'underline',
                          textDecorationStyle: 'dashed',
                          textUnderlineOffset: 2,
                        }}
                        onClick={(event) => {
                          event.preventDefault()
                          setPendingExternalLink(externalHttps)
                        }}
                      >
                        {children}
                      </a>
                    )
                  },
                }}
              >
                {notes}
              </ReactMarkdown>
            </div>
            {pendingExternalLink && (
              <div data-glass="card" style={GLASS_CARD_STYLE}>
                <Stack gap={6}>
                  <Text size="xs" fw={650} c="chatbox-primary">
                    {copy.externalLinkConfirmTitle}
                  </Text>
                  <Text size="xs" c="chatbox-secondary" style={{ lineHeight: 1.45, overflowWrap: 'anywhere' }}>
                    {copy.externalLinkConfirmHint} <strong>{pendingExternalLink.host}</strong>
                  </Text>
                  <Text size="xs" c="chatbox-tertiary" style={{ fontSize: 11, overflowWrap: 'anywhere' }}>
                    {pendingExternalLink.url}
                  </Text>
                  <Group justify="flex-end" gap="xs" wrap="wrap">
                    <Button
                      size="compact-sm"
                      variant="default"
                      radius="xl"
                      style={{ minHeight: 44, WebkitTapHighlightColor: 'transparent' }}
                      onClick={() => setPendingExternalLink(null)}
                    >
                      {copy.externalLinkCancelAction}
                    </Button>
                    <Button
                      size="compact-sm"
                      variant="light"
                      radius="xl"
                      style={{ minHeight: 44, WebkitTapHighlightColor: 'transparent' }}
                      onClick={() => {
                        const targetUrl = pendingExternalLink.url
                        setPendingExternalLink(null)
                        void platform.openLink(targetUrl)
                      }}
                    >
                      {copy.externalLinkOpenAction}
                    </Button>
                  </Group>
                </Stack>
              </div>
            )}
          </Stack>
        )}

        {showProgressBar && (
          <div data-glass="card" style={GLASS_CARD_STYLE}>
            <Stack gap={6}>
              <Group justify="space-between" align="center" gap="xs" wrap="nowrap">
                <Text size="xs" fw={600} c="chatbox-primary" style={{ fontVariantNumeric: 'tabular-nums' }}>
                  {paused ? copy.pausedLabel : t('正在下载 {{progress}}%', { progress })}
                </Text>
                {speedText && status === 'downloading' && (
                  <Text size="xs" fw={650} c="chatbox-brand" style={{ fontVariantNumeric: 'tabular-nums' }}>
                    {speedText}
                  </Text>
                )}
              </Group>
              <Progress
                value={progress}
                animated={status === 'downloading'}
                radius="xl"
                size="md"
                color="chatbox-brand"
              />
              <Group justify="space-between" align="center" gap="xs" wrap="wrap">
                <Text size="xs" c="chatbox-tertiary" style={{ fontVariantNumeric: 'tabular-nums' }}>
                  {transferredLine || (status === 'downloading' ? copy.probingMirror : '')}
                </Text>
                {etaText && (
                  <Text size="xs" c="chatbox-tertiary" style={{ fontVariantNumeric: 'tabular-nums' }}>
                    {etaText}
                  </Text>
                )}
              </Group>
            </Stack>
          </div>
        )}

        {status === 'error' && (
          <Text size="xs" c="chatbox-error" style={{ overflowWrap: 'anywhere' }}>
            {error || copy.genericError}
          </Text>
        )}

        <Group gap={5} wrap="nowrap" align="center" style={{ paddingLeft: 2, paddingRight: 2 }}>
          <IconShieldCheck size={13} style={{ flexShrink: 0, color: 'var(--chatbox-tint-tertiary)' }} />
          <Text size="xs" c="chatbox-tertiary" style={{ fontSize: 11, lineHeight: 1.4 }}>
            {copy.verifiedFooter}
          </Text>
        </Group>

        <AdaptiveModal.Actions>{actionButtons}</AdaptiveModal.Actions>
      </Stack>
    </AdaptiveModal>
  )
}
