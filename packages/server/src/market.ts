// Phase 9: public-only marketplace indexer + API (/api/market).
// Reads on-chain Listing accounts (active listings) and scans recent base-layer PROGRAM_ID
// transaction logs for ItemSold events to build floor prices and a recent-sales feed.
import express from "express";
import { Connection } from "@solana/web3.js";
import {
  PROGRAM_ID,
  configPda,
  decodeAccount,
  decodeEventsFromLogs,
  normalizeConfig,
  normalizeListing,
  type PublicListing,
} from "@cupped/sdk";

export const LISTING_ACCOUNT_SIZE = 141; // 8-byte discriminator + Listing::SIZE (133)
const POLL_MS = Number(process.env.MARKET_POLL_MS ?? "3000");
const MAX_SALES = 40;
const SIG_SCAN_LIMIT = 40;

export interface ItemSaleRecord {
  signature: string;
  listing: string;
  seller: string;
  buyer: string;
  mint: string;
  packId: string;
  itemIndex: number;
  slot: number;
  rarity: number;
  seed: string;
  price: string;
  feeLamports: string;
  sellerLamports: string;
  soldAt: number;
}

export interface RarityFloor {
  rarity: number;
  floorPrice: string | null;
  count: number;
}

export interface MarketSnapshot {
  ok: true;
  ready: boolean;
  updatedAt: number;
  config: {
    minPrice: string;
    maxPrice: string;
    feeBps: number;
    treasury: string;
  } | null;
  listings: PublicListing[];
  floors: RarityFloor[];
  overallFloor: string | null;
  recentSales: ItemSaleRecord[];
}

function toHexSeed(raw: unknown): string {
  if (typeof raw === "string") return raw;
  const arr = Array.from((raw as number[] | Uint8Array) ?? []);
  return Buffer.from(arr).toString("hex");
}

function toStrKey(raw: any): string {
  if (!raw) return "";
  if (typeof raw === "string") return raw;
  if (typeof raw.toBase58 === "function") return raw.toBase58();
  return String(raw);
}

export function computeFloors(listings: PublicListing[]): {
  floors: RarityFloor[];
  overallFloor: string | null;
} {
  const bestByRarity: Array<bigint | null> = [null, null, null, null];
  const counts = [0, 0, 0, 0];
  let overall: bigint | null = null;
  for (const l of listings) {
    if (!l.active) continue;
    const price = BigInt(l.price);
    if (overall === null || price < overall) overall = price;
    if (l.rarity >= 0 && l.rarity < 4) {
      counts[l.rarity] = (counts[l.rarity] ?? 0) + 1;
      const cur = bestByRarity[l.rarity] ?? null;
      if (cur === null || price < cur) bestByRarity[l.rarity] = price;
    }
  }
  return {
    floors: [0, 1, 2, 3].map((rarity) => ({
      rarity,
      floorPrice: bestByRarity[rarity] !== null ? bestByRarity[rarity]!.toString() : null,
      count: counts[rarity] ?? 0,
    })),
    overallFloor: overall !== null ? overall.toString() : null,
  };
}

export function createMarketService(connection: Connection) {
  let ready = false;
  let updatedAt = 0;
  let listings: PublicListing[] = [];
  let configInfo: MarketSnapshot["config"] = null;
  const seenSigs = new Set<string>();
  const salesBySig = new Map<string, ItemSaleRecord>();
  let polling = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  async function scanRecentSales(): Promise<void> {
    const sigs = await connection.getSignaturesForAddress(
      PROGRAM_ID,
      { limit: SIG_SCAN_LIMIT },
      "confirmed",
    );
    const unseen = sigs.filter((s) => !s.err && !seenSigs.has(s.signature));
    // Fetch only unseen successful signatures in small batches.
    for (let i = 0; i < unseen.length; i += 8) {
      const batch = unseen.slice(i, i + 8);
      const txs = await Promise.all(
        batch.map((s) =>
          connection
            .getTransaction(s.signature, {
              commitment: "confirmed",
              maxSupportedTransactionVersion: 0,
            })
            .catch(() => null),
        ),
      );
      batch.forEach((s, idx) => {
        seenSigs.add(s.signature);
        const tx = txs[idx];
        const logs = tx?.meta?.logMessages;
        if (!logs || logs.length === 0) return;
        const events = decodeEventsFromLogs(logs);
        for (const ev of events) {
          if (ev.name !== "itemSold") continue;
          const d: any = ev.data;
          salesBySig.set(s.signature, {
            signature: s.signature,
            listing: toStrKey(d.listing),
            seller: toStrKey(d.seller),
            buyer: toStrKey(d.buyer),
            mint: toStrKey(d.mint),
            packId: String(d.packId),
            itemIndex: Number(d.itemIndex),
            slot: Number(d.slot),
            rarity: Number(d.rarity),
            seed: toHexSeed(d.seed),
            price: String(d.price),
            feeLamports: String(d.feeLamports),
            sellerLamports: String(d.sellerLamports),
            soldAt: Number(d.soldAt ?? tx?.blockTime ?? 0),
          });
        }
      });
    }
    // Bound seenSigs so memory stays small across long runs.
    if (seenSigs.size > 400) {
      const keep = new Set(sigs.map((s) => s.signature));
      for (const sig of seenSigs) {
        if (!keep.has(sig) && !salesBySig.has(sig)) seenSigs.delete(sig);
      }
    }
  }

  async function pollOnce(): Promise<MarketSnapshot> {
    if (polling) return snapshot();
    polling = true;
    try {
      const [cfgAccount, rawListings] = await Promise.all([
        connection.getAccountInfo(configPda(), "confirmed"),
        connection.getProgramAccounts(PROGRAM_ID, {
          commitment: "confirmed",
          filters: [{ dataSize: LISTING_ACCOUNT_SIZE }],
        }),
      ]);
      if (cfgAccount && cfgAccount.data.length >= 8) {
        const cfg = normalizeConfig(decodeAccount("Config", Buffer.from(cfgAccount.data)));
        configInfo = {
          minPrice: cfg.minStake,
          maxPrice: cfg.maxStake,
          feeBps: cfg.feeBps,
          treasury: cfg.treasury,
        };
      }
      const next: PublicListing[] = [];
      for (const acc of rawListings) {
        try {
          const decoded = normalizeListing(
            decodeAccount("Listing", Buffer.from(acc.account.data)),
            acc.pubkey,
          );
          if (decoded.active) next.push(decoded);
        } catch {
          // Ignore malformed/foreign accounts.
        }
      }
      next.sort((a, b) => b.createdAt - a.createdAt || (BigInt(a.price) < BigInt(b.price) ? -1 : 1));
      listings = next;

      await scanRecentSales();
      ready = true;
      updatedAt = Date.now();
    } catch (e) {
      console.warn("[market] poll failed:", (e as Error)?.message ?? e);
    } finally {
      polling = false;
    }
    return snapshot();
  }

  function snapshot(): MarketSnapshot {
    const { floors, overallFloor } = computeFloors(listings);
    const recentSales = Array.from(salesBySig.values())
      .sort((a, b) => b.soldAt - a.soldAt)
      .slice(0, MAX_SALES);
    return {
      ok: true,
      ready,
      updatedAt,
      config: configInfo,
      listings,
      floors,
      overallFloor,
      recentSales,
    };
  }

  const router = express.Router();
  router.get("/", async (_req, res) => {
    if (!ready) await pollOnce();
    res.json(snapshot());
  });
  router.post("/refresh", async (_req, res) => {
    res.json(await pollOnce());
  });

  function start() {
    void pollOnce();
    timer = setInterval(() => {
      void pollOnce();
    }, POLL_MS);
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return {
    router,
    start,
    stop,
    pollOnce,
    snapshot,
    get ready() {
      return ready;
    },
    get listingCount() {
      return listings.length;
    },
  };
}
