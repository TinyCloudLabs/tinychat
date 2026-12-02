// Main's read access to the owner's data: the settings API and the delegation the owner's browser signs for it.
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { DEFAULT_REQUEST_HEADER_NAME, DEFAULT_REQUEST_HEADER_VALUE, SessionStore } from "@tinyboilerplate/client";
import { CID } from "multiformats/cid";
import { serializePortableDelegation, toPortableDelegation } from "../lib/agentDelegation";
import { BOT_GRANT_MAX_LIFETIME_MS, PRIMARY_READ_GRANT_MAX_MS, primaryReadGrantLifetime } from "./botGrantLifetime";

import { BotsError, BotsRouteMissing } from "./botsApi";
import { READ_AREAS, readAreaPermissions, type ReadArea } from "./trustbotReadAreas";
import { mintTelegramReadGrant } from "./telegramReadConsent";
import type { ChatReadAccessApi } from "./chatReadAccessApi";
import { forgetPendingReadRevoke, pendingReadRevokes, rememberPendingReadRevoke } from "./readRevokePending";

export type ReadAreaState = "off" | "on" | "ended";

export interface ReadSettings {
  serviceDid: string;
  /** When the signed grant ends, in ms since the epoch; null when there is none. */
  expiresAt: number | null;
  /** The stored grant, for the owner's own revoke at the node; null when there is none. */
  grantCid: string | null;
  telegramGrantCid?: string | null;
  telegramExpiresAt?: number | null;
  areas: Record<Exclude<ReadArea, "telegram">, ReadAreaState> & Partial<Record<"telegram", ReadAreaState>>;
  /** Primary areas the owner explicitly turned off; default auto-provisioning never re-enables them. */
  disabledAreas?: Exclude<ReadArea, "telegram">[];
  standingAvailable?: true;
}

/** What turning a read area on or off needs. */
export interface ReadAreaApi {
  readSettings(): Promise<ReadSettings>;
  setReadArea(area: ReadArea, enabled: boolean, grant?: ReadGrant): Promise<ReadSettings>;
  setReadAreas?(areas: Exclude<ReadArea, "telegram">[], grant: ReadGrant): Promise<ReadSettings>;
  signReadGrant(serviceDid: string, areas: ReadArea[]): Promise<ReadGrant>;
  /** Revokes a grant the owner signed, at the node; throws when the node does not confirm it. */
  revokeReadGrant(cid: string): Promise<void>;
  stopStandingArea?(area: ReadArea): Promise<void>;
  /** Per-chat controls supplied by the owner's settings surface. */
  chatReadAccess?: ChatReadAccessApi;
}

export interface ReadGrant {
  serialized: string;
  siwe: string;
  signature: string;
}

const PRIMARY_READ_AREAS = ["meetings", "feed_chats"] as const;
const RENEWAL_MAX_LIFETIME_MS = PRIMARY_READ_GRANT_MAX_MS - 60_000;
const STATES: readonly ReadAreaState[] = ["off", "on", "ended"];

const base = import.meta.env.VITE_BACKEND_URL || `${globalThis.location?.protocol ?? "http:"}//localhost:3014`;
const currentSession = () => new SessionStore("xyz.tinycloud.tinychat:session");

function renewalLifetime(siwe: string, bearer: string | null, now = Date.now()): number {
  return Math.min(RENEWAL_MAX_LIFETIME_MS, primaryReadGrantLifetime(siwe, bearer, now));
}

function toReadSettings(payload: unknown): ReadSettings {
  const value = (payload ?? {}) as {
    serviceDid?: unknown; expiresAt?: unknown; grantCid?: unknown; standingAvailable?: unknown;
    areas?: Record<string, unknown>; disabledAreas?: unknown; telegramGrantCid?: unknown; telegramExpiresAt?: unknown;
  };
  if (typeof value.serviceDid !== "string" || (value.expiresAt !== null && typeof value.expiresAt !== "number")) throw new BotsError("failed");
  const areas = {} as ReadSettings["areas"];
  for (const area of Object.keys(READ_AREAS) as ReadArea[]) {
    const state = value.areas?.[area];
    // Telegram is reported only by backends that hold its separate grant.
    if (area === "telegram" && state === undefined) continue;
    areas[area] = STATES.includes(state as ReadAreaState) ? state as ReadAreaState : "off";
  }
  const disabledAreas = Array.isArray(value.disabledAreas)
    ? value.disabledAreas.filter((area): area is Exclude<ReadArea, "telegram"> => area === "meetings" || area === "feed_chats")
    : undefined;
  const settings: ReadSettings = {
    serviceDid: value.serviceDid, expiresAt: value.expiresAt, grantCid: typeof value.grantCid === "string" ? value.grantCid : null, areas,
    ...(disabledAreas !== undefined ? { disabledAreas } : {}),
    ...(value.standingAvailable === true ? { standingAvailable: true } : {}),
  };
  if (areas.telegram === undefined) return settings;
  return { ...settings,
    telegramGrantCid: typeof value.telegramGrantCid === "string" ? value.telegramGrantCid : null,
    telegramExpiresAt: typeof value.telegramExpiresAt === "number" ? value.telegramExpiresAt : null };
}

async function request(method: "GET" | "PUT", path: string, body?: unknown): Promise<unknown> {
  const token = currentSession().getToken();
  if (!token) throw new BotsError("signed_out");
  let response: Response;
  try {
    response = await fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        [DEFAULT_REQUEST_HEADER_NAME]: DEFAULT_REQUEST_HEADER_VALUE,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new BotsError("failed");
  }
  if (response.status === 401) throw new BotsError("signed_out");
  if (response.status === 400) throw new BotsError("invalid");
  if (response.status === 404) throw new BotsRouteMissing();
  if (!response.ok) throw new BotsError("failed");
  return response.json().catch(() => null);
}

/** Main's read settings; throws BotsRouteMissing when the account has no such feature. */
export function readSettings(): Promise<ReadSettings> {
  return request("GET", "/api/bots/main/reads").then(toReadSettings);
}

/** Turns one area on (with a grant covering every area that will be on) or off. */
export async function setReadArea(area: ReadArea, enabled: boolean, grant?: ReadGrant): Promise<ReadSettings> {
  if (enabled && !grant) throw new Error("read_grant_missing");
  return request("PUT", `/api/bots/main/reads/${area}`, enabled ? { enabled: true, grant } : { enabled: false }).then(toReadSettings);
}

/** Turns one or more primary areas (meetings, feed_chats) on in a single round-trip with one combined grant. */
export async function setReadAreas(areas: Exclude<ReadArea, "telegram">[], grant: ReadGrant): Promise<ReadSettings> {
  if (areas.length === 0) throw new Error("read_areas_missing");
  return request("PUT", "/api/bots/main/reads/bulk", { enabled: true, areas, grant }).then(toReadSettings);
}

const revokedReadGrant = new WeakMap<TinyCloudWeb, string>();
/** The revokes awaiting the owner's signature, from an Off or a retry. The owner's window shows one at a time. */
const revokesInFlight = new WeakMap<TinyCloudWeb, number>();
/**
 * The grants this handle has already tried to revoke, from an Off or a retry. The app builds a new handle at each
 * sign-in, and a session renewal installs into the same handle with a new backend token, so the handle is what marks
 * one sign-in.
 */
const retriedGrants = new WeakMap<TinyCloudWeb, Set<string>>();

/** Revokes a read grant at the node, as the owner who signed it: the node takes a revocation only from them. */
export async function revokeReadGrant(tcw: TinyCloudWeb, cid: string): Promise<void> {
  if (revokedReadGrant.get(tcw) !== cid) {
    // The owner's window for this grant opens now, so this attempt is the handle's one try: a retry waits for the next sign-in.
    let tried = retriedGrants.get(tcw);
    if (!tried) retriedGrants.set(tcw, tried = new Set());
    tried.add(cid);
    revokesInFlight.set(tcw, (revokesInFlight.get(tcw) ?? 0) + 1);
    try {
      const revoked = await tcw.revokeDelegation(cid);
      if (!revoked.ok) throw new Error("read_revoke_failed");
    } finally {
      revokesInFlight.set(tcw, (revokesInFlight.get(tcw) ?? 1) - 1);
    }
    revokedReadGrant.set(tcw, cid);
  }
  await clearReplacedReadGrant(cid);
}

async function clearReplacedReadGrant(cid: string): Promise<void> {
  await request("PUT", "/api/bots/main/reads/renewal/revoked", { cid });
}

/** Whether this handle already asked the owner to end the grant and the node did not confirm. One the node confirmed needs no window: only its acknowledgement is left. */
function triedWithoutConfirm(tcw: TinyCloudWeb, cid: string): boolean {
  return retriedGrants.get(tcw)?.has(cid) === true && revokedReadGrant.get(tcw) !== cid;
}

/** A revoke that fails leaves the grant to its end date (7 days at most); the change the owner asked for still happens. */
async function revokeQuietly(api: Pick<ReadAreaApi, "revokeReadGrant">, cid: string): Promise<boolean> {
  try {
    await api.revokeReadGrant(cid);
    return true;
  } catch {
    return false;
  }
}

/** A change to the settings; `revokePending` is set when the grant's revoke at the node did not finish, and says whether it is kept for a retry. */
export type ReadChange = ReadSettings & { revokePending?: { retrying: boolean } };

/** Keeps a grant whose revoke did not finish, on this device, for the next tick; call it once the owner's Off has saved. */
function keepForRetry(cid: string, expiresAt: number | null | undefined, maxMs: number = PRIMARY_READ_GRANT_MAX_MS): boolean {
  return rememberPendingReadRevoke(currentSession().getAddress(), cid, expiresAt ?? Date.now() + maxMs);
}

/** A hung node call must not hold the renewal tick (`renewing`), which keeps every grant renewed. */
const RETRY_REVOKE_TIMEOUT_MS = 10_000;

/**
 * Retries the revokes the owner's earlier Off left unfinished; each one the node confirms is dropped. Ending a grant
 * takes the owner's signature in the OpenKey window, so each grant is tried once per sign-in: a window the owner
 * dismissed, or a call that failed or hung, is not tried again until the next sign-in. No retry starts while a revoke is
 * awaiting the owner. One that hangs ends this tick's retries.
 */
async function retryPendingRevokes(tcw: TinyCloudWeb, api: Pick<ReadAreaApi, "revokeReadGrant">): Promise<void> {
  const address = currentSession().getAddress();
  let tried = retriedGrants.get(tcw);
  if (!tried) retriedGrants.set(tcw, tried = new Set());
  for (const { cid } of pendingReadRevokes(address)) {
    if ((revokesInFlight.get(tcw) ?? 0) > 0) return;
    if (triedWithoutConfirm(tcw, cid)) continue;
    tried.add(cid);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const hung = new Promise<"hung">(resolve => { timer = setTimeout(() => resolve("hung"), RETRY_REVOKE_TIMEOUT_MS); });
    try {
      const outcome = await Promise.race([revokeQuietly(api, cid), hung]);
      if (outcome === "hung") return;
      if (outcome) forgetPendingReadRevoke(address, cid);
    } finally {
      clearTimeout(timer);
    }
  }
}

function signedGrantCid(grant: ReadGrant): string | undefined {
  try {
    const cid = JSON.parse(grant.serialized)?.cid;
    return typeof cid === "string" && cid ? cid : undefined;
  } catch {
    return undefined;
  }
}

async function replaceReadGrant(
  api: Pick<ReadAreaApi, "signReadGrant" | "revokeReadGrant">,
  saved: ReadSettings,
  areas: ReadArea[],
  store: (grant: ReadGrant) => Promise<ReadSettings>,
  scope: "primary" | "telegram" = "primary",
): Promise<ReadSettings> {
  const grant = await api.signReadGrant(saved.serviceDid, areas);
  const previousCid = scope === "telegram" ? saved.telegramGrantCid : saved.grantCid;
  try {
    const stored = await store(grant);
    const storedCid = scope === "telegram" ? stored.telegramGrantCid : stored.grantCid;
    if (previousCid && previousCid !== storedCid) await revokeQuietly(api, previousCid);
    return stored;
  } catch (error) {
    // An explicit refusal means the replacement is safe to revoke. A lost response may follow a committed save.
    if (error instanceof BotsError && (error.code === "invalid" || error.code === "signed_out" || error instanceof BotsRouteMissing)) {
      const cid = signedGrantCid(grant);
      if (cid && cid !== previousCid) await revokeQuietly(api, cid);
    }
    throw error;
  }
}

export function readAreasDueForRenewal(
  saved: ReadSettings, renewAfter: number, siwe: string, now = Date.now(), bearer?: string | null,
): ReadArea[] {
  if (!saved.grantCid || saved.expiresAt === null) return [];
  const lifetime = renewalLifetime(siwe, bearer === undefined ? currentSession().getToken() : bearer, now);
  if (!Number.isFinite(lifetime) || lifetime < 60_000 ||
      Math.floor((now + lifetime) / 1000) * 1000 <= saved.expiresAt) return [];
  const areas = Object.keys(saved.areas) as ReadArea[];
  return areas.filter(area => area !== "telegram" && (saved.areas[area] === "ended" || (saved.areas[area] === "on" && now > renewAfter)));
}

const defaultProvisioning = new WeakMap<TinyCloudWeb, Promise<boolean>>();

/**
 * Idempotent default-ON bootstrap for primary TrustBot read scopes (`meetings` and `feed_chats`).
 * Fails closed if `readSettings()` errors or times out, never touches any area in `disabledAreas`,
 * never touches `telegram`, and silently mints one combined delegation only when the session already holds authority.
 */
export function ensureDefaultTrustBotReads(
  tcw: TinyCloudWeb,
  api: {
    readSettings: () => Promise<ReadSettings>;
    setReadAreas: (areas: Exclude<ReadArea, "telegram">[], grant: ReadGrant) => Promise<ReadSettings>;
    signReadGrant: (serviceDid: string, areas: ReadArea[]) => Promise<ReadGrant>;
    revokeReadGrant: (cid: string) => Promise<void>;
  } = {
    readSettings,
    setReadAreas,
    signReadGrant: (did, areas) => signReadGrant(tcw, did, areas),
    revokeReadGrant: (cid) => revokeReadGrant(tcw, cid),
  },
): Promise<boolean> {
  const inflight = defaultProvisioning.get(tcw);
  if (inflight) return inflight;
  const run = (async () => {
    try {
      const settings = await api.readSettings();
      const disabled = new Set(settings.disabledAreas ?? []);
      const wanted = PRIMARY_READ_AREAS.filter((area) => !disabled.has(area));
      if (wanted.length === 0) return false;
      if (wanted.every((area) => settings.areas[area] === "on")) return false;
      const permissions = readAreaPermissions(wanted);
      if (!tcw.hasPermissions(permissions)) {
        warnDefaultReadsSkipped("read_authority_missing");
        return false;
      }
      await replaceReadGrant(
        { signReadGrant: api.signReadGrant, revokeReadGrant: api.revokeReadGrant },
        settings,
        [...wanted],
        (grant) => api.setReadAreas([...wanted], grant),
      );
      return true;
    } catch (error) {
      warnDefaultReadsSkipped(defaultReadsFailureCode(error));
      return false;
    }
  })().finally(() => {
    if (defaultProvisioning.get(tcw) === run) defaultProvisioning.delete(tcw);
  });
  defaultProvisioning.set(tcw, run);
  return run;
}

/** The one console line a skipped default provision leaves: a reason code only, never a value, token or account. */
function warnDefaultReadsSkipped(code: string): void {
  console.warn(`[trustbot-reads] default reads skipped: ${code}`);
}

/** A closed code for a failed provision: a known read_* code, a Bots error code, or "failed". Never the error's own text. */
function defaultReadsFailureCode(error: unknown): string {
  if (error instanceof BotsError) return `bots_${error.code}`;
  if (error instanceof Error && /^read_[a-z_]+$/.test(error.message)) return error.message;
  return "failed";
}

let renewing = false;

/** The Home renewal tick silently replaces a grant only when the current session can extend it. */
export async function ensureTrustBotReadGrant(tcw: TinyCloudWeb): Promise<boolean> {
  if (renewing) return false;
  renewing = true;
  try {
    const token = currentSession().getToken();
    if (!token) return false;
    const api = {
      signReadGrant: (did: string, areas: ReadArea[]) => signReadGrant(tcw, did, areas, true),
      revokeReadGrant: (cid: string) => revokeReadGrant(tcw, cid),
    };
    await retryPendingRevokes(tcw, api);
    if (currentSession().getToken() !== token) return false;
    const payload = await request("GET", "/api/bots/main/reads/renewal");
    const saved = toReadSettings(payload);
    const { renewAfter, replacedGrantCid } = payload as { renewAfter?: unknown; replacedGrantCid?: unknown };
    if (currentSession().getToken() !== token) return false;
    let recovered = false;
    if (typeof replacedGrantCid === "string") {
      let valid = true;
      try { CID.parse(replacedGrantCid); } catch { valid = false; }
      if (!valid || replacedGrantCid === saved.grantCid) await clearReplacedReadGrant(replacedGrantCid);
      else if (!triedWithoutConfirm(tcw, replacedGrantCid) && (revokesInFlight.get(tcw) ?? 0) === 0) {
        // Ending a grant takes the owner's signature: a grant this handle has tried, or a window still open, waits for the next sign-in.
        recovered = await revokeQuietly(api, replacedGrantCid);
      }
    }
    const session = tcw.session();
    if (typeof renewAfter !== "number" || !session?.siwe || !session.signature ||
        currentSession().getToken() !== token) return recovered;
    const areas = readAreasDueForRenewal(saved, renewAfter, session.siwe, Date.now(), token);
    if (areas.length === 0) return recovered;
    await replaceReadGrant(api, saved, areas, grant => {
      if (currentSession().getToken() !== token) throw new Error("read_session_changed");
      return request("PUT", "/api/bots/main/reads/renewal", {
        enabled: true, grant, replaces: saved.grantCid,
      }).then(toReadSettings);
    });
    return true;
  } catch {
    return false;
  } finally {
    renewing = false;
  }
}

/**
 * Turns `area` on or off from the settings last read. On: signs one grant for every area that will be on, stores it,
 * then revokes the grant it replaced. Off: when no other area stays on, revokes the grant, then turns the area off. A
 * revoke the node did not confirm does not stop the Off; the grant is kept on this device for the next renewal tick,
 * and the result says `revokePending` so the owner is told.
 */
export async function changeReadArea(api: ReadAreaApi, saved: ReadSettings, area: ReadArea, enabled: boolean): Promise<ReadChange> {
  if (area === "telegram") {
    if (enabled) return replaceReadGrant(api, saved, ["telegram"], grant => api.setReadArea(area, true, grant), "telegram");
    const cid = saved.telegramGrantCid;
    const revoked = cid ? await revokeQuietly(api, cid) : true;
    const result = await api.setReadArea(area, false);
    if (revoked || !cid) return result;
    const retrying = keepForRetry(cid, saved.telegramExpiresAt, BOT_GRANT_MAX_LIFETIME_MS);
    return { ...result, revokePending: { retrying } };
  }
  const names = (Object.keys(saved.areas) as ReadArea[]).filter(name => name !== "telegram");
  const others = names.filter((name) => name !== area && saved.areas[name] === "on");
  if (enabled) {
    const areas = names.filter(name => name === area || others.includes(name));
    return replaceReadGrant(api, saved, areas, grant => api.setReadArea(area, true, grant));
  }
  if (saved.standingAvailable) await api.stopStandingArea?.(area);
  const cid = others.length === 0 ? saved.grantCid : null;
  const revoked = cid ? await revokeQuietly(api, cid) : true;
  const result = await api.setReadArea(area, false);
  if (revoked || !cid) return result;
  const retrying = keepForRetry(cid, saved.expiresAt);
  return { ...result, revokePending: { retrying } };
}

/**
 * Signs one delegation to `serviceDid` covering the listed areas, from authority the session already holds. Refuses
 * rather than opening a wallet prompt, and refuses when the signed-in session changes while it signs.
 */
export async function signReadGrant(tcw: TinyCloudWeb, serviceDid: string, areas: ReadArea[], renewal = false): Promise<ReadGrant> {
  if (!/^did:pkh:eip155:1:0x[a-fA-F0-9]{40}$/.test(serviceDid)) throw new Error("read_signer_invalid");
  const sessions = currentSession();
  const token = sessions.getToken();
  const address = sessions.getAddress()?.toLowerCase();
  if (!token || !address) throw new Error("read_signed_out");
  const session = tcw.session();
  if (!session?.siwe || !session.signature) throw new Error("read_session_missing");
  if (areas.includes("telegram")) {
    if (areas.length !== 1 || renewal) throw new Error("read_areas_invalid");
    const grant = await mintTelegramReadGrant(tcw, serviceDid);
    const latest = currentSession();
    if (latest.getToken() !== token || latest.getAddress()?.toLowerCase() !== address) throw new Error("read_session_changed");
    return grant;
  }
  const lifetime = renewal ? renewalLifetime(session.siwe, token) : primaryReadGrantLifetime(session.siwe, token);
  if (!Number.isFinite(lifetime) || lifetime < 60_000) throw new Error("read_session_expired");
  const permissions = readAreaPermissions(areas);
  if (permissions.length === 0) throw new Error("read_areas_missing");
  // Check authority before delegateTo, which could otherwise try runtime permission escalation.
  if (!tcw.hasPermissions(permissions)) throw new Error("read_authority_missing");
  const result = await tcw.delegateTo(serviceDid, permissions, { expiry: lifetime });
  if (result.prompted) throw new Error("read_unexpected_approval");
  const portable = toPortableDelegation(result.delegation, address, 1, tcw.hosts[0] ?? "https://tee.node.tinycloud.xyz");
  const serialized = await serializePortableDelegation(portable);
  const latest = currentSession();
  if (latest.getToken() !== token || latest.getAddress()?.toLowerCase() !== address) throw new Error("read_session_changed");
  return { serialized, siwe: session.siwe, signature: session.signature };
}
