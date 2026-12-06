/** biome-ignore-all lint/style/noNonNullAssertion: <todo> */
import { SettingsPage, SettingsSection } from '@/components/settings/SettingsPage'
import { Button, Flex, Stack, Text } from '@mantine/core'
import { SystemProviders } from '@shared/defaults'
import { formatNumber } from '@shared/utils'
import { IconBulb, IconDatabase, IconEye, IconRestore, IconSelector, IconTool } from '@tabler/icons-react'
import { createFileRoute } from '@tanstack/react-router'
import { forwardRef, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { ScalableIcon } from '@/components/common/ScalableIcon'
import ModelSelector from '@/components/ModelSelector'
import { enrichModelsFromRegistry, useModelRegistryVersion } from '@/packages/model-registry'
import { useSettingsStore } from '@/stores/settingsStore'

export const Route = createFileRoute('/settings/default-models')({
  component: RouteComponent,
})

function RouteComponent() {
  const { t } = useTranslation()
  const { setSettings, ...settings } = useSettingsStore((state) => state)
  const productCopy = (key: string) => {
    const translated = String(t(key))
    return translated.replaceAll('Chatbox', 'Yachiyo Claw')
  }
  const ocrAutoText = t('None')!

  return (
    <SettingsPage title={t('Default Models')} description={t('聊天、Agent 与辅助任务')}>
      <SettingsSection
        title={t('Default Chat Model')}
        description={productCopy('Chatbox will use this model as the default for new chats.')}
        action={
          settings.defaultChatModel && (
            <Button
              size="compact-xs"
              variant="subtle"
              color="gray"
              leftSection={<IconRestore size={14} />}
              onClick={() => setSettings({ defaultChatModel: undefined })}
            >
              {t('Reset')}
            </Button>
          )
        }
      >
        <ModelSelector
          position="bottom-start"
          transitionProps={{
            transition: 'fade-down',
            duration: 200,
          }}
          keepMounted
          width={320}
          showAuto={true}
          autoText={t('Auto (Use Last Used)')!}
          selectedProviderId={settings.defaultChatModel?.provider}
          selectedModelId={settings.defaultChatModel?.model}
          searchPosition="top"
          onSelect={(provider, model) => {
            setSettings({
              defaultChatModel:
                provider && model
                  ? {
                      provider,
                      model,
                    }
                  : undefined,
            })
          }}
        >
          <ModelSelectContent
            autoText={t('Auto (Use Last Used)')!}
            provider={settings.defaultChatModel?.provider}
            model={settings.defaultChatModel?.model}
          />
        </ModelSelector>
        <SelectedModelCapabilities
          provider={settings.defaultChatModel?.provider}
          model={settings.defaultChatModel?.model}
        />
      </SettingsSection>

      <SettingsSection title={t('辅助任务模型')}>
        <div className="settings-row-group">
          <div className="settings-row-item">
            <Flex justify="space-between" align="flex-start" gap="xs">
              <div>
                <Text size="sm" fw={580}>
                  {t('Default Thread Naming Model')}
                </Text>
                <Text c="chatbox-tertiary" size="xs" mt={2}>
                  {productCopy('Chatbox will automatically use this model to rename threads.')}
                </Text>
              </div>
              {settings.threadNamingModel && (
                <Button
                  size="compact-xs"
                  variant="subtle"
                  color="gray"
                  leftSection={<IconRestore size={13} />}
                  onClick={() => setSettings({ threadNamingModel: undefined })}
                >
                  {t('Reset')}
                </Button>
              )}
            </Flex>
            <Stack gap={6}>
              <ModelSelector
                position="bottom-start"
                width={320}
                showAuto={true}
                autoText={t('Auto (Use Chat Model)')!}
                selectedProviderId={settings.threadNamingModel?.provider}
                selectedModelId={settings.threadNamingModel?.model}
                searchPosition="top"
                onSelect={(provider, model) =>
                  setSettings({
                    threadNamingModel:
                      provider && model
                        ? {
                            provider,
                            model,
                          }
                        : undefined,
                  })
                }
              >
                <ModelSelectContent
                  autoText={t('Auto (Use Chat Model)')!}
                  provider={settings.threadNamingModel?.provider}
                  model={settings.threadNamingModel?.model}
                />
              </ModelSelector>
              <SelectedModelCapabilities
                provider={settings.threadNamingModel?.provider}
                model={settings.threadNamingModel?.model}
              />
            </Stack>
          </div>

          <div className="settings-row-item">
            <Flex justify="space-between" align="flex-start" gap="xs">
              <div>
                <Text size="sm" fw={580}>
                  {t('Search Term Construction Model')}
                </Text>
                <Text c="chatbox-tertiary" size="xs" mt={2}>
                  {productCopy('Chatbox will automatically use this model to construct search term.')}
                </Text>
              </div>
              {settings.searchTermConstructionModel && (
                <Button
                  size="compact-xs"
                  variant="subtle"
                  color="gray"
                  leftSection={<IconRestore size={13} />}
                  onClick={() => setSettings({ searchTermConstructionModel: undefined })}
                >
                  {t('Reset')}
                </Button>
              )}
            </Flex>
            <Stack gap={6}>
              <ModelSelector
                position="bottom-start"
                width={320}
                showAuto={true}
                autoText={t('Auto (Use Chat Model)')!}
                selectedProviderId={settings.searchTermConstructionModel?.provider}
                selectedModelId={settings.searchTermConstructionModel?.model}
                searchPosition="top"
                onSelect={(provider, model) =>
                  setSettings({
                    searchTermConstructionModel:
                      provider && model
                        ? {
                            provider,
                            model,
                          }
                        : undefined,
                  })
                }
              >
                <ModelSelectContent
                  autoText={t('Auto (Use Chat Model)')!}
                  provider={settings.searchTermConstructionModel?.provider}
                  model={settings.searchTermConstructionModel?.model}
                />
              </ModelSelector>
              <SelectedModelCapabilities
                provider={settings.searchTermConstructionModel?.provider}
                model={settings.searchTermConstructionModel?.model}
              />
            </Stack>
          </div>

          <div className="settings-row-item">
            <Flex justify="space-between" align="flex-start" gap="xs">
              <div>
                <Text size="sm" fw={580}>
                  {t('OCR Model')}
                </Text>
                <Text c="chatbox-tertiary" size="xs" mt={2}>
                  {productCopy(
                    'Chatbox OCRs images with this model and sends the text to models without image support.'
                  )}
                </Text>
              </div>
              {settings.ocrModel && (
                <Button
                  size="compact-xs"
                  variant="subtle"
                  color="gray"
                  leftSection={<IconRestore size={13} />}
                  onClick={() => setSettings({ ocrModel: undefined })}
                >
                  {t('Reset')}
                </Button>
              )}
            </Flex>
            <Stack gap={6}>
              <ModelSelector
                position="bottom-start"
                showAuto={true}
                autoText={ocrAutoText}
                width={320}
                modelFilter={(model) => model.capabilities?.includes('vision') ?? false}
                selectedProviderId={settings.ocrModel?.provider}
                selectedModelId={settings.ocrModel?.model}
                searchPosition="top"
                onSelect={(provider, model) =>
                  setSettings({
                    ocrModel:
                      provider && model
                        ? {
                            provider,
                            model,
                          }
                        : undefined,
                  })
                }
              >
                <ModelSelectContent
                  autoText={ocrAutoText}
                  provider={settings.ocrModel?.provider}
                  model={settings.ocrModel?.model}
                />
              </ModelSelector>
              <SelectedModelCapabilities provider={settings.ocrModel?.provider} model={settings.ocrModel?.model} />
            </Stack>
          </div>
        </div>
      </SettingsSection>
    </SettingsPage>
  )
}

function SelectedModelCapabilities({ provider, model }: { provider?: string; model?: string }) {
  useModelRegistryVersion()
  const { t } = useTranslation()
  const providers = useSettingsStore((state) => state.providers)

  const modelInfo = useMemo(() => {
    if (!provider || !model) return undefined
    const rawModels =
      providers?.[provider]?.models ||
      SystemProviders().find((candidate) => candidate.id === provider)?.defaultSettings?.models ||
      []
    return enrichModelsFromRegistry(rawModels, provider).find((candidate) => candidate.modelId === model)
  }, [provider, model, providers])

  if (!modelInfo) return null
  const hasVision = Boolean(modelInfo.capabilities?.includes('vision'))
  const hasReasoning = Boolean(modelInfo.capabilities?.includes('reasoning'))
  const hasTools = Boolean(modelInfo.capabilities?.includes('tool_use'))
  const hasContext = Boolean(modelInfo.contextWindow)
  if (!hasVision && !hasReasoning && !hasTools && !hasContext) return null

  return (
    <div className="settings-model-caps">
      {hasVision && (
        <span className="settings-cap-badge" data-cap="vision">
          <ScalableIcon icon={IconEye} size={12} />
          <span>{t('Vision')}</span>
        </span>
      )}
      {hasReasoning && (
        <span className="settings-cap-badge" data-cap="reasoning">
          <ScalableIcon icon={IconBulb} size={12} />
          <span>{t('Reasoning')}</span>
        </span>
      )}
      {hasTools && (
        <span className="settings-cap-badge" data-cap="tools">
          <ScalableIcon icon={IconTool} size={12} />
          <span>{t('Tool Use')}</span>
        </span>
      )}
      {modelInfo.contextWindow && (
        <span className="settings-cap-badge settings-cap-metric">
          <ScalableIcon icon={IconDatabase} size={11} />
          <span>{formatNumber(modelInfo.contextWindow)}</span>
        </span>
      )}
    </div>
  )
}

const ModelSelectContent = forwardRef<
  HTMLButtonElement,
  { provider?: string; model?: string; autoText?: string; onClick?: () => void }
>(({ provider, model, autoText, onClick }, ref) => {
  useModelRegistryVersion()

  const { t } = useTranslation()
  const customProviders = useSettingsStore((state) => state.customProviders)
  const providers = useSettingsStore((state) => state.providers)
  const isAuto = !provider || !model
  const modelOptions = useMemo(() => {
    if (!provider) return []
    const rawModels =
      providers?.[provider]?.models ||
      SystemProviders().find((candidate) => candidate.id === provider)?.defaultSettings?.models ||
      []
    return enrichModelsFromRegistry(rawModels, provider)
  }, [provider, providers])
  const displayText = useMemo(
    () =>
      isAuto
        ? autoText || t('Auto')
        : ([...SystemProviders(), ...(customProviders || [])].find((p) => p.id === provider)?.name || provider) +
          ' / ' +
          (modelOptions.find((candidate) => candidate.modelId === model)?.nickname || model),
    [isAuto, provider, model, autoText, t, customProviders, modelOptions]
  )
  return (
    <Flex
      ref={ref}
      component="button"
      type="button"
      align="center"
      className="settings-model-choice"
      data-auto={isAuto || undefined}
      onClick={onClick}
    >
      <Text span flex={1} fw={isAuto ? 400 : 550} className="text-left">
        {displayText}
      </Text>
      <ScalableIcon icon={IconSelector} size={18} className="text-inherit" />
    </Flex>
  )
})
