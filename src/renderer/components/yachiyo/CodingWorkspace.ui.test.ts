import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { yachiyoResources } from '@/i18n/yachiyo-resources'
import { yachiyoCodingEnglish, yachiyoCodingTraditionalChinese } from '@/i18n/yachiyo-resources-coding'
import { CODING_TEMPLATE_GALLERY } from '@/mobile/coding-templates'
import { codingErrorMessageKey } from '@/mobile/coding-projects'

const source = fs.readFileSync(path.join(__dirname, 'CodingWorkspace.tsx'), 'utf8')
const styles = fs.readFileSync(path.join(__dirname, 'coding-workspace.css'), 'utf8')
const previewCardStyles = fs.readFileSync(path.join(__dirname, 'project-preview-card.css'), 'utf8')

function interpolationTokens(value: string): string[] {
  return [...value.matchAll(/{{\s*([^},\s]+).*?}}/g)].map((match) => match[1]).sort()
}

describe('Coding home Flow Glass contracts', () => {
  it('uses dedicated panel, control, and empty-state materials', () => {
    expect(source).toContain('className="coding-home-action coding-home-action-primary"')
    expect(source).toContain('className="coding-home-action coding-home-action-secondary"')
    expect(source).toContain('className="coding-empty-state"')
    expect(styles).toMatch(
      /\.coding-capability-band\s*\{[^}]*border-radius:\s*var\(--flow-r-panel\);/s,
    )
    expect(styles).toMatch(/\.coding-home-action\.mantine-Button-root\s*\{[^}]*min-height:\s*52px;/s)
    // Content cards have glass fill and highlights, without a filter per row.
    expect(styles).not.toMatch(/backdrop-filter:\s*blur\(/)
    expect(styles).toMatch(
      /\.coding-empty-state\s*\{[^}]*min-height:\s*60px;[^}]*border-radius:\s*var\(--flow-r-content\)/s,
    )
  })

  it('keeps the refresh control accessible and large enough to touch', () => {
    expect(source).toContain("aria-label={String(t('刷新本地工具链状态'))}")
    expect(styles).toMatch(
      /\.coding-refresh-control\.mantine-Button-root\s*\{[^}]*min-width:\s*44px;[^}]*min-height:\s*44px;/s,
    )
    expect(styles).toMatch(
      /\.coding-refresh-control\.mantine-Button-root\s*\{[^}]*border-radius:\s*var\(--yachiyo-r-control\);/s,
    )
  })

  it('routes static workspace copy through the Yachiyo translation catalog with full zh-Hans/en/zh-Hant parity', () => {
    expect(source).toContain("import { useTranslation } from 'react-i18next'")
    const literalKeys = [...source.matchAll(/\bt\(\s*'([^']+)'/g)].map((match) => match[1])
    expect(literalKeys.length).toBeGreaterThan(30)
    expect(literalKeys.filter((key) => !(key in yachiyoResources.en))).toEqual([])
    expect(yachiyoResources.en['手机开发']).toBe('Mobile development')
    expect(yachiyoResources.en['开发']).toBe('Develop')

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

  it('removes material effects for accessibility fallbacks', () => {
    const reducedStart = styles.indexOf('[data-yachiyo-liquid-glass-quality="reduced"]')
    const forcedStart = styles.indexOf('@media (forced-colors: active)')
    const reducedAndPreferences = styles.slice(reducedStart, forcedStart)
    const forcedColors = styles.slice(forcedStart)

    for (const selector of ['.coding-capability-band', '.coding-home-action', '.coding-empty-state']) {
      expect(reducedAndPreferences).toContain(selector)
      expect(forcedColors).toContain(selector)
    }
    expect(reducedAndPreferences).toContain('backdrop-filter: none;')
    expect(reducedAndPreferences).toContain('transform: none;')
    expect(forcedColors).toContain('background: Canvas;')
  })

  it('ships flagship IDE capabilities and enforces strict Android 11 Chromium 83 CSS compliance', () => {
    // Flagship IDE features wired cleanly in CodingWorkspace.tsx
    expect(source).toContain('CODING_TEMPLATE_GALLERY')
    expect(source).toContain('deleteCodingProject')
    expect(source).toContain('buildOperationUnifiedDiff')
    expect(source).toContain('revertCodingChangeSet')
    expect(source).toContain('analyzeBuildLog')
    expect(source).toContain('buildErrorFixPrompt')
    expect(source).toContain("t('AI 编程')")
    expect(source).toContain("t('文件')")
    expect(source).toContain("t('变更 Diff')")
    expect(source).toContain("t('构建与预览')")
    expect(source).toContain("t('修复构建报错')")
    expect(source).toContain("t('把报错发给 AI 修复')")
    expect(source).toContain("t('手机 375px')")
    expect(source).toContain("t('新建文件')")
    expect(source).toContain("t('删除文件')")
    expect(source).toContain('/settings/developer-environment')

    // #283/#286 P0/P1 real-device reliability contracts
    expect(source).toContain('sandbox="allow-scripts allow-forms allow-modals"')
    expect(source).toContain('pickPreviewPort')
    expect(source).toContain('waitForLocalPreviewReady')
    expect(source).toContain('cancelTaskGeneration')
    expect(source).toContain('syncCodingExternalWorkspace')
    expect(source).toContain('isBinaryFilePath')
    expect(source).toContain('coding-symbol-bar')
    expect(source).toContain('message.error')
    expect(source).toContain('key={project.id}')
    expect(source).not.toContain('5173 --strictPort')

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
