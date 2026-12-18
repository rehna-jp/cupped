// Spike D: VRF callback writes dice/salt to the private Hand on the TEE and a hash commitment
// to the public PublicRoll account. Pass: owner reads dice on TEE, opponent cannot, public
// commitment verifies against dice via SHA-256, PublicRoll is readable publicly.
//
// Docs: references/vrf.md (scoped VRF identity, ephemeral queue inside ER), references/delegation.md
// (PER ER-local permission + TEE auth), quickstart getAuthToken/?token=.

import crypto from "node:crypto";
import {
  BN,
  PublicKey,
  baseClient,
  baseConnection,
  loadMainWallet,
  loadOrCreateWallet,
  handPda,
  rollPda,
  TEE_FQDN,
  VALIDATOR_TEE,
  PROGRAM_ID,
  PROGRAMS,
  Connection,
  getTeeAuth,
  makeClient,
  waitFor,
  measure,
  errString,
  saveEvidence,
  fetchAccountData,
  rawRpc,
} from "./lib.ts";

function commitment(
  dice: number[],
  round: number,
  owner: PublicKey,
  salt: number[]
): string {
  // Mirrors Rust commitment(): sha256(dice[5] || round_le_u64 || owner_pubkey || salt[16])
  const buf = Buffer.concat([
    Buffer.from(dice),
    (() => {
      const b = Buffer.alloc(8);
      b.writeBigUInt64LE(BigInt(round));
      return b;
    })(),
    owner.toBuffer(),
    Buffer.from(salt),
  ]);
  return crypto.createHash("sha256").update(buf).digest("hex");
}

async function main() {
  const main = loadMainWallet();
  const opponent = loadOrCreateWallet("opponent");
  const base = baseClient(main);
  const hand = handPda(main.publicKey);
  const roll = rollPda(hand);
  const teeBase = TEE_FQDN.replace(/\/+$/, "");

  const evidence: any = {
    spike: "D",
    date: new Date().toISOString(),
    programId: PROGRAM_ID.toBase58(),
    owner: main.publicKey.toBase58(),
    opponent: opponent.publicKey.toBase58(),
    hand: hand.toBase58(),
    roll: roll.toBase58(),
    teeBase,
    validator: VALIDATOR_TEE.toBase58(),
    steps: [],
    tx: {},
  };
  const step = (name: string, data: any) => {
    evidence.steps.push({ name, at: new Date().toISOString(), ...data });
    console.log(`[spike-d] ${name}`, JSON.stringify(data));
  };

  // 1. Delegate PublicRoll to the TEE on base (Hand is already delegated from Spike C).
  const baseRollInfo = await baseConnection().getAccountInfo(roll);
  const baseRollOwner = baseRollInfo?.owner.toBase58();
  if (baseRollOwner !== PROGRAMS.delegation) {
    const r = await measure(() =>
      base.program.methods
        .delegateRoll()
        .accounts({ owner: main.publicKey, hand, validator: VALIDATOR_TEE })
        .rpc()
    );
    evidence.tx.delegateRoll = r.value;
    step("delegate_roll_base", { sig: r.value, ms: r.ms });
  } else {
    step("delegate_roll_base", { skipped: "already delegated on base" });
  }
  await waitFor(
    async () => {
      const info = await baseConnection().getAccountInfo(roll);
      return info && info.owner.toBase58() === PROGRAMS.delegation ? info : null;
    },
    { timeoutMs: 60_000, intervalMs: 1000, label: "base Roll owned by delegation program" }
  );
  const rollDelegationRecord = PublicKey.findProgramAddressSync(
    [Buffer.from("delegation"), roll.toBuffer()],
    new PublicKey(PROGRAMS.delegation)
  )[0];
  const rollDelRec = await baseConnection().getAccountInfo(rollDelegationRecord);
  const rollRecordAuthority = rollDelRec
    ? new PublicKey(rollDelRec.data.subarray(8, 40)).toBase58()
    : null;
  evidence.rollDelegationRecord = {
    pda: rollDelegationRecord.toBase58(),
    authority: rollRecordAuthority,
    authorityMatchesTeeValidator: rollRecordAuthority === VALIDATOR_TEE.toBase58(),
  };
  step("roll_delegated", evidence.rollDelegationRecord);

  // 2. Auth as owner on the TEE; wait for both accounts to be served by the TEE.
  const ownerAuth = await getTeeAuth(teeBase, main);
  const ownerTee = makeClient(new Connection(ownerAuth.endpoint, "confirmed"), main);
  await waitFor(
    async () => {
      const [hInfo, rInfo] = await Promise.all([
        ownerTee.connection.getAccountInfo(hand),
        ownerTee.connection.getAccountInfo(roll),
      ]);
      return (
        hInfo &&
        hInfo.owner.equals(PROGRAM_ID) &&
        rInfo &&
        rInfo.owner.equals(PROGRAM_ID)
      );
    },
    { timeoutMs: 60_000, intervalMs: 1000, label: "TEE serves Hand + Roll" }
  );
  const handBefore = await ownerTee.program.account.hand.fetch(hand);
  const rollBefore = await ownerTee.program.account.publicRoll.fetch(roll);
  evidence.before = {
    hand: {
      owner: handBefore.owner.toBase58(),
      dice: Array.from(handBefore.dice),
      round: handBefore.round.toString(),
      pendingNonce: handBefore.pendingNonce.toString(),
      fulfilledNonce: handBefore.fulfilledNonce.toString(),
    },
    roll: {
      hand: rollBefore.hand.toBase58(),
      owner: rollBefore.owner.toBase58(),
      round: rollBefore.round.toString(),
      diceHash: Buffer.from(rollBefore.diceHash).toString("hex"),
      fulfilledNonce: rollBefore.fulfilledNonce.toString(),
    },
  };
  step("before_request", evidence.before);

  // 3. Request a hand roll (VRF) from inside the TEE ER as the owner.
  const nonce = Number(handBefore.pendingNonce.toString()) + 1;
  const t0 = performance.now();
  const request = await measure(() =>
    ownerTee.program.methods
      .requestHandRoll(new BN(nonce))
      .accounts({ owner: main.publicKey, hand, roll })
      .rpc()
  );
  const requestConfirmedAt = Math.round(performance.now() - t0);
  evidence.tx.requestHandRoll = request.value;
  evidence.request = { nonce, sig: request.value, rpcMs: request.ms, confirmedAtMs: requestConfirmedAt };
  step("request_hand_roll_tee", evidence.request);

  // 4. Poll owner-authenticated Hand and public Roll on the TEE for the callback.
  let produced: { hand: any; roll: any } | null = null;
  let callbackDetectedMs = 0;
  try {
    produced = await waitFor(
      async () => {
        const h = await ownerTee.program.account.hand.fetch(hand);
        if (Number(h.fulfilledNonce.toString()) < nonce) return null;
        const r: any = await ownerTee.program.account.publicRoll.fetch(roll);
        callbackDetectedMs = Math.round(performance.now() - t0);
        return { hand: h, roll: r };
      },
      { timeoutMs: 90_000, intervalMs: 500, label: "VRF callback into private Hand" }
    );
  } catch (e) {
    evidence.callbackError = errString(e);
    // Capture any failed callback tx and state for evidence.
    try {
      const sigs = await rawRpc(teeBase, "getSignaturesForAddress", [hand.toBase58(), { limit: 10 }]);
      evidence.recentHandSigs = sigs.json?.result ?? null;
      evidence.recentRollSigs = (
        await rawRpc(teeBase, "getSignaturesForAddress", [roll.toBase58(), { limit: 10 }])
      ).json?.result ?? null;
    } catch {}
    try {
      const h = await ownerTee.program.account.hand.fetch(hand);
      evidence.afterTimeout = {
        pendingNonce: h.pendingNonce.toString(),
        fulfilledNonce: h.fulfilledNonce.toString(),
        round: h.round.toString(),
      };
    } catch {}
    saveEvidence("spike-d", evidence);
    throw e;
  }
  evidence.callbackDetectedMs = callbackDetectedMs;
  evidence.callbackLatencyAfterRequestConfirmMs = callbackDetectedMs - requestConfirmedAt;

  const handAfter = produced.hand;
  const rollAfter = produced.roll;
  const dice = Array.from(handAfter.dice) as number[];
  const salt = Array.from(handAfter.salt) as number[];
  const round = Number(handAfter.round.toString());
  const saltHex = Buffer.from(salt).toString("hex");
  const diceHashHex = Buffer.from(rollAfter.diceHash).toString("hex");
  const expectedCommitment = commitment(dice, round, main.publicKey, salt);

  evidence.after = {
    hand: {
      dice,
      saltHex,
      round,
      pendingNonce: handAfter.pendingNonce.toString(),
      fulfilledNonce: handAfter.fulfilledNonce.toString(),
    },
    roll: {
      hand: rollAfter.hand.toBase58(),
      owner: rollAfter.owner.toBase58(),
      round: rollAfter.round.toString(),
      diceHash: diceHashHex,
      fulfilledNonce: rollAfter.fulfilledNonce.toString(),
    },
    clientCommitment: expectedCommitment,
    commitmentMatchesRoll: expectedCommitment === diceHashHex,
  };
  step("vrf_fulfilled", {
    dice,
    round,
    saltHex,
    fulfilledNonce: handAfter.fulfilledNonce.toString(),
    diceHash: diceHashHex,
    commitmentMatchesRoll: evidence.after.commitmentMatchesRoll,
    latencyMs: callbackDetectedMs,
    latencyAfterRequestConfirmMs: evidence.callbackLatencyAfterRequestConfirmMs,
  });

  // 5. Inspect the request transaction logs on the TEE (owner-authenticated vs unauthenticated).
  // Note: on the TEE the VRF callback transaction is not exposed by getSignaturesForAddress under
  // Hand/Roll/VRF identity (owner sees only its own transactions); fulfillment is proven by state
  // (fulfilledNonce + dice + commitment). Unauthenticated getTransaction is redacted by the TEE.
  try {
    const reqAuth = await rawRpc(`${teeBase}?token=${encodeURIComponent(ownerAuth.token)}`, "getTransaction", [
      request.value,
      { maxSupportedTransactionVersion: 1, encoding: "json" },
    ]);
    const reqUnauth = await rawRpc(teeBase, "getTransaction", [
      request.value,
      { maxSupportedTransactionVersion: 1, encoding: "json" },
    ]);
    evidence.requestTxLogs = reqAuth.json?.result?.meta?.logMessages ?? null;
    evidence.requestTxVersion = reqAuth.json?.result?.version ?? null;
    evidence.requestTxReadback = {
      authenticated: {
        hasLogs: (reqAuth.json?.result?.meta?.logMessages ?? []).length > 0,
        numAccountKeys: reqAuth.json?.result?.transaction?.message?.accountKeys?.length ?? 0,
      },
      unauthenticated: {
        hasLogs: (reqUnauth.json?.result?.meta?.logMessages ?? []).length > 0,
        numAccountKeys: reqUnauth.json?.result?.transaction?.message?.accountKeys?.length ?? 0,
        logs: reqUnauth.json?.result?.meta?.logMessages ?? null,
      },
    };
    const logsJoined = (evidence.requestTxLogs ?? []).join("\n").toLowerCase();
    const diceHex = Buffer.from(dice).toString("hex");
    evidence.requestLogsLeakCheck = {
      diceHexPresent: logsJoined.includes(diceHex),
      saltHexPresent: logsJoined.includes(saltHex),
      diceArrayPresent: logsJoined.includes(JSON.stringify(dice)),
    };
    const rollSigsRes = await rawRpc(`${teeBase}?token=${encodeURIComponent(ownerAuth.token)}`, "getSignaturesForAddress", [
      roll.toBase58(),
      { limit: 20 },
    ]);
    const handSigsRes = await rawRpc(`${teeBase}?token=${encodeURIComponent(ownerAuth.token)}`, "getSignaturesForAddress", [
      hand.toBase58(),
      { limit: 20 },
    ]);
    evidence.recentRollSigs = (rollSigsRes.json?.result ?? []).map((s: any) => ({
      signature: s.signature,
      slot: s.slot,
      err: s.err,
      blockTime: s.blockTime,
    }));
    evidence.recentHandSigs = (handSigsRes.json?.result ?? []).map((s: any) => ({
      signature: s.signature,
      slot: s.slot,
      err: s.err,
      blockTime: s.blockTime,
    }));
    evidence.callbackTxNote =
      "TEE RPC does not expose the VRF callback tx in getSignaturesForAddress for Hand/Roll/VRF identity; fulfillment is proven by fulfilledNonce=1, new dice/salt on private Hand (owner auth), and matching public commitment on PublicRoll.";
  } catch (e) {
    evidence.requestTxErr = errString(e);
  }
  step("request_tx", {
    logs: evidence.requestTxLogs,
    readback: evidence.requestTxReadback,
    leakCheck: evidence.requestLogsLeakCheck,
  });

  // 6. Visibility checks after callback:
  // PublicRoll must be readable by opponent and unauthenticated; Hand must remain owner-only.
  const oppAuth = await getTeeAuth(teeBase, opponent);
  const oppUrl = `${teeBase}?token=${encodeURIComponent(oppAuth.token)}`;
  const [oppHandRaw, oppRollRaw, unauthHandRaw, unauthRollRaw] = await Promise.all([
    rawRpc(oppUrl, "getAccountInfo", [hand.toBase58(), { encoding: "base64", commitment: "confirmed" }]),
    rawRpc(oppUrl, "getAccountInfo", [roll.toBase58(), { encoding: "base64", commitment: "confirmed" }]),
    rawRpc(teeBase, "getAccountInfo", [hand.toBase58(), { encoding: "base64", commitment: "confirmed" }]),
    rawRpc(teeBase, "getAccountInfo", [roll.toBase58(), { encoding: "base64", commitment: "confirmed" }]),
  ]);
  let opponentRollDecoded: any = null;
  if (oppRollRaw.json?.result?.value?.data?.[0]) {
    try {
      const oppTee = makeClient(new Connection(oppUrl, "confirmed"), opponent);
      const r: any = await oppTee.program.account.publicRoll.fetch(roll);
      opponentRollDecoded = {
        owner: r.owner.toBase58(),
        hand: r.hand.toBase58(),
        round: r.round.toString(),
        diceHash: Buffer.from(r.diceHash).toString("hex"),
        fulfilledNonce: r.fulfilledNonce.toString(),
      };
    } catch (e) {
      opponentRollDecoded = { error: errString(e).slice(0, 300) };
    }
  }
  let unauthRollDecoded: any = null;
  if (unauthRollRaw.json?.result?.value?.data?.[0]) {
    try {
      const unauthTee = makeClient(new Connection(teeBase, "confirmed"), main);
      const r: any = await unauthTee.program.account.publicRoll.fetch(roll);
      unauthRollDecoded = {
        owner: r.owner.toBase58(),
        hand: r.hand.toBase58(),
        round: r.round.toString(),
        diceHash: Buffer.from(r.diceHash).toString("hex"),
        fulfilledNonce: r.fulfilledNonce.toString(),
      };
    } catch (e) {
      unauthRollDecoded = { error: errString(e).slice(0, 300) };
    }
  }
  evidence.visibilityAfter = {
    opponentReadHand: {
      httpStatus: oppHandRaw.httpStatus,
      hasValue: !!oppHandRaw.json?.result?.value,
      error: oppHandRaw.json?.error ?? null,
    },
    opponentReadRoll: {
      httpStatus: oppRollRaw.httpStatus,
      hasValue: !!oppRollRaw.json?.result?.value,
      decoded: opponentRollDecoded,
    },
    unauthReadHand: {
      httpStatus: unauthHandRaw.httpStatus,
      hasValue: !!unauthHandRaw.json?.result?.value,
      error: unauthHandRaw.json?.error ?? null,
    },
    unauthReadRoll: {
      httpStatus: unauthRollRaw.httpStatus,
      hasValue: !!unauthRollRaw.json?.result?.value,
      decoded: unauthRollDecoded,
    },
  };
  step("visibility_after", evidence.visibilityAfter);

  // 7. Commit ONLY the public PublicRoll to base (never commit/undelegate Hand while it holds dice)
  // and verify the commitment is visible on base while base Hand stays clean.
  const commit = await measure(() =>
    ownerTee.program.methods
      .commitRoll()
      .accounts({ payer: main.publicKey, hand, roll })
      .rpc()
  );
  evidence.tx.commitRoll = commit.value;
  evidence.commit = { erSig: commit.value, ms: commit.ms };
  let baseSig: string | null = null;
  let baseErr: string | null = null;
  try {
    const { GetCommitmentSignature } = await import("./lib.ts");
    baseSig = await GetCommitmentSignature(commit.value, ownerTee.connection);
    await waitFor(
      async () => {
        const st = await baseConnection().getSignatureStatus(baseSig!, {
          searchTransactionHistory: true,
        });
        return (
          st?.value?.confirmationStatus === "confirmed" ||
          st?.value?.confirmationStatus === "finalized"
        );
      },
      { timeoutMs: 60_000, intervalMs: 1000, label: "commitRoll base signature confirmed" }
    );
  } catch (e) {
    baseErr = errString(e);
  }
  evidence.commit.baseSig = baseSig;
  evidence.commit.baseErr = baseErr;
  step("commit_roll", { erSig: commit.value, ms: commit.ms, baseSig, baseErr });

  const baseRoll = await fetchAccountData(baseConnection(), roll);
  let baseRollDecoded: any = null;
  try {
    const info = await baseConnection().getAccountInfo(roll);
    if (info) {
      const r = (base.program as any).coder.accounts.decode("publicRoll", info.data);
      baseRollDecoded = {
        hand: r.hand.toBase58(),
        owner: r.owner.toBase58(),
        round: r.round.toString(),
        diceHash: Buffer.from(r.diceHash).toString("hex"),
        fulfilledNonce: r.fulfilledNonce.toString(),
      };
    }
  } catch (e) {
    evidence.baseRollDecodeErr = errString(e);
  }
  const baseHandInfo = await baseConnection().getAccountInfo(hand);
  const baseHandHex = baseHandInfo ? Buffer.from(baseHandInfo.data).toString("hex") : null;
  evidence.baseAfterCommitRoll = {
    roll: baseRollDecoded,
    rollOwnerOnBase: baseRoll?.owner ?? null,
    rollAccount: baseRoll ? { dataLen: baseRoll.dataLen, dataHexPrefix: baseRoll.dataHexPrefix } : null,
    baseRollMatchesTee: baseRollDecoded?.diceHash === diceHashHex,
    hand: {
      owner: baseHandInfo?.owner.toBase58() ?? null,
      containsDiceSequence: baseHandHex ? baseHandHex.includes(Buffer.from(dice).toString("hex")) : null,
      containsSaltSequence: baseHandHex ? baseHandHex.includes(saltHex) : null,
    },
  };
  step("base_after_commit_roll", evidence.baseAfterCommitRoll);

  // Pass criteria.
  const ownerReadsDice =
    Array.isArray(dice) &&
    dice.length === 5 &&
    dice.every((d) => d >= 1 && d <= 6) &&
    salt.length === 16 &&
    Number(handAfter.fulfilledNonce.toString()) === nonce &&
    Number(rollAfter.fulfilledNonce.toString()) === nonce;
  const opponentDenied = !evidence.visibilityAfter.opponentReadHand.hasValue;
  const unauthDenied = !evidence.visibilityAfter.unauthReadHand.hasValue;
  const rollPublic =
    !!evidence.visibilityAfter.opponentReadRoll.hasValue &&
    !!evidence.visibilityAfter.unauthReadRoll.hasValue &&
    opponentRollDecoded?.diceHash === diceHashHex;
  const commitmentOk =
    expectedCommitment === diceHashHex &&
    evidence.baseAfterCommitRoll.baseRollMatchesTee === true;
  const noLogLeak = !(
    evidence.requestLogsLeakCheck?.diceHexPresent ||
    evidence.requestLogsLeakCheck?.saltHexPresent ||
    evidence.requestLogsLeakCheck?.diceArrayPresent
  );
  const baseHandClean = !evidence.baseAfterCommitRoll.hand.containsDiceSequence &&
    !evidence.baseAfterCommitRoll.hand.containsSaltSequence;
  evidence.passChecks = {
    ownerReadsDice,
    opponentDenied,
    unauthDenied,
    rollPublic,
    commitmentOk,
    noLogLeak,
    baseHandClean,
  };
  evidence.pass = Object.values(evidence.passChecks).every(Boolean);
  step("result", { passChecks: evidence.passChecks, pass: evidence.pass });

  saveEvidence("spike-d", evidence);
  if (!evidence.pass) throw new Error(`Spike D failed: ${JSON.stringify(evidence.passChecks)}`);
}

main().catch((e) => {
  console.error("[spike-d] ERROR", e);
  process.exit(1);
});
