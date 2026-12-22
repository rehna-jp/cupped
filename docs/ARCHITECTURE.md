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

### Phase 5 implementation notes (bot + Play vs Bot)
- **House bot (`packages/server/src/bot.ts`)** is a Node worker inside the API server process. It owns one devnet keypair (`BOT_KEYPAIR`, gitignored), hosts 2-seat tables at seat 0, polls base Match/Vault and the **unauthenticated public TEE Match** (HTTP polling, no WebSocket in the bot), and runs one in-memory loop per active match (~550 ms tick).
- **Bot lifecycle per match:** `POST /api/bot/challenge` runs `create_match` (serialized by a creation lock, with stake bounds, active limit and reserve checks) and starts a worker; the human clicks "Play vs Bot" in the web app, which faucet-funds the browser session wallet, calls the challenge API, signs `join_match` as seat 1 and navigates to `/t/:id`. Once `Funded`, the bot drives the same host handshake as the web host (`init_hand`×n → `delegate_hand`×n → `start_match` → `delegate_match`), creates its own owner-only TEE permission, requests VRF rolls while `AwaitingRoll`, and reads **only its own** Hand over an authenticated TEE connection. After a deterministic think delay it applies `chooseBotMove` from `@cupped/rules`, claims expired clocks after a grace period, and at `Finished` runs `scrub_hand`×n then `finish_match`. Settlement is recognized from base `Vault.settled`.
- **Public outputs:** `GET /api/bot/info` exposes the bot address, balance and active/recent match records (move notes include `pTrue`/`pFalse` and, only for moves after the bot's own turn, its own dice); `/api/health` includes `bot`. No endpoint exposes the human's hand.
- **Limits (disclosed):** workers/records are in-memory (server restart abandons active bot matches), one fixed bot identity, deterministic strategy, 2-seat tables only. Unjoined bot tables are cancelled after `BOT_OPEN_TTL_MS` (default 10 min) by the bot host.
- **Web labels:** `lib/bot.ts` fetches the bot address once; `lib/match.ts` (`isBotSeat`/`seatDisplayName`) labels seat 0 "Cupped Bot" / "Bot · Host" and `ResultPanel` uses "The bot". All other table logic (`useTable`) is unchanged and shared with human tables.

### Phase 6 implementation notes (spectator + indexer)
- **Public-only indexer (`packages/server/src/indexer.ts`, mounted at `/api/matches`)** runs in the API server process and polls every `INDEXER_POLL_MS` (default 1000 ms): base `Config`, base `Match`/`Vault` for the last 40 ids (`getMultipleAccountsInfo`), and — only for matches whose base status is `Delegated..Revealing` and whose Vault is not settled — the **unauthenticated public TEE Match** over HTTP (`readTeeAccountUnauth`). It never reads Hand accounts and holds no TEE token. TEE statuses 2–7 count as live; base `Config.nextMatchId` bounds the scan.
- **Privacy boundary:** every response is built with the explicit allowlist `sanitizePublicMatch` (`PublicMatch` fields + indexer metadata `{address, vaultAddress, live, source, baseStatus, baseStatusLabel, settled, vault, updatedAt}`); `revealedDice` is forced to zeros unless `lastRevealRound > 0`. Events are derived from public state diffs, capped at 240 with monotonic `seq`, and only the `challenge` event carries `data.revealed` (public seats/dice written by the program at challenge time).
- **Routes:** `GET /api/matches` (list, `config`, `liveCount`, `openCount`, `indexer`, `pollMs`), `GET /api/matches/:id`, `GET /api/matches/:id/events`, SSE `GET /api/matches/stream` and `GET /api/matches/:id/stream` (heartbeat 15 s). `/api/health` adds `indexer:{ready,matches,lastPollAt}`. Events are in-memory and rebuilt after restart; because they come from ~1 s polls, very fast state transitions can coalesce (a challenge event carries the actual final public bid).
- **Web spectator (`/watch/:matchId`, `WatchPage`)** lives under `SpectatorShell` in `App.tsx`: no `SessionProvider`, no wallet/session creation, no localStorage writes, no TEE token, no direct RPC. It calls only same-origin `/api/matches/:id` and `/api/matches/:id/events` every 900 ms, plus `/api/bot/info` to label the bot seat. It renders public seats, hidden cup counts and commitments (never faces) before a reveal, the standing bid, the last public reveal after a challenge, final result + settlement + final showdown, and the event feed. SSE endpoints are implemented but not used by this page yet.
- **Lobby (`LobbyPage`)** loads `/api/matches` (fallback: direct base `fetchLobby`), shows open tables plus live/recent tables with `Watch live`/`Watch` links and a `Public indexer · …` source label, refreshing every 5 s. `TablePage` exposes a `Spectator view` link.
- **Limitations (disclosed):** in-memory indexer/no DB, HTTP polling rather than WebSocket subscriptions, old debris table #9 (base `Delegated`, TEE status 2) shown as live because TEE statuses 2–7 count as live. Phase 6 e2e is `scripts/e2e-phase6.ts` with evidence in `evidence/phase6-e2e.json` and backup videos `evidence/v0.1-demo-{player,spectator}.webm`.

### Phase 7 implementation notes (collectibles + packs)
- **On-chain accounts:** `PackConfig` (`[b"pack_config"]`, 129 B: admin, `prices: [u64;3]`, `odds: [[[u16;4];3];3]` in bps, bump), `Collection` (`[b"collection"]`, 65 B: admin, `total_minted`, `slot_minted[2]`, `next_pack_id`, bump), `PackDraw` (`[b"pack", pack_id_le]`, 259 B: `pack_id`, `owner`, `pack_type`, `source` (0 match, 1 purchase), `match_key`, `grant_seat`, `status` (0 Pending, 1 Drawn, 2 Claimed), `vrf_request_id`, `randomness[32]`, `items[3] = {slot, rarity, seed[8]}`, `mints[3]`, bump), `PackGrant` (`[b"pack_grant", match_key]`, 74 B: `match_key`, `winner_seat`, `owner`, `pack_id`, bump). Mint authority PDA `[b"mint_authority"]`; item mint PDA `[b"item_mint", pack_draw, slot_index]`.
- **Instructions (base layer):** `initialize_pack_config(prices)` (admin; creates `PackConfig` with `PACK_ODDS_BPS` defaults + `Collection`, one-time), `update_pack_config(prices?, odds?)` (admin; odds rows must sum to 10,000 bps), `buy_pack(pack_id, pack_type)` (requires `pack_id == collection.next_pack_id`, debits on-chain `pack_config.prices[pack_type]` to `config.treasury`, creates Pending `PackDraw` source Purchase), `grant_win_pack(match_id, pack_id)` (winner signs; validates `Vault.settled`, base `Match.status` Finished/Settled, `winner_seat == signer` and `PackGrant` PDA unused; creates Pending `PackDraw` source Match with Premium if `player_count >= 4` else Standard), `request_pack_draw(pack_id)` (owner only, status Pending; base VRF `DEFAULT_QUEUE`, fee 500,000 lamports, callback `pack_vrf_callback`), `pack_vrf_callback(randomness)` (VRF program only; calls Rust `draw_pack_with_odds(pack_type, randomness, &pack_config.odds[pack_type])`; Pending → Drawn), `claim_pack(pack_id)` (owner only, Drawn only; creates 3 PDA mints (0 decimals, PDA mint authority) + owner ATAs and mints 1 each; Drawn → Claimed).
- **Web:** `ResultPanel` win-pack card claims via `grant_win_pack` and links to `/packs`; `/packs` (`PacksPage`) renders shop tiles with on-chain prices and `OddsStrip` from the on-chain `PackConfig.odds`, lists the wallet's packs, and rips them (`request_pack_draw` → poll `PackDraw` until Drawn → `claim_pack` → 3-card reveal modal with rarity effects/mints/explorer links); `/collection` (`CollectionPage`) derives owned items from Claimed `PackDraw` records owned by the wallet (mint + traits), renders procedural art/names from the seed via `ItemArt`, rarity stats, slot/rarity filters and devnet explorer links. Client retries up to 3× on `next_pack_id` races.
- **Disclosed limits:** win pack grant is a separate winner-signed tx (not chained into settlement); traits live in `PackDraw` (no Metaplex metadata); `/collection` reads Claimed `PackDraw` records rather than querying token accounts; `test_draw_pack` is `cfg(test-harness)` only and absent from the production IDL; Phase 7 e2e is `scripts/e2e-phase7.ts` with evidence `evidence/phase7-e2e.json` + screenshots.

### Phase 8 implementation notes (cosmetics at the table)
- **On-chain account:** `PlayerProfile` PDA `[b"profile", owner]`, 125 B (8 B discriminator + 117 B): `owner`, `equipped_cup: Option<EquippedCosmetic>`, `equipped_dice: Option<EquippedCosmetic>`, `bump`; `EquippedCosmetic = {mint, rarity: u8, seed: [u8;8]}`. All fields are public and cosmetic only.
- **Instruction (base layer):** `equip(pack_id, item_index)` uses `init_if_needed` for the signer's profile; requires `item_index < 3`, a Claimed `PackDraw` owned by the signer, `mint == pack_draw.mints[item_index]`, and the canonical owner ATA for that mint to have owner = signer, mint match and amount >= 1. `item_index` 0 writes `equipped_cup`, 1 writes `equipped_dice`; later equips overwrite the slot. Emits `CosmeticEquipped`. Errors: `Unauthorized`, `InvalidPackStatus`, `InvalidAssetAccount`. No unequip instruction.
- **SDK:** `PROFILE_SEED`, `COSMETIC_SLOT`, `profilePda`, `normalizePlayerProfile`, `equipTx`, `PublicPlayerProfile` and error messages.
- **Server/API:** `indexer.ts` reads public base-layer `PlayerProfile` PDAs for seated wallets (never hands/TEE private state) and exposes `cosmetics: SeatCosmeticsView[]` (`{seat, owner, cup, dice}`, each `{mint, rarity, seed} | null`) on `/api/matches` and `/api/matches/:id`; the allowlist serializer only adds this field.
- **Web:** `/collection` (`CollectionPage`) shows the equipped profile card (`data-testid=equipped-profile` with `data-cup-mint`/`data-dice-mint`, `equipped-cup`/`equipped-dice`) and an `equip-item-<mint>` button per owned item; `CosmeticBadge`/`SeatCosmetics` (`components/Cosmetics.tsx`) render seeded SVG art (`ItemArt`) plus the procedural name from `generateItemVisual(seed)` in `title`, with `data-slot`/`data-rarity` on the SVG. `SeatCard` shows `seat-<seat>-cup|dice` badges at the table; `WatchPage` shows `watch-seat-<seat>-cup|dice` for wallet-less spectators (same public API); `TablePage` polls public profiles (`fetchProfiles`) for seated wallets.
- **Disclosed limits:** no unequip; no Metaplex metadata (traits live in `PlayerProfile`/`PackDraw`); browser session keys (no Phantom); table profile polling ~5 s; spectator polls API every 900 ms. Phase 8 e2e is `scripts/e2e-phase8.ts` with evidence `evidence/phase8-e2e.json` and screenshots `evidence/phase8-*.png`.

### Phase 9 implementation notes (marketplace)
- **On-chain account:** `Listing` PDA `[b"listing", mint]`, 141 B (8 B discriminator + 133 B): `seller`, `mint`, `escrow_ata`, `pack_id`, `item_index`, `slot`, `rarity`, `seed[8]`, `price`, `active`, `created_at`, `bump`. Keyed by `mint` because each Cupped item mint has supply 1.
- **Instructions (base layer):** `list_item(pack_id, item_index, price)` validates `Config.min_stake <= price <= Config.max_stake`, verifies `PackDraw` is Claimed and `seller_ata` belongs to `seller` with `amount >= 1`, creates listing-owned `escrow_ata`, transfers 1 SPL token into escrow, emits `ItemListed`. `cancel_listing` transfers the token back to `seller_ata` and closes both `escrow_ata` and `Listing` to `seller`, emitting `ListingCancelled`. `buy_item` rejects `SelfBuy` and `InvalidTreasury`, transfers `fee_lamports = floor(price * config.fee_bps / 10_000)` to `config.treasury` and `price - fee_lamports` to `seller`, transfers 1 SPL token from escrow to `buyer_ata`, closes `escrow_ata` and `Listing` to `seller`, emits `ItemSold`. `equip` verifies `owner_ata.owner == signer` (`Unauthorized`) instead of `draw.owner == signer` so secondary-market buyers can equip purchased items while listed items (in escrow) cannot be equipped.
- **SDK:** `LISTING_SEED`, `listingPda`, `PublicListing`, `normalizeListing`, `listItemTx`, `cancelListingTx`, `buyItemTx`.
- **Server/API (`packages/server/src/market.ts`):** polls `Listing` PDAs (`dataSize: 141`) + base `Config` and scans recent `PROGRAM_ID` signatures for `ItemSold` events; serves `GET /api/market` (active listings, per-rarity floors, overall floor, bounds, recent sales) and `POST /api/market/refresh`.
- **Web:** `fetchOwnedItems` (`lib/packs.ts`) resolves real SPL balances via `getTokenAccountsByOwner` joined with Claimed `PackDraw` records so listed items leave `/collection` and bought items appear in the buyer's `/collection` with working `Equip` and `List SOL` controls; `/market` (`MarketPage.tsx`, `lib/market.ts`) renders rarity floor cards, My Listings, filtered Active Listings, and Recent Sales. Phase 9 e2e is `scripts/e2e-phase9.ts` with evidence `evidence/phase9-e2e.json` and screenshots `evidence/phase9-*.png`.

### Phase 12 implementation notes (provable fairness page)
- **Server/API (`packages/server/src/fairness.ts`, `indexer.ts`):** `GET /api/fairness/recent`, `GET /api/fairness/match/:id`, and `GET /api/fairness/pack/:packId` serve public base-layer `Match`, `Vault`, scrubbed `Hand` PDAs, `Permission` PDAs, `PackDraw`, `PackConfig`, `PackGrant`, base-layer tx trails, and in-memory `roundCommitments` snapshots captured during live indexing. Never touches private Hands on TEE.
- **Web & CLI (`packages/web/src/pages/FairnessPage.tsx`, `lib/fairness.ts`, `scripts/verify-fairness.ts`):** `/m/:matchId/fairness` and `/fairness` run inside `SpectatorShell` (wallet-free, zero `localStorage`), recomputing showdown histograms/verdicts, Vault math, PackDraw VRF item derivations (`cupped-item-v2` against on-chain `PackConfig.odds`), and SHA-256 hand commitments client-side via `@cupped/rules`, with interactive 1-byte pack and 1-die reveal tamper controls. `npm run verify:fairness` runs the same verification directly from devnet RPC; `npm run e2e:phase12` tests pass/tamper/restore in Chrome (`evidence/phase12-e2e.json`).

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
  - Fairness: `commitments: [[u8; 32]; 6]` for the current round, `vrf_nonce`, `vrf_pending`, `roll_requested_at`.
  - Log: `last_reveal_*` incl. `revealed_dice: [[u8;5];6]`, `revealed_counts: [u8;6]`, written only at challenge time.
  - Result: `winner_seat`, `final_ranking`, `elimination_order`, `ranking_len`.
- `Hand` (private, one per seat, 95 B + 8 discriminator): `match_key`, `owner`, `seat`, `round`, `dice: [u8; 5]`, `salt: [u8; 16]`, `bump`. Readable only by `owner` while delegated and permissioned; base account is all zeros after match-end scrub + undelegation.
- `BetMarket` (public): `kind`, `pools: [u64; 6 or 2]`, `closes_at_round`, `status`. `Bet` records per bettor.

### Status enum
`Open, Funded, Delegated, AwaitingRoll, InRound, Revealing, Finished, Settled, Cancelled`.

### Hand lifecycle and settlement policy (approved decision)
- Each `Hand` is delegated to the TEE and has an ER-local `EphemeralPermission` making it readable only by its owner. It is never plain-committed while it holds dice or salt.
- **No per-round commits.** During the match all game state (Match and Hands) lives on the TEE. Bids, challenges, VRF callbacks and reveal updates are gasless ER transactions. There is one commit per match, at match end, not after every bid or round. This stays well inside the 10 commit-per-delegation cap.
- **Settlement sequence (inside the TEE):**
  1. Final round resolves and the winner/ranking is written to the public `Match` (public reveal data from a challenge may be written at challenge time because it is already public at reveal).
  2. For every seat, `scrub_hand` sets `dice = [0;5]`, `salt = [0;16]`, `round = 0` **inside the TEE while the account is still private**, and closes the ER-local `EphemeralPermission`.
  3. `finish_match` (terminal, single commit) requires every Hand scrubbed and every permission closed, then calls `commit_and_undelegate` over Match + all Hands in one bundle with the post-commit Magic Action `settle_match_action` (payout; later pack grant). Hand undelegation writes only the zeroed state to base; tests assert the base-layer Hand account has zero dice/salt and contains no dice/salt byte sequences after settlement. Never call commit on a Hand before scrubbing.
  4. `settle_match_action` validates the Finished Match from the committed base account (accepted while still owned by the Delegation Program, per Phase 0 Spike E), pays fee + winners from program-owned `Vault`, sets `Vault.settled = true`, and updates base Match status only if program-owned. Observed Phase 3 ordering: in the same base v1 tx the action executes **before** `ProcessUndelegation`, so `baseStatusUpdated = false` and the base Match stays `Finished`; `Vault.settled` is the authoritative single-settlement guard and the indexer/UI reconciles base Vault/fee/winner balance effects plus settlement events.
  5. Failure semantics: because there are no intermediate commits, an ER outage mid-match loses only live match state, not funds. Stakes stay in base `Vault`; `emergency_refund` on base (after a long deadline) refunds every seat from Vault's own snapshot, never reading delegated Match/Hand state. If base Match is program-owned it is marked `Cancelled`; if still Delegation Program-owned, `Vault.settled` remains the guard. Both paths are tested on devnet in Phase 3.
  6. Hand rent (`599,977` lamports per seat on devnet) stays in the program-owned zeroed base Hand account after undelegation (no close/reclaim instruction yet); accepted small residual for the demo.

## Instructions

**Base layer**
- `initialize_config(fee_bps, turn_seconds, min_stake, max_stake, max_players_cap, starting_dice, emergency_timeout_seconds, treasury)`; `update_config(...)` (admin only). Validates ranges (fee <= 10000 bps, turn 1..=3600 s, min_stake >= 1, max_stake >= min_stake, cap 2..=6, starting_dice 1..=5, emergency_timeout >= 0, nonzero treasury).
- `create_match(stake, max_players, payout_mode)`: host signs and is auto-seated at seat 0; creates Match + Vault, snapshots fee/turn/starting_dice/emergency deadline, transfers host stake into Vault. Split mode requires `max_players >= 4`.
- `join_match`: transfers `stake` into Vault, assigns next seat, duplicates rejected, fills Open -> Funded when the last seat joins. Only base program-owned Match.
- `cancel_match`: host only, Open only; refunds every joined player in seat order (host + remaining accounts seats 1..n-1), marks Match Cancelled and Vault settled.
- `init_hand(seat)` (host, Funded): creates the Hand PDA, prefunded for base rent + ER permission rent (`599,977` lamports on devnet) so the TEE permission creation is self-funded. `delegate_hand(seat)` (host): delegates a zeroed Hand to TEE validator `MTEWGuqx...`.
- `start_match` (host): requires every Hand delegated + zeroed, applies initial rules state (`Status::Delegated`, starting dice per seat, starter 0). `delegate_match(match_id)` (host, idempotent): delegates the Match PDA to the TEE validator.
- `scrub_hand(seat)`: ER-only; owner/participant after Finished; zeroes Hand dice/salt/round in TEE and closes its ER-local permission (permissionless prefix close via program signer).
- `finish_match` (participant, ER): requires Finished Match and all `n*3` remaining accounts `[hands n writable][permissions n][wallets n]`; validates every Hand scrubbed + permission closed + wallet matches; single terminal `commit_and_undelegate` of Match + Hands with post-commit Magic Action `settle_match_action`.
- `settle_match_action` (base): Magic Action handler; same validation/payout as `settle_match`; updates base Match status to Settled only if program-owned. Permissionless, idempotent via `Vault.settled`.
- `settle_match`: direct base instruction with the same settlement logic (validates config/vault/treasury/Finished Match, pays fee + net per `payout_mode` with payout accounts in seat order, marks Vault settled, updates base Match status if program-owned).
- `emergency_refund`: permissionless after `Vault.emergency_deadline`; refunds each seat's stake from Vault state (remaining accounts in seat order) exactly once; best-effort base Match status update to Cancelled only when program-owned.
- Test-only `test_finish_match` / `test_set_round` (gated behind Cargo feature `test-harness`, excluded from default/devnet build) let local Anchor tests fabricate states for unit-level checks.
- `register_bot`, `update_bot_profile` (called from settlement) (later phase)
- `fund_bet_vault`, `settle_bets` (later phase)

**Inside the ER (TEE)**
- `init_hand_permission(seat)`: owner creates the ER-local private `EphemeralPermission` for their Hand. Layout: 101 B (header 35 + default program member flags 0 + owner member flags `TX_LOGS_FLAG|TX_MESSAGE_FLAG|TX_BALANCES_FLAG = 14`); `is_private = true`.
- `request_roll`: participant only; requires every Hand to carry a valid private owner-only permission; invokes scoped VRF on `DEFAULT_EPHEMERAL_QUEUE` with callback args `round, nonce` and remaining accounts `[hands n writable][permissions n]`. Verifies `roll_requested_at + VRF_RETRY_SECONDS` retry window when `vrf_pending`.
- `vrf_roll_callback(randomness, round, nonce)`: derives dice per active seat (`sha256("cupped-die-v2" || randomness || round_le || seat || die_index) % 6 + 1`), salt `sha256("cupped-salt-v2" || randomness || round_le || seat)[0..16]`, commitment `sha256(dice_padded[5] || round_le || seat || salt)`, writes private Hands and public commitments, sets `InRound` + turn deadline, clears `vrf_pending`. Does not log dice/salt.
- `place_bid(qty, face)`: checks turn, active seat, bounds, strictly higher than standing bid (rules mirror).
- `challenge()`: requires a standing bid; remaining accounts `[hands n]`; parses each Hand (owner program on TEE), verifies active hands against current round commitments and inactive hands zeroed, resolves via rules mirror, decrements loser dice, eliminates at 0, writes public reveal (`last_*`, `revealed_dice`, `revealed_counts`) only now, clears commitments, moves to `AwaitingRoll` or `Finished`.
- `claim_timeout()`: only after `turn_deadline`; decrements/forfeits per rules mirror.
- `leave_match()`: forfeits the seat per rules mirror.
- `place_bet(market, choice, amount)`: spectators only, caps enforced, market must be open. (later phase)
- `resolve_markets()` (later phase)
- Devnet evidence for all Phase 3 ER instructions is in `evidence/phase3-e2e.json` and `docs/STATUS.md`.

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
### As built in Phase 4 (Vite + React + TS, `packages/web`)
- Workspace layout: `packages/rules` (rules, pure TS source of truth), `packages/sdk` (`@cupped/sdk`: PDA/constants, account normalizers, IDL coder, tx builders for every base/ER instruction, TEE auth/public reads, error helpers), `packages/server` (Express API: health, faucet, static web build), `packages/web` (UI), `scripts/e2e-phase4.ts` (two-browser devnet acceptance). Root `tsconfig.json` typechecks `scripts/**` with `module: ESNext` + `moduleResolution: Bundler`.
- Session wallet: `SessionContext` generates a devnet keypair into `localStorage` (`cupped.session.v1`), optional import, balance polling; `WalletMenu` can top up via `POST /api/faucet` (API sends 0.1 SOL only when balance < 0.03 SOL, from the gitignored devnet dispenser). No Phantom integration yet.
- `HomePage`/`LobbyPage`: stake picker bounded by on-chain `Config`, create table, open tables (base `Config.nextMatchId` scan), recent tables, join by id.
- Table controller `table/useTable.ts` (used by `pages/TablePage.tsx`): polls base `Match`/`Vault` + unauthenticated public TEE `Match` every 700 ms; `live = TEE Match if ER-live else base Match`. Host setup effect (resume-safe): `init_hand` → `delegate_hand` → `start_match` → `delegate_match` → wait for TEE live Match. Each participant creates its own TEE permission; roll driver calls `request_roll` (host drives, guest takes over after 3 s); the owner fetches its own Hand via auth TEE RPC (`fetchOwnHand`) and never exposes it publicly; moves go to the TEE; at `Finished` the finalizer runs `scrub_hand`×n + `finish_match`; settlement is read from base `Vault.settled` and the `matchSettled` event is located by scanning Vault signatures.
- Components: `SeatCard`, `Dice`/`DiceRow`, `BidPad` (pure validation via `@cupped/rules`), `Showdown` overlay (public reveal fields only), `ResultPanel` (pot, fee, net payout, settlement tx link, final reveal), `Header`/`WalletMenu`/`Modal`/`Layout`. Theme in `styles.css`; fonts bundled via `@fontsource`.
- Privacy invariant in the UI: before a challenge the only hand values rendered are the owner's own dice (in-browser, fetched from the private TEE Hand); opponents and spectators see only commitments/backed-up counts. All other data comes from the public Match/base accounts.
- API (`@cupped/server`): `GET /api/health`, `GET /api/faucet/status`, `POST /api/faucet`, Phase 5 bot routes `/api/bot/*`, Phase 6 public match/indexer/SSE routes `/api/matches/*`; Vite dev/preview proxies `/api` to `CUPPED_API` (default `http://localhost:8787`).
- Phase 4 acceptance: `npm run e2e:phase4` (requires API + Vite dev, or `WEB_URL`/`API_URL`); proof in `evidence/phase4-e2e.json` and screenshots.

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
