// Two edges of the Home card's tap and the pasted link, through the real router (the harness is
// FinishSetupLinkHost.twoTaps.test.tsx's): a second tap while the SDK is still answering must not start a second publish,
// and a pasted link must not use up the one-time prompt while the publish switch is off.
import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useNavigate } from "react-router-dom";
import { installDom } from "@/test/dom";
import { FINISH_SETUP_CARD_STATE, FINISH_SETUP_INTENT_SEARCH, type RegistryPublishEnv } from "@/lib/registryConsent/intent";
import { createDismissedStore } from "@/lib/registryConsent/dismissed";
import { createNudgedStore } from "@/lib/registryConsent/nudged";
import type { RegistryPublishClient, RegistryPublishOutcome } from "@/lib/registryConsent/adapter";
import { enableRegistryPublishForTests, fakeSdk, memoryStorage, OWNER_DID } from "@/lib/registryConsent/testClient.fixture";
import { RoutedFinishSetupLinkHost } from "./FinishSetupNotice";

let restore: (() => void) | undefined;
let root: Root | undefined;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  restore?.();
  restore = undefined;
});

/** The page's address and history entry; `tapAddress` is what the card's navigation leaves, `pasteAddress` a shared link. */
function browser() {
  const at = new URL("https://tinycloud.one/chat/feed");
  let usr: unknown = null;
  const env: RegistryPublishEnv = {
    location: { origin: at.origin, pathname: at.pathname, get search() { return at.search; }, hash: at.hash },
    history: {
      get state() { return { key: "s", usr }; },
      replaceState: (_state, _title, next) => { at.search = new URL(String(next), at.origin).search; },
    },
  };
  return {
    env,
    tapAddress: () => { at.search = FINISH_SETUP_INTENT_SEARCH; usr = FINISH_SETUP_CARD_STATE; },
    pasteAddress: () => { at.search = FINISH_SETUP_INTENT_SEARCH; },
  };
}

/** The localStorage stand-in memoryStorage() returns. */
type TestStorage = { map: Map<string, string>; getItem(key: string): string | null; setItem(key: string, value: string): void };

/** An SDK whose answer the test releases, so a tap can land while the first is still asking. */
function slowSdk() {
  const calls: unknown[][] = [];
  const releases: ((outcome: RegistryPublishOutcome) => void)[] = [];
  const client = {
    did: OWNER_DID,
    ensureOwnerRegistryRecord(...args: unknown[]): Promise<RegistryPublishOutcome> {
      calls.push(args);
      const { promise, resolve } = Promise.withResolvers<RegistryPublishOutcome>();
      releases.push(resolve);
      return promise;
    },
  } satisfies RegistryPublishClient;
  return { client, calls, release: (outcome: RegistryPublishOutcome) => releases.shift()!(outcome) };
}

function mount(client: RegistryPublishClient, env: RegistryPublishEnv, storage: TestStorage, openAddress: () => void) {
  restore ??= installDom();
  function Card() {
    const navigate = useNavigate();
    return <button type="button" onClick={() => { openAddress(); navigate({ search: FINISH_SETUP_INTENT_SEARCH }, { state: FINISH_SETUP_CARD_STATE }); }}>card</button>;
  }
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  return act(async () => root!.render(
    <MemoryRouter initialEntries={["/chat/feed"]}>
      <RoutedFinishSetupLinkHost tcw={client} ready env={env} dismissed={createDismissedStore(() => storage)}
        nudged={createNudgedStore(() => storage)} unregistered={async () => false} platform="web" />
      <Card />
    </MemoryRouter>,
  ));
}
const tapCard = () => act(async () => {
  document.querySelector("button")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
});

describe("the Home card's tap while the publish switch is on", () => {
  enableRegistryPublishForTests();

  test("a second tap while the SDK is still answering joins the first: one publish, not two", async () => {
    const sdk = slowSdk();
    const page = browser();
    await mount(sdk.client, page.env, memoryStorage(), page.tapAddress);
    await tapCard();
    await tapCard();
    expect(sdk.calls).toEqual([[]]);
    await act(async () => { sdk.release("unavailable"); });
    // Once it has answered, the next tap is a fresh ask (the card is still showing after "unavailable").
    await tapCard();
    expect(sdk.calls).toEqual([[], []]);
    await act(async () => { sdk.release("published"); });
  });
});

describe("a pasted finish-setup link while the publish switch is off", () => {
  test("asks nothing and leaves the one-time prompt unused", async () => {
    const sdk = fakeSdk("published");
    const page = browser();
    const storage = memoryStorage();
    await mount(sdk.client, page.env, storage, page.pasteAddress);
    await tapCard();
    expect(sdk.calls).toEqual([]);
    expect([...storage.map.keys()]).toEqual([]);
  });
});
