// Phase 5: API helpers for the house bot (devnet-only server worker).
export interface BotChallenge {
  matchId: string;
  stake: string;
  host: string;
  bot: string;
  createSig: string;
}

export async function createBotChallenge(stakeLamports: bigint): Promise<BotChallenge> {
  const res = await fetch("/api/bot/challenge", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ stakeLamports: stakeLamports.toString() }),
  });
  const json: any = await res.json().catch(() => ({}));
  if (!res.ok || !json.ok) {
    throw new Error(json.error ?? `bot challenge failed (${res.status})`);
  }
  return json as BotChallenge;
}

let botAddressPromise: Promise<string | null> | null = null;

/** Public bot address (used only for display labels such as "Cupped Bot"). */
export function fetchBotAddress(): Promise<string | null> {
  if (!botAddressPromise) {
    botAddressPromise = fetch("/api/bot/info")
      .then((r) => (r.ok ? r.json() : null))
      .then((j: any) => (typeof j?.bot === "string" && j.bot.length > 0 ? j.bot : null))
      .catch(() => {
        botAddressPromise = null;
        return null;
      });
  }
  return botAddressPromise;
}
