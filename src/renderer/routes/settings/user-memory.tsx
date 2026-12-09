import { formatMemoryKindLabel } from '@/components/settings/settings-catalog'
import { SettingsActions, SettingsPage, SettingsSection } from '@/components/settings/SettingsPage'
import { useSettingsConfirmation } from '@/components/settings/useSettingsConfirmation'
import { useAndroidDirtyGuard } from '@/components/yachiyo/android-dirty-guard'
import { ActionIcon, Badge, Button, Group, Loader, Stack, Text, Textarea } from '@mantine/core'
import type { MemoryItem } from '@shared/memory'
import { IconCheck, IconRefresh, IconTrash } from '@tabler/icons-react'
import { createFileRoute } from '@tanstack/react-router'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { createDefaultLongTermMemoryService } from '@/mobile/long-term-memory'
import { getSharedUserContext, saveSharedUserContext, type SharedUserContext } from '@/mobile/shared-user-context'

export const Route = createFileRoute('/settings/user-memory')({ component: UserMemorySettingsPage })

function UserMemorySettingsPage() {
  const { confirm, confirmation } = useSettingsConfirmation()
  const { t, i18n } = useTranslation()
  const [value, setValue] = useState(getSharedUserContext)
  const [profileDirty, setProfileDirty] = useState(false)
  const [saved, setSaved] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [records, setRecords] = useState<MemoryItem[]>([])
  const [dirtyRecordIds, setDirtyRecordIds] = useState<Record<string, boolean>>({})
  const dirtyRecordIdsRef = useRef(dirtyRecordIds)
  dirtyRecordIdsRef.current = dirtyRecordIds

  useAndroidDirtyGuard('settings:user-memory', {
    isDirty: () => profileDirty || Object.keys(dirtyRecordIds).length > 0,
    message: String(t('Discard Changes?')),
    confirmLeave: () => confirm(String(t('Discard Changes?'))),
  })
  const [hasLoadedOnce, setHasLoadedOnce] = useState(false)
  const [loadingRecords, setLoadingRecords] = useState(true)
  const [savingRecordId, setSavingRecordId] = useState<string | null>(null)
  const [savedRecordId, setSavedRecordId] = useState<string | null>(null)
  const [deletingRecordId, setDeletingRecordId] = useState<string | null>(null)
  const [clearingRecords, setClearingRecords] = useState(false)
  const [recordError, setRecordError] = useState('')
  const [lastDeleted, setLastDeleted] = useState<MemoryItem>()
  const memoryService = useMemo(() => createDefaultLongTermMemoryService(), [])
  const mountedRef = useRef(true)
  const refreshSeqRef = useRef(0)
  const tRef = useRef(t)
  tRef.current = t

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      refreshSeqRef.current += 1
    }
  }, [])

  const patch = (next: Partial<SharedUserContext>) => {
    setProfileDirty(true)
    setSaved(false)
    setSaveError('')
    setValue((current) => ({ ...current, ...next }))
  }

  const save = () => {
    setSaveError('')
    try {
      saveSharedUserContext(value)
      setProfileDirty(false)
      setSaved(true)
    } catch (cause) {
      setSaved(false)
      setSaveError(cause instanceof Error ? cause.message : String(t('无法保存记忆')))
    }
  }

  const refreshRecords = useCallback(async () => {
    const seq = ++refreshSeqRef.current
    setLoadingRecords(true)
    setRecordError('')
    try {
      const nextRecords = (await memoryService.list({ includeSensitive: false })).sort(
        (a, b) => b.updatedAt - a.updatedAt
      )
      if (!mountedRef.current || refreshSeqRef.current !== seq) return
      const currentDirty = dirtyRecordIdsRef.current
      const nextIds = new Set(nextRecords.map((item) => item.id))
      setRecords((previous) => {
        const prevById = new Map(previous.map((item) => [item.id, item]))
        return nextRecords.map((item) => {
          const prev = prevById.get(item.id)
          return currentDirty[item.id] && prev ? { ...item, content: prev.content } : item
        })
      })
      setDirtyRecordIds((previous) => {
        const retained: Record<string, boolean> = {}
        for (const id of Object.keys(previous)) {
          if (previous[id] && nextIds.has(id)) retained[id] = true
        }
        return retained
      })
      setHasLoadedOnce(true)
    } catch (cause) {
      if (!mountedRef.current || refreshSeqRef.current !== seq) return
      setRecordError(cause instanceof Error ? cause.message : String(tRef.current('无法读取长期记忆')))
      setHasLoadedOnce(true)
    } finally {
      if (mountedRef.current && refreshSeqRef.current === seq) {
        setLoadingRecords(false)
      }
    }
  }, [memoryService])

  useEffect(() => {
    void refreshRecords()
  }, [refreshRecords])

  const updateRecord = async (record: MemoryItem) => {
    if (savingRecordId === record.id) return
    setRecordError('')
    setSavingRecordId(record.id)
    setSavedRecordId((current) => (current === record.id ? null : current))
    try {
      const updated = await memoryService.update(record.id, {
        content: record.content,
        kind: record.kind,
        tags: record.tags,
      })
      if (!mountedRef.current) return
      // Update only this record in place so unsaved edits in sibling textareas are preserved.
      const updatedAt = updated?.updatedAt ?? Date.now()
      setRecords((current) =>
        current.map((item) =>
          item.id === record.id ? { ...item, ...(updated ?? {}), content: record.content, updatedAt } : item
        )
      )
      setDirtyRecordIds((current) => {
        if (!current[record.id]) return current
        const next = { ...current }
        delete next[record.id]
        return next
      })
      setSavedRecordId(record.id)
    } catch (cause) {
      if (!mountedRef.current) return
      setRecordError(cause instanceof Error ? cause.message : String(t('无法保存记忆')))
    } finally {
      if (mountedRef.current) {
        setSavingRecordId((current) => (current === record.id ? null : current))
      }
    }
  }

  const deleteRecord = async (record: MemoryItem) => {
    if (deletingRecordId === record.id) return
    setRecordError('')
    setDeletingRecordId(record.id)
    try {
      if (!(await memoryService.remove(record.id))) return
      if (!mountedRef.current) return
      setLastDeleted(record)
      setRecords((current) => current.filter((item) => item.id !== record.id))
      setDirtyRecordIds((current) => {
        if (!current[record.id]) return current
        const next = { ...current }
        delete next[record.id]
        return next
      })
      setSavedRecordId((current) => (current === record.id ? null : current))
    } catch (cause) {
      if (!mountedRef.current) return
      setRecordError(cause instanceof Error ? cause.message : String(t('无法保存记忆')))
    } finally {
      if (mountedRef.current) {
        setDeletingRecordId((current) => (current === record.id ? null : current))
      }
    }
  }

  const undoDelete = async () => {
    if (!lastDeleted) return
    const restoring = lastDeleted
    setRecordError('')
    try {
      const restored = await memoryService.saveCandidate({
        content: restoring.content,
        kind: restoring.kind,
        confidence: restoring.confidence,
        sensitivity: restoring.sensitivity,
        tags: restoring.tags,
        sourceSessionId: restoring.sourceSessionId,
        sourceMessageId: restoring.sourceMessageId,
        expiresAt: restoring.expiresAt,
      })
      if (!mountedRef.current) return
      setLastDeleted(undefined)
      if (restored) {
        setRecords((current) =>
          [restored, ...current.filter((item) => item.id !== restored.id)].sort((a, b) => b.updatedAt - a.updatedAt)
        )
      } else {
        await refreshRecords()
      }
    } catch (cause) {
      if (!mountedRef.current) return
      setRecordError(cause instanceof Error ? cause.message : String(t('无法保存记忆')))
    }
  }

  const showInitialLoader = loadingRecords && !hasLoadedOnce

  return (
    <SettingsPage
      title={t('用户与记忆')}
      description={t('这些内容会作为隐藏上下文用于普通聊天和 Agent，不会显示在聊天记录中。')}
    >
      <SettingsSection title={t('用户画像')}>
        <Textarea
          aria-label={String(t('用户画像'))}
          description={t('填写称呼、偏好、背景和沟通习惯。')}
          placeholder={String(t('例如：称呼我为小林；回复尽量简洁直接。'))}
          autosize
          minRows={4}
          maxRows={14}
          value={value.userProfile}
          onChange={(event) => patch({ userProfile: event.currentTarget.value })}
        />
      </SettingsSection>
      <SettingsSection title={t('长期记忆')}>
        <Textarea
          aria-label={String(t('长期记忆'))}
          description={t('记录需要跨对话保留的事实和约定。')}
          placeholder={String(t('例如：平时主要用中文交流，工作时关注产品设计和日程安排。'))}
          autosize
          minRows={5}
          maxRows={16}
          value={value.memory}
          onChange={(event) => patch({ memory: event.currentTarget.value })}
        />
      </SettingsSection>
      <SettingsActions>
        <Button onClick={save}>{t('保存用户与记忆')}</Button>
        {saved && (
          <Text size="sm" c="chatbox-success" role="status">
            {t('已保存，将从下一次模型请求开始生效。')}
          </Text>
        )}
        {saveError && (
          <Text size="sm" c="chatbox-error" role="alert">
            {saveError}
          </Text>
        )}
      </SettingsActions>

      <SettingsSection
        title={t('自动长期记忆')}
        description={t('模型和宿主从明确表达中保存的稳定信息。凭据和敏感内容不会写入。')}
        action={
          <ActionIcon
            variant="subtle"
            color="gray"
            aria-label={t('刷新长期记忆')}
            loading={loadingRecords && hasLoadedOnce}
            disabled={loadingRecords}
            onClick={() => void refreshRecords()}
          >
            <IconRefresh size={18} />
          </ActionIcon>
        }
      >
        {lastDeleted && (
          <Group
            justify="space-between"
            p="sm"
            style={{ borderRadius: 'var(--yachiyo-r-control)', background: 'var(--chatbox-background-brand-secondary)' }}
          >
            <Text size="sm">{t('已删除一条记忆')}</Text>
            <Button size="compact-sm" variant="subtle" color="chatbox-brand" onClick={() => void undoDelete()}>
              {t('撤销')}
            </Button>
          </Group>
        )}
        {recordError && (
          <Text size="sm" c="chatbox-error" role="alert">
            {recordError}
          </Text>
        )}
        {showInitialLoader ? (
          <Loader color="chatbox-brand" size="sm" />
        ) : records.length === 0 ? (
          <Text size="sm" c="chatbox-tertiary">
            {t('还没有自动长期记忆。')}
          </Text>
        ) : (
          <Stack gap="sm">
            {records.map((record) => {
              const isSaving = savingRecordId === record.id
              const isSaved = savedRecordId === record.id
              const isDirty = Boolean(dirtyRecordIds[record.id])
              const isDeleting = deletingRecordId === record.id
              return (
                <section key={record.id} className="settings-subcard">
                  <Group justify="space-between" align="flex-start" wrap="nowrap" gap="xs" mb="xs">
                    <Group gap={6} wrap="wrap" style={{ flex: 1, minWidth: 0 }}>
                      <Badge color="chatbox-brand" variant="light">
                        {formatMemoryKindLabel(record.kind, i18n.resolvedLanguage || i18n.language)}
                      </Badge>
                      {record.tags.map((tag) => (
                        <Badge key={tag} color="gray" variant="light">
                          {tag}
                        </Badge>
                      ))}
                    </Group>
                    <ActionIcon
                      color="red"
                      variant="subtle"
                      aria-label={t('删除记忆')}
                      loading={isDeleting}
                      disabled={isSaving || isDeleting || clearingRecords}
                      onClick={() => void deleteRecord(record)}
                    >
                      <IconTrash size={17} />
                    </ActionIcon>
                  </Group>
                  <Textarea
                    autosize
                    minRows={2}
                    maxRows={8}
                    value={record.content}
                    styles={{ input: { backgroundColor: 'var(--settings-fill)' } }}
                    onChange={(event) => {
                      const content = event.currentTarget.value
                      setSavedRecordId((current) => (current === record.id ? null : current))
                      setDirtyRecordIds((current) => ({ ...current, [record.id]: true }))
                      setRecords((current) =>
                        current.map((item) => (item.id === record.id ? { ...item, content } : item))
                      )
                    }}
                  />
                  <Group justify="space-between" mt="xs" gap="xs" wrap="wrap">
                    <Text size="xs" c="chatbox-tertiary">
                      {record.sourceSessionId ? `${t('来源对话')} ${record.sourceSessionId.slice(0, 8)} · ` : ''}
                      {new Date(record.updatedAt).toLocaleString(i18n.resolvedLanguage || i18n.language)}
                    </Text>
                    <Button
                      size="compact-sm"
                      variant={isDirty || isSaved ? 'light' : 'subtle'}
                      color={isSaved ? 'chatbox-success' : isDirty ? 'chatbox-brand' : 'gray'}
                      leftSection={isSaved && !isSaving ? <IconCheck size={14} /> : undefined}
                      loading={isSaving}
                      disabled={!isDirty || isDeleting || clearingRecords}
                      onClick={() => void updateRecord(record)}
                    >
                      {t('保存修改')}
                    </Button>
                  </Group>
                </section>
              )
            })}
            <div className="settings-danger-footer">
              <Button
                variant="subtle"
                color="red"
                size="xs"
                loading={clearingRecords}
                disabled={clearingRecords}
                onClick={async () => {
                  if (!(await confirm(String(t('确定清空全部自动长期记忆吗？此操作不可撤销。'))))) return
                  setClearingRecords(true)
                  setRecordError('')
                  try {
                    await memoryService.clear()
                    if (!mountedRef.current) return
                    setRecords([])
                    setDirtyRecordIds({})
                    setLastDeleted(undefined)
                    setSavedRecordId(null)
                  } catch (cause) {
                    if (!mountedRef.current) return
                    setRecordError(cause instanceof Error ? cause.message : String(t('无法清空记忆')))
                  } finally {
                    if (mountedRef.current) setClearingRecords(false)
                  }
                }}
              >
                {t('清空自动长期记忆')}
              </Button>
            </div>
          </Stack>
        )}
      </SettingsSection>
      {confirmation}
    </SettingsPage>
  )
}
