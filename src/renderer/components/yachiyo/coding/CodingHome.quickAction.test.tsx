/** @vitest-environment jsdom */

import { MantineProvider } from '@mantine/core'
import { act, render, screen, waitFor } from '@testing-library/react'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CodingHome,
  consumePendingDevelopQuickAction,
  DEVELOP_PENDING_QUICK_ACTION_KEY,
  DEVELOP_QUICK_ACTION_EVENT,
  DEVELOP_QUICK_ACTION_TTL_MS,
} from './CodingHome'

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => vi.fn(),
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: vi.fn() },
}))

vi.mock('@/stores/codingProjectStore', () => ({
  useCodingProjects: () => ({ data: [], refetch: vi.fn() }),
}))

vi.mock('@/mobile/coding-projects', () => ({
  deleteCodingProject: vi.fn(),
  importCodingProject: vi.fn(),
  inspectCodingToolchain: vi.fn(() => Promise.resolve({ sandboxReady: true, androidToolchainReady: false, freeBytes: 10 * 1024 ** 3 })),
}))

vi.mock('@/mobile/haptics', () => ({
  triggerHaptic: vi.fn(),
}))

vi.mock('../AndroidCodingHeaderContext', () => ({
  useAndroidCodingHeaderSlot: () => false,
}))

vi.mock('../useAppleRubberBand', () => ({
  useAppleRubberBand: () => undefined,
}))

vi.mock('./CreateProjectModal', () => ({
  CreateProjectModal: ({ opened }: { opened: boolean }) =>
    opened ? <div data-testid="create-project-modal-opened">CreateProjectModal</div> : null,
}))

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
})

beforeEach(() => {
  window.sessionStorage.clear()
})

describe('CodingHome Dock quick-action integration (P0-4)', () => {
  it('opens CreateProjectModal immediately on live yachiyo:develop-quick-action event and clears pending storage', async () => {
    render(
      <MantineProvider>
        <CodingHome />
      </MantineProvider>
    )

    expect(screen.queryByTestId('create-project-modal-opened')).toBeNull()

    window.sessionStorage.setItem(
      DEVELOP_PENDING_QUICK_ACTION_KEY,
      JSON.stringify({ action: 'create', ts: Date.now() })
    )

    act(() => {
      window.dispatchEvent(new CustomEvent(DEVELOP_QUICK_ACTION_EVENT, { detail: { action: 'create' } }))
    })

    await waitFor(() => {
      expect(screen.getByTestId('create-project-modal-opened')).toBeTruthy()
    })
    expect(window.sessionStorage.getItem(DEVELOP_PENDING_QUICK_ACTION_KEY)).toBeNull()
  })

  it('consumes a fresh pending sessionStorage quick action on lazy first mount and removes it', async () => {
    window.sessionStorage.setItem(
      DEVELOP_PENDING_QUICK_ACTION_KEY,
      JSON.stringify({ action: 'create', ts: Date.now() })
    )

    render(
      <MantineProvider>
        <CodingHome />
      </MantineProvider>
    )

    await waitFor(() => {
      expect(screen.getByTestId('create-project-modal-opened')).toBeTruthy()
    })
    expect(window.sessionStorage.getItem(DEVELOP_PENDING_QUICK_ACTION_KEY)).toBeNull()
  })

  it('ignores and cleans up expired or malformed pending quick actions', () => {
    const staleTs = Date.now() - DEVELOP_QUICK_ACTION_TTL_MS - 1_000
    window.sessionStorage.setItem(
      DEVELOP_PENDING_QUICK_ACTION_KEY,
      JSON.stringify({ action: 'create', ts: staleTs })
    )

    render(
      <MantineProvider>
        <CodingHome />
      </MantineProvider>
    )

    expect(screen.queryByTestId('create-project-modal-opened')).toBeNull()
    expect(window.sessionStorage.getItem(DEVELOP_PENDING_QUICK_ACTION_KEY)).toBeNull()

    window.sessionStorage.setItem(DEVELOP_PENDING_QUICK_ACTION_KEY, '{broken-json')
    expect(consumePendingDevelopQuickAction(window.sessionStorage)).toBeNull()
    expect(window.sessionStorage.getItem(DEVELOP_PENDING_QUICK_ACTION_KEY)).toBeNull()
  })
})
