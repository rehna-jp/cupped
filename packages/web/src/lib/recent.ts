// Non-authoritative local shortcut list. The chain is always the source of truth.
export interface RecentTable {
  matchId: string;
  createdAt: number;
  role: "host" | "guest";
  stake: string;
}

const KEY = "cupped.recent.v1";
const MAX = 8;

export function loadRecentTables(): RecentTable[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (r: any) =>
          r && typeof r.matchId === "string" && /^\d+$/.test(r.matchId) && typeof r.stake === "string",
      )
      .map((r: any) => ({
        matchId: r.matchId as string,
        createdAt: Number(r.createdAt) || Date.now(),
        role: (r.role === "host" ? "host" : "guest") as "host" | "guest",
        stake: r.stake as string,
      }))
      .slice(0, MAX);
  } catch {
    return [];
  }
}

export function rememberTable(entry: RecentTable): void {
  try {
    const rest = loadRecentTables().filter((r) => r.matchId !== entry.matchId);
    localStorage.setItem(KEY, JSON.stringify([entry, ...rest].slice(0, MAX)));
  } catch {
    // localStorage can be unavailable (private mode); harmless
  }
}

export function forgetTable(matchId: string): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(loadRecentTables().filter((r) => r.matchId !== matchId)));
  } catch {
    // ignore
  }
}

export function timeAgo(ts: number): string {
  const diff = Math.max(0, Date.now() - ts);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}
