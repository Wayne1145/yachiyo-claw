import { Container, Divider, Image, Stack, Text, Title } from '@mantine/core'
import { createFileRoute } from '@tanstack/react-router'
import { Fragment, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import Page from '@/components/layout/Page'
import '@/components/settings/settings.css'
import { useIsSmallScreen } from '@/hooks/useScreenChange'
import platform from '@/platform'

export const Route = createFileRoute('/about')({
  component: RouteComponent,
})

function RouteComponent() {
  const { t } = useTranslation()
  const isSmallScreen = useIsSmallScreen()
  const [appVersion, setAppVersion] = useState('')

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

  const platformType: string = platform.type
  const platformLabel =
    platformType === 'mobile' ? 'Android' : platformType === 'desktop' ? 'Desktop' : 'Web'

  const infoRows = [
    { key: 'version', label: String(t('当前版本')), value: appVersion ? `v${appVersion}` : String(t('读取中')) },
    { key: 'platform', label: String(t('运行平台')), value: platformLabel },
    { key: 'license', label: String(t('开源协议')), value: 'GPL-3.0' },
    { key: 'repo', label: String(t('开源仓库')), value: 'Wayne1145/yachiyo-claw' },
    { key: 'team', label: String(t('开发团队')), value: 'NewDreamStudio' },
  ]

  return (
    <Page title={t('About')}>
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
              {t('应用与开源信息')}
            </Text>
            <Stack
              gap={0}
              className="bg-chatbox-background-secondary overflow-hidden"
              style={{
                borderRadius: 'var(--yachiyo-r-surface, 22px)',
                border: '1px solid var(--chatbox-border-primary)',
              }}
            >
              {infoRows.map((row, index) => (
                <Fragment key={row.key}>
                  <div
                    className="flex w-full items-center justify-between px-4 py-3"
                    style={{ minHeight: 52 }}
                  >
                    <Text size="sm" fw={500} c="chatbox-primary">
                      {row.label}
                    </Text>
                    <Text
                      size="sm"
                      c="chatbox-secondary"
                      style={{ fontVariantNumeric: 'tabular-nums', marginLeft: 12, textAlign: 'right' }}
                    >
                      {row.value}
                    </Text>
                  </div>
                  {index !== infoRows.length - 1 && <Divider />}
                </Fragment>
              ))}
            </Stack>
          </Stack>
        </Stack>
      </Container>
    </Page>
  )
}
