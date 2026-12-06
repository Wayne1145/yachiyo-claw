import { sanitizeUrl } from '@braintree/sanitize-url'
import { useTheme } from '@mui/material'
import {
  type CSSProperties,
  createContext,
  type ElementType,
  memo,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import ReactMarkdown from 'react-markdown'
import rehypeKatex from 'rehype-katex'
import remarkBreaks from 'remark-breaks'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import * as latex from '../packages/latex'
import { isRenderableCodeLanguage } from './Artifact'
import 'katex/dist/katex.min.css' // `rehype-katex` does not import the CSS for you
import NiceModal from '@ebay/nice-modal-react'
import { Tooltip, useComputedColorScheme } from '@mantine/core'
import {
  IconBrandCpp,
  IconBrandCSharp,
  IconBrandCss3,
  IconBrandDocker,
  IconBrandGolang,
  IconBrandJavascript,
  IconBrandKotlin,
  IconBrandPhp,
  IconBrandPowershell,
  IconBrandPython,
  IconBrandReact,
  IconBrandRust,
  IconBrandSass,
  IconBrandSwift,
  IconBrandTypescript,
  IconBrandVue,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconCode,
  IconCopy,
  IconFileTypeCsv,
  IconFileTypeHtml,
  IconFileTypeSql,
  IconFileTypeSvg,
  IconFileTypeTxt,
  IconFileTypeXml,
  IconJson,
  IconPlayerPlayFilled,
  type IconProps,
  IconTextWrap,
} from '@tabler/icons-react'
import clsx from 'clsx'
import { SKIP, visit } from 'unist-util-visit'
import { useCopied } from '@/hooks/useCopied'
import { highlight, highlightSync, type ShikiTheme } from '../packages/shiki'
import { ScalableIcon } from './common/ScalableIcon'
import IconDart from './icons/Dart'
import IconJava from './icons/Java'
import { MessageMermaid, SVGPreview } from './Mermaid'
import './shiki-code.css'

const CODE_BLOCK_COLLAPSE_LINE_THRESHOLD = 7
export const CODE_BLOCK_LONG_COLLAPSE_THRESHOLD = 36
const MAX_STREAM_REVEAL_SPAN_CHARS = 80
const graphemeSegmenter =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null

function countCodeLines(code: string): number {
  if (!code) return 0
  const normalized = code.endsWith('\n') ? code.slice(0, -1) : code
  return normalized ? normalized.split('\n').length : 1
}

function remarkAddCodeIndex() {
  // biome-ignore lint/suspicious/noExplicitAny: remark AST nodes lack a friendly type here
  return (tree: any) => {
    let counter = 0
    visit(tree, 'code', (node) => {
      node.data = node.data || {}
      node.data.hProperties = node.data.hProperties || {}
      node.data.hProperties['data-code-index'] = counter++
    })
  }
}

const REMARK_PLUGINS_WITH_LATEX = [remarkGfm, remarkMath, remarkBreaks, remarkAddCodeIndex]
const REMARK_PLUGINS_PLAIN = [remarkGfm, remarkBreaks, remarkAddCodeIndex]
const REHYPE_PLUGINS_STATIC = [rehypeKatex]

function splitStreamingGraphemes(value: string): string[] {
  if (graphemeSegmenter) {
    return Array.from(graphemeSegmenter.segment(value), ({ segment }) => segment)
  }
  return Array.from(value)
}

function createStreamingRevealPlugin(stableOffset: number, enabled: boolean) {
  return () => {
    // biome-ignore lint/suspicious/noExplicitAny: rehype node positions and mutable parents are intentionally generic here
    return (tree: any) => {
      if (!enabled) return

      // biome-ignore lint/suspicious/noExplicitAny: rehype's text-node parent shape is supplied at runtime
      visit(tree, 'text', (node: any, index: number | undefined, parent: any) => {
        if (index === undefined || !parent || typeof node.value !== 'string') return
        if (parent.tagName === 'code' || parent.tagName === 'pre' || parent.tagName === 'style') return

        const startOffset = node.position?.start?.offset
        const endOffset = node.position?.end?.offset
        if (typeof startOffset !== 'number' || typeof endOffset !== 'number' || endOffset <= stableOffset) return

        const revealStart = Math.max(0, Math.min(node.value.length, stableOffset - startOffset))
        const stableText = node.value.slice(0, revealStart)
        const revealText = node.value.slice(revealStart)
        if (!revealText || revealText.length > MAX_STREAM_REVEAL_SPAN_CHARS) return

        // biome-ignore lint/suspicious/noExplicitAny: rehype child nodes are loosely typed
        const replacement: any[] = []
        if (stableText) replacement.push({ type: 'text', value: stableText })
        let revealOrder = 0
        for (const grapheme of splitStreamingGraphemes(revealText)) {
          if (/^\s+$/u.test(grapheme)) {
            replacement.push({ type: 'text', value: grapheme })
            continue
          }
          replacement.push({
            type: 'element',
            tagName: 'span',
            properties: {
              className: ['yachiyo-stream-token'],
              style: `--yachiyo-stream-order:${Math.min(revealOrder, 12)}`,
            },
            children: [{ type: 'text', value: grapheme }],
          })
          revealOrder += 1
        }

        parent.children.splice(index, 1, ...replacement)
        return [SKIP, index + replacement.length]
      })
    }
  }
}

function Markdown(props: {
  children: string
  uniqueId?: string
  enableLaTeXRendering?: boolean
  enableMermaidRendering?: boolean
  hiddenCodeCopyButton?: boolean
  className?: string
  generating?: boolean
  forceColorScheme?: 'light' | 'dark'
  onCodeCopy?: () => void
  onPreviewWebpage?: () => void
}) {
  const {
    children,
    uniqueId,
    enableLaTeXRendering = true,
    enableMermaidRendering = true,
    hiddenCodeCopyButton,
    className,
    generating,
    forceColorScheme,
    onCodeCopy,
    onPreviewWebpage,
  } = props

  const codeFences = useMemo(() => (children.match(/```/g) || []).length, [children])
  const generatingCodeIndex = useMemo(() => (codeFences % 2 === 0 ? -1 : Math.floor(codeFences / 2)), [codeFences])
  const processedChildren = useMemo(
    () => (enableLaTeXRendering ? latex.processLaTeX(children) : children),
    [children, enableLaTeXRendering]
  )
  const previousSourceRef = useRef(processedChildren)
  const revealsAppendedText = Boolean(
    generating &&
      processedChildren.length > previousSourceRef.current.length &&
      processedChildren.startsWith(previousSourceRef.current)
  )
  const stableSourceOffset = revealsAppendedText ? previousSourceRef.current.length : processedChildren.length
  const streamingRevealPlugin = useMemo(
    () => (revealsAppendedText ? createStreamingRevealPlugin(stableSourceOffset, true) : null),
    [revealsAppendedText, stableSourceOffset]
  )
  const rehypePlugins = useMemo(
    () => (streamingRevealPlugin ? [rehypeKatex, streamingRevealPlugin] : REHYPE_PLUGINS_STATIC),
    [streamingRevealPlugin]
  )

  useEffect(() => {
    previousSourceRef.current = processedChildren
  }, [processedChildren])

  return (
    <ReactMarkdown
      remarkPlugins={enableLaTeXRendering ? REMARK_PLUGINS_WITH_LATEX : REMARK_PLUGINS_PLAIN}
      rehypePlugins={rehypePlugins}
      className={`break-words [overflow-wrap:anywhere] ${className || ''}`}
      // react-markdown's default defaultUrlTransform will incorrectly encode query parameters in URLs (e.g. & becomes &amp;)
      // Use sanitizeUrl here to avoid that and to prevent XSS attacks
      urlTransform={sanitizeUrl}
      components={useMemo(
        () => ({
          // biome-ignore lint/suspicious/noExplicitAny: react-markdown code component props are loosely typed
          code: (codeProps: any) => {
            const codeIndex = typeof codeProps['data-code-index'] === 'number' ? codeProps['data-code-index'] : -1
            return (
              <CodeRenderer
                {...codeProps}
                uniqueId={uniqueId ? `${uniqueId}-code-${codeIndex}` : undefined}
                hiddenCodeCopyButton={hiddenCodeCopyButton}
                enableMermaidRendering={enableMermaidRendering}
                generating={generating && generatingCodeIndex === codeIndex}
                forceColorScheme={forceColorScheme}
                onCodeCopy={onCodeCopy}
                onPreviewWebpage={onPreviewWebpage}
              />
            )
          },
          a: ({ node: _node, ...anchorProps }) => (
            <a
              {...anchorProps}
              target="_blank"
              rel="noreferrer"
              onClick={(e) => {
                e.stopPropagation()
              }}
            />
          ),
          table: ({ node: _node, ...tableProps }) => (
            <div className="yachiyo-md-table-scroll">
              <table {...tableProps} />
            </div>
          ),
          img: ({ node: _node, alt, ...imgProps }) => (
            <img {...imgProps} alt={alt || ''} decoding="async" loading="lazy" />
          ),
        }),
        [
          uniqueId,
          hiddenCodeCopyButton,
          enableMermaidRendering,
          generating,
          generatingCodeIndex,
          forceColorScheme,
          onCodeCopy,
          onPreviewWebpage,
        ]
      )}
    >
      {processedChildren}
    </ReactMarkdown>
  )
}

export default memo(Markdown)

export const CodeRenderer = memo(
  (props: {
    children: string
    className?: string
    uniqueId?: string
    hiddenCodeCopyButton?: boolean
    generating?: boolean
    enableMermaidRendering?: boolean
    forceColorScheme?: 'light' | 'dark'
    onCodeCopy?: () => void
    onPreviewWebpage?: () => void
  }) => {
    const theme = useTheme()
    const {
      children,
      className,
      hiddenCodeCopyButton,
      generating,
      enableMermaidRendering,
      forceColorScheme,
      onCodeCopy,
      onPreviewWebpage,
    } = props
    const language = /language-(\w+)/.exec(className || '')?.[1] || 'text'
    if (!String(children).includes('\n')) {
      return <InlineCode className={className}>{children}</InlineCode>
    }
    if (language === 'mermaid' && enableMermaidRendering) {
      return <MessageMermaid source={String(children)} theme={theme.palette.mode} generating={generating} />
    }

    return (
      <>
        <BlockCode
          uniqueId={props.uniqueId}
          hiddenCodeCopyButton={hiddenCodeCopyButton}
          language={language}
          generating={generating}
          forceColorScheme={forceColorScheme}
          onCodeCopy={onCodeCopy}
          onPreviewWebpage={onPreviewWebpage}
        >
          {children}
        </BlockCode>
        {language === 'svg' ||
        (language === 'text' && String(children).startsWith('<svg')) ||
        (language === 'xml' && String(children).startsWith('<svg')) ||
        (language === 'html' && String(children).startsWith('<svg')) ? (
          <SVGPreview xmlCode={String(children)} className="max-w-sm" generating={generating} />
        ) : null}
      </>
    )
  }
)

const InlineCode = memo((props: { children: string; className?: string }) => {
  const { children, className } = props
  return <code className={clsx('yachiyo-inline-code', className)}>{children}</code>
})

// Define the Context type
interface BlockCodeCollapsedStateContextType {
  collapsedStates: Record<string, boolean>
  defaultCollapsed: boolean
  toggleCollapse: (id: string) => void
  setCollapse: (id: string, collapsed: boolean) => void
  isCollapsed: (id: string) => boolean
  resetAll: () => void
}

// Create the Context
const BlockCodeCollapsedStateContext = createContext<BlockCodeCollapsedStateContextType | undefined>(undefined)

// Provider Props type
interface BlockCodeCollapsedStateProviderProps {
  children: ReactNode
  defaultCollapsed?: boolean // default collapsed state
}

// Provider component
export const BlockCodeCollapsedStateProvider: React.FC<BlockCodeCollapsedStateProviderProps> = ({
  children,
  defaultCollapsed = false,
}) => {
  const [collapsedStates, setCollapsedStates] = useState<Record<string, boolean>>({})

  // Toggle collapse state
  const toggleCollapse = useCallback(
    (id: string) => {
      setCollapsedStates((prev) => ({
        ...prev,
        [id]: typeof prev[id] === 'boolean' ? !prev[id] : !defaultCollapsed,
      }))
    },
    [defaultCollapsed]
  )

  // Set specific collapse state
  const setCollapse = useCallback((id: string, collapsed: boolean) => {
    setCollapsedStates((prev) => ({
      ...prev,
      [id]: collapsed,
    }))
  }, [])

  // Check if collapsed
  const isCollapsed = useCallback(
    (id: string) => collapsedStates[id] ?? defaultCollapsed,
    [collapsedStates, defaultCollapsed]
  )

  // Reset all states
  const resetAll = useCallback(() => {
    setCollapsedStates({})
  }, [])

  const value: BlockCodeCollapsedStateContextType = useMemo(
    () => ({
      collapsedStates,
      defaultCollapsed,
      toggleCollapse,
      setCollapse,
      isCollapsed,
      resetAll,
    }),
    [collapsedStates, defaultCollapsed, toggleCollapse, setCollapse, isCollapsed, resetAll]
  )

  return <BlockCodeCollapsedStateContext.Provider value={value}>{children}</BlockCodeCollapsedStateContext.Provider>
}

// Custom hook
export const useBlockCodeCollapsedState = (messageId: string) => {
  const context = useContext(BlockCodeCollapsedStateContext)

  if (context === undefined) {
    throw new Error('useBlockCodeCollapsedState must be used within a BlockCodeCollapsedStateProvider')
  }

  if (!messageId) {
    console.warn('useBlockCodeCollapsedState: messageId is empty, collapse state may not work correctly')
  }

  return {
    collapsed: context.isCollapsed(messageId),
    toggleCollapsed: () => context.toggleCollapse(messageId),
    setCollapsed: (collapsed: boolean) => context.setCollapse(messageId, collapsed),
  }
}

function useCodeBlockCollapse(uniqueId: string | undefined, autoCollapseByLength: boolean) {
  const context = useContext(BlockCodeCollapsedStateContext)
  const [localCollapsed, setLocalCollapsed] = useState<boolean | undefined>(undefined)

  const hasContextExplicit = Boolean(uniqueId && context && uniqueId in context.collapsedStates)
  const collapsed =
    uniqueId && context
      ? hasContextExplicit
        ? context.collapsedStates[uniqueId]
        : context.defaultCollapsed || autoCollapseByLength
      : (localCollapsed ?? autoCollapseByLength)

  const toggleCollapsed = useCallback(() => {
    const next = !collapsed
    if (uniqueId && context) {
      context.setCollapse(uniqueId, next)
    } else {
      setLocalCollapsed(next)
    }
  }, [collapsed, context, uniqueId])

  return { collapsed, toggleCollapsed }
}

type BlockCodeProps = {
  language: string
  children: string
  uniqueId?: string
  hiddenCodeCopyButton?: boolean
  generating?: boolean
  forceColorScheme?: 'light' | 'dark'
  onCodeCopy?: () => void
  onPreviewWebpage?: () => void
}

const CodeIcons: { [key: string]: ElementType<IconProps> } = {
  HTML: IconFileTypeHtml,
  XML: IconFileTypeXml,
  JSON: IconJson,
  CSS: IconBrandCss3,
  SASS: IconBrandSass,
  SCSS: IconBrandSass,
  CSV: IconFileTypeCsv,
  SVG: IconFileTypeSvg,
  TEXT: IconFileTypeTxt,
  JAVASCRIPT: IconBrandJavascript,
  JS: IconBrandJavascript,
  TYPESCRIPT: IconBrandTypescript,
  TS: IconBrandTypescript,
  JSX: IconBrandReact,
  TSX: IconBrandReact,
  VUE: IconBrandVue,
  JAVA: IconJava,
  SWIFT: IconBrandSwift,
  KOTLIN: IconBrandKotlin,
  PYTHON: IconBrandPython,
  PY: IconBrandPython,
  PHP: IconBrandPhp,
  GO: IconBrandGolang,
  GOLANG: IconBrandGolang,
  CPP: IconBrandCpp,
  CSHARP: IconBrandCSharp,
  RUST: IconBrandRust,
  BASH: IconBrandPowershell,
  SHELL: IconBrandPowershell,
  POWERSHELL: IconBrandPowershell,
  SQL: IconFileTypeSql,
  MYSQL: IconFileTypeSql,
  DOCKER: IconBrandDocker,
  DOCKERFILE: IconBrandDocker,
  DART: IconDart,
}

function useShikiHtml(code: string, language: string, theme: ShikiTheme, disabled?: boolean): string | null {
  const requestKey = `${theme}\0${language}\0${code}`
  const syncHtml = useMemo(
    () => (disabled ? null : highlightSync(code, language, theme)),
    [disabled, code, language, theme]
  )
  const [asyncResult, setAsyncResult] = useState<{ key: string; html: string } | null>(null)

  useEffect(() => {
    if (disabled || syncHtml !== null) return
    let cancelled = false
    void highlight(code, language, theme)
      .then((result) => {
        if (!cancelled) setAsyncResult({ key: requestKey, html: result })
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [disabled, syncHtml, code, language, theme, requestKey])

  if (disabled) return null
  if (syncHtml !== null) return syncHtml
  return asyncResult?.key === requestKey ? asyncResult.html : null
}

const ShikiCodeBlock = memo(
  ({
    code,
    language,
    theme,
    generating,
    wrapped,
  }: {
    code: string
    language: string
    theme: ShikiTheme
    generating?: boolean
    wrapped?: boolean
  }) => {
    const html = useShikiHtml(code, language, theme, generating)
    const lineNumberStyle = useMemo(() => {
      const lines = countCodeLines(code)
      const lineNumberWidth = `${Math.max(1, lines).toString().length}em`
      return {
        '--shiki-line-number-width': lineNumberWidth,
      } as CSSProperties
    }, [code])

    const wrapperClass = clsx('shiki-code-wrapper', wrapped && 'shiki-code-wrapped')

    if (!html) {
      return (
        <div
          className={clsx(wrapperClass, 'shiki-code-fallback')}
          data-wrap={wrapped ? 'true' : 'false'}
          style={lineNumberStyle}
        >
          <pre>
            <code>{code}</code>
          </pre>
        </div>
      )
    }

    return (
      <div
        className={wrapperClass}
        data-wrap={wrapped ? 'true' : 'false'}
        style={lineNumberStyle}
        // biome-ignore lint/security/noDangerouslySetInnerHtml: shiki generates safe HTML from code tokenization
        dangerouslySetInnerHTML={{ __html: html }}
      />
    )
  }
)

const BlockCode = memo(
  ({
    children,
    uniqueId,
    hiddenCodeCopyButton,
    language,
    generating,
    forceColorScheme,
    onCodeCopy,
    onPreviewWebpage,
  }: BlockCodeProps) => {
    const { t } = useTranslation()
    const computedColorScheme = useComputedColorScheme()
    const colorScheme = forceColorScheme || computedColorScheme
    const shikiTheme: ShikiTheme = colorScheme !== 'light' ? 'one-dark-pro' : 'one-light'
    const codeText = String(children)
    const lineCount = useMemo(() => countCodeLines(codeText), [codeText])
    const languageName = useMemo(() => language.toUpperCase(), [language])
    const isRenderableCode = useMemo(() => isRenderableCodeLanguage(language), [language])
    const icon = useMemo(() => CodeIcons[languageName] || IconCode, [languageName])

    const [wrapped, setWrapped] = useState(false)
    const { copied, copy } = useCopied(codeText)

    const onClickWrap = useCallback((event: React.MouseEvent) => {
      event.stopPropagation()
      event.preventDefault()
      setWrapped((prev) => !prev)
    }, [])

    const onClickCopy = useCallback(
      (event: React.MouseEvent) => {
        event.stopPropagation()
        event.preventDefault()
        copy()
        onCodeCopy?.()
      },
      [copy, onCodeCopy]
    )

    const onClickArtifact = useCallback(
      (event: React.MouseEvent) => {
        event.stopPropagation()
        event.preventDefault()
        onPreviewWebpage?.()
        NiceModal.show('artifact-preview', {
          htmlCode: codeText,
        }).catch(() => null)
      },
      [codeText, onPreviewWebpage]
    )

    const isLongCodeBlock = lineCount > CODE_BLOCK_LONG_COLLAPSE_THRESHOLD
    const canCollapse =
      !generating && (isLongCodeBlock || (Boolean(uniqueId) && lineCount > CODE_BLOCK_COLLAPSE_LINE_THRESHOLD))
    const { collapsed, toggleCollapsed } = useCodeBlockCollapse(uniqueId, isLongCodeBlock)
    // Keep streaming code blocks open at all times so 30–80 tok/s output stays readable.
    const effectiveCollapsed = !generating && canCollapse && collapsed

    const onClickCollapse = useCallback(
      (event: React.MouseEvent) => {
        event.stopPropagation()
        event.preventDefault()
        toggleCollapsed()
      },
      [toggleCollapsed]
    )

    const wrapLabel = t('Wrap')
    const linesBadge = lineCount > 1 ? t('{{count}} lines', { count: lineCount }) : undefined
    const expandAllLabel = t('Expand all ({{count}} lines)', { count: lineCount })

    return (
      <div className="yachiyo-code-card" data-collapsed={effectiveCollapsed ? 'true' : 'false'}>
        <div
          className={clsx('yachiyo-code-header', !effectiveCollapsed && 'yachiyo-code-header-sticky')}
          data-code-header="true"
        >
          <div className="yachiyo-code-meta">
            {generating ? (
              <span className="yachiyo-thinking-dot" aria-hidden="true" />
            ) : (
              <ScalableIcon size={15} icon={icon} color="var(--chatbox-tint-tertiary)" />
            )}
            <span className="yachiyo-code-lang">{languageName}</span>
            {linesBadge && <span className="yachiyo-code-lines">· {linesBadge}</span>}
          </div>

          <div className="yachiyo-code-actions">
            <Tooltip label={wrapLabel} withArrow openDelay={800}>
              <button
                type="button"
                className="yachiyo-code-btn"
                data-code-action="wrap"
                data-active={wrapped ? 'true' : 'false'}
                aria-pressed={wrapped}
                aria-label={wrapLabel}
                onClick={onClickWrap}
              >
                <IconTextWrap size={14} stroke={1.8} />
                <span>{wrapLabel}</span>
              </button>
            </Tooltip>

            {!hiddenCodeCopyButton && (
              <Tooltip label={copied ? t('Copied') : t('copy')} withArrow openDelay={800}>
                <button
                  type="button"
                  className="yachiyo-code-btn"
                  data-code-action="copy"
                  data-copied={copied ? 'true' : 'false'}
                  aria-label={copied ? String(t('Copied')) : String(t('Copy'))}
                  onClick={onClickCopy}
                >
                  {copied ? <IconCheck size={14} stroke={2} /> : <IconCopy size={14} stroke={1.8} />}
                  <span>{copied ? t('Copied') : t('Copy')}</span>
                </button>
              </Tooltip>
            )}

            {isRenderableCode && (
              <Tooltip label={t('Preview')} withArrow openDelay={800}>
                <button
                  type="button"
                  className="yachiyo-code-btn"
                  data-code-action="preview"
                  aria-label={String(t('Preview'))}
                  onClick={onClickArtifact}
                >
                  <IconPlayerPlayFilled size={13} />
                </button>
              </Tooltip>
            )}

            {canCollapse && (
              <Tooltip label={effectiveCollapsed ? t('Expand') : t('Collapse')} withArrow openDelay={800}>
                <button
                  type="button"
                  className="yachiyo-code-btn"
                  data-code-action="collapse"
                  aria-expanded={!effectiveCollapsed}
                  aria-label={effectiveCollapsed ? String(t('Expand')) : String(t('Collapse'))}
                  onClick={onClickCollapse}
                >
                  <IconChevronRight
                    size={14}
                    stroke={1.9}
                    className={clsx('transition-transform ease-linear', !effectiveCollapsed ? 'rotate-90' : '')}
                  />
                </button>
              </Tooltip>
            )}
          </div>
        </div>

        <div className={clsx('yachiyo-code-body', effectiveCollapsed && 'yachiyo-code-body-collapsed')}>
          <ShikiCodeBlock
            code={codeText}
            language={language}
            theme={shikiTheme}
            generating={generating}
            wrapped={wrapped}
          />
          {effectiveCollapsed && (
            <div className="yachiyo-code-fade">
              <button
                type="button"
                className="yachiyo-code-expand-pill"
                data-code-action="expand-all"
                onClick={onClickCollapse}
              >
                <IconChevronDown size={14} stroke={2} />
                <span>{expandAllLabel}</span>
              </button>
            </div>
          )}
        </div>
      </div>
    )
  }
)
