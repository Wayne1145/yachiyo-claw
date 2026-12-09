import { sanitizeUrl } from '@braintree/sanitize-url'
import {
  type CSSProperties,
  createContext,
  type ElementType,
  lazy,
  memo,
  type ReactNode,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import ReactMarkdown from 'react-markdown'
import remarkBreaks from 'remark-breaks'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import * as latex from '../packages/latex'
import { isRenderableCodeLanguage } from './Artifact'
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
import { useIsSmallScreen } from '@/hooks/useScreenChange'
import type { ShikiTheme } from '../packages/shiki'
import { ScalableIcon } from './common/ScalableIcon'
import IconDart from './icons/Dart'
import IconJava from './icons/Java'
import { useInAndroidAppShell } from './yachiyo/AndroidAppShellContext'
import './shiki-code.css'

const LazyMessageMermaid = lazy(() => import('./Mermaid').then((m) => ({ default: m.MessageMermaid })))
const LazySVGPreview = lazy(() => import('./Mermaid').then((m) => ({ default: m.SVGPreview })))

type ShikiModule = typeof import('../packages/shiki')
let cachedShikiModule: ShikiModule | null = null
let shikiModulePromise: Promise<ShikiModule> | null = null

function loadShikiModule(): Promise<ShikiModule> {
  if (cachedShikiModule) return Promise.resolve(cachedShikiModule)
  if (!shikiModulePromise) {
    shikiModulePromise = import('../packages/shiki').then((mod) => {
      cachedShikiModule = mod
      return mod
    })
  }
  return shikiModulePromise
}

type RehypeKatexPlugin = typeof import('rehype-katex')['default']
let cachedRehypeKatex: RehypeKatexPlugin | null = null
let katexLoadPromise: Promise<RehypeKatexPlugin> | null = null

const ASCII_ALNUM_RE = /[0-9A-Za-z]/

/**
 * Returns true only when `text` contains genuine LaTeX math delimiters
 * (`$$`, `\(`, `\[`, `\begin{`, or paired inline `$...$` obeying Pandoc/remark-math
 * boundaries so currency amounts like `$100`, `$10-$20`, and shell vars like `$PATH`
 * never falsely download KaTeX).
 */
export function hasMathDelimiters(text: string): boolean {
  if (text.includes('$$') || text.includes('\\(') || text.includes('\\[') || text.includes('\\begin{')) {
    return true
  }
  const firstDollar = text.indexOf('$')
  if (firstDollar < 0) return false

  const len = text.length
  for (let i = firstDollar; i < len; i += 1) {
    if (text[i] !== '$') continue
    // Ignore escaped \$ or identifier/currency prefixes like US$10 or foo$bar
    if (i > 0 && (text[i - 1] === '\\' || ASCII_ALNUM_RE.test(text[i - 1]))) continue
    const next = i + 1 < len ? text[i + 1] : ''
    if (!next || /\s/.test(next) || next === '$') continue

    // Scan on the same line for a matching closing $
    for (let j = i + 1; j < len; j += 1) {
      const ch = text[j]
      if (ch === '\n') break
      if (ch === '\\') {
        j += 1
        continue
      }
      if (ch === '$') {
        const inner = text.slice(i + 1, j)
        const prevInner = text[j - 1]
        const afterClose = j + 1 < len ? text[j + 1] : ''
        // Closing $ cannot be preceded by whitespace or immediately followed by ASCII alnum (e.g. $10-$20, $PATH/$HOME)
        if (inner.length > 0 && !/\s/.test(prevInner) && (!afterClose || !ASCII_ALNUM_RE.test(afterClose))) {
          // Reject plain multi-word currency phrases like `$10 per item$`
          if (!/^\d[\d.,]*\s+[A-Za-z]/.test(inner)) {
            return true
          }
        }
        i = j
        break
      }
    }
  }
  return false
}

function loadKatexPlugin(): Promise<RehypeKatexPlugin> {
  if (cachedRehypeKatex) return Promise.resolve(cachedRehypeKatex)
  if (!katexLoadPromise) {
    katexLoadPromise = Promise.all([import('rehype-katex'), import('katex/dist/katex.min.css')]).then(([mod]) => {
      cachedRehypeKatex = mod.default
      return mod.default
    })
  }
  return katexLoadPromise
}

function shouldEnableStreamingReveal(): boolean {
  if (typeof document === 'undefined') return false
  const root = document.documentElement
  if (root.getAttribute('data-yachiyo-appearance') !== 'flow-glass') return false
  if (root.getAttribute('data-yachiyo-liquid-glass-quality') === 'reduced') return false
  if (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  ) {
    return false
  }
  return true
}

function rehypeBlockSwipeOnKatexDisplay() {
  // biome-ignore lint/suspicious/noExplicitAny: rehype AST element shape is loosely typed
  return (tree: any) => {
    // biome-ignore lint/suspicious/noExplicitAny: rehype AST element shape is loosely typed
    visit(tree, 'element', (node: any) => {
      const className = node.properties?.className
      const isKatexDisplay = Array.isArray(className)
        ? className.includes('katex-display')
        : typeof className === 'string' && className.split(/\s+/).includes('katex-display')
      if (isKatexDisplay) {
        node.properties = node.properties || {}
        node.properties['data-yachiyo-tab-swipe'] = 'block'
      }
    })
  }
}

const STREAMING_SPLIT_MIN_CHARS = 400
const LIST_ITEM_RE = /^\s*(?:[-*+]|\d+[.)])\s+/

function splitCompletedMarkdownBlocks(source: string): { stableBlocks: string[]; activeTail: string } {
  if (source.length < STREAMING_SPLIT_MIN_CHARS || /^\s*\[[^\]]+\]:\s+\S/m.test(source)) {
    return { stableBlocks: [], activeTail: source }
  }

  const lines = source.split('\n')
  const stableBlocks: string[] = []
  let blockStart = 0
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0
  let inDisplayMath = false
  let blockHasList = false
  let lastNonBlankLine = ''

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line)
    if (fenceMatch) {
      const marker = fenceMatch[1]
      if (!inFence) {
        inFence = true
        fenceChar = marker[0]
        fenceLen = marker.length
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && /^\s*(`{3,}|~{3,})\s*$/.test(line)) {
        inFence = false
      }
      lastNonBlankLine = line
      continue
    }

    if (!inFence && /^\s*\$\$\s*$/.test(line)) {
      inDisplayMath = !inDisplayMath
      lastNonBlankLine = line
      continue
    }

    if (!inFence && !inDisplayMath && line.trim() === '') {
      let nextIdx = i + 1
      while (nextIdx < lines.length && lines[nextIdx].trim() === '') {
        nextIdx += 1
      }
      if (nextIdx < lines.length && i > blockStart) {
        const nextLine = lines[nextIdx]
        const isIndented = /^(?: {2,}|\t)/.test(nextLine)
        const isListContinuation = blockHasList && LIST_ITEM_RE.test(nextLine)
        const isBlockquoteContinuation = /^\s*>/.test(lastNonBlankLine) && /^\s*>/.test(nextLine)
        const isTableContinuation = /^\s*\|/.test(nextLine)
        const isSetextUnderline = /^\s*(?:=+|-+)\s*$/.test(nextLine)

        if (
          !isIndented &&
          !isListContinuation &&
          !isBlockquoteContinuation &&
          !isTableContinuation &&
          !isSetextUnderline
        ) {
          stableBlocks.push(lines.slice(blockStart, i).join('\n'))
          blockStart = nextIdx
          blockHasList = false
          lastNonBlankLine = ''
          i = nextIdx - 1
          continue
        }
      }
    } else if (line.trim() !== '') {
      if (i === blockStart && LIST_ITEM_RE.test(line)) {
        blockHasList = true
      }
      lastNonBlankLine = line
    }
  }

  return {
    stableBlocks,
    activeTail: lines.slice(blockStart).join('\n'),
  }
}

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
const REHYPE_PLUGINS_EMPTY: never[] = []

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

const MarkdownChunk = memo(function MarkdownChunk(props: {
  source: string
  uniqueId?: string
  codeIndexOffset?: number
  enableLaTeXRendering: boolean
  enableMermaidRendering: boolean
  hiddenCodeCopyButton?: boolean
  className?: string
  generating?: boolean
  wasStreamed?: boolean
  forceColorScheme?: 'light' | 'dark'
  onCodeCopy?: () => void
  onPreviewWebpage?: () => void
}) {
  const {
    source,
    uniqueId,
    codeIndexOffset = 0,
    enableLaTeXRendering,
    enableMermaidRendering,
    hiddenCodeCopyButton,
    className,
    generating,
    wasStreamed,
    forceColorScheme,
    onCodeCopy,
    onPreviewWebpage,
  } = props

  const codeFences = useMemo(() => (source.match(/```/g) || []).length, [source])
  const generatingCodeIndex = useMemo(() => (codeFences % 2 === 0 ? -1 : Math.floor(codeFences / 2)), [codeFences])
  const containsMath = useMemo(() => enableLaTeXRendering && hasMathDelimiters(source), [enableLaTeXRendering, source])
  const [katexPlugin, setKatexPlugin] = useState<RehypeKatexPlugin | null>(() => cachedRehypeKatex)
  // Keep remarkMath & LaTeX normalization gated on `katexPlugin` readiness so the first
  // math message never flashes unstyled raw-AST LaTeX FOUC before katex.min.css loads.
  const katexReady = containsMath && Boolean(katexPlugin)
  const processedChildren = useMemo(() => (katexReady ? latex.processLaTeX(source) : source), [source, katexReady])

  useEffect(() => {
    if (!containsMath || katexPlugin) return
    let cancelled = false
    void loadKatexPlugin()
      .then((plugin) => {
        if (!cancelled) setKatexPlugin(() => plugin)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [containsMath, katexPlugin])

  const previousSourceRef = useRef(processedChildren)
  const canRevealStreamTokens = Boolean(generating) && shouldEnableStreamingReveal()
  const revealsAppendedText = Boolean(
    canRevealStreamTokens &&
      processedChildren.length > previousSourceRef.current.length &&
      processedChildren.startsWith(previousSourceRef.current)
  )
  const stableSourceOffset = revealsAppendedText ? previousSourceRef.current.length : processedChildren.length
  const streamingRevealPlugin = useMemo(
    () => (revealsAppendedText ? createStreamingRevealPlugin(stableSourceOffset, true) : null),
    [revealsAppendedText, stableSourceOffset]
  )
  const rehypePlugins = useMemo(() => {
    const activeKatex = katexReady ? katexPlugin : null
    if (activeKatex && streamingRevealPlugin) {
      return [activeKatex, rehypeBlockSwipeOnKatexDisplay, streamingRevealPlugin]
    }
    if (activeKatex) {
      return [activeKatex, rehypeBlockSwipeOnKatexDisplay]
    }
    if (streamingRevealPlugin) {
      return [streamingRevealPlugin]
    }
    return REHYPE_PLUGINS_EMPTY
  }, [katexReady, katexPlugin, streamingRevealPlugin])

  useEffect(() => {
    previousSourceRef.current = processedChildren
  }, [processedChildren])

  const codeRenderOptionsRef = useRef({
    uniqueId,
    codeIndexOffset,
    hiddenCodeCopyButton,
    enableMermaidRendering,
    generating,
    wasStreamed,
    generatingCodeIndex,
    forceColorScheme,
    onCodeCopy,
    onPreviewWebpage,
  })
  codeRenderOptionsRef.current = {
    uniqueId,
    codeIndexOffset,
    hiddenCodeCopyButton,
    enableMermaidRendering,
    generating,
    wasStreamed,
    generatingCodeIndex,
    forceColorScheme,
    onCodeCopy,
    onPreviewWebpage,
  }

  // Keep component identities stable across streaming updates and generating true->false
  // transitions so React reconciles <CodeRenderer> / <BlockCode> in place without unmounting
  // (preserving soft-wrap state, Shiki HTML, and Mermaid SVGs with zero flash).
  const components = useMemo(
    () => ({
      // biome-ignore lint/suspicious/noExplicitAny: react-markdown code component props are loosely typed
      code: (codeProps: any) => {
        const opts = codeRenderOptionsRef.current
        const localIndex = typeof codeProps['data-code-index'] === 'number' ? codeProps['data-code-index'] : -1
        const globalIndex = localIndex >= 0 ? opts.codeIndexOffset + localIndex : -1
        return (
          <CodeRenderer
            {...codeProps}
            isBlockCode={localIndex >= 0}
            uniqueId={opts.uniqueId ? `${opts.uniqueId}-code-${globalIndex}` : undefined}
            hiddenCodeCopyButton={opts.hiddenCodeCopyButton}
            enableMermaidRendering={opts.enableMermaidRendering}
            generating={opts.generating && opts.generatingCodeIndex === localIndex}
            wasStreamed={Boolean(opts.wasStreamed || opts.generating)}
            forceColorScheme={opts.forceColorScheme}
            onCodeCopy={opts.onCodeCopy}
            onPreviewWebpage={opts.onPreviewWebpage}
          />
        )
      },
      // biome-ignore lint/suspicious/noExplicitAny: react-markdown element props are loosely typed
      a: ({ node: _node, ...anchorProps }: any) => (
        <a
          {...anchorProps}
          target="_blank"
          rel="noreferrer"
          onClick={(e) => {
            e.stopPropagation()
          }}
        />
      ),
      // biome-ignore lint/suspicious/noExplicitAny: react-markdown element props are loosely typed
      table: ({ node: _node, ...tableProps }: any) => (
        <div className="yachiyo-md-table-scroll" data-yachiyo-tab-swipe="block">
          <table {...tableProps} />
        </div>
      ),
      // biome-ignore lint/suspicious/noExplicitAny: react-markdown element props are loosely typed
      img: ({ node: _node, alt, ...imgProps }: any) => (
        <img {...imgProps} alt={alt || ''} decoding="async" loading="lazy" />
      ),
    }),
    []
  )

  return (
    <ReactMarkdown
      remarkPlugins={katexReady ? REMARK_PLUGINS_WITH_LATEX : REMARK_PLUGINS_PLAIN}
      rehypePlugins={rehypePlugins}
      className={`break-words [overflow-wrap:anywhere] ${className || ''}`}
      // react-markdown's default defaultUrlTransform will incorrectly encode query parameters in URLs (e.g. & becomes &amp;)
      // Use sanitizeUrl here to avoid that and to prevent XSS attacks
      urlTransform={sanitizeUrl}
      components={components}
    >
      {processedChildren}
    </ReactMarkdown>
  )
})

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

  const hadSplitWhileGeneratingRef = useRef(false)
  const streamedMessageRef = useRef(Boolean(generating))
  const prevUniqueIdRef = useRef(uniqueId)
  if (prevUniqueIdRef.current !== uniqueId) {
    prevUniqueIdRef.current = uniqueId
    hadSplitWhileGeneratingRef.current = false
    streamedMessageRef.current = Boolean(generating)
  }
  if (generating) {
    streamedMessageRef.current = true
  }

  const streamingSplit = useMemo(() => {
    // Keep the split chunk layout stable after streaming completes so React never unmounts and
    // remounts completed blocks (preserving Shiki HTML, Mermaid SVGs, and user wrap toggles).
    if (!generating && !hadSplitWhileGeneratingRef.current) return null
    const split = splitCompletedMarkdownBlocks(children)
    if (generating && split.stableBlocks.length > 0) {
      hadSplitWhileGeneratingRef.current = true
    }
    return split.stableBlocks.length > 0 ? split : null
  }, [children, generating])

  if (!streamingSplit) {
    return (
      <MarkdownChunk
        source={children}
        uniqueId={uniqueId}
        enableLaTeXRendering={enableLaTeXRendering}
        enableMermaidRendering={enableMermaidRendering}
        hiddenCodeCopyButton={hiddenCodeCopyButton}
        className={className}
        generating={generating}
        wasStreamed={streamedMessageRef.current}
        forceColorScheme={forceColorScheme}
        onCodeCopy={onCodeCopy}
        onPreviewWebpage={onPreviewWebpage}
      />
    )
  }

  let runningCodeOffset = 0
  const stableEntries = streamingSplit.stableBlocks.map((block, index) => {
    const offset = runningCodeOffset
    runningCodeOffset += Math.floor((block.match(/```/g) || []).length / 2)
    return { block, offset, index }
  })

  return (
    <>
      {stableEntries.map((entry) => (
        <MarkdownChunk
          key={`${uniqueId || 'md'}-stable-${entry.index}`}
          source={entry.block}
          uniqueId={uniqueId}
          codeIndexOffset={entry.offset}
          enableLaTeXRendering={enableLaTeXRendering}
          enableMermaidRendering={enableMermaidRendering}
          hiddenCodeCopyButton={hiddenCodeCopyButton}
          className={className}
          generating={false}
          wasStreamed={streamedMessageRef.current}
          forceColorScheme={forceColorScheme}
          onCodeCopy={onCodeCopy}
          onPreviewWebpage={onPreviewWebpage}
        />
      ))}
      <MarkdownChunk
        source={streamingSplit.activeTail}
        uniqueId={uniqueId}
        codeIndexOffset={runningCodeOffset}
        enableLaTeXRendering={enableLaTeXRendering}
        enableMermaidRendering={enableMermaidRendering}
        hiddenCodeCopyButton={hiddenCodeCopyButton}
        className={className}
        generating={generating}
        wasStreamed={streamedMessageRef.current}
        forceColorScheme={forceColorScheme}
        onCodeCopy={onCodeCopy}
        onPreviewWebpage={onPreviewWebpage}
      />
    </>
  )
}

export default memo(Markdown)

export const CodeRenderer = memo(
  (props: {
    children: string
    className?: string
    isBlockCode?: boolean
    uniqueId?: string
    hiddenCodeCopyButton?: boolean
    generating?: boolean
    wasStreamed?: boolean
    enableMermaidRendering?: boolean
    forceColorScheme?: 'light' | 'dark'
    onCodeCopy?: () => void
    onPreviewWebpage?: () => void
  }) => {
    const computedColorScheme = useComputedColorScheme()
    const {
      children,
      className,
      isBlockCode,
      hiddenCodeCopyButton,
      generating,
      wasStreamed,
      enableMermaidRendering,
      forceColorScheme,
      onCodeCopy,
      onPreviewWebpage,
    } = props
    const resolvedTheme = (forceColorScheme || computedColorScheme) === 'dark' ? 'dark' : 'light'
    const language = /language-([\w#+.-]+)/.exec(className || '')?.[1] || 'text'
    if (!isBlockCode && !String(children).includes('\n')) {
      return <InlineCode className={className}>{children}</InlineCode>
    }
    if (language === 'mermaid' && enableMermaidRendering) {
      return (
        <Suspense
          fallback={
            <div className="shiki-code-wrapper shiki-code-fallback" data-yachiyo-tab-swipe="block">
              <pre>
                <code>{String(children)}</code>
              </pre>
            </div>
          }
        >
          <LazyMessageMermaid source={String(children)} theme={resolvedTheme} generating={generating} />
        </Suspense>
      )
    }

    return (
      <>
        <BlockCode
          uniqueId={props.uniqueId}
          hiddenCodeCopyButton={hiddenCodeCopyButton}
          language={language}
          generating={generating}
          wasStreamed={wasStreamed}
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
          <Suspense fallback={null}>
            <LazySVGPreview xmlCode={String(children)} className="max-w-sm" generating={generating} />
          </Suspense>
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
  wasStreamed?: boolean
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
    () => (disabled || !cachedShikiModule ? null : cachedShikiModule.highlightSync(code, language, theme)),
    [disabled, code, language, theme]
  )
  const [asyncResult, setAsyncResult] = useState<{ key: string; html: string } | null>(null)

  useEffect(() => {
    if (disabled || syncHtml !== null) return
    let cancelled = false
    const runAsyncHighlight = (mod: ShikiModule) => {
      void mod
        .highlight(code, language, theme)
        .then((result) => {
          if (!cancelled) setAsyncResult({ key: requestKey, html: result })
        })
        .catch(() => undefined)
    }

    if (cachedShikiModule) {
      runAsyncHighlight(cachedShikiModule)
    } else {
      void loadShikiModule()
        .then((mod) => {
          if (cancelled) return
          const sync = mod.highlightSync(code, language, theme)
          if (sync !== null) {
            setAsyncResult({ key: requestKey, html: sync })
            return
          }
          runAsyncHighlight(mod)
        })
        .catch(() => undefined)
    }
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
          data-yachiyo-tab-swipe="block"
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
        data-yachiyo-tab-swipe="block"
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
    wasStreamed,
    forceColorScheme,
    onCodeCopy,
    onPreviewWebpage,
  }: BlockCodeProps) => {
    const { t } = useTranslation()
    const isSmallScreen = useIsSmallScreen()
    const inAndroidAppShell = useInAndroidAppShell()
    const disableTooltip = isSmallScreen || inAndroidAppShell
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

    const streamedInCurrentTurnRef = useRef(Boolean(generating || wasStreamed))
    if (generating || wasStreamed) {
      streamedInCurrentTurnRef.current = true
    }
    const isLongCodeBlock = lineCount > CODE_BLOCK_LONG_COLLAPSE_THRESHOLD
    // Only auto-collapse long code blocks on historical messages; never snap shut right after
    // streaming finishes in the active turn so the viewport never jumps mid-read.
    const autoCollapseByLength = isLongCodeBlock && !streamedInCurrentTurnRef.current
    const canCollapse =
      !generating && (isLongCodeBlock || (Boolean(uniqueId) && lineCount > CODE_BLOCK_COLLAPSE_LINE_THRESHOLD))
    const { collapsed, toggleCollapsed } = useCodeBlockCollapse(uniqueId, autoCollapseByLength)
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
            <Tooltip label={wrapLabel} withArrow openDelay={800} disabled={disableTooltip}>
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
                <span className="yachiyo-code-btn-label">{wrapLabel}</span>
              </button>
            </Tooltip>

            {!hiddenCodeCopyButton && (
              <Tooltip label={copied ? t('Copied') : t('copy')} withArrow openDelay={800} disabled={disableTooltip}>
                <button
                  type="button"
                  className="yachiyo-code-btn"
                  data-code-action="copy"
                  data-copied={copied ? 'true' : 'false'}
                  aria-label={copied ? String(t('Copied')) : String(t('Copy'))}
                  onClick={onClickCopy}
                >
                  {copied ? <IconCheck size={14} stroke={2} /> : <IconCopy size={14} stroke={1.8} />}
                  <span className="yachiyo-code-btn-label">{copied ? t('Copied') : t('Copy')}</span>
                </button>
              </Tooltip>
            )}

            {isRenderableCode && (
              <Tooltip label={t('Preview')} withArrow openDelay={800} disabled={disableTooltip}>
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
              <Tooltip
                label={effectiveCollapsed ? t('Expand') : t('Collapse')}
                withArrow
                openDelay={800}
                disabled={disableTooltip}
              >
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
