/** @vitest-environment jsdom */

import { MantineProvider } from '@mantine/core'
import type { Message } from '@shared/types'
import { cleanup, render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  language: 'zh-Hans',
  toolCallCalls: [] as Array<{ part: unknown; hasVisibleReplyText?: boolean }>,
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key,
    i18n: { language: mocks.language },
  }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}))

vi.mock('@ebay/nice-modal-react', () => ({
  default: { show: vi.fn() },
}))

vi.mock('@/analytics/jk', () => ({
  trackJkClickEvent: vi.fn(),
}))

vi.mock('@/components/yachiyo/AndroidAppShellContext', () => ({
  useInAndroidAppShell: () => true,
}))

vi.mock('@/components/yachiyo/ProjectPreviewCard', () => ({
  MessageProjectCards: () => null,
}))

vi.mock('@/hooks/useScreenChange', () => ({
  useIsSmallScreen: () => true,
}))

vi.mock('@/modals/Settings', () => ({
  navigateToSettings: vi.fn(),
}))

vi.mock('@/packages/navigator', () => ({
  copyToClipboard: vi.fn(),
}))

vi.mock('@/platform', () => ({
  default: { type: 'mobile' },
}))

vi.mock('@/stores/chatStore', () => ({
  getSession: vi.fn().mockResolvedValue(null),
}))

vi.mock('@/stores/settingsStore', () => ({
  useLanguage: () => mocks.language,
  useSettingsStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      userAvatarKey: undefined,
      showMessageTimestamp: false,
      showModelName: false,
      showWordCount: false,
      showTokenUsed: false,
      showFirstTokenLatency: false,
      enableMarkdownRendering: true,
      enableLaTeXRendering: false,
      enableMermaidRendering: false,
      showAvatar: false,
      messageLayout: 'left',
    }),
}))

vi.mock('@/stores/uiStore', () => ({
  useUIStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      quote: '',
      setQuote: vi.fn(),
    }),
}))

vi.mock('@/stores/sessionActions', () => ({
  generateMore: vi.fn(),
  modifyMessage: vi.fn(),
  regenerateInNewFork: vi.fn(),
  removeMessage: vi.fn(),
}))

vi.mock('@/stores/toastActions', () => ({
  add: vi.fn(),
}))

vi.mock('@/components/Markdown', () => ({
  default: ({ children }: { children: string }) => <div data-testid="markdown-rendered">{children}</div>,
}))

vi.mock('./ChatMessageParts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ChatMessageParts')>()
  const ActualToolCallPartUI = actual.ToolCallPartUI
  return {
    ...actual,
    ToolCallPartUI: (props: Parameters<typeof actual.ToolCallPartUI>[0]) => {
      mocks.toolCallCalls.push({ part: props.part, hasVisibleReplyText: props.hasVisibleReplyText })
      return <ActualToolCallPartUI {...props} />
    },
  }
})

import MessageComponent from './Message'

function wrap(children: ReactNode) {
  return <MantineProvider>{children}</MantineProvider>
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.language = 'zh-Hans'
  mocks.toolCallCalls = []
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

describe('Message — agent_complete / agent_blocked rendering & finalizing cue', () => {
  it('shows pulsing finalizing cue while agent_complete streams without post-work prose (eliminating blank frozen bubble)', () => {
    const msg: Message = {
      id: 'm-streaming-terminal',
      role: 'assistant',
      generating: true,
      contentParts: [
        {
          type: 'tool-call',
          state: 'result',
          toolCallId: 'tc-bash',
          toolName: 'sandbox_bash',
          args: { command: 'uname -a' },
          result: { stdout: 'Linux 6.8' },
        },
        {
          type: 'tool-call',
          state: 'call',
          toolCallId: 'tc-done',
          toolName: 'agent_complete',
          args: {},
        },
      ],
    }

    const { container } = render(
      wrap(<MessageComponent sessionId="s-1" sessionType="chat" msg={msg} buttonGroup="copy-only" readOnly />)
    )

    const cue = container.querySelector('.yachiyo-terminal-finalizing')
    expect(cue).not.toBeNull()
    expect(cue?.textContent).toContain('整理回复中…')
    expect(cue?.querySelector('.yachiyo-thinking-dot')).not.toBeNull()
  })

  it('forwards hasVisibleReplyText=false on legacy saved agent_complete-only messages so fallback Markdown renders visibly', () => {
    const legacyMsg: Message = {
      id: 'm-legacy',
      role: 'assistant',
      generating: false,
      contentParts: [
        {
          type: 'tool-call',
          state: 'result',
          toolCallId: 'tc-bash',
          toolName: 'sandbox_bash',
          args: { command: 'lsb_release -a' },
          result: { stdout: 'Ubuntu 24.04' },
        },
        {
          type: 'tool-call',
          state: 'result',
          toolCallId: 'tc-complete',
          toolName: 'agent_complete',
          args: { summary: 'Ubuntu 24.04 is installed.', evidence: ['lsb_release -a'] },
          result: { ok: true, code: 'agent_completed', summary: 'Ubuntu 24.04 is installed.', evidence: ['lsb_release -a'] },
        },
      ],
    }

    const { container, getByTestId } = render(
      wrap(<MessageComponent sessionId="s-1" sessionType="chat" msg={legacyMsg} buttonGroup="copy-only" readOnly />)
    )

    expect(container.querySelector('.yachiyo-terminal-finalizing')).toBeNull()
    const terminalCall = mocks.toolCallCalls.find(
      (entry) => (entry.part as { toolCallId?: string }).toolCallId === 'tc-complete'
    )
    expect(terminalCall?.hasVisibleReplyText).toBe(false)
    expect(getByTestId('markdown-rendered').textContent).toContain('Ubuntu 24.04 is installed.')
  })

  it('forwards hasVisibleReplyText=true when visible post-work prose exists so agent_complete stays hidden without duplication', () => {
    const materializedMsg: Message = {
      id: 'm-materialized',
      role: 'assistant',
      generating: false,
      contentParts: [
        {
          type: 'tool-call',
          state: 'result',
          toolCallId: 'tc-bash',
          toolName: 'sandbox_bash',
          args: { command: 'lsb_release -a' },
          result: { stdout: 'Ubuntu 24.04' },
        },
        {
          type: 'text',
          text: 'Ubuntu 24.04 环境检查完成，一切正常。',
        },
        {
          type: 'tool-call',
          state: 'result',
          toolCallId: 'tc-complete',
          toolName: 'agent_complete',
          args: { summary: 'Ubuntu checked', evidence: ['lsb_release -a'] },
          result: { ok: true, code: 'agent_completed', summary: 'Ubuntu checked', evidence: ['lsb_release -a'] },
        },
      ],
    }

    const { getAllByTestId } = render(
      wrap(<MessageComponent sessionId="s-1" sessionType="chat" msg={materializedMsg} buttonGroup="copy-only" readOnly />)
    )

    const terminalCall = mocks.toolCallCalls.find(
      (entry) => (entry.part as { toolCallId?: string }).toolCallId === 'tc-complete'
    )
    expect(terminalCall?.hasVisibleReplyText).toBe(true)
    expect(getAllByTestId('markdown-rendered')).toHaveLength(1)
  })
})
