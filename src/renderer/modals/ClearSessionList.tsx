import NiceModal, { useModal } from '@ebay/nice-modal-react'
import { Button, Input, Stack, Text } from '@mantine/core'
import { type ChangeEvent, useEffect, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import { trackingEvent } from '@/packages/event'
import { toastError } from '@/packages/toast'
import { clearConversationList } from '@/stores/session/crud'

const ClearSessionList = NiceModal.create(() => {
  const modal = useModal()
  const { t } = useTranslation()
  const [value, setValue] = useState(100)
  const [cleaning, setCleaning] = useState(false)
  const [cleanError, setCleanError] = useState<string | null>(null)
  const handleInput = (event: ChangeEvent<HTMLInputElement>) => {
    const digits = event.target.value.replace(/\D+/g, '')
    if (!digits) {
      setValue(0)
      return
    }
    const int = Number.parseInt(digits, 10)
    if (Number.isFinite(int) && int >= 0) {
      setValue(Math.min(int, 9999))
    }
  }

  useEffect(() => {
    trackingEvent('clear_conversation_list_window', { event_category: 'screen_view' })
  }, [])

  const handleClose = () => {
    if (cleaning) return
    setCleanError(null)
    modal.resolve()
    modal.hide()
  }

  const clean = async () => {
    if (cleaning) return
    setCleaning(true)
    setCleanError(null)
    try {
      await clearConversationList(value)
      trackingEvent('clear_conversation_list', { event_category: 'user' })
      modal.resolve()
      modal.hide()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(t('Failed to clear conversation list'))
      setCleanError(message)
      toastError(message)
    } finally {
      setCleaning(false)
    }
  }

  return (
    <AdaptiveModal
      opened={modal.visible}
      onClose={handleClose}
      centered
      title={t('Clear Conversation List')}
      className="settings-surface"
    >
      <Stack gap="sm">
        <div>
          <Trans
            i18nKey="Keep only the Top <input /> Conversations in List and Permanently Delete the Rest"
            values={{ n: value }}
            components={{
              input: (
                <Input
                  key={'0'}
                  inputMode="numeric"
                  pattern="[0-9]*"
                  value={value}
                  onChange={handleInput}
                  aria-label={String(t('Clear Conversation List'))}
                  className="inline-block w-[4em]"
                  classNames={{ input: '!border-0 !border-b !rounded-none !bg-transparent !text-center' }}
                />
              ),
            }}
          />
        </div>
        <Text size="xs" c="dimmed">
          {t('This action cannot be undone.')}
        </Text>
        {cleanError && (
          <div className="settings-callout" data-tone="error" role="alert">
            <Text size="xs" c="chatbox-error" style={{ overflowWrap: 'anywhere' }}>
              {cleanError}
            </Text>
          </div>
        )}
      </Stack>

      <AdaptiveModal.Actions>
        <AdaptiveModal.CloseButton onClick={handleClose} disabled={cleaning} />
        <Button onClick={() => void clean()} color="chatbox-error" loading={cleaning}>
          {t('clean it up')}
        </Button>
      </AdaptiveModal.Actions>
    </AdaptiveModal>
  )
})

export default ClearSessionList
