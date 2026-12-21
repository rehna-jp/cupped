// Top up the devnet onboarding faucet dispenser and the Phase 5 bot wallet from the local
// devnet main wallet. Usage: npm run faucet:topup [-- <faucet sol target>]
import fs from "node:fs";
import path from "node:path";
import { LAMPORTS_PER_SOL, Transaction, SystemProgram, sendAndConfirmTransaction } from "@solana/web3.js";
import { Keypair } from "@solana/web3.js";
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
// Bot: keep at least BOT_MIN_SOL; when low refill to BOT_TARGET_SOL (default 0.5 SOL).
const botTargetSol = Number(env("BOT_TARGET_SOL", "0.5"));
const botMinSol = Number(env("BOT_MIN_SOL", "0.15"));
const botTargetLamports = BigInt(Math.round(botTargetSol * LAMPORTS_PER_SOL));
const botMinLamports = BigInt(Math.round(botMinSol * LAMPORTS_PER_SOL));
const botPath = path.resolve(REPO_ROOT, env("BOT_KEYPAIR", "keys/bot-keypair.json"));
if (/mainnet/i.test(baseRpcUrl())) throw new Error("devnet only");

function loadOrCreate(file: string, label: string): Keypair {
  if (fs.existsSync(file)) return loadKeypairFile(file);
  const kp = Keypair.generate();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
  console.log(`created ${label} keypair ${path.relative(REPO_ROOT, file)}`);
  return kp;
}

const faucet = loadOrCreate(faucetPath, "faucet");
const bot = loadOrCreate(botPath, "bot");
const main = loadKeypairFile(defaultMainWalletPath());
const conn = makeConnection(baseRpcUrl());

const faucetBal = BigInt(await conn.getBalance(faucet.publicKey, "confirmed"));
const botBal = BigInt(await conn.getBalance(bot.publicKey, "confirmed"));
console.log(`faucet   ${faucet.publicKey.toBase58()} balance ${Number(faucetBal) / LAMPORTS_PER_SOL} SOL`);
console.log(`bot      ${bot.publicKey.toBase58()} balance ${Number(botBal) / LAMPORTS_PER_SOL} SOL`);
console.log(`dispenser ${main.publicKey.toBase58()}`);

const faucetTopup = faucetBal >= targetLamports ? 0n : targetLamports - faucetBal;
const botTopup = botBal >= botMinLamports ? 0n : botTargetLamports - botBal;
if (faucetTopup === 0n && botTopup === 0n) {
  console.log("faucet and bot are already at/above their targets");
  process.exit(0);
}

const needed = faucetTopup + botTopup;
const mainBal = BigInt(await conn.getBalance(main.publicKey, "confirmed"));
if (mainBal < needed + 2_000_000n) {
  throw new Error(
    `main wallet has only ${Number(mainBal) / LAMPORTS_PER_SOL} SOL; need ${Number(needed) / LAMPORTS_PER_SOL}+`,
  );
}

async function send(recipient: typeof bot.publicKey, lamports: bigint, label: string) {
  if (lamports <= 0n) return;
  const tx = new Transaction().add(
    SystemProgram.transfer({ fromPubkey: main.publicKey, toPubkey: recipient, lamports }),
  );
  const sig = await sendAndConfirmTransaction(conn, tx, [main], { commitment: "confirmed" });
  const after = BigInt(await conn.getBalance(recipient, "confirmed"));
  console.log(
    `topped up ${label} ${Number(lamports) / LAMPORTS_PER_SOL} SOL sig=${sig}; ${label} balance now ${Number(after) / LAMPORTS_PER_SOL} SOL`,
  );
}

await send(faucet.publicKey, faucetTopup, "faucet");
await send(bot.publicKey, botTopup, "bot");
