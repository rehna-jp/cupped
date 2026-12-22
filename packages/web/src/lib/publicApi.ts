// Phase 6: client helpers for the public-only indexer API (`/api/matches`).
// The spectator view and lobby use only these endpoints (never the session wallet / TEE auth).
import type { EquippedCosmeticView, PublicConfig, PublicMatch } from "@cupped/sdk";

export interface ApiVaultView {
  settled: boolean;
  stake: string;
  playerCount: number;
  totalDeposited: string;
  totalPaidOut: string;
  emergencyDeadline: number;
}

export interface ApiSeatCosmetics {
  seat: number;
  owner: string;
  cup: EquippedCosmeticView | null;
  dice: EquippedCosmeticView | null;
}

export interface ApiMatch extends PublicMatch {
  address: string;
  vaultAddress: string;
  live: boolean;
  source: "tee" | "base";
  baseStatus: number;
  baseStatusLabel: string;
  settled: boolean;
  vault: ApiVaultView | null;
  /** Phase 8: public on-chain PlayerProfile cosmetics per seated wallet. */
  cosmetics: ApiSeatCosmetics[];
  updatedAt: number;
}

export interface ApiEvent {
  seq: number;
  at: string;
  type:
    | "created"
    | "join"
    | "live"
    | "roll_requested"
    | "round_start"
    | "bid"
    | "challenge"
    | "finished"
    | "settled"
    | "cancelled";
  round: number | null;
  seat: number | null;
  summary: string;
  data?: Record<string, unknown>;
}

export interface ApiMatchesList {
  ok: true;
  updatedAt: number;
  pollMs: number;
  indexer: { ok: boolean; error: string | null; matches: number };
  config: PublicConfig | null;
  liveCount: number;
  openCount: number;
  matches: ApiMatch[];
}

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  const json: any = await res.json().catch(() => null);
  if (!res.ok || !json?.ok) {
    throw new Error(json?.error ?? `request failed (${res.status})`);
  }
  return json as T;
}

export function fetchApiMatches(): Promise<ApiMatchesList> {
  return getJson<ApiMatchesList>("/api/matches");
}

export function fetchApiMatch(matchId: string): Promise<{ ok: true; match: ApiMatch }> {
  return getJson<{ ok: true; match: ApiMatch }>(`/api/matches/${encodeURIComponent(matchId)}`);
}

export function fetchApiEvents(
  matchId: string,
): Promise<{ ok: true; matchId: string; events: ApiEvent[] }> {
  return getJson<{ ok: true; matchId: string; events: ApiEvent[] }>(
    `/api/matches/${encodeURIComponent(matchId)}/events`,
  );
}
