import { Button, Collapse, Flex, Loader, Stack, Switch, Text } from '@mantine/core'
import { formatNumber } from '@shared/utils'
import {
  IconArrowUp,
  IconCheck,
  IconChevronDown,
  IconChevronUp,
  IconFileZip,
  IconHammer,
  IconSettings2,
} from '@tabler/icons-react'
import { type FC, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useMCPServerStatus, useToggleMCPServer } from '@/hooks/mcp'
import {
  type CharacterProfile,
  getSessionCharacter,
  listCharacterProfiles,
  selectSessionCharacter,
} from '@/mobile/character-profiles'
import { navigateToSettings } from '@/modals/Settings'
import { BUILTIN_MCP_SERVERS } from '@/packages/mcp/builtin'
import { useMcpSettings } from '@/stores/settingsStore'
import { ScalableIcon } from '../common/ScalableIcon'
import MCPStatus from '../mcp/MCPStatus'

const MobileMcpServerRow: FC<{
  id: string
  name: string
  enabled: boolean
  onToggle: (id: string, enabled: boolean) => void
}> = ({ id, name, enabled, onToggle }) => {
  const status = useMCPServerStatus(id)
  const disabled = status?.state === 'starting' || status?.state === 'stopping'

  return (
    <label className="flex min-h-[44px] w-full cursor-pointer items-center justify-between rounded-xl px-3 py-2 transition-colors active:bg-chatbox-background-secondary">
      <div className="flex min-w-0 flex-1 items-center mr-3">
        <span className="mr-2 shrink-0 inline-flex items-center">
          <MCPStatus status={status} />
        </span>
        <Text size="sm" c="chatbox-primary" className="min-w-0 truncate">
          {name}
        </Text>
      </div>
      <Switch
        checked={enabled}
        size="sm"
        disabled={disabled}
        onChange={(event) => onToggle(id, event.currentTarget.checked)}
      />
    </label>
  )
}

export const MobileMcpSection: FC<{ onCloseSheet: () => void }> = ({ onCloseSheet }) => {
  const { t } = useTranslation()
  const mcp = useMcpSettings()
  const onEnabledChange = useToggleMCPServer()
  const [expanded, setExpanded] = useState(false)
  const enabledToolsCount = mcp.servers.filter((s) => s.enabled).length + mcp.enabledBuiltinServers.length

  return (
    <div className="rounded-2xl border border-solid border-chatbox-border-primary bg-[var(--flow-field-fill,var(--chatbox-background-secondary))]">
      <button
        type="button"
        className="flex min-h-[48px] w-full cursor-pointer items-center justify-between rounded-2xl border-0 bg-transparent px-3.5 py-2.5 text-left outline-none [-webkit-tap-highlight-color:transparent]"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <div className="flex min-w-0 items-center mr-3">
          <IconHammer
            size={18}
            stroke={1.8}
            className={
              enabledToolsCount > 0 ? 'mr-2.5 shrink-0 text-chatbox-tint-brand' : 'mr-2.5 shrink-0 text-chatbox-tint-secondary'
            }
          />
          <Text size="sm" fw={500} c="chatbox-primary">
            MCP
          </Text>
        </div>
        <div className="flex shrink-0 items-center">
          {enabledToolsCount > 0 && (
            <Text size="xs" fw={600} c="chatbox-brand" className="mr-1.5 tabular-nums">
              {enabledToolsCount}
            </Text>
          )}
          {expanded ? (
            <IconChevronUp size={16} className="text-chatbox-tint-tertiary" />
          ) : (
            <IconChevronDown size={16} className="text-chatbox-tint-tertiary" />
          )}
        </div>
      </button>

      <Collapse in={expanded}>
        <Stack gap={2} px="xs" pb="xs">
          {BUILTIN_MCP_SERVERS.map((server) => (
            <MobileMcpServerRow
              key={server.id}
              id={server.id}
              name={server.name}
              enabled={mcp.enabledBuiltinServers.includes(server.id)}
              onToggle={onEnabledChange}
            />
          ))}
          {mcp.servers.map((server) => (
            <MobileMcpServerRow
              key={server.id}
              id={server.id}
              name={server.name}
              enabled={server.enabled}
              onToggle={onEnabledChange}
            />
          ))}
          <Button
            variant="subtle"
            size="sm"
            radius="xl"
            mih={44}
            fullWidth
            leftSection={<ScalableIcon icon={IconSettings2} size={16} />}
            onClick={() => {
              onCloseSheet()
              navigateToSettings('/mcp')
            }}
          >
            {!mcp.servers.length && !mcp.enabledBuiltinServers.length
              ? t('Add your first MCP server')
              : t('MCP Settings')}
          </Button>
        </Stack>
      </Collapse>
    </div>
  )
}

export const MobileCharacterSection: FC<{ sessionId?: string; onCloseSheet: () => void }> = ({
  sessionId,
  onCloseSheet,
}) => {
  const { t } = useTranslation()
  const [profiles, setProfiles] = useState(listCharacterProfiles)
  const [selected, setSelected] = useState(() => getSessionCharacter(sessionId))
  const [expanded, setExpanded] = useState(false)

  useEffect(() => {
    const refresh = () => {
      setProfiles(listCharacterProfiles())
      setSelected(getSessionCharacter(sessionId))
    }
    window.addEventListener('yachiyo-characters-changed', refresh)
    window.addEventListener('yachiyo-session-character-changed', refresh)
    refresh()
    return () => {
      window.removeEventListener('yachiyo-characters-changed', refresh)
      window.removeEventListener('yachiyo-session-character-changed', refresh)
    }
  }, [sessionId])

  return (
    <div className="rounded-2xl border border-solid border-chatbox-border-primary bg-[var(--flow-field-fill,var(--chatbox-background-secondary))]">
      <button
        type="button"
        className="flex min-h-[48px] w-full cursor-pointer items-center justify-between rounded-2xl border-0 bg-transparent px-3.5 py-2.5 text-left outline-none [-webkit-tap-highlight-color:transparent]"
        aria-expanded={expanded}
        aria-label={String(t('切换人格'))}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <div className="flex min-w-0 items-center mr-3">
          <img src={selected.avatar} alt="" className="mr-2.5 h-5 w-5 shrink-0 rounded-full object-cover" />
          <Text size="sm" fw={500} c="chatbox-primary" className="truncate">
            {t('切换人格')}
          </Text>
        </div>
        <div className="flex min-w-0 shrink-0 items-center">
          <Text size="xs" c="chatbox-tertiary" className="mr-1.5 max-w-[120px] truncate">
            {selected.name}
          </Text>
          {expanded ? (
            <IconChevronUp size={16} className="shrink-0 text-chatbox-tint-tertiary" />
          ) : (
            <IconChevronDown size={16} className="shrink-0 text-chatbox-tint-tertiary" />
          )}
        </div>
      </button>

      <Collapse in={expanded}>
        <Stack gap={2} px="xs" pb="xs">
          {profiles.map((profile: CharacterProfile) => {
            const isActive = profile.id === selected.id
            return (
              <button
                key={profile.id}
                type="button"
                className="flex min-h-[44px] w-full cursor-pointer items-center justify-between rounded-xl border-0 bg-transparent px-3 py-2 text-left outline-none transition-colors active:bg-chatbox-background-secondary [-webkit-tap-highlight-color:transparent]"
                onClick={() => {
                  if (sessionId) void selectSessionCharacter(sessionId, profile)
                  setSelected(profile)
                  onCloseSheet()
                }}
              >
                <div className="flex min-w-0 flex-1 items-center mr-3">
                  <img src={profile.avatar} alt="" className="mr-2.5 h-6 w-6 shrink-0 rounded-full object-cover" />
                  <Text
                    size="sm"
                    fw={isActive ? 600 : 400}
                    c={isActive ? 'chatbox-brand' : 'chatbox-primary'}
                    className="truncate"
                  >
                    {profile.name}
                  </Text>
                </div>
                {isActive && <IconCheck size={16} className="shrink-0 text-chatbox-tint-brand" />}
              </button>
            )
          })}
        </Stack>
      </Collapse>
    </div>
  )
}

export const MobileTokenUsageSection: FC<{
  currentInputTokens: number
  contextTokens: number
  totalTokens: number
  isCalculating?: boolean
  pendingTasks?: number
  totalContextMessages?: number
  contextWindow?: number
  currentMessageCount?: number
  maxContextMessageCount?: number
  onCompressClick?: () => void
  autoCompactionEnabled?: boolean
  isCompacting?: boolean
  contextWindowKnown?: boolean
  onAutoCompactionChange?: (enabled: boolean) => void
}> = ({
  currentInputTokens,
  contextTokens,
  totalTokens,
  isCalculating = false,
  pendingTasks,
  totalContextMessages,
  contextWindow,
  currentMessageCount,
  maxContextMessageCount,
  onCompressClick,
  autoCompactionEnabled,
  isCompacting,
  contextWindowKnown = true,
  onAutoCompactionChange,
}) => {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)

  return (
    <div className="rounded-2xl border border-solid border-chatbox-border-primary bg-[var(--flow-field-fill,var(--chatbox-background-secondary))]">
      <button
        type="button"
        className="flex min-h-[48px] w-full cursor-pointer items-center justify-between rounded-2xl border-0 bg-transparent px-3.5 py-2.5 text-left outline-none [-webkit-tap-highlight-color:transparent]"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <div className="flex min-w-0 items-center mr-3">
          <ScalableIcon icon={IconArrowUp} size={18} className="mr-2.5 shrink-0 text-chatbox-tint-secondary" />
          <Text size="sm" fw={500} c="chatbox-primary" className="truncate">
            {t('Estimated Token Usage')}
          </Text>
        </div>
        <div className="flex shrink-0 items-center">
          <Text size="xs" c="chatbox-tertiary" className="mr-1.5 tabular-nums">
            {isCalculating ? '~' : ''}
            {formatNumber(totalTokens)}
          </Text>
          {expanded ? (
            <IconChevronUp size={16} className="text-chatbox-tint-tertiary" />
          ) : (
            <IconChevronDown size={16} className="text-chatbox-tint-tertiary" />
          )}
        </div>
      </button>

      <Collapse in={expanded}>
        <Stack gap="xs" px="sm" pb="sm">
          <Flex justify="space-between" align="center" gap="xs">
            <Text size="xs" c="chatbox-tertiary">
              {t('Current input')}
            </Text>
            <Text size="xs" fw={500} className="tabular-nums">
              {formatNumber(currentInputTokens)}
            </Text>
          </Flex>
          <Flex justify="space-between" align="center" gap="xs">
            <Text size="xs" c="chatbox-tertiary">
              {t('Context')}
            </Text>
            <Flex align="center" gap={4}>
              <Text size="xs" fw={500} className="tabular-nums">
                {isCalculating ? '~' : ''}
                {formatNumber(contextTokens)}
              </Text>
              {isCalculating &&
                pendingTasks !== undefined &&
                totalContextMessages !== undefined &&
                totalContextMessages > 0 && (
                  <Text size="xs" c="dimmed" className="tabular-nums">
                    ({Math.max(0, totalContextMessages - pendingTasks)}/{totalContextMessages})
                  </Text>
                )}
            </Flex>
          </Flex>
          {maxContextMessageCount !== undefined && currentMessageCount !== undefined && (
            <Flex justify="space-between" align="center" gap="xs">
              <Text size="xs" c="chatbox-tertiary">
                {t('Context messages')}
              </Text>
              <Text size="xs" fw={500} className="tabular-nums">
                {maxContextMessageCount === Number.MAX_SAFE_INTEGER
                  ? currentMessageCount
                  : `${currentMessageCount} / ${maxContextMessageCount}`}
              </Text>
            </Flex>
          )}
          <Flex justify="space-between" align="center" gap="xs">
            <Text size="xs" fw={600} c="chatbox-primary">
              {t('Total')}
            </Text>
            <Text size="xs" fw={600} className="tabular-nums">
              {formatNumber(totalTokens)}
            </Text>
          </Flex>
          {contextWindow && (
            <Flex justify="space-between" align="center" gap="xs">
              <Text size="xs" c="chatbox-tertiary">
                {t('Model limit')}
              </Text>
              <Text size="xs" fw={500} className="tabular-nums">
                {formatNumber(contextWindow)}
              </Text>
            </Flex>
          )}

          {onAutoCompactionChange !== undefined && (
            <label className="flex min-h-[44px] w-full cursor-pointer items-center justify-between border-0 border-t border-solid border-chatbox-border-primary pt-2">
              <Stack gap={0} className="min-w-0 mr-3">
                <Text size="sm" c="chatbox-primary">
                  {t('Auto Compaction')}
                </Text>
                {!contextWindowKnown && (
                  <Text size="xs" c="dimmed">
                    {t('Context window unknown for this model')}
                  </Text>
                )}
              </Stack>
              {isCompacting ? (
                <Flex align="center" gap="xs">
                  <Loader size="xs" />
                  <Text size="xs" c="dimmed">
                    {t('Compacting...')}
                  </Text>
                </Flex>
              ) : (
                <Switch
                  size="sm"
                  checked={autoCompactionEnabled}
                  disabled={!contextWindowKnown || isCompacting}
                  onChange={(event) => onAutoCompactionChange(event.currentTarget.checked)}
                />
              )}
            </label>
          )}

          {onCompressClick && contextTokens > 0 && (
            <Button
              variant="light"
              size="sm"
              radius="xl"
              mih={44}
              fullWidth
              leftSection={<ScalableIcon icon={IconFileZip} size={16} />}
              onClick={onCompressClick}
            >
              {t('Compress Conversation')}
            </Button>
          )}
        </Stack>
      </Collapse>
    </div>
  )
}
