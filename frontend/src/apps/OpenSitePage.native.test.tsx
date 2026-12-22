import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";

import { setNativeSessionActive } from "@/lib/openkeyNative";
import { PlatformContext } from "@/lib/platform";
import { installDom } from "@/test/dom";
import { PATHS } from "@/shell/routes";
import { OpenSitePage } from "./OpenSitePage";
import { launchDomainForOrigin, stripLaunchFragment, type SiteLaunchDeps } from "./siteLaunch";
import {
  OPEN_SITE_ERRORS,
  YOUR_SITES_ACTIVE,
  YOUR_SITES_ALL,
  YOUR_SITES_BACK,
  YOUR_SITES_CONNECT_FAILED,
  YOUR_SITES_COOKIE_BLOCKED,
  YOUR_SITES_EMPTY,
  YOUR_SITES_GRID,
  YOUR_SITES_LIST,
  YOUR_SITES_MOBILE_OPEN,
  YOUR_SITES_OPEN_BROWSER,
  YOUR_SITES_PUBLISH_PROMPT,
  YOUR_SITES_REDIRECTING,
  YOUR_SITES_SEARCH_PLACEHOLDER,
  YOUR_SITES_SHOW,
  openSiteLink,
} from "./strings";

const ADDRESS = "0xd9Fbf2af3d21311c179775f26B3557B4FDD787d4";
const manifest = (path = "notes/") => ({
  manifest_version: 1,
  app_id: "site.notes",
  name: "Notes",
  defaults: false,
  permissions: [{ service: "tinycloud.kv", path, actions: ["get"], skipPrefix: true }],
});

let restore: () => void;
let root: Root;
let host: HTMLElement;
let values: Map<string, string>;
let site: Record<string, unknown>;
let mine: () => Response;
let rootDomains: string[];
let tabs: Array<{ url: string | null; closed: boolean }>;
let tauriCalls: Array<{ cmd: string; args?: Record<string, unknown> }>;
let signError: unknown;
let deps: Partial<SiteLaunchDeps>;
let nativeMode = false;

beforeEach(() => {
  values = new Map();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  };
  restore = installDom();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  site = { status: "active", gated: false, manifest: manifest() };
  rootDomains = [];
  tabs = [];
  tauriCalls = [];
  signError = null;
  nativeMode = false;
  mine = () => Response.json({
    ok: true,
    handle: "sam",
    directoryUrl: "https://sam.tinycloud.site",
    plan: "pro",
    siteLimit: 25,
    activeSiteCount: 2,
    legacyHandles: [{ handle: "old-sam", directoryUrl: "https://old-sam.tinycloud.site" }],
    sites: [
      {
        subdomain: "notes",
        host: "notes.tinycloud.site",
        url: "https://notes.tinycloud.site",
        kind: "default",
        name: "Notes",
        description: "Daily notes app",
        status: "active",
        redirectsTo: null,
        gated: true,
        groups: [{ handle: "crew", displayName: "Roci Crew" }],
        updatedAt: "2026-12-20T12:00:00Z",
        screenshotUrl: "https://tinycloud.site/api/v1/sites/notes/screenshot",
      },
      {
        subdomain: "plain",
        host: "plain.tinycloud.site",
        url: "https://plain.tinycloud.site",
        kind: "default",
        name: "Plain",
        description: "Open static site",
        status: "active",
        redirectsTo: null,
        gated: false,
        groups: [],
        updatedAt: "2026-12-19T12:00:00Z",
        screenshotUrl: null,
      },
      {
        subdomain: "old-notes",
        host: "old-notes.tinycloud.site",
        url: "https://old-notes.tinycloud.site",
        kind: "default",
        name: "Old Notes",
        description: null,
        status: "linked",
        redirectsTo: "https://notes.tinycloud.site",
        gated: false,
        groups: [],
        updatedAt: "2026-12-18T12:00:00Z",
        screenshotUrl: null,
      },
    ],
  });
  window.open = mock(() => {
    const tab = { url: null as string | null, closed: false };
    tabs.push(tab);
    return {
      opener: window,
      get closed() { return tab.closed; },
      location: { replace: (url: string) => { tab.url = url; } },
      close: () => { tab.closed = true; },
    };
  }) as unknown as typeof window.open;
  deps = {
    storage,
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      if (path === "/api/v1/launch/root") {
        const { rootDid, launcherDid, domain } = JSON.parse(String(init!.body)) as { rootDid: string; launcherDid: string; domain: string };
        rootDomains.push(domain);
        return Response.json({
          message: `${domain} wants you to sign in\nURI: ${launcherDid}`,
          rootDid,
          launcherDid,
          domain,
          nonce: "n",
          issuedAt: "",
          expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
        });
      }
      if (path === "/api/v1/launch/sites") return mine();
      if (path === "/api/v1/launch") return Response.json({ manifest: null, gate: { challengeId: "c", nonce: "n", policyCid: "p" } });
      return Response.json(site);
    },
    signRoot: async () => {
      if (signError) throw signError;
      return "0xsigned";
    },
    stepUp: async () => true,
  };
});

afterEach(async () => {
  delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  setNativeSessionActive(false);
  window.localStorage.removeItem("xyz.tinycloud.tinychat:auth-kind");
  await act(async () => root.unmount());
  restore();
});

const tcw = {
  hosts: ["https://node.tinycloud.xyz"],
  session: () => ({ address: ADDRESS, chainId: 1 }),
  hasPermissions: () => true,
  delegateTo: async (_audience: string, entries: Array<{ space: string }>) => ({
    prompted: false,
    delegation: {
      cid: "cid",
      spaceId: entries[0]!.space,
      expiry: new Date(Date.now() + 3_600_000),
      delegationHeader: { Authorization: "x" },
      delegateDID: "",
      path: "",
      actions: [],
      ownerAddress: ADDRESS,
      chainId: 1,
    },
  }),
} as unknown as TinyCloudWeb;

const settle = async () => { for (let i = 0; i < 12; i++) await act(async () => { await Bun.sleep(1); }); };
const mount = async (platform = "web", query = "") => {
  if (nativeMode) {
    setNativeSessionActive(true);
    window.localStorage.setItem("xyz.tinycloud.tinychat:auth-kind", "native");
  }
  await act(async () => root.render(
    <PlatformContext.Provider value={platform as "web"}>
      <MemoryRouter initialEntries={[`${PATHS.sites}${query}`]}>
        <OpenSitePage tcw={tcw} deps={deps} />
      </MemoryRouter>
    </PlatformContext.Provider>,
  ));
  await settle();
};
const buttonByText = (label: string) => [...host.querySelectorAll("button")].find((node) => node.textContent?.includes(label));
const buttonByLabel = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const press = async (el: HTMLElement | null | undefined) => {
  if (!el) throw new Error("button not found");
  await act(async () => { el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); });
  await settle();
};

test("launchDomainForOrigin maps web and Tauri origins accurately", () => {
  expect(launchDomainForOrigin("https://tinycloud.one")).toBe("tinycloud.one");
  expect(launchDomainForOrigin("tauri://localhost")).toBe("localhost");
  expect(launchDomainForOrigin("http://localhost:5186")).toBe("localhost");
  expect(launchDomainForOrigin("http://tauri.localhost")).toBe("tauri.localhost");
  expect(stripLaunchFragment("https://notes.tinycloud.site/#tc-launch=abc")).toBe("https://notes.tinycloud.site/");
  expect(stripLaunchFragment("https://notes.tinycloud.site/#section")).toBe("https://notes.tinycloud.site/#section");
});

test("renders full dashboard overview, filters, search, and grid/list persistence", async () => {
  deps = { ...deps, domain: "tinycloud.one" };
  await mount("web");
  await press(buttonByText(YOUR_SITES_SHOW));
  expect(rootDomains).toEqual(["tinycloud.one"]);
  expect(host.textContent).toContain("sam");
  expect(host.textContent).toContain("sam.tinycloud.site");
  expect(host.textContent).toContain("old-sam.tinycloud.site");
  expect(host.textContent).toContain("2 of 25 sites");
  expect(host.textContent).toContain("pro");
  expect(host.textContent).toContain("Roci Crew (@crew)");

  // Default Active filter hides linked sites until All is selected.
  expect(host.textContent).toContain("Notes");
  expect(host.textContent).toContain("Plain");
  expect(host.textContent).not.toContain("Old Notes");

  await press(buttonByText(YOUR_SITES_ALL));
  expect(host.textContent).toContain("Old Notes");
  expect(host.textContent).toContain(YOUR_SITES_REDIRECTING);

  await press(buttonByText(YOUR_SITES_ACTIVE));
  expect(host.textContent).not.toContain("Old Notes");

  // Search narrows displayed cards (call React's onChange handler directly so it works regardless of test file load order).
  const search = host.querySelector<HTMLInputElement>(`input[placeholder="${YOUR_SITES_SEARCH_PLACEHOLDER}"]`)!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
    if (!setter) throw new Error("DOM input setter is missing");
    setter.call(search, "plain");
    const reactProps = Object.entries(search).find(([key]) => key.startsWith("__reactProps$"))?.[1] as { onChange?: (event: unknown) => void } | undefined;
    if (reactProps?.onChange) {
      reactProps.onChange({ target: search, currentTarget: search });
    } else {
      search.dispatchEvent(new window.Event("input", { bubbles: true }));
    }
  });
  await settle();
  expect(search.value).toBe("plain");
  expect(host.textContent).toContain("Plain");
  expect(host.textContent).not.toContain("Notes");

  // Toggle Grid -> List persists in storage.
  expect(host.querySelector('[data-testid="sites-collection"]')?.getAttribute("data-view")).toBe("grid");
  await press(buttonByText(YOUR_SITES_LIST));
  expect(host.querySelector('[data-testid="sites-collection"]')?.getAttribute("data-view")).toBe("list");
  expect(values.get("tinychat:sites-view:v1")).toBe("list");
  await press(buttonByText(YOUR_SITES_GRID));
  expect(values.get("tinychat:sites-view:v1")).toBe("grid");
});

test("clicking a site opens SiteViewer iframe natively and handles cookie-blocked fallback", async () => {
  await mount("web");
  await press(buttonByText(YOUR_SITES_SHOW));
  site = { status: "active", gated: true };
  await press(buttonByLabel("Open Notes"));
  await settle();

  const iframe = host.querySelector<HTMLIFrameElement>('[data-testid="site-viewer-iframe"]');
  expect(iframe).not.toBeNull();
  expect(iframe!.getAttribute("src")).toContain("https://notes.tinycloud.site/#tc-launch=");
  expect(tabs).toEqual([]);

  // Spoofed origin is ignored.
  await act(async () => {
    window.dispatchEvent(new window.MessageEvent("message", {
      origin: "https://evil.example",
      data: { type: "tinycloud:site:frame-cookie-blocked", site: "notes.tinycloud.site" },
    }));
  });
  expect(host.querySelector('[data-testid="site-viewer-cookie-blocked"]')).toBeNull();

  // Matching site origin shows fallback and lets user open externally with a fresh launch link.
  await act(async () => {
    window.dispatchEvent(new window.MessageEvent("message", {
      origin: "https://notes.tinycloud.site",
      data: { type: "tinycloud:site:frame-cookie-blocked", site: "notes.tinycloud.site" },
    }));
  });
  expect(host.textContent).toContain(YOUR_SITES_COOKIE_BLOCKED);
  await press(buttonByText(openSiteLink("notes.tinycloud.site")));
  expect(tabs.filter((tab) => !tab.closed).map((tab) => tab.url)).toEqual([
    expect.stringContaining("https://notes.tinycloud.site/#tc-launch="),
  ]);

  await press(buttonByLabel(YOUR_SITES_BACK));
  expect(host.querySelector('[data-testid="site-viewer"]')).toBeNull();
  expect(host.textContent).toContain("Notes");
});

test("desktop Tauri opens sites in child WebView and sends domain localhost when requested", async () => {
  (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {
    invoke: async (cmd: string, args?: Record<string, unknown>) => {
      tauriCalls.push({ cmd, args });
      return undefined;
    },
  };
  deps = { ...deps, domain: "localhost" };
  await mount("tauri");
  await press(buttonByText(YOUR_SITES_SHOW));
  expect(rootDomains).toEqual(["localhost"]);

  site = { status: "active", gated: true };
  await press(buttonByLabel("Open Notes"));
  const container = host.querySelector<HTMLElement>('[data-testid="site-viewer-tauri"]');
  expect(container).not.toBeNull();
  Object.defineProperty(container!, "getBoundingClientRect", {
    value: () => ({ left: 0, top: 48, width: 1000, height: 700, right: 1000, bottom: 748, x: 0, y: 48, toJSON: () => ({}) }),
  });
  window.dispatchEvent(new Event("resize"));
  await settle();

  const openCall = tauriCalls.find((call) => call.cmd === "in_app_webview_open");
  expect(openCall).toBeDefined();
  expect(String(openCall!.args?.url)).toContain("https://notes.tinycloud.site/#tc-launch=");
  expect(tabs).toEqual([]);

  await press(buttonByLabel(YOUR_SITES_BACK));
  expect(tauriCalls.some((call) => call.cmd === "in_app_webview_close")).toBe(true);
});

test("external browser icon button opens in browser tab without entering SiteViewer", async () => {
  await mount("web");
  await press(buttonByText(YOUR_SITES_SHOW));
  site = { status: "active", gated: true };
  await press(buttonByLabel(`${YOUR_SITES_OPEN_BROWSER}: Notes`));
  expect(host.querySelector('[data-testid="site-viewer"]')).toBeNull();
  expect(tabs.filter((tab) => !tab.closed).map((tab) => tab.url)).toEqual([
    expect.stringContaining("https://notes.tinycloud.site/#tc-launch="),
  ]);
});

test("empty state includes agent publishing prompt and connect failure uses contextual error text", async () => {
  mine = () => Response.json({ ok: true, sites: [] });
  await mount("web");
  signError = new Error("network down");
  await press(buttonByText(YOUR_SITES_SHOW));
  expect(host.querySelector('[role="alert"]')!.textContent).toBe(YOUR_SITES_CONNECT_FAILED);
  expect(host.querySelector('[role="alert"]')!.textContent).not.toBe(OPEN_SITE_ERRORS.failed);

  signError = null;
  await press(buttonByText(YOUR_SITES_SHOW));
  expect(host.textContent).toContain(YOUR_SITES_EMPTY);
  expect(host.textContent).toContain(YOUR_SITES_PUBLISH_PROMPT);
});

test("mobile native session shows Open tinycloud.site dashboard card", async () => {
  nativeMode = true;
  await mount("ios");
  expect(buttonByText(YOUR_SITES_MOBILE_OPEN)).toBeDefined();
});

test("handle directory link opens directly without calling /api/v0/sites/<handle>", async () => {
  const seenPaths: string[] = [];
  const baseFetch = deps.fetch!;
  deps = {
    ...deps,
    domain: "tinycloud.one",
    fetch: async (url, init) => {
      seenPaths.push(new URL(url).pathname);
      return baseFetch(url, init);
    },
  };
  await mount("web");
  await press(buttonByText(YOUR_SITES_SHOW));
  await press(buttonByText("sam.tinycloud.site"));
  expect(seenPaths).not.toContain("/api/v0/sites/sam");
  expect(tabs.filter((tab) => !tab.closed).map((tab) => tab.url)).toEqual(["https://sam.tinycloud.site/"]);
});
