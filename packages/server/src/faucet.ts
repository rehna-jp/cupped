import express from "express";
import { Connection, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import {
  FAUCET_KEYPAIR_PATH,
  FAUCET_LAMPORTS,
  FAUCET_MIN_BALANCE,
  FAUCET_SECRET_KEY,
  loadOrCreateKeypair,
} from "./config";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Devnet onboarding faucet: funds browser session wallets with a small amount of devnet SOL
 * from a dedicated dispenser keypair (gitignored). Never used for mainnet or real funds.
 */
export function createFaucet(connection: Connection) {
  const dispenser = loadOrCreateKeypair(FAUCET_KEYPAIR_PATH, 0o600, FAUCET_SECRET_KEY);
  const lastFundedAt = new Map<string, number>();
  const inflight = new Set<string>();

  async function sendLamports(recipient: PublicKey, lamports: bigint): Promise<string> {
    const latest = await connection.getLatestBlockhash("confirmed");
    const tx = new Transaction({
      feePayer: dispenser.publicKey,
      blockhash: latest.blockhash,
      lastValidBlockHeight: latest.lastValidBlockHeight,
    }).add(
      SystemProgram.transfer({
        fromPubkey: dispenser.publicKey,
        toPubkey: recipient,
        lamports,
      }),
    );
    tx.sign(dispenser);
    const raw = tx.serialize();
    const sig = await connection.sendRawTransaction(raw, { skipPreflight: false, maxRetries: 3 });
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const status = await connection.getSignatureStatuses([sig], { searchTransactionHistory: false });
      const value = status.value[0];
      if (value?.err) throw new Error(`faucet transaction failed: ${JSON.stringify(value.err)}`);
      if (value && (value.confirmationStatus === "confirmed" || value.confirmationStatus === "finalized")) {
        return sig;
      }
      await sleep(400);
    }
    throw new Error("faucet transaction confirmation timed out");
  }

  const router = express.Router();

  router.get("/status", async (_req, res) => {
    try {
      const balance = await connection.getBalance(dispenser.publicKey, "confirmed");
      res.json({
        ok: true,
        faucet: dispenser.publicKey.toBase58(),
        balanceLamports: String(balance),
        amountLamports: String(FAUCET_LAMPORTS),
      });
    } catch (e: any) {
      res.status(500).json({ ok: false, error: e?.message ?? String(e) });
    }
  });

  router.post("/", async (req, res) => {
    try {
      const pubkeyStr = String(req.body?.pubkey ?? "");
      let recipient: PublicKey;
      try {
        recipient = new PublicKey(pubkeyStr);
      } catch {
        res.status(400).json({ ok: false, error: "invalid pubkey" });
        return;
      }
      const key = recipient.toBase58();
      if (inflight.has(key)) {
        res.status(429).json({ ok: false, error: "faucet request already in flight" });
        return;
      }
      const balance = BigInt(await connection.getBalance(recipient, "confirmed"));
      if (balance >= FAUCET_MIN_BALANCE) {
        res.json({
          ok: true,
          funded: false,
          reason: "already_funded",
          balanceLamports: balance.toString(),
        });
        return;
      }
      const last = lastFundedAt.get(key) ?? 0;
      if (Date.now() - last < 10_000) {
        res.status(429).json({ ok: false, error: "faucet cooldown — wait a few seconds" });
        return;
      }
      inflight.add(key);
      try {
        const dispenserBalance = BigInt(await connection.getBalance(dispenser.publicKey, "confirmed"));
        if (dispenserBalance < FAUCET_LAMPORTS + 2_000_000n) {
          res.status(503).json({
            ok: false,
            error: "devnet faucet is empty — run `npm run faucet:topup`",
            faucet: dispenser.publicKey.toBase58(),
          });
          return;
        }
        const sig = await sendLamports(recipient, FAUCET_LAMPORTS);
        lastFundedAt.set(key, Date.now());
        const newBalance = BigInt(await connection.getBalance(recipient, "confirmed"));
        res.json({
          ok: true,
          funded: true,
          sig,
          amountLamports: FAUCET_LAMPORTS.toString(),
          balanceLamports: newBalance.toString(),
        });
      } finally {
        inflight.delete(key);
      }
    } catch (e: any) {
      res.status(500).json({ ok: false, error: e?.message ?? String(e) });
    }
  });

  return { router, dispenser };
}
