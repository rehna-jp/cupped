import {
  MAX_FACE,
  MAX_PLAYERS,
  MIN_FACE,
  RANDOMNESS_BYTES,
  SEED_BYTES,
  SALT_BYTES,
} from "./constants.js";

export type Hex = string;

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) throw new Error("hex length must be even");
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    const byte = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(byte)) throw new Error("invalid hex");
    out[i] = byte;
  }
  return out;
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

export function utf8(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

export function u64Le(value: number | bigint): Uint8Array {
  const v = typeof value === "bigint" ? value : BigInt(value);
  if (v < 0n || v > 0xffffffffffffffffn) throw new Error("u64 out of range");
  const out = new Uint8Array(8);
  let x = v;
  for (let i = 0; i < 8; i++) {
    out[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return out;
}

export function u32LeFromBytes(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
    0
  );
}

export function u16LeFromBytes(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8);
}

export function parseBytes(
  value: Uint8Array | Hex,
  expectedLength: number,
  label: string
): Uint8Array {
  const bytes = typeof value === "string" ? hexToBytes(value) : value;
  if (bytes.length !== expectedLength) {
    throw new Error(`${label} must be ${expectedLength} bytes, got ${bytes.length}`);
  }
  return bytes;
}

export function parseRandomness(value: Uint8Array | Hex): Uint8Array {
  return parseBytes(value, RANDOMNESS_BYTES, "randomness");
}

export function parseSeed(value: Uint8Array | Hex): Uint8Array {
  return parseBytes(value, SEED_BYTES, "seed");
}

export function parseSalt(value: Uint8Array | Hex): Uint8Array {
  return parseBytes(value, SALT_BYTES, "salt");
}

export function assertSeat(seat: number): void {
  if (!Number.isInteger(seat) || seat < 0 || seat >= MAX_PLAYERS) {
    throw new Error(`seat must be an integer 0..${MAX_PLAYERS - 1}`);
  }
}

export function assertDice(dice: ArrayLike<number>, maxLen = 5): void {
  if (dice.length > maxLen) throw new Error(`dice array too long (max ${maxLen})`);
  for (let i = 0; i < dice.length; i++) {
    const d = dice[i]!;
    if (!Number.isInteger(d) || d < MIN_FACE || d > MAX_FACE) {
      throw new Error(`die must be an integer ${MIN_FACE}..${MAX_FACE}`);
    }
  }
}
