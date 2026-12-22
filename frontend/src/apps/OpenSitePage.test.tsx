import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";

import { installDom } from "@/test/dom";
import { PATHS } from "@/shell/routes";
import { OpenSitePage } from "./OpenSitePage";
import type { SiteLaunchDeps } from "./siteLaunch";
import { YOUR_SITES_EMPTY, YOUR_SITES_FAILED, YOUR_SITES_LABEL, YOUR_SITES_PRIVATE, YOUR_SITES_RETRY, YOUR_SITES_SHOW, OPEN_SITE_ALLOW, OPEN_SITE_ASKS_OPENKEY, OPEN_SITE_ERRORS, OPEN_SITE_OPEN, OPEN_SITE_READY, OPEN_SITE_RECENT, OPEN_SITE_SIGNED_OUT, OPEN_SITE_SOMEONE_ELSES, openSiteLink } from "./strings";

const ADDRESS = "0xd9Fbf2af3d21311c179775f26B3557B4FDD787d4";
const manifest = (path = "notes/") => ({ manifest_version: 1, app_id: "site.notes", name: "Notes", defaults: false, permissions: [{ service: "tinycloud.kv", path, actions: ["get"], skipPrefix: true }] });

let restore: () => void;
let root: Root;
let host: HTMLElement;
let site: Record<string, unknown>;
let held: boolean;
let tabs: Array<{ url: string | null; closed: boolean }>;
let blockTabs: boolean;
let deps: Partial<SiteLaunchDeps>;
let stepUps: number;
let mine: () => Response;
let signs: number;

beforeEach(() => {
  const values = new Map<string, string>();
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
  restore = installDom();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  site = { status: "active", gated: false, manifest: manifest() };
  held = true;
  stepUps = 0;
  signs = 0;
  mine = () => Response.json({ ok: true, sites: [] });
  tabs = [];
  blockTabs = false;
  window.open = mock(() => {
    if (blockTabs) return null;
    const tab = { url: null as string | null, closed: false };
    tabs.push(tab);
    return { opener: window, get closed() { return tab.closed; }, location: { replace: (url: string) => { tab.url = url; } }, close: () => { tab.closed = true; } };
  }) as unknown as typeof window.open;
  deps = {
    storage,
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      if (path === "/api/v1/launch/root") {
        const { rootDid, launcherDid, domain } = JSON.parse(String(init!.body)) as { rootDid: string; launcherDid: string; domain?: string };
        return Response.json({ message: `for ${launcherDid}`, rootDid, launcherDid, domain: domain ?? "tinycloud.one", nonce: "n", issuedAt: "", expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString() });
      }
      if (path === "/api/v1/launch/sites") return mine();
      if (path === "/api/v1/launch") return Response.json({ manifest: null, gate: { challengeId: "c", nonce: "n", policyCid: "p" } });
      return Response.json(site);
    },
    signRoot: async () => { signs++; return "0xsigned"; },
    stepUp: async () => { stepUps++; held = true; return true; },
  };
});
afterEach(async () => {
  await act(async () => root.unmount());
  restore();
});

const tcw = {
  hosts: ["https://node.tinycloud.xyz"],
  session: () => ({ address: ADDRESS, chainId: 1 }),
  hasPermissions: () => held,
  delegateTo: async (_audience: string, entries: Array<{ space: string }>) => ({
    prompted: false,
    delegation: { cid: "cid", spaceId: entries[0]!.space, expiry: new Date(Date.now() + 3_600_000), delegationHeader: { Authorization: "x" }, delegateDID: "", path: "", actions: [], ownerAddress: ADDRESS, chainId: 1 },
  }),
} as unknown as TinyCloudWeb;

const settle = async () => { for (let i = 0; i < 10; i++) await act(async () => { await Bun.sleep(1); }); };
const mount = async (query = "", client: TinyCloudWeb | null = tcw) => {
  await act(async () => root.render(<MemoryRouter initialEntries={[`${PATHS.sites}${query}`]}><OpenSitePage tcw={client} deps={deps} /></MemoryRouter>));
  await settle();
};
const button = (label: string) => [...host.querySelectorAll("button")].find((node) => node.textContent?.includes(label) || node.getAttribute("aria-label") === label);
const press = async (label: string) => {
  await act(async () => { button(label)!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); });
  await settle();
};
const submit = async () => {
  await act(async () => { host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  await settle();
};
const opened = () => tabs.filter((tab) => !tab.closed).map((tab) => tab.url);
const framed = () => host.querySelector<HTMLIFrameElement>('[data-testid="site-viewer-iframe"]')?.getAttribute("src") ?? null;

test("a link to the page shows what the site will get and opens nothing until the click", async () => {
  await mount("?site=notes.tinycloud.site/day");
  expect(host.textContent).toContain("Read files");
  expect(host.textContent).toContain("notes/ in your app data");
  expect(host.textContent).not.toContain(OPEN_SITE_ASKS_OPENKEY);
  expect(framed()).toBeNull();
  expect(tabs).toEqual([]);
  await press(OPEN_SITE_OPEN);
  expect(framed()).toContain("https://notes.tinycloud.site/day#tc-launch=");
  expect(tabs).toEqual([]);
  expect(stepUps).toBe(0);
});

test("a site opened before opens with one click; one that now asks for more shows the list first", async () => {
  await mount("?site=notes");
  await press(OPEN_SITE_OPEN);
  expect(framed()).toContain("#tc-launch=");
  await press("Back to Your sites");
  expect(host.querySelector(`[aria-label="${OPEN_SITE_RECENT}"]`)!.textContent).toContain("notes.tinycloud.site");
  tabs = [];
  await press("Notes");
  expect(framed()).toContain("#tc-launch=");
  await press("Back to Your sites");
  tabs = [];
  site = { ...site, manifest: manifest("") };
  await press("Notes");
  expect(framed()).toBeNull();
  expect(host.textContent).toContain("Everything in your app data");
});

test("a site that needs nothing opens straight from its address", async () => {
  site = { status: "active", gated: false, manifest: null };
  await mount("?site=notes");
  expect(framed()).toBeNull();
  await submit();
  expect(framed()).toBe("https://notes.tinycloud.site/");
  expect(tabs).toEqual([]);
});

test("OpenKey comes before the viewer; a no shows why and opens nothing", async () => {
  held = false;
  deps.stepUp = async () => { expect(tabs).toEqual([]); stepUps++; return false; };
  await mount("?site=notes");
  expect(host.textContent).toContain(OPEN_SITE_ASKS_OPENKEY);
  await press(OPEN_SITE_OPEN);
  expect(stepUps).toBe(1);
  expect(host.querySelector('[role="alert"]')!.textContent).toBe(OPEN_SITE_ERRORS.declined);
  expect(framed()).toBeNull();
  expect(opened()).toEqual([]);
  expect(button(OPEN_SITE_OPEN)).toBeDefined();
});

test("a private site offers both ways in; letting One open it goes straight through", async () => {
  site = { status: "active", gated: true };
  await mount("?site=notes");
  expect(button(OPEN_SITE_SOMEONE_ELSES)).toBeDefined();
  await press(OPEN_SITE_ALLOW);
  expect(framed()).toContain("https://notes.tinycloud.site/#tc-launch=");
});

test("a private site opened normally gets no key", async () => {
  site = { status: "active", gated: true };
  await mount("?site=notes");
  await press(OPEN_SITE_SOMEONE_ELSES);
  expect(opened()).toEqual(["https://notes.tinycloud.site/"]);
});

test("a tab the browser refuses becomes a button that opens the same address", async () => {
  blockTabs = true;
  await mount("?site=notes");
  await press("Open in browser");
  expect(host.textContent).toContain(OPEN_SITE_READY);
  blockTabs = false;
  await press(openSiteLink("notes.tinycloud.site"));
  expect(opened()).toEqual([expect.stringContaining("#tc-launch=")]);
});

test("an address that isn't a site, and no session, each say what to do", async () => {
  await mount();
  await submit();
  expect(host.querySelector('[role="alert"]')!.textContent).toBe(OPEN_SITE_ERRORS.address);
  await mount("", null);
  expect(host.textContent).toContain(OPEN_SITE_SIGNED_OUT);
  expect(host.querySelector("form")).toBeNull();
});

const OWN = [
  { host: "notes.tinycloud.site", name: "Notes", description: null, gated: true, screenshotUrl: "https://tinycloud.site/api/v1/sites/notes/screenshot" },
  { host: "plain.tinycloud.site", name: "Plain", description: null, gated: false, screenshotUrl: null },
];
const remount = async () => {
  await act(async () => root.unmount());
  root = createRoot(host);
  await mount();
};
const yours = () => host.querySelector(`[aria-label="${YOUR_SITES_LABEL}"]`);

test("Your sites asks once in OpenKey, then lists the account's sites, and one click opens a site signed in", async () => {
  mine = () => Response.json({ ok: true, sites: OWN });
  await mount();
  expect(yours()!.textContent).not.toContain("Notes");
  await press(YOUR_SITES_SHOW);
  expect(signs).toBe(1);
  expect(yours()!.textContent).toContain("Notes");
  expect(yours()!.textContent).toContain("Plain");
  expect(yours()!.textContent).toContain(YOUR_SITES_PRIVATE);
  expect(yours()!.querySelector("img")!.getAttribute("src")).toBe(OWN[0]!.screenshotUrl);
  site = { status: "active", gated: true };
  await press("Notes");
  expect(framed()).toContain("https://notes.tinycloud.site/#tc-launch=");
  expect(signs).toBe(1);
  await press("Back to Your sites");
  // Recent leaves out the account's own sites: they're listed above.
  expect(host.querySelector(`[aria-label="${OPEN_SITE_RECENT}"]`)).toBeNull();
  // Back on the page later, the list loads without asking again.
  await remount();
  expect(yours()!.textContent).toContain("Notes");
  expect(button(YOUR_SITES_SHOW)).toBeUndefined();
});

test("letting One into a private site also lists the account's sites", async () => {
  mine = () => Response.json({ ok: true, sites: OWN });
  site = { status: "active", gated: true };
  await mount("?site=notes");
  await press(OPEN_SITE_ALLOW);
  expect(signs).toBe(1);
  await press("Back to Your sites");
  expect(yours()!.textContent).toContain("Plain");
});

test("no sites says where they come from; a failed load can be tried again", async () => {
  await mount();
  await press(YOUR_SITES_SHOW);
  expect(yours()!.textContent).toContain(YOUR_SITES_EMPTY);
  mine = () => Response.json({ error: "internal" }, { status: 500 });
  await remount();
  expect(yours()!.textContent).toContain(YOUR_SITES_FAILED);
  mine = () => Response.json({ ok: true, sites: OWN });
  await press(YOUR_SITES_RETRY);
  expect(yours()!.textContent).toContain("Notes");
});
