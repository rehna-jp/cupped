#!/usr/bin/env bash
# Build the default (production-feature) Cupped program with Agave 4.4.2 SBPFv3
# and deploy/upgrade it on devnet only. Never mainnet. Uses gitignored keypairs.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if [ -f .env ]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
fi

AGAVE_BIN="${AGAVE_BIN:-$HOME/.local/share/solana/install/releases/4.4.2/solana-release/bin}"
if [ -d "$AGAVE_BIN" ]; then
  export PATH="$AGAVE_BIN:$PATH"
fi

RPC="${SOLANA_RPC_ENDPOINT:-https://rpc.magicblock.app/devnet}"
if [ "$RPC" = "https://api.mainnet-beta.solana.com" ] || [[ "$RPC" == *mainnet* ]]; then
  echo "refusing to deploy to mainnet (devnet only): $RPC" >&2
  exit 1
fi

WALLET="${SOLANA_KEYPAIR:-$HOME/.config/solana/id.json}"
WALLET="${WALLET/#\~/$HOME}"
PROGRAM_KP="${CUPPED_PROGRAM_KEYPAIR:-keys/cupped-keypair.json}"
PROGRAM_ID="G6vasp6BiBnCAeMSeZaCp6icRRA6jefhHh3rcsVaKpRS"

if [ ! -f "$WALLET" ]; then
  echo "wallet keypair not found: $WALLET (set SOLANA_KEYPAIR or create ~/.config/solana/id.json)" >&2
  exit 1
fi
if [ ! -f "$PROGRAM_KP" ]; then
  echo "program keypair not found: $PROGRAM_KP (set CUPPED_PROGRAM_KEYPAIR)" >&2
  exit 1
fi

echo "== Building Cupped (default features, Agave 4.4.2 SBPFv3) =="
anchor build

for forbidden in test_finish_match test_set_round; do
  if grep -q "$forbidden" target/idl/cupped.json; then
    echo "error: production IDL contains test-only instruction $forbidden" >&2
    exit 1
  fi
done

mkdir -p target/deploy
cp "$PROGRAM_KP" target/deploy/cupped-keypair.json

KP_PUBKEY="$(solana-keygen pubkey "$PROGRAM_KP")"
if [ "$KP_PUBKEY" != "$PROGRAM_ID" ]; then
  echo "program keypair pubkey $KP_PUBKEY does not match expected $PROGRAM_ID" >&2
  exit 1
fi

echo "== Deploying $PROGRAM_ID to $RPC =="
solana program deploy target/deploy/cupped.so \
  --program-id "$PROGRAM_KP" \
  --url "$RPC" \
  --keypair "$WALLET"

echo "== Verifying on-chain program =="
solana program show "$PROGRAM_ID" --url "$RPC"
