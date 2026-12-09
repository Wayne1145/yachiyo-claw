/** @vitest-environment jsdom */

import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { MantineProvider } from '@mantine/core'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  isSmallScreen: true,
  inAndroidAppShell: true,
  pagerLockCalls: [] as boolean[],
  openLink: vi.fn(),
  speakText: vi.fn(),
  getSessionQueryOptions: vi.fn(),
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { exists: () => false } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
  Trans: ({ i18nKey, children }: { i18nKey?: string; children?: ReactNode }) => children ?? i18nKey ?? null,
}))

vi.mock('@/hooks/useScreenChange', () => ({
  useIsSmallScreen: () => mocks.isSmallScreen,
}))

vi.mock('@/components/yachiyo/AndroidAppShellContext', () => ({
  useInAndroidAppShell: () => mocks.inAndroidAppShell,
}))

vi.mock('@/components/yachiyo/android-pager-gesture-lock', () => ({
  useAndroidPagerGestureLock: (locked: boolean) => {
    mocks.pagerLockCalls.push(locked)
  },
}))

vi.mock('@/platform', () => ({
  default: {
    type: 'mobile',
    openLink: (...args: unknown[]) => mocks.openLink(...args),
  },
}))

vi.mock('@/components/icons/ModelIcon', () => ({
  ModelIcon: ({ modelId }: { modelId: string }) => <span data-testid={`model-icon-${modelId}`} />,
}))

vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({
    providers: [
      {
        id: 'openai',
        name: 'OpenAI',
        models: [{ modelId: 'gpt-4o', nickname: 'GPT-4o' }],
      },
      {
        id: 'openrouter',
        name: 'OpenRouter',
        models: [{ modelId: 'or-hidden-model', nickname: 'Hidden OR Model' }],
      },
    ],
    favoritedModels: [
      {
        provider: { id: 'openai', name: 'OpenAI' },
        model: { modelId: 'gpt-4o', nickname: 'GPT-4o' },
      },
      {
        provider: { id: 'anthropic', name: 'Anthropic' },
        model: { modelId: 'claude-sonnet', nickname: 'Claude Sonnet' },
      },
    ],
    favoriteModel: vi.fn(),
    unfavoriteModel: vi.fn(),
    isFavoritedModel: () => false,
  }),
}))

vi.mock('@/components/ModelSelector/ProviderHeader', () => ({
  ProviderHeader: ({ provider, onClick }: { provider: { name: string }; onClick?: () => void }) => (
    <button type="button" onClick={onClick}>
      {provider.name}
    </button>
  ),
}))

vi.mock('vaul', () => ({
  Drawer: {
    Root: ({
      open,
      onOpenChange,
      repositionInputs,
      children,
    }: {
      open?: boolean
      onOpenChange?: (next: boolean) => void
      repositionInputs?: boolean
      children: ReactNode
    }) => (
      <div
        data-testid="vaul-root"
        data-open={String(Boolean(open))}
        data-reposition-inputs={String(repositionInputs)}
        onClick={(event) => {
          if ((event.target as HTMLElement)?.dataset?.trigger === 'open') {
            onOpenChange?.(true)
          }
        }}
      >
        {children}
      </div>
    ),
    Trigger: ({ children }: { children: ReactNode }) => <div data-testid="vaul-trigger">{children}</div>,
    Portal: ({ children }: { children: ReactNode }) => <div data-testid="vaul-portal">{children}</div>,
    Overlay: ({ className }: { className?: string }) => <div data-testid="vaul-overlay" className={className} />,
    Content: ({
      children,
      className,
      ...rest
    }: {
      children: ReactNode
      className?: string
      [key: string]: unknown
    }) => (
      <div data-testid="vaul-content" className={className} {...rest}>
        {children}
      </div>
    ),
    Title: ({ children, className }: { children: ReactNode; className?: string }) => (
      <div data-testid="vaul-title" className={className}>
        {children}
      </div>
    ),
    Handle: ({ className }: { className?: string }) => <div data-testid="vaul-handle" className={className} />,
    Close: ({ children }: { children: ReactNode }) => <div data-testid="vaul-close">{children}</div>,
  },
}))

vi.mock('@/mobile/speech-runtime', () => ({
  speakText: (...args: unknown[]) => mocks.speakText(...args),
}))

vi.mock('@/stores/chatStore', () => ({
  getSessionQueryOptions: (...args: unknown[]) => mocks.getSessionQueryOptions(...args),
  useSession: () => ({ session: null }),
}))

vi.mock('@/stores/taskSessionStore', () => ({
  useTaskSessionRecord: () => ({ data: null }),
}))

vi.mock('@/hooks/useTaskContextTokens', () => ({
  useTaskContextTokens: () => ({
    contextTokens: 0,
    currentInputTokens: 0,
    totalTokens: 0,
    isCalculating: false,
    pendingTasks: 0,
    messageCount: 0,
  }),
}))

vi.mock('@/packages/context-management/context-tokens', () => ({
  useContextTokens: () => ({
    contextTokens: 0,
    currentInputTokens: 0,
    totalTokens: 0,
    isCalculating: false,
    pendingTasks: 0,
    messageCount: 0,
  }),
}))

vi.mock('@/packages/translation', () => ({
  translateTexts: vi.fn().mockResolvedValue([]),
}))

vi.mock('@/modals/Settings', () => ({
  navigateToSettings: vi.fn(),
}))

vi.mock('@/stores/settingActions', () => ({
  getProxy: () => '',
}))

vi.mock('@/stores/settingsStore', () => ({
  useLanguage: () => 'zh-Hans',
}))

vi.mock('@/hooks/useCopied', () => ({
  useCopied: () => ({ copied: false, copy: vi.fn() }),
}))

import ActionMenu from '@/components/ActionMenu'
import MessageErrTips from '@/components/chat/MessageErrTips'
import Disclaimer from '@/components/Disclaimer'
import { AutoSpeakSubscriber } from '@/components/InputBox/InputBoxLiveWidgets'
import { MobileModelSelector } from '@/components/ModelSelector/MobileModelSelector'
import { ModelItemInDrawer, SELECTED_BG_CLASS } from '@/components/ModelSelector/shared'
import { ReasoningStrengthControl } from '@/components/ReasoningStrengthControl'
import { YachiyoApiOnboarding } from '@/components/yachiyo/YachiyoApiOnboarding'

function wrap(children: ReactNode) {
  return <MantineProvider>{children}</MantineProvider>
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.isSmallScreen = true
  mocks.inAndroidAppShell = true
  mocks.pagerLockCalls.length = 0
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

describe('Chat & input audit fixes (#383)', () => {
  it('ActionMenu on mobile uses glass sheet, locks pager gesture, disables repositionInputs, and confirms destructive actions in-place', () => {
    const onDelete = vi.fn()
    const onChange = vi.fn()

    render(
      wrap(
        <ActionMenu
          opened
          onChange={onChange}
          title="Message Actions"
          items={[
            { text: 'Quote', onClick: vi.fn() },
            { divider: true },
            { text: 'delete', doubleCheck: { text: 'Confirm delete?' }, onClick: onDelete },
          ]}
        >
          <button type="button">More</button>
        </ActionMenu>
      )
    )

    const root = screen.getByTestId('vaul-root')
    expect(root.getAttribute('data-reposition-inputs')).toBe('false')
    expect(mocks.pagerLockCalls).toContain(true)

    const content = screen.getByTestId('vaul-content')
    expect(content.getAttribute('data-glass')).toBe('sheet')
    expect(content.getAttribute('data-yachiyo-tab-swipe')).toBe('block')
    expect(content.className).toContain('yachiyo-adaptive-surface')
    expect(content.className).toContain('yachiyo-adaptive-sheet')

    const deleteButton = screen.getByRole('button', { name: 'delete' })
    expect(deleteButton.className).toContain('min-h-[48px]')

    // 1st tap arms in-place confirmation without firing onDelete
    fireEvent.click(deleteButton)
    expect(onDelete).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Confirm delete?' })).toBeTruthy()

    // 2nd tap invokes onDelete
    fireEvent.click(screen.getByRole('button', { name: 'Confirm delete?' }))
    expect(onDelete).toHaveBeenCalledTimes(1)
  })

  it('ModelItemInDrawer separates model select and 44px favorite star into sibling buttons with zero nested buttons', () => {
    const onSelect = vi.fn()
    const onToggleFavorited = vi.fn()

    const { container } = render(
      wrap(
        <ModelItemInDrawer
          providerId="openai"
          model={{ modelId: 'gpt-4o', nickname: 'GPT-4o', capabilities: ['vision', 'tool_use'] }}
          isFavorited={false}
          isSelected
          onSelect={onSelect}
          onToggleFavorited={onToggleFavorited}
        />
      )
    )

    expect(container.querySelector('button button')).toBeNull()
    expect(container.querySelector('[role="button"]')).toBeNull()

    const buttons = container.querySelectorAll('button')
    expect(buttons).toHaveLength(2)

    const favButton = screen.getByRole('button', { name: 'Favorite' })
    expect(favButton.className).toContain('min-w-[44px]')
    expect(favButton.className).toContain('min-h-[44px]')

    fireEvent.click(favButton)
    expect(onToggleFavorited).toHaveBeenCalledTimes(1)
    expect(onSelect).not.toHaveBeenCalled()

    fireEvent.click(buttons[0])
    expect(onSelect).toHaveBeenCalledTimes(1)
  })

  it('YachiyoApiOnboarding drops conflicting inline grid/overflow styles while keeping button ordering', () => {
    const { container } = render(wrap(<YachiyoApiOnboarding onSubmit={vi.fn()} onOpenProviders={vi.fn()} />))
    const summaryRows = Array.from(container.querySelectorAll('.yachiyo-endpoint-summary > div'))
    expect(summaryRows).toHaveLength(2)
    for (const row of summaryRows) {
      expect(row.getAttribute('style')).toBeNull()
    }
    const buttons = screen.getAllByRole('button').map((button) => button.textContent)
    expect(buttons.indexOf('保存并开始')).toBeLessThan(buttons.indexOf('注册账号领取免费额度'))
    expect(buttons).toContain('使用其他 API 服务')
  })

  it('Disclaimer respects hidden prop to reclaim mobile active-session vertical space', () => {
    const { container, rerender } = render(wrap(<Disclaimer />))
    expect(container.querySelector('.disclaimer-safe-area')).not.toBeNull()
    rerender(wrap(<Disclaimer hidden />))
    expect(container.querySelector('.disclaimer-safe-area')).toBeNull()
  })

  it('removes dead InputBox files and eliminates legacy composer inline border / nested menus / picture branch', () => {
    const inputBoxDir = resolve(process.cwd(), 'src/renderer/components/InputBox')
    expect(existsSync(resolve(inputBoxDir, 'WebBrowsingButton.tsx'))).toBe(false)
    expect(existsSync(resolve(inputBoxDir, 'SessionSettingsButton.tsx'))).toBe(false)
    expect(existsSync(resolve(inputBoxDir, 'ImageUploadButton.tsx'))).toBe(false)
    expect(existsSync(resolve(inputBoxDir, 'actionIconStyles.ts'))).toBe(false)

    const inputBoxSource = readFileSync(resolve(inputBoxDir, 'InputBox.tsx'), 'utf8')
    expect(inputBoxSource).not.toContain("style={{ border: '1px solid var(--chatbox-border-primary)' }}")
    expect(inputBoxSource).not.toContain('<Menu.Dropdown className="yachiyo-composer-menu')
    expect(inputBoxSource).not.toContain('/image-creator')
    expect(inputBoxSource).not.toContain('This image session is no longer active')
    expect(inputBoxSource).not.toContain('ModelProviderEnum.ChatboxAI')

    const actionMenuSource = readFileSync(resolve(process.cwd(), 'src/renderer/components/ActionMenu.tsx'), 'utf8')
    expect(actionMenuSource).not.toContain('Drawer.NestedRoot')

    const mobileModelSelectorSource = readFileSync(
      resolve(process.cwd(), 'src/renderer/components/ModelSelector/MobileModelSelector.tsx'),
      'utf8'
    )
    expect(mobileModelSelectorSource).not.toContain('recordRecentModel(')
    expect(mobileModelSelectorSource).toContain('repositionInputs={false}')

    const messageListSource = readFileSync(resolve(process.cwd(), 'src/renderer/components/chat/MessageList.tsx'), 'utf8')
    expect(messageListSource).toContain('atBottomThreshold={inAndroidAppShell || isSmallScreen ? 48 : 16}')
    expect(messageListSource).toContain('{ top: 600, bottom: 600 }')
    expect(messageListSource).toContain('prevGeneratingRef')
    expect(messageListSource).toContain('prevFooterClearanceRef')

    const summarySource = readFileSync(resolve(process.cwd(), 'src/renderer/components/chat/SummaryMessage.tsx'), 'utf8')
    expect(summarySource).toContain('<AdaptiveModal')
    expect(summarySource).not.toContain("from '../layout/Overlay'")
  })

  it('Round-4 P0/P1: keeps InputBox free of useSession/useViewportSize and /60 broken backgrounds', () => {
    const inputBoxSource = readFileSync(resolve(process.cwd(), 'src/renderer/components/InputBox/InputBox.tsx'), 'utf8')
    const sectionsSource = readFileSync(
      resolve(process.cwd(), 'src/renderer/components/InputBox/MobileToolsSheetSections.tsx'),
      'utf8'
    )

    expect(inputBoxSource).not.toContain('useSession(')
    expect(inputBoxSource).not.toContain('useViewportSize(')
    expect(inputBoxSource).not.toContain('bg-chatbox-background-secondary/60')
    expect(sectionsSource).not.toContain('bg-chatbox-background-secondary/60')
    expect(inputBoxSource).toContain('bg-[var(--flow-field-fill,var(--chatbox-background-secondary))]')
    expect(sectionsSource).toContain('bg-[var(--flow-field-fill,var(--chatbox-background-secondary))]')
    expect(inputBoxSource).toContain('<AutoSpeakSubscriber')
    expect(inputBoxSource).toContain('<MobileToolsTokenUsagePanel')
    expect(inputBoxSource).toContain('<SessionCompressionModal')
  })

  it('Round-4 P0/P1: removes MUI from Message, Attachments, MessageErrTips, Markdown and enforces lazy Mermaid/Shiki', () => {
    const messageSource = readFileSync(resolve(process.cwd(), 'src/renderer/components/chat/Message.tsx'), 'utf8')
    const attachmentsSource = readFileSync(
      resolve(process.cwd(), 'src/renderer/components/InputBox/Attachments.tsx'),
      'utf8'
    )
    const errTipsSource = readFileSync(resolve(process.cwd(), 'src/renderer/components/chat/MessageErrTips.tsx'), 'utf8')
    const markdownSource = readFileSync(resolve(process.cwd(), 'src/renderer/components/Markdown.tsx'), 'utf8')
    const messageListSource = readFileSync(
      resolve(process.cwd(), 'src/renderer/components/chat/MessageList.tsx'),
      'utf8'
    )
    const indexRouteSource = readFileSync(resolve(process.cwd(), 'src/renderer/routes/index.tsx'), 'utf8')
    const sessionRouteSource = readFileSync(
      resolve(process.cwd(), 'src/renderer/routes/session/$sessionId.tsx'),
      'utf8'
    )
    const blockCss = readFileSync(resolve(process.cwd(), 'src/renderer/static/Block.css'), 'utf8')
    const globalsCss = readFileSync(resolve(process.cwd(), 'src/renderer/static/globals.css'), 'utf8')

    expect(messageSource).not.toContain('@mui/material')
    expect(attachmentsSource).not.toContain('@mui/material')
    expect(errTipsSource).not.toContain('@mui/material')
    expect(markdownSource).not.toContain('@mui/material')
    expect(markdownSource).not.toMatch(/^import\s+\{[^}]*\}\s+from\s+['"]\.\/Mermaid['"]/m)
    expect(markdownSource).not.toMatch(/^import\s+\{[^}]*highlight[^}]*\}\s+from\s+['"]\.\.\/packages\/shiki['"]/m)
    expect(markdownSource).toContain("import('./Mermaid')")
    expect(markdownSource).toContain("import('../packages/shiki')")
    expect(markdownSource).toContain('data-yachiyo-tab-swipe="block"')

    expect(messageListSource).not.toContain('(isNewMessage && !hasGeneratingMessage && atBottom)')
    expect(messageListSource).toContain('requestAnimationFrame')

    expect(indexRouteSource).toContain('transferNewSessionCharacterBinding')
    expect(indexRouteSource).toContain('reasoningSettings={session.settings}')
    expect(indexRouteSource).toContain('YachiyoChatLanding')
    expect(indexRouteSource).toContain("import('@/components/common/MessageLayoutPreview')")

    expect(sessionRouteSource).not.toContain('scrollActions.scrollToBottom')
    expect(sessionRouteSource).toContain('mih={44}')

    expect(blockCss).toContain('width: max-content;')
    expect(blockCss).not.toContain('--moon-card')
    expect(blockCss).toContain('html[data-yachiyo-appearance="moon-paper"]:not([data-theme="dark"]) .bubble-user-msg')
    expect(globalsCss).toContain('overflow-x: auto;')
    expect(SELECTED_BG_CLASS).not.toContain('!')
  })

  it('MobileModelSelector expands on empty search focus, defers collapsed providers, filters Favorite tab, and uses layoutId pill', () => {
    let tab = 'all'
    let query = ''
    const providers = [
      { id: 'openai', name: 'OpenAI', models: [{ modelId: 'gpt-4o', nickname: 'GPT-4o' }] },
      { id: 'openrouter', name: 'OpenRouter', models: [{ modelId: 'or-hidden-model', nickname: 'Hidden OR Model' }] },
    ]
    const onTabChange = vi.fn((next: string | null) => {
      tab = next || 'all'
    })
    const onSearchChange = vi.fn((next: string) => {
      query = next
    })

    const { rerender, container } = render(
      wrap(
        <MobileModelSelector
          showAuto
          selectedProviderId="openai"
          selectedModelId="gpt-4o"
          activeTab={tab}
          search={query}
          filteredProviders={providers}
          onTabChange={onTabChange}
          onSearchChange={onSearchChange}
          onOptionSubmit={vi.fn()}
        >
          <button type="button">Pick Model</button>
        </MobileModelSelector>
      )
    )

    // Collapsed non-selected provider must NOT mount its models in DOM
    expect(screen.queryByText('Hidden OR Model')).toBeNull()
    expect(screen.getAllByText('GPT-4o').length).toBeGreaterThanOrEqual(1)
    expect(container.querySelector('.yachiyo-mobile-model-tab-pill')).not.toBeNull()

    // Focusing empty search input immediately raises data-searching="true" (88dvh)
    const content = screen.getByTestId('vaul-content')
    expect(content.getAttribute('data-searching')).toBe('false')
    const searchInput = screen.getByPlaceholderText('Search models')
    fireEvent.focus(searchInput)
    expect(content.getAttribute('data-searching')).toBe('true')
    // Blurring empty search input must NOT collapse the sheet (prevents 200px list jump on tap)
    fireEvent.blur(searchInput)
    expect(content.getAttribute('data-searching')).toBe('true')

    // Favorite tab respects search query
    rerender(
      wrap(
        <MobileModelSelector
          selectedProviderId="openai"
          selectedModelId="gpt-4o"
          activeTab="favorite"
          search="claude"
          filteredProviders={providers}
          onTabChange={onTabChange}
          onSearchChange={onSearchChange}
          onOptionSubmit={vi.fn()}
        >
          <button type="button">Pick Model</button>
        </MobileModelSelector>
      )
    )
    expect(screen.getByText('Claude Sonnet')).toBeTruthy()
    expect(screen.queryByText('GPT-4o')).toBeNull()
  })

  it('ReasoningStrengthControl blurs active element, avoids duplicate pager lock, and opens 48px mobile sheet', () => {
    const onChange = vi.fn()
    const focusTarget = document.createElement('textarea')
    document.body.appendChild(focusTarget)
    focusTarget.focus()
    expect(document.activeElement).toBe(focusTarget)

    render(wrap(<ReasoningStrengthControl display="label" onChange={onChange} />))

    const trigger = screen.getByRole('button', { name: '推理强度：{{label}}' })
    fireEvent.click(trigger)
    expect(document.activeElement).not.toBe(focusTarget)
    expect(mocks.pagerLockCalls.filter(Boolean)).toHaveLength(1)

    const highBtn = screen.getByRole('button', { name: '高' })
    expect(highBtn.className).toContain('min-h-[48px]')
    fireEvent.click(highBtn)
    expect(onChange).toHaveBeenCalledWith('high')
    focusTarget.remove()

    const reasoningSource = readFileSync(
      resolve(process.cwd(), 'src/renderer/components/ReasoningStrengthControl.tsx'),
      'utf8'
    )
    expect(reasoningSource).not.toContain('useAndroidPagerGestureLock')
  })

  it('Round-5 P1: AutoSpeakSubscriber waits for initial query success so cold-loaded history is never auto-spoken', async () => {
    let resolveColdSession!: (session: { id: string; messages: Array<Record<string, unknown>> }) => void
    mocks.getSessionQueryOptions.mockImplementation((id: string) => ({
      queryKey: ['session', id],
      queryFn: () =>
        new Promise((resolve) => {
          resolveColdSession = resolve
        }),
    }))

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <AutoSpeakSubscriber sessionId="cold-session" enabled />
      </QueryClientProvider>
    )

    // Wait until TanStack Query has started the cold query and exposed resolveColdSession.
    await waitFor(() => expect(resolveColdSession).toBeTypeOf('function'))

    // Cold load settles with a historical assistant message -> must NOT speak it.
    await act(async () => {
      resolveColdSession({
        id: 'cold-session',
        messages: [
          {
            id: 'hist-1',
            role: 'assistant',
            generating: false,
            contentParts: [{ type: 'text', text: 'Old historical reply' }],
          },
        ],
      })
    })
    await waitFor(() => expect(client.getQueryState(['session', 'cold-session'])?.status).toBe('success'))
    // Flush React effects after query transitions to success with historical reply.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    expect(mocks.speakText).not.toHaveBeenCalled()

    // New assistant reply completes -> MUST speak it once.
    act(() => {
      client.setQueryData(['session', 'cold-session'], {
        id: 'cold-session',
        messages: [
          {
            id: 'hist-1',
            role: 'assistant',
            generating: false,
            contentParts: [{ type: 'text', text: 'Old historical reply' }],
          },
          {
            id: 'fresh-2',
            role: 'assistant',
            generating: false,
            contentParts: [{ type: 'text', text: 'Fresh completed reply' }],
          },
        ],
      })
    })
    await waitFor(() => expect(mocks.speakText).toHaveBeenCalledTimes(1))
    expect(mocks.speakText).toHaveBeenCalledWith('Fresh completed reply')
  })

  it('Round-5 P1/P2: fixes MessageErrTips nested buttons, inline line-height, and mobile stacking', () => {
    const longError = 'API Error: '.concat('x'.repeat(240))
    const { container, rerender } = render(
      wrap(
        <MessageErrTips
          msg={{
            id: 'err-1',
            role: 'assistant',
            error: longError,
            contentParts: [],
          }}
        />
      )
    )
    expect(container.querySelector('button button')).toBeNull()
    const expandButton = container.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')
    expect(expandButton).not.toBeNull()
    if (expandButton) fireEvent.click(expandButton)
    expect(container.querySelector('button[aria-expanded="true"]')).not.toBeNull()

    // Inline error link buttons must not blow up prose line-height with min-h-[44px]
    const errTipsSource = readFileSync(resolve(process.cwd(), 'src/renderer/components/chat/MessageErrTips.tsx'), 'utf8')
    expect(errTipsSource).not.toContain('min-h-[44px] sm:min-h-0')

    // Short error stacks ErrorActionButtons below text on small screens so text isn't squeezed
    rerender(
      wrap(
        <MessageErrTips
          msg={{
            id: 'err-2',
            role: 'assistant',
            error: 'API Error: 429 rate limited',
            contentParts: [],
          }}
        />
      )
    )
    expect(container.querySelector('.flex-col')).not.toBeNull()
  })

  it('Round-5 P1/P2: removes dead Tailwind tokens, restores 44px ImageMiniCard delete, and enforces dark WCAG AA + Cr83 in mobile-model-selector.css', () => {
    const attachmentsSource = readFileSync(
      resolve(process.cwd(), 'src/renderer/components/InputBox/Attachments.tsx'),
      'utf8'
    )
    const compactionSource = readFileSync(
      resolve(process.cwd(), 'src/renderer/components/chat/CompactionStatus.tsx'),
      'utf8'
    )
    const inputBoxSource = readFileSync(resolve(process.cwd(), 'src/renderer/components/InputBox/InputBox.tsx'), 'utf8')
    const landingSource = readFileSync(
      resolve(process.cwd(), 'src/renderer/components/yachiyo/YachiyoChatLanding.tsx'),
      'utf8'
    )
    const modelCss = readFileSync(
      resolve(process.cwd(), 'src/renderer/components/ModelSelector/mobile-model-selector.css'),
      'utf8'
    )

    expect(attachmentsSource).not.toMatch(/\btext-chatbox-(?:secondary|tertiary)\b/)
    expect(compactionSource).not.toMatch(/\btext-chatbox-(?:secondary|tertiary)\b/)
    expect(attachmentsSource).toContain('absolute -top-2 -right-2 sm:top-0 sm:right-0 w-11 h-11')

    expect(inputBoxSource).toContain('document.activeElement.blur()')
    expect(inputBoxSource).toContain('taskId={taskId}')
    expect(landingSource).toContain('initial={reduceMotion ? false : { opacity: 0, y: 8 }}')

    // WCAG AA dark contrast + softer dark tab-pill sheen + unified press scale + Chromium 83 compliance
    expect(modelCss).toContain("html[data-yachiyo-appearance='flow-glass'][data-theme='dark']")
    expect(modelCss).toContain('color: var(--flow-nav-active-label, #5cb0ff);')
    expect(modelCss).toContain('box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.14);')
    expect(modelCss).toContain('transform: scale(var(--yachiyo-press-scale, 0.98));')
    expect(modelCss).not.toContain('scale(0.97)')
    expect(modelCss).not.toContain('scale(0.985)')
    expect(modelCss).not.toContain('!important')
    expect(modelCss).not.toMatch(/:(?:is|where)\(/)
    expect(modelCss).not.toMatch(/(?:^|[;\s])inset\s*:/m)
  })

  it('Round-6 Lane 7: enforces composer wrapper continuity, shared scroll cache, compact jump pill, rubber-band, and Apple spring/haptics', () => {
    const indexRouteSource = readFileSync(resolve(process.cwd(), 'src/renderer/routes/index.tsx'), 'utf8')
    const messageListSource = readFileSync(
      resolve(process.cwd(), 'src/renderer/components/chat/MessageList.tsx'),
      'utf8'
    )
    const inputBoxSource = readFileSync(resolve(process.cwd(), 'src/renderer/components/InputBox/InputBox.tsx'), 'utf8')
    const mobileModelSelectorSource = readFileSync(
      resolve(process.cwd(), 'src/renderer/components/ModelSelector/MobileModelSelector.tsx'),
      'utf8'
    )
    const modelCss = readFileSync(
      resolve(process.cwd(), 'src/renderer/components/ModelSelector/mobile-model-selector.css'),
      'utf8'
    )

    // 1. Home route matches session shell + composer wrapper + footer clearance so 1st message never jumps
    expect(indexRouteSource).toContain('yachiyo-chat-session-shell')
    expect(indexRouteSource).toContain('yachiyo-chat-composer-wrapper')
    expect(indexRouteSource).toContain('yachiyo-message-list-footer-clearance')

    // 2. MessageList reuses zero-dep scrollPositionCache, compact jump pill, and rubber-band on components.List (not scroller)
    expect(messageListSource).toContain("from '@/stores/session/scrollPositionCache'")
    expect(messageListSource).not.toContain('const sessionScrollPositionCache = new Map')
    expect(messageListSource).not.toContain('yachiyo-scroll-jump-pill left-3 right-3')
    expect(messageListSource).not.toContain("cn('w-1/2'")
    expect(messageListSource).toContain('attachAppleRubberBand(virtuosoScrollerEl, virtuosoListEl')
    expect(messageListSource).toContain('VirtuosoRubberBandList')

    // 3. InputBox wires Apple spring tap physics, haptics, and AnimatePresence primary mode morph
    expect(inputBoxSource).toContain("from '@/mobile/haptics'")
    expect(inputBoxSource).toContain('SPRING_TAP')
    expect(inputBoxSource).toContain('TAP_PRESS_ICON_SCALE')
    expect(inputBoxSource).toContain('triggerHaptic(')
    expect(inputBoxSource).toContain('<AnimatePresence mode="wait" initial={false}>')

    // 4. MobileModelSelector attaches bottom-only rubber-band, haptics, and Apple spring CSS curves (zero stiff ease)
    expect(mobileModelSelectorSource).toContain('attachAppleRubberBand(listScrollerEl, listContentEl')
    expect(mobileModelSelectorSource).toContain('allowTop: false')
    expect(mobileModelSelectorSource).toContain('allowBottom: true')
    expect(mobileModelSelectorSource).toContain('triggerHaptic(')
    expect(modelCss).toContain('--yachiyo-ease-spring')
    expect(modelCss).toContain('--yachiyo-ease-apple')
    expect(modelCss).not.toMatch(/\d+ms\s+ease\b/)
  })

  it('Round-7 Lane 2: verifies empty-session landing, URL paste removal, scroll control, Cr83 safety, copy fallback, safe-area, history, lightbox, and sheet depth', () => {
    const read = (rel: string) => readFileSync(resolve(process.cwd(), rel), 'utf8')

    // 1. Empty session landing + Cr83 'auto' scroll + stop tool-call cleanup
    const sessionRoute = read('src/renderer/routes/session/$sessionId.tsx')
    expect(sessionRoute).toContain('<YachiyoChatLanding')
    expect(sessionRoute).not.toContain("scrollToBottom('instant')")
    expect(sessionRoute).toContain("scrollToBottom('auto')")
    expect(sessionRoute).toContain("state: 'error'")

    // 2. Landing model pill right-edge clipping fix + starter haptics
    const landingSource = read('src/renderer/components/yachiyo/YachiyoChatLanding.tsx')
    expect(landingSource).toContain('flexShrink: 0')
    expect(landingSource).toContain('min-w-0 truncate')
    expect(landingSource).toContain("triggerHaptic('selection')")

    // 3. Home route synchronous draft clearing before session switch + rubber-band
    const indexRoute = read('src/renderer/routes/index.tsx')
    expect(indexRoute).toContain('inputBoxRef.current?.clearDraft()')
    expect(indexRoute).toContain("clearAndroidRetainedState('input-box:new')")
    expect(indexRoute).toContain('attachAppleRubberBand(landingScrollerEl, landingContentEl')

    // 4. InputBox removes broken Attach Link & URL paste hijack, exposes clearDraft, wraps image decode, wires taskId to AutoSpeak
    const inputBoxSource = read('src/renderer/components/InputBox/InputBox.tsx')
    expect(inputBoxSource).not.toContain("t('Attach Link')")
    expect(inputBoxSource).not.toContain('insertLinksRef')
    expect(inputBoxSource).not.toContain('startLinkPreprocessing')
    expect(inputBoxSource).toContain('clearDraft: () => void')
    expect(inputBoxSource).toContain('clearedDraftRef')
    expect(inputBoxSource).toContain('Failed to process image:')
    expect(inputBoxSource).toContain('<AutoSpeakSubscriber sessionId={currentSessionId} taskId={taskId} enabled={autoSpeak} />')

    const attachmentsSource = read('src/renderer/components/InputBox/Attachments.tsx')
    expect(attachmentsSource).toContain('e.stopPropagation()')

    const liveWidgetsSource = read('src/renderer/components/InputBox/InputBoxLiveWidgets.tsx')
    expect(liveWidgetsSource).toContain('TASK_SESSION_QUERY_KEY')
    expect(liveWidgetsSource).toContain('TaskAutoSpeakSubscriber')

    // 5. MessageList normalizes Cr83 'instant' -> 'auto', respects user touch/upward scroll, avoids short-reply spacer collapse jump
    const messageListSource = read('src/renderer/components/chat/MessageList.tsx')
    expect(messageListSource).toContain('normalizeScrollBehavior')
    expect(messageListSource).toContain('followOutput={handleFollowOutput}')
    expect(messageListSource).toContain('isUserTouchingRef')
    expect(messageListSource).toContain('userScrolledUpRef')
    expect(messageListSource).toContain('wasGenerating && !hasGeneratingMessage && !atBottomRef.current')

    // 6. ToolCallPartUI removes Cr83 color-mix() inline styles and lazy-mounts Collapse children
    const toolCallUiSource = read('src/renderer/components/message-parts/ToolCallPartUI.tsx')
    expect(toolCallUiSource).not.toContain('color-mix(')
    expect(toolCallUiSource).toContain('{expanded && (')
    expect(toolCallUiSource).toContain('{isExpanded && (')

    // 7. Message copy fallback for terminal-only Agent messages
    const messageSource = read('src/renderer/components/chat/Message.tsx')
    expect(messageSource).toContain('formatAgentTerminalMarkdown')

    // 8. MessageEdit awaits modifyMessage before fork generation & preserves non-text parts
    const messageEditSource = read('src/renderer/modals/MessageEdit.tsx')
    expect(messageEditSource).toContain('await modifyMessage(sessionId, snapshot, true)')
    expect(messageEditSource).toContain('contentParts: [...msg.contentParts, { type: \'text\', text: e.target.value }]')

    // 9. AgentApprovalDialog auto-dismisses on resolved lifecycle & respects rememberConversationApproval / principal
    const approvalSource = read('src/renderer/components/yachiyo/AgentApprovalDialog.tsx')
    expect(approvalSource).toContain('onAgentApprovalLifecycle')
    expect(approvalSource).toContain('canRememberConversation')

    // 10. Safe-area synchronously restores cached bottom inset on keyboardWillHide
    const safeAreaSource = read('src/renderer/setup/mobile_safe_area.ts')
    expect(safeAreaSource).toContain('lastNonKeyboardBottomInset')

    // 11. History imports session/crud directly, sorts by updated/message timestamp, wires rubber-band & haptics
    const historySource = read('src/renderer/components/yachiyo/AndroidConversationHistory.tsx')
    expect(historySource).toContain("from '@/stores/session/crud'")
    expect(historySource).not.toContain("from '@/stores/sessionActions'")
    expect(historySource).toContain('attachAppleRubberBand(listScrollerEl, listContentEl')
    expect(historySource).toContain("triggerHaptic('confirm')")

    // 12. SearchDialog attaches rubber-band & haptics
    const searchSource = read('src/renderer/pages/SearchDialogContent.tsx')
    expect(searchSource).toContain('attachAppleRubberBand(scrollerEl, target')
    expect(searchSource).toContain("triggerHaptic('selection')")

    // 13. PictureDialog lightbox consumes shared origin, supports pull-down-to-dismiss, reducedMotion, zero inline flex gap
    const pictureSource = read('src/renderer/pages/PictureDialogContent.tsx')
    expect(pictureSource).toContain('consumeSharedOrigin(PICTURE_DIALOG_ORIGIN_KEY)')
    expect(pictureSource).toContain('DISMISS_DRAG_DISTANCE')
    expect(pictureSource).toContain('useReducedMotion')
    expect(pictureSource).not.toContain('animate-in fade-in duration-300')
    expect(pictureSource).not.toContain("gap: '10px'")

    // 14. MobileModelSelector wires shared useMobileSheetDepth & guards layoutId under reducedMotion
    const mobileModelSource = read('src/renderer/components/ModelSelector/MobileModelSelector.tsx')
    expect(mobileModelSource).toContain('useMobileSheetDepth(open)')
    expect(mobileModelSource).toContain("layoutId={reduceMotion ? undefined : 'yachiyo-mobile-model-tab-pill'}")
  })
})
