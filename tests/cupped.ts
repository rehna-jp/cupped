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
import fs from "node:fs";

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
const MATCH_SIZE = 527;
const VAULT_SIZE = 267;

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

function matchPdaFor(id: bigint | number): PublicKey {
  return PublicKey.findProgramAddressSync([MATCH_SEED, u64Le(id)], programId)[0];
}

function vaultPdaFor(matchPda: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [VAULT_SEED, matchPda.toBuffer()],
    programId,
  )[0];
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
