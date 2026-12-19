import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  bytesToHex,
  computeHandCommitment,
  computeHandCommitmentHex,
  deriveHandDice,
  deriveHandSalt,
  handFromRandomness,
  hexToBytes,
  u64Le,
} from "../src/index.ts";
import { rngFrom } from "./helpers.ts";

function referenceCommitment(dice: number[], round: number, seat: number, salt: Uint8Array): string {
  const padded = new Uint8Array(5);
  for (let i = 0; i < dice.length; i++) padded[i] = dice[i]!;
  const header = Uint8Array.of(seat);
  const data = Buffer.concat([
    Buffer.from(padded),
    Buffer.from(u64Le(round)),
    Buffer.from(header),
    Buffer.from(salt),
  ]);
  return createHash("sha256").update(data).digest("hex");
}

test("hand commitment matches sha256(dice_padded[5] || round_le || seat || salt[16])", () => {
  const salt = hexToBytes("00112233445566778899aabbccddeeff");
  const dice = [2, 5, 1, 6, 3];
  const commitment = computeHandCommitment(dice, 7, 4, salt);
  assert.equal(commitment.length, 32);
  assert.equal(bytesToHex(commitment), referenceCommitment(dice, 7, 4, salt));
  assert.equal(
    computeHandCommitmentHex(dice, 7, 4, "00112233445566778899aabbccddeeff"),
    referenceCommitment(dice, 7, 4, salt)
  );

  // shorter hand is zero-padded to 5 bytes
  const shorter = computeHandCommitment([6, 1], 1, 0, salt);
  assert.equal(bytesToHex(shorter), referenceCommitment([6, 1], 1, 0, salt));
  // round is u64 LE: big values differ
  assert.notEqual(
    bytesToHex(computeHandCommitment(dice, 1, 0, salt)),
    bytesToHex(computeHandCommitment(dice, 2, 0, salt))
  );
  assert.notEqual(
    bytesToHex(computeHandCommitment(dice, 1, 0, salt)),
    bytesToHex(computeHandCommitment(dice, 1, 1, salt))
  );
  // empty hand allowed (padded all zeros)
  assert.equal(
    bytesToHex(computeHandCommitment([], 0, 0, salt)),
    referenceCommitment([], 0, 0, salt)
  );
});

test("hand commitment validates inputs", () => {
  const salt = new Uint8Array(16);
  assert.throws(() => computeHandCommitment([0], 1, 0, salt));
  assert.throws(() => computeHandCommitment([7], 1, 0, salt));
  assert.throws(() => computeHandCommitment([1, 2, 3, 4, 5, 6], 1, 0, salt));
  assert.throws(() => computeHandCommitment([1], 1, 6, salt));
  assert.throws(() => computeHandCommitment([1], 1, 0, new Uint8Array(15)));
  assert.throws(() => computeHandCommitment([1.5], 1, 0, salt));
});

test("deriveHandDice is deterministic and maps to 1..6", () => {
  const randomness = rngFrom("commitment-test-randomness");
  const diceA = deriveHandDice(randomness, 1, 0, 5);
  const diceB = deriveHandDice(randomness, 1, 0, 5);
  assert.deepEqual(diceA, diceB);
  assert.equal(diceA.length, 5);
  for (const die of diceA) {
    assert.ok(Number.isInteger(die) && die >= 1 && die <= 6);
  }
  assert.deepEqual(deriveHandDice(randomness, 1, 0, 0), []);
  assert.deepEqual(deriveHandDice(randomness, 1, 0, 3), diceA.slice(0, 3));
  assert.notDeepEqual(deriveHandDice(randomness, 2, 0, 5), diceA);
  assert.notDeepEqual(deriveHandDice(randomness, 1, 1, 5), diceA);
  assert.notDeepEqual(deriveHandDice(rngFrom("other-randomness"), 1, 0, 5), diceA);
  assert.throws(() => deriveHandDice(randomness, 1, 0, 6));
  assert.throws(() => deriveHandDice(new Uint8Array(31), 1, 0, 5));
  assert.throws(() => deriveHandDice(randomness, 1, 6, 5));
});

test("deriveHandSalt returns 16 deterministic bytes", () => {
  const randomness = rngFrom("salt-randomness");
  const salt = deriveHandSalt(randomness, 3, 2);
  assert.equal(salt.length, 16);
  assert.deepEqual(salt, deriveHandSalt(randomness, 3, 2));
  assert.notDeepEqual(deriveHandSalt(randomness, 4, 2), salt);
  assert.notDeepEqual(deriveHandSalt(randomness, 3, 3), salt);
});

test("handFromRandomness ties dice, salt and commitment together", () => {
  const randomness = rngFrom("hand-from-randomness");
  const hand = handFromRandomness(randomness, 5, 1, 4);
  assert.equal(hand.dice.length, 4);
  assert.equal(hand.salt.length, 16);
  assert.equal(hand.commitment.length, 32);
  assert.equal(bytesToHex(hand.salt), hand.saltHex);
  assert.equal(bytesToHex(hand.commitment), hand.commitmentHex);
  assert.equal(
    hand.commitmentHex,
    computeHandCommitmentHex(hand.dice, 5, 1, hand.salt)
  );
  // deterministic across calls
  assert.deepEqual(handFromRandomness(randomness, 5, 1, 4), hand);
});
