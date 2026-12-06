/** @vitest-environment jsdom */

import { act, render } from '@testing-library/react'
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  NativeLiquidGlassCapabilities,
  NativeLiquidGlassStateEvent,
} from '@/platform/native/yachiyo_liquid_glass'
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
  onNativeLiquidGlassStateChanged: vi.fn(),
  stateListeners: new Set<(event: NativeLiquidGlassStateEvent) => void>(),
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
    addListener: vi.fn(),
  })),
}))

vi.mock('@/router', () => ({
  router: { navigate: vi.fn(), history: { back: vi.fn() } },
}))

vi.mock('./AndroidInteractive', () => ({ AndroidInteractive: () => null }))
vi.mock('./AndroidConversationHistory', () => ({ AndroidConversationHistory: () => null }))
vi.mock('./AndroidSettingsHome', () => ({ AndroidSettingsHome: () => null, AndroidSettingsPanes: () => null }))
vi.mock('./AndroidTabPagePreview', () => ({ AndroidTabPagePreview: () => null }))
vi.mock('./AndroidWorkspaceHome', () => ({ AndroidAboutWorkspace: () => null, AndroidTasksWorkspace: () => null }))
vi.mock('@/plugins/PluginPageHost', () => ({ PluginPageHost: () => null }))

vi.mock('@/platform/native/yachiyo_liquid_glass', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/platform/native/yachiyo_liquid_glass')>()
  return {
    ...actual,
    setNativeLiquidGlassRegions: bridgeState.setNativeLiquidGlassRegions,
    clearNativeLiquidGlassRegions: bridgeState.clearNativeLiquidGlassRegions,
    onNativeLiquidGlassStateChanged: bridgeState.onNativeLiquidGlassStateChanged,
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
  shaderVersion: 'agsl-specular-rim-v3',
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

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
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
    delete document.documentElement.dataset.yachiyoLiquidGlassThermal
    bridgeState.native = true
    bridgeState.platform = 'android'
    bridgeState.stateListeners.clear()
    bridgeState.setNativeLiquidGlassRegions.mockResolvedValue({
      applied: true,
      regionCount: 1,
      activeTier: 'HARDWARE_AGSL',
    })
    bridgeState.clearNativeLiquidGlassRegions.mockResolvedValue({ cleared: true })
    bridgeState.onNativeLiquidGlassStateChanged.mockImplementation(
      async (cb: (event: NativeLiquidGlassStateEvent) => void) => {
        bridgeState.stateListeners.add(cb)
        return {
          remove: async () => {
            bridgeState.stateListeners.delete(cb)
          },
        }
      }
    )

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
    delete document.documentElement.dataset.yachiyoLiquidGlassThermal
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

  it('measures floating painted header fallback while skipping full-width flush top bar and inert layers', () => {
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

    // A full-width flush fixed top header bar (borderRadius 0, x=0, y=0, width=390) is rendered by Web CSS directly.
    paintedHeader.style.borderRadius = '0px'
    paintedHeader.style.backgroundColor = 'rgba(244, 248, 254, 0.78)'
    mockRect(paintedHeader, { left: 0, top: 0, width: 390, height: 96 })
    const withFlushHeader = measureNativeLiquidGlassChrome({ root: shell, windowRef: window })
    expect(withFlushHeader.regions.some((r) => r.id === 'header')).toBe(false)
    expect(withFlushHeader.regions.some((r) => r.id === 'composer')).toBe(true)
  })

  it('covers floating and focus glass surfaces across Chat, Interactive, Develop, Tasks, Settings and declarative tags', () => {
    // 1. Chat: landing pill + scroll HUD + composer.
    const chatShell = document.createElement('div')
    chatShell.className = 'yachiyo-mobile-shell'
    const scrollFab = document.createElement('button')
    scrollFab.className = 'yachiyo-scroll-to-bottom'
    scrollFab.style.borderRadius = '999px'
    mockRect(scrollFab, { left: 330, top: 580, width: 44, height: 44 })
    const landing = document.createElement('div')
    landing.className = 'yachiyo-chat-landing'
    const modelStatus = document.createElement('div')
    modelStatus.className = 'yachiyo-model-status'
    modelStatus.style.borderRadius = '999px'
    mockRect(modelStatus, { left: 80, top: 320, width: 230, height: 36 })
    landing.appendChild(modelStatus)
    chatShell.append(scrollFab, landing)
    document.body.appendChild(chatShell)

    const chatMeasured = measureNativeLiquidGlassChrome({ root: chatShell, windowRef: window })
    expect(chatMeasured.regions.map((r) => r.id)).toEqual(['chat-scroll-bottom', 'chat-landing-status'])

    // 2. Interactive: header title + buttons + mode control + mic/send + keyboard input + action HUD + response card.
    const interactiveShell = document.createElement('div')
    interactiveShell.className = 'yachiyo-mobile-shell'
    const iHeader = document.createElement('header')
    iHeader.className = 'yachiyo-interactive-header'
    const iTitle = document.createElement('button')
    iTitle.className = 'yachiyo-interactive-title'
    iTitle.style.borderRadius = '999px'
    mockRect(iTitle, { left: 110, top: 44, width: 170, height: 44 })
    iHeader.appendChild(iTitle)

    const iControls = document.createElement('footer')
    iControls.className = 'yachiyo-interactive-controls'
    mockRect(iControls, { left: 0, top: 610, width: 390, height: 132 })
    const iMode = document.createElement('div')
    iMode.className = 'yachiyo-interactive-mode-control'
    iMode.style.borderRadius = '999px'
    mockRect(iMode, { left: 12, top: 616, width: 180, height: 44 })
    const iInputWrap = document.createElement('div')
    iInputWrap.className = 'yachiyo-interactive-keyboard-input'
    const iTextarea = document.createElement('textarea')
    iTextarea.className = 'mantine-Textarea-input'
    iTextarea.style.borderRadius = '24px'
    mockRect(iTextarea, { left: 74, top: 672, width: 242, height: 48 })
    iInputWrap.appendChild(iTextarea)
    const iMic = document.createElement('button')
    iMic.className = 'yachiyo-interactive-round-button'
    iMic.style.borderRadius = '999px'
    mockRect(iMic, { left: 12, top: 672, width: 52, height: 52 })
    iControls.append(iMode, iInputWrap, iMic)

    const actionHud = document.createElement('div')
    actionHud.className = 'yachiyo-live2d-action-hud'
    actionHud.setAttribute('data-open', 'true')
    const actionToggle = document.createElement('button')
    actionToggle.className = 'yachiyo-live2d-action-toggle'
    actionToggle.style.borderRadius = '999px'
    mockRect(actionToggle, { left: 320, top: 200, width: 56, height: 44 })
    const actionTray = document.createElement('div')
    actionTray.className = 'yachiyo-live2d-action-tray'
    actionTray.style.borderRadius = '20px'
    mockRect(actionTray, { left: 140, top: 252, width: 236, height: 120 })
    actionHud.append(actionToggle, actionTray)
    interactiveShell.append(iHeader, iControls, actionHud)
    document.body.appendChild(interactiveShell)

    const interactiveMeasured = measureNativeLiquidGlassChrome({ root: interactiveShell, windowRef: window })
    expect(interactiveMeasured.regions.map((r) => r.id)).toEqual([
      'header-interactive-0',
      'interactive-mode',
      'interactive-input',
      'interactive-btn-0',
      'interactive-action-toggle',
      'interactive-action-tray',
    ])

    // 3. Develop: segmented switcher + sub-segmented + symbol bar + preview toolbar + composer shell + AI fix FAB + declarative tag.
    // Legacy/deleted selectors (.coding-project-header, .coding-tabs, .coding-composer-row, .coding-capability-band,
    // .yachiyo-task-toolbar, .yachiyo-settings-list, .yachiyo-connection-status) must NOT be tracked.
    const devShell = document.createElement('div')
    devShell.className = 'yachiyo-mobile-shell'
    const segmented = document.createElement('div')
    segmented.className = 'coding-workspace-segmented'
    segmented.style.borderRadius = '999px'
    mockRect(segmented, { left: 12, top: 108, width: 366, height: 42 })
    const subSegmented = document.createElement('div')
    subSegmented.className = 'coding-sub-segmented'
    subSegmented.style.borderRadius = '999px'
    mockRect(subSegmented, { left: 12, top: 156, width: 366, height: 36 })
    const symbolBar = document.createElement('div')
    symbolBar.className = 'coding-symbol-bar'
    symbolBar.style.borderRadius = '999px'
    mockRect(symbolBar, { left: 12, top: 690, width: 366, height: 44 })
    const previewToolbar = document.createElement('div')
    previewToolbar.className = 'coding-preview-toolbar'
    previewToolbar.style.borderRadius = '16px'
    mockRect(previewToolbar, { left: 12, top: 202, width: 366, height: 44 })
    const codingComposer = document.createElement('div')
    codingComposer.className = 'coding-composer-shell'
    codingComposer.style.borderRadius = '22px'
    mockRect(codingComposer, { left: 12, top: 620, width: 366, height: 56 })
    const aiFixFab = document.createElement('button')
    aiFixFab.className = 'coding-ai-fix-fab'
    aiFixFab.style.borderRadius = '999px'
    mockRect(aiFixFab, { left: 260, top: 560, width: 112, height: 40 })
    const customGlass = document.createElement('div')
    customGlass.setAttribute('data-yachiyo-glass-surface', 'control')
    customGlass.setAttribute('data-yachiyo-glass-id', 'dev-custom-pill')
    customGlass.style.borderRadius = '999px'
    mockRect(customGlass, { left: 12, top: 260, width: 160, height: 40 })
    // Zombie / removed legacy elements should be ignored completely.
    const zombieLegacyNodes = [
      'coding-project-header',
      'coding-editor-toolbar',
      'coding-composer-row',
      'coding-ai-fix-banner',
      'coding-capability-band',
      'yachiyo-task-toolbar',
      'yachiyo-settings-list',
      'yachiyo-connection-status',
    ].map((cls, idx) => {
      const el = document.createElement('div')
      el.className = cls
      el.style.borderRadius = '18px'
      mockRect(el, { left: 12, top: 310 + idx * 24, width: 200, height: 22 })
      return el
    })
    devShell.append(
      segmented,
      subSegmented,
      symbolBar,
      previewToolbar,
      codingComposer,
      aiFixFab,
      customGlass,
      ...zombieLegacyNodes
    )
    document.body.appendChild(devShell)

    const devMeasured = measureNativeLiquidGlassChrome({ root: devShell, windowRef: window })
    expect(devMeasured.regions.map((r) => r.id)).toEqual([
      'coding-workspace-segmented',
      'coding-sub-segmented',
      'coding-symbol-bar',
      'coding-preview-toolbar',
      'coding-composer',
      'coding-ai-fix',
      'dev-custom-pill',
    ])

    // 4. Tasks: filter segmented pill + primary button + detail focus card.
    const tasksShell = document.createElement('div')
    tasksShell.className = 'yachiyo-mobile-shell'
    const scheduleWs = document.createElement('main')
    scheduleWs.className = 'yachiyo-workspace yachiyo-schedule-workspace'
    const filterPill = document.createElement('div')
    filterPill.className = 'mantine-SegmentedControl-root'
    filterPill.style.borderRadius = '999px'
    mockRect(filterPill, { left: 12, top: 112, width: 366, height: 44 })
    const newTaskBtn = document.createElement('button')
    newTaskBtn.className = 'yachiyo-primary-button'
    newTaskBtn.style.borderRadius = '999px'
    mockRect(newTaskBtn, { left: 230, top: 170, width: 148, height: 44 })
    const detailCard = document.createElement('section')
    detailCard.className = 'schedule-detail'
    detailCard.style.borderRadius = '20px'
    mockRect(detailCard, { left: 12, top: 230, width: 366, height: 220 })
    scheduleWs.append(filterPill, newTaskBtn, detailCard)
    tasksShell.appendChild(scheduleWs)
    document.body.appendChild(tasksShell)

    const tasksMeasured = measureNativeLiquidGlassChrome({ root: tasksShell, windowRef: window })
    expect(tasksMeasured.regions.map((r) => r.id)).toEqual([
      'tasks-filter',
      'tasks-action-0',
      'tasks-card-0',
    ])
    expect(tasksMeasured.regions.find((r) => r.id === 'tasks-card-0')?.role).toBe('card')

    // 5. Settings: top back button + search capsule + focus cards (skipping cards overlapping fixed header/nav & capping at 6).
    const settingsShell = document.createElement('div')
    settingsShell.className = 'yachiyo-mobile-shell'
    const sHeaderDrawer = document.createElement('div')
    sHeaderDrawer.className = 'yachiyo-mobile-header-drawer'
    mockRect(sHeaderDrawer, { left: 0, top: 0, width: 390, height: 96 })
    const sHeader = document.createElement('header')
    sHeader.className = 'yachiyo-mobile-header'
    const backBtn = document.createElement('button')
    backBtn.className = 'mantine-ActionIcon-root'
    backBtn.style.borderRadius = '999px'
    mockRect(backBtn, { left: 12, top: 44, width: 44, height: 44 })
    sHeader.appendChild(backBtn)
    sHeaderDrawer.appendChild(sHeader)

    const sNavGrid = document.createElement('div')
    sNavGrid.className = 'yachiyo-bottom-nav-grid'
    sNavGrid.style.borderRadius = '999px'
    mockRect(sNavGrid, { left: 10, top: 756, width: 370, height: 64 })

    const sSearch = document.createElement('div')
    sSearch.className = 'settings-search'
    sSearch.style.borderRadius = '22px'
    mockRect(sSearch, { left: 16, top: 112, width: 358, height: 44 })

    // Card overlapping header (y=70 intersects header bottom 96) must be EXCLUDED so native rim never draws over header!
    const overlappingCard = document.createElement('div')
    overlappingCard.className = 'settings-nav-group'
    overlappingCard.style.borderRadius = '22px'
    mockRect(overlappingCard, { left: 16, top: 70, width: 358, height: 100 })

    // 7 safe cards in viewport -> capped cleanly (search uses 1 of 6 scroll-coupled slots, leaving 5 cards).
    settingsShell.append(sHeaderDrawer, sNavGrid, sSearch, overlappingCard)
    for (let i = 0; i < 7; i += 1) {
      const card = document.createElement('div')
      card.className = 'settings-nav-group'
      card.style.borderRadius = '22px'
      mockRect(card, { left: 16, top: 170 + i * 76, width: 358, height: 68 })
      settingsShell.appendChild(card)
    }
    document.body.appendChild(settingsShell)

    const settingsMeasured = measureNativeLiquidGlassChrome({ root: settingsShell, windowRef: window })
    const ids = settingsMeasured.regions.map((r) => r.id)
    expect(ids).toContain('nav')
    expect(ids).toContain('header-action-0')
    expect(ids).toContain('settings-search')
    // Overlapping card at y=70 is excluded; cards start from y=170.
    expect(settingsMeasured.regions.find((r) => r.id === 'settings-card-0')?.y).toBe(170)
    // Total scroll-coupled focus regions (search + cards) strictly capped at 6.
    const scrollCards = settingsMeasured.regions.filter(
      (r) => r.id === 'settings-search' || r.id.startsWith('settings-card-')
    )
    expect(scrollCards).toHaveLength(6)
  })

  it('prevents 1-2 frame double-border flicker by keeping active attribute until clearRegions resolves and guarding epoch races', async () => {
    const { shell } = buildShellFixture()
    const setDeferred1 = createDeferred<{ applied: boolean; regionCount: number; activeTier: string }>()
    const clearDeferred = createDeferred<{ cleared: boolean }>()
    const setDeferred2 = createDeferred<{ applied: boolean; regionCount: number; activeTier: string }>()

    const setRegions = vi
      .fn()
      .mockReturnValueOnce(setDeferred1.promise)
      .mockReturnValueOnce(setDeferred2.promise)
    const clearRegions = vi.fn().mockReturnValueOnce(clearDeferred.promise)

    const tracker = createNativeLiquidGlassRegionTracker({
      root: shell,
      setRegions,
      clearRegions,
    })

    flushNextRaf()
    expect(setRegions).toHaveBeenCalledTimes(1)
    // While setRegions is still pending, CSS rims stay active (attribute not set yet).
    expect(document.documentElement.dataset.yachiyoNativeGlassRegions).toBeUndefined()

    setDeferred1.resolve({ applied: true, regionCount: 4, activeTier: 'HARDWARE_AGSL' })
    await flushMicrotasks()
    expect(document.documentElement.dataset.yachiyoNativeGlassRegions).toBe('active')

    // Suspend triggers clearRegions, but DOM attribute stays 'active' until native clear finishes.
    tracker.setSuspended(true)
    expect(clearRegions).toHaveBeenCalledTimes(1)
    expect(document.documentElement.dataset.yachiyoNativeGlassRegions).toBe('active')

    // Resume BEFORE clearRegions finishes -> newer setRegions supersedes stale clearRegions!
    tracker.setSuspended(false)
    flushNextRaf()
    expect(setRegions).toHaveBeenCalledTimes(2)

    // Stale clearRegions resolves AFTER newer setRegions started -> must NOT strip active attribute.
    clearDeferred.resolve({ cleared: true })
    await flushMicrotasks()
    expect(document.documentElement.dataset.yachiyoNativeGlassRegions).toBe('active')

    // If native later reports applied: false (e.g. SURFACE_FALLBACK), active attribute is removed and
    // thermal fallback attribute is set so CSS immediately exits ultra-thin AGSL fill.
    setDeferred2.resolve({ applied: false, regionCount: 0, activeTier: 'SURFACE_FALLBACK' })
    await flushMicrotasks()
    expect(document.documentElement.dataset.yachiyoNativeGlassRegions).toBeUndefined()
    expect(document.documentElement.dataset.yachiyoLiquidGlassThermal).toBe('throttled')

    tracker.stop()
    expect(document.documentElement.dataset.yachiyoLiquidGlassThermal).toBeUndefined()
  })

  it('defaults viewport settle delay to 300ms for Chinese ROM IME animations and caches getComputedStyle per pass', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { shell, composer } = buildShellFixture()

    // Add a nested scrollable container with 5 sibling focus cards to exercise shared ancestor caching.
    const scroller = document.createElement('div')
    scroller.style.overflowY = 'auto'
    mockRect(scroller, { left: 0, top: 150, width: 390, height: 480 })
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 900 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 480 })
    const innerWrapper = document.createElement('div')
    for (let i = 0; i < 5; i += 1) {
      const card = document.createElement('div')
      card.className = 'settings-nav-group'
      card.style.borderRadius = '20px'
      mockRect(card, { left: 16, top: 160 + i * 76, width: 358, height: 64 })
      innerWrapper.appendChild(card)
    }
    scroller.appendChild(innerWrapper)
    shell.appendChild(scroller)

    const styleCounts = new Map<Element, number>()
    const originalGetComputedStyle = window.getComputedStyle.bind(window)
    const styleSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element, pseudo?: string | null) => {
      styleCounts.set(el, (styleCounts.get(el) ?? 0) + 1)
      return originalGetComputedStyle(el, pseudo)
    })

    const measured = measureNativeLiquidGlassChrome({ root: shell, windowRef: window })
    expect(measured.regions.filter((r) => r.id.startsWith('settings-card-'))).toHaveLength(5)
    // Shared ancestors (scroller, innerWrapper) and every measured element must be queried at most once per pass!
    expect(styleCounts.get(scroller)).toBe(1)
    expect(styleCounts.get(innerWrapper)).toBe(1)
    for (const count of styleCounts.values()) {
      expect(count).toBe(1)
    }
    styleSpy.mockRestore()

    // Default viewportSettleMs (omitted) must wait 300ms (covering 260-320ms HyperOS/ColorOS/OriginOS IME transitions).
    const setRegions = vi.fn().mockResolvedValue({ applied: true, regionCount: 4, activeTier: 'HARDWARE_AGSL' })
    const clearRegions = vi.fn().mockResolvedValue({ cleared: true })
    const tracker = createNativeLiquidGlassRegionTracker({
      root: shell,
      setRegions,
      clearRegions,
    })

    flushNextRaf()
    await flushMicrotasks()
    expect(setRegions).toHaveBeenCalledTimes(1)

    visualViewportState.height = 500
    mockRect(composer, { left: 12, top: 360, width: 366, height: 100 })
    for (const listener of visualViewportListeners.get('resize') ?? []) listener(new Event('resize'))
    expect(clearRegions).toHaveBeenCalledTimes(1)

    // Still settled-off at 240ms (would have prematurely fired under old 160ms timeout).
    vi.advanceTimersByTime(240)
    expect(pendingRafs.size).toBe(0)
    expect(setRegions).toHaveBeenCalledTimes(1)

    // Restores cleanly at 300ms.
    vi.advanceTimersByTime(60)
    expect(pendingRafs.size).toBe(1)
    flushNextRaf()
    await flushMicrotasks()
    expect(setRegions).toHaveBeenCalledTimes(2)

    tracker.stop()
  })

  it('restores CSS glass rims immediately on native thermal downgrade event and recovers on thermal cool-down', async () => {
    const { shell } = buildShellFixture()
    const setRegions = vi.fn().mockResolvedValue({ applied: true, regionCount: 4, activeTier: 'HARDWARE_AGSL' })
    const clearRegions = vi.fn().mockResolvedValue({ cleared: true })
    let stateCallback: ((event: NativeLiquidGlassStateEvent) => void) | undefined
    const removeSpy = vi.fn().mockResolvedValue(undefined)
    const onStateChanged = vi.fn().mockImplementation(async (cb: (event: NativeLiquidGlassStateEvent) => void) => {
      stateCallback = cb
      return { remove: removeSpy }
    })

    const tracker = createNativeLiquidGlassRegionTracker({
      root: shell,
      setRegions,
      clearRegions,
      onStateChanged,
    })

    flushNextRaf()
    await flushMicrotasks()
    expect(document.documentElement.dataset.yachiyoNativeGlassRegions).toBe('active')
    expect(document.documentElement.dataset.yachiyoLiquidGlassThermal).toBeUndefined()

    // Native thermal downgrade already hid the Android overlay -> DOM attribute must clear synchronously!
    stateCallback?.({
      nativeOverlayActive: false,
      degraded: true,
      activeTier: 'SURFACE_FALLBACK',
      effectiveQuality: 'reduced',
      thermalThrottled: true,
      powerSaveMode: false,
      reason: 'thermal',
    })
    expect(document.documentElement.dataset.yachiyoNativeGlassRegions).toBeUndefined()
    expect(document.documentElement.dataset.yachiyoLiquidGlassThermal).toBe('throttled')

    // Flushing while thermally degraded must NOT re-enable native active attribute or push regions.
    tracker.flushNow()
    await flushMicrotasks()
    expect(setRegions).toHaveBeenCalledTimes(1)
    expect(document.documentElement.dataset.yachiyoNativeGlassRegions).toBeUndefined()

    // Thermal recovery re-enables tracking cleanly and clears thermal attribute.
    stateCallback?.({
      nativeOverlayActive: true,
      degraded: false,
      activeTier: 'HARDWARE_AGSL',
      effectiveQuality: 'full',
      thermalThrottled: false,
      powerSaveMode: false,
      reason: 'thermal',
    })
    expect(document.documentElement.dataset.yachiyoLiquidGlassThermal).toBeUndefined()
    flushNextRaf()
    await flushMicrotasks()
    expect(setRegions).toHaveBeenCalledTimes(2)
    expect(document.documentElement.dataset.yachiyoNativeGlassRegions).toBe('active')

    tracker.stop()
    await flushMicrotasks()
    expect(removeSpy).toHaveBeenCalledTimes(1)
  })

  it('filters micro-scroll noise and temporarily drops only scroll-coupled focus cards during real content scrolling', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { shell } = buildShellFixture()
    const scrollArea = document.createElement('div')
    scrollArea.className = 'yachiyo-settings-home'
    const searchPill = document.createElement('div')
    searchPill.className = 'settings-search'
    searchPill.style.borderRadius = '22px'
    mockRect(searchPill, { left: 16, top: 200, width: 358, height: 44 })
    scrollArea.appendChild(searchPill)
    shell.appendChild(scrollArea)

    const setRegions = vi.fn().mockResolvedValue({ applied: true, regionCount: 5, activeTier: 'HARDWARE_AGSL' })
    const clearRegions = vi.fn().mockResolvedValue({ cleared: true })

    const tracker = createNativeLiquidGlassRegionTracker({
      root: shell,
      viewportSettleMs: 160,
      scrollSettleMs: 140,
      setRegions,
      clearRegions,
    })

    flushNextRaf()
    await flushMicrotasks()
    expect(setRegions).toHaveBeenCalledTimes(1)
    expect(setRegions.mock.calls[0]?.[0]?.map((r: { id: string }) => r.id)).toContain('settings-search')
    expect(document.documentElement.dataset.yachiyoNativeGlassRegions).toBe('active')

    // 1. Sub-pixel visualViewport scroll jitter (0.4px) must be ignored completely (zero clearRegions).
    visualViewportState.offsetTop = 0.4
    for (const listener of visualViewportListeners.get('scroll') ?? []) listener(new Event('scroll'))
    expect(clearRegions).not.toHaveBeenCalled()
    expect(document.documentElement.dataset.yachiyoNativeGlassRegions).toBe('active')
    visualViewportState.offsetTop = 0

    // 2. Micro content scroll (< 1px) is ignored.
    scrollArea.scrollTop = 0
    scrollArea.dispatchEvent(new Event('scroll'))
    scrollArea.scrollTop = 0.5
    scrollArea.dispatchEvent(new Event('scroll'))
    expect(setRegions).toHaveBeenCalledTimes(1)

    // 3. Real content scroll (>= 1px) drops only scroll-coupled cards while keeping stationary chrome locked!
    scrollArea.scrollTop = 48
    scrollArea.dispatchEvent(new Event('scroll'))
    expect(setRegions).toHaveBeenCalledTimes(2)
    expect(setRegions.mock.calls[1]?.[0]?.map((r: { id: string }) => r.id)).toEqual([
      'nav',
      'header-tools',
      'header-agent',
      'composer',
    ])
    expect(clearRegions).not.toHaveBeenCalled()

    // After scroll settles (140ms), scroll-coupled focus pill restores cleanly at its updated position.
    mockRect(searchPill, { left: 16, top: 152, width: 358, height: 44 })
    vi.advanceTimersByTime(140)
    flushNextRaf()
    await flushMicrotasks()
    expect(setRegions).toHaveBeenCalledTimes(3)
    expect(setRegions.mock.calls[2]?.[0]?.find((r: { id: string }) => r.id === 'settings-search')?.y).toBe(152)

    tracker.stop()
  })

  it('coalesces rAF syncs, suppresses identical rects, and hides native rims during IME viewport animation until settled', async () => {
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
    await flushMicrotasks()
    expect(setRegions).toHaveBeenCalledTimes(1)
    expect(document.documentElement.dataset.yachiyoNativeGlassRegions).toBe('active')

    // Sub-0.2px float jitter must not emit another Capacitor call.
    mockRect(composer, { left: 12.1, top: 640.08, width: 366, height: 100 })
    FakeResizeObserver.instances[0]?.trigger()
    flushNextRaf()
    await flushMicrotasks()
    expect(setRegions).toHaveBeenCalledTimes(1)

    // Active IME resize clears native rims, removes active attribute once clearRegions resolves, then re-syncs once settled.
    visualViewportState.height = 520
    mockRect(composer, { left: 12, top: 380, width: 366, height: 100 })
    for (const listener of visualViewportListeners.get('resize') ?? []) listener(new Event('resize'))
    expect(clearRegions).toHaveBeenCalledTimes(1)
    await flushMicrotasks()
    expect(document.documentElement.dataset.yachiyoNativeGlassRegions).toBeUndefined()
    expect(pendingRafs.size).toBe(0)

    // Still animating at 100ms -> stays hidden until 160ms settle completes.
    vi.advanceTimersByTime(100)
    expect(setRegions).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(60)
    expect(pendingRafs.size).toBe(1)
    flushNextRaf()
    await flushMicrotasks()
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
    await flushMicrotasks()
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
    await flushMicrotasks()

    expect(pendingRafs.size).toBe(0)
    tracker.stop()
    observeSpy.mockRestore()
  })

  it('clears native regions on modal/backdrop open and restores them after close', async () => {
    const { shell } = buildShellFixture()
    const setRegions = vi.fn().mockResolvedValue({ applied: true, regionCount: 4, activeTier: 'HARDWARE_AGSL' })
    const clearRegions = vi.fn().mockResolvedValue({ cleared: true })
    const tracker = createNativeLiquidGlassRegionTracker({ root: shell, setRegions, clearRegions })

    flushNextRaf()
    await flushMicrotasks()
    expect(setRegions).toHaveBeenCalledTimes(1)
    expect(document.documentElement.dataset.yachiyoNativeGlassRegions).toBe('active')

    // Open a blocking modal dialog -> clearRegions called once, active attribute removed after resolve.
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    mockRect(dialog, { left: 20, top: 120, width: 350, height: 400 })
    document.body.appendChild(dialog)

    tracker.flushNow()
    expect(clearRegions).toHaveBeenCalledTimes(1)
    await flushMicrotasks()
    expect(document.documentElement.dataset.yachiyoNativeGlassRegions).toBeUndefined()

    // Repeated sync while modal remains open must NOT spam clearRegions.
    tracker.flushNow()
    expect(clearRegions).toHaveBeenCalledTimes(1)

    // Closing the modal restores native regions cleanly.
    dialog.remove()
    tracker.flushNow()
    await flushMicrotasks()
    expect(setRegions).toHaveBeenCalledTimes(2)
    expect(document.documentElement.dataset.yachiyoNativeGlassRegions).toBe('active')

    tracker.stop()
  })

  it('cancels pending rAF and settle timers, disconnects observers, and clears regions on stop/unmount', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { shell } = buildShellFixture()
    const setRegions = vi.fn().mockResolvedValue({ applied: true, regionCount: 4, activeTier: 'HARDWARE_AGSL' })
    const clearRegions = vi.fn().mockResolvedValue({ cleared: true })

    const tracker = createNativeLiquidGlassRegionTracker({ root: shell, setRegions, clearRegions })
    expect(pendingRafs.size).toBe(1)
    const scheduledId = Array.from(pendingRafs.keys())[0]

    tracker.stop()
    await flushMicrotasks()

    expect(cancelledRafIds).toContain(scheduledId)
    expect(pendingRafs.size).toBe(0)
    expect(FakeResizeObserver.instances[0]?.disconnected).toBe(true)
    expect(visualViewportListeners.get('resize')?.size ?? 0).toBe(0)
    expect(clearRegions).toHaveBeenCalledTimes(1)
    expect(setRegions).not.toHaveBeenCalled()
    expect(document.documentElement.dataset.yachiyoNativeGlassRegions).toBeUndefined()
  })

  it('keeps stationary nav synced while omitting moving chrome during pager transitions', async () => {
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
    await flushMicrotasks()
    expect(setRegions).toHaveBeenCalledTimes(1)
    expect(setRegions.mock.calls[0]?.[0]).toEqual([
      { id: 'nav', x: 10, y: 756, width: 370, height: 64, cornerRadius: 32, shape: 'capsule', role: 'nav' },
    ])

    tracker.setTransitioning(false)
    flushNextRaf()
    await flushMicrotasks()
    expect(setRegions).toHaveBeenCalledTimes(2)
    expect(setRegions.mock.calls[1]?.[0]).toHaveLength(4)

    tracker.stop()
  })

  it('React AndroidNativeLiquidGlassRegionSync makes zero calls on web/moon-paper/reduced and clears on switch or unmount', async () => {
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
    await act(async () => {
      flushNextRaf()
      await flushMicrotasks()
    })
    expect(bridgeState.setNativeLiquidGlassRegions).toHaveBeenCalledTimes(1)
    expect(document.documentElement.dataset.yachiyoNativeGlassRegions).toBe('active')

    // Switch to Moonlit Paper -> clearNativeLiquidGlassRegions and attribute cleared once promise resolves!
    activeView.rerender(renderSync({ activeAppearance: 'moon-paper', quality: 'full', capabilities: AGSL_CAPS }))
    await act(async () => {
      await flushMicrotasks()
    })
    expect(bridgeState.clearNativeLiquidGlassRegions).toHaveBeenCalledTimes(1)
    expect(document.documentElement.dataset.yachiyoNativeGlassRegions).toBeUndefined()

    // Switch back to Flow Glass -> resumes syncing; switch to reduced -> clears immediately.
    activeView.rerender(renderSync({ activeAppearance: 'flow-glass', quality: 'balanced', capabilities: AGSL_CAPS }))
    await act(async () => {
      flushNextRaf()
      await flushMicrotasks()
    })
    expect(bridgeState.setNativeLiquidGlassRegions).toHaveBeenCalledTimes(2)

    activeView.rerender(renderSync({ activeAppearance: 'flow-glass', quality: 'reduced', capabilities: AGSL_CAPS }))
    await act(async () => {
      await flushMicrotasks()
    })
    expect(bridgeState.clearNativeLiquidGlassRegions).toHaveBeenCalledTimes(2)

    // Resume and unmount while a rAF is pending -> cancels rAF and clears immediately.
    activeView.rerender(renderSync({ activeAppearance: 'flow-glass', quality: 'full', capabilities: AGSL_CAPS }))
    expect(pendingRafs.size).toBe(1)
    activeView.unmount()
    await act(async () => {
      await flushMicrotasks()
    })
    expect(pendingRafs.size).toBe(0)
    expect(bridgeState.clearNativeLiquidGlassRegions).toHaveBeenCalledTimes(3)
  })
})
