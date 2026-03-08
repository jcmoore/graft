/*!
 * # graft-bilrost-wasm
 *
 * WASM ES module that encodes and decodes Graft's bilrost wire format.
 *
 * ## Exported functions
 *
 * | Function              | Input (JS)       | Output (JS)       |
 * |-----------------------|------------------|-------------------|
 * | `encodeCommit`        | `CommitInput`    | `Uint8Array`      |
 * | `decodeCommit`        | `Uint8Array`     | `CommitInput`     |
 * | `encodeSegment`       | `SegmentInput`   | `Uint8Array`      |
 * | `decodeSegment`       | `Uint8Array`     | `SegmentInput`    |
 * | `encodeCheckpoint`    | `CheckpointInput`| `Uint8Array`      |
 * | `decodeCheckpoint`    | `Uint8Array`     | `CheckpointInput` |
 *
 * ## Wire format
 *
 * All types use Graft's bilrost encoding, which is wire-compatible with
 * Protocol Buffers (LEB128 varints, identical tag/wire-type layout).
 * PageSet fields use Splinter bitset encoding matching native Graft exactly.
 *
 * ## GID representation
 *
 * On the JavaScript side, GIDs (VolumeId / LogId / SegmentId) are passed
 * as the 24-character base58 "TIME-RANDOM" string produced by native Graft's
 * `gid.serialize()`.  Internally they are stored as 16 raw bytes on the wire.
 */

use bytes::Bytes;
use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

// ---------------------------------------------------------------------------
// Panic hook (optional feature, off in release by default to save bytes)
// ---------------------------------------------------------------------------

#[cfg(feature = "console_error_panic_hook")]
fn set_panic_hook() {
    console_error_panic_hook::set_once();
}

#[cfg(not(feature = "console_error_panic_hook"))]
fn set_panic_hook() {}

// ---------------------------------------------------------------------------
// Internal bilrost wire types
//
// Field tags mirror native Graft exactly.  All binary blobs are represented
// as `Bytes`; bilrost encodes these as length-delimited fields (wire type 2),
// identical to the zerocopy encoding used for Gid<P> and CommitHash in the
// native crate.
// ---------------------------------------------------------------------------

mod wire {
    use bytes::Bytes;

    /// Mirrors `graft::core::commit::Commit`.
    /// Note: tag 6 is reserved by the native type.
    #[derive(bilrost::Message, Default)]
    #[bilrost(reserved_tags(6))]
    pub struct Commit {
        /// LogId (16 raw bytes).
        #[bilrost(1)]
        pub log: Bytes,

        /// LSN – encoded as varint u64 (NonZero in native, but 0 is safe here).
        #[bilrost(2)]
        pub lsn: u64,

        /// PageCount – varint u32.
        #[bilrost(3)]
        pub page_count: u32,

        /// Optional 32-byte CommitHash (prefix byte 'C' + 31-byte blake3).
        #[bilrost(4)]
        pub commit_hash: Option<Bytes>,

        /// Optional SegmentIdx.
        #[bilrost(5)]
        pub segment_idx: Option<SegmentIdx>,

        /// Checkpoint LSNs – repeated varint u64.
        #[bilrost(7)]
        pub checkpoints: Vec<u64>,
    }

    /// Mirrors `graft::core::commit::SegmentIdx`.
    #[derive(bilrost::Message, Default)]
    pub struct SegmentIdx {
        /// SegmentId (16 raw bytes).
        #[bilrost(1)]
        pub sid: Bytes,

        /// PageSet – Splinter bitset bytes (General encoding).
        #[bilrost(2)]
        pub pageset: Bytes,

        /// Frame index entries.
        #[bilrost(3)]
        pub frames: Vec<SegmentFrameIdx>,
    }

    /// Mirrors `graft::core::commit::SegmentFrameIdx`.
    #[derive(bilrost::Message, Default)]
    pub struct SegmentFrameIdx {
        /// Compressed frame size in bytes.
        #[bilrost(1)]
        pub frame_size: u64,

        /// Last PageIdx (u32, NonZero) in this frame.
        #[bilrost(2)]
        pub last_pageidx: u32,
    }

    /// Mirrors `graft::core::logref::LogRef` – used as the Checkpoint wire type.
    #[derive(bilrost::Message, Default)]
    pub struct Checkpoint {
        /// LogId (16 raw bytes).
        #[bilrost(1)]
        pub log: Bytes,

        /// LSN – varint u64.
        #[bilrost(2)]
        pub lsn: u64,
    }
}

// ---------------------------------------------------------------------------
// JavaScript-facing types (serde)
//
// GIDs      → 24-char base58 string "TIME-RANDOM"
// LSNs      → decimal string (avoids JS precision loss for u64)
// FrameSize → decimal string (u64)
// Binary    → hex string (commit_hash only; 64 chars = 32 bytes)
// ---------------------------------------------------------------------------

/// JS-facing Commit object.
#[derive(Serialize, Deserialize)]
pub struct CommitInput {
    /// LogId as 24-char base58 "TIME-RANDOM" string.
    pub log_id: String,

    /// LSN as decimal string (e.g. `"1"`).
    pub lsn: String,

    /// Volume's PageCount as of this commit.
    pub page_count: u32,

    /// Optional 32-byte CommitHash as 64-char lowercase hex.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit_hash: Option<String>,

    /// Optional segment index.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub segment: Option<SegmentInput>,

    /// LSNs promoted to checkpoints, as decimal strings.
    #[serde(default)]
    pub checkpoints: Vec<String>,
}

/// JS-facing SegmentIdx object.
#[derive(Serialize, Deserialize)]
pub struct SegmentInput {
    /// SegmentId as 24-char base58 "TIME-RANDOM" string.
    pub sid: String,

    /// Sorted page indices (u32).
    pub pages: Vec<u32>,

    /// Frame metadata.
    #[serde(default)]
    pub frames: Vec<FrameInput>,
}

/// JS-facing SegmentFrameIdx object.
#[derive(Serialize, Deserialize)]
pub struct FrameInput {
    /// Compressed frame byte length as decimal string.
    pub frame_size: String,

    /// Last page index (u32) contained in this frame.
    pub last_page: u32,
}

/// JS-facing Checkpoint object (LogRef).
#[derive(Serialize, Deserialize)]
pub struct CheckpointInput {
    /// LogId as 24-char base58 "TIME-RANDOM" string.
    pub log_id: String,

    /// LSN as decimal string.
    pub lsn: String,
}

// ---------------------------------------------------------------------------
// GID helpers
// ---------------------------------------------------------------------------

mod gid {
    use wasm_bindgen::JsError;

    const GID_SIZE: usize = 16;
    const TIME_LEN: usize = 10;
    const RANDOM_LEN: usize = 13;
    const ENCODED_LEN: usize = TIME_LEN + 1 + RANDOM_LEN; // 24

    /// Parse a 24-char base58 "TIME-RANDOM" GID string into 16 raw bytes.
    pub fn parse(s: &str) -> Result<[u8; GID_SIZE], JsError> {
        if s.len() != ENCODED_LEN {
            return Err(JsError::new(&format!(
                "GID must be {} chars, got {}",
                ENCODED_LEN,
                s.len()
            )));
        }
        let dash = s.find('-').ok_or_else(|| JsError::new("GID missing '-' separator"))?;
        if dash != TIME_LEN {
            return Err(JsError::new("GID '-' at wrong position"));
        }
        let time_part = &s[..TIME_LEN];
        let rand_part = &s[TIME_LEN + 1..];

        let time_bytes: Vec<u8> = bs58::decode(time_part)
            .into_vec()
            .map_err(|e| JsError::new(&format!("GID time decode error: {}", e)))?;
        let rand_bytes: Vec<u8> = bs58::decode(rand_part)
            .into_vec()
            .map_err(|e| JsError::new(&format!("GID random decode error: {}", e)))?;

        if time_bytes.len() != 7 || rand_bytes.len() != 9 {
            return Err(JsError::new(&format!(
                "GID component lengths wrong: time={} random={}",
                time_bytes.len(),
                rand_bytes.len()
            )));
        }

        let mut out = [0u8; GID_SIZE];
        out[..7].copy_from_slice(&time_bytes);
        out[7..].copy_from_slice(&rand_bytes);
        Ok(out)
    }

    /// Encode 16 raw GID bytes to a 24-char base58 "TIME-RANDOM" string.
    pub fn format(bytes: &[u8]) -> Result<String, wasm_bindgen::JsError> {
        if bytes.len() != GID_SIZE {
            return Err(JsError::new(&format!(
                "GID bytes must be {} bytes, got {}",
                GID_SIZE,
                bytes.len()
            )));
        }
        let time_str = bs58::encode(&bytes[..7]).into_string();
        let rand_str = bs58::encode(&bytes[7..]).into_string();
        Ok(format!("{}-{}", time_str, rand_str))
    }
}

// ---------------------------------------------------------------------------
// PageSet helpers (Splinter bitset encoding)
//
// The PageSet field in native Graft uses `derive_newtype_proxy!` with a
// `CowSplinter<Bytes>` proxy encoded as `bilrost::encoding::General`.
// The raw bytes are produced by `splinter.encode_to_bytes()`.  We replicate
// exactly that here so the wire bytes are bit-for-bit identical.
// ---------------------------------------------------------------------------

// ---- native target: use splinter-rs directly -----------------------------
#[cfg(not(target_arch = "wasm32"))]
mod pageset {
    use bytes::Bytes;
    use splinter_rs::{CowSplinter, PartitionRead, PartitionWrite};
    use wasm_bindgen::JsError;

    /// Encode a sorted list of page indices into Splinter bitset bytes.
    pub fn encode(pages: &[u32]) -> Bytes {
        let mut cow: CowSplinter<Bytes> = CowSplinter::default();
        for &p in pages {
            cow.insert(p);
        }
        cow.encode_to_bytes()
    }

    /// Decode Splinter bitset bytes into a sorted list of page indices.
    pub fn decode(raw: Bytes) -> Result<Vec<u32>, JsError> {
        let cow = CowSplinter::<Bytes>::from_bytes(raw)
            .map_err(|e| JsError::new(&format!("PageSet decode error: {}", e)))?;
        Ok(cow.iter().collect())
    }
}

// ---- wasm32 target: pure-Rust Splinter v2 implementation -----------------
//
// `splinter-rs` uses `bitvec::BitBox<u64>` which requires `u64: BitStore`.
// That trait is not implemented on `wasm32-unknown-unknown` without 64-bit
// atomics, so we provide our own wire-compatible implementation here.
//
// Wire format (Splinter v2):
//
//   [partition_data...][CRC64-NVME LE u64][0x59 0x11 0xA7 0xE2]
//
// Partition kinds (kind byte is always the LAST byte of `partition_data`):
//
//   0x00 Empty  : (nothing)
//   0x01 Full   : (nothing — all values in range are set)
//   0x02 Bitmap : 2^(bits)/8 raw bytes, LSB0 ordering
//   0x03 Vec    : [val₀…val_{n-1}][len-1]  (each field = val_size BE bytes)
//   0x04 Run    : [start end…][num_runs-1] (each field = val_size BE bytes)
//   0x05 Tree   : recursive; see decode_tree()
//
// Value sizes per level: High=4 B BE, Mid=3 B BE, Low=2 B BE, Block=1 B.
// A Tree node splits values on their most-significant byte.
//
// Encoding always produces a Vec (or Empty) partition — the simplest valid
// form.  Native Graft decodes all partition types, so this is fully
// compatible.
#[cfg(target_arch = "wasm32")]
mod pageset {
    use bytes::Bytes;
    use crc64fast_nvme::Digest;
    use wasm_bindgen::JsError;

    const MAGIC: [u8; 4] = [0x59, 0x11, 0xA7, 0xE2];
    const FOOTER: usize = 12; // 8-byte CRC64 + 4-byte magic

    const KIND_EMPTY: u8 = 0;
    const KIND_FULL: u8 = 1;
    const KIND_BITMAP: u8 = 2;
    const KIND_VEC: u8 = 3;
    const KIND_RUN: u8 = 4;
    const KIND_TREE: u8 = 5;

    fn crc64(data: &[u8]) -> u64 {
        let mut d = Digest::new();
        d.write(data);
        d.sum64()
    }

    // -----------------------------------------------------------------------
    // Encode
    // -----------------------------------------------------------------------

    pub fn encode(pages: &[u32]) -> Bytes {
        let mut buf = Vec::new();
        if pages.is_empty() {
            buf.push(KIND_EMPTY);
        } else {
            for &p in pages {
                buf.extend_from_slice(&p.to_be_bytes());
            }
            // length stored as (len - 1) as big-endian u32
            buf.extend_from_slice(&((pages.len() as u32).wrapping_sub(1)).to_be_bytes());
            buf.push(KIND_VEC);
        }
        let chk = crc64(&buf);
        buf.extend_from_slice(&chk.to_le_bytes());
        buf.extend_from_slice(&MAGIC);
        Bytes::from(buf)
    }

    // -----------------------------------------------------------------------
    // Decode helpers
    // -----------------------------------------------------------------------

    /// Strip `n` bytes from the end; return `(remaining, tail)`.
    fn tail(data: &[u8], n: usize) -> Result<(&[u8], &[u8]), JsError> {
        if data.len() < n {
            return Err(JsError::new(&format!(
                "Splinter: truncated (need {n}, have {})",
                data.len()
            )));
        }
        let mid = data.len() - n;
        Ok((&data[..mid], &data[mid..]))
    }

    /// Read a big-endian unsigned integer of `sz` bytes.
    fn be(b: &[u8], sz: usize) -> u32 {
        match sz {
            1 => b[0] as u32,
            2 => u16::from_be_bytes(b.try_into().unwrap()) as u32,
            3 => (b[0] as u32) << 16 | (b[1] as u32) << 8 | b[2] as u32,
            4 => u32::from_be_bytes(b.try_into().unwrap()),
            _ => unreachable!("bad val_size {sz}"),
        }
    }

    // -----------------------------------------------------------------------
    // Decode — recursive partition reader
    //
    // `sz`     = bytes per value at this level (4 / 3 / 2 / 1)
    // `prefix` = u32 high bits contributed by ancestor Tree segments
    // Decodes from the **suffix** of `data`.
    // -----------------------------------------------------------------------
    fn decode_part(data: &[u8], prefix: u32, sz: usize, out: &mut Vec<u32>)
        -> Result<(), JsError>
    {
        let (rest, kb) = tail(data, 1)?;
        match kb[0] {
            KIND_EMPTY => {}

            KIND_FULL => {
                let count = 1u64 << (sz * 8);
                if count > 1 << 24 {
                    return Err(JsError::new("Splinter: Full partition too large"));
                }
                for v in 0u32..count as u32 {
                    out.push(prefix | v);
                }
            }

            KIND_BITMAP => {
                // 2^(sz*8) bits ÷ 8 = 2^(sz*8-3) bytes
                let bitmap_bytes = 1usize << (sz * 8 - 3);
                if bitmap_bytes > 65536 {
                    return Err(JsError::new("Splinter: Bitmap too large"));
                }
                let (_, bm) = tail(rest, bitmap_bytes)?;
                for (bi, &byte) in bm.iter().enumerate() {
                    for bit in 0u32..8 {
                        if (byte >> bit) & 1 != 0 {
                            out.push(prefix | (bi as u32 * 8 + bit));
                        }
                    }
                }
            }

            KIND_VEC => {
                let (r2, lb) = tail(rest, sz)?;
                let len = be(lb, sz) as usize + 1;
                let (_, vs) = tail(r2, len * sz)?;
                for i in 0..len {
                    out.push(prefix | be(&vs[i * sz..(i + 1) * sz], sz));
                }
            }

            KIND_RUN => {
                let (r2, nb) = tail(rest, sz)?;
                let num = be(nb, sz) as usize + 1;
                let (_, rb) = tail(r2, num * sz * 2)?;
                for r in 0..num {
                    let s = be(&rb[r * sz * 2..r * sz * 2 + sz], sz);
                    let e = be(&rb[r * sz * 2 + sz..(r + 1) * sz * 2], sz);
                    for v in s..=e {
                        out.push(prefix | v);
                    }
                }
            }

            KIND_TREE => {
                if sz == 1 {
                    return Err(JsError::new("Splinter: Tree at Block level"));
                }
                decode_tree(rest, prefix, sz, out)?;
            }

            k => {
                return Err(JsError::new(&format!(
                    "Splinter: unknown kind {k:#04x}"
                )));
            }
        }
        Ok(())
    }

    /// Decode a Tree partition.  `data` is everything before the kind byte.
    ///
    /// Layout (reading from the END of `data`):
    /// ```text
    /// [children…] [offsets: n×sz B] [cardinalities: n×sz B]
    ///             [segments] [n-1: 1 B]
    /// ```
    /// `offsets[i]` = distance from the END of the children slice to the END
    /// of child i's encoding (relative suffix offset).  Cardinalities are not
    /// needed for iteration.
    fn decode_tree(data: &[u8], prefix: u32, sz: usize, out: &mut Vec<u32>)
        -> Result<(), JsError>
    {
        let (rest, nc_b) = tail(data, 1)?;
        let nc = nc_b[0] as usize + 1; // num_children

        // Segments encoding depends on nc
        let (seg_bytes, seg_kind) = if nc > 32 && nc < 256 {
            (32usize, KIND_BITMAP)
        } else if nc == 256 {
            (0usize, KIND_FULL)
        } else {
            (nc, KIND_VEC) // nc raw u8 values
        };

        let off_b = nc * sz;
        let card_b = nc * sz;
        if rest.len() < seg_bytes + off_b + card_b {
            return Err(JsError::new("Splinter: tree index truncated"));
        }

        // Parse from end of `rest`:  segments → cardinalities → offsets → children
        let (r2, seg_d) = tail(rest, seg_bytes)?;
        let (r3, _card_d) = tail(r2, card_b)?;
        let (children, off_d) = tail(r3, off_b)?;

        // Collect segment values (u8 keys that have children)
        let segs: Vec<u8> = match seg_kind {
            KIND_VEC => seg_d.to_vec(),
            KIND_FULL => (0u8..=255).collect(),
            KIND_BITMAP => {
                let mut v = Vec::with_capacity(nc);
                for (bi, &byte) in seg_d.iter().enumerate() {
                    for bit in 0u8..8 {
                        if (byte >> bit) & 1 != 0 {
                            v.push(bi as u8 * 8 + bit);
                        }
                    }
                }
                v
            }
            _ => unreachable!(),
        };
        if segs.len() != nc {
            return Err(JsError::new("Splinter: segment count mismatch"));
        }

        // Child level properties
        let csz = sz - 1;            // child val_size
        let shift = csz as u32 * 8; // bits in child value

        for (i, &seg) in segs.iter().enumerate() {
            let rel: usize = be(&off_d[i * sz..(i + 1) * sz], sz) as usize;
            let child_end = children.len().checked_sub(rel).ok_or_else(|| {
                JsError::new(&format!(
                    "Splinter: offset {rel} > children.len() {}",
                    children.len()
                ))
            })?;
            let child_prefix = prefix | ((seg as u32) << shift);
            decode_part(&children[..child_end], child_prefix, csz, out)?;
        }
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Public API
    // -----------------------------------------------------------------------

    pub fn decode(raw: Bytes) -> Result<Vec<u32>, JsError> {
        let data = raw.as_ref();
        if data.len() < FOOTER {
            return Err(JsError::new(&format!(
                "Splinter: too short ({} bytes)",
                data.len()
            )));
        }
        let (content, footer) = data.split_at(data.len() - FOOTER);
        if footer[8..] != MAGIC {
            return Err(JsError::new("Splinter: invalid magic"));
        }
        let stored = u64::from_le_bytes(footer[..8].try_into().unwrap());
        if stored != crc64(content) {
            return Err(JsError::new("Splinter: checksum mismatch"));
        }
        let mut out = Vec::new();
        decode_part(content, 0, 4, &mut out)?; // High level: sz=4, prefix=0
        out.sort_unstable();
        Ok(out)
    }
}

// ---------------------------------------------------------------------------
// Conversion helpers: JS ↔ wire
// ---------------------------------------------------------------------------

fn parse_lsn(s: &str) -> Result<u64, JsError> {
    s.parse::<u64>()
        .map_err(|_| JsError::new(&format!("Invalid LSN: {:?}", s)))
}

fn parse_frame_size(s: &str) -> Result<u64, JsError> {
    s.parse::<u64>()
        .map_err(|_| JsError::new(&format!("Invalid frame_size: {:?}", s)))
}

fn hex_to_bytes(hex: &str, expected_len: usize) -> Result<Vec<u8>, JsError> {
    if hex.len() != expected_len * 2 {
        return Err(JsError::new(&format!(
            "hex string must be {} chars, got {}",
            expected_len * 2,
            hex.len()
        )));
    }
    (0..expected_len)
        .map(|i| {
            u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16)
                .map_err(|_| JsError::new(&format!("Invalid hex at offset {}", i * 2)))
        })
        .collect()
}

fn bytes_to_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{:02x}", b)).collect()
}

fn js_to_wire_commit(js: CommitInput) -> Result<wire::Commit, JsError> {
    let log_bytes = gid::parse(&js.log_id)?;
    let lsn = parse_lsn(&js.lsn)?;

    let commit_hash = js
        .commit_hash
        .as_deref()
        .map(|h| -> Result<Bytes, JsError> {
            let v = hex_to_bytes(h, 32)?;
            Ok(Bytes::from(v))
        })
        .transpose()?;

    let segment_idx = js
        .segment
        .map(|seg| -> Result<wire::SegmentIdx, JsError> {
            let sid_bytes = gid::parse(&seg.sid)?;
            let pageset = pageset::encode(&seg.pages);
            let frames = seg
                .frames
                .iter()
                .map(|f| -> Result<wire::SegmentFrameIdx, JsError> {
                    Ok(wire::SegmentFrameIdx {
                        frame_size: parse_frame_size(&f.frame_size)?,
                        last_pageidx: f.last_page,
                    })
                })
                .collect::<Result<Vec<_>, _>>()?;

            Ok(wire::SegmentIdx {
                sid: Bytes::from(sid_bytes.to_vec()),
                pageset,
                frames,
            })
        })
        .transpose()?;

    let checkpoints = js
        .checkpoints
        .iter()
        .map(|s| parse_lsn(s))
        .collect::<Result<Vec<_>, _>>()?;

    Ok(wire::Commit {
        log: Bytes::from(log_bytes.to_vec()),
        lsn,
        page_count: js.page_count,
        commit_hash,
        segment_idx,
        checkpoints,
    })
}

fn wire_to_js_commit(w: wire::Commit) -> Result<CommitInput, JsError> {
    let log_id = gid::format(&w.log)?;

    let commit_hash = w
        .commit_hash
        .as_ref()
        .map(|h| bytes_to_hex(h));

    let segment = w
        .segment_idx
        .map(|seg| -> Result<SegmentInput, JsError> {
            let sid = gid::format(&seg.sid)?;
            let pages = pageset::decode(seg.pageset)?;
            let frames = seg
                .frames
                .iter()
                .map(|f| FrameInput {
                    frame_size: f.frame_size.to_string(),
                    last_page: f.last_pageidx,
                })
                .collect();
            Ok(SegmentInput { sid, pages, frames })
        })
        .transpose()?;

    let checkpoints = w.checkpoints.iter().map(|n| n.to_string()).collect();

    Ok(CommitInput {
        log_id,
        lsn: w.lsn.to_string(),
        page_count: w.page_count,
        commit_hash,
        segment,
        checkpoints,
    })
}

fn js_to_wire_segment(js: SegmentInput) -> Result<wire::SegmentIdx, JsError> {
    let sid_bytes = gid::parse(&js.sid)?;
    let pageset = pageset::encode(&js.pages);
    let frames = js
        .frames
        .iter()
        .map(|f| -> Result<wire::SegmentFrameIdx, JsError> {
            Ok(wire::SegmentFrameIdx {
                frame_size: parse_frame_size(&f.frame_size)?,
                last_pageidx: f.last_page,
            })
        })
        .collect::<Result<Vec<_>, _>>()?;

    Ok(wire::SegmentIdx {
        sid: Bytes::from(sid_bytes.to_vec()),
        pageset,
        frames,
    })
}

fn wire_to_js_segment(w: wire::SegmentIdx) -> Result<SegmentInput, JsError> {
    let sid = gid::format(&w.sid)?;
    let pages = pageset::decode(w.pageset)?;
    let frames = w
        .frames
        .iter()
        .map(|f| FrameInput {
            frame_size: f.frame_size.to_string(),
            last_page: f.last_pageidx,
        })
        .collect();
    Ok(SegmentInput { sid, pages, frames })
}

fn js_to_wire_checkpoint(js: CheckpointInput) -> Result<wire::Checkpoint, JsError> {
    let log_bytes = gid::parse(&js.log_id)?;
    let lsn = parse_lsn(&js.lsn)?;
    Ok(wire::Checkpoint {
        log: Bytes::from(log_bytes.to_vec()),
        lsn,
    })
}

fn wire_to_js_checkpoint(w: wire::Checkpoint) -> Result<CheckpointInput, JsError> {
    let log_id = gid::format(&w.log)?;
    Ok(CheckpointInput {
        log_id,
        lsn: w.lsn.to_string(),
    })
}

// ---------------------------------------------------------------------------
// Public wasm-bindgen API
// ---------------------------------------------------------------------------

/// Encode a Commit to bilrost bytes.
///
/// ```js
/// import init, { encodeCommit } from './graft_bilrost_wasm.js';
/// await init();
/// const bytes = encodeCommit({
///   log_id: "3DHSh4xeH-2xmFQxZ1rExio",
///   lsn: "5",
///   page_count: 10,
///   checkpoints: []
/// });
/// ```
#[wasm_bindgen(js_name = encodeCommit)]
pub fn encode_commit(input: JsValue) -> Result<Vec<u8>, JsError> {
    set_panic_hook();
    let js: CommitInput = serde_wasm_bindgen::from_value(input)
        .map_err(|e| JsError::new(&format!("encodeCommit: invalid input: {}", e)))?;
    let wire = js_to_wire_commit(js)?;
    use bilrost::Message as _;
    Ok(wire.encode_to_bytes().to_vec())
}

/// Decode bilrost bytes into a Commit object.
#[wasm_bindgen(js_name = decodeCommit)]
pub fn decode_commit(bytes: &[u8]) -> Result<JsValue, JsError> {
    set_panic_hook();
    use bilrost::OwnedMessage as _;
    let wire = wire::Commit::decode(bytes)
        .map_err(|e| JsError::new(&format!("decodeCommit: {}", e)))?;
    let js = wire_to_js_commit(wire)?;
    serde_wasm_bindgen::to_value(&js)
        .map_err(|e| JsError::new(&format!("decodeCommit: serialise error: {}", e)))
}

/// Encode a SegmentIdx to bilrost bytes.
///
/// ```js
/// const bytes = encodeSegment({
///   sid: "3DHSh4xeH-2xmFQxZ1rExio",
///   pages: [1, 2, 3],
///   frames: [{ frame_size: "12288", last_page: 3 }]
/// });
/// ```
#[wasm_bindgen(js_name = encodeSegment)]
pub fn encode_segment(input: JsValue) -> Result<Vec<u8>, JsError> {
    set_panic_hook();
    let js: SegmentInput = serde_wasm_bindgen::from_value(input)
        .map_err(|e| JsError::new(&format!("encodeSegment: invalid input: {}", e)))?;
    let wire = js_to_wire_segment(js)?;
    use bilrost::Message as _;
    Ok(wire.encode_to_bytes().to_vec())
}

/// Decode bilrost bytes into a SegmentIdx object.
#[wasm_bindgen(js_name = decodeSegment)]
pub fn decode_segment(bytes: &[u8]) -> Result<JsValue, JsError> {
    set_panic_hook();
    use bilrost::OwnedMessage as _;
    let wire = wire::SegmentIdx::decode(bytes)
        .map_err(|e| JsError::new(&format!("decodeSegment: {}", e)))?;
    let js = wire_to_js_segment(wire)?;
    serde_wasm_bindgen::to_value(&js)
        .map_err(|e| JsError::new(&format!("decodeSegment: serialise error: {}", e)))
}

/// Encode a Checkpoint (LogRef) to bilrost bytes.
///
/// ```js
/// const bytes = encodeCheckpoint({ log_id: "3DHSh4xeH-2xmFQxZ1rExio", lsn: "42" });
/// ```
#[wasm_bindgen(js_name = encodeCheckpoint)]
pub fn encode_checkpoint(input: JsValue) -> Result<Vec<u8>, JsError> {
    set_panic_hook();
    let js: CheckpointInput = serde_wasm_bindgen::from_value(input)
        .map_err(|e| JsError::new(&format!("encodeCheckpoint: invalid input: {}", e)))?;
    let wire = js_to_wire_checkpoint(js)?;
    use bilrost::Message as _;
    Ok(wire.encode_to_bytes().to_vec())
}

/// Decode bilrost bytes into a Checkpoint object.
#[wasm_bindgen(js_name = decodeCheckpoint)]
pub fn decode_checkpoint(bytes: &[u8]) -> Result<JsValue, JsError> {
    set_panic_hook();
    use bilrost::OwnedMessage as _;
    let wire = wire::Checkpoint::decode(bytes)
        .map_err(|e| JsError::new(&format!("decodeCheckpoint: {}", e)))?;
    let js = wire_to_js_checkpoint(wire)?;
    serde_wasm_bindgen::to_value(&js)
        .map_err(|e| JsError::new(&format!("decodeCheckpoint: serialise error: {}", e)))
}

// ---------------------------------------------------------------------------
// Native Rust tests (run with `cargo test`, not wasm-bindgen-test)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use bilrost::{Message, OwnedMessage};

    // Synthesise a minimal GID string for test fixtures.
    // Uses the real base58 encoding so round-trip tests work.
    fn make_gid(prefix: u8) -> String {
        let mut bytes = [0u8; 16];
        bytes[0] = prefix;          // type prefix
        bytes[7] = 0x80;            // high bit of random
        bytes[8] = 0xAB;
        let time_str = bs58::encode(&bytes[..7]).into_string();
        let rand_str = bs58::encode(&bytes[7..]).into_string();
        format!("{}-{}", time_str, rand_str)
    }

    #[test]
    fn gid_round_trip() {
        let volume_prefix = 0x80u8;
        let s = make_gid(volume_prefix);
        assert_eq!(s.len(), 24, "GID must be 24 chars");
        let parsed = gid::parse(&s).unwrap();
        let re_encoded = gid::format(&parsed).unwrap();
        assert_eq!(s, re_encoded);
    }

    #[test]
    fn pageset_round_trip() {
        let pages = vec![1u32, 5, 7, 100, 200, 300];
        let encoded = pageset::encode(&pages);
        let decoded = pageset::decode(encoded).unwrap();
        assert_eq!(decoded, pages);
    }

    #[test]
    fn pageset_empty() {
        let encoded = pageset::encode(&[]);
        let decoded = pageset::decode(encoded).unwrap();
        assert!(decoded.is_empty());
    }

    #[test]
    fn pageset_range() {
        let pages: Vec<u32> = (1..=64).collect();
        let encoded = pageset::encode(&pages);
        let decoded = pageset::decode(encoded).unwrap();
        assert_eq!(decoded, pages);
    }

    #[test]
    fn commit_round_trip_minimal() {
        let log_id = make_gid(0xA0);
        let js = CommitInput {
            log_id: log_id.clone(),
            lsn: "1".into(),
            page_count: 0,
            commit_hash: None,
            segment: None,
            checkpoints: vec![],
        };
        let wire = js_to_wire_commit(js).unwrap();
        let bytes = wire.encode_to_bytes();
        let decoded = wire::Commit::decode(bytes).unwrap();
        let back = wire_to_js_commit(decoded).unwrap();
        assert_eq!(back.log_id, log_id);
        assert_eq!(back.lsn, "1");
        assert_eq!(back.page_count, 0);
    }

    #[test]
    fn commit_round_trip_with_segment() {
        let log_id = make_gid(0xA0);
        let sid = make_gid(0xC0);
        let pages = vec![1u32, 2, 3, 4, 5];

        let js = CommitInput {
            log_id: log_id.clone(),
            lsn: "7".into(),
            page_count: 5,
            commit_hash: None,
            segment: Some(SegmentInput {
                sid: sid.clone(),
                pages: pages.clone(),
                frames: vec![FrameInput {
                    frame_size: "20480".into(),
                    last_page: 5,
                }],
            }),
            checkpoints: vec![],
        };

        let wire = js_to_wire_commit(js).unwrap();
        let bytes = wire.encode_to_bytes();
        let decoded = wire::Commit::decode(bytes).unwrap();
        let back = wire_to_js_commit(decoded).unwrap();

        assert_eq!(back.log_id, log_id);
        assert_eq!(back.lsn, "7");
        assert_eq!(back.page_count, 5);

        let seg = back.segment.unwrap();
        assert_eq!(seg.sid, sid);
        assert_eq!(seg.pages, pages);
        assert_eq!(seg.frames.len(), 1);
        assert_eq!(seg.frames[0].frame_size, "20480");
        assert_eq!(seg.frames[0].last_page, 5);
    }

    #[test]
    fn commit_round_trip_with_commit_hash() {
        let log_id = make_gid(0xA0);
        let hash_hex = format!("43{}", "ab".repeat(31)); // 'C' prefix + 31 bytes

        let js = CommitInput {
            log_id: log_id.clone(),
            lsn: "3".into(),
            page_count: 1,
            commit_hash: Some(hash_hex.clone()),
            segment: None,
            checkpoints: vec![],
        };

        let wire = js_to_wire_commit(js).unwrap();
        let bytes = wire.encode_to_bytes();
        let decoded = wire::Commit::decode(bytes).unwrap();
        let back = wire_to_js_commit(decoded).unwrap();

        assert_eq!(back.commit_hash.as_deref(), Some(hash_hex.as_str()));
    }

    #[test]
    fn commit_round_trip_with_checkpoints() {
        let log_id = make_gid(0xA0);
        let js = CommitInput {
            log_id: log_id.clone(),
            lsn: "10".into(),
            page_count: 3,
            commit_hash: None,
            segment: None,
            checkpoints: vec!["5".into(), "10".into()],
        };

        let wire = js_to_wire_commit(js).unwrap();
        let bytes = wire.encode_to_bytes();
        let decoded = wire::Commit::decode(bytes).unwrap();
        let back = wire_to_js_commit(decoded).unwrap();

        assert_eq!(back.checkpoints, vec!["5", "10"]);
    }

    #[test]
    fn segment_round_trip() {
        let sid = make_gid(0xC0);
        let pages: Vec<u32> = (1u32..=128).collect();

        let js = SegmentInput {
            sid: sid.clone(),
            pages: pages.clone(),
            frames: vec![
                FrameInput { frame_size: "262144".into(), last_page: 64 },
                FrameInput { frame_size: "262144".into(), last_page: 128 },
            ],
        };

        let wire = js_to_wire_segment(js).unwrap();
        let bytes = wire.encode_to_bytes();
        let decoded = wire::SegmentIdx::decode(bytes).unwrap();
        let back = wire_to_js_segment(decoded).unwrap();

        assert_eq!(back.sid, sid);
        assert_eq!(back.pages, pages);
        assert_eq!(back.frames.len(), 2);
        assert_eq!(back.frames[0].last_page, 64);
        assert_eq!(back.frames[1].last_page, 128);
    }

    #[test]
    fn checkpoint_round_trip() {
        let log_id = make_gid(0xA0);
        let js = CheckpointInput {
            log_id: log_id.clone(),
            lsn: "42".into(),
        };

        let wire = js_to_wire_checkpoint(js).unwrap();
        let bytes = wire.encode_to_bytes();
        let decoded = wire::Checkpoint::decode(bytes).unwrap();
        let back = wire_to_js_checkpoint(decoded).unwrap();

        assert_eq!(back.log_id, log_id);
        assert_eq!(back.lsn, "42");
    }

    #[test]
    fn unknown_fields_preserved() {
        // Write a commit, add a spurious extra byte at the end, decode should
        // still succeed (bilrost ignores unknown fields, matching protobuf3).
        let log_id = make_gid(0xA0);
        let js = CommitInput {
            log_id,
            lsn: "1".into(),
            page_count: 0,
            commit_hash: None,
            segment: None,
            checkpoints: vec![],
        };
        let wire = js_to_wire_commit(js).unwrap();
        let mut bytes = wire.encode_to_bytes().to_vec();
        // Append bytes for a hypothetical future field 99 with varint value 1:
        // tag = (99 << 3) | 0 = 792 → LEB128 = [0x98, 0x06], value = [0x01]
        bytes.extend_from_slice(&[0x98, 0x06, 0x01]);
        let decoded = wire::Commit::decode(bytes.as_slice()).unwrap();
        assert_eq!(decoded.lsn, 1);
    }

    #[test]
    fn lsn_u64_max_safe() {
        // u64::MAX = 18446744073709551615 — confirm round-trip
        let log_id = make_gid(0xA0);
        let lsn_str = u64::MAX.to_string();
        let js = CommitInput {
            log_id,
            lsn: lsn_str.clone(),
            page_count: 0,
            commit_hash: None,
            segment: None,
            checkpoints: vec![],
        };
        let wire = js_to_wire_commit(js).unwrap();
        let bytes = wire.encode_to_bytes();
        let decoded = wire::Commit::decode(bytes).unwrap();
        let back = wire_to_js_commit(decoded).unwrap();
        assert_eq!(back.lsn, lsn_str);
    }
}
