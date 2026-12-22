// `/chat/apps/sites`, Your sites: the account's own tinycloud.site sites, and any other site by its address, opened with
// the account's TinyCloud (siteLaunch.ts). The person sees what a site will be able to do before it gets anything; a site
// opened before, asking for the same, opens with one click. One approval in OpenKey lets One list and open the
// account's sites for 30 days. `?site=<address>` (the Feed's link sheet) fills the address in and looks it up; opening
// is always a click.
import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { useSearchParams } from "react-router-dom";
import { ExternalLinkIcon, GlobeIcon, Loader2Icon, LockIcon } from "lucide-react";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";

import { Button } from "@/components/ui/button";
import { nativeBrowser, openExternalInTauri } from "@/feed/inAppLink";
import { requestBrowserOpen } from "@/lib/browserOpen";
import { openKeyFailureOf } from "@/lib/authErrors";
import { isOwnerDecline } from "@/lib/openKeySigner";
import { isNativeOpenKeySession } from "@/lib/openkeyNative";
import { PlatformContext } from "@/lib/platform";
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
  type PreparedLaunch,
  type PreparedRoot,
  type RecentSite,
  type SiteLaunchDeps,
  type SiteLookup,
} from "./siteLaunch";
import { openKeyOwnerSigner, stepUpForApp } from "./stepUp";
import {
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
  YOUR_SITES_ASK,
  YOUR_SITES_EMPTY,
  YOUR_SITES_FAILED,
  YOUR_SITES_LABEL,
  YOUR_SITES_LOADING,
  YOUR_SITES_PRIVATE,
  YOUR_SITES_RETRY,
  YOUR_SITES_SHOW,
} from "./strings";

type View =
  | { kind: "idle" }
  | { kind: "busy"; label: string }
  | { kind: "review"; launch: PreparedLaunch }
  | { kind: "ask"; lookup: Extract<SiteLookup, { kind: "ask" }> }
  /** The address is ready and needs a click of its own: someone else's private site, or a tab the browser refused. */
  | { kind: "link"; host: string; url: string; note: string };

/** The account's own sites: loading, listed, the one approval that lists them, or a load that failed. */
type Mine =
  | { kind: "loading" }
  | { kind: "sites"; sites: OwnSite[] }
  | { kind: "ask"; root: PreparedRoot }
  | { kind: "failed" };

/** Where the site opens. `go` is false when the browser refused the tab. */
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

function failureLine(error: unknown): string {
  if (error instanceof SiteLaunchError) return OPEN_SITE_ERRORS[error.code];
  if (isOwnerDecline(error)) return OPEN_SITE_ERRORS.declined;
  return openKeyFailureOf(error).kind === "popup-blocked" ? OPEN_SITE_POPUP_BLOCKED : OPEN_SITE_ERRORS.failed;
}

export interface OpenSitePageProps {
  tcw: TinyCloudWeb | null;
  /** Tests stand in for the network, OpenKey and the clock. */
  deps?: Partial<SiteLaunchDeps>;
}

export function OpenSitePage({ tcw, deps }: OpenSitePageProps) {
  const session = tcw?.session();
  return (
    <div className="relative h-full overflow-y-auto" data-scroll-root>
      <PageHeader title={OPEN_SITE_TITLE} className={PAGE_COLUMN} />
      <div className={`${PAGE_COLUMN} flex flex-col gap-4 pb-[max(1.5rem,env(safe-area-inset-bottom))]`}>
        <p className="text-body text-muted-foreground">{OPEN_SITE_LEAD}</p>
        {tcw && session
          ? <OpenSite key={`${session.chainId}:${session.address}`} tcw={tcw} owner={{ address: session.address, chainId: session.chainId }} deps={deps} />
          : <p className="text-body text-foreground">{OPEN_SITE_SIGNED_OUT}</p>}
      </div>
    </div>
  );
}

function OpenSite({ tcw, owner, deps: overrides }: { tcw: TinyCloudWeb; owner: { address: string; chainId: number }; deps?: Partial<SiteLaunchDeps> }) {
  const platform = useContext(PlatformContext);
  const inputId = useId();
  const [params] = useSearchParams();
  const asked = params.get("site") ?? "";
  const [address, setAddress] = useState(asked);
  const [view, setView] = useState<View>({ kind: "idle" });
  const [error, setError] = useState<string | null>(null);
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
  /** Only the latest start may change the screen or open a site. */
  const run = useRef(0);
  /** Only the latest load may change the list. */
  const listRun = useRef(0);
  useEffect(() => () => { run.current++; listRun.current++; }, []);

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
    const mine = ++run.current;
    setError(null);
    setView({ kind: "busy", label });
    return () => run.current === mine;
  }, []);
  const fail = useCallback((cause: unknown, back: View = { kind: "idle" }) => {
    setError(failureLine(cause));
    setView(back);
  }, []);

  /** Puts `url` in front of the person: opened, or a link when the browser refused the tab. */
  const show = useCallback(async (url: string, host: string, opener: Opener) => {
    const current = start(OPEN_SITE_OPENING);
    const opened = await opener.go(url);
    if (current()) setView(opened ? { kind: "idle" } : { kind: "link", host, url, note: OPEN_SITE_READY });
  }, [start]);

  const finish = useCallback(async (launch: PreparedLaunch, current: () => boolean, opener?: Opener) => {
    try {
      const url = await finishLaunch(tcw, launch, deps);
      if (!current()) return opener?.close();
      setRecent(rememberSite(deps.storage, owner, launch));
      show(url, launch.target.host, opener ?? openerFor(platform));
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
  }, [tcw, deps, owner, platform, show, fail]);

  /** `click`: the person asked to open it, so a site that needs nothing, or only what it had before, opens. */
  const lookUp = useCallback(async (target: SiteTarget, click: boolean, approved?: string, opener?: Opener) => {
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
          return await finish(launch, current, opener);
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

  // The phone app's session can't sign, so a site opens there with its own sign-in, and One can't list the account's sites.
  const signs = !isNativeOpenKeySession();
  useEffect(() => {
    if (signs) void loadMine();
  }, [signs, loadMine]);
  const open = (target: SiteTarget, site?: RecentSite) => {
    if (!signs) return show(siteUrl(target), target.host, openerFor(platform));
    void lookUp(target, true, site?.approved, site ? openerFor(platform) : undefined);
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
    open(target, recent.find((site) => site.host === target.host));
  };

  const allow = async (lookup: Extract<SiteLookup, { kind: "ask" }>) => {
    const current = start(OPEN_SITE_OPENING);
    try {
      await allowOwnSites(tcw, lookup.root, deps);
      // The same approval lists the account's sites.
      void loadMine();
      if (current()) await lookUp(lookup.target, true, recent.find((site) => site.host === lookup.target.host)?.approved);
    } catch (cause) {
      if (current()) fail(cause, { kind: "ask", lookup });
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
      setError(failureLine(cause));
      return setMine({ kind: "ask", root });
    }
    await loadMine();
  };

  const busy = view.kind === "busy";
  const mineHosts = new Set(mine.kind === "sites" ? mine.sites.map((site) => site.host) : []);
  const others = recent.filter((site) => !mineHosts.has(site.host));
  return (
    <>
      {signs ? (
        <section aria-label={YOUR_SITES_LABEL} aria-busy={mine.kind === "loading"} className="flex flex-col gap-2">
          <h2 className="text-meta font-medium text-muted-foreground">{YOUR_SITES_LABEL}</h2>
          {mine.kind === "loading" ? (
            <p className="flex items-center gap-2 text-body text-muted-foreground">
              <Loader2Icon aria-hidden className="size-4 animate-spin motion-reduce:animate-none" />{YOUR_SITES_LOADING}
            </p>
          ) : null}
          {mine.kind === "ask" ? (
            <div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
              <p className="text-body text-foreground">{YOUR_SITES_ASK}</p>
              <Button className="self-start" onClick={() => void showMine(mine.root)}>{YOUR_SITES_SHOW}</Button>
            </div>
          ) : null}
          {mine.kind === "failed" ? (
            <div className="flex flex-wrap items-center gap-3">
              <p className="text-body text-foreground">{YOUR_SITES_FAILED}</p>
              <Button variant="outline" onClick={() => void loadMine()}>{YOUR_SITES_RETRY}</Button>
            </div>
          ) : null}
          {mine.kind === "sites" && mine.sites.length === 0 ? <p className="text-body text-muted-foreground">{YOUR_SITES_EMPTY}</p> : null}
          {mine.kind === "sites" && mine.sites.length > 0 ? (
            <ul className="divide-y divide-border/70 overflow-hidden rounded-xl border border-border bg-card">
              {mine.sites.map((site) => (
                <li key={site.host}>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => open({ host: site.host, path: "/" }, recent.find((other) => other.host === site.host))}
                    className="tap-transparent flex min-h-16 w-full items-center gap-3 px-4 py-2.5 text-left transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-50"
                  >
                    <OwnSiteRow site={site} />
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      ) : null}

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
            className="h-[var(--tc-control-height)] min-w-0 flex-1 rounded-md border border-input bg-transparent px-3 text-[16px] text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring fine:text-sm"
          />
          <Button type="submit" disabled={busy}>{OPEN_SITE_CONTINUE}</Button>
        </div>
      </form>

      <div aria-live="polite" className="flex flex-col gap-4 empty:hidden">
        {error ? <p role="alert" className="text-body text-destructive">{error}</p> : null}
        {view.kind === "busy" ? (
          <p className="flex items-center gap-2 text-body text-muted-foreground">
            <Loader2Icon aria-hidden className="size-4 animate-spin motion-reduce:animate-none" />{view.label}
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
                  {OPEN_SITE_FOR_A_DAY}{tcw.hasPermissions(view.launch.permissions) ? "" : ` ${OPEN_SITE_ASKS_OPENKEY}`}
                </p>
              </>
            ) : null}
            <Button
              className="self-start"
              onClick={() => {
                const { launch } = view;
                // OpenKey's own window comes first when it has to ask, so the tab waits for it.
                const held = launch.permissions.length === 0 || tcw.hasPermissions(launch.permissions);
                void finish(launch, start(OPEN_SITE_OPENING), held ? openerFor(platform) : undefined);
              }}
            >
              {OPEN_SITE_OPEN}
            </Button>
          </section>
        ) : null}
        {view.kind === "ask" ? (
          <section className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
            <SiteHeading name={view.lookup.target.host} host={view.lookup.target.host} />
            <p className="text-body text-foreground">{OPEN_SITE_PRIVATE}</p>
            <div className="flex flex-wrap gap-2">
              <Button onClick={() => void allow(view.lookup)}>{OPEN_SITE_ALLOW}</Button>
              <Button variant="outline" onClick={() => show(siteUrl(view.lookup.target), view.lookup.target.host, openerFor(platform))}>{OPEN_SITE_SOMEONE_ELSES}</Button>
            </div>
          </section>
        ) : null}
        {view.kind === "link" ? (
          <section className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4">
            <p className="text-body text-foreground">{view.note}</p>
            <Button
              className="self-start"
              onClick={() => show(view.url, view.host, openerFor(platform))}
            >
              {openSiteLink(view.host)}<ExternalLinkIcon aria-hidden />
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
                  onClick={() => open({ host: site.host, path: "/" }, site)}
                  className="tap-transparent flex min-h-14 w-full items-center gap-3 px-4 py-2 text-left transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-50"
                >
                  <SiteHeading name={site.name} host={site.host} />
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}

/** One of the account's sites: its preview (or a globe), its name and address, and whether it is private. */
function OwnSiteRow({ site }: { site: OwnSite }) {
  return (
    <span className="flex min-w-0 flex-1 items-center gap-3">
      {site.screenshotUrl ? (
        <img
          src={site.screenshotUrl}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
          className="size-11 shrink-0 rounded-md border border-border object-cover object-top"
        />
      ) : (
        <span aria-hidden className="grid size-11 shrink-0 place-items-center rounded-md border border-border bg-surface-2">
          <GlobeIcon className="size-5 text-muted-foreground" />
        </span>
      )}
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate text-body font-semibold text-foreground">{site.name}</span>
          {site.gated ? (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-surface-2 px-2 py-0.5 text-label text-muted-foreground">
              <LockIcon aria-hidden className="size-3" />{YOUR_SITES_PRIVATE}
            </span>
          ) : null}
        </span>
        {site.name === site.host ? null : <span className="block truncate text-meta text-muted-foreground">{site.host}</span>}
      </span>
    </span>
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
