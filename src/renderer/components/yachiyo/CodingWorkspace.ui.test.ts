import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { yachiyoResources } from '@/i18n/yachiyo-resources'
import { yachiyoCodingEnglish, yachiyoCodingTraditionalChinese } from '@/i18n/yachiyo-resources-coding'
import { codingErrorMessageKey, codingErrorMessagePayload } from '@/mobile/coding-projects'
import { CODING_TEMPLATE_GALLERY } from '@/mobile/coding-templates'

const barrelSource = fs.readFileSync(path.join(__dirname, 'CodingWorkspace.tsx'), 'utf8')
const codingDir = path.join(__dirname, 'coding')
const modularFiles = [
  'coding-utils.tsx',
  'useEditorHistory.ts',
  'highlightCodeLine.ts',
  'CreateProjectModal.tsx',
  'CodingHome.tsx',
  'CodingConversationView.tsx',
  'CodingFileExplorerSheet.tsx',
  'CodingCodeView.tsx',
  'CodingChangesView.tsx',
  'CodingRunView.tsx',
  'CodingProjectWorkspace.tsx',
] as const
const codingModules = Object.fromEntries(
  modularFiles.map((file) => [file, fs.readFileSync(path.join(codingDir, file), 'utf8')])
) as Record<(typeof modularFiles)[number], string>
const allCodingUiSource = [barrelSource, ...Object.values(codingModules)].join('\n')

const summarySource = fs.readFileSync(path.join(__dirname, 'CodingProjectSummary.tsx'), 'utf8')
const styles = fs.readFileSync(path.join(__dirname, 'coding-workspace.css'), 'utf8')
const previewCardStyles = fs.readFileSync(path.join(__dirname, 'project-preview-card.css'), 'utf8')
const projectsSource = fs.readFileSync(path.resolve(__dirname, '../../mobile/coding-projects.ts'), 'utf8')
const buildsSource = fs.readFileSync(path.resolve(__dirname, '../../mobile/coding-builds.ts'), 'utf8')
const changesSource = fs.readFileSync(path.resolve(__dirname, '../../mobile/coding-changes.ts'), 'utf8')
const projectStoreSource = fs.readFileSync(path.resolve(__dirname, '../../stores/codingProjectStore.ts'), 'utf8')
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

describe('Coding IDE clean-room flagship layout, modular architecture & Liquid Glass contracts', () => {
  it('splits the legacy 4,081-line CodingWorkspace into focused modules with a thin backward-compatible barrel', () => {
    expect(barrelSource.trim().split('\n').length).toBeLessThanOrEqual(10)
    expect(barrelSource).toContain("export { CodingHome } from './coding/CodingHome'")
    expect(barrelSource).toContain("export { CodingProjectWorkspace } from './coding/CodingProjectWorkspace'")
    for (const file of modularFiles) {
      expect(codingModules[file].length, `${file} should be non-empty`).toBeGreaterThan(200)
    }
  })

  it('replaces broken CodingHome bloat with pure CSS Grid actions, grouped projects, compact 14px templates, and 1-step ready creation', () => {
    const homeSource = codingModules['CodingHome.tsx']
    const modalSource = codingModules['CreateProjectModal.tsx']

    // Eliminated legacy anti-patterns from #358
    expect(allCodingUiSource).not.toContain('coding-capability-band')
    expect(allCodingUiSource).not.toContain('<Group grow')
    expect(allCodingUiSource).not.toContain('SegmentedControl')
    expect(allCodingUiSource).not.toContain('supportLabelKey')
    expect(allCodingUiSource).not.toContain('正式支持')
    expect(allCodingUiSource).not.toContain('coding-project-delete')
    expect(allCodingUiSource).not.toContain('coding-project-header')

    // Dual action buttons: pure CSS 2-column Grid, 48px height, 14px control radius
    expect(homeSource).toContain('className="coding-home-actions"')
    expect(homeSource).toContain('className="coding-home-action coding-home-action-primary"')
    expect(homeSource).toContain('className="coding-home-action coding-home-action-secondary"')
    expect(styles).toMatch(
      /\.coding-home-actions\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\);/s
    )
    expect(styles).toMatch(/\.coding-home-action\s*\{[^}]*min-height:\s*48px;[^}]*border-radius:\s*var\(--coding-r-control\);/s)

    // Conditional 44px sandbox notice, grouped 22px project container, search only when >= 4
    expect(homeSource).toContain('capability && !capability.sandboxReady')
    expect(homeSource).toContain('projects.length >= 4')
    expect(homeSource).toContain('className="coding-project-group"')
    expect(styles).toMatch(/\.coding-project-group\s*\{[^}]*border-radius:\s*var\(--coding-r-surface\);/s)
    expect(styles).toMatch(/\.coding-project-item\s*\{[^}]*min-height:\s*64px;/s)
    expect(styles).toMatch(/\.coding-row-more-btn\s*\{[^}]*min-width:\s*44px;[^}]*min-height:\s*44px;/s)
    expect(styles).toMatch(/\.coding-refresh-control\s*\{[^}]*min-width:\s*44px;[^}]*min-height:\s*44px;/s)

    // Round-4 P0-1 & P2: compact 86px templates drop data-glass="card" (keep 14px radius), deduplicated header dot, 1-step ready creation
    expect(homeSource).not.toMatch(/className="coding-template-chip-card"[^>]*data-glass="card"/)
    expect(homeSource).not.toMatch(/className="coding-template-card"[^>]*data-glass="card"/)
    expect(homeSource).not.toMatch(/coding-header-icon-btn[\s\S]{0,220}coding-status-dot/)
    expect(modalSource).toContain('singleStepMode = toolchainReadyForTarget && wizardStep === 0')
    expect(styles).toMatch(/\.coding-template-chip-card\s*\{[^}]*width:\s*148px;[^}]*height:\s*86px;/s)
    expect(styles).toMatch(
      /\.coding-template-grid\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\);/s
    )
    expect(styles).toMatch(
      /\.coding-target-picker-grid\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\);/s
    )
  })

  it('enforces Round-4 P0/P1 workspace contracts: keep-alive tabs, deterministic JS undo/redo, syntax highlight, single wide sidebar, and safe preview/logs', () => {
    const workspaceSource = codingModules['CodingProjectWorkspace.tsx']
    const codeSource = codingModules['CodingCodeView.tsx']
    const changesViewSource = codingModules['CodingChangesView.tsx']
    const runSource = codingModules['CodingRunView.tsx']
    const utilsSource = codingModules['coding-utils.tsx']

    // Unified shell header, dirty guard, and error boundary
    expect(workspaceSource).toContain('useAndroidCodingHeaderSlot')
    expect(workspaceSource).toContain('useAndroidDirtyGuard')
    expect(workspaceSource).toContain('CodingErrorBoundary')

    // Round-4 P0-4: Keep-Alive tab panels retain mounted state via CSS hidden
    expect(workspaceSource).toContain('mountedTabs')
    expect(workspaceSource).toContain('className="coding-tab-panel" hidden={tab !== \'project\'}')
    expect(workspaceSource).toContain('className="coding-tab-panel" hidden={tab !== \'conversation\'}')
    expect(workspaceSource).toContain('className="coding-tab-panel" hidden={tab !== \'run\'}')
    expect(styles).toContain('.coding-tab-panel[hidden]')

    // Round-4 P0-5: Single unified wide sidebar (256px) and zero duplicate @media (min-width: 1024px) block
    expect(styles).toMatch(/\.coding-wide-summary-slot\s*\{\s*display:\s*none;\s*\}/s)
    expect(styles).toMatch(
      /\.yachiyo-mobile-shell\[data-shell-layout='wide'\]\s+\.coding-project-layout\s*\{[^}]*grid-template-columns:\s*256px\s+minmax\(0,\s*1fr\);/s
    )
    expect(styles).toMatch(
      /\.yachiyo-mobile-shell\[data-shell-layout='wide'\]\s+\.coding-wide-summary-slot\s*\{[^}]*display:\s*flex;/s
    )
    expect(styles).not.toMatch(/\.yachiyo-mobile-shell\[data-shell-layout='wide'\]\s+\.coding-code-workspace/)
    expect(styles).not.toContain('@media (min-width: 1024px)')

    // Equal 4-column Liquid Glass segmented tabs & 3-segment Run switcher with Framer Motion layoutId
    expect(workspaceSource).toContain('LAYOUT_GROUPS.codingWorkspaceTabs')
    expect(workspaceSource).toContain('LAYOUT_IDS.codingWorkspaceTabPill')
    expect(runSource).toContain('LAYOUT_GROUPS.codingRunModes')
    expect(runSource).toContain('LAYOUT_IDS.codingRunModePill')
    expect(styles).toMatch(
      /\.coding-workspace-segmented\s*\{[^}]*grid-template-columns:\s*repeat\(4,\s*minmax\(0,\s*1fr\)\);/s
    )
    expect(styles).toMatch(/\.coding-workspace-segmented\s*\{[^}]*backdrop-filter:\s*var\(--coding-backdrop\);/s)

    // Round-4 P0-3: Deterministic JS useEditorHistory replaces execCommand('undo'/'redo'/'insertText'), plus syntax highlighting & 1-tap cancel
    expect(codeSource).toContain('useEditorHistory')
    expect(codeSource).toContain('highlightCodeLine')
    expect(codeSource).toContain('disabled={!editorHistory.canUndo}')
    expect(codeSource).toContain('disabled={!editorHistory.canRedo}')
    expect(codeSource).toContain("aria-label={String(t('重做'))}")
    expect(codeSource).toContain('className="coding-file-cancel-btn"')
    expect(codeSource).toContain('onPointerDown={(event) => event.preventDefault()}')
    expect(codeSource).not.toContain('setExpandedDirs({})')
    expect(allCodingUiSource).not.toMatch(/execCommand\(\s*['"](?:undo|redo|insertText)['"]/)
    expect(styles).toMatch(/\.coding-code-readonly\s*\{[^}]*flex:\s*1;[^}]*min-height:\s*0;[^}]*overflow:\s*auto;[^}]*font-size:\s*13\.5px;/s)
    expect(styles).toMatch(/\.coding-code-textarea\s*\{[^}]*font-size:\s*14\.5px;[^}]*line-height:\s*22px;/s)
    expect(styles).toMatch(/\.coding-code-gutter\s*\{[^}]*width:\s*42px;[^}]*line-height:\s*22px;/s)
    expect(styles).toMatch(/\.coding-code-line\s*\{[^}]*grid-template-columns:\s*42px\s+minmax\(0,\s*1fr\);/s)
    expect(styles).toMatch(/\.coding-symbol-bar\s*\{[^}]*height:\s*48px;/s)
    expect(styles).toMatch(/\.coding-symbol-btn\s*\{[^}]*min-width:\s*44px;[^}]*min-height:\s*44px;/s)

    // Scrollable CodingHome & keyboard-gated editing bottom padding
    expect(styles).toMatch(/\.coding-home\s*\{[^}]*height:\s*100%;[^}]*overflow-y:\s*auto;/s)
    expect(styles).toMatch(
      /html\[data-yachiyo-keyboard='open'\]\s+\.yachiyo-mobile-shell\s+\.coding-workspace\[data-shell-header='true'\]\[data-editing='true'\]/
    )
    expect(styles).not.toMatch(/^\.yachiyo-mobile-shell\s+\.coding-workspace\[data-shell-header='true'\]\[data-editing='true'\]/m)

    // Round-5 P1-2: In-workspace Run / ShowRuns keep unsaved drafts alive via Keep-Alive instead of prompting discard
    expect(workspaceSource).toMatch(/triggerPrimaryRun\s*=\s*useCallback\(\(\)\s*=>\s*\{\s*selectTab\('run'\)/s)
    expect(workspaceSource).toContain("onShowRuns={() => selectTab('run')}")
    expect(workspaceSource).toContain('hasUnsavedRef.current = false')
    expect(workspaceSource).toContain('onBack: navigateBackAnimated')

    // Touch targets >= 44px for Diff Reject/Apply, SAF write-back, and AI retry buttons
    expect(changesViewSource).toContain('coding-diff-action-btn coding-diff-action-reject')
    expect(changesViewSource).toContain('coding-diff-action-btn coding-diff-action-apply')
    expect(workspaceSource).toContain('className="coding-sync-back-btn"')
    expect(codingModules['CodingConversationView.tsx']).toContain('className="coding-chat-retry-btn"')
    expect(styles).toMatch(/\.coding-diff-action-btn\s*\{[^}]*min-height:\s*44px;/s)
    expect(styles).toMatch(/\.coding-sync-back-btn\s*\{[^}]*min-height:\s*44px;/s)
    expect(styles).toMatch(/\.coding-chat-retry-btn\s*\{[^}]*min-height:\s*44px;/s)
    expect(styles).toMatch(/\.coding-diff-line\s*\{[^}]*grid-template-columns:\s*42px\s+minmax\(0,\s*1fr\);/s)
    expect(styles).toMatch(/\.coding-diff-code\s*\{[^}]*white-space:\s*pre;/s)

    // Round-4/6 P0 & P1 Run tab: AdaptiveSelect (no raw <select>), 3000-line log cap, isolated previewSeqRef + buildSeqRef + AbortController, no data-glass="chrome" on FAB
    expect(runSource).not.toContain("t('手机 375px')")
    expect(runSource).not.toContain('<select')
    expect(runSource).toContain('<AdaptiveSelect')
    expect(runSource).toContain('previewSeqRef')
    expect(runSource).toContain('buildSeqRef')
    expect(runSource).toContain('previewAbortRef')
    expect(runSource).toContain('stoppingPreview')
    expect(runSource).toContain('MAX_LOG_RENDER_LINES')
    expect(runSource).toContain('sandbox="allow-scripts allow-same-origin allow-forms allow-modals"')
    expect(runSource).not.toMatch(/className="coding-ai-fix-fab"[^>]*data-glass="chrome"/)
    expect(utilsSource).toContain('PREVIEW_READY_TIMEOUT_MS = 40_000')
    expect(utilsSource).toContain('MAX_LOG_RENDER_LINES = 3_000')
    expect(runSource).toContain('await stopCodingBuildRun(run)')
    expect(runSource).toContain('logCursorRef.current.stdoutOffset')
    expect(runSource).toContain('logCursorRef.current.stderrOffset')
  })

  it('hardens render loops, preview AbortSignal/45s cap, changeset TOCTOU/revert safety, project rollback, and Android Java plugins', () => {
    const utilsSource = codingModules['coding-utils.tsx']

    // Stable empty arrays eliminate infinite useEffect loops
    expect(utilsSource).toContain('export const EMPTY_PROJECTS: readonly CodingProjectRecord[] = []')
    expect(utilsSource).toContain('export const EMPTY_CHANGES: readonly CodingChangeSet[] = []')
    expect(utilsSource).toContain('export const EMPTY_BUILDS: readonly CodingBuildRun[] = []')
    expect(utilsSource).toContain('export const EMPTY_ARTIFACTS: readonly CodingArtifact[] = []')
    expect(summarySource).toContain('const EMPTY_BUILDS: readonly CodingBuildRun[] = []')
    expect(allCodingUiSource).not.toMatch(/data:\s*(?:projects|changes|builds|artifacts)\s*=\s*\[\]/)

    // TS native declarations & mobile stores
    expect(workspaceNativeSource).toContain('findAvailablePort()')
    expect(workspaceNativeSource).toContain('waitForPreviewReady(')
    expect(workspaceNativeSource).toContain('workspaceKey?: string')
    expect(buildsSource).toContain('Math.min(options.timeoutMs ?? 15_000, 45_000)')
    expect(buildsSource).toContain('signal?: AbortSignal')
    expect(buildsSource).toContain("error: 'preview_cancelled'")
    expect(buildsSource).toContain('workingDirectory: project.workspaceKey')
    expect(projectsSource).toContain("workspaceKey.startsWith('content://')")
    expect(projectsSource).toContain('pickNative({ projectId })')
    expect(projectsSource).toContain('deleteWorkspaceIfUnshared')
    expect(changesSource).toContain('workingDirectory: project.workspaceKey')
    expect(changesSource).toContain('postApprovalConflict')
    expect(changesSource).toContain('findRevertDrift')
    expect(changesSource).toContain('coding_revert_conflict:')
    expect(changesSource).toMatch(/put\('changesets',\s*conflict\)[\s\S]{0,160}notifyChangeSetsChanged\(project\.id\)/)
    expect(changesSource).toMatch(/put\('changesets',\s*failed\)[\s\S]{0,160}notifyChangeSetsChanged\(project\.id\)/)
    expect(mobilePlatformSource).toContain('public async sandboxRead(params: { filePath: string; workingDirectory?: string })')
    expect(mobilePlatformSource).toContain('public async sandboxWrite(params: { filePath: string; content: string; workingDirectory?: string })')

    // Round-5 & Round-6 P0/P1/P2 contracts: isolated previewSeqRef + cancel busy-clear + stoppingPreview + error surfacing + EADDRINUSE retry,
    // Keep-Alive workspaceRevision sync + deleted-file banner + scroll line preservation + openReqSeqRef + gutter lineCount memo,
    // IME symbol settle + adjacency coalesce, swipe blocks + FLIP origin + Apple rubber band, store polling throttle, and Java concurrency/SAF safety
    const runSource = codingModules['CodingRunView.tsx']
    const codeSource = codingModules['CodingCodeView.tsx']
    const workspaceSource = codingModules['CodingProjectWorkspace.tsx']
    const changesViewSource = codingModules['CodingChangesView.tsx']
    const conversationSource = codingModules['CodingConversationView.tsx']
    const homeSource = codingModules['CodingHome.tsx']
    const editorHistorySource = codingModules['useEditorHistory.ts']
    const modalSource = codingModules['CreateProjectModal.tsx']

    expect(runSource).toContain('useCodingBuildRuns(projectId, { active: isActive })')
    expect(runSource).toMatch(/cancelPreviewStartup[\s\S]{0,360}setPreviewBusy\(false\)/)
    expect(runSource).toContain('previewStartingRunRef.current?.id === run.id')
    expect(runSource).toContain('disabled={stoppingPreview}')
    expect(runSource).toContain('isPortInUseError(rawOutput)')
    expect(runSource).toContain('setPreviewError(message)')

    expect(workspaceSource).toContain('workspaceRevision={workspaceRevision}')
    expect(workspaceSource).toContain('onWorkspaceFilesChanged={bumpWorkspaceRevision}')
    expect(workspaceSource).toContain('consumeSharedOrigin')
    expect(homeSource).toContain('captureSharedOrigin')
    expect(homeSource).toContain("DEVELOP_QUICK_ACTION_EVENT = 'yachiyo:develop-quick-action'")
    expect(homeSource).toContain('consumePendingDevelopQuickAction')
    expect(homeSource).toContain('clearPendingDevelopQuickAction')
    expect(homeSource).toContain('useAppleRubberBand')
    expect(conversationSource).toContain('useAppleRubberBand')
    expect(changesViewSource).toContain('useAppleRubberBand')
    expect(runSource).toContain('useAppleRubberBand')
    expect(codeSource).toContain('useAppleRubberBand')
    expect(codingModules['CodingFileExplorerSheet.tsx']).toContain('attachAppleRubberBand')

    // Horizontal swipe-blocking on all wide scrollable surfaces inside Coding IDE
    expect(homeSource).toMatch(/coding-filter-pills[\s\S]{0,120}data-yachiyo-tab-swipe="block"/)
    expect(changesViewSource).toContain('className="coding-diff-scroll" data-yachiyo-tab-swipe="block"')
    expect(codeSource).toMatch(/coding-code-frame[\s\S]{0,120}data-yachiyo-tab-swipe="block"/)
    expect(codeSource).toMatch(/coding-code-readonly[\s\S]{0,120}data-yachiyo-tab-swipe="block"/)

    expect(changesViewSource).toContain('mutatesWorkspace: true')
    expect(codeSource).toContain('coding-disk-conflict-bar')
    expect(codeSource).toContain('coding-disk-conflict-btn-primary')
    expect(codeSource).toContain("kind: 'deleted'")
    expect(codeSource).toContain('openReqSeqRef')
    expect(codeSource).toContain('pendingScrollLineRef')
    expect(codeSource).toContain('gutterItems')
    expect(codeSource).toContain('useLayoutEffect')
    expect(codeSource).toContain('if (editing) return []')
    expect(codeSource).toContain('invalidateCodingProject(project.id)')
    expect(codeSource).toContain('wideExplorerHost.offsetParent !== null')
    expect(codeSource).toContain('onCompositionStart')
    expect(codeSource).toContain('onCompositionEnd')

    expect(editorHistorySource).toContain('selectionStart = 0')
    expect(editorHistorySource).toContain('syncSelection')
    expect(editorHistorySource).toContain('beginComposition')
    expect(editorHistorySource).toContain('endComposition')
    expect(editorHistorySource).toContain('insertWithCompositionSettle')
    expect(editorHistorySource).toContain('isAdjacentToLastEdit')
    expect(modalSource).toContain('nameTouchedRef')
    expect(modalSource).toContain('storageLow')
    expect(modalSource).toContain('disabled={isFormInvalid || storageLow}')

    expect(projectStoreSource).toContain("run.kind !== 'preview'")
    expect(projectStoreSource).toContain('pollPreview ? 15_000 : false')

    expect(codingErrorMessagePayload(new Error('coding_revert_conflict:src/app.ts'))).toEqual({
      key: '文件 {{path}} 在变更后已被修改，为避免覆盖手动改动已中止撤销。',
      params: { path: 'src/app.ts' },
    })
    expect(codingErrorMessagePayload(new Error('coding_file_changed:src/main.ts'))).toEqual({
      key: '文件 {{path}} 在等待审批期间已发生变化，请重新检查变更集。',
      params: { path: 'src/main.ts' },
    })
    expect(projectsSource).toMatch(/syncAttempted = true\s+const synced = await syncCodingExternalWorkspace/)

    // Android Java plugins: bounded executors, striped path locks (write/edit/delete/writePluginFile), rootfsLifecycleLock,
    // 8KB binary head pre-probe in grep, UUID atomic temp files, UTF-8 boundary readSlice, preview pruning,
    // bidirectional SAF mirror pruning, corrupt-name skip stats, duplicate SAF cleanup & write rollback
    expect(sandboxJava).toContain('resolveCallWorkspace(PluginCall call, boolean createIfMissing)')
    expect(sandboxJava).toContain('requested.startsWith("content://")')
    expect(sandboxJava).toContain('walkFiles(File workspaceRoot, File directory, boolean apkScan')
    expect(sandboxJava).toContain('createBoundedFileExecutor()')
    expect(sandboxJava).toContain('fileExecutor.execute(')
    expect(sandboxJava).toContain('PATH_LOCKS')
    expect(sandboxJava).toContain('rootfsLifecycleLock')
    expect(sandboxJava).toContain('synchronized (lockForPath(target))')
    expect((sandboxJava.match(/synchronized \(lockForPath\(target\)\)/g) || []).length).toBeGreaterThanOrEqual(4)
    expect(sandboxJava).toContain('installer.isInstalled()')
    expect(sandboxJava).toContain('isBinaryFileHead(')
    expect(sandboxJava).toContain('grepFileContent(')
    expect(sandboxJava).toContain('writeAtomically(File target, byte[] bytes)')
    expect(sandboxJava).toContain('UUID.randomUUID() + ".yachiyo.tmp"')
    expect(sandboxJava).toContain('utf8SafeLength(byte[] bytes, int total)')
    expect(workspaceJava).toContain('SYNC_PRUNED_DIRS')
    expect(workspaceJava).toContain('mimeTypeForFileName(')
    expect(workspaceJava).toContain('createBoundedProbeExecutor()')
    expect(workspaceJava).not.toContain('newCachedThreadPool')
    expect(workspaceJava).toContain('collectExpiredPreviewRemovals(')
    expect(workspaceJava).toContain('previouslySynced.contains(relPath)')
    expect(workspaceJava).toContain('pruneMirrorEntries(')
    expect(workspaceJava).toContain('deleteTrackedSubtree(')
    expect(workspaceJava).toContain('classifySafEntryName(')
    expect(workspaceJava).toContain('stats.skipped += 1')
    expect(workspaceJava).toContain('Map<String, List<DocumentFile>> existing')
    expect(workspaceJava).toContain('if (createdNew)')
    expect(workspaceJava).toContain('.saf-manifest')
    expect(workspaceJava).not.toContain('createFile("application/octet-stream"')

    // Round-7 P0/P1 contracts (#638 P0-6/P0-7/P1-12 + #636 P0-2/P0-3):
    // createOnly atomic guard + symlink filter + non-destructive approval denial,
    // uncontrolled IME-safe <textarea> + Android insertLineBreak auto-indent + 16 MiB history budget + viewport windowing,
    // save preserves edit mode/undo + guarded run navigation + bounded incremental log buffer + preview unmount stop,
    // uncapped card-rect FLIP expand/collapse + interactive left-edge swipe-back + inner-container rubber-band.
    expect(sandboxJava).toContain('writeFileAtomically(File target, byte[] bytes, boolean createOnly)')
    expect(sandboxJava).toContain('sandbox_file_already_exists')
    expect(sandboxJava).toContain('Files.isSymbolicLink(child.toPath())')
    expect(codeSource).toContain('createOnly: true')
    expect(codeSource).toContain('flatFiles.includes(validated)')
    expect(projectsSource).toContain("message === 'sandbox_background_approval_denied'")
    expect(codeSource).toContain('defaultValue={content}')
    expect(codeSource).not.toContain('value={content}')
    expect(codeSource).toContain("nativeEvent?.inputType === 'insertLineBreak'")
    expect(codeSource).toContain('computeVisibleLineWindow(')
    expect(codeSource).toContain('highlightCodeLinesSlice(')
    expect(codeSource).toContain('gutterWindow.topSpacerPx')
    expect(codeSource).toContain('readonlyWindow.topSpacerPx')
    expect(codeSource).toContain("triggerHaptic('confirm')")
    expect(codeSource).toMatch(/save\s*=\s*useCallback[\s\S]{0,1100}setSavedContent\(liveContent\)/)
    expect(codeSource).not.toMatch(/save\s*=\s*useCallback[\s\S]{0,1200}setEditing\(false\)/)
    expect(editorHistorySource).toContain('EDITOR_HISTORY_MAX_BYTES = 16 * 1024 * 1024')
    expect(editorHistorySource).toContain('enforceHistoryBudget')
    expect(buildsSource).toContain('MAX_BUILD_LOG_BUFFER_CHARS = 256 * 1024')
    expect(buildsSource).toContain('appendBuildLogChunk(')
    expect(runSource).toContain('appendBuildLogChunk(')
    expect(runSource).toContain('onGuardedNavigate')
    expect(runSource).toContain('useAppleRubberBand(logContainerRef, logContentRef')
    expect(runSource).toContain('useAppleRubberBand(artifactsScrollRef, artifactsPaneRef')
    expect(workspaceSource).toContain('onGuardedNavigate={guardedNavigate}')
    expect(workspaceSource).toContain('activePreviewRunsRef')
    expect(workspaceSource).toContain('stopCodingBuildRun(run)')
    expect(workspaceSource).toContain('navigateBackAnimated')
    expect(workspaceSource).toContain('EDGE_ZONE_PX = 28')
    expect(workspaceSource).not.toContain('Math.max(-64, Math.min(64')
    expect(workspaceSource).not.toContain('Math.max(-180, Math.min(180')
  })

  it('routes static workspace copy through the Yachiyo translation catalog with full zh-Hans/en/zh-Hant parity', () => {
    expect(allCodingUiSource).toContain("import { useTranslation } from 'react-i18next'")
    const literalKeys = [...`${allCodingUiSource}\n${summarySource}`.matchAll(/\bt\(\s*'([^']+)'/g)].map(
      (match) => match[1]
    )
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
      'sandbox_background_approval_denied',
      'sandbox_file_already_exists',
      'preview_cancelled',
      'coding_revert_conflict:src/app.ts',
      'coding_file_changed:src/app.ts',
    ]) {
      const key = codingErrorMessageKey(new Error(code))
      expect(key && key in yachiyoCodingEnglish, `Missing error mapping for ${code}`).toBe(true)
    }
  })

  it('preserves dual-theme harmony, Moon Paper pill contrast, thermal/accessibility fallbacks, and Android 11 Chromium 83 CSS hygiene', () => {
    // Shared theme-independent geometry tokens (Flow Glass === Moon Paper)
    expect(styles).toContain('--yachiyo-header-height')
    expect(styles).toContain('--yachiyo-dock-height')
    expect(styles).toContain('-webkit-tap-highlight-color: transparent;')

    // Round-4 P0-2: Zero hardcoded cold grays or iOS blue shadows; Moon Paper segmented pill contrast tokens
    expect(styles).not.toContain('#fafbfd')
    expect(styles).not.toContain('#f1f4f9')
    expect(styles).not.toContain('rgba(0, 122, 255')
    expect(styles).toContain("html[data-yachiyo-appearance='moon-paper']")
    expect(styles).toContain('--coding-segmented-track')
    expect(styles).toContain('--coding-segmented-pill')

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

    // Round-5 P0-1: Portal roots inherit all --coding-* tokens across light/dark & Flow Glass/Moon Paper
    for (const portalRoot of ['.coding-create-modal', '.coding-file-sheet', '.coding-glass-menu']) {
      expect(styles).toContain(portalRoot)
      expect(styles).toContain(`html[data-theme='dark'] ${portalRoot}`)
      expect(styles).toContain(`html[data-yachiyo-appearance='moon-paper'] ${portalRoot}`)
      expect(styles).toContain(`html[data-yachiyo-appearance='moon-paper'][data-theme='dark'] ${portalRoot}`)
    }
    expect(styles).toMatch(
      /\.yachiyo-mobile-shell\[data-shell-layout='wide'\]\s+\.coding-file-breadcrumb\s*\{[^}]*pointer-events:\s*none;/s
    )

    // Round-6 P1: Apple spring motion tokens replace stiff ease-out transitions across Coding IDE
    expect(styles).toContain('--coding-ease-spring:')
    expect(styles).toContain('--coding-ease-apple:')
    expect(styles).toContain('--coding-press-scale:')
    expect(styles).not.toContain('ease-out')

    // Round-5 P0-1b: Zero flex+gap declarations in coding-workspace.css for Android 11 Chromium 83 compatibility
    const strippedCodingCss = styles.replace(/\/\*[\s\S]*?\*\//g, '')
    const flexGapSelectors = [...strippedCodingCss.matchAll(/([^{}]+)\{([^{}]+)\}/g)]
      .filter(
        (match) =>
          /display:\s*(?:inline-)?flex\b/.test(match[2]) && /(?:^|[;\s])(?:row-|column-)?gap\s*:/.test(match[2])
      )
      .map((match) => match[1].trim())
    expect(flexGapSelectors).toEqual([])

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
