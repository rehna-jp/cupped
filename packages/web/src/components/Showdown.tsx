import type { PublicMatch } from "@cupped/sdk";
import { cx, short } from "../lib/format";
import { seatDisplayName, type ShowdownInfo } from "../lib/match";
import { Die, DiceRow } from "./Dice";

export function Showdown({
  data,
  match,
  mySeat,
  onDismiss,
}: {
  data: ShowdownInfo;
  match: PublicMatch;
  mySeat: number | null;
  onDismiss: () => void;
}) {
  const bidder = seatDisplayName(match, data.bidderSeat, mySeat);
  const challenger = seatDisplayName(match, data.challengerSeat, mySeat);
  const loser = seatDisplayName(match, data.loserSeat, mySeat);
  const iLost = mySeat === data.loserSeat;
  const bidderPossessive = data.bidderSeat === mySeat ? "your" : `${bidder}'s`;

  return (
    <div
      className="showdown"
      data-testid="showdown"
      data-round={data.round}
      data-bidder-seat={data.bidderSeat}
      data-challenger-seat={data.challengerSeat}
      data-loser-seat={data.loserSeat}
      data-bidder-wins={data.bidderWins ? "true" : "false"}
      role="dialog"
      aria-label={`Showdown round ${data.round}`}
      onClick={(e) => {
        if (e.target === e.currentTarget) onDismiss();
      }}
    >
      <div className="showdown__card">
        <div className="showdown__top">
          <span className="eyebrow">Showdown · Round {data.round}</span>
          <span
            className={cx(
              "verdict-chip",
              data.bidderWins ? "verdict-chip--stands" : "verdict-chip--bluff",
            )}
          >
            {data.bidderWins ? "Bid stands" : "Bluff called"}
          </span>
        </div>

        <h3 className="showdown__title">
          {challenger} called {bidderPossessive} bid of{" "}
          <span className="nowrap">
            {data.bidQty} × <Die value={data.bidFace} size="xs" />
          </span>
        </h3>

        <div className="showdown__count">
          <span className="showdown__count-num" data-testid="showdown-actual">
            {data.actualCount}
          </span>
          <span className="showdown__count-label">
            {data.bidFace === 1 ? "ones" : `${data.bidFace}s`} showing across all hands
            <span className="showdown__count-need">
              {data.bidQty} needed · {data.bidderWins ? "the bid holds" : "the bid falls short"}
            </span>
          </span>
        </div>

        <div className="showdown__hands">
          {Array.from({ length: data.playerCount }, (_, seat) => {
            const values = data.revealedDice[seat] ?? [];
            const isLoser = seat === data.loserSeat;
            return (
              <div key={seat} className={cx("showdown__hand", isLoser && "is-loser")}>
                <div className="showdown__hand-head">
                  <span className="showdown__hand-name">
                    {seatDisplayName(match, seat, mySeat)}
                    <span className="mono showdown__hand-addr">
                      {short(match.players[seat] ?? "", 4)}
                    </span>
                  </span>
                  {isLoser && (
                    <span className="flag flag--danger" data-testid="showdown-loser">
                      {data.loserEliminated ? "Out" : "−1 die"}
                    </span>
                  )}
                </div>
                <DiceRow values={values} size="sm" highlightFace={data.bidFace} />
              </div>
            );
          })}
        </div>

        <p className="showdown__verdict" data-testid="showdown-verdict">
          {data.bidderWins
            ? `${challenger} lost the call — ${data.bidderSeat === mySeat ? "you keep" : `${bidder} keeps`} the claim. `
            : `Caught — ${bidder} overreached. `}
          <strong>{loser}</strong>{" "}
          {iLost
            ? data.loserEliminated
              ? "lose the last die and are out of the match."
              : `lose one die and drop to ${data.loserDiceRemaining}.`
            : data.loserEliminated
              ? "loses the last die and is out of the match."
              : `loses one die and drops to ${data.loserDiceRemaining}.`}
          {iLost && !data.loserEliminated ? " Shake it off." : ""}
        </p>

        <button
          className="btn btn--primary"
          onClick={onDismiss}
          data-testid="showdown-continue"
        >
          Continue
        </button>
      </div>
    </div>
  );
}
