import { useEffect, useState } from "react";
import type { PublicMatch } from "@cupped/sdk";
import { bidIsValid, cheapestRaise, totalDice } from "../lib/match";
import { cx } from "../lib/format";
import { Die } from "./Dice";

function modalFace(dice: number[]): number {
  if (dice.length === 0) return 1;
  const counts = [0, 0, 0, 0, 0, 0, 0];
  for (const d of dice) if (d >= 1 && d <= 6) counts[d] = (counts[d] ?? 0) + 1;
  let best = 1;
  for (let f = 2; f <= 6; f++) if ((counts[f] ?? 0) > (counts[best] ?? 0)) best = f;
  return best;
}

export function BidPad({
  match,
  ownDice,
  canChallenge,
  bidderName,
  busy,
  expired,
  onBid,
  onChallenge,
}: {
  match: PublicMatch;
  ownDice: number[];
  canChallenge: boolean;
  bidderName: string;
  busy: "bid" | "challenge" | null;
  expired: boolean;
  onBid: (quantity: number, face: number) => void;
  onChallenge: () => void;
}) {
  const total = totalDice(match);
  const standing =
    match.standingBidQty > 0
      ? { quantity: match.standingBidQty, face: match.standingBidFace }
      : null;
  const diceKey = ownDice.join("");
  const resetKey = `${match.round}:${match.bidsInRound}:${standing?.quantity ?? 0}:${standing?.face ?? 0}:${total}:${diceKey}`;

  // Default selection resets whenever the table state moves on. Derived each render; the local
  // stepper overrides are cleared when `resetKey` changes.
  const suggested = standing ? cheapestRaise(standing, total) : { quantity: 1, face: modalFace(ownDice) };
  const [override, setOverride] = useStateFor(resetKey, suggested);
  const quantity = override.quantity;
  const face = override.face;

  const check = bidIsValid(match, quantity, face);
  const disabled = busy !== null || expired;
  const mustRaise = standing !== null;
  const maxQty = Math.max(1, total);

  return (
    <div className="bidpad">
      <div className="bidpad__tip" data-testid="bidpad-rule-tip">
        <strong>How a turn works:</strong> Bid on how many of one number exist across{" "}
        <strong>all {total} dice</strong> (both cups combined) — or call the other player&apos;s bluff.
      </div>
      <div className="bidpad__col">
        <div className="bidpad__head">
          <span className="label">{mustRaise ? "Raise the bid" : "Open the bidding"}</span>
          <span className="fine">
            {standing
              ? `Standing: ${standing.quantity} × ${standing.face} by ${bidderName}`
              : `${total} dice in play`}
          </span>
        </div>

        <div className="bidpad__qty-row">
          <span className="bidpad__field-label">Count</span>
          <div className="stepper">
            <button
              type="button"
              className="stepper__btn"
              onClick={() =>
                setOverride({ quantity: Math.max(1, quantity - 1), face })
              }
              disabled={disabled || quantity <= 1}
              aria-label="Fewer dice"
              data-testid="bid-qty-minus"
            >
              −
            </button>
            <output className="stepper__value mono" data-testid="bid-qty">
              {quantity}
            </output>
            <button
              type="button"
              className="stepper__btn"
              onClick={() =>
                setOverride({ quantity: Math.min(maxQty, quantity + 1), face })
              }
              disabled={disabled || quantity >= maxQty}
              aria-label="More dice"
              data-testid="bid-qty-plus"
            >
              +
            </button>
          </div>
          <span className="fine">
            of {total} in play{mustRaise ? ` · min ${standing.quantity}` : ""}
          </span>
        </div>

        <div className="bidpad__face-row">
          <span className="bidpad__field-label">Face</span>
          <div className="face-grid" role="group" aria-label="Bid face">
            {[1, 2, 3, 4, 5, 6].map((f) => (
              <button
                key={f}
                type="button"
                className={cx("face-btn", face === f && "is-selected")}
                onClick={() => setOverride({ quantity, face: f })}
                disabled={busy !== null}
                aria-pressed={face === f}
                aria-label={`Face ${f}`}
                data-testid={`bid-face-${f}`}
              >
                <Die value={f} size="sm" />
              </button>
            ))}
          </div>
        </div>

        <div className="bidpad__actions">
          <button
            type="button"
            className="btn btn--primary btn--lg"
            onClick={() => onBid(quantity, face)}
            disabled={disabled || !check.ok}
            data-testid="place-bid"
          >
            {busy === "bid" ? (
              <>
                <span className="spinner spinner--dark" /> Placing bid…
              </>
            ) : (
              <>
                Bid {quantity} × {face}
                <span className="btn__sub">
                  Claim at least {quantity} × {face} across all {total} dice
                </span>
              </>
            )}
          </button>
        </div>
        {!check.ok && !expired && <p className="bidpad__invalid">{check.message}</p>}
        {expired && (
          <p className="bidpad__invalid">
            The turn timer ran out — claim the timeout to move the round on.
          </p>
        )}
      </div>

      <div className={cx("bidpad__versus", !canChallenge && "is-muted")}>
        <span className="bidpad__or">or</span>
        <button
          type="button"
          className="btn btn--challenge btn--lg"
          onClick={onChallenge}
          disabled={disabled || !canChallenge}
          data-testid="challenge"
        >
          {busy === "challenge" ? (
            <>
              <span className="spinner" /> Calling the bluff…
            </>
          ) : (
            <>
              Call the bluff
              <span className="btn__sub">
                {canChallenge
                  ? `Reveal the dice against ${standing?.quantity} × ${standing?.face}`
                  : standing
                    ? "You made this bid — raise it instead"
                    : "Nothing to challenge yet"}
              </span>
            </>
          )}
        </button>
        <span className="fine bidpad__fine">
          A challenge reveals every hand and checks it against the on-chain commitment.
        </span>
      </div>
    </div>
  );
}

// Small helper that keeps local stepper overrides while a reset key is unchanged.
function useStateFor<T>(resetKey: string, initial: T): [T, (next: T) => void] {
  const [state, setState] = useState<{ key: string; value: T }>({ key: resetKey, value: initial });
  useEffect(() => {
    setState((cur) => (cur.key === resetKey ? cur : { key: resetKey, value: initial }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetKey]);
  if (state.key !== resetKey) {
    return [initial, (next: T) => setState({ key: resetKey, value: next })];
  }
  return [state.value, (next: T) => setState({ key: resetKey, value: next })];
}
