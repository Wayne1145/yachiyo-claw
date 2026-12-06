/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { type ComponentProps, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import i18n from '@/i18n'
import type { AndroidShellTab } from '@/mobile/android-app-shell'
import { AndroidMainTabPager } from './AndroidMainTabPager'
import {
  AndroidCodingHeaderProvider,
  useAndroidCodingHeaderAvailable,
  useAndroidCodingHeaderCurrentSlot,
  useAndroidCodingHeaderSlot,
} from './AndroidCodingHeaderContext'
import {
  clearAndroidDirtyGuards,
  confirmAndroidDirtyGuards,
  hasActiveAndroidDirtyGuard,
  registerAndroidDirtyGuard,
} from './android-dirty-guard'
import { AndroidPagerGestureLockProvider } from './android-pager-gesture-lock'

function TestIcon() {
  return <svg aria-hidden />
}

const items: ComponentProps<typeof AndroidMainTabPager>['items'] = [
  { id: 'chat', label: '聊天', icon: TestIcon, order: 100, route: '/' },
  { id: 'tasks', label: '任务', icon: TestIcon, order: 200, route: '/tasks' },
  { id: 'interactive', label: '交互式', icon: TestIcon, order: 300, route: '/interactive' },
  { id: 'settings', label: '设置', icon: TestIcon, order: 400, route: '/settings' },
]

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

function PagerHarness({
  onChange = vi.fn(),
  beforeChange,
  onReselectTab,
  onReturnToChat,
  touchExplorationEnabled = false,
  initialActiveTab = 'chat',
  renderSourceOverride,
  renderPreviewOverride,
}: {
  onChange?: (tab: AndroidShellTab) => void
  beforeChange?: (tab: AndroidShellTab) => Promise<boolean> | boolean
  onReselectTab?: (tab: AndroidShellTab) => void
  onReturnToChat?: () => void
  touchExplorationEnabled?: boolean
  initialActiveTab?: AndroidShellTab
  renderSourceOverride?: (activeTab: AndroidShellTab, activity: string) => React.ReactNode
  renderPreviewOverride?: (tab: AndroidShellTab) => React.ReactNode
}) {
  const [activeTab, setActiveTab] = useState<AndroidShellTab>(initialActiveTab)
  return (
    <AndroidPagerGestureLockProvider>
      <AndroidMainTabPager
        activeTab={activeTab}
        items={items}
        beforeChange={beforeChange}
        onChange={(tab) => {
          onChange(tab)
          setActiveTab(tab)
        }}
        onReselectTab={onReselectTab}
        onReturnToChat={onReturnToChat}
        interactionState={{
          systemGestureInsetsCssPx: { left: 0, right: 0 },
          touchExplorationEnabled,
        }}
        renderSource={(activity) =>
          renderSourceOverride ? (
            renderSourceOverride(activeTab, activity)
          ) : (
            <div data-testid={`source-${activeTab}`} data-activity={activity}>
              <input aria-label="draft" />
            </div>
          )
        }
        renderPreview={(tab) =>
          renderPreviewOverride ? renderPreviewOverride(tab) : <div data-testid={`preview-${tab}`}>{tab}</div>
        }
      >
        fallback
      </AndroidMainTabPager>
    </AndroidPagerGestureLockProvider>
  )
}

function dispatchPointer(target: Element, type: string, init: PointerEventInit, timeStamp: number): void {
  const event = new PointerEventMock(type, { bubbles: true, cancelable: true, ...init })
  Object.defineProperty(event, 'timeStamp', { configurable: true, value: timeStamp })
  fireEvent(target, event)
}

describe('AndroidMainTabPager', () => {
  let clientWidthDescriptor: PropertyDescriptor | undefined
  let pointerCaptureDescriptor: PropertyDescriptor | undefined
  let releasePointerCaptureDescriptor: PropertyDescriptor | undefined
  let hasPointerCaptureDescriptor: PropertyDescriptor | undefined
  let releasePointerCaptureMock: ReturnType<typeof vi.fn>
  let rectSpy: ReturnType<typeof vi.spyOn>

  beforeEach(async () => {
    await i18n.changeLanguage('zh-Hans')
    vi.stubGlobal('PointerEvent', PointerEventMock)
    clientWidthDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth')
    pointerCaptureDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'setPointerCapture')
    releasePointerCaptureDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'releasePointerCapture')
    hasPointerCaptureDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'hasPointerCapture')
    releasePointerCaptureMock = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get() {
        return this.classList?.contains('yachiyo-main-tab-pager') ? 360 : 120
      },
    })
    Object.defineProperty(HTMLElement.prototype, 'setPointerCapture', {
      configurable: true,
      value: vi.fn(),
    })
    Object.defineProperty(HTMLElement.prototype, 'releasePointerCapture', {
      configurable: true,
      value: releasePointerCaptureMock,
    })
    Object.defineProperty(HTMLElement.prototype, 'hasPointerCapture', {
      configurable: true,
      value: vi.fn(() => true),
    })
    rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const width = this.classList?.contains('yachiyo-main-tab-pager') ? 360 : 120
      return { x: 0, y: 0, left: 0, top: 0, right: width, bottom: 800, width, height: 800, toJSON: () => ({}) }
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    rectSpy.mockRestore()
    const restore = (name: string, descriptor: PropertyDescriptor | undefined) => {
      if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor)
      else Reflect.deleteProperty(HTMLElement.prototype, name)
    }
    restore('clientWidth', clientWidthDescriptor)
    restore('setPointerCapture', pointerCaptureDescriptor)
    restore('releasePointerCapture', releasePointerCaptureDescriptor)
    restore('hasPointerCapture', hasPointerCaptureDescriptor)
  })

  it('renders one lens, previews only the requested distant tab, commits aria-current, and leaves idle source transform empty', async () => {
    const onChange = vi.fn()
    const { container } = render(<PagerHarness onChange={onChange} />)
    const track = container.querySelector('.yachiyo-main-tab-pager') as HTMLElement
    const sourcePage = container.querySelector('.yachiyo-main-tab-page-source') as HTMLElement

    expect(container.querySelectorAll('.yachiyo-bottom-nav-lens')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: '设置' }))

    expect(screen.getByTestId('preview-settings')).toBeTruthy()
    expect(screen.queryByTestId('preview-tasks')).toBeNull()
    expect(screen.getByRole('button', { name: '聊天' }).getAttribute('aria-current')).toBe('page')

    await waitFor(() => expect(onChange).toHaveBeenCalledWith('settings'), { timeout: 2500 })
    await waitFor(() => expect(track.getAttribute('data-phase')).toBe('idle'), { timeout: 2500 })
    expect(screen.getByRole('button', { name: '设置' }).getAttribute('aria-current')).toBe('page')
    expect(sourcePage.style.transform).toBe('')
    expect(sourcePage.style.opacity).toBe('')
    expect(screen.getByTestId('source-settings')).toBeTruthy()
  })

  it('guarantees zero stale transform across repeated multi-tab switches (no white screen)', async () => {
    const onChange = vi.fn()
    const { container } = render(<PagerHarness onChange={onChange} />)
    const track = container.querySelector('.yachiyo-main-tab-pager') as HTMLElement
    const sourcePage = container.querySelector('.yachiyo-main-tab-page-source') as HTMLElement

    for (const [label, tabId] of [
      ['设置', 'settings'],
      ['交互式', 'interactive'],
      ['任务', 'tasks'],
      ['聊天', 'chat'],
    ] as const) {
      fireEvent.click(screen.getByRole('button', { name: label }))
      await waitFor(() => expect(track.getAttribute('data-phase')).toBe('idle'), { timeout: 2500 })
      expect(sourcePage.style.transform).toBe('')
      expect(sourcePage.style.opacity).toBe('')
      expect(screen.getByTestId(`source-${tabId}`)).toBeTruthy()
      expect(screen.getByTestId(`source-${tabId}`).dataset.activity).toBe('active')
    }
  })

  it('tracks a one-page drag, marks the source preview, commits the adjacent page, and clears transform on idle', async () => {
    const onChange = vi.fn()
    const { container } = render(<PagerHarness onChange={onChange} />)
    const track = container.querySelector('.yachiyo-main-tab-pager') as HTMLElement
    const sourcePage = container.querySelector('.yachiyo-main-tab-page-source') as HTMLElement

    fireEvent.pointerDown(track, { pointerId: 7, pointerType: 'touch', isPrimary: true, clientX: 240, clientY: 300 })
    fireEvent.pointerMove(track, { pointerId: 7, pointerType: 'touch', isPrimary: true, clientX: 90, clientY: 304 })
    expect(screen.getByTestId('preview-tasks')).toBeTruthy()
    expect(screen.getByTestId('source-chat').dataset.activity).toBe('preview')
    fireEvent.pointerUp(track, { pointerId: 7, pointerType: 'touch', isPrimary: true, clientX: 90, clientY: 304 })

    await waitFor(() => expect(onChange).toHaveBeenCalledWith('tasks'), { timeout: 2500 })
    await waitFor(() => expect(track.getAttribute('data-phase')).toBe('idle'), { timeout: 2500 })
    expect(sourcePage.style.transform).toBe('')
    expect(sourcePage.style.opacity).toBe('')
    expect(screen.getByTestId('source-tasks')).toBeTruthy()
  })

  it('ignores bubbled capture loss when Chromium transfers implicit capture from a child', async () => {
    const onChange = vi.fn()
    const { container } = render(<PagerHarness onChange={onChange} />)
    const track = container.querySelector('.yachiyo-main-tab-pager') as HTMLElement
    const source = screen.getByTestId('source-chat')

    fireEvent.pointerDown(source, {
      pointerId: 8,
      pointerType: 'touch',
      isPrimary: true,
      clientX: 240,
      clientY: 300,
    })
    fireEvent.pointerMove(track, {
      pointerId: 8,
      pointerType: 'touch',
      isPrimary: true,
      clientX: 180,
      clientY: 302,
    })
    fireEvent.lostPointerCapture(source, {
      pointerId: 8,
      pointerType: 'touch',
      isPrimary: true,
      clientX: 180,
      clientY: 302,
    })
    fireEvent.pointerMove(track, {
      pointerId: 8,
      pointerType: 'touch',
      isPrimary: true,
      clientX: 80,
      clientY: 302,
    })
    fireEvent.pointerUp(track, {
      pointerId: 8,
      pointerType: 'touch',
      isPrimary: true,
      clientX: 80,
      clientY: 302,
    })

    await waitFor(() => expect(onChange).toHaveBeenCalledWith('tasks'), { timeout: 2500 })
  })

  it('releases pointer capture and resets transform when resize aborts an active drag', () => {
    const onChange = vi.fn()
    const { container } = render(<PagerHarness onChange={onChange} />)
    const track = container.querySelector('.yachiyo-main-tab-pager') as HTMLElement
    const sourcePage = container.querySelector('.yachiyo-main-tab-page-source') as HTMLElement

    fireEvent.pointerDown(track, { pointerId: 55, pointerType: 'touch', isPrimary: true, clientX: 240, clientY: 300 })
    fireEvent.pointerMove(track, { pointerId: 55, pointerType: 'touch', isPrimary: true, clientX: 110, clientY: 302 })
    expect(screen.getByTestId('preview-tasks')).toBeTruthy()

    fireEvent(window, new Event('resize'))

    expect(releasePointerCaptureMock).toHaveBeenCalledWith(55)
    expect(track.getAttribute('data-phase')).toBe('idle')
    expect(sourcePage.style.transform).toBe('')
    expect(screen.queryByTestId('preview-tasks')).toBeNull()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('cancels an active page gesture as soon as a second touch begins', async () => {
    const onChange = vi.fn()
    const { container } = render(<PagerHarness onChange={onChange} />)
    const track = container.querySelector('.yachiyo-main-tab-pager') as HTMLElement

    fireEvent.pointerDown(track, {
      pointerId: 31,
      pointerType: 'touch',
      isPrimary: true,
      clientX: 240,
      clientY: 300,
    })
    fireEvent.pointerMove(track, {
      pointerId: 31,
      pointerType: 'touch',
      isPrimary: true,
      clientX: 100,
      clientY: 302,
    })
    expect(screen.getByTestId('preview-tasks')).toBeTruthy()

    fireEvent.pointerDown(track, {
      pointerId: 32,
      pointerType: 'touch',
      isPrimary: false,
      clientX: 180,
      clientY: 320,
    })
    await waitFor(() => expect(screen.queryByTestId('preview-tasks')).toBeNull(), { timeout: 2500 })
    fireEvent.pointerUp(track, {
      pointerId: 31,
      pointerType: 'touch',
      isPrimary: true,
      clientX: 100,
      clientY: 302,
    })

    expect(onChange).not.toHaveBeenCalled()
  })

  it('does not capture gestures from inputs or while touch exploration is active', () => {
    const onChange = vi.fn()
    const { container, rerender } = render(<PagerHarness onChange={onChange} />)
    const track = container.querySelector('.yachiyo-main-tab-pager') as HTMLElement
    const input = screen.getByRole('textbox', { name: 'draft' })

    fireEvent.pointerDown(input, { pointerId: 9, pointerType: 'touch', isPrimary: true, clientX: 200, clientY: 300 })
    fireEvent.pointerMove(track, { pointerId: 9, pointerType: 'touch', isPrimary: true, clientX: 40, clientY: 302 })
    expect(screen.queryByTestId('preview-tasks')).toBeNull()

    rerender(<PagerHarness onChange={onChange} touchExplorationEnabled />)
    fireEvent.pointerDown(track, { pointerId: 10, pointerType: 'touch', isPrimary: true, clientX: 220, clientY: 300 })
    fireEvent.pointerMove(track, { pointerId: 10, pointerType: 'touch', isPrimary: true, clientX: 40, clientY: 302 })
    expect(screen.queryByTestId('preview-tasks')).toBeNull()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('does not begin a page gesture while a portaled menu is open', () => {
    const onChange = vi.fn()
    const { container } = render(<PagerHarness onChange={onChange} />)
    const track = container.querySelector('.yachiyo-main-tab-pager') as HTMLElement
    const portal = document.createElement('div')
    portal.dataset.portal = 'true'
    portal.innerHTML = '<div role="menu"><button role="menuitem">Action</button></div>'
    document.body.appendChild(portal)

    fireEvent.pointerDown(track, {
      pointerId: 15,
      pointerType: 'touch',
      isPrimary: true,
      clientX: 240,
      clientY: 300,
    })
    fireEvent.pointerMove(track, {
      pointerId: 15,
      pointerType: 'touch',
      isPrimary: true,
      clientX: 40,
      clientY: 302,
    })

    expect(screen.queryByTestId('preview-tasks')).toBeNull()
    expect(onChange).not.toHaveBeenCalled()
    portal.remove()
  })

  it('cancels an active page gesture when a portaled layer opens', async () => {
    const onChange = vi.fn()
    const { container } = render(<PagerHarness onChange={onChange} />)
    const track = container.querySelector('.yachiyo-main-tab-pager') as HTMLElement

    fireEvent.pointerDown(track, {
      pointerId: 16,
      pointerType: 'touch',
      isPrimary: true,
      clientX: 240,
      clientY: 300,
    })
    fireEvent.pointerMove(track, {
      pointerId: 16,
      pointerType: 'touch',
      isPrimary: true,
      clientX: 100,
      clientY: 302,
    })
    expect(screen.getByTestId('preview-tasks')).toBeTruthy()

    const portal = document.createElement('div')
    portal.innerHTML = '<div class="mantine-Popover-dropdown">Actions</div>'
    document.body.appendChild(portal)

    await waitFor(() => expect(screen.queryByTestId('preview-tasks')).toBeNull(), { timeout: 2500 })
    fireEvent.pointerUp(track, {
      pointerId: 16,
      pointerType: 'touch',
      isPrimary: true,
      clientX: 100,
      clientY: 302,
    })

    expect(onChange).not.toHaveBeenCalled()
    portal.remove()
  })

  it('redirects rapid taps from the current presentation and only commits the newest target', async () => {
    const onChange = vi.fn()
    const { container } = render(<PagerHarness onChange={onChange} />)
    const sourcePage = container.querySelector('.yachiyo-main-tab-page-source') as HTMLElement

    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    fireEvent.click(screen.getByRole('button', { name: '任务' }))

    await waitFor(() => expect(onChange).toHaveBeenCalledWith('tasks'), { timeout: 2500 })
    expect(onChange).not.toHaveBeenCalledWith('settings')
    await waitFor(() => expect(sourcePage.style.transform).toBe(''), { timeout: 2500 })
  })

  it('uses the pointerup sample so pausing after a fast move cancels a short drag', async () => {
    const onChange = vi.fn()
    const { container } = render(<PagerHarness onChange={onChange} />)
    const track = container.querySelector('.yachiyo-main-tab-pager') as HTMLElement

    dispatchPointer(
      track,
      'pointerdown',
      { pointerId: 21, pointerType: 'touch', isPrimary: true, clientX: 240, clientY: 300 },
      100
    )
    dispatchPointer(
      track,
      'pointermove',
      { pointerId: 21, pointerType: 'touch', isPrimary: true, clientX: 210, clientY: 300 },
      120
    )
    dispatchPointer(
      track,
      'pointerup',
      { pointerId: 21, pointerType: 'touch', isPrimary: true, clientX: 210, clientY: 300 },
      320
    )

    await waitFor(() => expect(screen.queryByTestId('preview-tasks')).toBeNull(), { timeout: 2500 })
    expect(onChange).not.toHaveBeenCalled()
  })

  it('cancels an in-flight transition when the committed source tab is tapped', async () => {
    const onChange = vi.fn()
    render(<PagerHarness onChange={onChange} />)

    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    expect(screen.getByTestId('preview-settings')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '聊天' }))

    await waitFor(() => expect(screen.queryByTestId('preview-settings')).toBeNull(), { timeout: 2500 })
    expect(onChange).not.toHaveBeenCalled()
  })

  it('blocks tab switches cleanly when beforeChange dirty guard rejects navigation', async () => {
    const onChange = vi.fn()
    const beforeChange = vi.fn(() => Promise.resolve(false))
    const { container } = render(<PagerHarness onChange={onChange} beforeChange={beforeChange} />)
    const track = container.querySelector('.yachiyo-main-tab-pager') as HTMLElement
    const sourcePage = container.querySelector('.yachiyo-main-tab-page-source') as HTMLElement

    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    await waitFor(() => expect(beforeChange).toHaveBeenCalledWith('settings'))
    expect(onChange).not.toHaveBeenCalled()
    expect(track.getAttribute('data-phase')).toBe('idle')
    expect(sourcePage.style.transform).toBe('')
  })

  it('isolates render errors in both source and preview inside recoverable ErrorBoundaries', () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    let shouldCrashSource = true
    const onReturnToChat = vi.fn()

    function CrashableSource({ tab }: { tab: AndroidShellTab }) {
      if (tab === 'settings' && shouldCrashSource) {
        throw new Error('simulated settings crash')
      }
      return <div data-testid={`healthy-${tab}`}>{tab}</div>
    }

    function CrashablePreview({ tab }: { tab: AndroidShellTab }) {
      if (tab === 'tasks') {
        throw new Error('simulated preview crash')
      }
      return <div data-testid={`preview-${tab}`}>{tab}</div>
    }

    render(
      <PagerHarness
        initialActiveTab="settings"
        onReturnToChat={onReturnToChat}
        renderSourceOverride={(tab) => <CrashableSource tab={tab} />}
        renderPreviewOverride={(tab) => <CrashablePreview tab={tab} />}
      />
    )

    expect(screen.getByRole('alert')).toBeTruthy()
    expect(screen.getByText('simulated settings crash')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '返回聊天' }))
    expect(onReturnToChat).toHaveBeenCalledOnce()

    shouldCrashSource = false
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(screen.getByTestId('healthy-settings')).toBeTruthy()

    // Triggering a broken preview catches inside preview boundary without crashing source.
    fireEvent.click(screen.getByRole('button', { name: '任务' }))
    expect(screen.getByText('simulated preview crash')).toBeTruthy()
    expect(screen.getByTestId('healthy-settings')).toBeTruthy()

    consoleSpy.mockRestore()
  })

  it('does not coerce a non-navigation plugin page to the Chat index', () => {
    const onChange = vi.fn()
    const { container } = render(<PagerHarness onChange={onChange} initialActiveTab="plugin-hidden" />)
    const track = container.querySelector('.yachiyo-main-tab-pager') as HTMLElement

    expect(screen.getByRole('button', { name: '聊天' }).getAttribute('aria-current')).toBeNull()
    expect(container.querySelector('.yachiyo-bottom-nav-lens')?.hasAttribute('hidden')).toBe(true)
    fireEvent.pointerDown(track, {
      pointerId: 41,
      pointerType: 'touch',
      isPrimary: true,
      clientX: 240,
      clientY: 300,
    })
    fireEvent.pointerMove(track, {
      pointerId: 41,
      pointerType: 'touch',
      isPrimary: true,
      clientX: 90,
      clientY: 300,
    })

    expect(screen.queryByTestId('preview-tasks')).toBeNull()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('invokes onReselectTab when tapping the active tab at rest and keeps idle source free of transform/opacity', () => {
    const onChange = vi.fn()
    const onReselectTab = vi.fn()
    const { container } = render(
      <PagerHarness onChange={onChange} onReselectTab={onReselectTab} initialActiveTab="settings" />
    )
    const track = container.querySelector('.yachiyo-main-tab-pager') as HTMLElement
    const sourcePage = container.querySelector('.yachiyo-main-tab-page-source') as HTMLElement

    expect(track.getAttribute('data-phase')).toBe('idle')
    expect(sourcePage.style.transform).toBe('')
    expect(sourcePage.style.opacity).toBe('')

    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    expect(onReselectTab).toHaveBeenCalledWith('settings')
    expect(onChange).not.toHaveBeenCalled()
  })

  it('immediately aborts an in-flight transition when activeTab jumps externally (e.g. Live Island tap)', () => {
    const onChange = vi.fn()
    const view = render(
      <AndroidPagerGestureLockProvider>
        <AndroidMainTabPager
          activeTab="chat"
          items={items}
          onChange={onChange}
          interactionState={{
            systemGestureInsetsCssPx: { left: 0, right: 0 },
            touchExplorationEnabled: false,
          }}
          renderSource={(activity) => <div data-testid="ext-source-chat" data-activity={activity} />}
          renderPreview={(tab) => <div data-testid={`preview-${tab}`}>{tab}</div>}
        >
          fallback
        </AndroidMainTabPager>
      </AndroidPagerGestureLockProvider>
    )
    const track = view.container.querySelector('.yachiyo-main-tab-pager') as HTMLElement
    const sourcePage = view.container.querySelector('.yachiyo-main-tab-page-source') as HTMLElement

    fireEvent.pointerDown(track, { pointerId: 77, pointerType: 'touch', isPrimary: true, clientX: 240, clientY: 300 })
    fireEvent.pointerMove(track, { pointerId: 77, pointerType: 'touch', isPrimary: true, clientX: 120, clientY: 300 })
    expect(track.getAttribute('data-phase')).toBe('tracking')
    expect(screen.getByTestId('preview-tasks')).toBeTruthy()

    // External navigation jumps straight to 'settings' while dragging toward 'tasks'.
    view.rerender(
      <AndroidPagerGestureLockProvider>
        <AndroidMainTabPager
          activeTab="settings"
          items={items}
          onChange={onChange}
          interactionState={{
            systemGestureInsetsCssPx: { left: 0, right: 0 },
            touchExplorationEnabled: false,
          }}
          renderSource={(activity) => <div data-testid="ext-source-settings" data-activity={activity} />}
          renderPreview={(tab) => <div data-testid={`preview-${tab}`}>{tab}</div>}
        >
          fallback
        </AndroidMainTabPager>
      </AndroidPagerGestureLockProvider>
    )

    expect(releasePointerCaptureMock).toHaveBeenCalledWith(77)
    expect(track.getAttribute('data-phase')).toBe('idle')
    expect(sourcePage.style.transform).toBe('')
    expect(screen.queryByTestId('preview-tasks')).toBeNull()
    expect(screen.getByTestId('ext-source-settings')).toBeTruthy()
  })
})

describe('AndroidCodingHeaderContext', () => {
  it('injects and cleans up coding header slots without re-rendering sibling routes', () => {
    let siblingRenderCount = 0

    function HeaderConsumer() {
      const slot = useAndroidCodingHeaderCurrentSlot()
      return (
        <div data-testid="coding-header-consumer">
          {slot ? `${slot.mode}:${slot.title}:${slot.subtitle ?? ''}` : 'default-header'}
        </div>
      )
    }

    function SiblingRoute() {
      siblingRenderCount += 1
      return <div data-testid="sibling-route">sibling</div>
    }

    function CodingChild({ title, active }: { title: string; active: boolean }) {
      const available = useAndroidCodingHeaderAvailable()
      useAndroidCodingHeaderSlot(
        active
          ? {
              key: '/develop/proj-1',
              mode: 'project',
              title,
              subtitle: 'Vite · TS',
              statusTone: 'ready',
            }
          : null
      )
      return <div data-testid="coding-child">{available ? 'in-shell' : 'standalone'}</div>
    }

    const { rerender } = render(
      <AndroidCodingHeaderProvider>
        <HeaderConsumer />
        <SiblingRoute />
        <CodingChild title="my-app" active />
      </AndroidCodingHeaderProvider>
    )

    expect(screen.getByTestId('coding-child').textContent).toBe('in-shell')
    expect(screen.getByTestId('coding-header-consumer').textContent).toBe('project:my-app:Vite · TS')
    expect(siblingRenderCount).toBe(1)

    rerender(
      <AndroidCodingHeaderProvider>
        <HeaderConsumer />
        <SiblingRoute />
        <CodingChild title="my-app-v2" active={false} />
      </AndroidCodingHeaderProvider>
    )

    expect(screen.getByTestId('coding-header-consumer').textContent).toBe('default-header')
  })
})

describe('android-dirty-guard', () => {
  afterEach(() => {
    clearAndroidDirtyGuards()
  })

  it('intercepts matching reasons, respects confirmLeave result, and cleans up on unregister', async () => {
    const confirmLeave = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    const unregister = registerAndroidDirtyGuard('coding-editor:proj-1', {
      isDirty: () => true,
      reasons: ['back', 'tab-switch'],
      confirmLeave,
    })

    expect(hasActiveAndroidDirtyGuard('back')).toBe(true)
    expect(hasActiveAndroidDirtyGuard('tab-switch')).toBe(true)
    expect(hasActiveAndroidDirtyGuard('route-leave')).toBe(false)

    expect(await confirmAndroidDirtyGuards({ reason: 'back', fromPathname: '/develop/proj-1' })).toBe(false)
    expect(await confirmAndroidDirtyGuards({ reason: 'tab-switch', targetTab: 'chat' })).toBe(true)
    expect(confirmLeave).toHaveBeenCalledTimes(2)

    unregister()
    expect(hasActiveAndroidDirtyGuard('back')).toBe(false)
    expect(await confirmAndroidDirtyGuards({ reason: 'back' })).toBe(true)
  })
})
