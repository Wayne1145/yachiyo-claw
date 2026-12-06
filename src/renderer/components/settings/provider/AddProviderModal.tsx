import { Button, Stack, TextInput } from '@mantine/core'
import { ModelProviderType } from '@shared/types'
import { useNavigate } from '@tanstack/react-router'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { v4 as uuidv4 } from 'uuid'
import { AdaptiveSelect } from '@/components/AdaptiveSelect'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import { useSettingsStore } from '@/stores/settingsStore'

interface AddProviderModalProps {
  opened: boolean
  onClose: () => void
}

export function AddProviderModal({ opened, onClose }: AddProviderModalProps) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const setSettings = useSettingsStore((s) => s.setSettings)
  const customProviders = useSettingsStore((s) => s.customProviders)
  const [newProviderName, setNewProviderName] = useState('')
  const [nameTouched, setNameTouched] = useState(false)
  const [newProviderMode, setNewProviderMode] = useState<ModelProviderType>(ModelProviderType.OpenAI)

  const handleAddProvider = () => {
    setNameTouched(true)
    const trimmedName = newProviderName.trim()
    if (!trimmedName) return
    const pid = `custom-provider-${uuidv4()}`
    setSettings({
      customProviders: [
        ...(customProviders || []),
        {
          id: pid,
          name: trimmedName,
          type: newProviderMode,
          isCustom: true,
        },
      ],
    })
    setNewProviderName('')
    setNameTouched(false)
    onClose()
    navigate({
      to: '/settings/provider/$providerId',
      params: {
        providerId: pid,
      },
    })
  }

  return (
    <AdaptiveModal size="sm" opened={opened} onClose={onClose} centered title={t('Add provider')} className="settings-surface">
      <Stack gap="sm">
        <TextInput
          label={t('Name')}
          value={newProviderName}
          onChange={(e) => {
            setNewProviderName(e.currentTarget.value)
            if (!nameTouched) setNameTouched(true)
          }}
          onBlur={() => setNameTouched(true)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && newProviderName.trim()) {
              e.preventDefault()
              handleAddProvider()
            }
          }}
          required
          error={nameTouched && !newProviderName.trim() ? t('Name is required') : ''}
        />
        <AdaptiveSelect
          label={t('API Mode')}
          value={newProviderMode}
          allowDeselect={false}
          comboboxProps={{ withinPortal: false }}
          classNames={{ dropdown: 'pointer-events-auto' }}
          onChange={(value) => setNewProviderMode(value as ModelProviderType)}
          data={[
            {
              value: ModelProviderType.OpenAI,
              label: t('OpenAI API Compatible'),
            },
            {
              value: ModelProviderType.OpenAIResponses,
              label: t('OpenAI Responses API Compatible'),
            },
            {
              value: ModelProviderType.Claude,
              label: t('Claude API Compatible'),
            },
            {
              value: ModelProviderType.Gemini,
              label: t('Google Gemini API Compatible'),
            },
          ]}
        />
        <AdaptiveModal.Actions>
          <AdaptiveModal.CloseButton onClick={onClose} />
          <Button onClick={handleAddProvider} disabled={!newProviderName.trim()}>
            {t('Add')}
          </Button>
        </AdaptiveModal.Actions>
      </Stack>
    </AdaptiveModal>
  )
}
