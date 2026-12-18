// Spike B: request VRF from within the ER and have the callback write a value to a public account.
// Pass: random value appears on-chain, record latency request -> callback.

import {
  BN,
  baseClient,
  erClient,
  baseConnection,
  loadMainWallet,
  toyPda,
  VALIDATOR_AS,
  waitForDelegated,
  waitFor,
  measure,
  errString,
  saveEvidence,
  getRouterStatus,
  rawRpc,
} from "./lib.ts";

async function main() {
  const main = loadMainWallet();
  const toy = toyPda(main.publicKey);
  const base = baseClient(main);
  const evidence: any = {
    spike: "B",
    date: new Date().toISOString(),
    authority: main.publicKey.toBase58(),
    toy: toy.toBase58(),
    validator: VALIDATOR_AS.toBase58(),
  };
  const step = (name: string, data: any) => {
    evidence.steps = evidence.steps ?? [];
    evidence.steps.push({ name, at: new Date().toISOString(), ...data });
    console.log(`[spike-b] ${name}`, JSON.stringify(data));
  };

  let status = await getRouterStatus(toy);
  if (!status?.isDelegated) {
    const r = await measure(() =>
      base.program.methods
        .delegateToy()
        .accounts({ authority: main.publicKey, validator: VALIDATOR_AS })
        .rpc()
    );
    evidence.redelegateSig = r.value;
    step("redelegate_toy_base", { sig: r.value, ms: r.ms });
  }
  const del = await waitForDelegated(toy);
  evidence.routerStatus = del.status;
  const endpoint = (del.status.fqdn.startsWith("http") ? del.status.fqdn : `https://${del.status.fqdn}`).replace(/\/+$/, "");
  const er = erClient(endpoint, main);
  await waitFor(
    async () => {
      const info = await er.connection.getAccountInfo(toy);
      return info && info.owner.equals(er.program.programId) ? info : null;
    },
    { timeoutMs: 30_000, intervalMs: 500, label: "ER toy visible" }
  );

  const before = await er.program.account.toy.fetch(toy);
  evidence.before = {
    count: before.count.toString(),
    vrfNonce: before.vrfNonce.toString(),
    fulfilledNonce: before.fulfilledNonce.toString(),
    lastRandom: Buffer.from(before.lastRandom).toString("hex"),
  };
  step("before_request", evidence.before);

  const nonce = Number(before.vrfNonce.toString()) + 1;
  const t0 = performance.now();
  const request = await measure(() =>
    er.program.methods
      .requestToyRoll(new BN(nonce))
      .accounts({ payer: main.publicKey, toy })
      .rpc()
  );
  evidence.requestSig = request.value;
  evidence.requestMs = request.ms;
  step("request_toy_roll", { nonce, sig: request.value, ms: request.ms });

  // Poll for callback state on the ER.
  let fetched: any = null;
  let waited = 0;
  try {
    fetched = await waitFor(
      async () => {
        const t = await er.program.account.toy.fetch(toy);
        waited = Math.round(performance.now() - t0);
        if (Number(t.fulfilledNonce.toString()) >= nonce && !t.lastRandom.every((b: number) => b === 0)) {
          return t;
        }
        return null;
      },
      { timeoutMs: 60_000, intervalMs: 750, label: "VRF callback on ER" }
    );
  } catch (e) {
    evidence.callbackError = errString(e);
    const t = await er.program.account.toy.fetch(toy);
    evidence.afterTimeout = {
      vrfNonce: t.vrfNonce.toString(),
      fulfilledNonce: t.fulfilledNonce.toString(),
      lastRandom: Buffer.from(t.lastRandom).toString("hex"),
    };
    saveEvidence("spike-b", evidence);
    throw e;
  }
  const totalCallbackLatencyMs = Math.round(performance.now() - t0);
  evidence.callbackDetectedMs = totalCallbackLatencyMs;
  evidence.after = {
    vrfNonce: fetched.vrfNonce.toString(),
    fulfilledNonce: fetched.fulfilledNonce.toString(),
    lastRandom: Buffer.from(fetched.lastRandom).toString("hex"),
  };
  step("vrf_fulfilled", { ...evidence.after, latencyMs: totalCallbackLatencyMs });

  // Try to pull the ER request transaction logs and recent signatures for evidence.
  try {
    const rpcUrl = endpoint;
    const tx = await rawRpc(rpcUrl, "getTransaction", [
      request.value,
      { maxSupportedTransactionVersion: 1, encoding: "json" },
    ]);
    evidence.requestTxLogs = tx.json?.result?.meta?.logMessages ?? null;
    evidence.requestTxVersion = tx.json?.result?.version ?? null;
    evidence.requestTxSlot = tx.json?.result?.slot ?? null;
  } catch (e) {
    evidence.requestTxErr = errString(e);
  }
  try {
    const sigs = await rawRpc(endpoint, "getSignaturesForAddress", [toy.toBase58(), { limit: 10 }]);
    evidence.recentErSignatures = (sigs.json?.result ?? []).map((s: any) => ({
      signature: s.signature,
      slot: s.slot,
      err: s.err,
      blockTime: s.blockTime,
    }));
  } catch (e) {
    evidence.recentSigsErr = errString(e);
  }

  evidence.pass =
    Number(fetched.fulfilledNonce.toString()) === nonce &&
    !fetched.lastRandom.every((b: number) => b === 0);
  saveEvidence("spike-b", evidence);
  if (!evidence.pass) throw new Error("Spike B failed: VRF callback did not write randomness");
}

main().catch((e) => {
  console.error("[spike-b] ERROR", e);
  process.exit(1);
});
