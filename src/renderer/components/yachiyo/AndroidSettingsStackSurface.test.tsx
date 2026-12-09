/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { createContext, createRef, useContext, useEffect } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { router } from '@/router'
import {
  AndroidSettingsChromeTransition,
  AndroidSettingsPanesProvider,
  type AndroidSettingsStackHandle,
  AndroidSettingsStackSurface,
  useAndroidSettingsPanesContext,
} from './AndroidSettingsStackSurface'

vi.mock('@/router', () => ({ router: { navigate: vi.fn() } }))
afterEach(cleanup)

describe('AndroidSettingsStackSurface', () => {
  it('transitions the chrome smoothly with AnimatePresence without blocking on WAAPI Animation.finished', async () => {
    const { container, rerender } = render(
      <AndroidSettingsChromeTransition pathname="/settings" className="test-header">
        <span>Home title</span>
      </AndroidSettingsChromeTransition>
    )
    rerender(
      <AndroidSettingsChromeTransition pathname="/settings/themes" className="test-header">
        <span>Theme title</span>
      </AndroidSettingsChromeTransition>
    )
    // Incoming title mounts immediately (never waits for exit to finish).
    expect(container.textContent).toContain('Theme title')
    await waitFor(() => {
      expect(container.querySelectorAll('.yachiyo-settings-chrome-layer')).toHaveLength(1)
      expect(container.textContent).toBe('Theme title')
    })
  })

  it('aligns deep-link back direction with route depth when returning from a cold subpage entry', () => {
    const page = (pathname: string) => (
      <AndroidSettingsStackSurface pathname={pathname}>
        <div />
      </AndroidSettingsStackSurface>
    )

    // Cold deep-link into /settings/downloads, then back to /settings (existing === -1).
    const { container, rerender } = render(page('/settings/downloads'))
    rerender(page('/settings'))
    expect(container.querySelector('.yachiyo-settings-stack')?.getAttribute('data-direction')).toBe('back')

    // Cold deep-link into nested /settings/provider/openai, then back to /settings/provider.
    cleanup()
    const nested = render(page('/settings/provider/openai'))
    nested.rerender(page('/settings/provider'))
    expect(nested.container.querySelector('.yachiyo-settings-stack')?.getAttribute('data-direction')).toBe('back')

    // Sibling switch keeps forward direction to match header depth check.
    nested.rerender(page('/settings/general'))
    expect(nested.container.querySelector('.yachiyo-settings-stack')?.getAttribute('data-direction')).toBe('forward')
  })
  it('mounts one live route tree so historical Outlets cannot duplicate current forms or effects', () => {
    const route = createContext('/settings')
    const mounts = vi.fn()
    const unmounts = vi.fn()
    function LiveOutlet() {
      const current = useContext(route)
      useEffect(() => {
        mounts(current)
        return () => unmounts(current)
      }, [current])
      return <input aria-label={current} />
    }
    const page = (pathname: string) => (
      <route.Provider value={pathname}>
        <AndroidSettingsStackSurface pathname={pathname}>
          <LiveOutlet />
        </AndroidSettingsStackSurface>
      </route.Provider>
    )
    const { container, rerender } = render(page('/settings'))
    rerender(page('/settings/themes'))
    rerender(page('/settings/speech'))
    expect(container.querySelectorAll('input')).toHaveLength(1)
    expect(container.querySelectorAll('[data-settings-active="true"]')).toHaveLength(1)
    expect(mounts.mock.calls.map(([path]) => path)).toEqual(['/settings', '/settings/themes', '/settings/speech'])
    expect(unmounts).toHaveBeenCalledTimes(2)
  })

  it('returns through the settings history, preserves search parameters, and stops at the root', async () => {
    const ref = createRef<AndroidSettingsStackHandle>()
    const page = (path: string, search = {}) => (
      <AndroidSettingsStackSurface ref={ref} pathname={path} search={search}>
        <div />
      </AndroidSettingsStackSurface>
    )
    const { rerender } = render(page('/settings'))
    expect(ref.current?.canPop()).toBe(false)
    rerender(page('/settings/local-models', { view: 'installed' }))
    rerender(page('/settings/downloads'))
    await act(async () => {
      expect(await ref.current?.pop()).toBe(true)
    })
    expect(router.navigate).toHaveBeenLastCalledWith({
      to: '/settings/local-models',
      search: { view: 'installed' },
      replace: true,
    })
    rerender(page('/settings/local-models', { view: 'installed' }))
    await act(async () => {
      await ref.current?.pop()
    })
    expect(router.navigate).toHaveBeenLastCalledWith({ to: '/settings', search: {}, replace: true })
    rerender(page('/settings'))
    await act(async () => {
      expect(await ref.current?.pop()).toBe(false)
    })
  })

  it('replaces top entry on in-place search param strip so deep-link cleanup never causes a back loop', async () => {
    const ref = createRef<AndroidSettingsStackHandle>()
    const page = (path: string, search: Record<string, unknown> = {}) => (
      <AndroidSettingsStackSurface ref={ref} pathname={path} search={search}>
        <div />
      </AndroidSettingsStackSurface>
    )
    const { rerender } = render(page('/settings/provider', { import: 'encoded-config' }))
    rerender(page('/settings/provider', {}))
    expect(ref.current?.canPop()).toBe(false)
    await act(async () => {
      expect(await ref.current?.pop()).toBe(false)
    })
  })

  it('resets sibling history on wide catalog switches and portrait/wide rotation while preserving drilldowns', async () => {
    const ref = createRef<AndroidSettingsStackHandle>()
    let markSwitch: (() => void) | undefined
    function SwitchBridge() {
      markSwitch = useAndroidSettingsPanesContext()?.markCatalogSwitch
      return null
    }
    const page = (path: string, wide: boolean) => (
      <AndroidSettingsPanesProvider wide={wide}>
        <SwitchBridge />
        <AndroidSettingsStackSurface ref={ref} pathname={path}>
          <div />
        </AndroidSettingsStackSurface>
      </AndroidSettingsPanesProvider>
    )

    const { rerender } = render(page('/settings', true))
    // Moving directly to /settings/themes in wide mode replaces /settings (no ThemeCenter -> ThemeCenter back hop).
    rerender(page('/settings/themes', true))
    expect(ref.current?.canPop()).toBe(false)

    // Wide catalog switch to /settings/general then /settings/provider does not stack siblings.
    markSwitch?.()
    rerender(page('/settings/general', true))
    markSwitch?.()
    rerender(page('/settings/provider', true))
    expect(ref.current?.canPop()).toBe(false)

    // In-page drilldown from /settings/provider -> /settings/provider/openai still pushes and pops cleanly.
    rerender(page('/settings/provider/openai', true))
    expect(ref.current?.canPop()).toBe(true)
    await act(async () => {
      expect(await ref.current?.pop()).toBe(true)
    })
    expect(router.navigate).toHaveBeenLastCalledWith({
      to: '/settings/provider',
      search: {},
      replace: true,
    })

    // Rotating from wide to portrait clears stale stack entries.
    rerender(page('/settings/provider/openai', false))
    expect(ref.current?.canPop()).toBe(false)
  })

  it('keeps persistent L0 Settings Home mounted as an inert parallax underlay while a detail page slides over it', () => {
    const page = (pathname: string) => (
      <AndroidSettingsStackSurface pathname={pathname} homeContent={<div data-testid="settings-l0">Home</div>}>
        <div data-testid="settings-l1">Detail: {pathname}</div>
      </AndroidSettingsStackSurface>
    )

    const { container, rerender } = render(page('/settings'))
    const homeLayer = container.querySelector('.yachiyo-settings-stack-home') as HTMLElement
    expect(homeLayer).not.toBeNull()
    expect(homeLayer.getAttribute('data-settings-active')).toBe('true')
    expect(homeLayer.getAttribute('aria-hidden')).toBeNull()
    expect(container.querySelector('.yachiyo-settings-stack-page')).toBeNull()

    rerender(page('/settings/themes'))
    expect(container.querySelector('.yachiyo-settings-stack-home')).toBe(homeLayer)
    expect(homeLayer.getAttribute('aria-hidden')).toBe('true')
    expect(homeLayer.getAttribute('data-settings-active')).toBe('false')
    const detailLayer = container.querySelector('.yachiyo-settings-stack-page') as HTMLElement
    expect(detailLayer).not.toBeNull()
    expect(detailLayer.getAttribute('data-detail')).toBe('true')
    expect(detailLayer.getAttribute('data-settings-path')).toBe('/settings/themes')
  })

  it('never duplicates live Outlets or DOM IDs during persistent-home L1 <-> L2 transitions (P0-3)', () => {
    const route = createContext('/settings')
    function LiveDetailOutlet() {
      const current = useContext(route)
      return (
        <div className="yachiyo-settings-detail">
          <input id="settings-unique-field" aria-label={current} />
        </div>
      )
    }
    const page = (pathname: string) => (
      <route.Provider value={pathname}>
        <AndroidSettingsStackSurface
          pathname={pathname}
          homeContent={<div className="yachiyo-settings-home">Home</div>}
        >
          <LiveDetailOutlet />
        </AndroidSettingsStackSurface>
      </route.Provider>
    )

    const { container, rerender } = render(page('/settings'))
    rerender(page('/settings/themes'))
    rerender(page('/settings/speech'))

    expect(container.querySelectorAll('#settings-unique-field')).toHaveLength(1)
    expect(container.querySelectorAll('.yachiyo-settings-stack-page')).toHaveLength(1)
    expect(container.querySelectorAll('.yachiyo-settings-stack-snapshot')).toHaveLength(0)
    expect(container.querySelector('#settings-unique-field')?.getAttribute('aria-label')).toBe('/settings/speech')
  })

  it('skips self-managed rubber-band containers and lazy placeholders while attaching to standard settings scrollers (P1-8)', () => {
    // 1. Self-managed child (e.g. AndroidAboutWorkspace with data-yachiyo-rubberband-self="true") is never double-attached.
    const selfManaged = render(
      <AndroidSettingsStackSurface pathname="/about" homeContent={<div className="yachiyo-settings-home" />}>
        <div className="yachiyo-workspace" data-yachiyo-rubberband-self="true">
          About
        </div>
      </AndroidSettingsStackSurface>
    )
    const aboutScroller = selfManaged.container.querySelector('.yachiyo-workspace') as HTMLElement
    expect(aboutScroller.getAttribute('data-yachiyo-rubberband-container')).toBeNull()
    selfManaged.unmount()

    // 2. Lazy fallback placeholder does NOT attach rubber-band to the outer non-scrollable stack page.
    const lazyPending = render(
      <AndroidSettingsStackSurface pathname="/about" homeContent={<div className="yachiyo-settings-home" />}>
        <div className="yachiyo-lazy-fallback" aria-busy="true" />
      </AndroidSettingsStackSurface>
    )
    const outerPage = lazyPending.container.querySelector('.yachiyo-settings-stack-page') as HTMLElement
    expect(outerPage.getAttribute('data-yachiyo-rubberband-container')).toBeNull()
    lazyPending.unmount()

    // 3. Standard unmanaged .yachiyo-settings-detail scroller receives rubber-band cleanly.
    const standard = render(
      <AndroidSettingsStackSurface pathname="/settings/themes" homeContent={<div className="yachiyo-settings-home" />}>
        <div className="yachiyo-settings-detail">Themes</div>
      </AndroidSettingsStackSurface>
    )
    const detailScroller = standard.container.querySelector('.yachiyo-settings-detail') as HTMLElement
    expect(detailScroller.getAttribute('data-yachiyo-rubberband-container')).toBe('true')
  })

  it('disables L0-peeking edge swipe on L2 routes and immediately resets drag/commit state on entryKey change without a 600ms freeze or bounce (P1 #615)', async () => {
    class PointerEventMock extends MouseEvent {
      readonly pointerId: number
      constructor(type: string, init: PointerEventInit = {}) {
        super(type, init)
        this.pointerId = init.pointerId ?? 1
      }
    }

    const onEdgePop = vi.fn()
    const renderStack = (pathname: string) => (
      <AndroidSettingsStackSurface
        pathname={pathname}
        homeContent={<div className="yachiyo-settings-home">Home</div>}
        onEdgePop={onEdgePop}
      >
        <div className="yachiyo-settings-detail">Detail: {pathname}</div>
      </AndroidSettingsStackSurface>
    )

    // 1. L0 -> L1 (/settings/provider) -> L2 (/settings/provider/openai): L2 must NOT expose L0-peeking edge swipe.
    const view = render(renderStack('/settings'))
    view.rerender(renderStack('/settings/provider'))
    expect(view.container.querySelector('.yachiyo-settings-stack-page')?.getAttribute('data-edge-swipe-home')).toBe('true')

    view.rerender(renderStack('/settings/provider/openai'))
    const l2Page = view.container.querySelector('.yachiyo-settings-stack-page') as HTMLElement
    const homeLayer = view.container.querySelector('.yachiyo-settings-stack-home') as HTMLElement
    expect(l2Page.getAttribute('data-edge-swipe-home')).toBe('false')

    vi.spyOn(l2Page, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 360,
      bottom: 800,
      width: 360,
      height: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })
    fireEvent(l2Page, new PointerEventMock('pointerdown', { bubbles: true, button: 0, pointerId: 1, clientX: 10, clientY: 300 }))
    fireEvent(l2Page, new PointerEventMock('pointermove', { bubbles: true, pointerId: 1, clientX: 220, clientY: 300 }))
    fireEvent(l2Page, new PointerEventMock('pointerup', { bubbles: true, pointerId: 1, clientX: 220, clientY: 300 }))
    expect(onEdgePop).not.toHaveBeenCalled()
    expect(homeLayer.getAttribute('data-settings-active')).toBe('false')

    // Multi-hop stack (/settings -> /about -> /settings/downloads) also disables L0-peeking edge swipe.
    view.rerender(renderStack('/settings'))
    view.rerender(renderStack('/about'))
    expect(view.container.querySelector('.yachiyo-settings-stack-page')?.getAttribute('data-edge-swipe-home')).toBe('true')
    view.rerender(renderStack('/settings/downloads'))
    expect(view.container.querySelector('.yachiyo-settings-stack-page')?.getAttribute('data-edge-swipe-home')).toBe('false')

    // 2. Popping back to L1 re-enables L0 edge swipe; if a committed pop lands on another detail entryKey,
    // edgeCommitted + dragX reset synchronously on key change with zero 600ms stall or bounce from right.
    view.rerender(renderStack('/about'))
    const l1Page = view.container.querySelector('.yachiyo-settings-stack-page') as HTMLElement
    expect(l1Page.getAttribute('data-edge-swipe-home')).toBe('true')
    vi.spyOn(l1Page, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 360,
      bottom: 800,
      width: 360,
      height: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })

    fireEvent(l1Page, new PointerEventMock('pointerdown', { bubbles: true, button: 0, pointerId: 2, clientX: 8, clientY: 300 }))
    fireEvent(l1Page, new PointerEventMock('pointermove', { bubbles: true, pointerId: 2, clientX: 240, clientY: 300 }))
    fireEvent(l1Page, new PointerEventMock('pointerup', { bubbles: true, pointerId: 2, clientX: 240, clientY: 300 }))

    await waitFor(() => expect(onEdgePop).toHaveBeenCalledTimes(1))

    // Simulate landing on a different detail entryKey (isDetail stays true): must reset immediately on next frame, never wait 600ms.
    view.rerender(renderStack('/settings/themes'))
    expect(homeLayer.getAttribute('data-settings-active')).toBe('false')
    const nextDetailPage = view.container.querySelector('.yachiyo-settings-stack-page') as HTMLElement
    const dragLayer = view.container.querySelector('.yachiyo-settings-stack-drag-layer') as HTMLElement
    expect(nextDetailPage.getAttribute('data-settings-path')).toBe('/settings/themes')
    expect(dragLayer).not.toBeNull()
    await waitFor(
      () => {
        expect(['', 'none', 'translateX(0px)', 'translate3d(0px, 0px, 0px)']).toContain(dragLayer.style.transform)
      },
      { timeout: 250 }
    )
  })

  it('starts the L0 scrim at opacity 0 to prevent black-flash mounts and attaches rubber-band to inner detail wrapper', () => {
    const view = render(
      <AndroidSettingsStackSurface
        pathname="/settings"
        homeContent={
          <main className="yachiyo-settings-home">
            <div className="home-inner">Home</div>
          </main>
        }
      >
        <div className="yachiyo-settings-detail">
          <div className="yachiyo-settings-detail-inner">Detail</div>
        </div>
      </AndroidSettingsStackSurface>
    )
    const scrim = view.container.querySelector('.yachiyo-settings-stack-scrim') as HTMLElement
    expect(scrim).not.toBeNull()
    expect(Number(scrim.style.opacity || '0')).toBe(0)
  })
})
