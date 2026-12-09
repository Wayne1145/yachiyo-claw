import NiceModal, { useModal } from '@ebay/nice-modal-react'
import { ActionIcon, Button, Flex, Stack, Text } from '@mantine/core'
import { IconReload, IconX } from '@tabler/icons-react'
import clsx from 'clsx'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Artifact } from '@/components/Artifact'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import '@/components/settings/settings.css'
import { useIsSmallScreen } from '@/hooks/useScreenChange'

export interface ArtifactPreviewProps {
  htmlCode: string
}

const ArtifactPreview = NiceModal.create(({ htmlCode }: ArtifactPreviewProps) => {
  const modal = useModal()
  const { t } = useTranslation()
  const [reloadSign, setReloadSign] = useState(0)
  const onReload = () => {
    setReloadSign(Math.random())
  }
  const onClose = () => {
    modal.resolve()
    modal.hide()
  }
  const isSmallScreen = useIsSmallScreen()

  return (
    <AdaptiveModal
      opened={modal.visible}
      onClose={onClose}
      withCloseButton={!isSmallScreen}
      className={clsx('settings-surface', isSmallScreen && 'yachiyo-artifact-preview-sheet')}
      title={
        <Flex align="center" justify="space-between" gap="xs" py={2} w="100%">
          <Text fw={600} size="md">
            {t('Preview')}
          </Text>
          {isSmallScreen && (
            <Flex align="center" gap="xs">
              <ActionIcon
                variant="subtle"
                color="gray"
                size={44}
                onClick={onReload}
                aria-label={String(t('Refresh'))}
                title={String(t('Refresh'))}
              >
                <IconReload size={18} />
              </ActionIcon>
              <ActionIcon
                variant="subtle"
                color="gray"
                size={44}
                onClick={onClose}
                aria-label={String(t('Close'))}
                title={String(t('Close'))}
              >
                <IconX size={18} />
              </ActionIcon>
            </Flex>
          )}
        </Flex>
      }
      size="100%"
      classNames={{
        content: clsx('flex flex-col', isSmallScreen ? 'yachiyo-artifact-preview-content' : 'max-w-5xl h-4/5'),
        header: 'flex-0 pt-[var(--mobile-safe-area-inset-top,0px)] !pb-0',
        body: clsx('flex-1 min-h-0', isSmallScreen ? 'pt-0 px-0 pb-[var(--mobile-safe-area-inset-bottom,0px)]' : ''),
      }}
      fullScreen={isSmallScreen}
      centered
      radius={0}
      transitionProps={{ transition: 'slide-up', duration: 200 }}
    >
      <Stack className={clsx('min-h-0 flex-1', isSmallScreen ? 'yachiyo-artifact-preview-body' : 'h-full')} gap="md">
        <Artifact htmlCode={htmlCode} reloadSign={reloadSign} className="flex-1 min-h-0" />
        {!isSmallScreen && (
          <AdaptiveModal.Actions>
            <AdaptiveModal.CloseButton onClick={onClose}>{t('Close')}</AdaptiveModal.CloseButton>
            <Button variant="light" color="chatbox-brand" onClick={onReload}>
              {t('Refresh')}
            </Button>
          </AdaptiveModal.Actions>
        )}
      </Stack>
    </AdaptiveModal>
  )
})

export default ArtifactPreview
