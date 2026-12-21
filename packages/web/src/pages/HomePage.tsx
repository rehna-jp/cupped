import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  DEFAULT_STAKE_LAMPORTS,
  MIN_STAKE_LAMPORTS,
  describeError,
  joinMatchTx,
  makeProgram,
  matchPda,
  type PublicConfig,
} from "@cupped/sdk";
import { baseConnection, fetchConfig } from "../lib/chain";
import { createBotChallenge } from "../lib/bot";
import { sol, cx } from "../lib/format";
import { loadRecentTables, rememberTable, timeAgo } from "../lib/recent";
import { createTableOnChain } from "../lib/tables";
import { useSession } from "../state/SessionContext";
import { useToast } from "../state/ToastContext";
import { Die } from "../components/Dice";

/** Parse a SOL decimal string into lamports without floating point rounding surprises. */
export function parseSolToLamports(input: string): bigint | null {
  const text = input.trim();
  if (!/^\d+(\.\d{0,9})?$/.test(text)) return null;
  const [whole, frac = ""] = text.split(".");
  const lamports = BigInt(whole!) * 1_000_000_000n + BigInt((frac + "000000000").slice(0, 9));
  return lamports;
}

const PRESETS = ["0.001", "0.005", "0.01"];

export function HomePage() {
  const session = useSession();
  const toast = useToast();
  const navigate = useNavigate();
  const [config, setConfig] = useState<PublicConfig | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);
  const [stakeText, setStakeText] = useState("0.001");
  const [creating, setCreating] = useState(false);
  const [playingBot, setPlayingBot] = useState(false);
  const [recent, setRecent] = useState(() => loadRecentTables());
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    fetchConfig()
      .then((c) => {
        if (mounted.current) {
          setConfig(c);
          setStakeText(sol(c.minStake, 9).replace(/,/g, ""));
          setConfigError(null);
        }
      })
      .catch((e) => {
        if (mounted.current) setConfigError(describeError(e));
      });
    return () => {
      mounted.current = false;
    };
  }, []);

  const minStake = config ? BigInt(config.minStake) : MIN_STAKE_LAMPORTS;
  const maxStake = config ? BigInt(config.maxStake) : 1_000_000_000n;
  const stakeLamports = parseSolToLamports(stakeText);
  const stakeValid =
    stakeLamports !== null && stakeLamports >= minStake && stakeLamports <= maxStake;
  const feePct = config ? config.feeBps / 100 : 2.5;
  const turnSeconds = config?.turnSeconds ?? 20;

  const onCreate = useCallback(async () => {
    if (creating) return;
    if (!stakeValid || stakeLamports === null) {
      toast.error(
        `Stake must be between ${sol(minStake, 9)} and ${sol(maxStake, 6)} devnet SOL.`,
      );
      return;
    }
    setCreating(true);
    try {
      const ok = await session.ensureFunded();
      if (!ok) {
        toast.error("Couldn't fund this session wallet from the faucet — top up from the wallet menu.");
        return;
      }
      const created = await createTableOnChain(session.keypair, stakeLamports);
      rememberTable({
        matchId: created.matchId,
        createdAt: Date.now(),
        role: "host",
        stake: created.stake,
      });
      setRecent(loadRecentTables());
      toast.success(`Table #${created.matchId} opened — stake locked in the vault.`);
      navigate(`/t/${created.matchId}`);
    } catch (e) {
      toast.error(describeError(e));
    } finally {
      if (mounted.current) setCreating(false);
    }
  }, [creating, stakeValid, stakeLamports, minStake, maxStake, session, toast, navigate]);

  const onPlayBot = useCallback(async () => {
    if (playingBot || creating) return;
    if (!stakeValid || stakeLamports === null) {
      toast.error(
        `Stake must be between ${sol(minStake, 9)} and ${sol(maxStake, 6)} devnet SOL.`,
      );
      return;
    }
    setPlayingBot(true);
    try {
      // One click: auto-fund the fresh session wallet, let the house bot open its table,
      // then take the second seat from this browser.
      const ok = await session.ensureFunded();
      if (!ok) {
        toast.error("Couldn't fund this session wallet from the faucet — try again in a moment.");
        return;
      }
      const challenge = await createBotChallenge(stakeLamports);
      const { program } = makeProgram(baseConnection, session.keypair);
      await joinMatchTx(program, {
        player: session.keypair.publicKey,
        match: matchPda(challenge.matchId),
      });
      rememberTable({
        matchId: challenge.matchId,
        createdAt: Date.now(),
        role: "guest",
        stake: challenge.stake,
      });
      setRecent(loadRecentTables());
      toast.success(`Matched with the house bot at table #${challenge.matchId}.`);
      navigate(`/t/${challenge.matchId}`);
    } catch (e) {
      toast.error(describeError(e));
    } finally {
      if (mounted.current) setPlayingBot(false);
    }
  }, [
    playingBot,
    creating,
    stakeValid,
    stakeLamports,
    minStake,
    maxStake,
    session,
    toast,
    navigate,
  ]);

  return (
    <div className="home">
      <section className="hero">
        <div className="hero__copy">
          <span className="eyebrow">
            <span className="dot dot--live" /> Solana devnet · MagicBlock Private ER
          </span>
          <h1 className="hero__title">
            Liar's Dice, <em>kept under the cup.</em>
          </h1>
          <p className="hero__lede">
            Stake devnet SOL, roll five dice each inside a private enclave, and bluff your way to
            the pot. Your hand is readable only by you — not by your opponent, not by the lobby,
            not even by the dealer.
          </p>

          <div className="hero__chips" aria-label="Highlights">
            <span className="pill pill--emerald">Gasless rounds on the ER</span>
            <span className="pill pill--brass">VRF-rolled dice</span>
            <span className="pill pill--muted">Owner-only hands</span>
            <span className="pill pill--muted">Settles to Solana</span>
          </div>

          <div className="open-table card">
            <div className="open-table__head">
              <div>
                <span className="label">Open a two-seat table</span>
                <p className="fine">
                  Stake {sol(stakeLamports ?? minStake, 9)} SOL · winner takes the pot minus a{" "}
                  {feePct}% protocol fee · {turnSeconds}s turns
                </p>
              </div>
              <span className="pot-preview" data-testid="pot-preview">
                <span>Pot</span>
                <strong>
                  {sol((stakeLamports ?? 0n) * 2n, 6)} <em>SOL</em>
                </strong>
              </span>
            </div>

            <div className="stake-picker">
              <div className="stake-presets" role="group" aria-label="Stake presets">
                {PRESETS.map((p) => {
                  const lp = parseSolToLamports(p)!;
                  const disabled = lp < minStake || lp > maxStake;
                  return (
                    <button
                      key={p}
                      type="button"
                      className={cx("stake-chip", stakeText === p && "is-selected")}
                      onClick={() => setStakeText(p)}
                      disabled={disabled}
                      data-testid={`stake-${p}`}
                    >
                      {p} SOL
                    </button>
                  );
                })}
              </div>
              <label className="stake-custom">
                <span className="label">Custom</span>
                <span className="stake-custom__field">
                  <input
                    className="input mono"
                    inputMode="decimal"
                    value={stakeText}
                    onChange={(e) => setStakeText(e.target.value.replace(/[^0-9.]/g, ""))}
                    aria-label="Stake in SOL"
                    data-testid="stake-input"
                  />
                  <span className="stake-custom__suffix">SOL</span>
                </span>
              </label>
            </div>
            {!stakeValid && stakeLamports !== null && (
              <p className="field-error">
                Devnet stake must be between {sol(minStake, 9)} and {sol(maxStake, 6)} SOL.
              </p>
            )}

            <div className="open-table__actions">
              <button
                type="button"
                className="btn btn--challenge btn--lg open-table__bot"
                onClick={() => void onPlayBot()}
                disabled={playingBot || creating || !stakeValid}
                data-testid="play-bot"
              >
                {playingBot ? (
                  <>
                    <span className="spinner spinner--dark" /> Seating you with the bot…
                  </>
                ) : (
                  <>
                    Play vs Bot
                    <span className="btn__sub">
                      One click · auto-funds your devnet session · the bot stakes the other half
                    </span>
                  </>
                )}
              </button>
              <button
                type="button"
                className="btn btn--primary btn--lg"
                onClick={() => void onCreate()}
                disabled={creating || playingBot || !stakeValid}
                data-testid="open-table"
              >
                {creating ? (
                  <>
                    <span className="spinner spinner--dark" /> Opening the table…
                  </>
                ) : (
                  <>
                    Open a table
                    <span className="btn__sub">Signs with this browser's session wallet</span>
                  </>
                )}
              </button>
              <Link to="/lobby" className="btn btn--ghost btn--lg" data-testid="browse-lobby">
                Browse open tables
              </Link>
            </div>
            <p className="fine open-table__fine">
              Devnet only — never send real funds. Your session wallet is funded from the devnet
              faucet automatically when low. You'll get an invite link to send your opponent.
            </p>
            {configError && (
              <p className="field-error">
                Couldn't read the devnet Config account: {configError}
              </p>
            )}
          </div>
        </div>

        <div className="hero__art" aria-hidden="true">
          <div className="hero__cup">
            <div className="hero__cup-rim" />
            <div className="hero__cup-body">
              <div className="hero__dice-cluster">
                <span className="hero-die hero-die--a">
                  <Die value={5} size="lg" />
                </span>
                <span className="hero-die hero-die--b">
                  <Die value={3} size="md" />
                </span>
                <span className="hero-die hero-die--c">
                  <Die value={6} size="sm" />
                </span>
              </div>
            </div>
          </div>
          <div className="hero__caption">
            <span className="mono">READABLE BY YOU ONLY</span>
            <span>encrypted inside the enclave</span>
          </div>
        </div>
      </section>

      <section className="steps">
        <article className="step card">
          <span className="step__num">01</span>
          <h2>Stake &amp; sit</h2>
          <p>
            Both players lock the same stake in the program-owned vault on Solana. Open the table,
            send the invite link, and your opponent takes the other seat.
          </p>
        </article>
        <article className="step card">
          <span className="step__num">02</span>
          <h2>Roll under the cup</h2>
          <p>
            The match and both hands delegate to a MagicBlock Private ER. Switchboard VRF rolls
            five dice per hand inside the enclave and commits to them on-chain. Each player reads
            only their own hand through an owner-only permission.
          </p>
        </article>
        <article className="step card">
          <span className="step__num">03</span>
          <h2>Bid, call &amp; collect</h2>
          <p>
            Raise the count or the face, or call the bluff. A challenge reveals every hand and
            verifies it against the on-chain commitment. Lose a die, run out, and the last player
            standing takes the pot.
          </p>
        </article>
      </section>

      <section className="why card">
        <div className="why__copy">
          <span className="eyebrow">Why it's fair</span>
          <h2>Bluffing only works if nobody can peek.</h2>
          <p>
            On a public-chain dice game, every hand is visible to anyone watching the mempool or
            reading accounts. Cupped keeps hands encrypted inside a Trusted Execution Environment:
            before a challenge, no account, log, event or API response contains a hidden die or
            salt. When a challenge is called, the program writes the reveal on-chain so anyone can
            check the commitments.
          </p>
        </div>
        <ul className="why__list">
          <li>
            <strong>Hidden dice never leak.</strong> Before reveal, the base layer and public APIs
            only expose bids, dice counts and commitments.
          </li>
          <li>
            <strong>VRF, not a server RNG.</strong> Dice come from Switchboard randomness
            requested on-chain and fulfilled inside the ER.
          </li>
          <li>
            <strong>Scrubbed before settlement.</strong> At match end, every hand is zeroed inside
            the TEE before undelegating, then one action pays the vault.
          </li>
        </ul>
      </section>

      {recent.length > 0 && (
        <section className="recent">
          <div className="section-head">
            <h2>Your recent tables</h2>
            <span className="fine">Saved locally in this browser — the chain is the source of truth.</span>
          </div>
          <div className="recent__grid">
            {recent.map((r) => (
              <Link key={r.matchId} to={`/t/${r.matchId}`} className="recent-card card">
                <div className="recent-card__top">
                  <span className="table-id mono">#{r.matchId}</span>
                  <span className="pill pill--muted">{r.role === "host" ? "You hosted" : "You joined"}</span>
                </div>
                <div className="recent-card__meta">
                  <span>Stake {sol(r.stake, 6)} SOL</span>
                  <span className="fine">{timeAgo(r.createdAt)}</span>
                </div>
              </Link>
            ))}
          </div>
        </section>
      )}

      <section className="faq card">
        <h2>The quick rules</h2>
        <div className="faq__grid">
          <div>
            <h3>Bidding</h3>
            <p>
              A bid claims a count and a face: <em>"at least 3 fours across all dice in play."</em>{" "}
              Each raise must add dice, or keep the count and raise the face. Ones are not wild.
            </p>
          </div>
          <div>
            <h3>Calling the bluff</h3>
            <p>
              You can challenge a bid you didn't make. Both hands are revealed and counted. If the
              bid holds, the challenger loses a die; if it falls short, the bidder loses a die.
            </p>
          </div>
          <div>
            <h3>Winning</h3>
            <p>
              Each player starts with five dice. At zero dice you're out. The last player with dice
              wins the pot. Let the {turnSeconds}s clock run out and anyone can claim the timeout to
              lose a die.
            </p>
          </div>
        </div>
      </section>
    </div>
  );
}

export { DEFAULT_STAKE_LAMPORTS };
