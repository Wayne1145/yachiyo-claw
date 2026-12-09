/** @vitest-environment jsdom */
import { MantineProvider } from '@mantine/core'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AndroidAppShellContext } from '@/components/yachiyo/AndroidAppShellContext'
import { AdaptiveModal, setMobileSheetDepthProgress } from './AdaptiveModal'

const adaptiveModalTestState = vi.hoisted(() => ({
  isSmallScreen: false,
  lastDrawerRootProps: null as Record<string, unknown> | null,
  lastDrawerContentProps: null as Record<string, unknown> | null,
}))

vi.mock('@/hooks/useScreenChange', () => ({
  useIsSmallScreen: () => adaptiveModalTestState.isSmallScreen,
}))

vi.mock('vaul', async () => {
  const { createElement, Fragment } = await import('react')
  const PassThrough = ({ children }: { children?: ReactNode }) => createElement(Fragment, null, children)

  return {
    Drawer: {
      Content: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => {
        adaptiveModalTestState.lastDrawerContentProps = rest
        return createElement(Fragment, null, children)
      },
      Handle: () => null,
      Overlay: () => null,
      Portal: PassThrough,
      Root: ({ children, ...rest }: { children?: ReactNode; [key: string]: unknown }) => {
        adaptiveModalTestState.lastDrawerRootProps = rest
        return createElement(Fragment, null, children)
      },
    },
  }
})

const resizeCallbacks = new Set<ResizeObserverCallback>()

class ResizeObserverMock implements ResizeObserver {
  constructor(private readonly callback: ResizeObserverCallback) {
    resizeCallbacks.add(callback)
  }

  observe() {}
  unobserve() {}
  disconnect() {
    resizeCallbacks.delete(this.callback)
  }
}

describe('AdaptiveModal.Actions', () => {
  let modalClientWidth = 0
  let clientWidthDescriptor: PropertyDescriptor | undefined
  let scrollWidthDescriptor: PropertyDescriptor | undefined

  beforeEach(() => {
    resizeCallbacks.clear()
    adaptiveModalTestState.isSmallScreen = false
    adaptiveModalTestState.lastDrawerRootProps = null
    adaptiveModalTestState.lastDrawerContentProps = null
    vi.stubGlobal('ResizeObserver', ResizeObserverMock)
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockReturnValue({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
      })
    )
    clientWidthDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
    scrollWidthDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollWidth')
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get() {
        return (this as HTMLElement).classList.contains('yachiyo-adaptive-modal-actions') ? modalClientWidth : 0
      },
    })
    Object.defineProperty(HTMLElement.prototype, 'scrollWidth', {
      configurable: true,
      get() {
        const element = this as HTMLElement
        if (!element.classList.contains('yachiyo-adaptive-modal-actions')) return 0
        if (element.dataset.density === 'comfortable') return 280
        if (element.dataset.density === 'compact') return 220
        return 160
      },
    })
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    if (clientWidthDescriptor) {
      Object.defineProperty(HTMLElement.prototype, 'clientWidth', clientWidthDescriptor)
    }
    if (scrollWidthDescriptor) {
      Object.defineProperty(HTMLElement.prototype, 'scrollWidth', scrollWidthDescriptor)
    }
  })

  it('preserves the existing desktop action layout outside the Android shell', () => {
    const { container } = render(
      <MantineProvider>
        <AdaptiveModal.Actions>
          <button type="button">Cancel</button>
          <button type="button">Save</button>
        </AdaptiveModal.Actions>
      </MantineProvider>
    )

    expect(container.querySelector('.yachiyo-adaptive-modal-actions')).toBeNull()
    expect(screen.getByRole('button', { name: 'Cancel' }).parentElement).toBe(
      screen.getByRole('button', { name: 'Save' }).parentElement
    )
  })

  it('adds independently projected action slots inside the Android shell', () => {
    const { container } = render(
      <MantineProvider>
        <AndroidAppShellContext.Provider value={true}>
          <AdaptiveModal.Actions>
            <button type="button">Cancel</button>
            <button type="button">Save</button>
          </AdaptiveModal.Actions>
        </AndroidAppShellContext.Provider>
      </MantineProvider>
    )

    const actions = container.querySelector('.yachiyo-adaptive-modal-actions')
    expect(actions).toBeTruthy()
    expect(actions?.querySelectorAll('.yachiyo-adaptive-modal-action')).toHaveLength(2)
    expect(screen.getByRole('button', { name: 'Cancel' }).parentElement?.className).toContain(
      'yachiyo-adaptive-modal-action'
    )
  })

  it('stacks actions from measured overflow and restores the horizontal density with hysteresis', async () => {
    modalClientWidth = 180
    const { container } = render(
      <MantineProvider>
        <AndroidAppShellContext.Provider value={true}>
          <AdaptiveModal.Actions>
            <button type="button">Keep approval</button>
            <button type="button">Continue with the understood risk</button>
          </AdaptiveModal.Actions>
        </AndroidAppShellContext.Provider>
      </MantineProvider>
    )

    const actions = container.querySelector<HTMLElement>('.yachiyo-adaptive-modal-actions')
    await waitFor(() => expect(actions?.dataset.density).toBe('overflow'))

    modalClientWidth = 400
    act(() => {
      for (const callback of resizeCallbacks) callback([], {} as ResizeObserver)
    })
    await waitFor(() => expect(actions?.dataset.density).toBe('comfortable'))
  })

  it('keeps AdaptiveModal.CloseButton visible on small mobile screens', () => {
    adaptiveModalTestState.isSmallScreen = true
    const onClose = vi.fn()
    render(
      <MantineProvider>
        <AndroidAppShellContext.Provider value={true}>
          <AdaptiveModal.CloseButton onClick={onClose}>Cancel</AdaptiveModal.CloseButton>
        </AndroidAppShellContext.Provider>
      </MantineProvider>
    )

    const cancelButton = screen.getByRole('button', { name: 'Cancel' })
    expect(cancelButton).toBeTruthy()
    cancelButton.click()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('does not attach yachiyo-adaptive-surface to Mantine Modal root in Android landscape', () => {
    adaptiveModalTestState.isSmallScreen = false
    render(
      <MantineProvider>
        <AndroidAppShellContext.Provider value={true}>
          <AdaptiveModal opened={true} onClose={vi.fn()} title="Landscape Modal">
            <div>Modal body</div>
          </AdaptiveModal>
        </AndroidAppShellContext.Provider>
      </MantineProvider>
    )

    const modalRoot = document.querySelector('.mantine-Modal-root')
    const modalBody = document.querySelector('.mantine-Modal-body')
    expect(modalRoot).toBeTruthy()
    expect(modalRoot?.classList.contains('yachiyo-adaptive-surface')).toBe(false)
    expect(modalBody?.classList.contains('yachiyo-adaptive-scroll')).toBe(true)
  })

  it('forwards closeOnClickOutside=false to Vaul dismissible and blocks outside/Escape dismissal on mobile', () => {
    adaptiveModalTestState.isSmallScreen = true
    render(
      <MantineProvider>
        <AdaptiveModal opened={true} onClose={vi.fn()} closeOnClickOutside={false} title="Blocking Sheet">
          <div>Important confirmation</div>
        </AdaptiveModal>
      </MantineProvider>
    )

    expect(adaptiveModalTestState.lastDrawerRootProps?.dismissible).toBe(false)

    const outsideEvent = { target: document.body, preventDefault: vi.fn() }
    const onPointerDownOutside = adaptiveModalTestState.lastDrawerContentProps?.onPointerDownOutside as (
      e: typeof outsideEvent
    ) => void
    const onInteractOutside = adaptiveModalTestState.lastDrawerContentProps?.onInteractOutside as (
      e: typeof outsideEvent
    ) => void
    const onEscapeKeyDown = adaptiveModalTestState.lastDrawerContentProps?.onEscapeKeyDown as (e: {
      preventDefault: () => void
    }) => void

    onPointerDownOutside(outsideEvent)
    expect(outsideEvent.preventDefault).toHaveBeenCalledTimes(1)

    const interactEvent = { target: document.body, preventDefault: vi.fn() }
    onInteractOutside(interactEvent)
    expect(interactEvent.preventDefault).toHaveBeenCalledTimes(1)

    const escapeEvent = { preventDefault: vi.fn() }
    onEscapeKeyDown(escapeEvent)
    expect(escapeEvent.preventDefault).toHaveBeenCalledTimes(1)
  })

  it('toggles iOS background depth recession on .yachiyo-mobile-shell with ref-counting and attaches bottom-only rubber-band bounce', () => {
    adaptiveModalTestState.isSmallScreen = true
    const shell = document.createElement('div')
    shell.className = 'yachiyo-mobile-shell'
    document.body.appendChild(shell)

    try {
      const first = render(
        <MantineProvider>
          <AdaptiveModal opened={true} onClose={vi.fn()} title="First Sheet">
            <div>Body A</div>
          </AdaptiveModal>
        </MantineProvider>
      )

      expect(shell.classList.contains('yachiyo-shell-sheet-depth')).toBe(true)
      const scroller = document.querySelector('.yachiyo-adaptive-scroll')
      expect(scroller?.getAttribute('data-yachiyo-rubberband-container')).toBe('true')
      expect(scroller?.querySelector('.yachiyo-adaptive-scroll-inner')).toBeTruthy()

      const second = render(
        <MantineProvider>
          <AdaptiveModal opened={true} onClose={vi.fn()} title="Second Sheet">
            <div>Body B</div>
          </AdaptiveModal>
        </MantineProvider>
      )
      expect(shell.classList.contains('yachiyo-shell-sheet-depth')).toBe(true)

      second.unmount()
      expect(shell.classList.contains('yachiyo-shell-sheet-depth')).toBe(true)

      first.unmount()
      expect(shell.classList.contains('yachiyo-shell-sheet-depth')).toBe(false)
    } finally {
      shell.remove()
    }
  })

  it('live-interpolates shell depth transform during Vaul drag and marks fullScreen sheets via data-fullscreen', () => {
    adaptiveModalTestState.isSmallScreen = true
    const shell = document.createElement('div')
    shell.className = 'yachiyo-mobile-shell'
    document.body.appendChild(shell)

    try {
      const rendered = render(
        <MantineProvider>
          <AdaptiveModal opened={true} onClose={vi.fn()} fullScreen={true} title="Full Screen Sheet">
            <div>Full Screen Body</div>
          </AdaptiveModal>
        </MantineProvider>
      )

      expect(adaptiveModalTestState.lastDrawerContentProps?.['data-fullscreen']).toBe('true')
      expect(shell.classList.contains('yachiyo-shell-sheet-depth')).toBe(true)

      setMobileSheetDepthProgress(0.5)
      expect(shell.dataset.sheetDragging).toBe('true')
      expect(shell.style.transform).toBe('scale3d(0.9825, 0.9825, 1)')

      setMobileSheetDepthProgress(null)
      expect(shell.dataset.sheetDragging).toBeUndefined()
      expect(shell.style.transform).toBe('')

      rendered.unmount()
      expect(shell.classList.contains('yachiyo-shell-sheet-depth')).toBe(false)
    } finally {
      shell.remove()
    }
  })
})
