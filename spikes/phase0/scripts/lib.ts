// Shared helpers for the Cupped Phase 0 devnet risk spikes.
// Docs/sources consulted for the MagicBlock client flow:
// - MagicBlock Dev Skill v0.5.3 references/typescript-setup.md (dual connections, router status,
//   GetCommitmentSignature, base settlement tx v1)
// - https://docs.magicblock.gg/pages/private-ephemeral-rollups-pers/how-to-guide/quickstart
//   (getAuthToken, ?token= TEE connection, ER-local EphemeralPermission flow)
// - references/resources.md (base RPC / router endpoints)

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import anchor from "@coral-xyz/anchor";
const { AnchorProvider, Program, BN } = anchor;
import nacl from "tweetnacl";
import { Keypair, PublicKey, Connection, LAMPORTS_PER_SOL } from "@solana/web3.js";
import {
  getAuthToken,
  GetCommitmentSignature,
  permissionPdaFromAccount,
  EPHEMERAL_VAULT_ID,
  MAGIC_PROGRAM_ID,
  MAGIC_CONTEXT_ID,
  PERMISSION_PROGRAM_ID,
  DELEGATION_PROGRAM_ID,
  ConnectionMagicRouter,
} from "@magicblock-labs/ephemeral-rollups-sdk";

export {
  BN,
  Keypair,
  PublicKey,
  Keypair as Web3Keypair,
  Connection,
  LAMPORTS_PER_SOL,
  GetCommitmentSignature,
  permissionPdaFromAccount,
  EPHEMERAL_VAULT_ID,
  MAGIC_PROGRAM_ID,
  MAGIC_CONTEXT_ID,
  PERMISSION_PROGRAM_ID,
  DELEGATION_PROGRAM_ID,
  ConnectionMagicRouter,
};

export const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const bs58: { encode: (buf: Uint8Array) => string; decode: (s: string) => Uint8Array } =
  anchor.utils.bytes.bs58;
export const SPIKE_DIR = path.resolve(SCRIPTS_DIR, "..");
export const REPO_ROOT = path.resolve(SPIKE_DIR, "..", "..");
export const EVIDENCE_DIR = path.join(SPIKE_DIR, "evidence");
export const PROGRAMS = {
  delegation: "DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh",
  magic: "Magic11111111111111111111111111111111111111",
  magicContext: "MagicContext1111111111111111111111111111111",
  permission: "ACLseoPoyC3cBqoUtkbjZ4aDrkurZW86v19pXz2XQnp1",
  vrf: "Vrf1RNUjXmQGjmQrQLvJHs9SNkvDJEsRVFPkfSQUwGz",
  baseQueue: "Cuj97ggrhhidhbu39TijNVqE74xvKJ69gDervRUXAxGh",
  ephemeralQueue: "5hBR571xnXppuCPveTrctfTU7tJLSN94nq7kv7FRK5Tc",
};

// ---------- env ----------
function parseEnvFile(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const i = t.indexOf("=");
    if (i < 0) continue;
    const k = t.slice(0, i).trim();
    let v = t.slice(i + 1).trim();
    if (
      (v.startsWith('"') && v.endsWith('"')) ||
      (v.startsWith("'") && v.endsWith("'"))
    ) {
      v = v.slice(1, -1);
    }
    out[k] = v;
  }
  return out;
}
const fileEnv = {
  ...parseEnvFile(path.join(REPO_ROOT, ".env.example")),
  ...parseEnvFile(path.join(REPO_ROOT, ".env")),
};
export function env(key: string, fallback = ""): string {
  return process.env[key] ?? fileEnv[key] ?? fallback;
}
export function requireEnv(key: string): string {
  const v = env(key);
  if (!v) throw new Error(`Missing env ${key}`);
  return v;
}

export const BASE_RPC = requireEnv("SOLANA_RPC_ENDPOINT");
export const ROUTER_ENDPOINT = requireEnv("ROUTER_ENDPOINT");
export const PROGRAM_ID = new PublicKey(requireEnv("SPIKE_PROGRAM_ID"));
export const VALIDATOR_AS = new PublicKey(requireEnv("VALIDATOR_AS"));
export const VALIDATOR_US = new PublicKey(requireEnv("VALIDATOR_US"));
export const VALIDATOR_EU = new PublicKey(requireEnv("VALIDATOR_EU"));
export const VALIDATOR_TEE = new PublicKey(requireEnv("VALIDATOR_TEE"));
export const TEE_FQDN = "https://devnet-tee.magicblock.app";

// ---------- keypairs / wallets ----------
export function expandHome(p: string): string {
  return p.startsWith("~") ? path.join(os.homedir(), p.slice(1)) : p;
}
export function loadKeypairFile(file: string): Keypair {
  const arr = JSON.parse(fs.readFileSync(expandHome(file), "utf8"));
  return Keypair.fromSecretKey(Uint8Array.from(arr));
}
export function loadMainWallet(): Keypair {
  return loadKeypairFile(env("SOLANA_KEYPAIR", "~/.config/solana/id.json"));
}
export function loadOrCreateWallet(name: string): Keypair {
  const dir = path.join(SCRIPTS_DIR, "keys");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}-keypair.json`);
  if (fs.existsSync(file)) return loadKeypairFile(file);
  const kp = Keypair.generate();
  fs.writeFileSync(file, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
  return kp;
}
export function anchorWallet(kp: Keypair) {
  return {
    publicKey: kp.publicKey,
    payer: kp,
    signTransaction: async (tx: any) => {
      if (tx.sign) tx.sign(kp);
      else tx.partialSign(kp);
      return tx;
    },
    signAllTransactions: async (txs: any[]) => {
      for (const tx of txs) {
        if (tx.sign) tx.sign(kp);
        else tx.partialSign(kp);
      }
      return txs;
    },
  };
}

// ---------- connections / program ----------
let cachedIdl: any | null = null;
export function loadIdl(): any {
  if (cachedIdl) return cachedIdl;
  const p = path.join(SPIKE_DIR, "anchor", "target", "idl", "phase0_spike.json");
  cachedIdl = JSON.parse(fs.readFileSync(p, "utf8"));
  return cachedIdl;
}
export function baseConnection(): Connection {
  return new Connection(BASE_RPC, "confirmed");
}
export function makeClient(connection: Connection, kp: Keypair) {
  const wallet = anchorWallet(kp);
  const provider = new AnchorProvider(connection, wallet as any, {
    commitment: "confirmed",
    preflightCommitment: "confirmed",
  });
  const program = new Program(loadIdl(), provider);
  return { provider, program, wallet, connection };
}
export function baseClient(kp: Keypair) {
  return makeClient(baseConnection(), kp);
}
export function erClient(endpoint: string, kp: Keypair) {
  return makeClient(new Connection(endpoint, "confirmed"), kp);
}

export async function getRouterStatus(account: PublicKey): Promise<any> {
  const res = await fetch(ROUTER_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "getDelegationStatus",
      params: [account.toBase58()],
    }),
  });
  const body: any = await res.json();
  if (body.error) throw new Error(`router: ${JSON.stringify(body.error)}`);
  return body.result;
}

export function httpsFqdn(fqdn: string): string {
  const clean = fqdn.replace(/\/+$/, "");
  return clean.startsWith("http") ? clean : `https://${clean}`;
}

export async function erEndpointForDelegated(
  account: PublicKey,
  expectedFqdnHint?: string
): Promise<{ fqdn: string; endpoint: string; status: any }> {
  const status = await getRouterStatus(account);
  if (!status?.isDelegated || !status?.fqdn) {
    throw new Error(
      `Account ${account.toBase58()} not delegated according to router: ${JSON.stringify(status)}`
    );
  }
  const endpoint = httpsFqdn(status.fqdn);
  if (expectedFqdnHint && !endpoint.includes(expectedFqdnHint)) {
    console.warn(`[warn] router fqdn ${endpoint} does not match hint ${expectedFqdnHint}`);
  }
  return { fqdn: endpoint, endpoint, status };
}

export async function getTeeAuth(rpcUrl: string, kp: Keypair) {
  const base = rpcUrl.replace(/\/+$/, "");
  const { token, expiresAt } = await getAuthToken(
    base,
    kp.publicKey,
    async (message: Uint8Array) =>
      Promise.resolve(nacl.sign.detached(message, kp.secretKey))
  );
  const endpoint = `${base}?token=${encodeURIComponent(token)}`;
  return { base, token, expiresAt, endpoint };
}
export async function teeClient(kp: Keypair) {
  const auth = await getTeeAuth(TEE_FQDN, kp);
  return { ...erClient(auth.endpoint, kp), auth };
}

// ---------- rpc / polling helpers ----------
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitFor<T>(
  fn: () => Promise<T | null | undefined | false>,
  opts: { timeoutMs?: number; intervalMs?: number; label?: string } = {}
): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const intervalMs = opts.intervalMs ?? 1_000;
  const start = Date.now();
  let lastErr: any = null;
  while (Date.now() - start < timeoutMs) {
    try {
      const v = await fn();
      if (v) return v as T;
    } catch (e) {
      lastErr = e;
    }
    await sleep(intervalMs);
  }
  throw new Error(
    `Timeout waiting for ${opts.label ?? "condition"} after ${timeoutMs}ms` +
      (lastErr ? ` (last error: ${errString(lastErr)})` : "")
  );
}

export function errString(e: any): string {
  if (!e) return String(e);
  const parts = [e.message ?? String(e)];
  if (e.logs) parts.push(`logs: ${JSON.stringify(e.logs)}`);
  if (e.error?.errorLogs) parts.push(`errorLogs: ${JSON.stringify(e.error.errorLogs)}`);
  if (e.code) parts.push(`code: ${e.code}`);
  return parts.join(" | ");
}

export async function rawRpc(url: string, method: string, params: any[]) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { httpStatus: res.status, ok: res.ok, json, text };
}

export async function ensureLamports(
  connection: Connection,
  payer: Keypair,
  recipient: PublicKey,
  minLamports: number
) {
  const bal = await connection.getBalance(recipient);
  const need = minLamports - bal;
  if (need <= 0) return null;
  const tx = new anchor.web3.Transaction().add(
    anchor.web3.SystemProgram.transfer({
      fromPubkey: payer.publicKey,
      toPubkey: recipient,
      lamports: need,
    })
  );
  const sig = await connection.sendTransaction(tx, [payer], { preflightCommitment: "confirmed" });
  await connection.confirmTransaction(sig, "confirmed");
  return sig;
}

export async function measure<T>(fn: () => Promise<T>): Promise<{ ms: number; value: T }> {
  const t0 = performance.now();
  const value = await fn();
  return { ms: Math.round(performance.now() - t0), value };
}

export function saveEvidence(name: string, data: any) {
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  const file = path.join(EVIDENCE_DIR, `${name}.json`);
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
  console.log(`[evidence] wrote ${file}`);
  return file;
}

export function b64(u8: Uint8Array | Buffer): string {
  return Buffer.from(u8).toString("base64");
}

export async function waitForDelegated(
  account: PublicKey,
  expectedOwner: PublicKey = PROGRAM_ID,
  timeoutMs = 60_000
) {
  return waitFor(
    async () => {
      const status = await getRouterStatus(account);
      const info = await baseConnection().getAccountInfo(account);
      const routerOk = status?.isDelegated === true;
      const ownerOk = info?.owner.equals(new PublicKey(PROGRAMS.delegation)) || false;
      if (routerOk && ownerOk) return { status, info };
      return null;
    },
    { timeoutMs, intervalMs: 1000, label: "delegated state propagation" }
  );
}

export async function waitForUndelegated(
  account: PublicKey,
  timeoutMs = 60_000
) {
  return waitFor(
    async () => {
      const status = await getRouterStatus(account);
      const info = await baseConnection().getAccountInfo(account);
      const ok = status?.isDelegated === false && info?.owner.equals(PROGRAM_ID);
      if (ok) return { status, info };
      return null;
    },
    { timeoutMs, intervalMs: 1000, label: "undelegated state propagation" }
  );
}

export function pda(seeds: (Buffer | Uint8Array | string)[], programId: PublicKey = PROGRAM_ID) {
  const bufs = seeds.map((s) => (typeof s === "string" ? Buffer.from(s) : Buffer.from(s)));
  return PublicKey.findProgramAddressSync(bufs, programId)[0];
}

export const SEEDS = {
  toy: "toy",
  hand: "hand",
  roll: "roll",
  leaderboard: "leaderboard",
  collection: "collection",
  mintAuthority: "mint_authority",
  draw: "draw",
  itemMint: "item_mint",
  listing: "listing",
};

export function toyPda(authority: PublicKey) {
  return pda([SEEDS.toy, authority.toBuffer()]);
}
export function handPda(owner: PublicKey) {
  return pda([SEEDS.hand, owner.toBuffer()]);
}
export function rollPda(hand: PublicKey) {
  return pda([SEEDS.roll, hand.toBuffer()]);
}
export function leaderboardPda() {
  return pda([SEEDS.leaderboard]);
}
export function collectionPda() {
  return pda([SEEDS.collection]);
}
export function mintAuthorityPda() {
  return pda([SEEDS.mintAuthority]);
}
export function drawPda(owner: PublicKey, drawId: bigint | number) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(drawId));
  return pda([SEEDS.draw, owner.toBuffer(), b]);
}
export function itemMintPda(draw: PublicKey, index: number) {
  return pda([SEEDS.itemMint, draw.toBuffer(), Buffer.from([index])]);
}
export function listingPda(seller: PublicKey, mint: PublicKey) {
  return pda([SEEDS.listing, seller.toBuffer(), mint.toBuffer()]);
}

export async function fetchAccountData(connection: Connection, account: PublicKey) {
  const info = await connection.getAccountInfo(account);
  if (!info) return null;
  return {
    owner: info.owner.toBase58(),
    lamports: info.lamports,
    dataLen: info.data.length,
    dataBase64: b64(info.data),
    dataHexPrefix: info.data.subarray(0, 64).toString("hex"),
  };
}
