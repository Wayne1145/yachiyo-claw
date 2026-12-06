import { Capacitor } from '@capacitor/core'
import { useSettingsConfirmation } from '@/components/settings/useSettingsConfirmation'
import { Badge, Button, Flex, SimpleGrid, Switch, Text } from '@mantine/core'
import { IconPlus } from '@tabler/icons-react'
import { type FC, useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { v4 as uuid } from 'uuid'
import { ScalableIcon } from '@/components/common/ScalableIcon'
import { useToggleMCPServer } from '@/hooks/mcp'
import { mcpController } from '@/packages/mcp/controller'
import type { MCPServerConfig } from '@/packages/mcp/types'
import { toastError } from '@/packages/toast'
import { useMcpSettings, useSettingsStore } from '@/stores/settingsStore'
import { trackEvent } from '@/utils/track'
import { ConfigModal } from './ConfigModal'
import type { MCPRegistryEntry } from './registries'
import ServerRegistrySpotlight from './ServerRegistrySpotlight'
import { parseServersFromJson } from './utils'

const ServerCard: FC<{
  config: MCPServerConfig
  triggerEdit: (serverConfig: MCPServerConfig) => void
  onEnabledChange: (id: string, enabled: boolean) => void
}> = (props) => {
  const { t } = useTranslation()
  const { config, triggerEdit, onEnabledChange } = props
  const endpointSummary =
    config.transport.type === 'http'
      ? config.transport.url
      : `${config.transport.command} ${config.transport.args.join(' ')}`.trim()

  return (
    <div className="settings-subcard">
      <Flex justify="space-between" align="center" gap="xs">
        <Text size="sm" fw={600} lineClamp={1} style={{ minWidth: 0, flex: 1 }}>
          {config.name}
        </Text>
        <Switch
          size="xs"
          aria-label={config.name}
          checked={config.enabled}
          onChange={(e) => onEnabledChange(config.id, e.currentTarget.checked)}
        />
      </Flex>
      {endpointSummary && (
        <Text size="xs" c="chatbox-tertiary" lineClamp={1} mt={6} style={{ overflowWrap: 'anywhere' }}>
          {endpointSummary}
        </Text>
      )}
      <Flex justify="space-between" align="center" mt="sm" gap="xs">
        <Badge size="sm" variant="light" color="chatbox-brand">
          {config.transport.type}
        </Badge>
        <Button size="compact-sm" variant="subtle" color="chatbox-brand" onClick={() => triggerEdit(config)}>
          {t('Edit')}
        </Button>
      </Flex>
    </div>
  )
}

type Props = {
  installConfig?: MCPServerConfig
}

const CustomServersSection: FC<Props> = (props) => {
  const { confirm, confirmation } = useSettingsConfirmation()
  const { t } = useTranslation()
  const setSettings = useSettingsStore((state) => state.setSettings)
  const mcpSettings = useMcpSettings()
  const onEnabledChange = useToggleMCPServer()
  const [modal, setModal] = useState<{ config: MCPServerConfig; mode: 'add' | 'edit' } | null>(null)
  const [registryOpen, setRegistryOpen] = useState(false)

  useEffect(() => {
    if (props.installConfig) {
      setModal({ mode: 'add', config: props.installConfig })
    }
  }, [props.installConfig])

  const handleServerUpdate = (config: MCPServerConfig) => {
    setSettings((draft) => {
      const index = draft.mcp.servers.findIndex((s) => s.id === config.id)
      if (index !== -1) {
        draft.mcp.servers[index] = config
      } else {
        draft.mcp.servers.push(config)
      }
    })
    mcpController.updateServer(config)
    if (modal?.mode === 'add') {
      toast.success(t('MCP server added'))
    }
    setModal(null)
  }

  const handleServerDelete = async (id: string) => {
    if (!(await confirm(String(t('Are you sure you want to delete this server?'))))) {
      return
    }
    setSettings((draft) => {
      draft.mcp.servers = draft.mcp.servers.filter((s) => s.id !== id)
    })
    mcpController.stopServer(id)
    setModal(null)
  }

  const triggerAddServer = useCallback((entry?: MCPRegistryEntry) => {
    if (entry && !Capacitor.isNativePlatform()) {
      setModal({
        mode: 'add',
        config: {
          id: uuid(),
          name: entry.title,
          enabled: true,
          transport: {
            type: 'stdio',
            command: entry.configuration.command,
            args: entry.configuration.args,
            env: entry.configuration.env,
          },
        },
      })
    } else {
      setModal({
        mode: 'add',
        config: {
          id: uuid(),
          name: entry?.title ?? '',
          enabled: true,
          transport: { type: 'http', url: '' },
        },
      })
    }
  }, [])

  const triggerImportJson = async () => {
    let content = ''
    try {
      if (!navigator.clipboard?.readText) {
        toastError(t('无法读取剪贴板，请手动粘贴配置'))
        return
      }
      content = await navigator.clipboard.readText()
    } catch {
      toastError(t('无法读取剪贴板，请检查权限或手动配置'))
      return
    }
    const servers = parseServersFromJson(content)
    trackEvent('import_mcp_servers_from_json', { count: servers.length })
    if (!servers.length) {
      toastError(t('No MCP servers parsed from clipboard'))
      return
    }
    setSettings((draft) => {
      draft.mcp.servers.push(...servers)
    })
    toast.success(
      `${t('{{count}} MCP servers imported', { count: servers.length })}: ${servers.map((s) => s.name).join(', ')}`
    )
  }

  return (
    <>
      <Text size="sm" fw={600} mb={12}>
        {t('Custom MCP Servers')}
      </Text>
      <SimpleGrid cols={{ base: 1, sm: 2, lg: 3 }} spacing="sm">
        <button type="button" className="settings-subcard-dashed" onClick={() => setRegistryOpen(true)}>
          <Flex direction="column" justify="center" align="center" h="100%" gap={6}>
            <span
              className="inline-flex h-8 w-8 items-center justify-center rounded-full"
              style={{ background: 'var(--settings-accent-soft)', color: 'var(--settings-accent)' }}
            >
              <ScalableIcon icon={IconPlus} size={17} />
            </span>
            <Text size="xs" c="chatbox-brand" fw={580}>
              {t('Add Server')}
            </Text>
          </Flex>
        </button>
        {mcpSettings.servers.map((server) => {
          return (
            <ServerCard
              key={server.id}
              config={server}
              triggerEdit={(config) => setModal({ mode: 'edit', config })}
              onEnabledChange={onEnabledChange}
            />
          )
        })}
      </SimpleGrid>
      <ServerRegistrySpotlight
        opened={registryOpen}
        onClose={() => setRegistryOpen(false)}
        triggerAddServer={triggerAddServer}
        triggerImportJson={triggerImportJson}
      />
      <ConfigModal
        mode={modal?.mode}
        config={modal ? modal.config : null}
        onClose={() => setModal(null)}
        onSave={handleServerUpdate}
        onDelete={handleServerDelete}
      />
      {confirmation}
    </>
  )
}

export default CustomServersSection
