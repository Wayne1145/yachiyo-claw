import type { Session } from '@shared/types'
import { useAtomValue } from 'jotai'
import { Loader2, ScanSearch, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import Message from '@/components/chat/Message'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import Mark from '@/components/common/Mark'
import { BlockCodeCollapsedStateProvider } from '@/components/Markdown'
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command'
import { attachAppleRubberBand } from '@/components/yachiyo/useAppleRubberBand'
import { useIsSmallScreen } from '@/hooks/useScreenChange'
import { cn } from '@/lib/utils'
import { triggerHaptic } from '@/mobile/haptics'
import { currentSessionIdAtom } from '@/stores/atoms'
import { switchCurrentSession } from '@/stores/session/crud'
import { searchSessions } from '@/stores/sessionHelpers'
import { useUIStore } from '@/stores/uiStore'
import * as scrollActions from '../stores/scrollActions'
import './search-dialog.css'

function RubberBandCommandList({ children }: { children: React.ReactNode }) {
  const [scrollerEl, setScrollerEl] = useState<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!scrollerEl) return
    const target =
      scrollerEl.querySelector<HTMLElement>('[cmdk-list-sizer]') ??
      (scrollerEl.firstElementChild instanceof HTMLElement ? scrollerEl.firstElementChild : null)
    if (!target) return
    return attachAppleRubberBand(scrollerEl, target, {
      allowTop: false,
      allowBottom: true,
      alwaysBounce: true,
    })
  }, [scrollerEl])

  return <CommandList ref={setScrollerEl}>{children}</CommandList>
}

export default function SearchDialogContent() {
  const isSmallScreen = useIsSmallScreen()
  const open = useUIStore((s) => s.openSearchDialog)
  const setOpen = useUIStore((s) => s.setOpenSearchDialog)
  const globalOnly = useUIStore((s) => s.searchDialogGlobalOnly)
  const [mode, setMode] = useState<'command' | 'search-result'>('command')
  const [loading, setLoading] = useState<boolean>(false)
  const [searchInput, _setSearchInput] = useState('')
  const [searchResult, setSearchResult] = useState<Session[]>([])
  const [searchResultMarks, setSearchResultMarks] = useState<string[]>([])
  const { t } = useTranslation()
  const ref = useRef<HTMLInputElement>(null)
  const searchSeqRef = useRef(0)
  const scrollSeqRef = useRef(0)
  const scrollTimerRef = useRef<number | null>(null)

  const currentSessionId = useAtomValue(currentSessionIdAtom)

  const cancelPendingScroll = useCallback(() => {
    scrollSeqRef.current += 1
    if (scrollTimerRef.current !== null) {
      window.clearTimeout(scrollTimerRef.current)
      scrollTimerRef.current = null
    }
  }, [])

  useEffect(() => {
    return () => {
      searchSeqRef.current += 1
      cancelPendingScroll()
    }
  }, [cancelPendingScroll])

  useEffect(() => {
    if (!open) {
      searchSeqRef.current += 1
      setLoading(false)
      setMode('command')
      setSearchResult([])
      setSearchResultMarks([])
      return
    }
    cancelPendingScroll()
    const timer = window.setTimeout(() => {
      ref.current?.focus()
      ref.current?.select() // 全选
    }, 120)
    return () => window.clearTimeout(timer)
  }, [open, cancelPendingScroll])

  const handleClose = useCallback(() => {
    setOpen(false)
  }, [setOpen])

  const onSearchInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    const input = e.currentTarget.value
    searchSeqRef.current += 1
    setLoading(false)
    setMode('command')
    _setSearchInput(input)
  }

  const onSearchClick = async (flag: 'current-session' | 'global') => {
    const query = searchInput.trim()
    if (!query) return
    cancelPendingScroll()
    const seq = ++searchSeqRef.current
    setMode('search-result')
    setSearchResult([])
    setSearchResultMarks([query])
    if (flag === 'current-session' && !currentSessionId) {
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      await searchSessions(query, flag === 'current-session' ? (currentSessionId ?? undefined) : undefined, (batches) => {
        if (searchSeqRef.current !== seq) return
        setSearchResult((prev) => [...prev, ...batches])
      })
    } finally {
      if (searchSeqRef.current === seq) {
        setLoading(false)
        if (!isSmallScreen) ref.current?.select()
      }
    }
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (globalOnly && e.key === 'Enter' && searchInput.trim()) {
      e.preventDefault()
      void onSearchClick('global')
    }
  }

  return (
    <AdaptiveModal
      className="yachiyo-search-dialog settings-surface"
      classNames={{
        overlay: 'yachiyo-search-dialog-backdrop',
        content: 'yachiyo-search-dialog-paper',
        body: 'yachiyo-search-dialog-content',
      }}
      opened={open}
      onClose={handleClose}
      centered
      withCloseButton={false}
      size={mode === 'search-result' ? 'lg' : 'md'}
      trapFocus={false}
    >
      <div className="yachiyo-search-dialog-body">
        <Command className="yachiyo-search-command" shouldFilter={false} filter={() => 1}>
          <div className="yachiyo-search-input-row">
            <div className="yachiyo-search-input-wrap" data-has-value={searchInput ? 'true' : 'false'}>
              <CommandInput
                ref={ref}
                autoFocus={!isSmallScreen}
                value={searchInput}
                onInput={onSearchInput}
                onKeyDown={onKeyDown}
                className="yachiyo-search-command-input border-none shadow-none"
                placeholder={globalOnly ? `${t('Search conversations')}...` : `${t('Type a command or search')}...`}
              />
              {searchInput && (
                <button
                  type="button"
                  className="yachiyo-search-clear-button"
                  aria-label={String(t('Clear'))}
                  onClick={() => {
                    triggerHaptic('selection')
                    searchSeqRef.current += 1
                    setLoading(false)
                    setMode('command')
                    _setSearchInput('')
                    setSearchResult([])
                    setSearchResultMarks([])
                    ref.current?.focus()
                  }}
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              )}
            </div>
            {globalOnly && (
              <button
                type="button"
                className="yachiyo-search-submit-button"
                disabled={!searchInput.trim() || loading}
                onClick={() => void onSearchClick('global')}
              >
                {t('Search')}
              </button>
            )}
            <button
              type="button"
              className="yachiyo-search-close-button"
              aria-label={String(t('Close'))}
              onClick={handleClose}
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
          {mode === 'command' && !globalOnly && (
            <RubberBandCommandList>
              <CommandEmpty>{t('No results found')}</CommandEmpty>
              <CommandGroup heading={t('Search')}>
                <CommandItem
                  value="search-current-session"
                  className="yachiyo-search-command-item"
                  onSelect={() => {
                    triggerHaptic('selection')
                    void onSearchClick('current-session')
                  }}
                >
                  <ScanSearch className="mr-2 h-4 w-4 shrink-0" />
                  <span className="min-w-0 truncate">
                    {t('Search in Current Conversation')}
                    {searchInput.length > 0 ? ` "${searchInput}"` : ''}
                  </span>
                </CommandItem>
                <CommandItem
                  value="search-global"
                  className="yachiyo-search-command-item"
                  onSelect={() => {
                    triggerHaptic('selection')
                    void onSearchClick('global')
                  }}
                >
                  <ScanSearch className="mr-2 h-4 w-4 shrink-0" />
                  <span className="min-w-0 truncate">
                    {t('Search All Conversations')}
                    {searchInput.length > 0 ? ` "${searchInput}"` : ''}
                  </span>
                </CommandItem>
              </CommandGroup>
            </RubberBandCommandList>
          )}
          {mode === 'command' && globalOnly && searchInput.trim().length > 0 && (
            <RubberBandCommandList>
              <CommandGroup heading={t('Search')}>
                <CommandItem
                  value="search-global"
                  className="yachiyo-search-command-item"
                  onSelect={() => {
                    triggerHaptic('selection')
                    void onSearchClick('global')
                  }}
                >
                  <ScanSearch className="mr-2 h-4 w-4 shrink-0" />
                  <span className="min-w-0 truncate">
                    {t('Search All Conversations')}
                    {` "${searchInput}"`}
                  </span>
                </CommandItem>
              </CommandGroup>
            </RubberBandCommandList>
          )}
          {mode === 'search-result' && loading && (
            <div className="flex justify-center items-center py-6">
              <Loader2 className="animate-spin text-chatbox-tint-brand" />
            </div>
          )}
          {mode === 'search-result' && !loading && (
            <BlockCodeCollapsedStateProvider defaultCollapsed={true}>
              <Mark marks={searchResultMarks}>
                <RubberBandCommandList>
                  <CommandEmpty>
                    <div className="yachiyo-search-empty">
                      <span className="yachiyo-search-empty-icon" aria-hidden="true">
                        <ScanSearch className="h-5 w-5" />
                      </span>
                      <span className="yachiyo-search-empty-title">{t('No results found')}</span>
                    </div>
                  </CommandEmpty>
                  {searchResult.map((result, i) => (
                    <CommandGroup
                      key={`${result.id}-${i}`}
                      heading={`${t('Chat')} "${result.name}":`}
                      className={cn('[&_[cmdk-group-heading]]:font-semibold', '[&_[cmdk-group-heading]]:opacity-70')}
                    >
                      {result.messages.map((message, j) => (
                        <CommandItem
                          key={`${result.id}-${message.id}-${j}`}
                          value={`result-${i}-${j}`}
                          className="yachiyo-search-command-item yachiyo-search-result-item my-1 cursor-pointer"
                          onSelect={() => {
                            triggerHaptic('selection')
                            const targetSessionId = result.id
                            const targetMessageId = message.id
                            const needsSwitch = currentSessionId !== targetSessionId

                            cancelPendingScroll()
                            const scrollSeq = scrollSeqRef.current

                            if (needsSwitch) {
                              switchCurrentSession(targetSessionId)
                            }

                            handleClose()

                            // Cancellable retry loop so unmount or reopen never leaks timers
                            const scheduleScroll = (attempt = 0, maxAttempts = 10) => {
                              if (scrollSeqRef.current !== scrollSeq) return
                              const delay = needsSwitch ? (attempt === 0 ? 300 : 200) : 100
                              scrollTimerRef.current = window.setTimeout(async () => {
                                scrollTimerRef.current = null
                                if (scrollSeqRef.current !== scrollSeq) return
                                const success = await scrollActions.scrollToMessage(targetSessionId, targetMessageId)
                                if (!success && attempt < maxAttempts && scrollSeqRef.current === scrollSeq) {
                                  scheduleScroll(attempt + 1, maxAttempts)
                                }
                              }, delay)
                            }

                            scheduleScroll()
                          }}
                        >
                          {/* 下面这个隐藏元素，是为了避免这个问题：
                                                        当搜索结果列表中出现重复的元素（相同的消息），此时键盘上下键选中第二条重复消息，继续按向下键会错误切换到第一条重复消息；并且当选中其中一条消息时，重复的消息同样会有选中的显示样式。
                                                        这些异常都会影响使用。我猜测可能和默认行为是根据元素内容进行判断的，因此加上这个唯一的隐藏元素可以规避问题。 */}
                          <span className="hidden">
                            {result.id}-{message.id}-{i}-{j}
                          </span>
                          <Message
                            id={message.id}
                            key={`msg-${message.id}`}
                            sessionId={result.id}
                            sessionType={result.type || 'chat'}
                            msg={message}
                            className="w-full"
                            buttonGroup="none"
                            small
                            assistantAvatarKey={result.assistantAvatarKey}
                            sessionPicUrl={result.picUrl}
                          />
                        </CommandItem>
                      ))}
                    </CommandGroup>
                  ))}
                </RubberBandCommandList>
              </Mark>
            </BlockCodeCollapsedStateProvider>
          )}
        </Command>
      </div>
    </AdaptiveModal>
  )
}
