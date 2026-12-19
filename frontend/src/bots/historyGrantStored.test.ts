import { afterEach, expect, spyOn, test } from "bun:test";
import { SessionStore } from "@tinyboilerplate/client";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";

import { installDom } from "@/test/dom";
import { botHistoryEnabled, ensureBotHistoryGrant, hasGrantedHistory } from "./historyGrant";

const ADDRESS = "0x2222222222222222222222222222222222222222";
const SIGNER_DID = "did:pkh:eip155:1:0x1111111111111111111111111111111111111111";

let restore: (() => void) | undefined;
let restoreFetch: (() => void) | undefined;
afterEach(() => {
  restoreFetch?.();
  restore?.();
  restoreFetch = restore = undefined;
});

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    storage: {
      get length() { return map.size; },
      key: (index: number) => [...map.keys()][index] ?? null,
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => { map.set(key, value); },
      removeItem: (key: string) => { map.delete(key); },
      clear: () => map.clear(),
    } as Storage,
  };
}

function signedIn(token: string) {
  const { map, storage } = memoryStorage();
  restore = installDom({ localStorage: storage });
  new SessionStore("xyz.tinycloud.tinychat:session").setSession(token, 3600, ADDRESS);
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async (_url, init) =>
    init?.method === "POST" ? new Response(null, { status: 204 }) : Response.json({ enabled: true, backendDid: SIGNER_DID }));
  restoreFetch = () => fetchSpy.mockRestore();
  const tcw = {
    hosts: ["https://test-node.invalid"],
    session: () => ({ address: ADDRESS, chainId: 1, siwe: "Expiration Time: 2099-01-01T00:00:00.000Z", signature: "test-signature" }),
    hasPermissions: () => true,
    delegateTo: async () => ({
      delegation: { cid: "test-cid", authHeader: "Bearer test-delegation", expiry: new Date("2099-01-01T00:00:00.000Z") },
      prompted: false,
    }),
  } as unknown as TinyCloudWeb;
  return { tcw, fetchSpy, map };
}

const sha256 = async (text: string) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))),
  (b) => b.toString(16).padStart(2, "0")).join("");

test("a grant is remembered on the device by session hash and owner hash, never by token", async () => {
  const token = `token-${crypto.randomUUID()}`;
  const { tcw, fetchSpy, map } = signedIn(token);
  expect(await hasGrantedHistory("main")).toBe(false);
  await ensureBotHistoryGrant(tcw);
  expect(fetchSpy.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  expect(await hasGrantedHistory("main")).toBe(true);
  expect(await hasGrantedHistory("abababababababababababababababab")).toBe(false);
  const saved = [...map.entries()].filter(([key]) => key.startsWith("tinychat:bot-history-"));
  expect(saved.map(([key]) => key).sort()).toEqual(["tinychat:bot-history-granted:v1", "tinychat:bot-history-grants:v1"]);
  for (const [, value] of saved) {
    expect(value).not.toContain(token);
    expect(value.toLowerCase()).not.toContain(ADDRESS.slice(2));
  }
});

test("a page load reuses the grant an earlier load of the same session sent", async () => {
  const token = `token-${crypto.randomUUID()}`;
  const { tcw, fetchSpy, map } = signedIn(token);
  // What an earlier page load of this session left behind.
  map.set("tinychat:bot-history-grants:v1", JSON.stringify({
    session: await sha256(`${ADDRESS}\u0000${token}\u0000`), until: { main: Date.now() + 600_000 },
  }));
  await ensureBotHistoryGrant(tcw);
  expect(fetchSpy).not.toHaveBeenCalled();
});

test("another session's stored grant is not reused", async () => {
  const token = `token-${crypto.randomUUID()}`;
  const { tcw, fetchSpy, map } = signedIn(token);
  map.set("tinychat:bot-history-grants:v1", JSON.stringify({
    session: await sha256(`${ADDRESS}\u0000other-token\u0000`), until: { main: Date.now() + 600_000 },
  }));
  await ensureBotHistoryGrant(tcw);
  expect(fetchSpy.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
});

test("the history status is read once for the enabled check and the grant", async () => {
  const { tcw, fetchSpy } = signedIn(`token-${crypto.randomUUID()}`);
  expect(await botHistoryEnabled()).toBe(true);
  await ensureBotHistoryGrant(tcw);
  expect(fetchSpy.mock.calls.map(([url]) => String(url).replace(/^.*\/api/, "/api"))).toEqual(["/api/bots/history/status", "/api/bots/history/grant"]);
});
