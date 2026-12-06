// The Home card's tap on a RESTORED session, whose wallet cannot sign (readOnlyAccountProvider.ts): the publish brings the
// owner's OpenKey signer for the record's one message (web-sdk 3.20.0 `ensureOwnerRegistryRecord({ signer })`). The harness
// is FinishSetupLinkHost.inFlight.test.tsx's; the SDK is faked the way the real one behaves: it asks the signer only when it
// needs a signature, and answers "unavailable" when the signer throws.
import { afterEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useNavigate } from "react-router-dom";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { installDom } from "@/test/dom";
import { openKeyOwnerSigner, type StepUpConnect } from "@/apps/stepUp";
import { FINISH_SETUP_CARD_STATE, FINISH_SETUP_INTENT_SEARCH, type RegistryPublishEnv } from "@/lib/registryConsent/intent";
import { createDismissedStore } from "@/lib/registryConsent/dismissed";
import { createNudgedStore } from "@/lib/registryConsent/nudged";
import type { OwnerMessageSigner, RegistryPublishClient, RegistryPublishOutcome } from "@/lib/registryConsent/adapter";
import { enableRegistryPublishForTests, fakeSdk, memoryStorage, OWNER_DID } from "@/lib/registryConsent/testClient.fixture";
import { isReadOnlySession, markReadOnlySession } from "@/lib/replication/readOnlyAccountProvider";
import { RoutedFinishSetupLinkHost } from "./FinishSetupNotice";

enableRegistryPublishForTests();

const OWNER = "0x00000000000000000000000000000000000abcd1";
const RECORD_MESSAGE = "the registry record's message";

let restore: (() => void) | undefined;
let root: Root | undefined;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  restore?.();
  restore = undefined;
});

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
  return { env, tapAddress: () => { at.search = FINISH_SETUP_INTENT_SEARCH; usr = FINISH_SETUP_CARD_STATE; } };
}

/** OpenKey: every connect and every approval is counted, and each approval is answered by the test. */
function openKey() {
  const connects: string[] = [];
  const approvals: { message: string; answer: (outcome: { signature: string } | { cancel: true }) => void }[] = [];
  const connect: StepUpConnect = async () => {
    connects.push("connect");
    return {
      address: OWNER,
      openkey: {
        signMessage: ({ message }) => new Promise((resolve, reject) => {
          approvals.push({
            message,
            answer: (outcome) => ("cancel" in outcome ? reject(Object.assign(new Error("cancelled"), { code: "USER_CANCELLED" })) : resolve(outcome)),
          });
        }),
      },
    };
  };
  return { connect, connects, approvals };
}

/**
 * A restored client as the SDK treats it: with no signer its wallet cannot sign, so it answers "unavailable"; with one it
 * asks it for the record's message and publishes. `needsSignature: false` is an owner whose record is already current.
 */
function restoredSdk(needsSignature = true) {
  const calls: ({ signer?: OwnerMessageSigner } | undefined)[] = [];
  const client = {
    did: OWNER_DID,
    session: () => ({ address: OWNER, chainId: 1, sessionKey: "k", siwe: "" }),
    async ensureOwnerRegistryRecord(options?: { signer?: OwnerMessageSigner }): Promise<RegistryPublishOutcome> {
      calls.push(options);
      if (!needsSignature) return "already-current";
      if (!options?.signer) return "unavailable";
      try { await options.signer(RECORD_MESSAGE); } catch { return "unavailable"; }
      return "published";
    },
  } satisfies RegistryPublishClient & { session: () => unknown };
  markReadOnlySession(client);
  return { client, calls };
}

type TestStorage = ReturnType<typeof memoryStorage>;

function mount(client: RegistryPublishClient, env: RegistryPublishEnv, storage: TestStorage, tap: () => void, connect: StepUpConnect) {
  restore ??= installDom();
  function Card() {
    const navigate = useNavigate();
    return <button type="button" onClick={() => { tap(); navigate({ search: FINISH_SETUP_INTENT_SEARCH }, { state: FINISH_SETUP_CARD_STATE }); }}>card</button>;
  }
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  // The app's own wiring (ownerSigner.ts), with OpenKey replaced by the test's.
  const ownerSigner = (each: RegistryPublishClient) => isReadOnlySession(each) ? openKeyOwnerSigner(each as unknown as TinyCloudWeb, connect) : undefined;
  return act(async () => root!.render(
    <MemoryRouter initialEntries={["/chat/feed"]}>
      <RoutedFinishSetupLinkHost tcw={client} ready env={env} dismissed={createDismissedStore(() => storage)}
        nudged={createNudgedStore(() => storage)} unregistered={async () => false} platform="web" ownerSigner={ownerSigner} />
      <Card />
    </MemoryRouter>,
  ));
}
const tapCard = () => act(async () => {
  document.querySelector("button")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
});
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const dismissedKeys = (storage: TestStorage) => [...storage.map.keys()].filter((key) => key.includes("dismissed"));

describe("the Home card's tap on a restored session", () => {
  test("nothing is asked on load; one tap is one OpenKey connection, one approval and one publish with that signer", async () => {
    const sdk = restoredSdk();
    const key = openKey();
    const page = browser();
    const storage = memoryStorage();
    await mount(sdk.client, page.env, storage, page.tapAddress, key.connect);
    await settle();
    expect(key.connects).toEqual([]);
    expect(sdk.calls).toEqual([]);

    await tapCard();
    await settle();
    expect(sdk.calls.length).toBe(1);
    expect(typeof sdk.calls[0]?.signer).toBe("function");
    expect(key.connects).toEqual(["connect"]);
    expect(key.approvals.map((approval) => approval.message)).toEqual([RECORD_MESSAGE]);
    expect(dismissedKeys(storage)).toEqual([]);

    await act(async () => { key.approvals[0].answer({ signature: "0xsigned" }); });
    await settle();
    // Published: the account's flag is written, so the card goes away on this device.
    expect(dismissedKeys(storage).length).toBe(1);
    expect(key.approvals.length).toBe(1);
  });

  test("a cancelled approval leaves the card: no dismissed flag, no error shown, no retry, and a later tap asks again", async () => {
    const sdk = restoredSdk();
    const key = openKey();
    const page = browser();
    const storage = memoryStorage();
    await mount(sdk.client, page.env, storage, page.tapAddress, key.connect);
    await tapCard();
    await settle();
    await act(async () => { key.approvals[0].answer({ cancel: true }); });
    await settle();
    expect(dismissedKeys(storage)).toEqual([]);
    // The one-time ask is used up by the tap, as for any refused signature today.
    expect([...storage.map.keys()].filter((name) => name.includes("registryNudged")).length).toBe(1);
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    // Nothing loops: one connection, one approval, one SDK call until the next tap.
    await settle();
    expect(key.connects.length).toBe(1);
    expect(sdk.calls.length).toBe(1);

    await tapCard();
    await settle();
    expect(sdk.calls.length).toBe(2);
    expect(key.approvals.length).toBe(2);
    await act(async () => { key.approvals[1].answer({ signature: "0xsigned" }); });
    await settle();
    expect(dismissedKeys(storage).length).toBe(1);
  });

  test("a second tap while the approval is open joins the first: one connection, one approval, one publish", async () => {
    const sdk = restoredSdk();
    const key = openKey();
    const page = browser();
    await mount(sdk.client, page.env, memoryStorage(), page.tapAddress, key.connect);
    await tapCard();
    await tapCard();
    await settle();
    expect(sdk.calls.length).toBe(1);
    expect(key.connects.length).toBe(1);
    expect(key.approvals.length).toBe(1);
    await act(async () => { key.approvals[0].answer({ signature: "0xsigned" }); });
    await settle();
  });

  test("a cancelled or closed OpenKey connect screen leaves the card the same way: no flag, no error, no loop, a later tap asks again", async () => {
    const sdk = restoredSdk();
    const attempts: string[] = [];
    let closed = true;
    const key = openKey();
    const connect: StepUpConnect = async (options) => {
      attempts.push("connect");
      if (closed) throw Object.assign(new Error("popup closed"), { code: "USER_CANCELLED" });
      return key.connect(options);
    };
    const page = browser();
    const storage = memoryStorage();
    await mount(sdk.client, page.env, storage, page.tapAddress, connect);
    await tapCard();
    await settle();
    expect(dismissedKeys(storage)).toEqual([]);
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await settle();
    expect(attempts).toEqual(["connect"]);
    expect(sdk.calls.length).toBe(1);
    expect(key.approvals).toEqual([]);

    closed = false;
    await tapCard();
    await settle();
    expect(attempts.length).toBe(2);
    expect(key.approvals.length).toBe(1);
    await act(async () => { key.approvals[0].answer({ signature: "0xsigned" }); });
    await settle();
    expect(dismissedKeys(storage).length).toBe(1);
  });

  test("an owner whose record is already current is never sent to OpenKey", async () => {
    const sdk = restoredSdk(false);
    const key = openKey();
    const page = browser();
    const storage = memoryStorage();
    await mount(sdk.client, page.env, storage, page.tapAddress, key.connect);
    await tapCard();
    await settle();
    expect(sdk.calls.length).toBe(1);
    expect(key.connects).toEqual([]);
    expect(dismissedKeys(storage).length).toBe(1);
  });
});

describe("the Home card's tap on a session from a sign-in", () => {
  test("the SDK is asked with no arguments and OpenKey is not connected for it", async () => {
    const sdk = fakeSdk("published");
    const key = openKey();
    const page = browser();
    const storage = memoryStorage();
    await mount(sdk.client, page.env, storage, page.tapAddress, key.connect);
    await tapCard();
    await settle();
    expect(sdk.calls).toEqual([[]]);
    expect(key.connects).toEqual([]);
    expect(dismissedKeys(storage).length).toBe(1);
  });
});
