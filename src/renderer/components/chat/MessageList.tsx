import NiceModal from '@ebay/nice-modal-react'
import { ActionIcon, Button, Flex, Stack, Text, Transition } from '@mantine/core'
import { useThrottledCallback } from '@mantine/hooks'
import type { Session, Message as SessionMessage, SessionThreadBrief } from '@shared/types'
import {
  IconAlignRight,
  IconArrowBarToUp,
  IconArrowUp,
  IconChevronLeft,
  IconChevronRight,
  IconListTree,
  IconMessagePlus,
  IconPencil,
  IconSwitch3,
  IconTrash,
} from '@tabler/icons-react'
import { useAtomValue, useSetAtom } from 'jotai'
import {
  type ComponentPropsWithoutRef,
  createContext,
  type FC,
  forwardRef,
  memo,
  type UIEventHandler,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import { Virtuoso, type VirtuosoHandle } from 'react-virtuoso'
import { platformTypeAtom } from '@/hooks/useNeedRoomForWinControls'
import { useIsSmallScreen } from '@/hooks/useScreenChange'
import { useInAndroidAppShell } from '@/components/yachiyo/AndroidAppShellContext'
import { attachAppleRubberBand } from '@/components/yachiyo/useAppleRubberBand'
import { cn } from '@/lib/utils'
import { triggerHaptic } from '@/mobile/haptics'
import * as atoms from '@/stores/atoms'
import {
  clearScrollPositionCache,
  getScrollPosition,
  setScrollPosition,
} from '@/stores/session/scrollPositionCache'
import {
  deleteFork,
  expandFork,
  moveThreadToConversations,
  removeMessage,
  removeThread,
  switchFork,
  switchThread,
} from '@/stores/sessionActions'
import { getAllMessageList, getCurrentThreadHistoryHash } from '@/stores/sessionHelpers'
import { settingsStore } from '@/stores/settingsStore'
import { useUIStore } from '@/stores/uiStore'
import ActionMenu from '../ActionMenu'

import { ErrorBoundary } from '../common/ErrorBoundary'
import { ScalableIcon } from '../common/ScalableIcon'
import { BlockCodeCollapsedStateProvider } from '../Markdown'
import Message from './Message'
import MessageNavigation, { ScrollToBottomButton } from './MessageNavigation'
import SummaryMessage from './SummaryMessage'

export { clearScrollPositionCache }

export interface MessageListRef {
  scrollToTop: (behavior?: ScrollBehavior) => void
  scrollToBottom: (behavior?: ScrollBehavior) => void
  setIsNewMessage: (flag: boolean) => void
}

export interface MessageListProps {
  className?: string
  currentSession: Session
}

type MessageRenderItem =
  | {
      type: 'message'
      key: string
      messages: [SessionMessage]
    }
  | {
      type: 'group'
      key: string
      messages: [SessionMessage] | [SessionMessage, SessionMessage]
    }

function normalizeScrollBehavior(behavior: ScrollBehavior = 'auto'): ScrollBehavior {
  // Chromium 83-107 throws TypeError for behavior: 'instant'; 'auto' is the cross-version instant jump.
  return behavior === 'instant' ? 'auto' : behavior
}

const VirtuosoListTargetContext = createContext<((node: HTMLDivElement | null) => void) | null>(null)

const VirtuosoRubberBandList = forwardRef<HTMLDivElement, ComponentPropsWithoutRef<'div'>>((props, forwardedRef) => {
  const onListNode = useContext(VirtuosoListTargetContext)
  const mergedRef = useCallback(
    (node: HTMLDivElement | null) => {
      if (typeof forwardedRef === 'function') {
        forwardedRef(node)
      } else if (forwardedRef) {
        forwardedRef.current = node
      }
      onListNode?.(node)
    },
    [forwardedRef, onListNode]
  )
  return <div {...props} ref={mergedRef} />
})

const androidMessageListComponents = {
  Header: () => <div className="yachiyo-message-list-header-clearance" aria-hidden="true" />,
  Footer: () => <div className="yachiyo-message-list-footer-clearance" aria-hidden="true" />,
  List: VirtuosoRubberBandList,
}

const mobileRubberBandComponents = {
  List: VirtuosoRubberBandList,
}

const MessageList = forwardRef<MessageListRef, MessageListProps>((props, ref) => {
  const { t } = useTranslation()
  const isSmallScreen = useIsSmallScreen()
  const widthFull = useUIStore((s) => s.widthFull)
  const inAndroidAppShell = useInAndroidAppShell()

  const { currentSession } = props

  const currentThreadHash = useMemo(
    () => currentSession && getCurrentThreadHistoryHash(currentSession),
    [currentSession]
  )
  const currentMessageList = useMemo(() => {
    const messages = getAllMessageList(currentSession)
    return inAndroidAppShell ? messages.filter((message) => message.role !== 'system') : messages
  }, [currentSession, inAndroidAppShell])

  const latestSummaryMessageId = useMemo(() => {
    for (let i = currentMessageList.length - 1; i >= 0; i--) {
      if (currentMessageList[i].isSummary) {
        return currentMessageList[i].id
      }
    }
    return null
  }, [currentMessageList])

  const renderItems = useMemo<MessageRenderItem[]>(() => {
    let latestUserIndex = -1

    for (let i = currentMessageList.length - 1; i >= 0; i--) {
      if (currentMessageList[i].role === 'user') {
        latestUserIndex = i
        break
      }
    }

    const shouldGroupLastTurn =
      latestUserIndex >= 0 &&
      (latestUserIndex === currentMessageList.length - 1 ||
        (latestUserIndex + 1 < currentMessageList.length &&
          currentMessageList[latestUserIndex + 1].role === 'assistant'))

    const items: MessageRenderItem[] = []

    for (let i = 0; i < currentMessageList.length; i++) {
      if (shouldGroupLastTurn && i === latestUserIndex) {
        const groupedMessages: [SessionMessage] | [SessionMessage, SessionMessage] =
          latestUserIndex + 1 < currentMessageList.length &&
          currentMessageList[latestUserIndex + 1].role === 'assistant'
            ? [currentMessageList[i], currentMessageList[i + 1]]
            : [currentMessageList[i]]

        items.push({
          type: 'group',
          key: `group-${groupedMessages.map((message) => message.id).join('-')}`,
          messages: groupedMessages,
        })
        if (groupedMessages.length === 2) {
          i++
        }
        continue
      }

      items.push({
        type: 'message',
        key: currentMessageList[i].id,
        messages: [currentMessageList[i]],
      })
    }

    return items
  }, [currentMessageList])

  const virtuoso = useRef<VirtuosoHandle>(null)
  const messageListRef = useRef<HTMLDivElement>(null)
  const [virtuosoScrollerEl, setVirtuosoScrollerEl] = useState<HTMLElement | null>(null)
  const [virtuosoListEl, setVirtuosoListEl] = useState<HTMLDivElement | null>(null)
  const handleVirtuosoScrollerRef = useCallback((node: HTMLElement | Window | null) => {
    setVirtuosoScrollerEl(node instanceof HTMLElement ? node : null)
  }, [])
  const handleVirtuosoListNode = useCallback((node: HTMLDivElement | null) => {
    setVirtuosoListEl(node)
  }, [])
  const androidHeaderClearanceRef = useRef(0)
  const prevFooterClearanceRef = useRef(0)
  const atBottomRef = useRef(false)
  const isUserTouchingRef = useRef(false)
  const userScrolledUpRef = useRef(false)
  const prevScrollTopRef = useRef<number | null>(null)
  const bottomScrollFrameRef = useRef<number>()
  const [messageViewportHeight, setMessageViewportHeight] = useState(0)
  const [isNewMessage, setIsNewMessage] = useState(false)
  const hasGeneratingMessage = useMemo(
    () => currentMessageList.some((message) => Boolean(message.generating)),
    [currentMessageList]
  )
  const prevGeneratingRef = useRef(hasGeneratingMessage)
  const prevSessionIdRef = useRef(currentSession.id)

  const setMessageListElement = useUIStore((s) => s.setMessageListElement)
  const setMessageScrolling = useUIStore((s) => s.setMessageScrolling)

  // message navigation handlers
  const [messageNavigationVisible, setMessageNavigationVisible] = useState(false)
  const handleMessageNavigationVisibleChanged = useCallback((v: boolean) => setMessageNavigationVisible(v), [])

  const handleScrollToTop = useCallback(() => {
    userScrolledUpRef.current = true
    if (inAndroidAppShell || isSmallScreen) triggerHaptic('selection')
    if (inAndroidAppShell) {
      virtuoso.current?.scrollTo({ top: 0, behavior: 'smooth' })
      return
    }
    virtuoso.current?.scrollToIndex({ index: 0, align: 'start', behavior: 'smooth' })
  }, [inAndroidAppShell, isSmallScreen])

  const handleScrollToBottom = useCallback(() => {
    userScrolledUpRef.current = false
    if (inAndroidAppShell || isSmallScreen) triggerHaptic('impact-light')
    const scroll = () => virtuoso.current?.scrollTo({ top: Infinity, behavior: 'smooth' })
    if (!inAndroidAppShell) {
      setIsNewMessage(false)
      scroll()
      return
    }

    setIsNewMessage(false)
    if (bottomScrollFrameRef.current !== undefined) cancelAnimationFrame(bottomScrollFrameRef.current)
    bottomScrollFrameRef.current = requestAnimationFrame(() => {
      bottomScrollFrameRef.current = undefined
      scroll()
    })
  }, [inAndroidAppShell, isSmallScreen])

  const handleScrollToPrev = useCallback(() => {
    userScrolledUpRef.current = true
    if (inAndroidAppShell || isSmallScreen) triggerHaptic('selection')
    if (messageListRef?.current && virtuoso?.current) {
      const containerRect = messageListRef.current.getBoundingClientRect()
      for (let i = 0; i < renderItems.length; i++) {
        // 此处原本判断 role 的逻辑已在 renderItems 中处理
        const msgElement = messageListRef.current.querySelector(
          `[data-testid="virtuoso-item-list"] > [data-index="${i}"]`
        )
        if (msgElement) {
          const rect = msgElement.getBoundingClientRect()
          // 找到第一个出现在可视区域顶部的元素，滚动到上一条用户消息
          // +2 tolerance: smooth scroll + virtuoso height estimation can leave
          // the previous element's bottom a sub-pixel into the viewport,
          // causing the anchor to land one item too early.
          if (rect.bottom > containerRect.top + 2) {
            // If the current element's top is scrolled above the viewport and it
            // contains a user message (e.g. a long assistant response in a group),
            // scroll to the top of THIS element first to bring the question back.
            if (rect.top < containerRect.top - 2 && renderItems[i].messages.some((msg) => msg.role === 'user')) {
              virtuoso.current.scrollToIndex({
                index: i,
                align: 'start',
                offset: inAndroidAppShell ? -androidHeaderClearanceRef.current : isSmallScreen ? -28 : 0,
                behavior: 'smooth',
              })
              return
            }
            for (let j = i - 1; j >= 0; j--) {
              if (renderItems[j].messages.some((msg) => msg.role === 'user')) {
                virtuoso.current.scrollToIndex({
                  index: j,
                  align: 'start',
                  offset: inAndroidAppShell ? -androidHeaderClearanceRef.current : isSmallScreen ? -28 : 0,
                  behavior: 'smooth',
                })
                return
              }
            }
            // 没有上一条用户消息了，滚动到顶部
            if (inAndroidAppShell) virtuoso.current.scrollTo({ top: 0, behavior: 'smooth' })
            else virtuoso.current.scrollToIndex({ index: 0, align: 'start', behavior: 'smooth' })
            return
          }
        }
      }
    }
  }, [renderItems, inAndroidAppShell, isSmallScreen])

  const handleScrollToNext = useCallback(() => {
    if (messageListRef?.current && virtuoso?.current) {
      const containerRect = messageListRef.current.getBoundingClientRect()
      for (let i = 0; i < renderItems.length; i++) {
        const msgElement = messageListRef.current.querySelector(
          `[data-testid="virtuoso-item-list"] > [data-index="${i}"]`
        )
        if (msgElement) {
          const rect = msgElement.getBoundingClientRect()
          // 找到第一个出现在可视区域顶部的元素，滚动到下一条用户消息
          // +2 tolerance: see handleScrollToPrev comment
          if (rect.bottom > containerRect.top + 2) {
            for (let j = i + 1; j < renderItems.length; j++) {
              if (renderItems[j].messages.some((msg) => msg.role === 'user')) {
                virtuoso.current.scrollToIndex({
                  index: j,
                  align: 'start',
                  offset: inAndroidAppShell ? -androidHeaderClearanceRef.current : 0,
                  behavior: 'smooth',
                })
                return
              }
            }
            // 没有下一条用户消息了，滚动到底部
            virtuoso.current.scrollToIndex({ index: renderItems.length - 1, align: 'end', behavior: 'smooth' })
            return
          }
        }
      }
    }
  }, [renderItems, inAndroidAppShell])

  const [atBottom, setAtBottom] = useState(false)
  const [atTop, setAtTop] = useState(false)

  const handleAtBottomStateChange = useCallback((nextAtBottom: boolean) => {
    atBottomRef.current = nextAtBottom
    setAtBottom(nextAtBottom)
  }, [])

  useEffect(() => {
    if (prevSessionIdRef.current !== currentSession.id) {
      prevSessionIdRef.current = currentSession.id
      userScrolledUpRef.current = false
      prevScrollTopRef.current = null
      setIsNewMessage(false)
    }
  }, [currentSession.id])

  useEffect(() => {
    const wasGenerating = prevGeneratingRef.current
    prevGeneratingRef.current = hasGeneratingMessage
    // Keep the viewport-tall spacer intact while the user is reading at bottom so short replies
    // never snap upward the instant streaming ends; release it automatically when scrolled away.
    if (wasGenerating && !hasGeneratingMessage && !atBottomRef.current) {
      setIsNewMessage(false)
    }
  }, [hasGeneratingMessage])

  useEffect(() => {
    if (!virtuosoScrollerEl) return
    const onTouchStart = () => {
      isUserTouchingRef.current = true
    }
    const onTouchEnd = () => {
      isUserTouchingRef.current = false
      const distanceFromBottom =
        virtuosoScrollerEl.scrollHeight - (virtuosoScrollerEl.scrollTop + virtuosoScrollerEl.clientHeight)
      if (distanceFromBottom < 16) {
        userScrolledUpRef.current = false
      }
    }
    virtuosoScrollerEl.addEventListener('touchstart', onTouchStart, { passive: true })
    virtuosoScrollerEl.addEventListener('touchend', onTouchEnd, { passive: true })
    virtuosoScrollerEl.addEventListener('touchcancel', onTouchEnd, { passive: true })
    virtuosoScrollerEl.addEventListener('pointerdown', onTouchStart, { passive: true })
    virtuosoScrollerEl.addEventListener('pointerup', onTouchEnd, { passive: true })
    virtuosoScrollerEl.addEventListener('pointercancel', onTouchEnd, { passive: true })
    return () => {
      virtuosoScrollerEl.removeEventListener('touchstart', onTouchStart)
      virtuosoScrollerEl.removeEventListener('touchend', onTouchEnd)
      virtuosoScrollerEl.removeEventListener('touchcancel', onTouchEnd)
      virtuosoScrollerEl.removeEventListener('pointerdown', onTouchStart)
      virtuosoScrollerEl.removeEventListener('pointerup', onTouchEnd)
      virtuosoScrollerEl.removeEventListener('pointercancel', onTouchEnd)
    }
  }, [virtuosoScrollerEl])

  const [showScrollToPrev, setShowScrollToPrev] = useState(false)
  const lastScrollTop = useRef<number>()
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current)
      }
      if (bottomScrollFrameRef.current !== undefined) {
        cancelAnimationFrame(bottomScrollFrameRef.current)
      }
    }
  }, [])

  const handleScrollTopThrottled = useThrottledCallback((scrollTop?: number) => {
    if (typeof scrollTop === 'number' && typeof lastScrollTop.current === 'number') {
      if (scrollTop > 0 && scrollTop < lastScrollTop.current) {
        // 是向上滚动
        setShowScrollToPrev(true)
        if (timerRef.current) {
          clearTimeout(timerRef.current)
          timerRef.current = null
        }
        timerRef.current = setTimeout(() => setShowScrollToPrev(false), 3000)
      } else {
        setShowScrollToPrev(false)
        if (timerRef.current) {
          clearTimeout(timerRef.current)
          timerRef.current = null
        }
      }
    }
    lastScrollTop.current = scrollTop
  }, 256)

  const handleScroll = useCallback<UIEventHandler>(
    (e) => {
      const scrollTop = e.currentTarget.scrollTop
      const distanceFromBottom = e.currentTarget.scrollHeight - (scrollTop + e.currentTarget.clientHeight)
      if (prevScrollTopRef.current !== null && scrollTop < prevScrollTopRef.current - 2) {
        userScrolledUpRef.current = true
      } else if (!isUserTouchingRef.current && distanceFromBottom < 16) {
        userScrolledUpRef.current = false
      }
      prevScrollTopRef.current = scrollTop
      if (distanceFromBottom >= 0) {
        handleScrollTopThrottled(scrollTop)
      }
    },
    [handleScrollTopThrottled]
  )

  const handleFollowOutput = useCallback(
    (isAtBottom: boolean) => {
      if (isUserTouchingRef.current || userScrolledUpRef.current || !isAtBottom) {
        return false
      }
      return inAndroidAppShell ? 'auto' : 'smooth'
    },
    [inAndroidAppShell]
  )
  // message navigation handlers end

  useEffect(() => {
    const sessionId = currentSession.id
    setMessageScrolling(virtuoso)
    const currentVirtuoso = virtuoso.current // 清理时 virtuoso.current 已经为 null
    return () => {
      currentVirtuoso?.getState((state) => {
        if (state.ranges.length > 0) {
          // useEffect 可能执行两次，这里根据 ranges 判断是否为第一次 useEffect 严格测试导致的执行
          setScrollPosition(sessionId, state)
        }
      })
    }
  }, [currentSession.id, setMessageScrolling])
  // biome-ignore lint/correctness/useExhaustiveDependencies: 仅执行一次
  useEffect(() => {
    setMessageListElement(messageListRef)
  }, [])

  // Attach Apple rubber-band physics to Virtuoso's inner components.List wrapper
  // (NEVER translate [data-virtuoso-scroller] itself, which would distort Virtuoso's height math).
  useEffect(() => {
    if (!(inAndroidAppShell || isSmallScreen) || !virtuosoScrollerEl || !virtuosoListEl) return
    return attachAppleRubberBand(virtuosoScrollerEl, virtuosoListEl, {
      allowTop: true,
      allowBottom: true,
    })
  }, [inAndroidAppShell, isSmallScreen, virtuosoScrollerEl, virtuosoListEl])

  useEffect(() => {
    const element = messageListRef.current
    if (!element) {
      return
    }

    const updateViewportHeight = () => {
      const nextHeight = element.clientHeight
      setMessageViewportHeight((prev) => (prev === nextHeight ? prev : nextHeight))
    }

    updateViewportHeight()

    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', updateViewportHeight)
      return () => {
        window.removeEventListener('resize', updateViewportHeight)
      }
    }

    const observer = new ResizeObserver(() => {
      updateViewportHeight()
    })

    observer.observe(element)

    return () => {
      observer.disconnect()
    }
  }, [])

  useEffect(() => {
    const element = messageListRef.current
    if (!element || !inAndroidAppShell) return

    const shell = element.closest('.yachiyo-mobile-shell')
    const sessionShell = element.closest('.yachiyo-chat-session-shell') ?? shell
    const header = shell?.querySelector<HTMLElement>('.yachiyo-mobile-header-drawer')
    const composer = sessionShell?.querySelector<HTMLElement>('.yachiyo-chat-composer-wrapper')
    const updateClearances = () => {
      const viewportRect = element.getBoundingClientRect()
      const headerRect = header?.getBoundingClientRect()
      const headerOverlap =
        headerRect && headerRect.height > 0 && viewportRect.height > 0
          ? Math.max(0, Math.ceil(headerRect.bottom - viewportRect.top))
          : 0
      const measuredHeader = headerOverlap > 0 ? headerOverlap + 10 : 0
      androidHeaderClearanceRef.current = measuredHeader
      element.style.setProperty('--yachiyo-message-header-clearance', `${measuredHeader}px`)

      const composerRect = composer?.getBoundingClientRect()
      const composerOverlap =
        composerRect && composerRect.height > 0 && viewportRect.height > 0
          ? Math.max(0, Math.ceil(viewportRect.bottom - composerRect.top))
          : 0
      const nextFooterClearance = composerOverlap > 0 ? composerOverlap + 12 : 0
      element.style.setProperty('--yachiyo-message-footer-clearance', `${nextFooterClearance}px`)
      if (
        nextFooterClearance > prevFooterClearanceRef.current &&
        prevFooterClearanceRef.current > 0 &&
        atBottomRef.current &&
        !isUserTouchingRef.current &&
        !userScrolledUpRef.current
      ) {
        if (bottomScrollFrameRef.current !== undefined) cancelAnimationFrame(bottomScrollFrameRef.current)
        bottomScrollFrameRef.current = requestAnimationFrame(() => {
          bottomScrollFrameRef.current = undefined
          virtuoso.current?.scrollTo({ top: Infinity, behavior: 'auto' })
        })
      }
      prevFooterClearanceRef.current = nextFooterClearance
    }

    updateClearances()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', updateClearances)
      window.visualViewport?.addEventListener('resize', updateClearances)
      window.addEventListener('orientationchange', updateClearances)

      return () => {
        window.removeEventListener('resize', updateClearances)
        window.visualViewport?.removeEventListener('resize', updateClearances)
        window.removeEventListener('orientationchange', updateClearances)
        element.style.removeProperty('--yachiyo-message-header-clearance')
        element.style.removeProperty('--yachiyo-message-footer-clearance')
      }
    }

    const observer = new ResizeObserver(updateClearances)
    observer.observe(element)
    if (header) observer.observe(header)
    if (composer) observer.observe(composer)
    window.visualViewport?.addEventListener('resize', updateClearances)
    window.addEventListener('orientationchange', updateClearances)

    return () => {
      observer.disconnect()
      window.visualViewport?.removeEventListener('resize', updateClearances)
      window.removeEventListener('orientationchange', updateClearances)
      element.style.removeProperty('--yachiyo-message-header-clearance')
      element.style.removeProperty('--yachiyo-message-footer-clearance')
    }
  }, [inAndroidAppShell])

  const platformType = useAtomValue(platformTypeAtom)
  const {
    id: sessionId,
    name: sessionName,
    type: sessionType,
    assistantAvatarKey,
    picUrl: sessionPicUrl,
    messageForksHash,
  } = currentSession

  const renderMessageBlock = useCallback(
    (msg: SessionMessage, options: { isFirstItem: boolean; isLastItem: boolean }) => {
      return (
        <Stack key={msg.id} gap={0} pt={msg.role === 'user' ? 4 : 0}>
          {currentThreadHash[msg.id] && (
            <ThreadLabel thread={currentThreadHash[msg.id]} sessionId={sessionId} />
          )}
          <ErrorBoundary name={`message-item`}>
            {msg.isSummary ? (
              <SummaryMessage
                msg={msg}
                className={options.isFirstItem ? 'pt-4' : options.isLastItem ? '!pb-4' : ''}
                isLatestSummary={msg.id === latestSummaryMessageId}
                onDelete={() => removeMessage(sessionId, msg.id)}
                sessionId={sessionId}
              />
            ) : (
              <Message
                id={msg.id}
                msg={msg}
                sessionId={sessionId}
                sessionName={sessionName}
                sessionType={sessionType || 'chat'}
                className={options.isFirstItem ? 'pt-4' : options.isLastItem ? '!pb-4' : ''}
                collapseThreshold={msg.role === 'system' ? 1 : undefined}
                buttonGroup={options.isLastItem && msg.role === 'assistant' ? 'always' : 'auto'}
                assistantAvatarKey={assistantAvatarKey}
                sessionPicUrl={sessionPicUrl}
              />
            )}
          </ErrorBoundary>
          {messageForksHash?.[msg.id] && messageForksHash[msg.id].lists.length > 1 && (
            <Flex justify="flex-end" pr="md" mr="md" className="self-end">
              <ForkNav sessionId={sessionId} msgId={msg.id} forks={messageForksHash[msg.id]} />
            </Flex>
          )}
        </Stack>
      )
    },
    [
      sessionId,
      sessionName,
      sessionType,
      assistantAvatarKey,
      sessionPicUrl,
      messageForksHash,
      currentThreadHash,
      latestSummaryMessageId,
    ]
  )

  const renderItemContent = useCallback(
    (index: number, item: MessageRenderItem) => {
      const itemClassName = widthFull ? 'w-full' : 'max-w-4xl mx-auto'
      const isFirstItem = index === 0
      const isLastItem = index === renderItems.length - 1

      if (item.type === 'group') {
        return (
          <div className={itemClassName}>
            <div
              className={cn('flex flex-col', !isFirstItem && 'pt-5')}
              style={
                messageViewportHeight > 0 && isNewMessage
                  ? {
                      minHeight: inAndroidAppShell
                        ? `max(0px, calc(${messageViewportHeight}px - var(--yachiyo-message-header-clearance, 0px) - var(--yachiyo-message-footer-clearance, 0px)))`
                        : `${messageViewportHeight}px`,
                    }
                  : undefined
              }
            >
              {item.messages.map((message, messageIndex) =>
                renderMessageBlock(message, {
                  isFirstItem: isFirstItem && messageIndex === 0,
                  isLastItem: isLastItem && messageIndex === item.messages.length - 1,
                })
              )}
            </div>
          </div>
        )
      }

      return <div className={itemClassName}>{renderMessageBlock(item.messages[0], { isFirstItem, isLastItem })}</div>
    },
    [widthFull, renderItems.length, messageViewportHeight, isNewMessage, inAndroidAppShell, renderMessageBlock]
  )

  useImperativeHandle(ref, () => ({
    scrollToTop: (behavior = 'auto') => {
      userScrolledUpRef.current = true
      virtuoso.current?.scrollTo({ top: 0, behavior: normalizeScrollBehavior(behavior) })
    },
    scrollToBottom: (behavior = 'auto') => {
      userScrolledUpRef.current = false
      virtuoso.current?.scrollTo({ top: Infinity, behavior: normalizeScrollBehavior(behavior) })
    },
    setIsNewMessage: (value: boolean) => {
      if (value) userScrolledUpRef.current = false
      setIsNewMessage(value)
    },
  }))

  const restoredScrollSnapshot = getScrollPosition(currentSession.id)

  return (
    <div className={cn('w-full flex-1 min-h-0 mx-auto', props.className)}>
      <BlockCodeCollapsedStateProvider defaultCollapsed={!!settingsStore.getState().autoCollapseCodeBlock}>
        <div
          className={cn(
            'overflow-hidden h-full pr-0 relative',
            inAndroidAppShell ? 'pl-0 yachiyo-android-message-list' : 'pl-1 sm:pl-0'
          )}
          ref={messageListRef}
        >
          <VirtuosoListTargetContext.Provider value={handleVirtuosoListNode}>
            <Virtuoso
              style={{ scrollbarGutter: 'stable' }}
              className={platformType === 'win32' ? 'scrollbar-custom' : ''}
              data={renderItems}
              ref={virtuoso}
              scrollerRef={handleVirtuosoScrollerRef}
              followOutput={handleFollowOutput}
              atBottomThreshold={inAndroidAppShell || isSmallScreen ? 48 : 16}
              components={
                inAndroidAppShell
                  ? androidMessageListComponents
                  : isSmallScreen
                    ? mobileRubberBandComponents
                    : undefined
              }
              {...(restoredScrollSnapshot
                ? {
                    restoreStateFrom: restoredScrollSnapshot,
                    // 需要额外设置 initialScrollTop，否则恢复位置后 scrollTop 为 0。这时如果用户没有滚动，那么下次保存时 scrollTop 将记为 0，导致下一次恢复时位置始终为顶部。
                    initialScrollTop: restoredScrollSnapshot.scrollTop,
                  }
                : {
                    initialTopMostItemIndex: inAndroidAppShell
                      ? { index: Math.max(0, renderItems.length - 1), align: 'end' as const }
                      : Math.max(0, renderItems.length - 1),
                  })}
              increaseViewportBy={
                inAndroidAppShell || isSmallScreen ? { top: 600, bottom: 600 } : { top: 2000, bottom: 2000 }
              }
              itemContent={renderItemContent}
              atTopStateChange={setAtTop}
              atBottomStateChange={handleAtBottomStateChange}
              onScroll={handleScroll}
            />
          </VirtuosoListTargetContext.Provider>

          {!(isSmallScreen || inAndroidAppShell) ? (
            <MessageNavigation
              visible={messageNavigationVisible}
              onVisibleChange={handleMessageNavigationVisibleChanged}
              onScrollToTop={handleScrollToTop}
              onScrollToBottom={handleScrollToBottom}
              onScrollToPrev={handleScrollToPrev}
              onScrollToNext={handleScrollToNext}
            />
          ) : (
            <>
              <div
                className="pointer-events-none absolute left-0 right-0 z-20 flex justify-center px-3"
                style={
                  inAndroidAppShell
                    ? {
                        top: 'max(8px, var(--yachiyo-message-header-clearance, var(--flow-header-height, 56px)))',
                      }
                    : { top: '8px' }
                }
              >
                <Transition mounted={showScrollToPrev && !atTop} transition="fade-down">
                  {(transitionStyle) => (
                    <Flex
                      align="center"
                      style={transitionStyle}
                      className="yachiyo-scroll-jump-pill pointer-events-auto inline-flex items-center rounded-full border border-solid border-[var(--flow-divider,var(--chatbox-border-primary))] bg-[var(--flow-content-fill,var(--chatbox-background-primary))] px-1 shadow-md leading-tight"
                    >
                      <Button
                        variant="transparent"
                        classNames={{
                          section: '!mr-xxs',
                        }}
                        size="xs"
                        mih={44}
                        px={12}
                        c="chatbox-secondary"
                        onClick={handleScrollToTop}
                        leftSection={<ScalableIcon icon={IconArrowBarToUp} size={15} />}
                      >
                        {t('Return to the top')}
                      </Button>
                      <span
                        aria-hidden="true"
                        className="h-4 w-px shrink-0 bg-[var(--flow-divider,var(--chatbox-border-primary))]"
                      />
                      <Button
                        variant="transparent"
                        classNames={{
                          section: '!mr-xxs',
                        }}
                        size="xs"
                        mih={44}
                        px={12}
                        c="chatbox-secondary"
                        onClick={handleScrollToPrev}
                        leftSection={<ScalableIcon icon={IconArrowUp} size={15} />}
                      >
                        {t('Back to previous message')}
                      </Button>
                    </Flex>
                  )}
                </Transition>
              </div>
              <Transition mounted={!atBottom} transition="slide-up">
                {(transitionStyle) => (
                  <ScrollToBottomButton
                    inAndroidAppShell={inAndroidAppShell}
                    onClick={handleScrollToBottom}
                    style={transitionStyle}
                  />
                )}
              </Transition>
            </>
          )}
        </div>
      </BlockCodeCollapsedStateProvider>
    </div>
  )
})

export default memo(MessageList)

function ForkNav(props: { sessionId: string; msgId: string; forks: NonNullable<Session['messageForksHash']>[string] }) {
  const { sessionId, msgId, forks } = props
  const [flash, setFlash] = useState(false)
  const prevLength = useRef(forks.lists.length)
  const { t } = useTranslation()
  const isSmallScreen = useIsSmallScreen()
  const buttonSize = isSmallScreen ? 44 : 24
  const iconSize = isSmallScreen ? 18 : 16

  useEffect(() => {
    const previous = prevLength.current
    prevLength.current = forks.lists.length
    if (forks.lists.length > previous) {
      setFlash(true)
      const timer = setTimeout(() => setFlash(false), 2000)
      return () => clearTimeout(timer)
    }
  }, [forks.lists.length])

  return (
    <Flex gap={isSmallScreen ? 4 : 'xs'} align="center">
      <ActionIcon
        variant="subtle"
        size={buttonSize}
        radius="xl"
        color={flash ? 'chatbox-secondary' : 'chatbox-tertiary'}
        aria-label={String(t('Previous'))}
        onClick={() => void switchFork(sessionId, msgId, 'prev')}
      >
        <IconChevronLeft size={iconSize} />
      </ActionIcon>
      <ActionMenu
        position="bottom"
        items={[
          {
            text: t('expand'),
            icon: IconAlignRight,
            onClick: () => expandFork(sessionId, msgId),
          },
          {
            divider: true,
          },
          {
            doubleCheck: true,
            text: t('delete'),
            icon: IconTrash,
            onClick: () => deleteFork(sessionId, msgId),
          },
        ]}
      >
        <Text
          c={flash ? 'chatbox-secondary' : 'chatbox-tertiary'}
          size="xs"
          px={isSmallScreen ? 10 : 4}
          py={isSmallScreen ? 8 : 2}
          className={cn(
            'cursor-pointer tabular-nums inline-flex items-center justify-center',
            isSmallScreen && 'min-h-[44px] min-w-[44px]'
          )}
        >
          {forks.position + 1} / {forks.lists.length}
        </Text>
      </ActionMenu>
      <ActionIcon
        variant="subtle"
        size={buttonSize}
        radius="xl"
        color={flash ? 'chatbox-secondary' : 'chatbox-tertiary'}
        aria-label={String(t('Next'))}
        onClick={() => switchFork(sessionId, msgId, 'next')}
      >
        <IconChevronRight size={iconSize} />
      </ActionIcon>
    </Flex>
  )
}

type ThreadLabelProps = {
  sessionId: string
  thread: SessionThreadBrief
}
const ThreadLabel: FC<ThreadLabelProps> = memo(({ thread, sessionId }) => {
  const { t } = useTranslation()
  const setShowHistoryDrawer = useSetAtom(atoms.showThreadHistoryDrawerAtom)

  const handleOpenHistoryDrawer = useCallback(() => {
    setShowHistoryDrawer(thread.id || true)
  }, [setShowHistoryDrawer, thread.id])

  const handleEditThreadName = useCallback(async () => {
    if (!thread.id) return
    await NiceModal.show('thread-name-edit', { sessionId, threadId: thread.id })
  }, [sessionId, thread.id])

  const handleContinueThread = useCallback(() => {
    if (!thread.id) return
    void switchThread(sessionId, thread.id)
  }, [sessionId, thread.id])

  const handleMoveToConversations = useCallback(() => {
    if (!thread.id) return
    void moveThreadToConversations(sessionId, thread.id)
  }, [sessionId, thread.id])

  const handleDeleteThread = useCallback(() => {
    if (!thread.id) return
    void removeThread(sessionId, thread.id)
  }, [sessionId, thread.id])

  return (
    <div className="text-center pb-4 pt-8">
      <ActionMenu
        position="bottom"
        items={[
          {
            text: t('Edit Thread Name'),
            icon: IconPencil,
            onClick: handleEditThreadName,
          },
          {
            text: t('Show in Thread List'),
            icon: IconListTree,
            onClick: handleOpenHistoryDrawer,
          },
          {
            text: t('Continue this thread'),
            icon: IconSwitch3,
            onClick: handleContinueThread,
          },
          {
            text: t('Move to Conversations'),
            icon: IconMessagePlus,
            onClick: handleMoveToConversations,
          },
          { divider: true },
          {
            doubleCheck: true,
            text: t('delete'),
            icon: IconTrash,
            onClick: handleDeleteThread,
          },
        ]}
      >
        <button
          type="button"
          className="inline-flex min-h-[44px] max-w-full cursor-pointer items-center justify-center rounded-full border border-solid border-slate-400/25 bg-transparent px-4 py-2 font-bold text-inherit outline-none transition-colors active:bg-chatbox-background-secondary [-webkit-tap-highlight-color:transparent]"
          onDoubleClick={handleOpenHistoryDrawer}
        >
          <span className="pr-1 opacity-60">#</span>
          <span className="inline-block max-w-[calc(50vw-4rem)] truncate md:max-w-[calc(30vw-4rem)]">
            {thread.name || t('New Thread')}
          </span>
          {thread.createdAtLabel && <span className="pl-1 opacity-60 text-xs">{thread.createdAtLabel}</span>}
        </button>
      </ActionMenu>
    </div>
  )
})
