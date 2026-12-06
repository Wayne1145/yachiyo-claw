import { describe, expect, it } from 'vitest'
import { highlightCodeLine } from './highlightCodeLine'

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
})
