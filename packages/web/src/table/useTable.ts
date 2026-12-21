import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Keypair } from "@solana/web3.js";
import {
  DELEGATION_PROGRAM_ID,
  STATUS,
  cancelMatchTx,
  challengeTx,
  claimTimeoutTx,
  configPda,
  delegateHandTx,
  delegateMatchTx,
  describeError,
  finishMatchTx,
  handPda,
  initHandPermissionTx,
  initHandTx,
  isBenignRace,
  isSettledError,
  joinMatchTx,
  makeProgram,
  matchPda,
  placeBidTx,
  requestRollTx,
  scrubHandTx,
  startMatchTx,
  type OwnHand,
  type PublicMatch,
} from "@cupped/sdk";
import {
  baseConnection,
  fetchBaseMatchState,
  fetchOwnHand,
  fetchTeeMatchPublic,
  findSettlementTx,
  getTeeClient,
  type BaseMatchState,
  type SettlementDetails,
} from "../lib/chain";
import {
  bidIsValid,
  liveMatchOf,
  mySeatOf,
  roleOf,
  setKnownBotAddress,
  showdownFromMatch,
  type Role,
  type ShowdownInfo,
} from "../lib/match";
import { fetchBotAddress } from "../lib/bot";
import { rememberTable } from "../lib/recent";
import { useSession } from "../state/SessionContext";
import { useToast } from "../state/ToastContext";

const DELEGATION = DELEGATION_PROGRAM_ID.toBase58();
const POLL_MS = 700;
const ER_LIVE_STATUSES = new Set<number>([
  STATUS.DELEGATED,
  STATUS.AWAITING_ROLL,
  STATUS.IN_ROUND,
  STATUS.REVEALING,
  STATUS.FINISHED,
  STATUS.SETTLED,
]);

const sleep = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

export type PendingMove =
  | { kind: "bid"; quantity: number; face: number; at: number }
  | { kind: "challenge"; at: number }
  | { kind: "timeout"; at: number };

async function waitForOwner(address: Parameters<typeof baseConnection.getAccountInfo>[0], owner: string, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const info = await baseConnection.getAccountInfo(address, "confirmed");
    if (info && info.owner.toBase58() === owner) return;
    await sleep(500);
  }
  throw new Error("The network did not confirm the delegation in time — retrying.");
}

export interface TableController {
  loaded: boolean;
  notFound: boolean;
  loadError: string | null;
  base: BaseMatchState | null;
  tee: PublicMatch | null;
  live: PublicMatch | null;
  settled: boolean;
  settlement: SettlementDetails | null;
  seat: number | null;
  role: Role;
  handDice: number[] | null;
  handPending: boolean;
  pending: PendingMove | null;
  showdown: ShowdownInfo | null;
  setupStage: number;
  setupError: string | null;
  finalizeNote: string | null;
  turnRemaining: number | null;
  expired: boolean;
  joining: boolean;
  cancelling: boolean;
  joinTable: () => Promise<void>;
  cancelOpenTable: () => Promise<void>;
  placeBid: (quantity: number, face: number) => Promise<void>;
  challenge: () => Promise<void>;
  claimTimeout: () => Promise<void>;
  dismissShowdown: () => void;
  refresh: () => Promise<void>;
}

export function useTable(matchId: string): TableController {
  const { keypair, address, ensureFunded } = useSession();
  const toast = useToast();

  const mountedRef = useRef(true);
  const pollBusyRef = useRef(false);
  const [snap, setSnap] = useState<{ base: BaseMatchState | null; tee: PublicMatch | null; loaded: boolean }>({
    base: null,
    tee: null,
    loaded: false,
  });
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [joining, setJoining] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [botResolved, setBotResolved] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void fetchBotAddress()
      .then((addr) => {
        if (cancelled) return;
        setKnownBotAddress(addr);
        setBotResolved(true);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const baseMatch = snap.base?.match ?? null;
  const tee = snap.tee;
  const live = useMemo(() => liveMatchOf(baseMatch, tee), [baseMatch, tee]);
  const seat = useMemo(() => mySeatOf(live, address), [live, address]);
  const role = useMemo(() => roleOf(live, address), [live, address]);
  const baseSettled = snap.base?.vault?.settled === true;
  const delegationOwner = DELEGATION;

  // ------------------------------------------------------------------ polling
  const pollOnce = useCallback(async () => {
    if (pollBusyRef.current) return;
    pollBusyRef.current = true;
    try {
      const [base, teeMatch] = await Promise.all([
        fetchBaseMatchState(matchId),
        fetchTeeMatchPublic(matchId),
      ]);
      if (mountedRef.current) {
        setSnap({ base, tee: teeMatch, loaded: true });
        setLoadError(null);
      }
    } catch (e) {
      if (mountedRef.current) {
        setLoadError(describeError(e));
        setSnap((s) => (s.loaded ? s : { ...s, loaded: true }));
      }
    } finally {
      pollBusyRef.current = false;
    }
  }, [matchId]);

  const refresh = useCallback(async () => {
    setTick((t) => t + 1);
    await pollOnce();
  }, [pollOnce]);

  useEffect(() => {
    mountedRef.current = true;
    let stopped = false;
    let timer = 0;
    const loop = async () => {
      if (stopped) return;
      await pollOnce();
      if (!stopped) timer = window.setTimeout(loop, POLL_MS);
    };
    void loop();
    return () => {
      stopped = true;
      mountedRef.current = false;
      window.clearTimeout(timer);
    };
  }, [pollOnce]);

  // ------------------------------------------------------------- clock/timer
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [clockOffset, setClockOffset] = useState(0);
  useEffect(() => {
    const t = window.setInterval(() => setNowMs(Date.now()), 400);
    return () => window.clearInterval(t);
  }, []);

  const liveStatus = live?.status ?? null;
  const liveRound = live?.round ?? 0;
  const liveDeadline = live?.turnDeadline ?? 0;
  const liveTurnSeconds = live?.turnSeconds ?? 20;
  const roundTrackRef = useRef<{ status: number; round: number } | null>(null);
  useEffect(() => {
    if (liveStatus === null) return;
    const prev = roundTrackRef.current;
    roundTrackRef.current = { status: liveStatus, round: liveRound };
    if (liveStatus === STATUS.IN_ROUND && prev !== null) {
      const enteredNewRound = prev.status !== STATUS.IN_ROUND || prev.round !== liveRound;
      if (enteredNewRound && liveDeadline > 0) {
        setClockOffset(liveDeadline - liveTurnSeconds - Math.floor(Date.now() / 1000));
      }
    }
  }, [liveStatus, liveRound, liveDeadline, liveTurnSeconds]);

  const turnRemaining =
    live && live.status === STATUS.IN_ROUND && live.turnDeadline > 0
      ? Math.max(0, live.turnDeadline - (nowMs / 1000 + clockOffset))
      : null;
  const expired = turnRemaining !== null && turnRemaining <= 0;

  const latestRef = useRef({ live, seat, expired, keypair });
  latestRef.current = { live, seat, expired, keypair };

  // ------------------------------------------------------------- own hand read
  const handEnabled =
    live !== null &&
    seat !== null &&
    live.status === STATUS.IN_ROUND &&
    Boolean(live.active[seat]) &&
    (live.diceCount[seat] ?? 0) > 0;
  const desiredHandKey = handEnabled
    ? `${matchId}:${seat}:${live!.round}:${live!.diceCount[seat!] ?? 0}`
    : null;
  const handKeyRef = useRef<string | null>(null);
  const handBusyRef = useRef(false);
  const handNextAtRef = useRef(0);
  const [hand, setHand] = useState<(OwnHand & { key: string }) | null>(null);

  useEffect(() => {
    if (!desiredHandKey || seat === null) {
      handKeyRef.current = null;
      handNextAtRef.current = 0;
      return;
    }
    if (handKeyRef.current === desiredHandKey) return;
    if (handBusyRef.current || Date.now() < handNextAtRef.current) return;
    const fetchSeat = seat;
    const diceCount = live?.diceCount[seat] ?? 0;
    const wantRound = live?.round ?? -1;
    const key = desiredHandKey;
    handBusyRef.current = true;
    void (async () => {
      try {
        const own = await fetchOwnHand(keypair, matchId, fetchSeat, diceCount);
        const latest = latestRef.current.live;
        if (
          mountedRef.current &&
          latest &&
          latest.status === STATUS.IN_ROUND &&
          latest.round === wantRound &&
          own.round === wantRound
        ) {
          handKeyRef.current = key;
          setHand({ ...own, key });
        } else {
          handNextAtRef.current = Date.now() + 150;
        }
      } catch {
        handNextAtRef.current = Date.now() + 900;
      } finally {
        handBusyRef.current = false;
      }
    })();
  }, [desiredHandKey, snap, seat, keypair, matchId, tick]);

  const handDice =
    hand && desiredHandKey && hand.key === desiredHandKey ? hand.activeDice : null;
  const handPending = handEnabled && handDice === null;

  // ---------------------------------------- ER-local permission (owner-only)
  const permKeyRef = useRef<string | null>(null);
  const permBusyRef = useRef(false);
  const permNextAtRef = useRef(0);
  const permAllowed =
    tee !== null &&
    seat !== null &&
    (tee.status === STATUS.DELEGATED ||
      tee.status === STATUS.AWAITING_ROLL ||
      tee.status === STATUS.IN_ROUND);
  const permKey = permAllowed ? `${matchId}:${seat}` : null;

  useEffect(() => {
    if (!permKey || seat === null) return;
    if (permKeyRef.current === permKey) return;
    if (permBusyRef.current || Date.now() < permNextAtRef.current) return;
    const mySeat = seat;
    permBusyRef.current = true;
    void (async () => {
      try {
        const client = await getTeeClient(keypair);
        await initHandPermissionTx(client.program, {
          owner: keypair.publicKey,
          match: matchPda(matchId),
          seat: mySeat,
        });
        permKeyRef.current = permKey;
        permNextAtRef.current = 0;
      } catch {
        permNextAtRef.current = Date.now() + 900;
      } finally {
        permBusyRef.current = false;
      }
    })();
  }, [permKey, seat, keypair, matchId, snap, tick]);

  // -------------------------------------------------- host base-layer setup
  const [hostStage, setHostStage] = useState(0);
  const [setupError, setSetupError] = useState<string | null>(null);
  const setupBusyRef = useRef(false);
  const setupNextAtRef = useRef(0);
  const setupDoneRef = useRef(false);

  const runBaseSetup = useCallback(async (playerCount: number): Promise<boolean> => {
    const { program } = makeProgram(baseConnection, keypair);
    const match = matchPda(matchId);
    setSetupError(null);
    let st = await fetchBaseMatchState(matchId);
    if (!st.match) return false;
    const alreadyDelegated = st.matchOwner === delegationOwner;
    const n = st.match.playerCount || playerCount || 2;

    if (!alreadyDelegated) {
      const bm = st.match;
      // Resume-safe handshake: after start_match the base Match sits at status DELEGATED (2)
      // until delegate_match lands, so a retry after a transient RPC lag must continue there
      // rather than treating anything other than Funded as "nothing to do".
      if (bm.status !== STATUS.FUNDED && bm.status !== STATUS.DELEGATED) return false;

      if (bm.status === STATUS.FUNDED) {
        setHostStage(2);
        for (let s = 0; s < n; s++) {
          const handAddr = handPda(match, s);
          let info = await baseConnection.getAccountInfo(handAddr, "confirmed");
          if (!info) {
            try {
              await initHandTx(program, { payer: keypair.publicKey, match, seat: s });
            } catch (e) {
              if (!isBenignRace(e)) throw e;
            }
            info = await baseConnection.getAccountInfo(handAddr, "confirmed");
            if (!info) throw new Error("A hand account did not appear after init_hand — retrying.");
          }
          if (info.owner.toBase58() !== delegationOwner) {
            try {
              await delegateHandTx(program, { host: keypair.publicKey, match, seat: s });
            } catch (e) {
              if (!isBenignRace(e)) throw e;
            }
            await waitForOwner(handAddr, delegationOwner, 45_000);
          }
        }

        setHostStage(3);
        st = await fetchBaseMatchState(matchId);
        if (st.matchOwner !== delegationOwner && st.match?.status === STATUS.FUNDED) {
          try {
            await startMatchTx(program, { host: keypair.publicKey, match, playerCount: n });
          } catch (e) {
            const after = await fetchBaseMatchState(matchId).catch(() => null);
            if (!after || after.matchOwner !== delegationOwner) throw e;
          }
        }
      }

      setHostStage(4);
      st = await fetchBaseMatchState(matchId);
      if (st.matchOwner !== delegationOwner && st.match?.status === STATUS.DELEGATED) {
        try {
          await delegateMatchTx(program, { host: keypair.publicKey, match, matchId });
        } catch (e) {
          const after = await fetchBaseMatchState(matchId).catch(() => null);
          if (!after || after.matchOwner !== delegationOwner) throw e;
        }
        await waitForOwner(match, delegationOwner, 45_000);
      } else if (st.matchOwner !== delegationOwner) {
        // start_match (or an earlier step) has not shown up in our RPC view yet — retry shortly.
        return false;
      }
    } else {
      setHostStage(4);
    }

    // Wait for the Private ER to serve the live Match.
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
      const served = await fetchTeeMatchPublic(matchId);
      if (served && ER_LIVE_STATUSES.has(served.status)) return true;
      await sleep(600);
    }
    throw new Error("The Private ER has not picked up the table yet — still waiting.");
  }, [keypair, matchId, delegationOwner]);

  useEffect(() => {
    // The TEE RPC mirrors non-delegated base accounts (Open, Funded), so only an ER-live
    // status proves the handshake already ran; otherwise the host still has work to do.
    if (tee && ER_LIVE_STATUSES.has(tee.status)) {
      setupDoneRef.current = true;
      return;
    }
    if (!snap.base || !snap.base.match || role !== "host" || setupDoneRef.current) return;
    const bm = snap.base.match;
    if (bm.playerCount < bm.maxPlayers) return;
    if (bm.status !== STATUS.FUNDED && bm.status !== STATUS.DELEGATED) return;
    if (setupBusyRef.current || Date.now() < setupNextAtRef.current) return;
    setupBusyRef.current = true;
    void (async () => {
      try {
        const complete = await runBaseSetup(bm.playerCount);
        if (complete) {
          setupDoneRef.current = true;
          setSetupError(null);
        } else {
          setupNextAtRef.current = Date.now() + 2000;
        }
      } catch (e) {
        setSetupError(describeError(e));
        setupNextAtRef.current = Date.now() + 2500;
      } finally {
        setupBusyRef.current = false;
        if (mountedRef.current) setTick((t) => t + 1);
      }
    })();
  }, [snap, role, tee, runBaseSetup, tick]);

  // --------------------------------------------------------- VRF roll driver
  const rollBusyRef = useRef(false);
  const rollNextAtRef = useRef(0);
  const preRollObservedRef = useRef<{ key: string; at: number } | null>(null);

  useEffect(() => {
    if (!tee || seat === null) {
      preRollObservedRef.current = null;
      return;
    }
    const preRoll =
      (tee.status === STATUS.DELEGATED || tee.status === STATUS.AWAITING_ROLL) && !tee.vrfPending;
    if (!preRoll) {
      preRollObservedRef.current = null;
      return;
    }
    const preKey = `${tee.status}:${tee.round}`;
    if (preRollObservedRef.current?.key !== preKey) {
      preRollObservedRef.current = { key: preKey, at: Date.now() };
    }
    const observedAt = preRollObservedRef.current.at;
    // Each owner creates their own permission; wait for ours before asking for a roll.
    if (permKeyRef.current !== `${matchId}:${seat}`) return;
    // The host drives rolls immediately; the guest takes over after a grace period if the
    // host tab is gone. request_roll is safe to retry: failures cost nothing and VrfPending
    // is handled by the on-chain retry window.
    if (role !== "host" && Date.now() - observedAt < 3000) return;
    if (rollBusyRef.current || Date.now() < rollNextAtRef.current) return;
    const playerCount = tee.playerCount;
    rollBusyRef.current = true;
    void (async () => {
      try {
        const client = await getTeeClient(keypair);
        await requestRollTx(client.program, {
          payer: keypair.publicKey,
          match: matchPda(matchId),
          playerCount,
        });
        rollNextAtRef.current = Date.now() + 850;
        setTick((t) => t + 1);
      } catch {
        // Usually means the other player's permission is not ready yet, or a roll is already
        // pending. Retry quietly.
        rollNextAtRef.current = Date.now() + 1250;
      } finally {
        rollBusyRef.current = false;
      }
    })();
  }, [tee, seat, role, permKey, keypair, matchId, snap, tick]);

  // -------------------------------------------- finalize at Finished (TEE->base)
  const [finalizeNote, setFinalizeNote] = useState<string | null>(null);
  const finalizeBusyRef = useRef(false);
  const finalizeNextAtRef = useRef(0);
  const finishedSeenRef = useRef<number | null>(null);

  const isFinishedVisible = live !== null && (live.status === STATUS.FINISHED || live.status === STATUS.SETTLED);

  useEffect(() => {
    if (!isFinishedVisible) {
      finishedSeenRef.current = null;
      return;
    }
    if (finishedSeenRef.current === null) finishedSeenRef.current = Date.now();
    if (baseSettled) {
      setFinalizeNote(null);
      return;
    }
    if (!tee || !live || live.status !== STATUS.FINISHED) return;
    if (seat === null) return;
    const now = Date.now();
    // Host finalizes immediately. The guest only steps in if the host's tab has not settled
    // the match after a grace period (or the host is gone).
    const grace = role === "host" ? 150 : 6000;
    if (now < finishedSeenRef.current + grace) return;
    if (finalizeBusyRef.current || now < finalizeNextAtRef.current) return;
    finalizeBusyRef.current = true;
    void (async () => {
      try {
        const [freshBase, freshTee] = await Promise.all([
          fetchBaseMatchState(matchId).catch(() => null),
          fetchTeeMatchPublic(matchId),
        ]);
        if (freshBase?.vault?.settled) {
          finalizeNextAtRef.current = 0;
          return;
        }
        if (!freshTee || freshTee.status !== STATUS.FINISHED) {
          // Commit-and-undelegate is already in flight (or done); base settlement follows.
          finalizeNextAtRef.current = Date.now() + 1500;
          return;
        }
        const client = await getTeeClient(keypair);
        const match = matchPda(matchId);
        const n = freshTee.playerCount;
        for (let s = 0; s < n; s++) {
          try {
            await scrubHandTx(client.program, {
              payer: keypair.publicKey,
              match,
              seat: s,
            });
          } catch (e) {
            if (isSettledError(e)) return;
            // A concurrent scrub by the other player may have closed the permission first.
            // Keep going: finish_match checks every hand and permission authoritatively.
          }
        }
        try {
          await finishMatchTx(client.program, {
            payer: keypair.publicKey,
            match,
            config: configPda(),
            players: freshTee.players.slice(0, n),
          });
          finalizeNextAtRef.current = Date.now() + 6000;
          setFinalizeNote(null);
        } catch (e) {
          if (isSettledError(e)) {
            finalizeNextAtRef.current = Date.now() + 2000;
            return;
          }
          const afterBase = await fetchBaseMatchState(matchId).catch(() => null);
          if (afterBase?.vault?.settled) return;
          const stillTee = await fetchTeeMatchPublic(matchId).catch(() => null);
          if (!stillTee) {
            // Submission actually went through and the commit is on its way.
            finalizeNextAtRef.current = Date.now() + 2000;
            return;
          }
          setFinalizeNote(describeError(e));
          finalizeNextAtRef.current = Date.now() + 2500;
        }
      } catch (e) {
        setFinalizeNote(describeError(e));
        finalizeNextAtRef.current = Date.now() + 2500;
      } finally {
        finalizeBusyRef.current = false;
        if (mountedRef.current) setTick((t) => t + 1);
      }
    })();
  }, [isFinishedVisible, baseSettled, tee, live, seat, role, keypair, matchId, snap, tick]);

  // ------------------------------------------------- settle receipt lookup
  const [settlement, setSettlement] = useState<SettlementDetails | null>(null);
  const settlementBusyRef = useRef(false);
  const settlementDoneRef = useRef(false);
  const settlementNextAtRef = useRef(0);

  useEffect(() => {
    if (!baseSettled || settlementDoneRef.current) return;
    if (settlementBusyRef.current || Date.now() < settlementNextAtRef.current) return;
    settlementBusyRef.current = true;
    void (async () => {
      try {
        const det = await findSettlementTx(matchId);
        if (det && mountedRef.current) {
          settlementDoneRef.current = true;
          setSettlement(det);
        } else {
          settlementNextAtRef.current = Date.now() + 1500;
        }
      } catch {
        settlementNextAtRef.current = Date.now() + 2000;
      } finally {
        settlementBusyRef.current = false;
        if (mountedRef.current) setTick((t) => t + 1);
      }
    })();
  }, [baseSettled, matchId, snap, tick]);

  // ------------------------------------------------------------- showdown UI
  const [showdown, setShowdown] = useState<ShowdownInfo | null>(null);
  const showdownSeenRef = useRef<number | null>(null);
  useEffect(() => {
    if (!live) return;
    if (live.status === STATUS.FINISHED || live.status === STATUS.SETTLED || live.status === STATUS.CANCELLED) {
      setShowdown(null);
      showdownSeenRef.current = Math.max(showdownSeenRef.current ?? 0, live.lastRevealRound);
      return;
    }
    if (showdownSeenRef.current === null) {
      showdownSeenRef.current = live.lastRevealRound;
      return;
    }
    if (live.lastRevealRound > showdownSeenRef.current) {
      showdownSeenRef.current = live.lastRevealRound;
      setShowdown(showdownFromMatch(live));
    }
  }, [live?.lastRevealRound, live?.status]);

  useEffect(() => {
    if (!showdown) return;
    const t = window.setTimeout(() => setShowdown(null), 5200);
    return () => window.clearTimeout(t);
  }, [showdown]);

  const dismissShowdown = useCallback(() => setShowdown(null), []);

  // ------------------------------------------------------------------ actions
  const pendingRef = useRef(false);
  const [pending, setPending] = useState<PendingMove | null>(null);

  const awaitTeeChange = useCallback(
    async (predicate: (m: PublicMatch) => boolean, timeoutMs: number): Promise<PublicMatch | null> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        await sleep(320);
        const m = await fetchTeeMatchPublic(matchId);
        if (m && predicate(m)) return m;
      }
      return null;
    },
    [matchId],
  );

  const applyFreshTee = useCallback(
    (updated: PublicMatch | null) => {
      if (updated && mountedRef.current) {
        setSnap((s) => ({ ...s, tee: updated }));
      } else {
        void pollOnce();
      }
    },
    [pollOnce],
  );

  const ensureReadyToAct = useCallback(async (): Promise<boolean> => {
    const ok = await ensureFunded();
    if (!ok) toast.error("Couldn't get devnet SOL from the faucet — top up from the wallet menu.");
    return ok;
  }, [ensureFunded, toast]);

  const joinTable = useCallback(async () => {
    if (joining || !live) return;
    setJoining(true);
    try {
      if (!(await ensureReadyToAct())) return;
      const { program } = makeProgram(baseConnection, keypair);
      await joinMatchTx(program, { player: keypair.publicKey, match: matchPda(matchId) });
      rememberTable({ matchId, createdAt: Date.now(), role: "guest", stake: live.stake });
      toast.success("Seat taken — your stake is in the vault.");
      await refresh();
    } catch (e) {
      if (isBenignRace(e)) {
        toast.info("The table moved on — refreshing.");
      } else {
        toast.error(describeError(e));
      }
      await refresh();
    } finally {
      if (mountedRef.current) setJoining(false);
    }
  }, [joining, live, ensureReadyToAct, keypair, matchId, toast, refresh]);

  const cancelOpenTable = useCallback(async () => {
    if (cancelling || !live) return;
    setCancelling(true);
    try {
      const { program } = makeProgram(baseConnection, keypair);
      await cancelMatchTx(program, { host: keypair.publicKey, match: matchPda(matchId) });
      toast.success("Table cancelled — your stake is back in your wallet.");
      await refresh();
    } catch (e) {
      toast.error(describeError(e));
      await refresh();
    } finally {
      if (mountedRef.current) setCancelling(false);
    }
  }, [cancelling, live, keypair, matchId, toast, refresh]);

  const placeBid = useCallback(
    async (quantity: number, face: number) => {
      const cur = latestRef.current.live;
      const mySeatNow = latestRef.current.seat;
      if (!cur || cur.status !== STATUS.IN_ROUND || pendingRef.current) return;
      if (mySeatNow === null || cur.turnSeat !== mySeatNow) {
        toast.info("It's not your turn.");
        return;
      }
      if (latestRef.current.expired) {
        toast.info("The turn timer ran out — claim the timeout instead.");
        return;
      }
      const check = bidIsValid(cur, quantity, face);
      if (!check.ok) {
        toast.info(check.message ?? "That bid is not valid.");
        return;
      }
      pendingRef.current = true;
      setPending({ kind: "bid", quantity, face, at: Date.now() });
      try {
        const client = await getTeeClient(keypair);
        await placeBidTx(client.program, {
          player: keypair.publicKey,
          match: matchPda(matchId),
          quantity,
          face,
        });
        const changed = await awaitTeeChange(
          (m) =>
            m.round !== cur.round ||
            m.bidsInRound !== cur.bidsInRound ||
            m.turnSeat !== cur.turnSeat ||
            m.standingBidQty !== cur.standingBidQty,
          3500,
        );
        applyFreshTee(changed);
      } catch (e) {
        if (isBenignRace(e)) toast.info("The table already moved on.");
        else toast.error(describeError(e));
        void pollOnce();
      } finally {
        pendingRef.current = false;
        if (mountedRef.current) {
          setPending(null);
          setTick((t) => t + 1);
        }
      }
    },
    [keypair, matchId, toast, awaitTeeChange, applyFreshTee, pollOnce],
  );

  const challenge = useCallback(async () => {
    const cur = latestRef.current.live;
    const mySeatNow = latestRef.current.seat;
    if (!cur || cur.status !== STATUS.IN_ROUND || pendingRef.current) return;
    if (mySeatNow === null || cur.turnSeat !== mySeatNow) {
      toast.info("It's not your turn to call.");
      return;
    }
    if (cur.standingBidQty <= 0 || cur.bidSeat === mySeatNow) {
      toast.info("There's no opponent bid to challenge.");
      return;
    }
    if (latestRef.current.expired) {
      toast.info("The turn timer ran out — claim the timeout instead.");
      return;
    }
    pendingRef.current = true;
    setPending({ kind: "challenge", at: Date.now() });
    try {
      const client = await getTeeClient(keypair);
      await challengeTx(client.program, {
        player: keypair.publicKey,
        match: matchPda(matchId),
        playerCount: cur.playerCount,
      });
      const changed = await awaitTeeChange(
        (m) =>
          m.lastRevealRound !== cur.lastRevealRound ||
          m.round !== cur.round ||
          m.status === STATUS.AWAITING_ROLL ||
          m.status === STATUS.FINISHED,
        5000,
      );
      applyFreshTee(changed);
    } catch (e) {
      if (isBenignRace(e)) toast.info("The table already moved on.");
      else toast.error(describeError(e));
      void pollOnce();
    } finally {
      pendingRef.current = false;
      if (mountedRef.current) {
        setPending(null);
        setTick((t) => t + 1);
      }
    }
  }, [keypair, matchId, toast, awaitTeeChange, applyFreshTee, pollOnce]);

  const claimTimeout = useCallback(async () => {
    const cur = latestRef.current.live;
    const mySeatNow = latestRef.current.seat;
    if (!cur || cur.status !== STATUS.IN_ROUND || pendingRef.current) return;
    if (mySeatNow === null) return;
    pendingRef.current = true;
    setPending({ kind: "timeout", at: Date.now() });
    try {
      const client = await getTeeClient(keypair);
      await claimTimeoutTx(client.program, {
        caller: keypair.publicKey,
        match: matchPda(matchId),
      });
      const changed = await awaitTeeChange(
        (m) =>
          m.status !== STATUS.IN_ROUND ||
          m.turnSeat !== cur.turnSeat ||
          m.round !== cur.round,
        4000,
      );
      applyFreshTee(changed);
    } catch (e) {
      if (isBenignRace(e)) toast.info("The table already moved on.");
      else toast.error(describeError(e));
      void pollOnce();
    } finally {
      pendingRef.current = false;
      if (mountedRef.current) {
        setPending(null);
        setTick((t) => t + 1);
      }
    }
  }, [keypair, matchId, toast, awaitTeeChange, applyFreshTee, pollOnce]);

  // ------------------------------------------------------------------ derived
  const setupStage = useMemo(() => {
    if (tee) return 5;
    if (!live) return 0;
    if (live.status === STATUS.OPEN) return 0;
    if (live.status === STATUS.FUNDED) return role === "host" ? Math.max(1, hostStage) : 1;
    if (
      live.status === STATUS.DELEGATED ||
      live.status === STATUS.AWAITING_ROLL ||
      live.status === STATUS.IN_ROUND
    ) {
      if (role === "host") return Math.max(3, hostStage);
      return snap.base?.matchOwner === delegationOwner ? 4 : 3;
    }
    return 0;
  }, [tee, live, role, hostStage, snap.base?.matchOwner, delegationOwner]);

  const loaded = snap.loaded;
  const notFound = loaded && !loadError && !baseMatch && !tee;

  return {
    loaded,
    notFound,
    loadError,
    base: snap.base,
    tee,
    live,
    settled: baseSettled,
    settlement,
    seat,
    role,
    handDice,
    handPending,
    pending,
    showdown,
    setupStage,
    setupError: tee ? null : setupError,
    finalizeNote,
    turnRemaining,
    expired,
    joining,
    cancelling,
    joinTable,
    cancelOpenTable,
    placeBid,
    challenge,
    claimTimeout,
    dismissShowdown,
    refresh,
  };
}

export type { Keypair };
