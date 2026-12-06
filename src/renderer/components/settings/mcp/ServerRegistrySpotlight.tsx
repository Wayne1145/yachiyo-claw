import { Capacitor } from '@capacitor/core'
import { Avatar, Flex, Stack, Text } from '@mantine/core'
import { IconJson, IconSearch, IconSquareRoundedPlusFilled, IconX } from '@tabler/icons-react'
import { type FC, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import { ScalableIcon } from '@/components/common/ScalableIcon'
import { MCP_ENTRIES_COMMUNITY, MCP_ENTRIES_OFFICIAL, type MCPRegistryEntry } from './registries'

const ServerRegistrySpotlight: FC<{
  opened: boolean
  onClose: () => void
  triggerAddServer: (entry?: MCPRegistryEntry) => void
  triggerImportJson: () => void
}> = ({ opened, onClose, triggerAddServer, triggerImportJson }) => {
  const { t } = useTranslation()
  const isNative = Capacitor.isNativePlatform()
  const [query, setQuery] = useState('')
  const trimmed = query.trim().toLocaleLowerCase()

  const filteredOfficial = useMemo(() => {
    if (isNative) return []
    if (!trimmed) return MCP_ENTRIES_OFFICIAL
    return MCP_ENTRIES_OFFICIAL.filter((entry) =>
      `${entry.title} ${entry.name} ${entry.description}`.toLocaleLowerCase().includes(trimmed)
    )
  }, [isNative, trimmed])

  const filteredCommunity = useMemo(() => {
    if (isNative) return []
    if (!trimmed) return MCP_ENTRIES_COMMUNITY
    return MCP_ENTRIES_COMMUNITY.filter((entry) =>
      `${entry.title} ${entry.name} ${entry.description}`.toLocaleLowerCase().includes(trimmed)
    )
  }, [isNative, trimmed])

  const handleClose = () => {
    setQuery('')
    onClose()
  }

  return (
    <AdaptiveModal
      opened={opened}
      onClose={handleClose}
      title={t('Add Server')}
      size="lg"
      centered
      className="settings-surface"
    >
      <Stack gap="sm">
        {!isNative && (
          <div className="settings-search settings-model-search">
            <IconSearch size={17} aria-hidden="true" />
            <input
              type="search"
              value={query}
              placeholder={String(t('Search...'))}
              aria-label={String(t('Search...'))}
              onChange={(event) => setQuery(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && query) {
                  event.preventDefault()
                  setQuery('')
                }
              }}
            />
            {query && (
              <button type="button" aria-label={String(t('清除搜索'))} onClick={() => setQuery('')}>
                <IconX size={16} aria-hidden="true" />
              </button>
            )}
          </div>
        )}

        <div style={{ maxHeight: '55vh', overflowY: 'auto', display: 'grid', gap: 12 }}>
          <Stack gap="xs">
            <Text size="xs" fw={620} c="chatbox-tertiary">
              {t('Add or Import')}
            </Text>
            <button
              type="button"
              className="settings-subcard"
              style={{ textAlign: 'left', cursor: 'pointer', width: '100%' }}
              onClick={() => {
                handleClose()
                triggerAddServer()
              }}
            >
              <Flex align="center" gap="sm">
                <ScalableIcon icon={IconSquareRoundedPlusFilled} size={22} className="text-chatbox-tint-brand shrink-0" />
                <div style={{ minWidth: 0, flex: 1 }}>
                  <Text size="sm" fw={600}>
                    {t('Add Custom Server')}
                  </Text>
                  <Text size="xs" c="chatbox-tertiary">
                    {t('Configure MCP server manually')}
                  </Text>
                </div>
              </Flex>
            </button>

            <button
              type="button"
              className="settings-subcard"
              style={{ textAlign: 'left', cursor: 'pointer', width: '100%' }}
              onClick={() => {
                handleClose()
                triggerImportJson()
              }}
            >
              <Flex align="center" gap="sm">
                <ScalableIcon icon={IconJson} size={22} className="text-chatbox-tint-brand shrink-0" />
                <div style={{ minWidth: 0, flex: 1 }}>
                  <Text size="sm" fw={600}>
                    {t('Import from JSON in clipboard')}
                  </Text>
                  <Text size="xs" c="chatbox-tertiary">
                    {t('Import MCP servers from JSON in your clipboard')}
                  </Text>
                </div>
              </Flex>
            </button>
          </Stack>

          {isNative && (
            <Text size="xs" c="chatbox-tertiary">
              {t('Android 端仅支持连接远端 HTTP / SSE MCP 服务，已自动隐藏桌面本地 stdio 预设。')}
            </Text>
          )}

          {filteredOfficial.length > 0 && (
            <Stack gap="xs">
              <Text size="xs" fw={620} c="chatbox-tertiary">
                {t('Explore (official)')}
              </Text>
              {filteredOfficial.map((entry) => (
                <button
                  key={entry.name}
                  type="button"
                  className="settings-subcard"
                  style={{ textAlign: 'left', cursor: 'pointer', width: '100%' }}
                  onClick={() => {
                    handleClose()
                    triggerAddServer(entry)
                  }}
                >
                  <Flex align="flex-start" gap="sm">
                    <Avatar src={entry.icon} name={entry.name} color="initials" size={24} />
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <Text size="sm" fw={600}>
                        {entry.title}
                      </Text>
                      <Text size="xs" c="chatbox-tertiary" lineClamp={2}>
                        {entry.description}
                      </Text>
                    </div>
                  </Flex>
                </button>
              ))}
            </Stack>
          )}

          {filteredCommunity.length > 0 && (
            <Stack gap="xs">
              <Text size="xs" fw={620} c="chatbox-tertiary">
                {t('Explore (community)')}
              </Text>
              {filteredCommunity.map((entry) => (
                <button
                  key={entry.name}
                  type="button"
                  className="settings-subcard"
                  style={{ textAlign: 'left', cursor: 'pointer', width: '100%' }}
                  onClick={() => {
                    handleClose()
                    triggerAddServer(entry)
                  }}
                >
                  <Flex align="flex-start" gap="sm">
                    <Avatar src={entry.icon} name={entry.name} color="initials" size={24} />
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <Text size="sm" fw={600}>
                        {entry.title}
                      </Text>
                      <Text size="xs" c="chatbox-tertiary" lineClamp={2}>
                        {entry.description}
                      </Text>
                    </div>
                  </Flex>
                </button>
              ))}
            </Stack>
          )}

          {!isNative && trimmed && filteredOfficial.length === 0 && filteredCommunity.length === 0 && (
            <Text size="sm" c="chatbox-tertiary" ta="center" py="sm">
              {t('Nothing found...')}
            </Text>
          )}
        </div>
      </Stack>
    </AdaptiveModal>
  )
}

export default ServerRegistrySpotlight
