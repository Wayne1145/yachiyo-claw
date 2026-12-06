import NiceModal, { useModal } from '@ebay/nice-modal-react'
import { Button, Input, Stack, Text } from '@mantine/core'
import { type ChangeEvent, useEffect, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import { trackingEvent } from '@/packages/event'
import { clearConversationList } from '@/stores/sessionActions'

const ClearSessionList = NiceModal.create(() => {
  const modal = useModal()
  const { t } = useTranslation()
  const [value, setValue] = useState(100)
  const [cleaning, setCleaning] = useState(false)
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

  const clean = async () => {
    if (cleaning) return
    setCleaning(true)
    try {
      await clearConversationList(value)
      trackingEvent('clear_conversation_list', { event_category: 'user' })
      handleClose()
    } finally {
      setCleaning(false)
    }
  }

  const handleClose = () => {
    modal.resolve()
    modal.hide()
  }

  return (
    <AdaptiveModal
      opened={modal.visible}
      onClose={() => {
        modal.resolve()
        modal.hide()
      }}
      centered
      title={t('Clear Conversation List')}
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
      </Stack>

      <AdaptiveModal.Actions>
        <AdaptiveModal.CloseButton onClick={handleClose} />
        <Button onClick={clean} color="chatbox-error" loading={cleaning}>
          {t('clean it up')}
        </Button>
      </AdaptiveModal.Actions>
    </AdaptiveModal>
  )
})

export default ClearSessionList
