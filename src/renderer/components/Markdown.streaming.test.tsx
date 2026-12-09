/** @vitest-environment jsdom */

import fs from 'node:fs'
import path from 'node:path'
import { MantineProvider } from '@mantine/core'
import { act, fireEvent, render, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  translate: (key: string) => key,
  highlightSync: vi.fn(),
  highlight: vi.fn(),
  mermaidInitialize: vi.fn(),
  mermaidRender: vi.fn(),
  downloadsList: vi.fn(),
  downloadsGetSettings: vi.fn(),
  modelManagerList: vi.fn(),
  subscribeModelProgress: vi.fn(),
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mocks.translate, i18n: { exists: () => false } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}))

vi.mock('@mui/material', () => ({
  useTheme: () => ({ palette: { mode: 'light' }, breakpoints: { down: () => '(max-width:600px)' } }),
  useMediaQuery: () => false,
}))

vi.mock('@mui/icons-material/DataObject', () => ({
  default: () => null,
}))

vi.mock('@ebay/nice-modal-react', () => ({
  default: { show: vi.fn() },
}))

vi.mock('@/hooks/useCopied', () => ({
  useCopied: () => ({ copied: false, copy: vi.fn() }),
}))

vi.mock('@/packages/shiki', () => ({
  highlightSync: mocks.highlightSync,
  highlight: mocks.highlight,
}))

vi.mock('mermaid', () => ({
  default: {
    initialize: mocks.mermaidInitialize,
    render: mocks.mermaidRender,
  },
}))

vi.mock('@/stores/uiStore', () => ({
  useUIStore: (selector: (s: { setPictureShow: () => void }) => unknown) =>
    selector({ setPictureShow: vi.fn() }),
}))

vi.mock('@/stores/toastActions', () => ({
  add: vi.fn(),
}))

vi.mock('@/packages/navigator', () => ({
  copyToClipboard: vi.fn(),
}))

vi.mock('@/platform', () => ({
  default: {
    type: 'web',
    exporter: { exportImageFile: vi.fn(), exportByUrl: vi.fn() },
  },
}))

vi.mock('@/router', () => ({
  router: { navigate: vi.fn(), history: { back: vi.fn() } },
}))

vi.mock('@/platform/native/yachiyo_downloads', () => ({
  yachiyoDownloadsNative: {
    list: mocks.downloadsList,
    getSettings: mocks.downloadsGetSettings,
    saveSettings: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    cancel: vi.fn(),
    remove: vi.fn(),
    clearCompleted: vi.fn(),
  },
}))

vi.mock('@/platform/native/yachiyo_model_manager', () => ({
  subscribeNativeModelProgress: mocks.subscribeModelProgress,
  yachiyoModelManagerNative: {
    list: mocks.modelManagerList,
    pause: vi.fn(),
    resume: vi.fn(),
    cancel: vi.fn(),
  },
}))

vi.mock('@/platform/native/yachiyo_sandbox', () => ({
  yachiyoSandboxNative: { pauseDownload: vi.fn(), resumeDownload: vi.fn(), cancelDownload: vi.fn() },
}))

vi.mock('@/platform/native/yachiyo_update', () => ({
  yachiyoUpdateNative: { pauseDownload: vi.fn(), resumeDownload: vi.fn(), cancelDownload: vi.fn() },
}))

vi.mock('@/components/yachiyo/AndroidAppShellContext', () => ({
  useInAndroidAppShell: () => false,
}))

import Markdown, { BlockCodeCollapsedStateProvider, hasMathDelimiters } from './Markdown'
import { MessageMermaid } from './Mermaid'
import { DownloadsCenter } from './yachiyo/DownloadsCenter'

function wrap(children: ReactNode) {
  return (
    <MantineProvider>
      <BlockCodeCollapsedStateProvider>{children}</BlockCodeCollapsedStateProvider>
    </MantineProvider>
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  })
  mocks.downloadsGetSettings.mockResolvedValue({
    proxy: '',
    threads: 8,
    wifiOnly: false,
    retryCount: 3,
    huggingFaceMirror: false,
    githubMirror: false,
    linuxMirror: false,
  })
  mocks.modelManagerList.mockResolvedValue({ schemaVersion: 1, jobs: [] })
  mocks.subscribeModelProgress.mockResolvedValue({ remove: vi.fn().mockResolvedValue(undefined) })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('Markdown streaming performance & Shiki guards', () => {
  it('skips Shiki highlighting on an open streaming code block and highlights once the block closes', async () => {
    mocks.highlightSync.mockReturnValue('<pre class="shiki"><code>const x = 1\nconst y = 2</code></pre>')
    mocks.highlight.mockResolvedValue('<pre class="shiki"><code>const x = 1\nconst y = 2</code></pre>')

    const { container, rerender } = render(
      wrap(<Markdown generating={true}>{'```ts\nconst x = 1\n'}</Markdown>)
    )

    expect(mocks.highlightSync).not.toHaveBeenCalled()
    expect(mocks.highlight).not.toHaveBeenCalled()
    expect(container.textContent).toContain('const x = 1')

    rerender(wrap(<Markdown generating={true}>{'```ts\nconst x = 1\nconst y = 2\n'}</Markdown>))
    expect(mocks.highlightSync).not.toHaveBeenCalled()
    expect(mocks.highlight).not.toHaveBeenCalled()

    rerender(wrap(<Markdown generating={false}>{'```ts\nconst x = 1\nconst y = 2\n```'}</Markdown>))

    await waitFor(() => expect(mocks.highlightSync).toHaveBeenCalledTimes(1))
    expect(container.querySelector('pre.shiki')).not.toBeNull()
  })

  it('does not display stale async Shiki HTML when code changes before next async highlight resolves', async () => {
    mocks.highlightSync.mockReturnValue(null)
    let resolveFirst: ((html: string) => void) | undefined
    let resolveSecond: ((html: string) => void) | undefined
    mocks.highlight
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            resolveFirst = resolve
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            resolveSecond = resolve
          })
      )

    const { container, rerender } = render(wrap(<Markdown generating={false}>{'```python\nprint(1)\n```'}</Markdown>))
    await waitFor(() => expect(resolveFirst).toBeDefined())

    await act(async () => {
      resolveFirst?.('<pre class="shiki"><code>OLD_HIGHLIGHT_1</code></pre>')
    })
    await waitFor(() => expect(container.textContent).toContain('OLD_HIGHLIGHT_1'))

    // Code prop changes: must immediately fall back to fresh raw code instead of stale OLD_HIGHLIGHT_1
    rerender(wrap(<Markdown generating={false}>{'```python\nprint(2)\n```'}</Markdown>))
    expect(container.textContent).toContain('print(2)')
    expect(container.textContent).not.toContain('OLD_HIGHLIGHT_1')

    await act(async () => {
      resolveSecond?.('<pre class="shiki"><code>NEW_HIGHLIGHT_2</code></pre>')
    })
    await waitFor(() => expect(container.textContent).toContain('NEW_HIGHLIGHT_2'))
  })

  it('caps per-grapheme streaming reveal spans when a huge chunk arrives', () => {
    const hugeChunk = 'A'.repeat(200)
    const { container } = render(wrap(<Markdown generating={true}>{hugeChunk}</Markdown>))
    expect(container.querySelectorAll('.yachiyo-stream-token')).toHaveLength(0)
    expect(container.textContent).toContain(hugeChunk)
  })

  it('toggles soft-wrap, keeps live-streamed long code blocks open after finishing, and auto-collapses historical >36-line blocks', () => {
    const longCode = Array.from({ length: 42 }, (_, idx) => `const line_${idx + 1} = ${idx + 1}`).join('\n')
    mocks.highlightSync.mockReturnValue(null)
    mocks.highlight.mockResolvedValue('<pre class="shiki"><code>highlighted</code></pre>')

    const { container, rerender, unmount } = render(
      wrap(<Markdown uniqueId="msg-long" generating={true}>{`\`\`\`ts\n${longCode}\n`}</Markdown>)
    )

    // Streaming code block must stay open
    const streamingCard = container.querySelector('.yachiyo-code-card')
    expect(streamingCard?.getAttribute('data-collapsed')).toBe('false')

    // Toggle soft-wrap for narrow screens
    const wrapButton = container.querySelector<HTMLButtonElement>('[data-code-action="wrap"]')
    expect(wrapButton).not.toBeNull()
    expect(wrapButton?.getAttribute('aria-pressed')).toBe('false')
    if (wrapButton) fireEvent.click(wrapButton)
    expect(wrapButton?.getAttribute('aria-pressed')).toBe('true')
    expect(container.querySelector('.shiki-code-wrapper')?.classList.contains('shiki-code-wrapped')).toBe(true)

    // Round-7: once streaming finishes in the active turn, >36-line block stays open (zero viewport jump)
    rerender(wrap(<Markdown uniqueId="msg-long" generating={false}>{`\`\`\`ts\n${longCode}\n\`\`\``}</Markdown>))
    expect(container.querySelector('.yachiyo-code-card')?.getAttribute('data-collapsed')).toBe('false')
    expect(container.querySelector<HTMLButtonElement>('[data-code-action="wrap"]')?.getAttribute('aria-pressed')).toBe(
      'true'
    )
    unmount()

    // Historical non-streaming >36-line code block still auto-collapses with 1-tap expand pill
    const historical = render(
      wrap(<Markdown uniqueId="msg-history-long" generating={false}>{`\`\`\`ts\n${longCode}\n\`\`\``}</Markdown>)
    )
    expect(historical.container.querySelector('.yachiyo-code-card')?.getAttribute('data-collapsed')).toBe('true')
    const expandAllBtn = historical.container.querySelector<HTMLButtonElement>('[data-code-action="expand-all"]')
    expect(expandAllBtn).not.toBeNull()
    if (expandAllBtn) fireEvent.click(expandAllBtn)
    expect(historical.container.querySelector('.yachiyo-code-card')?.getAttribute('data-collapsed')).toBe('false')
  })

  it('Round-7: keeps split chunk structure stable across streaming end, supports c++/c# languages, and renders single-line fenced blocks as BlockCode', () => {
    mocks.highlightSync.mockReturnValue(null)
    mocks.highlight.mockResolvedValue('<pre class="shiki"><code>highlighted</code></pre>')

    // Single-line fenced c++ block without trailing newline must render as BlockCode with full language badge
    const singleLine = render(wrap(<Markdown uniqueId="msg-cpp" generating={true}>{'```c++\nint main() {}'}</Markdown>))
    expect(singleLine.container.querySelector('.yachiyo-code-card')).not.toBeNull()
    expect(singleLine.container.querySelector('.yachiyo-code-lang')?.textContent).toBe('C++')
    singleLine.unmount()

    // Long multi-block message split while generating preserves BlockCode state when generating flips false
    const leadParagraph = 'Alpha '.repeat(80).trim()
    const streamedWithCode = `${leadParagraph}\n\n\`\`\`c#\nConsole.WriteLine("hi");\n\`\`\`\n\nTail paragraph streaming`
    const { container, rerender } = render(
      wrap(<Markdown uniqueId="msg-split" generating={true}>{streamedWithCode}</Markdown>)
    )
    expect(container.querySelector('.yachiyo-code-lang')?.textContent).toBe('C#')
    const wrapBtn = container.querySelector<HTMLButtonElement>('[data-code-action="wrap"]')
    expect(wrapBtn).not.toBeNull()
    if (wrapBtn) fireEvent.click(wrapBtn)
    expect(wrapBtn?.getAttribute('aria-pressed')).toBe('true')

    rerender(wrap(<Markdown uniqueId="msg-split" generating={false}>{`${streamedWithCode} done.`}</Markdown>))
    // Same BlockCode instance stayed mounted — wrap toggle was NOT lost to unmount/remount
    expect(container.querySelector<HTMLButtonElement>('[data-code-action="wrap"]')?.getAttribute('aria-pressed')).toBe(
      'true'
    )
  })

  it('adds async lazy attributes to markdown images and wraps tables in a horizontal scroll container', () => {
    const md = ['![diagram](https://example.com/a.png)', '', '| Col A | Col B |', '| --- | --- |', '| 1 | 2 |'].join(
      '\n'
    )
    const { container } = render(wrap(<Markdown generating={false}>{md}</Markdown>))
    const img = container.querySelector('img')
    expect(img?.getAttribute('decoding')).toBe('async')
    expect(img?.getAttribute('loading')).toBe('lazy')
    expect(container.querySelector('.yachiyo-md-table-scroll table')).not.toBeNull()
  })

  it('lazy-loads rehype-katex and katex CSS only when math delimiters are present (#504 ROI #2)', async () => {
    const markdownSource = fs.readFileSync(path.join(__dirname, 'Markdown.tsx'), 'utf8')
    expect(markdownSource).not.toMatch(/^import\s+rehypeKatex\s+from\s+['"]rehype-katex['"]/m)
    expect(markdownSource).not.toMatch(/^import\s+['"]katex\/dist\/katex\.min\.css['"]/m)
    expect(markdownSource).toContain("import('rehype-katex')")
    expect(markdownSource).toContain("import('katex/dist/katex.min.css')")

    // Plain prose without math delimiters renders immediately without KaTeX DOM
    const { container, rerender } = render(wrap(<Markdown generating={false}>{'Plain prose without formulas.'}</Markdown>))
    expect(container.textContent).toContain('Plain prose without formulas.')
    expect(container.querySelector('.katex')).toBeNull()

    // Display math triggers dynamic KaTeX import and marks .katex-display with tab-swipe block
    rerender(wrap(<Markdown generating={false}>{'$$\nE = mc^2\n$$'}</Markdown>))
    await waitFor(() => expect(container.querySelector('.katex-display')).not.toBeNull())
    expect(container.querySelector('.katex-display')?.getAttribute('data-yachiyo-tab-swipe')).toBe('block')
  })

  it('Round-6: rejects currency/env-var dollar strings in hasMathDelimiters and gates remarkMath on katexReady', () => {
    // Non-math currency & shell strings must never trigger KaTeX download
    expect(hasMathDelimiters('It costs $100 today.')).toBe(false)
    expect(hasMathDelimiters('Budget is between $10 and $20.')).toBe(false)
    expect(hasMathDelimiters('Range: $10-$20 per month')).toBe(false)
    expect(hasMathDelimiters('Check $PATH and $HOME variables')).toBe(false)
    expect(hasMathDelimiters('Use $PATH/$HOME for binaries')).toBe(false)
    expect(hasMathDelimiters('Total $5.99 + $3.01')).toBe(false)
    expect(hasMathDelimiters('Escaped \\$10 and \\$20')).toBe(false)
    expect(hasMathDelimiters('Paid US$10 for US$20 value')).toBe(false)

    // Genuine LaTeX expressions must still trigger KaTeX loading
    expect(hasMathDelimiters('Compute $x^2 + y^2 = z^2$.')).toBe(true)
    expect(hasMathDelimiters('设$x=1$且$y=2$')).toBe(true)
    expect(hasMathDelimiters('Inline $\\alpha + \\beta$ here')).toBe(true)
    expect(hasMathDelimiters('$$E = mc^2$$')).toBe(true)
    expect(hasMathDelimiters('\\(a+b\\)')).toBe(true)
    expect(hasMathDelimiters('\\[a+b\\]')).toBe(true)
    expect(hasMathDelimiters('\\begin{align}x&=1\\end{align}')).toBe(true)
    expect(hasMathDelimiters('Simple $n$ items')).toBe(true)

    const markdownSource = fs.readFileSync(path.join(__dirname, 'Markdown.tsx'), 'utf8')
    expect(markdownSource).toContain('const katexReady = containsMath && Boolean(katexPlugin)')
    expect(markdownSource).toContain('remarkPlugins={katexReady ? REMARK_PLUGINS_WITH_LATEX : REMARK_PLUGINS_PLAIN}')
  })

  it('keeps Block.css and shiki-code.css 100% Android 11 Chromium 83 safe, sticky-safe, and touch-safe', () => {
    const blockCss = fs.readFileSync(path.join(__dirname, '../static/Block.css'), 'utf8')
    const shikiCss = fs.readFileSync(path.join(__dirname, 'shiki-code.css'), 'utf8')
    const cssFiles = [
      ['Block.css', blockCss],
      ['shiki-code.css', shikiCss],
    ] as const

    // Code sticky header must not be killed by overflow-x: auto on .msg-content or overflow: hidden/clip on .yachiyo-code-card;
    // rounded corners are clipped via .yachiyo-code-header (top) and .yachiyo-code-body (bottom) for Chromium 83 parity.
    expect(blockCss).not.toMatch(/\.msg-block\s+\.msg-content\s*\{[^}]*overflow-x:\s*auto/s)
    expect(blockCss).not.toMatch(/overflow:\s*clip/)
    expect(shikiCss).not.toMatch(/overflow:\s*clip/)
    expect(shikiCss).toMatch(/\.yachiyo-code-card\s*\{[^}]*overflow:\s*visible;/s)
    expect(shikiCss).not.toMatch(/\.yachiyo-code-card\s*\{[^}]*overflow:\s*hidden;/s)
    expect(shikiCss).toMatch(/\.yachiyo-code-header\s*\{[^}]*border-radius:\s*14px 14px 0 0;/s)
    expect(shikiCss).toMatch(/\.yachiyo-code-body\s*\{[^}]*border-radius:\s*0 0 14px 14px;/s)
    expect(shikiCss).toMatch(/\.yachiyo-code-header-sticky\s*\{[^}]*top:\s*var\(--yachiyo-message-header-clearance/s)
    expect(shikiCss).toContain('var(--yachiyo-code-surface, var(--chatbox-background-primary))')
    expect(shikiCss).toMatch(/\.yachiyo-code-actions\s*>\s*\*\s*\+\s*\*\s*\{[^}]*margin-left:\s*10px;/s)
    expect(shikiCss).toMatch(/\.yachiyo-code-btn\s*\{[^}]*height:\s*36px;[^}]*min-width:\s*36px;/s)
    expect(shikiCss).toContain('.yachiyo-code-btn::after')
    expect(blockCss).toMatch(/\.yachiyo-thinking-header\s*\{[^}]*min-height:\s*44px;/s)
    expect(blockCss).toMatch(/\.yachiyo-tool-header\s*\{[^}]*min-height:\s*44px;/s)
    expect(blockCss).toContain('.yachiyo-inline-icon-btn::after')

    for (const [label, styles] of cssFiles) {
      expect(styles, label).not.toMatch(/:(?:is|where)\(/)
      expect(styles, label).not.toMatch(/(?:^|[;\s])inset\s*:/m)
      expect(styles, label).not.toMatch(/:not\([^)]*,[^)]*\)/)
      expect(styles, label).not.toContain('corner-shape:')
      expect(styles, label).not.toMatch(/\b(?:padding|margin)-(?:inline|block)(?:-(?:start|end))?\s*:/)

      const stripped = styles.replace(/\/\*[\s\S]*?\*\//g, '')
      for (const blockMatch of stripped.matchAll(/\{([^{}]+)\}/g)) {
        const block = blockMatch[1]
        // Chromium 83 does not support flexbox gap (only grid gap).
        if (/display:\s*(?:inline-)?flex\b/.test(block)) {
          expect(block, `${label}: flex block must not use Chromium 84+ gap`).not.toMatch(/(?:^|;)\s*gap\s*:/)
        }
        const declarations = block
          .split(';')
          .map((item) => item.trim())
          .filter(Boolean)
        for (let index = 0; index < declarations.length; index += 1) {
          const decl = declarations[index]
          if (!decl.includes('color-mix(')) continue
          const prop = decl.split(':')[0]?.trim()
          const prev = declarations[index - 1]
          expect(
            Boolean(prev && prev.split(':')[0]?.trim() === prop && !prev.includes('color-mix(')),
            `${label}: ${decl} must have an immediate plain Chromium 83 fallback`
          ).toBe(true)
        }
      }
    }
  })
})

describe('MessageMermaid error recovery & orphan DOM cleanup', () => {
  it('renders raw code fallback and removes mermaid error node when render rejects', async () => {
    mocks.mermaidRender.mockImplementationOnce(async (id: string) => {
      const orphan = document.createElement('div')
      orphan.id = `d${id}`
      document.body.appendChild(orphan)
      throw new Error('Syntax error in text')
    })

    const { container } = render(
      wrap(<MessageMermaid source="graph TD; broken -->" theme="light" generating={false} />)
    )

    await waitFor(() => expect(container.querySelector('pre code')?.textContent).toBe('graph TD; broken -->'))
    expect(document.querySelector('[id^="dmermaidtmp"]')).toBeNull()
  })
})

describe('DownloadsCenter conditional polling & byte formatting', () => {
  it('does not start a 1.2s polling loop when there are no active downloads and formats fractional bytes safely', async () => {
    vi.useFakeTimers()
    mocks.downloadsList.mockResolvedValue({
      tasks: [
        {
          id: 'done-1',
          kind: 'resource',
          title: 'Tiny Asset',
          status: 'completed',
          bytesDownloaded: 0.5,
          totalBytes: 0,
          speedBytesPerSec: 0,
          progress: 100,
          updatedAt: 1,
        },
      ],
    })

    const { container, unmount } = render(wrap(<DownloadsCenter />))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(mocks.downloadsList).toHaveBeenCalledTimes(1)
    expect(container.textContent).not.toContain('undefined')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000)
    })
    // No active tasks -> zero background polls fired
    expect(mocks.downloadsList).toHaveBeenCalledTimes(1)
    unmount()
  })

  it('polls every 1.2s while a task is actively downloading and stops cleanly on unmount', async () => {
    vi.useFakeTimers()
    mocks.downloadsList.mockResolvedValue({
      tasks: [
        {
          id: 'active-1',
          kind: 'model',
          title: 'Qwen Model',
          status: 'downloading',
          bytesDownloaded: 1024,
          totalBytes: 4096,
          speedBytesPerSec: 512,
          progress: 25,
          updatedAt: 1,
        },
      ],
    })

    const { unmount } = render(wrap(<DownloadsCenter />))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(mocks.downloadsList).toHaveBeenCalledTimes(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500)
    })
    expect(mocks.downloadsList.mock.calls.length).toBeGreaterThanOrEqual(3)

    const countBeforeUnmount = mocks.downloadsList.mock.calls.length
    unmount()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3600)
    })
    expect(mocks.downloadsList).toHaveBeenCalledTimes(countBeforeUnmount)
  })

  it('coalesces a pending refresh when a native completion event arrives while refresh is in-flight (#339 P2)', async () => {
    let progressListener: ((event: { status: string }) => void) | undefined
    mocks.subscribeModelProgress.mockImplementation((listener: (event: { status: string }) => void) => {
      progressListener = listener
      return Promise.resolve({ remove: vi.fn().mockResolvedValue(undefined) })
    })

    let resolveFirstList!: (value: { tasks: unknown[] }) => void
    mocks.downloadsList
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstList = resolve
          }),
      )
      .mockResolvedValueOnce({
        tasks: [
          {
            id: 'done-coalesced',
            kind: 'model',
            title: 'Gemma 4 E4B',
            status: 'completed',
            bytesDownloaded: 3_600_000_000,
            bytesTotal: 3_600_000_000,
            bytesPerSecond: 0,
            updatedAt: 2,
          },
        ],
      })

    const { container, unmount } = render(wrap(<DownloadsCenter />))
    await waitFor(() => expect(progressListener).toBeDefined())
    expect(mocks.downloadsList).toHaveBeenCalledTimes(1)

    // Trigger terminal progress event while the initial list() call is still in flight.
    act(() => {
      progressListener?.({ status: 'completed' })
    })
    // Still only 1 in-flight request before the first finishes.
    expect(mocks.downloadsList).toHaveBeenCalledTimes(1)

    // Resolve the first in-flight refresh -> pendingRefresh coalesces and triggers one follow-up fetch.
    await act(async () => {
      resolveFirstList({ tasks: [] })
      await Promise.resolve()
    })

    await waitFor(() => expect(mocks.downloadsList).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(container.textContent).toContain('Gemma 4 E4B'))
    unmount()
  })
})
