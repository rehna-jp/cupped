// Spike E: operational limits and settlement.
// - Magic Actions: commit Toy + schedule base-layer settle_action atomically.
// - ER latency: raw sendRawTransaction vs confirmation polling, plus Anchor .rpc().
// - Delegation deposit + refund measured from DLP record/metadata PDAs and payer balance.
// - Commit limit: 10 plain commits allowed, 11th expected to fail 0xA0000000 on validator 2.x;
//   commit-and-undelegate still works and cleanup fee consumes the deposit.
// Docs: references/magic-actions.md, references/fees-and-commit-economics.md,
// references/delegation.md (getDelegationStatus / GetCommitmentSignature / v1 base tx).

import {
  PublicKey,
  baseClient,
  baseConnection,
  loadMainWallet,
  toyPda,
  leaderboardPda,
  erClient,
  erEndpointForDelegated,
  VALIDATOR_AS,
  PROGRAM_ID,
  PROGRAMS,
  BASE_RPC,
  TEE_FQDN,
  BN,
  measure,
  errString,
  saveEvidence,
  waitFor,
  waitForUndelegated,
  getRouterStatus,
  GetCommitmentSignature,
  rawRpc,
  sleep,
} from "./lib.ts";
import { escrowPdaFromEscrowAuthority } from "@magicblock-labs/ephemeral-rollups-sdk";

const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const main = loadMainWallet();
  const base = baseClient(main);
  const toy = toyPda(main.publicKey);
  const leaderboard = leaderboardPda();
  const delegationRecordToy = PublicKey.findProgramAddressSync(
    [Buffer.from("delegation"), toy.toBuffer()],
    new PublicKey(PROGRAMS.delegation)
  )[0];
  const delegationMetaToy = PublicKey.findProgramAddressSync(
    [Buffer.from("delegation-metadata"), toy.toBuffer()],
    new PublicKey(PROGRAMS.delegation)
  )[0];

  const evidence: any = {
    spike: "E",
    date: new Date().toISOString(),
    programId: PROGRAM_ID.toBase58(),
    payer: main.publicKey.toBase58(),
    toy: toy.toBase58(),
    leaderboard: leaderboard.toBase58(),
    validator: VALIDATOR_AS.toBase58(),
    steps: [],
    tx: {},
  };
  const step = (name: string, data: any) => {
    evidence.steps.push({ name, at: new Date().toISOString(), ...data });
    console.log(`[spike-e] ${name}`, JSON.stringify(data));
  };

  const describeDelegation = async () => {
    const [rec, meta] = await Promise.all([
      baseConnection().getAccountInfo(delegationRecordToy),
      baseConnection().getAccountInfo(delegationMetaToy),
    ]);
    return {
      recordPda: delegationRecordToy.toBase58(),
      recordDataLen: rec?.data.length ?? null,
      recordLamports: rec?.lamports ?? 0,
      metadataPda: delegationMetaToy.toBase58(),
      metadataDataLen: meta?.data.length ?? null,
      metadataLamports: meta?.lamports ?? 0,
      combinedDepositLamports: (rec?.lamports ?? 0) + (meta?.lamports ?? 0),
    };
  };

  // Node versions.
  evidence.versions = {
    base: (await rawRpc(BASE_RPC, "getVersion", [])).json?.result ?? null,
    erAs: (await rawRpc("https://devnet-as.magicblock.app/", "getVersion", [])).json?.result ?? null,
    tee: (await rawRpc(TEE_FQDN, "getVersion", [])).json?.result ?? null,
  };
  step("versions", evidence.versions);

  // Current delegation (from Spike B on devnet-as).
  const status = await getRouterStatus(toy);
  if (!status?.isDelegated) throw new Error(`Toy not delegated at start of spike E: ${JSON.stringify(status)}`);
  const { endpoint } = await erEndpointForDelegated(toy);
  evidence.erEndpoint = endpoint;
  const er = erClient(endpoint, main);
  await waitFor(
    async () => {
      const info = await er.connection.getAccountInfo(toy);
      return info && info.owner.equals(PROGRAM_ID) ? info : null;
    },
    { timeoutMs: 30_000, intervalMs: 500, label: "ER Toy visible" }
  );
  const lbBefore = await base.program.account.leaderboard.fetch(leaderboard);
  const toyOnErBefore = await er.program.account.toy.fetch(toy);
  evidence.before = {
    toyCountOnEr: toyOnErBefore.count.toString(),
    leaderboardOnBase: {
      highScore: lbBefore.highScore.toString(),
      lastToy: lbBefore.lastToy.toBase58(),
      settleCount: lbBefore.settleCount.toString(),
    },
    delegation: await describeDelegation(),
    payerBalance: await baseConnection().getBalance(main.publicKey),
  };
  step("before", evidence.before);

  // 1. Latency: raw sendRawTransaction + polling vs Anchor .rpc() for increment_toy.
  {
    const tx = await er.program.methods
      .incrementToy()
      .accounts({ toy, authority: main.publicKey })
      .transaction();
    tx.recentBlockhash = (await er.connection.getLatestBlockhash("confirmed")).blockhash;
    tx.feePayer = main.publicKey;
    tx.sign(main);
    const t0 = performance.now();
    const sig = await er.connection.sendRawTransaction(tx.serialize(), {
      skipPreflight: false,
      maxRetries: 3,
    });
    const sendMs = Math.round(performance.now() - t0);
    let confirmedMs = 0;
    let statusValue: any = null;
    while (performance.now() - t0 < 30_000) {
      const res = await er.connection.getSignatureStatuses([sig]);
      const st = res.value[0];
      if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) {
        statusValue = st;
        confirmedMs = Math.round(performance.now() - t0);
        break;
      }
      await sleepMs(50);
    }
    evidence.rawSendLatency = {
      sig,
      sendRawTransactionMs: sendMs,
      confirmedMs,
      slot: statusValue?.slot ?? null,
      note: "sendRawTransaction returns after the ER accepts the tx; confirmedMs measured by 50ms getSignatureStatuses polling.",
    };
    step("raw_increment_toy", evidence.rawSendLatency);

    const r = await measure(() =>
      er.program.methods.incrementToy().accounts({ toy, authority: main.publicKey }).rpc()
    );
    evidence.rpcIncrementLatency = { sig: r.value, ms: r.ms };
    step("rpc_increment_toy", evidence.rpcIncrementLatency);
  }
  const toyAfterIncrements = await er.program.account.toy.fetch(toy);
  evidence.toyCountBeforeAction = toyAfterIncrements.count.toString();
  step("er_count_before_action", { count: evidence.toyCountBeforeAction });

  // 2. Magic Actions: commit Toy + post-commit base instruction settle_action.
  {
    const r = await measure(() =>
      er.program.methods
        .commitToyWithAction()
        .accounts({
          payer: main.publicKey,
          toy,
          leaderboard,
          programId: PROGRAM_ID,
        })
        .rpc()
    );
    evidence.tx.commitToyWithAction = r.value;
    let baseSig: string | null = null;
    let baseErr: string | null = null;
    try {
      baseSig = await GetCommitmentSignature(r.value, er.connection);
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
        { timeoutMs: 90_000, intervalMs: 1000, label: "commitWithAction base settlement confirmed" }
      );
    } catch (e) {
      baseErr = errString(e);
    }
    evidence.commitWithAction = { erSig: r.value, ms: r.ms, baseSig, baseErr };
    step("commit_toy_with_action", evidence.commitWithAction);

    if (baseSig) {
      await waitFor(
        async () => {
          const lb = await base.program.account.leaderboard.fetch(leaderboard);
          return Number(lb.settleCount.toString()) > Number(lbBefore.settleCount.toString()) ? lb : null;
        },
        { timeoutMs: 30_000, intervalMs: 500, label: "base leaderboard settle effect" }
      );
      const txn = await rawRpc(BASE_RPC, "getTransaction", [
        baseSig,
        { maxSupportedTransactionVersion: 1, encoding: "json" },
      ]);
      const res = txn.json?.result;
      const logs: string[] = res?.meta?.logMessages ?? [];
      evidence.baseSettlementTx = {
        sig: baseSig,
        slot: res?.slot ?? null,
        err: res?.meta?.err ?? null,
        version: res?.version ?? null,
        computeUnitsConsumed: res?.meta?.computeUnitsConsumed ?? null,
        settleLogs: logs.filter((l) => l.includes("SettleAction") || l.includes("Instruction:")),
        allLogs: logs,
        numAccountKeys: res?.transaction?.message?.accountKeys?.length ?? null,
      };
    }
    const lbAfter = await base.program.account.leaderboard.fetch(leaderboard);
    const baseToyInfo = await baseConnection().getAccountInfo(toy);
    let baseToyDecoded: any = null;
    try {
      if (baseToyInfo) {
        const t = (base.program as any).coder.accounts.decode("toy", baseToyInfo.data);
        baseToyDecoded = { count: t.count.toString(), vrfNonce: t.vrfNonce.toString() };
      }
    } catch (e) {
      evidence.baseToyDecodeErr = errString(e);
    }
    evidence.afterAction = {
      leaderboardOnBase: {
        highScore: lbAfter.highScore.toString(),
        lastToy: lbAfter.lastToy.toBase58(),
        settleCount: lbAfter.settleCount.toString(),
      },
      baseToy: baseToyDecoded,
      baseToyOwner: baseToyInfo?.owner.toBase58() ?? null,
    };
    step("after_action", evidence.afterAction);
  }

  // 3. Direct-call protection: settle_action must reject a wallet-called invocation
  // because the injected escrow PDA is not a signer.
  {
    const escrow = escrowPdaFromEscrowAuthority(main.publicKey, 255);
    evidence.directActionEscrow = escrow.toBase58();
    try {
      const sig = await base.program.methods
        .settleAction()
        .accounts({
          leaderboard,
          toy,
          sourceProgram: PROGRAM_ID,
          escrowAuth: main.publicKey,
          escrow,
        })
        .rpc();
      evidence.directSettleAction = { success: true, sig };
    } catch (e) {
      evidence.directSettleAction = { success: false, error: errString(e).slice(0, 1200) };
    }
    step("direct_settle_action_attempt", evidence.directSettleAction);
  }

  // 4. Undelegate the current delegation: measure deposit consumption / refund.
  {
    const before = {
      payer: await baseConnection().getBalance(main.publicKey),
      delegation: await describeDelegation(),
    };
    const r = await measure(() =>
      er.program.methods.undelegateToy().accounts({ payer: main.publicKey, toy }).rpc()
    );
    let baseSig: string | null = null;
    let baseErr: string | null = null;
    try {
      baseSig = await GetCommitmentSignature(r.value, er.connection);
    } catch (e) {
      baseErr = errString(e);
    }
    await waitForUndelegated(toy, 90_000);
    await sleep(1000);
    const after = {
      payer: await baseConnection().getBalance(main.publicKey),
      delegation: await describeDelegation(),
    };
    const toyFinal = await base.program.account.toy.fetch(toy);
    evidence.undelegateAfterAction = {
      erSig: r.value,
      ms: r.ms,
      baseSig,
      baseErr,
      payerBefore: before.payer,
      payerAfter: after.payer,
      payerDelta: after.payer - before.payer,
      delegationBefore: before.delegation,
      delegationAfter: after.delegation,
      toyCountOnBase: toyFinal.count.toString(),
      cleanupNote:
        "Delegation cleanup request = 3,000,000 + 1,000,000 * max(last_commit_id - 1, 0), capped by deposit; refund = deposit - charge to rent payer.",
    };
    step("undelegate_after_action", evidence.undelegateAfterAction);
  }

  // 5. Re-delegate to reset the commit nonce; measure new deposit.
  {
    const payerBefore = await baseConnection().getBalance(main.publicKey);
    const r = await measure(() =>
      base.program.methods
        .delegateToy()
        .accounts({ authority: main.publicKey, validator: VALIDATOR_AS })
        .rpc()
    );
    evidence.tx.redelegateToyForLimit = r.value;
    await waitFor(
      async () => {
        const info = await baseConnection().getAccountInfo(toy);
        const st = await getRouterStatus(toy);
        return info?.owner.toBase58() === PROGRAMS.delegation && st?.isDelegated === true ? true : null;
      },
      { timeoutMs: 60_000, intervalMs: 1000, label: "Toy redelegated" }
    );
    const payerAfter = await baseConnection().getBalance(main.publicKey);
    evidence.redelegate = {
      sig: r.value,
      ms: r.ms,
      payerBefore,
      payerAfter,
      payerDelta: payerAfter - payerBefore,
      delegation: await describeDelegation(),
    };
    step("redelegate_for_commit_limit", evidence.redelegate);
  }

  const { endpoint: endpoint2 } = await erEndpointForDelegated(toy);
  const er2 = erClient(endpoint2, main);
  await waitFor(
    async () => {
      const info = await er2.connection.getAccountInfo(toy);
      return info && info.owner.equals(PROGRAM_ID) ? info : null;
    },
    { timeoutMs: 30_000, intervalMs: 500, label: "ER Toy visible after redelegate" }
  );

  // 6. Commit limit test: 10 plain commits should pass, the 11th should fail with 0xA0000000.
  {
    const commits: any[] = [];
    const t0 = performance.now();
    for (let i = 1; i <= 10; i++) {
      try {
        const r = await measure(() =>
          er2.program.methods.commitToy().accounts({ payer: main.publicKey, toy }).rpc()
        );
        commits.push({ index: i, ok: true, sig: r.value, ms: r.ms });
        step(`plain_commit_${i}`, { ok: true, sig: r.value, ms: r.ms });
      } catch (e) {
        commits.push({ index: i, ok: false, error: errString(e).slice(0, 1000) });
        step(`plain_commit_${i}`, { ok: false, error: errString(e).slice(0, 300) });
        break;
      }
    }
    const elapsedMs = Math.round(performance.now() - t0);
    let eleventh: any;
    try {
      const r = await measure(() =>
        er2.program.methods.commitToy().accounts({ payer: main.publicKey, toy }).rpc()
      );
      eleventh = { ok: true, sig: r.value, ms: r.ms };
    } catch (e) {
      eleventh = { ok: false, error: errString(e).slice(0, 2000) };
    }
    evidence.commitLimit = {
      commits,
      numberOfAcceptedPlainCommits: commits.filter((c) => c.ok).length,
      eleventhAttempt: eleventh,
      elapsedMsForAccepted: elapsedMs,
    };
    step("commit_limit_eleventh", {
      accepted: evidence.commitLimit.numberOfAcceptedPlainCommits,
      eleventhOk: eleventh.ok,
      err: (eleventh.error ?? "").slice(0, 300),
    });
  }

  // 7. commit-and-undelegate is exempt from the plain-commit cap; measure cleanup charge/refund.
  {
    const before = {
      payer: await baseConnection().getBalance(main.publicKey),
      delegation: await describeDelegation(),
    };
    const r = await measure(() =>
      er2.program.methods.undelegateToy().accounts({ payer: main.publicKey, toy }).rpc()
    );
    let baseSig: string | null = null;
    let baseErr: string | null = null;
    try {
      baseSig = await GetCommitmentSignature(r.value, er2.connection);
    } catch (e) {
      baseErr = errString(e);
    }
    await waitForUndelegated(toy, 120_000);
    await sleep(1000);
    const after = {
      payer: await baseConnection().getBalance(main.publicKey),
      delegation: await describeDelegation(),
    };
    const toyFinal = await base.program.account.toy.fetch(toy);
    evidence.undelegateAfterTenCommits = {
      erSig: r.value,
      ms: r.ms,
      baseSig,
      baseErr,
      payerBefore: before.payer,
      payerAfter: after.payer,
      payerDelta: after.payer - before.payer,
      delegationBefore: before.delegation,
      delegationAfter: after.delegation,
      toyCountOnBase: toyFinal.count.toString(),
    };
    step("undelegate_after_ten_commits", evidence.undelegateAfterTenCommits);
  }

  // 8. Unmeasured/documented legs of Spike E (explicitly recorded as not live-tested).
  evidence.notLiveTested = {
    feeVaultPath:
      "Not live-tested: needs a delegated payer PDA + validator-scoped magic_fee_vault. Docs (references/fees-and-commit-economics.md, validator 2.x): commits 1-25 no live debit; commit 26+ debits 1,000,000 lamports per committed account; Base Action 50,000 micro-lamports per CU (200k CU = 10,000 lamports); callback attach 5,000 lamports.",
    accountsPerDelegation:
      "1 data account per delegate call (+2 DLP PDAs: 96-byte delegation record, metadata ~53B + seeds; transient buffer created and closed by DLP). Multiple accounts per bundle is supported by MagicIntentBundleBuilder arrays; not live-tested here.",
    devnetFaucet:
      "Not exercised: devnet wallet already funded (~18 SOL at start). Public devnet faucet limits are out of band; use `solana airdrop`/faucet manually if balance runs low.",
    sessionKeys:
      "Supported per references/session-keys.md (SessionTokenV2, seed session_token_v2, keyspM2ss... program, gum-sdk client, session-keys crate =3.1.1). Not live-tested in Phase 0 (no session-key instruction in spike program); to be wired in Phase 2+ if UX needs it.",
    lamportsTopUp:
      "Supported per references/lamports-topup.md via SDK lamportsDelegatedTransferIx/deriveLamportsPda on base layer; 32-byte salt per request; devnet setup charge 3,000,000 lamports. Not live-tested in Phase 0.",
  };

  // Pass criteria: Magic Action ran atomically on base; commit cap enforced at commit 11.
  const settleCountBefore = Number(lbBefore.settleCount.toString());
  const settleCountAfter = Number(evidence.afterAction.leaderboardOnBase.settleCount);
  const actionRan =
    !evidence.directSettleAction.success &&
    settleCountAfter === settleCountBefore + 1 &&
    Number(evidence.afterAction.leaderboardOnBase.highScore) >= Number(evidence.toyCountBeforeAction) &&
    evidence.afterAction.leaderboardOnBase.lastToy === toy.toBase58() &&
    evidence.baseSettlementTx?.settleLogs?.some((l: string) => l.includes("SettleAction")) === true;
  const commitCap =
    evidence.commitLimit.numberOfAcceptedPlainCommits === 10 &&
    evidence.commitLimit.eleventhAttempt.ok === false;
  const exitWorked = evidence.undelegateAfterTenCommits.toyCountOnBase === evidence.toyCountBeforeAction;
  evidence.passChecks = { actionRan, commitCap, exitWorked };
  evidence.pass = actionRan && exitWorked && commitCap;
  step("result", { passChecks: evidence.passChecks, pass: evidence.pass });

  saveEvidence("spike-e", evidence);
  if (!evidence.pass) throw new Error(`Spike E failed: ${JSON.stringify(evidence.passChecks)}`);
}

main().catch((e) => {
  console.error("[spike-e] ERROR", e);
  process.exit(1);
});
