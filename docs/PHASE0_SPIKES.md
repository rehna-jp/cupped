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
(Agent fills in: spike, date, evidence links, notes.)
