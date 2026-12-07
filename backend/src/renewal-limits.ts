import { SESSION_EXPIRATION_MS } from "@tinyboilerplate/core";

const DAY_SECONDS = 24 * 60 * 60;

/**
 * The longest renewal lease `/api/auth/verify-renewal` accepts, counted from the moment the owner signed it to its end. TC-4601:
 * derived from SESSION_EXPIRATION_MS (90 days), the longest grant TinyChat asks, so the two move in lockstep. Every lease a flow
 * sends here is at most that: the web/desktop sign-in asks 90 days (`SIGN_IN_RENEWAL_ASK` in `frontend/src/lib/renewalReceipt.ts`,
 * over 30-day windows) and native iOS/Android asks 90 days (`frontend/src/lib/openkeyNative.ts`). A day is allowed for clock
 * difference. The account erase's tombstone retention is derived from this number: a lease signed before an erase ends no later
 * than this after it, so the tombstone that refuses its renewals must live at least as long.
 */
export const RENEWAL_LEASE_MAX_SECONDS = SESSION_EXPIRATION_MS / 1000 + DAY_SECONDS;

/** Whether a lease signed at `issuedAtMs` and ending at `expiresAtSeconds` is within `RENEWAL_LEASE_MAX_SECONDS`. */
export function renewalLeaseWithinMax(issuedAtMs: number, expiresAtSeconds: number): boolean {
  return Number.isFinite(issuedAtMs) && expiresAtSeconds - issuedAtMs / 1000 <= RENEWAL_LEASE_MAX_SECONDS;
}
