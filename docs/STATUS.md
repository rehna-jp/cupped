# STATUS

Last updated: 2026-12-18 (Step 0 complete, Phase 0 spikes starting)

## Current phase
Phase 0: tool check DONE, risk spikes A-F in progress (see `docs/PHASE0_SPIKES.md`).

## Done
- Step 0 tool check: MagicBlock Dev Skill verified present (v0.5.3, commit `96cf2c4...`,
  `.agents/skills/magicblock/`). Docs index + search endpoint + status API reachable. Toolchain
  verified: node 24.20.0, solana 2.1.0, anchor 0.31.1, cargo 1.98.0. Devnet wallet funded with
  18.31 SOL. Recorded in `docs/MAGICBLOCK_NOTES.md`.

## Evidence
- Dev Skill: `.agents/skills/magicblock/SKILL.md`, `VERSION` = 0.5.3, `skills-lock.json` commit
  `96cf2c4ad76ef3673032e60c8ca87bac43257f0a`.
- `https://docs.magicblock.gg/llms.txt` fetched (216 lines); docs search endpoint returned results for
  "private ephemeral rollup permissions" and "vrf".
- `https://status.magicblock.app/api/services`: all devnet ER/router/pricing/vrf live=true
  (including devnet tee: er=true, pricing_oracle=true, vrf_oracle=true).
- Devnet balance: 18.311733625 SOL (`solana --url https://rpc.magicblock.app/devnet balance`).
- (Spike A-F evidence will be appended as each completes.)

## Broken or risky
- (nothing yet; Phase 0 spikes will surface risks)

## Mocked or faked (must be disclosed)
- (nothing yet)

## Next step
Run Phase 0 Spike A (delegate round trip on devnet) with a toy Anchor program, then B-F.

## Questions for the human
- Deadline exact hour/timezone in `docs/ROADMAP.md` is blank; will try to read it from
  `https://build.magicblock.app/?stage=blitz#submit` or ask at end of Phase 0.
