import { describe, expect, test } from "bun:test";
import { SESSION_EXPIRATION_MS } from "@tinyboilerplate/core";
import { RENEWAL_LEASE_MAX_SECONDS, renewalLeaseWithinMax } from "../renewal-limits.js";
import { SESSION_LIFETIME_MS, TOMBSTONE_RETENTION_MS } from "../services/erase-store.js";

const DAY = 24 * 60 * 60;
const signedAt = Date.parse("2026-11-12T12:00:00Z");

describe("the renewal lease limit and the erase's tombstone", () => {
  test("a lease of the 90 days the web and native sign-ins ask for is within the limit, one past it by more than the clock allowance is not", () => {
    // TC-4601: the limit moves with the longest grant TinyChat asks, plus a day for clocks.
    expect(RENEWAL_LEASE_MAX_SECONDS).toBe(SESSION_EXPIRATION_MS / 1000 + DAY);
    expect(renewalLeaseWithinMax(signedAt, signedAt / 1000 + 90 * DAY)).toBe(true);
    expect(renewalLeaseWithinMax(signedAt, signedAt / 1000 + RENEWAL_LEASE_MAX_SECONDS)).toBe(true);
    expect(renewalLeaseWithinMax(signedAt, signedAt / 1000 + RENEWAL_LEASE_MAX_SECONDS + 1)).toBe(false);
    expect(renewalLeaseWithinMax(signedAt, signedAt / 1000 + 200 * DAY)).toBe(false);
  });

  test("a lease with no readable issue time is not within the limit", () => {
    expect(renewalLeaseWithinMax(Number.NaN, signedAt / 1000 + DAY)).toBe(false);
  });

  test("the tombstone outlives both a bearer and the longest lease by a day", () => {
    // TC-4601: a /verify bearer lasts up to SESSION_EXPIRATION_MS (90 days); the erase must refuse it for all of that.
    expect(SESSION_LIFETIME_MS).toBe(SESSION_EXPIRATION_MS);
    expect(TOMBSTONE_RETENTION_MS).toBeGreaterThanOrEqual(SESSION_LIFETIME_MS + DAY * 1000);
    expect(TOMBSTONE_RETENTION_MS).toBe((RENEWAL_LEASE_MAX_SECONDS + DAY) * 1000);
    expect(TOMBSTONE_RETENTION_MS / (DAY * 1000)).toBe(92);
  });
});
