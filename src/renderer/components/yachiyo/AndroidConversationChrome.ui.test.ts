import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const shellSource = fs.readFileSync(path.join(__dirname, 'AndroidAppShell.tsx'), 'utf8')
const pagerSource = fs.readFileSync(path.join(__dirname, 'AndroidMainTabPager.tsx'), 'utf8')
const bottomNavSource = fs.readFileSync(path.join(__dirname, 'AndroidBottomNavigation.tsx'), 'utf8')
const retainedStateSource = fs.readFileSync(path.join(__dirname, 'android-retained-state.tsx'), 'utf8')
const pagerHeaderSource = fs.readFileSync(path.join(__dirname, 'AndroidPagerHeaderTransition.tsx'), 'utf8')
const historySource = fs.readFileSync(path.join(__dirname, 'AndroidConversationHistory.tsx'), 'utf8')
const appearanceSource = fs.readFileSync(path.join(__dirname, '../settings/AppearanceSettings.tsx'), 'utf8')
const settingsStackSource = fs.readFileSync(path.join(__dirname, 'AndroidSettingsStackSurface.tsx'), 'utf8')
const workspaceHomeSource = fs.readFileSync(path.join(__dirname, 'AndroidWorkspaceHome.tsx'), 'utf8')
const aboutRouteSource = fs.readFileSync(path.join(__dirname, '../../routes/about.tsx'), 'utf8')
const downloadsCenterSource = fs.readFileSync(path.join(__dirname, 'DownloadsCenter.tsx'), 'utf8')
const updateDialogSource = fs.readFileSync(path.join(__dirname, 'MobileUpdateDialog.tsx'), 'utf8')
const mainActivitySource = fs.readFileSync(
  path.join(__dirname, '../../../../android/app/src/main/java/io/github/yachiyoclaw/MainActivity.java'),
  'utf8'
)
const appearancePluginSource = fs.readFileSync(
  path.join(
    __dirname,
    '../../../../android/app/src/main/java/io/github/yachiyoclaw/appearance/YachiyoAppearancePlugin.java'
  ),
  'utf8'
)
const shellStyles = fs.readFileSync(path.join(__dirname, 'android-app-shell.css'), 'utf8')
const flowStyles = fs.readFileSync(path.join(__dirname, 'flow-glass.css'), 'utf8')
const landscapeStyles = fs.readFileSync(path.join(__dirname, 'landscape-workspace.css'), 'utf8')
const layoutHeaderSource = fs.readFileSync(path.join(__dirname, '../layout/Header.tsx'), 'utf8')
const taskSource = fs.readFileSync(path.join(__dirname, '../../routes/task/$taskId.tsx'), 'utf8')
const messageListSource = fs.readFileSync(path.join(__dirname, '../chat/MessageList.tsx'), 'utf8')
const inputBoxSource = fs.readFileSync(path.join(__dirname, '../InputBox/InputBox.tsx'), 'utf8')
const newChatSource = fs.readFileSync(path.join(__dirname, '../../routes/index.tsx'), 'utf8')
const pluginHostSource = fs.readFileSync(path.join(__dirname, '../../plugins/PluginPageHost.tsx'), 'utf8')

describe('Android conversation chrome UI contract', () => {
  it('uses one Android-owned adaptive header with search, history, new topic, direct Agent toggle, and connection status', () => {
    expect(layoutHeaderSource).toContain('if (inAndroidAppShell) return null')
    expect(shellSource).toContain("const showConversationTools = activeTab === 'chat'")
    expect(shellSource).not.toContain('<Toolbar')
    expect(shellSource).toContain('<AdaptiveActionCluster')
    expect(shellSource).toContain("id: 'search'")
    expect(shellSource).toContain("id: 'history'")
    expect(shellSource).toContain("id: 'new-topic'")
    expect(shellSource).toMatch(/id: 'new-topic'[\s\S]*?collapseStrategy: 'overflow'/)
    expect(shellSource).toMatch(/id: 'more'[\s\S]*?collapseStrategy: 'overflow'/)
    expect(shellSource).toContain('void handleAgentToggle(!isAgentTaskPath)')
    expect(shellSource).toContain('className="yachiyo-menu-status-pill"')
    expect(shellSource).toContain('className="yachiyo-agent-disclosure-trigger"')
    expect(shellSource).toContain('aria-expanded={!conversationHeaderCollapsed}')
    expect(shellSource).toContain(
      "const showAgentDisclosureBar = activeTab === 'chat' && (isAgentTaskPath || !conversationHeaderCollapsed)"
    )
    expect(shellSource).toContain('setOpenSearchDialog(true, !toolbarSessionId)')
    expect(pagerHeaderSource).toContain('className="yachiyo-connection-indicator"')
    expect(shellStyles).toMatch(/\.yachiyo-mobile-conversation-tools\s*{[^}]*min-width:\s*132px;[^}]*max-width:/s)
  })

  it('hosts Interactive chrome in the same fixed shell header during pager transitions and injects Coding IDE header slot', () => {
    expect(shellSource).toContain('<AndroidCodingHeaderProvider>')
    expect(shellSource).toContain('<AndroidSharedChromeHostProvider host={sharedChromeHost}>')
    expect(shellSource).toContain('className="yachiyo-shared-interactive-chrome-host"')
    expect(shellSource).toContain('<AndroidStandardChromeLayer activeInteractive={isInteractive}')
    expect(shellSource).toMatch(/<div className="yachiyo-mobile-header-primary">\s*<AndroidStandardChromeLayer/)
    expect(shellSource).toMatch(
      /<\/AndroidStandardChromeLayer>\s*<div\s+ref=\{setSharedChromeHost\}\s+className="yachiyo-shared-interactive-chrome-host"/
    )
    expect(shellStyles).toMatch(
      /\.yachiyo-shared-interactive-chrome-host\s*{[^}]*display:\s*grid;[^}]*grid-area:\s*1 \/ 1;/s
    )
  })

  it('uses a fixed frosted full-width top header for non-interactive tabs and transparent chrome only for interactive', () => {
    expect(shellStyles).toContain('--yachiyo-header-bar-height: 56px;')
    expect(shellStyles).toContain('--yachiyo-header-height: calc(var(--yachiyo-header-bar-height) + var(--mobile-safe-area-inset-top, 0px));')
    expect(shellStyles).toMatch(
      /\.yachiyo-mobile-header\s*\{[^}]*min-height:\s*var\(--yachiyo-header-height\);[^}]*backdrop-filter:\s*blur\(/s
    )
    expect(shellStyles).toMatch(
      /\.yachiyo-mobile-header\[data-shell-tab=['"]interactive['"]\]\s*\{[^}]*background:\s*transparent;[^}]*backdrop-filter:\s*none;/s
    )
    expect(shellStyles).not.toMatch(/:(?:is|where)\(/)
    expect(shellStyles).not.toMatch(/(?:^|[;\s])inset:/m)
  })

  it('eliminates tab-switch white screens, Chromium 83 scrollTo instant traps, and stale MotionValue removals', () => {
    expect(pagerSource).not.toMatch(/style=\{phase === ['"]idle['"] \? undefined/)
    expect(bottomNavSource).not.toMatch(/style=\{transition \? \{ transform:/)
    expect(bottomNavSource).toContain('<LayoutGroup id={LAYOUT_GROUPS.bottomNav}>')
    expect(bottomNavSource).toContain('LAYOUT_IDS.bottomNavPill')
    expect(shellStyles).toMatch(
      /\.yachiyo-main-tab-pager\[data-phase=['"]idle['"]\]\s+\.yachiyo-main-tab-page-source\s*\{[^}]*transform:\s*none !important;[^}]*opacity:\s*1 !important;/s
    )
    expect(retainedStateSource).not.toContain("behavior: 'instant'")
    expect(retainedStateSource).toContain('node.scrollTop = position.top')
    expect(retainedStateSource).toContain('node.scrollLeft = position.left')
  })

  it('wires Live Island tap routing, AGSL capability sync without duplicate thermal writes, and unsaved-changes dirty guards', () => {
    expect(shellSource).toContain('consumePendingLiveIslandTapTarget')
    expect(shellSource).toContain('addLiveIslandTapListener')
    expect(shellSource).toContain('search: { sessionId: sessionId || undefined }')
    expect(shellSource).toContain('onNativeLiquidGlassStateChanged')
    expect(shellSource).not.toContain('yachiyoLiquidGlassThermal')
    expect(shellSource).toContain('confirmAndroidDirtyGuards')
    expect(shellSource).toContain('hasActiveAndroidDirtyGuard')
    expect(landscapeStyles).toContain('border-radius: calc(var(--yachiyo-r-surface, 22px) - 6px);')
    expect(shellStyles).not.toContain('.yachiyo-interactive-llm-selector')
    expect(shellStyles).toMatch(/\.yachiyo-history-item\s*\{[^}]*padding:\s*9px 52px 9px 10px;/s)
  })

  it('keeps android-app-shell.css free of Cr83 flex+gap, non-a11y !important bloat, and dead CSS while wiring continuous motion polish', () => {
    const flexGapBlocks = shellStyles
      .split('}')
      .filter((block) => /display\s*:\s*(?:inline-)?flex\b/.test(block) && /(?:^|;|\s)(?:row-|column-)?gap\s*:/.test(block))
    expect(flexGapBlocks).toHaveLength(0)

    const importantCount = (shellStyles.match(/!important/g) ?? []).length
    expect(importantCount).toBeLessThanOrEqual(7)

    expect(shellStyles).not.toContain('.yachiyo-settings-list')
    expect(shellStyles).not.toContain('.yachiyo-task-toolbar')
    expect(shellStyles).not.toContain('.yachiyo-connection-status')
    expect(shellStyles).not.toContain('rgba(0, 122, 255, 0.14)')
    expect(shellStyles).not.toContain('scale(0.975)')
    expect(shellStyles).not.toContain('scale(0.94)')
    expect(shellStyles).not.toContain('scale(0.96)')
    expect(shellStyles).not.toContain('scale(0.985)')
    expect(shellStyles).not.toContain('.settings-appearance-pill')
    expect(shellStyles).toContain('transform: scale(var(--yachiyo-press-scale, 0.98));')
    expect(shellStyles).toMatch(
      /@media \(orientation: landscape\) and \(max-height: 700px\)[\s\S]*?\.yachiyo-agent-header-controls > \* \+ \*\s*\{[^}]*margin-top:\s*0;[^}]*margin-left:\s*6px;/s
    )
    expect(shellStyles).toMatch(
      /@media \(orientation: landscape\) and \(max-height: 700px\)[\s\S]*?\[dir='rtl'\] \.yachiyo-agent-header-controls > \* \+ \*\s*\{[^}]*margin-left:\s*0;[^}]*margin-right:\s*6px;/s
    )
    expect(shellStyles).toMatch(
      /\.yachiyo-main-tab-page \.yachiyo-live2d-stage\[data-editing='true'\][\s\S]*?touch-action:\s*none;/
    )
    expect(shellStyles).toContain('.yachiyo-camera-preview')
    expect(shellStyles).not.toContain('.yachiyo-interactive-camera-pip')
    expect(shellStyles).toContain('overscroll-behavior-y: auto;')
    expect(mainActivitySource).toContain('setOverScrollMode(View.OVER_SCROLL_NEVER)')
    expect(mainActivitySource).toContain('downloads?openUpdate=true')
    expect(appearancePluginSource).toContain('public void triggerHaptic(PluginCall call)')
    expect(appearancePluginSource).not.toContain('FLAG_IGNORE_GLOBAL_SETTING')
    expect(shellSource).toContain("lazy(() => import('@/plugins/PluginPageHost')")
    expect(shellSource).toContain("lazy(() => import('./AndroidInteractive')")
    expect(shellSource).toContain('getDockQuickActions')
    expect(shellSource).toContain('dockMenuOpen={dockMenuState.open}')
    expect(shellSource).toContain('DOCK_MENU_TRANSITION_FALLBACK_MS')
    expect(shellSource).toContain('yachiyo:pending-quick-action:')
    expect(shellSource).toContain('navigateBackToConversation().then(() => {')
    expect(shellSource).toContain("route === 'downloads?openUpdate=true'")
    expect(shellSource).toContain("to: '/settings/downloads', search: { openUpdate: true }")
    expect(shellSource).toContain("from '@/stores/session/crud'")
    expect(shellSource).toContain('preloadShellTabResources')
    expect(shellSource).toContain('onPreloadTab={preloadShellTabResources}')
    expect(shellSource).toContain('checkForUpdates({ manual: true })')
    expect(shellSource).toContain('taskSessionStore.getState().setCurrentTaskId(null)')
    expect(shellSource).toContain('targetTitle={pagerTargetTitle}')
    expect(shellSource).not.toContain('targetTitle="Yachiyo Claw"')

    // Per Round-7 #645/#647: About page is pure read-only info; update controls live in DownloadsCenter.
    expect(workspaceHomeSource).not.toContain('>AI chat and device agent<')
    expect(aboutRouteSource).not.toContain('gap-2.5')
    expect(aboutRouteSource).not.toContain('<Flex')
    expect(downloadsCenterSource).toContain('useUpdateStore')
    expect(updateDialogSource).not.toContain('--flow-card-bg')
    expect(updateDialogSource).toContain('var(--flow-group-fill, var(--chatbox-background-secondary))')
    expect(updateDialogSource).not.toContain('minHeight: 40')

    expect(settingsStackSource).toContain('<AnimatePresence initial={false} custom={direction}>')
    expect(settingsStackSource).toContain('initial={{ opacity: 0 }}')
    expect(settingsStackSource).toContain('yachiyo-settings-stack-drag-layer')
    expect(settingsStackSource).toContain('getSettingsDepth(normalizedPath) < getSettingsDepth(previousEntry.pathname)')
    expect(historySource).toContain('<AnimatePresence mode="wait" initial={false}>')
    expect(historySource).toContain('className="yachiyo-history-subview-back"')
    expect(appearanceSource).toContain('<LayoutGroup id="yachiyo-appearance-mode">')
    expect(appearanceSource).toContain('layoutId="yachiyo-appearance-mode-pill"')
    expect(appearanceSource).toContain('data-animated-pill="true"')
  })

  it('uses the settings stack for plugin pages that do not fit in the bottom navigation', () => {
    expect(shellSource).toContain('activePluginHasShellTab')
    expect(shellSource).toMatch(/activePluginHasShellTab[\s\S]*?: 'settings'/)
    expect(shellSource).toContain('? activePlugin.manifest.displayName')
    expect(pluginHostSource).toContain('{!inAndroidAppShell && (')
    expect(shellSource).toContain('data-shell-tab={activeTab}')
    expect(shellSource).toContain("'platform-accounts': '平台账号'")
    expect(shellSource).toContain("'developer-environment': '开发环境'")
    expect(shellSource).toContain("realtime: '实时语音 / 视频通话'")
    expect(shellSource).toContain("usage: '用量统计'")
    expect(shellSource).toContain('onReselectTab={handleTabReselect}')
    expect(shellSource).toContain('hasOpenAndroidPagerBlockingLayer')
  })

  it('removes the duplicate Android Agent footer while keeping desktop directory controls', () => {
    expect(taskSource).toContain('{!inAndroidAppShell && (')
    expect(taskSource).not.toContain("t('内部工具 Agent')")
    expect(taskSource).toContain('<DirectoryMenu')
  })

  it('keeps system instructions in context but not in the Android visible transcript', () => {
    expect(messageListSource).toContain("messages.filter((message) => message.role !== 'system')")
  })

  it('supports opaque, scrollable history rows with rename and four swipe actions', () => {
    expect(historySource).toContain("t('重命名会话')")
    expect(historySource).toContain('onRename={() => openRename(record)}')
    expect(shellStyles).toMatch(/\.yachiyo-history-list\s*{[^}]*flex:\s*1 1 auto;[^}]*overflow-y:\s*auto;/s)
    expect(shellStyles).toMatch(
      /\.yachiyo-history-actions\s*{[^}]*width:\s*var\(--yachiyo-history-action-width\);[^}]*grid-template-columns:\s*repeat\(var\(--yachiyo-history-action-count\), 44px\);[^}]*gap:\s*6px;/s
    )
    expect(shellStyles).toMatch(
      /\.yachiyo-history-actions\[aria-hidden=["']true["']\]\s*{[^}]*opacity:\s*0;[^}]*pointer-events:\s*none;/s
    )
    expect(shellStyles).toMatch(
      /\.yachiyo-history-item\[data-active=["']true["']\]\s*{[^}]*background:\s*rgb\(231, 242, 253\)/s
    )
    expect(historySource).toContain('opened={opened}')
    expect(historySource).toContain('getAndroidHistoryActionWidth(actions.length)')
    expect(historySource).toContain('data-yachiyo-tab-swipe="block"')
    expect(historySource).toContain('onPointerCancel={(event) => finishPointerGesture(event, true)}')
    expect(historySource).toContain('onLostPointerCapture={(event) => finishPointerGesture(event, true)}')
    expect(historySource).not.toContain('current < -56')
    expect(historySource).toMatch(
      /useEffect\(\(\) => \{[\s\S]*?offset\.set\(0\)[\s\S]*?\}, \[opened, active, offset, stopAnimation\]\)/
    )
  })

  it('limits top-drawer behavior to the liquid-glass theme and respects reduced motion', () => {
    expect(shellSource).toMatch(/yachiyo-mobile-header-primary[\s\S]*?yachiyo-mobile-header-collapsible/)
    expect(shellSource).toContain('data-state="expanded"')
    expect(shellStyles).toContain('@media (prefers-reduced-motion: reduce)')
    expect(flowStyles).toContain('@media (prefers-reduced-motion: reduce)')
    expect(shellSource).toContain('setConversationHeaderCollapsed((value) => !value)')
  })

  it('uses one compact mobile composer with tools in a menu and one stateful primary action', () => {
    expect(inputBoxSource).toContain('className="yachiyo-mobile-composer-row"')
    expect(inputBoxSource).toContain('className="yachiyo-composer-add"')
    expect(inputBoxSource).toContain('display="label"')
    expect(inputBoxSource).toContain('data-mode={mobilePrimaryMode}')
    expect(inputBoxSource).toContain("placeholder={t('询问八千代…') || ''}")
    expect(inputBoxSource).not.toContain('yachiyo-chat-toolbar-scroll')
    expect(inputBoxSource).not.toContain('yachiyo-secondary-tools')
    const mobileMenuStart = inputBoxSource.indexOf('<Stack className="yachiyo-composer-tools-sheet"')
    const mobileMenuSource = inputBoxSource.slice(
      mobileMenuStart,
      inputBoxSource.indexOf('</AdaptiveModal>', mobileMenuStart)
    )
    expect(mobileMenuSource).not.toContain("t('New Thread')")
    expect(mobileMenuSource).not.toContain("t('Attach Link')")
    expect(mobileMenuSource.indexOf("t('Select File')")).toBeLessThan(mobileMenuSource.indexOf("t('Web Search')"))
    expect(mobileMenuSource).not.toContain('<ModelSelector')
    expect(inputBoxSource).toContain('className="yachiyo-composer-model"')
    expect(inputBoxSource.indexOf('className="yachiyo-composer-model"')).toBeLessThan(
      inputBoxSource.indexOf('<ReasoningStrengthControl')
    )
    expect(inputBoxSource).toContain('opened={mobileToolsOpened}')
    expect(inputBoxSource).toContain('onClose={() => setMobileToolsOpened(false)}')
    expect(shellStyles).toMatch(
      /\.yachiyo-mobile-composer-row\s*\{[^}]*grid-template-columns:\s*44px minmax\(0, 1fr\) auto 44px;/s
    )
    expect(shellStyles).toMatch(
      /\.yachiyo-composer-model\s*\{[^}]*max-width:\s*none;[^}]*justify-content:\s*flex-start;/s
    )
    expect(shellStyles).toMatch(
      /\.yachiyo-composer-reasoning\s*\{[^}]*width:\s*auto;[^}]*min-width:\s*44px;[^}]*max-width:\s*84px;[^}]*white-space:\s*nowrap;/s
    )
    expect(shellStyles).toContain(
      "html[data-yachiyo-keyboard='open'] .yachiyo-mobile-shell[data-active-tab='chat'] .yachiyo-bottom-nav"
    )
    expect(shellStyles).toContain('padding-top: calc(var(--yachiyo-header-height) + 12px);')
  })

  it('keeps the composer above navigation in short landscape viewports', () => {
    expect(newChatSource).toContain("className={inAndroidAppShell ? 'yachiyo-chat-landing-slot' : undefined}")
    expect(inputBoxSource).toContain('minRows={isSmallScreen ? 1 : 2}')
    expect(shellStyles).toMatch(
      /@media \(orientation: landscape\) and \(max-height: 700px\)[\s\S]*?\.yachiyo-chat-landing-slot\s*{[^}]*min-height:\s*0;[^}]*overflow:\s*hidden;/
    )
    expect(shellStyles).toMatch(
      /\.yachiyo-chat-landing-slot \.yachiyo-welcome-subtitle,\s*\.yachiyo-chat-landing-slot \.yachiyo-welcome-prompts\s*\{[^}]*display:\s*none;/s
    )
  })

  it('keeps the landscape rail and the workspace independently positioned on the Android 11 WebView', () => {
    // WebView 83 drops an entire selector containing :is(), then the rail spans the page.
    expect(landscapeStyles).toMatch(/\[data-shell-layout='rail'\],\s*\.yachiyo-mobile-shell\[data-shell-layout='wide'\]\s*\{[^}]*--workspace-rail:\s*66px;/)
    expect(landscapeStyles).toMatch(/> \.yachiyo-bottom-nav\s*\{[^}]*left: var\(--workspace-start\);[^}]*width: var\(--workspace-rail\);/)
    expect(landscapeStyles).toMatch(/> \.yachiyo-mobile-content,\s*[^{}]+> \.yachiyo-mobile-header-drawer\s*\{[^}]*left: var\(--workspace-left\);[^}]*right: var\(--workspace-right\);/)
  })
})
