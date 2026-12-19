import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  ADJECTIVES,
  NOUNS,
  PACK_ODDS_BPS,
  PALETTES,
  PATTERNS,
  bytesToHex,
  chanceAtLeast,
  computeHandCommitmentHex,
  createGameState,
  deriveHandDice,
  deriveHandSalt,
  drawPack,
  generateItemVisual,
  handFromRandomness,
  probabilityBidFalse,
  probabilityBidTrue,
  type PackType,
} from "../src/index.ts";
import { executeVectorOp, type VectorOp } from "../scripts/replay.ts";

function readVector(name: string): any {
  return JSON.parse(
    readFileSync(new URL(`../vectors/${name}`, import.meta.url), "utf8")
  );
}

function close(actual: number, expected: number, eps = 1e-12): void {
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `expected ${expected}, got ${actual}`
  );
}

test("game vectors replay to the recorded states and events", () => {
  const vectors = readVector("game-vectors.json");
  assert.equal(vectors.schemaVersion, 1);
  assert.ok(vectors.scenarios.length >= 5);
  assert.ok(vectors.opErrors.length >= 15);

  for (const scenario of vectors.scenarios) {
    const created = createGameState(scenario.setup);
    assert.equal(created.ok, true, `${scenario.name}: createGameState failed`);
    if (!created.ok) continue;
    assert.deepEqual(created.value, scenario.initialState, `${scenario.name}: initial state`);

    let state = created.value;
    for (let i = 0; i < scenario.steps.length; i++) {
      const step = scenario.steps[i]!;
      const op: VectorOp = step as VectorOp;
      const out = executeVectorOp(state, op);
      assert.equal(out.ok, true, `${scenario.name} step ${i} (${op.op}) failed`);
      if (!out.ok) continue;
      assert.deepEqual(out.value.state, step.state, `${scenario.name} step ${i} state`);
      if ("resolution" in step) {
        assert.deepEqual(out.value.resolution, step.resolution, `${scenario.name} step ${i} resolution`);
      }
      if ("event" in step) {
        assert.deepEqual(out.value.event, step.event, `${scenario.name} step ${i} event`);
      }
      if ("result" in step) {
        assert.deepEqual(out.value.result, step.result, `${scenario.name} step ${i} result`);
      }
      state = out.value.state;
    }
    assert.equal(state.phase, "finished", `${scenario.name}: scenario must finish`);
  }

  for (const vector of vectors.createErrors) {
    const res = createGameState(vector.setup);
    assert.equal(res.ok, false, `${vector.name}: expected failure`);
    if (!res.ok) assert.equal(res.error.code, vector.expectedError, vector.name);
  }

  for (const vector of vectors.opErrors) {
    const created = createGameState(vector.setup);
    assert.equal(created.ok, true, `${vector.name}: setup failed`);
    if (!created.ok) continue;
    let state = created.value;
    for (const op of vector.prelude as VectorOp[]) {
      const out = executeVectorOp(state, op);
      assert.equal(out.ok, true, `${vector.name}: prelude failed`);
      if (!out.ok) break;
      state = out.value.state;
    }
    const res = executeVectorOp(state, vector.failingOp as VectorOp);
    assert.equal(res.ok, false, `${vector.name}: expected error ${vector.expectedError}`);
    if (!res.ok) assert.equal(res.error.code, vector.expectedError, vector.name);
  }
});

test("commitment vectors match fixed and derived values", () => {
  const vectors = readVector("commitment-vectors.json");
  assert.equal(vectors.schemaVersion, 1);
  for (const fixed of vectors.fixed) {
    assert.equal(
      computeHandCommitmentHex(fixed.dice, fixed.round, fixed.seat, fixed.saltHex),
      fixed.commitmentHex,
      fixed.name
    );
  }
  for (const derived of vectors.derived) {
    const hand = handFromRandomness(
      derived.randomness,
      derived.round,
      derived.seat,
      derived.diceCount
    );
    assert.deepEqual(hand.dice, derived.dice, derived.name);
    assert.equal(bytesToHex(hand.salt), derived.saltHex, derived.name);
    assert.equal(hand.commitmentHex, derived.commitmentHex, derived.name);
    assert.deepEqual(
      deriveHandDice(derived.randomness, derived.round, derived.seat, derived.diceCount),
      derived.dice
    );
    assert.equal(
      bytesToHex(deriveHandSalt(derived.randomness, derived.round, derived.seat)),
      derived.saltHex
    );
  }
});

test("bot probability vectors match", () => {
  const vectors = readVector("bot-vectors.json");
  assert.equal(vectors.schemaVersion, 1);
  assert.ok(vectors.cases.length >= 6);
  for (const example of vectors.chanceAtLeastExamples) {
    close(
      chanceAtLeast(example.n, example.pNumerator / example.pDenominator, example.k),
      example.value
    );
  }
  for (const c of vectors.cases) {
    close(probabilityBidTrue(c.bid, c.ownDice, c.totalDiceInPlay), c.probabilityTrue);
    close(probabilityBidFalse(c.bid, c.ownDice, c.totalDiceInPlay), c.probabilityFalse);
  }
});

test("pack vectors match odds tables and deterministic draws", () => {
  const vectors = readVector("pack-vectors.json");
  assert.equal(vectors.schemaVersion, 1);
  for (const pt of vectors.packTypes as { packType: PackType; oddsBps: number[][] }[]) {
    assert.deepEqual(PACK_ODDS_BPS[pt.packType], pt.oddsBps);
  }
  assert.ok(vectors.draws.length >= 6);
  for (const draw of vectors.draws) {
    const res = drawPack(draw.packType, draw.randomness);
    assert.equal(res.ok, true, draw.name);
    if (res.ok) assert.deepEqual(res.value, draw.items, draw.name);
  }
});

test("item visual vectors match generator and vocabulary", () => {
  const vectors = readVector("item-vectors.json");
  assert.equal(vectors.schemaVersion, 1);
  assert.deepEqual(vectors.vocabulary.adjectives, [...ADJECTIVES]);
  assert.deepEqual(vectors.vocabulary.nouns, [...NOUNS]);
  assert.deepEqual(vectors.vocabulary.palettes, PALETTES);
  assert.deepEqual(vectors.vocabulary.patterns, [...PATTERNS]);
  assert.ok(vectors.visuals.length >= 12);
  for (const visual of vectors.visuals) {
    assert.deepEqual(generateItemVisual(visual.seed), visual, visual.seed);
  }
});
