import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import {
  ITEM_SLOT_NAMES,
  PACK_ODDS_BPS,
  PACK_TYPE_NAMES,
  RARITY_NAMES,
} from "@cupped/rules";
import {
  PACK_SOURCE_LABEL,
  PACK_STATUS,
  PACK_STATUS_LABEL,
  describeError,
  type PublicCollection,
  type PublicPackConfig,
  type PublicPackDraw,
  type PublicPackItem,
} from "@cupped/sdk";
import { ItemArt, ItemCard, RarityPill } from "../components/ItemArt";
import { cx, shortSig, sol } from "../lib/format";
import {
  buyPack,
  claimPack,
  fetchCollection,
  fetchOwnPacks,
  fetchPackConfig,
  requestPackDraw,
  waitForPackDrawn,
} from "../lib/packs";
import { useSession } from "../state/SessionContext";
import { useToast } from "../state/ToastContext";

const PACK_BLURB: Record<number, string> = {
  0: "Three collectibles. The last slot is always Rare or better.",
  1: "Boosted odds across all three slots, guaranteed Rare+ finisher.",
  2: "Bounty pack dropped by named bots — boosted odds and a Rare+ finisher.",
};

interface RevealState {
  packId: string;
  packType: number;
  items: PublicPackItem[];
  mints: string[];
}

/** Odds strip read directly from the on-chain PackConfig (same table the program draws with). */
function OddsStrip({ odds, packType }: { odds: PublicPackConfig["odds"]; packType: number }) {
  const table = odds[packType] ?? PACK_ODDS_BPS[packType as 0 | 1 | 2];
  return (
    <div className="odds-strip" data-testid={`odds-${packType}`}>
      {table.map((slot, i) => (
        <div key={i} className="odds-row">
          <span className="odds-slot">Slot {i + 1}</span>
          <div className="odds-bars">
            {slot.map((bps, rarity) =>
              bps > 0 ? (
                <span
                  key={rarity}
                  className={cx("odds-chip", `odds-chip--${rarity}`)}
                  style={{ width: `${Math.max(8, bps / 100)}%` }}
                  title={`${RARITY_NAMES[rarity]} ${(bps / 100).toFixed(2)}%`}
                >
                  {(bps / 100).toFixed(bps % 100 === 0 ? 0 : 2)}%
                </span>
              ) : null,
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

function PackReveal({ reveal, onClose }: { reveal: RevealState; onClose: () => void }) {
  const [flipped, setFlipped] = useState(0);
  useEffect(() => {
    setFlipped(0);
    const timers = [800, 1600, 2500].map((ms, i) =>
      window.setTimeout(() => setFlipped((f) => Math.max(f, i + 1)), ms),
    );
    return () => timers.forEach((t) => window.clearTimeout(t));
  }, [reveal.packId]);

  const cards = reveal.items.map((item) => ({ item, mint: reveal.mints[reveal.items.indexOf(item)] }));
  const best = Math.max(...reveal.items.map((it) => it.rarity), 0);

  return (
    <div className="modal-backdrop" data-testid="pack-reveal" data-pack-id={reveal.packId}>
      <div className={cx("pack-reveal", `pack-reveal--best-${best}`)} role="dialog" aria-label="Pack opening">
        <div className="pack-reveal__head">
          <span className="eyebrow">Pack #{reveal.packId} opened · {PACK_TYPE_NAMES[reveal.packType] ?? "Standard"}</span>
          <h2 className="pack-reveal__title">
            {best === 3 ? "LEGENDARY PULL" : best === 2 ? "Epic rip!" : best === 1 ? "Rare haul" : "Fresh from the cup"}
          </h2>
          <p className="fine">Every item is already a real SPL token in your wallet — minted by the collection authority.</p>
        </div>
        <div className="pack-reveal__cards">
          {cards.map(({ item, mint }, i) => (
            <div
              key={mint ?? i}
              className={cx(
                "rip-card",
                flipped > i && "rip-card--flipped",
                `rip-card--rarity-${item.rarity}`,
              )}
              style={{ animationDelay: `${i * 120}ms` }}
              data-testid={`rip-card-${i}`}
              data-rarity={item.rarity}
              data-revealed={flipped > i ? "true" : "false"}
            >
              <div className="rip-card__inner">
                <div className="rip-card__back">
                  <div className="rip-card__back-mark">♛</div>
                  <span className="eyebrow">Cupped pack</span>
                </div>
                <div className="rip-card__front">
                  <ItemCard item={item} mint={mint} size={170} />
                </div>
              </div>
            </div>
          ))}
        </div>
        {flipped >= 3 && (
          <div className="pack-reveal__foot" data-testid="pack-reveal-done">
            <span className="pill pill--emerald">
              {ITEMS_SUMMARY(cards.map((c) => c.item))}
            </span>
            <div className="row">
              <Link to="/collection" className="btn btn--primary" data-testid="reveal-go-collection">
                View collection
              </Link>
              <button className="btn btn--ghost" onClick={onClose}>
                Rip another
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function ITEMS_SUMMARY(items: PublicPackItem[]): string {
  return items.map((it) => `${RARITY_NAMES[it.rarity]} ${ITEM_SLOT_NAMES[it.slot]}`).join(" · ");
}

export function PacksPage() {
  const session = useSession();
  const toast = useToast();
  const [packConfig, setPackConfig] = useState<PublicPackConfig | null>(null);
  const [collection, setCollection] = useState<PublicCollection | null>(null);
  const [myPacks, setMyPacks] = useState<PublicPackDraw[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [reveal, setReveal] = useState<RevealState | null>(null);
  const [ripStatus, setRipStatus] = useState<string | null>(null);
  const mounted = useRef(true);

  const refresh = useCallback(async () => {
    try {
      const [cfg, col, packs] = await Promise.all([
        fetchPackConfig(),
        fetchCollection(),
        fetchOwnPacks(session.address),
      ]);
      if (!mounted.current) return;
      setPackConfig(cfg);
      setCollection(col);
      setMyPacks(packs);
    } catch {
      // transient RPC issue — next poll retries
    } finally {
      if (mounted.current) setLoaded(true);
    }
  }, [session.address]);

  useEffect(() => {
    mounted.current = true;
    void refresh();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, 3500);
    return () => {
      mounted.current = false;
      window.clearInterval(timer);
    };
  }, [refresh]);

  const shopReady = Boolean(packConfig && collection);

  const openPack = useCallback(
    async (packId: string, packType: number, startStatus: number) => {
      setBusy(`pack-${packId}`);
      try {
        let draw = await fetchPackDrawSafe(packId);
        if (startStatus === PACK_STATUS.PENDING || !draw || draw.status === PACK_STATUS.PENDING) {
          setRipStatus(`Requesting VRF randomness for pack #${packId}…`);
          await requestPackDraw(session.keypair, packId);
          draw = await waitForPackDrawn(packId);
        }
        setRipStatus("Randomness landed. Minting your three items…");
        const claimed = await claimPack(session.keypair, packId);
        const items = draw.items;
        setReveal({
          packId,
          packType: draw.packType,
          items,
          mints: claimed.mints,
        });
        toast.success(`Pack #${packId} ripped — ${claimed.mints.length} assets minted to your wallet.`);
        await refresh();
      } catch (e) {
        toast.error(describeError(e));
      } finally {
        if (mounted.current) {
          setBusy(null);
          setRipStatus(null);
        }
      }
    },
    [session.keypair, toast, refresh],
  );

  const onBuy = useCallback(
    async (packType: number) => {
      if (busy) return;
      setBusy(`buy-${packType}`);
      try {
        const ok = await session.ensureFunded();
        if (!ok) {
          toast.error("Couldn't fund this session wallet from the faucet.");
          return;
        }
        setRipStatus(`Buying a ${PACK_TYPE_NAMES[packType]} pack…`);
        const packId = await buyPack(session.keypair, packType);
        await refresh();
        await openPack(packId, packType, PACK_STATUS.PENDING);
      } catch (e) {
        toast.error(describeError(e));
      } finally {
        if (mounted.current) {
          setBusy(null);
          setRipStatus(null);
        }
      }
    },
    [busy, session, toast, refresh, openPack],
  );

  const pendingCount = useMemo(
    () => myPacks.filter((p) => p.status !== PACK_STATUS.CLAIMED).length,
    [myPacks],
  );

  return (
    <div className="page packs-page" data-testid="packs-page">
      <section className="page-hero">
        <span className="eyebrow">Packs &amp; rips · VRF-drawn collectibles</span>
        <h1 className="page-title">Win. Rip. Own.</h1>
        <p className="page-lede">
          Every win drops a pack; you can also buy one with devnet SOL. The draw comes from on-chain VRF
          and uses the exact odds shown below, read from the same <span className="mono">PackConfig</span>{" "}
          account the program draws with. Items are cosmetic SPL collectibles minted straight to your
          wallet — they never change rules or odds.
        </p>
        <div className="packs-hero__row">
          <span className="pill pill--brass">Collection minted: {collection?.totalMinted ?? "—"}</span>
          <span className="pill pill--muted">{myPacks.length} packs in this wallet</span>
          {pendingCount > 0 && (
            <span className="pill pill--amber" data-testid="pending-packs">
              {pendingCount} unopened
            </span>
          )}
          <Link to="/collection" className="btn btn--ghost btn--sm">
            My collection →
          </Link>
        </div>
      </section>

      {!loaded ? (
        <div className="empty card">
          <span className="spinner" /> Loading the pack shop…
        </div>
      ) : !shopReady ? (
        <div className="empty card" data-testid="packs-uninitialized">
          <h2>Pack shop not initialized</h2>
          <p>
            The devnet admin needs to call <span className="mono">initialize_pack_config</span> once to
            publish pack prices and odds on-chain.
          </p>
        </div>
      ) : (
        <>
          <section className="pack-shop" aria-label="Buy packs">
            {PACK_TYPE_NAMES.map((name, packType) => {
              const price = packConfig!.prices[packType] ?? "0";
              const isBusy = busy === `buy-${packType}` || busy === `pack-${packType}`;
              return (
                <article
                  key={name}
                  className={cx("pack-tile card", `pack-tile--${packType}`)}
                  data-testid={`pack-tile-${packType}`}
                >
                  <div className="pack-tile__art" aria-hidden="true">
                    <div className="pack-box">
                      <span className="pack-box__crest">♛</span>
                      <span className="pack-box__label">{name}</span>
                      <span className="pack-box__sub">3 items</span>
                    </div>
                  </div>
                  <div className="pack-tile__body">
                    <span className="eyebrow">Pack type {packType + 1}</span>
                    <h2 className="pack-tile__name">{name}</h2>
                    <p className="fine">{PACK_BLURB[packType]}</p>
                    <OddsStrip odds={packConfig!.odds} packType={packType} />
                    <div className="pack-tile__foot">
                      <div>
                        <span className="label">Price</span>
                        <strong className="mono pack-tile__price">{sol(price, 5)} SOL</strong>
                      </div>
                      <button
                        className="btn btn--primary"
                        onClick={() => onBuy(packType)}
                        disabled={Boolean(busy)}
                        data-testid={`pack-buy-${packType}`}
                      >
                        {isBusy ? <span className="spinner" /> : "Buy & rip"}
                      </button>
                    </div>
                  </div>
                </article>
              );
            })}
          </section>

          {ripStatus && (
            <div className="pack-status card" data-testid="pack-rip-status" role="status">
              <span className="spinner" />
              <span>{ripStatus}</span>
            </div>
          )}

          <section className="my-packs" aria-label="My packs">
            <div className="section-head">
              <div>
                <span className="eyebrow">Your packs</span>
                <h2 className="section-title">Unopened &amp; opened</h2>
              </div>
              <span className="fine">
                Win packs appear here automatically after a settled match (claim yours from the result
                panel).
              </span>
            </div>
            {myPacks.length === 0 ? (
              <div className="empty card" data-testid="my-packs-empty">
                <h3>No packs yet</h3>
                <p>
                  Buy one above, or win a match against the <Link to="/" className="inline-link">house bot</Link> to
                  earn a free Standard pack.
                </p>
              </div>
            ) : (
              <div className="my-packs__grid">
                {myPacks.map((pack) => (
                  <article
                    key={pack.packId}
                    className={cx("pack-row card", `pack-row--status-${pack.status}`)}
                    data-testid={`own-pack-${pack.packId}`}
                    data-status={pack.status}
                  >
                    <div className="pack-row__info">
                      <span className="table-id mono">#{pack.packId}</span>
                      <div>
                        <strong>{PACK_TYPE_NAMES[pack.packType] ?? "Standard"} pack</strong>
                        <div className="fine">
                          {PACK_SOURCE_LABEL[pack.source] ?? "Pack"}
                          {pack.matchKey && pack.matchKey !== "11111111111111111111111111111111"
                            ? ` · match ${shortSig(pack.matchKey)}`
                            : ""}
                        </div>
                      </div>
                    </div>
                    <div className="pack-row__mini">
                      {pack.status === PACK_STATUS.CLAIMED ? (
                        pack.items.map((item, i) => (
                          <span key={i} className="mini-item" title={`${RARITY_NAMES[item.rarity]} ${ITEM_SLOT_NAMES[item.slot]}`}>
                            <ItemArt item={item} size={44} glow={false} />
                          </span>
                        ))
                      ) : (
                        <span className="pack-row__sealed">✦ sealed · 3 items</span>
                      )}
                    </div>
                    <div className="pack-row__cta">
                      <span className={cx("pill", pack.status === PACK_STATUS.CLAIMED ? "pill--muted" : "pill--emerald")}>
                        {PACK_STATUS_LABEL[pack.status] ?? "Sealed"}
                      </span>
                      {pack.status >= PACK_STATUS.DRAWN && (
                        <Link
                          to={`/fairness?pack=${pack.packId}`}
                          className="btn btn--ghost btn--sm"
                          data-testid={`verify-pack-${pack.packId}`}
                        >
                          Verify VRF →
                        </Link>
                      )}
                      {pack.status !== PACK_STATUS.CLAIMED && (
                        <button
                          className="btn btn--primary btn--sm"
                          onClick={() => openPack(pack.packId, pack.packType, pack.status)}
                          disabled={Boolean(busy)}
                          data-testid={`rip-pack-${pack.packId}`}
                        >
                          {busy === `pack-${pack.packId}` ? <span className="spinner" /> : "Rip open"}
                        </button>
                      )}
                    </div>
                  </article>
                ))}
              </div>
            )}
          </section>
        </>
      )}

      {reveal && <PackReveal reveal={reveal} onClose={() => setReveal(null)} />}
    </div>
  );
}

async function fetchPackDrawSafe(packId: string): Promise<PublicPackDraw | null> {
  try {
    const { fetchPackDraw } = await import("../lib/packs");
    return await fetchPackDraw(packId);
  } catch {
    return null;
  }
}
