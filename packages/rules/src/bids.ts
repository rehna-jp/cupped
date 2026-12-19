import {
  MAX_FACE,
  MAX_PLAYERS,
  MIN_FACE,
  START_DICE,
} from "./constants.js";
import { err, ok, type Result } from "./errors.js";
import type { Bid } from "./types.js";

export function isStrictlyHigherBid(candidate: Bid, standing: Bid): boolean {
  if (candidate.quantity > standing.quantity) return true;
  if (candidate.quantity < standing.quantity) return false;
  return candidate.face > standing.face;
}

export function isBidInBounds(bid: Bid, totalDiceInPlay: number): boolean {
  if (!Number.isInteger(bid.quantity) || !Number.isInteger(bid.face)) return false;
  if (bid.quantity < 1 || bid.quantity > totalDiceInPlay) return false;
  if (bid.face < MIN_FACE || bid.face > MAX_FACE) return false;
  return true;
}

export function validateBid(
  bid: Bid,
  totalDiceInPlay: number,
  standing: Bid | null
): Result<Bid> {
  if (!Number.isInteger(bid.quantity) || !Number.isInteger(bid.face)) {
    return err("BID_OUT_OF_BOUNDS", "bid quantity and face must be integers");
  }
  if (bid.quantity < 1 || bid.quantity > totalDiceInPlay) {
    return err(
      "BID_OUT_OF_BOUNDS",
      `bid quantity must be 1..${totalDiceInPlay}, got ${bid.quantity}`
    );
  }
  if (bid.face < MIN_FACE || bid.face > MAX_FACE) {
    return err("BID_OUT_OF_BOUNDS", `bid face must be ${MIN_FACE}..${MAX_FACE}`);
  }
  if (standing !== null && !isStrictlyHigherBid(bid, standing)) {
    return err(
      "BID_NOT_HIGHER",
      `bid ${bid.quantity}x${bid.face} must be strictly higher than ${standing.quantity}x${standing.face}`
    );
  }
  return ok({ quantity: bid.quantity, face: bid.face });
}

export function defaultStartingDice(): number {
  return START_DICE;
}

export function maxPlayers(): number {
  return MAX_PLAYERS;
}
