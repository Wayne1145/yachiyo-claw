import { SettingsPage } from '@/components/settings/SettingsPage'
import { ActionIcon, Alert, Button, Flex, Group, Paper, Pill, Stack, Text, Tooltip } from '@mantine/core'
import { SystemProviders } from '@shared/defaults'
import type { KnowledgeBase, ProviderModelInfo } from '@shared/types'
import type { DocumentParserConfig, DocumentParserType } from '@shared/types/settings'
import { parseKnowledgeBaseModelString } from '@shared/utils/knowledge-base-model-parser'
import { IconAlertTriangle, IconBook, IconInfoCircle, IconPlus } from '@tabler/icons-react'
import type React from 'react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import { useProviders } from '@/hooks/useProviders'
import { useIsSmallScreen } from '@/hooks/useScreenChange'
import { toastError } from '@/packages/toast'
import platform from '@/platform'
import { useSettingsStore } from '@/stores/settingsStore'
import { trackEvent } from '@/utils/track'
import { ScalableIcon } from '../common/ScalableIcon'
import KnowledgeBaseDocuments from './KnowledgeBaseDocuments'
import {
  DocumentParserDisplay,
  DocumentParserSelector,
  KnowledgeBaseFormActions,
  KnowledgeBaseModelSelectors,
  KnowledgeBaseNameInput,
} from './KnowledgeBaseForm'

interface ModelPillProps {
  modelValue: string | null | undefined
  formatModelName: (model: string) => string
  isProviderAvailable: (model: string) => boolean
  type: 'embedding' | 'rerank' | 'vision'
  t: (key: string) => string
  unavailableTooltip?: string
  onUnavailableClick?: () => void
}

const ModelPill: React.FC<ModelPillProps> = ({
  modelValue,
  formatModelName,
  isProviderAvailable,
  type,
  t,
  unavailableTooltip,
  onUnavailableClick,
}) => {
  const isEmbedding = type === 'embedding'
  const hasModel = !!modelValue
  const modelUnavailable = useMemo(
    () => !hasModel || !isProviderAvailable(modelValue),
    [hasModel, isProviderAvailable, modelValue]
  )
  const getColor = () => {
    if (!hasModel) return 'dimmed'
    if (modelUnavailable) return 'red'
    return ''
  }

  const getIcon = () => {
    if (!hasModel || isProviderAvailable(modelValue)) return null
    const icon = (
      <ScalableIcon
        icon={IconAlertTriangle}
        size={12}
        color="red"
        title={unavailableTooltip || t('Provider unavailable')}
      />
    )
    if (onUnavailableClick) {
      return (
        <Tooltip
          label={unavailableTooltip || t('Provider unavailable')}
          withArrow
          multiline
          maw={200}
          position="top"
          events={{ hover: true, focus: true, touch: true }}
        >
          <ActionIcon
            variant="subtle"
            color="red"
            size="xs"
            aria-label={String(unavailableTooltip || t('Provider unavailable'))}
            onClick={onUnavailableClick}
          >
            {icon}
          </ActionIcon>
        </Tooltip>
      )
    }
    return icon
  }

  const maxWidth = isEmbedding ? 200 : 150

  const modelText = useMemo(
    () => (hasModel ? formatModelName(modelValue) : t('None')),
    [hasModel, modelValue, formatModelName, t]
  )

  return (
    <Pill style={{ display: 'flex', alignItems: 'center' }}>
      <Flex align="center" gap="xs" maw={maxWidth} h={'100%'}>
        <Text
          c={getColor()}
          size="xs"
          title={modelText}
          style={{
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            flex: 1,
          }}
        >
          {modelText}
        </Text>
        {getIcon()}
      </Flex>
    </Pill>
  )
}

const KnowledgeBasePage: React.FC = () => {
  const { t } = useTranslation()
  const isSmallScreen = useIsSmallScreen()
  const [kbList, setKbList] = useState<KnowledgeBase[]>([])
  const [newKbName, setNewKbName] = useState('')
  const [showCreate, setShowCreate] = useState(false)
  const customProviders = useSettingsStore((state) => state.customProviders)

  const [newEmbeddingModel, setNewEmbeddingModel] = useState<string | null>(null)
  const [newRerankModel, setNewRerankModel] = useState<string | null>(null)
  const [newVisionModel, setNewVisionModel] = useState<string | null>(null)
  const [newDocumentParser, setNewDocumentParser] = useState<DocumentParserConfig>({ type: 'local' })
  const [editKb, setEditKb] = useState<(Partial<KnowledgeBase> & { id: number }) | null>(null)
  const [editRerankModel, setEditRerankModel] = useState<string | null>(null)
  const [editVisionModel, setEditVisionModel] = useState<string | null>(null)
  const [confirmingDeleteKb, setConfirmingDeleteKb] = useState(false)
  const [deletingKb, setDeletingKb] = useState(false)
  const [isUnsupportedPlatform, setIsUnsupportedPlatform] = useState(false)

  // Legacy knowledge bases created through the retired Chatbox cloud provider.
  const isChatboxAIKnowledgeBase = useCallback((kb: KnowledgeBase) => kb.providerMode === 'chatbox-ai', [])

  const { providers } = useProviders()

  const getModelList = useCallback(
    (filter: (model: ProviderModelInfo) => boolean) => {
      return providers.flatMap((provider) =>
        (provider.models || []).filter(filter).map((model) => ({
          label: `${provider.name} | ${model.nickname || model.modelId}`,
          value: `${provider.id}:${model.modelId}`,
        }))
      )
    },
    [providers]
  )

  const embeddingModelList = useMemo(() => {
    return getModelList((model) => !!model.type && model.type === 'embedding')
  }, [getModelList])

  const rerankModelList = useMemo(() => {
    return getModelList((model) => model.type === 'rerank')
  }, [getModelList])

  const visionModelList = useMemo(() => {
    return getModelList((model) => !!model.capabilities?.includes('vision'))
  }, [getModelList])

  const knowledgeBaseController = useMemo(() => {
    return platform.getKnowledgeBaseController()
  }, [])

  const getProviderName = useCallback(
    (providerId: string) => {
      if (SystemProviders().some((it) => it.id === providerId)) {
        return SystemProviders().find((it) => it.id === providerId)?.name
      }

      const customProvider = customProviders?.find((it) => it.id === providerId)
      if (customProvider) {
        return customProvider.name
      }

      return providerId
    },
    [customProviders]
  )

  const getModelName = useCallback(
    (providerId: string, modelId: string) => {
      const provider = providers.find((it) => it.id === providerId)
      if (provider) {
        const model = provider.models?.find((it) => it.modelId === modelId)
        if (model) {
          return model.nickname || model.modelId
        }
      }
    },
    [providers]
  )

  const isProviderAvailable = useCallback(
    (modelString: string) => {
      const parsed = parseKnowledgeBaseModelString(modelString)
      if (!parsed) return false
      return providers.some((provider) => provider.id === parsed.providerId)
    },
    [providers]
  )

  function formatModelName(model: string) {
    const parsed = parseKnowledgeBaseModelString(model)
    if (!parsed) return t('Unknown')
    const { providerId, modelId } = parsed
    const providerName = getProviderName(providerId)
    const modelName = getModelName(providerId, modelId) || modelId
    return `${providerName} | ${modelName}`
  }

  function formatParserType(parserType?: DocumentParserType): string {
    switch (parserType) {
      case 'chatbox-ai':
        return 'Chatbox AI'
      case 'mineru':
        return 'MinerU'
      case 'local':
      default:
        return t('Local')
    }
  }

  const fetchKbList = useCallback(async () => {
    if (isUnsupportedPlatform) return
    try {
      const list = await knowledgeBaseController.list()
      if (list) {
        setKbList(list)
      }
    } catch (error) {
      toastError(t('Failed to fetch knowledge base list, Error: {{error}}', { error: error }))
    }
  }, [knowledgeBaseController, isUnsupportedPlatform, t])

  useEffect(() => {
    fetchKbList()
  }, [fetchKbList])

  // Check platform compatibility
  useEffect(() => {
    const checkPlatform = async () => {
      try {
        const platformName = await platform.getPlatform()
        const arch = await platform.getArch()
        const isWin32Arm64 = platformName === 'win32' && arch === 'arm64'
        setIsUnsupportedPlatform(isWin32Arm64)
      } catch (error) {
        console.error('Failed to check platform compatibility:', error)
      }
    }
    checkPlatform()
  }, [])

  const createKb = async () => {
    if (!newKbName || !newEmbeddingModel) return

    try {
      await knowledgeBaseController.create({
        name: newKbName,
        embeddingModel: newEmbeddingModel,
        rerankModel: newRerankModel || '',
        visionModel: newVisionModel || '',
        documentParser: newDocumentParser,
        providerMode: 'custom',
      })

      trackEvent('knowledge_base_created', {
        provider_mode: 'custom',
        embedding_model: newEmbeddingModel,
        rerank_model: newRerankModel || null,
        vision_model: newVisionModel || null,
        document_parser: newDocumentParser?.type || 'global',
        knowledge_base_name: newKbName,
      })

      // Reset form
      setNewKbName('')
      setNewEmbeddingModel(null)
      setNewRerankModel(null)
      setNewVisionModel(null)
      setNewDocumentParser({ type: 'local' })
      setShowCreate(false)
      fetchKbList()
    } catch (e) {
      toastError(t('Failed to create knowledge base, Error: {{error}}', { error: e }))
    }
  }

  const handleEditKb = (kb: KnowledgeBase) => {
    setConfirmingDeleteKb(false)
    setEditKb(kb)
    setEditRerankModel(kb.rerankModel ? `${kb.rerankModel}` : null)
    setEditVisionModel(kb.visionModel ? `${kb.visionModel}` : null)
  }

  const closeEditKb = () => {
    setConfirmingDeleteKb(false)
    setEditKb(null)
    setEditRerankModel(null)
    setEditVisionModel(null)
  }

  const handleSaveEditKb = async () => {
    if (!editKb) return

    try {
      await knowledgeBaseController.update({
        id: editKb.id,
        name: editKb.name,
        rerankModel: editRerankModel || '',
        visionModel: editVisionModel || '',
      })
      closeEditKb()
      fetchKbList()
    } catch (e) {
      toastError(t('Failed to update knowledge base, Error: {{error}}', { error: e }))
    }
  }

  const handleDeleteKb = async () => {
    if (!editKb || deletingKb) return
    setDeletingKb(true)
    try {
      await knowledgeBaseController.delete(editKb.id)
      closeEditKb()
      fetchKbList()
    } catch (error) {
      console.error('Failed to delete knowledge base:', error)
      toastError(
        t('Failed to delete knowledge base, Error: {{error}}', {
          error: error instanceof Error ? error.message : String(error),
        })
      )
    } finally {
      setDeletingKb(false)
    }
  }

  return (
    <SettingsPage title={t('Knowledge Base')}>
      {(!isUnsupportedPlatform && kbList.length > 0) && (
        <Group justify="flex-end" align="center" mb="md">
          <Button
            variant="light"
            radius="xl"
            leftSection={<ScalableIcon icon={IconPlus} size={16} />}
            onClick={() => setShowCreate(true)}
            disabled={isUnsupportedPlatform}
          >
            {t('Add')}
          </Button>
        </Group>
      )}

      {isUnsupportedPlatform && (
        <Alert
          variant="light"
          color="orange"
          title={t('Platform Not Supported')}
          icon={<ScalableIcon icon={IconInfoCircle} size={16} />}
        >
          <Text size="sm">
            {t(
              'Knowledge Base functionality is not available on Windows ARM64 due to library compatibility issues. This feature is supported on Windows x64, macOS, and Linux.'
            )}
          </Text>
        </Alert>
      )}

      <AdaptiveModal
        opened={showCreate}
        onClose={() => setShowCreate(false)}
        title={t('Create Knowledge Base')}
        centered
        className="settings-surface"
      >
        <Stack gap="md">
          <KnowledgeBaseNameInput value={newKbName} onChange={setNewKbName} autoFocus={!isSmallScreen} />

          <DocumentParserSelector parserConfig={newDocumentParser} onParserConfigChange={setNewDocumentParser} />
          <KnowledgeBaseModelSelectors
            embeddingModelList={embeddingModelList}
            rerankModelList={rerankModelList}
            visionModelList={visionModelList}
            embeddingModel={newEmbeddingModel}
            rerankModel={newRerankModel}
            visionModel={newVisionModel}
            onEmbeddingModelChange={setNewEmbeddingModel}
            onRerankModelChange={setNewRerankModel}
            onVisionModelChange={setNewVisionModel}
          />

          <KnowledgeBaseFormActions
            onCancel={() => setShowCreate(false)}
            onConfirm={createKb}
            confirmText={t('Create')}
            isConfirmDisabled={!newKbName || !newEmbeddingModel}
          />
        </Stack>
      </AdaptiveModal>
      <AdaptiveModal
        opened={!!editKb}
        onClose={closeEditKb}
        title={confirmingDeleteKb ? t('Delete Knowledge Base') : t('Edit Knowledge Base')}
        centered
        className="settings-surface"
      >
        <Stack gap="md">
          <KnowledgeBaseNameInput
            value={editKb?.name || ''}
            onChange={(value) => editKb && setEditKb({ ...editKb, name: value })}
            label={t('Name') as string}
          />
          {editKb && isChatboxAIKnowledgeBase(editKb as KnowledgeBase) ? (
            <Alert variant="light" color="gray" icon={<ScalableIcon icon={IconInfoCircle} size={16} />}>
              <Text size="sm">
                {t('This knowledge base was created with the retired Chatbox cloud provider and is no longer usable.')}
              </Text>
            </Alert>
          ) : (
            <>
              <DocumentParserDisplay parserType={editKb?.documentParser?.type} />
              <KnowledgeBaseModelSelectors
                embeddingModelList={embeddingModelList}
                rerankModelList={rerankModelList}
                visionModelList={visionModelList}
                embeddingModel={editKb ? `${editKb.embeddingModel}` : ''}
                rerankModel={editRerankModel}
                visionModel={editVisionModel}
                onRerankModelChange={setEditRerankModel}
                onVisionModelChange={setEditVisionModel}
                isEmbeddingDisabled
              />
            </>
          )}
          {confirmingDeleteKb ? (
            <div className="settings-callout" data-tone="error" role="alert">
              <Stack gap="sm">
                <Text size="sm" fw={580}>
                  {t('Are you sure you want to delete the knowledge base')} "{editKb?.name}"?
                </Text>
                <Text size="xs" c="dimmed">
                  {t('This action cannot be undone. All documents and their embeddings will be permanently deleted.')}
                </Text>
                <AdaptiveModal.Actions>
                  <Button variant="default" onClick={() => setConfirmingDeleteKb(false)} disabled={deletingKb}>
                    {t('Cancel')}
                  </Button>
                  <Button color="red" loading={deletingKb} onClick={handleDeleteKb}>
                    {t('Delete')}
                  </Button>
                </AdaptiveModal.Actions>
              </Stack>
            </div>
          ) : (
            <KnowledgeBaseFormActions
              onCancel={closeEditKb}
              onConfirm={handleSaveEditKb}
              confirmText={t('Save')}
              showDelete
              onDelete={() => setConfirmingDeleteKb(true)}
            />
          )}
        </Stack>
      </AdaptiveModal>
      {!isUnsupportedPlatform && (
        <Stack gap="xl">
          {kbList.length === 0 ? (
            <Paper
              p="xl"
              style={{
                textAlign: 'center',
                borderRadius: 'var(--yachiyo-r-surface, 22px)',
                border: '1px solid var(--settings-line, var(--chatbox-border-primary))',
                background: 'var(--settings-fill, var(--chatbox-background-primary))',
              }}
            >
              <Stack gap="md" align="center" py="sm">
                <span
                  aria-hidden="true"
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    width: 56,
                    height: 56,
                    borderRadius: 999,
                    background: 'var(--chatbox-background-brand-secondary)',
                    color: 'var(--chatbox-tint-brand)',
                  }}
                >
                  <IconBook size={26} />
                </span>
                <Stack gap={6} align="center">
                  <Text fw={650} size="lg">
                    {t('No Knowledge Base Yet')}
                  </Text>
                  <Text size="sm" c="dimmed" style={{ maxWidth: 360, lineHeight: 1.55 }}>
                    {t(
                      'Create your first knowledge base to start adding documents and enhance your AI conversations with contextual information.'
                    )}
                  </Text>
                </Stack>
                <Button
                  color="chatbox-brand"
                  radius="xl"
                  leftSection={<ScalableIcon icon={IconPlus} size={16} />}
                  onClick={() => setShowCreate(true)}
                  size="sm"
                >
                  {t('Create First Knowledge Base')}
                </Button>
              </Stack>
            </Paper>
          ) : (
            kbList.map((kb) => (
              <Paper
                key={kb.id}
                p="md"
                style={{
                  borderRadius: 'var(--yachiyo-r-surface, 22px)',
                  border: '1px solid var(--settings-line, var(--chatbox-border-primary))',
                  background: 'var(--settings-fill, var(--chatbox-background-primary))',
                }}
              >
                <Stack gap="md">
                  <Stack gap="xs">
                    <Group justify="space-between" align="center" wrap="nowrap" gap="sm">
                      <Text fw={650} size="lg" style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
                        {kb.name}
                      </Text>
                      <Button size="compact-sm" variant="subtle" style={{ flexShrink: 0 }} onClick={() => handleEditKb(kb)}>
                        {t('Edit')}
                      </Button>
                    </Group>
                    <Stack gap={6}>
                      {isChatboxAIKnowledgeBase(kb) ? (
                        <Group gap="xs" wrap="wrap" align="center">
                          <Text size="xs" c="dimmed">
                            {t('Models')}:
                          </Text>
                          <Pill>Chatbox AI ({t('retired')})</Pill>
                        </Group>
                      ) : (
                        <>
                          <Group gap="xs" wrap="wrap" align="center">
                            <Text size="xs" c="dimmed">
                              {t('Parser')}:
                            </Text>
                            <Pill>{formatParserType(kb.documentParser?.type)}</Pill>
                            <Text size="xs" c="dimmed">
                              {t('Embedding')}:
                            </Text>
                            <ModelPill
                              modelValue={kb.embeddingModel}
                              formatModelName={formatModelName}
                              isProviderAvailable={isProviderAvailable}
                              type="embedding"
                              t={t}
                            />
                          </Group>
                          {(kb.rerankModel || kb.visionModel) && (
                            <Group gap="xs" wrap="wrap" align="center">
                              {kb.rerankModel && (
                                <>
                                  <Text size="xs" c="dimmed">
                                    {t('Rerank')}:
                                  </Text>
                                  <ModelPill
                                    modelValue={kb.rerankModel}
                                    formatModelName={formatModelName}
                                    isProviderAvailable={isProviderAvailable}
                                    type="rerank"
                                    t={t}
                                  />
                                </>
                              )}
                              {kb.visionModel && (
                                <>
                                  <Text size="xs" c="dimmed">
                                    {t('Vision')}:
                                  </Text>
                                  <ModelPill
                                    modelValue={kb.visionModel}
                                    formatModelName={formatModelName}
                                    isProviderAvailable={isProviderAvailable}
                                    type="vision"
                                    t={t}
                                  />
                                </>
                              )}
                            </Group>
                          )}
                        </>
                      )}
                    </Stack>
                  </Stack>
                  <KnowledgeBaseDocuments knowledgeBase={kb} />
                </Stack>
              </Paper>
            ))
          )}
        </Stack>
      )}
    </SettingsPage>
  )
}

export default KnowledgeBasePage
