import { DOMAINS, SEED_BYTES } from "./constants.js";
import { bytesToHex, concatBytes, parseSeed, u32LeFromBytes, utf8, type Hex } from "./bytes.js";
import { sha256 } from "./sha256.js";

export const ADJECTIVES = [
  "Gilded",
  "Obsidian",
  "Velvet",
  "Neon",
  "Frosted",
  "Molten",
  "Cobalt",
  "Crimson",
  "Jade",
  "Ivory",
  "Amber",
  "Midnight",
  "Astral",
  "Solar",
  "Phantom",
  "Prismatic",
] as const;

export const NOUNS = [
  "Chalice",
  "Goblet",
  "Tumbler",
  "Cup",
  "Die",
  "Dice Set",
  "Shaker",
  "Tower",
  "Reliquary",
  "Flagon",
  "Horn",
  "Vessel",
  "Orb",
  "Censer",
  "Crucible",
  "Totem",
] as const;

export interface ItemPalette {
  background: Hex;
  primary: Hex;
  secondary: Hex;
  accent: Hex;
  glow: Hex;
}

export const PALETTES: readonly ItemPalette[] = [
  { background: "#12081f", primary: "#7c3aed", secondary: "#c4b5fd", accent: "#fbbf24", glow: "#a855f7" },
  { background: "#08131f", primary: "#0ea5e9", secondary: "#7dd3fc", accent: "#f472b6", glow: "#38bdf8" },
  { background: "#1a0a0a", primary: "#dc2626", secondary: "#fca5a5", accent: "#fde047", glow: "#ef4444" },
  { background: "#06140e", primary: "#10b981", secondary: "#6ee7b7", accent: "#f59e0b", glow: "#34d399" },
  { background: "#14100a", primary: "#d97706", secondary: "#fcd34d", accent: "#f43f5e", glow: "#fbbf24" },
  { background: "#0b0b12", primary: "#64748b", secondary: "#cbd5e1", accent: "#22d3ee", glow: "#94a3b8" },
  { background: "#1b0f17", primary: "#db2777", secondary: "#f9a8d4", accent: "#facc15", glow: "#ec4899" },
  { background: "#0a1420", primary: "#2563eb", secondary: "#93c5fd", accent: "#4ade80", glow: "#60a5fa" },
  { background: "#15120b", primary: "#eab308", secondary: "#fef08a", accent: "#fb7185", glow: "#facc15" },
  { background: "#0f1a14", primary: "#059669", secondary: "#a7f3d0", accent: "#f97316", glow: "#10b981" },
  { background: "#160b1f", primary: "#9333ea", secondary: "#e9d5ff", accent: "#22d3ee", glow: "#c084fc" },
  { background: "#1f0b0f", primary: "#e11d48", secondary: "#fecdd3", accent: "#fbbf24", glow: "#fb7185" },
];

export const PATTERNS = [
  "stripes",
  "checker",
  "dots",
  "waves",
  "diamonds",
  "stars",
  "rings",
  "zigzag",
  "mosaic",
  "scales",
  "crescent",
  "grid",
] as const;

export type PatternName = (typeof PATTERNS)[number];

export interface ItemVisual {
  seed: Hex;
  name: string;
  palette: ItemPalette;
  paletteIndex: number;
  pattern: PatternName;
  patternIndex: number;
  adjective: string;
  noun: string;
}

/**
 * Deterministic procedural item visual (must match Rust):
 *   h = sha256( "cupped-item-art-v1" || seed[8] )
 *   adjective = ADJECTIVES[u32_le(h[0..4]) % 16]
 *   noun      = NOUNS[u32_le(h[4..8]) % 16]
 *   palette   = PALETTES[u32_le(h[8..12]) % 12]
 *   pattern   = PATTERNS[u32_le(h[12..16]) % 12]
 *   name      = `${adjective} ${noun}`
 */
export function generateItemVisual(seed: Uint8Array | Hex): ItemVisual {
  const seedBytes = parseSeed(seed);
  if (seedBytes.length !== SEED_BYTES) throw new Error("seed must be 8 bytes");
  const seedHex = typeof seed === "string" ? seed.toLowerCase() : bytesToHex(seedBytes);
  const h = sha256(concatBytes(utf8(DOMAINS.itemArt), seedBytes));
  const adjectiveIndex = u32LeFromBytes(h, 0) % ADJECTIVES.length;
  const nounIndex = u32LeFromBytes(h, 4) % NOUNS.length;
  const paletteIndex = u32LeFromBytes(h, 8) % PALETTES.length;
  const patternIndex = u32LeFromBytes(h, 12) % PATTERNS.length;
  const adjective = ADJECTIVES[adjectiveIndex]!;
  const noun = NOUNS[nounIndex]!;
  return {
    seed: seedHex,
    name: `${adjective} ${noun}`,
    palette: { ...PALETTES[paletteIndex]! },
    paletteIndex,
    pattern: PATTERNS[patternIndex]!,
    patternIndex,
    adjective,
    noun,
  };
}
