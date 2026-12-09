import { describe, expect, it } from 'vitest'
import { highlightCodeLine, highlightCodeLines, highlightCodeLinesSlice } from './highlightCodeLine'

describe('highlightCodeLine zero-dependency tokenizer', () => {
  it('tokenizes TypeScript keywords, types, functions, strings, numbers, and comments', () => {
    const tokens = highlightCodeLine('export const count: Number = compute(42, "ok") // done', 'TS')
    expect(tokens.some((tok) => tok.kind === 'keyword' && tok.text === 'export')).toBe(true)
    expect(tokens.some((tok) => tok.kind === 'keyword' && tok.text === 'const')).toBe(true)
    expect(tokens.some((tok) => tok.kind === 'type' && tok.text === 'Number')).toBe(true)
    expect(tokens.some((tok) => tok.kind === 'fn' && tok.text === 'compute')).toBe(true)
    expect(tokens.some((tok) => tok.kind === 'number' && tok.text === '42')).toBe(true)
    expect(tokens.some((tok) => tok.kind === 'string' && tok.text === '"ok"')).toBe(true)
    expect(tokens.some((tok) => tok.kind === 'comment' && tok.text === '// done')).toBe(true)
    expect(tokens.map((tok) => tok.text).join('')).toBe('export const count: Number = compute(42, "ok") // done')
  })

  it('tokenizes HTML tags/attributes, CSS custom properties, JSON keys, and Python comments', () => {
    const html = highlightCodeLine('<button class="primary">Go</button>', 'HTML')
    expect(html.some((tok) => tok.kind === 'tag' && tok.text === '<button')).toBe(true)
    expect(html.some((tok) => tok.kind === 'attr' && tok.text === 'class')).toBe(true)
    expect(html.some((tok) => tok.kind === 'string' && tok.text === '"primary"')).toBe(true)

    const css = highlightCodeLine('  --coding-accent: #007aff; /* brand */', 'CSS')
    expect(css.some((tok) => tok.kind === 'attr' && tok.text === '--coding-accent')).toBe(true)
    expect(css.some((tok) => tok.kind === 'number' && tok.text === '#007aff')).toBe(true)
    expect(css.some((tok) => tok.kind === 'comment' && tok.text === '/* brand */')).toBe(true)

    const json = highlightCodeLine('  "enabled": true, "port": 4173', 'JSON')
    expect(json.some((tok) => tok.kind === 'attr' && tok.text === '"enabled"')).toBe(true)
    expect(json.some((tok) => tok.kind === 'keyword' && tok.text === 'true')).toBe(true)
    expect(json.some((tok) => tok.kind === 'number' && tok.text === '4173')).toBe(true)

    const py = highlightCodeLine('def greet(): # hi', 'PY')
    expect(py.some((tok) => tok.kind === 'keyword' && tok.text === 'def')).toBe(true)
    expect(py.some((tok) => tok.kind === 'fn' && tok.text === 'greet')).toBe(true)
    expect(py.some((tok) => tok.kind === 'comment' && tok.text === '# hi')).toBe(true)
  })

  it('bypasses tokenization on overly long minified lines for 60fps safety', () => {
    const longLine = 'const x = 1; '.repeat(100)
    const tokens = highlightCodeLine(longLine, 'JS')
    expect(tokens).toEqual([{ kind: 'plain', text: longLine }])
  })

  it('does not misclassify CSS pseudo-class selectors as CSS properties', () => {
    const selectorLine = highlightCodeLine('button:hover, a::before {', 'CSS')
    expect(selectorLine.some((tok) => tok.kind === 'attr')).toBe(false)
    expect(selectorLine.map((tok) => tok.text).join('')).toBe('button:hover, a::before {')

    const propLine = highlightCodeLine('  color: #fff;', 'CSS')
    expect(propLine.some((tok) => tok.kind === 'attr' && tok.text === 'color')).toBe(true)
    expect(propLine.some((tok) => tok.kind === 'number' && tok.text === '#fff')).toBe(true)
  })

  it('tracks multi-line C-style and HTML block comments across lines', () => {
    const tsLines = highlightCodeLines(
      ['/* start comment', '   still comment with const x = 1', '   end */ const y = 2'],
      'TS'
    )
    expect(tsLines[0]).toEqual([{ kind: 'comment', text: '/* start comment' }])
    expect(tsLines[1]).toEqual([{ kind: 'comment', text: '   still comment with const x = 1' }])
    expect(tsLines[2][0]).toEqual({ kind: 'comment', text: '   end */' })
    expect(tsLines[2].some((tok) => tok.kind === 'keyword' && tok.text === 'const')).toBe(true)

    const htmlLines = highlightCodeLines(['<!-- header', '  <div class="ignored"></div>', '--> <span>ok</span>'], 'HTML')
    expect(htmlLines[0]).toEqual([{ kind: 'comment', text: '<!-- header' }])
    expect(htmlLines[1]).toEqual([{ kind: 'comment', text: '  <div class="ignored"></div>' }])
    expect(htmlLines[2][0]).toEqual({ kind: 'comment', text: '-->' })
    expect(htmlLines[2].some((tok) => tok.kind === 'tag' && tok.text === '<span>')).toBe(true)
  })

  it('closes multi-line block comments on >800-char lines and treats /*/ as unclosed', () => {
    const longClosingLine = `${'x'.repeat(820)} */ const afterLong = 1`
    const longResult = highlightCodeLines(['/* open', longClosingLine, 'const restored = true'], 'TS')
    expect(longResult[0]).toEqual([{ kind: 'comment', text: '/* open' }])
    expect(longResult[1][0].kind).toBe('comment')
    expect(longResult[1][0].text.endsWith('*/')).toBe(true)
    expect(longResult[1][1].kind).toBe('plain')
    expect(longResult[2].some((tok) => tok.kind === 'keyword' && tok.text === 'const')).toBe(true)

    const slashStarSlash = highlightCodeLines(['/*/', 'still inside comment', '*/ const ok = 1'], 'TS')
    expect(slashStarSlash[1]).toEqual([{ kind: 'comment', text: 'still inside comment' }])
    expect(slashStarSlash[2][0]).toEqual({ kind: 'comment', text: '*/' })
    expect(slashStarSlash[2].some((tok) => tok.kind === 'keyword' && tok.text === 'const')).toBe(true)
  })

  it('propagates multi-line block comment state accurately into windowed highlightCodeLinesSlice', () => {
    const lines = [
      'const before = 1',
      '/* open comment before window',
      '   still inside block comment',
      '   line inside window still commented',
      '   end */ const after = 2',
      'export function run() { return after }',
    ]
    const full = highlightCodeLines(lines, 'TS')
    const slice = highlightCodeLinesSlice(lines, 3, 6, 'TS')
    expect(slice).toEqual(full.slice(3, 6))
    expect(slice[0]).toEqual([{ kind: 'comment', text: '   line inside window still commented' }])
    expect(slice[1][0]).toEqual({ kind: 'comment', text: '   end */' })
    expect(slice[1].some((tok) => tok.kind === 'keyword' && tok.text === 'const')).toBe(true)
  })
})
