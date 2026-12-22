// Shared transaction builders for the base layer and the Private ER (TEE).
// Account sets mirror scripts/e2e-phase3.ts (verified on devnet 2026-12-20).
import { BN } from "@coral-xyz/anchor";
import { PublicKey, SystemProgram } from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  DEFAULT_QUEUE,
  EPHEMERAL_VAULT_ID,
  MAGIC_CONTEXT_ID,
  MAGIC_PROGRAM_ID,
  PERMISSION_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
} from "./constants.js";
import {
  associatedTokenAddress,
  collectionPda,
  configPda,
  handPda,
  itemMintPda,
  listingPda,
  matchPda,
  mintAuthorityPda,
  packConfigPda,
  packDrawPda,
  packGrantPda,
  permissionPda,
  profilePda,
  vaultPda,
} from "./pdas.js";
import { remaining } from "./program.js";

export interface TxResult {
  sig: string;
}

// ------------------------------- Base layer -------------------------------

export async function createMatchTx(
  program: any,
  args: { host: PublicKey; config: PublicKey; matchId: bigint | number | string; stake: bigint | number | string; maxPlayers?: number; payoutMode?: number },
): Promise<{ sig: string; match: PublicKey; vault: PublicKey }> {
  const match = matchPda(args.matchId);
  const vault = vaultPda(match);
  const sig = await program.methods
    .createMatch(new BN(String(args.stake)), args.maxPlayers ?? 2, args.payoutMode ?? 0)
    .accounts({
      host: args.host,
      config: args.config,
      matchAccount: match,
      vault,
      systemProgram: SystemProgram.programId,
    })
    .rpc();
  return { sig, match, vault };
}

export async function joinMatchTx(
  program: any,
  args: { player: PublicKey; match: PublicKey },
): Promise<string> {
  const vault = vaultPda(args.match);
  return program.methods
    .joinMatch()
    .accounts({
      player: args.player,
      matchAccount: args.match,
      vault,
      systemProgram: SystemProgram.programId,
    })
    .rpc();
}

export async function initHandTx(
  program: any,
  args: { payer: PublicKey; match: PublicKey; seat: number },
): Promise<string> {
  return program.methods
    .initHand(args.seat)
    .accounts({
      payer: args.payer,
      matchAccount: args.match,
      hand: handPda(args.match, args.seat),
      systemProgram: SystemProgram.programId,
    })
    .rpc();
}

export async function delegateHandTx(
  program: any,
  args: { host: PublicKey; match: PublicKey; seat: number },
): Promise<string> {
  return program.methods
    .delegateHand(args.seat)
    .accounts({
      host: args.host,
      matchAccount: args.match,
      hand: handPda(args.match, args.seat),
    })
    .rpc();
}

export async function startMatchTx(
  program: any,
  args: { host: PublicKey; match: PublicKey; playerCount: number },
): Promise<string> {
  const hands = Array.from({ length: args.playerCount }, (_, seat) => handPda(args.match, seat));
  return program.methods
    .startMatch()
    .accounts({ host: args.host, matchAccount: args.match })
    .remainingAccounts(remaining(hands, true))
    .rpc();
}

export async function delegateMatchTx(
  program: any,
  args: { host: PublicKey; match: PublicKey; matchId: bigint | number | string },
): Promise<string> {
  return program.methods
    .delegateMatch(new BN(String(args.matchId)))
    .accounts({ host: args.host, matchAccount: args.match })
    .rpc();
}

export async function cancelMatchTx(
  program: any,
  args: { host: PublicKey; match: PublicKey },
): Promise<string> {
  return program.methods
    .cancelMatch()
    .accounts({
      host: args.host,
      matchAccount: args.match,
      vault: vaultPda(args.match),
    })
    .rpc();
}

export async function emergencyRefundTx(
  program: any,
  args: { match: PublicKey; players: PublicKey[] | string[] },
): Promise<string> {
  const players = args.players.map((p) => (typeof p === "string" ? new PublicKey(p) : p));
  return program.methods
    .emergencyRefund()
    .accounts({
      matchAccount: args.match,
      vault: vaultPda(args.match),
    })
    .remainingAccounts(remaining(players, true))
    .rpc();
}

export async function settleMatchTx(
  program: any,
  args: { config: PublicKey; match: PublicKey; treasury: PublicKey; recipients: PublicKey[] },
): Promise<string> {
  const vault = vaultPda(args.match);
  return program.methods
    .settleMatch()
    .accounts({
      config: args.config,
      matchAccount: args.match,
      vault,
      treasury: args.treasury,
    })
    .remainingAccounts(remaining(args.recipients, true))
    .rpc();
}

// ---------------------------------- TEE -----------------------------------

export async function initHandPermissionTx(
  program: any,
  args: { owner: PublicKey; match: PublicKey; seat: number },
): Promise<string> {
  const hand = handPda(args.match, args.seat);
  return program.methods
    .initHandPermission(args.seat)
    .accounts({
      owner: args.owner,
      matchAccount: args.match,
      hand,
      permission: permissionPda(hand),
      permissionProgram: PERMISSION_PROGRAM_ID,
      ephemeralVault: EPHEMERAL_VAULT_ID,
      magicProgram: MAGIC_PROGRAM_ID,
    })
    .rpc();
}

export async function requestRollTx(
  program: any,
  args: { payer: PublicKey; match: PublicKey; playerCount: number },
): Promise<string> {
  const accounts: PublicKey[] = [];
  for (let seat = 0; seat < args.playerCount; seat++) accounts.push(handPda(args.match, seat));
  for (let seat = 0; seat < args.playerCount; seat++) {
    accounts.push(permissionPda(handPda(args.match, seat)));
  }
  return program.methods
    .requestRoll()
    .accounts({ payer: args.payer, matchAccount: args.match })
    .remainingAccounts(remaining(accounts, true))
    .rpc();
}

export async function placeBidTx(
  program: any,
  args: { player: PublicKey; match: PublicKey; quantity: number; face: number },
): Promise<string> {
  return program.methods
    .placeBid(args.quantity, args.face)
    .accounts({ player: args.player, matchAccount: args.match })
    .rpc();
}

export async function challengeTx(
  program: any,
  args: { player: PublicKey; match: PublicKey; playerCount: number },
): Promise<string> {
  const hands = Array.from({ length: args.playerCount }, (_, seat) => handPda(args.match, seat));
  return program.methods
    .challenge()
    .accounts({ player: args.player, matchAccount: args.match })
    .remainingAccounts(remaining(hands, true))
    .rpc();
}

export async function claimTimeoutTx(
  program: any,
  args: { caller: PublicKey; match: PublicKey },
): Promise<string> {
  return program.methods
    .claimTimeout()
    .accounts({ caller: args.caller, matchAccount: args.match })
    .rpc();
}

export async function leaveMatchTx(
  program: any,
  args: { player: PublicKey; match: PublicKey },
): Promise<string> {
  return program.methods
    .leaveMatch()
    .accounts({ player: args.player, matchAccount: args.match })
    .rpc();
}

export async function scrubHandTx(
  program: any,
  args: { payer: PublicKey; match: PublicKey; seat: number },
): Promise<string> {
  const hand = handPda(args.match, args.seat);
  return program.methods
    .scrubHand(args.seat)
    .accounts({
      payer: args.payer,
      matchAccount: args.match,
      hand,
      permission: permissionPda(hand),
      permissionProgram: PERMISSION_PROGRAM_ID,
      ephemeralVault: EPHEMERAL_VAULT_ID,
      magicProgram: MAGIC_PROGRAM_ID,
    })
    .rpc();
}

// ------------------------------ Phase 7 packs ------------------------------

export async function initializePackConfigTx(
  program: any,
  args: { admin: PublicKey; prices: bigint[] | number[] },
): Promise<string> {
  const config = configPda();
  return program.methods
    .initializePackConfig(args.prices.map((p) => new BN(String(p))))
    .accounts({
      admin: args.admin,
      config,
      packConfig: packConfigPda(),
      collection: collectionPda(),
      systemProgram: SystemProgram.programId,
    })
    .rpc();
}

export async function updatePackConfigTx(
  program: any,
  args: {
    admin: PublicKey;
    prices: bigint[] | number[];
    odds: number[][][];
  },
): Promise<string> {
  return program.methods
    .updatePackConfig(
      args.prices.map((p) => new BN(String(p))),
      args.odds,
    )
    .accounts({ admin: args.admin, packConfig: packConfigPda() })
    .rpc();
}

export async function buyPackTx(
  program: any,
  args: {
    buyer: PublicKey;
    packType: number;
    packId: bigint | number | string;
    treasury: PublicKey;
  },
): Promise<{ sig: string; packDraw: PublicKey }> {
  const packDraw = packDrawPda(args.packId);
  const sig = await program.methods
    .buyPack(args.packType, new BN(String(args.packId)))
    .accounts({
      buyer: args.buyer,
      config: configPda(),
      packConfig: packConfigPda(),
      collection: collectionPda(),
      packDraw,
      treasury: args.treasury,
      systemProgram: SystemProgram.programId,
    })
    .rpc();
  return { sig, packDraw };
}

export async function grantWinPackTx(
  program: any,
  args: {
    owner: PublicKey;
    matchId: bigint | number | string;
    packId: bigint | number | string;
  },
): Promise<{ sig: string; packDraw: PublicKey }> {
  const match = matchPda(args.matchId);
  const vault = vaultPda(match);
  const packDraw = packDrawPda(args.packId);
  const sig = await program.methods
    .grantWinPack(new BN(String(args.packId)))
    .accounts({
      owner: args.owner,
      config: configPda(),
      matchAccount: match,
      vault,
      packConfig: packConfigPda(),
      collection: collectionPda(),
      packGrant: packGrantPda(match),
      packDraw,
      systemProgram: SystemProgram.programId,
    })
    .rpc();
  return { sig, packDraw };
}

export async function requestPackDrawTx(
  program: any,
  args: { owner: PublicKey; packId: bigint | number | string },
): Promise<string> {
  return program.methods
    .requestPackDraw(new BN(String(args.packId)))
    .accounts({
      payer: args.owner,
      packDraw: packDrawPda(args.packId),
      packConfig: packConfigPda(),
      oracleQueue: DEFAULT_QUEUE,
    })
    .rpc();
}

export async function claimPackTx(
  program: any,
  args: { owner: PublicKey; packId: bigint | number | string },
): Promise<{ sig: string; mints: PublicKey[] }> {
  const packDraw = packDrawPda(args.packId);
  const mints = [0, 1, 2].map((i) => itemMintPda(packDraw, i));
  const atas = mints.map((m) => associatedTokenAddress(args.owner, m));
  const sig = await program.methods
    .claimPack(new BN(String(args.packId)))
    .accounts({
      owner: args.owner,
      packDraw,
      collection: collectionPda(),
      mintAuthority: mintAuthorityPda(),
      mint0: mints[0],
      mint1: mints[1],
      mint2: mints[2],
      ata0: atas[0],
      ata1: atas[1],
      ata2: atas[2],
      tokenProgram: TOKEN_PROGRAM_ID,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    })
    .rpc();
  return { sig, mints };
}

// ------------------------------ Phase 8 cosmetics ------------------------------

export async function equipTx(
  program: any,
  args: { owner: PublicKey; packId: bigint | number | string; itemIndex: number },
): Promise<{ sig: string; profile: PublicKey; mint: PublicKey }> {
  const packDraw = packDrawPda(args.packId);
  const mint = itemMintPda(packDraw, args.itemIndex);
  const ownerAta = associatedTokenAddress(args.owner, mint);
  const sig = await program.methods
    .equip(new BN(String(args.packId)), args.itemIndex)
    .accounts({
      owner: args.owner,
      profile: profilePda(args.owner),
      packDraw,
      mint,
      ownerAta,
      systemProgram: SystemProgram.programId,
    })
    .rpc();
  return { sig, profile: profilePda(args.owner), mint };
}

// ------------------------------ Phase 9 marketplace ------------------------------

export async function listItemTx(
  program: any,
  args: {
    seller: PublicKey;
    packId: bigint | number | string;
    itemIndex: number;
    price: bigint | number | string;
    mint?: PublicKey;
  },
): Promise<{ sig: string; listing: PublicKey; mint: PublicKey; escrowAta: PublicKey }> {
  const packDraw = packDrawPda(args.packId);
  const mint = args.mint ?? itemMintPda(packDraw, args.itemIndex);
  const listing = listingPda(mint);
  const sellerAta = associatedTokenAddress(args.seller, mint);
  const escrowAta = associatedTokenAddress(listing, mint);
  const sig = await program.methods
    .listItem(new BN(String(args.packId)), args.itemIndex, new BN(String(args.price)))
    .accounts({
      seller: args.seller,
      config: configPda(),
      packDraw,
      mint,
      sellerAta,
      listing,
      escrowAta,
      tokenProgram: TOKEN_PROGRAM_ID,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    })
    .rpc();
  return { sig, listing, mint, escrowAta };
}

export async function cancelListingTx(
  program: any,
  args: { seller: PublicKey; mint: PublicKey },
): Promise<{ sig: string; listing: PublicKey; mint: PublicKey }> {
  const listing = listingPda(args.mint);
  const escrowAta = associatedTokenAddress(listing, args.mint);
  const sellerAta = associatedTokenAddress(args.seller, args.mint);
  const sig = await program.methods
    .cancelListing()
    .accounts({
      seller: args.seller,
      listing,
      mint: args.mint,
      escrowAta,
      sellerAta,
      tokenProgram: TOKEN_PROGRAM_ID,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    })
    .rpc();
  return { sig, listing, mint: args.mint };
}

export async function buyItemTx(
  program: any,
  args: { buyer: PublicKey; seller: PublicKey; mint: PublicKey; treasury: PublicKey },
): Promise<{ sig: string; listing: PublicKey; mint: PublicKey; buyerAta: PublicKey }> {
  const listing = listingPda(args.mint);
  const escrowAta = associatedTokenAddress(listing, args.mint);
  const buyerAta = associatedTokenAddress(args.buyer, args.mint);
  const sig = await program.methods
    .buyItem()
    .accounts({
      buyer: args.buyer,
      seller: args.seller,
      config: configPda(),
      treasury: args.treasury,
      listing,
      mint: args.mint,
      escrowAta,
      buyerAta,
      tokenProgram: TOKEN_PROGRAM_ID,
      associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
      systemProgram: SystemProgram.programId,
    })
    .rpc();
  return { sig, listing, mint: args.mint, buyerAta };
}

export async function finishMatchTx(
  program: any,
  args: { payer: PublicKey; match: PublicKey; config: PublicKey; players: PublicKey[] | string[] },
): Promise<string> {
  const players = args.players.map((p) => (typeof p === "string" ? new PublicKey(p) : p));
  const n = players.length;
  const hands = Array.from({ length: n }, (_, seat) => handPda(args.match, seat));
  const permissions = hands.map((h) => permissionPda(h));
  return program.methods
    .finishMatch()
    .accounts({
      payer: args.payer,
      matchAccount: args.match,
      config: args.config,
      magicProgram: MAGIC_PROGRAM_ID,
      magicContext: MAGIC_CONTEXT_ID,
    })
    .remainingAccounts([
      ...remaining(hands, true),
      ...remaining(permissions, false),
      ...remaining(players, false),
    ])
    .rpc();
}
