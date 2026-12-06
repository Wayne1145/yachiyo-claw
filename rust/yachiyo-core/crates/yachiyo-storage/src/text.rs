use std::collections::{BTreeSet, HashSet};

use once_cell::sync::Lazy;
use regex::Regex;

/// Secret patterns matching `src/renderer/mobile/long-term-memory.ts`.
static SECRET_PATTERNS: Lazy<Vec<Regex>> = Lazy::new(|| {
    vec![
        Regex::new(r"(?i)(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|password|passwd|secret)\s*[:=]")
            .expect("valid secret key-value regex"),
        Regex::new(r"\bsk-[A-Za-z0-9_-]{16,}\b").expect("valid sk- token regex"),
        Regex::new(r"\b(?:AKIA|ASIA)[A-Z0-9]{16}\b").expect("valid aws key regex"),
        Regex::new(r"\b\d{6,8}\b").expect("valid otp digit regex"),
    ]
});

/// Returns `true` if the text matches any secret/credential/OTP pattern that must
/// never be persisted in long-term memory.
pub fn contains_secret(value: &str) -> bool {
    SECRET_PATTERNS.iter().any(|re| re.is_match(value))
}

/// Returns `true` if `ch` is a CJK Unified Ideograph (Han character).
#[inline]
pub fn is_han_char(ch: char) -> bool {
    matches!(
        ch as u32,
        0x3400..=0x4DBF
            | 0x4E00..=0x9FFF
            | 0xF900..=0xFAFF
            | 0x20000..=0x2A6DF
            | 0x2A700..=0x2B73F
            | 0x2B740..=0x2B81F
            | 0x2B820..=0x2CEAF
            | 0x2CEB0..=0x2EBEF
            | 0x2F800..=0x2FA1F
            | 0x30000..=0x3134F
    )
}

/// Returns `true` if `ch` is Hiragana, Katakana, or Hangul.
#[inline]
pub fn is_kana_or_hangul(ch: char) -> bool {
    matches!(
        ch as u32,
        0x3040..=0x309F
            | 0x30A0..=0x30FF
            | 0x31F0..=0x31FF
            | 0xFF66..=0xFF9F
            | 0xAC00..=0xD7AF
            | 0x1100..=0x11FF
            | 0x3130..=0x318F
    )
}

/// Returns `true` if `ch` belongs to a CJK script (Han, Hiragana, Katakana, Hangul)
/// that typically lacks whitespace word boundaries.
#[inline]
pub fn is_cjk_char(ch: char) -> bool {
    is_han_char(ch) || is_kana_or_hangul(ch)
}

/// Strips NUL bytes, normalizes CRLF/CR line endings to LF, and trims outer whitespace.
pub fn normalize_text(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut chars = value.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '\0' => continue,
            '\r' => {
                if matches!(chars.peek(), Some('\n')) {
                    chars.next();
                }
                out.push('\n');
            }
            _ => out.push(ch),
        }
    }
    out.trim().to_string()
}

/// Lowercased normalized text used for exact deduplication and phrase checks.
pub fn normalize_for_dedup(value: &str) -> String {
    normalize_text(value).to_lowercase()
}

/// Splits text into lexical terms for FTS5 indexing (emits CJK bigrams + unigrams
/// and lowercased alphanumeric/identifier terms).
pub fn tokenize_for_index(value: &str, max_tokens: usize) -> Vec<String> {
    let normalized = normalize_text(value).to_lowercase();
    let mut tokens = Vec::new();
    let mut cjk_run: Vec<char> = Vec::new();
    let mut word_run = String::new();

    let flush_cjk = |run: &mut Vec<char>, out: &mut Vec<String>| {
        if run.is_empty() {
            return;
        }
        // Emit CJK bigrams for high-precision multi-char matching
        if run.len() >= 2 {
            for win in run.windows(2) {
                if out.len() >= max_tokens {
                    break;
                }
                let mut bg = String::with_capacity(8);
                bg.push(win[0]);
                bg.push(win[1]);
                out.push(bg);
            }
        }
        // Also emit CJK unigrams so single-character CJK queries can match
        for &ch in run.iter() {
            if out.len() >= max_tokens {
                break;
            }
            out.push(ch.to_string());
        }
        run.clear();
    };

    let flush_word = |run: &mut String, out: &mut Vec<String>| {
        if run.is_empty() {
            return;
        }
        if out.len() < max_tokens
            && (run.chars().count() >= 2 || run.chars().all(|c| c.is_ascii_alphanumeric()))
        {
            out.push(run.clone());
        }
        run.clear();
    };

    for ch in normalized.chars() {
        if tokens.len() >= max_tokens {
            break;
        }
        if is_cjk_char(ch) {
            flush_word(&mut word_run, &mut tokens);
            cjk_run.push(ch);
        } else if ch.is_alphanumeric() {
            flush_cjk(&mut cjk_run, &mut tokens);
            word_run.push(ch);
        } else {
            flush_cjk(&mut cjk_run, &mut tokens);
            flush_word(&mut word_run, &mut tokens);
        }
    }
    flush_cjk(&mut cjk_run, &mut tokens);
    flush_word(&mut word_run, &mut tokens);
    tokens
}

/// Builds the space-delimited token document stored in SQLite FTS5 (`unicode61`).
pub fn build_fts_indexed_text(value: &str) -> String {
    tokenize_for_index(value, 8_192).join(" ")
}

/// Extracts unique query terms for FTS5 BM25 matching and `matched_terms` reporting.
///
/// For CJK runs of length >= 2, emits CJK bigrams (matching `long-term-memory.ts`
/// so common single characters do not produce noisy false positives); for 1-char
/// CJK runs, emits the single character. For Latin/numeric words, emits terms with
/// length >= 2 (falling back to 1-char alphanumeric tokens only if no longer terms exist).
pub fn extract_query_terms(query: &str, max_terms: usize) -> Vec<String> {
    let bounded = truncate_chars(query, 2_048);
    let normalized = normalize_text(bounded).to_lowercase();
    let mut seen = HashSet::new();
    let mut terms = Vec::new();
    let mut short_fallback = Vec::new();

    let mut cjk_run: Vec<char> = Vec::new();
    let mut word_run = String::new();

    let push_term = |term: String, seen: &mut HashSet<String>, out: &mut Vec<String>| {
        if out.len() < max_terms && !term.is_empty() && seen.insert(term.clone()) {
            out.push(term);
        }
    };

    let flush_cjk = |run: &mut Vec<char>, seen: &mut HashSet<String>, out: &mut Vec<String>| {
        if run.is_empty() {
            return;
        }
        if run.len() == 1 {
            push_term(run[0].to_string(), seen, out);
        } else {
            for win in run.windows(2) {
                let mut bg = String::with_capacity(8);
                bg.push(win[0]);
                bg.push(win[1]);
                push_term(bg, seen, out);
            }
        }
        run.clear();
    };

    let flush_word = |run: &mut String,
                      seen: &mut HashSet<String>,
                      out: &mut Vec<String>,
                      short: &mut Vec<String>| {
        if run.is_empty() {
            return;
        }
        if run.chars().count() >= 2 {
            push_term(run.clone(), seen, out);
        } else if short.len() < max_terms {
            short.push(run.clone());
        }
        run.clear();
    };

    for ch in normalized.chars() {
        if terms.len() >= max_terms {
            break;
        }
        if is_cjk_char(ch) {
            flush_word(&mut word_run, &mut seen, &mut terms, &mut short_fallback);
            cjk_run.push(ch);
        } else if ch.is_alphanumeric() {
            flush_cjk(&mut cjk_run, &mut seen, &mut terms);
            word_run.push(ch);
        } else {
            flush_cjk(&mut cjk_run, &mut seen, &mut terms);
            flush_word(&mut word_run, &mut seen, &mut terms, &mut short_fallback);
        }
    }
    flush_cjk(&mut cjk_run, &mut seen, &mut terms);
    flush_word(&mut word_run, &mut seen, &mut terms, &mut short_fallback);

    if terms.is_empty() {
        for s in short_fallback {
            push_term(s, &mut seen, &mut terms);
        }
    }
    terms
}

/// Escapes and joins query terms into a safe SQLite FTS5 `MATCH` expression.
/// Returns `None` when no searchable terms exist.
pub fn build_fts5_match_query(terms: &[String]) -> Option<String> {
    let mut parts = Vec::with_capacity(terms.len());
    for term in terms.iter().take(64) {
        let cleaned: String = term
            .chars()
            .filter(|c| c.is_alphanumeric() || is_cjk_char(*c))
            .collect();
        if cleaned.is_empty() {
            continue;
        }
        // Double-quoting prevents any FTS5 reserved word (`AND`, `OR`, `NOT`, `NEAR`)
        // or operator character from triggering a syntax error.
        parts.push(format!("\"{cleaned}\""));
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join(" OR "))
    }
}

/// Computes sorted, deduplicated 2-gram and 3-gram character shingles (matching
/// `characterNgrams` in `mobile-rag-controller.ts`).
pub fn character_ngrams(value: &str, limit: usize) -> Vec<String> {
    let chars: Vec<char> = normalize_text(value)
        .to_lowercase()
        .chars()
        .filter(|c| c.is_alphanumeric() || is_cjk_char(*c))
        .collect();
    let mut grams = BTreeSet::new();
    for size in [2usize, 3usize] {
        if chars.len() < size {
            continue;
        }
        for window in chars.windows(size) {
            if grams.len() >= limit {
                break;
            }
            grams.insert(window.iter().collect::<String>());
        }
    }
    grams.into_iter().collect()
}

/// Computes overlap ratio `|query ∩ chunk| / |query|` over sorted ngram slices.
pub fn ngram_query_overlap(query_grams: &[String], chunk_grams: &[String]) -> f64 {
    if query_grams.is_empty() || chunk_grams.is_empty() {
        return 0.0;
    }
    let matches = sorted_intersection_count(query_grams, chunk_grams);
    matches as f64 / query_grams.len() as f64
}

/// Computes symmetric Szymkiewicz–Simpson overlap ratio `|A ∩ B| / min(|A|, |B|)`
/// used for near-duplicate RAG result suppression.
pub fn ngram_dedup_overlap(left: &[String], right: &[String]) -> f64 {
    let denom = left.len().min(right.len());
    if denom == 0 {
        return 0.0;
    }
    let matches = sorted_intersection_count(left, right);
    matches as f64 / denom as f64
}

fn sorted_intersection_count(left: &[String], right: &[String]) -> usize {
    let mut i = 0;
    let mut j = 0;
    let mut matches = 0;
    while i < left.len() && j < right.len() {
        match left[i].cmp(&right[j]) {
            std::cmp::Ordering::Equal => {
                matches += 1;
                i += 1;
                j += 1;
            }
            std::cmp::Ordering::Less => i += 1,
            std::cmp::Ordering::Greater => j += 1,
        }
    }
    matches
}

/// Returns the matched query terms that occur in `content` (plus optional `tags`).
pub fn find_matched_terms(query_terms: &[String], content: &str, tags: &[String]) -> Vec<String> {
    if query_terms.is_empty() {
        return Vec::new();
    }
    let mut index_set: HashSet<String> = tokenize_for_index(content, 8_192).into_iter().collect();
    for tag in tags {
        for tok in tokenize_for_index(tag, 64) {
            index_set.insert(tok);
        }
    }
    let lowered_content = normalize_text(content).to_lowercase();
    query_terms
        .iter()
        .filter(|term| index_set.contains(term.as_str()) || lowered_content.contains(term.as_str()))
        .cloned()
        .collect()
}

/// Returns a UTF-8 safe prefix slice containing at most `max_chars` Unicode scalar values.
pub fn truncate_chars(value: &str, max_chars: usize) -> &str {
    match value.char_indices().nth(max_chars) {
        Some((byte_idx, _)) => &value[..byte_idx],
        None => value,
    }
}

/// Normalizes tags: trims, drops empty, deduplicates preserving order, caps at 32 tags
/// and 64 characters each (matching `MemoryItemSchema`).
pub fn normalize_tags(tags: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in tags {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let bounded = truncate_chars(trimmed, 64).to_string();
        let key = bounded.to_lowercase();
        if seen.insert(key) {
            out.push(bounded);
            if out.len() >= 32 {
                break;
            }
        }
    }
    out
}

/// Returns current UNIX epoch timestamp in milliseconds.
pub fn now_millis() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
