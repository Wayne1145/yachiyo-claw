import { Flex, SimpleGrid, Switch, Text } from '@mantine/core'
import type { FC } from 'react'
import { useTranslation } from 'react-i18next'
import { useToggleMCPServer } from '@/hooks/mcp'
import { BUILTIN_MCP_SERVERS, type BuildinMCPServerConfig } from '@/packages/mcp/builtin'
import { useMcpSettings } from '@/stores/settingsStore'

const ServerCard: FC<{
  config: BuildinMCPServerConfig
  enabled: boolean
  onEnabledChange: (id: string, checked: boolean) => void
}> = (props) => {
  return (
    <div className="settings-subcard">
      <Flex justify="space-between" align="center" gap="xs">
        <Text size="sm" fw={600} lineClamp={1} style={{ minWidth: 0, flex: 1 }}>
          {props.config.name}
        </Text>
        <Switch
          size="xs"
          aria-label={props.config.name}
          checked={props.enabled}
          onChange={(e) => props.onEnabledChange(props.config.id, e.currentTarget.checked)}
        />
      </Flex>
      <Text size="xs" mt="xs" c="chatbox-tertiary">
        {props.config.description}
      </Text>
    </div>
  )
}

export const BuiltinServersSection: FC = () => {
  const { t } = useTranslation()
  const mcp = useMcpSettings()
  const onEnabledChange = useToggleMCPServer()
  return (
    <>
      <Text size="sm" fw={600} mb={4}>
        Yachiyo Claw {t('Builtin MCP Servers')}
      </Text>
      <Text size="xs" c="chatbox-tertiary" mb={12}>
        {t('One-click MCP servers available to every user')}
      </Text>
      <SimpleGrid cols={{ base: 1, sm: 2, lg: 3 }} spacing="sm">
        {BUILTIN_MCP_SERVERS.map((config) => (
          <ServerCard
            key={config.id}
            config={config}
            enabled={mcp.enabledBuiltinServers.includes(config.id)}
            onEnabledChange={onEnabledChange}
          />
        ))}
      </SimpleGrid>
    </>
  )
}
