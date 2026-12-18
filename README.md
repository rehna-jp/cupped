# Cupped: Agent Pack

Liar's Dice where even the dealer can't see your dice. Built for MagicBlock Solana Blitz v11.

## How to use this pack
1. Create the repo and copy these files in, keeping the folder layout.
2. `AGENTS.md` stays at the repo root. The agent reads it first, every session.
3. Everything else lives in `docs/`.
4. Start the agent with: "Read AGENTS.md, then docs/SPEC.md, docs/ARCHITECTURE.md and docs/ROADMAP.md. Begin Phase 0."

## File map
| File | Purpose | Who edits it |
|---|---|---|
| `AGENTS.md` | Standing rules and working protocol for the agent | You (rarely) |
| `docs/SPEC.md` | What we are building: rules, features, scope tiers | You and agent |
| `docs/ARCHITECTURE.md` | How it is built: components, state, instructions, design decisions | Agent (propose), you (approve) |
| `docs/ROADMAP.md` | Phases with acceptance tests, cut order, freeze dates | You |
| `docs/PHASE0_SPIKES.md` | Mandatory technical risk tests to run first | Agent fills in results |
| `docs/DEMO_AND_SUBMISSION.md` | Demo script, README checklist, submission checklist | You and agent |
| `docs/STATUS.md` | Living status: done, broken, next | Agent, every session |
| `docs/DECISIONS.md` | Log of ambiguous choices and why | Agent |

## What you must supply before the agent starts
- MagicBlock docs and example repo links (ER SDK, Private ER, VRF).
- A funded devnet wallet, RPC URL and ER endpoint URLs.
- The hackathon rules and judging rubric (paste into `docs/RUBRIC.md`).
- Design direction (colors, vibe, reference screenshots) and your stack preference. Default: Anchor plus Next.js and TypeScript.
