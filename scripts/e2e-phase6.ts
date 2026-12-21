// Phase 6 acceptance: a fresh player plays a full match vs the house bot while a third,
// wallet-less browser watches live at /watch/:id using only the public API. The spectator
// browser's network traffic is captured and inspected: before the first challenge it must
// contain no hidden dice/salt/hand fields and no dice-shaped arrays; the spectator must never
// request the TEE/RPC directly or carry a token, and the lobby must show the live table.
//
// Usage:
//   npm run e2e:phase6              # headless Chrome (playwright-core, channel "chrome")
//   HEADED=1 npm run e2e:phase6     # watch it play
//
// Requires API (http://localhost:8787, public indexer + funded bot) and Vite (http://localhost:5173).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { Connection, Keypair } from "@solana/web3.js";
import { chromium, type Page, type Response } from "playwright-core";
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
const EVIDENCE_DIR = path.join(ROOT, "evidence");
const EVIDENCE_FILE = path.join(EVIDENCE_DIR, "phase6-e2e.json");
const HEADED = process.env.HEADED === "1";
const RECORD_VIDEO = process.env.RECORD_VIDEO === "1";
const MATCH_BUDGET_MS = Number(process.env.MATCH_BUDGET_MS ?? 8 * 60_000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();

type Phase = "pre_reveal" | "post_reveal";

interface CapturedResponse {
  url: string;
  path: string;
  phase: Phase;
  at: number;
  status: number;
  body: string;
  json: any | null;
}

const FORBIDDEN_KEY_RE = /hand|salt|secret|hidden|private/i;

/** Returns privacy violations in a JSON payload. `preReveal` also forbids nonzero reveals. */
function scanPayload(value: any, path: string, preReveal: boolean, hits: string[]): void {
  if (Array.isArray(value)) {
    if (
      preReveal &&
      value.length === 5 &&
      value.every((n) => Number.isInteger(n) && n >= 1 && n <= 6)
    ) {
      hits.push(`dice-shaped array at ${path}: ${JSON.stringify(value)}`);
    }
    value.forEach((v, i) => scanPayload(v, `${path}[${i}]`, preReveal, hits));
    return;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_KEY_RE.test(k)) hits.push(`forbidden key ${path}.${k}`);
      if (preReveal && k === "revealedDice" && Array.isArray(v)) {
        const anyNonZero = v.some(
          (row: any) => Array.isArray(row) && row.some((n: any) => Number(n) !== 0),
        );
        if (anyNonZero) hits.push(`nonzero revealedDice before reveal at ${path}.${k}`);
      }
      if (preReveal && k === "revealed" && Array.isArray(v) && v.length > 0) {
        hits.push(`revealed event data before reveal at ${path}.${k}`);
      }
      if (preReveal && k === "lastRevealRound" && Number(v) !== 0) {
        hits.push(`lastRevealRound=${v} before reveal at ${path}.${k}`);
      }
      scanPayload(v, `${path}.${k}`, preReveal, hits);
    }
  }
}

async function readTableState(page: Page) {
  return page.evaluate(() => {
    const el = document.querySelector("[data-testid=table-page]") as HTMLElement | null;
    if (!el) return null;
    const bidEl = document.querySelector("[data-testid=standing-bid]") as HTMLElement | null;
    const resultEl = document.querySelector("[data-testid=result-panel]") as HTMLElement | null;
    const settleEl = document.querySelector("[data-testid=settlement-status]") as HTMLElement | null;
    const sigEl = document.querySelector("[data-testid=settlement-sig]") as HTMLElement | null;
    return {
      matchId: el.dataset.matchId ?? "",
      status: Number(el.dataset.status ?? -1),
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
    phase: 6,
    startedAt: nowIso(),
    webUrl: WEB_URL,
    apiUrl: API_URL,
    baseRpc: BASE_RPC,
    teeFqdn: DEFAULT_TEE_FQDN,
    timingsMs: {} as Record<string, number>,
    checks: {} as Record<string, boolean>,
    screenshots: [] as string[],
    playerConsoleErrors: [] as string[],
    playerPageErrors: [] as string[],
    spectatorConsoleErrors: [] as string[],
    spectatorPageErrors: [] as string[],
    lobbyConsoleErrors: [] as string[],
  };

  // Preflight.
  const health = await fetch(`${API_URL}/api/health`).then((r) => r.json());
  assert.equal(health.ok, true, "API server health check failed");
  assert.equal(health.indexer?.ready, true, "indexer must be ready before the phase 6 e2e");
  assert.ok(typeof health.bot === "string" && health.bot.length > 0, "bot wallet must be exposed");
  const botBefore = await fetch(`${API_URL}/api/bot/info`).then((r) => r.json());
  assert.ok(
    BigInt(botBefore.balanceLamports ?? "0") > 80_000_000n,
    `bot bankroll is low (${botBefore.balanceLamports} lamports) — run npm run faucet:topup`,
  );
  const faucetStatus = await fetch(`${API_URL}/api/faucet/status`).then((r) => r.json());
  assert.ok(
    BigInt(faucetStatus.balanceLamports ?? "0") > 200_000_000n,
    `faucet low (${faucetStatus.balanceLamports} lamports) — run npm run faucet:topup`,
  );
  const webRes = await fetch(WEB_URL).catch(() => null);
  assert.ok(webRes && webRes.ok, `web dev server is not reachable at ${WEB_URL}`);
  evidence.botBefore = { bot: botBefore.bot, balanceLamports: botBefore.balanceLamports };

  // Optional backup-video capture (RECORD_VIDEO=1): Playwright records each context's page
  // as webm (requires `npx playwright-core install ffmpeg` once). The player clip follows
  // Home -> Play vs Bot -> live match -> result; the spectator clip follows /watch/:id live
  // through public reveal and settlement.
  const videoDir = path.join(EVIDENCE_DIR, ".video-tmp");
  if (RECORD_VIDEO) fs.mkdirSync(videoDir, { recursive: true });
  const videoOpts = RECORD_VIDEO
    ? { recordVideo: { dir: videoDir, size: { width: 1440, height: 1020 } } }
    : {};
  const browser = await chromium.launch({
    channel: "chrome",
    headless: !HEADED,
    args: ["--disable-dev-shm-usage"],
  });

  try {
    // ------------------------------------------------------------ player browser
    const playerCtx = await browser.newContext({ viewport: { width: 1440, height: 1020 }, ...videoOpts });
    const player = await playerCtx.newPage();
    const playerVideo = player.video();
    player.on("console", (msg) => {
      if (msg.type() === "error") evidence.playerConsoleErrors.push(msg.text().slice(0, 400));
    });
    player.on("pageerror", (err) => evidence.playerPageErrors.push(String(err).slice(0, 400)));
    const playerShot = async (name: string, fullPage = false) => {
      await player.screenshot({ path: path.join(EVIDENCE_DIR, name), fullPage }).catch(() => {});
      if (!evidence.screenshots.includes(name)) evidence.screenshots.push(name);
    };

    console.log("[e2e] fresh player browser: Home -> Play vs Bot");
    await player.goto(WEB_URL, { waitUntil: "domcontentloaded" });
    await player.waitForSelector("[data-testid=play-bot]", { timeout: 30_000 });
    await player.waitForFunction(
      () => Boolean((document.querySelector("[data-testid=stake-input]") as HTMLInputElement | null)?.value),
      null,
      { timeout: 20_000 },
    );
    const playStart = Date.now();
    await player.locator("[data-testid=play-bot]").click();
    await player.waitForURL(/\/t\/\d+$/, { timeout: 150_000 });
    const matchId = new URL(player.url()).pathname.split("/").pop()!;
    assert.match(matchId, /^\d+$/);
    evidence.matchId = matchId;
    evidence.timingsMs.clickToTable = Date.now() - playStart;
    await player.waitForSelector("[data-testid=table-page]", { timeout: 30_000 });

    await player.waitForFunction(
      () => {
        const el = document.querySelector("[data-testid=table-page]");
        const dice = document.querySelector("[data-testid=own-dice]");
        return (
          el?.getAttribute("data-status") === "4" &&
          el?.getAttribute("data-my-seat") === "1" &&
          Boolean(dice)
        );
      },
      null,
      { timeout: Number(process.env.LIVE_TIMEOUT_MS ?? 240_000), polling: 500 },
    );
    evidence.timingsMs.clickToLiveRound = Date.now() - playStart;
    const ownHandRaw = await player.locator("[data-testid=own-dice]").getAttribute("data-dice");
    assert.ok(ownHandRaw && ownHandRaw.length > 0, "player own dice visible only to the player");
    const ownHand = ownHandRaw!.split(",").map(Number);
    const ownHandCompact = JSON.stringify(ownHand);
    evidence.player = { seat: 1, ownHand: ownHandRaw };
    console.log(`[e2e] player live at table #${matchId} with own hand [${ownHandRaw}]`);

    // ------------------------------------------------------------ spectator browser
    const specCtx = await browser.newContext({ viewport: { width: 1440, height: 1020 }, ...videoOpts });
    const spectator = await specCtx.newPage();
    const spectatorVideo = spectator.video();
    let phase: Phase = "pre_reveal";
    const captured: CapturedResponse[] = [];
    const pendingResponses: Array<Promise<void>> = [];
    const spectatorRequests: string[] = [];
    spectator.on("request", (req) => spectatorRequests.push(req.url()));
    spectator.on("console", (msg) => {
      if (msg.type() === "error") evidence.spectatorConsoleErrors.push(msg.text().slice(0, 400));
    });
    spectator.on("pageerror", (err) => evidence.spectatorPageErrors.push(String(err).slice(0, 400)));
    spectator.on("response", (res: Response) => {
      const url = res.url();
      if (!url.includes("/api/")) return;
      const p = phase;
      const at = Date.now();
      const task = res
        .text()
        .then((body) => {
          let json: any = null;
          try {
            json = JSON.parse(body);
          } catch {
            // non-JSON response (unlikely for /api)
          }
          captured.push({
            url,
            path: new URL(url).pathname,
            phase: p,
            at,
            status: res.status(),
            body,
            json,
          });
        })
        .catch(() => {});
      pendingResponses.push(task);
    });
    const flushCaptured = async () => {
      await Promise.allSettled(pendingResponses.splice(0));
    };
    const specShot = async (name: string, fullPage = false) => {
      await spectator.screenshot({ path: path.join(EVIDENCE_DIR, name), fullPage }).catch(() => {});
      if (!evidence.screenshots.includes(name)) evidence.screenshots.push(name);
    };

    const specStart = Date.now();
    console.log("[e2e] third browser (no wallet): opening /watch/" + matchId);
    await spectator.goto(`${WEB_URL}/watch/${matchId}`, { waitUntil: "domcontentloaded" });
    await spectator.waitForSelector("[data-testid=watch-page][data-status='4']", { timeout: 60_000 });
    await spectator.waitForSelector("[data-testid=watch-seats]", { timeout: 20_000 });
    await spectator.waitForSelector("[data-testid=watch-live]", { timeout: 20_000 });
    evidence.timingsMs.playerLiveToSpectatorLive = Date.now() - specStart;
    await sleep(1_600);

    const specLive = await spectator.evaluate(() => {
      const el = document.querySelector("[data-testid=watch-page]") as HTMLElement | null;
      const bid = document.querySelector("[data-testid=watch-bid]") as HTMLElement | null;
      return {
        status: Number(el?.dataset.status ?? -1),
        round: Number(el?.dataset.round ?? 0),
        live: el?.dataset.live ?? "",
        settled: el?.dataset.settled ?? "",
        source: el?.dataset.source ?? "",
        revealRound: Number(el?.dataset.revealRound ?? 0),
        bidQty: Number(bid?.dataset.qty ?? 0),
        bidFace: Number(bid?.dataset.face ?? 0),
        hiddenCupCount: document.querySelectorAll("[data-testid=watch-seats] .die--hidden").length,
        revealedDiceCount: document.querySelectorAll("[data-testid=watch-reveal] [role=img]").length,
        ownHandPresent: Boolean(document.querySelector("[data-testid=own-hand]")),
        bodyMentionsYourHand: /your hand/i.test(document.body.innerText),
        privacyNote: document.querySelector("[data-testid=watch-privacy-note]")?.textContent?.replace(/\s+/g, " ").trim() ?? "",
        spectatorBadge: document.querySelector("[data-testid=spectator-badge]")?.textContent?.trim() ?? "",
        watchText: (document.querySelector("[data-testid=watch-live]")?.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 400),
      };
    });
    const specStorage = await spectator.evaluate(() => Object.keys(localStorage));
    evidence.spectator = { live: specLive, localStorageKeys: specStorage };
    assert.equal(specLive.live, "true", "spectator must be reading live TEE state");
    assert.equal(specLive.revealRound, 0, "no reveal before the first challenge");
    assert.equal(specLive.ownHandPresent, false, "spectator page must not render an own-hand panel");
    assert.equal(specLive.bodyMentionsYourHand, false, "spectator copy must not claim a personal hand");
    assert.ok(specLive.hiddenCupCount >= 2, "spectator should see hidden cup counts for seated hands");
    assert.equal(specLive.revealedDiceCount, 0, "no revealed dice before a challenge");
    assert.deepEqual(specStorage, [], "spectator shell must not create a session wallet in localStorage");
    await specShot("phase6-watch-live.png");

    // ------------------------------------------------------------ lobby (player context, second tab)
    const lobby = await playerCtx.newPage();
    lobby.on("console", (msg) => {
      if (msg.type() === "error") evidence.lobbyConsoleErrors.push(msg.text().slice(0, 400));
    });
    const lobbyStart = Date.now();
    await lobby.goto(`${WEB_URL}/lobby`, { waitUntil: "domcontentloaded" });
    await lobby.waitForSelector(`[data-testid=lobby-table-${matchId}]`, { timeout: 30_000 });
    await lobby.waitForTimeout(600);
    await lobby.locator("[data-testid=lobby-refresh]").click().catch(() => {});
    await lobby.waitForSelector(`[data-testid=lobby-table-${matchId}]`, { timeout: 15_000 });
    const lobbyRow = await lobby.evaluate((id) => {
      const row = document.querySelector(`[data-testid=lobby-table-${id}]`) as HTMLElement | null;
      const watch = document.querySelector(`[data-testid=lobby-watch-${id}]`) as HTMLElement | null;
      return {
        found: Boolean(row),
        live: row?.dataset.live ?? "",
        status: row?.dataset.status ?? "",
        watchHref: watch?.getAttribute("href") ?? "",
        watchText: watch?.textContent?.trim() ?? "",
        sourceText: document.querySelector("[data-testid=lobby-source]")?.textContent?.trim() ?? "",
        rowText: (row?.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 300),
      };
    }, matchId);
    evidence.lobby = { ...lobbyRow, timingsMs: Date.now() - lobbyStart };
    await lobby.screenshot({ path: path.join(EVIDENCE_DIR, "phase6-lobby.png"), fullPage: false }).catch(() => {});
    if (!evidence.screenshots.includes("phase6-lobby.png")) evidence.screenshots.push("phase6-lobby.png");
    assert.equal(lobbyRow.found, true, "lobby must list the live table");
    assert.equal(lobbyRow.live, "true", "lobby row should show live indexer state");
    assert.equal(lobbyRow.watchHref, `/watch/${matchId}`, "lobby should link to the public watch page");
    assert.match(lobbyRow.sourceText, /Public indexer/i);
    await lobby.close();

    // ------------------------------------------------------------ pre-reveal network audit
    await flushCaptured();
    const preResponses = captured.filter((r) => r.phase === "pre_reveal");
    const preMatchResponses = preResponses.filter((r) => r.path === `/api/matches/${matchId}`);
    const preEventResponses = preResponses.filter((r) => r.path === `/api/matches/${matchId}/events`);
    assert.ok(preMatchResponses.length >= 2, "spectator should have polled public match state before reveal");
    assert.ok(preEventResponses.length >= 1, "spectator should have fetched the public event log before reveal");

    let prePrivacyHits: string[] = [];
    let preOwnHandLeak = 0;
    let preForbiddenKeys = 0;
    for (const r of preResponses) {
      if (r.json) scanPayload(r.json, r.path, true, prePrivacyHits);
      if (r.body.replace(/\s+/g, "").includes(ownHandCompact)) preOwnHandLeak += 1;
      if (r.json) {
        const keyHits: string[] = [];
        scanPayload(r.json, r.path, false, keyHits);
        preForbiddenKeys += keyHits.length;
      }
    }
    prePrivacyHits = [...new Set(prePrivacyHits)];
    const lastPreMatch = preMatchResponses[preMatchResponses.length - 1]!.json?.match;
    assert.ok(lastPreMatch, "pre-reveal match JSON missing");
    assert.equal(lastPreMatch.lastRevealRound, 0, "API must report no reveal before a challenge");
    assert.equal(
      lastPreMatch.revealedDice.flat().every((d: number) => d === 0),
      true,
      "API must not contain revealed dice before the challenge",
    );
    assert.ok(
      (lastPreMatch.commitments ?? []).filter((c: string) => /^[0-9a-f]{64}$/.test(c)).length >= 2,
      "pre-reveal API should expose the commitments (public fairness data)",
    );
    evidence.preReveal = {
      responseCount: preResponses.length,
      matchResponseCount: preMatchResponses.length,
      eventResponseCount: preEventResponses.length,
      samplePaths: [...new Set(preResponses.map((r) => r.path))],
      apiMatch: {
        status: lastPreMatch.status,
        round: lastPreMatch.round,
        live: lastPreMatch.live,
        source: lastPreMatch.source,
        lastRevealRound: lastPreMatch.lastRevealRound,
        revealedDiceAllZero: lastPreMatch.revealedDice.flat().every((d: number) => d === 0),
        commitments: (lastPreMatch.commitments ?? []).filter((c: string) => c.length === 64),
        publicKeys: Object.keys(lastPreMatch),
      },
      hiddenDiceFieldHits: prePrivacyHits,
      forbiddenKeyHits: preForbiddenKeys,
      ownHandLeakHits: preOwnHandLeak,
    };
    assert.deepEqual(prePrivacyHits, [], `pre-reveal privacy violations: ${JSON.stringify(prePrivacyHits)}`);
    assert.equal(preForbiddenKeys, 0, "forbidden key names found in pre-reveal API responses");
    assert.equal(preOwnHandLeak, 0, "player's hidden hand leaked into spectator network before reveal");

    // Wait for the bot's opening bid so the first human action is a challenge (clean reveal trigger).
    console.log("[e2e] waiting for bot's opening bid (pre-reveal window)…");
    await player.waitForFunction(
      () => {
        const el = document.querySelector("[data-testid=table-page]");
        if (el?.getAttribute("data-status") !== "4") return false;
        const bid = document.querySelector("[data-testid=standing-bid]") as HTMLElement | null;
        const qty = Number(bid?.dataset.qty ?? 0);
        const challenge = document.querySelector("[data-testid=challenge]") as HTMLButtonElement | null;
        return qty > 0 && Boolean(challenge) && !challenge!.disabled;
      },
      null,
      { timeout: 30_000, polling: 200 },
    );
    await flushCaptured();

    // ------------------------------------------------------------ play loop (player browser)
    let firstChallengeClicked = false;
    let revealCaptured = false;
    let showdownShot = false;
    let finalPlayerShot = false;
    let loopCount = 0;
    const deadline = Date.now() + MATCH_BUDGET_MS;
    const revealDom: any = {};

    while (Date.now() < deadline) {
      loopCount++;
      const st = await readTableState(player);

      if (await visible(player, "[data-testid=showdown]")) {
        if (!showdownShot) {
          await playerShot("phase6-player-showdown.png");
          showdownShot = true;
        }
        await player.locator("[data-testid=showdown-continue]").click({ timeout: 1500 }).catch(() => {});
      }

      if (st?.resultVisible) {
        if (!finalPlayerShot) {
          await sleep(400);
          await playerShot("phase6-player-result.png", true);
          finalPlayerShot = true;
        }
        if (st.settled && st.settlementSig) break;
        await sleep(500);
        continue;
      }

      if (st && st.status === 4 && (await visible(player, "[data-testid=action-zone]"))) {
        const timeoutBtn = player.locator("[data-testid=claim-timeout]");
        if ((await timeoutBtn.isVisible().catch(() => false)) && (await timeoutBtn.isEnabled().catch(() => false))) {
          await timeoutBtn.click();
          await sleep(900);
          continue;
        }
        const challengeBtn = player.locator("[data-testid=challenge]");
        const bidBtn = player.locator("[data-testid=place-bid]");
        let action: "challenge" | "bid" | null = null;
        if (await challengeBtn.isEnabled().catch(() => false)) action = "challenge";
        else if (await bidBtn.isEnabled().catch(() => false)) action = "bid";
        if (action) {
          if (action === "challenge" && !firstChallengeClicked) {
            // Flip the audit phase BEFORE the click: every spectator response from here on is post-reveal.
            phase = "post_reveal";
            firstChallengeClicked = true;
          }
          const pre = { round: st.round, qty: st.bidQty, face: st.bidFace };
          console.log(`[e2e] player round ${st.round}: ${action} (standing ${st.bidQty}x${st.bidFace})`);
          if (action === "challenge") await challengeBtn.click();
          else await bidBtn.click();
          await player
            .waitForFunction(
              (p) => {
                const el = document.querySelector("[data-testid=table-page]");
                if (!el) return true;
                if (el.getAttribute("data-status") !== "4") return true;
                if (Number(el.getAttribute("data-round")) !== p.round) return true;
                const zone = document.querySelector("[data-testid=action-zone]");
                if (!zone) return true;
                const bidEl = document.querySelector("[data-testid=standing-bid]") as HTMLElement | null;
                return (
                  Number(bidEl?.dataset.qty ?? 0) !== p.qty ||
                  Number(bidEl?.dataset.face ?? 0) !== p.face
                );
              },
              pre,
              { timeout: 25_000, polling: 150 },
            )
            .catch(() => {});

          if (action === "challenge" && !revealCaptured) {
            console.log("[e2e] first challenge clicked — waiting for the public reveal on the spectator page…");
            await spectator.waitForSelector("[data-testid=watch-reveal]", { timeout: 25_000 });
            const rdom = await spectator.evaluate(() => {
              const el = document.querySelector("[data-testid=watch-reveal]") as HTMLElement | null;
              return {
                round: Number(el?.dataset.round ?? 0),
                text: (el?.textContent ?? "").replace(/\s+/g, " ").trim(),
                shownDice: document.querySelectorAll("[data-testid=watch-reveal] [role=img]").length,
                revealedRounds: document.querySelectorAll("[data-testid=watch-reveal]").length,
                status: document.querySelector("[data-testid=watch-page]")?.getAttribute("data-status"),
                revealRound: document.querySelector("[data-testid=watch-page]")?.getAttribute("data-reveal-round"),
              };
            });
            Object.assign(revealDom, rdom);
            await specShot("phase6-watch-reveal.png");
            evidence.reveal = {
              dom: rdom,
              capturedAt: nowIso(),
            };
            assert.ok(rdom.round >= 1, "spectator reveal should show a round number");
            assert.ok(rdom.shownDice >= 2, "spectator should see revealed dice after a challenge");
            assert.ok(/Called|called/.test(rdom.text), "spectator reveal should describe the challenge call");
            revealCaptured = true;
          }
          await sleep(250);
          continue;
        }
      }
      await sleep(350);
    }

    assert.equal(revealCaptured, true, "a reveal should have been observed by the spectator before the match ended");
    assert.equal(firstChallengeClicked, true, "the player should have clicked at least one challenge");

    // ------------------------------------------------------------ final states
    console.log("[e2e] waiting for on-chain settlement (player + spectator)…");
    await player.waitForFunction(
      () => {
        const result = document.querySelector("[data-testid=result-panel]");
        const el = document.querySelector("[data-testid=table-page]");
        const sig = el?.getAttribute("data-settlement-sig");
        return Boolean(result) && el?.getAttribute("data-settled") === "true" && Boolean(sig);
      },
      null,
      { timeout: 180_000, polling: 500 },
    );
    await spectator.waitForFunction(
      () => {
        const el = document.querySelector("[data-testid=watch-page]");
        const result = document.querySelector("[data-testid=watch-result]");
        const settle = document.querySelector("[data-testid=watch-settlement]");
        return (
          el?.getAttribute("data-settled") === "true" &&
          Boolean(result) &&
          settle?.getAttribute("data-settled") === "true"
        );
      },
      null,
      { timeout: 120_000, polling: 500 },
    );
    await sleep(350);
    const playerFinal = await readTableState(player);
    const specFinal = await spectator.evaluate(() => {
      const el = document.querySelector("[data-testid=watch-page]") as HTMLElement | null;
      const result = document.querySelector("[data-testid=watch-result]") as HTMLElement | null;
      const settle = document.querySelector("[data-testid=watch-settlement]") as HTMLElement | null;
      return {
        status: Number(el?.dataset.status ?? -1),
        settled: el?.dataset.settled === "true",
        revealRound: Number(el?.dataset.revealRound ?? 0),
        resultWinnerSeat: result?.dataset.winnerSeat ?? null,
        resultTitle: document.querySelector("[data-testid=watch-result] h1")?.textContent?.trim() ?? null,
        resultText: (result?.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 600),
        settlementText: settle?.textContent?.replace(/\s+/g, " ").trim() ?? "",
        finalRevealDice: document.querySelectorAll("[data-testid=watch-final-reveal] [role=img]").length,
        finalRevealPresent: Boolean(document.querySelector("[data-testid=watch-final-reveal]")),
        eventsCount: document.querySelectorAll("[data-testid=watch-events] .watch-event").length,
      };
    });
    await specShot("phase6-watch-result.png", true);
    evidence.final = { player: playerFinal, spectator: specFinal, loopCount };
    assert.ok(playerFinal, "player final state missing");
    assert.equal(playerFinal.settled, true, "player must see Vault settled");
    assert.equal(playerFinal.settlementState, "settled", "player settlement receipt must be found");
    assert.ok(playerFinal.settlementSig, "player settlement sig missing");
    assert.equal(specFinal.settled, true, "spectator must see settled state");
    assert.ok(specFinal.resultWinnerSeat === "0" || specFinal.resultWinnerSeat === "1");
    assert.equal(specFinal.resultWinnerSeat, playerFinal.resultWinnerSeat, "spectator winner must match player result");
    assert.match(specFinal.resultTitle ?? "", /takes the pot/i);
    assert.match(specFinal.settlementText, /Vault distributed/i);
    assert.equal(specFinal.finalRevealPresent, true, "spectator result should include the final public showdown");

    // ------------------------------------------------------------ on-chain verification
    const conn = new Connection(BASE_RPC, "confirmed");
    const matchKey = matchPda(matchId);
    const vaultKey = vaultPda(matchKey);
    const [baseMatchInfo, vaultInfo, configInfo] = await Promise.all([
      conn.getAccountInfo(matchKey, "confirmed"),
      conn.getAccountInfo(vaultKey, "confirmed"),
      conn.getAccountInfo(configPda(), "confirmed"),
    ]);
    assert.ok(baseMatchInfo && vaultInfo && configInfo, "base accounts missing");
    const baseMatch = normalizeMatch(decodeAccount<RawMatch>("Match", Buffer.from(baseMatchInfo!.data)));
    const vault = normalizeVault(decodeAccount<RawVault>("Vault", Buffer.from(vaultInfo!.data)));
    const config = normalizeConfig(decodeAccount<RawConfig>("Config", Buffer.from(configInfo!.data)));
    const tx = await conn.getTransaction(playerFinal.settlementSig, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 1,
    });
    assert.ok(tx, "settlement tx not found on base devnet");
    assert.equal(tx!.meta?.err, null, "settlement transaction failed");
    const sessionSecret = await player.evaluate(() => {
      const raw = localStorage.getItem("cupped.session.v1");
      return raw ? (JSON.parse(raw).secretKey as number[]) : null;
    });
    assert.ok(Array.isArray(sessionSecret) && sessionSecret.length === 64, "player session should exist");
    const sessionAddress = Keypair.fromSecretKey(Uint8Array.from(sessionSecret)).publicKey.toBase58();
    assert.equal(baseMatch.host, health.bot, "bot must host the table");
    assert.equal(baseMatch.players[0], health.bot, "seat 0 is the bot");
    assert.equal(baseMatch.players[1], sessionAddress, "seat 1 is the player session wallet");
    const stake = BigInt(baseMatch.stake);
    const pot = stake * BigInt(baseMatch.playerCount);
    const expectedFee = (pot * BigInt(baseMatch.feeBps)) / 10_000n;
    const expectedNet = pot - expectedFee;
    const winnerAddress = baseMatch.players[baseMatch.winnerSeat];
    const settledEvent = decodeEventsFromLogs(tx!.meta?.logMessages ?? []).find(
      (e) => e.name.toLowerCase() === "matchsettled",
    );
    const ev = settledEvent?.data ?? {};
    const eventFee = BigInt(ev.feeLamports ?? 0);
    const eventNet = BigInt(ev.netLamports ?? 0);
    assert.equal(eventFee, expectedFee, "event fee mismatch");
    assert.equal(eventNet, expectedNet, "event net mismatch");
    assert.equal(vault.settled, true, "Vault.settled must be true");
    assert.equal(vault.totalPaidOut, pot.toString(), "Vault.totalPaidOut must equal the pot");
    assert.equal(Number(ev.winnerSeat), baseMatch.winnerSeat);
    assert.equal(specFinal.resultWinnerSeat, String(baseMatch.winnerSeat), "spectator winner must match base Match winner");
    assert.equal(playerFinal.resultWinnerSeat, String(baseMatch.winnerSeat), "player winner must match base Match winner");

    evidence.onchain = {
      baseMatchStatus: baseMatch.status,
      baseWinnerSeat: baseMatch.winnerSeat,
      players: baseMatch.players.slice(0, 2),
      vaultSettled: vault.settled,
      pot: pot.toString(),
      expectedFee: expectedFee.toString(),
      expectedNet: expectedNet.toString(),
      settlementSig: playerFinal.settlementSig,
      settlementSlot: tx!.slot,
      event: {
        found: Boolean(settledEvent),
        winnerSeat: Number(ev.winnerSeat),
        feeLamports: eventFee.toString(),
        netLamports: eventNet.toString(),
        baseStatusUpdated: ev.baseStatusUpdated ?? null,
      },
      winner: winnerAddress,
    };

    // ------------------------------------------------------------ final public API + events + network audit
    await sleep(1_200);
    await flushCaptured();
    const eventsRes = await fetch(`${API_URL}/api/matches/${matchId}/events`).then((r) => r.json());
    const events: any[] = eventsRes.events ?? [];
    const eventTypes = [...new Set(events.map((e) => e.type))];
    const eventPrivacyHits: string[] = [];
    for (const evt of events) scanPayload(evt, "event", false, eventPrivacyHits);
    const challengeEvents = events.filter((e) => e.type === "challenge");
    const firstChallengeEvent = challengeEvents[0];
    const firstChallengeIdx = firstChallengeEvent ? events.indexOf(firstChallengeEvent) : -1;
    const preChallengeEvents = firstChallengeIdx >= 0 ? events.slice(0, firstChallengeIdx) : events;
    const preChallengeEventsHits: string[] = [];
    for (const evt of preChallengeEvents) scanPayload(evt, "event", true, preChallengeEventsHits);
    evidence.events = {
      count: events.length,
      types: eventTypes,
      firstChallenge: firstChallengeEvent ?? null,
      list: events.map((e) => ({ seq: e.seq, type: e.type, round: e.round, summary: e.summary })),
    };
    assert.ok(eventTypes.includes("created"), "event log should include created");
    assert.ok(eventTypes.includes("live"), "event log should include live");
    assert.ok(eventTypes.includes("challenge"), "event log should include challenge/reveal");
    assert.ok(eventTypes.includes("settled"), "event log should include settled");
    assert.ok(
      eventTypes.includes("bid") || eventTypes.includes("round_start"),
      "event log should include bid or round_start activity",
    );
    assert.ok(challengeEvents.length >= 1, "challenge events must exist");
    assert.ok(
      (firstChallengeEvent?.data?.revealed?.length ?? 0) >= 2,
      "challenge event should include public revealed dice after reveal",
    );
    assert.deepEqual(eventPrivacyHits, [], `forbidden keys in events: ${JSON.stringify(eventPrivacyHits)}`);
    assert.deepEqual(
      preChallengeEventsHits,
      [],
      `pre-challenge event privacy violations: ${JSON.stringify(preChallengeEventsHits)}`,
    );

    // Network-level checks across the whole spectator session.
    const allResponses = captured;
    const allForbiddenHits: string[] = [];
    for (const r of allResponses) {
      if (!r.json) continue;
      const hits: string[] = [];
      scanPayload(r.json, r.path, false, hits);
      allForbiddenHits.push(...hits);
    }
    const postResponses = allResponses.filter((r) => r.phase === "post_reveal");
    const postMatchResponses = postResponses.filter((r) => r.path === `/api/matches/${matchId}`);
    const sawNonZeroReveal = postMatchResponses.some((r) =>
      (r.json?.match?.revealedDice ?? []).some((row: any[]) => row.some((n) => Number(n) !== 0)),
    );
    const sawSettled = postMatchResponses.some((r) => r.json?.match?.settled === true);
    const apiRequests = spectatorRequests.filter((u) => {
      try {
        const url = new URL(u);
        return url.protocol === "http:" || url.protocol === "https:";
      } catch {
        return false;
      }
    });
    const origin = new URL(WEB_URL).origin;
    const offOrigin = apiRequests.filter((u) => new URL(u).origin !== origin);
    const tokenish = apiRequests.filter((u) => /token=|magicblock\.app|:8787/i.test(u));
    evidence.networkAudit = {
      spectatorApiResponses: allResponses.length,
      preRevealResponses: preResponses.length,
      postRevealResponses: postResponses.length,
      preRevealMatchPolls: preMatchResponses.length,
      postRevealMatchPolls: postMatchResponses.length,
      sawPublicRevealAfterChallenge: sawNonZeroReveal,
      sawSettledAfterReveal: sawSettled,
      allResponsesForbiddenKeyHits: [...new Set(allForbiddenHits)],
      spectatorRequestCount: apiRequests.length,
      spectatorRequestOrigins: [...new Set(apiRequests.map((u) => new URL(u).origin))],
      offOriginRequests: offOrigin,
      tokenOrDirectRpcRequests: tokenish,
      sampleRequests: [...new Set(apiRequests.map((u) => new URL(u).pathname))].slice(0, 20),
    };
    assert.equal(allForbiddenHits.length, 0, `forbidden keys in spectator traffic: ${JSON.stringify(allForbiddenHits)}`);
    assert.equal(sawNonZeroReveal, true, "spectator should receive public revealed dice only after the challenge");
    assert.equal(sawSettled, true, "spectator should receive the settled state");
    assert.deepEqual(offOrigin, [], `spectator made off-origin requests: ${JSON.stringify(offOrigin)}`);
    assert.deepEqual(tokenish, [], `spectator sent token/direct RPC requests: ${JSON.stringify(tokenish)}`);

    const checks = evidence.checks;
    checks.spectatorLiveWithNoWallet = specLive.live === "true" && specStorage.length === 0;
    checks.spectatorShellHasSpectatorBadge = specLive.spectatorBadge.includes("Spectator");
    checks.spectatorNoOwnHandPanel = specLive.ownHandPresent === false && specLive.bodyMentionsYourHand === false;
    checks.spectatorHiddenCupsBeforeReveal = specLive.hiddenCupCount >= 2 && specLive.revealedDiceCount === 0;
    checks.preRevealApiRevealRoundZero = lastPreMatch.lastRevealRound === 0;
    checks.preRevealApiRevealedDiceAllZero = lastPreMatch.revealedDice.flat().every((d: number) => d === 0);
    checks.preRevealApiCommitmentsPresent =
      (lastPreMatch.commitments ?? []).filter((c: string) => c.length === 64).length >= 2;
    checks.preRevealNoHiddenDiceFields = prePrivacyHits.length === 0;
    checks.preRevealNoOwnHandLeak = preOwnHandLeak === 0;
    checks.spectatorOnlySameOriginPublicApi = offOrigin.length === 0 && tokenish.length === 0;
    checks.spectatorSawPublicRevealAfterChallenge =
      revealCaptured && revealDom.shownDice >= 2 && sawNonZeroReveal;
    checks.spectatorSawSettledResult =
      specFinal.settled === true && specFinal.resultWinnerSeat === String(baseMatch.winnerSeat);
    checks.lobbyShowedLiveTable = lobbyRow.found && lobbyRow.live === "true" && lobbyRow.watchHref === `/watch/${matchId}`;
    checks.eventLogHasCoreEvents =
      eventTypes.includes("created") &&
      eventTypes.includes("live") &&
      eventTypes.includes("challenge") &&
      eventTypes.includes("settled");
    checks.eventLogPreChallengeClean = preChallengeEventsHits.length === 0;
    checks.eventChallengeShowsPublicReveal = (firstChallengeEvent?.data?.revealed?.length ?? 0) >= 2;
    checks.settlementTxOnBase = Boolean(tx) && tx!.meta?.err === null;
    checks.vaultSettledAndDistributedPot = vault.settled === true && vault.totalPaidOut === pot.toString();
    checks.settlementEventMatches =
      Boolean(settledEvent) && eventFee === expectedFee && eventNet === expectedNet;
    checks.playerUiMatchesBaseWinner = playerFinal.resultWinnerSeat === String(baseMatch.winnerSeat);
    checks.spectatorUiMatchesBaseWinner = specFinal.resultWinnerSeat === String(baseMatch.winnerSeat);
    checks.noPlayerConsoleErrors = evidence.playerConsoleErrors.length === 0;
    checks.noPlayerPageErrors = evidence.playerPageErrors.length === 0;
    checks.noSpectatorConsoleErrors = evidence.spectatorConsoleErrors.length === 0;
    checks.noSpectatorPageErrors = evidence.spectatorPageErrors.length === 0;
    checks.noLobbyConsoleErrors = evidence.lobbyConsoleErrors.length === 0;

    assert.equal(checks.noSpectatorConsoleErrors, true, `spectator console errors: ${JSON.stringify(evidence.spectatorConsoleErrors)}`);
    assert.equal(checks.noSpectatorPageErrors, true, `spectator page errors: ${JSON.stringify(evidence.spectatorPageErrors)}`);
    assert.equal(checks.noLobbyConsoleErrors, true, `lobby console errors: ${JSON.stringify(evidence.lobbyConsoleErrors)}`);
    assert.equal(checks.noPlayerConsoleErrors, true, `player console errors: ${JSON.stringify(evidence.playerConsoleErrors)}`);
    assert.equal(checks.noPlayerPageErrors, true, `player page errors: ${JSON.stringify(evidence.playerPageErrors)}`);

    if (RECORD_VIDEO) {
      // Finalize recordings (video files are flushed when their context closes).
      await playerCtx.close();
      await specCtx.close();
      const clips: Record<string, string> = {};
      for (const [key, video, file] of [
        ["player", playerVideo, "v0.1-demo-player.webm"],
        ["spectator", spectatorVideo, "v0.1-demo-spectator.webm"],
      ] as const) {
        const raw = await video?.path().catch(() => null);
        if (raw && fs.existsSync(raw)) {
          fs.copyFileSync(raw, path.join(EVIDENCE_DIR, file));
          clips[key] = `evidence/${file}`;
        }
      }
      fs.rmSync(videoDir, { recursive: true, force: true });
      evidence.videos = clips;
    }

    evidence.durationMs = Date.now() - startedAt;
    evidence.timingsMs.total = evidence.durationMs;
    evidence.result = "PASS";
    fs.writeFileSync(EVIDENCE_FILE, JSON.stringify(evidence, null, 2));
    console.log(
      `[e2e] PASS — table #${matchId}: player vs bot settled (${(evidence.durationMs / 1000).toFixed(1)}s), ` +
        `spectator saw live round, public reveal and settlement; ${preResponses.length} pre-reveal API responses clean; ` +
        `${events.length} public events`,
    );
    console.log(`[e2e] evidence: evidence/phase6-e2e.json`);
  } catch (e) {
    evidence.error = e instanceof Error ? e.message : String(e);
    fs.writeFileSync(EVIDENCE_FILE, JSON.stringify(evidence, null, 2));
    throw e;
  } finally {
    if (RECORD_VIDEO) fs.rmSync(videoDir, { recursive: true, force: true });
    await browser.close();
  }
}

main().catch((e) => {
  console.error("[e2e] FAILED:", e?.stack ?? e);
  process.exit(1);
});
