import {
  BPS_DENOMINATOR,
  MAX_CONSECUTIVE_TIMEOUTS,
  MAX_FACE,
  MAX_PLAYERS,
  MIN_FACE,
  MIN_PLAYERS,
  START_DICE,
} from "./constants.js";
import { validateBid } from "./bids.js";
import { assertSeat } from "./bytes.js";
import { err, ok, type Result } from "./errors.js";
import type {
  Bid,
  ChallengeResolution,
  GameConfig,
  GameSetup,
  GameState,
  LeaveEvent,
  PayoutResult,
  RevealedHands,
  TimeoutEvent,
} from "./types.js";

function emptySeats<T>(value: T): T[] {
  return Array.from({ length: MAX_PLAYERS }, () => value);
}

export function cloneGameState(state: GameState): GameState {
  return {
    config: { ...state.config },
    seatCount: state.seatCount,
    active: [...state.active],
    diceCount: [...state.diceCount],
    timeoutStreaks: [...state.timeoutStreaks],
    round: state.round,
    starterSeat: state.starterSeat,
    turnSeat: state.turnSeat,
    turnDeadline: state.turnDeadline,
    phase: state.phase,
    standingBid: state.standingBid ? { ...state.standingBid } : null,
    bidSeat: state.bidSeat,
    bidsInRound: state.bidsInRound,
    eliminationOrder: [...state.eliminationOrder],
    winnerSeat: state.winnerSeat,
    finalRanking: [...state.finalRanking],
  };
}

export function activeSeats(state: GameState): number[] {
  const out: number[] = [];
  for (let seat = 0; seat < state.seatCount; seat++) {
    if (state.active[seat]) out.push(seat);
  }
  return out;
}

export function activeCount(state: GameState): number {
  return activeSeats(state).length;
}

export function totalDiceInPlay(state: GameState): number {
  let total = 0;
  for (let seat = 0; seat < state.seatCount; seat++) {
    if (state.active[seat]) total += state.diceCount[seat]!;
  }
  return total;
}

/** Next active seat clockwise after `fromSeat`, wrapping across seatCount. */
export function nextActiveSeat(state: GameState, fromSeat: number): number {
  for (let step = 1; step <= state.seatCount; step++) {
    const seat = (fromSeat + step) % state.seatCount;
    if (state.active[seat]) return seat;
  }
  throw new Error("no active seats");
}

function validateNow(nowSec: number): Result<number> {
  if (!Number.isFinite(nowSec) || nowSec < 0 || !Number.isInteger(nowSec)) {
    return err("INVALID_CONFIG", "nowSec must be a non-negative integer");
  }
  return ok(nowSec);
}

export function createGameState(setup: GameSetup): Result<GameState> {
  const playerCount = setup.playerCount;
  if (
    !Number.isInteger(playerCount) ||
    playerCount < MIN_PLAYERS ||
    playerCount > MAX_PLAYERS
  ) {
    return err("INVALID_CONFIG", `playerCount must be ${MIN_PLAYERS}..${MAX_PLAYERS}`);
  }
  const startingDice = setup.startingDice ?? START_DICE;
  if (!Number.isInteger(startingDice) || startingDice < 1 || startingDice > START_DICE) {
    return err("INVALID_CONFIG", `startingDice must be 1..${START_DICE}`);
  }
  const turnSeconds = setup.turnSeconds ?? 20;
  if (!Number.isInteger(turnSeconds) || turnSeconds < 1 || turnSeconds > 3600) {
    return err("INVALID_CONFIG", "turnSeconds must be an integer 1..3600");
  }
  const feeBps = setup.feeBps ?? 250;
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > BPS_DENOMINATOR) {
    return err("INVALID_CONFIG", `feeBps must be an integer 0..${BPS_DENOMINATOR}`);
  }
  const payoutMode = setup.payoutMode ?? "winner_takes_all";
  if (payoutMode !== "winner_takes_all" && payoutMode !== "split_60_30_10") {
    return err("INVALID_CONFIG", "unknown payoutMode");
  }
  if (payoutMode === "split_60_30_10" && playerCount < 4) {
    return err("INVALID_CONFIG", "split_60_30_10 requires at least 4 players");
  }
  if (setup.wildsEnabled === true) {
    return err("UNSUPPORTED_WILDS", "wilds are not supported in v1");
  }

  const config: GameConfig = {
    startingDice,
    turnSeconds,
    feeBps,
    payoutMode,
    wildsEnabled: false,
  };
  const active = emptySeats(false);
  const diceCount = emptySeats(0);
  for (let seat = 0; seat < playerCount; seat++) {
    active[seat] = true;
    diceCount[seat] = startingDice;
  }
  return ok({
    config,
    seatCount: playerCount,
    active,
    diceCount,
    timeoutStreaks: emptySeats(0),
    round: 0,
    starterSeat: 0,
    turnSeat: 0,
    turnDeadline: 0,
    phase: "awaiting_roll",
    standingBid: null,
    bidSeat: null,
    bidsInRound: 0,
    eliminationOrder: [],
    winnerSeat: null,
    finalRanking: [],
  });
}

function finalizeMatch(state: GameState, winnerSeat: number): GameState {
  state.phase = "finished";
  state.winnerSeat = winnerSeat;
  state.finalRanking = [winnerSeat, ...state.eliminationOrder.slice().reverse()];
  state.turnSeat = winnerSeat;
  state.starterSeat = winnerSeat;
  state.turnDeadline = 0;
  state.standingBid = null;
  state.bidSeat = null;
  return state;
}

function enterAwaitingRoll(state: GameState, nextStarter: number): GameState {
  state.phase = "awaiting_roll";
  state.starterSeat = nextStarter;
  state.turnSeat = nextStarter;
  state.turnDeadline = 0;
  state.standingBid = null;
  state.bidSeat = null;
  state.bidsInRound = 0;
  return state;
}

function requireSeatInMatch(state: GameState, seat: number): Result<number> {
  if (!Number.isInteger(seat) || seat < 0 || seat >= state.seatCount) {
    return err("INVALID_SEAT", `seat must be an integer 0..${state.seatCount - 1}`);
  }
  return ok(seat);
}

export function startRound(state: GameState, nowSec: number): Result<GameState> {
  if (state.phase === "finished") return err("MATCH_FINISHED", "match is finished");
  if (state.phase === "in_round") {
    return err("ROUND_ALREADY_STARTED", "round already in progress");
  }
  const now = validateNow(nowSec);
  if (!now.ok) return now;
  const next = cloneGameState(state);
  if (!next.active[next.starterSeat]) {
    next.starterSeat = nextActiveSeat(next, next.starterSeat);
  }
  next.round += 1;
  next.phase = "in_round";
  next.turnSeat = next.starterSeat;
  next.turnDeadline = now.value + next.config.turnSeconds;
  next.standingBid = null;
  next.bidSeat = null;
  next.bidsInRound = 0;
  return ok(next);
}

export function applyBid(
  state: GameState,
  seat: number,
  bid: Bid,
  nowSec: number
): Result<GameState> {
  if (state.phase === "finished") return err("MATCH_FINISHED", "match is finished");
  if (state.phase !== "in_round") {
    return err("ROUND_NOT_STARTED", "round has not started");
  }
  const now = validateNow(nowSec);
  if (!now.ok) return now;
  const seatResult = requireSeatInMatch(state, seat);
  if (!seatResult.ok) return seatResult;
  if (!state.active[seat]) return err("SEAT_INACTIVE", "seat is not active");
  if (seat !== state.turnSeat) return err("NOT_YOUR_TURN", "not this seat's turn");
  if (now.value >= state.turnDeadline) {
    return err("TURN_EXPIRED", "turn deadline has passed; call timeout");
  }
  const bidResult = validateBid(bid, totalDiceInPlay(state), state.standingBid);
  if (!bidResult.ok) return bidResult;
  const next = cloneGameState(state);
  next.standingBid = bidResult.value;
  next.bidSeat = seat;
  next.bidsInRound += 1;
  next.timeoutStreaks[seat] = 0;
  next.turnSeat = nextActiveSeat(next, seat);
  next.turnDeadline = now.value + next.config.turnSeconds;
  return ok(next);
}

/** Validate revealed hands: outer length 6, active seats have diceCount dice, inactive have []. */
export function validateRevealedHands(
  state: GameState,
  revealedHands: RevealedHands
): Result<RevealedHands> {
  if (!Array.isArray(revealedHands) || revealedHands.length !== MAX_PLAYERS) {
    return err("INVALID_REVEAL", `revealedHands must have ${MAX_PLAYERS} entries`);
  }
  for (let seat = 0; seat < MAX_PLAYERS; seat++) {
    const hand = revealedHands[seat];
    if (!Array.isArray(hand)) {
      return err("INVALID_REVEAL", `hand ${seat} must be an array`);
    }
    if (state.active[seat]) {
      if (hand.length !== state.diceCount[seat]) {
        return err(
          "INVALID_REVEAL",
          `active seat ${seat} must reveal ${state.diceCount[seat]} dice, got ${hand.length}`
        );
      }
    } else if (hand.length !== 0) {
      return err("INVALID_REVEAL", `inactive seat ${seat} must reveal no dice`);
    }
    for (const die of hand) {
      if (!Number.isInteger(die) || die < MIN_FACE || die > MAX_FACE) {
        return err("INVALID_REVEAL", `die must be an integer ${MIN_FACE}..${MAX_FACE}`);
      }
    }
  }
  return ok(revealedHands.map((hand) => [...hand]));
}

export function applyChallenge(
  state: GameState,
  challengerSeat: number,
  revealedHands: RevealedHands,
  nowSec: number
): Result<{ state: GameState; resolution: ChallengeResolution }> {
  if (state.phase === "finished") return err("MATCH_FINISHED", "match is finished");
  if (state.phase !== "in_round") {
    return err("ROUND_NOT_STARTED", "round has not started");
  }
  const now = validateNow(nowSec);
  if (!now.ok) return now;
  const seatResult = requireSeatInMatch(state, challengerSeat);
  if (!seatResult.ok) return seatResult;
  if (!state.active[challengerSeat]) return err("SEAT_INACTIVE", "seat is not active");
  if (challengerSeat !== state.turnSeat) {
    return err("NOT_YOUR_TURN", "not this seat's turn");
  }
  if (now.value >= state.turnDeadline) {
    return err("TURN_EXPIRED", "turn deadline has passed; call timeout");
  }
  const standingBid = state.standingBid;
  if (standingBid === null || state.bidSeat === null) {
    return err("CHALLENGE_NOT_ALLOWED", "no standing bid to challenge");
  }
  if (challengerSeat === state.bidSeat) {
    return err("CANNOT_CHALLENGE_OWN_BID", "cannot challenge your own bid");
  }
  const revealResult = validateRevealedHands(state, revealedHands);
  if (!revealResult.ok) return revealResult;
  const hands = revealResult.value;

  let actualCount = 0;
  for (const seat of activeSeats(state)) {
    for (const die of hands[seat]!) {
      if (die === standingBid.face) actualCount += 1;
    }
  }
  const bidderWins = actualCount >= standingBid.quantity;
  const challengeWinnerSeat = bidderWins ? state.bidSeat : challengerSeat;
  const loserSeat = bidderWins ? challengerSeat : state.bidSeat;

  const next = cloneGameState(state);
  next.timeoutStreaks[challengerSeat] = 0;
  next.diceCount[loserSeat] = Math.max(0, next.diceCount[loserSeat]! - 1);
  const eliminated = next.diceCount[loserSeat] === 0;
  if (eliminated) {
    next.active[loserSeat] = false;
    next.timeoutStreaks[loserSeat] = 0;
    next.eliminationOrder.push(loserSeat);
  }

  const remaining = activeSeats(next);
  let matchFinished = false;
  let matchWinnerSeat: number | null = null;
  let nextStarterSeat: number | null = null;
  let nextRound: number | null = null;

  if (remaining.length <= 1) {
    matchFinished = true;
    matchWinnerSeat = remaining[0] ?? challengeWinnerSeat;
    finalizeMatch(next, matchWinnerSeat);
  } else {
    nextStarterSeat = next.active[loserSeat]
      ? loserSeat
      : nextActiveSeat(next, loserSeat);
    nextRound = next.round + 1;
    enterAwaitingRoll(next, nextStarterSeat);
  }

  const resolution: ChallengeResolution = {
    standingBid: { ...standingBid },
    actualCount,
    bidderWins,
    challengeWinnerSeat,
    loserSeat,
    loserDiceRemaining: next.diceCount[loserSeat]!,
    eliminated,
    matchFinished,
    matchWinnerSeat,
    nextStarterSeat,
    nextRound,
  };
  return ok({ state: next, resolution });
}

export function applyTimeout(
  state: GameState,
  nowSec: number
): Result<{ state: GameState; event: TimeoutEvent }> {
  if (state.phase === "finished") return err("MATCH_FINISHED", "match is finished");
  if (state.phase !== "in_round") return err("NOT_IN_ROUND", "round is not in progress");
  const now = validateNow(nowSec);
  if (!now.ok) return now;
  if (now.value < state.turnDeadline) {
    return err("TIMEOUT_NOT_DUE", "turn deadline has not passed");
  }

  const next = cloneGameState(state);
  const stalledSeat = next.turnSeat;
  const timeoutStreak = next.timeoutStreaks[stalledSeat]! + 1;
  const forfeited = timeoutStreak >= MAX_CONSECUTIVE_TIMEOUTS;

  if (forfeited) {
    next.diceCount[stalledSeat] = 0;
  } else {
    next.diceCount[stalledSeat] = Math.max(0, next.diceCount[stalledSeat]! - 1);
  }
  const diceRemaining = next.diceCount[stalledSeat]!;
  const eliminated = forfeited || diceRemaining === 0;
  if (eliminated) {
    next.active[stalledSeat] = false;
    next.timeoutStreaks[stalledSeat] = 0;
    next.eliminationOrder.push(stalledSeat);
  } else {
    next.timeoutStreaks[stalledSeat] = timeoutStreak;
  }

  const remaining = activeSeats(next);
  let matchFinished = false;
  let matchWinnerSeat: number | null = null;
  let nextStarterSeat: number | null = null;
  let nextRound: number | null = null;

  if (remaining.length <= 1) {
    matchFinished = true;
    matchWinnerSeat = remaining[0] ?? stalledSeat;
    finalizeMatch(next, matchWinnerSeat);
  } else {
    nextStarterSeat = next.active[stalledSeat]
      ? stalledSeat
      : nextActiveSeat(next, stalledSeat);
    nextRound = next.round + 1;
    enterAwaitingRoll(next, nextStarterSeat);
  }

  const event: TimeoutEvent = {
    stalledSeat,
    timeoutStreak,
    forfeited,
    diceRemaining,
    eliminated,
    matchFinished,
    matchWinnerSeat,
    nextStarterSeat,
    nextRound,
  };
  return ok({ state: next, event });
}

export function applyLeave(
  state: GameState,
  seat: number
): Result<{ state: GameState; event: LeaveEvent }> {
  if (state.phase === "finished") return err("MATCH_FINISHED", "match is finished");
  const seatResult = requireSeatInMatch(state, seat);
  if (!seatResult.ok) return seatResult;
  if (!state.active[seat]) return err("SEAT_INACTIVE", "seat is not active");

  const next = cloneGameState(state);
  next.active[seat] = false;
  next.diceCount[seat] = 0;
  next.timeoutStreaks[seat] = 0;
  next.eliminationOrder.push(seat);

  const remaining = activeSeats(next);
  let matchFinished = false;
  let matchWinnerSeat: number | null = null;
  let nextStarterSeat: number | null = null;
  let nextRound: number | null = null;

  if (remaining.length <= 1) {
    matchFinished = true;
    matchWinnerSeat = remaining[0] ?? null;
    if (matchWinnerSeat !== null) finalizeMatch(next, matchWinnerSeat);
  } else {
    nextStarterSeat = nextActiveSeat(next, seat);
    nextRound = next.round + 1;
    enterAwaitingRoll(next, nextStarterSeat);
  }

  const event: LeaveEvent = {
    leftSeat: seat,
    matchFinished,
    matchWinnerSeat,
    nextStarterSeat,
    nextRound,
  };
  return ok({ state: next, event });
}

function applyBps(amount: bigint, bps: bigint): bigint {
  return (amount * bps) / BigInt(BPS_DENOMINATOR);
}

export function computePayout(state: GameState, potLamports: number): Result<PayoutResult> {
  if (state.phase !== "finished" || state.winnerSeat === null) {
    return err("MATCH_NOT_FINISHED", "match is not finished");
  }
  if (!Number.isSafeInteger(potLamports) || potLamports < 0) {
    return err("INVALID_PAYOUT", "potLamports must be a non-negative safe integer");
  }
  const pot = BigInt(potLamports);
  const fee = applyBps(pot, BigInt(state.config.feeBps));
  const net = pot - fee;
  const payouts = emptySeats(0);

  if (state.config.payoutMode === "winner_takes_all") {
    payouts[state.winnerSeat] = Number(net);
  } else {
    const ranking = state.finalRanking;
    if (ranking.length < 3) {
      return err("INVALID_PAYOUT", "split payout requires at least 3 ranked seats");
    }
    const first = applyBps(net, 6000n);
    const second = applyBps(net, 3000n);
    const third = net - first - second;
    payouts[ranking[0]!] = Number(first);
    payouts[ranking[1]!] = Number(second);
    payouts[ranking[2]!] = Number(third);
  }

  return ok({
    totalLamports: Number(pot),
    feeLamports: Number(fee),
    netLamports: Number(net),
    payoutsLamports: payouts,
  });
}

export function isValidSeatNumber(seat: number): boolean {
  try {
    assertSeat(seat);
    return true;
  } catch {
    return false;
  }
}
