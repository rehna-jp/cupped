// Cupped Phase 2 Anchor integration tests (base-layer program).
//
// Run with `npm run test:program` (builds local validator program with the
// `test-harness` feature so tests can place a Match into Finished state without
// exposing that instruction in the production/devnet build).
//
// Coverage: config validation/update, create/join/cancel, Vault accounting,
// emergency refund, settle_match payout + fee invariants and failure paths.

import anchor, { AnchorProvider, BN, Program } from "@coral-xyz/anchor";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { drawPack } from "@cupped/rules";

const idl = JSON.parse(
  fs.readFileSync(new URL("../target/idl/cupped.json", import.meta.url), "utf8"),
);
const programId = new PublicKey(idl.address);
// AnchorProvider.env() defaults to "processed" commitment, which makes subsequent
// confirmed balance reads race with freshly landed transactions. Confirm at
// "confirmed" for consistent assertions.
const envProvider = AnchorProvider.env();
const connection = new Connection(envProvider.connection.rpcEndpoint, "confirmed");
const provider = new AnchorProvider(connection, envProvider.wallet, {
  commitment: "confirmed",
  preflightCommitment: "confirmed",
});
anchor.setProvider(provider);
const program: any = new Program(idl, provider);
const admin = (provider.wallet as unknown as { payer: Keypair }).payer;

if (!idl.instructions.some((ix: any) => ix.name === "test_finish_match")) {
  throw new Error(
    "IDL missing test_finish_match; build with `anchor test -- --features test-harness`",
  );
}

const CONFIG_SEED = Buffer.from("config");
const MATCH_SEED = Buffer.from("match");
const VAULT_SEED = Buffer.from("vault");
const HAND_SEED = Buffer.from("hand");
const PERMISSION_SEED = Buffer.from("permission:");

const PERMISSION_PROGRAM_ID = new PublicKey(
  "ACLseoPoyC3cBqoUtkbjZ4aDrkurZW86v19pXz2XQnp1",
);
const MAGIC_PROGRAM_ID = new PublicKey(
  "Magic11111111111111111111111111111111111111",
);
const EPHEMERAL_VAULT_ID = new PublicKey(
  "MagicVau1t999999999999999999999999999999999",
);

const MAX_SEATS = 6;
const SEAT_NONE = 255;
const STATUS = {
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
const PAYOUT = { WTA: 0, SPLIT: 1 } as const;

const CONFIG_SIZE = 109;
const MATCH_SIZE = 593;
const HAND_SIZE = 95;
const VAULT_SIZE = 267;

// Phase 7 (packs + collectibles) constants and PDA helpers.
const PACK_CONFIG_SEED = Buffer.from("pack_config");
const COLLECTION_SEED = Buffer.from("collection");
const MINT_AUTHORITY_SEED = Buffer.from("mint_authority");
const PACK_SEED = Buffer.from("pack");
const PACK_GRANT_SEED = Buffer.from("pack_grant");
const ITEM_MINT_SEED = Buffer.from("item_mint");
const TOKEN_PROGRAM_ID = new PublicKey(
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
);
const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey(
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
);
const DEFAULT_QUEUE = new PublicKey(
  "Cuj97ggrhhidhbu39TijNVqE74xvKJ69gDervRUXAxGh",
);
const PACK_STATUS = { PENDING: 0, DRAWN: 1, CLAIMED: 2 } as const;
const PACK_SOURCE = { MATCH: 0, PURCHASE: 1 } as const;
const PACK_TYPE = { STANDARD: 0, PREMIUM: 1, BOT_BOUNTY: 2 } as const;
const DEFAULT_PACK_PRICES = [5_000_000, 20_000_000, 10_000_000];
const DEFAULT_ODDS: number[][][] = [
  [
    [7000, 2200, 700, 100],
    [7000, 2200, 700, 100],
    [0, 7333, 2333, 334],
  ],
  [
    [5000, 3000, 1500, 500],
    [5000, 3000, 1500, 500],
    [0, 6000, 3000, 1000],
  ],
  [
    [4000, 3600, 1800, 600],
    [4000, 3600, 1800, 600],
    [0, 6000, 3000, 1000],
  ],
];

const [packConfigPda] = PublicKey.findProgramAddressSync(
  [PACK_CONFIG_SEED],
  programId,
);
const [collectionPda] = PublicKey.findProgramAddressSync(
  [COLLECTION_SEED],
  programId,
);
const [mintAuthorityPda] = PublicKey.findProgramAddressSync(
  [MINT_AUTHORITY_SEED],
  programId,
);

function packDrawPdaFor(id: bigint | number): PublicKey {
  return PublicKey.findProgramAddressSync([PACK_SEED, u64Le(id)], programId)[0];
}

function packGrantPdaFor(matchPda: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [PACK_GRANT_SEED, matchPda.toBuffer()],
    programId,
  )[0];
}

function itemMintPdaFor(draw: PublicKey, index: number): PublicKey {
  return PublicKey.findProgramAddressSync(
    [ITEM_MINT_SEED, draw.toBuffer(), Buffer.from([index])],
    programId,
  )[0];
}

function ataFor(owner: PublicKey, mint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [owner.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), mint.toBuffer()],
    ASSOCIATED_TOKEN_PROGRAM_ID,
  )[0];
}

function expectedPackItems(
  rnd: number[],
  packType: number,
  odds: number[][][],
): Array<{ slot: number; rarity: number; seed: number[] }> {
  const out: Array<{ slot: number; rarity: number; seed: number[] }> = [];
  for (let packSlot = 0; packSlot < 3; packSlot++) {
    const h = createHash("sha256")
      .update(Buffer.from(rnd))
      .update(Buffer.from("cupped-item-v2"))
      .update(Buffer.from([packType, packSlot]))
      .digest();
    const roll = h.readUInt32LE(0) % 10000;
    let cumulative = 0;
    let rarity = 0;
    for (let r = 0; r < 4; r++) {
      cumulative += odds[packType]![packSlot]![r]!;
      if (roll < cumulative) {
        rarity = r;
        break;
      }
    }
    out.push({
      slot: h[12]! % 2 === 0 ? 0 : 1,
      rarity,
      seed: Array.from(h.subarray(4, 12)),
    });
  }
  return out;
}

const MIN_STAKE = 1_000_000;
const MAX_STAKE = 1_000_000_000;

const DEFAULT_CONFIG = {
  feeBps: 250,
  turnSeconds: 20,
  minStake: MIN_STAKE,
  maxStake: MAX_STAKE,
  maxPlayersCap: 6,
  startingDice: 5,
  emergencyTimeoutSeconds: 3600,
};

const [configPda] = PublicKey.findProgramAddressSync([CONFIG_SEED], programId);

function u64Le(value: bigint | number): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(value));
  return b;
}

function handCommitment(
  dice: number[],
  round: number | bigint,
  seat: number,
  salt: Buffer,
): Buffer {
  const padded = Buffer.alloc(5);
  dice.forEach((die, i) => {
    padded[i] = die;
  });
  return createHash("sha256")
    .update(padded)
    .update(u64Le(round))
    .update(Buffer.from([seat]))
    .update(salt)
    .digest();
}

function matchPdaFor(id: bigint | number): PublicKey {
  return PublicKey.findProgramAddressSync([MATCH_SEED, u64Le(id)], programId)[0];
}

function vaultPdaFor(matchPda: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [VAULT_SEED, matchPda.toBuffer()],
    programId,
  )[0];
}

function handPdaFor(matchPda: PublicKey, seat: number): PublicKey {
  return PublicKey.findProgramAddressSync(
    [HAND_SEED, matchPda.toBuffer(), Buffer.from([seat])],
    programId,
  )[0];
}

function permissionPdaFor(handPda: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [PERMISSION_SEED, handPda.toBuffer()],
    PERMISSION_PROGRAM_ID,
  )[0];
}

function randomness(seed: number): number[] {
  const out = new Array<number>(32);
  for (let i = 0; i < 32; i++) out[i] = (seed * 31 + i * 17 + 3) % 256;
  return out;
}

const num = (v: any): number =>
  typeof v === "bigint" ? Number(v) : typeof v === "number" ? v : v.toNumber();

async function bal(pk: PublicKey): Promise<bigint> {
  return BigInt(await connection.getBalance(pk, "confirmed"));
}

async function fundAccounts(
  entries: Array<{ pubkey: PublicKey; lamports: number }>,
): Promise<void> {
  const tx = new Transaction();
  for (const e of entries) {
    tx.add(
      SystemProgram.transfer({
        fromPubkey: admin.publicKey,
        toPubkey: e.pubkey,
        lamports: e.lamports,
      }),
    );
  }
  await sendAndConfirmTransaction(connection, tx, [admin], {
    commitment: "confirmed",
  });
}

async function getConfig(): Promise<any> {
  return program.account.config.fetch(configPda);
}

async function updateConfig(
  overrides: Partial<typeof DEFAULT_CONFIG> = {},
  signer: Keypair = admin,
  treasuryPk: PublicKey = treasury.publicKey,
): Promise<string> {
  const cfg = { ...DEFAULT_CONFIG, ...overrides };
  const builder = program.methods
    .updateConfig(
      cfg.feeBps,
      new BN(cfg.turnSeconds),
      new BN(cfg.minStake),
      new BN(cfg.maxStake),
      cfg.maxPlayersCap,
      cfg.startingDice,
      new BN(cfg.emergencyTimeoutSeconds),
      treasuryPk,
    )
    .accounts({ admin: signer.publicKey, config: configPda });
  if (signer !== admin) builder.signers([signer]);
  return builder.rpc();
}

async function createMatch(
  host: Keypair,
  opts: {
    stake?: number;
    maxPlayers?: number;
    payoutMode?: number;
  } = {},
): Promise<{
  id: bigint;
  matchPda: PublicKey;
  vaultPda: PublicKey;
  stake: number;
  maxPlayers: number;
  payoutMode: number;
  sig: string;
}> {
  const stake = opts.stake ?? MIN_STAKE;
  const maxPlayers = opts.maxPlayers ?? 2;
  const payoutMode = opts.payoutMode ?? PAYOUT.WTA;
  const cfg = await getConfig();
  const id = BigInt(cfg.nextMatchId.toString());
  const matchPda = matchPdaFor(id);
  const vaultPda = vaultPdaFor(matchPda);
  const sig = await program.methods
    .createMatch(new BN(stake), maxPlayers, payoutMode)
    .accounts({
      host: host.publicKey,
      config: configPda,
      matchAccount: matchPda,
      vault: vaultPda,
      systemProgram: SystemProgram.programId,
    })
    .signers([host])
    .rpc();
  return { id, matchPda, vaultPda, stake, maxPlayers, payoutMode, sig };
}

async function joinMatch(
  matchPda: PublicKey,
  vaultPda: PublicKey,
  player: Keypair,
): Promise<string> {
  return program.methods
    .joinMatch()
    .accounts({
      player: player.publicKey,
      matchAccount: matchPda,
      vault: vaultPda,
      systemProgram: SystemProgram.programId,
    })
    .signers([player])
    .rpc();
}

function remaining(pubkeys: PublicKey[]) {
  return pubkeys.map((pubkey) => ({
    pubkey,
    isWritable: true,
    isSigner: false,
  }));
}

async function cancelMatch(
  matchPda: PublicKey,
  vaultPda: PublicKey,
  host: Keypair,
  recipients: PublicKey[],
): Promise<string> {
  const builder = program.methods
    .cancelMatch()
    .accounts({
      host: host.publicKey,
      matchAccount: matchPda,
      vault: vaultPda,
    })
    .remainingAccounts(remaining(recipients));
  if (host !== admin) builder.signers([host]);
  return builder.rpc();
}

async function emergencyRefund(
  matchPda: PublicKey,
  vaultPda: PublicKey,
  recipients: PublicKey[],
): Promise<string> {
  return program.methods
    .emergencyRefund()
    .accounts({ matchAccount: matchPda, vault: vaultPda })
    .remainingAccounts(remaining(recipients))
    .rpc();
}

async function settleMatch(
  matchPda: PublicKey,
  vaultPda: PublicKey,
  treasuryPk: PublicKey,
  recipients: PublicKey[],
): Promise<string> {
  return program.methods
    .settleMatch()
    .accounts({
      config: configPda,
      matchAccount: matchPda,
      vault: vaultPda,
      treasury: treasuryPk,
    })
    .remainingAccounts(remaining(recipients))
    .rpc();
}

async function testFinish(
  matchPda: PublicKey,
  winnerSeat: number,
  ranking: number[],
): Promise<string> {
  return program.methods
    .testFinishMatch(winnerSeat, Buffer.from(ranking))
    .accounts({
      admin: admin.publicKey,
      config: configPda,
      matchAccount: matchPda,
    })
    .rpc();
}

async function initHand(
  matchPda: PublicKey,
  seat: number,
  host: Keypair,
): Promise<string> {
  return program.methods
    .initHand(seat)
    .accounts({
      payer: host.publicKey,
      matchAccount: matchPda,
      hand: handPdaFor(matchPda, seat),
      systemProgram: SystemProgram.programId,
    })
    .signers([host])
    .rpc();
}

async function testSetRound(
  matchPda: PublicKey,
  hands: PublicKey[],
  rnd: number[] = randomness(1),
  signer: Keypair = admin,
): Promise<string> {
  const builder = program.methods
    .testSetRound(rnd)
    .accounts({
      admin: signer.publicKey,
      config: configPda,
      matchAccount: matchPda,
    })
    .remainingAccounts(remaining(hands));
  if (signer !== admin) builder.signers([signer]);
  return builder.rpc();
}

async function placeBid(
  matchPda: PublicKey,
  player: Keypair,
  quantity: number,
  face: number,
): Promise<string> {
  return program.methods
    .placeBid(quantity, face)
    .accounts({ player: player.publicKey, matchAccount: matchPda })
    .signers([player])
    .rpc();
}

async function challengeBid(
  matchPda: PublicKey,
  player: Keypair,
  hands: PublicKey[],
): Promise<string> {
  return program.methods
    .challenge()
    .accounts({ player: player.publicKey, matchAccount: matchPda })
    .remainingAccounts(remaining(hands))
    .signers([player])
    .rpc();
}

async function claimTimeout(
  matchPda: PublicKey,
  caller: Keypair = admin,
): Promise<string> {
  const builder = program.methods
    .claimTimeout()
    .accounts({ caller: caller.publicKey, matchAccount: matchPda });
  if (caller !== admin) builder.signers([caller]);
  return builder.rpc();
}

async function leaveMatch(matchPda: PublicKey, player: Keypair): Promise<string> {
  return program.methods
    .leaveMatch()
    .accounts({ player: player.publicKey, matchAccount: matchPda })
    .signers([player])
    .rpc();
}

async function scrubHand(
  matchPda: PublicKey,
  seat: number,
  payer: Keypair = admin,
): Promise<string> {
  const hand = handPdaFor(matchPda, seat);
  const builder = program.methods.scrubHand(seat).accounts({
    payer: payer.publicKey,
    matchAccount: matchPda,
    hand,
    permission: permissionPdaFor(hand),
    permissionProgram: PERMISSION_PROGRAM_ID,
    ephemeralVault: EPHEMERAL_VAULT_ID,
    magicProgram: MAGIC_PROGRAM_ID,
  });
  if (payer !== admin) builder.signers([payer]);
  return builder.rpc();
}

async function initPlayableMatch(
  host: Keypair,
  guests: Keypair[],
  opts: { stake?: number; startingDice?: number; turnSeconds?: number } = {},
): Promise<{
  id: bigint;
  matchPda: PublicKey;
  vaultPda: PublicKey;
  players: Keypair[];
  hands: PublicKey[];
}> {
  if (opts.startingDice !== undefined || opts.turnSeconds !== undefined) {
    await updateConfig({
      ...(opts.startingDice !== undefined ? { startingDice: opts.startingDice } : {}),
      ...(opts.turnSeconds !== undefined ? { turnSeconds: opts.turnSeconds } : {}),
    });
  }
  const players = [host, ...guests];
  const m = await createMatch(host, {
    stake: opts.stake ?? MIN_STAKE,
    maxPlayers: players.length,
  });
  for (const guest of guests) await joinMatch(m.matchPda, m.vaultPda, guest);
  for (let seat = 0; seat < players.length; seat++) {
    await initHand(m.matchPda, seat, host);
  }
  await updateConfig();
  return {
    id: m.id,
    matchPda: m.matchPda,
    vaultPda: m.vaultPda,
    players,
    hands: players.map((_, seat) => handPdaFor(m.matchPda, seat)),
  };
}

async function fetchHand(matchPda: PublicKey, seat: number): Promise<any> {
  return program.account.hand.fetch(handPdaFor(matchPda, seat));
}

function decodedEvents(logs: string[]): any[] {
  const out: any[] = [];
  for (const line of logs) {
    const marker = "Program data: ";
    const i = line.indexOf(marker);
    if (i < 0) continue;
    try {
      const decoded = program.coder.events.decode(line.slice(i + marker.length).trim());
      if (decoded) out.push(decoded);
    } catch {
      // ignore non-event program data
    }
  }
  return out;
}

function anchorErrorCode(e: any): string | undefined {
  return e?.error?.errorCode?.code ?? e?.errorCode?.code;
}

async function expectErr(
  label: string,
  fn: () => Promise<unknown>,
  expected: string | string[],
): Promise<void> {
  const expectedCodes = Array.isArray(expected) ? expected : [expected];
  try {
    const result = await fn();
    assert.fail(
      `${label}: expected ${expectedCodes.join("/")} but call succeeded (${String(result)})`,
    );
  } catch (e: any) {
    if (e?.code === "ERR_ASSERTION") throw e;
    const got = anchorErrorCode(e);
    if (got && expectedCodes.includes(got)) return;
    const msg = `${e?.message ?? ""}\n${(e?.logs ?? []).join("\n")}`;
    if (!got) {
      for (const code of expectedCodes) {
        if (msg.includes(code)) return;
      }
    }
    throw new Error(
      `${label}: expected ${expectedCodes.join("/")}, got code=${got ?? "none"}: ${msg}`,
    );
  }
}

async function expectUnchanged(
  label: string,
  balancesBefore: Array<[PublicKey, bigint]>,
): Promise<void> {
  for (const [pk, before] of balancesBefore) {
    assert.equal(
      await bal(pk),
      before,
      `${label}: balance changed for ${pk.toBase58()}`,
    );
  }
}

async function snapshotBalances(pks: PublicKey[]): Promise<Array<[PublicKey, bigint]>> {
  const out: Array<[PublicKey, bigint]> = [];
  for (const pk of pks) out.push([pk, await bal(pk)]);
  return out;
}

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

const treasury = Keypair.generate();
const wrongTreasury = Keypair.generate();
const players = Array.from({ length: 8 }, () => Keypair.generate());
let vaultRent = 0n;
let matchRent = 0;

let passed = 0;
const failures: Array<{ name: string; error: unknown }> = [];

async function test(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`ok - ${name}`);
  } catch (e) {
    failures.push({ name, error: e });
    console.error(`not ok - ${name}`);
    console.error(e instanceof Error ? (e.stack ?? e.message) : e);
  }
}

function baseConfigArgs() {
  return [
    DEFAULT_CONFIG.feeBps,
    new BN(DEFAULT_CONFIG.turnSeconds),
    new BN(DEFAULT_CONFIG.minStake),
    new BN(DEFAULT_CONFIG.maxStake),
    DEFAULT_CONFIG.maxPlayersCap,
    DEFAULT_CONFIG.startingDice,
    new BN(DEFAULT_CONFIG.emergencyTimeoutSeconds),
    treasury.publicKey,
  ] as const;
}

function approximateExpected(amount: bigint, bps: number): bigint {
  return (amount * BigInt(bps)) / 10_000n;
}

// ---------------------------------------------------------------------------
// Main test sequence
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  // Local validator funding. Anchor funds the provider wallet, but top up if needed.
  const adminBefore = await bal(admin.publicKey);
  if (adminBefore < 50n * BigInt(LAMPORTS_PER_SOL)) {
    const sig = await connection.requestAirdrop(admin.publicKey, 10 * LAMPORTS_PER_SOL);
    await connection.confirmTransaction(sig, "confirmed");
  }
  vaultRent = BigInt(await connection.getMinimumBalanceForRentExemption(8 + VAULT_SIZE));
  matchRent = await connection.getMinimumBalanceForRentExemption(8 + MATCH_SIZE);
  await fundAccounts([
    { pubkey: treasury.publicKey, lamports: 100_000_000 },
    ...players.map((p) => ({ pubkey: p.publicKey, lamports: 2_000_000_000 })),
  ]);

  // -------------------------------------------------------------------------
  // Config
  // -------------------------------------------------------------------------

  await test("initialize_config rejects invalid values and does not create the account", async () => {
    const cases: Array<[string, any[], string]> = [
      ["fee_bps > 10000", [10_001, 20, 1_000_000, 1_000_000_000, 6, 5, 3600], "InvalidFeeBps"],
      ["turn_seconds == 0", [250, 0, 1_000_000, 1_000_000_000, 6, 5, 3600], "InvalidConfig"],
      ["turn_seconds > 3600", [250, 3601, 1_000_000, 1_000_000_000, 6, 5, 3600], "InvalidConfig"],
      ["min_stake == 0", [250, 20, 0, 1_000_000_000, 6, 5, 3600], "InvalidStake"],
      ["max_stake < min_stake", [250, 20, 10_000, 1_000, 6, 5, 3600], "InvalidStake"],
      ["max_players_cap == 1", [250, 20, 1_000_000, 1_000_000_000, 1, 5, 3600], "InvalidPlayerCount"],
      ["max_players_cap == 7", [250, 20, 1_000_000, 1_000_000_000, 7, 5, 3600], "InvalidPlayerCount"],
      ["starting_dice == 0", [250, 20, 1_000_000, 1_000_000_000, 6, 0, 3600], "InvalidConfig"],
      ["starting_dice == 6", [250, 20, 1_000_000, 1_000_000_000, 6, 6, 3600], "InvalidConfig"],
      ["emergency_timeout < 0", [250, 20, 1_000_000, 1_000_000_000, 6, 5, -1], "InvalidConfig"],
    ];
    for (const [name, rawArgs, code] of cases) {
      await expectErr(
        `initialize_config ${name}`,
        () =>
          program.methods
            .initializeConfig(
              rawArgs[0],
              new BN(rawArgs[1]),
              new BN(rawArgs[2]),
              new BN(rawArgs[3]),
              rawArgs[4],
              rawArgs[5],
              new BN(rawArgs[6]),
              treasury.publicKey,
            )
            .accounts({
              admin: admin.publicKey,
              config: configPda,
              systemProgram: SystemProgram.programId,
            })
            .rpc(),
        code,
      );
    }
    await expectErr(
      "initialize_config zero treasury",
      () =>
        program.methods
          .initializeConfig(
            250,
            new BN(20),
            new BN(1_000_000),
            new BN(1_000_000_000),
            6,
            5,
            new BN(3600),
            PublicKey.default,
          )
          .accounts({
            admin: admin.publicKey,
            config: configPda,
            systemProgram: SystemProgram.programId,
          })
          .rpc(),
      "InvalidTreasury",
    );
    assert.equal(await connection.getAccountInfo(configPda), null);
  });

  await test("initialize_config stores defaults, admin, bump and zero next_match_id", async () => {
    await program.methods
      .initializeConfig(...baseConfigArgs())
      .accounts({
        admin: admin.publicKey,
        config: configPda,
        systemProgram: SystemProgram.programId,
      })
      .rpc();
    const cfg = await getConfig();
    assert.equal(cfg.admin.toBase58(), admin.publicKey.toBase58());
    assert.equal(cfg.treasury.toBase58(), treasury.publicKey.toBase58());
    assert.equal(cfg.feeBps, DEFAULT_CONFIG.feeBps);
    assert.equal(num(cfg.turnSeconds), DEFAULT_CONFIG.turnSeconds);
    assert.equal(num(cfg.minStake), DEFAULT_CONFIG.minStake);
    assert.equal(num(cfg.maxStake), DEFAULT_CONFIG.maxStake);
    assert.equal(cfg.maxPlayersCap, DEFAULT_CONFIG.maxPlayersCap);
    assert.equal(cfg.startingDice, DEFAULT_CONFIG.startingDice);
    assert.equal(num(cfg.emergencyTimeoutSeconds), DEFAULT_CONFIG.emergencyTimeoutSeconds);
    assert.equal(num(cfg.nextMatchId), 0);
    const info = await connection.getAccountInfo(configPda);
    assert.equal(info?.data.length, 8 + CONFIG_SIZE);
  });

  await test("update_config rejects non-admin and invalid values", async () => {
    const nonAdmin = players[7];
    await expectErr(
      "non-admin update_config",
      () => updateConfig({ feeBps: 300 }, nonAdmin, treasury.publicKey),
      "ConstraintHasOne",
    );
    for (const [overrides, code] of [
      [{ feeBps: 10_001 }, "InvalidFeeBps"],
      [{ feeBps: 500, turnSeconds: 0 }, "InvalidConfig"],
      [{ minStake: 0 }, "InvalidStake"],
      [{ minStake: MAX_STAKE + 1 }, "InvalidStake"],
      [{ maxPlayersCap: 7 }, "InvalidPlayerCount"],
      [{ startingDice: 6 }, "InvalidConfig"],
      [{ emergencyTimeoutSeconds: -1 }, "InvalidConfig"],
    ] as Array<[Partial<typeof DEFAULT_CONFIG>, string]>) {
      await expectErr(
        `admin update_config invalid ${JSON.stringify(overrides)}`,
        () => updateConfig(overrides),
        code,
      );
    }
    await expectErr(
      "admin update_config zero treasury",
      () => updateConfig({}, admin, PublicKey.default),
      "InvalidTreasury",
    );
    const cfg = await getConfig();
    assert.equal(cfg.feeBps, DEFAULT_CONFIG.feeBps);
  });

  await test("update_config changes defaults and new matches snapshot them", async () => {
    const custom = {
      feeBps: 400,
      turnSeconds: 30,
      startingDice: 4,
      minStake: MIN_STAKE,
      maxStake: MAX_STAKE,
      maxPlayersCap: 6,
      emergencyTimeoutSeconds: 3600,
    };
    await updateConfig(custom);
    let cfg = await getConfig();
    assert.equal(cfg.feeBps, 400);
    assert.equal(num(cfg.turnSeconds), 30);
    assert.equal(cfg.startingDice, 4);

    const host = players[0];
    const m = await createMatch(host, { stake: MIN_STAKE, maxPlayers: 2 });

    // Restore defaults; the created match must keep its snapshot.
    await updateConfig();
    cfg = await getConfig();
    assert.equal(cfg.feeBps, 250);
    assert.equal(num(cfg.turnSeconds), 20);
    assert.equal(cfg.startingDice, 5);

    const match = await program.account.match.fetch(m.matchPda);
    assert.equal(match.feeBps, 400);
    assert.equal(num(match.turnSeconds), 30);
    assert.equal(match.startingDice, 4);
    assert.equal(num(match.createdAt) + 3600, num(match.emergencyDeadline));
  });

  // -------------------------------------------------------------------------
  // Create match
  // -------------------------------------------------------------------------

  await test("create_match rejects invalid stake, player count and payout mode", async () => {
    const host = players[0];
    const cfg = await getConfig();
    const nextId = BigInt(cfg.nextMatchId.toString());
    const idsBefore = nextId;

    const invalidCases: Array<[string, number, number, number, string]> = [
      ["stake below min", MIN_STAKE - 1, 2, PAYOUT.WTA, "InvalidStake"],
      ["stake above max", MAX_STAKE + 1, 2, PAYOUT.WTA, "InvalidStake"],
      ["max_players 1", MIN_STAKE, 1, PAYOUT.WTA, "InvalidPlayerCount"],
      ["max_players 7", MIN_STAKE, 7, PAYOUT.WTA, "InvalidPlayerCount"],
      ["unknown payout mode", MIN_STAKE, 2, 9, "InvalidPayoutMode"],
      ["split mode under 4 players", MIN_STAKE, 3, PAYOUT.SPLIT, "InvalidPayoutMode"],
    ];
    for (const [name, stake, maxPlayers, payoutMode, code] of invalidCases) {
      const matchPda = matchPdaFor(nextId);
      const vaultPda = vaultPdaFor(matchPda);
      await expectErr(
        `create_match ${name}`,
        () =>
          program.methods
            .createMatch(new BN(stake), maxPlayers, payoutMode)
            .accounts({
              host: host.publicKey,
              config: configPda,
              matchAccount: matchPda,
              vault: vaultPda,
              systemProgram: SystemProgram.programId,
            })
            .signers([host])
            .rpc(),
        code,
      );
      assert.equal(await connection.getAccountInfo(matchPda), null);
      assert.equal(await connection.getAccountInfo(vaultPda), null);
    }
    let cfgAfter = await getConfig();
    assert.equal(BigInt(cfgAfter.nextMatchId.toString()), idsBefore);

    // max_players above the configured cap is rejected even when <= MAX_SEATS.
    await updateConfig({ maxPlayersCap: 4 });
    const cappedMatchPda = matchPdaFor(nextId);
    const cappedVaultPda = vaultPdaFor(cappedMatchPda);
    await expectErr(
      "create_match max_players above config cap",
      () =>
        program.methods
          .createMatch(new BN(MIN_STAKE), 5, PAYOUT.WTA)
          .accounts({
            host: host.publicKey,
            config: configPda,
            matchAccount: cappedMatchPda,
            vault: cappedVaultPda,
            systemProgram: SystemProgram.programId,
          })
          .signers([host])
          .rpc(),
      "InvalidPlayerCount",
    );
    await updateConfig();
    cfgAfter = await getConfig();
    assert.equal(BigInt(cfgAfter.nextMatchId.toString()), idsBefore);
  });

  await test("create_match initializes Match/Vault, seats host at seat 0 and escrows stake", async () => {
    const host = players[0];
    const stake = 10_000_000;
    const cfgBefore = await getConfig();
    const m = await createMatch(host, { stake, maxPlayers: 2 });
    const match = await program.account.match.fetch(m.matchPda);
    const vault = await program.account.vault.fetch(m.vaultPda);

    assert.equal(num(match.matchId), num(m.id));
    assert.equal(match.host.toBase58(), host.publicKey.toBase58());
    assert.equal(num(match.stake), stake);
    assert.equal(match.maxPlayers, 2);
    assert.equal(match.playerCount, 1);
    assert.equal(match.payoutMode, PAYOUT.WTA);
    assert.equal(match.feeBps, DEFAULT_CONFIG.feeBps);
    assert.equal(num(match.turnSeconds), DEFAULT_CONFIG.turnSeconds);
    assert.equal(match.startingDice, DEFAULT_CONFIG.startingDice);
    assert.equal(match.status, STATUS.OPEN);
    assert.equal(match.players.length, MAX_SEATS);
    assert.equal(match.players[0].toBase58(), host.publicKey.toBase58());
    for (let i = 1; i < MAX_SEATS; i++) {
      assert.equal(match.players[i].toBase58(), PublicKey.default.toBase58());
    }
    assert.deepEqual(
      Array.from(match.active as boolean[]),
      [true, false, false, false, false, false],
    );
    for (const arr of [
      match.diceCount,
      match.timeoutStreaks,
      match.eliminationOrder,
      match.finalRanking,
    ]) {
      assert.deepEqual(Array.from(arr as number[]), [0, 0, 0, 0, 0, 0]);
    }
    assert.equal(match.eliminationLen, 0);
    assert.equal(match.rankingLen, 0);
    assert.equal(match.winnerSeat, SEAT_NONE);
    assert.equal(num(match.round), 0);
    assert.equal(match.starterSeat, 0);
    assert.equal(match.turnSeat, 0);
    assert.equal(num(match.turnDeadline), 0);
    assert.equal(match.standingBidQty, 0);
    assert.equal(match.standingBidFace, 0);
    assert.equal(match.bidSeat, SEAT_NONE);
    assert.equal(num(match.bidsInRound), 0);
    assert.equal(match.vrfPending, false);
    assert.equal(match.commitments.length, MAX_SEATS);
    for (const c of match.commitments) {
      assert.equal(c.length, 32);
      assert.ok(c.every((b: number) => b === 0));
    }
    assert.equal(num(match.lastRevealRound), 0);
    assert.equal(match.lastBidQty, 0);
    assert.equal(match.lastBidFace, 0);
    assert.equal(match.lastActualCount, 0);
    assert.equal(match.lastBidderWins, false);
    assert.equal(match.lastLoserSeat, SEAT_NONE);
    assert.equal(match.revealedDice.length, MAX_SEATS);
    for (const row of match.revealedDice) {
      assert.deepEqual(Array.from(row as number[]), [0, 0, 0, 0, 0]);
    }
    assert.deepEqual(
      Array.from(match.revealedCounts as number[]),
      [0, 0, 0, 0, 0, 0],
    );
    assert.equal(num(match.rollRequestedAt), 0);
    assert.equal(num(match.vrfNonce), 0);
    assert.equal(
      match.bump,
      PublicKey.findProgramAddressSync([MATCH_SEED, u64Le(m.id)], programId)[1],
    );
    assert.ok(num(match.createdAt) > 0);
    assert.equal(
      num(match.emergencyDeadline),
      num(match.createdAt) + DEFAULT_CONFIG.emergencyTimeoutSeconds,
    );

    assert.equal(vault.matchKey.toBase58(), m.matchPda.toBase58());
    assert.equal(num(vault.matchId), num(m.id));
    assert.equal(num(vault.stake), stake);
    assert.equal(num(vault.emergencyDeadline), num(match.emergencyDeadline));
    assert.equal(num(vault.totalDeposited), stake);
    assert.equal(num(vault.totalPaidOut), 0);
    assert.equal(vault.playerCount, 1);
    assert.equal(vault.players.length, MAX_SEATS);
    assert.equal(vault.players[0].toBase58(), host.publicKey.toBase58());
    for (let i = 1; i < MAX_SEATS; i++) {
      assert.equal(vault.players[i].toBase58(), PublicKey.default.toBase58());
    }
    assert.equal(vault.settled, false);
    assert.equal(vault.bump, match.vaultBump);

    const matchInfo = await connection.getAccountInfo(m.matchPda);
    const vaultInfo = await connection.getAccountInfo(m.vaultPda);
    assert.equal(matchInfo?.data.length, 8 + MATCH_SIZE);
    assert.equal(vaultInfo?.data.length, 8 + VAULT_SIZE);
    assert.equal(matchInfo?.lamports, matchRent);
    assert.equal(BigInt(vaultInfo!.lamports), vaultRent + BigInt(stake));

    const cfgAfter = await getConfig();
    assert.equal(
      BigInt(cfgAfter.nextMatchId.toString()),
      BigInt(cfgBefore.nextMatchId.toString()) + 1n,
    );
  });

  await test("create_match accepts 6 seats and split payout mode with 4+ seats", async () => {
    const host = players[0];
    const six = await createMatch(host, { stake: MIN_STAKE, maxPlayers: 6 });
    const m6 = await program.account.match.fetch(six.matchPda);
    assert.equal(m6.maxPlayers, MAX_SEATS);
    const split = await createMatch(host, {
      stake: MIN_STAKE,
      maxPlayers: 4,
      payoutMode: PAYOUT.SPLIT,
    });
    const ms = await program.account.match.fetch(split.matchPda);
    assert.equal(ms.maxPlayers, 4);
    assert.equal(ms.payoutMode, PAYOUT.SPLIT);
  });

  // -------------------------------------------------------------------------
  // Join match
  // -------------------------------------------------------------------------

  await test("join_match transfers stake, fills seats, and transitions Open -> Funded", async () => {
    const host = players[0];
    const stake = 5_000_000;
    const m = await createMatch(host, { stake, maxPlayers: 3 });
    const before = await snapshotBalances([players[1].publicKey, players[2].publicKey]);
    const vaultBefore = await bal(m.vaultPda);

    await joinMatch(m.matchPda, m.vaultPda, players[1]);
    let match = await program.account.match.fetch(m.matchPda);
    let vault = await program.account.vault.fetch(m.vaultPda);
    assert.equal(match.status, STATUS.OPEN);
    assert.equal(match.playerCount, 2);
    assert.equal(match.players[1].toBase58(), players[1].publicKey.toBase58());
    assert.equal(match.active[1], true);
    assert.equal(vault.playerCount, 2);
    assert.equal(vault.players[1].toBase58(), players[1].publicKey.toBase58());
    assert.equal(num(vault.totalDeposited), 2 * stake);
    assert.equal(await bal(m.vaultPda), vaultBefore + BigInt(stake));
    assert.equal(await bal(players[1].publicKey), before[0][1] - BigInt(stake));

    // Duplicate join while still Open is rejected by AlreadyJoined.
    await expectErr(
      "duplicate join",
      () => joinMatch(m.matchPda, m.vaultPda, players[1]),
      "AlreadyJoined",
    );
    await expectErr(
      "host re-join",
      () => joinMatch(m.matchPda, m.vaultPda, host),
      "AlreadyJoined",
    );

    // Wrong vault PDA is rejected.
    const other = await createMatch(host, { stake, maxPlayers: 2 });
    await expectErr(
      "join with wrong vault",
      () => joinMatch(m.matchPda, other.vaultPda, players[1]),
      "InvalidVaultAccount",
    );
    assert.equal(
      await bal(players[1].publicKey),
      before[0][1] - BigInt(stake),
      "failed joins must not debit player",
    );

    // Fill last seat -> Funded.
    await joinMatch(m.matchPda, m.vaultPda, players[2]);
    match = await program.account.match.fetch(m.matchPda);
    vault = await program.account.vault.fetch(m.vaultPda);
    assert.equal(match.status, STATUS.FUNDED);
    assert.equal(match.playerCount, 3);
    assert.equal(match.players[2].toBase58(), players[2].publicKey.toBase58());
    assert.equal(vault.playerCount, 3);
    assert.equal(num(vault.totalDeposited), 3 * stake);
    assert.equal(await bal(players[2].publicKey), before[1][1] - BigInt(stake));
    assert.equal(await bal(m.vaultPda), vaultBefore + BigInt(2 * stake));

    // Further joins fail once funded/full.
    await expectErr(
      "join funded match",
      () => joinMatch(m.matchPda, m.vaultPda, players[3]),
      "MatchNotOpen",
    );
  });

  await test("join_match fills all 6 seats in order", async () => {
    const host = players[0];
    const stake = 2_000_000;
    const m = await createMatch(host, { stake, maxPlayers: 6 });
    for (let seat = 1; seat < 6; seat++) {
      await joinMatch(m.matchPda, m.vaultPda, players[seat]);
    }
    const match = await program.account.match.fetch(m.matchPda);
    const vault = await program.account.vault.fetch(m.vaultPda);
    assert.equal(match.status, STATUS.FUNDED);
    assert.equal(match.playerCount, 6);
    assert.deepEqual(
      Array.from(match.active as boolean[]),
      [true, true, true, true, true, true],
    );
    for (let seat = 0; seat < 6; seat++) {
      assert.equal(match.players[seat].toBase58(), players[seat].publicKey.toBase58());
      assert.equal(vault.players[seat].toBase58(), players[seat].publicKey.toBase58());
    }
    assert.equal(num(vault.totalDeposited), 6 * stake);
    assert.equal(vault.playerCount, 6);
    assert.equal(await bal(m.vaultPda), vaultRent + BigInt(6 * stake));
  });

  // -------------------------------------------------------------------------
  // Cancel match
  // -------------------------------------------------------------------------

  await test("cancel_match is host-only, Open-only, validates recipients and refunds everyone once", async () => {
    const host = players[0];
    const stake = 7_000_000;
    const m = await createMatch(host, { stake, maxPlayers: 3 });
    await joinMatch(m.matchPda, m.vaultPda, players[1]);

    await expectErr(
      "non-host cancel",
      () => cancelMatch(m.matchPda, m.vaultPda, players[1], [host.publicKey]),
      "Unauthorized",
    );
    await expectErr(
      "cancel missing recipient",
      () => cancelMatch(m.matchPda, m.vaultPda, host, []),
      "RecipientMismatch",
    );
    await expectErr(
      "cancel wrong recipient",
      () => cancelMatch(m.matchPda, m.vaultPda, host, [players[2].publicKey]),
      "RecipientMismatch",
    );
    let match = await program.account.match.fetch(m.matchPda);
    let vault = await program.account.vault.fetch(m.vaultPda);
    assert.equal(match.status, STATUS.OPEN);
    assert.equal(vault.settled, false);

    const before = await snapshotBalances([
      host.publicKey,
      players[1].publicKey,
      players[2].publicKey,
    ]);
    await cancelMatch(m.matchPda, m.vaultPda, host, [players[1].publicKey]);
    match = await program.account.match.fetch(m.matchPda);
    vault = await program.account.vault.fetch(m.vaultPda);
    const after = await snapshotBalances([
      host.publicKey,
      players[1].publicKey,
      players[2].publicKey,
    ]);
    assert.equal(after[0][1], before[0][1] + BigInt(stake), "host refund");
    assert.equal(after[1][1], before[1][1] + BigInt(stake), "player1 refund");
    assert.equal(after[2][1], before[2][1], "outsider unchanged");
    assert.equal(match.status, STATUS.CANCELLED);
    assert.equal(vault.settled, true);
    assert.equal(num(vault.totalPaidOut), 2 * stake);
    assert.equal(await bal(m.vaultPda), vaultRent);

    await expectErr(
      "second cancel",
      () => cancelMatch(m.matchPda, m.vaultPda, host, [players[1].publicKey]),
      "MatchNotOpen",
    );
    await expectErr(
      "join cancelled match",
      () => joinMatch(m.matchPda, m.vaultPda, players[2]),
      "VaultAlreadySettled",
    );
  });

  await test("cancel_match refunds multi-player open match in seat order and rejects funded matches", async () => {
    const host = players[0];
    const stake = 3_000_000;
    const m = await createMatch(host, { stake, maxPlayers: 4 });
    await joinMatch(m.matchPda, m.vaultPda, players[1]);
    await joinMatch(m.matchPda, m.vaultPda, players[2]);
    await expectErr(
      "cancel wrong order",
      () => cancelMatch(m.matchPda, m.vaultPda, host, [players[2].publicKey, players[1].publicKey]),
      "RecipientMismatch",
    );
    await expectErr(
      "cancel wrong count",
      () => cancelMatch(m.matchPda, m.vaultPda, host, [players[1].publicKey]),
      "RecipientMismatch",
    );
    const before = await snapshotBalances([host.publicKey, players[1].publicKey, players[2].publicKey]);
    await cancelMatch(m.matchPda, m.vaultPda, host, [
      players[1].publicKey,
      players[2].publicKey,
    ]);
    const after = await snapshotBalances([host.publicKey, players[1].publicKey, players[2].publicKey]);
    for (let i = 0; i < 3; i++) {
      assert.equal(after[i][1], before[i][1] + BigInt(stake));
    }
    const vault = await program.account.vault.fetch(m.vaultPda);
    assert.equal(num(vault.totalPaidOut), 3 * stake);
    assert.equal(await bal(m.vaultPda), vaultRent);

    // Host-only open match can cancel with no remaining accounts.
    const solo = await createMatch(host, { stake, maxPlayers: 2 });
    const hBefore = await bal(host.publicKey);
    await cancelMatch(solo.matchPda, solo.vaultPda, host, []);
    const hAfter = await bal(host.publicKey);
    assert.equal(hAfter, hBefore + BigInt(stake));

    // Funded match cannot be cancelled.
    const full = await createMatch(host, { stake, maxPlayers: 2 });
    await joinMatch(full.matchPda, full.vaultPda, players[1]);
    await expectErr(
      "cancel funded match",
      () => cancelMatch(full.matchPda, full.vaultPda, host, [players[1].publicKey]),
      "MatchNotOpen",
    );
  });

  // -------------------------------------------------------------------------
  // Emergency refund
  // -------------------------------------------------------------------------

  await test("emergency_refund rejects early calls and leaves vault untouched", async () => {
    const host = players[0];
    const stake = 4_000_000;
    const m = await createMatch(host, { stake, maxPlayers: 2 });
    await joinMatch(m.matchPda, m.vaultPda, players[1]);
    const before = await snapshotBalances([host.publicKey, players[1].publicKey]);
    await expectErr(
      "emergency refund before deadline",
      () => emergencyRefund(m.matchPda, m.vaultPda, [host.publicKey, players[1].publicKey]),
      "EmergencyNotAvailable",
    );
    const vault = await program.account.vault.fetch(m.vaultPda);
    assert.equal(vault.settled, false);
    assert.equal(num(vault.totalPaidOut), 0);
    await expectUnchanged("early emergency refund", before);
  });

  await test("emergency_refund refunds from vault state after deadline, idempotently", async () => {
    await updateConfig({ emergencyTimeoutSeconds: 0 });
    const host = players[0];
    const stake = 4_000_000;
    const m = await createMatch(host, { stake, maxPlayers: 3 });
    await joinMatch(m.matchPda, m.vaultPda, players[1]);
    let vault = await program.account.vault.fetch(m.vaultPda);
    assert.equal(num(vault.emergencyDeadline), num((await program.account.match.fetch(m.matchPda)).createdAt));

    const before = await snapshotBalances([host.publicKey, players[1].publicKey, players[2].publicKey]);
    await expectErr(
      "emergency refund missing recipient",
      () => emergencyRefund(m.matchPda, m.vaultPda, [host.publicKey]),
      "RecipientMismatch",
    );
    await expectErr(
      "emergency refund wrong order",
      () => emergencyRefund(m.matchPda, m.vaultPda, [players[1].publicKey, host.publicKey]),
      "RecipientMismatch",
    );
    await expectErr(
      "emergency refund wrong account",
      () => emergencyRefund(m.matchPda, m.vaultPda, [host.publicKey, players[2].publicKey]),
      "RecipientMismatch",
    );
    await expectUnchanged("failed emergency refunds", before);
    vault = await program.account.vault.fetch(m.vaultPda);
    assert.equal(vault.settled, false);

    await emergencyRefund(m.matchPda, m.vaultPda, [host.publicKey, players[1].publicKey]);
    const after = await snapshotBalances([host.publicKey, players[1].publicKey, players[2].publicKey]);
    assert.equal(after[0][1], before[0][1] + BigInt(stake));
    assert.equal(after[1][1], before[1][1] + BigInt(stake));
    assert.equal(after[2][1], before[2][1]);
    vault = await program.account.vault.fetch(m.vaultPda);
    const match = await program.account.match.fetch(m.matchPda);
    assert.equal(vault.settled, true);
    assert.equal(num(vault.totalPaidOut), 2 * stake);
    assert.equal(await bal(m.vaultPda), vaultRent);
    assert.equal(match.status, STATUS.CANCELLED);

    await expectErr(
      "second emergency refund",
      () => emergencyRefund(m.matchPda, m.vaultPda, [host.publicKey, players[1].publicKey]),
      "VaultAlreadySettled",
    );
    await expectErr(
      "cancel after emergency refund",
      () => cancelMatch(m.matchPda, m.vaultPda, host, [players[1].publicKey]),
      "MatchNotOpen",
    );
  });

  await test("emergency_refund works for a Finished-but-unsettled match and funded match", async () => {
    await updateConfig({ emergencyTimeoutSeconds: 0 });
    const host = players[0];
    const stake = 4_000_000;

    // Even if base Match status is Finished (e.g. committed but settlement action failed),
    // the vault deadline path refunds stakes and marks the base match Cancelled.
    const finished = await createMatch(host, { stake, maxPlayers: 2 });
    await joinMatch(finished.matchPda, finished.vaultPda, players[1]);
    await testFinish(finished.matchPda, 1, [1, 0]);
    const beforeF = await snapshotBalances([host.publicKey, players[1].publicKey]);
    await emergencyRefund(finished.matchPda, finished.vaultPda, [host.publicKey, players[1].publicKey]);
    const afterF = await snapshotBalances([host.publicKey, players[1].publicKey]);
    assert.equal(afterF[0][1], beforeF[0][1] + BigInt(stake));
    assert.equal(afterF[1][1], beforeF[1][1] + BigInt(stake));
    const mFinished = await program.account.match.fetch(finished.matchPda);
    const vFinished = await program.account.vault.fetch(finished.vaultPda);
    assert.equal(vFinished.settled, true);
    assert.equal(mFinished.status, STATUS.CANCELLED);

    // Funded (full, not yet started/delegated) matches are refundable too.
    const funded = await createMatch(host, { stake, maxPlayers: 2 });
    await joinMatch(funded.matchPda, funded.vaultPda, players[1]);
    assert.equal((await program.account.match.fetch(funded.matchPda)).status, STATUS.FUNDED);
    const beforeU = await snapshotBalances([host.publicKey, players[1].publicKey]);
    await emergencyRefund(funded.matchPda, funded.vaultPda, [host.publicKey, players[1].publicKey]);
    const afterU = await snapshotBalances([host.publicKey, players[1].publicKey]);
    assert.equal(afterU[0][1], beforeU[0][1] + BigInt(stake));
    assert.equal(afterU[1][1], beforeU[1][1] + BigInt(stake));
    assert.equal((await program.account.vault.fetch(funded.vaultPda)).settled, true);
  });

  // Restore normal deadline before settlement tests.
  await updateConfig();

  // -------------------------------------------------------------------------
  // Settlement: payout / fee invariants and failure cases
  // -------------------------------------------------------------------------

  await test("settle_match rejects non-finished match and wrong treasury/vault/recipients without state change", async () => {
    const host = players[0];
    const stake = 10_000_000;
    const m = await createMatch(host, { stake, maxPlayers: 2 });
    await joinMatch(m.matchPda, m.vaultPda, players[1]);

    // Not finished yet (Funded).
    await expectErr(
      "settle non-finished",
      () => settleMatch(m.matchPda, m.vaultPda, treasury.publicKey, [players[1].publicKey]),
      "MatchNotFinished",
    );

    await testFinish(m.matchPda, 1, [1, 0]);
    let match = await program.account.match.fetch(m.matchPda);
    assert.equal(match.status, STATUS.FINISHED);
    assert.equal(match.winnerSeat, 1);
    assert.equal(match.rankingLen, 2);
    assert.deepEqual(Array.from(match.finalRanking as number[]), [1, 0, 0, 0, 0, 0]);

    // Wrong vault account (from another match).
    const other = await createMatch(players[2], { stake: MIN_STAKE, maxPlayers: 2 });

    const watched = [treasury.publicKey, players[0].publicKey, players[1].publicKey];
    const before = await snapshotBalances(watched);

    await expectErr(
      "settle wrong treasury",
      () => settleMatch(m.matchPda, m.vaultPda, wrongTreasury.publicKey, [players[1].publicKey]),
      "InvalidTreasury",
    );
    await expectErr(
      "settle missing recipient",
      () => settleMatch(m.matchPda, m.vaultPda, treasury.publicKey, []),
      "RecipientMismatch",
    );
    await expectErr(
      "settle wrong recipient (host instead of winner)",
      () => settleMatch(m.matchPda, m.vaultPda, treasury.publicKey, [host.publicKey]),
      "RecipientMismatch",
    );
    await expectErr(
      "settle extra recipient",
      () => settleMatch(m.matchPda, m.vaultPda, treasury.publicKey, [
        players[1].publicKey,
        host.publicKey,
      ]),
      "RecipientMismatch",
    );
    await expectErr(
      "settle wrong vault",
      () => settleMatch(m.matchPda, other.vaultPda, treasury.publicKey, [players[1].publicKey]),
      "InvalidVaultAccount",
    );

    await expectUnchanged("failed settlements", before);
    const vault = await program.account.vault.fetch(m.vaultPda);
    assert.equal(vault.settled, false);
    assert.equal(num(vault.totalPaidOut), 0);
    match = await program.account.match.fetch(m.matchPda);
    assert.equal(match.status, STATUS.FINISHED);
  });

  await test("settle_match winner-takes-all pays fee and net exactly once", async () => {
    const host = players[0];
    const winner = players[1];
    const stake = 10_000_000;
    const m = await createMatch(host, { stake, maxPlayers: 2 });
    await joinMatch(m.matchPda, m.vaultPda, winner);
    await testFinish(m.matchPda, 1, [1, 0]);

    const pot = BigInt(2 * stake);
    const fee = approximateExpected(pot, DEFAULT_CONFIG.feeBps);
    const net = pot - fee;
    const before = await snapshotBalances([
      treasury.publicKey,
      host.publicKey,
      winner.publicKey,
    ]);
    await settleMatch(m.matchPda, m.vaultPda, treasury.publicKey, [winner.publicKey]);
    const after = await snapshotBalances([
      treasury.publicKey,
      host.publicKey,
      winner.publicKey,
    ]);
    assert.equal(after[0][1], before[0][1] + fee, "treasury fee");
    assert.equal(after[1][1], before[1][1], "loser gets nothing");
    assert.equal(after[2][1], before[2][1] + net, "winner net");
    assert.equal(fee + net, pot);

    const match = await program.account.match.fetch(m.matchPda);
    const vault = await program.account.vault.fetch(m.vaultPda);
    assert.equal(match.status, STATUS.SETTLED);
    assert.equal(vault.settled, true);
    assert.equal(num(vault.totalPaidOut), Number(pot));
    assert.equal(await bal(m.vaultPda), vaultRent);

    const beforeRetry = await snapshotBalances([
      treasury.publicKey,
      host.publicKey,
      winner.publicKey,
    ]);
    await expectErr(
      "double settle",
      () => settleMatch(m.matchPda, m.vaultPda, treasury.publicKey, [winner.publicKey]),
      "VaultAlreadySettled",
    );
    await expectErr(
      "emergency after settle",
      () => emergencyRefund(m.matchPda, m.vaultPda, [host.publicKey, winner.publicKey]),
      "VaultAlreadySettled",
    );
    await expectErr(
      "join after settle",
      () => joinMatch(m.matchPda, m.vaultPda, players[2]),
      "VaultAlreadySettled",
    );
    await expectErr(
      "cancel after settle",
      () => cancelMatch(m.matchPda, m.vaultPda, host, [winner.publicKey]),
      "MatchNotOpen",
    );
    await expectUnchanged("retry after settle", beforeRetry);
  });

  await test("settle_match 60/30/10 split uses exact remainder and ascending seat remaining accounts", async () => {
    await updateConfig({ feeBps: 1000 });
    const [p0, p1, p2, p3] = [players[0], players[1], players[2], players[3]];
    const stake = 3_333_333;
    const m = await createMatch(p0, {
      stake,
      maxPlayers: 4,
      payoutMode: PAYOUT.SPLIT,
    });
    await joinMatch(m.matchPda, m.vaultPda, p1);
    await joinMatch(m.matchPda, m.vaultPda, p2);
    await joinMatch(m.matchPda, m.vaultPda, p3);
    // Restore fee for later matches; this match keeps snapshot 1000 bps.
    await updateConfig();
    const snapshot = await program.account.match.fetch(m.matchPda);
    assert.equal(snapshot.feeBps, 1000);
    assert.equal(snapshot.payoutMode, PAYOUT.SPLIT);

    // Ranking: seat 2 wins, seat 0 second, seat 3 third, seat 1 last.
    await testFinish(m.matchPda, 2, [2, 0, 3, 1]);

    const pot = BigInt(4 * stake);
    const fee = approximateExpected(pot, 1000);
    const net = pot - fee;
    const first = approximateExpected(net, 6000);
    const second = approximateExpected(net, 3000);
    const third = net - first - second;
    assert.ok(second > 0n && third > 0n);
    assert.equal(fee + first + second + third, pot);
    // Nonzero payout seats in ascending order: 0 (second), 2 (first), 3 (third).
    const remainingPks = [p0.publicKey, p2.publicKey, p3.publicKey];
    const watched = [treasury.publicKey, p0.publicKey, p1.publicKey, p2.publicKey, p3.publicKey];
    const before = await snapshotBalances(watched);

    await expectErr(
      "split settle wrong remaining order",
      () => settleMatch(m.matchPda, m.vaultPda, treasury.publicKey, [
        p2.publicKey,
        p0.publicKey,
        p3.publicKey,
      ]),
      "RecipientMismatch",
    );
    await expectUnchanged("failed split settlement", before);

    await settleMatch(m.matchPda, m.vaultPda, treasury.publicKey, remainingPks);
    const after = await snapshotBalances(watched);
    assert.equal(after[0][1], before[0][1] + fee, "treasury 10% fee");
    assert.equal(after[1][1], before[1][1] + second, "seat 0 second place 30%");
    assert.equal(after[2][1], before[2][1], "seat 1 fourth gets 0");
    assert.equal(after[3][1], before[3][1] + first, "seat 2 first place 60%");
    assert.equal(after[4][1], before[4][1] + third, "seat 3 third exact remainder");

    const match = await program.account.match.fetch(m.matchPda);
    const vault = await program.account.vault.fetch(m.vaultPda);
    assert.equal(match.status, STATUS.SETTLED);
    assert.equal(vault.settled, true);
    assert.equal(num(vault.totalPaidOut), Number(pot));
    assert.equal(await bal(m.vaultPda), vaultRent);

    await expectErr(
      "split double settle",
      () => settleMatch(m.matchPda, m.vaultPda, treasury.publicKey, remainingPks),
      "VaultAlreadySettled",
    );
  });

  await test("settle_match zero-fee winner-takes-all pays entire pot", async () => {
    await updateConfig({ feeBps: 0 });
    const host = players[4];
    const winner = players[5];
    const stake = 5_000_000;
    const m = await createMatch(host, { stake, maxPlayers: 2 });
    await joinMatch(m.matchPda, m.vaultPda, winner);
    await updateConfig();
    await testFinish(m.matchPda, 0, [0, 1]);

    const watched = [treasury.publicKey, host.publicKey, winner.publicKey];
    const before = await snapshotBalances(watched);
    await settleMatch(m.matchPda, m.vaultPda, treasury.publicKey, [host.publicKey]);
    const after = await snapshotBalances(watched);
    assert.equal(after[0][1], before[0][1], "no fee when fee_bps is 0");
    assert.equal(after[1][1], before[1][1] + BigInt(2 * stake), "winner gets full pot");
    assert.equal(after[2][1], before[2][1], "loser gets nothing");
    assert.equal(await bal(m.vaultPda), vaultRent);
  });

  await test("settle_match rejects a match with invalid ranking state (host unit-tested math guard)", async () => {
    // The test harness only writes valid rankings; invalid ranking/winner/fee guards are
    // covered exhaustively by Rust unit tests (settlement_failure_cases). This test verifies
    // an Open match (1 seat) cannot be settled.
    const host = players[6];
    const m = await createMatch(host, { stake: MIN_STAKE, maxPlayers: 2 });
    await expectErr(
      "settle open single-seat match",
      () => settleMatch(m.matchPda, m.vaultPda, treasury.publicKey, []),
      "InvalidPlayerCount",
    );
  });

  // -------------------------------------------------------------------------
  // Phase 3: Hand setup / ER game logic (local validator, test-harness round fixture)
  // -------------------------------------------------------------------------

  await test("init_hand is host-only, seat-bounded, Funded-only and prefunds permission rent", async () => {
    const host = players[0];
    const guest = players[1];
    const m = await createMatch(host, { stake: MIN_STAKE, maxPlayers: 2 });

    await expectErr(
      "init_hand before the match is funded",
      () => initHand(m.matchPda, 0, host),
      "InvalidStatus",
    );
    await joinMatch(m.matchPda, m.vaultPda, guest);

    await expectErr(
      "init_hand by non-host",
      () => initHand(m.matchPda, 0, guest),
      "Unauthorized",
    );
    await expectErr(
      "init_hand seat out of range",
      () => initHand(m.matchPda, 2, host),
      "InvalidHand",
    );
    await expectErr(
      "init_hand wrong hand PDA",
      () =>
        program.methods
          .initHand(0)
          .accounts({
            payer: host.publicKey,
            matchAccount: m.matchPda,
            hand: handPdaFor(m.matchPda, 1),
            systemProgram: SystemProgram.programId,
          })
          .signers([host])
          .rpc(),
      "ConstraintSeeds",
    );

    const handPda = handPdaFor(m.matchPda, 0);
    await initHand(m.matchPda, 0, host);
    const hand = await program.account.hand.fetch(handPda);
    assert.equal(hand.matchKey.toBase58(), m.matchPda.toBase58());
    assert.equal(hand.owner.toBase58(), host.publicKey.toBase58());
    assert.equal(hand.seat, 0);
    assert.equal(num(hand.round), 0);
    assert.deepEqual(Array.from(hand.dice as number[]), [0, 0, 0, 0, 0]);
    assert.ok((hand.salt as number[]).every((b) => b === 0));

    const info = await connection.getAccountInfo(handPda);
    assert.equal(info?.data.length, 8 + HAND_SIZE);
    const handRent = BigInt(
      await connection.getMinimumBalanceForRentExemption(8 + HAND_SIZE),
    );
    // EphemeralPermission::size_of(1) = 35 + (1 + 1) * 33 = 101 bytes; ER rent is
    // (data_len + 60) * 32 lamports per ephemeral-rollups-sdk 0.18.2.
    const permissionRent = BigInt((101 + 60) * 32);
    assert.equal(BigInt(info!.lamports), handRent + permissionRent);

    await assert.rejects(
      () => initHand(m.matchPda, 0, host),
      "init_hand must not be idempotent (Anchor init fails when the account exists)",
    );
  });

  await test("delegate/start validation rejects unauthorized, wrong-seat and non-delegated state before CPI", async () => {
    const host = players[0];
    const guest = players[1];
    const m = await createMatch(host, { stake: MIN_STAKE, maxPlayers: 2 });
    await joinMatch(m.matchPda, m.vaultPda, guest);
    const hand0 = handPdaFor(m.matchPda, 0);
    await initHand(m.matchPda, 0, host);

    await expectErr(
      "start_match by non-host",
      () =>
        program.methods
          .startMatch()
          .accounts({ host: guest.publicKey, matchAccount: m.matchPda })
          .remainingAccounts(remaining([hand0, handPdaFor(m.matchPda, 1)]))
          .signers([guest])
          .rpc(),
      "Unauthorized",
    );
    await expectErr(
      "start_match wrong hand count",
      () =>
        program.methods
          .startMatch()
          .accounts({ host: host.publicKey, matchAccount: m.matchPda })
          .remainingAccounts(remaining([hand0]))
          .signers([host])
          .rpc(),
      "InvalidHand",
    );
    await expectErr(
      "start_match program-owned (not delegated) hands",
      () =>
        program.methods
          .startMatch()
          .accounts({ host: host.publicKey, matchAccount: m.matchPda })
          .remainingAccounts(remaining([hand0, handPdaFor(m.matchPda, 1)]))
          .signers([host])
          .rpc(),
      "InvalidDelegateState",
    );

    await expectErr(
      "delegate_hand by non-host",
      () =>
        program.methods
          .delegateHand(0)
          .accounts({ host: guest.publicKey, matchAccount: m.matchPda, hand: hand0 })
          .signers([guest])
          .rpc(),
      "Unauthorized",
    );
    await expectErr(
      "delegate_hand seat out of range",
      () =>
        program.methods
          .delegateHand(2)
          .accounts({
            host: host.publicKey,
            matchAccount: m.matchPda,
            hand: handPdaFor(m.matchPda, 2),
          })
          .signers([host])
          .rpc(),
      "InvalidHand",
    );
    await expectErr(
      "delegate_hand missing Hand account",
      () =>
        program.methods
          .delegateHand(1)
          .accounts({
            host: host.publicKey,
            matchAccount: m.matchPda,
            hand: handPdaFor(m.matchPda, 1),
          })
          .signers([host])
          .rpc(),
      "InvalidAccountOwner",
    );

    await expectErr(
      "delegate_match wrong match id",
      () =>
        program.methods
          .delegateMatch(new BN(Number(m.id) + 1))
          .accounts({ host: host.publicKey, matchAccount: m.matchPda })
          .signers([host])
          .rpc(),
      "ConstraintSeeds",
    );
    await expectErr(
      "delegate_match by non-host",
      () =>
        program.methods
          .delegateMatch(new BN(Number(m.id)))
          .accounts({ host: guest.publicKey, matchAccount: m.matchPda })
          .signers([guest])
          .rpc(),
      "Unauthorized",
    );
    await expectErr(
      "delegate_match before Delegated status",
      () =>
        program.methods
          .delegateMatch(new BN(Number(m.id)))
          .accounts({ host: host.publicKey, matchAccount: m.matchPda })
          .signers([host])
          .rpc(),
      "InvalidStatus",
    );

    // init_hand_permission must be called by the Hand owner (constraint before any CPI).
    await expectErr(
      "init_hand_permission wrong owner",
      () =>
        program.methods
          .initHandPermission(0)
          .accounts({
            owner: guest.publicKey,
            matchAccount: m.matchPda,
            hand: hand0,
            permission: permissionPdaFor(hand0),
            permissionProgram: PERMISSION_PROGRAM_ID,
            ephemeralVault: EPHEMERAL_VAULT_ID,
            magicProgram: MAGIC_PROGRAM_ID,
          })
          .signers([guest])
          .rpc(),
      "Unauthorized",
    );
  });

  await test("test_set_round validates admin/hands and derives private hands with public commitments", async () => {
    const host = players[0];
    const m = await initPlayableMatch(host, [players[1], players[2]], {
      stake: MIN_STAKE,
    });

    await expectErr(
      "test_set_round by non-admin",
      () => testSetRound(m.matchPda, m.hands, randomness(2), players[7]),
      "ConstraintHasOne",
    );
    await expectErr(
      "test_set_round wrong hand count",
      () => testSetRound(m.matchPda, [m.hands[0]]),
      "InvalidHand",
    );
    await expectErr(
      "test_set_round reordered hands",
      () => testSetRound(m.matchPda, [m.hands[1], m.hands[0], m.hands[2]]),
      "InvalidHand",
    );

    const rnd = randomness(7);
    const sig = await testSetRound(m.matchPda, m.hands, rnd);
    const match = await program.account.match.fetch(m.matchPda);
    assert.equal(match.status, STATUS.IN_ROUND);
    assert.equal(num(match.round), 1);
    assert.equal(match.turnSeat, 0);
    assert.ok(num(match.turnDeadline) > 0);
    assert.equal(match.vrfPending, false);
    assert.equal(num(match.rollRequestedAt), 0);
    for (let seat = 0; seat < 3; seat++) {
      assert.ok(
        !(match.commitments[seat] as number[]).every((b) => b === 0),
        `seat ${seat} commitment must be nonzero`,
      );
    }
    for (let seat = 3; seat < MAX_SEATS; seat++) {
      assert.ok((match.commitments[seat] as number[]).every((b) => b === 0));
    }
    for (const row of match.revealedDice) {
      assert.deepEqual(Array.from(row as number[]), [0, 0, 0, 0, 0]);
    }

    const matchInfo = await connection.getAccountInfo(m.matchPda);
    for (let seat = 0; seat < 3; seat++) {
      const hand = await fetchHand(m.matchPda, seat);
      assert.equal(num(hand.round), 1);
      assert.equal(hand.seat, seat);
      assert.equal(hand.owner.toBase58(), m.players[seat].publicKey.toBase58());
      const dice = Array.from(hand.dice as number[]);
      for (let i = 0; i < DEFAULT_CONFIG.startingDice; i++) {
        assert.ok(dice[i] >= 1 && dice[i] <= 6, `seat ${seat} die ${i}`);
      }
      assert.deepEqual(
        dice.slice(DEFAULT_CONFIG.startingDice),
        new Array(5 - DEFAULT_CONFIG.startingDice).fill(0),
      );
      const salt = Buffer.from(hand.salt as number[]);
      assert.equal(salt.length, 16);
      assert.ok(!salt.every((b) => b === 0), "salt must be nonzero");
      // The public Match account must not contain the hidden salt.
      assert.equal(
        matchInfo!.data.includes(salt),
        false,
        `Match leaked seat ${seat} salt`,
      );
      assert.deepEqual(
        Buffer.from(match.commitments[seat] as number[]),
        handCommitment(
          dice.slice(0, DEFAULT_CONFIG.startingDice),
          1,
          seat,
          salt,
        ),
        `seat ${seat} commitment must match dice/round/seat/salt`,
      );
    }

    const tx = await connection.getTransaction(sig, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    });
    const events = decodedEvents(tx?.meta?.logMessages ?? []);
    const roll = events.find((e) => e.name === "rollFulfilled");
    assert.ok(roll, "RollFulfilled event must be emitted");
    assert.deepEqual(Object.keys(roll.data).sort(), ["matchId", "nonce", "round"]);
    assert.equal(num(roll.data.round), 1);

    await expectErr(
      "test_set_round while already InRound",
      () => testSetRound(m.matchPda, m.hands, randomness(8)),
      "InvalidStatus",
    );
  });

  await test("place_bid enforces round, turn, bounds and strictly-higher ordering", async () => {
    const host = players[0];
    const m = await initPlayableMatch(host, [players[1], players[2]], {
      stake: MIN_STAKE,
    });

    await expectErr(
      "bid before the round starts",
      () => placeBid(m.matchPda, host, 1, 1),
      "InvalidStatus",
    );
    await testSetRound(m.matchPda, m.hands, randomness(11));

    await expectErr(
      "bid by non-participant",
      () => placeBid(m.matchPda, players[7], 1, 1),
      "RulesInvalidSeat",
    );
    await expectErr(
      "bid out of turn",
      () => placeBid(m.matchPda, players[1], 1, 1),
      "RulesNotYourTurn",
    );
    for (const [qty, face, label] of [
      [0, 1, "quantity 0"],
      [16, 1, "quantity above total dice"],
      [1, 0, "face 0"],
      [1, 7, "face 7"],
    ] as Array<[number, number, string]>) {
      await expectErr(
        `bid ${label}`,
        () => placeBid(m.matchPda, host, qty, face),
        "RulesBidOutOfBounds",
      );
    }

    const before = await program.account.match.fetch(m.matchPda);
    await placeBid(m.matchPda, host, 2, 3);
    let match = await program.account.match.fetch(m.matchPda);
    assert.equal(match.standingBidQty, 2);
    assert.equal(match.standingBidFace, 3);
    assert.equal(match.bidSeat, 0);
    assert.equal(num(match.bidsInRound), 1);
    assert.equal(match.turnSeat, 1);
    assert.ok(num(match.turnDeadline) >= num(before.turnDeadline));
    assert.ok(num(match.turnDeadline) > 0);

    await expectErr(
      "equal quantity lower face",
      () => placeBid(m.matchPda, players[1], 2, 2),
      "RulesBidNotHigher",
    );
    await expectErr(
      "lower quantity",
      () => placeBid(m.matchPda, players[1], 1, 6),
      "RulesBidNotHigher",
    );
    await placeBid(m.matchPda, players[1], 2, 4);
    match = await program.account.match.fetch(m.matchPda);
    assert.equal(match.standingBidQty, 2);
    assert.equal(match.standingBidFace, 4);
    assert.equal(match.bidSeat, 1);
    assert.equal(num(match.bidsInRound), 2);
    assert.equal(match.turnSeat, 2);
    await expectErr(
      "same bid again",
      () => placeBid(m.matchPda, players[2], 2, 4),
      "RulesBidNotHigher",
    );
  });

  await test("challenge verifies every hand/commitment, reveals publicly and rotates the round", async () => {
    const host = players[0];
    const m = await initPlayableMatch(host, [players[1], players[2]], {
      stake: MIN_STAKE,
    });
    await testSetRound(m.matchPda, m.hands, randomness(13));

    await expectErr(
      "challenge with no standing bid",
      () => challengeBid(m.matchPda, host, m.hands),
      "RulesChallengeNotAllowed",
    );
    await placeBid(m.matchPda, host, 2, 3);

    await expectErr(
      "challenge out of turn",
      () => challengeBid(m.matchPda, host, m.hands),
      "RulesNotYourTurn",
    );
    await expectErr(
      "challenge with missing hands",
      () => challengeBid(m.matchPda, players[1], [m.hands[0]]),
      "InvalidHand",
    );
    await expectErr(
      "challenge with reordered hands",
      () =>
        challengeBid(m.matchPda, players[1], [m.hands[1], m.hands[0], m.hands[2]]),
      "InvalidHand",
    );

    const handsBefore = await Promise.all(
      m.hands.map((_, seat) => fetchHand(m.matchPda, seat)),
    );
    const diceBySeat = handsBefore.map((h) =>
      Array.from(h.dice as number[]).slice(0, DEFAULT_CONFIG.startingDice),
    );
    const actualCount = diceBySeat
      .flat()
      .filter((die) => die === 3).length;
    const bidderWins = actualCount >= 2;
    const expectedLoser = bidderWins ? 1 : 0;

    const sig = await challengeBid(m.matchPda, players[1], m.hands);
    const match = await program.account.match.fetch(m.matchPda);
    assert.equal(match.status, STATUS.AWAITING_ROLL);
    assert.equal(num(match.round), 1);
    assert.equal(num(match.lastRevealRound), 1);
    assert.equal(match.lastBidQty, 2);
    assert.equal(match.lastBidFace, 3);
    assert.equal(match.lastActualCount, actualCount);
    assert.equal(match.lastBidderWins, bidderWins);
    assert.equal(match.lastLoserSeat, expectedLoser);
    assert.equal(match.standingBidQty, 0);
    assert.equal(match.standingBidFace, 0);
    assert.equal(match.bidSeat, SEAT_NONE);
    assert.equal(num(match.bidsInRound), 0);
    assert.equal(num(match.turnDeadline), 0);
    assert.equal(match.starterSeat, expectedLoser);
    assert.equal(match.turnSeat, expectedLoser);
    assert.equal(match.diceCount[expectedLoser], DEFAULT_CONFIG.startingDice - 1);
    for (const c of match.commitments) {
      assert.ok((c as number[]).every((b) => b === 0));
    }
    for (let seat = 0; seat < 3; seat++) {
      assert.deepEqual(
        Array.from(match.revealedDice[seat] as number[]),
        [...diceBySeat[seat], 0, 0, 0, 0, 0].slice(0, 5),
        `revealed dice for seat ${seat}`,
      );
    }
    const expectedCounts = [0, 0, 0, 0, 0, 0];
    for (const die of diceBySeat.flat()) expectedCounts[die - 1]++;
    assert.deepEqual(Array.from(match.revealedCounts as number[]), expectedCounts);

    const tx = await connection.getTransaction(sig, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    });
    const events = decodedEvents(tx?.meta?.logMessages ?? []);
    const resolved = events.find((e) => e.name === "challengeResolved");
    assert.ok(resolved, "ChallengeResolved event must be emitted");
    assert.equal(num(resolved.data.actualCount), actualCount);
    assert.equal(resolved.data.loserSeat, expectedLoser);
    assert.deepEqual(
      Array.from(resolved.data.revealedCounts as number[]),
      expectedCounts,
    );
    // The reveal event contains dice (public at challenge time) but never the salt.
    const eventJson = JSON.stringify(resolved.data);
    for (const hand of handsBefore) {
      const salt = Buffer.from(hand.salt as number[]).toString("hex");
      assert.equal(eventJson.includes(salt), false, "event leaked a hand salt");
    }

    await expectErr(
      "challenge after the round resolved",
      () => challengeBid(m.matchPda, players[1], m.hands),
      "InvalidHand",
    );

    await testSetRound(m.matchPda, m.hands, randomness(14));
    const next = await program.account.match.fetch(m.matchPda);
    assert.equal(next.status, STATUS.IN_ROUND);
    assert.equal(num(next.round), 2);
    assert.equal(next.turnSeat, expectedLoser);
    for (let seat = 0; seat < 3; seat++) {
      const hand = await fetchHand(m.matchPda, seat);
      assert.equal(num(hand.round), 2);
      const expectedDice = seat === expectedLoser ? DEFAULT_CONFIG.startingDice - 1 : DEFAULT_CONFIG.startingDice;
      assert.ok((hand.dice as number[]).slice(0, expectedDice).every((d) => d >= 1 && d <= 6));
      assert.ok((hand.dice as number[]).slice(expectedDice).every((d) => d === 0));
    }
  });

  await test("claim_timeout requires the deadline, forfeits on the second consecutive timeout", async () => {
    const host = players[0];
    const m = await initPlayableMatch(host, [players[1]], {
      stake: MIN_STAKE,
      turnSeconds: 1,
    });
    await testSetRound(m.matchPda, m.hands, randomness(21));

    await expectErr(
      "claim before the turn deadline",
      () => claimTimeout(m.matchPda, players[7]),
      "RulesTimeoutNotDue",
    );
    await new Promise((r) => setTimeout(r, 2200));
    await claimTimeout(m.matchPda, players[7]);
    let match = await program.account.match.fetch(m.matchPda);
    assert.equal(match.status, STATUS.AWAITING_ROLL);
    assert.equal(num(match.round), 1);
    assert.equal(match.active[0], true);
    assert.equal(match.diceCount[0], DEFAULT_CONFIG.startingDice - 1);
    assert.equal(match.timeoutStreaks[0], 1);
    assert.equal(num(match.turnDeadline), 0);
    assert.equal(match.starterSeat, 0);

    await expectErr(
      "claim while awaiting the next roll",
      () => claimTimeout(m.matchPda),
      "RulesNotInRound",
    );

    await testSetRound(m.matchPda, m.hands, randomness(22));
    await new Promise((r) => setTimeout(r, 2200));
    await claimTimeout(m.matchPda);
    match = await program.account.match.fetch(m.matchPda);
    assert.equal(match.status, STATUS.FINISHED);
    assert.equal(match.active[0], false);
    assert.equal(match.diceCount[0], 0);
    assert.equal(match.winnerSeat, 1);
    assert.equal(match.rankingLen, 2);
    assert.deepEqual(Array.from(match.finalRanking as number[]), [1, 0, 0, 0, 0, 0]);

    await expectErr(
      "claim after the match finished",
      () => claimTimeout(m.matchPda),
      "RulesMatchFinished",
    );
  });

  await test("turn expiry rejects bids/challenges and is recoverable via claim_timeout", async () => {
    const host = players[0];
    const m = await initPlayableMatch(host, [players[1]], {
      stake: MIN_STAKE,
      turnSeconds: 1,
    });
    await testSetRound(m.matchPda, m.hands, randomness(23));
    await new Promise((r) => setTimeout(r, 2200));

    await expectErr(
      "expired bid",
      () => placeBid(m.matchPda, host, 1, 1),
      "RulesTurnExpired",
    );
    await expectErr(
      "expired challenge",
      () => challengeBid(m.matchPda, host, m.hands),
      "RulesTurnExpired",
    );
    await claimTimeout(m.matchPda);
    const match = await program.account.match.fetch(m.matchPda);
    assert.equal(match.status, STATUS.AWAITING_ROLL);
    assert.equal(match.timeoutStreaks[0], 1);
  });

  await test("leave_match forfeits the seat, rotates the round and finishes with the last player", async () => {
    const host = players[0];
    const m = await initPlayableMatch(host, [players[1], players[2]], {
      stake: MIN_STAKE,
    });
    await testSetRound(m.matchPda, m.hands, randomness(31));

    await leaveMatch(m.matchPda, players[2]);
    let match = await program.account.match.fetch(m.matchPda);
    assert.equal(match.active[2], false);
    assert.equal(match.diceCount[2], 0);
    assert.equal(match.eliminationLen, 1);
    assert.equal(match.eliminationOrder[0], 2);
    assert.equal(match.status, STATUS.AWAITING_ROLL);
    assert.equal(num(match.round), 1);
    assert.equal(match.starterSeat, 0);
    assert.equal(match.turnSeat, 0);

    await expectErr(
      "leave twice",
      () => leaveMatch(m.matchPda, players[2]),
      "RulesSeatInactive",
    );
    await expectErr(
      "leave by outsider",
      () => leaveMatch(m.matchPda, players[7]),
      "RulesInvalidSeat",
    );

    await testSetRound(m.matchPda, m.hands, randomness(32));
    const inactive = await fetchHand(m.matchPda, 2);
    assert.equal(num(inactive.round), 0);
    assert.ok((inactive.dice as number[]).every((d) => d === 0));
    assert.ok((inactive.salt as number[]).every((b) => b === 0));

    await leaveMatch(m.matchPda, host);
    match = await program.account.match.fetch(m.matchPda);
    assert.equal(match.status, STATUS.FINISHED);
    assert.equal(match.winnerSeat, 1);
    assert.equal(match.rankingLen, 3);
    assert.deepEqual(
      Array.from(match.finalRanking as number[]),
      [1, 0, 2, 0, 0, 0],
    );
    await expectErr(
      "leave after finish",
      () => leaveMatch(m.matchPda, host),
      "RulesMatchFinished",
    );
  });

  await test("scrub_hand zeroes dice/salt/round, is idempotent and requires a Finished match", async () => {
    const host = players[0];
    const m = await initPlayableMatch(host, [players[1]], {
      stake: MIN_STAKE,
    });
    await testSetRound(m.matchPda, m.hands, randomness(41));

    await expectErr(
      "scrub before Finished",
      () => scrubHand(m.matchPda, 0),
      "InvalidStatus",
    );

    await testFinish(m.matchPda, 0, [0, 1]);
    for (let seat = 0; seat < 2; seat++) {
      const before = await fetchHand(m.matchPda, seat);
      assert.ok((before.salt as number[]).some((b) => b !== 0));
      const sig = await scrubHand(m.matchPda, seat);
      const after = await fetchHand(m.matchPda, seat);
      assert.equal(num(after.round), 0);
      assert.ok((after.dice as number[]).every((d) => d === 0));
      assert.ok((after.salt as number[]).every((b) => b === 0));
      assert.equal(after.matchKey.toBase58(), m.matchPda.toBase58());
      assert.equal(after.owner.toBase58(), m.players[seat].publicKey.toBase58());
      const tx = await connection.getTransaction(sig, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: 0,
      });
      const ev = decodedEvents(tx?.meta?.logMessages ?? []).find(
        (e) => e.name === "handScrubbed",
      );
      assert.ok(ev);
      assert.equal(ev.data.seat, seat);
      assert.equal(ev.data.permissionClosed, true);

      // Idempotent: a closed/absent permission and an already-zeroed Hand are accepted.
      await scrubHand(m.matchPda, seat);
    }
    await expectErr(
      "scrub seat out of range",
      () => scrubHand(m.matchPda, 2),
      "AccountNotInitialized",
    );
  });

  await test("hidden dice and salt never appear in public Match state or roll events", async () => {
    const host = players[0];
    const m = await initPlayableMatch(host, [players[1]], {
      stake: MIN_STAKE,
    });
    const sig = await testSetRound(m.matchPda, m.hands, randomness(51));
    const match = await program.account.match.fetch(m.matchPda);
    const matchInfo = await connection.getAccountInfo(m.matchPda);

    assert.equal(match.status, STATUS.IN_ROUND);
    for (const row of match.revealedDice) {
      assert.ok((row as number[]).every((d) => d === 0));
    }
    assert.deepEqual(
      Array.from(match.revealedCounts as number[]),
      [0, 0, 0, 0, 0, 0],
    );

    const tx = await connection.getTransaction(sig, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    });
    const logs = tx?.meta?.logMessages ?? [];
    const roll = decodedEvents(logs).find((e) => e.name === "rollFulfilled");
    assert.ok(roll);
    assert.deepEqual(Object.keys(roll.data).sort(), ["matchId", "nonce", "round"]);
    const rollJson = JSON.stringify(roll.data);
    for (let seat = 0; seat < 2; seat++) {
      const hand = await fetchHand(m.matchPda, seat);
      const salt = Buffer.from(hand.salt as number[]);
      assert.equal(salt.length, 16);
      assert.ok(salt.some((b) => b !== 0));
      assert.equal(matchInfo!.data.includes(salt), false);
      assert.equal(rollJson.includes(salt.toString("hex")), false);
      assert.equal(rollJson.includes(JSON.stringify(Array.from(salt))), false);
    }
    // The commitment is a hash; the public Match state has no dice array or salt.
    assert.equal("salt" in match, false);
    assert.equal("dice" in match, false);
    assert.equal("revealedDice" in match, true);
  });

  await test("leave on a 2-player match immediately finishes and ranks the remaining player", async () => {
    const host = players[0];
    const m = await initPlayableMatch(host, [players[1]], {
      stake: MIN_STAKE,
    });
    await testSetRound(m.matchPda, m.hands, randomness(61));
    await leaveMatch(m.matchPda, players[1]);
    const match = await program.account.match.fetch(m.matchPda);
    assert.equal(match.status, STATUS.FINISHED);
    assert.equal(match.winnerSeat, 0);
    assert.equal(match.rankingLen, 2);
    assert.deepEqual(Array.from(match.finalRanking as number[]), [0, 1, 0, 0, 0, 0]);
    assert.equal(match.active[1], false);
    assert.equal(match.diceCount[1], 0);
  });

  // -------------------------------------------------------------------------
  // Phase 7: packs + collectibles
  // -------------------------------------------------------------------------

  const txEvents = async (sig: string): Promise<any[]> => {
    const tx = await connection.getTransaction(sig, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    });
    return decodedEvents(tx?.meta?.logMessages ?? []);
  };
  const fetchPackDraw = (id: bigint | number): Promise<any> =>
    program.account.packDraw.fetch(packDrawPdaFor(id));
  const fetchCollection = (): Promise<any> =>
    program.account.collection.fetch(collectionPda);
  const fetchPackConfig = (): Promise<any> =>
    program.account.packConfig.fetch(packConfigPda);
  const decodeMint = (data: Buffer) => {
    assert.equal(data.length, 82);
    return {
      mintAuthorityOption: data.readUInt32LE(0),
      mintAuthority: new PublicKey(data.subarray(4, 36)),
      supply: data.readBigUInt64LE(36),
      decimals: data.readUInt8(44),
      isInitialized: data.readUInt8(45) === 1,
    };
  };
  const decodeTokenAccount = (data: Buffer) => {
    assert.equal(data.length, 165);
    return {
      mint: new PublicKey(data.subarray(0, 32)),
      owner: new PublicKey(data.subarray(32, 64)),
      amount: data.readBigUInt64LE(64),
    };
  };
  const initPackConfig = (prices: number[], signer: Keypair = admin) => {
    const b = program.methods
      .initializePackConfig(prices.map((p) => new BN(p)))
      .accounts({
        admin: signer.publicKey,
        config: configPda,
        packConfig: packConfigPda,
        collection: collectionPda,
        systemProgram: SystemProgram.programId,
      });
    if (signer !== admin) b.signers([signer]);
    return b.rpc();
  };
  const updatePackConfig = (
    prices: number[],
    odds: number[][][],
    signer: Keypair = admin,
  ) => {
    const b = program.methods
      .updatePackConfig(
        prices.map((p) => new BN(p)),
        odds,
      )
      .accounts({ admin: signer.publicKey, packConfig: packConfigPda });
    if (signer !== admin) b.signers([signer]);
    return b.rpc();
  };
  const buyPack = (
    buyer: Keypair,
    packType: number,
    packId: bigint | number,
    treasuryPk: PublicKey = treasury.publicKey,
  ) =>
    program.methods
      .buyPack(packType, new BN(String(packId)))
      .accounts({
        buyer: buyer.publicKey,
        config: configPda,
        packConfig: packConfigPda,
        collection: collectionPda,
        packDraw: packDrawPdaFor(packId),
        treasury: treasuryPk,
        systemProgram: SystemProgram.programId,
      })
      .signers([buyer])
      .rpc();
  const grantWinPack = (
    owner: Keypair,
    matchPda: PublicKey,
    packId: bigint | number,
  ) =>
    program.methods
      .grantWinPack(new BN(String(packId)))
      .accounts({
        owner: owner.publicKey,
        config: configPda,
        matchAccount: matchPda,
        vault: vaultPdaFor(matchPda),
        packConfig: packConfigPda,
        collection: collectionPda,
        packGrant: packGrantPdaFor(matchPda),
        packDraw: packDrawPdaFor(packId),
        systemProgram: SystemProgram.programId,
      })
      .signers([owner])
      .rpc();
  const testDrawPack = (packId: bigint | number, rnd: number[]) =>
    program.methods
      .testDrawPack(rnd)
      .accounts({
        admin: admin.publicKey,
        config: configPda,
        packDraw: packDrawPdaFor(packId),
        packConfig: packConfigPda,
      })
      .rpc();
  const claimPack = (
    owner: Keypair,
    packId: bigint | number,
    overrides: {
      mint0?: PublicKey;
      ata0?: PublicKey;
      ownerAtas?: boolean;
    } = {},
  ) => {
    const draw = packDrawPdaFor(packId);
    const mints = [0, 1, 2].map((i) => itemMintPdaFor(draw, i));
    const atas = mints.map((m) => ataFor(owner.publicKey, m));
    return program.methods
      .claimPack(new BN(String(packId)))
      .accounts({
        owner: owner.publicKey,
        packDraw: draw,
        collection: collectionPda,
        mintAuthority: mintAuthorityPda,
        mint0: overrides.mint0 ?? mints[0],
        mint1: mints[1],
        mint2: mints[2],
        ata0: overrides.ata0 ?? atas[0],
        ata1: atas[1],
        ata2: atas[2],
        tokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([owner])
      .rpc();
  };
  const allZeroItems = (items: any[]): boolean =>
    items.every(
      (it) =>
        num(it.slot) === 0 &&
        num(it.rarity) === 0 &&
        Array.from(it.seed as number[]).every((b) => num(b) === 0),
    );

  let drawnStandardPackId = 0n;
  let customOddsDrawnPackId = 0n;
  let pendingPremiumPackId = 0n;
  let pendingBotBountyPackId = 0n;

  await test("initialize_pack_config: admin only, positive prices, one-time init, odds match published tables", async () => {
    await expectErr(
      "non-admin initialize_pack_config",
      () => initPackConfig(DEFAULT_PACK_PRICES, players[0]),
      "ConstraintHasOne",
    );
    await expectErr(
      "zero price",
      () => initPackConfig([0, 20_000_000, 10_000_000]),
      "InvalidPackConfig",
    );
    await expectErr(
      "other zero price",
      () => initPackConfig([5_000_000, 0, 10_000_000]),
      "InvalidPackConfig",
    );
    assert.equal(await connection.getAccountInfo(packConfigPda), null);
    assert.equal(await connection.getAccountInfo(collectionPda), null);

    const sig = await initPackConfig(DEFAULT_PACK_PRICES);
    const pc = await fetchPackConfig();
    assert.equal(pc.admin.toBase58(), admin.publicKey.toBase58());
    assert.deepEqual(
      Array.from(pc.prices as any[]).map((p) => num(p)),
      DEFAULT_PACK_PRICES,
    );
    const storedOdds = (pc.odds as any[][]).map((t) =>
      t.map((slot) => Array.from(slot as any[]).map((w) => num(w))),
    );
    assert.deepEqual(storedOdds, DEFAULT_ODDS);
    assert.ok(num(pc.bump) > 0);

    const col = await fetchCollection();
    assert.equal(col.admin.toBase58(), admin.publicKey.toBase58());
    assert.equal(num(col.nextPackId), 0);
    assert.equal(num(col.totalMinted), 0);
    assert.deepEqual(Array.from(col.slotMinted as any[]).map((v) => num(v)), [0, 0]);
    assert.ok(num(col.bump) > 0);

    const ev = (await txEvents(sig)).find((e) => e.name === "packConfigInitialized");
    assert.ok(ev);
    assert.equal(ev.data.admin.toBase58(), admin.publicKey.toBase58());
    assert.deepEqual(
      Array.from(ev.data.prices as any[]).map((p) => num(p)),
      DEFAULT_PACK_PRICES,
    );

    await expectErr(
      "double initialize_pack_config",
      () => initPackConfig([1, 1, 1]),
      ["already in use", "AccountAlreadyInitialized"],
    );
    assert.deepEqual(
      Array.from((await fetchPackConfig()).prices as any[]).map((p) => num(p)),
      DEFAULT_PACK_PRICES,
    );
  });

  await test("update_pack_config validates admin/prices/odds; on-chain draw uses the updated odds table and matches TS rules", async () => {
    await expectErr(
      "non-admin update_pack_config",
      () => updatePackConfig(DEFAULT_PACK_PRICES, DEFAULT_ODDS, players[0]),
      "ConstraintHasOne",
    );
    const badZero = DEFAULT_ODDS.map((t) => t.map((s) => [...s]));
    badZero[0]![0] = [0, 0, 0, 0];
    await expectErr(
      "odds all zero slot",
      () => updatePackConfig(DEFAULT_PACK_PRICES, badZero),
      "InvalidPackConfig",
    );
    const badLow = DEFAULT_ODDS.map((t) => t.map((s) => [...s]));
    badLow[1]![1] = [5000, 3000, 1500, 499];
    await expectErr(
      "odds sum 9999",
      () => updatePackConfig(DEFAULT_PACK_PRICES, badLow),
      "InvalidPackConfig",
    );
    const badHigh = DEFAULT_ODDS.map((t) => t.map((s) => [...s]));
    badHigh[2]![2] = [0, 6000, 3000, 1001];
    await expectErr(
      "odds sum 10001",
      () => updatePackConfig(DEFAULT_PACK_PRICES, badHigh),
      "InvalidPackConfig",
    );
    await expectErr(
      "update zero price",
      () => updatePackConfig([5_000_000, 20_000_000, 0], DEFAULT_ODDS),
      "InvalidPackConfig",
    );

    // Deterministic custom odds for Standard: slot rarities forced to Common, Rare, Legendary.
    const customOdds = DEFAULT_ODDS.map((t) => t.map((s) => [...s]));
    customOdds[0]![0] = [10000, 0, 0, 0];
    customOdds[0]![1] = [0, 10000, 0, 0];
    customOdds[0]![2] = [0, 0, 0, 10000];
    const customPrices = [6_000_000, 25_000_000, 12_000_000];
    const updateSig = await updatePackConfig(customPrices, customOdds);
    const pc = await fetchPackConfig();
    assert.deepEqual(
      Array.from(pc.prices as any[]).map((p) => num(p)),
      customPrices,
    );
    assert.deepEqual(
      (pc.odds as any[][]).map((t) => t.map((s) => Array.from(s as any[]).map((w) => num(w)))),
      customOdds,
    );
    const updEv = (await txEvents(updateSig)).find((e) => e.name === "packConfigUpdated");
    assert.ok(updEv);
    assert.equal(updEv.data.admin.toBase58(), admin.publicKey.toBase58());

    // Buy a Standard pack at the updated price and draw it with the custom odds.
    const buyer = players[0];
    const treasuryBefore = await bal(treasury.publicKey);
    const id1 = BigInt(num((await fetchCollection()).nextPackId));
    const buySig = await buyPack(buyer, PACK_TYPE.STANDARD, id1);
    assert.equal(
      (await bal(treasury.publicKey)) - treasuryBefore,
      BigInt(customPrices[0]!),
      "custom Standard price paid to treasury",
    );
    assert.ok((await txEvents(buySig)).find((e) => e.name === "packPurchased"));
    const rnd = randomness(7);
    const drawSig = await testDrawPack(id1, rnd);
    const draw = await fetchPackDraw(id1);
    assert.equal(num(draw.status), PACK_STATUS.DRAWN);
    assert.deepEqual(Array.from(draw.randomness as number[]).map((b) => num(b)), rnd);
    const expectedCustom = expectedPackItems(rnd, PACK_TYPE.STANDARD, customOdds);
    assert.deepEqual(
      Array.from(draw.items as any[]).map((it) => num(it.rarity)),
      [0, 1, 3],
    );
    for (let i = 0; i < 3; i++) {
      assert.equal(num(draw.items[i].slot), expectedCustom[i]!.slot);
      assert.equal(num(draw.items[i].rarity), expectedCustom[i]!.rarity);
      assert.deepEqual(
        Array.from(draw.items[i].seed as number[]).map((b) => num(b)),
        expectedCustom[i]!.seed,
      );
    }
    const drawnEv = (await txEvents(drawSig)).find((e) => e.name === "packDrawn");
    assert.ok(drawnEv);
    assert.equal(num(drawnEv.data.packId), Number(id1));
    assert.equal(num(drawnEv.data.packType), PACK_TYPE.STANDARD);
    customOddsDrawnPackId = id1;

    // Restore the published prices/odds, then verify an on-chain draw matches @cupped/rules.
    const restoreSig = await updatePackConfig(DEFAULT_PACK_PRICES, DEFAULT_ODDS);
    assert.ok((await txEvents(restoreSig)).find((e) => e.name === "packConfigUpdated"));
    const restored = await fetchPackConfig();
    assert.deepEqual(
      (restored.odds as any[][]).map((t) =>
        t.map((s) => Array.from(s as any[]).map((w) => num(w))),
      ),
      DEFAULT_ODDS,
    );
    const id2 = BigInt(num((await fetchCollection()).nextPackId));
    const treasuryBefore2 = await bal(treasury.publicKey);
    await buyPack(buyer, PACK_TYPE.STANDARD, id2);
    assert.equal(
      (await bal(treasury.publicKey)) - treasuryBefore2,
      BigInt(DEFAULT_PACK_PRICES[0]!),
    );
    const rnd2 = randomness(9);
    await testDrawPack(id2, rnd2);
    const draw2 = await fetchPackDraw(id2);
    const tsDraw = drawPack(PACK_TYPE.STANDARD, Uint8Array.from(rnd2));
    assert.equal(tsDraw.ok, true);
    assert.ok(tsDraw.ok);
    for (let i = 0; i < 3; i++) {
      const ts = tsDraw.value[i]!;
      assert.equal(num(draw2.items[i].slot), ts.slot);
      assert.equal(num(draw2.items[i].rarity), ts.rarity);
      assert.deepEqual(
        Array.from(draw2.items[i].seed as number[]).map((b) => num(b)),
        Array.from(Buffer.from(ts.seed, "hex")),
      );
    }
    drawnStandardPackId = id2;
  });

  await test("buy_pack charges the exact PackConfig price to treasury and rejects bad type/id/treasury without state change", async () => {
    const buyer = players[1];
    const pc = await fetchPackConfig();
    const price = num(pc.prices[PACK_TYPE.BOT_BOUNTY]);
    const id = BigInt(num((await fetchCollection()).nextPackId));
    const treasuryBefore = await bal(treasury.publicKey);
    const sig = await buyPack(buyer, PACK_TYPE.BOT_BOUNTY, id);
    assert.equal((await bal(treasury.publicKey)) - treasuryBefore, BigInt(price));
    const draw = await fetchPackDraw(id);
    assert.equal(num(draw.packId), Number(id));
    assert.equal(draw.owner.toBase58(), buyer.publicKey.toBase58());
    assert.equal(num(draw.packType), PACK_TYPE.BOT_BOUNTY);
    assert.equal(num(draw.source), PACK_SOURCE.PURCHASE);
    assert.equal(num(draw.status), PACK_STATUS.PENDING);
    assert.equal(draw.matchKey.toBase58(), PublicKey.default.toBase58());
    assert.equal(num(draw.grantSeat), SEAT_NONE);
    assert.equal(num(draw.vrfNonce), 0);
    assert.equal(num(draw.fulfilledNonce), 0);
    assert.ok((draw.randomness as number[]).every((b) => num(b) === 0));
    assert.ok(allZeroItems(draw.items as any[]));
    assert.ok((draw.mints as any[]).every((m) => m.toBase58() === PublicKey.default.toBase58()));
    assert.ok(num(draw.createdAt) > 0);
    assert.equal(num((await fetchCollection()).nextPackId), Number(id) + 1);
    const ev = (await txEvents(sig)).find((e) => e.name === "packPurchased");
    assert.ok(ev);
    assert.equal(num(ev.data.packId), Number(id));
    assert.equal(ev.data.owner.toBase58(), buyer.publicKey.toBase58());
    assert.equal(num(ev.data.packType), PACK_TYPE.BOT_BOUNTY);
    assert.equal(num(ev.data.price), price);
    pendingBotBountyPackId = id;

    const nextId = BigInt(num((await fetchCollection()).nextPackId));
    await expectErr(
      "invalid pack type",
      () => buyPack(buyer, 3, nextId),
      "InvalidPackType",
    );
    await expectErr(
      "pack id must equal collection.next_pack_id",
      () => buyPack(buyer, PACK_TYPE.STANDARD, nextId + 1n),
      "InvalidPackConfig",
    );
    const treasuryBeforeFail = await bal(treasury.publicKey);
    await expectErr(
      "wrong treasury",
      () => buyPack(buyer, PACK_TYPE.STANDARD, nextId, wrongTreasury.publicKey),
      "InvalidTreasury",
    );
    assert.equal(await bal(treasury.publicKey), treasuryBeforeFail);
    assert.equal(num((await fetchCollection()).nextPackId), Number(nextId));
    assert.equal(await connection.getAccountInfo(packDrawPdaFor(nextId)), null);
    assert.equal(await connection.getAccountInfo(packDrawPdaFor(nextId + 1n)), null);
  });

  await test("grant_win_pack requires a settled match and the winner, grants one Standard pack per match", async () => {
    const host = players[4];
    const guest = players[5];
    const m = await initPlayableMatch(host, [guest], { stake: MIN_STAKE });
    await testSetRound(m.matchPda, m.hands, randomness(21));
    await testFinish(m.matchPda, 0, [0, 1]);

    const nextBefore = BigInt(num((await fetchCollection()).nextPackId));
    await expectErr(
      "grant before vault settled",
      () => grantWinPack(host, m.matchPda, nextBefore),
      "PackNotSettled",
    );
    assert.equal(await connection.getAccountInfo(packGrantPdaFor(m.matchPda)), null);

    await settleMatch(m.matchPda, m.vaultPda, treasury.publicKey, [host.publicKey]);
    assert.equal((await program.account.vault.fetch(m.vaultPda)).settled, true);

    await expectErr(
      "non-winner grant",
      () => grantWinPack(guest, m.matchPda, nextBefore),
      "Unauthorized",
    );
    await expectErr(
      "wrong pack id",
      () => grantWinPack(host, m.matchPda, nextBefore + 1n),
      "InvalidPackConfig",
    );
    assert.equal(await connection.getAccountInfo(packGrantPdaFor(m.matchPda)), null);
    assert.equal(num((await fetchCollection()).nextPackId), Number(nextBefore));

    const sig = await grantWinPack(host, m.matchPda, nextBefore);
    const grant = await program.account.packGrant.fetch(packGrantPdaFor(m.matchPda));
    const draw = await fetchPackDraw(nextBefore);
    assert.equal(grant.matchKey.toBase58(), m.matchPda.toBase58());
    assert.equal(num(grant.winnerSeat), 0);
    assert.equal(grant.owner.toBase58(), host.publicKey.toBase58());
    assert.equal(num(grant.packId), Number(nextBefore));
    assert.ok(num(grant.bump) > 0);
    assert.equal(draw.owner.toBase58(), host.publicKey.toBase58());
    assert.equal(num(draw.packType), PACK_TYPE.STANDARD);
    assert.equal(num(draw.source), PACK_SOURCE.MATCH);
    assert.equal(num(draw.status), PACK_STATUS.PENDING);
    assert.equal(draw.matchKey.toBase58(), m.matchPda.toBase58());
    assert.equal(num(draw.grantSeat), 0);
    assert.equal(num((await fetchCollection()).nextPackId), Number(nextBefore) + 1);
    const ev = (await txEvents(sig)).find((e) => e.name === "packGranted");
    assert.ok(ev);
    assert.equal(num(ev.data.packId), Number(nextBefore));
    assert.equal(ev.data.owner.toBase58(), host.publicKey.toBase58());
    assert.equal(num(ev.data.packType), PACK_TYPE.STANDARD);
    assert.equal(ev.data.matchKey.toBase58(), m.matchPda.toBase58());
    assert.equal(num(ev.data.winnerSeat), 0);

    // Second grant for the same match fails creating PackGrant and mints nothing.
    const afterFirst = BigInt(num((await fetchCollection()).nextPackId));
    await expectErr(
      "double grant same match",
      () => grantWinPack(host, m.matchPda, afterFirst),
      ["already in use", "AccountAlreadyInitialized"],
    );
    assert.equal(num((await fetchCollection()).nextPackId), Number(afterFirst));
    assert.equal(await connection.getAccountInfo(packDrawPdaFor(afterFirst)), null);
    assert.equal(
      (await program.account.packGrant.fetch(packGrantPdaFor(m.matchPda))).packId.toString(),
      nextBefore.toString(),
    );
  });

  await test("grant_win_pack grants a Premium pack for a 4-player match", async () => {
    const p0 = players[0];
    const p1 = players[1];
    const p2 = players[2];
    const p3 = players[3];
    const m = await createMatch(p0, {
      stake: MIN_STAKE,
      maxPlayers: 4,
      payoutMode: PAYOUT.SPLIT,
    });
    await joinMatch(m.matchPda, m.vaultPda, p1);
    await joinMatch(m.matchPda, m.vaultPda, p2);
    await joinMatch(m.matchPda, m.vaultPda, p3);
    await testFinish(m.matchPda, 2, [2, 0, 3, 1]);
    await settleMatch(m.matchPda, m.vaultPda, treasury.publicKey, [
      p0.publicKey,
      p2.publicKey,
      p3.publicKey,
    ]);

    const id = BigInt(num((await fetchCollection()).nextPackId));
    await expectErr(
      "4-player non-winner grant",
      () => grantWinPack(p0, m.matchPda, id),
      "Unauthorized",
    );
    const sig = await grantWinPack(p2, m.matchPda, id);
    const draw = await fetchPackDraw(id);
    const grant = await program.account.packGrant.fetch(packGrantPdaFor(m.matchPda));
    assert.equal(num(draw.packType), PACK_TYPE.PREMIUM);
    assert.equal(num(draw.source), PACK_SOURCE.MATCH);
    assert.equal(draw.owner.toBase58(), p2.publicKey.toBase58());
    assert.equal(num(draw.grantSeat), 2);
    assert.equal(draw.matchKey.toBase58(), m.matchPda.toBase58());
    assert.equal(num(grant.winnerSeat), 2);
    assert.equal(grant.owner.toBase58(), p2.publicKey.toBase58());
    const ev = (await txEvents(sig)).find((e) => e.name === "packGranted");
    assert.ok(ev);
    assert.equal(num(ev.data.packType), PACK_TYPE.PREMIUM);
    assert.equal(num(ev.data.winnerSeat), 2);
    pendingPremiumPackId = id;
  });

  await test("pack_vrf_callback rejects arbitrary callers (scoped VRF identity signer required)", async () => {
    // NOTE: request_pack_draw's own validation paths require the base-layer VRF program
    // account to exist on the validator (Anchor checks vrf_program executable before the
    // handler runs), so they are exercised by the devnet e2e (scripts/e2e-phase7.ts).
    const premiumDraw = packDrawPdaFor(pendingPremiumPackId);
    assert.equal(num((await fetchPackDraw(pendingPremiumPackId)).status), PACK_STATUS.PENDING);
    // The scoped VRF identity signer is required; an arbitrary signer cannot invoke the callback.
    await expectErr(
      "direct pack_vrf_callback call",
      () =>
        program.methods
          .packVrfCallback(randomness(5), new BN(1))
          .accounts({
            vrfProgramIdentity: admin.publicKey,
            packDraw: premiumDraw,
            packConfig: packConfigPda,
          })
          .rpc(),
      ["ConstraintAddress", "AccountNotSigner"],
    );
    assert.equal(num((await fetchPackDraw(pendingPremiumPackId)).status), PACK_STATUS.PENDING);
  });

  await test("claim_pack mints three supply-1 SPL mints to owner ATAs and a double claim fails with nothing extra", async () => {
    const owner = players[0];
    const id = drawnStandardPackId;
    const drawPda = packDrawPdaFor(id);
    const mints = [0, 1, 2].map((i) => itemMintPdaFor(drawPda, i));
    const atas = mints.map((m) => ataFor(owner.publicKey, m));
    const drawBefore = await fetchPackDraw(id);
    assert.equal(num(drawBefore.status), PACK_STATUS.DRAWN);

    await expectErr(
      "non-owner claim",
      () => claimPack(players[1], id),
      "Unauthorized",
    );
    await expectErr(
      "claim with wrong mint account",
      () =>
        claimPack(owner, id, {
          mint0: players[5].publicKey,
        }),
      "InvalidAssetAccount",
    );
    await expectErr(
      "claim with wrong ATA",
      () =>
        claimPack(owner, id, {
          ata0: players[5].publicKey,
        }),
      "InvalidAssetAccount",
    );
    await expectErr(
      "claim pending pack",
      () => claimPack(players[2], pendingPremiumPackId),
      "InvalidPackStatus",
    );
    await expectErr(
      "claim bot bounty pending pack",
      () => claimPack(players[1], pendingBotBountyPackId),
      "InvalidPackStatus",
    );
    for (const pk of [...mints, ...atas]) {
      assert.equal(await connection.getAccountInfo(pk), null);
    }
    assert.equal(num((await fetchPackDraw(id)).status), PACK_STATUS.DRAWN);

    const colBefore = await fetchCollection();
    const totalBefore = num(colBefore.totalMinted);
    const slotBefore = Array.from(colBefore.slotMinted as any[]).map((v) => num(v));
    const items = Array.from(drawBefore.items as any[]);

    const sig = await claimPack(owner, id);
    const draw = await fetchPackDraw(id);
    assert.equal(num(draw.status), PACK_STATUS.CLAIMED);
    assert.deepEqual(
      (draw.mints as any[]).map((m) => m.toBase58()),
      mints.map((m) => m.toBase58()),
    );

    const colAfter = await fetchCollection();
    assert.equal(num(colAfter.totalMinted), totalBefore + 3);
    const expectedSlots = [...slotBefore];
    for (const it of items) {
      const slot = num(it.slot);
      if (slot < 2) expectedSlots[slot] = expectedSlots[slot]! + 1;
    }
    assert.deepEqual(
      Array.from(colAfter.slotMinted as any[]).map((v) => num(v)),
      expectedSlots,
    );

    for (let i = 0; i < 3; i++) {
      const mintInfo = await connection.getAccountInfo(mints[i]!);
      assert.ok(mintInfo, `mint ${i} exists`);
      assert.equal(mintInfo!.owner.toBase58(), TOKEN_PROGRAM_ID.toBase58());
      const mint = decodeMint(Buffer.from(mintInfo!.data));
      assert.equal(mint.decimals, 0);
      assert.equal(mint.supply, 1n);
      assert.equal(mint.mintAuthorityOption, 1);
      assert.equal(mint.mintAuthority.toBase58(), mintAuthorityPda.toBase58());
      assert.equal(mint.isInitialized, true);

      const ataInfo = await connection.getAccountInfo(atas[i]!);
      assert.ok(ataInfo, `ata ${i} exists`);
      assert.equal(ataInfo!.owner.toBase58(), TOKEN_PROGRAM_ID.toBase58());
      const token = decodeTokenAccount(Buffer.from(ataInfo!.data));
      assert.equal(token.mint.toBase58(), mints[i]!.toBase58());
      assert.equal(token.owner.toBase58(), owner.publicKey.toBase58());
      assert.equal(token.amount, 1n);
    }

    const walletTokens = await connection.getTokenAccountsByOwner(owner.publicKey, {
      programId: TOKEN_PROGRAM_ID,
    });
    const walletAtaKeys = walletTokens.value.map((t) => t.pubkey.toBase58());
    for (const a of atas) {
      assert.ok(walletAtaKeys.includes(a.toBase58()), "ATA visible in owner wallet");
    }
    const parsed = await connection.getParsedTokenAccountsByOwner(owner.publicKey, {
      programId: TOKEN_PROGRAM_ID,
    });
    for (const m of mints) {
      const row = parsed.value.find((t) => {
        const info = t.account.data as any;
        return info.parsed?.info?.mint === m.toBase58();
      });
      assert.ok(row, "parsed token account present");
      const info = (row!.account.data as any).parsed.info;
      assert.equal(info.tokenAmount.decimals, 0);
      assert.equal(info.tokenAmount.uiAmount, 1);
      assert.equal(info.tokenAmount.amount, "1");
    }

    const ev = (await txEvents(sig)).find((e) => e.name === "packClaimed");
    assert.ok(ev);
    assert.equal(num(ev.data.packId), Number(id));
    assert.equal(ev.data.owner.toBase58(), owner.publicKey.toBase58());
    assert.deepEqual(
      (ev.data.mints as any[]).map((m) => m.toBase58()),
      mints.map((m) => m.toBase58()),
    );

    // Double claim: rejected before any CPI; no new mints, no extra supply.
    await expectErr(
      "double claim",
      () => claimPack(owner, id),
      "InvalidPackStatus",
    );
    assert.equal(num((await fetchPackDraw(id)).status), PACK_STATUS.CLAIMED);
    assert.equal(num((await fetchCollection()).totalMinted), totalBefore + 3);
    for (let i = 0; i < 3; i++) {
      const mint = decodeMint(
        Buffer.from((await connection.getAccountInfo(mints[i]!))!.data),
      );
      assert.equal(mint.supply, 1n);
      const token = decodeTokenAccount(
        Buffer.from((await connection.getAccountInfo(atas[i]!))!.data),
      );
      assert.equal(token.amount, 1n);
    }
    const totalTokens = (
      await connection.getTokenAccountsByOwner(owner.publicKey, {
        programId: TOKEN_PROGRAM_ID,
      })
    ).value;
    const matchingDraw = totalTokens.filter((t) =>
      atas.some((a) => a.toBase58() === t.pubkey.toBase58()),
    );
    assert.equal(matchingDraw.length, 3);
    // The custom-odds pack drawn earlier is a distinct pack id and remains Drawn.
    assert.notEqual(customOddsDrawnPackId, id);
    assert.equal(num((await fetchPackDraw(customOddsDrawnPackId)).status), PACK_STATUS.DRAWN);
  });

  // -------------------------------------------------------------------------
  // Phase 8: cosmetics (PlayerProfile + equip)
  // -------------------------------------------------------------------------

  const PROFILE_SEED = Buffer.from("profile");
  const profilePdaFor = (wallet: PublicKey): PublicKey =>
    PublicKey.findProgramAddressSync([PROFILE_SEED, wallet.toBuffer()], programId)[0];
  const fetchProfile = (wallet: PublicKey): Promise<any> =>
    program.account.playerProfile.fetch(profilePdaFor(wallet));
  const equip = (
    owner: Keypair,
    packId: bigint | number,
    itemIndex: number,
    overrides: {
      packDraw?: PublicKey;
      mint?: PublicKey;
      ownerAta?: PublicKey;
      profileOwner?: PublicKey;
    } = {},
  ) => {
    const drawPda = overrides.packDraw ?? packDrawPdaFor(packId);
    const draw = packDrawPdaFor(packId);
    const mint = overrides.mint ?? itemMintPdaFor(draw, itemIndex);
    const ownerAta = overrides.ownerAta ?? ataFor(owner.publicKey, mint);
    return program.methods
      .equip(new BN(String(packId)), itemIndex)
      .accounts({
        owner: owner.publicKey,
        profile: profilePdaFor(overrides.profileOwner ?? owner.publicKey),
        packDraw: drawPda,
        mint,
        ownerAta,
        systemProgram: SystemProgram.programId,
      })
      .signers([owner])
      .rpc();
  };

  await test("equip verifies on-chain ownership, creates/reuses PlayerProfile and stores public cup + dice cosmetics", async () => {
    const owner = players[0];
    const other = players[1];
    // Find a claimed pack owned by `owner` that contains both a cup (slot 0) and a dice set (slot 1).
    let packId = 0n;
    let draw: any = null;
    for (let attempt = 0; attempt < 12; attempt++) {
      const id = BigInt(num((await fetchCollection()).nextPackId));
      await buyPack(owner, PACK_TYPE.STANDARD, id);
      await testDrawPack(id, randomness(100 + attempt));
      await claimPack(owner, id);
      const d = await fetchPackDraw(id);
      const slots = Array.from(d.items as any[]).map((it) => num(it.slot));
      if (slots.includes(0) && slots.includes(1)) {
        packId = id;
        draw = d;
        break;
      }
    }
    assert.ok(draw, "found a claimed pack with a cup and a dice set");
    const items = Array.from(draw.items as any[]).map((it) => ({
      slot: num(it.slot),
      rarity: num(it.rarity),
      seed: Array.from(it.seed as number[]).map((b) => num(b)),
      mint: itemMintPdaFor(packDrawPdaFor(packId), 0),
    }));
    const mints = [0, 1, 2].map((i) => itemMintPdaFor(packDrawPdaFor(packId), i));
    for (let i = 0; i < 3; i++) items[i]!.mint = mints[i]!;
    const cupIdx = items.findIndex((it) => it.slot === 0);
    const diceIdx = items.findIndex((it) => it.slot === 1);
    assert.ok(cupIdx >= 0 && diceIdx >= 0);

    assert.equal(await connection.getAccountInfo(profilePdaFor(owner.publicKey)), null);

    // Failure: an item from someone else's pack cannot be equipped by `other`.
    await expectErr(
      "equip another wallet's pack",
      () =>
        equip(other, packId, cupIdx, {
          mint: mints[cupIdx]!,
          ownerAta: ataFor(owner.publicKey, mints[cupIdx]!),
        }),
      "Unauthorized",
    );
    assert.equal(await connection.getAccountInfo(profilePdaFor(other.publicKey)), null);

    // Failure: wrong item index.
    await expectErr(
      "equip out-of-range item index",
      () => equip(owner, packId, 3, { mint: mints[0]!, ownerAta: ataFor(owner.publicKey, mints[0]!) }),
      "InvalidAssetAccount",
    );

    // Failure: mint account does not match PackDraw.mints[item_index].
    const wrongIdx = (cupIdx + 1) % 3;
    await expectErr(
      "equip mint mismatch",
      () =>
        equip(owner, packId, cupIdx, {
          mint: mints[wrongIdx]!,
          ownerAta: ataFor(owner.publicKey, mints[wrongIdx]!),
        }),
      "InvalidAssetAccount",
    );

    // Failure: canonical ATA belongs to a different mint (not the item's ATA).
    await expectErr(
      "equip wrong ATA",
      () =>
        equip(owner, packId, cupIdx, {
          mint: mints[cupIdx]!,
          ownerAta: ataFor(owner.publicKey, mints[wrongIdx]!),
        }),
      "InvalidAssetAccount",
    );

    // Failure: a Pending (unclaimed, not owned) pack cannot be equipped.
    const pendingId = BigInt(num((await fetchCollection()).nextPackId));
    await buyPack(owner, PACK_TYPE.STANDARD, pendingId);
    await expectErr(
      "equip pending pack",
      () =>
        equip(owner, pendingId, 0, {
          mint: mints[cupIdx]!,
          ownerAta: ataFor(owner.publicKey, mints[cupIdx]!),
        }),
      "InvalidPackStatus",
    );
    assert.equal(await connection.getAccountInfo(profilePdaFor(owner.publicKey)), null);

    // Happy path: equip the cup -> profile created via init_if_needed.
    const cupSig = await equip(owner, packId, cupIdx);
    const cupProfile = await fetchProfile(owner.publicKey);
    assert.equal(cupProfile.owner.toBase58(), owner.publicKey.toBase58());
    assert.equal(cupProfile.equippedCup.mint.toBase58(), mints[cupIdx]!.toBase58());
    assert.equal(num(cupProfile.equippedCup.rarity), items[cupIdx]!.rarity);
    assert.deepEqual(
      Array.from(cupProfile.equippedCup.seed as number[]).map((b) => num(b)),
      items[cupIdx]!.seed,
    );
    assert.equal(cupProfile.equippedDice, null);
    assert.ok(num(cupProfile.bump) > 0);
    const profileInfo = await connection.getAccountInfo(profilePdaFor(owner.publicKey));
    assert.equal(profileInfo!.data.length, 8 + 117);
    assert.equal(profileInfo!.owner.toBase58(), programId.toBase58());
    const cupEv = (await txEvents(cupSig)).find((e) => e.name === "cosmeticEquipped");
    assert.ok(cupEv);
    assert.equal(cupEv.data.owner.toBase58(), owner.publicKey.toBase58());
    assert.equal(num(cupEv.data.slot), 0);
    assert.equal(cupEv.data.mint.toBase58(), mints[cupIdx]!.toBase58());
    assert.equal(num(cupEv.data.rarity), items[cupIdx]!.rarity);
    assert.deepEqual(
      Array.from(cupEv.data.seed as number[]).map((b) => num(b)),
      items[cupIdx]!.seed,
    );

    // Happy path: equip the dice set -> same profile PDA reused, cup stays equipped.
    const diceSig = await equip(owner, packId, diceIdx);
    const both = await fetchProfile(owner.publicKey);
    assert.equal(both.equippedCup.mint.toBase58(), mints[cupIdx]!.toBase58());
    assert.equal(both.equippedDice.mint.toBase58(), mints[diceIdx]!.toBase58());
    assert.equal(num(both.equippedDice.rarity), items[diceIdx]!.rarity);
    assert.deepEqual(
      Array.from(both.equippedDice.seed as number[]).map((b) => num(b)),
      items[diceIdx]!.seed,
    );
    const diceEv = (await txEvents(diceSig)).find((e) => e.name === "cosmeticEquipped");
    assert.ok(diceEv);
    assert.equal(num(diceEv.data.slot), 1);
    assert.equal(diceEv.data.mint.toBase58(), mints[diceIdx]!.toBase58());
    // The profile is public: anyone can decode it (used by opponent + spectator views).
    assert.equal((await fetchProfile(owner.publicKey)).owner.toBase58(), owner.publicKey.toBase58());
    // Equipping never touches PackDraw or Collection counters (cosmetic only).
    assert.equal(num((await fetchPackDraw(packId)).status), PACK_STATUS.CLAIMED);
  });

  // -------------------------------------------------------------------------
  // Phase 9: marketplace (list_item, cancel_listing, buy_item + escrow/fees)
  // -------------------------------------------------------------------------

  const LISTING_SEED = Buffer.from("listing");
  const listingPdaFor = (mint: PublicKey): PublicKey =>
    PublicKey.findProgramAddressSync([LISTING_SEED, mint.toBuffer()], programId)[0];
  const fetchListing = (mint: PublicKey): Promise<any> =>
    program.account.listing.fetch(listingPdaFor(mint));

  const listItem = (
    seller: Keypair,
    packId: bigint | number,
    itemIndex: number,
    price: bigint | number,
    overrides: {
      mint?: PublicKey;
      sellerAta?: PublicKey;
      escrowAta?: PublicKey;
    } = {},
  ) => {
    const drawPda = packDrawPdaFor(packId);
    const mint = overrides.mint ?? itemMintPdaFor(drawPda, itemIndex);
    const listing = listingPdaFor(mint);
    const sellerAta = overrides.sellerAta ?? ataFor(seller.publicKey, mint);
    const escrowAta = overrides.escrowAta ?? ataFor(listing, mint);
    return program.methods
      .listItem(new BN(String(packId)), itemIndex, new BN(String(price)))
      .accounts({
        seller: seller.publicKey,
        config: configPda,
        packDraw: drawPda,
        mint,
        sellerAta,
        listing,
        escrowAta,
        tokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([seller])
      .rpc();
  };

  const cancelListing = (
    seller: Keypair,
    mint: PublicKey,
    overrides: { sellerAta?: PublicKey; escrowAta?: PublicKey } = {},
  ) => {
    const listing = listingPdaFor(mint);
    return program.methods
      .cancelListing()
      .accounts({
        seller: seller.publicKey,
        listing,
        mint,
        escrowAta: overrides.escrowAta ?? ataFor(listing, mint),
        sellerAta: overrides.sellerAta ?? ataFor(seller.publicKey, mint),
        tokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([seller])
      .rpc();
  };

  const buyItem = (
    buyer: Keypair,
    seller: PublicKey,
    mint: PublicKey,
    overrides: { treasuryPk?: PublicKey; buyerAta?: PublicKey; escrowAta?: PublicKey } = {},
  ) => {
    const listing = listingPdaFor(mint);
    return program.methods
      .buyItem()
      .accounts({
        buyer: buyer.publicKey,
        seller,
        config: configPda,
        treasury: overrides.treasuryPk ?? treasury.publicKey,
        listing,
        mint,
        escrowAta: overrides.escrowAta ?? ataFor(listing, mint),
        buyerAta: overrides.buyerAta ?? ataFor(buyer.publicKey, mint),
        tokenProgram: TOKEN_PROGRAM_ID,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([buyer])
      .rpc();
  };

  await test("marketplace lists into escrow, enforces bounds/ownership, cancels cleanly and settles atomic buy + fee + secondary equip", async () => {
    const seller = players[0];
    const buyer = players[2];
    const cfg = await getConfig();
    const minStake = BigInt(String(cfg.minStake));
    const maxStake = BigInt(String(cfg.maxStake));
    const feeBps = BigInt(num(cfg.feeBps));

    // Mint a fresh claimed pack for `seller` containing at least one cup (slot 0) or dice set.
    let packId = 0n;
    let draw: any = null;
    for (let attempt = 0; attempt < 12; attempt++) {
      const id = BigInt(num((await fetchCollection()).nextPackId));
      await buyPack(seller, PACK_TYPE.STANDARD, id);
      await testDrawPack(id, randomness(200 + attempt));
      await claimPack(seller, id);
      const d = await fetchPackDraw(id);
      const slots = Array.from(d.items as any[]).map((it) => num(it.slot));
      if (slots.includes(0) && slots.includes(1)) {
        packId = id;
        draw = d;
        break;
      }
    }
    assert.ok(draw);
    const drawPda = packDrawPdaFor(packId);
    const items = Array.from(draw.items as any[]);
    const itemIdx = items.findIndex((it) => num(it.slot) === 0);
    const mint = itemMintPdaFor(drawPda, itemIdx);
    const itemSpec = items[itemIdx]!;
    const sellerAta = ataFor(seller.publicKey, mint);
    const buyerAta = ataFor(buyer.publicKey, mint);
    const listingKey = listingPdaFor(mint);
    const escrowAta = ataFor(listingKey, mint);

    // Failure: buying an unlisted item fails before touching SOL or tokens.
    await expectErr(
      "buy unlisted item",
      () => buyItem(buyer, seller.publicKey, mint),
      "AccountNotInitialized",
    );

    // Failure: price below Config.min_stake (including 0) or above Config.max_stake.
    await expectErr(
      "list below min price",
      () => listItem(seller, packId, itemIdx, minStake - 1n),
      "InvalidListingPrice",
    );
    await expectErr(
      "list zero price",
      () => listItem(seller, packId, itemIdx, 0n),
      "InvalidListingPrice",
    );
    await expectErr(
      "list above max price",
      () => listItem(seller, packId, itemIdx, maxStake + 1n),
      "InvalidListingPrice",
    );

    // Failure: non-owner cannot list seller's item.
    await expectErr(
      "list by non-owner",
      () => listItem(buyer, packId, itemIdx, 10_000_000n, { sellerAta }),
      "Unauthorized",
    );

    // Happy path: list item into escrow.
    const price = 20_000_000n;
    const listSig = await listItem(seller, packId, itemIdx, price);
    const listing = await fetchListing(mint);
    assert.equal(listing.seller.toBase58(), seller.publicKey.toBase58());
    assert.equal(listing.mint.toBase58(), mint.toBase58());
    assert.equal(listing.escrowAta.toBase58(), escrowAta.toBase58());
    assert.equal(BigInt(String(listing.packId)), packId);
    assert.equal(num(listing.itemIndex), itemIdx);
    assert.equal(num(listing.slot), num(itemSpec.slot));
    assert.equal(num(listing.rarity), num(itemSpec.rarity));
    assert.equal(BigInt(String(listing.price)), price);
    assert.equal(Boolean(listing.active), true);

    // Token moved from seller ATA to escrow ATA.
    assert.equal(
      decodeTokenAccount(Buffer.from((await connection.getAccountInfo(sellerAta))!.data)).amount,
      0n,
    );
    assert.equal(
      decodeTokenAccount(Buffer.from((await connection.getAccountInfo(escrowAta))!.data)).amount,
      1n,
    );
    const listedEv = (await txEvents(listSig)).find((e) => e.name === "itemListed");
    assert.ok(listedEv);
    assert.equal(BigInt(String(listedEv.data.price)), price);

    // Invariant: a listed item cannot be equipped or listed again.
    await expectErr(
      "equip listed item",
      () => equip(seller, packId, itemIdx),
      "InvalidAssetAccount",
    );
    await expectErr(
      "list already-listed item",
      () => listItem(seller, packId, itemIdx, price),
      "already in use",
    );

    // Failure: non-seller cannot cancel.
    await expectErr(
      "cancel by non-seller",
      () => cancelListing(buyer, mint),
      "Unauthorized",
    );

    // Happy path: seller cancels -> token returns, escrow & listing closed.
    const cancelSig = await cancelListing(seller, mint);
    assert.equal(
      decodeTokenAccount(Buffer.from((await connection.getAccountInfo(sellerAta))!.data)).amount,
      1n,
    );
    assert.equal(await connection.getAccountInfo(escrowAta), null);
    assert.equal(await connection.getAccountInfo(listingKey), null);
    const cancelEv = (await txEvents(cancelSig)).find((e) => e.name === "listingCancelled");
    assert.ok(cancelEv);

    // Buying a cancelled (now unlisted) item fails.
    await expectErr(
      "buy cancelled listing",
      () => buyItem(buyer, seller.publicKey, mint),
      "AccountNotInitialized",
    );

    // Re-list the same item and verify buy guards + atomic purchase.
    await listItem(seller, packId, itemIdx, price);

    // Failure: seller cannot buy their own listing.
    await expectErr(
      "seller self-buy",
      () => buyItem(seller, seller.publicKey, mint),
      "SelfBuy",
    );

    // Failure: wrong treasury rejected.
    await expectErr(
      "buy with wrong treasury",
      () => buyItem(buyer, seller.publicKey, mint, { treasuryPk: buyer.publicKey }),
      "InvalidTreasury",
    );

    // Happy path: atomic purchase moves SOL (net to seller, fee to treasury) + token to buyer.
    const treasuryBefore = await connection.getBalance(treasury.publicKey);
    const sellerBefore = await connection.getBalance(seller.publicKey);
    const buyerBefore = await connection.getBalance(buyer.publicKey);
    const expectedFee = (price * feeBps) / 10_000n;
    const expectedSellerNet = price - expectedFee;

    const buySig = await buyItem(buyer, seller.publicKey, mint);

    const treasuryAfter = await connection.getBalance(treasury.publicKey);
    const sellerAfter = await connection.getBalance(seller.publicKey);
    const buyerAfter = await connection.getBalance(buyer.publicKey);

    assert.equal(BigInt(treasuryAfter - treasuryBefore), expectedFee);
    // Seller receives seller_lamports plus closed escrow_ata + listing PDA rent.
    assert.ok(BigInt(sellerAfter - sellerBefore) > expectedSellerNet);
    assert.ok(BigInt(buyerBefore - buyerAfter) >= price);

    assert.equal(
      decodeTokenAccount(Buffer.from((await connection.getAccountInfo(buyerAta))!.data)).amount,
      1n,
    );
    assert.equal(await connection.getAccountInfo(escrowAta), null);
    assert.equal(await connection.getAccountInfo(listingKey), null);

    const soldEv = (await txEvents(buySig)).find((e) => e.name === "itemSold");
    assert.ok(soldEv);
    assert.equal(soldEv.data.seller.toBase58(), seller.publicKey.toBase58());
    assert.equal(soldEv.data.buyer.toBase58(), buyer.publicKey.toBase58());
    assert.equal(BigInt(String(soldEv.data.price)), price);
    assert.equal(BigInt(String(soldEv.data.feeLamports)), expectedFee);
    assert.equal(BigInt(String(soldEv.data.sellerLamports)), expectedSellerNet);

    // Buying the already-sold listing again fails.
    await expectErr(
      "buy already-sold listing",
      () => buyItem(players[3], seller.publicKey, mint),
      "AccountNotInitialized",
    );

    // Buyer (secondary owner) can now equip the purchased item and re-list it!
    await equip(buyer, packId, itemIdx);
    const buyerProfile = await fetchProfile(buyer.publicKey);
    assert.equal(buyerProfile.equippedCup.mint.toBase58(), mint.toBase58());

    await listItem(buyer, packId, itemIdx, 25_000_000n);
    assert.equal((await fetchListing(mint)).seller.toBase58(), buyer.publicKey.toBase58());
    await cancelListing(buyer, mint);
    assert.equal(
      decodeTokenAccount(Buffer.from((await connection.getAccountInfo(buyerAta))!.data)).amount,
      1n,
    );
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length > 0) {
    for (const f of failures) console.error(`FAILED: ${f.name}`);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
