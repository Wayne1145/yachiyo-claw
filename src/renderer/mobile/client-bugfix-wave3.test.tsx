/** @vitest-environment jsdom */

import { MantineProvider } from '@mantine/core'
import { createTheme, ThemeProvider } from '@mui/material/styles'
import type { Message as ChatMessage, MessageContentParts } from '@shared/types'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  translate: (key: string) => key,
  platformType: 'mobile' as 'mobile' | 'web' | 'desktop',
  getPermissionStatus: vi.fn(),
  openPermissionSettings: vi.fn(),
  getNativeFeatureHealth: vi.fn(),
  externalWorkspaceStatus: vi.fn(),
  exportWorkspaceZip: vi.fn(),
  syncExternalWorkspace: vi.fn(),
  pickExternalWorkspace: vi.fn(),
  toastError: vi.fn(),
  modifyMessage: vi.fn(),
  regenerateInNewFork: vi.fn(),
  removeMessage: vi.fn(),
  generateMore: vi.fn(),
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mocks.translate, i18n: { language: 'en', resolvedLanguage: 'en' } }),
  Trans: ({ i18nKey }: { i18nKey: string }) => i18nKey,
  initReactI18next: { type: '3rdParty', init: () => {} },
}))

vi.mock('@ebay/nice-modal-react', () => ({
  default: { show: vi.fn() },
}))

vi.mock('@/platform', () => ({
  default: {
    get type() {
      return mocks.platformType
    },
    getConfig: async () => ({}),
    externalWorkspaceStatus: (...args: unknown[]) => mocks.externalWorkspaceStatus(...args),
    exportWorkspaceZip: (...args: unknown[]) => mocks.exportWorkspaceZip(...args),
    syncExternalWorkspace: (...args: unknown[]) => mocks.syncExternalWorkspace(...args),
    pickExternalWorkspace: (...args: unknown[]) => mocks.pickExternalWorkspace(...args),
    exporter: { exportImageFile: vi.fn(), exportByUrl: vi.fn() },
  },
}))

vi.mock('@/platform/native/yachiyo_device_access', () => ({
  yachiyoDeviceAccessNative: {
    getPermissionStatus: (...args: unknown[]) => mocks.getPermissionStatus(...args),
    openPermissionSettings: (...args: unknown[]) => mocks.openPermissionSettings(...args),
  },
}))

vi.mock('@/features/native-health', () => ({
  getNativeFeatureHealth: () => mocks.getNativeFeatureHealth(),
}))

vi.mock('@/components/common/AdaptiveModal', () => ({
  useMobileSheetDepth: vi.fn(),
  setMobileSheetDepthProgress: vi.fn(),
  AdaptiveModal: Object.assign(
    ({ opened, title, children }: { opened: boolean; title?: ReactNode; children: ReactNode }) =>
      opened ? (
        <section role="dialog" aria-label={typeof title === 'string' ? title : 'dialog'}>
          {children}
        </section>
      ) : null,
    {
      Actions: ({ children }: { children: ReactNode }) => <div>{children}</div>,
      CloseButton: ({ children, onClick }: { children?: ReactNode; onClick?: () => void }) => (
        <button type="button" onClick={onClick}>
          {children || 'Cancel'}
        </button>
      ),
    }
  ),
}))

vi.mock('@/components/yachiyo/AdaptiveActionCluster', () => ({
  AdaptiveActionCluster: ({
    actions,
  }: {
    actions: Array<{ id: string; renderControl: (opts: { presentation: 'labelled' }) => ReactNode }>
  }) => (
    <div>
      {actions.map((action) => (
        <span key={action.id}>{action.renderControl({ presentation: 'labelled' })}</span>
      ))}
    </div>
  ),
}))

vi.mock('@/stores/sessionActions', () => ({
  modifyMessage: mocks.modifyMessage,
  regenerateInNewFork: mocks.regenerateInNewFork,
  removeMessage: mocks.removeMessage,
  generateMore: mocks.generateMore,
}))

vi.mock('@/stores/chatStore', () => ({
  getSession: vi.fn(async () => null),
  updateSessionWithMessages: vi.fn(async () => null),
}))

vi.mock('@/stores/settingsStore', () => ({
  useSettingsStore: (selector: (state: Record<string, unknown>) => unknown) =>
    selector({
      userAvatarKey: undefined,
      showMessageTimestamp: false,
      showModelName: false,
      showWordCount: false,
      showTokenUsed: false,
      showFirstTokenLatency: false,
      enableMarkdownRendering: false,
      enableLaTeXRendering: false,
      enableMermaidRendering: false,
      showAvatar: true,
      messageLayout: 'left',
      mcp: { servers: [] },
      setSettings: vi.fn(),
    }),
  useLanguage: () => 'en',
  useMcpSettings: () => ({ servers: [] }),
}))

vi.mock('@/stores/uiStore', () => ({
  useUIStore: (selector: (state: { setQuote: () => void }) => unknown) => selector({ setQuote: vi.fn() }),
}))

vi.mock('@/stores/toastActions', () => ({
  add: vi.fn(),
}))

vi.mock('@/packages/toast', () => ({
  toastError: mocks.toastError,
}))

vi.mock('@/hooks/useScreenChange', () => ({
  useIsSmallScreen: () => true,
}))

vi.mock('@/components/yachiyo/AndroidAppShellContext', () => ({
  useInAndroidAppShell: () => true,
}))

vi.mock('@/components/yachiyo/ProjectPreviewCard', () => ({
  MessageProjectCards: () => null,
}))

vi.mock('@/modals/Settings', () => ({
  navigateToSettings: vi.fn(),
}))

vi.mock('@/packages/navigator', () => ({
  copyToClipboard: vi.fn(),
}))

vi.mock('@/analytics/jk', () => ({
  trackJkClickEvent: vi.fn(),
}))

vi.mock('@/hooks/useBlob', () => ({
  useFetchBlob: () => vi.fn(async () => null),
}))

vi.mock('@/packages/model-setting-utils', () => ({
  getModelDisplayName: async () => 'mock-model',
}))

vi.mock('@/utils/track', () => ({
  trackEvent: vi.fn(),
}))

import Message from '@/components/chat/Message'
import MessageStatuses from '@/components/chat/MessageLoading'
import { FileMiniCard } from '@/components/InputBox/Attachments'
import { AndroidPermissionWizard } from '@/components/yachiyo/AndroidPermissionWizard'
import { AndroidWorkspaceDeliveryPanel } from '@/components/yachiyo/AndroidWorkspaceDeliveryPanel'
import {
  DEFAULT_CHARACTER,
  deleteCharacterProfile,
  getSessionCharacter,
  listCharacterProfiles,
  saveCharacterProfile,
} from '@/mobile/character-profiles'
import { finalizePendingToolCalls, sanitizeArchivedMessages } from '@/stores/session/utils'

const muiTheme = createTheme()

function wrap(children: ReactNode) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return (
    <QueryClientProvider client={queryClient}>
      <MantineProvider>
        <ThemeProvider theme={muiTheme}>{children}</ThemeProvider>
      </MantineProvider>
    </QueryClientProvider>
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  sessionStorage.clear()
  mocks.platformType = 'mobile'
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
  vi.useRealTimers()
})

describe('Wave-3 double-spinner elimination in chat & attachments', () => {
  it('MessageStatuses collapses simultaneous sending_file + loading_webpage into a single spinner without bg-blue-100', () => {
    const { container } = render(
      wrap(
        <MessageStatuses
          statuses={[
            { type: 'sending_file', mode: 'local' },
            { type: 'loading_webpage', mode: 'local' },
          ]}
        />
      )
    )
    expect(container.querySelectorAll('.animate-spin')).toHaveLength(1)
    expect(container.textContent).toContain('Reading file...')
    expect(container.textContent).toContain('Loading webpage...')
    expect(container.innerHTML).not.toContain('bg-blue-100')
  })

  it('Message renders zero avatar Mantine Loader and at most one indicator across generating phases', () => {
    const emptyGenerating: ChatMessage = {
      id: 'm-1',
      role: 'assistant',
      generating: true,
      contentParts: [],
    }
    const { container, rerender } = render(
      wrap(<Message sessionId="s1" sessionType="chat" msg={emptyGenerating} />)
    )
    // No 32px Mantine Loader overlaid on avatar; only inline typing dots (<svg viewBox="0 0 52 24">)
    expect(container.querySelectorAll('.mantine-Loader-root')).toHaveLength(0)
    expect(container.querySelectorAll('svg[viewBox="0 0 52 24"]')).toHaveLength(1)

    // With active status (sending_file) + empty contentParts: show ONLY MessageStatuses spinner, NOT typing dots
    rerender(
      wrap(
        <Message
          sessionId="s1"
          sessionType="chat"
          msg={{ ...emptyGenerating, status: [{ type: 'sending_file', mode: 'local' }] }}
        />
      )
    )
    expect(container.querySelectorAll('.mantine-Loader-root')).toHaveLength(0)
    expect(container.querySelectorAll('.animate-spin')).toHaveLength(1)
    expect(container.querySelectorAll('svg[viewBox="0 0 52 24"]')).toHaveLength(0)

    // With active tool call: ONLY tool-call spinner, no typing dots, no avatar ring
    rerender(
      wrap(
        <Message
          sessionId="s1"
          sessionType="chat"
          msg={{
            ...emptyGenerating,
            contentParts: [
              {
                type: 'tool-call',
                state: 'call',
                toolCallId: 'tc-1',
                toolName: 'web_search',
                args: { query: 'test' },
              },
            ],
          }}
        />
      )
    )
    expect(container.querySelectorAll('.mantine-Loader-root')).toHaveLength(0)
    expect(container.querySelectorAll('.animate-spin')).toHaveLength(1)
    expect(container.querySelectorAll('svg[viewBox="0 0 52 24"]')).toHaveLength(0)

    // After tool call finishes while still generating final answer (0 text yet): typing dots appear cleanly
    rerender(
      wrap(
        <Message
          sessionId="s1"
          sessionType="chat"
          msg={{
            ...emptyGenerating,
            contentParts: [
              {
                type: 'tool-call',
                state: 'result',
                toolCallId: 'tc-1',
                toolName: 'web_search',
                args: { query: 'test' },
                result: { searchResults: [] },
              },
            ],
          }}
        />
      )
    )
    expect(container.querySelectorAll('.animate-spin')).toHaveLength(0)
    expect(container.querySelectorAll('svg[viewBox="0 0 52 24"]')).toHaveLength(1)
  })

  it('FileMiniCard renders at most one spinner and avoids hardcoded white/black/blue-100 light-only classes', () => {
    const { container } = render(
      wrap(
        <FileMiniCard
          name="notes.pdf"
          fileType="application/pdf"
          status="processing"
          statusText="Indexing..."
          progressValue={45}
          isTakingLong={true}
          onDelete={vi.fn()}
        />
      )
    )
    expect(container.querySelectorAll('.animate-spin')).toHaveLength(1)
    expect(container.innerHTML).not.toContain('bg-white shadow-sm')
    expect(container.innerHTML).not.toContain('text-black')
    expect(container.innerHTML).not.toContain('bg-blue-100')
    expect(container.innerHTML).toContain('bg-chatbox-background-tertiary')
  })

  it('Message user-bubble OCR text uses inherited text-current instead of hardcoded white ink', () => {
    const userWithOcr: ChatMessage = {
      id: 'u-ocr',
      role: 'user',
      contentParts: [
        {
          type: 'image',
          storageKey: 'img-1',
          ocrResult: 'Invoice #42 total 120.00',
        },
      ],
    }
    const { container } = render(
      wrap(<Message sessionId="s1" sessionType="chat" msg={userWithOcr} />)
    )
    expect(container.textContent).toContain('Invoice #42 total 120.00')
    expect(container.innerHTML).not.toContain('text-white/80')
    expect(container.innerHTML).not.toContain('text-white/60')
    expect(container.innerHTML).toContain('text-current')
  })
})

describe('Wave-3 session tool-call finalization & archive sanitization', () => {
  it('finalizePendingToolCalls converts only pending call parts to error and preserves completed ones', () => {
    const parts: MessageContentParts = [
      { type: 'tool-call', state: 'result', toolCallId: 'done', toolName: 'web_search', args: {}, result: { ok: true } },
      { type: 'tool-call', state: 'call', toolCallId: 'stuck', toolName: 'parse_link', args: { url: 'https://a' } },
    ]
    const finalized = finalizePendingToolCalls(parts, 'Generation stopped')
    expect(finalized[0]).toBe(parts[0])
    expect(finalized[1]).toMatchObject({
      type: 'tool-call',
      state: 'error',
      toolCallId: 'stuck',
      result: { error: 'Generation stopped' },
    })
  })

  it('sanitizeArchivedMessages cancels active messages, clears generating/status, and finalizes stuck tool calls', () => {
    const cancel = vi.fn()
    const cleanMsg: ChatMessage = { id: 'u1', role: 'user', contentParts: [{ type: 'text', text: 'hi' }] }
    const activeMsg: ChatMessage = {
      id: 'a1',
      role: 'assistant',
      generating: true,
      cancel,
      status: [{ type: 'sending_file' }],
      contentParts: [{ type: 'tool-call', state: 'call', toolCallId: 't1', toolName: 'read_file', args: {} }],
    }

    const sanitized = sanitizeArchivedMessages([cleanMsg, activeMsg])
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(sanitized[0]).toBe(cleanMsg)
    expect(sanitized[1]).toMatchObject({
      id: 'a1',
      generating: false,
      cancel: undefined,
      status: [],
      contentParts: [{ type: 'tool-call', state: 'error', toolCallId: 't1', result: { error: 'Generation stopped' } }],
    })
  })
})

describe('Wave-3 character-profiles deleteCharacterProfile', () => {
  it('refuses DEFAULT_CHARACTER, deletes custom profile, cleans session map, and dispatches change events', () => {
    const custom = { ...DEFAULT_CHARACTER, id: 'custom-1', name: 'Mika' }
    saveCharacterProfile(custom)
    localStorage.setItem('yachiyo.character.sessions.v1', JSON.stringify({ 'sess-1': 'custom-1' }))

    expect(deleteCharacterProfile(DEFAULT_CHARACTER.id)).toBe(false)
    expect(deleteCharacterProfile('non-existent')).toBe(false)

    const onChars = vi.fn()
    const onSessionChars = vi.fn()
    window.addEventListener('yachiyo-characters-changed', onChars)
    window.addEventListener('yachiyo-session-character-changed', onSessionChars)
    try {
      expect(deleteCharacterProfile('custom-1')).toBe(true)
      expect(listCharacterProfiles().map((p) => p.id)).toEqual([DEFAULT_CHARACTER.id])
      expect(getSessionCharacter('sess-1').id).toBe(DEFAULT_CHARACTER.id)
      expect(onChars).toHaveBeenCalledTimes(1)
      expect(onSessionChars).toHaveBeenCalledTimes(1)
    } finally {
      window.removeEventListener('yachiyo-characters-changed', onChars)
      window.removeEventListener('yachiyo-session-character-changed', onSessionChars)
    }
  })
})

describe('Wave-3 AndroidPermissionWizard defer loop & polling guard', () => {
  it('stays closed after clicking defer even when nativeHealth reports a missing component and stops polling', async () => {
    vi.useFakeTimers()
    mocks.getPermissionStatus.mockResolvedValue({
      notificationsGranted: false,
      batteryOptimizationIgnored: false,
      allFiles: false,
      autoStartSettingsAvailable: false,
    })
    mocks.getNativeFeatureHealth.mockReturnValue([
      { featureId: 'sandbox', available: false, missingPlugins: ['YachiyoSandbox'] },
    ])

    render(wrap(<AndroidPermissionWizard />))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(screen.getByRole('dialog')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '稍后处理' }))

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    // Must stay closed and NOT immediately re-open!
    expect(screen.queryByRole('dialog')).toBeNull()

    const callsAfterDefer = mocks.getPermissionStatus.mock.calls.length
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4500)
    })
    // Polling timer must NOT run while modal is closed
    expect(mocks.getPermissionStatus).toHaveBeenCalledTimes(callsAfterDefer)
  })
})

describe('Wave-3 AndroidWorkspaceDeliveryPanel single-action busy guard', () => {
  it('disables sibling actions and prevents concurrent runs while one action is loading', async () => {
    let resolveExport: ((value: { success: boolean }) => void) | undefined
    mocks.externalWorkspaceStatus.mockResolvedValue({ available: true, displayName: 'MyRepo' })
    mocks.exportWorkspaceZip.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveExport = resolve
        })
    )

    render(wrap(<AndroidWorkspaceDeliveryPanel />))
    await waitFor(() => expect(screen.getByText('MyRepo')).toBeTruthy())

    const exportBtn = screen.getByRole('button', { name: '导出 ZIP' })
    const importBtn = screen.getByRole('button', { name: '重新导入' })
    const chooseBtn = screen.getByRole('button', { name: '选择并导入' })

    fireEvent.click(exportBtn)
    await waitFor(() => expect(importBtn.hasAttribute('disabled')).toBe(true))
    expect(chooseBtn.hasAttribute('disabled')).toBe(true)

    fireEvent.click(importBtn)
    expect(mocks.syncExternalWorkspace).not.toHaveBeenCalled()

    act(() => {
      resolveExport?.({ success: true })
    })
    await waitFor(() => expect(importBtn.hasAttribute('disabled')).toBe(false))
  })
})
