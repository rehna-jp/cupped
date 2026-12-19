// Devnet SOL budget report for Cupped.
// Usage:
//   npm run budget:devnet
//   npm run budget:devnet -- --json --program-kb 800 --bot-dir keys/bots
//
// Sources: measured Phase 0 costs (docs/PHASE0_SPIKES.md), MagicBlock Dev Skill v0.5.3
// references/fees-and-commit-economics.md and references/vrf.md, live rent from RPC.

import {
  DELEGATION_DEPOSIT_CONSUMED_WORST_CASE,
  LAMPORTS_PER_SOL,
  baseRpcUrl,
  computeBudget,
  defaultMainWalletPath,
  discoverBotWallets,
  fmtSol,
  getBalanceLamports,
  lamportsToSol,
  loadKeypairFile,
  makeConnection,
  solToLamports,
} from "./lib/devnet.ts";

function argValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i >= 0 && i + 1 < args.length) return args[i + 1];
  const pref = args.find((a) => a.startsWith(name + "="));
  if (pref) return pref.slice(name.length + 1);
  return undefined;
}

async function main() {
  const args = process.argv.slice(2);
  const json = args.includes("--json");
  const programKb = Number(argValue(args, "--program-kb") ?? 800);
  const botDir = argValue(args, "--bot-dir") ?? "keys/bots";
  const walletPath = argValue(args, "--wallet") ?? defaultMainWalletPath();
  const rpc = argValue(args, "--rpc") ?? baseRpcUrl();

  const connection = makeConnection(rpc);
  const main = loadKeypairFile(walletPath);
  const mainLambda = await getBalanceLamports(connection, main.publicKey);
  const budget = await computeBudget(connection, { programSizeKb: programKb });
  const bots = discoverBotWallets(botDir);
  const botBalances = await Promise.all(
    bots.map(async (b) => ({
      name: b.name,
      pubkey: b.keypair.publicKey.toBase58(),
      lamports: await getBalanceLamports(connection, b.keypair.publicKey),
    }))
  );

  const c = budget.costs;
  const postDeployLamports = Math.max(0, mainLambda - c.programDeployFinalLamports);
  const remainingDemoLamports =
    postDeployLamports -
    c.match2pNonrefundableLamports * 20 -
    c.packCashLamports * 20;

  const report = {
    date: new Date().toISOString(),
    rpc,
    mainWallet: {
      path: walletPath,
      pubkey: main.publicKey.toBase58(),
      balanceLamports: mainLambda,
      balanceSol: lamportsToSol(mainLambda),
    },
    bots: botBalances.map((b) => ({
      ...b,
      balanceSol: lamportsToSol(b.lamports),
    })),
    costs: {
      ...c,
      costsSol: Object.fromEntries(
        Object.entries(c).map(([k, v]) => [k, lamportsToSol(v as number)])
      ),
      match2pPerPlayerDepositWorstCaseLamports: DELEGATION_DEPOSIT_CONSUMED_WORST_CASE,
    },
    assumptions: budget.assumptions,
    runway: {
      postDeployAvailableLamports: postDeployLamports,
      postDeployAvailableSol: lamportsToSol(postDeployLamports),
      matches2pAfterDeploy: Math.floor(postDeployLamports / c.match2pNonrefundableLamports),
      matches6pAfterDeploy: Math.floor(postDeployLamports / c.match6pNonrefundableLamports),
      packsAfterDeploy: Math.floor(postDeployLamports / c.packCashLamports),
      demoAfterDeployAnd20Matches20PacksLamports: remainingDemoLamports,
      demoAfterDeployAnd20Matches20PacksSol: lamportsToSol(remainingDemoLamports),
      coversDeployPeak: mainLambda >= c.programDeployPeakLamports,
    },
  };

  if (json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  const sol = (l: number) => fmtSol(l);
  console.log("Cupped devnet SOL budget");
  console.log(`RPC: ${rpc}`);
  console.log(
    `Main wallet ${main.publicKey.toBase58()}: ${sol(mainLambda)} (${mainLambda} lamports)`
  );
  if (botBalances.length) {
    console.log(`Bot wallets (${botDir}):`);
    for (const b of botBalances) {
      const shortfall = Math.max(0, c.botBankrollTargetLamports - b.lamports);
      console.log(
        `  - ${b.name} ${b.pubkey}: ${sol(b.lamports)}` +
          (shortfall > 0 ? ` (needs ${sol(shortfall)} to reach bot target)` : " (ok)")
      );
    }
  } else {
    console.log(`Bot wallets: none found in ${botDir} (Phase 5 will create them)`);
  }
  console.log("");
  console.log("Cost estimates (live rent from RPC; program size " + programKb + " KB):");
  console.log(`  Program deploy peak (1x programdata + buffer): ${sol(c.programDeployPeakLamports)}`);
  console.log(`  Program deploy final locked rent:              ${sol(c.programDeployFinalLamports)}`);
  console.log(
    `  2-player match nonrefundable (3 delegated accts + base fees): ${sol(
      c.match2pNonrefundableLamports
    )}`
  );
  console.log(
    `  2-player match cash incl. locked account rent:                ${sol(c.match2pCashLamports)}`
  );
  console.log(
    `  6-player match nonrefundable (7 delegated accts + base fees): ${sol(
      c.match6pNonrefundableLamports
    )}`
  );
  console.log(
    `  Pack claimed (base VRF + 3 mints + 3 ATAs + PackDraw rent):   ${sol(c.packCashLamports)}`
  );
  console.log(
    `    of which burned (VRF + tx fees):                            ${sol(
      c.packNonrefundableLamports
    )}`
  );
  console.log(`  Bot bankroll target (default):                                ${sol(c.botBankrollTargetLamports)}`);
  console.log("");
  console.log("Runway from current main wallet:");
  console.log(`  Deploy peak covered: ${report.runway.coversDeployPeak ? "YES" : "NO — top up first"}`);
  console.log(
    `  After deploy final rent: ${sol(report.runway.postDeployAvailableLamports)} available`
  );
  console.log(`  ~${report.runway.matches2pAfterDeploy} 2-player matches OR`);
  console.log(`  ~${report.runway.matches6pAfterDeploy} 6-player matches OR`);
  console.log(`  ~${report.runway.packsAfterDeploy} claimed packs (each separately)`);
  console.log(
    `  After deploy + 20x 2p matches + 20 claimed packs: ${sol(
      report.runway.demoAfterDeployAnd20Matches20PacksLamports
    )} left`
  );
  console.log("");
  console.log("Assumptions:");
  for (const [k, v] of Object.entries(budget.assumptions)) {
    console.log(`  - ${k}: ${v}`);
  }
  const targetBal = sol(solToLamports(12));
  console.log("");
  console.log(
    `Recommended: keep main wallet >= ${targetBal} before deploy/demo; ` +
      "run `npm run topup:devnet -- --dry-run` to see top-up actions."
  );
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
