// Phase 5: the Cupped house bot. The bot hosts a devnet table (seat 0), runs the base-layer
// handshake, creates its own TEE permission, requests VRF rolls, plays its turns through the
// deterministic strategy in @cupped/rules and finalizes the match (scrub + finish_match).
// Docs: docs/ARCHITECTURE.md, docs/MAGICBLOCK_NOTES.md, docs/DECISIONS.md.
import express from "express";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { chooseBotMove, validateBid } from "@cupped/rules";
import {
  DELEGATION_PROGRAM_ID,
  STATUS,
  challengeTx,
  claimTimeoutTx,
  configPda,
  cancelMatchTx,
  createMatchTx,
  decodeAccount,
  delegateHandTx,
  delegateMatchTx,
  describeError,
  errText,
  errorCode,
  finishMatchTx,
  getTeeAuthForKeypair,
  handPda,
  initHandPermissionTx,
  initHandTx,
  isBenignRace,
  isSettledError,
  makeProgram,
  matchPda,
  normalizeConfig,
  normalizeMatch,
  normalizeOwnHand,
  normalizeVault,
  permissionPda,
  placeBidTx,
  readTeeAccountUnauth,
  requestRollTx,
  scrubHandTx,
  startMatchTx,
  totalDiceInPlay,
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
import {
  BOT_KEYPAIR_PATH,
  BOT_MAX_ACTIVE,
  BOT_MIN_RESERVE_LAMPORTS,
  BOT_OPEN_TTL_MS,
  BOT_SECRET_KEY,
  loadOrCreateKeypair,
} from "./config";

const DELEGATION = DELEGATION_PROGRAM_ID.toBase58();
const TICK_MS = 550;
const ER_LIVE_STATUSES = new Set<number>([
  STATUS.DELEGATED,
  STATUS.AWAITING_ROLL,
  STATUS.IN_ROUND,
  STATUS.REVEALING,
  STATUS.FINISHED,
  STATUS.SETTLED,
]);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface BotMoveNote {
  at: string;
  round: number;
  kind: "bid" | "challenge" | "timeout";
  quantity?: number;
  face?: number;
  trueProbability?: number;
  falseProbability?: number;
  note?: string;
}

type BotState = "waiting" | "handshake" | "live" | "finalizing" | "settled" | "cancelled" | "error";

interface BotMatchRecord {
  matchId: string;
  createdAt: number;
  state: BotState;
  moves: BotMoveNote[];
  lastError: string | null;
  winnerSeat: number | null;
  settledAt: number | null;
  done: boolean;
  timer?: ReturnType<typeof setTimeout>;
  // runtime scratch (not exposed)
  teeAuth?: TeeAuth | null;
  teeConn?: Connection;
  teeProgram?: any;
  permReady?: boolean;
  nextPermAt?: number;
  nextRollAt?: number;
  nextSetupAt?: number;
  nextFinalizeAt?: number;
  nextTimeoutAt?: number;
  nextActAt?: number;
  pendingTurnKey?: string | null;
  pendingActAt?: number;
  waitFingerprint?: string | null;
  waitSince?: number;
  lastLoggedError?: string;
  lastLoggedErrorAt?: number;
}

interface BaseSnapshot {
  match: PublicMatch | null;
  vault: PublicVault | null;
  matchOwner: string | null;
}

async function fetchBaseState(connection: Connection, matchId: string): Promise<BaseSnapshot> {
  const match = matchPda(matchId);
  const vault = vaultPda(match);
  const [matchInfo, vaultInfo] = await Promise.all([
    connection.getAccountInfo(match, "confirmed"),
    connection.getAccountInfo(vault, "confirmed"),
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
  };
}

async function fetchConfig(connection: Connection): Promise<PublicConfig> {
  const info = await connection.getAccountInfo(configPda(), "confirmed");
  if (!info) throw new Error("Cupped Config account is not initialized on devnet");
  return normalizeConfig(decodeAccount<RawConfig>("Config", Buffer.from(info.data)));
}

async function fetchTeeMatchPublic(teeFqdn: string, matchId: string): Promise<PublicMatch | null> {
  try {
    const info = await readTeeAccountUnauth(matchPda(matchId), teeFqdn);
    if (!info || info.data.length < 8) return null;
    return normalizeMatch(decodeAccount<RawMatch>("Match", Buffer.from(info.data)));
  } catch {
    return null;
  }
}

async function waitForOwner(
  connection: Connection,
  address: PublicKey,
  owner: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const info = await connection.getAccountInfo(address, "confirmed");
    if (info && info.owner.toBase58() === owner) return;
    await sleep(500);
  }
  throw new Error("The network did not confirm delegation in time — retrying.");
}

function isAlreadyInitialized(e: unknown): boolean {
  return (
    errorCode(e) === "AccountAlreadyInitialized" ||
    /already in use|already initialized|AccountAlreadyInitialized/i.test(errText(e))
  );
}

function looksLikeTeeAuthError(e: unknown): boolean {
  const text = `${errText(e)} ${(e as any)?.status ?? ""} ${(e as any)?.statusCode ?? ""}`;
  return /\b401\b|\b403\b|invalid token|token expired|unauthorized token|jwt|fetch failed|ECONNRESET|socket hang up/i.test(
    text,
  );
}

function looksLikeTurnRace(e: unknown): boolean {
  const text = errText(e);
  const code = errorCode(e) ?? "";
  return (
    isBenignRace(e) ||
    isSettledError(e) ||
    /NotYourTurn|TurnExpired|InvalidStatus|ChallengeNotAllowed|RoundNotStarted|NotInRound/i.test(code) ||
    /not your turn|turn expired|already moved on|InvalidStatus|RoundNotStarted/i.test(text)
  );
}

function fingerprintOf(m: PublicMatch): string {
  return [
    m.status,
    m.round,
    m.turnSeat,
    m.bidsInRound,
    m.standingBidQty,
    m.standingBidFace,
    m.bidSeat,
    m.lastRevealRound,
    m.vrfPending,
  ].join(":");
}

/** Delay before the bot acts so its turns feel deliberate (deterministic, no RNG). */
function thinkDelayMs(m: PublicMatch): number {
  return 380 + ((m.round * 17 + m.bidsInRound * 11 + m.diceCount[0]! * 5) % 480);
}

const round4 = (n: number) => Math.round(n * 10000) / 10000;

export function createBotService(connection: Connection, teeFqdn: string) {
  const bot = loadOrCreateKeypair(BOT_KEYPAIR_PATH, 0o600, BOT_SECRET_KEY);
  const botPubkey = bot.publicKey.toBase58();
  const { program: baseProgram } = makeProgram(connection, bot);
  const records = new Map<string, BotMatchRecord>();
  let stopped = false;
  let createQueue: Promise<unknown> = Promise.resolve();

  function log(rec: Pick<BotMatchRecord, "matchId">, message: string) {
    console.log(`[bot] #${rec.matchId} ${message}`);
  }

  function logError(rec: BotMatchRecord, message: string) {
    const now = Date.now();
    if (rec.lastLoggedError === message && now - (rec.lastLoggedErrorAt ?? 0) < 8000) return;
    rec.lastLoggedError = message;
    rec.lastLoggedErrorAt = now;
    console.warn(`[bot] #${rec.matchId} ${message}`);
  }

  function resetTee(rec: BotMatchRecord) {
    rec.teeAuth = null;
    rec.teeConn = undefined;
    rec.teeProgram = undefined;
  }

  async function ensureTee(rec: BotMatchRecord) {
    if (rec.teeConn && rec.teeProgram) return { conn: rec.teeConn, program: rec.teeProgram };
    const auth = await getTeeAuthForKeypair(bot, teeFqdn);
    const conn = new Connection(auth.endpoint, "confirmed");
    const { program } = makeProgram(conn, bot);
    rec.teeAuth = auth;
    rec.teeConn = conn;
    rec.teeProgram = program;
    return { conn, program };
  }

  function publicView(rec: BotMatchRecord) {
    return {
      matchId: rec.matchId,
      state: rec.state,
      createdAt: rec.createdAt,
      settledAt: rec.settledAt,
      winnerSeat: rec.winnerSeat,
      moveCount: rec.moves.length,
      moves: rec.moves.slice(-40),
      lastError: rec.lastError,
    };
  }

  function pruneRecords() {
    if (records.size <= 60) return;
    for (const [id, rec] of records) {
      if (records.size <= 40) break;
      if (rec.done) records.delete(id);
    }
  }

  function schedule(rec: BotMatchRecord) {
    if (rec.done || stopped) return;
    rec.timer = setTimeout(() => {
      rec.timer = undefined;
      void loop(rec);
    }, TICK_MS);
  }

  async function loop(rec: BotMatchRecord) {
    if (rec.done || stopped) return;
    try {
      await tick(rec);
    } catch (e) {
      rec.lastError = describeError(e);
      logError(rec, `tick error: ${describeError(e)}`);
      if (looksLikeTeeAuthError(e)) resetTee(rec);
    } finally {
      schedule(rec);
    }
  }

  async function tick(rec: BotMatchRecord) {
    const matchId = rec.matchId;
    const now = Date.now();
    const base = await fetchBaseState(connection, matchId);
    if (!base.match) {
      if (now - rec.createdAt > 120_000) {
        rec.state = "error";
        rec.lastError = "match account not found";
        rec.done = true;
        log(rec, "gave up: match account not found");
      }
      return;
    }

    if (base.vault?.settled) {
      rec.winnerSeat = base.match.winnerSeat;
      rec.settledAt = now;
      rec.state = "settled";
      rec.done = true;
      rec.lastError = null;
      log(
        rec,
        `SETTLED — winner seat ${base.match.winnerSeat}, bot moves ${rec.moves.length}, pot ${base.vault.totalPaidOut} lamports distributed`,
      );
      return;
    }
    if (base.match.status === STATUS.CANCELLED) {
      rec.state = "cancelled";
      rec.lastError = null;
      rec.done = true;
      log(rec, "table cancelled");
      return;
    }
    if (Date.now() < (rec.nextActAt ?? 0)) return;

    const tee = await fetchTeeMatchPublic(teeFqdn, matchId);
    const erLive = tee !== null && ER_LIVE_STATUSES.has(tee.status);

    // ------------------------------------------------------------ open table
    if (!erLive && base.match.status === STATUS.OPEN) {
      if (now - rec.createdAt > BOT_OPEN_TTL_MS && base.match.playerCount < base.match.maxPlayers) {
        if (now < (rec.nextSetupAt ?? 0)) return;
        try {
          await cancelMatchTx(baseProgram, { host: bot.publicKey, match: matchPda(matchId) });
          rec.state = "cancelled";
          rec.done = true;
          rec.lastError = null;
          log(rec, "cancelled unjoined table after TTL and refunded stake");
        } catch (e) {
          rec.nextSetupAt = Date.now() + 5000;
          const after = await fetchBaseState(connection, matchId).catch(() => null);
          if (after?.match?.status === STATUS.CANCELLED) {
            rec.state = "cancelled";
            rec.done = true;
          } else {
            rec.lastError = describeError(e);
          }
        }
      } else if (rec.state !== "waiting") {
        rec.state = "waiting";
      }
      return;
    }

    const matchKey = matchPda(matchId);
    const n = base.match.playerCount || base.match.maxPlayers || 2;
    const isHost = base.match.host === botPubkey;

    // ------------------------------------------------------- host handshake
    const needsHandshake =
      !erLive &&
      isHost &&
      base.match.playerCount >= base.match.maxPlayers &&
      base.matchOwner !== DELEGATION &&
      (base.match.status === STATUS.FUNDED || base.match.status === STATUS.DELEGATED);

    if (needsHandshake) {
      if (rec.state !== "handshake") {
        rec.state = "handshake";
        log(rec, `guest joined — hosting handshake for ${n} seats (base status ${base.match.status})`);
      }
      if (now < (rec.nextSetupAt ?? 0)) return;
      try {
        let st = base;
        if (st.match!.status === STATUS.FUNDED) {
          for (let s = 0; s < n; s++) {
            const handAddr = handPda(matchKey, s);
            let info = await connection.getAccountInfo(handAddr, "confirmed");
            if (!info) {
              try {
                await initHandTx(baseProgram, { payer: bot.publicKey, match: matchKey, seat: s });
              } catch (e) {
                if (!isBenignRace(e)) throw e;
              }
              for (let i = 0; i < 10; i++) {
                info = await connection.getAccountInfo(handAddr, "confirmed");
                if (info) break;
                await sleep(400);
              }
              if (!info) throw new Error("Hand account did not appear after init_hand — retrying.");
            }
            if (info.owner.toBase58() !== DELEGATION) {
              try {
                await delegateHandTx(baseProgram, { host: bot.publicKey, match: matchKey, seat: s });
              } catch (e) {
                if (!isBenignRace(e)) throw e;
              }
              await waitForOwner(connection, handAddr, DELEGATION, 45_000);
            }
          }

          st = await fetchBaseState(connection, matchId);
          if (st.matchOwner !== DELEGATION && st.match?.status === STATUS.FUNDED) {
            try {
              await startMatchTx(baseProgram, { host: bot.publicKey, match: matchKey, playerCount: n });
            } catch (e) {
              const after = await fetchBaseState(connection, matchId).catch(() => null);
              if (
                !after ||
                (after.matchOwner !== DELEGATION && after.match?.status !== STATUS.DELEGATED)
              ) {
                throw e;
              }
            }
          }
        }

        st = await fetchBaseState(connection, matchId);
        if (st.matchOwner !== DELEGATION && st.match?.status === STATUS.DELEGATED) {
          try {
            await delegateMatchTx(baseProgram, { host: bot.publicKey, match: matchKey, matchId });
          } catch (e) {
            const after = await fetchBaseState(connection, matchId).catch(() => null);
            if (!after || after.matchOwner !== DELEGATION) throw e;
          }
          await waitForOwner(connection, matchKey, DELEGATION, 45_000);
          log(rec, "hands delegated and match delegated to the Private ER");
        } else if (st.matchOwner !== DELEGATION) {
          rec.nextSetupAt = Date.now() + 1500;
          return;
        }
        rec.lastError = null;
      } catch (e) {
        rec.lastError = describeError(e);
        rec.nextSetupAt = Date.now() + 2500;
        logError(rec, `handshake retry: ${describeError(e)}`);
      }
      return;
    }

    if (!erLive || !tee) {
      if (base.matchOwner === DELEGATION || base.match.status === STATUS.DELEGATED) {
        rec.state = "handshake";
      }
      return;
    }

    // Wait briefly after a successful move for the public TEE snapshot to change.
    if (
      rec.waitFingerprint &&
      rec.waitFingerprint === fingerprintOf(tee) &&
      now - (rec.waitSince ?? 0) < 6500
    ) {
      return;
    }
    if (rec.waitFingerprint && rec.waitFingerprint !== fingerprintOf(tee)) {
      rec.waitFingerprint = null;
    }

    const botSeat = tee.players.slice(0, Math.max(1, tee.playerCount)).indexOf(botPubkey);
    if (botSeat < 0) {
      rec.state = "error";
      rec.lastError = "bot is not seated in its own match";
      rec.done = true;
      return;
    }

    // --------------------------------------------------------- finalization
    if (tee.status === STATUS.FINISHED) {
      if (rec.state !== "finalizing") {
        rec.state = "finalizing";
        log(rec, `match finished — scrubbing hands and submitting finish_match`);
      }
      if (now < (rec.nextFinalizeAt ?? 0)) return;
      try {
        const freshBase = await fetchBaseState(connection, matchId);
        if (freshBase.vault?.settled) return;
        const freshTee = await fetchTeeMatchPublic(teeFqdn, matchId);
        if (!freshTee || freshTee.status !== STATUS.FINISHED) {
          rec.nextFinalizeAt = Date.now() + 1500;
          return;
        }
        const { program } = await ensureTee(rec);
        for (let s = 0; s < freshTee.playerCount; s++) {
          try {
            await scrubHandTx(program, { payer: bot.publicKey, match: matchKey, seat: s });
          } catch (e) {
            if (isSettledError(e)) {
              rec.nextFinalizeAt = Date.now() + 1500;
              return;
            }
            // Concurrent scrub / already closed: finish_match checks authoritatively.
          }
        }
        try {
          await finishMatchTx(program, {
            payer: bot.publicKey,
            match: matchKey,
            config: configPda(),
            players: freshTee.players.slice(0, freshTee.playerCount),
          });
          rec.nextFinalizeAt = Date.now() + 5000;
          rec.lastError = null;
          log(rec, "finish_match submitted (commit-and-undelegate + Magic Action settlement)");
        } catch (e) {
          if (isSettledError(e)) {
            rec.nextFinalizeAt = Date.now() + 1500;
            return;
          }
          const afterBase = await fetchBaseState(connection, matchId).catch(() => null);
          if (afterBase?.vault?.settled) return;
          const stillTee = await fetchTeeMatchPublic(teeFqdn, matchId).catch(() => null);
          if (!stillTee) {
            rec.nextFinalizeAt = Date.now() + 1500;
            return;
          }
          if (looksLikeTeeAuthError(e)) resetTee(rec);
          rec.lastError = describeError(e);
          rec.nextFinalizeAt = Date.now() + 2500;
          logError(rec, `finish retry: ${describeError(e)}`);
        }
      } catch (e) {
        if (looksLikeTeeAuthError(e)) resetTee(rec);
        rec.lastError = describeError(e);
        rec.nextFinalizeAt = Date.now() + 2000;
        logError(rec, `finalize error: ${describeError(e)}`);
      }
      return;
    }

    if (rec.state !== "live" && rec.state !== "finalizing") {
      rec.state = "live";
      log(rec, `live on Private ER (status ${tee.status}, round ${tee.round})`);
    }

    // ------------------------------------------- per-seat TEE permission
    const needsPermission =
      tee.status === STATUS.DELEGATED ||
      tee.status === STATUS.AWAITING_ROLL ||
      tee.status === STATUS.IN_ROUND;
    if (needsPermission && !rec.permReady) {
      if (now < (rec.nextPermAt ?? 0)) return;
      try {
        const { conn, program } = await ensureTee(rec);
        const permAddr = permissionPda(handPda(matchKey, botSeat));
        const permInfo = await conn.getAccountInfo(permAddr, "confirmed").catch(() => null);
        if (!permInfo) {
          try {
            await initHandPermissionTx(program, {
              owner: bot.publicKey,
              match: matchKey,
              seat: botSeat,
            });
          } catch (e) {
            if (!isAlreadyInitialized(e)) throw e;
          }
        }
        rec.permReady = true;
        rec.lastError = null;
        log(rec, `owner-only permission ready (seat ${botSeat})`);
      } catch (e) {
        if (looksLikeTeeAuthError(e)) resetTee(rec);
        rec.lastError = describeError(e);
        rec.nextPermAt = Date.now() + 1200;
        logError(rec, `permission retry: ${describeError(e)}`);
      }
      return;
    }

    // ------------------------------------------------------------- VRF roll
    if (
      rec.permReady &&
      (tee.status === STATUS.DELEGATED || tee.status === STATUS.AWAITING_ROLL) &&
      !tee.vrfPending
    ) {
      if (now < (rec.nextRollAt ?? 0)) return;
      try {
        const { program } = await ensureTee(rec);
        await requestRollTx(program, {
          payer: bot.publicKey,
          match: matchKey,
          playerCount: tee.playerCount,
        });
        rec.nextRollAt = Date.now() + 700;
        rec.lastError = null;
      } catch (e) {
        // Usually the guest's permission is not ready yet, or a roll is already in flight.
        rec.nextRollAt = Date.now() + 1100;
        if (looksLikeTeeAuthError(e)) resetTee(rec);
      }
      return;
    }

    // --------------------------------------------------------------- turn
    if (tee.status !== STATUS.IN_ROUND) return;

    const nowSec = Math.floor(Date.now() / 1000);
    if (tee.turnSeat !== botSeat) {
      // Opponent's clock ran out: claim the timeout after a short grace period.
      if (tee.turnDeadline > 0 && nowSec >= tee.turnDeadline + 2) {
        if (now < (rec.nextTimeoutAt ?? 0)) return;
        rec.nextTimeoutAt = Date.now() + 1600;
        try {
          const { program } = await ensureTee(rec);
          await claimTimeoutTx(program, { caller: bot.publicKey, match: matchKey });
          rec.moves.push({
            at: new Date().toISOString(),
            round: tee.round,
            kind: "timeout",
            note: `claimed timeout on seat ${tee.turnSeat}`,
          });
          rec.lastError = null;
          log(rec, `round ${tee.round}: claimed timeout on seat ${tee.turnSeat}`);
          rec.waitFingerprint = fingerprintOf(tee);
          rec.waitSince = Date.now();
        } catch (e) {
          if (!looksLikeTurnRace(e)) {
            if (looksLikeTeeAuthError(e)) resetTee(rec);
            rec.lastError = describeError(e);
            logError(rec, `timeout claim retry: ${describeError(e)}`);
          }
        }
      }
      rec.pendingTurnKey = null;
      return;
    }

    if (tee.turnDeadline > 0 && nowSec >= tee.turnDeadline + 1) {
      // Bot's own clock expired (rare): claim the timeout to keep the match moving.
      if (now < (rec.nextTimeoutAt ?? 0)) return;
      rec.nextTimeoutAt = Date.now() + 1600;
      try {
        const { program } = await ensureTee(rec);
        await claimTimeoutTx(program, { caller: bot.publicKey, match: matchKey });
        rec.moves.push({
          at: new Date().toISOString(),
          round: tee.round,
          kind: "timeout",
          note: "claimed own expired clock",
        });
        rec.pendingTurnKey = null;
        rec.waitFingerprint = fingerprintOf(tee);
        rec.waitSince = Date.now();
      } catch (e) {
        if (looksLikeTeeAuthError(e)) resetTee(rec);
        rec.lastError = describeError(e);
      }
      return;
    }

    const turnKey = `${tee.round}:${tee.bidsInRound}:${tee.turnSeat}:${tee.turnDeadline}`;
    if (rec.pendingTurnKey !== turnKey) {
      rec.pendingTurnKey = turnKey;
      rec.pendingActAt = Date.now() + thinkDelayMs(tee);
    }
    if (Date.now() < (rec.pendingActAt ?? 0)) return;

    let conn: Connection;
    let program: any;
    try {
      const client = await ensureTee(rec);
      conn = client.conn;
      program = client.program;
    } catch (e) {
      if (looksLikeTeeAuthError(e)) resetTee(rec);
      rec.lastError = describeError(e);
      rec.pendingActAt = Date.now() + 900;
      return;
    }

    let hand: OwnHand | null = null;
    try {
      const info = await conn.getAccountInfo(handPda(matchKey, botSeat), "confirmed");
      if (info && info.data.length >= 8) {
        hand = normalizeOwnHand(decodeAccount<any>("Hand", Buffer.from(info.data)), tee.diceCount[botSeat] ?? 0);
      }
    } catch (e) {
      if (looksLikeTeeAuthError(e)) resetTee(rec);
      rec.pendingActAt = Date.now() + 450;
      return;
    }
    if (!hand || hand.round !== tee.round || hand.activeDice.length !== (tee.diceCount[botSeat] ?? 0)) {
      // Hand not rolled for this round yet (or stale) — check again shortly.
      rec.pendingActAt = Date.now() + 350;
      return;
    }

    const total = totalDiceInPlay(tee);
    const standingBid =
      tee.standingBidQty > 0 ? { quantity: tee.standingBidQty, face: tee.standingBidFace } : null;
    let move;
    try {
      move = chooseBotMove({
        ownDice: hand.activeDice,
        totalDiceInPlay: total,
        standingBid,
        bidSeat: standingBid ? tee.bidSeat : null,
        mySeat: botSeat,
      });
    } catch (e) {
      rec.lastError = `strategy error: ${describeError(e)}`;
      rec.pendingActAt = Date.now() + 800;
      logError(rec, `strategy error: ${describeError(e)}`);
      return;
    }

    if (move.kind === "challenge") {
      if (!standingBid) {
        rec.pendingTurnKey = null;
        return;
      }
      try {
        await challengeTx(program, {
          player: bot.publicKey,
          match: matchKey,
          playerCount: tee.playerCount,
        });
        rec.moves.push({
          at: new Date().toISOString(),
          round: tee.round,
          kind: "challenge",
          quantity: standingBid.quantity,
          face: standingBid.face,
          falseProbability: round4(move.falseProbability),
        });
        rec.pendingTurnKey = null;
        rec.waitFingerprint = fingerprintOf(tee);
        rec.waitSince = Date.now();
        rec.lastError = null;
        log(
          rec,
          `round ${tee.round}: challenges ${standingBid.quantity}x${standingBid.face} (pFalse ${move.falseProbability.toFixed(2)}, own [${hand.activeDice.join(",")}])`,
        );
      } catch (e) {
        handleMoveError(rec, e, now, `challenge ${standingBid.quantity}x${standingBid.face}`);
      }
      return;
    }

    const check = validateBid(move.bid, total, standingBid);
    if (!check.ok) {
      rec.lastError = `strategy produced an illegal bid: ${move.bid.quantity}x${move.bid.face}`;
      rec.pendingTurnKey = null;
      rec.pendingActAt = Date.now() + 500;
      return;
    }
    try {
      await placeBidTx(program, {
        player: bot.publicKey,
        match: matchKey,
        quantity: move.bid.quantity,
        face: move.bid.face,
      });
      rec.moves.push({
        at: new Date().toISOString(),
        round: tee.round,
        kind: "bid",
        quantity: move.bid.quantity,
        face: move.bid.face,
        trueProbability: round4(move.trueProbability),
      });
      rec.pendingTurnKey = null;
      rec.waitFingerprint = fingerprintOf(tee);
      rec.waitSince = Date.now();
      rec.lastError = null;
      log(
        rec,
        `round ${tee.round}: bids ${move.bid.quantity}x${move.bid.face} (pTrue ${move.trueProbability.toFixed(2)}, own [${hand.activeDice.join(",")}], standing ${standingBid ? `${standingBid.quantity}x${standingBid.face}` : "none"})`,
      );
    } catch (e) {
      handleMoveError(rec, e, now, `bid ${move.bid.quantity}x${move.bid.face}`);
    }
  }

  function handleMoveError(rec: BotMatchRecord, e: unknown, now: number, what: string) {
    rec.pendingTurnKey = null;
    if (looksLikeTurnRace(e)) {
      // The table moved on (e.g. stale snapshot or duplicate submission) — re-read next tick.
      rec.pendingActAt = now + 450;
      return;
    }
    if (looksLikeTeeAuthError(e)) resetTee(rec);
    rec.pendingActAt = now + 1000;
    rec.lastError = describeError(e);
    logError(rec, `move error (${what}): ${describeError(e)}`);
  }

  // -------------------------------------------------------------- creation
  function withCreateLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = createQueue.then(fn, fn);
    createQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function createChallenge(rawStakeLamports?: string): Promise<{
    matchId: string;
    stake: string;
    host: string;
    bot: string;
    createSig: string;
  }> {
    return withCreateLock(async () => {
      const config = await fetchConfig(connection);
      const stake =
        rawStakeLamports !== undefined && rawStakeLamports !== ""
          ? BigInt(rawStakeLamports)
          : BigInt(config.minStake);
      if (stake < BigInt(config.minStake) || stake > BigInt(config.maxStake)) {
        throw new HttpError(
          400,
          `stake must be between ${config.minStake} and ${config.maxStake} lamports`,
        );
      }
      const activeCount = [...records.values()].filter((r) => !r.done).length;
      if (activeCount >= BOT_MAX_ACTIVE) {
        throw new HttpError(429, "the bot is busy at other tables — try again in a minute");
      }
      const balance = BigInt(await connection.getBalance(bot.publicKey, "confirmed"));
      if (balance < stake + BOT_MIN_RESERVE_LAMPORTS) {
        throw new HttpError(
          503,
          `bot bankroll is low (${(Number(balance) / 1e9).toFixed(3)} SOL) — run \`npm run faucet:topup\``,
        );
      }
      let lastErr: unknown = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const cfg = attempt === 0 ? config : await fetchConfig(connection);
          const matchId = cfg.nextMatchId;
          const { sig } = await createMatchTx(baseProgram, {
            host: bot.publicKey,
            config: configPda(),
            matchId,
            stake,
            maxPlayers: 2,
            payoutMode: 0,
          });
          const rec: BotMatchRecord = {
            matchId,
            createdAt: Date.now(),
            state: "waiting",
            moves: [],
            lastError: null,
            winnerSeat: null,
            settledAt: null,
            done: false,
          };
          records.set(matchId, rec);
          pruneRecords();
          log(rec, `opened table for a human challenger (stake ${stake} lamports, create sig ${sig})`);
          schedule(rec);
          return {
            matchId,
            stake: stake.toString(),
            host: botPubkey,
            bot: botPubkey,
            createSig: sig,
          };
        } catch (e) {
          lastErr = e;
          if (attempt < 2) await sleep(800);
        }
      }
      throw new HttpError(502, `could not open a bot table: ${describeError(lastErr)}`);
    });
  }

  const router = express.Router();

  router.get("/info", async (_req, res) => {
    try {
      const balance = await connection.getBalance(bot.publicKey, "confirmed");
      const all = [...records.values()];
      res.json({
        ok: true,
        bot: botPubkey,
        network: "devnet",
        balanceLamports: String(balance),
        teeFqdn,
        active: all.filter((r) => !r.done).map(publicView),
        recent: all
          .filter((r) => r.done)
          .slice(-8)
          .reverse()
          .map(publicView),
      });
    } catch (e: any) {
      res.status(500).json({ ok: false, error: e?.message ?? String(e) });
    }
  });

  router.post("/challenge", async (req, res) => {
    try {
      const raw = req.body?.stakeLamports;
      let stake: string | undefined;
      if (raw !== undefined && raw !== null) {
        stake = String(raw);
        if (!/^\d{1,18}$/.test(stake)) {
          res.status(400).json({ ok: false, error: "stakeLamports must be a positive integer string" });
          return;
        }
      }
      const created = await createChallenge(stake);
      res.json({ ok: true, ...created });
    } catch (e: any) {
      const status = e instanceof HttpError ? e.status : 500;
      res.status(status).json({ ok: false, error: e?.message ?? String(e) });
    }
  });

  return {
    router,
    pubkey: botPubkey,
    keypair: bot,
    records,
    createChallenge,
    stop() {
      stopped = true;
      for (const rec of records.values()) {
        if (rec.timer) clearTimeout(rec.timer);
      }
    },
  };
}

export type BotService = ReturnType<typeof createBotService>;
