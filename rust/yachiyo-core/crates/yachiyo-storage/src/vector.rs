use std::collections::HashMap;

use yachiyo_types::{YachiyoError, YachiyoResult};

/// Maximum embedding dimension allowed (matches `MemoryItemSchema` and `mobile-rag-controller.ts`).
pub const MAX_EMBEDDING_DIM: usize = 4_096;

/// Default Reciprocal Rank Fusion smoothing constant `k`.
pub const RRF_K: f64 = 60.0;

/// Validates that an embedding vector is non-empty, bounded in dimension, and finite.
pub fn validate_embedding(vec: &[f32]) -> YachiyoResult<()> {
    if vec.is_empty() {
        return Err(YachiyoError::InvalidArgument(
            "embedding_must_not_be_empty".into(),
        ));
    }
    if vec.len() > MAX_EMBEDDING_DIM {
        return Err(YachiyoError::InvalidArgument(format!(
            "embedding_dim_exceeds_limit: {}",
            vec.len()
        )));
    }
    if !vec.iter().all(|v| v.is_finite()) {
        return Err(YachiyoError::InvalidArgument(
            "embedding_contains_non_finite_value".into(),
        ));
    }
    Ok(())
}

/// Encodes a slice of `f32` values into a compact little-endian byte buffer for SQLite BLOB storage.
pub fn encode_f32_le(values: &[f32]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(values.len() * 4);
    for &v in values {
        bytes.extend_from_slice(&v.to_le_bytes());
    }
    bytes
}

/// Decodes a little-endian `f32` BLOB stored in SQLite. Returns `None` if malformed.
pub fn decode_f32_le(bytes: &[u8]) -> Option<Vec<f32>> {
    if bytes.is_empty() || !bytes.chunks_exact(4).remainder().is_empty() {
        return None;
    }
    let count = bytes.len() / 4;
    if count > MAX_EMBEDDING_DIM {
        return None;
    }
    let mut out = Vec::with_capacity(count);
    for chunk in bytes.chunks_exact(4) {
        let v = f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        if !v.is_finite() {
            return None;
        }
        out.push(v);
    }
    Some(out)
}

/// Fast cosine similarity computed directly over two `f32` slices.
/// Structured in 4-wide chunks for clean LLVM NEON / SSE auto-vectorization.
#[inline]
pub fn cosine_similarity(left: &[f32], right: &[f32]) -> f64 {
    if left.is_empty() || left.len() != right.len() {
        return 0.0;
    }

    let mut dot0 = 0.0_f64;
    let mut dot1 = 0.0_f64;
    let mut dot2 = 0.0_f64;
    let mut dot3 = 0.0_f64;

    let mut ln0 = 0.0_f64;
    let mut ln1 = 0.0_f64;
    let mut ln2 = 0.0_f64;
    let mut ln3 = 0.0_f64;

    let mut rn0 = 0.0_f64;
    let mut rn1 = 0.0_f64;
    let mut rn2 = 0.0_f64;
    let mut rn3 = 0.0_f64;

    let chunks_l = left.chunks_exact(4);
    let chunks_r = right.chunks_exact(4);
    let rem_l = chunks_l.remainder();
    let rem_r = chunks_r.remainder();

    for (a, b) in chunks_l.zip(chunks_r) {
        let (a0, a1, a2, a3) = (a[0] as f64, a[1] as f64, a[2] as f64, a[3] as f64);
        let (b0, b1, b2, b3) = (b[0] as f64, b[1] as f64, b[2] as f64, b[3] as f64);

        dot0 += a0 * b0;
        dot1 += a1 * b1;
        dot2 += a2 * b2;
        dot3 += a3 * b3;

        ln0 += a0 * a0;
        ln1 += a1 * a1;
        ln2 += a2 * a2;
        ln3 += a3 * a3;

        rn0 += b0 * b0;
        rn1 += b1 * b1;
        rn2 += b2 * b2;
        rn3 += b3 * b3;
    }

    let mut dot = (dot0 + dot1) + (dot2 + dot3);
    let mut left_norm = (ln0 + ln1) + (ln2 + ln3);
    let mut right_norm = (rn0 + rn1) + (rn2 + rn3);

    for (&a, &b) in rem_l.iter().zip(rem_r.iter()) {
        let af = a as f64;
        let bf = b as f64;
        dot += af * bf;
        left_norm += af * af;
        right_norm += bf * bf;
    }

    if left_norm <= 0.0 || right_norm <= 0.0 {
        return 0.0;
    }
    let sim = dot / (left_norm.sqrt() * right_norm.sqrt());
    if sim.is_finite() {
        sim.clamp(-1.0, 1.0)
    } else {
        0.0
    }
}

/// Computes cosine similarity directly between a query `&[f32]` and a raw little-endian
/// SQLite BLOB without allocating a temporary `Vec<f32>`.
#[inline]
pub fn cosine_similarity_le_blob(query: &[f32], blob: &[u8]) -> f64 {
    if query.is_empty() || blob.len() != query.len() * 4 {
        return 0.0;
    }

    let mut dot = 0.0_f64;
    let mut left_norm = 0.0_f64;
    let mut right_norm = 0.0_f64;

    for (&q, chunk) in query.iter().zip(blob.chunks_exact(4)) {
        let v = f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        if !v.is_finite() {
            return 0.0;
        }
        let qf = q as f64;
        let vf = v as f64;
        dot += qf * vf;
        left_norm += qf * qf;
        right_norm += vf * vf;
    }

    if left_norm <= 0.0 || right_norm <= 0.0 {
        return 0.0;
    }
    let sim = dot / (left_norm.sqrt() * right_norm.sqrt());
    if sim.is_finite() {
        sim.clamp(-1.0, 1.0)
    } else {
        0.0
    }
}

/// Fused candidate produced by Reciprocal Rank Fusion (RRF).
#[derive(Debug, Clone, PartialEq)]
pub struct RrfFusedCandidate {
    pub id: String,
    pub fused_score: f64,
    pub lexical_score: f64,
    pub vector_score: f64,
}

/// Combines ranked lexical candidates (`(id, lexical_score)` sorted best-first) and
/// ranked dense vector candidates (`(id, vector_score)` sorted best-first) using
/// Reciprocal Rank Fusion (RRF).
///
/// - When `has_query_vector == false`, returns lexical scores directly (bounded in `(0, 1]`).
/// - When `has_query_vector == true`, computes weighted RRF:
///   `rrf = w_lex / (K + rank_lex) + w_vec / (K + rank_vec)`,
///   normalized by the theoretical top-1 consensus maximum `(w_lex + w_vec) / (K + 1.0)`
///   so scores remain cleanly in `(0, 1]` while preserving strict RRF consensus ordering
///   (items ranked highly by BOTH lexical BM25 and dense cosine similarity strictly beat
///   single-modality matches).
pub fn rrf_fuse(
    lexical_ranked: &[(String, f64)],
    vector_ranked: &[(String, f64)],
    has_query_vector: bool,
    lexical_weight: f64,
    vector_weight: f64,
) -> Vec<RrfFusedCandidate> {
    if !has_query_vector {
        return lexical_ranked
            .iter()
            .filter(|(_, score)| *score > 0.0)
            .map(|(id, score)| RrfFusedCandidate {
                id: id.clone(),
                fused_score: score.clamp(0.0, 1.0),
                lexical_score: score.clamp(0.0, 1.0),
                vector_score: 0.0,
            })
            .collect();
    }

    #[derive(Default)]
    struct RrfAcc {
        lex_rank: Option<usize>,
        lex_score: f64,
        vec_rank: Option<usize>,
        vec_score: f64,
    }

    let mut map: HashMap<&str, RrfAcc> =
        HashMap::with_capacity(lexical_ranked.len() + vector_ranked.len());

    for (idx, (id, score)) in lexical_ranked.iter().enumerate() {
        if *score <= 0.0 {
            continue;
        }
        let entry = map.entry(id.as_str()).or_default();
        if entry.lex_rank.is_none() {
            entry.lex_rank = Some(idx + 1);
            entry.lex_score = score.clamp(0.0, 1.0);
        }
    }

    for (idx, (id, score)) in vector_ranked.iter().enumerate() {
        if *score <= 0.0 {
            continue;
        }
        let entry = map.entry(id.as_str()).or_default();
        if entry.vec_rank.is_none() {
            entry.vec_rank = Some(idx + 1);
            entry.vec_score = score.clamp(0.0, 1.0);
        }
    }

    let w_lex = lexical_weight.max(0.0);
    let w_vec = vector_weight.max(0.0);
    let max_rrf = (w_lex + w_vec) / (RRF_K + 1.0);
    if max_rrf <= 0.0 {
        return Vec::new();
    }

    let mut out = Vec::with_capacity(map.len());
    for (id, acc) in map {
        let lex_rrf = acc.lex_rank.map_or(0.0, |r| w_lex / (RRF_K + r as f64));
        let vec_rrf = acc.vec_rank.map_or(0.0, |r| w_vec / (RRF_K + r as f64));
        let norm_rrf = (lex_rrf + vec_rrf) / max_rrf;
        // Blend a tiny tie-breaking magnitude term (2%) so identically ranked ties
        // prefer the candidate with higher underlying BM25/cosine confidence while
        // never violating RRF consensus rank order.
        let mag_tiebreak = 0.02 * (0.5 * acc.lex_score + 0.5 * acc.vec_score);
        let fused_score = (norm_rrf * 0.98 + mag_tiebreak).clamp(0.0, 1.0);

        if fused_score > 0.0 {
            out.push(RrfFusedCandidate {
                id: id.to_string(),
                fused_score,
                lexical_score: acc.lex_score,
                vector_score: acc.vec_score,
            });
        }
    }

    out.sort_by(|a, b| {
        b.fused_score
            .total_cmp(&a.fused_score)
            .then_with(|| a.id.cmp(&b.id))
    });
    out
}
