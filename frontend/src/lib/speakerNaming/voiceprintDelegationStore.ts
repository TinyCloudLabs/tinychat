// KV-backed store for received match-only biometric voiceprint delegations, pending peer invites,
// cross-device OpenKey `/result` claiming, and `#biometric_consent=...` redirect fragment parsing.
//
// Each delegation lives under `biometrics/delegations/v1/<delegateId>` and each pending invite under
// `biometrics/pending-invites/v1/<linkId>` in the user's app TinyCloud space (`tcw.kv`).
// All KV operations run sequentially (TinyCloud drops concurrent requests on one space).
import { CONNECTORS_KV_PREFIX } from "@tinyboilerplate/core";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import type { VoiceprintDelegationCandidate } from "./voiceprintMatchClient";

export const VOICEPRINT_DELEGATION_PREFIX = `${CONNECTORS_KV_PREFIX}/biometrics/delegations/v1/`;
export const VOICEPRINT_PENDING_INVITE_PREFIX = `${CONNECTORS_KV_PREFIX}/biometrics/pending-invites/v1/`;
const STASHED_CONSENT_HASH_KEY = "tinychat.pendingBiometricConsentHash";
const DELEGATE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const LINK_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export interface StoredVoiceprintDelegation {
  schema: "tinycloud.tinychat.voiceprint-delegation/v1";
  delegateId: string;
  displayName: string;
  ownerDid: string;
  delegation: string;
  expiresAt: string;
  savedAt: string;
  lastUsedAt?: string;
  /** Opaque `tinycloud.biometrics.voiceprint.sealed/v1` (or dev `v1`) payload forwarded directly to PTX. */
  voiceprint: unknown;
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
  delegation: string;
  ownerDid: string;
  optionalDisplayName: string | null;
  purpose: string;
  expiresAt: string;
  biometricOnly: true;
  linkId: string;
  sealedVoiceprint?: unknown;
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

function decodeBase64UrlUtf8(encoded: string): string {
  const normalized = encoded.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/** Validates an already-parsed callback object (shared by redirect fragment and `/result` claim). */
export function parseBiometricConsentCallbackObject(raw: unknown): ParsedBiometricConsentCallback | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const c = raw as Record<string, unknown>;
  if (
    typeof c.delegationCid !== "string" || !DELEGATE_ID_RE.test(c.delegationCid) ||
    typeof c.delegation !== "string" || c.delegation.length === 0 ||
    typeof c.ownerDid !== "string" || !c.ownerDid.startsWith("did:") ||
    typeof c.expiresAt !== "string" || !Number.isFinite(Date.parse(c.expiresAt)) ||
    c.biometricOnly !== true ||
    typeof c.linkId !== "string" || c.linkId.length === 0
  ) {
    return null;
  }
  const optionalDisplayName = typeof c.optionalDisplayName === "string" && c.optionalDisplayName.trim() !== ""
    ? c.optionalDisplayName.trim()
    : null;
  return {
    delegationCid: c.delegationCid,
    delegation: c.delegation,
    ownerDid: c.ownerDid,
    optionalDisplayName,
    purpose: typeof c.purpose === "string" ? c.purpose : "voiceprint_peer_match",
    expiresAt: c.expiresAt,
    biometricOnly: true,
    linkId: c.linkId,
    ...(c.sealedVoiceprint && typeof c.sealedVoiceprint === "object" && !Array.isArray(c.sealedVoiceprint)
      ? { sealedVoiceprint: c.sealedVoiceprint }
      : {}),
  };
}

/**
 * Parses OpenKey's `#biometric_consent=<base64url JSON>` redirect fragment returned after a guest approves a
 * biometric consent link (`/a/<bcl_...>`). Returns null if the hash is absent or malformed.
 */
export function parseBiometricConsentCallbackHash(hash: string): ParsedBiometricConsentCallback | null {
  const trimmed = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!trimmed) return null;
  const params = new URLSearchParams(trimmed);
  const encoded = params.get("biometric_consent");
  if (!encoded) return null;
  try {
    return parseBiometricConsentCallbackObject(JSON.parse(decodeBase64UrlUtf8(encoded)));
  } catch {
    return null;
  }
}

/** Stashes a `#biometric_consent=...` hash across a sign-in redirect when the user is signed out. */
export function stashPendingConsentHash(hash: string): boolean {
  if (!parseBiometricConsentCallbackHash(hash)) return false;
  try {
    globalThis.sessionStorage?.setItem(STASHED_CONSENT_HASH_KEY, hash);
    return true;
  } catch {
    return false;
  }
}

/** Reads and clears any stashed `#biometric_consent=...` hash after sign-in completes. */
export function takeStashedConsentHash(): string | null {
  try {
    const raw = globalThis.sessionStorage?.getItem(STASHED_CONSENT_HASH_KEY) ?? null;
    if (raw) globalThis.sessionStorage?.removeItem(STASHED_CONSENT_HASH_KEY);
    return raw;
  } catch {
    return null;
  }
}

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
    typeof r.delegation !== "string" || r.delegation.length === 0 ||
    typeof r.expiresAt !== "string" || !Number.isFinite(Date.parse(r.expiresAt)) ||
    r.voiceprint === undefined || r.voiceprint === null || typeof r.voiceprint !== "object"
  ) {
    return null;
  }
  return {
    schema: "tinycloud.tinychat.voiceprint-delegation/v1",
    delegateId: r.delegateId,
    displayName: r.displayName.trim(),
    ownerDid: r.ownerDid,
    delegation: r.delegation,
    expiresAt: r.expiresAt,
    savedAt: typeof r.savedAt === "string" ? r.savedAt : new Date().toISOString(),
    ...(typeof r.lastUsedAt === "string" ? { lastUsedAt: r.lastUsedAt } : {}),
    voiceprint: r.voiceprint,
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
  if (!DELEGATE_ID_RE.test(input.delegateId) || !input.displayName.trim() || !input.voiceprint) return false;
  const space = tcw;
  const record: StoredVoiceprintDelegation = {
    schema: "tinycloud.tinychat.voiceprint-delegation/v1",
    delegateId: input.delegateId,
    displayName: input.displayName.trim(),
    ownerDid: input.ownerDid,
    delegation: input.delegation,
    expiresAt: input.expiresAt,
    savedAt: input.savedAt ?? new Date().toISOString(),
    ...(input.lastUsedAt ? { lastUsedAt: input.lastUsedAt } : {}),
    voiceprint: input.voiceprint,
  };
  const res = await space.kv.put(voiceprintDelegationKey(record.delegateId), JSON.stringify(record));
  if (!res.ok) return false;
  // Supersede older delegations for the same peer (ownerDid) so two identical templates never tie in PTX margin scoring.
  if (record.ownerDid) {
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
  // Keep only the newest active delegation per ownerDid so re-enrolling/renewing a peer never causes a PTX margin tie.
  entries.sort((a, b) => Date.parse(b.savedAt) - Date.parse(a.savedAt) || Date.parse(b.expiresAt) - Date.parse(a.expiresAt));
  const seenOwners = new Set<string>();
  const candidates: VoiceprintDelegationCandidate[] = [];
  for (const entry of entries) {
    if (entry.ownerDid) {
      if (seenOwners.has(entry.ownerDid)) continue;
      seenOwners.add(entry.ownerDid);
    }
    candidates.push({
      delegateId: entry.delegateId,
      displayName: entry.displayName,
      lastUsedAt: entry.lastUsedAt ?? entry.savedAt,
      voiceprint: entry.voiceprint,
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
  if (!callback.sealedVoiceprint) return false;
  return saveVoiceprintDelegation(tcw, {
    delegateId: callback.delegationCid,
    displayName: callback.optionalDisplayName ?? fallbackDisplayName,
    ownerDid: callback.ownerDid,
    delegation: callback.delegation,
    expiresAt: callback.expiresAt,
    voiceprint: callback.sealedVoiceprint,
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
          ? "Accept OpenKey Terms of Service to create voiceprint invites."
          : "Sign in to OpenKey first (or allow OpenKey cookies) to create voiceprint invites."),
    );
    this.name = "OpenKeyAuthRequiredError";
  }
}

export function formatVoiceprintShareMessage(shareUrl: string, recipientHint?: string): string {
  const name = recipientHint?.trim();
  const greeting = name ? `Hi ${name} — ` : "";
  return `${greeting}tap this OpenKey link to share a match-only voiceprint so my meeting notes label your voice automatically (no app install, revocable anytime): ${shareUrl}`;
}

export async function deletePendingVoiceprintInvite(tcw: TinyCloudWeb, linkId: string): Promise<boolean> {
  if (!LINK_ID_RE.test(linkId)) return false;
  return kvDeleteKey(tcw, voiceprintPendingInviteKey(linkId));
}

async function removePendingInvite(tcw: TinyCloudWeb, linkId: string): Promise<void> {
  await kvDeleteKey(tcw, voiceprintPendingInviteKey(linkId));
}

export interface CreatePeerInviteOptions {
  tcw: TinyCloudWeb;
  openkeyApiUrl: string;
  openkeyWebUrl: string;
  requesterName: string;
  requesterLegalEntity?: string;
  recipientHint?: string;
  scopePreset?: "this_meeting" | "recurring_calls" | "annual_max";
  meetingId?: string;
  fetchImpl?: typeof fetch;
}

/**
 * Creates a hosted OpenKey biometric consent link for a peer (`openkey.so/a/bcl_...`) and tracks it as pending
 * in `tcw.kv` so TinyChat can automatically claim the approved sealed delegation once the peer approves on
 * their own device.
 */
export async function createPeerVoiceprintInvite(options: CreatePeerInviteOptions): Promise<PendingVoiceprintInvite> {
  const fetcher = options.fetchImpl ?? fetch.bind(globalThis);
  const apiOrigin = options.openkeyApiUrl.trim().replace(/\/+$/, "");
  const webOrigin = options.openkeyWebUrl.trim().replace(/\/+$/, "");
  const requesterDid = options.tcw.did || "did:key:z6MkTinyCloudOne";

  const response = await fetcher(`${apiOrigin}/api/biometrics/consent-links`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json" },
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
  if (response.status === 401) {
    throw new OpenKeyAuthRequiredError(401);
  }
  if (response.status === 403) {
    const errBody = (await response.json().catch(() => null)) as { error?: unknown; terms_url?: unknown } | null;
    if (errBody?.error === "terms_required") {
      throw new OpenKeyAuthRequiredError(403, typeof errBody.terms_url === "string" ? errBody.terms_url : undefined);
    }
  }
  if (!response.ok) {
    throw new Error(`Could not create voiceprint invite (${response.status})`);
  }
  const created = (await response.json()) as { linkId?: unknown; path?: unknown; expiresAt?: unknown };
  if (typeof created.linkId !== "string" || !LINK_ID_RE.test(created.linkId) || typeof created.expiresAt !== "string") {
    throw new Error("OpenKey returned an unreadable consent link");
  }
  const sharePath = typeof created.path === "string" && created.path.startsWith("/") ? created.path : `/a/${created.linkId}`;
  const pending: PendingVoiceprintInvite = {
    schema: "tinycloud.tinychat.voiceprint-pending-invite/v1",
    linkId: created.linkId,
    shareUrl: `${webOrigin}${sharePath}`,
    ...(options.recipientHint?.trim() ? { recipientHint: options.recipientHint.trim() } : {}),
    createdAt: new Date().toISOString(),
    expiresAt: created.expiresAt,
  };
  const space = options.tcw;
  await space.kv.put(voiceprintPendingInviteKey(pending.linkId), JSON.stringify(pending));
  return pending;
}

export interface PollPendingInvitesResult {
  claimed: number;
  pending: number;
  cleared: number;
}

/**
 * Checks all pending peer consent links against OpenKey `GET /api/biometrics/consent-links/:id/result`.
 * Approved links are saved to `tcw.kv` (including opaque `sealedVoiceprint`) and acknowledged via `DELETE /:id/result`.
 */
const inFlightPolls = new WeakMap<TinyCloudWeb, Promise<PollPendingInvitesResult>>();

export function pollPendingVoiceprintInvites(options: {
  tcw: TinyCloudWeb;
  openkeyApiUrl: string;
  fetchImpl?: typeof fetch;
  nowMs?: number;
}): Promise<PollPendingInvitesResult> {
  const existing = inFlightPolls.get(options.tcw);
  if (existing) return existing;
  const run = runPollPendingVoiceprintInvites(options).finally(() => {
    if (inFlightPolls.get(options.tcw) === run) inFlightPolls.delete(options.tcw);
  });
  inFlightPolls.set(options.tcw, run);
  return run;
}

async function runPollPendingVoiceprintInvites(options: {
  tcw: TinyCloudWeb;
  openkeyApiUrl: string;
  fetchImpl?: typeof fetch;
  nowMs?: number;
}): Promise<PollPendingInvitesResult> {
  const fetcher = options.fetchImpl ?? fetch.bind(globalThis);
  const apiOrigin = options.openkeyApiUrl.trim().replace(/\/+$/, "");
  const nowMs = options.nowMs ?? Date.now();
  const space = options.tcw;
  const listed = await space.kv.list({ path: VOICEPRINT_PENDING_INVITE_PREFIX, source: "network" });
  if (!listed.ok || !Array.isArray(listed.data?.keys)) return { claimed: 0, pending: 0, cleared: 0 };

  let claimed = 0;
  let pending = 0;
  let cleared = 0;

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

    let response: Response;
    try {
      response = await fetcher(`${apiOrigin}/api/biometrics/consent-links/${invite.linkId}/result`, {
        method: "GET",
        credentials: "include",
        cache: "no-store",
      });
    } catch {
      pending++;
      continue;
    }

    if (response.status === 404 || response.status === 410) {
      await removePendingInvite(options.tcw, invite.linkId);
      cleared++;
      continue;
    }
    if (!response.ok) {
      pending++;
      continue;
    }

    const body = (await response.json().catch(() => null)) as { status?: unknown; callback?: unknown } | null;
    if (body?.status === "pending") {
      pending++;
      continue;
    }
    if (body?.status === "declined" || body?.status === "revoked" || body?.status === "claimed") {
      await removePendingInvite(options.tcw, invite.linkId);
      cleared++;
      continue;
    }
    if (body?.status === "approved") {
      const cb = parseBiometricConsentCallbackObject(body.callback);
      if (cb && cb.sealedVoiceprint) {
        const ok = await saveBiometricConsentCallback(options.tcw, cb, invite.recipientHint ?? "Enrolled Speaker");
        if (ok) {
          claimed++;
          await removePendingInvite(options.tcw, invite.linkId);
          await fetcher(`${apiOrigin}/api/biometrics/consent-links/${invite.linkId}/result`, {
            method: "DELETE",
            credentials: "include",
          }).catch(() => undefined);
          continue;
        }
      }
      pending++;
    }
  }

  return { claimed, pending, cleared };
}
