// Phase 6: public-only in-memory indexer + read API for the lobby and spectator view.
//
// Privacy contract: this module only ever reads
//   - base-layer Config / Match / Vault / PlayerProfile accounts (public), and
//   - the TEE public Match account via unauthenticated getAccountInfo (public).
// It NEVER reads Hand accounts (public unauth reads of a Hand return null anyway), never
// holds a TEE token, and every API payload is built from an explicit allowlist of public
// fields. Revealed dice are only surfaced when the public Match carries lastRevealRound > 0
// (the program writes them at challenge time); before that they are forced to zeros.
//
// Docs: docs/ARCHITECTURE.md (Phase 6 notes), docs/MAGICBLOCK_NOTES.md (public TEE reads).
import express from "express";
import { Connection, PublicKey } from "@solana/web3.js";
import {
  STATUS,
  configPda,
  decodeAccount,
  matchPda,
  normalizeConfig,
  normalizeMatch,
  normalizePlayerProfile,
  normalizeVault,
  profilePda,
  readTeeAccountUnauth,
  vaultPda,
  type EquippedCosmeticView,
  type PublicConfig,
  type PublicMatch,
  type PublicPlayerProfile,
  type PublicVault,
  type RawConfig,
  type RawMatch,
  type RawVault,
} from "@cupped/sdk";

const POLL_MS = Number(process.env.INDEXER_POLL_MS ?? "1000");
const MAX_MATCHES = 40;
const MAX_EVENTS = 240;
const ER_LIVE_STATUSES = new Set<number>([
  STATUS.DELEGATED,
  STATUS.AWAITING_ROLL,
  STATUS.IN_ROUND,
  STATUS.REVEALING,
  STATUS.FINISHED,
  STATUS.SETTLED,
]);

export interface PublicVaultView {
  settled: boolean;
  stake: string;
  playerCount: number;
  totalDeposited: string;
  totalPaidOut: string;
  emergencyDeadline: number;
}

/**
 * Phase 8: cosmetics equipped by a seated wallet, read from the public base-layer
 * PlayerProfile PDA. Cosmetic only; never affects rules or odds.
 */
export interface SeatCosmeticsView {
  seat: number;
  owner: string;
  cup: EquippedCosmeticView | null;
  dice: EquippedCosmeticView | null;
}

/** The API match view is the public Match allowlist plus indexer metadata. */
export interface IndexedMatchView extends PublicMatch {
  address: string;
  vaultAddress: string;
  /** True when the live state comes from the TEE public Match. */
  live: boolean;
  source: "tee" | "base";
  baseStatus: number;
  baseStatusLabel: string;
  settled: boolean;
  vault: PublicVaultView | null;
  cosmetics: SeatCosmeticsView[];
  updatedAt: number;
}

export interface MatchEvent {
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

export interface RoundCommitmentSnapshot {
  round: number;
  commitments: string[];
}

interface Entry {
  view: IndexedMatchView;
  events: MatchEvent[];
  roundCommitments: Map<number, string[]>;
  seq: number;
  prevEffective: PublicMatch | null;
  prevSettled: boolean;
  prevLive: boolean;
  prevBase: PublicMatch | null;
  updatedAt: number;
}

type Subscriber = { res: express.Response; matchId: string | null; heartbeat: ReturnType<typeof setInterval> };

function zeroRows(): number[][] {
  return Array.from({ length: 6 }, () => [0, 0, 0, 0, 0]);
}

/**
 * Explicit allowlist serializer for a public Match. Never spreads raw account data.
 * Before the first challenge (`lastRevealRound === 0`) `revealedDice` is forced to zeros
 * even if an upstream decoder ever returned anything else.
 */
export function sanitizePublicMatch(m: PublicMatch): PublicMatch {
  const revealed =
    m.lastRevealRound > 0
      ? Array.from({ length: 6 }, (_, seat) =>
          Array.from({ length: 5 }, (_, i) => {
            const v = Number(m.revealedDice?.[seat]?.[i] ?? 0);
            return v >= 1 && v <= 6 ? v : 0;
          }),
        )
      : zeroRows();
  return {
    matchId: String(m.matchId),
    host: m.host,
    stake: String(m.stake),
    maxPlayers: m.maxPlayers,
    playerCount: m.playerCount,
    payoutMode: m.payoutMode,
    feeBps: m.feeBps,
    turnSeconds: m.turnSeconds,
    startingDice: m.startingDice,
    status: m.status,
    statusLabel: m.statusLabel,
    createdAt: m.createdAt,
    emergencyDeadline: m.emergencyDeadline,
    vaultBump: m.vaultBump,
    players: Array.from({ length: 6 }, (_, i) => m.players?.[i] ?? ""),
    active: Array.from({ length: 6 }, (_, i) => Boolean(m.active?.[i])),
    diceCount: Array.from({ length: 6 }, (_, i) => Number(m.diceCount?.[i] ?? 0)),
    timeoutStreaks: Array.from({ length: 6 }, (_, i) => Number(m.timeoutStreaks?.[i] ?? 0)),
    eliminationOrder: Array.from({ length: 6 }, (_, i) => Number(m.eliminationOrder?.[i] ?? 0)),
    eliminationLen: m.eliminationLen,
    finalRanking: Array.from({ length: 6 }, (_, i) => Number(m.finalRanking?.[i] ?? 0)),
    rankingLen: m.rankingLen,
    winnerSeat: m.winnerSeat,
    round: m.round,
    starterSeat: m.starterSeat,
    turnSeat: m.turnSeat,
    turnDeadline: m.turnDeadline,
    standingBidQty: m.standingBidQty,
    standingBidFace: m.standingBidFace,
    bidSeat: m.bidSeat,
    bidsInRound: m.bidsInRound,
    commitments: (m.commitments ?? []).slice(0, 6).map((c) => String(c)),
    vrfPending: Boolean(m.vrfPending),
    lastRevealRound: m.lastRevealRound,
    lastBidQty: m.lastBidQty,
    lastBidFace: m.lastBidFace,
    lastActualCount: m.lastActualCount,
    lastBidderWins: Boolean(m.lastBidderWins),
    lastLoserSeat: m.lastLoserSeat,
    revealedDice: revealed,
    revealedCounts: Array.from({ length: 6 }, (_, i) => Number(m.revealedCounts?.[i] ?? 0)),
    rollRequestedAt: m.rollRequestedAt,
    vrfNonce: m.vrfNonce,
    bump: m.bump,
  };
}

function publicVault(v: PublicVault | null): PublicVaultView | null {
  if (!v) return null;
  return {
    settled: Boolean(v.settled),
    stake: String(v.stake),
    playerCount: v.playerCount,
    totalDeposited: String(v.totalDeposited),
    totalPaidOut: String(v.totalPaidOut),
    emergencyDeadline: v.emergencyDeadline,
  };
}

export function publicConfig(c: PublicConfig | null): PublicConfig | null {
  if (!c) return null;
  return {
    admin: c.admin,
    treasury: c.treasury,
    feeBps: c.feeBps,
    turnSeconds: c.turnSeconds,
    minStake: String(c.minStake),
    maxStake: String(c.maxStake),
    maxPlayersCap: c.maxPlayersCap,
    startingDice: c.startingDice,
    emergencyTimeoutSeconds: c.emergencyTimeoutSeconds,
    nextMatchId: String(c.nextMatchId),
    bump: c.bump,
  };
}

function revealedView(m: PublicMatch): Array<{ seat: number; dice: number[]; count: number }> {
  if (m.lastRevealRound <= 0) return [];
  const clean = sanitizePublicMatch(m);
  const out: Array<{ seat: number; dice: number[]; count: number }> = [];
  for (let seat = 0; seat < Math.min(6, m.playerCount); seat++) {
    const dice = clean.revealedDice[seat]!.filter((d) => d >= 1 && d <= 6);
    const count = Number(clean.revealedCounts[seat] ?? 0);
    if (dice.length > 0 || count > 0) out.push({ seat, dice, count });
  }
  return out;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function createIndexer(connection: Connection, teeFqdn: string) {
  const entries = new Map<string, Entry>();
  const subscribers = new Set<Subscriber>();
  let config: PublicConfig | null = null;
  let lastPollAt = 0;
  let lastPollOk = false;
  let lastError: string | null = null;
  let polling = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastErrorLogAt = 0;

  function pushEvent(entry: Entry, ev: Omit<MatchEvent, "seq" | "at">): MatchEvent {
    entry.seq += 1;
    const full: MatchEvent = { seq: entry.seq, at: new Date().toISOString(), ...ev };
    entry.events.push(full);
    if (entry.events.length > MAX_EVENTS) entry.events.splice(0, entry.events.length - MAX_EVENTS);
    return full;
  }

  function broadcast(matchId: string | null) {
    for (const sub of subscribers) {
      if (sub.matchId !== null && sub.matchId !== matchId) continue;
      const payload = sub.matchId !== null ? getMatch(sub.matchId) : listPayload();
      if (!payload) continue;
      try {
        sub.res.write(`event: match\ndata: ${JSON.stringify(payload)}\n\n`);
      } catch {
        // connection closed; cleanup handler removes it
      }
    }
  }

  function diffEvents(entry: Entry, next: PublicMatch, prev: PublicMatch | null, live: boolean, settled: boolean, vault: PublicVault | null) {
    if (!prev) {
      pushEvent(entry, {
        type: "created",
        round: null,
        seat: null,
        summary: `Table #${next.matchId} opened at ${Number(next.stake) / 1e9} SOL stake by ${short(next.host)}`,
        data: { stake: String(next.stake), host: next.host, maxPlayers: next.maxPlayers },
      });
      if (live) {
        pushEvent(entry, {
          type: "live",
          round: next.round,
          seat: null,
          summary: `Match live on the Private ER (round ${next.round || 1})`,
          data: { status: next.status },
        });
        if (next.status === STATUS.IN_ROUND) {
          let totalDice = 0;
          for (let s = 0; s < Math.min(6, next.playerCount); s++) {
            if (next.active[s]) totalDice += next.diceCount[s] ?? 0;
          }
          pushEvent(entry, {
            type: "round_start",
            round: next.round,
            seat: null,
            summary: `Round ${next.round} live — ${totalDice} dice in play, seat ${next.turnSeat + 1} to act`,
            data: { round: next.round, totalDice, turnSeat: next.turnSeat, starterSeat: next.starterSeat },
          });
        }
      }
      return;
    }

    // Seat joined (Open -> Funded or playerCount grew).
    if (next.playerCount > prev.playerCount) {
      const seat = Math.max(0, next.playerCount - 1);
      pushEvent(entry, {
        type: "join",
        round: null,
        seat,
        summary: `${seat === 0 ? "Host" : `Seat ${seat + 1}`} (${short(next.players[seat] ?? "")}) took the seat — table funded`,
        data: { seat, player: next.players[seat] ?? "", stake: String(next.stake) },
      });
    }

    if (prev.status !== STATUS.CANCELLED && next.status === STATUS.CANCELLED) {
      pushEvent(entry, {
        type: "cancelled",
        round: null,
        seat: null,
        summary: "Table cancelled by host before a challenger joined; stake returned",
      });
    }

    if (live && !entry.prevLive) {
      pushEvent(entry, {
        type: "live",
        round: next.round,
        seat: null,
        summary: `Match live on the Private ER (status ${next.statusLabel})`,
        data: { status: next.status },
      });
    }

    // Challenge + public reveal: the program writes revealed dice at challenge time only.
    if (next.lastRevealRound > prev.lastRevealRound && next.lastRevealRound > 0) {
      const revealed = revealedView(next);
      pushEvent(entry, {
        type: "challenge",
        round: next.lastRevealRound,
        seat: null,
        summary: `Challenge in round ${next.lastRevealRound}: ${next.lastBidQty} × ${next.lastBidFace} — ${next.lastActualCount} showed, bidder ${next.lastBidderWins ? "wins" : "loses"}, seat ${next.lastLoserSeat + 1} loses a die`,
        data: {
          round: next.lastRevealRound,
          bidQty: next.lastBidQty,
          bidFace: next.lastBidFace,
          actualCount: next.lastActualCount,
          bidderWins: next.lastBidderWins,
          loserSeat: next.lastLoserSeat,
          revealed,
        },
      });
    }

    // Round start: first live snapshot of a round (roll callback lands and InRound begins).
    if (
      next.status === STATUS.IN_ROUND &&
      (prev.status !== STATUS.IN_ROUND || next.round > prev.round)
    ) {
      let totalDice = 0;
      for (let s = 0; s < Math.min(6, next.playerCount); s++) {
        if (next.active[s]) totalDice += next.diceCount[s] ?? 0;
      }
      pushEvent(entry, {
        type: "round_start",
        round: next.round,
        seat: null,
        summary: `Round ${next.round} began — ${totalDice} dice in play, seat ${next.turnSeat + 1} to act`,
        data: { round: next.round, totalDice, turnSeat: next.turnSeat, starterSeat: next.starterSeat },
      });
    }

    if (
      next.status === STATUS.AWAITING_ROLL &&
      prev.status !== STATUS.AWAITING_ROLL &&
      !next.vrfPending
    ) {
      pushEvent(entry, {
        type: "roll_requested",
        round: next.round || prev.round,
        seat: null,
        summary: `VRF roll requested for round ${next.round || prev.round}`,
        data: { round: next.round || prev.round },
      });
    }

    // Bid observed (standing bid changed or bids-in-round grew in the same round).
    if (
      next.round === prev.round &&
      next.standingBidQty > 0 &&
      (next.bidsInRound > prev.bidsInRound ||
        next.standingBidQty !== prev.standingBidQty ||
        next.standingBidFace !== prev.standingBidFace ||
        next.bidSeat !== prev.bidSeat)
    ) {
      pushEvent(entry, {
        type: "bid",
        round: next.round,
        seat: next.bidSeat,
        summary: `Seat ${next.bidSeat + 1} (${short(next.players[next.bidSeat] ?? "")}) bid ${next.standingBidQty} × ${next.standingBidFace}`,
        data: {
          round: next.round,
          seat: next.bidSeat,
          quantity: next.standingBidQty,
          face: next.standingBidFace,
          bidsInRound: next.bidsInRound,
        },
      });
    }

    if (next.status === STATUS.FINISHED && prev.status !== STATUS.FINISHED) {
      pushEvent(entry, {
        type: "finished",
        round: next.round,
        seat: next.winnerSeat,
        summary: `Match finished — seat ${next.winnerSeat + 1} (${short(next.players[next.winnerSeat] ?? "")}) wins`,
        data: { winnerSeat: next.winnerSeat, finalRanking: next.finalRanking.slice(0, next.rankingLen) },
      });
    }

    if (settled && !entry.prevSettled) {
      const pot = BigInt(next.stake) * BigInt(Math.max(1, next.playerCount));
      const fee = (pot * BigInt(next.feeBps)) / 10_000n;
      const net = pot - fee;
      const totalPaidOut = vault?.totalPaidOut ?? pot.toString();
      pushEvent(entry, {
        type: "settled",
        round: next.round,
        seat: next.winnerSeat,
        summary: `Vault settled — ${Number(totalPaidOut) / 1e9} SOL distributed (winner net ${Number(net) / 1e9} SOL + fee ${Number(fee) / 1e9} SOL) to seat ${next.winnerSeat + 1}`,
        data: {
          winnerSeat: next.winnerSeat,
          pot: pot.toString(),
          fee: fee.toString(),
          net: net.toString(),
          totalPaidOut: String(totalPaidOut),
          winner: next.players[next.winnerSeat] ?? "",
        },
      });
    }
  }

  async function pollOnce(): Promise<void> {
    if (polling || stopped) return;
    polling = true;
    try {
      const cfgInfo = await connection.getAccountInfo(configPda(), "confirmed");
      if (!cfgInfo || cfgInfo.data.length < 8) throw new Error("Config account not initialized on devnet");
      config = normalizeConfig(decodeAccount<RawConfig>("Config", Buffer.from(cfgInfo.data)));
      const nextId = Number(config.nextMatchId);
      if (!Number.isFinite(nextId) || nextId <= 0) {
        lastPollOk = true;
        lastPollAt = Date.now();
        return;
      }
      const first = Math.max(0, nextId - MAX_MATCHES);
      const ids: number[] = [];
      for (let id = first; id < nextId; id++) ids.push(id);
      const matchAddrs = ids.map((id) => matchPda(id));
      const vaultAddrs = matchAddrs.map((m) => vaultPda(m));
      const [matchInfos, vaultInfos] = await Promise.all([
        connection.getMultipleAccountsInfo(matchAddrs, "confirmed"),
        connection.getMultipleAccountsInfo(vaultAddrs, "confirmed"),
      ]);

      const decoded: Array<{ id: string; base: PublicMatch; vault: PublicVault | null }> = [];
      for (let i = 0; i < ids.length; i++) {
        const mi = matchInfos[i];
        if (!mi || mi.data.length < 8) continue;
        let base: PublicMatch;
        try {
          base = normalizeMatch(decodeAccount<RawMatch>("Match", Buffer.from(mi.data)));
        } catch {
          continue;
        }
        let vault: PublicVault | null = null;
        const vi = vaultInfos[i];
        if (vi && vi.data.length >= 8) {
          try {
            vault = normalizeVault(decodeAccount<RawVault>("Vault", Buffer.from(vi.data)));
          } catch {
            vault = null;
          }
        }
        decoded.push({ id: String(ids[i]), base, vault });
      }

      // Phase 8: read public base-layer PlayerProfile PDAs for seated wallets (public data only).
      const ZERO_KEY = "11111111111111111111111111111111";
      const seatedOwners = new Set<string>();
      for (const d of decoded) {
        for (const p of d.base.players ?? []) {
          if (p && p !== ZERO_KEY) seatedOwners.add(p);
        }
      }
      const ownerList = [...seatedOwners];
      const profiles = new Map<string, PublicPlayerProfile | null>();
      if (ownerList.length > 0) {
        const profileAddrs = ownerList.map((o) => profilePda(new PublicKey(o)));
        const profileInfos = await connection.getMultipleAccountsInfo(profileAddrs, "confirmed");
        for (let i = 0; i < ownerList.length; i++) {
          const owner = ownerList[i]!;
          const pi = profileInfos[i];
          if (!pi || pi.data.length < 8) {
            profiles.set(owner, null);
            continue;
          }
          try {
            profiles.set(
              owner,
              normalizePlayerProfile(decodeAccount<any>("PlayerProfile", Buffer.from(pi.data))),
            );
          } catch {
            profiles.set(owner, null);
          }
        }
      }

      // Read the public TEE Match (unauthenticated, HTTP) only for matches whose base Match
      // is delegated (frozen status Delegated..Revealing) and whose Vault is not yet settled.
      const teeCandidates = decoded.filter(
        (d) =>
          !d.vault?.settled &&
          d.base.status >= STATUS.DELEGATED &&
          d.base.status <= STATUS.REVEALING,
      );
      const teeViews = new Map<string, PublicMatch | null>();
      await Promise.all(
        teeCandidates.map(async (d) => {
          try {
            const info = await readTeeAccountUnauth(matchPda(d.id), teeFqdn);
            if (!info || info.data.length < 8) {
              teeViews.set(d.id, null);
              return;
            }
            const tee = normalizeMatch(decodeAccount<RawMatch>("Match", Buffer.from(info.data)));
            teeViews.set(d.id, ER_LIVE_STATUSES.has(tee.status) ? tee : null);
          } catch {
            teeViews.set(d.id, null);
          }
        }),
      );

      const now = Date.now();
      const seenIds = new Set<string>();
      for (const { id, base, vault } of decoded) {
        seenIds.add(id);
        const tee = teeViews.get(id) ?? null;
        const live = tee !== null;
        const effective = tee ?? base;
        const settled = Boolean(vault?.settled) || base.status === STATUS.SETTLED;
        const cleanEffective = sanitizePublicMatch(effective);
        const cosmetics: SeatCosmeticsView[] = [];
        for (let seat = 0; seat < Math.min(6, cleanEffective.playerCount); seat++) {
          const owner = cleanEffective.players[seat] ?? "";
          if (!owner || owner === ZERO_KEY) continue;
          const profile = profiles.get(owner) ?? null;
          cosmetics.push({
            seat,
            owner,
            cup: profile?.equippedCup ?? null,
            dice: profile?.equippedDice ?? null,
          });
        }
        const view: IndexedMatchView = {
          ...cleanEffective,
          address: matchPda(id).toBase58(),
          vaultAddress: vaultPda(matchPda(id)).toBase58(),
          live,
          source: live ? "tee" : "base",
          baseStatus: base.status,
          baseStatusLabel: base.statusLabel,
          settled,
          vault: publicVault(vault),
          cosmetics,
          updatedAt: now,
        };
        let entry = entries.get(id);
        if (!entry) {
          entry = {
            view,
            events: [],
            roundCommitments: new Map(),
            seq: 0,
            prevEffective: null,
            prevSettled: false,
            prevLive: false,
            prevBase: null,
            updatedAt: 0,
          };
          entries.set(id, entry);
        }
        const ZERO_COMMIT = "0".repeat(64);
        if (cleanEffective.round > 0) {
          const activeCommits = cleanEffective.commitments
            .slice(0, Math.max(0, Math.min(6, cleanEffective.playerCount)))
            .filter((c) => c && c !== ZERO_COMMIT);
          if (activeCommits.length > 0 && !entry.roundCommitments.has(cleanEffective.round)) {
            entry.roundCommitments.set(
              cleanEffective.round,
              cleanEffective.commitments.slice(0, Math.max(0, Math.min(6, cleanEffective.playerCount))),
            );
          }
        }
        diffEvents(entry, effective, entry.prevEffective, live, settled, vault);
        const prevKey = JSON.stringify({ ...entry.view, updatedAt: 0 });
        entry.view = view;
        entry.prevEffective = effective;
        entry.prevSettled = settled;
        entry.prevLive = live;
        entry.prevBase = base;
        entry.updatedAt = now;
        const nextKey = JSON.stringify({ ...view, updatedAt: 0 });
        if (prevKey !== nextKey) broadcast(id);
      }
      for (const id of [...entries.keys()]) {
        if (!seenIds.has(id)) entries.delete(id);
      }
      lastPollOk = true;
      lastError = null;
    } catch (e: any) {
      lastError = e?.message ?? String(e);
      const now = Date.now();
      if (now - lastErrorLogAt > 10_000) {
        lastErrorLogAt = now;
        console.warn(`[indexer] poll error: ${lastError}`);
      }
    } finally {
      lastPollAt = Date.now();
      polling = false;
    }
  }

  async function loop() {
    if (stopped) return;
    await pollOnce();
    if (stopped) return;
    timer = setTimeout(() => void loop(), POLL_MS);
  }

  function getEntry(id: string): Entry | null {
    return entries.get(id) ?? null;
  }

  function getMatch(id: string): { ok: true; match: IndexedMatchView } | null {
    const entry = getEntry(id);
    if (!entry) return null;
    return { ok: true, match: entry.view };
  }

  function getEvents(id: string): { ok: true; matchId: string; events: MatchEvent[] } | null {
    const entry = getEntry(id);
    if (!entry) return null;
    return { ok: true, matchId: id, events: entry.events.slice() };
  }

  function getRoundCommitments(id: string): RoundCommitmentSnapshot[] {
    const entry = getEntry(id);
    if (!entry) return [];
    return [...entry.roundCommitments.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([round, commitments]) => ({ round, commitments }));
  }

  function listPayload() {
    const matches = [...entries.values()]
      .map((e) => e.view)
      .sort((a, b) => Number(BigInt(b.matchId) - BigInt(a.matchId)));
    return {
      ok: true,
      updatedAt: lastPollAt,
      pollMs: POLL_MS,
      indexer: { ok: lastPollOk, error: lastError, matches: matches.length },
      config: publicConfig(config),
      liveCount: matches.filter((m) => m.live && !m.settled).length,
      openCount: matches.filter((m) => m.status === STATUS.OPEN && m.playerCount < m.maxPlayers).length,
      matches,
    };
  }

  function subscribe(res: express.Response, matchId: string | null) {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(`retry: 2000\n\n`);
    const initial = matchId !== null ? getMatch(matchId) : listPayload();
    if (initial) res.write(`event: match\ndata: ${JSON.stringify(initial)}\n\n`);
    const heartbeat = setInterval(() => {
      try {
        res.write(`: ping\n\n`);
      } catch {
        // ignore
      }
    }, 15_000);
    const sub: Subscriber = { res, matchId, heartbeat };
    subscribers.add(sub);
    res.on("close", () => {
      clearInterval(heartbeat);
      subscribers.delete(sub);
    });
  }

  const router = express.Router();

  router.get("/", (_req, res) => {
    res.json(listPayload());
  });

  router.get("/stream", (req, res) => {
    subscribe(res, null);
  });

  router.get("/:id", (req, res) => {
    const id = String(req.params.id);
    if (!/^\d{1,20}$/.test(id)) {
      res.status(400).json({ ok: false, error: "match id must be numeric" });
      return;
    }
    const out = getMatch(id);
    if (!out) {
      // Trigger an immediate poll in case the table was just created between polls.
      void pollOnce().then(() => {
        const again = getMatch(id);
        if (again) res.json(again);
        else res.status(404).json({ ok: false, error: `table #${id} is not indexed` });
      });
      return;
    }
    res.json(out);
  });

  router.get("/:id/events", (req, res) => {
    const id = String(req.params.id);
    if (!/^\d{1,20}$/.test(id)) {
      res.status(400).json({ ok: false, error: "match id must be numeric" });
      return;
    }
    const out = getEvents(id);
    if (!out) {
      res.status(404).json({ ok: false, error: `table #${id} is not indexed` });
      return;
    }
    res.json(out);
  });

  router.get("/:id/stream", (req, res) => {
    const id = String(req.params.id);
    if (!/^\d{1,20}$/.test(id) || !getEntry(id)) {
      res.status(404).json({ ok: false, error: `table #${id} is not indexed` });
      return;
    }
    subscribe(res, id);
  });

  function start() {
    stopped = false;
    void loop();
  }

  function stop() {
    stopped = true;
    if (timer) clearTimeout(timer);
    for (const sub of subscribers) {
      clearInterval(sub.heartbeat);
      try {
        sub.res.end();
      } catch {
        // ignore
      }
    }
    subscribers.clear();
  }

  return {
    router,
    start,
    stop,
    pollOnce,
    getMatch,
    getEvents,
    getRoundCommitments,
    listPayload,
    entries,
    get ready() {
      return lastPollOk;
    },
    get lastPollAt() {
      return lastPollAt;
    },
  };
}

export type Indexer = ReturnType<typeof createIndexer>;

function short(address: string): string {
  if (!address) return "—";
  return `${address.slice(0, 4)}…${address.slice(-4)}`;
}

// Keep `sleep` referenced for future backoff use without changing the poll loop contract.
void sleep;
