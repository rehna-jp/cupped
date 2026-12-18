# ARCHITECTURE: How Cupped is built

> The MagicBlock-specific mechanics below are the intended design, written from general knowledge. Phase 0 must verify each one against current docs. Where reality differs, update this file and log it in `DECISIONS.md`.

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
6. **Indexer + API.** Subscribes to public state and transactions, stores an event log (Postgres or SQLite), serves the lobby, history, replay, fairness data and bot profiles. Also generates share images.
7. **Shared rules package.** Pure TS functions and JSON test vectors used by client, bot, indexer and tests, mirrored in Rust.

## On-chain accounts

### Base layer
- `Config` (singleton): `admin`, `fee_bps`, `start_dice`, `turn_seconds`, `min_stake`, `max_stake`, `max_players_cap`, `treasury`, `payout_mode`.
- `Vault` (PDA per match): holds all stakes until settlement.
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

## Instructions

**Base layer**
- `initialize_config`
- `create_match(stake, max_players)`; `join_match`; `cancel_match` (while Open, refund)
- `start_match`: delegates Match and all Hand accounts to the ER. Requires at least 2 seated.
- `settle_match`: after undelegation, pays out per `payout_mode`, minus fee. Idempotent guard so it runs once.
- `emergency_refund`: if a match is stuck past a long deadline, refunds stakes pro rata.
- `register_bot`, `update_bot_profile` (called from settlement)
- `fund_bet_vault`, `settle_bets`

**Inside the ER**
- `request_roll` -> `vrf_callback`: derive dice per seat with domain separation (`seat`, `die_index`, `round`), derive salt, write Hands, write commitments, set `InRound`, start timer.
- `place_bid(qty, face)`: checks turn, active seat, bounds, strictly higher.
- `challenge()`: requires a standing bid. Reads all Hands, verifies each against its commitment, resolves, writes `last_reveal`, decrements the loser's dice, eliminates at 0, picks next starter, then `request_roll` or `Finished`.
- `claim_timeout()`: only after `turn_deadline`.
- `leave_match()`: forfeits the seat.
- `place_bet(market, choice, amount)`: spectators only, caps enforced, market must be open.
- `resolve_markets()`
- `finish_and_undelegate()`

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
- **Commit limits:** the skill and docs mention limits and fees on frequent commits. Design the match so the ER commits only at meaningful points (match end, plus occasional checkpoints), not after every bid. Confirm the numbers in Phase 0.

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

## Invariants (must each have a test)
- Vault balance equals `players * stake` until settlement. Payout plus fee equals vault.
- Bids only from the seat on turn, strictly increasing, within bounds.
- `dice_count[i] <= start_dice` and never underflows.
- Hand accounts unreadable by anyone except the owner while live.
- Every revealed hand matches its commitment.
- `settle_match` and `settle_bets` execute at most once.
- Eliminated seats never act and never hold the turn.
- Bettors cannot be players in the same match.

## Client structure
- `/` landing with pitch and "Play vs Bot".
- `/lobby` open tables and bot roster.
- `/t/:id` table. `/watch/:id` spectator. `/m/:id` replay. `/m/:id/fairness`. `/bots/:name` profile.
- `/packs` buy and open packs. `/collection` owned items and equip. `/market` listings, floor prices, recent sales.
- Rendering comes from account subscriptions. The client never trusts local state.
- One-click play: a session or burner keypair funded from a faucet, with the full wallet flow as the main path.

## Bot strategy module
- Inputs: own dice, total dice in play, bid history, personality parameters.
- Estimate `P(count >= k)` with a binomial over unknown dice, conditioned on own dice.
- Challenge if the probability the standing bid is true is below `challenge_threshold`. Otherwise raise to the cheapest bid above `raise_floor`, bluffing with probability `bluff_rate`.
- Personalities only change parameters and think delay (0.8 to 2.0 seconds, randomized).
- Opponent modeling (optional): track bluff frequency per opponent seat within a match.

## Indexer event log
Append-only rows: `match_created, joined, started, roll_committed, bid, challenge, reveal, timeout, eliminated, finished, settled, bet_placed, bet_settled`. Public data only. This table drives replay, fairness, bot profiles and share cards.
