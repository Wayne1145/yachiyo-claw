import { AdaptiveSelect } from '@/components/AdaptiveSelect'
import { SettingsActions, SettingsPage, SettingsSection } from '@/components/settings/SettingsPage'
import { useSettingsConfirmation } from '@/components/settings/useSettingsConfirmation'
import { useAndroidDirtyGuard } from '@/components/yachiyo/android-dirty-guard'
import { Button, PasswordInput, Text, Textarea, TextInput } from '@mantine/core'
import { IconChevronDown } from '@tabler/icons-react'
import { createFileRoute } from '@tanstack/react-router'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { getSpeechCredentials, saveSpeechCredentials, type SpeechCredentials } from '@/mobile/speech-credentials'
import {
  type ASRProvider,
  getSpeechProviderDefaults,
  getSpeechSettings,
  saveSpeechSettings,
  type SpeechSettings,
  type TTSProvider,
} from '@/mobile/speech-settings'

export const Route = createFileRoute('/settings/speech')({ component: SpeechSettingsPage })

const ASR_PROVIDERS = [
  { value: 'yachiyo-offline', label: 'Yachiyo 内置离线识别（中英）' },
  { value: 'android-system', label: 'Android 系统语音识别' },
  { value: 'openai-compatible', label: 'OpenAI 兼容' },
  { value: 'aliyun', label: '阿里云 / DashScope' },
  { value: 'volcengine', label: '火山引擎 / Ark' },
  { value: 'custom', label: '自定义 HTTP API' },
]

const TTS_PROVIDERS = [
  { value: 'bing', label: 'Bing Edge 免费语音' },
  { value: 'android-system', label: 'Android 系统 TTS' },
  { value: 'openai-compatible', label: 'OpenAI 兼容' },
  { value: 'aliyun', label: '阿里云 / DashScope' },
  { value: 'volcengine', label: '火山引擎 / Ark' },
  { value: 'gpt-sovits', label: 'GPT-SoVITS' },
  { value: 'custom', label: '自定义 HTTP API' },
]

function isValidHeadersJson(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed) return true
  try {
    const parsed = JSON.parse(trimmed)
    return Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed))
  } catch {
    return false
  }
}

function SpeechSettingsPage() {
  const { t } = useTranslation()
  const { confirm, confirmation } = useSettingsConfirmation()
  const [value, setValue] = useState(getSpeechSettings)
  const [credentials, setCredentials] = useState<SpeechCredentials>({
    asrApiKey: '',
    ttsApiKey: '',
    asrHeaders: '',
    ttsHeaders: '',
  })
  const [dirty, setDirty] = useState(false)
  const [asrHeadersOpen, setAsrHeadersOpen] = useState(false)
  const [ttsHeadersOpen, setTtsHeadersOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState('')
  const [credentialsState, setCredentialsState] = useState<'loading' | 'ready' | 'error'>('loading')
  const tRef = useRef(t)
  tRef.current = t
  const legacyHeadersRef = useRef({ asrHeaders: value.asrHeaders, ttsHeaders: value.ttsHeaders })
  legacyHeadersRef.current = { asrHeaders: value.asrHeaders, ttsHeaders: value.ttsHeaders }
  const mountedRef = useRef(true)
  const loadSeqRef = useRef(0)

  useAndroidDirtyGuard('settings:speech', {
    isDirty: () => dirty,
    message: String(t('Discard Changes?')),
    confirmLeave: () => confirm(String(t('Discard Changes?'))),
  })

  const patch = (next: Partial<SpeechSettings>) => {
    setDirty(true)
    setSaved(false)
    setError('')
    setValue((current) => ({ ...current, ...next }))
  }

  const loadCredentials = useCallback(() => {
    const seq = ++loadSeqRef.current
    setCredentialsState('loading')
    setError('')
    void getSpeechCredentials()
      .then((stored) => {
        if (!mountedRef.current || loadSeqRef.current !== seq) return
        // Versions before 0.0.11 stored custom headers in plaintext settings. Keep them visible until
        // the next save, which moves them into the context-bound Keystore envelope.
        const nextAsrHeaders = stored.asrHeaders || legacyHeadersRef.current.asrHeaders
        const nextTtsHeaders = stored.ttsHeaders || legacyHeadersRef.current.ttsHeaders
        setCredentials({
          ...stored,
          asrHeaders: nextAsrHeaders,
          ttsHeaders: nextTtsHeaders,
        })
        setAsrHeadersOpen((current) => current || Boolean(nextAsrHeaders.trim()))
        setTtsHeadersOpen((current) => current || Boolean(nextTtsHeaders.trim()))
        setCredentialsState('ready')
      })
      .catch((cause) => {
        if (!mountedRef.current || loadSeqRef.current !== seq) return
        setCredentialsState('error')
        setError(cause instanceof Error ? cause.message : String(tRef.current('无法读取语音配置')))
      })
  }, [])

  useEffect(() => {
    mountedRef.current = true
    loadCredentials()
    return () => {
      mountedRef.current = false
    }
  }, [loadCredentials])

  const patchCredentials = (next: Partial<SpeechCredentials>) => {
    setDirty(true)
    setSaved(false)
    setError('')
    setCredentials((current) => ({ ...current, ...next }))
  }

  const changeAsrProvider = (provider: ASRProvider) => {
    const defaults = getSpeechProviderDefaults(provider, 'asr')
    patch({ asrProvider: provider, asrBaseUrl: defaults.baseUrl, asrModel: defaults.model })
  }

  const changeTtsProvider = (provider: TTSProvider) => {
    const defaults = getSpeechProviderDefaults(provider, 'tts')
    patch({ ttsProvider: provider, ttsBaseUrl: defaults.baseUrl, ttsModel: defaults.model })
  }

  const remoteAsr = value.asrProvider !== 'yachiyo-offline' && value.asrProvider !== 'android-system'
  const remoteTts = value.ttsProvider !== 'bing' && value.ttsProvider !== 'android-system'
  const asrHeadersInvalid = remoteAsr && !isValidHeadersJson(credentials.asrHeaders)
  const ttsHeadersInvalid = remoteTts && !isValidHeadersJson(credentials.ttsHeaders)

  const save = async () => {
    if (credentialsState !== 'ready' || saving) return
    if (asrHeadersInvalid || ttsHeadersInvalid) {
      if (asrHeadersInvalid) setAsrHeadersOpen(true)
      if (ttsHeadersInvalid) setTtsHeadersOpen(true)
      setError(String(t('附加请求头必须是有效的 JSON 对象')))
      return
    }
    setSaving(true)
    setSaved(false)
    try {
      await saveSpeechCredentials(credentials)
      saveSpeechSettings(value)
      if (!mountedRef.current) return
      setDirty(false)
      setSaved(true)
      setError('')
    } catch (cause) {
      if (!mountedRef.current) return
      setError(cause instanceof Error ? cause.message : String(t('语音设置保存失败')))
    } finally {
      if (mountedRef.current) setSaving(false)
    }
  }

  return (
    <SettingsPage title={t('语音服务')} description={t('识别你的声音，选择角色的音色')}>
      <SettingsSection title={t('语音识别（ASR）')}>
        <AdaptiveSelect
          label={t('ASR 提供商')}
          value={value.asrProvider}
          allowDeselect={false}
          data={ASR_PROVIDERS.map((provider) => ({ ...provider, label: String(t(provider.label)) }))}
          onChange={(provider) => provider && changeAsrProvider(provider as ASRProvider)}
        />
        {value.asrProvider === 'yachiyo-offline' && (
          <Text size="sm" c="chatbox-tertiary">
            {t('模型随应用安装，不依赖 Google 服务，也无需额外下载。')}
          </Text>
        )}
        {remoteAsr && (
          <>
            <TextInput
              label={t('ASR API 地址')}
              value={value.asrBaseUrl}
              placeholder="https://api.openai.com/v1"
              onChange={(event) => patch({ asrBaseUrl: event.currentTarget.value })}
            />
            <PasswordInput
              label={t('ASR API Key')}
              placeholder="sk-..."
              value={credentials.asrApiKey}
              disabled={credentialsState !== 'ready' || saving}
              onChange={(event) => patchCredentials({ asrApiKey: event.currentTarget.value })}
            />
            <div className="settings-field-grid">
              <TextInput
                label={t('ASR 模型')}
                placeholder="whisper-1"
                value={value.asrModel}
                onChange={(event) => patch({ asrModel: event.currentTarget.value })}
              />
              <TextInput
                label={t('识别语言')}
                placeholder="zh-CN"
                value={value.language}
                onChange={(event) => patch({ language: event.currentTarget.value })}
              />
            </div>
            <details
              className="settings-inline-disclosure"
              open={asrHeadersOpen}
              onToggle={(event) => setAsrHeadersOpen(event.currentTarget.open)}
            >
              <summary>
                <span>{t('ASR 附加请求头（JSON，可选）')}</span>
                <IconChevronDown size={16} className="settings-inline-disclosure-chevron" aria-hidden="true" />
              </summary>
              <div className="settings-inline-disclosure-body">
                <Textarea
                  aria-label={String(t('ASR 附加请求头（JSON，可选）'))}
                  placeholder='{"Authorization": "Bearer ..."}'
                  value={credentials.asrHeaders}
                  disabled={credentialsState !== 'ready' || saving}
                  error={asrHeadersInvalid ? String(t('JSON 对象格式无效')) : undefined}
                  autosize
                  minRows={2}
                  maxRows={6}
                  styles={{ input: { fontFamily: 'ui-monospace, Consolas, monospace', fontSize: '0.82rem' } }}
                  onChange={(event) => patchCredentials({ asrHeaders: event.currentTarget.value })}
                />
              </div>
            </details>
          </>
        )}
        {!remoteAsr && (
          <TextInput
            label={t('识别语言')}
            placeholder="zh-CN"
            value={value.language}
            onChange={(event) => patch({ language: event.currentTarget.value })}
          />
        )}
      </SettingsSection>

      <SettingsSection title={t('语音合成（TTS）')}>
        <AdaptiveSelect
          label={t('TTS 提供商')}
          value={value.ttsProvider}
          allowDeselect={false}
          data={TTS_PROVIDERS.map((provider) => ({ ...provider, label: String(t(provider.label)) }))}
          onChange={(provider) => provider && changeTtsProvider(provider as TTSProvider)}
        />
        {remoteTts && (
          <>
            <TextInput
              label={t('TTS API 地址')}
              value={value.ttsBaseUrl}
              placeholder="https://api.openai.com/v1"
              onChange={(event) => patch({ ttsBaseUrl: event.currentTarget.value })}
            />
            <PasswordInput
              label={t('TTS API Key（可选）')}
              placeholder="sk-..."
              value={credentials.ttsApiKey}
              disabled={credentialsState !== 'ready' || saving}
              onChange={(event) => patchCredentials({ ttsApiKey: event.currentTarget.value })}
            />
          </>
        )}
        <div className={remoteTts ? 'settings-field-grid' : undefined}>
          {remoteTts && (
            <TextInput
              label={t('TTS 模型')}
              placeholder="tts-1"
              value={value.ttsModel}
              onChange={(event) => patch({ ttsModel: event.currentTarget.value })}
            />
          )}
          <TextInput
            label={value.ttsProvider === 'gpt-sovits' ? t('参考音频路径') : t('音色')}
            placeholder={
              value.ttsProvider === 'gpt-sovits'
                ? String(t('服务端参考音频路径或文件名'))
                : value.ttsProvider === 'bing'
                  ? 'zh-CN-XiaoxiaoNeural'
                  : 'alloy'
            }
            value={value.voice}
            onChange={(event) => patch({ voice: event.currentTarget.value })}
          />
        </div>
        {remoteTts && (
          <details
            className="settings-inline-disclosure"
            open={ttsHeadersOpen}
            onToggle={(event) => setTtsHeadersOpen(event.currentTarget.open)}
          >
            <summary>
              <span>{t('TTS 附加请求头（JSON，可选）')}</span>
              <IconChevronDown size={16} className="settings-inline-disclosure-chevron" aria-hidden="true" />
            </summary>
            <div className="settings-inline-disclosure-body">
              <Textarea
                aria-label={String(t('TTS 附加请求头（JSON，可选）'))}
                placeholder='{"X-Custom-Header": "value"}'
                value={credentials.ttsHeaders}
                disabled={credentialsState !== 'ready' || saving}
                error={ttsHeadersInvalid ? String(t('JSON 对象格式无效')) : undefined}
                autosize
                minRows={2}
                maxRows={6}
                styles={{ input: { fontFamily: 'ui-monospace, Consolas, monospace', fontSize: '0.82rem' } }}
                onChange={(event) => patchCredentials({ ttsHeaders: event.currentTarget.value })}
              />
            </div>
          </details>
        )}
      </SettingsSection>

      <SettingsActions>
        {credentialsState === 'loading' && (
          <Text role="status" size="sm" c="chatbox-tertiary">
            {t('正在读取语音配置…')}
          </Text>
        )}
        {credentialsState === 'error' && (
          <Button variant="light" onClick={loadCredentials}>
            {t('重试')}
          </Button>
        )}
        <Button loading={saving} disabled={credentialsState !== 'ready'} onClick={() => void save()}>
          {t('保存语音设置')}
        </Button>
        {saved && (
          <Text size="sm" c="chatbox-success" role="status">
            {t('语音设置已保存')}
          </Text>
        )}
        {error && (
          <Text size="sm" c="chatbox-error" role="alert">
            {error}
          </Text>
        )}
      </SettingsActions>
      {confirmation}
    </SettingsPage>
  )
}
