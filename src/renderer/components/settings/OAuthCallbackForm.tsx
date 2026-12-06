import { AppLauncher } from '@capacitor/app-launcher'
import { Capacitor } from '@capacitor/core'
import { Box, Button, Group, Stack, Text, Textarea, TextInput } from '@mantine/core'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import platform from '@/platform'
import { chatGptAccountNative } from '@/platform/native/yachiyo_chatgpt_account'

export function OAuthCallbackForm({
  authorizationUrl,
  busy,
  submitting,
  regenerating = false,
  canceling = false,
  acceptsClaudeCode = false,
  hint,
  hintTone = 'info',
  placeholder,
  submitLabel,
  submitDisabled = false,
  onSubmit,
  onCancel,
  onRegenerate,
}: {
  authorizationUrl: string
  busy: boolean
  submitting?: boolean
  regenerating?: boolean
  canceling?: boolean
  acceptsClaudeCode?: boolean
  hint?: string
  hintTone?: 'info' | 'warning'
  placeholder?: string
  submitLabel?: string
  submitDisabled?: boolean
  onSubmit: (callbackUrl: string) => Promise<void>
  onCancel: () => void
  onRegenerate?: () => void
}) {
  const { t } = useTranslation()
  const [callback, setCallback] = useState('')
  const [feedback, setFeedback] = useState('')
  const isSubmitting = submitting ?? (busy && !regenerating && !canceling)
  const isBusy = busy || isSubmitting || regenerating || canceling

  async function openBrowser() {
    try {
      if (new URL(authorizationUrl).protocol !== 'https:') throw new Error('invalid_authorization_url')
      if (Capacitor.getPlatform() === 'android') {
        const result = await AppLauncher.openUrl({ url: authorizationUrl })
        if (!result.completed) throw new Error('browser_unavailable')
      } else {
        await platform.openLink(authorizationUrl)
      }
    } catch {
      setFeedback('无法打开浏览器，请复制链接后打开')
    }
  }

  async function copyLink() {
    try {
      if (Capacitor.getPlatform() === 'android') {
        await chatGptAccountNative.copyAuthorizationLink({ url: authorizationUrl })
      } else {
        await navigator.clipboard.writeText(authorizationUrl)
      }
      setFeedback('已复制登录链接')
    } catch {
      setFeedback('请长按登录链接手动复制')
    }
  }

  function submitCallback() {
    if (isBusy || submitDisabled || !callback.trim()) return
    void onSubmit(callback.trim())
      .then(() => setCallback(''))
      .catch(() => undefined)
  }

  const hintStyle =
    hintTone === 'warning'
      ? {
          padding: '10px 12px',
          borderRadius: 'var(--yachiyo-r-control, 14px)',
          border: '1px solid rgba(232, 134, 28, 0.34)',
          background: 'rgba(232, 134, 28, 0.09)',
          overflowWrap: 'anywhere' as const,
        }
      : {
          padding: '10px 12px',
          borderRadius: 'var(--yachiyo-r-control, 14px)',
          border: '1px solid var(--settings-line)',
          background: 'var(--settings-field)',
          overflowWrap: 'anywhere' as const,
        }

  return (
    <Stack gap="sm" className="settings-oauth-exchange">
      <TextInput
        label={t('1. 打开登录链接')}
        value={authorizationUrl}
        readOnly
        classNames={{ input: 'settings-oauth-url' }}
        onFocus={(event) => event.currentTarget.select()}
      />
      <Group gap="xs" wrap="wrap">
        <Button type="button" variant="light" disabled={isBusy} onClick={() => void copyLink()}>
          {t('复制登录链接')}
        </Button>
        <Button type="button" variant="light" disabled={isBusy} onClick={() => void openBrowser()}>
          {t('在系统浏览器打开')}
        </Button>
        {onRegenerate && (
          <Button
            type="button"
            variant="subtle"
            loading={regenerating}
            disabled={isBusy && !regenerating}
            onClick={onRegenerate}
          >
            {t('重新生成链接')}
          </Button>
        )}
      </Group>
      <Box style={hintStyle}>
        <Text size="sm" c={hintTone === 'warning' ? 'orange' : 'dimmed'}>
          {hint ??
            t(
              acceptsClaudeCode
                ? '可以在另一台设备登录。授权完成后，复制页面给出的完整授权码，或复制地址栏中的完整回调地址。'
                : '可以在另一台设备登录。若浏览器停在 localhost，请复制地址栏中的完整地址，回到这里粘贴。'
            )}
        </Text>
      </Box>
      <Textarea
        label={t(acceptsClaudeCode ? '2. 粘贴回调地址或授权码' : '2. 粘贴回调地址')}
        placeholder={placeholder ?? (acceptsClaudeCode ? String(t('完整地址或授权码')) : 'http://localhost/…')}
        classNames={{ input: 'settings-oauth-url' }}
        autosize
        minRows={2}
        maxRows={4}
        autoCapitalize="none"
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        value={callback}
        onChange={(event) => {
          setCallback(event.currentTarget.value)
          if (feedback) setFeedback('')
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault()
            submitCallback()
          }
        }}
        maxLength={16_384}
        disabled={isBusy}
      />
      <Group gap="xs" wrap="wrap">
        <Button
          type="button"
          loading={isSubmitting}
          disabled={(isBusy && !isSubmitting) || submitDisabled || !callback.trim()}
          onClick={submitCallback}
        >
          {submitLabel ?? t('完成登录')}
        </Button>
        {callback && (
          <Button
            type="button"
            variant="subtle"
            disabled={isBusy}
            onClick={() => {
              setCallback('')
              if (feedback) setFeedback('')
            }}
          >
            {t('清空')}
          </Button>
        )}
        <Button
          type="button"
          variant="subtle"
          loading={canceling}
          disabled={isBusy && !canceling}
          onClick={onCancel}
        >
          {t('取消')}
        </Button>
      </Group>
      {feedback && (
        <Text size="sm" c="dimmed" role="status" aria-live="polite">
          {t(feedback)}
        </Text>
      )}
    </Stack>
  )
}
