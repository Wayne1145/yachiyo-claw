/**
 * @vitest-environment jsdom
 */
import { IconPuzzle } from '@tabler/icons-react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { motionValue } from 'framer-motion'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import { AndroidBottomNavigation } from './AndroidBottomNavigation'

describe('AndroidBottomNavigation', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('zh-Hans')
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
    expect(inner.style.transform).toBe('scale3d(1.0700, 1.0350, 1)')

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
})
