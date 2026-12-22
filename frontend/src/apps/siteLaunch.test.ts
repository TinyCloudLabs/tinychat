import { beforeEach, describe, expect, test } from "bun:test";
import { ed25519 } from "@noble/curves/ed25519";
import type { PermissionEntry } from "@tinycloud/web-sdk";
import { clearAccountSignOutStorage } from "@/lib/accountSignOutStorage";
import {
  allowOwnSites,
  didKeyFromEd25519,
  finishLaunch,
  listOwnSites,
  lookUpSite,
  permissionsFingerprint,
  readRecentSites,
  rememberSite,
  SITE_GRANT_LIFETIME_MS,
  SiteLaunchError,
  sitePermissions,
  type PreparedLaunch,
  type SiteLaunchDeps,
  type SiteLaunchTcw,
} from "./siteLaunch";
import { describeSitePermission } from "./strings";

const ADDRESS = "0xd9Fbf2af3d21311c179775f26B3557B4FDD787d4";
const OWNER = { address: ADDRESS, chainId: 1 };
const ROOT_DID = `did:pkh:eip155:1:${ADDRESS}`;
const SPACE = `tinycloud:pkh:eip155:1:${ADDRESS}:applications`;
const NOW = Date.parse("2026-12-19T12:00:00Z");
const TARGET = { host: "notes.tinycloud.site", path: "/day?d=1" };
const MANIFEST = {
  manifest_version: 1,
  app_id: "site.notes",
  name: "Notes",
  defaults: false,
  permissions: [{ service: "tinycloud.kv", path: "notes/", actions: ["get", "put"], skipPrefix: true }],
};
const GATE = { challengeId: "c1", nonce: "n1", policyCid: "bafy" };

let now: number;
let values: Map<string, string>;
let storage: Storage;
let calls: Array<{ url: string; body: Record<string, unknown> | undefined }>;
let delegated: Array<{ audience: string; entries: PermissionEntry[]; options: unknown }>;
let held: boolean;
let keys: number;
let answers: Record<string, (body: Record<string, unknown> | undefined) => { status?: number; json: unknown }>;

beforeEach(() => {
  now = NOW;
  values = new Map();
  storage = {
    get length() { return values.size; },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
    clear: () => values.clear(),
  };
  calls = [];
  delegated = [];
  held = true;
  keys = 0;
  answers = {
    "/api/v0/sites/notes": () => ({ json: { status: "active", gated: false, manifest: MANIFEST } }),
    "/api/v1/launch/root": (body) => ({
      json: {
        message: `${String(body!.domain ?? "tinycloud.one")} wants you to sign in\nURI: ${String(body!.launcherDid)}`,
        rootDid: body!.rootDid, launcherDid: body!.launcherDid, domain: body!.domain ?? "tinycloud.one", nonce: "root-nonce",
        issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + 30 * 86_400_000).toISOString(),
      },
    }),
    "/api/v1/launch": () => ({ json: { manifest: MANIFEST, gate: GATE } }),
  };
});

const deps = (over: Partial<SiteLaunchDeps> = {}): SiteLaunchDeps => ({
  fetch: async (url, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    calls.push({ url, body });
    const answer = answers[new URL(url).pathname]!(body);
    return new Response(JSON.stringify(answer.json), { status: answer.status ?? 200 });
  },
  storage,
  now: () => now,
  signRoot: async () => "0xsigned",
  stepUp: async () => { held = true; return true; },
  randomKey: () => new Uint8Array(32).fill(++keys),
  ...over,
});

const tcw = (over: Record<string, unknown> = {}) => ({
  hosts: ["https://node.tinycloud.xyz"],
  session: () => ({ address: ADDRESS, chainId: 1 }),
  hasPermissions: () => held,
  delegateTo: async (audience: string, entries: PermissionEntry[], options: unknown) => {
    delegated.push({ audience, entries, options });
    return {
      prompted: false,
      delegation: { cid: `cid-${delegated.length}`, spaceId: entries[0]!.space, expiry: new Date(NOW + 3_600_000), delegationHeader: { Authorization: "x" }, delegateDID: audience, path: "", actions: [], ownerAddress: ADDRESS, chainId: 1 },
    };
  },
  ...over,
}) as unknown as SiteLaunchTcw;

const ready = async (over?: Partial<SiteLaunchDeps>): Promise<PreparedLaunch> => {
  const lookup = await lookUpSite(tcw(), TARGET, deps(over));
  if (lookup.kind !== "ready") throw new Error(lookup.kind);
  return lookup.launch;
};
const letOneIn = async () => {
  answers["/api/v0/sites/notes"] = () => ({ json: { status: "active", gated: true } });
  const lookup = await lookUpSite(tcw(), TARGET, deps());
  if (lookup.kind !== "ask") throw new Error(lookup.kind);
  await allowOwnSites(tcw(), lookup.root, deps());
};
const payloadOf = (url: string) => JSON.parse(Buffer.from(url.split("#tc-launch=")[1]!, "base64url").toString()) as Record<string, any>;
const codeOf = (promise: Promise<unknown>) => promise.then(() => "resolved", (error: unknown) => (error instanceof SiteLaunchError ? error.code : String(error)));

describe("a public site", () => {
  test("lookup gives what it asks for and hands over nothing", async () => {
    const launch = await ready();
    expect(launch.name).toBe("Notes");
    expect(launch.permissions).toEqual([expect.objectContaining({ service: "tinycloud.kv", space: SPACE, path: "notes/", actions: ["get", "put"] })]);
    expect(delegated).toEqual([]);
    expect(calls.map((call) => call.url)).toEqual(["https://tinycloud.site/api/v0/sites/notes"]);
  });

  test("opens with its own key, one delegation per space, at the path asked for, ending when the delegation does", async () => {
    const launch = await ready();
    const url = await finishLaunch(tcw(), launch, deps());
    expect(url.startsWith("https://notes.tinycloud.site/day?d=1#tc-launch=")).toBe(true);
    const payload = payloadOf(url);
    const publicKey = ed25519.getPublicKey(launch.secret);
    expect(payload).toMatchObject({ v: 1, site: TARGET.host, did: didKeyFromEd25519(publicKey), exp: NOW + 3_600_000, host: "https://node.tinycloud.xyz" });
    expect(Buffer.from(payload.key.x, "base64url")).toEqual(Buffer.from(publicKey));
    expect(payload.grants).toEqual([{ spaceId: SPACE, cid: "cid-1", delegation: expect.any(String) }]);
    expect(payload.gate).toBeUndefined();
    expect(delegated).toEqual([{
      audience: payload.did,
      entries: launch.permissions,
      options: { expiry: SITE_GRANT_LIFETIME_MS, disableSubDelegation: true, requireActivation: true },
    }]);
  });

  test("every open uses a new key", async () => {
    expect((await ready()).secret).not.toEqual((await ready()).secret);
  });

  test("asks OpenKey once only for what One doesn't hold, and a no gives the site nothing", async () => {
    held = false;
    const launch = await ready();
    expect(await codeOf(finishLaunch(tcw(), launch, deps({ stepUp: async () => false })))).toBe("declined");
    expect(delegated).toEqual([]);
    let asked = 0;
    await finishLaunch(tcw(), launch, deps({ stepUp: async (permissions) => { asked++; expect(permissions).toEqual(launch.permissions); return true; } }));
    expect(asked).toBe(1);
  });

  test("one that asks for nothing opens at its plain address, with no key in it", async () => {
    answers["/api/v0/sites/notes"] = () => ({ json: { status: "active", gated: false, manifest: null } });
    expect(await finishLaunch(tcw(), await ready(), deps())).toBe("https://notes.tinycloud.site/day?d=1");
  });

  test("a space this account never used is left out; any other refusal stops the open", async () => {
    const launch = await ready();
    const skipped = tcw({ delegateTo: async () => { throw new Error("skipped", { cause: { success: true, skipped: [SPACE] } }); } });
    expect(await finishLaunch(skipped, launch, deps())).toBe("https://notes.tinycloud.site/day?d=1");
    const refused = tcw({ delegateTo: async () => { throw new Error("refused"); } });
    expect(await codeOf(finishLaunch(refused, launch, deps()))).toBe("Error: refused");
  });
});

describe("a private site", () => {
  test("asks to let One in first, then opens with a gate pass for the site's key", async () => {
    await letOneIn();
    calls = [];
    const launch = await ready();
    const { body } = calls.find((call) => call.url.endsWith("/api/v1/launch"))!;
    expect(body).toMatchObject({ site: TARGET.host, issuedAt: "2026-12-19T12:00:00Z", root: { rootDid: ROOT_DID, signature: "0xsigned", nonce: "root-nonce" } });
    expect(body!.root).not.toHaveProperty("message");
    const launcher = JSON.parse(values.get(`tinychat:site-launcher:v1:1:${ADDRESS.toLowerCase()}`)!) as { d: string; did: string };
    const text = ["tinycloud.site launch link v1", `site: ${TARGET.host}`, `session: ${String(body!.sessionDid)}`, "root: root-nonce", "issued: 2026-12-19T12:00:00Z"].join("\n");
    expect(ed25519.verify(Buffer.from(String(body!.signature), "base64url"), new TextEncoder().encode(text), ed25519.getPublicKey(Buffer.from(launcher.d, "base64url")))).toBe(true);
    const payload = payloadOf(await finishLaunch(tcw(), launch, deps()));
    expect(payload.gate).toEqual(GATE);
    expect(payload.did).toBe(body!.sessionDid);
  });

  test("the approval is kept, and asked for again only near its end or when the site refuses it", async () => {
    await letOneIn();
    now = NOW + 28 * 86_400_000;
    expect((await lookUpSite(tcw(), TARGET, deps())).kind).toBe("ready");
    answers["/api/v1/launch"] = () => ({ status: 401, json: { error: "launch_root_expired" } });
    expect((await lookUpSite(tcw(), TARGET, deps())).kind).toBe("ask");
    await letOneIn();
    now += 29.5 * 86_400_000;
    expect((await lookUpSite(tcw(), TARGET, deps())).kind).toBe("ask");
  });

  test("text that isn't for this browser's launcher key is never signed", async () => {
    answers["/api/v0/sites/notes"] = () => ({ json: { status: "active", gated: true } });
    answers["/api/v1/launch/root"] = (body) => ({ json: { message: "something else", rootDid: body!.rootDid, launcherDid: body!.launcherDid } });
    expect(await codeOf(lookUpSite(tcw(), TARGET, deps()))).toBe("failed");
  });

  test("someone else's opens at its usual address", async () => {
    await letOneIn();
    answers["/api/v1/launch"] = () => ({ status: 403, json: { error: "not_site_owner" } });
    expect(await lookUpSite(tcw(), TARGET, deps())).toEqual({ kind: "plain", url: "https://notes.tinycloud.site/day?d=1" });
  });

  test("a gate pass that waited is replaced, and a changed list is shown again instead of given", async () => {
    await letOneIn();
    const launch = await ready();
    now += 2 * 60_000;
    answers["/api/v1/launch"] = () => ({ json: { manifest: MANIFEST, gate: { ...GATE, challengeId: "c2" } } });
    expect(payloadOf(await finishLaunch(tcw(), launch, deps())).gate.challengeId).toBe("c2");
    delegated = [];
    answers["/api/v1/launch"] = () => ({ json: { manifest: { ...MANIFEST, permissions: [{ ...MANIFEST.permissions[0], path: "" }] }, gate: GATE } });
    expect(await codeOf(finishLaunch(tcw(), launch, deps()))).toBe("changed");
    expect(delegated).toEqual([]);
  });
});

describe("your sites", () => {
  const SHOT = "https://tinycloud.site/api/v1/sites/notes/screenshot";
  beforeEach(() => {
    answers["/api/v1/launch/sites"] = () => ({
      json: {
        ok: true,
        sites: [
          { host: "notes.tinycloud.site", name: "Notes", description: "Daily notes", gated: true, screenshotUrl: SHOT },
          { host: "plain.tinycloud.site", name: "", gated: false, screenshotUrl: "https://elsewhere.example/shot.png" },
          { host: "evil.example.com", name: "Not a site", gated: false },
        ],
      },
    });
  });

  test("with no approval yet, asks for the one that lists and opens them", async () => {
    const listed = await listOwnSites(tcw(), deps());
    expect(listed.kind).toBe("ask");
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual(["/api/v1/launch/root"]);
  });

  test("after it, lists them with a signed one-time request; only tinycloud.site addresses and previews are kept", async () => {
    await letOneIn();
    calls = [];
    const listed = await listOwnSites(tcw(), deps({ randomNonce: () => "abcdef0123456789abcdef0123456789" }));
    const expectedSites = [
      {
        subdomain: "notes",
        host: "notes.tinycloud.site",
        url: "https://notes.tinycloud.site",
        kind: "default",
        name: "Notes",
        description: "Daily notes",
        status: "active",
        redirectsTo: null,
        gated: true,
        groups: [],
        updatedAt: null,
        screenshotUrl: SHOT,
      },
      {
        subdomain: "plain",
        host: "plain.tinycloud.site",
        url: "https://plain.tinycloud.site",
        kind: "default",
        name: "plain.tinycloud.site",
        description: null,
        status: "active",
        redirectsTo: null,
        gated: false,
        groups: [],
        updatedAt: null,
        screenshotUrl: null,
      },
    ];
    expect(listed).toEqual({
      kind: "sites",
      sites: expectedSites,
      overview: {
        handle: null,
        directoryUrl: null,
        legacyHandles: [],
        plan: null,
        siteLimit: null,
        activeSiteCount: 2,
        sites: expectedSites,
      },
    });
    const { body } = calls.find((call) => call.url.endsWith("/api/v1/launch/sites"))!;
    expect(body).toMatchObject({ nonce: "abcdef0123456789abcdef0123456789", issuedAt: "2026-12-19T12:00:00Z", root: { rootDid: ROOT_DID, nonce: "root-nonce" } });
    const launcher = JSON.parse(values.get(`tinychat:site-launcher:v1:1:${ADDRESS.toLowerCase()}`)!) as { d: string };
    const text = ["tinycloud.site launch list v1", "root: root-nonce", "nonce: abcdef0123456789abcdef0123456789", "issued: 2026-12-19T12:00:00Z"].join("\n");
    expect(ed25519.verify(Buffer.from(String(body!.signature), "base64url"), new TextEncoder().encode(text), ed25519.getPublicKey(Buffer.from(launcher.d, "base64url")))).toBe(true);
  });

  test("sends requested domain to launch/root and validates matching domain", async () => {
    answers["/api/v1/launch/root"] = (body) => ({
      json: {
        message: `${String(body!.domain)} wants you to sign in\nURI: ${String(body!.launcherDid)}`,
        rootDid: body!.rootDid, launcherDid: body!.launcherDid, domain: body!.domain, nonce: "root-nonce",
        issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + 30 * 86_400_000).toISOString(),
      },
    });
    const asked = await listOwnSites(tcw(), deps({ domain: "localhost" }));
    expect(asked.kind).toBe("ask");
    const rootCall = calls.find((call) => call.url.endsWith("/api/v1/launch/root"));
    expect(rootCall?.body?.domain).toBe("localhost");

    answers["/api/v1/launch/root"] = (body) => ({
      json: {
        message: `tinycloud.one wants you to sign in\nURI: ${String(body!.launcherDid)}`,
        rootDid: body!.rootDid, launcherDid: body!.launcherDid, domain: "tinycloud.one", nonce: "root-nonce",
        issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + 30 * 86_400_000).toISOString(),
      },
    });
    expect(await codeOf(listOwnSites(tcw(), deps({ domain: "localhost" })))).toBe("failed");
  });

  test("each list uses a new nonce", async () => {
    await letOneIn();
    calls = [];
    await listOwnSites(tcw(), deps());
    await listOwnSites(tcw(), deps());
    const nonces = calls.filter((call) => call.url.endsWith("/api/v1/launch/sites")).map((call) => call.body!.nonce);
    expect(nonces).toHaveLength(2);
    expect(nonces[0]).not.toBe(nonces[1]);
  });

  test("an approval the server no longer takes is asked for again; any other failure says so", async () => {
    await letOneIn();
    answers["/api/v1/launch/sites"] = () => ({ status: 401, json: { error: "launch_root_invalid" } });
    expect((await listOwnSites(tcw(), deps())).kind).toBe("ask");
    expect((await listOwnSites(tcw(), deps())).kind).toBe("ask");
    await letOneIn();
    answers["/api/v1/launch/sites"] = () => ({ status: 500, json: { error: "internal" } });
    expect(await codeOf(listOwnSites(tcw(), deps()))).toBe("failed");
  });
});

test("a moved site opens where it moved to; a missing one, a second move and no session each say so", async () => {
  answers["/api/v0/sites/notes"] = () => ({ json: { status: "redirect", redirectsTo: "https://new.tinycloud.site" } });
  answers["/api/v0/sites/new"] = () => ({ json: { status: "active", manifest: MANIFEST } });
  expect((await ready()).target).toEqual({ host: "new.tinycloud.site", path: TARGET.path });
  answers["/api/v0/sites/new"] = () => ({ json: { status: "redirect", redirectsTo: "https://notes.tinycloud.site" } });
  expect(await codeOf(ready())).toBe("unavailable");
  answers["/api/v0/sites/notes"] = () => ({ json: { status: "redirect", redirectsTo: "https://example.com" } });
  expect(await codeOf(ready())).toBe("unavailable");
  answers["/api/v0/sites/notes"] = () => ({ status: 404, json: {} });
  expect(await codeOf(ready())).toBe("not_found");
  expect(await codeOf(ready({ fetch: async () => { throw new TypeError("offline"); } }))).toBe("failed");
  expect(await codeOf(lookUpSite(tcw({ session: () => undefined }), TARGET, deps()))).toBe("signed_out");
});

test("a site gets only what it names, and only in the account's own spaces", () => {
  expect(sitePermissions(null, OWNER)).toEqual([]);
  expect(sitePermissions({ app_id: "x" } as never, OWNER)).toEqual([]);
  const other = "tinycloud:pkh:eip155:1:0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:applications";
  expect(sitePermissions({ ...MANIFEST, permissions: [{ ...MANIFEST.permissions[0], space: other }] } as never, OWNER)).toEqual([]);
});

test("the same list in another order is the same approval; one more action is not", () => {
  const a = { service: "tinycloud.kv", space: SPACE, path: "a/", actions: ["get", "put"] };
  const b = { service: "tinycloud.sql", space: SPACE, path: "b", actions: ["read"] };
  expect(permissionsFingerprint([a, b])).toBe(permissionsFingerprint([b, { ...a, actions: ["put", "get"] }]));
  expect(permissionsFingerprint([a])).not.toBe(permissionsFingerprint([{ ...a, actions: ["get", "put", "del"] }]));
});

test("permissions read as plain words", () => {
  expect(describeSitePermission({ service: "tinycloud.kv", space: SPACE, path: "notes/", actions: ["get", "put"] })).toEqual({ can: "Read and change files", where: "notes/ in your app data" });
  expect(describeSitePermission({ service: "tinycloud.kv", space: SPACE.replace("applications", "secrets"), path: "", actions: ["get", "list", "put", "del"] })).toEqual({ can: "Read, change and delete files", where: "Everything in your secrets" });
  expect(describeSitePermission({ service: "tinycloud.sql", space: SPACE.replace("applications", "work"), path: "db", actions: ["write"] })).toEqual({ can: "Change tables", where: "db in your \"work\" space" });
});

test("signing out forgets One's key for opening sites, its approval and the recent sites", async () => {
  await letOneIn();
  const launch = await ready();
  expect(rememberSite(storage, OWNER, launch)).toEqual(readRecentSites(storage, OWNER));
  expect(readRecentSites(storage, OWNER)).toEqual([{ host: TARGET.host, name: "Notes", approved: permissionsFingerprint(launch.permissions) }]);
  expect(values.size).toBe(2);
  clearAccountSignOutStorage(ROOT_DID, ADDRESS, storage, { targetAccountOnly: true });
  expect(values.size).toBe(0);
});
