// Normalized, JSON-safe views of public on-chain accounts. No Hand data is represented here.
import { PublicKey } from "@solana/web3.js";
import { START_DICE_MAX, STATUS_LABEL } from "./constants.js";

const num = (v: any): number => (typeof v === "bigint" ? Number(v) : typeof v === "number" ? v : Number(v?.toString?.() ?? v));
const key = (v: any): string => (typeof v === "string" ? v : v?.toBase58?.() ?? String(v));
const hex = (bytes: ArrayLike<number> | Buffer): string =>
  Buffer.from(Array.from(bytes as ArrayLike<number>)).toString("hex");

export interface RawConfig {
  admin: PublicKey;
  treasury: PublicKey;
  feeBps: number;
  turnSeconds: bigint | number;
  minStake: bigint | number;
  maxStake: bigint | number;
  maxPlayersCap: number;
  startingDice: number;
  emergencyTimeoutSeconds: bigint | number;
  nextMatchId: bigint | number;
  bump: number;
}

export interface PublicConfig {
  admin: string;
  treasury: string;
  feeBps: number;
  turnSeconds: number;
  minStake: string;
  maxStake: string;
  maxPlayersCap: number;
  startingDice: number;
  emergencyTimeoutSeconds: number;
  nextMatchId: string;
  bump: number;
}

export function normalizeConfig(raw: RawConfig): PublicConfig {
  return {
    admin: key(raw.admin),
    treasury: key(raw.treasury),
    feeBps: num(raw.feeBps),
    turnSeconds: num(raw.turnSeconds),
    minStake: String(raw.minStake),
    maxStake: String(raw.maxStake),
    maxPlayersCap: num(raw.maxPlayersCap),
    startingDice: num(raw.startingDice),
    emergencyTimeoutSeconds: num(raw.emergencyTimeoutSeconds),
    nextMatchId: String(raw.nextMatchId),
    bump: num(raw.bump),
  };
}

export interface RawVault {
  matchKey: PublicKey;
  matchId: bigint | number;
  stake: bigint | number;
  emergencyDeadline: bigint | number;
  totalDeposited: bigint | number;
  totalPaidOut: bigint | number;
  playerCount: number;
  players: PublicKey[];
  settled: boolean;
  bump: number;
}

export interface PublicVault {
  matchKey: string;
  matchId: string;
  stake: string;
  emergencyDeadline: number;
  totalDeposited: string;
  totalPaidOut: string;
  playerCount: number;
  players: string[];
  settled: boolean;
  bump: number;
}

export function normalizeVault(raw: RawVault): PublicVault {
  return {
    matchKey: key(raw.matchKey),
    matchId: String(raw.matchId),
    stake: String(raw.stake),
    emergencyDeadline: num(raw.emergencyDeadline),
    totalDeposited: String(raw.totalDeposited),
    totalPaidOut: String(raw.totalPaidOut),
    playerCount: num(raw.playerCount),
    players: (raw.players ?? []).map(key),
    settled: Boolean(raw.settled),
    bump: num(raw.bump),
  };
}

export interface RawMatch {
  matchId: bigint | number;
  host: PublicKey;
  stake: bigint | number;
  maxPlayers: number;
  playerCount: number;
  payoutMode: number;
  feeBps: number;
  turnSeconds: bigint | number;
  startingDice: number;
  status: number;
  createdAt: bigint | number;
  emergencyDeadline: bigint | number;
  vaultBump: number;
  players: PublicKey[];
  active: boolean[];
  diceCount: number[];
  timeoutStreaks: number[];
  eliminationOrder: number[];
  eliminationLen: number;
  finalRanking: number[];
  rankingLen: number;
  winnerSeat: number;
  round: bigint | number;
  starterSeat: number;
  turnSeat: number;
  turnDeadline: bigint | number;
  standingBidQty: number;
  standingBidFace: number;
  bidSeat: number;
  bidsInRound: bigint | number;
  commitments: number[][];
  vrfPending: boolean;
  lastRevealRound: bigint | number;
  lastBidQty: number;
  lastBidFace: number;
  lastActualCount: number;
  lastBidderWins: boolean;
  lastLoserSeat: number;
  revealedDice: number[][];
  revealedCounts: number[];
  rollRequestedAt: bigint | number;
  vrfNonce: bigint | number;
  bump: number;
}

export interface PublicMatch {
  matchId: string;
  host: string;
  stake: string;
  maxPlayers: number;
  playerCount: number;
  payoutMode: number;
  feeBps: number;
  turnSeconds: number;
  startingDice: number;
  status: number;
  statusLabel: string;
  createdAt: number;
  emergencyDeadline: number;
  vaultBump: number;
  players: string[];
  active: boolean[];
  diceCount: number[];
  timeoutStreaks: number[];
  eliminationOrder: number[];
  eliminationLen: number;
  finalRanking: number[];
  rankingLen: number;
  winnerSeat: number;
  round: number;
  starterSeat: number;
  turnSeat: number;
  turnDeadline: number;
  standingBidQty: number;
  standingBidFace: number;
  bidSeat: number;
  bidsInRound: number;
  commitments: string[];
  vrfPending: boolean;
  lastRevealRound: number;
  lastBidQty: number;
  lastBidFace: number;
  lastActualCount: number;
  lastBidderWins: boolean;
  lastLoserSeat: number;
  revealedDice: number[][];
  revealedCounts: number[];
  rollRequestedAt: number;
  vrfNonce: number;
  bump: number;
}

export function normalizeMatch(raw: RawMatch): PublicMatch {
  const status = num(raw.status);
  const revealedDice = (raw.revealedDice ?? []).map((row) =>
    Array.from(row as ArrayLike<number>, (n) => num(n)),
  );
  while (revealedDice.length < 6) revealedDice.push(Array(START_DICE_MAX).fill(0));
  return {
    matchId: String(raw.matchId),
    host: key(raw.host),
    stake: String(raw.stake),
    maxPlayers: num(raw.maxPlayers),
    playerCount: num(raw.playerCount),
    payoutMode: num(raw.payoutMode),
    feeBps: num(raw.feeBps),
    turnSeconds: num(raw.turnSeconds),
    startingDice: num(raw.startingDice),
    status,
    statusLabel: STATUS_LABEL[status] ?? `Status ${status}`,
    createdAt: num(raw.createdAt),
    emergencyDeadline: num(raw.emergencyDeadline),
    vaultBump: num(raw.vaultBump),
    players: (raw.players ?? []).map(key),
    active: Array.from(raw.active ?? [], (b) => Boolean(b)),
    diceCount: Array.from(raw.diceCount ?? [], (n) => num(n)),
    timeoutStreaks: Array.from(raw.timeoutStreaks ?? [], (n) => num(n)),
    eliminationOrder: Array.from(raw.eliminationOrder ?? [], (n) => num(n)),
    eliminationLen: num(raw.eliminationLen),
    finalRanking: Array.from(raw.finalRanking ?? [], (n) => num(n)),
    rankingLen: num(raw.rankingLen),
    winnerSeat: num(raw.winnerSeat),
    round: num(raw.round),
    starterSeat: num(raw.starterSeat),
    turnSeat: num(raw.turnSeat),
    turnDeadline: num(raw.turnDeadline),
    standingBidQty: num(raw.standingBidQty),
    standingBidFace: num(raw.standingBidFace),
    bidSeat: num(raw.bidSeat),
    bidsInRound: num(raw.bidsInRound),
    commitments: (raw.commitments ?? []).map((c) => hex(c)),
    vrfPending: Boolean(raw.vrfPending),
    lastRevealRound: num(raw.lastRevealRound),
    lastBidQty: num(raw.lastBidQty),
    lastBidFace: num(raw.lastBidFace),
    lastActualCount: num(raw.lastActualCount),
    lastBidderWins: Boolean(raw.lastBidderWins),
    lastLoserSeat: num(raw.lastLoserSeat),
    revealedDice,
    revealedCounts: Array.from(raw.revealedCounts ?? [], (n) => num(n)),
    rollRequestedAt: num(raw.rollRequestedAt),
    vrfNonce: num(raw.vrfNonce),
    bump: num(raw.bump),
  };
}

export interface OwnHand {
  seat: number;
  round: number;
  dice: number[];
  activeDice: number[];
}

/** Only ever called with the owner's authenticated TEE program. */
export function normalizeOwnHand(raw: any, diceCount: number): OwnHand {
  const dice = Array.from(raw.dice ?? [], (n: any) => num(n));
  const count = Math.max(0, Math.min(START_DICE_MAX, num(diceCount)));
  return {
    seat: num(raw.seat),
    round: num(raw.round),
    dice,
    activeDice: dice.slice(0, count),
  };
}

export function totalDiceInPlay(match: Pick<PublicMatch, "playerCount" | "active" | "diceCount">): number {
  let total = 0;
  for (let seat = 0; seat < match.playerCount; seat++) {
    if (match.active[seat]) total += match.diceCount[seat] ?? 0;
  }
  return total;
}

export function seatOf(match: Pick<PublicMatch, "players">, address: string | null | undefined): number | null {
  if (!address) return null;
  const idx = match.players.findIndex((p) => p === address);
  return idx >= 0 && idx < 6 ? idx : null;
}

// ------------------------------ Phase 7 packs ------------------------------

export interface PublicPackConfig {
  admin: string;
  prices: string[];
  /** odds[packType][slot][rarity] in basis points, read from the on-chain config. */
  odds: number[][][];
  bump: number;
}

export function normalizePackConfig(raw: any): PublicPackConfig {
  return {
    admin: key(raw.admin),
    prices: Array.from(raw.prices ?? [], (p: any) => String(p)),
    odds: Array.from(raw.odds ?? [], (byType: any) =>
      Array.from(byType ?? [], (bySlot: any) => Array.from(bySlot ?? [], (w: any) => num(w))),
    ),
    bump: num(raw.bump),
  };
}

export interface PublicCollection {
  admin: string;
  totalMinted: string;
  slotMinted: string[];
  nextPackId: string;
  bump: number;
}

export function normalizeCollection(raw: any): PublicCollection {
  return {
    admin: key(raw.admin),
    totalMinted: String(raw.totalMinted),
    slotMinted: Array.from(raw.slotMinted ?? [], (n: any) => String(n)),
    nextPackId: String(raw.nextPackId),
    bump: num(raw.bump),
  };
}

export interface PublicPackItem {
  slot: number;
  rarity: number;
  /** 8-byte seed as 16 lowercase hex chars; name/palette/pattern derive from it. */
  seed: string;
}

export interface PublicPackDraw {
  packId: string;
  owner: string;
  packType: number;
  source: number;
  status: number;
  matchKey: string;
  grantSeat: number;
  vrfNonce: number;
  fulfilledNonce: number;
  randomness: string;
  items: PublicPackItem[];
  mints: string[];
  createdAt: number;
  bump: number;
}

// ------------------------------ Phase 8 cosmetics ------------------------------

export interface EquippedCosmeticView {
  mint: string;
  rarity: number;
  /** 8-byte seed as 16 lowercase hex chars; art derives from it. */
  seed: string;
}

export interface PublicPlayerProfile {
  owner: string;
  equippedCup: EquippedCosmeticView | null;
  equippedDice: EquippedCosmeticView | null;
  bump: number;
}

function normalizeEquipped(raw: any): EquippedCosmeticView | null {
  if (!raw) return null;
  const mint = key(raw.mint);
  if (!mint || mint === "11111111111111111111111111111111") return null;
  return {
    mint,
    rarity: num(raw.rarity),
    seed: hex(raw.seed ?? []),
  };
}

/** Public on-chain PlayerProfile. Cosmetic only; contains no dice or hand data. */
export function normalizePlayerProfile(raw: any): PublicPlayerProfile {
  return {
    owner: key(raw.owner),
    equippedCup: normalizeEquipped(raw.equippedCup),
    equippedDice: normalizeEquipped(raw.equippedDice),
    bump: num(raw.bump),
  };
}

export function normalizePackDraw(raw: any): PublicPackDraw {
  return {
    packId: String(raw.packId),
    owner: key(raw.owner),
    packType: num(raw.packType),
    source: num(raw.source),
    status: num(raw.status),
    matchKey: key(raw.matchKey),
    grantSeat: num(raw.grantSeat),
    vrfNonce: num(raw.vrfNonce),
    fulfilledNonce: num(raw.fulfilledNonce),
    randomness: hex(raw.randomness ?? []),
    items: Array.from(raw.items ?? [], (it: any) => ({
      slot: num(it.slot),
      rarity: num(it.rarity),
      seed: hex(it.seed),
    })),
    mints: Array.from(raw.mints ?? [], key),
    createdAt: num(raw.createdAt),
    bump: num(raw.bump),
  };
}

// ------------------------------ Phase 9 marketplace ------------------------------

export interface PublicListing {
  address: string;
  seller: string;
  mint: string;
  escrowAta: string;
  packId: string;
  itemIndex: number;
  slot: number;
  rarity: number;
  seed: string;
  price: string;
  active: boolean;
  createdAt: number;
  bump: number;
}

export function normalizeListing(raw: any, address?: PublicKey | string): PublicListing {
  const addr =
    typeof address === "string"
      ? address
      : address && typeof address.toBase58 === "function"
        ? address.toBase58()
        : "";
  return {
    address: addr,
    seller: key(raw.seller),
    mint: key(raw.mint),
    escrowAta: key(raw.escrowAta),
    packId: String(raw.packId),
    itemIndex: num(raw.itemIndex),
    slot: num(raw.slot),
    rarity: num(raw.rarity),
    seed: hex(raw.seed ?? []),
    price: String(raw.price),
    active: Boolean(raw.active),
    createdAt: num(raw.createdAt),
    bump: num(raw.bump),
  };
}
