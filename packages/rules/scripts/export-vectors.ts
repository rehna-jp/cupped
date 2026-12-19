import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ADJECTIVES,
  BPS_DENOMINATOR,
  DICE_SIDES,
  DOMAINS,
  ITEM_SLOT_CUP,
  ITEM_SLOT_DICE_SET,
  ITEM_SLOT_NAMES,
  MAX_CONSECUTIVE_TIMEOUTS,
  MAX_FACE,
  MAX_PLAYERS,
  MIN_FACE,
  MIN_PLAYERS,
  NOUNS,
  PACK_ODDS_BPS,
  PACK_SIZE,
  PACK_TYPE_BOT_BOUNTY,
  PACK_TYPE_NAMES,
  PACK_TYPE_PREMIUM,
  PACK_TYPE_STANDARD,
  PALETTES,
  PATTERNS,
  RANDOMNESS_BYTES,
  RARITY_NAMES,
  SALT_BYTES,
  SEED_BYTES,
  START_DICE,
  TURN_SECONDS,
  bytesToHex,
  chanceAtLeast,
  computeHandCommitmentHex,
  createGameState,
  drawPack,
  generateItemVisual,
  handFromRandomness,
  probabilityBidFalse,
  probabilityBidTrue,
  sha256,
  utf8,
  type GameSetup,
  type GameState,
} from "../src/index.ts";
import { executeVectorOp, type VectorOp } from "./replay.ts";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "..", "vectors");
mkdirSync(outDir, { recursive: true });

function writeJson(name: string, value: unknown): void {
  writeFileSync(join(outDir, name), JSON.stringify(value, null, 2) + "\n", "utf8");
}

function must<T>(
  result: { ok: true; value: T } | { ok: false; error: { code: string; message: string } }
): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
}

function snapshot(state: GameState): GameState {
  return JSON.parse(JSON.stringify(state));
}

function seed32(label: string): Uint8Array {
  return sha256(utf8(label));
}

// ---------------------------------------------------------------------------
// Game vectors
// ---------------------------------------------------------------------------

type ScenarioStep = VectorOp & { state: GameState; resolution?: unknown; event?: unknown; result?: unknown };

interface Scenario {
  name: string;
  setup: GameSetup;
  initialState: GameState;
  steps: ScenarioStep[];
}

function buildScenario(name: string, setup: GameSetup, ops: VectorOp[]): Scenario {
  const initialState = must(createGameState(setup));
  let state = snapshot(initialState);
  const steps: ScenarioStep[] = [];
  for (const op of ops) {
    const out = must(executeVectorOp(state, op));
    const step: ScenarioStep = { ...op, state: snapshot(out.state) } as ScenarioStep;
    if (out.resolution) step.resolution = JSON.parse(JSON.stringify(out.resolution));
    if (out.event) step.event = JSON.parse(JSON.stringify(out.event));
    if (out.result) step.result = JSON.parse(JSON.stringify(out.result));
    steps.push(step);
    state = out.state;
  }
  return { name, setup, initialState, steps };
}

const scenarios: Scenario[] = [
  buildScenario(
    "two-player-winner-takes-all",
    { playerCount: 2, startingDice: 2, turnSeconds: 20, feeBps: 250 },
    [
      { op: "startRound", now: 1000 },
      { op: "applyBid", seat: 0, bid: { quantity: 2, face: 3 }, now: 1002 },
      {
        op: "applyChallenge",
        seat: 1,
        revealedHands: [
          [3, 4],
          [3, 2],
          [],
          [],
          [],
          [],
        ],
        now: 1003,
      },
      { op: "startRound", now: 1050 },
      { op: "applyBid", seat: 1, bid: { quantity: 1, face: 5 }, now: 1051 },
      { op: "applyBid", seat: 0, bid: { quantity: 2, face: 5 }, now: 1052 },
      { op: "applyBid", seat: 1, bid: { quantity: 3, face: 5 }, now: 1053 },
      {
        op: "applyChallenge",
        seat: 0,
        revealedHands: [
          [1, 5],
          [5],
          [],
          [],
          [],
          [],
        ],
        now: 1054,
      },
      { op: "computePayout", potLamports: 2000 },
    ]
  ),
  buildScenario(
    "four-player-split-timeouts-and-challenge",
    {
      playerCount: 4,
      startingDice: 1,
      turnSeconds: 10,
      feeBps: 500,
      payoutMode: "split_60_30_10",
    },
    [
      { op: "startRound", now: 0 },
      { op: "applyTimeout", now: 10 },
      { op: "startRound", now: 20 },
      { op: "applyBid", seat: 1, bid: { quantity: 1, face: 2 }, now: 21 },
      { op: "applyTimeout", now: 31 },
      { op: "startRound", now: 40 },
      { op: "applyBid", seat: 3, bid: { quantity: 1, face: 6 }, now: 41 },
      {
        op: "applyChallenge",
        seat: 1,
        revealedHands: [
          [],
          [1],
          [],
          [1],
          [],
          [],
        ],
        now: 42,
      },
      { op: "computePayout", potLamports: 4000 },
    ]
  ),
  buildScenario(
    "three-player-consecutive-timeout-forfeit-then-round",
    { playerCount: 3, startingDice: 5, turnSeconds: 5, feeBps: 100 },
    [
      { op: "startRound", now: 0 },
      { op: "applyTimeout", now: 5 },
      { op: "startRound", now: 10 },
      { op: "applyTimeout", now: 15 },
      { op: "startRound", now: 20 },
      { op: "applyBid", seat: 1, bid: { quantity: 1, face: 1 }, now: 21 },
      {
        op: "applyChallenge",
        seat: 2,
        revealedHands: [
          [],
          [1, 1, 1, 1, 1],
          [2, 2, 2, 2, 2],
          [],
          [],
          [],
        ],
        now: 22,
      },
      { op: "applyLeave", seat: 2 },
    ]
  ),
  buildScenario(
    "three-player-leave-then-finish",
    { playerCount: 3, startingDice: 2, turnSeconds: 20, feeBps: 250 },
    [
      { op: "startRound", now: 0 },
      { op: "applyBid", seat: 0, bid: { quantity: 1, face: 4 }, now: 1 },
      { op: "applyLeave", seat: 1 },
      { op: "applyLeave", seat: 2 },
    ]
  ),
  buildScenario(
    "six-player-start-and-single-round",
    { playerCount: 6, startingDice: 1, turnSeconds: 15, feeBps: 0 },
    [
      { op: "startRound", now: 500 },
      { op: "applyBid", seat: 0, bid: { quantity: 1, face: 1 }, now: 501 },
      { op: "applyBid", seat: 1, bid: { quantity: 1, face: 2 }, now: 502 },
      { op: "applyBid", seat: 2, bid: { quantity: 2, face: 3 }, now: 503 },
      { op: "applyBid", seat: 3, bid: { quantity: 3, face: 4 }, now: 504 },
      { op: "applyBid", seat: 4, bid: { quantity: 4, face: 5 }, now: 505 },
      { op: "applyBid", seat: 5, bid: { quantity: 5, face: 6 }, now: 506 },
      {
        op: "applyChallenge",
        seat: 0,
        revealedHands: [
          [1],
          [2],
          [3],
          [4],
          [5],
          [6],
        ],
        now: 507,
      },
      { op: "applyLeave", seat: 0 },
      { op: "applyLeave", seat: 1 },
      { op: "applyLeave", seat: 2 },
      { op: "applyLeave", seat: 3 },
    ]
  ),
];

// ---------------------------------------------------------------------------
// Error vectors
// ---------------------------------------------------------------------------

interface CreateErrorVector {
  name: string;
  setup: GameSetup;
  expectedError: string;
}

const createErrors: CreateErrorVector[] = [
  { name: "wilds are unsupported in v1", setup: { playerCount: 2, wildsEnabled: true }, expectedError: "UNSUPPORTED_WILDS" },
  { name: "too few players", setup: { playerCount: 1 }, expectedError: "INVALID_CONFIG" },
  { name: "too many players", setup: { playerCount: 7 }, expectedError: "INVALID_CONFIG" },
  { name: "split payout needs four players", setup: { playerCount: 3, payoutMode: "split_60_30_10" }, expectedError: "INVALID_CONFIG" },
  { name: "starting dice out of range", setup: { playerCount: 2, startingDice: 0 }, expectedError: "INVALID_CONFIG" },
  { name: "fee out of range", setup: { playerCount: 2, feeBps: 10001 }, expectedError: "INVALID_CONFIG" },
];

interface OpErrorVector {
  name: string;
  setup: GameSetup;
  prelude: VectorOp[];
  failingOp: VectorOp;
  expectedError: string;
}

const opErrors: OpErrorVector[] = [];
function addOpError(
  name: string,
  setup: GameSetup,
  prelude: VectorOp[],
  failingOp: VectorOp,
  expectedError: string
): void {
  let state = must(createGameState(setup));
  for (const op of prelude) state = must(executeVectorOp(state, op)).state;
  const res = executeVectorOp(state, failingOp);
  if (res.ok) throw new Error(`error vector ${name} unexpectedly succeeded`);
  if (res.error.code !== expectedError) {
    throw new Error(`error vector ${name} produced ${res.error.code}, expected ${expectedError}`);
  }
  opErrors.push({ name, setup, prelude, failingOp, expectedError });
}

const twoPlayer = { playerCount: 2, startingDice: 5, turnSeconds: 20, feeBps: 250 };
const inRound: VectorOp[] = [{ op: "startRound", now: 100 }];

addOpError("bid before round starts", twoPlayer, [], { op: "applyBid", seat: 0, bid: { quantity: 1, face: 1 }, now: 100 }, "ROUND_NOT_STARTED");
addOpError("challenge before round starts", twoPlayer, [], { op: "applyChallenge", seat: 0, revealedHands: [[1, 1, 1, 1, 1], [2, 2, 2, 2, 2], [], [], [], []], now: 100 }, "ROUND_NOT_STARTED");
addOpError("timeout before round starts", twoPlayer, [], { op: "applyTimeout", now: 100 }, "NOT_IN_ROUND");
addOpError("payout before finish", twoPlayer, [], { op: "computePayout", potLamports: 1000 }, "MATCH_NOT_FINISHED");
addOpError("round already started", twoPlayer, inRound, { op: "startRound", now: 101 }, "ROUND_ALREADY_STARTED");
addOpError("out of turn bid", twoPlayer, inRound, { op: "applyBid", seat: 1, bid: { quantity: 1, face: 2 }, now: 101 }, "NOT_YOUR_TURN");
addOpError("invalid seat", twoPlayer, inRound, { op: "applyBid", seat: 2, bid: { quantity: 1, face: 2 }, now: 101 }, "INVALID_SEAT");
addOpError("quantity zero", twoPlayer, inRound, { op: "applyBid", seat: 0, bid: { quantity: 0, face: 2 }, now: 101 }, "BID_OUT_OF_BOUNDS");
addOpError("quantity above total dice", twoPlayer, inRound, { op: "applyBid", seat: 0, bid: { quantity: 11, face: 2 }, now: 101 }, "BID_OUT_OF_BOUNDS");
addOpError("face out of range", twoPlayer, inRound, { op: "applyBid", seat: 0, bid: { quantity: 1, face: 7 }, now: 101 }, "BID_OUT_OF_BOUNDS");
addOpError("bid at deadline", twoPlayer, inRound, { op: "applyBid", seat: 0, bid: { quantity: 1, face: 2 }, now: 120 }, "TURN_EXPIRED");
addOpError("negative time is invalid", twoPlayer, inRound, { op: "applyBid", seat: 0, bid: { quantity: 1, face: 2 }, now: -1 }, "INVALID_CONFIG");
addOpError("timeout before deadline", twoPlayer, inRound, { op: "applyTimeout", now: 119 }, "TIMEOUT_NOT_DUE");
addOpError("challenge without standing bid", twoPlayer, inRound, { op: "applyChallenge", seat: 0, revealedHands: [[1, 1, 1, 1, 1], [2, 2, 2, 2, 2], [], [], [], []], now: 101 }, "CHALLENGE_NOT_ALLOWED");
addOpError("non-higher bid", twoPlayer, [...inRound, { op: "applyBid", seat: 0, bid: { quantity: 2, face: 3 }, now: 101 }], { op: "applyBid", seat: 1, bid: { quantity: 2, face: 3 }, now: 102 }, "BID_NOT_HIGHER");
addOpError("challenge out of turn", twoPlayer, [...inRound, { op: "applyBid", seat: 0, bid: { quantity: 2, face: 3 }, now: 101 }], { op: "applyChallenge", seat: 0, revealedHands: [[1, 1, 1, 1, 1], [2, 2, 2, 2, 2], [], [], [], []], now: 102 }, "NOT_YOUR_TURN");
addOpError("challenge at deadline", twoPlayer, [...inRound, { op: "applyBid", seat: 0, bid: { quantity: 2, face: 3 }, now: 101 }], { op: "applyChallenge", seat: 1, revealedHands: [[1, 1, 1, 1, 1], [2, 2, 2, 2, 2], [], [], [], []], now: 121 }, "TURN_EXPIRED");
addOpError("invalid reveal count", twoPlayer, [...inRound, { op: "applyBid", seat: 0, bid: { quantity: 2, face: 3 }, now: 101 }], { op: "applyChallenge", seat: 1, revealedHands: [[3, 3, 3, 3, 3], [3, 3, 3, 3], [], [], [], []], now: 102 }, "INVALID_REVEAL");
addOpError("invalid reveal die", twoPlayer, [...inRound, { op: "applyBid", seat: 0, bid: { quantity: 2, face: 3 }, now: 101 }], { op: "applyChallenge", seat: 1, revealedHands: [[3, 3, 3, 3, 3], [3, 3, 3, 3, 7], [], [], [], []], now: 102 }, "INVALID_REVEAL");
addOpError("inactive seat reveal must be empty", twoPlayer, [...inRound, { op: "applyBid", seat: 0, bid: { quantity: 2, face: 3 }, now: 101 }], { op: "applyChallenge", seat: 1, revealedHands: [[3, 3, 3, 3, 3], [3, 3, 3, 3, 3], [1], [], [], []], now: 102 }, "INVALID_REVEAL");

const oneDieTwoPlayer = { playerCount: 2, startingDice: 1, turnSeconds: 20, feeBps: 250 };
const finishedPrelude: VectorOp[] = [
  { op: "startRound", now: 100 },
  { op: "applyBid", seat: 0, bid: { quantity: 1, face: 2 }, now: 101 },
  {
    op: "applyChallenge",
    seat: 1,
    revealedHands: [[2], [1], [], [], [], []],
    now: 102,
  },
];
addOpError("bid after match finished", oneDieTwoPlayer, finishedPrelude, { op: "applyBid", seat: 1, bid: { quantity: 1, face: 1 }, now: 103 }, "MATCH_FINISHED");
addOpError("challenge after match finished", oneDieTwoPlayer, finishedPrelude, { op: "applyChallenge", seat: 1, revealedHands: [[2], [1], [], [], [], []], now: 103 }, "MATCH_FINISHED");
addOpError("timeout after match finished", oneDieTwoPlayer, finishedPrelude, { op: "applyTimeout", now: 200 }, "MATCH_FINISHED");
addOpError("leave after match finished", oneDieTwoPlayer, finishedPrelude, { op: "applyLeave", seat: 0 }, "MATCH_FINISHED");
addOpError("start round after match finished", oneDieTwoPlayer, finishedPrelude, { op: "startRound", now: 103 }, "MATCH_FINISHED");
addOpError("negative payout rejected", oneDieTwoPlayer, finishedPrelude, { op: "computePayout", potLamports: -1 }, "INVALID_PAYOUT");
addOpError("fractional payout rejected", oneDieTwoPlayer, finishedPrelude, { op: "computePayout", potLamports: 1.5 }, "INVALID_PAYOUT");

const threePlayer = { playerCount: 3, startingDice: 2, turnSeconds: 20, feeBps: 250 };
const leavePrelude: VectorOp[] = [
  { op: "startRound", now: 0 },
  { op: "applyBid", seat: 0, bid: { quantity: 1, face: 4 }, now: 1 },
  { op: "applyLeave", seat: 1 },
];
addOpError("leave inactive seat", threePlayer, leavePrelude, { op: "applyLeave", seat: 1 }, "SEAT_INACTIVE");
addOpError("leave invalid seat", threePlayer, leavePrelude, { op: "applyLeave", seat: 3 }, "INVALID_SEAT");

const gameVectors = {
  schemaVersion: 1,
  description:
    "Cupped rules golden vectors. Replay each scenario from createGameState(setup); each step is applied to the previous state and must produce the recorded state/extra fields. Error vectors must produce the recorded error code. TS source of truth: packages/rules; Rust mirror must match these vectors.",
  constants: {
    MAX_PLAYERS,
    MIN_PLAYERS,
    START_DICE,
    DICE_SIDES,
    MIN_FACE,
    MAX_FACE,
    TURN_SECONDS,
    MAX_CONSECUTIVE_TIMEOUTS,
    BPS_DENOMINATOR,
  },
  domains: DOMAINS,
  scenarios,
  createErrors,
  opErrors,
};

// ---------------------------------------------------------------------------
// Commitment vectors
// ---------------------------------------------------------------------------

const commitmentSeeds = [
  { round: 1, seat: 0, diceCount: 5 },
  { round: 1, seat: 1, diceCount: 5 },
  { round: 2, seat: 1, diceCount: 4 },
  { round: 5, seat: 3, diceCount: 3 },
  { round: 42, seat: 5, diceCount: 1 },
  { round: 0, seat: 0, diceCount: 0 },
];
const commitmentRecords = commitmentSeeds.map((cfg, i) => {
  const randomness = bytesToHex(seed32(`commitment-vector-randomness-${i}`));
  const hand = handFromRandomness(randomness, cfg.round, cfg.seat, cfg.diceCount);
  return {
    name: `derived-${i}`,
    randomness,
    round: cfg.round,
    seat: cfg.seat,
    diceCount: cfg.diceCount,
    ...hand,
    salt: hand.saltHex,
    commitment: hand.commitmentHex,
  };
});
// Keep records minimal while retaining explicit derived checks
const derivedCommitments = commitmentRecords.map((r) => ({
  name: r.name,
  randomness: r.randomness,
  round: r.round,
  seat: r.seat,
  diceCount: r.diceCount,
  dice: r.dice,
  saltHex: r.saltHex,
  commitmentHex: r.commitmentHex,
}));

const fixedCommitments = [
  {
    name: "fixed-full-hand",
    dice: [2, 5, 1, 6, 3],
    round: 7,
    seat: 4,
    saltHex: "00112233445566778899aabbccddeeff",
    commitmentHex: computeHandCommitmentHex(
      [2, 5, 1, 6, 3],
      7,
      4,
      "00112233445566778899aabbccddeeff"
    ),
  },
  {
    name: "fixed-short-hand",
    dice: [6, 1],
    round: 1,
    seat: 0,
    saltHex: "ffeeddccbbaa99887766554433221100",
    commitmentHex: computeHandCommitmentHex(
      [6, 1],
      1,
      0,
      "ffeeddccbbaa99887766554433221100"
    ),
  },
  {
    name: "fixed-empty-hand",
    dice: [],
    round: 0,
    seat: 0,
    saltHex: "00000000000000000000000000000000",
    commitmentHex: computeHandCommitmentHex(
      [],
      0,
      0,
      "00000000000000000000000000000000"
    ),
  },
];

const commitmentVectors = {
  schemaVersion: 1,
  description:
    "Hand commitment = sha256(dice_padded[5] || round_u64_le || seat_u8 || salt[16]). Dice derivation: sha256('cupped-die-v2' || randomness[32] || round_u64_le || seat_u8 || die_index_u8), die = u32_le(h[0..4]) % 6 + 1. Salt derivation: sha256('cupped-salt-v2' || randomness[32] || round_u64_le || seat_u8)[0..16].",
  domains: DOMAINS,
  randomnessBytes: RANDOMNESS_BYTES,
  saltBytes: SALT_BYTES,
  fixed: fixedCommitments,
  derived: derivedCommitments,
};

// ---------------------------------------------------------------------------
// Bot probability vectors
// ---------------------------------------------------------------------------

const botCases = [
  { bid: { quantity: 1, face: 3 }, ownDice: [3, 1, 2, 4, 5], totalDiceInPlay: 10 },
  { bid: { quantity: 2, face: 3 }, ownDice: [3, 1, 2, 4, 5], totalDiceInPlay: 10 },
  { bid: { quantity: 7, face: 3 }, ownDice: [3, 1, 2, 4, 5], totalDiceInPlay: 10 },
  { bid: { quantity: 2, face: 6 }, ownDice: [], totalDiceInPlay: 10 },
  { bid: { quantity: 3, face: 6 }, ownDice: [1, 2, 3, 4, 5], totalDiceInPlay: 10 },
  { bid: { quantity: 4, face: 2 }, ownDice: [2, 2, 3, 4, 5], totalDiceInPlay: 20 },
  { bid: { quantity: 30, face: 6 }, ownDice: [6, 6, 6, 6, 6], totalDiceInPlay: 30 },
  { bid: { quantity: 6, face: 1 }, ownDice: [2, 2, 3, 4, 5], totalDiceInPlay: 12 },
];
const botVectors = {
  schemaVersion: 1,
  description:
    "probabilityTrue = P(Binomial(totalDiceInPlay - ownDice.length, 1/6) >= bid.quantity - count(ownDice == bid.face)). probabilityFalse = 1 - probabilityTrue. Compare with tolerance 1e-12.",
  chanceAtLeastExamples: [
    { n: 5, pNumerator: 1, pDenominator: 6, k: 1, value: chanceAtLeast(5, 1 / 6, 1) },
    { n: 10, pNumerator: 1, pDenominator: 6, k: 2, value: chanceAtLeast(10, 1 / 6, 2) },
    { n: 25, pNumerator: 1, pDenominator: 6, k: 25, value: chanceAtLeast(25, 1 / 6, 25) },
  ],
  cases: botCases.map((c, i) => ({
    name: `bot-case-${i}`,
    ...c,
    probabilityTrue: probabilityBidTrue(c.bid, c.ownDice, c.totalDiceInPlay),
    probabilityFalse: probabilityBidFalse(c.bid, c.ownDice, c.totalDiceInPlay),
  })),
};

// ---------------------------------------------------------------------------
// Pack draw vectors
// ---------------------------------------------------------------------------

const packTypes = [PACK_TYPE_STANDARD, PACK_TYPE_PREMIUM, PACK_TYPE_BOT_BOUNTY] as const;
const packDrawRecords: unknown[] = [];
for (const packType of packTypes) {
  for (const label of ["a", "b", "c", "d"]) {
    const randomness = bytesToHex(seed32(`pack-vector-${packType}-${label}`));
    const items = must(drawPack(packType, randomness));
    packDrawRecords.push({
      name: `${PACK_TYPE_NAMES[packType]!.toLowerCase().replace(/ /g, "-")}-${label}`,
      packType,
      randomness,
      items,
    });
  }
}
const packVectors = {
  schemaVersion: 1,
  description:
    "Pack draw per slot i in 0..2: h = sha256(randomness[32] || 'cupped-item-v2' || packType_u8 || i_u8); rarityRoll = u32_le(h[0..4]) % 10000 using cumulative slot weights; seed = h[4..12] hex; itemSlot = h[12] % 2 (0 Cup, 1 Dice Set).",
  packTypes: packTypes.map((t) => ({
    packType: t,
    name: PACK_TYPE_NAMES[t],
    oddsBps: PACK_ODDS_BPS[t],
  })),
  randomnessBytes: RANDOMNESS_BYTES,
  packSize: PACK_SIZE,
  itemSlots: [
    { slot: ITEM_SLOT_CUP, name: ITEM_SLOT_NAMES[ITEM_SLOT_CUP] },
    { slot: ITEM_SLOT_DICE_SET, name: ITEM_SLOT_NAMES[ITEM_SLOT_DICE_SET] },
  ],
  rarities: RARITY_NAMES.map((name, rarity) => ({ rarity, name })),
  draws: packDrawRecords,
};

// ---------------------------------------------------------------------------
// Item visual vectors
// ---------------------------------------------------------------------------

const itemSeeds: string[] = ["0000000000000000", "ffffffffffffffff"];
for (let i = 0; i < 18; i++) {
  itemSeeds.push(bytesToHex(seed32(`item-vector-seed-${i}`).subarray(0, SEED_BYTES)));
}
const itemVectors = {
  schemaVersion: 1,
  description:
    "h = sha256('cupped-item-art-v1' || seed[8]); adjective = ADJECTIVES[u32_le(h[0..4]) % len]; noun = NOUNS[u32_le(h[4..8]) % len]; palette = PALETTES[u32_le(h[8..12]) % len]; pattern = PATTERNS[u32_le(h[12..16]) % len]; name = '<adjective> <noun>'.",
  domains: DOMAINS,
  vocabulary: {
    adjectives: [...ADJECTIVES],
    nouns: [...NOUNS],
    palettes: PALETTES.map((p) => ({ ...p })),
    patterns: [...PATTERNS],
  },
  visuals: itemSeeds.map((seed) => generateItemVisual(seed)),
};

writeJson("game-vectors.json", gameVectors);
writeJson("commitment-vectors.json", commitmentVectors);
writeJson("bot-vectors.json", botVectors);
writeJson("pack-vectors.json", packVectors);
writeJson("item-vectors.json", itemVectors);

console.log(`Wrote vectors to ${outDir}`);
console.log(
  `game: ${scenarios.length} scenarios, ${scenarios.reduce((n, s) => n + s.steps.length, 0)} steps, ${createErrors.length + opErrors.length} error cases`
);
console.log(
  `commitment: ${fixedCommitments.length} fixed, ${derivedCommitments.length} derived`
);
console.log(`bot: ${botVectors.cases.length} cases`);
console.log(`pack: ${packDrawRecords.length} draws`);
console.log(`item: ${itemVectors.visuals.length} visuals`);
