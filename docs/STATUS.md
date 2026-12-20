# STATUS

Last updated: 2026-12-20 (Phase 3 ER game logic COMPLETE on devnet; continuing to Phase 4 under standing instruction to M1)

## Current phase
Phase 3: **COMPLETE** (delegated ER game logic deployed and proven end-to-end on devnet with two keypairs). Proceeding to Phase 4 (web client) next, then Phases 5–6 to M1 checkpoint.

## Done (Phase 3)
- Program (`programs/cupped/src/lib.rs`, production IDL 22 instructions including `process_undelegation`; devnet program `G6vasp6BiBnCAeMSeZaCp6icRRA6jefhHh3rcsVaKpRS`):
  - Added production instructions: `init_hand`, `delegate_hand`, `start_match`, `delegate_match`, `init_hand_permission`, `request_roll`, `vrf_roll_callback`, `place_bid`, `challenge`, `claim_timeout`, `leave_match`, `scrub_hand`, `finish_match`, `settle_match_action`.
  - `init_hand` creates per-seat base Hand PDA pre-funded for base rent + ER permission rent (hand prefund 599,977 lamports = base rent 594,825 for 103-byte account + `(101+60)*32` = 5,152 lamports permission rent). On TEE, Match is 601 B (8 discriminator + 593 B body) and Hand is 103 B (8 + 95). `delegate_hand` delegates a Hand to TEE validator `MTEWGuqx...`; `start_match` validates all Hands zero/delegated and initializes Match for play (`Status::Delegated`); `delegate_match` delegates Match PDA to TEE.
  - ER-local private permission via `init_hand_permission` (owner-only `EphemeralPermission`, 101 B, private, default zero-flag program member + owner member flags `TX_LOGS_FLAG|TX_MESSAGE_FLAG|TX_BALANCES_FLAG = 14`).
  - `request_roll` verifies all Hands have private owner-only permissions and invokes scoped VRF (`DEFAULT_EPHEMERAL_QUEUE`); `vrf_roll_callback` writes derived dice/salt to private Hands and commitments to public Match. `place_bid`/`challenge`/`claim_timeout`/`leave_match` bridge to shared Rust rules mirror (`rules::*`); `challenge` verifies commitments, writes public reveal (`last_*`, `revealed_dice`, `revealed_counts`) only at challenge time, clears commitments.
  - `scrub_hand` zeroes dice/salt/round inside TEE and closes the ER permission; `finish_match` requires every Hand scrubbed and permission closed, then single terminal `commit_and_undelegate` of Match + Hands with post-commit Magic Action `settle_match_action` paying fee/winner(s) from base Vault.
  - Rules/TS agreement: Rust mirror replays shared JSON vectors (13 vector tests) alongside TS rules tests (48). Host Rust unit tests now 19/19 (includes private-permission byte-layout and closed-permission tests); Anchor integration tests 30/30 (`bash scripts/test-program.sh`, Agave 4.4.2 SBPFv3).
- Devnet e2e (`scripts/e2e-phase3.ts`, `npm run e2e` / `npm run e2e:phase3`):
  - Initialized devnet Config at PDA `ENNMsiPxCF8pbaHp1qeqShMzovjKiEKaEbc9CoVKchKy` (admin/host `8jKT7SNagJ84SbMA9e2VFzruG6kw6EXTh58HZomhzWRf`, treasury `4HKoiNgq41PXCNJL9vgxxWJnE6xN9K89RaCMQd9SsWJa`, fee 250 bps, turn 20 s, min stake 1,000,000, max stake 1,000,000,000, cap 6, starting dice 5, emergency timeout 86400 s; next match id now 4).
  - Main 2-player match (id 2) between main wallet (seat 0/host) and generated opponent keypair (seat 1, `7BbJ7treTFh8LkYuRScVRNnuDw8EHqcSFjNYVvAkC2jx`, keys gitignored): create, join, init/delegate Hands, start, delegate Match, create permissions for both owners, 9 VRF rounds (rounds 1–9; request_roll → VRF callback → owner reads → place_bid → challenge; 9 challenges resolved) ending `Finished` with winner seat 1, ranking `[1,0,...]`; every round commitments matched owner-read dice/salt via shared SHA-256; public Match readable unauthenticated (601 B) at all times.
  - Privacy negatives: opponent-auth `hand.fetch(hostHand)` failed "Account does not exist or has no data"; opponent raw RPC / unauth raw RPC / host raw RPC for other Hand / unauth raw RPC all returned `value: null` before roll and during live rounds; owner reads own Hand. Permission layout inspected: 101 B, disc 1, bump 254, isPrivate true, permissionedAccount = Hand, members `[flags 0 = program ID, flags 14 = owner]`.
  - Scrub + finish: both Hands scrubbed in TEE (`dice [0,0,0,0,0]`, `salt 000...`, `round 0`, permission closed/absent on TEE); `finish_match` ER sig `qTLsM3erkQs95yPZRyU4pKrfZyZgYDexs8XdseqMGcYuHW7st2Vpw8ADk4yQ1rx3LMoscvWAhci2LZiHzXYpdWb`; base settlement tx `tVMSLDpNx2YWzEEGfcnL4ujW66xuPN1bukMrykGvBVc33zFt2P8Afc6S6rDkNsK2FHNrkgo2mi3Vg81KPvU9pbe` (v1, fee 94,680 lamports paid by TEE validator, event `matchSettled`).
  - Settlement: Vault `settled=true`, `totalDeposited=2,000,000`, `totalPaidOut=2,000,000`; event fee `50,000`, net `1,950,000`, payout to seat 1 `1,950,000`; tx balance deltas vault `-2,000,000`, treasury `+50,000`, winner `+1,950,000` (no extra); base Hands owned by program with `dice=0`, `salt=0`, `round=0`; 18 hidden salts checked across 9 rounds, 0 found in base Match/Vault/Hand data.
  - Magic Action ordering observed: in the base v1 settlement tx, `SettleMatchAction` executes before the three `ProcessUndelegation` calls, so at action time base Match owner is still Delegation Program -> `matchSettled.baseStatusUpdated=false`; base Match stays `Finished` (status 6) with committed winner/ranking while `Vault.settled=true` guards idempotence. A second direct `settle_match` call fails `VaultAlreadySettled` (6012).
  - Delegated-path `emergency_refund`: second match (id 3) delegated to TEE then base `emergency_refund` submitted after timeout=0 (config temporarily updated then restored to 86400): refund tx `2hHQSAEscChy7aWGsfFxc3agsWATKmWZRmGmM6nGKhVtQLALpacp5TuGTgg7kRXdeYAy9PaEeheBh3BFfRAgkm1E` (fee 5,000 by host), Vault settled/paid 2,000,000, vault delta `-2,000,000`, opponent `+1,000,000`, host `+995,000`, base Match owner still Delegation Program (`DELeGG...`), event `baseStatusUpdated=false`; second refund rejected `VaultAlreadySettled`. Final config restored (`emergencyTimeoutSeconds=86400`, fee 250, treasury above).
  - Devnet leftovers cleaned/noted: match 0 created during an earlier failed script run was cancelled (`49tcLK7QS1ag13os7wqFsMPMyvym9uYUrppm7gLxGvqsxu3iDGWS7jjTosswZej7XXKXzhDVv2EpGHCE3DvypmSz`, host refunded 1,000,000); match 1 from an earlier script iteration settled successfully; match 2 settled; match 3 remains delegated on base after refund (expected for delegated-path refund; Vault settled).
- Deployment: production `anchor build` + `npm run deploy:devnet` upgraded devnet program (ProgramData `9GJSBYVr5uDi2Purziq8VVMvp1nN1MPbzvwocctAdfnp`, data length `727,704` bytes, deploy sig `3ZHHrWPhGJU2WTRDiSZKK3jqQQRGT9frPP2hV2aZ9ZHkyLfrRzEWGs1Te6bvKcSgedwaVPLjRM8MdzANKcRUqzEW`, slot `535002172`); production IDL excludes `test_set_round`/`test_finish_match`.
- Root devDependencies added: `@magicblock-labs/ephemeral-rollups-sdk@0.18.2`, `tweetnacl@^1.0.3`; npm scripts `e2e` -> `e2e:phase3` (`tsx scripts/e2e-phase3.ts`). Evidence in `evidence/phase3-e2e.json`.
- `npm run typecheck` clean after script/package changes.

## Phase 3 evidence
- `bash scripts/test-program.sh` -> host Rust 19 passed, 0 failed; Anchor integration 30 passed, 0 failed (local validator `--features test-harness`).
- `npx tsx scripts/e2e-phase3.ts` -> exit 0, PASS; full machine-readable evidence in `evidence/phase3-e2e.json` (45 steps, tx signatures, privacy negatives, permission layout, 9 rounds with revealed dice/counts, scrubbed hands, base settlement deltas, delegated emergency refund).
- `npm run test:rules` -> 48 tests pass (including shared vector replay; Rust vectors replay same JSON).
- Mocked/faked in Phase 3: **none in the devnet e2e** — real TEE delegation, real ER-local private permissions, real VRF randomness, real challenge reveals, real scrub and terminal commit-and-undelegate with Magic Action settlement, real delegated-path emergency refund. Local Anchor integration tests still use the local-only `test_finish_match` harness behind Cargo feature `test-harness` (excluded from production build/IDL) to fabricate a Finished base Match for unit-level settlement checks; that harness is never used in the devnet e2e.

## Done (Phase 2)
- Anchor program `programs/cupped/src/lib.rs` (program ID `G6vasp6BiBnCAeMSeZaCp6icRRA6jefhHh3rcsVaKpRS`, keypair `keys/cupped-keypair.json` gitignored):
  - Accounts: `Config` (109 B + 8), `Match` (527 B + 8, seat arrays sized 6), `Vault` (267 B + 8, program-owned PDA `[b"vault", match_key]`).
  - Instructions: `initialize_config`, `update_config`, `create_match`, `join_match`, `cancel_match`, `emergency_refund`, `settle_match`.
  - Settlement `compute_payouts`: fee = floor(pot * fee_bps / 10000); winner-takes-all or 60/30/10 split (4+ players, first/second floored, third takes exact remainder); validates Finished status, ranking permutation and winner == ranking[0].
  - `Vault` snapshots `match_key`, `match_id`, `stake`, `emergency_deadline`, `total_deposited`, `total_paid_out`, `player_count`, `players[6]`, `settled`, `bump` so `emergency_refund` never reads delegated Match/Hand state. Stakes via System Program transfers; payouts via direct program-owned lamport debits leaving rent-exempt balance intact.
  - `settle_match` accepts base Match owned by the program or by the Delegation Program (`parse_match_unchecked`); idempotent via `Vault.settled`; marks base Match `Settled` only when program-owned.
  - Local-only test harness: Cargo feature `test-harness` adds admin-only `test_finish_match(winner_seat, ranking)`; excluded from default builds (deploy script asserts production IDL has no `test_finish_match`).
- Tests:
  - Rust host unit tests in `programs/cupped/src/lib.rs`: 8 pass (serialized sizes, payout/fee invariants and failure cases, config validation).
  - Anchor integration tests in `tests/cupped.ts`: 19 pass (config init/update/rollback/snapshot, create bounds/cap/split, vault/Match layout and lamport accounting, join seats/duplicate/wrong-vault/status transitions, cancel auth/recipients/ordering/funded rejection/single refund, emergency early rejection/timeout0/ordering/idempotence/Finished+Funded refunds, settlement wrong treasury/vault/recipients/non-finished rollback, WTA 250 bps, split 4p 1000 bps exact remainder/ascending seat order, zero-fee WTA, double settle/emergency/join/cancel-after-settle guards).
  - `npm run test:rules` regression: 48 pass; `npm run typecheck` clean.
- Tooling/scripts: `Anchor.toml`, root `Cargo.toml`/`Cargo.lock`, `programs/cupped/Cargo.toml`; `scripts/test-program.sh` (Rust host + Anchor tests with Agave 4.4.2 PATH), `scripts/deploy-devnet.sh` (devnet-only guard, production build, IDL guard, deploy/verify); `package.json` scripts `test`, `test:program`, `deploy:devnet`; `.env.example` adds `CUPPED_PROGRAM_ID`, `CUPPED_PROGRAM_KEYPAIR`; `scripts/lib/devnet.ts` size constants updated (`match` conservative 900, `vault` 275).
- Docs updated: `docs/ARCHITECTURE.md` (actual layouts/instructions), `docs/DECISIONS.md` (Phase 2 decisions), `docs/MAGICBLOCK_NOTES.md` (versions/SBPFv3/deploy facts), `docs/DEVNET_BUDGET.md`.

## Phase 2 evidence
- `bash scripts/test-program.sh` -> host unit tests 8 passed; Anchor integration tests 19 passed, 0 failed (built with `--features test-harness`).
- `anchor build` (default features, Agave 4.4.2 PATH) -> production IDL instructions: `cancel_match, create_match, emergency_refund, initialize_config, join_match, settle_match, update_config` (no `test_finish_match`).
- Devnet deploy via `npm run deploy:devnet`: program `G6vasp6BiBnCAeMSeZaCp6icRRA6jefhHh3rcsVaKpRS`, ProgramData `9GJSBYVr5uDi2Purziq8VVMvp1nN1MPbzvwocctAdfnp`, data length `298,992` bytes, deploy sig `25xZFg2Vc3v8zPAGvPY9SpCcpJdM5L3ty4C4cqPycgHFjMwLRRjDWUSJNjMRUy5M9zD1eEG7cAChxZ1LzPSa8mmT`, slot `534645299`; main wallet balance after deploy `7.447727825 SOL`.
- Implementation commit: `feat(program): ...` + phase-completion commit `phase 2: base-layer program complete`.
- Mocked/faked in Phase 2: **settlement/emergency integration tests use the local-only `test_finish_match` harness instruction** because ER finish does not exist until Phase 3; default/production builds exclude it. The Delegation-Program-owned Match path in `settle_match`/`emergency_refund` is implemented but **not yet exercised on-chain**; it will be tested on devnet in Phase 3 with real delegation. No other mocks.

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
- Phase 2: Anchor settlement/emergency tests use the local-only `test_finish_match` instruction behind Cargo feature `test-harness` (never built into devnet/production artifacts; deploy script checks the production IDL). The delegated-owner (`Delegation Program`) base `Match` path in `settle_match` and `emergency_refund` is implemented but only exercised locally once Phase 3 adds real delegation.
- Phase 3: no mocks in the devnet e2e (real TEE, VRF, private permissions, scrub, terminal commit-and-undelegate + Magic Action settlement, delegated-path `emergency_refund`). Local Anchor integration tests still fabricate Finished matches with the local-only `test_finish_match` harness as above; production IDL excludes it.

## Next step
Phase 3 complete and committed locally (`phase 3: ER game logic complete` evidence in `docs/STATUS.md`). Start Phase 4: 2-player web client, then Phases 5–6 to M1 (`v0.1-demo`), stopping at M1 checkpoint.

## Phase 3 working notes (complete)
- Read MagicBlock Dev Skill `.agents/skills/magicblock` + Phase 0 spike code before writing ER code.
- Added `ephemeral-rollups-sdk = "0.18.2"` with `anchor-compat`; Rust rules mirror replays shared `packages/rules/vectors/*.json`.
- ER instructions: start/delegate Match + private Hands, request_roll + VRF callback, bid, challenge/reveal, timeouts, leave, finish; scrub Hand then terminal commit-and-undelegate Match with post-commit Magic Action `settle_match_action`.
- Devnet scripted 2-keypair match settled through delegated `Match` path; negative tests prove opponent cannot read Hand and base Hand is zeroed after settlement.
- Commit per task; stop only at M1 or blocker.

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
