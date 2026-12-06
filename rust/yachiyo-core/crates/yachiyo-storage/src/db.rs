use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use parking_lot::{Mutex, RwLock};
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM, NONCE_LEN};
use ring::hmac;
use ring::rand::{SecureRandom, SystemRandom};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use yachiyo_types::host::KeystoreHost;
use yachiyo_types::storage::StorageStats;
use yachiyo_types::{YachiyoError, YachiyoResult};

use crate::text::now_millis;

pub const CURRENT_SCHEMA_VERSION: u32 = 2;
pub const MEMORY_ENC_PREFIX: &str = "yachiyo-mem-enc:v1:";
pub const MEMORY_NORM_HMAC_PREFIX: &str = "hmac:v1:";
const MEMORY_KEYSTORE_ALIAS: &str = "memory_dek_v1";
const STORAGE_META_WRAPPED_DEK: &str = "memory_wrapped_dek_v1";
pub(crate) const STORAGE_META_PLAINTEXT_MIGRATED: &str = "memory_plaintext_migrated_v1";

/// AES-256-GCM + HMAC-SHA256 envelope cipher backed by an Android Keystore-wrapped DEK.
pub(crate) struct MemoryCipher {
    aead_key: LessSafeKey,
    index_key: hmac::Key,
    rng: SystemRandom,
}

impl MemoryCipher {
    fn from_master_key(master_key: &[u8; 32]) -> YachiyoResult<Self> {
        let kdf = hmac::Key::new(hmac::HMAC_SHA256, master_key);
        let enc_subkey = hmac::sign(&kdf, b"yachiyo-memory-aes-256-gcm-v1");
        let idx_subkey = hmac::sign(&kdf, b"yachiyo-memory-blind-index-v1");
        let unbound = UnboundKey::new(&AES_256_GCM, enc_subkey.as_ref()).map_err(|_| {
            YachiyoError::Internal("memory_cipher_key_init_failed".into())
        })?;
        Ok(Self {
            aead_key: LessSafeKey::new(unbound),
            index_key: hmac::Key::new(hmac::HMAC_SHA256, idx_subkey.as_ref()),
            rng: SystemRandom::new(),
        })
    }

    pub(crate) fn encrypt_field(
        &self,
        row_id: &str,
        field: &str,
        plaintext: &str,
    ) -> YachiyoResult<String> {
        let mut nonce_bytes = [0u8; NONCE_LEN];
        self.rng
            .fill(&mut nonce_bytes)
            .map_err(|_| YachiyoError::Internal("memory_cipher_rng_failed".into()))?;
        let nonce = Nonce::assume_unique_for_key(nonce_bytes);
        let aad = format!("yachiyo-mem-v1:{row_id}:{field}");
        let mut in_out = plaintext.as_bytes().to_vec();
        self.aead_key
            .seal_in_place_append_tag(nonce, Aad::from(aad.as_bytes()), &mut in_out)
            .map_err(|_| YachiyoError::Storage("memory_encrypt_failed".into()))?;
        let mut combined = Vec::with_capacity(NONCE_LEN + in_out.len());
        combined.extend_from_slice(&nonce_bytes);
        combined.extend_from_slice(&in_out);
        Ok(format!("{MEMORY_ENC_PREFIX}{}", STANDARD.encode(&combined)))
    }

    pub(crate) fn decrypt_field(
        &self,
        row_id: &str,
        field: &str,
        stored: &str,
    ) -> YachiyoResult<String> {
        let Some(b64) = stored.strip_prefix(MEMORY_ENC_PREFIX) else {
            return Ok(stored.to_string());
        };
        let decoded = STANDARD.decode(b64).map_err(|e| {
            YachiyoError::Storage(format!("memory_ciphertext_base64_invalid: {e}"))
        })?;
        if decoded.len() < NONCE_LEN + AES_256_GCM.tag_len() {
            return Err(YachiyoError::Storage(
                "memory_ciphertext_truncated".into(),
            ));
        }
        let nonce = Nonce::try_assume_unique_for_key(&decoded[..NONCE_LEN])
            .map_err(|_| YachiyoError::Storage("memory_ciphertext_invalid_nonce".into()))?;
        let aad = format!("yachiyo-mem-v1:{row_id}:{field}");
        let mut in_out = decoded[NONCE_LEN..].to_vec();
        let plain = self
            .aead_key
            .open_in_place(nonce, Aad::from(aad.as_bytes()), &mut in_out)
            .map_err(|_| YachiyoError::Storage("memory_decrypt_auth_failed".into()))?;
        String::from_utf8(plain.to_vec())
            .map_err(|e| YachiyoError::Storage(format!("memory_plaintext_invalid_utf8: {e}")))
    }

    pub(crate) fn hash_content_norm(&self, content_norm: &str) -> String {
        let tag = hmac::sign(&self.index_key, content_norm.as_bytes());
        format!("{MEMORY_NORM_HMAC_PREFIX}{}", hex::encode(tag.as_ref()))
    }

    pub(crate) fn blind_index_token(&self, token: &str) -> String {
        let tag = hmac::sign(&self.index_key, token.as_bytes());
        format!("k{}", hex::encode(&tag.as_ref()[..8]))
    }

    pub(crate) fn blind_index_fts_text(&self, indexed_text: &str) -> String {
        let mut out = String::new();
        for tok in indexed_text.split_whitespace() {
            if !out.is_empty() {
                out.push(' ');
            }
            out.push_str(&self.blind_index_token(tok));
        }
        out
    }
}

pub(crate) fn decrypt_stored_field(
    cipher: Option<&MemoryCipher>,
    row_id: &str,
    field: &str,
    stored: &str,
) -> YachiyoResult<String> {
    if !stored.starts_with(MEMORY_ENC_PREFIX) {
        return Ok(stored.to_string());
    }
    let Some(active) = cipher else {
        return Err(YachiyoError::Storage(
            "memory_encrypted_keystore_required".into(),
        ));
    };
    active.decrypt_field(row_id, field, stored)
}

pub(crate) fn decrypt_optional_field(
    cipher: Option<&MemoryCipher>,
    row_id: &str,
    field: &str,
    stored: Option<String>,
) -> YachiyoResult<Option<String>> {
    match stored {
        Some(raw) => Ok(Some(decrypt_stored_field(cipher, row_id, field, &raw)?)),
        None => Ok(None),
    }
}

fn load_or_create_cipher(
    conn: &Connection,
    keystore: &dyn KeystoreHost,
) -> YachiyoResult<Arc<MemoryCipher>> {
    let wrapped_opt: Option<String> = conn
        .query_row(
            "SELECT value FROM storage_meta WHERE key = ?1",
            params![STORAGE_META_WRAPPED_DEK],
            |row| row.get(0),
        )
        .optional()
        .map_err(map_sql_err)?;

    let master_key: [u8; 32] = if let Some(wrapped) = wrapped_opt {
        let plain_b64 = keystore.decrypt(MEMORY_KEYSTORE_ALIAS, &wrapped).map_err(|e| {
            YachiyoError::Storage(format!("memory_keystore_unwrap_failed: {e}"))
        })?;
        let raw = STANDARD.decode(plain_b64.trim()).map_err(|e| {
            YachiyoError::Storage(format!("memory_dek_base64_invalid: {e}"))
        })?;
        raw.try_into()
            .map_err(|_| YachiyoError::Storage("memory_dek_invalid_length".into()))?
    } else {
        let mut raw = [0u8; 32];
        SystemRandom::new()
            .fill(&mut raw)
            .map_err(|_| YachiyoError::Internal("memory_dek_rng_failed".into()))?;
        let plain_b64 = STANDARD.encode(raw);
        let wrapped = keystore
            .encrypt(MEMORY_KEYSTORE_ALIAS, &plain_b64)
            .map_err(|e| YachiyoError::Storage(format!("memory_keystore_wrap_failed: {e}")))?;
        if wrapped.trim().is_empty() {
            return Err(YachiyoError::Storage(
                "memory_keystore_wrap_empty".into(),
            ));
        }
        conn.execute(
            "INSERT INTO storage_meta (key, value, updated_at)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            params![STORAGE_META_WRAPPED_DEK, wrapped, now_millis()],
        )
        .map_err(map_sql_err)?;
        raw
    };

    Ok(Arc::new(MemoryCipher::from_master_key(&master_key)?))
}

/// Thread-safe unified embedded SQLite + FTS5 + Hybrid Vector storage engine.
pub struct StorageEngine {
    pub(crate) db_path: String,
    pub(crate) conn: Mutex<Connection>,
    pub(crate) cipher: RwLock<Option<Arc<MemoryCipher>>>,
    pub(crate) has_legacy_plaintext_memories: AtomicBool,
    pub(crate) encryption_required: AtomicBool,
}

impl StorageEngine {
    /// Opens (or creates) a persistent SQLite database at `db_path` in WAL mode
    /// and applies all schema migrations atomically.
    pub fn open(db_path: &str) -> YachiyoResult<Self> {
        Self::open_internal(db_path, None)
    }

    /// Opens a persistent SQLite database and activates Keystore-backed at-rest encryption
    /// for long-term memory rows (automatically upgrading any legacy plaintext rows).
    pub fn open_with_keystore(
        db_path: &str,
        keystore: Arc<dyn KeystoreHost>,
    ) -> YachiyoResult<Self> {
        Self::open_internal(db_path, Some(keystore))
    }

    fn open_internal(
        db_path: &str,
        keystore: Option<Arc<dyn KeystoreHost>>,
    ) -> YachiyoResult<Self> {
        let trimmed = db_path.trim();
        if trimmed.is_empty() {
            return Err(YachiyoError::InvalidArgument("db_path_is_empty".into()));
        }
        if trimmed == ":memory:" {
            return match keystore {
                Some(ks) => Self::open_in_memory_with_keystore(ks),
                None => Self::open_in_memory(),
            };
        }

        if let Some(parent) = Path::new(trimmed).parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent).map_err(|e| {
                    YachiyoError::Storage(format!("create_db_dir_failed ({trimmed}): {e}"))
                })?;
            }
        }

        let flags = OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_CREATE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let conn = Connection::open_with_flags(trimmed, flags)
            .map_err(|e| YachiyoError::Storage(format!("sqlite_open_failed ({trimmed}): {e}")))?;

        configure_connection(&conn, true)?;
        run_migrations(&conn)?;

        let encryption_required = has_wrapped_dek(&conn);
        let has_legacy_plaintext = has_unmigrated_plaintext_rows(&conn);

        let engine = Self {
            db_path: trimmed.to_string(),
            conn: Mutex::new(conn),
            cipher: RwLock::new(None),
            has_legacy_plaintext_memories: AtomicBool::new(has_legacy_plaintext),
            encryption_required: AtomicBool::new(encryption_required),
        };
        if let Some(ks) = keystore {
            engine.attach_keystore(ks)?;
        }
        Ok(engine)
    }

    /// Opens an ephemeral in-memory SQLite database (used in unit tests and scratch runs).
    pub fn open_in_memory() -> YachiyoResult<Self> {
        let conn = Connection::open_in_memory()
            .map_err(|e| YachiyoError::Storage(format!("sqlite_open_memory_failed: {e}")))?;

        configure_connection(&conn, false)?;
        run_migrations(&conn)?;

        Ok(Self {
            db_path: ":memory:".to_string(),
            conn: Mutex::new(conn),
            cipher: RwLock::new(None),
            has_legacy_plaintext_memories: AtomicBool::new(false),
            encryption_required: AtomicBool::new(false),
        })
    }

    /// Opens an in-memory SQLite database with Keystore-backed memory encryption active.
    pub fn open_in_memory_with_keystore(keystore: Arc<dyn KeystoreHost>) -> YachiyoResult<Self> {
        let engine = Self::open_in_memory()?;
        engine.attach_keystore(keystore)?;
        Ok(engine)
    }

    /// Attaches a `KeystoreHost`, unwraps or generates the AES-256-GCM memory DEK, and
    /// atomically encrypts any pre-existing legacy plaintext memory rows in place.
    pub fn attach_keystore(&self, keystore: Arc<dyn KeystoreHost>) -> YachiyoResult<()> {
        self.encryption_required.store(true, Ordering::Release);
        let mut conn = self.conn.lock();
        let cipher = load_or_create_cipher(&conn, keystore.as_ref())?;
        let upgraded = crate::memory::encrypt_legacy_plaintext_rows(&mut conn, &cipher)?;
        if upgraded > 0 && self.db_path != ":memory:" {
            // Scrub any residual plaintext pages from WAL and SQLite freelist after legacy upgrade.
            let _ = conn.execute_batch(
                "PRAGMA wal_checkpoint(TRUNCATE); VACUUM; PRAGMA wal_checkpoint(TRUNCATE);",
            );
        }
        self.has_legacy_plaintext_memories
            .store(false, Ordering::Release);
        *self.cipher.write() = Some(cipher);
        Ok(())
    }

    /// Detaches any active memory cipher (e.g., on shutdown).
    pub fn detach_keystore(&self) {
        *self.cipher.write() = None;
    }

    /// Marks this storage instance as requiring active Keystore encryption for memory writes.
    /// When enabled and no active cipher is loaded, `memory_upsert` and `memory_migrate_json`
    /// fail closed instead of silently writing plaintext rows to disk.
    pub fn set_encryption_required(&self, required: bool) {
        self.encryption_required.store(required, Ordering::Release);
    }

    pub fn is_encryption_required(&self) -> bool {
        self.encryption_required.load(Ordering::Acquire)
    }

    /// O(1) cached indicator for whether unencrypted legacy rows may still exist in `memories`.
    pub fn has_legacy_plaintext_memories(&self) -> bool {
        self.has_legacy_plaintext_memories.load(Ordering::Acquire)
    }

    /// Returns true ONLY when Keystore-backed memory encryption is genuinely initialized and active.
    pub fn is_memory_encryption_active(&self) -> bool {
        self.cipher.read().is_some()
    }

    pub(crate) fn active_cipher(&self) -> Option<Arc<MemoryCipher>> {
        self.cipher.read().clone()
    }

    pub fn db_path(&self) -> &str {
        &self.db_path
    }

    /// Returns live counts and schema version for diagnostics and status reporting.
    pub fn stats(&self) -> YachiyoResult<StorageStats> {
        let conn = self.conn.lock();
        let memory_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM memories", [], |row| row.get(0))
            .map_err(map_sql_err)?;
        let rag_document_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM rag_documents", [], |row| row.get(0))
            .map_err(map_sql_err)?;
        let rag_chunk_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM rag_chunks", [], |row| row.get(0))
            .map_err(map_sql_err)?;
        let schema_version: u32 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .map_err(map_sql_err)?;

        Ok(StorageStats {
            db_path: self.db_path.clone(),
            memory_count: memory_count.max(0) as usize,
            rag_document_count: rag_document_count.max(0) as usize,
            rag_chunk_count: rag_chunk_count.max(0) as usize,
            schema_version,
        })
    }

    /// Verifies SQLite and FTS5 structural integrity (used by diagnostics and tests).
    pub fn verify_integrity(&self) -> YachiyoResult<()> {
        let conn = self.conn.lock();
        let quick: String = conn
            .query_row("PRAGMA quick_check", [], |row| row.get(0))
            .map_err(map_sql_err)?;
        if quick != "ok" {
            return Err(YachiyoError::Storage(format!(
                "sqlite_quick_check_failed: {quick}"
            )));
        }
        conn.execute(
            "INSERT INTO memories_fts(memories_fts) VALUES('integrity-check')",
            [],
        )
        .map_err(map_sql_err)?;
        conn.execute(
            "INSERT INTO rag_chunks_fts(rag_chunks_fts) VALUES('integrity-check')",
            [],
        )
        .map_err(map_sql_err)?;
        Ok(())
    }
}

pub(crate) fn map_sql_err(err: rusqlite::Error) -> YachiyoError {
    YachiyoError::Storage(format!("sqlite_error: {err}"))
}

fn has_wrapped_dek(conn: &Connection) -> bool {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM storage_meta WHERE key = ?1)",
        params![STORAGE_META_WRAPPED_DEK],
        |row| row.get::<_, i64>(0),
    )
    .unwrap_or(0)
        != 0
}

fn has_unmigrated_plaintext_rows(conn: &Connection) -> bool {
    let migrated: Option<String> = conn
        .query_row(
            "SELECT value FROM storage_meta WHERE key = ?1",
            params![STORAGE_META_PLAINTEXT_MIGRATED],
            |row| row.get(0),
        )
        .optional()
        .unwrap_or(None);
    if migrated.as_deref() == Some("1") {
        return false;
    }
    let prefix_like = format!("{MEMORY_ENC_PREFIX}%");
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM memories WHERE content NOT LIKE ?1)",
        params![prefix_like],
        |row| row.get::<_, i64>(0),
    )
    .unwrap_or(0)
        != 0
}

fn configure_connection(conn: &Connection, enable_wal: bool) -> YachiyoResult<()> {
    let wal_pragma = if enable_wal {
        "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;"
    } else {
        "PRAGMA synchronous = OFF;"
    };

    let sql = format!(
        "{wal_pragma}
         PRAGMA secure_delete = ON;
         PRAGMA foreign_keys = ON;
         PRAGMA recursive_triggers = ON;
         PRAGMA busy_timeout = 5000;
         PRAGMA temp_store = MEMORY;
         PRAGMA cache_size = -16000;"
    );

    conn.execute_batch(&sql)
        .map_err(|e| YachiyoError::Storage(format!("sqlite_pragma_failed: {e}")))
}

fn run_migrations(conn: &Connection) -> YachiyoResult<()> {
    let current_version: u32 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(map_sql_err)?;

    if current_version > CURRENT_SCHEMA_VERSION {
        return Err(YachiyoError::Storage(format!(
            "unsupported_future_schema_version: {current_version} > {CURRENT_SCHEMA_VERSION}"
        )));
    }

    if current_version < 1 {
        conn.execute_batch(MIGRATION_V1)
            .map_err(|e| YachiyoError::Storage(format!("migration_v1_failed: {e}")))?;
    }
    if current_version < 2 {
        conn.execute_batch(MIGRATION_V2)
            .map_err(|e| YachiyoError::Storage(format!("migration_v2_failed: {e}")))?;
    }

    Ok(())
}

const MIGRATION_V1: &str = r#"
BEGIN IMMEDIATE;

CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    applied_at INTEGER NOT NULL
);

-- ============================================================================
-- Long-Term Memory Store (replaces 512 KB SharedPreferences JSON blob)
-- ============================================================================
CREATE TABLE IF NOT EXISTS memories (
    id TEXT PRIMARY KEY,
    schema_version INTEGER NOT NULL DEFAULT 1,
    kind TEXT NOT NULL DEFAULT 'fact',
    content TEXT NOT NULL,
    content_norm TEXT NOT NULL,
    fts_tokens TEXT NOT NULL,
    source_session_id TEXT,
    source_message_id TEXT,
    confidence REAL NOT NULL DEFAULT 0.8,
    sensitivity TEXT NOT NULL DEFAULT 'private',
    tags_json TEXT NOT NULL DEFAULT '[]',
    tags_search TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    expires_at INTEGER,
    user_edited INTEGER NOT NULL DEFAULT 0,
    embedding BLOB,
    embedding_dim INTEGER,
    category TEXT,
    importance REAL
);

CREATE INDEX IF NOT EXISTS idx_memories_content_norm ON memories(content_norm);
CREATE INDEX IF NOT EXISTS idx_memories_updated_at ON memories(updated_at DESC, id ASC);
CREATE INDEX IF NOT EXISTS idx_memories_kind ON memories(kind);
CREATE INDEX IF NOT EXISTS idx_memories_category ON memories(category);
CREATE INDEX IF NOT EXISTS idx_memories_expires_at ON memories(expires_at);
CREATE INDEX IF NOT EXISTS idx_memories_embedding_dim ON memories(embedding_dim)
    WHERE embedding IS NOT NULL;

CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
    fts_tokens,
    tags_search,
    content='memories',
    content_rowid='rowid',
    tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
    INSERT INTO memories_fts(rowid, fts_tokens, tags_search)
    VALUES (new.rowid, new.fts_tokens, new.tags_search);
END;

CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
    INSERT INTO memories_fts(memories_fts, rowid, fts_tokens, tags_search)
    VALUES ('delete', old.rowid, old.fts_tokens, old.tags_search);
END;

CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
    INSERT INTO memories_fts(memories_fts, rowid, fts_tokens, tags_search)
    VALUES ('delete', old.rowid, old.fts_tokens, old.tags_search);
    INSERT INTO memories_fts(rowid, fts_tokens, tags_search)
    VALUES (new.rowid, new.fts_tokens, new.tags_search);
END;

-- ============================================================================
-- Unified Knowledge Base / RAG Chunk Store (replaces 96 MB JSON KV shards)
-- ============================================================================
CREATE TABLE IF NOT EXISTS rag_documents (
    id TEXT PRIMARY KEY,
    knowledge_base_id TEXT NOT NULL,
    title TEXT NOT NULL,
    source_path TEXT,
    mime_type TEXT,
    char_count INTEGER NOT NULL DEFAULT 0,
    chunk_count INTEGER NOT NULL DEFAULT 0,
    metadata_json TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rag_documents_kb ON rag_documents(knowledge_base_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS rag_chunks (
    id TEXT PRIMARY KEY,
    document_id TEXT NOT NULL REFERENCES rag_documents(id) ON DELETE CASCADE,
    knowledge_base_id TEXT NOT NULL,
    chunk_index INTEGER NOT NULL,
    content TEXT NOT NULL,
    fts_tokens TEXT NOT NULL,
    ngrams_json TEXT NOT NULL DEFAULT '[]',
    embedding BLOB,
    embedding_dim INTEGER,
    char_count INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rag_chunks_doc ON rag_chunks(document_id, chunk_index ASC);
CREATE INDEX IF NOT EXISTS idx_rag_chunks_kb ON rag_chunks(knowledge_base_id);
CREATE INDEX IF NOT EXISTS idx_rag_chunks_kb_dim ON rag_chunks(knowledge_base_id, embedding_dim)
    WHERE embedding IS NOT NULL;

CREATE VIRTUAL TABLE IF NOT EXISTS rag_chunks_fts USING fts5(
    fts_tokens,
    content='rag_chunks',
    content_rowid='rowid',
    tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS rag_chunks_ai AFTER INSERT ON rag_chunks BEGIN
    INSERT INTO rag_chunks_fts(rowid, fts_tokens)
    VALUES (new.rowid, new.fts_tokens);
END;

CREATE TRIGGER IF NOT EXISTS rag_chunks_ad AFTER DELETE ON rag_chunks BEGIN
    INSERT INTO rag_chunks_fts(rag_chunks_fts, rowid, fts_tokens)
    VALUES ('delete', old.rowid, old.fts_tokens);
END;

CREATE TRIGGER IF NOT EXISTS rag_chunks_au AFTER UPDATE ON rag_chunks BEGIN
    INSERT INTO rag_chunks_fts(rag_chunks_fts, rowid, fts_tokens)
    VALUES ('delete', old.rowid, old.fts_tokens);
    INSERT INTO rag_chunks_fts(rowid, fts_tokens)
    VALUES (new.rowid, new.fts_tokens);
END;

INSERT OR IGNORE INTO schema_migrations(version, applied_at)
VALUES (1, CAST(strftime('%s', 'now') AS INTEGER) * 1000);

PRAGMA user_version = 1;

COMMIT;
"#;

const MIGRATION_V2: &str = r#"
BEGIN IMMEDIATE;

CREATE TABLE IF NOT EXISTS storage_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);

INSERT OR IGNORE INTO schema_migrations(version, applied_at)
VALUES (2, CAST(strftime('%s', 'now') AS INTEGER) * 1000);

PRAGMA user_version = 2;

COMMIT;
"#;
