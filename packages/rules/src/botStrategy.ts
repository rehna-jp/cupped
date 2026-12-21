// Pure, deterministic bot strategy for Cupped Liar's Dice.
// No randomness: every decision is derived from the bot's own dice, the public standing
// bid and the public dice counts. Dice still come only from the on-chain VRF roll.
import { validateBid } from "./bids.js";
import { probabilityBidTrue } from "./bot.js";
import { MAX_FACE } from "./constants.js";
import type { Bid } from "./types.js";

/** Opening bid must be true with at least this probability given the bot's own hand. */
export const BOT_OPEN_CONFIDENCE = 0.72;
/** Raises aim for at least this probability of being true. */
export const BOT_RAISE_CONFIDENCE = 0.56;
/** Challenge immediately when the standing bid is at least this likely to be false. */
export const BOT_CHALLENGE_FALSE_PROBABILITY = 0.55;

export interface BotMoveInput {
  /** The bot's own dice (already trimmed to the current dice count). */
  ownDice: ArrayLike<number>;
  /** Total dice across all active seats. */
  totalDiceInPlay: number;
  /** Standing bid in the round, or null when the bot opens the round. */
  standingBid: Bid | null;
  /** Seat that made the standing bid (used to never challenge the bot's own bid). */
  bidSeat?: number | null;
  /** Bot's seat. */
  mySeat?: number | null;
}

export type BotMove =
  | { kind: "bid"; bid: Bid; trueProbability: number }
  | { kind: "challenge"; falseProbability: number };

interface Candidate {
  bid: Bid;
  trueProbability: number;
  pressure: number;
}

function rankHigher(a: Candidate, b: Candidate): boolean {
  // Prefer the higher bid (more dice, then higher face) at equal probability.
  return a.pressure > b.pressure || (a.pressure === b.pressure && a.bid.face > b.bid.face);
}

function rankSafer(a: Candidate, b: Candidate): boolean {
  return (
    a.trueProbability > b.trueProbability + 1e-12 ||
    (Math.abs(a.trueProbability - b.trueProbability) <= 1e-12 && rankHigher(a, b))
  );
}

/**
 * Choose a move for the bot's turn.
 *
 * - Opening: the highest-pressure legal bid whose true probability is at least
 *   `BOT_OPEN_CONFIDENCE` (falling back to the highest-probability legal bid).
 * - Facing a bid: challenge if it is at least `BOT_CHALLENGE_FALSE_PROBABILITY` likely to be
 *   false. Otherwise raise to the highest-pressure legal bid with true probability at least
 *   `BOT_RAISE_CONFIDENCE`. If no comfortable raise exists, challenge when the standing bid
 *   is more likely to be false than the best available raise is to be true; otherwise raise.
 *
 * The returned bid (when `kind === "bid"`) is always a legal bid for the given table state.
 */
export function chooseBotMove(input: BotMoveInput): BotMove {
  const total = input.totalDiceInPlay;
  const standing = input.standingBid;
  const candidates: Candidate[] = [];

  for (let quantity = 1; quantity <= total; quantity++) {
    for (let face = 1; face <= MAX_FACE; face++) {
      const bid: Bid = { quantity, face };
      const check = validateBid(bid, total, standing);
      if (!check.ok) continue;
      const trueProbability = probabilityBidTrue(bid, input.ownDice, total);
      candidates.push({ bid, trueProbability, pressure: quantity * 10 + face });
    }
  }

  if (!standing) {
    if (candidates.length === 0) throw new Error("no legal opening bid");
    const confident = candidates.filter((c) => c.trueProbability >= BOT_OPEN_CONFIDENCE);
    const pool = confident.length > 0 ? confident : candidates;
    let best = pool[0]!;
    for (const c of pool.slice(1)) {
      if (confident.length > 0 ? rankHigher(c, best) : rankSafer(c, best)) best = c;
    }
    return { kind: "bid", bid: best.bid, trueProbability: best.trueProbability };
  }

  const standTrue = probabilityBidTrue(standing, input.ownDice, total);
  const standFalse = 1 - standTrue;
  const cannotChallengeOwn =
    input.mySeat !== undefined &&
    input.mySeat !== null &&
    input.bidSeat !== undefined &&
    input.bidSeat !== null &&
    input.bidSeat === input.mySeat;
  const canChallenge = !cannotChallengeOwn;

  if (canChallenge && standFalse >= BOT_CHALLENGE_FALSE_PROBABILITY) {
    return { kind: "challenge", falseProbability: standFalse };
  }

  if (candidates.length > 0) {
    const comfortable = candidates.filter((c) => c.trueProbability >= BOT_RAISE_CONFIDENCE);
    if (comfortable.length > 0) {
      let best = comfortable[0]!;
      for (const c of comfortable.slice(1)) {
        if (rankHigher(c, best)) best = c;
      }
      return { kind: "bid", bid: best.bid, trueProbability: best.trueProbability };
    }

    let safest = candidates[0]!;
    for (const c of candidates.slice(1)) {
      if (rankSafer(c, safest)) safest = c;
    }
    if (canChallenge && standFalse >= safest.trueProbability) {
      return { kind: "challenge", falseProbability: standFalse };
    }
    return { kind: "bid", bid: safest.bid, trueProbability: safest.trueProbability };
  }

  if (canChallenge) return { kind: "challenge", falseProbability: standFalse };
  throw new Error("no legal bid available");
}
