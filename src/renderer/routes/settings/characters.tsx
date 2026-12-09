import { SettingsActions, SettingsPage, SettingsSection } from '@/components/settings/SettingsPage'
import { useSettingsConfirmation } from '@/components/settings/useSettingsConfirmation'
import { Button, FileButton, Flex, Text, Textarea, TextInput } from '@mantine/core'
import { SystemProviders } from '@shared/defaults'
import { IconChevronDown, IconSelector } from '@tabler/icons-react'
import { createFileRoute } from '@tanstack/react-router'
import { forwardRef, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AdaptiveSelect } from '@/components/AdaptiveSelect'
import { ScalableIcon } from '@/components/common/ScalableIcon'
import ModelSelector from '@/components/ModelSelector'
import { useAndroidDirtyGuard } from '@/components/yachiyo/android-dirty-guard'
import {
  type CharacterProfile,
  DEFAULT_CHARACTER,
  deleteCharacterProfile,
  listCharacterProfiles,
  saveCharacterProfile,
} from '@/mobile/character-profiles'
import { listLive2DModels, type Live2DModelDescriptor } from '@/mobile/live2d-models'
import { useSettingsStore } from '@/stores/settingsStore'
import { add as addToast } from '@/stores/toastActions'

const MAX_AVATAR_INPUT_BYTES = 5 * 1024 * 1024 // 5MB input cap matching toast copy
const MAX_AVATAR_FALLBACK_BYTES = 1024 * 1024 // 1MB fallback cap when canvas downscaling is unavailable
const MAX_AVATAR_DIMENSION = 256
const NO_LIVE2D_MODEL_VALUE = '__none__'

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = (event) => {
      if (typeof event.target?.result === 'string') resolve(event.target.result)
      else reject(new Error('avatar_read_failed'))
    }
    reader.onerror = () => reject(reader.error || new Error('avatar_read_failed'))
    reader.readAsDataURL(file)
  })
}

async function encodeAvatarDataUrl(file: File): Promise<string | null> {
  const rawDataUrl = await readFileAsDataUrl(file)
  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    return file.size <= MAX_AVATAR_FALLBACK_BYTES ? rawDataUrl : null
  }
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image()
      img.onload = () => resolve(img)
      img.onerror = () => reject(new Error('avatar_decode_failed'))
      img.src = rawDataUrl
    })
    const { naturalWidth: width, naturalHeight: height } = image
    if (!width || !height) {
      return file.size <= MAX_AVATAR_FALLBACK_BYTES ? rawDataUrl : null
    }
    const scale = Math.min(1, MAX_AVATAR_DIMENSION / Math.max(width, height))
    const targetWidth = Math.max(1, Math.round(width * scale))
    const targetHeight = Math.max(1, Math.round(height * scale))
    const canvas = document.createElement('canvas')
    canvas.width = targetWidth
    canvas.height = targetHeight
    const ctx = canvas.getContext('2d')
    if (!ctx) {
      return file.size <= MAX_AVATAR_FALLBACK_BYTES ? rawDataUrl : null
    }
    ctx.drawImage(image, 0, 0, targetWidth, targetHeight)
    const preferredMime = file.type === 'image/png' ? 'image/png' : 'image/jpeg'
    const encoded = preferredMime === 'image/png' ? canvas.toDataURL('image/png') : canvas.toDataURL('image/jpeg', 0.86)
    if (encoded.length <= MAX_AVATAR_FALLBACK_BYTES) return encoded
    return canvas.toDataURL('image/jpeg', 0.78)
  } catch {
    return file.size <= MAX_AVATAR_FALLBACK_BYTES ? rawDataUrl : null
  }
}

export const Route = createFileRoute('/settings/characters')({ component: CharactersSettings })

const CharacterModelButton = forwardRef<
  HTMLButtonElement,
  { provider?: string; model?: string; autoText: string; onClick?: () => void }
>(({ provider, model, autoText, onClick }, ref) => {
  const customProviders = useSettingsStore((state) => state.customProviders)
  const providers = useSettingsStore((state) => state.providers)
  const isAuto = !model
  const label = useMemo(() => {
    if (!model) return autoText
    if (!provider) return model
    const providerInfo = [...SystemProviders(), ...(customProviders || [])].find((p) => p.id === provider)
    const modelList = providers?.[provider]?.models || providerInfo?.defaultSettings?.models || []
    const modelName = modelList.find((m) => m.modelId === model)?.nickname || model
    return `${providerInfo?.name || provider} / ${modelName}`
  }, [autoText, customProviders, model, provider, providers])

  return (
    <Flex
      ref={ref}
      component="button"
      type="button"
      align="center"
      className="settings-model-choice"
      data-auto={isAuto || undefined}
      onClick={onClick}
    >
      <Text span flex={1} fw={isAuto ? 400 : 550} className="text-left">
        {label}
      </Text>
      <ScalableIcon icon={IconSelector} size={18} className="text-inherit" />
    </Flex>
  )
})

function CharactersSettings() {
  const { t } = useTranslation()
  const { confirm, confirmation } = useSettingsConfirmation()
  const avatarResetRef = useRef<() => void>(null)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  const [profiles, setProfiles] = useState(() => {
    const list = listCharacterProfiles()
    return list.length > 0 ? list : [DEFAULT_CHARACTER]
  })
  const [editing, setEditing] = useState<CharacterProfile>(() => profiles[0] ?? DEFAULT_CHARACTER)
  const [previousId, setPreviousId] = useState<string>(() => (profiles[0] ?? DEFAULT_CHARACTER).id)
  const [isDraft, setIsDraft] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [saved, setSaved] = useState(false)
  const [live2dModels, setLive2dModels] = useState<Live2DModelDescriptor[]>([])

  useAndroidDirtyGuard('settings:characters', {
    isDirty: () => dirty,
    message: String(t('Discard Changes?')),
    confirmLeave: () => confirm(String(t('Discard Changes?'))),
  })

  useEffect(() => {
    let active = true
    void listLive2DModels()
      .then((models) => {
        if (active) setLive2dModels(models)
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [])

  const isBuiltIn = editing.id === DEFAULT_CHARACTER.id

  const live2dSelectData = useMemo(() => {
    const items = [{ value: NO_LIVE2D_MODEL_VALUE, label: String(t('None')) }]
    const seen = new Set<string>([NO_LIVE2D_MODEL_VALUE])
    for (const model of live2dModels) {
      if (seen.has(model.id)) continue
      seen.add(model.id)
      items.push({ value: model.id, label: model.name })
    }
    if (editing.live2dModelId && !seen.has(editing.live2dModelId)) {
      items.push({ value: editing.live2dModelId, label: editing.live2dModelId })
    }
    return items
  }, [editing.live2dModelId, live2dModels, t])

  const update = (patch: Partial<CharacterProfile>) => {
    setSaved(false)
    setDirty(true)
    setEditing((current) => ({ ...current, ...patch }))
  }

  const selectProfile = async (profile: CharacterProfile) => {
    if (profile.id === editing.id && !isDraft) return
    if (dirty && !(await confirm(String(t('Discard Changes?'))))) return
    setEditing(profile)
    setPreviousId(profile.id)
    setIsDraft(false)
    setDirty(false)
    setSaved(false)
  }

  const save = () => {
    const trimmedName = editing.name.trim()
    if (!trimmedName) return
    // Built-in DEFAULT_CHARACTER cannot be overwritten in storage; clone it as a new custom character on save.
    const toSave: CharacterProfile = isBuiltIn
      ? { ...editing, id: `character-${Date.now()}`, name: trimmedName }
      : { ...editing, name: trimmedName }
    saveCharacterProfile(toSave)
    const nextProfiles = listCharacterProfiles()
    setProfiles(nextProfiles.length > 0 ? nextProfiles : [DEFAULT_CHARACTER])
    setEditing(toSave)
    setPreviousId(toSave.id)
    setIsDraft(false)
    setDirty(false)
    setSaved(true)
  }

  const create = async () => {
    if (dirty && !(await confirm(String(t('Discard Changes?'))))) return
    setPreviousId(editing.id)
    setSaved(false)
    setIsDraft(true)
    setDirty(true)
    setEditing({
      id: `character-${Date.now()}`,
      name: String(t('新角色')),
      avatar: '/live2d/yachiyo/avatar.png',
      prompt: '',
      live2dModelId: '',
      defaultTtsProvider: 'bing',
      defaultTtsModel: 'edge-read-aloud',
    })
  }

  const cancelDraft = () => {
    const fallback = profiles.find((profile) => profile.id === previousId) ?? profiles[0] ?? DEFAULT_CHARACTER
    setEditing(fallback)
    setIsDraft(false)
    setDirty(false)
    setSaved(false)
  }

  const discardChanges = () => {
    const original = profiles.find((profile) => profile.id === editing.id) ?? profiles[0] ?? DEFAULT_CHARACTER
    setEditing(original)
    setDirty(false)
    setSaved(false)
  }

  const remove = async () => {
    if (isBuiltIn || isDraft) return
    if (!(await confirm(String(t('Confirm Delete?'))))) return
    if (!deleteCharacterProfile(editing.id)) return
    const nextProfiles = listCharacterProfiles()
    const safeProfiles = nextProfiles.length > 0 ? nextProfiles : [DEFAULT_CHARACTER]
    setProfiles(safeProfiles)
    setEditing(safeProfiles[0] ?? DEFAULT_CHARACTER)
    setPreviousId((safeProfiles[0] ?? DEFAULT_CHARACTER).id)
    setIsDraft(false)
    setDirty(false)
    setSaved(false)
  }

  const handleAvatarUpload = async (file: File | null) => {
    avatarResetRef.current?.()
    if (!file) return
    if (file.size > MAX_AVATAR_INPUT_BYTES) {
      addToast(t('Support jpg or png file smaller than 5MB'))
      return
    }
    try {
      const dataUrl = await encodeAvatarDataUrl(file)
      if (!mountedRef.current) return
      if (!dataUrl) {
        addToast(t('Support jpg or png file smaller than 5MB'))
        return
      }
      update({ avatar: dataUrl })
    } catch {
      if (mountedRef.current) {
        addToast(t('Support jpg or png file smaller than 5MB'))
      }
    }
  }

  return (
    <SettingsPage
      title={t('角色设定')}
      description={t('人格、头像、Live2D 与默认模型')}
      actions={
        <Button variant="light" onClick={() => void create()}>
          {t('新建角色')}
        </Button>
      }
    >
      <div className="yachiyo-character-cards">
        {profiles.map((profile) => (
          <button
            key={profile.id}
            type="button"
            data-selected={!isDraft && profile.id === editing.id}
            aria-pressed={!isDraft && profile.id === editing.id}
            onClick={() => void selectProfile(profile)}
          >
            <img src={profile.avatar} alt="" />
            <span>
              <strong>{profile.name}</strong>
              <small>{profile.defaultLlmModel || t('跟随对话模型')}</small>
            </span>
          </button>
        ))}
      </div>
      <SettingsSection title={t('角色资料')}>
        <TextInput label={t('名称')} value={editing.name} onChange={(e) => update({ name: e.currentTarget.value })} />
        <div className="settings-avatar-row">
          <div className="settings-avatar-identity">
            <img
              src={editing.avatar || DEFAULT_CHARACTER.avatar}
              alt=""
              style={{
                width: 52,
                height: 52,
                borderRadius: 'var(--yachiyo-r-control)',
                objectFit: 'cover',
                flexShrink: 0,
                border: '1px solid var(--settings-line)',
              }}
            />
            <div className="settings-avatar-copy">
              <Text size="sm" fw={580}>
                {editing.name.trim() || t('新角色')}
              </Text>
              <Text size="xs" c="chatbox-tertiary">
                {editing.avatar === DEFAULT_CHARACTER.avatar ? t('默认头像') : t('自定义头像')}
              </Text>
            </div>
          </div>
          <div className="settings-avatar-actions">
            <FileButton
              resetRef={avatarResetRef}
              accept="image/png,image/jpeg,image/webp"
              onChange={(file) => void handleAvatarUpload(file)}
            >
              {(props) => (
                <Button {...props} variant="light" size="xs">
                  {t('Upload Image')}
                </Button>
              )}
            </FileButton>
            {editing.avatar !== DEFAULT_CHARACTER.avatar && (
              <Button
                variant="subtle"
                color="gray"
                size="xs"
                onClick={() => update({ avatar: DEFAULT_CHARACTER.avatar })}
              >
                {t('恢复默认')}
              </Button>
            )}
          </div>
        </div>
        <details className="settings-inline-disclosure">
          <summary>
            <span>{t('头像地址或 data URL')}</span>
            <IconChevronDown size={16} className="settings-inline-disclosure-chevron" aria-hidden="true" />
          </summary>
          <div className="settings-inline-disclosure-body">
            {editing.avatar.trim().startsWith('data:image/') ? (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  padding: '8px 12px',
                  borderRadius: 'var(--yachiyo-r-sm, 10px)',
                  border: '1px solid var(--settings-line)',
                }}
              >
                <Text size="xs" c="chatbox-secondary">
                  {t('已使用本地上传图片作为头像')}
                </Text>
                <Button
                  variant="subtle"
                  size="xs"
                  onClick={() => update({ avatar: DEFAULT_CHARACTER.avatar })}
                >
                  {t('改用图片链接')}
                </Button>
              </div>
            ) : (
              <TextInput
                aria-label={String(t('头像地址或 data URL'))}
                value={editing.avatar}
                placeholder="/live2d/yachiyo/avatar.png"
                onChange={(e) => update({ avatar: e.currentTarget.value })}
              />
            )}
          </div>
        </details>
      </SettingsSection>
      <SettingsSection title={t('角色提示词')}>
        <Textarea
          aria-label={String(t('角色提示词'))}
          placeholder={String(t('人格与行为原则'))}
          minRows={5}
          maxRows={14}
          autosize
          value={editing.prompt}
          onChange={(e) => update({ prompt: e.currentTarget.value })}
        />
      </SettingsSection>
      <SettingsSection title={t('模型与声音')}>
        <AdaptiveSelect
          label={t('Live2D 模型')}
          value={editing.live2dModelId || NO_LIVE2D_MODEL_VALUE}
          data={live2dSelectData}
          onChange={(value) => update({ live2dModelId: !value || value === NO_LIVE2D_MODEL_VALUE ? '' : value })}
        />
        <div>
          <Text size="sm" fw={580} mb={6}>
            {t('默认 LLM 模型')}
          </Text>
          <ModelSelector
            position="bottom-start"
            width={320}
            showAuto={true}
            autoText={String(t('跟随对话模型'))}
            selectedProviderId={editing.defaultLlmProvider}
            selectedModelId={editing.defaultLlmModel}
            searchPosition="top"
            onSelect={(provider, model) =>
              update({
                defaultLlmProvider: provider || undefined,
                defaultLlmModel: model || undefined,
              })
            }
          >
            <CharacterModelButton
              provider={editing.defaultLlmProvider}
              model={editing.defaultLlmModel}
              autoText={String(t('跟随对话模型'))}
            />
          </ModelSelector>
        </div>
        <div className="settings-field-grid">
          <AdaptiveSelect
            label={t('默认 TTS')}
            value={editing.defaultTtsProvider}
            allowDeselect={false}
            data={[
              { value: 'bing', label: String(t('Bing 免费语音')) },
              { value: 'android-system', label: String(t('Android 系统 TTS')) },
              { value: 'openai-compatible', label: String(t('OpenAI 兼容 TTS')) },
              { value: 'aliyun', label: String(t('阿里云 / DashScope')) },
              { value: 'volcengine', label: String(t('火山引擎 / Ark')) },
              { value: 'gpt-sovits', label: 'GPT-SoVITS' },
              { value: 'custom', label: String(t('自定义 HTTP API')) },
            ]}
            onChange={(value) => value && update({ defaultTtsProvider: value as CharacterProfile['defaultTtsProvider'] })}
          />
          <TextInput
            label={t('默认 TTS 模型/音色')}
            placeholder="edge-read-aloud"
            value={editing.defaultTtsModel}
            onChange={(e) => update({ defaultTtsModel: e.currentTarget.value })}
          />
        </div>
      </SettingsSection>
      {isBuiltIn && dirty && (
        <Text size="xs" c="chatbox-secondary" px={4}>
          {t('内置默认角色不可直接覆盖，保存时将自动另存为新角色。')}
        </Text>
      )}
      <SettingsActions>
        <Button onClick={save} disabled={!editing.name.trim() || (isBuiltIn && !dirty)}>
          {isBuiltIn && dirty ? t('新建副本') : t('保存角色')}
        </Button>
        {isDraft && (
          <Button variant="default" onClick={cancelDraft}>
            {t('取消')}
          </Button>
        )}
        {!isDraft && dirty && (
          <Button variant="default" onClick={discardChanges}>
            {t('Discard Changes')}
          </Button>
        )}
        {!isBuiltIn && !isDraft && (
          <Button variant="subtle" color="chatbox-error" onClick={() => void remove()}>
            {t('删除')}
          </Button>
        )}
        {saved && (
          <Text role="status" c="chatbox-success">
            {t('角色已保存')}
          </Text>
        )}
      </SettingsActions>
      {confirmation}
    </SettingsPage>
  )
}
