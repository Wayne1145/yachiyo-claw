import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const flowStyles = fs.readFileSync(path.join(__dirname, 'flow-glass.css'), 'utf8')
const shellStyles = fs.readFileSync(path.join(__dirname, 'android-app-shell.css'), 'utf8')
const globalStyles = fs.readFileSync(path.join(__dirname, '../../static/globals.css'), 'utf8')
const indexStyles = fs.readFileSync(path.join(__dirname, '../../static/index.css'), 'utf8')
const blockStyles = fs.readFileSync(path.join(__dirname, '../../static/Block.css'), 'utf8')
const interactiveStyles = fs.readFileSync(path.join(__dirname, 'interactive-layout.css'), 'utf8')
const flowEnvironmentSource = fs.readFileSync(path.join(__dirname, 'AndroidFlowGlassEnvironment.tsx'), 'utf8')
const assetGeneratorSource = fs.readFileSync(path.join(__dirname, '../../../../scripts/generate-liquid-glass-assets.mjs'), 'utf8')
const workspaceSource = fs.readFileSync(path.join(__dirname, 'AndroidWorkspaceHome.tsx'), 'utf8')
const inputBoxSource = fs.readFileSync(path.join(__dirname, '../InputBox/InputBox.tsx'), 'utf8')
const viteConfigSource = fs.readFileSync(path.join(__dirname, '../../../../vite.config.mts'), 'utf8')
const assetRoot = path.join(__dirname, '../../public/liquid-glass')

function readHexToken(styles: string, selector: string, property: string): string {
  const escapedSelector = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/["']/g, '["\']')
  const block = styles.match(new RegExp(`${escapedSelector}\\s*\\{([^}]*)\\}`))?.[1]
  const value = block?.match(new RegExp(`${property}:\\s*(#[0-9a-f]{6})`, 'i'))?.[1]
  if (!value) throw new Error(`Missing ${property} in ${selector}`)
  return value
}

function relativeLuminance(hex: string): number {
  const channels = [1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255)
  const [red, green, blue] = channels.map((channel) =>
    channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
  )
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue
}

function contrastRatio(foreground: string, background: string): number {
  const foregroundLuminance = relativeLuminance(foreground)
  const backgroundLuminance = relativeLuminance(background)
  return (
    (Math.max(foregroundLuminance, backgroundLuminance) + 0.05) /
    (Math.min(foregroundLuminance, backgroundLuminance) + 0.05)
  )
}

const fullRefractionSelectors = [
  '.yachiyo-bottom-nav-grid',
  '.yachiyo-mobile-conversation-tools',
  '.yachiyo-scroll-jump-pill',
  '.yachiyo-scroll-to-bottom',
  '.yachiyo-mobile-header .mantine-ActionIcon-root',
  '.yachiyo-interactive-header .mantine-ActionIcon-root',
  '.yachiyo-interactive-header .yachiyo-character-selector',
  '.yachiyo-interactive-header .yachiyo-interactive-llm-selector',
  '.yachiyo-interactive-header .yachiyo-interactive-mode-control',
  '.yachiyo-mobile-header-collapse',
  '.yachiyo-chat-composer-surface',
  '.yachiyo-task-composer-panel',
  '.yachiyo-agent-disclosure',
  '.yachiyo-interactive-page .yachiyo-interactive-controls',
  '.yachiyo-live2d-move-panel',
  '.mantine-Menu-dropdown',
  '.mantine-Popover-dropdown',
  '.mantine-Combobox-dropdown',
  '.mantine-Modal-content',
  '.mantine-Drawer-content',
  '.yachiyo-adaptive-surface',
  '.yachiyo-mobile-model-surface',
  '.yachiyo-live2d-picker-modal',
]

const forcedColorSelectors = [
  '.yachiyo-bottom-nav-grid',
  '.yachiyo-bottom-nav-lens-inner',
  '.yachiyo-chat-composer-surface',
  '.yachiyo-task-composer-panel',
  '.yachiyo-agent-disclosure',
  '.yachiyo-mobile-conversation-tools',
  '.yachiyo-interactive-header .yachiyo-character-selector',
  '.yachiyo-interactive-header .yachiyo-interactive-mode-control',
  '.yachiyo-code-card',
  '.yachiyo-md-table-scroll',
  '.yachiyo-settings-list',
  '.yachiyo-settings-panel',
  '.yachiyo-theme-card',
  '.yachiyo-adaptive-surface',
  '.yachiyo-mobile-model-surface',
  '.yachiyo-live2d-picker-modal',
  '.yachiyo-live2d-move-panel',
  '.yachiyo-scroll-to-bottom',
  '.yachiyo-scroll-jump-pill',
  '.yachiyo-message-action-bar',
]

function sectionBetween(start: string, end: string) {
  const startIndex = flowStyles.indexOf(start)
  const endIndex = flowStyles.indexOf(end, startIndex + start.length)

  expect(startIndex).toBeGreaterThanOrEqual(0)
  expect(endIndex).toBeGreaterThan(startIndex)
  return flowStyles.slice(startIndex, endIndex)
}

describe('Flow Glass visual contracts', () => {
  it('starts with reduced materials before React applies the user quality preference', () => {
    const entry = fs.readFileSync(path.join(__dirname, '../../index.html'), 'utf8')
    expect(entry).toMatch(/<html\s+data-yachiyo-liquid-glass-quality="reduced">/)
    expect(entry).toContain('setAttribute("data-yachiyo-corners", "round")')
    expect(entry).not.toContain('supportsSquircle')
  })
  it('keeps the regular R-corner scale and concentric navigation geometry', () => {
    expect(globalStyles).toContain('--yachiyo-r-xs: 6px')
    expect(globalStyles).toContain('--yachiyo-r-sm: 10px')
    expect(globalStyles).toContain('--yachiyo-r-control: 14px')
    expect(globalStyles).toContain('--yachiyo-r-surface: 22px')
    expect(globalStyles).toContain('--yachiyo-r-shell: 28px')
    expect(globalStyles).not.toContain('corner-shape: squircle')
    expect(flowStyles).toContain('--flow-r-nav: var(--yachiyo-r-pill)')
    expect(flowStyles).toContain('--flow-r-lens: var(--yachiyo-r-pill)')
    expect(flowStyles).toContain('--flow-r-composer: var(--yachiyo-r-shell)')
    expect(flowStyles).toContain('--flow-r-sheet: var(--yachiyo-r-sheet)')
    expect(flowStyles).toContain('--flow-r-popover: var(--yachiyo-r-surface)')
    expect(flowStyles).toContain('--flow-r-panel: var(--yachiyo-r-surface)')
    expect(flowStyles).toContain('--flow-r-content: var(--yachiyo-r-control)')
    expect(flowStyles).toContain('--flow-r-control: var(--yachiyo-r-control)')
    // Every shell radius is on the shared scale; only hairline (<= 4px) literals remain.
    for (const styles of [shellStyles, flowStyles]) {
      for (const match of styles.matchAll(/border-radius:\s*([^;]+);/g)) {
        if (match[1].includes('calc(')) continue // concentric insets like calc(var(--flow-r-popover) - 5px)
        for (const px of match[1].matchAll(/(\d+)px/g)) expect(Number(px[1])).toBeLessThanOrEqual(4)
      }
    }
    expect(shellStyles).not.toMatch(/border-radius:\s*999px/)
    expect(shellStyles).not.toMatch(/\.yachiyo-bottom-nav-item:active\s*\{[^}]*transform:\s*scale/s)
    expect(flowStyles).not.toMatch(/\.yachiyo-bottom-nav-item:active[^{]*\{[^}]*transform:\s*scale/s)
    expect(flowStyles).toMatch(/\.yachiyo-bottom-nav-grid\s*{[^}]*height:\s*64px;[^}]*padding:\s*5px;/s)
    expect(flowStyles).toMatch(/\.yachiyo-bottom-nav-lens\s*{[^}]*top:\s*5px;[^}]*left:\s*5px;[^}]*height:\s*54px;/s)
    expect(flowStyles).toMatch(
      /\.yachiyo-mobile-conversation-tools \.mantine-ActionIcon-root\s*{[^}]*min-width:\s*44px;[^}]*min-height:\s*44px;/s
    )
    expect(flowStyles).toMatch(
      /\.yachiyo-mobile-header \.mantine-ActionIcon-root,[^}]*border-radius:\s*var\(--flow-r-icon\);/s
    )
    expect(flowStyles).toMatch(
      /\.yachiyo-chat-composer-surface \.mantine-ActionIcon-root\s*\{[^}]*border-radius:\s*var\(--flow-r-icon\);/s
    )
    expect(flowStyles).not.toContain('clip-path: circle(50% at 50% 50%)')
    expect(flowStyles).not.toMatch(/\.yachiyo-mobile-conversation-tools\s*\{[^}]*border-radius:\s*20px;/s)
  })

  it('preserves circular controls without rounding screen layers or accent borders', () => {
    expect(globalStyles).toContain('--yachiyo-r-pill: 999px')
    expect(globalStyles).toContain('--yachiyo-r-sheet: 34px')
    expect(globalStyles).not.toMatch(/body \*[\s\S]*?border-radius:[^;]*!important/)
    expect(flowStyles).toContain('--flow-r-icon: var(--yachiyo-r-pill)')
    expect(flowStyles).not.toMatch(/:(?:is|where)\(/)
    expect(flowStyles).not.toContain('corner-shape:')
    expect(shellStyles).not.toContain('corner-shape:')
  })

  it('keeps small active navigation labels above WCAG AA contrast in both color schemes', () => {
    const lightLabel = readHexToken(flowStyles, 'html[data-yachiyo-appearance="flow-glass"]', '--flow-nav-active-label')
    const darkLabel = readHexToken(
      flowStyles,
      'html[data-yachiyo-appearance="flow-glass"][data-theme="dark"]',
      '--flow-nav-active-label'
    )

    expect(contrastRatio(lightLabel, '#f8fbfe')).toBeGreaterThanOrEqual(4.5)
    expect(contrastRatio(darkLabel, '#262c35')).toBeGreaterThanOrEqual(4.5)
    // Moonlit Paper dark primary brand fill must keep white text above WCAG AA 4.5:1.
    const moonPaperSource = fs.readFileSync(path.join(__dirname, '../../themes/moon-paper.ts'), 'utf8')
    const darkBrandFill = moonPaperSource.match(/dark:\s*\{[\s\S]*?'background-brand-primary':\s*'(#[0-9a-f]{6})'/i)?.[1]
    if (!darkBrandFill) throw new Error('Missing Moonlit Paper dark background-brand-primary token')
    expect(contrastRatio('#ffffff', darkBrandFill)).toBeGreaterThanOrEqual(4.5)
    expect(flowStyles).toMatch(
      /\.yachiyo-bottom-nav-item\[data-active=["']true["']\]\s*\{[^}]*color:\s*var\(--flow-nav-active-label\);/s
    )
  })

  it('refracts the backdrop without reviving the legacy theme cascade', () => {
    expect(flowStyles).toMatch(/backdrop-filter:\s*var\(--flow-full-frost\)\s+url\(["']#yachiyo-flow-nav-refraction["']\)/)
    expect(flowStyles).toMatch(/backdrop-filter:\s*var\(--flow-full-frost\)\s+url\(["']#yachiyo-flow-control-refraction["']\)/)
    expect(flowStyles).toMatch(/backdrop-filter:\s*var\(--flow-full-frost\)\s+url\(["']#yachiyo-flow-composer-refraction["']\)/)
    expect(shellStyles).not.toMatch(/data-yachiyo-appearance=["']liquid-glass["']/)
    expect(shellStyles).not.toMatch(/\.yachiyo-mobile-shell\s+\.rounded-(?:md|xl)/)
  })

  it('ships all light and dark environments within the APK budget', () => {
    const environmentRoot = path.join(assetRoot, 'environments')
    const opticsRoot = path.join(assetRoot, 'optics')
    const environmentFiles = fs.readdirSync(environmentRoot).filter((name) => name.endsWith('.webp'))
    const allFiles = [
      ...environmentFiles.map((name) => path.join(environmentRoot, name)),
      ...fs.readdirSync(opticsRoot).map((name) => path.join(opticsRoot, name)),
    ]

    expect(environmentFiles).toHaveLength(8)
    for (const filename of environmentFiles) {
      expect(fs.statSync(path.join(environmentRoot, filename)).size).toBeLessThanOrEqual(250 * 1024)
    }
    expect(allFiles.reduce((total, filename) => total + fs.statSync(filename).size, 0)).toBeLessThanOrEqual(
      3 * 1024 * 1024
    )
  })

  it('reserves floating header and navigation clearance for settings and plugin content', () => {
    expect(flowStyles).toMatch(
      /\.yachiyo-settings-detail\s*{[^}]*padding-top:\s*calc\(var\(--flow-header-height\) \+ 10px\);[^}]*padding-bottom:\s*calc\(var\(--flow-nav-height\) \+ 12px\);/s
    )
    expect(flowStyles).toMatch(
      /\.yachiyo-plugin-page-host\s*{[^}]*padding-top:\s*calc\(var\(--flow-header-height\) \+ 18px\);[^}]*padding-bottom:\s*calc\(var\(--flow-nav-height\) \+ 32px\);/s
    )
  })

  it('keeps pager chrome visible and reserves navigation clearance below the chat composer', () => {
    const narrowStyles = sectionBetween('@media (max-width: 440px)', '@media (forced-colors: active)')

    expect(narrowStyles).toContain('.yachiyo-mobile-title-meta')
    expect(narrowStyles).not.toMatch(/\.yachiyo-mobile-title span\s*,/)
    expect(shellStyles).not.toMatch(/\.yachiyo-mobile-title span\s*\{[^}]*display:\s*none;/s)
    expect(inputBoxSource.match(/className="yachiyo-mobile-input-box-root shrink-0"/g)).toHaveLength(2)
    expect(flowStyles).toMatch(
      /\.yachiyo-mobile-shell \.yachiyo-mobile-input-box-root\s*\{[^}]*padding-bottom:\s*calc\(var\(--flow-nav-height\) \+ 16px\) !important;/s
    )
    expect(flowStyles).toMatch(
      /\.yachiyo-mobile-shell\s+\.yachiyo-task-composer\s+\.yachiyo-mobile-input-box-root\s*\{[^}]*padding-bottom:\s*0 !important;/s
    )
  })

  it('keeps critical absolute layout compatible with Android 11 WebView', () => {
    expect(viteConfigSource).toContain("cssTarget: isMobile ? 'chrome83' : undefined")
    const mobileContentRule = flowStyles.match(/\.yachiyo-mobile-content\s*\{([^}]*)\}/s)?.[1] ?? ''
    const mainTabPageRule = shellStyles.match(/\.yachiyo-main-tab-page\s*\{([^}]*)\}/s)?.[1] ?? ''
    const bottomNavRule = flowStyles.match(/\.yachiyo-bottom-nav\s*\{([^}]*)\}/s)?.[1] ?? ''

    expect(mobileContentRule).toMatch(/top:\s*0;[\s\S]*right:\s*0;[\s\S]*bottom:\s*0;[\s\S]*left:\s*0;/)
    expect(mainTabPageRule).toMatch(/top:\s*0;[\s\S]*right:\s*0;[\s\S]*bottom:\s*0;[\s\S]*left:\s*0;/)
    expect(bottomNavRule).toMatch(/top:\s*auto;[\s\S]*right:\s*0;[\s\S]*bottom:\s*0;[\s\S]*left:\s*0;/)
    expect(mobileContentRule).not.toMatch(/(?:^|\s)inset\s*:/)
    expect(mainTabPageRule).not.toMatch(/(?:^|\s)inset\s*:/)
    expect(bottomNavRule).not.toMatch(/(?:^|\s)inset\s*:/)
  })

  it('keeps the Releases action as a low-emphasis inline action instead of stacked glass', () => {
    const classIndex = workspaceSource.indexOf('className="yachiyo-about-release-action"')
    const actionStart = workspaceSource.lastIndexOf('<UnstyledButton', classIndex)
    const actionEnd = workspaceSource.indexOf('</UnstyledButton>', classIndex)

    expect(classIndex).toBeGreaterThanOrEqual(0)
    expect(actionStart).toBeGreaterThanOrEqual(0)
    expect(actionEnd).toBeGreaterThan(actionStart)

    const releaseAction = workspaceSource.slice(actionStart, actionEnd + '</UnstyledButton>'.length)
    expect(releaseAction).not.toMatch(/<Button\b/)
    expect(releaseAction).not.toContain('variant="light"')
    expect(releaseAction).toContain("aria-label={String(t('查看 Releases'))}")
    expect(releaseAction).toContain('<IconExternalLink')
    expect(releaseAction).toContain('needCheckUpdate ? YACHIYO_LATEST_RELEASE_URL : YACHIYO_RELEASES_URL')
    expect(shellStyles).toMatch(
      /\.yachiyo-status-value \.yachiyo-about-release-action\s*{[^}]*min-height:\s*44px;[^}]*border-radius:\s*var\(--yachiyo-r-pill\);[^}]*background:\s*transparent;[^}]*box-shadow:\s*none;/s
    )
    expect(flowStyles).toMatch(
      /\.yachiyo-about-release-action\s*{[^}]*color:\s*var\(--flow-blue\);[^}]*background:\s*transparent;[^}]*box-shadow:\s*none;/s
    )
  })

  it('removes every theme material effect in reduced quality via root CSS tokens', () => {
    const reducedStyles = sectionBetween(
      '/* Balanced retains stable blur; reduced turns off blur, sheen, and bevel rims via root tokens. */',
      '@supports not ((backdrop-filter: blur(1px))'
    )

    for (const token of [
      '--flow-chrome-fill',
      '--flow-control-fill',
      '--flow-popover-fill',
      '--flow-sheet-fill',
      '--flow-group-fill',
      '--flow-content-fill',
    ]) {
      expect(reducedStyles, `${token} must retain a translucent no-blur fallback`).toMatch(
        new RegExp(`${token}: rgba\\(\\d+, \\d+, \\d+, 0\\.\\d+\\);`)
      )
    }
    expect(reducedStyles).toContain('--flow-glass-backdrop: none;')
    expect(reducedStyles).toContain('--flow-panel-backdrop: none;')
    expect(reducedStyles).toContain('--flow-full-frost: none;')
    expect(reducedStyles).toContain('--flow-full-popover-frost: none;')
    expect(reducedStyles).toContain('--flow-glass-sheen: none;')
    expect(reducedStyles).toContain('--flow-rim-display: none;')
    expect(reducedStyles).not.toMatch(/\[data-yachiyo-liquid-glass-quality=['"]reduced['"]\]\s+body \*/)
    expect(reducedStyles).toMatch(
      /\[data-yachiyo-liquid-glass-quality=['"]reduced['"]\]\s*\.yachiyo-bottom-nav-lens-inner,[\s\S]*?background:\s*var\(--flow-control-fill\);/s
    )
    expect(reducedStyles).not.toMatch(/url\(["']#yachiyo-flow-/)
    expect(reducedStyles).toMatch(
      /\.yachiyo-flow-environment-image\s*\{[^}]*filter:\s*none !important;[^}]*transform:\s*none !important;/s
    )
  })

  it('keeps portrait and landscape layouts within the safe-area chrome contract', () => {
    const landscapeStart = flowStyles.indexOf('@media (orientation: landscape)')
    const landscapeStyles = flowStyles.slice(landscapeStart)
    expect(landscapeStart).toBeGreaterThanOrEqual(0)
    expect(landscapeStyles).toContain('.yachiyo-bottom-nav')
    expect(landscapeStyles).toContain('right: max(0px, var(--mobile-safe-area-inset-right, 0px))')
    expect(landscapeStyles).toContain('left: max(0px, var(--mobile-safe-area-inset-left, 0px))')
    // The tall portrait target (1440×3200) uses the same absolute content
    // contract; this prevents the fixed chrome from participating in layout
    // regardless of viewport height.
    expect(flowStyles).toMatch(
      /\.yachiyo-mobile-content\s*\{[^}]*position:\s*absolute;[^}]*top:\s*0;[^}]*right:\s*0;[^}]*bottom:\s*0;[^}]*left:\s*0;/s
    )
    expect(flowStyles).toMatch(/@media \(orientation: landscape\) and \(max-height: 540px\)/)
  })

  it('lets transparency, contrast, and forced-color preferences override full-quality refraction', () => {
    const preferenceStyles = sectionBetween(
      '/* Accessibility preferences override full-quality SVG displacement and ordinary blur via root tokens. */',
      '@media (prefers-reduced-motion: reduce)'
    )

    expect(preferenceStyles).toContain('(prefers-reduced-transparency: reduce)')
    expect(preferenceStyles).toContain('(prefers-contrast: more)')
    expect(preferenceStyles).toContain('(forced-colors: active)')
    expect(preferenceStyles).toContain('--flow-glass-backdrop: none;')
    expect(preferenceStyles).toContain('--flow-panel-backdrop: none;')
    expect(preferenceStyles).toContain('--flow-rim-display: none;')
    for (const selector of fullRefractionSelectors) {
      expect(
        preferenceStyles.replace(/\s+/g, ' '),
        `${selector} must override full-quality SVG displacement under accessibility preferences`
      ).toContain(selector)
    }
    expect(preferenceStyles).toMatch(/backdrop-filter:\s*none !important;/)
    expect(preferenceStyles).toMatch(/filter:\s*none !important;/)
    expect(preferenceStyles).toContain('--flow-glass-ring-chrome: inset 0 0 0 2px var(--flow-text-secondary);')
    expect(preferenceStyles).toContain('border: 2px solid var(--flow-text-secondary);')
  })

  it('uses system colors for every material in forced-colors mode', () => {
    const forcedColorStyles = sectionBetween('@media (forced-colors: active)', '@media (orientation: landscape)')

    expect(forcedColorStyles).toContain('--flow-chrome-fill: Canvas;')
    expect(forcedColorStyles).toContain('--flow-text: CanvasText;')
    for (const selector of forcedColorSelectors) {
      expect(forcedColorStyles.replace(/\s+/g, ' '), `${selector} must use forced system colors`).toContain(selector)
    }
    expect(forcedColorStyles).toContain('border: 1px solid CanvasText !important;')
    expect(forcedColorStyles).toContain('color: CanvasText !important;')
    expect(forcedColorStyles).toContain('background: Canvas !important;')
    expect(forcedColorStyles).toContain('forced-color-adjust: auto;')
  })

  it('uses Glisse bezel displacement maps, opposing diagonal rims, and zero glass-on-glass', () => {
    expect(flowEnvironmentSource).toContain('compact-capsule-displacement.png')
    expect(flowEnvironmentSource).toContain('compact-circle-displacement.png')
    expect(flowEnvironmentSource).toContain('compact-rounded-rect-displacement.png')
    expect(flowEnvironmentSource).not.toContain('-normal.png')
    expect(assetGeneratorSource).toContain('displacement[offset + 3] = 255')
    expect(flowStyles).toContain('--flow-rim-gradient:')
    expect(flowStyles).toContain('@supports ((mask-composite: exclude) or (-webkit-mask-composite: xor))')
    expect(flowStyles).toContain('mask-composite: exclude')
    expect(flowStyles).toContain('-webkit-mask-composite: xor')
    expect(flowStyles).toContain('--flow-full-frost:')
    expect(flowStyles).toContain('--flow-full-popover-frost:')
    expect(flowStyles).not.toContain('background-size: 100% 100vh')
    expect(flowStyles).not.toContain('data-mantine-color-scheme="dark"')
    expect(flowStyles).toMatch(/\.yachiyo-settings-stack-page[\s\S]*?background:\s*transparent;/)
    expect(flowStyles).toMatch(
      /\[data-yachiyo-liquid-glass-quality="full"\]\s+\.yachiyo-bottom-nav-grid,[\s\S]*?\.yachiyo-mobile-conversation-tools,[\s\S]*?backdrop-filter:\s*var\(--flow-full-frost\)\s+url\("#yachiyo-flow-nav-refraction"\)/s
    )
    expect(flowStyles).toMatch(
      /\[data-yachiyo-liquid-glass-quality="full"\]\s+\.yachiyo-chat-composer-surface,[\s\S]*?\.yachiyo-agent-disclosure,[\s\S]*?backdrop-filter:\s*var\(--flow-full-frost\)\s+url\("#yachiyo-flow-composer-refraction"\)/s
    )
    expect(flowStyles).toMatch(
      /\.yachiyo-bottom-nav\[data-transitioning="true"\]\s+\.yachiyo-bottom-nav-grid\s*\{[^}]*backdrop-filter:\s*var\(--flow-glass-backdrop\);/s
    )
    expect(flowStyles).not.toMatch(/\[data-yachiyo-liquid-glass-quality="full"\]\s+\.yachiyo-bottom-nav-lens/)
    expect(flowStyles).toMatch(/@media \(prefers-contrast: more\)[\s\S]*?\.yachiyo-glass-quality-option\[data-active="true"\]/)
    expect(flowStyles).toMatch(/@media \(forced-colors: active\)[\s\S]*?\.yachiyo-glass-quality-option\[data-active="true"\]/)
  })

  it('unlocks Chromium Backdrop Root, preserves compact buttons, and fixes Block/index/interactive contrast traps', () => {
    const pagerRule = shellStyles.match(/\.yachiyo-main-tab-pager\s*\{([^}]*)\}/s)?.[1] ?? ''
    expect(pagerRule).not.toContain('isolation: isolate')
    expect(flowStyles).not.toMatch(/rgba\(var\(--flow-env-rgb\),\s*0\.5[0-9]\)/)
    expect(flowStyles).not.toMatch(
      /html\[data-yachiyo-appearance="flow-glass"\] \.mantine-Button-root,\s*html\[data-yachiyo-appearance="flow-glass"\] \.mantine-ActionIcon-root\s*\{\s*min-height:\s*44px;\s*\}/s
    )
    expect(flowStyles).toContain('html[data-theme="dark"] .yachiyo-theme-card-preview-flow')
    expect(flowStyles).toContain('.yachiyo-chat-composer-wrapper')
    expect(flowStyles).toContain('--flow-glass-sheen:')
    expect(blockStyles).not.toContain('corner-shape:')
    expect(blockStyles).toContain('html[data-yachiyo-appearance="flow-glass"]:not([data-theme="dark"]) .bubble-user-msg .msg-content a')
    expect(indexStyles).toContain('html[data-theme="dark"] a:not([class])')
    expect(indexStyles).toContain('html[data-theme="light"] a:not([class])')
    expect(interactiveStyles).not.toContain('#b64278')
    expect(interactiveStyles).not.toContain('--chatbox-color-brand')
    const entry = fs.readFileSync(path.join(__dirname, '../../index.html'), 'utf8')
    expect(entry).toContain('<meta name="theme-color" content="#ecf1f8" />')
    expect(entry).toContain('meta[name="theme-color"]')
  })

  it('eliminates per-token blur GPU traps, theme-switch jank, neon blobs, 3-box code nesting, and Chromium 87+ logical properties', () => {
    const tokenKeyframes = sectionBetween('@keyframes yachiyo-stream-token-materialize', '@keyframes yachiyo-stream-token-reduced')
    expect(tokenKeyframes).not.toContain('filter:')
    expect(flowStyles).toMatch(/html\[data-theme-switch="swap"\] \*[\s\S]*?transition:\s*none !important;/)
    expect(flowStyles).toContain('contain: layout style;')
    expect(flowStyles).toContain('contain: layout paint style;')
    // No 4-corner neon pink/purple env glow blobs.
    expect(flowStyles).not.toContain('rgba(248, 118, 158')
    expect(flowStyles).not.toContain('rgba(250, 72, 122')
    expect(flowStyles).not.toContain('rgba(146, 98, 242')
    // Semantic code card owns the single outer surface (no 3-box .shiki-code-wrapper override).
    expect(flowStyles).toContain('.yachiyo-code-card .shiki-code-wrapper')
    expect(flowStyles).toContain('--yachiyo-code-surface: var(--flow-content-fill);')
    // Keep !important disciplined instead of bloated cascade overrides.
    const importantCount = (flowStyles.match(/!important/g) ?? []).length
    expect(importantCount).toBeLessThanOrEqual(50)
    // Zero Chromium 87+ logical shorthand properties in owned Android stylesheets.
    for (const [label, styles] of [
      ['flow-glass.css', flowStyles],
      ['android-app-shell.css', shellStyles],
      ['globals.css', globalStyles],
    ] as const) {
      expect(styles, `${label} must not use Chromium 87+ logical padding/margin properties`).not.toMatch(
        /(?:padding|margin)-(?:inline|block)(?:-start|-end)?\s*:/
      )
    }
    expect(shellStyles).not.toContain('background: #f2f2f7')
    expect(shellStyles).not.toContain('background: #121316')
    expect(flowStyles).not.toMatch(/\.yachiyo-live2d-picker-modal\s*\{[^}]*backdrop-filter:[^;]*!important/s)
  })

  it('keeps message clearances scoped to flow-glass, per-row bars blur-free, and Android 11 fallbacks intact', () => {
    expect(flowStyles).toMatch(
      /\.yachiyo-message-list-header-clearance,\s*\.yachiyo-message-list-footer-clearance\s*\{[^}]*height:\s*0;[^}]*min-height:\s*0;/s
    )
    expect(flowStyles).toMatch(
      /html\[data-yachiyo-appearance="flow-glass"\]\s+\.yachiyo-message-list-header-clearance\s*\{[^}]*height:\s*var\(--yachiyo-message-header-clearance/s
    )
    expect(flowStyles).toMatch(
      /html\[data-yachiyo-appearance="flow-glass"\]\s+\.yachiyo-message-list-footer-clearance\s*\{[^}]*height:\s*var\(--yachiyo-message-footer-clearance/s
    )
    expect(flowStyles).not.toContain('.yachiyo-message-action-bar::after')
    const actionBarRule =
      flowStyles.match(/html\[data-yachiyo-appearance="flow-glass"\]\s+\.yachiyo-message-action-bar\s*\{([^}]*)\}/s)?.[1] ?? ''
    expect(actionBarRule).toContain('background-color: var(--flow-content-fill) !important;')
    expect(actionBarRule).not.toContain('backdrop-filter')
    expect(flowStyles).toMatch(
      /\.yachiyo-scroll-to-bottom\s*\{[^}]*overflow:\s*hidden;[^}]*background-color:\s*var\(--flow-control-fill\) !important;\s*background-image:\s*var\(--flow-glass-sheen\) !important;/s
    )
    expect(flowStyles).toMatch(
      /\.yachiyo-scroll-jump-pill\s*\{[^}]*overflow:\s*hidden;[^}]*background-color:\s*var\(--flow-chrome-fill\) !important;\s*background-image:\s*var\(--flow-glass-sheen\) !important;/s
    )
    expect(shellStyles).not.toMatch(/\.yachiyo-status-row[^{]*:is\(/)

    // Every color-mix() declaration in Flow Glass and interactive layout must have an immediate plain fallback for Chromium 83.
    for (const [label, styles] of [
      ['flow-glass.css', flowStyles],
      ['interactive-layout.css', interactiveStyles],
    ] as const) {
      const stripped = styles.replace(/\/\*[\s\S]*?\*\//g, '')
      for (const blockMatch of stripped.matchAll(/\{([^{}]+)\}/g)) {
        const declarations = blockMatch[1]
          .split(';')
          .map((item) => item.trim())
          .filter(Boolean)
        for (let index = 0; index < declarations.length; index += 1) {
          const decl = declarations[index]
          if (!decl.includes('color-mix(')) continue
          const prop = decl.split(':')[0]?.trim()
          const prev = declarations[index - 1]
          expect(
            prev && prev.split(':')[0]?.trim() === prop && !prev.includes('color-mix('),
            `${label}: ${decl} must be immediately preceded by a plain Chromium 83 fallback for "${prop}"`
          ).toBe(true)
        }
      }
    }
  })

  it('harmonizes native Android 13+ AGSL optical rims without double borders or Chromium 83 regressions', () => {
    const agslSection = sectionBetween(
      '/* Android 13+ native AGSL hardware coordination:',
      '/* Balanced retains stable blur; reduced turns off blur, sheen, and bevel rims via root tokens. */'
    )

    expect(agslSection).toContain(
      'html[data-yachiyo-appearance="flow-glass"][data-yachiyo-liquid-glass-hardware="hardware-agsl"]'
    )
    expect(agslSection).toContain(
      'html[data-yachiyo-appearance="flow-glass"][data-theme="dark"][data-yachiyo-liquid-glass-hardware="hardware-agsl"]'
    )
    expect(agslSection).toContain('--flow-agsl-ring-chrome:')
    expect(agslSection).toContain('--flow-agsl-ring-control:')
    expect(agslSection).toContain('[data-yachiyo-native-glass-regions="active"]')
    for (const selector of [
      '.yachiyo-bottom-nav-grid::after',
      '.yachiyo-chat-composer-surface::after',
      '.yachiyo-task-composer-panel::after',
      '.yachiyo-mobile-conversation-tools::after',
      '.yachiyo-agent-disclosure::after',
    ]) {
      expect(agslSection).toContain(selector)
    }
    // Untracked overlays/sheets keep their CSS bevel rings.
    expect(agslSection).not.toContain('.mantine-Modal-content::after')
    expect(agslSection).not.toContain('.mantine-Menu-dropdown::after')
    // Strict Chromium 83 safety: zero :is(), :where(), multi-arg :not(), inset:, or color-mix().
    expect(agslSection).not.toMatch(/:(?:is|where)\(/)
    expect(agslSection).not.toMatch(/:not\([^)]*,[^)]*\)/)
    expect(agslSection).not.toMatch(/(?:^|[;\s])inset\s*:/m)
    expect(agslSection).not.toContain('color-mix(')
  })

  it('ships live ThemeCenter optical previews and keeps moon-paper.css unified and Chromium 83 safe', () => {
    const moonPaperStyles = fs.readFileSync(path.join(__dirname, '../../themes/moon-paper.css'), 'utf8')
    expect(flowStyles).toContain('.yachiyo-glass-live-stage')
    expect(flowStyles).toContain('.yachiyo-glass-live-stage[data-quality="full"] .yachiyo-glass-specimen-pill')
    expect(flowStyles).toContain('.yachiyo-glass-live-stage[data-quality="reduced"] .yachiyo-glass-specimen-pill')
    expect(moonPaperStyles).toContain(
      "html[data-theme='dark'] .yachiyo-theme-preset[data-material='moon'] .yachiyo-preset-sample"
    )
    expect(moonPaperStyles).toContain("html[data-yachiyo-appearance='moon-paper'] .yachiyo-adaptive-sheet")
    expect(moonPaperStyles).toContain("html[data-yachiyo-appearance='moon-paper'] .yachiyo-mobile-model-sheet")
    expect(moonPaperStyles).not.toMatch(/:(?:is|where)\(/)
    expect(moonPaperStyles).not.toMatch(/(?:^|[;\s])inset(?:-inline|-block)?(?:-start|-end)?\s*:/m)
    expect(moonPaperStyles).not.toMatch(/(?:padding|margin)-(?:inline|block)(?:-start|-end)?\s*:/)

    // Every color-mix() in moon-paper.css must also be preceded by a plain Chromium 83 fallback.
    const stripped = moonPaperStyles.replace(/\/\*[\s\S]*?\*\//g, '')
    for (const blockMatch of stripped.matchAll(/\{([^{}]+)\}/g)) {
      const declarations = blockMatch[1]
        .split(';')
        .map((item) => item.trim())
        .filter(Boolean)
      for (let index = 0; index < declarations.length; index += 1) {
        const decl = declarations[index]
        if (!decl.includes('color-mix(')) continue
        const prop = decl.split(':')[0]?.trim()
        const prev = declarations[index - 1]
        expect(
          prev && prev.split(':')[0]?.trim() === prop && !prev.includes('color-mix('),
          `moon-paper.css: ${decl} must be immediately preceded by a plain Chromium 83 fallback for "${prop}"`
        ).toBe(true)
      }
    }
  })
})
