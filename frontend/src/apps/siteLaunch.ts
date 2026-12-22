// Opening a tinycloud.site site from One: the site gets a session key made for it alone and the delegations its
// manifest asks for, in the `#tc-launch=` fragment of the address One opens (tinycloud-site `src/launch-protocol.js`).
//
//   1. lookUpSite: GET tinycloud.site/api/v0/sites/<name> says whether the site is gated and gives a public site's
//      manifest. For a gated site, POST /api/v1/launch (signed by One's launcher key, kept in this browser) gives its
//      owner the manifest and a single-use gate pass for the new session key.
//   2. allowOwnSites: once per 30 days, the account signs in OpenKey that One's launcher key may list its sites and open
//      its gated sites. listOwnSites: POST /api/v1/launch/sites (signed by the launcher key, each nonce once) lists them.
//   3. finishLaunch: what One's session doesn't hold yet is one OpenKey approval, then one delegation per space to the
//      session key, and the address to open. The site reads the fragment once and removes it from the address bar.
//
// Nothing here touches the DOM; every side effect comes through `SiteLaunchDeps`.

import { ed25519 } from "@noble/curves/ed25519";
import { composeManifestRequest, serializeDelegation, type Manifest, type PermissionEntry, type TinyCloudWeb } from "@tinycloud/web-sdk";
import { base58btc } from "multiformats/bases/base58";
import { ownerSpaceId } from "./scope";
import { siteTargetOf, siteUrl, type SiteTarget } from "./siteAddress";

const SITE_APEX = "https://tinycloud.site";
/** How long the delegations to a site's session key last at most. Opening the site from One again makes fresh ones. */
export const SITE_GRANT_LIFETIME_MS = 24 * 60 * 60 * 1000;
/** A launch root this close to its end is asked for again before it is used. */
const ROOT_RENEW_MARGIN_MS = 24 * 60 * 60 * 1000;
/** A gate pass lasts five minutes on the server; one older than this is replaced before the site opens. */
const GATE_PASS_FRESH_MS = 60 * 1000;
// Both start with "tinychat:" and carry the address, so signing out clears them (lib/accountSignOutStorage.ts).
const LAUNCHER_KEY_PREFIX = "tinychat:site-launcher:v1:";
const RECENT_SITES_PREFIX = "tinychat:recent-sites:v1:";
const MAX_RECENT_SITES = 8;

export type SiteOwner = { address: string; chainId: number };

interface SiteMeta {
  status: "active" | "redirect" | "unavailable";
  gated?: boolean;
  manifest?: Manifest | null;
  redirectsTo?: string | null;
}

interface LaunchRoot {
  rootDid: string;
  launcherDid: string;
  domain: string;
  nonce: string;
  issuedAt: string;
  expiresAt: string;
  signature: string;
}

export interface PreparedRoot extends Omit<LaunchRoot, "signature"> {
  message: string;
}

interface StoredLauncher {
  /** base64url Ed25519 private key of One's launcher key for this account. */
  d: string;
  did: string;
  root?: LaunchRoot;
}

export interface SiteLaunchDeps {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  storage: Pick<Storage, "getItem" | "setItem">;
  now: () => number;
  /** The SIWE domain requested from `/api/v1/launch/root`; defaults from the current origin. */
  domain?: string;
  /** The account's EIP-191 signature of the launch root's text, through OpenKey (`openKeyOwnerSigner`). */
  signRoot: (message: string) => Promise<string>;
  /** One OpenKey approval for these permissions on One's session (`stepUpForApp`); true when they are now held. */
  stepUp: (permissions: PermissionEntry[]) => Promise<boolean>;
  /** A random 32-byte Ed25519 private key (tests pass fixed ones). */
  randomKey?: () => Uint8Array;
  /** A fresh single-use request nonce, 16-64 letters or digits (tests pass fixed ones). */
  randomNonce?: () => string;
}

/** The launch-root SIWE domain OpenKey accepts for `origin`. */
export function launchDomainForOrigin(origin?: string): "tinycloud.one" | "localhost" | "tauri.localhost" {
  const raw = origin ?? (typeof window !== "undefined" ? window.location.origin : "");
  if (raw === "tauri://localhost") return "localhost";
  try {
    const host = new URL(raw).hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1" || host === "[::1]") return "localhost";
    if (host === "tauri.localhost") return "tauri.localhost";
  } catch {
    // Fallback to production origin domain.
  }
  return "tinycloud.one";
}

/** Removes any `#tc-launch=...` fragment so launch credentials are never shown in UI text. */
export function stripLaunchFragment(url: string): string {
  const hashAt = url.indexOf("#");
  if (hashAt < 0) return url;
  return url.slice(hashAt + 1).startsWith("tc-launch=") ? url.slice(0, hashAt) : url;
}

export type SiteLaunchTcw = Pick<TinyCloudWeb, "session" | "hasPermissions" | "delegateTo"> & { hosts?: string[] };

/** A site One can open, with everything it will get. Nothing has been given to it yet. */
export interface PreparedLaunch {
  target: SiteTarget;
  /** The name in the site's manifest, or its host. */
  name: string;
  permissions: PermissionEntry[];
  gated: boolean;
  gate: { challengeId: string; nonce: string; policyCid: string } | null;
  secret: Uint8Array;
  preparedAt: number;
}

export type SiteLookup =
  | { kind: "ready"; launch: PreparedLaunch }
  /** A gated site, and the account hasn't let One open its own gated sites: `allowOwnSites` asks. */
  | { kind: "ask"; target: SiteTarget; root: PreparedRoot }
  /** Someone else's gated site: it opens at its usual address, with its own sign-in. */
  | { kind: "plain"; url: string };

export type SiteLaunchErrorCode = "not_found" | "unavailable" | "declined" | "changed" | "signed_out" | "failed";

export class SiteLaunchError extends Error {
  constructor(readonly code: SiteLaunchErrorCode) {
    super(code);
  }
}

const utf8 = (text: string) => new TextEncoder().encode(text);

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): Uint8Array {
  return Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));
}

export function didKeyFromEd25519(publicKey: Uint8Array): string {
  return `did:key:${base58btc.encode(Uint8Array.from([0xed, 0x01, ...publicKey]))}`;
}

const isoSeconds = (ms: number) => `${new Date(ms).toISOString().slice(0, 19)}Z`;
const ownerDid = (owner: SiteOwner) => `did:pkh:eip155:${owner.chainId}:${owner.address}`;
const accountKey = (prefix: string, owner: SiteOwner) => `${prefix}${owner.chainId}:${owner.address.toLowerCase()}`;

function ownerOf(tcw: Pick<TinyCloudWeb, "session">): SiteOwner {
  const session = tcw.session();
  if (!session) throw new SiteLaunchError("signed_out");
  return { address: session.address, chainId: session.chainId };
}

/**
 * The permissions a site's manifest asks for, as One's session holds them: spaces resolved to the owner's, actions
 * short ("get"). Account-registry and implicit reads are left out: the site gets only what it names. A manifest that
 * can't be read, or an entry in someone else's space, gives nothing; the site can still ask for it itself.
 */
export function sitePermissions(manifest: Manifest | null | undefined, owner: SiteOwner): PermissionEntry[] {
  if (!manifest || !Array.isArray((manifest as { permissions?: unknown }).permissions)) return [];
  let resources: PermissionEntry[];
  try {
    resources = composeManifestRequest([manifest], {
      includeAccountRegistryPermissions: false,
      includeImplicitCapabilitiesRead: false,
      ownerDid: ownerDid(owner),
    } as Parameters<typeof composeManifestRequest>[1]).resources as PermissionEntry[];
  } catch {
    return [];
  }
  const own = ownerSpaceId(owner as Parameters<typeof ownerSpaceId>[0], "").toLowerCase();
  return resources.flatMap((entry) => {
    if (entry.space === undefined) return [];
    const space = ownerSpaceId(owner as Parameters<typeof ownerSpaceId>[0], entry.space);
    if (!space.toLowerCase().startsWith(own)) return [];
    const prefix = `${entry.service}/`;
    return [{ ...entry, space, actions: entry.actions.map((action) => (action.startsWith(prefix) ? action.slice(prefix.length) : action)) }];
  });
}

/** The same permissions give the same text, whatever order the manifest lists them in. */
export function permissionsFingerprint(permissions: readonly PermissionEntry[]): string {
  return JSON.stringify(permissions.map((entry) => [entry.service, entry.space, entry.path, [...entry.actions].sort()].join("\n")).sort());
}

function saveLauncher(deps: SiteLaunchDeps, owner: SiteOwner, launcher: StoredLauncher): void {
  try {
    deps.storage.setItem(accountKey(LAUNCHER_KEY_PREFIX, owner), JSON.stringify(launcher));
  } catch {
    throw new SiteLaunchError("failed");
  }
}

function readLauncher(deps: SiteLaunchDeps, owner: SiteOwner): StoredLauncher {
  try {
    const stored = JSON.parse(deps.storage.getItem(accountKey(LAUNCHER_KEY_PREFIX, owner)) ?? "null") as StoredLauncher | null;
    if (stored && didKeyFromEd25519(ed25519.getPublicKey(fromBase64Url(stored.d))) === stored.did) return stored;
  } catch {
    // Unreadable: a new key replaces it.
  }
  const secret = deps.randomKey?.() ?? ed25519.utils.randomPrivateKey();
  const fresh = { d: toBase64Url(secret), did: didKeyFromEd25519(ed25519.getPublicKey(secret)) };
  saveLauncher(deps, owner, fresh);
  return fresh;
}

function liveRoot(launcher: StoredLauncher, owner: SiteOwner, nowMs: number): LaunchRoot | null {
  const root = launcher.root;
  if (!root || root.launcherDid !== launcher.did || root.rootDid.toLowerCase() !== ownerDid(owner).toLowerCase()) return null;
  return Date.parse(root.expiresAt) - ROOT_RENEW_MARGIN_MS > nowMs ? root : null;
}

async function request<T>(deps: SiteLaunchDeps, path: string, body?: unknown): Promise<{ status: number; json: T }> {
  let res: Response;
  try {
    res = await deps.fetch(`${SITE_APEX}${path}`, body === undefined
      ? { headers: { Accept: "application/json" } }
      : { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body) });
  } catch {
    throw new SiteLaunchError("failed");
  }
  return { status: res.status, json: ((await res.json().catch(() => null)) ?? {}) as T };
}

async function prepareRoot(deps: SiteLaunchDeps, owner: SiteOwner, launcher: StoredLauncher): Promise<PreparedRoot> {
  const domain = deps.domain ?? launchDomainForOrigin();
  const { status, json } = await request<PreparedRoot>(deps, "/api/v1/launch/root", {
    rootDid: ownerDid(owner),
    launcherDid: launcher.did,
    domain,
  });
  // The account only ever signs for this browser's launcher key and expected domain.
  if (
    status !== 200
    || json.launcherDid !== launcher.did
    || json.domain !== domain
    || typeof json.message !== "string"
    || !json.message.includes(launcher.did)
  ) {
    throw new SiteLaunchError("failed");
  }
  return json;
}

interface LaunchAnswer {
  manifest?: Manifest | null;
  gate?: PreparedLaunch["gate"];
  error?: string;
  redirectsTo?: string | null;
}

const nameOf = (manifest: Manifest | null | undefined, host: string): string => {
  const name = (manifest as { name?: unknown } | null | undefined)?.name;
  return typeof name === "string" && name.trim() !== "" ? name.trim() : host;
};

/** What One can do with `target`, without asking the person anything. Follows one move to another site. */
export async function lookUpSite(tcw: SiteLaunchTcw, target: SiteTarget, deps: SiteLaunchDeps, followed = false): Promise<SiteLookup> {
  const owner = ownerOf(tcw);
  const moved = (to: string | null | undefined) => {
    const next = to ? siteTargetOf(to) : null;
    if (!next || followed) throw new SiteLaunchError("unavailable");
    return lookUpSite(tcw, { host: next.host, path: target.path }, deps, true);
  };

  const { status, json: meta } = await request<SiteMeta>(deps, `/api/v0/sites/${encodeURIComponent(target.host.split(".")[0]!)}`);
  if (status === 404) throw new SiteLaunchError("not_found");
  if (status !== 200) throw new SiteLaunchError("failed");
  if (meta.status === "redirect") return moved(meta.redirectsTo);
  if (meta.status !== "active") throw new SiteLaunchError("unavailable");

  const secret = deps.randomKey?.() ?? ed25519.utils.randomPrivateKey();
  const ready = (manifest: Manifest | null | undefined, gated: boolean, gate: PreparedLaunch["gate"]): SiteLookup => ({
    kind: "ready",
    launch: { target, name: nameOf(manifest, target.host), permissions: sitePermissions(manifest, owner), gated, gate, secret, preparedAt: deps.now() },
  });
  if (!meta.gated) return ready(meta.manifest, false, null);

  const launcher = readLauncher(deps, owner);
  const root = liveRoot(launcher, owner, deps.now());
  if (!root) return { kind: "ask", target, root: await prepareRoot(deps, owner, launcher) };

  const sessionDid = didKeyFromEd25519(ed25519.getPublicKey(secret));
  const issuedAt = isoSeconds(deps.now());
  const link = ["tinycloud.site launch link v1", `site: ${target.host}`, `session: ${sessionDid}`, `root: ${root.nonce}`, `issued: ${issuedAt}`].join("\n");
  const signature = toBase64Url(ed25519.sign(utf8(link), fromBase64Url(launcher.d)));
  const answer = await request<LaunchAnswer>(deps, "/api/v1/launch", { site: target.host, sessionDid, issuedAt, signature, root });
  if (answer.status === 200) return ready(answer.json.manifest, true, answer.json.gate ?? null);
  if (answer.status === 403 && answer.json.error === "not_site_owner") return { kind: "plain", url: siteUrl(target) };
  if (answer.status === 409 && answer.json.redirectsTo) return moved(answer.json.redirectsTo);
  if (answer.status === 401 && answer.json.error?.startsWith("launch_root")) {
    // No longer accepted: ask for a new one.
    const bare = { d: launcher.d, did: launcher.did };
    saveLauncher(deps, owner, bare);
    return { kind: "ask", target, root: await prepareRoot(deps, owner, bare) };
  }
  throw new SiteLaunchError(answer.status === 404 ? "not_found" : "failed");
}

export interface SiteGroupSummary {
  orgId?: string | null;
  handle: string | null;
  displayName: string | null;
}

/** One of the account's own sites, as Your sites shows it. */
export interface OwnSite {
  subdomain: string;
  host: string;
  url: string;
  kind: string;
  /** The name in the site's manifest, or its host. */
  name: string;
  description: string | null;
  status: "active" | "linked" | string;
  redirectsTo: string | null;
  gated: boolean;
  groups: SiteGroupSummary[];
  updatedAt: string | null;
  /** A short-lived preview image on tinycloud.site, when the site has one. */
  screenshotUrl: string | null;
}

export interface LegacyHandleSummary {
  handle: string;
  directoryUrl: string;
}

export interface OwnSitesOverview {
  handle: string | null;
  directoryUrl: string | null;
  legacyHandles: LegacyHandleSummary[];
  plan: string | null;
  siteLimit: number | null;
  activeSiteCount: number;
  sites: OwnSite[];
}

export type OwnSitesLookup =
  | { kind: "sites"; sites: OwnSite[]; overview: OwnSitesOverview }
  /** The account hasn't let One list its sites: `allowOwnSites` asks, once for listing and opening. */
  | { kind: "ask"; root: PreparedRoot };

const SCREENSHOT_PREFIX = `${SITE_APEX}/api/v1/sites/`;

function safeTinyCloudSiteUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const target = siteTargetOf(value);
  return target ? siteUrl({ host: target.host, path: target.path }) : null;
}

function randomNonce(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function ownGroupOf(value: unknown): SiteGroupSummary | null {
  if (typeof value !== "object" || value === null) return null;
  const group = value as Record<string, unknown>;
  const handle = typeof group.handle === "string" && group.handle.trim() !== "" ? group.handle.trim() : null;
  const displayName = typeof group.displayName === "string" && group.displayName.trim() !== "" ? group.displayName.trim() : null;
  if (!handle && !displayName) return null;
  const orgId = typeof group.orgId === "string" && group.orgId.trim() !== "" ? group.orgId.trim() : null;
  return { orgId, handle, displayName };
}

function legacyHandleOf(value: unknown): LegacyHandleSummary | null {
  if (typeof value !== "object" || value === null) return null;
  const entry = value as Record<string, unknown>;
  const handle = typeof entry.handle === "string" && entry.handle.trim() !== "" ? entry.handle.trim() : null;
  const directoryUrl = safeTinyCloudSiteUrl(entry.directoryUrl);
  if (!handle || !directoryUrl) return null;
  return { handle, directoryUrl };
}

function ownSiteOf(value: unknown): OwnSite | null {
  if (typeof value !== "object" || value === null) return null;
  const site = value as Record<string, unknown>;
  const host = typeof site.host === "string" ? site.host : "";
  if (siteTargetOf(host)?.host !== host) return null;
  const subdomain = typeof site.subdomain === "string" && site.subdomain.trim() !== ""
    ? site.subdomain.trim().toLowerCase()
    : host.split(".")[0]!;
  const shot = typeof site.screenshotUrl === "string" && site.screenshotUrl.startsWith(SCREENSHOT_PREFIX) ? site.screenshotUrl : null;
  const name = typeof site.name === "string" && site.name.trim() !== "" ? site.name.trim() : host;
  const description = typeof site.description === "string" && site.description.trim() !== "" ? site.description.trim() : null;
  const kind = typeof site.kind === "string" && site.kind.trim() !== "" ? site.kind.trim() : "default";
  const status = typeof site.status === "string" && site.status.trim() !== "" ? site.status.trim() : "active";
  const redirectsTo = safeTinyCloudSiteUrl(site.redirectsTo);
  const groups = Array.isArray(site.groups)
    ? site.groups.map(ownGroupOf).filter((group): group is SiteGroupSummary => group !== null)
    : [];
  const updatedAt = typeof site.updatedAt === "string" && site.updatedAt.trim() !== "" ? site.updatedAt.trim() : null;
  return {
    subdomain,
    host,
    url: `https://${host}`,
    kind,
    name,
    description,
    status,
    redirectsTo,
    gated: site.gated === true,
    groups,
    updatedAt,
    screenshotUrl: shot,
  };
}

/** The account's own sites on tinycloud.site, newest first, or the one approval that lets One list them. */
export async function listOwnSites(tcw: SiteLaunchTcw, deps: SiteLaunchDeps): Promise<OwnSitesLookup> {
  const owner = ownerOf(tcw);
  const launcher = readLauncher(deps, owner);
  const root = liveRoot(launcher, owner, deps.now());
  if (!root) return { kind: "ask", root: await prepareRoot(deps, owner, launcher) };

  const nonce = deps.randomNonce?.() ?? randomNonce();
  const issuedAt = isoSeconds(deps.now());
  const message = ["tinycloud.site launch list v1", `root: ${root.nonce}`, `nonce: ${nonce}`, `issued: ${issuedAt}`].join("\n");
  const signature = toBase64Url(ed25519.sign(utf8(message), fromBase64Url(launcher.d)));
  const answer = await request<{
    sites?: unknown;
    handle?: unknown;
    directoryUrl?: unknown;
    legacyHandles?: unknown;
    plan?: unknown;
    siteLimit?: unknown;
    activeSiteCount?: unknown;
    error?: string;
  }>(deps, "/api/v1/launch/sites", { root, nonce, issuedAt, signature });
  if (answer.status === 200 && Array.isArray(answer.json.sites)) {
    const sites = answer.json.sites.map(ownSiteOf).filter((site): site is OwnSite => site !== null);
    const handle = typeof answer.json.handle === "string" && answer.json.handle.trim() !== "" ? answer.json.handle.trim() : null;
    const directoryUrl = safeTinyCloudSiteUrl(answer.json.directoryUrl);
    const legacyHandles = Array.isArray(answer.json.legacyHandles)
      ? answer.json.legacyHandles.map(legacyHandleOf).filter((entry): entry is LegacyHandleSummary => entry !== null)
      : [];
    const plan = typeof answer.json.plan === "string" && answer.json.plan.trim() !== "" ? answer.json.plan.trim() : null;
    const siteLimit = typeof answer.json.siteLimit === "number" && Number.isFinite(answer.json.siteLimit) ? answer.json.siteLimit : null;
    const activeSiteCount = typeof answer.json.activeSiteCount === "number" && Number.isFinite(answer.json.activeSiteCount)
      ? answer.json.activeSiteCount
      : sites.filter((site) => site.status === "active").length;
    return {
      kind: "sites",
      sites,
      overview: { handle, directoryUrl, legacyHandles, plan, siteLimit, activeSiteCount, sites },
    };
  }
  if (answer.status === 401 && answer.json.error?.startsWith("launch_root")) {
    // No longer accepted (expired, or from before One could list sites): ask for a new one.
    const bare = { d: launcher.d, did: launcher.did };
    saveLauncher(deps, owner, bare);
    return { kind: "ask", root: await prepareRoot(deps, owner, bare) };
  }
  throw new SiteLaunchError("failed");
}

/** Asks the account once, in OpenKey, to let One list its sites and open its gated sites. Both then go straight through. */
export async function allowOwnSites(tcw: SiteLaunchTcw, prepared: PreparedRoot, deps: SiteLaunchDeps): Promise<void> {
  const owner = ownerOf(tcw);
  const launcher = readLauncher(deps, owner);
  if (prepared.launcherDid !== launcher.did) throw new SiteLaunchError("failed");
  const { message, ...fields } = prepared;
  const signature = await deps.signRoot(message);
  saveLauncher(deps, owner, { d: launcher.d, did: launcher.did, root: { ...fields, signature } });
}

/** True when the node answered 200 but doesn't host the space: this account has never used it. */
function skippedByNode(error: unknown): boolean {
  const cause = error instanceof Error ? (error.cause as { success?: unknown; skipped?: unknown } | undefined) : undefined;
  return cause?.success === true && Array.isArray(cause.skipped) && cause.skipped.length > 0;
}

/**
 * Gives the site what `prepared` lists and resolves the address to open. Throws "declined" when the account says no in
 * OpenKey, and "changed" when the site now asks for something else than the list the person saw.
 */
export async function finishLaunch(tcw: SiteLaunchTcw, prepared: PreparedLaunch, deps: SiteLaunchDeps): Promise<string> {
  ownerOf(tcw);
  const { target, permissions } = prepared;
  if (permissions.length > 0 && !tcw.hasPermissions(permissions) && !(await deps.stepUp(permissions))) throw new SiteLaunchError("declined");

  let launch = prepared;
  if (launch.gate && deps.now() - launch.preparedAt > GATE_PASS_FRESH_MS) {
    const again = await lookUpSite(tcw, target, deps);
    if (again.kind !== "ready" || again.launch.target.host !== target.host
      || permissionsFingerprint(again.launch.permissions) !== permissionsFingerprint(permissions)) throw new SiteLaunchError("changed");
    launch = again.launch;
  }

  const publicKey = ed25519.getPublicKey(launch.secret);
  const sessionDid = didKeyFromEd25519(publicKey);
  const bySpace = new Map<string, PermissionEntry[]>();
  for (const entry of permissions) bySpace.set(entry.space!, [...(bySpace.get(entry.space!) ?? []), entry]);
  const grants: Array<{ spaceId: string; delegation: string; cid: string }> = [];
  let exp = deps.now() + SITE_GRANT_LIFETIME_MS;
  for (const entries of bySpace.values()) {
    try {
      const { delegation } = await tcw.delegateTo(sessionDid, entries, { expiry: SITE_GRANT_LIFETIME_MS, disableSubDelegation: true, requireActivation: true });
      grants.push({ spaceId: delegation.spaceId, delegation: serializeDelegation(delegation), cid: delegation.cid });
      exp = Math.min(exp, new Date(delegation.expiry).getTime());
    } catch (error) {
      if (!skippedByNode(error)) throw error;
    }
  }

  // Nothing to hand over: the site's own address is enough.
  if (grants.length === 0 && !launch.gate) return siteUrl(target);
  const payload = {
    v: 1,
    site: target.host,
    did: sessionDid,
    key: { kty: "OKP", crv: "Ed25519", x: toBase64Url(publicKey), d: toBase64Url(launch.secret) },
    exp,
    ...(tcw.hosts?.[0]?.startsWith("https://") ? { host: new URL(tcw.hosts[0]).origin } : {}),
    grants,
    ...(launch.gate ? { gate: launch.gate } : {}),
  };
  return `${siteUrl(target)}#tc-launch=${toBase64Url(utf8(JSON.stringify(payload)))}`;
}

/** A site this account opened from One, and the permissions it had then (`permissionsFingerprint`). */
export interface RecentSite {
  host: string;
  name: string;
  approved: string;
}

export function readRecentSites(storage: Pick<Storage, "getItem">, owner: SiteOwner): RecentSite[] {
  try {
    const stored = JSON.parse(storage.getItem(accountKey(RECENT_SITES_PREFIX, owner)) ?? "[]") as unknown;
    return Array.isArray(stored)
      ? (stored as RecentSite[]).filter((site) => siteTargetOf(String(site?.host))?.host === site.host && typeof site.name === "string" && typeof site.approved === "string")
      : [];
  } catch {
    return [];
  }
}

export function rememberSite(storage: Pick<Storage, "getItem" | "setItem">, owner: SiteOwner, launch: PreparedLaunch): RecentSite[] {
  const site = { host: launch.target.host, name: launch.name, approved: permissionsFingerprint(launch.permissions) };
  const sites = [site, ...readRecentSites(storage, owner).filter((other) => other.host !== site.host)].slice(0, MAX_RECENT_SITES);
  try {
    storage.setItem(accountKey(RECENT_SITES_PREFIX, owner), JSON.stringify(sites));
  } catch {
    // Not remembered: next time shows the list again.
  }
  return sites;
}
