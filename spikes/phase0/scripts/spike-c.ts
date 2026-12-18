// Spike C: create an account on the Private ER (TEE) readable only by its owner.
// Follows the MagicBlock Dev Skill PER pattern:
// - references/delegation.md "Private Ephemeral Rollups (PER): ER-local permissions":
//   delegate only the data PDA to the TEE validator, create the EphemeralPermission on the ER,
//   flip it private with the owner as the only member (TX_LOGS_FLAG | TX_MESSAGE_FLAG | TX_BALANCES_FLAG).
// - references/typescript-setup.md / quickstart: getAuthToken + ?token= connection.
// Pass: owner reads it, a second wallet and an unauthenticated read fail, base layer has no dice/salt.

import {
  BN,
  PublicKey,
  baseClient,
  baseConnection,
  loadMainWallet,
  loadOrCreateWallet,
  ensureLamports,
  handPda,
  rollPda,
  permissionPdaFromAccount,
  teeClient,
  makeClient,
  TEE_FQDN,
  Connection,
  getTeeAuth,
  VALIDATOR_TEE,
  PROGRAM_ID,
  ROUTER_ENDPOINT,
  PROGRAMS,
  waitForDelegated,
  waitFor,
  getRouterStatus,
  measure,
  errString,
  saveEvidence,
  fetchAccountData,
  rawRpc,
  sleep,
  LAMPORTS_PER_SOL,
  loadIdl,
} from "./lib.ts";

async function main() {
  const main = loadMainWallet();
  const opponent = loadOrCreateWallet("opponent");
  const base = baseClient(main);

  const hand = handPda(main.publicKey);
  const roll = rollPda(hand);
  const permission = permissionPdaFromAccount(hand);

  const evidence: any = {
    spike: "C",
    date: new Date().toISOString(),
    programId: PROGRAM_ID.toBase58(),
    owner: main.publicKey.toBase58(),
    opponent: opponent.publicKey.toBase58(),
    hand: hand.toBase58(),
    roll: roll.toBase58(),
    permission: permission.toBase58(),
    validator: VALIDATOR_TEE.toBase58(),
    steps: [],
    tx: {},
  };
  const step = (name: string, data: any) => {
    evidence.steps.push({ name, at: new Date().toISOString(), ...data });
    console.log(`[spike-c] ${name}`, JSON.stringify(data));
  };

  // Fund opponent so it can transact in later spikes (and pay TEE auth if ever needed).
  const oppFunding = await ensureLamports(
    baseConnection(),
    main,
    opponent.publicKey,
    Math.round(0.2 * LAMPORTS_PER_SOL)
  );
  if (oppFunding) step("fund_opponent", { sig: oppFunding });
  evidence.opponentBalance = await baseConnection().getBalance(opponent.publicKey);

  // 1. Base layer: init Hand (+ PublicRoll for Spike D), then delegate ONLY the Hand to the TEE.
  let handInfo = await baseConnection().getAccountInfo(hand);
  if (!handInfo) {
    const r = await measure(() =>
      base.program.methods.initHand().accounts({ owner: main.publicKey }).rpc()
    );
    evidence.tx.initHand = r.value;
    step("init_hand_base", { sig: r.value, ms: r.ms });
  } else {
    step("init_hand_base", { skipped: "already exists" });
  }

  const rollInfo = await baseConnection().getAccountInfo(roll);
  if (!rollInfo) {
    const r = await measure(() =>
      base.program.methods.initRoll().accounts({ owner: main.publicKey }).rpc()
    );
    evidence.tx.initRoll = r.value;
    step("init_roll_base", { sig: r.value, ms: r.ms });
  } else {
    step("init_roll_base", { skipped: "already exists" });
  }

  let baseHandInfo = await baseConnection().getAccountInfo(hand);
  let baseHandOwner = baseHandInfo?.owner.toBase58();
  let routerStatus: any = null;
  let routerError: string | null = null;
  try {
    routerStatus = await getRouterStatus(hand);
  } catch (e) {
    // With TEE delegations on 2026-12-18 the devnet router rejects status with -32604
    // "account has been delegated to unknown ER node: <TEE validator>"; getRoutes does not list TEE.
    routerError = errString(e);
  }
  if (baseHandOwner !== PROGRAMS.delegation) {
    const r = await measure(() =>
      base.program.methods
        .delegateHand()
        .accounts({ owner: main.publicKey, validator: VALIDATOR_TEE })
        .rpc()
    );
    evidence.tx.delegateHand = r.value;
    step("delegate_hand_base", { sig: r.value, ms: r.ms });
  } else {
    step("delegate_hand_base", { skipped: "already delegated on base" });
  }
  await waitFor(
    async () => {
      const info = await baseConnection().getAccountInfo(hand);
      return info && info.owner.toBase58() === PROGRAMS.delegation ? info : null;
    },
    { timeoutMs: 60_000, intervalMs: 1000, label: "base Hand owned by delegation program" }
  );
  evidence.baseHandAfterDelegate = await fetchAccountData(baseConnection(), hand);

  // Router does not know the TEE validator, so resolve the TEE endpoint directly from the
  // documented devnet TEE fqdn (references/resources.md) and verify the delegation record authority.
  const teeBase = TEE_FQDN.replace(/\/+$/, "");
  evidence.teeBase = teeBase;
  evidence.routerStatus = routerStatus;
  evidence.routerError = routerError;
  try {
    const routes = await fetch(ROUTER_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getRoutes", params: [] }),
    }).then((r) => r.json());
    evidence.routerRoutes = routes;
  } catch (e) {
    evidence.routerRoutesError = errString(e);
  }
  const delegationRecordPda = PublicKey.findProgramAddressSync(
    [Buffer.from("delegation"), hand.toBuffer()],
    new PublicKey(PROGRAMS.delegation)
  )[0];
  const delegationRecord = await baseConnection().getAccountInfo(delegationRecordPda);
  const recordHex = delegationRecord ? Buffer.from(delegationRecord.data).toString("hex") : null;
  let recordAuthority: string | null = null;
  try {
    recordAuthority = delegationRecord
      ? new PublicKey(delegationRecord.data.subarray(8, 40)).toBase58()
      : null;
  } catch {}
  evidence.delegationRecord = {
    pda: delegationRecordPda.toBase58(),
    dataLen: delegationRecord?.data.length ?? null,
    authority: recordAuthority,
    authorityMatchesTeeValidator: recordAuthority === VALIDATOR_TEE.toBase58(),
    hexPrefix: recordHex?.slice(0, 160) ?? null,
  };
  step("hand_delegated", {
    teeBase,
    baseOwner: evidence.baseHandAfterDelegate?.owner,
    delegationRecordAuthority: recordAuthority,
    routerError: routerError ? routerError.slice(0, 180) : null,
  });

  // 2. Authenticate owner + opponent against the TEE.
  const ownerAuth = await getTeeAuth(teeBase, main);
  evidence.ownerAuth = {
    endpoint: ownerAuth.endpoint.replace(/token=[^&]+/, "token=<redacted>"),
    expiresAt: ownerAuth.expiresAt,
    tokenPrefix: ownerAuth.token.slice(0, 12),
  };
  const ownerTee = makeClient(new Connection(ownerAuth.endpoint, "confirmed"), main);

  // Wait for the delegated Hand to be served by the TEE.
  await waitFor(
    async () => {
      const info = await ownerTee.connection.getAccountInfo(hand);
      return info && info.owner.equals(PROGRAM_ID) ? info : null;
    },
    { timeoutMs: 60_000, intervalMs: 1000, label: "TEE Hand account visible" }
  );
  const handOnTeeBefore = await ownerTee.program.account.hand.fetch(hand);
  step("tee_hand_visible", {
    owner: handOnTeeBefore.owner.toBase58(),
    dice: Array.from(handOnTeeBefore.dice),
    round: handOnTeeBefore.round.toString(),
  });

  // 3. Create ER-local EphemeralPermission on the TEE (starts public), then flip private.
  const initPerm = await measure(() =>
    ownerTee.program.methods.initHandPermission().accounts({ owner: main.publicKey }).rpc()
  );
  evidence.tx.initHandPermission = initPerm.value;
  step("init_hand_permission_tee", { sig: initPerm.value, ms: initPerm.ms });

  const permissionInfo = await ownerTee.connection.getAccountInfo(permission);
  evidence.permissionOnTee = permissionInfo
    ? {
        owner: permissionInfo.owner.toBase58(),
        lamports: permissionInfo.lamports,
        dataLen: permissionInfo.data.length,
        dataHexPrefix: permissionInfo.data.subarray(0, 96).toString("hex"),
      }
    : null;
  step("permission_account_on_tee", evidence.permissionOnTee);

  // 3a. While still public (is_private=false), the opponent should be able to read the Hand.
  const oppPublicAuth = await getTeeAuth(teeBase, opponent);
  const publicReadByOpp = await rawRpc(`${teeBase}?token=${encodeURIComponent(oppPublicAuth.token)}`, "getAccountInfo", [
    hand.toBase58(),
    { encoding: "base64", commitment: "confirmed" },
  ]);
  evidence.publicReadByOpponent = {
    httpStatus: publicReadByOpp.httpStatus,
    hasValue: !!publicReadByOpp.json?.result?.value,
    error: publicReadByOpp.json?.error ?? null,
  };
  step("public_read_by_opponent_before_privacy", evidence.publicReadByOpponent);

  // 3b. Flip privacy on (owner is the sole member with read flags).
  const setPrivate = await measure(() =>
    ownerTee.program.methods
      .setHandPrivacy(true)
      .accounts({ owner: main.publicKey })
      .rpc()
  );
  evidence.tx.setHandPrivacy = setPrivate.value;
  step("set_hand_privacy_true", { sig: setPrivate.value, ms: setPrivate.ms });

  // 4. Owner writes secret dice/salt into the private Hand on the TEE.
  const dice = [2, 5, 1, 6, 3];
  const round = 1;
  const saltHex = "00112233445566778899aabbccddeeff";
  const salt = Array.from(Buffer.from(saltHex, "hex"));
  const write = await measure(() =>
    ownerTee.program.methods
      .writeHandDice(dice, new BN(round), salt)
      .accounts({ owner: main.publicKey })
      .rpc()
  );
  evidence.tx.writeHandDice = write.value;
  evidence.written = { dice, round, saltHex };
  step("write_hand_dice_tee", { sig: write.value, ms: write.ms });

  // 5. Owner (authenticated member) reads the Hand.
  const ownerHand = await ownerTee.program.account.hand.fetch(hand);
  evidence.ownerRead = {
    success: true,
    hand: {
      owner: ownerHand.owner.toBase58(),
      dice: Array.from(ownerHand.dice),
      saltHex: Buffer.from(ownerHand.salt).toString("hex"),
      round: ownerHand.round.toString(),
      pendingNonce: ownerHand.pendingNonce.toString(),
      fulfilledNonce: ownerHand.fulfilledNonce.toString(),
    },
  };
  step("owner_read_tee", evidence.ownerRead);

  // 6. Negative checks: second wallet (authenticated) and unauthenticated reads must fail.
  // Refresh opponent token (same wallet; owner and opponent tokens are distinct identities).
  const oppAuth = await getTeeAuth(teeBase, opponent);
  evidence.tokensDiffer = oppAuth.token !== ownerAuth.token;

  const oppRaw = await rawRpc(`${teeBase}?token=${encodeURIComponent(oppAuth.token)}`, "getAccountInfo", [
    hand.toBase58(),
    { encoding: "base64", commitment: "confirmed" },
  ]);
  evidence.opponentRead = {
    httpStatus: oppRaw.httpStatus,
    result: oppRaw.json?.result ?? null,
    error: oppRaw.json?.error ?? null,
    textPrefix: oppRaw.text.slice(0, 400),
  };
  let oppAnchorResult: any = null;
  try {
    const oppTee = makeClient(new Connection(`${teeBase}?token=${encodeURIComponent(oppAuth.token)}`, "confirmed"), opponent);
    const h: any = await oppTee.program.account.hand.fetch(hand);
    oppAnchorResult = { success: true, dice: Array.from(h.dice), saltHex: Buffer.from(h.salt).toString("hex") };
  } catch (e) {
    oppAnchorResult = { success: false, error: errString(e).slice(0, 500) };
  }
  evidence.opponentAnchorFetch = oppAnchorResult;
  step("opponent_read_tee", {
    httpStatus: evidence.opponentRead.httpStatus,
    hasValue: !!evidence.opponentRead.result?.value,
    error: evidence.opponentRead.error,
    anchor: oppAnchorResult.success,
  });

  const unauthRaw = await rawRpc(teeBase, "getAccountInfo", [
    hand.toBase58(),
    { encoding: "base64", commitment: "confirmed" },
  ]);
  evidence.unauthRead = {
    httpStatus: unauthRaw.httpStatus,
    result: unauthRaw.json?.result ?? null,
    error: unauthRaw.json?.error ?? null,
    textPrefix: unauthRaw.text.slice(0, 400),
  };
  step("unauth_read_tee", {
    httpStatus: evidence.unauthRead.httpStatus,
    hasValue: !!evidence.unauthRead.result?.value,
    error: evidence.unauthRead.error,
  });

  // Also check an authenticated non-member transaction is rejected? (read requirement only here.)

  // 7. Base-layer Hand must NOT contain the secret dice/salt while on the TEE.
  const baseInfo = await baseConnection().getAccountInfo(hand);
  let decodedBase: any = null;
  try {
    if (baseInfo) {
      const coder = (base.program as any).coder;
      const h = coder.accounts.decode("hand", baseInfo.data);
      decodedBase = {
        owner: h.owner.toBase58(),
        dice: Array.from(h.dice),
        saltHex: Buffer.from(h.salt).toString("hex"),
        round: h.round.toString(),
        pendingNonce: h.pendingNonce.toString(),
        fulfilledNonce: h.fulfilledNonce.toString(),
      };
    }
  } catch (e) {
    evidence.baseDecodeErr = errString(e);
  }
  const baseDataHex = baseInfo ? Buffer.from(baseInfo.data).toString("hex") : null;
  const baseHasDicePattern = baseDataHex ? baseDataHex.includes(Buffer.from(dice).toString("hex")) : null;
  const baseHasSaltPattern = baseDataHex ? baseDataHex.includes(saltHex) : null;
  evidence.baseHand = {
    owner: baseInfo?.owner.toBase58() ?? null,
    dataLen: baseInfo?.data.length ?? null,
    dataHex: baseDataHex,
    decoded: decodedBase,
    containsDiceSequence: baseHasDicePattern,
    containsSaltSequence: baseHasSaltPattern,
  };
  step("base_layer_hand", {
    owner: evidence.baseHand.owner,
    decoded: decodedBase,
    containsDiceSequence: baseHasDicePattern,
    containsSaltSequence: baseHasSaltPattern,
  });

  // ER-local permission must not exist on base (new PER flow: no base permission account).
  const basePermission = await baseConnection().getAccountInfo(permission);
  evidence.basePermissionAccount = basePermission
    ? { owner: basePermission.owner.toBase58(), dataLen: basePermission.data.length }
    : null;

  // Owner read again after negative checks.
  const ownerHandAgain = await ownerTee.program.account.hand.fetch(hand);
  evidence.ownerReadAfter = {
    dice: Array.from(ownerHandAgain.dice),
    saltHex: Buffer.from(ownerHandAgain.salt).toString("hex"),
    round: ownerHandAgain.round.toString(),
  };

  // Pass criteria.
  const ownerOk =
    JSON.stringify(Array.from(ownerHand.dice)) === JSON.stringify(dice) &&
    Buffer.from(ownerHand.salt).toString("hex") === saltHex;
  const oppDenied =
    oppRaw.json?.error != null ||
    !oppRaw.json?.result?.value ||
    !oppAnchorResult.success;
  // Anchor fetch could return null without error for filtered accounts: treat null as denied.
  const unauthDenied =
    !unauthRaw.ok ||
    unauthRaw.json?.error != null ||
    !unauthRaw.json?.result?.value;
  const baseClean =
    baseInfo != null &&
    baseInfo.owner.toBase58() === PROGRAMS.delegation &&
    !baseHasDicePattern &&
    !baseHasSaltPattern &&
    decodedBase != null &&
    decodedBase.dice.every((d: number) => d === 0) &&
    decodedBase.saltHex === "00000000000000000000000000000000";

  evidence.passChecks = { ownerOk, oppDenied, unauthDenied, baseClean };
  evidence.pass = ownerOk && oppDenied && unauthDenied && baseClean;
  evidence.note =
    "Hand is intentionally left delegated to the TEE; undelegating would commit dice/salt plaintext to base (production must scrub/close or keep delegated).";
  step("result", { passChecks: evidence.passChecks, pass: evidence.pass });

  saveEvidence("spike-c", evidence);
  if (!evidence.pass) throw new Error(`Spike C failed: ${JSON.stringify(evidence.passChecks)}`);
}

main().catch((e) => {
  console.error("[spike-c] ERROR", e);
  process.exit(1);
});
