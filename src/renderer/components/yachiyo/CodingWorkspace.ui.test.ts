import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { yachiyoResources } from '@/i18n/yachiyo-resources'
import { yachiyoCodingEnglish, yachiyoCodingTraditionalChinese } from '@/i18n/yachiyo-resources-coding'
import { CODING_TEMPLATE_GALLERY } from '@/mobile/coding-templates'
import { codingErrorMessageKey } from '@/mobile/coding-projects'

const source = fs.readFileSync(path.join(__dirname, 'CodingWorkspace.tsx'), 'utf8')
const summarySource = fs.readFileSync(path.join(__dirname, 'CodingProjectSummary.tsx'), 'utf8')
const styles = fs.readFileSync(path.join(__dirname, 'coding-workspace.css'), 'utf8')
const previewCardStyles = fs.readFileSync(path.join(__dirname, 'project-preview-card.css'), 'utf8')
const projectsSource = fs.readFileSync(path.resolve(__dirname, '../../mobile/coding-projects.ts'), 'utf8')
const buildsSource = fs.readFileSync(path.resolve(__dirname, '../../mobile/coding-builds.ts'), 'utf8')
const changesSource = fs.readFileSync(path.resolve(__dirname, '../../mobile/coding-changes.ts'), 'utf8')
const mobilePlatformSource = fs.readFileSync(path.resolve(__dirname, '../../platform/mobile_platform.ts'), 'utf8')
const workspaceNativeSource = fs.readFileSync(
  path.resolve(__dirname, '../../platform/native/yachiyo_workspace.ts'),
  'utf8'
)
const sandboxJava = fs.readFileSync(
  path.resolve(__dirname, '../../../../android/app/src/main/java/io/github/yachiyoclaw/sandbox/YachiyoSandboxPlugin.java'),
  'utf8'
)
const workspaceJava = fs.readFileSync(
  path.resolve(__dirname, '../../../../android/app/src/main/java/io/github/yachiyoclaw/workspace/YachiyoWorkspacePlugin.java'),
  'utf8'
)

function interpolationTokens(value: string): string[] {
  return [...value.matchAll(/{{\s*([^},\s]+).*?}}/g)].map((match) => match[1]).sort()
}

describe('Coding IDE clean-room flagship layout & Liquid Glass contracts', () => {
  it('replaces broken CodingHome bloat with pure CSS Grid actions, grouped projects, and compact templates', () => {
    // Eliminated legacy anti-patterns from #358
    expect(source).not.toContain('coding-capability-band')
    expect(source).not.toContain('<Group grow')
    expect(source).not.toContain('SegmentedControl')
    expect(source).not.toContain("supportLabelKey")
    expect(source).not.toContain('正式支持')
    expect(source).not.toContain('coding-project-delete')
    expect(source).not.toContain('coding-project-header')

    // Dual action buttons: pure CSS 2-column Grid, 48px height, 14px control radius
    expect(source).toContain('className="coding-home-actions"')
    expect(source).toContain('className="coding-home-action coding-home-action-primary"')
    expect(source).toContain('className="coding-home-action coding-home-action-secondary"')
    expect(styles).toMatch(
      /\.coding-home-actions\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\);/s
    )
    expect(styles).toMatch(/\.coding-home-action\s*\{[^}]*min-height:\s*48px;[^}]*border-radius:\s*var\(--coding-r-control\);/s)

    // Conditional 44px sandbox notice (0px when ready), grouped 22px project container, search only when >= 4
    expect(source).toContain('capability && !capability.sandboxReady')
    expect(source).toContain('projects.length >= 4')
    expect(source).toContain('className="coding-project-group"')
    expect(styles).toMatch(/\.coding-project-group\s*\{[^}]*border-radius:\s*var\(--coding-r-surface\);/s)
    expect(styles).toMatch(/\.coding-project-item\s*\{[^}]*min-height:\s*64px;/s)
    expect(styles).toMatch(/\.coding-row-more-btn\s*\{[^}]*min-width:\s*44px;[^}]*min-height:\s*44px;/s)
    expect(styles).toMatch(/\.coding-refresh-control\s*\{[^}]*min-width:\s*44px;[^}]*min-height:\s*44px;/s)

    // Horizontal snap strip when projects exist, 2-column grid when empty, 2-column wizard picker
    expect(styles).toMatch(/\.coding-template-chip-card\s*\{[^}]*width:\s*148px;[^}]*height:\s*86px;/s)
    expect(styles).toMatch(
      /\.coding-template-grid\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\);/s
    )
    expect(styles).toMatch(
      /\.coding-target-picker-grid\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\);/s
    )
  })

  it('maximizes mobile coding workspace canvas with unified header, layoutId pills, sheet drawer, and bottom thumb bar', () => {
    // Unified shell header & dirty guard integration
    expect(source).toContain('useAndroidCodingHeaderSlot')
    expect(source).toContain('useAndroidDirtyGuard')
    expect(source).toContain('CodingErrorBoundary')

    // Portrait hides CodingProjectSummary; wide layout restores it
    expect(styles).toMatch(/\.coding-wide-summary-slot\s*\{\s*display:\s*none;\s*\}/s)
    expect(styles).toMatch(/\.yachiyo-mobile-shell\[data-shell-layout='wide'\]\s+\.coding-wide-summary-slot\s*\{[^}]*display:\s*block;/s)

    // Equal 4-column Liquid Glass segmented tabs & 3-segment Run switcher with Framer Motion layoutId
    expect(source).toContain('LAYOUT_GROUPS.codingWorkspaceTabs')
    expect(source).toContain('LAYOUT_IDS.codingWorkspaceTabPill')
    expect(source).toContain('LAYOUT_GROUPS.codingRunModes')
    expect(source).toContain('LAYOUT_IDS.codingRunModePill')
    expect(styles).toMatch(
      /\.coding-workspace-segmented\s*\{[^}]*grid-template-columns:\s*repeat\(4,\s*minmax\(0,\s*1fr\)\);/s
    )
    expect(styles).toMatch(/\.coding-workspace-segmented\s*\{[^}]*backdrop-filter:\s*var\(--coding-backdrop\);/s)

    // Code tab: 44px breadcrumb, 70vh bottom sheet, full-bleed canvas, undo-preserving bottom symbol bar
    expect(source).toContain('className="coding-file-bar"')
    expect(source).toContain('className="coding-file-sheet"')
    expect(source).toContain('pickEntryFile')
    expect(source).toContain('insertTextPreservingUndo')
    expect(source).toContain("document.execCommand('insertText'")
    expect(source).toContain('el.setRangeText')
    expect(source).toContain('onPointerDown={(event) => event.preventDefault()}')
    expect(source).not.toContain('setExpandedDirs({})')
    expect(styles).toMatch(/\.coding-code-readonly\s*\{[^}]*flex:\s*1;[^}]*min-height:\s*0;[^}]*overflow:\s*auto;[^}]*font-size:\s*13\.5px;/s)
    expect(styles).toMatch(/\.coding-code-textarea\s*\{[^}]*font-size:\s*14\.5px;/s)
    expect(styles).toMatch(/\.coding-code-line\s*\{[^}]*grid-template-columns:\s*34px\s+minmax\(0,\s*1fr\);/s)
    expect(styles).toMatch(/\.coding-symbol-bar\s*\{[^}]*height:\s*48px;/s)
    expect(styles).toMatch(/\.coding-symbol-btn\s*\{[^}]*min-width:\s*44px;[^}]*min-height:\s*44px;/s)
    expect(source).toContain('runEditorHistoryCommand')
    expect(source).toContain('ok && el.value === expectedValue')

    // #408 P0-1 / P0-3: scrollable CodingHome & keyboard-gated editing bottom padding
    expect(styles).toMatch(/\.coding-home\s*\{[^}]*height:\s*100%;[^}]*overflow-y:\s*auto;/s)
    expect(styles).toMatch(
      /html\[data-yachiyo-keyboard='open'\]\s+\.yachiyo-mobile-shell\s+\.coding-workspace\[data-shell-header='true'\]\[data-editing='true'\]/
    )
    expect(styles).not.toMatch(/^\.yachiyo-mobile-shell\s+\.coding-workspace\[data-shell-header='true'\]\[data-editing='true'\]/m)

    // #408 P0-4: dirty guard covers triggerPrimaryRun & onShowRuns, syncs ref, avoids double back prompt
    expect(source).toMatch(/triggerPrimaryRun\s*=\s*useCallback\(\(\)\s*=>\s*\{\s*guardedNavigate\(/s)
    expect(source).toContain("onShowRuns={() => guardedNavigate(() => setTab('run'))}")
    expect(source).toContain('hasUnsavedRef.current = false')
    expect(source).toContain("onBack: () => void navigate({ to: '/develop' })")

    // #408 P1-3: cancellable preview startup probe
    expect(source).toContain('previewProbeCancelledRef')
    expect(source).toContain('mountedRef')
    expect(source).toContain('activePreviewRun || previewStartingRun')

    // Changes tab: single-column 34px mobile diff gutter + white-space: pre (no word-slicing)
    expect(styles).toMatch(/\.coding-diff-line\s*\{[^}]*grid-template-columns:\s*34px\s+minmax\(0,\s*1fr\);/s)
    expect(styles).toMatch(/\.coding-diff-code\s*\{[^}]*white-space:\s*pre;/s)

    // Run tab: eliminates 375px switcher, uses incremental log offsets, fixes iframe sandbox + 40s timeout cleanup
    expect(source).not.toContain("t('手机 375px')")
    expect(source).toContain('sandbox="allow-scripts allow-same-origin allow-forms allow-modals"')
    expect(source).toContain('PREVIEW_READY_TIMEOUT_MS = 40_000')
    expect(source).toContain('await stopCodingBuildRun(run)')
    expect(source).toContain('logCursorRef.current.stdoutOffset')
    expect(source).toContain('logCursorRef.current.stderrOffset')
  })

  it('fixes #355/#337 P0/P1 render loops, native sandbox workspace scoping, SAF sync, and changeset invalidation', () => {
    // Stable empty arrays eliminate infinite useEffect loops
    expect(source).toContain('const EMPTY_PROJECTS: readonly CodingProjectRecord[] = []')
    expect(source).toContain('const EMPTY_CHANGES: readonly CodingChangeSet[] = []')
    expect(source).toContain('const EMPTY_BUILDS: readonly CodingBuildRun[] = []')
    expect(source).toContain('const EMPTY_ARTIFACTS: readonly CodingArtifact[] = []')
    expect(summarySource).toContain('const EMPTY_BUILDS: readonly CodingBuildRun[] = []')
    expect(source).not.toMatch(/useCoding(?:Projects|ChangeSets|BuildRuns|Artifacts)\([^)]*\)\s*;?\s*$/)
    expect(source).not.toMatch(/data:\s*(?:projects|changes|builds|artifacts)\s*=\s*\[\]/)

    // TS native declarations & mobile stores
    expect(workspaceNativeSource).toContain('findAvailablePort()')
    expect(workspaceNativeSource).toContain('waitForPreviewReady(')
    expect(workspaceNativeSource).toContain('workspaceKey?: string')
    expect(projectsSource).toContain("project.workspaceKey.startsWith('content://')")
    expect(buildsSource).toContain('workingDirectory: project.workspaceKey')
    expect(changesSource).toContain('workingDirectory: project.workspaceKey')
    expect(mobilePlatformSource).toContain('public async sandboxRead(params: { filePath: string; workingDirectory?: string })')
    expect(mobilePlatformSource).toContain('public async sandboxWrite(params: { filePath: string; content: string; workingDirectory?: string })')
    expect(source).toContain('filePath: path, workingDirectory: project.workspaceKey')
    expect(source).toContain('dirPath, workingDirectory: project.workspaceKey')
    expect(changesSource).toMatch(/put\('changesets',\s*conflict\)[\s\S]{0,160}notifyChangeSetsChanged\(project\.id\)/)
    expect(changesSource).toMatch(/put\('changesets',\s*failed\)[\s\S]{0,160}notifyChangeSetsChanged\(project\.id\)/)

    // Android Java plugins: explicit per-call workingDirectory + SAF pruning/MIME/delete cleanup
    expect(sandboxJava).toContain('resolveCallWorkspace(PluginCall call, boolean createIfMissing)')
    expect(sandboxJava).toContain('requested.startsWith("content://")')
    expect(sandboxJava).toContain('walkFiles(File workspaceRoot, File directory, boolean apkScan')
    expect(workspaceJava).toContain('SYNC_PRUNED_DIRS')
    expect(workspaceJava).toContain('mimeTypeForFileName(')
    expect(workspaceJava).toContain('doc.delete()')
    expect(workspaceJava).not.toContain('createFile("application/octet-stream"')
  })

  it('routes static workspace copy through the Yachiyo translation catalog with full zh-Hans/en/zh-Hant parity', () => {
    expect(source).toContain("import { useTranslation } from 'react-i18next'")
    const literalKeys = [...`${source}\n${summarySource}`.matchAll(/\bt\(\s*'([^']+)'/g)].map((match) => match[1])
    expect(literalKeys.length).toBeGreaterThan(30)
    expect(literalKeys.filter((key) => !(key in yachiyoResources.en))).toEqual([])
    expect(yachiyoResources.en.手机开发).toBe('Mobile development')
    expect(yachiyoResources.en.开发).toBe('Develop')

    // Every coding key must stay synced between English and Traditional Chinese with matching interpolations.
    expect(Object.keys(yachiyoCodingTraditionalChinese).sort()).toEqual(Object.keys(yachiyoCodingEnglish).sort())
    for (const [key, english] of Object.entries(yachiyoCodingEnglish)) {
      expect(interpolationTokens(english), `EN interpolation mismatch for ${key}`).toEqual(interpolationTokens(key))
      expect(
        interpolationTokens(yachiyoCodingTraditionalChinese[key]),
        `ZH-Hant interpolation mismatch for ${key}`
      ).toEqual(interpolationTokens(key))
    }

    // Template gallery copy and human-readable coding errors must exist in the catalog.
    for (const item of CODING_TEMPLATE_GALLERY) {
      expect(item.titleKey in yachiyoCodingEnglish, `Missing template title ${item.titleKey}`).toBe(true)
      expect(item.descriptionKey in yachiyoCodingEnglish, `Missing template description ${item.descriptionKey}`).toBe(
        true
      )
    }
    for (const code of [
      'coding_sandbox_not_ready',
      'coding_android_toolchain_not_ready',
      'coding_storage_insufficient',
      'coding_build_already_running',
      'coding_background_rejected',
    ]) {
      const key = codingErrorMessageKey(new Error(code))
      expect(key && key in yachiyoCodingEnglish, `Missing error mapping for ${code}`).toBe(true)
    }
  })

  it('preserves dual-theme shared geometry, thermal/accessibility fallbacks, and Android 11 Chromium 83 CSS hygiene', () => {
    // Shared theme-independent geometry tokens (Flow Glass === Moon Paper)
    expect(styles).toContain('--yachiyo-header-height')
    expect(styles).toContain('--yachiyo-dock-height')
    expect(styles).toContain('-webkit-tap-highlight-color: transparent;')

    // Thermal & accessibility fallbacks
    const thermalStart = styles.indexOf("[data-yachiyo-liquid-glass-thermal='throttled']")
    const reducedStart = styles.indexOf("[data-yachiyo-liquid-glass-quality='reduced']")
    const forcedStart = styles.indexOf('@media (forced-colors: active)')
    expect(thermalStart).toBeGreaterThan(-1)
    expect(reducedStart).toBeGreaterThan(thermalStart)
    expect(forcedStart).toBeGreaterThan(reducedStart)

    const reducedAndPreferences = styles.slice(reducedStart, forcedStart)
    const forcedColors = styles.slice(forcedStart)
    for (const selector of ['.coding-home-action-secondary', '.coding-workspace-segmented', '.coding-symbol-bar']) {
      expect(reducedAndPreferences).toContain(selector)
    }
    expect(reducedAndPreferences).toContain('backdrop-filter: none;')
    expect(reducedAndPreferences).toContain('transform: none;')
    expect(forcedColors).toContain('background: Canvas;')

    // Chromium 83 selector & property hygiene across coding stylesheets
    for (const [label, css] of [
      ['coding-workspace.css', styles],
      ['project-preview-card.css', previewCardStyles],
    ] as const) {
      expect(css, label).not.toMatch(/:(?:is|where)\(/)
      expect(css, label).not.toMatch(/:not\([^)]*,[^)]*\)/)
      expect(css, label).not.toMatch(/(?:^|[;\s])inset\s*:/m)
      expect(css, label).not.toContain('@container')
      expect(css, label).not.toContain('corner-shape:')
      expect(css, label).not.toMatch(/\bdvh\b/)
      expect(css, label).not.toMatch(/\b(?:padding|margin)-inline\b/)
      expect(css, label).not.toMatch(/\b(?:min-)?inline-size\b/)

      const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '')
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
})
