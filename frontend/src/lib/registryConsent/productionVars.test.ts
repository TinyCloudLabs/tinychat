// TC-4594: OpenKey publishes the owner's Location Registry record itself (TC-4593), so production web no longer turns the
// finish-setup publish on. The finish-setup card and notice stay hidden, the repair card still shows for an incomplete
// record, and the host still subscribes to `account.setup.pending` so web-sdk's own setup toast stays away.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { registryPublishConfig } from "./config";
import { finishSetupRegistryPublishEnabled } from "./publishFlag";
import { setupPendingStore } from "./setupPending";
import { resolveRegistryStatusBanner } from "./statusBanner";
import { fakeRegistrySdk, fakeSdk, memoryDismissedStore } from "./testClient.fixture";

const envProduction = readFileSync(new URL("../../../.env.production", import.meta.url), "utf8");
const wrangler = Bun.TOML.parse(readFileSync(new URL("../../../../wrangler.toml", import.meta.url), "utf8")) as {
  vars: Record<string, string>;
  env: { production: { vars: Record<string, string> } };
};

let saved: string | undefined;
beforeEach(() => {
  saved = import.meta.env.VITE_FINISH_SETUP_REGISTRY_PUBLISH;
  import.meta.env.VITE_FINISH_SETUP_REGISTRY_PUBLISH = undefined;
});
afterEach(() => {
  import.meta.env.VITE_FINISH_SETUP_REGISTRY_PUBLISH = saved;
  setupPendingStore.clear();
});

describe("production web leaves the finish-setup publish off (TC-4594)", () => {
  test("wrangler.toml sets VITE_FINISH_SETUP_REGISTRY_PUBLISH in neither production nor preview builds", () => {
    expect(wrangler.env.production.vars).not.toHaveProperty("VITE_FINISH_SETUP_REGISTRY_PUBLISH");
    expect(wrangler.vars).not.toHaveProperty("VITE_FINISH_SETUP_REGISTRY_PUBLISH");
  });

  test("frontend/.env.production does not set VITE_FINISH_SETUP_REGISTRY_PUBLISH", () => {
    expect(envProduction).not.toMatch(/^\s*VITE_FINISH_SETUP_REGISTRY_PUBLISH\s*=/m);
  });

  test("unset: the finish-setup banner is hidden for an absent record and the repair banner still shows for an incomplete one", async () => {
    expect(finishSetupRegistryPublishEnabled()).toBe(false);
    const options = { canOpenSetupLink: () => true, dismissed: memoryDismissedStore() };
    expect(await resolveRegistryStatusBanner(fakeRegistrySdk("absent").client, options)).toBe("none");
    expect(await resolveRegistryStatusBanner(fakeRegistrySdk("incomplete").client, options)).toBe("repair");
  });

  test("unset: the host still handles account.setup.pending, and the signal opens no notice", () => {
    const { onAccountSetupPending } = registryPublishConfig();
    expect(typeof onAccountSetupPending).toBe("function");
    onAccountSetupPending(fakeSdk().client);
    expect(setupPendingStore.current()).toBeNull();
  });
});
