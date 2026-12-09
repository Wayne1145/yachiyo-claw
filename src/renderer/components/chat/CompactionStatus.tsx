import { ActionIcon, Box, Button, Collapse, Flex, Text, Tooltip } from '@mantine/core'
import {
  IconAlertCircle,
  IconCheck,
  IconChevronDown,
  IconChevronUp,
  IconCopy,
  IconLoader2,
  IconX,
} from '@tabler/icons-react'
import { useAtomValue } from 'jotai'
import { memo, useCallback, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useCopied } from '@/hooks/useCopied'
import { useIsSmallScreen } from '@/hooks/useScreenChange'
import { runCompactionWithUIState } from '@/packages/context-management/compaction'
import { compactionUIStateMapAtom, setCompactionUIState } from '@/stores/atoms'
import { ScalableIcon } from '../common/ScalableIcon'

const MAX_CHARS = 200
const MAX_LINES = 3

function shouldTruncate(text: string): boolean {
  if (text.length > MAX_CHARS) return true
  const lineCount = text.split('\n').length
  return lineCount > MAX_LINES
}

function getTruncatedText(text: string): string {
  if (text.length > MAX_CHARS) {
    return `${text.slice(0, MAX_CHARS)}...`
  }
  const lines = text.split('\n')
  if (lines.length > MAX_LINES) {
    return `${lines.slice(0, MAX_LINES).join('\n')}...`
  }
  return text
}

interface CompactionStatusProps {
  sessionId: string
}

export const CompactionStatus = memo(function CompactionStatus({ sessionId }: CompactionStatusProps) {
  const { t } = useTranslation()
  const isSmallScreen = useIsSmallScreen()
  const compactionStateMap = useAtomValue(compactionUIStateMapAtom)
  const [expanded, setExpanded] = useState(false)

  const compactionState = useMemo(() => {
    return compactionStateMap[sessionId] ?? { status: 'idle', error: null, streamingText: '' }
  }, [compactionStateMap, sessionId])

  const lastLine = useMemo(() => {
    const lines = compactionState.streamingText.split('\n').filter((line) => line.trim() !== '')
    return lines[lines.length - 1] || ''
  }, [compactionState.streamingText])

  const errorText = (compactionState.error ?? t('Compaction failed')) as string
  const { copied, copy } = useCopied(errorText)
  const isTruncated = shouldTruncate(errorText)

  const handleRetry = useCallback(() => {
    void runCompactionWithUIState(sessionId)
  }, [sessionId])

  const handleDismiss = useCallback(() => {
    setCompactionUIState(sessionId, { status: 'idle', error: null, streamingText: '' })
  }, [sessionId])

  if (compactionState.status === 'idle') {
    return null
  }

  if (compactionState.status === 'failed') {
    return (
      <Box className="rounded-xl border border-solid border-chatbox-border-error bg-chatbox-background-error-secondary shadow-sm p-3">
        <Flex align="flex-start" justify="space-between" gap="xs">
          {isTruncated ? (
            <button
              type="button"
              aria-expanded={expanded}
              className="flex flex-1 min-w-0 items-start gap-2 border-0 bg-transparent p-0 text-left cursor-pointer outline-none"
              onClick={() => setExpanded(!expanded)}
            >
              <ScalableIcon icon={IconAlertCircle} size={16} className="text-chatbox-tint-error flex-shrink-0 mt-0.5" />
              <span aria-hidden="true" className="mt-0.5 inline-flex shrink-0 text-chatbox-tint-error">
                {expanded ? <IconChevronUp size={14} /> : <IconChevronDown size={14} />}
              </span>
              <Text
                size="sm"
                c="chatbox-error"
                className={`min-w-0 ${!expanded ? 'truncate' : 'whitespace-pre-wrap break-all'}`}
              >
                {!expanded ? getTruncatedText(errorText) : errorText}
              </Text>
            </button>
          ) : (
            <Flex align="flex-start" gap="xs" className="flex-1 min-w-0">
              <ScalableIcon icon={IconAlertCircle} size={16} className="text-chatbox-tint-error flex-shrink-0 mt-0.5" />
              <Text size="sm" c="chatbox-error" className="min-w-0 whitespace-pre-wrap break-all">
                {errorText}
              </Text>
            </Flex>
          )}
          <Flex align="center" gap="xs" className="flex-shrink-0">
            <Button
              size={isSmallScreen ? 'sm' : 'xs'}
              mih={isSmallScreen ? 44 : undefined}
              variant="light"
              color="chatbox-error"
              onClick={handleRetry}
            >
              {t('Retry')}
            </Button>
            <Tooltip label={t('Dismiss')} disabled={isSmallScreen}>
              <ActionIcon
                size={isSmallScreen ? 44 : 'xs'}
                variant="subtle"
                color="chatbox-error"
                aria-label={String(t('Dismiss'))}
                onClick={handleDismiss}
              >
                <IconX size={isSmallScreen ? 18 : 14} />
              </ActionIcon>
            </Tooltip>
          </Flex>
        </Flex>
        <Collapse in={expanded || !isTruncated}>
          <Flex justify="flex-end" mt="xs">
            <Tooltip label={t('Copy')} withArrow openDelay={1000} disabled={isSmallScreen}>
              <ActionIcon
                variant="subtle"
                size={isSmallScreen ? 44 : 'sm'}
                color="chatbox-error"
                aria-label={String(t('Copy'))}
                onClick={(e) => {
                  e.stopPropagation()
                  copy()
                }}
              >
                {copied ? <IconCheck size={isSmallScreen ? 18 : 14} /> : <IconCopy size={isSmallScreen ? 18 : 14} />}
              </ActionIcon>
            </Tooltip>
          </Flex>
        </Collapse>
      </Box>
    )
  }

  return (
    <Box className="rounded-xl bg-chatbox-background-tertiary border border-chatbox-border-primary shadow-sm p-3">
      <Flex align="center" gap="xs" justify="center">
        <ScalableIcon icon={IconLoader2} size={16} className="animate-spin text-chatbox-tint-tertiary" />
        <Text size="sm" c="chatbox-tertiary">
          {t('Compacting conversation...')}
        </Text>
      </Flex>
      {lastLine && (
        <Text size="xs" c="dimmed" className="text-center mt-1 truncate">
          {lastLine}
        </Text>
      )}
    </Box>
  )
})
