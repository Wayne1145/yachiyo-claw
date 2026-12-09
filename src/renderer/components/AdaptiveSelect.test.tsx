/** @vitest-environment jsdom */
import { MantineProvider } from '@mantine/core'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AdaptiveSelect } from './AdaptiveSelect'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

describe('AdaptiveSelect', () => {
  beforeEach(() => {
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
    vi.stubGlobal(
      'ResizeObserver',
      class ResizeObserverMock {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    )
  })

  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('opens an in-place anchored Liquid Glass popover without rendering a nested Vaul drawer or search bar for <= 10 options', () => {
    const onChange = vi.fn()
    render(
      <MantineProvider>
        <AdaptiveSelect
          label="当前工作区"
          searchable
          value="default"
          data={[
            { value: 'default', label: '默认内部工作区' },
            { value: 'proj-a', label: '示例项目' },
          ]}
          onChange={onChange}
        />
      </MantineProvider>
    )

    const trigger = screen.getByRole('combobox', { name: '当前工作区' })
    expect(trigger.textContent).toContain('默认内部工作区')
    expect(document.querySelector('[data-vaul-drawer]')).toBeNull()

    fireEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    // <= 10 options: never clutter the popover with a search box.
    expect(screen.queryByRole('searchbox')).toBeNull()
    expect(document.querySelector('.yachiyo-select-dropdown[data-glass="sheet"]')).toBeTruthy()
    expect(document.querySelector('[data-vaul-drawer]')).toBeNull()

    fireEvent.click(screen.getByRole('option', { name: '示例项目' }))
    expect(onChange).toHaveBeenCalledWith('proj-a')
  })

  it('supports grouped data and shows search filtering only when options exceed 10', () => {
    const onChange = vi.fn()
    const items = Array.from({ length: 12 }, (_, idx) => ({
      value: `opt-${idx + 1}`,
      label: `Option ${idx + 1}`,
    }))
    render(
      <MantineProvider>
        <AdaptiveSelect
          label="长列表"
          value="opt-1"
          data={[
            { group: '第一组', items: items.slice(0, 6) },
            { group: '第二组', items: items.slice(6) },
          ]}
          onChange={onChange}
        />
      </MantineProvider>
    )

    fireEvent.click(screen.getByRole('combobox', { name: '长列表' }))
    const search = screen.getByRole('searchbox', { name: '搜索选项' })
    expect(search).toBeTruthy()
    expect(screen.getByText('第一组')).toBeTruthy()

    fireEvent.change(search, { target: { value: 'Option 11' } })
    expect(screen.queryByRole('option', { name: 'Option 1' })).toBeNull()
    fireEvent.click(screen.getByRole('option', { name: 'Option 11' }))
    expect(onChange).toHaveBeenCalledWith('opt-11')
  })

  it('supports string options and clearable trigger button without nesting interactive elements', () => {
    const onChange = vi.fn()
    render(
      <MantineProvider>
        <AdaptiveSelect label="Format" clearable value="Markdown" data={['Markdown', 'TXT', 'HTML']} onChange={onChange} />
      </MantineProvider>
    )

    const clearButton = screen.getByRole('button', { name: '清除' })
    expect(clearButton.closest('button[role="combobox"]')).toBeNull()
    fireEvent.click(clearButton)
    expect(onChange).toHaveBeenCalledWith(null)
  })

  it('does not auto-focus the search input on touch devices, and auto-focuses only on fine-pointer desktop', () => {
    vi.useFakeTimers()
    try {
      const items = Array.from({ length: 12 }, (_, idx) => ({
        value: `opt-${idx + 1}`,
        label: `Option ${idx + 1}`,
      }))

      // Default matchMedia stub returns matches: false (touch/coarse pointer) -> must not summon soft keyboard.
      const { unmount } = render(
        <MantineProvider>
          <AdaptiveSelect label="移动端列表" value="opt-1" data={items} />
        </MantineProvider>
      )
      fireEvent.click(screen.getByRole('combobox', { name: '移动端列表' }))
      const mobileSearch = screen.getByRole('searchbox', { name: '搜索选项' })
      vi.advanceTimersByTime(60)
      expect(document.activeElement).not.toBe(mobileSearch)
      unmount()

      // Fine-pointer desktop -> auto-focuses search input for keyboard filtering.
      vi.stubGlobal(
        'matchMedia',
        vi.fn().mockImplementation((query: string) => ({
          matches: query === '(hover: hover) and (pointer: fine)',
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          addListener: vi.fn(),
          removeListener: vi.fn(),
        }))
      )
      render(
        <MantineProvider>
          <AdaptiveSelect label="桌面端列表" value="opt-1" data={items} />
        </MantineProvider>
      )
      fireEvent.click(screen.getByRole('combobox', { name: '桌面端列表' }))
      const desktopSearch = screen.getByRole('searchbox', { name: '搜索选项' })
      vi.advanceTimersByTime(60)
      expect(document.activeElement).toBe(desktopSearch)
    } finally {
      vi.useRealTimers()
    }
  })

  it('aligns transformOrigin to bottom center and sets data-position when opened upward', () => {
    render(
      <MantineProvider>
        <AdaptiveSelect
          label="底部选择器"
          value="a"
          data={['a', 'b']}
          comboboxProps={{ position: 'top-start' }}
        />
      </MantineProvider>
    )

    fireEvent.click(screen.getByRole('combobox', { name: '底部选择器' }))
    const dropdown = document.querySelector('.yachiyo-select-dropdown') as HTMLElement | null
    const panel = document.querySelector('.yachiyo-select-panel') as HTMLElement | null
    expect(dropdown?.getAttribute('data-position')).toBe('top-start')
    expect(panel?.style.transformOrigin).toBe('bottom center')
  })

  it('pre-predicts upward placement on frame 0 when the trigger sits in the lower viewport', () => {
    const prevInnerHeight = window.innerHeight
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 844 })
    try {
      render(
        <MantineProvider>
          <AdaptiveSelect label="贴底选择器" value="a" data={['a', 'b']} />
        </MantineProvider>
      )

      const trigger = screen.getByRole('combobox', { name: '贴底选择器' })
      const triggerBox = trigger.closest('.yachiyo-select-trigger-box') as HTMLElement | null
      const lowerRect = {
        top: 660,
        bottom: 704,
        left: 16,
        right: 374,
        width: 358,
        height: 44,
        x: 16,
        y: 660,
        toJSON: () => ({}),
      }
      vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(lowerRect)
      if (triggerBox) vi.spyOn(triggerBox, 'getBoundingClientRect').mockReturnValue(lowerRect)

      fireEvent.click(trigger)
      const panel = document.querySelector('.yachiyo-select-panel') as HTMLElement | null
      expect(panel?.getAttribute('data-position')).toBe('top-start')
      expect(panel?.style.transformOrigin).toBe('bottom center')
    } finally {
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: prevInnerHeight })
    }
  })
})
