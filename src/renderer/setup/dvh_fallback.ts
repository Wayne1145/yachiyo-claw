const DVH_UNIT_RE = /(\d+(?:\.\d+)?)dvh\b/gi

/**
 * Emit a progressive-enhancement `vh` fallback immediately before any CSS declaration
 * that uses `dvh`, while preserving the `dvh` declaration itself so Android 12-16
 * WebViews keep dynamic viewport height protection and Android 11 / Chromium 83 WebViews
 * safely fall back to `vh`. Idempotent when a `vh` fallback already precedes the `dvh` line.
 */
export function addVhFallbackForDvh(css: string): string {
  if (!DVH_UNIT_RE.test(css)) return css
  DVH_UNIT_RE.lastIndex = 0

  const transformSegment = (segment: string, insideBlock: boolean): string => {
    let out = ''
    let prevProp = ''
    let prevHasVhOnly = false
    let i = 0
    const len = segment.length

    const appendDeclaration = (rawDecl: string, trailingSemi: boolean) => {
      const trimmed = rawDecl.trim()
      if (!trimmed || trimmed.startsWith('@')) {
        out += rawDecl + (trailingSemi ? ';' : '')
        if (trimmed) {
          prevProp = ''
          prevHasVhOnly = false
        }
        return
      }
      const colonIdx = rawDecl.indexOf(':')
      if (colonIdx === -1) {
        out += rawDecl + (trailingSemi ? ';' : '')
        prevProp = ''
        prevHasVhOnly = false
        return
      }
      const propPart = rawDecl.slice(0, colonIdx)
      const valPart = rawDecl.slice(colonIdx + 1)
      const cleanProp = propPart.replace(/\/\*[\s\S]*?\*\//g, '').trim()
      const propName = cleanProp.toLowerCase()
      const hasDvh = DVH_UNIT_RE.test(valPart)
      DVH_UNIT_RE.lastIndex = 0
      const hasVh = /(?:^|[^\w-])\d+(?:\.\d+)?vh\b/i.test(valPart)

      if (insideBlock && hasDvh && !(prevProp === propName && prevHasVhOnly)) {
        const leadingWsMatch = rawDecl.match(/^(\s*)/)
        const leadingWs = leadingWsMatch ? leadingWsMatch[1] : ''
        const fallbackVal = valPart.replace(DVH_UNIT_RE, '$1vh')
        out += `${leadingWs}${cleanProp}:${fallbackVal};${rawDecl}${trailingSemi ? ';' : ''}`
      } else {
        out += rawDecl + (trailingSemi ? ';' : '')
      }
      prevProp = propName
      prevHasVhOnly = hasVh && !hasDvh
    }

    let stmtStart = 0
    let parenDepth = 0
    while (i < len) {
      const ch = segment[i]
      if (ch === '/' && segment[i + 1] === '*') {
        const end = segment.indexOf('*/', i + 2)
        i = end === -1 ? len : end + 2
        continue
      }
      if (ch === '"' || ch === "'") {
        const quote = ch
        i += 1
        while (i < len && segment[i] !== quote) {
          if (segment[i] === '\\') i += 1
          i += 1
        }
        if (i < len) i += 1
        continue
      }
      if (ch === '(') {
        parenDepth += 1
        i += 1
        continue
      }
      if (ch === ')') {
        if (parenDepth > 0) parenDepth -= 1
        i += 1
        continue
      }
      if (ch === '{' && parenDepth === 0) {
        // Find matching '}'
        let depth = 1
        let j = i + 1
        while (j < len && depth > 0) {
          const c = segment[j]
          if (c === '/' && segment[j + 1] === '*') {
            const end = segment.indexOf('*/', j + 2)
            j = end === -1 ? len : end + 2
            continue
          }
          if (c === '"' || c === "'") {
            const q = c
            j += 1
            while (j < len && segment[j] !== q) {
              if (segment[j] === '\\') j += 1
              j += 1
            }
            if (j < len) j += 1
            continue
          }
          if (c === '{') depth += 1
          else if (c === '}') depth -= 1
          j += 1
        }
        const prelude = segment.slice(stmtStart, i)
        const inner = segment.slice(i + 1, depth === 0 ? j - 1 : j)
        const transformedInner = transformSegment(inner, true)
        out += `${prelude}{${transformedInner}${depth === 0 ? '}' : ''}`
        prevProp = ''
        prevHasVhOnly = false
        i = j
        stmtStart = j
        continue
      }
      if (ch === ';' && parenDepth === 0) {
        appendDeclaration(segment.slice(stmtStart, i), true)
        i += 1
        stmtStart = i
        continue
      }
      i += 1
    }

    if (stmtStart < len) {
      appendDeclaration(segment.slice(stmtStart), false)
    }
    return out
  }

  return transformSegment(css, false)
}
