# STATUS

Last updated: 2026-12-19 (Phase 1 rules package COMPLETE; continuing to Phase 2)

## Current phase
Phase 1: **COMPLETE** (all unit tests, vector replays and 100,000-draw pack simulations per pack type green). Proceeding to Phase 2 (base-layer program) under the standing instruction to continue until M1 checkpoint.

## Done (Phase 1)
- `packages/rules`: pure TypeScript rules package (strict mode, workspace `@cupped/rules`):
  - `src/constants.ts`, `errors.ts`, `types.ts`, `bytes.ts`, `sha256.ts` (pure SHA-256 verified against `node:crypto`).
  - `src/bids.ts` and `src/game.ts`: 2–6 player state machine (`createGameState`, `startRound`, `applyBid`, `applyChallenge`, `applyTimeout`, `applyLeave`, `computePayout`) with stable error codes, immutable `Result` reducers, fixed length-6 seat arrays, challenge/reveal validation, elimination ranking, consecutive-timeout forfeit and reset, leave forfeiture, winner-takes-all and 60/30/10 split payouts with exact remainder.
  - `src/commitment.ts`: canonical hand commitment, dice derivation and salt derivation (domain-separated).
  - `src/bot.ts`: exact binomial tail (`chanceAtLeast`) and conditioned `probabilityBidTrue` / `probabilityBidFalse` / `challengeWinProbability`.
  - `src/packOdds.ts`: frozen `PACK_ODDS_BPS` tables for Standard/Premium/Bot Bounty (slot 2 guaranteed Rare+) and deterministic `drawPack`.
  - `src/itemGenerator.ts`: deterministic curated name/palette/pattern visual from 8-byte seed (no float math).
  - `test/*.test.ts`: 48 tests across sha256, bids, game rules, commitment, bot, pack odds, item generator and vector replay.
  - `scripts/export-vectors.ts` + `scripts/replay.ts` + `vectors/*.json`: exported golden vectors (5 game scenarios / 42 steps / 35 error cases, 3 fixed + 6 derived commitments, 8 bot cases, 12 pack draws, 20 item visuals) and replay tests.
- Root scripts: `npm run vectors`, `npm run test:rules`, `npm run typecheck`, `npm run build`; `Makefile` `vectors` target; workspace lock updated.
- Decisions and canonical layouts recorded in `docs/DECISIONS.md` and `docs/ARCHITECTURE.md` (rules package contract). Note: switched pack rarity roll from `u16` to `u32` modulo 10000 after a 100k-draw test exposed a real bias (72.48% vs 70.00% Common); `u32` removes the measurable skew.
- Deferred by roadmap: Rust mirror and replay of these exact JSON vectors lands in Phase 3 before ER instructions (ROADMAP Phase 3 acceptance explicitly includes "Rust matches TS vectors").

## Phase 1 evidence
- `npm run test:rules` -> 48 tests, 48 pass, 0 fail (includes `100,000 simulated pack draws per type match the published odds within tolerance`: 100,000 deterministic draws × 3 pack types × 3 slots, 5-sigma tolerance, passed).
- `npm run vectors` -> wrote 5 vector files under `packages/rules/vectors/`.
- `npm run typecheck` -> clean (`@cupped/rules` tsconfig strict + root scripts).
- `npm run build` -> clean (`packages/rules/dist` ignored by git).
- Implementation commit: `0db3803 feat(rules): implement Phase 1 rules package, tests and JSON vectors` (+ this phase-completion commit).
- Mocked/faked in Phase 1: none (pure deterministic rules and simulations; no network or chain calls).

## Phase 0 summary (historically below; all still valid)
Last updated: 2026-12-18 (Phase 0 spikes A-F complete — checkpoint passed by human approval to start Phase 1)

## Previous current phase (Phase 0)
Phase 0: tool check DONE; risk spikes A-F COMPLETE (all PASS; see `docs/PHASE0_SPIKES.md`). **M0 achieved.** Human approved starting Phase 1.

## Done
- Step 0 tool check: MagicBlock Dev Skill verified present (v0.5.3, commit `96cf2c4...`,
  `.agents/skills/magicblock/`). Docs index + search endpoint + status API reachable. Toolchain
  verified: node 24.20.0, solana 2.1.0, anchor 0.31.1, cargo 1.98.0. Devnet wallet funded with
  18.31 SOL. Recorded in `docs/MAGICBLOCK_NOTES.md`.

## Evidence
- Spike A (delegate round trip) PASS: spike program `BicwpNKWVSkYtAX6NjrqfxzQbpj9d3vrLw2SH7BuoixM` deployed devnet
  (deploy sig `42JNwVNHwQLCrFwrJa4ctpQtbENcZ8WSqTdJhBqcGmsPj9Fq3oNmcYSdwqRFZyjnjDCnBMENJkK8FvaFfV7TyLHep`);
  5 ER increments ~2.4s each; commit + undelegate settled on base; final base Toy count=5.
  Evidence in `spikes/phase0/evidence/spike-a.json` and `docs/PHASE0_SPIKES.md`.
- Spike B (VRF inside ER) PASS: request `2eY9RpaRpGxc8tfTMJrTch1WQRh5e3mVhbEvsdwJ8Qki5ZC4rGBbUUt1facGyEp455EN3uCtoRrAdZ4A2BgARiW9`,
  callback `5P77UPbb3pVvveSJ9MexqpCXuUNxXrqKqVb3SymRLwSo5vCv3W6riuVqoCarnKSWyrswG4yN4gzPVte5Q3VorWTA`,
  `lastRandom=656b2756...f8df`, fulfilledNonce=1, latency 2844 ms (request confirmed at 2476 ms).
  Evidence: `spikes/phase0/evidence/spike-b.json`.
- Spike C (private account on TEE) PASS: Hand delegated to TEE validator `MTEWGuqx...`; ER-local permission created on `https://devnet-tee.magicblock.app`; owner read dice `[2,5,1,6,3]`; opponent token + unauthenticated reads return `value: null`; base-layer Hand has only zeros. Router `getDelegationStatus` returns -32604 "unknown ER node" for TEE delegations (use TEE endpoint directly).
  Evidence: `spikes/phase0/evidence/spike-c.json`.
- Spike D (VRF into private state) PASS: VRF callback wrote dice `[5,3,4,6,1]` to TEE-private Hand and commitment `1765a986...3c65` to public PublicRoll; owner reads dice, opponent/unauth reads return null, client SHA-256 matches on TEE and after commit_roll base sig `5QG8fbBKVHA1bcXRRx7znG22bPmWxu1ruSZEFcmq55roDNXAT7JEVh8ZfZSatAJKjokoVdFbyRGSzChQxBSiyHbd`; callback landed 707 ms after request confirm.
  Evidence: `spikes/phase0/evidence/spike-d.json`.
- Spike E (operational limits / Magic Actions) PASS: raw ER send confirm 1633 ms vs Anchor `.rpc()` 2664 ms; Magic Action commit+`settle_action` landed atomically in base v1 tx `4agR47cBhNA6Uy5YtMKtRXrv3WNk1krpzmZJbuBFPozdbSYhs3d3dbgCiz36rF4sP5WJ6VHWFfhbGHDgpV2Byhkb` (leaderboard `settle_count=1`, `high_score=9`); direct call rejected; 11th plain commit rejected `0xa0000000`; undelegate after 10 commits exempt and preserved count; deposit 3,118,080 lamports fully consumed by cleanup (payer refund 0).
  Evidence: `spikes/phase0/evidence/spike-e.json`.
- Spike F (assets/marketplace, SPL Token 0 decimals) PASS: base VRF pack draw -> 3 supply-1 mints (decimals 0) to owner ATAs, visible in wallet RPC; second claim rejected 6006 and minted nothing; list_item escrow -> buy_item paid seller 0.01 SOL and transferred token; second buy rejected 6009. Mints: C4BRhRWVKCRySVZfQN2sZYDacYWRfYcCKXporG3F3nh6, zi2L6LQXqgzbfZQ7eGUjnvzQYxHKyWVADgDwNqdAmSN, CiKmBdYTibCkDxzpVcEuPPFrrzRECP5Fu8TLMugNW1XA.
  Evidence: `spikes/phase0/evidence/spike-f.json`.
- Dev Skill: `.agents/skills/magicblock/SKILL.md`, `VERSION` = 0.5.3, `skills-lock.json` commit
  `96cf2c4ad76ef3673032e60c8ca87bac43257f0a`.
- `https://docs.magicblock.gg/llms.txt` fetched (216 lines); docs search endpoint returned results for
  "private ephemeral rollup permissions" and "vrf".
- `https://status.magicblock.app/api/services`: all devnet ER/router/pricing/vrf live=true
  (including devnet tee: er=true, pricing_oracle=true, vrf_oracle=true).
- Devnet balance: 18.311733625 SOL (`solana --url https://rpc.magicblock.app/devnet balance`).
- (All Phase 0 spikes complete; final report below.)

## Broken or risky
- Devnet requires SBPFv3 binaries (cluster 4.5.0). Must build with Solana 4.4.2 CLI/cargo-build-sbf
  (platform-tools v1.57, `--arch v3`); Solana 2.3 CLI / platform-tools v1.56 deploy fails.
- Failed deploy attempts left buffer accounts? (check and close if needed; not a blocker).
- ER tx wall time via Anchor `.rpc()` was ~2.4-2.7s (TEE ~2.2-2.9s); raw `sendRawTransaction` still
  took ~1.2 s and confirmation polling ~1.6 s on 2026-12-18, so ~1.6 s per move is the realistic floor
  this day (network/RTT dominated). Use raw send + fast polling in the web client.
- Commit cap: a delegated account can only make 10 plain commits before needing re-delegation or the
  fee-vault path. In our game, commits are per round/settlement, so a match must either batch state
  per account or use commit-and-undelegate/exits; plan account layout accordingly.
- Undelegation after >=2 commits consumes the full ~3.12M lamport deposit (cleanup charge formula
  capped by deposit; no refund). Re-delegation costs ~3.12M lamports each time; budget devnet SOL.
- Magic Actions: handler receives base accounts after commit, but on plain commit the account owner is
  still the Delegation Program (not the program). Action failures revert the tx and the committor
  retries commit-only; always reconcile base effect and make handlers idempotent.
- Deposit refund on undelegate: after 2+ commits full deposit is consumed; devnet SOL burn ~3.12M
  per delegation cycle in spikes.
- Devnet router does not list/track the TEE validator (`getRoutes` omits it; `getDelegationStatus`
  fails -32604 for TEE-delegated accounts). Clients must resolve TEE accounts via base delegation
  record authority = `MTEWGuqx...` and connect directly to `https://devnet-tee.magicblock.app`.
- PER risk: committing/undelegating a private Hand would write dice/salt plaintext to base. Keep hands
  delegated to the TEE for their lifetime and scrub/close before any exit; do not call commit on Hand.

## Mocked or faked (must be disclosed)
- (nothing yet)

## Next step
Phase 1 complete and committed locally (`phase 1: rules package complete`). Start Phase 2: base-layer Anchor program (Config, create, join, cancel, Vault accounting, settlement, emergency refund, seat arrays sized 6) with Anchor tests for payout/fee invariants and failure cases. Keep committing per task; no push without explicit approval.

## Phase 0 final summary (checkpoint a)
- All six spikes A-F PASS on devnet (evidence in `spikes/phase0/evidence/` and `docs/PHASE0_SPIKES.md`).
- Key architecture confirmations:
  - Public ER (devnet-as, validator 2.1.3) supports delegate/mutate/commit/undelegate, VRF callback, Magic Actions, and base commit cap (10 plain commits, 11th `0xa0000000`).
  - Private ER (TEE `MTEWGuqx...`) enforces owner-only reads via ER-local EphemeralPermission; VRF callback can write private Hand + public PublicRoll commitment; owner reads dice, others/unauth get null; router doesn't list TEE (connect directly to `https://devnet-tee.magicblock.app` with auth token).
  - Asset standard: SPL Token 0 decimals supply 1; claim-once and escrow/marketplace work on base with PDA mint authority and listing-owned ATA.
- Risks/decisions to discuss at checkpoint:
  1. Hand privacy lifecycle: never commit/undelegate a private Hand with dice (would write plaintext to base); keep on TEE and scrub/close. Need to decide match cleanup lifecycle in Phase 1/2.
  2. TEE routing: router `getRoutes`/`getDelegationStatus` does not track TEE; clients must detect via base delegation record authority and connect directly with auth token (we have helper code).
  3. Latency: ~1.6 s per ER tx (raw send + poll), ~2.2-2.9 s via Anchor `.rpc()`, VRF callback ~0.4-1.4 s after confirm. Propose optimistic UI for bids/moves.
  4. Commit cap 10 plain commits per delegated account (unless fee vault/redelegate). Need to shape account/commit strategy so a match does not exceed commit limit.
  5. Undelegation after >=2 commits consumes ~3.12M lamport deposit (no refund); re-delegate costs ~3.12M; budget devnet SOL and avoid churn.
  6. Magic Actions handler must accept Delegation Program owner on plain commit and be idempotent; action failure causes commit-only retry.
  7. Explorer visual check was rate-limited (HTTP 429 on explorer.solana.com); solana.fm HTTP 200 and RPC wallet checks passed.
  8. `AGENTS.md` modified by user is uncommitted; not touched.
- Nothing pushed yet; commits local through Spike F.
- Questions for the human:
  - Deadline exact hour/timezone in `docs/ROADMAP.md` is blank; please confirm.
  - Explicit go-ahead to start Phase 1?
