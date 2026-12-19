# ARCHITECTURE: How Cupped is built

> The MagicBlock mechanics below were verified in Phase 0 (see `docs/PHASE0_SPIKES.md` and `docs/MAGICBLOCK_NOTES.md`). Where reality differs, this file and `docs/DECISIONS.md` are updated.

## System diagram
```
 Players (wallet / session key)          Spectators (no wallet)
        |                                       |
   [Web client] <-- account subscriptions --> [Spectator + Replay + Fairness pages]
        |                                       ^
        | tx: stake, bid, challenge             | public events
        v                                       |
+---------------------+  delegate   +---------------------------+
| Solana base layer   | ----------> | Private Ephemeral Rollup  |
| Cupped program      | <---------- | Match (public), Hands     |
| Vaults, bot profiles|  undelegate | (private), VRF, bet pools |
+---------------------+  + settle   +---------------------------+
        ^                                   ^
        | payouts                           | signs as ordinary players
   [Indexer / API] <-- reads public state --[Bot service: N bot identities]
```

## Components
1. **Program (Anchor, Rust).** Base-layer instructions (escrow, delegation, settlement, minting, marketplace) and ER instructions (game logic, VRF draws) in one program.
2. **Private ER.** Hosts live match state. Hand accounts are readable only by their owner via the Private ER permission mechanism.
3. **VRF.** Requested inside the ER at the start of each round. The callback writes dice into Hand accounts and commitments into Match.
4. **Web app (Next.js or Vite, React, TypeScript).** Lobby, table, bot challenge, spectator, replay, fairness, share cards.
5. **Bot service (Node, TypeScript).** Runs many bot identities, each a keypair plus a strategy module. Reads only its own Hand.
6. **Indexer + API.** Subscribes to public state and transactions, stores an event log (Postgres or SQLite), serves the lobby, history, replay, fairness data and bot profiles. Also generates share images. **Verified in Phase 1:** public accounts delegated to the TEE (for example the public `Match`, analogous to the Phase 0 public `PublicRoll`) are readable without an auth token, and unauthenticated WebSocket `accountSubscribe` is accepted on the TEE (`experiments/evidence/tee-public-read.json`). The indexer reads public TEE accounts via unauthenticated RPC/WebSocket plus base-layer settlement transactions. Fallback only if the TEE later blocks public reads: run the indexer as an authenticated relay holding a service TEE token and fanning public-only account state out to spectators; it must never hold Hand access/permission.
7. **Shared rules package.** Pure TS functions and JSON test vectors used by client, bot, indexer and tests, mirrored in Rust.

## On-chain accounts

### Base layer
- `Config` (singleton PDA `[b"config"]`, 109 B + 8 discriminator): `admin`, `treasury`, `fee_bps`, `turn_seconds`, `min_stake`, `max_stake`, `max_players_cap`, `starting_dice`, `emergency_timeout_seconds`, `next_match_id`, `bump`. `payout_mode` is chosen per match at `create_match` (winner-takes-all or 60/30/10 split for 4+ players).
- `Match` (PDA `[b"match", match_id_u64_le]`, 527 B + 8 discriminator; program-owned while on base, delegated to ER during live play): Phase 2 layout includes `match_id`, `host`, `stake`, `max_players`, `player_count`, `payout_mode`, snapshotted `fee_bps`/`turn_seconds`/`starting_dice`, `status`, `created_at`, `emergency_deadline`, `vault_bump`, fixed length-6 `players`/`active`/`dice_count`/`timeout_streaks`/`elimination_order`/`final_ranking`/`commitments`, `elimination_len`, `ranking_len`, `winner_seat`, `round`, `starter_seat`, `turn_seat`, `turn_deadline`, `standing_bid_qty`, `standing_bid_face`, `bid_seat`, `bids_in_round`, `vrf_pending` (Phase 3 extends with VRF request id / reveal log as needed).
- `Vault` (program-owned PDA `[b"vault", match_key]`, 267 B + 8 discriminator): `match_key`, `match_id`, `stake`, `emergency_deadline`, `total_deposited`, `total_paid_out`, `player_count`, `players: [Pubkey; 6]`, `settled`, `bump`. Holds all stakes until settlement; stores the player/stake/deadline snapshot so `emergency_refund` depends only on base Vault state. Stakes arrive via System Program transfers; payouts are direct program-owned lamport debits that leave the vault rent-exempt balance untouched.
- `BotProfile` (PDA per bot): `authority`, `name_hash`, `matches`, `wins`, `bluffs_called_right`, `bluffs_total`, `bankroll_hint`.
- `BetVault` (PDA per match): holds side bets.

### Delegated to the ER
- `Match` (public):
  - Identity: `id`, `host`, `stake`, `max_players`, `status`.
  - Seats: `players: [Pubkey; 6]`, `dice_count: [u8; 6]`, `active: [bool; 6]`, `timeouts: [u8; 6]`.
  - Round: `round`, `turn_seat`, `starter_seat`, `bid_qty`, `bid_face`, `bid_seat`, `bids_in_round`, `turn_deadline`.
  - Fairness: `commitments: [[u8; 32]; 6]` for the current round, `vrf_request_id`, `vrf_pending`.
  - Log: `last_reveal: Option<Reveal>` (hands and result of the previous challenge, written only at challenge time).
  - Result: `winner_seat`, `final_ranking`.
- `Hand` (private, one per seat): `owner`, `match`, `round`, `dice: [u8; 5]`, `salt: [u8; 16]`. Readable only by `owner` during the round.
- `BetMarket` (public): `kind`, `pools: [u64; 6 or 2]`, `closes_at_round`, `status`. `Bet` records per bettor.

### Status enum
`Open, Funded, Delegated, AwaitingRoll, InRound, Revealing, Finished, Settled, Cancelled`.

### Hand lifecycle and settlement policy (approved decision)
- Each `Hand` is delegated to the TEE and has an ER-local `EphemeralPermission` making it readable only by its owner. It is never plain-committed while it holds dice or salt.
- **No per-round commits.** During the match all game state (Match and Hands) lives on the TEE. Bids, challenges, VRF callbacks and reveal updates are gasless ER transactions. There is one commit per match, at match end, not after every bid or round. This stays well inside the 10 commit-per-delegation cap.
- **Settlement sequence (inside the TEE):**
  1. Final round resolves and the winner/ranking is written to the public `Match` (public reveal data from a challenge may be written at challenge time because it is already public at reveal).
  2. For every seat, `scrub_hand` sets `dice = [0;5]`, `salt = [0;16]`, `round = 0` (and clears pending VRF nonces) **inside the TEE while the account is still private**.
  3. `commit_and_undelegate` the scrubbed Hand accounts, then `commit_and_undelegate` the public `Match` once with a post-commit Magic Action `settle_match` (payout + pack grant). Hand undelegation writes only the zeroed state to base; tests must assert the base-layer Hand account has zero dice/salt and contains no dice/salt byte sequences after settlement. Never call commit on a Hand before scrubbing.
  4. `settle_match` is idempotent and checks whether the base account owner is the program or still the Delegation Program (see Phase 0 Spike E); the indexer/UI reconciles base payout effects, not just ER signatures.
- **Failure trade-off:** because there are no intermediate commits, an ER outage mid-match loses only live match state, not funds. Stakes stay in the base `Vault`; `emergency_refund` on base (after a long deadline) refunds every seat from the Vault's own player/stake/deadline snapshot, never reading or depending on delegated Match/Hand state. If the base Match is program-owned it is also marked `Cancelled`; if it is still owned by the Delegation Program, `Vault.settled` is the authoritative idempotence guard. The emergency path is tested in Phase 2 (program-owned) and Phase 3 (delegated path).

## Instructions

**Base layer**
- `initialize_config(fee_bps, turn_seconds, min_stake, max_stake, max_players_cap, starting_dice, emergency_timeout_seconds, treasury)`; `update_config(...)` (admin only). Validates ranges (fee <= 10000 bps, turn 1..=3600 s, min_stake >= 1, max_stake >= min_stake, cap 2..=6, starting_dice 1..=5, emergency_timeout >= 0, nonzero treasury).
- `create_match(stake, max_players, payout_mode)`: host signs and is auto-seated at seat 0; creates Match + Vault, snapshots fee/turn/starting_dice/emergency deadline, transfers host stake into Vault. Split mode requires `max_players >= 4`.
- `join_match`: transfers `stake` into Vault, assigns next seat, duplicates rejected, fills Open -> Funded when the last seat joins. Only base program-owned Match.
- `cancel_match`: host only, Open only; refunds every joined player in seat order (host + remaining accounts seats 1..n-1), marks Match Cancelled and Vault settled.
- `start_match`: delegates Match and all Hand accounts to the ER. Requires at least 2 seated. (Phase 3)
- `settle_match`: reads Finished Match from program-owned or Delegation Program-owned base account, validates canonical PDAs/Vault consistency/treasury = config.treasury, pays fee to treasury and net per `payout_mode` to remaining accounts in ascending seat order (only seats with nonzero payout), marks Vault settled and updates base Match status to Settled only if program-owned. Permissionless, idempotent via `Vault.settled`. Invoked as a Magic Action attached to the single terminal Match commit.
- `emergency_refund`: permissionless after `Vault.emergency_deadline`; refunds each seat's stake from Vault state (remaining accounts in seat order) exactly once; best-effort base Match status update to Cancelled only when program-owned.
- Test-only `test_finish_match` (gated behind Cargo feature `test-harness`, excluded from default/devnet build) lets local Anchor tests place a base Match into Finished state for settlement tests.
- `register_bot`, `update_bot_profile` (called from settlement) (later phase)
- `fund_bet_vault`, `settle_bets` (later phase)

**Inside the ER**
- `request_roll` -> `vrf_callback`: derive dice per seat with domain separation (`seat`, `die_index`, `round`), derive salt, write Hands, write commitments, set `InRound`, start timer.
- `place_bid(qty, face)`: checks turn, active seat, bounds, strictly higher.
- `challenge()`: requires a standing bid. Reads all Hands, verifies each against its commitment, resolves, writes `last_reveal`, decrements the loser's dice, eliminates at 0, picks next starter, then `request_roll` or `Finished`.
- `claim_timeout()`: only after `turn_deadline`.
- `leave_match()`: forfeits the seat.
- `place_bet(market, choice, amount)`: spectators only, caps enforced, market must be open.
- `resolve_markets()`
- `scrub_hand()`: inside the TEE, zeroes `dice` and `salt` (and round/nonce fields) on a Hand before terminal undelegation.
- `finish_and_undelegate()`: marks the match `Finished`, writes winner/final ranking, scrubs every Hand, then schedules commit-and-undelegate for the scrubbed Hands and the public Match (once) with the `settle_match` Magic Action.
- `emergency_refund` base path operates from the base Vault and a long deadline, independent of delegated Match/Hand state (implemented in Phase 2).

## Rules package contract (Phase 1, source of truth: `packages/rules`)
- Generic N-player (2 to 6) state machine in pure TypeScript, fixed length-6 seat arrays (`active`, `diceCount`, `timeoutStreaks`, etc.). Every reducer takes a state and returns a `Result` without mutating inputs; errors use stable `RulesErrorCode` strings.
- Rules constants: `START_DICE = 5`, `DICE_SIDES = 6`, `TURN_SECONDS = 20`, `MAX_CONSECUTIVE_TIMEOUTS = 2`, default `feeBps = 250`, `BPS_DENOMINATOR = 10000`. `wildsEnabled` is rejected (`UNSUPPORTED_WILDS`). `split_60_30_10` requires 4+ players; third place receives the exact rounding remainder so payouts sum to net.
- Challenge: standing bid only, never own bid, reveal validates active hand lengths against `diceCount` and inactive empty hands; bid true when `actualCount >= quantity`; loser loses one die, eliminated at 0; loser starts next round if active, else next active clockwise starts; final ranking is `[winner, ...eliminationOrder.reversed()]`.
- Timeouts: only in round at `now >= turnDeadline`; first timeout loses one die; second consecutive timeout forfeits regardless of dice; streak resets on a successful bid or challenge, leave, or elimination. Leaving forfeits seat/stake share.
- Canonical byte layouts (must match Rust):
  - Hand commitment: `sha256(dice_padded[5] || round_u64_le || seat_u8 || salt[16])`, dice padded with zeros.
  - Hand dice: `h = sha256("cupped-die-v2" || randomness[32] || round_u64_le || seat_u8 || die_index_u8)`, `die = u32_le(h[0..4]) % 6 + 1`.
  - Hand salt: `sha256("cupped-salt-v2" || randomness[32] || round_u64_le || seat_u8)[0..16]`.
  - Pack draw per slot `i` in `0..2`: `h = sha256(randomness[32] || "cupped-item-v2" || packType_u8 || i_u8)`, `rarityRoll = u32_le(h[0..4]) % 10000`, rarity selected by cumulative `PACK_ODDS_BPS` weights, `seed = h[4..12]`, `itemSlot = h[12] % 2` (0 Cup, 1 Dice Set).
  - Item visual: `h = sha256("cupped-item-art-v1" || seed[8])`; adjective/noun/palette/pattern selected from curated exported tables via `u32_le` slices at offsets 0/4/8/12.
- Golden vectors live in `packages/rules/vectors/` (`game-vectors.json`, `commitment-vectors.json`, `bot-vectors.json`, `pack-vectors.json`, `item-vectors.json`) and are replay-tested by TS. `npm run vectors` regenerates them. Rust replay is scheduled in Phase 3 per ROADMAP.

## Ownership layer

> Asset standard: the agent chooses after checking the docs and the Dev Skill for what works with delegation and the ER. Leading candidates are Metaplex Core assets (one account per item, cheap) or SPL tokens with 0 decimals. Record the choice in `DECISIONS.md`.

### Accounts
- `ItemCollection` (base layer): collection address, mint authority PDA, per-slot counters.
- `PackConfig` (inside `Config`): pack types, prices, odds per rarity per slot, boosted odds.
- `PackDraw` (one per opened pack): `owner`, `pack_type`, `source` (win, bounty, purchase), `vrf_request_id`, `results: [ItemSpec; 3]`, `status` (Pending, Drawn, Claimed).
- `ItemSpec`: `slot`, `rarity`, `seed`. Palette, pattern and name are derived from the seed, so no extra storage.
- `PlayerProfile` (PDA per wallet): `equipped_cup`, `equipped_dice`, `packs_opened`, `matches`, `wins`.
- `Listing` (PDA per listing): `seller`, `asset`, `price`, `status`, `created_at`. The asset sits in an escrow PDA while listed.
- `SalesLog`: emitted as events and mirrored by the indexer. No on-chain history needed.

### Instructions
- `grant_pack(owner, pack_type, source)`: called from settlement or from the bot-bounty path. Creates a `PackDraw` in Pending.
- `buy_pack(pack_type)`: player pays SOL, creates a `PackDraw`.
- `request_pack_draw(draw)` then `pack_vrf_callback(draw, randomness)`: derives each `ItemSpec` from the randomness with domain separation (`draw`, `slot_index`), applying the odds table. Writes the results publicly. Status becomes Drawn.
- `claim_pack(draw)`: base layer. Mints the three assets to the owner using the collection authority, marks Claimed. Idempotent: running twice cannot mint twice.
- `equip(cup, dice)`: verifies the wallet owns both assets, updates `PlayerProfile`.
- `list_item(asset, price)`, `cancel_listing`, `buy_item(listing)`: escrow, atomic swap, fee to treasury.
- `stake_item` / `release_item`: for item stakes, handled inside `create_match`, `join_match` and `settle_match`.

### Flow notes
- **Where each step runs:** the pack draw can use the same VRF path as dice. Minting and marketplace actions happen on the base layer, because asset ownership lives there. Verify in Phase 0 (Spike F).
- **Magic Actions:** the Dev Skill describes scheduling base-layer instructions that run atomically after an ER commit. Use this to chain `settle_match` and `grant_pack` to the final commit, so "paid the moment the round ends" is literally true. Confirm the exact API in Phase 0.
- **Commit limits:** verified in Phase 0: 10 plain commits per delegation without a fee vault, commit 11 fails `0xA0000000`, commit-and-undelegate is exempt, and undelegation after 2+ commits consumes the ~3.12M lamport deposit. Policy: **commit only once at match end** (Match commit-and-undelegate + scrubbed Hand undelegation), no per-round or per-bid commits. Do not run the match on plain commits.
- **Settlement wording and latency:** no numeric latency claims in copy; use **"gasless, near-instant"**. Phase 0/1 measurements show raw ER transactions are dominated by network RTT (~0.4–2.7 s on devnet on 2026-12-18/19), so the UI must be optimistic: show the player's bid/challenge immediately, reconcile on WebSocket confirmation, and roll back with a clear message on failure. Phase 1 experiment (`experiments/evidence/ws-vs-poll.json`): on devnet-as, WebSocket `signatureSubscribe`/`accountSubscribe` confirmed notifications in median ~0.37 s vs ~0.98 s for 25 ms `getSignatureStatuses` polling; WebSocket beat polling in every sample. Use one persistent WebSocket connection + optimistic UI; keep polling as a fallback.
- **Indexer/public reads:** public accounts on the TEE are readable with no auth token, and unauthenticated `accountSubscribe` is accepted (verified on the public PublicRoll). TEE transaction logs remain redacted without auth, so the indexer mirrors public account state snapshots/diffs plus base settlement transactions rather than relying on ER logs. If the TEE ever blocks unauthenticated public reads, switch to the documented authenticated relay fallback (service token, public accounts only, never Hand permission).

### Ownership invariants (each needs a test)
- A `PackDraw` mints exactly once, only to its owner.
- Odds applied to randomness match the published odds table (test with a large simulated sample).
- Only the owner can list, cancel or equip an item.
- A listed item cannot be equipped, staked or listed again.
- A purchase moves the item and the SOL atomically, or does neither.
- Item stakes are always returned or awarded, never stranded, including after `emergency_refund`.

## Key design decisions
1. **Seat arrays from day one.** All seat state uses length-6 arrays. Tier 1 runs with `max_players = 2`. This avoids a rewrite for multi-player.
2. **Commitments in public state.** Each round's hands are committed publicly. Reveal is verified against them in the program, which makes the fairness page real, not cosmetic.
3. **Reveal only on challenge.** Hands are written to a public log only at challenge, never earlier. Dice of non-challenged hands are revealed too, because a challenge counts all dice.
4. **Funds safety first.** `emergency_refund` plus timeouts guarantee funds cannot be locked by a dead ER or a dead player.
5. **Bots are ordinary players.** Same instructions, same permissions. No special backdoor, which keeps the privacy claim honest.
6. **Indexer is non-authoritative.** It only mirrors public state for UX. Money and rules live on-chain.
7. **Fallback hand privacy.** If Private ER cannot restrict reads on devnet in time, fall back to commit-reveal: players commit `hash(dice || salt)` seeded by VRF output delivered via an encrypted channel. State this limitation openly if used.
8. **Scrub-before-undelegate Hand lifecycle.** Hidden dice and salt are zeroed inside the TEE before Hand undelegation; a Hand is never committed with plaintext dice/salt. The base-layer Hand is all zeros after settlement and a dedicated test asserts this.
9. **One terminal commit per match, optimistic UI.** No per-round commits. Live moves are gasless ER transactions; one commit at match end triggers settlement. The UI updates optimistically and confirms via WebSocket, falling back to polling. Copy says "gasless, near-instant".
10. **Unauthenticated public TEE reads for spectators.** Public Match/PublicRoll accounts and unauthenticated account subscriptions are readable on the TEE; the indexer uses these, with an authenticated public-only relay as documented fallback.

## Invariants (must each have a test)
- Vault balance equals `players * stake` until settlement. Payout plus fee equals vault.
- Bids only from the seat on turn, strictly increasing, within bounds.
- `dice_count[i] <= start_dice` and never underflows.
- Hand accounts unreadable by anyone except the owner while live.
- Every revealed hand matches its commitment.
- Base-layer Hand account after settlement has `dice = [0;5]`, `salt = [0;16]`, `round = 0`, and none of the hidden dice/salt bytes appear in the base account data (dedicated test required in Phase 3).
- No hidden dice or salt appear in any public account, event, log, API response, analytics call or client payload before reveal.
- `settle_match` and `settle_bets` execute at most once.
- Eliminated seats never act and never hold the turn.
- Bettors cannot be players in the same match.

## Client structure
- `/` landing with pitch and "Play vs Bot".
- `/lobby` open tables and bot roster.
- `/t/:id` table. `/watch/:id` spectator. `/m/:id` replay. `/m/:id/fairness`. `/bots/:name` profile.
- `/packs` buy and open packs. `/collection` owned items and equip. `/market` listings, floor prices, recent sales.
- Rendering comes from account subscriptions. The client never trusts local state.
- Optimistic UI for bids/challenges with a single persistent WebSocket subscription to the ER; reconcile on confirmation and roll back on error. Polling is a fallback. Copy uses "gasless, near-instant" with no numeric latency claims.
- One-click play: a session or burner keypair funded from a faucet, with the full wallet flow as the main path.

## Bot strategy module
- Inputs: own dice, total dice in play, bid history, personality parameters.
- Estimate `P(count >= k)` with a binomial over unknown dice, conditioned on own dice.
- Challenge if the probability the standing bid is true is below `challenge_threshold`. Otherwise raise to the cheapest bid above `raise_floor`, bluffing with probability `bluff_rate`.
- Personalities only change parameters and think delay (0.8 to 2.0 seconds, randomized).
- Opponent modeling (optional): track bluff frequency per opponent seat within a match.

## Indexer event log
Append-only rows: `match_created, joined, started, roll_committed, bid, challenge, reveal, timeout, eliminated, finished, settled, bet_placed, bet_settled`. Public data only. This table drives replay, fairness, bot profiles and share cards.

**TEE observability (verified Phase 1):** public accounts on the TEE can be read without auth and unauthenticated WebSocket `accountSubscribe` is accepted (`experiments/evidence/tee-public-read.json`). Unauthenticated `getTransaction` on the TEE is redacted (0 keys, no logs), so the indexer does not depend on ER transaction logs: it subscribes to public accounts (e.g. `Match`, `PublicRoll`) via unauthenticated RPC/WebSocket, records public state snapshots/diffs (bid, challenge, reveal public fields), and joins them with base-layer settlement transactions and commitments. **Authenticated relay fallback:** if the TEE later blocks unauthenticated public reads, the indexer service authenticates with its own service token and relays public-only account data to spectators; it must never be granted Hand read permission or hold player keys, and must still strip/ignore private fields. Spectator network inspection must show no hidden dice before reveal.
