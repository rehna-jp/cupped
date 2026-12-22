// Phase 12: standalone CLI fairness verifier for any devnet match or pack draw.
// Reads only public devnet accounts (no wallet/TEE token required) and verifies:
//   - Match showdown counts, actual count, winner logic, Vault math, scrubbed base Hands
//   - PackDraw VRF randomness -> @cupped/rules item derivation against on-chain PackConfig
// Usage:
//   npm run verify:fairness -- --match 21 --pack 17
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import { BPS_DENOMINATOR, PACK_SIZE, SEED_BYTES, bytesToHex, concatBytes, hexToBytes, sha256, u32LeFromBytes, utf8 } from "@cupped/rules";
import {
  PROGRAM_ID,
  decodeAccount,
  handPda,
  matchPda,
  normalizeMatch,
  normalizePackConfig,
  normalizePackDraw,
  normalizeVault,
  packConfigPda,
  packDrawPda,
  vaultPda,
  type RawMatch,
  type RawVault,
} from "@cupped/sdk";
import { baseRpcUrl, makeConnection } from "./lib/devnet.ts";

function argVal(flag: string): string | null {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < process.argv.length) return process.argv[idx + 1]!;
  return null;
}

async function verifyMatch(matchId: string) {
  const connection = makeConnection(baseRpcUrl());
  const mPda = matchPda(matchId);
  const vPda = vaultPda(mPda);
  const [mInfo, vInfo] = await Promise.all([
    connection.getAccountInfo(mPda, "confirmed"),
    connection.getAccountInfo(vPda, "confirmed"),
  ]);
  assert.ok(mInfo && mInfo.data.length >= 8, `Match #${matchId} not found`);
  const match = normalizeMatch(decodeAccount<RawMatch>("Match", Buffer.from(mInfo.data)));
  const vault = vInfo && vInfo.data.length >= 8
    ? normalizeVault(decodeAccount<RawVault>("Vault", Buffer.from(vInfo.data)))
    : null;

  if (match.lastRevealRound > 0) {
    const counts = [0, 0, 0, 0, 0, 0];
    for (let s = 0; s < match.playerCount; s++) {
      for (const d of match.revealedDice[s] ?? []) {
        if (d >= 1 && d <= 6) counts[d - 1]! += 1;
      }
    }
    assert.deepEqual(match.revealedCounts.slice(0, 6), counts, "revealedCounts matches revealedDice");
    const faceCount = counts[match.lastBidFace - 1] ?? 0;
    assert.equal(match.lastActualCount, faceCount, "lastActualCount matches bid face count");
    assert.equal(match.lastBidderWins, faceCount >= match.lastBidQty, "lastBidderWins matches rules");
  }

  if (vault?.settled) {
    const pot = BigInt(match.stake) * BigInt(match.playerCount);
    assert.equal(BigInt(vault.totalDeposited), pot, "Vault.totalDeposited == pot");
    assert.equal(BigInt(vault.totalPaidOut), pot, "Vault.totalPaidOut == pot");

    const handInfos = await connection.getMultipleAccountsInfo(
      Array.from({ length: match.playerCount }, (_, seat) => handPda(mPda, seat)),
      "confirmed",
    );
    handInfos.forEach((hi, seat) => {
      assert.ok(hi && hi.owner.toBase58() === PROGRAM_ID.toBase58(), `Hand ${seat} returned to program`);
      const h: any = decodeAccount("Hand", Buffer.from(hi.data));
      assert.equal(Number(h.round), 0, `Hand ${seat} round scrubbed`);
      assert.deepEqual(Array.from(h.dice, Number), [0, 0, 0, 0, 0], `Hand ${seat} dice scrubbed`);
      assert.ok(Array.from(h.salt, Number).every((b) => b === 0), `Hand ${seat} salt scrubbed`);
    });
  }

  console.log(`[verify:fairness] Match #${matchId} OK (round=${match.round}, vrfNonce=${match.vrfNonce}, settled=${Boolean(vault?.settled)})`);
}

async function verifyPack(packId: string) {
  const connection = makeConnection(baseRpcUrl());
  const [pInfo, pcInfo] = await Promise.all([
    connection.getAccountInfo(packDrawPda(packId), "confirmed"),
    connection.getAccountInfo(packConfigPda(), "confirmed"),
  ]);
  assert.ok(pInfo && pInfo.data.length >= 8, `Pack #${packId} not found`);
  assert.ok(pcInfo && pcInfo.data.length >= 8, "PackConfig not found");
  const pack = normalizePackDraw(decodeAccount("PackDraw", Buffer.from(pInfo.data)));
  const pc = normalizePackConfig(decodeAccount("PackConfig", Buffer.from(pcInfo.data)));

  const random = hexToBytes(pack.randomness);
  const domain = utf8("cupped-item-v2");
  const odds = pc.odds[pack.packType]!;
  for (let i = 0; i < PACK_SIZE; i++) {
    const h = sha256(concatBytes(random, domain, Uint8Array.of(pack.packType, i)));
    const roll = u32LeFromBytes(h, 0) % BPS_DENOMINATOR;
    let cum = 0;
    let rarity = 0;
    for (let r = 0; r < 4; r++) {
      cum += odds[i]![r]!;
      if (roll < cum) {
        rarity = r;
        break;
      }
    }
    const slot = h[12]! % 2;
    const seed = bytesToHex(h.subarray(4, 4 + SEED_BYTES));
    assert.equal(pack.items[i]!.rarity, rarity, `Pack #${packId} slot ${i} rarity`);
    assert.equal(pack.items[i]!.slot, slot, `Pack #${packId} slot ${i} item slot`);
    assert.equal(pack.items[i]!.seed, seed, `Pack #${packId} slot ${i} seed`);
  }
  console.log(`[verify:fairness] Pack #${packId} OK (vrfNonce=${pack.vrfNonce}, randomness=${pack.randomness.slice(0, 16)}...)`);
}

async function main() {
  const matchId = argVal("--match") ?? "21";
  const packId = argVal("--pack") ?? "17";
  await verifyMatch(matchId);
  await verifyPack(packId);
}

main().catch((e) => {
  console.error("[verify:fairness] FAILED:", e);
  process.exit(1);
});
