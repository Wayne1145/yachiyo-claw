/** @vitest-environment jsdom */

import { MantineProvider } from '@mantine/core'
import type { Message, MessageReasoningPart, MessageToolCallPart } from '@shared/types'
import { cleanup, fireEvent, render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  language: 'zh-Hans',
  copyToClipboard: vi.fn(),
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      if (key === 'Thought for {{time}}' && params?.time) return `Thought for ${String(params.time)}`
      if (key === '{{count}} results' && params?.count !== undefined) return `${String(params.count)} results`
      return key
    },
    i18n: { language: mocks.language },
  }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}))

vi.mock('@/packages/navigator', () => ({
  copyToClipboard: mocks.copyToClipboard,
  getOS: () => 'unknown',
}))

vi.mock('@/packages/tools', () => ({
  getToolName: (name: string) => (name === 'web_search' ? 'Web Search' : name),
}))

vi.mock('@/features/toolset-registry', () => ({
  getRegisteredToolDisplay: () => undefined,
}))

import {
  extractToolArgsPreview,
  formatStepDuration,
  ReasoningContentUI,
  ToolCallPartUI,
  WebSearchGroupUI,
} from './ChatMessageParts'

function wrap(children: ReactNode) {
  return <MantineProvider>{children}</MantineProvider>
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.language = 'zh-Hans'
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
})

afterEach(() => {
  cleanup()
})

describe('ChatMessageParts — Thinking Timeline & Tool-Call Step Cards', () => {
  it('extracts concise single-line tool argument previews without dumping raw JSON', () => {
    expect(extractToolArgsPreview({ path: 'src/renderer/App.tsx', line: 12 })).toBe('src/renderer/App.tsx')
    expect(extractToolArgsPreview({ command: 'pnpm   test\n--run' })).toBe('pnpm test --run')
    expect(extractToolArgsPreview({ limit: 10, recursive: true })).toBe('limit: 10 · recursive: true')
    expect(extractToolArgsPreview(undefined)).toBe('')
  })

  it('formats thinking & tool step durations cleanly', () => {
    expect(formatStepDuration(0)).toBe('')
    expect(formatStepDuration(420)).toBe('0.4s')
    expect(formatStepDuration(3450)).toBe('3.5s')
    expect(formatStepDuration(75_000)).toBe('1m 15s')
  })

  it('renders Thinking Timeline card with pulsing dot while thinking, Thought for Xs via i18n when complete, and zero spinners', () => {
    const reasoningPart: MessageReasoningPart = {
      type: 'reasoning',
      text: 'Analyzing architecture constraints first.',
      startTime: Date.now() - 2500,
    }
    const thinkingMsg: Message = {
      id: 'm-think',
      role: 'assistant',
      generating: true,
      isStreamingMode: true,
      contentParts: [reasoningPart],
    }
    const onCopy = vi.fn(() => vi.fn())

    const { container, rerender } = render(
      wrap(<ReasoningContentUI message={thinkingMsg} part={reasoningPart} onCopyReasoningContent={onCopy} />)
    )

    expect(container.querySelector('.yachiyo-thinking-dot')).not.toBeNull()
    expect(container.querySelectorAll('.animate-spin')).toHaveLength(0)
    expect(container.querySelectorAll('.mantine-Loader-root')).toHaveLength(0)

    const donePart: MessageReasoningPart = {
      ...reasoningPart,
      duration: 4200,
    }
    const doneMsg: Message = {
      ...thinkingMsg,
      generating: false,
      contentParts: [donePart, { type: 'text', text: 'Done!' }],
    }

    rerender(wrap(<ReasoningContentUI message={doneMsg} part={donePart} onCopyReasoningContent={onCopy} />))
    expect(container.querySelector('.yachiyo-thinking-dot')).toBeNull()
    expect(container.textContent).toContain('Thought for 4.2s')

    // Smooth expand/collapse on header click + 44px touch-target inline copy button
    const header = container.querySelector<HTMLElement>('.yachiyo-thinking-header')
    expect(header?.getAttribute('aria-expanded')).toBe('false')
    if (header) fireEvent.click(header)
    expect(header?.getAttribute('aria-expanded')).toBe('true')
    expect(container.textContent).toContain('Analyzing architecture constraints first.')
    expect(container.querySelector('.yachiyo-inline-icon-btn')).not.toBeNull()
  })

  it('renders ToolCallPartUI with single spinner while running, key-value panel on expand, and auto-expand on error', () => {
    const runningPart: MessageToolCallPart = {
      type: 'tool-call',
      state: 'call',
      toolCallId: 'tc-1',
      toolName: 'read_file',
      args: { path: 'src/App.tsx', startLine: 1 },
    }

    const { container, rerender } = render(wrap(<ToolCallPartUI part={runningPart} />))
    expect(container.querySelectorAll('.animate-spin')).toHaveLength(1)
    expect(container.textContent).toContain('src/App.tsx')

    const completedPart: MessageToolCallPart = {
      ...runningPart,
      state: 'result',
      result: { status: 'ok', lines: 120 },
    }
    rerender(wrap(<ToolCallPartUI part={completedPart} />))
    expect(container.querySelectorAll('.animate-spin')).toHaveLength(0)

    const headerBtn = container.querySelector<HTMLButtonElement>('.yachiyo-tool-header')
    expect(headerBtn?.getAttribute('aria-expanded')).toBe('false')
    if (headerBtn) fireEvent.click(headerBtn)
    expect(headerBtn?.getAttribute('aria-expanded')).toBe('true')
    // Flat args & result render in clean structured key-value grid instead of raw unstyled JSON
    expect(container.querySelectorAll('.yachiyo-tool-kv-grid').length).toBeGreaterThanOrEqual(2)

    const errorPart: MessageToolCallPart = {
      type: 'tool-call',
      state: 'error',
      toolCallId: 'tc-2',
      toolName: 'terminal',
      args: { command: 'exit 1' },
      result: { error: 'Process exited with code 1' },
    }
    rerender(wrap(<ToolCallPartUI part={errorPart} />))
    expect(container.textContent).toContain('Process exited with code 1')
  })

  it('renders WebSearchGroupUI with query preview, single spinner while loading, and clean source cards', () => {
    const loadingSearch: MessageToolCallPart[] = [
      {
        type: 'tool-call',
        state: 'call',
        toolCallId: 'ws-1',
        toolName: 'web_search',
        args: { query: 'Chromium 83 CSS compatibility' },
      },
    ]

    const { container, rerender } = render(wrap(<WebSearchGroupUI parts={loadingSearch} />))
    expect(container.querySelectorAll('.animate-spin')).toHaveLength(1)
    expect(container.textContent).toContain('Chromium 83 CSS compatibility')

    const finishedSearch: MessageToolCallPart[] = [
      {
        ...loadingSearch[0],
        state: 'result',
        result: {
          searchResults: [
            { title: 'MDN Web Docs', link: 'https://developer.mozilla.org/en-US/', snippet: 'Reference docs' },
          ],
        },
      },
    ]
    rerender(wrap(<WebSearchGroupUI parts={finishedSearch} />))
    expect(container.querySelectorAll('.animate-spin')).toHaveLength(0)
    expect(container.textContent).toContain('1 results')
  })

  it('hides completed or running agent_complete / agent_blocked control cards instead of leaking developer JSON', () => {
    const completePart: MessageToolCallPart = {
      type: 'tool-call',
      state: 'result',
      toolCallId: 'tc-complete',
      toolName: 'agent_complete',
      args: { summary: 'Ubuntu 24.04 is healthy.', evidence: ['uname -a'] },
      result: { ok: true, code: 'agent_completed', summary: 'Ubuntu 24.04 is healthy.', evidence: ['uname -a'] },
    }
    const { container, rerender, getByTestId } = render(
      wrap(
        <div data-testid="terminal-slot">
          <ToolCallPartUI part={completePart} />
        </div>
      )
    )
    expect(container.querySelector('.yachiyo-tool-card')).toBeNull()
    expect(getByTestId('terminal-slot').textContent).toBe('')

    // Legacy message fallback when no sibling reply text exists renders formatted Markdown (not raw ** / - plain text or JSON card).
    const blockedPart: MessageToolCallPart = {
      type: 'tool-call',
      state: 'result',
      toolCallId: 'tc-blocked',
      toolName: 'agent_blocked',
      args: {
        summary: 'Ubuntu 24.04 is missing.',
        evidence: ['ubuntu-runtime_status: not_installed'],
        user_action: 'Install the Ubuntu plugin first.',
      },
      result: {
        ok: false,
        code: 'ubuntu_missing',
        summary: 'Ubuntu 24.04 is missing.',
        evidence: ['ubuntu-runtime_status: not_installed'],
        nextHint: 'Install the Ubuntu plugin first.',
      },
    }
    rerender(
      wrap(
        <div data-testid="terminal-slot">
          <ToolCallPartUI part={blockedPart} hasVisibleReplyText={false} />
        </div>
      )
    )
    expect(container.querySelector('.yachiyo-tool-card')).toBeNull()
    const slot = getByTestId('terminal-slot')
    expect(slot.textContent).toContain('Ubuntu 24.04 is missing.')
    expect(slot.textContent).toContain('Install the Ubuntu plugin first.')
    expect(slot.textContent).not.toContain('**Action needed**')
    expect(slot.querySelector('strong')?.textContent).toBe('Action needed')
    expect(slot.querySelector('li')?.textContent).toContain('ubuntu-runtime_status: not_installed')
    expect(slot.textContent).not.toContain('ubuntu_missing')

    // Pending control tool call also never flashes a raw developer card.
    rerender(
      wrap(
        <div data-testid="terminal-slot">
          <ToolCallPartUI part={{ ...completePart, toolName: 'agent_blocked', state: 'call' }} />
        </div>
      )
    )
    expect(container.querySelector('.yachiyo-tool-card')).toBeNull()
    expect(getByTestId('terminal-slot').textContent).toBe('')

    // Tool-call error state remains visible for debugging.
    rerender(
      wrap(
        <div data-testid="terminal-slot">
          <ToolCallPartUI
            part={{
              ...completePart,
              state: 'error',
              result: { error: 'Invalid arguments for agent_complete' },
            }}
          />
        </div>
      )
    )
    expect(container.querySelector('.yachiyo-tool-card')).not.toBeNull()
    expect(getByTestId('terminal-slot').textContent).toContain('Invalid arguments for agent_complete')
  })

  it('Round-7: lazy-mounts collapsed tool & reasoning panels and truncates long parse_link content', () => {
    const collapsedPart: MessageToolCallPart = {
      type: 'tool-call',
      state: 'result',
      toolCallId: 'tc-lazy',
      toolName: 'read_file',
      args: { path: 'src/index.ts' },
      result: { hugePayload: 'HIDDEN_UNTIL_EXPANDED' },
    }
    const { container } = render(wrap(<ToolCallPartUI part={collapsedPart} />))
    // Collapsed panel body must not mount DOM or run JSON serialization eagerly
    expect(container.querySelector('.yachiyo-tool-panel')).toBeNull()
    expect(container.textContent).not.toContain('HIDDEN_UNTIL_EXPANDED')

    const headerBtn = container.querySelector<HTMLButtonElement>('.yachiyo-tool-header')
    if (headerBtn) fireEvent.click(headerBtn)
    expect(container.querySelector('.yachiyo-tool-panel')).not.toBeNull()
    expect(container.textContent).toContain('HIDDEN_UNTIL_EXPANDED')

    const longLinkContent = 'L'.repeat(4000)
    const parseLinkPart: MessageToolCallPart = {
      type: 'tool-call',
      state: 'result',
      toolCallId: 'tc-link',
      toolName: 'parse_link',
      args: { url: 'https://example.com/article' },
      result: { title: 'Long Article', url: 'https://example.com/article', content: longLinkContent },
    }
    const linkView = render(wrap(<ToolCallPartUI part={parseLinkPart} />))
    expect(linkView.container.querySelector('.yachiyo-tool-panel')).toBeNull()
    const linkHeader = linkView.container.querySelector<HTMLButtonElement>('.yachiyo-tool-header')
    if (linkHeader) fireEvent.click(linkHeader)
    const pre = linkView.container.querySelector('.yachiyo-tool-pre')
    expect(pre?.textContent?.length).toBeLessThan(3400)
    const moreBtn = linkView.container.querySelector<HTMLButtonElement>('.yachiyo-tool-more-btn')
    expect(moreBtn).not.toBeNull()
    if (moreBtn) fireEvent.click(moreBtn)
    expect(linkView.container.querySelector('.yachiyo-tool-pre')?.textContent?.length).toBe(4000)
  })
})
