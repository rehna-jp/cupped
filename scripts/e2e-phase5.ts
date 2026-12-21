// Phase 5 acceptance: a fresh browser (new context, no wallet, no setup) clicks "Play vs Bot"
// once and finishes a full match against the server-side house bot on devnet.
//
// Usage:
//   npm run e2e:phase5              # headless Chrome (playwright-core, channel "chrome")
//   HEADED=1 npm run e2e:phase5     # watch it play
//
// Requires the API server (http://localhost:8787, with /api/bot and a funded bot wallet) and
// the Vite dev server (http://localhost:5173), or set WEB_URL / API_URL.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { Connection, Keypair } from "@solana/web3.js";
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
const EVIDENCE_FILE = path.join(EVIDENCE_DIR, "phase5-e2e.json");
const HEADED = process.env.HEADED === "1";
const MATCH_BUDGET_MS = Number(process.env.MATCH_BUDGET_MS ?? 8 * 60_000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();
const round4 = (n: number) => Math.round(n * 10000) / 10000;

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
    phase: 5,
    startedAt: nowIso(),
    webUrl: WEB_URL,
    baseRpc: BASE_RPC,
    teeFqdn: TEE_FQDN,
    moves: [] as MoveNote[],
    showdowns: [] as ShowdownNote[],
    screenshots: [] as string[],
    consoleErrors: [] as string[],
    pageErrors: [] as string[],
    checks: {} as Record<string, boolean>,
  };

  // Preflight: API, bot bankroll, faucet dispenser, web server.
  const health = await fetch(`${API_URL}/api/health`).then((r) => r.json());
  assert.equal(health.ok, true, "API server health check failed");
  assert.ok(typeof health.bot === "string" && health.bot.length > 0, "API health must expose the bot wallet");
  const botBefore = await fetch(`${API_URL}/api/bot/info`).then((r) => r.json());
  evidence.botBefore = {
    bot: botBefore.bot,
    balanceLamports: botBefore.balanceLamports,
    active: botBefore.active?.length ?? 0,
  };
  assert.ok(
    BigInt(botBefore.balanceLamports ?? "0") > 80_000_000n,
    `bot bankroll is low (${botBefore.balanceLamports} lamports) — run npm run faucet:topup`,
  );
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
    // A brand-new browser context: no wallet, no localStorage, no setup.
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 1020 } });
    const page = await ctx.newPage();
    page.on("console", (msg) => {
      if (msg.type() === "error") evidence.consoleErrors.push(msg.text().slice(0, 400));
    });
    page.on("pageerror", (err) => {
      evidence.pageErrors.push(String(err).slice(0, 400));
    });
    const shot = async (name: string, fullPage = false) => {
      const file = path.join(EVIDENCE_DIR, name);
      await page.screenshot({ path: file, fullPage }).catch(() => {});
      if (!evidence.screenshots.includes(name)) evidence.screenshots.push(name);
    };

    console.log("[e2e] fresh browser: opening home page (no wallet, no setup)");
    await page.goto(WEB_URL, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("[data-testid=play-bot]", { timeout: 30_000 });
    await page.waitForFunction(
      () => {
        const el = document.querySelector("[data-testid=stake-input]") as HTMLInputElement | null;
        return Boolean(el && el.value);
      },
      null,
      { timeout: 20_000 },
    );
    evidence.home = {
      title: await page.title(),
      stake: await page.locator("[data-testid=stake-input]").inputValue(),
      playBotText: (await page.locator("[data-testid=play-bot]").textContent())?.replace(/\s+/g, " ").trim(),
      storageAtStart: await page.evaluate(() => Object.keys(localStorage)),
    };
    await shot("phase5-home.png", true);

    // ------------------------------------------------- single click: Play vs Bot
    console.log("[e2e] clicking Play vs Bot (auto session + faucet + bot table + join)");
    const playStart = Date.now();
    await page.locator("[data-testid=play-bot]").click();
    await page.waitForURL(/\/t\/\d+$/, { timeout: 150_000 });
    const matchId = new URL(page.url()).pathname.split("/").pop()!;
    assert.match(matchId, /^\d+$/);
    evidence.matchId = matchId;
    evidence.timingsMs = { clickToTable: Date.now() - playStart };
    await page.waitForSelector("[data-testid=table-page]", { timeout: 30_000 });

    // Session wallet was created automatically by the app (no import, no extension).
    const sessionSecret = await page.evaluate(() => {
      const raw = localStorage.getItem("cupped.session.v1");
      return raw ? (JSON.parse(raw).secretKey as number[]) : null;
    });
    assert.ok(Array.isArray(sessionSecret) && sessionSecret.length === 64, "session wallet should be auto-created");
    const sessionAddress = Keypair.fromSecretKey(Uint8Array.from(sessionSecret)).publicKey.toBase58();
    evidence.session = {
      address: sessionAddress,
      autoCreated: true,
      storageKeys: await page.evaluate(() => Object.keys(localStorage)),
    };

    // ------------------------------------------------- wait for live round with own dice
    const readyStart = Date.now();
    console.log("[e2e] waiting for bot handshake, permissions, VRF roll and own hand…");
    await page.waitForFunction(
      () => {
        const el = document.querySelector("[data-testid=table-page]");
        const dice = document.querySelector("[data-testid=own-dice]");
        return (
          el?.getAttribute("data-status") === "4" &&
          el?.getAttribute("data-my-seat") === "1" &&
          el?.getAttribute("data-role") === "guest" &&
          Boolean(dice)
        );
      },
      null,
      { timeout: Number(process.env.LIVE_TIMEOUT_MS ?? 240_000), polling: 500 },
    );
    evidence.timingsMs.clickToLiveRound = Date.now() - playStart;
    evidence.timingsMs.tableToLiveRound = Date.now() - readyStart;

    const round1 = await readTableState(page);
    const handRound1 = await page.locator("[data-testid=own-dice]").getAttribute("data-dice");
    evidence.round1 = { ...round1, hand: handRound1 };
    assert.ok(handRound1 && handRound1.length > 0, "own dice should be visible to the fresh browser");
    console.log(`[e2e] live at table #${matchId} — seat 1 (guest), own hand [${handRound1}]`);
    await shot("phase5-round.png");

    // Public (unauthenticated) TEE Match must not contain hidden dice before any challenge.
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

    // ------------------------------------------------- play the match vs the bot
    let roundShot = false;
    let showdownShot = false;
    let finalShot = false;
    const deadline = Date.now() + MATCH_BUDGET_MS;
    let loopCount = 0;
    let lastProgressKey = "";
    let lastProgressAt = Date.now();
    let botObservedMoves = 0;

    while (Date.now() < deadline) {
      loopCount++;
      const st = await readTableState(page);

      // Record + dismiss the showdown overlay.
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
        if (info && info.round > 0 && !evidence.showdowns.find((s: ShowdownNote) => s.round === info.round)) {
          evidence.showdowns.push(info);
          console.log(
            `[e2e] showdown round ${info.round}: actual=${info.actual} bidderWins=${info.bidderWins} loserSeat=${info.loserSeat}`,
          );
        }
        if (!showdownShot) {
          await shot("phase5-showdown.png");
          showdownShot = true;
        }
        await page.locator("[data-testid=showdown-continue]").click({ timeout: 1500 }).catch(() => {});
      }

      // Result panel ends the play loop once settlement is visible.
      if (st?.resultVisible) {
        if (!finalShot) {
          await sleep(400);
          await shot("phase5-result.png", true);
          finalShot = true;
        }
        if (st.settled && st.settlementSig) break;
        await sleep(500);
        continue;
      }

      if (st && st.status === 4) {
        const progressKey = `${st.status}:${st.round}:${st.bidQty}x${st.bidFace}:${st.turnSeat}`;
        if (progressKey !== lastProgressKey) {
          lastProgressKey = progressKey;
          lastProgressAt = Date.now();
        }
        // Refresh bot info occasionally so the evidence shows bot moves as they happen.
        if (loopCount % 12 === 0) {
          const info = await fetch(`${API_URL}/api/bot/info`).then((r) => r.json()).catch(() => null);
          const rec = info?.active?.find((r: any) => r.matchId === matchId);
          if (rec) botObservedMoves = Math.max(botObservedMoves, rec.moveCount ?? 0);
        }

        if (await visible(page, "[data-testid=action-zone]")) {
          if (!roundShot) {
            await shot("phase5-action.png");
            roundShot = true;
          }
          const timeoutBtn = page.locator("[data-testid=claim-timeout]");
          if ((await timeoutBtn.isVisible().catch(() => false)) && (await timeoutBtn.isEnabled().catch(() => false))) {
            await timeoutBtn.click();
            evidence.moves.push({
              who: "human",
              action: "timeout",
              round: st.round,
              mySeat: st.mySeat,
              turnSeat: st.turnSeat,
              bidQty: st.bidQty,
              bidFace: st.bidFace,
              ownDice: null,
              at: nowIso(),
            });
            console.log(`[e2e] human: claimed timeout in round ${st.round}`);
            await sleep(900);
            lastProgressAt = Date.now();
            continue;
          }

          const challengeBtn = page.locator("[data-testid=challenge]");
          const bidBtn = page.locator("[data-testid=place-bid]");
          let action: "challenge" | "bid" | null = null;
          if (await challengeBtn.isEnabled().catch(() => false)) action = "challenge";
          else if (await bidBtn.isEnabled().catch(() => false)) action = "bid";
          if (action) {
            const ownDice = await page.locator("[data-testid=own-dice]").getAttribute("data-dice").catch(() => null);
            const pre = {
              round: st.round,
              status: st.status,
              qty: st.bidQty,
              face: st.bidFace,
            };
            evidence.moves.push({
              who: "human",
              action,
              round: st.round,
              mySeat: st.mySeat,
              turnSeat: st.turnSeat,
              bidQty: st.bidQty,
              bidFace: st.bidFace,
              ownDice,
              at: nowIso(),
            });
            if (action === "challenge") await challengeBtn.click();
            else await bidBtn.click();
            console.log(
              `[e2e] human round ${st.round}: ${action} (standing ${st.bidQty}x${st.bidFace}${action === "bid" ? `, own [${ownDice}]` : ""})`,
            );
            await page
              .waitForFunction(
                (p) => {
                  const el = document.querySelector("[data-testid=table-page]");
                  if (!el) return true;
                  if (el.getAttribute("data-status") !== "4") return true;
                  if (Number(el.getAttribute("data-round")) !== p.round) return true;
                  const zone = document.querySelector("[data-testid=action-zone]");
                  if (!zone) return true;
                  const bidEl = document.querySelector("[data-testid=standing-bid]") as HTMLElement | null;
                  const q = Number(bidEl?.dataset.qty ?? 0);
                  const f = Number(bidEl?.dataset.face ?? 0);
                  return q !== p.qty || f !== p.face;
                },
                pre,
                { timeout: 25_000, polling: 150 },
              )
              .catch(() => {});
            lastProgressAt = Date.now();
            await sleep(250);
            continue;
          }
        }
        if (Date.now() - lastProgressAt > 180_000) {
          throw new Error(`no table progress for 180s (state ${JSON.stringify(st)})`);
        }
      }
      await sleep(350);
    }

    // ------------------------------------------------- final result + on-chain settlement
    console.log("[e2e] play loop done — waiting for on-chain settlement and receipt");
    await page.waitForFunction(
      () => {
        const result = document.querySelector("[data-testid=result-panel]");
        const el = document.querySelector("[data-testid=table-page]");
        const sig = el?.getAttribute("data-settlement-sig");
        return Boolean(result) && el?.getAttribute("data-settled") === "true" && Boolean(sig);
      },
      null,
      { timeout: 180_000, polling: 500 },
    );
    const final = await readTableState(page);
    evidence.final = final;
    evidence.loopCount = loopCount;
    evidence.durationMs = Date.now() - startedAt;
    assert.ok(final, "final table state missing");
    assert.equal(final.settled, true, "fresh browser must see Vault settled");
    assert.equal(final.settlementState, "settled", "settlement receipt must be found");
    assert.ok(final.settlementSig, "settlement sig missing");
    assert.equal(final.mySeat, "1", "fresh browser should occupy seat 1 (guest)");
    assert.equal(final.role, "guest", "fresh browser should be the guest against the bot host");
    assert.ok(final.resultWinnerSeat === "0" || final.resultWinnerSeat === "1");
    assert.ok(final.resultTitle, "result title missing");

    const botInfo = await fetch(`${API_URL}/api/bot/info`).then((r) => r.json());
    const botRecord =
      botInfo.recent?.find((r: any) => r.matchId === matchId) ??
      botInfo.active?.find((r: any) => r.matchId === matchId) ??
      null;
    evidence.botAfter = {
      balanceLamports: botInfo.balanceLamports,
      activeCount: botInfo.active?.length ?? 0,
      record: botRecord,
      observedMoveCountDuringPlay: botObservedMoves,
    };
    assert.ok(botRecord, "bot service should have a record of this match");
    evidence.checks.botRecordSettled = botRecord.state === "settled";
    evidence.checks.botRecordWinnerAgrees = botRecord.winnerSeat === Number(final.resultWinnerSeat);
    evidence.checks.botMadeMoves = Array.isArray(botRecord.moves) && botRecord.moves.length >= 2;
    evidence.checks.botUsedChallenge = (botRecord.moves ?? []).some((m: any) => m.kind === "challenge");
    assert.equal(botRecord.state, "settled", "bot record must be settled");
    assert.equal(botRecord.winnerSeat, Number(final.resultWinnerSeat), "bot record winner must match UI");

    // Ask the devnet base layer directly.
    const conn = new Connection(BASE_RPC, "confirmed");
    const matchKey = matchPda(matchId);
    const vaultKey = vaultPda(matchKey);
    const [baseMatchInfo, vaultInfo, configInfo] = await Promise.all([
      conn.getAccountInfo(matchKey, "confirmed"),
      conn.getAccountInfo(vaultKey, "confirmed"),
      conn.getAccountInfo(configPda(), "confirmed"),
    ]);
    assert.ok(baseMatchInfo, "base Match account missing");
    assert.ok(vaultInfo, "base Vault account missing");
    assert.ok(configInfo, "base Config account missing");
    const baseMatch = normalizeMatch(decodeAccount<RawMatch>("Match", Buffer.from(baseMatchInfo.data)));
    const vault = normalizeVault(decodeAccount<RawVault>("Vault", Buffer.from(vaultInfo.data)));
    const config = normalizeConfig(decodeAccount<RawConfig>("Config", Buffer.from(configInfo.data)));
    const tx = await conn.getTransaction(final.settlementSig, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 1,
    });
    assert.ok(tx, "settlement transaction not found on base devnet");
    assert.equal(tx.meta?.err, null, "settlement transaction failed");

    assert.equal(baseMatch.host, health.bot, "bot must be the table host");
    assert.equal(baseMatch.players[0], health.bot, "seat 0 must be the bot wallet");
    assert.equal(baseMatch.players[1], sessionAddress, "seat 1 must be this fresh browser's auto session wallet");
    assert.equal(baseMatch.status, 6, "base Match must stay Finished (6)");
    assert.equal(vault.settled, true, "Vault.settled must be true");
    assert.equal(final.resultWinnerSeat, String(baseMatch.winnerSeat), "UI winner must match base Match winner");

    const stake = BigInt(baseMatch.stake);
    const pot = stake * BigInt(baseMatch.playerCount);
    const expectedFee = (pot * BigInt(baseMatch.feeBps)) / 10_000n;
    const expectedNet = pot - expectedFee;
    const winnerAddress = baseMatch.players[baseMatch.winnerSeat];
    assert.equal(vault.totalPaidOut, pot.toString(), "Vault.totalPaidOut must equal the gross pot distributed");

    const settlementLogs = tx!.meta?.logMessages ?? [];
    const settledEvent = decodeEventsFromLogs(settlementLogs).find(
      (e) => e.name.toLowerCase() === "matchsettled",
    );
    const ev = settledEvent?.data ?? {};
    const eventFee = BigInt(ev.feeLamports ?? 0);
    const eventNet = BigInt(ev.netLamports ?? 0);
    const eventPayouts: bigint[] = Array.from(ev.payouts ?? [], (v: any) => BigInt(v));
    const eventWinnerPayout = eventPayouts[baseMatch.winnerSeat] ?? 0n;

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
    const winnerDelta = winnerAddress ? deltaOf(winnerAddress) : null;
    const treasuryDelta = deltaOf(config.treasury);
    const vaultDelta = deltaOf(vaultKey.toBase58());

    evidence.onchain = {
      baseMatchAddress: matchKey.toBase58(),
      vaultAddress: vaultKey.toBase58(),
      baseMatchStatus: baseMatch.status,
      baseWinnerSeat: baseMatch.winnerSeat,
      baseHost: baseMatch.host,
      players: baseMatch.players,
      vaultSettled: vault.settled,
      vaultTotalDeposited: vault.totalDeposited,
      vaultTotalPaidOut: vault.totalPaidOut,
      stake: baseMatch.stake,
      pot: pot.toString(),
      expectedFee: expectedFee.toString(),
      expectedNet: expectedNet.toString(),
      settlementSig: final.settlementSig,
      settlementSlot: tx!.slot,
      settlementBlockTime: tx!.blockTime ?? null,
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
        winnerRentAndPayoutOverNet: winnerDelta === null ? null : (winnerDelta - expectedNet).toString(),
        vaultDelta: vaultDelta === null ? null : vaultDelta.toString(),
      },
    };

    const uiLamports = (text: string | null): bigint | null => {
      const m = /([0-9]+(?:\.[0-9]+)?)\s*SOL/.exec(text ?? "");
      if (!m) return null;
      const [whole, frac = ""] = m[1]!.split(".");
      return BigInt(whole!) * 1_000_000_000n + BigInt((frac + "000000000").slice(0, 9));
    };

    const checks = evidence.checks;
    checks.freshContextSingleClick = true;
    checks.sessionAutoCreated = evidence.session.autoCreated === true;
    checks.sessionWalletIsSeatedGuest = baseMatch.players[1] === sessionAddress;
    checks.botHostedAndSeated = baseMatch.host === health.bot && baseMatch.players[0] === health.bot;
    checks.settlementTxOnBase = Boolean(tx) && tx!.meta?.err === null;
    checks.vaultSettled = vault.settled === true;
    checks.vaultDistributedPot = vault.totalPaidOut === pot.toString();
    checks.settlementEventEmitted = Boolean(settledEvent);
    checks.settlementEventMatches =
      eventFee === expectedFee &&
      eventNet === expectedNet &&
      eventWinnerPayout === expectedNet &&
      Number(ev.winnerSeat) === baseMatch.winnerSeat;
    checks.treasuryReceivedFee = treasuryDelta === expectedFee;
    checks.winnerReceivedAtLeastNet = winnerDelta !== null && winnerDelta >= expectedNet;
    checks.vaultDecreasedByPot = vaultDelta === -pot;
    checks.baseMatchFinished = baseMatch.status === 6;
    checks.uiWinnerAgreesWithBase = final.resultWinnerSeat === String(baseMatch.winnerSeat);
    checks.uiShowsNetPayout = uiLamports(final.resultPayout) === expectedNet;
    checks.resultTitle = Boolean(final.resultTitle);
    checks.noConsoleErrors = evidence.consoleErrors.length === 0;
    checks.noPageErrors = evidence.pageErrors.length === 0;

    assert.equal(settledEvent !== undefined, true, "MatchSettled event must be emitted");
    assert.equal(eventFee, expectedFee, "settlement event fee must equal pot * feeBps");
    assert.equal(eventNet, expectedNet, "settlement event net must equal pot minus fee");
    assert.equal(eventWinnerPayout, expectedNet, "settlement event must pay winner net");
    assert.equal(treasuryDelta, expectedFee, "treasury must receive protocol fee");
    assert.ok(winnerDelta !== null && winnerDelta >= expectedNet, "winner must receive at least net payout");
    assert.equal(vaultDelta, -pot, "vault must decrease by exactly the pot");
    assert.equal(checks.uiShowsNetPayout, true, `UI must show net payout ${expectedNet} lamports`);
    assert.equal(checks.noConsoleErrors, true, `console errors: ${JSON.stringify(evidence.consoleErrors)}`);
    assert.equal(checks.noPageErrors, true, `page errors: ${JSON.stringify(evidence.pageErrors)}`);

    evidence.durationMs = Date.now() - startedAt;
    evidence.result = "PASS";
    fs.writeFileSync(EVIDENCE_FILE, JSON.stringify(evidence, null, 2));
    console.log(
      `[e2e] PASS — table #${matchId} vs bot in ${(evidence.durationMs / 1000).toFixed(1)}s; ` +
        `winner seat ${baseMatch.winnerSeat} (${baseMatch.winnerSeat === 1 ? "human" : "bot"}); ` +
        `bot moves ${botRecord.moves?.length ?? 0}; settlement ${final.settlementSig}`,
    );
    console.log(`[e2e] evidence: evidence/phase5-e2e.json`);
  } catch (e) {
    evidence.error = e instanceof Error ? e.message : String(e);
    fs.writeFileSync(EVIDENCE_FILE, JSON.stringify(evidence, null, 2));
    throw e;
  } finally {
    await browser.close();
  }
}

main().catch((e) => {
  console.error("[e2e] FAILED:", e?.stack ?? e);
  process.exit(1);
});
