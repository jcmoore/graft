#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# Build graft-bilrost-wasm → ES module (WASM + JS glue)
#
# Requires:
#   - Rust toolchain (https://rustup.rs)
#   - wasm-pack  (installed automatically if absent)
#   - Optional: binaryen (for wasm-opt post-processing)
#
# Output:  pkg/  (ES module ready for bundlers / Vite / Webpack)
# ---------------------------------------------------------------------------
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CRATE_DIR="$(dirname "$SCRIPT_DIR")"

# ---------------------------------------------------------------------------
# 1. Ensure wasm32-unknown-unknown target is installed
# ---------------------------------------------------------------------------
echo "→ Checking wasm32 target..."
rustup target add wasm32-unknown-unknown 2>/dev/null || true

# ---------------------------------------------------------------------------
# 2. Install wasm-pack if not already present
# ---------------------------------------------------------------------------
if ! command -v wasm-pack &>/dev/null; then
  echo "→ wasm-pack not found – installing via cargo..."
  cargo install wasm-pack --locked
fi

echo "→ wasm-pack version: $(wasm-pack --version)"

# ---------------------------------------------------------------------------
# 3. Build
#
# --target bundler   → ES module (.js + .d.ts + _bg.wasm)
# --out-dir pkg      → output directory
# --release          → optimised, size-tuned build (see Cargo.toml profile)
# ---------------------------------------------------------------------------
echo "→ Building $CRATE_DIR..."
cd "$CRATE_DIR"

wasm-pack build \
  --target bundler \
  --out-dir pkg \
  --release \
  -- \
  --features console_error_panic_hook

echo ""
echo "✓ Build complete.  Output written to $CRATE_DIR/pkg/"
echo ""
echo "Generated files:"
ls -lh "$CRATE_DIR/pkg/"

echo ""
echo "Usage (bundler / Vite):"
echo "  import init, { encodeCommit, decodeCommit } from './pkg/graft_bilrost_wasm.js';"
echo "  await init();"
echo "  const bytes = encodeCommit({ log_id: '...', lsn: '1', page_count: 0, checkpoints: [] });"
