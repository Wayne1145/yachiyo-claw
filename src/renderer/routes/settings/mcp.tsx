import { SettingsPage, SettingsSection } from '@/components/settings/SettingsPage'
import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { zodValidator } from '@tanstack/zod-adapter'
import { lazy, Suspense, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { z } from 'zod'
import CustomServersSection from '@/components/settings/mcp/CustomServersSection'
import { parseServerFromJson } from '@/components/settings/mcp/utils'
import { useInAndroidAppShell } from '@/components/yachiyo/AndroidAppShellContext'
import type { MCPServerConfig } from '@/packages/mcp/types'
import { add as addToast } from '@/stores/toastActions'
import { decodeBase64 } from '@/utils/base64'

const BuiltinServersSection = lazy(() =>
  import('@/components/settings/mcp/BuiltinServersSection').then((module) => ({
    default: module.BuiltinServersSection,
  }))
)

const searchSchema = z.object({
  install: z.string().optional(), // b64 encoded config
})

export const Route = createFileRoute('/settings/mcp')({
  component: RouteComponent,
  validateSearch: zodValidator(searchSchema),
})

function RouteComponent() {
  const { t } = useTranslation()
  const inAndroidAppShell = useInAndroidAppShell()
  const navigate = useNavigate()
  const searchParams = Route.useSearch()
  const [installConfig, setInstallConfig] = useState<MCPServerConfig | undefined>(undefined)

  // Handle install parameter from search params
  useEffect(() => {
    if (searchParams.install) {
      try {
        const config = parseServerFromJson(decodeBase64(searchParams.install))
        setInstallConfig(config)
      } catch (err) {
        console.error(err)
        addToast(t('Invalid deep link config format'))
      }
      // Clear search params immediately after reading
      navigate({
        to: '/settings/mcp',
        search: {},
        replace: true,
      })
    }
  }, [searchParams.install, navigate, t])

  return (
    <SettingsPage title={t('MCP Settings')} description={t('连接 HTTP 与 SSE 服务')}>
      {!inAndroidAppShell && (
        <SettingsSection>
          <Suspense fallback={null}>
            <BuiltinServersSection />
          </Suspense>
        </SettingsSection>
      )}
      <SettingsSection>
        <CustomServersSection installConfig={installConfig} />
      </SettingsSection>
    </SettingsPage>
  )
}
