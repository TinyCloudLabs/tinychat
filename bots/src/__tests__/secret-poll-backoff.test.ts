import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { CheckedApprovalResult } from "@tinycloud/share-envelope/links";
import * as realLinks from "@tinycloud/share-envelope/links";
import { privateKeyToAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import {
  type ApprovalLinks,
  type ApprovalRequest,
  SECRET_POLL_BACKOFF_MS,
  SecretGrants,
  startSecretPollLoop,
} from "../secret-grants";
import { jwkFromSeed } from "../secret-start";
import type { GrantStore } from "../secret-store";

const ORIGINS = { node: "https://node.example", linksApi: "https://links.example", openkey: "https://openkey.so", openkeyApi: "https://api.openkey.example" };
const OWNER_KEY = privateKeyToAccount(`0x${"11".repeat(32)}`);
const OWNER = `did:pkh:eip155:1:${OWNER_KEY.address.toLowerCase()}`;
const ASK = { name: "OPENAI_API_KEY", sites: ["api.openai.com"], header: "authorization", why: "To transcribe a call.", ownerDid: OWNER };
const BOT = "b".repeat(64);
const ID_1 = "9c41e0d2a7b3f6c18e5d2a90";
const ID_2 = "1a2b3c4d5e6f708192a3b4c5";
const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 10, 22, 12, 0);
const reader = { read: async () => ({ value: "v" }), forget: () => undefined };

function memoryStore(): GrantStore {
  const files = new Map<string, { botId: string; record: unknown }>();
  return {
    load: () => [...files].map(([id, file]) => ({ id, botId: file.botId, record: structuredClone(file.record) })),
    save: (id, botId, record) => void files.set(id, { botId, record: structuredClone(record) }),
    remove: id => void files.delete(id),
  };
}

const recap = (att: Record<string, unknown>) => `urn:recap:${Buffer.from(JSON.stringify({ att, prf: [] })).toString("base64url")}`;

async function grantFor(request: ApprovalRequest): Promise<CheckedApprovalResult> {
  const audience = request.targetDid;
  const uri = `${audience}#${audience.slice("did:key:".length)}`;
  const siwe = createSiweMessage({
    domain: "openkey.so", address: OWNER_KEY.address, uri, version: "1", chainId: 1, nonce: "abcdefgh12345678",
    issuedAt: new Date(T0), expirationTime: new Date(T0 + HOUR),
    resources: [recap({
      [`tinycloud:pkh:eip155:1:${OWNER_KEY.address}:secrets/kv/vault/secrets/OPENAI_API_KEY`]: { "tinycloud.kv/get": [{}] },
      [`urn:tinycloud:encryption:did:pkh:eip155:1:${OWNER_KEY.address}:default`]: { "tinycloud.encryption/decrypt": [{}] },
    })],
  });
  return {
    ownerDid: OWNER,
    delegationExpiresAt: new Date(T0 + HOUR).toISOString(),
    delegation: {
      siwe, signature: await OWNER_KEY.signMessage({ message: siwe }), delegationCid: "bafy-delegation",
      spaceId: `tinycloud:pkh:eip155:1:${OWNER_KEY.address}:secrets`,
      address: OWNER_KEY.address, chainId: 1, verificationMethod: uri,
      delegationHeader: { Authorization: "Bearer fake-ucan" },
    },
  } as CheckedApprovalResult;
}

function fakeTimers() {
  let nextId = 1;
  const scheduled: Array<{ id: number; delayMs: number; callback: () => void; cancelled: boolean }> = [];
  const delays = () => scheduled.map(entry => entry.delayMs);
  const active = () => scheduled.find(entry => !entry.cancelled);
  const setTimer = (callback: () => void, delayMs: number) => {
    const entry = { id: nextId++, delayMs, callback, cancelled: false };
    scheduled.push(entry);
    return { id: entry.id, unref() {} };
  };
  const clearTimer = (handle: unknown) => {
    const id = (handle as { id: number }).id;
    const entry = scheduled.find(item => item.id === id);
    if (entry) entry.cancelled = true;
  };
  const fireNext = async () => {
    const current = active();
    if (!current) throw new Error("no active timer");
    current.cancelled = true;
    current.callback();
    for (let i = 0; i < 100 && !active(); i++) await Bun.sleep(0);
  };
  return { setTimer, clearTimer, delays, active, fireNext };
}

function openkey() {
  const requests = new Map<string, ApprovalRequest>();
  const ready = new Map<string, CheckedApprovalResult>();
  let discoverCalls = 0;
  let seq = 0;
  const links = {
    generateRelayKey: realLinks.generateRelayKey,
    signerFromJwk: realLinks.signerFromJwk,
    isApprovalClientError: realLinks.isApprovalClientError,
    createApprovalRequest: async (input: { request: ApprovalRequest; expiresAt: Date }) => {
      const id = `req-${++seq}`;
      requests.set(id, input.request);
      return { link: `https://openkey.so/a/${id}#k`, id, bodyCid: `bafy-${id}`, expiresAt: input.expiresAt.toISOString(), record: { header: "h", signature: "s" } };
    },
    discoverApprovalResult: async (state: { requestId: string }) => {
      discoverCalls++;
      return ready.has(state.requestId)
        ? { status: "ready", resultRef: `ref-${state.requestId}`, expiresAt: new Date(T0 + HOUR).toISOString() }
        : { status: "pending" };
    },
    fetchApprovalResult: async (state: { requestId: string }) => ({ requestId: state.requestId }),
    openRelayResult: async (envelope: { requestId: string }) => envelope,
    checkApprovalResultBinding: (opened: { requestId: string }) => ready.get(opened.requestId)!,
    ackApprovalResult: async () => "acknowledged",
  };
  return {
    links: links as unknown as ApprovalLinks,
    discoverCalls: () => discoverCalls,
    approve: async (requestId: string) => {
      ready.set(requestId, await grantFor(requests.get(requestId)!));
    },
  };
}

let spy: ReturnType<typeof spyOn>;
beforeEach(() => { spy = spyOn(console, "log").mockImplementation(() => undefined); });
afterEach(() => spy.mockRestore());

describe("secret poll backoff loop", () => {
  test("backs off 5s -> 10s -> 30s (capped) while pending, and resets on new ask and approval resolution", async () => {
    const ok = openkey();
    const timers = fakeTimers();
    const grants = new SecretGrants({ store: memoryStore(), reader, links: ok.links, origins: ORIGINS, now: () => T0 });
    const loop = startSecretPollLoop(grants, {
      intervalsMs: SECRET_POLL_BACKOFF_MS,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });
    try {
      expect(SECRET_POLL_BACKOFF_MS).toEqual([5_000, 10_000, 30_000]);
      expect(timers.delays()).toEqual([5_000]);

      // Idle ticks back off 5s -> 10s -> 30s -> 30s.
      await timers.fireNext();
      expect(timers.active()?.delayMs).toBe(10_000);
      await timers.fireNext();
      expect(timers.active()?.delayMs).toBe(30_000);
      await timers.fireNext();
      expect(timers.active()?.delayMs).toBe(30_000);

      // A new approval request resets the pending 30s timer immediately back to 5s.
      await grants.ask(BOT, ID_1, ASK);
      expect(loop.currentDelayMs()).toBe(5_000);
      expect(timers.active()?.delayMs).toBe(5_000);

      // While pending stays unchanged, polling backs off 5s -> 10s -> 30s -> 30s again.
      await timers.fireNext();
      expect(ok.discoverCalls()).toBe(1);
      expect(timers.active()?.delayMs).toBe(10_000);
      await timers.fireNext();
      expect(ok.discoverCalls()).toBe(2);
      expect(timers.active()?.delayMs).toBe(30_000);
      await timers.fireNext();
      expect(ok.discoverCalls()).toBe(3);
      expect(timers.active()?.delayMs).toBe(30_000);

      // Approval resolves during a tick: delay resets back to 5s instead of staying at 30s.
      await ok.approve("req-1");
      await timers.fireNext();
      expect(grants.drain(BOT)).toEqual([{ id: ID_1, outcome: "approved", until: T0 + HOUR }]);
      expect(loop.currentDelayMs()).toBe(5_000);
      expect(timers.active()?.delayMs).toBe(5_000);

      // Backoff resumes once no further state changes occur.
      await timers.fireNext();
      expect(timers.active()?.delayMs).toBe(10_000);

      // Removing a request also resets immediately back to 5s.
      await grants.ask(BOT, ID_2, ASK);
      await timers.fireNext();
      expect(timers.active()?.delayMs).toBe(10_000);
      grants.remove(BOT, ID_2);
      expect(timers.active()?.delayMs).toBe(5_000);
    } finally {
      loop.stop();
    }
    expect(timers.active()).toBeUndefined();
  });

  test("swallows poll errors and continues backing off cleanly, and stop unsubscribes", async () => {
    const timers = fakeTimers();
    const listeners = new Set<() => void>();
    const grants = {
      poll: async () => { throw new Error("transient network error"); },
      onChange: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const loop = startSecretPollLoop(grants, { setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    await timers.fireNext();
    expect(timers.active()?.delayMs).toBe(10_000);
    await timers.fireNext();
    expect(timers.active()?.delayMs).toBe(30_000);
    loop.stop();
    expect(listeners.size).toBe(0);
    expect(timers.active()).toBeUndefined();
  });

  test("falls back to SECRET_POLL_BACKOFF_MS when intervalsMs is empty and catches synchronous throws", async () => {
    const timers = fakeTimers();
    let calls = 0;
    const grants = {
      poll: () => {
        calls++;
        throw new Error("sync poll failure");
      },
      onChange: () => () => undefined,
    } as unknown as Pick<SecretGrants, "poll" | "onChange">;
    const loop = startSecretPollLoop(grants, {
      intervalsMs: [],
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });
    try {
      expect(loop.currentDelayMs()).toBe(5_000);
      await timers.fireNext();
      expect(calls).toBe(1);
      expect(timers.active()?.delayMs).toBe(10_000);
      await timers.fireNext();
      expect(calls).toBe(2);
      expect(timers.active()?.delayMs).toBe(30_000);
    } finally {
      loop.stop();
    }
  });

  test("grantKeyProof transition in #discover() notifies change listeners and resets poll backoff", async () => {
    const stableJwk = jwkFromSeed(new Uint8Array(32).fill(9));
    const stable = realLinks.signerFromJwk(stableJwk);
    let rejectStable = false;
    const links = {
      generateRelayKey: realLinks.generateRelayKey,
      signerFromJwk: realLinks.signerFromJwk,
      isApprovalClientError: realLinks.isApprovalClientError,
      createApprovalRequest: async (input: { expiresAt: Date }) => ({
        link: "https://openkey.so/a/req-1#k",
        id: "req-1",
        bodyCid: "bafy-req-1",
        expiresAt: input.expiresAt.toISOString(),
        record: { header: "h", signature: "s" },
      }),
      discoverApprovalResult: async (state: { signingKey: { x: string } }) => {
        if (rejectStable && state.signingKey.x === stableJwk.x) {
          throw new realLinks.ApprovalClientError("request_binding", "refused proof", 401);
        }
        return { status: "pending" as const };
      },
      fetchApprovalResult: async () => ({}),
      openRelayResult: async () => ({}),
      checkApprovalResultBinding: () => { throw new Error("unexpected"); },
      ackApprovalResult: async () => "acknowledged",
    } as unknown as ApprovalLinks;

    const timers = fakeTimers();
    const grants = new SecretGrants({
      store: memoryStore(),
      reader,
      links,
      origins: ORIGINS,
      now: () => T0,
      requester: () => stable,
      requesterJwk: stableJwk,
    });
    const loop = startSecretPollLoop(grants, { setTimer: timers.setTimer, clearTimer: timers.clearTimer });
    try {
      await grants.ask(BOT, ID_1, ASK);
      // Advance to the 30s capped delay while still using the stable requester key.
      await timers.fireNext();
      await timers.fireNext();
      expect(timers.active()?.delayMs).toBe(30_000);

      // Flipping grantKeyProof to true resets backoff immediately back to 5s.
      rejectStable = true;
      await timers.fireNext();
      expect(loop.currentDelayMs()).toBe(5_000);
      expect(timers.active()?.delayMs).toBe(5_000);
    } finally {
      loop.stop();
    }
  });
});
