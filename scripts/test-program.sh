#!/usr/bin/env bash
# Cupped program test suite: Rust host unit tests + Anchor integration tests on a
# local validator running the Agave 4.4.2 SBPFv3 toolchain (docs/MAGICBLOCK_NOTES.md).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

AGAVE_BIN="${AGAVE_BIN:-$HOME/.local/share/solana/install/releases/4.4.2/solana-release/bin}"
if [ -d "$AGAVE_BIN" ]; then
  export PATH="$AGAVE_BIN:$PATH"
else
  echo "note: Agave 4.4.2 bin not found at $AGAVE_BIN; using PATH toolchain" >&2
fi

echo "== Rust host unit tests (payout/fee invariants, validation) =="
cargo test --manifest-path programs/cupped/Cargo.toml --lib

echo "== Anchor integration tests (local validator, test-harness feature) =="
anchor test -- --features test-harness
