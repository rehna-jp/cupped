// Phase 1 check: can a public account delegated to the TEE be read without an auth token?
// Uses the Phase 0 Spike D PublicRoll account (public, no EphemeralPermission) and private Hand
// address for contrast. Docs consulted: MagicBlock Dev Skill v0.5.3 references/delegation.md
// (PER query filtering; public accounts readable, permissioned Hand returns value:null),
// Phase 0 Spike D evidence (spike-d.json).
//
// Run: spikes/phase0/scripts/node_modules/.bin/tsx experiments/tee-public-read.ts

import fs from "node:fs";
import path from "node:path";
import { rawRpc } from "../spikes/phase0/scripts/lib.ts";

const TEE = "https://devnet-tee.magicblock.app";
const TEE_WS = "wss://devnet-tee.magicblock.app";
const PUBLIC_ROLL = "AVMW48kpv4YD8fBuw1z2f2m1kW4ZWh7scW83FsUD4QNF"; // spike-d.json PublicRoll (delegated to TEE)
const PRIVATE_HAND = "dWjnpkqMSec5tb5te7mwDLRkYjkVTazQNADpBMtr8QB"; // spike-d.json Hand (permissioned)
const EVIDENCE_FILE = path.resolve("experiments/evidence/tee-public-read.json");

async function wsSubscribeUnauth(method: string, params: any[]): Promise<any> {
  return new Promise((resolve) => {
    const ws = new WebSocket(TEE_WS);
    const timer = setTimeout(() => {
      try {
        ws.close();
      } catch {}
      resolve({ ok: false, error: "timeout" });
    }, 15_000);
    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }));
    });
    ws.addEventListener("message", (ev: any) => {
      clearTimeout(timer);
      let msg: any = null;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {}
      try {
        ws.close();
      } catch {}
      resolve({ ok: !msg?.error, response: msg });
    });
    ws.addEventListener("error", (ev: any) => {
      clearTimeout(timer);
      resolve({ ok: false, error: ev?.message ?? "ws error" });
    });
  });
}

async function main() {
  const evidence: any = {
    experiment: "tee-public-read",
    date: new Date().toISOString(),
    teeRpc: TEE,
    teeWs: TEE_WS,
    accounts: {
      publicRoll: PUBLIC_ROLL,
      privateHand: PRIVATE_HAND,
    },
    checks: {},
  };

  const publicInfo = await rawRpc(TEE, "getAccountInfo", [PUBLIC_ROLL, { encoding: "base64" }]);
  const handInfo = await rawRpc(TEE, "getAccountInfo", [PRIVATE_HAND, { encoding: "base64" }]);
  const publicValue = publicInfo.json?.result?.value;
  const handValue = handInfo.json?.result?.value;

  evidence.checks.unauthGetAccountInfo = {
    publicRoll: {
      httpStatus: publicInfo.httpStatus,
      hasValue: publicValue !== null && publicValue !== undefined,
      owner: publicValue?.owner ?? null,
      dataBase64Prefix: publicValue?.data?.[0]?.slice(0, 64) ?? null,
      dataLength: publicValue?.data?.[0] ? Buffer.from(publicValue.data[0], "base64").length : null,
    },
    privateHand: {
      httpStatus: handInfo.httpStatus,
      hasValue: handValue !== null && handValue !== undefined,
      value: handValue ?? null,
    },
  };

  // Does unauthenticated WebSocket subscription establish on the TEE for a public account?
  evidence.checks.unauthWsAccountSubscribe = await wsSubscribeUnauth("accountSubscribe", [
    PUBLIC_ROLL,
    { encoding: "base64", commitment: "confirmed" },
  ]);

  evidence.pass =
    !!publicValue &&
    publicValue.owner === "BicwpNKWVSkYtAX6NjrqfxzQbpj9d3vrLw2SH7BuoixM" &&
    handValue === null;

  fs.mkdirSync(path.dirname(EVIDENCE_FILE), { recursive: true });
  fs.writeFileSync(EVIDENCE_FILE, JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence, null, 2));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
