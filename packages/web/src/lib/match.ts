// Pure presentation helpers over public Match state. No private Hand data ever flows here.
import { validateBid } from "@cupped/rules";
import { STATUS, totalDiceInPlay, type PublicMatch } from "@cupped/sdk";

export type Role = "host" | "guest" | "none";

// Set once from /api/bot/info so labels can say "Cupped Bot" instead of "Host" at bot tables.
let knownBotAddress: string | null = null;

export function setKnownBotAddress(address: string | null): void {
  knownBotAddress = address && address.length > 0 ? address : null;
}

export function isBotSeat(match: PublicMatch | null | undefined, seat: number): boolean {
  return (
    Boolean(match) &&
    seat === 0 &&
    knownBotAddress !== null &&
    match!.players[0] === knownBotAddress
  );
}

export function liveMatchOf(
  baseMatch: PublicMatch | null | undefined,
  teeMatch: PublicMatch | null | undefined,
): PublicMatch | null {
  return teeMatch ?? baseMatch ?? null;
}

/** Seat of `address` in the live match, limited to seated players. */
export function mySeatOf(match: PublicMatch | null, address: string | null | undefined): number | null {
  if (!match || !address) return null;
  const n = Math.min(match.players.length, Math.max(1, match.playerCount || 1));
  for (let i = 0; i < n; i++) {
    if (match.players[i] === address) return i;
  }
  return null;
}

export function roleOf(match: PublicMatch | null, address: string | null | undefined): Role {
  if (!match || !address) return "none";
  if (match.host === address) return "host";
  return mySeatOf(match, address) !== null ? "guest" : "none";
}

export function playerLabel(
  match: PublicMatch | null,
  seat: number,
  mySeat: number | null,
): string {
  if (seat === 0) {
    if (mySeat === 0) return "You";
    return isBotSeat(match, seat) ? "Bot" : "Host";
  }
  const name = `Seat ${seat + 1}`;
  if (mySeat === seat) return "You";
  return name;
}

/** Human name for a seat without the "You" alias (used in third-person sentences). */
export function seatName(match: PublicMatch | null, seat: number, mySeat: number | null): string {
  if (mySeat === seat) return "You";
  if (seat === 0) return isBotSeat(match, seat) ? "the bot" : "the host";
  return `Seat ${seat + 1}`;
}

export function seatDisplayName(match: PublicMatch | null, seat: number, mySeat: number | null): string {
  if (mySeat === seat) return "You";
  if (seat === 0) return isBotSeat(match, seat) ? "Cupped Bot" : "Host";
  return `Guest · Seat ${seat + 1}`;
}

export function seatOwner(match: PublicMatch | null, seat: number): string | null {
  if (!match) return null;
  const owner = match.players[seat];
  return owner && owner !== "11111111111111111111111111111111" ? owner : null;
}

export function totalDice(match: PublicMatch | null): number {
  return match ? totalDiceInPlay(match) : 0;
}

export function bidIsValid(
  match: PublicMatch,
  quantity: number,
  face: number,
): { ok: boolean; message: string | null } {
  const total = totalDiceInPlay(match);
  const standing =
    match.standingBidQty > 0 ? { quantity: match.standingBidQty, face: match.standingBidFace } : null;
  const result = validateBid({ quantity, face }, total, standing);
  if (result.ok) return { ok: true, message: null };
  if (result.error.code === "BID_OUT_OF_BOUNDS") {
    return { ok: false, message: `Quantity must be between 1 and ${total} dice.` };
  }
  if (result.error.code === "BID_NOT_HIGHER") {
    return {
      ok: false,
      message: standing
        ? `Raise ${standing.quantity} × ${standing.face}: add dice, or match the count with a higher face.`
        : "That bid is not valid.",
    };
  }
  return { ok: false, message: result.error.message };
}

/** Cheapest legal bid above `standing` (or 1 × 1 when the round is open). */
export function cheapestRaise(
  standing: { quantity: number; face: number } | null,
  total: number,
): { quantity: number; face: number } {
  const maxTotal = Math.max(1, total);
  if (!standing || standing.quantity <= 0) return { quantity: 1, face: 1 };
  if (standing.face < 6) {
    return { quantity: Math.min(standing.quantity, maxTotal), face: standing.face + 1 };
  }
  return { quantity: Math.min(standing.quantity + 1, maxTotal), face: 1 };
}

export interface PayoutBreakdown {
  pot: bigint;
  fee: bigint;
  net: bigint;
  payouts: bigint[];
}

/** Winner-takes-all breakdown for 2-player tables (matches the on-chain settlement). */
export function payoutForMatch(match: PublicMatch): PayoutBreakdown {
  const pot = BigInt(match.stake) * BigInt(match.playerCount);
  const fee = (pot * BigInt(match.feeBps)) / 10_000n;
  const net = pot - fee;
  const payouts: bigint[] = [0n, 0n, 0n, 0n, 0n, 0n];
  if (match.winnerSeat >= 0 && match.winnerSeat < 6) payouts[match.winnerSeat] = net;
  return { pot, fee, net, payouts };
}

/** Leading (non-padding) dice values from a public revealed row. */
export function revealedRow(match: PublicMatch, seat: number): number[] {
  const row = match.revealedDice[seat] ?? [];
  const out: number[] = [];
  for (const d of row) {
    if (d >= 1 && d <= 6) out.push(d);
    else break;
  }
  return out;
}

/** Recover the bidder seat from the public reveal fields on a 2-player table. */
export function lastBidderSeat(match: PublicMatch): number {
  if (match.playerCount !== 2) return match.lastBidderWins ? 1 : 0;
  if (match.lastBidderWins) return match.lastLoserSeat === 0 ? 1 : 0;
  return match.lastLoserSeat;
}

export function lastChallengerSeat(match: PublicMatch): number {
  const bidder = lastBidderSeat(match);
  return bidder === 0 ? 1 : 0;
}

export interface ShowdownInfo {
  round: number;
  bidQty: number;
  bidFace: number;
  actualCount: number;
  bidderSeat: number;
  challengerSeat: number;
  bidderWins: boolean;
  loserSeat: number;
  loserDiceRemaining: number;
  loserEliminated: boolean;
  revealedDice: number[][];
  revealedCounts: number[];
  playerCount: number;
}

/** Public showdown data from the last resolved challenge (written on-chain only at reveal time). */
export function showdownFromMatch(match: PublicMatch): ShowdownInfo {
  const n = match.playerCount;
  const revealedDice: number[][] = [];
  for (let seat = 0; seat < n; seat++) revealedDice.push(revealedRow(match, seat));
  return {
    round: match.lastRevealRound,
    bidQty: match.lastBidQty,
    bidFace: match.lastBidFace,
    actualCount: match.lastActualCount,
    bidderSeat: lastBidderSeat(match),
    challengerSeat: lastChallengerSeat(match),
    bidderWins: match.lastBidderWins,
    loserSeat: match.lastLoserSeat,
    loserDiceRemaining: match.diceCount[match.lastLoserSeat] ?? 0,
    loserEliminated: !match.active[match.lastLoserSeat],
    revealedDice,
    revealedCounts: match.revealedCounts,
    playerCount: n,
  };
}

export function isLiveStatus(status: number): boolean {
  return status === STATUS.DELEGATED || status === STATUS.AWAITING_ROLL || status === STATUS.REVEALING;
}

export function statusTone(status: number, settled: boolean): "open" | "live" | "wait" | "done" | "muted" {
  if (status === STATUS.OPEN) return "open";
  if (status === STATUS.FUNDED) return "wait";
  if (status === STATUS.IN_ROUND) return "live";
  if (status === STATUS.FINISHED) return settled ? "done" : "live";
  if (status === STATUS.SETTLED) return "done";
  if (status === STATUS.AWAITING_ROLL || status === STATUS.DELEGATED || status === STATUS.REVEALING) return "wait";
  return "muted";
}

export function statusText(match: PublicMatch | null, settled: boolean): string {
  if (!match) return "Loading";
  switch (match.status) {
    case STATUS.OPEN:
      return "Open · waiting for a challenger";
    case STATUS.FUNDED:
      return "Both seated · setting the table";
    case STATUS.DELEGATED:
    case STATUS.AWAITING_ROLL:
      return match.vrfPending ? "Rolling under the cup" : "Setting the dice";
    case STATUS.IN_ROUND:
      return `Round ${match.round} live`;
    case STATUS.REVEALING:
      return "Revealing";
    case STATUS.FINISHED:
    case STATUS.SETTLED:
      return settled ? "Settled on Solana" : "Match complete · settling";
    case STATUS.CANCELLED:
      return "Cancelled";
    default:
      return match.statusLabel;
  }
}
