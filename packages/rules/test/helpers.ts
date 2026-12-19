import assert from "node:assert/strict";
import { sha256, utf8, bytesToHex } from "../src/index.ts";

export function rngFrom(label: string): Uint8Array {
  return sha256(utf8(label));
}

export function must<T>(
  result: { ok: true; value: T } | { ok: false; error: { code: string; message: string } }
): T {
  if (!result.ok) {
    assert.fail(`expected ok, got ${result.error.code}: ${result.error.message}`);
  }
  return result.value;
}

export function mustErr(
  result: { ok: true; value: unknown } | { ok: false; error: { code: string; message: string } },
  code: string
): void {
  assert.equal(result.ok, false, `expected error ${code}, got ok`);
  if (!result.ok) assert.equal(result.error.code, code);
}

export function fixedHands(hands: number[][]): number[][] {
  const padded = Array.from({ length: 6 }, (_, i) => [...(hands[i] ?? [])]);
  return padded;
}

export function hexOf(data: Uint8Array): string {
  return bytesToHex(data);
}
