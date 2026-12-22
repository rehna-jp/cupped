// Phase 8: equipped cosmetics rendered procedurally from the on-chain seed.
// Items are cosmetic only — never read by match rules or pack odds.
import { ITEM_SLOT_CUP, ITEM_SLOT_DICE_SET, RARITY_NAMES, generateItemVisual } from "@cupped/rules";
import type { EquippedCosmeticView, PublicPackItem } from "@cupped/sdk";
import { cx } from "../lib/format";
import { ItemArt, RARITY_CLASS } from "./ItemArt";

export function equippedToItem(
  cosmetic: EquippedCosmeticView,
  slot: number,
): PublicPackItem {
  return { slot, rarity: cosmetic.rarity, seed: cosmetic.seed };
}

/** Small seeded badge for a seat: the equipped cup or dice set, or a muted placeholder. */
export function CosmeticBadge({
  cosmetic,
  slot,
  label,
  size = 34,
  testId,
  empty = false,
}: {
  cosmetic: EquippedCosmeticView | null;
  slot: number;
  label?: boolean;
  size?: number;
  testId?: string;
  empty?: boolean;
}) {
  const item = cosmetic ? equippedToItem(cosmetic, slot) : null;
  const visual = cosmetic ? generateItemVisual(cosmetic.seed) : null;
  const slotLabel = slot === ITEM_SLOT_CUP ? "Cup" : slot === ITEM_SLOT_DICE_SET ? "Dice" : "Item";
  const rarityClass = cosmetic ? (RARITY_CLASS[cosmetic.rarity] ?? RARITY_CLASS[0]) : "rare-common";
  return (
    <span
      className={cx("cosmetic-badge", `cosmetic-badge--${rarityClass}`, empty && "is-empty")}
      data-testid={testId}
      data-equipped={cosmetic ? "true" : "false"}
      data-mint={cosmetic?.mint ?? ""}
      data-seed={cosmetic?.seed ?? ""}
      data-slot={slot}
      title={
        cosmetic && visual
          ? `${visual.name} · ${RARITY_NAMES[cosmetic.rarity] ?? "Common"} ${slotLabel.toLowerCase()}`
          : `No ${slotLabel.toLowerCase()} equipped`
      }
    >
      {item ? (
        <ItemArt item={item} size={size} glow={false} />
      ) : (
        <span className="cosmetic-badge__ghost" style={{ width: size, height: size }}>
          {slot === ITEM_SLOT_CUP ? "♛" : "⚄"}
        </span>
      )}
      {label !== undefined && (
        <span className="cosmetic-badge__label">
          {visual ? visual.name : `No ${slotLabel.toLowerCase()}`}
        </span>
      )}
    </span>
  );
}

/** Row of equipped cup + dice badges for a seat (table, seats panel, spectator view). */
export function SeatCosmetics({
  cup,
  dice,
  prefix,
}: {
  cup: EquippedCosmeticView | null;
  dice: EquippedCosmeticView | null;
  prefix: string;
}) {
  return (
    <div className="seat-cosmetics" data-testid={`${prefix}-cosmetics`}>
      <CosmeticBadge cosmetic={cup} slot={ITEM_SLOT_CUP} testId={`${prefix}-cup`} />
      <CosmeticBadge cosmetic={dice} slot={ITEM_SLOT_DICE_SET} testId={`${prefix}-dice`} />
    </div>
  );
}
