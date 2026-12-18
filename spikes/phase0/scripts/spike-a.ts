// Spike A: delegate a toy account to the ER, mutate it several times, commit, undelegate.
// Pass: final state visible on base layer; record tx signatures and latency per ER tx.

import {
  BN,
  baseClient,
  erClient,
  baseConnection,
  loadMainWallet,
  toyPda,
  leaderboardPda,
  VALIDATOR_AS,
  waitForDelegated,
  waitForUndelegated,
  waitFor,
  GetCommitmentSignature,
  measure,
  errString,
  saveEvidence,
  fetchAccountData,
  getRouterStatus,
} from "./lib.ts";

async function main() {
  const main = loadMainWallet();
  const toy = toyPda(main.publicKey);
  const leaderboard = leaderboardPda();
  const base = baseClient(main);
  const evidence: any = {
    spike: "A",
    date: new Date().toISOString(),
    programId: base.program.programId.toBase58(),
    authority: main.publicKey.toBase58(),
    toy: toy.toBase58(),
    validator: VALIDATOR_AS.toBase58(),
    steps: [],
    latenciesMs: {},
  };
  const step = (name: string, data: any) => {
    evidence.steps.push({ name, at: new Date().toISOString(), ...data });
    console.log(`[spike-a] ${name}`, JSON.stringify(data));
  };

  // 1. Init toy + leaderboard on base if missing.
  const toyInfo = await baseConnection().getAccountInfo(toy);
  if (!toyInfo) {
    const r = await measure(() => base.program.methods.initToy().accounts({ authority: main.publicKey }).rpc());
    step("init_toy", { sig: r.value, ms: r.ms });
    evidence.tx = evidence.tx ?? {};
    evidence.tx.initToy = r.value;
  } else {
    step("init_toy", { skipped: "already exists", base: await fetchAccountData(baseConnection(), toy) });
  }
  const lbInfo = await baseConnection().getAccountInfo(leaderboard);
  if (!lbInfo) {
    const r = await measure(() => base.program.methods.initLeaderboard().accounts({ payer: main.publicKey }).rpc());
    step("init_leaderboard", { sig: r.value, ms: r.ms });
    evidence.tx = evidence.tx ?? {};
    evidence.tx.initLeaderboard = r.value;
  } else {
    step("init_leaderboard", { skipped: "already exists" });
  }

  // 2. Delegate to the ER validator on base.
  const currentStatus = await getRouterStatus(toy);
  if (!currentStatus?.isDelegated) {
    const r = await measure(() =>
      base.program.methods
        .delegateToy()
        .accounts({ authority: main.publicKey, validator: VALIDATOR_AS })
        .rpc()
    );
    step("delegate_toy_base", { sig: r.value, ms: r.ms });
    evidence.tx.delegateToy = r.value;
  } else {
    step("delegate_toy_base", { skipped: "already delegated", status: currentStatus });
  }
  const del = await waitForDelegated(toy);
  evidence.delegatedRouterStatus = del.status;
  evidence.delegatedBaseAccount = await fetchAccountData(baseConnection(), toy);
  step("delegated", {
    fqdn: del.status.fqdn,
    baseOwner: evidence.delegatedBaseAccount?.owner,
  });

  const endpoint = (del.status.fqdn.startsWith("http") ? del.status.fqdn : `https://${del.status.fqdn}`).replace(/\/+$/, "");
  const er = erClient(endpoint, main);

  // Wait for ER to serve the delegated account.
  await waitFor(
    async () => {
      const info = await er.connection.getAccountInfo(toy);
      return info && info.owner.toBase58() === base.program.programId.toBase58() ? info : null;
    },
    { timeoutMs: 30_000, intervalMs: 500, label: "ER toy account visible" }
  );

  const erBefore = await er.program.account.toy.fetch(toy);
  step("er_initial_state", {
    count: erBefore.count.toString(),
    vrfNonce: erBefore.vrfNonce.toString(),
  });

  // 3. Increment on the ER 5 times, measuring latency per transaction.
  evidence.erIncrementTxs = [];
  for (let i = 0; i < 5; i++) {
    const r = await measure(() =>
      er.program.methods
        .incrementToy()
        .accounts({ toy, authority: main.publicKey })
        .rpc()
    );
    evidence.erIncrementTxs.push({ index: i + 1, sig: r.value, ms: r.ms });
    step(`er_increment_${i + 1}`, { sig: r.value, ms: r.ms });
  }
  const erAfter = await er.program.account.toy.fetch(toy);
  evidence.erCountAfterIncrements = erAfter.count.toString();
  step("er_state_after_increments", { count: erAfter.count.toString() });

  // 4. Commit while remaining delegated.
  {
    const r = await measure(() =>
      er.program.methods.commitToy().accounts({ payer: main.publicKey, toy }).rpc()
    );
    evidence.tx.commitToyEr = r.value;
    evidence.latenciesMs.commitToy = r.ms;
    let baseSig: string | null = null;
    let baseErr: string | null = null;
    try {
      baseSig = await GetCommitmentSignature(r.value, er.connection);
      await waitFor(
        async () => {
          const st = await baseConnection().getSignatureStatus(baseSig!, { searchTransactionHistory: true });
          return st?.value?.confirmationStatus === "confirmed" || st?.value?.confirmationStatus === "finalized";
        },
        { timeoutMs: 60_000, intervalMs: 1000, label: "commit base signature confirmed" }
      );
    } catch (e) {
      baseErr = errString(e);
    }
    evidence.commit = { erSig: r.value, ms: r.ms, baseSig, baseErr };
    step("commit_toy", { erSig: r.value, ms: r.ms, baseSig, baseErr });
  }
  evidence.baseAccountAfterCommit = await fetchAccountData(baseConnection(), toy);

  // 5. Undelegate (commit + undelegate) on the ER.
  {
    const r = await measure(() =>
      er.program.methods.undelegateToy().accounts({ payer: main.publicKey, toy }).rpc()
    );
    evidence.tx.undelegateToyEr = r.value;
    evidence.latenciesMs.undelegate = r.ms;
    let baseSig: string | null = null;
    let baseErr: string | null = null;
    try {
      baseSig = await GetCommitmentSignature(r.value, er.connection);
    } catch (e) {
      baseErr = errString(e);
    }
    evidence.undelegate = { erSig: r.value, ms: r.ms, baseSig, baseErr };
    step("undelegate_toy", { erSig: r.value, ms: r.ms, baseSig, baseErr });
  }

  const und = await waitForUndelegated(toy);
  evidence.undelegatedRouterStatus = und.status;
  evidence.finalBaseAccount = await fetchAccountData(baseConnection(), toy);
  const finalToy = await base.program.account.toy.fetch(toy);
  evidence.finalToy = {
    authority: finalToy.authority.toBase58(),
    count: finalToy.count.toString(),
    vrfNonce: finalToy.vrfNonce.toString(),
    fulfilledNonce: finalToy.fulfilledNonce.toString(),
  };
  evidence.pass = finalToy.count.toString() === "5";
  step("final_base_state", { finalToy: evidence.finalToy, pass: evidence.pass });

  saveEvidence("spike-a", evidence);
  if (!evidence.pass) throw new Error("Spike A failed: final base count != 5");
}

main().catch((e) => {
  console.error("[spike-a] ERROR", e);
  process.exit(1);
});
