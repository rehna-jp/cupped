import {
  applyBid,
  applyChallenge,
  applyLeave,
  applyTimeout,
  computePayout,
  startRound,
  type Bid,
  type ChallengeResolution,
  type GameState,
  type LeaveEvent,
  type PayoutResult,
  type Result,
  type TimeoutEvent,
} from "../src/index.ts";

export type VectorOp =
  | { op: "startRound"; now: number }
  | { op: "applyBid"; seat: number; bid: Bid; now: number }
  | { op: "applyChallenge"; seat: number; revealedHands: number[][]; now: number }
  | { op: "applyTimeout"; now: number }
  | { op: "applyLeave"; seat: number }
  | { op: "computePayout"; potLamports: number };

export type VectorOpOutput = {
  state: GameState;
  resolution?: ChallengeResolution;
  event?: TimeoutEvent | LeaveEvent;
  result?: PayoutResult;
};

export function executeVectorOp(
  state: GameState,
  op: VectorOp
): Result<VectorOpOutput> {
  switch (op.op) {
    case "startRound": {
      const res = startRound(state, op.now);
      if (!res.ok) return res;
      return { ok: true, value: { state: res.value } };
    }
    case "applyBid": {
      const res = applyBid(state, op.seat, op.bid, op.now);
      if (!res.ok) return res;
      return { ok: true, value: { state: res.value } };
    }
    case "applyChallenge": {
      const res = applyChallenge(state, op.seat, op.revealedHands, op.now);
      if (!res.ok) return res;
      return {
        ok: true,
        value: { state: res.value.state, resolution: res.value.resolution },
      };
    }
    case "applyTimeout": {
      const res = applyTimeout(state, op.now);
      if (!res.ok) return res;
      return { ok: true, value: { state: res.value.state, event: res.value.event } };
    }
    case "applyLeave": {
      const res = applyLeave(state, op.seat);
      if (!res.ok) return res;
      return { ok: true, value: { state: res.value.state, event: res.value.event } };
    }
    case "computePayout": {
      const res = computePayout(state, op.potLamports);
      if (!res.ok) return res;
      return { ok: true, value: { state, result: res.value } };
    }
  }
}
