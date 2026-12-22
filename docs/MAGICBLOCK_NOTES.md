# MAGICBLOCK NOTES

Last updated: 2026-12-21 (Phase 4 web client complete: two-browser match on devnet, public TEE privacy snapshot, settlement verified; TEE mirror/WebSocket caveats observed)

## Phase 4 findings (verified 2026-12-21 on devnet)

- **Client versions:** Vite `8.4.4` + `@vitejs/plugin-react` `6.3.1`, React `19.3.1`, React Router `7.18.8`, `vite-plugin-node-polyfills` `0.28.0`, `playwright-core` `1.66.1` (system Chrome via `channel: "chrome"`), Express `5.3.0`. SDK auth mirrors MagicBlock `@magicblock-labs/ephemeral-rollups-sdk` v0.18.2 `getAuthToken` flow (`/auth/challenge?pubkey=...` → sign → `POST /auth/login` → `?token=` endpoint), CORS works from the browser origin for `/auth/*` and JSON-RPC.
- **TEE mirror behavior:** the unauthenticated TEE RPC returns the *base* account for PDAs not delegated to the TEE. A Match at base `Open` (0) or `Funded` (1) is mirrored with the same status; `delegated`/live state should be inferred from base `Match` owner = `DELeGG...` or TEE status 2–7. A guard that treated any TEE Match as live (or `status !== FUNDED` as live) caused the host to skip the handshake while the table was still Open. Error observed when skipping correctly: none; symptom was no `init_hand` txs.
- **Handshake event ordering / lag:** `start_match` sets base Match status `Delegated` (2) and owner stays the program; `delegate_match` then delegates the Match PDA to the TEE validator. Immediately after `start_match` confirms, a stale RPC read or `delegate_match` simulation can transiently fail (`InvalidStatus`), so the client retries `delegate_match` from base status `2` (resume-safe). Once delegated, the TEE serves the live Match at status 2 and base owner becomes the Delegation Program. In the accepted run create→live round 1 took ~38 s end to end (including two faucet transfers and VRF); host handshake itself ~15–20 s.
- **Public TEE read during live play:** unauthenticated `getAccountInfo` of the 601 B Match while round 1 is live returns status `4`, `round=1`, `lastRevealRound=0`, `revealedDice` all zeros, commitments present, and no hand/dice/salt fields. Node `fetch` to the TEE endpoint occasionally failed once transiently; a 3-attempt retry in `readTeeAccountUnauth` fixed it. Browser privacy claim only needs this public read plus owner-only Hand auth; no TEE tx logs are used.
- **TEE WebSocket noise in browser:** Anchor's `.rpc()` on the TEE endpoint sometimes logs a benign browser console error `WebSocket connection to 'wss://devnet-tee.magicblock.app/?token=...' failed: WebSocket opening handshake timed out`; the transaction still confirms via HTTP polling/fallback. The accepted Phase 4 e2e run had zero console errors on both pages. Spectator/indexer should prefer HTTP polling of public TEE accounts over relying on TEE WebSockets until confirmed stable.
- **Settlement tx on base:** `SettleMatchAction` emits `matchSettled` `{feeLamports, netLamports, payouts}`; `Vault.totalPaidOut` equals the gross pot distributed (`2,000,000` for a 0.001 SOL 2-player table), not the net winner payout (`1,950,000`; treasury `+50,000`; vault `-2,000,000`). When the host wins, the same base tx includes delegation cleanup/rent refunds to the host (`+319,680` observed on top of net), so verify the winner via event payouts plus `winnerDelta >= net` rather than equality. Base Match remains `Finished` (6) with `baseStatusUpdated=false` (Magic Action runs before `ProcessUndelegation`), consistent with Phase 3.
- **Faucet economics:** devnet onboarding faucet dispenser `3A5Asa8VyiC9uFEYRXF1SKdefoeHNEqvjsg6JBr1uFLs` (`keys/faucet-keypair.json`, gitignored) sends 0.1 SOL to a session wallet only below 0.03 SOL; `npm run faucet:topup -- 2` refills it from the main wallet. Each two-browser e2e run consumes ~0.2 SOL of dispenser balance.

## Phase 3 findings (verified 2026-12-20 on devnet)

- **SDK/TS deps:** root devDependencies `@magicblock-labs/ephemeral-rollups-sdk@0.18.2`, `tweetnacl@^1.0.3` (client side); Rust `ephemeral-rollups-sdk = "=0.18.2"` features `anchor-compat`, `access-control`, `vrf`; `anchor-lang = "=0.32.3"`, Anchor CLI 0.32.1, build/deploy with Agave 4.4.2 SBPFv3 as above.
- **TEE auth:** `getAuthToken(TEE_FQDN, pubkey, signMessage)` using `nacl.sign.detached`; each wallet gets its own token; connection endpoint `https://devnet-tee.magicblock.app?token=<token>`. Base and TEE connections stay separate.
- **ER-local permission layout (observed):** 101 bytes = 35 header (discriminator `1`, bump, permissioned_account 32, is_private `1`) + 33 bytes default zero-flag member (`flags 0`, program ID) + 33 bytes owner member (`flags 14 = TX_LOGS_FLAG|TX_MESSAGE_FLAG|TX_BALANCES_FLAG`, owner pubkey). Account owned by `ACLseoPoyC3cBqoUtkbjZ4aDrkurZW86v19pXz2XQnp1`, 0 lamports on TEE; `is_private=true`. `permission_is_closed` treats owner != Permission Program or empty data as closed (open ER permission has 0 lamports but non-empty data).
- **Read filtering:** owner-auth `getAccountInfo`/Anchor fetch returns own Hand; another wallet with a valid token gets `value: null` (Anchor: "Account does not exist or has no data"); unauthenticated gets `value: null`. Public Match (601 B) is readable unauthenticated on TEE even while hands are private. On-chain program instruction `challenge` can be submitted by the opponent referencing both Hands and the TEE executes it; program-side reads are not blocked by query filtering; public reveal fields are written at challenge time.
- **VRF from TEE:** `request_roll` with `DEFAULT_EPHEMERAL_QUEUE` (`5hBR571xnXppuCPveTrctfTU7tJLSN94nq7kv7FRK5Tc`) + scoped `program_identity` worked across 9 rounds; callback wrote private Hands + public commitments. Measured devnet latency 2026-12-20 via Anchor `.rpc()`: `request_roll` ~1.95–2.9 s, `init_hand_permission` ~2.3–4.7 s, `place_bid`/`challenge` ~2.0–2.5 s, `scrub_hand` ~2.2–3.0 s, `finish_match` ~2.2 s; base commitment tx landed and `GetCommitmentSignature` resolved. (Measurements only; copy must still say "gasless, near-instant", no numeric claims.)
- **Terminal commit-and-undelegate + Magic Action ordering:** ER `finish_match` uses `MagicIntentBundleBuilder::commit_and_undelegate(&[match, hands...]).add_post_commit_actions([settle_match_action])`. The resulting base v1 tx contains `SettleMatchAction` logs **before** three `ProcessUndelegation` invocations: at action time base Match owner is still `DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh`, so the handler's best-effort status write is skipped (`baseStatusUpdated=false`) and base Match stays `Finished` (status 6) with committed winner/ranking. `Vault.settled=true` is the authoritative guard; a second direct `settle_match` fails `VaultAlreadySettled` (6012). After the tx, base Match and Hands are program-owned (`G6vasp6...`), Hands all-zero dice/salt/round.
- **Base settlement balance deltas:** observed tx paid TEE validator fee 94,680 lamports; Vault -2,000,000; treasury +50,000; winner +1,950,000 (if the host wins, the host also receives delegation cleanup refund lamports in the same base tx — observed +319,680 in an earlier run; fee payer was the TEE validator, not the winner). Base settlement tx includes delegation deposit cleanup/refunds; assert via Vault/fee/winner deltas and `matchSettled` event, not a naive winner-delta equality when host wins.
- **Hand prefund/rent:** `init_hand` prefunds base Hand rent 594,825 (103 B) + permission rent `(101+60)*32 = 5,152` = 599,977 lamports. After close + undelegation, the 599,977 lamports stay in the program-owned zeroed base Hand account (no close/reclaim instruction yet).
- **Delegated-path `emergency_refund`:** works from base Vault when base Match is still owned by Delegation Program (delegated to TEE) after `Vault.emergency_deadline`; vault delta -2,000,000, opponent +1,000,000, host +995,000 (host paid 5,000 tx fee), base Match remains Delegation-Program-owned, event `baseStatusUpdated=false`; second refund rejected `VaultAlreadySettled`. Config timeout restored to 86400 after test.
- **Devnet state after Phase 3 e2e:** Config PDA `ENNMsiPxCF8pbaHp1qeqShMzovjKiEKaEbc9CoVKchKy` initialized (admin/host `8jKT7SNagJ84SbMA9e2VFzruG6kw6EXTh58HZomhzWRf`, treasury `4HKoiNgq41PXCNJL9vgxxWJnE6xN9K89RaCMQd9SsWJa`, fee 250 bps, turn 20 s, min stake 1,000,000, max stake 1,000,000,000, cap 6, starting dice 5, emergency timeout 86400 s, next match id 4); program upgraded (ProgramData `9GJSBYVr5uDi2Purziq8VVMvp1nN1MPbzvwocctAdfnp`, data 727,704 B, deploy sig `3ZHHrWPhGJU2WTRDiSZKK3jqQQRGT9frPP2hV2aZ9ZHkyLfrRzEWGs1Te6bvKcSgedwaVPLjRM8MdzANKcRUqzEW`); matches 1 & 2 settled (match 0 cancelled, match 3 delegated+refunded). Evidence: `evidence/phase3-e2e.json`; script `scripts/e2e-phase3.ts` (`npm run e2e:phase3`).

## Step 0: tool check result

- **MagicBlock Dev Skill: AVAILABLE and verified.** Installed in-repo at `.agents/skills/magicblock/`
  (also loadable through the agent `skill` tool as `magicblock`).
  - Skill version: `0.5.3` (`.agents/skills/magicblock/VERSION`)
  - Commit: `96cf2c4ad76ef3673032e60c8ca87bac43257f0a` (`skills-lock.json`)
  - Source: `magicblock-labs/magicblock-dev-skill` (`skill/SKILL.md`)
  - No install needed (`npx skills add` not required).

## Local toolchain (verified 2026-12-18)

| Tool | Version |
|---|---|
| Node | v24.20.0 |
| npm / pnpm / yarn | npm 11.x (bundled), pnpm + yarn on PATH |
| Solana CLI (active) | 2.1.0 (Agave); build must use Agave 4.4.2 `cargo-build-sbf` — see SBPFv3 build note below |
| Anchor CLI (active) | 0.31.1 (avm also has 0.32.1 installed) |
| Rust / Cargo | rustc 1.98.0 / cargo 1.98.0 |
| Devnet wallet | `~/.config/solana/id.json` (funded devnet wallet, pubkey in local `.env`, never committed) |

## SBPFv3 / Agave 4.4.2 build note (keep)

Devnet reports `solana-core 4.5.0` and **only accepts SBPFv3 binaries**. Build Anchor programs with
**Agave 4.4.2** `cargo-build-sbf` (platform-tools **v1.57**, default `--arch v3`). Building with the
Solana 2.3 CLI / platform-tools v1.56 produces v0/v1/v2 SBPF and deployment fails with
`Detected sbpf_version required by the executable which are not enabled`. Do not use the active
Solana 2.1/2.3 CLI's `cargo build-sbf` for deployable artifacts; use the Agave 4.4.2 toolchain that
was used for the Phase 0 spikes. (Verified in Phase 0 Spike A, see `docs/PHASE0_SPIKES.md`.)

## Phase 2 program toolchain (verified 2026-12-19)

- Anchor CLI: `0.32.1`; `anchor-lang` crate: `=0.32.3`; `@coral-xyz/anchor` TS client: `^0.32.1` (resolved in root `package-lock.json`).
- Agave/Solana CLI for build/deploy/local validator: **4.4.2** at
  `~/.local/share/solana/install/releases/4.4.2/solana-release/bin` (`solana-cli 4.4.2`,
  `cargo-build-sbf 4.5.0`, default platform-tools `v1.57`, default arch SBPFv3).
  `anchor build` / `anchor test` must be run with that bin dir prepended to `PATH`
  (scripts `scripts/test-program.sh` and `scripts/deploy-devnet.sh` do this).
- Program ID: `G6vasp6BiBnCAeMSeZaCp6icRRA6jefhHh3rcsVaKpRS` (keypair `keys/cupped-keypair.json`, gitignored).
- Devnet deploy accepted the SBPFv3 binary: ProgramData `9GJSBYVr5uDi2Purziq8VVMvp1nN1MPbzvwocctAdfnp`,
  data length `298,992` bytes (`target/deploy/cupped.so`), deploy signature
  `25xZFg2Vc3v8zPAGvPY9SpCcpJdM5L3ty4C4cqPycgHFjMwLRRjDWUSJNjMRUy5M9zD1eEG7cAChxZ1LzPSa8mmT`.
- `MagicIntentBundleBuilder`/MagicBlock SDK crates are not added yet in Phase 2; delegation, VRF and
  Magic Actions SDK integration lands in Phase 3 using `.agents/skills/magicblock` (v0.5.3) and
  Phase 0 spike code (`spikes/phase0/anchor`, `spikes/phase0/scripts`).

## Package versions observed (2026-12-18)

- npm `@magicblock-labs/ephemeral-rollups-sdk`: `latest` = `0.20.1`, `legacy` = `0.18.2`.
- crates.io `ephemeral-rollups-sdk`: latest `0.20.1`, `0.18.2` available.
- `magicblock-engine-examples` main: active examples pin Anchor `1.0.2` and Rust SDK `0.16.2`
  (their API names are 0.16-era; this project will use SDK `0.18.2` with `anchor-compat` because our
  Anchor CLI is `0.31.1`/`0.32.1`, which is the supported 0.18.x line: Anchor `>=0.28,<1.0`).
- `@magicblock-labs/ephemeral-validator` latest `2.1.2`; every public ER reports validator 2.x
  (skill checked 2026-12-14; re-verified in Spikes A/E via `getVersion`).

## Sources, in priority order

1. **MagicBlock Dev Skill** (installed): `.agents/skills/magicblock/SKILL.md` + `references/`
   - `references/delegation.md`, `fees-and-commit-economics.md`, `vrf.md`, `magic-actions.md`,
     `architecture-planning.md`, `local-development.md`, `typescript-setup.md`, `debugging.md`,
     `security.md`, `session-keys.md`, `cranks.md`, `lamports-topup.md`, `resources.md`
2. **Docs index:** `https://docs.magicblock.gg/llms.txt` (fetched 2026-12-18, 216 lines)
3. **Docs search endpoint:** `https://docs.magicblock.gg/.well-known/search?q={query}` (verified working)
4. Official example repos (fetched from `magicblock-labs/magicblock-engine-examples` main):
   - `private-counter/anchor` (PER ER-local EphemeralPermission flow)
   - `rewards-delegated-vrf/anchor` (VRF inside ER)
   - `magic-actions/anchor` (post-commit actions)
   - `roll-dice/anchor`, `counter/anchor`, `sealed-auction/anchor`
5. Docs pages fetched for PER:
   - `https://docs.magicblock.gg/pages/private-ephemeral-rollups-pers/how-to-guide/access-control`
   - `https://docs.magicblock.gg/pages/private-ephemeral-rollups-pers/how-to-guide/quickstart`
   - `https://docs.magicblock.gg/pages/private-ephemeral-rollups-pers/introduction/authorization`
6. Status API (source of truth for service health): `https://status.magicblock.app/api/services`
   (checked 2026-12-18: all devnet/mainnet ER, router, pricing and VRF services report live=true)

## Endpoints & program IDs (from skill `resources.md`, verified live)

- Base RPC devnet: `https://rpc.magicblock.app/devnet`
- Router devnet: `https://devnet-router.magicblock.app/` (JSON-RPC `getDelegationStatus`, `getRoutes`,
  `getBlockhashForAccounts`)
- ER endpoints (use router `fqdn`; listed for reference):
  - devnet-us `https://devnet-us.magicblock.app/` (validator `MUS3hc9TCw4cGC12vHNoYcCGzJG1txjgQLZWVoeNHNd`)
  - devnet-eu `https://devnet-eu.magicblock.app/` (validator `MEUGGrYPxKk17hCr7wpT6s8dtNokZj5U2L57vjYMS8e`)
  - devnet-as `https://devnet-as.magicblock.app/` (validator `MAS1Dt9qreoRMQ14YQuhg8UTZMMzDdKhmkZMECCzk57`)
  - devnet TEE / PER `https://devnet-tee.magicblock.app/` (validator `MTEWGuqxUpYZGFJQcp8tLN7x5v9BSeoFHYWQQ3n3xzo`)
- Program IDs:
  - Delegation Program `DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh`
  - Magic Program `Magic11111111111111111111111111111111111111`
  - Magic Context `MagicContext1111111111111111111111111111111`
  - Permission Program (PER) `ACLseoPoyC3cBqoUtkbjZ4aDrkurZW86v19pXz2XQnp1`
  - VRF Program `Vrf1RNUjXmQGjmQrQLvJHs9SNkvDJEsRVFPkfSQUwGz`
  - Session Key Program `KeyspM2ssCJbqUhQ4k7sveSiY4WjnYsrXkC8oDbwde5`
  - Hydra base `Hydra17i1feui9deaxu6d1TzSQMRNHeBRkDR1Awy7zea`
  - Hydra ephemeral `eHyd5BU8QffvHi4GnXwxrK4WpS7pM2x9UGKHBWii7mf`
- VRF queues (Devnet == Mainnet addresses):
  - base queue `DEFAULT_QUEUE` = `Cuj97ggrhhidhbu39TijNVqE74xvKJ69gDervRUXAxGh`
  - delegated ER queue `DEFAULT_EPHEMERAL_QUEUE` = `5hBR571xnXppuCPveTrctfTU7tJLSN94nq7kv7FRK5Tc`
  - localnet test queues: `GKE6d7iv8kCBrsxr78W3xVdjGLLLJnxsGiuzrsZCGEvb` (base),
    `Sc9MJUngNbQXSXGP3F67KvKwVnhaYn6kcioxXNVowYT` (ER)

## Facts from the skill we will build on (to confirm with spikes)

- **Dual connections:** base-layer for init/delegate/settlement, ER `fqdn` for delegated-account ops,
  commit/undelegate go to the ER. Never reuse a base blockhash on the ER.
- **Required macros:** `#[ephemeral]` before `#[program]`; `#[delegate]` on delegate contexts with
  `AccountInfo`/`UncheckedAccount` + `del`; `#[commit]` on commit/undelegate contexts.
- **Commit/undelegate:** `MagicIntentBundleBuilder::new(payer, magic_context, magic_program)`
  `.commit(&[..])` or `.commit_and_undelegate(&[..])` + `.build_and_invoke()`.
- **PER (new flow):** delegate only the data PDA (pre-funded for permission rent with
  `ephemeral_accounts::rent(EphemeralPermission::size_of(n))`), then on the ER create/update/close
  `EphemeralPermission` via `CreateEphemeralPermissionCpi` / `UpdateEphemeralPermissionCpi` /
  `CloseEphemeralPermissionCpi`, signed by the data PDA. Permission PDA seeds
  `[PERMISSION_SEED, account]` under `PERMISSION_PROGRAM_ID`. Default visibility on TEE: no permission
  = public (except SPL token accounts). `is_private: true` => only members can read.
  TEE client access needs an auth token (`getAuthToken` / challenge-login); endpoint URL becomes
  `https://devnet-tee.magicblock.app?token=<token>`.
- **VRF:** SDK feature `vrf`; `#[vrf]` on request context + `#[vrf_callback]` on callback context.
  Scoped request with `create_request_randomness_ix_const(params, program_identity_pubkey(&crate::ID))`
  (0.18 name; old `create_request_randomness_ix` deprecated but present). Use
  `DEFAULT_EPHEMERAL_QUEUE` when requesting from inside the ER. Callback args forwarded via
  `callback_args`; accounts via `SerializableAccountMeta`. Fees: 500k lamports regular (800k high
  priority) on base queue; delegated ephemeral queue is fee-exempt. Request purgeable 121-124s after
  creation; late callbacks can still arrive until purged; callback must be idempotent/correlated.
- **Commit limits/fees (validator 2.x):** ER tx fee 0; plain commit without fee-vault path accepted
  for nonce 0..9, commit 11 fails with `0xA0000000`; commit IDs reserved at scheduling in 2.0; commit-
  and-undelegate is exempt; undelegation cleanup charges 3,000,000 lamports session fee + 1,000,000 per
  finalized commit after the first, capped by delegation PDA deposit (~2.8M-3.3M for short seeds).
  Fee-vault path (delegated payer + `magic_fee_vault` PDA `[b"magic-fee-vault", validator]` under SDK
  program): commits 1-25 no live debit, commit 26+ debits 1,000,000 lamports per committed account.
  Accounts > 10,240 bytes cannot be committed. Base accounts are v1 transactions.
- **Magic Actions:** `#[action]` on the base-layer handler context; handler MUST require injected
  `escrow` signer pinned to `ephemeral_balance_pda_from_payer(escrow_auth, 255)` and bind
  `escrow_auth` if acting under program PDA. Schedule on ER with
  `.add_post_commit_actions([CallHandler{..}])`; destination program must be in outer commit context
  as `program_id`; action executes atomically with the commit transaction; observe base-layer effect.
- **Session keys:** V2 tokens (`SessionTokenV2`, seed `session_token_v2`), client via
  `@magicblock-labs/gum-sdk`, program via `session-keys = "=3.1.1"`; app must enforce expiry/target
  program/limits.
- **Cranks:** Hydra (`eHyd5...` ephemeral crank) with `require_hydra_crank` + instructions sysvar,
  sponsor-bound crank PDA `[b"crank", sponsor, seed]`. Public cranker on live ERs.
- **Lamports top-up:** `lamportsDelegatedTransferIx` from SDK on base layer, 32-byte salt, devnet
  setup charge 3,000,000 lamports + amount.
- **Wallet top-up / faucet:** devnet wallet has 18.31 SOL (checked via both base RPCs).
- **Asset standard:** SPL Token 0 decimals, supply 1 per item, PDA mint per (draw,index) + PDA mint authority (verified Spike F; Metaplex Core not needed for demo). Traits stored in program PackDraw account; optional metadata later.

## Open questions from PHASE0_SPIKES.md (answers filled in below as spikes complete)

1. Private ER read restriction mechanics and whether live on devnet -> **YES, live (verified Spike C, 2026-12-18).**
   - Delegate only the data PDA (Hand) to the TEE validator `MTEWGuqxUpYZGFJQcp8tLN7x5v9BSeoFHYWQQ3n3xzo` on base (delegation record authority matches).
   - The devnet router does NOT list the TEE in `getRoutes`; `getDelegationStatus` returns `-32604 account has been delegated to unknown ER node: MTEWGuqx...`. Detect TEE accounts from the base delegation record (`[b"delegation", account]` under Delegation Program; bytes 8..40 = validator authority) and connect directly to `https://devnet-tee.magicblock.app` (core 2.1.3 on 2026-12-18).
   - TEE auth: `getAuthToken("https://devnet-tee.magicblock.app", pubkey, signMessage)` signs `GET /auth/challenge?pubkey=...` ("Login to Query Filtering Service..."); token TTL 30 days; connect to `https://devnet-tee.magicblock.app?token=<token>`.
   - ER-local `EphemeralPermission` (PDA `[b"permission:", account]` under `ACLseoPoyC3cBqoUtkbjZ4aDrkurZW86v19pXz2XQnp1`) is created on the TEE by the delegated PDA via `CreateEphemeralPermissionCpi`; starts public (`is_private=false`), opponent token could read it. `UpdateEphemeralPermissionCpi` with `is_private=true` and member `{pubkey: owner, flags: TX_LOGS_FLAG|TX_MESSAGE_FLAG|TX_BALANCES_FLAG}` restricts reads.
   - Enforcement is query filtering: owner-auth `getAccountInfo` returns the Hand; a different wallet's valid token and unauthenticated `getAccountInfo` both return HTTP 200 `result.value = null` (no explicit error). Anchor fetch fails with "Account does not exist or has no data".
   - No base-layer permission account exists in this flow (ER-local only); base Hand account stays at its pre-delegation plaintext (zeros) while on TEE.
   - Risk: committing/undelegating a Hand holding dice would write plaintext dice/salt to base; keep hands delegated on TEE and never commit them with plaintext. **Approved lifecycle:** inside the TEE scrub dice/salt/round/nonces to zeros, then `commit_and_undelegate` the zeroed Hand; test asserts base Hand is zeroed after settlement. No per-round commits; single terminal commit at match end.
2. Can a VRF callback write to a permissioned account directly? -> **YES, verified Spike D (2026-12-18).**
   - On the TEE, `request_hand_roll` from the owner-auth connection requested VRF from the delegated ephemeral queue; the VRF callback (scoped VRF identity `315kwngF...`) wrote dice/salt directly into the private Hand (permissioned, owner-only) and updated the public PublicRoll commitment. Latency: 3040 ms from request start, 707 ms after request confirm.
   - Opponent/unauth reads of Hand stayed null; PublicRoll was public to all.
   - TEE hides callback tx from `getSignaturesForAddress` for Hand/Roll/VRF identity; proof is state + commitment. Unauthenticated `getTransaction` returns redacted tx (0 keys, no logs).
   - Production caveat: never commit/undelegate a private Hand holding dice (would write plaintext to base). Only commit public accounts (e.g. PublicRoll), or scrub a Hand to zeros inside the TEE first and then undelegate it (approved lifecycle; test base Hand is zeroed after settlement).
3. Timeout mechanism (client `claim_timeout`, crank, scheduled tasks) -> **recommend client-triggered `claim_timeout` for Phase 1-2; Hydra crank supported for automation (not live-tested).** Skill `references/cranks.md`: Hydra ephemeral program `eHyd5BU8QffvHi4GnXwxrK4WpS7pM2x9UGKHBWii7mf`, `require_hydra_crank` + instructions sysvar, sponsor-bound crank PDA `[b"crank", sponsor, seed]`; legacy Magic cranks deprecated. Scheduled tasks via MagicBlock are not used in this project; client `claim_timeout` is simplest and trustless if the program validates move clock/timeout, and any player or backend bot can submit it.
4. Commit/undelegate latency; Magic Actions support "paid instantly" -> **verified Spike E (2026-12-18).**
   - ER tx latency: raw `sendRawTransaction` ~1.2 s, confirmation polled ~1.6 s; Anchor `.rpc()` ~2.4-2.7 s (public ER) / ~2.2-2.9 s (TEE). Commit-with-action ER `.rpc()` 3.5 s; base settlement confirmed via `GetCommitmentSignature` + base `getSignatureStatus`. `commit_and_undelegate` ER `.rpc()` 2.6-2.75 s. VRF callback after request confirm ~707 ms (TEE, Spike D) / ~368 ms (public ER, Spike B).
   - Magic Actions CAN execute a base-layer settlement/payout atomically with the commit: `commit_toy_with_action` produced a single base v1 tx with DLP commit + `settle_action` updating a leaderboard (`SettleAction: toy_count=9 high_score=9 settle_count=1`). Direct calls are rejected by the escrow signer check (`Missing signature for public key 6GqEUavg...`). "Paid instantly" via an SPL token transfer in the same action is the same mechanism (not live-tested with tokens here; token payout logic is Spike F).
   - Failure semantics reproduced: an action error (`Unauthorized`, because base account owner was still Delegation Program on plain commit) reverted the base tx; committor retried commit-only and dropped the action. Always observe base effect and reconcile; accept both program and Delegation Program owners for committed-but-still-delegated accounts.
   - Economics (validator 2.1.3): plain commits 1-10 succeed, 11th fails `0xa0000000` at scheduling; commit-and-undelegate exempt. Delegation deposit = 3,118,080 lamports (record + metadata 1,559,040 each); undelegate cleanup charge `3,000,000 + 1,000,000*max(last_commit_id-1,0)` capped by deposit -> after 2+ commits entire deposit consumed (payer refund 0). Re-delegate payer delta -3,123,080 lamports.
5. Session keys with ER transactions -> **supported by docs + SDK/crate, not live-tested in Phase 0.** Skill `references/session-keys.md`: SessionTokenV2, seed `session_token_v2`, client `@magicblock-labs/gum-sdk`, program `session-keys = "=3.1.1"`, app must validate token expiry/target program/instruction limits; SPL token delegate approval is separate. Spike program has no session instruction; defer to Phase 2+ if UX needs fewer wallet prompts.
6. Spectator subscription to public ER state -> **public TEE accounts are readable without auth; unauth WS subscription works (verified Phase 1, 2026-12-19).**
   - `experiments/tee-public-read.ts` + `experiments/evidence/tee-public-read.json`: on `https://devnet-tee.magicblock.app`, unauthenticated `getAccountInfo(PublicRoll)` returned HTTP 200 with owner/data (120 bytes); unauthenticated `getAccountInfo(Hand)` returned `value: null`; unauthenticated WebSocket `accountSubscribe` on PublicRoll returned a subscription id (accepted).
   - Therefore the future public `Match` account (no EphemeralPermission, like PublicRoll) is expected to be readable by spectators without auth. The indexer mirrors public accounts via unauth RPC/WS and joins base settlement txs. TEE `getTransaction` logs are still redacted without auth (Phase 0 Spike D), so do not rely on ER tx logs for the public feed. If the TEE later blocks unauth public reads, use the authenticated relay fallback documented in `ARCHITECTURE.md` (service token, public accounts only, never Hand permission).
   - WebSocket vs polling latency (Phase 1, `experiments/ws-vs-poll.ts`, evidence `experiments/evidence/ws-vs-poll.json`, devnet-as, 6 ER txs): median confirmed notification via WS `signatureSubscribe` ~370 ms and `accountSubscribe` ~369 ms vs ~981 ms for 25 ms `getSignatureStatuses` polling; WS beat polling in all 6 samples (send return avg ~567 ms). Use one persistent WS connection + optimistic UI; keep polling as fallback. Copy should say "gasless, near-instant" and avoid numeric latency claims.
7. Cleanest asset standard for minting at settlement and marketplace escrow -> **SPL Token, 0 decimals, supply 1 per item** (verified Spike F).
   - One PDA mint per (draw, index) with PDA mint authority; claim_pack creates mint + owner ATA + mints 1; status guard makes claim idempotent (second claim fails 6006, mints nothing).
   - Wallet visibility via standard SPL token accounts; Solana FM HTTP 200; explorer.solana.com rate-limited automated fetch (429).
   - Marketplace: list_item transfers token to listing-owned ATA (escrow); buy_item pays seller in lamports and transfers escrow -> buyer ATA atomically via listing PDA signer; second buy fails ListingInactive.
   - No on-chain metadata in SPL Token; item traits stored in program PackDraw account. Metaplex Core optional later if rich metadata needed.

## Phase 5 findings (Node bot on devnet TEE, 2026-12-21)
- A server-side Node process can act as a full TEE participant using `@cupped/sdk`: `getTeeAuthForKeypair` (fetch challenge + tweetnacl sign) works outside the browser; the 30-day token stays valid for the server process; `new Connection(auth.endpoint, "confirmed")` + Anchor `Program` works for `init_hand_permission`, `request_roll`, `place_bid`, `challenge`, `claim_timeout`, `scrub_hand`, `finish_match`. Anchor `.rpc()` uses its own WS/polling confirmation and succeeded in the Phase 5 e2e.
- Polling base RPC (Match/Vault) plus unauthenticated HTTP `getAccountInfo` on the TEE public Match is sufficient for the bot loop (~550 ms tick). As in Phase 4, the TEE mirrors non-delegated base accounts, so only TEE statuses 2–7 count as live.
- The bot fetches its own Hand over the authenticated TEE connection (`getAccountInfo` on `handPda(match, botSeat)`) and only when it is the bot's turn; it never requests the human's Hand address authenticated, and public API responses contain only public state.
- At `Finished` the bot scrubs every seat's Hand (payer = bot) then submits `finish_match`; concurrent scrub/finish attempts from the human are benign races reconciled against base `Vault.settled` and the TEE Match status.
- Devnet cost observed for one bot-hosted match (bot wins): bot balance 0.500 → 0.487835186 SOL (stake 0.001 SOL + fees + hand prefund/rent net of refunds; settlement returned net 0.00195 SOL + 0.00031968 SOL rent refunds).

## Phase 6 findings (public TEE read indexing, 2026-12-21)
- The Phase 6 indexer reads the public Match account from `https://devnet-tee.magicblock.app` with a plain unauthenticated HTTP `getAccountInfo` (same public-read path verified in Phase 1). No TEE token is held by the API server or spectator browser; Hand accounts are never requested by the indexer.
- The TEE endpoint mirrors non-delegated base accounts: a base-delegated Match whose TEE status is `Delegated` (2) or higher is ER-live, while at `Open`/`Funded` the TEE returns base-like state. Old debris table #9 (base `Delegated`, TEE status 2) is reported live by the indexer as a consequence (disclosed in STATUS).
- Public `revealedDice`/`revealedCounts`/`lastRevealRound` are zero until the program's `challenge` writes the public reveal into the TEE Match; the indexer additionally enforces all-zero `revealedDice` in its allowlist API serializer while `lastRevealRound === 0`. The base Match stays `Finished` (6) after settlement and `Vault.settled` on base is the authoritative settlement flag (as in Phase 3–5).
- Polling the base RPC (`Config` + `getMultipleAccountsInfo` for ~40 Match/Vault pairs) plus unauth TEE Match reads for unsettled delegated matches every 1 s was stable in the Phase 6 e2e (heavier than the bot's single-match loop, but well within devnet limits; TEE reads are only issued for candidate live matches).

## Phase 8 findings (cosmetics at the table, 2026-12-22)
- `PlayerProfile` is created lazily via Anchor `init_if_needed` inside `equip`; on devnet the PDA is 125 bytes for both wallets after equipping (verified through the SDK decoder) and stores the exact `mint`/`rarity`/`seed` copied from the Claimed `PackDraw` items. Equipping the same slot twice overwrites it; there is no unequip instruction.
- Positive equips work through the browser `/collection` buttons (`equip-item-<mint>`) for both cup and dice. Race observed during e2e development: a 5 s collection poll could resolve after the post-equip refresh and overwrite the profile card; fixed with a request sequence guard in `CollectionPage`. In the e2e, a `tsx`/esbuild `keepNames` transform injects `__name(...)` inside `page.evaluate` callbacks that declare nested named functions, which fails in the browser — keep browser-evaluated callbacks free of nested function declarations.
- Negative ownership check: wallet B's `equip` on A's Claimed `PackDraw` item using A's existing owner ATA fails Anchor `Unauthorized` (6000, `lib.rs:3198`) and leaves B's profile unchanged. Using B's own (non-existent) canonical ATA instead fails earlier with `InvalidAssetAccount`; the e2e uses A's ATA so the program's pack-owner check is actually reached.
- Public profile reads: the API indexer reads base-layer `PlayerProfile` PDAs with `getMultipleAccountsInfo` and adds `cosmetics` to the public match view; both player browsers and the wallet-less spectator browser show matching seeded SVG badges and procedural names, and the API response passes the forbidden-key audit (`hand`, `salt`, `secret`, `hiddenHand`, `handDice`) pre-challenge.
- Devnet public RPC occasionally returns an ambiguous 30 s confirmation timeout for a landed base tx during setup; the e2e now polls `getSignatureStatuses` for the reported signature before failing. (Interrupted runs left match #19 live and match #20 partially initialized on devnet; harmless test debris.) Also note Anchor event `BN` fields serialize via `BN.toJSON()` as hex strings (e.g. match #21 appears as `matchId: "15"`), so docs/consumers should convert before comparing decimal ids.

## Phase 7 findings (packs, base-layer VRF + SPL minting, 2026-12-22)
- **Base-layer VRF for packs (verified on devnet):** `request_pack_draw` uses the MagicBlock ephemeral-rollups-sdk VRF CPI `create_request_randomness_ix_const(vrf::consts::DEFAULT_QUEUE = Cuj97ggrhhidhbu39TijNVqE74xvKJ69gDervRUXAxGh, fee 500_000 lamports, PROGRAM_IDENTITY)` with Anchor `#[vrf_callback]` `pack_vrf_callback`; `PackDraw` goes Pending (0) → Drawn (1) when the callback lands (observed well within the 120 s client wait in `npm run e2e:phase7`), then `claim_pack` moves it to Claimed (2). The callback writes 32-byte randomness into the public `PackDraw` and derives items via Rust `draw_pack_with_odds` using the on-chain `PackConfig.odds` table — the same table the UI reads for its odds strip.
- **SPL item minting inside `claim_pack` (verified on devnet):** program PDA `[b"mint_authority"]` signs `initialize_mint2` (0 decimals, PDA mint authority), creates the owner's ATA via Associated Token Program CPI, and `mint_to` 1 unit per item for `[b"item_mint", pack_draw, index]` mints; observed mint accounts are 82-byte SPL Mints with supply 1/decimals 0, owner ATAs are 165-byte TokenAccounts with amount 1 and appear in `getTokenAccountsByOwner` for the winner wallet. Second `claim_pack` fails `InvalidPackStatus` (6051) before any CPI, leaving `Collection.totalMinted` and all mint supplies unchanged.
- **Anchor `#[vrf_callback]` / program identity guard:** a direct `pack_vrf_callback` call is rejected by the program's VRF-program signer check (covered in Anchor tests); in local Anchor tests `request_pack_draw` cannot be exercised because the `vrf_program` account must be executable, so tests use the `test-harness`-only `test_draw_pack` to reach Drawn. Production IDL (29 instructions) contains no test instructions.
- **RPC note:** devnet `getTransaction` for the Magic Action settlement tx returned a version-1 transaction and needed `maxSupportedTransactionVersion: 1` in `@solana/web3.js` `getTransaction`.
- **Explorer:** `explorer.solana.com/address/<mint>?cluster=devnet` still answered HTTP 429 to automated fetches; mint accounts were verified directly on devnet RPC and UI links use canonical devnet URLs.
