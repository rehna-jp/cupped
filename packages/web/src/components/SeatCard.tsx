import type { EquippedCosmeticView, PublicMatch } from "@cupped/sdk";
import { cx, ordinal, short } from "../lib/format";
import { isBotSeat, seatDisplayName, seatOwner } from "../lib/match";
import { SeatCosmetics } from "./Cosmetics";
import { Die } from "./Dice";

export function SeatCard({
  match,
  seat,
  mySeat,
  isTurn = false,
  thinking = false,
  compact = false,
  openHint,
  cup = null,
  dice = null,
}: {
  match: PublicMatch;
  seat: number;
  mySeat: number | null;
  isTurn?: boolean;
  thinking?: boolean;
  compact?: boolean;
  openHint?: string;
  /** Phase 8: cosmetics equipped by this seat's wallet (cosmetic only). */
  cup?: EquippedCosmeticView | null;
  dice?: EquippedCosmeticView | null;
}) {
  const joined = seat < match.playerCount;
  const owner = joined ? seatOwner(match, seat) : null;
  const mine = mySeat === seat;
  const active = joined && Boolean(match.active[seat]);
  const diceCount = joined ? (match.diceCount[seat] ?? 0) : 0;
  const finished = match.status === 6 || match.status === 7;
  const isWinner = finished && match.winnerSeat === seat;
  const outIndex = joined && !active && match.eliminationOrder.includes(seat)
    ? match.eliminationOrder.indexOf(seat)
    : -1;
  const streaks = joined ? (match.timeoutStreaks[seat] ?? 0) : 0;

  let roleLine: string;
  if (seat === 0) {
    roleLine = mine ? "You · Host" : isBotSeat(match, seat) ? "Bot · Host" : "Host";
  } else roleLine = mine ? "You · Challenger" : "Challenger";
  if (!joined) roleLine = "Seat open";

  return (
    <article
      className={cx(
        "seat-card",
        mine && "is-mine",
        isTurn && "is-turn",
        joined && !active && "is-out",
        isWinner && "is-winner",
        compact && "seat-card--compact",
      )}
      data-testid={`seat-${seat}`}
      data-seat={seat}
      data-active={joined && active ? "true" : "false"}
    >
      <header className="seat-card__head">
        <div className="seat-card__ident">
          <span className="seat-card__role">
            {roleLine}
            {mine && <span className="seat-card__you">you</span>}
          </span>
          <span className="seat-card__addr mono">{owner ? short(owner, 5) : "Waiting…"}</span>
        </div>
        {isTurn && active && (
          <span className="seat-card__turn">
            <span className="dot dot--live pulse" /> {thinking ? "Thinking" : "On turn"}
          </span>
        )}
        {isWinner && <span className="seat-card__crown">Winner</span>}
      </header>

      {!joined ? (
        <div className="seat-card__empty">
          <Die size="sm" empty />
          <span>{openHint ?? "Waiting for a challenger"}</span>
        </div>
      ) : (
        <>
          <div className="seat-card__count-row">
            <span className="seat-card__count" data-testid={`seat-${seat}-count`}>
              {active || !finished ? diceCount : 0}
            </span>
            <span className="seat-card__count-label">
              {active
                ? diceCount === 1
                  ? "die left"
                  : "dice left"
                : isWinner
                  ? "takes the pot"
                  : outIndex >= 0
                    ? `out · ${ordinal(outIndex + 1)}`
                    : "eliminated"}
            </span>
          </div>
          <SeatCosmetics cup={cup} dice={dice} prefix={`seat-${seat}`} />
          <div className="seat-card__pips" aria-hidden="true">
            {Array.from({ length: Math.max(0, Math.min(5, diceCount)) }, (_, i) => (
              <span key={i} className={cx("cup-chip", !active && "is-dim")}>
                <Die size="xs" hidden />
              </span>
            ))}
            {active && diceCount === 0 && <span className="dice-row__note">No dice</span>}
          </div>
          {(streaks > 0 || diceCount < match.startingDice) && active && (
            <div className="seat-card__flags">
              {streaks > 0 && (
                <span className="flag flag--amber">
                  {streaks} timeout{streaks > 1 ? "s" : ""}
                </span>
              )}
              {diceCount < match.startingDice && (
                <span className="flag flag--muted">
                  lost {match.startingDice - diceCount}
                </span>
              )}
            </div>
          )}
        </>
      )}
    </article>
  );
}
