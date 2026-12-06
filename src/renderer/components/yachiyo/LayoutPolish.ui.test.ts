import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const rendererRoot = path.resolve(__dirname, '../..')
const readRenderer = (rel: string) => fs.readFileSync(path.join(rendererRoot, rel), 'utf8')

describe('Round 3 Layout, Typography & Android 11 CSS Contracts', () => {
  it('eliminates global settings.css layout bombs and keeps Android 11 Chromium 83 compatibility', () => {
    const settingsCss = readRenderer('components/settings/settings.css')
    expect(settingsCss).not.toMatch(/\.settings-surface\s+\.mantine-Flex-root\s*\{\s*flex-wrap:\s*wrap;/s)
    expect(settingsCss).not.toContain('var(--flow-env-settings-color')
    expect(settingsCss).not.toMatch(/\.local-model-center\s*\{[^}]*padding:[^;]*!important/s)
    expect(settingsCss).toContain('.yachiyo-settings-detail .settings-page-heading .yachiyo-eyebrow')
    expect(settingsCss).not.toMatch(/:is\(/)
    expect(settingsCss).not.toMatch(/(?:^|[;\s])inset:/m)
  })

  it('keeps owned glass/popover stylesheets free of overlay blurs, bottom corner gaps, and Android 11 selectors', () => {
    const modelSheetCss = readRenderer('components/ModelSelector/mobile-model-selector.css')
    const searchCss = readRenderer('pages/search-dialog.css')
    const codingCss = readRenderer('components/yachiyo/coding-workspace.css')
    const previewCardCss = readRenderer('components/yachiyo/project-preview-card.css')

    // Edge-docked base radius, floating Flow Glass full radius + sheen, and Android 11 color-mix fallbacks
    expect(modelSheetCss).toContain('border-radius: var(--yachiyo-r-shell) var(--yachiyo-r-shell) 0 0;')
    expect(modelSheetCss).toContain('border-radius: var(--flow-r-sheet);')
    expect(modelSheetCss).toContain('background-image: var(--flow-glass-sheen);')
    expect(modelSheetCss).toContain('background: var(--chatbox-background-primary);')
    expect(modelSheetCss).toContain('backdrop-filter: var(--flow-panel-backdrop);')
    expect(modelSheetCss).not.toContain('blur(38px)')
    expect(modelSheetCss).not.toContain('blur(3px)')

    // SearchDialog base + Flow Glass parity without full-screen backdrop blur
    expect(searchCss).toContain('background-image: var(--flow-glass-sheen);')
    expect(searchCss).toContain('backdrop-filter: var(--flow-panel-backdrop);')
    expect(searchCss).not.toContain('blur(5px)')

    // CodingWorkspace valid user-bubble variable and narrow-screen stacking
    expect(codingCss).toContain('var(--chatbox-background-brand-secondary)')
    expect(codingCss).not.toContain('--chatbox-brand-light')
    expect(codingCss).toContain('@media (max-width: 520px)')

    // Android 11 Chromium 83 selector hygiene across all owned CSS
    for (const css of [modelSheetCss, searchCss, codingCss, previewCardCss]) {
      expect(css).not.toMatch(/:is\(/)
      expect(css).not.toMatch(/(?:^|[;\s])inset:/m)
      expect(css).not.toMatch(/:not\([^)]*,[^)]*\)/)
    }
  })

  it('wires full-bleed chat wrapper classes and controlled SearchDialog / MobileModelSelector contracts', () => {
    const sessionRoute = readRenderer('routes/session/$sessionId.tsx')
    expect(sessionRoute).toContain('yachiyo-chat-session-shell')
    expect(sessionRoute).toContain('yachiyo-chat-composer-wrapper')
    expect(sessionRoute).not.toContain('text-gray-700')

    const searchDialog = readRenderer('pages/SearchDialog.tsx')
    expect(searchDialog).toContain("lazy(() => import('./SearchDialogContent'))")
    expect(searchDialog).not.toContain('@mui/material')

    const searchDialogContent = readRenderer('pages/SearchDialogContent.tsx')
    expect(searchDialogContent).toContain('open={open}')
    expect(searchDialogContent).not.toContain('open={true}')
    expect(searchDialogContent).toContain('await searchSessions(')
    expect(searchDialogContent).not.toContain('bg-slate-600')

    const pictureDialog = readRenderer('pages/PictureDialog.tsx')
    expect(pictureDialog).toContain("lazy(() => import('./PictureDialogContent'))")
    expect(pictureDialog).not.toContain('@mui/material')
    const pictureDialogContent = readRenderer('pages/PictureDialogContent.tsx')
    expect(pictureDialogContent).not.toContain('@mui/material')

    const modalsIndex = readRenderer('modals/index.tsx')
    expect(modalsIndex).toContain('registerLazyModal')
    expect(modalsIndex).not.toContain("import SessionSettings from './SessionSettings'")

    const tabPreview = readRenderer('components/yachiyo/AndroidTabPagePreview.tsx')
    expect(tabPreview).toContain("import('./AndroidInteractive')")
    expect(tabPreview).not.toContain("from './AndroidInteractive'")

    const modelSelectorIndex = readRenderer('components/ModelSelector/index.tsx')
    expect(modelSelectorIndex).toContain('useInAndroidAppShell')
    expect(modelSelectorIndex).toContain('isSmallScreen || inAndroidAppShell')
    expect(modelSelectorIndex).toContain("import('./DesktopModelSelector')")
    expect(modelSelectorIndex).not.toContain("from './DesktopModelSelector'")

    const kbPage = readRenderer('components/knowledge-base/KnowledgeBase.tsx')
    expect(kbPage).not.toContain('lodash')
    const sessionSettings = readRenderer('modals/SessionSettings.tsx')
    expect(sessionSettings).not.toContain("from 'lodash'")

    const mobileModelSelector = readRenderer('components/ModelSelector/MobileModelSelector.tsx')
    expect(mobileModelSelector).not.toContain('hideFavoriteIcon={true}')

    const taskIndex = readRenderer('routes/task/index.tsx')
    expect(taskIndex).not.toContain('color="pink"')
    expect(taskIndex).not.toContain('--mantine-color-pink')
    expect(taskIndex).toContain('loading={installing && !progress}')
    expect(taskIndex).toContain('disabled={installing}')
    expect(taskIndex).toContain('let disposed = false')

    const remoteRetry = readRenderer('components/knowledge-base/RemoteRetryModal.tsx')
    expect(remoteRetry).not.toContain('--mantine-color-gray-0')
  })

  it('enforces Group-1 anti-human UX, avatar deduplication, and Chromium 83 dvh/vh fallbacks', () => {
    // Full duplicate avatar removal across renderer components (-1.02 MB APK win)
    for (const rel of [
      'components/common/Avatar.tsx',
      'components/icons/ProviderIcon.tsx',
      'components/yachiyo/YachiyoMark.tsx',
      'routes/about.tsx',
    ]) {
      const content = readRenderer(rel)
      expect(content, rel).not.toContain('assets/brand/yachiyo-avatar.png')
      expect(content, rel).toContain('/yachiyo-avatar.png')
    }

    // Chromium 83 vh fallback before every dvh in owned stylesheets & zero inline 100dvh in PictureDialog
    const scheduleCss = readRenderer('components/yachiyo/schedule-agenda.css')
    expect(scheduleCss).not.toMatch(/\d+dvh/)
    expect(scheduleCss).toContain('.schedule-day li::before')
    const modelSheetCss = readRenderer('components/ModelSelector/mobile-model-selector.css')
    expect(modelSheetCss).toContain('height: min(64vh, 680px);')
    expect(modelSheetCss).toContain('height: min(88vh, 780px);')
    const searchCss = readRenderer('pages/search-dialog.css')
    expect(searchCss).toContain('max-height: min(76vh, 680px);')
    expect(searchCss).toContain('max-height: min(56vh, 520px);')
    const pictureDialogContent = readRenderer('pages/PictureDialogContent.tsx')
    expect(pictureDialogContent).not.toContain('100dvh')
    expect(pictureDialogContent).toContain('useAndroidPagerGestureLock(true)')

    // Core anti-human UX guards
    const interactiveCss = readRenderer('components/yachiyo/interactive-layout.css')
    expect(interactiveCss).toMatch(/min-width:\s*44px;\s*min-height:\s*44px;/)
    for (const css of [scheduleCss, interactiveCss]) {
      expect(css).not.toMatch(/:is\(/)
      expect(css).not.toMatch(/(?:^|[;\s])inset:/m)
    }

    const inputBox = readRenderer('components/InputBox/InputBox.tsx')
    expect(inputBox).not.toContain('rgba(222, 226, 230, 1)')
    expect(inputBox).toContain('var(--chatbox-background-disabled)')
    expect(inputBox).toContain('fontSize: isSmallScreen ? 16 : 14')

    const message = readRenderer('components/chat/Message.tsx')
    expect(message).toContain("'copy-only'")
    expect(message).not.toContain('c="blue"')

    const history = readRenderer('components/yachiyo/AndroidConversationHistory.tsx')
    expect(history).toContain('Number(right.starred) - Number(left.starred)')
    expect(history).toContain('未找到匹配的会话')

    const onboarding = readRenderer('components/yachiyo/YachiyoApiOnboarding.tsx')
    expect(onboarding.indexOf("t('保存并开始')")).toBeLessThan(onboarding.indexOf("t('注册账号领取免费额度')"))

    const downloads = readRenderer('components/yachiyo/DownloadsCenter.tsx')
    expect(downloads).toContain('<AdaptiveModal opened={settingsOpen}')

    const features = readRenderer('components/yachiyo/FeatureManager.tsx')
    expect(features).toContain('<SettingsSection')
    expect(features).not.toContain("key: '应用内能力'")
  })
})
