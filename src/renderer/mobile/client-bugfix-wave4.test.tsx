/** @vitest-environment jsdom */
import { MantineProvider } from '@mantine/core'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const wave4Mocks = vi.hoisted(() => ({
  isNativePlatform: true,
  testConnection: vi.fn(),
  beginOAuth: vi.fn(),
  translate: (key: string) => key,
}))

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => wave4Mocks.isNativePlatform,
  },
  registerPlugin: () => ({}),
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: wave4Mocks.translate, i18n: { language: 'en', resolvedLanguage: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}))

vi.mock('@/mobile/mcp-mobile-controller', () => ({
  mobileMcpController: {
    testConnection: (...args: unknown[]) => wave4Mocks.testConnection(...args),
    beginOAuth: (...args: unknown[]) => wave4Mocks.beginOAuth(...args),
  },
}))

vi.mock('@/utils/track', () => ({
  trackEvent: vi.fn(),
}))

import { ConfigModal } from '@/components/settings/mcp/ConfigModal'

beforeEach(() => {
  vi.clearAllMocks()
  wave4Mocks.isNativePlatform = true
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

describe('Wave D P1: Android MCP ConfigModal Cancel button', () => {
  it('immediately cancels native testConnection and ignores stale promise resolution', async () => {
    let resolveTest: ((value: { ok: boolean; error?: string }) => void) | undefined
    wave4Mocks.testConnection.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveTest = resolve
        })
    )

    render(
      <MantineProvider>
        <ConfigModal
          mode="add"
          config={{
            id: 'mcp-1',
            name: 'Demo MCP',
            enabled: true,
            transport: { type: 'http', url: 'https://example.com/mcp' },
          }}
          onClose={vi.fn()}
          onSave={vi.fn()}
          onDelete={vi.fn()}
        />
      </MantineProvider>
    )

    fireEvent.click(screen.getByRole('button', { name: 'Test' }))
    const cancelBtn = await screen.findByRole('button', { name: 'Cancel' })
    expect(cancelBtn).toBeTruthy()

    fireEvent.click(cancelBtn)
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull())

    // Late error from cancelled native test must NOT render a stale error result
    act(() => {
      resolveTest?.({ ok: false, error: 'stale_timeout_error' })
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.queryByText('stale_timeout_error')).toBeNull()
  })
})
