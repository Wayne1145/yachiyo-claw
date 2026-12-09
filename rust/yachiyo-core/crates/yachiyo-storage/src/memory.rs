use std::collections::{HashMap, HashSet};

use rusqlite::types::Value;
use rusqlite::{params, params_from_iter, Connection, OptionalExtension, Row};
use uuid::Uuid;
use yachiyo_types::storage::{
    MemoryClearResult, MemoryDeleteResult, MemoryGetResult, MemoryKind, MemoryListRequest,
    MemoryMigrateRequest, MemoryMigrateResult, MemoryRecord, MemorySearchHit, MemorySearchQuery,
    MemorySensitivity, MemoryUpsertRequest,
};
use yachiyo_types::{YachiyoError, YachiyoResult};

use crate::db::{
    decrypt_optional_field, decrypt_stored_field, map_sql_err, MemoryCipher, StorageEngine,
    MEMORY_ENC_PREFIX, STORAGE_META_PLAINTEXT_MIGRATED,
};
use crate::text::{
    build_fts5_match_query, build_fts_indexed_text, contains_secret, extract_query_terms,
    find_matched_terms, normalize_for_dedup, normalize_tags, normalize_text, now_millis,
};
use crate::vector::{
    cosine_similarity_le_blob_precomputed, decode_f32_le, encode_f32_le, rrf_fuse,
    validate_embedding, vector_norm, TopKHeap,
};

const MAX_MEMORY_CONTENT_CHARS: usize = 8_000;
const MAX_MEMORY_ID_CHARS: usize = 128;
const MAX_SEARCH_LIMIT: usize = 100;
const MAX_LIST_LIMIT: usize = 5_000;

struct RawMemoryRow {
    id: String,
    schema_version: u32,
    kind: MemoryKind,
    content: String,
    source_session_id: Option<String>,
    source_message_id: Option<String>,
    confidence: f64,
    sensitivity: MemorySensitivity,
    tags_json: String,
    created_at: i64,
    updated_at: i64,
    expires_at: Option<i64>,
    user_edited: bool,
    embedding: Option<Vec<f32>>,
    category: Option<String>,
    importance: Option<f64>,
}

impl RawMemoryRow {
    fn from_row(row: &Row<'_>, offset: usize) -> rusqlite::Result<Self> {
        let kind_str: String = row.get(offset + 2)?;
        let sensitivity_str: String = row.get(offset + 7)?;
        let user_edited_int: i64 = row.get(offset + 12)?;
        let emb_blob: Option<Vec<u8>> = row.get(offset + 13)?;

        Ok(Self {
            id: row.get(offset)?,
            schema_version: row.get::<_, i64>(offset + 1)?.max(1) as u32,
            kind: MemoryKind::parse(&kind_str).unwrap_or(MemoryKind::Fact),
            content: row.get(offset + 3)?,
            source_session_id: row.get(offset + 4)?,
            source_message_id: row.get(offset + 5)?,
            confidence: row.get(offset + 6)?,
            sensitivity: MemorySensitivity::parse(&sensitivity_str)
                .unwrap_or(MemorySensitivity::Private),
            tags_json: row.get(offset + 8)?,
            created_at: row.get(offset + 9)?,
            updated_at: row.get(offset + 10)?,
            expires_at: row.get(offset + 11)?,
            user_edited: user_edited_int != 0,
            embedding: emb_blob.as_deref().and_then(decode_f32_le),
            category: row.get(offset + 14)?,
            importance: row.get(offset + 15)?,
        })
    }

    fn decrypt(self, cipher: Option<&MemoryCipher>) -> YachiyoResult<MemoryRecord> {
        let content = decrypt_stored_field(cipher, &self.id, "content", &self.content)?;
        let tags_raw = decrypt_stored_field(cipher, &self.id, "tags", &self.tags_json)?;
        let tags: Vec<String> = serde_json::from_str(&tags_raw).unwrap_or_default();
        let source_session_id =
            decrypt_optional_field(cipher, &self.id, "source_session_id", self.source_session_id)?;
        let source_message_id =
            decrypt_optional_field(cipher, &self.id, "source_message_id", self.source_message_id)?;
        let category = decrypt_optional_field(cipher, &self.id, "category", self.category)?;

        Ok(MemoryRecord {
            schema_version: self.schema_version,
            id: self.id,
            kind: self.kind,
            content,
            source_session_id,
            source_message_id,
            confidence: self.confidence,
            sensitivity: self.sensitivity,
            tags,
            created_at: self.created_at,
            updated_at: self.updated_at,
            expires_at: self.expires_at,
            user_edited: self.user_edited,
            embedding: self.embedding,
            category,
            importance: self.importance,
        })
    }
}

/// Atomically encrypts any legacy plaintext rows in `memories` using `cipher` and rebuilds
/// `memories_fts` so zero plaintext tokens remain on disk after keystore attachment.
pub(crate) fn encrypt_legacy_plaintext_rows(
    conn: &mut Connection,
    cipher: &MemoryCipher,
) -> YachiyoResult<usize> {
    // Fast O(1) cold-start short-circuit when plaintext migration has already completed.
    let migrated_flag: Option<String> = conn
        .query_row(
            "SELECT value FROM storage_meta WHERE key = ?1",
            params![STORAGE_META_PLAINTEXT_MIGRATED],
            |row| row.get(0),
        )
        .optional()
        .map_err(map_sql_err)?;
    if migrated_flag.as_deref() == Some("1") {
        return Ok(0);
    }

    let prefix_like = format!("{MEMORY_ENC_PREFIX}%");
    let has_plaintext: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM memories WHERE content NOT LIKE ?1)",
            params![prefix_like],
            |row| row.get::<_, i64>(0),
        )
        .map_err(map_sql_err)?
        != 0;
    if !has_plaintext {
        let _ = conn.execute(
            "INSERT INTO storage_meta (key, value, updated_at)
             VALUES (?1, '1', ?2)
             ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = excluded.updated_at",
            params![STORAGE_META_PLAINTEXT_MIGRATED, now_millis()],
        );
        return Ok(0);
    }

    let tx = conn.transaction().map_err(map_sql_err)?;
    let rows_to_upgrade: Vec<MemoryRecord> = {
        let mut stmt = tx
            .prepare(
                "SELECT id, schema_version, kind, content, source_session_id,
                        source_message_id, confidence, sensitivity, tags_json,
                        created_at, updated_at, expires_at, user_edited,
                        embedding, category, importance
                 FROM memories
                 WHERE content NOT LIKE ?1",
            )
            .map_err(map_sql_err)?;
        let mapped = stmt
            .query_map(params![prefix_like], |row| RawMemoryRow::from_row(row, 0))
            .map_err(map_sql_err)?;
        let mut out = Vec::new();
        for row_res in mapped {
            let raw = row_res.map_err(map_sql_err)?;
            out.push(raw.decrypt(Some(cipher))?);
        }
        out
    };

    let upgraded = rows_to_upgrade.len();
    for rec in &rows_to_upgrade {
        let content_norm = normalize_for_dedup(&rec.content);
        upsert_memory_row(&tx, rec, &content_norm, Some(cipher))?;
    }

    // Purge any stale plaintext token segments from FTS5.
    tx.execute(
        "INSERT INTO memories_fts(memories_fts) VALUES('rebuild')",
        [],
    )
    .map_err(map_sql_err)?;

    tx.execute(
        "INSERT INTO storage_meta (key, value, updated_at)
         VALUES (?1, '1', ?2)
         ON CONFLICT(key) DO UPDATE SET value = '1', updated_at = excluded.updated_at",
        params![STORAGE_META_PLAINTEXT_MIGRATED, now_millis()],
    )
    .map_err(map_sql_err)?;

    tx.commit().map_err(map_sql_err)?;
    Ok(upgraded)
}

/// Populates `category_blind` for any pre-v3 encrypted rows where `category IS NOT NULL`
/// and `category_blind IS NULL`, enabling indexed SQL category filtering without full-table decrypt.
pub(crate) fn backfill_missing_category_blind(
    conn: &mut Connection,
    cipher: &MemoryCipher,
) -> YachiyoResult<usize> {
    let needs_backfill: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM memories WHERE category IS NOT NULL AND category_blind IS NULL)",
            [],
            |row| row.get::<_, i64>(0),
        )
        .map_err(map_sql_err)?
        != 0;
    if !needs_backfill {
        return Ok(0);
    }

    let tx = conn.transaction().map_err(map_sql_err)?;
    let (updates, blank_category_ids): (Vec<(String, String)>, Vec<String>) = {
        let mut stmt = tx
            .prepare("SELECT id, category FROM memories WHERE category IS NOT NULL AND category_blind IS NULL")
            .map_err(map_sql_err)?;
        let mapped = stmt
            .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
            .map_err(map_sql_err)?;
        let mut out = Vec::new();
        let mut blanks = Vec::new();
        for row_res in mapped {
            let (id, raw_cat) = row_res.map_err(map_sql_err)?;
            let plain_cat = decrypt_stored_field(Some(cipher), &id, "category", &raw_cat)?;
            let trimmed = plain_cat.trim();
            if !trimmed.is_empty() {
                out.push((id, cipher.blind_index_category(trimmed)));
            } else {
                // Clear whitespace-only legacy categories so subsequent cold starts do not
                // repeatedly re-decrypt and re-scan them.
                blanks.push(id);
            }
        }
        (out, blanks)
    };

    let updated = updates.len() + blank_category_ids.len();
    if !updates.is_empty() {
        let mut stmt = tx
            .prepare_cached("UPDATE memories SET category_blind = ?1 WHERE id = ?2")
            .map_err(map_sql_err)?;
        for (id, blind) in updates {
            stmt.execute(params![blind, id]).map_err(map_sql_err)?;
        }
    }
    if !blank_category_ids.is_empty() {
        let mut clear_stmt = tx
            .prepare_cached("UPDATE memories SET category = NULL, category_blind = NULL WHERE id = ?1")
            .map_err(map_sql_err)?;
        for id in blank_category_ids {
            clear_stmt.execute(params![id]).map_err(map_sql_err)?;
        }
    }
    tx.commit().map_err(map_sql_err)?;
    Ok(updated)
}

impl StorageEngine {
    /// Fetches a single memory record by primary key ID in O(1) time via the WAL read pool.
    pub fn memory_get(&self, id: &str) -> YachiyoResult<MemoryGetResult> {
        let trimmed = id.trim();
        if trimmed.is_empty() {
            return Err(YachiyoError::InvalidArgument("memory_id_is_empty".into()));
        }
        let cipher = self.resolve_cipher_with_lazy_retry();
        if self.is_encryption_required() && cipher.is_none() {
            return Err(YachiyoError::Storage(
                "memory_encrypted_keystore_required".into(),
            ));
        }
        let item = self.with_read_conn(|conn| fetch_memory_by_id(conn, trimmed, cipher.as_deref()))?;
        Ok(MemoryGetResult {
            found: item.is_some(),
            item,
        })
    }

    /// Atomically deletes ALL stored long-term memory records (and FTS5 index rows) in one transaction.
    pub fn memory_clear(&self) -> YachiyoResult<MemoryClearResult> {
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(map_sql_err)?;
        let cleared = tx
            .execute("DELETE FROM memories", [])
            .map_err(map_sql_err)?;
        tx.commit().map_err(map_sql_err)?;
        drop(conn);
        self.invalidate_stats_cache();
        Ok(MemoryClearResult { cleared })
    }

    /// Inserts or updates a long-term memory record with secret filtering,
    /// case-insensitive content deduplication, FTS5 CJK+Unicode indexing, optional
    /// float32 dense embedding storage, and transparent Keystore-backed at-rest encryption.
    pub fn memory_upsert(&self, req: MemoryUpsertRequest) -> YachiyoResult<MemoryRecord> {
        let content = normalize_text(&req.content);
        if content.is_empty() {
            return Err(YachiyoError::InvalidArgument(
                "memory_content_empty".into(),
            ));
        }
        if content.chars().count() > MAX_MEMORY_CONTENT_CHARS {
            return Err(YachiyoError::InvalidArgument(format!(
                "memory_content_too_large: max {MAX_MEMORY_CONTENT_CHARS} chars"
            )));
        }
        if contains_secret(&content) {
            return Err(YachiyoError::PolicyDenied(
                "memory_content_rejected: contains secret or credential pattern".into(),
            ));
        }

        if let Some(ref emb) = req.embedding {
            validate_embedding(emb)?;
        }

        let explicit_id = match req.id {
            Some(ref raw) => {
                let trimmed = raw.trim();
                if trimmed.is_empty() || trimmed.chars().count() > MAX_MEMORY_ID_CHARS {
                    return Err(YachiyoError::InvalidArgument("memory_invalid_id".into()));
                }
                Some(trimmed.to_string())
            }
            None => None,
        };

        let now = req.now.unwrap_or_else(now_millis);
        let content_norm = normalize_for_dedup(&content);
        let tags = normalize_tags(&req.tags);
        let category = normalize_optional_str(req.category.as_deref(), 64);
        let source_session_id = normalize_optional_str(req.source_session_id.as_deref(), 256);
        let source_message_id = normalize_optional_str(req.source_message_id.as_deref(), 256);
        let importance = req
            .importance
            .filter(|v| v.is_finite())
            .map(|v| v.clamp(0.0, 1.0));

        let cipher = self.resolve_cipher_with_lazy_retry();
        if self.is_encryption_required() && cipher.is_none() {
            return Err(YachiyoError::Storage(
                "memory_encrypted_keystore_required".into(),
            ));
        }
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(map_sql_err)?;

        // Case 1: Explicit ID provided -> update existing or insert under that ID
        if let Some(id) = explicit_id {
            let existing = fetch_memory_by_id(&tx, &id, cipher.as_deref())?;
            let record = if let Some(prev) = existing {
                let content_changed = prev.content != content;
                let merged_embedding = match req.embedding {
                    Some(emb) => Some(emb),
                    None if !content_changed => prev.embedding,
                    None => None,
                };
                MemoryRecord {
                    schema_version: 1,
                    id,
                    kind: req.kind,
                    content,
                    source_session_id: source_session_id.or(prev.source_session_id),
                    source_message_id: source_message_id.or(prev.source_message_id),
                    confidence: req
                        .confidence
                        .filter(|v| v.is_finite())
                        .map(|v| v.clamp(0.0, 1.0))
                        .unwrap_or(prev.confidence),
                    sensitivity: req.sensitivity.unwrap_or(prev.sensitivity),
                    tags,
                    created_at: req.created_at.unwrap_or(prev.created_at),
                    updated_at: req.updated_at.unwrap_or(now),
                    expires_at: req.expires_at.or(prev.expires_at),
                    user_edited: req.user_edited.unwrap_or(true),
                    embedding: merged_embedding,
                    category: category.or(prev.category),
                    importance: importance.or(prev.importance),
                }
            } else {
                MemoryRecord {
                    schema_version: 1,
                    id,
                    kind: req.kind,
                    content,
                    source_session_id,
                    source_message_id,
                    confidence: req
                        .confidence
                        .filter(|v| v.is_finite())
                        .map(|v| v.clamp(0.0, 1.0))
                        .unwrap_or(0.8),
                    sensitivity: req.sensitivity.unwrap_or(MemorySensitivity::Private),
                    tags,
                    created_at: req.created_at.unwrap_or(now),
                    updated_at: req.updated_at.unwrap_or(now),
                    expires_at: req.expires_at,
                    user_edited: req.user_edited.unwrap_or(false),
                    embedding: req.embedding,
                    category,
                    importance,
                }
            };

            upsert_memory_row(&tx, &record, &content_norm, cipher.as_deref())?;
            tx.commit().map_err(map_sql_err)?;
            drop(conn);
            self.invalidate_stats_cache();
            return Ok(record);
        }

        // Case 2: No explicit ID -> check for an active case-insensitive duplicate
        if let Some(mut dup) = fetch_active_duplicate(&tx, &content_norm, now, cipher.as_deref())? {
            let mut changed = false;

            if !tags.is_empty() {
                let mut combined = dup.tags.clone();
                combined.extend(tags);
                let normalized = normalize_tags(&combined);
                if normalized != dup.tags {
                    dup.tags = normalized;
                    changed = true;
                }
            }
            if dup.embedding.is_none() && req.embedding.is_some() {
                dup.embedding = req.embedding;
                changed = true;
            }
            if dup.category.is_none() && category.is_some() {
                dup.category = category;
                changed = true;
            }
            if dup.importance.is_none() && importance.is_some() {
                dup.importance = importance;
                changed = true;
            }

            if changed {
                dup.updated_at = req.updated_at.unwrap_or(now);
                upsert_memory_row(&tx, &dup, &content_norm, cipher.as_deref())?;
                tx.commit().map_err(map_sql_err)?;
                drop(conn);
                self.invalidate_stats_cache();
            }
            return Ok(dup);
        }

        // Case 3: Insert new memory record
        let record = MemoryRecord {
            schema_version: 1,
            id: Uuid::new_v4().to_string(),
            kind: req.kind,
            content,
            source_session_id,
            source_message_id,
            confidence: req
                .confidence
                .filter(|v| v.is_finite())
                .map(|v| v.clamp(0.0, 1.0))
                .unwrap_or(0.7),
            sensitivity: req.sensitivity.unwrap_or(MemorySensitivity::Private),
            tags,
            created_at: req.created_at.unwrap_or(now),
            updated_at: req.updated_at.unwrap_or(now),
            expires_at: req.expires_at,
            user_edited: req.user_edited.unwrap_or(false),
            embedding: req.embedding,
            category,
            importance,
        };

        upsert_memory_row(&tx, &record, &content_norm, cipher.as_deref())?;
        tx.commit().map_err(map_sql_err)?;
        drop(conn);
        self.invalidate_stats_cache();
        Ok(record)
    }

    /// Hybrid FTS5 BM25 (CJK bigram + Unicode, blind-indexed when encrypted) + zero-copy dense
    /// vector cosine Reciprocal Rank Fusion search over the WAL read-only connection pool.
    pub fn memory_search(&self, query: MemorySearchQuery) -> YachiyoResult<Vec<MemorySearchHit>> {
        if query.limit == 0 {
            return Ok(Vec::new());
        }
        let limit = query.limit.min(MAX_SEARCH_LIMIT);

        if let Some(ref emb) = query.embedding {
            validate_embedding(emb)?;
        }

        let trimmed_query = normalize_text(&query.query);
        if trimmed_query.is_empty() && query.embedding.is_none() {
            return Ok(Vec::new());
        }

        let now = query.now.unwrap_or_else(now_millis);
        let query_terms = extract_query_terms(&trimmed_query, 64);
        let required_tags = normalize_filter_tags(query.tags.as_deref());
        let required_category = normalize_filter_category(query.category.as_deref());
        let lowered_query = trimmed_query.to_lowercase();
        let candidate_limit = (limit * 10).clamp(64, 512) as i64;

        let cipher = self.resolve_cipher_with_lazy_retry();
        if self.is_encryption_required() && cipher.is_none() {
            return Err(YachiyoError::Storage(
                "memory_encrypted_keystore_required".into(),
            ));
        }

        // When encryption is active, query blind-indexed tokens using the O(1) cached migration
        // flag (never performing a full-table `NOT LIKE` scan on every search).
        let fts_query_terms: Vec<String> = if let Some(ref active_cipher) = cipher {
            let mut terms: Vec<String> = query_terms
                .iter()
                .map(|t| active_cipher.blind_index_token(t))
                .collect();
            if self.has_legacy_plaintext_memories() {
                terms.extend(query_terms.iter().cloned());
            }
            terms
        } else {
            query_terms.clone()
        };

        let category_sql_filter = build_category_sql_filter(
            required_category.as_deref(),
            cipher.as_deref(),
            self.has_legacy_plaintext_memories(),
        );

        self.with_read_conn(|conn| {
            // 1. Lexical retrieval via SQLite FTS5 BM25
            let mut lexical_ranked: Vec<(String, f64)> = Vec::new();
            let mut record_cache: HashMap<String, MemoryRecord> = HashMap::new();
            let mut matched_terms_map: HashMap<String, Vec<String>> = HashMap::new();

            if let Some(fts_match) = build_fts5_match_query(&fts_query_terms) {
                let mut sql = String::from(
                    "SELECT m.id, m.schema_version, m.kind, m.content, m.source_session_id,
                            m.source_message_id, m.confidence, m.sensitivity, m.tags_json,
                            m.created_at, m.updated_at, m.expires_at, m.user_edited,
                            m.embedding, m.category, m.importance,
                            bm25(memories_fts, 1.0, 0.4) AS bm25_rank
                     FROM memories_fts
                     JOIN memories m ON m.rowid = memories_fts.rowid
                     WHERE memories_fts MATCH ?",
                );
                let mut params: Vec<Value> = vec![Value::Text(fts_match)];
                append_memory_filters(
                    &mut sql,
                    &mut params,
                    "m",
                    query.include_sensitive,
                    now,
                    query.kinds.as_deref(),
                    &category_sql_filter,
                    query.min_confidence,
                    query.min_importance,
                );
                sql.push_str(" ORDER BY bm25_rank ASC, m.updated_at DESC LIMIT ?");
                params.push(Value::Integer(candidate_limit));

                let mut stmt = conn.prepare(&sql).map_err(map_sql_err)?;
                let rows = stmt
                    .query_map(params_from_iter(params.iter()), |row| {
                        let raw = RawMemoryRow::from_row(row, 0)?;
                        let bm25_raw: f64 = row.get(16)?;
                        Ok((raw, bm25_raw))
                    })
                    .map_err(map_sql_err)?;

                for row_res in rows {
                    let (raw, bm25_raw) = row_res.map_err(map_sql_err)?;
                    let rec = raw.decrypt(cipher.as_deref())?;
                    if !record_matches_tags(&rec, &required_tags)
                        || !record_matches_category(&rec, required_category.as_deref())
                    {
                        continue;
                    }
                    let matched = find_matched_terms(&query_terms, &rec.content, &rec.tags);
                    let coverage = if query_terms.is_empty() {
                        0.0
                    } else {
                        matched.len() as f64 / query_terms.len() as f64
                    };
                    let bm25_pos = (-bm25_raw).max(0.0);
                    let bm25_norm = bm25_pos / (bm25_pos + 2.0);
                    let phrase_bonus = if lowered_query.chars().count() >= 2
                        && rec.content.to_lowercase().contains(&lowered_query)
                    {
                        0.10
                    } else {
                        0.0
                    };
                    let lexical_score = (bm25_norm * 0.55 + coverage * 0.45 + phrase_bonus)
                        .clamp(0.0, 1.0);
                    if lexical_score > 0.0 {
                        let id = rec.id.clone();
                        lexical_ranked.push((id.clone(), lexical_score));
                        matched_terms_map.insert(id.clone(), matched);
                        record_cache.insert(id, rec);
                    }
                }
                lexical_ranked.sort_by(|a, b| {
                    b.1.total_cmp(&a.1).then_with(|| {
                        let ua = record_cache.get(&a.0).map_or(0, |r| r.updated_at);
                        let ub = record_cache.get(&b.0).map_or(0, |r| r.updated_at);
                        ub.cmp(&ua).then_with(|| a.0.cmp(&b.0))
                    })
                });
            }

            // 2. Optional dense vector cosine similarity retrieval (true zero-copy BLOB + Top-K min-heap)
            let mut vector_ranked: Vec<(String, f64)> = Vec::new();
            let has_query_vector = query.embedding.is_some();

            if let Some(ref query_emb) = query.embedding {
                let query_norm = vector_norm(query_emb);
                if query_norm > 0.0 {
                    let mut sql = String::from(
                        "SELECT m.id, m.embedding, m.tags_json
                         FROM memories m
                         WHERE m.embedding IS NOT NULL AND m.embedding_dim = ?",
                    );
                    let mut params: Vec<Value> = vec![Value::Integer(query_emb.len() as i64)];
                    append_memory_filters(
                        &mut sql,
                        &mut params,
                        "m",
                        query.include_sensitive,
                        now,
                        query.kinds.as_deref(),
                        &category_sql_filter,
                        query.min_confidence,
                        query.min_importance,
                    );

                    let mut top_k = TopKHeap::new(candidate_limit as usize);
                    let mut stmt = conn.prepare(&sql).map_err(map_sql_err)?;
                    let mut rows = stmt
                        .query(params_from_iter(params.iter()))
                        .map_err(map_sql_err)?;

                    while let Some(row) = rows.next().map_err(map_sql_err)? {
                        // Borrow BLOB directly from SQLite page cache (zero Vec<u8> heap copy).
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
                        if !required_tags.is_empty() {
                            let tags_json: String = row.get(2).map_err(map_sql_err)?;
                            let tags_plain =
                                decrypt_stored_field(cipher.as_deref(), &id, "tags", &tags_json)?;
                            let tags: Vec<String> =
                                serde_json::from_str(&tags_plain).unwrap_or_default();
                            if !tags_match_required(&tags, &required_tags) {
                                continue;
                            }
                        }
                        top_k.push(id, sim);
                    }
                    vector_ranked = top_k.into_sorted_desc();
                }
            }

            // 3. Reciprocal Rank Fusion (RRF) combining lexical BM25 + dense vector rankings
            let fused = rrf_fuse(&lexical_ranked, &vector_ranked, has_query_vector, 0.55, 0.45);

            let mut hits = Vec::with_capacity(fused.len().min(limit));
            for cand in fused.into_iter().take(limit) {
                let record = match record_cache.remove(&cand.id) {
                    Some(r) => r,
                    None => match fetch_memory_by_id(conn, &cand.id, cipher.as_deref())? {
                        Some(r) => r,
                        None => continue,
                    },
                };
                let matched_terms = matched_terms_map
                    .remove(&cand.id)
                    .unwrap_or_else(|| {
                        find_matched_terms(&query_terms, &record.content, &record.tags)
                    });

                hits.push(MemorySearchHit {
                    item: record,
                    score: cand.fused_score,
                    lexical_score: cand.lexical_score,
                    vector_score: cand.vector_score,
                    matched_terms,
                });
            }

            // Stable deterministic tie-breaking by score DESC, updated_at DESC, id ASC
            hits.sort_by(|a, b| {
                b.score
                    .total_cmp(&a.score)
                    .then_with(|| b.item.updated_at.cmp(&a.item.updated_at))
                    .then_with(|| a.item.id.cmp(&b.item.id))
            });

            Ok(hits)
        })
    }

    /// Deletes a single memory record by ID (FTS5 trigger cleans up the index atomically).
    pub fn memory_delete(&self, id: &str) -> YachiyoResult<MemoryDeleteResult> {
        let trimmed = id.trim();
        if trimmed.is_empty() {
            return Err(YachiyoError::InvalidArgument("memory_id_is_empty".into()));
        }
        let conn = self.conn.lock();
        let affected = conn
            .execute("DELETE FROM memories WHERE id = ?1", params![trimmed])
            .map_err(map_sql_err)?;
        drop(conn);
        if affected > 0 {
            self.invalidate_stats_cache();
        }
        Ok(MemoryDeleteResult {
            deleted: affected > 0,
            id: trimmed.to_string(),
        })
    }

    /// Lists active memories matching optional kind/tag/category/sensitivity filters.
    ///
    /// Uses indexed `category_blind` + SQL `LIMIT`/`OFFSET` even when encryption is active,
    /// avoiding full-table decryption for category-filtered queries.
    pub fn memory_list(&self, req: MemoryListRequest) -> YachiyoResult<Vec<MemoryRecord>> {
        if req.limit == 0 {
            return Ok(Vec::new());
        }
        let limit = req.limit.min(MAX_LIST_LIMIT);
        let now = req.now.unwrap_or_else(now_millis);
        let required_tags = normalize_filter_tags(req.tags.as_deref());
        let required_category = normalize_filter_category(req.category.as_deref());

        let cipher = self.resolve_cipher_with_lazy_retry();
        if self.is_encryption_required() && cipher.is_none() {
            return Err(YachiyoError::Storage(
                "memory_encrypted_keystore_required".into(),
            ));
        }

        let needs_post_filter = !required_tags.is_empty();
        let category_sql_filter = build_category_sql_filter(
            required_category.as_deref(),
            cipher.as_deref(),
            self.has_legacy_plaintext_memories(),
        );

        self.with_read_conn(|conn| {
            let mut sql = String::from(
                "SELECT m.id, m.schema_version, m.kind, m.content, m.source_session_id,
                        m.source_message_id, m.confidence, m.sensitivity, m.tags_json,
                        m.created_at, m.updated_at, m.expires_at, m.user_edited,
                        m.embedding, m.category, m.importance
                 FROM memories m
                 WHERE 1 = 1",
            );
            let mut params: Vec<Value> = Vec::new();
            append_memory_filters(
                &mut sql,
                &mut params,
                "m",
                req.include_sensitive,
                now,
                req.kinds.as_deref(),
                &category_sql_filter,
                None,
                None,
            );
            sql.push_str(" ORDER BY m.updated_at DESC, m.id ASC");

            if !needs_post_filter {
                sql.push_str(" LIMIT ? OFFSET ?");
                params.push(Value::Integer(limit as i64));
                params.push(Value::Integer(req.offset as i64));
            }

            let mut stmt = conn.prepare(&sql).map_err(map_sql_err)?;
            let rows = stmt
                .query_map(params_from_iter(params.iter()), |row| {
                    RawMemoryRow::from_row(row, 0)
                })
                .map_err(map_sql_err)?;

            let mut results = Vec::new();
            let mut skipped_for_offset = 0usize;
            for row_res in rows {
                let raw = row_res.map_err(map_sql_err)?;
                let rec = raw.decrypt(cipher.as_deref())?;
                if needs_post_filter {
                    if !record_matches_tags(&rec, &required_tags)
                        || !record_matches_category(&rec, required_category.as_deref())
                    {
                        continue;
                    }
                    if skipped_for_offset < req.offset {
                        skipped_for_offset += 1;
                        continue;
                    }
                    results.push(rec);
                    if results.len() >= limit {
                        break;
                    }
                } else {
                    results.push(rec);
                }
            }

            Ok(results)
        })
    }

    /// Atomically imports legacy JSON memory records (e.g., from `YachiyoMemoryPlugin`
    /// SharedPreferences blob) into SQLite, encrypting rows at rest when Keystore is active.
    pub fn memory_migrate_json(
        &self,
        req: MemoryMigrateRequest,
    ) -> YachiyoResult<MemoryMigrateResult> {
        let raw_items = parse_legacy_memory_array(&req.records_json)?;
        let total = raw_items.len();

        let now = now_millis();
        let mut parsed_records: Vec<(MemoryRecord, String)> = Vec::with_capacity(total);
        let mut skipped = 0usize;

        for val in raw_items {
            let Ok(mut rec) = serde_json::from_value::<MemoryRecord>(val) else {
                skipped += 1;
                continue;
            };
            let content = normalize_text(&rec.content);
            if content.is_empty()
                || content.chars().count() > MAX_MEMORY_CONTENT_CHARS
                || contains_secret(&content)
            {
                skipped += 1;
                continue;
            }
            if let Some(ref emb) = rec.embedding {
                if validate_embedding(emb).is_err() {
                    rec.embedding = None;
                }
            }

            rec.schema_version = 1;
            rec.id = {
                let id = rec.id.trim();
                if id.is_empty() || id.chars().count() > MAX_MEMORY_ID_CHARS {
                    Uuid::new_v4().to_string()
                } else {
                    id.to_string()
                }
            };
            rec.content = content;
            rec.confidence = if rec.confidence.is_finite() {
                rec.confidence.clamp(0.0, 1.0)
            } else {
                0.8
            };
            rec.tags = normalize_tags(&rec.tags);
            rec.category = normalize_optional_str(rec.category.as_deref(), 64);
            rec.importance = rec
                .importance
                .filter(|v| v.is_finite())
                .map(|v| v.clamp(0.0, 1.0));
            if rec.created_at <= 0 {
                rec.created_at = now;
            }
            if rec.updated_at <= 0 {
                rec.updated_at = rec.created_at;
            }

            let content_norm = normalize_for_dedup(&rec.content);
            parsed_records.push((rec, content_norm));
        }

        let cipher = self.resolve_cipher_with_lazy_retry();
        if self.is_encryption_required() && cipher.is_none() {
            return Err(YachiyoError::Storage(
                "memory_encrypted_keystore_required".into(),
            ));
        }
        let mut conn = self.conn.lock();
        let tx = conn.transaction().map_err(map_sql_err)?;

        if req.replace_existing {
            tx.execute("DELETE FROM memories", []).map_err(map_sql_err)?;
        }

        let mut existing_ids: HashSet<String> = HashSet::new();
        let mut existing_norms: HashSet<String> = HashSet::new();
        if !req.replace_existing {
            let mut stmt = tx
                .prepare("SELECT id, content_norm FROM memories")
                .map_err(map_sql_err)?;
            let rows = stmt
                .query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })
                .map_err(map_sql_err)?;
            for row_res in rows {
                let (id, norm) = row_res.map_err(map_sql_err)?;
                existing_ids.insert(id);
                existing_norms.insert(norm);
            }
        }

        let mut imported = 0usize;
        {
            let mut insert_stmt = tx
                .prepare_cached(
                    "INSERT INTO memories (
                        id, schema_version, kind, content, content_norm, fts_tokens,
                        source_session_id, source_message_id, confidence, sensitivity,
                        tags_json, tags_search, created_at, updated_at, expires_at,
                        user_edited, embedding, embedding_dim, category, category_blind, importance
                     ) VALUES (
                        ?1, ?2, ?3, ?4, ?5, ?6,
                        ?7, ?8, ?9, ?10,
                        ?11, ?12, ?13, ?14, ?15,
                        ?16, ?17, ?18, ?19, ?20, ?21
                     )",
                )
                .map_err(map_sql_err)?;

            for (rec, content_norm) in parsed_records {
                let stored_norm = match cipher.as_deref() {
                    Some(c) => c.hash_content_norm(&content_norm),
                    None => content_norm.clone(),
                };
                if existing_ids.contains(&rec.id)
                    || existing_norms.contains(&stored_norm)
                    || existing_norms.contains(&content_norm)
                {
                    skipped += 1;
                    continue;
                }
                let encoded = encode_memory_columns(&rec, &content_norm, cipher.as_deref())?;
                let (emb_blob, emb_dim) = match rec.embedding {
                    Some(ref emb) => (Some(encode_f32_le(emb)), Some(emb.len() as i64)),
                    None => (None, None),
                };

                insert_stmt
                    .execute(params![
                        rec.id,
                        rec.schema_version as i64,
                        rec.kind.as_str(),
                        encoded.content,
                        encoded.content_norm,
                        encoded.fts_tokens,
                        encoded.source_session_id,
                        encoded.source_message_id,
                        rec.confidence,
                        rec.sensitivity.as_str(),
                        encoded.tags_json,
                        encoded.tags_search,
                        rec.created_at,
                        rec.updated_at,
                        rec.expires_at,
                        if rec.user_edited { 1i64 } else { 0i64 },
                        emb_blob,
                        emb_dim,
                        encoded.category,
                        encoded.category_blind,
                        rec.importance,
                    ])
                    .map_err(map_sql_err)?;

                existing_ids.insert(rec.id);
                existing_norms.insert(encoded.content_norm);
                imported += 1;
            }
        }

        tx.commit().map_err(map_sql_err)?;
        drop(conn);
        self.invalidate_stats_cache();
        Ok(MemoryMigrateResult {
            imported,
            skipped,
            total,
        })
    }

    /// Exports all stored memory records as a canonical camelCase JSON array
    /// compatible with `MemoryItemSchema` and `memory_migrate_json`.
    pub fn memory_export_json(&self, include_sensitive: bool) -> YachiyoResult<String> {
        let cipher = self.resolve_cipher_with_lazy_retry();
        if self.is_encryption_required() && cipher.is_none() {
            return Err(YachiyoError::Storage(
                "memory_encrypted_keystore_required".into(),
            ));
        }
        let records = self.with_read_conn(|conn| {
            let sql = if include_sensitive {
                "SELECT id, schema_version, kind, content, source_session_id,
                        source_message_id, confidence, sensitivity, tags_json,
                        created_at, updated_at, expires_at, user_edited,
                        embedding, category, importance
                 FROM memories
                 ORDER BY created_at ASC, id ASC"
            } else {
                "SELECT id, schema_version, kind, content, source_session_id,
                        source_message_id, confidence, sensitivity, tags_json,
                        created_at, updated_at, expires_at, user_edited,
                        embedding, category, importance
                 FROM memories
                 WHERE sensitivity != 'sensitive'
                 ORDER BY created_at ASC, id ASC"
            };
            let mut stmt = conn.prepare(sql).map_err(map_sql_err)?;
            let rows = stmt
                .query_map([], |row| RawMemoryRow::from_row(row, 0))
                .map_err(map_sql_err)?;
            let mut records = Vec::new();
            for row_res in rows {
                let raw = row_res.map_err(map_sql_err)?;
                records.push(raw.decrypt(cipher.as_deref())?);
            }
            Ok(records)
        })?;
        serde_json::to_string(&records)
            .map_err(|e| YachiyoError::Internal(format!("memory_export_serialize_failed: {e}")))
    }
}

struct EncodedMemoryColumns {
    content: String,
    content_norm: String,
    fts_tokens: String,
    source_session_id: Option<String>,
    source_message_id: Option<String>,
    tags_json: String,
    tags_search: String,
    category: Option<String>,
    category_blind: Option<String>,
}

fn encode_memory_columns(
    rec: &MemoryRecord,
    content_norm: &str,
    cipher: Option<&MemoryCipher>,
) -> YachiyoResult<EncodedMemoryColumns> {
    let raw_fts_tokens = build_fts_indexed_text(&rec.content);
    let raw_tags_json = serde_json::to_string(&rec.tags).unwrap_or_else(|_| "[]".into());
    let raw_tags_search = build_fts_indexed_text(&rec.tags.join(" "));

    if let Some(active) = cipher {
        let content = active.encrypt_field(&rec.id, "content", &rec.content)?;
        let tags_json = active.encrypt_field(&rec.id, "tags", &raw_tags_json)?;
        let source_session_id = match rec.source_session_id.as_deref() {
            Some(v) => Some(active.encrypt_field(&rec.id, "source_session_id", v)?),
            None => None,
        };
        let source_message_id = match rec.source_message_id.as_deref() {
            Some(v) => Some(active.encrypt_field(&rec.id, "source_message_id", v)?),
            None => None,
        };
        let (category, category_blind) = match rec.category.as_deref() {
            Some(v) => (
                Some(active.encrypt_field(&rec.id, "category", v)?),
                Some(active.blind_index_category(v)),
            ),
            None => (None, None),
        };
        Ok(EncodedMemoryColumns {
            content,
            content_norm: active.hash_content_norm(content_norm),
            fts_tokens: active.blind_index_fts_text(&raw_fts_tokens),
            source_session_id,
            source_message_id,
            tags_json,
            tags_search: active.blind_index_fts_text(&raw_tags_search),
            category,
            category_blind,
        })
    } else {
        Ok(EncodedMemoryColumns {
            content: rec.content.clone(),
            content_norm: content_norm.to_string(),
            fts_tokens: raw_fts_tokens,
            source_session_id: rec.source_session_id.clone(),
            source_message_id: rec.source_message_id.clone(),
            tags_json: raw_tags_json,
            tags_search: raw_tags_search,
            category: rec.category.clone(),
            category_blind: None,
        })
    }
}

fn parse_legacy_memory_array(raw: &str) -> YachiyoResult<Vec<serde_json::Value>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(YachiyoError::InvalidArgument(
            "memory_migrate_json_empty".into(),
        ));
    }
    let parsed: serde_json::Value = serde_json::from_str(trimmed)
        .map_err(|e| YachiyoError::InvalidArgument(format!("memory_migrate_invalid_json: {e}")))?;

    if let Some(arr) = parsed.as_array() {
        return Ok(arr.clone());
    }
    if let Some(obj) = parsed.as_object() {
        for key in ["records", "items", "memories"] {
            if let Some(arr) = obj.get(key).and_then(|v| v.as_array()) {
                return Ok(arr.clone());
            }
        }
    }
    Err(YachiyoError::InvalidArgument(
        "memory_migrate_expected_json_array".into(),
    ))
}

fn upsert_memory_row(
    conn: &Connection,
    rec: &MemoryRecord,
    content_norm: &str,
    cipher: Option<&MemoryCipher>,
) -> YachiyoResult<()> {
    let encoded = encode_memory_columns(rec, content_norm, cipher)?;
    let (emb_blob, emb_dim) = match rec.embedding {
        Some(ref emb) => (Some(encode_f32_le(emb)), Some(emb.len() as i64)),
        None => (None, None),
    };

    // Uses ON CONFLICT DO UPDATE (never INSERT OR REPLACE) so FTS5 AFTER UPDATE
    // trigger cleanly removes the previous token row and inserts the updated row.
    conn.execute(
        "INSERT INTO memories (
            id, schema_version, kind, content, content_norm, fts_tokens,
            source_session_id, source_message_id, confidence, sensitivity,
            tags_json, tags_search, created_at, updated_at, expires_at,
            user_edited, embedding, embedding_dim, category, category_blind, importance
         ) VALUES (
            ?1, ?2, ?3, ?4, ?5, ?6,
            ?7, ?8, ?9, ?10,
            ?11, ?12, ?13, ?14, ?15,
            ?16, ?17, ?18, ?19, ?20, ?21
         )
         ON CONFLICT(id) DO UPDATE SET
            schema_version = excluded.schema_version,
            kind = excluded.kind,
            content = excluded.content,
            content_norm = excluded.content_norm,
            fts_tokens = excluded.fts_tokens,
            source_session_id = excluded.source_session_id,
            source_message_id = excluded.source_message_id,
            confidence = excluded.confidence,
            sensitivity = excluded.sensitivity,
            tags_json = excluded.tags_json,
            tags_search = excluded.tags_search,
            created_at = excluded.created_at,
            updated_at = excluded.updated_at,
            expires_at = excluded.expires_at,
            user_edited = excluded.user_edited,
            embedding = excluded.embedding,
            embedding_dim = excluded.embedding_dim,
            category = excluded.category,
            category_blind = excluded.category_blind,
            importance = excluded.importance",
        params![
            rec.id,
            rec.schema_version as i64,
            rec.kind.as_str(),
            encoded.content,
            encoded.content_norm,
            encoded.fts_tokens,
            encoded.source_session_id,
            encoded.source_message_id,
            rec.confidence,
            rec.sensitivity.as_str(),
            encoded.tags_json,
            encoded.tags_search,
            rec.created_at,
            rec.updated_at,
            rec.expires_at,
            if rec.user_edited { 1i64 } else { 0i64 },
            emb_blob,
            emb_dim,
            encoded.category,
            encoded.category_blind,
            rec.importance,
        ],
    )
    .map_err(map_sql_err)?;
    Ok(())
}

fn fetch_memory_by_id(
    conn: &Connection,
    id: &str,
    cipher: Option<&MemoryCipher>,
) -> YachiyoResult<Option<MemoryRecord>> {
    let raw = conn
        .query_row(
            "SELECT id, schema_version, kind, content, source_session_id,
                    source_message_id, confidence, sensitivity, tags_json,
                    created_at, updated_at, expires_at, user_edited,
                    embedding, category, importance
             FROM memories
             WHERE id = ?1",
            params![id],
            |row| RawMemoryRow::from_row(row, 0),
        )
        .optional()
        .map_err(map_sql_err)?;
    match raw {
        Some(row) => Ok(Some(row.decrypt(cipher)?)),
        None => Ok(None),
    }
}

fn fetch_active_duplicate(
    conn: &Connection,
    content_norm: &str,
    now: i64,
    cipher: Option<&MemoryCipher>,
) -> YachiyoResult<Option<MemoryRecord>> {
    let raw = if let Some(active) = cipher {
        let hashed = active.hash_content_norm(content_norm);
        conn.query_row(
            "SELECT id, schema_version, kind, content, source_session_id,
                    source_message_id, confidence, sensitivity, tags_json,
                    created_at, updated_at, expires_at, user_edited,
                    embedding, category, importance
             FROM memories
             WHERE (content_norm = ?1 OR content_norm = ?2)
               AND (expires_at IS NULL OR expires_at > ?3)
             ORDER BY updated_at DESC
             LIMIT 1",
            params![hashed, content_norm, now],
            |row| RawMemoryRow::from_row(row, 0),
        )
        .optional()
        .map_err(map_sql_err)?
    } else {
        conn.query_row(
            "SELECT id, schema_version, kind, content, source_session_id,
                    source_message_id, confidence, sensitivity, tags_json,
                    created_at, updated_at, expires_at, user_edited,
                    embedding, category, importance
             FROM memories
             WHERE content_norm = ?1 AND (expires_at IS NULL OR expires_at > ?2)
             ORDER BY updated_at DESC
             LIMIT 1",
            params![content_norm, now],
            |row| RawMemoryRow::from_row(row, 0),
        )
        .optional()
        .map_err(map_sql_err)?
    };
    match raw {
        Some(row) => Ok(Some(row.decrypt(cipher)?)),
        None => Ok(None),
    }
}

enum CategorySqlFilter<'a> {
    None,
    Plain(&'a str),
    Blind(String),
    BlindOrPlain(String, &'a str),
}

fn build_category_sql_filter<'a>(
    required_category: Option<&'a str>,
    cipher: Option<&MemoryCipher>,
    has_legacy_plaintext: bool,
) -> CategorySqlFilter<'a> {
    let Some(cat) = required_category.map(str::trim).filter(|s| !s.is_empty()) else {
        return CategorySqlFilter::None;
    };
    match cipher {
        Some(active) => {
            let blind = active.blind_index_category(cat);
            if has_legacy_plaintext {
                CategorySqlFilter::BlindOrPlain(blind, cat)
            } else {
                CategorySqlFilter::Blind(blind)
            }
        }
        None => CategorySqlFilter::Plain(cat),
    }
}

#[allow(clippy::too_many_arguments)]
fn append_memory_filters(
    sql: &mut String,
    params: &mut Vec<Value>,
    alias: &str,
    include_sensitive: bool,
    now: i64,
    kinds: Option<&[MemoryKind]>,
    category: &CategorySqlFilter<'_>,
    min_confidence: Option<f64>,
    min_importance: Option<f64>,
) {
    if !include_sensitive {
        sql.push_str(&format!(" AND {alias}.sensitivity != 'sensitive'"));
    }
    sql.push_str(&format!(
        " AND ({alias}.expires_at IS NULL OR {alias}.expires_at > ?)"
    ));
    params.push(Value::Integer(now));

    if let Some(kind_list) = kinds {
        if !kind_list.is_empty() {
            sql.push_str(&format!(" AND {alias}.kind IN ("));
            for (idx, kind) in kind_list.iter().enumerate() {
                if idx > 0 {
                    sql.push_str(", ");
                }
                sql.push('?');
                params.push(Value::Text(kind.as_str().to_string()));
            }
            sql.push(')');
        }
    }

    match category {
        CategorySqlFilter::None => {}
        CategorySqlFilter::Plain(cat) => {
            sql.push_str(&format!(" AND LOWER({alias}.category) = LOWER(?)"));
            params.push(Value::Text((*cat).to_string()));
        }
        CategorySqlFilter::Blind(blind) => {
            sql.push_str(&format!(" AND {alias}.category_blind = ?"));
            params.push(Value::Text(blind.clone()));
        }
        CategorySqlFilter::BlindOrPlain(blind, cat) => {
            sql.push_str(&format!(
                " AND ({alias}.category_blind = ? OR LOWER({alias}.category) = LOWER(?))"
            ));
            params.push(Value::Text(blind.clone()));
            params.push(Value::Text((*cat).to_string()));
        }
    }

    if let Some(min_c) = min_confidence.filter(|v| v.is_finite()) {
        sql.push_str(&format!(" AND {alias}.confidence >= ?"));
        params.push(Value::Real(min_c));
    }

    if let Some(min_i) = min_importance.filter(|v| v.is_finite()) {
        sql.push_str(&format!(
            " AND {alias}.importance IS NOT NULL AND {alias}.importance >= ?"
        ));
        params.push(Value::Real(min_i));
    }
}

fn normalize_optional_str(value: Option<&str>, max_chars: usize) -> Option<String> {
    value
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| crate::text::truncate_chars(s, max_chars).to_string())
}

fn normalize_filter_category(category: Option<&str>) -> Option<String> {
    category
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_lowercase())
}

fn category_matches(record_category: Option<&str>, required_category: Option<&str>) -> bool {
    let Some(req) = required_category else {
        return true;
    };
    record_category
        .map(|c| c.trim().to_lowercase() == req)
        .unwrap_or(false)
}

fn record_matches_category(rec: &MemoryRecord, required_category: Option<&str>) -> bool {
    category_matches(rec.category.as_deref(), required_category)
}

fn normalize_filter_tags(tags: Option<&[String]>) -> Vec<String> {
    let Some(raw) = tags else {
        return Vec::new();
    };
    raw.iter()
        .map(|t| t.trim().to_lowercase())
        .filter(|t| !t.is_empty())
        .collect()
}

fn record_matches_tags(rec: &MemoryRecord, required_tags: &[String]) -> bool {
    tags_match_required(&rec.tags, required_tags)
}

fn tags_match_required(record_tags: &[String], required_tags: &[String]) -> bool {
    if required_tags.is_empty() {
        return true;
    }
    let lowered: HashSet<String> = record_tags
        .iter()
        .map(|t| t.trim().to_lowercase())
        .collect();
    required_tags.iter().all(|req| lowered.contains(req))
}

#[cfg(test)]
mod cold_start_and_pragma_tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::Arc;
    use yachiyo_types::host::KeystoreHost;

    struct DummyKs;
    impl KeystoreHost for DummyKs {
        fn encrypt(&self, _alias: &str, plaintext: &str) -> YachiyoResult<String> {
            Ok(format!("wrap:{plaintext}"))
        }
        fn decrypt(&self, _alias: &str, ciphertext: &str) -> YachiyoResult<String> {
            ciphertext
                .strip_prefix("wrap:")
                .map(str::to_string)
                .ok_or_else(|| YachiyoError::Storage("bad_wrap".into()))
        }
    }

    #[test]
    fn cold_start_short_circuits_migrated_flag_clears_blank_categories_and_sets_pragmas() {
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("..")
            .join("..")
            .join(".cache")
            .join("tmp")
            .join("yachiyo-storage-tests");
        let _ = std::fs::create_dir_all(&dir);
        let db_path = dir.join(format!("cold-start-{}.db", Uuid::new_v4()));
        let db_str = db_path.to_str().unwrap().to_string();

        {
            let engine = StorageEngine::open_with_keystore(&db_str, Arc::new(DummyKs))
                .expect("open encrypted db");

            // Verify cold-start keeps 0 eager WAL readers, writer uses 4 MiB cache & 8 MiB WAL cap,
            // and contended read lazily opens 2 readers with 2 MiB cache each (8 MiB peak total).
            assert_eq!(engine.read_pool_size(), 0);
            {
                let writer = engine.conn.lock();
                let limit: i64 = writer
                    .query_row("PRAGMA journal_size_limit", [], |row| row.get(0))
                    .expect("journal_size_limit");
                assert_eq!(limit, 8_388_608);
                let writer_cache: i64 = writer
                    .query_row("PRAGMA cache_size", [], |row| row.get(0))
                    .expect("writer cache_size");
                assert_eq!(writer_cache, -4_000);

                // While writer lock is held, with_read_conn lazily opens the 2-reader WAL pool.
                let reader_cache: i64 = engine
                    .with_read_conn(|r| {
                        r.query_row("PRAGMA cache_size", [], |row| row.get(0))
                            .map_err(map_sql_err)
                    })
                    .expect("read pool cache_size");
                assert_eq!(reader_cache, -2_000);
                assert_eq!(engine.read_pool_size(), 2);
            }

            // Insert a row then simulate an old whitespace-only encrypted category with category_blind = NULL.
            let rec = engine
                .memory_upsert(MemoryUpsertRequest {
                    id: Some("blank-cat-1".into()),
                    content: "Whitespace category backfill test".into(),
                    category: Some("work".into()),
                    ..Default::default()
                })
                .expect("insert");
            let cipher = engine.active_cipher().expect("active cipher");
            let blank_enc = cipher
                .encrypt_field(&rec.id, "category", "   \t  ")
                .expect("encrypt blank");
            {
                let mut conn = engine.conn.lock();
                conn.execute(
                    "UPDATE memories SET category = ?1, category_blind = NULL WHERE id = ?2",
                    params![blank_enc, rec.id],
                )
                .expect("seed blank category");

                // 1. encrypt_legacy_plaintext_rows must short-circuit O(1) on migrated flag == '1'.
                assert_eq!(encrypt_legacy_plaintext_rows(&mut conn, &cipher).unwrap(), 0);

                // 2. First backfill clears whitespace-only category to NULL; second call returns 0 immediately.
                assert_eq!(backfill_missing_category_blind(&mut conn, &cipher).unwrap(), 1);
                let cleared_cat: Option<String> = conn
                    .query_row(
                        "SELECT category FROM memories WHERE id = ?1",
                        params![rec.id],
                        |row| row.get(0),
                    )
                    .expect("read cleared category");
                assert!(cleared_cat.is_none());
                assert_eq!(backfill_missing_category_blind(&mut conn, &cipher).unwrap(), 0);
            }
        }

        let _ = std::fs::remove_file(&db_path);
        let _ = std::fs::remove_file(format!("{db_str}-wal"));
        let _ = std::fs::remove_file(format!("{db_str}-shm"));
    }
}
