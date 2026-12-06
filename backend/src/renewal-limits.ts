const DAY_SECONDS = 24 * 60 * 60;

/**
 * The longest renewal lease `/api/auth/verify-renewal` accepts, counted from the moment the owner signed it to its end. The sign-in
 * asks OpenKey for 90 days (`SIGN_IN_RENEWAL_ASK.leaseLifetimeSeconds` in `frontend/src/lib/renewalReceipt.ts`); a day is allowed for
 * clock difference. The account erase's tombstone retention is derived from this number: a lease signed before an erase ends no
 * later than this after it, so the tombstone that refuses its renewals must live at least as long.
 */
export const RENEWAL_LEASE_MAX_SECONDS = 91 * DAY_SECONDS;

/** Whether a lease signed at `issuedAtMs` and ending at `expiresAtSeconds` is within `RENEWAL_LEASE_MAX_SECONDS`. */
export function renewalLeaseWithinMax(issuedAtMs: number, expiresAtSeconds: number): boolean {
  return Number.isFinite(issuedAtMs) && expiresAtSeconds - issuedAtMs / 1000 <= RENEWAL_LEASE_MAX_SECONDS;
}
