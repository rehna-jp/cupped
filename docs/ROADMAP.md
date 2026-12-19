# ROADMAP: Phases and acceptance tests

Nothing is cut from scope. The deadline is short, so the order is chosen so that something demoable exists early and every later phase adds on top of a working build.

## Time budget
- Kickoff livestream: Tuesday, Dec 15, 6 PM Singapore time (10 AM UTC).
- **Deadline: Tuesday, Dec 22.** Exact hour and timezone: `__________` (check `https://build.magicblock.app/?stage=blitz#submit` and fill in).
- Build start: Friday, Dec 18. That leaves about 4 days.
- **Feature freeze:** Monday, Dec 21, 24 hours before the deadline hour. After it: bugs, polish, video, README only.
- **Submit:** at least 4 hours before the deadline hour on Dec 22.

## Day-by-day plan (adjust as you go)
| Day | Target | Phases |
|---|---|---|
| Fri Dec 18 (today) | Tooling verified, spikes done, shared contracts ready | 0, 1 |
| Sat Dec 19 | A 2-player match plays and settles on devnet, client wired up | 2, 3, 4 (in parallel), art generator starts |
| Sun Dec 20 | Bot and spectator done, **tag `v0.1-demo`**, backup video. Packs, equip and marketplace underway | 5, 6, then 7, 8, 9 |
| Mon Dec 21 | **Tag `v0.2-theme`**, then as many of 10 to 15 as fit. **Freeze at the end of the day.** | 9, 10 to 15 in parallel |
| Tue Dec 22 | Polish, final video, README, deploy, submit early | 16, 17 |

Be realistic: Phases 10 to 15 are the first at risk, because they come last. Nothing is cut up front, but if Monday arrives and some are unfinished, the human decides what to drop using the emergency list below.

## Milestones
- **M0 (end of Phase 0):** technical feasibility proven, Dev Skill checked.
- **M1 `v0.1-demo` (end of Phase 6):** a stranger can play 2-player vs a bot and spectate. Tag it locally, push on approval, record a backup video.
- **M2 `v0.2-theme` (end of Phase 9):** packs, collection, cosmetics and marketplace work. This is the theme-fit milestone, so a submission at this point is already competitive.
- **M3 (end of Phase 15):** every feature in.
- **Freeze, polish, submit.**

## Phases

**Phase 0: Risk spikes and tool check** (see `PHASE0_SPIKES.md`). *Pass:* the Dev Skill verified, spikes A to F recorded with evidence, or a documented fallback decision.

**Phase 1: Rules package.** Generic N-player rules in TS: bid ordering, validation, challenge resolution, turn rotation, elimination, timeouts, bot probability helpers. Also the **pack odds function** (randomness in, item specs out) and **procedural item generator** (seed in, name, palette, pattern out). Export JSON test vectors. *Pass:* all unit tests and vectors green, and a simulated 100,000 pack draws match the odds table within tolerance.

**Phase 2: Base-layer program.** Config, create, join, cancel, vault accounting, settlement, emergency refund. Seat arrays sized 6. *Pass:* Anchor tests for payout and fee invariants, including failure cases.

**Phase 3: ER game logic.** Delegate, VRF roll, hands, commitments, bid, challenge, timeouts, finish, undelegate. Run with 2 seats. *Pass:* a scripted match between two keypairs completes and settles on devnet, and a negative test shows the opponent cannot read a hand. Rust matches TS vectors.

**Phase 4: Web client (2-player).** Wallet or session key, create and join, table UI, bid and challenge, reveal sequence. *Pass:* two browsers play a full match to payout.

**Phase 5: Bot service (first bot).** Strategy module with unit tests, auto-join, "Play vs Bot" one-click flow. *Pass:* a fresh browser finishes a match vs the bot with no setup.

**Phase 6: Spectator + indexer.** Public-only view, event log, lobby. *Pass:* a third browser watches live and network inspection shows no hidden dice before reveal. **Tag `v0.1-demo` and record a backup video.**

**Phase 7: Collectibles and packs.** Item collection and mint authority, `PackDraw`, VRF draw, `claim_pack` minting, `grant_pack` on win, `buy_pack`, pack-ripping UI with rarity effects, `/packs` and `/collection` pages. *Pass:* winning a match grants a pack, opening it mints three assets into the wallet, they show on `/collection` and on the explorer, and a double claim mints nothing extra.

**Phase 8: Cosmetics at the table.** `PlayerProfile`, `equip`, equipped items visible to opponent and spectators, rendered from the seed. *Pass:* two browsers show each other's equipped cup and dice, and equipping an item you do not own fails.

**Phase 9: Marketplace.** List, cancel, buy with escrow and fee, `/market` with floor prices and recent sales. *Pass:* a scripted sale moves the item and the SOL atomically, a seller cannot buy their own listing, and an unlisted item cannot be bought. **Tag `v0.2-theme`.**

**Phase 10: Multi-player (3 to 6).** Enable `max_players > 2`, ring table UI, turn rotation, elimination, payout modes, Premium pack for 4+ player wins. *Pass:* a 4-player scripted match and a 4-browser match both settle correctly. 2-player regression tests still green.

**Phase 11: Bot roster.** Four personalities, `BotProfile` accounts, profile pages, "Challenge a bot", bots filling seats, Bot Bounty packs, bankroll guard, optional trash talk. *Pass:* all four bots complete matches, profiles update after settlement, and beating a bot grants its bounty pack.

**Phase 12: Fairness page.** Dice commitments, VRF proof display, permission display, pack draw verification, verify-yourself script. *Pass:* a third party can verify a finished match and a pack draw from the page alone, and a deliberately tampered reveal fails verification.

**Phase 13: Replay + share cards.** Replay from the event log, share images for matches and for pack pulls, deep links. *Pass:* a finished match replays identically to what was played, and the share link renders a card.

**Phase 14: Spectator side bets.** Markets, pools, caps, settlement. *Pass:* a match with 3 spectators settles bets exactly, with pool accounting balanced to the lamport.

**Phase 15: Item stakes.** Optional item in the pot, escrow, award to winner, refund path. *Pass:* a staked-item match awards the pot and both items to the winner, and `emergency_refund` returns each player's item.

**Phase 16: Polish.** Dice physics or animation, pack-ripping effects, sound, empty and error states, mobile layout, loading skeletons, onboarding hint, faucet flow. *Pass:* a first-time user completes a match, opens a pack and equips an item unaided in under 3 minutes.

**Phase 17: Submission.** README, architecture diagram, demo video, "Why Ephemeral Rollups" slide, deployed program IDs, live URL, rubric checklist, CoinGecko Long Tail note if applicable. *Pass:* someone unfamiliar can play from the README alone.

## Parallel workstreams
After Phase 1 produces the shared contracts, these can run at the same time:
- **Program:** Phases 2, 3, then the on-chain parts of 7, 9, 11, 14, 15.
- **Web client:** Phases 4, 6 (spectator), then the UI parts of 7, 8, 9, 10, 12, 13.
- **Bot and indexer:** Phases 5, 6 (indexer), 11.
- **Art and effects:** the procedural item generator, pack-ripping animation, dice visuals, sound.

## Emergency fallback only
If the deadline is at risk, the human may approve cutting, in this order: item stakes, side bets, share-card image generation, bot trash talk, replay animation polish, multi-player beyond 4 seats. The agent must not cut anything on its own. Never cut: bot opponent, timeouts, the privacy test, the fairness page, `emergency_refund`, packs and collection, the marketplace.

## Risk register
| Risk | Mitigation |
|---|---|
| Private ER unavailable or unclear on devnet | Phase 0 spikes, commit-reveal fallback |
| Asset minting or standard conflicts with the ER flow | Spike F, mint on the base layer after commit |
| Commit limits or fees on frequent ER commits | Commit only once at match end (no per-round commits), scrub Hands before undelegation; confirmed in Phase 0 and approved in Phase 1 |
| VRF latency makes rounds or pack reveals feel slow | Pre-roll next round during the reveal animation, shuffle and rip animations hide latency |
| Demo-day RPC or ER outage | Backup video, local validator script, `emergency_refund` |
| Bot out of devnet SOL | Bankroll guard plus a faucet top-up script |
| Scope creep and merge conflicts | Phase gates, one owner per directory, commit per task |
