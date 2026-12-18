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
