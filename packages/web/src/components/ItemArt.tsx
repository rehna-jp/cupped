// Procedural collectible art: fully derived from the 8-byte item seed (no image hosting,
// no thumbnails). Names/palettes/patterns come from @cupped/rules generateItemVisual.
import { useId, useMemo } from "react";
import {
  ITEM_SLOT_CUP,
  ITEM_SLOT_NAMES,
  RARITY_NAMES,
  generateItemVisual,
  type ItemVisual,
} from "@cupped/rules";
import type { PublicPackItem } from "@cupped/sdk";
import { explorerAddress } from "@cupped/sdk";
import { cx } from "../lib/format";

export const RARITY_CLASS = ["rare-common", "rare-rare", "rare-epic", "rare-legendary"] as const;
export const RARITY_LABEL = RARITY_NAMES;
export const SLOT_LABEL = ITEM_SLOT_NAMES;

export function itemVisual(item: PublicPackItem): ItemVisual {
  return generateItemVisual(item.seed);
}

function PatternOverlay({ pattern, id, color }: { pattern: string; id: string; color: string }) {
  let body: React.ReactNode = null;
  switch (pattern) {
    case "stripes":
      body = (
        <>
          <rect x="0" y="0" width="10" height="10" fill={color} />
          <rect x="20" y="0" width="10" height="10" fill={color} />
        </>
      );
      break;
    case "checker":
      body = (
        <>
          <rect x="0" y="0" width="10" height="10" fill={color} />
          <rect x="10" y="10" width="10" height="10" fill={color} />
        </>
      );
      break;
    case "dots":
      body = <circle cx="5" cy="5" r="2.2" fill={color} />;
      break;
    case "waves":
      body = <path d="M0 7 Q5 1 10 7 T20 7" fill="none" stroke={color} strokeWidth="1.6" />;
      break;
    case "diamonds":
      body = <path d="M5 1 L9 5 L5 9 L1 5 Z" fill={color} />;
      break;
    case "stars":
      body = <path d="M5 1 L6.2 4 L9 4.2 L6.8 6 L7.5 9 L5 7.2 L2.5 9 L3.2 6 L1 4.2 L3.8 4 Z" fill={color} />;
      break;
    case "rings":
      body = <circle cx="5" cy="5" r="3.4" fill="none" stroke={color} strokeWidth="1.3" />;
      break;
    case "zigzag":
      body = <path d="M0 8 L3 3 L6 8 L9 3 L12 8" fill="none" stroke={color} strokeWidth="1.4" />;
      break;
    case "mosaic":
      body = (
        <>
          <rect x="1" y="1" width="4" height="4" fill={color} />
          <rect x="6" y="6" width="4" height="4" fill={color} />
        </>
      );
      break;
    case "scales":
      body = <path d="M0 6 Q5 0 10 6" fill="none" stroke={color} strokeWidth="1.4" />;
      break;
    case "crescent":
      body = <path d="M7 1 A4 4 0 1 0 7 9 A3 3 0 1 1 7 1 Z" fill={color} />;
      break;
    default:
      body = <path d="M0 0 H10 M0 5 H10 M0 10 H10" stroke={color} strokeWidth="1" fill="none" />;
  }
  return (
    <pattern id={id} width="10" height="10" patternUnits="userSpaceOnUse">
      {body}
    </pattern>
  );
}

/** A single collectible rendered from its seed: background, pattern, glowing item silhouette. */
export function ItemArt({
  item,
  size = 168,
  glow = true,
}: {
  item: PublicPackItem;
  size?: number;
  glow?: boolean;
}) {
  const uid = useId().replace(/[:]/g, "");
  const visual = useMemo(() => generateItemVisual(item.seed), [item.seed]);
  const { palette, pattern } = visual;
  const isCup = item.slot === ITEM_SLOT_CUP;
  const rarityClass = RARITY_CLASS[item.rarity] ?? RARITY_CLASS[0];

  return (
    <svg
      className={cx("item-art", glow && `item-art--${rarityClass}`, item.rarity === 3 && "item-art--legendary")}
      width={size}
      height={size}
      viewBox="0 0 160 160"
      role="img"
      aria-label={`${visual.name} (${RARITY_LABEL[item.rarity] ?? "Common"} ${SLOT_LABEL[item.slot] ?? "item"})`}
      data-rarity={item.rarity}
      data-slot={item.slot}
    >
      <defs>
        <radialGradient id={`bg-${uid}`} cx="50%" cy="38%" r="75%">
          <stop offset="0%" stopColor={palette.primary} stopOpacity="0.55" />
          <stop offset="55%" stopColor={palette.background} stopOpacity="0.96" />
          <stop offset="100%" stopColor="#04080a" />
        </radialGradient>
        <linearGradient id={`item-${uid}`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor={palette.secondary} />
          <stop offset="45%" stopColor={palette.primary} />
          <stop offset="100%" stopColor={palette.background} />
        </linearGradient>
        <filter id={`glow-${uid}`} x="-40%" y="-40%" width="180%" height="180%">
          <feGaussianBlur stdDeviation="5" result="b" />
          <feMerge>
            <feMergeNode in="b" />
            <feMergeNode in="SourceGraphic" />
          </feMerge>
        </filter>
        <PatternOverlay pattern={pattern} id={`pat-${uid}`} color={palette.secondary} />
        <clipPath id={`frame-${uid}`}>
          <rect x="6" y="6" width="148" height="148" rx="22" />
        </clipPath>
      </defs>

      <g clipPath={`url(#frame-${uid})`}>
        <rect x="6" y="6" width="148" height="148" rx="22" fill={`url(#bg-${uid})`} />
        <rect x="6" y="6" width="148" height="148" fill={`url(#pat-${uid})`} opacity="0.14" />
        {item.rarity >= 2 && (
          <circle
            cx="80"
            cy="80"
            r={item.rarity === 3 ? 64 : 54}
            fill="none"
            stroke={palette.glow}
            strokeWidth={item.rarity === 3 ? 1.6 : 1}
            strokeDasharray={item.rarity === 3 ? "3 5" : undefined}
            opacity="0.5"
            className={item.rarity === 3 ? "item-art__orbit" : undefined}
          />
        )}

        {isCup ? (
          <g filter={`url(#glow-${uid})`}>
            {/* goblet bowl */}
            <path
              d="M46 44 H114 C114 78 103 96 80 100 C57 96 46 78 46 44 Z"
              fill={`url(#item-${uid})`}
              stroke={palette.accent}
              strokeWidth="2.5"
            />
            {/* rim */}
            <ellipse cx="80" cy="44" rx="34" ry="7.5" fill={palette.accent} opacity="0.9" />
            <ellipse cx="80" cy="44" rx="27" ry="5" fill={palette.background} opacity="0.55" />
            {/* emblem */}
            <path d="M80 56 L89 68 L80 84 L71 68 Z" fill={palette.accent} opacity="0.92" />
            {/* stem and base */}
            <rect x="75" y="98" width="10" height="24" rx="3" fill={palette.primary} stroke={palette.accent} strokeWidth="2" />
            <ellipse cx="80" cy="126" rx="30" ry="8" fill={palette.primary} stroke={palette.accent} strokeWidth="2.5" />
            <ellipse cx="80" cy="123" rx="22" ry="4.5" fill={palette.secondary} opacity="0.55" />
            {/* glint */}
            <path d="M58 52 C58 68 63 82 72 90" fill="none" stroke="#ffffff" strokeOpacity="0.5" strokeWidth="3" strokeLinecap="round" />
          </g>
        ) : (
          <g filter={`url(#glow-${uid})`}>
            {/* dice set: three tilted dice */}
            <g transform="translate(40 56) rotate(-12)">
              <rect width="46" height="46" rx="10" fill={`url(#item-${uid})`} stroke={palette.accent} strokeWidth="2.5" />
              <circle cx="13" cy="13" r="4" fill={palette.accent} />
              <circle cx="33" cy="33" r="4" fill={palette.accent} />
              <circle cx="23" cy="23" r="4" fill={palette.accent} />
            </g>
            <g transform="translate(80 44) rotate(10)">
              <rect width="42" height="42" rx="9" fill={`url(#item-${uid})`} stroke={palette.secondary} strokeWidth="2.5" />
              <circle cx="12" cy="12" r="3.5" fill={palette.secondary} />
              <circle cx="30" cy="12" r="3.5" fill={palette.secondary} />
              <circle cx="12" cy="30" r="3.5" fill={palette.secondary} />
              <circle cx="30" cy="30" r="3.5" fill={palette.secondary} />
            </g>
            <g transform="translate(62 86) rotate(3)">
              <rect width="44" height="44" rx="10" fill={`url(#item-${uid})`} stroke={palette.accent} strokeWidth="2.5" />
              <circle cx="12" cy="12" r="3.5" fill={palette.accent} />
              <circle cx="32" cy="12" r="3.5" fill={palette.accent} />
              <circle cx="22" cy="22" r="3.5" fill={palette.accent} />
              <circle cx="12" cy="32" r="3.5" fill={palette.accent} />
              <circle cx="32" cy="32" r="3.5" fill={palette.accent} />
            </g>
          </g>
        )}

        {item.rarity === 3 && (
          <>
            <path d="M30 28 l2 6 6 2 -6 2 -2 6 -2 -6 -6 -2 6 -2 Z" fill="#fff7d6" className="item-art__spark item-art__spark--a" />
            <path d="M128 36 l1.6 4.6 4.6 1.6 -4.6 1.6 -1.6 4.6 -1.6 -4.6 -4.6 -1.6 4.6 -1.6 Z" fill="#fff7d6" className="item-art__spark item-art__spark--b" />
            <path d="M122 120 l1.4 4 4 1.4 -4 1.4 -1.4 4 -1.4 -4 -4 -1.4 4 -1.4 Z" fill="#fff7d6" className="item-art__spark item-art__spark--c" />
          </>
        )}
      </g>
      <rect
        x="6"
        y="6"
        width="148"
        height="148"
        rx="22"
        fill="none"
        stroke={palette.accent}
        strokeOpacity="0.55"
        strokeWidth="1.5"
      />
    </svg>
  );
}

export function RarityPill({ rarity }: { rarity: number }) {
  return (
    <span className={cx("pill", `rarity-pill rarity-pill--${RARITY_CLASS[rarity] ?? "rare-common"}`)}>
      {RARITY_LABEL[rarity] ?? "Common"}
    </span>
  );
}

/** Collectible card with optional mint/explorer link and actions. */
export function ItemCard({
  item,
  mint,
  size = 168,
  actions,
  testId,
}: {
  item: PublicPackItem;
  mint?: string;
  size?: number;
  actions?: React.ReactNode;
  testId?: string;
}) {
  const visual = useMemo(() => generateItemVisual(item.seed), [item.seed]);
  return (
    <article
      className={cx("item-card card", `item-card--${RARITY_CLASS[item.rarity] ?? "rare-common"}`)}
      data-testid={testId}
      data-rarity={item.rarity}
      data-slot={item.slot}
      data-mint={mint ?? ""}
    >
      <ItemArt item={item} size={size} />
      <div className="item-card__body">
        <span className="eyebrow">{SLOT_LABEL[item.slot] ?? "Collectible"}</span>
        <h3 className="item-card__name">{visual.name}</h3>
        <div className="item-card__meta">
          <RarityPill rarity={item.rarity} />
          <span className="mono seed-chip" title={item.seed}>
            #{item.seed.slice(0, 8)}
          </span>
        </div>
        {mint && (
          <a
            className="item-card__link mono"
            href={explorerAddress(mint)}
            target="_blank"
            rel="noreferrer"
            data-testid="item-explorer-link"
          >
            {mint.slice(0, 4)}…{mint.slice(-4)} on explorer ↗
          </a>
        )}
        {actions && <div className="item-card__actions">{actions}</div>}
      </div>
    </article>
  );
}
