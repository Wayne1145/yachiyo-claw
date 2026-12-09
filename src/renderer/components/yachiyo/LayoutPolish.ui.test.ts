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

    // Unified 34px top sheet radius, floating Flow Glass full radius + sheen, and Android 11 color-mix fallbacks
    expect(modelSheetCss).toContain('border-radius: var(--yachiyo-r-sheet-top, var(--yachiyo-r-sheet, 34px)) var(--yachiyo-r-sheet-top, var(--yachiyo-r-sheet, 34px)) 0 0;')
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
    expect(searchDialogContent).toContain('opened={open}')
    expect(searchDialogContent).not.toContain('opened={true}')
    expect(searchDialogContent).not.toContain('@mui/material')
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

    expect(fs.existsSync(path.join(rendererRoot, 'components/knowledge-base/RemoteRetryModal.tsx'))).toBe(false)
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
    expect(modelSheetCss).toContain('height: min(88vh, 780px);')
    expect(modelSheetCss).toContain('height: min(88dvh, 780px);')
    expect(modelSheetCss).toContain('transform: translate3d(0, 20vh, 0);')
    expect(modelSheetCss).toContain('transform: translate3d(0, 20dvh, 0);')
    expect(modelSheetCss).not.toContain('transition: height')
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
    expect(downloads).toMatch(/<AdaptiveModal\s+opened=\{settingsOpen\}/)

    const features = readRenderer('components/yachiyo/FeatureManager.tsx')
    expect(features).toContain('<SettingsSection')
    expect(features).not.toContain("key: '应用内能力'")
  })

  it('enforces Round 5 modal unification, zero nested Vaul drawers, Cr83 safety, and Skills reliability', () => {
    // Welcome.tsx removed and unregistered
    expect(fs.existsSync(path.join(rendererRoot, 'modals/Welcome.tsx'))).toBe(false)
    const modalsIndex = readRenderer('modals/index.tsx')
    expect(modalsIndex).not.toContain('./Welcome')

    // ArtifactPreview migrated to AdaptiveModal with ordered Cr83-safe vh->dvh CSS classes & single mobile close button
    const artifactPreview = readRenderer('modals/ArtifactPreview.tsx')
    expect(artifactPreview).toContain('AdaptiveModal')
    expect(artifactPreview).not.toContain("from '@/components/layout/Overlay'")
    expect(artifactPreview).not.toContain('!max-h-[auto]')
    expect(artifactPreview).not.toContain('!p-0 pb-[')
    expect(artifactPreview).not.toContain('h-[100vh] h-[100dvh]')
    expect(artifactPreview).not.toContain('h-[92vh] h-[92dvh]')
    expect(artifactPreview).not.toContain('h-[78vh] h-[78dvh]')
    expect(artifactPreview).toContain('yachiyo-artifact-preview-sheet')
    expect(artifactPreview).toContain('yachiyo-artifact-preview-content')
    expect(artifactPreview).toContain('yachiyo-artifact-preview-body')
    expect(artifactPreview).toContain('withCloseButton={!isSmallScreen}')

    // SearchDialogContent zero MUI + cancellable scroll timer
    const searchDialogContent = readRenderer('pages/SearchDialogContent.tsx')
    expect(searchDialogContent).not.toContain('@mui/material')
    expect(searchDialogContent).toContain('AdaptiveModal')
    expect(searchDialogContent).toContain('cancelPendingScroll')
    const searchDialogCss = readRenderer('pages/search-dialog.css')
    expect(searchDialogCss).not.toContain('.MuiDialog-paper')
    expect(searchDialogCss).not.toContain('.MuiBackdrop-root')
    expect(searchDialogCss).not.toContain('rgba(0, 122, 255')

    // FileParseError zero Chatbox AI commercial links
    const fileParseError = readRenderer('modals/FileParseError.tsx')
    expect(fileParseError).not.toContain('chatboxai.app')
    expect(fileParseError).not.toContain('CHATBOX_ORIGIN')
    expect(fileParseError).not.toContain('LinkTargetBlank')

    // SessionSettings defers background deletion until Save and checks 5MB on avatar upload
    const sessionSettings = readRenderer('modals/SessionSettings.tsx')
    expect(sessionSettings).toContain('pendingDeletedKeysRef')
    expect(sessionSettings).toContain('uploadedDraftKeysRef')
    expect(sessionSettings).toContain("t('Top P')")
    expect(sessionSettings).toContain('className="settings-surface"')

    // Zero nested Vaul drawers in MessageEdit, MCP CustomServersSection/ConfigModal, and KnowledgeBase
    const messageEdit = readRenderer('modals/MessageEdit.tsx')
    expect(messageEdit.match(/<AdaptiveModal(?=\s)/g)?.length).toBe(1)
    expect(messageEdit).not.toContain('useCombobox')
    expect(messageEdit).toContain('AdaptiveSelect')
    expect(messageEdit).not.toMatch(/key=\{`.*modal\.visible`\}/)

    const customServers = readRenderer('components/settings/mcp/CustomServersSection.tsx')
    expect(customServers).not.toContain('useSettingsConfirmation')
    const mcpConfigModal = readRenderer('components/settings/mcp/ConfigModal.tsx')
    expect(mcpConfigModal).not.toContain('data-autofocus')
    expect(mcpConfigModal).toContain('confirmingDelete')

    const kbPage = readRenderer('components/knowledge-base/KnowledgeBase.tsx')
    expect(kbPage).not.toContain('deleteConfirmKb')
    expect(kbPage).toContain('confirmingDeleteKb')
    expect(kbPage).toContain('autoFocus={!isSmallScreen}')

    // ProviderSpotlight Cr83 safe (no inline flex + gap)
    const providerSpotlight = readRenderer('components/settings/provider/ProviderSpotlight.tsx')
    expect(providerSpotlight).not.toMatch(/display:\s*'flex'[\s\S]{0,80}gap:/)

    // Skills reliability
    const skillsSpotlight = readRenderer('components/settings/skills/SkillsSpotlight.tsx')
    expect(skillsSpotlight).toContain('if (!response.ok)')
    expect(skillsSpotlight).toContain('isSearchError')
    expect(skillsSpotlight).not.toContain('color="teal"')

    const skillsSection = readRenderer('components/settings/skills/SkillsSection.tsx')
    expect(skillsSection).toMatch(/installMarketplaceSkill[\s\S]*catch \(error\)/)

    const githubInstall = readRenderer('components/settings/skills/GitHubInstallModal.tsx')
    expect(githubInstall).toContain('mountedRef')
    expect(githubInstall).toContain('installRunIdRef')
    expect(githubInstall).not.toContain('color="teal"')

    // PluginPageHost & remaining modals
    const pluginHost = readRenderer('plugins/PluginPageHost.tsx')
    expect(pluginHost).toContain('local-model-download-queue settings-surface')

    const attachLink = readRenderer('modals/AttachLink.tsx')
    expect(attachLink).toContain('autoFocus={!isSmallScreen}')
    expect(attachLink).not.toContain('keyCode')
    expect(attachLink).toContain('onClose={onClose}')

    const modelEdit = readRenderer('modals/ModelEdit.tsx')
    expect(modelEdit).toContain('disabled={!modelId.trim()}')
    expect(modelEdit).toContain('testState.visionTest?.status')

    const jsonViewer = readRenderer('modals/JsonViewer.tsx')
    expect(jsonViewer).toContain('try {')
    expect(jsonViewer).toContain('max-h-[60vh] max-h-[60dvh]')

    const exportChat = readRenderer('modals/ExportChat.tsx')
    expect(exportChat).not.toMatch(/\bSelect\b/)
    expect(exportChat).toContain('loading={exporting}')

    const clearSessionList = readRenderer('modals/ClearSessionList.tsx')
    expect(clearSessionList).toContain('catch (error)')
    expect(clearSessionList).toContain('className="settings-surface"')
  })
})
