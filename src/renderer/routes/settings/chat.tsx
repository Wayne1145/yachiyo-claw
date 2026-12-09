import { Capacitor } from '@capacitor/core'
import { SettingsPage, SettingsSection } from '@/components/settings/SettingsPage'
import { ActionIcon, Box, Button, FileButton, Flex, Slider, Stack, Switch, Text, Tooltip } from '@mantine/core'
import { chatSessionSettings } from '@shared/defaults'
import { IconInfoCircle } from '@tabler/icons-react'
import { createFileRoute } from '@tanstack/react-router'
import { useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { AssistantAvatar, UserAvatar } from '@/components/common/Avatar'
import MaxContextMessageCountSlider from '@/components/common/MaxContextMessageCountSlider'
import { MessageLayoutSelector } from '@/components/common/MessageLayoutPreview'
import { ScalableIcon } from '@/components/common/ScalableIcon'
import SliderWithInput from '@/components/common/SliderWithInput'
import { handleImageInputAndSave, ImageInStorage } from '@/components/Image'
import storage from '@/storage'
import { StorageKeyGenerator } from '@/storage/StoreStorage'
import { useSettingsStore } from '@/stores/settingsStore'
import { add as addToast } from '@/stores/toastActions'

const MAX_IMAGE_SIZE = 5 * 1024 * 1024 // 5MB

export const Route = createFileRoute('/settings/chat')({
  component: RouteComponent,
})

function RouteComponent() {
  const { t } = useTranslation()
  const { setSettings, ...settings } = useSettingsStore((state) => state)
  const userAvatarResetRef = useRef<() => void>(null)
  const assistantAvatarResetRef = useRef<() => void>(null)
  const backgroundResetRef = useRef<() => void>(null)
  const markdownEnabled = settings.enableMarkdownRendering !== false
  const isNativeMobile = Capacitor.isNativePlatform()

  return (
    <SettingsPage title={t('Chat Settings')} description={t('消息、渲染与上下文')}>
      {/* Default Settings */}
      <SettingsSection title={t('Default Settings for New Conversation')}>
        <Switch
          label={t('Stream output')}
          checked={settings?.stream ?? true}
          onChange={(v) => setSettings({ stream: v.currentTarget.checked })}
        />

        {/* Max Context Message Count */}
        <MaxContextMessageCountSlider
          wrapperProps={{ gap: 'xxs' }}
          labelProps={{ fw: 580 }}
          value={settings?.maxContextMessageCount ?? chatSessionSettings().maxContextMessageCount ?? 20}
          onChange={(v) => setSettings({ maxContextMessageCount: v })}
        />

        {/* Temperature */}
        <Stack gap="xxs">
          <Flex align="center" gap="xs">
            <Text size="sm" fw={580}>
              {t('Temperature')}
            </Text>
            <Tooltip
              label={t(
                'Modify the creativity of AI responses; the higher the value, the more random and intriguing the answers become, while a lower value ensures greater stability and reliability.'
              )}
              withArrow={true}
              maw={320}
              className="!whitespace-normal"
              zIndex={3000}
              events={{ hover: true, focus: true, touch: true }}
            >
              <ActionIcon
                variant="subtle"
                color="gray"
                size={36}
                radius="xl"
                aria-label={String(t('Temperature'))}
              >
                <ScalableIcon icon={IconInfoCircle} size={17} />
              </ActionIcon>
            </Tooltip>
          </Flex>

          <SliderWithInput value={settings?.temperature} onChange={(v) => setSettings({ temperature: v })} max={2} />
        </Stack>

        {/* Top P */}
        <Stack gap="xxs">
          <Flex align="center" gap="xs">
            <Text size="sm" fw={580}>
              {t('Top P')}
            </Text>
            <Tooltip
              label={t(
                'The topP parameter controls the diversity of AI responses: lower values make the output more focused and predictable, while higher values allow for more varied and creative replies.'
              )}
              withArrow={true}
              maw={320}
              className="!whitespace-normal"
              zIndex={3000}
              events={{ hover: true, focus: true, touch: true }}
            >
              <ActionIcon variant="subtle" color="gray" size={36} radius="xl" aria-label={String(t('Top P'))}>
                <ScalableIcon icon={IconInfoCircle} size={17} />
              </ActionIcon>
            </Tooltip>
          </Flex>

          <SliderWithInput value={settings?.topP} onChange={(v) => setSettings({ topP: v })} max={1} />
        </Stack>

        {/* Background Image */}
        <div className="settings-row-item">
          <div className="settings-avatar-row">
            <div className="settings-avatar-identity">
              {settings.backgroundImageKey ? (
                <Box
                  w={96}
                  h={54}
                  className="overflow-hidden bg-chatbox-tertiary/20 flex-shrink-0"
                  style={{ borderRadius: 'var(--yachiyo-r-sm)' }}
                >
                  <ImageInStorage storageKey={settings.backgroundImageKey} className="object-cover w-full h-full" />
                </Box>
              ) : null}
              <div className="settings-avatar-copy">
                <Text size="sm" fw={580}>
                  {t('Background Image')}
                </Text>
                <Text size="xs" c="chatbox-tertiary">
                  {t('Support jpg or png file smaller than 5MB')}
                </Text>
              </div>
            </div>
            <div className="settings-avatar-actions">
              <FileButton
                resetRef={backgroundResetRef}
                onChange={(file) => {
                  if (file) {
                    if (file.size > MAX_IMAGE_SIZE) {
                      addToast(t('Support jpg or png file smaller than 5MB'))
                      backgroundResetRef.current?.()
                      return
                    }
                    const previousKey = settings.backgroundImageKey
                    const key = StorageKeyGenerator.picture('background-image')
                    handleImageInputAndSave(
                      file,
                      key,
                      () => {
                        setSettings({ backgroundImageKey: key })
                        if (previousKey && previousKey !== key) {
                          void storage.delBlob(previousKey).catch(() => undefined)
                        }
                      },
                      (k, v) => storage.setBlob(k, v)
                    )
                    backgroundResetRef.current?.()
                  }
                }}
                accept="image/png,image/jpeg"
              >
                {(props) => (
                  <Button {...props} variant="light" size="xs">
                    {t('Upload Image')}
                  </Button>
                )}
              </FileButton>
              {!!settings.backgroundImageKey && (
                <Button
                  variant="subtle"
                  color="red"
                  size="xs"
                  onClick={() => {
                    const previousKey = settings.backgroundImageKey
                    setSettings({ backgroundImageKey: undefined })
                    if (previousKey) {
                      void storage.delBlob(previousKey).catch(() => undefined)
                    }
                  }}
                >
                  {t('Remove')}
                </Button>
              )}
            </div>
          </div>
        </div>
      </SettingsSection>

      {/* Message Display */}
      <SettingsSection title={t('Display')}>
        <MessageLayoutSelector
          value={settings.messageLayout ?? 'left'}
          onValueChange={(val) => setSettings({ messageLayout: val })}
        />

        <div className="settings-switch-list">
          <Switch
            label={t('Show Avatar')}
            checked={settings.showAvatar ?? true}
            onChange={() =>
              setSettings((draft) => {
                draft.showAvatar = !(draft.showAvatar ?? true)
              })
            }
          />

          <Switch
            label={t('show message word count')}
            checked={settings.showWordCount}
            onChange={() =>
              setSettings((draft) => {
                draft.showWordCount = !draft.showWordCount
              })
            }
          />

          <Switch
            label={t('show message token usage')}
            checked={settings.showTokenUsed}
            onChange={() =>
              setSettings((draft) => {
                draft.showTokenUsed = !draft.showTokenUsed
              })
            }
          />

          <Switch
            label={t('show model name')}
            checked={settings.showModelName}
            onChange={() =>
              setSettings((draft) => {
                draft.showModelName = !draft.showModelName
              })
            }
          />

          <Switch
            label={t('show message timestamp')}
            checked={settings.showMessageTimestamp}
            onChange={() =>
              setSettings((draft) => {
                draft.showMessageTimestamp = !draft.showMessageTimestamp
              })
            }
          />

          <Switch
            label={t('show first token latency')}
            checked={settings.showFirstTokenLatency}
            onChange={() =>
              setSettings((draft) => {
                draft.showFirstTokenLatency = !draft.showFirstTokenLatency
              })
            }
          />
        </div>
      </SettingsSection>

      {/* Avatars */}
      <SettingsSection title={t('Edit Avatars')} description={t('Support jpg or png file smaller than 5MB')}>
        <div className="settings-row-group">
          <div className="settings-row-item">
            <div className="settings-avatar-row">
              <div className="settings-avatar-identity">
                <UserAvatar size={48} avatarKey={settings.userAvatarKey} />
                <div className="settings-avatar-copy">
                  <Text size="sm" fw={580}>
                    {t('User Avatar')}
                  </Text>
                </div>
              </div>
              <div className="settings-avatar-actions">
                <FileButton
                  resetRef={userAvatarResetRef}
                  onChange={(file) => {
                    if (file) {
                      if (file.size > MAX_IMAGE_SIZE) {
                        addToast(t('Support jpg or png file smaller than 5MB'))
                        userAvatarResetRef.current?.()
                        return
                      }
                      const previousKey = settings.userAvatarKey
                      const key = StorageKeyGenerator.picture('user-avatar')
                      handleImageInputAndSave(
                        file,
                        key,
                        () => {
                          setSettings({ userAvatarKey: key })
                          if (previousKey && previousKey !== key) {
                            void storage.delBlob(previousKey).catch(() => undefined)
                          }
                        },
                        (k, v) => storage.setBlob(k, v)
                      )
                      userAvatarResetRef.current?.()
                    }
                  }}
                  accept="image/png,image/jpeg"
                >
                  {(props) => (
                    <Button {...props} variant="light" size="xs">
                      {t('Upload Image')}
                    </Button>
                  )}
                </FileButton>
                {!!settings.userAvatarKey && (
                  <Button
                    variant="subtle"
                    color="red"
                    size="xs"
                    onClick={() => {
                      const previousKey = settings.userAvatarKey
                      setSettings({ userAvatarKey: undefined })
                      if (previousKey) {
                        void storage.delBlob(previousKey).catch(() => undefined)
                      }
                    }}
                  >
                    {t('Delete')}
                  </Button>
                )}
              </div>
            </div>
          </div>

          <div className="settings-row-item">
            <div className="settings-avatar-row">
              <div className="settings-avatar-identity">
                <AssistantAvatar avatarKey={settings.defaultAssistantAvatarKey} size={48} />
                <div className="settings-avatar-copy">
                  <Text size="sm" fw={580}>
                    {t('Default Assistant Avatar')}
                  </Text>
                </div>
              </div>
              <div className="settings-avatar-actions">
                <FileButton
                  resetRef={assistantAvatarResetRef}
                  onChange={(file) => {
                    if (file) {
                      if (file.size > MAX_IMAGE_SIZE) {
                        addToast(t('Support jpg or png file smaller than 5MB'))
                        assistantAvatarResetRef.current?.()
                        return
                      }
                      const previousKey = settings.defaultAssistantAvatarKey
                      const key = StorageKeyGenerator.picture('default-assistant-avatar')
                      handleImageInputAndSave(
                        file,
                        key,
                        () => {
                          setSettings({ defaultAssistantAvatarKey: key })
                          if (previousKey && previousKey !== key) {
                            void storage.delBlob(previousKey).catch(() => undefined)
                          }
                        },
                        (k, v) => storage.setBlob(k, v)
                      )
                      assistantAvatarResetRef.current?.()
                    }
                  }}
                  accept="image/png,image/jpeg"
                >
                  {(props) => (
                    <Button {...props} variant="light" size="xs">
                      {t('Upload Image')}
                    </Button>
                  )}
                </FileButton>
                {!!settings.defaultAssistantAvatarKey && (
                  <Button
                    variant="subtle"
                    color="red"
                    size="xs"
                    onClick={() => {
                      const previousKey = settings.defaultAssistantAvatarKey
                      setSettings({ defaultAssistantAvatarKey: undefined })
                      if (previousKey) {
                        void storage.delBlob(previousKey).catch(() => undefined)
                      }
                    }}
                  >
                    {t('Delete')}
                  </Button>
                )}
              </div>
            </div>
          </div>
        </div>
      </SettingsSection>

      {/* Rendering & Behavior */}
      <SettingsSection title={t('Function')}>
        <div className="settings-switch-list">
          <Switch
            label={t('Markdown Rendering')}
            checked={markdownEnabled}
            onChange={(event) =>
              setSettings({
                enableMarkdownRendering: event.currentTarget.checked,
              })
            }
          />
          <Switch
            label={t('LaTeX Rendering (Requires Markdown)')}
            checked={markdownEnabled && Boolean(settings.enableLaTeXRendering)}
            disabled={!markdownEnabled}
            onChange={(event) =>
              setSettings({
                enableLaTeXRendering: event.currentTarget.checked,
              })
            }
          />
          <Switch
            label={t('Mermaid Diagrams & Charts Rendering')}
            checked={markdownEnabled && Boolean(settings.enableMermaidRendering)}
            disabled={!markdownEnabled}
            onChange={(event) =>
              setSettings({
                enableMermaidRendering: event.currentTarget.checked,
              })
            }
          />
          <Switch
            label={t('Auto-collapse code blocks')}
            checked={settings.autoCollapseCodeBlock}
            onChange={() =>
              setSettings({
                autoCollapseCodeBlock: !settings.autoCollapseCodeBlock,
              })
            }
          />
          <Switch
            label={t('Auto-Generate Chat Titles')}
            checked={settings.autoGenerateTitle}
            onChange={(event) =>
              setSettings({
                autoGenerateTitle: event.currentTarget.checked,
              })
            }
          />
          {!isNativeMobile && (
            <Switch
              label={t('Spell Check')}
              checked={settings.spellCheck}
              onChange={(event) =>
                setSettings({
                  spellCheck: event.currentTarget.checked,
                })
              }
            />
          )}
          <Switch
            label={t('Inject default metadata')}
            checked={settings.injectDefaultMetadata}
            description={t('e.g., Model Name, Current Date')}
            onChange={(event) =>
              setSettings({
                injectDefaultMetadata: event.currentTarget.checked,
              })
            }
          />
          <Switch
            label={t('Auto-preview artifacts')}
            checked={settings.autoPreviewArtifacts}
            description={t('Automatically render generated artifacts (e.g., HTML with CSS, JS, Tailwind)')}
            onChange={(event) =>
              setSettings({
                autoPreviewArtifacts: event.currentTarget.checked,
              })
            }
          />
          <Switch
            label={t('Paste long text as a file')}
            checked={settings.pasteLongTextAsAFile}
            description={t(
              'Pasting long text will automatically insert it as a file, keeping chats clean and reducing token usage with prompt caching.'
            )}
            onChange={(event) =>
              setSettings({
                pasteLongTextAsAFile: event.currentTarget.checked,
              })
            }
          />
        </div>
      </SettingsSection>

      {/* Context Management */}
      <ContextManagementSection />
    </SettingsPage>
  )
}

function ContextManagementSection() {
  const { t } = useTranslation()
  const { setSettings, ...settings } = useSettingsStore((state) => state)
  const threshold = settings.compactionThreshold ?? 0.6
  const thresholdPercent = Math.round(threshold * 100)
  const autoCompactionEnabled = settings.autoCompaction ?? true

  // Get strategy hint based on threshold value
  const strategyHint = useMemo(() => {
    if (threshold <= 0.5) {
      return t('Cost Priority: Compacts early to save tokens, may lose some context')
    }
    if (threshold >= 0.8) {
      return t('Context Priority: Preserves more context, uses more tokens')
    }
    return t('Balanced: Good balance between cost and context preservation')
  }, [threshold, t])

  return (
    <SettingsSection title={t('Context Management')}>
      <Switch
        label={t('Auto Compaction')}
        description={t('When enabled, conversations will be automatically summarized to manage context window usage.')}
        checked={autoCompactionEnabled}
        onChange={(event) =>
          setSettings({
            autoCompaction: event.currentTarget.checked,
          })
        }
      />

      {/* Compaction Threshold Slider */}
      <Stack gap="xs" style={autoCompactionEnabled ? undefined : { opacity: 0.55 }}>
        <div className="settings-slider-header">
          <Flex align="center" gap="xs">
            <Text size="sm" fw={580}>
              {t('Compaction Threshold')}
            </Text>
            <Tooltip
              label={t(
                'The percentage of context window usage that triggers automatic compaction. Lower values save tokens but may lose context earlier.'
              )}
              withArrow={true}
              maw={320}
              className="!whitespace-normal"
              zIndex={3000}
              events={{ hover: true, focus: true, touch: true }}
            >
              <ActionIcon
                variant="subtle"
                color="gray"
                size={36}
                radius="xl"
                aria-label={String(t('Compaction Threshold'))}
              >
                <ScalableIcon icon={IconInfoCircle} size={17} />
              </ActionIcon>
            </Tooltip>
          </Flex>
          <span className="settings-font-value">{thresholdPercent}%</span>
        </div>

        <Stack gap="xs">
          <Slider
            min={0.4}
            max={0.9}
            step={0.05}
            value={threshold}
            onChange={(v) => setSettings({ compactionThreshold: v })}
            label={(v) => `${Math.round(v * 100)}%`}
            disabled={!autoCompactionEnabled}
          />
          <Flex justify="space-between" px={2}>
            <Text size="xs" c="chatbox-tertiary">
              {t('Cost')}
            </Text>
            <Text size="xs" c="chatbox-tertiary">
              {t('Context')}
            </Text>
          </Flex>
        </Stack>

        <Text c="chatbox-tertiary" size="xs">
          {strategyHint}
        </Text>
      </Stack>
    </SettingsSection>
  )
}
