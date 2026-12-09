import { Alert, Badge, Button, Group, Loader, Stack, Text, TextInput } from '@mantine/core'
import { IconCheck, IconSettings } from '@tabler/icons-react'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { getBuildTargetProfile, type BuildTargetId, type ToolchainCapabilitySnapshot } from '@shared/types'
import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import { createCodingProject, inspectCodingToolchain } from '@/mobile/coding-projects'
import { CODING_TEMPLATE_GALLERY, type CodingTemplateCatalogItem } from '@/mobile/coding-templates'
import { formatCodingError, TargetIcon, targetBadgeKind } from './coding-utils'

export interface CreateProjectModalProps {
  opened: boolean
  initialTemplate?: CodingTemplateCatalogItem
  capability: ToolchainCapabilitySnapshot | null
  onCapabilityChange: (capability: ToolchainCapabilitySnapshot) => void
  onClose: () => void
  onOpenSettings: () => void
  onCreated: (projectId: string) => void
}

const PACKAGE_NAME_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/

export function CreateProjectModal({
  opened,
  initialTemplate,
  capability,
  onCapabilityChange,
  onClose,
  onOpenSettings,
  onCreated,
}: CreateProjectModalProps) {
  const { t } = useTranslation()
  const [wizardStep, setWizardStep] = useState<0 | 1>(0)
  const [checkingPreflight, setCheckingPreflight] = useState(false)
  const [targetId, setTargetId] = useState<BuildTargetId>('web-static')
  const [selectedTemplateId, setSelectedTemplateId] = useState<string | undefined>('static-web-v1')
  const [name, setName] = useState('my-web-app')
  const [packageName, setPackageName] = useState('com.example.myapp')
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState('')
  const nameTouchedRef = useRef(false)

  useEffect(() => {
    if (!opened) return
    setWizardStep(0)
    setCheckingPreflight(false)
    setError('')
    nameTouchedRef.current = false
    const template = initialTemplate || CODING_TEMPLATE_GALLERY[0]
    setTargetId(template.targetId)
    setSelectedTemplateId(template.id)
    setName(template.defaultName)
  }, [initialTemplate, opened])

  const selectedProfile = getBuildTargetProfile(targetId)
  const requiresAndroidSdk = targetId.startsWith('android')
  const toolchainReadyForTarget = Boolean(
    capability?.sandboxReady && (!requiresAndroidSdk || capability?.androidToolchainReady)
  )
  // Merge 2 steps into 1 immediate step whenever the selected target's toolchain is already ready.
  const singleStepMode = toolchainReadyForTarget && wizardStep === 0
  const storageLow = Boolean(
    capability && capability.freeBytes > 0 && capability.freeBytes < selectedProfile.minimumFreeBytes
  )
  const minimumFreeGb = Number((selectedProfile.minimumFreeBytes / 1024 ** 3).toFixed(1))
  const availableFreeGb = capability ? Number((capability.freeBytes / 1024 ** 3).toFixed(1)) : 0

  const isFormInvalid = !name.trim() || (requiresAndroidSdk && !PACKAGE_NAME_PATTERN.test(packageName))

  const create = async () => {
    if (isFormInvalid || creating) return
    setCreating(true)
    setError('')
    try {
      const project = await createCodingProject({
        name: name.trim(),
        targetId,
        packageName: packageName.trim(),
        templateId: selectedTemplateId,
      })
      onClose()
      onCreated(project.id)
    } catch (reason) {
      setError(formatCodingError(reason, t))
    } finally {
      setCreating(false)
    }
  }

  const proceedToPreflight = async () => {
    if (isFormInvalid) return
    setWizardStep(1)
    setCheckingPreflight(true)
    setError('')
    try {
      onCapabilityChange(await inspectCodingToolchain())
    } catch (reason) {
      setError(formatCodingError(reason, t))
    } finally {
      setCheckingPreflight(false)
    }
  }

  return (
    <AdaptiveModal
      className="coding-create-modal"
      opened={opened}
      onClose={onClose}
      title={t('新建开发项目')}
      centered
    >
      <Stack gap="md">
        {!singleStepMode && (
          <Group justify="space-between" align="center" gap="xs" className="coding-create-step-banner">
            <Text size="sm" fw={650}>
              {wizardStep === 0 ? t('目标与项目') : t('环境检查与确认')}
            </Text>
            <Badge variant="light" color="chatbox-brand" className="coding-tabular">
              {wizardStep + 1} / 2
            </Badge>
          </Group>
        )}

        {wizardStep === 0 ? (
          <Stack gap="sm">
            <div className="coding-target-picker-grid" role="radiogroup" aria-label={String(t('目标'))}>
              {CODING_TEMPLATE_GALLERY.map((item) => {
                const selected = targetId === item.targetId
                const kind = targetBadgeKind(item.targetId)
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    className="coding-target-option"
                    data-selected={selected ? 'true' : 'false'}
                    onClick={() => {
                      setTargetId(item.targetId)
                      setSelectedTemplateId(item.id)
                      if (!nameTouchedRef.current) {
                        setName(item.defaultName)
                      }
                      setError('')
                    }}
                  >
                    <span className="coding-target-icon coding-target-icon-sm" data-target-kind={kind} aria-hidden="true">
                      <TargetIcon targetId={item.targetId} size={16} />
                    </span>
                    <span className="coding-target-option-copy">
                      <strong>{t(item.titleKey)}</strong>
                      <small>{item.badge}</small>
                    </span>
                    {selected && <IconCheck size={15} className="coding-target-option-check" aria-hidden="true" />}
                  </button>
                )
              })}
            </div>

            <TextInput
              label={t('项目名称')}
              value={name}
              onChange={(event) => {
                nameTouchedRef.current = true
                setName(event.currentTarget.value)
              }}
            />

            {requiresAndroidSdk && (
              <TextInput
                label={t('Android 包名')}
                value={packageName}
                onChange={(event) => setPackageName(event.currentTarget.value)}
                error={!PACKAGE_NAME_PATTERN.test(packageName) ? t('请输入有效包名') : undefined}
              />
            )}

            {storageLow && (
              <Alert color="yellow" role="status" className="coding-inline-alert">
                {t('可用空间不足（需要至少 {{minimum}} GB，当前约 {{available}} GB）。', {
                  minimum: minimumFreeGb,
                  available: availableFreeGb,
                })}
              </Alert>
            )}

            {error && (
              <Alert color="red" role="alert" className="coding-inline-alert">
                {error}
              </Alert>
            )}
          </Stack>
        ) : checkingPreflight ? (
          <Group justify="center" py="xl">
            <Loader size="sm" />
            <Text size="sm">{t('正在检查 ABI、工具链与可用空间')}</Text>
          </Group>
        ) : (
          <Stack gap="sm">
            <Group gap="xs">
              <Badge color={capability?.sandboxReady ? 'green' : 'red'}>
                Linux {t(capability?.sandboxReady ? '就绪' : '未就绪')}
              </Badge>
              {requiresAndroidSdk && (
                <Badge color={capability?.androidToolchainReady ? 'green' : 'red'}>
                  Android SDK {t(capability?.androidToolchainReady ? '就绪' : '未就绪')}
                </Badge>
              )}
            </Group>
            <Alert color={targetId === 'android-kotlin' ? 'yellow' : 'chatbox-brand'}>
              {t('预计额外下载 {{download}}；最低可用空间 {{minimum}} GB，建议 {{recommended}} GB。', {
                download: requiresAndroidSdk
                  ? capability?.androidToolchainReady
                    ? '0 MB'
                    : t('约 2 GB')
                  : capability?.sandboxReady
                    ? '0 MB'
                    : t('约 250 MB'),
                minimum: Math.round(selectedProfile.minimumFreeBytes / 1024 ** 3),
                recommended: Math.round(selectedProfile.recommendedFreeBytes / 1024 ** 3),
              })}
            </Alert>
            {(!capability?.sandboxReady || (requiresAndroidSdk && !capability?.androidToolchainReady)) && (
              <Button
                size="xs"
                variant="light"
                leftSection={<IconSettings size={15} />}
                onClick={() => {
                  onClose()
                  onOpenSettings()
                }}
              >
                {t('配置开发环境')}
              </Button>
            )}
            {storageLow && (
              <Alert color="yellow" role="status" className="coding-inline-alert">
                {t('可用空间不足（需要至少 {{minimum}} GB，当前约 {{available}} GB）。', {
                  minimum: minimumFreeGb,
                  available: availableFreeGb,
                })}
              </Alert>
            )}
            <Text size="sm" c="dimmed">
              {t(
                '将创建 {{target}} 项目“{{name}}”，写入应用私有工作区并启动首次构建。依赖下载和构建命令会单独请求确认。',
                { target: selectedProfile.label, name: name.trim() }
              )}
            </Text>
            {error && (
              <Alert color="red" role="alert">
                {error}
              </Alert>
            )}
          </Stack>
        )}

        <AdaptiveModal.Actions>
          {wizardStep === 0 ? (
            <Button variant="subtle" color="gray" onClick={onClose}>
              {t('取消')}
            </Button>
          ) : (
            <Button
              variant="subtle"
              color="gray"
              disabled={checkingPreflight || creating}
              onClick={() => setWizardStep(0)}
            >
              {t('上一步')}
            </Button>
          )}

          {singleStepMode ? (
            <Button loading={creating} disabled={isFormInvalid || storageLow} onClick={() => void create()}>
              {t('确认创建')}
            </Button>
          ) : wizardStep === 0 ? (
            <Button disabled={isFormInvalid} onClick={() => void proceedToPreflight()}>
              {t('下一步')}
            </Button>
          ) : (
            <Button loading={creating} disabled={checkingPreflight || storageLow} onClick={() => void create()}>
              {t('确认创建')}
            </Button>
          )}
        </AdaptiveModal.Actions>
      </Stack>
    </AdaptiveModal>
  )
}
