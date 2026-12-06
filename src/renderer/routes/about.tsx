import {
  Anchor,
  Box,
  Button,
  Container,
  Divider,
  Flex,
  Image,
  Progress,
  Stack,
  Text,
  Title,
} from '@mantine/core'
import {
  IconChevronRight,
  IconFileText,
  IconRefresh,
} from '@tabler/icons-react'
import { createFileRoute } from '@tanstack/react-router'
import { Fragment, type ReactElement } from 'react'
import { useTranslation } from 'react-i18next'
import { YACHIYO_GITHUB_URL, YACHIYO_LATEST_RELEASE_URL, YACHIYO_RELEASES_URL } from '@shared/releases/yachiyo'
import { ScalableIcon } from '@/components/common/ScalableIcon'
import BrandGithub from '@/components/icons/BrandGithub'
import Page from '@/components/layout/Page'
import { useIsSmallScreen } from '@/hooks/useScreenChange'
import useVersion from '@/hooks/useVersion'
import platform from '@/platform'
import {
  checkForUpdates,
  openUpdateInstallPermissionSettings,
  requestInstallUpdate,
  reopenUpdateDialog,
  useUpdateStore,
} from '@/stores/updateStore'

export const Route = createFileRoute('/about')({
  component: RouteComponent,
})

function RouteComponent() {
  const { t } = useTranslation()
  const version = useVersion()
  const isSmallScreen = useIsSmallScreen()

  return (
    <Page title={t('About')}>
      <Container
        size="md"
        p={0}
        style={{
          paddingBottom: 'calc(var(--flow-nav-height, 0px) + var(--mobile-safe-area-inset-bottom, 0px) + 24px)',
        }}
      >
        <Stack gap={isSmallScreen ? 'lg' : 'xxl'} px={isSmallScreen ? 'sm' : 'md'} py={isSmallScreen ? 'md' : 'md'}>
          <Flex
            gap={isSmallScreen ? 'md' : 'xl'}
            p="md"
            align="center"
            className="bg-chatbox-background-secondary"
            style={{
              borderRadius: 'var(--yachiyo-r-surface, 18px)',
              border: '1px solid var(--chatbox-border-primary)',
            }}
          >
            <Image
              h={isSmallScreen ? 68 : 96}
              w={isSmallScreen ? 68 : 96}
              radius="lg"
              className="flex-shrink-0"
              src="/yachiyo-avatar.png"
              alt="Yachiyo Claw"
            />
            <Stack flex={1} gap={4} style={{ minWidth: 0 }}>
              <Flex justify="space-between" align="center" wrap="wrap" gap={isSmallScreen ? 'xs' : 'sm'} rowGap="xs">
                <Title order={5} lh={1.4} lineClamp={1} title={`Yachiyo Claw v${version.version}`}>
                  Yachiyo Claw {/\d/.test(version.version) ? `(v${version.version})` : ''}
                </Title>

                <UpdateSection needCheckUpdate={version.needCheckUpdate} />
              </Flex>
              <Text size="sm">{t('Android-first AI chat and local device agent')}</Text>
              <Text size="xs" c="chatbox-tertiary">
                NewDreamStudio · GPL-3.0
              </Text>
            </Stack>
          </Flex>

          <List>
            <ListItem
              icon={<BrandGithub className="w-full h-full" />}
              title={t('Github')}
              link={YACHIYO_GITHUB_URL}
              value="Wayne1145/yachiyo-claw"
            />
            <ListItem
              icon={<IconFileText className="w-full h-full" />}
              title={t('Changelog')}
              link={YACHIYO_RELEASES_URL}
            />
          </List>
        </Stack>
      </Container>
    </Page>
  )
}

/**
 * Update section in the About page hero.
 * Desktop: check button, progress bar, error/retry, restart & install.
 * Mobile: "New version available" hint linking to app store.
 */
function UpdateSection({ needCheckUpdate }: { needCheckUpdate: boolean }) {
  if (platform.type === 'mobile') {
    return <DesktopUpdateSection />
  }

  // Mobile and Web both use external link
  return <MobileUpdateHint needCheckUpdate={needCheckUpdate} />
}

function MobileUpdateHint({ needCheckUpdate }: { needCheckUpdate: boolean }) {
  const { t } = useTranslation()

  if (needCheckUpdate) {
    return (
      <Button
        size="xs"
        variant="light"
        color="chatbox-brand"
        radius="xl"
        className="flex-shrink-0"
        onClick={() => platform.openLink(YACHIYO_LATEST_RELEASE_URL)}
      >
        {t('New version available')}
      </Button>
    )
  }

  return (
    <Button
      size="xs"
      variant="default"
      radius="xl"
      className="flex-shrink-0"
      onClick={() => platform.openLink(YACHIYO_RELEASES_URL)}
    >
      {t('Check Update')}
    </Button>
  )
}

function DesktopUpdateSection() {
  const { t } = useTranslation()
  const status = useUpdateStore((s) => s.status)
  const progress = useUpdateStore((s) => s.progress)
  const updateVersion = useUpdateStore((s) => s.version)

  const handleCheck = checkForUpdates
  const handleInstall = requestInstallUpdate

  switch (status) {
    case 'checking':
      return (
        <Button size="xs" variant="default" radius="xl" className="flex-shrink-0" loading>
          {t('Checking...')}
        </Button>
      )

    case 'available':
      if (platform.type === 'mobile') {
        return (
          <Button size="xs" variant="light" radius="xl" onClick={reopenUpdateDialog}>
            {t('Download Update')} {updateVersion ? `(v${updateVersion})` : ''}
          </Button>
        )
      }
      return (
        <Text size="xs" c="chatbox-brand" ta="right">
          {`${t('New version available')}${updateVersion ? ` v${updateVersion}` : ''}`}
        </Text>
      )

    case 'downloading':
      return (
        <Stack gap={4} flex={1} maw={200}>
          <Text size="xs" c="chatbox-brand" ta="right">
            {status === 'downloading'
              ? `${t('Downloading...')} ${progress}%`
              : `${t('New version available')}${updateVersion ? ` v${updateVersion}` : ''}`}
          </Text>
          {status === 'downloading' && <Progress value={progress} size="xs" color="chatbox-brand" animated />}
        </Stack>
      )

    case 'downloaded':
      return (
        <Button
          size="xs"
          variant="filled"
          color="chatbox-brand"
          radius="xl"
          className="flex-shrink-0"
          leftSection={<ScalableIcon icon={IconRefresh} size={14} />}
          onClick={() => void handleInstall()}
        >
          {platform.type === 'mobile' ? t('Install Update') : t('Restart & Update')}
          {updateVersion ? ` (v${updateVersion})` : ''}
        </Button>
      )

    case 'permission-required':
      return (
        <Button size="xs" variant="light" radius="xl" onClick={() => void openUpdateInstallPermissionSettings()}>
          {t('Open Settings')}
        </Button>
      )

    case 'error':
      return (
        <Stack gap={2} align="flex-end" className="flex-shrink-0">
          <Flex gap="xs" align="center">
            <Text size="xs" c="chatbox-error">
              {t('Update failed')}
            </Text>
            <Button size="xs" variant="default" radius="xl" onClick={() => void handleCheck()}>
              {t('Retry')}
            </Button>
          </Flex>
          <Anchor
            size="xs"
            c="chatbox-tertiary"
            onClick={() => platform.openLink(YACHIYO_RELEASES_URL)}
          >
            {t('Download from official site')}
          </Anchor>
        </Stack>
      )

    case 'up-to-date':
      return (
        <Text size="xs" c="chatbox-tertiary" className="flex-shrink-0">
          {t('Already up to date')}
        </Text>
      )

    default:
      return (
        <Button size="xs" variant="default" radius="xl" className="flex-shrink-0" onClick={() => void handleCheck()}>
          {t('Check Update')}
        </Button>
      )
  }
}

function List(props: { children: ReactElement[] }) {
  return (
    <Stack
      gap={0}
      className="bg-chatbox-background-secondary overflow-hidden"
      style={{
        borderRadius: 'var(--yachiyo-r-surface, 18px)',
        border: '1px solid var(--chatbox-border-primary)',
      }}
    >
      {props.children.map((child, index) => (
        <Fragment key={`child-${index}`}>
          {child}
          {index !== props.children.length - 1 && <Divider />}
        </Fragment>
      ))}
    </Stack>
  )
}

function ListItem({
  icon,
  title,
  link,
  value,
  right,
}: {
  icon: ReactElement
  title: string
  link?: string
  value?: string
  right?: ReactElement
}) {
  const content = (
    <>
      <Box w={20} h={20} className="flex-shrink-0" c="chatbox-primary">
        {icon}
      </Box>
      <Text flex={1} size="md" c="chatbox-primary" ta="left" style={{ minWidth: 0 }}>
        {title}
      </Text>

      {right ? (
        right
      ) : (
        <>
          {value && (
            <Text size="sm" c="chatbox-tertiary" truncate style={{ maxWidth: '48%' }}>
              {value}
            </Text>
          )}
          {link && <ScalableIcon icon={IconChevronRight} size={20} className="!text-inherit flex-shrink-0" />}
        </>
      )}
    </>
  )

  if (link) {
    return (
      <button
        type="button"
        className="flex w-full items-center gap-2.5 border-0 bg-transparent px-4 py-3 text-left text-chatbox-tint-tertiary cursor-pointer active:bg-chatbox-background-tertiary/40 transition-colors"
        style={{ minHeight: 52 }}
        onClick={() => platform.openLink(link)}
      >
        {content}
      </button>
    )
  }

  return (
    <Flex px="md" py="sm" gap="xs" align="center" style={{ minHeight: 52 }} c="chatbox-tertiary">
      {content}
    </Flex>
  )
}
