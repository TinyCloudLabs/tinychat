// Isolated `:health` authorization, Principle #2 delegate DID validation, and scoped read-only grants.
//
// Keeps ALL reads/writes/decrypts inside `:health` (`tinycloud:pkh:...:health`) and named key `health/v1`.
// Never requests :applications, connectors/, :biometrics, or whole-network decrypt.
// Avoids static `@tinycloud/web-sdk` value imports so non-DOM Bun tests can import this module cleanly.

import { APP_ID } from "@tinyboilerplate/core";
import { makePkhSpaceId } from "@tinycloud/sdk-core";
import type { Delegation, PermissionEntry, PortableDelegation, TinyCloudWeb } from "@tinycloud/web-sdk";

import { stepUpForApp, revokeDelegationAsOwner, type StepUpConnect } from "../../apps/stepUp";
import { completeSerializedActions, toPortableDelegation } from "../agentDelegation";
import { connectorNetworkSetupPermission, encryptionNetworkId } from "../connectors/encryptionGrant";
import {
  HEALTH_KEY_PATH,
  HEALTH_SPACE_NAME,
  healthDailyKvPrefix,
  healthSpaceId,
  type HealthStoreClient,
  type HealthStoreResult,
} from "./healthStore";

export const HEALTH_GRANT_MIN_MS = 60_000;
/** 29-day cap aligns with AGENT_DELEGATION_EXPIRY_MS so clock skew stays under the 30-day ceiling. */
export const HEALTH_GRANT_MAX_MS = 29 * 24 * 60 * 60 * 1000;
export const HEALTH_READ_GRANT_OPTIONS_DAYS = [7, 14, 29] as const;
const HEALTH_READ_GRANTS_STORAGE_PREFIX = "tinycloud:health:read-grants:v1:";
const DEFAULT_NODE_HOST = "https://tee.node.tinycloud.xyz";

/** Only Principle #2 self-describing DID methods allowed without live resolution. */
const ALLOWED_DID_PATTERNS: readonly RegExp[] = [
  /^did:key:z[1-9A-HJ-NP-Za-km-z]+$/,
  /^did:pkh:eip155:[1-9]\d*:0x[a-fA-F0-9]{40}$/,
  /^did:jwk:[A-Za-z0-9_-]+$/,
];

export function isAllowedHealthDelegateDid(raw: string): boolean {
  if (typeof raw !== "string" || raw.length === 0 || !/^\S+$/.test(raw)) return false;
  return ALLOWED_DID_PATTERNS.some((pattern) => pattern.test(raw));
}

export function healthSpaceWritePermissions(address: string, chainId = 1): PermissionEntry[] {
  const networkId = encryptionNetworkId(address, chainId);
  return [
    {
      service: "tinycloud.kv",
      space: HEALTH_SPACE_NAME,
      path: healthDailyKvPrefix("healthkit"),
      actions: ["get", "put", "list", "del"],
      skipPrefix: true,
      description: "Store and manage your daily Apple Health summaries in your health space.",
    },
    {
      service: "tinycloud.encryption",
      path: `${networkId}/${HEALTH_KEY_PATH}`,
      actions: ["decrypt", "key.create"],
      skipPrefix: true,
      description: "Encrypt and read your Apple Health summaries with your dedicated health/v1 key.",
    },
  ];
}

export function healthSpaceReadPermissions(address: string, chainId = 1): PermissionEntry[] {
  const networkId = encryptionNetworkId(address, chainId);
  return [
    {
      service: "tinycloud.kv",
      space: HEALTH_SPACE_NAME,
      path: healthDailyKvPrefix("healthkit"),
      actions: ["get", "list"],
      skipPrefix: true,
      description: "Read your daily Apple Health summaries from your health space.",
    },
    {
      service: "tinycloud.encryption",
      path: `${networkId}/${HEALTH_KEY_PATH}`,
      actions: ["decrypt"],
      skipPrefix: true,
      description: "Decrypt your Apple Health summaries using your health/v1 key.",
    },
  ];
}

export type HealthAccessClient = HealthStoreClient & {
  hasPermissions?: TinyCloudWeb["hasPermissions"];
  requestPermissions?: TinyCloudWeb["requestPermissions"];
  setRuntimePermissionSigner?: TinyCloudWeb["setRuntimePermissionSigner"];
  getEncryptionNetwork?: TinyCloudWeb["getEncryptionNetwork"];
  ensureEncryptionNetwork?: TinyCloudWeb["ensureEncryptionNetwork"];
  delegateTo?: TinyCloudWeb["delegateTo"];
  revokeDelegation?: TinyCloudWeb["revokeDelegation"];
  hosts?: TinyCloudWeb["hosts"];
  sql?: { db(resource: string): { query(sql: string): Promise<{ ok: boolean; data?: { rows?: unknown[][] } }> } };
  sqlForSpace?: TinyCloudWeb["sqlForSpace"];
};

export function hasHealthSpaceWritePermissions(tcw: Pick<HealthAccessClient, "session" | "hasPermissions">): boolean {
  const session = tcw.session?.();
  if (!session?.address || typeof tcw.hasPermissions !== "function") return false;
  return tcw.hasPermissions(healthSpaceWritePermissions(session.address, session.chainId ?? 1));
}

export interface EnsureHealthAccessOptions {
  interactive?: boolean;
  connect?: StepUpConnect;
  maxExpiryMs?: number;
  requestApproval?: (permissions: PermissionEntry[], maxExpiryMs?: number) => Promise<boolean>;
}

/**
 * Ensures `:health` KV write permissions, encryption network (`health/v1`), and space hosting are ready.
 * Bundles `network.create` + `:health` + `health/v1` into one OpenKey step-up when interactive.
 * Never prompts when `interactive === false`.
 */
export async function ensureHealthSpaceAuthorized(
  tcw: HealthAccessClient,
  options: EnsureHealthAccessOptions = {},
): Promise<HealthStoreResult<{ spaceId: string; networkId: string }>> {
  const session = tcw.session?.();
  if (!session?.address) {
    return { ok: false, error: { code: "SESSION_MISSING", message: "Sign in to authorize Apple Health." } };
  }
  const chainId = session.chainId ?? 1;
  const spaceId = healthSpaceId(session.address, chainId);
  const networkId = encryptionNetworkId(session.address, chainId);
  const interactive = options.interactive !== false;

  const writePerms = healthSpaceWritePermissions(session.address, chainId);
  const hasWrite = typeof tcw.hasPermissions === "function" ? tcw.hasPermissions(writePerms) : false;

  const existingNetwork = typeof tcw.getEncryptionNetwork === "function"
    ? await tcw.getEncryptionNetwork().catch(() => null)
    : {};
  const networkMissing = existingNetwork === null;
  const networkSetupPerm = connectorNetworkSetupPermission(session.address, chainId);
  const hasNetworkSetup = typeof tcw.hasPermissions === "function" ? tcw.hasPermissions([networkSetupPerm]) : false;

  const missing: PermissionEntry[] = [];
  if (!hasWrite) missing.push(...writePerms);
  if (networkMissing && !hasNetworkSetup) missing.push(networkSetupPerm);

  if (missing.length > 0) {
    if (!interactive) {
      return {
        ok: false,
        error: {
          code: "HEALTH_PERMISSION_REQUIRED",
          message: "Authorize Apple Health storage in Connectors first.",
        },
      };
    }

    let approved: boolean;
    try {
      approved = options.requestApproval
        ? await options.requestApproval(missing, options.maxExpiryMs)
        : await stepUpForApp(tcw as unknown as TinyCloudWeb, missing, options.connect, {
            ...(options.maxExpiryMs !== undefined ? { maxExpiryMs: options.maxExpiryMs } : {}),
          });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, error: { code: "HEALTH_PERMISSION_ERROR", message } };
    }

    if (!approved) {
      return {
        ok: false,
        error: {
          code: "HEALTH_PERMISSION_DECLINED",
          message: "Apple Health storage permission was not approved.",
        },
      };
    }
  }

  try {
    if (networkMissing && typeof tcw.ensureEncryptionNetwork === "function") {
      await tcw.ensureEncryptionNetwork();
    }
    const descriptor = await tcw.keys.ensureKey(HEALTH_KEY_PATH, { networkId });
    if (descriptor.state !== "active" || descriptor.kind !== "deterministic") {
      return {
        ok: false,
        error: {
          code: "HEALTH_KEY_DESCRIPTOR_INVALID",
          message: `Unexpected health/v1 key state (${descriptor.state}/${descriptor.kind}).`,
        },
      };
    }
    if (typeof tcw.ensureOwnedSpaceHosted === "function") {
      await tcw.ensureOwnedSpaceHosted(HEALTH_SPACE_NAME);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: { code: "HEALTH_SETUP_ERROR", message } };
  }

  return { ok: true, data: { spaceId, networkId } };
}

export interface ConnectedFeedAgent {
  agentId: string;
  agentDid: string;
  label: string;
}

/** Reads connected Feed agents from `home_feed.feed_agents`, keeping only Principle #2 verifiable DIDs. */
export async function listConnectedFeedAgents(tcw: HealthAccessClient): Promise<ConnectedFeedAgent[]> {
  const session = tcw.session?.();
  if (!session?.address) return [];
  const homeFeedResource = `${APP_ID}/home_feed`;
  const sql = "SELECT agent_id, agent_did, label FROM feed_agents ORDER BY label";

  try {
    let rows: unknown[][] | undefined;
    if (tcw.sql && typeof tcw.sql.db === "function") {
      const res = await tcw.sql.db(homeFeedResource).query(sql);
      if (res.ok) rows = res.data?.rows;
    } else if (typeof tcw.sqlForSpace === "function") {
      const appsSpace = makePkhSpaceId(session.address, session.chainId ?? 1, "applications");
      const res = await tcw.sqlForSpace(appsSpace).query(sql);
      if (res.ok) rows = res.data?.rows;
    }
    if (!rows) return [];

    const out: ConnectedFeedAgent[] = [];
    for (const row of rows) {
      const agentId = typeof row[0] === "string" ? row[0].trim() : "";
      const agentDid = typeof row[1] === "string" ? row[1].trim() : "";
      const label = typeof row[2] === "string" && row[2].trim() ? row[2].trim() : agentId;
      if (!agentId || !agentDid || !isAllowedHealthDelegateDid(agentDid)) continue;
      out.push({ agentId, agentDid, label });
    }
    return out;
  } catch {
    return [];
  }
}

export interface HealthReadGrantRecord {
  cid: string;
  delegateDid: string;
  label: string;
  spaceId: string;
  keyPath: typeof HEALTH_KEY_PATH;
  createdAt: string;
  expiresAt: string;
}

function readGrantsStorageKey(ownerAddress: string): string {
  return `${HEALTH_READ_GRANTS_STORAGE_PREFIX}${ownerAddress.toLowerCase()}`;
}

export function readTrackedHealthReadGrants(ownerAddress: string, nowMs = Date.now()): HealthReadGrantRecord[] {
  if (typeof window === "undefined" || !window.localStorage) return [];
  try {
    const raw = window.localStorage.getItem(readGrantsStorageKey(ownerAddress));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is HealthReadGrantRecord => {
      if (!item || typeof item !== "object") return false;
      const g = item as Partial<HealthReadGrantRecord>;
      if (
        typeof g.cid !== "string" || !g.cid
        || typeof g.delegateDid !== "string" || !isAllowedHealthDelegateDid(g.delegateDid)
        || typeof g.label !== "string"
        || typeof g.spaceId !== "string"
        || g.keyPath !== HEALTH_KEY_PATH
        || typeof g.createdAt !== "string"
        || typeof g.expiresAt !== "string"
      ) {
        return false;
      }
      const exp = Date.parse(g.expiresAt);
      return Number.isFinite(exp) && exp > nowMs;
    });
  } catch {
    return [];
  }
}

function writeTrackedHealthReadGrants(ownerAddress: string, grants: readonly HealthReadGrantRecord[]): void {
  if (typeof window === "undefined" || !window.localStorage) return;
  try {
    if (grants.length === 0) window.localStorage.removeItem(readGrantsStorageKey(ownerAddress));
    else window.localStorage.setItem(readGrantsStorageKey(ownerAddress), JSON.stringify(grants));
  } catch {
    // Best-effort UI tracking; delegation authority itself lives on the TinyCloud node.
  }
}

export function saveTrackedHealthReadGrant(ownerAddress: string, grant: HealthReadGrantRecord): void {
  const existing = readTrackedHealthReadGrants(ownerAddress).filter((g) => g.cid !== grant.cid);
  writeTrackedHealthReadGrants(ownerAddress, [grant, ...existing]);
}

export function removeTrackedHealthReadGrant(ownerAddress: string, cid: string): void {
  const next = readTrackedHealthReadGrants(ownerAddress).filter((g) => g.cid !== cid);
  writeTrackedHealthReadGrants(ownerAddress, next);
}

export interface MintHealthReadGrantInput {
  delegateDid: string;
  label?: string;
  expiryMs?: number;
  host?: string;
  now?: () => number;
  serialize?: (portable: PortableDelegation) => string;
}

export interface MintedHealthReadGrant {
  grant: HealthReadGrantRecord;
  serializedDelegation: string;
}

/**
 * Mints a time-bounded, read-only UCAN delegation to `delegateDid` scoped strictly to `:health`
 * (`sources/healthkit/daily/`) and `health/v1` (`decrypt`).
 */
export async function mintHealthReadGrant(
  tcw: HealthAccessClient,
  input: MintHealthReadGrantInput,
): Promise<HealthStoreResult<MintedHealthReadGrant>> {
  const session = tcw.session?.();
  if (!session?.address) {
    return { ok: false, error: { code: "SESSION_MISSING", message: "Sign in before granting health read access." } };
  }
  const delegateDid = input.delegateDid.trim();
  if (!isAllowedHealthDelegateDid(delegateDid)) {
    return {
      ok: false,
      error: {
        code: "INVALID_DELEGATE_DID",
        message: "Enter a verified did:key, did:pkh (eip155), or did:jwk identifier.",
      },
    };
  }
  if (typeof tcw.delegateTo !== "function") {
    return {
      ok: false,
      error: { code: "DELEGATION_UNSUPPORTED", message: "This session cannot mint delegations." },
    };
  }

  const chainId = session.chainId ?? 1;
  const nowMs = (input.now ?? Date.now)();
  const requestedMs = typeof input.expiryMs === "number" && Number.isFinite(input.expiryMs)
    ? input.expiryMs
    : HEALTH_GRANT_MAX_MS;
  const expiry = Math.min(Math.max(requestedMs, HEALTH_GRANT_MIN_MS), HEALTH_GRANT_MAX_MS);
  const permissions = healthSpaceReadPermissions(session.address, chainId);

  try {
    const result = await tcw.delegateTo(delegateDid, permissions, { expiry });
    const host = input.host ?? tcw.hosts?.[0] ?? DEFAULT_NODE_HOST;
    const delegation = result.delegation as unknown as Delegation;
    const portable = toPortableDelegation(delegation, session.address, chainId, host);
    const serialize = input.serialize ?? (await import("@tinycloud/web-sdk")).serializeDelegation;
    const serializedDelegation = completeSerializedActions(portable, serialize);
    const cid = delegation.cid;

    const grant: HealthReadGrantRecord = {
      cid,
      delegateDid,
      label: input.label?.trim() || `${delegateDid.slice(0, 18)}…`,
      spaceId: healthSpaceId(session.address, chainId),
      keyPath: HEALTH_KEY_PATH,
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + expiry).toISOString(),
    };
    saveTrackedHealthReadGrant(session.address, grant);
    return { ok: true, data: { grant, serializedDelegation } };
  } catch (err) {
    return {
      ok: false,
      error: {
        code: "HEALTH_DELEGATE_ERROR",
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }
}

export async function revokeHealthReadGrant(
  tcw: Pick<HealthAccessClient, "session" | "revokeDelegation">,
  cid: string,
  options: { connect?: StepUpConnect; onDecline?: () => void } = {},
): Promise<HealthStoreResult<{ cid: string }>> {
  if (typeof tcw.revokeDelegation !== "function") {
    return {
      ok: false,
      error: { code: "REVOKE_UNSUPPORTED", message: "This session cannot revoke delegations." },
    };
  }
  try {
    await revokeDelegationAsOwner(
      tcw as { revokeDelegation(id: string): Promise<unknown> },
      cid,
      options.connect,
      options.onDecline,
    );
    const address = tcw.session?.()?.address;
    if (address) removeTrackedHealthReadGrant(address, cid);
    return { ok: true, data: { cid } };
  } catch (err) {
    return {
      ok: false,
      error: {
        code: "HEALTH_REVOKE_ERROR",
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }
}
