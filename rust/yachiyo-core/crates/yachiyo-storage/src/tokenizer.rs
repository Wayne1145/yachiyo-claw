use yachiyo_types::storage::{TokenEstimateRequest, TokenEstimateResult};

use crate::text::{is_cjk_char, is_han_char, is_kana_or_hangul};

/// Deterministic, zero-allocation fast token estimator across English, CJK, emoji,
/// and source code.
///
/// - For DeepSeek models (`model` contains `"deepseek"` case-insensitively), reproduces
///   the exact DeepSeek estimator from `src/renderer/packages/token-estimation/tokenizer.ts`.
/// - For all other models (GPT-4 / Claude / Gemini / local models), applies a single-pass
///   BPE-calibrated state machine tuned against `cl100k_base` without loading multi-MB
///   BPE rank tables into WebView or native memory.
pub fn estimate_tokens(req: &TokenEstimateRequest) -> TokenEstimateResult {
    let text = req.text.as_str();
    let is_deepseek = req
        .model
        .as_deref()
        .map(is_deepseek_model_name)
        .unwrap_or(false);

    let (tokens, chars, cjk_chars, ascii_words) = if is_deepseek {
        estimate_deepseek_single_pass(text)
    } else {
        estimate_bpe_single_pass(text)
    };

    TokenEstimateResult {
        tokens,
        chars,
        cjk_chars,
        ascii_words,
        model: req.model.clone(),
    }
}

#[inline]
pub fn is_deepseek_model_name(model: &str) -> bool {
    // Zero-allocation ASCII case-insensitive substring check for "deepseek"
    const NEEDLE: &[u8] = b"deepseek";
    let hay = model.as_bytes();
    if hay.len() < NEEDLE.len() {
        return false;
    }
    hay.windows(NEEDLE.len())
        .any(|w| w.eq_ignore_ascii_case(NEEDLE))
}

fn estimate_deepseek_single_pass(text: &str) -> (usize, usize, usize, usize) {
    let mut total = 0.0_f64;
    let mut prev_space = false;
    let mut chars = 0usize;
    let mut cjk_chars = 0usize;
    let mut ascii_words = 0usize;
    let mut in_ascii_word = false;

    for ch in text.chars() {
        chars += 1;
        if is_cjk_char(ch) {
            cjk_chars += 1;
        }
        if ch.is_ascii_alphanumeric() {
            if !in_ascii_word {
                ascii_words += 1;
                in_ascii_word = true;
            }
        } else {
            in_ascii_word = false;
        }

        if is_han_char(ch) {
            total += 0.6;
            prev_space = false;
        } else if ch.is_whitespace() {
            if !prev_space {
                total += 1.0;
                prev_space = true;
            }
        } else {
            total += 0.3;
            prev_space = false;
        }
    }

    let tokens = (total.ceil() as usize).max(1);
    (tokens, chars, cjk_chars, ascii_words)
}

#[derive(Copy, Clone, PartialEq, Eq)]
enum RunKind {
    None,
    AsciiAlpha,
    AsciiDigit,
    Spaces,
    Punct(char),
}

fn estimate_bpe_single_pass(text: &str) -> (usize, usize, usize, usize) {
    if text.is_empty() {
        return (0, 0, 0, 0);
    }

    let mut total = 0.0_f64;
    let mut chars = 0usize;
    let mut cjk_chars = 0usize;
    let mut ascii_words = 0usize;
    let mut in_ascii_word = false;

    let mut run = RunKind::None;
    let mut run_len = 0usize;
    let mut prev_was_lower = false;
    let mut prev_char = '\0';

    let flush_run = |run: &mut RunKind, run_len: &mut usize, total: &mut f64, next_is_word: bool| {
        match *run {
            RunKind::None => {}
            RunKind::AsciiAlpha => {
                // Short words/identifiers (<=5 chars) typically encode as 1 BPE token;
                // longer words split roughly every ~4.2 characters.
                if *run_len > 0 {
                    if *run_len <= 5 {
                        *total += 1.0;
                    } else {
                        *total += 1.0 + ((*run_len - 5) as f64 / 4.2).ceil();
                    }
                }
            }
            RunKind::AsciiDigit => {
                // cl100k_base groups up to 3 ASCII digits per token
                *total += run_len.div_ceil(3) as f64;
            }
            RunKind::Spaces => {
                // Leading single space before an English word is merged into the word token
                // in BPE (" world"); indentation / multi-space runs group ~4 spaces per token.
                let effective = if next_is_word && *run_len >= 1 {
                    *run_len - 1
                } else {
                    *run_len
                };
                if effective > 0 {
                    *total += effective.div_ceil(4) as f64;
                }
            }
            RunKind::Punct(_) => {
                *total += 0.85;
            }
        }
        *run = RunKind::None;
        *run_len = 0;
    };

    for ch in text.chars() {
        chars += 1;

        if ch.is_ascii_alphanumeric() {
            if !in_ascii_word {
                ascii_words += 1;
                in_ascii_word = true;
            }
        } else {
            in_ascii_word = false;
        }

        if is_cjk_char(ch) {
            cjk_chars += 1;
            flush_run(&mut run, &mut run_len, &mut total, false);
            if is_han_char(ch) {
                total += 1.55;
            } else if is_kana_or_hangul(ch) {
                total += 1.35;
            } else {
                total += 1.4;
            }
            prev_was_lower = false;
            prev_char = ch;
            continue;
        }

        if ch.is_ascii_alphabetic() {
            let is_upper = ch.is_ascii_uppercase();
            if run == RunKind::AsciiAlpha {
                // Split camelCase transitions (e.g. `estimateTokens` -> `estimate` + `Tokens`)
                if prev_was_lower && is_upper {
                    flush_run(&mut run, &mut run_len, &mut total, true);
                    run = RunKind::AsciiAlpha;
                    run_len = 1;
                } else {
                    run_len += 1;
                }
            } else {
                flush_run(&mut run, &mut run_len, &mut total, true);
                run = RunKind::AsciiAlpha;
                run_len = 1;
            }
            prev_was_lower = ch.is_ascii_lowercase();
            prev_char = ch;
            continue;
        }

        if ch.is_ascii_digit() {
            if run == RunKind::AsciiDigit {
                run_len += 1;
            } else {
                flush_run(&mut run, &mut run_len, &mut total, true);
                run = RunKind::AsciiDigit;
                run_len = 1;
            }
            prev_was_lower = false;
            prev_char = ch;
            continue;
        }

        if ch == ' ' {
            if run == RunKind::Spaces {
                run_len += 1;
            } else {
                flush_run(&mut run, &mut run_len, &mut total, false);
                run = RunKind::Spaces;
                run_len = 1;
            }
            prev_was_lower = false;
            prev_char = ch;
            continue;
        }

        if ch == '\n' {
            flush_run(&mut run, &mut run_len, &mut total, false);
            // Collapse CRLF `\r\n` into 1 token; consecutive `\n\n` often merges to 1 token
            if prev_char != '\r' && prev_char != '\n' {
                total += 1.0;
            } else if prev_char == '\n' {
                total += 0.5;
            }
            prev_was_lower = false;
            prev_char = ch;
            continue;
        }

        if ch == '\r' || ch == '\t' {
            flush_run(&mut run, &mut run_len, &mut total, false);
            total += 1.0;
            prev_was_lower = false;
            prev_char = ch;
            continue;
        }

        if ch.is_ascii_punctuation() {
            if let RunKind::Punct(prev_p) = run {
                if is_two_char_operator(prev_p, ch) {
                    // Two-character code operator counts as 1 BPE token
                    run = RunKind::None;
                    run_len = 0;
                    total += 1.0;
                    prev_was_lower = false;
                    prev_char = ch;
                    continue;
                }
            }
            flush_run(&mut run, &mut run_len, &mut total, false);
            run = RunKind::Punct(ch);
            run_len = 1;
            prev_was_lower = false;
            prev_char = ch;
            continue;
        }

        // Remaining Unicode characters: emoji / astral plane vs BMP non-ASCII
        flush_run(&mut run, &mut run_len, &mut total, false);
        let code = ch as u32;
        if code >= 0x10000 {
            // Emoji and supplementary plane scalars (4 UTF-8 bytes) -> ~2 BPE tokens
            total += 2.0;
        } else if ch.is_alphabetic() {
            // Accented Latin / Cyrillic / Greek / Arabic
            total += 0.65;
        } else {
            total += 1.0;
        }
        prev_was_lower = false;
        prev_char = ch;
    }

    flush_run(&mut run, &mut run_len, &mut total, false);

    let tokens = (total.ceil() as usize).max(1);
    (tokens, chars, cjk_chars, ascii_words)
}

#[inline]
fn is_two_char_operator(a: char, b: char) -> bool {
    matches!(
        (a, b),
        ('=', '=')
            | ('!', '=')
            | ('<', '=')
            | ('>', '=')
            | ('-', '>')
            | ('=', '>')
            | (':', ':')
            | ('&', '&')
            | ('|', '|')
            | ('+', '=')
            | ('-', '=')
            | ('*', '=')
            | ('/', '=')
            | ('/', '/')
            | ('/', '*')
            | ('*', '/')
            | ('<', '<')
            | ('>', '>')
            | ('.', '.')
            | ('?', '?')
    )
}
