import { DICE_SIDES, MAX_FACE, MAX_TOTAL_DICE, MIN_FACE, START_DICE } from "./constants.js";
import type { Bid } from "./types.js";

const ONE_DIE_PROB = 1 / DICE_SIDES;

export function binomialCoefficient(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  const kk = Math.min(k, n - k);
  let result = 1;
  for (let i = 1; i <= kk; i++) {
    result = (result * (n - kk + i)) / i;
  }
  return result;
}

/** Exact binomial tail P(X >= k) for X ~ Binomial(n, p). n is at most 30 in Cupped. */
export function chanceAtLeast(n: number, p: number, k: number): number {
  if (!Number.isInteger(n) || n < 0) throw new Error("n must be a non-negative integer");
  if (p < 0 || p > 1 || Number.isNaN(p)) throw new Error("p must be in [0, 1]");
  if (k <= 0) return 1;
  if (k > n) return 0;
  if (p === 0) return 0;
  if (p === 1) return 1;
  let sum = 0;
  for (let i = k; i <= n; i++) {
    sum +=
      binomialCoefficient(n, i) *
      Math.pow(p, i) *
      Math.pow(1 - p, n - i);
  }
  return Math.min(1, Math.max(0, sum));
}

function countOwnFace(ownDice: ArrayLike<number>, face: number): number {
  let count = 0;
  for (let i = 0; i < ownDice.length; i++) {
    const d = ownDice[i]!;
    if (!Number.isInteger(d) || d < MIN_FACE || d > MAX_FACE) {
      throw new Error("die must be an integer 1..6");
    }
    if (d === face) count += 1;
  }
  return count;
}

/**
 * Probability that a bid is true given the player's own dice.
 * Unknown dice are independent uniform 1..6, so the needed count is
 * Binomial(unknown, 1/6) >= quantity - ownCount.
 */
export function probabilityBidTrue(
  bid: Bid,
  ownDice: ArrayLike<number>,
  totalDiceInPlay: number
): number {
  if (!Number.isInteger(bid.quantity) || bid.quantity < 1) {
    throw new Error("bid.quantity must be a positive integer");
  }
  if (!Number.isInteger(bid.face) || bid.face < MIN_FACE || bid.face > MAX_FACE) {
    throw new Error("bid.face must be an integer 1..6");
  }
  if (ownDice.length > START_DICE) throw new Error("own hand has at most 5 dice");
  if (
    !Number.isInteger(totalDiceInPlay) ||
    totalDiceInPlay < ownDice.length ||
    totalDiceInPlay > MAX_TOTAL_DICE
  ) {
    throw new Error("totalDiceInPlay is inconsistent with own hand");
  }
  const ownCount = countOwnFace(ownDice, bid.face);
  const unknown = totalDiceInPlay - ownDice.length;
  const needed = bid.quantity - ownCount;
  return chanceAtLeast(unknown, ONE_DIE_PROB, needed);
}

export function probabilityBidFalse(
  bid: Bid,
  ownDice: ArrayLike<number>,
  totalDiceInPlay: number
): number {
  return 1 - probabilityBidTrue(bid, ownDice, totalDiceInPlay);
}

export function expectedFaceCount(totalDiceInPlay: number): number {
  if (!Number.isInteger(totalDiceInPlay) || totalDiceInPlay < 0) {
    throw new Error("totalDiceInPlay must be a non-negative integer");
  }
  return totalDiceInPlay / DICE_SIDES;
}

/** Posterior probability that the standing bid is true after observing own hand. */
export function challengeWinProbability(
  bid: Bid,
  ownDice: ArrayLike<number>,
  totalDiceInPlay: number
): number {
  return probabilityBidFalse(bid, ownDice, totalDiceInPlay);
}
