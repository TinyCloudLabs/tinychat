import { beforeEach, describe, expect, test } from "bun:test";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";

import { connectorGrant } from "./connectorGrant.fixture";
import {
  deleteConnectorKey,
  getConnectorKey,
  isSecretsUnlocked,
  notifySecretsUnlockedForTests,
  onSecretsUnlocked,
  resetSecretsUnlockedListenersForTests,
  saveConnectorKey,
  unlockSecrets,
} from "./connectorSecrets";
import { CONNECTORS } from "./registry";
import type { ConnectorDescriptor } from "./types";

const FIREFLIES: ConnectorDescriptor = CONNECTORS.find(
  (c) => c.id === "fireflies",
)!;

type Result<T, E> = { ok: true; data: T } | { ok: false; error: E };
type SecretErr = { code: string; message: string };

interface StoredKey {
  name: string;
  scope: string;
  value: string;
}

interface FakeCalls {
  putCount: number;
  getCount: number;
  deleteCount: number;
  ensureOwnedSpaceHostedCalls: string[];
}

interface Fake {
  tcw: TinyCloudWeb;
  entries: Map<string, StoredKey>;
  calls: FakeCalls;
  /** When set, next put returns this error once, then falls back to normal behavior. */
  putErrorOnce: SecretErr | null;
  /** When set, put returns this on EVERY call. */
  putErrorSticky: SecretErr | null;
  omitEnsureOwnedSpaceHosted?: boolean;
}

function keyFor(name: string, scope: string): string {
  return `${scope}:${name}`;
}

function makeFake(
  opts: {
    omitEnsureOwnedSpaceHosted?: boolean;
  } = {},
): Fake {
  const entries = new Map<string, StoredKey>();
  const calls: FakeCalls = {
    putCount: 0,
    getCount: 0,
    deleteCount: 0,
    ensureOwnedSpaceHostedCalls: [],
  };
  const state = {
    putErrorOnce: null as SecretErr | null,
    putErrorSticky: null as SecretErr | null,
    omitEnsureOwnedSpaceHosted: opts.omitEnsureOwnedSpaceHosted === true,
  };

  const secrets = {
    async put(
      name: string,
      value: string,
      options?: { scope?: string },
    ): Promise<Result<void, SecretErr>> {
      calls.putCount++;
      if (state.putErrorSticky) {
        return { ok: false, error: state.putErrorSticky };
      }
      if (state.putErrorOnce) {
        const e = state.putErrorOnce;
        state.putErrorOnce = null;
        return { ok: false, error: e };
      }
      const scope = options?.scope ?? "";
      entries.set(keyFor(name, scope), { name, scope, value });
      return { ok: true, data: undefined as unknown as void };
    },
    async get(
      name: string,
      options?: { scope?: string },
    ): Promise<Result<string, SecretErr>> {
      calls.getCount++;
      const scope = options?.scope ?? "";
      const row = entries.get(keyFor(name, scope));
      if (!row) {
        return {
          ok: false,
          error: { code: "KEY_NOT_FOUND", message: `no key ${name}` },
        };
      }
      return { ok: true, data: row.value };
    },
    async delete(
      name: string,
      options?: { scope?: string },
    ): Promise<Result<void, SecretErr>> {
      calls.deleteCount++;
      const scope = options?.scope ?? "";
      const k = keyFor(name, scope);
      if (!entries.has(k)) {
        return {
          ok: false,
          error: { code: "KEY_NOT_FOUND", message: `no key ${name}` },
        };
      }
      entries.delete(k);
      return { ok: true, data: undefined as unknown as void };
    },
  };

  const raw: Record<string, unknown> = { secrets };
  if (!state.omitEnsureOwnedSpaceHosted) {
    raw.ensureOwnedSpaceHosted = async (name: string) => {
      calls.ensureOwnedSpaceHostedCalls.push(name);
      return `space://${name}`;
    };
  }

  const fake: Fake = {
    tcw: raw as unknown as TinyCloudWeb,
    entries,
    calls,
    get putErrorOnce() {
      return state.putErrorOnce;
    },
    set putErrorOnce(v: SecretErr | null) {
      state.putErrorOnce = v;
    },
    get putErrorSticky() {
      return state.putErrorSticky;
    },
    set putErrorSticky(v: SecretErr | null) {
      state.putErrorSticky = v;
    },
    omitEnsureOwnedSpaceHosted: state.omitEnsureOwnedSpaceHosted,
  };
  return fake;
}

/** A session lacking the connector keys' grant, and the unlock options that ask for it. */
function lacking() {
  const grant = connectorGrant(false);
  return { tcw: Object.assign(makeFake().tcw, grant.fields), grant };
}

describe("connectorSecrets happy path", () => {
  test("save → get → delete round-trips for the fireflies descriptor", async () => {
    const f = makeFake();
    expect(isSecretsUnlocked(f.tcw)).toBe(true);

    const saved = await saveConnectorKey(f.tcw, FIREFLIES, "sk-fire-1");
    expect(saved).toEqual({ ok: true, data: undefined as unknown as void });
    expect(f.calls.putCount).toBe(1);
    // No retry-recovery path was needed → ensureOwnedSpaceHosted must NOT be called.
    expect(f.calls.ensureOwnedSpaceHostedCalls).toEqual([]);
    // Source keys are global so Listen and TinyChat share one canonical value.
    const stored = f.entries.get(keyFor(FIREFLIES.secretName, ""));
    expect(stored?.value).toBe("sk-fire-1");

    const got = await getConnectorKey(f.tcw, FIREFLIES);
    expect(got).toEqual({ ok: true, data: "sk-fire-1" });

    const del = await deleteConnectorKey(f.tcw, FIREFLIES);
    expect(del.ok).toBe(true);
    expect(f.entries.size).toBe(0);
  });
});

describe("connectorSecrets without the connector keys' grant", () => {
  test("reads locked until a user's unlock asks for the grant once; then it reads open", async () => {
    const f = makeFake();
    const grant = connectorGrant(false);
    const tcw = Object.assign(f.tcw, grant.fields);
    expect(isSecretsUnlocked(tcw)).toBe(false);

    const unlocked = await unlockSecrets(tcw, "connectors", grant.approve);
    expect(unlocked.ok).toBe(true);
    expect(grant.approve.asks).toBe(1);
    expect(isSecretsUnlocked(tcw)).toBe(true);
    const put = await saveConnectorKey(tcw, FIREFLIES, "k");
    expect(put.ok).toBe(true);
  });
});

describe("connectorSecrets first-put 404 defense", () => {
  test("SPACE_NOT_FOUND → ensureOwnedSpaceHosted('secrets') → retry once → success", async () => {
    const f = makeFake();
    f.putErrorOnce = {
      code: "SPACE_NOT_FOUND",
      message: "Space not found: xxx",
    };

    const res = await saveConnectorKey(f.tcw, FIREFLIES, "sk-fire-2");
    expect(res.ok).toBe(true);
    expect(f.calls.putCount).toBe(2);
    expect(f.calls.ensureOwnedSpaceHostedCalls).toEqual(["secrets"]);
    expect(f.entries.get(keyFor(FIREFLIES.secretName, ""))?.value).toBe(
      "sk-fire-2",
    );
  });

  test("retry runs at most once; if the second put also fails the error is surfaced", async () => {
    const f = makeFake();
    f.putErrorSticky = { code: "NOT_FOUND", message: "not found" };

    const res = await saveConnectorKey(f.tcw, FIREFLIES, "k");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe("NOT_FOUND");
    // First put + one retry = 2. No third attempt.
    expect(f.calls.putCount).toBe(2);
    expect(f.calls.ensureOwnedSpaceHostedCalls).toEqual(["secrets"]);
  });

  test("non-not-found error does NOT trigger the retry (no silent fallback)", async () => {
    const f = makeFake();
    f.putErrorOnce = { code: "PERMISSION_DENIED", message: "denied" };

    const res = await saveConnectorKey(f.tcw, FIREFLIES, "k");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe("PERMISSION_DENIED");
    expect(f.calls.putCount).toBe(1);
    expect(f.calls.ensureOwnedSpaceHostedCalls).toEqual([]);
  });

  test("ensureOwnedSpaceHosted missing on the SDK: the original not-found error is surfaced (no retry, no throw)", async () => {
    const f = makeFake({ omitEnsureOwnedSpaceHosted: true });
    f.putErrorSticky = { code: "SPACE_NOT_FOUND", message: "Space not found" };

    const res = await saveConnectorKey(f.tcw, FIREFLIES, "k");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe("SPACE_NOT_FOUND");
    // No retry because the SDK doesn't expose the hook.
    expect(f.calls.putCount).toBe(1);
  });
});

describe("connectorSecrets delete", () => {
  test("delete of a missing key surfaces the SDK's KEY_NOT_FOUND — never invents a success", async () => {
    const f = makeFake();
    const res = await deleteConnectorKey(f.tcw, FIREFLIES);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe("KEY_NOT_FOUND");
  });
});

// ── I2: the unlock event registry ────────────────────────────────────
//
// `unlockSecrets` is the ONE choke point every production unlock site shares
// (the section's deps, the card's "Sync now", the dialog's "Save & sync" and
// its teardown deps), so anything that wants to react to a user-initiated
// unlock subscribes HERE instead of to four call sites.
//
// The registry is deliberately zero-dependency and lives in `lib/`: the import
// direction is chat → lib, never lib → chat. And it is strictly an OUTPUT — a
// listener learns that the vault opened; nothing a listener does can make this
// module open it.

describe("I2 unlock events", () => {
  beforeEach(() => {
    resetSecretsUnlockedListenersForTests();
  });

  test("a successful unlock notifies every listener, in registration order", async () => {
    const { tcw, grant } = lacking();
    const seen: string[] = [];
    onSecretsUnlocked(() => seen.push("a"));
    onSecretsUnlocked(() => seen.push("b"));

    const res = await unlockSecrets<SecretErr>(tcw, "connectors", grant.approve);

    expect(res.ok).toBe(true);
    expect(seen).toEqual(["a", "b"]);
    // The notify rides the ONE ask the caller made; it never asks again itself.
    expect(grant.approve.asks).toBe(1);
    expect(isSecretsUnlocked(tcw)).toBe(true);
  });

  test("a declined or failed unlock notifies nobody", async () => {
    const seen: string[] = [];
    onSecretsUnlocked(() => seen.push("notified"));

    const declined = await unlockSecrets<SecretErr>(lacking().tcw, "connectors", { stepUp: async () => false });
    expect(declined.ok).toBe(false);
    const failed = await unlockSecrets<SecretErr>(lacking().tcw, "connectors", {
      stepUp: async () => {
        throw new Error("approval window closed");
      },
    });
    expect(failed.ok).toBe(false);

    expect(seen).toEqual([]);
  });

  test("a throwing listener neither corrupts the unlock result nor starves the others", async () => {
    const { tcw, grant } = lacking();
    const seen: string[] = [];
    onSecretsUnlocked(() => {
      seen.push("a");
      throw new Error("a subscriber blew up");
    });
    onSecretsUnlocked(() => seen.push("b"));

    // The caller is awaiting an unlock, not a subscriber: a broken listener
    // must not reject this promise nor turn a real unlock into a failure.
    const res = await unlockSecrets<SecretErr>(tcw, "connectors", grant.approve);

    expect(res.ok).toBe(true);
    expect(seen).toEqual(["a", "b"]);
    expect(isSecretsUnlocked(tcw)).toBe(true);
  });

  test("the disposer unregisters, and re-registering the same callback is not a double notify", async () => {
    const { tcw, grant } = lacking();
    let count = 0;
    const listener = () => {
      count++;
    };
    const off = onSecretsUnlocked(listener);
    onSecretsUnlocked(listener);

    await unlockSecrets<SecretErr>(tcw, "connectors", grant.approve);
    expect(count).toBe(1);

    off();
    grant.held = false;
    await unlockSecrets<SecretErr>(tcw, "connectors", grant.approve);
    expect(count).toBe(1);
  });

  test("with no listeners at all an unlock is exactly what it was before", async () => {
    const { tcw, grant } = lacking();
    const res = await unlockSecrets<SecretErr>(tcw, "connectors", grant.approve);
    expect(res.ok).toBe(true);
    expect(grant.approve.asks).toBe(1);
  });
});

describe("I2 unlock events — notify re-entrancy guard", () => {
  beforeEach(() => {
    resetSecretsUnlockedListenersForTests();
  });

  test("a listener that re-triggers the notify loop does not loop; others still run exactly once", () => {
    const calls: string[] = [];
    let retriggered = false;
    onSecretsUnlocked(() => {
      calls.push("a");
      if (!retriggered) {
        retriggered = true;
        // Nested and synchronous, while the outer notification is mid-loop.
        // Unbounded, this is the self-feed the audit called out; bounded to
        // once, a missing guard shows up as duplication instead of a hang.
        notifySecretsUnlockedForTests();
      }
    });
    onSecretsUnlocked(() => {
      calls.push("b");
    });

    notifySecretsUnlockedForTests();

    // The nested notification was suppressed entirely: one pass, in order.
    // (Defense in depth — our production subscriber re-arms a drain and never
    // unlocks, so suppression loses nothing.)
    expect(calls).toEqual(["a", "b"]);
  });

  test("the guard resets after every pass — even a throwing one — so later unlocks still notify", async () => {
    const calls: string[] = [];
    let retriggered = false;
    onSecretsUnlocked(() => {
      calls.push("a");
      if (!retriggered) {
        retriggered = true;
        notifySecretsUnlockedForTests();
      }
      throw new Error("a subscriber blew up mid-pass");
    });
    onSecretsUnlocked(() => {
      calls.push("b");
    });

    // A suppression pass whose first listener also throws…
    notifySecretsUnlockedForTests();
    expect(calls).toEqual(["a", "b"]);

    // …leaves the guard DOWN: the next real unlock notifies normally.
    const { tcw, grant } = lacking();
    const res = await unlockSecrets<SecretErr>(tcw, "connectors", grant.approve);
    expect(res.ok).toBe(true);
    expect(calls).toEqual(["a", "b", "a", "b"]);
  });
});
