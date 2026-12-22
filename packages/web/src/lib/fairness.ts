// Phase 12: third-party provable fairness API readers & pure client-side verification.
// Zero wallet or TEE token required. Uses @cupped/rules SHA-256 + canonical byte layouts.
import {
  BPS_DENOMINATOR,
  PACK_SIZE,
  SEED_BYTES,
  bytesToHex,
  computeHandCommitmentHex,
  concatBytes,
  hexToBytes,
  sha256,
  u32LeFromBytes,
  utf8,
} from "@cupped/rules";
import type { PublicMatch, PublicPackConfig, PublicPackDraw, PublicVault } from "@cupped/sdk";

export interface FairnessHandCheck {
  seat: number;
  player: string;
  handPda: string;
  permissionPda: string;
  baseExists: boolean;
  baseOwner: string | null;
  baseZeroed: boolean;
  baseRound: number;
  baseDice: number[];
  baseSaltZeroed: boolean;
  teePermissionReadable: boolean;
  permissionPolicy: string;
}

export interface FairnessTxSummary {
  signature: string;
  slot: number;
  blockTime: number | null;
  err: boolean;
  instructions: string[];
  events: Array<{ name: string; data: Record<string, unknown> }>;
}

export interface MatchFairnessResponse {
  ok: true;
  matchId: string;
  matchPda: string;
  vaultPda: string;
  teeEndpoint: string;
  teeValidator: string;
  source: "tee" | "base";
  settled: boolean;
  match: PublicMatch;
  vault: PublicVault | null;
  hands: FairnessHandCheck[];
  roundCommitments: Array<{ round: number; commitments: string[] }>;
  events: Array<{
    seq: number;
    at: string;
    type: string;
    round: number | null;
    seat: number | null;
    summary: string;
    data?: Record<string, unknown>;
  }>;
  baseTxs: FairnessTxSummary[];
  packGrant: {
    matchKey: string;
    winnerSeat: number;
    owner: string;
    packId: string;
  } | null;
}

export interface PackFairnessResponse {
  ok: true;
  packId: string;
  packDrawPda: string;
  packConfigPda: string;
  pack: PublicPackDraw;
  packConfig: PublicPackConfig;
  txs: FairnessTxSummary[];
}

export interface RecentFairnessList {
  ok: true;
  matches: Array<{
    matchId: string;
    statusLabel: string;
    settled: boolean;
    round: number;
    vrfNonce: number;
    winnerSeat: number;
    playerCount: number;
    stake: string;
  }>;
  packs: Array<{
    packId: string;
    packType: number;
    status: number;
    owner: string;
  }>;
}

export async function fetchRecentFairness(): Promise<RecentFairnessList> {
  const res = await fetch("/api/fairness/recent");
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as RecentFairnessList;
}

export async function fetchMatchFairness(matchId: string): Promise<MatchFairnessResponse> {
  const res = await fetch(`/api/fairness/match/${encodeURIComponent(matchId)}`);
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok || !data?.ok) {
    throw new Error(data?.error ?? `Match #${matchId} fairness lookup failed (${res.status})`);
  }
  return data as MatchFairnessResponse;
}

export async function fetchPackFairness(packId: string): Promise<PackFairnessResponse> {
  const res = await fetch(`/api/fairness/pack/${encodeURIComponent(packId)}`);
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok || !data?.ok) {
    throw new Error(data?.error ?? `Pack #${packId} fairness lookup failed (${res.status})`);
  }
  return data as PackFairnessResponse;
}

export interface ShowdownVerification {
  hasReveal: boolean;
  revealedCountsMatch: boolean;
  actualCountMatches: boolean;
  winnerLogicMatches: boolean;
  vaultMathMatches: boolean;
  allPassed: boolean;
  computedCounts: number[];
  computedActualCount: number;
  expectedPot: string;
  expectedFee: string;
  expectedNet: string;
}

/** Recompute final showdown tally & vault settlement math from public Match + Vault state. */
export function verifyShowdownAndVault(
  match: PublicMatch,
  vault: PublicVault | null,
): ShowdownVerification {
  const counts = [0, 0, 0, 0, 0, 0];
  for (let seat = 0; seat < Math.min(6, match.playerCount); seat++) {
    const row = match.revealedDice[seat] ?? [];
    for (const d of row) {
      if (d >= 1 && d <= 6) counts[d - 1] = (counts[d - 1] ?? 0) + 1;
    }
  }
  const hasReveal = match.lastRevealRound > 0;
  const revealedCountsMatch =
    !hasReveal || counts.every((c, i) => Number(match.revealedCounts[i] ?? 0) === c);
  const faceIdx = match.lastBidFace - 1;
  const computedActualCount =
    hasReveal && faceIdx >= 0 && faceIdx < 6 ? (counts[faceIdx] ?? 0) : 0;
  const actualCountMatches = !hasReveal || computedActualCount === match.lastActualCount;
  const winnerLogicMatches =
    !hasReveal || match.lastBidderWins === (computedActualCount >= match.lastBidQty);

  const pot = BigInt(match.stake) * BigInt(Math.max(1, match.playerCount));
  const fee = (pot * BigInt(match.feeBps)) / 10_000n;
  const net = pot - fee;
  const vaultMathMatches =
    !vault ||
    (!vault.settled ||
      (BigInt(vault.totalDeposited) === pot && BigInt(vault.totalPaidOut) === pot));

  return {
    hasReveal,
    revealedCountsMatch,
    actualCountMatches,
    winnerLogicMatches,
    vaultMathMatches,
    allPassed: revealedCountsMatch && actualCountMatches && winnerLogicMatches && vaultMathMatches,
    computedCounts: counts,
    computedActualCount,
    expectedPot: pot.toString(),
    expectedFee: fee.toString(),
    expectedNet: net.toString(),
  };
}

export interface PackSlotVerification {
  packSlot: number;
  expectedSlot: number;
  computedSlot: number;
  expectedRarity: number;
  computedRarity: number;
  expectedSeed: string;
  computedSeed: string;
  rarityRoll: number;
  passed: boolean;
}

export interface PackDrawVerification {
  ok: boolean;
  error: string | null;
  randomnessHex: string;
  slots: PackSlotVerification[];
}

/**
 * Recompute PackDraw items client-side from randomness + on-chain PackConfig.odds
 * using the exact SHA-256 derivation (`cupped-item-v2`) enforced by `pack_vrf_callback`.
 */
export function verifyPackDrawClient(
  pack: PublicPackDraw,
  packConfig: PublicPackConfig,
  randomnessHexOverride?: string,
): PackDrawVerification {
  const hex = (randomnessHexOverride ?? pack.randomness).trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    return {
      ok: false,
      error: "Randomness must be exactly 64 hex characters (32 bytes).",
      randomnessHex: hex,
      slots: [],
    };
  }
  const oddsBySlot = packConfig.odds[pack.packType];
  if (!oddsBySlot || oddsBySlot.length !== PACK_SIZE) {
    return {
      ok: false,
      error: `Missing on-chain odds table for pack type ${pack.packType}.`,
      randomnessHex: hex,
      slots: [],
    };
  }
  const random = hexToBytes(hex);
  const domain = utf8("cupped-item-v2");
  const slots: PackSlotVerification[] = [];
  for (let i = 0; i < PACK_SIZE; i++) {
    const h = sha256(concatBytes(random, domain, Uint8Array.of(pack.packType, i)));
    const rarityRoll = u32LeFromBytes(h, 0) % BPS_DENOMINATOR;
    const weights = oddsBySlot[i] ?? [];
    let cumulative = 0;
    let computedRarity = 0;
    for (let r = 0; r < weights.length; r++) {
      cumulative += weights[r] ?? 0;
      if (rarityRoll < cumulative) {
        computedRarity = r;
        break;
      }
    }
    const computedSlot = h[12]! % 2;
    const computedSeed = bytesToHex(h.subarray(4, 4 + SEED_BYTES));
    const onChain = pack.items[i] ?? { slot: 0, rarity: 0, seed: "" };
    const passed =
      computedSlot === onChain.slot &&
      computedRarity === onChain.rarity &&
      computedSeed === onChain.seed;
    slots.push({
      packSlot: i,
      expectedSlot: onChain.slot,
      computedSlot,
      expectedRarity: onChain.rarity,
      computedRarity,
      expectedSeed: onChain.seed,
      computedSeed,
      rarityRoll,
      passed,
    });
  }
  return {
    ok: slots.length === PACK_SIZE && slots.every((s) => s.passed),
    error: null,
    randomnessHex: hex,
    slots,
  };
}

export interface CommitmentVerification {
  ok: boolean;
  computed: string;
  expected: string;
  error: string | null;
}

export function verifyHandCommitmentClient(args: {
  dice: number[];
  round: number;
  seat: number;
  saltHex: string;
  expectedCommitment: string;
}): CommitmentVerification {
  const expected = args.expectedCommitment.trim().toLowerCase();
  try {
    const computed = computeHandCommitmentHex(
      args.dice,
      args.round,
      args.seat,
      args.saltHex.trim().toLowerCase(),
    );
    return {
      ok: computed === expected,
      computed,
      expected,
      error: computed === expected ? null : "Computed SHA-256 commitment does not match expected.",
    };
  } catch (e: any) {
    return {
      ok: false,
      computed: "",
      expected,
      error: e?.message ?? String(e),
    };
  }
}

/** Flip one hex nibble at byte 0 of a 32-byte hex string to simulate a tampered VRF proof. */
export function tamperHexString(hex: string): string {
  const clean = hex.trim().toLowerCase();
  if (clean.length < 2) return "ff";
  const first = clean[0] === "f" ? "0" : "f";
  return first + clean.slice(1);
}
