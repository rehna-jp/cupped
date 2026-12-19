import assert from "node:assert/strict";
import test from "node:test";
import {
  PACK_ODDS_BPS,
  PACK_TYPE_BOT_BOUNTY,
  PACK_TYPE_NAMES,
  PACK_TYPE_PREMIUM,
  PACK_TYPE_STANDARD,
  bytesToHex,
  concatBytes,
  drawPack,
  getPackOdds,
  packOddsSumToDenominator,
  sha256,
  u32LeFromBytes,
  u64Le,
  utf8,
  type PackType,
} from "../src/index.ts";
import { rngFrom } from "./helpers.ts";

test("pack odds tables sum to 10000 bps per slot and match spec", () => {
  for (const packType of [PACK_TYPE_STANDARD, PACK_TYPE_PREMIUM, PACK_TYPE_BOT_BOUNTY] as const) {
    const odds = getPackOdds(packType);
    assert.equal(odds.length, 3);
    assert.equal(packOddsSumToDenominator(odds), true);
    for (const slot of odds) {
      assert.equal(slot.length, 4);
      assert.equal(slot.reduce((a, b) => a + b, 0), 10000);
    }
    // last slot guarantees Rare or better
    assert.equal(odds[2]![0], 0);
  }
  assert.deepEqual(PACK_ODDS_BPS[PACK_TYPE_STANDARD], [
    [7000, 2200, 700, 100],
    [7000, 2200, 700, 100],
    [0, 7333, 2333, 334],
  ]);
  assert.deepEqual(PACK_ODDS_BPS[PACK_TYPE_PREMIUM], [
    [5000, 3000, 1500, 500],
    [5000, 3000, 1500, 500],
    [0, 6000, 3000, 1000],
  ]);
  assert.deepEqual(PACK_ODDS_BPS[PACK_TYPE_BOT_BOUNTY], [
    [4000, 3600, 1800, 600],
    [4000, 3600, 1800, 600],
    [0, 6000, 3000, 1000],
  ]);
  assert.deepEqual(PACK_TYPE_NAMES, ["Standard", "Premium", "Bot Bounty"]);
});

test("drawPack is deterministic, matches canonical hash layout and respects slot rules", () => {
  const randomness = rngFrom("draw-pack-test");
  for (const packType of [PACK_TYPE_STANDARD, PACK_TYPE_PREMIUM, PACK_TYPE_BOT_BOUNTY] as const) {
    const result = drawPack(packType, randomness);
    assert.equal(result.ok, true);
    if (!result.ok) continue;
    const items = result.value;
    assert.equal(items.length, 3);
    assert.deepEqual(drawPack(packType, bytesToHex(randomness)), result);
    for (let i = 0; i < 3; i++) {
      const item = items[i]!;
      assert.ok(item.slot === 0 || item.slot === 1);
      assert.ok(item.rarity >= 0 && item.rarity <= 3);
      assert.match(item.seed, /^[0-9a-f]{16}$/);
      // recompute canonical hash layout
      const h = sha256(
        concatBytes(randomness, utf8("cupped-item-v2"), Uint8Array.of(packType, i))
      );
      const roll = u32LeFromBytes(h, 0) % 10000;
      let cumulative = 0;
      let expectedRarity = 0;
      for (let r = 0; r < 4; r++) {
        cumulative += PACK_ODDS_BPS[packType][i]![r]!;
        if (roll < cumulative) {
          expectedRarity = r;
          break;
        }
      }
      assert.equal(item.rarity, expectedRarity);
      assert.equal(item.slot, h[12]! % 2);
      assert.equal(item.seed, bytesToHex(h.subarray(4, 12)));
    }
    assert.notEqual(items[2].rarity, 0);
  }
  const a = drawPack(PACK_TYPE_STANDARD, rngFrom("a"));
  const b = drawPack(PACK_TYPE_STANDARD, rngFrom("b"));
  assert.notDeepEqual(a, b);
});

test("drawPack rejects invalid pack type and randomness length", () => {
  const randomness = rngFrom("draw-pack-invalid");
  const badType = drawPack(7 as PackType, randomness);
  assert.equal(badType.ok, false);
  if (!badType.ok) assert.equal(badType.error.code, "INVALID_CONFIG");
  const short = drawPack(PACK_TYPE_STANDARD, new Uint8Array(31));
  assert.equal(short.ok, false);
  if (!short.ok) assert.equal(short.error.code, "INVALID_CONFIG");
  assert.equal(packOddsSumToDenominator([[1, 2, 3, 4]]), false);
  assert.equal(packOddsSumToDenominator([[1, 2, 3, 4], [1, 2, 3, 4], [1, 2, 3, 4]]), false);
});

test("100,000 simulated pack draws per type match the published odds within tolerance", () => {
  const N = 100_000;
  const packTypes = [PACK_TYPE_STANDARD, PACK_TYPE_PREMIUM, PACK_TYPE_BOT_BOUNTY] as const;
  const prefix = utf8("pack-sim-v1");
  for (const packType of packTypes) {
    const counts = [
      [0, 0, 0, 0],
      [0, 0, 0, 0],
      [0, 0, 0, 0],
    ];
    for (let i = 0; i < N; i++) {
      const randomness = sha256(concatBytes(prefix, Uint8Array.of(packType), u64Le(i)));
      const result = drawPack(packType, randomness);
      assert.equal(result.ok, true);
      if (!result.ok) assert.fail(result.error.message);
      for (let slot = 0; slot < 3; slot++) {
        counts[slot]![result.value[slot]!.rarity]! += 1;
      }
    }
    const odds = PACK_ODDS_BPS[packType];
    for (let slot = 0; slot < 3; slot++) {
      for (let rarity = 0; rarity < 4; rarity++) {
        const expected = odds[slot]![rarity]! / 10000;
        const observedCount = counts[slot]![rarity]!;
        const observed = observedCount / N;
        const sigma = Math.sqrt((expected * (1 - expected)) / N);
        const tolerance = 5 * sigma + 1e-12;
        assert.ok(
          Math.abs(observed - expected) <= tolerance,
          `pack ${packType} slot ${slot} rarity ${rarity}: observed ${observedCount}/${N} (${(observed * 100).toFixed(2)}%) expected ${(expected * 100).toFixed(2)}% +/- ${(tolerance * 100).toFixed(3)}%`
        );
      }
      assert.equal(counts[slot]!.reduce((a, b) => a + b, 0), N);
    }
  }
});
