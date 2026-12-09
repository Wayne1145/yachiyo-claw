import { ActionIcon, Button, Flex, Loader, Text, Tooltip } from '@mantine/core'
import { aiProviderNameHash } from '@shared/models'
import type { Message } from '@shared/types'
import { IconCheck, IconChevronDown, IconChevronUp, IconCopy, IconLanguage, IconReload } from '@tabler/icons-react'
import type React from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Trans, useTranslation } from 'react-i18next'
import { useCopied } from '@/hooks/useCopied'
import { useIsSmallScreen } from '@/hooks/useScreenChange'
import { navigateToSettings } from '@/modals/Settings'
import { translateTexts } from '@/packages/translation'
import * as settingActions from '@/stores/settingActions'
import { useLanguage } from '@/stores/settingsStore'
import { explainRequestError, parseHttpStatus } from './message-error-explanations'

const MAX_CHARS = 200
const MAX_LINES = 3

/**
 * Detect HTML content in error messages (e.g., gateway error pages).
 */
function isHtmlContent(text: string): boolean {
  const trimmed = text.trimStart().toLowerCase()
  return trimmed.startsWith('<!doctype') || trimmed.startsWith('<html')
}

/**
 * i18n keys for common HTTP status code errors.
 * These provide user-friendly, translatable messages for server errors.
 */
function getRequestId(msg: Message): string | undefined {
  const requestId = msg.errorExtra?.['requestId']
  if (typeof requestId !== 'string' || requestId.length === 0) {
    return undefined
  }
  const uniqueRequestIds = [
    ...new Set(
      requestId
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean)
    ),
  ]
  return uniqueRequestIds.length > 0 ? uniqueRequestIds.join(', ') : undefined
}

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

/**
 * Detects if an error message indicates a context length exceeded error from various AI providers.
 */
export function isContextLengthError(errorText: string | null | undefined): boolean {
  if (!errorText) return false
  const text = errorText.toLowerCase()

  if (text.includes('context_length_exceeded')) return true
  if (text.includes('prompt is too long')) return true
  if (text.includes('maximum context length')) return true
  if (text.includes('input token limit')) return true
  if (text.includes('token') && text.includes('exceed') && text.includes('limit')) return true
  if (text.includes('exceed') && text.includes('max_prompt_tokens')) return true

  return false
}

function ErrorActionButtons(props: {
  showTranslateButton: boolean
  translatedText: string | null
  isTranslating: boolean
  copied: boolean
  isSmallScreen: boolean
  inline?: boolean
  onTranslate: (e: React.MouseEvent) => void
  onCopy: (e: React.MouseEvent) => void
  t: (key: string) => string
}) {
  const { showTranslateButton, translatedText, isTranslating, copied, isSmallScreen, inline, onTranslate, onCopy, t } =
    props
  const actionSize = isSmallScreen ? 44 : 'sm'
  const iconSize = isSmallScreen ? 18 : 14
  return (
    <Flex justify="flex-end" mt={inline ? 0 : 2} gap={2} className="shrink-0">
      {showTranslateButton && (
        <Tooltip
          label={translatedText ? t('Show original') : t('Translate')}
          withArrow
          openDelay={1000}
          disabled={isSmallScreen}
        >
          <ActionIcon
            variant="subtle"
            size={actionSize}
            color="red"
            disabled={isTranslating}
            aria-label={String(translatedText ? t('Show original') : t('Translate'))}
            onClick={onTranslate}
          >
            {isTranslating ? <Loader size={iconSize} color="red" /> : <IconLanguage size={iconSize} />}
          </ActionIcon>
        </Tooltip>
      )}
      <Tooltip label={t('Copy')} withArrow openDelay={1000} disabled={isSmallScreen}>
        <ActionIcon variant="subtle" size={actionSize} color="red" aria-label={String(t('Copy'))} onClick={onCopy}>
          {copied ? <IconCheck size={iconSize} /> : <IconCopy size={iconSize} />}
        </ActionIcon>
      </Tooltip>
    </Flex>
  )
}

export default function MessageErrTips(props: { msg: Message; onRetry?: () => void; isBubbleLayout?: boolean }) {
  const { msg, onRetry, isBubbleLayout } = props
  const { t } = useTranslation()
  const isSmallScreen = useIsSmallScreen()
  const [expanded, setExpanded] = useState(false)
  const language = useLanguage()
  const [translatedText, setTranslatedText] = useState<string | null>(null)
  const [isTranslating, setIsTranslating] = useState(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const errorMessage = msg.errorExtra?.responseBody
    ? (() => {
        const body = String(msg.errorExtra.responseBody)
        // Don't display raw HTML error pages (e.g., 502/503/504 gateway errors)
        if (isHtmlContent(body)) {
          return msg.error || 'The server returned an error page. Please try again later.'
        }
        try {
          const json = JSON.parse(body)
          return JSON.stringify(json, null, 2)
        } catch {
          return body
        }
      })()
    : msg.error || ''

  // Reset translation when the underlying error changes (e.g. after retry)
  useEffect(() => {
    setTranslatedText(null)
  }, [errorMessage])

  const displayedErrorMessage = translatedText ?? errorMessage
  const requestId = getRequestId(msg)
  const { copied, copy } = useCopied(displayedErrorMessage)
  const isTruncated = shouldTruncate(errorMessage)
  const showTranslateButton = language !== 'en' && errorMessage.length > 0

  const handleTranslate = useCallback(async () => {
    if (translatedText) {
      setTranslatedText(null)
      return
    }
    setIsTranslating(true)
    try {
      const [result] = await translateTexts([errorMessage], language, { sourceLang: 'en' })
      if (!mountedRef.current) return
      setTranslatedText(result ?? null)
    } catch {
      // ignore
    } finally {
      if (mountedRef.current) setIsTranslating(false)
    }
  }, [errorMessage, language, translatedText])

  if (!msg.error) {
    return null
  }

  const tips: React.ReactNode[] = []

  if (isContextLengthError(msg.error) || isContextLengthError(errorMessage)) {
    tips.push(
      <Trans i18nKey="Your conversation has exceeded the model's context limit. Try compressing the conversation, starting a new chat, or reducing the number of context messages in settings." />
    )
  } else if (msg.error.startsWith('OCR Error')) {
    tips.push(
      <Trans
        i18nKey="OCR processing failed (provider: {{aiProvider}}). Please check your <OpenSettingButton>OCR model settings</OpenSettingButton> and ensure the configured model is available."
        values={{
          aiProvider: msg.errorExtra?.aiProvider || 'AI Provider',
        }}
        components={{
          OpenSettingButton: (
            <button
              type="button"
              className="inline cursor-pointer border-0 bg-transparent px-1 py-0.5 align-baseline italic underline text-current"
              onClick={() => {
                navigateToSettings('/default-models')
              }}
            />
          ),
        }}
      />
    )
  } else if (msg.error.startsWith('API Error')) {
    const explanation = explainRequestError(
      msg.error,
      errorMessage,
      parseHttpStatus(msg.error, msg.errorExtra?.httpStatusCode)
    )
    tips.push(
      <span>
        {t(explanation)}{' '}
        <button
          type="button"
          className="inline cursor-pointer border-0 bg-transparent px-1 py-0.5 align-baseline font-bold underline text-current"
          onClick={() => navigateToSettings(msg.aiProvider ? `/provider/${msg.aiProvider}` : '/provider')}
        >
          {t('检查提供商设置')}
        </button>
      </span>
    )
  } else if (msg.error.startsWith('Network Error')) {
    tips.push(
      <Trans
        i18nKey="network error tips"
        values={{
          host: msg.errorExtra?.host || 'AI Provider',
        }}
      />
    )
    const proxy = settingActions.getProxy()
    if (proxy) {
      tips.push(<Trans i18nKey="network proxy error tips" values={{ proxy }} />)
    }
  } else if (msg.errorCode === 10003) {
    tips.push(
      <Trans
        i18nKey="ai provider no implemented paint tips"
        values={{
          aiProvider: msg.aiProvider
            ? aiProviderNameHash[msg.aiProvider as keyof typeof aiProviderNameHash]
            : 'AI Provider',
        }}
        components={[
          <button
            key="link"
            type="button"
            className="inline cursor-pointer border-0 bg-transparent px-1 py-0.5 align-baseline font-bold underline text-current"
            onClick={() => {
              navigateToSettings()
            }}
          />,
        ]}
      />
    )
  } else {
    tips.push(
      <span>
        {t(explainRequestError(msg.error, errorMessage, parseHttpStatus(msg.error, msg.errorExtra?.httpStatusCode)))}
      </span>
    )
  }
  return (
    <div
      role="alert"
      className={`message-error-tips text-sm text-chatbox-tint-error ${isBubbleLayout ? 'py-2' : 'mx-1 sm:mx-0 px-4 py-3 rounded-2xl border border-solid border-chatbox-border-error bg-chatbox-background-error-secondary'}`}
    >
      {tips.map((tip, i) => (
        <b key={i}>{tip}</b>
      ))}
      {onRetry && (
        <Flex mt="xs" align="center">
          <Button
            variant="light"
            color="red"
            size={isSmallScreen ? 'sm' : 'xs'}
            mih={isSmallScreen ? 44 : undefined}
            radius="xl"
            leftSection={<IconReload size={15} />}
            onClick={onRetry}
          >
            {t('Retry')}
          </Button>
        </Flex>
      )}
      {requestId && (
        <Text size="xs" c="chatbox-tertiary" mt="xs" className="break-all select-text">
          {t('Request ID: {{requestId}}', { requestId })}
        </Text>
      )}
      <div className="mt-2.5">
        {isTruncated ? (
          <div className="text-sm rounded-xl border-0 bg-black/[0.04] dark:bg-white/[0.06] px-3 py-2 overflow-hidden">
            <button
              type="button"
              aria-expanded={expanded}
              className="flex w-full min-h-[44px] items-start gap-2 border-0 bg-transparent p-0 text-left text-inherit cursor-pointer outline-none"
              onClick={() => setExpanded(!expanded)}
            >
              <span
                aria-hidden="true"
                className="mt-0.5 inline-flex shrink-0 items-center justify-center text-chatbox-tint-error"
              >
                {expanded ? <IconChevronUp size={16} /> : <IconChevronDown size={16} />}
              </span>
              <span className="flex-1 min-w-0 whitespace-pre-wrap break-all">
                {expanded ? displayedErrorMessage : getTruncatedText(displayedErrorMessage)}
              </span>
            </button>
            <ErrorActionButtons
              showTranslateButton={showTranslateButton}
              translatedText={translatedText}
              isTranslating={isTranslating}
              copied={copied}
              isSmallScreen={isSmallScreen}
              onTranslate={() => {
                if (!expanded) setExpanded(true)
                void handleTranslate()
              }}
              onCopy={() => copy()}
              t={t}
            />
          </div>
        ) : (
          <div
            className={
              isSmallScreen
                ? 'flex flex-col text-sm rounded-xl border-0 bg-black/[0.04] dark:bg-white/[0.06] px-3 py-2 overflow-hidden'
                : 'flex items-start justify-between text-sm rounded-xl border-0 bg-black/[0.04] dark:bg-white/[0.06] px-3 py-2 overflow-hidden'
            }
          >
            <div className={isSmallScreen ? 'min-w-0 py-1 whitespace-pre-wrap break-all' : 'min-w-0 flex-1 pr-2 py-1 whitespace-pre-wrap break-all'}>
              {displayedErrorMessage}
            </div>
            <ErrorActionButtons
              showTranslateButton={showTranslateButton}
              translatedText={translatedText}
              isTranslating={isTranslating}
              copied={copied}
              isSmallScreen={isSmallScreen}
              inline={!isSmallScreen}
              onTranslate={() => void handleTranslate()}
              onCopy={() => copy()}
              t={t}
            />
          </div>
        )}
      </div>
    </div>
  )
}
