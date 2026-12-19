// Devnet SOL top-up / distribution script for Cupped.
// - Tops up the main devnet wallet via requestAirdrop (MagicBlock devnet RPC; chunked)
//   when it is below --target-main-sol.
// - Tops up bot wallets from the main wallet (SystemProgram.transfer) to --target-bot-sol,
//   keeping --reserve-sol in the main wallet.
//
// Usage:
//   npm run topup:devnet -- --dry-run
//   npm run topup:devnet
//   npm run topup:devnet -- --target-main-sol 12 --target-bot-sol 0.25 --reserve-sol 5
//   npm run topup:devnet -- --bot-dir keys/bots --no-airdrop
//
// Docs: MagicBlock Dev Skill references/resources.md (devnet RPC). Verified 2026-12-19:
// https://rpc.magicblock.app/devnet requestAirdrop works (finalized); public
// https://api.devnet.solana.com returns HTTP 410 "RPC faucet is closed"; fallback web faucet:
// https://faucet.solana.com/.

import {
  DEFAULT_BOT_BANKROLL_SOL,
  DEFAULT_MAIN_RESERVE_SOL,
  DEFAULT_TARGET_MAIN_SOL,
  LAMPORTS_PER_SOL,
  baseRpcUrl,
  defaultMainWalletPath,
  discoverBotWallets,
  env,
  fmtSol,
  getBalanceLamports,
  loadKeypairFile,
  makeConnection,
  publicFaucetRpcUrl,
  requestAirdropRaw,
  solToLamports,
  transferSol,
  waitForSignature,
} from "./lib/devnet.ts";

function argValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i >= 0 && i + 1 < args.length) return args[i + 1];
  const pref = args.find((a) => a.startsWith(name + "="));
  if (pref) return pref.slice(name.length + 1);
  return undefined;
}

function argValues(args: string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name && i + 1 < args.length) out.push(args[i + 1]!);
    const pref = args[i]!;
    if (pref.startsWith(name + "=")) out.push(pref.slice(name.length + 1));
  }
  return out;
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const noAirdrop = args.includes("--no-airdrop");
  const walletPath = argValue(args, "--wallet") ?? defaultMainWalletPath();
  const botDir = argValue(args, "--bot-dir") ?? "keys/bots";
  const extraBots = argValues(args, "--bot");
  const mainRpc = argValue(args, "--rpc") ?? baseRpcUrl();
  const faucetRpc = argValue(args, "--faucet-rpc") ?? env("SOLANA_FAUCET_RPC", mainRpc);
  const targetMainSol = Number(argValue(args, "--target-main-sol") ?? DEFAULT_TARGET_MAIN_SOL);
  const targetBotSol = Number(argValue(args, "--target-bot-sol") ?? DEFAULT_BOT_BANKROLL_SOL);
  const reserveSol = Number(argValue(args, "--reserve-sol") ?? DEFAULT_MAIN_RESERVE_SOL);
  const chunkSol = Number(argValue(args, "--chunk-sol") ?? 1);

  if (!(targetMainSol >= 0) || !(targetBotSol >= 0) || !(reserveSol >= 0) || !(chunkSol > 0)) {
    throw new Error("Invalid numeric option (targets/reserve must be >= 0, chunk > 0)");
  }

  const connection = makeConnection(mainRpc);
  const main = loadKeypairFile(walletPath);
  const bots = discoverBotWallets(botDir, extraBots);
  let mainBalance = await getBalanceLamports(connection, main.publicKey);

  console.log(`Main wallet: ${main.publicKey.toBase58()} (${walletPath})`);
  console.log(`  RPC: ${mainRpc}`);
  console.log(`  Faucet RPC: ${noAirdrop ? "(disabled)" : faucetRpc}`);
  console.log(`  Balance: ${fmtSol(mainBalance)}`);

  const botPlans = await Promise.all(
    bots.map(async (b) => {
      const balance = await getBalanceLamports(connection, b.keypair.publicKey);
      const target = solToLamports(targetBotSol);
      return {
        ...b,
        balance,
        target,
        shortfall: Math.max(0, target - balance),
      };
    })
  );
  const totalBotShortfall = botPlans.reduce((s, b) => s + b.shortfall, 0);

  console.log(`Bot wallets (${bots.length}):`);
  for (const b of botPlans) {
    console.log(
      `  - ${b.name} ${b.keypair.publicKey.toBase58()}: ${fmtSol(b.balance)}` +
        (b.shortfall > 0 ? ` -> need ${fmtSol(b.shortfall)}` : " (ok)")
    );
  }

  const reserveLamports = solToLamports(reserveSol);
  const desiredMain = Math.max(
    solToLamports(targetMainSol),
    totalBotShortfall + reserveLamports
  );
  const airdropNeed = Math.max(0, desiredMain - mainBalance);
  const chunkLamports = solToLamports(chunkSol);

  console.log("");
  console.log(
    `Plan: main target ${fmtSol(desiredMain)}; bot shortfall ${fmtSol(totalBotShortfall)}; ` +
      `airdrop needed ${fmtSol(airdropNeed)}; reserve ${fmtSol(reserveLamports)}`
  );

  if (dryRun) {
    if (airdropNeed > 0) {
      const requests = Math.ceil(airdropNeed / chunkLamports);
      console.log(
        `[dry-run] would request ${requests} faucet airdrop(s) of up to ${fmtSol(chunkLamports)} each`
      );
    }
    for (const b of botPlans) {
      if (b.shortfall > 0) {
        console.log(`[dry-run] would transfer ${fmtSol(b.shortfall)} to bot ${b.name}`);
      }
    }
    if (airdropNeed === 0 && totalBotShortfall === 0) console.log("[dry-run] nothing to do");
    return;
  }

  // 1. Faucet top-up for main wallet.
  let faucetWarning: string | null = null;
  if (airdropNeed > 0 && !noAirdrop) {
    let remaining = airdropNeed;
    let attempts = 0;
    while (remaining > 0 && attempts < 8) {
      attempts++;
      const amount = Math.min(chunkLamports, remaining);
      const res = await requestAirdropRaw(faucetRpc, main.publicKey, amount);
      if (!res.ok) {
        faucetWarning = `Faucet refused ${fmtSol(amount)} from ${faucetRpc}: ${res.error}`;
        console.warn(`[warn] ${faucetWarning}`);
        break;
      }
      console.log(`[airdrop] requested ${fmtSol(amount)}: ${res.signature}`);
      const confirmed = await waitForSignature(connection, res.signature, 60_000);
      if (!confirmed) {
        faucetWarning = `Airdrop ${res.signature} not confirmed within 60s`;
        console.warn(`[warn] ${faucetWarning}`);
        break;
      }
      remaining -= amount;
    }
    mainBalance = await getBalanceLamports(connection, main.publicKey);
    console.log(`[airdrop] main balance now ${fmtSol(mainBalance)}`);
  } else if (airdropNeed > 0 && noAirdrop) {
    faucetWarning = "Airdrop disabled with --no-airdrop; main wallet below desired target";
    console.warn(`[warn] ${faucetWarning}`);
  }

  // 2. Fund bots from main wallet while keeping reserve.
  let botFailure: string | null = null;
  for (const b of botPlans) {
    if (b.shortfall <= 0) continue;
    mainBalance = await getBalanceLamports(connection, main.publicKey);
    const spendable = Math.max(0, mainBalance - reserveLamports);
    if (spendable <= 0) {
      botFailure = `Main wallet reserve (${fmtSol(reserveLamports)}) reached; skipping bot ${b.name}`;
      console.warn(`[warn] ${botFailure}`);
      break;
    }
    const amount = Math.min(b.shortfall, spendable);
    // Leave room for the network fee.
    const sendAmount = Math.max(0, amount - 5_000);
    if (sendAmount <= 0) {
      botFailure = `Insufficient spendable balance to fund bot ${b.name}`;
      console.warn(`[warn] ${botFailure}`);
      break;
    }
    try {
      const sig = await transferSol(connection, main, b.keypair.publicKey, sendAmount);
      console.log(`[fund] ${b.name} +${fmtSol(sendAmount)}: ${sig}`);
    } catch (e: any) {
      botFailure = `Transfer to bot ${b.name} failed: ${e?.message ?? e}`;
      console.warn(`[warn] ${botFailure}`);
      break;
    }
  }

  // 3. Final status.
  mainBalance = await getBalanceLamports(connection, main.publicKey);
  console.log("");
  console.log(`Final main balance: ${fmtSol(mainBalance)}`);
  let remainingShortfall = 0;
  for (const b of botPlans) {
    const bal = await getBalanceLamports(connection, b.keypair.publicKey);
    const short = Math.max(0, b.target - bal);
    remainingShortfall += short;
    console.log(
      `  bot ${b.name}: ${fmtSol(bal)}` + (short > 0 ? ` (still short ${fmtSol(short)})` : "")
    );
  }

  if (faucetWarning || botFailure || remainingShortfall > 0) {
    console.log("");
    if (faucetWarning) {
      console.log("Faucet tips:");
      console.log("  - Default working faucet RPC on devnet is https://rpc.magicblock.app/devnet");
      console.log("    (public https://api.devnet.solana.com currently returns 410: RPC faucet closed).");
      console.log("  - Web faucet: https://faucet.solana.com/");
      console.log(`  - Or: solana airdrop 1 ${main.publicKey.toBase58()} --url https://rpc.magicblock.app/devnet`);
      console.log("  - Override with --faucet-rpc <url> or SOLANA_FAUCET_RPC=<url>.");
      console.log(`  - Public devnet RPC (optional): ${publicFaucetRpcUrl()}`);
    }
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
