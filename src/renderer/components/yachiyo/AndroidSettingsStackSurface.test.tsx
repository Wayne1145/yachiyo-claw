/** @vitest-environment jsdom */
import { act, cleanup, render, waitFor } from '@testing-library/react'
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
})
