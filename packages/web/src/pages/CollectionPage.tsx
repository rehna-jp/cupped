import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ITEM_SLOT_NAMES, PACK_TYPE_NAMES, RARITY_NAMES, generateItemVisual } from "@cupped/rules";
import {
  PACK_STATUS,
  describeError,
  type PublicCollection,
  type PublicListing,
  type PublicPackDraw,
  type PublicPackItem,
  type PublicPlayerProfile,
} from "@cupped/sdk";
import { CosmeticBadge } from "../components/Cosmetics";
import { ItemCard, RarityPill } from "../components/ItemArt";
import { cx } from "../lib/format";
import { fetchMarket, listItem, parseSolToLamports } from "../lib/market";
import {
  equipItem,
  fetchCollection,
  fetchOwnPacks,
  fetchOwnedItems,
  fetchProfile,
  type OwnedItemView,
} from "../lib/packs";
import { useSession } from "../state/SessionContext";
import { useToast } from "../state/ToastContext";

export type OwnedItem = OwnedItemView;

/** Claimed pack items for a wallet (mints owned through the program's PackDraw records). */
export function ownedItemsFromPacks(packs: PublicPackDraw[]): OwnedItem[] {
  const out: OwnedItem[] = [];
  for (const pack of packs) {
    if (pack.status !== PACK_STATUS.CLAIMED) continue;
    pack.items.forEach((item, i) => {
      const mint = pack.mints[i];
      if (mint)
        out.push({
          item,
          mint,
          packId: pack.packId,
          itemIndex: i,
          packType: pack.packType,
          source: pack.source,
        });
    });
  }
  return out;
}

type Filter = "all" | "cup" | "dice" | "common" | "rare" | "epic" | "legendary";

const FILTERS: Array<{ id: Filter; label: string }> = [
  { id: "all", label: "All items" },
  { id: "cup", label: "Cups" },
  { id: "dice", label: "Dice sets" },
  { id: "common", label: "Common" },
  { id: "rare", label: "Rare" },
  { id: "epic", label: "Epic" },
  { id: "legendary", label: "Legendary" },
];

function matchesFilter(item: PublicPackItem, filter: Filter): boolean {
  switch (filter) {
    case "all":
      return true;
    case "cup":
      return item.slot === 0;
    case "dice":
      return item.slot === 1;
    case "common":
      return item.rarity === 0;
    case "rare":
      return item.rarity === 1;
    case "epic":
      return item.rarity === 2;
    case "legendary":
      return item.rarity === 3;
  }
}

export function CollectionPage() {
  const session = useSession();
  const toast = useToast();
  const [packs, setPacks] = useState<PublicPackDraw[]>([]);
  const [owned, setOwned] = useState<OwnedItem[]>([]);
  const [myListings, setMyListings] = useState<PublicListing[]>([]);
  const [collection, setCollection] = useState<PublicCollection | null>(null);
  const [profile, setProfile] = useState<PublicPlayerProfile | null>(null);
  const [equipBusy, setEquipBusy] = useState<string | null>(null);
  const [listBusy, setListBusy] = useState<string | null>(null);
  const [listPrices, setListPrices] = useState<Record<string, string>>({});
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const mounted = useRef(true);
  /** Sequence guard: a slow poll must never overwrite fresher data (e.g. right after equip/list). */
  const refreshSeq = useRef(0);

  const refresh = useCallback(async () => {
    const seq = ++refreshSeq.current;
    try {
      const [col, ownPacks, heldItems, prof, market] = await Promise.all([
        fetchCollection(),
        fetchOwnPacks(session.address),
        fetchOwnedItems(session.address),
        fetchProfile(session.address),
        fetchMarket().catch(() => null),
      ]);
      if (!mounted.current || seq !== refreshSeq.current) return;
      setCollection(col);
      setPacks(ownPacks);
      setOwned(heldItems);
      setProfile(prof);
      if (market) {
        setMyListings(market.listings.filter((l) => l.seller === session.address));
      }
      setError(null);
    } catch (e) {
      if (mounted.current && seq === refreshSeq.current) setError(describeError(e));
    } finally {
      if (mounted.current && seq === refreshSeq.current) setLoaded(true);
    }
  }, [session.address]);

  const handleEquip = useCallback(
    async (o: OwnedItem) => {
      if (equipBusy || listBusy) return;
      setEquipBusy(o.mint);
      try {
        await equipItem(session.keypair, o.packId, o.itemIndex);
        toast.success(
          `${RARITY_NAMES[o.item.rarity] ?? "Common"} ${o.item.slot === 0 ? "cup" : "dice set"} equipped — it now shows at your table.`,
        );
        await refresh();
      } catch (e) {
        toast.error(describeError(e));
      } finally {
        if (mounted.current) setEquipBusy(null);
      }
    },
    [equipBusy, listBusy, refresh, session.keypair, toast],
  );

  const handleList = useCallback(
    async (o: OwnedItem) => {
      if (equipBusy || listBusy) return;
      const raw = listPrices[o.mint] ?? "0.01";
      const priceLamports = parseSolToLamports(raw);
      if (!priceLamports) {
        toast.error("Enter a valid SOL price (e.g. 0.01).");
        return;
      }
      setListBusy(o.mint);
      try {
        await listItem(session.keypair, {
          packId: o.packId,
          itemIndex: o.itemIndex,
          priceLamports,
          mint: o.mint,
        });
        const visual = generateItemVisual(o.item.seed);
        toast.success(`Listed ${visual.name} for ${raw} SOL on the Market.`);
        await Promise.all([refresh(), session.refreshBalance()]);
      } catch (e) {
        toast.error(describeError(e));
      } finally {
        if (mounted.current) setListBusy(null);
      }
    },
    [equipBusy, listBusy, listPrices, refresh, session, toast],
  );

  useEffect(() => {
    mounted.current = true;
    void refresh();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, 5000);
    return () => {
      mounted.current = false;
      window.clearInterval(timer);
    };
  }, [refresh]);

  const visible = useMemo(() => owned.filter((o) => matchesFilter(o.item, filter)), [owned, filter]);

  const stats = useMemo(() => {
    const byRarity = [0, 0, 0, 0];
    const bySlot = [0, 0];
    for (const o of owned) {
      byRarity[o.item.rarity] = (byRarity[o.item.rarity] ?? 0) + 1;
      bySlot[o.item.slot] = (bySlot[o.item.slot] ?? 0) + 1;
    }
    return { byRarity, bySlot };
  }, [owned]);

  const unopened = packs.filter((p) => p.status !== PACK_STATUS.CLAIMED).length;

  return (
    <div className="page collection-page" data-testid="collection-page">
      <section className="page-hero">
        <span className="eyebrow">Collection · real SPL assets in your wallet</span>
        <h1 className="page-title">Your cabinet</h1>
        <p className="page-lede">
          Every item below was drawn by on-chain VRF from a Cupped pack and minted as a unique
          supply-1 SPL token (0 decimals) to your wallet. Art, names and palettes are generated
          deterministically from each item's seed — slots are cosmetic only and never affect rules or
          odds.
        </p>
        <div className="packs-hero__row">
          <span className="pill pill--brass" data-testid="collection-count">
            {owned.length} items owned
          </span>
          <span className="pill pill--muted">
            {stats.bySlot[0] ?? 0} cups · {stats.bySlot[1] ?? 0} dice sets
          </span>
          <span className="pill pill--muted">
            Collection supply: {collection?.totalMinted ?? "—"} items
          </span>
          {unopened > 0 && (
            <Link to="/packs" className="pill pill--amber" data-testid="collection-unopened">
              {unopened} unopened pack{unopened === 1 ? "" : "s"} →
            </Link>
          )}
          {myListings.length > 0 && (
            <Link to="/market" className="pill pill--muted" data-testid="collection-listed-count">
              {myListings.length} listed on market →
            </Link>
          )}
          <Link to="/packs" className="btn btn--primary btn--sm">
            Get packs
          </Link>
        </div>
      </section>

      <section
        className="equipped-card card"
        data-testid="equipped-profile"
        data-cup-mint={profile?.equippedCup?.mint ?? ""}
        data-dice-mint={profile?.equippedDice?.mint ?? ""}
      >
        <div className="equipped-card__head">
          <span className="label">Equipped at the table</span>
          <span className="fine">
            Cosmetic only — never affects rules or odds. Your opponent and spectators see these
            seeded items next to your seat.
          </span>
        </div>
        <div className="equipped-card__slots">
          <div className="equipped-slot">
            <span className="eyebrow">Cup</span>
            <CosmeticBadge
              cosmetic={profile?.equippedCup ?? null}
              slot={0}
              size={68}
              label
              testId="equipped-cup"
            />
          </div>
          <div className="equipped-slot">
            <span className="eyebrow">Dice set</span>
            <CosmeticBadge
              cosmetic={profile?.equippedDice ?? null}
              slot={1}
              size={68}
              label
              testId="equipped-dice"
            />
          </div>
        </div>
      </section>

      <section className="rarity-stats" aria-label="Collection summary">
        {RARITY_NAMES.map((name, rarity) => (
          <div key={name} className={cx("rarity-stat card", `rarity-stat--${rarity}`)}>
            <span className="label">{name}</span>
            <strong data-testid={`rarity-count-${rarity}`}>{stats.byRarity[rarity] ?? 0}</strong>
            <RarityPill rarity={rarity} />
          </div>
        ))}
      </section>

      <div className="collection-filters" role="tablist" aria-label="Filter collection">
        {FILTERS.map((f) => (
          <button
            key={f.id}
            className={cx("filter-chip", filter === f.id && "is-active")}
            onClick={() => setFilter(f.id)}
            data-testid={`collection-filter-${f.id}`}
          >
            {f.label}
          </button>
        ))}
      </div>

      {error && (
        <div className="empty card">
          <p>{error}</p>
          <button className="btn btn--ghost" onClick={() => void refresh()}>
            Retry
          </button>
        </div>
      )}

      {!loaded ? (
        <div className="empty card">
          <span className="spinner" /> Loading your collection…
        </div>
      ) : owned.length === 0 ? (
        <div className="empty card" data-testid="collection-empty">
          <h2>Your cabinet is empty</h2>
          <p>
            Win a match to earn a free pack, or buy one in the <Link to="/packs" className="inline-link">pack shop</Link>{" "}
            and rip it open. Opened items land here and in your wallet as real SPL tokens.
          </p>
          <Link to="/packs" className="btn btn--primary">
            Open the pack shop
          </Link>
        </div>
      ) : visible.length === 0 ? (
        <div className="empty card">
          <h2>Nothing in that filter yet</h2>
          <button className="btn btn--ghost btn--sm" onClick={() => setFilter("all")}>
            Show all items
          </button>
        </div>
      ) : (
        <section className="item-grid" data-testid="collection-grid">
          {visible.map((o) => {
            const equippedMint =
              o.item.slot === 0 ? profile?.equippedCup?.mint : profile?.equippedDice?.mint;
            const isEquipped = equippedMint === o.mint;
            return (
              <ItemCard
                key={o.mint}
                item={o.item}
                mint={o.mint}
                testId={`collection-item-${o.mint}`}
                actions={
                  <>
                    <span className="fine">
                      {PACK_TYPE_NAMES[o.packType] ?? "Standard"} pack #{o.packId} ·{" "}
                      {ITEM_SLOT_NAMES[o.item.slot]}
                    </span>
                    {isEquipped ? (
                      <span
                        className="pill pill--brass"
                        data-testid={`equipped-item-${o.mint}`}
                      >
                        Equipped ✓
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="btn btn--primary btn--sm"
                        disabled={equipBusy !== null || listBusy !== null}
                        onClick={() => void handleEquip(o)}
                        data-testid={`equip-item-${o.mint}`}
                      >
                        {equipBusy === o.mint
                          ? "Equipping…"
                          : `Equip ${o.item.slot === 0 ? "cup" : "dice"}`}
                      </button>
                    )}
                    <div className="list-row">
                      <input
                        type="text"
                        inputMode="decimal"
                        className="input input--sm list-row__input mono"
                        aria-label="List price in SOL"
                        value={listPrices[o.mint] ?? "0.01"}
                        onChange={(e) =>
                          setListPrices((prev) => ({ ...prev, [o.mint]: e.target.value }))
                        }
                        data-testid={`list-price-${o.mint}`}
                      />
                      <button
                        type="button"
                        className="btn btn--ghost btn--sm"
                        disabled={equipBusy !== null || listBusy !== null}
                        onClick={() => void handleList(o)}
                        data-testid={`list-item-${o.mint}`}
                      >
                        {listBusy === o.mint ? "Listing…" : "List SOL"}
                      </button>
                    </div>
                  </>
                }
              />
            );
          })}
        </section>
      )}
    </div>
  );
}
