// Phase 4 acceptance: two isolated browsers play a full 2-player match on devnet from
// table creation through on-chain settlement (payout from the program vault).
//
// Usage:
//   npm run e2e:phase4              # headless Chrome (playwright-core, channel "chrome")
//   HEADED=1 npm run e2e:phase4     # watch it play
//
// Requires the API server (http://localhost:8787) and Vite dev server (http://localhost:5173)
// to be running (npm run dev:web), or set WEB_URL / API_URL.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { Connection, PublicKey } from "@solana/web3.js";
import { chromium, type Page } from "playwright-core";
import {
  DEFAULT_BASE_RPC,
  DEFAULT_TEE_FQDN,
  configPda,
  decodeAccount,
  decodeEventsFromLogs,
  matchPda,
  normalizeConfig,
  normalizeMatch,
  normalizeVault,
  readTeeAccountUnauth,
  vaultPda,
  type RawConfig,
  type RawMatch,
  type RawVault,
} from "@cupped/sdk";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const WEB_URL = (process.env.WEB_URL ?? "http://localhost:5173").replace(/\/+$/, "");
const API_URL = (process.env.API_URL ?? "http://localhost:8787").replace(/\/+$/, "");
const BASE_RPC = process.env.SOLANA_RPC_ENDPOINT || DEFAULT_BASE_RPC;
const TEE_FQDN = (process.env.ER_TEE_DEVNET || DEFAULT_TEE_FQDN).replace(/\/+$/, "");
const EVIDENCE_DIR = path.join(ROOT, "evidence");
const EVIDENCE_FILE = path.join(EVIDENCE_DIR, "phase4-e2e.json");
const HEADED = process.env.HEADED === "1";
const MATCH_BUDGET_MS = Number(process.env.MATCH_BUDGET_MS ?? 9 * 60_000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface MoveNote {
  who: string;
  action: "bid" | "challenge" | "timeout";
  round: number;
  mySeat: string;
  turnSeat: string;
  bidQty: number;
  bidFace: number;
  ownDice: string | null;
  at: string;
}

interface ShowdownNote {
  round: number;
  bidderSeat: string;
  challengerSeat: string;
  loserSeat: string;
  bidderWins: string;
  actual: string | null;
  verdict: string | null;
}

function nowIso() {
  return new Date().toISOString();
}

async function readTableState(page: Page) {
  return page.evaluate(() => {
    const el = document.querySelector("[data-testid=table-page]") as HTMLElement | null;
    if (!el) return null;
    const bidEl = document.querySelector("[data-testid=standing-bid]") as HTMLElement | null;
    const statusEl = document.querySelector("[data-testid=table-status]") as HTMLElement | null;
    const resultEl = document.querySelector("[data-testid=result-panel]") as HTMLElement | null;
    const settleEl = document.querySelector("[data-testid=settlement-status]") as HTMLElement | null;
    const sigEl = document.querySelector("[data-testid=settlement-sig]") as HTMLElement | null;
    return {
      matchId: el.dataset.matchId ?? "",
      status: Number(el.dataset.status ?? -1),
      statusText: statusEl?.textContent?.trim() ?? "",
      round: Number(el.dataset.round ?? 0),
      turnSeat: el.dataset.turnSeat ?? "",
      mySeat: el.dataset.mySeat ?? "",
      role: el.dataset.role ?? "",
      settled: el.dataset.settled === "true",
      myTurn: document.querySelector("[data-testid=turn-banner]")?.getAttribute("data-my-turn") === "true",
      bidQty: Number(bidEl?.dataset.qty ?? 0),
      bidFace: Number(bidEl?.dataset.face ?? 0),
      resultVisible: Boolean(resultEl),
      resultTitle: document.querySelector("[data-testid=result-title]")?.textContent?.trim() ?? null,
      resultWinnerSeat: resultEl?.getAttribute("data-winner-seat") ?? null,
      resultPayout: document.querySelector("[data-testid=result-payout]")?.textContent?.trim() ?? null,
      settlementState: settleEl?.getAttribute("data-state") ?? null,
      settlementSig: sigEl?.getAttribute("data-sig") ?? el.dataset.settlementSig ?? "",
    };
  });
}

async function visible(page: Page, selector: string): Promise<boolean> {
  return page.locator(selector).first().isVisible().catch(() => false);
}

async function main() {
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  const startedAt = Date.now();
  const evidence: any = {
    phase: 4,
    startedAt: nowIso(),
    webUrl: WEB_URL,
    baseRpc: BASE_RPC,
    teeFqdn: TEE_FQDN,
    moves: [] as MoveNote[],
    showdowns: [] as ShowdownNote[],
    screenshots: [] as string[],
    consoleErrors: { host: [] as string[], guest: [] as string[] },
    pageErrors: { host: [] as string[], guest: [] as string[] },
    checks: {} as Record<string, boolean>,
  };

  // Preflight: servers running and faucet funded.
  const health = await fetch(`${API_URL}/api/health`).then((r) => r.json());
  assert.equal(health.ok, true, "API server health check failed");
  const faucetStatus = await fetch(`${API_URL}/api/faucet/status`).then((r) => r.json());
  evidence.faucet = faucetStatus;
  assert.ok(
    BigInt(faucetStatus.balanceLamports ?? "0") > 200_000_000n,
    `devnet faucet dispenser is low (${faucetStatus.balanceLamports} lamports) — run npm run faucet:topup`,
  );
  const webRes = await fetch(WEB_URL).catch(() => null);
  assert.ok(webRes && webRes.ok, `web dev server is not reachable at ${WEB_URL}`);

  const browser = await chromium.launch({
    channel: "chrome",
    headless: !HEADED,
    args: ["--disable-dev-shm-usage"],
  });

  try {
    const hostCtx = await browser.newContext({ viewport: { width: 1440, height: 1020 } });
    const guestCtx = await browser.newContext({ viewport: { width: 1440, height: 1020 } });
    const host = await hostCtx.newPage();
    const guest = await guestCtx.newPage();

    const hookConsole = (page: Page, who: "host" | "guest") => {
      page.on("console", (msg) => {
        const text = msg.text();
        if (msg.type() === "error") evidence.consoleErrors[who].push(text.slice(0, 400));
      });
      page.on("pageerror", (err) => {
        evidence.pageErrors[who].push(String(err).slice(0, 400));
      });
    };
    hookConsole(host, "host");
    hookConsole(guest, "guest");

    const shot = async (page: Page, name: string, fullPage = false) => {
      const file = path.join(EVIDENCE_DIR, name);
      await page.screenshot({ path: file, fullPage }).catch(() => {});
      if (!evidence.screenshots.includes(name)) evidence.screenshots.push(name);
    };

    // ---------------------------------------------------------------- Host opens a table
    console.log("[e2e] host: opening home page");
    await host.goto(WEB_URL, { waitUntil: "domcontentloaded" });
    await host.waitForSelector("[data-testid=open-table]", { timeout: 30_000 });
    // Wait for config to load and stake field to settle.
    await host.waitForFunction(
      () => {
        const el = document.querySelector("[data-testid=stake-input]") as HTMLInputElement | null;
        return Boolean(el && el.value);
      },
      null,
      { timeout: 20_000 },
    );
    evidence.home = {
      title: await host.title(),
      stake: await host.locator("[data-testid=stake-input]").inputValue(),
      potPreview: (await host.locator("[data-testid=pot-preview]").textContent())?.replace(/\s+/g, " ").trim(),
    };
    await shot(host, "phase4-home.png");

    console.log("[e2e] host: creating table (auto faucet + create_match on devnet)");
    const createStart = Date.now();
    await host.locator("[data-testid=open-table]").click();
    await host.waitForURL(/\/t\/\d+$/, { timeout: 90_000 });
    const matchId = new URL(host.url()).pathname.split("/").pop()!;
    assert.match(matchId, /^\d+$/);
    evidence.matchId = matchId;
    evidence.timingsMs = { createTable: Date.now() - createStart };
    await host.waitForSelector("[data-testid=table-page]", { timeout: 30_000 });
    await host.waitForSelector("[data-testid=invite-link]", { timeout: 45_000 });
    const inviteUrl = await host.locator("[data-testid=invite-link]").inputValue();
    assert.ok(inviteUrl.endsWith(`/t/${matchId}`), `unexpected invite url: ${inviteUrl}`);
    evidence.inviteUrl = inviteUrl;
    await host.waitForFunction(
      () => document.querySelector("[data-testid=table-page]")?.getAttribute("data-role") === "host",
      null,
      { timeout: 15_000 },
    );
    await shot(host, "phase4-open-host.png");
    console.log(`[e2e] table #${matchId} open; invite link ready`);

    // ---------------------------------------------------------------- Guest opens invite and joins
    await guest.goto(inviteUrl, { waitUntil: "domcontentloaded" });
    await guest.waitForSelector("[data-testid=join-table]", { timeout: 45_000 });
    await shot(guest, "phase4-open-guest.png");
    const joinStart = Date.now();
    console.log("[e2e] guest: clicking take-your-seat (auto faucet + join_match)");
    await guest.locator("[data-testid=join-table]").click();
    evidence.timingsMs.joinToFunded = 0;

    // Wait until both pages see the match as Funded (status 1).
    await Promise.all(
      [host, guest].map((p) =>
        p.waitForFunction(
          () => document.querySelector("[data-testid=table-page]")?.getAttribute("data-status") === "1",
          null,
          { timeout: 90_000, polling: 400 },
        ),
      ),
    );
    evidence.timingsMs.joinToFunded = Date.now() - joinStart;
    console.log("[e2e] both seated — table funded; host is running the base handshake");
    await sleep(500);
    await shot(host, "phase4-handshake-host.png");
    await shot(guest, "phase4-handshake-guest.png");

    // ---------------------------------------------------------------- Wait for live IN_ROUND with own hands
    const readyStart = Date.now();
    console.log("[e2e] waiting for Private ER delegation, permissions, VRF roll and hand reads…");
    await Promise.all(
      [host, guest].map((p) =>
        p.waitForFunction(
          () => {
            const el = document.querySelector("[data-testid=table-page]");
            const dice = document.querySelector("[data-testid=own-dice]");
            return (
              el?.getAttribute("data-status") === "4" &&
              el?.getAttribute("data-my-seat") !== "" &&
              Boolean(dice)
            );
          },
          null,
          { timeout: Number(process.env.LIVE_TIMEOUT_MS ?? 240_000), polling: 500 },
        ),
      ),
    );
    evidence.timingsMs.fundedToLiveRound = Date.now() - readyStart;
    evidence.timingsMs.createToLiveRound = Date.now() - createStart;

    const hostHand = await host.locator("[data-testid=own-dice]").getAttribute("data-dice");
    const guestHand = await guest.locator("[data-testid=own-dice]").getAttribute("data-dice");
    evidence.firstRoundHands = { host: hostHand, guest: guestHand };
    const hostSeat0 = await host.locator("[data-testid=own-dice]").getAttribute("data-dice");
    assert.ok(hostSeat0 && hostSeat0.length > 0, "host own dice should be visible in its own browser");
    assert.ok(guestHand && guestHand.length > 0, "guest own dice should be visible in its own browser");
    console.log(`[e2e] round 1 live — host hand [${hostHand}], guest hand [${guestHand}]`);
    await shot(host, "phase4-round-host.png");
    await shot(guest, "phase4-round-guest.png");

    // Public (unauthenticated) TEE Match account must not contain hidden dice before a challenge.
    {
      let snapshot: any = null;
      let lastErr: unknown = null;
      for (let attempt = 0; attempt < 3 && !snapshot; attempt++) {
        try {
          const pub = await readTeeAccountUnauth(matchPda(matchId), TEE_FQDN);
          if (pub) {
            const raw = decodeAccount<RawMatch>("Match", Buffer.from(pub.data));
            const m = normalizeMatch(raw);
            const allRevealedZero = m.revealedDice.every((row) => row.every((d) => d === 0));
            const publicKeys = Object.keys(raw as any);
            snapshot = {
              capturedAt: nowIso(),
              bytes: pub.data.length,
              teePublicStatus: m.status,
              teePublicRound: m.round,
              lastRevealRound: m.lastRevealRound,
              revealedDiceAllZero: allRevealedZero,
              commitmentsPresent: m.commitments.slice(0, m.playerCount),
              handDiceFieldsInPublicAccount: publicKeys.filter((k) => /hand|salt|^dice$/i.test(k)),
            };
            evidence.checks.publicTeeHasNoRevealBeforeChallenge =
              allRevealedZero && m.lastRevealRound === 0;
            assert.ok(allRevealedZero, "public TEE Match must not expose revealed dice before a challenge");
            assert.equal(
              snapshot.handDiceFieldsInPublicAccount.length,
              0,
              "public TEE Match must not have hand/dice/salt fields",
            );
          }
        } catch (e) {
          lastErr = e;
          await sleep(500);
        }
      }
      evidence.privacySnapshot = snapshot ?? { error: String(lastErr ?? "no TEE account") };
      if (!snapshot) throw new Error(`privacy snapshot failed: ${String(lastErr)}`);
    }

    // ---------------------------------------------------------------- Play the match
    let roundShot = false;
    let showdownShot = false;
    let finalShot = false;
    const deadline = Date.now() + MATCH_BUDGET_MS;
    let loopCount = 0;
    let lastProgressAt = Date.now();
    let lastSig = "";

    while (Date.now() < deadline) {
      loopCount++;
      const [hs, gs] = await Promise.all([readTableState(host), readTableState(guest)]);

      // Record + dismiss showdown overlays on either client.
      for (const [who, page] of [
        ["host", host],
        ["guest", guest],
      ] as const) {
        if (await visible(page, "[data-testid=showdown]")) {
          const info = await page.evaluate(() => {
            const el = document.querySelector("[data-testid=showdown]") as HTMLElement | null;
            if (!el) return null;
            return {
              round: Number(el.dataset.round ?? 0),
              bidderSeat: el.dataset.bidderSeat ?? "",
              challengerSeat: el.dataset.challengerSeat ?? "",
              loserSeat: el.dataset.loserSeat ?? "",
              bidderWins: el.dataset.bidderWins ?? "",
              actual: document.querySelector("[data-testid=showdown-actual]")?.textContent?.trim() ?? null,
              verdict: document.querySelector("[data-testid=showdown-verdict]")?.textContent?.replace(/\s+/g, " ").trim() ?? null,
            };
          });
          if (info && info.round > 0) {
            if (!evidence.showdowns.find((s: ShowdownNote) => s.round === info.round)) {
              evidence.showdowns.push(info);
              console.log(
                `[e2e] showdown round ${info.round} (${who} view): actual=${info.actual} bidderWins=${info.bidderWins} loserSeat=${info.loserSeat}`,
              );
            }
            if (!showdownShot) {
              await shot(page, "phase4-showdown.png");
              showdownShot = true;
            }
          }
          await page
            .locator("[data-testid=showdown-continue]")
            .click({ timeout: 1500 })
            .catch(() => {});
        }
      }

      // Any client seeing the result panel ends the play loop.
      const bothSettled = hs?.settled && gs?.settled;
      const resultShown = (hs?.resultVisible && gs?.resultVisible) || bothSettled;
      if (resultShown) {
        if (!finalShot) {
          await sleep(400);
          await shot(host, "phase4-result-host.png", true);
          await shot(guest, "phase4-result-guest.png", true);
          finalShot = true;
        }
        const settledNow =
          (hs?.settled && gs?.settled && hs?.settlementSig && gs?.settlementSig) ||
          (hs?.resultVisible && gs?.resultVisible && (Date.now() - lastProgressAt > 90_000));
        if (settledNow) break;
      }

      // If the match is finished on both views, wait for settlement to flow through.
      if ((hs?.status === 6 || hs?.status === 7) && (gs?.status === 6 || gs?.status === 7)) {
        if (hs?.settled !== gs?.settled) lastProgressAt = Date.now();
        await sleep(700);
        continue;
      }

      // Let the player whose turn it is act (challenge if possible, otherwise the default bid).
      let acted = false;
      for (const [who, page, st] of [
        ["host", host, hs],
        ["guest", guest, gs],
      ] as const) {
        if (!st || st.status !== 4) continue;
        if (!(await visible(page, "[data-testid=action-zone]"))) continue;

        if (!roundShot) {
          await shot(page, "phase4-round-action.png");
          roundShot = true;
        }

        // Timeout claim if the clock ran out.
        const timeoutBtn = page.locator("[data-testid=claim-timeout]");
        if ((await timeoutBtn.isVisible().catch(() => false)) && (await timeoutBtn.isEnabled().catch(() => false))) {
          await timeoutBtn.click();
          evidence.moves.push({
            who,
            action: "timeout",
            round: st.round,
            mySeat: st.mySeat,
            turnSeat: st.turnSeat,
            bidQty: st.bidQty,
            bidFace: st.bidFace,
            ownDice: null,
            at: nowIso(),
          });
          console.log(`[e2e] ${who}: claimed timeout in round ${st.round}`);
          acted = true;
          await sleep(900);
          lastProgressAt = Date.now();
          break;
        }

        const challengeBtn = page.locator("[data-testid=challenge]");
        const bidBtn = page.locator("[data-testid=place-bid]");
        let action: "challenge" | "bid" | null = null;
        if (await challengeBtn.isEnabled().catch(() => false)) action = "challenge";
        else if (await bidBtn.isEnabled().catch(() => false)) action = "bid";
        if (!action) continue;

        const ownDice = await page
          .locator("[data-testid=own-dice]")
          .getAttribute("data-dice")
          .catch(() => null);
        const move: MoveNote = {
          who,
          action,
          round: st.round,
          mySeat: st.mySeat,
          turnSeat: st.turnSeat,
          bidQty: st.bidQty,
          bidFace: st.bidFace,
          ownDice,
          at: nowIso(),
        };
        evidence.moves.push(move);
        const preStatus = st.status;
        const preRound = st.round;
        if (action === "challenge") await challengeBtn.click();
        else await bidBtn.click();
        console.log(
          `[e2e] ${who} (seat ${st.mySeat}) round ${st.round}: ${action}` +
            (action === "bid" ? ` (standing ${st.bidQty}x${st.bidFace}, own [${ownDice}])` : ` (standing ${st.bidQty}x${st.bidFace})`),
        );
        // Wait for the move to land (status leaves 4 for challenges, or action zone hides on bids).
        await page
          .waitForFunction(
            ({ preRound, preStatus }) => {
              const el = document.querySelector("[data-testid=table-page]");
              if (!el) return true;
              const status = el.getAttribute("data-status");
              const round = Number(el.getAttribute("data-round"));
              if (status !== "4" || round !== preRound) return true;
              const actionZone = document.querySelector("[data-testid=action-zone]");
              return !actionZone;
            },
            { preRound, preStatus },
            { timeout: 25_000, polling: 150 },
          )
          .catch(() => {});
        acted = true;
        lastProgressAt = Date.now();
        await sleep(300);
        break;
      }

      if (!acted && Date.now() - lastProgressAt > 180_000) {
        throw new Error(
          `no table progress for 180s (host ${JSON.stringify(hs)}, guest ${JSON.stringify(gs)})`,
        );
      }
      if (!acted) await sleep(350);
    }

    // ---------------------------------------------------------------- Final result + on-chain settlement
    console.log("[e2e] play loop done — waiting for on-chain settlement on both pages");
    await Promise.all(
      [host, guest].map((p) =>
        p.waitForFunction(
          () => {
            const result = document.querySelector("[data-testid=result-panel]");
            const el = document.querySelector("[data-testid=table-page]");
            const sig = el?.getAttribute("data-settlement-sig");
            return Boolean(result) && el?.getAttribute("data-settled") === "true" && Boolean(sig);
          },
          null,
          { timeout: 180_000, polling: 500 },
        ),
      ),
    );
    const [hostFinal, guestFinal] = await Promise.all([readTableState(host), readTableState(guest)]);
    evidence.final = { host: hostFinal, guest: guestFinal };

    assert.ok(hostFinal && guestFinal, "final table state missing");
    assert.equal(hostFinal.settled, true, "host must see Vault settled");
    assert.equal(guestFinal.settled, true, "guest must see Vault settled");
    assert.equal(hostFinal.settlementState, "settled", "host settlement state");
    assert.equal(guestFinal.settlementState, "settled", "guest settlement state");
    assert.ok(hostFinal.settlementSig, "host settlement sig missing");
    assert.equal(hostFinal.settlementSig, guestFinal.settlementSig, "both clients show the same settlement tx");
    assert.equal(hostFinal.resultWinnerSeat, guestFinal.resultWinnerSeat, "both clients agree on the winner");
    assert.ok(hostFinal.resultWinnerSeat === "0" || hostFinal.resultWinnerSeat === "1");

    // Ask the devnet base layer directly.
    const conn = new Connection(BASE_RPC, "confirmed");
    const matchKey = matchPda(matchId);
    const vaultKey = vaultPda(matchKey);
    const [baseMatchInfo, vaultInfo] = await Promise.all([
      conn.getAccountInfo(matchKey, "confirmed"),
      conn.getAccountInfo(vaultKey, "confirmed"),
    ]);
    assert.ok(baseMatchInfo, "base Match account missing");
    assert.ok(vaultInfo, "base Vault account missing");
    const baseMatch = normalizeMatch(decodeAccount<RawMatch>("Match", Buffer.from(baseMatchInfo.data)));
    const vault = normalizeVault(decodeAccount<RawVault>("Vault", Buffer.from(vaultInfo.data)));
    const tx = await conn.getTransaction(hostFinal.settlementSig, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 1,
    });
    assert.ok(tx, "settlement transaction not found on base devnet");
    assert.equal(tx.meta?.err, null, "settlement transaction failed");

    const stake = BigInt(baseMatch.stake);
    const pot = stake * BigInt(baseMatch.playerCount);
    const expectedFee = (pot * BigInt(baseMatch.feeBps)) / 10_000n;
    const expectedNet = pot - expectedFee;
    const winnerSeat = Number(hostFinal.resultWinnerSeat);
    const winnerAddress = baseMatch.players[baseMatch.winnerSeat];
    assert.equal(winnerSeat, baseMatch.winnerSeat, "UI winner must match base Match winner");

    // Read the program's own settlement event from the base transaction logs.
    const settlementLogs = tx!.meta?.logMessages ?? [];
    const settlementEvents = decodeEventsFromLogs(settlementLogs);
    const settledEvent = settlementEvents.find((e) => e.name.toLowerCase() === "matchsettled");
    const ev = settledEvent?.data ?? {};
    const eventFee = BigInt(ev.feeLamports ?? 0);
    const eventNet = BigInt(ev.netLamports ?? 0);
    const eventPayouts: bigint[] = Array.from(ev.payouts ?? [], (v: any) => BigInt(v));
    const eventWinnerPayout = eventPayouts[baseMatch.winnerSeat] ?? 0n;
    const txFee = BigInt(tx!.meta?.fee ?? 0);

    // Balance deltas: the vault pays the treasury the fee and the winner the net amount.
    const configInfo = await conn.getAccountInfo(configPda(), "confirmed");
    assert.ok(configInfo, "base Config account missing");
    const config = normalizeConfig(decodeAccount<RawConfig>("Config", Buffer.from(configInfo.data)));
    const message: any = tx!.transaction.message;
    const accountKeys: string[] = (message.staticAccountKeys ?? message.accountKeys ?? []).map((k: any) =>
      typeof k === "string" ? k : k.toBase58(),
    );
    const preBalances: number[] = tx!.meta?.preBalances ?? [];
    const postBalances: number[] = tx!.meta?.postBalances ?? [];
    const deltaOf = (address: string): bigint | null => {
      const idx = accountKeys.indexOf(address);
      if (idx < 0 || preBalances[idx] === undefined || postBalances[idx] === undefined) return null;
      return BigInt(postBalances[idx]) - BigInt(preBalances[idx]);
    };
    const payer = accountKeys[0];
    const winnerDelta = winnerAddress ? deltaOf(winnerAddress) : null;
    const treasuryDelta = deltaOf(config.treasury);
    const vaultDelta = deltaOf(vaultKey.toBase58());

    evidence.onchain = {
      baseMatchAddress: matchKey.toBase58(),
      vaultAddress: vaultKey.toBase58(),
      baseMatchStatus: baseMatch.status,
      baseWinnerSeat: baseMatch.winnerSeat,
      vaultSettled: vault.settled,
      vaultTotalDeposited: vault.totalDeposited,
      vaultTotalPaidOut: vault.totalPaidOut,
      stake: baseMatch.stake,
      pot: pot.toString(),
      expectedFee: expectedFee.toString(),
      expectedNet: expectedNet.toString(),
      settlementSig: hostFinal.settlementSig,
      settlementSlot: tx!.slot,
      settlementBlockTime: tx!.blockTime ?? null,
      settlementPayer: payer,
      txFee: txFee.toString(),
      event: {
        found: Boolean(settledEvent),
        winnerSeat: ev.winnerSeat !== undefined ? Number(ev.winnerSeat) : null,
        feeLamports: eventFee.toString(),
        netLamports: eventNet.toString(),
        winnerPayout: eventWinnerPayout.toString(),
        baseStatusUpdated: ev.baseStatusUpdated ?? null,
      },
      balances: {
        treasury: config.treasury,
        treasuryDelta: treasuryDelta === null ? null : treasuryDelta.toString(),
        winner: winnerAddress,
        winnerDelta: winnerDelta === null ? null : winnerDelta.toString(),
        // Winner balances may include rent refunds for closed Hand/Hand-permission accounts
        // in the same settlement transaction, so the check is "at least the net payout".
        winnerRentAndPayoutOverNet:
          winnerDelta === null ? null : (winnerDelta - expectedNet).toString(),
        vaultDelta: vaultDelta === null ? null : vaultDelta.toString(),
      },
    };
    evidence.checks.settlementTxOnBase = Boolean(tx) && tx!.meta?.err === null;
    evidence.checks.vaultSettled = vault.settled === true;
    evidence.checks.vaultDistributedPot = vault.totalPaidOut === pot.toString();
    evidence.checks.settlementEventEmitted = Boolean(settledEvent);
    evidence.checks.settlementEventMatches =
      eventFee === expectedFee &&
      eventNet === expectedNet &&
      eventWinnerPayout === expectedNet &&
      Number(ev.winnerSeat) === baseMatch.winnerSeat;
    evidence.checks.treasuryReceivedFee = treasuryDelta === expectedFee;
    evidence.checks.winnerReceivedAtLeastNet = winnerDelta !== null && winnerDelta >= expectedNet;
    evidence.checks.vaultDecreasedByPot = vaultDelta === -pot;
    evidence.checks.baseMatchFinished = baseMatch.status === 6;
    evidence.checks.winnerAgreesWithBase = hostFinal.resultWinnerSeat === String(baseMatch.winnerSeat);
    evidence.checks.bothClientsAgreeOnWinner = hostFinal.resultWinnerSeat === guestFinal.resultWinnerSeat;
    evidence.checks.bothClientsSeeSameSettlement = hostFinal.settlementSig === guestFinal.settlementSig;
    evidence.checks.resultTitle = Boolean(hostFinal.resultTitle);
    const uiLamports = (text: string | null): bigint | null => {
      const m = /([0-9]+(?:\.[0-9]+)?)\s*SOL/.exec(text ?? "");
      if (!m) return null;
      const [whole, frac = ""] = m[1]!.split(".");
      return BigInt(whole!) * 1_000_000_000n + BigInt((frac + "000000000").slice(0, 9));
    };
    evidence.checks.uiShowsNetPayout =
      uiLamports(hostFinal.resultPayout) === expectedNet &&
      uiLamports(guestFinal.resultPayout) === expectedNet;

    assert.equal(vault.settled, true, "Vault.settled must be true");
    assert.equal(baseMatch.status, 6, "base Match must stay Finished (6)");
    assert.equal(
      vault.totalPaidOut,
      pot.toString(),
      "Vault.totalPaidOut must equal the gross pot distributed (fee + winner payout)",
    );
    assert.ok(settledEvent, "MatchSettled event must be emitted in the settlement tx");
    assert.equal(eventFee, expectedFee, "settlement event fee must equal pot * feeBps");
    assert.equal(eventNet, expectedNet, "settlement event net must equal pot minus fee");
    assert.equal(eventWinnerPayout, expectedNet, "settlement event must pay the winner the net pot");
    assert.equal(Number(ev.winnerSeat), baseMatch.winnerSeat, "settlement event winner must match base Match");
    assert.equal(treasuryDelta, expectedFee, "treasury must receive the protocol fee");
    assert.ok(winnerDelta !== null && winnerDelta >= expectedNet, "winner must receive at least the net payout");
    assert.equal(vaultDelta, -pot, "vault must decrease by exactly the pot");
    assert.ok(evidence.checks.uiShowsNetPayout, `UI must show the net payout of ${expectedNet} lamports`);
    assert.ok(evidence.showdowns.length >= 1, "at least one showdown must have been observed");
    assert.ok(evidence.moves.length >= 2, "expected at least two moves (bid + challenge)");

    // Refresh result screenshots now that settlement is fully confirmed.
    await shot(host, "phase4-result-host.png", true);
    await shot(guest, "phase4-result-guest.png", true);

    evidence.completedAt = nowIso();
    evidence.durationMs = Date.now() - startedAt;
    evidence.loopCount = loopCount;
    evidence.matchId = matchId;
    void lastSig;
    fs.writeFileSync(EVIDENCE_FILE, JSON.stringify(evidence, null, 2));
    console.log(`[e2e] PASS — table #${matchId} completed in ${(evidence.durationMs / 1000).toFixed(1)}s`);
    console.log(
      `[e2e] winner seat ${baseMatch.winnerSeat}, pot ${pot} lamports = fee ${expectedFee} + net ${expectedNet}, vault paid ${vault.totalPaidOut}, tx ${hostFinal.settlementSig}`,
    );
    console.log(`[e2e] evidence: ${path.relative(ROOT, EVIDENCE_FILE)}`);
  } catch (err) {
    evidence.failedAt = nowIso();
    evidence.error = String((err as Error)?.stack ?? err);
    evidence.durationMs = Date.now() - startedAt;
    fs.writeFileSync(EVIDENCE_FILE, JSON.stringify(evidence, null, 2));
    console.error("[e2e] FAILED:", err);
    process.exitCode = 1;
  } finally {
    await browser.close().catch(() => {});
  }
}

void main();
