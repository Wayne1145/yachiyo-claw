export type CodeTokenKind = 'plain' | 'comment' | 'string' | 'keyword' | 'number' | 'tag' | 'attr' | 'type' | 'fn'

export interface CodeToken {
  kind: CodeTokenKind
  text: string
}

const MAX_HIGHLIGHT_LINE_LENGTH = 800

const CODE_KEYWORDS = new Set([
  'as',
  'async',
  'await',
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'def',
  'default',
  'delete',
  'do',
  'elif',
  'else',
  'enum',
  'export',
  'extends',
  'false',
  'False',
  'final',
  'finally',
  'fn',
  'for',
  'from',
  'fun',
  'function',
  'if',
  'implements',
  'import',
  'in',
  'interface',
  'is',
  'let',
  'match',
  'mut',
  'new',
  'None',
  'not',
  'null',
  'object',
  'or',
  'package',
  'private',
  'protected',
  'pub',
  'public',
  'readonly',
  'return',
  'self',
  'static',
  'struct',
  'super',
  'switch',
  'this',
  'throw',
  'true',
  'True',
  'try',
  'type',
  'typeof',
  'undefined',
  'use',
  'val',
  'var',
  'void',
  'when',
  'while',
  'with',
  'yield',
])

const MARKUP_EXTS = new Set(['HTML', 'HTM', 'XML', 'SVG'])
const STYLE_EXTS = new Set(['CSS', 'SCSS'])
const DATA_EXTS = new Set(['JSON', 'YML', 'YAML', 'TOML'])
const HASH_COMMENT_EXTS = new Set(['PY', 'SH', 'BASH'])

function pushToken(tokens: CodeToken[], kind: CodeTokenKind, text: string): void {
  if (!text) return
  const prev = tokens[tokens.length - 1]
  if (prev && prev.kind === kind) {
    prev.text += text
    return
  }
  tokens.push({ kind, text })
}

function tokenizeMarkupLine(line: string): CodeToken[] {
  const tokens: CodeToken[] = []
  const regex =
    /(<!--[\s\S]*?(?:-->|$))|(<\/?[A-Za-z][\w:-]*|\/>|>)|(\b[A-Za-z_:][\w:.-]*(?=\s*=))|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')/g
  let lastIndex = 0
  for (const match of line.matchAll(regex)) {
    const idx = match.index ?? 0
    if (idx > lastIndex) pushToken(tokens, 'plain', line.slice(lastIndex, idx))
    if (match[1]) pushToken(tokens, 'comment', match[1])
    else if (match[2]) pushToken(tokens, 'tag', match[2])
    else if (match[3]) pushToken(tokens, 'attr', match[3])
    else if (match[4]) pushToken(tokens, 'string', match[4])
    lastIndex = idx + match[0].length
  }
  if (lastIndex < line.length) pushToken(tokens, 'plain', line.slice(lastIndex))
  return tokens.length > 0 ? tokens : [{ kind: 'plain', text: line }]
}

function tokenizeStyleLine(line: string): CodeToken[] {
  const tokens: CodeToken[] = []
  const trimmedNoComment = line.replace(/\/\*[\s\S]*?\*\//g, '').trim()
  // Selector lines (e.g. `button:hover {` or `a:focus-visible,`) contain pseudo-classes, not CSS property declarations.
  const isSelectorLine = /[{,]\s*$/.test(trimmedNoComment)
  const regex =
    /(\/\*[\s\S]*?(?:\*\/|$)|\/\/.*$)|(@[a-zA-Z-]+)|(--[a-zA-Z0-9-]+)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(#(?:[0-9a-fA-F]{3,8})\b|\b\d+(?:\.\d+)?(?:px|rem|em|vh|vw|%|ms|s|deg|fr)?\b)|([a-zA-Z-]+(?=\s*:))/g
  let lastIndex = 0
  for (const match of line.matchAll(regex)) {
    const idx = match.index ?? 0
    if (idx > lastIndex) pushToken(tokens, 'plain', line.slice(lastIndex, idx))
    if (match[1]) {
      pushToken(tokens, 'comment', match[1])
    } else if (match[2]) {
      pushToken(tokens, 'keyword', match[2])
    } else if (match[3]) {
      pushToken(tokens, 'attr', match[3])
    } else if (match[4]) {
      pushToken(tokens, 'string', match[4])
    } else if (match[5]) {
      pushToken(tokens, 'number', match[5])
    } else if (match[6]) {
      const after = line.slice(idx + match[6].length)
      const isPseudo = isSelectorLine || /^\s*::/.test(after)
      pushToken(tokens, isPseudo ? 'plain' : 'attr', match[6])
    }
    lastIndex = idx + match[0].length
  }
  if (lastIndex < line.length) pushToken(tokens, 'plain', line.slice(lastIndex))
  return tokens.length > 0 ? tokens : [{ kind: 'plain', text: line }]
}

function tokenizeDataLine(line: string): CodeToken[] {
  const tokens: CodeToken[] = []
  const regex =
    /(#.*$)|("(?:\\.|[^"\\])*"(?=\s*:))|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(\b(?:true|false|null)\b)|(-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)|(\b[A-Za-z_][\w.-]*(?=\s*:))/g
  let lastIndex = 0
  for (const match of line.matchAll(regex)) {
    const idx = match.index ?? 0
    if (idx > lastIndex) pushToken(tokens, 'plain', line.slice(lastIndex, idx))
    if (match[1]) pushToken(tokens, 'comment', match[1])
    else if (match[2] || match[6]) pushToken(tokens, 'attr', match[2] || match[6])
    else if (match[3]) pushToken(tokens, 'string', match[3])
    else if (match[4]) pushToken(tokens, 'keyword', match[4])
    else if (match[5]) pushToken(tokens, 'number', match[5])
    lastIndex = idx + match[0].length
  }
  if (lastIndex < line.length) pushToken(tokens, 'plain', line.slice(lastIndex))
  return tokens.length > 0 ? tokens : [{ kind: 'plain', text: line }]
}

export function highlightCodeLine(line: string, langExt: string): CodeToken[] {
  if (!line || line.length > MAX_HIGHLIGHT_LINE_LENGTH) {
    return [{ kind: 'plain', text: line }]
  }
  const ext = langExt.toUpperCase()
  if (ext === 'TXT' || ext === 'MD') {
    return [{ kind: 'plain', text: line }]
  }
  if (MARKUP_EXTS.has(ext)) return tokenizeMarkupLine(line)
  if (STYLE_EXTS.has(ext)) return tokenizeStyleLine(line)
  if (DATA_EXTS.has(ext)) return tokenizeDataLine(line)

  const allowHashComment = HASH_COMMENT_EXTS.has(ext)
  const regex = allowHashComment
    ? /(#.*$)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\b0x[0-9a-fA-F]+\b|\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_$][\w$]*\b(?=\s*\())|(\b[A-Za-z_$][\w$]*\b)/g
    : /(\/\/.*$|\/\*[\s\S]*?(?:\*\/|$))|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\b0x[0-9a-fA-F]+\b|\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_$][\w$]*\b(?=\s*\())|(\b[A-Za-z_$][\w$]*\b)/g

  const tokens: CodeToken[] = []
  let lastIndex = 0
  for (const match of line.matchAll(regex)) {
    const idx = match.index ?? 0
    if (idx > lastIndex) pushToken(tokens, 'plain', line.slice(lastIndex, idx))
    if (match[1]) {
      pushToken(tokens, 'comment', match[1])
    } else if (match[2]) {
      pushToken(tokens, 'string', match[2])
    } else if (match[3]) {
      pushToken(tokens, 'number', match[3])
    } else if (match[4]) {
      pushToken(tokens, CODE_KEYWORDS.has(match[4]) ? 'keyword' : 'fn', match[4])
    } else if (match[5]) {
      const word = match[5]
      if (CODE_KEYWORDS.has(word)) pushToken(tokens, 'keyword', word)
      else if (word.length > 1 && word[0] >= 'A' && word[0] <= 'Z') pushToken(tokens, 'type', word)
      else pushToken(tokens, 'plain', word)
    }
    lastIndex = idx + match[0].length
  }
  if (lastIndex < line.length) pushToken(tokens, 'plain', line.slice(lastIndex))
  return tokens.length > 0 ? tokens : [{ kind: 'plain', text: line }]
}

function isUnclosedBlockCommentToken(text: string, openDelim: string, closeDelim: string): boolean {
  if (!text.startsWith(openDelim)) return false
  // Guard overlapping tokens like `/*/` (length 3 < 4) or `<!-->` (length 5 < 7) from falsely counting as closed.
  const minClosedLength = openDelim.length + closeDelim.length
  return text.length < minClosedLength || !text.endsWith(closeDelim)
}

function scanBlockCommentState(
  line: string,
  initiallyInComment: boolean,
  openDelim: string,
  closeDelim: string
): boolean {
  let inComment = initiallyInComment
  let pos = 0
  while (pos < line.length) {
    if (inComment) {
      const closeIdx = line.indexOf(closeDelim, pos)
      if (closeIdx < 0) return true
      inComment = false
      pos = closeIdx + closeDelim.length
    } else {
      const openIdx = line.indexOf(openDelim, pos)
      if (openIdx < 0) return false
      inComment = true
      pos = openIdx + openDelim.length
    }
  }
  return inComment
}

/**
 * Highlights only `[startIndex, endIndex)` of a large file while accurately propagating
 * cross-line block comment state from lines `0 .. startIndex - 1` using an O(n) delimiter scan.
 */
export function highlightCodeLinesSlice(
  lines: readonly string[],
  startIndex: number,
  endIndex: number,
  langExt: string
): CodeToken[][] {
  const start = Math.max(0, Math.min(startIndex, lines.length))
  const end = Math.max(start, Math.min(endIndex, lines.length))
  if (start >= end) return []
  const ext = langExt.toUpperCase()
  const isMarkup = MARKUP_EXTS.has(ext)
  const supportsBlockComment =
    isMarkup || (!DATA_EXTS.has(ext) && !HASH_COMMENT_EXTS.has(ext) && ext !== 'TXT' && ext !== 'MD')
  if (!supportsBlockComment) {
    const out: CodeToken[][] = []
    for (let i = start; i < end; i += 1) out.push(highlightCodeLine(lines[i], ext))
    return out
  }
  const openDelim = isMarkup ? '<!--' : '/*'
  const closeDelim = isMarkup ? '-->' : '*/'
  let inBlockComment = false
  for (let i = 0; i < start; i += 1) {
    const line = lines[i]
    if (line) {
      inBlockComment = scanBlockCommentState(line, inBlockComment, openDelim, closeDelim)
    }
  }

  const out: CodeToken[][] = []
  for (let i = start; i < end; i += 1) {
    const line = lines[i]
    if (!line) {
      out.push([{ kind: inBlockComment ? 'comment' : 'plain', text: '' }])
      continue
    }
    if (line.length > MAX_HIGHLIGHT_LINE_LENGTH) {
      if (inBlockComment) {
        const endIdx = line.indexOf(closeDelim)
        if (endIdx < 0) {
          out.push([{ kind: 'comment', text: line }])
          continue
        }
        const splitAt = endIdx + closeDelim.length
        const rest = line.slice(splitAt)
        inBlockComment = scanBlockCommentState(rest, false, openDelim, closeDelim)
        out.push(
          rest
            ? [
                { kind: 'comment', text: line.slice(0, splitAt) },
                { kind: 'plain', text: rest },
              ]
            : [{ kind: 'comment', text: line }]
        )
        continue
      }
      inBlockComment = scanBlockCommentState(line, false, openDelim, closeDelim)
      out.push([{ kind: 'plain', text: line }])
      continue
    }
    if (inBlockComment) {
      const endIdx = line.indexOf(closeDelim)
      if (endIdx < 0) {
        out.push([{ kind: 'comment', text: line }])
        continue
      }
      const splitAt = endIdx + closeDelim.length
      inBlockComment = false
      const rest = line.slice(splitAt)
      const restTokens = rest ? highlightCodeLine(rest, ext) : []
      const lastRest = restTokens[restTokens.length - 1]
      if (lastRest && lastRest.kind === 'comment' && isUnclosedBlockCommentToken(lastRest.text, openDelim, closeDelim)) {
        inBlockComment = true
      }
      out.push([{ kind: 'comment', text: line.slice(0, splitAt) }, ...restTokens])
      continue
    }
    const tokens = highlightCodeLine(line, ext)
    const last = tokens[tokens.length - 1]
    if (last && last.kind === 'comment' && isUnclosedBlockCommentToken(last.text, openDelim, closeDelim)) {
      inBlockComment = true
    }
    out.push(tokens)
  }
  return out
}

/**
 * Multi-line aware highlighter that preserves cross-line block comments (`/* ... *\/` and `<!-- ... -->`)
 * while remaining O(n) and zero-dependency.
 */
export function highlightCodeLines(lines: readonly string[], langExt: string): CodeToken[][] {
  return highlightCodeLinesSlice(lines, 0, lines.length, langExt)
}
