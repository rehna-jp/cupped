// MagicBlock Private ER (TEE) authentication. Mirrors the SDK's getAuthToken (v0.18.2,
// access-control/auth.js) using fetch + tweetnacl + bs58 so the browser bundle stays small.
// Docs: docs/MAGICBLOCK_NOTES.md "TEE auth".
import bs58 from "bs58";
import nacl from "tweetnacl";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { DEFAULT_TEE_FQDN } from "./constants.js";

export interface TeeAuth {
  token: string;
  expiresAt: number;
  endpoint: string;
  fqdn: string;
}

export async function getTeeAuth(
  fqdn: string,
  publicKey: PublicKey,
  signMessage: (message: Uint8Array) => Promise<Uint8Array>,
): Promise<TeeAuth> {
  const base = fqdn.replace(/\/+$/, "");
  const params = new URLSearchParams({ pubkey: publicKey.toBase58() });
  const challengeRes = await fetch(`${base}/auth/challenge?${params.toString()}`);
  const challengeJson: any = await challengeRes.json().catch(() => ({}));
  if (typeof challengeJson.error === "string" && challengeJson.error.length > 0) {
    throw new Error(`TEE challenge failed: ${challengeJson.error}`);
  }
  const challenge = challengeJson.challenge;
  if (typeof challenge !== "string" || challenge.length === 0) {
    throw new Error("No challenge received from Private ER");
  }
  const message = new TextEncoder().encode(challenge);
  const signature = await signMessage(message);
  const authRes = await fetch(`${base}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      pubkey: publicKey.toBase58(),
      challenge,
      signature: bs58.encode(signature),
    }),
  });
  const authJson: any = await authRes.json().catch(() => ({}));
  if (authRes.status !== 200 || typeof authJson.token !== "string") {
    throw new Error(`Failed to authenticate with Private ER: ${authJson.error ?? authRes.status}`);
  }
  return {
    token: authJson.token,
    expiresAt: typeof authJson.expiresAt === "number" ? authJson.expiresAt : Date.now() + 86_400_000,
    endpoint: `${base}?token=${encodeURIComponent(authJson.token)}`,
    fqdn: base,
  };
}

export function getTeeAuthForKeypair(
  kp: Keypair,
  fqdn: string = DEFAULT_TEE_FQDN,
): Promise<TeeAuth> {
  return getTeeAuth(fqdn, kp.publicKey, async (message) =>
    nacl.sign.detached(message, kp.secretKey),
  );
}

export function teeConnection(auth: TeeAuth): Connection {
  return new Connection(auth.endpoint, "confirmed");
}

/** Read an account without any auth token (public TEE data only, e.g. Match). */
export async function readTeeAccountUnauth(
  address: PublicKey,
  fqdn: string = DEFAULT_TEE_FQDN,
): Promise<{ owner: string; lamports: number; data: Buffer } | null> {
  const url = fqdn.replace(/\/+$/, "");
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "getAccountInfo",
          params: [address.toBase58(), { encoding: "base64", commitment: "confirmed" }],
        }),
      });
      const json: any = await res.json().catch(() => null);
      const value = json?.result?.value;
      if (!value) return null;
      const data = Buffer.from(value.data?.[0] ?? "", "base64");
      return { owner: value.owner, lamports: value.lamports ?? 0, data };
    } catch (e) {
      lastError = e;
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  throw lastError;
}
