import { PublicKey } from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  COLLECTION_SEED,
  CONFIG_SEED,
  HAND_SEED,
  ITEM_MINT_SEED,
  LISTING_SEED,
  MATCH_SEED,
  MINT_AUTHORITY_SEED,
  PACK_CONFIG_SEED,
  PACK_GRANT_SEED,
  PACK_SEED,
  PERMISSION_PROGRAM_ID,
  PERMISSION_SEED,
  PROFILE_SEED,
  PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  VAULT_SEED,
} from "./constants.js";

export function u64Le(value: bigint | number | string): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(value));
  return b;
}

export function configPda(): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from(CONFIG_SEED)], PROGRAM_ID)[0];
}

export function matchPda(matchId: bigint | number | string): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from(MATCH_SEED), u64Le(matchId)], PROGRAM_ID)[0];
}

export function vaultPda(match: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from(VAULT_SEED), match.toBuffer()],
    PROGRAM_ID,
  )[0];
}

export function handPda(match: PublicKey, seat: number): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from(HAND_SEED), match.toBuffer(), Buffer.from([seat])],
    PROGRAM_ID,
  )[0];
}

export function permissionPda(hand: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from(PERMISSION_SEED), hand.toBuffer()],
    PERMISSION_PROGRAM_ID,
  )[0];
}

// ------------------------------ Phase 7 packs ------------------------------

export function packConfigPda(): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from(PACK_CONFIG_SEED)], PROGRAM_ID)[0];
}

export function collectionPda(): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from(COLLECTION_SEED)], PROGRAM_ID)[0];
}

export function mintAuthorityPda(): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from(MINT_AUTHORITY_SEED)], PROGRAM_ID)[0];
}

export function packDrawPda(packId: bigint | number | string): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from(PACK_SEED), u64Le(packId)],
    PROGRAM_ID,
  )[0];
}

export function packGrantPda(match: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from(PACK_GRANT_SEED), match.toBuffer()],
    PROGRAM_ID,
  )[0];
}

export function itemMintPda(packDraw: PublicKey, index: number): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from(ITEM_MINT_SEED), packDraw.toBuffer(), Buffer.from([index])],
    PROGRAM_ID,
  )[0];
}

export function associatedTokenAddress(owner: PublicKey, mint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [owner.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), mint.toBuffer()],
    ASSOCIATED_TOKEN_PROGRAM_ID,
  )[0];
}

// ------------------------------ Phase 8 cosmetics ------------------------------

export function profilePda(owner: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from(PROFILE_SEED), owner.toBuffer()],
    PROGRAM_ID,
  )[0];
}

// ------------------------------ Phase 9 marketplace ------------------------------

export function listingPda(mint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [Buffer.from(LISTING_SEED), mint.toBuffer()],
    PROGRAM_ID,
  )[0];
}

export function matchAddresses(matchId: bigint | number | string) {
  const match = matchPda(matchId);
  const vault = vaultPda(match);
  return {
    matchId: String(matchId),
    match,
    vault,
    hands: [handPda(match, 0), handPda(match, 1)],
    permissions: [permissionPda(handPda(match, 0)), permissionPda(handPda(match, 1))],
  };
}
