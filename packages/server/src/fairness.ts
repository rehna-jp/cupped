// Phase 12: public-only provable fairness API (/api/fairness).
// Serves verifiable base-layer state, scrubbed Hand PDAs, Permission PDAs, base-layer
// transaction trails, and PackDraw + PackConfig VRF proof data. Never reads private Hand
// accounts on TEE and never exposes any hidden dice or salt.
import express from "express";
import { Connection, PublicKey } from "@solana/web3.js";
import {
  DELEGATION_PROGRAM_ID,
  PACK_STATUS,
  PROGRAM_ID,
  STATUS,
  collectionPda,
  decodeAccount,
  decodeEventsFromLogs,
  handPda,
  matchPda,
  normalizeCollection,
  normalizeMatch,
  normalizePackConfig,
  normalizePackDraw,
  normalizeVault,
  packConfigPda,
  packDrawPda,
  packGrantPda,
  permissionPda,
  readTeeAccountUnauth,
  vaultPda,
  type PublicMatch,
  type PublicPackConfig,
  type PublicPackDraw,
  type PublicVault,
  type RawMatch,
  type RawVault,
} from "@cupped/sdk";
import type { Indexer, MatchEvent, RoundCommitmentSnapshot } from "./indexer";

const ZERO_COMMIT = "0".repeat(64);
const ZERO_KEY = "11111111111111111111111111111111";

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

export interface FairnessPackGrantView {
  matchKey: string;
  winnerSeat: number;
  owner: string;
  packId: string;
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
  roundCommitments: RoundCommitmentSnapshot[];
  events: MatchEvent[];
  baseTxs: FairnessTxSummary[];
  packGrant: FairnessPackGrantView | null;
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

function serializeEventData(data: any): Record<string, unknown> {
  if (!data || typeof data !== "object") return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (v === null || v === undefined) {
      out[k] = v;
    } else if (typeof (v as any).toBase58 === "function") {
      out[k] = (v as any).toBase58();
    } else if (typeof (v as any).toString === "function" && (v as any).constructor?.name === "BN") {
      out[k] = (v as any).toString(10);
    } else if (Array.isArray(v)) {
      out[k] = v.map((item) =>
        item && typeof item === "object" && typeof (item as any).toBase58 === "function"
          ? (item as any).toBase58()
          : item,
      );
    } else {
      out[k] = v;
    }
  }
  return out;
}

async function fetchAddressTxSummaries(
  connection: Connection,
  addresses: PublicKey[],
  limitPerAddress = 12,
): Promise<FairnessTxSummary[]> {
  const sigInfosBySig = new Map<string, { signature: string; slot: number; blockTime: number | null; err: boolean }>();
  const sigLists = await Promise.all(
    addresses.map((addr) =>
      connection.getSignaturesForAddress(addr, { limit: limitPerAddress }, "confirmed").catch(() => []),
    ),
  );
  for (const list of sigLists) {
    for (const s of list) {
      if (!sigInfosBySig.has(s.signature)) {
        sigInfosBySig.set(s.signature, {
          signature: s.signature,
          slot: s.slot,
          blockTime: s.blockTime ?? null,
          err: Boolean(s.err),
        });
      }
    }
  }
  const ordered = [...sigInfosBySig.values()].sort((a, b) => b.slot - a.slot).slice(0, 18);
  const txs = await Promise.all(
    ordered.map((s) =>
      connection
        .getTransaction(s.signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 })
        .catch(() => null),
    ),
  );
  return ordered.map((s, i) => {
    const logs = txs[i]?.meta?.logMessages ?? [];
    const instructions: string[] = [];
    for (const line of logs) {
      const m = line.match(/Program log: Instruction:\s*([A-Za-z0-9_]+)/);
      if (m?.[1] && !instructions.includes(m[1])) instructions.push(m[1]);
    }
    const events = decodeEventsFromLogs(logs).map((ev) => ({
      name: ev.name,
      data: serializeEventData(ev.data),
    }));
    return {
      signature: s.signature,
      slot: s.slot,
      blockTime: s.blockTime,
      err: s.err,
      instructions,
      events,
    };
  });
}

export function createFairnessRouter(connection: Connection, teeFqdn: string, indexer: Indexer) {
  const router = express.Router();

  router.get("/recent", async (_req, res) => {
    try {
      const listed = indexer.listPayload();
      const matches = listed.matches
        .filter((m) => m.settled || m.status >= STATUS.FINISHED || m.lastRevealRound > 0)
        .slice(0, 15)
        .map((m) => ({
          matchId: m.matchId,
          statusLabel: m.statusLabel,
          settled: m.settled,
          round: m.round,
          vrfNonce: m.vrfNonce,
          winnerSeat: m.winnerSeat,
          playerCount: m.playerCount,
          stake: m.stake,
        }));

      const colInfo = await connection.getAccountInfo(collectionPda(), "confirmed");
      const packs: Array<{ packId: string; packType: number; status: number; owner: string }> = [];
      if (colInfo && colInfo.data.length >= 8) {
        const col = normalizeCollection(decodeAccount("Collection", Buffer.from(colInfo.data)));
        const nextId = Number(col.nextPackId);
        const start = Math.max(0, nextId - 20);
        const ids: number[] = [];
        for (let id = nextId - 1; id >= start; id--) ids.push(id);
        if (ids.length > 0) {
          const infos = await connection.getMultipleAccountsInfo(
            ids.map((id) => packDrawPda(id)),
            "confirmed",
          );
          infos.forEach((info) => {
            if (!info || info.data.length < 8) return;
            try {
              const p = normalizePackDraw(decodeAccount("PackDraw", Buffer.from(info.data)));
              if (p.status >= PACK_STATUS.DRAWN) {
                packs.push({
                  packId: p.packId,
                  packType: p.packType,
                  status: p.status,
                  owner: p.owner,
                });
              }
            } catch {
              // ignore non-pack accounts
            }
          });
        }
      }
      res.json({ ok: true, matches, packs });
    } catch (e: any) {
      res.status(500).json({ ok: false, error: e?.message ?? String(e) });
    }
  });

  router.get("/match/:id", async (req, res) => {
    const id = String(req.params.id);
    if (!/^\d{1,20}$/.test(id)) {
      res.status(400).json({ ok: false, error: "match id must be numeric" });
      return;
    }
    try {
      const mPda = matchPda(id);
      const vPda = vaultPda(mPda);
      const indexed = indexer.getMatch(id)?.match ?? null;

      let match: PublicMatch | null = indexed ?? null;
      let vault: PublicVault | null = null;
      let source: "tee" | "base" = indexed?.source ?? "base";

      const [baseMatchInfo, vaultInfo] = await Promise.all([
        connection.getAccountInfo(mPda, "confirmed"),
        connection.getAccountInfo(vPda, "confirmed"),
      ]);
      if (vaultInfo && vaultInfo.data.length >= 8) {
        vault = normalizeVault(decodeAccount<RawVault>("Vault", Buffer.from(vaultInfo.data)));
      }
      if (!match) {
        if (!baseMatchInfo || baseMatchInfo.data.length < 8) {
          res.status(404).json({ ok: false, error: `Match #${id} not found on devnet` });
          return;
        }
        const baseMatch = normalizeMatch(decodeAccount<RawMatch>("Match", Buffer.from(baseMatchInfo.data)));
        match = baseMatch;
        if (baseMatch.status >= STATUS.DELEGATED && baseMatch.status <= STATUS.REVEALING && !vault?.settled) {
          const teeInfo = await readTeeAccountUnauth(mPda, teeFqdn).catch(() => null);
          if (teeInfo && teeInfo.data.length >= 8) {
            match = normalizeMatch(decodeAccount<RawMatch>("Match", Buffer.from(teeInfo.data)));
            source = "tee";
          }
        }
      }

      const n = Math.max(0, Math.min(6, match.playerCount));
      const handAddrs = Array.from({ length: n }, (_, seat) => handPda(mPda, seat));
      const permAddrs = handAddrs.map((h) => permissionPda(h));

      const [baseHandInfos, teePermInfos, packGrantInfo, baseTxs] = await Promise.all([
        n > 0 ? connection.getMultipleAccountsInfo(handAddrs, "confirmed") : Promise.resolve([]),
        Promise.all(permAddrs.map((p) => readTeeAccountUnauth(p, teeFqdn).catch(() => null))),
        connection.getAccountInfo(packGrantPda(mPda), "confirmed").catch(() => null),
        fetchAddressTxSummaries(connection, [mPda, vPda]),
      ]);

      const hands: FairnessHandCheck[] = Array.from({ length: n }, (_, seat) => {
        const hi = baseHandInfos[seat];
        let baseOwner: string | null = hi ? hi.owner.toBase58() : null;
        let baseRound = 0;
        let baseDice = [0, 0, 0, 0, 0];
        let baseSaltZeroed = true;
        let baseZeroed = false;
        if (hi && hi.data.length >= 8 && baseOwner === PROGRAM_ID.toBase58()) {
          try {
            const rawHand: any = decodeAccount("Hand", Buffer.from(hi.data));
            baseRound = Number(rawHand.round ?? 0);
            baseDice = Array.from(rawHand.dice ?? [0, 0, 0, 0, 0], (d: any) => Number(d));
            const saltBytes = Array.from(rawHand.salt ?? [], (b: any) => Number(b));
            baseSaltZeroed = saltBytes.every((b) => b === 0);
            baseZeroed = baseRound === 0 && baseDice.every((d) => d === 0) && baseSaltZeroed;
          } catch {
            baseZeroed = false;
          }
        } else if (hi && baseOwner === DELEGATION_PROGRAM_ID.toBase58()) {
          baseZeroed = false;
        }
        return {
          seat,
          player: match!.players[seat] ?? ZERO_KEY,
          handPda: handAddrs[seat]!.toBase58(),
          permissionPda: permAddrs[seat]!.toBase58(),
          baseExists: Boolean(hi),
          baseOwner,
          baseZeroed,
          baseRound,
          baseDice,
          baseSaltZeroed,
          teePermissionReadable: Boolean(teePermInfos[seat]),
          permissionPolicy: "Owner-only EphemeralPermission (isPrivate=true, owner flags=14: TX_LOGS|TX_MESSAGE|TX_BALANCES; program flags=0)",
        };
      });

      let packGrant: FairnessPackGrantView | null = null;
      if (packGrantInfo && packGrantInfo.data.length >= 8) {
        const raw: any = decodeAccount("PackGrant", Buffer.from(packGrantInfo.data));
        packGrant = {
          matchKey: raw.matchKey.toBase58(),
          winnerSeat: Number(raw.winnerSeat),
          owner: raw.owner.toBase58(),
          packId: String(raw.packId),
        };
      }

      const settled = Boolean(vault?.settled) || match.status === STATUS.SETTLED;
      const roundCommitments = indexer.getRoundCommitments(id);
      const activeCommits = (match.commitments ?? []).slice(0, n).filter((c) => c && c !== ZERO_COMMIT);
      if (match.round > 0 && activeCommits.length > 0 && !roundCommitments.some((r) => r.round === match!.round)) {
        roundCommitments.push({ round: match.round, commitments: match.commitments.slice(0, n) });
      }

      const payload: MatchFairnessResponse = {
        ok: true,
        matchId: id,
        matchPda: mPda.toBase58(),
        vaultPda: vPda.toBase58(),
        teeEndpoint: teeFqdn,
        teeValidator: "MTEWGuqxUpYZGFJQcp8tLN7x5v9BSeoFHYWQQ3n3xzo",
        source,
        settled,
        match,
        vault,
        hands,
        roundCommitments,
        events: indexer.getEvents(id)?.events ?? [],
        baseTxs,
        packGrant,
      };
      res.json(payload);
    } catch (e: any) {
      res.status(500).json({ ok: false, error: e?.message ?? String(e) });
    }
  });

  router.get("/pack/:packId", async (req, res) => {
    const packId = String(req.params.packId);
    if (!/^\d{1,20}$/.test(packId)) {
      res.status(400).json({ ok: false, error: "pack id must be numeric" });
      return;
    }
    try {
      const pPda = packDrawPda(packId);
      const pcPda = packConfigPda();
      const [packInfo, cfgInfo, txs] = await Promise.all([
        connection.getAccountInfo(pPda, "confirmed"),
        connection.getAccountInfo(pcPda, "confirmed"),
        fetchAddressTxSummaries(connection, [pPda]),
      ]);
      if (!packInfo || packInfo.data.length < 8) {
        res.status(404).json({ ok: false, error: `Pack #${packId} not found on devnet` });
        return;
      }
      if (!cfgInfo || cfgInfo.data.length < 8) {
        res.status(500).json({ ok: false, error: "PackConfig account not found on devnet" });
        return;
      }
      const pack = normalizePackDraw(decodeAccount("PackDraw", Buffer.from(packInfo.data)));
      const packConfig = normalizePackConfig(decodeAccount("PackConfig", Buffer.from(cfgInfo.data)));
      const payload: PackFairnessResponse = {
        ok: true,
        packId,
        packDrawPda: pPda.toBase58(),
        packConfigPda: pcPda.toBase58(),
        pack,
        packConfig,
        txs,
      };
      res.json(payload);
    } catch (e: any) {
      res.status(500).json({ ok: false, error: e?.message ?? String(e) });
    }
  });

  return router;
}
