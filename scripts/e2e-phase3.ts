// Phase 3 devnet end-to-end: delegated ER game logic on the Private ER (TEE).
//
// Flow (docs/ROADMAP.md Phase 3, docs/ARCHITECTURE.md, docs/DECISIONS.md):
//  1. Initialize/update Config on devnet (long emergency timeout, treasury keypair).
//  2. Base layer: create 2-player match, join, init Hands, delegate Hands, start_match,
//     delegate Match to the pinned TEE validator.
//  3. TEE: each owner creates their ER-local private EphemeralPermission; negative read tests
//     (opponent-authenticated and unauthenticated read of the other Hand return null).
//  4. TEE: request_roll (VRF), poll for callback; verify commitments via shared SHA-256,
//     hidden dice/salt never appear in public Match state or roll events; owner reads own Hand.
//  5. TEE: loop place_bid + challenge rounds with real VRF until the match finishes; verify
//     public reveal fields/events and cleared commitments.
//  6. TEE: scrub every Hand (zero dice/salt/round + close permission), finish_match terminal
//     commit-and-undelegate with settle_match_action Magic Action.
//  7. Base layer: GetCommitmentSignature -> settlement tx; verify base Hands are zeroed,
//     Vault settled, payouts/fee match tx balance deltas, second settle rejected.
//  8. Delegated-path emergency_refund: second match delegated then refunded from Vault only
//     after timeout=0 (delegated base Match path), then restore config timeout.
//
// Env: SOLANA_RPC_ENDPOINT (devnet), SOLANA_KEYPAIR (main wallet = admin/host).
// Keypairs for opponent/treasury persist under keys/e2e-*.json (gitignored).

import anchor, { AnchorProvider, BN, Program } from "@coral-xyz/anchor";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import {
  GetCommitmentSignature,
  MAGIC_CONTEXT_ID,
  MAGIC_PROGRAM_ID,
  PERMISSION_PROGRAM_ID,
  EPHEMERAL_VAULT_ID,
  getAuthToken,
} from "@magicblock-labs/ephemeral-rollups-sdk";
import nacl from "tweetnacl";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";

import {
  ACCOUNT_SIZES,
  REPO_ROOT,
  baseRpcUrl,
  defaultMainWalletPath,
  expandHome,
  loadKeypairFile,
  makeConnection,
  env,
} from "./lib/devnet.ts";

const PROGRAM_ID = new PublicKey(
  env("CUPPED_PROGRAM_ID", "G6vasp6BiBnCAeMSeZaCp6icRRA6jefhHh3rcsVaKpRS"),
);
const TEE_FQDN = env("ER_TEE_DEVNET", "https://devnet-tee.magicblock.app").replace(/\/+$/, "");
const DELEGATION_PROGRAM_ID = new PublicKey(
  "DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh",
);
const DEFAULT_EPHEMERAL_QUEUE = new PublicKey(
  "5hBR571xnXppuCPveTrctfTU7tJLSN94nq7kv7FRK5Tc",
);

const CONFIG_SEED = Buffer.from("config");
const MATCH_SEED = Buffer.from("match");
const VAULT_SEED = Buffer.from("vault");
const HAND_SEED = Buffer.from("hand");
const PERMISSION_SEED = Buffer.from("permission:");

const STATUS = {
  OPEN: 0,
  FUNDED: 1,
  DELEGATED: 2,
  AWAITING_ROLL: 3,
  IN_ROUND: 4,
  REVEALING: 5,
  FINISHED: 6,
  SETTLED: 7,
  CANCELLED: 8,
} as const;

const FEE_BPS = 250;
const TURN_SECONDS = 20;
const MIN_STAKE = 1_000_000n;
const MAX_STAKE = 1_000_000_000n;
const STARTING_DICE = 5;
const START_DICE_MAX = 5;
const MAX_SEATS = 6;
const MAIN_EMERGENCY_TIMEOUT = 86400n;

const idl = JSON.parse(
  fs.readFileSync(`${REPO_ROOT}/target/idl/cupped.json`, "utf8"),
);
assert.equal(idl.address, PROGRAM_ID.toBase58(), "IDL address must match program id");
assert.ok(
  !idl.instructions.some((ix: any) => ix.name === "test_set_round" || ix.name === "test_finish_match"),
  "production IDL must not contain test-only instructions",
);

const [configPda] = PublicKey.findProgramAddressSync([CONFIG_SEED], PROGRAM_ID);

function u64Le(value: bigint | number): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(value));
  return b;
}

function matchPdaFor(id: bigint | number): PublicKey {
  return PublicKey.findProgramAddressSync([MATCH_SEED, u64Le(id)], PROGRAM_ID)[0];
}

function vaultPdaFor(matchPda: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [VAULT_SEED, matchPda.toBuffer()],
    PROGRAM_ID,
  )[0];
}

function handPdaFor(matchPda: PublicKey, seat: number): PublicKey {
  return PublicKey.findProgramAddressSync(
    [HAND_SEED, matchPda.toBuffer(), Buffer.from([seat])],
    PROGRAM_ID,
  )[0];
}

function permissionPdaFor(handPda: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [PERMISSION_SEED, handPda.toBuffer()],
    PERMISSION_PROGRAM_ID,
  )[0];
}

function handCommitment(dice: number[], round: bigint | number, seat: number, salt: Buffer): Buffer {
  const padded = Buffer.alloc(START_DICE_MAX);
  dice.forEach((die, i) => {
    padded[i] = die;
  });
  return createHash("sha256")
    .update(padded)
    .update(u64Le(round))
    .update(Buffer.from([seat]))
    .update(salt)
    .digest();
}

const num = (v: any): number =>
  typeof v === "bigint" ? Number(v) : typeof v === "number" ? v : v.toNumber();

function anchorWallet(kp: Keypair) {
  return {
    publicKey: kp.publicKey,
    payer: kp,
    signTransaction: async (tx: any) => {
      // partialSign preserves any extra signers already attached by the caller.
      if (tx.partialSign) tx.partialSign(kp);
      else tx.sign(kp);
      return tx;
    },
    signAllTransactions: async (txs: any[]) => {
      for (const tx of txs) {
        if (tx.partialSign) tx.partialSign(kp);
        else tx.sign(kp);
      }
      return txs;
    },
  };
}

function makeProgram(connection: Connection, kp: Keypair): { program: any; provider: AnchorProvider } {
  const wallet = anchorWallet(kp);
  const provider = new AnchorProvider(connection, wallet as any, {
    commitment: "confirmed",
    preflightCommitment: "confirmed",
  });
  const program: any = new Program(idl, provider);
  return { program, provider };
}

async function getTeeAuth(kp: Keypair) {
  const { token, expiresAt } = await getAuthToken(
    TEE_FQDN,
    kp.publicKey,
    async (message: Uint8Array) => Promise.resolve(nacl.sign.detached(message, kp.secretKey)),
  );
  const endpoint = `${TEE_FQDN}?token=${encodeURIComponent(token)}`;
  return { token, expiresAt, endpoint };
}

async function rawRpc(url: string, method: string, params: any[]) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { httpStatus: res.status, ok: res.ok, json, text };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false>,
  opts: { timeoutMs?: number; intervalMs?: number; label?: string } = {},
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 90_000;
  const intervalMs = opts.intervalMs ?? 500;
  const start = Date.now();
  let lastErr: any = null;
  while (Date.now() - start < timeoutMs) {
    try {
      const v = await fn();
      if (v) return v as T;
    } catch (e) {
      lastErr = e;
    }
    await sleep(intervalMs);
  }
  throw new Error(
    `Timeout waiting for ${opts.label ?? "condition"} after ${timeoutMs}ms` +
      (lastErr ? ` (last error: ${errString(lastErr)})` : ""),
  );
}

function errString(e: any): string {
  if (!e) return String(e);
  const parts = [e.message ?? String(e)];
  if (e.logs) parts.push(`logs: ${JSON.stringify(e.logs)}`);
  if (e.code) parts.push(`code: ${e.code}`);
  return parts.join(" | ");
}

async function measure<T>(fn: () => Promise<T>): Promise<{ ms: number; value: T }> {
  const t0 = performance.now();
  const value = await fn();
  return { ms: Math.round(performance.now() - t0), value };
}

function loadOrCreateKeypair(name: string): Keypair {
  const dir = `${REPO_ROOT}/keys`;
  fs.mkdirSync(dir, { recursive: true });
  const file = `${dir}/${name}-keypair.json`;
  if (fs.existsSync(file)) {
    return loadKeypairFile(file);
  }
  const kp = Keypair.generate();
  fs.writeFileSync(file, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
  return kp;
}

async function ensureLamports(
  connection: Connection,
  payer: Keypair,
  recipient: PublicKey,
  minLamports: bigint,
): Promise<string | null> {
  const bal = BigInt(await connection.getBalance(recipient, "confirmed"));
  if (bal >= minLamports) return null;
  const need = minLamports - bal;
  const tx = new Transaction().add(
    SystemProgram.transfer({
      fromPubkey: payer.publicKey,
      toPubkey: recipient,
      lamports: need,
    }),
  );
  return sendAndConfirmTransaction(connection, tx, [payer], { commitment: "confirmed" });
}

async function waitForBaseOwner(
  connection: Connection,
  account: PublicKey,
  owner: PublicKey,
  label: string,
): Promise<void> {
  await waitFor(
    async () => {
      const info = await connection.getAccountInfo(account, "confirmed");
      return info && info.owner.equals(owner) ? info : null;
    },
    { timeoutMs: 60_000, intervalMs: 750, label },
  );
}

async function waitForTeeAccount(
  connection: Connection,
  account: PublicKey,
  label: string,
  owner: PublicKey = PROGRAM_ID,
): Promise<void> {
  await waitFor(
    async () => {
      const info = await connection.getAccountInfo(account, "confirmed");
      return info && info.owner.equals(owner) ? info : null;
    },
    { timeoutMs: 60_000, intervalMs: 750, label },
  );
}

function remaining(pubkeys: PublicKey[], isWritable = true) {
  return pubkeys.map((pubkey) => ({ pubkey, isWritable, isSigner: false }));
}

function decodedEvents(logs: string[]): any[] {
  const out: any[] = [];
  for (const line of logs) {
    const marker = "Program data: ";
    const i = line.indexOf(marker);
    if (i < 0) continue;
    try {
      // Decode with the base program coder passed in via closure (set below).
      const decoded = (globalThis as any).__cuppedCoder.events.decode(
        line.slice(i + marker.length).trim(),
      );
      if (decoded) out.push(decoded);
    } catch {
      // ignore non-event program data
    }
  }
  return out;
}

async function getBaseTx(connection: Connection, sig: string): Promise<any> {
  return waitFor(
    async () => {
      const tx = await connection.getTransaction(sig, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: 1,
      });
      return tx ?? null;
    },
    { timeoutMs: 30_000, intervalMs: 500, label: `base tx ${sig}` },
  );
}

function keyToString(k: any): string {
  if (typeof k === "string") return k;
  if (k && typeof k.toBase58 === "function") return k.toBase58();
  if (k && typeof k.pubkey === "string") return k.pubkey;
  return String(k);
}

function txAccountKeys(tx: any): string[] {
  const msg = tx.transaction.message;
  const staticKeys: any[] = msg.staticAccountKeys ?? msg.accountKeys ?? [];
  const keys = staticKeys.map(keyToString);
  const loaded = tx.meta?.loadedAddresses;
  if (loaded) {
    for (const k of loaded.writable ?? []) keys.push(keyToString(k));
    for (const k of loaded.readonly ?? []) keys.push(keyToString(k));
  }
  return keys;
}

function txAccountDeltas(tx: any): Record<string, { pre: number; post: number; delta: number }> {
  const keys = txAccountKeys(tx);
  const pre: number[] = tx.meta?.preBalances ?? [];
  const post: number[] = tx.meta?.postBalances ?? [];
  const out: Record<string, { pre: number; post: number; delta: number }> = {};
  keys.forEach((key, i) => {
    out[key] = { pre: pre[i] ?? 0, post: post[i] ?? 0, delta: (post[i] ?? 0) - (pre[i] ?? 0) };
  });
  return out;
}

// ---------------------------------------------------------------------------

async function main() {
  const mainWallet = loadKeypairFile(expandHome(defaultMainWalletPath()));
  const opponent = loadOrCreateKeypair("e2e-opponent");
  const treasury = loadOrCreateKeypair("e2e-treasury");

  const baseConn = makeConnection(baseRpcUrl());
  const base = makeProgram(baseConn, mainWallet);
  (globalThis as any).__cuppedCoder = base.program.coder;

  const evidence: any = {
    phase: 3,
    startedAt: new Date().toISOString(),
    baseRpc: baseRpcUrl(),
    teeFqdn: TEE_FQDN,
    programId: PROGRAM_ID.toBase58(),
    configPda: configPda.toBase58(),
    adminHost: mainWallet.publicKey.toBase58(),
    opponent: opponent.publicKey.toBase58(),
    treasury: treasury.publicKey.toBase58(),
    steps: [],
    tx: {},
    privacy: {},
    result: null,
  };
  const step = (name: string, data: any = {}) => {
    evidence.steps.push({ name, at: new Date().toISOString(), ...data });
    console.log(`[phase3] ${name}`, JSON.stringify(data).slice(0, 500));
  };
  const save = () => {
    const file = `${REPO_ROOT}/evidence/phase3-e2e.json`;
    fs.mkdirSync(`${REPO_ROOT}/evidence`, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(evidence, null, 2));
    return file;
  };

  // Funding: opponent needs several base tx fees + stake; treasury only receives fee.
  const fundSig = await ensureLamports(
    baseConn,
    mainWallet,
    opponent.publicKey,
    BigInt(0.05 * LAMPORTS_PER_SOL),
  );
  if (fundSig) step("fund_opponent", { sig: fundSig });
  await ensureLamports(baseConn, mainWallet, treasury.publicKey, BigInt(0.001 * LAMPORTS_PER_SOL));
  evidence.startBalances = {
    adminHost: await baseConn.getBalance(mainWallet.publicKey, "confirmed"),
    opponent: await baseConn.getBalance(opponent.publicKey, "confirmed"),
    treasury: await baseConn.getBalance(treasury.publicKey, "confirmed"),
  };
  step("start_balances", evidence.startBalances);

  // 1. Config: initialize if absent, otherwise update (admin = main wallet).
  const configArgs = (emergencyTimeout: bigint) =>
    [
      FEE_BPS,
      new BN(TURN_SECONDS),
      new BN(MIN_STAKE.toString()),
      new BN(MAX_STAKE.toString()),
      6,
      STARTING_DICE,
      new BN(emergencyTimeout.toString()),
      treasury.publicKey,
    ] as const;
  const configExists = await baseConn.getAccountInfo(configPda, "confirmed");
  if (!configExists) {
    const args = configArgs(MAIN_EMERGENCY_TIMEOUT);
    const r = await measure(() =>
      base.program.methods
        .initializeConfig(...args)
        .accounts({
          admin: mainWallet.publicKey,
          config: configPda,
          systemProgram: SystemProgram.programId,
        })
        .rpc(),
    );
    evidence.tx.initializeConfig = r.value;
    step("initialize_config", { sig: r.value, ms: r.ms });
  } else {
    const cfg = await base.program.account.config.fetch(configPda);
    assert.equal(cfg.admin.toBase58(), mainWallet.publicKey.toBase58(), "config admin mismatch");
    const args = configArgs(MAIN_EMERGENCY_TIMEOUT);
    const r = await measure(() =>
      base.program.methods
        .updateConfig(...args)
        .accounts({ admin: mainWallet.publicKey, config: configPda })
        .rpc(),
    );
    evidence.tx.updateConfig = r.value;
    step("update_config", { sig: r.value, ms: r.ms });
  }
  const cfg = await base.program.account.config.fetch(configPda);
  evidence.config = {
    admin: cfg.admin.toBase58(),
    treasury: cfg.treasury.toBase58(),
    feeBps: cfg.feeBps,
    turnSeconds: num(cfg.turnSeconds),
    minStake: cfg.minStake.toString(),
    maxStake: cfg.maxStake.toString(),
    maxPlayersCap: cfg.maxPlayersCap,
    startingDice: cfg.startingDice,
    emergencyTimeoutSeconds: num(cfg.emergencyTimeoutSeconds),
    nextMatchId: cfg.nextMatchId.toString(),
  };
  assert.equal(cfg.emergencyTimeoutSeconds.toString(), MAIN_EMERGENCY_TIMEOUT.toString());

  // 2. Base setup for the main 2-player match.
  const stake = MIN_STAKE;
  const matchId = BigInt(cfg.nextMatchId.toString());
  const matchPda = matchPdaFor(matchId);
  const vaultPda = vaultPdaFor(matchPda);
  const hand0 = handPdaFor(matchPda, 0);
  const hand1 = handPdaFor(matchPda, 1);
  const perm0 = permissionPdaFor(hand0);
  const perm1 = permissionPdaFor(hand1);
  const players = [mainWallet, opponent];
  evidence.match = {
    id: matchId.toString(),
    pda: matchPda.toBase58(),
    vault: vaultPda.toBase58(),
    hands: [hand0.toBase58(), hand1.toBase58()],
    permissions: [perm0.toBase58(), perm1.toBase58()],
    stake: stake.toString(),
  };

  const createSig = await base.program.methods
    .createMatch(new BN(stake.toString()), 2, 0)
    .accounts({
      host: mainWallet.publicKey,
      config: configPda,
      matchAccount: matchPda,
      vault: vaultPda,
      systemProgram: SystemProgram.programId,
    })
    .rpc();
  evidence.tx.createMatch = createSig;
  step("create_match", { sig: createSig, matchId: matchId.toString() });

  const joinSig = await base.program.methods
    .joinMatch()
    .accounts({
      player: opponent.publicKey,
      matchAccount: matchPda,
      vault: vaultPda,
      systemProgram: SystemProgram.programId,
    })
    .signers([opponent])
    .rpc();
  evidence.tx.joinMatch = joinSig;
  step("join_match", { sig: joinSig });

  for (const seat of [0, 1]) {
    const sig = await base.program.methods
      .initHand(seat)
      .accounts({
        payer: mainWallet.publicKey,
        matchAccount: matchPda,
        hand: handPdaFor(matchPda, seat),
        systemProgram: SystemProgram.programId,
      })
      .rpc();
    evidence.tx[`initHand${seat}`] = sig;
    step("init_hand", { seat, sig });
  }
  // Init Hand prefunds permission rent: rent(8+95) + rent(EphemeralPermission::size_of(1)=101).
  const hand0Info = await baseConn.getAccountInfo(hand0, "confirmed");
  const baseHandRent = BigInt(await baseConn.getMinimumBalanceForRentExemption(8 + 95));
  const expectedPermissionRent = BigInt((101 + 60) * 32);
  evidence.handPrefund = {
    lamports: hand0Info?.lamports ?? 0,
    expectedBaseRent: baseHandRent.toString(),
    expectedPermissionRent: expectedPermissionRent.toString(),
  };
  assert.equal(BigInt(hand0Info!.lamports), baseHandRent + expectedPermissionRent);

  for (const seat of [0, 1]) {
    const sig = await base.program.methods
      .delegateHand(seat)
      .accounts({
        host: mainWallet.publicKey,
        matchAccount: matchPda,
        hand: handPdaFor(matchPda, seat),
      })
      .rpc();
    evidence.tx[`delegateHand${seat}`] = sig;
    step("delegate_hand", { seat, sig });
    await waitForBaseOwner(baseConn, handPdaFor(matchPda, seat), DELEGATION_PROGRAM_ID, `hand${seat} delegated`);
  }

  const startSig = await base.program.methods
    .startMatch()
    .accounts({ host: mainWallet.publicKey, matchAccount: matchPda })
    .remainingAccounts(remaining([hand0, hand1], true))
    .rpc();
  evidence.tx.startMatch = startSig;
  step("start_match", { sig: startSig });

  const delegateMatchSig = await base.program.methods
    .delegateMatch(new BN(matchId.toString()))
    .accounts({ host: mainWallet.publicKey, matchAccount: matchPda })
    .rpc();
  evidence.tx.delegateMatch = delegateMatchSig;
  step("delegate_match", { sig: delegateMatchSig });
  await waitForBaseOwner(baseConn, matchPda, DELEGATION_PROGRAM_ID, "match delegated");
  const baseMatchDelegated = await baseConn.getAccountInfo(matchPda, "confirmed");
  evidence.delegation = {
    baseMatchOwner: baseMatchDelegated?.owner.toBase58(),
    baseMatchLamports: baseMatchDelegated?.lamports,
    baseHandOwners: [
      (await baseConn.getAccountInfo(hand0, "confirmed"))?.owner.toBase58(),
      (await baseConn.getAccountInfo(hand1, "confirmed"))?.owner.toBase58(),
    ],
  };
  step("delegated_on_base", evidence.delegation);

  // 3. TEE auth for both wallets; build TEE programs.
  const hostAuth = await getTeeAuth(mainWallet);
  const oppAuth = await getTeeAuth(opponent);
  evidence.teeAuth = {
    host: { endpoint: hostAuth.endpoint.replace(/token=[^&]+/, "token=<redacted>"), expiresAt: hostAuth.expiresAt, tokenDiffers: hostAuth.token !== oppAuth.token },
    opponent: { endpoint: oppAuth.endpoint.replace(/token=[^&]+/, "token=<redacted>"), expiresAt: oppAuth.expiresAt },
  };
  const hostTeeConn = new Connection(hostAuth.endpoint, "confirmed");
  const oppTeeConn = new Connection(oppAuth.endpoint, "confirmed");
  const hostTee = makeProgram(hostTeeConn, mainWallet);
  const oppTee = makeProgram(oppTeeConn, opponent);

  await waitForTeeAccount(hostTeeConn, matchPda, "TEE serves Match");
  await waitForTeeAccount(hostTeeConn, hand0, "TEE serves Hand 0");
  // Before permissions, TEE accounts are public; wait for opponent Hand too.
  await waitForTeeAccount(oppTeeConn, hand1, "TEE serves Hand 1");

  // Public Match read unauthenticated on TEE (spectator/indexer requirement).
  const unauthMatch = await rawRpc(TEE_FQDN, "getAccountInfo", [
    matchPda.toBase58(),
    { encoding: "base64", commitment: "confirmed" },
  ]);
  evidence.teePublicRead = {
    httpStatus: unauthMatch.httpStatus,
    hasValue: !!unauthMatch.json?.result?.value,
    owner: unauthMatch.json?.result?.value?.owner ?? null,
    dataLen: unauthMatch.json?.result?.value?.data?.[0]
      ? Buffer.from(unauthMatch.json.result.value.data[0], "base64").length
      : null,
  };
  step("tee_public_match_read", evidence.teePublicRead);
  assert.equal(evidence.teePublicRead.hasValue, true, "public Match must be readable unauth on TEE");

  // 3b. Each owner creates their private ER-local permission on the TEE.
  for (const seat of [0, 1]) {
    const actor = seat === 0 ? mainWallet : opponent;
    const tee = seat === 0 ? hostTee : oppTee;
    const hand = handPdaFor(matchPda, seat);
    const permission = permissionPdaFor(hand);
    const r = await measure(() =>
      tee.program.methods
        .initHandPermission(seat)
        .accounts({
          owner: actor.publicKey,
          matchAccount: matchPda,
          hand,
          permission,
          permissionProgram: PERMISSION_PROGRAM_ID,
          ephemeralVault: EPHEMERAL_VAULT_ID,
          magicProgram: MAGIC_PROGRAM_ID,
        })
        .rpc(),
    );
    evidence.tx[`initHandPermission${seat}`] = r.value;
    step("init_hand_permission", { seat, sig: r.value, ms: r.ms });
  }

  // Inspect permission accounts on TEE as owner.
  const perm0Read = await rawRpc(hostAuth.endpoint, "getAccountInfo", [
    perm0.toBase58(),
    { encoding: "base64", commitment: "confirmed" },
  ]);
  const perm0DataB64 = perm0Read.json?.result?.value?.data?.[0];
  assert.ok(perm0DataB64, "owner must read its permission account on TEE");
  const perm0Data = Buffer.from(perm0DataB64, "base64");
  evidence.permissionLayout = {
    owner: perm0Read.json?.result?.value?.owner,
    lamports: perm0Read.json?.result?.value?.lamports,
    dataLen: perm0Data.length,
    disc: perm0Data[0],
    bump: perm0Data[1],
    permissionedAccount: new PublicKey(perm0Data.subarray(2, 34)).toBase58(),
    isPrivate: perm0Data[34] === 1,
    members: Array.from({ length: Math.floor((perm0Data.length - 35) / 33) }, (_, i) => {
      const off = 35 + i * 33;
      return {
        flags: perm0Data[off],
        pubkey: new PublicKey(perm0Data.subarray(off + 1, off + 33)).toBase58(),
      };
    }),
  };
  step("permission_layout", evidence.permissionLayout);
  assert.equal(evidence.permissionLayout.dataLen, 101);
  assert.equal(evidence.permissionLayout.isPrivate, true);
  assert.equal(evidence.permissionLayout.permissionedAccount, hand0.toBase58());
  assert.ok(
    evidence.permissionLayout.members.some(
      (m: any) => m.pubkey === mainWallet.publicKey.toBase58() && (m.flags & 14) === 14,
    ),
    "owner must be a member with logs/message/balances read flags",
  );

  // Negative reads BEFORE roll (permissions are private now): opponent-auth + unauth.
  const negPre = {
    oppReadsHostHandViaAnchor: null as any,
    oppRawHostHand: null as any,
    unauthRawHostHand: null as any,
    hostRawOppHand: null as any,
    unauthRawOppHand: null as any,
  };
  try {
    const h = await oppTee.program.account.hand.fetch(hand0);
    negPre.oppReadsHostHandViaAnchor = { success: true, dice: Array.from(h.dice) };
  } catch (e) {
    negPre.oppReadsHostHandViaAnchor = { success: false, error: errString(e).slice(0, 300) };
  }
  const oppRaw0 = await rawRpc(oppAuth.endpoint, "getAccountInfo", [
    hand0.toBase58(),
    { encoding: "base64", commitment: "confirmed" },
  ]);
  negPre.oppRawHostHand = { value: oppRaw0.json?.result?.value ?? null, error: oppRaw0.json?.error ?? null };
  const unauth0 = await rawRpc(TEE_FQDN, "getAccountInfo", [
    hand0.toBase58(),
    { encoding: "base64", commitment: "confirmed" },
  ]);
  negPre.unauthRawHostHand = { value: unauth0.json?.result?.value ?? null, error: unauth0.json?.error ?? null };
  const hostRaw1 = await rawRpc(hostAuth.endpoint, "getAccountInfo", [
    hand1.toBase58(),
    { encoding: "base64", commitment: "confirmed" },
  ]);
  negPre.hostRawOppHand = { value: hostRaw1.json?.result?.value ?? null, error: hostRaw1.json?.error ?? null };
  const unauth1 = await rawRpc(TEE_FQDN, "getAccountInfo", [
    hand1.toBase58(),
    { encoding: "base64", commitment: "confirmed" },
  ]);
  negPre.unauthRawOppHand = { value: unauth1.json?.result?.value ?? null, error: unauth1.json?.error ?? null };
  evidence.privacy.preRoll = negPre;
  assert.equal(negPre.oppReadsHostHandViaAnchor.success, false, "opponent must not read host Hand");
  assert.equal(negPre.oppRawHostHand.value, null, "opponent RPC must not see host Hand");
  assert.equal(negPre.unauthRawHostHand.value, null, "unauth RPC must not see host Hand");
  assert.equal(negPre.hostRawOppHand.value, null, "host must not see opponent Hand");
  assert.equal(negPre.unauthRawOppHand.value, null, "unauth RPC must not see opponent Hand");
  step("privacy_negative_pre_roll", { ok: true });

  // 4 + 5. Play rounds: request roll -> poll callback -> read private hands -> bid -> challenge.
  const roundLogs: any[] = [];
  let finalMatch: any = null;
  let allHiddenSalts: Buffer[] = [];
  let allRoundDice: number[][] = [];

  async function requestAndAwaitRoll(current: any): Promise<any> {
    const requestedRound = num(current.round) + 1;
    const nonce = num(current.vrfNonce) + 1;
    const r = await measure(() =>
      hostTee.program.methods
        .requestRoll()
        .accounts({ payer: mainWallet.publicKey, matchAccount: matchPda })
        .remainingAccounts(
          remaining([hand0, hand1, perm0, perm1], true),
        )
        .rpc(),
    );
    step("request_roll", { round: requestedRound, nonce, sig: r.value, ms: r.ms });
    const fulfilled = await waitFor(
      async () => {
        const m = await hostTee.program.account.match.fetch(matchPda);
        if (
          num(m.round) === requestedRound &&
          num(m.vrfNonce) === nonce &&
          m.vrfPending === false &&
          m.status === STATUS.IN_ROUND
        ) {
          return m;
        }
        return null;
      },
      { timeoutMs: 90_000, intervalMs: 500, label: `VRF roll round ${requestedRound}` },
    );
    return { match: fulfilled, sig: r.value, requestedRound, nonce };
  }

  async function readPrivateHands(roundMatch: any, round: number): Promise<{ hands: any[]; dice: number[][]; salts: Buffer[] }> {
    const h0 = await hostTee.program.account.hand.fetch(hand0);
    const h1 = await oppTee.program.account.hand.fetch(hand1);
    const hands = [h0, h1];
    const dice: number[][] = [];
    const salts: Buffer[] = [];
    for (let seat = 0; seat < 2; seat++) {
      const h = hands[seat];
      const diceCount = num(roundMatch.diceCount[seat]);
      const fullDice = Array.from(h.dice as number[]);
      const active = fullDice.slice(0, diceCount);
      const rest = fullDice.slice(diceCount);
      assert.equal(num(h.round), round, `hand ${seat} round`);
      assert.equal(h.seat, seat);
      assert.equal(h.owner.toBase58(), players[seat]!.publicKey.toBase58());
      assert.ok(active.every((d) => d >= 1 && d <= 6), `seat ${seat} dice bounds`);
      assert.ok(rest.every((d) => d === 0), `seat ${seat} inactive dice zeroed`);
      const salt = Buffer.from(h.salt as number[]);
      assert.equal(salt.length, 16);
      assert.ok(salt.some((b) => b !== 0), "salt nonzero");
      const expectedCommitment = handCommitment(active, round, seat, salt);
      assert.deepEqual(
        Buffer.from(roundMatch.commitments[seat] as number[]),
        expectedCommitment,
        `seat ${seat} commitment mismatch`,
      );
      dice.push(active);
      salts.push(salt);
    }
    // Negative reads on live hands (after roll): opponent must not read host Hand, etc.
    let oppReadDenied = false;
    try {
      const leaked = await oppTee.program.account.hand.fetch(hand0);
      oppReadDenied = false;
      evidence.privacy.leak = Array.from(leaked.dice);
    } catch {
      oppReadDenied = true;
    }
    assert.equal(oppReadDenied, true, "opponent read of host Hand must remain denied");
    const unauthH0 = await rawRpc(TEE_FQDN, "getAccountInfo", [
      hand0.toBase58(),
      { encoding: "base64", commitment: "confirmed" },
    ]);
    assert.equal(unauthH0.json?.result?.value ?? null, null, "unauth Hand read must be null");
    // Public Match unauth read: has value, and no hidden salt bytes inside its data.
    const pubMatch = await rawRpc(TEE_FQDN, "getAccountInfo", [
      matchPda.toBase58(),
      { encoding: "base64", commitment: "confirmed" },
    ]);
    const matchDataB64 = pubMatch.json?.result?.value?.data?.[0];
    assert.ok(matchDataB64, "public Match must remain readable unauth during play");
    const matchData = Buffer.from(matchDataB64, "base64");
    for (const seat of [0, 1]) {
      assert.equal(
        matchData.includes(salts[seat]!),
        false,
        `public Match leaked seat ${seat} salt before reveal`,
      );
    }
    return { hands, dice, salts };
  }

  let current = await hostTee.program.account.match.fetch(matchPda);
  assert.equal(current.status, STATUS.DELEGATED, "expected Match Delegated after delegation");
  assert.equal(num(current.round), 0);
  const firstRoll = await requestAndAwaitRoll(current);
  current = firstRoll.match;
  evidence.rolls = [{ round: firstRoll.requestedRound, nonce: firstRoll.nonce, sig: firstRoll.sig }];

  let guard = 0;
  while (current.status !== STATUS.FINISHED) {
    if (++guard > 12) throw new Error("too many rounds in e2e loop");
    const round = num(current.round);
    const handRead = await readPrivateHands(current, round);
    allHiddenSalts = allHiddenSalts.concat(handRead.salts);
    allRoundDice.push(handRead.dice.flat());
    const activeSeats = [0, 1].filter((s) => current.active[s]);
    assert.equal(activeSeats.length, 2, "both seats active before finish");

    // Verify public reveal fields only after challenge; before challenge reveal log is prior round.
    const bidsBefore = num(current.bidsInRound);
    assert.equal(bidsBefore, 0);
    assert.equal(current.standingBidQty, 0);

    const bidderSeat = num(current.turnSeat);
    assert.ok(activeSeats.includes(bidderSeat));
    const bidder = players[bidderSeat]!;
    const bidderTee = bidderSeat === 0 ? hostTee : oppTee;
    const bidQty = 1;
    const bidFace = 1;
    await bidderTee.program.methods
      .placeBid(bidQty, bidFace)
      .accounts({ player: bidder.publicKey, matchAccount: matchPda })
      .rpc();
    current = await hostTee.program.account.match.fetch(matchPda);
    assert.equal(current.standingBidQty, bidQty);
    assert.equal(current.standingBidFace, bidFace);
    assert.equal(num(current.bidSeat), bidderSeat);
    assert.equal(num(current.bidsInRound), 1);
    const challengerSeat = num(current.turnSeat);
    assert.notEqual(challengerSeat, bidderSeat);
    assert.ok(activeSeats.includes(challengerSeat));
    const challenger = players[challengerSeat]!;
    const challengerTee = challengerSeat === 0 ? hostTee : oppTee;

    // Actual count of the bid face across active hands (computed from owner reads before reveal).
    const actualCount = handRead.dice.flat().filter((d) => d === bidFace).length;
    const bidderWins = actualCount >= bidQty;
    const expectedLoser = bidderWins ? challengerSeat : bidderSeat;

    const challengeRun = await measure(() =>
      challengerTee.program.methods
        .challenge()
        .accounts({ player: challenger.publicKey, matchAccount: matchPda })
        .remainingAccounts(remaining([hand0, hand1], true))
        .rpc(),
    );
    const matchAfterChallenge = await hostTee.program.account.match.fetch(matchPda);
    assert.equal(num(matchAfterChallenge.lastRevealRound), round);
    assert.equal(matchAfterChallenge.lastBidQty, bidQty);
    assert.equal(matchAfterChallenge.lastBidFace, bidFace);
    assert.equal(matchAfterChallenge.lastActualCount, actualCount);
    assert.equal(matchAfterChallenge.lastBidderWins, bidderWins);
    assert.equal(num(matchAfterChallenge.lastLoserSeat), expectedLoser);
    for (let s = 0; s < 2; s++) {
      assert.deepEqual(
        Array.from(matchAfterChallenge.revealedDice[s] as number[]).slice(0, handRead.dice[s]!.length),
        handRead.dice[s]!,
        `revealedDice seat ${s}`,
      );
      assert.ok(
        Array.from(matchAfterChallenge.revealedDice[s] as number[])
          .slice(handRead.dice[s]!.length)
          .every((d) => d === 0),
        `revealedDice padding seat ${s}`,
      );
    }
    const expectedCounts = new Array(MAX_SEATS).fill(0);
    for (const d of handRead.dice.flat()) expectedCounts[d - 1]++;
    assert.deepEqual(Array.from(matchAfterChallenge.revealedCounts as number[]), expectedCounts);
    assert.ok(
      (matchAfterChallenge.commitments as number[][]).every((c) => c.every((b) => b === 0)),
      "commitments must clear after challenge",
    );
    current = matchAfterChallenge;
    roundLogs.push({
      round,
      bidderSeat,
      challengerSeat,
      bidQty,
      bidFace,
      actualCount,
      bidderWins,
      loserSeat: expectedLoser,
      challengeSig: challengeRun.value,
      challengeMs: challengeRun.ms,
      statusAfter: current.status,
      nextRound: num(current.round),
      diceCountAfter: Array.from(current.diceCount as number[]).slice(0, 2),
      activeAfter: Array.from(current.active as boolean[]).slice(0, 2),
      revealedDice: [Array.from(current.revealedDice[0] as number[]), Array.from(current.revealedDice[1] as number[])],
    });
    step("round_resolved", roundLogs[roundLogs.length - 1]);

    if (current.status === STATUS.AWAITING_ROLL) {
      const nextRoll = await requestAndAwaitRoll(current);
      evidence.rolls.push({
        round: nextRoll.requestedRound,
        nonce: nextRoll.nonce,
        sig: nextRoll.sig,
      });
      current = nextRoll.match;
    }
  }
  finalMatch = await hostTee.program.account.match.fetch(matchPda);
  evidence.rounds = roundLogs;
  evidence.finalMatchTee = {
    status: finalMatch.status,
    winnerSeat: finalMatch.winnerSeat,
    rankingLen: finalMatch.rankingLen,
    finalRanking: Array.from(finalMatch.finalRanking as number[]),
    round: num(finalMatch.round),
    active: Array.from(finalMatch.active as boolean[]).slice(0, 2),
    diceCount: Array.from(finalMatch.diceCount as number[]).slice(0, 2),
    lastRevealRound: num(finalMatch.lastRevealRound),
  };
  assert.equal(finalMatch.status, STATUS.FINISHED);
  assert.equal(finalMatch.rankingLen, 2);
  const winnerSeat = finalMatch.winnerSeat;
  assert.ok(winnerSeat === 0 || winnerSeat === 1);
  assert.equal(num(finalMatch.finalRanking[0]), winnerSeat);
  step("match_finished_on_tee", evidence.finalMatchTee);

  // 6. Scrub all Hands inside TEE and close permissions.
  const scrubbedState: any[] = [];
  for (const seat of [0, 1]) {
    const hand = handPdaFor(matchPda, seat);
    const permission = permissionPdaFor(hand);
    const r = await measure(() =>
      hostTee.program.methods
        .scrubHand(seat)
        .accounts({
          payer: mainWallet.publicKey,
          matchAccount: matchPda,
          hand,
          permission,
          permissionProgram: PERMISSION_PROGRAM_ID,
          ephemeralVault: EPHEMERAL_VAULT_ID,
          magicProgram: MAGIC_PROGRAM_ID,
        })
        .rpc(),
    );
    evidence.tx[`scrubHand${seat}`] = r.value;
    const h = await hostTee.program.account.hand.fetch(hand);
    const permInfo = await hostTeeConn.getAccountInfo(permission, "confirmed");
    const entry = {
      seat,
      sig: r.value,
      ms: r.ms,
      dice: Array.from(h.dice as number[]),
      saltHex: Buffer.from(h.salt as number[]).toString("hex"),
      round: num(h.round),
      permissionClosedOnTee: permInfo === null,
    };
    assert.deepEqual(entry.dice, [0, 0, 0, 0, 0]);
    assert.equal(entry.saltHex, "00000000000000000000000000000000");
    assert.equal(entry.round, 0);
    assert.equal(entry.permissionClosedOnTee, true, "permission must be closed on TEE");
    scrubbedState.push(entry);
    step("scrub_hand", entry);
  }
  evidence.scrubbedHands = scrubbedState;

  // 7. Terminal commit-and-undelegate + settle_match_action Magic Action.
  const finishRun = await measure(() =>
    hostTee.program.methods
      .finishMatch()
      .accounts({
        payer: mainWallet.publicKey,
        matchAccount: matchPda,
        config: configPda,
        magicProgram: MAGIC_PROGRAM_ID,
        magicContext: MAGIC_CONTEXT_ID,
      })
      .remainingAccounts([
        ...remaining([hand0, hand1], true),
        ...remaining([perm0, perm1], false),
        ...remaining([mainWallet.publicKey, opponent.publicKey], false),
      ])
      .rpc(),
  );
  evidence.tx.finishMatchEr = finishRun.value;
  step("finish_match_submitted", { sig: finishRun.value, ms: finishRun.ms });

  let baseSig: string | null = null;
  let commitmentErr: string | null = null;
  try {
    baseSig = await waitFor(
      async () => {
        try {
          const sig = await GetCommitmentSignature(finishRun.value as string, hostTeeConn);
          return sig || null;
        } catch {
          return null;
        }
      },
      { timeoutMs: 90_000, intervalMs: 1000, label: "GetCommitmentSignature for finish_match" },
    );
  } catch (e) {
    commitmentErr = errString(e);
  }
  evidence.settlement = {
    erSig: finishRun.value,
    baseSig,
    commitmentErr,
    erToBaseMs: null as number | null,
  };
  step("commitment_signature", { baseSig, commitmentErr });
  assert.ok(baseSig, `missing base commitment signature: ${commitmentErr}`);

  // Wait for base accounts to be undelegated (program-owned) and Vault settled.
  await waitForBaseOwner(baseConn, matchPda, PROGRAM_ID, "base Match owned by program");
  await waitForBaseOwner(baseConn, hand0, PROGRAM_ID, "base Hand 0 owned by program");
  await waitForBaseOwner(baseConn, hand1, PROGRAM_ID, "base Hand 1 owned by program");

  const baseTx = await getBaseTx(baseConn, baseSig!);
  const txLogs: string[] = baseTx.meta?.logMessages ?? [];
  const txEvents = decodedEvents(txLogs);
  const settledEvent = txEvents.find((e) => e.name === "matchSettled");
  evidence.settlement.baseTx = {
    sig: baseSig,
    slot: baseTx.slot,
    version: baseTx.version,
    feeLamports: baseTx.meta?.fee,
    err: baseTx.meta?.err,
    numAccountKeys: txAccountKeys(baseTx).length,
    events: txEvents.map((e) => e.name),
    matchSettled: settledEvent?.data ?? null,
    settleLogs: txLogs.filter((l) => l.includes("MatchSettled") || l.includes("Settle") || l.includes("Instruction:")),
  };
  step("base_settlement_tx", {
    sig: baseSig,
    version: baseTx.version,
    fee: baseTx.meta?.fee,
    events: evidence.settlement.baseTx.events,
    matchSettled: asJson(settledEvent?.data),
  });

  const vault = await base.program.account.vault.fetch(vaultPda);
  const baseMatch = await base.program.account.match.fetch(matchPda);
  const pot = stake * 2n;
  const expectedFee = (pot * BigInt(FEE_BPS)) / 10000n;
  const expectedNet = pot - expectedFee;
  const settledData = settledEvent?.data;
  assert.ok(settledData, "base settlement tx must emit matchSettled");
  assert.equal(settledData.feeLamports.toString(), expectedFee.toString());
  assert.equal(settledData.netLamports.toString(), expectedNet.toString());
  assert.equal(settledData.payouts[winnerSeat].toString(), expectedNet.toString());
  // Magic Action executes before base undelegation finalization in the same tx, so the
  // committed Match is still delegation-owned at action time. Vault.settled proves settlement
  // and blocks any second payout; base Match stays Finished with the same winner.
  assert.equal(settledData.baseStatusUpdated, false);
  evidence.settlement.vault = {
    settled: vault.settled,
    totalDeposited: vault.totalDeposited.toString(),
    totalPaidOut: vault.totalPaidOut.toString(),
    lamports: (await baseConn.getAccountInfo(vaultPda, "confirmed"))?.lamports ?? 0,
  };
  evidence.settlement.baseMatch = {
    status: baseMatch.status,
    winnerSeat: baseMatch.winnerSeat,
    finalRanking: Array.from(baseMatch.finalRanking as number[]),
    rankingLen: baseMatch.rankingLen,
    revealedDice: [Array.from(baseMatch.revealedDice[0] as number[]), Array.from(baseMatch.revealedDice[1] as number[])],
  };
  assert.equal(vault.settled, true, "Vault must be settled");
  assert.equal(vault.totalPaidOut.toString(), pot.toString(), "Vault total paid out must equal pot");
  assert.ok(
    baseMatch.status === STATUS.SETTLED || baseMatch.status === STATUS.FINISHED,
    `base Match status after action: ${baseMatch.status}`,
  );
  assert.equal(Number(baseMatch.winnerSeat), winnerSeat);

  // Base Hands must be all zeros after scrub-before-undelegate.
  const baseHandsEvidence: any[] = [];
  for (const seat of [0, 1]) {
    const hand = handPdaFor(matchPda, seat);
    const h = await base.program.account.hand.fetch(hand);
    const info = await baseConn.getAccountInfo(hand, "confirmed");
    const dice = Array.from(h.dice as number[]);
    const salt = Buffer.from(h.salt as number[]);
    const saltHex = salt.toString("hex");
    const entry = {
      seat,
      owner: info?.owner.toBase58(),
      dice,
      saltHex,
      round: num(h.round),
      dataLen: info?.data.length,
    };
    assert.equal(entry.owner, PROGRAM_ID.toBase58());
    assert.deepEqual(dice, [0, 0, 0, 0, 0], `base Hand ${seat} dice must be zeroed`);
    assert.equal(saltHex, "00000000000000000000000000000000", `base Hand ${seat} salt must be zeroed`);
    assert.equal(entry.round, 0);
    baseHandsEvidence.push(entry);
  }
  evidence.settlement.baseHands = baseHandsEvidence;

  // No hidden salt from any round appears in base Match/Hand/Vault data; public reveal is present.
  const baseMatchInfo = await baseConn.getAccountInfo(matchPda, "confirmed");
  const baseVaultInfo = await baseConn.getAccountInfo(vaultPda, "confirmed");
  const baseHandInfos = await Promise.all(
    [hand0, hand1].map((h) => baseConn.getAccountInfo(h, "confirmed")),
  );
  const hiddenSaltsInBase = allHiddenSalts.filter((salt) => {
    for (const info of [baseMatchInfo, baseVaultInfo, ...baseHandInfos]) {
      if (info && Buffer.from(info.data).includes(salt)) return true;
    }
    return false;
  });
  evidence.privacy.hiddenSaltsChecked = allHiddenSalts.length;
  evidence.privacy.hiddenSaltsFoundInBase = hiddenSaltsInBase.map((s) => s.toString("hex"));
  assert.equal(hiddenSaltsInBase.length, 0, "hidden salt bytes must not appear in base accounts");

  // Settlement tx balance deltas: vault -pot, treasury +fee, winner at least +net. The base
  // commit tx also refunds delegation cleanup rent to the host, so the host/winner delta can
  // exceed net when the host wins; fee payer is the TEE validator, never the winner.
  const deltas = txAccountDeltas(baseTx);
  const vaultDelta = deltas[vaultPda.toBase58()]?.delta;
  const treasuryDelta = deltas[treasury.publicKey.toBase58()]?.delta;
  const winnerKey = players[winnerSeat]!.publicKey.toBase58();
  const winnerDelta = deltas[winnerKey]?.delta;
  const feePayerKey = txAccountKeys(baseTx)[0] ?? "";
  const txFee = Number(baseTx.meta?.fee ?? 0);
  const winnerExtraAboveNet =
    winnerDelta === undefined ? undefined : winnerDelta - Number(expectedNet);
  evidence.settlement.deltas = {
    pot: pot.toString(),
    expectedFee: expectedFee.toString(),
    expectedNet: expectedNet.toString(),
    vaultDelta,
    treasuryDelta,
    winnerSeat,
    winnerDelta,
    winnerExtraAboveNet,
    feePayer: feePayerKey,
    txFee,
  };
  step("settlement_deltas", evidence.settlement.deltas);
  assert.equal(vaultDelta, -Number(pot), "vault must pay out the whole pot");
  assert.equal(treasuryDelta, Number(expectedFee), "treasury must receive the protocol fee");
  assert.ok(
    winnerDelta !== undefined && winnerDelta >= Number(expectedNet),
    `winner must receive at least the net payout (got ${winnerDelta})`,
  );
  assert.ok(
    winnerExtraAboveNet === 0 || winnerKey === mainWallet.publicKey.toBase58(),
    "only the host can receive extra delegation cleanup rent on top of winnings",
  );

  // Second settlement must be rejected and change nothing (idempotence).
  let secondSettleError: string | null = null;
  try {
    await base.program.methods
      .settleMatch()
      .accounts({
        config: configPda,
        matchAccount: matchPda,
        vault: vaultPda,
        treasury: treasury.publicKey,
      })
      .remainingAccounts(remaining([players[winnerSeat]!.publicKey], true))
      .rpc();
  } catch (e) {
    secondSettleError = errString(e).slice(0, 500);
  }
  assert.ok(secondSettleError && /VaultAlreadySettled|already settled/i.test(secondSettleError));
  evidence.settlement.secondSettleRejected = secondSettleError;
  step("second_settle_rejected", { error: secondSettleError });

  // 8. Delegated-path emergency_refund (Phase 3 requirement; Vault-only after timeout).
  const argsTimeout0 = configArgs(0n);
  const updateTimeoutSig = await base.program.methods
    .updateConfig(...argsTimeout0)
    .accounts({ admin: mainWallet.publicKey, config: configPda })
    .rpc();
  evidence.tx.updateConfigTimeout0 = updateTimeoutSig;
  step("config_timeout_zero", { sig: updateTimeoutSig });

  const cfg2 = await base.program.account.config.fetch(configPda);
  const emId = BigInt(cfg2.nextMatchId.toString());
  const emMatch = matchPdaFor(emId);
  const emVault = vaultPdaFor(emMatch);
  const emHand0 = handPdaFor(emMatch, 0);
  const emHand1 = handPdaFor(emMatch, 1);
  const emCreate = await base.program.methods
    .createMatch(new BN(stake.toString()), 2, 0)
    .accounts({
      host: mainWallet.publicKey,
      config: configPda,
      matchAccount: emMatch,
      vault: emVault,
      systemProgram: SystemProgram.programId,
    })
    .rpc();
  const emJoin = await base.program.methods
    .joinMatch()
    .accounts({
      player: opponent.publicKey,
      matchAccount: emMatch,
      vault: emVault,
      systemProgram: SystemProgram.programId,
    })
    .signers([opponent])
    .rpc();
  for (const seat of [0, 1]) {
    await base.program.methods
      .initHand(seat)
      .accounts({
        payer: mainWallet.publicKey,
        matchAccount: emMatch,
        hand: handPdaFor(emMatch, seat),
        systemProgram: SystemProgram.programId,
      })
      .rpc();
  }
  for (const seat of [0, 1]) {
    await base.program.methods
      .delegateHand(seat)
      .accounts({
        host: mainWallet.publicKey,
        matchAccount: emMatch,
        hand: handPdaFor(emMatch, seat),
      })
      .rpc();
    await waitForBaseOwner(baseConn, handPdaFor(emMatch, seat), DELEGATION_PROGRAM_ID, `em hand${seat} delegated`);
  }
  await base.program.methods
    .startMatch()
    .accounts({ host: mainWallet.publicKey, matchAccount: emMatch })
    .remainingAccounts(remaining([emHand0, emHand1], true))
    .rpc();
  await base.program.methods
    .delegateMatch(new BN(emId.toString()))
    .accounts({ host: mainWallet.publicKey, matchAccount: emMatch })
    .rpc();
  await waitForBaseOwner(baseConn, emMatch, DELEGATION_PROGRAM_ID, "em match delegated");

  const emMatchBaseOwner = (await baseConn.getAccountInfo(emMatch, "confirmed"))?.owner.toBase58();
  assert.equal(emMatchBaseOwner, DELEGATION_PROGRAM_ID.toBase58());
  const oppBeforeEm = await baseConn.getBalance(opponent.publicKey, "confirmed");
  const hostBeforeEm = await baseConn.getBalance(mainWallet.publicKey, "confirmed");
  const emRefundRun = await measure(() =>
    base.program.methods
      .emergencyRefund()
      .accounts({ matchAccount: emMatch, vault: emVault })
      .remainingAccounts(remaining([mainWallet.publicKey, opponent.publicKey], true))
      .rpc(),
  );
  const emRefundTx = await getBaseTx(baseConn, emRefundRun.value as string);
  const emEvents = decodedEvents(emRefundTx.meta?.logMessages ?? []);
  const emRefundEvent = emEvents.find((e) => e.name === "emergencyRefunded");
  const emVaultAccount = await base.program.account.vault.fetch(emVault);
  const emMatchInfo = await baseConn.getAccountInfo(emMatch, "confirmed");
  const emDeltas = txAccountDeltas(emRefundTx);
  const emFeePayerKey = txAccountKeys(emRefundTx)[0] ?? "";
  const emTxFee = Number(emRefundTx.meta?.fee ?? 0);
  evidence.emergencyRefund = {
    matchId: emId.toString(),
    matchPda: emMatch.toBase58(),
    vault: emVault.toBase58(),
    createSig: emCreate,
    joinSig: emJoin,
    refundSig: emRefundRun.value,
    ms: emRefundRun.ms,
    event: asJson(emRefundEvent?.data),
    vaultSettled: emVaultAccount.settled,
    vaultTotalPaidOut: emVaultAccount.totalPaidOut.toString(),
    baseMatchOwner: emMatchInfo?.owner.toBase58(),
    baseStatusUpdated: emRefundEvent?.data?.baseStatusUpdated ?? null,
    vaultDelta: emDeltas[emVault.toBase58()]?.delta,
    hostDelta: emDeltas[mainWallet.publicKey.toBase58()]?.delta,
    opponentDelta: emDeltas[opponent.publicKey.toBase58()]?.delta,
    feePayer: emFeePayerKey,
    txFee: emTxFee,
  };
  step("emergency_refund_delegated_path", evidence.emergencyRefund);
  assert.equal(emVaultAccount.settled, true, "emergency refund must settle vault");
  assert.equal(emVaultAccount.totalPaidOut.toString(), pot.toString());
  assert.equal(emMatchInfo?.owner.toBase58(), DELEGATION_PROGRAM_ID.toBase58());
  assert.equal(emRefundEvent?.data?.baseStatusUpdated, false, "base Match is delegated; status not updated");
  assert.equal(emDeltas[emVault.toBase58()]?.delta, -Number(pot), "vault refunds pot");
  assert.equal(emDeltas[opponent.publicKey.toBase58()]?.delta, Number(stake), "opponent refunded stake");
  assert.equal(
    emDeltas[mainWallet.publicKey.toBase58()]?.delta,
    Number(stake) - (emFeePayerKey === mainWallet.publicKey.toBase58() ? emTxFee : 0),
    "host refunded stake (minus fee if host paid tx fee)",
  );
  // Second refund must fail (VaultAlreadySettled) and leave balances unchanged.
  let secondRefundError: string | null = null;
  try {
    await base.program.methods
      .emergencyRefund()
      .accounts({ matchAccount: emMatch, vault: emVault })
      .remainingAccounts(remaining([mainWallet.publicKey, opponent.publicKey], true))
      .rpc();
  } catch (e) {
    secondRefundError = errString(e).slice(0, 500);
  }
  assert.ok(secondRefundError && /VaultAlreadySettled|already settled/i.test(secondRefundError));
  evidence.emergencyRefund.secondRefundRejected = secondRefundError;

  // Restore long emergency timeout for subsequent phases / devnet config.
  const restoreSig = await base.program.methods
    .updateConfig(...configArgs(MAIN_EMERGENCY_TIMEOUT))
    .accounts({ admin: mainWallet.publicKey, config: configPda })
    .rpc();
  evidence.tx.restoreConfig = restoreSig;
  const finalCfg = await base.program.account.config.fetch(configPda);
  evidence.finalConfig = {
    feeBps: finalCfg.feeBps,
    turnSeconds: num(finalCfg.turnSeconds),
    minStake: finalCfg.minStake.toString(),
    maxStake: finalCfg.maxStake.toString(),
    maxPlayersCap: finalCfg.maxPlayersCap,
    startingDice: finalCfg.startingDice,
    emergencyTimeoutSeconds: num(finalCfg.emergencyTimeoutSeconds),
    treasury: finalCfg.treasury.toBase58(),
    nextMatchId: finalCfg.nextMatchId.toString(),
  };
  assert.equal(finalCfg.emergencyTimeoutSeconds.toString(), MAIN_EMERGENCY_TIMEOUT.toString());

  evidence.privacy.summary = {
    ownerReadsOwnHand: true,
    opponentAuthenticatedReadDenied: true,
    unauthenticatedReadDenied: true,
    publicMatchReadableUnauth: true,
    hiddenSaltsChecked: allHiddenSalts.length,
    hiddenSaltsFoundInBase: 0,
    baseHandsZeroed: true,
    publicRevealWrittenOnlyAtChallenge: true,
  };

  evidence.result = {
    pass: true,
    matchId: matchId.toString(),
    winnerSeat,
    pot: pot.toString(),
    fee: expectedFee.toString(),
    net: expectedNet.toString(),
    settlementBaseSig: baseSig,
    finishMatchErSig: finishRun.value,
    roundsPlayed: roundLogs.length,
    delegationDepositAccounts: 3,
  };
  evidence.finishedAt = new Date().toISOString();
  const file = save();
  console.log(`\n[phase3] PASS -> ${file}`);
  console.log(JSON.stringify(evidence.result, null, 2));
}

function asJson(v: any): any {
  if (v === undefined || v === null) return v;
  return JSON.parse(
    JSON.stringify(v, (_k, val) => {
      if (typeof val === "bigint") return val.toString();
      if (val && val.type === "BN") return val.toString();
      if (val && val._bn) return val.toString();
      return val;
    }),
  );
}

main().catch((e) => {
  console.error("[phase3] ERROR", e);
  process.exit(1);
});
