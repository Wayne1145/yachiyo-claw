import { Badge, Button, PasswordInput, Stack, Text, Title } from '@mantine/core'
import type { DocumentParserType } from '@shared/types/settings'
import { useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AdaptiveSelect } from '@/components/AdaptiveSelect'
import platform from '@/platform'
import { getPlatformDefaultDocumentParser, useSettingsStore } from '@/stores/settingsStore'

const ALL_PARSER_OPTIONS: {
  value: DocumentParserType
  label: string
  desktopOnly?: boolean
  mobileWebOnly?: boolean
}[] = [
  { value: 'none', label: 'Text Only', mobileWebOnly: true }, // Basic text file support only (mobile/web only)
  { value: 'local', label: 'Local', desktopOnly: true }, // Only available on desktop
  { value: 'mineru', label: 'MinerU', desktopOnly: true }, // Only available on desktop (requires IPC)
]

const PARSER_DESCRIPTIONS: Record<DocumentParserType, string> = {
  none: 'Supports basic text files such as txt, markdown, JSON, and source code.',
  local:
    'Uses built-in document parsing feature, supports common file types. Free usage, no compute points will be consumed.',
  'chatbox-ai': 'Legacy cloud parsing configuration. New configurations use Local or MinerU.',
  mineru: 'Third-party cloud parsing service, supports PDF and most Office files. Requires API token.',
}

interface DocumentParserSettingsProps {
  showTitle?: boolean
}

export function DocumentParserSettings({ showTitle = true }: DocumentParserSettingsProps) {
  const { t } = useTranslation()

  const extension = useSettingsStore((state) => state.extension)
  const setSettings = useSettingsStore((state) => state.setSettings)

  const documentParser = extension?.documentParser
  const mineruToken = documentParser?.mineru?.apiToken || ''

  const [testingConnection, setTestingConnection] = useState(false)
  const [connectionResult, setConnectionResult] = useState<boolean | undefined>()

  const parserOptions = useMemo(() => {
    const isDesktop = (platform.type as string) === 'desktop'
    return ALL_PARSER_OPTIONS.filter((opt) => (isDesktop ? !opt.mobileWebOnly : !opt.desktopOnly))
  }, [])

  const currentParserType = documentParser?.type || getPlatformDefaultDocumentParser().type
  const currentOption = parserOptions.find((opt) => opt.value === currentParserType) ?? parserOptions[0]
  const effectiveParserType = currentOption?.value ?? currentParserType

  const handleParserTypeChange = useCallback(
    (value: string | null) => {
      if (!value) return
      setSettings({
        extension: {
          ...extension,
          documentParser: {
            ...documentParser,
            type: value as DocumentParserType,
          },
        },
      })
      setConnectionResult(undefined)
    },
    [setSettings, extension, documentParser]
  )

  const handleMineruTokenChange = useCallback(
    (value: string) => {
      setConnectionResult(undefined)
      setSettings({
        extension: {
          ...extension,
          documentParser: {
            ...documentParser,
            type: documentParser?.type || 'mineru',
            mineru: { apiToken: value },
          },
        },
      })
    },
    [setSettings, extension, documentParser]
  )

  const handleTestConnection = useCallback(async () => {
    if (!mineruToken.trim()) return

    setTestingConnection(true)
    setConnectionResult(undefined)

    try {
      const result = await platform.getKnowledgeBaseController().testMineruConnection(mineruToken)
      setConnectionResult(result.success)
    } catch {
      setConnectionResult(false)
    } finally {
      setTestingConnection(false)
    }
  }, [mineruToken])

  return (
    <Stack gap="md">
      {showTitle && <Title order={5}>{t('Document Parser')}</Title>}

      {parserOptions.length <= 1 && currentOption ? (
        <div className="settings-subcard">
          <Stack gap={6}>
            <div className="settings-font-header">
              <Text size="sm" fw={600}>
                {t('Parser Type')}
              </Text>
              <Badge variant="light" color="chatbox-brand" size="sm">
                {t(currentOption.label)}
              </Badge>
            </div>
            <Text size="xs" c="chatbox-tertiary">
              {t(PARSER_DESCRIPTIONS[effectiveParserType])}
            </Text>
          </Stack>
        </div>
      ) : (
        <>
          <AdaptiveSelect
            comboboxProps={{ withinPortal: true, withArrow: true }}
            data={parserOptions.map((opt) => ({
              value: opt.value,
              label: String(t(opt.label)),
            }))}
            value={effectiveParserType}
            onChange={handleParserTypeChange}
            label={t('Parser Type')}
          />

          <Text size="xs" c="chatbox-tertiary">
            {t(PARSER_DESCRIPTIONS[effectiveParserType])}
          </Text>
        </>
      )}

      {effectiveParserType === 'mineru' && (
        <Stack gap="xs">
          <Text size="sm" fw={600}>
            {t('MinerU API Token')}
          </Text>
          <div className="settings-inline-row">
            <PasswordInput
              value={mineruToken}
              onChange={(e) => handleMineruTokenChange(e.currentTarget.value)}
              error={connectionResult === false}
            />
            <Button
              color="chatbox-brand"
              variant="light"
              onClick={handleTestConnection}
              loading={testingConnection}
              disabled={!mineruToken.trim()}
            >
              {t('Check')}
            </Button>
          </div>

          {typeof connectionResult === 'boolean' ? (
            connectionResult ? (
              <Text size="xs" c="chatbox-success">
                {t('Connection successful!')}
              </Text>
            ) : (
              <Text size="xs" c="chatbox-error">
                {t('API key invalid!')}
              </Text>
            )
          ) : null}
          <Button
            variant="transparent"
            size="xs"
            px={0}
            className="self-start"
            onClick={() => platform.openLink('https://mineru.net/apiManage')}
          >
            {t('Get API Token')}
          </Button>
        </Stack>
      )}
    </Stack>
  )
}

export default DocumentParserSettings
