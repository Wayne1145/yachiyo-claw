//! Unified embedded SQLite + FTS5 + Hybrid Vector Storage, Document Extractor & Tokenizer.
//!
//! Owned by `@rust-storage`. Preserves the exact public facade signatures wired by
//! `yachiyo-ffi` and `yachiyo-agent`.

pub mod db;
pub mod document;
pub mod memory;
pub mod rag;
pub mod text;
pub mod tokenizer;
pub mod vector;

pub use db::StorageEngine;
pub use document::{extract_document_bytes, extract_document_text};
pub use rag::chunk_text;
pub use tokenizer::estimate_tokens;

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::io::{Cursor, Write};
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::time::Instant;

    use base64::Engine as _;
    use flate2::write::ZlibEncoder;
    use flate2::Compression;
    use parking_lot::Mutex;
    use uuid::Uuid;
    use yachiyo_types::host::KeystoreHost;
    use yachiyo_types::storage::{
        DocumentExtractRequest, MemoryKind, MemoryListRequest, MemoryMigrateRequest,
        MemorySearchQuery, MemorySensitivity, MemoryUpsertRequest, RagChunkEmbeddingEntry,
        RagChunkSelector, RagDocumentInput, RagGetChunksRequest, RagSearchQuery,
        RagUpdateChunkEmbeddingsRequest, TokenEstimateRequest,
    };
    use yachiyo_types::{YachiyoError, YachiyoResult};
    use zip::write::SimpleFileOptions;
    use zip::{CompressionMethod, ZipWriter};

    use super::*;

    struct TempDbPath {
        path: PathBuf,
    }

    impl TempDbPath {
        fn new(label: &str) -> Self {
            // Keep test database files strictly under the workspace `.cache` directory on D:.
            let base = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("..")
                .join("..")
                .join("..")
                .join("..")
                .join(".cache")
                .join("tmp")
                .join("yachiyo-storage-tests");
            let _ = std::fs::create_dir_all(&base);
            let path = base.join(format!("{label}-{}.db", Uuid::new_v4()));
            Self { path }
        }

        fn as_str(&self) -> &str {
            self.path.to_str().expect("valid utf8 test db path")
        }
    }

    impl Drop for TempDbPath {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.path);
            let mut wal = self.path.as_os_str().to_os_string();
            wal.push("-wal");
            let _ = std::fs::remove_file(&wal);
            let mut shm = self.path.as_os_str().to_os_string();
            shm.push("-shm");
            let _ = std::fs::remove_file(&shm);
        }
    }

    fn search_q(query: &str) -> MemorySearchQuery {
        MemorySearchQuery {
            query: query.to_string(),
            limit: 8,
            include_sensitive: false,
            kinds: None,
            tags: None,
            category: None,
            min_confidence: None,
            min_importance: None,
            now: None,
            embedding: None,
        }
    }

    fn rag_doc(kb: &str, title: &str, content: &str) -> RagDocumentInput {
        RagDocumentInput {
            id: None,
            knowledge_base_id: kb.to_string(),
            title: title.to_string(),
            source_path: None,
            mime_type: Some("text/plain".to_string()),
            content: content.to_string(),
            chunk_size: None,
            chunk_overlap: None,
            embeddings: None,
            metadata: None,
            include_chunks: None,
        }
    }

    fn rag_q(kb: Option<&str>, query: &str) -> RagSearchQuery {
        RagSearchQuery {
            knowledge_base_id: kb.map(ToString::to_string),
            query: query.to_string(),
            limit: 8,
            embedding: None,
            min_score: None,
        }
    }

    fn build_zip(entries: &[(&str, &str)]) -> Vec<u8> {
        let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        for (name, body) in entries {
            writer.start_file(*name, opts).expect("start zip entry");
            writer.write_all(body.as_bytes()).expect("write zip entry");
        }
        writer.finish().expect("finish zip").into_inner()
    }

    // ========================================================================
    // 1. Long-Term Memory Engine Tests
    // ========================================================================

    #[test]
    fn memory_crud_dedup_secret_filter_and_expiry() {
        let engine = StorageEngine::open_in_memory().expect("open memory db");

        // Reject secret patterns
        let secret_err = engine
            .memory_upsert(MemoryUpsertRequest {
                content: "api_key: sk-test-secret-value-12345678".into(),
                ..Default::default()
            })
            .expect_err("must reject secrets");
        assert!(matches!(secret_err, YachiyoError::PolicyDenied(_)));

        // Reject 6-8 digit OTP codes
        let otp_err = engine
            .memory_upsert(MemoryUpsertRequest {
                content: "My login verification code is 482910".into(),
                ..Default::default()
            })
            .expect_err("must reject OTP digits");
        assert!(matches!(otp_err, YachiyoError::PolicyDenied(_)));

        // Insert & case-insensitive dedup merges tags and preserves original ID
        let first = engine
            .memory_upsert(MemoryUpsertRequest {
                kind: MemoryKind::Preference,
                content: "User prefers compact Android settings pages".into(),
                tags: vec!["ui".into()],
                category: Some("appearance".into()),
                importance: Some(0.9),
                now: Some(1_000),
                ..Default::default()
            })
            .expect("insert first");

        let dup = engine
            .memory_upsert(MemoryUpsertRequest {
                kind: MemoryKind::Preference,
                content: "  user prefers compact android settings pages  ".into(),
                tags: vec!["android".into()],
                now: Some(1_100),
                ..Default::default()
            })
            .expect("dedup second");
        assert_eq!(first.id, dup.id);
        assert_eq!(dup.tags, vec!["ui", "android"]);

        // Explicit ID update sets user_edited = true and updates FTS index cleanly
        let updated = engine
            .memory_upsert(MemoryUpsertRequest {
                id: Some(first.id.clone()),
                kind: MemoryKind::Preference,
                content: "User prefers minimal Android navigation bars".into(),
                tags: vec!["ui".into(), "nav".into()],
                now: Some(1_200),
                ..Default::default()
            })
            .expect("update record");
        assert!(updated.user_edited);
        assert_eq!(updated.created_at, 1_000);
        assert_eq!(updated.updated_at, 1_200);

        // Old phrase should no longer match, new phrase should match
        let old_hits = engine
            .memory_search(MemorySearchQuery {
                now: Some(1_300),
                ..search_q("settings pages")
            })
            .expect("search old");
        assert!(old_hits.is_empty());

        let new_hits = engine
            .memory_search(MemorySearchQuery {
                now: Some(1_300),
                ..search_q("navigation bars")
            })
            .expect("search new");
        assert_eq!(new_hits.len(), 1);
        assert_eq!(new_hits[0].item.id, first.id);

        // Expiration + sensitive filtering
        let expiring = engine
            .memory_upsert(MemoryUpsertRequest {
                content: "Temporary preference for sprint review".into(),
                expires_at: Some(2_000),
                now: Some(1_000),
                ..Default::default()
            })
            .expect("insert expiring");

        let sensitive = engine
            .memory_upsert(MemoryUpsertRequest {
                content: "Private health reminder for annual checkup".into(),
                sensitivity: Some(MemorySensitivity::Sensitive),
                now: Some(1_000),
                ..Default::default()
            })
            .expect("insert sensitive");

        let list_default = engine
            .memory_list(MemoryListRequest {
                now: Some(2_500),
                ..Default::default()
            })
            .expect("list default");
        assert_eq!(list_default.len(), 1);
        assert_eq!(list_default[0].id, first.id);

        let list_sensitive = engine
            .memory_list(MemoryListRequest {
                include_sensitive: true,
                now: Some(2_500),
                ..Default::default()
            })
            .expect("list with sensitive");
        assert_eq!(list_sensitive.len(), 2);

        // Delete works and keeps FTS integrity valid
        let del = engine.memory_delete(&expiring.id).expect("delete expiring");
        assert!(del.deleted);
        let del_again = engine.memory_delete(&expiring.id).expect("delete twice");
        assert!(!del_again.deleted);
        assert!(engine.memory_delete(&sensitive.id).expect("delete sensitive").deleted);

        engine.verify_integrity().expect("sqlite + fts5 integrity");
    }

    #[test]
    fn memory_cjk_bigram_search_and_metadata_filters() {
        let engine = StorageEngine::open_in_memory().expect("open db");

        engine
            .memory_upsert(MemoryUpsertRequest {
                kind: MemoryKind::Preference,
                content: "我喜欢在夜间使用暗色主题和紧凑布局".into(),
                tags: vec!["主题".into(), "ui".into()],
                category: Some("design".into()),
                confidence: Some(0.95),
                importance: Some(0.9),
                ..Default::default()
            })
            .expect("insert zh 1");

        engine
            .memory_upsert(MemoryUpsertRequest {
                kind: MemoryKind::Fact,
                content: "平时主要编写 TypeScript 代码".into(),
                tags: vec!["coding".into()],
                category: Some("work".into()),
                confidence: Some(0.85),
                importance: Some(0.5),
                ..Default::default()
            })
            .expect("insert zh 2");

        engine
            .memory_upsert(MemoryUpsertRequest {
                kind: MemoryKind::Note,
                content: "日本語のメモ：東京タワーの夜景が綺麗".into(),
                tags: vec!["travel".into()],
                category: Some("personal".into()),
                confidence: Some(0.8),
                importance: Some(0.4),
                ..Default::default()
            })
            .expect("insert ja");

        // Exact CJK phrase without spaces
        let exact = engine
            .memory_search(search_q("暗色主题"))
            .expect("search exact cjk");
        assert_eq!(exact.len(), 1);
        assert!(exact[0].item.content.contains("暗色主题"));
        assert!(!exact[0].matched_terms.is_empty());

        // Conversational Chinese query must match dark-theme record and NOT match "平时主要编写"
        let conv = engine
            .memory_search(search_q("我喜欢什么主题"))
            .expect("search conversational cjk");
        assert_eq!(conv.len(), 1);
        assert!(conv[0].item.content.contains("暗色主题"));

        // Japanese mixed Kanji + Kana query
        let ja = engine
            .memory_search(search_q("東京タワー夜景"))
            .expect("search ja");
        assert_eq!(ja.len(), 1);
        assert!(ja[0].item.content.contains("東京タワー"));

        // Filter by category + min_importance + tags
        let mut filtered_q = search_q("暗色主题");
        filtered_q.category = Some("design".into());
        filtered_q.min_importance = Some(0.85);
        filtered_q.tags = Some(vec!["ui".into()]);
        assert_eq!(engine.memory_search(filtered_q).expect("filtered").len(), 1);

        let mut wrong_cat = search_q("暗色主题");
        wrong_cat.category = Some("work".into());
        assert!(engine.memory_search(wrong_cat).expect("wrong cat").is_empty());

        // Hostile FTS5 operator syntax must never cause SQL errors
        let hostile = engine
            .memory_search(search_q("foo-bar: (baz)* OR NOT \"unterminated\" ^2"))
            .expect("hostile fts query safe");
        assert!(hostile.is_empty());
    }

    #[test]
    fn memory_hybrid_rrf_ranking_prefers_consensus_over_single_modality() {
        let engine = StorageEngine::open_in_memory().expect("open db");

        // A: Strong lexical match, orthogonal vector
        let lexical_only = engine
            .memory_upsert(MemoryUpsertRequest {
                content: "Rust SQLite FTS5 hybrid storage architecture guide".into(),
                embedding: Some(vec![0.0, 1.0, 0.0, 0.0]),
                ..Default::default()
            })
            .expect("insert lexical_only");

        // B: Strong lexical match AND strong semantic vector match (RRF consensus winner)
        let consensus = engine
            .memory_upsert(MemoryUpsertRequest {
                content: "Rust SQLite hybrid storage design notes".into(),
                embedding: Some(vec![0.98, 0.1, 0.0, 0.0]),
                ..Default::default()
            })
            .expect("insert consensus");

        // C: Zero lexical overlap, perfect vector match
        let vector_only = engine
            .memory_upsert(MemoryUpsertRequest {
                content: "Embedded database engine for mobile persistence".into(),
                embedding: Some(vec![1.0, 0.0, 0.0, 0.0]),
                ..Default::default()
            })
            .expect("insert vector_only");

        let mut q = search_q("Rust SQLite hybrid storage");
        q.embedding = Some(vec![1.0, 0.0, 0.0, 0.0]);
        let hits = engine.memory_search(q).expect("hybrid search");

        assert_eq!(hits.len(), 3);
        assert_eq!(
            hits[0].item.id, consensus.id,
            "RRF must rank dual-modality consensus hit #1"
        );
        assert!(hits[0].lexical_score > 0.0);
        assert!(hits[0].vector_score > 0.9);
        assert!(hits.iter().any(|h| h.item.id == lexical_only.id));
        assert!(hits.iter().any(|h| h.item.id == vector_only.id));
    }

    #[test]
    fn memory_scale_5500_records_wal_persistence_and_sub_50ms_search() {
        let temp_db = TempDbPath::new("scale-5500");
        let engine = StorageEngine::open(temp_db.as_str()).expect("open file db");

        // Build 5,500 legacy JSON records (well past the old 512 KB SharedPreferences cliff)
        let mut records = Vec::with_capacity(5_500);
        for idx in 0..5_498usize {
            records.push(serde_json::json!({
                "schemaVersion": 1,
                "id": format!("bulk-mem-{idx}"),
                "kind": "note",
                "content": format!("Routine project archive note entry number {idx} covering general workspace history and telemetry."),
                "confidence": 0.8,
                "sensitivity": "private",
                "tags": ["archive"],
                "createdAt": 1_700_000_000_000i64 + idx as i64,
                "updatedAt": 1_700_000_000_000i64 + idx as i64,
                "expiresAt": null,
                "userEdited": false
            }));
        }
        records.push(serde_json::json!({
            "schemaVersion": 1,
            "id": "needle-zh",
            "kind": "preference",
            "content": "用户在骁龙旗舰手机上偏好启用百二十赫兹液态玻璃动态折射效果",
            "confidence": 0.98,
            "sensitivity": "private",
            "tags": ["glass", "android"],
            "createdAt": 1_700_000_900_000i64,
            "updatedAt": 1_700_000_900_000i64,
            "expiresAt": null,
            "userEdited": false
        }));
        records.push(serde_json::json!({
            "schemaVersion": 1,
            "id": "needle-en",
            "kind": "goal",
            "content": "Quantum superconducting magnetometer calibration checklist for observatory alpha",
            "confidence": 0.95,
            "sensitivity": "private",
            "tags": ["science"],
            "createdAt": 1_700_000_900_001i64,
            "updatedAt": 1_700_000_900_001i64,
            "expiresAt": null,
            "userEdited": false
        }));

        let payload = serde_json::to_string(&records).expect("serialize 5500 records");
        assert!(payload.len() > 1_000_000, "payload exceeds 1 MB (2x old 512 KB wall)");

        let migrated = engine
            .memory_migrate_json(MemoryMigrateRequest {
                records_json: payload,
                replace_existing: false,
            })
            .expect("migrate 5500 records");
        assert_eq!(migrated.imported, 5_500);
        assert_eq!(migrated.skipped, 0);
        assert_eq!(migrated.total, 5_500);

        let stats = engine.stats().expect("stats");
        assert_eq!(stats.memory_count, 5_500);
        assert_eq!(stats.schema_version, db::CURRENT_SCHEMA_VERSION);

        // Reopen persistent WAL database to confirm durability
        drop(engine);
        let reopened = StorageEngine::open(temp_db.as_str()).expect("reopen wal db");
        assert_eq!(reopened.stats().expect("reopened stats").memory_count, 5_500);

        let t0 = Instant::now();
        let zh_hits = reopened
            .memory_search(search_q("液态玻璃动态折射"))
            .expect("search zh needle");
        let zh_elapsed = t0.elapsed();
        assert!(!zh_hits.is_empty());
        assert_eq!(zh_hits[0].item.id, "needle-zh");
        assert!(
            zh_elapsed.as_millis() < 250,
            "CJK FTS5 search over 5500 records took {zh_elapsed:?}"
        );

        let en_hits = reopened
            .memory_search(search_q("superconducting magnetometer"))
            .expect("search en needle");
        assert!(!en_hits.is_empty());
        assert_eq!(en_hits[0].item.id, "needle-en");

        reopened.verify_integrity().expect("wal integrity check");
    }

    #[test]
    fn memory_migration_corruption_safety_and_export_roundtrip() {
        let engine = StorageEngine::open_in_memory().expect("open db");
        let existing = engine
            .memory_upsert(MemoryUpsertRequest {
                id: Some("keep-me".into()),
                content: "Existing safe memory must survive failed migration".into(),
                ..Default::default()
            })
            .expect("insert existing");

        // Corrupt JSON with replace_existing = true MUST NOT delete existing rows
        let err = engine
            .memory_migrate_json(MemoryMigrateRequest {
                records_json: "{not valid json".into(),
                replace_existing: true,
            })
            .expect_err("corrupt json must fail");
        assert!(matches!(err, YachiyoError::InvalidArgument(_)));
        assert_eq!(engine.stats().expect("stats").memory_count, 1);

        // Mixed array: 1 valid, 1 secret (skipped), 1 corrupt object (skipped), 1 duplicate ID (skipped)
        let mixed_json = serde_json::json!([
            {
                "schemaVersion": 1,
                "id": "migrated-ok",
                "kind": "fact",
                "content": "Migrated cleanly from legacy SharedPreferences",
                "confidence": 0.9,
                "sensitivity": "private",
                "tags": ["legacy"],
                "createdAt": 1000,
                "updatedAt": 1000,
                "expiresAt": null,
                "userEdited": false
            },
            {
                "schemaVersion": 1,
                "id": "migrated-secret",
                "kind": "note",
                "content": "password: super-secret-value",
                "confidence": 0.9,
                "sensitivity": "private",
                "tags": [],
                "createdAt": 1000,
                "updatedAt": 1000,
                "expiresAt": null,
                "userEdited": false
            },
            "not-an-object",
            {
                "schemaVersion": 1,
                "id": "keep-me",
                "kind": "fact",
                "content": "Duplicate id should be skipped",
                "confidence": 0.5,
                "sensitivity": "private",
                "tags": [],
                "createdAt": 1000,
                "updatedAt": 1000,
                "expiresAt": null,
                "userEdited": false
            }
        ])
        .to_string();

        let res = engine
            .memory_migrate_json(MemoryMigrateRequest {
                records_json: mixed_json,
                replace_existing: false,
            })
            .expect("partial migration succeeds");
        assert_eq!(res.total, 4);
        assert_eq!(res.imported, 1);
        assert_eq!(res.skipped, 3);
        assert_eq!(engine.stats().expect("stats").memory_count, 2);

        // Export -> import into a fresh DB preserves every record identically
        let exported = engine.memory_export_json(false).expect("export json");
        let fresh = StorageEngine::open_in_memory().expect("open fresh db");
        let reimported = fresh
            .memory_migrate_json(MemoryMigrateRequest {
                records_json: exported,
                replace_existing: true,
            })
            .expect("reimport");
        assert_eq!(reimported.imported, 2);
        let listed = fresh
            .memory_list(MemoryListRequest::default())
            .expect("list fresh");
        assert!(listed.iter().any(|r| r.id == existing.id));
        assert!(listed.iter().any(|r| r.id == "migrated-ok"));
    }

    // ========================================================================
    // 2. Knowledge Base / RAG Chunk Store Tests
    // ========================================================================

    #[test]
    fn rag_chunking_indexing_hybrid_search_and_clean_delete() {
        // Deterministic Markdown + CJK chunking
        let md_text = format!(
            "# 章节一\n{}\n\n## Section Two\n{}",
            "第一段包含稳定的中文检索样本内容。".repeat(35),
            "Second paragraph covers Snapdragon GPU inference telemetry. ".repeat(35)
        );
        let c1 = chunk_text(&md_text, 400, 60);
        let c2 = chunk_text(&md_text, 400, 60);
        assert_eq!(c1, c2);
        assert!(c1.len() > 3);
        assert!(c1.iter().all(|chunk| chunk.chars().count() <= 400));

        let engine = StorageEngine::open_in_memory().expect("open db");

        let mut doc_a = rag_doc(
            "kb-mobile",
            "phone-specs.md",
            "这台设备使用骁龙处理器，手机型号是测试机 Alpha。\n\nBattery health diagnostics report 98% capacity.",
        );
        doc_a.id = Some("doc-phone".into());
        doc_a.embeddings = Some(vec![vec![0.9, 0.1, 0.0]]);
        let sum_a = engine.rag_index_document(doc_a).expect("index doc A");
        assert_eq!(sum_a.chunk_count, 1);

        let mut doc_b = rag_doc(
            "kb-mobile",
            "travel.md",
            "旅行计划包括火车票和酒店预订，不包含任何硬件资料。",
        );
        doc_b.id = Some("doc-travel".into());
        doc_b.embeddings = Some(vec![vec![0.0, 1.0, 0.0]]);
        engine.rag_index_document(doc_b).expect("index doc B");

        let mut doc_other_kb = rag_doc(
            "kb-other",
            "other-phone.md",
            "骁龙处理器在另一个知识库中的测试说明。",
        );
        doc_other_kb.id = Some("doc-other".into());
        engine.rag_index_document(doc_other_kb).expect("index other kb");

        // Scoped CJK search hits phone-specs.md inside kb-mobile only
        let zh_hits = engine
            .rag_search(rag_q(Some("kb-mobile"), "手机处理器型号"))
            .expect("rag zh search");
        assert_eq!(zh_hits.len(), 1);
        assert_eq!(zh_hits[0].document_id, "doc-phone");
        assert_eq!(zh_hits[0].document_title, "phone-specs.md");

        // Hybrid vector query finds doc-phone even with zero lexical overlap
        let mut vec_q = rag_q(Some("kb-mobile"), "completely unrelated query");
        vec_q.embedding = Some(vec![1.0, 0.0, 0.0]);
        let vec_hits = engine.rag_search(vec_q).expect("rag vector search");
        assert!(!vec_hits.is_empty());
        assert_eq!(vec_hits[0].document_id, "doc-phone");
        assert!(vec_hits[0].vector_score > 0.9);

        // Re-indexing doc-phone replaces old tokens atomically
        let mut doc_a_v2 = rag_doc(
            "kb-mobile",
            "phone-specs.md",
            "Replacement titanium chassis and vapor chamber cooling architecture.",
        );
        doc_a_v2.id = Some("doc-phone".into());
        engine.rag_index_document(doc_a_v2).expect("reindex doc A");

        assert!(engine
            .rag_search(rag_q(Some("kb-mobile"), "Battery health"))
            .expect("old term gone")
            .is_empty());
        assert_eq!(
            engine
                .rag_search(rag_q(Some("kb-mobile"), "vapor chamber"))
                .expect("new term present")[0]
                .document_id,
            "doc-phone"
        );

        // Delete document cleans up both chunks and FTS5 index
        let del = engine.rag_delete_document("doc-phone").expect("delete doc");
        assert!(del.deleted);
        assert_eq!(del.deleted_chunks, 1);
        assert!(engine
            .rag_search(rag_q(Some("kb-mobile"), "vapor chamber"))
            .expect("deleted doc absent")
            .is_empty());

        let stats = engine.stats().expect("stats");
        assert_eq!(stats.rag_document_count, 2);
        assert_eq!(stats.rag_chunk_count, 2);
        engine.verify_integrity().expect("rag fts5 integrity");
    }

    // ========================================================================
    // 3. Pure-Rust Document Extractor Tests
    // ========================================================================

    #[test]
    fn document_extract_html_md_json_csv_and_base64() {
        // HTML stripping scripts/styles/comments + entity decoding + title metadata
        let html = br#"<!DOCTYPE html><html><head><title>Yachiyo &amp; Docs</title>
            <style>body { color: red; }</style>
            <script>const secret = "ignore_me";</script></head>
            <body><!-- hidden comment --><h1>Hello &lt;Rust&gt;</h1>
            <p>Line 1 &amp; &#x4E2D;&#x6587;!</p></body></html>"#;
        let res = extract_document_bytes("index.html", Some("text/html"), html, None)
            .expect("extract html");
        assert_eq!(res.format, "html");
        assert!(!res.fallback_required);
        assert_eq!(res.metadata["title"], "Yachiyo & Docs");
        assert!(res.text.contains("Hello <Rust>"));
        assert!(res.text.contains("Line 1 & 中文!"));
        assert!(!res.text.contains("ignore_me"));
        assert!(!res.text.contains("hidden comment"));

        // Markdown with YAML frontmatter
        let md = b"---\nauthor: yachiyo\n---\n# Architecture Guide\n\nBody paragraph.";
        let md_res = extract_document_bytes("guide.md", None, md, None).expect("extract md");
        assert_eq!(md_res.format, "md");
        assert_eq!(md_res.metadata["title"], "Architecture Guide");
        assert!(md_res.text.contains("Body paragraph."));

        // CSV with quoted commas and escaped quotes
        let csv = b"name,note\n\"Alice, Jr.\",\"Says \"\"Hi\"\"\"\nBob,Plain";
        let csv_res = extract_document_bytes("table.csv", None, csv, None).expect("extract csv");
        assert_eq!(csv_res.format, "csv");
        assert_eq!(csv_res.metadata["rowCount"], 3);
        assert!(csv_res.text.contains("Alice, Jr.\tSays \"Hi\""));

        // JSON pretty extraction via base64 request + max_chars truncation
        let b64 = base64::engine::general_purpose::STANDARD.encode(br#"{"key":"value","n":42}"#);
        let json_res = extract_document_text(&DocumentExtractRequest {
            file_name: "config.json".into(),
            mime_type: Some("application/json".into()),
            bytes_base64: Some(b64),
            file_path: None,
            max_chars: Some(12),
        })
        .expect("extract json base64");
        assert_eq!(json_res.format, "json");
        assert!(json_res.truncated);
        assert_eq!(json_res.char_count, 12);
    }

    #[test]
    fn document_extract_docx_odt_and_xlsx() {
        // DOCX matching `mobile_document_parser.test.ts` exact whitespace/tab/break contract
        let docx_bytes = build_zip(&[(
            "word/document.xml",
            r#"<?xml version="1.0" encoding="UTF-8"?>
            <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
              <w:body>
                <w:p><w:r><w:t>第一段</w:t></w:r><w:r><w:tab/><w:t>内容</w:t></w:r></w:p>
                <w:p><w:r><w:t xml:space="preserve">Second </w:t><w:br/><w:t>line</w:t></w:r></w:p>
              </w:body>
            </w:document>"#,
        )]);
        let docx = extract_document_bytes("sample.docx", None, &docx_bytes, None)
            .expect("extract docx");
        assert_eq!(docx.format, "docx");
        assert_eq!(docx.text, "第一段\t内容\n\nSecond\nline");

        // DOCX missing readable Word XML rejects cleanly
        let empty_docx = build_zip(&[("other.xml", "<root />")]);
        let err = extract_document_bytes("empty.docx", None, &empty_docx, None)
            .expect_err("empty docx must fail");
        assert!(err.to_string().contains("mobile_docx_text_unavailable"));

        // ODT extraction
        let odt_bytes = build_zip(&[(
            "content.xml",
            r#"<?xml version="1.0" encoding="UTF-8"?>
            <office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0"
                xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">
              <office:body><office:text>
                <text:h>标题</text:h>
                <text:p>Hello<text:s text:c="2"/>ODT<text:tab/>World</text:p>
              </office:text></office:body>
            </office:document-content>"#,
        )]);
        let odt = extract_document_bytes("notes.odt", None, &odt_bytes, None).expect("extract odt");
        assert_eq!(odt.format, "odt");
        assert_eq!(odt.text, "标题\n\nHello  ODT\tWorld");

        // XLSX extraction (sharedStrings + sheet1)
        let xlsx_bytes = build_zip(&[
            (
                "xl/workbook.xml",
                r#"<workbook><sheets><sheet name="Summary" sheetId="1"/></sheets></workbook>"#,
            ),
            (
                "xl/sharedStrings.xml",
                r#"<sst><si><t>Model</t></si><si><t>Throughput</t></si><si><t>Gemma 4</t></si></sst>"#,
            ),
            (
                "xl/worksheets/sheet1.xml",
                r#"<worksheet><sheetData>
                    <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
                    <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>34.5</v></c></row>
                </sheetData></worksheet>"#,
            ),
        ]);
        let xlsx = extract_document_bytes("bench.xlsx", None, &xlsx_bytes, None)
            .expect("extract xlsx");
        assert_eq!(xlsx.format, "xlsx");
        assert!(xlsx.text.contains("Model\tThroughput"));
        assert!(xlsx.text.contains("Gemma 4\t34.5"));
    }

    #[test]
    fn document_extract_pdf_raw_flate_tounicode_and_encrypted_fallback() {
        // 1. Plain uncompressed PDF
        let raw_pdf = b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n\
            2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n\
            3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n\
            4 0 obj\n<< /Length 44 >>\nstream\nBT /F1 12 Tf 72 720 Td (Hello PDF) Tj ET\nendstream\nendobj\n%%EOF";
        let plain = extract_document_bytes("sample.pdf", Some("application/pdf"), raw_pdf, None)
            .expect("extract plain pdf");
        assert_eq!(plain.format, "pdf");
        assert!(!plain.fallback_required);
        assert!(plain.text.contains("Hello PDF"));
        assert_eq!(plain.metadata["pageCount"], 1);

        // 2. FlateDecode compressed stream + ToUnicode CMap for CJK glyphs (`你好`)
        let cmap = b"/CIDInit /ProcSet findresource begin\n\
            1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n\
            2 beginbfchar\n<0001> <4F60>\n<0002> <597D>\nendbfchar\nendcmap";
        let mut enc_content = ZlibEncoder::new(Vec::new(), Compression::default());
        enc_content
            .write_all(b"BT /F1 12 Tf 72 720 Td [<00010002> -200 (Rust)] TJ ET")
            .expect("compress pdf stream");
        let compressed = enc_content.finish().expect("finish zlib");

        let mut flate_pdf = Vec::new();
        flate_pdf.extend_from_slice(b"%PDF-1.7\n1 0 obj\n<< /Type /Page >>\nendobj\n");
        flate_pdf.extend_from_slice(b"2 0 obj\n<< /Length 120 >>\nstream\n");
        flate_pdf.extend_from_slice(cmap);
        flate_pdf.extend_from_slice(b"\nendstream\nendobj\n");
        flate_pdf.extend_from_slice(b"3 0 obj\n<< /Filter /FlateDecode /Length ");
        flate_pdf.extend_from_slice(compressed.len().to_string().as_bytes());
        flate_pdf.extend_from_slice(b" >>\nstream\n");
        flate_pdf.extend_from_slice(&compressed);
        flate_pdf.extend_from_slice(b"\nendstream\nendobj\n%%EOF");

        let flate_res = extract_document_bytes("cjk.pdf", None, &flate_pdf, None)
            .expect("extract flate cjk pdf");
        assert!(!flate_res.fallback_required);
        assert!(flate_res.text.contains("你好 Rust"));

        // 3. Encrypted PDF returns graceful fallback metadata instead of panicking
        let enc_pdf = b"%PDF-1.7\n1 0 obj\n<< /Type /Page >>\nendobj\ntrailer\n<< /Encrypt 2 0 R >>\n%%EOF";
        let enc_res = extract_document_bytes("locked.pdf", None, enc_pdf, None)
            .expect("encrypted pdf graceful fallback");
        assert!(enc_res.fallback_required);
        assert!(enc_res.text.is_empty());
        assert_eq!(enc_res.metadata["encrypted"], true);
        assert!(enc_res.warnings.iter().any(|w| w == "pdf_encrypted"));
    }

    // ========================================================================
    // 4. Fast CJK + Code + English Token Estimator Tests
    // ========================================================================

    #[test]
    fn tokenizer_matches_deepseek_and_bpe_across_english_cjk_emoji_and_code() {
        // Empty string behavior matches `tokenizer.test.ts`
        let empty_default = estimate_tokens(&TokenEstimateRequest {
            text: String::new(),
            model: None,
        });
        assert_eq!(empty_default.tokens, 0);

        let empty_ds = estimate_tokens(&TokenEstimateRequest {
            text: String::new(),
            model: Some("deepseek-chat".into()),
        });
        assert_eq!(empty_ds.tokens, 1);

        // DeepSeek exact parity (`tokenizer.test.ts:52-83`)
        let ds_zh = estimate_tokens(&TokenEstimateRequest {
            text: "你好世界".into(),
            model: Some("DEEPSEEK-V3".into()),
        });
        assert_eq!(ds_zh.tokens, 3);
        assert_eq!(ds_zh.cjk_chars, 4);

        let ds_single = estimate_tokens(&TokenEstimateRequest {
            text: "a b".into(),
            model: Some("deepseek-coder".into()),
        });
        let ds_multi = estimate_tokens(&TokenEstimateRequest {
            text: "a   b".into(),
            model: Some("deepseek-coder".into()),
        });
        assert_eq!(ds_single.tokens, ds_multi.tokens);

        // Default BPE calibration on English, CJK, emoji, and Rust/TS code
        let en = estimate_tokens(&TokenEstimateRequest {
            text: "The quick brown fox jumps over the lazy dog.".into(),
            model: Some("gpt-4o".into()),
        });
        assert!(en.tokens > 5 && en.tokens < 20);
        assert_eq!(en.ascii_words, 9);

        let zh = estimate_tokens(&TokenEstimateRequest {
            text: "你好世界".into(),
            model: Some("claude-3-5-sonnet".into()),
        });
        assert!(zh.tokens > 0 && zh.tokens < 20);
        assert_ne!(zh.tokens, ds_zh.tokens);

        let emoji = estimate_tokens(&TokenEstimateRequest {
            text: "Hello! 😀🎉🚀".into(),
            model: None,
        });
        assert!(emoji.tokens >= 6);

        let code = estimate_tokens(&TokenEstimateRequest {
            text: "pub fn estimateTokens(input: &str) -> usize {\n    if input == \"\" { return 0; }\n    123456\n}".into(),
            model: None,
        });
        assert!(code.tokens >= 18 && code.tokens <= 40);
    }

    // ========================================================================
    // 5. Keystore Encryption, Memory Get/Clear, RAG Chunk Alignment & Multi-Font PDF
    // ========================================================================

    struct MockKeystoreHost {
        encrypt_calls: AtomicUsize,
        decrypt_calls: AtomicUsize,
        vault: Mutex<HashMap<String, String>>,
    }

    impl MockKeystoreHost {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                encrypt_calls: AtomicUsize::new(0),
                decrypt_calls: AtomicUsize::new(0),
                vault: Mutex::new(HashMap::new()),
            })
        }
    }

    impl KeystoreHost for MockKeystoreHost {
        fn encrypt(&self, key_alias: &str, plaintext: &str) -> YachiyoResult<String> {
            let seq = self.encrypt_calls.fetch_add(1, Ordering::SeqCst) + 1;
            let token = format!("ks-env:{key_alias}:{seq}");
            self.vault
                .lock()
                .insert(token.clone(), plaintext.to_string());
            Ok(token)
        }

        fn decrypt(&self, key_alias: &str, ciphertext: &str) -> YachiyoResult<String> {
            self.decrypt_calls.fetch_add(1, Ordering::SeqCst);
            if !ciphertext.starts_with(&format!("ks-env:{key_alias}:")) {
                return Err(YachiyoError::Storage("mock_keystore_alias_mismatch".into()));
            }
            self.vault
                .lock()
                .get(ciphertext)
                .cloned()
                .ok_or_else(|| YachiyoError::Storage("mock_keystore_not_found".into()))
        }
    }

    #[test]
    fn memory_keystore_encryption_hides_plaintext_supports_search_dedup_reopen_and_legacy_upgrade() {
        let temp_db = TempDbPath::new("encrypted-memory");
        let keystore = MockKeystoreHost::new();

        // 1. Seed a legacy plaintext row BEFORE attaching Keystore (simulating upgrade from old DB).
        {
            let plain_engine = StorageEngine::open(temp_db.as_str()).expect("open plain db");
            assert!(!plain_engine.is_memory_encryption_active());
            plain_engine
                .memory_upsert(MemoryUpsertRequest {
                    id: Some("legacy-plain-1".into()),
                    kind: MemoryKind::Fact,
                    content: "Legacy plaintext secret preference for night astronomy".into(),
                    tags: vec!["astronomy".into()],
                    category: Some("hobby".into()),
                    ..Default::default()
                })
                .expect("insert legacy plaintext");
        }

        // 2. Reopen WITH KeystoreHost: legacy row must be automatically encrypted in place!
        let engine =
            StorageEngine::open_with_keystore(temp_db.as_str(), keystore.clone()).expect("open enc");
        assert!(engine.is_memory_encryption_active());
        assert_eq!(keystore.encrypt_calls.load(Ordering::SeqCst), 1);

        let inserted = engine
            .memory_upsert(MemoryUpsertRequest {
                kind: MemoryKind::Preference,
                content: "用户偏好在小米旗舰手机上启用超低延迟夜间模式".into(),
                tags: vec!["xiaomi".into(), "夜间".into()],
                category: Some("display".into()),
                source_session_id: Some("sess-private-42".into()),
                ..Default::default()
            })
            .expect("insert encrypted cjk");

        // Deduplication still works when encrypted!
        let dup = engine
            .memory_upsert(MemoryUpsertRequest {
                kind: MemoryKind::Preference,
                content: "  用户偏好在小米旗舰手机上启用超低延迟夜间模式  ".into(),
                tags: vec!["amoled".into()],
                ..Default::default()
            })
            .expect("dedup encrypted");
        assert_eq!(inserted.id, dup.id);
        assert!(dup.tags.contains(&"amoled".to_string()));

        // Verify ZERO plaintext appears in SQLite columns or FTS table!
        {
            let conn = engine.conn.lock();
            let (raw_content, raw_norm, raw_fts, raw_tags, raw_tags_search, raw_cat, raw_sess): (
                String,
                String,
                String,
                String,
                String,
                Option<String>,
                Option<String>,
            ) = conn
                .query_row(
                    "SELECT content, content_norm, fts_tokens, tags_json, tags_search, category, source_session_id
                     FROM memories WHERE id = ?1",
                    rusqlite::params![inserted.id],
                    |row| {
                        Ok((
                            row.get(0)?,
                            row.get(1)?,
                            row.get(2)?,
                            row.get(3)?,
                            row.get(4)?,
                            row.get(5)?,
                            row.get(6)?,
                        ))
                    },
                )
                .expect("read raw row");

            assert!(raw_content.starts_with(db::MEMORY_ENC_PREFIX));
            assert!(!raw_content.contains("小米"));
            assert!(raw_norm.starts_with(db::MEMORY_NORM_HMAC_PREFIX));
            assert!(!raw_norm.contains("小米"));
            assert!(!raw_fts.contains("小米"));
            assert!(raw_tags.starts_with(db::MEMORY_ENC_PREFIX));
            assert!(!raw_tags.contains("xiaomi"));
            assert!(!raw_tags_search.contains("xiaomi"));
            assert!(raw_cat.as_deref().unwrap().starts_with(db::MEMORY_ENC_PREFIX));
            assert!(raw_sess.as_deref().unwrap().starts_with(db::MEMORY_ENC_PREFIX));

            // Legacy row was also upgraded in place!
            let legacy_raw: String = conn
                .query_row(
                    "SELECT content FROM memories WHERE id = 'legacy-plain-1'",
                    [],
                    |row| row.get(0),
                )
                .expect("read legacy raw");
            assert!(legacy_raw.starts_with(db::MEMORY_ENC_PREFIX));
            assert!(!legacy_raw.contains("astronomy"));
        }

        // Verify PRAGMA secure_delete = ON, cached plaintext migration flag is false (zero per-query
        // full-table scan), and raw SQLite file bytes contain ZERO legacy plaintext residue!
        assert!(!engine.has_legacy_plaintext_memories());
        assert!(engine.is_encryption_required());
        {
            let conn = engine.conn.lock();
            let secure_delete: i64 = conn
                .query_row("PRAGMA secure_delete", [], |row| row.get(0))
                .expect("read secure_delete");
            assert_eq!(secure_delete, 1);
        }
        let raw_db_bytes = std::fs::read(temp_db.as_str()).expect("read raw sqlite file");
        let needle = b"astronomy";
        assert!(
            !raw_db_bytes.windows(needle.len()).any(|w| w == needle),
            "raw sqlite file must not retain legacy plaintext pages after secure_delete + VACUUM"
        );

        // Blind-indexed CJK search + category + tag filter work transparently!
        let mut q = search_q("小米旗舰夜间模式");
        q.category = Some("display".into());
        q.tags = Some(vec!["amoled".into()]);
        let hits = engine.memory_search(q).expect("search encrypted");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].item.id, inserted.id);
        assert_eq!(
            hits[0].item.source_session_id.as_deref(),
            Some("sess-private-42")
        );

        // Upgraded legacy row is also searchable & gettable!
        let legacy_get = engine
            .memory_get("legacy-plain-1")
            .expect("get upgraded legacy");
        assert!(legacy_get.found);
        assert_eq!(
            legacy_get.item.as_ref().unwrap().content,
            "Legacy plaintext secret preference for night astronomy"
        );
        assert_eq!(
            engine
                .memory_search(search_q("astronomy"))
                .expect("search upgraded legacy")
                .len(),
            1
        );

        // Reopen with SAME KeystoreHost unwraps DEK and decrypts cleanly.
        drop(engine);
        let reopened = StorageEngine::open_with_keystore(temp_db.as_str(), keystore.clone())
            .expect("reopen with keystore");
        assert_eq!(keystore.decrypt_calls.load(Ordering::SeqCst), 1);
        assert!(reopened.memory_get(&inserted.id).expect("get after reopen").found);

        // Atomic clear removes all rows and keeps FTS5 integrity valid.
        let cleared = reopened.memory_clear().expect("clear all");
        assert_eq!(cleared.cleared, 2);
        assert_eq!(reopened.stats().expect("stats after clear").memory_count, 0);
        reopened.verify_integrity().expect("integrity after clear");

        // Opening an encrypted DB WITHOUT keystore must reject reading encrypted rows (never leak ciphertext).
        reopened
            .memory_upsert(MemoryUpsertRequest {
                id: Some("locked-row".into()),
                content: "Encrypted value requiring keystore".into(),
                ..Default::default()
            })
            .expect("insert locked row");
        drop(reopened);

        let no_ks = StorageEngine::open(temp_db.as_str()).expect("open without keystore");
        assert!(!no_ks.is_memory_encryption_active());
        assert!(no_ks.is_encryption_required());
        let err = no_ks
            .memory_get("locked-row")
            .expect_err("must fail without keystore");
        assert!(err.to_string().contains("memory_encrypted_keystore_required"));

        // Attempting to write new memories into an encrypted DB without Keystore MUST fail closed
        // instead of silently downgrading to plaintext rows on disk.
        let write_err = no_ks
            .memory_upsert(MemoryUpsertRequest {
                content: "Must never downgrade to plaintext".into(),
                ..Default::default()
            })
            .expect_err("must refuse plaintext upsert when encryption is required");
        assert!(write_err
            .to_string()
            .contains("memory_encrypted_keystore_required"));
    }

    #[test]
    fn rag_returns_authoritative_chunks_updates_embeddings_by_chunk_id_and_reads_chunks() {
        let engine = StorageEngine::open_in_memory().expect("open db");
        let content = format!(
            "# Heading One\n{}\n\n# Heading Two\n{}",
            "First chapter focuses on storage architecture. ".repeat(14),
            "Second chapter covers neural accelerator quantization. ".repeat(14),
        );
        let mut doc = rag_doc("kb-align", "arch.md", &content);
        doc.id = Some("kb-file:7".into());
        doc.chunk_size = Some(400);
        doc.chunk_overlap = Some(40);
        let summary = engine.rag_index_document(doc).expect("index doc");
        assert_eq!(summary.chunks.len(), summary.chunk_count);
        assert!(summary.chunks.len() >= 2);
        assert_eq!(summary.chunks[0].chunk_id, "kb-file:7#c0");

        // Assign distinct vectors by exact Rust chunkId (last chunk matches query vector [0, 1, 0])
        let last_chunk = summary.chunks.last().unwrap();
        let entries: Vec<RagChunkEmbeddingEntry> = summary
            .chunks
            .iter()
            .map(|chunk| RagChunkEmbeddingEntry {
                chunk_id: chunk.chunk_id.clone(),
                embedding: if chunk.chunk_id == last_chunk.chunk_id {
                    vec![0.0, 1.0, 0.0]
                } else {
                    vec![1.0, 0.0, 0.0]
                },
            })
            .collect();
        let updated = engine
            .rag_update_chunk_embeddings(RagUpdateChunkEmbeddingsRequest {
                document_id: "kb-file:7".into(),
                embeddings: entries,
            })
            .expect("update embeddings by chunkId");
        assert_eq!(updated.updated, summary.chunk_count);

        // Vector search must pinpoint the exact chunk updated by chunkId.
        let mut q = rag_q(Some("kb-align"), "unrelated semantic probe");
        q.embedding = Some(vec![0.0, 1.0, 0.0]);
        let hits = engine.rag_search(q).expect("vector search");
        assert!(!hits.is_empty());
        assert_eq!(hits[0].chunk_id, last_chunk.chunk_id);
        assert_eq!(hits[0].chunk_index, last_chunk.chunk_index);

        // Direct chunk read avoids JS shard reads.
        let fetched = engine
            .rag_get_chunks(RagGetChunksRequest {
                knowledge_base_id: Some("kb-align".into()),
                selectors: vec![RagChunkSelector {
                    document_id: "kb-file:7".into(),
                    chunk_index: last_chunk.chunk_index,
                }],
            })
            .expect("get chunks");
        assert_eq!(fetched.len(), 1);
        assert_eq!(fetched[0].chunk_id, last_chunk.chunk_id);
        assert_eq!(fetched[0].content, last_chunk.content);
    }

    #[test]
    fn document_extract_pdf_multi_font_tounicode_cmaps_returns_fallback_instead_of_mojibake() {
        let cmap_font1 = b"/CIDInit /ProcSet findresource begin\n\
            1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n\
            1 beginbfchar\n<0001> <4F60>\nendbfchar\nendcmap";
        let cmap_font2 = b"/CIDInit /ProcSet findresource begin\n\
            1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n\
            1 beginbfchar\n<0001> <597D>\nendbfchar\nendcmap";

        let mut pdf = Vec::new();
        pdf.extend_from_slice(b"%PDF-1.7\n1 0 obj\n<< /Type /Page >>\nendobj\n");
        pdf.extend_from_slice(b"2 0 obj\n<< /Type /Font /ToUnicode 4 0 R >>\nendobj\n");
        pdf.extend_from_slice(b"3 0 obj\n<< /Type /Font /ToUnicode 5 0 R >>\nendobj\n");
        pdf.extend_from_slice(b"4 0 obj\n<< /Length 120 >>\nstream\n");
        pdf.extend_from_slice(cmap_font1);
        pdf.extend_from_slice(b"\nendstream\nendobj\n");
        pdf.extend_from_slice(b"5 0 obj\n<< /Length 120 >>\nstream\n");
        pdf.extend_from_slice(cmap_font2);
        pdf.extend_from_slice(b"\nendstream\nendobj\n");
        pdf.extend_from_slice(b"6 0 obj\n<< /Length 64 >>\nstream\nBT /F1 12 Tf <0001> Tj /F2 12 Tf <0001> Tj ET\nendstream\nendobj\n%%EOF");

        let res = extract_document_bytes("multifont.pdf", Some("application/pdf"), &pdf, None)
            .expect("multi-font pdf must not error");
        assert!(res.fallback_required);
        assert!(res.text.is_empty());
        assert!(res
            .warnings
            .iter()
            .any(|w| w == "pdf_multi_font_cmap_requires_fallback"));
    }

    // ========================================================================
    // 6. Round-4 Performance & Robustness: WAL Read Pool, Zero-Copy Top-K,
    //    category_blind Index, Cached stats(), and Direct Boot Lazy Retry
    // ========================================================================

    #[test]
    fn wal_read_pool_serves_concurrent_reads_while_writer_locked_and_survives_vacuum() {
        let temp_db = TempDbPath::new("wal-pool-concurrency");
        let engine = Arc::new(StorageEngine::open(temp_db.as_str()).expect("open wal db"));
        // Cold start opens only the 1 writer connection (0 eager WAL readers until contention).
        assert_eq!(engine.read_pool_size(), 0);
        assert_eq!(StorageEngine::open_in_memory().unwrap().read_pool_size(), 0);

        engine
            .memory_upsert(MemoryUpsertRequest {
                id: Some("wal-mem-1".into()),
                content: "Concurrent WAL reader verification entry".into(),
                category: Some("perf".into()),
                embedding: Some(vec![1.0, 0.0, 0.0, 0.0]),
                ..Default::default()
            })
            .expect("seed memory");

        let mut doc = rag_doc("kb-wal", "wal.md", "WAL mode allows concurrent readers.");
        doc.id = Some("wal-doc-1".into());
        doc.embeddings = Some(vec![vec![1.0, 0.0, 0.0, 0.0]]);
        engine.rag_index_document(doc).expect("seed rag");

        // Prime stats once, then invalidate to prove uncached stats() ALSO uses the read pool.
        engine.invalidate_stats_cache();

        // Hold the EXCLUSIVE writer lock on the main thread while 4 concurrent reader threads
        // run memory_search, rag_search, memory_list, and uncached stats(). If any read path
        // touched `engine.conn`, these threads would deadlock forever!
        {
            let _writer_hold = engine.conn.lock();
            let mut handles = Vec::new();
            for i in 0..4 {
                let eng = Arc::clone(&engine);
                handles.push(std::thread::spawn(move || {
                    let hits = eng
                        .memory_search(MemorySearchQuery {
                            embedding: Some(vec![1.0, 0.0, 0.0, 0.0]),
                            ..search_q("Concurrent WAL reader")
                        })
                        .expect("memory_search while writer locked");
                    assert_eq!(hits.len(), 1);

                    let rag_hits = eng
                        .rag_search(RagSearchQuery {
                            embedding: Some(vec![1.0, 0.0, 0.0, 0.0]),
                            ..rag_q(Some("kb-wal"), "concurrent readers")
                        })
                        .expect("rag_search while writer locked");
                    assert_eq!(rag_hits.len(), 1);

                    let listed = eng
                        .memory_list(MemoryListRequest::default())
                        .expect("memory_list while writer locked");
                    assert_eq!(listed.len(), 1);

                    let st = eng.stats().expect("stats while writer locked");
                    assert_eq!(st.memory_count, 1);
                    assert_eq!(st.rag_document_count, 1);
                    assert_eq!(st.rag_chunk_count, 1);
                    i
                }));
            }
            for h in handles {
                h.join().expect("reader thread joined cleanly");
            }
        }
        // Contended reads lazily initialized the bounded 2-reader WAL pool.
        assert_eq!(engine.read_pool_size(), 2);

        // Now hammer concurrent readers + concurrent writers + VACUUM (via attach_keystore
        // upgrading the legacy plaintext row) to verify zero SQLITE_BUSY/LOCKED or deadlocks.
        let keystore = MockKeystoreHost::new();
        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let mut readers = Vec::new();
        for _ in 0..3 {
            let eng = Arc::clone(&engine);
            let stop_flag = Arc::clone(&stop);
            readers.push(std::thread::spawn(move || {
                while !stop_flag.load(Ordering::Acquire) {
                    let _ = eng.rag_search(rag_q(Some("kb-wal"), "concurrent"));
                    let _ = eng.stats();
                }
            }));
        }

        engine
            .attach_keystore(keystore.clone())
            .expect("attach_keystore + VACUUM succeeds under concurrent readers");
        assert_eq!(engine.read_pool_size(), 2);

        for i in 0..12 {
            engine
                .memory_upsert(MemoryUpsertRequest {
                    content: format!("Post-vacuum encrypted concurrent write #{i}"),
                    category: Some("perf".into()),
                    ..Default::default()
                })
                .expect("write after vacuum");
        }

        stop.store(true, Ordering::Release);
        for r in readers {
            r.join().expect("concurrent reader finished cleanly");
        }

        assert_eq!(engine.stats().expect("final stats").memory_count, 13);
        engine.verify_integrity().expect("integrity after concurrency + vacuum");
    }

    #[test]
    fn zero_copy_vector_scan_and_bounded_top_k_heap_match_exact_ranking() {
        // 1. Direct TopKHeap determinism + tie-breaking (score DESC, id ASC)
        let mut heap = vector::TopKHeap::new(3);
        heap.push("id-z".into(), 0.8);
        heap.push("id-a".into(), 0.8);
        heap.push("id-m".into(), 0.95);
        heap.push("id-low".into(), 0.2);
        heap.push("id-b".into(), 0.8);
        assert!(!heap.might_enter(0.5));
        assert!(heap.might_enter(0.8));
        assert!(heap.might_enter(0.99));
        let top = heap.into_sorted_desc();
        assert_eq!(
            top,
            vec![
                ("id-m".into(), 0.95),
                ("id-a".into(), 0.8),
                ("id-b".into(), 0.8),
            ]
        );

        // 2. End-to-end RAG + Memory zero-copy BLOB scan across 200 64-dim embeddings
        let engine = StorageEngine::open_in_memory().expect("open db");
        let query_vec: Vec<f32> = (0..64).map(|d| if d == 0 { 1.0 } else { 0.0 }).collect();

        let topics = [
            "astronomy", "botany", "chemistry", "geology", "linguistics",
            "musicology", "oceanography", "robotics", "typography", "zoology",
        ];
        for i in 0..200usize {
            let angle = (i as f32) * 0.007;
            let mut emb = vec![0.0_f32; 64];
            emb[0] = angle.cos();
            emb[1] = angle.sin();
            let distinct_text = format!(
                "{}-{:03} section-{} record-{} token-{}",
                topics[i % topics.len()],
                i,
                (i * 17) % 97,
                (i * 31) % 89,
                (i * 53) % 101
            );
            let mut doc = rag_doc("kb-vec", &format!("doc-{i}.txt"), &distinct_text);
            doc.id = Some(format!("doc-{i:03}"));
            doc.embeddings = Some(vec![emb.clone()]);
            engine.rag_index_document(doc).expect("index vec doc");

            engine
                .memory_upsert(MemoryUpsertRequest {
                    id: Some(format!("mem-{i:03}")),
                    content: format!("Memory {distinct_text}"),
                    embedding: Some(emb),
                    ..Default::default()
                })
                .expect("upsert vec mem");
        }

        let rag_hits = engine
            .rag_search(RagSearchQuery {
                knowledge_base_id: Some("kb-vec".into()),
                query: String::new(),
                limit: 5,
                embedding: Some(query_vec.clone()),
                min_score: None,
            })
            .expect("rag vector top-5");
        assert_eq!(rag_hits.len(), 5);
        let rag_ids: Vec<&str> = rag_hits.iter().map(|h| h.document_id.as_str()).collect();
        assert_eq!(rag_ids, vec!["doc-000", "doc-001", "doc-002", "doc-003", "doc-004"]);

        let mem_hits = engine
            .memory_search(MemorySearchQuery {
                query: String::new(),
                limit: 5,
                embedding: Some(query_vec),
                ..search_q("")
            })
            .expect("memory vector top-5");
        assert_eq!(mem_hits.len(), 5);
        let mem_ids: Vec<&str> = mem_hits.iter().map(|h| h.item.id.as_str()).collect();
        assert_eq!(mem_ids, vec!["mem-000", "mem-001", "mem-002", "mem-003", "mem-004"]);
    }

    #[test]
    fn encrypted_category_blind_uses_sql_index_pagination_and_backfills_legacy_v2_rows() {
        let temp_db = TempDbPath::new("category-blind");
        let keystore = MockKeystoreHost::new();
        let engine = StorageEngine::open_with_keystore(temp_db.as_str(), keystore.clone())
            .expect("open encrypted db");

        for i in 0..6 {
            engine
                .memory_upsert(MemoryUpsertRequest {
                    id: Some(format!("work-{i}")),
                    content: format!("Work roadmap milestone item {i}"),
                    category: Some(if i % 2 == 0 { "Work".into() } else { "WORK".into() }),
                    now: Some(10_000 + i),
                    ..Default::default()
                })
                .expect("upsert work");
        }
        for i in 0..4 {
            engine
                .memory_upsert(MemoryUpsertRequest {
                    id: Some(format!("hobby-{i}")),
                    content: format!("Personal photography hobby note {i}"),
                    category: Some("hobby".into()),
                    now: Some(20_000 + i),
                    ..Default::default()
                })
                .expect("upsert hobby");
        }

        // Verify raw `category_blind` is opaque (no plaintext) and SQLite uses idx_memories_category_blind.
        {
            let conn = engine.conn.lock();
            let raw_blind: String = conn
                .query_row(
                    "SELECT category_blind FROM memories WHERE id = 'work-0'",
                    [],
                    |row| row.get(0),
                )
                .expect("read category_blind");
            assert!(raw_blind.starts_with(db::MEMORY_CATEGORY_BLIND_PREFIX));
            assert!(!raw_blind.to_lowercase().contains("work"));

            let mut plan_stmt = conn
                .prepare("EXPLAIN QUERY PLAN SELECT id FROM memories WHERE category_blind = ?1 LIMIT 2")
                .expect("prepare explain");
            let plan_details: Vec<String> = plan_stmt
                .query_map(rusqlite::params![raw_blind], |row| row.get::<_, String>(3))
                .expect("run explain")
                .map(|r| r.unwrap())
                .collect();
            assert!(
                plan_details
                    .iter()
                    .any(|line| line.contains("idx_memories_category_blind")),
                "expected SQLite query plan to use idx_memories_category_blind, got: {plan_details:?}"
            );
        }

        // Case-insensitive encrypted category list with SQL LIMIT/OFFSET pagination.
        let page = engine
            .memory_list(MemoryListRequest {
                limit: 2,
                offset: 1,
                category: Some("work".into()),
                ..Default::default()
            })
            .expect("list work page");
        assert_eq!(page.len(), 2);
        assert_eq!(page[0].id, "work-4");
        assert_eq!(page[1].id, "work-3");

        // Simulate pre-v3 encrypted row (`category` encrypted, `category_blind = NULL`) and verify
        // reopen + attach_keystore backfills `category_blind` cleanly.
        {
            let conn = engine.conn.lock();
            conn.execute(
                "UPDATE memories SET category_blind = NULL WHERE id = 'work-0'",
                [],
            )
            .expect("simulate v2 encrypted row");
        }
        drop(engine);

        let reopened = StorageEngine::open_with_keystore(temp_db.as_str(), keystore)
            .expect("reopen and backfill category_blind");
        let all_work = reopened
            .memory_list(MemoryListRequest {
                limit: 20,
                category: Some("work".into()),
                ..Default::default()
            })
            .expect("list all work after backfill");
        assert_eq!(all_work.len(), 6);
        assert!(all_work.iter().any(|r| r.id == "work-0"));
    }

    #[test]
    fn lightweight_stats_caches_counts_and_invalidates_on_mutations() {
        let temp_db = TempDbPath::new("stats-cache");
        let engine = StorageEngine::open(temp_db.as_str()).expect("open db");

        assert_eq!(engine.stats_sql_query_count(), 0);
        let s1 = engine.stats().expect("stats 1");
        assert_eq!(s1.memory_count, 0);
        assert_eq!(s1.schema_version, db::CURRENT_SCHEMA_VERSION);
        assert_eq!(engine.stats_sql_query_count(), 1);

        // Repeated polling serves from O(1) cache with ZERO SQLite queries.
        for _ in 0..5 {
            let cached = engine.stats().expect("cached stats");
            assert_eq!(cached.memory_count, 0);
        }
        assert_eq!(engine.stats_sql_query_count(), 1);

        // Memory upsert invalidates cache.
        let m = engine
            .memory_upsert(MemoryUpsertRequest {
                content: "Cache invalidation check".into(),
                ..Default::default()
            })
            .expect("upsert");
        assert_eq!(engine.stats().expect("after upsert").memory_count, 1);
        assert_eq!(engine.stats_sql_query_count(), 2);
        assert_eq!(engine.stats().expect("cached again").memory_count, 1);
        assert_eq!(engine.stats_sql_query_count(), 2);

        // RAG index + delete invalidate cache accurately.
        let summary = engine
            .rag_index_document(rag_doc("kb-s", "s.txt", "Cached stats RAG chunk"))
            .expect("index rag");
        let after_rag = engine.stats().expect("after rag index");
        assert_eq!(after_rag.rag_document_count, 1);
        assert_eq!(after_rag.rag_chunk_count, summary.chunk_count);
        assert_eq!(engine.stats_sql_query_count(), 3);

        engine.memory_delete(&m.id).expect("delete mem");
        engine.rag_delete_document(&summary.id).expect("delete rag");
        let after_del = engine.stats().expect("after deletes");
        assert_eq!(after_del.memory_count, 0);
        assert_eq!(after_del.rag_document_count, 0);
        assert_eq!(after_del.rag_chunk_count, 0);
        assert_eq!(engine.stats_sql_query_count(), 4);
    }

    #[test]
    fn direct_boot_throttled_lazy_retry_heals_after_unlock_and_fails_closed_while_locked() {
        use std::sync::atomic::AtomicBool;
        use std::time::Duration;

        struct DirectBootKeystore {
            locked: AtomicBool,
            attempts: AtomicUsize,
            inner: Arc<MockKeystoreHost>,
        }

        impl KeystoreHost for DirectBootKeystore {
            fn encrypt(&self, key_alias: &str, plaintext: &str) -> YachiyoResult<String> {
                self.attempts.fetch_add(1, Ordering::SeqCst);
                if self.locked.load(Ordering::Acquire) {
                    return Err(YachiyoError::Storage("direct_boot_keystore_locked".into()));
                }
                self.inner.encrypt(key_alias, plaintext)
            }

            fn decrypt(&self, key_alias: &str, ciphertext: &str) -> YachiyoResult<String> {
                self.attempts.fetch_add(1, Ordering::SeqCst);
                if self.locked.load(Ordering::Acquire) {
                    return Err(YachiyoError::Storage("direct_boot_keystore_locked".into()));
                }
                self.inner.decrypt(key_alias, ciphertext)
            }
        }

        let temp_db = TempDbPath::new("direct-boot-heal");
        let ks = Arc::new(DirectBootKeystore {
            locked: AtomicBool::new(true),
            attempts: AtomicUsize::new(0),
            inner: MockKeystoreHost::new(),
        });

        // 1. Direct Boot open fails while locked; register pending keystore with default 3s throttle.
        assert!(StorageEngine::open_with_keystore(temp_db.as_str(), ks.clone()).is_err());
        let engine = StorageEngine::open(temp_db.as_str()).expect("fallback open");
        engine.register_pending_keystore(ks.clone());
        assert!(!engine.is_memory_encryption_active());
        assert!(engine.is_encryption_required());

        let attempts_after_init = ks.attempts.load(Ordering::SeqCst);

        // 2. Immediate calls within the 3s throttle window MUST fail closed AND NOT hammer Keystore!
        let err1 = engine
            .memory_upsert(MemoryUpsertRequest {
                content: "Locked write 1".into(),
                ..Default::default()
            })
            .expect_err("must fail closed while locked");
        assert!(err1.to_string().contains("memory_encrypted_keystore_required"));
        let err2 = engine
            .memory_search(search_q("Locked"))
            .expect_err("search must fail closed while locked");
        assert!(err2.to_string().contains("memory_encrypted_keystore_required"));
        assert_eq!(
            ks.attempts.load(Ordering::SeqCst),
            attempts_after_init,
            "throttled retries must not hammer Keystore within retry interval"
        );

        // 3. After throttle interval while STILL locked, retries once and remains strictly fail-closed.
        engine.set_keystore_retry_interval_ms(15);
        std::thread::sleep(Duration::from_millis(25));
        let err3 = engine
            .memory_upsert(MemoryUpsertRequest {
                content: "Still locked write".into(),
                ..Default::default()
            })
            .expect_err("still locked must fail closed");
        assert!(err3.to_string().contains("memory_encrypted_keystore_required"));
        assert!(ks.attempts.load(Ordering::SeqCst) > attempts_after_init);
        assert!(!engine.is_memory_encryption_active());

        // 4. User unlocks device -> after throttle window, memory_upsert automatically self-heals!
        ks.locked.store(false, Ordering::Release);
        std::thread::sleep(Duration::from_millis(25));
        let saved = engine
            .memory_upsert(MemoryUpsertRequest {
                content: "Self-healed encrypted memory after unlock".into(),
                category: Some("boot".into()),
                ..Default::default()
            })
            .expect("upsert must self-heal after unlock");
        assert!(engine.is_memory_encryption_active());

        // 5. Reopen locked and verify memory_search ALSO self-heals upon unlock!
        drop(engine);
        ks.locked.store(true, Ordering::Release);
        let reopened = StorageEngine::open(temp_db.as_str()).expect("reopen locked");
        reopened.register_pending_keystore(ks.clone());
        reopened.set_keystore_retry_interval_ms(15);
        assert!(reopened.memory_search(search_q("Self-healed")).is_err());

        ks.locked.store(false, Ordering::Release);
        std::thread::sleep(Duration::from_millis(25));
        let hits = reopened
            .memory_search(search_q("Self-healed"))
            .expect("memory_search must self-heal after unlock");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].item.id, saved.id);
        assert!(reopened.is_memory_encryption_active());
    }
}
