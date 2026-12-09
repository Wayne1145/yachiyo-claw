/** @vitest-environment jsdom */
import { MantineProvider } from '@mantine/core'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import platform from '@/platform'
import { AndroidAboutWorkspace } from './AndroidWorkspaceHome'

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>()
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, params?: Record<string, unknown>) =>
        params
          ? Object.entries(params).reduce((acc, [name, val]) => acc.replace(`{{${name}}}`, String(val)), key)
          : key,
    }),
  }
})

vi.mock('./AndroidScheduledTasks', () => ({ AndroidScheduledTasks: () => null }))
vi.mock('./AgentConfigurationPanel', () => ({ AgentConfigurationPanel: () => null }))
vi.mock('./AndroidWorkspaceDeliveryPanel', () => ({ AndroidWorkspaceDeliveryPanel: () => null }))
vi.mock('@/mobile/agent-broker', () => ({
  getAgentBackend: vi.fn(),
  getCachedRootCapability: vi.fn(),
  getRootCapability: vi.fn(),
  isAgentFullAccessEnabled: vi.fn(),
  setAgentFullAccessEnabled: vi.fn(),
}))
vi.mock('@/mobile/conversation-bridge', () => ({ openChatSessionAsAgent: vi.fn() }))
vi.mock('@/stores/session/crud', () => ({ createEmpty: vi.fn() }))

beforeAll(() => {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  })
  globalThis.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
})

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(platform, 'getVersion').mockResolvedValue('0.0.34')
})

afterEach(() => {
  vi.restoreAllMocks()
  cleanup()
})

function renderAbout() {
  return render(
    <MantineProvider>
      <AndroidAboutWorkspace />
    </MantineProvider>
  )
}

describe('AndroidAboutWorkspace pure static read-only info contract (#645)', () => {
  it('renders static app and open-source metadata and preserves self-owned rubber-band scroll container', async () => {
    const { container } = renderAbout()

    const mainEl = container.querySelector('main.yachiyo-workspace')
    expect(mainEl?.getAttribute('data-yachiyo-rubberband-self')).toBe('true')

    await waitFor(() => expect(screen.getByText('v0.0.34')).toBeTruthy())
    expect(screen.getByText('Yachiyo Claw')).toBeTruthy()
    expect(screen.getByText('GPL-3.0')).toBeTruthy()
    expect(screen.getByText('github.com/Wayne1145/yachiyo-claw')).toBeTruthy()
    expect(screen.getByText('NewDreamStudio')).toBeTruthy()
  })

  it('contains zero interactive or modifiable controls (all update controls live in Downloads Settings)', async () => {
    renderAbout()
    await waitFor(() => expect(screen.getByText('v0.0.34')).toBeTruthy())

    expect(screen.queryAllByRole('button')).toHaveLength(0)
    expect(screen.queryAllByRole('switch')).toHaveLength(0)
    expect(screen.queryAllByRole('combobox')).toHaveLength(0)
    expect(screen.queryAllByRole('link')).toHaveLength(0)
    expect(screen.queryByText('软件更新')).toBeNull()
  })
})
