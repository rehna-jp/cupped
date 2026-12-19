// Phase 1 experiment: do WebSocket confirmations beat polling on the devnet ER?
// Docs/sources: MagicBlock Dev Skill v0.5.3 references/typescript-setup.md (dual connections,
// raw send + preflight semantics), references/debugging.md; Phase 0 Spike E measured
// sendRawTransaction + 50ms getSignatureStatuses polling.
//
// This script uses the existing Phase 0 spike program's Toy account (redelegates it if needed)
// and races:
//   1. getSignatureStatuses polling (25ms interval)
//   2. WebSocket signatureSubscribe (confirmed)
//   3. WebSocket accountSubscribe on the Toy account
// against one raw sendRawTransaction per sample on the devnet ER.
//
// Run: spikes/phase0/scripts/node_modules/.bin/tsx experiments/ws-vs-poll.ts

import fs from "node:fs";
import path from "node:path";
import {
  bs58,
  Keypair,
  PublicKey,
  baseClient,
  baseConnection,
  loadMainWallet,
  toyPda,
  erClient,
  erEndpointForDelegated,
  waitFor,
  waitForDelegated,
  waitForUndelegated,
  GetCommitmentSignature,
  VALIDATOR_AS,
  measure,
  errString,
  rawRpc,
  getRouterStatus,
  sleep,
} from "../spikes/phase0/scripts/lib.ts";

const SAMPLES = 6;
const POLL_INTERVAL_MS = 25;
const EVIDENCE_FILE = path.resolve("experiments/evidence/ws-vs-poll.json");

type WsPending = {
  resolve: (value: any) => void;
  reject: (reason: any) => void;
};

class WsRpc {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, WsPending>();
  private subs = new Map<number, (params: any) => void>();
  readonly url: string;

  constructor(url: string) {
    this.url = url;
    this.ws = new WebSocket(url);
  }

  async open(timeoutMs = 10_000): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("ws open timeout")), timeoutMs);
      this.ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve();
      });
      this.ws.addEventListener("error", (ev: any) => {
        clearTimeout(timer);
        reject(new Error(`ws error: ${ev?.message ?? "unknown"}`));
      });
    });
    this.ws.addEventListener("message", (ev: any) => {
      let msg: any;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(`ws rpc error: ${JSON.stringify(msg.error)}`));
        else p.resolve(msg.result);
        return;
      }
      if (msg.method && msg.params) {
        const fn = this.subs.get(msg.params.subscription);
        if (fn) fn(msg.params);
      }
    });
  }

  request(method: string, params: any[], timeoutMs = 10_000): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ws request timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  async subscribe(
    method: "signatureSubscribe" | "accountSubscribe",
    params: any[],
    onNotify: (params: any) => void
  ): Promise<number> {
    const subId = await this.request(method, params);
    this.subs.set(subId, onNotify);
    return subId as number;
  }

  async unsubscribe(method: "signatureUnsubscribe" | "accountUnsubscribe", subId: number): Promise<void> {
    this.subs.delete(subId);
    try {
      await this.request(method, [subId]);
    } catch {
      // ignore cleanup errors
    }
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

function median(xs: number[]): number | null {
  const a = xs.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return null;
  const mid = Math.floor(a.length / 2);
  return a.length % 2 ? a[mid] : Math.round((a[mid - 1] + a[mid]) / 2);
}

function mean(xs: number[]): number | null {
  const a = xs.filter((x) => Number.isFinite(x));
  if (!a.length) return null;
  return Math.round(a.reduce((s, x) => s + x, 0) / a.length);
}

async function main() {
  const main = loadMainWallet();
  const toy = toyPda(main.publicKey);
  const base = baseClient(main);

  const evidence: any = {
    experiment: "ws-vs-poll",
    date: new Date().toISOString(),
    programId: base.program.programId.toBase58(),
    authority: main.publicKey.toBase58(),
    toy: toy.toBase58(),
    validatorHint: VALIDATOR_AS.toBase58(),
    pollIntervalMs: POLL_INTERVAL_MS,
    samples: [],
  };

  // Ensure the Toy account is delegated to the public devnet ER.
  const currentStatus = await getRouterStatus(toy);
  if (!currentStatus?.isDelegated) {
    const r = await measure(() =>
      base.program.methods
        .delegateToy()
        .accounts({ authority: main.publicKey, validator: VALIDATOR_AS })
        .rpc()
    );
    evidence.delegateBase = { sig: r.value, ms: r.ms };
    console.log("[ws-vs-poll] delegated toy on base", r.value, `${r.ms}ms`);
  } else {
    evidence.delegateBase = { skipped: "already delegated" };
  }
  const del = await waitForDelegated(toy);
  const { endpoint } = await erEndpointForDelegated(toy);
  evidence.erEndpoint = endpoint;
  evidence.delegatedRouterStatus = del.status;

  const er = erClient(endpoint, main);
  const version = await rawRpc(endpoint, "getVersion", []);
  evidence.erVersion = version.json?.result ?? null;

  await waitFor(
    async () => {
      const info = await er.connection.getAccountInfo(toy);
      return info && info.owner.toBase58() === base.program.programId.toBase58() ? info : null;
    },
    { timeoutMs: 30_000, intervalMs: 500, label: "ER toy visible" }
  );

  const wsUrl = endpoint.replace(/^http/, "ws");
  evidence.wsUrl = wsUrl;
  const ws = new WsRpc(wsUrl);
  await ws.open();
  console.log("[ws-vs-poll] ws open", wsUrl);

  const pollLatencies: number[] = [];
  const sigWsLatencies: number[] = [];
  const accountWsLatencies: number[] = [];
  const sendLatencies: number[] = [];

  for (let i = 0; i < SAMPLES; i++) {
    const sample: any = { index: i + 1 };

    // Build + sign first so we know the signature before sending.
    const tx = await er.program.methods
      .incrementToy()
      .accounts({ toy, authority: main.publicKey })
      .transaction();
    tx.feePayer = main.publicKey;
    tx.recentBlockhash = (await er.connection.getLatestBlockhash("confirmed")).blockhash;
    tx.sign(main);
    const sig = bs58.encode(tx.signature!);
    const raw = tx.serialize();
    sample.sig = sig;

    // Prepare subscriptions before sending.
    let sigNotifyAt: number | null = null;
    let sigNotifyResult: any = null;
    let sigSubId: number | null = null;
    let accountNotifyAt: number | null = null;
    let accountNotifyValue: any = null;
    let accountSubId: number | null = null;

    let resolveSig!: (v: any) => void;
    let rejectSig!: (e: any) => void;
    const sigPromise = new Promise<any>((resolve, reject) => {
      resolveSig = resolve;
      rejectSig = reject;
    });
    let resolveAccount!: (v: any) => void;
    let rejectAccount!: (e: any) => void;
    const accountPromise = new Promise<any>((resolve, reject) => {
      resolveAccount = resolve;
      rejectAccount = reject;
    });
    let sentAt: number | null = null;

    const sigSetupStart = performance.now();
    try {
      sigSubId = await ws.subscribe(
        "signatureSubscribe",
        [sig, { commitment: "confirmed", enableReceivedNotification: false }],
        (params) => {
          if (sigNotifyAt === null && sentAt !== null) {
            sigNotifyAt = performance.now();
            sigNotifyResult = params.result;
            resolveSig({ at: sigNotifyAt, result: sigNotifyResult });
          }
        }
      );
      sample.sigSubscribeSetupMs = Math.round(performance.now() - sigSetupStart);
    } catch (e) {
      sample.sigSubscribeError = errString(e);
      rejectSig(e);
    }

    const accountSetupStart = performance.now();
    try {
      accountSubId = await ws.subscribe(
        "accountSubscribe",
        [toy.toBase58(), { encoding: "base64", commitment: "confirmed" }],
        (params) => {
          if (accountNotifyAt === null && sentAt !== null) {
            accountNotifyAt = performance.now();
            accountNotifyValue = params.result;
            resolveAccount({ at: accountNotifyAt, result: accountNotifyValue });
          }
        }
      );
      sample.accountSubscribeSetupMs = Math.round(performance.now() - accountSetupStart);
    } catch (e) {
      sample.accountSubscribeError = errString(e);
      rejectAccount(e);
    }

    // Polling loop starts immediately; raw send begins at t0.
    let pollAt: number | null = null;
    let pollStatus: any = null;
    let pollError: any = null;
    const t0 = performance.now();
    sentAt = t0;
    const pollPromise = (async () => {
      while (performance.now() - t0 < 15_000) {
        try {
          const res = await er.connection.getSignatureStatuses([sig], {
            searchTransactionHistory: true,
          });
          const st = res.value[0];
          if (
            st &&
            (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")
          ) {
            pollAt = performance.now();
            pollStatus = {
              slot: st.slot,
              confirmations: st.confirmations,
              confirmationStatus: st.confirmationStatus,
              err: st.err,
            };
            return { at: pollAt, status: pollStatus };
          }
        } catch (e) {
          pollError = errString(e);
        }
        await sleep(POLL_INTERVAL_MS);
      }
      throw new Error("poll timeout");
    })();

    let sendReturnAt: number | null = null;
    let sendError: any = null;
    try {
      await er.connection.sendRawTransaction(raw, {
        skipPreflight: false,
        preflightCommitment: "confirmed",
      });
      sendReturnAt = performance.now();
    } catch (e) {
      sendError = errString(e);
    }
    // sentAt was set to t0 before sending so notifications arriving during the
    // sendRawTransaction round-trip are recorded.

    const timeout = (label: string) =>
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`${label} timeout`)), 15_000)
      );

    let sigResult: any = null;
    let accountResult: any = null;
    let pollResult: any = null;
    try {
      [sigResult, accountResult, pollResult] = await Promise.all([
        Promise.race([sigPromise, timeout("sig ws")]).catch((e) => ({ error: errString(e) })),
        Promise.race([accountPromise, timeout("account ws")]).catch((e) => ({ error: errString(e) })),
        pollPromise.catch((e) => ({ error: errString(e) })),
      ]);
    } catch (e) {
      sample.raceError = errString(e);
    }

    sample.sendReturnMs = sendReturnAt !== null ? Math.round(sendReturnAt - t0) : null;
    sample.sendError = sendError;
    sample.pollMs = pollResult?.at ? Math.round(pollResult.at - t0) : null;
    sample.pollStatus = pollResult?.status ?? null;
    sample.pollError = pollResult?.error ?? pollError;
    sample.wsSignatureMs = sigResult?.at ? Math.round(sigResult.at - t0) : null;
    sample.wsSignatureResult = sigResult?.result ?? null;
    sample.wsSignatureError = sigResult?.error ?? sample.sigSubscribeError ?? null;
    sample.wsAccountMs = accountResult?.at ? Math.round(accountResult.at - t0) : null;
    sample.wsAccountValue = accountResult?.result ?? null;
    sample.wsAccountError = accountResult?.error ?? sample.accountSubscribeError ?? null;

    if (sample.sendReturnMs !== null) sendLatencies.push(sample.sendReturnMs);
    if (sample.pollMs !== null) pollLatencies.push(sample.pollMs);
    if (sample.wsSignatureMs !== null) sigWsLatencies.push(sample.wsSignatureMs);
    if (sample.wsAccountMs !== null) accountWsLatencies.push(sample.wsAccountMs);

    evidence.samples.push(sample);
    console.log(
      `[sample ${i + 1}] send=${sample.sendReturnMs}ms poll=${sample.pollMs}ms wsSig=${sample.wsSignatureMs}ms wsAcct=${sample.wsAccountMs}ms err=${sample.sendError ?? "none"}`
    );

    if (sigSubId !== null) await ws.unsubscribe("signatureUnsubscribe", sigSubId);
    if (accountSubId !== null) await ws.unsubscribe("accountUnsubscribe", accountSubId);
    await sleep(150);
  }

  ws.close();

  const verified = evidence.samples.filter((s: any) => s.pollMs !== null || s.wsSignatureMs !== null);
  const winners: Record<string, number> = {};
  for (const s of verified) {
    const times = [
      ["poll", s.pollMs],
      ["wsSignature", s.wsSignatureMs],
      ["wsAccount", s.wsAccountMs],
    ].filter(([, v]) => typeof v === "number") as [string, number][];
    times.sort((a, b) => a[1] - b[1]);
    if (times.length) winners[times[0][0]] = (winners[times[0][0]] ?? 0) + 1;
  }

  evidence.summary = {
    samplesRequested: SAMPLES,
    samplesWithConfirmation: verified.length,
    avgSendReturnMs: mean(sendLatencies),
    avgPollMs: mean(pollLatencies),
    medianPollMs: median(pollLatencies),
    avgWsSignatureMs: mean(sigWsLatencies),
    medianWsSignatureMs: median(sigWsLatencies),
    avgWsAccountMs: mean(accountWsLatencies),
    medianWsAccountMs: median(accountWsLatencies),
    fastestCount: winners,
    notes: [
      "ER endpoint served via router getDelegationStatus.",
      "Subscription setup time is excluded from per-sample timings (subscriptions created before send).",
      "Polling interval 25ms with getSignatureStatuses(searchTransactionHistory:true).",
      "Signature timings are from immediately before sendRawTransaction to the first confirmed notification.",
    ],
  };

  // Clean up: commit-and-undelegate the Toy account back to base layer.
  try {
    const u = await measure(() =>
      er.program.methods.undelegateToy().accounts({ payer: main.publicKey, toy }).rpc()
    );
    let baseSig: string | null = null;
    let baseErr: string | null = null;
    try {
      baseSig = await GetCommitmentSignature(u.value, er.connection);
    } catch (e) {
      baseErr = errString(e);
    }
    evidence.undelegate = { erSig: u.value, ms: u.ms, baseSig, baseErr };
    await waitForUndelegated(toy);
    evidence.toyFinalBaseOwner = (await baseConnection().getAccountInfo(toy))?.owner.toBase58() ?? null;
  } catch (e) {
    evidence.undelegateError = errString(e);
  }

  fs.mkdirSync(path.dirname(EVIDENCE_FILE), { recursive: true });
  fs.writeFileSync(EVIDENCE_FILE, JSON.stringify(evidence, null, 2));
  console.log(`[evidence] wrote ${EVIDENCE_FILE}`);
  console.log("[summary]", JSON.stringify(evidence.summary, null, 2));
}

main().catch((e) => {
  console.error(errString(e));
  process.exit(1);
});
