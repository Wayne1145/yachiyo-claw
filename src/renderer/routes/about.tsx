import { Box, Button, Container, Divider, Image, Loader, Progress, Stack, Switch, Text, Title } from '@mantine/core'
import { YACHIYO_GITHUB_URL, YACHIYO_LATEST_RELEASE_URL, YACHIYO_RELEASES_URL } from '@shared/releases/yachiyo'
import { type AutoDownloadUpdateMode, DEFAULT_AUTO_DOWNLOAD_UPDATE } from '@shared/types/settings'
import { IconChevronRight, IconDownload, IconExternalLink, IconFileText, IconRefresh } from '@tabler/icons-react'
import { createFileRoute } from '@tanstack/react-router'
import { Fragment, type ReactElement, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AdaptiveSelect } from '@/components/AdaptiveSelect'
import { ScalableIcon } from '@/components/common/ScalableIcon'
import BrandGithub from '@/components/icons/BrandGithub'
import Page from '@/components/layout/Page'
import '@/components/settings/settings.css'
import { useIsSmallScreen } from '@/hooks/useScreenChange'
import platform from '@/platform'
import type { UpdateSourceMode } from '@/platform/native/yachiyo_update'
import { useSettingsStore } from '@/stores/settingsStore'
import {
  checkForUpdates,
  openUpdateInstallPermissionSettings,
  reopenUpdateDialog,
  requestInstallUpdate,
  retryUpdateAction,
  switchUpdateDownloadSource,
  useUpdateStore,
} from '@/stores/updateStore'

export const Route = createFileRoute('/about')({
  component: RouteComponent,
})

function RouteComponent() {
  const { t } = useTranslation()
  const isSmallScreen = useIsSmallScreen()
  const isMobile = platform.type === 'mobile'
  const buttonMinHeight = isMobile || isSmallScreen ? 44 : undefined

  const [appVersion, setAppVersion] = useState('')
  const autoUpdate = useSettingsStore((state) => state.autoUpdate)
  const autoDownloadUpdate = useSettingsStore((state) => state.autoDownloadUpdate ?? DEFAULT_AUTO_DOWNLOAD_UPDATE)
  const setSettings = useSettingsStore((state) => state.setSettings)

  const status = useUpdateStore((state) => state.status)
  const progress = useUpdateStore((state) => state.progress)
  const updateVersion = useUpdateStore((state) => state.version)
  const updateError = useUpdateStore((state) => state.error)
  const paused = useUpdateStore((state) => state.paused)
  const sourceMode = useUpdateStore((state) => state.sourceMode)
  const switchingSource = useUpdateStore((state) => state.switchingSource)

  useEffect(() => {
    let active = true
    void platform
      .getVersion?.()
      .then((value) => {
        if (active && value) setAppVersion(value)
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [])

  const handleUpdateRowClick = () => {
    if (status === 'available' || status === 'downloading' || status === 'checking') {
      if (isMobile) {
        reopenUpdateDialog()
      } else {
        void platform.openLink(updateVersion ? YACHIYO_LATEST_RELEASE_URL : YACHIYO_RELEASES_URL)
      }
      return
    }
    if (status === 'downloaded') {
      void requestInstallUpdate()
      return
    }
    if (status === 'permission-required') {
      void openUpdateInstallPermissionSettings()
      return
    }
    if (status === 'error') {
      void retryUpdateAction()
      return
    }
    void checkForUpdates({ manual: true })
  }

  const updateSubtitle = (() => {
    switch (status) {
      case 'checking':
        return String(t('正在检查更新…'))
      case 'available':
        if (paused) return String(t('下载已暂停 ({{progress}}%)', { progress }))
        return updateVersion
          ? String(t('发现新版本 v{{version}}', { version: updateVersion }))
          : String(t('发现新版本'))
      case 'downloading':
        return String(t('正在下载 {{progress}}%', { progress }))
      case 'downloaded':
        return updateVersion
          ? String(t('已就绪 v{{version}}', { version: updateVersion }))
          : String(t('安装包已就绪'))
      case 'permission-required':
        return String(t('需要安装权限'))
      case 'error':
        return updateError || String(t('检查更新失败'))
      case 'up-to-date':
        return String(t('已是最新版本'))
      default:
        return String(t('点击检查更新'))
    }
  })()

  const showProgress = status === 'downloading' || (status === 'available' && paused && progress > 0)

  const updateRight = (() => {
    if (status === 'checking') {
      return <Loader size={16} color="chatbox-brand" />
    }
    if (status === 'downloaded') {
      return (
        <Button
          size="xs"
          mih={buttonMinHeight}
          variant="filled"
          color="chatbox-brand"
          radius="xl"
          className="flex-shrink-0"
          leftSection={<ScalableIcon icon={IconRefresh} size={14} />}
          onClick={(event) => {
            event.stopPropagation()
            void requestInstallUpdate()
          }}
        >
          {isMobile ? t('安装更新') : t('Restart & Update')}
        </Button>
      )
    }
    if (status === 'available' || status === 'downloading' || status === 'permission-required') {
      const label =
        status === 'downloading'
          ? `${Math.max(0, Math.min(100, Math.round(progress)))}%`
          : status === 'permission-required'
            ? String(t('前往授权'))
            : paused
              ? String(t('继续下载'))
              : String(t('查看更新'))
      return (
        <div className="flex items-center space-x-2 flex-shrink-0">
          <span
            className="settings-nav-summary"
            data-tone={status === 'downloading' ? 'accent' : 'positive'}
          >
            {status !== 'downloading' && <span className="settings-nav-summary-dot" aria-hidden="true" />}
            <span className="settings-nav-summary-text">{label}</span>
          </span>
          <ScalableIcon icon={IconChevronRight} size={18} className="!text-inherit flex-shrink-0" />
        </div>
      )
    }
    return (
      <div className="flex items-center space-x-1.5 flex-shrink-0">
        <Text size="sm" c="chatbox-tertiary">
          {status === 'error' ? t('重试') : status === 'up-to-date' ? t('已是最新') : t('检查更新')}
        </Text>
        <ScalableIcon icon={IconChevronRight} size={18} className="!text-inherit flex-shrink-0" />
      </div>
    )
  })()

  return (
    <Page title={t('软件更新与关于')}>
      <Container
        size="md"
        p={0}
        className="settings-surface"
        style={{
          paddingBottom: 'calc(var(--flow-nav-height, 0px) + var(--mobile-safe-area-inset-bottom, 0px) + 24px)',
        }}
      >
        <Stack gap={isSmallScreen ? 'lg' : 'xl'} px={isSmallScreen ? 'sm' : 'md'} py="md">
          <div
            className={`flex items-center p-4 bg-chatbox-background-secondary ${isSmallScreen ? 'space-x-4' : 'space-x-5'}`}
            style={{
              borderRadius: 'var(--yachiyo-r-surface, 22px)',
              border: '1px solid var(--chatbox-border-primary)',
            }}
          >
            <Image
              h={isSmallScreen ? 64 : 84}
              w={isSmallScreen ? 64 : 84}
              radius="lg"
              className="flex-shrink-0"
              src="/yachiyo-avatar.png"
              alt="Yachiyo Claw"
            />
            <Stack flex={1} gap={4} style={{ minWidth: 0 }}>
              <Title order={4} lh={1.3} lineClamp={1} title={`Yachiyo Claw ${appVersion ? `v${appVersion}` : ''}`}>
                Yachiyo Claw {/\d/.test(appVersion) ? `(v${appVersion})` : ''}
              </Title>
              <Text size="sm" c="chatbox-secondary">
                {t('AI 对话与设备 Agent')}
              </Text>
              <Text size="xs" c="chatbox-tertiary">
                NewDreamStudio · GPL-3.0
              </Text>
            </Stack>
          </div>

          <Stack gap={8}>
            <Text size="xs" fw={600} c="chatbox-tertiary" px={8}>
              {t('软件更新')}
            </Text>
            <List>
              <Fragment key="software-update-row">
                <ListItem
                  icon={
                    status === 'downloading' ? (
                      <IconDownload className="w-full h-full" />
                    ) : (
                      <IconRefresh className="w-full h-full" />
                    )
                  }
                  title={String(t('软件更新'))}
                  subtitle={updateSubtitle}
                  onClick={status === 'downloaded' ? undefined : handleUpdateRowClick}
                  right={updateRight}
                />
                {showProgress && (
                  <Box px="md" pb="sm" aria-label={String(t('更新下载进度'))}>
                    <Progress value={progress} size="xs" radius="xl" color="chatbox-brand" animated={status === 'downloading'} />
                  </Box>
                )}
              </Fragment>

              <Box key="auto-check-update" px="md" py="sm">
                <Switch
                  label={t('启动时自动检查更新')}
                  description={t('应用启动后在后台静默检查官方新版本。')}
                  checked={autoUpdate}
                  onChange={(event) => setSettings({ autoUpdate: event.currentTarget.checked })}
                />
              </Box>

              <Box key="auto-download-update" px="md" py="sm">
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
                      setSettings({ autoDownloadUpdate: value as AutoDownloadUpdateMode })
                    }
                  }}
                />
              </Box>

              {isMobile ? (
                <Box key="update-download-source" px="md" py="sm">
                  <AdaptiveSelect
                    label={t('更新下载通道')}
                    value={sourceMode}
                    disabled={switchingSource}
                    data={[
                      { value: 'mirror', label: String(t('国内加速镜像（推荐）')) },
                      { value: 'direct', label: String(t('GitHub 官方直连')) },
                    ]}
                    onChange={(value) => {
                      if (value === 'mirror' || value === 'direct') {
                        void switchUpdateDownloadSource(value as UpdateSourceMode)
                      }
                    }}
                  />
                </Box>
              ) : null}
            </List>
          </Stack>

          <Stack gap={8}>
            <Text size="xs" fw={600} c="chatbox-tertiary" px={8}>
              {t('应用与开源信息')}
            </Text>
            <List>
              <ListItem
                key="github-repo"
                icon={<BrandGithub className="w-full h-full" />}
                title={String(t('Github'))}
                link={YACHIYO_GITHUB_URL}
                value="Wayne1145/yachiyo-claw"
              />
              <ListItem
                key="github-releases"
                icon={<IconFileText className="w-full h-full" />}
                title="GitHub Releases"
                subtitle={String(t('手动备用下载'))}
                link={updateVersion ? YACHIYO_LATEST_RELEASE_URL : YACHIYO_RELEASES_URL}
                right={<ScalableIcon icon={IconExternalLink} size={18} className="!text-inherit flex-shrink-0" />}
              />
            </List>
          </Stack>
        </Stack>
      </Container>
    </Page>
  )
}

function List(props: { children: Array<ReactElement | null> }) {
  const items = props.children.filter((child): child is ReactElement => Boolean(child))
  return (
    <Stack
      gap={0}
      className="bg-chatbox-background-secondary overflow-hidden"
      style={{
        borderRadius: 'var(--yachiyo-r-surface, 22px)',
        border: '1px solid var(--chatbox-border-primary)',
      }}
    >
      {items.map((child, index) => (
        <Fragment key={child.key ?? String(index)}>
          {child}
          {index !== items.length - 1 && <Divider />}
        </Fragment>
      ))}
    </Stack>
  )
}

function ListItem({
  icon,
  title,
  subtitle,
  link,
  onClick,
  value,
  right,
}: {
  icon: ReactElement
  title: string
  subtitle?: string
  link?: string
  onClick?: () => void
  value?: string
  right?: ReactElement
}) {
  const interactive = Boolean(link || onClick)
  const content = (
    <>
      <Box w={20} h={20} className="flex-shrink-0" c="chatbox-primary">
        {icon}
      </Box>
      <div className="flex-1 text-left" style={{ minWidth: 0 }}>
        <Text size="sm" fw={550} c="chatbox-primary" truncate>
          {title}
        </Text>
        {subtitle && (
          <Text size="xs" c="chatbox-tertiary" style={{ lineHeight: 1.4, overflowWrap: 'anywhere' }}>
            {subtitle}
          </Text>
        )}
      </div>

      {right ? (
        right
      ) : (
        <>
          {value && (
            <Text size="sm" c="chatbox-tertiary" truncate style={{ maxWidth: '48%' }}>
              {value}
            </Text>
          )}
          {interactive && <ScalableIcon icon={IconChevronRight} size={18} className="!text-inherit flex-shrink-0" />}
        </>
      )}
    </>
  )

  if (interactive) {
    return (
      <button
        type="button"
        className="flex w-full items-center space-x-3 border-0 bg-transparent px-4 py-3 text-left text-chatbox-tint-tertiary cursor-pointer active:bg-chatbox-background-tertiary/40 transition-colors"
        style={{ minHeight: 52 }}
        onClick={() => {
          if (onClick) {
            onClick()
          } else if (link) {
            void platform.openLink(link)
          }
        }}
      >
        {content}
      </button>
    )
  }

  return (
    <div
      className="flex w-full items-center space-x-3 px-4 py-3 text-chatbox-tint-tertiary"
      style={{ minHeight: 52 }}
    >
      {content}
    </div>
  )
}
