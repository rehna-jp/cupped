// Table creation + public open-table discovery directly from devnet base accounts.
// (Phase 6 moves lobby indexing server-side; this is the honest base-layer version.)
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  configPda,
  createMatchTx,
  decodeAccount,
  makeProgram,
  matchPda,
  normalizeConfig,
  normalizeMatch,
  type PublicConfig,
  type PublicMatch,
  type RawConfig,
  type RawMatch,
} from "@cupped/sdk";
import { baseConnection, fetchConfig } from "./chain";

export async function createTableOnChain(
  keypair: Keypair,
  stakeLamports: bigint,
): Promise<{ matchId: string; sig: string; stake: string }> {
  const config = await fetchConfig();
  if (stakeLamports < BigInt(config.minStake) || stakeLamports > BigInt(config.maxStake)) {
    throw new Error(
      `Stake must be between ${Number(config.minStake) / 1e9} and ${Number(config.maxStake) / 1e9} SOL.`,
    );
  }
  const matchId = config.nextMatchId;
  const { program } = makeProgram(baseConnection, keypair);
  const { sig } = await createMatchTx(program, {
    host: keypair.publicKey,
    config: configPda(),
    matchId,
    stake: stakeLamports,
    maxPlayers: 2,
    payoutMode: 0,
  });
  return { matchId, sig, stake: stakeLamports.toString() };
}

export interface LobbySnapshot {
  config: PublicConfig;
  openTables: PublicMatch[];
  recentMatches: PublicMatch[];
}

export async function fetchLobby(limit = 24): Promise<LobbySnapshot> {
  const config = await fetchConfig();
  const next = BigInt(config.nextMatchId);
  const count = Number(next > BigInt(limit) ? BigInt(limit) : next);
  const ids: bigint[] = [];
  for (let i = 0; i < count; i++) ids.push(next - 1n - BigInt(i));
  const pdas = ids.map((id) => matchPda(id.toString()));
  const infos = await baseConnection.getMultipleAccountsInfo(pdas, "confirmed");
  const recentMatches: PublicMatch[] = [];
  infos.forEach((info) => {
    if (!info || info.data.length < 8) return;
    try {
      recentMatches.push(normalizeMatch(decodeAccount<RawMatch>("Match", Buffer.from(info.data))));
    } catch {
      // ignore malformed / non-Match accounts
    }
  });
  // Only base accounts that are still in Open state are truly open tables. Live TEE matches
  // have a stale base snapshot (Delegated) and are not listed here.
  const openTables = recentMatches.filter(
    (m) => m.status === 0 && m.playerCount < m.maxPlayers,
  );
  return { config, openTables, recentMatches };
}

export function configFromAccount(data: Buffer): PublicConfig {
  return normalizeConfig(decodeAccount<RawConfig>("Config", data));
}

export function isLikelyPubkey(value: string): boolean {
  try {
    // eslint-disable-next-line no-new
    new PublicKey(value);
    return true;
  } catch {
    return false;
  }
}
