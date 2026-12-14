// KV-backed store for OpenKey match-only grant metadata, pending peer invites,
// and authenticated cross-device OpenKey `/result` claiming.
//
// OpenKey binds both results and grants to the requesting OAuth client. Keep native
// grants together but never replace or probe a browser grant from the native apps.
// All KV operations run sequentially (TinyCloud drops concurrent requests on one space).
import { CONNECTORS_KV_PREFIX } from "@tinyboilerplate/core";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { appPlatform } from "../platform";
import type { VoiceprintDelegationCandidate } from "./voiceprintMatchClient";

const root = `${CONNECTORS_KV_PREFIX}/biometrics${appPlatform() === "web" ? "" : "/native"}`;
const VOICEPRINT_DELEGATION_PREFIX = `${root}/delegations/v1/`;
const VOICEPRINT_PENDING_INVITE_PREFIX = `${root}/pending-invites/v1/`;
const DELEGATE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const LINK_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export interface StoredVoiceprintDelegation {
  schema: "tinycloud.tinychat.voiceprint-delegation/v1";
  /** OpenKey delegation CID. Neither the signed grant nor a voiceprint belongs in this space. */
  delegateId: string;
  displayName: string;
  ownerDid: string;
  expiresAt: string;
  savedAt: string;
  lastUsedAt?: string;
}

export interface PendingVoiceprintInvite {
  schema: "tinycloud.tinychat.voiceprint-pending-invite/v1";
  linkId: string;
  shareUrl: string;
  recipientHint?: string;
  createdAt: string;
  expiresAt: string;
}

export interface ParsedBiometricConsentCallback {
  delegationCid: string;
  ownerDid: string;
  optionalDisplayName: string | null;
  purpose: "voiceprint_peer_match";
  expiresAt: string;
  biometricOnly: true;
  linkId: string;
}

export function voiceprintDelegationKey(delegateId: string): string {
  return `${VOICEPRINT_DELEGATION_PREFIX}${delegateId}`;
}

export function voiceprintPendingInviteKey(linkId: string): string {
  return `${VOICEPRINT_PENDING_INVITE_PREFIX}${linkId}`;
}

/** Resolves the OpenKey API origin from `VITE_OPENKEY_API_URL` or the configured OpenKey web host. */
export function resolveOpenKeyApiOrigin(openkeyWebOrigin: string): string {
  try {
    const envVal = (import.meta.env as Record<string, unknown>).VITE_OPENKEY_API_URL;
    if (typeof envVal === "string" && envVal.trim()) return envVal.trim().replace(/\/+$/, "");
  } catch {
    // ignore outside Vite
  }
  const clean = openkeyWebOrigin.trim().replace(/\/+$/, "");
  try {
    const url = new URL(clean);
    if (url.hostname === "localhost" || url.hostname === "127.0.0.1") {
      return `${url.protocol}//${url.hostname}:4100`;
    }
    if (url.hostname === "openkey.so") return "https://api.openkey.so";
    return clean;
  } catch {
    return "https://api.openkey.so";
  }
}

/** Allowlist metadata from a claimed result, discarding the signed grant and any legacy template. */
export function parseBiometricConsentCallbackObject(raw: unknown): ParsedBiometricConsentCallback | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const c = raw as Record<string, unknown>;
  if (
    typeof c.delegationCid !== "string" || !DELEGATE_ID_RE.test(c.delegationCid) ||
    typeof c.ownerDid !== "string" || !c.ownerDid.startsWith("did:") ||
    typeof c.expiresAt !== "string" || !Number.isFinite(Date.parse(c.expiresAt)) ||
    c.biometricOnly !== true || c.purpose !== "voiceprint_peer_match" ||
    typeof c.linkId !== "string" || !LINK_ID_RE.test(c.linkId)
  ) {
    return null;
  }
  const optionalDisplayName = typeof c.optionalDisplayName === "string" && c.optionalDisplayName.trim() !== ""
    ? c.optionalDisplayName.trim()
    : null;
  return {
    delegationCid: c.delegationCid,
    ownerDid: c.ownerDid,
    optionalDisplayName,
    purpose: c.purpose,
    expiresAt: c.expiresAt,
    biometricOnly: true,
    linkId: c.linkId,
  };
}

/** Project both legacy v1 records and new writes onto the same metadata-only shape. */
function parseStoredEntry(raw: unknown): StoredVoiceprintDelegation | null {
  let obj: unknown = raw;
  if (typeof raw === "string") {
    try { obj = JSON.parse(raw); } catch { return null; }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const r = obj as Record<string, unknown>;
  if (
    typeof r.delegateId !== "string" || !DELEGATE_ID_RE.test(r.delegateId) ||
    typeof r.displayName !== "string" || r.displayName.trim() === "" ||
    typeof r.ownerDid !== "string" || !r.ownerDid.startsWith("did:") ||
    typeof r.expiresAt !== "string" || !Number.isFinite(Date.parse(r.expiresAt))
  ) {
    return null;
  }
  return {
    schema: "tinycloud.tinychat.voiceprint-delegation/v1",
    delegateId: r.delegateId,
    displayName: r.displayName.trim(),
    ownerDid: r.ownerDid,
    expiresAt: r.expiresAt,
    savedAt: typeof r.savedAt === "string" ? r.savedAt : new Date().toISOString(),
    ...(typeof r.lastUsedAt === "string" ? { lastUsedAt: r.lastUsedAt } : {}),
  };
}

function parsePendingInvite(raw: unknown): PendingVoiceprintInvite | null {
  let obj: unknown = raw;
  if (typeof raw === "string") {
    try { obj = JSON.parse(raw); } catch { return null; }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const r = obj as Record<string, unknown>;
  if (
    typeof r.linkId !== "string" || !LINK_ID_RE.test(r.linkId) ||
    typeof r.shareUrl !== "string" || !r.shareUrl ||
    typeof r.expiresAt !== "string" || !Number.isFinite(Date.parse(r.expiresAt))
  ) {
    return null;
  }
  return {
    schema: "tinycloud.tinychat.voiceprint-pending-invite/v1",
    linkId: r.linkId,
    shareUrl: r.shareUrl,
    ...(typeof r.recipientHint === "string" && r.recipientHint.trim() ? { recipientHint: r.recipientHint.trim() } : {}),
    createdAt: typeof r.createdAt === "string" ? r.createdAt : new Date().toISOString(),
    expiresAt: r.expiresAt,
  };
}

export async function saveVoiceprintDelegation(
  tcw: TinyCloudWeb,
  input: Omit<StoredVoiceprintDelegation, "schema" | "savedAt"> & { savedAt?: string },
): Promise<boolean> {
  const record = parseStoredEntry(input);
  if (!record) return false;
  const space = tcw;
  const res = await space.kv.put(voiceprintDelegationKey(record.delegateId), JSON.stringify(record));
  if (!res.ok) return false;
  // Supersede older grants for this peer so renewals never produce duplicate matches.
  const listed = await space.kv.list({ path: VOICEPRINT_DELEGATION_PREFIX, source: "network" });
  if (listed.ok && Array.isArray(listed.data?.keys)) {
    const ownKey = voiceprintDelegationKey(record.delegateId);
    for (const key of listed.data.keys) {
      if (key === ownKey || !key.startsWith(VOICEPRINT_DELEGATION_PREFIX)) continue;
      const item = await space.kv.get(key);
      if (!item.ok) continue;
      const entry = parseStoredEntry(item.data?.data);
      if (entry && entry.ownerDid === record.ownerDid && entry.delegateId !== record.delegateId) {
        await kvDeleteKey(tcw, key).catch(() => undefined);
      }
    }
  }
  return true;
}

async function kvDeleteKey(tcw: TinyCloudWeb, key: string): Promise<boolean> {
  const space = tcw;
  const kv = space.kv as {
    delete?: (k: string) => Promise<{ ok: boolean }>;
    del?: (k: string) => Promise<{ ok: boolean }>;
  };
  const fn = kv.delete ?? kv.del;
  if (!fn) return false;
  const res = await fn.call(space.kv, key);
  return res.ok;
}

export async function deleteVoiceprintDelegation(tcw: TinyCloudWeb, delegateId: string): Promise<boolean> {
  if (!DELEGATE_ID_RE.test(delegateId)) return false;
  return kvDeleteKey(tcw, voiceprintDelegationKey(delegateId));
}

/**
 * Loads all non-expired voiceprint delegations from `tcw.kv` sequentially (respecting TinyCloud's single-lane rule).
 */
async function kvListKeys(tcw: TinyCloudWeb, path: string): Promise<string[] | null> {
  const first = await tcw.kv.list({ path, source: "network" });
  if (first.ok && Array.isArray(first.data?.keys)) return first.data.keys;
  await new Promise((r) => setTimeout(r, 350));
  const retry = await tcw.kv.list({ path, source: "network" });
  if (retry.ok && Array.isArray(retry.data?.keys)) return retry.data.keys;
  return null;
}

export async function loadActiveVoiceprintDelegations(
  tcw: TinyCloudWeb,
  options: { signal?: AbortSignal; nowMs?: number } = {},
): Promise<VoiceprintDelegationCandidate[]> {
  const space = tcw;
  const nowMs = options.nowMs ?? Date.now();
  const keys = await kvListKeys(space, VOICEPRINT_DELEGATION_PREFIX);
  if (!keys) return [];

  const entries: StoredVoiceprintDelegation[] = [];
  for (const key of keys) {
    if (options.signal?.aborted) break;
    if (!key.startsWith(VOICEPRINT_DELEGATION_PREFIX)) continue;
    const item = await space.kv.get(key);
    if (!item.ok) continue;
    const entry = parseStoredEntry(item.data?.data);
    if (!entry) continue;
    if (Date.parse(entry.expiresAt) <= nowMs) continue;
    entries.push(entry);
  }
  // Keep the newest active grant per peer even if an older key could not be deleted.
  entries.sort((a, b) => Date.parse(b.savedAt) - Date.parse(a.savedAt) || Date.parse(b.expiresAt) - Date.parse(a.expiresAt));
  const seenOwners = new Set<string>();
  const candidates: VoiceprintDelegationCandidate[] = [];
  for (const entry of entries) {
    if (seenOwners.has(entry.ownerDid)) continue;
    seenOwners.add(entry.ownerDid);
    candidates.push({
      delegateId: entry.delegateId,
      displayName: entry.displayName,
      lastUsedAt: entry.lastUsedAt ?? entry.savedAt,
      ownerDid: entry.ownerDid,
      expiresAt: entry.expiresAt,
    });
  }
  return candidates;
}

export async function saveBiometricConsentCallback(
  tcw: TinyCloudWeb,
  callback: ParsedBiometricConsentCallback,
  fallbackDisplayName = "Enrolled Speaker",
): Promise<boolean> {
  return saveVoiceprintDelegation(tcw, {
    delegateId: callback.delegationCid,
    displayName: callback.optionalDisplayName ?? fallbackDisplayName,
    ownerDid: callback.ownerDid,
    expiresAt: callback.expiresAt,
  });
}

export async function listPendingVoiceprintInvites(
  tcw: TinyCloudWeb,
  options: { nowMs?: number } = {},
): Promise<PendingVoiceprintInvite[]> {
  const space = tcw;
  const nowMs = options.nowMs ?? Date.now();
  const keys = await kvListKeys(space, VOICEPRINT_PENDING_INVITE_PREFIX);
  if (!keys) return [];
  const out: PendingVoiceprintInvite[] = [];
  for (const key of keys) {
    if (!key.startsWith(VOICEPRINT_PENDING_INVITE_PREFIX)) continue;
    const item = await space.kv.get(key);
    if (!item.ok) continue;
    const inv = parsePendingInvite(item.data?.data);
    if (!inv || Date.parse(inv.expiresAt) <= nowMs) continue;
    out.push(inv);
  }
  return out;
}

export class OpenKeyAuthRequiredError extends Error {
  constructor(
    readonly status: 401 | 403,
    readonly termsUrl?: string,
    message?: string,
  ) {
    super(
      message ??
        (status === 403
          ? "Accept OpenKey Terms of Service to use voiceprint invites."
          : "Connect your OpenKey account to use voiceprint invites."),
    );
    this.name = "OpenKeyAuthRequiredError";
  }
}

export function formatVoiceprintShareMessage(shareUrl: string, recipientHint?: string): string {
  const name = recipientHint?.trim();
  const greeting = name ? `Hi ${name} — can` : "Can";
  return `${greeting} I label your voice in my meeting notes? If you haven't enrolled yet, start at https://voiceprints.tinycloud.xyz. Then review this match-only request in OpenKey: ${shareUrl} You can revoke access anytime.`;
}

export async function deletePendingVoiceprintInvite(tcw: TinyCloudWeb, linkId: string): Promise<boolean> {
  if (!LINK_ID_RE.test(linkId)) return false;
  return kvDeleteKey(tcw, voiceprintPendingInviteKey(linkId));
}

async function removePendingInvite(tcw: TinyCloudWeb, linkId: string): Promise<void> {
  await kvDeleteKey(tcw, voiceprintPendingInviteKey(linkId));
}

interface ConsentRequestOptions {
  tcw: TinyCloudWeb;
  openkeyApiUrl: string;
  getAuthToken?: () => Promise<string | null>;
  fetchImpl?: typeof fetch;
}

async function consentAuthorization(options: ConsentRequestOptions): Promise<string> {
  // The store is loaded at startup, but requester auth is needed only for a live invite.
  const token = options.getAuthToken
    ? await options.getAuthToken()
    : await (await import("./voiceprintAuth")).getVoiceprintToken(options.tcw, options.openkeyApiUrl);
  if (!token) throw new OpenKeyAuthRequiredError(401);
  return `Bearer ${token}`;
}

async function checkConsentAuth(response: Response): Promise<void> {
  if (response.status === 401) throw new OpenKeyAuthRequiredError(401);
  if (response.status === 403) {
    const body = (await response.json().catch(() => null)) as { error?: unknown; terms_url?: unknown } | null;
    if (body?.error === "terms_required") {
      throw new OpenKeyAuthRequiredError(403, typeof body.terms_url === "string" ? body.terms_url : undefined);
    }
  }
}

export interface CreatePeerInviteOptions extends ConsentRequestOptions {
  openkeyWebUrl: string;
  requesterName: string;
  requesterLegalEntity?: string;
  recipientHint?: string;
  scopePreset?: "this_meeting" | "recurring_calls" | "annual_max";
  meetingId?: string;
}

/**
 * Creates a hosted OpenKey biometric consent link for a peer (`openkey.so/a/bcl_...`) and tracks it as pending
 * in `tcw.kv` so TinyChat can claim the grant after the peer approves on their own device.
 */
export async function createPeerVoiceprintInvite(options: CreatePeerInviteOptions): Promise<PendingVoiceprintInvite> {
  const fetcher = options.fetchImpl ?? fetch.bind(globalThis);
  const apiOrigin = options.openkeyApiUrl.trim().replace(/\/+$/, "");
  const webOrigin = options.openkeyWebUrl.trim().replace(/\/+$/, "");
  const requesterDid = options.tcw.did;
  if (!requesterDid) throw new OpenKeyAuthRequiredError(401);
  const authorization = await consentAuthorization(options);

  const response = await fetcher(`${apiOrigin}/api/biometrics/consent-links`, {
    method: "POST",
    credentials: "omit",
    headers: { "Content-Type": "application/json", Authorization: authorization },
    body: JSON.stringify({
      schema: "tinycloud.biometrics.consent-link/request/v1",
      requesterDid,
      requesterName: options.requesterName.trim() || "TinyCloud One",
      requesterLegalEntity: options.requesterLegalEntity?.trim() || "TinyCloud Labs Inc.",
      purpose: "voiceprint_peer_match",
      processingSurface: "attested_tee",
      scopePreset: options.scopePreset ?? "recurring_calls",
      ...(options.meetingId ? { meetingId: options.meetingId } : {}),
      capability: { space: "biometrics", path: "biometrics/voiceprint/v1", actions: ["tinycloud.biometrics.voiceprint/match"] },
      displayNameOnly: true,
      noAppInstall: true,
      biometricOnly: true,
    }),
  });
  await checkConsentAuth(response);
  if (!response.ok) {
    throw new Error(`Could not create voiceprint invite (${response.status})`);
  }
  const created = (await response.json()) as { linkId?: unknown; expiresAt?: unknown };
  if (typeof created.linkId !== "string" || !LINK_ID_RE.test(created.linkId) ||
      typeof created.expiresAt !== "string" || !Number.isFinite(Date.parse(created.expiresAt))) {
    throw new Error("OpenKey returned an unreadable consent link");
  }
  const pending: PendingVoiceprintInvite = {
    schema: "tinycloud.tinychat.voiceprint-pending-invite/v1",
    linkId: created.linkId,
    shareUrl: `${webOrigin}/a/${created.linkId}`,
    ...(options.recipientHint?.trim() ? { recipientHint: options.recipientHint.trim() } : {}),
    createdAt: new Date().toISOString(),
    expiresAt: created.expiresAt,
  };
  const saved = await options.tcw.kv.put(voiceprintPendingInviteKey(pending.linkId), JSON.stringify(pending));
  if (!saved.ok) throw new Error("Could not save pending voiceprint invite");
  return pending;
}

export interface PollPendingInvitesResult {
  claimed: number;
  pending: number;
  cleared: number;
}

interface PollPendingInvitesOptions extends ConsentRequestOptions {
  nowMs?: number;
}

const inFlightPolls = new WeakMap<TinyCloudWeb, Promise<PollPendingInvitesResult>>();

/** Claim a peer's approval and acknowledge it only after its metadata is saved in TinyCloud. */
export function pollPendingVoiceprintInvites(options: PollPendingInvitesOptions): Promise<PollPendingInvitesResult> {
  const existing = inFlightPolls.get(options.tcw);
  if (existing) return existing;
  const run = runPollPendingVoiceprintInvites(options).finally(() => {
    if (inFlightPolls.get(options.tcw) === run) inFlightPolls.delete(options.tcw);
  });
  inFlightPolls.set(options.tcw, run);
  return run;
}

async function runPollPendingVoiceprintInvites(options: PollPendingInvitesOptions): Promise<PollPendingInvitesResult> {
  const fetcher = options.fetchImpl ?? fetch.bind(globalThis);
  const apiOrigin = options.openkeyApiUrl.trim().replace(/\/+$/, "");
  const nowMs = options.nowMs ?? Date.now();
  const space = options.tcw;
  const listed = await space.kv.list({ path: VOICEPRINT_PENDING_INVITE_PREFIX, source: "network" });
  if (!listed.ok || !Array.isArray(listed.data?.keys)) return { claimed: 0, pending: 0, cleared: 0 };

  let claimed = 0;
  let pending = 0;
  let cleared = 0;
  let authorization: string | undefined;

  for (const key of listed.data.keys) {
    if (!key.startsWith(VOICEPRINT_PENDING_INVITE_PREFIX)) continue;
    const item = await space.kv.get(key);
    if (!item.ok) continue;
    const invite = parsePendingInvite(item.data?.data);
    if (!invite) continue;
    if (Date.parse(invite.expiresAt) <= nowMs) {
      await removePendingInvite(options.tcw, invite.linkId);
      cleared++;
      continue;
    }

    authorization ??= await consentAuthorization(options);
    const resultUrl = `${apiOrigin}/api/biometrics/consent-links/${invite.linkId}/result`;
    let response: Response;
    try {
      response = await fetcher(resultUrl, {
        method: "GET",
        credentials: "omit",
        headers: { Authorization: authorization },
        cache: "no-store",
      });
    } catch {
      pending++;
      continue;
    }

    await checkConsentAuth(response);
    // A different OpenKey account or OAuth client also sees 404. Preserve the invite until expiry.
    if (response.status === 410) {
      await removePendingInvite(options.tcw, invite.linkId);
      cleared++;
      continue;
    }
    if (!response.ok) {
      pending++;
      continue;
    }

    const body = (await response.json().catch(() => null)) as { status?: unknown; linkId?: unknown; callback?: unknown } | null;
    if (body?.linkId !== invite.linkId) {
      pending++;
      continue;
    }
    if (body.status === "declined" || body.status === "revoked" || body.status === "claimed") {
      await removePendingInvite(options.tcw, invite.linkId);
      cleared++;
      continue;
    }
    if (body.status === "approved") {
      const cb = parseBiometricConsentCallbackObject(body.callback);
      if (cb?.linkId === invite.linkId && Date.parse(cb.expiresAt) > nowMs &&
          await saveBiometricConsentCallback(options.tcw, cb, invite.recipientHint ?? "Enrolled Speaker")) {
        claimed++;
        await removePendingInvite(options.tcw, invite.linkId);
        await fetcher(resultUrl, {
          method: "DELETE",
          credentials: "omit",
          headers: { Authorization: authorization },
        }).catch(() => undefined);
        continue;
      }
    }
    pending++;
  }

  return { claimed, pending, cleared };
}
