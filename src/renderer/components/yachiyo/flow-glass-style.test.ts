import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const flowStyles = fs.readFileSync(path.join(__dirname, 'flow-glass.css'), 'utf8')
const shellStyles = fs.readFileSync(path.join(__dirname, 'android-app-shell.css'), 'utf8')
const moonPaperStyles = fs.readFileSync(path.join(__dirname, '../../themes/moon-paper.css'), 'utf8')
const settingsStyles = fs.readFileSync(path.join(__dirname, '../settings/settings.css'), 'utf8')
const shikiStyles = fs.readFileSync(path.join(__dirname, '../shiki-code.css'), 'utf8')
const adaptiveClusterStyles = fs.readFileSync(path.join(__dirname, 'adaptive-action-cluster.css'), 'utf8')
const modelSheetStyles = fs.readFileSync(
  path.join(__dirname, '../ModelSelector/mobile-model-selector.css'),
  'utf8'
)
const globalStyles = fs.readFileSync(path.join(__dirname, '../../static/globals.css'), 'utf8')
const indexStyles = fs.readFileSync(path.join(__dirname, '../../static/index.css'), 'utf8')
const blockStyles = fs.readFileSync(path.join(__dirname, '../../static/Block.css'), 'utf8')
const flowEnvironmentSource = fs.readFileSync(path.join(__dirname, 'AndroidFlowGlassEnvironment.tsx'), 'utf8')
const adaptiveSelectSource = fs.readFileSync(path.join(__dirname, '../AdaptiveSelect.tsx'), 'utf8')
const actionMenuSource = fs.readFileSync(path.join(__dirname, '../ActionMenu.tsx'), 'utf8')
const adaptiveModalSource = fs.readFileSync(path.join(__dirname, '../common/AdaptiveModal.tsx'), 'utf8')
const mobileMotionSource = fs.readFileSync(path.join(__dirname, 'mobile-motion.ts'), 'utf8')
const assetGeneratorSource = fs.readFileSync(
  path.join(__dirname, '../../../../scripts/generate-liquid-glass-assets.mjs'),
  'utf8'
)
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

function assertChromium83ColorMixFallbacks(label: string, styles: string) {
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

function assertChromium83DvhFallbacks(label: string, styles: string) {
  const stripped = styles.replace(/\/\*[\s\S]*?\*\//g, '')
  for (const blockMatch of stripped.matchAll(/\{([^{}]+)\}/g)) {
    const declarations = blockMatch[1]
      .split(';')
      .map((item) => item.trim())
      .filter(Boolean)
    for (let index = 0; index < declarations.length; index += 1) {
      const decl = declarations[index]
      if (!decl.includes('dvh')) continue
      const prop = decl.split(':')[0]?.trim()
      const prev = declarations[index - 1]
      expect(
        prev && prev.split(':')[0]?.trim() === prop && prev.includes('vh') && !prev.includes('dvh'),
        `${label}: ${decl} must be immediately preceded by a vh fallback for "${prop}"`
      ).toBe(true)
    }
  }
}

const fullRefractionSelectors = [
  '.yachiyo-bottom-nav-grid',
  '.yachiyo-mobile-conversation-tools',
  '.yachiyo-scroll-jump-pill',
  '.yachiyo-scroll-to-bottom',
  '.yachiyo-interactive-header .mantine-ActionIcon-root',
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
  '.yachiyo-mobile-header',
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
  '.yachiyo-settings-panel',
  '.yachiyo-theme-card',
  '.yachiyo-adaptive-surface',
  '.yachiyo-mobile-model-surface',
  '.yachiyo-live2d-picker-modal',
  '.yachiyo-live2d-move-panel',
  '.yachiyo-scroll-to-bottom',
  '.yachiyo-scroll-jump-pill',
  '.yachiyo-message-action-bar',
  '.yachiyo-select-trigger',
  '.yachiyo-select-dropdown',
]

function sectionBetween(start: string, end: string) {
  const startIndex = flowStyles.indexOf(start)
  const endIndex = flowStyles.indexOf(end, startIndex + start.length)

  expect(startIndex).toBeGreaterThanOrEqual(0)
  expect(endIndex).toBeGreaterThan(startIndex)
  return flowStyles.slice(startIndex, endIndex)
}

describe('Flow Glass & Shared Mobile Design System contracts', () => {
  it('starts with reduced materials before React applies the user quality preference', () => {
    const entry = fs.readFileSync(path.join(__dirname, '../../index.html'), 'utf8')
    expect(entry).toMatch(/<html\s+data-yachiyo-liquid-glass-quality="reduced">/)
    expect(entry).toContain('setAttribute("data-yachiyo-corners", "round")')
    expect(entry).not.toContain('supportsSquircle')
  })

  it('exports unified continuous-motion spring presets and layout IDs in mobile-motion.ts', () => {
    expect(mobileMotionSource).toContain('export const SPRING_SNAPPY')
    expect(mobileMotionSource).toContain('stiffness: 430')
    expect(mobileMotionSource).toContain('damping: 28')
    expect(mobileMotionSource).toContain('mass: 0.85')
    expect(mobileMotionSource).toContain('export const SPRING_SHEET')
    expect(mobileMotionSource).toContain('export const SPRING_GENTLE')
    expect(mobileMotionSource).toContain('export const REDUCED_TRANSITION')
    expect(mobileMotionSource).toContain('export const LAYOUT_IDS')
    expect(mobileMotionSource).toContain('yachiyo-bottom-nav-pill')
  })

  it('shares 100% theme-independent shell geometry across Flow Glass and Moonlit Paper with zero misalignment', () => {
    expect(flowStyles).toContain('--yachiyo-header-bar-height: 56px;')
    expect(flowStyles).toContain('--yachiyo-header-height: calc(var(--yachiyo-header-bar-height) + var(--mobile-safe-area-inset-top, 0px));')
    expect(flowStyles).toContain('--yachiyo-dock-bar-height: 64px;')
    expect(flowStyles).toContain('--yachiyo-dock-height:')
    expect(flowStyles).toContain('--flow-header-height: var(--yachiyo-header-height);')
    expect(flowStyles).toContain('--flow-nav-height: var(--yachiyo-dock-height);')
    expect(flowStyles).toContain('--flow-composer-height: 116px;')

    // Moonlit Paper MUST NEVER zero out shared header/dock heights or diverge into flex layout.
    expect(moonPaperStyles).not.toContain('--flow-header-height: 0px')
    expect(moonPaperStyles).not.toContain('--flow-nav-height: 0px')
    expect(moonPaperStyles).toMatch(/\.yachiyo-mobile-content\s*\{[^}]*position:\s*absolute;[^}]*top:\s*0;[^}]*right:\s*0;[^}]*bottom:\s*0;[^}]*left:\s*0;/s)
    expect(moonPaperStyles).toMatch(/\.yachiyo-mobile-header\s*\{[^}]*min-height:\s*var\(--yachiyo-header-height\);/s)
    expect(moonPaperStyles).toMatch(/\.yachiyo-bottom-nav\s*\{[^}]*position:\s*absolute;[^}]*min-height:\s*var\(--yachiyo-dock-height\);/s)
    expect(moonPaperStyles).toMatch(/\.yachiyo-message-list-header-clearance\s*\{[^}]*height:\s*var\(--yachiyo-message-header-clearance/s)
    expect(moonPaperStyles).toMatch(/\.yachiyo-settings-detail\s*\{[^}]*padding-top:\s*calc\(var\(--yachiyo-header-height\) \+ 10px\);/s)
    expect(moonPaperStyles).toMatch(
      /html\[data-yachiyo-appearance='moon-paper'\] \.coding-tab-preview\s*\{[^}]*min-height:\s*100%;/s
    )
    expect(moonPaperStyles).toContain(".assistant-msg .inline-block.max-w-full:not(.border-chatbox-border-error)")
    expect(moonPaperStyles).toMatch(/\.yachiyo-live-transcript\s*\{[^}]*bottom:\s*var\(--interactive-stage-bottom/s)
    expect(moonPaperStyles).toMatch(
      /html\[data-yachiyo-appearance='moon-paper'\]\[data-theme='dark'\] \.yachiyo-bottom-nav-lens-inner\s*\{[^}]*rgba\(241, 172, 164, 0\.28\)/s
    )
    expect(flowStyles).toContain('html[data-yachiyo-appearance][data-yachiyo-keyboard="open"] .yachiyo-onboarding')
    expect(flowStyles).toMatch(
      /@media \(orientation:\s*landscape\) and \(max-height:\s*540px\)\s*\{[\s\S]*?html\[data-yachiyo-appearance\] \.yachiyo-agent-header-controls\s*\{\s*display:\s*none;\s*\}/
    )

    // User bubble alignment & padding are theme-shared (never Flow Glass only).
    expect(flowStyles).not.toContain('html[data-yachiyo-appearance="flow-glass"] .yachiyo-android-user-message')
    expect(flowStyles).toMatch(/^\.yachiyo-android-user-message > \.mantine-Flex-root\s*\{\s*justify-content:\s*flex-end;\s*\}/m)
    expect(flowStyles).toMatch(/^\.yachiyo-android-user-message \.inline-block\.max-w-full\s*\{[^}]*padding:\s*9px 14px;/m)

    // Compact <=440px header tightening applies to both themes while preserving develop header subtitle/status dot.
    expect(flowStyles).toMatch(
      /@media \(max-width:\s*440px\)\s*\{[\s\S]*?html\[data-yachiyo-appearance\] \.yachiyo-mobile-header:not\(\[data-shell-tab="develop"\]\) \.yachiyo-mobile-title-meta/
    )

    // Interactive Live2D layout is 100% owned by interactive-layout.css (zero layout overrides in theme sheets).
    expect(flowStyles).not.toMatch(/html\[data-yachiyo-appearance="flow-glass"\] \.yachiyo-interactive-controls\s*\{/)
    expect(flowStyles).not.toMatch(/html\[data-yachiyo-appearance="flow-glass"\] \.yachiyo-live2d-move-panel\s*\{\s*bottom:/)
    expect(flowStyles).not.toMatch(/html\[data-yachiyo-appearance="flow-glass"\] \.yachiyo-live2d-stage\s*\{/)
    expect(moonPaperStyles).not.toMatch(/\.yachiyo-interactive-response\s*\{/)
    expect(moonPaperStyles).not.toMatch(/\.yachiyo-interactive-controls\s*\{/)
    expect(moonPaperStyles).not.toMatch(/\.yachiyo-live2d-stage\s*\{/)
    expect(flowStyles).toContain('[data-glass="chrome"]:not(.yachiyo-live2d-action-toggle)::after')
    expect(flowStyles).not.toMatch(/\[data-glass="chrome"\][^{]*\{[^}]*position:\s*relative;/s)
    expect(flowStyles).not.toMatch(/\[data-glass="sheet"\][^{]*\{[^}]*position:\s*relative;/s)
  })

  it('uses a fixed full-width frosted glass header for non-interactive tabs and reserves transparent stage for interactive', () => {
    const headerRule =
      flowStyles.match(/html\[data-yachiyo-appearance="flow-glass"\] \.yachiyo-mobile-header\s*\{([^}]*)\}/s)?.[1] ?? ''
    expect(headerRule).toContain('min-height: var(--yachiyo-header-height);')
    expect(headerRule).toContain('background-color: var(--flow-header-fill);')
    expect(headerRule).toContain('backdrop-filter: var(--flow-header-backdrop);')
    expect(headerRule).toContain('pointer-events: auto;')

    const interactiveHeaderRule =
      flowStyles.match(
        /html\[data-yachiyo-appearance="flow-glass"\] \.yachiyo-mobile-header\[data-shell-tab="interactive"\]\s*\{([^}]*)\}/s
      )?.[1] ?? ''
    expect(interactiveHeaderRule).toContain('background-color: transparent;')
    expect(interactiveHeaderRule).toContain('backdrop-filter: none;')

    // Settings header must NOT be forced transparent.
    expect(flowStyles).not.toContain('.yachiyo-mobile-header[data-shell-tab="settings"]')

    // Conversation tools capsule keeps inner ActionIcons transparent, avoids nested blur inside header,
    // aligns padding: 0 across both themes, and elevates new-topic brand accent specificity (#468, #505 P1-1).
    expect(flowStyles).toMatch(
      /html\[data-yachiyo-appearance="flow-glass"\] \.yachiyo-mobile-conversation-tools\s*\{[^}]*padding:\s*0;[^}]*backdrop-filter:\s*none;/s
    )
    expect(flowStyles).not.toContain('.yachiyo-mobile-conversation-tools::after')
    expect(flowStyles).not.toMatch(/\[data-yachiyo-liquid-glass-quality="full"\] \.yachiyo-mobile-conversation-tools/)
    expect(flowStyles).toMatch(
      /html\[data-yachiyo-appearance="flow-glass"\] \.yachiyo-mobile-header:not\(\[data-shell-tab="interactive"\]\) \.yachiyo-mobile-conversation-tools \.mantine-ActionIcon-root,\s*html\[data-yachiyo-appearance="flow-glass"\]\[data-theme="dark"\] \.yachiyo-mobile-header:not\(\[data-shell-tab="interactive"\]\) \.yachiyo-mobile-conversation-tools \.mantine-ActionIcon-root\s*\{[^}]*background:\s*transparent;/s
    )
    expect(flowStyles).toMatch(
      /html\[data-yachiyo-appearance="flow-glass"\] \.yachiyo-mobile-header:not\(\[data-shell-tab="interactive"\]\) \.yachiyo-mobile-conversation-tools \.yachiyo-mobile-header-new-topic/
    )
    expect(moonPaperStyles).toMatch(
      /html\[data-yachiyo-appearance='moon-paper'\] \.yachiyo-mobile-conversation-tools\s*\{[^}]*padding:\s*0;[^}]*background:\s*transparent;[^}]*box-shadow:\s*none;/s
    )
    expect(moonPaperStyles).toMatch(
      /html\[data-yachiyo-appearance='moon-paper'\] \.yachiyo-mobile-header:not\(\[data-shell-tab='interactive'\]\) \.yachiyo-mobile-conversation-tools \.mantine-ActionIcon-root\s*\{[^}]*background:\s*transparent;/s
    )
    expect(moonPaperStyles).toMatch(
      /html\[data-yachiyo-appearance='moon-paper'\] \.yachiyo-mobile-header:not\(\[data-shell-tab='interactive'\]\) \.yachiyo-mobile-conversation-tools \.yachiyo-mobile-header-new-topic/
    )
  })

  it('eliminates native blue tap highlights, focus boxes, nested Vaul select drawers, and floating sheet gaps', () => {
    expect(flowStyles).toMatch(/html,\s*body,\s*\*,\s*\*::before,\s*\*::after\s*\{[^}]*-webkit-tap-highlight-color:\s*transparent;/s)
    expect(flowStyles).toContain(':focus-visible')
    expect(flowStyles).toMatch(
      /\.settings-search input:focus-visible,\s*\.mantine-Input-input:focus-visible,\s*\.mantine-Textarea-input:focus-visible,\s*\.yachiyo-select-search-input:focus-visible,\s*\.yachiyo-chat-composer-surface textarea:focus-visible\s*\{\s*outline:\s*none;\s*\}/s
    )
    expect(settingsStyles).toMatch(/\.settings-search input:focus\s*\{\s*outline:\s*none;\s*box-shadow:\s*none;\s*\}/s)
    expect(settingsStyles).toMatch(/\.settings-search input:focus-visible\s*\{\s*outline:\s*none;\s*box-shadow:\s*none;\s*\}/s)
    expect(settingsStyles).not.toMatch(/\.settings-search input:focus,\s*\.settings-search input:focus-visible/)
    const settingsSearchFocusRule =
      settingsStyles.match(/^\.settings-search:focus-within\s*\{([^}]*)\}/m)?.[1] ?? ''
    expect(settingsSearchFocusRule).not.toContain('var(--settings-accent)')
    expect(settingsSearchFocusRule).not.toContain('var(--settings-accent-soft)')
    expect(settingsStyles).toMatch(/\.settings-search:focus-within > svg\s*\{\s*color:\s*var\(--settings-text\);\s*\}/s)
    expect(settingsStyles).toContain('html[data-yachiyo-appearance="flow-glass"] .settings-search:focus-within')
    expect(settingsStyles).toContain('html[data-yachiyo-appearance="moon-paper"] .settings-search:focus-within')
    expect(settingsStyles).not.toMatch(
      /\.settings-surface input:focus-visible[^{]*\{[^}]*outline:\s*2px solid var\(--settings-accent\)/s
    )
    expect(settingsStyles).not.toMatch(
      /\.settings-surface textarea:focus-visible[^{]*\{[^}]*outline:\s*2px solid var\(--settings-accent\)/s
    )
    expect(settingsStyles).toMatch(
      /\.settings-surface button:focus-visible,\s*\.settings-surface a:focus-visible,\s*\.settings-surface summary:focus-visible,\s*\.settings-surface select:focus-visible\s*\{\s*outline:\s*2px solid var\(--settings-accent\);/s
    )
    expect(flowStyles).toContain('.yachiyo-select-trigger')
    expect(flowStyles).toContain('.yachiyo-select-dropdown.mantine-Popover-dropdown')
    expect(flowStyles).toContain('.yachiyo-select-option[data-selected="true"]')
    expect(flowStyles).toMatch(
      /\.yachiyo-select-clear::after,\s*\.yachiyo-select-search-clear::after\s*\{[^}]*top:\s*-9px;[^}]*right:\s*-9px;[^}]*bottom:\s*-9px;[^}]*left:\s*-9px;/s
    )
    expect(flowStyles).toContain('[data-glass="chrome"]')
    expect(flowStyles).toContain('[data-glass="card"]')
    expect(flowStyles).toContain('[data-glass="sheet"]')

    // AdaptiveSelect uses in-place anchored Liquid Glass Popover (zero Vaul Drawer.NestedRoot),
    // pre-predicts top-flip origin, and holds mount without double opacity^2 fade (#505 P1-3).
    expect(adaptiveSelectSource).not.toContain('Drawer.NestedRoot')
    expect(adaptiveSelectSource).not.toContain("from 'vaul'")
    expect(adaptiveSelectSource).toContain('<Popover')
    expect(adaptiveSelectSource).toContain('onPositionChange={setResolvedPosition}')
    expect(adaptiveSelectSource).toContain('predictInitialPosition')
    expect(adaptiveSelectSource).toContain('POPOVER_HOLD_TRANSITION')
    expect(adaptiveSelectSource).not.toContain("transition: 'fade'")
    expect(adaptiveSelectSource).toContain('data-position={resolvedPosition}')
    expect(adaptiveSelectSource).toMatch(/isTopPlacement\s*\?\s*'bottom center'\s*:\s*'top center'/)
    expect(adaptiveSelectSource).toContain('triggerHaptic(')
    expect(adaptiveSelectSource).toContain('exitDuration: reducedMotion ? 0 : 120')
    expect(adaptiveSelectSource).toContain('useAndroidPagerGestureLock(opened)')
    expect(adaptiveSelectSource).toContain('data-yachiyo-tab-swipe="block"')
    expect(adaptiveSelectSource).toContain('data-glass="sheet"')

    // ActionMenu removes dead scroll padding, avoids 2px armed border jump, and provides Drawer.Title.
    expect(actionMenuSource).not.toContain('px-2 pb-[calc(14px+var(--mobile-safe-area-inset-bottom,0px))]')
    expect(actionMenuSource).toContain('border-transparent')
    expect(actionMenuSource).toContain('<Drawer.Title')

    // Dark-mode contrast coverage for clear buttons, sheet handles, highlighted options, opaque code header,
    // Moonlit Paper settings field contrast, and AppearanceSettings layoutId pill in settings.css (#505 P0-1..P0-3).
    expect(flowStyles).toContain('html[data-theme="dark"] .yachiyo-select-clear')
    expect(flowStyles).toContain('html[data-theme="dark"] .yachiyo-adaptive-handle')
    expect(flowStyles).toContain('html[data-theme="dark"] .yachiyo-select-option[data-highlighted="true"]')
    expect(moonPaperStyles).toContain("html[data-yachiyo-appearance='moon-paper'][data-theme='dark'] .yachiyo-adaptive-handle")
    expect(moonPaperStyles).toContain(
      "html[data-yachiyo-appearance='moon-paper'][data-theme='dark'] .yachiyo-select-option[data-highlighted='true']"
    )
    expect(shikiStyles).toContain('rgba(247, 250, 254, 0.98)')
    expect(shikiStyles).toContain('rgba(25, 31, 41, 0.98)')
    expect(shikiStyles).toContain('calc(var(--yachiyo-r-control, 14px) - 1px)')
    expect(shikiStyles).not.toMatch(/\[data-yachiyo-liquid-glass-quality="reduced"\] \.yachiyo-code-header[\s\S]*?var\(--flow-field-fill/)
    expect(shikiStyles).toContain('background-color: var(--flow-content-fill, rgb(25, 30, 37));')
    expect(settingsStyles).not.toContain('--moon-card')
    expect(settingsStyles).toContain('--settings-field: var(--chatbox-background-tertiary, #ede7dc);')
    expect(settingsStyles).toMatch(/\.settings-appearance-option\[data-animated-pill="true"\]\[aria-pressed="true"\]\s*\{[^}]*z-index:\s*2;/s)
    expect(settingsStyles).toMatch(/\.settings-appearance-pill\s*\{[^}]*border:\s*1\.5px solid var\(--settings-accent\);/s)

    // AdaptiveModal uses Cr83 physical overlay edges, flush-bottom rounded-top sheet, forwards dismissible/closeOnClickOutside,
    // and protects portaled popovers from dismissing parent sheet (#511 P0-1).
    expect(adaptiveModalSource).toContain('data-glass="sheet"')
    expect(adaptiveModalSource).toContain('dismissible={allowOutsideDismiss}')
    expect(adaptiveModalSource).toContain('onPointerDownOutside={handleOutsideEvent}')
    expect(adaptiveModalSource).toContain('onInteractOutside={handleOutsideEvent}')
    expect(adaptiveModalSource).toContain('onEscapeKeyDown=')
    expect(adaptiveModalSource).toContain('shouldPreserveSheetOnOutsideEvent(event)')
    expect(adaptiveModalSource).toContain('yachiyo-shell-sheet-depth')
    expect(adaptiveModalSource).toContain('attachAppleRubberBand(scroller, inner, { allowTop: false, allowBottom: true })')
    expect(adaptiveModalSource).toContain("triggerHaptic('impact-light')")
    expect(flowStyles).toContain('--yachiyo-ease-spring: cubic-bezier(0.22, 1.12, 0.36, 1);')
    expect(flowStyles).toContain('--yachiyo-ease-apple: cubic-bezier(0.22, 1, 0.36, 1);')
    expect(flowStyles).not.toContain('cubic-bezier(0.34, 1.56, 0.64, 1)')
    expect(settingsStyles).not.toContain('cubic-bezier(0.34, 1.56, 0.64, 1)')
    expect(flowStyles).toMatch(
      /\.yachiyo-mobile-shell\.yachiyo-shell-sheet-depth,\s*\.yachiyo-mobile-shell\[data-sheet-depth="true"\]\s*\{[^}]*border-radius:\s*var\(--yachiyo-r-surface\);/s
    )
    expect(flowStyles).toMatch(
      /\.yachiyo-mobile-shell\s*\{\s*transition:\s*transform 340ms var\(--yachiyo-ease-apple\);/
    )
    expect(flowStyles).not.toMatch(/\.yachiyo-mobile-shell\s*\{[^}]*(?:border-radius|box-shadow)/s)
    expect(flowStyles).toContain('transform: translate3d(var(--yachiyo-switch-dx), 0, 0) scale3d(1.26, 0.94, 1);')
    expect(settingsStyles).toContain('transform: translate3d(var(--yachiyo-switch-dx), 0, 0) scale3d(1.26, 0.94, 1);')
    expect(flowStyles).toContain('.yachiyo-dock-quick-menu')
    // P0-1 (#606): Flow Glass settings detail pages & snapshots stay 100% opaque so L0 home never bleeds through.
    expect(flowStyles).toMatch(
      /html\[data-yachiyo-appearance="flow-glass"\] \.yachiyo-settings-stack-page\[data-detail="true"\],\s*html\[data-yachiyo-appearance="flow-glass"\] \.yachiyo-settings-stack-snapshot\s*\{\s*background-color:\s*var\(--flow-env-settings-color\);\s*background-image:\s*var\(--flow-env-settings-glow\);\s*\}/s
    )
    // P1-5 (#606): Dock quick menu avoids > * + * icon jump when layoutId highlight mounts, avoids double highlight bg, and suppresses duplicate AGSL ::after bevel.
    expect(flowStyles).not.toContain('.yachiyo-dock-quick-menu-item > * + *')
    expect(flowStyles).toContain('.yachiyo-dock-quick-menu-item > .yachiyo-dock-quick-menu-icon + .yachiyo-dock-quick-menu-label')
    expect(flowStyles).toMatch(/\.yachiyo-dock-quick-menu-item\[data-highlighted="true"\]\s*\{[^}]*background:\s*transparent;/s)
    expect(shellStyles).toContain(".yachiyo-dock-quick-menu-item:active:not([data-highlighted='true'])")
    expect(moonPaperStyles).toContain(".yachiyo-dock-quick-menu")
    expect(flowStyles).not.toMatch(/\.yachiyo-bottom-nav-item\s*\{[^}]*transition:\s*color/s)
    expect(settingsStyles).not.toMatch(/(?:transition|transition-timing-function):[^;]*(?<![-\w])(?:ease(?:-in|-out|-in-out)?|linear)(?![-\w])/)
    expect(settingsStyles).toContain('.settings-update-banner')
    expect(settingsStyles).toContain('html[data-yachiyo-appearance="flow-glass"] .settings-update-banner')
    expect(settingsStyles).toContain('html[data-yachiyo-appearance="moon-paper"] .settings-update-banner')
    expect(settingsStyles).toContain('.yachiyo-artifact-preview-sheet')
    expect(settingsStyles).toContain('.yachiyo-artifact-preview-content')
    expect(settingsStyles).toContain('.yachiyo-artifact-preview-body')
    expect(flowStyles).toMatch(
      /\.yachiyo-adaptive-overlay\s*\{[^}]*top:\s*0;[^}]*right:\s*0;[^}]*bottom:\s*0;[^}]*left:\s*0;/s
    )
    expect(flowStyles).toMatch(
      /\.yachiyo-adaptive-sheet\s*\{[^}]*right:\s*0;[^}]*bottom:\s*0;[^}]*left:\s*0;[^}]*border-radius:\s*var\(--yachiyo-r-sheet-top\) var\(--yachiyo-r-sheet-top\) 0 0;/s
    )
    expect(flowStyles).toContain('padding: 6px 18px calc(20px + var(--mobile-safe-area-inset-bottom, 0px));')
    expect(flowStyles).not.toContain('.yachiyo-interactive-header .yachiyo-interactive-llm-selector')
    expect(adaptiveClusterStyles).toContain('var(--yachiyo-press-scale, 0.98)')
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
    expect(flowStyles).toContain('--flow-r-icon: var(--yachiyo-r-pill)')
    expect(flowStyles).toContain('--flow-r-composer: var(--yachiyo-r-shell)')
    expect(flowStyles).toContain('--flow-r-sheet: var(--yachiyo-r-sheet)')
    expect(flowStyles).toContain('--flow-r-popover: var(--yachiyo-r-surface)')
    expect(flowStyles).toContain('--flow-r-panel: var(--yachiyo-r-surface)')
    expect(flowStyles).toContain('--flow-r-content: var(--yachiyo-r-control)')
    expect(flowStyles).toContain('--flow-r-control: var(--yachiyo-r-control)')

    // Every shell radius is on the shared token scale; only hairline (<= 4px) literals remain.
    for (const styles of [shellStyles, flowStyles]) {
      for (const match of styles.matchAll(/border-radius:\s*([^;]+);/g)) {
        if (match[1].includes('calc(')) continue
        for (const px of match[1].matchAll(/(\d+)px/g)) expect(Number(px[1])).toBeLessThanOrEqual(4)
      }
    }
    expect(flowStyles).not.toMatch(/\.yachiyo-bottom-nav-item:active[^{]*\{[^}]*transform:\s*scale/s)
    expect(flowStyles).toMatch(/\.yachiyo-bottom-nav-grid\s*\{[^}]*height:\s*64px;[^}]*padding:\s*5px;/s)
    expect(flowStyles).toMatch(/\.yachiyo-bottom-nav-item > \.yachiyo-bottom-nav-lens\s*\{[^}]*position:\s*absolute;[^}]*top:\s*2px;[^}]*right:\s*2px;[^}]*bottom:\s*2px;[^}]*left:\s*2px;/s)
    expect(moonPaperStyles).toMatch(/\.yachiyo-bottom-nav-item > \.yachiyo-bottom-nav-lens\s*\{[^}]*top:\s*2px;[^}]*right:\s*2px;[^}]*bottom:\s*2px;[^}]*left:\s*2px;/s)
    expect(flowStyles).not.toMatch(/\.yachiyo-bottom-nav-item span\s*\{/)
    const interactiveLayoutStyles = fs.readFileSync(path.join(__dirname, 'interactive-layout.css'), 'utf8')
    expect(interactiveLayoutStyles).toMatch(/\.yachiyo-interactive-mode-option::after\s*\{/)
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
    const moonPaperSource = fs.readFileSync(path.join(__dirname, '../../themes/moon-paper.ts'), 'utf8')
    const darkBrandFill = moonPaperSource.match(/dark:\s*\{[\s\S]*?'background-brand-primary':\s*'(#[0-9a-f]{6})'/i)?.[1]
    if (!darkBrandFill) throw new Error('Missing Moonlit Paper dark background-brand-primary token')
    expect(contrastRatio('#ffffff', darkBrandFill)).toBeGreaterThanOrEqual(4.5)
  })

  it('upgrades ambient environment without static opacity:undefined and preserves Glisse displacement assets', () => {
    expect(flowEnvironmentSource).toContain('yachiyo-flow-environment-ambient')
    expect(flowEnvironmentSource).not.toContain('style={{ ...style, opacity: transitionOpacity }}')
    expect(flowEnvironmentSource).toContain('transitionOpacity !== undefined ? { opacity: transitionOpacity } : {}')
    expect(flowEnvironmentSource).toContain('compact-capsule-displacement.png')
    expect(flowEnvironmentSource).toContain('compact-circle-displacement.png')
    expect(flowEnvironmentSource).toContain('compact-rounded-rect-displacement.png')
    expect(assetGeneratorSource).toContain('displacement[offset + 3] = 255')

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

  it('removes dead preview CSS, parasitic moon-paper glass styles, duplicates, and bloated !important overrides', () => {
    expect(flowStyles).not.toContain('.yachiyo-theme-card-preview-flow')
    expect(flowStyles).not.toContain('.yachiyo-theme-preview-chrome')
    expect(flowStyles).not.toContain('.yachiyo-theme-preview-nav')
    expect(flowStyles).not.toContain('.yachiyo-glass-quality-panel .mantine-SegmentedControl-root')
    expect(flowStyles).not.toMatch(/html\[data-yachiyo-appearance="flow-glass"\] \.yachiyo-mobile-model-surface\s*\{/)
    expect(moonPaperStyles).not.toContain('.yachiyo-preset-glass-orb')
    expect(moonPaperStyles).not.toContain('.yachiyo-preset-glass-nav')
    expect(flowStyles).toContain('.yachiyo-preset-glass-orb')
    expect(flowStyles).toContain('.yachiyo-preset-glass-nav')

    // ThemeCenter optical switcher lives solely in settings.css (zero dark-mode double-pill ghost in flow-glass.css).
    expect(flowStyles).not.toContain('.yachiyo-glass-quality-option')
    expect(flowStyles).not.toContain('.yachiyo-glass-quality-panel')
    expect(flowStyles).toContain('.yachiyo-glass-quality-pill { border: 2px solid var(--flow-blue)')
    expect(flowStyles).toContain('.yachiyo-glass-quality-pill { border: 1px solid Highlight !important;')
    expect(settingsStyles).toContain('.yachiyo-glass-quality-pill')
    expect(settingsStyles).not.toContain('rgba(0, 122, 255, 0.24)')

    // Prune all verified 0-JSX dead CSS classes across design-system stylesheets.
    const deadClasses = [
      '.yachiyo-bottom-nav-label',
      '.yachiyo-live-bubble',
      '.yachiyo-plugin-page-host',
      '.yachiyo-scheduled-task-list',
      '.yachiyo-scheduled-task-row',
      '.yachiyo-settings-subpage',
      '.yachiyo-subpage-heading',
      '.yachiyo-subpage-icon',
      '.yachiyo-task-message-list',
      '.yachiyo-connection-status',
      '.yachiyo-settings-list',
      '.yachiyo-task-toolbar',
    ]
    for (const dead of deadClasses) {
      expect(flowStyles, `flow-glass.css must drop ${dead}`).not.toContain(dead)
      expect(moonPaperStyles, `moon-paper.css must drop ${dead}`).not.toContain(dead)
      expect(settingsStyles, `settings.css must drop ${dead}`).not.toContain(dead)
    }
    expect(moonPaperStyles).not.toContain('.yachiyo-interactive-composer-toolbar .mantine-SegmentedControl-indicator')
    expect(moonPaperStyles).not.toContain('.coding-home-intro')
    expect(moonPaperStyles).not.toContain('.coding-project-row')
    expect(moonPaperStyles).not.toContain('.coding-run-row')
    expect(moonPaperStyles).not.toContain('.coding-log-panel')

    // Unified press-scale CSS tokens match mobile-motion.ts.
    expect(flowStyles).toContain('--yachiyo-press-scale: 0.98;')
    expect(flowStyles).toContain('--yachiyo-press-icon-scale: 0.94;')
    expect(settingsStyles).toContain('var(--yachiyo-press-scale, 0.98)')
    expect(shikiStyles).toContain('var(--yachiyo-press-scale, 0.98)')

    // Keep flow-glass.css concise (< 1,200 lines, down from 3,050) and !important disciplined (a11y/reduced/swap only + composer clearance).
    expect(flowStyles.split('\n').length).toBeLessThanOrEqual(1200)
    const importantCount = (flowStyles.match(/!important/g) ?? []).length
    expect(importantCount).toBeLessThanOrEqual(28)
    const nonA11ySection = flowStyles.slice(0, flowStyles.indexOf('/* ── 11. Reduced Quality'))
    const nonA11yImportant = (nonA11ySection.match(/!important/g) ?? []).length
    expect(nonA11yImportant).toBeLessThanOrEqual(4)
    expect(flowStyles).not.toContain('.yachiyo-chat-route')
    expect(flowStyles).not.toContain('.yachiyo-chat-composer-dock')
    expect(flowStyles).toContain('html[data-yachiyo-keyboard="open"] .yachiyo-mobile-shell[data-active-tab="chat"] .yachiyo-bottom-nav')
    expect(flowStyles).toContain('html[data-yachiyo-keyboard="open"] .yachiyo-welcome-prompts')
    expect(flowStyles).toContain('.assistant-msg .inline-block.max-w-full:not(.border-chatbox-border-error)')
    expect(modelSheetStyles).toContain('background: var(--flow-sheet-fill);')
    expect(moonPaperStyles).toContain('.yachiyo-welcome-prompt-pill')
    expect(moonPaperStyles).toContain('.bubble-user-msg .inline-block.max-w-full')

    // No 4-corner neon blobs and no per-token filter blur.
    expect(flowStyles).not.toContain('rgba(248, 118, 158')
    expect(flowStyles).not.toContain('rgba(250, 72, 122')
    expect(flowStyles).not.toContain('rgba(146, 98, 242')
    const tokenKeyframes = sectionBetween('@keyframes yachiyo-stream-token-materialize', '@keyframes yachiyo-stream-token-reduced')
    expect(tokenKeyframes).not.toContain('filter:')
    expect(flowStyles).toMatch(/html\[data-theme-switch="swap"\] \*[\s\S]*?transition:\s*none !important;/)
  })

  it('coordinates Android 13+ AGSL hardware rims and provides thermal-throttled border fallback', () => {
    const agslSection = sectionBetween(
      '/* Android 13+ native AGSL hardware coordination:',
      '/* ── 11. Reduced Quality, No-Backdrop Fallback & Accessibility Overrides'
    )
    expect(agslSection).toContain('[data-yachiyo-liquid-glass-hardware="hardware-agsl"]')
    expect(agslSection).toContain('[data-yachiyo-native-glass-regions="active"]')
    expect(agslSection).toContain(':not([data-yachiyo-liquid-glass-thermal="throttled"])')
    expect(agslSection).toContain('html[data-yachiyo-appearance="flow-glass"][data-yachiyo-liquid-glass-thermal="throttled"]')
    expect(agslSection).toContain(
      'html[data-yachiyo-appearance="flow-glass"][data-theme="dark"][data-yachiyo-liquid-glass-thermal="throttled"]'
    )
    expect(agslSection).toContain('--flow-rim-display: block;')
    expect(agslSection).toContain('.yachiyo-dock-quick-menu::after')
    expect(agslSection).not.toContain('.mantine-Modal-content::after')
  })

  it('enforces strict Android 11 / Chromium 83 CSS safety across all design-system stylesheets', () => {
    expect(viteConfigSource).toContain("cssTarget: isMobile ? 'chrome83' : undefined")
    for (const [label, styles] of [
      ['flow-glass.css', flowStyles],
      ['moon-paper.css', moonPaperStyles],
      ['settings.css', settingsStyles],
      ['shiki-code.css', shikiStyles],
      ['mobile-model-selector.css', modelSheetStyles],
    ] as const) {
      expect(styles, `${label} must not use :is() or :where()`).not.toMatch(/:(?:is|where)\(/)
      expect(styles, `${label} must not use multi-argument :not()`).not.toMatch(/:not\([^)]*,[^)]*\)/)
      expect(styles, `${label} must not use inset: shorthand`).not.toMatch(/(?:^|[;\s])inset(?:-inline|-block)?(?:-start|-end)?\s*:/m)
      expect(styles, `${label} must not use Chromium 87+ logical padding/margin properties`).not.toMatch(
        /(?:padding|margin)-(?:inline|block)(?:-start|-end)?\s*:/
      )
      const stripped = styles.replace(/\/\*[\s\S]*?\*\//g, '')
      for (const blockMatch of stripped.matchAll(/\{([^{}]+)\}/g)) {
        if (/display:\s*(?:inline-)?flex\b/.test(blockMatch[1])) {
          expect(blockMatch[1], `${label}: flex block must not use Chromium 84+ gap`).not.toMatch(/(?:^|;)\s*gap\s*:/)
        }
      }
      assertChromium83ColorMixFallbacks(label, styles)
      assertChromium83DvhFallbacks(label, styles)
    }
    // adaptive-action-cluster.css must also stay 100% free of Chromium 84+ flex gap (#505 P1-4).
    const strippedCluster = adaptiveClusterStyles.replace(/\/\*[\s\S]*?\*\//g, '')
    for (const blockMatch of strippedCluster.matchAll(/\{([^{}]+)\}/g)) {
      if (/display:\s*(?:inline-)?flex\b/.test(blockMatch[1])) {
        expect(blockMatch[1], 'adaptive-action-cluster.css: flex block must not use Chromium 84+ gap').not.toMatch(
          /(?:^|;)\s*gap\s*:/
        )
      }
    }
    expect(blockStyles).not.toContain('corner-shape:')
    expect(indexStyles).toContain('html[data-theme="dark"] a:not([class])')
    expect(indexStyles).toContain('html[data-theme="light"] a:not([class])')
  })

  it('preserves full-quality refraction, reduced-quality tokens, accessibility preferences, and forced-colors mode', () => {
    expect(flowStyles).toMatch(/backdrop-filter:\s*var\(--flow-full-frost\)\s+url\(["']#yachiyo-flow-nav-refraction["']\)/)
    expect(flowStyles).toMatch(/backdrop-filter:\s*var\(--flow-full-frost\)\s+url\(["']#yachiyo-flow-control-refraction["']\)/)
    expect(flowStyles).toMatch(/backdrop-filter:\s*var\(--flow-full-frost\)\s+url\(["']#yachiyo-flow-composer-refraction["']\)/)
    expect(flowStyles).toMatch(
      /\.yachiyo-bottom-nav\[data-transitioning="true"\]\s+\.yachiyo-bottom-nav-grid\s*\{[^}]*backdrop-filter:\s*var\(--flow-full-frost\);/s
    )

    const reducedStyles = sectionBetween(
      '/* Balanced retains stable blur; reduced turns off blur, sheen, and bevel rims via root tokens. */',
      '@supports not ((backdrop-filter: blur(1px))'
    )
    expect(reducedStyles).toContain('--flow-glass-backdrop: none;')
    expect(reducedStyles).toContain('--flow-panel-backdrop: none;')
    expect(reducedStyles).toContain('--flow-header-backdrop: none;')
    expect(reducedStyles).toContain('--flow-rim-display: none;')
    expect(reducedStyles).toContain('--flow-field-fill: rgb(236, 241, 248);')
    expect(reducedStyles).toContain('--flow-field-fill: rgb(32, 38, 48);')

    const preferenceStyles = sectionBetween(
      '/* Accessibility preferences override full-quality SVG displacement and ordinary blur via root tokens. */',
      '@media (prefers-reduced-motion: reduce)'
    )
    expect(preferenceStyles).toContain('(prefers-reduced-transparency: reduce)')
    expect(preferenceStyles).toContain('--flow-field-fill: rgb(236, 241, 248);')
    expect(preferenceStyles).toContain('--flow-field-fill: rgb(32, 38, 48);')
    expect(preferenceStyles).toContain('(prefers-contrast: more)')
    expect(preferenceStyles).toContain('(forced-colors: active)')
    for (const selector of fullRefractionSelectors) {
      expect(preferenceStyles.replace(/\s+/g, ' '), `${selector} must drop blur under a11y prefs`).toContain(selector)
    }

    const forcedColorStyles = sectionBetween('@media (forced-colors: active)', '@media (orientation: landscape)')
    expect(forcedColorStyles).toContain('--flow-chrome-fill: Canvas;')
    expect(forcedColorStyles).toContain('--flow-text: CanvasText;')
    for (const selector of forcedColorSelectors) {
      expect(forcedColorStyles.replace(/\s+/g, ' '), `${selector} must use forced system colors`).toContain(selector)
    }
    expect(forcedColorStyles).toContain('forced-color-adjust: auto;')
  })

  it('keeps chat composer clearance and low-emphasis Releases link intact', () => {
    expect(inputBoxSource).toContain('yachiyo-mobile-input-box-root')
    expect(flowStyles).toMatch(
      /\.yachiyo-mobile-shell \.yachiyo-mobile-input-box-root\s*\{[^}]*padding-bottom:\s*calc\(var\(--yachiyo-dock-height\) \+ 8px\) !important;/s
    )
    expect(flowStyles).toMatch(
      /\.yachiyo-mobile-shell \.yachiyo-task-composer \.yachiyo-mobile-input-box-root\s*\{[^}]*padding-bottom:\s*0 !important;/s
    )
    const downloadsCenterSource = fs.readFileSync(path.join(__dirname, 'DownloadsCenter.tsx'), 'utf8')
    expect(workspaceSource).toContain('className="yachiyo-workspace settings-surface"')
    expect(downloadsCenterSource).toContain('aria-label="GitHub Releases"')
    expect(flowStyles).toMatch(
      /\.yachiyo-about-release-action\s*\{[^}]*color:\s*var\(--flow-blue\);[^}]*background:\s*transparent;[^}]*box-shadow:\s*none;/s
    )
  })

  it('enforces Round-7 dark WCAG AA fills, clean Toast cascade, 120Hz GPU motion, and Cr83 resilience', () => {
    const codingStyles = fs.readFileSync(path.join(__dirname, 'coding-workspace.css'), 'utf8')
    const interactiveStyles = fs.readFileSync(path.join(__dirname, 'interactive-layout.css'), 'utf8')
    const scheduleStyles = fs.readFileSync(path.join(__dirname, 'schedule-agenda.css'), 'utf8')
    const landscapeStyles = fs.readFileSync(path.join(__dirname, 'landscape-workspace.css'), 'utf8')
    const previewCardStyles = fs.readFileSync(path.join(__dirname, 'project-preview-card.css'), 'utf8')
    const toastsSource = fs.readFileSync(path.join(__dirname, '../common/Toasts.tsx'), 'utf8')
    const recoverySource = fs.readFileSync(path.join(__dirname, '../common/ProtectedSettingsRecovery.tsx'), 'utf8')
    const errorBoundarySource = fs.readFileSync(path.join(__dirname, '../common/ErrorBoundary.tsx'), 'utf8')
    const artifactPreviewSource = fs.readFileSync(path.join(__dirname, '../../modals/ArtifactPreview.tsx'), 'utf8')

    // #640 P0-1: Moonlit Paper dark primary fill contrast (--yachiyo-brand-fill / --coding-brand-fill)
    expect(moonPaperStyles).toContain('--yachiyo-brand-fill: var(--chatbox-background-brand-primary);')
    expect(shellStyles).toContain('--yachiyo-brand-fill:')
    expect(codingStyles).toContain('--coding-brand-fill:')
    expect(codingStyles).toContain('background: var(--coding-brand-fill);')
    expect(interactiveStyles).toContain('background: var(--yachiyo-brand-fill')

    // #640 P0-3: Global Toast cascade & safe-area offsets without Cr83 flex+gap
    expect(indexStyles).not.toMatch(/\.Snackbar\s*\{[^}]*padding:\s*0\s+env\(safe-area-inset-right\)/s)
    expect(indexStyles).toContain('padding: 10px 16px;')
    expect(indexStyles).toContain('@supports not (aspect-ratio: 1 / 1)')
    expect(indexStyles).toContain('.yachiyo-viewport-min-screen')
    expect(indexStyles).toContain('html[data-theme="dark"]:not([data-yachiyo-appearance])')
    expect(indexStyles).toContain('html[data-theme="light"]:not([data-yachiyo-appearance])')
    expect(toastsSource).toContain('var(--mobile-safe-area-inset-right, env(safe-area-inset-right, 0px))')
    expect(toastsSource).toContain('space-y-2')

    // Real-device P0: Settings black-flash scrim default opacity & model status pill clipping
    expect(shellStyles).toMatch(/\.yachiyo-settings-stack-scrim\s*\{[^}]*opacity:\s*0;/s)
    expect(shellStyles).toMatch(/\.yachiyo-model-status\s*\{[^}]*box-sizing:\s*border-box;[^}]*padding:\s*5px 12px;/s)
    expect(shellStyles).toContain('max-width: min(100%, calc(100vw - 40px));')

    // 120Hz GPU motion, reduced-motion global kill, keyboard clearance, and zero 1.56 overshoot
    expect(flowStyles).toContain('[data-sheet-dragging="true"]')
    expect(flowStyles).toContain('--yachiyo-switch-dx:')
    expect(settingsStyles).toContain('translate3d(var(--yachiyo-switch-dx), 0, 0)')
    expect(flowStyles).toContain('animation-duration: 0.01ms !important;')
    expect(flowStyles).toContain('transition-duration: 0.01ms !important;')
    expect(flowStyles).toContain('html[data-yachiyo-appearance="flow-glass"][data-yachiyo-keyboard="open"] .yachiyo-message-list-footer-clearance')
    expect(moonPaperStyles).toContain("html[data-yachiyo-appearance='moon-paper'][data-yachiyo-keyboard='open'] .yachiyo-message-list-footer-clearance")
    for (const css of [modelSheetStyles, codingStyles, interactiveStyles, scheduleStyles]) {
      expect(css).not.toContain('cubic-bezier(0.34, 1.56, 0.64, 1)')
    }

    // 4-theme banner contrast, landscape double-spacing fix, 360px code header icon-only buttons
    expect(settingsStyles).toContain('html[data-yachiyo-appearance="flow-glass"] .settings-update-banner[data-status="error"]')
    expect(landscapeStyles).not.toMatch(/\.yachiyo-bottom-nav-item-content\s*\{[^}]*gap:\s*2px;/s)
    expect(previewCardStyles).not.toMatch(/display:\s*inline-flex;[^}]*gap:/s)
    expect(shikiStyles).toMatch(/@media \(max-width:\s*360px\)[\s\S]*\.yachiyo-code-btn > span\s*\{[^}]*display:\s*none;/s)

    // Sheet depth export, ActionMenu/AdaptiveSelect rubber-band & haptics, Recovery/ErrorBoundary/ArtifactPreview polish
    expect(adaptiveModalSource).toContain('export function useMobileSheetDepth')
    expect(adaptiveModalSource).toContain('export function setMobileSheetDepthProgress')
    expect(adaptiveModalSource).toContain('data-fullscreen')
    expect(actionMenuSource).toContain('useMobileSheetDepth')
    expect(actionMenuSource).toContain('setMobileSheetDepthProgress')
    expect(actionMenuSource).toContain('attachAppleRubberBand')
    expect(adaptiveSelectSource).toContain('attachAppleRubberBand')
    expect(recoverySource).toContain('yachiyo-viewport-min-screen')
    expect(recoverySource).not.toContain('mih="100dvh"')
    expect(errorBoundarySource).toContain('yachiyo-viewport-min-screen')
    expect(errorBoundarySource).toContain('IconAlertTriangle')
    expect(artifactPreviewSource.indexOf('<AdaptiveModal.CloseButton')).toBeLessThan(
      artifactPreviewSource.indexOf('variant="light"')
    )
  })
})
