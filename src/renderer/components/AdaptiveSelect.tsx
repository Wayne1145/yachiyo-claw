import {
  type ComboboxData,
  type ComboboxItem,
  Input,
  type SelectProps as MantineSelectProps,
  Popover,
  type PopoverProps,
  Text,
} from '@mantine/core'
import { IconCheck, IconChevronDown, IconSearch, IconX } from '@tabler/icons-react'
import { motion, useReducedMotion } from 'framer-motion'
import { type KeyboardEvent, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useAndroidPagerGestureLock } from '@/components/yachiyo/android-pager-gesture-lock'
import { resolveMobileTransition, SPRING_SNAPPY } from '@/components/yachiyo/mobile-motion'
import { attachAppleRubberBand } from '@/components/yachiyo/useAppleRubberBand'
import { triggerHaptic } from '@/mobile/haptics'

export interface AdaptiveSelectProps extends Omit<MantineSelectProps, 'onChange'> {
  onChange?: (value: string | null) => void
}

interface NormalizedOption {
  value: string
  label: string
  disabled: boolean
}

interface NormalizedGroup {
  group?: string
  items: NormalizedOption[]
}

const SEARCH_BAR_OPTION_THRESHOLD = 10

// Hold Mantine Popover mounted during the 120ms exit window without applying a
// second opacity fade on top of Framer Motion's inner exit animation (avoids opacity^2).
const POPOVER_HOLD_TRANSITION = {
  in: {},
  out: {},
  transitionProperty: 'none',
} as const

function predictInitialPosition(
  preferred: NonNullable<PopoverProps['position']>,
  triggerEl: HTMLElement | null
): NonNullable<PopoverProps['position']> {
  if (preferred.startsWith('top') || !triggerEl || typeof window === 'undefined') {
    return preferred
  }
  const viewportHeight = window.innerHeight || 0
  if (viewportHeight <= 0) return preferred
  const rect = triggerEl.getBoundingClientRect()
  if (rect.bottom > viewportHeight * 0.62) {
    return preferred.replace(/^bottom/, 'top') as NonNullable<PopoverProps['position']>
  }
  return preferred
}

function toNormalizedOption(item: string | ComboboxItem): NormalizedOption | null {
  if (typeof item === 'string') {
    return { value: item, label: item, disabled: false }
  }
  if (item && typeof item === 'object' && typeof item.value === 'string') {
    return {
      value: item.value,
      label: typeof item.label === 'string' ? item.label : item.value,
      disabled: Boolean(item.disabled),
    }
  }
  return null
}

function normalizeSelectData(data: ComboboxData | undefined): NormalizedGroup[] {
  if (!data || data.length === 0) return []
  const groups: NormalizedGroup[] = []
  let ungrouped: NormalizedOption[] = []

  const flushUngrouped = () => {
    if (ungrouped.length > 0) {
      groups.push({ items: ungrouped })
      ungrouped = []
    }
  }

  for (const entry of data) {
    if (typeof entry === 'object' && entry !== null && 'group' in entry && Array.isArray(entry.items)) {
      flushUngrouped()
      const normalizedItems: NormalizedOption[] = []
      for (const nested of entry.items) {
        const option = toNormalizedOption(nested)
        if (option) normalizedItems.push(option)
      }
      if (normalizedItems.length > 0) {
        groups.push({ group: entry.group, items: normalizedItems })
      }
      continue
    }
    const option = toNormalizedOption(entry as string | ComboboxItem)
    if (option) ungrouped.push(option)
  }

  flushUngrouped()
  return groups
}

export function AdaptiveSelect({
  data,
  value,
  defaultValue,
  onChange,
  label,
  description,
  error,
  required,
  withAsterisk,
  placeholder,
  disabled,
  searchable,
  clearable,
  allowDeselect = true,
  nothingFoundMessage,
  leftSection,
  rightSection,
  size,
  className,
  classNames,
  comboboxProps,
  style,
  w,
  id,
  name,
  'aria-label': ariaLabel,
}: AdaptiveSelectProps) {
  const { t } = useTranslation()
  const reducedMotion = useReducedMotion()
  const generatedId = useId()
  const triggerId = id ?? generatedId
  const listboxId = `${triggerId}-listbox`

  const isControlled = value !== undefined
  const [uncontrolledValue, setUncontrolledValue] = useState<string | null>(defaultValue ?? null)
  const currentValue = isControlled ? (value ?? null) : uncontrolledValue

  const [opened, setOpened] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [highlightedIndex, setHighlightedIndex] = useState(-1)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const optionsScrollerRef = useRef<HTMLDivElement | null>(null)
  const optionsInnerRef = useRef<HTMLDivElement | null>(null)

  useAndroidPagerGestureLock(opened)

  const groups = useMemo(() => normalizeSelectData(data), [data])
  const allOptions = useMemo(() => groups.flatMap((group) => group.items), [groups])
  const selectedOption = useMemo(
    () => allOptions.find((option) => option.value === currentValue) ?? null,
    [allOptions, currentValue]
  )

  const showSearch = allOptions.length > SEARCH_BAR_OPTION_THRESHOLD && searchable !== false
  const normalizedQuery = showSearch ? searchQuery.trim().toLowerCase() : ''

  const filteredGroups = useMemo(() => {
    if (!normalizedQuery) return groups
    const next: NormalizedGroup[] = []
    for (const group of groups) {
      const matched = group.items.filter(
        (item) =>
          item.label.toLowerCase().includes(normalizedQuery) || item.value.toLowerCase().includes(normalizedQuery)
      )
      if (matched.length > 0) {
        next.push({ group: group.group, items: matched })
      }
    }
    return next
  }, [groups, normalizedQuery])

  const filteredFlatOptions = useMemo(() => filteredGroups.flatMap((group) => group.items), [filteredGroups])

  useEffect(() => {
    if (!opened) {
      setSearchQuery('')
      setHighlightedIndex(-1)
      return
    }
    const selectedIdx = filteredFlatOptions.findIndex((item) => item.value === currentValue && !item.disabled)
    setHighlightedIndex(selectedIdx >= 0 ? selectedIdx : filteredFlatOptions.findIndex((item) => !item.disabled))
  }, [opened, currentValue, filteredFlatOptions])

  useEffect(() => {
    if (!opened || !showSearch) return
    // Only auto-focus the search input on fine-pointer desktop devices so
    // opening a >10-item popover on touch/mobile never pops the soft keyboard.
    const canAutoFocusSearch =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(hover: hover) and (pointer: fine)').matches
    if (!canAutoFocusSearch) return
    const timer = window.setTimeout(() => {
      searchInputRef.current?.focus()
    }, 30)
    return () => window.clearTimeout(timer)
  }, [opened, showSearch])

  const commitValue = (nextValue: string | null) => {
    if (!isControlled) setUncontrolledValue(nextValue)
    onChange?.(nextValue)
  }

  const handleSelectOption = (option: NormalizedOption) => {
    if (option.disabled) return
    triggerHaptic('selection')
    const isSame = option.value === currentValue
    if (isSame && allowDeselect && clearable) {
      commitValue(null)
    } else if (!isSame || !allowDeselect) {
      commitValue(option.value)
    } else {
      commitValue(option.value)
    }
    setOpened(false)
    // Release tap focus so touch devices never linger with a focus ring after selection.
    triggerRef.current?.blur()
  }

  const moveHighlight = (delta: 1 | -1) => {
    const count = filteredFlatOptions.length
    if (count === 0) return
    for (let step = 1; step <= count; step += 1) {
      const candidate = (highlightedIndex + delta * step + count) % count
      if (!filteredFlatOptions[candidate]?.disabled) {
        setHighlightedIndex(candidate)
        return
      }
    }
  }

  const preferredPosition = comboboxProps?.position ?? 'bottom-start'
  const [popoverPosition, setPopoverPosition] = useState<NonNullable<PopoverProps['position']>>(preferredPosition)
  const [resolvedPosition, setResolvedPosition] = useState<NonNullable<PopoverProps['position']>>(preferredPosition)
  useEffect(() => {
    setPopoverPosition(preferredPosition)
    setResolvedPosition(preferredPosition)
  }, [preferredPosition])

  const openDropdown = () => {
    const predicted = predictInitialPosition(preferredPosition, triggerRef.current)
    setPopoverPosition(predicted)
    setResolvedPosition(predicted)
    triggerHaptic('impact-light')
    setOpened(true)
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (disabled) return
    if (event.key === 'Escape') {
      if (opened) {
        event.preventDefault()
        setOpened(false)
      }
      return
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (!opened) openDropdown()
      else moveHighlight(1)
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      if (!opened) openDropdown()
      else moveHighlight(-1)
      return
    }
    if (event.key === 'Enter' && opened) {
      const active = filteredFlatOptions[highlightedIndex]
      if (active && !active.disabled) {
        event.preventDefault()
        handleSelectOption(active)
      }
    }
  }

  const extraDropdownClass =
    classNames && typeof classNames === 'object' && 'dropdown' in classNames && typeof classNames.dropdown === 'string'
      ? classNames.dropdown
      : ''
  const extraInputClass =
    classNames && typeof classNames === 'object' && 'input' in classNames && typeof classNames.input === 'string'
      ? classNames.input
      : ''
  const extraRootClass =
    classNames && typeof classNames === 'object' && 'root' in classNames && typeof classNames.root === 'string'
      ? classNames.root
      : ''

  const withinPortal = comboboxProps?.withinPortal ?? true
  const zIndex = comboboxProps?.zIndex ?? 2400
  const popoverWidth = comboboxProps?.width ?? 'target'

  const isOpened = opened && !disabled
  useEffect(() => {
    if (!isOpened) return
    const scroller = optionsScrollerRef.current
    const inner = optionsInnerRef.current
    if (!scroller || !inner) return
    return attachAppleRubberBand(scroller, inner, { allowTop: true, allowBottom: true })
  }, [isOpened])
  const isTopPlacement = resolvedPosition.startsWith('top')
  const verticalOffset = isTopPlacement ? 6 : -6
  const panelTransformOrigin = resolvedPosition.startsWith('left')
    ? 'center right'
    : resolvedPosition.startsWith('right')
      ? 'center left'
      : isTopPlacement
        ? 'bottom center'
        : 'top center'

  let flatCursor = -1

  return (
    <Input.Wrapper
      id={triggerId}
      label={label}
      description={description}
      error={error}
      required={required}
      withAsterisk={withAsterisk}
      size={size}
      w={w}
      style={style}
      className={`yachiyo-select-wrapper ${extraRootClass} ${className ?? ''}`.trim()}
    >
      {name && <input type="hidden" name={name} value={currentValue ?? ''} />}
      <Popover
        opened={isOpened}
        onChange={(next) => {
          if (disabled) return
          if (next) openDropdown()
          else setOpened(false)
        }}
        position={popoverPosition}
        onPositionChange={setResolvedPosition}
        width={popoverWidth}
        offset={6}
        withinPortal={withinPortal}
        zIndex={zIndex}
        trapFocus={false}
        returnFocus={false}
        transitionProps={{
          transition: POPOVER_HOLD_TRANSITION,
          duration: 0,
          exitDuration: reducedMotion ? 0 : 120,
        }}
        middlewares={{ flip: true, shift: { padding: 10 } }}
      >
        <Popover.Target>
          <div className="yachiyo-select-trigger-box" data-clearable={clearable && selectedOption && !disabled ? 'true' : 'false'}>
            <button
              ref={triggerRef}
              id={triggerId}
              type="button"
              role="combobox"
              aria-haspopup="listbox"
              aria-expanded={opened}
              aria-controls={listboxId}
              aria-label={ariaLabel ?? (typeof label === 'string' ? label : undefined)}
              disabled={disabled}
              className={`yachiyo-select-trigger ${extraInputClass}`.trim()}
              data-opened={opened ? 'true' : 'false'}
              data-has-value={selectedOption ? 'true' : 'false'}
              data-disabled={disabled ? 'true' : 'false'}
              data-size={typeof size === 'string' ? size : 'sm'}
              onClick={() => {
                if (disabled) return
                if (opened) setOpened(false)
                else openDropdown()
              }}
              onKeyDown={handleKeyDown}
            >
              {leftSection && <span className="yachiyo-select-section">{leftSection}</span>}
              <span className="yachiyo-select-value" data-placeholder={selectedOption ? 'false' : 'true'}>
                {selectedOption ? selectedOption.label : (placeholder ?? '')}
              </span>
              <span className="yachiyo-select-chevron" aria-hidden="true">
                {rightSection ?? <IconChevronDown size={16} stroke={1.9} />}
              </span>
            </button>
            {clearable && selectedOption && !disabled && (
              <button
                type="button"
                aria-label={String(t('清除'))}
                className="yachiyo-select-clear"
                onClick={(event) => {
                  event.stopPropagation()
                  triggerHaptic('selection')
                  commitValue(null)
                }}
              >
                <IconX size={14} stroke={2} aria-hidden="true" />
              </button>
            )}
          </div>
        </Popover.Target>

        <Popover.Dropdown
          className={`yachiyo-select-dropdown pointer-events-auto ${extraDropdownClass}`.trim()}
          data-glass="sheet"
          data-position={resolvedPosition}
          data-yachiyo-tab-swipe="block"
          onKeyDown={handleKeyDown}
        >
          <motion.div
            className="yachiyo-select-panel"
            data-position={resolvedPosition}
            initial={reducedMotion ? { opacity: 1 } : { opacity: 0, scale: 0.88, y: verticalOffset }}
            animate={
              isOpened
                ? { opacity: 1, scale: 1, y: 0 }
                : reducedMotion
                  ? { opacity: 0 }
                  : { opacity: 0, scale: 0.9, y: verticalOffset }
            }
            transition={
              isOpened
                ? resolveMobileTransition(SPRING_SNAPPY, reducedMotion)
                : { duration: reducedMotion ? 0.01 : 0.12, ease: [0.22, 1, 0.36, 1] }
            }
            style={{ transformOrigin: panelTransformOrigin }}
          >
            {showSearch && (
              <div className="yachiyo-select-search">
                <IconSearch size={15} stroke={1.8} className="yachiyo-select-search-icon" aria-hidden="true" />
                <input
                  ref={searchInputRef}
                  type="search"
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.currentTarget.value)}
                  placeholder={String(t('搜索选项…'))}
                  aria-label={String(t('搜索选项'))}
                  className="yachiyo-select-search-input"
                />
                {searchQuery && (
                  <button
                    type="button"
                    className="yachiyo-select-search-clear"
                    aria-label={String(t('清空搜索'))}
                    onClick={() => setSearchQuery('')}
                  >
                    <IconX size={13} stroke={2.1} aria-hidden="true" />
                  </button>
                )}
              </div>
            )}

            <div ref={optionsScrollerRef} id={listboxId} role="listbox" className="yachiyo-select-options">
              <div ref={optionsInnerRef} className="yachiyo-select-options-inner">
                {filteredGroups.length === 0 ? (
                  <div className="yachiyo-select-empty">
                    <Text size="xs" c="dimmed">
                      {nothingFoundMessage ?? t('没有匹配的选项')}
                    </Text>
                  </div>
                ) : (
                  filteredGroups.map((group, groupIdx) => (
                    <div key={group.group ?? `group-${groupIdx}`} className="yachiyo-select-group">
                      {group.group && <div className="yachiyo-select-group-label">{group.group}</div>}
                      {group.items.map((option) => {
                        flatCursor += 1
                        const optionIndex = flatCursor
                        const isSelected = option.value === currentValue
                        const isHighlighted = optionIndex === highlightedIndex
                        return (
                          <button
                            key={option.value}
                            type="button"
                            role="option"
                            aria-selected={isSelected}
                            disabled={option.disabled}
                            className="yachiyo-select-option"
                            data-selected={isSelected ? 'true' : 'false'}
                            data-highlighted={isHighlighted ? 'true' : 'false'}
                            onMouseEnter={() => setHighlightedIndex(optionIndex)}
                            onClick={() => handleSelectOption(option)}
                          >
                            <span className="yachiyo-select-option-label">{option.label}</span>
                            {isSelected && (
                              <IconCheck
                                size={16}
                                stroke={2.2}
                                className="yachiyo-select-option-check"
                                aria-hidden="true"
                              />
                            )}
                          </button>
                        )
                      })}
                    </div>
                  ))
                )}
              </div>
            </div>
          </motion.div>
        </Popover.Dropdown>
      </Popover>
    </Input.Wrapper>
  )
}
