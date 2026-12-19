export type Phase = "awaiting_roll" | "in_round" | "finished";

export type PayoutMode = "winner_takes_all" | "split_60_30_10";

export interface Bid {
  quantity: number;
  face: number;
}

export interface GameConfig {
  startingDice: number;
  turnSeconds: number;
  feeBps: number;
  payoutMode: PayoutMode;
  wildsEnabled: boolean;
}

export interface GameSetup {
  playerCount: number;
  startingDice?: number;
  turnSeconds?: number;
  feeBps?: number;
  payoutMode?: PayoutMode;
  wildsEnabled?: boolean;
}

/** Fixed-length seat arrays of six (mirrors the on-chain layout). */
export interface GameState {
  config: GameConfig;
  seatCount: number;
  active: boolean[];
  diceCount: number[];
  timeoutStreaks: number[];
  round: number;
  starterSeat: number;
  turnSeat: number;
  /** Unix seconds; 0 when awaiting a roll or finished. */
  turnDeadline: number;
  phase: Phase;
  standingBid: Bid | null;
  bidSeat: number | null;
  bidsInRound: number;
  /** Seats in the order they were eliminated (first eliminated first). */
  eliminationOrder: number[];
  winnerSeat: number | null;
  finalRanking: number[];
}

/** Revealed dice per seat; outer length 6; inactive seats use [] and active seats length = diceCount[seat]. */
export type RevealedHands = number[][];

export interface ChallengeResolution {
  standingBid: Bid;
  actualCount: number;
  bidderWins: boolean;
  challengeWinnerSeat: number;
  loserSeat: number;
  loserDiceRemaining: number;
  eliminated: boolean;
  matchFinished: boolean;
  matchWinnerSeat: number | null;
  nextStarterSeat: number | null;
  /** Next round number if the match continues (startRound will use it). */
  nextRound: number | null;
}

export interface TimeoutEvent {
  stalledSeat: number;
  timeoutStreak: number;
  forfeited: boolean;
  diceRemaining: number;
  eliminated: boolean;
  matchFinished: boolean;
  matchWinnerSeat: number | null;
  nextStarterSeat: number | null;
  nextRound: number | null;
}

export interface LeaveEvent {
  leftSeat: number;
  matchFinished: boolean;
  matchWinnerSeat: number | null;
  nextStarterSeat: number | null;
  nextRound: number | null;
}

export interface PayoutResult {
  totalLamports: number;
  feeLamports: number;
  netLamports: number;
  payoutsLamports: number[];
}
