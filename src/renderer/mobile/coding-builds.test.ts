import { describe, expect, it } from 'vitest'
import {
  analyzeBuildLog,
  appendBuildLogChunk,
  artifactPathMatches,
  buildErrorFixPrompt,
  buildPreviewCommand,
  classifyBuildLogLine,
  createEmptyBuildLogState,
  deterministicPreviewPort,
  isPortInUseError,
  waitForLocalPreviewReady,
} from './coding-builds'
import { buildOperationUnifiedDiff } from './coding-changes'
import { codingTemplateFiles, sanitizePackageSlug } from './coding-templates'

describe('coding artifact profile policy', () => {
  it('accepts only declared Capacitor debug APK paths', () => {
    const patterns = ['android/app/build/outputs/apk/debug/*.apk']
    expect(artifactPathMatches('android/app/build/outputs/apk/debug/app-debug.apk', patterns)).toBe(true)
    expect(artifactPathMatches('android/app/build/outputs/apk/release/app-release.apk', patterns)).toBe(false)
    expect(artifactPathMatches('unrelated.apk', patterns)).toBe(false)
  })

  it('supports recursive web artifact patterns', () => {
    expect(artifactPathMatches('dist/assets/index.js', ['dist/**'])).toBe(true)
    expect(artifactPathMatches('outside/index.js', ['dist/**'])).toBe(false)
  })
})

describe('build log diagnostics and AI error-fix prompts', () => {
  it('classifies TypeScript, Gradle, Python, npm errors and warnings accurately', () => {
    const sample = [
      'vite v7.2.6 building for production...',
      'src/main.ts(12,5): error TS2322: Type "number" is not assignable to type "string".',
      'npm WARN deprecated inflight@1.0.6',
      'FAILURE: Build failed with an exception.',
      'Traceback (most recent call last):',
      'warning: unused variable x',
      'Build finished with errors.',
    ].join('\n')

    expect(classifyBuildLogLine('src/main.ts: error TS2322: bad type')).toBe('error')
    expect(classifyBuildLogLine('e: file:///app/Main.kt:12:5 Unresolved reference')).toBe('error')
    expect(classifyBuildLogLine('note: this is an ordinary note line')).toBe('plain')
    expect(classifyBuildLogLine('file: src/index.ts loaded successfully')).toBe('plain')
    expect(classifyBuildLogLine('npm WARN deprecated pkg')).toBe('warning')
    expect(classifyBuildLogLine('transforming modules...')).toBe('plain')

    const analysis = analyzeBuildLog(sample)
    expect(analysis.totalLines).toBe(7)
    expect(analysis.errorCount).toBe(3)
    expect(analysis.warningCount).toBe(2)
    expect(analysis.errorLines.map((line) => line.number)).toEqual([2, 4, 5])
  })

  it('captures multi-line Python/JS stack frames for AI repair and derives per-project preview ports', () => {
    const tracebackLog = [
      'Traceback (most recent call last):',
      '  File "main.py", line 14, in <module>',
      '    run_app()',
      '  File "main.py", line 8, in run_app',
      'TypeError: unsupported operand type(s)',
    ].join('\n')
    const analysis = analyzeBuildLog(tracebackLog)
    expect(analysis.errorContextLines.map((line) => line.number)).toEqual([1, 2, 4, 5])

    const prompt = buildErrorFixPrompt({
      projectName: 'PyTool',
      targetLabel: 'Python',
      runKind: 'build',
      command: 'python3 main.py',
      exitCode: 1,
      log: tracebackLog,
    })
    expect(prompt).toContain('File "main.py", line 14')
    expect(prompt).toContain('TypeError:')

    const portA = deterministicPreviewPort('project-alpha')
    const portB = deterministicPreviewPort('project-beta')
    expect(portA).toBeGreaterThanOrEqual(4173)
    expect(portA).toBeLessThan(6173)
    expect(portA).not.toBe(portB)
    expect(buildPreviewCommand('web-static', portA)).toBe(`python3 -m http.server ${portA} --bind 127.0.0.1`)
    expect(buildPreviewCommand('web-vite', portB)).toBe(`npm run dev -- --host 127.0.0.1 --port ${portB} --strictPort`)
  })

  it('generates a bounded structured AI error-fix prompt with key errors and tail', () => {
    const prompt = buildErrorFixPrompt({
      projectName: 'PocketCalc',
      targetLabel: 'Vite + TypeScript',
      runKind: 'build',
      command: 'npm run build',
      exitCode: 2,
      log: 'Compiling...\nsrc/app.ts(4,10): error TS2304: Cannot find name "foo".\n',
    })

    expect(prompt).toContain('PocketCalc')
    expect(prompt).toContain('Vite + TypeScript')
    expect(prompt).toContain('exit code 2')
    expect(prompt).toContain('npm run build')
    expect(prompt).toContain('error TS2304')
    expect(prompt).toContain('L2:')
  })
})

describe('unified diff builder', () => {
  it('emits localized hunks with surrounding context instead of replacing untouched lines', () => {
    const before = Array.from({ length: 12 }, (_, idx) => `const line${idx + 1} = ${idx + 1}`).join('\n')
    const after = before.replace('const line6 = 6', 'const line6 = 60')
    const diff = buildOperationUnifiedDiff(
      { kind: 'update', path: 'src/index.ts', content: after, baseSha256: 'abc', baseContent: before },
      2
    )

    expect(diff.added).toBe(1)
    expect(diff.removed).toBe(1)
    expect(diff.hunkCount).toBe(1)
    expect(diff.lines.some((line) => line.kind === 'hunk' && line.text.includes('@@ -4,5 +4,5 @@'))).toBe(true)
    expect(diff.lines.some((line) => line.kind === 'del' && line.text === '-const line6 = 6' && line.oldLine === 6)).toBe(true)
    expect(diff.lines.some((line) => line.kind === 'add' && line.text === '+const line6 = 60' && line.newLine === 6)).toBe(true)
    // Untouched line1 is outside 2-line context window and should not bloat the diff.
    expect(diff.raw).not.toContain('const line1 = 1')
  })

  it('handles create and delete operations with accurate counts', () => {
    const created = buildOperationUnifiedDiff({ kind: 'create', path: 'hello.py', content: 'print(1)\nprint(2)\n' })
    expect(created.added).toBe(2)
    expect(created.removed).toBe(0)
    expect(created.raw).toContain('--- /dev/null')
    expect(created.raw).toContain('+++ b/hello.py')

    const deleted = buildOperationUnifiedDiff({
      kind: 'delete',
      path: 'old.txt',
      baseSha256: 'abc',
      baseContent: 'bye\n',
    })
    expect(deleted.added).toBe(0)
    expect(deleted.removed).toBe(1)
    expect(deleted.raw).toContain('+++ /dev/null')
  })
})

describe('coding templates hygiene and runtime coverage', () => {
  it('sanitizes non-ASCII project names into valid npm package slugs', () => {
    expect(sanitizePackageSlug('我的待办应用')).toBe('yachiyo-app')
    expect(sanitizePackageSlug('  My Cool App!!  ')).toBe('my-cool-app')
  })

  it('escapes HTML special characters and supports Node.js and Python templates', () => {
    const web = codingTemplateFiles('web-static', 'A <script>& "B"', 'com.example.a')
    const indexHtml = web.find((file) => file.path === 'index.html')?.content ?? ''
    expect(indexHtml).not.toContain('<script>&')
    expect(indexHtml).toContain('&lt;script&gt;&amp; &quot;B&quot;')

    const node = codingTemplateFiles('node', 'My CLI', 'com.example.cli')
    expect(node.map((file) => file.path)).toEqual(['package.json', 'src/index.mjs', 'test/index.test.mjs'])

    const py = codingTemplateFiles('python', 'My Script', 'com.example.py')
    expect(py.map((file) => file.path)).toEqual(['main.py', 'tests/test_main.py', 'README.md'])
  })
})

describe('waitForLocalPreviewReady AbortSignal cancellation and port collision detection', () => {
  it('returns preview_cancelled immediately when signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    const result = await waitForLocalPreviewReady({
      port: 4173,
      timeoutMs: 40_000,
      signal: controller.signal,
    })
    expect(result).toEqual({ ready: false, error: 'preview_cancelled' })
  })

  it('detects EADDRINUSE and Vite/Python port-in-use logs without false positives', () => {
    expect(isPortInUseError('Error: listen EADDRINUSE: address already in use 127.0.0.1:4173')).toBe(true)
    expect(isPortInUseError('OSError: [Errno 98] Address already in use')).toBe(true)
    expect(isPortInUseError('Error: Port 4173 is already in use')).toBe(true)
    expect(isPortInUseError('VITE v7.2.6 ready in 320 ms\nLocal: http://127.0.0.1:4173/')).toBe(false)
    expect(isPortInUseError('')).toBe(false)
  })
})

describe('appendBuildLogChunk incremental ring buffer', () => {
  it('stitches partial lines and CRLF split across poll chunks while classifying incrementally', () => {
    let state = createEmptyBuildLogState()
    state = appendBuildLogChunk(state, 'vite building...\r')
    expect(state.lines).toHaveLength(1)
    expect(state.lines[0].text).toBe('vite building...')

    state = appendBuildLogChunk(state, '\nsrc/app.ts(5,1): error TS23')
    expect(state.lines).toHaveLength(2)
    expect(state.lines[1].number).toBe(2)

    state = appendBuildLogChunk(state, '22: Type mismatch\nnpm WARN deprecated foo\n')
    expect(state.lines).toHaveLength(3)
    expect(state.lines[1]).toEqual({
      number: 2,
      text: 'src/app.ts(5,1): error TS2322: Type mismatch',
      severity: 'error',
    })
    expect(state.lines[2]).toEqual({
      number: 3,
      text: 'npm WARN deprecated foo',
      severity: 'warning',
    })
    expect(state.errorCount).toBe(1)
    expect(state.warningCount).toBe(1)
    expect(state.totalLines).toBe(3)
  })

  it('bounds retained lines and rawText tail with accurate remaining severity counts', () => {
    let state = createEmptyBuildLogState()
    const chunks = [
      'error: early failure\n',
      'warning: early warn\n',
      'line 3 ok\n',
      'line 4 ok\n',
      'error: late failure\n',
    ]
    for (const chunk of chunks) {
      state = appendBuildLogChunk(state, chunk, { maxLines: 3, maxChars: 64 })
    }
    expect(state.truncated).toBe(true)
    expect(state.lines.map((l) => l.number)).toEqual([3, 4, 5])
    expect(state.totalLines).toBe(5)
    expect(state.errorCount).toBe(1)
    expect(state.warningCount).toBe(0)
    expect(state.rawText.length).toBeLessThanOrEqual(64)
    expect(state.rawText).toContain('error: late failure')
  })
})
