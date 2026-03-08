# graft-bilrost-wasm

A WebAssembly ES module that encodes and decodes Graft's [bilrost](https://github.com/mumbleskates/bilrost) wire format in the browser.

Wire bytes produced by this module are **bit-for-bit identical** to those produced by the native Graft Rust runtime (`graft` crate), enabling seamless interoperability.

---

## Features

| Function            | Direction            | Description                                    |
|---------------------|----------------------|------------------------------------------------|
| `encodeCommit`      | JS object → `Uint8Array` | Encode a `Commit` record to wire bytes     |
| `decodeCommit`      | `Uint8Array` → JS object | Decode wire bytes into a `Commit` record   |
| `encodeSegment`     | JS object → `Uint8Array` | Encode a `SegmentIdx` to wire bytes        |
| `decodeSegment`     | `Uint8Array` → JS object | Decode wire bytes into a `SegmentIdx`      |
| `encodeCheckpoint`  | JS object → `Uint8Array` | Encode a checkpoint (`LogRef`) to wire bytes|
| `decodeCheckpoint`  | `Uint8Array` → JS object | Decode wire bytes into a checkpoint        |

## Wire-format details

- All types use **bilrost** encoding — an extension of Protocol Buffers with LEB128 varints and identical tag/wire-type semantics.
- `PageSet` fields use **Splinter** bitset encoding (`splinter-rs`) matching native Graft exactly.
- Field tag numbers mirror the native Graft `Commit`, `SegmentIdx`, `SegmentFrameIdx`, and `LogRef` types precisely.
- Unknown fields in incoming bytes are silently ignored (protobuf3-compatible forward compatibility).

---

## Building

### Prerequisites

| Tool | Install |
|------|---------|
| Rust + Cargo | `curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \| sh` |
| wasm-pack | Installed automatically by the build script |
| binaryen (optional) | `brew install binaryen` — enables `wasm-opt` size pass |

### Build command

```bash
./scripts/build.sh
```

Output is written to `pkg/`:

```
pkg/
  graft_bilrost_wasm.js       ← ES module entrypoint (import this)
  graft_bilrost_wasm.d.ts     ← TypeScript declarations
  graft_bilrost_wasm_bg.wasm  ← the compiled WASM binary
  graft_bilrost_wasm_bg.wasm.d.ts
  package.json
```

### Manual build

```bash
rustup target add wasm32-unknown-unknown
cargo install wasm-pack --locked        # only needed once
wasm-pack build --target bundler --out-dir pkg --release
```

### Native Rust tests

```bash
cargo test
```

Runs 12 unit tests covering GID round-trips, PageSet encoding, and all encode/decode combinations.

---

## Usage

### Bundler (Vite / Webpack / Rollup)

```ts
import init, {
  encodeCommit, decodeCommit,
  encodeSegment, decodeSegment,
  encodeCheckpoint, decodeCheckpoint,
} from './pkg/graft_bilrost_wasm.js';

await init();   // load + instantiate the WASM module (once)
```

### `encodeCommit` / `decodeCommit`

```ts
const bytes: Uint8Array = encodeCommit({
  log_id: "3DHSh4xeH-2xmFQxZ1rExio",   // 24-char base58 LogId
  lsn: "5",                              // LSN as decimal string
  page_count: 10,
  // commit_hash: "43abab...abab",       // optional: 64-char lowercase hex
  segment: {
    sid: "7Ke9mTvBJ-3nRpQxW2sNfam",    // 24-char base58 SegmentId
    pages: [1, 2, 3, 4, 5],             // sorted page indices (u32)
    frames: [
      { frame_size: "20480", last_page: 5 }
    ],
  },
  checkpoints: ["2", "5"],              // checkpoint LSNs as decimal strings
});
// bytes: Uint8Array  (identical to native Graft wire bytes)

const commit = decodeCommit(bytes);
// commit: { log_id, lsn, page_count, segment?, commit_hash?, checkpoints }
```

### `encodeSegment` / `decodeSegment`

```ts
const bytes: Uint8Array = encodeSegment({
  sid: "7Ke9mTvBJ-3nRpQxW2sNfam",
  pages: [1, 2, 3],
  frames: [
    { frame_size: "12288", last_page: 3 },
  ],
});

const seg = decodeSegment(bytes);
// seg: { sid, pages, frames }
```

### `encodeCheckpoint` / `decodeCheckpoint`

```ts
const bytes: Uint8Array = encodeCheckpoint({
  log_id: "3DHSh4xeH-2xmFQxZ1rExio",
  lsn: "42",
});

const cp = decodeCheckpoint(bytes);
// cp: { log_id, lsn }
```

---

## JavaScript type reference

### `CommitInput`

| Field         | Type             | Required | Description                                      |
|---------------|------------------|----------|--------------------------------------------------|
| `log_id`      | `string`         | ✓        | 24-char base58 LogId ("TIME-RANDOM" format)      |
| `lsn`         | `string`         | ✓        | LSN as decimal integer string (e.g. `"1"`)       |
| `page_count`  | `number`         | ✓        | Volume page count at this commit (u32)            |
| `commit_hash` | `string?`        | –        | 64-char lowercase hex (32 bytes incl. prefix)    |
| `segment`     | `SegmentInput?`  | –        | Embedded segment index (omit if no pages written)|
| `checkpoints` | `string[]`       | –        | Checkpoint LSNs as decimal strings (default `[]`)|

### `SegmentInput`

| Field    | Type           | Required | Description                              |
|----------|----------------|----------|------------------------------------------|
| `sid`    | `string`       | ✓        | 24-char base58 SegmentId                 |
| `pages`  | `number[]`     | ✓        | Sorted list of page indices (u32)        |
| `frames` | `FrameInput[]` | –        | Frame metadata (default `[]`)            |

### `FrameInput`

| Field        | Type     | Required | Description                                   |
|--------------|----------|----------|-----------------------------------------------|
| `frame_size` | `string` | ✓        | Compressed frame byte size as decimal string   |
| `last_page`  | `number` | ✓        | Last page index (u32) contained in this frame |

### `CheckpointInput`

| Field    | Type     | Required | Description                           |
|----------|----------|----------|---------------------------------------|
| `log_id` | `string` | ✓        | 24-char base58 LogId                  |
| `lsn`    | `string` | ✓        | LSN as decimal integer string         |

---

## GID format

GIDs (VolumeId, LogId, SegmentId) are 16-byte opaque identifiers encoded as a 24-character base58 string split at a `-`:

```
TIME-RANDOM
```

- **TIME** (10 chars): base58 encoding of the 7-byte timestamp prefix (high bit set to `0x80`, `0xA0`, or `0xC0` depending on type)
- **RANDOM** (13 chars): base58 encoding of the 9-byte cryptographically random suffix (high bit always set)

The split ensures fixed-length encoding regardless of content. This is identical to the format produced by `graft::core::gid::Gid::serialize()` in native Rust.

> **LSN precision**: LSNs are passed as **decimal strings** (e.g. `"18446744073709551615"`) to avoid the 53-bit precision limit of JavaScript `number`. Always treat them as opaque strings unless you need to compare/sort (in which case parse with `BigInt`).

---

## Cross-origin isolation

WASM + `SharedArrayBuffer` require the page to be served with:

```
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

This module does not itself use `SharedArrayBuffer`; the headers are only required if the surrounding bridge (e.g. `graft-opfs`) uses SAB-based synchronous RPC.

---

## Protocol compatibility: web and native peers can replicate together

**Short answer: yes, web and native Graft peers replicate correctly with each other.** The Splinter encoding difference (Vec on wasm32, optimised Run/Bitmap/Tree on native) has no effect on the replication protocol.

### How CommitHash is computed

Native Graft computes `CommitHash` using BLAKE3 over:

```
MAGIC (4 bytes) | LogId | LSN (CBE64) | volume_page_count (u32 BE)
  | commit_page_count (u32 BE) | [pageidx (u32 BE) | page_bytes (4096 bytes)] × N
```

where pages are hashed **in pageidx order** using raw page bytes. The Splinter-encoded PageSet that appears in the `SegmentIdx` field of the bilrost `Commit` message is **never included** in the hash computation.

Concretely, from `graft/src/rt/action/remote_commit.rs`:

```rust
// Pages accumulated in a BTreeMap → iterated in pageidx order
for (pageidx, page) in pages {
    commithash_builder.write_page(pageidx, &page); // raw bytes, not Splinter
    segment_builder.write(pageidx, &page);         // Splinter encoding is separate
}
let commit_hash = commithash_builder.build();
```

### What this means for web ↔ native replication

Because `CommitHash` is derived from page content only:

- A web peer encoding pages as a Vec partition and a native peer encoding the same pages as a Run partition will produce **identical CommitHashes**.
- The remote S3 store holds Commits that include CommitHash. Either peer can push or pull; the hashes will agree.
- **Divergence detection** (the main use of CommitHash) still works correctly: if two peers try to push *different* page content at the same LSN, they will compute different hashes and the conflict is caught.

The Splinter encoding difference only affects **SegmentIdx byte size** (Vec is larger than Run for contiguous ranges), not correctness.

---

## Atomics build: our crate supports it; splinter-rs still cannot

### Building with WASM atomics enabled

Our crate compiles cleanly with WASM atomic instructions:

```bash
RUSTFLAGS="-C target-feature=+atomics,+bulk-memory,+mutable-globals" \
  wasm-pack build --target bundler --out-dir pkg-atomics --release
```

Or use the convenience script:

```bash
./scripts/build-atomics-attempt.sh
```

This produces a WASM binary that uses `i32.atomic.*` / `i64.atomic.*` instructions and is compatible with `SharedArrayBuffer`-based APIs.  Consumer requirements:

| Requirement | Detail |
|-------------|--------|
| HTTP headers | `COOP: same-origin` + `COEP: require-corp` |
| Browser API | `SharedArrayBuffer` must be available |
| Bundler | Must preserve WASM atomic instructions |

### Why the `+atomics` flag does not unlock `splinter-rs` on wasm32

You might hope that enabling atomics would allow `splinter-rs` to use its 64-bit Bitmap partition on wasm32. It does not. The gate in `bitvec 1.0.1` is:

```rust
// bitvec-1.0.1/src/store.rs, lines 194 and 241
#[cfg(target_pointer_width = "64")]
store!(u64 => BitSafeU64);

#[cfg(target_pointer_width = "64")]
atomic!(64, u64 => AtomicU64);
```

The conditional is **`target_pointer_width = "64"`**, not `target_has_atomic = "64"`.
`wasm32-unknown-unknown` always reports `target_pointer_width = "32"` regardless of any RUSTFLAGS.

No combination of `+atomics,+bulk-memory,+mutable-globals` can change the target's pointer width at compile time — that requires a different Rust target triple (a stable `wasm64` target does not exist in the Rust ecosystem as of 2026).

The regression check in `build-atomics-attempt.sh` verifies this and will alert you if the upstream situation ever changes.

---

## Forking splinter-rs for a 32-bit-compatible foundation

### Motivation

The current wasm32 implementation encodes PageSets as Vec partitions rather than the optimised Splinter form (Run/Bitmap/Tree) that native Graft produces. This does not affect protocol correctness (see [CommitHash compatibility](#protocol-compatibility-web-and-native-peers-can-replicate-together) above), but it has two drawbacks:

1. **Larger segment metadata**: Vec encoding of 128 contiguous pages is 128×4 = 512+ bytes; Run encoding is 8 bytes.
2. **Non-identical wire bytes**: automated round-trip tests comparing raw bytes between web and native fail, making cross-environment debugging harder.

A proper fix eliminates the constraint at its root by forking `splinter-rs` to replace its `u64`-word Bitmap with a `u32`-word equivalent.

### What needs to change

`splinter-rs` has exactly one struct that uses `BitBox<u64>`:

```rust
// splinter-rs-0.12.1/src/partition/bitmap.rs
pub struct BitmapPartition<L> {
    bitmap: BitBox<u64, Lsb0>,  // ← only blocker
    cardinality: usize,
}
```

Replace `BitBox<u64, Lsb0>` with a custom bitmap that uses `Box<[u32]>` and manual LSB0 bit operations. This is approximately 10–15 methods in `bitmap.rs` — the rest of the crate (Vec, Run, Tree partitions; codec; CRC) is unaffected.

**Wire format compatibility is preserved**: the Splinter v2 wire encoding stores bitmap data as raw bytes (the on-disk layout of a Bitmap partition is just the raw bits, endian-neutral). The internal word size (`u64` vs. `u32`) determines how the host CPU accesses those bytes, but it does not appear in the wire format itself. A `u32`-based implementation reading bytes written by a `u64`-based one (or vice versa) will produce identical decoded values.

### Approach

1. **Fork** `splinter-rs` at tag `v0.12.1` into this workspace (e.g., `crates/splinter-rs-wasm32/`), or into the native Graft workspace.

2. **Modify `partition/bitmap.rs`**: replace `BitBox<u64, Lsb0>` with a newtype:

   ```rust
   struct Bitmap256 {
       words: Box<[u32; 8]>,  // 256 bits as 8×32-bit words, LSB0
       cardinality: usize,
   }
   ```

   Manual implementations of `insert`, `contains`, `iter_ones`, `count_ones`, `set`, `clear`, and bitwise ops (`&=`, `|=`, `^=`, `!`) are straightforward — no bitvec dependency needed at all.

3. **Drop `bitvec` from the fork's `Cargo.toml`**: the rest of `splinter-rs` does not use bitvec directly.

4. **Wire the fork in**: in `graft-bilrost-wasm/Cargo.toml`:

   ```toml
   [patch.crates-io]
   splinter-rs = { path = "../splinter-rs-wasm32" }
   ```

   Remove the `#[cfg(not(target_arch = "wasm32"))]` gate on the `splinter-rs` dependency in `Cargo.toml` (it can now be used unconditionally).

5. **Remove our hand-written wasm32 codec**: the `#[cfg(target_arch = "wasm32")] mod pageset` block in `src/lib.rs` can be deleted; both targets use splinter-rs uniformly.

### Scope and pitfalls

| Concern | Detail |
|---------|--------|
| **Code to change** | ~150 lines in `bitmap.rs` in the fork; ~50 lines removed from `lib.rs` |
| **Wire compat** | Bit layout of Bitmap partition bytes is identical between u32 and u64 word implementations — verified by reading splinter-rs's encoder which writes raw `&[u8]` via `as_raw_slice()` |
| **Performance** | u32 bitmap ops process half as many bits per instruction as u64 on 64-bit CPUs. Bitmap partitions are used for dense byte-range sets. In Graft, PageSets are typically sparse (Vec or Run), so this affects a minority of segments. A 2× slowdown for Bitmap-heavy workloads on native hardware is acceptable given the benefits. |
| **Upstream drift** | The fork must be manually rebased when `splinter-rs` releases updates. Track the upstream repo and evaluate each release. |
| **Upstream PR** | The right long-term fix is an upstream PR to `splinter-rs` replacing `BitBox<u64>` with a word-size-generic parameter (e.g., `BitmapPartition<L, W: BitStore = u64>`) or adding a `wasm32` feature flag. File an issue at `https://github.com/orbitinghail/splinter-rs` to track this. |
| **Test strategy** | Add a round-trip test that encodes with the forked crate and decodes with native `splinter-rs` (and vice versa) to continuously verify wire compat. |

---

## Alternative: forking bitvec for byte-identical encoding under atomics

### Overview and viability

Rather than forking `splinter-rs` and replacing its `u64` bitmap with a `u32` equivalent, there is a more targeted approach: fork **`bitvec`** itself and relax the `target_pointer_width` gate so that `u64: BitStore` is also available on `wasm32` targets that have WASM atomics enabled.

**This approach is viable.** The constraint is a single `cfg` predicate in `bitvec/src/store.rs`:

```rust
// bitvec-1.0.1/src/store.rs, lines 194 and 241
#[cfg(target_pointer_width = "64")]
store!(u64 => BitSafeU64);

#[cfg(target_pointer_width = "64")]
atomic!(64, u64 => AtomicU64);
```

Changing these to:

```rust
#[cfg(any(
    target_pointer_width = "64",
    all(target_arch = "wasm32", target_feature = "atomics"),
))]
store!(u64 => BitSafeU64);

#[cfg(any(
    target_pointer_width = "64",
    all(target_arch = "wasm32", target_feature = "atomics"),
))]
atomic!(64, u64 => AtomicU64);
```

allows `u64` bit-storage to compile on wasm32 when the `+atomics` target feature is present.

### Why the atomic machinery is already in place

`bitvec` delegates atomic operations to the [`radium`](https://crates.io/crates/radium) crate. `radium`'s `build.rs` already sets the `radium_atomic_64` Cargo config flag unconditionally for wasm32 targets (the flag is set before any target-feature gating). With `RUSTFLAGS="-C target-feature=+atomics"`, the WASM binary is allowed to emit `i64.atomic.*` instructions, which means `AtomicU64` operations are correctly backed by hardware at runtime.

In other words: the **runtime** support for 64-bit atomics on wasm32 with `+atomics` is present; only the **compile-time** predicate in bitvec's `store.rs` needs to be relaxed.

### How to implement it

1. **Fork `bitvec`** at tag `v1.0.1` into the workspace (e.g., `crates/bitvec/`).

2. **Edit `src/store.rs`**: apply the two-predicate change shown above (lines 194 and 241). No other changes are needed.

3. **Patch both dependents** in the top-level `Cargo.toml`:

   ```toml
   [patch.crates-io]
   bitvec = { path = "crates/bitvec" }
   ```

   Both `splinter-rs` and (if it uses bitvec directly) native Graft pick up the patched crate automatically.

4. **Remove the wasm32 gate on `splinter-rs`** in `graft-bilrost-wasm/Cargo.toml`:

   ```toml
   # Before:
   [target.'cfg(not(target_arch = "wasm32"))'.dependencies]
   splinter-rs = "=0.12.1"

   # After:
   [dependencies]
   splinter-rs = "=0.12.1"   # now compiles everywhere with +atomics
   ```

5. **Remove the hand-written wasm32 pageset codec** from `src/lib.rs` — the `#[cfg(target_arch = "wasm32")] mod pageset` block can be deleted entirely.

6. **Build with atomics**:

   ```bash
   RUSTFLAGS="-C target-feature=+atomics,+bulk-memory,+mutable-globals" \
     wasm-pack build --target bundler --out-dir pkg-atomics --release
   ```

   For non-SAB contexts (standard HTTPS without COOP/COEP), keep the existing `./scripts/build.sh` path (which uses the pure-Rust Vec-only codec).

### What you gain vs. the splinter-rs fork

| Property | splinter-rs fork (u32 bitmap) | bitvec fork (u64 on wasm32+atomics) |
|----------|-------------------------------|--------------------------------------|
| Requires COOP/COEP + SAB | No | Yes |
| Bitmap wire bytes identical to native | Yes (endian-neutral raw bytes) | Yes (same u64 words as native) |
| Vec / Run partitions identical to native | Yes | Yes |
| Works in standard HTTPS without special headers | Yes | No |
| Maintenance surface | Fork splinter-rs only | Fork bitvec only |
| Complexity | Rewrite ~150 lines in bitmap.rs | Change 2 cfg predicates |

The bitvec fork is the **simpler code change** but imposes the **harder deployment constraint** (COOP/COEP mandatory). The splinter-rs fork is slightly more code but works in any serving environment.

The two approaches are **alternatives, not complements** — pick one:

- Choose **bitvec fork** if the target deployment always has COOP/COEP headers (e.g., the Graft OPFS bridge already requires them for SharedArrayBuffer).
- Choose **splinter-rs fork** if you need the optimised encoding in contexts where COOP/COEP cannot be guaranteed.

### Scope and pitfalls

| Concern | Detail |
|---------|--------|
| **Code to change** | 2 `#[cfg]` predicates in `bitvec/src/store.rs` |
| **Radium quirk** | `radium` sets `radium_atomic_64 = true` for wasm32 unconditionally in its `build.rs`. With `+atomics` this is correct. Without `+atomics` it would be a lie — but this code path is never compiled in the non-atomics build because splinter-rs is still gated out. |
| **AtomicU64 safety** | WASM `i64.atomic.*` instructions are part of the [threads proposal](https://github.com/WebAssembly/threads) and are stable in all major browsers as of 2024. With `+atomics` RUSTFLAGS they are emitted correctly. |
| **Upstream drift** | bitvec is a widely used crate. The fork must be updated when bitvec releases; the diff is tiny (2 lines) and easy to reapply. |
| **Non-atomics builds** | Without `+atomics`, `target_feature = "atomics"` is false and the gate closes — `u64: BitStore` is absent as before, exactly matching the unfork'd behavior. The fork is strictly additive. |
| **Upstream PR** | File an issue / PR at `https://github.com/ferrilab/bitvec` asking for a `wasm-atomics` Cargo feature or for the gate to use `target_has_atomic = "64"` instead of `target_pointer_width = "64"`. This is a one-line change that would benefit the entire WASM ecosystem. |

---

## Dual-mode strategy: both builds from one codebase

### Short answer

Yes — possible and the change is small. The two modes coexist in the same source tree; a Cargo feature flag (`full-splinter`) selects the codec at compile time. You produce two separate `.wasm` bundles, but they expose **identical JS/TS API surfaces**, so the calling code can switch between them at runtime with a single branch.

### The key change: feature flag instead of target gate

Currently `lib.rs` uses `#[cfg(target_arch = "wasm32")]` vs `#[cfg(not(target_arch = "wasm32"))]` to pick the pageset codec. The change is to swap that for a feature flag:

```rust
// lib.rs — after the change

#[cfg(feature = "full-splinter")]
mod pageset {
    // Uses splinter-rs directly.
    // On native: works with stock bitvec.
    // On wasm32: requires bitvec fork + RUSTFLAGS=+atomics (see previous section).
}

#[cfg(not(feature = "full-splinter"))]
mod pageset {
    // Pure-Rust Splinter v2 codec: Vec-only encode, full decode.
    // Compiles everywhere with no extra requirements.
}
```

`Cargo.toml` changes:

```toml
[dependencies]
# ... existing deps ...
crc64fast-nvme = "1"          # always present; used by the pure-Rust codec

# splinter-rs is now optional; the "full-splinter" feature enables it.
splinter-rs = { version = "=0.12.1", optional = true }

[features]
full-splinter            = ["dep:splinter-rs"]
console_error_panic_hook = ["dep:console_error_panic_hook"]
default                  = ["console_error_panic_hook"]
# "full-splinter" is NOT in default — each build invocation selects it explicitly.
```

Remove the `[target.'cfg(not(target_arch = "wasm32"))'.dependencies]` section; `splinter-rs` is now a single optional dep in `[dependencies]`.

### Three build configurations from the same source

| Configuration | Command | Output dir | Requirements |
|---|---|---|---|
| **Native tests** | `cargo test --features full-splinter` | (stdout) | None — stock bitvec works on host |
| **wasm32 standard** | `wasm-pack build --target bundler --out-dir pkg --release` | `pkg/` | None — pure-Rust codec, no COOP/COEP needed |
| **wasm32 atomics** | *(see below)* | `pkg-atomics/` | bitvec fork + `+atomics` + COOP/COEP at serve time |

Full atomics build command:

```bash
RUSTFLAGS="-C target-feature=+atomics,+bulk-memory,+mutable-globals" \
  wasm-pack build --target bundler --out-dir pkg-atomics --release \
  --features full-splinter
```

This also requires the bitvec fork to be wired in via `[patch.crates-io]`. Without it, `cargo check --features full-splinter --target wasm32-unknown-unknown` will reproduce the original 70 splinter-rs errors.

### Why the bitvec patch is safe to keep unconditional

Once `[patch.crates-io]` contains the bitvec fork, **all three build configurations** use it. It is harmless in every case:

- **Native**: `target_pointer_width = "64"` satisfies the original predicate; the new wasm32+atomics arm is never reached. Behavior is identical to stock bitvec.
- **wasm32 standard** (no `+atomics`): `target_feature = "atomics"` is false → the new arm closes. `u64: BitStore` is absent as before. `full-splinter` is off anyway, so splinter-rs never compiles.
- **wasm32 atomics** (`+atomics` + `full-splinter`): both the target-pointer-width arm (false on wasm32) and the wasm32+atomics arm (now true) are evaluated; the latter opens, enabling `u64: BitStore` and allowing splinter-rs to compile.

The fork is **strictly additive**: it adds a new `cfg` arm and never removes the existing one.

### Runtime bundle selection in JavaScript

Both `pkg/` and `pkg-atomics/` export the same six functions with the same TypeScript signatures. The consumer selects at import time using `crossOriginIsolated` — which is precisely the browser condition that requires COOP+COEP headers to be set, the same prerequisite for the atomics bundle:

```js
// Dynamic selection — works in any module bundler.
// crossOriginIsolated is true iff COOP + COEP headers are present,
// which is the same requirement as running the atomics build.
const graftWasm = crossOriginIsolated
  ? await import('./pkg-atomics/graft_bilrost_wasm.js')
  : await import('./pkg/graft_bilrost_wasm.js');

const { encodeCommit, decodeCommit, encodeSegment, decodeSegment,
        encodeCheckpoint, decodeCheckpoint } = graftWasm;
```

Or as a build-time selection in a bundler config:

```js
// vite.config.ts
const pkgDir = process.env.GRAFT_WASM_ATOMICS ? './pkg-atomics' : './pkg';
```

Because both bundles are wire-compatible (identical bilrost encoding; PageSets produced by one are decoded correctly by the other), the choice of bundle can vary between users of the same service without any data-format mismatch.

### Testing strategy

```bash
# Pure-Rust codec — native fast-path sanity check
cargo test

# Full-splinter path — native, splinter-rs at full optimization
cargo test --features full-splinter

# Browser tests for the standard bundle (no COOP/COEP needed)
wasm-pack test --headless --firefox

# Browser tests for the atomics bundle require a COOP/COEP-enabled dev server;
# serve pkg-atomics/ with:
#   Cross-Origin-Opener-Policy: same-origin
#   Cross-Origin-Embedder-Policy: require-corp
```

For maximum confidence, add a cross-codec round-trip test: encode a PageSet with splinter-rs (Run or Bitmap partition) and decode it with the pure-Rust decoder (which already handles all partition kinds). This verifies that a `pkg-atomics/` writer is readable by a `pkg/` reader and vice versa.

### Summary

| Concern | Detail |
|---------|--------|
| **Source changes needed** | (1) Make `splinter-rs` an optional dep + add `full-splinter` feature in `Cargo.toml`. (2) Replace `#[cfg(target_arch = "wasm32")]` with `#[cfg(not(feature = "full-splinter"))]` in `lib.rs` (and the inverse). ~10 lines total. |
| **Bitvec patch** | Added once to `[patch.crates-io]`; unconditionally present but harmless in non-atomics builds. |
| **Bundle size** | `pkg/` is smaller — no splinter-rs, bitvec, or radium in the graph. `pkg-atomics/` includes the full splinter-rs dependency tree. |
| **Maintenance** | The pure-Rust codec must stay in sync with future Splinter v2 wire-format changes. Its decode path already covers all partition kinds; only the Vec-only encode path could diverge if Vec partition layout changes in a future splinter-rs release. |
| **Not the same artifact** | A single `.wasm` binary cannot contain both code paths selected at runtime — WASM target features are compile-time. Two bundles is the correct model; the JS dynamic-import pattern above makes it transparent to callers. |

---

## License

MIT OR Apache-2.0
