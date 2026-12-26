// Legacy grants and /result claims stay in the creating client's namespace.
// Family grants are discovered independently with the current OAuth token.
import { CONNECTORS_KV_PREFIX } from "@tinyboilerplate/core";
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { cleanSpeakerName } from "@/capture/library/speakerNames";
import { isPersonName } from "../meetingTitle";
import { scheduledSpace } from "../spaceQueue";
import { voiceprintClient, voiceprintFamilyEnabled } from "./voiceprintFeature";
import { getVoiceprintToken, voiceprintFetch } from "./voiceprintAuth";
import type { VoiceprintDelegationCandidate } from "./voiceprintMatchClient";

const root = `${CONNECTORS_KV_PREFIX}/biometrics${voiceprintClient.path}`;
const VOICEPRINT_DELEGATION_PREFIX = `${root}/delegations/v1/`;
const VOICEPRINT_PENDING_INVITE_PREFIX = `${root}/pending-invites/v1/`;
const FAMILY_SCOPE = "tinycloud-one/v1";
const FAMILY_ROOT = `${CONNECTORS_KV_PREFIX}/biometrics/family/${FAMILY_SCOPE}`;
const FAMILY_GRANTS_KEY = `${FAMILY_ROOT}/grants`;
const ACCOUNT_DID = /^did:pkh:eip155:1:0x[0-9a-f]{40}$/i;
const DELEGATE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const LINK_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

// Client-session observations, scoped to the current lifetime of a permission.
class VoiceprintEnrollment {
  private peers = new Map<string, { started: number; answered: number; missing: boolean }>();
  private listeners = new Set<() => void>();

  missing(id: string) { return this.peers.get(id)?.missing ?? false; }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  begin = (id: string) => {
    const peer = this.peers.get(id) ?? { started: 0, answered: 0, missing: false };
    if (!peer.started) this.peers.set(id, peer);
    const sequence = ++peer.started;
    return (missing?: boolean) => {
      if (this.peers.get(id) !== peer || sequence < peer.answered) return;
      peer.answered = sequence;
      if (missing === undefined || missing === peer.missing) return;
      peer.missing = missing;
      for (const listener of this.listeners) listener();
    };
  };

  remove(id: string) {
    const wasMissing = this.missing(id);
    if (this.peers.delete(id) && wasMissing) for (const listener of this.listeners) listener();
  }
}

const enrollment = new WeakMap<TinyCloudWeb, VoiceprintEnrollment>();

export function voiceprintEnrollment(tcw: TinyCloudWeb) {
  let store = enrollment.get(tcw);
  if (!store) enrollment.set(tcw, store = new VoiceprintEnrollment());
  return store;
}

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

interface VoiceprintInviteDetails {
  linkId: string;
  shareUrl: string;
  recipientHint?: string;
  createdAt: string;
  expiresAt: string;
}

export type VoiceprintInvite = PendingVoiceprintInvite | (VoiceprintInviteDetails & { familyScope: typeof FAMILY_SCOPE });

export interface PendingVoiceprintInvite extends VoiceprintInviteDetails {
  schema: "tinycloud.tinychat.voiceprint-pending-invite/v1";
  familyScope?: never;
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
    r.familyScope !== undefined || r.family !== undefined ||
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
    r.familyScope !== undefined ||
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
        if (await kvDeleteKey(tcw, key).catch(() => false)) enrollment.get(tcw)?.remove(entry.delegateId);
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
  const deleted = await kvDeleteKey(tcw, voiceprintDelegationKey(delegateId));
  if (deleted) enrollment.get(tcw)?.remove(delegateId);
  return deleted;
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
  const space = scheduledSpace(tcw);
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
    const owner = ownerKey(entry.ownerDid);
    if (seenOwners.has(owner)) continue;
    seenOwners.add(owner);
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

export function formatVoiceprintShareMessage(shareUrl: string, recipientHint?: string, familyScope?: typeof FAMILY_SCOPE): string {
  const name = recipientHint?.trim();
  const greeting = name ? `Hi ${name} — can` : "Can";
  if (familyScope === FAMILY_SCOPE) {
    return `${greeting} I label your voice in my meeting notes across TinyCloud One on web, macOS, iOS and Android? Review this new match-only request in OpenKey: ${shareUrl} If you already have an eligible voice enrollment, you don’t need to record again. Otherwise start at https://voiceprints.tinycloud.xyz. Declining leaves earlier permissions unchanged. You can revoke access in OpenKey.`;
  }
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
  const token = options.getAuthToken
    ? await options.getAuthToken()
    : await getVoiceprintToken(options.tcw, options.openkeyApiUrl);
  if (!token) throw new OpenKeyAuthRequiredError(401);
  return `Bearer ${token}`;
}

function consentFetcher(options: ConsentRequestOptions) {
  return options.fetchImpl ?? ((url: string, init: RequestInit) => voiceprintFetch(options.tcw, url, init));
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

function ownerKey(did: string): string {
  return ACCOUNT_DID.test(did) ? did.toLowerCase() : did;
}

/** A requester nickname belongs to this approval, not to an arbitrary next
 * invitation. It can label only a CID OpenKey independently returned. */
export async function saveFamilyVoiceprintLabel(tcw: TinyCloudWeb, delegateId: string, value: string): Promise<string> {
  const displayName = cleanSpeakerName(value);
  if (!isPersonName(displayName)) throw new Error("Enter a name for this peer.");
  if (!voiceprintFamilyEnabled() || !DELEGATE_ID_RE.test(delegateId) ||
      !(await scheduledSpace(tcw).kv.put(`${FAMILY_ROOT}/labels/peer-${delegateId}`, displayName)).ok) {
    throw new Error("Could not save this peer’s name.");
  }
  return displayName;
}

function familyCandidates(rows: unknown[], nowMs: number): VoiceprintDelegationCandidate[] {
  const owners = new Map<string, VoiceprintDelegationCandidate>();
  const ids = new Map<string, string>();
  for (const raw of rows) {
    const row = raw as Record<string, unknown> | null;
    if (!row || row.purpose !== "voiceprint_peer_match" ||
        typeof row.delegationCid !== "string" || !DELEGATE_ID_RE.test(row.delegationCid) ||
        typeof row.ownerDid !== "string" || !ACCOUNT_DID.test(row.ownerDid) ||
        (row.optionalDisplayName !== null && typeof row.optionalDisplayName !== "string") ||
        typeof row.expiresAt !== "string" || !Number.isFinite(Date.parse(row.expiresAt))) {
      throw new Error("OpenKey returned unreadable peer permissions.");
    }
    if (Date.parse(row.expiresAt) <= nowMs) continue;
    const owner = ownerKey(row.ownerDid);
    const previous = ids.get(row.delegationCid);
    if (previous && previous !== owner) throw new Error("Conflicting OpenKey peer permissions.");
    ids.set(row.delegationCid, owner);
    if (owners.has(owner)) continue;
    owners.set(owner, {
      family: true,
      delegateId: row.delegationCid,
      displayName: cleanSpeakerName(row.optionalDisplayName ?? ""),
      ownerDid: row.ownerDid,
      expiresAt: row.expiresAt,
    });
  }
  return [...owners.values()];
}

/** Re-read OpenKey before every scan. The shared KV snapshot is never a
 * source of candidates: another device may have cached an older membership,
 * lost a write, or missed a revocation. No callback or result is involved. */
export async function discoverVoiceprintPeers(
  options: ConsentRequestOptions & { signal?: AbortSignal; nowMs?: number },
): Promise<{ peers: VoiceprintDelegationCandidate[]; canInvite: boolean }> {
  const { tcw, signal } = options;
  const legacy = () => loadActiveVoiceprintDelegations(tcw, options);
  if (!voiceprintFamilyEnabled() || !ACCOUNT_DID.test(tcw.did)) {
    return { peers: await legacy(), canInvite: false };
  }
  const requester = tcw.did.toLowerCase();
  const fetcher = consentFetcher(options);
  const response = await fetcher(`${options.openkeyApiUrl.replace(/\/+$/, "")}/api/biometrics/consent-links/family-grants`, {
    method: "GET", credentials: "omit", cache: "no-store", redirect: "error", signal,
    headers: { Authorization: await consentAuthorization(options) },
  });
  await checkConsentAuth(response);
  // Unavailable family or pre-family server: independent exact-client grants only.
  if (response.status === 403 || response.status === 404) return { peers: await legacy(), canInvite: false };
  if (!response.ok) throw new Error("Could not check TinyCloud One permissions.");
  const data = await response.json();
  if (data?.familyScope !== FAMILY_SCOPE || typeof data.canInvite !== "boolean" || !Array.isArray(data.grants)) {
    throw new Error("OpenKey returned unreadable peer permissions.");
  }
  if (typeof data.requesterDid !== "string" || data.requesterDid.toLowerCase() !== requester ||
      tcw.did.toLowerCase() !== requester) {
    throw new OpenKeyAuthRequiredError(401, undefined, "Connect the same OpenKey account you use for TinyCloud One.");
  }
  const family = familyCandidates(data.grants, options.nowMs ?? Date.now());
  signal?.throwIfAborted();
  const snapshot = JSON.stringify({ familyScope: FAMILY_SCOPE, requesterDid: requester, grants: family });
  const { kv } = scheduledSpace(tcw);
  try {
    const current = await kv.get(FAMILY_GRANTS_KEY);
    if (!current.ok || current.data?.data !== snapshot) await kv.put(FAMILY_GRANTS_KEY, snapshot);
  } catch {
    // Best effort: discovery is repeatable and never consumes a grant.
  }

  for (const peer of family) {
    if (isPersonName(peer.displayName)) continue;
    peer.editableLabel = true;
    peer.displayName = "";
    const saved = await kv.get(`${FAMILY_ROOT}/labels/peer-${peer.delegateId}`).catch(() => null);
    if (saved?.ok && typeof saved.data?.data === "string") {
      const label = cleanSpeakerName(saved.data.data);
      if (isPersonName(label)) peer.displayName = label;
    }
  }
  const byOwner = new Map(family.map((peer) => [ownerKey(peer.ownerDid), peer]));
  for (const peer of await legacy()) {
    const key = ownerKey(peer.ownerDid);
    const preferred = byOwner.get(key);
    if (!preferred) byOwner.set(key, peer);
    else if (!preferred.displayName && peer.displayName !== "Enrolled Speaker") preferred.displayName = peer.displayName;
  }
  return { peers: [...byOwner.values()], canInvite: data.canInvite };
}

export interface CreatePeerInviteOptions extends ConsentRequestOptions {
  familyScope?: typeof FAMILY_SCOPE;
  openkeyWebUrl: string;
  requesterName: string;
  requesterLegalEntity?: string;
  recipientHint?: string;
  scopePreset?: "this_meeting" | "recurring_calls" | "annual_max";
  meetingId?: string;
}

/** Only legacy invitations need durable pending records. Older One versions
 * would otherwise import a family /result as a client-only grant and prune
 * independent permissions. Family links are for immediate sharing only. */
export async function createPeerVoiceprintInvite(options: CreatePeerInviteOptions): Promise<VoiceprintInvite> {
  const fetcher = consentFetcher(options);
  const apiOrigin = options.openkeyApiUrl.trim().replace(/\/+$/, "");
  const webOrigin = options.openkeyWebUrl.trim().replace(/\/+$/, "");
  const requesterDid = options.tcw.did;
  if (!requesterDid) throw new OpenKeyAuthRequiredError(401);
  if (options.familyScope !== undefined && (options.familyScope !== FAMILY_SCOPE ||
      !voiceprintFamilyEnabled() || !ACCOUNT_DID.test(requesterDid))) {
    throw new Error("All-device invitations are not available here.");
  }
  const authorization = await consentAuthorization(options);

  const response = await fetcher(`${apiOrigin}/api/biometrics/consent-links`, {
    method: "POST",
    credentials: "omit",
    redirect: "error",
    headers: { "Content-Type": "application/json", Authorization: authorization },
    body: JSON.stringify({
      schema: "tinycloud.biometrics.consent-link/request/v1",
      requesterDid,
      familyScope: options.familyScope,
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
  const created = (await response.json()) as { linkId?: unknown; expiresAt?: unknown; familyScope?: unknown };
  if (created.familyScope !== options.familyScope || typeof created.linkId !== "string" || !LINK_ID_RE.test(created.linkId) ||
      typeof created.expiresAt !== "string" || !Number.isFinite(Date.parse(created.expiresAt))) {
    throw new Error("OpenKey returned an unreadable consent link");
  }
  const invite: VoiceprintInviteDetails = {
    linkId: created.linkId,
    shareUrl: `${webOrigin}/a/${created.linkId}`,
    ...(options.recipientHint?.trim() ? { recipientHint: options.recipientHint.trim() } : {}),
    createdAt: new Date().toISOString(),
    expiresAt: created.expiresAt,
  };
  if (options.familyScope) return { ...invite, familyScope: options.familyScope };
  const pending: PendingVoiceprintInvite = { ...invite, schema: "tinycloud.tinychat.voiceprint-pending-invite/v1" };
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
  const fetcher = consentFetcher(options);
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
