/** @vitest-environment jsdom */

import { act, render } from '@testing-library/react'
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { NativeLiquidGlassCapabilities } from '@/platform/native/yachiyo_liquid_glass'
import { AndroidNativeLiquidGlassRegionSync } from './AndroidAppShell'
import { AndroidPagerGestureLockProvider } from './android-pager-gesture-lock'
import {
  createNativeLiquidGlassRegionTracker,
  measureNativeLiquidGlassChrome,
  shouldTrackNativeLiquidGlassRegions,
} from './liquid-glass-regions'

const bridgeState = vi.hoisted(() => ({
  native: true,
  platform: 'android',
  setNativeLiquidGlassRegions: vi.fn(),
  clearNativeLiquidGlassRegions: vi.fn(),
}))

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: vi.fn(() => bridgeState.native),
    getPlatform: vi.fn(() => bridgeState.platform),
  },
  registerPlugin: vi.fn(() => ({
    getCapabilities: vi.fn(),
    configureOverlay: vi.fn(),
    setRegions: vi.fn(),
    clearRegions: vi.fn(),
  })),
}))

vi.mock('@/platform/native/yachiyo_liquid_glass', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/platform/native/yachiyo_liquid_glass')>()
  return {
    ...actual,
    setNativeLiquidGlassRegions: bridgeState.setNativeLiquidGlassRegions,
    clearNativeLiquidGlassRegions: bridgeState.clearNativeLiquidGlassRegions,
  }
})

const AGSL_CAPS: NativeLiquidGlassCapabilities = {
  tier: 'HARDWARE_AGSL',
  supportsAgsl: true,
  supportsRenderEffect: true,
  supportsCrossWindowBlur: true,
  apiLevel: 35,
  recommendedQuality: 'full',
  powerSaveMode: false,
  reducedMotion: false,
  thermalThrottled: false,
  shaderVersion: 'agsl-specular-rim-v2',
}

const BLUR_CAPS: NativeLiquidGlassCapabilities = {
  ...AGSL_CAPS,
  tier: 'HARDWARE_BLUR',
  supportsAgsl: false,
  supportsRenderEffect: true,
  apiLevel: 31,
  recommendedQuality: 'balanced',
  shaderVersion: '',
}

const FALLBACK_CAPS: NativeLiquidGlassCapabilities = {
  ...AGSL_CAPS,
  tier: 'SURFACE_FALLBACK',
  supportsAgsl: false,
  supportsRenderEffect: false,
  supportsCrossWindowBlur: false,
  apiLevel: 30,
  recommendedQuality: 'balanced',
  shaderVersion: '',
}

function mockRect(el: Element, rect: { left: number; top: number; width: number; height: number }): void {
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      x: rect.left,
      y: rect.top,
      toJSON: () => ({}),
    }),
  })
}

function buildShellFixture(): {
  shell: HTMLDivElement
  navGrid: HTMLDivElement
  headerDrawer: HTMLDivElement
  headerTools: HTMLDivElement
  agentDisclosure: HTMLDivElement
  composer: HTMLDivElement
} {
  const shell = document.createElement('div')
  shell.className = 'yachiyo-mobile-shell'

  const headerDrawer = document.createElement('div')
  headerDrawer.className = 'yachiyo-mobile-header-drawer'
  mockRect(headerDrawer, { left: 0, top: 0, width: 390, height: 112 })

  const header = document.createElement('header')
  header.className = 'yachiyo-mobile-header'
  const headerTools = document.createElement('div')
  headerTools.className = 'yachiyo-mobile-conversation-tools'
  headerTools.style.borderRadius = '999px'
  mockRect(headerTools, { left: 230, top: 44, width: 148, height: 48 })
  header.appendChild(headerTools)

  const agentDisclosure = document.createElement('div')
  agentDisclosure.className = 'yachiyo-agent-disclosure'
  agentDisclosure.style.borderRadius = '22px'
  mockRect(agentDisclosure, { left: 12, top: 96, width: 366, height: 44 })
  header.appendChild(agentDisclosure)

  headerDrawer.appendChild(header)
  shell.appendChild(headerDrawer)

  const composer = document.createElement('div')
  composer.className = 'yachiyo-chat-composer-surface'
  composer.style.borderRadius = '28px'
  mockRect(composer, { left: 12, top: 640, width: 366, height: 100 })
  shell.appendChild(composer)

  const nav = document.createElement('nav')
  nav.className = 'yachiyo-bottom-nav'
  const navGrid = document.createElement('div')
  navGrid.className = 'yachiyo-bottom-nav-grid'
  navGrid.style.borderRadius = '999px'
  mockRect(navGrid, { left: 10, top: 756, width: 370, height: 64 })
  nav.appendChild(navGrid)
  shell.appendChild(nav)

  document.body.appendChild(shell)
  return { shell, navGrid, headerDrawer, headerTools, agentDisclosure, composer }
}

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = []
  readonly callback: ResizeObserverCallback
  readonly observed = new Set<Element>()
  disconnected = false

  constructor(callback: ResizeObserverCallback) {
    this.callback = callback
    FakeResizeObserver.instances.push(this)
  }

  observe(target: Element): void {
    this.observed.add(target)
  }

  unobserve(target: Element): void {
    this.observed.delete(target)
  }

  disconnect(): void {
    this.disconnected = true
    this.observed.clear()
  }

  trigger(): void {
    if (!this.disconnected) this.callback([], this as unknown as ResizeObserver)
  }
}

describe('Android Native Liquid Glass Region Tracker', () => {
  let nextRafId = 1
  let pendingRafs: Map<number, FrameRequestCallback>
  let cancelledRafIds: number[]
  let visualViewportListeners: Map<string, Set<EventListener>>
  let visualViewportState: {
    width: number
    height: number
    offsetLeft: number
    offsetTop: number
    scale: number
  }

  function flushNextRaf(): void {
    const entries = Array.from(pendingRafs.entries())
    pendingRafs.clear()
    for (const [, cb] of entries) {
      cb(performance.now())
    }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.useRealTimers()
    document.body.innerHTML = ''
    delete document.documentElement.dataset.yachiyoNativeGlassRegions
    bridgeState.native = true
    bridgeState.platform = 'android'
    bridgeState.setNativeLiquidGlassRegions.mockResolvedValue({
      applied: true,
      regionCount: 1,
      activeTier: 'HARDWARE_AGSL',
    })
    bridgeState.clearNativeLiquidGlassRegions.mockResolvedValue({ cleared: true })

    nextRafId = 1
    pendingRafs = new Map()
    cancelledRafIds = []
    visualViewportListeners = new Map()
    visualViewportState = {
      width: 390,
      height: 844,
      offsetLeft: 0,
      offsetTop: 0,
      scale: 1,
    }
    FakeResizeObserver.instances = []

    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextRafId++
      pendingRafs.set(id, cb)
      return id
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      cancelledRafIds.push(id)
      pendingRafs.delete(id)
    })
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 })
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 })
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: {
        get width() {
          return visualViewportState.width
        },
        get height() {
          return visualViewportState.height
        },
        get offsetLeft() {
          return visualViewportState.offsetLeft
        },
        get offsetTop() {
          return visualViewportState.offsetTop
        },
        get scale() {
          return visualViewportState.scale
        },
        addEventListener: (type: string, listener: EventListener) => {
          const set = visualViewportListeners.get(type) ?? new Set()
          set.add(listener)
          visualViewportListeners.set(type, set)
        },
        removeEventListener: (type: string, listener: EventListener) => {
          visualViewportListeners.get(type)?.delete(listener)
        },
      },
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    document.body.innerHTML = ''
    delete document.documentElement.dataset.yachiyoNativeGlassRegions
  })

  it('enables tracking only on native Android in flow-glass non-reduced hardware modes', () => {
    expect(
      shouldTrackNativeLiquidGlassRegions({
        activeAppearance: 'flow-glass',
        quality: 'full',
        capabilities: AGSL_CAPS,
      })
    ).toBe(true)

    expect(
      shouldTrackNativeLiquidGlassRegions({
        activeAppearance: 'flow-glass',
        quality: 'balanced',
        capabilities: BLUR_CAPS,
      })
    ).toBe(true)

    expect(
      shouldTrackNativeLiquidGlassRegions({
        activeAppearance: 'moon-paper',
        quality: 'full',
        capabilities: AGSL_CAPS,
      })
    ).toBe(false)

    expect(
      shouldTrackNativeLiquidGlassRegions({
        activeAppearance: 'flow-glass',
        quality: 'reduced',
        capabilities: AGSL_CAPS,
      })
    ).toBe(false)

    expect(
      shouldTrackNativeLiquidGlassRegions({
        activeAppearance: 'flow-glass',
        quality: 'full',
        capabilities: FALLBACK_CAPS,
      })
    ).toBe(false)

    bridgeState.native = false
    bridgeState.platform = 'web'
    expect(
      shouldTrackNativeLiquidGlassRegions({
        activeAppearance: 'flow-glass',
        quality: 'full',
        capabilities: AGSL_CAPS,
      })
    ).toBe(false)
  })

  it('measures real floating Flow Glass chrome capsules with visualViewport offsets and pinch-zoom suppression', () => {
    const { shell, navGrid, composer } = buildShellFixture()

    const { regions } = measureNativeLiquidGlassChrome({ root: shell, windowRef: window })

    expect(regions).toEqual([
      { id: 'nav', x: 10, y: 756, width: 370, height: 64, cornerRadius: 32, shape: 'capsule', role: 'nav' },
      { id: 'header-tools', x: 230, y: 44, width: 148, height: 48, cornerRadius: 24, shape: 'capsule', role: 'header' },
      { id: 'header-agent', x: 12, y: 96, width: 366, height: 44, cornerRadius: 22, shape: 'capsule', role: 'header' },
      { id: 'composer', x: 12, y: 640, width: 366, height: 100, cornerRadius: 28, shape: 'rounded-rect', role: 'composer' },
    ])

    // Visual viewport offset shifts layout-viewport rects into visible WebView viewport coordinates.
    visualViewportState.offsetLeft = 6
    visualViewportState.offsetTop = 40
    const offsetMeasured = measureNativeLiquidGlassChrome({ root: shell, windowRef: window })
    expect(offsetMeasured.regions.find((region) => region.id === 'composer')).toEqual({
      id: 'composer',
      x: 6,
      y: 600,
      width: 366,
      height: 100,
      cornerRadius: 28,
      shape: 'rounded-rect',
      role: 'composer',
    })

    // Pinch-zoomed WebView suspends unscaled native rims completely.
    visualViewportState.scale = 1.35
    expect(measureNativeLiquidGlassChrome({ root: shell, windowRef: window }).regions).toEqual([])
    visualViewportState.scale = 1
    visualViewportState.offsetLeft = 0
    visualViewportState.offsetTop = 0

    // Landscape rail nav uses 22px rounded-rect geometry; compact single-line composer resolves to capsule.
    navGrid.style.borderRadius = '22px'
    mockRect(navGrid, { left: 4, top: 80, width: 58, height: 220 })
    mockRect(composer, { left: 80, top: 300, width: 300, height: 56 })

    const landscape = measureNativeLiquidGlassChrome({ root: shell, windowRef: window })
    expect(landscape.regions.find((region) => region.id === 'nav')).toEqual({
      id: 'nav',
      x: 4,
      y: 80,
      width: 58,
      height: 220,
      cornerRadius: 22,
      shape: 'rounded-rect',
      role: 'nav',
    })
    expect(landscape.regions.find((region) => region.id === 'composer')).toEqual({
      id: 'composer',
      x: 80,
      y: 300,
      width: 300,
      height: 56,
      cornerRadius: 28,
      shape: 'capsule',
      role: 'composer',
    })
  })

  it('measures painted header drawer fallback and skips inner chat composer inside task panel or inert layers', () => {
    const shell = document.createElement('div')
    shell.className = 'yachiyo-mobile-shell'

    const paintedHeader = document.createElement('div')
    paintedHeader.className = 'yachiyo-mobile-header-drawer'
    paintedHeader.style.borderRadius = '24px'
    mockRect(paintedHeader, { left: 12, top: 44, width: 366, height: 48 })
    shell.appendChild(paintedHeader)

    const taskPanel = document.createElement('div')
    taskPanel.className = 'yachiyo-task-composer-panel'
    taskPanel.style.borderRadius = '28px'
    mockRect(taskPanel, { left: 12, top: 610, width: 366, height: 120 })
    const innerComposer = document.createElement('div')
    innerComposer.className = 'yachiyo-chat-composer-surface'
    mockRect(innerComposer, { left: 16, top: 620, width: 358, height: 90 })
    taskPanel.appendChild(innerComposer)
    shell.appendChild(taskPanel)

    const previewTarget = document.createElement('div')
    previewTarget.className = 'yachiyo-main-tab-page-target'
    previewTarget.setAttribute('aria-hidden', 'true')
    const ghostComposer = document.createElement('div')
    ghostComposer.className = 'yachiyo-chat-composer-surface'
    mockRect(ghostComposer, { left: 12, top: 640, width: 366, height: 100 })
    previewTarget.appendChild(ghostComposer)
    shell.appendChild(previewTarget)

    document.body.appendChild(shell)

    const { regions } = measureNativeLiquidGlassChrome({ root: shell, windowRef: window })
    expect(regions).toEqual([
      { id: 'header', x: 12, y: 44, width: 366, height: 48, cornerRadius: 24, shape: 'capsule', role: 'header' },
      { id: 'composer', x: 12, y: 610, width: 366, height: 120, cornerRadius: 28, shape: 'rounded-rect', role: 'composer' },
    ])
  })

  it('coalesces rAF syncs, suppresses identical rects, and hides native rims during IME viewport animation until settled', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { shell, composer } = buildShellFixture()
    const setRegions = vi.fn().mockResolvedValue({ applied: true, regionCount: 4, activeTier: 'HARDWARE_AGSL' })
    const clearRegions = vi.fn().mockResolvedValue({ cleared: true })

    const tracker = createNativeLiquidGlassRegionTracker({
      root: shell,
      viewportSettleMs: 160,
      setRegions,
      clearRegions,
    })

    // Multiple sync requests before rAF fires coalesce into one frame.
    tracker.scheduleSync()
    FakeResizeObserver.instances[0]?.trigger()
    expect(pendingRafs.size).toBe(1)
    expect(setRegions).not.toHaveBeenCalled()

    flushNextRaf()
    expect(setRegions).toHaveBeenCalledTimes(1)
    expect(document.documentElement.dataset.yachiyoNativeGlassRegions).toBe('active')

    // Sub-0.2px float jitter must not emit another Capacitor call.
    mockRect(composer, { left: 12.1, top: 640.08, width: 366, height: 100 })
    FakeResizeObserver.instances[0]?.trigger()
    flushNextRaf()
    expect(setRegions).toHaveBeenCalledTimes(1)

    // Active IME resize immediately clears native rims (zero 1-3 frame lag), then re-syncs once settled.
    mockRect(composer, { left: 12, top: 380, width: 366, height: 100 })
    for (const listener of visualViewportListeners.get('resize') ?? []) listener(new Event('resize'))
    expect(clearRegions).toHaveBeenCalledTimes(1)
    expect(document.documentElement.dataset.yachiyoNativeGlassRegions).toBeUndefined()
    expect(pendingRafs.size).toBe(0)

    // Still animating at 100ms -> stays hidden until 160ms settle completes.
    vi.advanceTimersByTime(100)
    expect(setRegions).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(60)
    expect(pendingRafs.size).toBe(1)
    flushNextRaf()
    expect(setRegions).toHaveBeenCalledTimes(2)
    expect(setRegions.mock.calls[1]?.[0]?.find((r: { id: string }) => r.id === 'composer')?.y).toBe(380)
    expect(document.documentElement.dataset.yachiyoNativeGlassRegions).toBe('active')

    tracker.stop()
  })

  it('scopes MutationObservers strictly away from streaming .msg-content and .yachiyo-message-list', async () => {
    const { shell } = buildShellFixture()
    const messageList = document.createElement('div')
    messageList.className = 'yachiyo-message-list'
    const msgContent = document.createElement('div')
    msgContent.className = 'msg-content'
    messageList.appendChild(msgContent)
    shell.appendChild(messageList)

    const observedTargets: Array<{ target: Node; subtree?: boolean }> = []
    const originalObserve = MutationObserver.prototype.observe
    const observeSpy = vi.spyOn(MutationObserver.prototype, 'observe').mockImplementation(function (
      this: MutationObserver,
      target: Node,
      options?: MutationObserverInit
    ) {
      observedTargets.push({ target, subtree: options?.subtree })
      return originalObserve.call(this, target, options)
    })

    const setRegions = vi.fn().mockResolvedValue({ applied: true, regionCount: 4, activeTier: 'HARDWARE_AGSL' })
    const clearRegions = vi.fn().mockResolvedValue({ cleared: true })
    const tracker = createNativeLiquidGlassRegionTracker({ root: shell, setRegions, clearRegions })

    flushNextRaf()
    expect(setRegions).toHaveBeenCalledTimes(1)
    expect(pendingRafs.size).toBe(0)

    // Neither document.body nor .yachiyo-mobile-shell may be observed with subtree: true.
    expect(observedTargets.some((entry) => entry.target === document.body && entry.subtree === true)).toBe(false)
    expect(observedTargets.some((entry) => entry.target === shell && entry.subtree === true)).toBe(false)

    // Streaming token DOM insertions & class mutations inside .msg-content never schedule rAF.
    const token = document.createElement('span')
    token.className = 'yachiyo-stream-token'
    token.textContent = 'hello'
    msgContent.appendChild(token)
    token.className = 'yachiyo-stream-token settled'
    await Promise.resolve()

    expect(pendingRafs.size).toBe(0)
    tracker.stop()
    observeSpy.mockRestore()
  })

  it('clears native regions immediately on modal/backdrop open and restores them after close', () => {
    const { shell } = buildShellFixture()
    const setRegions = vi.fn().mockResolvedValue({ applied: true, regionCount: 4, activeTier: 'HARDWARE_AGSL' })
    const clearRegions = vi.fn().mockResolvedValue({ cleared: true })
    const tracker = createNativeLiquidGlassRegionTracker({ root: shell, setRegions, clearRegions })

    flushNextRaf()
    expect(setRegions).toHaveBeenCalledTimes(1)
    expect(document.documentElement.dataset.yachiyoNativeGlassRegions).toBe('active')

    // Open a blocking modal dialog -> clearRegions called once, active attribute removed.
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    mockRect(dialog, { left: 20, top: 120, width: 350, height: 400 })
    document.body.appendChild(dialog)

    tracker.flushNow()
    expect(clearRegions).toHaveBeenCalledTimes(1)
    expect(document.documentElement.dataset.yachiyoNativeGlassRegions).toBeUndefined()

    // Repeated sync while modal remains open must NOT spam clearRegions.
    tracker.flushNow()
    expect(clearRegions).toHaveBeenCalledTimes(1)

    // Closing the modal restores native regions cleanly.
    dialog.remove()
    tracker.flushNow()
    expect(setRegions).toHaveBeenCalledTimes(2)
    expect(document.documentElement.dataset.yachiyoNativeGlassRegions).toBe('active')

    tracker.stop()
  })

  it('cancels pending rAF and settle timers, disconnects observers, and clears regions on stop/unmount', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { shell } = buildShellFixture()
    const setRegions = vi.fn().mockResolvedValue({ applied: true, regionCount: 4, activeTier: 'HARDWARE_AGSL' })
    const clearRegions = vi.fn().mockResolvedValue({ cleared: true })

    const tracker = createNativeLiquidGlassRegionTracker({ root: shell, setRegions, clearRegions })
    expect(pendingRafs.size).toBe(1)
    const scheduledId = Array.from(pendingRafs.keys())[0]

    tracker.stop()

    expect(cancelledRafIds).toContain(scheduledId)
    expect(pendingRafs.size).toBe(0)
    expect(FakeResizeObserver.instances[0]?.disconnected).toBe(true)
    expect(visualViewportListeners.get('resize')?.size ?? 0).toBe(0)
    expect(clearRegions).toHaveBeenCalledTimes(1)
    expect(setRegions).not.toHaveBeenCalled()
    expect(document.documentElement.dataset.yachiyoNativeGlassRegions).toBeUndefined()
  })

  it('keeps stationary nav synced while omitting moving chrome during pager transitions', () => {
    const { shell } = buildShellFixture()
    const setRegions = vi.fn().mockResolvedValue({ applied: true, regionCount: 1, activeTier: 'HARDWARE_AGSL' })
    const clearRegions = vi.fn().mockResolvedValue({ cleared: true })

    const tracker = createNativeLiquidGlassRegionTracker({
      root: shell,
      transitioning: true,
      setRegions,
      clearRegions,
    })

    flushNextRaf()
    expect(setRegions).toHaveBeenCalledTimes(1)
    expect(setRegions.mock.calls[0]?.[0]).toEqual([
      { id: 'nav', x: 10, y: 756, width: 370, height: 64, cornerRadius: 32, shape: 'capsule', role: 'nav' },
    ])

    tracker.setTransitioning(false)
    flushNextRaf()
    expect(setRegions).toHaveBeenCalledTimes(2)
    expect(setRegions.mock.calls[1]?.[0]).toHaveLength(4)

    tracker.stop()
  })

  it('React AndroidNativeLiquidGlassRegionSync makes zero calls on web/moon-paper/reduced and clears on switch or unmount', () => {
    const { shell } = buildShellFixture()

    const renderSync = (props: {
      activeAppearance: 'flow-glass' | 'moon-paper'
      quality: 'full' | 'balanced' | 'reduced'
      capabilities?: NativeLiquidGlassCapabilities
      suspended?: boolean
      transitioning?: boolean
      syncKey?: string
    }) =>
      React.createElement(
        AndroidPagerGestureLockProvider,
        null,
        React.createElement(AndroidNativeLiquidGlassRegionSync, {
          shellElement: shell,
          activeAppearance: props.activeAppearance,
          quality: props.quality,
          capabilities: props.capabilities,
          suspended: props.suspended ?? false,
          transitioning: props.transitioning ?? false,
          syncKey: props.syncKey ?? '/|chat|portrait',
        })
      )

    // 1. Non-Android web -> zero set or clear calls even on unmount.
    bridgeState.native = false
    bridgeState.platform = 'web'
    const webView = render(renderSync({ activeAppearance: 'flow-glass', quality: 'full', capabilities: AGSL_CAPS }))
    flushNextRaf()
    webView.unmount()
    expect(bridgeState.setNativeLiquidGlassRegions).not.toHaveBeenCalled()
    expect(bridgeState.clearNativeLiquidGlassRegions).not.toHaveBeenCalled()

    // 2. Native Android in Moonlit Paper or reduced mode -> zero set or clear calls.
    bridgeState.native = true
    bridgeState.platform = 'android'
    const moonView = render(renderSync({ activeAppearance: 'moon-paper', quality: 'full', capabilities: AGSL_CAPS }))
    flushNextRaf()
    moonView.rerender(renderSync({ activeAppearance: 'flow-glass', quality: 'reduced', capabilities: AGSL_CAPS }))
    flushNextRaf()
    moonView.unmount()
    expect(bridgeState.setNativeLiquidGlassRegions).not.toHaveBeenCalled()
    expect(bridgeState.clearNativeLiquidGlassRegions).not.toHaveBeenCalled()

    // 3. Native Android in Flow Glass full + HARDWARE_AGSL -> tracks regions, clears on Moonlit Paper switch, clears on unmount.
    const activeView = render(renderSync({ activeAppearance: 'flow-glass', quality: 'full', capabilities: AGSL_CAPS }))
    act(() => flushNextRaf())
    expect(bridgeState.setNativeLiquidGlassRegions).toHaveBeenCalledTimes(1)
    expect(document.documentElement.dataset.yachiyoNativeGlassRegions).toBe('active')

    // Switch to Moonlit Paper -> immediate clearNativeLiquidGlassRegions!
    activeView.rerender(renderSync({ activeAppearance: 'moon-paper', quality: 'full', capabilities: AGSL_CAPS }))
    expect(bridgeState.clearNativeLiquidGlassRegions).toHaveBeenCalledTimes(1)
    expect(document.documentElement.dataset.yachiyoNativeGlassRegions).toBeUndefined()

    // Switch back to Flow Glass -> resumes syncing; switch to reduced -> clears immediately.
    activeView.rerender(renderSync({ activeAppearance: 'flow-glass', quality: 'balanced', capabilities: AGSL_CAPS }))
    act(() => flushNextRaf())
    expect(bridgeState.setNativeLiquidGlassRegions).toHaveBeenCalledTimes(2)

    activeView.rerender(renderSync({ activeAppearance: 'flow-glass', quality: 'reduced', capabilities: AGSL_CAPS }))
    expect(bridgeState.clearNativeLiquidGlassRegions).toHaveBeenCalledTimes(2)

    // Resume and unmount while a rAF is pending -> cancels rAF and clears immediately.
    activeView.rerender(renderSync({ activeAppearance: 'flow-glass', quality: 'full', capabilities: AGSL_CAPS }))
    expect(pendingRafs.size).toBe(1)
    activeView.unmount()
    expect(pendingRafs.size).toBe(0)
    expect(bridgeState.clearNativeLiquidGlassRegions).toHaveBeenCalledTimes(3)
  })
})
