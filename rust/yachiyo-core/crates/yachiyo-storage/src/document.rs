use std::collections::{HashMap, HashSet};
use std::io::{Cursor, Read};
use std::path::Path;

use base64::Engine as _;
use flate2::read::{DeflateDecoder, ZlibDecoder};
use quick_xml::events::Event;
use quick_xml::Reader;
use serde_json::{json, Map, Value};
use yachiyo_types::storage::{DocumentExtractRequest, DocumentExtractResult};
use yachiyo_types::{YachiyoError, YachiyoResult};
use zip::ZipArchive;

use crate::text::{normalize_text, truncate_chars};

const MAX_SOURCE_BYTES: usize = 25 * 1024 * 1024;
const DEFAULT_MAX_EXTRACTED_CHARS: usize = 5_000_000;
const MAX_XML_TOTAL_BYTES: usize = 32 * 1024 * 1024;
const MAX_PDF_STREAM_BYTES: usize = 16 * 1024 * 1024;
const MAX_PDF_TOTAL_DECOMPRESSED_BYTES: usize = 32 * 1024 * 1024;
const MAX_PDF_PAGES: usize = 2_000;

/// Extracts clean UTF-8 text from a `DocumentExtractRequest` carrying either
/// `bytes_base64` or a local `file_path`.
pub fn extract_document_text(req: &DocumentExtractRequest) -> YachiyoResult<DocumentExtractResult> {
    let bytes = if let Some(ref b64) = req.bytes_base64 {
        let compact: String = b64.chars().filter(|c| !c.is_whitespace()).collect();
        if compact.is_empty() {
            return Err(YachiyoError::DocumentParse("mobile_document_empty".into()));
        }
        // Quick pre-decode size bound check (base64 expands 3 bytes -> 4 chars)
        if (compact.len() / 4) * 3 > MAX_SOURCE_BYTES + 3 {
            return Err(YachiyoError::DocumentParse(
                "mobile_document_too_large".into(),
            ));
        }
        base64::engine::general_purpose::STANDARD
            .decode(&compact)
            .or_else(|_| base64::engine::general_purpose::URL_SAFE.decode(&compact))
            .map_err(|e| YachiyoError::InvalidArgument(format!("invalid_base64_payload: {e}")))?
    } else if let Some(ref path_str) = req.file_path {
        let trimmed = path_str.trim();
        if trimmed.is_empty() {
            return Err(YachiyoError::InvalidArgument(
                "document_file_path_is_empty".into(),
            ));
        }
        let meta = std::fs::metadata(trimmed).map_err(|e| {
            YachiyoError::DocumentParse(format!("document_file_unreadable ({trimmed}): {e}"))
        })?;
        if meta.len() == 0 {
            return Err(YachiyoError::DocumentParse("mobile_document_empty".into()));
        }
        if meta.len() > MAX_SOURCE_BYTES as u64 {
            return Err(YachiyoError::DocumentParse(
                "mobile_document_too_large".into(),
            ));
        }
        std::fs::read(trimmed).map_err(|e| {
            YachiyoError::DocumentParse(format!("document_file_read_failed ({trimmed}): {e}"))
        })?
    } else {
        return Err(YachiyoError::InvalidArgument(
            "document_extract_requires_bytes_base64_or_file_path".into(),
        ));
    };

    extract_document_bytes(
        &req.file_name,
        req.mime_type.as_deref(),
        &bytes,
        req.max_chars,
    )
}

/// Extracts clean UTF-8 text directly from raw document bytes across `.txt`, `.md`,
/// `.json`, `.csv`/`.tsv`, `.html`, `.docx`, `.odt`, `.xlsx`, and `.pdf`.
pub fn extract_document_bytes(
    file_name: &str,
    mime_type: Option<&str>,
    bytes: &[u8],
    max_chars: Option<usize>,
) -> YachiyoResult<DocumentExtractResult> {
    if bytes.is_empty() {
        return Err(YachiyoError::DocumentParse("mobile_document_empty".into()));
    }
    if bytes.len() > MAX_SOURCE_BYTES {
        return Err(YachiyoError::DocumentParse(
            "mobile_document_too_large".into(),
        ));
    }

    let limit = max_chars
        .filter(|&v| v > 0)
        .unwrap_or(DEFAULT_MAX_EXTRACTED_CHARS)
        .min(DEFAULT_MAX_EXTRACTED_CHARS);

    let format = detect_format(file_name, mime_type, bytes);
    let mut warnings: Vec<String> = Vec::new();
    let mut metadata = Map::new();
    metadata.insert("sourceBytes".into(), json!(bytes.len()));
    if !file_name.trim().is_empty() {
        metadata.insert("fileName".into(), json!(file_name.trim()));
    }

    let (raw_text, fallback_required) = match format.as_str() {
        "txt" | "code" => {
            let text = decode_text_bytes(bytes, &mut warnings);
            (text, false)
        }
        "md" => {
            let text = decode_text_bytes(bytes, &mut warnings);
            let extracted = extract_markdown(&text, &mut metadata);
            (extracted, false)
        }
        "json" => {
            let text = decode_text_bytes(bytes, &mut warnings);
            let extracted = extract_json(&text, &mut warnings, &mut metadata);
            (extracted, false)
        }
        "csv" => {
            let text = decode_text_bytes(bytes, &mut warnings);
            let extracted = extract_delimited(&text, ',', &mut metadata);
            (extracted, false)
        }
        "tsv" => {
            let text = decode_text_bytes(bytes, &mut warnings);
            let extracted = extract_delimited(&text, '\t', &mut metadata);
            (extracted, false)
        }
        "html" => {
            let text = decode_text_bytes(bytes, &mut warnings);
            let extracted = extract_html(&text, &mut metadata);
            (extracted, false)
        }
        "docx" => {
            let extracted = extract_docx(bytes, &mut metadata)?;
            (extracted, false)
        }
        "odt" => {
            let extracted = extract_odt(bytes, &mut metadata)?;
            (extracted, false)
        }
        "xlsx" => {
            let extracted = extract_xlsx(bytes, &mut metadata)?;
            (extracted, false)
        }
        "pdf" => extract_pdf(bytes, &mut warnings, &mut metadata)?,
        _ => {
            // Unknown extension: attempt UTF-8 text decode if mostly printable, otherwise signal fallback
            if looks_binary(bytes) {
                warnings.push("unsupported_binary_format".into());
                (String::new(), true)
            } else {
                let text = decode_text_bytes(bytes, &mut warnings);
                (text, false)
            }
        }
    };

    let normalized = normalize_text(&raw_text);
    let total_chars = normalized.chars().count();
    let (final_text, truncated) = if total_chars > limit {
        (truncate_chars(&normalized, limit).to_string(), true)
    } else {
        (normalized, false)
    };
    let char_count = final_text.chars().count();

    Ok(DocumentExtractResult {
        text: final_text,
        format,
        char_count,
        truncated,
        warnings,
        fallback_required,
        metadata: Value::Object(metadata),
    })
}

fn detect_format(file_name: &str, mime_type: Option<&str>, bytes: &[u8]) -> String {
    let ext = Path::new(file_name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();

    match ext.as_str() {
        "txt" | "text" | "log" | "ini" | "conf" | "cfg" | "env" => return "txt".into(),
        "md" | "markdown" | "mdx" => return "md".into(),
        "json" | "jsonl" | "ndjson" => return "json".into(),
        "csv" => return "csv".into(),
        "tsv" => return "tsv".into(),
        "html" | "htm" | "xhtml" => return "html".into(),
        "docx" => return "docx".into(),
        "odt" => return "odt".into(),
        "xlsx" => return "xlsx".into(),
        "pdf" => return "pdf".into(),
        "rs" | "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "py" | "java" | "kt" | "kts"
        | "c" | "cc" | "cpp" | "h" | "hpp" | "go" | "rb" | "php" | "swift" | "css" | "scss"
        | "sql" | "sh" | "ps1" | "yaml" | "yml" | "toml" | "xml" | "gradle" => {
            return "code".into();
        }
        _ => {}
    }

    if let Some(mime) = mime_type.map(|m| m.trim().to_ascii_lowercase()) {
        if mime.contains("pdf") {
            return "pdf".into();
        }
        if mime.contains("wordprocessingml") {
            return "docx".into();
        }
        if mime.contains("opendocument.text") {
            return "odt".into();
        }
        if mime.contains("spreadsheetml") {
            return "xlsx".into();
        }
        if mime.contains("html") {
            return "html".into();
        }
        if mime.contains("markdown") {
            return "md".into();
        }
        if mime.contains("json") {
            return "json".into();
        }
        if mime.contains("csv") {
            return "csv".into();
        }
        if mime.contains("tab-separated") {
            return "tsv".into();
        }
        if mime.starts_with("text/") {
            return "txt".into();
        }
    }

    // Magic-byte sniffing
    let head = &bytes[..bytes.len().min(1024)];
    if find_subslice(head, b"%PDF-").is_some() {
        return "pdf".into();
    }
    if bytes.starts_with(b"PK\x03\x04") {
        if let Ok(mut archive) = ZipArchive::new(Cursor::new(bytes)) {
            if archive.by_name("word/document.xml").is_ok() {
                return "docx".into();
            }
            if archive.by_name("xl/workbook.xml").is_ok() {
                return "xlsx".into();
            }
            if archive.by_name("content.xml").is_ok() {
                return "odt".into();
            }
        }
    }
    let head_str = String::from_utf8_lossy(head).to_ascii_lowercase();
    if head_str.contains("<!doctype html") || head_str.contains("<html") {
        return "html".into();
    }

    if ext.is_empty() {
        "txt".into()
    } else {
        ext
    }
}

fn decode_text_bytes(bytes: &[u8], warnings: &mut Vec<String>) -> String {
    // Strip UTF-8 BOM
    if let Some(rest) = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        return match std::str::from_utf8(rest) {
            Ok(s) => s.to_string(),
            Err(_) => {
                warnings.push("non_utf8_bytes_replaced".into());
                String::from_utf8_lossy(rest).into_owned()
            }
        };
    }

    // UTF-16LE BOM
    if let Some(rest) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        let units: Vec<u16> = rest
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        return String::from_utf16_lossy(&units);
    }

    // UTF-16BE BOM
    if let Some(rest) = bytes.strip_prefix(&[0xFE, 0xFF]) {
        let units: Vec<u16> = rest
            .chunks_exact(2)
            .map(|pair| u16::from_be_bytes([pair[0], pair[1]]))
            .collect();
        return String::from_utf16_lossy(&units);
    }

    match std::str::from_utf8(bytes) {
        Ok(s) => s.to_string(),
        Err(_) => {
            warnings.push("non_utf8_bytes_replaced".into());
            String::from_utf8_lossy(bytes).into_owned()
        }
    }
}

fn looks_binary(bytes: &[u8]) -> bool {
    let sample = &bytes[..bytes.len().min(4096)];
    let nul_count = sample.iter().filter(|&&b| b == 0).count();
    if nul_count > 0 && !bytes.starts_with(&[0xFF, 0xFE]) && !bytes.starts_with(&[0xFE, 0xFF]) {
        return true;
    }
    let control_count = sample
        .iter()
        .filter(|&&b| b < 0x09 || (b > 0x0D && b < 0x20))
        .count();
    control_count * 10 > sample.len()
}

// ============================================================================
// Markdown, JSON, CSV/TSV Extractors
// ============================================================================

fn extract_markdown(text: &str, metadata: &mut Map<String, Value>) -> String {
    let normalized = normalize_text(text);
    let body = if let Some(rest) = normalized.strip_prefix("---\n") {
        if let Some(end_idx) = rest.find("\n---\n") {
            let fm = &rest[..end_idx];
            metadata.insert("frontmatter".into(), json!(fm.trim()));
            &rest[end_idx + 5..]
        } else {
            normalized.as_str()
        }
    } else {
        normalized.as_str()
    };

    for line in body.lines() {
        let trimmed = line.trim();
        if let Some(title) = trimmed.strip_prefix("# ") {
            let t = title.trim();
            if !t.is_empty() {
                metadata.insert("title".into(), json!(t));
                break;
            }
        }
    }

    body.trim().to_string()
}

fn extract_json(
    text: &str,
    warnings: &mut Vec<String>,
    metadata: &mut Map<String, Value>,
) -> String {
    match serde_json::from_str::<Value>(text) {
        Ok(val) => {
            metadata.insert("validJson".into(), json!(true));
            serde_json::to_string_pretty(&val).unwrap_or_else(|_| text.to_string())
        }
        Err(_) => {
            metadata.insert("validJson".into(), json!(false));
            warnings.push("json_parse_warning".into());
            text.to_string()
        }
    }
}

fn extract_delimited(text: &str, delimiter: char, metadata: &mut Map<String, Value>) -> String {
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut current_row: Vec<String> = Vec::new();
    let mut field = String::new();
    let mut in_quotes = false;
    let mut chars = text.chars().peekable();

    while let Some(ch) = chars.next() {
        if in_quotes {
            if ch == '"' {
                if matches!(chars.peek(), Some('"')) {
                    chars.next();
                    field.push('"');
                } else {
                    in_quotes = false;
                }
            } else {
                field.push(ch);
            }
        } else if ch == '"' && field.is_empty() {
            in_quotes = true;
        } else if ch == delimiter {
            current_row.push(field.trim().to_string());
            field.clear();
        } else if ch == '\r' || ch == '\n' {
            if ch == '\r' && matches!(chars.peek(), Some('\n')) {
                chars.next();
            }
            current_row.push(field.trim().to_string());
            field.clear();
            if current_row.iter().any(|c| !c.is_empty()) {
                rows.push(std::mem::take(&mut current_row));
            } else {
                current_row.clear();
            }
        } else {
            field.push(ch);
        }
    }

    if !field.is_empty() || !current_row.is_empty() {
        current_row.push(field.trim().to_string());
        if current_row.iter().any(|c| !c.is_empty()) {
            rows.push(current_row);
        }
    }

    let max_cols = rows.iter().map(|r| r.len()).max().unwrap_or(0);
    metadata.insert("rowCount".into(), json!(rows.len()));
    metadata.insert("columnCount".into(), json!(max_cols));

    rows.into_iter()
        .map(|row| row.join("\t"))
        .collect::<Vec<_>>()
        .join("\n")
}

// ============================================================================
// Pure-Rust HTML Text Extractor
// ============================================================================

fn extract_html(html: &str, metadata: &mut Map<String, Value>) -> String {
    let bytes = html.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    let mut out = String::with_capacity(html.len() / 2);
    let mut title_buf = String::new();
    let mut in_title = false;
    let mut skip_until_tag: Option<&'static str> = None;

    while i < len {
        // HTML comment <!-- ... -->
        if skip_until_tag.is_none() && bytes[i..].starts_with(b"<!--") {
            if let Some(rel_end) = find_subslice(&bytes[i + 4..], b"-->") {
                i += 4 + rel_end + 3;
                continue;
            }
            break;
        }

        if bytes[i] == b'<' {
            let Some(rel_gt) = bytes[i + 1..].iter().position(|&b| b == b'>') else {
                break;
            };
            let tag_inner = &html[i + 1..i + 1 + rel_gt];
            i += 1 + rel_gt + 1;

            let trimmed = tag_inner.trim();
            if trimmed.is_empty() {
                continue;
            }
            let is_closing = trimmed.starts_with('/');
            let name_start = if is_closing { 1 } else { 0 };
            let tag_name: String = trimmed[name_start..]
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == ':')
                .map(|c| c.to_ascii_lowercase())
                .collect();

            if let Some(expected_end) = skip_until_tag {
                if is_closing && tag_name == expected_end {
                    skip_until_tag = None;
                }
                continue;
            }

            if !is_closing {
                match tag_name.as_str() {
                    "script" => {
                        skip_until_tag = Some("script");
                        continue;
                    }
                    "style" => {
                        skip_until_tag = Some("style");
                        continue;
                    }
                    "noscript" => {
                        skip_until_tag = Some("noscript");
                        continue;
                    }
                    "template" => {
                        skip_until_tag = Some("template");
                        continue;
                    }
                    "svg" => {
                        skip_until_tag = Some("svg");
                        continue;
                    }
                    "title" => {
                        in_title = true;
                        continue;
                    }
                    _ => {}
                }
            } else if tag_name == "title" {
                in_title = false;
                let cleaned_title = collapse_inline_whitespace(&decode_html_entities(&title_buf));
                if !cleaned_title.is_empty() {
                    metadata.insert("title".into(), json!(cleaned_title));
                }
                continue;
            }

            match tag_name.as_str() {
                "br" | "hr" | "li" | "tr" | "dt" | "dd" => push_newline(&mut out, 1),
                "p" | "div" | "section" | "article" | "header" | "footer" | "main" | "aside"
                | "blockquote" | "pre" | "table" | "ul" | "ol" | "h1" | "h2" | "h3" | "h4"
                | "h5" | "h6" => push_newline(&mut out, 2),
                "td" | "th" if is_closing && !out.ends_with(['\t', '\n']) => {
                    out.push('\t');
                }
                _ => {}
            }
        } else {
            let next_lt = bytes[i..]
                .iter()
                .position(|&b| b == b'<')
                .map(|p| i + p)
                .unwrap_or(len);
            let segment = &html[i..next_lt];
            i = next_lt;

            if skip_until_tag.is_some() {
                continue;
            }
            if in_title {
                title_buf.push_str(segment);
                continue;
            }

            let decoded = decode_html_entities(segment);
            let collapsed = collapse_inline_whitespace(&decoded);
            if !collapsed.is_empty() {
                if !out.is_empty() && !out.ends_with('\n') && !out.ends_with('\t') && !out.ends_with(' ') {
                    out.push(' ');
                }
                out.push_str(&collapsed);
            }
        }
    }

    clean_block_lines(&out)
}

fn push_newline(out: &mut String, count: usize) {
    while out.ends_with(' ') || out.ends_with('\t') {
        out.pop();
    }
    if out.is_empty() {
        return;
    }
    let existing = out.chars().rev().take_while(|&c| c == '\n').count();
    for _ in existing..count {
        out.push('\n');
    }
}

fn collapse_inline_whitespace(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut prev_ws = false;
    for ch in s.chars() {
        if ch.is_whitespace() {
            if !prev_ws {
                out.push(' ');
                prev_ws = true;
            }
        } else {
            out.push(ch);
            prev_ws = false;
        }
    }
    out.trim().to_string()
}

fn clean_block_lines(s: &str) -> String {
    let mut lines: Vec<&str> = Vec::new();
    let mut blank_run = 0usize;
    for line in s.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            blank_run += 1;
            if blank_run <= 1 && !lines.is_empty() {
                lines.push("");
            }
        } else {
            blank_run = 0;
            lines.push(trimmed);
        }
    }
    while matches!(lines.last(), Some(&"")) {
        lines.pop();
    }
    lines.join("\n")
}

fn decode_html_entities(input: &str) -> String {
    if !input.contains('&') {
        return input.to_string();
    }
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'&' {
            if let Some(semi_rel) = bytes[i + 1..].iter().take(12).position(|&b| b == b';') {
                let entity = &input[i + 1..i + 1 + semi_rel];
                if let Some(decoded) = decode_single_entity(entity) {
                    out.push_str(&decoded);
                    i += semi_rel + 2;
                    continue;
                }
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn decode_single_entity(entity: &str) -> Option<String> {
    match entity {
        "amp" => Some("&".into()),
        "lt" => Some("<".into()),
        "gt" => Some(">".into()),
        "quot" => Some("\"".into()),
        "apos" => Some("'".into()),
        "nbsp" => Some(" ".into()),
        "ndash" => Some("\u{2013}".into()),
        "mdash" => Some("\u{2014}".into()),
        "hellip" => Some("\u{2026}".into()),
        "copy" => Some("\u{00A9}".into()),
        "reg" => Some("\u{00AE}".into()),
        "trade" => Some("\u{2122}".into()),
        "lsquo" => Some("\u{2018}".into()),
        "rsquo" => Some("\u{2019}".into()),
        "ldquo" => Some("\u{201C}".into()),
        "rdquo" => Some("\u{201D}".into()),
        _ if entity.starts_with("#x") || entity.starts_with("#X") => {
            u32::from_str_radix(&entity[2..], 16)
                .ok()
                .and_then(char::from_u32)
                .map(|c| c.to_string())
        }
        _ if entity.starts_with('#') => entity[1..]
            .parse::<u32>()
            .ok()
            .and_then(char::from_u32)
            .map(|c| c.to_string()),
        _ => None,
    }
}

// ============================================================================
// Pure-Rust ZIP + XML Extractors (DOCX / ODT / XLSX)
// ============================================================================

fn read_zip_entry_bounded(
    archive: &mut ZipArchive<Cursor<&[u8]>>,
    name: &str,
    remaining_budget: &mut usize,
) -> YachiyoResult<Option<String>> {
    let file = match archive.by_name(name) {
        Ok(f) => f,
        Err(zip::result::ZipError::FileNotFound) => return Ok(None),
        Err(e) => {
            return Err(YachiyoError::DocumentParse(format!(
                "zip_entry_open_failed ({name}): {e}"
            )));
        }
    };

    if file.size() as usize > *remaining_budget {
        return Err(YachiyoError::DocumentParse(
            "mobile_docx_xml_too_large".into(),
        ));
    }

    let cap = (*remaining_budget).saturating_add(1);
    let mut limited = file.take(cap as u64);
    let mut buf = Vec::new();
    limited
        .read_to_end(&mut buf)
        .map_err(|e| YachiyoError::DocumentParse(format!("zip_entry_read_failed ({name}): {e}")))?;

    if buf.len() > *remaining_budget {
        return Err(YachiyoError::DocumentParse(
            "mobile_docx_xml_too_large".into(),
        ));
    }
    *remaining_budget = remaining_budget.saturating_sub(buf.len());
    Ok(Some(String::from_utf8_lossy(&buf).into_owned()))
}

fn extract_docx(bytes: &[u8], metadata: &mut Map<String, Value>) -> YachiyoResult<String> {
    let mut archive = ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| YachiyoError::DocumentParse(format!("invalid_docx_zip: {e}")))?;

    let mut candidate_names: Vec<String> = Vec::new();
    let mut headers: Vec<String> = Vec::new();
    let mut footers: Vec<String> = Vec::new();

    for idx in 0..archive.len() {
        if let Ok(entry) = archive.by_index(idx) {
            let name = entry.name().to_string();
            if name.starts_with("word/header") && name.ends_with(".xml") {
                headers.push(name);
            } else if name.starts_with("word/footer") && name.ends_with(".xml") {
                footers.push(name);
            }
        }
    }
    headers.sort();
    footers.sort();

    candidate_names.extend(headers);
    candidate_names.push("word/document.xml".into());
    candidate_names.push("word/footnotes.xml".into());
    candidate_names.push("word/endnotes.xml".into());
    candidate_names.extend(footers);

    let mut remaining = MAX_XML_TOTAL_BYTES;
    let mut parts = Vec::new();
    let mut parts_parsed = 0usize;

    for entry_name in candidate_names {
        let Some(xml) = read_zip_entry_bounded(&mut archive, &entry_name, &mut remaining)? else {
            continue;
        };
        let text = parse_word_xml(&xml)?;
        if !text.is_empty() {
            parts.push(text);
            parts_parsed += 1;
        }
    }

    if parts.is_empty() {
        return Err(YachiyoError::DocumentParse(
            "mobile_docx_text_unavailable".into(),
        ));
    }

    metadata.insert("xmlPartsParsed".into(), json!(parts_parsed));
    Ok(parts.join("\n\n"))
}

fn parse_word_xml(xml: &str) -> YachiyoResult<String> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(false);

    let mut paragraphs: Vec<String> = Vec::new();
    let mut current_para = String::new();
    let mut in_paragraph = false;
    let mut in_text_node = false;
    let mut buf = Vec::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => match e.local_name().as_ref() {
                b"p" => {
                    in_paragraph = true;
                    current_para.clear();
                }
                b"t" if in_paragraph => in_text_node = true,
                b"tab" if in_paragraph => current_para.push('\t'),
                b"br" | b"cr" if in_paragraph => current_para.push('\n'),
                _ => {}
            },
            Ok(Event::Empty(ref e)) => match e.local_name().as_ref() {
                b"tab" if in_paragraph => current_para.push('\t'),
                b"br" | b"cr" if in_paragraph => current_para.push('\n'),
                _ => {}
            },
            Ok(Event::Text(ref e)) => {
                if in_paragraph && in_text_node {
                    let unescaped = e.unescape().map_err(|err| {
                        YachiyoError::DocumentParse(format!("mobile_docx_xml_invalid: {err}"))
                    })?;
                    current_para.push_str(&unescaped);
                }
            }
            Ok(Event::CData(ref e)) => {
                if in_paragraph && in_text_node {
                    current_para.push_str(&String::from_utf8_lossy(e.as_ref()));
                }
            }
            Ok(Event::End(ref e)) => match e.local_name().as_ref() {
                b"t" => in_text_node = false,
                b"p" => {
                    in_paragraph = false;
                    in_text_node = false;
                    let cleaned = clean_docx_paragraph(&current_para);
                    if !cleaned.is_empty() {
                        paragraphs.push(cleaned);
                    }
                    current_para.clear();
                }
                _ => {}
            },
            Ok(Event::Eof) => break,
            Err(e) => {
                return Err(YachiyoError::DocumentParse(format!(
                    "mobile_docx_xml_invalid: {e}"
                )));
            }
            _ => {}
        }
        buf.clear();
    }

    Ok(paragraphs.join("\n\n"))
}

fn clean_docx_paragraph(raw: &str) -> String {
    // Strip spaces/tabs right before '\n' (matching `mobile_document_parser.ts:90`)
    let mut lines: Vec<&str> = Vec::new();
    for line in raw.split('\n') {
        lines.push(line.trim_end_matches([' ', '\t']));
    }
    lines.join("\n").trim().to_string()
}

fn extract_odt(bytes: &[u8], metadata: &mut Map<String, Value>) -> YachiyoResult<String> {
    let mut archive = ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| YachiyoError::DocumentParse(format!("invalid_odt_zip: {e}")))?;

    let mut remaining = MAX_XML_TOTAL_BYTES;
    let Some(xml) = read_zip_entry_bounded(&mut archive, "content.xml", &mut remaining)? else {
        return Err(YachiyoError::DocumentParse(
            "odt_content_xml_missing".into(),
        ));
    };

    let mut reader = Reader::from_str(&xml);
    reader.config_mut().trim_text(false);

    let mut blocks: Vec<String> = Vec::new();
    let mut current = String::new();
    let mut block_depth = 0usize;
    let mut buf = Vec::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => match e.local_name().as_ref() {
                b"p" | b"h" => {
                    block_depth += 1;
                    if block_depth == 1 {
                        current.clear();
                    }
                }
                b"tab" if block_depth > 0 => current.push('\t'),
                b"line-break" if block_depth > 0 => current.push('\n'),
                b"s" if block_depth > 0 => {
                    let count = read_odt_space_count(e);
                    for _ in 0..count {
                        current.push(' ');
                    }
                }
                _ => {}
            },
            Ok(Event::Empty(ref e)) => match e.local_name().as_ref() {
                b"tab" if block_depth > 0 => current.push('\t'),
                b"line-break" if block_depth > 0 => current.push('\n'),
                b"s" if block_depth > 0 => {
                    let count = read_odt_space_count(e);
                    for _ in 0..count {
                        current.push(' ');
                    }
                }
                _ => {}
            },
            Ok(Event::Text(ref e)) if block_depth > 0 => {
                if let Ok(unescaped) = e.unescape() {
                    current.push_str(&unescaped);
                }
            }
            Ok(Event::End(ref e)) => match e.local_name().as_ref() {
                b"p" | b"h" if block_depth > 0 => {
                    block_depth -= 1;
                    if block_depth == 0 {
                        let cleaned = clean_docx_paragraph(&current);
                        if !cleaned.is_empty() {
                            blocks.push(cleaned);
                        }
                        current.clear();
                    }
                }
                _ => {}
            },
            Ok(Event::Eof) => break,
            Err(e) => {
                return Err(YachiyoError::DocumentParse(format!(
                    "odt_xml_invalid: {e}"
                )));
            }
            _ => {}
        }
        buf.clear();
    }

    metadata.insert("paragraphCount".into(), json!(blocks.len()));
    if blocks.is_empty() {
        return Err(YachiyoError::DocumentParse(
            "odt_text_unavailable".into(),
        ));
    }
    Ok(blocks.join("\n\n"))
}

fn read_odt_space_count(e: &quick_xml::events::BytesStart<'_>) -> usize {
    for attr in e.attributes().flatten() {
        if attr.key.local_name().as_ref() == b"c" {
            if let Ok(val) = attr.unescape_value() {
                if let Ok(n) = val.parse::<usize>() {
                    return n.clamp(1, 64);
                }
            }
        }
    }
    1
}

fn extract_xlsx(bytes: &[u8], metadata: &mut Map<String, Value>) -> YachiyoResult<String> {
    let mut archive = ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| YachiyoError::DocumentParse(format!("invalid_xlsx_zip: {e}")))?;

    let mut remaining = MAX_XML_TOTAL_BYTES;
    let shared_strings = match read_zip_entry_bounded(&mut archive, "xl/sharedStrings.xml", &mut remaining)? {
        Some(xml) => parse_xlsx_shared_strings(&xml)?,
        None => Vec::new(),
    };

    let sheet_names = match read_zip_entry_bounded(&mut archive, "xl/workbook.xml", &mut remaining)? {
        Some(xml) => parse_xlsx_sheet_names(&xml),
        None => Vec::new(),
    };

    let mut sheet_paths: Vec<String> = Vec::new();
    for idx in 0..archive.len() {
        if let Ok(entry) = archive.by_index(idx) {
            let name = entry.name().to_string();
            if name.starts_with("xl/worksheets/sheet") && name.ends_with(".xml") {
                sheet_paths.push(name);
            }
        }
    }
    sheet_paths.sort_by_key(|p| extract_sheet_number(p));

    if sheet_paths.is_empty() {
        return Err(YachiyoError::DocumentParse(
            "xlsx_worksheets_missing".into(),
        ));
    }

    let mut sheet_outputs = Vec::new();
    let mut total_rows = 0usize;

    for (idx, path) in sheet_paths.iter().enumerate() {
        let Some(xml) = read_zip_entry_bounded(&mut archive, path, &mut remaining)? else {
            continue;
        };
        let rows = parse_xlsx_sheet_rows(&xml, &shared_strings)?;
        if rows.is_empty() {
            continue;
        }
        total_rows += rows.len();
        let body = rows.join("\n");
        if sheet_paths.len() > 1 {
            let label = sheet_names
                .get(idx)
                .cloned()
                .unwrap_or_else(|| format!("Sheet{}", idx + 1));
            sheet_outputs.push(format!("=== {label} ===\n{body}"));
        } else {
            sheet_outputs.push(body);
        }
    }

    metadata.insert("sheetCount".into(), json!(sheet_paths.len()));
    metadata.insert("rowCount".into(), json!(total_rows));

    if sheet_outputs.is_empty() {
        return Err(YachiyoError::DocumentParse(
            "xlsx_text_unavailable".into(),
        ));
    }
    Ok(sheet_outputs.join("\n\n"))
}

fn extract_sheet_number(path: &str) -> (usize, String) {
    let digits: String = path
        .rsplit('/')
        .next()
        .unwrap_or(path)
        .chars()
        .filter(|c| c.is_ascii_digit())
        .collect();
    let num = digits.parse::<usize>().unwrap_or(usize::MAX);
    (num, path.to_string())
}

fn parse_xlsx_shared_strings(xml: &str) -> YachiyoResult<Vec<String>> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(false);

    let mut strings = Vec::new();
    let mut current = String::new();
    let mut in_si = false;
    let mut in_t = false;
    let mut buf = Vec::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => match e.local_name().as_ref() {
                b"si" => {
                    in_si = true;
                    current.clear();
                }
                b"t" if in_si => in_t = true,
                _ => {}
            },
            Ok(Event::Text(ref e)) if in_si && in_t => {
                if let Ok(unescaped) = e.unescape() {
                    current.push_str(&unescaped);
                }
            }
            Ok(Event::End(ref e)) => match e.local_name().as_ref() {
                b"t" => in_t = false,
                b"si" => {
                    in_si = false;
                    in_t = false;
                    strings.push(std::mem::take(&mut current));
                }
                _ => {}
            },
            Ok(Event::Eof) => break,
            Err(e) => {
                return Err(YachiyoError::DocumentParse(format!(
                    "xlsx_shared_strings_invalid: {e}"
                )));
            }
            _ => {}
        }
        buf.clear();
    }
    Ok(strings)
}

fn parse_xlsx_sheet_names(xml: &str) -> Vec<String> {
    let mut reader = Reader::from_str(xml);
    let mut names = Vec::new();
    let mut buf = Vec::new();
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e) | Event::Empty(ref e))
                if e.local_name().as_ref() == b"sheet" =>
            {
                for attr in e.attributes().flatten() {
                    if attr.key.local_name().as_ref() == b"name" {
                        if let Ok(val) = attr.unescape_value() {
                            names.push(val.into_owned());
                        }
                    }
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    names
}

fn parse_xlsx_sheet_rows(xml: &str, shared_strings: &[String]) -> YachiyoResult<Vec<String>> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(false);

    let mut rows = Vec::new();
    let mut current_row: Vec<String> = Vec::new();
    let mut cell_type = String::new();
    let mut cell_value = String::new();
    let mut in_row = false;
    let mut in_cell = false;
    let mut in_value = false;
    let mut in_inline_t = false;
    let mut buf = Vec::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) => match e.local_name().as_ref() {
                b"row" => {
                    in_row = true;
                    current_row.clear();
                }
                b"c" if in_row => {
                    in_cell = true;
                    cell_type.clear();
                    cell_value.clear();
                    for attr in e.attributes().flatten() {
                        if attr.key.local_name().as_ref() == b"t" {
                            if let Ok(val) = attr.unescape_value() {
                                cell_type = val.into_owned();
                            }
                        }
                    }
                }
                b"v" if in_cell => in_value = true,
                b"t" if in_cell => in_inline_t = true,
                _ => {}
            },
            Ok(Event::Text(ref e)) if in_cell && (in_value || in_inline_t) => {
                if let Ok(unescaped) = e.unescape() {
                    cell_value.push_str(&unescaped);
                }
            }
            Ok(Event::End(ref e)) => match e.local_name().as_ref() {
                b"v" => in_value = false,
                b"t" => in_inline_t = false,
                b"c" if in_cell => {
                    in_cell = false;
                    in_value = false;
                    in_inline_t = false;
                    let resolved = match cell_type.as_str() {
                        "s" => cell_value
                            .trim()
                            .parse::<usize>()
                            .ok()
                            .and_then(|idx| shared_strings.get(idx))
                            .cloned()
                            .unwrap_or_default(),
                        "b" => {
                            if cell_value.trim() == "1" {
                                "TRUE".into()
                            } else {
                                "FALSE".into()
                            }
                        }
                        _ => cell_value.trim().to_string(),
                    };
                    if !resolved.is_empty() {
                        current_row.push(resolved);
                    }
                }
                b"row" if in_row => {
                    in_row = false;
                    if !current_row.is_empty() {
                        rows.push(current_row.join("\t"));
                    }
                }
                _ => {}
            },
            Ok(Event::Eof) => break,
            Err(e) => {
                return Err(YachiyoError::DocumentParse(format!(
                    "xlsx_sheet_xml_invalid: {e}"
                )));
            }
            _ => {}
        }
        buf.clear();
    }

    Ok(rows)
}

// ============================================================================
// Pure-Rust PDF Stream & Text Extractor (FlateDecode + ToUnicode CMap + BT/ET)
// ============================================================================

fn extract_pdf(
    bytes: &[u8],
    warnings: &mut Vec<String>,
    metadata: &mut Map<String, Value>,
) -> YachiyoResult<(String, bool)> {
    let header_slice = &bytes[..bytes.len().min(1024)];
    let Some(pdf_pos) = find_subslice(header_slice, b"%PDF-") else {
        return Err(YachiyoError::DocumentParse("invalid_pdf_header".into()));
    };

    let version: String = header_slice[pdf_pos + 5..]
        .iter()
        .take(8)
        .take_while(|&&b| b.is_ascii_digit() || b == b'.')
        .map(|&b| b as char)
        .collect();
    if !version.is_empty() {
        metadata.insert("pdfVersion".into(), json!(version));
    }

    let page_count = count_pdf_pages(bytes);
    metadata.insert("pageCount".into(), json!(page_count));
    if page_count > MAX_PDF_PAGES {
        return Err(YachiyoError::DocumentParse(
            "mobile_pdf_too_many_pages".into(),
        ));
    }

    if find_subslice(bytes, b"/Encrypt").is_some() {
        metadata.insert("encrypted".into(), json!(true));
        warnings.push("pdf_encrypted".into());
        return Ok((String::new(), true));
    }
    metadata.insert("encrypted".into(), json!(false));

    // Extract all streams (raw or FlateDecode decompressed) with hard size caps.
    let streams = collect_pdf_streams(bytes, warnings);
    metadata.insert("streamCount".into(), json!(streams.len()));

    // Pass 1: Detect ToUnicode CMaps without globally merging multiple font CMaps (which
    // causes silent mojibake on multi-font PDFs because distinct fonts reuse identical CIDs).
    let mut to_unicode: HashMap<Vec<u8>, String> = HashMap::new();
    let mut cmap_stream_count = 0usize;
    for stream in &streams {
        if find_subslice(&stream.data, b"beginbfchar").is_some()
            || find_subslice(&stream.data, b"beginbfrange").is_some()
        {
            cmap_stream_count += 1;
            if cmap_stream_count == 1 {
                parse_tounicode_cmap(&stream.data, &mut to_unicode);
            }
        }
    }
    let tounicode_ref_count = count_pdf_keyword_occurrences(bytes, b"/ToUnicode");
    let font_object_count = count_pdf_type_objects(bytes, b"/Font");
    metadata.insert("toUnicodeCmapCount".into(), json!(cmap_stream_count));
    metadata.insert("fontObjectCount".into(), json!(font_object_count));

    if cmap_stream_count > 1 || tounicode_ref_count > 1 {
        warnings.push("pdf_multi_font_cmap_requires_fallback".into());
        return Ok((String::new(), true));
    }
    if (!to_unicode.is_empty() || tounicode_ref_count == 1) && font_object_count > 1 {
        warnings.push("pdf_multi_font_cmap_requires_fallback".into());
        return Ok((String::new(), true));
    }
    metadata.insert("toUnicodeEntries".into(), json!(to_unicode.len()));

    // Pass 2: Extract text from BT..ET content streams while tracking active font names.
    let mut extracted_blocks: Vec<String> = Vec::new();
    let mut distinct_fonts: HashSet<String> = HashSet::new();
    for stream in &streams {
        if stream.is_image {
            continue;
        }
        if find_subslice(&stream.data, b"BT").is_none() {
            continue;
        }
        let text =
            extract_text_from_pdf_content_stream(&stream.data, &to_unicode, &mut distinct_fonts);
        let trimmed = text.trim();
        if !trimmed.is_empty() {
            extracted_blocks.push(trimmed.to_string());
        }
    }
    metadata.insert("distinctFontRefs".into(), json!(distinct_fonts.len()));
    if !to_unicode.is_empty() && distinct_fonts.len() > 1 {
        warnings.push("pdf_multi_font_cmap_requires_fallback".into());
        return Ok((String::new(), true));
    }

    let combined = extracted_blocks.join("\n\n");
    if combined.trim().is_empty() {
        warnings.push("pdf_no_extractable_text".into());
        return Ok((String::new(), true));
    }

    Ok((combined, false))
}

struct PdfStream {
    data: Vec<u8>,
    is_image: bool,
}

fn count_pdf_pages(bytes: &[u8]) -> usize {
    count_pdf_type_objects(bytes, b"/Page")
}

fn count_pdf_type_objects(bytes: &[u8], type_name: &[u8]) -> usize {
    let mut count = 0usize;
    let mut pos = 0usize;
    while let Some(rel) = find_subslice(&bytes[pos..], b"/Type") {
        let idx = pos + rel + 5;
        let mut cursor = idx;
        while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
            cursor += 1;
        }
        if bytes[cursor..].starts_with(type_name) {
            let after = cursor + type_name.len();
            // Distinguish `/Page` from `/Pages` and `/Font` from `/FontDescriptor`
            if after >= bytes.len() || !bytes[after].is_ascii_alphabetic() {
                count += 1;
            }
        }
        pos = idx;
    }
    count
}

fn count_pdf_keyword_occurrences(bytes: &[u8], keyword: &[u8]) -> usize {
    let mut count = 0usize;
    let mut pos = 0usize;
    while let Some(rel) = find_subslice(&bytes[pos..], keyword) {
        let after = pos + rel + keyword.len();
        if after >= bytes.len() || !bytes[after].is_ascii_alphanumeric() {
            count += 1;
        }
        pos = after;
    }
    count
}

fn collect_pdf_streams(bytes: &[u8], warnings: &mut Vec<String>) -> Vec<PdfStream> {
    let mut out = Vec::new();
    let mut total_decompressed = 0usize;
    let mut pos = 0usize;

    while let Some(rel) = find_subslice(&bytes[pos..], b"stream") {
        let kw_pos = pos + rel;
        let after_kw = kw_pos + 6;
        // Verify `stream` is not part of `endstream` or another identifier
        let valid_before = kw_pos == 0 || !bytes[kw_pos - 1].is_ascii_alphanumeric();
        if !valid_before || after_kw >= bytes.len() {
            pos = after_kw;
            continue;
        }

        // PDF spec: `stream` MUST be followed by `\r\n` or `\n` (some generators emit spaces + `\n`)
        let data_start = if bytes[after_kw..].starts_with(b"\r\n") {
            after_kw + 2
        } else if bytes[after_kw] == b'\n' || bytes[after_kw] == b'\r' {
            after_kw + 1
        } else {
            pos = after_kw;
            continue;
        };

        let Some(end_rel) = find_subslice(&bytes[data_start..], b"endstream") else {
            break;
        };
        let mut data_end = data_start + end_rel;
        // Trim trailing EOL right before `endstream`
        if data_end > data_start && bytes[data_end - 1] == b'\n' {
            data_end -= 1;
        }
        if data_end > data_start && bytes[data_end - 1] == b'\r' {
            data_end -= 1;
        }

        let dict_start = kw_pos.saturating_sub(512);
        let dict_slice = &bytes[dict_start..kw_pos];
        let is_image = find_subslice(dict_slice, b"/Subtype /Image").is_some()
            || find_subslice(dict_slice, b"/Subtype/Image").is_some();
        let is_flate = find_subslice(dict_slice, b"/FlateDecode").is_some();
        let has_unsupported_filter = find_subslice(dict_slice, b"/DCTDecode").is_some()
            || find_subslice(dict_slice, b"/JPXDecode").is_some()
            || find_subslice(dict_slice, b"/JBIG2Decode").is_some()
            || find_subslice(dict_slice, b"/CCITTFaxDecode").is_some();

        let raw = &bytes[data_start..data_end];
        pos = data_start + end_rel + 9;

        if is_image || has_unsupported_filter || raw.is_empty() {
            continue;
        }

        if is_flate {
            let remaining = MAX_PDF_TOTAL_DECOMPRESSED_BYTES.saturating_sub(total_decompressed);
            if remaining == 0 {
                warnings.push("pdf_stream_budget_exceeded".into());
                break;
            }
            let cap = remaining.min(MAX_PDF_STREAM_BYTES);
            if let Some(decompressed) = decompress_flate_bounded(raw, cap) {
                total_decompressed += decompressed.len();
                out.push(PdfStream {
                    data: decompressed,
                    is_image: false,
                });
            }
        } else if raw.len() <= MAX_PDF_STREAM_BYTES {
            out.push(PdfStream {
                data: raw.to_vec(),
                is_image: false,
            });
        }
    }

    out
}

fn decompress_flate_bounded(raw: &[u8], max_bytes: usize) -> Option<Vec<u8>> {
    // Try standard RFC 1950 zlib stream first
    let mut zlib_out = Vec::new();
    let zlib_ok = ZlibDecoder::new(raw)
        .take((max_bytes + 1) as u64)
        .read_to_end(&mut zlib_out)
        .is_ok()
        && !zlib_out.is_empty()
        && zlib_out.len() <= max_bytes;
    if zlib_ok {
        return Some(zlib_out);
    }

    // Fallback to raw RFC 1951 deflate
    let mut raw_out = Vec::new();
    let raw_ok = DeflateDecoder::new(raw)
        .take((max_bytes + 1) as u64)
        .read_to_end(&mut raw_out)
        .is_ok()
        && !raw_out.is_empty()
        && raw_out.len() <= max_bytes;
    if raw_ok {
        return Some(raw_out);
    }

    None
}

fn parse_tounicode_cmap(data: &[u8], map: &mut HashMap<Vec<u8>, String>) {
    let text = String::from_utf8_lossy(data);

    // Parse beginbfchar ... endbfchar
    let mut rest = text.as_ref();
    while let Some(start) = rest.find("beginbfchar") {
        let after = &rest[start + "beginbfchar".len()..];
        let Some(end) = after.find("endbfchar") else {
            break;
        };
        let block = &after[..end];
        let hex_tokens = extract_angle_hex_tokens(block);
        for pair in hex_tokens.chunks_exact(2) {
            if let (Some(src), Some(dst_bytes)) =
                (decode_hex_bytes(pair[0]), decode_hex_bytes(pair[1]))
            {
                if let Some(decoded) = decode_utf16be_bytes(&dst_bytes) {
                    map.insert(src, decoded);
                }
            }
        }
        rest = &after[end + "endbfchar".len()..];
    }

    // Parse beginbfrange ... endbfrange
    let mut rest = text.as_ref();
    while let Some(start) = rest.find("beginbfrange") {
        let after = &rest[start + "beginbfrange".len()..];
        let Some(end) = after.find("endbfrange") else {
            break;
        };
        let block = &after[..end];
        for line in block.lines() {
            let hex_tokens = extract_angle_hex_tokens(line);
            if hex_tokens.len() < 3 {
                continue;
            }
            let (Some(lo), Some(hi)) =
                (decode_hex_bytes(hex_tokens[0]), decode_hex_bytes(hex_tokens[1]))
            else {
                continue;
            };
            if lo.len() != hi.len() || lo.len() > 2 {
                continue;
            }
            let lo_u = bytes_to_u32(&lo);
            let hi_u = bytes_to_u32(&hi);
            if hi_u < lo_u || hi_u - lo_u > 4_096 {
                continue;
            }
            if line.contains('[') {
                // Array form: <lo> <hi> [<u1> <u2> ...]
                for (offset, dst_hex) in hex_tokens[2..].iter().enumerate() {
                    let code = lo_u + offset as u32;
                    if code > hi_u {
                        break;
                    }
                    if let Some(dst_bytes) = decode_hex_bytes(dst_hex) {
                        if let Some(decoded) = decode_utf16be_bytes(&dst_bytes) {
                            map.insert(u32_to_bytes(code, lo.len()), decoded);
                        }
                    }
                }
            } else if let Some(base_dst) = decode_hex_bytes(hex_tokens[2]) {
                if base_dst.len() == 2 {
                    let base_u = u16::from_be_bytes([base_dst[0], base_dst[1]]) as u32;
                    for offset in 0..=(hi_u - lo_u) {
                        if let Some(ch) = char::from_u32(base_u + offset) {
                            map.insert(u32_to_bytes(lo_u + offset, lo.len()), ch.to_string());
                        }
                    }
                }
            }
        }
        rest = &after[end + "endbfrange".len()..];
    }
}

fn extract_angle_hex_tokens(s: &str) -> Vec<&str> {
    let mut tokens = Vec::new();
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'<' && (i + 1 >= bytes.len() || bytes[i + 1] != b'<') {
            if let Some(end_rel) = bytes[i + 1..].iter().position(|&b| b == b'>') {
                tokens.push(&s[i + 1..i + 1 + end_rel]);
                i += end_rel + 2;
                continue;
            }
        }
        i += 1;
    }
    tokens
}

#[derive(Debug)]
enum PdfToken {
    StringBytes(Vec<u8>),
    Number(f64),
    Array(Vec<PdfToken>),
    Name(String),
    Operator(String),
}

fn extract_text_from_pdf_content_stream(
    data: &[u8],
    to_unicode: &HashMap<Vec<u8>, String>,
    distinct_fonts: &mut HashSet<String>,
) -> String {
    let tokens = tokenize_pdf_stream(data);
    let mut out = String::new();
    let mut in_text = false;
    let mut operands: Vec<PdfToken> = Vec::new();
    let mut last_tm_y: Option<f64> = None;

    for token in tokens {
        match token {
            PdfToken::Operator(op) => {
                match op.as_str() {
                    "BT" => {
                        in_text = true;
                        last_tm_y = None;
                        if !out.is_empty() && !out.ends_with('\n') {
                            out.push('\n');
                        }
                    }
                    "ET" => {
                        in_text = false;
                        if !out.is_empty() && !out.ends_with('\n') {
                            out.push('\n');
                        }
                    }
                    "Tf" if in_text => {
                        if operands.len() >= 2 {
                            if let PdfToken::Name(ref font_name) = operands[operands.len() - 2] {
                                if !font_name.is_empty() {
                                    distinct_fonts.insert(font_name.clone());
                                }
                            }
                        }
                    }
                    "Td" | "TD" if in_text => {
                        if operands.len() >= 2 {
                            let dx = token_as_f64(&operands[operands.len() - 2]).unwrap_or(0.0);
                            let dy = token_as_f64(&operands[operands.len() - 1]).unwrap_or(0.0);
                            if dy.abs() > 1.0 {
                                if !out.is_empty() && !out.ends_with('\n') {
                                    out.push('\n');
                                }
                            } else if dx > 4.0 && !out.is_empty() && !out.ends_with([' ', '\n', '\t']) {
                                out.push(' ');
                            }
                        }
                    }
                    "Tm" if in_text => {
                        if operands.len() >= 6 {
                            if let Some(ty) = token_as_f64(&operands[operands.len() - 1]) {
                                if let Some(prev_y) = last_tm_y {
                                    if (ty - prev_y).abs() > 1.0
                                        && !out.is_empty()
                                        && !out.ends_with('\n')
                                    {
                                        out.push('\n');
                                    }
                                }
                                last_tm_y = Some(ty);
                            }
                        }
                    }
                    "T*" if in_text => {
                        if !out.is_empty() && !out.ends_with('\n') {
                            out.push('\n');
                        }
                    }
                    "Tj" if in_text => {
                        if let Some(PdfToken::StringBytes(ref raw)) = operands.last() {
                            out.push_str(&decode_pdf_text_bytes(raw, to_unicode));
                        }
                    }
                    "'" | "\"" if in_text => {
                        if !out.is_empty() && !out.ends_with('\n') {
                            out.push('\n');
                        }
                        if let Some(PdfToken::StringBytes(ref raw)) = operands.last() {
                            out.push_str(&decode_pdf_text_bytes(raw, to_unicode));
                        }
                    }
                    "TJ" if in_text => {
                        if let Some(PdfToken::Array(ref items)) = operands.last() {
                            for item in items {
                                match item {
                                    PdfToken::StringBytes(raw) => {
                                        out.push_str(&decode_pdf_text_bytes(raw, to_unicode));
                                    }
                                    PdfToken::Number(adj) => {
                                        // Negative kerning <= -120 in TJ indicates word spacing
                                        if *adj <= -120.0
                                            && !out.is_empty()
                                            && !out.ends_with([' ', '\n', '\t'])
                                        {
                                            out.push(' ');
                                        }
                                    }
                                    _ => {}
                                }
                            }
                        }
                    }
                    _ => {}
                }
                operands.clear();
            }
            other => {
                if operands.len() < 32 {
                    operands.push(other);
                }
            }
        }
    }

    clean_block_lines(&out)
}

fn token_as_f64(tok: &PdfToken) -> Option<f64> {
    match tok {
        PdfToken::Number(v) => Some(*v),
        _ => None,
    }
}

fn tokenize_pdf_stream(data: &[u8]) -> Vec<PdfToken> {
    let mut tokens = Vec::new();
    let mut i = 0;
    let len = data.len();

    while i < len {
        let b = data[i];
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        // Comment
        if b == b'%' {
            while i < len && data[i] != b'\n' && data[i] != b'\r' {
                i += 1;
            }
            continue;
        }
        // Literal string (...)
        if b == b'(' {
            let (s, next) = parse_pdf_literal_string(data, i);
            tokens.push(PdfToken::StringBytes(s));
            i = next;
            continue;
        }
        // Dictionary << ... >> (skip) vs hex string < ... >
        if b == b'<' {
            if i + 1 < len && data[i + 1] == b'<' {
                i += 2;
                continue;
            }
            let (s, next) = parse_pdf_hex_string(data, i);
            tokens.push(PdfToken::StringBytes(s));
            i = next;
            continue;
        }
        if b == b'>' {
            i += 1;
            continue;
        }
        // Array [...]
        if b == b'[' {
            let (arr, next) = parse_pdf_array(data, i);
            tokens.push(PdfToken::Array(arr));
            i = next;
            continue;
        }
        if b == b']' {
            i += 1;
            continue;
        }
        // Name /FontName
        if b == b'/' {
            i += 1;
            let name_start = i;
            while i < len && !is_pdf_delimiter(data[i]) && !data[i].is_ascii_whitespace() {
                i += 1;
            }
            let font_name = String::from_utf8_lossy(&data[name_start..i]).into_owned();
            if !font_name.is_empty() {
                tokens.push(PdfToken::Name(font_name));
            }
            continue;
        }
        // Number or operator
        let start = i;
        while i < len && !is_pdf_delimiter(data[i]) && !data[i].is_ascii_whitespace() {
            i += 1;
        }
        let word = String::from_utf8_lossy(&data[start..i]);
        if let Ok(num) = word.parse::<f64>() {
            tokens.push(PdfToken::Number(num));
        } else if !word.is_empty() {
            tokens.push(PdfToken::Operator(word.into_owned()));
        }
    }

    tokens
}

fn parse_pdf_array(data: &[u8], start: usize) -> (Vec<PdfToken>, usize) {
    let mut items = Vec::new();
    let mut i = start + 1;
    let len = data.len();

    while i < len {
        let b = data[i];
        if b.is_ascii_whitespace() {
            i += 1;
            continue;
        }
        if b == b']' {
            return (items, i + 1);
        }
        if b == b'(' {
            let (s, next) = parse_pdf_literal_string(data, i);
            items.push(PdfToken::StringBytes(s));
            i = next;
            continue;
        }
        if b == b'<' && (i + 1 >= len || data[i + 1] != b'<') {
            let (s, next) = parse_pdf_hex_string(data, i);
            items.push(PdfToken::StringBytes(s));
            i = next;
            continue;
        }
        let word_start = i;
        while i < len && !is_pdf_delimiter(data[i]) && !data[i].is_ascii_whitespace() {
            i += 1;
        }
        if i == word_start {
            i += 1;
            continue;
        }
        if let Ok(num) = String::from_utf8_lossy(&data[word_start..i]).parse::<f64>() {
            items.push(PdfToken::Number(num));
        }
    }

    (items, i)
}

fn parse_pdf_literal_string(data: &[u8], start: usize) -> (Vec<u8>, usize) {
    let mut out = Vec::new();
    let mut i = start + 1;
    let len = data.len();
    let mut depth = 1usize;

    while i < len && depth > 0 {
        let b = data[i];
        if b == b'\\' && i + 1 < len {
            i += 1;
            match data[i] {
                b'n' => out.push(b'\n'),
                b'r' => out.push(b'\r'),
                b't' => out.push(b'\t'),
                b'b' => out.push(0x08),
                b'f' => out.push(0x0C),
                b'(' => out.push(b'('),
                b')' => out.push(b')'),
                b'\\' => out.push(b'\\'),
                b'\n' => {}
                b'\r' => {
                    if i + 1 < len && data[i + 1] == b'\n' {
                        i += 1;
                    }
                }
                c @ b'0'..=b'7' => {
                    let mut val = (c - b'0') as u32;
                    for _ in 0..2 {
                        if i + 1 < len && matches!(data[i + 1], b'0'..=b'7') {
                            i += 1;
                            val = val * 8 + (data[i] - b'0') as u32;
                        } else {
                            break;
                        }
                    }
                    out.push((val & 0xFF) as u8);
                }
                other => out.push(other),
            }
            i += 1;
            continue;
        }
        if b == b'(' {
            depth += 1;
            out.push(b);
        } else if b == b')' {
            depth -= 1;
            if depth > 0 {
                out.push(b);
            }
        } else {
            out.push(b);
        }
        i += 1;
    }

    (out, i)
}

fn parse_pdf_hex_string(data: &[u8], start: usize) -> (Vec<u8>, usize) {
    let mut i = start + 1;
    let len = data.len();
    let hex_start = i;
    while i < len && data[i] != b'>' {
        i += 1;
    }
    let hex_str = String::from_utf8_lossy(&data[hex_start..i]);
    let decoded = decode_hex_bytes(&hex_str).unwrap_or_default();
    let next = if i < len { i + 1 } else { i };
    (decoded, next)
}

fn decode_pdf_text_bytes(raw: &[u8], to_unicode: &HashMap<Vec<u8>, String>) -> String {
    if raw.is_empty() {
        return String::new();
    }

    // UTF-16BE BOM inside PDF string
    if let Some(rest) = raw.strip_prefix(&[0xFE, 0xFF]) {
        if let Some(s) = decode_utf16be_bytes(rest) {
            return s;
        }
    }

    // Try ToUnicode CMap lookup (2-byte codes first when length is even, then 1-byte codes)
    if !to_unicode.is_empty() {
        let mut mapped = String::new();
        let mut hits = 0usize;
        let mut idx = 0usize;
        while idx < raw.len() {
            if idx + 2 <= raw.len() {
                if let Some(s) = to_unicode.get(&raw[idx..idx + 2]) {
                    mapped.push_str(s);
                    hits += 2;
                    idx += 2;
                    continue;
                }
            }
            if let Some(s) = to_unicode.get(&raw[idx..idx + 1]) {
                mapped.push_str(s);
                hits += 1;
                idx += 1;
                continue;
            }
            idx += 1;
        }
        if hits * 2 >= raw.len() && !mapped.is_empty() {
            return mapped;
        }
    }

    // Standard UTF-8 / WinAnsi-Latin1 printable decode
    if let Ok(s) = std::str::from_utf8(raw) {
        if s.chars()
            .all(|c| !c.is_control() || matches!(c, '\n' | '\r' | '\t'))
        {
            return s.to_string();
        }
    }

    // Latin-1 / WinAnsi fallback filtering non-printable control bytes
    raw.iter()
        .filter_map(|&b| match b {
            0x09 | 0x0A | 0x0D => Some(b as char),
            0x20..=0x7E => Some(b as char),
            0xA0..=0xFF => Some(b as char),
            _ => None,
        })
        .collect()
}

fn decode_hex_bytes(hex_str: &str) -> Option<Vec<u8>> {
    let mut nibbles: Vec<u8> = Vec::with_capacity(hex_str.len());
    for b in hex_str.bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        let val = match b {
            b'0'..=b'9' => b - b'0',
            b'a'..=b'f' => b - b'a' + 10,
            b'A'..=b'F' => b - b'A' + 10,
            _ => return None,
        };
        nibbles.push(val);
    }
    if (nibbles.len() & 1) == 1 {
        nibbles.push(0);
    }
    let mut out = Vec::with_capacity(nibbles.len() / 2);
    for pair in nibbles.chunks_exact(2) {
        out.push((pair[0] << 4) | pair[1]);
    }
    Some(out)
}

fn decode_utf16be_bytes(bytes: &[u8]) -> Option<String> {
    if bytes.is_empty() {
        return None;
    }
    if bytes.len() == 1 {
        return Some((bytes[0] as char).to_string());
    }
    let units: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|pair| u16::from_be_bytes([pair[0], pair[1]]))
        .collect();
    Some(String::from_utf16_lossy(&units))
}

fn bytes_to_u32(bytes: &[u8]) -> u32 {
    bytes.iter().fold(0u32, |acc, &b| (acc << 8) | b as u32)
}

fn u32_to_bytes(val: u32, width: usize) -> Vec<u8> {
    match width {
        1 => vec![(val & 0xFF) as u8],
        2 => vec![((val >> 8) & 0xFF) as u8, (val & 0xFF) as u8],
        _ => val.to_be_bytes().to_vec(),
    }
}

#[inline]
fn is_pdf_delimiter(b: u8) -> bool {
    matches!(
        b,
        b'(' | b')' | b'<' | b'>' | b'[' | b']' | b'{' | b'}' | b'/' | b'%'
    )
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}
