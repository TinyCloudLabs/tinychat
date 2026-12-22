// `/chat/apps/sites`, Your sites: renders the account's full tinycloud.site dashboard inside TinyCloud One
// and opens sites natively inside the app (child WebView on desktop, iframe on web/mobile).
// One approval in OpenKey lets One list and open the account's sites for 30 days.
// `?site=<address>` (the Feed's link sheet) fills the address in and looks it up; opening is always a click.
import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { useSearchParams } from "react-router-dom";
import {
  CheckIcon,
  CopyIcon,
  ExternalLinkIcon,
  GlobeIcon,
  LayoutGridIcon,
  ListIcon,
  Loader2Icon,
  LockIcon,
  RefreshCwIcon,
  SearchIcon,
} from "lucide-react";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";

import { Button } from "@/components/ui/button";
import { nativeBrowser, openExternalInTauri } from "@/feed/inAppLink";
import { requestBrowserOpen } from "@/lib/browserOpen";
import { openKeyFailureOf } from "@/lib/authErrors";
import { isOwnerDecline } from "@/lib/openKeySigner";
import { isNativeOpenKeySession } from "@/lib/openkeyNative";
import { PlatformContext } from "@/lib/platform";
import { cn } from "@/lib/utils";
import { PAGE_COLUMN, PageHeader } from "@/shell/PageHeader";
import { siteTargetOf, siteUrl, type SiteTarget } from "./siteAddress";
import {
  allowOwnSites,
  finishLaunch,
  listOwnSites,
  lookUpSite,
  permissionsFingerprint,
  readRecentSites,
  rememberSite,
  SiteLaunchError,
  type OwnSite,
  type OwnSitesOverview,
  type PreparedLaunch,
  type PreparedRoot,
  type RecentSite,
  type SiteLaunchDeps,
  type SiteLookup,
} from "./siteLaunch";
import { SiteViewer } from "./SiteViewer";
import { openKeyOwnerSigner, stepUpForApp } from "./stepUp";
import {
  COPIED,
  COPY_FAILED,
  COPY_PROMPT,
  describeSitePermission,
  OPEN_SITE_ADDRESS,
  OPEN_SITE_ALLOW,
  OPEN_SITE_ASKS_OPENKEY,
  OPEN_SITE_CONTINUE,
  OPEN_SITE_ERRORS,
  OPEN_SITE_FOR_A_DAY,
  OPEN_SITE_LEAD,
  OPEN_SITE_LOOKING,
  OPEN_SITE_NOT_YOURS,
  OPEN_SITE_OPEN,
  OPEN_SITE_OPENING,
  OPEN_SITE_PLACEHOLDER,
  OPEN_SITE_POPUP_BLOCKED,
  OPEN_SITE_PRIVATE,
  OPEN_SITE_READY,
  OPEN_SITE_RECENT,
  OPEN_SITE_SIGNED_OUT,
  OPEN_SITE_SOMEONE_ELSES,
  OPEN_SITE_TITLE,
  openSiteLink,
  openSiteWants,
  YOUR_SITES_ACTIVE,
  YOUR_SITES_ALL,
  YOUR_SITES_ASK,
  YOUR_SITES_CLAIM,
  YOUR_SITES_CONNECT_FAILED,
  YOUR_SITES_EMPTY,
  YOUR_SITES_FAILED,
  YOUR_SITES_GRID,
  YOUR_SITES_LABEL,
  YOUR_SITES_LIST,
  YOUR_SITES_LOADING,
  YOUR_SITES_MANAGE,
  YOUR_SITES_MOBILE_LEAD,
  YOUR_SITES_MOBILE_OPEN,
  YOUR_SITES_OPEN_BROWSER,
  YOUR_SITES_PRIVATE,
  YOUR_SITES_PUBLISH_PROMPT,
  YOUR_SITES_REDIRECTING,
  YOUR_SITES_REFRESH,
  YOUR_SITES_RETRY,
  YOUR_SITES_SEARCH_PLACEHOLDER,
  YOUR_SITES_SHOW,
} from "./strings";

const DASHBOARD_URL = "https://tinycloud.site/dashboard";
const SITES_VIEW_STORAGE_KEY = "tinychat:sites-view:v1";

type SitesViewMode = "grid" | "list";
type SitesFilter = "active" | "all";

type View =
  | { kind: "idle" }
  | { kind: "busy"; label: string }
  | { kind: "review"; launch: PreparedLaunch }
  | { kind: "ask"; lookup: Extract<SiteLookup, { kind: "ask" }> }
  /** Ready to open in a browser tab when requested explicitly or when a native viewer isn't used. */
  | { kind: "link"; host: string; url: string; note: string };

/** The account's own sites: loading, listed with dashboard overview metadata, approval needed, or failed. */
type Mine =
  | { kind: "loading" }
  | { kind: "sites"; sites: OwnSite[]; overview: OwnSitesOverview }
  | { kind: "ask"; root: PreparedRoot }
  | { kind: "failed" };

interface ActiveSite {
  title: string;
  target: SiteTarget;
  url: string;
  cleanUrl: string;
  gated: boolean;
  /** Re-minted on reload (desktop) or when opening externally so launch credentials stay fresh. */
  recent?: RecentSite;
}

/** Where an external site opens. `go` is false when the browser refused the tab. */
interface Opener {
  go(url: string): boolean | Promise<boolean>;
  close(): void;
}

/** A browser tab opened on the click itself, so it isn't blocked while the site is being prepared. */
function openTab(): Opener {
  const tab = window.open("", "_blank");
  if (tab) tab.opener = null;
  return {
    go: (url) => {
      if (!tab || tab.closed) return false;
      tab.location.replace(url);
      return true;
    },
    close: () => tab?.close(),
  };
}

function openerFor(platform: string): Opener {
  if (platform === "tauri") return { go: (url) => openExternalInTauri(url) ?? false, close: () => {} };
  if (platform === "web") return openTab();
  return { go: (url) => requestBrowserOpen(url, () => nativeBrowser.open(url)), close: () => {} };
}

function readStoredViewMode(storage: Pick<Storage, "getItem">): SitesViewMode {
  try {
    return storage.getItem(SITES_VIEW_STORAGE_KEY) === "list" ? "list" : "grid";
  } catch {
    return "grid";
  }
}

function writeStoredViewMode(storage: Pick<Storage, "setItem">, mode: SitesViewMode): void {
  try {
    storage.setItem(SITES_VIEW_STORAGE_KEY, mode);
  } catch {
    // Ignore storage write failures in restricted browsing contexts.
  }
}

function failureLine(error: unknown, fallback: string = OPEN_SITE_ERRORS.failed): string {
  if (error instanceof SiteLaunchError) {
    return error.code === "failed" ? fallback : OPEN_SITE_ERRORS[error.code];
  }
  if (isOwnerDecline(error)) return OPEN_SITE_ERRORS.declined;
  return openKeyFailureOf(error).kind === "popup-blocked" ? OPEN_SITE_POPUP_BLOCKED : fallback;
}

function formatSiteDate(iso: string | null): string | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return null;
  try {
    return new Date(parsed).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  } catch {
    return null;
  }
}

function safeTargetForUrl(rawUrl: string, fallbackHost: string): SiteTarget {
  return siteTargetOf(rawUrl) ?? { host: fallbackHost, path: "/" };
}

export interface OpenSitePageProps {
  tcw: TinyCloudWeb | null;
  /** Tests stand in for the network, OpenKey and the clock. */
  deps?: Partial<SiteLaunchDeps>;
}

export function OpenSitePage({ tcw, deps }: OpenSitePageProps) {
  const session = tcw?.session();
  if (!tcw || !session) {
    return (
      <div className="relative h-full overflow-y-auto" data-scroll-root>
        <PageHeader title={OPEN_SITE_TITLE} className={PAGE_COLUMN} />
        <div className={`${PAGE_COLUMN} flex flex-col gap-4 pb-[max(1.5rem,env(safe-area-inset-bottom))]`}>
          <p className="text-body text-muted-foreground">{OPEN_SITE_LEAD}</p>
          <p className="text-body text-foreground">{OPEN_SITE_SIGNED_OUT}</p>
        </div>
      </div>
    );
  }
  return (
    <OpenSite
      key={`${session.chainId}:${session.address}`}
      tcw={tcw}
      owner={{ address: session.address, chainId: session.chainId }}
      deps={deps}
    />
  );
}

function OpenSite({
  tcw,
  owner,
  deps: overrides,
}: {
  tcw: TinyCloudWeb;
  owner: { address: string; chainId: number };
  deps?: Partial<SiteLaunchDeps>;
}) {
  const platform = useContext(PlatformContext);
  const inputId = useId();
  const [params] = useSearchParams();
  const asked = params.get("site") ?? "";
  const [address, setAddress] = useState(asked);
  const [view, setView] = useState<View>({ kind: "idle" });
  const [error, setError] = useState<string | null>(null);
  const [activeSite, setActiveSite] = useState<ActiveSite | null>(null);
  const [reopeningExternal, setReopeningExternal] = useState(false);

  const deps = useMemo<SiteLaunchDeps>(() => ({
    fetch: (url, init) => fetch(url, init),
    storage: window.localStorage,
    now: () => Date.now(),
    signRoot: openKeyOwnerSigner(tcw),
    stepUp: (permissions) => stepUpForApp(tcw, permissions),
    ...overrides,
  }), [tcw, overrides]);

  const [recent, setRecent] = useState<RecentSite[]>(() => readRecentSites(deps.storage, owner));
  const [mine, setMine] = useState<Mine>({ kind: "loading" });
  const [searchTerm, setSearchTerm] = useState("");
  const [statusFilter, setStatusFilter] = useState<SitesFilter>("active");
  const [viewMode, setViewMode] = useState<SitesViewMode>(() => readStoredViewMode(deps.storage));

  /** Only the latest start may change the screen or open a site. */
  const run = useRef(0);
  /** Only the latest load may change the list. */
  const listRun = useRef(0);
  useEffect(() => () => {
    run.current++;
    listRun.current++;
  }, []);

  const loadMine = useCallback(async () => {
    const mineNow = ++listRun.current;
    setMine({ kind: "loading" });
    try {
      const listed = await listOwnSites(tcw, deps);
      if (listRun.current === mineNow) setMine(listed);
    } catch {
      if (listRun.current === mineNow) setMine({ kind: "failed" });
    }
  }, [tcw, deps]);

  const start = useCallback((label: string) => {
    const mineNow = ++run.current;
    setError(null);
    setView({ kind: "busy", label });
    return () => run.current === mineNow;
  }, []);

  const fail = useCallback((cause: unknown, back: View = { kind: "idle" }, fallback?: string) => {
    setError(failureLine(cause, fallback));
    setView(back);
  }, []);

  /** Opens a URL externally (system browser / new tab / in-app browser). */
  const showExternal = useCallback(async (url: string, host: string, opener: Opener) => {
    const current = start(OPEN_SITE_OPENING);
    const opened = await opener.go(url);
    if (current()) setView(opened ? { kind: "idle" } : { kind: "link", host, url, note: OPEN_SITE_READY });
  }, [start]);

  /** Opens a site natively inside `SiteViewer` instead of leaving TinyCloud One. */
  const openNatively = useCallback((next: ActiveSite) => {
    setError(null);
    setView({ kind: "idle" });
    setActiveSite(next);
  }, []);

  const finish = useCallback(async (
    launch: PreparedLaunch,
    current: () => boolean,
    mode: "native" | "external",
    opener?: Opener,
    preferredTitle?: string,
  ) => {
    try {
      const url = await finishLaunch(tcw, launch, deps);
      if (!current()) return opener?.close();
      const updatedRecent = rememberSite(deps.storage, owner, launch);
      setRecent(updatedRecent);
      const savedEntry = updatedRecent.find((item) => item.host === launch.target.host);
      if (mode === "external") {
        await showExternal(url, launch.target.host, opener ?? openerFor(platform));
        return;
      }
      const displayTitle = launch.name === launch.target.host && preferredTitle?.trim()
        ? preferredTitle.trim()
        : launch.name;
      openNatively({
        title: displayTitle,
        target: launch.target,
        url,
        cleanUrl: siteUrl(launch.target),
        gated: launch.gated,
        recent: savedEntry,
      });
    } catch (cause) {
      opener?.close();
      if (!current()) return;
      if (cause instanceof SiteLaunchError && cause.code === "changed") {
        const again = await lookUpSite(tcw, launch.target, deps).catch(() => null);
        if (!current()) return;
        return fail(cause, again?.kind === "ready" ? { kind: "review", launch: again.launch } : { kind: "idle" });
      }
      fail(cause, { kind: "review", launch });
    }
  }, [tcw, deps, owner, platform, showExternal, openNatively, fail]);

  /** `click`: the person asked to open it, so a site that needs nothing, or only what it had before, opens. */
  const lookUp = useCallback(async (
    target: SiteTarget,
    click: boolean,
    approved?: string,
    mode: "native" | "external" = "native",
    opener?: Opener,
    preferredTitle?: string,
  ) => {
    const current = start(OPEN_SITE_LOOKING);
    try {
      const lookup = await lookUpSite(tcw, target, deps);
      if (!current()) return opener?.close();
      if (lookup.kind === "ready") {
        const { launch } = lookup;
        const { permissions } = launch;
        const known = permissions.length === 0 || permissionsFingerprint(permissions) === approved;
        if (click && known && (permissions.length === 0 || tcw.hasPermissions(permissions))) {
          setView({ kind: "busy", label: OPEN_SITE_OPENING });
          return await finish(launch, current, mode, opener, preferredTitle);
        }
        opener?.close();
        return setView({ kind: "review", launch });
      }
      opener?.close();
      if (lookup.kind === "ask") return setView({ kind: "ask", lookup });
      setView({ kind: "link", host: target.host, url: lookup.url, note: OPEN_SITE_NOT_YOURS });
    } catch (cause) {
      opener?.close();
      if (current()) fail(cause);
    }
  }, [tcw, deps, start, finish, fail]);

  // The phone app's session can't sign OpenKey EIP-191 messages, so it opens the dashboard and private sites via the in-app browser.
  const signs = !isNativeOpenKeySession();
  useEffect(() => {
    if (signs) void loadMine();
  }, [signs, loadMine]);

  const openNativeMobile = useCallback(async (target: SiteTarget, title?: string) => {
    const current = start(OPEN_SITE_LOOKING);
    try {
      const { status, json } = await deps.fetch(`https://tinycloud.site/api/v0/sites/${encodeURIComponent(target.host.split(".")[0]!)}`, {
        headers: { Accept: "application/json" },
      }).then(async (res) => ({ status: res.status, json: (await res.json().catch(() => ({}))) as { status?: string; gated?: boolean; redirectsTo?: string | null; manifest?: { name?: string } | null } }));
      if (!current()) return;
      if (status === 404) return fail(new SiteLaunchError("not_found"));
      if (status !== 200) return fail(new SiteLaunchError("failed"));
      if (json.status === "redirect" && json.redirectsTo) {
        const moved = siteTargetOf(json.redirectsTo);
        if (!moved) return fail(new SiteLaunchError("unavailable"));
        return await openNativeMobile({ host: moved.host, path: target.path }, title);
      }
      if (json.status !== "active") return fail(new SiteLaunchError("unavailable"));
      const resolvedUrl = siteUrl(target);
      if (json.gated) {
        await showExternal(resolvedUrl, target.host, openerFor(platform));
        return;
      }
      const resolvedTitle = title || (typeof json.manifest?.name === "string" && json.manifest.name.trim() !== "" ? json.manifest.name.trim() : target.host);
      openNatively({ title: resolvedTitle, target, url: resolvedUrl, cleanUrl: resolvedUrl, gated: false });
    } catch {
      if (current()) fail(new SiteLaunchError("failed"));
    }
  }, [deps, start, fail, showExternal, openNatively, platform]);

  const open = (target: SiteTarget, site?: RecentSite, mode: "native" | "external" = "native", preferredTitle?: string) => {
    const fallbackTitle = preferredTitle ?? site?.name;
    if (!signs) {
      if (mode === "external") {
        void showExternal(siteUrl(target), target.host, openerFor(platform));
        return;
      }
      void openNativeMobile(target, fallbackTitle);
      return;
    }
    const opener = mode === "external" && site ? openerFor(platform) : undefined;
    void lookUp(target, true, site?.approved, mode, opener, fallbackTitle);
  };

  useEffect(() => {
    if (asked === "") return;
    setAddress(asked);
    const target = siteTargetOf(asked);
    if (target && signs) void lookUp(target, false);
    // Once per address: `lookUp` changes with the page's own state.
  }, [asked]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const target = siteTargetOf(address);
    if (!target) {
      run.current++;
      setView({ kind: "idle" });
      return setError(OPEN_SITE_ERRORS.address);
    }
    open(target, recent.find((site) => site.host === target.host), "native");
  };

  const allow = async (lookup: Extract<SiteLookup, { kind: "ask" }>) => {
    const current = start(OPEN_SITE_OPENING);
    try {
      await allowOwnSites(tcw, lookup.root, deps);
      void loadMine();
      if (current()) await lookUp(lookup.target, true, recent.find((site) => site.host === lookup.target.host)?.approved, "native");
    } catch (cause) {
      if (current()) fail(cause, { kind: "ask", lookup }, YOUR_SITES_CONNECT_FAILED);
    }
  };

  /** The one OpenKey approval that lets One list (and open) the account's sites. */
  const showMine = async (root: PreparedRoot) => {
    ++listRun.current;
    setError(null);
    setMine({ kind: "loading" });
    try {
      await allowOwnSites(tcw, root, deps);
    } catch (cause) {
      setError(failureLine(cause, YOUR_SITES_CONNECT_FAILED));
      return setMine({ kind: "ask", root });
    }
    await loadMine();
  };

  const handleOpenExternalFromViewer = useCallback(async () => {
    if (!activeSite) return;
    setReopeningExternal(true);
    const opener = openerFor(platform);
    try {
      if (!signs) {
        const opened = await opener.go(activeSite.cleanUrl);
        if (!opened) {
          setActiveSite(null);
          setView({ kind: "link", host: activeSite.target.host, url: activeSite.cleanUrl, note: OPEN_SITE_READY });
        }
        return;
      }
      const lookup = await lookUpSite(tcw, activeSite.target, deps);
      if (lookup.kind === "ready") {
        const freshUrl = await finishLaunch(tcw, lookup.launch, deps);
        const opened = await opener.go(freshUrl);
        if (!opened) {
          setActiveSite(null);
          setView({ kind: "link", host: activeSite.target.host, url: freshUrl, note: OPEN_SITE_READY });
        }
        return;
      }
      opener.close();
      setActiveSite(null);
      if (lookup.kind === "ask") setView({ kind: "ask", lookup });
      else setView({ kind: "link", host: activeSite.target.host, url: lookup.url, note: OPEN_SITE_NOT_YOURS });
    } catch (cause) {
      opener.close();
      setError(failureLine(cause));
    } finally {
      setReopeningExternal(false);
    }
  }, [activeSite, platform, signs, tcw, deps]);

  const handleReloadFromViewer = useCallback(async () => {
    if (!activeSite || !signs) return;
    try {
      const lookup = await lookUpSite(tcw, activeSite.target, deps);
      if (lookup.kind === "ready") {
        const freshUrl = await finishLaunch(tcw, lookup.launch, deps);
        setActiveSite({ ...activeSite, url: freshUrl, cleanUrl: siteUrl(lookup.launch.target), gated: lookup.launch.gated });
      }
    } catch (cause) {
      setError(failureLine(cause));
    }
  }, [activeSite, signs, tcw, deps]);

  const openDashboardExternal = useCallback(() => {
    void showExternal(DASHBOARD_URL, "tinycloud.site", openerFor(platform));
  }, [platform, showExternal]);

  const setPersistedViewMode = (mode: SitesViewMode) => {
    setViewMode(mode);
    writeStoredViewMode(deps.storage, mode);
  };

  if (activeSite) {
    return (
      <SiteViewer
        title={activeSite.title}
        host={activeSite.target.host}
        url={activeSite.url}
        cleanUrl={activeSite.cleanUrl}
        gated={activeSite.gated}
        platform={platform}
        onBack={() => setActiveSite(null)}
        onOpenExternal={handleOpenExternalFromViewer}
        onReload={handleReloadFromViewer}
        reopeningExternal={reopeningExternal}
      />
    );
  }

  const busy = view.kind === "busy";
  const mineHosts = new Set(mine.kind === "sites" ? mine.sites.map((site) => site.host) : []);
  const others = recent.filter((site) => !mineHosts.has(site.host));
  const query = searchTerm.trim().toLowerCase();
  const filteredSites = mine.kind === "sites"
    ? mine.sites.filter((site) => {
      if (statusFilter === "active" && site.status !== "active") return false;
      if (!query) return true;
      return (
        site.subdomain.toLowerCase().includes(query)
        || site.host.toLowerCase().includes(query)
        || site.name.toLowerCase().includes(query)
        || (site.description?.toLowerCase().includes(query) ?? false)
      );
    })
    : [];

  return (
    <div className="relative h-full overflow-y-auto" data-scroll-root>
      <PageHeader title={OPEN_SITE_TITLE} className={PAGE_COLUMN} />
      <div className={`${PAGE_COLUMN} flex flex-col gap-5 pb-[max(2rem,env(safe-area-inset-bottom))]`}>
        <p className="text-body text-muted-foreground">{OPEN_SITE_LEAD}</p>

        {signs ? (
          <section aria-label={YOUR_SITES_LABEL} aria-busy={mine.kind === "loading"} className="flex flex-col gap-4">
            {mine.kind === "loading" ? (
              <div className="flex items-center gap-2 rounded-xl border border-border bg-card px-4 py-5 text-body text-muted-foreground">
                <Loader2Icon aria-hidden className="size-4 animate-spin motion-reduce:animate-none" />
                {YOUR_SITES_LOADING}
              </div>
            ) : null}

            {mine.kind === "ask" ? (
              <div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
                <h2 className="text-meta font-medium text-muted-foreground">{YOUR_SITES_LABEL}</h2>
                <p className="text-body text-foreground">{YOUR_SITES_ASK}</p>
                <div className="flex flex-wrap items-center gap-2">
                  <Button className="self-start" onClick={() => void showMine(mine.root)}>{YOUR_SITES_SHOW}</Button>
                </div>
              </div>
            ) : null}

            {mine.kind === "failed" ? (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card p-4">
                <p className="text-body text-foreground">{YOUR_SITES_FAILED}</p>
                <Button variant="outline" onClick={() => void loadMine()}>{YOUR_SITES_RETRY}</Button>
              </div>
            ) : null}

            {mine.kind === "sites" ? (
              <>
                <AccountOverviewCard
                  overview={mine.overview}
                  busy={busy}
                  onOpenDirectory={(directoryUrl, handle) => void showExternal(directoryUrl, `${handle}.tinycloud.site`, openerFor(platform))}
                  onManage={openDashboardExternal}
                />

                <div className="flex flex-col gap-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 className="text-body font-semibold text-foreground">{YOUR_SITES_LABEL}</h2>
                    <div className="flex items-center gap-2">
                      {mine.overview.siteLimit !== null ? (
                        <span className="rounded-full bg-surface-2 px-2.5 py-0.5 text-label font-medium text-muted-foreground">
                          {mine.overview.activeSiteCount} of {mine.overview.siteLimit} sites
                          {mine.overview.plan ? ` · ${mine.overview.plan}` : ""}
                        </span>
                      ) : null}
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label={YOUR_SITES_REFRESH}
                        onClick={() => void loadMine()}
                        className="size-8 text-muted-foreground hover:text-foreground"
                      >
                        <RefreshCwIcon aria-hidden className="size-4" />
                      </Button>
                    </div>
                  </div>

                  {mine.sites.length > 0 ? (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                        <div className="relative min-w-[180px] flex-1 sm:max-w-xs">
                          <SearchIcon aria-hidden className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                          <input
                            type="search"
                            value={searchTerm}
                            onChange={(event) => setSearchTerm(event.target.value)}
                            placeholder={YOUR_SITES_SEARCH_PLACEHOLDER}
                            aria-label={YOUR_SITES_SEARCH_PLACEHOLDER}
                            className="h-9 w-full rounded-md border border-input bg-card pl-8 pr-3 text-[16px] text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:text-sm"
                          />
                        </div>
                        <div role="tablist" aria-label="Filter sites by status" className="inline-flex rounded-lg border border-border bg-surface-2 p-0.5">
                          <button
                            type="button"
                            role="tab"
                            aria-selected={statusFilter === "active"}
                            onClick={() => setStatusFilter("active")}
                            className={cn(
                              "rounded-md px-2.5 py-1 text-label font-medium transition-colors",
                              statusFilter === "active"
                                ? "bg-card text-foreground shadow-sm"
                                : "text-muted-foreground hover:text-foreground",
                            )}
                          >
                            {YOUR_SITES_ACTIVE}
                          </button>
                          <button
                            type="button"
                            role="tab"
                            aria-selected={statusFilter === "all"}
                            onClick={() => setStatusFilter("all")}
                            className={cn(
                              "rounded-md px-2.5 py-1 text-label font-medium transition-colors",
                              statusFilter === "all"
                                ? "bg-card text-foreground shadow-sm"
                                : "text-muted-foreground hover:text-foreground",
                            )}
                          >
                            {YOUR_SITES_ALL}
                          </button>
                        </div>
                      </div>

                      <div role="group" aria-label="Layout view" className="inline-flex rounded-lg border border-border bg-surface-2 p-0.5">
                        <button
                          type="button"
                          aria-pressed={viewMode === "grid"}
                          onClick={() => setPersistedViewMode("grid")}
                          className={cn(
                            "inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-label font-medium transition-colors",
                            viewMode === "grid"
                              ? "bg-card text-foreground shadow-sm"
                              : "text-muted-foreground hover:text-foreground",
                          )}
                        >
                          <LayoutGridIcon aria-hidden className="size-3.5" />
                          <span>{YOUR_SITES_GRID}</span>
                        </button>
                        <button
                          type="button"
                          aria-pressed={viewMode === "list"}
                          onClick={() => setPersistedViewMode("list")}
                          className={cn(
                            "inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-label font-medium transition-colors",
                            viewMode === "list"
                              ? "bg-card text-foreground shadow-sm"
                              : "text-muted-foreground hover:text-foreground",
                          )}
                        >
                          <ListIcon aria-hidden className="size-3.5" />
                          <span>{YOUR_SITES_LIST}</span>
                        </button>
                      </div>
                    </div>
                  ) : null}

                  {mine.sites.length === 0 ? (
                    <EmptySitesCard />
                  ) : filteredSites.length === 0 ? (
                    <p className="rounded-xl border border-dashed border-border bg-card px-4 py-6 text-center text-body text-muted-foreground">
                      No sites match your filter.
                    </p>
                  ) : (
                    <ul
                      data-testid="sites-collection"
                      data-view={viewMode}
                      className={cn(
                        viewMode === "grid"
                          ? "grid grid-cols-1 gap-3 sm:grid-cols-2"
                          : "flex flex-col gap-2.5",
                      )}
                    >
                      {filteredSites.map((site) => {
                        const saved = recent.find((other) => other.host === site.host);
                        return (
                          <li key={site.host}>
                            <OwnSiteCard
                              site={site}
                              mode={viewMode}
                              busy={busy}
                              onOpen={() => {
                                if (site.status === "linked" && site.redirectsTo) {
                                  open(safeTargetForUrl(site.redirectsTo, site.host), saved, "native", site.name);
                                  return;
                                }
                                open({ host: site.host, path: "/" }, saved, "native", site.name);
                              }}
                              onOpenExternal={() => {
                                if (site.status === "linked" && site.redirectsTo) {
                                  open(safeTargetForUrl(site.redirectsTo, site.host), saved, "external", site.name);
                                  return;
                                }
                                open({ host: site.host, path: "/" }, saved, "external", site.name);
                              }}
                            />
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              </>
            ) : null}
          </section>
        ) : (
          <section aria-label={YOUR_SITES_LABEL} className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
            <h2 className="text-meta font-medium text-muted-foreground">{YOUR_SITES_LABEL}</h2>
            <p className="text-body text-foreground">{YOUR_SITES_MOBILE_LEAD}</p>
            <Button type="button" className="self-start" onClick={openDashboardExternal}>
              {YOUR_SITES_MOBILE_OPEN}
              <ExternalLinkIcon aria-hidden className="size-4" />
            </Button>
          </section>
        )}

        <form onSubmit={submit} className="flex flex-col gap-2">
          <label htmlFor={inputId} className="text-meta font-medium text-foreground">{OPEN_SITE_ADDRESS}</label>
          <div className="flex gap-2">
            <input
              id={inputId}
              value={address}
              onChange={(event) => setAddress(event.target.value)}
              placeholder={OPEN_SITE_PLACEHOLDER}
              type="text"
              inputMode="url"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              // 16 px on touch, so iOS doesn't zoom into it on focus.
              className="h-[var(--tc-control-height)] min-w-0 flex-1 rounded-md border border-input bg-card px-3 text-[16px] text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:text-sm"
            />
            <Button type="submit" disabled={busy}>{OPEN_SITE_CONTINUE}</Button>
          </div>
        </form>

        <div aria-live="polite" className="flex flex-col gap-4 empty:hidden">
          {error ? <p role="alert" className="text-body text-destructive">{error}</p> : null}
          {view.kind === "busy" ? (
            <p className="flex items-center gap-2 text-body text-muted-foreground">
              <Loader2Icon aria-hidden className="size-4 animate-spin motion-reduce:animate-none" />
              {view.label}
            </p>
          ) : null}
          {view.kind === "review" ? (
            <section className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
              <SiteHeading name={view.launch.name} host={view.launch.target.host} />
              {view.launch.permissions.length > 0 ? (
                <>
                  <p className="text-body text-foreground">{openSiteWants(view.launch.target.host)}</p>
                  <ul className="flex flex-col gap-2">
                    {view.launch.permissions.map((entry) => {
                      const { can, where } = describeSitePermission(entry);
                      return (
                        <li key={`${entry.service} ${entry.space} ${entry.path} ${entry.actions.join()}`} className="rounded-lg bg-surface-2 px-3 py-2">
                          <span className="block text-body font-medium text-foreground">{can}</span>
                          <span className="block break-words text-meta text-muted-foreground">{where}</span>
                        </li>
                      );
                    })}
                  </ul>
                  <p className="text-meta text-muted-foreground">
                    {OPEN_SITE_FOR_A_DAY}
                    {tcw.hasPermissions(view.launch.permissions) ? "" : ` ${OPEN_SITE_ASKS_OPENKEY}`}
                  </p>
                </>
              ) : null}
              <div className="flex flex-wrap gap-2">
                <Button
                  onClick={() => {
                    const { launch } = view;
                    void finish(launch, start(OPEN_SITE_OPENING), "native");
                  }}
                >
                  {OPEN_SITE_OPEN}
                </Button>
                <Button
                  variant="outline"
                  onClick={() => {
                    const { launch } = view;
                    const held = launch.permissions.length === 0 || tcw.hasPermissions(launch.permissions);
                    void finish(launch, start(OPEN_SITE_OPENING), "external", held ? openerFor(platform) : undefined);
                  }}
                >
                  {YOUR_SITES_OPEN_BROWSER}
                  <ExternalLinkIcon aria-hidden className="size-4" />
                </Button>
              </div>
            </section>
          ) : null}
          {view.kind === "ask" ? (
            <section className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
              <SiteHeading name={view.lookup.target.host} host={view.lookup.target.host} />
              <p className="text-body text-foreground">{OPEN_SITE_PRIVATE}</p>
              <div className="flex flex-wrap gap-2">
                <Button onClick={() => void allow(view.lookup)}>{OPEN_SITE_ALLOW}</Button>
                <Button
                  variant="outline"
                  onClick={() => void showExternal(siteUrl(view.lookup.target), view.lookup.target.host, openerFor(platform))}
                >
                  {OPEN_SITE_SOMEONE_ELSES}
                </Button>
              </div>
            </section>
          ) : null}
          {view.kind === "link" ? (
            <section className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
              <p className="text-body text-foreground">{view.note}</p>
              <Button
                className="self-start"
                onClick={() => void showExternal(view.url, view.host, openerFor(platform))}
              >
                {openSiteLink(view.host)}
                <ExternalLinkIcon aria-hidden className="size-4" />
              </Button>
            </section>
          ) : null}
        </div>

        {others.length > 0 ? (
          <section aria-label={OPEN_SITE_RECENT} className="flex flex-col gap-2">
            <h2 className="text-meta font-medium text-muted-foreground">{OPEN_SITE_RECENT}</h2>
            <ul className="divide-y divide-border/70 overflow-hidden rounded-xl border border-border bg-card">
              {others.map((site) => (
                <li key={site.host}>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => open({ host: site.host, path: "/" }, site, "native")}
                    className="tap-transparent flex min-h-14 w-full items-center gap-3 px-4 py-2 text-left transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-50"
                  >
                    <SiteHeading name={site.name} host={site.host} />
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </div>
    </div>
  );
}

function AccountOverviewCard({
  overview,
  busy,
  onOpenDirectory,
  onManage,
}: {
  overview: OwnSitesOverview;
  busy: boolean;
  onOpenDirectory: (directoryUrl: string, handle: string) => void;
  onManage: () => void;
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-border bg-card p-4">
      <div className="min-w-0 flex-1 space-y-1">
        {overview.handle && overview.directoryUrl ? (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-body font-semibold text-foreground">{overview.handle}</span>
              <span className="rounded-full bg-surface-2 px-2 py-0.5 text-label font-medium text-muted-foreground">Permanent name</span>
            </div>
            <p className="text-meta text-muted-foreground">
              Directory:{" "}
              <button
                type="button"
                disabled={busy}
                onClick={() => onOpenDirectory(overview.directoryUrl!, overview.handle!)}
                className="inline-flex items-center gap-1 font-mono text-foreground underline underline-offset-2 hover:text-primary disabled:opacity-50"
              >
                {overview.handle}.tinycloud.site
                <ExternalLinkIcon aria-hidden className="size-3" />
              </button>
            </p>
            <p className="text-label text-muted-foreground">
              Apps: <code className="font-mono">&lt;app&gt;--{overview.handle}.tinycloud.site</code>
            </p>
          </>
        ) : (
          <div className="space-y-1">
            <p className="text-body font-medium text-foreground">No permanent name yet</p>
            <button
              type="button"
              onClick={onManage}
              className="inline-flex items-center gap-1 text-meta text-muted-foreground underline underline-offset-2 hover:text-foreground"
            >
              {YOUR_SITES_CLAIM}
              <ExternalLinkIcon aria-hidden className="size-3" />
            </button>
          </div>
        )}
        {overview.legacyHandles.length > 0 ? (
          <p className="pt-0.5 text-label text-muted-foreground">
            Existing directories:{" "}
            {overview.legacyHandles.map((legacy, index) => (
              <span key={legacy.handle}>
                {index > 0 ? " · " : null}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => onOpenDirectory(legacy.directoryUrl, legacy.handle)}
                  className="inline-flex items-center gap-1 font-mono underline underline-offset-2 hover:text-foreground disabled:opacity-50"
                >
                  {legacy.handle}.tinycloud.site
                  <ExternalLinkIcon aria-hidden className="size-3" />
                </button>
              </span>
            ))}
          </p>
        ) : null}
      </div>

      <Button type="button" variant="outline" size="sm" onClick={onManage} className="shrink-0 gap-1.5">
        {YOUR_SITES_MANAGE}
        <ExternalLinkIcon aria-hidden className="size-3.5" />
      </Button>
    </div>
  );
}

function EmptySitesCard() {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");

  const copyPrompt = async () => {
    try {
      await navigator.clipboard.writeText(YOUR_SITES_PUBLISH_PROMPT);
      setCopyState("copied");
      window.setTimeout(() => setCopyState("idle"), 2000);
    } catch {
      setCopyState("failed");
    }
  };

  return (
    <div className="flex flex-col gap-3 rounded-xl border border-dashed border-border bg-card p-5">
      <p className="text-body text-foreground">{YOUR_SITES_EMPTY}</p>
      <div className="rounded-lg border border-border bg-surface-2 px-3 py-2.5 font-mono text-meta leading-relaxed text-foreground">
        {YOUR_SITES_PUBLISH_PROMPT}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" onClick={() => void copyPrompt()} className="gap-1.5">
          {copyState === "copied" ? <CheckIcon aria-hidden className="size-3.5" /> : <CopyIcon aria-hidden className="size-3.5" />}
          {copyState === "copied" ? COPIED : COPY_PROMPT}
        </Button>
        {copyState === "failed" ? <span className="text-label text-muted-foreground">{COPY_FAILED}</span> : null}
      </div>
    </div>
  );
}

function OwnSiteCard({
  site,
  mode,
  busy,
  onOpen,
  onOpenExternal,
}: {
  site: OwnSite;
  mode: SitesViewMode;
  busy: boolean;
  onOpen: () => void;
  onOpenExternal: () => void;
}) {
  const [imgFailed, setImgFailed] = useState(false);
  const showImage = Boolean(site.screenshotUrl && !imgFailed);
  const updatedLabel = formatSiteDate(site.updatedAt);
  const isLinked = site.status === "linked";

  const thumbnail = (
    <button
      type="button"
      disabled={busy}
      onClick={onOpen}
      aria-label={`Open ${site.name}`}
      className={cn(
        "group relative shrink-0 overflow-hidden bg-surface-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-50",
        mode === "grid"
          ? "aspect-[16/10] w-full border-b border-border/70"
          : "aspect-[16/10] w-32 border-r border-border/70 sm:w-44",
      )}
    >
      {showImage ? (
        <img
          src={site.screenshotUrl!}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setImgFailed(true)}
          className="size-full object-cover object-top transition-transform duration-200 group-hover:scale-[1.02]"
        />
      ) : (
        <div className="flex size-full flex-col justify-between p-2.5">
          <div className="flex items-center gap-1">
            <span className="size-2 rounded-full bg-border" />
            <span className="size-2 rounded-full bg-border" />
            <span className="size-2 rounded-full bg-border" />
          </div>
          <div className="space-y-0.5">
            <p className="truncate font-mono text-label text-foreground">{site.host}</p>
            <p className="text-label text-muted-foreground">{site.gated ? "Private site" : "No preview yet"}</p>
          </div>
        </div>
      )}
      {isLinked ? (
        <div className="absolute right-2 top-2 flex items-center gap-1">
          <span className="rounded-full bg-background/90 px-2 py-0.5 text-label font-medium text-muted-foreground shadow-sm">
            {YOUR_SITES_REDIRECTING}
          </span>
        </div>
      ) : null}
    </button>
  );

  return (
    <article
      className={cn(
        "flex overflow-hidden rounded-xl border border-border bg-card transition-colors hover:border-foreground/20",
        mode === "grid" ? "h-full flex-col" : "flex-row",
      )}
    >
      {thumbnail}
      <div className="flex min-w-0 flex-1 flex-col justify-between gap-3 p-3.5">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={busy}
              onClick={onOpen}
              className="truncate text-left text-body font-semibold text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
            >
              {site.name}
            </button>
            <span
              className={cn(
                "shrink-0 rounded-full px-2 py-0.5 text-label font-medium",
                isLinked ? "bg-surface-2 text-muted-foreground" : "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
              )}
            >
              {isLinked ? YOUR_SITES_REDIRECTING : YOUR_SITES_ACTIVE}
            </span>
            {site.gated ? (
              <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-surface-2 px-2 py-0.5 text-label text-muted-foreground">
                <LockIcon aria-hidden className="size-3" />
                {YOUR_SITES_PRIVATE}
              </span>
            ) : null}
          </div>
          <p className="truncate font-mono text-meta text-muted-foreground">{site.host}</p>
          {site.description ? <p className="line-clamp-2 text-meta text-muted-foreground">{site.description}</p> : null}
          {site.groups.length > 0 ? (
            <p className="text-label text-muted-foreground">
              Open to members of{" "}
              {site.groups
                .map((group) => (group.displayName && group.handle
                  ? `${group.displayName} (@${group.handle})`
                  : group.displayName || (group.handle ? `@${group.handle}` : "")))
                .filter(Boolean)
                .join(", ")}
            </p>
          ) : null}
          {updatedLabel || site.redirectsTo ? (
            <p className="text-label text-muted-foreground">
              {updatedLabel ? `Updated ${updatedLabel}` : null}
              {updatedLabel && site.redirectsTo ? " · " : null}
              {site.redirectsTo ? `Points to ${site.redirectsTo}` : null}
            </p>
          ) : null}
        </div>

        <div className="flex items-center gap-2 pt-1">
          <Button type="button" size="sm" disabled={busy} onClick={onOpen} className="h-8 px-3">
            {OPEN_SITE_OPEN}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="icon"
            disabled={busy}
            aria-label={`${YOUR_SITES_OPEN_BROWSER}: ${site.name}`}
            onClick={onOpenExternal}
            className="size-8 shrink-0"
          >
            <ExternalLinkIcon aria-hidden className="size-3.5" />
          </Button>
        </div>
      </div>
    </article>
  );
}

/** The site's own name, and always the address it really opens. */
function SiteHeading({ name, host }: { name: string; host: string }) {
  return (
    <span className="flex min-w-0 items-center gap-3">
      <GlobeIcon aria-hidden className="size-5 shrink-0 text-muted-foreground" />
      <span className="min-w-0">
        <span className="block truncate text-body font-semibold text-foreground">{name}</span>
        {name === host ? null : <span className="block truncate text-meta text-muted-foreground">{host}</span>}
      </span>
    </span>
  );
}
