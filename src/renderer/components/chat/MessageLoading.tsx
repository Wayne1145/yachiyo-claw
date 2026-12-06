import type { Message } from '@shared/types'
import { Loader } from 'lucide-react'
import { useTranslation } from 'react-i18next'

export default function MessageStatuses(props: { statuses: Message['status'] }) {
  const { statuses } = props
  const { t } = useTranslation()
  if (!statuses || statuses.length === 0) {
    return null
  }
  const bubbleStatuses = statuses.filter(
    (status): status is Extract<NonNullable<Message['status']>[number], { type: 'sending_file' | 'loading_webpage' }> =>
      status.type === 'sending_file' || status.type === 'loading_webpage'
  )
  const retryingStatus = statuses.find(
    (status): status is Extract<NonNullable<Message['status']>[number], { type: 'retrying' }> =>
      status.type === 'retrying'
  )

  // Render at most one spinner for active statuses instead of stacking multiple spinning bubbles.
  if (bubbleStatuses.length > 0) {
    const labels = Array.from(
      new Set(
        bubbleStatuses.map((status) =>
          status.type === 'sending_file' ? t('Reading file...') : t('Loading webpage...')
        )
      )
    )
    const primaryMode = bubbleStatuses.find((status) => status.mode)?.mode
    return (
      <LoadingBubble>
        <span className="flex flex-col">
          <span>{labels.join(' · ')}</span>
          {primaryMode && (
            <span className="text-[10px] opacity-70 font-normal">
              {primaryMode === 'local' ? t('Local Mode') : t('Advanced Mode')}
            </span>
          )}
        </span>
      </LoadingBubble>
    )
  }

  if (retryingStatus) {
    return <RetryingIndicator attempt={retryingStatus.attempt} maxAttempts={retryingStatus.maxAttempts} />
  }

  return null
}

function RetryingIndicator(props: { attempt: number; maxAttempts: number }) {
  const { attempt, maxAttempts } = props
  const { t } = useTranslation()
  return (
    <div className="inline-flex items-center gap-1.5 px-2.5 py-1 mb-1.5 rounded-full border border-solid border-[var(--flow-divider,var(--chatbox-border-primary))] bg-chatbox-background-secondary text-xs text-chatbox-tint-tertiary tabular-nums">
      <Loader className="w-3 h-3 animate-spin text-chatbox-tint-brand shrink-0" />
      <span>{t('Retrying {{attempt}}/{{maxAttempts}}', { attempt, maxAttempts })}</span>
    </div>
  )
}

export function LoadingBubble(props: { children: React.ReactNode }) {
  const { children } = props
  return (
    <div className="flex flex-row items-start justify-start overflow-x-auto overflow-y-hidden">
      <div
        className="inline-flex justify-start items-center mb-1.5 px-3 py-1.5
                   border border-solid border-[var(--flow-divider,var(--chatbox-border-primary))] rounded-xl
                   bg-chatbox-background-secondary text-chatbox-tint-primary"
      >
        <Loader className="w-3.5 h-3.5 mr-2 text-chatbox-tint-brand animate-spin shrink-0" />
        <span className="mr-1 font-medium text-xs text-chatbox-tint-secondary">{children}</span>
      </div>
    </div>
  )
}
