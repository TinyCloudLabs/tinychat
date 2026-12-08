// KV-backed store for received match-only biometric voiceprint delegations and OpenKey consent-link callback parsing.
//
// Each entry lives under `biometrics/delegations/v1/<delegateId>` in the user's app TinyCloud space (`tcw.kv`).
// All KV operations run sequentially (TinyCloud drops concurrent requests on one space).
// Stored payloads carry only match-only metadata + the opaque PTX-sealed envelope (never plaintext embeddings when
// sealed mode is enabled).
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { scheduledSpace } from "@/lib/spaceQueue";
import type { VoiceprintDelegationCandidate } from "./voiceprintMatchClient";

export const VOICEPRINT_DELEGATION_PREFIX = "biometrics/delegations/v1/";
const DELEGATE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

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

function decodeBase64UrlUtf8(encoded: string): string {
  const normalized = encoded.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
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
  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeBase64UrlUtf8(encoded));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const c = parsed as Record<string, unknown>;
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

export async function saveVoiceprintDelegation(
  tcw: TinyCloudWeb,
  input: Omit<StoredVoiceprintDelegation, "schema" | "savedAt"> & { savedAt?: string },
): Promise<boolean> {
  if (!DELEGATE_ID_RE.test(input.delegateId) || !input.displayName.trim() || !input.voiceprint) return false;
  const space = scheduledSpace(tcw);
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
  return res.ok;
}

/**
 * Loads all non-expired voiceprint delegations from `tcw.kv` sequentially (respecting TinyCloud's single-lane rule).
 */
export async function loadActiveVoiceprintDelegations(
  tcw: TinyCloudWeb,
  options: { signal?: AbortSignal; nowMs?: number } = {},
): Promise<VoiceprintDelegationCandidate[]> {
  const space = scheduledSpace(tcw);
  const nowMs = options.nowMs ?? Date.now();
  const listed = await space.kv.list({ path: VOICEPRINT_DELEGATION_PREFIX });
  if (!listed.ok || !Array.isArray(listed.data?.keys)) return [];

  const candidates: VoiceprintDelegationCandidate[] = [];
  for (const key of listed.data.keys) {
    if (options.signal?.aborted) break;
    if (!key.startsWith(VOICEPRINT_DELEGATION_PREFIX)) continue;
    const item = await space.kv.get(key);
    if (!item.ok) continue;
    const entry = parseStoredEntry(item.data?.data);
    if (!entry) continue;
    if (Date.parse(entry.expiresAt) <= nowMs) continue;
    candidates.push({
      delegateId: entry.delegateId,
      displayName: entry.displayName,
      lastUsedAt: entry.lastUsedAt ?? entry.savedAt,
      voiceprint: entry.voiceprint,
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
