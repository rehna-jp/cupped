import { useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { STATUS, explorerAddress } from "@cupped/sdk";
import { fetchBotAddress } from "../lib/bot";
import { clock, cx, short, sol } from "../lib/format";
import { payoutForMatch, showdownFromMatch, statusText, statusTone } from "../lib/match";
import { fetchApiEvents, fetchApiMatch, type ApiEvent, type ApiMatch } from "../lib/publicApi";
import { SeatCosmetics } from "../components/Cosmetics";
import { Die, DiceRow } from "../components/Dice";

const POLL_MS = 900;

function seatLabel(match: ApiMatch, seat: number, botAddr: string | null): string {
  if (seat === 0 && botAddr && match.players[0] === botAddr) return "Cupped Bot";
  if (seat === 0) return "Host";
  if (seat === 1) return "Challenger";
  return `Seat ${seat + 1}`;
}

function eventKindLabel(type: ApiEvent["type"]): string {
  switch (type) {
    case "created":
      return "open";
    case "join":
      return "seat";
    case "live":
      return "private er";
    case "roll_requested":
      return "vrf";
    case "round_start":
      return "round";
    case "bid":
      return "bid";
    case "challenge":
      return "reveal";
    case "finished":
      return "finish";
    case "settled":
      return "settle";
    case "cancelled":
      return "cancel";
    default:
      return type;
  }
}

function eventTime(at: string): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString([], { hour12: false, minute: "2-digit", second: "2-digit" });
}

export function WatchPage() {
  const { matchId: rawId = "" } = useParams();
  const validId = /^\d{1,20}$/.test(rawId);
  const [match, setMatch] = useState<ApiMatch | null>(null);
  const [events, setEvents] = useState<ApiEvent[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [botAddr, setBotAddr] = useState<string | null>(null);
  const [ticks, setTicks] = useState(0);

  useEffect(() => {
    let alive = true;
    void fetchBotAddress().then((addr) => {
      if (alive) setBotAddr(addr);
    });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (!validId) {
      setLoaded(true);
      setError("That table number is not valid.");
      return;
    }
    let alive = true;
    let timer: number | undefined;
    let inFlight = false;

    async function poll() {
      if (!alive || inFlight) return;
      inFlight = true;
      try {
        const [m, ev] = await Promise.all([fetchApiMatch(rawId), fetchApiEvents(rawId)]);
        if (!alive) return;
        setMatch(m.match);
        setEvents(ev.events);
        setError(null);
      } catch (e) {
        if (!alive) return;
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        inFlight = false;
        if (alive) {
          setLoaded(true);
          setTicks((n) => n + 1);
          timer = window.setTimeout(() => void poll(), POLL_MS);
        }
      }
    }

    void poll();
    return () => {
      alive = false;
      if (timer) window.clearTimeout(timer);
    };
  }, [rawId, validId]);

  // Re-render every second so the public turn clock ticks smoothly between polls.
  useEffect(() => {
    const t = window.setInterval(() => setTicks((n) => n + 1), 1000);
    return () => window.clearInterval(t);
  }, []);

  useEffect(() => {
    if (match) {
      document.title =
        match.status === STATUS.FINISHED || match.settled
          ? `Watch #${match.matchId} · ${statusText(match, match.settled)} · Cupped`
          : `Watch #${match.matchId} · ${statusText(match, match.settled)} · Cupped`;
    }
    return () => {
      document.title = "Cupped — Liar's Dice, kept under the cup";
    };
  }, [match]);

  const showdown = useMemo(() => {
    if (!match || match.lastRevealRound <= 0) return null;
    return showdownFromMatch(match);
  }, [match]);

  const turnRemaining = useMemo(() => {
    if (!match) return null;
    if (match.status !== STATUS.IN_ROUND || !match.turnDeadline) return null;
    return Math.max(0, match.turnDeadline - Math.floor(Date.now() / 1000));
  }, [match, ticks]);

  if (!loaded) {
    return (
      <div className="watch-page" data-testid="watch-loading">
        <div className="loader card">
          <span className="spinner spinner--lg" />
          <h1>Loading public view of table #{rawId}…</h1>
          <p className="fine">Reading only public state from the Cupped indexer.</p>
        </div>
      </div>
    );
  }

  if (!match) {
    return (
      <div className="watch-page">
        <div className="empty card table-missing" data-testid="watch-not-found">
          <span className="table-id mono">#{rawId || "?"}</span>
          <h1>No public table to watch here yet.</h1>
          <p>{error ?? "The indexer has not seen this table yet. Try again in a moment."}</p>
          <div className="row">
            <Link to="/lobby" className="btn btn--primary">
              Back to lobby
            </Link>
            <Link to="/" className="btn btn--ghost">
              Play vs Bot
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const seatCount = Math.max(2, Math.min(6, match.maxPlayers || 2));
  const settled = match.settled;
  const payout = payoutForMatch(match);
  const pot = payout.pot;
  const inRound = match.status === STATUS.IN_ROUND;
  const standing =
    inRound && match.standingBidQty > 0
      ? { quantity: match.standingBidQty, face: match.standingBidFace, seat: match.bidSeat }
      : null;
  const finished = match.status === STATUS.FINISHED || match.status === STATUS.SETTLED || settled;
  const cancelled = match.status === STATUS.CANCELLED;
  const winnerSeat = match.winnerSeat;
  const winnerLabel = seatLabel(match, winnerSeat, botAddr);
  const winnerAddr = match.players[winnerSeat] ?? "";
  const open = match.status === STATUS.OPEN;
  const settingUp =
    match.status === STATUS.FUNDED ||
    match.status === STATUS.DELEGATED ||
    match.status === STATUS.AWAITING_ROLL ||
    match.status === STATUS.REVEALING;
  const turnPct =
    inRound && match.turnSeconds > 0 && turnRemaining !== null
      ? Math.max(0, Math.min(1, turnRemaining / match.turnSeconds))
      : 0;

  return (
    <div
      className="watch-page"
      data-testid="watch-page"
      data-match-id={match.matchId}
      data-status={match.status}
      data-round={match.round}
      data-live={match.live ? "true" : "false"}
      data-settled={settled ? "true" : "false"}
      data-source={match.source}
      data-reveal-round={match.lastRevealRound}
    >
      <div className="table-bar">
        <div className="table-bar__left">
          <Link to="/lobby" className="crumb-back">
            ← Lobby
          </Link>
          <span className="eyebrow watch-eyebrow">Spectator</span>
          <span className="table-bar__id">
            Table <strong className="mono">#{match.matchId}</strong>
          </span>
          <span
            className={cx("status-pill", `status-pill--${statusTone(match.status, settled)}`)}
            data-testid="watch-status"
          >
            <span className="dot" /> {statusText(match, settled)}
          </span>
        </div>
        <div className="table-bar__right">
          <Link
            to={`/m/${match.matchId}/fairness`}
            className="btn btn--ghost btn--sm"
            data-testid="watch-fairness-link"
          >
            Fairness proof →
          </Link>
          <span className="bar-stat">
            <span className="label">Stake</span>
            <strong className="mono">{sol(match.stake, 6)} SOL</strong>
          </span>
          <span className="bar-stat">
            <span className="label">Pot</span>
            <strong className="mono">{sol(pot, 6)} SOL</strong>
          </span>
          <span className="pill pill--muted" data-testid="watch-public-pill">
            <span className="lock-glyph">🔒</span> public data only
          </span>
          <a
            className="btn btn--ghost btn--sm"
            href={explorerAddress(match.address)}
            target="_blank"
            rel="noreferrer"
          >
            Explorer ↗
          </a>
        </div>
      </div>

      <div className="watch-note card" data-testid="watch-privacy-note">
        <span className="label">Third-person view · no wallet, no hidden dice</span>
        <p>
          This page reads only public base-layer and Private ER state from the public API.
          Before a challenge it receives commitments and dice counts — never the hidden hands.
          Revealed dice appear here only after a player calls the bluff on-chain.
        </p>
      </div>

      <div className="watch-grid">
        <main className="watch-main">
          {finished ? (
            <section
              className="result-panel card watch-result"
              data-testid="watch-result"
              data-winner-seat={winnerSeat}
            >
              <span className="eyebrow">Match complete · table #{match.matchId}</span>
              <h1 className="result-panel__title">{winnerLabel} takes the pot.</h1>
              <p className="result-panel__sub">
                {winnerLabel} <span className="mono">({short(winnerAddr, 6)})</span> won the final
                showdown and the vault paid out on Solana devnet.
              </p>
              <div className="watch-result__stats">
                <div className="watch-stat card">
                  <span className="label">Pot</span>
                  <strong className="mono">{sol(payout.pot, 6)} SOL</strong>
                  <span className="fine">
                    {match.playerCount} × {sol(match.stake, 6)} SOL staked
                  </span>
                </div>
                <div className="watch-stat card">
                  <span className="label">Protocol fee</span>
                  <strong className="mono">{sol(payout.fee, 6)} SOL</strong>
                  <span className="fine">{match.feeBps / 100}% of the pot</span>
                </div>
                <div className="watch-stat card">
                  <span className="label">Winner net</span>
                  <strong className="mono">{sol(payout.net, 6)} SOL</strong>
                  <span className="fine">to {winnerLabel}</span>
                </div>
              </div>
              <div
                className="banner watch-settlement"
                role="status"
                data-testid="watch-settlement"
                data-settled={settled ? "true" : "false"}
              >
                {settled ? (
                  <>
                    <strong>Settled on Solana.</strong> Vault distributed{" "}
                    {sol(match.vault?.totalPaidOut ?? payout.pot.toString(), 6)} SOL (winner net + protocol fee).
                  </>
                ) : (
                  <>
                    <strong>Settling on Solana…</strong> Hands were scrubbed inside the TEE and the
                    terminal commit is in flight.
                  </>
                )}
              </div>
              {showdown && (
                <div className="watch-reveal" data-testid="watch-final-reveal" data-round={showdown.round}>
                  <div className="watch-reveal__head">
                    <span className="label">Final showdown · round {showdown.round}</span>
                    <span
                      className={cx(
                        "verdict-chip",
                        showdown.bidderWins ? "verdict-chip--stands" : "verdict-chip--bluff",
                      )}
                    >
                      {showdown.bidderWins ? "Bid stands" : "Bluff called"}
                    </span>
                  </div>
                  <p className="watch-reveal__line">
                    {seatLabel(match, showdown.challengerSeat, botAddr)} called{" "}
                    {seatLabel(match, showdown.bidderSeat, botAddr)}&apos;s bid of{" "}
                    <strong>
                      {showdown.bidQty} × {showdown.bidFace}
                    </strong>{" "}
                    — {showdown.actualCount} showed.
                  </p>
                  <div className="watch-reveal__hands">
                    {Array.from({ length: showdown.playerCount }, (_, seat) => (
                      <div
                        key={seat}
                        className={cx("watch-reveal__hand", seat === showdown.loserSeat && "is-loser")}
                      >
                        <span className="watch-reveal__hand-name">
                          {seatLabel(match, seat, botAddr)}{" "}
                          <span className="mono fine">{short(match.players[seat] ?? "", 4)}</span>
                        </span>
                        <DiceRow values={showdown.revealedDice[seat] ?? []} size="sm" highlightFace={showdown.bidFace} />
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </section>
          ) : cancelled ? (
            <section className="empty card" data-testid="watch-cancelled">
              <h1>Table #{match.matchId} was cancelled.</h1>
              <p>The host cancelled before a challenger joined and the stake returned.</p>
            </section>
          ) : open ? (
            <section className="empty card" data-testid="watch-open">
              <h1>Waiting for a challenger at table #{match.matchId}.</h1>
              <p>
                {seatLabel(match, 0, botAddr)} opened with {sol(match.stake, 6)} SOL.{" "}
                {match.playerCount}/{match.maxPlayers} seated.
              </p>
              <Link to={`/t/${match.matchId}`} className="btn btn--primary">
                Take the open seat
              </Link>
            </section>
          ) : settingUp ? (
            <section className="empty card" data-testid="watch-setup">
              <span className="eyebrow">Private ER handshake</span>
              <h1>Both seats are in — setting the table.</h1>
              <p>
                Hands are being created, delegated to the Private ER and rolled with Switchboard
                VRF. Public state updates automatically.
              </p>
              <div className="watch-setup__meta mono">
                <span>Status: {match.statusLabel}</span>
                <span>VRF pending: {match.vrfPending ? "yes" : "no"}</span>
                <span>Source: {match.source === "tee" ? "Private ER" : "Solana base"}</span>
              </div>
            </section>
          ) : (
            <section className="felt watch-felt" data-testid="watch-live">
              <div className="felt__inner">
                <div className="felt__round-row">
                  <span className="round-chip" data-testid="watch-round">
                    Round {match.round || 1}
                  </span>
                  <span className="pot-chip">
                    Pot <strong className="mono">{sol(pot, 6)} SOL</strong>
                  </span>
                  <span className="pill pill--muted">
                    {match.source === "tee" ? "Live from Private ER" : "Live"}
                  </span>
                </div>

                {inRound && (
                  <div className={cx("turn-banner", "is-watching")} data-testid="watch-turn">
                    <div className="turn-banner__text">
                      <span className="label">Watching live</span>
                      <strong>
                        {seatLabel(match, match.turnSeat, botAddr)} is on the clock
                      </strong>
                    </div>
                    {turnRemaining !== null && (
                      <div className="turn-clock">
                        <span className="turn-clock__time mono">{clock(turnRemaining)}</span>
                        <span className="turn-clock__track">
                          <span
                            className="turn-clock__fill"
                            style={{ width: `${Math.round(turnPct * 100)}%` }}
                          />
                        </span>
                      </div>
                    )}
                  </div>
                )}

                <div
                  className="bid-display"
                  data-testid="watch-bid"
                  data-qty={standing?.quantity ?? 0}
                  data-face={standing?.face ?? 0}
                >
                  {standing ? (
                    <>
                      <div className="bid-display__claim">
                        <span className="bid-display__qty mono">{standing.quantity}</span>
                        <span className="bid-display__x">×</span>
                        <span className="bid-display__face">
                          <Die value={standing.face} size="lg" />
                        </span>
                      </div>
                      <div className="bid-display__meta">
                        <span className="label">
                          Standing bid by {seatLabel(match, standing.seat, botAddr)}
                        </span>
                        <span className="fine">
                          {standing.quantity} × {standing.face}s claimed across all hands ·{" "}
                          {match.bidsInRound} {match.bidsInRound === 1 ? "bid" : "bids"} this round
                        </span>
                      </div>
                    </>
                  ) : (
                    <div className="bid-display__empty">
                      <span className="label">Waiting for the opening bid</span>
                      <span className="fine">
                        {inRound
                          ? `${seatLabel(match, match.turnSeat, botAddr)} opens round ${match.round}.`
                          : "The next roll is being requested."}
                      </span>
                    </div>
                  )}
                </div>

                {match.vrfPending && (
                  <div className="pending-note">
                    <span className="spinner" /> VRF roll in flight inside the Private ER…
                  </div>
                )}

                {showdown && (
                  <div className="watch-reveal card" data-testid="watch-reveal" data-round={showdown.round}>
                    <div className="watch-reveal__head">
                      <span className="label">Last public reveal · round {showdown.round}</span>
                      <span
                        className={cx(
                          "verdict-chip",
                          showdown.bidderWins ? "verdict-chip--stands" : "verdict-chip--bluff",
                        )}
                      >
                        {showdown.bidderWins ? "Bid stands" : "Bluff called"}
                      </span>
                    </div>
                    <p className="watch-reveal__line">
                      {seatLabel(match, showdown.challengerSeat, botAddr)} called{" "}
                      {seatLabel(match, showdown.bidderSeat, botAddr)}'s bid of{" "}
                      <strong>
                        {showdown.bidQty} × {showdown.bidFace}
                      </strong>{" "}
                      — {showdown.actualCount} showed; {seatLabel(match, showdown.loserSeat, botAddr)}{" "}
                      lost a die.
                    </p>
                    <div className="watch-reveal__hands">
                      {Array.from({ length: showdown.playerCount }, (_, seat) => (
                        <div
                          key={seat}
                          className={cx("watch-reveal__hand", seat === showdown.loserSeat && "is-loser")}
                        >
                          <span className="watch-reveal__hand-name">
                            {seatLabel(match, seat, botAddr)}{" "}
                            <span className="mono fine">{short(match.players[seat] ?? "", 4)}</span>
                          </span>
                          <DiceRow values={showdown.revealedDice[seat] ?? []} size="sm" highlightFace={showdown.bidFace} />
                        </div>
                      ))}
                    </div>
                    <p className="fine">
                      These dice were written to the public Match only when the challenge landed.
                    </p>
                  </div>
                )}
              </div>
            </section>
          )}
        </main>

        <aside className="watch-side">
          <section className="card watch-seats" data-testid="watch-seats">
            <span className="label">Seats · public view</span>
            <div className="watch-seats__list">
              {Array.from({ length: seatCount }, (_, seat) => {
                const seated = seat < match.playerCount && Boolean(match.players[seat]);
                const active = Boolean(match.active[seat]);
                const dice = match.diceCount[seat] ?? 0;
                const isTurn = inRound && match.turnSeat === seat;
                const addr = match.players[seat] ?? "";
                const cosmetics = (match.cosmetics ?? []).find((c) => c.seat === seat);
                return (
                  <div
                    key={seat}
                    className={cx("watch-seat", isTurn && "is-turn", !active && seated && "is-out")}
                    data-testid={`watch-seat-${seat}`}
                  >
                    <div className="watch-seat__head">
                      <strong>{seatLabel(match, seat, botAddr)}</strong>
                      {isTurn && <span className="flag flag--live">On the clock</span>}
                      {!active && seated && <span className="flag flag--danger">Out</span>}
                    </div>
                    <div className="watch-seat__addr mono fine">
                      {seated ? short(addr, 6) : "Empty seat"}
                    </div>
                    {seated && (
                      <SeatCosmetics
                        cup={cosmetics?.cup ?? null}
                        dice={cosmetics?.dice ?? null}
                        prefix={`watch-seat-${seat}`}
                      />
                    )}
                    {seated && !finished && (
                      <div className="watch-seat__dice" data-testid={`watch-seat-dice-${seat}`}>
                        {active ? (
                          Array.from({ length: Math.max(0, dice) }, (_, i) => (
                            <Die key={i} hidden size="sm" />
                          ))
                        ) : (
                          <span className="fine">No dice left</span>
                        )}
                        <span className="fine">
                          {active ? `${dice} ${dice === 1 ? "die" : "dice"} · hidden` : "eliminated"}
                        </span>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            <p className="fine watch-seats__foot">
              Locked cups are counts of hidden dice. The public state has commitments for each
              seat, never the faces.
            </p>
          </section>

          <section className="card watch-events" data-testid="watch-events">
            <div className="watch-events__head">
              <span className="label">Public event log</span>
              <span className="fine mono">{events.length} events</span>
            </div>
            <ol className="watch-event-list">
              {events
                .slice()
                .reverse()
                .map((ev) => (
                  <li key={ev.seq} className="watch-event" data-testid={`watch-event-${ev.type}`}>
                    <div className="watch-event__meta">
                      <span className={cx("watch-event__kind", `watch-event__kind--${ev.type}`)}>
                        {eventKindLabel(ev.type)}
                      </span>
                      <span className="fine mono">{eventTime(ev.at)}</span>
                    </div>
                    <p>{ev.summary}</p>
                  </li>
                ))}
              {events.length === 0 && (
                <li className="fine">Waiting for the indexer to record the first events…</li>
              )}
            </ol>
          </section>
        </aside>
      </div>
    </div>
  );
}
