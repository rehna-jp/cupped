import { DOMAINS, MAX_FACE, SALT_BYTES } from "./constants.js";
import {
  assertSeat,
  bytesToHex,
  concatBytes,
  parseRandomness,
  parseSalt,
  u32LeFromBytes,
  u64Le,
  utf8,
  type Hex,
} from "./bytes.js";
import { sha256 } from "./sha256.js";

/**
 * Canonical hand commitment byte layout (must match Rust):
 *   sha256( dice_padded[5] || round_u64_le || seat_u8 || salt[16] )
 * where dice_padded has the hand's dice (1..6) followed by 0 padding to 5 bytes.
 * round is a u64 little-endian, seat is a single byte 0..5, salt is 16 bytes.
 */
export function computeHandCommitment(
  dice: ArrayLike<number>,
  round: number | bigint,
  seat: number,
  salt: Uint8Array | Hex
): Uint8Array {
  assertSeat(seat);
  if (dice.length > 5) throw new Error("hand has at most 5 dice");
  const padded = new Uint8Array(5);
  for (let i = 0; i < dice.length; i++) {
    const d = dice[i]!;
    if (!Number.isInteger(d) || d < 1 || d > MAX_FACE) {
      throw new Error("die must be an integer 1..6");
    }
    padded[i] = d;
  }
  const saltBytes = parseSalt(salt);
  return sha256(
    concatBytes(padded, u64Le(round), Uint8Array.of(seat), saltBytes)
  );
}

export function computeHandCommitmentHex(
  dice: ArrayLike<number>,
  round: number | bigint,
  seat: number,
  salt: Uint8Array | Hex
): Hex {
  return bytesToHex(computeHandCommitment(dice, round, seat, salt));
}

/**
 * Canonical die derivation (must match Rust):
 *   h = sha256( "cupped-die-v2" || randomness[32] || round_u64_le || seat_u8 || die_index_u8 )
 *   die = u32_le(h[0..4]) % 6 + 1
 */
export function deriveHandDice(
  randomness: Uint8Array | Hex,
  round: number | bigint,
  seat: number,
  diceCount: number
): number[] {
  assertSeat(seat);
  if (!Number.isInteger(diceCount) || diceCount < 0 || diceCount > 5) {
    throw new Error("diceCount must be an integer 0..5");
  }
  const random = parseRandomness(randomness);
  const domain = utf8(DOMAINS.handDice);
  const dice: number[] = [];
  for (let dieIndex = 0; dieIndex < diceCount; dieIndex++) {
    const h = sha256(
      concatBytes(domain, random, u64Le(round), Uint8Array.of(seat, dieIndex))
    );
    dice.push((u32LeFromBytes(h, 0) % MAX_FACE) + 1);
  }
  return dice;
}

/**
 * Canonical salt derivation (must match Rust):
 *   h = sha256( "cupped-salt-v2" || randomness[32] || round_u64_le || seat_u8 )
 *   salt = h[0..16]
 */
export function deriveHandSalt(
  randomness: Uint8Array | Hex,
  round: number | bigint,
  seat: number
): Uint8Array {
  assertSeat(seat);
  const random = parseRandomness(randomness);
  const h = sha256(
    concatBytes(utf8(DOMAINS.handSalt), random, u64Le(round), Uint8Array.of(seat))
  );
  return h.slice(0, SALT_BYTES);
}

export function handFromRandomness(
  randomness: Uint8Array | Hex,
  round: number | bigint,
  seat: number,
  diceCount: number
): { dice: number[]; salt: Uint8Array; saltHex: Hex; commitment: Uint8Array; commitmentHex: Hex } {
  const dice = deriveHandDice(randomness, round, seat, diceCount);
  const salt = deriveHandSalt(randomness, round, seat);
  const commitment = computeHandCommitment(dice, round, seat, salt);
  return {
    dice,
    salt,
    saltHex: bytesToHex(salt),
    commitment,
    commitmentHex: bytesToHex(commitment),
  };
}
