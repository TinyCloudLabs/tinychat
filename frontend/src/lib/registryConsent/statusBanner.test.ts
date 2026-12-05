import { afterEach, describe, expect, test } from "bun:test";
import type { OwnerRegistryRecordState } from "./adapter";
import { resolveRegistryStatusBanner } from "./statusBanner";
import { fakeRegistrySdk, fakeSdk, memoryDismissedStore, OWNER_DID } from "./testClient.fixture";

const savedFlag = import.meta.env.VITE_FINISH_SETUP_REGISTRY_PUBLISH;
afterEach(() => {
  import.meta.env.VITE_FINISH_SETUP_REGISTRY_PUBLISH = savedFlag;
});

const canOpen = () => true;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("resolveRegistryStatusBanner", () => {
  const cases: readonly { state: OwnerRegistryRecordState; flagOn: boolean; expected: "repair" | "finish-setup" | "none" }[] = [
    { state: "incomplete", flagOn: true, expected: "repair" },
    { state: "incomplete", flagOn: false, expected: "repair" },
    { state: "absent", flagOn: true, expected: "finish-setup" },
    { state: "absent", flagOn: false, expected: "none" },
    { state: "complete", flagOn: true, expected: "none" },
    { state: "complete", flagOn: false, expected: "none" },
    { state: "unavailable", flagOn: true, expected: "none" },
    { state: "unavailable", flagOn: false, expected: "none" },
  ];

  for (const { state, flagOn, expected } of cases) {
    test(`returns "${expected}" for state="${state}" with publish flag ${flagOn ? "ON" : "OFF"}`, async () => {
      import.meta.env.VITE_FINISH_SETUP_REGISTRY_PUBLISH = flagOn ? "true" : "false";
      let unregisteredCalls = 0;
      const sdk = fakeRegistrySdk(state);
      const result = await resolveRegistryStatusBanner(sdk.client, {
        canOpenSetupLink: canOpen,
        dismissed: memoryDismissedStore(),
        unregistered: async () => { unregisteredCalls += 1; return true; },
      });
      expect(result).toBe(expected);
      expect(sdk.log).toEqual(["inspect(0)"]);
      expect(unregisteredCalls).toBe(0);
    });
  }

  test("incomplete takes priority over dismissed finish-setup state", async () => {
    import.meta.env.VITE_FINISH_SETUP_REGISTRY_PUBLISH = "true";
    const dismissed = memoryDismissedStore();
    dismissed.write(OWNER_DID);
    const sdk = fakeRegistrySdk("incomplete");
    expect(await resolveRegistryStatusBanner(sdk.client, { canOpenSetupLink: canOpen, dismissed })).toBe("repair");
  });

  test("absent is hidden when finish-setup was dismissed for this account", async () => {
    import.meta.env.VITE_FINISH_SETUP_REGISTRY_PUBLISH = "true";
    const dismissed = memoryDismissedStore();
    dismissed.write(OWNER_DID);
    const sdk = fakeRegistrySdk("absent");
    expect(await resolveRegistryStatusBanner(sdk.client, { canOpenSetupLink: canOpen, dismissed })).toBe("none");
  });

  test("returns none when signed out or when setup links cannot open without calling the SDK", async () => {
    import.meta.env.VITE_FINISH_SETUP_REGISTRY_PUBLISH = "true";
    const sdk = fakeRegistrySdk("incomplete");
    expect(await resolveRegistryStatusBanner(null, { canOpenSetupLink: canOpen, dismissed: memoryDismissedStore() })).toBe("none");
    expect(await resolveRegistryStatusBanner(sdk.client, { canOpenSetupLink: () => false, dismissed: memoryDismissedStore() })).toBe("none");
    expect(sdk.log).toEqual([]);
  });

  test("returns none when inspection throws", async () => {
    import.meta.env.VITE_FINISH_SETUP_REGISTRY_PUBLISH = "true";
    const sdk = fakeRegistrySdk("incomplete");
    expect(await resolveRegistryStatusBanner(sdk.client, {
      canOpenSetupLink: canOpen,
      dismissed: memoryDismissedStore(),
      inspect: async () => { throw new Error("network error"); },
    })).toBe("none");
  });

  test("falls back to unregistered lookup for a client without inspectOwnerRegistryRecord", async () => {
    import.meta.env.VITE_FINISH_SETUP_REGISTRY_PUBLISH = "true";
    const sdk = fakeSdk();
    expect(await resolveRegistryStatusBanner(sdk.client, {
      canOpenSetupLink: canOpen,
      dismissed: memoryDismissedStore(),
      unregistered: async () => true,
    })).toBe("finish-setup");
    expect(await resolveRegistryStatusBanner(sdk.client, {
      canOpenSetupLink: canOpen,
      dismissed: memoryDismissedStore(),
      unregistered: async () => false,
    })).toBe("none");
    expect(await resolveRegistryStatusBanner(sdk.client, {
      canOpenSetupLink: canOpen,
      dismissed: memoryDismissedStore(),
      unregistered: async () => { throw new Error("offline"); },
    })).toBe("none");
  });

  test("legacy client does not run unregistered lookup when publish flag is OFF or dismissed", async () => {
    import.meta.env.VITE_FINISH_SETUP_REGISTRY_PUBLISH = "false";
    let calls = 0;
    const sdk = fakeSdk();
    expect(await resolveRegistryStatusBanner(sdk.client, {
      canOpenSetupLink: canOpen,
      dismissed: memoryDismissedStore(),
      unregistered: async () => { calls += 1; return true; },
    })).toBe("none");
    expect(calls).toBe(0);

    import.meta.env.VITE_FINISH_SETUP_REGISTRY_PUBLISH = "true";
    const dismissed = memoryDismissedStore();
    dismissed.write(OWNER_DID);
    expect(await resolveRegistryStatusBanner(sdk.client, {
      canOpenSetupLink: canOpen,
      dismissed,
      unregistered: async () => { calls += 1; return true; },
    })).toBe("none");
    expect(calls).toBe(0);
  });

  test("returns none if dismissed while inspection or unregistered lookup is in flight", async () => {
    import.meta.env.VITE_FINISH_SETUP_REGISTRY_PUBLISH = "true";
    const dismissed = memoryDismissedStore();
    const pendingInspect = deferred<OwnerRegistryRecordState>();
    const sdk = fakeRegistrySdk("absent");
    const promise = resolveRegistryStatusBanner(sdk.client, {
      canOpenSetupLink: canOpen,
      dismissed,
      inspect: () => pendingInspect.promise,
    });
    dismissed.write(OWNER_DID);
    pendingInspect.resolve("absent");
    expect(await promise).toBe("none");

    const dismissedLegacy = memoryDismissedStore();
    const pendingUnregistered = deferred<boolean>();
    const legacyPromise = resolveRegistryStatusBanner(fakeSdk().client, {
      canOpenSetupLink: canOpen,
      dismissed: dismissedLegacy,
      unregistered: () => pendingUnregistered.promise,
    });
    dismissedLegacy.write(OWNER_DID);
    pendingUnregistered.resolve(true);
    expect(await legacyPromise).toBe("none");
  });
});
