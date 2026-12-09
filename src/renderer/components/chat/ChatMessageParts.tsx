import { Box, Collapse, Text } from '@mantine/core'
import { ChatboxAIAPIError } from '@shared/models/errors'
import type { Message, MessageReasoningPart, MessageToolCallPart } from '@shared/types'
import {
  IconBulb,
  IconCheck,
  IconChevronDown,
  IconCircleXFilled,
  IconCode,
  IconCopy,
  IconDatabase,
  IconEdit,
  IconExternalLink,
  IconFile,
  IconFileMinus,
  IconFileSearch,
  IconLoader,
  IconTerminal,
  IconWorld,
  IconX,
} from '@tabler/icons-react'
import clsx from 'clsx'
import { type ElementType, type FC, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import Markdown from '@/components/Markdown'
import { getRegisteredToolDisplay } from '@/features/toolset-registry'
import { useCopied } from '@/hooks/useCopied'
import { useThinkingTimer } from '@/hooks/useThinkingTimer'
import { getToolName } from '@/packages/tools'
import type { SearchResultItem } from '@/packages/web-search'
import { formatAgentTerminalMarkdown, isAgentTerminalTool } from '@/stores/session/stream-chunk-processor'

// ─── Formatting Helpers ─────────────────────────────────────────────

const PRIORITY_ARG_KEYS = [
  'query',
  'q',
  'url',
  'path',
  'file_path',
  'filePath',
  'filename',
  'file',
  'command',
  'cmd',
  'pattern',
  'regex',
  'symbol',
  'title',
  'prompt',
  'message',
  'text',
  'keyword',
  'name',
  'id',
]

const MAX_PREVIEW_CHARS = 64
const MAX_OUTPUT_CHARS = 3200

export function formatStepDuration(milliseconds: number): string {
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) return ''
  if (milliseconds < 1000) {
    return `${Math.max(0.1, milliseconds / 1000).toFixed(1)}s`
  }
  const totalSeconds = milliseconds / 1000
  if (totalSeconds < 60) {
    return `${totalSeconds.toFixed(1)}s`
  }
  const minutes = Math.floor(totalSeconds / 60)
  const remainingSeconds = Math.floor(totalSeconds % 60)
  return remainingSeconds === 0 ? `${minutes}m` : `${minutes}m ${remainingSeconds}s`
}

function truncateSingleLine(raw: string, maxChars = MAX_PREVIEW_CHARS): string {
  const normalized = raw.replace(/\s+/g, ' ').trim()
  if (!normalized) return ''
  return normalized.length > maxChars ? `${normalized.slice(0, maxChars - 1)}…` : normalized
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function extractToolArgsPreview(args: unknown): string {
  if (typeof args === 'string') {
    return truncateSingleLine(args)
  }
  if (!isPlainRecord(args)) return ''

  for (const key of PRIORITY_ARG_KEYS) {
    const val = args[key]
    if (typeof val === 'string' && val.trim()) {
      return truncateSingleLine(val)
    }
    if (typeof val === 'number' || typeof val === 'boolean') {
      return `${key}: ${String(val)}`
    }
  }

  const pairs: string[] = []
  for (const [key, val] of Object.entries(args)) {
    if (val === undefined || val === null || val === '') continue
    if (typeof val === 'string') {
      pairs.push(`${key}: ${truncateSingleLine(val, 28)}`)
    } else if (typeof val === 'number' || typeof val === 'boolean') {
      pairs.push(`${key}: ${String(val)}`)
    } else if (Array.isArray(val)) {
      pairs.push(`${key}: [${val.length}]`)
    }
    if (pairs.length >= 2) break
  }
  return truncateSingleLine(pairs.join(' · '))
}

function formatHostname(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./i, '')
  } catch {
    return rawUrl
  }
}

function formatCompactValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value === null) return 'null'
  if (value === undefined) return ''
  if (Array.isArray(value)) {
    if (value.every((item) => typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean')) {
      return value.map(String).join(', ')
    }
    try {
      return JSON.stringify(value)
    } catch {
      return String(value)
    }
  }
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function serializeForCopy(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function useToolElapsed(isRunning: boolean): number {
  const startedAtRef = useRef<number | null>(isRunning ? Date.now() : null)
  const [elapsedMs, setElapsedMs] = useState(0)

  useEffect(() => {
    if (isRunning) {
      if (startedAtRef.current === null) {
        startedAtRef.current = Date.now()
      }
      const tick = () => {
        if (startedAtRef.current !== null) {
          setElapsedMs(Math.max(100, Date.now() - startedAtRef.current))
        }
      }
      tick()
      const timer = setInterval(tick, 200)
      return () => clearInterval(timer)
    }

    if (startedAtRef.current !== null) {
      setElapsedMs(Math.max(100, Date.now() - startedAtRef.current))
      startedAtRef.current = null
    }
  }, [isRunning])

  return elapsedMs
}

// ─── Tool Error Result ──────────────────────────────────────────────

function extractToolError(part: MessageToolCallPart): { errorCode?: number; errorText?: string } {
  if (part.state !== 'error') return {}
  const result = part.result as { error?: unknown; errorCode?: unknown } | undefined
  const errorCode = typeof result?.errorCode === 'number' ? result.errorCode : undefined
  const errorText = typeof result?.error === 'string' ? result.error : undefined
  return { errorCode, errorText }
}

const ToolCallErrorDetails: FC<{ part: MessageToolCallPart }> = ({ part }) => {
  const { t } = useTranslation()
  const { errorCode, errorText } = extractToolError(part)
  const detail = errorCode ? ChatboxAIAPIError.getDetail(errorCode) : undefined
  if (detail) {
    const plainKey = detail.i18nKey.replace(/<\/?[A-Za-z][^>]*>/g, '')
    return (
      <Text size="xs" c="chatbox-error" lh={1.5}>
        {t(plainKey)}
      </Text>
    )
  }
  return (
    <Text size="xs" c="chatbox-error" lh={1.5}>
      {errorText || t('Tool call failed')}
    </Text>
  )
}

function useAutoExpandOnError(isError: boolean): [boolean, (next: boolean | ((prev: boolean) => boolean)) => void] {
  const [expanded, setExpanded] = useState(isError)
  useEffect(() => {
    if (isError) setExpanded(true)
  }, [isError])
  return [expanded, setExpanded]
}

// ─── Structured Input / Output Viewer ───────────────────────────────

const StructuredValuePanel: FC<{ label: string; value: unknown }> = memo(({ label, value }) => {
  const { t } = useTranslation()
  const [showFull, setShowFull] = useState(false)
  const copyText = useMemo(() => serializeForCopy(value), [value])
  const { copied, copy } = useCopied(copyText)

  const renderBody = () => {
    if (typeof value === 'string') {
      const truncated = !showFull && value.length > MAX_OUTPUT_CHARS
      const shown = truncated ? `${value.slice(0, MAX_OUTPUT_CHARS)}…` : value
      return (
        <>
          <pre className="yachiyo-tool-pre">{shown}</pre>
          {value.length > MAX_OUTPUT_CHARS && (
            <button type="button" className="yachiyo-tool-more-btn" onClick={() => setShowFull((prev) => !prev)}>
              {showFull ? t('Collapse') : t('Show full output')}
            </button>
          )}
        </>
      )
    }

    if (isPlainRecord(value)) {
      const entries = Object.entries(value).filter(([, entryVal]) => entryVal !== undefined)
      if (entries.length === 0) {
        return (
          <Text size="xs" c="chatbox-tertiary">
            —
          </Text>
        )
      }

      const allReadableEntries =
        entries.length <= 14 &&
        entries.every(
          ([, entryVal]) =>
            typeof entryVal === 'string' ||
            typeof entryVal === 'number' ||
            typeof entryVal === 'boolean' ||
            entryVal === null ||
            (Array.isArray(entryVal) &&
              entryVal.length <= 8 &&
              entryVal.every((item) => typeof item !== 'object' || item === null))
        )

      if (allReadableEntries) {
        return (
          <div className="yachiyo-tool-kv-grid">
            {entries.map(([key, entryVal]) => {
              const formatted = formatCompactValue(entryVal)
              const displayVal =
                !showFull && formatted.length > 600 ? `${formatted.slice(0, 600)}…` : formatted || '—'
              return (
                <div key={key} className="yachiyo-tool-kv-row">
                  <span className="yachiyo-tool-kv-key" title={key}>
                    {key}
                  </span>
                  <span className="yachiyo-tool-kv-val">{displayVal}</span>
                </div>
              )
            })}
          </div>
        )
      }
    }

    const truncated = !showFull && copyText.length > MAX_OUTPUT_CHARS
    const shown = truncated ? `${copyText.slice(0, MAX_OUTPUT_CHARS)}…` : copyText
    return (
      <>
        <pre className="yachiyo-tool-pre">{shown}</pre>
        {copyText.length > MAX_OUTPUT_CHARS && (
          <button type="button" className="yachiyo-tool-more-btn" onClick={() => setShowFull((prev) => !prev)}>
            {showFull ? t('Collapse') : t('Show full output')}
          </button>
        )}
      </>
    )
  }

  return (
    <div className="yachiyo-tool-section">
      <div className="yachiyo-tool-section-head">
        <span className="yachiyo-tool-section-label">{label}</span>
        {copyText.length > 0 && (
          <button
            type="button"
            className="yachiyo-inline-icon-btn"
            data-copied={copied ? 'true' : 'false'}
            aria-label={copied ? String(t('Copied')) : String(t('Copy'))}
            onClick={(event) => {
              event.stopPropagation()
              copy()
            }}
          >
            {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
          </button>
        )}
      </div>
      {renderBody()}
    </div>
  )
})

// ─── Tool Icon Mapping ──────────────────────────────────────────────

const toolIconMap: Record<string, ElementType> = {
  web_search: IconWorld,
  terminal: IconTerminal,
  code_search: IconFileSearch,
  file_search: IconFileSearch,
  query_knowledge_base: IconDatabase,
  parse_link: IconExternalLink,
  create_file: IconFile,
  edit_file: IconEdit,
  delete_file: IconFileMinus,
  list_files: IconFileSearch,
  get_files_meta: IconFileSearch,
  read_file_chunks: IconFile,
  read_file: IconFile,
}

const getToolIcon = (toolName: string) => getRegisteredToolDisplay(toolName)?.icon || toolIconMap[toolName] || IconCode

// ─── Web Search ─────────────────────────────────────────────────────

function extractSearchResults(part: MessageToolCallPart): SearchResultItem[] {
  const result = part.result as Record<string, unknown> | undefined
  if (!result || typeof result !== 'object') return []
  const items = result.searchResults
  if (!Array.isArray(items)) return []
  return items.filter(
    (item): item is SearchResultItem =>
      typeof item === 'object' &&
      item !== null &&
      typeof item.title === 'string' &&
      typeof item.link === 'string' &&
      typeof item.snippet === 'string'
  )
}

const getSafeExternalHref = (raw: string): string | null => {
  const trimmed = raw.trim()
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return null

  try {
    return new URL(trimmed).toString()
  } catch {
    const encoded = trimmed.replace(/%(?![0-9A-Fa-f]{2})/g, '%25')
    try {
      return new URL(encoded).toString()
    } catch {
      return null
    }
  }
}

const SearchResultCard: FC<{ index: number; result: SearchResultItem }> = memo(({ index, result }) => {
  const href = getSafeExternalHref(result.link)
  const hostname = formatHostname(result.link)

  const body = (
    <>
      <span className="yachiyo-tool-source-title">
        {index + 1}. {result.title}
      </span>
      <span className="yachiyo-tool-source-host">{hostname}</span>
    </>
  )

  if (!href) {
    return (
      <div className="yachiyo-tool-source-card" title={result.title}>
        {body}
      </div>
    )
  }

  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="yachiyo-tool-source-card"
      title={result.title}
      onClick={(event) => event.stopPropagation()}
    >
      {body}
    </a>
  )
})

function extractSearchQueries(parts: MessageToolCallPart[]): string[] {
  const queries: string[] = []
  for (const part of parts) {
    const args = part.args as Record<string, unknown> | undefined
    const query = args?.query
    if (typeof query === 'string' && query.trim()) {
      queries.push(query.trim())
    }
  }
  return queries
}

export const WebSearchGroupUI: FC<{ parts: MessageToolCallPart[] }> = memo(({ parts }) => {
  const { t } = useTranslation()
  const allResults = useMemo(() => parts.flatMap((part) => extractSearchResults(part)), [parts])
  const queries = useMemo(() => extractSearchQueries(parts), [parts])
  const hasLoading = parts.some((p) => p.state === 'call')
  const hasError = parts.some((p) => p.state === 'error') && !hasLoading
  const allDone = parts.every((p) => p.state === 'result' || p.state === 'error')
  const resultCount = allResults.length
  const noResults = allDone && !hasError && resultCount === 0
  const summary =
    resultCount > 0 ? t('{{count}} results', { count: resultCount }) : noResults ? t('Search unsuccessful') : undefined

  const isFailState = hasError || noResults
  const [expanded, setExpanded] = useAutoExpandOnError(hasError)
  const errorPart = hasError ? parts.find((p) => p.state === 'error') : undefined
  const elapsedMs = useToolElapsed(hasLoading)
  const elapsedLabel = formatStepDuration(elapsedMs)
  const canExpand = resultCount > 0 || queries.length > 0 || hasError
  const preview = queries.length > 0 ? truncateSingleLine(queries[0], 48) : summary

  const stateAttr = hasLoading ? 'call' : hasError ? 'error' : 'result'
  const iconColor = hasLoading
    ? 'var(--chatbox-tint-brand)'
    : isFailState
      ? 'var(--chatbox-tint-error)'
      : 'var(--chatbox-tint-success)'

  return (
    <div className="yachiyo-tool-card" data-state={stateAttr} data-tool="web_search">
      <button
        type="button"
        className="yachiyo-tool-header"
        disabled={!canExpand}
        aria-expanded={canExpand ? expanded : undefined}
        onClick={canExpand ? () => setExpanded((prev) => !prev) : undefined}
      >
        <span className="yachiyo-tool-header-main">
          <span className="yachiyo-tool-icon-badge">
            <IconWorld size={14} color={iconColor} />
          </span>
          <span className="yachiyo-tool-title-row">
            <span className="yachiyo-tool-name">{getToolName('web_search')}</span>
            {preview && <span className="yachiyo-tool-preview">{preview}</span>}
          </span>
        </span>
        <span className="yachiyo-tool-status-group">
          {summary && queries.length > 0 && <span className="yachiyo-tool-elapsed">{summary}</span>}
          {elapsedLabel && <span className="yachiyo-tool-elapsed">{elapsedLabel}</span>}
          {hasLoading ? (
            <IconLoader size={14} className="animate-spin" color="var(--chatbox-tint-brand)" />
          ) : isFailState ? (
            <IconX size={14} color="var(--chatbox-tint-error)" />
          ) : (
            allDone && <IconCheck size={14} color="var(--chatbox-tint-success)" />
          )}
          {canExpand && !hasLoading && (
            <IconChevronDown
              size={14}
              color="var(--chatbox-tint-tertiary)"
              className={clsx('transition-transform', expanded ? 'rotate-180' : '')}
            />
          )}
        </span>
      </button>

      <Collapse in={expanded && canExpand}>
        {expanded && canExpand && (
          <div className="yachiyo-tool-panel">
            {queries.length > 0 && (
              <div className="yachiyo-tool-query-list">
                {queries.map((query, index) => (
                  <Text
                    key={`${index}-${query}`}
                    size="xs"
                    c="chatbox-secondary"
                    className="yachiyo-tool-query-chip px-2 py-0.5 rounded-full bg-chatbox-background-secondary border border-solid border-[var(--flow-divider,var(--chatbox-border-primary))]"
                  >
                    “{query}”
                  </Text>
                ))}
              </div>
            )}
            {allResults.length > 0 && (
              <div className="yachiyo-tool-search-strip">
                {allResults.map((result, index) => (
                  <SearchResultCard key={`${index}-${result.link}`} index={index} result={result} />
                ))}
              </div>
            )}
            {errorPart && (
              <Box pl="sm" style={{ borderLeft: '2px solid var(--chatbox-tint-error)' }}>
                <ToolCallErrorDetails part={errorPart} />
              </Box>
            )}
          </div>
        )}
      </Collapse>
    </div>
  )
})

// ─── Parse Link ─────────────────────────────────────────────────────

const ParseLinkUI: FC<{ part: MessageToolCallPart }> = memo(({ part }) => {
  const { t } = useTranslation()
  const isLoading = part.state === 'call'
  const isError = part.state === 'error'
  const [expanded, setExpanded] = useAutoExpandOnError(isError)
  const [showFullContent, setShowFullContent] = useState(false)
  const result = part.result as Record<string, unknown> | undefined
  const title = typeof result?.title === 'string' ? result.title : ''
  const content = typeof result?.content === 'string' ? result.content : ''
  const url =
    (typeof result?.url === 'string' && result.url) ||
    (typeof (part.args as Record<string, unknown> | undefined)?.url === 'string'
      ? ((part.args as Record<string, unknown>).url as string)
      : '')
  const safeHref = url ? getSafeExternalHref(url) : null
  const preview = truncateSingleLine(title || (url ? formatHostname(url) : ''))
  const elapsedMs = useToolElapsed(isLoading)
  const elapsedLabel = formatStepDuration(elapsedMs)
  const canExpand = Boolean(isError || content || url)

  const iconColor = isLoading
    ? 'var(--chatbox-tint-brand)'
    : isError
      ? 'var(--chatbox-tint-error)'
      : 'var(--chatbox-tint-success)'

  return (
    <div className="yachiyo-tool-card" data-state={part.state} data-tool={part.toolName}>
      <button
        type="button"
        className="yachiyo-tool-header"
        disabled={!canExpand}
        aria-expanded={canExpand ? expanded : undefined}
        onClick={canExpand ? () => setExpanded((prev) => !prev) : undefined}
      >
        <span className="yachiyo-tool-header-main">
          <span className="yachiyo-tool-icon-badge">
            <IconExternalLink size={14} color={iconColor} />
          </span>
          <span className="yachiyo-tool-title-row">
            <span className="yachiyo-tool-name">{getToolName(part.toolName)}</span>
            {preview && <span className="yachiyo-tool-preview">{preview}</span>}
          </span>
        </span>
        <span className="yachiyo-tool-status-group">
          {elapsedLabel && <span className="yachiyo-tool-elapsed">{elapsedLabel}</span>}
          {isLoading ? (
            <IconLoader size={14} className="animate-spin" color="var(--chatbox-tint-brand)" />
          ) : isError ? (
            <IconCircleXFilled size={14} color="var(--chatbox-tint-error)" />
          ) : (
            <IconCheck size={14} color="var(--chatbox-tint-success)" />
          )}
          {canExpand && !isLoading && (
            <IconChevronDown
              size={14}
              color="var(--chatbox-tint-tertiary)"
              className={clsx('transition-transform', expanded ? 'rotate-180' : '')}
            />
          )}
        </span>
      </button>

      <Collapse in={expanded && canExpand}>
        {expanded && canExpand && (
          <div className="yachiyo-tool-panel">
            {url &&
              (safeHref ? (
                <a
                  href={safeHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-xs text-chatbox-tint-brand break-all underline"
                  onClick={(event) => event.stopPropagation()}
                >
                  {url}
                </a>
              ) : (
                <Text size="xs" c="chatbox-tertiary" className="break-all">
                  {url}
                </Text>
              ))}
            {isError ? (
              <ToolCallErrorDetails part={part} />
            ) : (
              content && (
                <>
                  <pre className="yachiyo-tool-pre">
                    {!showFullContent && content.length > MAX_OUTPUT_CHARS
                      ? `${content.slice(0, MAX_OUTPUT_CHARS)}…`
                      : content}
                  </pre>
                  {content.length > MAX_OUTPUT_CHARS && (
                    <button
                      type="button"
                      className="yachiyo-tool-more-btn"
                      onClick={() => setShowFullContent((prev) => !prev)}
                    >
                      {showFullContent ? t('Collapse') : t('Show full output')}
                    </button>
                  )}
                </>
              )
            )}
          </div>
        )}
      </Collapse>
    </div>
  )
})

// ─── General Tool Call ──────────────────────────────────────────────

const GeneralToolCallUI: FC<{ part: MessageToolCallPart }> = memo(({ part }) => {
  const { t } = useTranslation()
  const isLoading = part.state === 'call'
  const isError = part.state === 'error'
  const [expanded, setExpanded] = useAutoExpandOnError(isError)
  const Icon = getToolIcon(part.toolName)
  const preview = useMemo(() => extractToolArgsPreview(part.args), [part.args])
  const elapsedMs = useToolElapsed(isLoading)
  const elapsedLabel = formatStepDuration(elapsedMs)

  const iconColor = isLoading
    ? 'var(--chatbox-tint-brand)'
    : isError
      ? 'var(--chatbox-tint-error)'
      : 'var(--chatbox-tint-success)'

  return (
    <div className="yachiyo-tool-card" data-state={part.state} data-tool={part.toolName}>
      <button
        type="button"
        className="yachiyo-tool-header"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span className="yachiyo-tool-header-main">
          <span className="yachiyo-tool-icon-badge">
            <Icon size={14} color={iconColor} />
          </span>
          <span className="yachiyo-tool-title-row">
            <span className="yachiyo-tool-name">{getToolName(part.toolName)}</span>
            {preview && <span className="yachiyo-tool-preview">{preview}</span>}
          </span>
        </span>
        <span className="yachiyo-tool-status-group">
          {elapsedLabel && <span className="yachiyo-tool-elapsed">{elapsedLabel}</span>}
          {isLoading ? (
            <IconLoader size={14} className="animate-spin" color="var(--chatbox-tint-brand)" />
          ) : isError ? (
            <IconCircleXFilled size={14} color="var(--chatbox-tint-error)" />
          ) : (
            <IconCheck size={14} color="var(--chatbox-tint-success)" />
          )}
          <IconChevronDown
            size={14}
            color="var(--chatbox-tint-tertiary)"
            className={clsx('transition-transform', expanded ? 'rotate-180' : '')}
          />
        </span>
      </button>

      <Collapse in={expanded}>
        {expanded && (
          <div className="yachiyo-tool-panel">
            {part.args !== undefined && <StructuredValuePanel label={t('Arguments')} value={part.args} />}
            {isError ? (
              <div className="yachiyo-tool-section">
                <span className="yachiyo-tool-section-label">{t('Error')}</span>
                <Box pl="sm" style={{ borderLeft: '2px solid var(--chatbox-tint-error)' }}>
                  <ToolCallErrorDetails part={part} />
                </Box>
              </div>
            ) : (
              part.result !== undefined && <StructuredValuePanel label={t('Result')} value={part.result} />
            )}
          </div>
        )}
      </Collapse>
    </div>
  )
})

// ─── Tool Call Entry Point ──────────────────────────────────────────

export const ToolCallPartUI: FC<{
  part: MessageToolCallPart
  hasVisibleReplyText?: boolean
  enableLaTeXRendering?: boolean
  enableMermaidRendering?: boolean
}> = memo(({ part, hasVisibleReplyText = true, enableLaTeXRendering = true, enableMermaidRendering = true }) => {
  if (isAgentTerminalTool(part.toolName)) {
    if (part.state === 'error') {
      return <GeneralToolCallUI part={part} />
    }
    if (part.state === 'result' && !hasVisibleReplyText) {
      const fallback = formatAgentTerminalMarkdown(part)
      if (fallback) {
        return (
          <div className="my-1">
            <Markdown
              uniqueId={`terminal-fallback-${part.toolCallId}`}
              enableLaTeXRendering={enableLaTeXRendering}
              enableMermaidRendering={enableMermaidRendering}
            >
              {fallback}
            </Markdown>
          </div>
        )
      }
    }
    return null
  }
  if (part.toolName === 'web_search') {
    return <WebSearchGroupUI parts={[part]} />
  }
  if (part.toolName === 'parse_link') {
    return <ParseLinkUI part={part} />
  }
  return <GeneralToolCallUI part={part} />
})

// ─── Thinking / Reasoning Timeline Card ─────────────────────────────

export const ReasoningContentUI: FC<{
  message: Message
  part?: MessageReasoningPart
  onCopyReasoningContent: (content: string) => (e: React.MouseEvent<HTMLButtonElement>) => void
}> = memo(({ message, part, onCopyReasoningContent }) => {
  const reasoningContent = part?.text ?? message.reasoningContent ?? ''
  const { t } = useTranslation()

  const rawIsThinking = Boolean(
    message.generating &&
      ((part &&
        message.contentParts &&
        message.contentParts.length > 0 &&
        message.contentParts[message.contentParts.length - 1] === part) ||
        (!part && Boolean(message.reasoningContent) && !(message.contentParts?.some((p) => p.type === 'text' && p.text.trim()))))
  )

  // Once thinking transitions to done, lock it to prevent visual flicker when later parts stream.
  const wasEverDoneRef = useRef(false)
  if (!rawIsThinking && (reasoningContent.length > 0 || (part?.duration && part.duration > 0))) {
    wasEverDoneRef.current = true
  }
  const isThinking = rawIsThinking && !wasEverDoneRef.current

  // Capture a local fallback start time if a model streams reasoning without providing `part.startTime`.
  const fallbackStartRef = useRef<number | undefined>(isThinking ? Date.now() : undefined)
  const frozenDurationRef = useRef<number>(0)
  if (isThinking && !part?.startTime && !fallbackStartRef.current) {
    fallbackStartRef.current = Date.now()
  }

  const effectiveStartTime = part?.startTime ?? fallbackStartRef.current
  const elapsedTime = useThinkingTimer(effectiveStartTime, isThinking)

  useEffect(() => {
    if (!isThinking && effectiveStartTime && !part?.duration && frozenDurationRef.current === 0) {
      frozenDurationRef.current = Math.max(100, Date.now() - effectiveStartTime)
    }
  }, [isThinking, effectiveStartTime, part?.duration])

  const displayTime =
    part?.duration && part.duration > 0
      ? part.duration
      : isThinking
        ? elapsedTime
        : frozenDurationRef.current
  const formattedDuration = formatStepDuration(displayTime)

  const [isExpanded, setIsExpanded] = useState(false)
  const [copied, setCopied] = useState(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    },
    []
  )

  const toggleExpanded = useCallback(() => {
    if (!reasoningContent.length) return
    setIsExpanded((prev) => !prev)
  }, [reasoningContent.length])

  const handleCopy = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      event.stopPropagation()
      if (!reasoningContent) return
      onCopyReasoningContent(reasoningContent)(event)
      setCopied(true)
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null
        setCopied(false)
      }, 1600)
    },
    [onCopyReasoningContent, reasoningContent]
  )

  const summaryTitle = isThinking
    ? t('Thinking')
    : formattedDuration
      ? t('Thought for {{time}}', { time: formattedDuration })
      : t('Deeply thought')

  const hasContent = reasoningContent.length > 0

  return (
    <div className="yachiyo-thinking-card" data-thinking={isThinking ? 'true' : 'false'}>
      <div
        className="yachiyo-thinking-header"
        role="button"
        tabIndex={hasContent ? 0 : -1}
        aria-expanded={hasContent ? isExpanded : undefined}
        onClick={toggleExpanded}
        onKeyDown={(event) => {
          if (hasContent && (event.key === 'Enter' || event.key === ' ')) {
            event.preventDefault()
            toggleExpanded()
          }
        }}
      >
        <div className="yachiyo-thinking-header-main">
          {isThinking ? (
            <span className="yachiyo-thinking-dot" aria-hidden="true" />
          ) : (
            <IconBulb size={14} stroke={1.8} color="var(--chatbox-tint-warning)" style={{ flexShrink: 0 }} />
          )}
          <span className="yachiyo-thinking-title">{summaryTitle}</span>
          {isThinking && formattedDuration && <span className="yachiyo-thinking-duration">{formattedDuration}</span>}
        </div>

        <div className="yachiyo-thinking-controls">
          {isExpanded && hasContent && (
            <button
              type="button"
              className="yachiyo-inline-icon-btn"
              data-copied={copied ? 'true' : 'false'}
              onClick={handleCopy}
              aria-label={String(t('Copy reasoning content'))}
            >
              {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
            </button>
          )}
          {hasContent && (
            <IconChevronDown
              size={14}
              color="var(--chatbox-tint-tertiary)"
              className={clsx('transition-transform', isExpanded ? 'rotate-180' : '')}
            />
          )}
        </div>
      </div>

      {hasContent && (
        <Collapse in={isExpanded}>
          {isExpanded && (
            <div className="yachiyo-thinking-body">
              <div className="yachiyo-thinking-rail">
                <p className="yachiyo-thinking-text">{reasoningContent}</p>
              </div>
            </div>
          )}
        </Collapse>
      )}
    </div>
  )
})
