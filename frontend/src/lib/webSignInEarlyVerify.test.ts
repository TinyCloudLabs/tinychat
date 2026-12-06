import { afterEach, describe, expect, test } from "bun:test";
import { connectorKeyDecryptGrants, encryptionDecryptGrant } from "./connectors/encryptionGrant";
import { createEarlyVerify, EARLY_VERIFY_AFTER_MS } from "./webSignInEarlyVerify";
import { webSignInManifest } from "./homeFeatures";
import { webSignInRenewal } from "./renewalReceipt";
import { WEB_APP_MANIFEST } from "./webSignInPrefetch";
import type { Manifest } from "@tinycloud/web-sdk";

const ADDRESS = "0x00000000000000000000000000000000000000a1";
const MIN = 60_000;

// One clock and one timer queue: nothing waits in real time.
function harness(options: { verifyFails?: boolean } = {}) {
  let clock = 0;
  const timers: { at: number; run: () => void; cancelled: boolean }[] = [];
  const verified: { message: string; signature: string }[] = [];
  const early = createEarlyVerify({
    now: () => clock,
    schedule: (run, ms) => {
      const timer = { at: clock + ms, run, cancelled: false };
      timers.push(timer);
      return () => { timer.cancelled = true; };
    },
    verify: async (message, signature) => {
      verified.push({ message, signature });
      if (options.verifyFails) throw new Error("401");
      return { token: `early-${verified.length}`, expiresIn: 3600 };
    },
  }, 0);
  const normal: { message: string; signature: string }[] = [];
  const authorize = (signedMessage: string, signature = `sig-${signedMessage}`) => ({
    protocolVersion: 1, address: ADDRESS, signedMessage, signature, selectedActionKeys: [], permissions: [],
  });
  return {
    early,
    verified,
    normal,
    timers,
    /** An OpenKey client whose next approvals are the given signed messages. */
    client(...messages: string[]) {
      return early.observe({ authorizeTinyCloud: async () => authorize(messages.shift()!) });
    },
    at(ms: number) { clock = ms; },
    /** Runs every timer that is due at the current time. */
    async tick() {
      for (const timer of timers) if (!timer.cancelled && timer.at <= clock) { timer.cancelled = true; timer.run(); }
      await Promise.resolve();
    },
    settle(message: string, address = ADDRESS) {
      return early.settle({ address, siwe: message, signature: `sig-${message}` }, async () => {
        normal.push({ message, signature: `sig-${message}` });
        return { token: "normal", expiresIn: 3600 };
      });
    },
  };
}

const realStorage = { local: Object.getOwnPropertyDescriptor(globalThis, "localStorage"), session: Object.getOwnPropertyDescriptor(globalThis, "sessionStorage") };
afterEach(() => {
  for (const [name, descriptor] of [["localStorage", realStorage.local], ["sessionStorage", realStorage.session]] as const) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor); else Reflect.deleteProperty(globalThis, name);
  }
});

describe("early verify of a signed sign-in", () => {
  test("a sign-in that finishes quickly verifies once, normally, and never early", async () => {
    const h = harness();
    await h.client("siwe-1").authorizeTinyCloud({} as never);
    h.at(10_000);
    await h.tick();
    expect(await h.settle("siwe-1")).toEqual({ token: "normal", expiresIn: 3600 });
    expect(h.verified).toEqual([]);
    expect(h.normal).toHaveLength(1);
    h.at(EARLY_VERIFY_AFTER_MS + 1);
    await h.tick();
    expect(h.verified).toEqual([]);
  });

  test("signed at 2 minutes and finished at 6: one verify at 3.5 minutes, its bearer is the one installed", async () => {
    const h = harness();
    const stores: string[] = [];
    for (const name of ["localStorage", "sessionStorage"]) {
      Object.defineProperty(globalThis, name, { configurable: true, value: new Proxy({}, { get: () => (...args: unknown[]) => { stores.push(`${name}${args}`); } }) });
    }
    h.at(2 * MIN);
    await h.client("siwe-1").authorizeTinyCloud({} as never);
    h.at(3 * MIN);
    await h.tick();
    expect(h.verified).toEqual([]);
    h.at(EARLY_VERIFY_AFTER_MS);
    await h.tick();
    expect(h.verified).toEqual([{ message: "siwe-1", signature: "sig-siwe-1" }]);
    h.at(6 * MIN);
    expect(await h.settle("siwe-1")).toEqual({ token: "early-1", expiresIn: 3600 });
    expect(h.verified).toHaveLength(1);
    expect(h.normal).toEqual([]);
    expect(stores).toEqual([]);
  });

  test("signed after the verify is already due starts it at once", async () => {
    const h = harness();
    h.at(4 * MIN);
    await h.client("siwe-1").authorizeTinyCloud({} as never);
    await h.tick();
    expect(h.verified).toHaveLength(1);
    expect(await h.settle("siwe-1")).toEqual({ token: "early-1", expiresIn: 3600 });
  });

  test("a different message after the early verify drops its bearer and verifies the final one normally", async () => {
    const h = harness();
    const client = h.client("siwe-1", "siwe-2");
    h.at(2 * MIN);
    await client.authorizeTinyCloud({} as never);
    h.at(EARLY_VERIFY_AFTER_MS);
    await h.tick();
    h.at(5 * MIN);
    await client.authorizeTinyCloud({} as never);
    expect(await h.settle("siwe-2")).toEqual({ token: "normal", expiresIn: 3600 });
    expect(h.verified).toHaveLength(1);
    expect(h.normal).toEqual([{ message: "siwe-2", signature: "sig-siwe-2" }]);
  });

  test("a different message before the timer is what the timer verifies, and a fast finish verifies it normally", async () => {
    const slow = harness();
    const slowClient = slow.client("siwe-1", "siwe-2");
    await slowClient.authorizeTinyCloud({} as never);
    await slowClient.authorizeTinyCloud({} as never);
    slow.at(EARLY_VERIFY_AFTER_MS);
    await slow.tick();
    expect(slow.verified).toEqual([{ message: "siwe-2", signature: "sig-siwe-2" }]);
    expect(await slow.settle("siwe-1")).toEqual({ token: "normal", expiresIn: 3600 });

    const fast = harness();
    const fastClient = fast.client("siwe-1", "siwe-2");
    await fastClient.authorizeTinyCloud({} as never);
    await fastClient.authorizeTinyCloud({} as never);
    expect(await fast.settle("siwe-2")).toEqual({ token: "normal", expiresIn: 3600 });
    fast.at(EARLY_VERIFY_AFTER_MS);
    await fast.tick();
    expect(fast.verified).toEqual([]);
    expect(fast.normal).toHaveLength(1);
  });

  test("a final session for another address or signature does not take the early bearer", async () => {
    const h = harness();
    await h.client("siwe-1").authorizeTinyCloud({} as never);
    h.at(EARLY_VERIFY_AFTER_MS);
    await h.tick();
    expect(await h.settle("siwe-1", "0x00000000000000000000000000000000000000b2")).toEqual({ token: "normal", expiresIn: 3600 });
  });

  test("cancel or error before the final session leaves nothing staged and sends nothing more", async () => {
    const h = harness();
    await h.client("siwe-1").authorizeTinyCloud({} as never);
    h.early.dispose();
    h.at(EARLY_VERIFY_AFTER_MS);
    await h.tick();
    expect(h.verified).toEqual([]);

    const started = harness();
    await started.client("siwe-1").authorizeTinyCloud({} as never);
    started.at(EARLY_VERIFY_AFTER_MS);
    await started.tick();
    started.early.dispose();
    expect(await started.settle("siwe-1")).toEqual({ token: "normal", expiresIn: 3600 });
  });

  test("an early verify the backend refuses is handled and the final session verifies normally", async () => {
    const h = harness({ verifyFails: true });
    await h.client("siwe-1").authorizeTinyCloud({} as never);
    h.at(EARLY_VERIFY_AFTER_MS);
    await h.tick();
    expect(await h.settle("siwe-1")).toEqual({ token: "normal", expiresIn: 3600 });
  });

  test("the observed client passes everything but the signed result through untouched", async () => {
    const h = harness();
    const openkey = {
      lastAuth: { keyId: "key-1" },
      authorizeTinyCloud: async () => ({ signedMessage: "siwe-1", signature: "sig-siwe-1", address: ADDRESS }),
      async setupAccount(this: unknown) { return this; },
    };
    const client = h.early.observe(openkey);
    expect(client.lastAuth).toBe(openkey.lastAuth);
    expect(await client.setupAccount()).toBe(openkey);
    expect(await client.authorizeTinyCloud({} as never)).toEqual(await openkey.authorizeTinyCloud());
  });

  test.each([
    ["a grant with exact keys (renewal client)", webSignInManifest(WEB_APP_MANIFEST, [], ADDRESS)],
    ["a grant with whole-network decrypt (OpenKey client as is)", { ...WEB_APP_MANIFEST, permissions: [...(WEB_APP_MANIFEST.permissions ?? []), encryptionDecryptGrant(ADDRESS), ...connectorKeyDecryptGrants(ADDRESS)] } as Manifest],
  ])("the SDK's sign-in client reports its signed result for %s", async (_name, manifest) => {
    const h = harness();
    const openkey = { authorizeTinyCloud: async () => ({ signedMessage: "siwe-1", signature: "sig-siwe-1", address: ADDRESS }) };
    const renewal = webSignInRenewal(openkey as never, manifest, h.early.observe);
    await renewal.config.openkey.client.authorizeTinyCloud({ siwe: "draft" } as never, { mode: "iframe" } as never);
    h.at(EARLY_VERIFY_AFTER_MS);
    await h.tick();
    expect(h.verified).toEqual([{ message: "siwe-1", signature: "sig-siwe-1" }]);
  });
});
