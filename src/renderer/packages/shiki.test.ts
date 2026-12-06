import { describe, expect, it } from 'vitest'
import { highlight, highlightSync, SUPPORTED_SHIKI_LANGUAGES } from './shiki'

describe('packages/shiki (core + JS regex engine + 35 languages / 2 themes)', () => {
  it('does not eagerly initialize on module import', () => {
    expect(SUPPORTED_SHIKI_LANGUAGES).toHaveLength(35)
    expect(highlightSync('const x = 1', 'typescript', 'one-dark-pro')).toBeNull()
  })

  it('lazily highlights supported languages and aliases with both themes', async () => {
    const tsHtml = await highlight('export const answer: number = 42', 'ts', 'one-dark-pro')
    expect(tsHtml).toContain('<pre class="shiki')
    expect(tsHtml).toContain('answer')
    expect(highlightSync('export const answer: number = 42', 'ts', 'one-dark-pro')).toBe(tsHtml)

    const bashHtml = await highlight('echo "hello"', 'sh', 'one-light')
    expect(bashHtml).toContain('<pre class="shiki')
    expect(bashHtml).toContain('echo')

    const dockerHtml = await highlight('FROM node:22-alpine\nRUN echo ok', 'dockerfile', 'one-dark-pro')
    expect(dockerHtml).toContain('<pre class="shiki')
    expect(dockerHtml).toContain('FROM')
  })

  it('safely falls back to plaintext for unknown languages without throwing', async () => {
    const html = await highlight('hello <world> & friends', 'definitely-unknown-lang-xyz', 'one-dark-pro')
    expect(html).toContain('<pre class="shiki')
    expect(html).not.toContain('<world>')
    expect(html).toMatch(/(?:&lt;|&#x3C;)world/)
    expect(html).toMatch(/(?:&amp;|&#x26;)/)
    expect(highlightSync('plain line', 'definitely-unknown-lang-xyz', 'one-light')).toContain('<pre class="shiki')
  })
})
