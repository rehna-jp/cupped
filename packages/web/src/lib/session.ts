import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";

const STORAGE_KEY = "cupped.session.v1";

export interface StoredSession {
  version: 1;
  secretKey: number[];
  createdAt: string;
}

function readStored(): StoredSession | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed?.secretKey) || parsed.secretKey.length !== 64) return null;
    return parsed as StoredSession;
  } catch {
    return null;
  }
}

function persist(kp: Keypair): void {
  const data: StoredSession = {
    version: 1,
    secretKey: Array.from(kp.secretKey),
    createdAt: new Date().toISOString(),
  };
  localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
}

export function loadOrCreateSessionKeypair(): Keypair {
  const stored = readStored();
  if (stored) {
    try {
      return Keypair.fromSecretKey(Uint8Array.from(stored.secretKey));
    } catch {
      // fall through to a fresh session
    }
  }
  const kp = Keypair.generate();
  persist(kp);
  return kp;
}

/** Accept either a JSON array of 64 bytes or a base58-encoded 64-byte secret key. */
export function importSessionKeypair(input: string): Keypair {
  const text = input.trim();
  let bytes: Uint8Array;
  if (text.startsWith("[")) {
    const arr = JSON.parse(text);
    if (!Array.isArray(arr)) throw new Error("Expected a JSON array of secret key bytes");
    bytes = Uint8Array.from(arr);
  } else {
    bytes = bs58.decode(text);
  }
  if (bytes.length === 32) {
    return Keypair.fromSeed(bytes);
  }
  if (bytes.length !== 64) throw new Error("Secret key must be 64 bytes (or a 32-byte seed)");
  return Keypair.fromSecretKey(bytes);
}

export function replaceSessionKeypair(kp: Keypair): void {
  persist(kp);
  // Notify the same-tab session hook.
  window.dispatchEvent(new CustomEvent("cupped:session-changed"));
}
