/** @vitest-environment jsdom */

import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { MantineProvider } from '@mantine/core'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  isSmallScreen: true,
  inAndroidAppShell: true,
  pagerLockCalls: [] as boolean[],
  openLink: vi.fn(),
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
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

import ActionMenu from '@/components/ActionMenu'
import Disclaimer from '@/components/Disclaimer'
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

  it('ReasoningStrengthControl opens single-layer mobile sheet with 48px options and locks pager gesture', () => {
    const onChange = vi.fn()
    render(wrap(<ReasoningStrengthControl display="label" onChange={onChange} />))

    const trigger = screen.getByRole('button', { name: '推理强度：{{label}}' })
    fireEvent.click(trigger)
    expect(mocks.pagerLockCalls).toContain(true)

    const highBtn = screen.getByRole('button', { name: '高' })
    expect(highBtn.className).toContain('min-h-[48px]')
    fireEvent.click(highBtn)
    expect(onChange).toHaveBeenCalledWith('high')
  })
})
