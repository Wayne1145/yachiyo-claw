import NiceModal from '@ebay/nice-modal-react'
import { ActionIcon, Button, Collapse, Flex, Stack, Text, Tooltip } from '@mantine/core'
import type { Message } from '@shared/types'
import { getMessageText } from '@shared/utils/message'
import { IconChevronDown, IconChevronUp, IconPencil, IconTrash } from '@tabler/icons-react'
import { type FC, memo, useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import Markdown from '@/components/Markdown'
import { useIsSmallScreen } from '@/hooks/useScreenChange'
import { cn } from '@/lib/utils'
import { useSettingsStore } from '@/stores/settingsStore'
import { AdaptiveModal } from '../common/AdaptiveModal'
import { ScalableIcon } from '../common/ScalableIcon'

interface SummaryMessageProps {
  msg: Message
  className?: string
  isLatestSummary?: boolean
  onDelete?: () => void
  sessionId: string
}

const SummaryMessage: FC<SummaryMessageProps> = ({ msg, className, isLatestSummary, onDelete, sessionId }) => {
  const { t } = useTranslation()
  const isSmallScreen = useIsSmallScreen()
  const [expanded, setExpanded] = useState(false)
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false)
  const { enableMarkdownRendering, enableLaTeXRendering, enableMermaidRendering } = useSettingsStore(
    useShallow((state) => ({
      enableMarkdownRendering: state.enableMarkdownRendering,
      enableLaTeXRendering: state.enableLaTeXRendering,
      enableMermaidRendering: state.enableMermaidRendering,
    }))
  )

  const summaryText = getMessageText(msg)

  const handleConfirmDelete = () => {
    setShowDeleteConfirm(false)
    onDelete?.()
  }

  const handleEdit = useCallback(() => {
    void NiceModal.show('message-edit', { sessionId, msg, hideSaveAndResend: true })
  }, [sessionId, msg])

  const summaryBadge = (
    <button
      type="button"
      className={cn(
        'inline-flex cursor-pointer select-none items-center rounded-full border-0 bg-chatbox-background-secondary text-chatbox-tint-tertiary outline-none transition-colors hover:bg-chatbox-background-secondary-hover [-webkit-tap-highlight-color:transparent]',
        isSmallScreen ? 'min-h-[44px] px-4 py-2' : 'px-3 py-1'
      )}
      aria-expanded={expanded}
      onClick={() => setExpanded(!expanded)}
    >
      <span className="mr-1 inline-flex items-center">
        <ScalableIcon icon={expanded ? IconChevronUp : IconChevronDown} size={14} />
      </span>
      <Text span size="xs" c="chatbox-tertiary" className="whitespace-nowrap">
        {t('Earlier messages summarized')}
      </Text>
    </button>
  )

  return (
    <div className={cn('w-full py-4 group/summary', className)}>
      <Flex align="center" gap="xs" className="w-full">
        <div className="flex-1 h-px bg-chatbox-border-primary" />
        {summaryBadge}
        <div className="flex-1 h-px bg-chatbox-border-primary" />
      </Flex>

      <Collapse in={expanded}>
        <div className="msg-block mt-3 mx-4 p-3 rounded-md bg-chatbox-background-secondary border border-solid border-chatbox-border-primary">
          {enableMarkdownRendering ? (
            <Markdown
              uniqueId={`summary-${msg.id}`}
              enableLaTeXRendering={enableLaTeXRendering}
              enableMermaidRendering={enableMermaidRendering}
            >
              {summaryText}
            </Markdown>
          ) : (
            <Text size="sm" c="chatbox-secondary" className="whitespace-pre-wrap">
              {summaryText}
            </Text>
          )}

          {isLatestSummary && (
            <Flex gap={0} mt="xs" className="opacity-100 sm:opacity-0 sm:group-hover/summary:opacity-100 transition-opacity">
              <Tooltip label={t('Edit')} openDelay={1000} withArrow disabled={isSmallScreen}>
                <ActionIcon
                  variant="subtle"
                  w={isSmallScreen ? 44 : 'auto'}
                  h={isSmallScreen ? 44 : 'auto'}
                  miw={isSmallScreen ? 44 : 'auto'}
                  mih={isSmallScreen ? 44 : 'auto'}
                  p={isSmallScreen ? 0 : 4}
                  bd={0}
                  color="chatbox-secondary"
                  aria-label={String(t('Edit'))}
                  onClick={handleEdit}
                >
                  <ScalableIcon icon={IconPencil} size={isSmallScreen ? 18 : 16} />
                </ActionIcon>
              </Tooltip>
              {onDelete && (
                <Tooltip label={t('Delete')} openDelay={1000} withArrow disabled={isSmallScreen}>
                  <ActionIcon
                    variant="subtle"
                    w={isSmallScreen ? 44 : 'auto'}
                    h={isSmallScreen ? 44 : 'auto'}
                    miw={isSmallScreen ? 44 : 'auto'}
                    mih={isSmallScreen ? 44 : 'auto'}
                    p={isSmallScreen ? 0 : 4}
                    bd={0}
                    color="chatbox-secondary"
                    aria-label={String(t('Delete'))}
                    onClick={() => setShowDeleteConfirm(true)}
                  >
                    <ScalableIcon icon={IconTrash} size={isSmallScreen ? 18 : 16} />
                  </ActionIcon>
                </Tooltip>
              )}
            </Flex>
          )}
        </div>
      </Collapse>

      <AdaptiveModal
        opened={showDeleteConfirm}
        onClose={() => setShowDeleteConfirm(false)}
        title={t('Delete Summary')}
        centered
        size="sm"
      >
        <Stack gap="md">
          <Text size="sm">{t('Deleting this summary will restore original messages to context calculation.')}</Text>
          <AdaptiveModal.Actions>
            <Button variant="default" mih={isSmallScreen ? 44 : undefined} onClick={() => setShowDeleteConfirm(false)}>
              {t('Cancel')}
            </Button>
            <Button color="red" mih={isSmallScreen ? 44 : undefined} onClick={handleConfirmDelete}>
              {t('Delete')}
            </Button>
          </AdaptiveModal.Actions>
        </Stack>
      </AdaptiveModal>
    </div>
  )
}

export default memo(SummaryMessage)
