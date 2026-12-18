# MAGICBLOCK NOTES

## Sources, in priority order
1. **MagicBlock Dev Skill** (installed): `https://github.com/magicblock-labs/magicblock-dev-skill`
2. **Docs index:** `https://docs.magicblock.gg/llms.txt`
3. **Docs search endpoint:** `https://docs.magicblock.gg/.well-known/search?q={query}`
4. Official example repos linked from the docs.

## Topics the Dev Skill covers that matter for Cupped (to verify in Phase 0)
- Delegation, commit and undelegation with `MagicIntentBundleBuilder` (SDK 0.11+), and the Anchor macros `#[ephemeral]`, `#[delegate]`, `#[commit]`.
- **Dual-connection architecture:** base layer connection vs ER connection. Decide per instruction which one a client uses.
- **Magic Actions:** base-layer instructions chained atomically to an ER commit. Use for settlement and pack grants.
- **VRF** for dice and pack draws.
- **Private ER:** delegate the permission account alongside the permissioned account.
- **Hydra cranks** for recurring automated transactions (possible timeout enforcement).
- **Delegation deposits, refunds, commit limits and fees** (`magic_fee_vault`). Plan commit frequency around these.
- **Lamports top-up** for delegated accounts via `lamportsDelegatedTransferIx`.
- Private payments and Ephemeral SPL Token flows exist but are not planned for Cupped. Do not adopt them unless a spike shows they simplify stakes or packs.

## To fill in during Phase 0
Skill version, SDK and crate versions, endpoint URLs, program IDs, quirks, limits, and answers to the open questions in `PHASE0_SPIKES.md`.
