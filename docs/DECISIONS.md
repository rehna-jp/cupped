# DECISIONS

Format: date, decision, options considered, reason, impact.

| Date | Decision | Why | Impact |
|---|---|---|---|
| | | | |
| 2026-12-18 | Asset standard: SPL Token 0 decimals, supply 1, PDA mint per (draw,index) + PDA mint authority | Considered Metaplex Core vs SPL Token. SPL Token works with base-layer settlement, wallet RPC and explorer, supports PDA-signed mint and escrow via listing-owned ATA; no extra program dependency. | Items are unique 0-decimal tokens; traits stored in program `PackDraw` account (no SPL metadata). Optional Metaplex Core metadata can be added later without changing escrow/ownership flow. |
