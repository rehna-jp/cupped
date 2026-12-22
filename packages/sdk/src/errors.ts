// Friendly error decoding for Anchor / Cupped errors and benign race conditions.
const MESSAGES: Record<string, string> = {
  RulesBidNotHigher: "Raise the bid: more dice, or the same count on a higher face.",
  RulesBidOutOfBounds: "That bid is outside the table bounds.",
  RulesNotYourTurn: "It is not your turn yet.",
  RulesTurnExpired: "The turn timer ran out.",
  RulesCannotChallengeOwnBid: "You cannot challenge your own bid.",
  RulesChallengeNotAllowed: "There is no standing bid to challenge.",
  RulesNotInRound: "The round is not live.",
  RulesRoundNotStarted: "The round has not started yet.",
  RulesSeatInactive: "That seat is already out.",
  RulesTimeoutNotDue: "The turn timer has not expired yet.",
  RulesMatchFinished: "This match is already finished.",
  Unauthorized: "This wallet is not allowed to do that.",
  InvalidStatus: "The match moved on — refreshing the latest table state.",
  VaultAlreadySettled: "The pot has already been paid out.",
  VrfPending: "The dice roll is already in flight.",
  NoPendingVrf: "No dice roll is pending.",
  HandNotScrubbed: "Hidden hands must be scrubbed before settlement.",
  PermissionNotClosed: "Private hand permissions must be closed before settlement.",
  MatchNotOpen: "This table is no longer open.",
  InvalidStake: "Stake is outside the devnet limits.",
  InsufficientFunds: "Not enough devnet SOL for this transaction.",
  InvalidPayoutMode: "That payout mode is not supported for this table size.",
  InvalidPlayerCount: "That table size is not supported.",
  AccountNotInitialized: "That account is not initialized yet.",
  InvalidVrfCallback: "Unexpected dice roll callback.",
  InvalidDelegateState: "The account delegation state changed — refreshing.",
  ConstraintSeeds: "Account address mismatch — refreshing table state.",
  ConstraintTokenOwner: "Account owner mismatch — refreshing table state.",
  AccountAlreadyInitialized: "Already initialized — refreshing table state.",
  AlreadyProcessed: "That transaction was already processed.",
  InvalidPackStatus: "That pack is not ready for this action yet.",
  InvalidAssetAccount: "You don't own that item — equip or list an item currently in your wallet.",
  InvalidListingPrice: "Listing price must be within the allowed SOL floor and cap.",
  ListingInactive: "That listing is no longer active.",
  SelfBuy: "You cannot buy your own listing.",
  BlockhashNotFound: "The network moved on — please try again.",
};

const BENIGN_CODES = new Set([
  "VrfPending",
  "InvalidStatus",
  "AccountAlreadyInitialized",
  "AccountNotInitialized",
  "AlreadyProcessed",
]);

export function errorCode(error: unknown): string | null {
  const e: any = error;
  const code =
    e?.error?.errorCode?.code ??
    e?.errorCode?.code ??
    e?.code ??
    e?.error?.code ??
    null;
  if (typeof code === "string") return code;
  const text = errText(error);
  const m = text.match(/Error Code:\s*([A-Za-z0-9_]+)/);
  return m?.[1] ?? null;
}

export function errText(error: unknown): string {
  const e: any = error;
  const parts: string[] = [];
  if (e?.message) parts.push(String(e.message));
  if (Array.isArray(e?.logs)) parts.push(e.logs.join("\n"));
  if (e?.error?.error?.logs) parts.push(e.error.error.logs.join("\n"));
  if (e?.error?.logs) parts.push(e.error.logs.join("\n"));
  if (e?.cause?.message) parts.push(String(e.cause.message));
  if (parts.length === 0) parts.push(String(error));
  return parts.join("\n");
}

export function describeError(error: unknown): string {
  const e: any = error;
  const code = errorCode(error);
  if (code && MESSAGES[code]) return MESSAGES[code]!;
  const text = errText(error);
  const msgMatch = text.match(/Error Message:\s*([^\n]+)/);
  if (msgMatch?.[1]) return msgMatch[1].trim();
  if (/user rejected|User rejected|rejected the request/i.test(text)) {
    return "Transaction was cancelled in the wallet.";
  }
  if (/insufficient lamports|Insufficient funds/i.test(text)) {
    return "Not enough devnet SOL — top up from the faucet.";
  }
  if (/failed to get recent blockhash|Blockhash not found|block height exceeded/i.test(text)) {
    return "The network was busy — please try again.";
  }
  const first = text.split("\n").find((l) => l.trim().length > 0) ?? text;
  return first.length > 160 ? `${first.slice(0, 157)}…` : first;
}

export function isBenignRace(error: unknown): boolean {
  const code = errorCode(error);
  if (code && BENIGN_CODES.has(code)) return true;
  const text = errText(error);
  return /already in use|already processed|block height exceeded|AccountNotInitialized|InvalidStatus|VrfPending|ConstraintSeeds/i.test(
    text,
  );
}

export function isSettledError(error: unknown): boolean {
  return errorCode(error) === "VaultAlreadySettled" || /VaultAlreadySettled|already settled/i.test(errText(error));
}
