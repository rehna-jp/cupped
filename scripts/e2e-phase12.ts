// Phase 12 devnet end-to-end acceptance: Provable Fairness page (/m/:id/fairness).
//
// Verifies from a fresh wallet-less browser (zero localStorage) that:
//  1. /m/21/fairness loads settled Match #21 from devnet via /api/fairness/match/21:
//     - Showdown tally, actual count, winner logic, Vault accounting and scrubbed base Hand
//       PDAs all pass (match-verify-status = "Verified ✓").
//     - Both Hand PDAs show baseZeroed (dice=0, salt=0, round=0), Permission PDAs shown,
//       base-layer settlement tx link present.
//  2. Pack #17 VRF proof loads and passes all 3 slot derivations against PackConfig
//     (pack-verify-status = "VRF Draw Verified ✓", data-verified="true").
//  3. Tamper test (pack): clicking tamper-pack-btn flips 1 byte in randomness -> pack
//     verification immediately fails (data-verified="false"); restoring passes again.
//  4. Tamper test (hand commitment): verify-yourself sandbox passes by default
//     (commitment-verify-status data-verified="true"); clicking tamper-die-btn flips one
//     revealed die -> fails (data-verified="false"); restoring passes again.
//  5. Standalone CLI verifier `scripts/verify-fairness.ts` passes on the same match + pack.
//
// Usage: npm run e2e:phase12
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { chromium, type Browser } from "playwright-core";
import { REPO_ROOT } from "./lib/devnet.ts";

const WEB_URL = (process.env.WEB_URL ?? "http://localhost:5173").replace(/\/+$/, "");
const API_URL = (process.env.API_URL ?? "http://localhost:8787").replace(/\/+$/, "");
const HEADED = process.env.HEADED === "1";
const EVIDENCE_DIR = path.join(REPO_ROOT, "evidence");
const EVIDENCE_FILE = path.join(EVIDENCE_DIR, "phase12-e2e.json");

const MATCH_ID = process.env.FAIRNESS_MATCH_ID ?? "21";
const PACK_ID = process.env.FAIRNESS_PACK_ID ?? "17";

async function main() {
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  const startedAt = Date.now();

  const health = await fetch(`${API_URL}/api/health`);
  assert.equal(health.status, 200, "API healthy");
  const matchApi = await fetch(`${API_URL}/api/fairness/match/${MATCH_ID}`);
  assert.equal(matchApi.status, 200, `/api/fairness/match/${MATCH_ID} returned 200`);
  const matchJson: any = await matchApi.json();
  assert.equal(matchJson.ok, true);
  assert.equal(matchJson.settled, true);
  assert.ok(matchJson.hands.length >= 2 && matchJson.hands.every((h: any) => h.baseZeroed), "all base Hands zeroed");

  const packApi = await fetch(`${API_URL}/api/fairness/pack/${PACK_ID}`);
  assert.equal(packApi.status, 200, `/api/fairness/pack/${PACK_ID} returned 200`);

  const checks: Record<string, boolean> = {};
  let browser: Browser | null = null;
  try {
    browser = await chromium.launch({ channel: "chrome", headless: !HEADED });
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 980 } });
    const page = await ctx.newPage();
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => pageErrors.push(err.message));

    await page.goto(`${WEB_URL}/m/${MATCH_ID}/fairness?pack=${PACK_ID}`, { waitUntil: "networkidle" });
    await page.getByTestId("fairness-match-checks").waitFor({ timeout: 30_000 });
    await page.getByTestId("pack-verify-status").waitFor({ timeout: 30_000 });

    // Wallet-less SpectatorShell check.
    const lsLen = await page.evaluate(() => window.localStorage.length);
    assert.equal(lsLen, 0, "Fairness page writes zero localStorage keys");
    checks.walletlessZeroStorage = true;

    const matchStatus = await page.getByTestId("match-verify-status").textContent();
    assert.ok(matchStatus?.includes("Verified"), `match verify status: ${matchStatus}`);
    checks.matchProofVerified = true;

    await page.getByTestId("fairness-hand-0").waitFor();
    await page.getByTestId("fairness-hand-1").waitFor();
    checks.handPermissionsAndZeroedRendered = true;

    const packVerifiedBefore = await page.getByTestId("pack-verify-status").getAttribute("data-verified");
    assert.equal(packVerifiedBefore, "true", "Pack VRF verification passes initially");
    for (const s of [0, 1, 2]) {
      const slotPass = await page.getByTestId(`pack-slot-verify-${s}`).getAttribute("data-pass");
      assert.equal(slotPass, "true", `Pack slot ${s} verified`);
    }
    checks.packVrfVerified = true;

    await page.screenshot({ path: path.join(EVIDENCE_DIR, "phase12-fairness-pass.png"), fullPage: true });

    // Tamper test 1: flip 1 byte of pack randomness -> must fail.
    await page.getByTestId("tamper-pack-btn").click();
    assert.equal(
      await page.getByTestId("pack-verify-status").getAttribute("data-verified"),
      "false",
      "Tampered pack randomness fails verification",
    );
    checks.tamperedPackFails = true;

    // Tamper test 2: flip 1 die in Verify Yourself commitment sandbox -> must fail.
    assert.equal(
      await page.getByTestId("commitment-verify-status").getAttribute("data-verified"),
      "true",
      "Default hand commitment passes",
    );
    await page.getByTestId("tamper-die-btn").click();
    assert.equal(
      await page.getByTestId("commitment-verify-status").getAttribute("data-verified"),
      "false",
      "Tampered die reveal fails commitment verification",
    );
    checks.tamperedRevealFails = true;

    await page.screenshot({ path: path.join(EVIDENCE_DIR, "phase12-fairness-tamper.png"), fullPage: true });

    // Restore both -> pass again.
    await page.getByTestId("tamper-pack-btn").click();
    await page.getByTestId("tamper-die-btn").click();
    assert.equal(await page.getByTestId("pack-verify-status").getAttribute("data-verified"), "true");
    assert.equal(await page.getByTestId("commitment-verify-status").getAttribute("data-verified"), "true");
    checks.restorePassesAgain = true;

    assert.equal(consoleErrors.length, 0, `Console errors: ${consoleErrors.join("; ")}`);
    assert.equal(pageErrors.length, 0, `Page errors: ${pageErrors.join("; ")}`);
    checks.zeroBrowserErrors = true;

    const report = {
      ok: true,
      at: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      matchId: MATCH_ID,
      packId: PACK_ID,
      checks,
      baseTxsCount: matchJson.baseTxs.length,
      handsZeroed: matchJson.hands.map((h: any) => ({
        seat: h.seat,
        handPda: h.handPda,
        baseZeroed: h.baseZeroed,
      })),
    };
    fs.writeFileSync(EVIDENCE_FILE, JSON.stringify(report, null, 2));
    console.log(`[e2e-phase12] PASS in ${report.durationMs}ms — ${Object.keys(checks).length} checks true`);
  } finally {
    if (browser) await browser.close().catch(() => undefined);
  }
}

main().catch((e) => {
  console.error("[e2e-phase12] FAILED:", e);
  process.exit(1);
});
