use std::collections::HashMap;

use rusqlite::types::Value;
use rusqlite::{params, params_from_iter, Connection, OptionalExtension};
use uuid::Uuid;
use yachiyo_types::storage::{
    RagDeleteDocumentResult, RagDocumentInput, RagDocumentSummary, RagGetChunksRequest,
    RagIndexedChunk, RagSearchHit, RagSearchQuery, RagStoredChunk,
    RagUpdateChunkEmbeddingsRequest, RagUpdateChunkEmbeddingsResult,
};
use yachiyo_types::{YachiyoError, YachiyoResult};

use crate::db::{map_sql_err, StorageEngine};
use crate::text::{
    build_fts5_match_query, build_fts_indexed_text, character_ngrams, extract_query_terms,
    ngram_dedup_overlap, ngram_query_overlap, normalize_text, now_millis,
};
use crate::vector::{
    cosine_similarity_le_blob_precomputed, encode_f32_le, rrf_fuse, validate_embedding,
    vector_norm, TopKHeap,
};

pub const DEFAULT_CHUNK_SIZE: usize = 1_200;
pub const DEFAULT_CHUNK_OVERLAP: usize = 160;
const MIN_CHUNK_SIZE: usize = 128;
const MAX_CHUNK_SIZE: usize = 16_000;
const MAX_CHUNKS_PER_DOCUMENT: usize = 4_096;
const MAX_DOCUMENT_CHARS: usize = 5_000_000;
const MAX_RAG_SEARCH_LIMIT: usize = 100;

/// Smart recursive text & Markdown chunker with deterministic paragraph, heading,
/// CJK/Latin sentence, and line boundary awareness plus bounded overlap.
///
/// Operates strictly on Unicode scalar (`char`) indices so multi-byte CJK/emoji
/// sequences are never split.
pub fn chunk_text(text: &str, chunk_size: usize, chunk_overlap: usize) -> Vec<String> {
    let normalized = normalize_text(text);
    if normalized.is_empty() {
        return Vec::new();
    }

    let safe_target = chunk_size.clamp(MIN_CHUNK_SIZE, MAX_CHUNK_SIZE);
    let safe_overlap = chunk_overlap.min(safe_target / 3);
    let chars: Vec<char> = normalized.chars().collect();
    let total = chars.len();

    let mut chunks = Vec::new();
    let mut start = 0usize;

    while start < total && chunks.len() < MAX_CHUNKS_PER_DOCUMENT {
        let end = select_chunk_end(&chars, start, safe_target);
        let slice: String = chars[start..end].iter().collect();
        let trimmed = slice.trim();
        if !trimmed.is_empty() {
            chunks.push(trimmed.to_string());
        }
        if end >= total {
            break;
        }

        let raw_next = end.saturating_sub(safe_overlap).max(start + 1);
        start = advance_overlap_boundary(&chars, raw_next, end);
    }

    chunks
}

fn select_chunk_end(chars: &[char], start: usize, target: usize) -> usize {
    let hard_end = (start + target).min(chars.len());
    if hard_end >= chars.len() {
        return hard_end;
    }

    let min_end = start + (target * 55 / 100);
    if min_end >= hard_end {
        return hard_end;
    }

    // Priority 1: Break cleanly before a Markdown heading (`\n# `)
    if let Some(pos) = rfind_markdown_heading(chars, min_end, hard_end) {
        return pos;
    }

    // Priority 2: Paragraph break (`\n\n`)
    if let Some(pos) = rfind_double_newline(chars, min_end, hard_end) {
        return pos;
    }

    // Priority 3: CJK sentence boundary (`。`, `！`, `？`)
    if let Some(pos) = rfind_cjk_sentence(chars, min_end, hard_end) {
        return pos;
    }

    // Priority 4: Latin sentence boundary (`. `, `! `, `? `, `.\n`, etc.)
    if let Some(pos) = rfind_latin_sentence(chars, min_end, hard_end) {
        return pos;
    }

    // Priority 5: Single newline or space
    if let Some(pos) = rfind_line_or_space(chars, min_end, hard_end) {
        return pos;
    }

    hard_end
}

fn rfind_markdown_heading(chars: &[char], min_end: usize, hard_end: usize) -> Option<usize> {
    let mut i = hard_end.saturating_sub(2);
    while i >= min_end {
        if chars[i] == '\n' && i + 1 < hard_end && chars[i + 1] == '#' {
            return Some(i + 1);
        }
        if i == 0 {
            break;
        }
        i -= 1;
    }
    None
}

fn rfind_double_newline(chars: &[char], min_end: usize, hard_end: usize) -> Option<usize> {
    let mut i = hard_end.saturating_sub(2);
    while i >= min_end {
        if chars[i] == '\n' && i + 1 < hard_end && chars[i + 1] == '\n' {
            return Some(i + 2);
        }
        if i == 0 {
            break;
        }
        i -= 1;
    }
    None
}

fn rfind_cjk_sentence(chars: &[char], min_end: usize, hard_end: usize) -> Option<usize> {
    let mut i = hard_end.saturating_sub(1);
    while i >= min_end {
        if matches!(chars[i], '。' | '！' | '？') {
            return Some(i + 1);
        }
        if i == 0 {
            break;
        }
        i -= 1;
    }
    None
}

fn rfind_latin_sentence(chars: &[char], min_end: usize, hard_end: usize) -> Option<usize> {
    let mut i = hard_end.saturating_sub(2);
    while i >= min_end {
        if matches!(chars[i], '.' | '!' | '?')
            && i + 1 < hard_end
            && chars[i + 1].is_whitespace()
        {
            return Some(i + 1);
        }
        if i == 0 {
            break;
        }
        i -= 1;
    }
    None
}

fn rfind_line_or_space(chars: &[char], min_end: usize, hard_end: usize) -> Option<usize> {
    let mut i = hard_end.saturating_sub(1);
    let mut best_space = None;
    while i >= min_end {
        if chars[i] == '\n' {
            return Some(i + 1);
        }
        if best_space.is_none() && (chars[i] == ' ' || chars[i] == '\t') {
            best_space = Some(i + 1);
        }
        if i == 0 {
            break;
        }
        i -= 1;
    }
    best_space
}

fn advance_overlap_boundary(chars: &[char], raw_next: usize, end: usize) -> usize {
    let search_limit = (raw_next + ((end.saturating_sub(raw_next)) / 2).max(1)).min(end);
    for (offset, &ch) in chars[raw_next..search_limit].iter().enumerate() {
        if ch == '\n' || ch == ' ' || ch == '\t' || matches!(ch, '。' | '！' | '？') {
            let candidate = raw_next + offset + 1;
            if candidate < end {
                return candidate;
            }
        }
    }
    raw_next
}

#[derive(Debug, Clone)]
struct LoadedChunk {
    document_id: String,
    knowledge_base_id: String,
    document_title: String,
    chunk_id: String,
    chunk_index: usize,
    content: String,
    ngrams: Vec<String>,
    metadata: Option<serde_json::Value>,
}

impl StorageEngine {
    /// Chunks and indexes a knowledge base document atomically into SQLite (`rag_documents`,
    /// `rag_chunks`, `rag_chunks_fts`, plus optional little-endian float32 embeddings).
    ///
    /// Re-indexing an existing `document_id` cleanly replaces its previous chunks in one
    /// atomic transaction.
    pub fn rag_index_document(
        &self,
        input: RagDocumentInput,
    ) -> YachiyoResult<RagDocumentSummary> {
        let kb_id = input.knowledge_base_id.trim();
        if kb_id.is_empty() || kb_id.chars().count() > 256 {
            return Err(YachiyoError::InvalidArgument(
                "rag_invalid_knowledge_base_id".into(),
            ));
        }

        let title = input.title.trim();
        if title.is_empty() || title.chars().count() > 512 {
            return Err(YachiyoError::InvalidArgument("rag_invalid_title".into()));
        }

        let normalized_content = normalize_text(&input.content);
        if normalized_content.is_empty() {
            return Err(YachiyoError::InvalidArgument(
                "rag_document_content_empty".into(),
            ));
        }
        let char_count = normalized_content.chars().count();
        if char_count > MAX_DOCUMENT_CHARS {
            return Err(YachiyoError::InvalidArgument(format!(
                "rag_document_too_large: {char_count} > {MAX_DOCUMENT_CHARS}"
            )));
        }

        if let Some(ref embs) = input.embeddings {
            for emb in embs {
                validate_embedding(emb)?;
            }
        }

        let chunk_size = input.chunk_size.unwrap_or(DEFAULT_CHUNK_SIZE);
        let chunk_overlap = input.chunk_overlap.unwrap_or(DEFAULT_CHUNK_OVERLAP);
        let chunks = chunk_text(&normalized_content, chunk_size, chunk_overlap);
        if chunks.is_empty() {
            return Err(YachiyoError::InvalidArgument(
                "rag_document_produced_no_chunks".into(),
            ));
        }

        let doc_id = match input.id {
            Some(ref raw) if !raw.trim().is_empty() => raw.trim().to_string(),
            _ => Uuid::new_v4().to_string(),
        };
        let now = now_millis();
        let metadata_json = input
            .metadata
            .as_ref()
            .map(serde_json::to_string)
            .transpose()
            .map_err(|e| YachiyoError::InvalidArgument(format!("rag_invalid_metadata: {e}")))?;

        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(map_sql_err)?;

        let existing_created_at: Option<i64> = tx
            .query_row(
                "SELECT created_at FROM rag_documents WHERE id = ?1",
                params![doc_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(map_sql_err)?;
        let created_at = existing_created_at.unwrap_or(now);

        // Remove previous chunks first so FTS5 AFTER DELETE trigger clears stale tokens.
        tx.execute(
            "DELETE FROM rag_chunks WHERE document_id = ?1",
            params![doc_id],
        )
        .map_err(map_sql_err)?;

        tx.execute(
            "INSERT INTO rag_documents (
                id, knowledge_base_id, title, source_path, mime_type,
                char_count, chunk_count, metadata_json, created_at, updated_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
             ON CONFLICT(id) DO UPDATE SET
                knowledge_base_id = excluded.knowledge_base_id,
                title = excluded.title,
                source_path = excluded.source_path,
                mime_type = excluded.mime_type,
                char_count = excluded.char_count,
                chunk_count = excluded.chunk_count,
                metadata_json = excluded.metadata_json,
                updated_at = excluded.updated_at",
            params![
                doc_id,
                kb_id,
                title,
                input.source_path,
                input.mime_type,
                char_count as i64,
                chunks.len() as i64,
                metadata_json,
                created_at,
                now,
            ],
        )
        .map_err(map_sql_err)?;

        let include_chunks = input.include_chunks.unwrap_or(true);
        let mut indexed_chunks = if include_chunks {
            Vec::with_capacity(chunks.len())
        } else {
            Vec::new()
        };

        {
            let mut insert_chunk = tx
                .prepare_cached(
                    "INSERT INTO rag_chunks (
                        id, document_id, knowledge_base_id, chunk_index, content,
                        fts_tokens, ngrams_json, embedding, embedding_dim, char_count, created_at
                     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                )
                .map_err(map_sql_err)?;

            for (idx, chunk_content) in chunks.iter().enumerate() {
                let chunk_id = format!("{doc_id}#c{idx}");
                let chunk_char_count = chunk_content.chars().count();
                let fts_tokens = build_fts_indexed_text(chunk_content);
                let ngrams = character_ngrams(chunk_content, 256);
                let ngrams_json = serde_json::to_string(&ngrams).unwrap_or_else(|_| "[]".into());
                let (emb_blob, emb_dim) = input
                    .embeddings
                    .as_ref()
                    .and_then(|all| all.get(idx))
                    .map(|emb| (Some(encode_f32_le(emb)), Some(emb.len() as i64)))
                    .unwrap_or((None, None));

                insert_chunk
                    .execute(params![
                        chunk_id,
                        doc_id,
                        kb_id,
                        idx as i64,
                        chunk_content,
                        fts_tokens,
                        ngrams_json,
                        emb_blob,
                        emb_dim,
                        chunk_char_count as i64,
                        now,
                    ])
                    .map_err(map_sql_err)?;

                if include_chunks {
                    indexed_chunks.push(RagIndexedChunk {
                        chunk_id,
                        chunk_index: idx,
                        content: chunk_content.clone(),
                        char_count: chunk_char_count,
                    });
                }
            }
        }

        tx.commit().map_err(map_sql_err)?;
        drop(conn);
        self.invalidate_stats_cache();

        Ok(RagDocumentSummary {
            id: doc_id,
            knowledge_base_id: kb_id.to_string(),
            title: title.to_string(),
            chunk_count: chunks.len(),
            char_count,
            created_at,
            updated_at: now,
            chunks: indexed_chunks,
        })
    }

    /// Writes dense embeddings back onto exact Rust-produced chunk IDs for a document so
    /// JS embedding calculation and Rust chunking stay 100% aligned with zero index drift.
    pub fn rag_update_chunk_embeddings(
        &self,
        req: RagUpdateChunkEmbeddingsRequest,
    ) -> YachiyoResult<RagUpdateChunkEmbeddingsResult> {
        let doc_id = req.document_id.trim();
        if doc_id.is_empty() {
            return Err(YachiyoError::InvalidArgument(
                "rag_document_id_is_empty".into(),
            ));
        }
        for entry in &req.embeddings {
            if entry.chunk_id.trim().is_empty() {
                return Err(YachiyoError::InvalidArgument(
                    "rag_chunk_id_is_empty".into(),
                ));
            }
            validate_embedding(&entry.embedding)?;
        }

        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(map_sql_err)?;
        let mut updated = 0usize;
        {
            let mut stmt = tx
                .prepare_cached(
                    "UPDATE rag_chunks
                     SET embedding = ?1, embedding_dim = ?2
                     WHERE id = ?3 AND document_id = ?4",
                )
                .map_err(map_sql_err)?;

            for entry in &req.embeddings {
                let blob = encode_f32_le(&entry.embedding);
                let dim = entry.embedding.len() as i64;
                let affected = stmt
                    .execute(params![blob, dim, entry.chunk_id.trim(), doc_id])
                    .map_err(map_sql_err)?;
                updated += affected;
            }
        }
        tx.commit().map_err(map_sql_err)?;

        Ok(RagUpdateChunkEmbeddingsResult {
            document_id: doc_id.to_string(),
            updated,
        })
    }

    /// Reads stored RAG chunks directly by `(document_id, chunk_index)` without touching JS shards.
    pub fn rag_get_chunks(&self, req: RagGetChunksRequest) -> YachiyoResult<Vec<RagStoredChunk>> {
        if req.selectors.is_empty() {
            return Ok(Vec::new());
        }
        let kb_filter = req
            .knowledge_base_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        self.with_read_conn(|conn| {
            let mut results = Vec::with_capacity(req.selectors.len());
            let mut stmt = if kb_filter.is_some() {
                conn.prepare(
                    "SELECT c.document_id, d.title, c.id, c.chunk_index, c.content
                     FROM rag_chunks c
                     JOIN rag_documents d ON d.id = c.document_id
                     WHERE c.document_id = ?1 AND c.chunk_index = ?2 AND c.knowledge_base_id = ?3",
                )
                .map_err(map_sql_err)?
            } else {
                conn.prepare(
                    "SELECT c.document_id, d.title, c.id, c.chunk_index, c.content
                     FROM rag_chunks c
                     JOIN rag_documents d ON d.id = c.document_id
                     WHERE c.document_id = ?1 AND c.chunk_index = ?2",
                )
                .map_err(map_sql_err)?
            };

            for sel in &req.selectors {
                let doc_id = sel.document_id.trim();
                if doc_id.is_empty() {
                    continue;
                }
                let row_opt = if let Some(kb) = kb_filter {
                    stmt.query_row(params![doc_id, sel.chunk_index as i64, kb], |row| {
                        Ok(RagStoredChunk {
                            document_id: row.get(0)?,
                            document_title: row.get(1)?,
                            chunk_id: row.get(2)?,
                            chunk_index: row.get::<_, i64>(3)?.max(0) as usize,
                            content: row.get(4)?,
                        })
                    })
                    .optional()
                    .map_err(map_sql_err)?
                } else {
                    stmt.query_row(params![doc_id, sel.chunk_index as i64], |row| {
                        Ok(RagStoredChunk {
                            document_id: row.get(0)?,
                            document_title: row.get(1)?,
                            chunk_id: row.get(2)?,
                            chunk_index: row.get::<_, i64>(3)?.max(0) as usize,
                            content: row.get(4)?,
                        })
                    })
                    .optional()
                    .map_err(map_sql_err)?
                };
                if let Some(chunk) = row_opt {
                    results.push(chunk);
                }
            }
            Ok(results)
        })
    }

    /// Hybrid FTS5 BM25 + character n-gram + optional zero-copy dense vector cosine RRF search
    /// over SQLite-backed RAG chunks using the WAL read-only connection pool.
    pub fn rag_search(&self, query: RagSearchQuery) -> YachiyoResult<Vec<RagSearchHit>> {
        if query.limit == 0 {
            return Ok(Vec::new());
        }
        let limit = query.limit.min(MAX_RAG_SEARCH_LIMIT);

        if let Some(ref emb) = query.embedding {
            validate_embedding(emb)?;
        }

        let trimmed_query = normalize_text(&query.query);
        if trimmed_query.is_empty() && query.embedding.is_none() {
            return Ok(Vec::new());
        }

        let kb_filter = query
            .knowledge_base_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let query_terms = extract_query_terms(&trimmed_query, 64);
        let query_grams = character_ngrams(&trimmed_query, 64);
        let lowered_query = trimmed_query.to_lowercase();
        let candidate_limit = (limit * 10).clamp(64, 512) as i64;

        self.with_read_conn(|conn| {
            // 1. Lexical FTS5 BM25 + character n-gram + phrase bonus retrieval
            let mut lexical_ranked: Vec<(String, f64)> = Vec::new();
            let mut chunk_cache: HashMap<String, LoadedChunk> = HashMap::new();

            if let Some(fts_match) = build_fts5_match_query(&query_terms) {
                let mut sql = String::from(
                    "SELECT c.id, c.document_id, c.knowledge_base_id, d.title, c.chunk_index,
                            c.content, c.ngrams_json, d.metadata_json,
                            bm25(rag_chunks_fts) AS bm25_rank
                     FROM rag_chunks_fts
                     JOIN rag_chunks c ON c.rowid = rag_chunks_fts.rowid
                     JOIN rag_documents d ON d.id = c.document_id
                     WHERE rag_chunks_fts MATCH ?",
                );
                let mut params: Vec<Value> = vec![Value::Text(fts_match)];
                if let Some(kb) = kb_filter {
                    sql.push_str(" AND c.knowledge_base_id = ?");
                    params.push(Value::Text(kb.to_string()));
                }
                sql.push_str(" ORDER BY bm25_rank ASC, c.chunk_index ASC LIMIT ?");
                params.push(Value::Integer(candidate_limit));

                let mut stmt = conn.prepare(&sql).map_err(map_sql_err)?;
                let rows = stmt
                    .query_map(params_from_iter(params.iter()), |row| {
                        let chunk_id: String = row.get(0)?;
                        let document_id: String = row.get(1)?;
                        let knowledge_base_id: String = row.get(2)?;
                        let document_title: String = row.get(3)?;
                        let chunk_index: i64 = row.get(4)?;
                        let content: String = row.get(5)?;
                        let ngrams_json: String = row.get(6)?;
                        let metadata_json: Option<String> = row.get(7)?;
                        let bm25_raw: f64 = row.get(8)?;
                        Ok((
                            LoadedChunk {
                                chunk_id,
                                document_id,
                                knowledge_base_id,
                                document_title,
                                chunk_index: chunk_index.max(0) as usize,
                                content,
                                ngrams: serde_json::from_str(&ngrams_json).unwrap_or_default(),
                                metadata: metadata_json
                                    .as_deref()
                                    .and_then(|s| serde_json::from_str(s).ok()),
                            },
                            bm25_raw,
                        ))
                    })
                    .map_err(map_sql_err)?;

                for row_res in rows {
                    let (chunk, bm25_raw) = row_res.map_err(map_sql_err)?;
                    let bm25_pos = (-bm25_raw).max(0.0);
                    let bm25_norm = bm25_pos / (bm25_pos + 2.0);
                    let ngram_sim = ngram_query_overlap(&query_grams, &chunk.ngrams);
                    let phrase_bonus = if lowered_query.chars().count() >= 2
                        && chunk.content.to_lowercase().contains(&lowered_query)
                    {
                        0.08
                    } else {
                        0.0
                    };
                    let lexical_score = (bm25_norm * 0.65 + ngram_sim * 0.35 + phrase_bonus)
                        .clamp(0.0, 1.0);
                    if lexical_score > 0.0 {
                        let id = chunk.chunk_id.clone();
                        lexical_ranked.push((id.clone(), lexical_score));
                        chunk_cache.insert(id, chunk);
                    }
                }

                lexical_ranked.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
            }

            // 2. Optional dense vector cosine similarity scan (true zero-copy BLOB + Top-K min-heap)
            let mut vector_ranked: Vec<(String, f64)> = Vec::new();
            let has_query_vector = query.embedding.is_some();

            if let Some(ref query_emb) = query.embedding {
                let query_norm = vector_norm(query_emb);
                if query_norm > 0.0 {
                    let mut sql = String::from(
                        "SELECT c.id, c.embedding
                         FROM rag_chunks c
                         WHERE c.embedding IS NOT NULL AND c.embedding_dim = ?",
                    );
                    let mut params: Vec<Value> = vec![Value::Integer(query_emb.len() as i64)];
                    if let Some(kb) = kb_filter {
                        sql.push_str(" AND c.knowledge_base_id = ?");
                        params.push(Value::Text(kb.to_string()));
                    }

                    let mut top_k = TopKHeap::new(candidate_limit as usize);
                    let mut stmt = conn.prepare(&sql).map_err(map_sql_err)?;
                    let mut rows = stmt
                        .query(params_from_iter(params.iter()))
                        .map_err(map_sql_err)?;

                    while let Some(row) = rows.next().map_err(map_sql_err)? {
                        // Borrow BLOB directly from SQLite without heap-allocating Vec<u8>.
                        let blob = row
                            .get_ref(1)
                            .map_err(map_sql_err)?
                            .as_blob()
                            .map_err(|e| YachiyoError::Storage(format!("sqlite_blob_error: {e}")))?;
                        let sim = cosine_similarity_le_blob_precomputed(query_emb, query_norm, blob);
                        if !top_k.might_enter(sim) {
                            continue;
                        }
                        let id: String = row.get(0).map_err(map_sql_err)?;
                        top_k.push(id, sim);
                    }
                    vector_ranked = top_k.into_sorted_desc();
                }
            }

            // 3. Hybrid Reciprocal Rank Fusion
            let fused = rrf_fuse(&lexical_ranked, &vector_ranked, has_query_vector, 0.60, 0.40);
            let min_score = query.min_score.filter(|v| v.is_finite()).unwrap_or(0.0);

            // 4. Hydrate, apply min_score, and suppress near-duplicate chunks
            let mut hits: Vec<RagSearchHit> = Vec::with_capacity(limit);
            let mut selected_norms: Vec<String> = Vec::with_capacity(limit);
            let mut selected_ngrams: Vec<Vec<String>> = Vec::with_capacity(limit);

            for cand in fused {
                if cand.fused_score < min_score {
                    continue;
                }
                let chunk = match chunk_cache.remove(&cand.id) {
                    Some(c) => c,
                    None => match fetch_chunk_by_id(conn, &cand.id)? {
                        Some(c) => c,
                        None => continue,
                    },
                };

                let norm_text = normalize_text(&chunk.content);
                let is_duplicate = selected_norms
                    .iter()
                    .zip(selected_ngrams.iter())
                    .any(|(existing_text, existing_grams)| {
                        existing_text == &norm_text
                            || ngram_dedup_overlap(existing_grams, &chunk.ngrams) >= 0.92
                    });
                if is_duplicate {
                    continue;
                }

                selected_norms.push(norm_text);
                selected_ngrams.push(chunk.ngrams);
                hits.push(RagSearchHit {
                    document_id: chunk.document_id,
                    knowledge_base_id: chunk.knowledge_base_id,
                    document_title: chunk.document_title,
                    chunk_id: chunk.chunk_id,
                    chunk_index: chunk.chunk_index,
                    content: chunk.content,
                    score: cand.fused_score,
                    lexical_score: cand.lexical_score,
                    vector_score: cand.vector_score,
                    metadata: chunk.metadata,
                });
                if hits.len() >= limit {
                    break;
                }
            }

            Ok(hits)
        })
    }

    /// Cleanly deletes a RAG document, all its chunks, and all corresponding FTS5 index rows
    /// inside a single atomic transaction.
    pub fn rag_delete_document(&self, document_id: &str) -> YachiyoResult<RagDeleteDocumentResult> {
        let trimmed = document_id.trim();
        if trimmed.is_empty() {
            return Err(YachiyoError::InvalidArgument(
                "rag_document_id_is_empty".into(),
            ));
        }

        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(map_sql_err)?;

        let deleted_chunks = tx
            .execute(
                "DELETE FROM rag_chunks WHERE document_id = ?1",
                params![trimmed],
            )
            .map_err(map_sql_err)?;
        let deleted_docs = tx
            .execute("DELETE FROM rag_documents WHERE id = ?1", params![trimmed])
            .map_err(map_sql_err)?;

        tx.commit().map_err(map_sql_err)?;
        drop(conn);
        if deleted_docs > 0 || deleted_chunks > 0 {
            self.invalidate_stats_cache();
        }

        Ok(RagDeleteDocumentResult {
            deleted: deleted_docs > 0,
            document_id: trimmed.to_string(),
            deleted_chunks,
        })
    }
}

fn fetch_chunk_by_id(conn: &Connection, chunk_id: &str) -> YachiyoResult<Option<LoadedChunk>> {
    conn.query_row(
        "SELECT c.id, c.document_id, c.knowledge_base_id, d.title, c.chunk_index,
                c.content, c.ngrams_json, d.metadata_json
         FROM rag_chunks c
         JOIN rag_documents d ON d.id = c.document_id
         WHERE c.id = ?1",
        params![chunk_id],
        |row| {
            let chunk_id: String = row.get(0)?;
            let document_id: String = row.get(1)?;
            let knowledge_base_id: String = row.get(2)?;
            let document_title: String = row.get(3)?;
            let chunk_index: i64 = row.get(4)?;
            let content: String = row.get(5)?;
            let ngrams_json: String = row.get(6)?;
            let metadata_json: Option<String> = row.get(7)?;
            Ok(LoadedChunk {
                chunk_id,
                document_id,
                knowledge_base_id,
                document_title,
                chunk_index: chunk_index.max(0) as usize,
                content,
                ngrams: serde_json::from_str(&ngrams_json).unwrap_or_default(),
                metadata: metadata_json
                    .as_deref()
                    .and_then(|s| serde_json::from_str(s).ok()),
            })
        },
    )
    .optional()
    .map_err(map_sql_err)
}
