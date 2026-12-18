// Spike F: asset minting and ownership (SPL Token 0 decimals, supply 1 per item).
// - init collection (program-controlled mint authority PDA)
// - create pack draw on base, request VRF on the base queue, wait for recorded VRF result
// - claim_pack mints 3 unique supply-1 mints to owner ATAs; second claim fails and mints nothing
// - list_item escrows one asset in a listing-owned ATA; buy_item pays seller and transfers asset
// Docs: references/vrf.md (base DEFAULT_QUEUE request, callback), references/resources.md (base queue),
// MagicBlock Dev Skill asset standard note (SPL token 0 decimals vs Metaplex Core).
// The asset flow here runs on base layer; ER settlement/payout via Magic Actions is Spike E.

import {
  BN,
  PublicKey,
  baseClient,
  baseConnection,
  loadMainWallet,
  loadOrCreateWallet,
  ensureLamports,
  collectionPda,
  mintAuthorityPda,
  drawPda,
  itemMintPda,
  listingPda,
  PROGRAM_ID,
  PROGRAMS,
  BASE_RPC,
  LAMPORTS_PER_SOL,
  measure,
  errString,
  saveEvidence,
  waitFor,
  rawRpc,
} from "./lib.ts";
import {
  getAssociatedTokenAddressSync,
  getAccount,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";

const PACK_STATUS = ["PENDING", "DRAWN", "CLAIMED"];

async function tokenAcct(conn: any, addr: PublicKey) {
  try {
    const a = await getAccount(conn, addr);
    return {
      address: addr.toBase58(),
      mint: a.mint.toBase58(),
      owner: a.owner.toBase58(),
      amount: Number(a.amount.toString()),
      state: a.state,
    };
  } catch (e) {
    return { address: addr.toBase58(), error: errString(e).slice(0, 300) };
  }
}

async function main() {
  const main = loadMainWallet();
  const opponent = loadOrCreateWallet("opponent");
  const conn = baseConnection();
  const base = baseClient(main);

  const collection = collectionPda();
  const mintAuthority = mintAuthorityPda();
  const draw = drawPda(main.publicKey, 0); // recomputed once draw_id is chosen

  const evidence: any = {
    spike: "F",
    date: new Date().toISOString(),
    programId: PROGRAM_ID.toBase58(),
    owner: main.publicKey.toBase58(),
    buyer: opponent.publicKey.toBase58(),
    collection: collection.toBase58(),
    mintAuthority: mintAuthority.toBase58(),
    tokenProgram: TOKEN_PROGRAM_ID.toBase58(),
    steps: [],
    tx: {},
  };
  const step = (name: string, data: any) => {
    evidence.steps.push({ name, at: new Date().toISOString(), ...data });
    console.log(`[spike-f] ${name}`, JSON.stringify(data));
  };

  // Fund buyer if needed (buy costs price + fees).
  const fundBuyer = await ensureLamports(conn, main, opponent.publicKey, Math.round(0.05 * LAMPORTS_PER_SOL));
  if (fundBuyer) evidence.tx.fundBuyer = fundBuyer;

  // 1. Init collection (idempotent check).
  const colInfo = await conn.getAccountInfo(collection);
  if (!colInfo) {
    const r = await measure(() => base.program.methods.initCollection().accounts({ admin: main.publicKey }).rpc());
    evidence.tx.initCollection = r.value;
    step("init_collection", { sig: r.value, ms: r.ms });
  } else {
    step("init_collection", { skipped: "already exists" });
  }
  const colBefore = await base.program.account.itemCollection.fetch(collection);
  evidence.collectionBefore = {
    admin: colBefore.admin.toBase58(),
    totalMinted: colBefore.totalMinted.toString(),
  };

  // Choose a fresh draw_id.
  let drawId = 1;
  while (await conn.getAccountInfo(drawPda(main.publicKey, drawId))) drawId++;
  const drawKey = drawPda(main.publicKey, drawId);
  evidence.drawId = drawId;
  evidence.draw = drawKey.toBase58();
  step("chosen_draw", { drawId, draw: drawKey.toBase58() });

  // 2. Create pack draw on base (pending).
  {
    const r = await measure(() =>
      base.program.methods
        .createPackDraw(new BN(drawId), 1, 0)
        .accounts({ owner: main.publicKey })
        .rpc()
    );
    evidence.tx.createPackDraw = r.value;
    step("create_pack_draw", { sig: r.value, ms: r.ms });
  }

  // 3. Request VRF on base layer (DEFAULT_QUEUE, fee-paying request).
  const t0 = performance.now();
  {
    const r = await measure(() =>
      base.program.methods
        .requestPackDraw(new BN(drawId), new BN(1))
        .accounts({ payer: main.publicKey, oracleQueue: new PublicKey(PROGRAMS.baseQueue) })
        .rpc()
    );
    evidence.tx.requestPackDraw = r.value;
    evidence.request = { sig: r.value, rpcMs: r.ms };
    step("request_pack_draw_vrf", evidence.request);
  }
  // Wait for VRF callback to mark the draw DRAWN and record randomness/items.
  const drawn = await waitFor(
    async () => {
      const d = await base.program.account.packDraw.fetch(drawKey);
      if (Number(d.status) !== 1) return null;
      evidence.vrfDetectedMs = Math.round(performance.now() - t0);
      return d;
    },
    { timeoutMs: 120_000, intervalMs: 1000, label: "pack VRF callback (status DRAWN)" }
  );
  const items = Array.from(drawn.items).map((it: any) => ({
    slot: it.slot,
    rarity: it.rarity,
    seed: Buffer.from(it.seed).toString("hex"),
  }));
  evidence.vrfResult = {
    status: PACK_STATUS[Number(drawn.status)],
    vrfNonce: drawn.vrfNonce.toString(),
    fulfilledNonce: drawn.fulfilledNonce.toString(),
    randomness: Buffer.from(drawn.randomness).toString("hex"),
    items,
    latencyMs: evidence.vrfDetectedMs,
    latencyAfterRequestRpcMs: evidence.vrfDetectedMs - evidence.request.rpcMs,
  };
  step("vrf_fulfilled", evidence.vrfResult);

  // 4. Helper: derive the 3 mints/ATAs for this draw.
  const mints = [0, 1, 2].map((i) => itemMintPda(drawKey, i));
  const mainAtas = mints.map((m) => getAssociatedTokenAddressSync(m, main.publicKey));
  const claimAccounts = {
    owner: main.publicKey,
    draw: drawKey,
    collection,
    mintAuthority,
    mint0: mints[0],
    mint1: mints[1],
    mint2: mints[2],
    ata0: mainAtas[0],
    ata1: mainAtas[1],
    ata2: mainAtas[2],
  };
  evidence.derived = {
    mints: mints.map((m) => m.toBase58()),
    ownerAtas: mainAtas.map((a) => a.toBase58()),
  };

  // 5. Claim pack (mint 3).
  {
    const r = await measure(() =>
      base.program.methods.claimPack(new BN(drawId)).accounts(claimAccounts).rpc()
    );
    evidence.tx.claimPack = r.value;
    step("claim_pack", { sig: r.value, ms: r.ms });
  }
  const drawAfterClaim = await base.program.account.packDraw.fetch(drawKey);
  const colAfterClaim = await base.program.account.itemCollection.fetch(collection);

  const mintInfos: any[] = [];
  for (const m of mints) {
    const info = await conn.getAccountInfo(m);
    let decoded: any = null;
    if (info) {
      // SPL Mint layout: mint_authority COption (4 + 32), supply u64 LE at offset 36, decimals at 44, is_initialized 45
      const data = info.data;
      const hasAuth = data.readUInt32LE(0) === 1;
      decoded = {
        address: m.toBase58(),
        mintAuthority: hasAuth ? new PublicKey(data.subarray(4, 36)).toBase58() : null,
        supply: data.readBigUInt64LE(36).toString(),
        decimals: data[44],
        isInitialized: data[45] === 1,
        dataLen: data.length,
        owner: info.owner.toBase58(),
      };
    }
    mintInfos.push(decoded);
  }
  const ownerAtas = [];
  for (const a of mainAtas) ownerAtas.push(await tokenAcct(conn, a));
  evidence.afterClaim = {
    draw: {
      status: PACK_STATUS[Number(drawAfterClaim.status)],
      mints: Array.from(drawAfterClaim.mints).map((m: any) => m.toBase58()),
    },
    collectionTotalMinted: colAfterClaim.totalMinted.toString(),
    mints: mintInfos,
    ownerAtas,
  };
  step("after_claim", {
    status: evidence.afterClaim.draw.status,
    collectionTotalMinted: evidence.afterClaim.collectionTotalMinted,
    mints: mintInfos.map((m) => ({ addr: m?.address, decimals: m?.decimals, supply: m?.supply, auth: m?.mintAuthority })),
    atas: ownerAtas.map((a: any) => ({ addr: a.address, amount: a.amount })),
  });

  // 6. Wallet view: all token accounts owned by main.
  {
    const parsed = await conn.getParsedTokenAccountsByOwner(main.publicKey, { programId: TOKEN_PROGRAM_ID });
    evidence.walletTokenAccounts = parsed.value.map((v: any) => ({
      pubkey: v.pubkey.toBase58(),
      mint: v.account.data.parsed.info.mint,
      amount: v.account.data.parsed.info.tokenAmount.uiAmountString,
      decimals: v.account.data.parsed.info.tokenAmount.decimals,
      owner: v.account.data.parsed.info.owner,
    }));
    evidence.walletShowsClaimedMints = mints.every((m) =>
      evidence.walletTokenAccounts.some((w: any) => w.mint === m.toBase58() && w.amount === "1" && w.decimals === 0)
    );
    // Explorer URLs + reachability (visual indexing can't be automated here; standard SPL mint is indexable).
    evidence.explorer = [];
    for (const m of mints) {
      const url = `https://explorer.solana.com/address/${m.toBase58()}?cluster=devnet`;
      let httpStatus: number | null = null;
      try {
        const res = await fetch(url, { method: "GET" });
        httpStatus = res.status;
      } catch {}
      evidence.explorer.push({ mint: m.toBase58(), url, httpStatus });
    }
    step("wallet_and_explorer", {
      walletShowsClaimedMints: evidence.walletShowsClaimedMints,
      countTokenAccounts: evidence.walletTokenAccounts.length,
      explorer: evidence.explorer,
    });
  }

  // 7. Second claim must fail and mint nothing (status already CLAIMED).
  {
    const mintsBefore = await Promise.all(mints.map(async (m) => (await conn.getAccountInfo(m))?.lamports ?? 0));
    const colBeforeSecond = await base.program.account.itemCollection.fetch(collection);
    let second: any;
    try {
      const r = await measure(() =>
        base.program.methods.claimPack(new BN(drawId)).accounts(claimAccounts).rpc()
      );
      second = { ok: true, sig: r.value, ms: r.ms };
    } catch (e) {
      second = { ok: false, error: errString(e).slice(0, 1200) };
    }
    const mintsAfter = await Promise.all(mints.map(async (m) => (await conn.getAccountInfo(m))?.lamports ?? 0));
    const colAfterSecond = await base.program.account.itemCollection.fetch(collection);
    const suppliesAfter = [];
    for (const m of mints) {
      const info = await conn.getAccountInfo(m);
      suppliesAfter.push(info ? info.data.readBigUInt64LE(36).toString() : null);
    }
    evidence.secondClaim = {
      ...second,
      collectionBefore: colBeforeSecond.totalMinted.toString(),
      collectionAfter: colAfterSecond.totalMinted.toString(),
      mintLamportsUnchanged: JSON.stringify(mintsBefore) === JSON.stringify(mintsAfter),
      suppliesAfter,
      mintsNothing:
        colBeforeSecond.totalMinted.toString() === colAfterSecond.totalMinted.toString() &&
        suppliesAfter.every((s) => s === "1") &&
        JSON.stringify(mintsBefore) === JSON.stringify(mintsAfter),
    };
    step("second_claim", {
      ok: second.ok,
      error: second.error?.slice(0, 220),
      mintsNothing: evidence.secondClaim.mintsNothing,
      collectionTotalMinted: colAfterSecond.totalMinted.toString(),
    });
  }

  // 8. Marketplace escrow: list mint_0 for 0.01 SOL (escrow in listing-owned ATA).
  const price = 10_000_000; // 0.01 SOL
  const mint0 = mints[0];
  const sellerAta = mainAtas[0];
  const listing = listingPda(main.publicKey, mint0);
  const escrowAta = getAssociatedTokenAddressSync(mint0, listing, true);
  evidence.listing = {
    listing: listing.toBase58(),
    mint: mint0.toBase58(),
    sellerAta: sellerAta.toBase58(),
    escrowAta: escrowAta.toBase58(),
    priceLamports: price,
  };
  {
    const r = await measure(() =>
      base.program.methods
        .listItem(new BN(price))
        .accounts({
          seller: main.publicKey,
          mint: mint0,
          sellerAta,
          listing,
          escrowAta,
        })
        .rpc()
    );
    evidence.tx.listItem = r.value;
    step("list_item", { sig: r.value, ms: r.ms });
  }
  const listingAfterList = await base.program.account.listing.fetch(listing);
  evidence.afterList = {
    listing: {
      seller: listingAfterList.seller.toBase58(),
      mint: listingAfterList.mint.toBase58(),
      price: listingAfterList.price.toString(),
      escrow: listingAfterList.escrow.toBase58(),
      active: listingAfterList.active,
    },
    sellerAta: await tokenAcct(conn, sellerAta),
    escrowAta: await tokenAcct(conn, escrowAta),
  };
  step("after_list", {
    active: evidence.afterList.listing.active,
    sellerAmount: evidence.afterList.sellerAta.amount,
    escrowAmount: evidence.afterList.escrowAta.amount,
  });

  // 9. Buy the listed asset as opponent: SOL payment to seller + escrow transfer to buyer.
  const buyerAta = getAssociatedTokenAddressSync(mint0, opponent.publicKey);
  const buyerBase = baseClient(opponent);
  {
    const sellerBefore = await conn.getBalance(main.publicKey);
    const buyerBefore = await conn.getBalance(opponent.publicKey);
    const r = await measure(() =>
      buyerBase.program.methods
        .buyItem()
        .accounts({
          buyer: opponent.publicKey,
          seller: main.publicKey,
          listing,
          mint: mint0,
          escrowAta,
          buyerAta,
        })
        .rpc()
    );
    const sellerAfter = await conn.getBalance(main.publicKey);
    const buyerAfter = await conn.getBalance(opponent.publicKey);
    const listingAfterBuy = await base.program.account.listing.fetch(listing);
    const buyerParsed = await conn.getParsedTokenAccountsByOwner(opponent.publicKey, {
      programId: TOKEN_PROGRAM_ID,
    });
    evidence.tx.buyItem = r.value;
    evidence.buy = {
      sig: r.value,
      ms: r.ms,
      sellerBefore,
      sellerAfter,
      sellerDelta: sellerAfter - sellerBefore,
      buyerBefore,
      buyerAfter,
      buyerDelta: buyerAfter - buyerBefore,
      listingActive: listingAfterBuy.active,
      sellerAtaAfter: await tokenAcct(conn, sellerAta),
      escrowAtaAfter: await tokenAcct(conn, escrowAta),
      buyerAtaAfter: await tokenAcct(conn, buyerAta),
      buyerWalletTokenAccounts: buyerParsed.value.map((v: any) => ({
        pubkey: v.pubkey.toBase58(),
        mint: v.account.data.parsed.info.mint,
        amount: v.account.data.parsed.info.tokenAmount.uiAmountString,
        decimals: v.account.data.parsed.info.tokenAmount.decimals,
      })),
    };
    step("buy_item", {
      sig: r.value,
      ms: r.ms,
      sellerDelta: evidence.buy.sellerDelta,
      listingActive: evidence.buy.listingActive,
      buyerAtaAmount: evidence.buy.buyerAtaAfter.amount,
      escrowAmount: evidence.buy.escrowAtaAfter.amount,
    });
  }

  // 10. Second buy must fail ListingInactive and change nothing.
  {
    const buyerBefore = await conn.getBalance(opponent.publicKey);
    let second: any;
    try {
      const r = await buyerBase.program.methods
        .buyItem()
        .accounts({
          buyer: opponent.publicKey,
          seller: main.publicKey,
          listing,
          mint: mint0,
          escrowAta,
          buyerAta,
        })
        .rpc();
      second = { ok: true, sig: r };
    } catch (e) {
      second = { ok: false, error: errString(e).slice(0, 1000) };
    }
    evidence.secondBuy = {
      ...second,
      buyerDelta: (await conn.getBalance(opponent.publicKey)) - buyerBefore,
      buyerAtaAfter: await tokenAcct(conn, buyerAta),
    };
    step("second_buy", {
      ok: second.ok,
      error: second.error?.slice(0, 200),
      buyerDelta: evidence.secondBuy.buyerDelta,
      buyerAtaAmount: evidence.secondBuy.buyerAtaAfter.amount,
    });
  }

  // Pass criteria.
  const mintOk =
    evidence.afterClaim.draw.status === "CLAIMED" &&
    evidence.afterClaim.collectionTotalMinted === "3" &&
    mintInfos.length === 3 &&
    mintInfos.every(
      (m) =>
        m &&
        m.decimals === 0 &&
        m.supply === "1" &&
        m.mintAuthority === mintAuthority.toBase58() &&
        m.isInitialized
    ) &&
    ownerAtas.every((a: any) => a.amount === 1 && a.owner === main.publicKey.toBase58());
  const walletOk = evidence.walletShowsClaimedMints === true;
  const claimOnceOk = evidence.secondClaim.ok === false && evidence.secondClaim.mintsNothing === true;
  const escrowOk =
    listingAfterList.active === true &&
    evidence.afterList.sellerAta.amount === 0 &&
    evidence.afterList.escrowAta.amount === 1 &&
    evidence.afterList.escrowAta.owner === listing.toBase58();
  const transferOk =
    evidence.buy.listingActive === false &&
    evidence.buy.sellerDelta === price &&
    evidence.buy.buyerAtaAfter.amount === 1 &&
    evidence.buy.buyerAtaAfter.owner === opponent.publicKey.toBase58() &&
    evidence.buy.sellerAtaAfter.amount === 0 &&
    evidence.buy.escrowAtaAfter.amount === 0 &&
    evidence.buy.buyerWalletTokenAccounts.some(
      (w: any) => w.mint === mint0.toBase58() && w.amount === "1" && w.decimals === 0
    );
  const secondBuyOk = evidence.secondBuy.ok === false && evidence.secondBuy.buyerAtaAfter.amount === 1;
  evidence.passChecks = { mintOk, walletOk, claimOnceOk, escrowOk, transferOk, secondBuyOk };
  evidence.pass = Object.values(evidence.passChecks).every(Boolean);
  step("result", { passChecks: evidence.passChecks, pass: evidence.pass });

  saveEvidence("spike-f", evidence);
  if (!evidence.pass) throw new Error(`Spike F failed: ${JSON.stringify(evidence.passChecks)}`);
}

main().catch((e) => {
  console.error("[spike-f] ERROR", e);
  process.exit(1);
});
