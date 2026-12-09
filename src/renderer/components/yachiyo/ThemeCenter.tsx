import { AdaptiveModal } from '@/components/common/AdaptiveModal'
import { SettingsPage } from '@/components/settings/SettingsPage'
import { AppearanceSettings } from '@/components/settings/AppearanceSettings'
import { ActionIcon, Badge, Button, FileButton, Group, Stack, Text, Textarea, TextInput } from '@mantine/core'
import {
  MAX_THEME_MANIFEST_BYTES,
  parseThemeManifestText,
  resolveThemeVariables,
  type ThemeManifest,
} from '@shared/themes/theme'
import {
  IconCheck,
  IconChevronDown,
  IconDownload,
  IconEye,
  IconEyeOff,
  IconLink,
  IconPalette,
  IconTrash,
  IconUpload,
} from '@tabler/icons-react'
import { LayoutGroup, motion, useReducedMotion } from 'framer-motion'
import type { TFunction } from 'i18next'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useThemeStore } from '@/stores/themeStore'
import {
  getLiquidGlassQualitySnapshot,
  type LiquidGlassQualitySnapshot,
  setLiquidGlassQualityPreference,
  subscribeLiquidGlassQuality,
} from '@/themes/liquid-glass-quality'
import { MOON_PAPER_THEME_ID } from '@/themes/moon-paper'
import { consumeRecoveredThemeImport, downloadRemoteTheme } from '@/themes/remote-theme'
import type { LiquidGlassQuality } from '@shared/types/settings'
import { AdaptiveActionCluster, type AdaptiveActionDescriptor } from './AdaptiveActionCluster'
import { useInAndroidAppShell } from './AndroidAppShellContext'
import { LAYOUT_GROUPS, LAYOUT_IDS, resolveMobileTransition, SPRING_SNAPPY, TAP_PRESS_SCALE } from './mobile-motion'

const MODE_LABEL_KEYS: Record<ThemeManifest['mode'], string> = { light: '浅色', dark: '深色', both: '浅色 / 深色' }

const LIQUID_GLASS_QUALITY_OPTIONS: ReadonlyArray<{ value: LiquidGlassQuality; label: string }> = [
  { value: 'auto', label: '自动' },
  { value: 'full', label: '极致折射' },
  { value: 'balanced', label: '均衡流光' },
  { value: 'reduced', label: '省电轻量' },
]

function liquidGlassQualityLabel(quality: LiquidGlassQualitySnapshot['quality'], t: TFunction): string {
  if (quality === 'full') return t('极致折射')
  if (quality === 'reduced') return t('省电轻量')
  return t('均衡流光')
}

function liquidGlassQualitySummary(snapshot: LiquidGlassQualitySnapshot, t: TFunction): string {
  if (snapshot.quality === 'full') {
    return t('已启用曲面边缘折射与立体高光，适合高刷新率旗舰设备。')
  }
  if (snapshot.quality === 'reduced') {
    if (
      snapshot.reason === 'reduced-transparency' ||
      snapshot.reason === 'high-contrast' ||
      snapshot.reason === 'forced-colors'
    ) {
      return t('已遵循系统辅助显示设置，关闭模糊以确保最高文字对比度。')
    }
    if (snapshot.reason === 'power-saver') {
      return t('已检测到系统省电模式，自动切换为省电轻量以延长续航。')
    }
    return t('关闭实时背景模糊，保留简洁层次并降低 GPU 功耗。')
  }
  if (snapshot.reason === 'thermal-throttled') {
    return t('检测到设备温控限制，已自动切换为均衡流光以维持帧率稳定。')
  }
  if (snapshot.preference === 'full' && snapshot.reason === 'missing-svg-displacement') {
    return t('当前 WebView 暂不支持曲面折射，已自动使用均衡流光。')
  }
  return t('仅对悬浮导航与工具栏启用流光磨砂，兼顾通透质感与高帧流畅。')
}

function swatches(theme: ThemeManifest): string[] {
  const scheme = theme.mode === 'dark' ? 'dark' : 'light'
  const variables = resolveThemeVariables(theme, scheme)
  const priority = [
    '--chatbox-tint-brand',
    '--chatbox-background-primary',
    '--chatbox-tint-primary',
    '--chatbox-tint-success',
    '--chatbox-tint-error',
  ]
  const picked = priority.map((key) => variables[key]).filter(Boolean)
  return (picked.length ? picked : Object.values(variables)).slice(0, 6)
}

function themeErrorMessage(cause: unknown, t: TFunction): string {
  if (!(cause instanceof Error)) return t('主题清单无效，请检查文件后重试')
  const message = cause.message
  if (/reserved for a built-in/i.test(message)) return t('该标识属于内置主题')
  if (/exceeds/i.test(message)) return t('主题文件不能超过 {{size}} KB', { size: MAX_THEME_MANIFEST_BYTES / 1024 })
  if (/not valid JSON|JSON-serializable/i.test(message)) return t('主题文件不是有效的 JSON')
  if (/not a valid CSS color|unsafe/i.test(message)) return t('主题包含无效或不安全的颜色值')
  if (/Unknown theme token/i.test(message)) return t('主题包含当前版本不支持的颜色项目')
  if (/schemaVersion/i.test(message)) return t('主题清单版本不受支持')
  if (/dual-mode|light tokens|dark tokens/i.test(message)) return t('主题缺少对应的浅色或深色配色')
  if (/public_https|private_network|Invalid URL/i.test(message)) return t('仅支持不含账号信息的公开 HTTPS 主题地址')
  if (/size_invalid|exceeds|too_large|size_mismatch/i.test(message))
    return t('主题文件不能超过 {{size}} KB', { size: MAX_THEME_MANIFEST_BYTES / 1024 })
  if (/download_http|probe_http/i.test(message)) return t('主题下载失败，请检查地址或网络后重试')
  return t('主题清单无效，请检查名称、标识、版本和配色内容')
}

export function ThemeCenter() {
  const { t } = useTranslation()
  const reducedMotion = useReducedMotion()
  const inAndroidAppShell = useInAndroidAppShell()
  const installed = useThemeStore((state) => state.installed)
  const activeThemeId = useThemeStore((state) => state.activeThemeId)
  const previewingTheme = useThemeStore((state) => state.previewingTheme)
  const install = useThemeStore((state) => state.install)
  const remove = useThemeStore((state) => state.remove)
  const setActive = useThemeStore((state) => state.setActive)
  const preview = useThemeStore((state) => state.preview)
  const clearPreview = useThemeStore((state) => state.clearPreview)
  const [draft, setDraft] = useState('')
  const [remoteUrl, setRemoteUrl] = useState('')
  const [remoteLoading, setRemoteLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [removeTarget, setRemoveTarget] = useState<ThemeManifest | null>(null)
  const [glassQuality, setGlassQuality] = useState<LiquidGlassQualitySnapshot>(() => getLiquidGlassQualitySnapshot())
  const flowGlassActive = activeThemeId !== MOON_PAPER_THEME_ID && !previewingTheme
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearPreview()
    }
  }, [clearPreview])

  useEffect(() => {
    setGlassQuality(getLiquidGlassQualitySnapshot())
    return subscribeLiquidGlassQuality(setGlassQuality)
  }, [])

  useEffect(() => {
    const recovered = consumeRecoveredThemeImport()
    if (!recovered) return
    try {
      const parsed = parseThemeManifestText(recovered)
      setDraft(recovered)
      preview(parsed)
    } catch (recoveryError) {
      setError(themeErrorMessage(recoveryError, t))
    }
  }, [preview, t])

  const installFromText = (text: string) => {
    setError(null)
    try {
      const parsed = parseThemeManifestText(text)
      const theme = install(parsed)
      setActive(theme.id)
      setDraft('')
    } catch (installError) {
      setError(themeErrorMessage(installError, t))
    }
  }

  const previewFromText = (text: string) => {
    setError(null)
    try {
      preview(parseThemeManifestText(text))
    } catch (previewError) {
      clearPreview()
      setError(themeErrorMessage(previewError, t))
    }
  }

  const loadFromFile = async (file: File | null) => {
    if (!file) return
    setError(null)
    if (file.size > MAX_THEME_MANIFEST_BYTES) {
      setError(t('主题文件不能超过 {{size}} KB', { size: MAX_THEME_MANIFEST_BYTES / 1024 }))
      return
    }
    try {
      const text = await file.text()
      if (!mountedRef.current) return
      const parsed = parseThemeManifestText(text)
      setDraft(text)
      preview(parsed)
    } catch (fileError) {
      if (!mountedRef.current) return
      clearPreview()
      setError(themeErrorMessage(fileError, t))
    }
  }

  const loadFromUrl = async () => {
    if (!remoteUrl.trim() || remoteLoading) return
    setError(null)
    setRemoteLoading(true)
    try {
      const text = await downloadRemoteTheme(remoteUrl)
      if (!mountedRef.current) return
      const parsed = parseThemeManifestText(text)
      setDraft(text)
      preview(parsed)
    } catch (downloadError) {
      if (!mountedRef.current) return
      clearPreview()
      setError(themeErrorMessage(downloadError, t))
    } finally {
      if (mountedRef.current) setRemoteLoading(false)
    }
  }

  const handleDraftChange = (value: string) => {
    setDraft(value)
    setError(null)
    if (previewingTheme) clearPreview()
  }

  return (
    <SettingsPage title={t('主题外观')} description={t('配色、明暗模式与文字大小')} className="yachiyo-theme-center">
      <AppearanceSettings />
      {flowGlassActive && (
        <section className="yachiyo-settings-panel yachiyo-glass-quality-panel" aria-label={String(t('液态玻璃渲染'))}>
          <div className="yachiyo-glass-quality-header">
            <Text fw={650} size="sm">
              {t('液态玻璃渲染')}
            </Text>
            <div className="yachiyo-glass-quality-badges">
              <Badge variant="light" color="chatbox-brand" size="sm">
                {t('当前：{{tier}}', { tier: liquidGlassQualityLabel(glassQuality.quality, t) })}
              </Badge>
            </div>
          </div>
          <div
            className="yachiyo-glass-live-stage yachiyo-glass-live-stage-compact"
            data-quality={glassQuality.quality}
            data-hardware={glassQuality.hardwareTier}
            aria-hidden="true"
          >
            <div className="yachiyo-glass-stage-backdrop">
              <span className="yachiyo-glass-stage-line yachiyo-glass-stage-line-short" />
              <span className="yachiyo-glass-stage-line" />
              <span className="yachiyo-glass-stage-bubble" />
            </div>
            <div className="yachiyo-glass-stage-chrome">
              <span className="yachiyo-glass-specimen-pill">
                <span className="yachiyo-glass-specimen-lens" />
                <span className="yachiyo-glass-specimen-glyph">Aa</span>
                <span className="yachiyo-glass-specimen-dots">
                  <i />
                  <i />
                  <i />
                </span>
              </span>
              <span className="yachiyo-glass-specimen-orb">
                <i />
              </span>
            </div>
          </div>
          <LayoutGroup id={LAYOUT_GROUPS.settingsSegments}>
            <div className="yachiyo-glass-quality-options" role="group" aria-label={String(t('渲染档位'))}>
              {LIQUID_GLASS_QUALITY_OPTIONS.map((option) => {
                const pressed = glassQuality.preference === option.value
                return (
                  <button
                    key={option.value}
                    type="button"
                    className="yachiyo-glass-quality-option"
                    data-active={pressed ? 'true' : 'false'}
                    aria-pressed={pressed}
                    onClick={() => setLiquidGlassQualityPreference(option.value)}
                  >
                    {pressed && (
                      <motion.span
                        layoutId={LAYOUT_IDS.settingsSegmentPill}
                        className="yachiyo-glass-quality-pill"
                        aria-hidden="true"
                        transition={resolveMobileTransition(SPRING_SNAPPY, reducedMotion)}
                      />
                    )}
                    <span className="yachiyo-glass-quality-label">{t(option.label)}</span>
                  </button>
                )
              })}
            </div>
          </LayoutGroup>
          <Text size="xs" c="dimmed">
            {liquidGlassQualitySummary(glassQuality, t)}
          </Text>
        </section>
      )}
      {previewingTheme && (
        <div className="yachiyo-theme-preview-notice" role="status">
          <IconEye size={17} />
          <span>{t('正在临时预览“{{name}}”，离开此页会自动恢复。', { name: previewingTheme.name })}</span>
          <Button size="compact-xs" variant="subtle" onClick={clearPreview}>
            {t('结束')}
          </Button>
        </div>
      )}

      <section className="yachiyo-theme-library" aria-label={String(t('已安装主题'))}>
        <Text className="yachiyo-section-label">{t('主题库')}</Text>
        <LayoutGroup id={LAYOUT_GROUPS.themeCenter}>
          <div className="yachiyo-theme-grid">
            {[
              { id: null, name: 'Yachiyo 流光玻璃', material: 'glass' },
              { id: MOON_PAPER_THEME_ID, name: '月白流云', material: 'moon' },
            ].map(({ id, name, material }) => {
              const selected = activeThemeId === id && !previewingTheme
              return (
                <motion.button
                  key={material}
                  type="button"
                  className="yachiyo-theme-card yachiyo-theme-preset"
                  data-material={material}
                  data-active={selected}
                  aria-pressed={selected}
                  aria-label={String(t(name))}
                  whileTap={reducedMotion ? undefined : { scale: TAP_PRESS_SCALE }}
                  transition={resolveMobileTransition(SPRING_SNAPPY, reducedMotion)}
                  onClick={() => setActive(id)}
                >
                  <span
                    className="yachiyo-preset-sample"
                    data-glass-quality={material === 'glass' ? glassQuality.quality : undefined}
                    aria-hidden="true"
                  >
                    {id === MOON_PAPER_THEME_ID ? (
                      <>
                        <span className="yachiyo-preset-moon-card">
                          <span className="yachiyo-preset-moon-seal" />
                          <span className="yachiyo-preset-moon-lines">
                            <i />
                            <i />
                          </span>
                        </span>
                        <span className="yachiyo-preset-moon-nav">
                          <i data-active="true" />
                          <i />
                          <i />
                        </span>
                        <img src="/yachiyo-avatar.png" alt="" />
                      </>
                    ) : (
                      <>
                        <span className="yachiyo-preset-glass-top">
                          <span className="yachiyo-preset-glass-title" />
                          <span className="yachiyo-preset-glass-orb" />
                        </span>
                        <span className="yachiyo-preset-glass-chat">
                          <i />
                          <b />
                        </span>
                        <span className="yachiyo-preset-glass-nav">
                          <span className="yachiyo-preset-glass-lens" />
                          <i data-active="true" />
                          <i />
                          <i />
                          <i />
                        </span>
                      </>
                    )}
                  </span>
                  <span className="yachiyo-preset-caption">
                    <strong>{t(name)}</strong>
                    <small>{t('内置 · 明暗配色自动适配')}</small>
                  </span>
                  {selected && (
                    <motion.span
                      layoutId={LAYOUT_IDS.themeCenterActivePill}
                      className="yachiyo-preset-selected-pill"
                      transition={resolveMobileTransition(SPRING_SNAPPY, reducedMotion)}
                      aria-hidden="true"
                    >
                      <IconCheck size={16} className="yachiyo-preset-selected" aria-hidden="true" />
                    </motion.span>
                  )}
                </motion.button>
              )
            })}

          {installed.map((theme) => {
            const isActive = activeThemeId === theme.id
            const isPreviewing = previewingTheme?.id === theme.id
            const previewLabel = String(isPreviewing ? t('结束预览') : t('预览'))
            const themeActions: AdaptiveActionDescriptor[] = [
              {
                id: 'preview',
                label: previewLabel,
                icon: isPreviewing ? IconEyeOff : IconEye,
                priority: 70,
                collapseStrategy: 'icon-then-overflow',
                renderControl: ({ presentation }) =>
                  presentation === 'labelled' ? (
                    <Button
                      variant="default"
                      leftSection={isPreviewing ? <IconEyeOff size={17} /> : <IconEye size={17} />}
                      onClick={() => (isPreviewing ? clearPreview() : preview(theme))}
                    >
                      {previewLabel}
                    </Button>
                  ) : (
                    <ActionIcon
                      size={44}
                      variant="default"
                      aria-label={`${previewLabel} ${theme.name}`}
                      onClick={() => (isPreviewing ? clearPreview() : preview(theme))}
                    >
                      {isPreviewing ? <IconEyeOff size={18} /> : <IconEye size={18} />}
                    </ActionIcon>
                  ),
                menuAction: {
                  onSelect: () => (isPreviewing ? clearPreview() : preview(theme)),
                },
              },
              ...(!isActive
                ? [
                    {
                      id: 'activate',
                      label: String(t('使用')),
                      icon: IconCheck,
                      priority: 100,
                      collapseStrategy: 'keep' as const,
                      renderControl: () => (
                        <Button leftSection={<IconCheck size={17} />} onClick={() => setActive(theme.id)}>
                          {t('使用')}
                        </Button>
                      ),
                    },
                  ]
                : []),
              {
                id: 'delete',
                label: String(t('删除')),
                icon: IconTrash,
                priority: 10,
                collapseStrategy: 'overflow',
                renderControl: () => (
                  <ActionIcon
                    size={44}
                    color="red"
                    variant="subtle"
                    aria-label={t('删除主题 {{name}}', { name: theme.name })}
                    onClick={() => setRemoveTarget(theme)}
                  >
                    <IconTrash size={17} />
                  </ActionIcon>
                ),
                menuAction: {
                  onSelect: () => setRemoveTarget(theme),
                },
              },
            ]
            return (
              <article
                key={theme.id}
                className="yachiyo-theme-card"
                data-active={isActive ? 'true' : 'false'}
                data-previewing={isPreviewing ? 'true' : 'false'}
              >
                <div className="yachiyo-theme-card-preview">
                  {swatches(theme).map((color, index) => (
                    <span key={`${theme.id}-${index}`} style={{ background: color }} />
                  ))}
                </div>
                <div className="yachiyo-theme-card-heading">
                  <div>
                    <Text fw={650}>{theme.name}</Text>
                    <Text size="xs" c="dimmed">
                      {theme.author?.name ? `${theme.author.name} · ` : ''}v{theme.version} ·{' '}
                      {t(MODE_LABEL_KEYS[theme.mode])}
                    </Text>
                  </div>
                  {isActive && !previewingTheme && (
                    <Badge color="chatbox-brand" leftSection={<IconCheck size={12} />}>
                      {t('使用中')}
                    </Badge>
                  )}
                  {isPreviewing && (
                    <Badge variant="light" leftSection={<IconEye size={12} />}>
                      {t('预览中')}
                    </Badge>
                  )}
                </div>
                {inAndroidAppShell ? (
                  <AdaptiveActionCluster
                    className="yachiyo-theme-card-actions"
                    ariaLabel={`${theme.name} ${String(t('主题操作'))}`}
                    actions={themeActions}
                  />
                ) : (
                  <Group justify="space-between" gap="xs" wrap="nowrap">
                    <Group gap="xs" wrap="nowrap">
                      <Button
                        size="compact-sm"
                        variant="default"
                        onClick={() => (isPreviewing ? clearPreview() : preview(theme))}
                      >
                        {previewLabel}
                      </Button>
                      {!isActive && (
                        <Button size="compact-sm" onClick={() => setActive(theme.id)}>
                          {t('使用')}
                        </Button>
                      )}
                    </Group>
                    <ActionIcon
                      color="red"
                      variant="subtle"
                      aria-label={t('删除主题 {{name}}', { name: theme.name })}
                      onClick={() => setRemoveTarget(theme)}
                    >
                      <IconTrash size={17} />
                    </ActionIcon>
                  </Group>
                )}
              </article>
            )
          })}
          </div>
        </LayoutGroup>
        {installed.length === 0 && (
          <Stack
            align="center"
            gap={6}
            py="lg"
            px="md"
            mt="xs"
            className="yachiyo-settings-panel"
            style={{ textAlign: 'center' }}
          >
            <IconPalette size={24} stroke={1.6} style={{ color: 'var(--chatbox-tint-tertiary)' }} aria-hidden="true" />
            <Text fw={600} size="sm">
              {t('尚未安装第三方主题')}
            </Text>
            <Text c="dimmed" size="xs" style={{ maxWidth: 300, lineHeight: 1.55 }}>
              {t('展开下方「导入主题」即可粘贴 JSON、选择本地文件或从网址导入自定义配色。')}
            </Text>
          </Stack>
        )}
      </section>

      <AdaptiveModal
        opened={Boolean(removeTarget)}
        onClose={() => setRemoveTarget(null)}
        title={t('删除主题')}
        centered
        className="settings-surface"
      >
        <Stack gap="md">
          <Text size="sm">{t('确定删除主题“{{name}}”？此操作无法撤销。', { name: removeTarget?.name ?? '' })}</Text>
          {removeTarget && activeThemeId === removeTarget.id && (
            <Text size="xs" c="dimmed">
              {t('当前正在使用此主题，删除后将恢复内置的 Yachiyo 流光玻璃主题。')}
            </Text>
          )}
          <AdaptiveModal.Actions>
            <Button variant="default" onClick={() => setRemoveTarget(null)}>
              {t('取消')}
            </Button>
            <Button
              color="chatbox-error"
              onClick={() => {
                if (!removeTarget) return
                remove(removeTarget.id)
                setRemoveTarget(null)
              }}
            >
              {t('确认删除')}
            </Button>
          </AdaptiveModal.Actions>
        </Stack>
      </AdaptiveModal>
      <details className="settings-inline-disclosure">
        <summary>
          <span>{t('导入主题')}</span>
          <IconChevronDown size={16} className="settings-inline-disclosure-chevron" aria-hidden="true" />
        </summary>
        <section className="yachiyo-settings-panel yachiyo-theme-import">
          <Stack gap="sm">
            <Text size="xs" c="dimmed">
              {t('支持不超过 64 KB 的 JSON 主题清单，可先预览再安装')}
            </Text>
            <Textarea
              value={draft}
              onChange={(event) => handleDraftChange(event.currentTarget.value)}
              placeholder={String(
                t(
                  '例如 {"schemaVersion":1,"id":"sakura","name":"樱色","version":"1.0.0","mode":"light","tokens":{"tint-brand":"#d87597"}}'
                )
              )}
              aria-label={String(t('主题 JSON'))}
              autosize
              minRows={4}
              maxRows={9}
            />
            <Group gap="xs" align="flex-end" wrap="nowrap" className="yachiyo-theme-remote-row">
              <TextInput
                value={remoteUrl}
                onChange={(event) => setRemoteUrl(event.currentTarget.value)}
                label={t('从网址导入')}
                description={t('Android 下载会显示在统一下载管理中')}
                placeholder="https://example.com/yachiyo-theme.json"
                leftSection={<IconLink size={16} />}
                inputMode="url"
                autoCapitalize="none"
                autoCorrect="off"
                aria-label={String(t('远程主题地址'))}
                className="yachiyo-theme-remote-input"
              />
              <Button
                variant="default"
                leftSection={<IconDownload size={16} />}
                loading={remoteLoading}
                disabled={!remoteUrl.trim()}
                onClick={() => void loadFromUrl()}
              >
                {t('下载并预览')}
              </Button>
            </Group>
            {error && (
              <Text size="xs" c="red" role="alert">
                {error}
              </Text>
            )}
            <div className="yachiyo-theme-import-actions">
              <Button
                variant={previewingTheme ? 'light' : 'default'}
                leftSection={previewingTheme ? <IconEyeOff size={16} /> : <IconEye size={16} />}
                disabled={!draft.trim()}
                onClick={() => (previewingTheme ? clearPreview() : previewFromText(draft))}
              >
                {previewingTheme ? t('结束预览') : t('预览')}
              </Button>
              <Button disabled={!draft.trim()} onClick={() => installFromText(draft)}>
                {t('安装并使用')}
              </Button>
              <FileButton accept="application/json,.json" onChange={(file) => void loadFromFile(file)}>
                {(props) => (
                  <Button variant="default" leftSection={<IconUpload size={16} />} {...props}>
                    {t('选择文件')}
                  </Button>
                )}
              </FileButton>
            </div>
          </Stack>
        </section>
      </details>
    </SettingsPage>
  )
}
