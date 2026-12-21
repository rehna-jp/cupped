import { cx } from "../lib/format";

export type DieSize = "xs" | "sm" | "md" | "lg" | "xl";

const PIPS: Record<number, Array<[number, number]>> = {
  1: [[50, 50]],
  2: [
    [32, 32],
    [68, 68],
  ],
  3: [
    [32, 32],
    [50, 50],
    [68, 68],
  ],
  4: [
    [32, 32],
    [68, 32],
    [32, 68],
    [68, 68],
  ],
  5: [
    [32, 32],
    [68, 32],
    [50, 50],
    [32, 68],
    [68, 68],
  ],
  6: [
    [32, 28],
    [68, 28],
    [32, 50],
    [68, 50],
    [32, 72],
    [68, 72],
  ],
};

export function CupGlyph() {
  return (
    <svg viewBox="0 0 40 40" aria-hidden="true" className="cup-glyph">
      <path d="M11 12h18l-2.2 16.4A4 4 0 0 1 22.84 32h-5.68a4 4 0 0 1-3.96-3.6L11 12Z" fill="currentColor" />
      <rect x="9" y="9.4" width="22" height="3.4" rx="1.7" fill="currentColor" />
    </svg>
  );
}

export function Die({
  value,
  size = "md",
  hidden = false,
  empty = false,
  highlight = false,
  dim = false,
}: {
  value?: number;
  size?: DieSize;
  hidden?: boolean;
  empty?: boolean;
  highlight?: boolean;
  dim?: boolean;
}) {
  if (empty || (!hidden && (!value || value < 1 || value > 6))) {
    return <span className={cx("die", `die--${size}`, "die--empty")} aria-hidden="true" />;
  }
  if (hidden) {
    return (
      <span className={cx("die", `die--${size}`, "die--hidden")} aria-hidden="true">
        <CupGlyph />
      </span>
    );
  }
  const pips = PIPS[value!] ?? [];
  return (
    <span
      className={cx("die", `die--${size}`, highlight && "is-highlight", dim && "is-dim")}
      role="img"
      aria-label={`die showing ${value}`}
    >
      <svg viewBox="0 0 100 100" aria-hidden="true">
        <rect x="4" y="4" width="92" height="92" rx="23" className="die__body" />
        {pips.map(([x, y], i) => (
          <circle key={i} cx={x} cy={y} r={value === 1 ? 11.5 : 8.6} className="die__pip" />
        ))}
      </svg>
    </span>
  );
}

export function DiceRow({
  values,
  size = "md",
  max = 5,
  hidden = false,
  highlightFace,
  emptyLabel,
}: {
  values: number[];
  size?: DieSize;
  max?: number;
  hidden?: boolean;
  highlightFace?: number;
  emptyLabel?: string;
}) {
  const slots = Math.max(values.length, 0);
  if (slots === 0 && emptyLabel) {
    return <span className="dice-row__note">{emptyLabel}</span>;
  }
  const out = [];
  for (let i = 0; i < Math.min(max, slots); i++) {
    const v = values[i]!;
    if (hidden) out.push(<Die key={i} size={size} hidden />);
    else
      out.push(
        <Die
          key={i}
          value={v}
          size={size}
          highlight={highlightFace !== undefined && v === highlightFace}
          dim={highlightFace !== undefined && v !== highlightFace}
        />,
      );
  }
  if (out.length === 0) {
    return <span className="dice-row__note">No dice left</span>;
  }
  return <span className="dice-row">{out}</span>;
}
