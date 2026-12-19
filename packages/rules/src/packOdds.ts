import {
  BPS_DENOMINATOR,
  ITEM_SLOT_COUNT,
  ITEM_SLOT_CUP,
  ITEM_SLOT_DICE_SET,
  PACK_SIZE,
  PACK_TYPE_BOT_BOUNTY,
  PACK_TYPE_NAMES,
  PACK_TYPE_PREMIUM,
  PACK_TYPE_STANDARD,
  RARITY_COMMON,
  RARITY_EPIC,
  RARITY_LEGENDARY,
  RARITY_NAMES,
  RARITY_RARE,
  SEED_BYTES,
} from "./constants.js";
import {
  bytesToHex,
  concatBytes,
  parseRandomness,
  u32LeFromBytes,
  utf8,
  type Hex,
} from "./bytes.js";
import { err, ok, type Result } from "./errors.js";
import { sha256 } from "./sha256.js";

export type PackType =
  | typeof PACK_TYPE_STANDARD
  | typeof PACK_TYPE_PREMIUM
  | typeof PACK_TYPE_BOT_BOUNTY;
export type Rarity =
  | typeof RARITY_COMMON
  | typeof RARITY_RARE
  | typeof RARITY_EPIC
  | typeof RARITY_LEGENDARY;
export type ItemSlot = typeof ITEM_SLOT_CUP | typeof ITEM_SLOT_DICE_SET;

export interface ItemSpec {
  slot: ItemSlot;
  rarity: Rarity;
  /** 8 random bytes from the VRF-derived hash, as 16 lowercase hex chars. */
  seed: Hex;
}

/**
 * Per-slot rarity weights in basis points (sum 10000 per slot).
 * Slot 2 is guaranteed Rare or better for every pack type.
 * Mirrors Config.pack_odds_bps on-chain; UI reads this same table.
 */
export const PACK_ODDS_BPS: Record<PackType, readonly number[][]> = {
  [PACK_TYPE_STANDARD]: [
    [7000, 2200, 700, 100], // Common 70%, Rare 22%, Epic 7%, Legendary 1%
    [7000, 2200, 700, 100],
    [0, 7333, 2333, 334], // Rare+ guaranteed (normalized 22/7/1)
  ],
  [PACK_TYPE_PREMIUM]: [
    [5000, 3000, 1500, 500],
    [5000, 3000, 1500, 500],
    [0, 6000, 3000, 1000],
  ],
  [PACK_TYPE_BOT_BOUNTY]: [
    [4000, 3600, 1800, 600],
    [4000, 3600, 1800, 600],
    [0, 6000, 3000, 1000],
  ],
};

export function packOddsSumToDenominator(odds: readonly number[][]): boolean {
  if (odds.length !== PACK_SIZE) return false;
  for (const slotOdds of odds) {
    if (slotOdds.length !== 4) return false;
    const sum = slotOdds.reduce((acc, w) => acc + w, 0);
    if (sum !== BPS_DENOMINATOR) return false;
    for (const w of slotOdds) {
      if (!Number.isInteger(w) || w < 0) return false;
    }
  }
  return true;
}

export function getPackOdds(packType: PackType): readonly number[][] {
  const odds = PACK_ODDS_BPS[packType];
  if (!odds) throw new Error(`unknown pack type ${packType}`);
  return odds;
}

/**
 * Canonical pack draw (must match Rust):
 *   h = sha256( randomness[32] || "cupped-item-v2" || packType_u8 || packSlot_u8 )
 *   rarityRoll = u32_le(h[0..4]) % 10000  -> select rarity by cumulative slot weights
 *   seed = h[4..12] (8 bytes)
 *   itemSlot = h[12] % 2  (0 = Cup, 1 = Dice Set)
 * u32 modulo 10000 keeps the selection bias negligible; a u16 modulo 10000 would
 * over-represent low rolls and measurably skew rarities.
 */
export function drawPack(packType: PackType, randomness: Uint8Array | Hex): Result<ItemSpec[]> {
  const odds = PACK_ODDS_BPS[packType];
  if (!odds) return err("INVALID_CONFIG", `unknown pack type ${packType}`);
  if (!packOddsSumToDenominator(odds)) {
    return err("INVALID_CONFIG", "pack odds must sum to 10000 per slot");
  }
  let random: Uint8Array;
  try {
    random = parseRandomness(randomness);
  } catch (e) {
    return err("INVALID_CONFIG", (e as Error).message);
  }
  const domain = utf8("cupped-item-v2");
  const items: ItemSpec[] = [];
  for (let packSlot = 0; packSlot < PACK_SIZE; packSlot++) {
    const h = sha256(
      concatBytes(random, domain, Uint8Array.of(packType, packSlot))
    );
    const roll = u32LeFromBytes(h, 0) % BPS_DENOMINATOR;
    const weights = odds[packSlot]!;
    let cumulative = 0;
    let rarity: Rarity = RARITY_COMMON;
    for (let r = 0; r < weights.length; r++) {
      cumulative += weights[r]!;
      if (roll < cumulative) {
        rarity = r as Rarity;
        break;
      }
    }
    const slot: ItemSlot = h[12]! % ITEM_SLOT_COUNT === 0 ? ITEM_SLOT_CUP : ITEM_SLOT_DICE_SET;
    const seed = bytesToHex(h.subarray(4, 4 + SEED_BYTES));
    items.push({ slot, rarity, seed });
  }
  return ok(items);
}

export function packTypeName(packType: PackType): string {
  return PACK_TYPE_NAMES[packType] ?? "Unknown";
}

export function rarityName(rarity: Rarity): string {
  return RARITY_NAMES[rarity] ?? "Unknown";
}
