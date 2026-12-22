import { useCallback, useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { STATUS, explorerAddress, type PublicMatch } from "@cupped/sdk";
import { isValidMatchId } from "../lib/chain";
import { clock, copyText, cx, sol, short } from "../lib/format";
import { seatDisplayName, statusText, statusTone } from "../lib/match";
import { fetchProfiles } from "../lib/packs";
import type { PublicPlayerProfile } from "@cupped/sdk";
import { useSession } from "../state/SessionContext";
import { useToast } from "../state/ToastContext";
import { useTable, type PendingMove } from "../table/useTable";
import { BidPad } from "../components/BidPad";
import { Die } from "../components/Dice";
import { ResultPanel } from "../components/ResultPanel";
import { SeatCard } from "../components/SeatCard";
import { Showdown } from "../components/Showdown";
import { matchPda } from "@cupped/sdk";

function turnName(match: PublicMatch, seat: number, mySeat: number | null): string {
  if (mySeat === seat) return "Your turn";
  if (seat === 0) return "Host's turn";
  return `Seat ${seat + 1}'s turn`;
}

function pendingLabel(pending: PendingMove | null): string | null {
  if (!pending) return null;
  if (pending.kind === "bid") return `Bidding ${pending.quantity} × ${pending.face}…`;
  if (pending.kind === "challenge") return "Calling the bluff…";
  return "Claiming the timeout…";
}

const SETUP_STEPS = [
  { at: 1, label: "Both seats staked" },
  { at: 2, label: "Private hands created & delegated" },
  { at: 3, label: "Match started" },
  { at: 4, label: "Match delegated to the Private ER" },
  { at: 5, label: "Live on the Private ER" },
];

function SetupProgress({
  stage,
  role,
  setupError,
}: {
  stage: number;
  role: string;
  setupError: string | null;
}) {
  return (
    <div className="setup card" data-testid="setup-progress" data-stage={stage}>
      <div className="setup__head">
        <span className="label">Setting the table</span>
        <span className="fine">
          {role === "host"
            ? "Your browser is signing the base-layer handshake with this session wallet."
            : "Your opponent (the host) is preparing the Private ER handshake."}
        </span>
      </div>
      <ol className="setup__steps">
        {SETUP_STEPS.map((s) => {
          const done = stage > s.at;
          const active = stage === s.at;
          return (
            <li
              key={s.at}
              className={cx("setup-step", done && "is-done", active && "is-active")}
            >
              <span className="setup-step__dot">{done ? "✓" : active ? <span className="spinner" /> : s.at}</span>
              <span>{s.label}</span>
            </li>
          );
        })}
      </ol>
      {setupError && (
        <div className="banner banner--warn" role="status">
          <strong>Handshake hiccup:</strong> {setupError} Retrying automatically…
        </div>
      )}
    </div>
  );
}

function Roller({ match, label }: { match: PublicMatch; label: string }) {
  return (
    <div className="roller" data-testid="roller">
      <div className="roller__dice" aria-hidden="true">
        <span className="roller__die roller__die--a">
          <Die value={2} size="md" />
        </span>
        <span className="roller__die roller__die--b">
          <Die value={5} size="lg" />
        </span>
        <span className="roller__die roller__die--c">
          <Die value={1} size="md" />
        </span>
        <span className="roller__die roller__die--d">
          <Die value={6} size="md" />
        </span>
      </div>
      <h2 className="roller__title">{label}</h2>
      <p className="roller__note">
        Switchboard VRF fulfills the roll inside the Private ER. Each hand is derived and
        committed on-chain before the round begins — nobody sees the dice until a challenge.
      </p>
      <div className="roller__meta mono">
        <span>Round {Math.max(1, match.round)}</span>
        <span>VRF nonce {match.vrfNonce}</span>
        <span>{match.vrfPending ? "VRF pending" : "requesting roll"}</span>
      </div>
    </div>
  );
}

function OwnHandPanel({
  dice,
  pending,
  seat,
  highlightFace,
}: {
  dice: number[] | null;
  pending: boolean;
  seat: number | null;
  highlightFace?: number;
}) {
  return (
    <div className="own-hand card" data-testid="own-hand">
      <div className="own-hand__head">
        <span className="label">
          Your hand {seat !== null ? `· Seat ${seat + 1}` : ""}
        </span>
        <span className="pill pill--muted">
          <span className="lock-glyph">🔒</span> owner-only read
        </span>
      </div>
      {dice ? (
        <div className="own-hand__dice" data-testid="own-dice" data-dice={dice.join(",")}>
          {dice.length > 0 ? (
            dice.map((d, i) => (
              <Die key={i} value={d} size="lg" highlight={highlightFace !== undefined && d === highlightFace} />
            ))
          ) : (
            <span className="dice-row__note">No dice in hand</span>
          )}
        </div>
      ) : (
        <div className="own-hand__pending" data-testid="hand-pending">
          {pending ? (
            <>
              <span className="spinner" />
              <span>Reading your dice through the owner-only permission…</span>
            </>
          ) : (
            <span className="fine">Your dice appear here when a round is live.</span>
          )}
        </div>
      )}
      <p className="fine own-hand__note">
        Fetched directly from your Hand inside the Private ER with your session wallet. Other
        players and public APIs only see a commitment.
      </p>
    </div>
  );
}

function TableSession({ matchId }: { matchId: string }) {
  const t = useTable(matchId);
  const navigate = useNavigate();
  const toast = useToast();
  const { address } = useSession();
  const [copied, setCopied] = useState(false);

  const inviteUrl = `${window.location.origin}/t/${matchId}`;
  const onCopyInvite = useCallback(async () => {
    const ok = await copyText(inviteUrl);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } else {
      toast.info("Couldn't copy automatically — select the link and copy it.");
    }
  }, [inviteUrl, toast]);

  const live = t.live;
  const mySeat = t.seat;
  const settled = t.settled;
  const showResult =
    live !== null && (live.status === STATUS.FINISHED || live.status === STATUS.SETTLED || settled);

  // Phase 8: public PlayerProfile reads for seated wallets (cosmetics only, no hand data).
  const [profiles, setProfiles] = useState<Record<string, PublicPlayerProfile | null>>({});
  const seatedKey = live
    ? live.players
        .slice(0, Math.min(6, live.playerCount))
        .filter((p) => p && p !== "11111111111111111111111111111111")
        .join(",")
    : "";
  useEffect(() => {
    const owners = seatedKey ? seatedKey.split(",") : [];
    if (owners.length === 0) {
      setProfiles({});
      return;
    }
    let alive = true;
    const load = () => {
      void fetchProfiles(owners)
        .then((next) => {
          if (alive) setProfiles(next);
        })
        .catch(() => {});
    };
    void load();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, 4000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [seatedKey]);

  useEffect(() => {
    document.title = live ? `Table #${matchId} · ${statusText(live, settled)} · Cupped` : `Table #${matchId} · Cupped`;
    return () => {
      document.title = "Cupped — Liar's Dice, kept under the cup";
    };
  }, [live, matchId, settled]);

  // ------------------------------------------------------------ load guards
  if (!t.loaded) {
    return (
      <div className="table-page table-page--loading" data-testid="table-loading">
        <div className="loader card">
          <span className="spinner spinner--lg" />
          <h1>Finding table #{matchId}…</h1>
          <p className="fine">Reading the public Match account from Solana devnet.</p>
        </div>
      </div>
    );
  }

  if (t.notFound) {
    return (
      <div className="table-page">
        <div className="empty card table-missing" data-testid="table-not-found">
          <span className="table-id mono">#{matchId}</span>
          <h1>That table isn't on devnet.</h1>
          <p>
            No Match account exists for table #{matchId} yet. It may not have been opened, or the
            link might have a typo.
          </p>
          <div className="row">
            <button className="btn btn--primary" onClick={() => void t.refresh()} data-testid="table-retry">
              Check again
            </button>
            <Link to="/lobby" className="btn btn--ghost">
              Back to lobby
            </Link>
            <Link to="/" className="btn btn--ghost">
              Open a table
            </Link>
          </div>
        </div>
      </div>
    );
  }

  if (!live) {
    return (
      <div className="table-page">
        <div className="empty card table-missing" data-testid="table-error">
          <h1>Couldn't read table #{matchId}.</h1>
          <p>{t.loadError ?? "The devnet RPC did not answer. Try again in a moment."}</p>
          <div className="row">
            <button className="btn btn--primary" onClick={() => void t.refresh()}>
              Retry
            </button>
            <Link to="/lobby" className="btn btn--ghost">
              Back to lobby
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const inRound = live.status === STATUS.IN_ROUND;
  const seated = mySeat !== null;
  const isMyTurn = inRound && seated && live.turnSeat === mySeat;
  const isOpen = live.status === STATUS.OPEN;
  const canJoin = isOpen && !seated && live.playerCount < live.maxPlayers;
  const isHostOpen = isOpen && t.role === "host";
  const cancelled = live.status === STATUS.CANCELLED;
  const settingUp = live.status === STATUS.FUNDED;
  const rolling =
    live.status === STATUS.DELEGATED ||
    live.status === STATUS.AWAITING_ROLL ||
    live.status === STATUS.REVEALING;
  const spectating =
    !seated &&
    !canJoin &&
    !showResult &&
    !cancelled &&
    (live.status !== STATUS.OPEN || t.role === "guest");
  const seatCount = Math.max(2, Math.min(6, live.maxPlayers || 2));
  const pot = BigInt(live.stake) * BigInt(Math.max(1, live.playerCount));
  const standing =
    inRound && live.standingBidQty > 0
      ? { quantity: live.standingBidQty, face: live.standingBidFace, seat: live.bidSeat }
      : null;
  const canChallenge =
    isMyTurn && seated && standing !== null && standing.seat !== mySeat;
  const turnPct =
    t.turnRemaining !== null && live.turnSeconds > 0
      ? Math.max(0, Math.min(1, t.turnRemaining / live.turnSeconds))
      : 0;
  const busy = t.pending ? (t.pending.kind === "bid" ? "bid" : t.pending.kind === "challenge" ? "challenge" : null) : null;
  const pendingText = pendingLabel(t.pending);

  return (
    <div
      className="table-page"
      data-testid="table-page"
      data-match-id={matchId}
      data-status={live.status}
      data-round={live.round}
      data-turn-seat={inRound ? live.turnSeat : ""}
      data-my-seat={mySeat === null ? "" : mySeat}
      data-role={t.role}
      data-settled={settled ? "true" : "false"}
      data-settlement-sig={t.settlement?.sig ?? ""}
      data-showdown={t.showdown ? t.showdown.round : ""}
    >
      <div className="table-bar">
        <div className="table-bar__left">
          <Link to="/lobby" className="crumb-back">
            ← Lobby
          </Link>
          <Link to={`/watch/${matchId}`} className="btn btn--ghost btn--sm" data-testid="watch-link">
            Spectator view
          </Link>
          <span className="table-bar__id">
            Table <strong className="mono">#{matchId}</strong>
          </span>
          <span
            className={cx("status-pill", `status-pill--${statusTone(live.status, settled)}`)}
            data-testid="table-status"
          >
            <span className="dot" /> {statusText(live, settled)}
          </span>
        </div>
        <div className="table-bar__right">
          <span className="bar-stat">
            <span className="label">Stake</span>
            <strong className="mono">{sol(live.stake, 6)} SOL</strong>
          </span>
          <span className="bar-stat">
            <span className="label">Pot</span>
            <strong className="mono">{sol(pot, 6)} SOL</strong>
          </span>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            onClick={() => void onCopyInvite()}
            data-testid="copy-invite"
          >
            {copied ? "Link copied ✓" : "Copy invite link"}
          </button>
          <a
            className="btn btn--ghost btn--sm"
            href={explorerAddress(matchPda(matchId).toBase58())}
            target="_blank"
            rel="noreferrer"
          >
            Explorer ↗
          </a>
        </div>
      </div>

      <div className="table-bar table-bar--sub">
        <span className="fine">
          Signed in as <span className="mono" data-testid="my-address">{short(address, 5)}</span>{" "}
          {t.role === "host" ? "· host" : t.role === "guest" ? "· challenger" : "· not seated"}
        </span>
        <span className="fine">
          {live.playerCount}/{live.maxPlayers} seated · {live.startingDice} dice each ·{" "}
          {live.turnSeconds}s turns · {live.feeBps / 100}% fee
        </span>
      </div>

      {t.finalizeNote && !settled && (
        <div className="banner banner--warn" role="status">
          <strong>Settlement:</strong> {t.finalizeNote}
        </div>
      )}

      {showResult ? (
        <ResultPanel
          match={live}
          matchId={matchId}
          vault={t.base?.vault ?? null}
          settled={settled}
          settlement={t.settlement}
          mySeat={mySeat}
          onPlayAgain={() => navigate("/")}
        />
      ) : cancelled ? (
        <section className="empty card" data-testid="table-cancelled">
          <h1>Table #{matchId} was cancelled.</h1>
          <p>The host cancelled before a challenger joined, and the stake returned to the vault's depositor.</p>
          <div className="row">
            <Link to="/lobby" className="btn btn--primary">
              Back to lobby
            </Link>
            <Link to="/" className="btn btn--ghost">
              Open a new table
            </Link>
          </div>
        </section>
      ) : (
        <div className="table-grid">
          <aside className="table-side">
            {Array.from({ length: seatCount }, (_, seat) => {
              const seatOwnerAddr = seat < live.playerCount ? live.players[seat] : "";
              const profile = seatOwnerAddr ? profiles[seatOwnerAddr] : null;
              return (
                <SeatCard
                  key={seat}
                  match={live}
                  seat={seat}
                  mySeat={mySeat}
                  isTurn={inRound && live.turnSeat === seat}
                  thinking={inRound && live.turnSeat === seat && t.pending === null}
                  openHint={isOpen ? `Stake ${sol(live.stake, 6)} SOL to sit` : undefined}
                  cup={profile?.equippedCup ?? null}
                  dice={profile?.equippedDice ?? null}
                />
              );
            })}

            <div className="mini-rules card">
              <span className="label">At the table</span>
              <ul>
                <li>Raise by adding dice or raising the face.</li>
                <li>Call the bluff to reveal every hand against the commitment.</li>
                <li>The loser of the call drops one die. Last player with dice wins the pot.</li>
              </ul>
              <p className="fine">
                Hidden dice never leave the Private ER before a challenge. Reveals are written
                on-chain only when someone calls.
              </p>
            </div>
          </aside>

          <section className={cx("felt", showResult && "felt--done")}>
            <div className="felt__inner">
              {isOpen && (
                <div className="open-panel" data-testid="open-panel">
                  <span className="eyebrow">Table open · waiting for a challenger</span>
                  <h1 className="felt__title">
                    {isHostOpen ? "Send the invite. Take your seat." : "There's a seat open."}
                  </h1>
                  <p className="felt__lede">
                    {isHostOpen
                      ? "Open this link in another browser (or send it to your opponent) to take the second seat. Both stakes lock in the program vault."
                      : `Sit down with ${sol(live.stake, 6)} devnet SOL. Your wallet signs join_match and the host's browser sets up the Private ER.`}
                  </p>

                  <div className="invite-box">
                    <span className="label">Invite link</span>
                    <div className="invite-box__row">
                      <input
                        className="input mono"
                        readOnly
                        value={inviteUrl}
                        onFocus={(e) => e.currentTarget.select()}
                        data-testid="invite-link"
                        aria-label="Invite link"
                      />
                      <button
                        type="button"
                        className="btn btn--ghost btn--sm"
                        onClick={() => void onCopyInvite()}
                      >
                        {copied ? "Copied ✓" : "Copy"}
                      </button>
                    </div>
                  </div>

                  {canJoin && (
                    <div className="open-panel__cta">
                      <button
                        type="button"
                        className="btn btn--primary btn--lg"
                        onClick={() => void t.joinTable()}
                        disabled={t.joining}
                        data-testid="join-table"
                      >
                        {t.joining ? (
                          <>
                            <span className="spinner spinner--dark" /> Taking your seat…
                          </>
                        ) : (
                          <>
                            Take your seat · {sol(live.stake, 6)} SOL
                            <span className="btn__sub">
                              Your session wallet signs join_match on devnet
                            </span>
                          </>
                        )}
                      </button>
                      <p className="fine">
                        New here? The devnet faucet tops up a fresh session wallet automatically.
                      </p>
                    </div>
                  )}

                  {isHostOpen && (
                    <div className="open-panel__host">
                      <span className="fine">
                        Waiting for a challenger… This page updates the moment someone joins.
                      </span>
                      <button
                        type="button"
                        className="btn btn--danger-ghost btn--sm"
                        onClick={() => void t.cancelOpenTable()}
                        disabled={t.cancelling}
                        data-testid="cancel-table"
                      >
                        {t.cancelling ? "Cancelling…" : "Cancel table & reclaim stake"}
                      </button>
                    </div>
                  )}
                </div>
              )}

              {settingUp && (
                <>
                  <div className="felt__round-row">
                    <span className="round-chip">Handshake</span>
                    <span className="fine mono">
                      {live.playerCount}/{live.maxPlayers} seated · pot {sol(pot, 6)} SOL
                    </span>
                  </div>
                  <SetupProgress stage={t.setupStage} role={t.role} setupError={t.setupError} />
                </>
              )}

              {rolling && (
                <>
                  <div className="felt__round-row">
                    <span className="round-chip">
                      {live.status === STATUS.REVEALING ? "Revealing" : "Rolling"}
                    </span>
                    <span className="fine mono">
                      pot {sol(pot, 6)} SOL · {live.playerCount} hands
                    </span>
                  </div>
                  <Roller match={live} label={live.vrfPending ? "Dice are rolling under the cup…" : "Setting the dice…"} />
                </>
              )}

              {inRound && (
                <>
                  <div className="felt__round-row">
                    <span className="round-chip" data-testid="round-chip">
                      Round {live.round}
                    </span>
                    <span className="pot-chip">
                      Pot <strong className="mono">{sol(pot, 6)} SOL</strong>
                    </span>
                  </div>

                  <div
                    className={cx(
                      "turn-banner",
                      isMyTurn && "is-mine",
                      t.expired && "is-expired",
                      !seated && "is-watching",
                    )}
                    data-testid="turn-banner"
                    data-my-turn={isMyTurn ? "true" : "false"}
                    data-expired={t.expired ? "true" : "false"}
                  >
                    <div className="turn-banner__text">
                      <span className="label">
                        {seated
                          ? isMyTurn
                            ? "You're up"
                            : "Waiting"
                          : "Live round"}
                      </span>
                      <strong data-testid="turn-label">
                        {isMyTurn
                          ? "Bid higher — or call the bluff."
                          : seated
                            ? `${turnName(live, live.turnSeat, mySeat).replace("'s turn", "")} is deciding…`
                            : `${turnName(live, live.turnSeat, null)} — public view`}
                      </strong>
                    </div>
                    {t.turnRemaining !== null && (
                      <div className="turn-clock" data-testid="turn-clock">
                        <span className={cx("turn-clock__time mono", t.expired && "is-expired")}>
                          {t.expired ? "0:00" : clock(t.turnRemaining)}
                        </span>
                        <span className="turn-clock__track">
                          <span
                            className="turn-clock__fill"
                            style={{ width: `${Math.round(turnPct * 100)}%` }}
                          />
                        </span>
                      </div>
                    )}
                  </div>

                  <div className="bid-display" data-testid="standing-bid" data-qty={standing?.quantity ?? 0} data-face={standing?.face ?? 0} data-seat={standing?.seat ?? ""}>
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
                            Standing bid by {seatDisplayName(live, standing.seat, mySeat)}
                          </span>
                          <span className="fine">
                            {standing.quantity} {standing.quantity === 1 ? "die" : "dice"} show at least{" "}
                            {standing.quantity} × {standing.face}
                            {standing.face === 1 ? "" : "s"} ·{" "}
                            {live.bidsInRound} {live.bidsInRound === 1 ? "bid" : "bids"} this round
                          </span>
                        </div>
                      </>
                    ) : (
                      <div className="bid-display__empty">
                        <span className="label">Open bidding</span>
                        <span className="fine">
                          No bid yet this round — {turnName(live, live.turnSeat, mySeat).toLowerCase()} opens.
                        </span>
                      </div>
                    )}
                  </div>

                  {t.expired && seated && (
                    <div className="timeout-bar" data-testid="timeout-bar">
                      <span>
                        The {live.turnSeconds}s clock ran out. Anyone seated can claim the timeout —
                        the player on the clock loses a die.
                      </span>
                      <button
                        type="button"
                        className="btn btn--danger btn--sm"
                        onClick={() => void t.claimTimeout()}
                        disabled={t.pending !== null}
                        data-testid="claim-timeout"
                      >
                        {t.pending?.kind === "timeout" ? "Claiming…" : "Claim timeout"}
                      </button>
                    </div>
                  )}

                  <div className="round-area">
                    {seated ? (
                      <OwnHandPanel
                        dice={t.handDice}
                        pending={t.handPending}
                        seat={mySeat}
                        highlightFace={standing?.face}
                      />
                    ) : (
                      <div className="watch-note card" data-testid="watch-note">
                        <span className="label">Spectating</span>
                        <p>
                          You're watching public table state only. Seated hands stay private to
                          their owners until a challenge reveals them.
                        </p>
                      </div>
                    )}

                    {seated && isMyTurn && (
                      <div className="action-zone" data-testid="action-zone">
                        <BidPad
                          match={live}
                          ownDice={t.handDice ?? []}
                          canChallenge={canChallenge}
                          bidderName={
                            standing ? seatDisplayName(live, standing.seat, mySeat) : ""
                          }
                          busy={busy}
                          expired={t.expired}
                          onBid={(q, f) => void t.placeBid(q, f)}
                          onChallenge={() => void t.challenge()}
                        />
                        {pendingText && (
                          <p className="pending-note" data-testid="pending-note">
                            <span className="spinner" /> {pendingText} The Private ER confirms in a
                            moment.
                          </p>
                        )}
                      </div>
                    )}

                    {seated && !isMyTurn && (
                      <div className="waiting card" data-testid="waiting-panel">
                        <span className="spinner spinner--lg" />
                        <div>
                          <strong>
                            {turnName(live, live.turnSeat, mySeat).replace("'s turn", "")} is on the
                            clock.
                          </strong>
                          <p className="fine">
                            They'll raise the bid or call yours. Watch the standing bid above — the
                            table updates live.
                          </p>
                        </div>
                      </div>
                    )}
                  </div>
                </>
              )}

              {spectating && isOpen && (
                <div className="watch-note card" data-testid="watch-note">
                  <span className="label">Spectating</span>
                  <p>This table is open with no seat assigned to your wallet. Wait for it to fill.</p>
                </div>
              )}
            </div>
          </section>
        </div>
      )}

      {t.showdown && (
        <Showdown
          data={t.showdown}
          match={live}
          mySeat={mySeat}
          onDismiss={t.dismissShowdown}
        />
      )}

    </div>
  );
}

export function TablePage() {
  const { matchId = "" } = useParams();
  if (!isValidMatchId(matchId)) {
    return (
      <div className="table-page">
        <div className="empty card table-missing" data-testid="table-invalid">
          <h1>That's not a table number.</h1>
          <p>
            Table links look like <span className="mono">/t/12</span>. Check the link and try
            again.
          </p>
          <Link to="/lobby" className="btn btn--primary">
            Back to lobby
          </Link>
        </div>
      </div>
    );
  }
  return <TableSession key={matchId} matchId={matchId} />;
}

