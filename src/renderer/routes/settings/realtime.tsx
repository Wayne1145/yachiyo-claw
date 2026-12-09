import { Capacitor } from '@capacitor/core'
import { Button, PasswordInput, Switch, Text, TextInput } from '@mantine/core'
import { createFileRoute } from '@tanstack/react-router'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AdaptiveSelect } from '@/components/AdaptiveSelect'
import { SettingsActions, SettingsPage, SettingsSection } from '@/components/settings/SettingsPage'
import { useSettingsConfirmation } from '@/components/settings/useSettingsConfirmation'
import { useAndroidDirtyGuard } from '@/components/yachiyo/android-dirty-guard'
import { realtimeEndpoint } from '@/mobile/realtime-protocol'
import {
  getRealtimeApiKey,
  getRealtimeSettings,
  REALTIME_DEFAULTS,
  type RealtimeProtocol,
  saveRealtimeApiKey,
  saveRealtimeSettings,
} from '@/mobile/realtime-settings'

export const Route = createFileRoute('/settings/realtime')({ component: RealtimeSettingsPage })

function RealtimeSettingsPage() {
  const { t } = useTranslation()
  const { confirm, confirmation } = useSettingsConfirmation()
  const [value, setValue] = useState(getRealtimeSettings)
  const [key, setKey] = useState('')
  const [dirty, setDirty] = useState(false)
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [saving, setSaving] = useState(false)
  const [feedback, setFeedback] = useState<{ text: string; tone: 'success' | 'error' } | null>(null)
  const isAndroidNative = Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android'

  useAndroidDirtyGuard('settings:realtime', {
    isDirty: () => dirty,
    message: String(t('Discard Changes?')),
    confirmLeave: () => confirm(String(t('Discard Changes?'))),
  })

  const tRef = useRef(t)
  tRef.current = t
  const mountedRef = useRef(true)
  const loadSeqRef = useRef(0)

  const loadApiKey = useCallback(() => {
    const seq = ++loadSeqRef.current
    setLoadState('loading')
    setFeedback(null)
    void getRealtimeApiKey()
      .then((stored) => {
        if (!mountedRef.current || loadSeqRef.current !== seq) return
        setKey(stored)
        setLoadState('ready')
      })
      .catch(() => {
        if (!mountedRef.current || loadSeqRef.current !== seq) return
        setLoadState('error')
        setFeedback({ text: String(tRef.current('无法读取实时通话配置')), tone: 'error' })
      })
  }, [])

  useEffect(() => {
    mountedRef.current = true
    loadApiKey()
    return () => {
      mountedRef.current = false
      loadSeqRef.current += 1
    }
  }, [loadApiKey])

  const patchValue = (updater: (current: typeof value) => typeof value) => {
    setDirty(true)
    setFeedback(null)
    setValue(updater)
  }

  const protocolDefaults = REALTIME_DEFAULTS[value.protocol]
  const hasCustomProtocolFields =
    value.endpoint.trim() !== protocolDefaults.endpoint ||
    value.model.trim() !== protocolDefaults.model ||
    value.voice.trim() !== protocolDefaults.voice

  const handleProtocolChange = (protocol: string | null) => {
    if (!protocol || protocol === value.protocol) return
    const nextProtocol = protocol as RealtimeProtocol
    const applyProtocol = () => {
      patchValue((current) => ({
        ...REALTIME_DEFAULTS[nextProtocol],
        video: current.video,
        vadThreshold: current.vadThreshold,
      }))
    }
    if (!hasCustomProtocolFields) {
      applyProtocol()
      return
    }
    void (async () => {
      const approved = await confirm(
        String(t('切换协议将用新协议的默认地址、模型和音色覆盖当前自定义配置，是否继续？'))
      )
      if (approved && mountedRef.current) {
        applyProtocol()
      }
    })()
  }

  return (
    <SettingsPage
      title={t('实时语音 / 视频通话')}
      description={t('直接向模型发送音频并接收音频，不经过 ASR → 聊天 → TTS。')}
    >
      <SettingsSection title={t('Realtime API')}>
        <AdaptiveSelect
          label={t('协议')}
          value={value.protocol}
          allowDeselect={false}
          data={[
            { value: 'openai', label: 'OpenAI Realtime (GA)' },
            { value: 'dashscope', label: 'DashScope / Qwen Omni Realtime' },
          ]}
          onChange={handleProtocolChange}
        />
        <TextInput
          label={t('WebSocket 地址')}
          placeholder={protocolDefaults.endpoint}
          value={value.endpoint}
          onChange={(e) => {
            const endpoint = e.currentTarget.value
            patchValue((current) => ({ ...current, endpoint }))
          }}
        />
        <PasswordInput
          label={t('API Key')}
          placeholder="sk-..."
          value={key}
          disabled={loadState !== 'ready' || saving}
          onChange={(e) => {
            setDirty(true)
            setFeedback(null)
            setKey(e.currentTarget.value)
          }}
        />
      </SettingsSection>

      <SettingsSection title={t('实时通话')}>
        <div className="settings-field-grid">
          <TextInput
            label={t('模型 ID')}
            placeholder={protocolDefaults.model}
            value={value.model}
            onChange={(e) => {
              const model = e.currentTarget.value
              patchValue((current) => ({ ...current, model }))
            }}
          />
          <TextInput
            label={t('音色')}
            placeholder={protocolDefaults.voice}
            value={value.voice}
            onChange={(e) => {
              const voice = e.currentTarget.value
              patchValue((current) => ({ ...current, voice }))
            }}
          />
        </div>
        <Switch
          label={t('允许通话期间发送摄像头画面')}
          description={t('还需在交互页开启摄像头并确认发送。每秒最多一帧；关闭或离开页面即停止。')}
          checked={value.video}
          onChange={(e) => {
            const video = e.currentTarget.checked
            patchValue((current) => ({ ...current, video }))
          }}
        />
        <Text size="xs" c="chatbox-tertiary">
          {t(
            isAndroidNative
              ? '模型名可按上游实际 ID 修改。模板不是可用性保证；需上游同时支持该协议、音频与图像。Android 使用 Keystore 加密密钥。'
              : '模型名可按上游实际 ID 修改。模板不是可用性保证；需上游同时支持该协议、音频与图像。'
          )}
        </Text>
      </SettingsSection>

      <SettingsActions>
        {loadState === 'error' && (
          <Button variant="light" onClick={loadApiKey}>
            {t('重试')}
          </Button>
        )}
        <Button
          disabled={loadState !== 'ready' || saving}
          loading={saving}
          onClick={async () => {
            if (loadState !== 'ready' || saving) return
            setSaving(true)
            setFeedback(null)
            try {
              realtimeEndpoint(value)
              await saveRealtimeApiKey(key.trim())
              saveRealtimeSettings(value)
              if (!mountedRef.current) return
              setDirty(false)
              setFeedback({ text: String(t('已保存')), tone: 'success' })
            } catch {
              if (!mountedRef.current) return
              setFeedback({ text: String(t('请检查 WSS 地址、模型 ID 和密钥配置')), tone: 'error' })
            } finally {
              if (mountedRef.current) setSaving(false)
            }
          }}
        >
          {t('保存')}
        </Button>
        {feedback && (
          <Text
            size="sm"
            c={feedback.tone === 'error' ? 'chatbox-error' : 'chatbox-success'}
            role={feedback.tone === 'error' ? 'alert' : 'status'}
          >
            {feedback.text}
          </Text>
        )}
      </SettingsActions>
      {confirmation}
    </SettingsPage>
  )
}
