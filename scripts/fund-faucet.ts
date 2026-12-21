// Top up the devnet onboarding faucet dispenser from the local main wallet.
// Usage: npm run faucet:topup [-- <sol>]
import fs from "node:fs";
import path from "node:path";
import { LAMPORTS_PER_SOL, Transaction, SystemProgram, sendAndConfirmTransaction } from "@solana/web3.js";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  REPO_ROOT,
  baseRpcUrl,
  defaultMainWalletPath,
  env,
  loadKeypairFile,
  makeConnection,
} from "./lib/devnet.ts";

const targetSol = Number(process.argv[2] ?? "2");
const targetLamports = BigInt(Math.round(targetSol * LAMPORTS_PER_SOL));
const faucetPath = path.resolve(REPO_ROOT, env("FAUCET_KEYPAIR", "keys/faucet-keypair.json"));
if (/mainnet/i.test(baseRpcUrl())) throw new Error("devnet only");

let faucet: Keypair;
if (fs.existsSync(faucetPath)) {
  faucet = loadKeypairFile(faucetPath);
} else {
  faucet = Keypair.generate();
  fs.mkdirSync(path.dirname(faucetPath), { recursive: true });
  fs.writeFileSync(faucetPath, JSON.stringify(Array.from(faucet.secretKey)), { mode: 0o600 });
  console.log(`created faucet keypair ${path.relative(REPO_ROOT, faucetPath)}`);
}

const main = loadKeypairFile(defaultMainWalletPath());
const conn = makeConnection(baseRpcUrl());
const bal = BigInt(await conn.getBalance(faucet.publicKey, "confirmed"));
console.log(`faucet   ${faucet.publicKey.toBase58()} balance ${Number(bal) / LAMPORTS_PER_SOL} SOL`);
console.log(`dispenser ${main.publicKey.toBase58()}`);
if (bal >= targetLamports) {
  console.log("faucet already at/above target");
  process.exit(0);
}
const topup = targetLamports - bal;
const mainBal = BigInt(await conn.getBalance(main.publicKey, "confirmed"));
if (mainBal < topup + 2_000_000n) {
  throw new Error(`main wallet has only ${Number(mainBal) / LAMPORTS_PER_SOL} SOL; need ${Number(topup) / LAMPORTS_PER_SOL}+`);
}
const tx = new Transaction().add(
  SystemProgram.transfer({ fromPubkey: main.publicKey, toPubkey: faucet.publicKey, lamports: topup }),
);
const sig = await sendAndConfirmTransaction(conn, tx, [main], { commitment: "confirmed" });
const after = BigInt(await conn.getBalance(faucet.publicKey, "confirmed"));
console.log(`topped up ${Number(topup) / LAMPORTS_PER_SOL} SOL sig=${sig}`);
console.log(`faucet balance now ${Number(after) / LAMPORTS_PER_SOL} SOL`);
