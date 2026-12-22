import express from "express";
import cors from "cors";
import fs from "node:fs";
import path from "node:path";
import { SERVER_DIR, REPO_ROOT, PORT, BASE_RPC, TEE_FQDN, baseConnection } from "./config";
import { createFaucet } from "./faucet";
import { createBotService } from "./bot";
import { createFairnessRouter } from "./fairness";
import { createIndexer } from "./indexer";
import { createMarketService } from "./market";
import { PROGRAM_ID } from "@cupped/sdk";

const app = express();
app.use(cors());
app.use(express.json());

const connection = baseConnection();
const faucet = createFaucet(connection);
const bot = createBotService(connection, TEE_FQDN);
const indexer = createIndexer(connection, TEE_FQDN);
indexer.start();
const market = createMarketService(connection);
market.start();
const startedAt = Date.now();

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    service: "cupped-server",
    network: "devnet",
    baseRpc: BASE_RPC,
    teeFqdn: TEE_FQDN,
    programId: PROGRAM_ID.toBase58(),
    faucet: faucet.dispenser.publicKey.toBase58(),
    bot: bot.pubkey,
    indexer: { ready: indexer.ready, matches: indexer.entries.size, lastPollAt: indexer.lastPollAt },
    market: { ready: market.ready, listings: market.listingCount },
    uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
  });
});

app.use("/api/faucet", faucet.router);
app.use("/api/bot", bot.router);
app.use("/api/matches", indexer.router);
app.use("/api/market", market.router);
app.use("/api/fairness", createFairnessRouter(connection, TEE_FQDN, indexer));

// Serve the built web app if present (single-origin demo mode: `npm run build && npm start`).
const webDist = path.join(REPO_ROOT, "packages", "web", "dist");
if (fs.existsSync(path.join(webDist, "index.html"))) {
  app.use(express.static(webDist));
  app.use((req, res, next) => {
    if (req.method === "GET" && !req.path.startsWith("/api/")) {
      res.sendFile(path.join(webDist, "index.html"));
    } else {
      next();
    }
  });
}

app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error("[server] error", err);
  res.status(500).json({ ok: false, error: err?.message ?? String(err) });
});

app.listen(PORT, () => {
  console.log(`[server] Cupped API on http://localhost:${PORT}`);
  console.log(`[server] base=${BASE_RPC}`);
  console.log(`[server] tee=${TEE_FQDN}`);
  console.log(`[server] faucet=${faucet.dispenser.publicKey.toBase58()}`);
  console.log(`[server] bot=${bot.pubkey}`);
  console.log(`[server] indexer polling every ${Number(process.env.INDEXER_POLL_MS ?? "1000")}ms (public accounts only)`);
});
