// Cupped on-chain constants (devnet only). Program deployed from programs/cupped/src/lib.rs.
// Doc references: docs/ARCHITECTURE.md, docs/MAGICBLOCK_NOTES.md, docs/DECISIONS.md.
import { PublicKey } from "@solana/web3.js";

export const PROGRAM_ID = new PublicKey("G6vasp6BiBnCAeMSeZaCp6icRRA6jefhHh3rcsVaKpRS");
export const DELEGATION_PROGRAM_ID = new PublicKey("DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh");
export const MAGIC_PROGRAM_ID = new PublicKey("Magic11111111111111111111111111111111111111");
export const MAGIC_CONTEXT_ID = new PublicKey("MagicContext1111111111111111111111111111111");
export const PERMISSION_PROGRAM_ID = new PublicKey("ACLseoPoyC3cBqoUtkbjZ4aDrkurZW86v19pXz2XQnp1");
export const EPHEMERAL_VAULT_ID = new PublicKey("MagicVau1t999999999999999999999999999999999");
export const DEFAULT_EPHEMERAL_QUEUE = new PublicKey("5hBR571xnXppuCPveTrctfTU7tJLSN94nq7kv7FRK5Tc");
export const TEE_VALIDATOR = new PublicKey("MTEWGuqxUpYZGFJQcp8tLN7x5v9BSeoFHYWQQ3n3xzo");

export const DEFAULT_BASE_RPC = "https://rpc.magicblock.app/devnet";
export const DEFAULT_TEE_FQDN = "https://devnet-tee.magicblock.app";

export const CONFIG_SEED = "config";
export const MATCH_SEED = "match";
export const VAULT_SEED = "vault";
export const HAND_SEED = "hand";
export const PERMISSION_SEED = "permission:";

// Phase 7 ownership layer
export const PACK_CONFIG_SEED = "pack_config";
export const COLLECTION_SEED = "collection";
export const MINT_AUTHORITY_SEED = "mint_authority";
export const PACK_SEED = "pack";
export const PACK_GRANT_SEED = "pack_grant";
export const ITEM_MINT_SEED = "item_mint";

// Phase 8 cosmetics at the table (cosmetic only; never affects rules or odds)
export const PROFILE_SEED = "profile";
export const COSMETIC_SLOT = { CUP: 0, DICE: 1 } as const;

// Phase 9 marketplace (peer-to-peer fixed-price escrow listings per unique item mint)
export const LISTING_SEED = "listing";

export const PACK_TYPE = { STANDARD: 0, PREMIUM: 1, BOT_BOUNTY: 2 } as const;
export const PACK_TYPE_LABEL: Record<number, string> = {
  0: "Standard",
  1: "Premium",
  2: "Bot Bounty",
};
export const PACK_STATUS = { PENDING: 0, DRAWN: 1, CLAIMED: 2 } as const;
export const PACK_STATUS_LABEL: Record<number, string> = {
  0: "Sealed",
  1: "Ready to rip",
  2: "Opened",
};
export const PACK_SOURCE = { MATCH: 0, PURCHASE: 1 } as const;
export const PACK_SOURCE_LABEL: Record<number, string> = {
  0: "Match win",
  1: "Purchase",
};

export const DEFAULT_QUEUE = new PublicKey("Cuj97ggrhhidhbu39TijNVqE74xvKJ69gDervRUXAxGh");
export const TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey(
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
);

export const STATUS = {
  OPEN: 0,
  FUNDED: 1,
  DELEGATED: 2,
  AWAITING_ROLL: 3,
  IN_ROUND: 4,
  REVEALING: 5,
  FINISHED: 6,
  SETTLED: 7,
  CANCELLED: 8,
} as const;

export type StatusCode = (typeof STATUS)[keyof typeof STATUS];

export const STATUS_LABEL: Record<number, string> = {
  0: "Open",
  1: "Ready",
  2: "Delegated",
  3: "Awaiting roll",
  4: "In round",
  5: "Revealing",
  6: "Finished",
  7: "Settled",
  8: "Cancelled",
};

export const PAYOUT_MODE = {
  WINNER_TAKES_ALL: 0,
  SPLIT_60_30_10: 1,
} as const;

export const MAX_SEATS = 6;
export const START_DICE_MAX = 5;
export const MIN_STAKE_LAMPORTS = 1_000_000n; // 0.001 SOL (devnet Config min_stake)
export const DEFAULT_STAKE_LAMPORTS = 1_000_000n;
export const FEE_BPS = 250;

export function formatSol(lamports: bigint | number | string, digits = 3): string {
  const n = Number(lamports) / 1_000_000_000;
  if (!Number.isFinite(n)) return "0";
  return n.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: digits });
}

export function shortAddress(address: string, chars = 4): string {
  if (!address) return "";
  return `${address.slice(0, chars)}…${address.slice(-chars)}`;
}

export function explorerTx(sig: string): string {
  return `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
}

export function explorerAddress(address: string): string {
  return `https://explorer.solana.com/address/${address}?cluster=devnet`;
}
