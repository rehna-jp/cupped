// Phase 12: third-party Provable Fairness verifier (/m/:matchId/fairness & /fairness).
// Runs inside SpectatorShell with zero wallet/localStorage access.
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import {
  ITEM_SLOT_NAMES,
  PACK_TYPE_NAMES,
  RARITY_NAMES,
  handFromRandomness,
} from "@cupped/rules";
import { explorerAddress, explorerTx } from "@cupped/sdk";
import { cx, short, shortSig, sol } from "../lib/format";
import {
  fetchMatchFairness,
  fetchPackFairness,
  fetchRecentFairness,
  tamperHexString,
  verifyHandCommitmentClient,
  verifyPackDrawClient,
  verifyShowdownAndVault,
  type MatchFairnessResponse,
  type PackFairnessResponse,
  type RecentFairnessList,
} from "../lib/fairness";
import { DiceRow } from "../components/Dice";

const SAMPLE_RANDOMNESS = "7b".repeat(32);
const SAMPLE_ROUND = 1;
const SAMPLE_SEAT = 0;
const SAMPLE_HAND = handFromRandomness(SAMPLE_RANDOMNESS, SAMPLE_ROUND, SAMPLE_SEAT, 5);

const CLI_SNIPPET = `import { computeHandCommitmentHex, drawPack } from "@cupped/rules";

// 1) Verify a hand commitment: sha256(dice_padded[5] || round_u64_le || seat_u8 || salt[16])
const commitment = computeHandCommitmentHex([2, 5, 1, 6, 3], 1, 0, "<32-hex-char-salt>");

// 2) Verify a pack draw against on-chain PackDraw.randomness
const items = drawPack(0, "<64-hex-char-randomness>");`;

export function FairnessPage() {
  const { matchId: routeMatchId } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();

  const [recent, setRecent] = useState<RecentFairnessList | null>(null);
  const [matchInput, setMatchInput] = useState(routeMatchId ?? "");
  const [packInput, setPackInput] = useState(searchParams.get("pack") ?? "");

  const [matchData, setMatchData] = useState<MatchFairnessResponse | null>(null);
  const [matchError, setMatchError] = useState<string | null>(null);
  const [matchLoading, setMatchLoading] = useState(false);

  const [packData, setPackData] = useState<PackFairnessResponse | null>(null);
  const [packError, setPackError] = useState<string | null>(null);
  const [packLoading, setPackLoading] = useState(false);
  const [packRandomnessInput, setPackRandomnessInput] = useState("");
  const [packTampered, setPackTampered] = useState(false);

  // Interactive "Verify yourself" hand commitment sandbox
  const [diceInput, setDiceInput] = useState(SAMPLE_HAND.dice.join(","));
  const [roundInput, setRoundInput] = useState(String(SAMPLE_ROUND));
  const [seatInput, setSeatInput] = useState(String(SAMPLE_SEAT));
  const [saltInput, setSaltInput] = useState(SAMPLE_HAND.saltHex);
  const [expectedCommitInput, setExpectedCommitInput] = useState(SAMPLE_HAND.commitmentHex);
  const [handTampered, setHandTampered] = useState(false);
  const [copiedSnippet, setCopiedSnippet] = useState(false);

  const loadMatch = useCallback(async (id: string) => {
    if (!/^\d{1,20}$/.test(id)) return;
    setMatchLoading(true);
    setMatchError(null);
    try {
      const res = await fetchMatchFairness(id);
      setMatchData(res);
      if (res.packGrant && !searchParams.get("pack")) {
        setPackInput(res.packGrant.packId);
      }
    } catch (e: any) {
      setMatchData(null);
      setMatchError(e?.message ?? String(e));
    } finally {
      setMatchLoading(false);
    }
  }, [searchParams]);

  const loadPack = useCallback(async (id: string) => {
    if (!/^\d{1,20}$/.test(id)) return;
    setPackLoading(true);
    setPackError(null);
    try {
      const res = await fetchPackFairness(id);
      setPackData(res);
      setPackRandomnessInput(res.pack.randomness);
      setPackTampered(false);
    } catch (e: any) {
      setPackData(null);
      setPackError(e?.message ?? String(e));
    } finally {
      setPackLoading(false);
    }
  }, []);

  // Load recent matches/packs for quick navigation.
  useEffect(() => {
    let alive = true;
    void fetchRecentFairness()
      .then((list) => {
        if (!alive) return;
        setRecent(list);
        if (!routeMatchId && !matchInput && list.matches[0]) {
          setMatchInput(list.matches[0].matchId);
        }
        if (!searchParams.get("pack") && !packInput && list.packs[0]) {
          setPackInput(list.packs[0].packId);
        }
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (routeMatchId) {
      setMatchInput(routeMatchId);
      void loadMatch(routeMatchId);
    }
  }, [routeMatchId, loadMatch]);

  const queryPackId = searchParams.get("pack");
  useEffect(() => {
    const target = queryPackId ?? matchData?.packGrant?.packId ?? recent?.packs[0]?.packId ?? "";
    if (target && (!packData || packData.packId !== target)) {
      setPackInput(target);
      void loadPack(target);
    }
  }, [queryPackId, matchData?.packGrant?.packId, recent?.packs, loadPack]);

  const showdownCheck = useMemo(() => {
    if (!matchData) return null;
    return verifyShowdownAndVault(matchData.match, matchData.vault);
  }, [matchData]);

  const packVerification = useMemo(() => {
    if (!packData) return null;
    return verifyPackDrawClient(packData.pack, packData.packConfig, packRandomnessInput);
  }, [packData, packRandomnessInput]);

  const handVerification = useMemo(() => {
    const dice = diceInput
      .split(/[,\s]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => Number(s));
    return verifyHandCommitmentClient({
      dice,
      round: Number(roundInput),
      seat: Number(seatInput),
      saltHex: saltInput,
      expectedCommitment: expectedCommitInput,
    });
  }, [diceInput, roundInput, seatInput, saltInput, expectedCommitInput]);

  const handleTamperPack = () => {
    if (!packData) return;
    if (packTampered) {
      setPackRandomnessInput(packData.pack.randomness);
      setPackTampered(false);
    } else {
      setPackRandomnessInput(tamperHexString(packData.pack.randomness));
      setPackTampered(true);
    }
  };

  const handleTamperDie = () => {
    if (handTampered) {
      setDiceInput(SAMPLE_HAND.dice.join(","));
      setHandTampered(false);
    } else {
      const tampered = [...SAMPLE_HAND.dice];
      tampered[0] = (tampered[0]! % 6) + 1;
      setDiceInput(tampered.join(","));
      setHandTampered(true);
    }
  };

  const handsAllZeroed =
    Boolean(matchData) &&
    matchData!.hands.length > 0 &&
    matchData!.hands.every((h) => h.baseZeroed);

  return (
    <div className="page fairness-page" data-testid="fairness-page">
      <section className="page-hero">
        <span className="eyebrow">Provable fairness · third-party verifiable · no wallet</span>
        <h1 className="page-title">
          {routeMatchId ? `Fairness proof · Table #${routeMatchId}` : "Verify Cupped Fairness"}
        </h1>
        <p className="page-lede">
          Inspect public match reveals, Private ER permission boundaries, scrubbed base-layer Hand
          PDAs, and VRF-backed pack draws. All cryptographic checks below execute locally in your
          browser using <span className="mono">@cupped/rules</span> SHA-256.
        </p>

        <div className="fairness-pickers card">
          <form
            className="fairness-picker"
            onSubmit={(e) => {
              e.preventDefault();
              if (/^\d{1,20}$/.test(matchInput.trim())) {
                navigate(`/m/${matchInput.trim()}/fairness`);
              }
            }}
          >
            <label className="label" htmlFor="fairness-match-id">
              Inspect match ID
            </label>
            <div className="row">
              <input
                id="fairness-match-id"
                type="text"
                className="input input--sm mono"
                value={matchInput}
                onChange={(e) => setMatchInput(e.target.value)}
                placeholder="e.g. 21"
                data-testid="fairness-match-input"
              />
              <button type="submit" className="btn btn--primary btn--sm" data-testid="fairness-match-go">
                Verify match
              </button>
            </div>
            {recent && recent.matches.length > 0 && (
              <div className="fairness-quick">
                <span className="fine">Recent:</span>
                {recent.matches.slice(0, 6).map((m) => (
                  <Link
                    key={m.matchId}
                    to={`/m/${m.matchId}/fairness`}
                    className={cx("filter-chip mono", routeMatchId === m.matchId && "is-active")}
                  >
                    #{m.matchId}
                  </Link>
                ))}
              </div>
            )}
          </form>

          <form
            className="fairness-picker"
            onSubmit={(e) => {
              e.preventDefault();
              const id = packInput.trim();
              if (/^\d{1,20}$/.test(id)) {
                setSearchParams({ pack: id });
                void loadPack(id);
              }
            }}
          >
            <label className="label" htmlFor="fairness-pack-id">
              Inspect pack draw ID
            </label>
            <div className="row">
              <input
                id="fairness-pack-id"
                type="text"
                className="input input--sm mono"
                value={packInput}
                onChange={(e) => setPackInput(e.target.value)}
                placeholder="e.g. 17"
                data-testid="fairness-pack-input"
              />
              <button type="submit" className="btn btn--primary btn--sm" data-testid="fairness-pack-go">
                Verify pack
              </button>
            </div>
            {recent && recent.packs.length > 0 && (
              <div className="fairness-quick">
                <span className="fine">Recent packs:</span>
                {recent.packs.slice(0, 6).map((p) => (
                  <button
                    key={p.packId}
                    type="button"
                    className={cx("filter-chip mono", packData?.packId === p.packId && "is-active")}
                    onClick={() => {
                      setPackInput(p.packId);
                      setSearchParams({ pack: p.packId });
                      void loadPack(p.packId);
                    }}
                  >
                    #{p.packId}
                  </button>
                ))}
              </div>
            )}
          </form>
        </div>
      </section>

      {matchLoading && (
        <div className="empty card">
          <span className="spinner" /> Loading match #{routeMatchId} fairness proof…
        </div>
      )}
      {matchError && (
        <div className="empty card">
          <p>{matchError}</p>
        </div>
      )}

      {matchData && showdownCheck && (
        <>
          <section className="fairness-section card" data-testid="fairness-match-checks">
            <div className="fairness-section__head">
              <div>
                <span className="eyebrow">Match #{matchData.matchId} · On-chain &amp; Showdown Audit</span>
                <h2>Dice reveal, VRF nonce &amp; vault invariants</h2>
              </div>
              <span
                className={cx(
                  "pill",
                  showdownCheck.allPassed && (!matchData.settled || handsAllZeroed)
                    ? "pill--emerald"
                    : "pill--amber",
                )}
                data-testid="match-verify-status"
              >
                {showdownCheck.allPassed && (!matchData.settled || handsAllZeroed)
                  ? "Verified ✓"
                  : "Audit pending / incomplete"}
              </span>
            </div>

            <div className="fairness-kv-grid">
              <div className="fairness-kv">
                <span className="label">Match PDA</span>
                <a
                  href={explorerAddress(matchData.matchPda)}
                  target="_blank"
                  rel="noreferrer"
                  className="mono inline-link"
                >
                  {short(matchData.matchPda, 6)} ↗
                </a>
              </div>
              <div className="fairness-kv">
                <span className="label">Vault PDA</span>
                <a
                  href={explorerAddress(matchData.vaultPda)}
                  target="_blank"
                  rel="noreferrer"
                  className="mono inline-link"
                >
                  {short(matchData.vaultPda, 6)} ↗
                </a>
              </div>
              <div className="fairness-kv">
                <span className="label">VRF rolls (nonce)</span>
                <strong className="mono">{matchData.match.vrfNonce}</strong>
              </div>
              <div className="fairness-kv">
                <span className="label">Rounds played</span>
                <strong className="mono">{matchData.match.round}</strong>
              </div>
              <div className="fairness-kv">
                <span className="label">TEE validator</span>
                <span className="mono fine">{short(matchData.teeValidator, 6)}</span>
              </div>
              <div className="fairness-kv">
                <span className="label">Pot / Fee / Net</span>
                <strong className="mono">
                  {sol(showdownCheck.expectedPot, 4)} / {sol(showdownCheck.expectedFee, 5)} /{" "}
                  {sol(showdownCheck.expectedNet, 5)} SOL
                </strong>
              </div>
            </div>

            <div className="fairness-checks-list">
              <div className="fairness-check-row" data-pass={showdownCheck.revealedCountsMatch}>
                <span>{showdownCheck.revealedCountsMatch ? "✓" : "✗"}</span>
                <span>
                  Public face histogram matches revealed dice ([{showdownCheck.computedCounts.join(", ")}])
                </span>
              </div>
              <div className="fairness-check-row" data-pass={showdownCheck.actualCountMatches && showdownCheck.winnerLogicMatches}>
                <span>{showdownCheck.actualCountMatches && showdownCheck.winnerLogicMatches ? "✓" : "✗"}</span>
                <span>
                  {showdownCheck.hasReveal
                    ? `Final showdown (round ${matchData.match.lastRevealRound}): bid ${matchData.match.lastBidQty} × ${matchData.match.lastBidFace}, ${showdownCheck.computedActualCount} showed → ${matchData.match.lastBidderWins ? "bidder won" : "challenger won"}`
                    : "No challenge reveal recorded on public Match"}
                </span>
              </div>
              <div className="fairness-check-row" data-pass={showdownCheck.vaultMathMatches}>
                <span>{showdownCheck.vaultMathMatches ? "✓" : "✗"}</span>
                <span>
                  Vault accounting balanced ({matchData.vault?.settled ? `settled ${sol(matchData.vault.totalPaidOut, 5)} SOL` : "unsettled"})
                </span>
              </div>
              <div className="fairness-check-row" data-pass={!matchData.settled || handsAllZeroed}>
                <span>{!matchData.settled || handsAllZeroed ? "✓" : "…"}</span>
                <span>
                  Base-layer Hand PDAs post-settlement zeroed check (
                  {handsAllZeroed
                    ? "all seats dice=0, salt=0, round=0"
                    : "not yet scrubbed/undelegated"}
                  )
                </span>
              </div>
            </div>

            {showdownCheck.hasReveal && (
              <div className="result-reveal">
                <div className="result-reveal__head">
                  <span className="label">Revealed showdown · Round {matchData.match.lastRevealRound}</span>
                  <span className="fine">
                    On challenge, the ER program verified each Hand against its round commitment
                    before publishing these dice and zeroing commitments.
                  </span>
                </div>
                <div className="result-reveal__hands">
                  {Array.from({ length: matchData.match.playerCount }, (_, seat) => {
                    const dice = (matchData.match.revealedDice[seat] ?? []).filter(
                      (d) => d >= 1 && d <= 6,
                    );
                    return (
                      <div key={seat} className="result-reveal__hand">
                        <span className="result-reveal__name">
                          Seat {seat + 1} ({short(matchData.match.players[seat] ?? "", 4)})
                        </span>
                        <DiceRow values={dice} size="sm" highlightFace={matchData.match.lastBidFace} />
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {matchData.roundCommitments.length > 0 && (
              <div className="fairness-commits">
                <span className="label">Captured public round commitments</span>
                {matchData.roundCommitments.map((rc) => (
                  <div key={rc.round} className="fairness-commit-row">
                    <strong className="mono">Round {rc.round}</strong>
                    <div className="fairness-commit-hashes mono fine">
                      {rc.commitments.map((c, i) => (
                        <span key={i}>
                          S{i + 1}: {c.slice(0, 16)}…
                        </span>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="fairness-section card" data-testid="fairness-permissions">
            <div className="fairness-section__head">
              <div>
                <span className="eyebrow">Private Ephemeral Rollup · Access Control</span>
                <h2>Hand &amp; Permission PDAs</h2>
              </div>
              <span className="pill pill--muted">Owner-only TEE read policy</span>
            </div>
            <p className="fine">
              During live play on <span className="mono">{matchData.teeEndpoint}</span>, each Hand
              PDA is protected by an ER-local <span className="mono">EphemeralPermission</span>{" "}
              (<span className="mono">is_private = true</span>, owner flags <span className="mono">14</span>,
              program flags <span className="mono">0</span>). At match end, <span className="mono">scrub_hand</span>{" "}
              zeroes dice &amp; salt inside the TEE and closes the permission before undelegation.
            </p>
            <div className="fairness-table">
              {matchData.hands.map((h) => (
                <div key={h.seat} className="fairness-hand-row" data-testid={`fairness-hand-${h.seat}`}>
                  <div>
                    <strong>Seat {h.seat + 1}</strong>
                    <div className="mono fine">{short(h.player, 6)}</div>
                  </div>
                  <div className="mono fine">
                    <div>
                      Hand:{" "}
                      <a href={explorerAddress(h.handPda)} target="_blank" rel="noreferrer" className="inline-link">
                        {short(h.handPda, 6)} ↗
                      </a>
                    </div>
                    <div>Perm: {short(h.permissionPda, 6)}</div>
                  </div>
                  <div>
                    <span className={cx("pill", h.baseZeroed ? "pill--emerald" : "pill--muted")}>
                      {h.baseZeroed ? "Base zeroed (dice=0, salt=0)" : h.baseOwner ? "Delegated / active" : "Not created"}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </section>

          <div className="fairness-two-col">
            <section className="fairness-section card" data-testid="fairness-txs">
              <div className="fairness-section__head">
                <div>
                  <span className="eyebrow">Solana Base Layer</span>
                  <h2>Base &amp; settlement transactions</h2>
                </div>
              </div>
              <p className="fine">
                TEE private move logs are redacted to third parties without player auth; base-layer
                escrow, delegation, and Magic Action settlement transactions are public below.
              </p>
              <div className="tx-list">
                {matchData.baseTxs.map((t) => (
                  <div key={t.signature} className="tx-row">
                    <div className="tx-row__top">
                      <a
                        href={explorerTx(t.signature)}
                        target="_blank"
                        rel="noreferrer"
                        className="mono inline-link"
                        data-testid={`fairness-match-tx-${t.signature}`}
                      >
                        {shortSig(t.signature)} ↗
                      </a>
                      <span className="fine mono">slot {t.slot}</span>
                    </div>
                    <div className="fine">
                      {t.instructions.length > 0 ? t.instructions.join(" → ") : "Transaction"}
                      {t.events.length > 0 && ` · events: ${t.events.map((e) => e.name).join(", ")}`}
                    </div>
                  </div>
                ))}
                {matchData.baseTxs.length === 0 && (
                  <p className="fine">No base transactions indexed for this match yet.</p>
                )}
              </div>
            </section>

            <section className="fairness-section card" data-testid="fairness-events">
              <div className="fairness-section__head">
                <div>
                  <span className="eyebrow">Public Indexer</span>
                  <h2>Event log ({matchData.events.length})</h2>
                </div>
                <Link to={`/watch/${matchData.matchId}`} className="btn btn--ghost btn--sm">
                  Spectator view →
                </Link>
              </div>
              <ol className="watch-event-list">
                {matchData.events
                  .slice()
                  .reverse()
                  .map((ev) => (
                    <li key={ev.seq} className="watch-event">
                      <div className="watch-event__meta">
                        <span className="watch-event__kind">{ev.type}</span>
                        <span className="fine mono">#{ev.seq}</span>
                      </div>
                      <p>{ev.summary}</p>
                    </li>
                  ))}
                {matchData.events.length === 0 && (
                  <li className="fine">
                    No in-memory indexer events retained for this match (the server records live
                    events while running).
                  </li>
                )}
              </ol>
            </section>
          </div>
        </>
      )}

      <section className="fairness-section card" data-testid="fairness-pack">
        <div className="fairness-section__head">
          <div>
            <span className="eyebrow">Base-Layer Switchboard VRF · Pack Draw Proof</span>
            <h2>
              {packData
                ? `Pack #${packData.packId} (${PACK_TYPE_NAMES[packData.pack.packType] ?? "Pack"})`
                : "Pack draw verification"}
            </h2>
          </div>
          {packVerification && (
            <span
              className={cx("pill", packVerification.ok ? "pill--emerald" : "pill--danger")}
              data-testid="pack-verify-status"
              data-verified={packVerification.ok ? "true" : "false"}
            >
              {packVerification.ok ? "VRF Draw Verified ✓" : "Verification Failed ✗"}
            </span>
          )}
        </div>

        {packLoading && (
          <div className="empty">
            <span className="spinner" /> Loading PackDraw #{packInput}…
          </div>
        )}
        {packError && <p className="fine">{packError}</p>}

        {packData && packVerification && (
          <>
            <div className="fairness-kv-grid">
              <div className="fairness-kv">
                <span className="label">PackDraw PDA</span>
                <a
                  href={explorerAddress(packData.packDrawPda)}
                  target="_blank"
                  rel="noreferrer"
                  className="mono inline-link"
                >
                  {short(packData.packDrawPda, 6)} ↗
                </a>
              </div>
              <div className="fairness-kv">
                <span className="label">VRF Nonce (req / fulfilled)</span>
                <strong className="mono">
                  {packData.pack.vrfNonce} / {packData.pack.fulfilledNonce}
                </strong>
              </div>
              <div className="fairness-kv">
                <span className="label">PackConfig PDA</span>
                <a
                  href={explorerAddress(packData.packConfigPda)}
                  target="_blank"
                  rel="noreferrer"
                  className="mono inline-link"
                >
                  {short(packData.packConfigPda, 6)} ↗
                </a>
              </div>
            </div>

            <div className="fairness-tamper-bar">
              <div className="fairness-tamper-bar__field">
                <label className="label" htmlFor="pack-randomness-input">
                  VRF randomness (32 bytes hex)
                </label>
                <input
                  id="pack-randomness-input"
                  type="text"
                  className="input input--sm mono"
                  value={packRandomnessInput}
                  onChange={(e) => {
                    setPackRandomnessInput(e.target.value);
                    setPackTampered(
                      e.target.value.trim().toLowerCase() !== packData.pack.randomness.toLowerCase(),
                    );
                  }}
                  data-testid="pack-randomness-input"
                />
              </div>
              <button
                type="button"
                className={cx("btn btn--sm", packTampered ? "btn--primary" : "btn--ghost")}
                onClick={handleTamperPack}
                data-testid="tamper-pack-btn"
              >
                {packTampered ? "Restore on-chain randomness" : "Tamper 1 byte (test failure)"}
              </button>
            </div>

            {packVerification.error && <p className="fine">{packVerification.error}</p>}

            <div className="fairness-pack-slots">
              {packVerification.slots.map((s) => (
                <div
                  key={s.packSlot}
                  className={cx("fairness-slot card", s.passed ? "is-pass" : "is-fail")}
                  data-testid={`pack-slot-verify-${s.packSlot}`}
                  data-pass={s.passed ? "true" : "false"}
                >
                  <div className="row" style={{ justifyContent: "space-between", width: "100%" }}>
                    <span className="label">Slot {s.packSlot + 1}</span>
                    <span className={cx("pill", s.passed ? "pill--emerald" : "pill--danger")}>
                      {s.passed ? "Match ✓" : "Mismatch ✗"}
                    </span>
                  </div>
                  <div className="fine">
                    On-chain: {RARITY_NAMES[s.expectedRarity]} {ITEM_SLOT_NAMES[s.expectedSlot]} (
                    <span className="mono">{s.expectedSeed}</span>)
                  </div>
                  <div className="fine">
                    Recomputed: {RARITY_NAMES[s.computedRarity]} {ITEM_SLOT_NAMES[s.computedSlot]} (
                    <span className="mono">{s.computedSeed}</span>, roll {s.rarityRoll}/10000)
                  </div>
                </div>
              ))}
            </div>

            <div className="tx-list">
              <span className="label">On-chain pack VRF &amp; mint transactions</span>
              {packData.txs.map((t) => (
                <div key={t.signature} className="tx-row">
                  <div className="tx-row__top">
                    <a
                      href={explorerTx(t.signature)}
                      target="_blank"
                      rel="noreferrer"
                      className="mono inline-link"
                      data-testid={`fairness-pack-tx-${t.signature}`}
                    >
                      {shortSig(t.signature)} ↗
                    </a>
                    <span className="fine mono">slot {t.slot}</span>
                  </div>
                  <div className="fine">
                    {t.instructions.join(" → ")}
                    {t.events.length > 0 && ` · events: ${t.events.map((e) => e.name).join(", ")}`}
                  </div>
                </div>
              ))}
            </div>
          </>
        )}
      </section>

      <section className="fairness-section card" data-testid="fairness-verify-yourself">
        <div className="fairness-section__head">
          <div>
            <span className="eyebrow">Verify yourself · Client-side SHA-256 Commitment Check</span>
            <h2>Recompute &amp; tamper-test a hand commitment</h2>
          </div>
          <span
            className={cx("pill", handVerification.ok ? "pill--emerald" : "pill--danger")}
            data-testid="commitment-verify-status"
            data-verified={handVerification.ok ? "true" : "false"}
          >
            {handVerification.ok ? "Commitment Verified ✓" : "Commitment Mismatch ✗"}
          </span>
        </div>

        <p className="fine">
          Because hidden salts stay private inside the TEE and are scrubbed to zeros on undelegation,
          use this canonical hand vector (or any revealed salt from a test/own hand) to verify{" "}
          <span className="mono">sha256(dice_padded[5] || round_u64_le || seat_u8 || salt[16])</span>{" "}
          and confirm that changing even one die causes verification to fail.
        </p>

        <div className="fairness-sandbox-grid">
          <div className="fairness-field">
            <label className="label" htmlFor="verify-dice">
              Revealed dice (comma-separated, 1–6)
            </label>
            <input
              id="verify-dice"
              type="text"
              className="input input--sm mono"
              value={diceInput}
              onChange={(e) => {
                setDiceInput(e.target.value);
                setHandTampered(e.target.value !== SAMPLE_HAND.dice.join(","));
              }}
              data-testid="verify-dice-input"
            />
          </div>
          <div className="fairness-field">
            <label className="label" htmlFor="verify-round">
              Round
            </label>
            <input
              id="verify-round"
              type="text"
              className="input input--sm mono"
              value={roundInput}
              onChange={(e) => setRoundInput(e.target.value)}
            />
          </div>
          <div className="fairness-field">
            <label className="label" htmlFor="verify-seat">
              Seat (0–5)
            </label>
            <input
              id="verify-seat"
              type="text"
              className="input input--sm mono"
              value={seatInput}
              onChange={(e) => setSeatInput(e.target.value)}
            />
          </div>
          <div className="fairness-field fairness-field--wide">
            <label className="label" htmlFor="verify-salt">
              Salt (16 bytes / 32 hex chars)
            </label>
            <input
              id="verify-salt"
              type="text"
              className="input input--sm mono"
              value={saltInput}
              onChange={(e) => setSaltInput(e.target.value)}
            />
          </div>
          <div className="fairness-field fairness-field--wide">
            <label className="label" htmlFor="verify-commit">
              Expected public commitment (32 bytes / 64 hex chars)
            </label>
            <input
              id="verify-commit"
              type="text"
              className="input input--sm mono"
              value={expectedCommitInput}
              onChange={(e) => setExpectedCommitInput(e.target.value)}
            />
          </div>
        </div>

        <div className="row" style={{ flexWrap: "wrap", gap: "10px" }}>
          <button
            type="button"
            className={cx("btn btn--sm", handTampered ? "btn--primary" : "btn--ghost")}
            onClick={handleTamperDie}
            data-testid="tamper-die-btn"
          >
            {handTampered ? "Restore valid die reveal" : "Tamper revealed die (test failure)"}
          </button>
          <span className="fine mono" data-testid="commitment-computed-hash">
            Computed: {handVerification.computed || handVerification.error}
          </span>
        </div>

        <div className="fairness-snippet">
          <div className="fairness-snippet__head">
            <span className="label">Verify yourself script (@cupped/rules)</span>
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={() => {
                void navigator.clipboard?.writeText(CLI_SNIPPET);
                setCopiedSnippet(true);
                window.setTimeout(() => setCopiedSnippet(false), 1800);
              }}
            >
              {copiedSnippet ? "Copied ✓" : "Copy snippet"}
            </button>
          </div>
          <pre className="mono">{CLI_SNIPPET}</pre>
        </div>
      </section>
    </div>
  );
}
