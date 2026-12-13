import { stubSdkDomGlobals } from "../test/sdkDomGlobals";
// Native authentication transition tests use injected OpenKey and Node boundaries.
// They cover session/grant state changes, not a physical-device grant exercise.

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { OpenKeyNativeError } from "@openkey/sdk-capacitor";
import { OpenKeyNative as SdkOpenKeyNative } from "@openkey/sdk-capacitor";
import { UserFacingError } from "./authErrors";
import { nativeProjectionStoreFor, type TinyCloudReplicaStorePlugin } from "./replication/nativeReplicaStore";
import type {
  NativeSession,
  OpenKeyNative,
  TinyCloudDelegation,
} from "@openkey/sdk-capacitor";
import type { ISessionStorage, PersistedSessionData } from "@tinycloud/web-sdk";
import type { Manifest } from "@tinycloud/sdk-core";

import {
  describeAuthFailure,
  nativeClientOptions,
  normalizeLoginHint,
  nativePermissions,
  nativeSignInErrorMessage,
  isNativeOpenKeySession,
  isNativeOpenKeySignIn,
  logNativeOpenKeyError,
  nativeSessionWasActive,
  isNativeStorageError,
  installNativeSession,
  nativeRenewalServices,
  resetNativeOpenKeyClientForTests,
  restoreNativeAtBoot,
  secretsAvailable,
  setNativeSessionActive,
  signInNative,
  signOutNative,
  NATIVE_SIGN_OUT_DEADLINE_MS,
  NATIVE_SIGN_IN_CANCELLED_MESSAGE,
  NATIVE_SIGN_IN_DENIED_MESSAGE,
  NATIVE_SIGN_IN_NETWORK_MESSAGE,
  NATIVE_SIGN_IN_NONCE_MESSAGE,
  NATIVE_SIGN_IN_SERVER_MESSAGE,
  NATIVE_SIGN_IN_SPACE_MESSAGE,
  NATIVE_SIGN_IN_STORAGE_MESSAGE,
  type NativeSignInDeps,
  NATIVE_RENEWAL_ASK,
} from "./openkeyNative";
import { clearLeasedEndsForTests, nativeEffectiveEndMs } from "./openkeyNativeRenewal";
import APP_MANIFEST from "../../../manifest.json";
import { APP_LOCK_PREFS_KEY, createAppLock, type AppLockNative, type UnlockResult } from "./appLock";
import { durableKeyReady, hydrateDurableKeys, resetDurableKeysForTest, type DurableStore } from "./durableKeys";
import { NATIVE_SESSION_KIND_KEY, NATIVE_SIGN_OUT_PENDING_KEY } from "./openkeyNative";
import { beforeEach } from "bun:test";

const ADDRESS = "0x1111111111111111111111111111111111111111";
const HOST = "https://node.tinycloud.xyz";
const TEE_HOST = "https://tee.node.tinycloud.xyz";
const SPACE_ID = "did:pkh:eip155:1:" + ADDRESS + "/applications";

const delegation: TinyCloudDelegation = {
  address: ADDRESS,
  chainId: 1,
  spaceId: SPACE_ID,
  verificationMethod: "did:key:z6MkTest#z6MkTest",
  siwe: "siwe-message",
  signature: "0xdeadbeef",
  delegationHeader: { Authorization: "Bearer delegation" },
  delegationCid: "bafydelegation",
  expiresAt: "2099-01-01T00:00:00.000Z",
  permissions: nativePermissions(APP_MANIFEST as unknown as Manifest),
  tinycloudHost: HOST,
};

const sessionKey = {
  did: "did:key:z6MkTest",
  keyId: "did:key:z6MkTest#z6MkTest",
  publicJwk: { kty: "OKP", crv: "Ed25519", x: "x" },
  privateJwk: { kty: "OKP", crv: "Ed25519", x: "x", d: "private" },
} as NativeSession["sessionKey"];

/** A NativeSessionStorage-shaped fake; `saved` keeps every handoff record. */
function fakeStorage(order: string[]) {
  const saved: Array<{ address: string; record: PersistedSessionData }> = [];
  const storage: ISessionStorage & { saved: typeof saved } = {
    saved,
    save: async (address, record) => {
      order.push("save");
      saved.push({ address, record });
    },
    load: async () => null,
    clear: async () => {},
    exists: () => true,
    isAvailable: () => true,
    activeAddress: () => ADDRESS,
  };
  return storage;
}

interface Flow {
  deps: NativeSignInDeps;
  order: string[];
  storage: ReturnType<typeof fakeStorage>;
  signInArgs: { capabilities: unknown; siweNonce?: string; loginHint?: string; loginMethod?: string; ttlSeconds?: number; renewal?: unknown }[];
  nonceCalls: (string | undefined)[];
  activation: { host: string; header: { Authorization: string } }[];
  restore: { address: string; config: Record<string, unknown> }[];
  verify: { backendUrl: string; siwe: string; signature: string }[];
  openkey: OpenKeyNative;
}

/** A fully mocked sign-in flow; individual fakes can be re-pointed per test. */
function makeFlow(): Flow {
  const order: string[] = [];
  const flow = {
    order,
    storage: fakeStorage(order),
    signInArgs: [] as Flow["signInArgs"],
    nonceCalls: [] as Flow["nonceCalls"],
    activation: [] as Flow["activation"],
    restore: [] as Flow["restore"],
    verify: [] as Flow["verify"],
  } as Flow;
  flow.openkey = {
    current: async () => null,
    signOut: async () => { flow.order.push("signOut"); },
    signIn: async (args: Flow["signInArgs"][number]) => {
      flow.order.push("signIn");
      flow.signInArgs.push(args);
      return { tokens: { accessToken: "a", refreshToken: "r" }, delegation, sessionKey };
    },
    sessionStorageAdapter: () => flow.storage,
  } as unknown as OpenKeyNative;
  flow.deps = {
    createOpenKeyNative: () => flow.openkey,
    requestNonce: async (_backendUrl: string, address?: string) => {
      flow.order.push("nonce");
      flow.nonceCalls.push(address);
      return "backend-nonce-1";
    },
    loadManifest: async () => APP_MANIFEST as unknown as Manifest,
    activateSession: async (host, header) => {
      flow.order.push("activate");
      flow.activation.push({ host, header });
      return { success: true, status: 200, activated: [SPACE_ID], skipped: [], commitEventCid: "bafyreceipt" };
    },
    restoreSession: async (address, config) => {
      flow.order.push("restore");
      flow.restore.push({ address, config: config as Record<string, unknown> });
      expect((await config.sessionStorage?.load(address))?.address).toBe(address);
      return { tcw: { fake: true }, status: "restored" } as never;
    },
    verifySession: async (backendUrl, siwe, signature) => {
      flow.order.push("verify");
      flow.verify.push({ backendUrl, siwe, signature });
      return { token: "jwt", expiresIn: 3600, address: ADDRESS };
    },
  };
  return flow;
}

const config = {
  backendUrl: "https://api.tinycloud.chat",
  tinycloudHost: HOST,
  tinycloudHosts: [HOST],
  env: { VITE_OPENKEY_NATIVE_CLIENT_ID: "exo-native" },
};

afterEach(() => {
  setNativeSessionActive(false);
  resetNativeOpenKeyClientForTests();
});

describe("native sign-in gate", () => {
  test("runs only on ios/android", () => {
    for (const platform of ["ios", "android"] as const) {
      expect(isNativeOpenKeySignIn(platform)).toBe(true);
    }
    // Web and the Tauri desktop app keep the iframe widget.
    for (const platform of ["web", "tauri"] as const) {
      expect(isNativeOpenKeySignIn(platform)).toBe(false);
    }
  });

  test("test env is web, so secrets stay available by default", () => {
    expect(secretsAvailable()).toBe(true);
  });

  test("an active native session loses vault access", () => {
    expect(isNativeOpenKeySignIn("android")).toBe(true);
    expect(isNativeOpenKeySession()).toBe(false);
    expect(secretsAvailable()).toBe(true);
    setNativeSessionActive(true);
    expect(isNativeOpenKeySession()).toBe(true);
    expect(secretsAvailable()).toBe(false);
  });

  test("the native session marker stores only the kind, never a JWK", () => {
    const prior = (globalThis as { localStorage?: unknown }).localStorage;
    const values = new Map<string, string>();
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: (key: string) => { values.delete(key); },
    };
    try {
      setNativeSessionActive(true);
      expect(nativeSessionWasActive()).toBe(true);
      expect([...values.values()]).toEqual(["native"]);
      setNativeSessionActive(false);
      expect(nativeSessionWasActive()).toBe(false);
    } finally {
      if (prior === undefined) delete (globalThis as { localStorage?: unknown }).localStorage;
      else (globalThis as { localStorage?: unknown }).localStorage = prior;
    }
  });
});

describe("nativeClientOptions", () => {
  const CLIENT_ID = "ok_e1d13d0b220379f37a553aa0391d28a4";

  test("the prod OpenKey host derives the issuer OpenKey's own discovery document reports", () => {
    // frontend/.env.production: VITE_OPENKEY_HOST=https://openkey.so (the same
    // value App.tsx's widget client reads). This must land on the exact origin
    // OpenKey's OAuth discovery names as `issuer`, or token exchange fails.
    const options = nativeClientOptions(
      { VITE_OPENKEY_NATIVE_CLIENT_ID: CLIENT_ID, VITE_OPENKEY_HOST: "https://openkey.so" },
      HOST,
    );
    expect(options.issuer).toBe("https://api.openkey.so/api/auth");
    expect(options.redirectUri).toBe("xyz.tinycloud.exo://openkey/callback");
    expect(options.clientId).toBe(CLIENT_ID);
  });

  test("an unset VITE_OPENKEY_HOST falls back to the same default App.tsx uses", () => {
    const options = nativeClientOptions({ VITE_OPENKEY_NATIVE_CLIENT_ID: CLIENT_ID }, HOST);
    expect(options.issuer).toBe("https://api.openkey.so/api/auth");
  });

  test("a non-default OpenKey host derives the matching api. host, not the hard-coded default", () => {
    const options = nativeClientOptions(
      { VITE_OPENKEY_NATIVE_CLIENT_ID: CLIENT_ID, VITE_OPENKEY_HOST: "https://openkey.example.com" },
      HOST,
    );
    expect(options.issuer).toBe("https://api.openkey.example.com/api/auth");
  });

  test("a loopback OpenKey host keeps its own origin (API and widget share it in local dev)", () => {
    const options = nativeClientOptions(
      { VITE_OPENKEY_NATIVE_CLIENT_ID: CLIENT_ID, VITE_OPENKEY_HOST: "http://localhost:5183" },
      HOST,
    );
    expect(options.issuer).toBe("http://localhost:5183/api/auth");
  });

  test("a malformed OpenKey host throws instead of falling back to the prod issuer", () => {
    expect(() => nativeClientOptions(
      { VITE_OPENKEY_NATIVE_CLIENT_ID: CLIENT_ID, VITE_OPENKEY_HOST: "openkey.example.com" },
      HOST,
    )).toThrow('Native sign-in is not configured in this build (VITE_OPENKEY_HOST is not a valid URL: "openkey.example.com").');
  });

  // Android System WebView before Chromium 130 (the API 34 emulator's stock
  // 113, unupdated phones) parses `xyz.tinycloud.exo://openkey/callback` with
  // host "" and pathname "//openkey/callback". The SDK must still find the
  // host; patches/@openkey%2Fsdk-capacitor@0.2.0-beta.2.patch does that until
  // the SDK ships it.
  class LegacyChromiumURL extends URL {
    private readonly input: string;
    constructor(url: string | URL, base?: string | URL) { super(url, base); this.input = String(url); }
    private get opaque(): boolean { return !/^(https?|wss?|ftp|file):$/.test(this.protocol); }
    override get host(): string { return this.opaque ? "" : super.host; }
    override get hostname(): string { return this.opaque ? "" : super.hostname; }
    // Everything after `scheme:` up to `?` or `#`, as Chrome 113 reports it.
    override get pathname(): string {
      return this.opaque ? this.input.slice(this.input.indexOf(":") + 1).split(/[?#]/)[0] : super.pathname;
    }
  }
  const secureStore = {
    openAuthSession: async () => { throw new Error("unused"); },
    secureStoreGet: async () => ({ value: null }),
    secureStoreSet: async () => {},
    secureStoreRemove: async () => {},
  };
  function constructUnderLegacyChromium(redirectUri: string): void {
    const options = nativeClientOptions({ VITE_OPENKEY_NATIVE_CLIENT_ID: CLIENT_ID }, HOST);
    const original = globalThis.URL;
    globalThis.URL = LegacyChromiumURL as typeof URL;
    try {
      expect(new URL("xyz.tinycloud.exo://openkey/callback").host).toBe("");
      new SdkOpenKeyNative({ ...options, redirectUri, plugin: secureStore });
    } finally {
      globalThis.URL = original;
    }
  }

  test("the redirect URI constructs the SDK client under the Chromium < 130 URL parse", () => {
    expect(() => constructUnderLegacyChromium("xyz.tinycloud.exo://openkey/callback")).not.toThrow();
  });

  test("a hostless private-use redirect is still rejected under the Chromium < 130 URL parse", () => {
    expect(() => constructUnderLegacyChromium("xyz.tinycloud.exo:/openkey/callback"))
      .toThrow("Private-use redirect URI must have a host");
  });

  test("a modern URL parse never reads a host from the path", () => {
    // Host "" and path "//openkey/callback" here; only a Chromium < 130 parser may fall back.
    expect(() => new SdkOpenKeyNative({ ...nativeClientOptions({ VITE_OPENKEY_NATIVE_CLIENT_ID: CLIENT_ID }, HOST),
      redirectUri: "xyz.tinycloud.exo:////openkey/callback", plugin: secureStore }))
      .toThrow("Private-use redirect URI must have a host");
  });

  const malformedHost = { ...config, env: { ...config.env, VITE_OPENKEY_HOST: "openkey.example.com" } };

  test("signInNative surfaces a malformed host as the configuration error, not a generic failure", async () => {
    await expect(signInNative(malformedHost, undefined, makeFlow().deps)).rejects.toThrow(
      'Native sign-in is not configured in this build (VITE_OPENKEY_HOST is not a valid URL: "openkey.example.com").',
    );
  });

  test("restoreNativeAtBoot classifies a malformed host as configuration, not unavailable", async () => {
    expect((await restoreNativeAtBoot(malformedHost, true, makeFlow().deps)).kind).toBe("configuration");
  });
});

describe("nativePermissions", () => {
  test("requests the manifest's applications-space entries plus capabilities/read", () => {
    const permissions = nativePermissions(APP_MANIFEST as unknown as Manifest);
    expect(permissions[0]).toEqual({
      service: "tinycloud.capabilities",
      space: "applications",
      path: "",
      actions: ["tinycloud.capabilities/read"],
    });
    // Every manifest KV/SQL entry, prefixed and URN-expanded.
    const kv = permissions.find((p) => p.service === "tinycloud.kv" && p.path.includes("threads"));
    expect(kv).toEqual({
      service: "tinycloud.kv",
      space: "applications",
      path: "xyz.tinycloud.tinychat/threads/",
      actions: ["tinycloud.kv/get", "tinycloud.kv/put", "tinycloud.kv/del", "tinycloud.kv/list"],
    });
    const sql = permissions.find((p) => p.service === "tinycloud.sql" && p.path.endsWith("connectors"));
    expect(sql).toEqual({
      service: "tinycloud.sql",
      space: "applications",
      path: "xyz.tinycloud.tinychat/connectors",
      actions: ["tinycloud.sql/read", "tinycloud.sql/write", "tinycloud.sql/schema"],
    });
    // The manifest's `secrets` block produces no delegation permission.
    expect(permissions.some((p) => p.service.includes("secrets") || p.service.includes("vault"))).toBe(false);
    expect(permissions.some((p) => p.space !== "applications")).toBe(false);
  });

  test("requests every applications-space KV, SQL and hook entry the web grants, except space info (TC-2720)", () => {
    const permissions = nativePermissions(APP_MANIFEST as unknown as Manifest);
    const expected = (APP_MANIFEST.permissions as { service: string; space?: string }[])
      .filter((p) => (p.space ?? "applications") === "applications" && p.service !== "tinycloud.space");
    expect(permissions.slice(1).map((p) => p.service)).toEqual(expected.map((p) => p.service));
    expect(permissions.some((p) => p.service === "tinycloud.kv" && p.path === "")).toBe(false);
    expect(permissions.some((p) => p.service === "tinycloud.kv" && p.path === "xyz.tinycloud.tinychat/exo/voiceNotes/hostedJobs/")).toBe(true);
    expect(permissions.some((p) => p.path === "xyz.tinycloud.sample.recipes/recipes")).toBe(false);
    expect(permissions.some((p) => p.service === "tinycloud.space")).toBe(false);
  });
});

describe("signInNative", () => {
  test("a fresh activation runs nonce → sign-in → handoff → activate → restore → verify", async () => {
    const flow = makeFlow();
    const result = await signInNative(config, undefined, flow.deps);

    expect(flow.order).toEqual(["nonce", "signIn", "save", "activate", "restore", "verify"]);
    // Address-less: the signer is unknown until OpenKey signs the delegation.
    expect(flow.nonceCalls).toEqual([undefined]);
    expect(flow.signInArgs[0].siweNonce).toBe("backend-nonce-1");
    expect((flow.signInArgs[0].capabilities as unknown[])[0]).toEqual({
      service: "tinycloud.capabilities",
      space: "applications",
      path: "",
      actions: ["tinycloud.capabilities/read"],
    });

    // The session record went to the native secure-store adapter — the same
    // object restoreSession then reads back through.
    expect(flow.storage.saved).toHaveLength(1);
    const saved = flow.storage.saved[0];
    expect(saved.address).toBe(ADDRESS);
    expect(JSON.parse(saved.record.sessionKey)).toEqual(sessionKey.privateJwk);
    expect(saved.record.tinycloudSession?.delegationCid).toBe("bafydelegation");
    expect(saved.record.expiresAt).toBe("2099-01-01T00:00:00.000Z");

    expect(flow.activation).toEqual([{ host: HOST, header: { Authorization: "Bearer delegation" } }]);

    expect(flow.restore).toHaveLength(1);
    expect(flow.restore[0].address).toBe(ADDRESS);
    expect(flow.restore[0].config.sessionStorage).toBeDefined();
    // The provider answers account/chain queries and refuses to sign.
    const provider = flow.restore[0].config.provider as {
      request: (args: { method: string }) => Promise<unknown>;
    };
    await expect(provider.request({ method: "eth_accounts" })).resolves.toEqual([ADDRESS]);
    await expect(provider.request({ method: "eth_chainId" })).resolves.toBe("0x1");
    await expect(provider.request({ method: "personal_sign" })).rejects.toThrow(/signing/i);

    expect(flow.verify).toEqual([
      { backendUrl: "https://api.tinycloud.chat", siwe: "siwe-message", signature: "0xdeadbeef" },
    ]);
    expect(result.address).toBe(ADDRESS);
    expect(result.verified.token).toBe("jwt");
  });

  test("manifest and SDK discovery are reused until their five-minute window expires", async () => {
    const flow = makeFlow();
    let now = Date.now();
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const manifest = spyOn(flow.deps, "loadManifest");
    const client = spyOn(flow.deps, "createOpenKeyNative");
    try {
      await signInNative(config, undefined, flow.deps);
      now += 4 * 60_000;
      await signInNative(config, undefined, flow.deps);
      expect(manifest).toHaveBeenCalledTimes(1);
      expect(client).toHaveBeenCalledTimes(1);
      now += 60_001;
      await signInNative(config, undefined, flow.deps);
      expect(manifest).toHaveBeenCalledTimes(2);
      expect(client).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  test("hints reach OpenKeyNative.signIn: the email path sends the address with its method", async () => {
    const flow = makeFlow();
    await signInNative(config, { loginHint: "sam@mailinator.com", loginMethod: "email" }, flow.deps);
    expect(flow.signInArgs[0].loginHint).toBe("sam@mailinator.com");
    expect(flow.signInArgs[0].loginMethod).toBe("email");
    expect(flow.signInArgs[0].siweNonce).toBe("backend-nonce-1");
  });

  test("a method-only hint sends no address", async () => {
    for (const loginMethod of ["google", "passkey"] as const) {
      resetNativeOpenKeyClientForTests();
      const flow = makeFlow();
      await signInNative(config, { loginMethod }, flow.deps);
      expect(flow.signInArgs[0].loginMethod).toBe(loginMethod);
      expect("loginHint" in flow.signInArgs[0]).toBe(false);
    }
  });

  test("with no hints the sign-in carries none", async () => {
    const flow = makeFlow();
    await signInNative(config, undefined, flow.deps);
    expect("loginHint" in flow.signInArgs[0]).toBe(false);
    expect("loginMethod" in flow.signInArgs[0]).toBe(false);
  });

  test("an already active space with no new activation restores and verifies", async () => {
    const flow = makeFlow();
    const activate = flow.deps.activateSession;
    flow.deps.activateSession = async (host, header) => ({
      ...await activate(host, header), activated: [], skipped: [],
    });

    const result = await signInNative(config, undefined, flow.deps);
    expect(result.verified.token).toBe("jwt");
    expect(flow.order).toEqual(["nonce", "signIn", "save", "activate", "restore", "verify"]);
  });

  test("a skipped delegated space maps to SPACE_UNAVAILABLE and revokes the grant", async () => {
    const flow = makeFlow();
    const activate = flow.deps.activateSession;
    flow.deps.activateSession = async (host, header) => ({
      ...await activate(host, header), activated: [], skipped: [SPACE_ID],
    });

    let caught: unknown;
    try { await signInNative(config, undefined, flow.deps); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe(NATIVE_SIGN_IN_SPACE_MESSAGE);
    expect((caught as Error & { cause?: { code?: string } }).cause?.code).toBe("SPACE_UNAVAILABLE");
    expect(flow.order.at(-1)).toBe("signOut");
    expect(flow.restore).toEqual([]);
    expect(flow.verify).toEqual([]);
  });

  test("never writes the session key or JWK to localStorage", async () => {
    const writes: [string, string][] = [];
    const spy = {
      setItem: (key: string, value: string) => void writes.push([key, value]),
      getItem: () => null,
      removeItem: () => {},
      clear: () => {},
      key: () => null,
      length: 0,
    };
    const had = "localStorage" in globalThis;
    const prev = (globalThis as { localStorage?: unknown }).localStorage;
    (globalThis as { localStorage?: unknown }).localStorage = spy;
    try {
      await signInNative(config, undefined, makeFlow().deps);
    } finally {
      if (had) (globalThis as { localStorage?: unknown }).localStorage = prev;
      else delete (globalThis as { localStorage?: unknown }).localStorage;
    }
    expect(writes).toEqual([["xyz.tinycloud.tinychat:native-activated", `${HOST} ${delegation.delegationCid}`]]);
  });

  test("USER_CANCELLED reports a cancellation and never reaches verify", async () => {
    const flow = makeFlow();
    flow.openkey.signIn = async () => {
      throw new OpenKeyNativeError("USER_CANCELLED", "sheet closed");
    };
    await expect(signInNative(config, undefined, flow.deps)).rejects.toThrow(NATIVE_SIGN_IN_CANCELLED_MESSAGE);
    expect(flow.verify).toEqual([]);
    expect(flow.storage.saved).toEqual([]);
  });

  test("ACCESS_DENIED reports a denial and never reaches verify", async () => {
    const flow = makeFlow();
    flow.openkey.signIn = async () => {
      throw new OpenKeyNativeError("ACCESS_DENIED", "user denied");
    };
    await expect(signInNative(config, undefined, flow.deps)).rejects.toThrow(NATIVE_SIGN_IN_DENIED_MESSAGE);
    expect(flow.verify).toEqual([]);
  });

  test("an unspecified failure gets the generic message", async () => {
    const flow = makeFlow();
    flow.deps.activateSession = async () => ({ success: false, status: 503, error: "node unreachable" });
    await expect(signInNative(config, undefined, flow.deps)).rejects.toThrow(/failed/i);
    expect(flow.verify).toEqual([]);
  });

  test("a delegation for another TinyCloud node is refused", async () => {
    const flow = makeFlow();
    flow.openkey.signIn = async () => ({
      tokens: { accessToken: "a", refreshToken: "r" },
      delegation: { ...delegation, tinycloudHost: "https://other.example" },
      sessionKey,
    });
    await expect(signInNative(config, undefined, flow.deps)).rejects.toThrow();
    expect(flow.activation).toEqual([]);
  });

  test("save, activate, restore and verify failures all revoke the new grant", async () => {
    for (const failed of ["save", "activate", "restore", "verify"]) {
      resetNativeOpenKeyClientForTests();
      const flow = makeFlow();
      if (failed === "save") flow.storage.save = async () => { throw new Error("secure store failed"); };
      if (failed === "activate") flow.deps.activateSession = async () => { throw new Error("activation failed"); };
      if (failed === "restore") flow.deps.restoreSession = async () => { throw new Error("restore failed"); };
      if (failed === "verify") flow.deps.verifySession = async () => { throw new Error("SIWE verification failed: Nonce is invalid, expired, or already used"); };
      await expect(signInNative(config, undefined, flow.deps)).rejects.toThrow(
        failed === "verify" ? NATIVE_SIGN_IN_NONCE_MESSAGE : /sign-in failed/i,
      );
      expect(flow.order.at(-1)).toBe("signOut");
      expect(flow.order.filter((step) => step === "signOut")).toHaveLength(1);
    }
  });

  test("a failed new sign-in leaves an existing SDK session for the SDK to keep", async () => {
    const flow = makeFlow();
    flow.openkey.current = async () => ({ tokens: { accessToken: "a", refreshToken: "r" }, delegation, sessionKey });
    flow.openkey.signIn = async () => { throw new OpenKeyNativeError("ACCESS_DENIED", "denied"); };
    await expect(signInNative(config, undefined, flow.deps)).rejects.toThrow(NATIVE_SIGN_IN_DENIED_MESSAGE);
    expect(flow.order).toEqual(["nonce"]);
    expect(await flow.openkey.current()).not.toBeNull();
  });

  test("a failed immediate renewal is handled by the SDK without another revoke", async () => {
    const flow = makeFlow();
    flow.openkey.signIn = async () => { throw new OpenKeyNativeError("NETWORK", "renew failed"); };
    await expect(signInNative(config, undefined, flow.deps)).rejects.toThrow(NATIVE_SIGN_IN_NETWORK_MESSAGE);
    expect(flow.order).toEqual(["nonce"]);
  });

  test("a failed cleanup revoke leaves the handoff error visible", async () => {
    const flow = makeFlow();
    flow.deps.verifySession = async () => { throw new Error("SIWE verification failed: invalid_nonce"); };
    flow.openkey.signOut = async () => { throw new OpenKeyNativeError("NETWORK", "offline"); };
    await expect(signInNative(config, undefined, flow.deps)).rejects.toThrow(NATIVE_SIGN_IN_NONCE_MESSAGE);
  });
});

describe("native leased renewal (TC-4601)", () => {
  const RECEIPT = { version: 1, receipt: { leaseAuthorization: "lease-auth" } };
  const expired = { ...delegation, issuedAt: new Date(Date.now() - 2 * 86_400_000).toISOString(), expiresAt: new Date(Date.now() - 86_400_000).toISOString() };
  const leased = (d: TinyCloudDelegation = expired): NativeSession => ({ tokens: { accessToken: "a", refreshToken: "r" }, delegation: d, sessionKey, renewalMode: "leased" });
  afterEach(() => clearLeasedEndsForTests());

  test("sign-in asks for standing 90-day renewal and leaves the delegation window to OpenKey", async () => {
    const flow = makeFlow();
    await signInNative(config, undefined, flow.deps);
    expect(flow.signInArgs[0].renewal).toEqual({ version: 1, purpose: "standing", leaseLifetimeSeconds: 90 * 86_400 });
    expect(flow.signInArgs[0].renewal).toBe(NATIVE_RENEWAL_ASK);
    // `ttl_seconds` is the per-delegation window, capped by the client's max delegation TTL; OpenKey refuses 90 days.
    expect("ttlSeconds" in flow.signInArgs[0]).toBe(false);
  });

  test("a leased sign-in has the node admit the lease against the saved record before backend verification", async () => {
    const flow = makeFlow();
    const admitted: unknown[] = [];
    flow.openkey.signIn = async (args) => {
      flow.order.push("signIn");
      flow.signInArgs.push(args as Flow["signInArgs"][number]);
      return { tokens: { accessToken: "a", refreshToken: "r" }, delegation, sessionKey, renewalMode: "leased", renewal: RECEIPT as never, renewalArrivedAt: 42 };
    };
    flow.deps.admitLease = async (input) => {
      flow.order.push("admit");
      admitted.push(input);
      expect(input.storage).toBe(flow.storage);
      return true;
    };
    const result = await signInNative(config, undefined, flow.deps);
    expect(result.verified.token).toBe("jwt");
    expect(flow.order).toEqual(["nonce", "signIn", "save", "activate", "restore", "admit", "verify"]);
    expect(admitted[0]).toMatchObject({ address: ADDRESS, renewal: RECEIPT, arrivedAt: 42 });
  });

  test("a grant without a lease (renewal left off at OpenKey) admits nothing", async () => {
    const flow = makeFlow();
    flow.deps.admitLease = async () => { throw new Error("must not admit"); };
    await signInNative(config, undefined, flow.deps);
    expect(flow.order).not.toContain("admit");
  });

  test("a failed admission still signs in: the grant lasts until its signed end", async () => {
    const flow = makeFlow();
    flow.openkey.signIn = async () => ({ tokens: { accessToken: "a", refreshToken: "r" }, delegation, sessionKey, renewalMode: "leased", renewal: RECEIPT as never, renewalArrivedAt: 1 });
    flow.deps.admitLease = async () => { throw new Error("node unavailable"); };
    expect((await signInNative(config, undefined, flow.deps)).verified.token).toBe("jwt");
  });

  test("boot past the signed window restores through the admitted lease and reissues the bearer from the renewal", async () => {
    const flow = makeFlow();
    const end = Date.now() + 86_400_000;
    flow.openkey.current = async () => leased();
    flow.openkey.renew = async () => { throw new Error("a leased grant never renews through OpenKey"); };
    flow.deps.admittedLease = async (address) => { expect(address).toBe(ADDRESS); return "lease-auth"; };
    flow.deps.verifyRenewed = async (backendUrl, _tcw, address, lease) => {
      flow.order.push("verify-renewal");
      expect([backendUrl, address, lease]).toEqual([config.backendUrl, ADDRESS, "lease-auth"]);
      return { verified: { token: "renewed-jwt", expiresIn: 86_400, address: ADDRESS }, effectiveEndMs: end };
    };
    const boot = await restoreNativeAtBoot(config, true, flow.deps);
    expect(boot.kind).toBe("restored");
    expect(flow.restore[0].config.renewalLeaseAuthorization).toBe("lease-auth");
    expect(flow.order).toEqual(["save", "restore", "verify-renewal"]);
    expect(flow.verify).toHaveLength(0);
    if (boot.kind === "restored") {
      expect(boot.verified?.token).toBe("renewed-jwt");
      expect(nativeEffectiveEndMs(boot.session)).toBe(end);
    }
  });

  test("boot past the signed window without an admitted lease ends the session", async () => {
    const flow = makeFlow();
    flow.openkey.current = async () => leased();
    flow.deps.admittedLease = async () => null;
    flow.deps.verifyRenewed = async () => { throw new Error("unreachable"); };
    expect((await restoreNativeAtBoot(config, true, flow.deps)).kind).toBe("terminal");
    expect(flow.restore).toHaveLength(0);
  });

  test("a renewal the backend refuses (401) ends the session and forgets the receipt; an outage does not", async () => {
    const flow = makeFlow();
    const forgotten: string[] = [];
    flow.openkey.current = async () => leased();
    flow.deps.admittedLease = async () => "lease-auth";
    flow.deps.forgetLease = (address) => { forgotten.push(address); };
    (flow.deps.restoreSession as unknown) = async () => ({ tcw: { cleanup: () => {} }, status: "restored" });
    flow.deps.verifyRenewed = async () => { throw Object.assign(new Error("refused"), { status: 401 }); };
    expect((await restoreNativeAtBoot(config, true, flow.deps)).kind).toBe("terminal");
    expect(forgotten).toEqual([ADDRESS]);
    flow.deps.verifyRenewed = async () => { throw Object.assign(new Error("node down"), { status: 503 }); };
    expect((await restoreNativeAtBoot(config, true, flow.deps)).kind).toBe("unavailable");
    expect(forgotten).toEqual([ADDRESS]);
    flow.deps.verifyRenewed = async () => { throw Object.assign(new Error("rate limited"), { status: 429 }); };
    expect((await restoreNativeAtBoot(config, true, flow.deps)).kind).toBe("unavailable");
    expect(forgotten).toEqual([ADDRESS]);
    flow.deps.verifyRenewed = async () => { throw new TypeError("Failed to fetch"); };
    expect((await restoreNativeAtBoot(config, true, flow.deps)).kind).toBe("unavailable");
    expect(forgotten).toEqual([ADDRESS]);
  });

  test("terminal renewal restore errors and missing/corrupt statuses fail closed and forget the lease, while storage-unavailable and generic errors stay retryable", async () => {
    const terminalCases: Array<{ label: string; result: { status: string; error?: Error } }> = [
      { label: "RenewalAuthorityInactiveError", result: { status: "restore-failed", error: Object.assign(new Error("renewal inactive"), { name: "RenewalAuthorityInactiveError" }) } },
      { label: "RENEWAL_AUTHORITY_INACTIVE", result: { status: "restore-failed", error: Object.assign(new Error("renewal inactive"), { code: "RENEWAL_AUTHORITY_INACTIVE" }) } },
      { label: "RenewalLeaseExpiredError", result: { status: "restore-failed", error: Object.assign(new Error("lease expired"), { name: "RenewalLeaseExpiredError" }) } },
      { label: "RENEWAL_LEASE_EXPIRED", result: { status: "restore-failed", error: Object.assign(new Error("lease expired"), { code: "RENEWAL_LEASE_EXPIRED" }) } },
      { label: "RenewalRenewerChangedError", result: { status: "restore-failed", error: Object.assign(new Error("renewer changed"), { name: "RenewalRenewerChangedError" }) } },
      { label: "RENEWAL_RENEWER_CHANGED", result: { status: "restore-failed", error: Object.assign(new Error("renewer changed"), { code: "RENEWAL_RENEWER_CHANGED" }) } },
      { label: "missing status", result: { status: "missing" } },
      { label: "corrupt status", result: { status: "corrupt" } },
    ];
    for (const c of terminalCases) {
      const flow = makeFlow();
      const forgottenBoot: string[] = [];
      flow.openkey.current = async () => leased();
      flow.deps.admittedLease = async () => "lease-auth";
      flow.deps.forgetLease = (address) => { forgottenBoot.push(address); };
      flow.deps.verifyRenewed = async () => { throw new Error(`unreachable (${c.label})`); };
      (flow.deps.restoreSession as unknown) = async () => ({ tcw: null, ...c.result });
      const boot = await restoreNativeAtBoot(config, true, flow.deps);
      expect(boot.kind).toBe("terminal");
      expect(forgottenBoot).toEqual([ADDRESS]);

      const forgottenLive: string[] = [];
      flow.deps.forgetLease = (address) => { forgottenLive.push(address); };
      const services = nativeRenewalServices(config, flow.openkey, flow.deps);
      const tcw = { restoreSessionWithRenewal: async () => c.result } as never;
      await expect(services.renewLeased(leased(), tcw, () => true)).rejects.toMatchObject({ code: "CONSENT_REQUIRED" });
      expect(forgottenLive).toEqual([ADDRESS]);
    }

    const retryableCases: Array<{ label: string; result: { status: string; error?: Error } }> = [
      { label: "storage-unavailable", result: { status: "storage-unavailable" } },
      { label: "generic 503", result: { status: "restore-failed", error: new Error("node 503") } },
    ];
    for (const c of retryableCases) {
      const flow = makeFlow();
      const forgottenBoot: string[] = [];
      flow.openkey.current = async () => leased();
      flow.deps.admittedLease = async () => "lease-auth";
      flow.deps.forgetLease = (address) => { forgottenBoot.push(address); };
      flow.deps.verifyRenewed = async () => { throw new Error(`unreachable (${c.label})`); };
      (flow.deps.restoreSession as unknown) = async () => ({ tcw: null, ...c.result });
      const boot = await restoreNativeAtBoot(config, true, flow.deps);
      expect(boot.kind).toBe("failed");
      expect(forgottenBoot).toEqual([]);

      const forgottenLive: string[] = [];
      flow.deps.forgetLease = (address) => { forgottenLive.push(address); };
      const services = nativeRenewalServices(config, flow.openkey, flow.deps);
      const tcw = { restoreSessionWithRenewal: async () => c.result } as never;
      const err = await services.renewLeased(leased(), tcw, () => true).catch((e: unknown) => e as { name?: string; code?: string });
      expect(err).toBeInstanceOf(Error);
      expect(err.code).toBe("HANDOFF_RETRY");
      expect(err.code).not.toBe("CONSENT_REQUIRED");
      expect(forgottenLive).toEqual([]);
    }
  });

  test("restoreStorage exposes loadWithStatus and loadRenewalCandidate over a NativeSessionStorage-shaped adapter", async () => {
    const flow = makeFlow();
    let passedStorage: Record<string, unknown> | undefined;
    flow.deps.restoreSession = async (_address, cfg) => {
      passedStorage = cfg.sessionStorage as unknown as Record<string, unknown>;
      expect("loadWithStatus" in passedStorage).toBe(true);
      expect("loadRenewalCandidate" in passedStorage).toBe(true);
      const loadWithStatus = passedStorage.loadWithStatus as (addr: string) => Promise<{ status: string; data: unknown }>;
      const loadRenewalCandidate = passedStorage.loadRenewalCandidate as (addr: string) => Promise<{ status: string; data: unknown }>;
      expect((await loadWithStatus(ADDRESS)).status).toBe("expired");
      expect((await loadWithStatus("0x0000000000000000000000000000000000000099")).status).toBe("missing");
      const candidate = await loadRenewalCandidate(ADDRESS);
      expect(candidate.status).toBe("renewal-candidate");
      expect((candidate.data as PersistedSessionData).tinycloudSession?.delegationCid).toBe(expired.delegationCid);
      return { tcw: { fake: true }, status: "restored" } as never;
    };
    const stored = {
      address: ADDRESS, chainId: 1, sessionKey: JSON.stringify(sessionKey.privateJwk),
      siwe: expired.siwe!, signature: expired.signature!,
      tinycloudSession: { delegationHeader: expired.delegationHeader!, delegationCid: expired.delegationCid!, spaceId: SPACE_ID, verificationMethod: expired.verificationMethod },
      expiresAt: expired.expiresAt as string, createdAt: new Date().toISOString(), version: "1", tinycloudHosts: [HOST],
    } satisfies PersistedSessionData;
    flow.storage.load = async (addr) => addr.toLowerCase() === ADDRESS.toLowerCase() ? stored : null;
    await installNativeSession(flow.openkey, leased(), config, flow.deps, undefined, true, true, undefined, "lease-auth");
    // After initialRecord clears, loadWithStatus/loadRenewalCandidate fall back cleanly to storage.load.
    const loadRenewalCandidate = passedStorage!.loadRenewalCandidate as (addr: string) => Promise<{ status: string; data: unknown }>;
    expect((await loadRenewalCandidate(ADDRESS)).status).toBe("renewal-candidate");
    const live = { ...delegation, expiresAt: new Date(Date.now() + 60_000).toISOString() };
    const storedLive = { ...stored, expiresAt: live.expiresAt as string };
    flow.storage.load = async (addr) => addr.toLowerCase() === ADDRESS.toLowerCase() ? storedLive : null;
    const loadWithStatus = passedStorage!.loadWithStatus as (addr: string) => Promise<{ status: string; data: unknown }>;
    expect((await loadWithStatus(ADDRESS)).status).toBe("loaded");
    expect((await loadRenewalCandidate(ADDRESS)).status).toBe("renewal-candidate");
    flow.storage.load = async () => ({ ...stored, expiresAt: "not-a-date" });
    expect((await loadWithStatus(ADDRESS)).status).toBe("expired");
    expect((await loadRenewalCandidate(ADDRESS)).status).toBe("corrupt");
  });

  test("real @tinycloud/web-sdk restores expired and pre-expiry leased native sessions via node renewal", async () => {
    const { ed25519 } = await import("@noble/curves/ed25519");
    const { blake3 } = await import("@noble/hashes/blake3");
    const { bases } = await import("multiformats/basics");
    const { CID } = await import("multiformats/cid");
    const { create: createDigest } = await import("multiformats/hashes/digest");
    const { randomBytes } = await import("node:crypto");
    const { privateKeyToAccount, generatePrivateKey } = await import("viem/accounts");
    const { tinycloud, initialized } = await import("@tinycloud/web-sdk-wasm");
    const { restoreTinyCloudWebSession } = await import("@tinyboilerplate/client");
    await initialized;

    const head = (major: number, n: number): number[] => n < 24 ? [(major << 5) | n] : n < 0x100 ? [(major << 5) | 24, n] : [(major << 5) | 25, n >> 8, n & 0xff];
    const cbor = (value: unknown): number[] => {
      if (typeof value === "number") return head(0, value);
      if (typeof value === "string") { const bytes = new TextEncoder().encode(value); return [...head(3, bytes.length), ...bytes]; }
      if (value instanceof Uint8Array) return [...head(2, value.length), ...value];
      if (Array.isArray(value)) return [...head(4, value.length), ...value.flatMap(cbor)];
      const entries = Object.entries(value as Record<string, unknown>).map(([k, v]) => [cbor(k), cbor(v)] as const)
        .sort(([a], [b]) => a.length - b.length || (() => { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i]; return 0; })());
      return [...head(5, entries.length), ...entries.flatMap(([k, v]) => [...k, ...v])];
    };
    const didKey = (seed: Uint8Array) => `did:key:${bases.base58btc.encode(Uint8Array.from([0xed, 1, ...ed25519.getPublicKey(seed)]))}`;
    const nodeSeed = randomBytes(32);
    const renewerSeed = randomBytes(32);
    const nodeIdentity = {
      nodeDid: didKey(nodeSeed), renewerDid: didKey(renewerSeed),
      renewerPublicKey: Buffer.from(ed25519.getPublicKey(renewerSeed)).toString("base64url"), renewerEpoch: 1,
    };

    const account = privateKeyToAccount(generatePrivateKey());
    const spaceId = `tinycloud:pkh:eip155:1:${account.address}:applications`;
    const makeSigned = async (issuedAtMs: number, expiresAtMs: number) => {
      const prepared = tinycloud.prepareSession({
        abilities: { kv: { "app/": ["tinycloud.kv/get"] } },
        address: account.address, chainId: 1, domain: "tinycloud.chat", spaceId,
        issuedAt: new Date(issuedAtMs).toISOString(), expirationTime: new Date(expiresAtMs).toISOString(),
      });
      const signature = await account.signMessage({ message: prepared.siwe });
      const completed = tinycloud.completeSessionSetup({ ...prepared, signature });
      const target = `urn:cid:${completed.delegationCid}`;
      const iat = new Date(Math.floor(issuedAtMs / 1000) * 1000).toISOString();
      const exp = new Date(Math.floor((Date.now() + 90 * 86_400_000) / 1000) * 1000).toISOString();
      const preparedLease = tinycloud.prepareSession({
        abilities: {},
        rawAbilities: { [target]: ["tinycloud.delegation/renew"] },
        address: account.address, chainId: 1, domain: "tinycloud.chat", spaceId,
        delegateUri: nodeIdentity.renewerDid, issuedAt: iat, expirationTime: exp,
      });
      const leaseSig = await account.signMessage({ message: preparedLease.siwe });
      const completedLease = tinycloud.completeSessionSetup({ ...preparedLease, signature: leaseSig });
      const leaseAuth = completedLease.delegationHeader.Authorization.replace(/^Bearer\s+/i, "");
      const leaseCid = completedLease.delegationCid;
      const renewedEndSec = Math.floor((Date.now() + 30 * 86_400_000) / 1000);
      const stampBytes = Uint8Array.from(cbor({
        domain: "tinycloud/node/renewal-stamp/v1",
        unsigned: { type: "TinyCloudRenewalStamp", newEnd: new Date(renewedEndSec * 1000).toISOString().replace(".000Z", "Z"), nodeDid: nodeIdentity.nodeDid, version: 1, leaseCid, originalCid: completed.delegationCid, renewerEpoch: 1, leaseGeneration: 1, previousStampCid: leaseCid },
      }));
      const stamp = {
        cid: CID.createV1(0x55, createDigest(0x1e, blake3(stampBytes))).toString(),
        lease_cid: leaseCid, generation: 1, previous_stamp_cid: leaseCid, new_end: renewedEndSec,
        signed_bytes: Buffer.from(stampBytes).toString("base64url"),
        signature: Buffer.from(ed25519.sign(stampBytes, renewerSeed)).toString("base64url"),
      };
      const rawJwk = prepared.jwk as unknown;
      const jwk = (rawJwk instanceof Map ? Object.fromEntries(rawJwk) : rawJwk) as Record<string, string>;
      return { completed, jwk, siwe: prepared.siwe, signature, leaseAuth, stamp, renewedEndSec, expiresAtIso: new Date(expiresAtMs).toISOString() };
    };

    const expiredGrant = await makeSigned(Date.now() - 2 * 86_400_000, Date.now() - 86_400_000);
    const liveGrant = await makeSigned(Date.now() - 60_000, Date.now() + 3_600_000);
    const byCid = new Map([[expiredGrant.completed.delegationCid, expiredGrant], [liveGrant.completed.delegationCid, liveGrant]]);
    let activeFlag = true;
    let statusCalls = 0;
    const node = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(request) {
        const pathname = new URL(request.url).pathname;
        if (pathname === "/info") return Response.json({ version: "1.26.22", protocol: 1, nodeId: nodeIdentity.nodeDid, features: ["delegation"] });
        if (pathname === "/.well-known/tinycloud/node-keys") return Response.json(nodeIdentity);
        if (pathname === "/delegation/status") {
          statusCalls++;
          const { cid } = await request.json() as { cid: string };
          const entry = byCid.get(cid);
          if (!entry) return Response.json({ cid, exists: false }, { status: 404 });
          return Response.json({ cid, status: activeFlag ? "active" : "revoked", exists: true, active: activeFlag, revoked: !activeFlag, expired: false, effective_expiry: entry.renewedEndSec, renewal_history: [entry.stamp] });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const restoreSdkGlobals = stubSdkDomGlobals();
    try {
      const nodeHost = `http://127.0.0.1:${node.port}`;
      const realConfig = { ...config, tinycloudHost: nodeHost, tinycloudHosts: [nodeHost] };
      const records = new Map<string, PersistedSessionData>();
      // Pure NativeSessionStorage shape: NO loadWithStatus and NO loadRenewalCandidate.
      const nativeOnlyStorage: ISessionStorage = {
        save: async (addr, rec) => { records.set(addr.toLowerCase(), rec); },
        load: async (addr) => records.get(addr.toLowerCase()) ?? null,
        clear: async (addr) => { records.delete(addr.toLowerCase()); },
        exists: (addr) => records.has(addr.toLowerCase()),
        isAvailable: () => true,
        activeAddress: () => account.address,
      };
      const makeSession = (grant: Awaited<ReturnType<typeof makeSigned>>): NativeSession => ({
        tokens: { accessToken: "a", refreshToken: "r" },
        sessionKey: { did: grant.completed.verificationMethod.split("#")[0], keyId: grant.completed.verificationMethod, publicJwk: { ...grant.jwk, d: undefined }, privateJwk: grant.jwk } as unknown as NativeSession["sessionKey"],
        delegation: { address: account.address, chainId: 1, spaceId, verificationMethod: grant.completed.verificationMethod, siwe: grant.siwe, signature: grant.signature, delegationHeader: grant.completed.delegationHeader, delegationCid: grant.completed.delegationCid, expiresAt: grant.expiresAtIso, permissions: nativePermissions(APP_MANIFEST as unknown as Manifest), tinycloudHost: nodeHost },
        renewalMode: "leased",
      });
      let expectedLease = expiredGrant.leaseAuth;
      const baseDeps: NativeSignInDeps = {
        readSignOutFence: () => false,
        requestNonce: async () => "n1", loadManifest: async () => APP_MANIFEST as unknown as Manifest,
        activateSession: async () => ({ success: true, status: 200, activated: [spaceId], skipped: [] }),
        restoreSession: restoreTinyCloudWebSession, verifySession: async () => ({ token: "jwt", expiresIn: 3600, address: account.address }),
        admittedLease: async () => expectedLease,
        verifyRenewed: async (_url, tcw, addr, _lease) => {
          expect(tcw.session()?.siwe).toBeDefined();
          expect(tcw.accountAuthorizationCid()).toBeDefined();
          return { verified: { token: "renewed-jwt", expiresIn: 86_400, address: addr }, effectiveEndMs: Date.now() + 30 * 86_400_000 };
        },
      };

      // 1. Expired persisted leased session restores cleanly through real TinyCloudWeb.restoreSessionWithRenewal.
      const openkeyExpired = { current: async () => makeSession(expiredGrant), sessionStorageAdapter: () => nativeOnlyStorage } as unknown as OpenKeyNative;
      const bootExpired = await restoreNativeAtBoot(realConfig, true, { ...baseDeps, createOpenKeyNative: () => openkeyExpired });
      expect(bootExpired.kind).toBe("restored");
      expect(statusCalls).toBe(1);
      if (bootExpired.kind === "restored") bootExpired.tcw.cleanup();

      // 2. Proactive live renewLeased on a not-yet-expired leased session still invokes TinyCloudNode.restoreSessionWithRenewal.
      records.clear();
      expectedLease = liveGrant.leaseAuth;
      const liveSess = makeSession(liveGrant);
      const openkeyLive = { current: async () => liveSess, sessionStorageAdapter: () => nativeOnlyStorage } as unknown as OpenKeyNative;
      const installed = await installNativeSession(openkeyLive, liveSess, realConfig, baseDeps);
      const beforeRenewCalls = statusCalls;
      const services = nativeRenewalServices(realConfig, openkeyLive, baseDeps);
      const renewed = await services.renewLeased(liveSess, installed.tcw, () => true);
      expect(renewed.verified.token).toBe("renewed-jwt");
      expect(statusCalls).toBeGreaterThan(beforeRenewCalls);

      // 3. Once the node reports revoked/inactive, both live renewLeased and boot restore fail closed as terminal.
      activeFlag = false;
      const forgotten: string[] = [];
      await expect(nativeRenewalServices(realConfig, openkeyLive, { ...baseDeps, forgetLease: (a) => forgotten.push(a) }).renewLeased(liveSess, installed.tcw, () => true)).rejects.toMatchObject({ code: "CONSENT_REQUIRED" });
      expect(forgotten).toEqual([account.address]);
      installed.tcw.cleanup();
      records.clear();
      expectedLease = expiredGrant.leaseAuth;
      expect((await restoreNativeAtBoot(realConfig, true, { ...baseDeps, createOpenKeyNative: () => openkeyExpired })).kind).toBe("terminal");
    } finally {
      restoreSdkGlobals();
      node.stop(true);
    }
  }, 20_000);
});

describe("native boot", () => {
  test("restores a valid native session and defers unconfirmed activation", async () => {
    const flow = makeFlow();
    let constructed = 0;
    flow.openkey.current = async () => ({ tokens: { accessToken: "a", refreshToken: "r" }, delegation, sessionKey });
    flow.storage.load = async () => { flow.order.push("load"); return null; };
    const boot = await restoreNativeAtBoot(config, true, { ...flow.deps,
      createOpenKeyNative: () => { constructed++; return flow.openkey; },
    });
    expect(boot.kind).toBe("restored");
    expect(constructed).toBe(1);
    expect(flow.order).toEqual(["load", "save", "restore"]);
    if (boot.kind === "restored") {
      await boot.activate?.(() => true);
      expect(flow.order.at(-1)).toBe("activate");
    }
  });

  test("constructs the client even without a current session so pending revokes retry", async () => {
    const flow = makeFlow();
    let constructed = 0;
    expect((await restoreNativeAtBoot(config, true, { ...flow.deps,
      createOpenKeyNative: () => { constructed++; return flow.openkey; },
    })).kind).toBe("none");
    expect(constructed).toBe(1);
    expect(flow.order).toEqual([]);
  });

  test("reuses the same SDK client for boot, sign-in and sign-out", async () => {
    const flow = makeFlow();
    let constructed = 0;
    const createOpenKeyNative = () => { constructed++; return flow.openkey; };
    expect((await restoreNativeAtBoot(config, true, { ...flow.deps, createOpenKeyNative })).kind).toBe("none");
    await signInNative(config, undefined, { ...flow.deps, createOpenKeyNative });
    await signOutNative({ env: config.env, createOpenKeyNative });
    expect(constructed).toBe(1);
    expect(flow.order.at(-1)).toBe("signOut");
  });

  test("near expiry restores without waiting for renewal or backend verification", async () => {
    const flow = makeFlow();
    const old = { ...delegation, issuedAt: new Date(Date.now() - 270_000).toISOString(), expiresAt: new Date(Date.now() + 30_000).toISOString() };
    flow.openkey.current = async () => ({ tokens: { accessToken: "a", refreshToken: "r" }, delegation: old, sessionKey });
    flow.openkey.renew = () => new Promise<NativeSession>(() => {});
    const boot = await restoreNativeAtBoot(config, true, flow.deps);
    expect(boot.kind).toBe("restored");
    expect(flow.order).toEqual(["save", "restore"]);
    expect(flow.verify).toHaveLength(0);
  });

  test("a live delegation schedules backend renewal when the JWT is missing or belongs to another account", async () => {
    const flow = makeFlow();
    flow.openkey.current = async () => ({ tokens: { accessToken: "a", refreshToken: "r" }, delegation, sessionKey });
    const boot = await restoreNativeAtBoot(config, (address) => {
      expect(address).toBe(ADDRESS);
      return false;
    }, flow.deps);
    expect(boot.kind).toBe("restored");
    if (boot.kind === "restored") expect(boot.renewAt).toBeLessThanOrEqual(Date.now());
    expect(flow.order).toEqual(["save", "restore"]);
  });

  test("restoring waits on the local unlock before loading the SDK session", async () => {
    const flow = makeFlow();
    flow.openkey.current = async () => ({ tokens: { accessToken: "a", refreshToken: "r" }, delegation, sessionKey });
    const asked = Promise.withResolvers<void>();
    const unlock = Promise.withResolvers<boolean>();
    const boot = restoreNativeAtBoot(config, true, flow.deps, () => {
      asked.resolve();
      return unlock.promise;
    });
    await asked.promise;
    expect(flow.order).toEqual([]);
    unlock.resolve(false);
    expect((await boot).kind).toBe("signOutPending");
    expect(flow.restore).toHaveLength(0);
  });

  test("a renewal inside the minimum restores immediately and schedules background renewal", async () => {
    const flow = makeFlow();
    const live = { ...delegation, issuedAt: new Date(Date.now() - 5_000).toISOString(), expiresAt: new Date(Date.now() + 295_000).toISOString() };
    flow.openkey.current = async () => ({ tokens: { accessToken: "a", refreshToken: "r" }, delegation: live, sessionKey });
    flow.openkey.renew = async () => { throw new Error("boot must not wait for a too-soon renewal"); };
    const boot = await restoreNativeAtBoot(config, false, flow.deps);
    expect(boot.kind).toBe("restored");
    if (boot.kind === "restored") {
      expect(boot.verified).toBeUndefined();
      expect(boot.renewAt).toBeGreaterThan(Date.now());
      expect(boot.renewAt).toBeLessThan(Date.now() + 60_000);
    }
    expect(flow.order).not.toContain("renew");
  });

  test("reconciles a stale adapter CID from an interrupted renewal before activation", async () => {
    const flow = makeFlow();
    flow.openkey.current = async () => ({ tokens: { accessToken: "a", refreshToken: "r" }, delegation, sessionKey });
    flow.storage.load = async () => ({
      address: ADDRESS, chainId: 1, sessionKey: "{}", siwe: "old", signature: "old",
      tinycloudSession: { delegationHeader: { Authorization: "old" }, delegationCid: "stale", spaceId: SPACE_ID },
      expiresAt: delegation.expiresAt, createdAt: new Date().toISOString(), version: "1", tinycloudHosts: [HOST],
    });
    expect((await restoreNativeAtBoot(config, true, flow.deps)).kind).toBe("restored");
    expect(flow.order).toEqual(["save", "restore"]);
    expect(flow.storage.saved.at(-1)?.record.tinycloudSession?.delegationCid).toBe(delegation.delegationCid);
  });

  test("only network errors show offline; other failures preserve the session and offer sign-in", async () => {
    for (const [error, kind] of [
      [new OpenKeyNativeError("NETWORK", "offline"), "unavailable"],
      [new OpenKeyNativeError("SERVER", "error", 503), "failed"],
      [new OpenKeyNativeError("UNAVAILABLE", "busy"), "failed"],
      [new Error("unexpected restore failure"), "failed"],
    ] as const) {
      resetNativeOpenKeyClientForTests();
      const flow = makeFlow();
      flow.openkey.current = async () => { throw error; };
      expect((await restoreNativeAtBoot(config, true, flow.deps)).kind).toBe(kind);
      expect(flow.order).not.toContain("signOut");
    }
  });

  test("restores a recent delegation without a host-migration renewal", async () => {
    const flow = makeFlow();
    const recent = { ...delegation, issuedAt: new Date(Date.now() - 5_000).toISOString(), expiresAt: new Date(Date.now() + 295_000).toISOString() };
    flow.openkey.current = async () => ({ tokens: { accessToken: "a", refreshToken: "r" }, delegation: recent, sessionKey });
    const boot = await restoreNativeAtBoot(config, true, flow.deps);
    expect(boot.kind).toBe("restored");
    expect(flow.order).not.toContain("renew");
    if (boot.kind === "restored") await boot.activate?.(() => true);
    expect(flow.activation[0]?.host).toBe(HOST);
    expect(flow.restore[0]?.config.tinycloudHosts).toEqual([HOST]);
  });

  test("renews an already expired delegation before restoring", async () => {
    const flow = makeFlow();
    flow.openkey.current = async () => ({ tokens: { accessToken: "a", refreshToken: "r" }, delegation: { ...delegation, expiresAt: "2000-01-01T00:00:00.000Z" }, sessionKey });
    flow.openkey.renew = async () => ({ tokens: { accessToken: "a", refreshToken: "new" }, delegation, sessionKey });
    const boot = await restoreNativeAtBoot(config, false, flow.deps);
    expect(boot.kind).toBe("restored");
    expect(flow.activation[0]?.host).toBe(HOST);
    expect(flow.verify).toHaveLength(1);
  });

  test("classifies terminal and storage errors separately", async () => {
    const flow = makeFlow();
    flow.openkey.current = async () => ({ tokens: { accessToken: "a", refreshToken: "r" }, delegation: { ...delegation, expiresAt: "2000-01-01T00:00:00.000Z" }, sessionKey });
    flow.openkey.renew = async () => { throw new OpenKeyNativeError("CONSENT_REQUIRED", "withdrawn"); };
    const terminal = await restoreNativeAtBoot(config, false, flow.deps);
    expect(terminal.kind).toBe("terminal");
    expect(flow.order).not.toContain("signOut");
    if (terminal.kind === "terminal") await terminal.revoke();
    expect(flow.order).toContain("signOut");
    resetNativeOpenKeyClientForTests();
    flow.openkey.current = async () => { throw new OpenKeyNativeError("STORAGE", "secure store failed"); };
    expect((await restoreNativeAtBoot(config, true, flow.deps)).kind).toBe("storage");
  });

  test("deferred terminal revoke reports only secure-store failures as storage", async () => {
    const flow = makeFlow();
    flow.openkey.current = async () => { throw new OpenKeyNativeError("INVALID_GRANT", "expired"); };
    flow.openkey.signOut = async () => { throw new OpenKeyNativeError("STORAGE", "secure store failed"); };
    const boot = await restoreNativeAtBoot(config, true, flow.deps);
    expect(boot.kind).toBe("terminal");
    if (boot.kind === "terminal") {
      await expect(boot.revoke()).rejects.toMatchObject({ code: "STORAGE" });
    }
  });

  test("a deferred terminal revoke also has the native sign-out deadline", async () => {
    const flow = makeFlow();
    flow.openkey.current = async () => { throw new OpenKeyNativeError("INVALID_GRANT", "expired"); };
    flow.openkey.signOut = () => new Promise<void>(() => {});
    const boot = await restoreNativeAtBoot(config, true, flow.deps);
    expect(boot.kind).toBe("terminal");
    if (boot.kind === "terminal") {
      const started = Date.now();
      let caught: unknown;
      try { await boot.revoke(); } catch (error) { caught = error; }
      expect((caught as Error).message).toBe("OpenKey sign-out timed out");
      expect(isNativeStorageError(caught)).toBe(false);
      expect(Date.now() - started).toBeLessThan(NATIVE_SIGN_OUT_DEADLINE_MS + 2_000);
    }
  }, 13_000);
});

describe("activation on restore (TC-2865)", () => {
  const KEY = `${HOST} ${delegation.delegationCid}`;
  const storedRecord = (cid: string): PersistedSessionData => ({
    address: ADDRESS, chainId: 1, sessionKey: "{}", siwe: delegation.siwe!, signature: delegation.signature!,
    tinycloudSession: { delegationHeader: delegation.delegationHeader!, delegationCid: cid, spaceId: SPACE_ID },
    expiresAt: delegation.expiresAt as string, createdAt: new Date().toISOString(), version: "1", tinycloudHosts: [HOST],
  });
  /** A restore of the stored delegation, with an in-memory activation marker. */
  function restoreFlow(initial: string | null, storedCid = delegation.delegationCid!) {
    const flow = makeFlow();
    const marker = { value: initial, writes: [] as (string | null)[] };
    flow.deps.activationMarker = {
      read: () => marker.value,
      write: (value) => { marker.value = value; marker.writes.push(value); },
    };
    flow.openkey.current = async () => ({ tokens: { accessToken: "a", refreshToken: "r" }, delegation, sessionKey });
    flow.storage.load = async () => { flow.order.push("load"); return storedRecord(storedCid); };
    return { flow, marker };
  }
  test("a confirmed grant reads secure storage once and skips activation", async () => {
    const { flow, marker } = restoreFlow(KEY);
    flow.deps.activateSession = () => { throw new Error("confirmed grant must not be re-sent"); };
    const boot = await restoreNativeAtBoot(config, true, flow.deps);
    expect(boot.kind).toBe("restored");
    if (boot.kind === "restored") expect(boot.activate).toBeUndefined();
    expect(flow.order).toEqual(["load", "restore"]);
    expect(marker.writes).toEqual([]);
    const storage = flow.restore[0].config.sessionStorage as ISessionStorage;
    await storage.load(ADDRESS);
    expect(flow.order).toEqual(["load", "restore", "load"]);
  });

  test("a native restore binds the projection store to the secure grant's account and space", async () => {
    const { flow } = restoreFlow(KEY);
    const open = async ({ account }: { account: string }) => {
      calls.push(account);
      return { schemaVersion: 1, created: false };
    };
    const calls: string[] = [];
    flow.deps.replicaPlugin = () => ({
      open,
      async get({ key }) {
        expect(JSON.parse(key)).toEqual([SPACE_ID, "home-feed"]);
        return { value: btoa(JSON.stringify({ savedAt: 123, value: ["cached card"] })) };
      },
    }) as TinyCloudReplicaStorePlugin;
    const boot = await restoreNativeAtBoot(config, true, flow.deps);
    expect(boot.kind).toBe("restored");
    if (boot.kind !== "restored") return;
    expect(await nativeProjectionStoreFor(boot.tcw)?.read("home-feed"))
      .toEqual({ savedAt: 123, value: ["cached card"] });
    expect(calls).toEqual([`did:pkh:eip155:1:${ADDRESS}`]);
  });

  test("unmarked and stale markers defer activation and record only successful confirmation", async () => {
    for (const [markerValue, storedCid] of [[null, undefined], [`${HOST} bafyold`, undefined], [KEY, "bafystale"]] as const) {
      resetNativeOpenKeyClientForTests();
      const { flow, marker } = restoreFlow(markerValue, storedCid);
      const pending = Promise.withResolvers<Awaited<ReturnType<NativeSignInDeps["activateSession"]>>>();
      flow.deps.activateSession = () => pending.promise;
      const boot = await restoreNativeAtBoot(config, true, flow.deps);
      expect(boot.kind).toBe("restored");
      if (boot.kind !== "restored") continue;
      expect(flow.order).toEqual(storedCid ? ["load", "save", "restore"] : ["load", "restore"]);
      const activation = boot.activate?.(() => true);
      expect(activation).toBeDefined();
      expect(marker.writes).toEqual([]);
      pending.resolve({ success: true, status: 200, activated: [], skipped: [] });
      await activation;
      expect(marker.writes).toEqual([KEY]);
    }
  });

  test("activation completing after sign-out cannot write a marker", async () => {
    const { flow, marker } = restoreFlow(null);
    const pending = Promise.withResolvers<Awaited<ReturnType<NativeSignInDeps["activateSession"]>>>();
    flow.deps.activateSession = () => pending.promise;
    const boot = await restoreNativeAtBoot(config, true, flow.deps);
    if (boot.kind !== "restored") throw new Error("Expected local restore");
    let active = true;
    const activation = boot.activate?.(() => active);
    active = false;
    pending.resolve({ success: true, status: 200, activated: [] });
    await activation;
    expect(marker.writes).toEqual([]);
  });

  test("sign-in requires activation and marks its successful grant", async () => {
    const failed = makeFlow();
    const failedMarker: (string | null)[] = [];
    failed.deps.activationMarker = { read: () => KEY, write: (value) => { failedMarker.push(value); } };
    failed.deps.activateSession = async () => ({ success: false, status: 503, error: "node unreachable" });
    await expect(signInNative(config, undefined, failed.deps)).rejects.toBeInstanceOf(UserFacingError);
    expect(failed.order).not.toContain("restore");
    expect(failedMarker).toEqual([]);

    resetNativeOpenKeyClientForTests();
    const ok = makeFlow();
    const okMarker: (string | null)[] = [];
    ok.deps.activationMarker = { read: () => KEY, write: (value) => { okMarker.push(value); } };
    await signInNative(config, undefined, ok.deps);
    expect(ok.order.indexOf("activate")).toBeLessThan(ok.order.indexOf("restore"));
    expect(okMarker).toEqual([KEY]);
  });

  test("a renewed delegation on the live client always waits for activation, even when marked", async () => {
    const { flow, marker } = restoreFlow(`${HOST} bafyrenewed`, "bafyrenewed");
    const live = { restoreSession: async () => { flow.order.push("liveRestore"); return { status: "restored" }; } } as never;
    flow.deps.activateSession = async () => ({ success: false, status: 401, error: "unknown delegation" });
    const renewed = { tokens: { accessToken: "a", refreshToken: "r" }, sessionKey, delegation: { ...delegation, delegationCid: "bafyrenewed" } };
    const renewal = await nativeRenewalServices(config, flow.openkey, flow.deps);
    await expect(renewal.install(renewed, live)).rejects.toThrow("unknown delegation");
    expect(flow.order).not.toContain("liveRestore");
    expect(marker.writes).toEqual([]);
  });
});

test("renewed handoff saves the new CID, activates it, then restores on the live client", async () => {
  const flow = makeFlow();
  const live = { restoreSession: async () => { flow.order.push("liveRestore"); return { status: "restored" }; } } as never;
  const next = { tokens: { accessToken: "a", refreshToken: "new" }, sessionKey,
    delegation: { ...delegation, delegationCid: "bafyrenewed", delegationHeader: { Authorization: "Bearer renewed" } } } as NativeSession;
  await installNativeSession(flow.openkey, next, config, flow.deps, live);
  expect(flow.order).toEqual(["save", "activate", "liveRestore"]);
  expect(flow.storage.saved.at(-1)?.record.tinycloudSession?.delegationCid).toBe("bafyrenewed");
  expect(flow.activation.at(-1)?.header.Authorization).toBe("Bearer renewed");
});

test("a delegation on the node's previous name keeps working under the node.tinycloud.xyz config (TC-2923)", async () => {
  const tee = { ...delegation, tinycloudHost: TEE_HOST };
  const flow = makeFlow();
  const recent = { ...tee, issuedAt: new Date(Date.now() - 5_000).toISOString(), expiresAt: new Date(Date.now() + 295_000).toISOString() };
  flow.openkey.current = async () => ({ tokens: { accessToken: "a", refreshToken: "r" }, delegation: recent, sessionKey });
  const boot = await restoreNativeAtBoot(config, true, flow.deps);
  expect(boot.kind).toBe("restored");
  if (boot.kind === "restored") await boot.activate?.(() => true);
  expect(flow.activation[0]?.host).toBe(TEE_HOST);
  expect(flow.restore[0]?.config.tinycloudHosts).toEqual([TEE_HOST, HOST]);

  const live = { restoreSession: async () => { flow.order.push("liveRestore"); return { status: "restored" }; } } as never;
  const renewed = { tokens: { accessToken: "a", refreshToken: "new" }, sessionKey, delegation: { ...tee, delegationCid: "bafyrenewed" } } as NativeSession;
  await installNativeSession(flow.openkey, renewed, config, flow.deps, live);
  expect(flow.order.at(-1)).toBe("liveRestore");
  expect(flow.activation.at(-1)?.host).toBe(TEE_HOST);

  const foreign = { ...renewed, delegation: { ...renewed.delegation, tinycloudHost: "https://other.node.example" } };
  await expect(installNativeSession(flow.openkey, foreign, config, flow.deps, live)).rejects.toThrow("different TinyCloud node");
});

describe("error message mapping", () => {
  test("maps SDK codes to user-facing copy", () => {
    expect(nativeSignInErrorMessage(new OpenKeyNativeError("USER_CANCELLED", "x"))).toBe(
      NATIVE_SIGN_IN_CANCELLED_MESSAGE,
    );
    expect(nativeSignInErrorMessage(new OpenKeyNativeError("ACCESS_DENIED", "x"))).toBe(
      NATIVE_SIGN_IN_DENIED_MESSAGE,
    );
    expect(nativeSignInErrorMessage(new Error("SIWE verification failed: Nonce is invalid, expired, or already used"))).toBe(NATIVE_SIGN_IN_NONCE_MESSAGE);
    expect(nativeSignInErrorMessage(new OpenKeyNativeError("SPACE_UNAVAILABLE", "x"))).toBe(NATIVE_SIGN_IN_SPACE_MESSAGE);
    expect(nativeSignInErrorMessage(new OpenKeyNativeError("NETWORK", "x"))).toBe(NATIVE_SIGN_IN_NETWORK_MESSAGE);
    expect(nativeSignInErrorMessage(new OpenKeyNativeError("STORAGE", "network-looking detail"))).toBe(NATIVE_SIGN_IN_STORAGE_MESSAGE);
    expect(nativeSignInErrorMessage(new OpenKeyNativeError("SERVER", "x"))).toBe(NATIVE_SIGN_IN_SERVER_MESSAGE);
    expect(nativeSignInErrorMessage(new Error("boom"))).toMatch(/failed/i);
    expect(nativeSignInErrorMessage("boom")).toMatch(/failed/i);
  });

  test("logs name, code, status and a redacted message", () => {
    const prior = console.warn;
    const lines: string[] = [];
    console.warn = (line: string) => { lines.push(line); };
    try {
      const sdkError = new OpenKeyNativeError("SERVER", "secret detail");
      sdkError.rotatedRefreshToken = "secret refresh token";
      logNativeOpenKeyError("sign-in", sdkError);
      logNativeOpenKeyError("sign-out", new OpenKeyNativeError("STORAGE", "secret storage detail"));
      logNativeOpenKeyError("boot restore", new OpenKeyNativeError("INVALID_GRANT", "invalid_grant: secret", 400, "invalid_grant"));
      logNativeOpenKeyError("boot restore", new OpenKeyNativeError("SERVER", "Renew failed: HTTP 502", 502));
      logNativeOpenKeyError("renew", new OpenKeyNativeError("SERVER", "x", 400, "Bearer rt_SECRET"));
      logNativeOpenKeyError("verify", new Error("verification failed"));
    } finally {
      console.warn = prior;
    }
    expect(lines).toEqual([
      "[OpenKey native] sign-in: OpenKeyNativeError code=SERVER message=secret detail",
      "[OpenKey native] sign-out: OpenKeyNativeError code=STORAGE message=secret storage detail",
      "[OpenKey native] boot restore: OpenKeyNativeError code=INVALID_GRANT status=400 serverError=invalid_grant message=invalid_grant: secret",
      "[OpenKey native] boot restore: OpenKeyNativeError code=SERVER status=502 message=Renew failed: HTTP 502",
      "[OpenKey native] renew: OpenKeyNativeError code=SERVER status=400 message=x",
      "[OpenKey native] verify: Error message=verification failed",
    ]);
  });

  test("redacts credentials in non-native error messages", () => {
    const token = "rt_SYNTHETIC_TOKEN_IN_MESSAGE";
    const lines: string[] = [];
    const prior = console.warn;
    console.warn = (line: string) => { lines.push(line); };
    try {
      logNativeOpenKeyError("sign-in", new Error(`exchange failed for refresh_token=${token}`));
      logNativeOpenKeyError("restore", new TypeError(`Bearer ${token}`));
      logNativeOpenKeyError("sign-in", { message: token });
      logNativeOpenKeyError("sign-in", token);
    } finally {
      console.warn = prior;
    }
    expect(lines).toEqual([
      "[OpenKey native] sign-in: Error message=exchange failed for refresh_token=[redacted]",
      "[OpenKey native] restore: TypeError message=Bearer [redacted]",
      "[OpenKey native] sign-in: unknown error",
      "[OpenKey native] sign-in: unknown error",
    ]);
    expect(lines.join("\n")).not.toContain(token);
  });

  test("storage sign-out failures keep the session available for retry", () => {
    expect(isNativeStorageError(new OpenKeyNativeError("STORAGE", "read failed"))).toBe(true);
    expect(isNativeStorageError(new OpenKeyNativeError("NETWORK", "offline"))).toBe(false);
  });
});

describe("native sign-out", () => {
  test("a sign-out whose SDK call never settles times out without becoming a storage error", async () => {
    const openkey = { signOut: () => new Promise<void>(() => {}) } as unknown as OpenKeyNative;
    const started = Date.now();
    let caught: unknown;
    try {
      await signOutNative({
        env: { VITE_OPENKEY_NATIVE_CLIENT_ID: "exo-native" },
        createOpenKeyNative: () => openkey,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe("OpenKey sign-out timed out");
    expect(isNativeStorageError(caught)).toBe(false);
    expect(Date.now() - started).toBeGreaterThanOrEqual(NATIVE_SIGN_OUT_DEADLINE_MS);
    expect(Date.now() - started).toBeLessThan(NATIVE_SIGN_OUT_DEADLINE_MS + 2_000);
  }, 13_000);

  test("a transient SDK rejection reaches the app so it can show retry guidance", async () => {
    const error = new OpenKeyNativeError("SERVER", "revoke temporarily unavailable");
    const openkey = { signOut: async () => { throw error; } } as unknown as OpenKeyNative;
    await expect(signOutNative({
      env: { VITE_OPENKEY_NATIVE_CLIENT_ID: "exo-native" },
      createOpenKeyNative: () => openkey,
    })).rejects.toBe(error);
  });

  test("a resolved SDK sign-out also resolves here", async () => {
    let calls = 0;
    const openkey = { signOut: async () => { calls++; } } as unknown as OpenKeyNative;
    await signOutNative({
      env: { VITE_OPENKEY_NATIVE_CLIENT_ID: "exo-native" },
      createOpenKeyNative: () => openkey,
    });
    expect(calls).toBe(1);
  });
});

describe("normalizeLoginHint", () => {
  test("trims and lowercases a plausible address", () => {
    expect(normalizeLoginHint("  Sam@Mailinator.com ")).toBe("sam@mailinator.com");
  });

  test("refuses anything the PAR would refuse", () => {
    for (const bad of ["", "   ", "sam", "@mailinator.com", "sam@", "a@b@c.com", "sam smith@mailinator.com", `${"a".repeat(250)}@b.co`]) {
      expect(normalizeLoginHint(bad)).toBeNull();
    }
    expect(normalizeLoginHint(`${"a".repeat(248)}@b.co`)).toBe(`${"a".repeat(248)}@b.co`);
  });
});



describe("persisted widget session on a native cold boot", () => {
  // Covers restoreNativeAtBoot plus the storage helpers App.restoreSession's
  // "none"/"terminal" cleanup calls (clearPersistedSession for the SDK's
  // localStorage TinyCloud session, SessionStore.clear() for the backend
  // bearer session), using the real functions, not mocks. The cleanup lines
  // are repeated here; that App runs them in that branch is pinned by the
  // source assertions above, not by this test.
  test("restoreNativeAtBoot restores nothing and the cleanup helpers remove a pre-native widget session", async () => {
    const address = "0x2222222222222222222222222222222222222222";
    const values = new Map<string, string>();
    const prior = (globalThis as { localStorage?: unknown }).localStorage;
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
      removeItem: (key: string) => { values.delete(key); },
    };
    const restoreSdkGlobals = stubSdkDomGlobals();
    try {
      // @tinyboilerplate/client evaluates @tinycloud/web-sdk at module load and
      // reads DOM globals then (see billingApi.test.ts). restoreSdkGlobals above
      // stubs them and restores each exact prior descriptor in the finally.
      const { SessionStore, clearPersistedSession, loadPersistedSession } = await import("@tinyboilerplate/client");
      // A widget sign-in before this build: a bearer session plus the SDK's
      // own persisted TinyCloud session for that address.
      values.set(`tinycloud:session:${address.toLowerCase()}`, JSON.stringify({
        address, chainId: 1, expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }));
      const sessionStore = new SessionStore(`t-${address}`);
      sessionStore.setSession("bearer-token", 3600, address);
      expect(sessionStore.hasSession()).toBe(true);
      expect(loadPersistedSession(address)).not.toBeNull();

      // Cold native launch: no native delegation exists yet (restoreNativeAtBoot
      // -> "none"), so restoreSession's cleanup runs instead of any restore.
      const flow = makeFlow();
      const boot = await restoreNativeAtBoot(
        config,
        sessionStore.hasSession() && !sessionStore.isExpired(),
        flow.deps,
      );
      expect(boot.kind).toBe("none");
      expect(flow.order).toEqual([]); // nothing was restored

      const storedAddress = sessionStore.getAddress();
      if (storedAddress) clearPersistedSession(storedAddress);
      sessionStore.clear();
      setNativeSessionActive(false);

      expect(sessionStore.hasSession()).toBe(false);
      expect(loadPersistedSession(address)).toBeNull();
      expect(isNativeOpenKeySession()).toBe(false);
    } finally {
      if (prior === undefined) delete (globalThis as { localStorage?: unknown }).localStorage;
      else (globalThis as { localStorage?: unknown }).localStorage = prior;
      restoreSdkGlobals();
    }
  });

  test("a persisted sign-out fence retries secure-store deletion before reading the session", async () => {
    const flow = makeFlow();
    flow.openkey.signOut = async () => { flow.order.push("signOut"); throw new Error("secure store unavailable"); };
    flow.openkey.current = async () => { flow.order.push("current"); return null; };
    const boot = await restoreNativeAtBoot(config, false, {
      ...flow.deps,
      readSignOutFence: () => true,
    } as NativeSignInDeps);
    expect(boot.kind).toBe("signOutPending");
    expect(flow.order).toEqual(["signOut"]);
  });

  test("an unreadable native sign-out fence fails closed before reading the session", async () => {
    const flow = makeFlow();
    flow.openkey.current = async () => { flow.order.push("current"); return null; };
    const boot = await restoreNativeAtBoot(config, false, {
      ...flow.deps,
      readSignOutFence: () => null,
    } as NativeSignInDeps);
    expect(boot.kind).toBe("signOutPending");
    expect(flow.order).toEqual([]);
  });
});

describe("describeAuthFailure redaction", () => {
  test("logs only a code or a message string, never the error object, its cause or token fields", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    const error = spyOn(console, "error").mockImplementation(() => undefined);
    const log = spyOn(console, "log").mockImplementation(() => undefined);
    const secret = "rt_SYNTHETIC_REFRESH_TOKEN";
    const jwk = { kty: "OKP", crv: "Ed25519", d: "SYNTHETIC_PRIVATE_D" };
    const sdkError = Object.assign(new Error("exchange failed"), {
      name: "OpenKeyNativeError", code: "INVALID_GRANT", rotatedRefreshToken: secret, privateJwk: jwk,
    });
    const wrapped = Object.assign(new Error("outer", { cause: sdkError }), { token: secret, privateJwk: jwk });
    const plainObject = { code: "TIMEOUT", message: "slow", rotatedRefreshToken: secret, privateJwk: jwk };
    const messages = [describeAuthFailure(sdkError), describeAuthFailure(wrapped), describeAuthFailure(plainObject),
      describeAuthFailure(new UserFacingError("Sign-in was cancelled.", { cause: sdkError }))];
    const calls = [...warn.mock.calls, ...error.mock.calls, ...log.mock.calls];
    warn.mockRestore(); error.mockRestore(); log.mockRestore();

    expect(calls.length).toBeGreaterThan(0);
    for (const args of calls) {
      for (const arg of args) expect(typeof arg).toBe("string");
      const text = args.join(" ");
      expect(text).not.toContain(secret);
      expect(text).not.toContain("SYNTHETIC_PRIVATE_D");
    }
    expect(calls.some((args) => args.join(" ").includes("INVALID_GRANT"))).toBe(true);
    for (const message of messages) expect(message).not.toMatch(/SYNTHETIC|exchange failed|outer|slow/);
  });
});

describe("native feed grant upgrade", () => {
  const required = nativePermissions(APP_MANIFEST as unknown as Manifest);
  for (const missing of ["xyz.tinycloud.tinychat/feed/", "sql/xyz.tinycloud.tinychat/feed/"]) {
    test(`a live grant missing ${missing} requests one re-sign before installation`, async () => {
      const flow = makeFlow();
      flow.openkey.current = async () => ({
        tokens: { accessToken: "a", refreshToken: "r" }, sessionKey,
        delegation: { ...delegation, permissions: required.filter((permission) => permission.path !== missing) },
      });
      const boot = await restoreNativeAtBoot(config, true, flow.deps);
      expect(boot.kind).toBe("upgrade");
      expect(flow.storage.saved).toEqual([]);
      expect(flow.order).not.toContain("signOut");
    });
  }
  test("another owner's full space does not satisfy the current owner's required scopes", async () => {
    const flow = makeFlow();
    flow.openkey.current = async () => ({
      tokens: { accessToken: "a", refreshToken: "r" }, sessionKey,
      delegation: { ...delegation, permissions: required.map((permission) => ({
        ...permission, space: "tinycloud:pkh:eip155:1:0x2222222222222222222222222222222222222222:applications",
      })) },
    });
    expect((await restoreNativeAtBoot(config, true, flow.deps)).kind).toBe("upgrade");
    expect(flow.storage.saved).toEqual([]);
  });
  test("an older served manifest defers re-sign without discarding a usable native grant", async () => {
    const flow = makeFlow();
    flow.openkey.current = async () => ({
      tokens: { accessToken: "a", refreshToken: "r" }, sessionKey, delegation: { ...delegation, permissions: [] },
    });
    flow.deps.loadManifest = async () => ({
      ...APP_MANIFEST, permissions: APP_MANIFEST.permissions.filter((permission) => permission.path !== "feed/"),
    }) as unknown as Manifest;
    expect((await restoreNativeAtBoot(config, true, flow.deps)).kind).toBe("restored");
    expect(flow.order).not.toContain("signOut");
  });
  test("an unreachable served manifest defers re-sign without turning a valid grant into a logout", async () => {
    const flow = makeFlow();
    flow.openkey.current = async () => ({
      tokens: { accessToken: "a", refreshToken: "r" }, sessionKey, delegation: { ...delegation, permissions: [] },
    });
    flow.deps.loadManifest = async () => { throw new TypeError("Failed to fetch"); };
    expect((await restoreNativeAtBoot(config, true, flow.deps)).kind).toBe("restored");
    expect(flow.order).not.toContain("signOut");
  });
});

describe("an app update that moves the WebView to a new origin (TC-3045)", () => {
  const KEYS = [APP_LOCK_PREFS_KEY, NATIVE_SESSION_KIND_KEY, NATIVE_SIGN_OUT_PENDING_KEY];

  function nativePreferences(): DurableStore {
    const values = new Map<string, string>();
    return {
      get: async (key) => values.get(key) ?? null,
      set: async (key, value) => { values.set(key, value); },
      remove: async (key) => { values.delete(key); },
    };
  }

  /** The last launch of the build before the update, on the old origin; then the update's first launch, whose WebView storage is empty. */
  async function update(oldOrigin: Record<string, string>): Promise<void> {
    const preferences = nativePreferences();
    localStorage.clear();
    for (const [key, value] of Object.entries(oldOrigin)) localStorage.setItem(key, value);
    await hydrateDurableKeys(KEYS, preferences, localStorage);
    localStorage.clear();
    resetDurableKeysForTest();
    await hydrateDurableKeys(KEYS, preferences, localStorage);
  }

  function deviceWithFaceId(result: UnlockResult = "cancelled") {
    const asks: string[] = [];
    const native: AppLockNative = {
      status: async () => ({ biometry: "faceID", biometryEnrolled: true, deviceSecure: true }),
      authenticate: async () => { asks.push("unlock"); return { result }; },
      setCover: async () => {},
      reveal: async () => {},
      addListener: async () => ({ remove: async () => {} }),
    };
    return { native, asks };
  }

  /** The OpenKey session in the device's secure store, still valid: only the backend token was left behind. */
  function signedInDevice() {
    const flow = makeFlow();
    const live = { ...delegation, issuedAt: new Date(Date.now() - 300_000).toISOString(), expiresAt: new Date(Date.now() + 3_300_000).toISOString() };
    flow.openkey.current = async () => ({ tokens: { accessToken: "a", refreshToken: "r" }, delegation: live, sessionKey });
    flow.openkey.renew = async () => {
      flow.order.push("renew");
      return { tokens: { accessToken: "a", refreshToken: "r2" }, delegation, sessionKey };
    };
    return flow;
  }

  // The WebView's localStorage, which the app reads directly.
  beforeEach(() => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, String(value)); },
      removeItem: (key: string) => { values.delete(key); },
      clear: () => values.clear(),
      key: (index: number) => [...values.keys()][index] ?? null,
      get length() { return values.size; },
    };
    Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: storage });
  });

  afterEach(() => {
    Reflect.deleteProperty(globalThis, "localStorage");
    resetDurableKeysForTest();
  });

  test("a signed-in tester with the lock on restores without signing in, and the lock asks at that first launch", async () => {
    await update({ [NATIVE_SESSION_KIND_KEY]: "native", [APP_LOCK_PREFS_KEY]: JSON.stringify({ enabled: true, timeoutMinutes: 15 }) });
    const { native, asks } = deviceWithFaceId();
    const lock = createAppLock({ native, storage: localStorage, signedIn: nativeSessionWasActive(), afterPaint: (callback) => callback() });
    expect(lock.getSnapshot().state.locked).toBe(true);
    expect(lock.getSnapshot().prefs).toEqual({ enabled: true, timeoutMinutes: 15 });
    await lock.start();
    expect(asks).toEqual(["unlock"]);
    expect(lock.getSnapshot().state.locked).toBe(true);

    const flow = signedInDevice();
    const boot = await restoreNativeAtBoot(config, false, flow.deps);
    expect(boot.kind).toBe("restored");
    if (boot.kind === "restored") expect(boot.renewAt).toBeLessThanOrEqual(Date.now());
    expect(flow.order).not.toContain("signIn");
    expect(flow.order).not.toContain("signOut");
  });

  test("a tester who turned the lock off keeps it off", async () => {
    await update({ [NATIVE_SESSION_KIND_KEY]: "native", [APP_LOCK_PREFS_KEY]: JSON.stringify({ enabled: false, timeoutMinutes: 5 }) });
    const { native, asks } = deviceWithFaceId();
    const lock = createAppLock({ native, storage: localStorage, signedIn: nativeSessionWasActive(), afterPaint: (callback) => callback() });
    await lock.start();
    expect(lock.getSnapshot().state.locked).toBe(false);
    expect(lock.getSnapshot().prefs.enabled).toBe(false);
    expect(asks).toEqual([]);
  });

  test("a sign-out still pending on the old origin is finished at the first launch, not undone", async () => {
    await update({ [NATIVE_SIGN_OUT_PENDING_KEY]: "1" });
    const flow = signedInDevice();
    const boot = await restoreNativeAtBoot(config, false, flow.deps);
    expect(boot.kind).toBe("none");
    expect(flow.order).toContain("signOut");
    expect(flow.order).not.toContain("restore");
  });

  test("a tester who skipped the build that keeps these settings: the session restored at launch locks", async () => {
    // Nothing reached native storage, so the update starts with no record of a session or of the lock.
    await update({});
    const { native, asks } = deviceWithFaceId();
    const lock = createAppLock({ native, storage: localStorage, signedIn: nativeSessionWasActive(), afterPaint: (callback) => callback() });
    expect(lock.getSnapshot().state.locked).toBe(false);
    await lock.start();
    lock.setSignedIn(true, true);
    expect(lock.getSnapshot().state.locked).toBe(true);
    expect(asks).toEqual(["unlock"]);
  });

  test("a session restored before the device answers locks once it does; a fresh sign-in never locks", async () => {
    const restored = deviceWithFaceId();
    const early = createAppLock({ native: restored.native, storage: localStorage, signedIn: false, afterPaint: (callback) => callback() });
    early.setSignedIn(true, true);
    await early.start();
    expect(early.getSnapshot().state.locked).toBe(true);
    expect(restored.asks).toEqual(["unlock"]);

    localStorage.clear();
    const fresh = deviceWithFaceId();
    const signIn = createAppLock({ native: fresh.native, storage: localStorage, signedIn: false, afterPaint: (callback) => callback() });
    await signIn.start();
    signIn.setSignedIn(true);
    expect(signIn.getSnapshot().state.locked).toBe(false);
    expect(fresh.asks).toEqual([]);
  });

  /** Native storage that answers only when told to, as on a slow first launch at the new origin. */
  function slowPreferences(values: Record<string, string>) {
    const gate = Promise.withResolvers<void>();
    const store: DurableStore = {
      get: async (key) => { await gate.promise; return values[key] ?? null; },
      set: async () => {},
      remove: async () => {},
    };
    return { store, answer: () => gate.resolve() };
  }

  test("a slow native read: the boot restore waits for the sign-out fence, then finishes the sign-out", async () => {
    const slow = slowPreferences({ [NATIVE_SIGN_OUT_PENDING_KEY]: "1" });
    // The app renders without waiting for this (main.tsx bounds that wait); the restore must not.
    const hydrated = hydrateDurableKeys(KEYS, slow.store, localStorage);
    const flow = signedInDevice();
    const boot = restoreNativeAtBoot(config, false, flow.deps);
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(flow.order).toEqual([]);
    slow.answer();
    await hydrated;
    expect((await boot).kind).toBe("none");
    expect(flow.order).toContain("signOut");
    expect(flow.order).not.toContain("restore");
  });

  test("a native read that fails at the first launch counts a sign-out as still pending", async () => {
    const failing: DurableStore = {
      get: async () => { throw new Error("preferences unavailable"); },
      set: async () => {},
      remove: async () => {},
    };
    await hydrateDurableKeys(KEYS, failing, localStorage);
    const flow = signedInDevice();
    expect((await restoreNativeAtBoot(config, false, flow.deps)).kind).toBe("none");
    expect(flow.order).toContain("signOut");
    expect(flow.order).not.toContain("restore");
  });

  function lockAfterSlowLaunch(values: Record<string, string>) {
    const slow = slowPreferences(values);
    const hydrated = hydrateDurableKeys(KEYS, slow.store, localStorage);
    const device = deviceWithFaceId();
    // As the app's instance (appLock()) is built: it may be created before the settings arrive.
    const lock = createAppLock({
      native: device.native,
      storage: localStorage,
      signedIn: nativeSessionWasActive(),
      afterPaint: (callback) => callback(),
      settingsLoaded: async () => {
        await Promise.all([durableKeyReady(APP_LOCK_PREFS_KEY), durableKeyReady(NATIVE_SESSION_KIND_KEY)]);
      },
      signedInRecord: nativeSessionWasActive,
    });
    return { lock, asks: device.asks, settle: async () => { const started = lock.start(); slow.answer(); await Promise.all([hydrated, started]); } };
  }

  test("the lock reads its settings once loaded: a tester's lock-off survives a slow first launch", async () => {
    const { lock, asks, settle } = lockAfterSlowLaunch({
      [NATIVE_SESSION_KIND_KEY]: "native",
      [APP_LOCK_PREFS_KEY]: JSON.stringify({ enabled: false, timeoutMinutes: 5 }),
    });
    await settle();
    expect(lock.getSnapshot().prefs.enabled).toBe(false);
    // Not overwritten by the new-install default (on, with Face ID enrolled).
    expect(JSON.parse(localStorage.getItem(APP_LOCK_PREFS_KEY)!).enabled).toBe(false);
    expect(lock.getSnapshot().state.locked).toBe(false);
    expect(asks).toEqual([]);
  });

  test("the lock reads its settings once loaded: lock-on and signed in still locks after a slow first launch", async () => {
    const { lock, asks, settle } = lockAfterSlowLaunch({
      [NATIVE_SESSION_KIND_KEY]: "native",
      [APP_LOCK_PREFS_KEY]: JSON.stringify({ enabled: true, timeoutMinutes: 15 }),
    });
    expect(lock.getSnapshot().state.locked).toBe(false);
    await settle();
    expect(lock.getSnapshot().prefs).toEqual({ enabled: true, timeoutMinutes: 15 });
    expect(lock.getSnapshot().state.locked).toBe(true);
    expect(asks).toEqual(["unlock"]);
  });
});

describe("personal node delegation matching", () => {
  test("accepts a delegation for a registered personal node when tinycloudHosts is unset", async () => {
    const flow = makeFlow();
    const personalNode = "https://tc-abc123456789.tinycloud.link";
    const dynamicConfig = {
      backendUrl: "https://api.tinycloud.chat",
      tinycloudHost: HOST,
      env: { VITE_OPENKEY_NATIVE_CLIENT_ID: "exo-native" },
    };
    flow.openkey.signIn = async () => ({
      tokens: { accessToken: "a", refreshToken: "r" },
      delegation: { ...delegation, tinycloudHost: personalNode },
      sessionKey,
    });
    flow.deps.resolveOwnerHosts = async () => ({
      status: "registered",
      subject: `did:pkh:eip155:1:${ADDRESS}`,
      source: "offchain",
      sequence: 1,
      hosts: [{ nodeDid: "did:key:z6MkPersonal", urls: [personalNode], source: "offchain" }],
    });

    const result = await signInNative(dynamicConfig, undefined, flow.deps);
    expect(result.address).toBe(ADDRESS);
    expect(flow.activation[0]?.host).toBe(personalNode);
  });

  test("rejects an unregistered personal node host even when tinycloudHosts is unset", async () => {
    const flow = makeFlow();
    const dynamicConfig = {
      backendUrl: "https://api.tinycloud.chat",
      tinycloudHost: HOST,
      env: { VITE_OPENKEY_NATIVE_CLIENT_ID: "exo-native" },
    };
    flow.openkey.signIn = async () => ({
      tokens: { accessToken: "a", refreshToken: "r" },
      delegation: { ...delegation, tinycloudHost: "https://rogue.example" },
      sessionKey,
    });
    flow.deps.resolveOwnerHosts = async () => ({
      status: "unregistered",
      subject: `did:pkh:eip155:1:${ADDRESS}`,
      source: "offchain",
      hosts: [],
    });

    await expect(signInNative(dynamicConfig, undefined, flow.deps)).rejects.toThrow();
    expect(flow.activation).toEqual([]);
  });
});
