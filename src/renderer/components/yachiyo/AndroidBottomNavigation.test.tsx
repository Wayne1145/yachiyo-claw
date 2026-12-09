/**
 * @vitest-environment jsdom
 */
import { IconPuzzle } from '@tabler/icons-react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { motionValue } from 'framer-motion'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import { useUpdateStore } from '@/stores/updateStore'
import { AndroidBottomNavigation } from './AndroidBottomNavigation'

class PointerEventMock extends MouseEvent {
  readonly pointerId: number
  readonly pointerType: string
  readonly isPrimary: boolean

  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init)
    this.pointerId = init.pointerId ?? 1
    this.pointerType = init.pointerType ?? 'touch'
    this.isPrimary = init.isPrimary ?? true
  }
}

function dispatchPointer(target: Element, type: string, init: PointerEventInit = {}) {
  fireEvent(target, new PointerEventMock(type, { bubbles: true, cancelable: true, ...init }))
}

describe('AndroidBottomNavigation', () => {
  beforeEach(async () => {
    vi.useRealTimers()
    useUpdateStore.setState({ status: 'idle', version: null, dismissedVersion: null })
    await i18n.changeLanguage('zh-Hans')
  })

  afterEach(() => {
    vi.useRealTimers()
    cleanup()
  })

  it('renders four stable destinations and reports selection', () => {
    const onChange = vi.fn()
    render(<AndroidBottomNavigation activeTab="chat" onChange={onChange} />)

    expect(screen.getByRole('navigation', { name: '主导航' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '聊天' }).getAttribute('aria-current')).toBe('page')
    expect(screen.queryByRole('button', { name: 'Agent' })).toBeNull()
    expect(screen.getByRole('button', { name: '交互式' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '任务' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '设置' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    expect(onChange).toHaveBeenCalledOnce()
    expect(onChange).toHaveBeenCalledWith('settings')
  })

  it('renders a host-provided plugin destination in the fifth slot', () => {
    const onChange = vi.fn()
    const items = [
      { id: 'chat', label: '聊天', icon: IconPuzzle, order: 100, route: '/' },
      { id: 'plugin-demo', label: 'Demo', icon: IconPuzzle, order: 200, route: '/plugin/demo' },
    ]
    render(<AndroidBottomNavigation activeTab="plugin-demo" items={items} onChange={onChange} />)
    expect(screen.getByRole('button', { name: 'Demo' }).getAttribute('aria-current')).toBe('page')
    fireEvent.click(screen.getByRole('button', { name: 'Demo' }))
    expect(onChange).toHaveBeenCalledWith('plugin-demo')
  })

  it('updates core navigation labels immediately when the language changes', async () => {
    render(<AndroidBottomNavigation activeTab="chat" onChange={vi.fn()} />)
    expect(screen.getByRole('navigation', { name: '主导航' })).toBeTruthy()

    await act(async () => {
      await i18n.changeLanguage('en')
    })

    expect(screen.getByRole('navigation', { name: 'Main navigation' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Chat' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Interactive' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Tasks' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Settings' })).toBeTruthy()
  })

  it('drives item opacity and icon color from the shared transition progress without remounting the icon', async () => {
    const progress = motionValue(0.25)
    const items = [
      { id: 'chat', label: '聊天', icon: IconPuzzle, order: 100, route: '/' },
      { id: 'settings', label: '设置', icon: IconPuzzle, order: 200, route: '/settings' },
    ]
    render(
      <AndroidBottomNavigation
        activeTab="chat"
        items={items}
        onChange={vi.fn()}
        transition={{ sourceIndex: 0, targetIndex: 1, progress, source: 'drag' }}
      />
    )

    const target = screen.getByRole('button', { name: '设置' })
    const content = target.querySelector('.yachiyo-bottom-nav-item-content') as HTMLElement
    const iconWrapper = target.querySelector('.yachiyo-bottom-nav-icon') as HTMLElement
    const initialSvg = target.querySelector('svg') as SVGElement
    const initialOpacity = Number(content.style.opacity)

    act(() => progress.set(0.8))

    await waitFor(() => expect(Number(content.style.opacity)).toBeGreaterThan(initialOpacity))
    await waitFor(() => expect(iconWrapper.style.color).toContain('--yachiyo-tab-active-icon-color'))
    expect(target.querySelector('svg')).toBe(initialSvg)
  })

  it('hosts one shared layoutId pill inside the active tab and hands off cleanly on tap or rotation', () => {
    const items = [
      { id: 'chat', label: '聊天', icon: IconPuzzle, order: 100, route: '/' },
      { id: 'settings', label: '设置', icon: IconPuzzle, order: 200, route: '/settings' },
    ]
    const progress = motionValue(0.3)
    const view = render(<AndroidBottomNavigation activeTab="chat" items={items} onChange={vi.fn()} reducedMotion={false} />)

    expect(view.container.querySelectorAll('.yachiyo-bottom-nav-lens')).toHaveLength(1)
    expect(screen.getByRole('button', { name: '聊天' }).getAttribute('data-pill-host')).toBe('true')
    expect(screen.getByRole('button', { name: '设置' }).getAttribute('data-pill-host')).toBeNull()

    // On tap transition, the pill immediately mounts inside the target slot for spring layout morphing.
    view.rerender(
      <AndroidBottomNavigation
        activeTab="chat"
        items={items}
        onChange={vi.fn()}
        reducedMotion={false}
        transition={{ sourceIndex: 0, targetIndex: 1, progress, source: 'tap' }}
      />
    )
    expect(view.container.querySelectorAll('.yachiyo-bottom-nav-lens')).toHaveLength(1)
    expect(screen.getByRole('button', { name: '设置' }).getAttribute('data-pill-host')).toBe('true')

    // Rotating to vertical rail preserves the single pill inside the active button.
    view.rerender(<AndroidBottomNavigation activeTab="settings" items={items} onChange={vi.fn()} vertical />)
    expect(view.container.querySelectorAll('.yachiyo-bottom-nav-lens')).toHaveLength(1)
    expect(screen.getByRole('button', { name: '设置' }).getAttribute('aria-current')).toBe('page')
    expect(screen.getByRole('button', { name: '设置' }).getAttribute('data-pill-host')).toBe('true')
    expect(screen.getByRole('navigation', { name: '主导航' }).getAttribute('data-orientation')).toBe('vertical')
  })

  it('keeps the reduced-motion lens stationary and unstretched until commit', () => {
    const presentationIndex = motionValue(0)
    const items = [
      { id: 'chat', label: '聊天', icon: IconPuzzle, order: 100, route: '/' },
      { id: 'settings', label: '设置', icon: IconPuzzle, order: 200, route: '/settings' },
    ]
    const { container } = render(
      <AndroidBottomNavigation
        activeTab="chat"
        items={items}
        onChange={vi.fn()}
        presentationIndex={presentationIndex}
        reducedMotion
      />
    )
    const lens = container.querySelector('.yachiyo-bottom-nav-lens') as HTMLElement
    const inner = container.querySelector('.yachiyo-bottom-nav-lens-inner') as HTMLElement

    expect(lens.style.transform).toBe('')
    expect(inner.style.transform).toBe('')
    act(() => presentationIndex.set(1))
    expect(lens.style.transform).toBe('')
    expect(inner.style.transform).toBe('')
  })

  it('applies subtle liquid swell on the inner capsule during live non-reduced transitions and clears it at rest', async () => {
    const progress = motionValue(0.5)
    const items = [
      { id: 'chat', label: '聊天', icon: IconPuzzle, order: 100, route: '/' },
      { id: 'settings', label: '设置', icon: IconPuzzle, order: 200, route: '/settings' },
    ]
    const view = render(
      <AndroidBottomNavigation
        activeTab="chat"
        items={items}
        onChange={vi.fn()}
        reducedMotion={false}
        transition={{ sourceIndex: 0, targetIndex: 1, progress, source: 'drag' }}
      />
    )
    const inner = view.container.querySelector('.yachiyo-bottom-nav-lens-inner') as HTMLElement
    // Volume-preserving liquid droplet stretch: elongates along X and compresses Y slightly.
    expect(inner.style.transform).toBe('scale3d(1.1600, 0.9400, 1)')

    act(() => progress.set(1))
    await waitFor(() => expect(inner.style.transform).toBe('scale3d(1.0000, 1.0000, 1)'))

    // Returning to idle must explicitly remove inline transform (zero Framer Motion stale transform leaks).
    view.rerender(<AndroidBottomNavigation activeTab="settings" items={items} onChange={vi.fn()} reducedMotion={false} />)
    const settledInner = view.container.querySelector('.yachiyo-bottom-nav-lens-inner') as HTMLElement
    expect(settledInner.style.transform).toBe('')
  })

  it('does not erase in-flight layoutId transform on unrelated re-renders during tap transitions', () => {
    const progress = motionValue(0.35)
    const items = [
      { id: 'chat', label: '聊天', icon: IconPuzzle, order: 100, route: '/' },
      { id: 'settings', label: '设置', icon: IconPuzzle, order: 200, route: '/settings' },
    ]
    const view = render(
      <AndroidBottomNavigation
        activeTab="chat"
        items={items}
        onChange={vi.fn()}
        reducedMotion={false}
        transition={{ sourceIndex: 0, targetIndex: 1, progress, source: 'tap' }}
      />
    )
    const pill = view.container.querySelector('.yachiyo-bottom-nav-lens') as HTMLElement
    pill.style.transform = 'translateX(-88px)'

    // Simulate an unrelated parent re-render (e.g. streaming token or route state update) while layoutId is flying.
    view.rerender(
      <AndroidBottomNavigation
        activeTab="chat"
        items={items}
        onChange={vi.fn()}
        reducedMotion={false}
        transition={{ sourceIndex: 0, targetIndex: 1, progress, source: 'tap' }}
      />
    )
    expect(pill.style.transform).toBe('translateX(-88px)')
  })

  it('shows a badge dot on the Settings tab when an app update is pending', () => {
    useUpdateStore.setState({ status: 'available', version: '0.0.33' })
    const { container } = render(<AndroidBottomNavigation activeTab="chat" onChange={vi.fn()} />)
    const settingsBtn = screen.getByRole('button', { name: '设置' })
    expect(settingsBtn.getAttribute('data-has-badge')).toBe('true')
    expect(container.querySelectorAll('.yachiyo-bottom-nav-badge-dot')).toHaveLength(1)
  })

  it('opens a portal Liquid Glass popover on 380ms long-press, highlights on drag-up, and executes quick actions', () => {
    vi.useFakeTimers()
    const runQuickAction = vi.fn()
    const onMenuState = vi.fn()
    const items = [
      { id: 'chat', label: '聊天', icon: IconPuzzle, order: 100, route: '/' },
      { id: 'settings', label: '设置', icon: IconPuzzle, order: 200, route: '/settings' },
    ]
    const { container } = render(
      <AndroidBottomNavigation
        activeTab="chat"
        items={items}
        onChange={vi.fn()}
        reducedMotion
        onQuickMenuStateChange={onMenuState}
        getQuickActions={(tab) =>
          tab === 'settings'
            ? [{ id: 'check-update', label: '检查软件更新', icon: <IconPuzzle size={16} />, onSelect: runQuickAction }]
            : []
        }
      />
    )

    const grid = container.querySelector('.yachiyo-bottom-nav-grid') as HTMLElement
    const settingsBtn = screen.getByRole('button', { name: '设置' })
    dispatchPointer(settingsBtn, 'pointerdown', { pointerId: 1, button: 0, clientX: 300, clientY: 800 })
    act(() => {
      vi.advanceTimersByTime(390)
    })

    const menu = document.body.querySelector('[role="menu"].yachiyo-dock-quick-menu') as HTMLElement | null
    expect(menu).not.toBeNull()
    expect(menu?.getAttribute('data-yachiyo-glass-surface')).toBe('popover')
    expect(menu?.getAttribute('data-yachiyo-glass-priority')).toBe('1')
    expect(menu?.getAttribute('data-yachiyo-tab-swipe')).toBe('block')

    const actionBtn = screen.getByRole('menuitem', { name: '检查软件更新' })
    vi.spyOn(actionBtn, 'getBoundingClientRect').mockReturnValue({
      left: 200,
      top: 660,
      right: 340,
      bottom: 704,
      width: 140,
      height: 44,
      x: 200,
      y: 660,
      toJSON: () => ({}),
    })

    // Drag up onto the menu item to highlight it (mounting the sliding pill), then release to execute.
    dispatchPointer(grid, 'pointermove', { pointerId: 1, clientX: 260, clientY: 682 })
    expect(actionBtn.getAttribute('data-highlighted')).toBe('true')
    expect(actionBtn.querySelector('.yachiyo-dock-quick-menu-highlight')).not.toBeNull()

    dispatchPointer(grid, 'pointerup', { pointerId: 1, clientX: 260, clientY: 682 })

    expect(runQuickAction).toHaveBeenCalledTimes(1)
    expect(onMenuState).toHaveBeenCalledWith(expect.objectContaining({ open: true }))
  })

  it('scrubs across tabs horizontally when dragging on the dock grid', () => {
    const onChange = vi.fn()
    const items = [
      { id: 'chat', label: '聊天', icon: IconPuzzle, order: 100, route: '/' },
      { id: 'settings', label: '设置', icon: IconPuzzle, order: 200, route: '/settings' },
    ]
    const { container } = render(
      <AndroidBottomNavigation activeTab="chat" items={items} onChange={onChange} reducedMotion={false} />
    )
    const grid = container.querySelector('.yachiyo-bottom-nav-grid') as HTMLElement
    vi.spyOn(grid, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 760,
      right: 360,
      bottom: 824,
      width: 360,
      height: 64,
      x: 0,
      y: 760,
      toJSON: () => ({}),
    })

    const chatBtn = screen.getByRole('button', { name: '聊天' })
    dispatchPointer(chatBtn, 'pointerdown', { pointerId: 2, button: 0, clientX: 60, clientY: 790 })
    dispatchPointer(grid, 'pointermove', { pointerId: 2, clientX: 280, clientY: 790 })
    dispatchPointer(grid, 'pointerup', { pointerId: 2, clientX: 280, clientY: 790 })

    expect(onChange).toHaveBeenCalledWith('settings')
  })

  it('ignores duplicate Android contextmenu events once the long-press menu is already open and prevents backdrop click-through (P1-5)', async () => {
    vi.useFakeTimers()
    const onMenuState = vi.fn()
    const items = [
      { id: 'chat', label: '聊天', icon: IconPuzzle, order: 100, route: '/' },
      { id: 'settings', label: '设置', icon: IconPuzzle, order: 200, route: '/settings' },
    ]
    const { container } = render(
      <AndroidBottomNavigation
        activeTab="chat"
        items={items}
        onChange={vi.fn()}
        reducedMotion
        onQuickMenuStateChange={onMenuState}
        getQuickActions={(tab) =>
          tab === 'settings'
            ? [{ id: 'check-update', label: '检查软件更新', icon: <IconPuzzle size={16} />, onSelect: vi.fn() }]
            : []
        }
      />
    )

    const nav = container.querySelector('.yachiyo-bottom-nav') as HTMLElement
    const settingsBtn = screen.getByRole('button', { name: '设置' })
    dispatchPointer(settingsBtn, 'pointerdown', { pointerId: 3, button: 0, clientX: 300, clientY: 800 })
    act(() => {
      vi.advanceTimersByTime(390)
    })
    // Allow safety timer / animation to settle transitioning -> false.
    act(() => {
      vi.advanceTimersByTime(400)
    })
    onMenuState.mockClear()

    // Android WebView fires contextmenu ~500ms into a long press: must preventDefault without re-opening or re-stalling transitioning.
    const ctxEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    fireEvent(settingsBtn, ctxEvent)
    expect(ctxEvent.defaultPrevented).toBe(true)
    expect(onMenuState).not.toHaveBeenCalledWith(expect.objectContaining({ transitioning: true }))

    // Backdrop pointerdown must NOT dismiss before click (zero click-through on reduced motion / slow tap).
    const backdrop = document.body.querySelector('.yachiyo-dock-quick-menu-backdrop') as HTMLElement
    expect(backdrop).not.toBeNull()
    const pdEvent = new PointerEventMock('pointerdown', { bubbles: true, cancelable: true, pointerId: 4, button: 0 })
    fireEvent(backdrop, pdEvent)
    expect(pdEvent.defaultPrevented).toBe(true)
    expect(nav.getAttribute('data-menu-open')).toBe('true')
    expect(document.body.querySelector('[role="menu"].yachiyo-dock-quick-menu')).not.toBeNull()

    // Click on backdrop dismisses cleanly and unmounts after Framer Motion exit completes.
    vi.useRealTimers()
    fireEvent.click(backdrop)
    expect(nav.getAttribute('data-menu-open')).toBeNull()
    expect(onMenuState).toHaveBeenCalledWith(expect.objectContaining({ open: false }))
    await waitFor(() => {
      expect(document.body.querySelector('[role="menu"].yachiyo-dock-quick-menu')).toBeNull()
    })
  })
})
