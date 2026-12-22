// Phase 9 devnet end-to-end acceptance: peer-to-peer Marketplace (M2 v0.2-theme).
//
// Flow:
//  1. Fresh devnet wallets A (seller) and B (buyer), funded from the main wallet.
//  2. Wallet A buys a Standard pack, runs base-layer VRF draw, and claims 3 SPL items.
//  3. Browser A (/collection) lists item 0 (0.01 SOL) and item 1 (0.02 SOL) via UI:
//       - Verifies Listing PDA + escrow ATA (amount=1) + seller ATA (amount=0).
//       - Negative: seller cannot equip a listed item (InvalidAssetAccount).
//  4. Browser A (/market) sees My Listings + rarity floors, cancels item 1 via UI:
//       - Verifies token returns to A's ATA (amount=1), Listing & escrow closed.
//       - Negative: buying cancelled/unlisted item 1 fails (AccountNotInitialized).
//       - Negative: seller A trying to buy own listing item 0 fails (SelfBuy).
//  5. Browser B (/market) sees active listing item 0 + rarity floor, clicks Buy:
//       - Verifies atomic swap: B's ATA receives 1 token, Listing & escrow closed,
//         treasury receives exact protocol fee (250 bps), seller receives net + rent,
//         ItemSold event emitted, and Recent Sales feed updates in the UI.
//  6. Browser B navigates to /collection, sees purchased item 0, and equips it:
//       - Verifies B's on-chain PlayerProfile PDA stores item 0's mint/rarity/seed.
//
// Env: SOLANA_RPC_ENDPOINT (devnet), SOLANA_KEYPAIR (main wallet). Requires API server
// (:8787) and Vite dev server (:5173) to be running.
// Usage: npm run e2e:phase9   (HEADED=1 to watch the browsers)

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
import { chromium, type Browser, type Page } from "playwright-core";
import { generateItemVisual } from "@cupped/rules";
import {
  PACK_STATUS,
  PACK_TYPE,
  associatedTokenAddress,
  buyItemTx,
  buyPackTx,
  claimPackTx,
  collectionPda,
  configPda,
  decodeAccount,
  decodeEventsFromLogs,
  equipTx,
  listingPda,
  makeProgram,
  normalizeConfig,
  normalizeListing,
  normalizePackDraw,
  normalizePlayerProfile,
  packDrawPda,
  profilePda,
  requestPackDrawTx,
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

const WEB_URL = (process.env.WEB_URL ?? "http://localhost:5173").replace(/\/+$/, "");
const API_URL = (process.env.API_URL ?? "http://localhost:8787").replace(/\/+$/, "");
const HEADED = process.env.HEADED === "1";
const EVIDENCE_DIR = path.join(REPO_ROOT, "evidence");
const EVIDENCE_FILE = path.join(EVIDENCE_DIR, "phase9-e2e.json");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();

function errString(e: any): string {
  return String(e?.message ?? e);
}

async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false>,
  opts: { timeoutMs?: number; intervalMs?: number; label?: string } = {},
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 120_000;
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

async function sendWithRetry(
  fn: () => Promise<string>,
  connection: Connection,
  label: string,
): Promise<string> {
  let lastErr: any = null;
  for (let i = 0; i < 4; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      const sigMatch = errString(e).match(/signature\s+([1-9A-HJ-NP-Za-km-z]{64,90})/i);
      if (sigMatch?.[1]) {
        const st = await connection.getSignatureStatuses([sigMatch[1]]);
        const val = st.value[0];
        if (val && !val.err && (val.confirmationStatus === "confirmed" || val.confirmationStatus === "finalized")) {
          return sigMatch[1];
        }
      }
      if (/already in use|AccountAlreadyInUse/i.test(errString(e))) throw e;
      await sleep(700);
    }
  }
  throw new Error(`${label} failed: ${errString(lastErr)}`);
}

async function getTokenAmount(connection: Connection, ata: PublicKey): Promise<bigint> {
  const info = await connection.getAccountInfo(ata, "confirmed");
  if (!info) return 0n;
  // SPL TokenAccount layout: amount is u64 LE at offset 64.
  return Buffer.from(info.data).readBigUInt64LE(64);
}

async function buyRipClaimPack(
  connection: Connection,
  buyer: Keypair,
  treasury: PublicKey,
): Promise<{ packId: string; draw: PublicPackDraw }> {
  const { program } = makeProgram(connection, buyer);
  let packId = "";
  for (let attempt = 0; attempt < 4; attempt++) {
    const colInfo = await connection.getAccountInfo(collectionPda(), "confirmed");
    assert.ok(colInfo, "Collection must be initialized on devnet");
    const col: any = decodeAccount("Collection", Buffer.from(colInfo.data));
    const nextId = BigInt(String(col.nextPackId));
    try {
      await buyPackTx(program, {
        buyer: buyer.publicKey,
        packType: PACK_TYPE.STANDARD,
        packId: nextId,
        treasury,
      });
      packId = nextId.toString();
      break;
    } catch (e) {
      if (attempt === 3) throw e;
      await sleep(400);
    }
  }
  assert.ok(packId, "bought a pack");

  await sendWithRetry(
    () => requestPackDrawTx(program, { owner: buyer.publicKey, packId }),
    connection,
    "requestPackDraw",
  );
  await waitFor(
    async () => {
      const info = await connection.getAccountInfo(packDrawPda(packId), "confirmed");
      if (!info) return null;
      const d = normalizePackDraw(decodeAccount("PackDraw", Buffer.from(info.data)));
      return d.status >= PACK_STATUS.DRAWN ? d : null;
    },
    { timeoutMs: 120_000, intervalMs: 1000, label: `PackDraw #${packId} Drawn` },
  );

  await sendWithRetry(
    () => claimPackTx(program, { owner: buyer.publicKey, packId }).then((r) => r.sig),
    connection,
    "claimPack",
  );

  const info = await connection.getAccountInfo(packDrawPda(packId), "confirmed");
  assert.ok(info);
  return {
    packId,
    draw: normalizePackDraw(decodeAccount("PackDraw", Buffer.from(info.data))),
  };
}

async function openContextWithWallet(browser: Browser, kp: Keypair, label: string) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 980 } });
  await ctx.addInitScript(
    (secretKey: number[]) => {
      window.localStorage.setItem(
        "cupped.session.v1",
        JSON.stringify({ version: 1, secretKey, createdAt: new Date().toISOString() }),
      );
    },
    Array.from(kp.secretKey),
  );
  const page = await ctx.newPage();
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(`[${label}] ${msg.text()}`);
  });
  page.on("pageerror", (err) => {
    pageErrors.push(`[${label}] ${err.message}`);
  });
  return { ctx, page, consoleErrors, pageErrors };
}

async function expectRpcFail(label: string, fn: () => Promise<unknown>, codeRe: RegExp): Promise<string> {
  try {
    await fn();
    throw new Error(`Expected ${label} to fail, but it succeeded`);
  } catch (e) {
    const msg = errString(e);
    assert.match(msg, codeRe, `${label} failed with unexpected error: ${msg}`);
    return msg;
  }
}

async function main() {
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  const startedAt = Date.now();
  const rpc = baseRpcUrl();
  const connection = makeConnection(rpc);
  const mainWallet = loadKeypairFile(expandHome(env("SOLANA_KEYPAIR", defaultMainWalletPath())));

  // Sanity check API + web are reachable.
  const healthRes = await fetch(`${API_URL}/api/health`);
  assert.equal(healthRes.status, 200, `API server not healthy at ${API_URL}`);
  const webRes = await fetch(WEB_URL);
  assert.equal(webRes.status, 200, `Web server not reachable at ${WEB_URL}`);

  const cfgInfo = await connection.getAccountInfo(configPda(), "confirmed");
  assert.ok(cfgInfo, "Base Config must be initialized on devnet");
  const cfg = normalizeConfig(decodeAccount("Config", Buffer.from(cfgInfo.data)));
  const treasuryPk = new PublicKey(cfg.treasury);

  const seller = Keypair.generate();
  const buyer = Keypair.generate();
  console.log(`[e2e-phase9] Seller A=${seller.publicKey.toBase58()} Buyer B=${buyer.publicKey.toBase58()}`);

  // Fund seller & buyer from main wallet (0.12 SOL each).
  const fundTx = new Transaction().add(
    SystemProgram.transfer({
      fromPubkey: mainWallet.publicKey,
      toPubkey: seller.publicKey,
      lamports: Math.round(0.12 * LAMPORTS_PER_SOL),
    }),
    SystemProgram.transfer({
      fromPubkey: mainWallet.publicKey,
      toPubkey: buyer.publicKey,
      lamports: Math.round(0.12 * LAMPORTS_PER_SOL),
    }),
  );
  await sendAndConfirmTransaction(connection, fundTx, [mainWallet], { commitment: "confirmed" });

  // Step 2: Seller buys, rips (VRF) and claims a Standard pack on devnet.
  console.log("[e2e-phase9] Minting Standard pack for Seller A...");
  const { packId, draw } = await buyRipClaimPack(connection, seller, treasuryPk);
  const mint0 = new PublicKey(draw.mints[0]!);
  const mint1 = new PublicKey(draw.mints[1]!);
  const item0 = draw.items[0]!;
  const item1 = draw.items[1]!;
  console.log(`[e2e-phase9] Pack #${packId} claimed: mint0=${mint0.toBase58()} mint1=${mint1.toBase58()}`);

  const checks: Record<string, boolean> = {};
  let browser: Browser | null = null;
  try {
    browser = await chromium.launch({
      channel: "chrome",
      headless: !HEADED,
    });

    const ctxA = await openContextWithWallet(browser, seller, "seller");
    const ctxB = await openContextWithWallet(browser, buyer, "buyer");
    const pageA: Page = ctxA.page;
    const pageB: Page = ctxB.page;

    // Step 3: Seller opens /collection and sees 3 claimed items, then lists item 0 (0.01 SOL) and item 1 (0.02 SOL).
    await pageA.goto(`${WEB_URL}/collection`, { waitUntil: "networkidle" });
    await pageA.getByTestId(`collection-item-${mint0.toBase58()}`).waitFor({ timeout: 30_000 });
    await pageA.getByTestId(`collection-item-${mint1.toBase58()}`).waitFor({ timeout: 30_000 });
    await pageA.screenshot({ path: path.join(EVIDENCE_DIR, "phase9-collection-a.png"), fullPage: true });
    checks.sellerCollectionLoaded = true;

    const price0Sol = "0.01";
    const price0Lamports = 10_000_000n;
    await pageA.getByTestId(`list-price-${mint0.toBase58()}`).fill(price0Sol);
    await pageA.getByTestId(`list-item-${mint0.toBase58()}`).click();
    await waitFor(
      async () => {
        const info = await connection.getAccountInfo(listingPda(mint0), "confirmed");
        return info ? info : null;
      },
      { timeoutMs: 45_000, label: "listing 0 on-chain" },
    );

    const price1Sol = "0.02";
    await pageA.getByTestId(`list-price-${mint1.toBase58()}`).fill(price1Sol);
    await pageA.getByTestId(`list-item-${mint1.toBase58()}`).click();
    await waitFor(
      async () => {
        const info = await connection.getAccountInfo(listingPda(mint1), "confirmed");
        return info ? info : null;
      },
      { timeoutMs: 45_000, label: "listing 1 on-chain" },
    );

    // Verify escrow ATA holds 1 and seller ATA holds 0 for mint0.
    const listing0Info = await connection.getAccountInfo(listingPda(mint0), "confirmed");
    assert.ok(listing0Info, "listing0 PDA exists");
    const listing0 = normalizeListing(decodeAccount("Listing", Buffer.from(listing0Info.data)), listingPda(mint0));
    assert.equal(listing0.seller, seller.publicKey.toBase58());
    assert.equal(listing0.mint, mint0.toBase58());
    assert.equal(listing0.price, price0Lamports.toString());
    assert.equal(listing0.active, true);
    assert.equal(await getTokenAmount(connection, associatedTokenAddress(seller.publicKey, mint0)), 0n);
    assert.equal(await getTokenAmount(connection, associatedTokenAddress(listingPda(mint0), mint0)), 1n);
    checks.listedIntoEscrow = true;

    // Negative check: seller cannot equip a listed item (token is in escrow, not in seller ATA).
    const { program: progA } = makeProgram(connection, seller);
    const equipListedErr = await expectRpcFail(
      "equip listed item",
      () => equipTx(progA, { owner: seller.publicKey, packId, itemIndex: 0 }),
      /InvalidAssetAccount|0x17ac|6060/i,
    );
    checks.listedItemCannotBeEquipped = true;

    // Step 4: Seller opens /market, verifies My Listings + floors, and cancels item 1.
    await pageA.goto(`${WEB_URL}/market`, { waitUntil: "networkidle" });
    await pageA.getByTestId(`my-listing-${mint0.toBase58()}`).waitFor({ timeout: 30_000 });
    await pageA.getByTestId(`my-listing-${mint1.toBase58()}`).waitFor({ timeout: 30_000 });
    await pageA.screenshot({ path: path.join(EVIDENCE_DIR, "phase9-market-seller.png"), fullPage: true });
    checks.sellerSeesMyListings = true;

    await pageA.getByTestId(`cancel-my-listing-${mint1.toBase58()}`).click();
    await waitFor(
      async () => {
        const info = await connection.getAccountInfo(listingPda(mint1), "confirmed");
        return info === null ? true : null;
      },
      { timeoutMs: 45_000, label: "listing 1 cancelled & closed" },
    );
    assert.equal(await getTokenAmount(connection, associatedTokenAddress(seller.publicKey, mint1)), 1n);
    assert.equal(await connection.getAccountInfo(associatedTokenAddress(listingPda(mint1), mint1), "confirmed"), null);
    checks.cancelReturnedItemAndClosedEscrow = true;

    // Negative checks via SDK:
    // (a) Buying the cancelled (unlisted) item 1 fails.
    const { program: progB } = makeProgram(connection, buyer);
    const unlistedErr = await expectRpcFail(
      "buy unlisted/cancelled item",
      () => buyItemTx(progB, { buyer: buyer.publicKey, seller: seller.publicKey, mint: mint1, treasury: treasuryPk }),
      /AccountNotInitialized|3012|0xbc4/i,
    );
    checks.unlistedCannotBeBought = true;

    // (b) Seller A cannot buy A's own listing (item 0).
    const selfBuyErr = await expectRpcFail(
      "seller self-buy",
      () => buyItemTx(progA, { buyer: seller.publicKey, seller: seller.publicKey, mint: mint0, treasury: treasuryPk }),
      /SelfBuy|6063|0x17af/i,
    );
    checks.sellerCannotSelfBuy = true;

    // Step 5: Buyer opens /market, sees listing 0 + floor price, and clicks Buy.
    await pageB.goto(`${WEB_URL}/market`, { waitUntil: "networkidle" });
    await pageB.getByTestId(`market-listing-${mint0.toBase58()}`).waitFor({ timeout: 30_000 });
    const floorText = await pageB.getByTestId(`market-floor-${item0.rarity}`).textContent();
    assert.ok(floorText && floorText.includes("SOL"), `expected rarity floor text, got ${floorText}`);
    await pageB.screenshot({ path: path.join(EVIDENCE_DIR, "phase9-market-buyer.png"), fullPage: true });
    checks.buyerSeesListingAndFloor = true;

    const treasuryBefore = await connection.getBalance(treasuryPk, "confirmed");
    const sellerBefore = await connection.getBalance(seller.publicKey, "confirmed");
    const buyerBefore = await connection.getBalance(buyer.publicKey, "confirmed");

    await pageB.getByTestId(`buy-listing-${mint0.toBase58()}`).click();
    await waitFor(
      async () => {
        const info = await connection.getAccountInfo(listingPda(mint0), "confirmed");
        return info === null ? true : null;
      },
      { timeoutMs: 45_000, label: "listing 0 bought & closed" },
    );

    // Wait for recent sales UI row to appear on /market.
    await pageB.getByTestId(`market-sale-${mint0.toBase58()}`).waitFor({ timeout: 30_000 });
    await pageB.screenshot({ path: path.join(EVIDENCE_DIR, "phase9-market-sold.png"), fullPage: true });
    checks.recentSaleRenderedInUi = true;

    // Verify atomic token + SOL invariants on-chain.
    const treasuryAfter = await connection.getBalance(treasuryPk, "confirmed");
    const sellerAfter = await connection.getBalance(seller.publicKey, "confirmed");
    const buyerAfter = await connection.getBalance(buyer.publicKey, "confirmed");
    const expectedFee = (price0Lamports * BigInt(cfg.feeBps)) / 10_000n;
    const expectedSellerNet = price0Lamports - expectedFee;

    assert.equal(BigInt(treasuryAfter - treasuryBefore), expectedFee, "treasury received exact fee");
    assert.ok(BigInt(sellerAfter - sellerBefore) > expectedSellerNet, "seller received net + rent");
    assert.ok(BigInt(buyerBefore - buyerAfter) >= price0Lamports, "buyer paid at least price");
    assert.equal(await getTokenAmount(connection, associatedTokenAddress(buyer.publicKey, mint0)), 1n);
    assert.equal(await getTokenAmount(connection, associatedTokenAddress(seller.publicKey, mint0)), 0n);
    assert.equal(await connection.getAccountInfo(associatedTokenAddress(listingPda(mint0), mint0), "confirmed"), null);
    checks.atomicSaleVerifiedOnChain = true;

    // Verify ItemSold event via /api/market.
    const marketApiRes = await fetch(`${API_URL}/api/market`);
    const marketSnap: any = await marketApiRes.json();
    const saleRecord = (marketSnap.recentSales ?? []).find((s: any) => s.mint === mint0.toBase58());
    assert.ok(saleRecord, "API /api/market recentSales includes the purchase");
    assert.equal(saleRecord.seller, seller.publicKey.toBase58());
    assert.equal(saleRecord.buyer, buyer.publicKey.toBase58());
    assert.equal(saleRecord.price, price0Lamports.toString());
    assert.equal(saleRecord.feeLamports, expectedFee.toString());
    assert.equal(saleRecord.sellerLamports, expectedSellerNet.toString());

    const saleTx = await connection.getTransaction(saleRecord.signature, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    });
    const soldEv = decodeEventsFromLogs(saleTx?.meta?.logMessages ?? []).find((e) => e.name === "itemSold");
    assert.ok(soldEv, "sale tx emitted ItemSold");
    checks.marketApiAndEventVerified = true;

    // Step 6: Buyer opens /collection, sees purchased item 0, and equips it!
    await pageB.goto(`${WEB_URL}/collection`, { waitUntil: "networkidle" });
    await pageB.getByTestId(`collection-item-${mint0.toBase58()}`).waitFor({ timeout: 30_000 });
    await pageB.getByTestId(`equip-item-${mint0.toBase58()}`).click();
    await pageB.getByTestId(`equipped-item-${mint0.toBase58()}`).waitFor({ timeout: 45_000 });

    const buyerProfInfo = await connection.getAccountInfo(profilePda(buyer.publicKey), "confirmed");
    assert.ok(buyerProfInfo, "buyer PlayerProfile exists");
    const buyerProf = normalizePlayerProfile(decodeAccount("PlayerProfile", Buffer.from(buyerProfInfo.data)));
    const equippedSlot = item0.slot === 0 ? buyerProf.equippedCup : buyerProf.equippedDice;
    assert.ok(equippedSlot, "buyer equipped purchased item slot");
    assert.equal(equippedSlot.mint, mint0.toBase58());
    assert.equal(equippedSlot.rarity, item0.rarity);
    assert.equal(equippedSlot.seed, item0.seed);
    await pageB.screenshot({
      path: path.join(EVIDENCE_DIR, "phase9-collection-buyer-equipped.png"),
      fullPage: true,
    });
    checks.buyerEquippedPurchasedItem = true;

    assert.equal(ctxA.consoleErrors.length, 0, `Seller console errors: ${ctxA.consoleErrors.join("; ")}`);
    assert.equal(ctxB.consoleErrors.length, 0, `Buyer console errors: ${ctxB.consoleErrors.join("; ")}`);
    assert.equal(ctxA.pageErrors.length, 0, `Seller page errors: ${ctxA.pageErrors.join("; ")}`);
    assert.equal(ctxB.pageErrors.length, 0, `Buyer page errors: ${ctxB.pageErrors.join("; ")}`);
    checks.zeroBrowserErrors = true;

    const report = {
      ok: true,
      at: nowIso(),
      durationMs: Date.now() - startedAt,
      checks,
      seller: seller.publicKey.toBase58(),
      buyer: buyer.publicKey.toBase58(),
      treasury: treasuryPk.toBase58(),
      packId,
      item0: { ...item0, name: generateItemVisual(item0.seed).name, mint: mint0.toBase58() },
      item1: { ...item1, name: generateItemVisual(item1.seed).name, mint: mint1.toBase58() },
      sale: saleRecord,
      balances: {
        treasuryDelta: treasuryAfter - treasuryBefore,
        sellerDelta: sellerAfter - sellerBefore,
        buyerDelta: buyerAfter - buyerBefore,
        expectedFee: expectedFee.toString(),
        expectedSellerNet: expectedSellerNet.toString(),
      },
      negativeChecks: {
        equipListedErr,
        unlistedErr,
        selfBuyErr,
      },
    };
    fs.writeFileSync(EVIDENCE_FILE, JSON.stringify(report, null, 2));
    console.log(`[e2e-phase9] PASS in ${report.durationMs}ms — ${Object.keys(checks).length} checks true`);
  } finally {
    if (browser) await browser.close().catch(() => undefined);
  }
}

main().catch((e) => {
  console.error("[e2e-phase9] FAILED:", e);
  process.exit(1);
});
