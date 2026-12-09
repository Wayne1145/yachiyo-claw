import { ActionIcon, Badge, Button, Flex, Loader, Menu, Stack, Text, TextInput } from '@mantine/core'
import type { Session } from '@shared/types'
import {
  IconArrowLeft,
  IconDots,
  IconGitFork,
  IconMessageCircle,
  IconPencil,
  IconPlus,
  IconSearch,
  IconStar,
  IconStarFilled,
  IconTrash,
  IconX,
} from '@tabler/icons-react'
import { AnimatePresence, animate, motion, useMotionValue, useReducedMotion } from 'framer-motion'
import { type CSSProperties, type PointerEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useTranslation } from 'react-i18next'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import {
  ensureChatSessionForTask,
  findTaskForChatSession,
  openChatSessionAsAgent,
  openTaskSessionAsChat,
} from '@/mobile/conversation-bridge'
import { copyAgentSessionConfig, deleteAgentSessionConfig } from '@/mobile/agent-session-config'
import { triggerHaptic } from '@/mobile/haptics'
import {
  createSession,
  deleteSession,
  getSession,
  pruneAbandonedEmptySessions,
  QueryKeys,
  updateSession,
  useSessionList,
} from '@/stores/chatStore'
import queryClient from '@/stores/queryClient'
import { createEmpty, switchCurrentSession } from '@/stores/session/crud'
import { initEmptyChatSession } from '@/stores/sessionHelpers'
import {
  deleteTaskSession,
  taskSessionStore,
  updateTaskSession,
  useTaskSessionHistory,
} from '@/stores/taskSessionStore'
import {
  formatCompactModelLabel,
  formatHistoryTimestamp,
  groupHistoryRecords,
  type HistoryRecordLike,
} from './android-conversation-history-utils'
import {
  appendAndroidHistorySwipeSample,
  estimateAndroidHistorySwipeVelocity,
  getAndroidHistoryActionWidth,
  resolveAndroidHistorySwipeAxis,
  rubberBandAndroidHistoryOffset,
  shouldToggleAndroidHistorySwipe,
  type AndroidHistorySwipeAxis,
  type AndroidHistorySwipeSample,
} from './android-conversation-swipe-physics'
import { REDUCED_TRANSITION, SPRING_SNAPPY } from './mobile-motion'
import { attachAppleRubberBand } from './useAppleRubberBand'
import './android-conversation-history.css'

type ConversationMode = 'chat' | 'agent'

export function AndroidConversationHistory({
  opened,
  mode,
  currentId,
  onClose,
  onSelectSession,
  dock,
}: {
  opened: boolean
  mode: ConversationMode
  currentId?: string
  onClose: () => void
  onSelectSession?: (sessionId: string) => void | Promise<void>
  dock?: HTMLElement | null
}) {
  const { t, i18n } = useTranslation()
  const sheetReducedMotion = Boolean(useReducedMotion())
  const [search, setSearch] = useState('')
  const [openingId, setOpeningId] = useState<string>()
  const [renameTarget, setRenameTarget] = useState<HistoryRecord | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [renaming, setRenaming] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<HistoryRecord | null>(null)
  const [listScrollerEl, setListScrollerEl] = useState<HTMLDivElement | null>(null)
  const [listContentEl, setListContentEl] = useState<HTMLDivElement | null>(null)
  const chats = useSessionList()
  const tasks = useTaskSessionHistory(50)
  const taskItems = useMemo(() => tasks.data?.pages.flatMap((page) => page.items) || [], [tasks.data?.pages])

  useEffect(() => {
    if (!opened || !listScrollerEl || !listContentEl) return
    return attachAppleRubberBand(listScrollerEl, listContentEl, {
      allowTop: Boolean(dock),
      allowBottom: true,
      alwaysBounce: true,
    })
  }, [opened, dock, listScrollerEl, listContentEl])

  useEffect(() => {
    if (!opened) {
      setRenameTarget(null)
      setDeleteTarget(null)
      return
    }
    // Continuous history updates in a dock must never prune a live conversation or draft.
    if (dock) return
    const protectedIds = new Set(
      taskItems.map((task) => task.linkedSessionId).filter((id): id is string => Boolean(id))
    )
    if (currentId) protectedIds.add(currentId)
    void pruneAbandonedEmptySessions(60_000, protectedIds)
  }, [opened, dock, currentId, taskItems])

  const records = useMemo<HistoryRecord[]>(() => {
    const normalizedSearch = search.trim().toLocaleLowerCase()
    const tasksByLinkedSessionId = new Map(
      taskItems
        .filter((task): task is typeof task & { linkedSessionId: string } => Boolean(task.linkedSessionId))
        .map((task) => [task.linkedSessionId, task] as const)
    )
    const chatRecords = (chats.sessionMetaList || []).map((session) => {
      const linkedTask = tasksByLinkedSessionId.get(session.id)
      const cachedSession = queryClient.getQueryData<Session>(QueryKeys.ChatSession(session.id))
      const rawMessages = cachedSession?.messages ?? linkedTask?.messages
      const visibleCount = rawMessages ? rawMessages.filter((message) => message.role !== 'system').length : 0
      let latestMessageTs = 0
      if (rawMessages) {
        for (const message of rawMessages) {
          if (typeof message.timestamp === 'number' && message.timestamp > latestMessageTs) {
            latestMessageTs = message.timestamp
          }
        }
      }
      const sessionUpdatedAt = (session as { updatedAt?: number }).updatedAt ?? 0
      const effectiveTimestamp = Math.max(
        session.createdAt || 0,
        sessionUpdatedAt,
        linkedTask?.updatedAt || 0,
        latestMessageTs
      )
      const modelLabel = formatCompactModelLabel(cachedSession?.settings?.modelId ?? linkedTask?.settings?.modelId)
      return {
        id: session.id,
        kind: 'chat' as const,
        name: session.name || String(t('新对话')),
        timestamp: effectiveTimestamp,
        shared: Boolean(linkedTask),
        linkedTaskId: linkedTask?.id,
        starred: Boolean(session.starred),
        modelLabel,
        messageCount: visibleCount > 0 ? visibleCount : undefined,
      }
    })
    const legacyTasks = taskItems
      .filter((task) => !task.linkedSessionId)
      .map((task) => {
        const visibleCount = task.messages.filter((message) => message.role !== 'system').length
        let latestMessageTs = 0
        for (const message of task.messages) {
          if (typeof message.timestamp === 'number' && message.timestamp > latestMessageTs) {
            latestMessageTs = message.timestamp
          }
        }
        return {
          id: task.id,
          kind: 'task' as const,
          name: task.name || String(t('Agent 对话')),
          timestamp: Math.max(task.updatedAt || 0, task.createdAt || 0, latestMessageTs),
          shared: false,
          starred: false,
          linkedTaskId: undefined,
          modelLabel: formatCompactModelLabel(task.settings?.modelId),
          messageCount: visibleCount > 0 ? visibleCount : undefined,
        }
      })

    return [...chatRecords, ...legacyTasks]
      .filter(
        (record) =>
          !normalizedSearch ||
          record.name.toLocaleLowerCase().includes(normalizedSearch) ||
          (record.modelLabel?.toLocaleLowerCase().includes(normalizedSearch) ?? false)
      )
      .sort((left, right) => Number(right.starred) - Number(left.starred) || right.timestamp - left.timestamp)
  }, [chats.sessionMetaList, search, taskItems, t])

  const { now, groupedRecords } = useMemo(() => {
    const current = new Date()
    return {
      now: current,
      groupedRecords: groupHistoryRecords(records, current),
    }
  }, [records])

  const openRecord = async (record: (typeof records)[number]) => {
    triggerHaptic('selection')
    setOpeningId(record.id)
    try {
      if (onSelectSession) {
        const sessionId = record.kind === 'task' ? await ensureChatSessionForTask(record.id) : record.id
        await onSelectSession(sessionId)
        onClose()
        return
      }
      if (mode === 'agent') {
        if (record.kind === 'task') {
          taskSessionStore.getState().setCurrentTaskId(record.id)
          const { router } = await import('@/router')
          await router.navigate({ to: '/task/$taskId', params: { taskId: record.id } })
        } else {
          await openChatSessionAsAgent(record.id)
        }
      } else if (record.kind === 'task') {
        await openTaskSessionAsChat(record.id)
      } else {
        switchCurrentSession(record.id)
      }
      onClose()
    } finally {
      setOpeningId(undefined)
    }
  }

  const createConversation = async () => {
    triggerHaptic('impact-light')
    setOpeningId('new')
    try {
      const protectedIds = new Set(
        taskItems.map((task) => task.linkedSessionId).filter((id): id is string => Boolean(id))
      )
      await pruneAbandonedEmptySessions(0, protectedIds)
      const session = onSelectSession ? await createSession(initEmptyChatSession()) : await createEmpty('chat')
      if (onSelectSession) {
        await onSelectSession(session.id)
        onClose()
        return
      }
      if (mode === 'agent') await openChatSessionAsAgent(session.id)
      onClose()
    } finally {
      setOpeningId(undefined)
    }
  }

  const favoriteRecord = async (record: (typeof records)[number]) => {
    triggerHaptic('selection')
    const sessionId = record.kind === 'task' ? await ensureChatSessionForTask(record.id) : record.id
    await updateSession(sessionId, { starred: !record.starred })
  }

  const forkRecord = async (record: (typeof records)[number]) => {
    const sourceId = record.kind === 'task' ? await ensureChatSessionForTask(record.id) : record.id
    const source = await getSession(sourceId)
    if (!source) return
    const { id: _id, ...copy } = structuredClone(source)
    const fork = await createSession({ ...copy, name: `${source.name} · ${t('分支')}`, starred: false }, source.id)
    copyAgentSessionConfig(sourceId, fork.id)
    await openRecord({
      id: fork.id,
      kind: 'chat',
      name: fork.name,
      timestamp: Date.now(),
      shared: false,
      starred: false,
      linkedTaskId: undefined,
    })
  }

  const deleteRecord = async (record: (typeof records)[number]) => {
    if (record.kind === 'task') {
      await deleteTaskSession(record.id)
      deleteAgentSessionConfig(record.id)
    } else {
      const linked = await findTaskForChatSession(record.id)
      if (linked) {
        await deleteTaskSession(linked.id)
        deleteAgentSessionConfig(linked.id)
      }
      await deleteSession(record.id)
      deleteAgentSessionConfig(record.id)
    }
    if (record.id === currentId || record.linkedTaskId === currentId) {
      if (onSelectSession) {
        const next = records.find((item) => item.id !== record.id)
        const id = next
          ? next.kind === 'task'
            ? await ensureChatSessionForTask(next.id)
            : next.id
          : (await createSession(initEmptyChatSession())).id
        await onSelectSession(id)
      } else {
        const { router } = await import('@/router')
        await router.navigate({ to: '/', replace: true })
      }
      onClose()
    }
  }

  const openRename = (record: HistoryRecord) => {
    setRenameTarget(record)
    setRenameValue(record.name)
  }

  const renameRecord = async () => {
    const record = renameTarget
    const name = renameValue.trim()
    if (!record || !name || renaming) return
    setRenaming(true)
    try {
      if (record.kind === 'task') {
        await updateTaskSession(record.id, { name })
      } else {
        await updateSession(record.id, { name })
        if (record.linkedTaskId) await updateTaskSession(record.linkedTaskId, { name })
      }
      setRenameTarget(null)
    } finally {
      setRenaming(false)
    }
  }

  const historyContent = (
    <Stack gap="md" className="yachiyo-history-dialog">
      {dock && (
        <div className="yachiyo-history-heading">
          <h2>{t('会话记录')}</h2>
          <ActionIcon
            variant="subtle"
            size={44}
            aria-label={String(t('新建'))}
            title={String(t('新建'))}
            loading={openingId === 'new'}
            onClick={() => void createConversation()}
          >
            <IconPlus size={19} />
          </ActionIcon>
        </div>
      )}
      <div className="yachiyo-history-toolbar">
        <TextInput
          value={search}
          onChange={(event) => setSearch(event.currentTarget.value)}
          leftSection={<IconSearch size={17} />}
          rightSectionWidth={44}
          rightSection={
            search ? (
              <ActionIcon
                variant="subtle"
                color="gray"
                size={44}
                aria-label={String(t('清除搜索'))}
                onClick={() => setSearch('')}
              >
                <IconX size={16} />
              </ActionIcon>
            ) : null
          }
          placeholder={String(t('搜索会话'))}
          aria-label={String(t('搜索会话'))}
          className="yachiyo-history-search"
        />
        {!dock && (
          <Button
            className="yachiyo-primary-button yachiyo-history-new-btn"
            leftSection={<IconPlus size={17} />}
            loading={openingId === 'new'}
            onClick={() => void createConversation()}
          >
            {t('新建')}
          </Button>
        )}
      </div>

      {!chats.sessionMetaList && !tasks.data ? (
        <Flex justify="center" py="xl">
          <Loader size="sm" />
        </Flex>
      ) : records.length === 0 ? (
        <div className="yachiyo-history-empty">
          <span className="yachiyo-history-empty-icon" aria-hidden="true">
            {search.trim() ? <IconSearch size={24} /> : <IconMessageCircle size={24} />}
          </span>
          <p className="yachiyo-history-empty-title">{search.trim() ? t('未找到匹配的会话') : t('暂无会话')}</p>
          <p className="yachiyo-history-empty-copy">
            {search.trim()
              ? t('换个关键词试试，或清除搜索查看全部会话。')
              : t('所有聊天与 Agent 会话都会按时间归档在这里。')}
          </p>
          {search.trim() ? (
            <Button size="sm" radius="xl" variant="light" onClick={() => setSearch('')}>
              {t('清除搜索')}
            </Button>
          ) : (
            <Button
              size="sm"
              radius="xl"
              className="yachiyo-primary-button"
              leftSection={<IconPlus size={16} />}
              loading={openingId === 'new'}
              onClick={() => void createConversation()}
            >
              {t('开启新对话')}
            </Button>
          )}
        </div>
      ) : (
        <div ref={setListScrollerEl} className="yachiyo-history-list">
          <div ref={setListContentEl}>
            {groupedRecords.map((group) => (
              <section key={group.key} className="yachiyo-history-group" aria-label={String(t(group.labelKey))}>
                <div className="yachiyo-history-group-header">
                  <span>{t(group.labelKey)}</span>
                  <span className="yachiyo-history-group-count">{group.items.length}</span>
                </div>
                {group.items.map((record) => (
                  <SwipeHistoryItem
                    key={`${record.kind}:${record.id}`}
                    record={record}
                    now={now}
                    opened={opened}
                    docked={Boolean(dock)}
                    active={record.id === currentId || record.linkedTaskId === currentId}
                    loading={openingId === record.id}
                    disabled={Boolean(openingId)}
                    onOpen={() => void openRecord(record)}
                    onFavorite={() => void favoriteRecord(record)}
                    onRename={() => openRename(record)}
                    onFork={() => void forkRecord(record)}
                    onDelete={() => setDeleteTarget(record)}
                    locale={i18n.resolvedLanguage || i18n.language}
                  />
                ))}
              </section>
            ))}
          </div>
        </div>
      )}

      {(chats.hasNextPage || tasks.hasNextPage) && (
        <Button
          variant="subtle"
          loading={chats.isFetchingNextPage || tasks.isFetchingNextPage}
          onClick={() => {
            if (chats.hasNextPage) void chats.fetchNextPage()
            if (tasks.hasNextPage) void tasks.fetchNextPage()
          }}
        >
          {t('加载更多')}
        </Button>
      )}
    </Stack>
  )
  const renameContent = (
    <Stack gap="md">
      <TextInput
        value={renameValue}
        onChange={(event) => setRenameValue(event.currentTarget.value)}
        label={t('会话名称')}
        autoFocus
        maxLength={120}
        onKeyDown={(event) => {
          if (event.key === 'Enter') void renameRecord()
        }}
      />
      <AdaptiveModal.Actions>
        <Button variant="default" onClick={() => setRenameTarget(null)}>
          {t('取消')}
        </Button>
        <Button loading={renaming} disabled={!renameValue.trim()} onClick={() => void renameRecord()}>
          {t('保存')}
        </Button>
      </AdaptiveModal.Actions>
    </Stack>
  )

  const deleteContent = (
    <Stack gap="sm">
      <Text fw={500} style={{ overflowWrap: 'anywhere' }}>
        {deleteTarget?.name}
      </Text>
      <Text size="sm" c="dimmed">
        {deleteTarget?.shared
          ? t('该会话已关联 Agent 任务，删除后会一并清除，且无法恢复。')
          : t('删除后无法恢复。')}
      </Text>
      <AdaptiveModal.Actions>
        <Button variant="default" onClick={() => setDeleteTarget(null)}>
          {t('取消')}
        </Button>
        <Button
          color="red"
          onClick={() => {
            triggerHaptic('confirm')
            if (deleteTarget) void deleteRecord(deleteTarget)
            setDeleteTarget(null)
          }}
        >
          {t('删除')}
        </Button>
      </AdaptiveModal.Actions>
    </Stack>
  )

  if (dock) {
    return (
      <>
        {createPortal(
          <aside aria-label={String(t('会话记录'))} className="yachiyo-history-sidebar" data-glass="sheet">
            {historyContent}
          </aside>,
          dock
        )}
        <AdaptiveModal
          opened={Boolean(renameTarget)}
          onClose={() => setRenameTarget(null)}
          title={t('重命名会话')}
          centered
          className="settings-surface"
        >
          {renameContent}
        </AdaptiveModal>
        <AdaptiveModal
          opened={Boolean(deleteTarget)}
          onClose={() => setDeleteTarget(null)}
          title={t('确认删除')}
          centered
          className="settings-surface"
        >
          {deleteContent}
        </AdaptiveModal>
      </>
    )
  }

  const activeSheetView = renameTarget ? 'rename' : deleteTarget ? 'delete' : 'list'
  const activeSheetTitle = renameTarget ? t('重命名会话') : deleteTarget ? t('确认删除') : t('会话记录')
  const sheetTransition = sheetReducedMotion
    ? REDUCED_TRANSITION
    : { duration: 0.12, ease: [0.22, 1, 0.36, 1] as const }
  const handleSheetClose = () => {
    if (renameTarget) {
      setRenameTarget(null)
      return
    }
    if (deleteTarget) {
      setDeleteTarget(null)
      return
    }
    onClose()
  }

  return (
    <AdaptiveModal
      opened={opened}
      onClose={handleSheetClose}
      title={activeSheetTitle}
      centered
      size="lg"
      className="settings-surface"
    >
      <AnimatePresence mode="wait" initial={false}>
        <motion.div
          key={activeSheetView}
          className="yachiyo-history-sheet-view"
          initial={
            sheetReducedMotion
              ? { opacity: 1, x: 0 }
              : { opacity: 0, x: activeSheetView === 'list' ? -10 : 12 }
          }
          animate={{ opacity: 1, x: 0 }}
          exit={
            sheetReducedMotion
              ? { opacity: 1, x: 0 }
              : { opacity: 0, x: activeSheetView === 'list' ? -8 : 10 }
          }
          transition={sheetTransition}
        >
          {activeSheetView !== 'list' && (
            <button
              type="button"
              className="yachiyo-history-subview-back"
              onClick={() => {
                setRenameTarget(null)
                setDeleteTarget(null)
              }}
            >
              <IconArrowLeft size={16} aria-hidden="true" />
              <span>{t('返回列表')}</span>
            </button>
          )}
          {renameTarget ? renameContent : deleteTarget ? deleteContent : historyContent}
        </motion.div>
      </AnimatePresence>
    </AdaptiveModal>
  )
}

type HistoryRecord = HistoryRecordLike

type HistorySwipeDrag = {
  pointerId: number
  x: number
  y: number
  startOffset: number
  sourceOpen: boolean
  dimension: number
  axis: AndroidHistorySwipeAxis
  samples: AndroidHistorySwipeSample[]
}

type HistorySwipePhase = 'idle' | 'tracking' | 'settling'

function SwipeHistoryItem({
  record,
  now,
  opened,
  docked,
  active,
  loading,
  disabled,
  onOpen,
  onFavorite,
  onRename,
  onFork,
  onDelete,
  locale,
}: {
  record: HistoryRecord
  now: Date
  opened: boolean
  docked: boolean
  active: boolean
  loading: boolean
  disabled: boolean
  onOpen: () => void
  onFavorite: () => void
  onRename: () => void
  onFork: () => void
  onDelete: () => void
  locale: string
}) {
  const { t } = useTranslation()
  const reducedMotion = useReducedMotion()
  const offset = useMotionValue(0)
  const [phase, setPhase] = useState<HistorySwipePhase>('idle')
  const [actionsVisible, setActionsVisible] = useState(false)
  const drag = useRef<HistorySwipeDrag | null>(null)
  const openRef = useRef(false)
  const suppressNextClickRef = useRef(false)
  const animationRef = useRef<ReturnType<typeof animate> | null>(null)
  const animationIdRef = useRef(0)

  const actions = [
    {
      id: 'favorite',
      label: record.starred ? t('取消收藏') : t('收藏'),
      icon: record.starred ? <IconStarFilled size={19} /> : <IconStar size={19} />,
      run: onFavorite,
    },
    { id: 'rename', label: t('重命名'), icon: <IconPencil size={19} />, run: onRename },
    { id: 'fork', label: t('分叉'), icon: <IconGitFork size={19} />, run: onFork },
    { id: 'delete', label: t('删除'), icon: <IconTrash size={19} />, run: onDelete },
  ] as const
  const actionWidth = getAndroidHistoryActionWidth(actions.length)

  const stopAnimation = useCallback(() => {
    animationIdRef.current += 1
    animationRef.current?.stop()
    animationRef.current = null
  }, [])

  const settleTo = (targetOpen: boolean, velocity = 0) => {
    stopAnimation()
    openRef.current = targetOpen
    const target = targetOpen ? -actionWidth : 0
    if (Math.abs(offset.get() - target) < 0.5) {
      offset.set(target)
      setActionsVisible(targetOpen)
      setPhase('idle')
      return
    }

    setActionsVisible(true)
    setPhase('settling')
    const animationId = animationIdRef.current
    const controls = animate(
      offset,
      target,
      reducedMotion
        ? REDUCED_TRANSITION
        : {
            ...SPRING_SNAPPY,
            damping: Math.abs(velocity) >= 80 ? 34 : SPRING_SNAPPY.damping,
            velocity,
            restDelta: 0.25,
            restSpeed: 8,
          }
    )
    animationRef.current = controls
    void controls.then(() => {
      if (animationId !== animationIdRef.current) return
      offset.set(target)
      animationRef.current = null
      setActionsVisible(targetOpen)
      setPhase('idle')
    })
  }

  useEffect(() => {
    stopAnimation()
    drag.current = null
    openRef.current = false
    suppressNextClickRef.current = false
    offset.set(0)
    setActionsVisible(false)
    setPhase('idle')
  }, [opened, active, offset, stopAnimation])

  useEffect(
    () => () => {
      stopAnimation()
      drag.current = null
    },
    [stopAnimation]
  )

  const pointerDown = (event: PointerEvent<HTMLButtonElement>) => {
    if (docked || !event.isPrimary || event.button !== 0) return
    stopAnimation()
    const currentOffset = offset.get()
    drag.current = {
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      startOffset: currentOffset,
      sourceOpen: openRef.current,
      dimension: Math.max(event.currentTarget.clientWidth, actionWidth),
      axis: 'pending',
      samples: [{ position: event.clientX, time: event.timeStamp }],
    }
  }

  const pointerMove = (event: PointerEvent<HTMLButtonElement>) => {
    const currentDrag = drag.current
    if (!currentDrag || currentDrag.pointerId !== event.pointerId) return
    currentDrag.samples = appendAndroidHistorySwipeSample(currentDrag.samples, {
      position: event.clientX,
      time: event.timeStamp,
    })
    const dx = event.clientX - currentDrag.x
    const dy = event.clientY - currentDrag.y
    if (currentDrag.axis === 'pending') {
      currentDrag.axis = resolveAndroidHistorySwipeAxis(dx, dy)
      if (currentDrag.axis === 'horizontal') {
        try {
          event.currentTarget.setPointerCapture(event.pointerId)
        } catch {
          // Ignore synthetic or detached pointers on older WebViews.
        }
        setActionsVisible(true)
        setPhase('tracking')
      }
    }
    if (currentDrag.axis !== 'horizontal') return
    event.preventDefault()
    offset.set(rubberBandAndroidHistoryOffset(currentDrag.startOffset + dx, -actionWidth, 0, currentDrag.dimension))
  }

  const finishPointerGesture = (event: PointerEvent<HTMLButtonElement>, cancelled: boolean) => {
    const currentDrag = drag.current
    if (!currentDrag || currentDrag.pointerId !== event.pointerId) return
    drag.current = null
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId)
      }
    } catch {
      // Ignore synthetic or detached pointers.
    }
    if (currentDrag.axis !== 'horizontal') return

    event.preventDefault()
    suppressNextClickRef.current = !cancelled
    if (cancelled) {
      settleTo(currentDrag.sourceOpen)
      return
    }

    const samples = appendAndroidHistorySwipeSample(currentDrag.samples, {
      position: event.clientX,
      time: event.timeStamp,
    })
    const velocity = estimateAndroidHistorySwipeVelocity(samples)
    const toggle = shouldToggleAndroidHistorySwipe({
      sourceOpen: currentDrag.sourceOpen,
      startOffset: currentDrag.startOffset,
      offset: offset.get(),
      velocity,
      actionWidth,
    })
    const nextOpen = toggle ? !currentDrag.sourceOpen : currentDrag.sourceOpen
    if (toggle) {
      triggerHaptic('selection')
    }
    settleTo(nextOpen, velocity)
  }

  const runAction = (action: () => void) => {
    settleTo(false)
    action()
  }

  return (
    <div
      className="yachiyo-history-swipe"
      data-swipe-phase={phase}
      data-yachiyo-tab-swipe="block"
      style={
        {
          '--yachiyo-history-action-count': actions.length,
          '--yachiyo-history-action-width': `${actionWidth}px`,
        } as CSSProperties
      }
    >
      <div className="yachiyo-history-actions" aria-hidden={!actionsVisible}>
        {actions.map((action) => (
          <button
            key={action.id}
            type="button"
            data-action={action.id}
            disabled={!actionsVisible}
            onClick={() => runAction(action.run)}
          >
            {action.icon}
            <span>{action.label}</span>
          </button>
        ))}
      </div>
      <motion.button
        type="button"
        className="yachiyo-history-item"
        data-active={active ? 'true' : 'false'}
        aria-current={active ? 'page' : undefined}
        disabled={disabled}
        style={{
          x: offset,
          boxSizing: 'border-box',
          paddingRight: !docked ? 56 : undefined,
          WebkitTapHighlightColor: 'transparent',
        }}
        onPointerDown={pointerDown}
        onPointerMove={pointerMove}
        onPointerUp={(event) => finishPointerGesture(event, false)}
        onPointerCancel={(event) => finishPointerGesture(event, true)}
        onLostPointerCapture={(event) => finishPointerGesture(event, true)}
        onClick={(event) => {
          if (suppressNextClickRef.current) {
            suppressNextClickRef.current = false
            event.preventDefault()
            return
          }
          if (openRef.current || Math.abs(offset.get()) >= 0.5) settleTo(false)
          else onOpen()
        }}
      >
        <span className="yachiyo-history-icon">{loading ? <Loader size={17} /> : <IconMessageCircle size={19} />}</span>
        <span className="yachiyo-history-copy">
          <strong style={{ display: 'inline-flex', alignItems: 'center', maxWidth: '100%' }}>
            {record.starred && (
              <IconStarFilled
                size={13}
                aria-label={String(t('已收藏'))}
                style={{ color: 'var(--chatbox-tint-warning)', flexShrink: 0, marginRight: 5 }}
              />
            )}
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{record.name}</span>
          </strong>
          <span className="yachiyo-history-meta-line">
            <span className="yachiyo-history-meta-time">{formatHistoryTimestamp(record.timestamp, now, locale)}</span>
            {typeof record.messageCount === 'number' && record.messageCount > 0 && (
              <>
                <span className="yachiyo-history-meta-sep" aria-hidden="true">
                  ·
                </span>
                <span className="yachiyo-history-meta-count">
                  {t('{{count}} 条消息', { count: record.messageCount })}
                </span>
              </>
            )}
            {record.modelLabel && (
              <>
                <span className="yachiyo-history-meta-sep" aria-hidden="true">
                  ·
                </span>
                <span className="yachiyo-history-meta-model">{record.modelLabel}</span>
              </>
            )}
          </span>
        </span>
        <Badge variant="light" color={record.shared ? 'chatbox-brand' : 'gray'}>
          {record.shared ? t('Agent 可用') : t('聊天')}
        </Badge>
      </motion.button>
      {!actionsVisible && (
        <Menu position="bottom-end" withinPortal zIndex={2400} shadow="md" radius={18} offset={6}>
          <Menu.Target>
            <ActionIcon
              className="yachiyo-history-overflow"
              data-yachiyo-history-menu="true"
              variant="subtle"
              size={44}
              radius="xl"
              aria-label={`${t('More')} · ${record.name}`}
              disabled={disabled}
              onClick={(event) => event.stopPropagation()}
              style={
                docked
                  ? { WebkitTapHighlightColor: 'transparent' }
                  : {
                      position: 'absolute',
                      right: 6,
                      top: '50%',
                      transform: 'translateY(-50%)',
                      zIndex: 2,
                      width: 44,
                      height: 44,
                      minWidth: 44,
                      minHeight: 44,
                      borderRadius: 999,
                      WebkitTapHighlightColor: 'transparent',
                    }
              }
            >
              <IconDots size={18} />
            </ActionIcon>
          </Menu.Target>
          <Menu.Dropdown data-glass="sheet">
            {actions.map((action) => (
              <Menu.Item
                key={action.id}
                leftSection={action.icon}
                color={action.id === 'delete' ? 'red' : undefined}
                onClick={() => runAction(action.run)}
                style={{ minHeight: 44, borderRadius: 12, WebkitTapHighlightColor: 'transparent' }}
              >
                {action.label}
              </Menu.Item>
            ))}
          </Menu.Dropdown>
        </Menu>
      )}
    </div>
  )
}
