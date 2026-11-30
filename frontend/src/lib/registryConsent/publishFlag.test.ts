// The finish-setup publish kill switch (publishFlag.ts) is off by default: no card, no notice, no SDK publish.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ensureRegistryRecord } from "./adapter";
import { finishSetupBannerVisible } from "./bannerGate";
import { FINISH_SETUP_CARD_STATE, publishRegistryRecord, runFinishSetupIntent, type RegistryPublishEnv } from "./intent";
import { finishSetupRegistryPublishEnabled } from "./publishFlag";
import { createSetupPendingStore } from "./setupPending";
import { fakeSdk, memoryDismissedStore } from "./testClient.fixture";

let saved: string | undefined;
beforeEach(() => {
  saved = import.meta.env.VITE_FINISH_SETUP_REGISTRY_PUBLISH;
  import.meta.env.VITE_FINISH_SETUP_REGISTRY_PUBLISH = undefined;
});
afterEach(() => { import.meta.env.VITE_FINISH_SETUP_REGISTRY_PUBLISH = saved; });

const neverOpens = async () => { throw new Error("the setup link must not open"); };

function cardLink(url: string): RegistryPublishEnv & { urls: string[] } {
  const u = new URL(url);
  const urls: string[] = [];
  return {
    location: { origin: u.origin, pathname: u.pathname, search: u.search, hash: u.hash },
    history: { state: { key: "s", usr: FINISH_SETUP_CARD_STATE }, replaceState: (_state, _title, next) => { urls.push(String(next)); } },
    urls,
  };
}

describe("the finish-setup publish kill switch", () => {
  test("is off unless VITE_FINISH_SETUP_REGISTRY_PUBLISH is exactly \"true\"", () => {
    expect(finishSetupRegistryPublishEnabled()).toBe(false);
    for (const value of ["false", "1", "TRUE", ""]) {
      import.meta.env.VITE_FINISH_SETUP_REGISTRY_PUBLISH = value;
      expect(finishSetupRegistryPublishEnabled()).toBe(false);
    }
    import.meta.env.VITE_FINISH_SETUP_REGISTRY_PUBLISH = "true";
    expect(finishSetupRegistryPublishEnabled()).toBe(true);
  });

  test("off: the Home card never shows, even for an unregistered account", async () => {
    const sdk = fakeSdk("published");
    expect(await finishSetupBannerVisible(sdk.client, async () => true, () => true, memoryDismissedStore())).toBe(false);
  });

  test("off: a finish-setup link from the card is removed from the address and nothing publishes", async () => {
    const sdk = fakeSdk("published");
    const dismissed = memoryDismissedStore();
    const env = cardLink("https://tinycloud.one/chat/feed?a=1&finish-setup=registry#x");
    expect(await runFinishSetupIntent(sdk.client, env, neverOpens, dismissed)).toBe("disabled");
    expect(env.urls).toEqual(["/chat/feed?a=1#x"]);
    expect(sdk.calls).toEqual([]);
    expect(dismissed.read(sdk.client.did)).toBe(false);
  });

  test("off: a direct publish (the notice's Publish) never calls the SDK and writes nothing", async () => {
    const sdk = fakeSdk("published");
    const dismissed = memoryDismissedStore();
    expect(await publishRegistryRecord(sdk.client, "https://tinycloud.one", neverOpens, dismissed)).toBe("unavailable");
    expect(await ensureRegistryRecord(sdk.client)).toBe("unavailable");
    expect(sdk.calls).toEqual([]);
    expect(dismissed.read(sdk.client.did)).toBe(false);
  });

  test("off: the SDK's account.setup.pending opens no notice", () => {
    const store = createSetupPendingStore(memoryDismissedStore(), () => true);
    store.request(fakeSdk().client);
    expect(store.current()).toBeNull();
  });
});
