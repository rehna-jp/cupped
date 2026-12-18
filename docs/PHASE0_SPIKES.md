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

### Spike B: VRF inside the ER — PASS (2026-12-18)
- Script/evidence: `spikes/phase0/scripts/spike-b.ts`, `spikes/phase0/evidence/spike-b.json` (redelegated Toy to devnet-as, validator `MAS1Dt9qreoRMQ14YQuhg8UTZMMzDdKhmkZMECCzk57`).
- Redelegate base tx: `2hbyySNdtksBnuAgswyTW6nuGYJN4JDACHS3AecZ3k1m29xXYjfhQPPFkXvMMowQPosN8v9WUD3sEM3JfUJ9aTdp`.
- VRF request on ER: sig `2eY9RpaRpGxc8tfTMJrTch1WQRh5e3mVhbEvsdwJ8Qki5ZC4rGBbUUt1facGyEp455EN3uCtoRrAdZ4A2BgARiW9` (request confirmed in 2476 ms).
- Callback tx on ER: `5P77UPbb3pVvveSJ9MexqpCXuUNxXrqKqVb3SymRLwSo5vCv3W6riuVqoCarnKSWyrswG4yN4gzPVte5Q3VorWTA`; logs show `Vrf1RNUj...` invoking our program `VrfCallbackToy`, `VRF toy roll fulfilled: nonce=1`; no randomness logged.
- Request→callback detected latency: 2844 ms total (request confirmation was ~2476 ms; callback landed ~368 ms after).
- ER Toy after callback: `vrfNonce=1`, `fulfilledNonce=1`, `lastRandom=656b2756a9ae183988c947319cc5caf6ab0f050cbd7e42e9b2303cda1091f8df`.
- Request tx logs show VRF program invoked via CPI (`Idx: 16`), request did not need a manual base fee top-up. Note: request tx is a legacy tx on the ER.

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
