// Phase 8 devnet end-to-end acceptance: cosmetics at the table.
//
// Flow:
//  1. Fresh devnet wallets A (host/seat 0) and B (challenger/seat 1), funded from the main wallet.
//  2. Each wallet buys Standard packs on-chain, runs the base-layer VRF draw, and claims them
//     until it owns at least one cup and one dice set (supply-1 SPL items, verified on-chain and
//     against @cupped/rules drawPack).
//  3. Each wallet opens /collection in its own Chrome context with its session key injected and
//     equips a cup and a dice set through the UI buttons (equip-item-<mint>). The on-chain
//     PlayerProfile PDA is verified to hold the exact mint/rarity/seed of the claimed PackDraw items.
//  4. A real 2-player match runs on the Private ER (delegation, private permissions, VRF roll).
//     While round 1 is live:
//       - Browser A and Browser B open /t/:id and each sees BOTH seats' equipped cup and dice
//         badges rendered from the item seeds (title = procedural item name from the seed, inline
//         SVG with data-slot/data-rarity), so each browser shows the opponent's cosmetics.
//       - A third wallet-less browser opens /watch/:id and sees both seats' equipped cosmetics
//         rendered from the public /api/matches/:id cosmetics view (read from public base
//         PlayerProfile PDAs by the indexer; no hand/salt fields).
//  5. The players' browser tabs are closed and Node finishes the match deterministically on the
//     Private ER (A wins in 5 rounds), scrubs hands, submits finish_match and verifies base
//     settlement; the spectator page updates to the final result.
//  6. Negative devnet check: wallet B tries to equip an item minted in A's claimed pack with A's
//     existing ATA (so account decoding passes) -> fails Unauthorized; B's profile is unchanged.
//
// Env: SOLANA_RPC_ENDPOINT (devnet), SOLANA_KEYPAIR (main wallet = Admin). Requires the API
// server (http://localhost:8787) and Vite dev server (http://localhost:5173) to be running.
// Usage: npm run e2e:phase8   (HEADED=1 to watch the browsers)

import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
  EPHEMERAL_VAULT_ID,
  GetCommitmentSignature,
  MAGIC_CONTEXT_ID,
  MAGIC_PROGRAM_ID,
  PERMISSION_PROGRAM_ID,
  getAuthToken,
} from "@magicblock-labs/ephemeral-rollups-sdk";
import nacl from "tweetnacl";
import { chromium, type Browser, type Page } from "playwright-core";
import { drawPack, generateItemVisual } from "@cupped/rules";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  DELEGATION_PROGRAM_ID,
  PACK_STATUS,
  PACK_TYPE,
  STATUS,
  TOKEN_PROGRAM_ID,
  buyPackTx,
  claimPackTx,
  collectionPda,
  configPda,
  decodeAccount,
  decodeEventsFromLogs,
  handPda,
  itemMintPda,
  makeProgram,
  matchPda,
  normalizePackDraw,
  normalizePlayerProfile,
  packConfigPda,
  packDrawPda,
  permissionPda,
  profilePda,
  requestPackDrawTx,
  vaultPda,
  type PublicPackDraw,
  type PublicPackItem,
  type PublicPlayerProfile,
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
const EVIDENCE_FILE = path.join(EVIDENCE_DIR, "phase8-e2e.json");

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

/** Send + confirm a base tx; if confirmation times out ambiguously, check the signature status. */
async function rpcRecovered(
  connection: Connection,
  send: () => Promise<string>,
  label: string,
): Promise<string> {
  try {
    return await send();
  } catch (e: any) {
    const sig: string | undefined = e?.signature ?? e?.txid;
    if (!sig) throw e;
    console.warn(`[phase8] ${label} confirmation ambiguous; checking ${sig}`);
    const status = await waitFor(
      async () => {
        const res = await connection.getSignatureStatuses([sig], {
          searchTransactionHistory: true,
        });
        const st = res.value[0];
        if (!st) return null;
        if (st.err) throw new Error(`${label} failed on-chain: ${JSON.stringify(st.err)}`);
        return st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized"
          ? st
          : null;
      },
      { timeoutMs: 90_000, intervalMs: 1000, label: `${label} signature status` },
    );
    if (status.err) throw new Error(`${label} failed on-chain: ${JSON.stringify(status.err)}`);
    return sig;
  }
}

function errString(e: any): string {
  if (!e) return String(e);
  const parts = [e.message ?? String(e)];
  if (e.logs) parts.push(`logs: ${JSON.stringify(e.logs).slice(0, 600)}`);
  if (e.code) parts.push(`code: ${e.code}`);
  return parts.join(" | ");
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
    SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: recipient, lamports: need }),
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

async function readProfile(owner: PublicKey): Promise<PublicPlayerProfile> {
  const info = await baseConn().getAccountInfo(profilePda(owner), "confirmed");
  assert.ok(info, "PlayerProfile PDA exists");
  assert.equal(info!.data.length, 125, "PlayerProfile account is 8-byte discriminator + 117 bytes");
  return normalizePlayerProfile(decodeAccount("PlayerProfile", Buffer.from(info!.data)));
}

function verifyItemsAgainstRules(draw: PublicPackDraw) {
  const rnd = Uint8Array.from(Buffer.from(draw.randomness, "hex"));
  const res = drawPack(draw.packType as 0 | 1 | 2, rnd);
  assert.equal(res.ok, true, "rules drawPack must succeed for valid odds");
  const expected = res.ok ? res.value : [];
  assert.equal(draw.items.length, 3);
  for (let i = 0; i < 3; i++) {
    const want = expected[i]!;
    const got = draw.items[i]!;
    assert.equal(got.slot, want.slot);
    assert.equal(got.rarity, want.rarity);
    assert.equal(got.seed, want.seed);
  }
}

function ataFor(owner: PublicKey, mint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [owner.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), mint.toBuffer()],
    ASSOCIATED_TOKEN_PROGRAM_ID,
  )[0];
}

async function verifyMintedOnChain(owner: Keypair, draw: PublicPackDraw): Promise<string[]> {
  const drawPda = packDrawPda(draw.packId);
  const mints = [0, 1, 2].map((i) => itemMintPda(drawPda, i));
  const atas = mints.map((m) => ataFor(owner.publicKey, m));
  assert.deepEqual(draw.mints, mints.map((m) => m.toBase58()));
  for (let i = 0; i < 3; i++) {
    const mintInfo = await baseConn().getAccountInfo(mints[i]!, "confirmed");
    assert.ok(mintInfo, `mint ${i} exists`);
    assert.equal(mintInfo!.owner.toBase58(), TOKEN_PROGRAM_ID.toBase58());
    const mint = decodeMint(Buffer.from(mintInfo!.data));
    assert.equal(mint.decimals, 0);
    assert.equal(mint.supply, 1n);
    assert.equal(mint.isInitialized, true);
    const ataInfo = await baseConn().getAccountInfo(atas[i]!, "confirmed");
    assert.ok(ataInfo, `ATA ${i} exists`);
    const token = decodeTokenAccount(Buffer.from(ataInfo!.data));
    assert.equal(token.mint.toBase58(), mints[i]!.toBase58());
    assert.equal(token.owner.toBase58(), owner.publicKey.toBase58());
    assert.equal(token.amount, 1n);
  }
  return mints.map((m) => m.toBase58());
}

interface OwnedItemRec {
  packId: string;
  itemIndex: number;
  item: PublicPackItem;
  mint: string;
}

function collectItems(packs: PublicPackDraw[]): OwnedItemRec[] {
  const out: OwnedItemRec[] = [];
  for (const p of packs) {
    if (p.status !== PACK_STATUS.CLAIMED) continue;
    p.items.forEach((item, itemIndex) => {
      const mint = p.mints[itemIndex];
      if (mint) out.push({ packId: p.packId, itemIndex, item, mint });
    });
  }
  return out;
}

async function buyAndClaimPack(wallet: Keypair): Promise<{ draw: PublicPackDraw; buySig: string; requestSig: string; claimSig: string }> {
  const { program } = makeProgram(baseConn(), wallet);
  let packId = "";
  let buySig = "";
  let lastErr: any = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const info = await baseConn().getAccountInfo(collectionPda(), "confirmed");
    const col: any = decodeAccount("Collection", Buffer.from(info!.data));
    const id = BigInt(String(col.nextPackId));
    try {
      const res = await buyPackTx(program, {
        buyer: wallet.publicKey,
        packType: PACK_TYPE.STANDARD,
        packId: id,
        treasury: new PublicKey(
          decodeAccount<any>("Config", Buffer.from((await baseConn().getAccountInfo(configPda(), "confirmed"))!.data)).treasury,
        ),
      });
      packId = String(id);
      buySig = res.sig;
      break;
    } catch (e) {
      lastErr = e;
      await sleep(500);
    }
  }
  if (!buySig) throw lastErr ?? new Error("buy pack failed");

  let requestSig = "";
  try {
    requestSig = await requestPackDrawTx(program, { owner: wallet.publicKey, packId });
  } catch (e) {
    lastErr = e;
    await sleep(1200);
    requestSig = await requestPackDrawTx(program, { owner: wallet.publicKey, packId });
  }
  await waitFor(
    async () => {
      const d = await readPackDraw(packId);
      return d.status >= PACK_STATUS.DRAWN ? d : null;
    },
    { timeoutMs: 150_000, intervalMs: 1200, label: `PackDraw #${packId} VRF draw` },
  );

  let claimSig = "";
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await claimPackTx(program, { owner: wallet.publicKey, packId });
      claimSig = res.sig;
      break;
    } catch (e) {
      lastErr = e;
      await sleep(600);
    }
  }
  if (!claimSig) throw lastErr ?? new Error("claim pack failed");
  const claimDraw = await readPackDraw(packId);
  assert.equal(claimDraw.status, PACK_STATUS.CLAIMED);
  assert.equal(claimDraw.owner, wallet.publicKey.toBase58());
  return { draw: claimDraw, buySig, requestSig, claimSig };
}

async function acquireCosmetics(wallet: Keypair, label: string) {
  const packs: PublicPackDraw[] = [];
  const log: any[] = [];
  for (let n = 0; n < 4; n++) {
    const items = collectItems(packs);
    if (items.some((i) => i.item.slot === 0) && items.some((i) => i.item.slot === 1)) break;
    const res = await buyAndClaimPack(wallet);
    verifyItemsAgainstRules(res.draw);
    const mints = await verifyMintedOnChain(wallet, res.draw);
    packs.push(res.draw);
    log.push({
      packId: res.draw.packId,
      buySig: res.buySig,
      requestSig: res.requestSig,
      claimSig: res.claimSig,
      randomness: res.draw.randomness,
      items: res.draw.items,
      mints,
    });
  }
  const items = collectItems(packs);
  const cup = items.find((i) => i.item.slot === 0);
  const dice = items.find((i) => i.item.slot === 1);
  if (!cup || !dice) throw new Error(`${label}: no cup + dice set after 4 packs`);
  return { packs, items, cup, dice, log };
}

interface SeatCosmeticsDom {
  cup: {
    equipped: string | null;
    mint: string;
    seed: string;
    title: string;
    hasSvg: boolean;
    svgSlot: string | null;
    svgRarity: string | null;
    ghost: boolean;
  } | null;
  dice: {
    equipped: string | null;
    mint: string;
    seed: string;
    title: string;
    hasSvg: boolean;
    svgSlot: string | null;
    svgRarity: string | null;
    ghost: boolean;
  } | null;
}

async function readSeatCosmetics(page: Page, prefix: string, seat: number): Promise<SeatCosmeticsDom> {
  return page.evaluate(
    ({ prefix, seat }) => {
      const cupEl = document.querySelector(
        `[data-testid="${prefix}-${seat}-cup"]`,
      ) as HTMLElement | null;
      const diceEl = document.querySelector(
        `[data-testid="${prefix}-${seat}-dice"]`,
      ) as HTMLElement | null;
      const cupSvg = cupEl?.querySelector("svg.item-art") ?? null;
      const diceSvg = diceEl?.querySelector("svg.item-art") ?? null;
      return {
        cup: cupEl
          ? {
              equipped: cupEl.getAttribute("data-equipped"),
              mint: cupEl.dataset.mint ?? "",
              seed: cupEl.dataset.seed ?? "",
              title: cupEl.getAttribute("title") ?? "",
              hasSvg: Boolean(cupSvg),
              svgSlot: cupSvg?.getAttribute("data-slot") ?? null,
              svgRarity: cupSvg?.getAttribute("data-rarity") ?? null,
              ghost: Boolean(cupEl.querySelector(".cosmetic-badge__ghost")),
            }
          : null,
        dice: diceEl
          ? {
              equipped: diceEl.getAttribute("data-equipped"),
              mint: diceEl.dataset.mint ?? "",
              seed: diceEl.dataset.seed ?? "",
              title: diceEl.getAttribute("title") ?? "",
              hasSvg: Boolean(diceSvg),
              svgSlot: diceSvg?.getAttribute("data-slot") ?? null,
              svgRarity: diceSvg?.getAttribute("data-rarity") ?? null,
              ghost: Boolean(diceEl.querySelector(".cosmetic-badge__ghost")),
            }
          : null,
      };
    },
    { prefix, seat },
  );
}

function assertCosmeticMatches(
  dom: SeatCosmeticsDom,
  expected: { cup: OwnedItemRec; dice: OwnedItemRec },
  label: string,
) {
  for (const slot of ["cup", "dice"] as const) {
    const got = dom[slot];
    const want = expected[slot];
    assert.ok(got, `${label}: ${slot} badge exists`);
    assert.equal(got!.equipped, "true", `${label}: ${slot} equipped`);
    assert.equal(got!.mint, want.mint, `${label}: ${slot} mint`);
    assert.equal(got!.seed, want.item.seed, `${label}: ${slot} seed`);
    assert.equal(got!.hasSvg, true, `${label}: ${slot} rendered inline SVG`);
    assert.equal(got!.ghost, false, `${label}: ${slot} not ghost`);
    assert.equal(got!.svgSlot, String(want.item.slot), `${label}: ${slot} svg data-slot`);
    assert.equal(got!.svgRarity, String(want.item.rarity), `${label}: ${slot} svg data-rarity`);
    const visual = generateItemVisual(want.item.seed);
    assert.ok(
      got!.title.includes(visual.name),
      `${label}: ${slot} title "${got!.title}" includes procedural name "${visual.name}" derived from seed`,
    );
  }
}

async function main() {
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  baseConn();
  const startedAt = Date.now();
  const checks: Record<string, boolean> = {};
  const evidence: any = {
    phase: 8,
    startedAt: nowIso(),
    webUrl: WEB_URL,
    apiUrl: API_URL,
    baseRpc: baseRpcUrl(),
    teeFqdn: TEE_FQDN,
    programId: PROGRAM_ID.toBase58(),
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
    console.log(`[phase8] ${msg}${data !== undefined ? " " + JSON.stringify(data).slice(0, 400) : ""}`);
  };

  const health = await fetch(`${API_URL}/api/health`).then((r) => r.json()).catch(() => null);
  assert.equal(health?.ok, true, `API server must be up at ${API_URL}`);
  assert.equal(health?.indexer?.ready, true, "indexer must be ready");
  const webRes = await fetch(WEB_URL).catch(() => null);
  assert.ok(webRes && webRes.ok, `web dev server is not reachable at ${WEB_URL}`);
  console.log("[phase8] preflight ok");

  const mainWallet = loadKeypairFile(expandHome(defaultMainWalletPath()));
  const cfgInfo = await baseConn().getAccountInfo(configPda(), "confirmed");
  assert.ok(cfgInfo, "Config exists");
  const cfg: any = decodeAccount("Config", Buffer.from(cfgInfo!.data));
  assert.equal(cfg.admin.toBase58(), mainWallet.publicKey.toBase58(), "main wallet must be Config admin");
  const treasury = new PublicKey(cfg.treasury);
  const pcInfo = await baseConn().getAccountInfo(packConfigPda(), "confirmed");
  assert.ok(pcInfo, "PackConfig exists");
  evidence.config = {
    admin: cfg.admin.toBase58(),
    treasury: treasury.toBase58(),
    nextMatchId: String(cfg.nextMatchId),
  };

  // ---------------------------------------------------------------- players + cosmetics
  const playerA = Keypair.generate();
  const playerB = Keypair.generate();
  writeKeypairFile("e2e-phase8-player-a", playerA);
  writeKeypairFile("e2e-phase8-player-b", playerB);
  const fundMin = BigInt(Math.floor(0.2 * LAMPORTS_PER_SOL));
  const fundA = await ensureLamports(baseConn(), mainWallet, playerA.publicKey, fundMin);
  const fundB = await ensureLamports(baseConn(), mainWallet, playerB.publicKey, fundMin);
  if (fundA) evidence.tx.fundA = fundA;
  if (fundB) evidence.tx.fundB = fundB;
  evidence.playerA = playerA.publicKey.toBase58();
  evidence.playerB = playerB.publicKey.toBase58();
  log("funded players", { A: evidence.playerA, B: evidence.playerB });

  const cosA = await acquireCosmetics(playerA, "playerA");
  const cosB = await acquireCosmetics(playerB, "playerB");
  evidence.playerA_items = {
    packs: cosA.log,
    equippedChoice: {
      cup: { mint: cosA.cup.mint, packId: cosA.cup.packId, itemIndex: cosA.cup.itemIndex, item: cosA.cup.item },
      dice: { mint: cosA.dice.mint, packId: cosA.dice.packId, itemIndex: cosA.dice.itemIndex, item: cosA.dice.item },
    },
  };
  evidence.playerB_items = {
    packs: cosB.log,
    equippedChoice: {
      cup: { mint: cosB.cup.mint, packId: cosB.cup.packId, itemIndex: cosB.cup.itemIndex, item: cosB.cup.item },
      dice: { mint: cosB.dice.mint, packId: cosB.dice.packId, itemIndex: cosB.dice.itemIndex, item: cosB.dice.item },
    },
  };
  checks.packsDrawnByVrfAndItemsMinted = true;
  log("owned items ready", {
    A: cosA.items.map((i) => `${i.item.slot === 0 ? "cup" : "dice"}\u00b7${i.mint.slice(0, 6)}`),
    B: cosB.items.map((i) => `${i.item.slot === 0 ? "cup" : "dice"}\u00b7${i.mint.slice(0, 6)}`),
  });
  save();

  // ---------------------------------------------------------------- browser setup
  const browser: Browser = await chromium.launch({
    channel: "chrome",
    headless: !HEADED,
    args: ["--disable-dev-shm-usage"],
  });
  const consoleErrors: string[] = evidence.consoleErrors;
  const pageErrors: string[] = evidence.pageErrors;
  const shot = async (page: Page, name: string, fullPage = false) => {
    await page.screenshot({ path: path.join(EVIDENCE_DIR, name), fullPage }).catch(() => {});
    if (!evidence.screenshots.includes(name)) evidence.screenshots.push(name);
  };
  const watchPage = (page: Page, label: string) => {
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(`${label}: ${msg.text().slice(0, 300)}`);
    });
    page.on("pageerror", (err) => pageErrors.push(`${label}: ${String(err).slice(0, 300)}`));
  };
  const sessionContext = async (kp: Keypair, label: string) => {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1020 } });
    await ctx.addInitScript(
      (secretKey: number[]) => {
        localStorage.setItem(
          "cupped.session.v1",
          JSON.stringify({ version: 1, secretKey, createdAt: new Date().toISOString() }),
        );
      },
      Array.from(kp.secretKey),
    );
    const page = await ctx.newPage();
    watchPage(page, label);
    return { ctx, page };
  };

  let ctxA: Awaited<ReturnType<typeof sessionContext>> | null = null;
  let ctxB: Awaited<ReturnType<typeof sessionContext>> | null = null;
  let specCtx: Awaited<ReturnType<Browser["newContext"]>> | null = null;
  let matchId = "";
  try {
    ctxA = await sessionContext(playerA, "A");
    ctxB = await sessionContext(playerB, "B");

    // ------------------------------------------------------------ equip via UI (/collection)
    const equipViaUi = async (
      page: Page,
      cos: typeof cosA,
      label: string,
    ) => {
      await page.goto(`${WEB_URL}/collection`, { waitUntil: "domcontentloaded" });
      await page.waitForSelector("[data-testid=collection-page]", { timeout: 30_000 });
      for (const target of [cos.cup, cos.dice]) {
        const attr = target === cos.cup ? "data-cup-mint" : "data-dice-mint";
        const slotLabel = target === cos.cup ? "cup" : "dice";
        const profileSelector = `[data-testid=equipped-profile][${attr}="${target.mint}"]`;
        await page.waitForSelector(`[data-testid=collection-item-${target.mint}]`, { timeout: 30_000 });
        await page.waitForSelector(`[data-testid=equip-item-${target.mint}]`, { timeout: 30_000 });
        let updated = false;
        let lastSeen = "";
        for (let attempt = 1; attempt <= 3 && !updated; attempt++) {
          if ((await page.locator(profileSelector).count()) > 0) {
            updated = true;
            break;
          }
          // Wait until the previous equip's busy state has cleared so React accepts the click.
          await page.waitForFunction(
            (id) => {
              const el = document.querySelector(
                `[data-testid="equip-item-${id}"]`,
              ) as HTMLButtonElement | null;
              return Boolean(el) && !el!.disabled;
            },
            target.mint,
            { timeout: 30_000 },
          );
          await page.locator(`[data-testid=equip-item-${target.mint}]`).click();
          try {
            await page.waitForSelector(profileSelector, { timeout: 15_000 });
            updated = true;
          } catch {
            const toasts = await page.locator(".toast__text").allInnerTexts().catch(() => []);
            lastSeen = `attempt ${attempt}: ${toasts.join(" | ") || "no toast"}`;
            console.warn(`[equip ${label} ${slotLabel}] ${lastSeen}`);
          }
        }
        if (!updated) {
          throw new Error(
            `${label}: equip ${slotLabel} (${target.mint}) did not update profile — ${lastSeen}`,
          );
        }
        await page.waitForSelector(`[data-testid=equipped-item-${target.mint}]`, { timeout: 30_000 });
      }
      const dom = await page.evaluate(() => {
        const profile = document.querySelector("[data-testid=equipped-profile]") as HTMLElement | null;
        const cupEl = document.querySelector('[data-testid="equipped-cup"]') as HTMLElement | null;
        const diceEl = document.querySelector('[data-testid="equipped-dice"]') as HTMLElement | null;
        const cupSvg = cupEl?.querySelector("svg.item-art") ?? null;
        const diceSvg = diceEl?.querySelector("svg.item-art") ?? null;
        return {
          cupMintAttr: profile?.getAttribute("data-cup-mint") ?? "",
          diceMintAttr: profile?.getAttribute("data-dice-mint") ?? "",
          cup: cupEl
            ? {
                equipped: cupEl.getAttribute("data-equipped"),
                mint: cupEl.dataset.mint ?? "",
                seed: cupEl.dataset.seed ?? "",
                title: cupEl.getAttribute("title") ?? "",
                hasSvg: Boolean(cupSvg),
              }
            : null,
          dice: diceEl
            ? {
                equipped: diceEl.getAttribute("data-equipped"),
                mint: diceEl.dataset.mint ?? "",
                seed: diceEl.dataset.seed ?? "",
                title: diceEl.getAttribute("title") ?? "",
                hasSvg: Boolean(diceSvg),
              }
            : null,
        };
      });
      assert.equal(dom.cupMintAttr, cos.cup.mint, `${label}: profile card data-cup-mint`);
      assert.equal(dom.diceMintAttr, cos.dice.mint, `${label}: profile card data-dice-mint`);
      for (const slot of ["cup", "dice"] as const) {
        const want = slot === "cup" ? cos.cup : cos.dice;
        const got = dom[slot];
        assert.ok(got, `${label}: equipped-${slot} badge`);
        assert.equal(got!.equipped, "true");
        assert.equal(got!.mint, want.mint);
        assert.equal(got!.seed, want.item.seed);
        assert.equal(got!.hasSvg, true);
        assert.ok(got!.title.includes(generateItemVisual(want.item.seed).name));
      }
      return dom;
    };

    const equipDomA = await equipViaUi(ctxA.page, cosA, "A");
    const equipDomB = await equipViaUi(ctxB.page, cosB, "B");
    const profA: PublicPlayerProfile = await readProfile(playerA.publicKey);
    const profB: PublicPlayerProfile = await readProfile(playerB.publicKey);
    for (const [prof, cos, label] of [
      [profA, cosA, "A"],
      [profB, cosB, "B"],
    ] as const) {
      assert.equal(prof.owner, label === "A" ? playerA.publicKey.toBase58() : playerB.publicKey.toBase58());
      assert.equal(prof.equippedCup?.mint, cos.cup.mint, `${label} profile cup mint`);
      assert.equal(prof.equippedCup?.rarity, cos.cup.item.rarity, `${label} profile cup rarity`);
      assert.equal(prof.equippedCup?.seed, cos.cup.item.seed, `${label} profile cup seed`);
      assert.equal(prof.equippedDice?.mint, cos.dice.mint, `${label} profile dice mint`);
      assert.equal(prof.equippedDice?.rarity, cos.dice.item.rarity, `${label} profile dice rarity`);
      assert.equal(prof.equippedDice?.seed, cos.dice.item.seed, `${label} profile dice seed`);
    }
    evidence.equipUi = { A: equipDomA, B: equipDomB };
    evidence.profiles = { A: profA, B: profB };
    await shot(ctxA.page, "phase8-collection-equipped-a.png");
    await shot(ctxB.page, "phase8-collection-equipped-b.png");
    checks.profileCreatedOnChain = true;
    checks.equippedStateMatchesClaimedItems = true;
    checks.equipButtonsUpdateUi = true;
    log("equipped via UI + on-chain profiles verified", { A: profA, B: profB });
    save();

    // ------------------------------------------------------------ negative: B equips A's item
    {
      const aPack = cosA.packs[cosA.packs.length - 1]!;
      const itemIndex = 0;
      const mint = itemMintPda(packDrawPda(aPack.packId), itemIndex);
      const ownerAta = ataFor(playerA.publicKey, mint);
      const { program: progB } = makeProgram(baseConn(), playerB);
      let negErr = "";
      try {
        await progB.methods
          .equip(new BN(aPack.packId), itemIndex)
          .accounts({
            owner: playerB.publicKey,
            profile: profilePda(playerB.publicKey),
            packDraw: packDrawPda(aPack.packId),
            mint,
            ownerAta,
            systemProgram: SystemProgram.programId,
          })
          .rpc();
      } catch (e) {
        negErr = errString(e);
      }
      assert.ok(
        /Unauthorized/.test(negErr),
        `B equipping A's item must fail Unauthorized (got: ${negErr.slice(0, 300)})`,
      );
      const profBAfter = await readProfile(playerB.publicKey);
      assert.equal(profBAfter.equippedCup?.mint, cosB.cup.mint, "B cup unchanged after failed equip");
      assert.equal(profBAfter.equippedDice?.mint, cosB.dice.mint, "B dice unchanged after failed equip");
      evidence.unownedEquip = {
        signer: playerB.publicKey.toBase58(),
        ownerOfPack: playerA.publicKey.toBase58(),
        packId: aPack.packId,
        itemIndex,
        mint: mint.toBase58(),
        error: negErr.slice(0, 700),
        profileUnchanged: true,
      };
      checks.unownedItemEquipRejected = true;
      log("unowned equip rejected Unauthorized", { error: negErr.slice(0, 180) });
      save();
    }

    // ------------------------------------------------------------ match setup on Private ER
    const stake = BigInt(String(cfg.minStake));
    matchId = String(cfg.nextMatchId);
    const matchKey = matchPda(matchId);
    const vaultKey = vaultPda(matchKey);
    const hand0 = handPda(matchKey, 0);
    const hand1 = handPda(matchKey, 1);
    const perm0 = permissionPda(hand0);
    const perm1 = permissionPda(hand1);
    const { program: aBase } = makeProgram(baseConn(), playerA);
    const { program: bBase } = makeProgram(baseConn(), playerB);

    evidence.match = {
      id: matchId,
      pda: matchKey.toBase58(),
      vault: vaultKey.toBase58(),
      stake: stake.toString(),
      host: playerA.publicKey.toBase58(),
      challenger: playerB.publicKey.toBase58(),
    };

    const conn0 = baseConn();
    const createSig = await rpcRecovered(
      conn0,
      () =>
        aBase.methods
          .createMatch(new BN(stake.toString()), 2, 0)
          .accounts({
            host: playerA.publicKey,
            config: configPda(),
            matchAccount: matchKey,
            vault: vaultKey,
            systemProgram: SystemProgram.programId,
          })
          .rpc(),
      "createMatch",
    );
    evidence.tx.createMatch = createSig;
    const joinSig = await rpcRecovered(
      conn0,
      () =>
        bBase.methods
          .joinMatch()
          .accounts({
            player: playerB.publicKey,
            matchAccount: matchKey,
            vault: vaultKey,
            systemProgram: SystemProgram.programId,
          })
          .rpc(),
      "joinMatch",
    );
    evidence.tx.joinMatch = joinSig;
    for (const seat of [0, 1]) {
      const sig = await rpcRecovered(
        conn0,
        () =>
          aBase.methods
            .initHand(seat)
            .accounts({
              payer: playerA.publicKey,
              matchAccount: matchKey,
              hand: handPda(matchKey, seat),
              systemProgram: SystemProgram.programId,
            })
            .rpc(),
        `initHand${seat}`,
      );
      evidence.tx[`initHand${seat}`] = sig;
    }
    for (const seat of [0, 1]) {
      const sig = await rpcRecovered(
        conn0,
        () =>
          aBase.methods
            .delegateHand(seat)
            .accounts({
              host: playerA.publicKey,
              matchAccount: matchKey,
              hand: handPda(matchKey, seat),
            })
            .rpc(),
        `delegateHand${seat}`,
      );
      evidence.tx[`delegateHand${seat}`] = sig;
      await waitForOwner(baseConn(), handPda(matchKey, seat), DELEGATION_PROGRAM_ID, `hand ${seat} delegated`);
    }
    evidence.tx.startMatch = await rpcRecovered(
      conn0,
      () =>
        aBase.methods
          .startMatch()
          .accounts({ host: playerA.publicKey, matchAccount: matchKey })
          .remainingAccounts(remaining([hand0, hand1], true))
          .rpc(),
      "startMatch",
    );
    evidence.tx.delegateMatch = await rpcRecovered(
      conn0,
      () =>
        aBase.methods
          .delegateMatch(new BN(matchId))
          .accounts({ host: playerA.publicKey, matchAccount: matchKey })
          .rpc(),
      "delegateMatch",
    );
    await waitForOwner(baseConn(), matchKey, DELEGATION_PROGRAM_ID, "match delegated");
    log("base setup + delegation done", { matchId });

    const authA = await getTeeAuth(playerA);
    const authB = await getTeeAuth(playerB);
    const teeConnA = new Connection(authA.endpoint, "confirmed");
    const teeConnB = new Connection(authB.endpoint, "confirmed");
    const { program: teeA } = makeProgram(teeConnA, playerA);
    const { program: teeB } = makeProgram(teeConnB, playerB);
    await waitForOwner(teeConnA, matchKey, PROGRAM_ID, "TEE serves Match");
    await waitForOwner(teeConnA, hand0, PROGRAM_ID, "TEE serves Hand 0");
    await waitForOwner(teeConnB, hand1, PROGRAM_ID, "TEE serves Hand 1");

    for (const seat of [0, 1]) {
      const actor = seat === 0 ? playerA : playerB;
      const tee = seat === 0 ? teeA : teeB;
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

    async function requestAndAwaitRoll(currentMatch: any): Promise<any> {
      const requestedRound = num(currentMatch.round) + 1;
      const nonce = num(currentMatch.vrfNonce) + 1;
      const sig = await teeA.methods
        .requestRoll()
        .accounts({ payer: playerA.publicKey, matchAccount: matchKey })
        .remainingAccounts(remaining([hand0, hand1, perm0, perm1], true))
        .rpc();
      const fulfilled = await waitFor(
        async () => {
          const m = await teeA.account.match.fetch(matchKey);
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

    let current = await teeA.account.match.fetch(matchKey);
    assert.equal(current.status, STATUS.DELEGATED);
    const firstRoll = await requestAndAwaitRoll(current);
    evidence.tx.requestRoll1 = firstRoll.sig;
    evidence.match.firstRoll = { round: firstRoll.requestedRound, nonce: firstRoll.nonce, sig: firstRoll.sig };
    const rolls: any[] = [{ round: firstRoll.requestedRound, nonce: firstRoll.nonce, sig: firstRoll.sig }];
    current = firstRoll.match;
    log("round 1 live; opening table + spectator browsers");

    // ------------------------------------------------------------ browsers at the table
    await Promise.all([
      ctxA.page.goto(`${WEB_URL}/t/${matchId}`, { waitUntil: "domcontentloaded" }),
      ctxB.page.goto(`${WEB_URL}/t/${matchId}`, { waitUntil: "domcontentloaded" }),
    ]);
    specCtx = await browser.newContext({ viewport: { width: 1440, height: 1020 } });
    const spectator = await specCtx.newPage();
    watchPage(spectator, "spectator");
    const apiResponses: any[] = [];
    spectator.on("response", async (res) => {
      if (res.url().includes("/api/matches") && !res.url().endsWith("/stream")) {
        try {
          const body = await res.json();
          apiResponses.push({ url: res.url(), body });
        } catch {
          // ignore non-JSON
        }
      }
    });
    await spectator.goto(`${WEB_URL}/watch/${matchId}`, { waitUntil: "domcontentloaded" });

    const tableSelectors = (seat: number) => [
      `[data-testid=table-page]`,
      `[data-testid=seat-${seat}-cup][data-equipped=true]`,
      `[data-testid=seat-${seat}-dice][data-equipped=true]`,
    ];
    await Promise.all([
      ...tableSelectors(0).map((s) => ctxA!.page.waitForSelector(s, { timeout: 45_000 })),
      ...tableSelectors(1).map((s) => ctxA!.page.waitForSelector(s, { timeout: 45_000 })),
      ...tableSelectors(0).map((s) => ctxB!.page.waitForSelector(s, { timeout: 45_000 })),
      ...tableSelectors(1).map((s) => ctxB!.page.waitForSelector(s, { timeout: 45_000 })),
      spectator.waitForSelector("[data-testid=watch-page]", { timeout: 45_000 }),
      spectator.waitForSelector("[data-testid=watch-seat-0-cup][data-equipped=true]", { timeout: 45_000 }),
      spectator.waitForSelector("[data-testid=watch-seat-0-dice][data-equipped=true]", { timeout: 45_000 }),
      spectator.waitForSelector("[data-testid=watch-seat-1-cup][data-equipped=true]", { timeout: 45_000 }),
      spectator.waitForSelector("[data-testid=watch-seat-1-dice][data-equipped=true]", { timeout: 45_000 }),
    ]);

    const tableA = {
      seat0: await readSeatCosmetics(ctxA.page, "seat", 0),
      seat1: await readSeatCosmetics(ctxA.page, "seat", 1),
    };
    const tableB = {
      seat0: await readSeatCosmetics(ctxB.page, "seat", 0),
      seat1: await readSeatCosmetics(ctxB.page, "seat", 1),
    };
    assertCosmeticMatches(tableA.seat0, cosA, "A view seat 0 (own)");
    assertCosmeticMatches(tableA.seat1, cosB, "A view seat 1 (opponent)");
    assertCosmeticMatches(tableB.seat0, cosA, "B view seat 0 (opponent)");
    assertCosmeticMatches(tableB.seat1, cosB, "B view seat 1 (own)");

    const watch = {
      seat0: await readSeatCosmetics(spectator, "watch-seat", 0),
      seat1: await readSeatCosmetics(spectator, "watch-seat", 1),
    };
    assertCosmeticMatches(watch.seat0, cosA, "spectator seat 0");
    assertCosmeticMatches(watch.seat1, cosB, "spectator seat 1");

    const spectatorLocalStorage = await spectator.evaluate(() => localStorage.length);
    assert.equal(spectatorLocalStorage, 0, "spectator context has no wallet/localStorage");
    const spectatorBadge = await spectator.evaluate(() => {
      const text = document.body.innerText.toLowerCase();
      return text.includes("spectator") && text.includes("no wallet");
    });
    assert.equal(spectatorBadge, true, "spectator page shows no-wallet spectator badge");

    const apiMatch = await waitFor(
      async () => {
        const res = await fetch(`${API_URL}/api/matches/${matchId}`).then((r) => r.json()).catch(() => null);
        if (!res?.ok || !res.match?.cosmetics) return null;
        const cups = res.match.cosmetics.filter((c: any) => c.cup).length;
        const dice = res.match.cosmetics.filter((c: any) => c.dice).length;
        return cups === 2 && dice === 2 ? res.match : null;
      },
      { timeoutMs: 30_000, intervalMs: 600, label: "API cosmetics for both seats" },
    );
    const apiCosmeticsByOwner = Object.fromEntries(
      (apiMatch.cosmetics as any[]).map((c) => [c.owner, { seat: c.seat, cup: c.cup, dice: c.dice }]),
    );
    assert.deepEqual(apiCosmeticsByOwner[playerA.publicKey.toBase58()]?.cup, profA.equippedCup);
    assert.deepEqual(apiCosmeticsByOwner[playerA.publicKey.toBase58()]?.dice, profA.equippedDice);
    assert.deepEqual(apiCosmeticsByOwner[playerB.publicKey.toBase58()]?.cup, profB.equippedCup);
    assert.deepEqual(apiCosmeticsByOwner[playerB.publicKey.toBase58()]?.dice, profB.equippedDice);
    const apiText = JSON.stringify(apiMatch);
    const forbidden = ["hand", "salt", "secret", "hiddenHand", "handDice"];
    const apiForbiddenHits = forbidden.filter((k) => apiText.toLowerCase().includes(`"${k.toLowerCase()}"`));
    assert.deepEqual(apiForbiddenHits, [], "public API match view has no hand/salt/secret keys");
    const revealedBeforeChallenge = (apiMatch.revealedDice ?? []).flat().every((n: number) => n === 0);
    assert.equal(revealedBeforeChallenge, true, "pre-challenge API view has zero revealed dice");

    evidence.tableBrowsers = { A: tableA, B: tableB };
    evidence.spectator = {
      cosmetics: watch,
      localStorageKeys: spectatorLocalStorage,
      noWalletBadge: spectatorBadge,
      apiResponsesObserved: apiResponses.length,
    };
    evidence.apiMatchCosmetics = apiMatch.cosmetics;
    evidence.apiForbiddenHits = apiForbiddenHits;

    await Promise.all([
      shot(ctxA.page, "phase8-table-a.png"),
      shot(ctxB.page, "phase8-table-b.png"),
      shot(spectator, "phase8-watch-live.png"),
    ]);
    checks.twoBrowsersSeeEachOthersCosmetics = true;
    checks.cosmeticsRenderedFromSeeds = true;
    checks.spectatorSeesEquippedCosmetics = true;
    checks.spectatorHasNoWallet = true;
    checks.apiCosmeticsMatchProfiles = true;
    checks.apiHasNoHiddenHandFields = true;
    log("browser + spectator cosmetics verified; closing player tabs to finish match");
    save();

    // Close player tabs before driving the remaining rounds so only Node plays.
    await ctxA.ctx.close();
    await ctxB.ctx.close();
    ctxA = null;
    ctxB = null;

    // ------------------------------------------------------------ finish match deterministically
    const rounds: any[] = [];
    let guard = 0;
    while (current.status !== STATUS.FINISHED) {
      if (++guard > 10) throw new Error("too many rounds in phase8 match loop");
      const round = num(current.round);
      const h0 = await teeA.account.hand.fetch(hand0);
      const h1 = await teeB.account.hand.fetch(hand1);
      const dice0 = Array.from(h0.dice as number[]).slice(0, num(current.diceCount[0]));
      const dice1 = Array.from(h1.dice as number[]).slice(0, num(current.diceCount[1]));
      for (let seat = 0; seat < 2; seat++) {
        const h = seat === 0 ? h0 : h1;
        const dice = seat === 0 ? dice0 : dice1;
        assert.equal(num(h.round), round);
        assert.ok(dice.every((d) => d >= 1 && d <= 6));
        const salt = Buffer.from(h.salt as number[]);
        assert.ok(salt.some((b) => b !== 0));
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
        // A bids the exact true count of the most common face.
        let bestFace = 1;
        for (let f = 2; f <= 6; f++) {
          if ((counts[f - 1] ?? 0) > (counts[bestFace - 1] ?? 0)) bestFace = f;
        }
        bidFace = bestFace;
        bidQty = counts[bestFace - 1]!;
        bidder = playerA;
        bidderTee = teeA;
      } else {
        // B starts: bids more 1s than exist (deliberately false).
        bidFace = 1;
        bidQty = (counts[0] ?? 0) + 1;
        bidder = playerB;
        bidderTee = teeB;
      }
      assert.ok(bidQty >= 1 && bidQty <= 2 * allDice.length);
      await bidderTee.methods
        .placeBid(bidQty, bidFace)
        .accounts({ player: bidder.publicKey, matchAccount: matchKey })
        .rpc();
      current = await teeA.account.match.fetch(matchKey);
      assert.equal(current.standingBidQty, bidQty);
      assert.equal(current.standingBidFace, bidFace);
      const challengerSeat = num(current.turnSeat);
      assert.notEqual(challengerSeat, turnSeat);
      const challenger = challengerSeat === 0 ? playerA : playerB;
      const challengerTee = challengerSeat === 0 ? teeA : teeB;
      const actualCount = allDice.filter((d) => d === bidFace).length;
      const bidderWins = actualCount >= bidQty;
      assert.equal(bidderWins, turnSeat === 0);
      const expectedLoser = bidderWins ? challengerSeat : turnSeat;
      assert.equal(expectedLoser, 1);
      const challengeSig = await challengerTee.methods
        .challenge()
        .accounts({ player: challenger.publicKey, matchAccount: matchKey })
        .remainingAccounts(remaining([hand0, hand1], true))
        .rpc();
      current = await teeA.account.match.fetch(matchKey);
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
      });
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
      finalRanking: Array.from(current.finalRanking as number[]).slice(0, 2),
    };
    assert.equal(current.winnerSeat, 0);
    checks.matchCompletedOnPrivateEr = true;

    for (const seat of [0, 1]) {
      const hand = handPda(matchKey, seat);
      const sig = await teeA.methods
        .scrubHand(seat)
        .accounts({
          payer: playerA.publicKey,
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
    const finishSig = await teeA.methods
      .finishMatch()
      .accounts({
        payer: playerA.publicKey,
        matchAccount: matchKey,
        config: configPda(),
        magicProgram: MAGIC_PROGRAM_ID,
        magicContext: MAGIC_CONTEXT_ID,
      })
      .remainingAccounts([
        ...remaining([hand0, hand1], true),
        ...remaining([perm0, perm1], false),
        ...remaining([playerA.publicKey, playerB.publicKey], false),
      ])
      .rpc();
    evidence.tx.finishMatchEr = finishSig;
    const baseSig = await waitFor(
      async () => {
        try {
          const sig = await GetCommitmentSignature(finishSig, teeConnA);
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
    const baseVault: any = await makeProgram(baseConn(), mainWallet).program.account.vault.fetch(vaultKey);
    const baseMatch: any = await makeProgram(baseConn(), mainWallet).program.account.match.fetch(matchKey);
    assert.equal(baseVault.settled, true, "Vault settled on base");
    assert.equal(Number(baseVault.totalPaidOut), Number(2n * stake));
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
    log("match settled on base", { baseSig, slot: baseTx?.slot });

    // Spectator updates to the final result with no wallet.
    await spectator.waitForSelector("[data-testid=watch-result]", { timeout: 60_000 });
    const resultText = (await spectator.locator("[data-testid=watch-result]").innerText()).replace(/\s+/g, " ").trim();
    assert.ok(/Host/i.test(resultText) || /takes the pot/i.test(resultText), "watch result names winner");
    const specLocalAfter = await spectator.evaluate(() => localStorage.length);
    assert.equal(specLocalAfter, 0, "spectator still has no localStorage after settlement");
    await shot(spectator, "phase8-watch-result.png");
    evidence.spectator.resultText = resultText.slice(0, 400);
    checks.spectatorUpdatedToFinalResult = true;
    save();
  } finally {
    if (ctxA) await ctxA.ctx.close().catch(() => {});
    if (ctxB) await ctxB.ctx.close().catch(() => {});
    if (specCtx) await specCtx.close().catch(() => {});
    await browser.close().catch(() => {});
  }

  evidence.finishedAt = nowIso();
  evidence.durationMs = Date.now() - startedAt;
  checks.consoleErrorsEmpty = evidence.consoleErrors.length === 0;
  checks.pageErrorsEmpty = evidence.pageErrors.length === 0;
  evidence.ok = Object.values(checks).every(Boolean);
  save();
  log("checks", checks);
  console.log(`[phase8] evidence written to ${EVIDENCE_FILE} (${evidence.durationMs} ms)`);
  if (!evidence.ok) {
    console.error("[phase8] FAILED checks:", Object.entries(checks).filter(([, v]) => !v));
    process.exit(1);
  }
  console.log("[phase8] PASS");
}

main().catch((e) => {
  console.error("[phase8] ERROR", e);
  try {
    fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
    fs.writeFileSync(
      path.join(EVIDENCE_DIR, "phase8-e2e-failure.json"),
      JSON.stringify({ at: nowIso(), error: errString(e), stack: e?.stack?.slice(0, 4000) }, null, 2),
    );
  } catch {
    // ignore
  }
  process.exit(1);
});
