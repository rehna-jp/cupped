// Shared devnet wallet / budget helpers for Cupped Phase 1.
// Measured constants come from docs/PHASE0_SPIKES.md.
// Docs: MagicBlock Dev Skill v0.5.3 references/resources.md (devnet RPC), references/vrf.md
// (base VRF fee 500,000 lamports), references/fees-and-commit-economics.md (delegation deposits).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export { LAMPORTS_PER_SOL };

// Phase 0 Spike E measured on devnet (validator 2.1.3):
export const DELEGATION_DEPOSIT_LAMPORTS = 3_118_080; // record 1,559,040 + metadata 1,559,040
export const DELEGATION_DEPOSIT_CONSUMED_WORST_CASE = 3_118_080; // cleanup charge capped by deposit
export const BASE_TX_FEE_LAMPORTS = 5_000;
export const BASE_VRF_REQUEST_FEE_LAMPORTS = 500_000; // base queue request (skill references/vrf.md)
export const DEFAULT_BOT_BANKROLL_SOL = 0.25;
export const DEFAULT_MAIN_RESERVE_SOL = 5;
export const DEFAULT_TARGET_MAIN_SOL = 12;

// Account sizes used for rent estimates (bytes). Matching planned program layouts/SPL.
export const ACCOUNT_SIZES = {
  match: 950, // conservative; actual Phase 3 Match is 8 + 593 = 601 bytes
  hand: 103, // 8 discriminator + Hand::SIZE (95) in Phase 3 layout
  vault: 275, // 8 discriminator + Vault::SIZE (267) in Phase 2 layout
  packDraw: 225, // 8 discriminator + PackDraw::SIZE (217)
  splMint: 82,
  splTokenAccount: 165,
  programAccount: 36,
  programDataOverhead: 45,
};

export function parseEnvFile(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const i = trimmed.indexOf("=");
    if (i < 0) continue;
    const key = trimmed.slice(0, i).trim();
    let value = trimmed.slice(i + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

export const fileEnv: Record<string, string> = {
  ...parseEnvFile(path.join(REPO_ROOT, ".env.example")),
  ...parseEnvFile(path.join(REPO_ROOT, ".env")),
};

export function env(key: string, fallback = ""): string {
  return process.env[key] ?? fileEnv[key] ?? fallback;
}

export function expandHome(p: string): string {
  return p.startsWith("~") ? path.join(os.homedir(), p.slice(1)) : p;
}

export function loadKeypairFile(file: string): Keypair {
  const abs = expandHome(file);
  const arr = JSON.parse(fs.readFileSync(abs, "utf8")) as number[];
  return Keypair.fromSecretKey(Uint8Array.from(arr));
}

export function defaultMainWalletPath(): string {
  return env("SOLANA_KEYPAIR", "~/.config/solana/id.json");
}

export function baseRpcUrl(): string {
  return env("SOLANA_RPC_ENDPOINT", "https://rpc.magicblock.app/devnet");
}

export function publicFaucetRpcUrl(): string {
  return env("SOLANA_PUBLIC_DEVNET_RPC", "https://api.devnet.solana.com");
}

export function makeConnection(url: string): Connection {
  return new Connection(url, "confirmed");
}

export type WalletEntry = {
  name: string;
  path: string;
  keypair: Keypair;
};

export function discoverBotWallets(botDir: string, extraPaths: string[] = []): WalletEntry[] {
  const files = new Set<string>();
  const absDir = path.resolve(REPO_ROOT, expandHome(botDir));
  if (fs.existsSync(absDir) && fs.statSync(absDir).isDirectory()) {
    for (const f of fs.readdirSync(absDir).sort()) {
      if (f.endsWith(".json")) files.add(path.join(absDir, f));
    }
  }
  for (const p of extraPaths) files.add(path.resolve(REPO_ROOT, expandHome(p)));

  const entries: WalletEntry[] = [];
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    try {
      const kp = loadKeypairFile(file);
      const base = path.basename(file).replace(/(-keypair)?\.json$/, "");
      entries.push({ name: base, path: file, keypair: kp });
    } catch {
      // ignore non-keypair json files
    }
  }
  return entries;
}

export async function getBalanceLamports(connection: Connection, pubkey: PublicKey): Promise<number> {
  return connection.getBalance(pubkey, "confirmed");
}

export function solToLamports(sol: number): number {
  return Math.round(sol * LAMPORTS_PER_SOL);
}

export function lamportsToSol(lamports: number): number {
  return lamports / LAMPORTS_PER_SOL;
}

export function fmtSol(lamports: number): string {
  return (lamports / LAMPORTS_PER_SOL).toFixed(9) + " SOL";
}

export type BudgetEstimate = {
  rentPerByteLamports: number;
  costs: {
    programDeployPeakLamports: number;
    programDeployFinalLamports: number;
    match2pNonrefundableLamports: number;
    match2pCashLamports: number;
    match6pNonrefundableLamports: number;
    match6pCashLamports: number;
    packNonrefundableLamports: number;
    packCashLamports: number;
    botBankrollTargetLamports: number;
  };
  assumptions: Record<string, string | number>;
};

export async function computeBudget(
  connection: Connection,
  opts: { programSizeKb?: number } = {}
): Promise<BudgetEstimate> {
  const programBytes = Math.round((opts.programSizeKb ?? 800) * 1024);
  const rent = async (bytes: number) =>
    connection.getMinimumBalanceForRentExemption(bytes, "confirmed");

  const [
    rentMatch,
    rentHand,
    rentVault,
    rentPackDraw,
    rentMint,
    rentAta,
    rentProgramData,
    rentProgramAccount,
  ] = await Promise.all([
    rent(ACCOUNT_SIZES.match),
    rent(ACCOUNT_SIZES.hand),
    rent(ACCOUNT_SIZES.vault),
    rent(ACCOUNT_SIZES.packDraw),
    rent(ACCOUNT_SIZES.splMint),
    rent(ACCOUNT_SIZES.splTokenAccount),
    rent(programBytes + ACCOUNT_SIZES.programDataOverhead),
    rent(ACCOUNT_SIZES.programAccount),
  ]);

  const matchCost = (players: number) => {
    const delegatedAccounts = 1 + players; // Match + one Hand per player
    const depositWorstCase = delegatedAccounts * DELEGATION_DEPOSIT_CONSUMED_WORST_CASE;
    // create_match + N joins + start_match + terminal settle (Magic Action often v1 tx)
    const baseFees = (players + 4) * BASE_TX_FEE_LAMPORTS;
    const nonrefundable = depositWorstCase + baseFees;
    const lockedRent = rentMatch + players * rentHand + rentVault;
    return { nonrefundable, cash: nonrefundable + lockedRent };
  };

  const m2 = matchCost(2);
  const m6 = matchCost(6);

  // A claimed pack: PackDraw account + 3 SPL mints + 3 owner ATAs, one base VRF request,
  // and create/request/claim base transaction fees.
  const packRent = rentPackDraw + 3 * (rentMint + rentAta);
  const packNonrefundable = BASE_VRF_REQUEST_FEE_LAMPORTS + 3 * BASE_TX_FEE_LAMPORTS;
  const packCash = packRent + packNonrefundable;

  // Deploy peak: program account + temporary buffer/programdata. The buffer rent is
  // reclaimed after deploy; final locked rent is programdata + program account.
  const programDeployFinal = rentProgramData + rentProgramAccount;
  const programDeployPeak = programDeployFinal + rentProgramData;

  return {
    rentPerByteLamports: Math.round((await rent(1000)) / 1000),
    costs: {
      programDeployPeakLamports: programDeployPeak,
      programDeployFinalLamports: programDeployFinal,
      match2pNonrefundableLamports: m2.nonrefundable,
      match2pCashLamports: m2.cash,
      match6pNonrefundableLamports: m6.nonrefundable,
      match6pCashLamports: m6.cash,
      packNonrefundableLamports: packNonrefundable,
      packCashLamports: packCash,
      botBankrollTargetLamports: solToLamports(DEFAULT_BOT_BANKROLL_SOL),
    },
    assumptions: {
      programSizeKb: Math.round(programBytes / 1024),
      delegationDepositWorstCasePerAccountLamports: DELEGATION_DEPOSIT_CONSUMED_WORST_CASE,
      baseTxFeeLamports: BASE_TX_FEE_LAMPORTS,
      baseVrfRequestFeeLamports: BASE_VRF_REQUEST_FEE_LAMPORTS,
      accountSizes: JSON.stringify(ACCOUNT_SIZES),
      note:
        "Match/pack rent is locked in accounts, not burned (SPL mints/ATAs are owned by players; " +
        "program buffer rent is reclaimed after deploy). Listed nonrefundable excludes locked rent.",
    },
  };
}

export async function requestAirdropRaw(
  faucetRpc: string,
  pubkey: PublicKey,
  lamports: number
): Promise<{ ok: true; signature: string } | { ok: false; error: string }> {
  try {
    const res = await fetch(faucetRpc, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "requestAirdrop",
        params: [pubkey.toBase58(), lamports],
      }),
    });
    const body: any = await res.json();
    if (body.error) return { ok: false, error: JSON.stringify(body.error) };
    if (!body.result) return { ok: false, error: `unexpected response: ${JSON.stringify(body)}` };
    return { ok: true, signature: String(body.result) };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}

export async function waitForSignature(
  connection: Connection,
  signature: string,
  timeoutMs = 60_000
): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = await connection.getSignatureStatuses([signature], {
      searchTransactionHistory: true,
    });
    const st = res.value[0];
    if (st?.err) return false;
    if (
      st &&
      (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")
    ) {
      return true;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

export async function transferSol(
  connection: Connection,
  from: Keypair,
  to: PublicKey,
  lamports: number
): Promise<string> {
  const tx = new Transaction().add(
    SystemProgram.transfer({
      fromPubkey: from.publicKey,
      toPubkey: to,
      lamports,
    })
  );
  return sendAndConfirmTransaction(connection, tx, [from], {
    commitment: "confirmed",
  });
}
