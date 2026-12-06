/**
 * Tokenizer Module
 *
 * Provides fast pure-JS token estimation for all models without eagerly bundling
 * the ~2 MB `js-tiktoken` cl100k_base rank table into the root entry chunk or
 * paying a negative-ROI Android JNI round-trip. Callers that want exact BPE
 * token counts can optionally warm up `preloadExactTokenizer()` lazily.
 */

import * as Sentry from '@sentry/react'
import type { TokenizerType } from './types'

// ============================================================================
// Lazy Exact Tokenizer Loader (Dynamic Import — Zero Root Bundle Bloat)
// ============================================================================

export interface ExactTokenizerLike {
  encode(text: string): number[]
}

let lazyEncoding: ExactTokenizerLike | null = null
let lazyLoadPromise: Promise<ExactTokenizerLike | null> | null = null

export function getLoadedExactTokenizer(): ExactTokenizerLike | null {
  return lazyEncoding
}

/**
 * Lazily imports `js-tiktoken/lite` + `cl100k_base` rank table on demand so the ~2 MB
 * dictionary is code-split out of the initial renderer bundle.
 */
export async function preloadExactTokenizer(): Promise<boolean> {
  if (lazyEncoding) return true
  if (!lazyLoadPromise) {
    lazyLoadPromise = Promise.all([
      import('js-tiktoken/lite'),
      // @ts-ignore The ranks package ships JSON data without a TypeScript declaration.
      import('js-tiktoken/ranks/cl100k_base'),
    ])
      .then(([liteMod, ranksMod]) => {
        const ranks = (ranksMod as { default?: unknown }).default ?? ranksMod
        // biome-ignore lint/suspicious/noExplicitAny: dynamic JSON rank payload lacks TS declaration
        lazyEncoding = new liteMod.Tiktoken(ranks as any)
        return lazyEncoding
      })
      .catch(() => null)
      .finally(() => {
        lazyLoadPromise = null
      })
  }
  return (await lazyLoadPromise) !== null
}

/**
 * Fast single-pass pure-JS token estimator calibrated against cl100k_base BPE
 * (mirrors `yachiyo-storage/src/tokenizer.rs` without crossing the Capacitor/JNI bridge).
 */
export function estimateFastCl100kTokens(text: string): number {
  if (!text) return 0
  let total = 0
  let asciiWordRun = 0
  let prevWhitespace = false

  const flushAsciiWord = () => {
    if (asciiWordRun > 0) {
      // In cl100k_base BPE, common 1-6 char ASCII words encode as 1 token; longer identifiers split ~4 chars/token.
      total += asciiWordRun <= 6 ? 1 : 1 + Math.ceil((asciiWordRun - 6) / 4)
      asciiWordRun = 0
    }
  }

  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    const isAsciiAlphaNum =
      (code >= 0x30 && code <= 0x39) ||
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a) ||
      code === 0x5f
    if (isAsciiAlphaNum) {
      asciiWordRun += 1
      prevWhitespace = false
      continue
    }
    flushAsciiWord()

    if (
      code === 0x20 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0d ||
      /\s/.test(ch)
    ) {
      // Single spaces merge into the following BPE token; consecutive spaces/newlines cost extra tokens.
      if (prevWhitespace || code === 0x0a) {
        total += 0.5
      }
      prevWhitespace = true
    } else if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0x20000 && code <= 0x2fa1f)
    ) {
      // CJK ideographs average ~1.5 cl100k_base tokens each.
      total += 1.5
      prevWhitespace = false
    } else if ((code >= 0x3040 && code <= 0x30ff) || (code >= 0xac00 && code <= 0xd7af)) {
      total += 1.2
      prevWhitespace = false
    } else if (code > 0xffff) {
      // Emoji and astral-plane characters typically expand to 2-3 BPE bytes/tokens.
      total += 2.0
      prevWhitespace = false
    } else if (code < 0x80) {
      total += 0.65
      prevWhitespace = false
    } else {
      total += 0.9
      prevWhitespace = false
    }
  }
  flushAsciiWord()
  return Math.max(1, Math.ceil(total))
}

// ============================================================================
// Types
// ============================================================================

/**
 * Model type for token counting.
 * Used to determine which tokenizer to use based on the model.
 */
export type TokenModel =
  | {
      provider: string
      modelId: string
    }
  | null
  | undefined

// ============================================================================
// Model Detection
// ============================================================================

/**
 * Check if a model is a DeepSeek model.
 * DeepSeek models use a different tokenization algorithm.
 *
 * @param model - The model to check
 * @returns true if the model is a DeepSeek model
 */
export function isDeepSeekModel(model?: TokenModel): boolean {
  if (!model) return false
  const modelId = model.modelId?.toLowerCase() || ''
  return modelId.includes('deepseek')
}

/**
 * Get the tokenizer type for a given model.
 *
 * @param model - The model to get tokenizer type for
 * @returns The tokenizer type to use
 */
export function getTokenizerType(model?: TokenModel): TokenizerType {
  return isDeepSeekModel(model) ? 'deepseek' : 'default'
}

// ============================================================================
// DeepSeek Tokenizer
// ============================================================================

/**
 * Estimate tokens for DeepSeek models.
 *
 * DeepSeek uses a different tokenization algorithm:
 * - Chinese characters (CJK): ~0.6 tokens each
 * - English characters, numbers, symbols: ~0.3 tokens each
 * - Whitespace: 1 token (consecutive spaces count as 1)
 *
 * Reference: https://api-docs.deepseek.com/zh-cn/quick_start/token_usage
 *
 * @param text - The text to estimate tokens for
 * @returns Estimated token count (minimum 1)
 */
export function estimateDeepSeekTokens(text: string): number {
  let total = 0
  let prevSpace = false

  for (const char of text) {
    // Check if character is Chinese (CJK Unified Ideographs)
    if (
      /[\u4e00-\u9fff\u3400-\u4dbf\u20000-\u2a6df\u2a700-\u2b73f\u2b740-\u2b81f\u2b820-\u2ceaf\uf900-\ufaff\u2f800-\u2fa1f]/.test(
        char
      )
    ) {
      // Chinese character ≈ 0.6 token
      total += 0.6
      prevSpace = false
    } else if (/\s/.test(char)) {
      // Space counts as 1 token
      // if previous character is not a space, add 1 token
      if (!prevSpace) {
        total += 1
        prevSpace = true
      }
    } else if (/[a-zA-Z0-9]/.test(char) || /[!"#$%&'()*+,-./:;<=>?@[\]^_`{|}~]/.test(char)) {
      // English character/number/symbol ≈ 0.3 token
      total += 0.3
      prevSpace = false
    } else {
      // Other characters
      total += 0.3
      prevSpace = false
    }
  }

  // Round up to nearest integer, minimum 1
  return Math.max(Math.ceil(total), 1)
}

// ============================================================================
// Main Tokenizer Function
// ============================================================================

/**
 * Estimate the number of tokens in a string.
 *
 * Uses the appropriate tokenizer based on the model:
 * - DeepSeek models: Uses DeepSeek-specific tokenization
 * - Other models: Uses tiktoken cl100k_base encoding
 *
 * @param str - The string to estimate tokens for (non-strings are JSON.stringify'd)
 * @param model - Optional model to determine tokenizer type
 * @returns Estimated token count (0 on error)
 */
export function estimateTokens(str: string, model?: TokenModel): number {
  try {
    str = typeof str === 'string' ? str : JSON.stringify(str)

    // Use DeepSeek tokenizer for DeepSeek models
    if (isDeepSeekModel(model)) {
      return estimateDeepSeekTokens(str)
    }

    if (!str) return 0

    // Use exact cl100k_base encoder if lazily preloaded; otherwise run fast zero-bloat JS estimator.
    if (lazyEncoding) {
      return lazyEncoding.encode(str).length
    }
    return estimateFastCl100kTokens(str)
  } catch (e) {
    Sentry.captureException(e)
    return 0
  }
}

/**
 * Async token estimation running directly in pure JS with zero JNI round-trip overhead.
 */
export function estimateTokensAsync(str: string, model?: TokenModel): Promise<number> {
  const text = typeof str === 'string' ? str : JSON.stringify(str)
  if (!text) {
    return Promise.resolve(isDeepSeekModel(model) ? 1 : 0)
  }
  return Promise.resolve(estimateTokens(text, model))
}
