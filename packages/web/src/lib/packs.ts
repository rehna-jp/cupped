// Phase 7 client helpers: on-chain PackConfig / Collection / PackDraw reads and pack txs.
// The UI reads odds and prices from the same PackConfig account the program draws with.
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  PACK_STATUS,
  PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  buyPackTx,
  claimPackTx,
  collectionPda,
  decodeAccount,
  equipTx,
  grantWinPackTx,
  makeProgram,
  normalizeCollection,
  normalizePackConfig,
  normalizePackDraw,
  normalizePlayerProfile,
  packConfigPda,
  packDrawPda,
  packGrantPda,
  profilePda,
  requestPackDrawTx,
  type PublicCollection,
  type PublicPackConfig,
  type PublicPackDraw,
  type PublicPackItem,
  type PublicPlayerProfile,
} from "@cupped/sdk";
import { baseConnection, fetchConfig } from "./chain";

/** 8-byte discriminator + PackDraw::SIZE (259). */
export const PACK_DRAW_ACCOUNT_SIZE = 267;
/** owner starts after discriminator(8) + pack_id(8). */
export const PACK_OWNER_OFFSET = 16;

export async function fetchPackConfig(): Promise<PublicPackConfig | null> {
  const info = await baseConnection.getAccountInfo(packConfigPda(), "confirmed");
  if (!info || info.data.length < 8) return null;
  return normalizePackConfig(decodeAccount("PackConfig", Buffer.from(info.data)));
}

export async function fetchCollection(): Promise<PublicCollection | null> {
  const info = await baseConnection.getAccountInfo(collectionPda(), "confirmed");
  if (!info || info.data.length < 8) return null;
  return normalizeCollection(decodeAccount("Collection", Buffer.from(info.data)));
}

export async function fetchPackDraw(packId: string | number | bigint): Promise<PublicPackDraw | null> {
  const info = await baseConnection.getAccountInfo(packDrawPda(packId), "confirmed");
  if (!info || info.data.length < 8) return null;
  return normalizePackDraw(decodeAccount("PackDraw", Buffer.from(info.data)));
}

export async function fetchOwnPacks(owner: string): Promise<PublicPackDraw[]> {
  const accounts = await baseConnection.getProgramAccounts(PROGRAM_ID, {
    filters: [
      { dataSize: PACK_DRAW_ACCOUNT_SIZE },
      { memcmp: { offset: PACK_OWNER_OFFSET, bytes: owner } },
    ],
  });
  return accounts
    .map((a) => normalizePackDraw(decodeAccount("PackDraw", Buffer.from(a.account.data))))
    .sort((a, b) => (BigInt(b.packId) > BigInt(a.packId) ? 1 : -1));
}

export interface OwnedItemView {
  item: PublicPackItem;
  mint: string;
  packId: string;
  itemIndex: number;
  packType: number;
  source: number;
}

/**
 * Resolve all Cupped items currently held in `owner`'s wallet (SPL balance === 1),
 * including items minted via packs AND items purchased on the secondary marketplace.
 */
export async function fetchOwnedItems(owner: string): Promise<OwnedItemView[]> {
  const tokenAccounts = await baseConnection.getTokenAccountsByOwner(
    new PublicKey(owner),
    { programId: TOKEN_PROGRAM_ID },
    "confirmed",
  );
  const heldMints = new Set<string>();
  for (const entry of tokenAccounts.value) {
    const raw = entry.account.data;
    if (raw.length < 72) continue;
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const amount = view.getBigUint64(64, true);
    if (amount >= 1n) {
      heldMints.add(new PublicKey(raw.subarray(0, 32)).toBase58());
    }
  }
  if (heldMints.size === 0) return [];

  const packAccounts = await baseConnection.getProgramAccounts(PROGRAM_ID, {
    commitment: "confirmed",
    filters: [{ dataSize: PACK_DRAW_ACCOUNT_SIZE }],
  });
  const packs = packAccounts
    .map((a) => normalizePackDraw(decodeAccount("PackDraw", Buffer.from(a.account.data))))
    .filter((p) => p.status === PACK_STATUS.CLAIMED)
    .sort((a, b) => (BigInt(b.packId) > BigInt(a.packId) ? 1 : -1));

  const out: OwnedItemView[] = [];
  for (const pack of packs) {
    pack.items.forEach((item, i) => {
      const mint = pack.mints[i];
      if (mint && heldMints.has(mint)) {
        out.push({
          item,
          mint,
          packId: pack.packId,
          itemIndex: i,
          packType: pack.packType,
          source: pack.source,
        });
      }
    });
  }
  return out;
}

export interface PublicPackGrant {
  matchKey: string;
  winnerSeat: number;
  owner: string;
  packId: string;
}

export async function fetchPackGrant(match: PublicKey): Promise<PublicPackGrant | null> {
  const info = await baseConnection.getAccountInfo(packGrantPda(match), "confirmed");
  if (!info || info.data.length < 8) return null;
  const raw: any = decodeAccount("PackGrant", Buffer.from(info.data));
  return {
    matchKey: raw.matchKey.toBase58(),
    winnerSeat: Number(raw.winnerSeat),
    owner: raw.owner.toBase58(),
    packId: String(raw.packId),
  };
}

/** Buy a pack at the on-chain price (price is read from PackConfig inside the tx builder too). */
export async function buyPack(kp: Keypair, packType: number): Promise<string> {
  const { program } = makeProgram(baseConnection, kp);
  const config = await fetchConfig();
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const collection = await fetchCollection();
    if (!collection) throw new Error("Pack shop is not initialized on this network");
    const packId = BigInt(collection.nextPackId);
    try {
      await buyPackTx(program, {
        buyer: kp.publicKey,
        packType,
        packId,
        treasury: new PublicKey(config.treasury),
      });
      return String(packId);
    } catch (e) {
      lastError = e;
      // A concurrent purchase may have taken this pack id; re-read and retry.
      await new Promise((r) => setTimeout(r, 350));
    }
  }
  throw lastError;
}

/** Winner claims the one pack dropped by their settled match. */
export async function claimWinPack(kp: Keypair, matchId: string): Promise<string> {
  const { program } = makeProgram(baseConnection, kp);
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const collection = await fetchCollection();
    if (!collection) throw new Error("Pack shop is not initialized on this network");
    const packId = BigInt(collection.nextPackId);
    try {
      await grantWinPackTx(program, { owner: kp.publicKey, matchId, packId });
      return String(packId);
    } catch (e) {
      lastError = e;
      await new Promise((r) => setTimeout(r, 350));
    }
  }
  throw lastError;
}

export async function requestPackDraw(kp: Keypair, packId: string): Promise<string> {
  const { program } = makeProgram(baseConnection, kp);
  return requestPackDrawTx(program, { owner: kp.publicKey, packId });
}

export async function claimPack(kp: Keypair, packId: string): Promise<{ sig: string; mints: string[] }> {
  const { program } = makeProgram(baseConnection, kp);
  const res = await claimPackTx(program, { owner: kp.publicKey, packId });
  return { sig: res.sig, mints: res.mints.map((m) => m.toBase58()) };
}

// ------------------------------ Phase 8 cosmetics ------------------------------

export async function fetchProfile(owner: string): Promise<PublicPlayerProfile | null> {
  const info = await baseConnection.getAccountInfo(profilePda(new PublicKey(owner)), "confirmed");
  if (!info || info.data.length < 8) return null;
  return normalizePlayerProfile(decodeAccount("PlayerProfile", Buffer.from(info.data)));
}

/** Public PlayerProfile reads for seated wallets (never reads hands or TEE state). */
export async function fetchProfiles(
  owners: string[],
): Promise<Record<string, PublicPlayerProfile | null>> {
  const unique = [...new Set(owners.filter(Boolean))];
  const out: Record<string, PublicPlayerProfile | null> = {};
  if (unique.length === 0) return out;
  const infos = await baseConnection.getMultipleAccountsInfo(
    unique.map((o) => profilePda(new PublicKey(o))),
    "confirmed",
  );
  unique.forEach((owner, i) => {
    const info = infos[i];
    if (!info || info.data.length < 8) {
      out[owner] = null;
      return;
    }
    try {
      out[owner] = normalizePlayerProfile(decodeAccount("PlayerProfile", Buffer.from(info.data)));
    } catch {
      out[owner] = null;
    }
  });
  return out;
}

/** Equip an owned cosmetic from a claimed pack as the cup (slot 0) or dice set (slot 1). */
export async function equipItem(
  kp: Keypair,
  packId: string,
  itemIndex: number,
): Promise<{ sig: string; mint: string; profile: string }> {
  const { program } = makeProgram(baseConnection, kp);
  const res = await equipTx(program, { owner: kp.publicKey, packId, itemIndex });
  return { sig: res.sig, mint: res.mint.toBase58(), profile: res.profile.toBase58() };
}

/** Poll until the pack reaches Drawn (1) or Claimed (2). */
export async function waitForPackDrawn(
  packId: string,
  timeoutMs = 120_000,
  onTick?: () => void,
): Promise<PublicPackDraw> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const draw = await fetchPackDraw(packId);
    if (draw && draw.status >= 1) return draw;
    onTick?.();
    await new Promise((r) => setTimeout(r, 1200));
  }
  throw new Error("VRF did not fulfill the pack draw in time — try opening it again from the pack list");
}
