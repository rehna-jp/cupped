export type RulesErrorCode =
  | "INVALID_CONFIG"
  | "UNSUPPORTED_WILDS"
  | "MATCH_FINISHED"
  | "MATCH_NOT_FINISHED"
  | "ROUND_NOT_STARTED"
  | "ROUND_ALREADY_STARTED"
  | "INVALID_SEAT"
  | "SEAT_INACTIVE"
  | "NOT_YOUR_TURN"
  | "TURN_EXPIRED"
  | "BID_OUT_OF_BOUNDS"
  | "BID_NOT_HIGHER"
  | "CHALLENGE_NOT_ALLOWED"
  | "CANNOT_CHALLENGE_OWN_BID"
  | "INVALID_REVEAL"
  | "TIMEOUT_NOT_DUE"
  | "NOT_IN_ROUND"
  | "INVALID_PAYOUT";

export type RulesError = {
  code: RulesErrorCode;
  message: string;
};

export type Result<T> = { ok: true; value: T } | { ok: false; error: RulesError };

export class RulesException extends Error {
  readonly code: RulesErrorCode;
  constructor(code: RulesErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "RulesException";
    this.code = code;
  }
}

export function ok<T>(value: T): Result<T> {
  return { ok: true, value };
}

export function err<T>(code: RulesErrorCode, message: string): Result<T> {
  return { ok: false, error: { code, message } };
}
