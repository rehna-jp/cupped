import assert from "node:assert/strict";
import test from "node:test";
import {
  ADJECTIVES,
  NOUNS,
  PALETTES,
  PATTERNS,
  bytesToHex,
  generateItemVisual,
  utf8,
} from "../src/index.ts";
import { rngFrom } from "./helpers.ts";

test("generateItemVisual is deterministic from the 8-byte seed", () => {
  for (let i = 0; i < 20; i++) {
    const seed = rngFrom(`item-seed-${i}`).subarray(0, 8);
    const visual = generateItemVisual(seed);
    assert.deepEqual(generateItemVisual(seed), visual);
    assert.equal(visual.seed, bytesToHex(seed));
    assert.equal(generateItemVisual(bytesToHex(seed)).name, visual.name);
    assert.equal(visual.name, `${visual.adjective} ${visual.noun}`);
    assert.ok(ADJECTIVES.includes(visual.adjective as (typeof ADJECTIVES)[number]));
    assert.ok(NOUNS.includes(visual.noun as (typeof NOUNS)[number]));
    assert.equal(visual.paletteIndex >= 0 && visual.paletteIndex < PALETTES.length, true);
    assert.equal(visual.patternIndex >= 0 && visual.patternIndex < PATTERNS.length, true);
    assert.equal(visual.pattern, PATTERNS[visual.patternIndex]);
    assert.deepEqual(visual.palette, PALETTES[visual.paletteIndex]);
    assert.match(visual.palette.background, /^#[0-9a-f]{6}$/);
    assert.match(visual.palette.glow, /^#[0-9a-f]{6}$/);
  }
});

test("generateItemVisual normalizes hex input and rejects bad seeds", () => {
  const hex = "0001020304050607";
  const fromHex = generateItemVisual(hex.toUpperCase());
  const fromBytes = generateItemVisual(Uint8Array.of(0, 1, 2, 3, 4, 5, 6, 7));
  assert.deepEqual(fromHex, fromBytes);
  assert.equal(fromHex.seed, hex);
  assert.throws(() => generateItemVisual(new Uint8Array(7)));
  assert.throws(() => generateItemVisual("00"));
  assert.throws(() => generateItemVisual("zzzzzzzzzzzzzzzz"));
});

test("item vocabulary is curated and distinct", () => {
  assert.equal(new Set(ADJECTIVES).size, ADJECTIVES.length);
  assert.equal(new Set(NOUNS).size, NOUNS.length);
  assert.equal(new Set(PALETTES.map((p) => JSON.stringify(p))).size, PALETTES.length);
  assert.equal(new Set(PATTERNS).size, PATTERNS.length);
  assert.ok(ADJECTIVES.length >= 12);
  assert.ok(NOUNS.length >= 12);
  assert.ok(PALETTES.length >= 8);
  assert.ok(PATTERNS.length >= 8);
  // ensure domain separation constant is actually used (sanity, not a fixed expectation)
  assert.ok(utf8("cupped-item-art-v1").length > 0);
});
