import assert from "node:assert/strict";
import test from "node:test";
import {
  activeSeats,
  applyBid,
  applyChallenge,
  applyLeave,
  applyTimeout,
  cloneGameState,
  computePayout,
  createGameState,
  nextActiveSeat,
  startRound,
  totalDiceInPlay,
  type GameSetup,
  type GameState,
} from "../src/index.ts";
import { fixedHands, must, mustErr } from "./helpers.ts";

function make(setup: GameSetup): GameState {
  return must(createGameState(setup));
}

function start(state: GameState, t: number): GameState {
  return must(startRound(state, t));
}

function bid(state: GameState, seat: number, quantity: number, face: number, t: number): GameState {
  return must(applyBid(state, seat, { quantity, face }, t));
}

test("createGameState validates configuration and initializes fixed seat arrays", () => {
  mustErr(createGameState({ playerCount: 1 }), "INVALID_CONFIG");
  mustErr(createGameState({ playerCount: 7 }), "INVALID_CONFIG");
  mustErr(createGameState({ playerCount: 2.5 }), "INVALID_CONFIG");
  mustErr(createGameState({ playerCount: 2, startingDice: 0 }), "INVALID_CONFIG");
  mustErr(createGameState({ playerCount: 2, startingDice: 6 }), "INVALID_CONFIG");
  mustErr(createGameState({ playerCount: 2, turnSeconds: 0 }), "INVALID_CONFIG");
  mustErr(createGameState({ playerCount: 2, feeBps: -1 }), "INVALID_CONFIG");
  mustErr(createGameState({ playerCount: 2, feeBps: 10001 }), "INVALID_CONFIG");
  mustErr(createGameState({ playerCount: 2, payoutMode: "split_60_30_10" }), "INVALID_CONFIG");
  mustErr(createGameState({ playerCount: 4, payoutMode: "split_60_30_10", wildsEnabled: true }), "UNSUPPORTED_WILDS");

  for (const n of [2, 3, 4, 5, 6]) {
    const state = make({ playerCount: n });
    assert.equal(state.seatCount, n);
    assert.equal(state.phase, "awaiting_roll");
    assert.equal(state.round, 0);
    assert.equal(state.active.length, 6);
    assert.equal(state.diceCount.length, 6);
    assert.equal(state.timeoutStreaks.length, 6);
    assert.deepEqual(state.config, {
      startingDice: 5,
      turnSeconds: 20,
      feeBps: 250,
      payoutMode: "winner_takes_all",
      wildsEnabled: false,
    });
    assert.deepEqual(
      state.active,
      Array.from({ length: 6 }, (_, i) => i < n)
    );
    assert.deepEqual(
      state.diceCount,
      Array.from({ length: 6 }, (_, i) => (i < n ? 5 : 0))
    );
    assert.equal(totalDiceInPlay(state), n * 5);
    assert.deepEqual(activeSeats(state), Array.from({ length: n }, (_, i) => i));
    assert.equal(nextActiveSeat(state, n - 1), 0);
  }

  const four = make({ playerCount: 4, payoutMode: "split_60_30_10", startingDice: 3, turnSeconds: 10, feeBps: 100 });
  assert.equal(four.config.payoutMode, "split_60_30_10");
  assert.equal(four.config.startingDice, 3);
  assert.equal(four.config.turnSeconds, 10);
  assert.equal(four.config.feeBps, 100);
  assert.equal(totalDiceInPlay(four), 12);
});

test("startRound begins a round, clears bid state and rejects double start", () => {
  const initial = make({ playerCount: 2, turnSeconds: 20 });
  const started = start(initial, 100);
  assert.equal(started.phase, "in_round");
  assert.equal(started.round, 1);
  assert.equal(started.turnSeat, 0);
  assert.equal(started.turnDeadline, 120);
  assert.equal(started.standingBid, null);
  assert.equal(started.bidsInRound, 0);
  // original untouched
  assert.equal(initial.phase, "awaiting_roll");
  assert.equal(initial.round, 0);
  mustErr(startRound(started, 101), "ROUND_ALREADY_STARTED");
  mustErr(startRound(initial, -1), "INVALID_CONFIG");
  mustErr(applyBid(initial, 0, { quantity: 1, face: 2 }, 100), "ROUND_NOT_STARTED");
});

test("applyBid validates turn, bounds, ordering, deadline and rotates turn", () => {
  let state = make({ playerCount: 2, turnSeconds: 20 });
  state = start(state, 100);

  mustErr(applyBid(state, 1, { quantity: 1, face: 2 }, 101), "NOT_YOUR_TURN");
  mustErr(applyBid(state, 2, { quantity: 1, face: 2 }, 101), "INVALID_SEAT");
  mustErr(applyBid(state, 0, { quantity: 0, face: 2 }, 101), "BID_OUT_OF_BOUNDS");
  mustErr(applyBid(state, 0, { quantity: 11, face: 2 }, 101), "BID_OUT_OF_BOUNDS");
  mustErr(applyBid(state, 0, { quantity: 1, face: 7 }, 101), "BID_OUT_OF_BOUNDS");
  mustErr(applyBid(state, 0, { quantity: 1, face: 2 }, 120), "TURN_EXPIRED");

  const afterFirst = bid(state, 0, 2, 3, 105);
  assert.deepEqual(afterFirst.standingBid, { quantity: 2, face: 3 });
  assert.equal(afterFirst.bidSeat, 0);
  assert.equal(afterFirst.bidsInRound, 1);
  assert.equal(afterFirst.turnSeat, 1);
  assert.equal(afterFirst.turnDeadline, 125);
  assert.equal(state.standingBid, null); // immutable input

  mustErr(applyBid(afterFirst, 0, { quantity: 3, face: 1 }, 106), "NOT_YOUR_TURN");
  mustErr(applyBid(afterFirst, 1, { quantity: 2, face: 3 }, 106), "BID_NOT_HIGHER");
  mustErr(applyBid(afterFirst, 1, { quantity: 2, face: 2 }, 106), "BID_NOT_HIGHER");
  mustErr(applyBid(afterFirst, 1, { quantity: 1, face: 6 }, 106), "BID_NOT_HIGHER");
  mustErr(applyBid(afterFirst, 1, { quantity: 3, face: 1 }, 125), "TURN_EXPIRED");

  const afterSecond = bid(afterFirst, 1, 2, 4, 110);
  assert.deepEqual(afterSecond.standingBid, { quantity: 2, face: 4 });
  assert.equal(afterSecond.bidSeat, 1);
  assert.equal(afterSecond.bidsInRound, 2);
  assert.equal(afterSecond.turnSeat, 0);
  assert.equal(afterSecond.turnDeadline, 130);

  const afterThird = bid(afterSecond, 0, 3, 1, 120);
  assert.deepEqual(afterThird.standingBid, { quantity: 3, face: 1 });
  assert.equal(afterThird.turnSeat, 1);
  assert.equal(afterThird.turnDeadline, 140);
});

test("applyBid skips eliminated seats in turn rotation", () => {
  let state = make({ playerCount: 3, startingDice: 1 });
  state = start(state, 0);
  // seat 0 bids, seat 1 challenges and loses -> seat 1 eliminated
  state = bid(state, 0, 1, 2, 1);
  const result = must(
    applyChallenge(state, 1, fixedHands([[2], [3], [4]]), 2)
  );
  assert.equal(result.resolution.loserSeat, 1);
  assert.equal(result.resolution.eliminated, true);
  state = start(result.state, 10);
  assert.equal(state.turnSeat, 2); // loser eliminated -> next active clockwise from 1 is 2
  state = bid(state, 2, 1, 5, 11);
  assert.equal(state.turnSeat, 0); // skips inactive seat 1
  assert.deepEqual(activeSeats(state), [0, 2]);
});

test("challenge: bidder wins when actual count meets bid, challenger loses a die and starts next round", () => {
  let state = make({ playerCount: 2, turnSeconds: 20 });
  state = start(state, 100);
  state = bid(state, 0, 3, 4, 105);
  assert.equal(state.turnSeat, 1);

  mustErr(
    applyChallenge(state, 0, fixedHands([[4, 4, 1, 2, 3], [4, 5, 6, 1, 2]]), 106),
    "NOT_YOUR_TURN"
  );
  mustErr(
    applyChallenge(state, 1, fixedHands([[4, 4, 1, 2, 3], [4, 5, 6]]), 106),
    "INVALID_REVEAL"
  );
  mustErr(
    applyChallenge(state, 1, fixedHands([[4, 4, 1, 2, 3], [4, 5, 6, 1, 7]]), 106),
    "INVALID_REVEAL"
  );
  mustErr(
    applyChallenge(state, 1, fixedHands([[4, 4, 1, 2, 3], [4, 5, 6, 1, 2], [1]]), 106),
    "INVALID_REVEAL"
  );
  mustErr(
    applyChallenge(state, 1, [[4, 4, 1, 2, 3], [4, 5, 6, 1, 2]] as unknown as number[][], 106),
    "INVALID_REVEAL"
  );
  mustErr(
    applyChallenge(state, 1, fixedHands([[4, 4, 1, 2, 3], [4, 5, 6, 1, 2]]), 125),
    "TURN_EXPIRED"
  );

  const result = must(
    applyChallenge(state, 1, fixedHands([[4, 4, 1, 2, 3], [4, 5, 6, 1, 2]]), 110)
  );
  assert.deepEqual(result.resolution, {
    standingBid: { quantity: 3, face: 4 },
    actualCount: 3,
    bidderWins: true,
    challengeWinnerSeat: 0,
    loserSeat: 1,
    loserDiceRemaining: 4,
    eliminated: false,
    matchFinished: false,
    matchWinnerSeat: null,
    nextStarterSeat: 1,
    nextRound: 2,
  });
  const next = result.state;
  assert.equal(next.phase, "awaiting_roll");
  assert.deepEqual(next.diceCount, [5, 4, 0, 0, 0, 0]);
  assert.equal(next.starterSeat, 1);
  assert.equal(next.turnSeat, 1);
  assert.equal(next.round, 1);
  assert.equal(next.standingBid, null);
  assert.equal(next.turnDeadline, 0);
  assert.deepEqual(next.eliminationOrder, []);
  assert.equal(next.winnerSeat, null);
  // original not mutated
  assert.equal(state.diceCount[1], 5);

  const round2 = start(next, 200);
  assert.equal(round2.round, 2);
  assert.equal(round2.turnSeat, 1);
  assert.equal(round2.turnDeadline, 220);
});

test("challenge: actual count below bid makes bidder lose a die; loser still active starts next round", () => {
  let state = make({ playerCount: 2, startingDice: 5 });
  state = start(state, 0);
  state = bid(state, 0, 3, 2, 1);
  const result = must(
    applyChallenge(state, 1, fixedHands([[2, 2, 1, 3, 4], [5, 6, 1, 3, 4]]), 2)
  );
  assert.equal(result.resolution.actualCount, 2);
  assert.equal(result.resolution.bidderWins, false);
  assert.equal(result.resolution.challengeWinnerSeat, 1);
  assert.equal(result.resolution.loserSeat, 0);
  assert.equal(result.resolution.loserDiceRemaining, 4);
  assert.equal(result.resolution.nextStarterSeat, 0);
  assert.equal(result.resolution.nextRound, 2);
  assert.equal(result.state.diceCount[0], 4);
  assert.equal(result.state.diceCount[1], 5);
  assert.equal(result.state.active[0], true);
  assert.equal(result.state.starterSeat, 0);
});

test("challenge elimination and match finish finalizes winner, ranking and blocks further actions", () => {
  let state = make({ playerCount: 2, startingDice: 1, feeBps: 250 });
  state = start(state, 0);
  state = bid(state, 0, 1, 2, 1);
  const result = must(
    applyChallenge(state, 1, fixedHands([[2], [3], [], [], [], []]), 2)
  );
  assert.equal(result.resolution.actualCount, 1);
  assert.equal(result.resolution.bidderWins, true);
  assert.equal(result.resolution.loserSeat, 1);
  assert.equal(result.resolution.loserDiceRemaining, 0);
  assert.equal(result.resolution.eliminated, true);
  assert.equal(result.resolution.matchFinished, true);
  assert.equal(result.resolution.matchWinnerSeat, 0);
  assert.equal(result.resolution.nextStarterSeat, null);
  assert.equal(result.resolution.nextRound, null);
  const finished = result.state;
  assert.equal(finished.phase, "finished");
  assert.equal(finished.winnerSeat, 0);
  assert.deepEqual(finished.active, [true, false, false, false, false, false]);
  assert.deepEqual(finished.diceCount, [1, 0, 0, 0, 0, 0]);
  assert.deepEqual(finished.eliminationOrder, [1]);
  assert.deepEqual(finished.finalRanking, [0, 1]);
  assert.equal(finished.turnDeadline, 0);

  mustErr(startRound(finished, 10), "MATCH_FINISHED");
  mustErr(applyBid(finished, 0, { quantity: 1, face: 1 }, 10), "MATCH_FINISHED");
  mustErr(applyChallenge(finished, 0, fixedHands([[2], [], [], [], [], []]), 10), "MATCH_FINISHED");
  mustErr(applyTimeout(finished, 999), "MATCH_FINISHED");
  mustErr(applyLeave(finished, 0), "MATCH_FINISHED");

  const payout = must(computePayout(finished, 1000));
  assert.deepEqual(payout, {
    totalLamports: 1000,
    feeLamports: 25,
    netLamports: 975,
    payoutsLamports: [975, 0, 0, 0, 0, 0],
  });
});

test("challenge eliminating bidder makes challenger the match winner", () => {
  let state = make({ playerCount: 2, startingDice: 1 });
  state = start(state, 0);
  state = bid(state, 0, 2, 2, 1);
  const result = must(
    applyChallenge(state, 1, fixedHands([[2], [1]]), 2)
  );
  assert.equal(result.resolution.actualCount, 1);
  assert.equal(result.resolution.bidderWins, false);
  assert.equal(result.resolution.loserSeat, 0);
  assert.equal(result.resolution.matchFinished, true);
  assert.equal(result.resolution.matchWinnerSeat, 1);
  assert.equal(result.state.winnerSeat, 1);
  assert.deepEqual(result.state.finalRanking, [1, 0]);
  assert.deepEqual(result.state.eliminationOrder, [0]);
  assert.equal(result.state.active[0], false);
  assert.equal(result.state.diceCount[0], 0);
});

test("challenge rules: no standing bid and cannot challenge own bid", () => {
  let state = make({ playerCount: 2 });
  state = start(state, 0);
  mustErr(
    applyChallenge(state, 0, fixedHands([[1, 1, 1, 1, 1], [2, 2, 2, 2, 2]]), 1),
    "CHALLENGE_NOT_ALLOWED"
  );
  state = bid(state, 0, 1, 1, 1);
  // construct a state where the bidder is somehow on turn to check the guard
  const ownTurn = cloneGameState(state);
  ownTurn.turnSeat = 0;
  mustErr(
    applyChallenge(ownTurn, 0, fixedHands([[1, 1, 1, 1, 1], [2, 2, 2, 2, 2]]), 2),
    "CANNOT_CHALLENGE_OWN_BID"
  );
  mustErr(
    applyChallenge(state, 2, fixedHands([[1, 1, 1, 1, 1], [2, 2, 2, 2, 2]]), 2),
    "INVALID_SEAT"
  );
});

test("three-player elimination order, winners ranking and starter rotation", () => {
  let state = make({ playerCount: 3, startingDice: 1 });
  state = start(state, 0);
  state = bid(state, 0, 3, 3, 1);
  // seat0 has one 3, seat1 has no 3, seat2 has one 3 => actual 2 < 3 => bidder seat0 loses
  let result = must(
    applyChallenge(state, 1, fixedHands([[3], [1], [3], [], [], []]), 2)
  );
  assert.equal(result.resolution.actualCount, 2);
  assert.equal(result.resolution.loserSeat, 0);
  assert.equal(result.resolution.eliminated, true);
  assert.equal(result.resolution.matchFinished, false);
  assert.equal(result.resolution.nextStarterSeat, 1);
  assert.equal(result.resolution.nextRound, 2);
  assert.deepEqual(result.state.eliminationOrder, [0]);
  assert.deepEqual(activeSeats(result.state), [1, 2]);
  assert.equal(result.state.winnerSeat, null);

  state = start(result.state, 10);
  assert.equal(state.round, 2);
  assert.equal(state.turnSeat, 1);
  assert.equal(state.starterSeat, 1);
  state = bid(state, 1, 1, 2, 11);
  assert.equal(state.turnSeat, 2);
  // seat2 challenges: seats [1,2] reveal [] and [2] for seat1, seat2 [1] => actual 1 >= 1, seat2 loses
  result = must(
    applyChallenge(state, 2, fixedHands([[], [2], [1], [], [], []]), 12)
  );
  assert.equal(result.resolution.actualCount, 1);
  assert.equal(result.resolution.bidderWins, true);
  assert.equal(result.resolution.loserSeat, 2);
  assert.equal(result.resolution.eliminated, true);
  assert.equal(result.resolution.matchFinished, true);
  assert.equal(result.resolution.matchWinnerSeat, 1);
  assert.deepEqual(result.state.eliminationOrder, [0, 2]);
  assert.deepEqual(result.state.finalRanking, [1, 2, 0]);
  assert.equal(result.state.winnerSeat, 1);
});

test("timeout: not due before deadline, invalid outside in_round", () => {
  const awaiting = make({ playerCount: 2, turnSeconds: 20 });
  mustErr(applyTimeout(awaiting, 100), "NOT_IN_ROUND");
  const inRound = start(awaiting, 100);
  mustErr(applyTimeout(inRound, 119), "TIMEOUT_NOT_DUE");
  mustErr(applyTimeout(inRound, 100.5), "INVALID_CONFIG");
  const atDeadline = must(applyTimeout(inRound, 120));
  assert.equal(atDeadline.event.stalledSeat, 0);
  assert.equal(atDeadline.event.timeoutStreak, 1);
  assert.equal(atDeadline.event.forfeited, false);
  assert.equal(atDeadline.event.diceRemaining, 4);
  assert.equal(atDeadline.event.eliminated, false);
  assert.equal(atDeadline.event.matchFinished, false);
  assert.equal(atDeadline.event.matchWinnerSeat, null);
  assert.equal(atDeadline.event.nextStarterSeat, 0);
  assert.equal(atDeadline.event.nextRound, 2);
  const next = atDeadline.state;
  assert.equal(next.phase, "awaiting_roll");
  assert.equal(next.diceCount[0], 4);
  assert.equal(next.timeoutStreaks[0], 1);
  assert.equal(next.starterSeat, 0);
  assert.equal(next.standingBid, null);
  assert.equal(next.turnDeadline, 0);
});

test("timeout: second consecutive timeout forfeits and eliminates regardless of dice", () => {
  let state = make({ playerCount: 2, turnSeconds: 20 });
  state = start(state, 0);
  state = must(applyTimeout(state, 20)).state;
  assert.equal(state.diceCount[0], 4);
  assert.equal(state.timeoutStreaks[0], 1);

  state = start(state, 30);
  const second = must(applyTimeout(state, 50));
  assert.deepEqual(second.event, {
    stalledSeat: 0,
    timeoutStreak: 2,
    forfeited: true,
    diceRemaining: 0,
    eliminated: true,
    matchFinished: true,
    matchWinnerSeat: 1,
    nextStarterSeat: null,
    nextRound: null,
  });
  assert.equal(second.state.phase, "finished");
  assert.equal(second.state.winnerSeat, 1);
  assert.equal(second.state.active[0], false);
  assert.equal(second.state.diceCount[0], 0);
  assert.equal(second.state.timeoutStreaks[0], 0);
  assert.deepEqual(second.state.eliminationOrder, [0]);
  assert.deepEqual(second.state.finalRanking, [1, 0]);
});

test("timeout: a successful bid resets the consecutive timeout streak", () => {
  let state = make({ playerCount: 2, turnSeconds: 20 });
  state = start(state, 0);
  state = must(applyTimeout(state, 20)).state;
  assert.equal(state.timeoutStreaks[0], 1);
  state = start(state, 30);
  state = bid(state, 0, 1, 1, 31);
  assert.equal(state.timeoutStreaks[0], 0);
  // seat 0 later times out only once -> loses a die, no forfeit
  // force seat 0's turn by making seat 1 timeout in between is not needed; directly check state
  const after = must(applyTimeout(state, 51));
  assert.equal(after.event.stalledSeat, 1);
  assert.equal(after.event.timeoutStreak, 1);
  assert.equal(after.event.eliminated, false);
  assert.equal(after.state.diceCount[1], 4);
  assert.equal(after.event.nextStarterSeat, 1);
});

test("timeout: losing last die eliminates player and remaining player wins", () => {
  let state = make({ playerCount: 2, startingDice: 1, turnSeconds: 10 });
  state = start(state, 0);
  const result = must(applyTimeout(state, 10));
  assert.deepEqual(result.event, {
    stalledSeat: 0,
    timeoutStreak: 1,
    forfeited: false,
    diceRemaining: 0,
    eliminated: true,
    matchFinished: true,
    matchWinnerSeat: 1,
    nextStarterSeat: null,
    nextRound: null,
  });
  assert.deepEqual(result.state.finalRanking, [1, 0]);
});

test("timeout in three-player table continues and next active clockwise starts if eliminated", () => {
  let state = make({ playerCount: 3, startingDice: 1, turnSeconds: 10 });
  state = start(state, 0);
  const result = must(applyTimeout(state, 10));
  assert.equal(result.event.eliminated, true);
  assert.equal(result.event.matchFinished, false);
  assert.equal(result.event.nextStarterSeat, 1);
  assert.equal(result.event.nextRound, 2);
  assert.equal(result.state.phase, "awaiting_roll");
  assert.deepEqual(result.state.eliminationOrder, [0]);
  const next = start(result.state, 20);
  assert.equal(next.turnSeat, 1);
});

test("leave: eliminates seat, rotates next starter and continues or finishes", () => {
  let state = make({ playerCount: 3, startingDice: 2 });
  state = start(state, 0);
  state = bid(state, 0, 1, 3, 1);
  const left = must(applyLeave(state, 1));
  assert.deepEqual(left.event, {
    leftSeat: 1,
    matchFinished: false,
    matchWinnerSeat: null,
    nextStarterSeat: 2,
    nextRound: 2,
  });
  assert.equal(left.state.phase, "awaiting_roll");
  assert.equal(left.state.active[1], false);
  assert.equal(left.state.diceCount[1], 0);
  assert.deepEqual(left.state.eliminationOrder, [1]);
  assert.equal(left.state.starterSeat, 2);
  assert.equal(left.state.turnSeat, 2);
  assert.equal(left.state.standingBid, null);

  mustErr(applyLeave(left.state, 1), "SEAT_INACTIVE");
  mustErr(applyLeave(left.state, 3), "INVALID_SEAT");
  mustErr(applyLeave(left.state, -1), "INVALID_SEAT");

  const two = make({ playerCount: 2 });
  const finish = must(applyLeave(two, 1));
  assert.deepEqual(finish.event, {
    leftSeat: 1,
    matchFinished: true,
    matchWinnerSeat: 0,
    nextStarterSeat: null,
    nextRound: null,
  });
  assert.equal(finish.state.phase, "finished");
  assert.deepEqual(finish.state.finalRanking, [0, 1]);
  assert.equal(finish.state.winnerSeat, 0);
  // leaver forfeits stake share: payout only goes to winner
  const payout = must(computePayout(finish.state, 2000));
  assert.deepEqual(payout.payoutsLamports, [1950, 0, 0, 0, 0, 0]);
});

test("payout: winner takes all fee rounding and validation", () => {
  let state = make({ playerCount: 2, startingDice: 1, feeBps: 250 });
  mustErr(computePayout(state, 1000), "MATCH_NOT_FINISHED");
  const finish = must(applyLeave(state, 1)).state;

  const odd = must(computePayout(finish, 1001));
  assert.equal(odd.feeLamports, 25); // floor(1001 * 250 / 10000) = 25
  assert.equal(odd.netLamports, 976);
  assert.equal(odd.payoutsLamports[0], 976);
  assert.equal(odd.feeLamports + odd.netLamports, 1001);
  assert.equal(odd.payoutsLamports.reduce((a, b) => a + b, 0), odd.netLamports);

  const zeroFee = make({ playerCount: 2, startingDice: 1, feeBps: 0 });
  const zeroFinished = must(applyLeave(zeroFee, 0)).state;
  const full = must(computePayout(zeroFinished, 12345));
  assert.equal(full.feeLamports, 0);
  assert.deepEqual(full.payoutsLamports, [0, 12345, 0, 0, 0, 0]);

  mustErr(computePayout(finish, -1), "INVALID_PAYOUT");
  mustErr(computePayout(finish, 1.5), "INVALID_PAYOUT");
  mustErr(computePayout(finish, Number.MAX_SAFE_INTEGER + 1), "INVALID_PAYOUT");
  state = finish;
  assert.equal(state.phase, "finished");
});

test("payout: 60/30/10 split for 4+ players pays exact remainder to third", () => {
  // 4 players, starting dice 1; eliminate seats 0 then 3 then 2 -> winner 1
  let state = make({ playerCount: 4, startingDice: 1, payoutMode: "split_60_30_10", feeBps: 1000 });
  state = must(applyLeave(state, 0)).state; // round 0 awaiting: elim [0], starter 1
  assert.equal(state.phase, "awaiting_roll");
  // cannot leave while awaiting? applyLeave allowed in awaiting_roll; continue leaving
  state = must(applyLeave(state, 3)).state; // elim [0,3], starter 1
  state = must(applyLeave(state, 2)).state; // elim [0,3,2], winner 1
  assert.equal(state.phase, "finished");
  assert.deepEqual(state.finalRanking, [1, 2, 3, 0]);
  assert.equal(state.winnerSeat, 1);

  const payout = must(computePayout(state, 1000));
  assert.equal(payout.feeLamports, 100);
  assert.equal(payout.netLamports, 900);
  // ranking [1,2,3,0] -> 540, 270, remainder 90
  assert.deepEqual(payout.payoutsLamports, [0, 540, 270, 90, 0, 0]);
  assert.equal(payout.payoutsLamports.reduce((a, b) => a + b, 0), payout.netLamports);
  assert.equal(payout.feeLamports + payout.netLamports, 1000);

  const odd = must(computePayout(state, 1033));
  // fee floor(1033*1000/10000)=103, net 930; 60%=558, 30%=279, remainder 93
  assert.equal(odd.feeLamports, 103);
  assert.equal(odd.netLamports, 930);
  assert.equal(odd.payoutsLamports[1], 558);
  assert.equal(odd.payoutsLamports[2], 279);
  assert.equal(odd.payoutsLamports[3], 93);
  assert.equal(odd.payoutsLamports.reduce((a, b) => a + b, 0), 930);

  // indivisible net: pot 1001, fee 100 -> net 901: first 540 (floor 540.6), second 270, third 91
  const indivisible = must(computePayout(state, 1001));
  assert.equal(indivisible.feeLamports, 100);
  assert.equal(indivisible.netLamports, 901);
  assert.equal(indivisible.payoutsLamports[1], 540);
  assert.equal(indivisible.payoutsLamports[2], 270);
  assert.equal(indivisible.payoutsLamports[3], 91);
  assert.equal(indivisible.payoutsLamports.reduce((a, b) => a + b, 0), 901);
});

test("six-player table works end to end through timeouts and leaves", () => {
  let state = make({ playerCount: 6, startingDice: 1, turnSeconds: 5, payoutMode: "split_60_30_10" });
  // leave 0..3, finish with 4 and 5
  for (let seat = 0; seat < 4; seat++) {
    const res = must(applyLeave(state, seat));
    assert.equal(res.event.matchFinished, false);
    state = res.state;
  }
  assert.deepEqual(activeSeats(state), [4, 5]);
  state = start(state, 0);
  const timedOut = must(applyTimeout(state, 5));
  // seat 4 is starter and times out, loses last die -> eliminated, seat 5 wins
  assert.equal(timedOut.event.matchFinished, true);
  assert.equal(timedOut.event.matchWinnerSeat, 5);
  assert.deepEqual(timedOut.state.finalRanking, [5, 4, 3, 2, 1, 0]);
  const payout = must(computePayout(timedOut.state, 6000));
  assert.equal(payout.feeLamports, 150);
  assert.equal(payout.netLamports, 5850);
  // 60% 3510, 30% 1755, remainder 585
  assert.equal(payout.payoutsLamports[5], 3510);
  assert.equal(payout.payoutsLamports[4], 1755);
  assert.equal(payout.payoutsLamports[3], 585);
  assert.equal(payout.payoutsLamports.reduce((a, b) => a + b, 0), 5850);
});
