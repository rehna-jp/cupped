import assert from "node:assert/strict";
import test from "node:test";
import {
  BOT_CHALLENGE_FALSE_PROBABILITY,
  BOT_OPEN_CONFIDENCE,
  BOT_RAISE_CONFIDENCE,
  chooseBotMove,
  probabilityBidTrue,
  validateBid,
  type Bid,
} from "../src/index.ts";

function allBids(total: number): Bid[] {
  const out: Bid[] = [];
  for (let quantity = 1; quantity <= total; quantity++) {
    for (let face = 1; face <= 6; face++) out.push({ quantity, face });
  }
  return out;
}

test("opening bid is legal and reaches the confidence threshold when possible", () => {
  const cases: Array<{ dice: number[]; total: number }> = [
    { dice: [1, 1, 2, 3, 4], total: 10 },
    { dice: [2, 3, 4, 5, 6], total: 10 },
    { dice: [6, 6, 6, 5, 1], total: 10 },
    { dice: [3], total: 2 },
    { dice: [5, 5], total: 4 },
  ];
  for (const c of cases) {
    const move = chooseBotMove({
      ownDice: c.dice,
      totalDiceInPlay: c.total,
      standingBid: null,
      mySeat: 0,
    });
    assert.equal(move.kind, "bid");
    if (move.kind !== "bid") continue;
    const check = validateBid(move.bid, c.total, null);
    assert.equal(check.ok, true, `opening bid ${move.bid.quantity}x${move.bid.face} should be legal`);
    assert.ok(move.trueProbability >= BOT_OPEN_CONFIDENCE - 1e-12);
    assert.ok(Math.abs(move.trueProbability - probabilityBidTrue(move.bid, c.dice, c.total)) < 1e-12);
  }
});

test("challenges a clearly impossible standing bid", () => {
  // 10 dice total, own hand has no sixes, bid claims 10 sixes -> false with probability 1.
  const move = chooseBotMove({
    ownDice: [1, 2, 3, 4, 5],
    totalDiceInPlay: 10,
    standingBid: { quantity: 10, face: 6 },
    mySeat: 0,
    bidSeat: 1,
  });
  assert.equal(move.kind, "challenge");
  if (move.kind === "challenge") assert.ok(move.falseProbability >= 0.999);
});

test("challenges when the standing bid is likely false even if a raise exists", () => {
  // Own hand [1,2,3,4,5]; opponent claims 5 twos. Only one own two, 5 unknown need 4 twos.
  const standing: Bid = { quantity: 5, face: 2 };
  const pFalse = 1 - probabilityBidTrue(standing, [1, 2, 3, 4, 5], 10);
  assert.ok(pFalse >= BOT_CHALLENGE_FALSE_PROBABILITY);
  const move = chooseBotMove({
    ownDice: [1, 2, 3, 4, 5],
    totalDiceInPlay: 10,
    standingBid: standing,
    mySeat: 0,
    bidSeat: 1,
  });
  assert.equal(move.kind, "challenge");
});

test("raises instead of challenging a likely-true bid", () => {
  // Bot holds four sixes; opponent bids 4x6 which is true with probability 1.
  const standing: Bid = { quantity: 4, face: 6 };
  const move = chooseBotMove({
    ownDice: [6, 6, 6, 6, 2],
    totalDiceInPlay: 10,
    standingBid: standing,
    mySeat: 0,
    bidSeat: 1,
  });
  assert.equal(move.kind, "bid");
  if (move.kind !== "bid") return;
  assert.equal(validateBid(move.bid, 10, standing).ok, true);
  assert.ok(move.trueProbability >= BOT_RAISE_CONFIDENCE - 1e-12);
});

test("never challenges its own standing bid", () => {
  for (const dice of [
    [1, 1, 1, 1, 1],
    [2, 3, 4, 5, 6],
    [6, 6, 1, 1, 1],
  ]) {
    for (const face of [1, 2, 6]) {
      const standing: Bid = { quantity: 1, face };
      const move = chooseBotMove({
        ownDice: dice,
        totalDiceInPlay: 10,
        standingBid: standing,
        mySeat: 0,
        bidSeat: 0,
      });
      assert.equal(move.kind, "bid", "must never challenge own bid");
      if (move.kind === "bid") {
        assert.equal(validateBid(move.bid, 10, standing).ok, true);
        assert.ok(move.bid.quantity > standing.quantity || move.bid.face > standing.face);
      }
    }
  }
});

test("returned bid is always a legal raise across many states", () => {
  const hands: number[][] = [
    [1, 1, 2, 3, 4],
    [2, 3, 4, 5, 6],
    [6, 6, 6, 6, 6],
    [5, 5, 2, 2, 1],
    [3, 3, 3, 3, 3],
    [1, 2, 3, 4, 5],
  ];
  for (const dice of hands) {
    for (const standing of allBids(10)) {
      // Skip states where the standing bid equals the max possible (no legal raise, only challenge);
      // chooseBotMove must then challenge rather than throw.
      const move = chooseBotMove({
        ownDice: dice,
        totalDiceInPlay: 10,
        standingBid: standing,
        mySeat: 0,
        bidSeat: 1,
      });
      if (move.kind === "bid") {
        assert.equal(
          validateBid(move.bid, 10, standing).ok,
          true,
          `illegal raise ${move.bid.quantity}x${move.bid.face} over ${standing.quantity}x${standing.face} for [${dice}]`,
        );
        assert.ok(move.trueProbability >= 0 && move.trueProbability <= 1);
      } else {
        assert.ok(move.falseProbability >= 0 && move.falseProbability <= 1);
      }
    }
  }
});

test("late-game one-die-each decisions are legal and sensible", () => {
  // Bot has a single 4, opponent has one hidden die, total 2.
  const open = chooseBotMove({
    ownDice: [4],
    totalDiceInPlay: 2,
    standingBid: null,
    mySeat: 0,
  });
  assert.equal(open.kind, "bid");
  if (open.kind === "bid") {
    assert.equal(validateBid(open.bid, 2, null).ok, true);
    assert.equal(open.bid.face, 4, "should open on its own die");
    assert.equal(open.bid.quantity, 1);
  }

  // Opponent claims 2x6 while bot holds a 1: one unknown die, P(at least two sixes)=0 -> challenge.
  const challenge = chooseBotMove({
    ownDice: [1],
    totalDiceInPlay: 2,
    standingBid: { quantity: 2, face: 6 },
    mySeat: 0,
    bidSeat: 1,
  });
  assert.equal(challenge.kind, "challenge");
});

test("is deterministic (no RNG) and does not mutate input", () => {
  const dice = Object.freeze([2, 4, 4, 1, 6]);
  const standing = Object.freeze({ quantity: 2, face: 4 });
  const input = {
    ownDice: dice as unknown as ArrayLike<number>,
    totalDiceInPlay: 10,
    standingBid: standing as Bid,
    mySeat: 0,
    bidSeat: 1,
  };
  const a = chooseBotMove(input);
  const b = chooseBotMove(input);
  assert.deepEqual(a, b);
  assert.deepEqual(dice, [2, 4, 4, 1, 6]);
  assert.deepEqual(standing, { quantity: 2, face: 4 });
});

test("rejects invalid table state", () => {
  assert.throws(() =>
    chooseBotMove({ ownDice: [7], totalDiceInPlay: 2, standingBid: null, mySeat: 0 }),
  );
  assert.throws(() =>
    chooseBotMove({ ownDice: [1, 2], totalDiceInPlay: 1, standingBid: null, mySeat: 0 }),
  );
});
