import { EXO_SYNC_GRANT_KIND, TRANSCRIPT_WRITER_GRANT_KIND, verifySiweSession, type SessionRenewal, type VerifiedSiweSession } from "@tinyboilerplate/server";
import { createHash } from "node:crypto";
import { makePkhSpaceId } from "@tinycloud/node-sdk/core";
import { verifyDidKeyEd25519Signature } from "@tinycloud/sdk-core";
import { siweToDelegationHeaders } from "@tinycloud/node-sdk-wasm";
import type { TinyCloudNode } from "@tinycloud/node-sdk";
import { APP_ID, sameTinyCloudNode } from "@tinyboilerplate/core";
import { sessionAuthorityEnd } from "./bot-history-key.js";
import { backendDelegationPolicyHash } from "./manifest.js";

export interface VerifiedTranscriptWriter {
  cid: string;
  authorization: string;
  ownerAddress: string;
  chainId: number;
  spaceId: string;
  sessionDid: string;
  backendDid: string;
  policy: GrantPolicy;
  resources: Array<{ service: string; space: string; path: string; actions: string[] }>;
  expiresAt: Date;
  /** The node the owner's location record names for a grant made on another node; activation uses it instead of the configured node. */
  host?: string;
}
export type GrantResult = { ok: true; verified: VerifiedTranscriptWriter } | { ok: false; code: string };
export interface GrantInput {
  serialized: string;
  siwe: string;
  signature: string;
  address: string;
  backendDid: string;
  configuredHost: string;
  now?: number;
  policy?: GrantPolicy;
  /** For "trustbot-read" only: the exact resources the grant must name (trustbot-reads/areas.ts). */
  expected?: ReadonlyArray<{ service: string; space?: "messages"; path: string; actions: readonly string[] }>;
  /** Verified session renewal from the authenticated bearer (never from request body). */
  renewal?: SessionRenewal;
}
export interface GrantDependencies {
  computeDelegationCid: TinyCloudNode["computeDelegationCid"];
  /** Reads the owner's location record. Without it, a grant made on another node is refused. */
  resolveRegisteredDelegationHost?: TinyCloudNode["resolveRegisteredDelegationHost"];
}
/** Grant checks backed by `node`: CIDs, and the owner's location record for a grant made on another node. */
export function grantDependencies(node: Pick<TinyCloudNode, "computeDelegationCid"> & Partial<Pick<TinyCloudNode, "resolveRegisteredDelegationHost">>): GrantDependencies {
  return {
    computeDelegationCid: authorization => node.computeDelegationCid(authorization),
    ...(node.resolveRegisteredDelegationHost
      ? { resolveRegisteredDelegationHost: (permissions, noEntryHost) => node.resolveRegisteredDelegationHost!(permissions, noEntryHost) }
      : {}),
  };
}
const failure = (code: string): GrantResult => ({ ok: false, code });
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
export function isSessionRenewal(value: unknown): value is SessionRenewal {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return typeof v.sessionDid === "string" && v.sessionDid.startsWith("did:key:")
    && typeof v.end === "number" && Number.isSafeInteger(v.end) && v.end > 0;
}
const stripFragment = (value: string) => value.split("#", 1)[0];
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const decode = (part: string): unknown => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
const expected = [
  { service: "sql", path: `${APP_ID}/connectors`, actions: ["tinycloud.sql/read", "tinycloud.sql/write"] },
  { service: "kv", path: `${APP_ID}/connectors/tinycloud-transcriber/`, actions: ["tinycloud.kv/get", "tinycloud.kv/put"] },
];
// Exo mailbox grant: exactly these two KV prefixes and abilities. No SQL, no other path, no wildcard.
export const EXO_REQUESTS_PREFIX = `${APP_ID}/exo/v1/requests/`;
export const EXO_JOBS_PREFIX = `${APP_ID}/exo/v1/jobs/`;
export const EXO_SYNC_RESOURCES = [
  { service: "kv", path: EXO_REQUESTS_PREFIX, actions: ["tinycloud.kv/get", "tinycloud.kv/list", "tinycloud.kv/del"] },
  { service: "kv", path: EXO_JOBS_PREFIX, actions: ["tinycloud.kv/get", "tinycloud.kv/put", "tinycloud.kv/del"] },
];
export type GrantPolicy = "transcript-writer" | "exo-sync" | "trustbot-read";
// Each policy admits only its own resources. A grant that mixes policies fails the other policy's table.
// A TrustBot read grant names the resources of the areas its owner turned on, given by the caller as `expected`.
const policies: Record<GrantPolicy, { envelopeFormat: string; expected: ReadonlyArray<{ service: string; path: string; actions: readonly string[] }> }> = {
  "transcript-writer": { envelopeFormat: TRANSCRIPT_WRITER_GRANT_KIND.envelopeFormat, expected },
  "exo-sync": { envelopeFormat: EXO_SYNC_GRANT_KIND.envelopeFormat, expected: EXO_SYNC_RESOURCES },
  "trustbot-read": { envelopeFormat: "tinychat.trustbot-read-grant", expected: [] },
};
const verificationCache = new Map<string, { verified: VerifiedTranscriptWriter; until: number }>();

export function verificationCacheKey(address: string, envelope: string, backendDid: string, configuredHost: string, policy: GrantPolicy = "transcript-writer"): string {
  return sha256(JSON.stringify({ address: address.toLowerCase(), envelopeSha256: sha256(envelope), backendDid, configuredHost, policy, policyHash: backendDelegationPolicyHash(backendDid) }));
}
/** Invalidate a previously verified stored envelope when its grant is replaced or revoked. */
export function evictStoredGrantVerification(address: string, envelope: string, backendDid: string, configuredHost: string, policy?: GrantPolicy): void {
  verificationCache.delete(verificationCacheKey(address, envelope, backendDid, configuredHost, policy));
}

export async function verifyTranscriptWriterGrant(input: GrantInput, deps: GrantDependencies): Promise<GrantResult> {
  const now = input.now ?? Date.now();
  const policy = input.policy ?? "transcript-writer";
  const policyExpected: NonNullable<GrantInput["expected"]> = policy === "trustbot-read" ? input.expected ?? [] : policies[policy].expected;
  if (policyExpected.length === 0) return failure("insufficient_delegation");
  let bundle: unknown;
  try { bundle = JSON.parse(input.serialized); } catch { return failure("unsupported_bundle_shape"); }
  if (!isRecord(bundle) || bundle.format === "tinycloud.delegation-bundle" || Array.isArray(bundle.delegations)) return failure("unsupported_bundle_shape");
  // A grant minted under the node's other production name (tee.node.tinycloud.xyz before TC-2923) is for the same node.
  // A grant made on another node is accepted below only when the owner's location record lists a node for its spaces.
  if (bundle.host !== undefined && (typeof bundle.host !== "string" || (!sameTinyCloudNode(bundle.host, input.configuredHost) && !isNodeOrigin(bundle.host)))) return failure("untrusted_host");
  const otherNode = typeof bundle.host === "string" && !sameTinyCloudNode(bundle.host, input.configuredHost);
  const header = bundle.delegationHeader;
  if (!isRecord(header) || typeof header.Authorization !== "string") return failure("unsupported_delegation_format");
  const authorization = header.Authorization;
  const token = authorization.replace(/^Bearer /i, "");
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((part) => !/^[A-Za-z0-9_-]+$/.test(part))) return failure("unsupported_delegation_format");
  if (typeof bundle.cid !== "string" || deps.computeDelegationCid(authorization) !== bundle.cid) return failure("cid_mismatch");
  let jwtHeader: unknown, payload: unknown;
  try { jwtHeader = decode(parts[0]); payload = decode(parts[1]); } catch { return failure("unsupported_delegation_format"); }
  if (!isRecord(jwtHeader) || !isRecord(payload) || jwtHeader.alg !== "EdDSA" || typeof payload.iss !== "string" || !payload.iss.startsWith("did:key:")) return failure("bad_signature");
  const sessionDid = stripFragment(payload.iss);
  try {
    if (!verifyDidKeyEd25519Signature(sessionDid, Buffer.from(`${parts[0]}.${parts[1]}`), Buffer.from(parts[2], "base64url"))) return failure("bad_signature");
  } catch { return failure("bad_signature"); }
  if (typeof payload.aud !== "string" || stripFragment(payload.aud).toLowerCase() !== input.backendDid.toLowerCase() || !payload.aud.startsWith("did:pkh:")) return failure("wrong_delegatee");
  let session: VerifiedSiweSession;
  try { session = await verifySiweSession(input.siwe, input.signature); } catch { return failure("bad_session_signature"); }
  if (session.address.toLowerCase() !== input.address.toLowerCase()) return failure("wrong_delegator");
  const sessionExpiry = sessionAuthorityEnd(session, input.renewal);
  if (!Number.isFinite(sessionExpiry) || sessionExpiry <= now) return failure("session_expired");
  if (stripFragment(session.uri) !== sessionDid) return failure("session_mismatch");
  let proof: string;
  try {
    const headers = siweToDelegationHeaders({ siwe: input.siwe, signature: input.signature }) as { Authorization: string };
    proof = deps.computeDelegationCid(headers.Authorization);
  } catch { return failure("proof_mismatch"); }
  if (!Array.isArray(payload.prf) || payload.prf.length !== 1 || payload.prf[0] !== proof) return failure("proof_mismatch");
  const spaceId = makePkhSpaceId(session.address, session.chainId, "applications");
  if (!isRecord(payload.att)) return failure("insufficient_delegation");
  const entries = Object.entries(payload.att);
  const resources: VerifiedTranscriptWriter["resources"] = [];
  const ownerSpaces = policyExpected.map(entry => makePkhSpaceId(session.address, session.chainId, entry.space ?? "applications"));
  for (const [uri, abilities] of entries) {
    // Resolve each expected space from the signed owner's address, never portable metadata.
    if (!ownerSpaces.some(space => uri.startsWith(`${space}/`))) return failure("foreign_space_delegation");
    const target = policyExpected.find((entry, i) => uri === `${ownerSpaces[i]}/${entry.service}/${entry.path}`);
    if (!target) return failure("overbroad_delegation");
    if (!isRecord(abilities)) return failure("overbroad_delegation");
    const granted = Object.keys(abilities);
    if (granted.some((action) => !target.actions.includes(action))) return failure("overbroad_delegation");
    if (granted.length !== target.actions.length) return failure("insufficient_delegation");
    // SDK 2.11 and 3.1 emit one empty nota-bene ({}) for an unrestricted action.
    // An absent list is also unrestricted; any populated condition is not.
    if (granted.some((action) => {
      const clauses = abilities[action];
      return !Array.isArray(clauses) || (clauses.length !== 0 &&
        (clauses.length !== 1 || !isRecord(clauses[0]) || Object.keys(clauses[0]).length !== 0));
    })) return failure("overbroad_delegation");
    resources.push({ service: target.service, space: makePkhSpaceId(session.address, session.chainId, target.space ?? "applications"), path: target.path, actions: [...target.actions] });
  }
  if (resources.length !== policyExpected.length) return failure("insufficient_delegation");
  if (typeof payload.exp !== "number" || payload.exp * 1000 <= now + 60_000) return failure("expired");
  const isMessagesRead = policy === "trustbot-read" && policyExpected.some(entry => entry.space === "messages");
  // TC-4601: a Telegram read grant (messages space) lasts at most 30 days (TELEGRAM_READ_GRANT_MAX_MS).
  if (isMessagesRead && payload.exp * 1000 > now + 30 * 86_400_000) return failure("expiry_too_long");
  // TC-4601: transcript-writer (Notetaker, Calendar autojoin), exo-sync and primary TrustBot reads all reach 90 days; messages stay on their own cap above.
  const maxLifetimeMs = 90 * 86_400_000;
  if (payload.exp * 1000 > Math.min(sessionExpiry, now + maxLifetimeMs + 300_000)) return failure("expiry_too_long");
  if (payload.nbf !== undefined && (typeof payload.nbf !== "number" || payload.nbf * 1000 > now + 60_000)) return failure("not_yet_valid");
  let host: string | undefined;
  if (otherNode) {
    host = await recordedGrantHost(resources, input.configuredHost, deps);
    if (host === undefined) return failure("untrusted_host");
  }
  return { ok: true, verified: { cid: bundle.cid, authorization, ownerAddress: session.address.toLowerCase(), chainId: session.chainId, spaceId, sessionDid, backendDid: input.backendDid, policy, resources, expiresAt: new Date(payload.exp * 1000), ...(host === undefined ? {} : { host }) } };
}

/** An http(s) origin with nothing after it. */
function isNodeOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password &&
      value.replace(/\/$/, "") === url.origin;
  } catch { return false; }
}

/**
 * The node the owner's location record names for the grant's spaces, or undefined when the owner has no record
 * or the record lists no node for them. A registry that cannot be read throws, so a stored grant is kept for a retry.
 */
async function recordedGrantHost(resources: VerifiedTranscriptWriter["resources"], configuredHost: string, deps: GrantDependencies): Promise<string | undefined> {
  if (!deps.resolveRegisteredDelegationHost) return undefined;
  let registered: string | undefined;
  try {
    registered = await deps.resolveRegisteredDelegationHost(
      resources.map(resource => ({ service: resource.service, space: resource.space, path: resource.path, actions: [...resource.actions] })),
      configuredHost,
    );
  } catch (error) {
    if (isUnlistedSpace(error)) return undefined;
    throw error;
  }
  return registered === undefined ? undefined : new URL(registered).origin;
}

/** The owner's record exists but lists no node for the space (sdk-core `NodeNotFoundError` for a registered owner). */
function isUnlistedSpace(error: unknown): boolean {
  return isRecord(error) && error.code === "node_not_found" && isRecord(error.verdict) && error.verdict.status === "registered";
}

export async function parseStoredGrant(address: string, envelope: string, options: { backendDid: string; configuredHost: string; now?: number; policy?: GrantPolicy }, deps: GrantDependencies): Promise<GrantResult> {
  let parsed: unknown;
  try { parsed = JSON.parse(envelope); } catch { return failure("unsupported_bundle_shape"); }
  if (!isRecord(parsed) || parsed.format !== policies[options.policy ?? "transcript-writer"].envelopeFormat || parsed.v !== 1 || typeof parsed.delegation !== "string" || typeof parsed.siwe !== "string" || typeof parsed.signature !== "string") return failure("unsupported_bundle_shape");
  // The renewal stored beside the grant is the verify-renewal bearer's at accept time (routes/delegations.ts), never a client's.
  const renewal = parsed.renewal === undefined ? undefined : isSessionRenewal(parsed.renewal) ? parsed.renewal : null;
  if (renewal === null) return failure("unsupported_bundle_shape");
  const key = verificationCacheKey(address, envelope, options.backendDid, options.configuredHost, options.policy);
  const now = options.now ?? Date.now();
  const cached = verificationCache.get(key);
  if (cached && cached.until > now) {
    const { verified } = cached;
    if (verified.ownerAddress !== address.toLowerCase() || verified.spaceId !== makePkhSpaceId(address, verified.chainId, "applications")) {
      verificationCache.delete(key);
      return failure("wrong_delegator");
    }
    if (verified.expiresAt.getTime() > now) return { ok: true, verified };
    verificationCache.delete(key);
  }
  const result = await verifyTranscriptWriterGrant({ serialized: parsed.delegation, siwe: parsed.siwe, signature: parsed.signature, address, backendDid: options.backendDid, configuredHost: options.configuredHost, now, policy: options.policy, ...(renewal ? { renewal } : {}) }, deps);
  if (result.ok) verificationCache.set(key, { verified: result.verified, until: Math.min(result.verified.expiresAt.getTime(), now + 600_000) });
  return result;
}
