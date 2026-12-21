import type { PublicMatch, PublicVault } from "@cupped/sdk";
import { explorerTx, STATUS } from "@cupped/sdk";
import type { SettlementDetails } from "../lib/chain";
import { cx, shortSig, sol } from "../lib/format";
import {
  lastBidderSeat,
  lastChallengerSeat,
  payoutForMatch,
  revealedRow,
  seatDisplayName,
} from "../lib/match";
import { Die, DiceRow } from "./Dice";

export function ResultPanel({
  match,
  matchId,
  vault,
  settled,
  settlement,
  mySeat,
  onPlayAgain,
}: {
  match: PublicMatch;
  matchId: string;
  vault: PublicVault | null;
  settled: boolean;
  settlement: SettlementDetails | null;
  mySeat: number | null;
  onPlayAgain: () => void;
}) {
  const breakdown = payoutForMatch(match);
  const winnerSeat = match.winnerSeat;
  const winnerName = seatDisplayName(match, winnerSeat, mySeat);
  const iWon = mySeat !== null && mySeat === winnerSeat;
  const winnerAddr = match.players[winnerSeat] ?? "";
  const feePct = match.feeBps / 100;
  const hasReveal = match.lastRevealRound > 0;
  const settledState = settled ? (settlement ? "settled" : "confirmed") : "pending";
  const payoutFromEvent = settlement?.payouts[winnerSeat];
  const netLamports = payoutFromEvent && payoutFromEvent !== "0" ? payoutFromEvent : breakdown.net;

  return (
    <section
      className={cx("result-panel panel", iWon && "result-panel--win")}
      data-testid="result-panel"
      data-settled={settled ? "true" : "false"}
      data-winner-seat={winnerSeat}
      data-match-id={matchId}
    >
      <div className="result-panel__hero">
        <span className="eyebrow">Match complete · Table #{matchId}</span>
        <div className={cx("result-crest", iWon ? "result-crest--win" : "result-crest--loss")}>
          {iWon ? "♛" : "♟"}
        </div>
        <h2 className="result-panel__title" data-testid="result-title">
          {iWon ? "The pot is yours." : `${winnerName} takes the pot.`}
        </h2>
        <p className="result-panel__sub">
          {iWon
            ? mySeat === 0
              ? "You out-lasted the challenger and kept the pot."
              : "You took the host's seat and walked away with the pot."
            : `${
                winnerName === "Cupped Bot"
                  ? "The bot"
                  : winnerName === "Host"
                    ? "The host"
                    : winnerName
              } (${shortSig(winnerAddr)}) out-bluffed you this time.`}
        </p>
      </div>

      <div className="result-grid">
        <div className="result-stat">
          <span className="label">Pot</span>
          <strong>{sol(breakdown.pot, 5)} SOL</strong>
          <span className="fine">
            {match.playerCount} × {sol(match.stake, 5)} SOL staked
          </span>
        </div>
        <div className="result-stat">
          <span className="label">Protocol fee</span>
          <strong>{sol(breakdown.fee, 6)} SOL</strong>
          <span className="fine">{feePct}% of the pot</span>
        </div>
        <div className="result-stat result-stat--accent">
          <span className="label">{iWon ? "Your payout" : "Winner payout"}</span>
          <strong data-testid="result-payout">{sol(netLamports, 6)} SOL</strong>
          <span className="fine">
            {iWon ? `+${sol(BigInt(netLamports) - BigInt(match.stake), 6)} SOL over your stake` : `to ${winnerName}`}
          </span>
        </div>
      </div>

      <div
        className={cx("settle-box", settledState === "settled" && "is-settled", settledState === "pending" && "is-pending")}
        data-testid="settlement-status"
        data-state={settledState}
      >
        {settledState === "pending" ? (
          <>
            <span className="spinner" />
            <div className="settle-box__text">
              <strong>Settling on Solana…</strong>
              <span>
                Scrubbing every hidden hand to zeros inside the TEE, then committing once to pay
                the vault.
              </span>
            </div>
          </>
        ) : (
          <>
            <span className="settle-box__check">✓</span>
            <div className="settle-box__text">
              <strong>
                {settledState === "settled"
                  ? "Settled on Solana"
                  : "Base vault settled — locating the receipt…"}
              </strong>
              <span>
                {vault
                  ? `Vault distributed ${sol(vault.totalPaidOut, 6)} SOL (${sol(breakdown.net, 6)} payout + ${sol(breakdown.fee, 6)} fee).`
                  : "Paid from the on-chain vault."}
              </span>
            </div>
            {settlement && (
              <a
                className="settle-box__tx mono"
                href={explorerTx(settlement.sig)}
                target="_blank"
                rel="noreferrer"
                data-testid="settlement-sig"
                data-sig={settlement.sig}
                title={settlement.sig}
              >
                {shortSig(settlement.sig)} ↗
              </a>
            )}
          </>
        )}
      </div>

      {hasReveal && (
        <div className="result-reveal">
          <div className="result-reveal__head">
            <span className="label">Final showdown · Round {match.lastRevealRound}</span>
            <span className="fine">
              {seatDisplayName(match, lastChallengerSeat(match), mySeat)} called{" "}
              {lastBidderSeat(match) === mySeat
                ? "your"
                : `${seatDisplayName(match, lastBidderSeat(match), mySeat)}'s`}{" "}
              {match.lastBidQty} ×{" "}
              {match.lastBidFace} — {match.lastActualCount} showed.{" "}
              {match.lastBidderWins ? "The bid stood." : "The bluff was caught."}
            </span>
          </div>
          <div className="result-reveal__hands">
            {Array.from({ length: match.playerCount }, (_, seat) => (
              <div key={seat} className="result-reveal__hand">
                <span className="result-reveal__name">
                  {seatDisplayName(match, seat, mySeat)}
                  {seat === winnerSeat && <span className="flag flag--brass">Winner</span>}
                </span>
                <DiceRow values={revealedRow(match, seat)} size="sm" highlightFace={match.lastBidFace} />
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="result-panel__foot">
        <div className="result-panel__fair">
          <span className="fair-item">
            <strong>{match.round}</strong> rounds
          </span>
          <span className="fair-item">
            <strong>{match.vrfNonce}</strong> VRF rolls
          </span>
          <span className="fair-item">
            <span className="mini-die">
              <Die value={match.lastBidFace >= 1 && match.lastBidFace <= 6 ? match.lastBidFace : 1} size="xs" />
            </span>
            reveals verified against commitments
          </span>
        </div>
        <div className="row">
          <button className="btn btn--primary" onClick={onPlayAgain} data-testid="play-again">
            Open another table
          </button>
        </div>
      </div>

      <p className="fine result-panel__note">
        {match.status === STATUS.FINISHED
          ? "Base Match stays Finished with the committed winner; Vault.settled is the payout guard. "
          : ""}
        Hands were scrubbed to zeros inside the TEE before undelegation, and stakes were paid from
        the program-owned vault.
      </p>
    </section>
  );
}
