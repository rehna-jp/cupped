import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import {
  DEFAULT_BASE_RPC,
  DEFAULT_TEE_FQDN,
  DELEGATION_PROGRAM_ID,
  configPda,
  decodeAccount,
  decodeEventsFromLogs,
  getTeeAuthForKeypair,
  handPda,
  makeProgram,
  matchPda,
  normalizeConfig,
  normalizeMatch,
  normalizeOwnHand,
  normalizeVault,
  readTeeAccountUnauth,
  vaultPda,
  type OwnHand,
  type PublicConfig,
  type PublicMatch,
  type PublicVault,
  type RawConfig,
  type RawMatch,
  type RawVault,
  type TeeAuth,
} from "@cupped/sdk";

export const BASE_RPC =
  ((import.meta as any).env?.VITE_BASE_RPC as string | undefined) || DEFAULT_BASE_RPC;
export const TEE_FQDN =
  ((import.meta as any).env?.VITE_TEE_FQDN as string | undefined) || DEFAULT_TEE_FQDN;

export const baseConnection = new Connection(BASE_RPC, "confirmed");

export interface BaseMatchState {
  match: PublicMatch | null;
  vault: PublicVault | null;
  matchOwner: string | null;
  vaultOwner: string | null;
  fetchedAt: number;
}

export async function fetchConfig(): Promise<PublicConfig> {
  const info = await baseConnection.getAccountInfo(configPda(), "confirmed");
  if (!info) throw new Error("Cupped Config account is not initialized on this network");
  return normalizeConfig(decodeAccount<RawConfig>("Config", Buffer.from(info.data)));
}

export async function fetchBaseMatchState(matchId: string): Promise<BaseMatchState> {
  const match = matchPda(matchId);
  const vault = vaultPda(match);
  const [matchInfo, vaultInfo] = await Promise.all([
    baseConnection.getAccountInfo(match, "confirmed"),
    baseConnection.getAccountInfo(vault, "confirmed"),
  ]);
  let normalizedMatch: PublicMatch | null = null;
  let normalizedVault: PublicVault | null = null;
  try {
    if (matchInfo && matchInfo.data.length >= 8) {
      normalizedMatch = normalizeMatch(decodeAccount<RawMatch>("Match", Buffer.from(matchInfo.data)));
    }
  } catch {
    normalizedMatch = null;
  }
  try {
    if (vaultInfo && vaultInfo.data.length >= 8) {
      normalizedVault = normalizeVault(decodeAccount<RawVault>("Vault", Buffer.from(vaultInfo.data)));
    }
  } catch {
    normalizedVault = null;
  }
  return {
    match: normalizedMatch,
    vault: normalizedVault,
    matchOwner: matchInfo?.owner.toBase58() ?? null,
    vaultOwner: vaultInfo?.owner.toBase58() ?? null,
    fetchedAt: Date.now(),
  };
}

export async function fetchTeeMatchPublic(matchId: string): Promise<PublicMatch | null> {
  try {
    const info = await readTeeAccountUnauth(matchPda(matchId), TEE_FQDN);
    if (!info || info.data.length < 8) return null;
    return normalizeMatch(decodeAccount<RawMatch>("Match", Buffer.from(info.data)));
  } catch {
    return null;
  }
}

export function isDelegated(owner: string | null): boolean {
  return owner === DELEGATION_PROGRAM_ID.toBase58();
}

export interface TeeClient {
  auth: TeeAuth;
  conn: Connection;
  program: any;
}

const teeClients = new Map<string, Promise<TeeClient>>();

export function getTeeClient(kp: Keypair): Promise<TeeClient> {
  const key = kp.publicKey.toBase58();
  let promise = teeClients.get(key);
  if (!promise) {
    promise = (async () => {
      const auth = await getTeeAuthForKeypair(kp, TEE_FQDN);
      const conn = new Connection(auth.endpoint, "confirmed");
      const { program } = makeProgram(conn, kp);
      return { auth, conn, program };
    })();
    teeClients.set(key, promise);
    promise.catch(() => teeClients.delete(key));
  }
  return promise;
}

export function resetTeeClient(kp: Keypair): void {
  teeClients.delete(kp.publicKey.toBase58());
}

/** Owner-only read of the local player's own Hand from the Private ER. */
export async function fetchOwnHand(
  kp: Keypair,
  matchId: string,
  seat: number,
  diceCount: number,
): Promise<OwnHand> {
  const client = await getTeeClient(kp);
  const raw = await client.program.account.hand.fetch(handPda(matchPda(matchId), seat));
  return normalizeOwnHand(raw, diceCount);
}

export interface SettlementDetails {
  sig: string;
  slot: number;
  blockTime: number | null;
  winnerSeat: number;
  feeLamports: string;
  netLamports: string;
  payouts: string[];
  baseStatusUpdated: boolean;
}

/** Find the base-layer settlement tx for a match by scanning recent Vault signatures. */
export async function findSettlementTx(matchId: string): Promise<SettlementDetails | null> {
  try {
    const vault = vaultPda(matchPda(matchId));
    const sigs = await baseConnection.getSignaturesForAddress(vault, { limit: 12 });
    for (const item of sigs) {
      if (item.err) continue;
      const tx = await baseConnection.getTransaction(item.signature, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: 1,
      });
      const logs = tx?.meta?.logMessages ?? [];
      const events = decodeEventsFromLogs(logs);
      const settled = events.find((e) => e.name.toLowerCase() === "matchsettled");
      if (!settled) continue;
      const d = settled.data ?? {};
      return {
        sig: item.signature,
        slot: tx?.slot ?? item.slot,
        blockTime: tx?.blockTime ?? item.blockTime ?? null,
        winnerSeat: Number(d.winnerSeat ?? 0),
        feeLamports: String(d.feeLamports ?? 0),
        netLamports: String(d.netLamports ?? 0),
        payouts: Array.from(d.payouts ?? [], (p: any) => String(p)),
        baseStatusUpdated: Boolean(d.baseStatusUpdated),
      };
    }
  } catch {
    // non-fatal: the UI can show settlement from Vault state without the tx link
  }
  return null;
}

export async function fetchVault(matchId: string): Promise<PublicVault | null> {
  const info = await baseConnection.getAccountInfo(vaultPda(matchPda(matchId)), "confirmed");
  if (!info) return null;
  return normalizeVault(decodeAccount<RawVault>("Vault", Buffer.from(info.data)));
}

export function isValidMatchId(value: string): boolean {
  return /^\d{1,20}$/.test(value);
}

export async function fetchSolBalance(address: PublicKey | string): Promise<number> {
  const pk = typeof address === "string" ? new PublicKey(address) : address;
  return baseConnection.getBalance(pk, "confirmed");
}
