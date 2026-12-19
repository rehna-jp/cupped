# DEVNET SOL BUDGET & TOP-UP

Devnet only. Never mainnet. Keypairs and `.env` stay gitignored.

## Scripts
- Budget report: `npm run budget:devnet` (or `make budget:devnet`). Add `--json`, `--program-kb 800`, `--bot-dir keys/bots`, `--wallet <path>`, `--rpc <url>`.
- Top-up / distribution: `npm run topup:devnet -- --dry-run` then `npm run topup:devnet`.
  - Main wallet is topped up via `requestAirdrop` in chunks (`--target-main-sol`, default 12 SOL; `--chunk-sol`, default 1 SOL; `--no-airdrop` to skip). The default faucet RPC is the MagicBlock devnet RPC (`SOLANA_RPC_ENDPOINT`, verified working 2026-12-19). Override with `SOLANA_FAUCET_RPC` or `--faucet-rpc`.
  - Bot wallets in `keys/bots/*.json` (or `--bot <path>` / `--bot-dir`) are funded from the main wallet to `--target-bot-sol` (default 0.25 SOL), keeping `--reserve-sol` (default 5 SOL) in the main wallet.
  - If a faucet request is refused/rate-limited, the script prints instructions; requests to `https://api.devnet.solana.com` return HTTP 410 (RPC faucet closed on this cluster as of 2026-12-19). Use `https://rpc.magicblock.app/devnet` (the default) or the web faucet `https://faucet.solana.com/`, then re-run.

## Budget model (live rent + Phase 0 measured costs)
Constants are in `scripts/lib/devnet.ts` and justified by `docs/PHASE0_SPIKES.md` and the MagicBlock Dev Skill (`fees-and-commit-economics.md`, `vrf.md`):
- Delegation deposit measured on devnet (validator 2.1.3): **3,118,080 lamports per delegated account** (delegation record 1,559,040 + metadata 1,559,040). Treat the full deposit as consumed at undelegation (worst case: cleanup charge `3,000,000 + 1,000,000 * max(last_commit_id - 1, 0)`, capped by deposit; after 2+ commits refund is 0). Our single-terminal-commit policy keeps one commit session per match.
- Base transaction fee: 5,000 lamports.
- Base VRF request fee: 500,000 lamports (pack draws on base queue; ER ephemeral queue is fee-exempt).
- Rent is live-queried with `getMinimumBalanceForRentExemption` for the account sizes (`Match` 900 B conservative; actual Phase 2 Match data is 8 + 527 = 535 B, `Hand` 85 B, `Vault` 275 B = 8 + 267 B Phase 2 layout, `PackDraw` 225 B, SPL mint 82 B, SPL token account 165 B, program account 36 B).
- Program deploy: assume an 800 KB `.so` (Phase 0 spike program was 707 KB). Build with the **Agave 4.4.2 SBPFv3 toolchain** (see `MAGICBLOCK_NOTES.md`). Peak includes the temporary buffer rent (reclaimed); final locked rent stays in program/programdata accounts.

Snapshot from `npm run budget:devnet` on **2026-12-19** (main wallet `8jKT7SN...`, balance **8.213963935 SOL**; snapshot predates the Vault 120 B -> 275 B layout update, which adds ~0.00108 SOL locked rent per match):

| Item | SOL | Notes |
|---|---:|---|
| Program deploy peak | 4.220193250 | programdata + temporary buffer (buffer rent reclaimed) |
| Program deploy final locked | 2.110307775 | stays locked in program/programdata |
| 2-player match, nonrefundable | 0.009384240 | 3 delegated accts (Match + 2 Hands) × 3,118,080 + base fees |
| 2-player match, cash incl. locked rent | 0.013766890 | plus Match/Hands/Vault rent (locked, not burned) |
| 6-player match, nonrefundable | 0.021876560 | 7 delegated accts (Match + 6 Hands) + base fees |
| Claimed pack | 0.005309650 | base VRF + 3 mints + 3 ATAs + PackDraw rent |
| — of which burned | 0.000515000 | VRF 500,000 + 3 tx fees |
| Bot bankroll target | 0.250000000 | default per bot wallet |

Runway from the current 8.21 SOL (after deploy final rent 2.11 SOL): ~650 two-player matches or ~279 six-player matches or ~1,149 claimed packs; after deploy + 20 matches + 20 packs ≈ **5.81 SOL** left. Deploy peak is covered today. **Recommended:** keep the main wallet at **>= 12 SOL** before deploy/demo to absorb rate limits, failed/spiked attempts, extra delegations, and bot bankrolls. Run `npm run topup:devnet -- --dry-run` to see the gap.

## Notes
- **No per-match delegated top-up needed** in the approved design: ER transactions are zero-fee and ER ephemeral-queue VRF requests are fee-exempt; only public base accounts (e.g. a delegated payer if we ever add the fee-vault path) would use `lamportsDelegatedTransferIx` from the MagicBlock SDK (`references/lamports-topup.md`, 3,000,000 lamport setup charge on devnet). Not used in the current flow.
- **Bot bankroll guard (Phase 5/11):** bots use keypairs under `keys/bots/` (gitignored). Refuse matches below a threshold; the top-up script can be run locally before demos (never commit keys or auto-fund from a website).
- **User burners/faucet (Phase 4+/16):** main wallet funds session/burner wallets for "Play vs Bot"; budget ~0.01–0.05 SOL per burner plus match costs above. Track and reuse/close burners.
- **Explorer/faucet limits:** `explorer.solana.com` returned HTTP 429 to automated fetch in Phase 0; `solana.fm` worked. `api.devnet.solana.com` `requestAirdrop` returned HTTP 410 on 2026-12-19; `https://rpc.magicblock.app/devnet` `requestAirdrop` worked and finalized (tested 0.001 SOL). The script chunks requests and reports failures without hiding them.
