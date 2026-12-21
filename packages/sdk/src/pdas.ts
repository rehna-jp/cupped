import { PublicKey } from "@solana/web3.js";
import {
  CONFIG_SEED,
  HAND_SEED,
  MATCH_SEED,
  PERMISSION_PROGRAM_ID,
  PERMISSION_SEED,
  PROGRAM_ID,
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
