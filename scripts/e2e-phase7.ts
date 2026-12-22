// Phase 7 devnet end-to-end acceptance: collectibles and packs.
//
// Flow:
//  1. Ensure PackConfig + Collection are initialized on devnet (admin = main wallet) with
//     published prices/odds; verify the on-chain odds match the @cupped/rules tables.
//  2. Play a real 2-player match on the Private ER (delegation, private permissions, VRF rolls,
//     bids + challenges, scrub, finish_match Magic Action settlement). The browser winner is
//     seat 0 and wins deterministically: whenever seat 0 starts a round they bid the exact true
//     count of the most common face; whenever seat 1 starts they bid a deliberately false
//     1s quantity. The other seat challenges, so seat 1 always loses a die and seat 0 wins.
//  3. Fresh Chrome browser with the winner's session key injected (localStorage):
//     - /t/:id shows the settled result and the win-pack claim button (claim-win-pack).
//     - claim-win-pack creates PackGrant + Pending PackDraw idempotently on-chain.
//     - /packs lists the pending pack and shows odds read from the on-chain PackConfig.
//     - Rip open -> request_pack_draw (base VRF) -> Drawn -> claim_pack mints 3 SPL items
//       (0 decimals, supply 1) to the winner's ATAs -> reveal modal -> /collection.
//     - Node re-verifies PackDraw.randomness/items against @cupped/rules drawPack, SPL mint/ATA
//       layout and wallet token accounts; explorer links are checked in the DOM.
//     - Double claim attempt fails InvalidPackStatus and mints nothing extra.
//     - Shop: buy a Standard pack via the UI (pack-buy-0), VRF draw + reveal, collection shows
//       6 items and the treasury received the exact on-chain price.
//
// Env: SOLANA_RPC_ENDPOINT (devnet), SOLANA_KEYPAIR (main wallet = admin). Requires the API
// server (http://localhost:8787) and Vite dev server (http://localhost:5173) to be running,
// like the other phase e2e scripts: `npm run dev:web`.
//
// Usage: npm run e2e:phase7   (HEADED=1 to watch the browser)

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { BN } from "@coral-xyz/anchor";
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
import { chromium } from "playwright-core";
import { drawPack, PACK_ODDS_BPS } from "@cupped/rules";
import {
  DELEGATION_PROGRAM_ID,
  DEFAULT_BASE_RPC,
  DEFAULT_TEE_FQDN,
  PACK_STATUS,
  PACK_SOURCE,
  PACK_TYPE,
  STATUS,
  TOKEN_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  claimPackTx,
  collectionPda,
  configPda,
  decodeAccount,
  decodeEventsFromLogs,
  explorerAddress,
  formatSol,
  handPda,
  itemMintPda,
  makeProgram,
  matchPda,
  mintAuthorityPda,
  normalizeCollection,
  normalizePackConfig,
  normalizePackDraw,
  packConfigPda,
  packDrawPda,
  packGrantPda,
  permissionPda,
  vaultPda,
  type PublicCollection,
  type PublicPackConfig,
  type PublicPackDraw,
} from "@cupped/sdk";
import {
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
const WEB_URL = (process.env.WEB_URL ?? "http://localhost:5173").replace(/\/+$/, "");
const API_URL = (process.env.API_URL ?? "http://localhost:8787").replace(/\/+$/, "");
const HEADED = process.env.HEADED === "1";
const EVIDENCE_DIR = path.join(REPO_ROOT, "evidence");
const EVIDENCE_FILE = path.join(EVIDENCE_DIR, "phase7-e2e.json");
const DEFAULT_PACK_PRICES = [5_000_000, 20_000_000, 10_000_000];
const PACK_NAMES = ["Standard", "Premium", "Bot Bounty"];
const RARITY_NAMES = ["Common", "Rare", "Epic", "Legendary"];
const ITEM_SLOT_NAMES = ["Cup", "Dice Set"];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();
const num = (v: any): number =>
  typeof v === "bigint" ? Number(v) : typeof v === "number" ? v : v.toNumber();

function u64Le(value: bigint | number): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(value));
  return b;
}

function handCommitment(dice: number[], round: bigint | number, seat: number, salt: Buffer): Buffer {
  const padded = Buffer.alloc(5);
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

async function getTeeAuth(kp: Keypair) {
  const { token, expiresAt } = await getAuthToken(
    TEE_FQDN,
    kp.publicKey,
    async (message: Uint8Array) => Promise.resolve(nacl.sign.detached(message, kp.secretKey)),
  );
  const endpoint = `${TEE_FQDN}?token=${encodeURIComponent(token)}`;
  return { token, expiresAt, endpoint };
}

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
  if (e.logs) parts.push(`logs: ${JSON.stringify(e.logs).slice(0, 600)}`);
  if (e.code) parts.push(`code: ${e.code}`);
  return parts.join(" | ");
}

async function measure<T>(fn: () => Promise<T>): Promise<{ ms: number; value: T }> {
  const t0 = performance.now();
  const value = await fn();
  return { ms: Math.round(performance.now() - t0), value };
}

function loadOrCreateKeypair(name: string): Keypair {
  const dir = path.join(REPO_ROOT, "keys");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}-keypair.json`);
  if (fs.existsSync(file)) return loadKeypairFile(file);
  const kp = Keypair.generate();
  fs.writeFileSync(file, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
  return kp;
}

function writeKeypairFile(name: string, kp: Keypair): void {
  const dir = path.join(REPO_ROOT, "keys");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}-keypair.json`), JSON.stringify(Array.from(kp.secretKey)), {
    mode: 0o600,
  });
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

async function waitForOwner(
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

function remaining(pubkeys: PublicKey[], isWritable = true) {
  return pubkeys.map((pubkey) => ({ pubkey, isWritable, isSigner: false }));
}

function decodeMint(data: Buffer) {
  assert.equal(data.length, 82, "SPL Mint size");
  return {
    mintAuthorityOption: data.readUInt32LE(0),
    mintAuthority: new PublicKey(data.subarray(4, 36)),
    supply: data.readBigUInt64LE(36),
    decimals: data.readUInt8(44),
    isInitialized: data.readUInt8(45) === 1,
  };
}

function decodeTokenAccount(data: Buffer) {
  assert.equal(data.length, 165, "SPL TokenAccount size");
  return {
    mint: new PublicKey(data.subarray(0, 32)),
    owner: new PublicKey(data.subarray(32, 64)),
    amount: data.readBigUInt64LE(64),
  };
}

// Single shared base-layer connection (created lazily from env).
let _baseConn: Connection | null = null;
function baseConn(): Connection {
  if (!_baseConn) _baseConn = makeConnection(baseRpcUrl());
  return _baseConn;
}

async function readPackDraw(packId: bigint | number | string): Promise<PublicPackDraw> {
  const info = await baseConn().getAccountInfo(packDrawPda(packId), "confirmed");
  assert.ok(info, `PackDraw #${packId} exists`);
  return normalizePackDraw(decodeAccount("PackDraw", Buffer.from(info!.data)));
}

async function readCollection(): Promise<PublicCollection> {
  const info = await baseConn().getAccountInfo(collectionPda(), "confirmed");
  assert.ok(info, "Collection account exists");
  return normalizeCollection(decodeAccount("Collection", Buffer.from(info!.data)));
}

async function readPackConfig(): Promise<PublicPackConfig> {
  const info = await baseConn().getAccountInfo(packConfigPda(), "confirmed");
  assert.ok(info, "PackConfig account exists");
  return normalizePackConfig(decodeAccount("PackConfig", Buffer.from(info!.data)));
}

function verifyItemsAgainstRules(draw: PublicPackDraw): { ok: boolean; expected: any[] } {
  const rnd = Uint8Array.from(Buffer.from(draw.randomness, "hex"));
  const res = drawPack(draw.packType as 0 | 1 | 2, rnd);
  assert.equal(res.ok, true, "rules drawPack must succeed for valid odds");
  const expected = res.ok ? res.value : [];
  assert.equal(draw.items.length, 3);
  for (let i = 0; i < 3; i++) {
    const want = expected[i]!;
    const got = draw.items[i]!;
    assert.equal(got.slot, want.slot, `item ${i} slot`);
    assert.equal(got.rarity, want.rarity, `item ${i} rarity`);
    assert.equal(got.seed, want.seed, `item ${i} seed`);
  }
  return { ok: true, expected };
}

async function verifyMintedOnChain(winner: Keypair, draw: PublicPackDraw): Promise<any> {
  const drawPda = packDrawPda(draw.packId);
  const mints = [0, 1, 2].map((i) => itemMintPda(drawPda, i));
  const atas = mints.map((m) => ataFor(winner.publicKey, m));
  assert.deepEqual(
    draw.mints,
    mints.map((m) => m.toBase58()),
    "PackDraw.mints matches deterministic item mint PDAs",
  );
  const items = [];
  for (let i = 0; i < 3; i++) {
    const mintInfo = await baseConn().getAccountInfo(mints[i]!, "confirmed");
    assert.ok(mintInfo, `mint ${i} exists on devnet`);
    assert.equal(mintInfo!.owner.toBase58(), TOKEN_PROGRAM_ID.toBase58());
    const mint = decodeMint(Buffer.from(mintInfo!.data));
    assert.equal(mint.decimals, 0);
    assert.equal(mint.supply, 1n);
    assert.equal(mint.mintAuthorityOption, 1);
    assert.equal(mint.mintAuthority.toBase58(), mintAuthorityPda().toBase58());
    assert.equal(mint.isInitialized, true);

    const ataInfo = await baseConn().getAccountInfo(atas[i]!, "confirmed");
    assert.ok(ataInfo, `ATA ${i} exists on devnet`);
    assert.equal(ataInfo!.owner.toBase58(), TOKEN_PROGRAM_ID.toBase58());
    const token = decodeTokenAccount(Buffer.from(ataInfo!.data));
    assert.equal(token.mint.toBase58(), mints[i]!.toBase58());
    assert.equal(token.owner.toBase58(), winner.publicKey.toBase58());
    assert.equal(token.amount, 1n);
    items.push({
      index: i,
      slot: draw.items[i]!.slot,
      rarity: draw.items[i]!.rarity,
      seed: draw.items[i]!.seed,
      mint: mints[i]!.toBase58(),
      ata: atas[i]!.toBase58(),
      decimals: mint.decimals,
      supply: mint.supply.toString(),
      mintAuthority: mint.mintAuthority.toBase58(),
      tokenAmount: token.amount.toString(),
      tokenOwner: token.owner.toBase58(),
      explorerUrl: explorerAddress(mints[i]!.toBase58()),
    });
  }
  const wallet = await baseConn().getTokenAccountsByOwner(winner.publicKey, {
    programId: TOKEN_PROGRAM_ID,
  });
  const walletKeys = wallet.value.map((t) => t.pubkey.toBase58());
  for (const a of atas) {
    assert.ok(walletKeys.includes(a.toBase58()), "owner wallet lists the item ATA");
  }
  return { mints: mints.map((m) => m.toBase58()), atas: atas.map((a) => a.toBase58()), items };
}

function ataFor(owner: PublicKey, mint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [owner.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), mint.toBuffer()],
    ASSOCIATED_TOKEN_PROGRAM_ID,
  )[0];
}

async function fetchWithTimeout(url: string, ms = 12_000): Promise<{ status: number; ok: boolean } | { status: 0; ok: false; error: string }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, { signal: ctrl.signal, redirect: "follow" });
    return { status: res.status, ok: res.ok };
  } catch (e: any) {
    return { status: 0, ok: false, error: String(e?.message ?? e).slice(0, 160) };
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  baseConn();
  const startedAt = Date.now();
  const timings: Record<string, number> = {};
  const checks: Record<string, boolean> = {};
  const evidence: any = {
    phase: 7,
    startedAt: nowIso(),
    webUrl: WEB_URL,
    apiUrl: API_URL,
    baseRpc: baseRpcUrl(),
    teeFqdn: TEE_FQDN,
    programId: PROGRAM_ID.toBase58(),
    timingsMs: timings,
    checks,
    screenshots: [] as string[],
    tx: {} as Record<string, string>,
    consoleErrors: [] as string[],
    pageErrors: [] as string[],
  };
  const save = () => {
    fs.writeFileSync(EVIDENCE_FILE, JSON.stringify(evidence, null, 2));
  };
  const log = (msg: string, data?: any) => {
    console.log(`[phase7] ${msg}${data !== undefined ? " " + JSON.stringify(data).slice(0, 400) : ""}`);
  };
  // Preflight.
  const health = await fetch(`${API_URL}/api/health`).then((r) => r.json()).catch(() => null);
  const botInfo = await fetch(`${API_URL}/api/bot/info`).then((r) => r.json()).catch(() => null);
  evidence.api = {
    healthOk: health?.ok === true,
    indexerReady: health?.indexer?.ready === true,
    bot: botInfo?.bot ?? null,
  };
  const webRes = await fetch(WEB_URL).catch(() => null);
  assert.ok(webRes && webRes.ok, `web dev server is not reachable at ${WEB_URL}`);
  console.log("[phase7] preflight ok");

  const mainWallet = loadKeypairFile(expandHome(defaultMainWalletPath()));
  const { program: baseProgram } = makeProgram(baseConn(), mainWallet);
  const cfg = await baseProgram.account.config.fetch(configPda());
  assert.equal(cfg.admin.toBase58(), mainWallet.publicKey.toBase58(), "main wallet must be Config admin");
  const treasury = new PublicKey(cfg.treasury);
  evidence.config = {
    admin: cfg.admin.toBase58(),
    treasury: treasury.toBase58(),
    feeBps: cfg.feeBps,
    turnSeconds: num(cfg.turnSeconds),
    minStake: cfg.minStake.toString(),
    maxStake: cfg.maxStake.toString(),
    startingDice: cfg.startingDice,
    nextMatchId: cfg.nextMatchId.toString(),
  };

  // ------------------------------------------------------------------ PackConfig
  const pcBefore = await baseConn().getAccountInfo(packConfigPda(), "confirmed");
  if (!pcBefore) {
    const sig = await baseProgram.methods
      .initializePackConfig(DEFAULT_PACK_PRICES.map((p) => new BN(p)))
      .accounts({
        admin: mainWallet.publicKey,
        config: configPda(),
        packConfig: packConfigPda(),
        collection: collectionPda(),
        systemProgram: SystemProgram.programId,
      })
      .rpc();
    evidence.tx.initializePackConfig = sig;
    log("initialized PackConfig + Collection", { sig });
  } else {
    log("PackConfig already initialized; using on-chain prices/odds");
  }
  const packConfig = await readPackConfig();
  evidence.packConfig = {
    address: packConfigPda().toBase58(),
    admin: packConfig.admin,
    prices: packConfig.prices,
    odds: packConfig.odds,
  };
  assert.equal(packConfig.admin, mainWallet.publicKey.toBase58());
  for (let t = 0; t < 3; t++) {
    for (let slot = 0; slot < 3; slot++) {
      for (let r = 0; r < 4; r++) {
        assert.equal(
          packConfig.odds[t]![slot]![r],
          PACK_ODDS_BPS[t as 0 | 1 | 2]![slot]![r],
          `PackConfig odds[${t}][${slot}][${r}] matches published rules table`,
        );
      }
    }
  }
  checks.onchainOddsMatchRules = true;
  save();

  // ------------------------------------------------------------------ players
  const winner = Keypair.generate();
  writeKeypairFile("e2e-phase7-winner", winner);
  const opponent = loadOrCreateKeypair("e2e-opponent");
  const fundWinner = await ensureLamports(
    baseConn(),
    mainWallet,
    winner.publicKey,
    BigInt(Math.floor(0.08 * LAMPORTS_PER_SOL)),
  );
  if (fundWinner) evidence.tx.fundWinner = fundWinner;
  const fundOpponent = await ensureLamports(
    baseConn(),
    mainWallet,
    opponent.publicKey,
    BigInt(Math.floor(0.05 * LAMPORTS_PER_SOL)),
  );
  if (fundOpponent) evidence.tx.fundOpponent = fundOpponent;
  evidence.winner = winner.publicKey.toBase58();
  evidence.opponent = opponent.publicKey.toBase58();
  log("funded players", { winner: evidence.winner, opponent: evidence.opponent });

  // ------------------------------------------------------------------ match on Private ER
  const stake = BigInt(cfg.minStake.toString());
  const matchId = BigInt(cfg.nextMatchId.toString());
  const matchKey = matchPda(matchId);
  const vaultKey = vaultPda(matchKey);
  const hand0 = handPda(matchKey, 0);
  const hand1 = handPda(matchKey, 1);
  const perm0 = permissionPda(hand0);
  const perm1 = permissionPda(hand1);
  const players = [winner, opponent];
  evidence.match = {
    id: matchId.toString(),
    pda: matchKey.toBase58(),
    vault: vaultKey.toBase58(),
    stake: stake.toString(),
  };
  const { program: winnerBase } = makeProgram(baseConn(), winner);
  const { program: opponentBase } = makeProgram(baseConn(), opponent);

  timings.createMatch = 0;
  const createRun = await measure(() =>
    winnerBase.methods
      .createMatch(new BN(stake.toString()), 2, 0)
      .accounts({
        host: winner.publicKey,
        config: configPda(),
        matchAccount: matchKey,
        vault: vaultKey,
        systemProgram: SystemProgram.programId,
      })
      .rpc(),
  );
  timings.createMatch = createRun.ms;
  evidence.tx.createMatch = createRun.value;
  const joinSig = await opponentBase.methods
    .joinMatch()
    .accounts({
      player: opponent.publicKey,
      matchAccount: matchKey,
      vault: vaultKey,
      systemProgram: SystemProgram.programId,
    })
    .rpc();
  evidence.tx.joinMatch = joinSig;
  for (const seat of [0, 1]) {
    const sig = await winnerBase.methods
      .initHand(seat)
      .accounts({
        payer: winner.publicKey,
        matchAccount: matchKey,
        hand: handPda(matchKey, seat),
        systemProgram: SystemProgram.programId,
      })
      .rpc();
    evidence.tx[`initHand${seat}`] = sig;
  }
  for (const seat of [0, 1]) {
    const sig = await winnerBase.methods
      .delegateHand(seat)
      .accounts({
        host: winner.publicKey,
        matchAccount: matchKey,
        hand: handPda(matchKey, seat),
      })
      .rpc();
    evidence.tx[`delegateHand${seat}`] = sig;
    await waitForOwner(
      baseConn(),
      handPda(matchKey, seat),
      DELEGATION_PROGRAM_ID,
      `hand ${seat} delegated`,
    );
  }
  const startSig = await winnerBase.methods
    .startMatch()
    .accounts({ host: winner.publicKey, matchAccount: matchKey })
    .remainingAccounts(remaining([hand0, hand1], true))
    .rpc();
  evidence.tx.startMatch = startSig;
  const delegateMatchSig = await winnerBase.methods
    .delegateMatch(new BN(matchId.toString()))
    .accounts({ host: winner.publicKey, matchAccount: matchKey })
    .rpc();
  evidence.tx.delegateMatch = delegateMatchSig;
  await waitForOwner(baseConn(), matchKey, DELEGATION_PROGRAM_ID, "match delegated");
  log("base setup + delegation done");

  const winnerAuth = await getTeeAuth(winner);
  const opponentAuth = await getTeeAuth(opponent);
  const winnerTeeConn = new Connection(winnerAuth.endpoint, "confirmed");
  const opponentTeeConn = new Connection(opponentAuth.endpoint, "confirmed");
  const { program: winnerTee } = makeProgram(winnerTeeConn, winner);
  const { program: opponentTee } = makeProgram(opponentTeeConn, opponent);
  await waitForOwner(winnerTeeConn, matchKey, PROGRAM_ID, "TEE serves Match");
  await waitForOwner(winnerTeeConn, hand0, PROGRAM_ID, "TEE serves Hand 0");
  await waitForOwner(opponentTeeConn, hand1, PROGRAM_ID, "TEE serves Hand 1");

  for (const seat of [0, 1]) {
    const actor = seat === 0 ? winner : opponent;
    const tee = seat === 0 ? winnerTee : opponentTee;
    const hand = handPda(matchKey, seat);
    const sig = await tee.methods
      .initHandPermission(seat)
      .accounts({
        owner: actor.publicKey,
        matchAccount: matchKey,
        hand,
        permission: permissionPda(hand),
        permissionProgram: PERMISSION_PROGRAM_ID,
        ephemeralVault: EPHEMERAL_VAULT_ID,
        magicProgram: MAGIC_PROGRAM_ID,
      })
      .rpc();
    evidence.tx[`initHandPermission${seat}`] = sig;
  }
  log("private permissions created");

  async function requestAndAwaitRoll(current: any): Promise<any> {
    const requestedRound = num(current.round) + 1;
    const nonce = num(current.vrfNonce) + 1;
    const hostTee = winnerTee;
    const sig = await hostTee.methods
      .requestRoll()
      .accounts({ payer: winner.publicKey, matchAccount: matchKey })
      .remainingAccounts(remaining([hand0, hand1, perm0, perm1], true))
      .rpc();
    const fulfilled = await waitFor(
      async () => {
        const m = await hostTee.account.match.fetch(matchKey);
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
    return { match: fulfilled, sig, requestedRound, nonce };
  }

  let current = await winnerTee.account.match.fetch(matchKey);
  assert.equal(current.status, STATUS.DELEGATED);
  const firstRoll = await requestAndAwaitRoll(current);
  current = firstRoll.match;
  const rolls: any[] = [{ round: firstRoll.requestedRound, nonce: firstRoll.nonce, sig: firstRoll.sig }];
  evidence.tx.requestRoll1 = firstRoll.sig;
  const rounds: any[] = [];
  let guard = 0;
  while (current.status !== STATUS.FINISHED) {
    if (++guard > 10) throw new Error("too many rounds in phase7 match loop");
    const round = num(current.round);
    const h0 = await winnerTee.account.hand.fetch(hand0);
    const h1 = await opponentTee.account.hand.fetch(hand1);
    const dice0 = Array.from(h0.dice as number[]).slice(0, num(current.diceCount[0]));
    const dice1 = Array.from(h1.dice as number[]).slice(0, num(current.diceCount[1]));
    for (let seat = 0; seat < 2; seat++) {
      const h = seat === 0 ? h0 : h1;
      const dice = seat === 0 ? dice0 : dice1;
      assert.equal(num(h.round), round);
      assert.ok(dice.every((d) => d >= 1 && d <= 6));
      const salt = Buffer.from(h.salt as number[]);
      assert.ok(salt.some((b) => b !== 0), "hand salt nonzero");
      assert.deepEqual(
        Buffer.from(current.commitments[seat] as number[]),
        handCommitment(dice, round, seat, salt),
        `seat ${seat} commitment matches owner-read hand`,
      );
    }
    const allDice = [...dice0, ...dice1];
    const counts = [0, 0, 0, 0, 0, 0];
    for (const d of allDice) counts[d - 1] = (counts[d - 1] ?? 0) + 1;
    const turnSeat = num(current.turnSeat);
    let bidder: Keypair;
    let bidderTee: any;
    let bidQty: number;
    let bidFace: number;
    if (turnSeat === 0) {
      // Winner bids the exact true count of the most common face.
      let bestFace = 1;
      for (let f = 2; f <= 6; f++) {
        if ((counts[f - 1] ?? 0) > (counts[bestFace - 1] ?? 0)) bestFace = f;
      }
      bidFace = bestFace;
      bidQty = counts[bestFace - 1]!;
      bidder = winner;
      bidderTee = winnerTee;
    } else {
      // Loser starts: bid one more 1s than actually exist (deliberately false).
      bidFace = 1;
      bidQty = (counts[0] ?? 0) + 1;
      bidder = opponent;
      bidderTee = opponentTee;
    }
    assert.ok(bidQty >= 1 && bidQty <= 2 * allDice.length, "bid within rules bounds");
    await bidderTee.methods
      .placeBid(bidQty, bidFace)
      .accounts({ player: bidder.publicKey, matchAccount: matchKey })
      .rpc();
    current = await winnerTee.account.match.fetch(matchKey);
    assert.equal(current.standingBidQty, bidQty);
    assert.equal(current.standingBidFace, bidFace);
    const challengerSeat = num(current.turnSeat);
    assert.notEqual(challengerSeat, turnSeat);
    const challenger = challengerSeat === 0 ? winner : opponent;
    const challengerTee = challengerSeat === 0 ? winnerTee : opponentTee;
    const actualCount = allDice.filter((d) => d === bidFace).length;
    const bidderWins = actualCount >= bidQty;
    assert.equal(bidderWins, turnSeat === 0, "winner's bid true / loser's bid false");
    const expectedLoser = bidderWins ? challengerSeat : turnSeat;
    assert.equal(expectedLoser, 1, "seat 1 always loses the round");
    const challengeSig = await challengerTee.methods
      .challenge()
      .accounts({ player: challenger.publicKey, matchAccount: matchKey })
      .remainingAccounts(remaining([hand0, hand1], true))
      .rpc();
    current = await winnerTee.account.match.fetch(matchKey);
    assert.equal(num(current.lastRevealRound), round);
    assert.equal(current.lastBidQty, bidQty);
    assert.equal(current.lastBidFace, bidFace);
    assert.equal(current.lastActualCount, actualCount);
    assert.equal(current.lastBidderWins, bidderWins);
    assert.equal(num(current.lastLoserSeat), expectedLoser);
    rounds.push({
      round,
      starter: turnSeat,
      bidderSeat: turnSeat,
      challengerSeat,
      bidQty,
      bidFace,
      actualCount,
      bidderWins,
      loserSeat: expectedLoser,
      challengeSig,
      diceCountAfter: Array.from(current.diceCount as number[]).slice(0, 2),
      statusAfter: current.status,
    });
    log("round resolved", rounds[rounds.length - 1]);
    if (current.status === STATUS.FINISHED) break;
    assert.equal(current.status, STATUS.AWAITING_ROLL);
    const nextRoll = await requestAndAwaitRoll(current);
    rolls.push({ round: nextRoll.requestedRound, nonce: nextRoll.nonce, sig: nextRoll.sig });
    current = nextRoll.match;
  }
  evidence.match.rounds = rounds;
  evidence.match.rolls = rolls;
  evidence.match.final = {
    status: current.status,
    winnerSeat: current.winnerSeat,
    finalRanking: Array.from(current.finalRanking as number[]),
    diceCount: Array.from(current.diceCount as number[]).slice(0, 2),
  };
  assert.equal(current.winnerSeat, 0, "winner (seat 0) must win the match");
  checks.matchWonByBrowserWallet = true;
  log("match finished on TEE; winner seat 0", evidence.match.final);

  for (const seat of [0, 1]) {
    const hand = handPda(matchKey, seat);
    const sig = await winnerTee.methods
      .scrubHand(seat)
      .accounts({
        payer: winner.publicKey,
        matchAccount: matchKey,
        hand,
        permission: permissionPda(hand),
        permissionProgram: PERMISSION_PROGRAM_ID,
        ephemeralVault: EPHEMERAL_VAULT_ID,
        magicProgram: MAGIC_PROGRAM_ID,
      })
      .rpc();
    evidence.tx[`scrubHand${seat}`] = sig;
  }
  const finishRun = await measure(() =>
    winnerTee.methods
      .finishMatch()
      .accounts({
        payer: winner.publicKey,
        matchAccount: matchKey,
        config: configPda(),
        magicProgram: MAGIC_PROGRAM_ID,
        magicContext: MAGIC_CONTEXT_ID,
      })
      .remainingAccounts([
        ...remaining([hand0, hand1], true),
        ...remaining([perm0, perm1], false),
        ...remaining([winner.publicKey, opponent.publicKey], false),
      ])
      .rpc(),
  );
  evidence.tx.finishMatchEr = finishRun.value;
  const baseSig = await waitFor(
    async () => {
      try {
        const sig = await GetCommitmentSignature(finishRun.value as string, winnerTeeConn);
        return sig || null;
      } catch {
        return null;
      }
    },
    { timeoutMs: 90_000, intervalMs: 1000, label: "commitment signature for finish_match" },
  );
  evidence.tx.settlementBase = baseSig;
  await waitForOwner(baseConn(), matchKey, PROGRAM_ID, "base Match owned by program");
  await waitForOwner(baseConn(), hand0, PROGRAM_ID, "base Hand 0 owned by program");
  await waitForOwner(baseConn(), hand1, PROGRAM_ID, "base Hand 1 owned by program");
  const baseVault = await baseProgram.account.vault.fetch(vaultKey);
  const baseMatch = await baseProgram.account.match.fetch(matchKey);
  assert.equal(baseVault.settled, true, "Vault settled");
  assert.equal(num(baseVault.totalPaidOut), Number(2n * stake));
  assert.equal(baseMatch.winnerSeat, 0);
  const baseTx = await baseConn().getTransaction(baseSig, {
    commitment: "confirmed",
    maxSupportedTransactionVersion: 1,
  });
  const settledEv = decodeEventsFromLogs(baseTx?.meta?.logMessages ?? []).find(
    (e) => e.name === "matchSettled",
  );
  assert.ok(settledEv, "settlement tx emitted matchSettled");
  evidence.match.settlement = {
    baseSig,
    slot: baseTx?.slot,
    settled: baseVault.settled,
    totalPaidOut: baseVault.totalPaidOut.toString(),
    winnerSeat: baseMatch.winnerSeat,
    matchSettled: settledEv?.data ?? null,
  };
  checks.matchSettledOnBase = true;
  save();
  log("settlement confirmed on base", { baseSig, slot: baseTx?.slot });

  // ------------------------------------------------------------------ browser
  const browser = await chromium.launch({
    channel: "chrome",
    headless: !HEADED,
    args: ["--disable-dev-shm-usage"],
  });
  let winDraw: PublicPackDraw | null = null;
  let boughtDraw: PublicPackDraw | null = null;
  let winPackId = "";
  let winRevealDom: any[] = [];
  let winCollectionDom: any[] = [];
  let boughtRevealDom: any[] = [];
  let boughtMints: string[] = [];
  let oddsDomText = "";
  let tilePriceText = "";
  const treasuryBeforeBuy = await baseConn().getBalance(treasury, "confirmed");
  try {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1020 } });
    const secret = Array.from(winner.secretKey);
    await ctx.addInitScript((secretKey: number[]) => {
      localStorage.setItem(
        "cupped.session.v1",
        JSON.stringify({ version: 1, secretKey, createdAt: new Date().toISOString() }),
      );
    }, secret);
    const page = await ctx.newPage();
    page.on("console", (msg) => {
      if (msg.type() === "error") evidence.consoleErrors.push(msg.text().slice(0, 400));
    });
    page.on("pageerror", (err) => evidence.pageErrors.push(String(err).slice(0, 400)));
    const shot = async (name: string, fullPage = false) => {
      await page.screenshot({ path: path.join(EVIDENCE_DIR, name), fullPage }).catch(() => {});
      if (!evidence.screenshots.includes(name)) evidence.screenshots.push(name);
    };

    // 1. Settled table -> win-pack claim button -> claimed state.
    console.log("[phase7] browser: /t/:id win-pack claim");
    await page.goto(`${WEB_URL}/t/${matchId}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("[data-testid=result-panel]", { timeout: 60_000 });
    await page.waitForSelector("[data-testid=win-pack]", { timeout: 30_000 });
    const winPackVisible = await page.locator("[data-testid=claim-win-pack]").isVisible();
    assert.equal(winPackVisible, true, "claim-win-pack button visible for settled winner");
    await shot("phase7-result-win-pack.png");
    await page.locator("[data-testid=claim-win-pack]").click();
    await page.waitForSelector("[data-testid=win-pack-claimed]", { timeout: 60_000 });
    winPackId = (await page.locator("[data-testid=win-pack-claimed]").getAttribute("data-pack-id")) ?? "";
    assert.ok(winPackId.length > 0, "claimed pack id in DOM");
    await shot("phase7-win-pack-claimed.png");
    evidence.browser = {
      claimButtonVisible: winPackVisible,
      winPackId,
    };
    const grantInfo = await baseConn().getAccountInfo(packGrantPda(matchKey), "confirmed");
    assert.ok(grantInfo, "PackGrant PDA exists after UI claim");
    winDraw = await readPackDraw(winPackId);
    assert.equal(winDraw.owner, winner.publicKey.toBase58());
    assert.equal(winDraw.source, PACK_SOURCE.MATCH);
    assert.equal(winDraw.packType, PACK_TYPE.STANDARD);
    assert.equal(winDraw.status, PACK_STATUS.PENDING);
    assert.equal(winDraw.matchKey, matchKey.toBase58());
    assert.equal(winDraw.grantSeat, 0);
    checks.winGrantOnChain = true;
    log("win pack granted through UI", { winPackId });

    // 2. Follow the link to /packs: pending pack + on-chain odds strip.
    await page.locator("[data-testid=win-pack-link]").click();
    await page.waitForSelector("[data-testid=packs-page]", { timeout: 30_000 });
    await page.waitForSelector(`[data-testid=own-pack-${winPackId}]`, { timeout: 30_000 });
    const pendingStatus = await page.locator(`[data-testid=own-pack-${winPackId}]`).getAttribute("data-status");
    assert.equal(pendingStatus, String(PACK_STATUS.PENDING));
    await page.waitForSelector("[data-testid=odds-0]", { timeout: 30_000 });
    oddsDomText = (await page.locator("[data-testid=odds-0]").innerText()).replace(/\s+/g, " ").trim();
    tilePriceText = (
      await page.locator(`[data-testid=pack-tile-0] .pack-tile__price`).innerText()
    ).trim();
    for (const pct of ["70%", "22%", "7%", "1%", "73.33%", "23.33%", "3.34%"]) {
      assert.ok(oddsDomText.includes(pct), `odds strip shows ${pct} from on-chain config (${oddsDomText})`);
    }
    assert.ok(
      tilePriceText.includes(formatSol(packConfig.prices[0]!, 5)),
      `Standard pack tile price matches on-chain price (${tilePriceText})`,
    );
    await shot("phase7-packs-pending.png");
    evidence.browser.oddsDomText = oddsDomText;
    evidence.browser.tilePriceText = tilePriceText;
    checks.uiOddsFromOnchainConfig = true;
    checks.uiPendingWinPackListed = true;

    // 3. Rip open: VRF draw -> claim -> reveal modal.
    console.log("[phase7] browser: rip win pack (VRF draw + claim)");
    await page.locator(`[data-testid=rip-pack-${winPackId}]`).click();
    await page.waitForSelector(`[data-testid=pack-reveal][data-pack-id="${winPackId}"]`, {
      timeout: 180_000,
    });
    await page.waitForSelector("[data-testid=pack-reveal-done]", { timeout: 30_000 });
    winRevealDom = await page.evaluate(() =>
      Array.from(document.querySelectorAll(".rip-card")).map((el) => {
        const mintEl = el.querySelector("[data-mint]") as HTMLElement | null;
        return {
          rarity: Number(el.getAttribute("data-rarity") ?? -1),
          revealed: el.getAttribute("data-revealed"),
          mint: mintEl?.dataset.mint ?? "",
        };
      }),
    );
    assert.equal(winRevealDom.length, 3);
    assert.ok(winRevealDom.every((c) => c.revealed === "true"), "all 3 reveal cards flipped");
    await shot("phase7-pack-reveal.png");

    // On-chain verification immediately after the UI claim (before the shop purchase).
    winDraw = await readPackDraw(winPackId);
    assert.equal(winDraw.status, PACK_STATUS.CLAIMED);
    const winRules = verifyItemsAgainstRules(winDraw);
    const winMinted = await verifyMintedOnChain(winner, winDraw);
    assert.deepEqual(
      winRevealDom.map((c) => c.mint),
      winMinted.mints,
      "reveal modal mints match on-chain PackDraw.mints",
    );
    assert.deepEqual(
      winRevealDom.map((c) => c.rarity),
      winDraw.items.map((it) => it.rarity),
      "reveal modal rarities match on-chain draw",
    );
    const collectionAfterWin = await readCollection();
    evidence.winPack = {
      packId: winPackId,
      draw: winDraw,
      rulesExpected: winRules.expected,
      minted: winMinted,
      collectionAfter: collectionAfterWin,
    };
    checks.vrfItemsMatchRules = true;
    checks.winPackMintedThreeSupply1Mints = true;
    log("win pack claimed + verified", {
      packId: winPackId,
      mints: winMinted.mints,
      rarities: winDraw.items.map((it) => it.rarity),
    });

    // 4. Double claim attempt (Node, same wallet) -> InvalidPackStatus, nothing minted.
    {
      const { program: winnerBaseProgram } = makeProgram(baseConn(), winner);
      const totalBefore = BigInt(collectionAfterWin.totalMinted);
      const suppliesBefore = [];
      for (const m of winMinted.mints) {
        suppliesBefore.push(
          decodeMint(Buffer.from((await baseConn().getAccountInfo(new PublicKey(m), "confirmed"))!.data))
            .supply,
        );
      }
      let doubleClaimError = "";
      try {
        await claimPackTx(winnerBaseProgram, { owner: winner.publicKey, packId: winPackId });
      } catch (e: any) {
        doubleClaimError = errString(e);
      }
      assert.ok(
        /InvalidPackStatus/.test(doubleClaimError),
        `double claim must fail InvalidPackStatus (got: ${doubleClaimError.slice(0, 300)})`,
      );
      const after = await readPackDraw(winPackId);
      assert.equal(after.status, PACK_STATUS.CLAIMED);
      const collectionAfterAttempt = await readCollection();
      assert.equal(BigInt(collectionAfterAttempt.totalMinted), totalBefore);
      for (let i = 0; i < winMinted.mints.length; i++) {
        const mintInfo = await baseConn().getAccountInfo(new PublicKey(winMinted.mints[i]!), "confirmed");
        assert.equal(decodeMint(Buffer.from(mintInfo!.data)).supply, suppliesBefore[i]);
        assert.equal(decodeMint(Buffer.from(mintInfo!.data)).supply, 1n);
        const ataInfo = await baseConn().getAccountInfo(new PublicKey(winMinted.atas[i]!), "confirmed");
        assert.equal(decodeTokenAccount(Buffer.from(ataInfo!.data)).amount, 1n);
      }
      evidence.doubleClaim = {
        error: doubleClaimError.slice(0, 500),
        statusAfter: after.status,
        totalMintedBefore: totalBefore.toString(),
        totalMintedAfter: collectionAfterAttempt.totalMinted,
        supplies: suppliesBefore.map((s) => s.toString()),
      };
      checks.doubleClaimRejectedNoExtraMint = true;
      log("double claim rejected, supply unchanged", { error: doubleClaimError.slice(0, 120) });
    }

    // 5. Collection page shows the 3 items with explorer links.
    await page.locator("[data-testid=reveal-go-collection]").click();
    await page.waitForSelector("[data-testid=collection-page]", { timeout: 30_000 });
    for (const m of winMinted.mints) {
      await page.waitForSelector(`[data-testid=collection-item-${m}]`, { timeout: 30_000 });
    }
    winCollectionDom = await page.evaluate(() =>
      Array.from(document.querySelectorAll("[data-testid^=collection-item-]")).map((el) => {
        const h = el as HTMLElement;
        return {
          testid: h.getAttribute("data-testid"),
          mint: h.dataset.mint ?? "",
          rarity: Number(h.dataset.rarity ?? -1),
          slot: Number(h.dataset.slot ?? -1),
          name: el.querySelector(".item-card__name")?.textContent?.trim() ?? "",
          explorerHref:
            (el.querySelector("a[data-testid=item-explorer-link]") as HTMLAnchorElement | null)?.href ?? "",
        };
      }),
    );
    const countText = (await page.locator("[data-testid=collection-count]").innerText()).trim();
    assert.ok(/3\s+items owned/i.test(countText), `collection count shows 3 (${countText})`);
    assert.equal(winCollectionDom.length, 3);
    for (const item of winCollectionDom) {
      assert.equal(
        item.explorerHref,
        explorerAddress(item.mint),
        "collection item explorer link points at the devnet explorer",
      );
    }
    for (const m of winMinted.mints) {
      assert.ok(winCollectionDom.some((c) => c.mint === m), "collection shows each minted item");
    }
    evidence.browser.collectionAfterWin = winCollectionDom;
    evidence.browser.collectionCountText = countText;
    await shot("phase7-collection.png");
    checks.collectionPageShowsThreeItems = true;
    checks.explorerLinksPointAtMints = true;

    // 6. Shop purchase flow: Buy & rip a Standard pack in the UI.
    console.log("[phase7] browser: shop buy & rip Standard pack");
    await page.goto(`${WEB_URL}/packs`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("[data-testid=pack-tile-0]", { timeout: 30_000 });
    const treasuryJustBefore = await baseConn().getBalance(treasury, "confirmed");
    await page.locator("[data-testid=pack-buy-0]").click();
    const revealHandle = await page.waitForSelector("[data-testid=pack-reveal]", { timeout: 180_000 });
    const boughtPackId = (await revealHandle.getAttribute("data-pack-id")) ?? "";
    assert.ok(boughtPackId.length > 0 && boughtPackId !== winPackId, "bought pack has a new id");
    await page.waitForSelector("[data-testid=pack-reveal-done]", { timeout: 30_000 });
    boughtRevealDom = await page.evaluate(() =>
      Array.from(document.querySelectorAll(".rip-card")).map((el) => {
        const mintEl = el.querySelector("[data-mint]") as HTMLElement | null;
        return {
          rarity: Number(el.getAttribute("data-rarity") ?? -1),
          revealed: el.getAttribute("data-revealed"),
          mint: mintEl?.dataset.mint ?? "",
        };
      }),
    );
    assert.equal(boughtRevealDom.length, 3);
    await shot("phase7-buy-reveal.png");
    boughtDraw = await readPackDraw(boughtPackId);
    assert.equal(boughtDraw.source, PACK_SOURCE.PURCHASE);
    assert.equal(boughtDraw.packType, PACK_TYPE.STANDARD);
    assert.equal(boughtDraw.status, PACK_STATUS.CLAIMED);
    assert.equal(boughtDraw.owner, winner.publicKey.toBase58());
    const boughtRules = verifyItemsAgainstRules(boughtDraw);
    const boughtMinted = await verifyMintedOnChain(winner, boughtDraw);
    boughtMints = boughtMinted.mints;
    assert.deepEqual(
      boughtRevealDom.map((c) => c.mint),
      boughtMinted.mints,
      "shop reveal mints match on-chain",
    );
    const treasuryAfterBuy = await baseConn().getBalance(treasury, "confirmed");
    const treasuryDelta = BigInt(treasuryAfterBuy) - BigInt(treasuryBeforeBuy);
    // Treasury delta across the whole browser session: only the Standard purchase paid it.
    assert.equal(treasuryDelta, BigInt(packConfig.prices[0]!), "treasury received the exact pack price");
    assert.equal(
      treasuryAfterBuy - treasuryJustBefore,
      Number(packConfig.prices[0]!),
      "treasury delta across the buy & rip click equals the pack price",
    );
    evidence.treasury = {
      address: treasury.toBase58(),
      balanceBeforeBrowser: String(treasuryBeforeBuy),
      balanceJustBeforeBuy: String(treasuryJustBefore),
      balanceAfterBuy: String(treasuryAfterBuy),
      deltaLamports: treasuryDelta.toString(),
    };
    checks.shopPurchasePaidExactPrice = true;
    checks.shopPackDrawnByVrfAndClaimed = true;
    log("bought pack ripped via UI", {
      packId: boughtPackId,
      mints: boughtMinted.mints,
      treasuryDelta: treasuryDelta.toString(),
    });
    evidence.tx.doubleClaimAttempt = undefined;

    // 7. Collection now shows 6 items; filter works.
    await page.locator("[data-testid=reveal-go-collection]").click();
    await page.waitForSelector("[data-testid=collection-page]", { timeout: 30_000 });
    for (const m of [...winMinted.mints, ...boughtMinted.mints]) {
      await page.waitForSelector(`[data-testid=collection-item-${m}]`, { timeout: 30_000 });
    }
    const countText6 = (await page.locator("[data-testid=collection-count]").innerText()).trim();
    assert.ok(/6\s+items owned/i.test(countText6), `collection count shows 6 (${countText6})`);
    const allCollectionDom = await page.evaluate(() =>
      Array.from(document.querySelectorAll("[data-testid^=collection-item-]")).map((el) => ({
        mint: (el as HTMLElement).dataset.mint ?? "",
        slot: Number((el as HTMLElement).dataset.slot ?? -1),
        rarity: Number((el as HTMLElement).dataset.rarity ?? -1),
        explorerHref:
          (el.querySelector("a[data-testid=item-explorer-link]") as HTMLAnchorElement | null)?.href ?? "",
      })),
    );
    assert.equal(allCollectionDom.length, 6);
    const allItems = [...winDraw.items, ...boughtDraw.items];
    const cups = allItems.filter((it) => it.slot === 0).length;
    await page.locator("[data-testid=collection-filter-cup]").click();
    await sleep(200);
    const cupDom = await page.evaluate(() =>
      Array.from(document.querySelectorAll("[data-testid^=collection-item-]")).map(
        (el) => (el as HTMLElement).dataset.slot ?? "",
      ),
    );
    assert.equal(cupDom.length, cups, "cup filter shows only cup items");
    await page.locator("[data-testid=collection-filter-all]").click();
    await sleep(200);
    const legendaryCount = allItems.filter((it) => it.rarity === 3).length;
    const legendaryDom = Number(
      (await page.locator("[data-testid=rarity-count-3]").innerText()).trim(),
    );
    assert.equal(legendaryDom, legendaryCount, "legendary stat matches drawn items");
    await shot("phase7-collection-6.png");
    await shot("phase7-collection-full.png", true);
    const allDomAfter = await page.evaluate(() =>
      Array.from(document.querySelectorAll("[data-testid^=collection-item-]")).map((el) => ({
        mint: (el as HTMLElement).dataset.mint ?? "",
        explorerHref:
          (el.querySelector("a[data-testid=item-explorer-link]") as HTMLAnchorElement | null)?.href ?? "",
      })),
    );
    for (const c of allDomAfter) {
      assert.equal(c.explorerHref, explorerAddress(c.mint));
    }
    evidence.browser.collectionAfterBuy = allDomAfter;
    evidence.browser.collectionCountTextAfterBuy = countText6;
    evidence.boughtPack = {
      packId: boughtPackId,
      draw: boughtDraw,
      rulesExpected: boughtRules.expected,
      minted: boughtMinted,
      treasuryDelta: treasuryDelta.toString(),
    };
    checks.collectionPageShowsSixItemsAfterBuy = true;

    // 8. Explorer reachability (best-effort; explorer.solana.com may rate-limit automation).
    const explorerChecks = [];
    for (const m of winMinted.mints) {
      const res = await fetchWithTimeout(explorerAddress(m));
      explorerChecks.push({ mint: m, url: explorerAddress(m), ...res });
    }
    evidence.explorer = explorerChecks;
    evidence.explorerReachable = explorerChecks.some((e) => e.ok === true);
    if (!evidence.explorerReachable) {
      evidence.explorerNote =
        "explorer.solana.com returned rate-limit/non-200 to automated fetch; mints exist on devnet and links use canonical devnet explorer URLs.";
    }
    save();
    await ctx.close();
  } finally {
    await browser.close();
  }

  // ------------------------------------------------------------------ summary
  evidence.finishedAt = nowIso();
  evidence.durationMs = Date.now() - startedAt;
  checks.consoleErrorsEmpty = evidence.consoleErrors.length === 0;
  checks.pageErrorsEmpty = evidence.pageErrors.length === 0;
  evidence.ok = Object.values(checks).every(Boolean);
  save();
  log("checks", checks);
  console.log(`[phase7] evidence written to ${EVIDENCE_FILE} (${evidence.durationMs} ms)`);
  if (!evidence.ok) {
    console.error("[phase7] FAILED checks:", Object.entries(checks).filter(([, v]) => !v));
    process.exit(1);
  }
  console.log("[phase7] PASS");
}

main().catch((e) => {
  console.error("[phase7] ERROR", e);
  try {
    fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(EVIDENCE_DIR, "phase7-e2e-failure.json"),
      JSON.stringify({ at: nowIso(), error: errString(e), stack: e?.stack?.slice(0, 4000) }, null, 2),
    );
  } catch {
    // ignore
  }
  process.exit(1);
});
