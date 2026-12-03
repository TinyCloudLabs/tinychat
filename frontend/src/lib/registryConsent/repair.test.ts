// The storage-settings repair (incident 2026-11-30): the adapter over the SDK's repair API, the card's gate and the button's
// path. The repair does not depend on the finish-setup kill switch, which these tests leave at its default (off).
import { afterEach, describe, expect, test } from "bun:test";
import { debugEvents, setDebugLogEnabledForTests } from "../debugLog";
import { inspectRegistryRecord, registryRepairSupported, repairRegistryRecord, type OwnerRegistryRecordState } from "./adapter";
import { finishSetupRegistryPublishEnabled } from "./publishFlag";
import { repairBannerVisible, repairStorageSettings } from "./repair";
import { fakeRepairSdk, fakeSdk, OWNER_DID } from "./testClient.fixture";

afterEach(() => setDebugLogEnabledForTests(false));

const canOpen = () => true;

describe("the repair adapter over the SDK client", () => {
  test("an SDK without the repair methods is not supported, and nothing is asked", async () => {
    const old = fakeSdk().client;
    expect(registryRepairSupported(old)).toBe(false);
    expect(registryRepairSupported({ did: OWNER_DID, inspectOwnerRegistryRecord: async () => "incomplete" })).toBe(false);
    expect(registryRepairSupported(null)).toBe(false);
    expect(registryRepairSupported(fakeRepairSdk().client)).toBe(true);
    expect(await inspectRegistryRecord(old)).toBe("unavailable");
    expect(await repairRegistryRecord(old)).toBe("unavailable");
    expect(await inspectRegistryRecord(null)).toBe("unavailable");
  });

  test("both are called as methods of the client, with no arguments", async () => {
    const sdk = fakeRepairSdk("incomplete", "repaired");
    const self = sdk.client;
    const bound = {
      did: OWNER_DID,
      inspectOwnerRegistryRecord(this: unknown) { return Promise.resolve(this === bound ? "incomplete" as const : "unavailable" as const); },
      repairOwnerRegistryRecord(this: unknown) { return Promise.resolve(this === bound ? "repaired" as const : "unavailable" as const); },
    };
    expect(await inspectRegistryRecord(bound)).toBe("incomplete");
    expect(await repairRegistryRecord(bound)).toBe("repaired");
    expect(await inspectRegistryRecord(self)).toBe("incomplete");
    expect(await repairRegistryRecord(self)).toBe("repaired");
    expect(sdk.log).toEqual(["inspect(0)", "repair(0)"]);
  });

  test("a throw (a refused signature) is logged and reported as unavailable", async () => {
    setDebugLogEnabledForTests(true);
    const before = debugEvents().length;
    const broken = {
      did: OWNER_DID,
      inspectOwnerRegistryRecord: async (): Promise<OwnerRegistryRecordState> => { throw new Error("registry down"); },
      repairOwnerRegistryRecord: async () => { throw new Error("signature refused"); },
    };
    expect(await inspectRegistryRecord(broken)).toBe("unavailable");
    expect(await repairRegistryRecord(broken)).toBe("unavailable");
    const added = debugEvents().slice(before).filter((event) => event.kind === "session" && event.operation === "registry_repair" && event.phase === "error");
    expect(added.length).toBe(2);
  });
});

describe("the repair card gate", () => {
  test("shown only for an incomplete record", async () => {
    expect(await repairBannerVisible(fakeRepairSdk("incomplete").client, undefined, canOpen)).toBe(true);
    for (const state of ["complete", "absent", "unavailable"] as const) {
      expect(await repairBannerVisible(fakeRepairSdk(state).client, undefined, canOpen)).toBe(false);
    }
  });

  test("hidden for an SDK without the repair, and for no client", async () => {
    expect(await repairBannerVisible(fakeSdk().client, undefined, canOpen)).toBe(false);
    expect(await repairBannerVisible(null, undefined, canOpen)).toBe(false);
  });

  test("hidden where the app cannot open TinyCloud One (the desktop app), and the record is not read", async () => {
    const sdk = fakeRepairSdk("incomplete");
    expect(await repairBannerVisible(sdk.client, undefined, () => false)).toBe(false);
    expect(sdk.log).toEqual([]);
  });

  test("works while the finish-setup publish is switched off", async () => {
    const saved = import.meta.env.VITE_FINISH_SETUP_REGISTRY_PUBLISH;
    import.meta.env.VITE_FINISH_SETUP_REGISTRY_PUBLISH = "false";
    try {
      expect(finishSetupRegistryPublishEnabled()).toBe(false);
      expect(await repairBannerVisible(fakeRepairSdk("incomplete").client, undefined, canOpen)).toBe(true);
      expect(await repairStorageSettings(fakeRepairSdk("incomplete", "repaired").client, "https://tinycloud.one", async () => {})).toBe("repaired");
    } finally {
      import.meta.env.VITE_FINISH_SETUP_REGISTRY_PUBLISH = saved;
    }
  });
});

describe("the repair button's path", () => {
  for (const outcome of ["repaired", "already-complete", "absent", "unavailable"] as const) {
    test(`"${outcome}" is passed on and sends nobody anywhere`, async () => {
      const opened: string[] = [];
      expect(await repairStorageSettings(fakeRepairSdk("incomplete", outcome).client, "https://chat.tinycloud.xyz", async (origin) => { opened.push(origin); })).toBe(outcome);
      expect(opened).toEqual([]);
    });
  }

  test(`"needs-one" sends the owner to TinyCloud One`, async () => {
    const opened: string[] = [];
    expect(await repairStorageSettings(fakeRepairSdk("incomplete", "needs-one").client, "https://chat.tinycloud.xyz", async (origin) => { opened.push(origin); })).toBe("needs-one");
    expect(opened).toEqual(["https://chat.tinycloud.xyz"]);
  });
});
