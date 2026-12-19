# AGENTS.md: Cupped

You are building **Cupped**, a Liar's Dice game on Solana using MagicBlock Ephemeral Rollups (ER), Private ERs and VRF. The goal is to win a hackathon, so the demo must work live, look polished and make its privacy claim provable.

## Context
- Event: MagicBlock Solana Blitz v11. Theme: **"Play the Market"** (entertainment finance: users trade, collect, compete and win assets they actually own, in fun apps). Prizes reward creativity, technical quality and meaningful use of MagicBlock. Check `docs/RUBRIC.md` for the latest criteria.
- Time is short. The deadline is on `https://build.magicblock.app/?stage=blitz#submit` and is recorded in `docs/ROADMAP.md`. Work fast, in parallel where possible, and never leave the repo in a broken state.

## Step 0: tool check (first session only, then confirm in `docs/STATUS.md`)
1. The human has already installed the **MagicBlock Dev Skill** (`https://github.com/magicblock-labs/magicblock-dev-skill`). **Verify it is available**: in Claude Code try `/magicblock`, in Codex say "use the magicblock skill". If it is not available, install it with `npx skills add https://github.com/magicblock-labs/magicblock-dev-skill`, and tell the human.
2. Use these sources, in this priority order, for anything MagicBlock related: (a) the Dev Skill, (b) `https://docs.magicblock.gg/llms.txt` as the docs index, (c) the docs search endpoint `https://docs.magicblock.gg/.well-known/search?q={query}`, (d) the official example repos. Your own memory comes last.
3. Record the skill version, SDK and crate versions and doc URLs you rely on in `docs/MAGICBLOCK_NOTES.md`.

## Read order (every new session)
1. `docs/STATUS.md` (where we are)
2. `docs/ROADMAP.md` (what phase is next)
3. `docs/SPEC.md` and `docs/ARCHITECTURE.md` (as needed)

## Working rules
1. **Docs before code.** Read current MagicBlock docs and example repos before writing any ER, Private ER or VRF code. Do not rely on memory for APIs, versions or program IDs. Cite the doc page or example file in a code comment.
2. **Phase gates.** Work phase by phase. A phase is done only when its acceptance test passes. Post the evidence (command output, tx signature, screenshot) in `docs/STATUS.md`.
2b. **Checkpoints: stop and wait.** Stop and wait for the human's explicit go-ahead at these points: (a) **after Phase 0**, even if every spike passed, with a short summary of results, risks and any decision needed; (b) at **milestone M1 (`v0.1-demo`)**; (c) at **milestone M2 (`v0.2-theme`)**; (d) whenever a spike fails or a decision needs the human. Between checkpoints, keep going phase by phase without waiting, and log evidence in `docs/STATUS.md`. A report is not permission to continue: after reporting at a checkpoint, do not start the next phase until the human says go.
3. **Phase 0 is mandatory and first.** If a spike fails or the docs are unclear, stop and report with evidence. Do not silently work around it. See `docs/PHASE0_SPIKES.md`.
4. **One source of rules.** Game rules live in `packages/rules` (TypeScript) and are mirrored in Rust. Shared JSON test vectors must pass in both.
5. **Hidden dice never leak.** No hidden dice in any public account, log, event, API response, analytics call or client payload. This is a security requirement with a dedicated test.
6. **Devnet only.** No mainnet. No hardcoded keys. Use `.env` and gitignored keypair files. Keep `.env.example` current.
7. **Thin loop first.** A working end-to-end loop beats a thick half-built one. Tag `v0.1-demo` as soon as a 2-player match plays through with a bot.
8. **Ambiguity rule.** Pick the simplest option that keeps the demo working, log it in `docs/DECISIONS.md`, and continue. Ask the human only for blockers.
9. **Commits and pushing.**
   - **Commit after every completed task** (one logical change: an instruction, a component, a test suite). Run the tests first, and write a clear message such as `feat(program): add place_bid validation`.
   - **Make a phase-completion commit** when a phase's acceptance test passes, with the message `phase N: <name> complete`. Include the evidence in `docs/STATUS.md` in the same commit.
   - **Never push without the human's explicit approval.** Commit locally as often as needed. When a phase is finished, report and ask: "Phase N is done and committed locally. Ready to push?" Push only after a clear yes. This applies to tags too, so create `v0.1-demo` locally and push it only on approval.
   - Never force-push, rewrite pushed history, or commit secrets, keypairs or `.env` files.
10. **Session end.** Update `docs/STATUS.md`: done, broken, next step, open questions.
11. **Freeze.** Respect the feature freeze in `docs/ROADMAP.md`. After the freeze only fix bugs, polish and record the demo.
12. **Failure transparency.** If something is faked, mocked or hardcoded for the demo, say so in `docs/STATUS.md`. Never present mocked behavior as real.

## Parallel work
If your tooling supports sub-agents or parallel sessions, split work into these workstreams once the shared contracts exist (the rules package, the program IDL and the item schema): **program**, **web client**, **bot service**, **indexer and art generator**. Agree the interfaces first, work independently, merge often. One owner per file or directory to avoid conflicts. Commit after each task as in rule 9.

## Ownership layer rules
- Items are cosmetic only. Never let an item affect rules, odds or outcomes.
- All randomness for dice and pack draws comes from VRF. No `Math.random` or client-side randomness for anything that affects ownership or outcomes.
- Pack odds shown in the UI must be read from the same config the program uses.
- Minting must be idempotent. A pack mints once.

## Code conventions
- TypeScript strict mode. Anchor for the program. Prefer small pure functions.
- Every instruction has validation tests for the happy path and each failure path.
- Rust and TS must agree on bid ordering, challenge resolution and turn rotation, verified by shared vectors.
- No secrets in logs.

## Commands the agent should keep working
Maintain a root `Makefile` or package scripts for: `build`, `test`, `test:program`, `test:rules`, `dev:web`, `dev:bot`, `deploy:devnet`, `e2e`.