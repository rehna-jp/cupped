# RUBRIC

## What we know about Blitz v11
- **Theme:** "Play the Market: Entertainment Finance, real ownership with game mechanics on top." Users trade, collect, compete and win assets they actually own, in apps that are fun to use.
- **Reference winners from v10:** PNL Royale (trading battle royale), Mid-Rip (card packs you rip open), ripStokx (packs of tokenized stocks).
- **Stack:** build with anything in the MagicBlock stack: zero-fee transactions, VRF and privacy.
- **Prizes:** 1st $500, 2nd $250, 3rd $150, Wizardio's Choice $100 (USDC).
- **Also allowed:** projects built for CoinGecko's Long Tail hackathon may be submitted to Blitz v11 if they fit the theme and use the MagicBlock stack.
- **Kickoff:** Tuesday, Dec 15, 6 PM Singapore time. The edition runs a full week.
- **Submit at:** `https://build.magicblock.app/?stage=blitz#submit`
- **Official criteria:** none published on the Luma page. Earlier editions were judged on creativity, technical quality and how meaningfully the project uses MagicBlock's infrastructure. Update this file if the submit page lists more.

## Our mapping (assumed criteria)
| Criterion | Our answer | Where to see it |
|---|---|---|
| Fits the "Play the Market" theme | Compete in Liar's Dice duels, win & buy VRF packs, own SPL collectibles, equip cosmetics, and trade peer-to-peer | `/`, `/packs`, `/collection`, `/market` |
| Real ownership | Every pack item is a supply-1 SPL token (0 decimals) held in the player's ATA, verifiable on Solana Explorer | `/collection`, explorer links, `evidence/phase7-e2e.json` |
| Trade | Fixed-price peer-to-peer marketplace (`list_item`, `cancel_listing`, `buy_item`) with listing escrow, protocol fee, rarity floors, and `ItemSold` sales feed | `/market`, `evidence/phase9-e2e.json` |
| Creativity | Hidden-information bluffing game where even the server/host cannot read opponent dice, paired with VRF pack-ripping and table cosmetics | `/t/:id`, `/watch/:id`, `/packs` |
| Meaningful use of MagicBlock | Private ER (TEE + owner-only `EphemeralPermission`) for hidden hands, gasless ER gameplay, single terminal commit + `settle_match_action` Magic Action, ER + base VRF | `/m/:id/fairness`, `README.md`, `evidence/phase3-e2e.json`, `evidence/phase6-e2e.json` |
| Technical quality | Shared TS/Rust rules + JSON test vectors, 22 Rust + 39 Anchor + 57 TS tests, 8 devnet E2E suites, `emergency_refund`, hand scrubbing, tamper-tested fairness page | `tests/cupped.ts`, `/m/21/fairness`, `scripts/verify-fairness.ts` |
| Fun to use | One-click Play vs Bot, animated pack rip reveal, procedural seeded SVG cups/dice, sound cues, live spectator view | `/`, `/packs`, `/watch/:id` |
