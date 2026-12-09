import { Badge, Button, Checkbox, Flex, Stack, Text } from '@mantine/core'
import { IconCheck, IconX } from '@tabler/icons-react'
import { type FC, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import { ScalableIcon } from '@/components/common/ScalableIcon'
import { skillsController } from '@/packages/skills/controller'
import { settingsStore } from '@/stores/settingsStore'

export interface DetectedSkill {
  name: string
  path: string
  description?: string
}

interface GitHubInstallModalProps {
  opened: boolean
  onClose: () => void
  skills: DetectedSkill[]
  repoOwner: string
  repoName: string
  onInstallComplete: () => void
}

type InstallStatus = {
  state: 'idle' | 'loading' | 'success' | 'error'
  error?: string
}

export const GitHubInstallModal: FC<GitHubInstallModalProps> = ({
  opened,
  onClose,
  skills,
  repoOwner,
  repoName,
  onInstallComplete,
}) => {
  const { t } = useTranslation()
  const [selectedPaths, setSelectedPaths] = useState<string[]>([])
  const [installStatuses, setInstallStatuses] = useState<Record<string, InstallStatus>>({})
  const [installing, setInstalling] = useState(false)
  const mountedRef = useRef(true)
  const openedRef = useRef(opened)
  const installRunIdRef = useRef(0)

  openedRef.current = opened

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      installRunIdRef.current += 1
    }
  }, [])

  useEffect(() => {
    if (!opened) {
      installRunIdRef.current += 1
      setSelectedPaths([])
      setInstallStatuses({})
      setInstalling(false)
      return
    }

    setSelectedPaths(skills.map((skill) => skill.path))
    setInstallStatuses(
      skills.reduce<Record<string, InstallStatus>>((acc, skill) => {
        acc[skill.path] = { state: 'idle' }
        return acc
      }, {})
    )
  }, [opened, skills])

  const selectedSkills = useMemo(() => {
    return skills.filter((skill) => selectedPaths.includes(skill.path))
  }, [selectedPaths, skills])

  const handleInstallSelected = async () => {
    if (!selectedSkills.length || installing) return

    const runId = ++installRunIdRef.current
    const isRunActive = () => mountedRef.current && openedRef.current && installRunIdRef.current === runId

    setInstalling(true)
    const installFailedText = String(t('Install failed'))
    let anyFailed = false
    let anyInstalled = false

    for (const skill of selectedSkills) {
      if (!isRunActive()) {
        break
      }

      setInstallStatuses((prev) => ({
        ...prev,
        [skill.path]: { state: 'loading' },
      }))

      try {
        const result = await skillsController.installSkill(repoOwner, repoName, skill.path)

        if (result.success) {
          anyInstalled = true
          settingsStore.setState((state) => {
            if (state.skills.enabledSkillNames.includes(result.skillName)) {
              return state
            }
            return {
              skills: {
                ...state.skills,
                enabledSkillNames: [...state.skills.enabledSkillNames, result.skillName],
              },
            }
          })
        }

        if (!isRunActive()) {
          break
        }

        setInstallStatuses((prev) => ({
          ...prev,
          [skill.path]: result.success
            ? { state: 'success' }
            : { state: 'error', error: result.error ?? installFailedText },
        }))
        if (!result.success) {
          anyFailed = true
        }
      } catch (error) {
        anyFailed = true
        if (!isRunActive()) {
          break
        }
        setInstallStatuses((prev) => ({
          ...prev,
          [skill.path]: {
            state: 'error',
            error: error instanceof Error ? error.message : installFailedText,
          },
        }))
      }
    }

    if (anyInstalled && mountedRef.current) {
      onInstallComplete()
    }

    if (!isRunActive()) {
      return
    }

    setInstalling(false)
    if (!anyInstalled) {
      onInstallComplete()
    }
    if (!anyFailed) {
      onClose()
    }
  }

  return (
    <AdaptiveModal
      opened={opened}
      onClose={() => {
        if (!installing) {
          onClose()
        }
      }}
      closeOnClickOutside={!installing}
      closeOnEscape={!installing}
      title={t('Install Skills from {{owner}}/{{repo}}', { owner: repoOwner, repo: repoName })}
      centered
      size="lg"
      className="settings-surface"
    >
      <Stack gap="sm">
        {skills.map((skill) => {
          const status = installStatuses[skill.path]?.state ?? 'idle'
          const statusError = installStatuses[skill.path]?.error

          return (
            <div key={skill.path} className="settings-subcard">
              <Flex align="flex-start" justify="space-between" gap="sm">
                <Checkbox
                  disabled={installing}
                  checked={selectedPaths.includes(skill.path)}
                  onChange={(event) => {
                    const checked = event.currentTarget.checked
                    setSelectedPaths((prev) =>
                      checked ? [...prev, skill.path] : prev.filter((path) => path !== skill.path)
                    )
                  }}
                  label={
                    <Stack gap={2}>
                      <Text size="sm" fw={600}>
                        {skill.name}
                      </Text>
                      {skill.description && (
                        <Text size="xs" c="chatbox-tertiary">
                          {skill.description}
                        </Text>
                      )}
                    </Stack>
                  }
                />
                {status === 'loading' && <Badge size="xs">{t('Installing')}</Badge>}
                {status === 'success' && (
                  <Badge
                    size="xs"
                    variant="light"
                    color="chatbox-success"
                    leftSection={<ScalableIcon icon={IconCheck} size={12} />}
                  >
                    {t('Installed')}
                  </Badge>
                )}
                {status === 'error' && (
                  <Badge
                    size="xs"
                    color="chatbox-error"
                    leftSection={<ScalableIcon icon={IconX} size={12} />}
                  >
                    {t('Failed')}
                  </Badge>
                )}
              </Flex>
              {statusError && (
                <Text size="xs" mt="xs" c="chatbox-error" style={{ overflowWrap: 'anywhere' }}>
                  {statusError}
                </Text>
              )}
            </div>
          )
        })}

        <AdaptiveModal.Actions>
          <Button variant="default" onClick={onClose} disabled={installing}>
            {t('Cancel')}
          </Button>
          <Button loading={installing} onClick={handleInstallSelected} disabled={!selectedPaths.length || installing}>
            {t('Install Selected')}
          </Button>
        </AdaptiveModal.Actions>
      </Stack>
    </AdaptiveModal>
  )
}

export default GitHubInstallModal
