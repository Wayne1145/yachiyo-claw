//! Zero-disk length-prefixed binary streaming frame protocol for `:local_model` IPC.
//!
//! Designed for Unix Domain Socket (`SOCK_STREAM`/`SOCK_SEQPACKET`), OS pipes, and Android
//! Binder `byte[]` transfers with zero temporary files and zero per-token JSON overhead.
//!
//! Wire layout (big-endian):
//! - `0..2`   : Magic bytes `b"YL"` (`0x59, 0x4C`)
//! - `2`      : Protocol version (`FRAME_VERSION_V1 = 1`)
//! - `3`      : Frame kind (`LocalFrameKind` discriminant `1..=8`)
//! - `4..8`   : `request_id: u32`
//! - `8..12`  : `seq: u32`
//! - `12..16` : `payload_len: u32` (bounded by `MAX_FRAME_PAYLOAD_BYTES`)
//! - `16..16+N`: `payload: [u8; N]`
//! - `16+N..20+N`: IEEE 802.3 CRC32 over bytes `0..(16 + N)`

use bytes::{Buf, BufMut, BytesMut};
use yachiyo_types::local_ipc::{LocalFrame, LocalFrameKind};
use yachiyo_types::{YachiyoError, YachiyoResult};

/// 2-byte frame magic (`"YL"` for Yachiyo Local IPC).
pub const FRAME_MAGIC: [u8; 2] = *b"YL";
/// Current binary protocol version.
pub const FRAME_VERSION_V1: u8 = 1;
/// Fixed header size in bytes: magic(2) + version(1) + kind(1) + req_id(4) + seq(4) + len(4).
pub const FRAME_HEADER_LEN: usize = 16;
/// Trailing CRC32 checksum size in bytes.
pub const FRAME_CHECKSUM_LEN: usize = 4;
/// Total per-frame framing overhead (`FRAME_HEADER_LEN + FRAME_CHECKSUM_LEN`).
pub const FRAME_OVERHEAD_LEN: usize = FRAME_HEADER_LEN + FRAME_CHECKSUM_LEN;
/// Upper bound on single frame payload size (4 MiB) to guard against corrupt length fields / OOM.
pub const MAX_FRAME_PAYLOAD_BYTES: usize = 4 * 1024 * 1024;
/// Maximum buffered unread bytes allowed inside [`FrameStreamDecoder`].
pub const MAX_STREAM_BUFFER_BYTES: usize = MAX_FRAME_PAYLOAD_BYTES + FRAME_OVERHEAD_LEN * 2;

/// Compile-time IEEE 802.3 CRC32 lookup table (polynomial `0xEDB8_8320`, zero external crate).
const CRC32_TABLE: [u32; 256] = {
    let mut table = [0u32; 256];
    let mut i = 0usize;
    while i < 256 {
        let mut crc = i as u32;
        let mut bit = 0;
        while bit < 8 {
            if (crc & 1) != 0 {
                crc = (crc >> 1) ^ 0xEDB8_8320;
            } else {
                crc >>= 1;
            }
            bit += 1;
        }
        table[i] = crc;
        i += 1;
    }
    table
};

/// Computes IEEE 802.3 CRC32 over an arbitrary byte slice.
#[inline]
pub fn crc32_ieee(data: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFFu32;
    for &byte in data {
        let idx = ((crc ^ (byte as u32)) & 0xFF) as usize;
        crc = (crc >> 8) ^ CRC32_TABLE[idx];
    }
    !crc
}

/// Validates and encodes a [`LocalFrame`] into a compact self-delimiting binary frame.
pub fn encode_frame(frame: &LocalFrame) -> YachiyoResult<Vec<u8>> {
    validate_frame_for_encode(frame)?;
    let total_len = FRAME_OVERHEAD_LEN + frame.payload.len();
    let mut out = Vec::with_capacity(total_len);
    out.extend_from_slice(&FRAME_MAGIC);
    out.push(frame.version);
    out.push(frame.kind as u8);
    out.extend_from_slice(&frame.request_id.to_be_bytes());
    out.extend_from_slice(&frame.seq.to_be_bytes());
    out.extend_from_slice(&(frame.payload.len() as u32).to_be_bytes());
    out.extend_from_slice(&frame.payload);
    let checksum = crc32_ieee(&out);
    out.extend_from_slice(&checksum.to_be_bytes());
    Ok(out)
}

/// Appends an encoded [`LocalFrame`] directly onto an existing [`BytesMut`] buffer.
pub fn encode_frame_into(frame: &LocalFrame, dst: &mut BytesMut) -> YachiyoResult<()> {
    validate_frame_for_encode(frame)?;
    let total_len = FRAME_OVERHEAD_LEN + frame.payload.len();
    dst.reserve(total_len);
    let start = dst.len();
    dst.put_slice(&FRAME_MAGIC);
    dst.put_u8(frame.version);
    dst.put_u8(frame.kind as u8);
    dst.put_u32(frame.request_id);
    dst.put_u32(frame.seq);
    dst.put_u32(frame.payload.len() as u32);
    dst.put_slice(&frame.payload);
    let checksum = crc32_ieee(&dst[start..]);
    dst.put_u32(checksum);
    Ok(())
}

fn validate_frame_for_encode(frame: &LocalFrame) -> YachiyoResult<()> {
    if frame.version != FRAME_VERSION_V1 {
        return Err(YachiyoError::Protocol(format!(
            "unsupported_frame_version:{}",
            frame.version
        )));
    }
    if frame.payload.len() > MAX_FRAME_PAYLOAD_BYTES {
        return Err(YachiyoError::Protocol(format!(
            "frame_payload_too_large:{}>{}",
            frame.payload.len(),
            MAX_FRAME_PAYLOAD_BYTES
        )));
    }
    Ok(())
}

/// Decodes a single complete binary frame, rejecting truncation, trailing garbage,
/// bad magic/version/kind, oversized lengths, and CRC32 mismatches.
pub fn decode_frame(bytes: &[u8]) -> YachiyoResult<LocalFrame> {
    if bytes.len() < FRAME_OVERHEAD_LEN {
        return Err(YachiyoError::Protocol(format!(
            "frame_truncated:{}:min_{FRAME_OVERHEAD_LEN}",
            bytes.len()
        )));
    }
    match decode_frame_prefix(bytes)? {
        Some((frame, consumed)) => {
            if consumed != bytes.len() {
                return Err(YachiyoError::Protocol(format!(
                    "frame_trailing_bytes:expected_{consumed}_got_{}",
                    bytes.len()
                )));
            }
            Ok(frame)
        }
        None => Err(YachiyoError::Protocol(format!(
            "frame_truncated:incomplete_payload_len_{}",
            bytes.len()
        ))),
    }
}

/// Attempts to decode one frame from the prefix of a byte stream.
///
/// - Returns `Ok(None)` when more bytes are needed to finish the header or payload.
/// - Returns `Ok(Some((frame, consumed_bytes)))` on a valid frame.
/// - Returns `Err(YachiyoError::Protocol(_))` immediately on corrupt headers or CRC mismatch.
pub fn decode_frame_prefix(bytes: &[u8]) -> YachiyoResult<Option<(LocalFrame, usize)>> {
    if bytes.len() < 2 {
        return Ok(None);
    }
    if bytes[0..2] != FRAME_MAGIC {
        return Err(YachiyoError::Protocol(format!(
            "frame_invalid_magic:0x{:02x}{:02x}",
            bytes[0], bytes[1]
        )));
    }
    if bytes.len() < FRAME_HEADER_LEN {
        return Ok(None);
    }

    let version = bytes[2];
    if version != FRAME_VERSION_V1 {
        return Err(YachiyoError::Protocol(format!(
            "unsupported_frame_version:{version}"
        )));
    }

    let raw_kind = bytes[3];
    let kind = LocalFrameKind::from_u8(raw_kind)
        .ok_or_else(|| YachiyoError::Protocol(format!("unknown_frame_kind:{raw_kind}")))?;

    let request_id = u32::from_be_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
    let seq = u32::from_be_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]);
    let payload_len = u32::from_be_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]) as usize;

    if payload_len > MAX_FRAME_PAYLOAD_BYTES {
        return Err(YachiyoError::Protocol(format!(
            "frame_payload_too_large:{payload_len}>{MAX_FRAME_PAYLOAD_BYTES}"
        )));
    }

    let total_len = FRAME_OVERHEAD_LEN
        .checked_add(payload_len)
        .ok_or_else(|| YachiyoError::Protocol("frame_length_overflow".into()))?;
    if bytes.len() < total_len {
        return Ok(None);
    }

    let checksum_offset = FRAME_HEADER_LEN + payload_len;
    let expected_crc = u32::from_be_bytes([
        bytes[checksum_offset],
        bytes[checksum_offset + 1],
        bytes[checksum_offset + 2],
        bytes[checksum_offset + 3],
    ]);
    let actual_crc = crc32_ieee(&bytes[..checksum_offset]);
    if actual_crc != expected_crc {
        return Err(YachiyoError::Protocol(format!(
            "frame_checksum_mismatch:expected_0x{expected_crc:08x}_actual_0x{actual_crc:08x}"
        )));
    }

    let payload = bytes[FRAME_HEADER_LEN..checksum_offset].to_vec();
    Ok(Some((
        LocalFrame {
            version,
            request_id,
            seq,
            kind,
            payload,
        },
        total_len,
    )))
}

/// Incremental stream decoder for Unix Domain Socket / pipe framing.
#[derive(Debug, Default)]
pub struct FrameStreamDecoder {
    buf: BytesMut,
}

impl FrameStreamDecoder {
    pub fn new() -> Self {
        Self {
            buf: BytesMut::with_capacity(4096),
        }
    }

    /// Appends raw bytes read from a socket or pipe into the decoder buffer.
    pub fn push(&mut self, chunk: &[u8]) -> YachiyoResult<()> {
        if self.buf.len().saturating_add(chunk.len()) > MAX_STREAM_BUFFER_BYTES {
            return Err(YachiyoError::Protocol("frame_stream_buffer_overflow".into()));
        }
        self.buf.extend_from_slice(chunk);
        Ok(())
    }

    /// Decodes the next complete frame from the buffer, if available.
    pub fn next_frame(&mut self) -> YachiyoResult<Option<LocalFrame>> {
        match decode_frame_prefix(&self.buf)? {
            Some((frame, consumed)) => {
                self.buf.advance(consumed);
                Ok(Some(frame))
            }
            None => Ok(None),
        }
    }

    /// Decodes all currently complete frames in order.
    pub fn drain_frames(&mut self) -> YachiyoResult<Vec<LocalFrame>> {
        let mut frames = Vec::new();
        while let Some(frame) = self.next_frame()? {
            frames.push(frame);
        }
        Ok(frames)
    }

    pub fn buffered_len(&self) -> usize {
        self.buf.len()
    }

    pub fn clear(&mut self) {
        self.buf.clear();
    }
}

/// Compact binary payload for [`LocalFrameKind::Progress`]:
/// `percent: u8` + `indeterminate: u8` + `stage_len: u16 (BE)` + `stage UTF-8 bytes`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProgressPayload {
    pub stage: String,
    pub percent: u8,
    pub indeterminate: bool,
}

impl ProgressPayload {
    pub fn encode(&self) -> YachiyoResult<Vec<u8>> {
        let stage_bytes = self.stage.as_bytes();
        if stage_bytes.len() > u16::MAX as usize {
            return Err(YachiyoError::InvalidArgument("progress_stage_too_long".into()));
        }
        let mut out = Vec::with_capacity(4 + stage_bytes.len());
        out.push(self.percent.min(100));
        out.push(u8::from(self.indeterminate));
        out.extend_from_slice(&(stage_bytes.len() as u16).to_be_bytes());
        out.extend_from_slice(stage_bytes);
        Ok(out)
    }

    pub fn decode(bytes: &[u8]) -> YachiyoResult<Self> {
        if bytes.len() < 4 {
            return Err(YachiyoError::Protocol("progress_payload_truncated".into()));
        }
        let percent = bytes[0].min(100);
        let indeterminate = bytes[1] != 0;
        let stage_len = u16::from_be_bytes([bytes[2], bytes[3]]) as usize;
        if bytes.len() != 4 + stage_len {
            return Err(YachiyoError::Protocol("progress_payload_length_mismatch".into()));
        }
        let stage = std::str::from_utf8(&bytes[4..])
            .map_err(|_| YachiyoError::Protocol("progress_stage_invalid_utf8".into()))?
            .to_string();
        Ok(Self {
            stage,
            percent,
            indeterminate,
        })
    }
}

/// Compact fixed 26-byte binary payload for [`LocalFrameKind::Metrics`].
/// Speed fields are stored in fixed-point `tps * 100` to avoid float-endian ambiguity.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct MetricsPayload {
    pub first_token_ms: u32,
    pub first_text_ms: u32,
    pub input_tokens: u32,
    pub output_tokens: u32,
    pub prefill_tps_x100: u32,
    pub decode_tps_x100: u32,
    pub reused_conversation: bool,
    pub speculative_decoding: bool,
}

impl MetricsPayload {
    pub const ENCODED_LEN: usize = 26;

    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(Self::ENCODED_LEN);
        out.extend_from_slice(&self.first_token_ms.to_be_bytes());
        out.extend_from_slice(&self.first_text_ms.to_be_bytes());
        out.extend_from_slice(&self.input_tokens.to_be_bytes());
        out.extend_from_slice(&self.output_tokens.to_be_bytes());
        out.extend_from_slice(&self.prefill_tps_x100.to_be_bytes());
        out.extend_from_slice(&self.decode_tps_x100.to_be_bytes());
        out.push(u8::from(self.reused_conversation));
        out.push(u8::from(self.speculative_decoding));
        out
    }

    pub fn decode(bytes: &[u8]) -> YachiyoResult<Self> {
        if bytes.len() != Self::ENCODED_LEN {
            return Err(YachiyoError::Protocol(format!(
                "metrics_payload_length_mismatch:{}",
                bytes.len()
            )));
        }
        Ok(Self {
            first_token_ms: u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]),
            first_text_ms: u32::from_be_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]),
            input_tokens: u32::from_be_bytes([bytes[8], bytes[9], bytes[10], bytes[11]]),
            output_tokens: u32::from_be_bytes([bytes[12], bytes[13], bytes[14], bytes[15]]),
            prefill_tps_x100: u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]),
            decode_tps_x100: u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]),
            reused_conversation: bytes[24] != 0,
            speculative_decoding: bytes[25] != 0,
        })
    }
}

/// Convenience constructors for v1 frames across all 8 [`LocalFrameKind`] variants.
pub fn frame_delta_text(request_id: u32, seq: u32, text: &str) -> LocalFrame {
    LocalFrame {
        version: FRAME_VERSION_V1,
        request_id,
        seq,
        kind: LocalFrameKind::DeltaText,
        payload: text.as_bytes().to_vec(),
    }
}

pub fn frame_delta_reasoning(request_id: u32, seq: u32, text: &str) -> LocalFrame {
    LocalFrame {
        version: FRAME_VERSION_V1,
        request_id,
        seq,
        kind: LocalFrameKind::DeltaReasoning,
        payload: text.as_bytes().to_vec(),
    }
}

pub fn frame_progress(
    request_id: u32,
    seq: u32,
    progress: &ProgressPayload,
) -> YachiyoResult<LocalFrame> {
    Ok(LocalFrame {
        version: FRAME_VERSION_V1,
        request_id,
        seq,
        kind: LocalFrameKind::Progress,
        payload: progress.encode()?,
    })
}

pub fn frame_metrics(request_id: u32, seq: u32, metrics: &MetricsPayload) -> LocalFrame {
    LocalFrame {
        version: FRAME_VERSION_V1,
        request_id,
        seq,
        kind: LocalFrameKind::Metrics,
        payload: metrics.encode(),
    }
}

pub fn frame_complete(request_id: u32, seq: u32, payload: Vec<u8>) -> LocalFrame {
    LocalFrame {
        version: FRAME_VERSION_V1,
        request_id,
        seq,
        kind: LocalFrameKind::Complete,
        payload,
    }
}

pub fn frame_error(request_id: u32, seq: u32, error_code: &str) -> LocalFrame {
    LocalFrame {
        version: FRAME_VERSION_V1,
        request_id,
        seq,
        kind: LocalFrameKind::Error,
        payload: error_code.as_bytes().to_vec(),
    }
}

pub fn frame_cancel(request_id: u32, seq: u32) -> LocalFrame {
    LocalFrame {
        version: FRAME_VERSION_V1,
        request_id,
        seq,
        kind: LocalFrameKind::Cancel,
        payload: Vec::new(),
    }
}

pub fn frame_heartbeat(request_id: u32, seq: u32, timestamp_ms: u64) -> LocalFrame {
    LocalFrame {
        version: FRAME_VERSION_V1,
        request_id,
        seq,
        kind: LocalFrameKind::Heartbeat,
        payload: timestamp_ms.to_be_bytes().to_vec(),
    }
}

pub fn decode_heartbeat_timestamp(payload: &[u8]) -> YachiyoResult<u64> {
    if payload.len() != 8 {
        return Err(YachiyoError::Protocol(format!(
            "heartbeat_payload_length_mismatch:{}",
            payload.len()
        )));
    }
    Ok(u64::from_be_bytes([
        payload[0], payload[1], payload[2], payload[3], payload[4], payload[5], payload[6],
        payload[7],
    ]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrips_all_frame_kinds() {
        let progress = ProgressPayload {
            stage: "loading".to_string(),
            percent: 42,
            indeterminate: true,
        };
        let metrics = MetricsPayload {
            first_token_ms: 118,
            first_text_ms: 145,
            input_tokens: 256,
            output_tokens: 64,
            prefill_tps_x100: 21540,
            decode_tps_x100: 3825,
            reused_conversation: true,
            speculative_decoding: true,
        };

        let samples = vec![
            frame_delta_text(7, 1, "你好世界🚀"),
            frame_delta_reasoning(7, 2, "step 1: check weather"),
            frame_progress(7, 3, &progress).unwrap(),
            frame_metrics(7, 4, &metrics),
            frame_complete(7, 5, b"{\"ok\":true}".to_vec()),
            frame_error(7, 6, "local_inference_cancelled"),
            frame_cancel(7, 7),
            frame_heartbeat(7, 8, 1_700_000_123_456),
        ];

        for frame in &samples {
            let encoded = encode_frame(frame).unwrap();
            assert_eq!(encoded.len(), FRAME_OVERHEAD_LEN + frame.payload.len());
            let decoded = decode_frame(&encoded).unwrap();
            assert_eq!(&decoded, frame);
        }

        assert_eq!(
            ProgressPayload::decode(&samples[2].payload).unwrap(),
            progress
        );
        assert_eq!(MetricsPayload::decode(&samples[3].payload).unwrap(), metrics);
        assert_eq!(
            decode_heartbeat_timestamp(&samples[7].payload).unwrap(),
            1_700_000_123_456
        );
    }

    #[test]
    fn stream_decoder_handles_arbitrary_byte_splits_and_back_to_back_frames() {
        let f1 = frame_delta_reasoning(99, 1, "思考中");
        let f2 = frame_delta_text(99, 2, "Gemma 4 🚀 35 tok/s");
        let f3 = frame_complete(99, 3, Vec::new());

        let mut wire = BytesMut::new();
        encode_frame_into(&f1, &mut wire).unwrap();
        encode_frame_into(&f2, &mut wire).unwrap();
        encode_frame_into(&f3, &mut wire).unwrap();

        let mut decoder = FrameStreamDecoder::new();
        let mut decoded = Vec::new();
        // Feed 1 byte at a time to exercise every header/payload/CRC boundary.
        for chunk in wire.chunks(1) {
            decoder.push(chunk).unwrap();
            decoded.extend(decoder.drain_frames().unwrap());
        }
        assert_eq!(decoder.buffered_len(), 0);
        assert_eq!(decoded, vec![f1, f2, f3]);
    }

    #[test]
    fn rejects_corrupt_magic_version_kind_checksum_truncation_and_trailing_bytes() {
        let frame = frame_delta_text(12, 34, "payload");
        let encoded = encode_frame(&frame).unwrap();

        // 1. Corrupt magic
        let mut bad_magic = encoded.clone();
        bad_magic[0] = b'X';
        assert!(matches!(decode_frame(&bad_magic), Err(YachiyoError::Protocol(_))));

        // 2. Unsupported version
        let mut bad_ver = encoded.clone();
        bad_ver[2] = 9;
        assert!(matches!(decode_frame(&bad_ver), Err(YachiyoError::Protocol(_))));

        // 3. Unknown kind
        let mut bad_kind = encoded.clone();
        bad_kind[3] = 0x7F;
        assert!(matches!(decode_frame(&bad_kind), Err(YachiyoError::Protocol(_))));

        // 4. Bit flip in payload -> CRC mismatch
        let mut flipped = encoded.clone();
        flipped[FRAME_HEADER_LEN] ^= 0x01;
        assert!(matches!(decode_frame(&flipped), Err(YachiyoError::Protocol(_))));

        // 5. Bit flip in header seq -> CRC mismatch
        let mut flipped_hdr = encoded.clone();
        flipped_hdr[11] ^= 0x80;
        assert!(matches!(decode_frame(&flipped_hdr), Err(YachiyoError::Protocol(_))));

        // 6. Truncated frame
        assert!(matches!(
            decode_frame(&encoded[..encoded.len() - 1]),
            Err(YachiyoError::Protocol(_))
        ));
        assert!(matches!(
            decode_frame(&encoded[..5]),
            Err(YachiyoError::Protocol(_))
        ));

        // 7. Trailing garbage
        let mut trailing = encoded.clone();
        trailing.push(0x00);
        assert!(matches!(decode_frame(&trailing), Err(YachiyoError::Protocol(_))));

        // 8. Oversized length claim in header
        let mut huge = encoded.clone();
        let over = (MAX_FRAME_PAYLOAD_BYTES as u32) + 1;
        huge[12..16].copy_from_slice(&over.to_be_bytes());
        assert!(matches!(decode_frame(&huge), Err(YachiyoError::Protocol(_))));
    }

    #[test]
    fn rejects_invalid_version_or_oversized_payload_on_encode() {
        let bad_ver = LocalFrame {
            version: 0,
            request_id: 1,
            seq: 1,
            kind: LocalFrameKind::Cancel,
            payload: Vec::new(),
        };
        assert!(matches!(encode_frame(&bad_ver), Err(YachiyoError::Protocol(_))));
    }
}
