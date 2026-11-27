import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { CalendarAutojoinConnection, GOOGLE_AUTOJOIN_CREDENTIAL_SOURCE, type CalendarAutojoinConnectionOptions } from "../services/calendar-autojoin-connection.js";
import { MemoryCalendarAutojoinStore, TenantCoordinator, type CalendarOccurrence } from "../services/calendar-autojoin-store.js";
import { CredentialStore, InMemoryCredentialRowStore } from "../services/credential-store.js";
import { GOOGLE_AUTOJOIN_SCOPES, GoogleOAuthError, type GoogleOAuthPort, type GoogleTokenPayload } from "../services/google-oauth.js";

const TENANT = "0x7d033300000000000000000000000000000073f2";
const VERIFIER = "a".repeat(43);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");
const STATE = "state-0123456789abcdef";
const MASTER = "Zk9pQ2xUb0FzRHZFcldxTnBZeEhtQjNnU2o1dDBjMD0=";
const source = GOOGLE_AUTOJOIN_CREDENTIAL_SOURCE;

function fixture() {
  const now = 1_800_000_000_000;
  const store = new MemoryCalendarAutojoinStore();
  const rows = new InMemoryCredentialRowStore();
  const credentials = new CredentialStore(rows, { master: () => MASTER, previousMaster: () => null, now: () => now });
  const tokens: GoogleTokenPayload = { access_token: "access-token", refresh_token: "refresh-token", expires_in: 3600, scope: GOOGLE_AUTOJOIN_SCOPES, subject: "google-subject" };
  const events: string[] = [];
  const state = { revokeError: null as Error | null, erasePending: false, exoTeardowns: 0 };
  const oauth: GoogleOAuthPort = {
    authorizeUrl: (input) => `https://accounts.google.com/oauth?state=${input.state}&nonce=${input.nonce}`,
    async exchangeCode() { return { ...tokens }; },
    async refresh() { return { access_token: "rotated-access", expires_in: 3600 }; },
    async revoke(token) {
      events.push(`revoke:${token}`);
      // The custody row is still there when Google is called: nothing was deleted first.
      events.push(`custody-at-revoke:${(await credentials.status(source, TENANT)) !== null}`);
      if (state.revokeError) throw state.revokeError;
    },
  };
  const options: CalendarAutojoinConnectionOptions = {
    store, credentials, oauth, coordinator: new TenantCoordinator(), calendar: { async probePrimary() {} }, now: () => now,
    teardownExoOwner: async () => { state.exoTeardowns++; },
    erasePending: () => state.erasePending,
  };
  const connection = new CalendarAutojoinConnection(options);
  return {
    store, credentials, connection, events, state,
    async enable() {
      await connection.begin(TENANT, { state: STATE, challenge: CHALLENGE, consent: true });
      const exchanged = await connection.exchange(TENANT, { state: STATE, code: "authorization-code", verifier: VERIFIER });
      return connection.enable(TENANT, exchanged.setupId);
    },
  };
}

function occurrence(id: string): CalendarOccurrence {
  return {
    tenant: TENANT, subject: "google-subject", id, eventId: `event-${id}`, start: 1_800_000_000_000, end: 1_800_000_060_000,
    meetingUrl: "https://meet.google.com/aaa-bbbb-ccc", title: "Calendar meeting", phase: "scheduled", idempotencyKey: `key-${id}`,
    stopRequested: false, nextAttemptAt: 0, attemptCount: 0, generation: 1, updatedAt: 0,
  };
}

describe("revokeForErase", () => {
  test("revokes the refresh token while the custody row is still stored, and ends nothing itself", async () => {
    const f = await fixture();
    await f.enable();
    expect(await f.connection.revokeForErase(TENANT)).toBe("ok");
    expect(f.events).toEqual(["revoke:refresh-token", "custody-at-revoke:true"]);
    expect(await f.credentials.status(source, TENANT)).not.toBeNull();
    expect((await f.store.getConnection(TENANT))?.state).toBe("enabled");
  });

  test("a revoke Google refuses keeps the custody row, disables the connection and refuses the access token", async () => {
    const f = await fixture();
    await f.enable();
    await f.store.putOccurrence(occurrence("one"));
    f.state.revokeError = new GoogleOAuthError({ status: 503, error: "temporarily_unavailable", operation: "revoke" });
    expect(await f.connection.revokeForErase(TENANT)).toBe("failed");
    expect(await f.credentials.status(source, TENANT)).not.toBeNull();
    expect((await f.store.getConnection(TENANT))?.state).toBe("disabled");
    f.state.erasePending = true;
    await expect(f.connection.accessToken(TENANT)).rejects.toThrow("autojoin_disabled");
    // The connection is disabled, so no scheduled recording is sent for it.
    expect((await f.store.getConnection(TENANT))?.credentialRef).toBeUndefined();
  });

  test("the retry revokes a second time from the kept custody, and the disconnect then ends it", async () => {
    const f = await fixture();
    await f.enable();
    f.state.revokeError = new GoogleOAuthError({ status: 503, error: "temporarily_unavailable", operation: "revoke" });
    expect(await f.connection.revokeForErase(TENANT)).toBe("failed");
    // The erase's calendar step removes the connection rows in the same pass; the credential stays.
    await f.store.eraseTenant(TENANT);
    f.state.revokeError = null;
    f.events.length = 0;
    expect(await f.connection.revokeForErase(TENANT)).toBe("ok");
    expect(f.events[0]).toBe("revoke:refresh-token");
    await f.connection.disconnect(TENANT, undefined, { exoTeardown: false });
    expect(await f.credentials.status(source, TENANT)).toBeNull();
  });

  test("Google's answer that the token was revoked earlier counts as done", async () => {
    const f = await fixture();
    await f.enable();
    f.state.revokeError = new GoogleOAuthError({ status: 400, error: "invalid_token", operation: "revoke" });
    expect(await f.connection.revokeForErase(TENANT)).toBe("ok");
    expect((await f.store.getConnection(TENANT))?.state).toBe("enabled");
  });

  test("with no stored token there is nothing to revoke", async () => {
    const f = await fixture();
    expect(await f.connection.revokeForErase(TENANT)).toBe("not_applicable");
    expect(f.events).toEqual([]);
  });

  test("a custody row that cannot be read is not confirmed", async () => {
    const f = await fixture();
    await f.enable();
    f.credentials.getCredential = async () => { throw new Error("unreadable"); };
    expect(await f.connection.revokeForErase(TENANT)).toBe("failed");
    expect(f.events).toEqual([]);
  });
});

describe("disconnect for an erase", () => {
  test("skips the Exo owner-space teardown, and a plain disconnect still runs it", async () => {
    const f = await fixture();
    await f.enable();
    await f.connection.disconnect(TENANT, undefined, { exoTeardown: false });
    expect(f.state.exoTeardowns).toBe(0);
    const g = await fixture();
    await g.enable();
    await g.connection.disconnect(TENANT);
    expect(g.state.exoTeardowns).toBe(1);
  });
});

describe("erasePending", () => {
  test("a connection whose erase is unfinished gets no access token", async () => {
    const f = await fixture();
    await f.enable();
    await expect(f.connection.accessToken(TENANT)).resolves.toBeString();
    f.state.erasePending = true;
    await expect(f.connection.accessToken(TENANT)).rejects.toThrow("autojoin_disabled");
  });

  test("the calendar store's erase removes the connection, status, occurrences and sent markers, and leaves other tenants", async () => {
    const f = await fixture();
    await f.enable();
    await f.store.putOccurrence(occurrence("one"));
    await f.store.putMarker({ tenant: TENANT, id: "one", sentAt: 1 } as never);
    await f.store.putOccurrence({ ...occurrence("other"), tenant: "0xb1b1b10000000000000000000000000000001111" });
    await f.store.eraseTenant(TENANT);
    expect(await f.store.getConnection(TENANT)).toBeNull();
    expect(await f.store.listOccurrences(TENANT)).toEqual([]);
    expect(await f.store.getMarker(TENANT, "one")).toBeNull();
    expect(await f.store.listOccurrences("0xb1b1b10000000000000000000000000000001111")).toHaveLength(1);
    // A second erase is a no-op.
    await f.store.eraseTenant(TENANT);
  });
});
