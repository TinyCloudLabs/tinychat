import { expect, test } from "bun:test";
import { RENEWAL_READ_DEADLINE_MS, RENEWAL_REISSUE_DEADLINE_MS, restorePersistedSession } from "./sessionRestore";

// S3 / TC-2766 item 1.6: a renewal restore on a hanging network ends `unavailable` after its deadline, keeps the
// stored session (no sign-out, no clear), and cancels the hung request through its signal.

function store(lapsed: boolean) {
  let cleared = false;
  return {
    hasSession: () => !lapsed,
    isExpired: () => lapsed,
    getAddress: () => (lapsed ? null : "0xowner"),
    getToken: () => (lapsed ? null : "token"),
    clear: () => { cleared = true; },
    wasCleared: () => cleared,
  };
}

function hang(signals: AbortSignal[]) {
  return (_tcw: unknown, signal: AbortSignal) => {
    signals.push(signal);
    return new Promise<void>(() => {}); // ignores its signal: the race still settles
  };
}

function deps(calls: string[], renewal: { read: (tcw: unknown, signal: AbortSignal) => Promise<void>; bearer?: (tcw: unknown, signal: AbortSignal) => Promise<void> }) {
  return {
    loadManifest: async () => ({}),
    restore: async () => ({ status: "restored" as const, tcw: {} }),
    isOffline: () => false,
    deadlines: { readMs: 20, reissueMs: 20 },
    renewalVerification: {
      read: renewal.read,
      signOut: async () => { calls.push("signOut"); },
      cleanup: () => { calls.push("cleanup"); },
      ...(renewal.bearer ? { reissue: { address: "0xowner", bearer: renewal.bearer } } : {}),
    },
  };
}

test("the deadlines are generous enough for a slow link", () => {
  expect(RENEWAL_READ_DEADLINE_MS).toBeGreaterThanOrEqual(10_000);
  expect(RENEWAL_REISSUE_DEADLINE_MS).toBeGreaterThanOrEqual(10_000);
});

test("a renewal live read (kv.list) that never answers ends unavailable, keeps the session and aborts the read", async () => {
  const calls: string[] = [];
  const signals: AbortSignal[] = [];
  const bearer = store(false);
  const outcome = await restorePersistedSession(bearer, deps(calls, { read: hang(signals) }));
  expect(outcome.kind).toBe("unavailable");
  expect(calls).toEqual(["cleanup"]);
  expect(bearer.wasCleared()).toBe(false);
  expect(signals[0]?.aborted).toBe(true);
  expect((signals[0]?.reason as Error).name).toBe("TimeoutError");
});

test("a reissue (nonce + verify-renewal) that never answers ends unavailable without signing out", async () => {
  const calls: string[] = [];
  const signals: AbortSignal[] = [];
  const bearer = store(true);
  const outcome = await restorePersistedSession(bearer, deps(calls, { read: async () => {}, bearer: hang(signals) }));
  expect(outcome.kind).toBe("unavailable");
  expect(calls).toEqual(["cleanup"]);
  expect(bearer.wasCleared()).toBe(false);
  expect(signals[0]?.aborted).toBe(true);
});

test("a 401 inside the deadline still signs out: deadlines do not mask a verdict", async () => {
  const calls: string[] = [];
  const bearer = store(false);
  const outcome = await restorePersistedSession(bearer, deps(calls, {
    read: async () => { throw Object.assign(new Error("refused"), { status: 401 }); },
  }));
  expect(outcome.kind).toBe("signedOut");
  expect(calls).toEqual(["signOut"]);
  expect(bearer.wasCleared()).toBe(true);
});

test("a read that answers in time restores with the signal unaborted", async () => {
  const signals: AbortSignal[] = [];
  const outcome = await restorePersistedSession(store(false), deps([], {
    read: async (_tcw, signal) => { signals.push(signal); },
  }));
  expect(outcome.kind).toBe("restored");
  expect(signals[0]?.aborted).toBe(false);
});
