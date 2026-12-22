# DEMO AND SUBMISSION

## Demo video script (60 to 90 seconds)
1. **Hook (5s):** "Bluff. Win. Rip. Trade. Liar's Dice where even the dealer can't see your dice."
2. **Play (20s):** click Play vs Bot, make a bid, get raised, bluff, challenge, dice reveal with sound.
3. **Win and rip (15s):** the payout lands, a pack drops, rip it open, pull a rare cup, equip it.
4. **Trade (10s):** list an item on the market and show a sale, or a spectator side bet resolving.
5. **Proof (15s):** open the fairness page, show the commitment matching the revealed dice and the pack draw verification.
6. **Why it matters (15s):** Private ER for hidden state, ER for real-time zero-fee play, VRF for fair dice and packs, base layer for real stakes and real ownership. Tie it to the theme: compete, win, collect, own, trade.

Record a backup video as soon as `v0.1-demo` is tagged, re-record after `v0.2-theme`, and do the final one after polish.

## Live demo checklist
- Funded bot keypairs and a faucet top-up script.
- Local fallback script if RPC or ER endpoints misbehave.
- Two devices ready so judges can play against each other.
- Bookmarks: lobby, a pre-finished replay, a fairness page, a collection with a few items, the market with active listings.
- A wallet pre-loaded with packs so the pack-ripping moment works instantly.

## README must contain
- Pitch and a GIF of a match.
- A short "How Cupped fits Play the Market" table (compete, win, collect, own, trade).
- "Why Ephemeral Rollups" section: what each MagicBlock primitive does for this game.
- Architecture diagram.
- Quick start: one command for the web app, one for the bot.
- Deployed program IDs and live URL, with a clear "devnet only" note.
- Known limitations (side-bet signaling, bot latency, any mocked parts).
- How to verify fairness yourself.

## Submission checklist
- [x] Rubric reviewed and mapped to features in `docs/RUBRIC.md`
- [x] Theme ("Play the Market") stated in the first lines of the README and the submission text
- [ ] Submitted at `https://build.magicblock.app/?stage=blitz#submit` with the wallet that should receive any prize
- [ ] If also relevant, note the CoinGecko Long Tail fit
- [ ] Live URL works in an incognito window (host `npm run build && npm start` or keep local demo ready)
- [x] Program IDs recorded (`G6vasp6BiBnCAeMSeZaCp6icRRA6jefhHh3rcsVaKpRS` in `README.md` & `.env.example`)
- [ ] Video uploaded and link tested (M1 backup videos exist in `evidence/v0.1-demo-*.webm`; record 60–90s final walkthrough incl. packs/market/fairness)
- [x] README reviewed against Phase 17 checklist
- [x] Repo public, no secrets, `.env.example` present (verified via `git ls-files`)
- [ ] Social post drafted with the share card and demo clip
- [ ] Submitted at least 4 hours before the deadline
