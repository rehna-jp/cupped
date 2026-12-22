# Cupped — Play the Market on Solana

**Theme fit (MagicBlock Solana Blitz v11 — "Play the Market"):** Cupped is an Entertainment Finance Liar's Dice game on Solana devnet where players **compete** with real SOL stakes, **win** VRF-drawn collectible packs, **collect** and **own** supply-1 SPL cups and dice sets in their wallet, equip them at the table, and **trade** them peer-to-peer on an on-chain escrow marketplace.

> **Bluff. Win. Rip. Trade.** Liar's Dice where even the dealer can't see your dice.
>
> **Network notice:** **Devnet only** (no mainnet). Play locally via `npm run dev:web`, or inspect the live devnet program `G6vasp6BiBnCAeMSeZaCp6icRRA6jefhHh3rcsVaKpRS`.

![Cupped marketplace and table showcase](evidence/phase9-market-buyer.png)

---

## How Cupped fits "Play the Market"

| Theme pillar | Cupped feature | Where to see it |
|---|---|---|
| **Compete** | Head-to-head Liar's Dice duels (vs humans or one-click **Play vs Bot**) with real SOL stake escrow and 20 s turn clocks | `/` (`Play vs Bot`), `/lobby`, `/t/:id` |
| **Win** | Winner takes the SOL pot (minus 2.5% protocol fee) via Magic Action settlement + unlocks a free VRF-drawn **win pack** | `/t/:id` result panel |
| **Collect** | Base-layer Switchboard VRF draws 3 items per pack using the exact published on-chain `PackConfig` odds; flip-to-reveal pack opening | `/packs` |
| **Own** | Claimed items mint as real supply-1 SPL tokens (`0` decimals) into the player's ATA, with procedural art/names from the 8-byte item seed and `PlayerProfile` table cosmetics | `/collection`, `/t/:id`, `/watch/:id` |
| **Trade** | Peer-to-peer fixed-price marketplace (`list_item`, `cancel_listing`, `buy_item`) with token escrow, rarity floor prices, and `ItemSold` recent sales feed | `/market` |
| **Verify** | Third-party, wallet-less provable fairness auditor checking showdown math, Vault accounting, scrubbed base `Hand` PDAs, and VRF pack draws client-side | `/m/:id/fairness`, `/fairness` |

---

## Why Ephemeral Rollups

Hidden-information games like Liar's Dice cannot run cleanly on a public L1: if a player's dice live in a public account, opponents and bots can read them before bidding. Cupped uses four MagicBlock primitives together:

1. **Private Ephemeral Rollup (TEE — `MTEWGuqxUpYZGFJQcp8tLN7x5v9BSeoFHYWQQ3n3xzo`):** Each seat's `Hand` PDA (`[b"hand", match, seat]`) is delegated to the TEE and protected by an ER-local `EphemeralPermission` (`is_private = true`, owner-only read flags). During play, only the hand's owner can read their dice; opponent, unauthenticated, and public-indexer reads return `null`. At match end, `scrub_hand` zeroes dice/salt inside the TEE and closes the permission before undelegation.
2. **Ephemeral Rollup gasless gameplay + single terminal Magic Action commit:** All bids, challenges, VRF callbacks, and timeout claims execute as gasless, near-instant TEE transactions with zero per-round base commits (staying within the 10-commit cap). At `Finished`, `finish_match` executes one terminal `commit_and_undelegate` over `Match` + scrubbed `Hand` accounts with a post-commit `settle_match_action` Magic Action that pays the winner and treasury from the base `Vault`.
3. **VRF inside the ER and on the base layer:**
   - Match dice rolls call `request_roll` inside the TEE (`DEFAULT_EPHEMERAL_QUEUE`); `vrf_roll_callback` writes dice + 16-byte salts into private `Hand` accounts and publishes `sha256(dice_padded[5] || round_u64_le || seat_u8 || salt[16])` commitments into the public `Match`.
   - Pack openings call `request_pack_draw` on the base layer (`DEFAULT_QUEUE`); `pack_vrf_callback` applies the on-chain `PackConfig.odds` table deterministically (`cupped-item-v2`).
4. **Solana Base Layer safety & ownership:** Stakes sit in a program-owned `Vault` PDA with a permissionless `emergency_refund` deadline fallback so ER outages can never lock funds. Collectible mints, `PlayerProfile` cosmetics, and `Listing` escrow live natively on the base layer.

---

## Architecture

```
 Players (browser session key)           Spectators / Auditors (no wallet)
        |                                       |
   [Web client: Vite + React]              [Watch & Fairness pages]
        |                                       ^
        | base: stake, packs, equip, market     | public API (/api/matches, /api/market, /api/fairness)
        | tee:  bids, challenge, own Hand       |
        v                                       |
+---------------------+  delegate   +---------------------------+
| Solana Base Layer   | ----------> | Private Ephemeral Rollup  |
| Cupped Anchor Prog  | <---------- | Public Match (commitments)|
| Vault, PackConfig,  |  undelegate | Private Hands (owner-only |
| PackDraw, Profile,  |  + Magic    | EphemeralPermission),     |
| Listing escrow      |    Action   | TEE VRF rolls             |
+---------------------+             +---------------------------+
        ^                                   ^
        | base Vault + Market + Pack scans  | unauthenticated public Match polls
   [API Server: Indexer, Faucet, Market, Fairness] --- [House Bot Service]
```

**Workspace layout:**
- `programs/cupped/` — Anchor Rust program (base escrow, ER gameplay, VRF callbacks, SPL pack minting, `PlayerProfile` equip, `Listing` escrow marketplace) + mirrored rules tests
- `packages/rules/` — Pure TypeScript authoritative rules, binomial bot strategy, pack odds, procedural item generator, and shared JSON test vectors (`packages/rules/vectors/*.json`)
- `packages/sdk/` — Shared PDAs, account decoders/normalizers, base & TEE transaction builders, error mapping, and synced IDL (`packages/sdk/src/idl/cupped.json`)
- `packages/server/` — Express API: devnet onboarding faucet (`/api/faucet`), house bot (`/api/bot`), public-only match indexer (`/api/matches`), marketplace indexer (`/api/market`), and fairness API (`/api/fairness`)
- `packages/web/` — React 19 + Vite UI (`/`, `/lobby`, `/t/:id`, `/watch/:id`, `/packs`, `/collection`, `/market`, `/m/:id/fairness`, `/fairness`)

---

## Deployed Devnet Addresses (Devnet Only)

| Component | Address / Value |
|---|---|
| **Network** | Solana Devnet (`https://rpc.magicblock.app/devnet`) |
| **Private ER (TEE)** | `https://devnet-tee.magicblock.app` (Validator `MTEWGuqxUpYZGFJQcp8tLN7x5v9BSeoFHYWQQ3n3xzo`) |
| **Cupped Program ID** | `G6vasp6BiBnCAeMSeZaCp6icRRA6jefhHh3rcsVaKpRS` |
| **ProgramData** | `9GJSBYVr5uDi2Purziq8VVMvp1nN1MPbzvwocctAdfnp` |
| **Base `Config` PDA** | `ENNMsiPxCF8pbaHp1qeqShMzovjKiEKaEbc9CoVKchKy` (`fee_bps: 250`, `turn_seconds: 20`, `min_stake: 0.001 SOL`, `max_stake: 1 SOL`) |
| **Base `PackConfig` PDA** | `9ZV8nhARmsbga9ygNbo9GvN3xjy7vv1qYqjsFpWVuCKt` (Standard `0.005 SOL`, Premium `0.02 SOL`, Bot Bounty `0.01 SOL`) |
| **Base `Collection` PDA** | `5ducAGCDym6enCKaj4FQ2t3zTtt7MdpK13aNLCRfLvRW` |

---

## Quick Start

### Prerequisites
- Node.js `>= 22`, npm
- (Optional, for building/testing the Solana program locally) Rust, Solana/Agave `4.4.2` CLI (`cargo-build-sbf`), Anchor `0.31.1`

### Setup & Run
```bash
cp .env.example .env
npm install

# Run the web app + API server (includes public indexer, market indexer, fairness API & house bot)
npm run dev:web
```
Open `http://localhost:5173` and click **Play vs Bot**.

To run only the API / house bot server:
```bash
npm run dev:bot
```

> **Note on local devnet keys:** `.env`, `keys/faucet-keypair.json`, and `keys/bot-keypair.json` are gitignored local devnet keys. To fund the local devnet faucet dispenser and bot wallet from your `~/.config/solana/id.json` devnet wallet:
> ```bash
> npm run faucet:topup -- 2
> ```

### Build & Test Commands
```bash
npm run typecheck         # TypeScript checks across rules, sdk, server, web & scripts
npm run build             # Build workspaces (rules + web bundle)
npm run test:rules        # 57 TS rules, bot strategy, pack odds (100k draws) & vector replay tests
npm run test:program      # 22 Rust host unit tests (incl. vector replay) + 39 Anchor integration tests
```

### Live Devnet E2E Suites
With `npm run dev:web` running:
```bash
npm run e2e:phase3        # Scripted 2-keypair Private ER match, privacy negatives & delegated emergency_refund
npm run e2e:phase4        # Two-browser human vs human match to settlement
npm run e2e:phase5        # Fresh browser one-click Play vs Bot
npm run e2e:phase6        # Third wallet-less spectator browser + zero hidden-dice network audit
npm run e2e:phase7        # Win pack + shop purchase + VRF rip + 3 SPL mints + double-claim rejection
npm run e2e:phase8        # Equip cup & dice + unauthorized equip rejection + table/spectator badges
npm run e2e:phase9        # List into escrow + cancel + atomic buy (fee/net) + secondary equip
npm run e2e:phase12       # Wallet-less fairness page verification + tamper failure checks
```

---

## How to Verify Fairness Yourself

1. **In the browser (no wallet):** Open `/m/21/fairness?pack=17` (or click **Fairness** in the navbar) to inspect:
   - Public showdown face counts, final bid logic, and `Vault` balance invariants
   - Base-layer `Hand` PDAs verified post-settlement as all zeros (`dice = [0;5]`, `salt = [0;16]`, `round = 0`)
   - On-chain `PackDraw` VRF randomness recomputed against `PackConfig.odds` using `@cupped/rules` SHA-256
   - Interactive tamper buttons (`Tamper 1 byte` / `Tamper revealed die`) demonstrating immediate verification failure when any byte changes
2. **From the command line (reads devnet RPC directly):**
   ```bash
   npm run verify:fairness -- --match 21 --pack 17
   ```

---

## Known Limitations (Disclosed)
- **Devnet only:** Built exclusively for Solana devnet; no mainnet deployment.
- **Session wallet & local dispenser:** The web client uses an auto-generated in-browser devnet session keypair (`localStorage`) topped up by `/api/faucet` rather than Phantom/wallet-adapter so first-time players and automated reviewers can play in one click.
- **In-memory API state:** The match indexer, house bot workers, and marketplace recent-sales cache live in server memory (`packages/server`); restarting the server clears historical event feeds (on-chain accounts and `Listing` PDAs remain intact).
- **2-player tables & single bot identity:** Active gameplay supports 2-seat tables with one deterministic house bot (`Cupped Bot`); multi-player (3–6 seats), 4-bot roster, side bets, and item stakes remain on the post-M2 roadmap.
- **Separate win-pack claim tx & no unequip:** Winners claim their match-win pack in a separate winner-signed `grant_win_pack` transaction rather than inside the settlement Magic Action, and `equip` overwrites slots without a separate `unequip` instruction.
- **TEE log redaction:** Unauthenticated third parties cannot read raw TEE transaction logs, so fairness verification combines public `Match` reveal state, scrubbed base `Hand` PDAs, base-layer transaction trails, and client-side SHA-256 verification.

---

## Submission Artifacts & Docs
- Backup demo recordings (M1): [Player clip](evidence/v0.1-demo-player.webm) · [Spectator clip](evidence/v0.1-demo-spectator.webm)
- Devnet E2E evidence JSON & screenshots: [`evidence/`](evidence/)
- Architecture, decisions & rubric mapping: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) · [`docs/DECISIONS.md`](docs/DECISIONS.md) · [`docs/RUBRIC.md`](docs/RUBRIC.md) · [`docs/STATUS.md`](docs/STATUS.md)
