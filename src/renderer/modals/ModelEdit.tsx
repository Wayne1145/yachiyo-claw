import NiceModal, { useModal } from '@ebay/nice-modal-react'
import { Button, Checkbox, Flex, NumberInput, Stack, Text, TextInput } from '@mantine/core'
import { ModelProviderEnum, type ProviderModelInfo } from '@shared/types'
import { IconAlertCircle } from '@tabler/icons-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { createModelDependencies } from '@/adapters'
import { AdaptiveSelect } from '@/components/AdaptiveSelect'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import platform from '@/platform'
import { useSettingsStore } from '@/stores/settingsStore'
import { type ModelTestState, testModelCapabilities } from '@/utils/model-tester'

const ModelEdit = NiceModal.create((props: { model?: ProviderModelInfo; providerId?: string }) => {
  const modal = useModal()
  const { t } = useTranslation()
  const settings = useSettingsStore((state) => state)

  const isNew = !props.model
  const [modelId, setModelId] = useState(props.model?.modelId || '')
  const [nickname, setNickname] = useState(props.model?.nickname || '')
  const [capabilities, setCapabilities] = useState(props.model?.capabilities || [])
  const [type, setType] = useState<ProviderModelInfo['type']>(props.model?.type || 'chat')
  const [apiStyle, setApiStyle] = useState<ProviderModelInfo['apiStyle']>(props.model?.apiStyle || 'openai')
  const [contextWindow, setContextWindow] = useState<number | undefined>(props.model?.contextWindow)
  const [maxOutput, setMaxOutput] = useState<number | undefined>(props.model?.maxOutput)
  const [testState, setTestState] = useState<ModelTestState>({
    testing: false,
  })

  const typeOptions = [
    { value: 'chat', label: t('Chat')?.toString() ?? 'Chat' },
    { value: 'image', label: t('Image')?.toString() ?? 'Image' },
    { value: 'embedding', label: t('Embedding')?.toString() ?? 'Embedding' },
    { value: 'rerank', label: t('Rerank')?.toString() ?? 'Rerank' },
  ]

  useEffect(() => {
    setModelId(props.model?.modelId || '')
    setNickname(props.model?.nickname || '')
    setCapabilities(props.model?.capabilities || [])
    setType(props.model?.type || 'chat')
    setApiStyle(props.model?.apiStyle || 'openai')
    setContextWindow(props.model?.contextWindow)
    setMaxOutput(props.model?.maxOutput)
    setTestState({ testing: false })
  }, [props])

  const handleTestModel = async () => {
    const trimmedModelId = modelId.trim()
    if (!trimmedModelId || !props.providerId) return

    const configs = await platform.getConfig()
    const dependencies = await createModelDependencies()

    await testModelCapabilities({
      providerId: props.providerId,
      modelId: trimmedModelId,
      settings,
      configs,
      dependencies,
      onStateChange: (state) => {
        setTestState(state)

        // Auto-enable capabilities based on test results
        if (state.visionTest?.status === 'success') {
          setCapabilities((prev = []) => (prev.includes('vision') ? prev : [...prev, 'vision']))
        }
        if (state.toolTest?.status === 'success') {
          setCapabilities((prev = []) => (prev.includes('tool_use') ? prev : [...prev, 'tool_use']))
        }
      },
    })
  }

  const handleCancel = () => {
    modal.resolve()
    modal.hide()
  }

  const handleSave = () => {
    const trimmedModelId = modelId.trim()
    if (!trimmedModelId) return
    modal.resolve({
      modelId: trimmedModelId,
      type,
      apiStyle: props.providerId === ModelProviderEnum.Yachiyo ? apiStyle : props.model?.apiStyle,
      nickname: nickname.trim() || undefined,
      capabilities,
      contextWindow,
      maxOutput,
    })
    modal.hide()
  }

  return (
    <AdaptiveModal
      keepMounted={false}
      opened={modal.visible}
      onClose={handleCancel}
      title={t('Edit Model')}
      centered={true}
      w={456}
      className="settings-surface"
    >
      <Stack gap="md">
        {/* Model ID & NickName */}
        <Stack gap="sm">
          <TextInput
            label={t('Model ID')}
            disabled={!isNew}
            value={modelId}
            onChange={(e) => setModelId(e.currentTarget.value)}
          />
          <TextInput
            label={t('Nickname')}
            placeholder={String(t('optional') ?? 'optional')}
            value={nickname}
            onChange={(e) => setNickname(e.target.value)}
          />
        </Stack>

        {/* Model Type */}
        <Stack gap="xs">
          <Text fw="600">{t('Model Type')}</Text>
          <AdaptiveSelect
            classNames={{ dropdown: 'pointer-events-auto' }}
            allowDeselect={false}
            styles={{
              label: {
                fontWeight: 400,
              },
            }}
            data={typeOptions}
            value={type}
            onChange={(v) => setType(v as ProviderModelInfo['type'])}
          />
        </Stack>

        {props.providerId === ModelProviderEnum.Yachiyo && type === 'chat' && (
          <Stack gap="xs">
            <Text fw="600">{t('API 协议')}</Text>
            <AdaptiveSelect
              allowDeselect={false}
              data={[
                { value: 'openai', label: 'OpenAI Chat Completions' },
                { value: 'openai-responses', label: 'OpenAI Responses' },
                { value: 'anthropic', label: 'Anthropic Messages' },
              ]}
              value={apiStyle}
              onChange={(value) => setApiStyle(value as ProviderModelInfo['apiStyle'])}
            />
            <Text size="xs" c="dimmed">
              {t('Yachiyo API 会按所选协议调用同一模型；主机地址保持固定。')}
            </Text>
          </Stack>
        )}

        {/* Capabilities */}
        {type === 'chat' && (
          <Stack gap="xs">
            <Text fw="600">{t('Capabilities')}</Text>
            <Flex align="center" gap="md" wrap="wrap">
              <Checkbox
                style={{ flex: '1 1 96px', minWidth: 0 }}
                label={t('Vision')}
                checked={capabilities?.includes('vision')}
                onChange={(e) => {
                  const checked = e.currentTarget.checked
                  if (checked) {
                    setCapabilities([...(capabilities || []), 'vision'])
                  } else {
                    setCapabilities([...(capabilities?.filter((c) => c !== 'vision') || [])])
                  }
                }}
              />
              <Checkbox
                style={{ flex: '1 1 96px', minWidth: 0 }}
                label={t('Reasoning')}
                checked={capabilities?.includes('reasoning')}
                onChange={(e) => {
                  const checked = e.currentTarget.checked
                  if (checked) {
                    setCapabilities([...(capabilities || []), 'reasoning'])
                  } else {
                    setCapabilities([...(capabilities?.filter((c) => c !== 'reasoning') || [])])
                  }
                }}
              />
              <Checkbox
                style={{ flex: '1 1 96px', minWidth: 0 }}
                label={t('Tool use')}
                checked={capabilities?.includes('tool_use')}
                onChange={(e) => {
                  const checked = e.currentTarget.checked
                  if (checked) {
                    setCapabilities([...(capabilities || []), 'tool_use'])
                  } else {
                    setCapabilities([...(capabilities?.filter((c) => c !== 'tool_use') || [])])
                  }
                }}
              />
            </Flex>
          </Stack>
        )}

        {/* Context Window and Max Output */}
        <Stack gap="xs">
          <Text fw="600">{t('Advanced Settings')}</Text>
          <Flex gap="md" wrap="wrap">
            <Stack gap="xs" style={{ flex: '1 1 150px', minWidth: 0 }}>
              <Text size="sm">{t('Context Window')}</Text>
              <NumberInput
                placeholder={String(t('e.g. 128000'))}
                value={contextWindow}
                onChange={(value) => setContextWindow(typeof value === 'number' ? value : undefined)}
                min={1}
                max={10_000_000}
                step={1000}
                thousandSeparator=","
                clampBehavior="strict"
              />
            </Stack>
            <Stack gap="xs" style={{ flex: '1 1 150px', minWidth: 0 }}>
              <Text size="sm">{t('Max Output Tokens')}</Text>
              <NumberInput
                placeholder={String(t('e.g. 4096'))}
                value={maxOutput}
                onChange={(value) => setMaxOutput(typeof value === 'number' ? value : undefined)}
                min={1}
                max={1_000_000}
                step={100}
                thousandSeparator=","
                clampBehavior="strict"
              />
            </Stack>
          </Flex>
        </Stack>

        {testState.basicTest?.status === 'success' ? (
          <div className="settings-callout" data-tone="success">
            <Stack gap={4}>
              <Text size="sm" c="chatbox-success" fw={580}>
                {t('Test successful')}
              </Text>
              {testState.visionTest?.status === 'error' && testState.visionTest.error && (
                <Text size="xs" c="chatbox-error" style={{ overflowWrap: 'anywhere' }}>
                  {t('Vision')}: {testState.visionTest.error}
                </Text>
              )}
              {testState.toolTest?.status === 'error' && testState.toolTest.error && (
                <Text size="xs" c="chatbox-error" style={{ overflowWrap: 'anywhere' }}>
                  {t('Tool use')}: {testState.toolTest.error}
                </Text>
              )}
            </Stack>
          </div>
        ) : testState.basicTest?.status === 'error' ? (
          <div className="settings-callout" data-tone="error" role="alert">
            <Stack gap={4}>
              <Flex align="center" gap="xs">
                <IconAlertCircle size={16} className="shrink-0 text-chatbox-tint-error" aria-hidden="true" />
                <Text size="sm" fw={580} c="chatbox-error">
                  {t('Test failed')}
                </Text>
              </Flex>
              {testState.basicTest.error && (
                <Text size="xs" c="chatbox-error" style={{ overflowWrap: 'anywhere' }}>
                  {testState.basicTest.error}
                </Text>
              )}
            </Stack>
          </div>
        ) : null}

        <AdaptiveModal.Actions>
          <AdaptiveModal.CloseButton onClick={handleCancel} />
          <Button
            variant="light"
            loading={testState.testing}
            disabled={testState.testing || !modelId.trim() || !props.providerId}
            onClick={handleTestModel}
          >
            {t('Test Model')}
          </Button>
          <Button onClick={handleSave} disabled={!modelId.trim()}>
            {t('Save')}
          </Button>
        </AdaptiveModal.Actions>
      </Stack>
    </AdaptiveModal>
  )
})

export default ModelEdit
