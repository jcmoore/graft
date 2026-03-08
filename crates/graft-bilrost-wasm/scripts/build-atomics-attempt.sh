#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# build-atomics-attempt.sh
#
# Attempts to build graft-bilrost-wasm with WASM atomics enabled.
#
# PURPOSE
# -------
# This script serves two functions:
#
# 1. CURRENT SUCCESS PATH
#    Builds the crate with `+atomics,+bulk-memory,+mutable-globals` enabled.
#    This SUCCEEDS because graft-bilrost-wasm already excludes splinter-rs
#    from its wasm32 dependencies (see Cargo.toml).  The resulting binary
#    uses WASM atomic instructions and is compatible with SharedArrayBuffer-
#    based APIs (e.g. the SAB-RPC bridge in graft-opfs).
#
# 2. REGRESSION CHECK FOR SPLINTER-RS
#    The companion test below verifies that splinter-rs *itself* still cannot
#    be compiled for wasm32 even with atomics enabled.  If this check ever
#    starts passing, it means the upstream crates have fixed the pointer-width
#    issue (see README for details) and we may be able to simplify the crate
#    by removing our hand-written wasm32 Splinter codec.
#
# REQUIREMENTS (consumer must meet these for the atomics binary to work)
# -----------------------------------------------------------------------
# - Page must be served with:
#     Cross-Origin-Opener-Policy: same-origin
#     Cross-Origin-Embedder-Policy: require-corp
# - SharedArrayBuffer must be available in the browser
# - The bundler must not strip the WASM atomic instructions
#   (most modern bundlers handle this correctly)
#
# WHY +ATOMICS DOES NOT UNLOCK SPLINTER-RS ON WASM32
# ---------------------------------------------------
# The popular `bitvec` crate (used by splinter-rs) gates its u64 word-size
# implementation behind:
#
#   #[cfg(target_pointer_width = "64")]
#
# NOT behind `target_has_atomic = "64"`.  The `wasm32-unknown-unknown` target
# always reports `target_pointer_width = "32"` regardless of RUSTFLAGS.
# No combination of target-features can change this without a new wasm64
# stable target in Rust (which does not currently exist).
#
# See: bitvec-1.0.1/src/store.rs lines 194, 241
# ---------------------------------------------------------------------------
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CRATE_DIR="$(dirname "$SCRIPT_DIR")"

echo "=========================================================="
echo "  graft-bilrost-wasm atomics build"
echo "=========================================================="
echo ""

# ---------------------------------------------------------------------------
# 1. Main build: our crate with atomics enabled
# ---------------------------------------------------------------------------
echo "→ Building with +atomics,+bulk-memory,+mutable-globals..."
echo ""

# wasm-pack requires wasm32 target to be installed
rustup target add wasm32-unknown-unknown 2>/dev/null || true

cd "$CRATE_DIR"

if ! command -v wasm-pack &>/dev/null; then
  echo "→ wasm-pack not found – installing..."
  cargo install wasm-pack --locked
fi

RUSTFLAGS="-C target-feature=+atomics,+bulk-memory,+mutable-globals" \
  wasm-pack build \
    --target bundler \
    --out-dir pkg-atomics \
    --release

echo ""
echo "✓ Atomics build succeeded → pkg-atomics/"
echo ""
echo "NOTE: This binary enables WASM atomic instructions.  The consuming page"
echo "must set COOP/COEP headers and have SharedArrayBuffer available."

# ---------------------------------------------------------------------------
# 2. Regression check: splinter-rs still can't compile on wasm32
#    We do this by temporarily adding splinter-rs and checking if it compiles.
#    Expected: failure due to target_pointer_width = "32" in bitvec.
# ---------------------------------------------------------------------------
echo ""
echo "=========================================================="
echo "  Regression check: splinter-rs on wasm32"
echo "  (expected to FAIL — confirms the root issue is not resolved)"
echo "=========================================================="
echo ""

TMPDIR=$(mktemp -d)
trap "rm -rf $TMPDIR" EXIT

# Minimal crate that imports splinter-rs on wasm32
cat > "$TMPDIR/Cargo.toml" << 'TOML'
[package]
name = "splinter-wasm-check"
version = "0.1.0"
edition = "2021"

[lib]
crate-type = ["cdylib"]

[dependencies]
splinter-rs = "=0.12.1"
bytes        = "1"
TOML

mkdir -p "$TMPDIR/src"
cat > "$TMPDIR/src/lib.rs" << 'RUST'
// Regression check: does splinter-rs compile on wasm32?
// Expected: NO — bitvec's BitBox<u64> requires target_pointer_width = "64"
use bytes::Bytes;
use splinter_rs::{CowSplinter, PartitionRead, PartitionWrite};

pub fn check(pages: &[u32]) -> Bytes {
    let mut cow: CowSplinter<Bytes> = CowSplinter::default();
    for &p in pages { cow.insert(p); }
    cow.encode_to_bytes()
}
RUST

echo "→ Checking if splinter-rs compiles for wasm32..."
echo ""
if RUSTFLAGS="-C target-feature=+atomics,+bulk-memory,+mutable-globals" \
     cargo check --target wasm32-unknown-unknown --manifest-path "$TMPDIR/Cargo.toml" 2>&1; then
  echo ""
  echo "!! UNEXPECTED SUCCESS: splinter-rs now compiles on wasm32."
  echo "   The upstream pointer-width issue may have been fixed."
  echo "   Consider replacing the hand-written wasm32 Splinter codec in"
  echo "   graft-bilrost-wasm with the native splinter-rs implementation."
else
  echo ""
  echo "✓ Confirmed: splinter-rs still cannot compile on wasm32 (expected)."
  echo "  Root cause: bitvec 1.0.1 gates u64 behind target_pointer_width=\"64\""
  echo "  which is always \"32\" on wasm32-unknown-unknown regardless of RUSTFLAGS."
  echo ""
  echo "  See the README section 'Atomics and the pointer-width wall' for"
  echo "  full analysis and the forking roadmap."
fi
