import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { Connection, Keypair } from "@solana/web3.js";

export const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(SERVER_DIR, "..", "..", "..");

dotenv.config({ path: path.join(REPO_ROOT, ".env") });

export function env(name: string, fallback?: string): string {
  const v = process.env[name];
  return v !== undefined && v !== "" ? v : (fallback ?? "");
}

export function expandHome(p: string): string {
  if (p.startsWith("~")) return path.join(process.env.HOME ?? "", p.slice(1));
  return p;
}

export function resolveRepoPath(p: string): string {
  return path.isAbsolute(p) ? p : path.join(REPO_ROOT, expandHome(p));
}

export const PORT = Number(env("PORT", "8787"));
export const BASE_RPC = env("SOLANA_RPC_ENDPOINT", "https://rpc.magicblock.app/devnet");
export const TEE_FQDN = env("ER_TEE_DEVNET", "https://devnet-tee.magicblock.app").replace(/\/+$/, "");
export const MAIN_WALLET_PATH = expandHome(env("SOLANA_KEYPAIR", "~/.config/solana/id.json"));
export const FAUCET_KEYPAIR_PATH = resolveRepoPath(env("FAUCET_KEYPAIR", "keys/faucet-keypair.json"));
export const FAUCET_SECRET_KEY = env("FAUCET_SECRET_KEY", "");
export const FAUCET_LAMPORTS = BigInt(env("FAUCET_LAMPORTS", "100000000")); // 0.1 SOL
export const FAUCET_MIN_BALANCE = BigInt(env("FAUCET_MIN_BALANCE", "30000000")); // 0.03 SOL

// Phase 5: server-side bot player (devnet only, keypair gitignored).
export const BOT_KEYPAIR_PATH = resolveRepoPath(env("BOT_KEYPAIR", "keys/bot-keypair.json"));
export const BOT_SECRET_KEY = env("BOT_SECRET_KEY", "");
export const BOT_MAX_ACTIVE = Number(env("BOT_MAX_ACTIVE", "4"));
export const BOT_OPEN_TTL_MS = Number(env("BOT_OPEN_TTL_MS", "600000")); // abandon unjoined bot tables after 10 min
export const BOT_MIN_RESERVE_LAMPORTS = BigInt(env("BOT_MIN_RESERVE_LAMPORTS", "50000000")); // 0.05 SOL buffer

/** Devnet only: refuse anything that looks like mainnet. */
export function assertDevnet(rpc: string): void {
  if (/mainnet/i.test(rpc)) {
    throw new Error(`refusing mainnet RPC (devnet only): ${rpc}`);
  }
}

assertDevnet(BASE_RPC);

export function loadKeypairFile(file: string): Keypair {
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  return Keypair.fromSecretKey(Uint8Array.from(raw));
}

export function loadOrCreateKeypair(file: string, mode = 0o600, inlineJsonSecret = ""): Keypair {
  if (inlineJsonSecret.trim().startsWith("[")) {
    const raw = JSON.parse(inlineJsonSecret.trim());
    return Keypair.fromSecretKey(Uint8Array.from(raw));
  }
  if (fs.existsSync(file)) return loadKeypairFile(file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const kp = Keypair.generate();
  fs.writeFileSync(file, JSON.stringify(Array.from(kp.secretKey)), { mode });
  return kp;
}

export function baseConnection(): Connection {
  return new Connection(BASE_RPC, "confirmed");
}
