import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { clearPersistedSession, loadRenewalReceipt, saveRenewalReceipt, verifyRenewedSession } from "@tinyboilerplate/client";
import { installLocalStorage } from "@/test/localStorage";
import { restorePersistedSession } from "./sessionRestore";

// TC-4416: `/api/auth/verify-renewal` answers 401 `account_erased` for a grant signed at or prior to an erase and 401
// `lease_too_long` for a lease over the limit. Either leaves the user on the sign-in prompt, with nothing saved that
// could ask again.

const address = "0xowner";
const realFetch = globalThis.fetch;
const backendBody = { address, nonce: "n", leaseAuthorization: "lease" } as unknown as Parameters<typeof verifyRenewedSession>[1];

function lapsedBearer() {
  let cleared = false;
  return {
    hasSession: () => false,
    isExpired: () => true,
    getAddress: () => null,
    getToken: () => null,
    clear: () => { cleared = true; },
    wasCleared: () => cleared,
  };
}

/** The same shape the app builds: the receipt on disk decides whether a lapsed bearer can be reissued. */
function appDeps(calls: string[]) {
  const receipt = loadRenewalReceipt(address);
  return {
    loadManifest: async () => ({}),
    restore: async () => ({ status: "restored" as const, tcw: {} }),
    isOffline: () => false,
    renewalVerification: {
      read: async () => {},
      signOut: async () => { calls.push("signOut"); clearPersistedSession(address); },
      cleanup: () => { calls.push("cleanup"); },
      ...(receipt ? {
        reissue: {
          address,
          bearer: async () => {
            calls.push("verify-renewal");
            await verifyRenewedSession("https://api.example.test", backendBody);
          },
        },
      } : {}),
    },
  };
}

describe("a renewal the backend refuses because of the account erase", () => {
  let restoreStorage: () => void;

  beforeEach(() => {
    const values = new Map<string, string>();
    restoreStorage = installLocalStorage({
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
      removeItem: (key: string) => void values.delete(key),
      clear: () => values.clear(),
      key: () => null,
      get length() { return values.size; },
    } as Storage);
    saveRenewalReceipt(address, { receipt: "saved" });
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    try {
      clearPersistedSession(address);
    } finally {
      restoreStorage();
    }
  });

  for (const code of ["account_erased", "lease_too_long"]) {
    test(`${code}: the user is signed out to the sign-in prompt and the saved receipt is gone, so the next start does not ask again`, async () => {
      let requests = 0;
      globalThis.fetch = (async () => {
        requests += 1;
        return Response.json({ error: code }, { status: 401 });
      }) as unknown as typeof fetch;
      const calls: string[] = [];
      const store = lapsedBearer();

      expect((await restorePersistedSession(store, appDeps(calls))).kind).toBe("signedOut");
      expect(calls).toEqual(["verify-renewal", "signOut"]);
      expect(store.wasCleared()).toBe(true);
      expect(loadRenewalReceipt(address)).toBeNull();

      // The next start: no receipt, so no reissue is built and nothing is sent to the backend.
      const next: string[] = [];
      expect((await restorePersistedSession(lapsedBearer(), appDeps(next))).kind).toBe("signedOut");
      expect(next).toEqual([]);
      expect(requests).toBe(1);
    });
  }
});
