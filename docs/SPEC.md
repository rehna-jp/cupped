# SPEC: What Cupped is

## Pitch
**Bluff. Win. Rip. Trade.**

Cupped is Liar's Dice with real stakes and real ownership. Stake SOL, bluff in a Private ER where nobody (not even the host) can see your dice, and win the pot plus a VRF-drawn pack of collectible cups and dice that you actually own. Equip them at the table, trade them on the market, and challenge bots for rare drops.

## Theme fit: "Play the Market" (Blitz v11)
The v11 theme is Entertainment Finance: users trade, collect, compete and win assets they actually own, in apps that are fun to use. Every theme word maps to a feature.

| Theme word | Cupped feature |
|---|---|
| Compete | 1v1 and multi-player duels, bot challenges |
| Win | SOL pot plus a pack drop on every win |
| Collect | VRF packs, collection page, rarities, sets |
| Own | Items are real tokens in the player's wallet, not database rows |
| Trade | Peer-to-peer marketplace, spectator side bets |
| Fun | Dice physics, pack-ripping moments, sound, bots with personality |

## Why it needs MagicBlock
- **Private ER:** hidden hands, impossible on a public chain.
- **Ephemeral Rollup:** bids land gasless and near-instant on the TEE, so the game feels like a live app with zero-fee moves and optimistic UI, with one base-layer settlement at match end.
- **VRF:** dice and pack draws no one can rig, including us.
- **Base layer:** real stake escrow, settlement and asset ownership.

## Scope tiers
**Tier 1, core (ship first, tag `v0.1-demo`)**
- 2-player Liar's Dice: stake escrow, VRF rolls, bids, challenge, reveal, payout, timeouts.
- Play vs a bot with one click and no wallet friction (session or burner key).
- Spectator view with live bids and dice counts, hidden dice never shown.
- Polished table UI with animation and sound.

**Tier 2, everything else, in this build order**
1. **Collectibles and packs:** item catalog, VRF pack draws, pack-ripping UI, assets minted to the player's wallet, a pack on every win, collection page.
2. **Cosmetics at the table:** equip a cup and dice set, visible to opponents and spectators.
3. **Marketplace:** list, buy and cancel items peer to peer, market page with floor prices and recent sales.
4. **AI bot roster:** named bots with personalities, bankrolls and public records. Beating a bot drops a boosted pack.
5. **Provable fairness page:** covers both dice rolls and pack draws.
6. **Multi-player tables (3 to 6 players).**
7. **Replay and shareable match cards**, including "I pulled a Legendary" pack cards.
8. **Spectator side bets.**
9. **Item stakes:** put a collectible into the pot alongside SOL.

**Out of scope:** mainnet, chat between humans, fiat, user accounts beyond a wallet, real-money marketing.

## Rules (authoritative)
- Players: 2 to 6. Each starts with `START_DICE = 5`.
- Faces 1 to 6. No wilds in v1 (`wilds_enabled` flag exists, default false).
- Each round, VRF rolls every active player's dice. Players see only their own.
- Turn order rotates clockwise through active seats, skipping eliminated players.
- A **bid** is `(quantity, face)`, counting dice of that face across **all** hands. Bounds: `1 <= quantity <= total_dice_in_play`, `1 <= face <= 6`.
- A new bid must be strictly higher: greater quantity (any face), or equal quantity with a greater face.
- A player may **challenge** the standing bid instead of bidding. Not allowed on the first turn of a round.
- On challenge, all hands are revealed. If the count of the bid face is >= quantity, the bidder wins the challenge, otherwise the challenger wins it.
- The challenge loser loses one die and starts the next round. If the loser is eliminated, the next active seat clockwise starts.
- The last player with dice wins the pot minus the protocol fee.
- **Timeout:** `TURN_SECONDS = 20`. After expiry anyone may call `claim_timeout`. The stalled player loses one die (treated as a forfeited challenge on their turn). Two consecutive timeouts forfeit that player from the match.
- **Leaving:** a player who abandons forfeits their seat and stake share to the pot.
- **Payout:** winner takes all by default. Config supports an optional 60/30/10 split for 4+ players.

## Feature specs (Tier 2)

### Multi-player tables
- Table sizes 2 to 6, created with `max_players`. Starts when full or when the host starts with at least 2 seated.
- All seat-indexed state is arrays of length `MAX_PLAYERS = 6` from day one, so Tier 1 is just `max_players = 2`.
- UI shows all cups around the table, each with only a dice count.

### AI bot roster
- Persistent bot identities, each with its own keypair, name, avatar and personality:
  - *The Statistician:* plays near-optimal odds, rarely bluffs.
  - *The Bluffer:* high bluff rate, aggressive raises.
  - *The Skeptic:* challenges early.
  - *The Wildcard:* randomized style.
- Bots may only read their own hand, exactly like a human.
- Each bot has a public `BotProfile` (matches, wins, bluff success rate, bankroll) updated from settled matches.
- "Challenge a bot" button creates a table with that bot seated.
- Bots can fill empty seats at any table that opts in.
- Optional cosmetic trash talk through an LLM, from public information only (bids and dice counts, plus the bot's own hand never leaked in text). Off by default if latency or cost is a problem.
- Bankroll guard: a bot refuses matches when its balance is below a threshold.

### Provable fairness page (`/m/:id/fairness`)
Shows, for a finished match:
1. The VRF request and response transactions and a proof check.
2. A **commitment** per hand, posted publicly at roll time: `hash(dice || round || seat || salt)`. At reveal the hands are opened and checked against the commitments.
3. The permission configuration of each Hand account, showing that only its owner could read it.
4. The full public event log with transaction links.
5. A "Verify yourself" section with a short script or button that recomputes the commitments client side.

### Replay and shareable cards (`/m/:id`)
- Replay of the match from the public event log, with the reveal moments animated.
- Auto-generated share image (players or bot name, result, pot, best bluff) for social posts.
- Deep link opens straight to the replay.

### Spectator side bets
- Spectators (not players) place small devnet bets, capped per wallet per market.
- Parimutuel pools, no house odds.
- Markets:
  1. **Match winner:** closes when round 3 starts.
  2. **Round outcome:** "successful challenge vs failed challenge", closes before the first bid of each round.
- Settlement happens automatically at match end or round end, payouts to winners from the pool minus a small fee.
- Known limitation: a player could signal a friend. Mitigation: caps, players cannot bet, markets close early, devnet only. Disclose this in the README.

## Ownership layer specs

### Items
- Two slots at launch: **Cup** and **Dice set**. A third slot (**Table felt**) is optional.
- Rarities and default pack odds per slot: Common 70%, Rare 22%, Epic 7%, Legendary 1%. Odds live in `Config` and are shown publicly in the UI.
- **Cosmetic only.** Items never change rules or odds. This keeps the game fair and keeps the pitch clean. Say it in the UI.
- Each item has `slot`, `rarity`, `seed`, `palette`, `pattern`, and a name derived from the seed.
- **Art strategy:** generate item art procedurally (SVG or canvas) from the seed, so the catalog is effectively unlimited and no artist is needed. Legendaries get extra effects (glow, particle trail, animated reveal). Metadata and images are served statically or generated by a small endpoint.

### Packs
- **Pack types:** Standard (3 items, at least one Rare or better in the last slot), Premium (3 items, boosted odds), Bot Bounty (boosted odds, dropped for beating a named bot).
- **Sources:** win a match (Standard), beat a bot (Bot Bounty, bot-specific), buy with SOL (Standard or Premium), 4+ player table wins (Premium).
- **Draw:** VRF randomness is requested for the pack. The result is recorded publicly, then the items are minted to the owner's wallet. The pack-opening UI shows the cards flipping one at a time with rarity sound cues.
- **Pack fairness:** the draw is verifiable the same way dice rolls are (see the fairness page).

### Ownership
- Every item is a real on-chain asset held in the player's wallet. The agent picks the asset standard after checking what works with the ER (see `ARCHITECTURE.md`).
- The program controls minting through a collection authority. Players cannot mint.
- A **collection page** (`/collection`) shows owned items by slot and rarity, set progress, and a "view on explorer" link per item.

### Equip
- A `PlayerProfile` stores the equipped cup and dice. The match records the equipped items per seat (public, cosmetic) so opponents and spectators see them.
- Rendering is deterministic from the item seed, so the client needs no image hosting for equipped items.

### Marketplace
- Fixed-price listings, peer to peer. The seller's item is held in program escrow while listed. A buyer pays SOL and receives the item atomically. A protocol fee goes to the treasury.
- Actions: list, cancel, buy. Optional later: offers and item-for-item swaps.
- Market page: active listings with filters (slot, rarity), floor price per rarity, recent sales feed, my listings.
- Guardrails: price floor and cap in `Config`, listings cannot be bought by their seller, devnet only.

### Item stakes
- A table can optionally require each player to stake one item (matching slot or any) alongside SOL. The winner receives the pot and the staked items.
- Items in a stake are locked in escrow, never at risk from the ER failing, because `emergency_refund` returns them.
