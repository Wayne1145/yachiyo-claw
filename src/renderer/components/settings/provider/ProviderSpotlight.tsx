import { Badge, Box, Stack, Text, TextInput, UnstyledButton } from '@mantine/core'
import { type BuiltinProviderBaseInfo, ModelProviderEnum } from '@shared/types'
import { IconFileImport, IconSearch, IconSquareRoundedPlusFilled } from '@tabler/icons-react'
import { type FC, type ReactNode, useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import { ScalableIcon } from '@/components/common/ScalableIcon'
import platform from '@/platform'
import { FEATURED_PROVIDER_IDS, ProviderIconImage } from './providerIcons'

type SpotlightListener = (open: boolean) => void
const listeners = new Set<SpotlightListener>()

export const providerSpotlight = {
  open: () => {
    for (const listener of listeners) listener(true)
  },
  close: () => {
    for (const listener of listeners) listener(false)
  },
}

interface ProviderSpotlightItem {
  id: string
  label: string
  description?: string
  leftSection: ReactNode
  onClick: () => void
}

interface ProviderSpotlightGroup {
  group: string
  actions: ProviderSpotlightItem[]
}

const ProviderSpotlight: FC<{
  allSystemProviders: BuiltinProviderBaseInfo[]
  onSelectProvider: (providerId: string) => void
  onAddCustomProvider: () => void
  onImportProvider: () => void
  isImporting: boolean
}> = ({ allSystemProviders, onSelectProvider, onAddCustomProvider, onImportProvider, isImporting }) => {
  const { t } = useTranslation()
  const [opened, setOpened] = useState(false)
  const [query, setQuery] = useState('')

  useEffect(() => {
    const listener: SpotlightListener = (nextOpen) => {
      setOpened(nextOpen)
      if (!nextOpen) setQuery('')
    }
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }, [])

  const handleClose = useCallback(() => {
    setOpened(false)
    setQuery('')
  }, [])

  const groups = useMemo<ProviderSpotlightGroup[]>(() => {
    const featured = allSystemProviders.filter(
      (p) => FEATURED_PROVIDER_IDS.includes(p.id) && p.id !== ModelProviderEnum.ChatboxAI
    )
    const others = allSystemProviders.filter(
      (p) => !FEATURED_PROVIDER_IDS.includes(p.id) && p.id !== ModelProviderEnum.ChatboxAI
    )

    const quickActions: ProviderSpotlightItem[] = [
      {
        id: 'add-custom',
        label: String(t('Add Custom Provider')),
        description: String(t('Configure a custom OpenAI-compatible provider')),
        onClick: () => {
          handleClose()
          onAddCustomProvider()
        },
        leftSection: <ScalableIcon icon={IconSquareRoundedPlusFilled} size={24} className="text-chatbox-tint-brand" />,
      },
    ]

    if (platform.type !== 'mobile') {
      quickActions.push({
        id: 'import-clipboard',
        label: isImporting ? String(t('Importing...')) : String(t('Import from clipboard')),
        description: String(t('Import provider config from clipboard')),
        onClick: () => {
          if (isImporting) return
          handleClose()
          onImportProvider()
        },
        leftSection: <ScalableIcon icon={IconFileImport} size={24} className="text-chatbox-tint-brand" />,
      })
    }

    return [
      {
        group: String(t('Quick Actions')),
        actions: quickActions,
      },
      {
        group: String(t('Popular')),
        actions: featured.map((p) => ({
          id: `provider-${p.id}`,
          label: String(t(p.name)),
          onClick: () => {
            handleClose()
            onSelectProvider(p.id)
          },
          leftSection: <ProviderIconImage providerId={p.id} size={24} />,
        })),
      },
      {
        group: String(t('More Providers')),
        actions: others.map((p) => ({
          id: `provider-${p.id}`,
          label: String(t(p.name)),
          onClick: () => {
            handleClose()
            onSelectProvider(p.id)
          },
          leftSection: <ProviderIconImage providerId={p.id} size={24} />,
        })),
      },
    ]
  }, [allSystemProviders, onSelectProvider, onAddCustomProvider, onImportProvider, isImporting, t, handleClose])

  const filteredGroups = useMemo(() => {
    const q = query.trim().toLocaleLowerCase()
    if (!q) return groups
    return groups
      .map((group) => ({
        ...group,
        actions: group.actions.filter(
          (item) =>
            item.label.toLocaleLowerCase().includes(q) || (item.description?.toLocaleLowerCase().includes(q) ?? false)
        ),
      }))
      .filter((group) => group.actions.length > 0)
  }, [groups, query])

  return (
    <AdaptiveModal
      opened={opened}
      onClose={handleClose}
      title={t('Add provider')}
      size="lg"
      centered
      className="settings-surface"
    >
      <Stack gap="sm">
        <TextInput
          value={query}
          onChange={(e) => setQuery(e.currentTarget.value)}
          leftSection={<ScalableIcon icon={IconSearch} size={18} stroke={1.5} />}
          placeholder={String(t('Search providers...'))}
          aria-label={String(t('Search providers...'))}
        />

        {filteredGroups.length === 0 ? (
          <Text size="sm" c="dimmed" ta="center" py="lg">
            {t('Nothing found...')}
          </Text>
        ) : (
          <Stack gap="md">
            {filteredGroups.map((group) => (
              <Stack key={group.group} gap={6}>
                <Badge variant="transparent" color="gray" size="xs" px={4} style={{ alignSelf: 'flex-start' }}>
                  {group.group}
                </Badge>
                <Stack gap={6}>
                  {group.actions.map((item) => (
                    <UnstyledButton
                      key={item.id}
                      onClick={item.onClick}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 12,
                        width: '100%',
                        minHeight: 48,
                        padding: '10px 12px',
                        borderRadius: 'var(--yachiyo-r-control, 14px)',
                        border: '1px solid var(--settings-line)',
                        background: 'var(--settings-field)',
                        textAlign: 'left',
                      }}
                    >
                      <Box style={{ flexShrink: 0, display: 'inline-flex', alignItems: 'center' }}>
                        {item.leftSection}
                      </Box>
                      <Box style={{ flex: 1, minWidth: 0 }}>
                        <Text size="sm" fw={560} style={{ overflowWrap: 'anywhere' }}>
                          {item.label}
                        </Text>
                        {item.description && (
                          <Text size="xs" c="dimmed" style={{ overflowWrap: 'anywhere' }}>
                            {item.description}
                          </Text>
                        )}
                      </Box>
                    </UnstyledButton>
                  ))}
                </Stack>
              </Stack>
            ))}
          </Stack>
        )}
      </Stack>
    </AdaptiveModal>
  )
}

export default ProviderSpotlight
