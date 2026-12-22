// Phase 9 marketplace client helpers: API reads + base-layer list/cancel/buy txs.
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  PROGRAM_ID,
  buyItemTx,
  cancelListingTx,
  decodeAccount,
  listItemTx,
  makeProgram,
  normalizeListing,
  type PublicListing,
} from "@cupped/sdk";
import { baseConnection, fetchConfig } from "./chain";

export const LISTING_ACCOUNT_SIZE = 141;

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

function computeFloorsClient(listings: PublicListing[]): {
  floors: RarityFloor[];
  overallFloor: string | null;
} {
  const best: Array<bigint | null> = [null, null, null, null];
  const counts = [0, 0, 0, 0];
  let overall: bigint | null = null;
  for (const l of listings) {
    if (!l.active) continue;
    const p = BigInt(l.price);
    if (overall === null || p < overall) overall = p;
    if (l.rarity >= 0 && l.rarity < 4) {
      counts[l.rarity] = (counts[l.rarity] ?? 0) + 1;
      const cur = best[l.rarity] ?? null;
      if (cur === null || p < cur) best[l.rarity] = p;
    }
  }
  return {
    floors: [0, 1, 2, 3].map((rarity) => ({
      rarity,
      floorPrice: best[rarity] !== null ? best[rarity]!.toString() : null,
      count: counts[rarity] ?? 0,
    })),
    overallFloor: overall !== null ? overall.toString() : null,
  };
}

/** Parse a human SOL string (e.g. "0.025") into exact lamports without float drift. */
export function parseSolToLamports(input: string): bigint | null {
  const trimmed = input.trim();
  if (!/^\d+(\.\d{1,9})?$/.test(trimmed)) return null;
  const [whole, frac = ""] = trimmed.split(".");
  const padded = (frac + "000000000").slice(0, 9);
  const lamports = BigInt(whole!) * 1_000_000_000n + BigInt(padded);
  return lamports > 0n ? lamports : null;
}

export async function fetchMarket(): Promise<MarketSnapshot> {
  try {
    const res = await fetch("/api/market");
    if (res.ok) {
      const data = (await res.json()) as MarketSnapshot;
      if (data?.ok) return data;
    }
  } catch {
    // Fall back to direct base RPC read below.
  }
  const [cfg, rawListings] = await Promise.all([
    fetchConfig().catch(() => null),
    baseConnection.getProgramAccounts(PROGRAM_ID, {
      commitment: "confirmed",
      filters: [{ dataSize: LISTING_ACCOUNT_SIZE }],
    }),
  ]);
  const listings = rawListings
    .map((a) => normalizeListing(decodeAccount("Listing", Buffer.from(a.account.data)), a.pubkey))
    .filter((l) => l.active)
    .sort((a, b) => b.createdAt - a.createdAt);
  const { floors, overallFloor } = computeFloorsClient(listings);
  return {
    ok: true,
    ready: true,
    updatedAt: Date.now(),
    config: cfg
      ? {
          minPrice: cfg.minStake,
          maxPrice: cfg.maxStake,
          feeBps: cfg.feeBps,
          treasury: cfg.treasury,
        }
      : null,
    listings,
    floors,
    overallFloor,
    recentSales: [],
  };
}

export async function refreshMarketIndex(): Promise<void> {
  await fetch("/api/market/refresh", { method: "POST" }).catch(() => undefined);
}

export async function listItem(
  kp: Keypair,
  args: { packId: string; itemIndex: number; priceLamports: bigint; mint: string },
): Promise<{ sig: string; listing: string }> {
  const { program } = makeProgram(baseConnection, kp);
  const res = await listItemTx(program, {
    seller: kp.publicKey,
    packId: args.packId,
    itemIndex: args.itemIndex,
    price: args.priceLamports,
    mint: new PublicKey(args.mint),
  });
  await refreshMarketIndex();
  return { sig: res.sig, listing: res.listing.toBase58() };
}

export async function cancelListing(kp: Keypair, mint: string): Promise<string> {
  const { program } = makeProgram(baseConnection, kp);
  const res = await cancelListingTx(program, {
    seller: kp.publicKey,
    mint: new PublicKey(mint),
  });
  await refreshMarketIndex();
  return res.sig;
}

export async function buyItem(
  kp: Keypair,
  args: { seller: string; mint: string; treasury?: string },
): Promise<string> {
  const { program } = makeProgram(baseConnection, kp);
  const treasury = args.treasury ?? (await fetchConfig()).treasury;
  const res = await buyItemTx(program, {
    buyer: kp.publicKey,
    seller: new PublicKey(args.seller),
    mint: new PublicKey(args.mint),
    treasury: new PublicKey(treasury),
  });
  await refreshMarketIndex();
  return res.sig;
}
