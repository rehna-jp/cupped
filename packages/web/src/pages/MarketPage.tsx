// Phase 9: peer-to-peer fixed-price marketplace with floor prices and recent sales feed.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ITEM_SLOT_NAMES, RARITY_NAMES, generateItemVisual } from "@cupped/rules";
import { describeError, explorerTx, type PublicListing } from "@cupped/sdk";
import { ItemCard, RarityPill } from "../components/ItemArt";
import { cx, short, sol } from "../lib/format";
import { buyItem, cancelListing, fetchMarket, type MarketSnapshot } from "../lib/market";
import { useSession } from "../state/SessionContext";
import { useToast } from "../state/ToastContext";

type MarketFilter = "all" | "cup" | "dice" | "common" | "rare" | "epic" | "legendary";

const FILTERS: Array<{ id: MarketFilter; label: string }> = [
  { id: "all", label: "All listings" },
  { id: "cup", label: "Cups" },
  { id: "dice", label: "Dice sets" },
  { id: "common", label: "Common" },
  { id: "rare", label: "Rare" },
  { id: "epic", label: "Epic" },
  { id: "legendary", label: "Legendary" },
];

function matchesFilter(listing: PublicListing, filter: MarketFilter): boolean {
  switch (filter) {
    case "all":
      return true;
    case "cup":
      return listing.slot === 0;
    case "dice":
      return listing.slot === 1;
    case "common":
      return listing.rarity === 0;
    case "rare":
      return listing.rarity === 1;
    case "epic":
      return listing.rarity === 2;
    case "legendary":
      return listing.rarity === 3;
  }
}

export function MarketPage() {
  const session = useSession();
  const toast = useToast();
  const [market, setMarket] = useState<MarketSnapshot | null>(null);
  const [filter, setFilter] = useState<MarketFilter>("all");
  const [busyMint, setBusyMint] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);
  const seqRef = useRef(0);

  const refresh = useCallback(async () => {
    const seq = ++seqRef.current;
    try {
      const snap = await fetchMarket();
      if (!mounted.current || seq !== seqRef.current) return;
      setMarket(snap);
      setError(null);
    } catch (e) {
      if (mounted.current && seq === seqRef.current) setError(describeError(e));
    }
  }, []);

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

  const listings = market?.listings ?? [];
  const myListings = useMemo(
    () => listings.filter((l) => l.seller === session.address),
    [listings, session.address],
  );
  const visible = useMemo(
    () => listings.filter((l) => matchesFilter(l, filter)),
    [listings, filter],
  );

  const handleBuy = useCallback(
    async (listing: PublicListing) => {
      if (busyMint) return;
      setBusyMint(listing.mint);
      try {
        await buyItem(session.keypair, {
          seller: listing.seller,
          mint: listing.mint,
          treasury: market?.config?.treasury,
        });
        await Promise.all([refresh(), session.refreshBalance()]);
        const visual = generateItemVisual(listing.seed);
        toast.success(`Bought ${visual.name} for ${sol(listing.price, 4)} SOL — check your Collection!`);
      } catch (e) {
        toast.error(describeError(e));
      } finally {
        if (mounted.current) setBusyMint(null);
      }
    },
    [busyMint, market?.config?.treasury, refresh, session, toast],
  );

  const handleCancel = useCallback(
    async (listing: PublicListing) => {
      if (busyMint) return;
      setBusyMint(listing.mint);
      try {
        await cancelListing(session.keypair, listing.mint);
        await Promise.all([refresh(), session.refreshBalance()]);
        const visual = generateItemVisual(listing.seed);
        toast.success(`Cancelled listing for ${visual.name} — returned to your wallet.`);
      } catch (e) {
        toast.error(describeError(e));
      } finally {
        if (mounted.current) setBusyMint(null);
      }
    },
    [busyMint, refresh, session, toast],
  );

  const feePct = market?.config ? (market.config.feeBps / 100).toFixed(2).replace(/\.00$/, "") : "2.5";

  return (
    <div className="page market-page" data-testid="market-page">
      <section className="page-hero">
        <span className="eyebrow">Peer-to-peer market · devnet SOL · escrow on Solana</span>
        <h1 className="page-title">Cupped Market</h1>
        <p className="page-lede">
          Trade VRF-drawn cups and dice sets peer to peer. Listed items sit in program escrow until
          bought or cancelled; purchases swap SOL and the SPL token atomically with a {feePct}%
          protocol fee. Items are cosmetic only and never affect rules or odds.
        </p>
        <div className="packs-hero__row">
          <span className="pill pill--brass" data-testid="market-active-count">
            {listings.length} active listing{listings.length === 1 ? "" : "s"}
          </span>
          <span className="pill pill--muted" data-testid="market-overall-floor">
            Floor: {market?.overallFloor ? `${sol(market.overallFloor, 4)} SOL` : "—"}
          </span>
          <span className="pill pill--muted" data-testid="market-sales-count">
            {market?.recentSales.length ?? 0} recent sale
            {(market?.recentSales.length ?? 0) === 1 ? "" : "s"}
          </span>
          {market?.config && (
            <span className="pill pill--muted">
              Bounds: {sol(market.config.minPrice, 4)} – {sol(market.config.maxPrice, 3)} SOL
            </span>
          )}
          <Link to="/collection" className="btn btn--primary btn--sm">
            List from Collection
          </Link>
        </div>
      </section>

      <section className="rarity-stats" aria-label="Floor prices by rarity" data-testid="market-floors">
        {RARITY_NAMES.map((name, rarity) => {
          const fl = market?.floors.find((f) => f.rarity === rarity);
          return (
            <div key={name} className={cx("rarity-stat card", `rarity-stat--${rarity}`)}>
              <span className="label">{name} floor</span>
              <strong data-testid={`market-floor-${rarity}`}>
                {fl?.floorPrice ? `${sol(fl.floorPrice, 4)} SOL` : "—"}
              </strong>
              <div className="row">
                <RarityPill rarity={rarity} />
                <span className="fine">{fl?.count ?? 0} listed</span>
              </div>
            </div>
          );
        })}
      </section>

      {myListings.length > 0 && (
        <section className="market-section" data-testid="market-my-listings">
          <div className="market-section__head">
            <h2>My listings ({myListings.length})</h2>
            <span className="fine">Items held in listing escrow — cancel anytime to reclaim</span>
          </div>
          <div className="item-grid">
            {myListings.map((l) => (
              <ItemCard
                key={`mine-${l.mint}`}
                item={{ slot: l.slot, rarity: l.rarity, seed: l.seed }}
                mint={l.mint}
                testId={`my-listing-${l.mint}`}
                actions={
                  <>
                    <div className="market-card__price-row">
                      <span className="label">Ask</span>
                      <strong className="mono">{sol(l.price, 4)} SOL</strong>
                    </div>
                    <button
                      type="button"
                      className="btn btn--ghost btn--sm"
                      disabled={busyMint !== null}
                      onClick={() => void handleCancel(l)}
                      data-testid={`cancel-my-listing-${l.mint}`}
                    >
                      {busyMint === l.mint ? "Cancelling…" : "Cancel listing"}
                    </button>
                  </>
                }
              />
            ))}
          </div>
        </section>
      )}

      <section className="market-section">
        <div className="market-section__head">
          <h2>Active listings</h2>
          <div className="collection-filters" role="tablist" aria-label="Filter listings">
            {FILTERS.map((f) => (
              <button
                key={f.id}
                className={cx("filter-chip", filter === f.id && "is-active")}
                onClick={() => setFilter(f.id)}
                data-testid={`market-filter-${f.id}`}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>

        {error && (
          <div className="empty card">
            <p>{error}</p>
            <button className="btn btn--ghost" onClick={() => void refresh()}>
              Retry
            </button>
          </div>
        )}

        {!market ? (
          <div className="empty card">
            <span className="spinner" /> Loading marketplace…
          </div>
        ) : visible.length === 0 ? (
          <div className="empty card" data-testid="market-empty">
            <h3>No active listings{filter === "all" ? " yet" : " in this filter"}</h3>
            <p>
              List any cup or dice set from your{" "}
              <Link to="/collection" className="inline-link">Collection</Link> to put it in escrow on
              the market.
            </p>
          </div>
        ) : (
          <div className="item-grid" data-testid="market-listings-grid">
            {visible.map((l) => {
              const isMine = l.seller === session.address;
              return (
                <ItemCard
                  key={l.mint}
                  item={{ slot: l.slot, rarity: l.rarity, seed: l.seed }}
                  mint={l.mint}
                  testId={`market-listing-${l.mint}`}
                  actions={
                    <>
                      <div className="market-card__price-row">
                        <span className="mono market-price" data-testid={`market-price-${l.mint}`}>
                          {sol(l.price, 4)} SOL
                        </span>
                        <span className="fine mono">Seller {short(l.seller, 4)}</span>
                      </div>
                      {isMine ? (
                        <div className="market-card__btn-row">
                          <span className="pill pill--muted">Your listing</span>
                          <button
                            type="button"
                            className="btn btn--ghost btn--sm"
                            disabled={busyMint !== null}
                            onClick={() => void handleCancel(l)}
                            data-testid={`cancel-listing-${l.mint}`}
                          >
                            {busyMint === l.mint ? "Cancelling…" : "Cancel"}
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="btn btn--primary btn--sm"
                          disabled={busyMint !== null}
                          onClick={() => void handleBuy(l)}
                          data-testid={`buy-listing-${l.mint}`}
                        >
                          {busyMint === l.mint ? "Buying…" : `Buy · ${sol(l.price, 4)} SOL`}
                        </button>
                      )}
                    </>
                  }
                />
              );
            })}
          </div>
        )}
      </section>

      <section className="market-section" data-testid="market-recent-sales">
        <div className="market-section__head">
          <h2>Recent sales</h2>
          <span className="fine">Settled on Solana base layer via ItemSold events</span>
        </div>
        {!market || market.recentSales.length === 0 ? (
          <div className="empty card">
            <p className="fine">No completed sales recorded yet.</p>
          </div>
        ) : (
          <div className="sales-feed card">
            {market.recentSales.map((s) => {
              const visual = generateItemVisual(s.seed);
              return (
                <div key={s.signature} className="sale-row" data-testid={`market-sale-${s.mint}`}>
                  <div className="sale-row__item">
                    <RarityPill rarity={s.rarity} />
                    <strong>{visual.name}</strong>
                    <span className="fine">{ITEM_SLOT_NAMES[s.slot] ?? "Item"}</span>
                  </div>
                  <div className="sale-row__parties mono fine">
                    <span>{short(s.seller, 4)} → {short(s.buyer, 4)}</span>
                  </div>
                  <div className="sale-row__price">
                    <strong className="mono">{sol(s.price, 4)} SOL</strong>
                    <a
                      href={explorerTx(s.signature)}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-link mono fine"
                    >
                      tx ↗
                    </a>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
