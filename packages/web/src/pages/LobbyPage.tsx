import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useNavigate } from "react-router-dom";
import { STATUS, describeError, type PublicConfig, type PublicMatch } from "@cupped/sdk";
import { fetchLobby, isLikelyPubkey } from "../lib/tables";
import { fetchApiMatches } from "../lib/publicApi";
import { isValidMatchId } from "../lib/chain";
import { cx, short, sol } from "../lib/format";
import { statusText } from "../lib/match";
import { timeAgo } from "../lib/recent";

type LobbyMatch = PublicMatch & { live?: boolean; settled?: boolean };

function TableRow({ match, open }: { match: LobbyMatch; open?: boolean }) {
  const pot = BigInt(match.stake) * BigInt(match.playerCount || 1);
  const settled = Boolean(match.settled) || match.status === STATUS.SETTLED;
  const watchable = !open && (Boolean(match.live) || match.status >= STATUS.FINISHED);
  return (
    <article
      className={cx("table-row card", open && "table-row--open")}
      data-testid={`lobby-table-${match.matchId}`}
      data-status={match.status}
      data-live={match.live ? "true" : "false"}
    >
      <div className="table-row__main">
        <span className="table-id mono">#{match.matchId}</span>
        <div className="table-row__who">
          <span className="table-row__host">
            Host <span className="mono">{short(match.host, 4)}</span>
          </span>
          <span className="fine">
            {match.playerCount}/{match.maxPlayers} seated · {timeAgo(match.createdAt * 1000)}
          </span>
        </div>
      </div>
      <div className="table-row__stats">
        <div className="table-stat">
          <span className="label">Stake</span>
          <strong className="mono">{sol(match.stake, 6)} SOL</strong>
        </div>
        <div className="table-stat">
          <span className="label">{open ? "Pot at start" : "Pot"}</span>
          <strong className="mono">{sol(pot, 6)} SOL</strong>
        </div>
        <div className="table-stat">
          <span className="label">Status</span>
          <span
            className={cx(
              "pill",
              open ? "pill--emerald" : settled ? "pill--muted" : "pill--emerald",
            )}
          >
            {open ? "Open" : statusText(match, settled)}
          </span>
        </div>
      </div>
      <div className="table-row__ctas">
        {watchable && (
          <Link
            to={`/watch/${match.matchId}`}
            className="btn btn--primary btn--sm"
            data-testid={`lobby-watch-${match.matchId}`}
          >
            {match.live && !settled ? "Watch live" : "Watch"}
          </Link>
        )}
        <Link
          to={`/t/${match.matchId}`}
          className={cx("btn btn--sm", watchable ? "btn--ghost" : "btn--primary")}
          data-testid={`lobby-open-${match.matchId}`}
        >
          {open ? "Take a seat" : "Open table"}
        </Link>
      </div>
    </article>
  );
}

export function LobbyPage() {
  const navigate = useNavigate();
  const [config, setConfig] = useState<PublicConfig | null>(null);
  const [matches, setMatches] = useState<LobbyMatch[]>([]);
  const [source, setSource] = useState<"indexer" | "base">("indexer");
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [joinId, setJoinId] = useState("");
  const mounted = useRef(true);
  const busy = useRef(false);

  const load = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    setRefreshing(true);
    try {
      let nextConfig: PublicConfig | null = null;
      let nextMatches: LobbyMatch[] | null = null;
      let nextSource: "indexer" | "base" = "indexer";
      try {
        const api = await fetchApiMatches();
        if (api.ok && api.config) {
          nextConfig = api.config;
          nextMatches = api.matches as LobbyMatch[];
        }
      } catch {
        nextMatches = null;
      }
      if (!nextMatches) {
        // Fallback: read the base layer directly if the indexer API is unreachable.
        const snap = await fetchLobby(24);
        nextConfig = snap.config;
        nextSource = "base";
        nextMatches = snap.recentMatches.map((m) => ({
          ...m,
          settled: m.status === STATUS.SETTLED || m.status === STATUS.FINISHED,
        }));
      }
      if (mounted.current) {
        setConfig(nextConfig);
        setMatches(nextMatches);
        setSource(nextSource);
        setError(null);
      }
    } catch (e) {
      if (mounted.current) setError(describeError(e));
    } finally {
      busy.current = false;
      if (mounted.current) {
        setLoaded(true);
        setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void load();
    const timer = window.setInterval(() => void load(), 5000);
    return () => {
      mounted.current = false;
      window.clearInterval(timer);
    };
  }, [load]);

  const openTables = matches.filter((m) => m.status === STATUS.OPEN && m.playerCount < m.maxPlayers);
  const inPlay = matches
    .filter((m) => m.status !== STATUS.OPEN)
    .sort((a, b) => Number(BigInt(b.matchId) - BigInt(a.matchId)))
    .slice(0, 12);

  function onJoinById(e: FormEvent) {
    e.preventDefault();
    const id = joinId.trim();
    if (!isValidMatchId(id)) return;
    navigate(`/t/${id}`);
  }

  return (
    <div className="lobby">
      <div className="lobby__head">
        <div>
          <span className="eyebrow">Lobby · devnet</span>
          <h1>Open tables</h1>
          <p className="page-lede">
            Tables and live matches are indexed from public Solana devnet accounts by the Cupped
            public API. Pick an open seat, watch a live table, or jump straight to a table number.
          </p>
        </div>
        <div className="lobby__head-actions">
          <Link to="/" className="btn btn--primary">
            Open a new table
          </Link>
          <button
            type="button"
            className="btn btn--ghost"
            onClick={() => void load()}
            disabled={refreshing}
            data-testid="lobby-refresh"
          >
            {refreshing ? "Refreshing…" : "Refresh"}
          </button>
        </div>
      </div>

      {config && (
        <div className="lobby__strip card">
          <div className="strip-item">
            <span className="label">Stake range</span>
            <strong className="mono">
              {sol(config.minStake, 6)} – {sol(config.maxStake, 6)} SOL
            </strong>
          </div>
          <div className="strip-item">
            <span className="label">Protocol fee</span>
            <strong className="mono">{config.feeBps / 100}%</strong>
          </div>
          <div className="strip-item">
            <span className="label">Turn clock</span>
            <strong className="mono">{config.turnSeconds}s</strong>
          </div>
          <div className="strip-item">
            <span className="label">Starting dice</span>
            <strong className="mono">{config.startingDice} each</strong>
          </div>
          <form className="strip-item strip-item--join" onSubmit={onJoinById}>
            <label className="label" htmlFor="join-id">
              Join by table # —
            </label>
            <div className="row">
              <input
                id="join-id"
                className="input mono input--sm"
                placeholder="e.g. 12"
                inputMode="numeric"
                value={joinId}
                onChange={(e) => setJoinId(e.target.value.replace(/[^0-9]/g, ""))}
                data-testid="join-id-input"
              />
              <button
                type="submit"
                className="btn btn--ghost btn--sm"
                disabled={!isValidMatchId(joinId.trim())}
                data-testid="join-id-go"
              >
                Go
              </button>
            </div>
          </form>
        </div>
      )}

      {error && (
        <div className="banner banner--error" role="alert">
          <strong>Couldn't read the lobby.</strong> {error}
          <button className="btn btn--ghost btn--sm" onClick={() => void load()}>
            Retry
          </button>
        </div>
      )}

      <section className="lobby__section">
        <div className="section-head">
          <h2>
            Waiting for a challenger{" "}
            <span className="count-badge" data-testid="open-count">
              {openTables.length}
            </span>
          </h2>
          {loaded && openTables.length === 0 && (
            <span className="fine">Nothing open right now — start one and send the link.</span>
          )}
        </div>
        {!loaded ? (
          <div className="lobby__skeleton">
            <div className="skeleton-line" />
            <div className="skeleton-line" />
          </div>
        ) : openTables.length === 0 ? (
          <div className="empty card">
            <div className="empty__art">
              <span className="cup-chip">
                <span className="die die--md die--empty" />
              </span>
            </div>
            <h3>No open tables on devnet.</h3>
            <p>
              Open a table, stake devnet SOL, and share the invite link with your opponent. Your
              table shows up here the moment it's created.
            </p>
            <Link to="/" className="btn btn--primary">
              Open the first table
            </Link>
          </div>
        ) : (
          <div className="lobby__list">
            {openTables.map((m) => (
              <TableRow key={m.matchId} match={m} open />
            ))}
          </div>
        )}
      </section>

      <section className="lobby__section">
        <div className="section-head">
          <h2>Live &amp; recent tables</h2>
          <span className="fine" data-testid="lobby-source">
            {source === "indexer"
              ? "Public indexer · base-layer accounts + unauthenticated Private ER public Match reads"
              : "Direct base-layer read (indexer API unavailable)"}
          </span>
        </div>
        {inPlay.length === 0 ? (
          <p className="fine lobby__none">No other tables yet.</p>
        ) : (
          <div className="lobby__list">
            {inPlay.map((m) => (
              <TableRow key={m.matchId} match={m} />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

// referenced only to keep the helper available for future address-based lookups
void isLikelyPubkey;
