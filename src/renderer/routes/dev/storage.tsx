import {
  ActionIcon,
  Badge,
  Box,
  Button,
  Code,
  Container,
  Group,
  Loader,
  Paper,
  ScrollArea,
  Stack,
  Table,
  Text,
  TextInput,
  Title,
  Tooltip,
} from '@mantine/core'
import { IconDatabase, IconEye, IconFile, IconRefresh, IconSearch } from '@tabler/icons-react'
import { createFileRoute } from '@tanstack/react-router'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import '@/components/settings/settings.css'
import { useIsSmallScreen } from '@/hooks/useScreenChange'
import storage from '@/storage'

export const Route = createFileRoute('/dev/storage')({
  component: StorageViewerPage,
})

type StorageEntry = {
  key: string
  type: string
  stringified: string
  preview: string
  size: number
}

type DetailState =
  | { type: 'kv'; entry: StorageEntry }
  | { type: 'blob'; key: string; content: string | null; loading: boolean; error?: string }

function StorageViewerPage() {
  const { t } = useTranslation()
  const isSmallScreen = useIsSmallScreen()
  const [entries, setEntries] = useState<StorageEntry[]>([])
  const [blobKeys, setBlobKeys] = useState<string[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [detail, setDetail] = useState<DetailState | null>(null)

  const loadData = useCallback(async () => {
    setLoading(true)
    setError(null)

    try {
      const [allValues, allBlobKeys] = await Promise.all([storage.getAll(), storage.getBlobKeys()])

      const normalizedEntries = Object.entries(allValues)
        .map(([key, value]) => {
          const stringified = safeStringify(value)
          return {
            key,
            type: detectType(value),
            stringified,
            preview: buildPreview(stringified),
            size: stringified.length,
          }
        })
        .sort((a, b) => a.key.localeCompare(b.key))

      setEntries(normalizedEntries)
      setBlobKeys([...allBlobKeys].sort())
    } catch (err) {
      setError(err instanceof Error ? err.message : String(t('读取存储数据失败')))
    } finally {
      setLoading(false)
    }
  }, [t])

  useEffect(() => {
    void loadData()
  }, [loadData])

  const filteredEntries = useMemo(() => {
    if (!search.trim()) return entries
    const keyword = search.trim().toLowerCase()
    return entries.filter((entry) =>
      [entry.key.toLowerCase(), entry.preview.toLowerCase()].some((field) => field.includes(keyword))
    )
  }, [entries, search])

  const filteredBlobKeys = useMemo(() => {
    if (!search.trim()) return blobKeys
    const keyword = search.trim().toLowerCase()
    return blobKeys.filter((key) => key.toLowerCase().includes(keyword))
  }, [blobKeys, search])

  const openEntryDetail = useCallback((entry: StorageEntry) => {
    setDetail({ type: 'kv', entry })
  }, [])

  const openBlobDetail = useCallback(
    (key: string) => {
      setDetail({ type: 'blob', key, content: null, loading: true })

      void storage
        .getBlob(key)
        .then((content) => {
          setDetail((prev) => {
            if (!prev || prev.type !== 'blob' || prev.key !== key) return prev
            return { ...prev, content, loading: false }
          })
        })
        .catch((err) => {
          setDetail((prev) => {
            if (!prev || prev.type !== 'blob' || prev.key !== key) return prev
            return {
              ...prev,
              error: err instanceof Error ? err.message : String(t('读取对象内容失败')),
              loading: false,
            }
          })
        })
    },
    [t]
  )

  const closeDetail = useCallback(() => {
    setDetail(null)
  }, [])

  return (
    <Container
      size="lg"
      py="lg"
      className="settings-surface"
      style={{
        paddingBottom: 'calc(var(--flow-nav-height, 0px) + var(--mobile-safe-area-inset-bottom, 0px) + 28px)',
      }}
    >
      <Stack gap="lg">
        <Group justify="space-between" align="flex-start" wrap="wrap" gap="sm">
          <div style={{ minWidth: 0, flex: '1 1 220px' }}>
            <Group gap="xs" mb={6} wrap="wrap">
              <IconDatabase size={22} />
              <Title order={2}>{t('存储浏览器')}</Title>
              <Badge variant="light" color="chatbox-brand">
                {t('{{count}} 条记录', { count: entries.length })}
              </Badge>
            </Group>
            <Text size="sm" c="chatbox-secondary">
              {t('查看本机键值存储记录与二进制对象数据。')}
            </Text>
          </div>
          <Tooltip label={String(t('刷新'))}>
            <ActionIcon
              variant="light"
              aria-label={String(t('刷新'))}
              onClick={() => void loadData()}
              disabled={loading}
              size={44}
              radius="xl"
            >
              {loading ? <Loader size="sm" /> : <IconRefresh size={18} />}
            </ActionIcon>
          </Tooltip>
        </Group>

        <TextInput
          aria-label={String(t('按键名或预览内容搜索'))}
          placeholder={String(t('按键名或预览内容搜索'))}
          leftSection={<IconSearch size={16} />}
          value={search}
          onChange={(event) => setSearch(event.currentTarget.value)}
        />

        {error && (
          <Paper withBorder p="md" radius="md" c="chatbox-error" role="alert">
            <Text size="sm" style={{ overflowWrap: 'anywhere' }}>
              {error}
            </Text>
          </Paper>
        )}

        <Paper
          withBorder
          shadow="xs"
          radius="lg"
          p="md"
          style={{
            background: 'var(--settings-fill)',
            borderColor: 'var(--settings-line)',
          }}
        >
          <Stack gap="sm">
            <Group justify="space-between" align="center" wrap="wrap" gap="xs">
              <Group gap="xs">
                <IconDatabase size={18} />
                <Text fw={600}>{t('键值存储')}</Text>
                <Badge color="gray" variant="light">
                  {entries.length}
                </Badge>
              </Group>
              <Text size="xs" c="chatbox-tertiary">
                {t('预览已保存的 JSON 数据，点击查看完整内容。')}
              </Text>
            </Group>

            {isSmallScreen ? (
              <div className="settings-row-group">
                {filteredEntries.map((entry) => (
                  <div key={entry.key} className="settings-row-item">
                    <Group justify="space-between" align="flex-start" wrap="wrap" gap="xs">
                      <Code style={{ overflowWrap: 'anywhere', maxWidth: '100%' }}>{entry.key}</Code>
                      <Group gap={6} wrap="nowrap">
                        <Badge color="gray" variant="light" size="sm">
                          {entry.type}
                        </Badge>
                        <Text size="xs" c="chatbox-tertiary" style={{ fontVariantNumeric: 'tabular-nums' }}>
                          {formatSize(entry.size)}
                        </Text>
                      </Group>
                    </Group>
                    <Text size="xs" c="chatbox-secondary" lineClamp={2} style={{ overflowWrap: 'anywhere' }}>
                      {entry.preview}
                    </Text>
                    <div>
                      <Button
                        variant="light"
                        size="xs"
                        mih={44}
                        radius="xl"
                        leftSection={<IconEye size={16} />}
                        onClick={() => openEntryDetail(entry)}
                      >
                        {t('查看')}
                      </Button>
                    </div>
                  </div>
                ))}
                {filteredEntries.length === 0 && (
                  <Text c="chatbox-tertiary" ta="center" py="md" size="sm">
                    {entries.length === 0 ? t('暂无键值存储数据。') : t('没有符合筛选条件的记录。')}
                  </Text>
                )}
              </div>
            ) : (
              <ScrollArea mah="46vh" type="auto">
                <Table highlightOnHover stickyHeader>
                  <Table.Thead>
                    <Table.Tr>
                      <Table.Th style={{ width: '36%' }}>{t('键名')}</Table.Th>
                      <Table.Th style={{ width: '14%' }}>{t('类型')}</Table.Th>
                      <Table.Th>{t('预览')}</Table.Th>
                      <Table.Th style={{ width: 96 }}>{t('大小')}</Table.Th>
                      <Table.Th style={{ width: 96 }}>{t('操作')}</Table.Th>
                    </Table.Tr>
                  </Table.Thead>
                  <Table.Tbody>
                    {filteredEntries.map((entry) => (
                      <Table.Tr key={entry.key}>
                        <Table.Td>
                          <Code style={{ overflowWrap: 'anywhere' }}>{entry.key}</Code>
                        </Table.Td>
                        <Table.Td>
                          <Badge color="gray" variant="light">
                            {entry.type}
                          </Badge>
                        </Table.Td>
                        <Table.Td>
                          <Text size="sm" c="chatbox-secondary">
                            {entry.preview}
                          </Text>
                        </Table.Td>
                        <Table.Td>
                          <Text size="sm" style={{ fontVariantNumeric: 'tabular-nums' }}>
                            {formatSize(entry.size)}
                          </Text>
                        </Table.Td>
                        <Table.Td>
                          <Button
                            variant="subtle"
                            size="xs"
                            leftSection={<IconEye size={16} />}
                            onClick={() => openEntryDetail(entry)}
                          >
                            {t('查看')}
                          </Button>
                        </Table.Td>
                      </Table.Tr>
                    ))}
                    {filteredEntries.length === 0 && (
                      <Table.Tr>
                        <Table.Td colSpan={5}>
                          <Text c="chatbox-tertiary" ta="center">
                            {entries.length === 0 ? t('暂无键值存储数据。') : t('没有符合筛选条件的记录。')}
                          </Text>
                        </Table.Td>
                      </Table.Tr>
                    )}
                  </Table.Tbody>
                </Table>
              </ScrollArea>
            )}
          </Stack>
        </Paper>

        <Paper
          withBorder
          shadow="xs"
          radius="lg"
          p="md"
          style={{
            background: 'var(--settings-fill)',
            borderColor: 'var(--settings-line)',
          }}
        >
          <Group gap="xs" mb="xs">
            <IconFile size={18} />
            <Text fw={600}>{t('对象存储')}</Text>
            <Badge color="gray" variant="light">
              {blobKeys.length}
            </Badge>
          </Group>
          <Text size="xs" c="chatbox-tertiary" mb="sm">
            {t('大文本、文件与解析内容单独保存在对象存储中，点击可查看详情。')}
          </Text>

          <div className="settings-row-group">
            {filteredBlobKeys.map((key) => (
              <div key={key} className="settings-row-item">
                <Group justify="space-between" align="center" wrap="wrap" gap="xs">
                  <Box style={{ minWidth: 0, flex: '1 1 180px' }}>
                    <Code style={{ overflowWrap: 'anywhere' }}>{key}</Code>
                  </Box>
                  <Button
                    variant="light"
                    size="xs"
                    mih={isSmallScreen ? 44 : undefined}
                    radius="xl"
                    onClick={() => openBlobDetail(key)}
                    leftSection={<IconEye size={16} />}
                  >
                    {t('查看')}
                  </Button>
                </Group>
              </div>
            ))}
            {filteredBlobKeys.length === 0 && (
              <Text c="chatbox-tertiary" ta="center" py="sm" size="sm">
                {blobKeys.length === 0 ? t('暂无对象存储记录。') : t('没有符合筛选条件的对象键。')}
              </Text>
            )}
          </div>
        </Paper>
      </Stack>

      <AdaptiveModal
        opened={detail !== null}
        onClose={closeDetail}
        size="xl"
        title={detail ? renderModalTitle(detail) : ''}
        className="settings-surface"
      >
        {detail?.type === 'kv' && (
          <Stack gap="sm">
            <Group gap="xs">
              <Badge color="gray" variant="light">
                {detail.entry.type}
              </Badge>
              <Text size="sm" c="chatbox-secondary" style={{ fontVariantNumeric: 'tabular-nums' }}>
                {t('大小：{{size}}', { size: formatSize(detail.entry.size) })}
              </Text>
            </Group>
            <div style={{ maxHeight: '60vh', overflowY: 'auto' }}>
              <Code block style={{ overflowWrap: 'anywhere' }}>
                {detail.entry.stringified}
              </Code>
            </div>
          </Stack>
        )}

        {detail?.type === 'blob' && (
          <Stack gap="sm">
            {detail.loading && (
              <Group justify="center" py="lg">
                <Loader />
              </Group>
            )}
            {!detail.loading && detail.error && <Text c="chatbox-error">{detail.error}</Text>}
            {!detail.loading && !detail.error && (
              <div style={{ maxHeight: '60vh', overflowY: 'auto' }}>
                <Code block style={{ overflowWrap: 'anywhere' }}>
                  {detail.content ?? 'null'}
                </Code>
              </div>
            )}
          </Stack>
        )}
      </AdaptiveModal>
    </Container>
  )
}

function detectType(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  const type = typeof value
  if (type === 'object') return 'object'
  return type
}

function safeStringify(value: unknown): string {
  if (typeof value === 'string') {
    return value
  }
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function buildPreview(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (normalized.length <= 120) return normalized
  return `${normalized.slice(0, 120)}…`
}

function formatSize(length: number): string {
  if (length < 1024) return `${length} B`
  if (length < 1024 * 1024) return `${(length / 1024).toFixed(1)} KB`
  return `${(length / 1024 / 1024).toFixed(1)} MB`
}

function renderModalTitle(detail: DetailState): string {
  if (detail.type === 'kv') {
    return detail.entry.key
  }
  return detail.key
}
