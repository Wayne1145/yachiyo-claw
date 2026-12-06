import NiceModal from '@ebay/nice-modal-react'
import { Tooltip, Typography } from '@mui/material'
import { ChatboxAIAPIError } from '@shared/models/errors'
import type { SessionAttachmentIndexingStage } from '@shared/types'
import { AlertCircle, CheckCircle, Eye, Link, Link2, Loader2, RotateCw, Trash2 } from 'lucide-react'
import type { MouseEvent } from 'react'
import { useTranslation } from 'react-i18next'
import { useIsSmallScreen } from '@/hooks/useScreenChange'
import {
  isSessionAttachmentRagAuthError,
  isSessionAttachmentRagIndexingError,
  SESSION_ATTACHMENT_RAG_PARSED_CONTENT_TOO_LARGE_ERROR,
  SESSION_ATTACHMENT_RAG_REQUIRES_KNOWLEDGE_BASE_ERROR,
  SESSION_ATTACHMENT_RAG_REQUIRES_TOOL_USE_MODEL_ERROR,
} from '@/stores/sessionHelpers'
import MiniButton from '../common/MiniButton'
import FileIcon from '../FileIcon'
import { ImageInStorage } from '../Image'

// 根据错误码获取翻译后的错误消息
function getTranslatedErrorMessage(errorCode: string | undefined, t: (key: string) => string): string | undefined {
  if (!errorCode) return undefined
  if (isSessionAttachmentRagAuthError(errorCode)) {
    return t('This large file needs an authenticated account to finish indexing. Please sign in and retry this file.')
  }
  if (isSessionAttachmentRagIndexingError(errorCode)) {
    return t(
      'Large file indexing failed. Remove this file and try uploading it again. If the problem continues, use a smaller file or Knowledge Base.'
    )
  }
  if (errorCode === SESSION_ATTACHMENT_RAG_REQUIRES_KNOWLEDGE_BASE_ERROR) {
    return t('This attachment is too large for chat attachments. Please upload it through Knowledge Base instead.')
  }
  if (errorCode === SESSION_ATTACHMENT_RAG_PARSED_CONTENT_TOO_LARGE_ERROR) {
    return t(
      'This document contains too much text for chat attachments. Please upload it through Knowledge Base instead.'
    )
  }
  if (errorCode === SESSION_ATTACHMENT_RAG_REQUIRES_TOOL_USE_MODEL_ERROR) {
    return t('Large file Q&A requires a model with tool use support. Switch to a compatible model or remove this file.')
  }
  const errorDetail = ChatboxAIAPIError.codeNameMap[errorCode]
  if (errorDetail) {
    // 使用 i18nKey 进行翻译，去掉其中的 HTML 标签以便在 Tooltip 中显示纯文本
    const translated = t(errorDetail.i18nKey)
    // 移除 HTML/JSX 标签，只保留纯文本
    return translated.replace(/<[^>]*>/g, '')
  }
  return t('Processing failed')
}

function getErrorStatusLabel(errorCode: string | undefined, t: (key: string) => string): string {
  if (errorCode === SESSION_ATTACHMENT_RAG_PARSED_CONTENT_TOO_LARGE_ERROR) {
    return t('Too much text')
  }
  if (errorCode === SESSION_ATTACHMENT_RAG_REQUIRES_KNOWLEDGE_BASE_ERROR) {
    return t('Too large')
  }
  if (isSessionAttachmentRagAuthError(errorCode)) {
    return t('Sign in needed')
  }
  if (errorCode === SESSION_ATTACHMENT_RAG_REQUIRES_TOOL_USE_MODEL_ERROR) {
    return t('Switch model')
  }
  if (isSessionAttachmentRagIndexingError(errorCode)) {
    return t('Indexing failed')
  }
  return t('Processing failed')
}

export function ImageMiniCard(props: { storageKey: string; onDelete: () => void }) {
  const { storageKey, onDelete } = props
  const { t } = useTranslation()
  return (
    <div
      key={storageKey}
      className="relative shrink-0 w-[68px] h-[68px] p-1 inline-flex items-center justify-center overflow-hidden
                 bg-chatbox-background-primary rounded-xl border border-solid border-[var(--flow-divider,var(--chatbox-border-primary))]
                 hover:border-chatbox-border-brand transition-colors duration-150
                 group/image-mini-card"
    >
      <ImageInStorage storageKey={storageKey} />
      {onDelete && (
        <MiniButton
          className="inline-flex sm:hidden sm:group-hover/image-mini-card:inline-flex
                    absolute top-0 right-0 sm:top-1 sm:right-1 w-11 h-11 sm:w-6 sm:h-6 p-1 sm:p-0
                    items-start justify-end sm:items-center sm:justify-center
                    bg-transparent hover:bg-transparent border-0 rounded-none"
          onClick={(e) => {
            e.stopPropagation()
            onDelete()
          }}
        >
          <span
            aria-label={String(t('Delete'))}
            className="inline-flex items-center justify-center w-6 h-6 rounded-full shadow-sm border border-solid border-chatbox-border-primary
                       bg-chatbox-background-primary text-chatbox-tint-error hover:bg-chatbox-background-error-secondary"
          >
            <Trash2 size="14" strokeWidth={2} />
          </span>
        </MiniButton>
      )}
    </div>
  )
}

export function FileMiniCard(props: {
  name: string
  fileType: string
  onDelete: () => void
  status?: 'processing' | 'completed' | 'error'
  statusText?: string
  progressValue?: number
  isTakingLong?: boolean
  errorMessage?: string
  onErrorClick?: () => void
  onPreviewClick?: () => void
}) {
  const {
    name,
    onDelete,
    status,
    statusText,
    progressValue,
    isTakingLong,
    errorMessage,
    onErrorClick,
    onPreviewClick,
  } = props
  const { t } = useTranslation()
  const isSmallScreen = useIsSmallScreen()

  const handleClick = (e: MouseEvent<HTMLDivElement>) => {
    e.stopPropagation()
    if (status === 'error' && onErrorClick) {
      onErrorClick()
      return
    }
    if (onPreviewClick) {
      onPreviewClick()
    }
  }

  // 获取翻译后的错误消息
  const translatedError = getTranslatedErrorMessage(errorMessage, t)
  const displayedStatusText = status === 'error' ? getErrorStatusLabel(errorMessage, t) : statusText
  const clampedProgressValue =
    typeof progressValue === 'number' ? Math.max(0, Math.min(100, Math.round(progressValue))) : undefined

  return (
    <div
      className="shrink-0 w-[164px] h-[68px] px-2.5 py-2 inline-flex items-center gap-2
                 bg-chatbox-background-primary text-chatbox-tint-primary rounded-xl border border-solid border-[var(--flow-divider,var(--chatbox-border-primary))]
                 hover:border-chatbox-border-brand hover:cursor-pointer transition-colors duration-150
                 group/file-mini-card relative overflow-hidden"
      onClick={handleClick}
    >
      <Tooltip
        disableHoverListener={isSmallScreen}
        disableFocusListener={isSmallScreen}
        disableTouchListener={isSmallScreen}
        title={
          status === 'error' && translatedError
            ? translatedError
            : onPreviewClick
              ? t('Click to view parsed content')
              : name
        }
      >
        <div className="flex items-center gap-2 min-w-0 w-full pr-4">
          <div className="w-8 h-8 rounded-lg bg-chatbox-background-secondary flex items-center justify-center shrink-0">
            <FileIcon filename={name} className="w-5 h-5 text-chatbox-tint-primary" />
          </div>
          <div className="flex flex-col justify-center min-w-0 flex-1">
            <Typography
              className="w-full text-chatbox-tint-primary"
              noWrap
              sx={{ fontSize: '12px', fontWeight: 500, lineHeight: 1.3 }}
            >
              {name}
            </Typography>
            {displayedStatusText ? (
              <div className="mt-0.5 flex items-center gap-1 w-full min-w-0">
                {status === 'processing' && <Loader2 size="12" className="animate-spin text-chatbox-tint-brand shrink-0" />}
                <Typography
                  className={
                    status === 'error'
                      ? 'min-w-0 text-chatbox-tint-error'
                      : isTakingLong
                        ? 'min-w-0 text-chatbox-tint-warning'
                        : 'min-w-0 text-chatbox-tint-tertiary'
                  }
                  noWrap
                  sx={{ fontSize: '11px', lineHeight: 1.25 }}
                >
                  {displayedStatusText}
                </Typography>
              </div>
            ) : status ? (
              <div className="mt-0.5 flex items-center gap-1">
                {status === 'processing' && <Loader2 size="12" className="animate-spin text-chatbox-tint-brand" />}
                {status === 'completed' && <CheckCircle size="12" className="text-chatbox-tint-success" />}
                {status === 'error' && <AlertCircle size="12" className="text-chatbox-tint-error" />}
              </div>
            ) : null}
          </div>
        </div>
      </Tooltip>

      {status === 'processing' && clampedProgressValue !== undefined && (
        <div className="absolute bottom-0 left-0 right-0 h-1 bg-chatbox-background-tertiary overflow-hidden">
          <div className="h-full bg-chatbox-tint-brand transition-all" style={{ width: `${clampedProgressValue}%` }} />
        </div>
      )}

      {onDelete && (
        <MiniButton
          className="inline-flex sm:hidden sm:group-hover/file-mini-card:inline-flex
                    absolute top-0 right-0 sm:top-1.5 sm:right-1.5 w-11 h-11 sm:w-6 sm:h-6 p-1.5 sm:p-0
                    items-start justify-end sm:items-center sm:justify-center
                    bg-transparent hover:bg-transparent border-0 rounded-none"
          onClick={(e) => {
            e.stopPropagation()
            onDelete()
          }}
        >
          <span
            aria-label={String(t('Delete'))}
            className="inline-flex items-center justify-center w-6 h-6 rounded-full shadow-sm border border-solid border-chatbox-border-primary
                       bg-chatbox-background-primary text-chatbox-tint-error hover:bg-chatbox-background-error-secondary"
          >
            <Trash2 size="13" strokeWidth={2} />
          </span>
        </MiniButton>
      )}
    </div>
  )
}

function formatFileSize(bytes: number | undefined): string {
  if (bytes === undefined || bytes === null) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(2)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function getFileTypeLabel(filename: string, fileType?: string): string {
  const ext = filename.split('.').pop()?.toUpperCase()
  if (ext) return ext
  if (fileType) return fileType.split('/').pop()?.toUpperCase() || fileType
  return ''
}

function getIndexingStageLabel(stage: SessionAttachmentIndexingStage | undefined, t: (key: string) => string) {
  switch (stage) {
    case 'queued':
      return t('Queued')
    case 'chunking':
      return t('Preparing')
    case 'embedding':
      return t('Indexing')
    case 'finalizing':
      return t('Finishing')
    case 'ready':
      return t('Indexed')
    default:
      return t('Indexing')
  }
}

function getProgressValue(embeddedChunks?: number, totalChunks?: number): number | undefined {
  if (!totalChunks || totalChunks <= 0 || embeddedChunks === undefined) return undefined
  return Math.max(0, Math.min(100, Math.round((embeddedChunks / totalChunks) * 100)))
}

function isTakingLong(processingStartedAt?: number): boolean {
  return !!processingStartedAt && Date.now() - processingStartedAt > 30000
}

export function MessageAttachment(props: {
  label: string
  filename?: string
  url?: string
  storageKey?: string
  fileType?: string
  byteLength?: number
  ragMode?: 'inline' | 'session-retrieval'
  sessionAttachmentAvailability?: 'allowed' | 'blocked'
  sessionAttachmentIndexStatus?: 'pending' | 'indexing' | 'ready' | 'failed'
  sessionAttachmentBlockedReason?: string
  sessionAttachmentStatus?: 'pending' | 'indexing' | 'ready' | 'failed'
  sessionAttachmentChunkCount?: number
  sessionAttachmentTotalChunks?: number
  sessionAttachmentEmbeddedChunks?: number
  sessionAttachmentIndexingStage?: SessionAttachmentIndexingStage
  sessionAttachmentProcessingStartedAt?: number
  sessionAttachmentError?: string
  onRetry?: () => void
  retrying?: boolean
}) {
  const {
    label,
    filename,
    url,
    storageKey,
    fileType,
    byteLength,
    ragMode,
    sessionAttachmentAvailability,
    sessionAttachmentIndexStatus,
    sessionAttachmentBlockedReason,
    sessionAttachmentStatus,
    sessionAttachmentChunkCount,
    sessionAttachmentTotalChunks,
    sessionAttachmentEmbeddedChunks,
    sessionAttachmentIndexingStage,
    sessionAttachmentProcessingStartedAt,
    sessionAttachmentError,
    onRetry,
    retrying,
  } = props
  const { t } = useTranslation()
  const isSmallScreen = useIsSmallScreen()

  const handleClick = async () => {
    if (storageKey) {
      let title: string
      if (filename) {
        title = `${t('File Content')}: ${filename}`
      } else if (url) {
        const truncatedUrl = url.length > 50 ? `${url.slice(0, 50)}...` : url
        title = `${t('Link Content')}: ${truncatedUrl}`
      } else {
        title = t('Content')
      }
      await NiceModal.show('content-viewer', { title, storageKey })
    }
  }

  const isClickable = !!storageKey
  const typeLabel = filename ? getFileTypeLabel(filename, fileType) : ''
  const sizeLabel = formatFileSize(byteLength)
  const effectiveAvailability = sessionAttachmentAvailability ?? 'allowed'
  const effectiveIndexStatus = sessionAttachmentIndexStatus ?? sessionAttachmentStatus
  const progressValue = getProgressValue(sessionAttachmentEmbeddedChunks, sessionAttachmentTotalChunks)
  const takingLong = effectiveIndexStatus !== 'ready' && isTakingLong(sessionAttachmentProcessingStartedAt)
  const progressLabel =
    progressValue !== undefined
      ? `${getIndexingStageLabel(sessionAttachmentIndexingStage, t)} · ${sessionAttachmentEmbeddedChunks}/${sessionAttachmentTotalChunks} ${t(
          'chunks'
        )} (${progressValue}%)`
      : getIndexingStageLabel(sessionAttachmentIndexingStage, t)
  const activeProgressLabel = takingLong
    ? progressValue !== undefined
      ? `${t('Still indexing')} · ${progressLabel}`
      : t('Still indexing')
    : progressLabel
  const ragStatusLabel =
    ragMode === 'session-retrieval'
      ? effectiveAvailability === 'blocked'
        ? t('Unavailable')
        : effectiveIndexStatus === 'ready'
          ? sessionAttachmentChunkCount && sessionAttachmentChunkCount > 0
            ? t('Indexed · {{count}} chunks', { count: sessionAttachmentChunkCount })
            : t('Indexed')
          : effectiveIndexStatus === 'failed'
            ? t('Indexing failed')
            : activeProgressLabel
      : ''
  const subtitle = [typeLabel, sizeLabel, ragStatusLabel].filter(Boolean).join(' · ')
  const showStatus = ragMode === 'session-retrieval'
  const tooltipTitle =
    showStatus && effectiveAvailability === 'blocked' && sessionAttachmentBlockedReason
      ? `${label}\n${sessionAttachmentBlockedReason}`
      : showStatus && effectiveIndexStatus === 'failed' && sessionAttachmentError
        ? `${label}\n${sessionAttachmentError}`
        : isClickable
          ? t('Click to view parsed content')
          : label

  return (
    <Tooltip
      disableHoverListener={isSmallScreen}
      disableFocusListener={isSmallScreen}
      disableTouchListener={isSmallScreen}
      title={tooltipTitle}
    >
      <div
        className={`flex items-center gap-2 px-2 py-1.5 min-w-0 overflow-hidden
            relative
            rounded-md
            bg-chatbox-background-secondary
            ${isClickable ? 'cursor-pointer hover:bg-chatbox-background-secondary-hover transition-colors' : ''}`}
        onClick={handleClick}
      >
        <div className="flex-none w-7 h-7 rounded-md bg-chatbox-background-primary flex items-center justify-center">
          {filename && <FileIcon filename={filename} className="w-4 h-4" />}
          {url && !filename && <Link2 className="w-4 h-4 text-chatbox-secondary" strokeWidth={1.5} />}
        </div>
        <div className="min-w-0 flex-1 overflow-hidden">
          <Typography className="text-xs leading-tight truncate" noWrap>
            {label}
          </Typography>
          {subtitle && (
            <Typography className="text-chatbox-tertiary" noWrap sx={{ fontSize: '10px', lineHeight: 1.4 }}>
              {subtitle}
            </Typography>
          )}
        </div>
        {showStatus &&
          effectiveAvailability !== 'blocked' &&
          effectiveIndexStatus !== 'ready' &&
          effectiveIndexStatus !== 'failed' &&
          progressValue !== undefined && (
            <div className="absolute bottom-0 left-0 right-0 h-0.5 bg-chatbox-background-tertiary overflow-hidden">
              <div
                className="h-full bg-chatbox-background-brand-primary transition-all"
                style={{ width: `${progressValue}%` }}
              />
            </div>
          )}
        {showStatus && effectiveAvailability === 'blocked' && (
          <AlertCircle className="flex-none w-3.5 h-3.5 text-amber-500" strokeWidth={1.5} />
        )}
        {showStatus && effectiveAvailability !== 'blocked' && effectiveIndexStatus === 'indexing' && (
          <Loader2 className="flex-none w-3.5 h-3.5 text-chatbox-tint-brand animate-spin" strokeWidth={1.5} />
        )}
        {showStatus && effectiveAvailability !== 'blocked' && effectiveIndexStatus === 'pending' && (
          <Loader2 className="flex-none w-3.5 h-3.5 text-chatbox-tint-brand animate-spin" strokeWidth={1.5} />
        )}
        {showStatus && effectiveAvailability !== 'blocked' && effectiveIndexStatus === 'ready' && (
          <CheckCircle className="flex-none w-3.5 h-3.5 text-green-500" strokeWidth={1.5} />
        )}
        {showStatus && effectiveAvailability !== 'blocked' && effectiveIndexStatus === 'failed' && !retrying && (
          <AlertCircle className="flex-none w-3.5 h-3.5 text-amber-500" strokeWidth={1.5} />
        )}
        {showStatus && effectiveAvailability !== 'blocked' && effectiveIndexStatus === 'failed' && onRetry && (
          <MiniButton
            className="flex-none min-w-[44px] min-h-[44px] sm:min-w-0 sm:min-h-0 sm:w-7 sm:h-7 flex items-center justify-center p-0.5 rounded text-chatbox-tertiary hover:text-chatbox-secondary"
            onClick={(e) => {
              e.stopPropagation()
              onRetry()
            }}
          >
            {retrying ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={1.5} />
            ) : (
              <RotateCw className="w-3.5 h-3.5" strokeWidth={1.5} />
            )}
          </MiniButton>
        )}
        {isClickable && (
          <Eye
            className="flex-none w-3.5 h-3.5 text-chatbox-tertiary opacity-0 group-hover/attachment:opacity-100 transition-opacity"
            strokeWidth={1.5}
          />
        )}
      </div>
    </Tooltip>
  )
}

export function LinkMiniCard(props: {
  url: string
  onDelete: () => void
  status?: 'processing' | 'completed' | 'error'
  errorMessage?: string
  onErrorClick?: () => void
}) {
  const { url, onDelete, status, errorMessage, onErrorClick } = props
  const { t } = useTranslation()
  const isSmallScreen = useIsSmallScreen()
  const label = url.replace(/^https?:\/\//, '')

  const handleClick = () => {
    if (status === 'error' && onErrorClick) {
      onErrorClick()
    }
  }

  // 获取翻译后的错误消息
  const translatedError = getTranslatedErrorMessage(errorMessage, t)

  return (
    <div
      className="shrink-0 w-[152px] h-[68px] px-2.5 py-2 inline-flex items-center gap-2
                 bg-chatbox-background-primary text-chatbox-tint-primary rounded-xl border border-solid border-[var(--flow-divider,var(--chatbox-border-primary))]
                 hover:border-chatbox-border-brand hover:cursor-pointer transition-colors duration-150
                 group/file-mini-card relative overflow-hidden"
      onClick={handleClick}
    >
      <Tooltip
        disableHoverListener={isSmallScreen}
        disableFocusListener={isSmallScreen}
        disableTouchListener={isSmallScreen}
        title={status === 'error' && translatedError ? translatedError : url}
      >
        <div className="flex items-center gap-2 min-w-0 w-full pr-4">
          <div className="w-8 h-8 rounded-lg bg-chatbox-background-secondary flex items-center justify-center shrink-0">
            <Link className="w-4 h-4 text-chatbox-tint-secondary" strokeWidth={1.7} />
          </div>
          <div className="flex flex-col justify-center min-w-0 flex-1">
            <Typography
              className="w-full text-chatbox-tint-primary"
              noWrap
              sx={{ fontSize: '12px', fontWeight: 500, lineHeight: 1.3 }}
            >
              {label}
            </Typography>
            {status && (
              <div className="mt-0.5 flex items-center gap-1">
                {status === 'processing' && <Loader2 size="12" className="animate-spin text-chatbox-tint-brand" />}
                {status === 'completed' && <CheckCircle size="12" className="text-chatbox-tint-success" />}
                {status === 'error' && <AlertCircle size="12" className="text-chatbox-tint-error" />}
              </div>
            )}
          </div>
        </div>
      </Tooltip>

      {onDelete && (
        <MiniButton
          className="inline-flex sm:hidden sm:group-hover/file-mini-card:inline-flex
                    absolute top-0 right-0 sm:top-1.5 sm:right-1.5 w-11 h-11 sm:w-6 sm:h-6 p-1.5 sm:p-0
                    items-start justify-end sm:items-center sm:justify-center
                    bg-transparent hover:bg-transparent border-0 rounded-none"
          onClick={(e) => {
            e.stopPropagation()
            onDelete()
          }}
        >
          <span
            aria-label={String(t('Delete'))}
            className="inline-flex items-center justify-center w-6 h-6 rounded-full shadow-sm border border-solid border-chatbox-border-primary
                       bg-chatbox-background-primary text-chatbox-tint-error hover:bg-chatbox-background-error-secondary"
          >
            <Trash2 size="13" strokeWidth={2} />
          </span>
        </MiniButton>
      )}
    </div>
  )
}
