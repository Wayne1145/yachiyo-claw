import {
  ActionIcon,
  Badge,
  Box,
  Button,
  Flex,
  Loader,
  SimpleGrid,
  Switch,
  Text,
  TextInput,
  Tooltip,
} from '@mantine/core'
import { modals } from '@mantine/modals'
import type { MarketplaceSkill, SkillInfo } from '@shared/types/skills'
import {
  IconBrandGithub,
  IconCheck,
  IconDots,
  IconDownload,
  IconFolderOpen,
  IconPlayerPlay,
  IconPlayerStop,
  IconRefresh,
  IconSearch,
  IconTrash,
  IconWand,
  IconWorld,
  IconX,
} from '@tabler/icons-react'
import { type FC, useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import ActionMenu, { type ActionMenuItemProps } from '@/components/ActionMenu'
import { ScalableIcon } from '@/components/common/ScalableIcon'
import { useIsSmallScreen } from '@/hooks/useScreenChange'
import { useSkillTranslation } from '@/hooks/useSkillTranslation'
import { skillsController } from '@/packages/skills/controller'
import { toastError } from '@/packages/toast'
import platform from '@/platform'
import { settingsStore, useSettingsStore } from '@/stores/settingsStore'
import GitHubInstallModal, { type DetectedSkill } from './GitHubInstallModal'
import SkillsSpotlight, { skillsSpotlight } from './SkillsSpotlight'
import { SKILLS_POPULAR, type SkillRegistryEntry } from './registries'

function registrySkill(entry: SkillRegistryEntry): MarketplaceSkill {
  return {
    id: `${entry.source}/${entry.skillId || entry.name}`,
    skillId: entry.skillId || entry.name,
    name: entry.title,
    installs: entry.installs || 0,
    source: entry.source,
    description: entry.description,
  }
}

const SkillCard: FC<{
  skill: SkillInfo
  translatedName?: string
  enabled: boolean
  isSmallScreen: boolean
  onToggle: (name: string, enabled: boolean) => void
  actionItems?: ActionMenuItemProps[]
}> = ({ skill, translatedName, enabled, isSmallScreen, onToggle, actionItems }) => {
  const { t } = useTranslation()
  const [menuOpened, setMenuOpened] = useState(false)

  return (
    <div className="settings-subcard" style={{ opacity: enabled ? 1 : 0.72 }}>
      <Flex justify="space-between" align="flex-start" gap={8}>
        <Box style={{ minWidth: 0, flex: 1 }}>
          <Text size="sm" fw={600} lineClamp={1}>
            {skill.name}
          </Text>
          {translatedName && (
            <Text size="xs" c="chatbox-tertiary" lineClamp={1} mt={2}>
              {translatedName}
            </Text>
          )}
        </Box>

        <Flex align="center" gap={6} style={{ flexShrink: 0 }}>
          {actionItems && actionItems.length > 0 && (
            <ActionMenu
              type={isSmallScreen ? 'mobile' : 'desktop'}
              items={actionItems}
              position="bottom-start"
              opened={menuOpened}
              onChange={(opened) => setMenuOpened(opened)}
            >
              <ActionIcon
                variant="subtle"
                size="md"
                color="gray"
                aria-label={String(t('More'))}
                onClick={(event) => {
                  event.stopPropagation()
                  event.preventDefault()
                }}
              >
                <ScalableIcon icon={IconDots} size={16} />
              </ActionIcon>
            </ActionMenu>
          )}
          <Switch
            size="xs"
            aria-label={skill.name}
            checked={enabled}
            onChange={(e) => onToggle(skill.name, e.currentTarget.checked)}
          />
        </Flex>
      </Flex>

      <Tooltip
        label={skill.description}
        multiline
        withArrow
        w={320}
        openDelay={400}
        events={{ hover: true, focus: true, touch: true }}
      >
        <Text size="xs" mt={8} c="chatbox-tertiary" lineClamp={2} className="cursor-help leading-relaxed">
          {skill.description}
        </Text>
      </Tooltip>

      {(skill.bodyTokenEstimate != null || skill.source?.repo) && (
        <Flex mt={10} gap={6} wrap="wrap">
          {skill.bodyTokenEstimate != null && (
            <Badge size="xs" variant="light" color="chatbox-brand" radius="sm">
              ~{skill.bodyTokenEstimate.toLocaleString()} tokens
            </Badge>
          )}
          {skill.source?.repo && (
            <Badge size="xs" variant="light" color="gray" radius="sm">
              {skill.source.repo}
            </Badge>
          )}
        </Flex>
      )}
    </div>
  )
}

const SectionHeader: FC<{
  title: string
  count?: number
  right?: React.ReactNode
  className?: string
}> = ({ title, count, right, className }) => (
  <Flex justify="space-between" align="center" wrap="wrap" gap="xs" className={className}>
    <Flex align="center" gap={8}>
      <Text size="sm" fw={620}>
        {title}
      </Text>
      {count != null && (
        <Badge size="xs" variant="light" color="gray" radius="xl">
          {count}
        </Badge>
      )}
    </Flex>
    {right && (
      <Flex align="center" gap="xs">
        {right}
      </Flex>
    )}
  </Flex>
)

const EmptyState: FC<{ onAddClick: () => void; onOpenFolder?: () => void }> = ({ onAddClick, onOpenFolder }) => {
  const { t } = useTranslation()

  return (
    <div className="settings-subcard" style={{ borderStyle: 'dashed', padding: '24px 16px' }}>
      <Flex direction="column" align="center" gap={10}>
        <Box className="rounded-full p-3 bg-chatbox-background-gray-secondary">
          <ScalableIcon icon={IconWand} size={22} className="text-chatbox-tint-tertiary" />
        </Box>
        <Box className="text-center">
          <Text size="sm" fw={580}>
            {t('No custom skills yet')}
          </Text>
          <Text size="xs" c="chatbox-tertiary" mt={4}>
            {t('Add skills from the marketplace or install from a GitHub repository.')}
          </Text>
        </Box>
        <Flex gap="xs" mt={4} wrap="wrap" justify="center">
          <Button
            variant="light"
            size="xs"
            leftSection={<ScalableIcon icon={IconSearch} size={14} />}
            onClick={onAddClick}
          >
            {t('Browse Skills')}
          </Button>
          {onOpenFolder && (
            <Button
              variant="subtle"
              size="xs"
              leftSection={<ScalableIcon icon={IconFolderOpen} size={14} />}
              onClick={onOpenFolder}
            >
              {t('Open Skills Folder')}
            </Button>
          )}
        </Flex>
      </Flex>
    </div>
  )
}

export const SkillsSection: FC = () => {
  const { t } = useTranslation()
  const isSmallScreen = useIsSmallScreen()
  const [skills, setSkills] = useState<SkillInfo[]>([])
  const [loading, setLoading] = useState(false)
  const [githubUrl, setGithubUrl] = useState('')
  const [scanning, setScanning] = useState(false)
  const [detectedSkills, setDetectedSkills] = useState<DetectedSkill[]>([])
  const [installModalOpen, setInstallModalOpen] = useState(false)
  const [repoInfo, setRepoInfo] = useState({ owner: '', repo: '' })
  const [showGithubInput, setShowGithubInput] = useState(false)
  const [marketplaceQuery, setMarketplaceQuery] = useState('')
  const [marketplaceResults, setMarketplaceResults] = useState<MarketplaceSkill[] | null>(null)
  const [marketplaceLoading, setMarketplaceLoading] = useState(false)
  const [installingMarketplaceSkill, setInstallingMarketplaceSkill] = useState<string | null>(null)
  const skillSettings = useSettingsStore((state) => state.skills)
  const { translatedSkills, getTranslatedName, isTranslating, translationEnabled, toggleTranslation } =
    useSkillTranslation(skills)

  const fetchSkills = useCallback(async () => {
    setLoading(true)
    try {
      const discovered = await skillsController.discoverSkills()
      setSkills(discovered)
    } catch (err) {
      console.error('Failed to discover skills:', err)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    fetchSkills()
  }, [fetchSkills])

  const originalUserSkillByPath = useMemo(() => {
    return new Map(skills.filter((skill) => !skill.isBuiltin).map((skill) => [skill.path, skill]))
  }, [skills])

  const userSkills = translatedSkills.filter((skill) => !skill.isBuiltin)

  const getOriginalUserSkill = useCallback(
    (skill: SkillInfo) => {
      return originalUserSkillByPath.get(skill.path) ?? skill
    },
    [originalUserSkillByPath]
  )

  const handleUserToggle = useCallback((name: string, enabled: boolean) => {
    settingsStore.setState((state) => {
      const current = state.skills.enabledSkillNames
      if (enabled) {
        if (current.includes(name)) return state
        return { skills: { ...state.skills, enabledSkillNames: [...current, name] } }
      }
      return { skills: { ...state.skills, enabledSkillNames: current.filter((n) => n !== name) } }
    })
  }, [])

  const handleOpenFolder = useCallback(async () => {
    try {
      await skillsController.openSkillsDirectory()
    } catch (err) {
      console.error('Failed to open skills directory:', err)
    }
  }, [])

  const parseGitHubRepo = useCallback((url: string): { owner: string; repo: string } | null => {
    const trimmed = url.trim()
    const match = trimmed.match(/^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/|$)/i)
    if (!match) return null
    return { owner: match[1], repo: match[2] }
  }, [])

  const handleScanRepo = useCallback(async () => {
    const parsed = parseGitHubRepo(githubUrl)
    if (!parsed) {
      toastError(t('Please enter a valid GitHub repository URL'))
      return
    }

    setScanning(true)
    try {
      const discovered = await skillsController.scanRepo(parsed.owner, parsed.repo)
      setDetectedSkills(discovered)
      setRepoInfo(parsed)

      if (!discovered.length) {
        toastError(t('No skills found in this repository'))
        return
      }

      setInstallModalOpen(true)
    } catch (error) {
      toastError(error instanceof Error ? error.message : t('Failed to scan repository'))
    } finally {
      setScanning(false)
    }
  }, [githubUrl, parseGitHubRepo, t])

  const searchMarketplace = useCallback(async () => {
    const query = marketplaceQuery.trim()
    if (!query) {
      setMarketplaceResults(null)
      return
    }
    setMarketplaceLoading(true)
    try {
      const response = await fetch(`https://skills.sh/api/search?q=${encodeURIComponent(query)}&limit=24`)
      if (!response.ok) throw new Error(`SkillHub HTTP ${response.status}`)
      const data = (await response.json()) as { skills?: MarketplaceSkill[] }
      setMarketplaceResults(data.skills || [])
    } catch (error) {
      toastError(error instanceof Error ? error.message : t('SkillHub 搜索失败'))
    } finally {
      setMarketplaceLoading(false)
    }
  }, [marketplaceQuery, t])

  const clearMarketplaceSearch = () => {
    setMarketplaceQuery('')
    setMarketplaceResults(null)
  }

  const marketplaceSkills = marketplaceResults ?? SKILLS_POPULAR.slice(0, 8).map(registrySkill)

  const installMarketplaceSkill = useCallback(
    async (skill: MarketplaceSkill) => {
      const key = skill.id || skill.skillId
      setInstallingMarketplaceSkill(key)
      try {
        const result = await skillsController.installMarketplaceSkill(skill)
        if (!result.success) {
          toastError(result.error || t('Skill 安装失败'))
          return
        }
        settingsStore.setState((state) => ({
          skills: {
            ...state.skills,
            enabledSkillNames: state.skills.enabledSkillNames.includes(result.skillName)
              ? state.skills.enabledSkillNames
              : [...state.skills.enabledSkillNames, result.skillName],
          },
        }))
        toast.success(t('已安装 {{name}}', { name: result.skillName }))
        await fetchSkills()
      } finally {
        setInstallingMarketplaceSkill(null)
      }
    },
    [fetchSkills, t]
  )

  const handleDeleteSkill = useCallback(
    async (name: string) => {
      try {
        const result = await skillsController.deleteSkill(name)
        if (!result.success) {
          toastError(result.error ?? t('Failed to delete skill'))
          return
        }

        settingsStore.setState((state) => ({
          skills: {
            ...state.skills,
            enabledSkillNames: state.skills.enabledSkillNames.filter((skillName) => skillName !== name),
          },
        }))

        toast.success(t('Skill deleted'))
        await fetchSkills()
      } catch (error) {
        toastError(error instanceof Error ? error.message : t('Failed to delete skill'))
      }
    },
    [fetchSkills, t]
  )

  const handleCheckUpdate = useCallback(
    async (name: string) => {
      try {
        const result = await skillsController.checkForUpdate(name)
        if (result.error) {
          toastError(result.error)
          return
        }

        if (result.hasUpdate) {
          toast.success(t('Update available for {{name}}', { name }))
          return
        }

        toast.info(t('No updates for {{name}}', { name }))
      } catch (error) {
        toastError(error instanceof Error ? error.message : t('Failed to check for updates'))
      }
    },
    [t]
  )

  const handleScriptExecution = useCallback(
    async (skill: SkillInfo, enabled: boolean) => {
      const capabilities = Array.from(
        new Set(
          skill.source?.capabilityManifest?.scriptEntrypoints?.flatMap((entrypoint) => entrypoint.capabilities) || []
        )
      )
      const apply = async () => {
        const result = await skillsController.configureScriptExecution(skill.name, enabled, capabilities)
        if (!result.success) {
          toastError(result.error || t('Failed to update Skill script permission'))
          return
        }
        toast.success(enabled ? t('Skill script execution enabled') : t('Skill script execution disabled'))
        await fetchSkills()
      }
      if (!enabled) return apply()
      const confirmUnrestrictedExecution = () =>
        modals.openConfirmModal({
          title: t('Enable unrestricted privileged script execution?'),
          children: (
            <Text size="sm">
              {t(
                'These scripts are not sandboxed. They can access the device, network, and files available to the selected Root or Shizuku backend. Every run still requires a native one-time approval.'
              )}
            </Text>
          ),
          labels: { confirm: t('Enable'), cancel: t('Cancel') },
          confirmProps: { color: 'red' },
          onConfirm: () => void apply(),
        })
      if (skill.signatureVerified !== true) {
        modals.openConfirmModal({
          title: t('Unsigned script Skill'),
          children: (
            <Text size="sm">
              {t(
                'This Skill package has no verified publisher signature. Its hash protects the downloaded bytes from later changes, but does not establish who authored them.'
              )}
            </Text>
          ),
          labels: { confirm: t('Continue'), cancel: t('Cancel') },
          confirmProps: { color: 'red' },
          onConfirm: confirmUnrestrictedExecution,
        })
        return
      }
      confirmUnrestrictedExecution()
    },
    [fetchSkills, t]
  )

  return (
    <>
      <Flex justify="space-between" align="center" wrap="wrap" gap="xs">
        <Button
          variant={showGithubInput ? 'light' : 'default'}
          size="xs"
          leftSection={<ScalableIcon icon={IconBrandGithub} size={14} />}
          onClick={() => setShowGithubInput((v) => !v)}
        >
          {t('Install from GitHub')}
        </Button>

        <Flex align="center" gap="xs">
          {isTranslating && <Loader size="xs" />}
          <Switch size="xs" label={t('Translate')} checked={translationEnabled} onChange={() => toggleTranslation()} />
        </Flex>
      </Flex>

      {showGithubInput && (
        <div className="settings-subcard">
          <Flex align="center" gap={8} mb={8}>
            <ScalableIcon icon={IconBrandGithub} size={16} className="text-chatbox-tint-tertiary" />
            <Text size="xs" fw={580}>
              {t('Install from GitHub Repository')}
            </Text>
          </Flex>
          <div className="settings-inline-row">
            <TextInput
              value={githubUrl}
              placeholder="https://github.com/owner/repo"
              onChange={(event) => setGithubUrl(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  void handleScanRepo()
                }
              }}
            />
            <Button variant="light" loading={scanning} onClick={() => void handleScanRepo()}>
              {t('Scan')}
            </Button>
          </div>
        </div>
      )}

      {/* Installed User Skills come first so managing active skills needs zero scrolling */}
      <section aria-label={String(t('User Skills'))}>
        <SectionHeader
          title={t('User Skills')}
          count={userSkills.length}
          className="mb-3"
          right={
            <>
              {platform.type !== 'mobile' && (
                <Tooltip label={t('Open Skills Folder')} withArrow openDelay={300}>
                  <ActionIcon
                    variant="subtle"
                    size="md"
                    color="gray"
                    aria-label={String(t('Open Skills Folder'))}
                    onClick={() => void handleOpenFolder()}
                  >
                    <ScalableIcon icon={IconFolderOpen} size={16} />
                  </ActionIcon>
                </Tooltip>
              )}
              <Button
                variant="subtle"
                size="xs"
                leftSection={<ScalableIcon icon={IconRefresh} size={14} />}
                loading={loading}
                onClick={fetchSkills}
              >
                {t('Refresh')}
              </Button>
            </>
          }
        />

        {userSkills.length === 0 ? (
          <EmptyState
            onAddClick={skillsSpotlight.open}
            onOpenFolder={platform.type === 'mobile' ? undefined : () => void handleOpenFolder()}
          />
        ) : (
          <SimpleGrid cols={{ base: 1, sm: 2, lg: 3 }} spacing="sm">
            {userSkills.map((skill) => {
              const originalSkill = getOriginalUserSkill(skill)
              const actionItems: ActionMenuItemProps[] = [
                ...(originalSkill.source?.capabilityManifest?.scripts
                  ? [
                      {
                        text: originalSkill.scriptExecutionEnabled
                          ? t('Disable Script Execution')
                          : t('Enable Script Execution'),
                        icon: originalSkill.scriptExecutionEnabled ? IconPlayerStop : IconPlayerPlay,
                        color: originalSkill.scriptExecutionEnabled ? undefined : 'red',
                        onClick: () => {
                          void handleScriptExecution(originalSkill, !originalSkill.scriptExecutionEnabled)
                        },
                      } satisfies ActionMenuItemProps,
                    ]
                  : []),
                {
                  text: t('Check Update'),
                  icon: IconRefresh,
                  onClick: () => {
                    void handleCheckUpdate(originalSkill.name)
                  },
                },
                {
                  text: t('Delete'),
                  icon: IconTrash,
                  color: 'red',
                  doubleCheck: {
                    text: String(t('Confirm Delete?')),
                    color: 'red',
                  },
                  onClick: () => {
                    void handleDeleteSkill(originalSkill.name)
                  },
                },
              ]

              return (
                <SkillCard
                  key={originalSkill.path}
                  skill={skill}
                  translatedName={getTranslatedName(skill)}
                  enabled={skillSettings.enabledSkillNames.includes(originalSkill.name)}
                  isSmallScreen={isSmallScreen}
                  onToggle={(name, enabled) => handleUserToggle(originalSkill.name || name, enabled)}
                  actionItems={actionItems}
                />
              )
            })}
          </SimpleGrid>
        )}
      </section>

      <section aria-label="SkillHub" style={{ paddingTop: 12, borderTop: '1px solid var(--settings-line)' }}>
        <SectionHeader
          title="SkillHub"
          count={marketplaceSkills.length}
          className="mb-3"
          right={
            <Button
              variant="subtle"
              size="xs"
              leftSection={<ScalableIcon icon={IconWorld} size={14} />}
              onClick={skillsSpotlight.open}
            >
              {t('浏览更多')}
            </Button>
          }
        />
        <div className="settings-inline-row" style={{ marginBottom: 12 }}>
          <TextInput
            value={marketplaceQuery}
            placeholder={String(t('搜索可安装的 Skills'))}
            leftSection={<ScalableIcon icon={IconSearch} size={15} />}
            rightSection={
              marketplaceQuery ? (
                <ActionIcon
                  variant="subtle"
                  color="gray"
                  size="sm"
                  aria-label={String(t('清除搜索'))}
                  onClick={clearMarketplaceSearch}
                >
                  <IconX size={15} />
                </ActionIcon>
              ) : undefined
            }
            onChange={(event) => {
              const next = event.currentTarget.value
              setMarketplaceQuery(next)
              if (!next.trim()) setMarketplaceResults(null)
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void searchMarketplace()
            }}
          />
          <Button variant="light" loading={marketplaceLoading} onClick={() => void searchMarketplace()}>
            {t('搜索')}
          </Button>
        </div>
        {!marketplaceLoading && marketplaceSkills.length === 0 ? (
          <Text size="sm" c="chatbox-tertiary" py="md">
            {t('没有找到匹配的 Skill')}
          </Text>
        ) : (
          <SimpleGrid cols={{ base: 1, sm: 2, lg: 3 }} spacing="sm">
            {marketplaceSkills.map((skill) => {
              const expectedNames = [skill.skillId, skill.slug, skill.id.split('/').at(-1)]
                .filter((name): name is string => Boolean(name))
                .map((name) => name.toLowerCase())
              const installed = userSkills.some((item) => expectedNames.includes(item.name.toLowerCase()))
              return (
                <div key={skill.id} className="settings-subcard">
                  <Flex justify="space-between" align="flex-start" gap="sm">
                    <Box style={{ minWidth: 0, flex: 1 }}>
                      <Text fw={620} size="sm" lineClamp={1}>
                        {skill.name}
                      </Text>
                      <Text size="xs" c="chatbox-tertiary" lineClamp={2} mt={4}>
                        {skill.description || skill.source}
                      </Text>
                    </Box>
                    <Tooltip label={installed ? t('已安装') : t('安装')} withArrow>
                      <ActionIcon
                        size="md"
                        variant={installed ? 'light' : 'filled'}
                        disabled={installed}
                        loading={installingMarketplaceSkill === (skill.id || skill.skillId)}
                        aria-label={String(installed ? t('已安装') : t('安装'))}
                        className="shrink-0"
                        onClick={() => void installMarketplaceSkill(skill)}
                      >
                        <ScalableIcon icon={installed ? IconCheck : IconDownload} size={16} />
                      </ActionIcon>
                    </Tooltip>
                  </Flex>
                  <Flex gap={6} mt="xs" wrap="wrap">
                    <Badge size="xs" variant="light" color="gray">
                      {skill.source}
                    </Badge>
                    {skill.installs > 0 && (
                      <Badge size="xs" variant="light" color="chatbox-brand">
                        {t('{{installs}} 次安装', { installs: skill.installs.toLocaleString() })}
                      </Badge>
                    )}
                  </Flex>
                </div>
              )
            })}
          </SimpleGrid>
        )}
      </section>

      <GitHubInstallModal
        opened={installModalOpen}
        onClose={() => setInstallModalOpen(false)}
        skills={detectedSkills}
        repoOwner={repoInfo.owner}
        repoName={repoInfo.repo}
        onInstallComplete={() => {
          void fetchSkills()
        }}
      />

      <SkillsSpotlight
        installedSkillNames={skills.filter((s) => !s.isBuiltin).map((s) => s.name)}
        onInstallComplete={fetchSkills}
      />
    </>
  )
}
