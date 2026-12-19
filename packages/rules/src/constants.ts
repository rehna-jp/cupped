export const MAX_PLAYERS = 6;
export const MIN_PLAYERS = 2;
export const START_DICE = 5;
export const DICE_SIDES = 6;
export const MIN_FACE = 1;
export const MAX_FACE = 6;
export const TURN_SECONDS = 20;
export const MAX_CONSECUTIVE_TIMEOUTS = 2;
export const BPS_DENOMINATOR = 10_000;
export const MAX_TOTAL_DICE = MAX_PLAYERS * START_DICE;

export const ITEM_SLOT_COUNT = 2;
export const PACK_SIZE = 3;
export const SEED_BYTES = 8;
export const SALT_BYTES = 16;
export const RANDOMNESS_BYTES = 32;

export const RARITY_COMMON = 0 as const;
export const RARITY_RARE = 1 as const;
export const RARITY_EPIC = 2 as const;
export const RARITY_LEGENDARY = 3 as const;
export const RARITY_NAMES = ["Common", "Rare", "Epic", "Legendary"] as const;

export const ITEM_SLOT_CUP = 0 as const;
export const ITEM_SLOT_DICE_SET = 1 as const;
export const ITEM_SLOT_NAMES = ["Cup", "Dice Set"] as const;

export const PACK_TYPE_STANDARD = 0 as const;
export const PACK_TYPE_PREMIUM = 1 as const;
export const PACK_TYPE_BOT_BOUNTY = 2 as const;
export const PACK_TYPE_NAMES = ["Standard", "Premium", "Bot Bounty"] as const;

export const DOMAINS = {
  handDice: "cupped-die-v2",
  handSalt: "cupped-salt-v2",
  item: "cupped-item-v2",
  itemArt: "cupped-item-art-v1",
} as const;
