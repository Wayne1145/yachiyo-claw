import NiceModal, { useModal } from '@ebay/nice-modal-react'
import { Button, Text } from '@mantine/core'
import { IconCheck, IconCopy } from '@tabler/icons-react'
import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import { ScalableIcon } from '@/components/common/ScalableIcon'
import { useCopied } from '@/hooks/useCopied'

interface JsonViewerProps {
  title: string
  data: unknown
}

const JsonViewer = NiceModal.create(({ title, data }: JsonViewerProps) => {
  const modal = useModal()
  const { t } = useTranslation()
  const prettyJson = useMemo(() => {
    try {
      const serialized = JSON.stringify(data, null, 2)
      return serialized ?? String(data)
    } catch {
      try {
        return String(data)
      } catch {
        return '[Unserializable data]'
      }
    }
  }, [data])
  const { copied, copy } = useCopied(prettyJson)

  const onClose = () => {
    modal.resolve()
    modal.hide()
  }

  return (
    <AdaptiveModal
      opened={modal.visible}
      onClose={onClose}
      size="xl"
      centered
      title={title}
      className="settings-surface"
    >
      <div
        className="bg-chatbox-background-secondary border border-solid border-chatbox-border-primary max-h-[60vh] max-h-[60dvh] overflow-y-auto p-sm"
        style={{ borderRadius: 'var(--yachiyo-r-control, 14px)' }}
      >
        <Text
          component="pre"
          style={{
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
            fontFamily: 'monospace',
            fontSize: '0.9rem',
          }}
        >
          {prettyJson}
        </Text>
      </div>

      <AdaptiveModal.Actions>
        <AdaptiveModal.CloseButton onClick={onClose} />
        <Button
          onClick={copy}
          variant="light"
          leftSection={<ScalableIcon size={16} icon={copied ? IconCheck : IconCopy} />}
        >
          {copied ? t('copied to clipboard') : t('copy')}
        </Button>
      </AdaptiveModal.Actions>
    </AdaptiveModal>
  )
})

export default JsonViewer
