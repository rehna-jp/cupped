# PHASE 0: Tool check and risk spikes

Time-box: a few hours total. Record results under each spike. If a spike fails, stop and report to the human with evidence.

## Step 0: tool check
- Verify the MagicBlock Dev Skill is available (already installed by the human). Try `/magicblock` in Claude Code, or "use the magicblock skill" in Codex. If missing, install with `npx skills add https://github.com/magicblock-labs/magicblock-dev-skill`.
- Fetch `https://docs.magicblock.gg/llms.txt` and use it as the docs index. Use `https://docs.magicblock.gg/.well-known/search?q={query}` for targeted lookups.
- Save skill version, doc URLs, SDK and crate versions in `docs/MAGICBLOCK_NOTES.md`.

## Spike A: Delegate round trip
Delegate a toy account to the ER, mutate it several times, commit, undelegate.
*Pass:* final state is visible on the base layer. Record tx signatures and latency per ER transaction.

## Spike B: VRF inside the ER
Request randomness from within the ER and have the callback write a value to an account.
*Pass:* a random value appears on-chain with a verifiable proof or request id. Record the latency from request to callback.

## Spike C: Private account
Create an account on the Private ER readable only by its owner. The Dev Skill notes that the permission account must be delegated alongside the permissioned account so member updates execute on the ER. Follow that pattern.
*Pass:* the owner reads it. A second wallet and an unauthenticated read both fail. Save the evidence.

## Spike D: VRF into private state
Combine B and C. The VRF callback writes dice to a private Hand account and a hash commitment to a public account.
*Pass:* the owner reads their dice, the opponent cannot, the public commitment verifies against the dice.

## Spike E: Operational limits and settlement
Measure and record: accounts per delegation, delegation deposit and what is refunded, ER tx latency, commit limits and fees on frequent commits (the Dev Skill mentions limits on simple commits and fees that start after a number of commits), devnet faucet limits, session key support, and how to top up a delegated account's lamports. Test **Magic Actions**: schedule a base-layer instruction to run atomically after an ER commit. *Pass:* a toy "settle" instruction runs on the base layer right after the final commit.

## Spike F: Asset minting and ownership
- Choose the asset standard (candidates: Metaplex Core assets or SPL tokens with 0 decimals). Check which works with the base-layer flow around ER commits.
- Mint three assets to a wallet from a program-controlled collection authority, triggered by a recorded VRF result.
- Verify the assets show in a wallet and on the explorer, and that a second claim of the same draw mints nothing.
- Test escrow and transfer of one asset for the marketplace.
*Pass:* mint, claim-once, escrow and transfer all work on devnet. Record the standard chosen in `DECISIONS.md`.

## Spike G (optional, only if the others are fast): Cranks for timeouts
Check whether a Hydra crank can trigger `claim_timeout` automatically, so timeouts do not depend on a player's client.

## Open questions to answer in `MAGICBLOCK_NOTES.md`
1. How exactly does the Private ER restrict reads to an account owner, and is it live on devnet?
2. Can a VRF callback write to a permissioned account directly?
3. Which timeout mechanism works: client-triggered `claim_timeout`, a crank, or scheduled tasks?
4. How fast is commit and undelegate, and does Magic Actions support the "paid instantly" claim?
5. Do session keys work with ER transactions?
6. How do spectators subscribe to public ER state?
7. Which asset standard is cleanest for minting at settlement and for marketplace escrow?

## Decision gate
- All pass: proceed to Phase 1.
- C or D fails: report immediately. Propose the commit-reveal fallback from `ARCHITECTURE.md` and wait for the human's decision.
- F fails or is unclear: report, and propose the simplest working alternative (for example SPL tokens with 0 decimals, or an in-program ledger with a clearly labeled limitation). Do not silently fake ownership.
- Latency too high for real-time feel: propose mitigations (pre-rolling, optimistic UI) and report.

## Results

### Spike A: Delegate round trip — PASS (2026-12-18)
- Program: `BicwpNKWVSkYtAX6NjrqfxzQbpj9d3vrLw2SH7BuoixM` (deployed devnet tx `42JNwVNHwQLCrFwrJa4ctpQtbENcZ8WSqTdJhBqcGmsPj9Fq3oNmcYSdwqRFZyjnjDCnBMENJkK8FvaFfV7TyLHep`).
- Script/evidence: `spikes/phase0/scripts/spike-a.ts`, `spikes/phase0/evidence/spike-a.json`.
- Base txs: init_toy `3ccbt6HSBtqfdBx3t7At7nxrC1SsdEQdD2jdvZCoJ1nYvyybnvaq8vTCHT2ViGeqbgT1n4qrVpCKR5fbHopPrRjv`; init_leaderboard `2SPwi2hTMiGT2r6dh5oU8u1qTBiCNXm7RzQGcHS8jCZuRTVcJU56iyFbvycTmaHsw452wbNdevm5NkoWkSPwBjCz`; delegate_toy `5Drac2uVhdrfDFPUukdV1kTaKrjp1XshQRcHAhCfsHhprLiABWsjZz7qGoCsFTZmXvAAsYDPNdahj9px51KckThn`.
- Router status: delegated to `https://devnet-as.magicblock.app/` (validator `MAS1Dt9qreoRMQ14YQuhg8UTZMMzDdKhmkZMECCzk57`), base owner `DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh`.
- 5 ER increments: ~2359–2969 ms wall time each via Anchor `.rpc()` (includes confirm); ER count reached 5.
- ER commit: ER sig `3rMKz9edLuG1kSsAZF1183TB8ucGx6aS85DZfsLRybe5YQgX4MeVzif7gLWQxNi6hnwnvkdwHXUoUDoJYnJRXB5c`, 2506 ms; `GetCommitmentSignature` returned base sig `5h8n4gb2fNW8n5PJt9XnGV2qzwUPnBbyJ3S561533kJaxAy6eYHwz3tbCEZcRBvJt6998WoxiAsRfSbMRkCF8apb` (confirmed).
- ER commit-and-undelegate: ER sig `5gj2uA8GX7pSnEyQcRzPtYuBQVWLG1AdCNDUz54iyTkiGCqL5FwZZetcvqcKdCiUaRdoUE6t1gZJjq8j7Lp3uFpD`, 2330 ms; base sig `FqKVFRjkmBub8Xk5bDQ5YAD1FvNfdYbt1Ggabr3QeDdEWwYGypGVZSeho3eMoD7hwMDTGhC7ngLBTC5qv26gNDR`.
- Final base Toy state: `count = 5`, owner restored to program, router `isDelegated=false`.
- Tooling note: devnet now reports `solana-core 4.5.0` and only accepts SBPFv3 binaries; built with Agave 4.4.2 `cargo-build-sbf` (platform-tools v1.57, default `--arch v3`). Older Solana 2.3 CLI builds v0/v1/v2 which fail deployment with `Detected sbpf_version required by the executable which are not enabled`.

### Spike B: VRF inside the ER — PASS (2026-12-18)
- Script/evidence: `spikes/phase0/scripts/spike-b.ts`, `spikes/phase0/evidence/spike-b.json` (redelegated Toy to devnet-as, validator `MAS1Dt9qreoRMQ14YQuhg8UTZMMzDdKhmkZMECCzk57`).
- Redelegate base tx: `2hbyySNdtksBnuAgswyTW6nuGYJN4JDACHS3AecZ3k1m29xXYjfhQPPFkXvMMowQPosN8v9WUD3sEM3JfUJ9aTdp`.
- VRF request on ER: sig `2eY9RpaRpGxc8tfTMJrTch1WQRh5e3mVhbEvsdwJ8Qki5ZC4rGBbUUt1facGyEp455EN3uCtoRrAdZ4A2BgARiW9` (request confirmed in 2476 ms).
- Callback tx on ER: `5P77UPbb3pVvveSJ9MexqpCXuUNxXrqKqVb3SymRLwSo5vCv3W6riuVqoCarnKSWyrswG4yN4gzPVte5Q3VorWTA`; logs show `Vrf1RNUj...` invoking our program `VrfCallbackToy`, `VRF toy roll fulfilled: nonce=1`; no randomness logged.
- Request→callback detected latency: 2844 ms total (request confirmation was ~2476 ms; callback landed ~368 ms after).
- ER Toy after callback: `vrfNonce=1`, `fulfilledNonce=1`, `lastRandom=656b2756a9ae183988c947319cc5caf6ab0f050cbd7e42e9b2303cda1091f8df`.
- Request tx logs show VRF program invoked via CPI (`Idx: 16`), request did not need a manual base fee top-up. Note: request tx is a legacy tx on the ER.

### Spike C: Private account on the Private ER (TEE) — PASS (2026-12-18)
- Script/evidence: `spikes/phase0/scripts/spike-c.ts`, `spikes/phase0/evidence/spike-c.json`.
- Owner `8jKT7SNagJ84SbMA9e2VFzruG6kw6EXTh58HZomhzWRf`; opponent wallet `spikes/phase0/scripts/keys/opponent-keypair.json` (gitignored); Hand PDA `dWjnpkqMSec5tb5te7mwDLRkYjkVTazQNADpBMtr8QB`; roll PDA `rollPda(hand)`.
- Base layer: init_hand `3GYqAxQ1aUj8ugna5Pd88HNCAwtZiP7oDnL9U367M3JsAXBab1Gsu328eGyRXWeiCYrERUQscRZ28M99JhCUoodg`; init_roll `4QdCK44DFriDg3Hz1FRqeMjbm8uDPTnm7Qw8W2eKUxoqCdF46T7bDLpmMtcm7NWuu4HwZNw6L6bkKXiYxFKGCAbj`; delegate_hand `2g8N5juqMokgYFCB183EmZ86gwLwjX5sN1U6s95S8an2GmRKyjBnGzaNiAxj1VsBWSmU4Gf6K3mevFwubEkZ8NuF` with validator `MTEWGuqxUpYZGFJQcp8tLN7x5v9BSeoFHYWQQ3n3xzo`.
- Router finding: devnet `getRoutes` does not list the TEE validator; `getDelegationStatus(hand)` returns `-32604 account has been delegated to unknown ER node: MTEWGuqx...`. Delegation record PDA `E9YaMoeqTBfZq6swLYtY9fqKCfqFB44dVjUgd9S619qN` authority = `MTEWGuqx...`; base account owner = `DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh`. Client therefore connects directly to `https://devnet-tee.magicblock.app` and checks the delegation record authority.
- TEE auth: `getAuthToken` (challenge from `GET /auth/challenge?pubkey=...`, signed with wallet; token expires in 30 days) then connection URL `https://devnet-tee.magicblock.app?token=<token>`.
- ER-local permission flow (per skill `references/delegation.md`): `init_hand_permission` on TEE (sig `4h37QJAkWkg5BMtoDvt592XDdchdz2pnZgkVLL55PAhJFnzh5nTuUY9v8vpM8ufDRGp8NPKMeEtntmK6SyjXaXEP`, 2868 ms) creates EphemeralPermission PDA `permissionPdaFromAccount(hand)` owned by Permission Program (`ACLseo...`, 68 bytes on TEE); no base-layer permission account exists.
- Default visibility before privacy (is_private=false): opponent authenticated read returned the Hand (`hasValue=true`).
- `set_hand_privacy(true)` (sig `2iJE26Y1gYsMZQQz911dSmWY6Vi9EHQNkqG1u3nmFkcaAUdwngqTQEUWzHprCe9QAk6Q1FFufj3vvGh56NoUg2jN`, 2189 ms) with owner as sole member (`TX_LOGS_FLAG | TX_MESSAGE_FLAG | TX_BALANCES_FLAG`).
- Owner write: `write_hand_dice([2,5,1,6,3], round=1, salt=00112233445566778899aabbccddeeff)` sig `2GpwDZNTkdJXMiY3kaTyL8NhHGpas7UJv8eFjUhXvFfcEGcsoGmRMsXhC78PFmbo1CJzef8Mt34wk3kJxjKjnCjF` (2163 ms).
- Owner read via authenticated TEE succeeds: dice `[2,5,1,6,3]`, salt `00112233445566778899aabbccddeeff`, round 1.
- Opponent (its own valid auth token) read fails: `getAccountInfo` returns HTTP 200 `result.value = null` (query-filtered); Anchor fetch error "Account does not exist or has no data ...".
- Unauthenticated raw `getAccountInfo` (no token) also returns HTTP 200 `result.value = null`.
- Base-layer Hand while delegated contains only initial encrypted/undelegated data: decoded dice `[0,0,0,0,0]`, salt all zero, round 0; owner = Delegation Program; the dice/salt byte sequences do not appear in base account data.
- Critical risk recorded: Hand is left delegated to the TEE intentionally; undelegating/committing a private Hand would write plaintext dice/salt to base. Production must never commit/undelegate a live Hand while it holds dice (scrub or keep on TEE per match; this spike does not test undelegate of Hand).

### Spike D: VRF into private state (TEE) — PASS (2026-12-18)
- Script/evidence: `spikes/phase0/scripts/spike-d.ts`, `spikes/phase0/evidence/spike-d.json` (Hand already delegated to TEE from C; PublicRoll delegated to TEE validator `MTEWGuqx...` in this spike, base tx `67ZxQPX5h9wAQrDDoUzLF5KnTQXG6HxN6vGMbVj6mGziLENYN5ymxZcJcDaLkpuWgo6gLA2JqNf74V8tRMkz5wZd`, delegation record `7sKi4N2nRf3LnV2wRH3RGVCFFd4mRjA5L2Tdqac5bpHT` authority = `MTEWGuqx...`).
- Request: `request_hand_roll(nonce=1)` on `https://devnet-tee.magicblock.app?token=<owner>` sig `SgeFfPToho5KqcF6WKgpp3tN9xHE2ML2GoTPNzV8g5XpybnytEHKcpHMnSDt6Ti1LHXcng7Rr4vjoEgZWvqeMJu` (`rpc()` 2333 ms). Request tx is legacy; logs show `Instruction: RequestHandRoll` and VRF CPI (`Idx: 16`).
- VRF callback succeeded into the private Hand and public PublicRoll: detected **3040 ms** after request start (**707 ms** after the request tx confirmed). Owner-authenticated Hand now has dice `[5,3,4,6,1]`, salt `1acc95a046abc8c06073285c2dd5c0ce`, round 2, `pendingNonce=1`, `fulfilledNonce=1`.
- PublicRoll on TEE: round 2, `fulfilledNonce=1`, `diceHash=1765a9863099919a754541aa662b5977530e0f332f48a0c118ef1766a4e63c65`. Client-side SHA-256 `sha256(dice || round_le_u64 || owner || salt)` reproduces the exact hash (commitment verified).
- Visibility after callback: owner reads Hand; opponent (own valid token) and unauthenticated reads of Hand return `value: null`; PublicRoll is public (both opponent token and unauthenticated reads decode the commitment, `hasValue=true`).
- TEE transaction privacy: unauth `getTransaction(requestSig)` returns a redacted tx (0 accountKeys, no logs); with owner token it returns full logs. The VRF callback tx is not listed by TEE `getSignaturesForAddress` for Hand/Roll/VRF identity; fulfillment is proven by state + commitment. No dice/salt appear in request logs; program callback logs only `nonce`, `round`, `commitment`.
- Commit only the public PublicRoll: `commit_roll` ER sig `5pVmUd5K49HyGpjw6GDM2CRRt2n1D193FWv57fip9T1fS4dCbi3qQ6FL6XQstUTLJjHer2HAnuZCTLb9MBmhxYW6` (2255 ms), base settlement sig `5QG8fbBKVHA1bcXRRx7znG22bPmWxu1ruSZEFcmq55roDNXAT7JEVh8ZfZSatAJKjokoVdFbyRGSzChQxBSiyHbd`; base Roll (still delegated-owner on base) decodes to the same `diceHash`/round/`fulfilledNonce=1`. Base Hand still has zeros and contains neither dice nor salt byte sequences.
- Not tested/ignored on purpose: undelegating the Hand (would commit plaintext dice/salt to base). Privacy risk remains for production lifecycle; do not commit/undelegate Hand while it holds dice.

### Spike E: operational limits, commit economics, Magic Actions — PASS (2026-12-18)
- Script/evidence: `spikes/phase0/scripts/spike-e.ts`, `spikes/phase0/evidence/spike-e.json`.
- Versions (`getVersion`): base `solana-core 4.5.0`; devnet-as and devnet-tee both `magicblock-core 2.1.3` (git `v2.1.3`).
- Latency on devnet-as (`increment_toy`): raw `sendRawTransaction` returned in 1225 ms, confirmation via 50 ms `getSignatureStatuses` polling detected at **1633 ms**, slot 1359322567; Anchor `.rpc()` took **2664 ms** (scripts/UI should use raw send + poll for ~1 s faster UX). TEE `.rpc()` in C/D was ~2.2–2.9 s; VRF callback after request confirm was 707 ms (D).
- Magic Action (commit Toy + post-commit `settle_action`):
  - ER tx `commit_toy_with_action` sig `8CHpZKvWBmLebnPFceoYft5kydBeucakdeZzmQbSA5KCKNTLdShKiJCqF7FTo5Sx17W5NMyrYepue816hoZspiK` (3492 ms).
  - Base settlement tx `4agR47cBhNA6Uy5YtMKtRXrv3WNk1krpzmZJbuBFPozdbSYhs3d3dbgCiz36rF4sP5WJ6VHWFfhbGHDgpV2Byhkb` is a **v1 transaction** (CU 36414, err none) containing both the commit and the action: logs `Instruction: SettleAction` / `SettleAction: toy_count=9 high_score=9 settle_count=1`.
  - Base Leaderboard updated: `high_score=9`, `last_toy=CiYuP8ifjYTdYG2nh6k4x2U2cVegFWePaMc7huxZvjz7`, `settle_count=1`; base Toy count=9 (committed).
  - Failure/recovery behaviour observed on first attempt: the action initially failed `Unauthorized` because the base Toy is still owned by the Delegation Program after a plain commit (not by the program). Failed base tx `5Zfdm8r4gZySP6x8APnA1SmLqtRRxWbQqWr8BcvPCGUrBisqj7ApGUMKZnuNSASxGLGhWsoST4Jz9n5kmzweV31L` reverted the action; the committor then removed BaseActions and retried commit-only tx `Vaw86SVd26BTw1vgAa5kbxXRZ5LZcG7zR3fXAXYqHwzmp77czVttqhmGRryPMoQbNKiaatsMi59kqsFAxWhDGPm` (leaderboard unchanged). After accepting both program and Delegation Program owners in the handler and redeploying, the action ran. Lesson: verify handler owner checks for delegated accounts and reconcile base effect, not just ER sig.
  - Direct base call to `settle_action` is rejected: `Signature verification failed. Missing signature for public key 6GqEUavg...` (escrow PDA signer is injected only by Delegation Program). Note: on devnet-as the escrow PDA was never funded or created; the action still succeeded because the handler needs no escrow lamports.
- Undelegation economics (delegation cleanup):
  - Delegation PDAs: record `4eRsuG2jg3S11MoH33Xjgsp2Mm3fFxEjmbmp2r9itM5c` (96 B, 1,559,040 lamports) + metadata `7LhsQ86LdmaFyFKLzhb9LVKWNyFbx3Y3es5ZgPr6Ywmq` (96 B, 1,559,040 lamports) = **3,118,080 lamports** deposit.
  - Re-delegate payer delta: **-3,123,080 lamports** (3,118,080 deposit + 5,000 tx fee).
  - `commit_and_undelegate` after 2 commits (incl. failed-action commit): ER sig `5d2uu38AHubqGBjf1DyAQPhZcfg5KWAoVJUjW6Bf2AEwMR99tYxEs4CLzqxqq6xoaw4YBAPDrq6D5q8iAPW1Mkp` (2582 ms), base sig `4JjPPFMwnGPNmVwEuVahMFgWfaRQwp7DguyPNzQkW8VSnp4gDJy7Xqj97EtN9P9vA5cjjfsBUXZfdbaZ2dGUBCL8`; payer delta **0** (refund 0): cleanup charge `3,000,000 + 1,000,000 * max(last_commit_id - 1, 0)` = 4,000,000 > deposit 3,118,080, capped, so entire deposit is consumed. Base tx balance deltas: 2,806,272 to `2fEe...` and 311,808 to `7Jrk...`; record+metadata closed. Toy final owner = program, count preserved (9).
  - After redelegation and 10 plain commits: `commit_and_undelegate` ER sig `awJf5AcHWTqdFm4jeyafyxUqBxJwqYA48BodSbqW75dNNy96Mza1abarFSjbdtjTLQ8yJFpF1Y1BFSUkYUxUkAq` (2749 ms), base sig `3TDNSc2ToABsr5PbFwNTqC4Q78dzV1WxehC1qVuHWP4WEzo4QkZi7WcRGVdPQUwoFsYA7iJnNpNZSzWoaEByTpNK`; payer delta **0** (cleanup charge 12,000,000 capped to 3,118,080); base count preserved (9).
- Commit cap (validator 2.1.3, fresh delegation, no fee vault):
  - Plain commits 1–10 succeeded (sig list in evidence; each `.rpc()` 2412–3516 ms, 10 commits in 28,743 ms total).
  - 11th plain commit rejected during simulation with `custom program error: 0xa0000000` (cap enforced at scheduling on validator 2.x).
  - `commit_and_undelegate` is exempt from the cap and still succeeded after 10 commits.
- Not live-tested (documented from skill `fees-and-commit-economics.md` / `session-keys.md` / `lamports-topup.md`; recorded explicitly in evidence `notLiveTested`):
  - fee-vault path: requires a delegated payer PDA + validator-scoped `magic_fee_vault`; commits 1–25 no live debit, commit 26+ debits 1,000,000 lamports per committed account; Base Action 50,000 micro-lamports per CU (200k CU = 10,000 lamports), callback attach 5,000 lamports.
  - multi-account commit bundles (builder supports arrays; tested only 1 account), devnet faucet, session keys (no session-key instruction in spike program), lamports top-up helper on base.

### Spike F: asset minting and ownership (SPL Token 0 decimals) — PASS (2026-12-18)
- Script/evidence: `spikes/phase0/scripts/spike-f.ts`, `spikes/phase0/evidence/spike-f.json`. Standard chosen: **SPL Token, 0 decimals, supply 1 per item, PDA mint per (draw, index), PDA mint authority** (recorded in `docs/DECISIONS.md`).
- Collection initialized: `B9vmci1A1UEmCE5LtyonGZ3WQnB7n5WDLVGAQoRsuxZp` admin `8jKT7SNagJ84SbMA9e2VFzruG6kw6EXTh58HZomhzWRf`, mint authority PDA `5ZKGPx7LRiZpQ1tnDpTeaG3Nsj7pYqT79Ud5jRoXJEtX`; init tx `5yEi1PnaYWFD6tRfQoQqRBU6AGAoPmqvZ9t8Javj59bCkxNaaRg3eaemW6baJkrBCL8pwzyvZWKntLfQpPAVBMnL`.
- Pack draw `draw_id=1` PDA `6Re4qC9aSVGh5WUiXvFFGZe3raUaRmPTd9jcvJgTkHoy` created base tx `hdUnL1LzJAdCSMiWBPYb8QVCZNy8i1z3zYuxsmyxk3uCY6ht9HAVQR9Z7C32Q5qTCTLLMes4MiejYznHgiEbsGR`.
- Base-layer VRF request (`request_pack_draw`, base queue `Cuj97...`, fee-paying): sig `5ogeAmeeNizW3juqKq58yAW8wZn6iX7yKTnXCpZ9hg5x56KMVZPXGN3WLxa1TDTd2F3vEikTjENA1XWUFUM4UWdk`. VRF callback marked draw `DRAWN` with `vrfNonce=1`/`fulfilledNonce=1` in **2502 ms** from request start (1347 ms after request `.rpc()` returned): `randomness=5d629f0b02898ab295f1c55e33ac57829a3bb5476f6f9356c4fa119fd151c145`; derived items match client SHA-256 derivation ([slot, rarity, seed]: `[{'slot': 1, 'rarity': 0, 'seed': '22ffa5730cb9b21c'}, {'slot': 1, 'rarity': 0, 'seed': 'cdc0672971486eb6'}, {'slot': 0, 'rarity': 2, 'seed': '05566ef4fc2c6898'}]`). No randomness leaks into hidden dice; pack items are public draw output.
- `claim_pack` minted 3 assets base tx `5zbDG3cUbFVRxmuH854ZqnmqZnW4Q88qJhrr29UHp4nyAvhJFWzSqXg8k1oKiF1oHtwijuGtaiuYTBkeAXshS3Jz` (1150 ms): `collection.totalMinted=3`, mints `C4BRhRWVKCRySVZfQN2sZYDacYWRfYcCKXporG3F3nh6`, `zi2L6LQXqgzbfZQ7eGUjnvzQYxHKyWVADgDwNqdAmSN`, `CiKmBdYTibCkDxzpVcEuPPFrrzRECP5Fu8TLMugNW1XA`; each SPL mint has decimals=0, supply=1, mint authority = mint authority PDA `5ZKGPx7LRiZpQ1tnDpTeaG3Nsj7pYqT79Ud5jRoXJEtX`, and owner ATAs each hold amount 1.
- Wallet visibility: RPC `getParsedTokenAccountsByOwner` for owner shows all 3 mints with amount `1` / decimals `0` (`walletShowsClaimedMints=true`). Solana FM address pages returned HTTP 200 for all 3 mints; `explorer.solana.com` returned HTTP 429 to automated fetch (rate limit), so visual explorer check is URL-only (links in evidence). Mints are standard SPL token accounts and show in any wallet/explorer.
- Claim-once/idempotency: second `claim_pack` fails `InvalidPackStatus` (error 6006, status already CLAIMED); `collection.totalMinted` stays 3, mint lamports unchanged, all supplies stay 1 (mints nothing).
- Marketplace escrow: `list_item(price=0.01 SOL = 10,000,000 lamports)` base tx `4D3eNq5oGM3aqueUz8y59vG2iGbC6GPqSadC4rNoHZNRuCrwAfzHaKN3uAoSBvzD9QUYMsjMEUJfQ72QZeByKUo4` transferred 1 token from seller ATA to listing-owned escrow ATA `5Xt8TBrkqi5VsXwg3225RCh9JgGjbV7J5Vkn3CCYB6K9` (owner = listing PDA `jgLg1LaJbfP3wjJqxzSYStczL3p43y4fnXjzYPh1dJU`); seller ATA amount 0, escrow amount 1, listing active.
- Buy/transfer: buyer (opponent wallet, pubkey `EBmvkgF4vLPNL2qchVTLrQMVk2AZrVJCPkj1FZtZANDc`) `buy_item` base tx `2RVzZGwjACLz2LFt2sYf5fF72ehdkVf35xHQNxKpooSgDCW8zFStMZ5CYrmjdijd5GvBSmtRg9p5LjBbvnhwx2KT` paid seller exactly +10,000,000 lamports and received the escrowed token (buyer ATA amount 1, escrow 0, seller ATA 0, listing active=false, buyer wallet parsed token accounts show mint amount 1 decimals 0). Second `buy_item` fails `ListingInactive` (6009), buyer lamport delta 0, token unchanged.
- Note: spike program stores item traits (slot, rarity, seed) in the `PackDraw` account; SPL tokens have no on-chain metadata. Production can keep on-chain traits in program accounts and/or add optional Metaplex Core metadata later without changing ownership/escrow flow.

