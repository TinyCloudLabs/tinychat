// Isolated `:health` authorization, Principle #2 delegate DID validation, and scoped read-only grants.
//
// Keeps ALL reads/writes/decrypts inside `:health` (`tinycloud:pkh:...:health`) and named key `health/v1`.
// Never requests :applications, connectors/, :biometrics, or whole-network decrypt.
// Avoids static `@tinycloud/web-sdk` value imports so non-DOM Bun tests can import this module cleanly.

import { APP_ID, SESSION_EXPIRATION_MS } from "@tinyboilerplate/core";
import type { ConnectWalletResult } from "@tinyboilerplate/client";
import { extractRecapAttenuations, makePkhSpaceId } from "@tinycloud/sdk-core";
import type {
  BrowserWalletProvider,
  BrowserWasmBindings,
  Delegation,
  Manifest,
  PermissionEntry,
  PortableDelegation,
  TinyCloudNodeConfig,
  TinyCloudWeb,
} from "@tinycloud/web-sdk";

import { stepUpForApp, revokeDelegationAsOwner, type StepUpConnect } from "../../apps/stepUp";
import { assertAgentOwner, completeSerializedActions, toPortableDelegation } from "../agentDelegation";
import { connectorNetworkSetupPermission, encryptionNetworkId } from "../connectors/encryptionGrant";
import { APP_NAME } from "../homeSite";
import { openkeyPasskeysSupported } from "../openkeyPasskeys";
import { isOwnerDecline } from "../openKeySigner";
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
const REQUIRED_HEALTH_KV_WRITE_ACTIONS = ["tinycloud.kv/get", "tinycloud.kv/put", "tinycloud.kv/list", "tinycloud.kv/del"] as const;

/** Only Principle #2 self-describing DID methods allowed without live resolution. */
const ALLOWED_DID_PATTERNS: readonly RegExp[] = [
  /^did:key:z[1-9A-HJ-NP-Za-km-z]+$/,
  /^did:pkh:eip155:[1-9]\d*:0x[a-fA-F0-9]{40}$/,
  /^did:jwk:[A-Za-z0-9_-]+$/,
];

export type HealthFreshConnect = (config: {
  appName: string;
  host: string;
  passkeysSupported: boolean;
}) => Promise<Pick<ConnectWalletResult, "address" | "web3Provider">>;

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
      description: "Store and manage your daily Apple Health summaries in your private health space.",
    },
    {
      service: "tinycloud.encryption",
      path: `${networkId}/${HEALTH_KEY_PATH}`,
      actions: ["decrypt", "key.create"],
      skipPrefix: true,
      description: "Encrypt and read your Apple Health summaries with your dedicated health key.",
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
      description: "Read your daily Apple Health summaries from your private health space.",
    },
    {
      service: "tinycloud.encryption",
      path: `${networkId}/${HEALTH_KEY_PATH}`,
      actions: ["decrypt"],
      skipPrefix: true,
      description: "Decrypt your Apple Health summaries using your dedicated health key.",
    },
  ];
}

export function healthReadConsentManifest(): Manifest {
  return {
    manifest_version: 1,
    app_id: "xyz.tinycloud.tinychat.health-read",
    name: "TinyCloud One Apple Health",
    description: "Grant read-only access to your daily Apple Health summaries.",
    defaults: false,
    includePublicSpace: false,
    space: HEALTH_SPACE_NAME,
    prefix: "",
    expiry: "90d",
    permissions: [
      {
        service: "tinycloud.kv",
        space: HEALTH_SPACE_NAME,
        path: healthDailyKvPrefix("healthkit"),
        actions: ["get", "list"],
        skipPrefix: true,
        description: "Read your daily Apple Health summaries from your private health space.",
      },
    ],
  };
}

export function healthReadRawAbilities(address: string, chainId = 1): Record<string, string[]> {
  const networkId = encryptionNetworkId(address, chainId);
  return {
    [`${networkId}/${HEALTH_KEY_PATH}`]: ["tinycloud.encryption/decrypt"],
  };
}

export function healthWriteConsentManifest(): Manifest {
  return {
    manifest_version: 1,
    app_id: "xyz.tinycloud.tinychat.health",
    name: "TinyCloud One Apple Health",
    description: "Store and read your daily Apple Health summaries in your private health space.",
    defaults: false,
    includePublicSpace: false,
    space: HEALTH_SPACE_NAME,
    prefix: "",
    expiry: "90d",
    permissions: [
      {
        service: "tinycloud.kv",
        space: HEALTH_SPACE_NAME,
        path: healthDailyKvPrefix("healthkit"),
        actions: ["get", "put", "list", "del"],
        skipPrefix: true,
        description: "Store and manage your daily Apple Health summaries in your private health space.",
      },
    ],
  };
}

export function healthWriteRawAbilities(address: string, chainId = 1, includeNetworkCreate = false): Record<string, string[]> {
  const networkId = encryptionNetworkId(address, chainId);
  return {
    [`${networkId}/${HEALTH_KEY_PATH}`]: ["tinycloud.encryption/decrypt", "tinycloud.encryption/key.create"],
    ...(includeNetworkCreate ? { [networkId]: ["tinycloud.encryption/network.create"] } : {}),
  };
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
  sessionDid?: TinyCloudWeb["sessionDid"];
  getRuntimePermissionDelegations?: TinyCloudWeb["getRuntimePermissionDelegations"];
  useRuntimeDelegation?: TinyCloudWeb["useRuntimeDelegation"];
  sql?: { db(resource: string): { query(sql: string): Promise<{ ok: boolean; data?: { rows?: unknown[][] } }> } };
  sqlForSpace?: TinyCloudWeb["sqlForSpace"];
};

function actionSetCovers(granted: readonly string[], servicePrefix: string, required: readonly string[]): boolean {
  const normalized = new Set(
    granted.map((action) => (action.includes("/") ? action : `${servicePrefix}/${action}`)),
  );
  if (normalized.has(`${servicePrefix}/*`)) return true;
  return required.every((req) => normalized.has(req));
}

function kvPathCovers(grantedPath: string, targetPrefix: string): boolean {
  if (grantedPath === "" || grantedPath === "/") return true;
  if (grantedPath.endsWith("/**")) return targetPrefix.startsWith(grantedPath.slice(0, -3));
  if (grantedPath.endsWith("/")) return targetPrefix.startsWith(grantedPath);
  return grantedPath === targetPrefix;
}

function runtimeDelegationsCoverHealthWrite(tcw: Pick<HealthAccessClient, "getRuntimePermissionDelegations">, spaceId: string, keyResource: string, nowMs: number): boolean {
  if (typeof tcw.getRuntimePermissionDelegations !== "function") return false;
  let delegations: readonly PortableDelegation[];
  try {
    delegations = tcw.getRuntimePermissionDelegations();
  } catch {
    return false;
  }
  const targetKvPath = healthDailyKvPrefix("healthkit");
  const kvActions: string[] = [];
  const encActions: string[] = [];

  for (const delegation of delegations) {
    const expMs = delegation.expiry instanceof Date ? delegation.expiry.getTime() : Date.parse(String(delegation.expiry ?? ""));
    if (Number.isFinite(expMs) && expMs <= nowMs) continue;

    const resources = Array.isArray(delegation.resources) && delegation.resources.length > 0
      ? delegation.resources
      : (delegation.path ? [{ service: "kv", space: delegation.spaceId, path: delegation.path, actions: delegation.actions ?? [] }] : []);

    for (const res of resources) {
      if ((res.service === "kv" || res.service === "tinycloud.kv") && res.space === spaceId && kvPathCovers(res.path, targetKvPath)) {
        kvActions.push(...res.actions);
      }
      if ((res.service === "encryption" || res.service === "tinycloud.encryption") && res.path === keyResource) {
        encActions.push(...res.actions);
      }
    }
  }

  return (
    actionSetCovers(kvActions, "tinycloud.kv", REQUIRED_HEALTH_KV_WRITE_ACTIONS)
    && actionSetCovers(encActions, "tinycloud.encryption", ["tinycloud.encryption/decrypt"])
  );
}

function siweCoversHealthWrite(siwe: string | undefined, spaceId: string, keyResource: string): boolean {
  if (!siwe) return false;
  let att: Record<string, Record<string, unknown>>;
  try {
    att = extractRecapAttenuations(siwe);
  } catch {
    return false;
  }
  const targetKvPath = healthDailyKvPrefix("healthkit");
  const kvActions: string[] = [];
  const encActions: string[] = [];

  for (const [resource, abilities] of Object.entries(att)) {
    const actionKeys = Object.keys(abilities ?? {});
    const kvPrefix = `${spaceId}/kv/`;
    if (resource.startsWith(kvPrefix)) {
      const path = resource.slice(kvPrefix.length);
      if (kvPathCovers(path, targetKvPath)) {
        kvActions.push(...actionKeys);
      }
    } else if (resource === spaceId) {
      kvActions.push(...actionKeys.filter((a) => a.startsWith("tinycloud.kv/")));
    }
    if (resource === keyResource) {
      encActions.push(...actionKeys);
    }
  }

  return (
    actionSetCovers(kvActions, "tinycloud.kv", REQUIRED_HEALTH_KV_WRITE_ACTIONS)
    && actionSetCovers(encActions, "tinycloud.encryption", ["tinycloud.encryption/decrypt"])
  );
}

export function hasHealthSpaceWritePermissions(
  tcw: Pick<HealthAccessClient, "session" | "hasPermissions" | "getRuntimePermissionDelegations">,
  nowMs = Date.now(),
): boolean {
  const session = tcw.session?.();
  if (!session?.address) return false;
  const chainId = session.chainId ?? 1;
  const spaceId = healthSpaceId(session.address, chainId);
  const keyResource = `${encryptionNetworkId(session.address, chainId)}/${HEALTH_KEY_PATH}`;

  if (runtimeDelegationsCoverHealthWrite(tcw, spaceId, keyResource, nowMs)) return true;
  if (siweCoversHealthWrite(session.siwe, spaceId, keyResource)) return true;

  if (typeof tcw.hasPermissions !== "function") return false;
  try {
    return tcw.hasPermissions(healthSpaceWritePermissions(session.address, chainId));
  } catch {
    return false;
  }
}

interface FreshHealthSignInOptions {
  sessionAddress: string | null | undefined;
  manifest: Manifest;
  additionalRawAbilities: Record<string, string[]>;
  host: string;
  appName?: string;
  openkeyHost?: string;
  domain?: string;
  tinycloudRegistryUrl?: string | null;
  newUserHost?: string | null;
  connect?: HealthFreshConnect;
  _wasmBindings?: BrowserWasmBindings;
}

async function withFreshHealthSignInNode<T>(
  options: FreshHealthSignInOptions,
  run: (node: InstanceType<(typeof import("@tinycloud/web-sdk"))["TinyCloudNode"]>) => Promise<T>,
): Promise<T> {
  const connect = options.connect ?? (await import("@tinyboilerplate/client")).connectWallet;
  const connected = await connect({
    appName: options.appName ?? APP_NAME,
    host: options.openkeyHost ?? (import.meta.env.VITE_OPENKEY_HOST || "https://openkey.so"),
    passkeysSupported: openkeyPasskeysSupported(),
  });
  assertAgentOwner(options.sessionAddress, connected.address);

  const {
    BrowserSessionStorage,
    BrowserWalletSigner,
    BrowserWasmBindings,
    TinyCloudNode,
  } = await import("@tinycloud/web-sdk");

  const memory = new Map<string, string>();
  const storage: Storage = {
    get length() {
      return memory.size;
    },
    clear: () => {
      memory.clear();
    },
    getItem: (k: string) => memory.get(k) ?? null,
    key: (i: number) => Array.from(memory.keys())[i] ?? null,
    removeItem: (k: string) => {
      memory.delete(k);
    },
    setItem: (k: string, v: string) => {
      memory.set(k, String(v));
    },
  };

  const wasmBindings = options._wasmBindings ?? new BrowserWasmBindings();
  await wasmBindings.ensureInitialized();

  const browserDomain = typeof window !== "undefined" && window.location?.host ? window.location.host : "tinycloud.one";
  const domain = options.domain ?? browserDomain;
  const uri = options.domain === undefined && typeof window !== "undefined" ? window.location?.origin : undefined;

  const nodeConfig: TinyCloudNodeConfig = {
    host: options.host,
    ...(options.tinycloudRegistryUrl !== undefined ? { tinycloudRegistryUrl: options.tinycloudRegistryUrl } : {}),
    ...(options.newUserHost !== undefined ? { newUserHost: options.newUserHost } : {}),
    signer: new BrowserWalletSigner(connected.web3Provider as unknown as BrowserWalletProvider),
    wasmBindings,
    sessionStorage: new BrowserSessionStorage({ storage }),
    domain,
    ...(uri ? { uri } : {}),
    autoCreateSpace: false,
    autoBootstrapAccount: false,
    includeAccountRegistryPermissions: false,
    sessionExpirationMs: SESSION_EXPIRATION_MS,
    manifest: options.manifest,
    additionalRawAbilities: options.additionalRawAbilities,
  };

  const node = new TinyCloudNode(nodeConfig);
  try {
    await node.signIn();
    return await run(node);
  } finally {
    // Keep the parent session key active for minted child delegations; clear throwaway memory only.
    memory.clear();
  }
}

export interface EnsureHealthAccessOptions {
  interactive?: boolean;
  connect?: StepUpConnect;
  freshConnect?: HealthFreshConnect;
  maxExpiryMs?: number;
  host?: string;
  appName?: string;
  openkeyHost?: string;
  domain?: string;
  tinycloudRegistryUrl?: string | null;
  newUserHost?: string | null;
  _wasmBindings?: BrowserWasmBindings;
  requestApproval?: (permissions: PermissionEntry[], maxExpiryMs?: number) => Promise<boolean>;
}

/**
 * Ensures `:health` KV write permissions and `health/v1` encryption readiness.
 * Never prompts or performs setup RPCs when `interactive === false`, or when permissions are already held.
 * Hosting of `:health` remains lazy on first write in `healthStore.ts`.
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

  if (hasHealthSpaceWritePermissions(tcw)) {
    return { ok: true, data: { spaceId, networkId } };
  }

  if (!interactive) {
    return {
      ok: false,
      error: {
        code: "HEALTH_PERMISSION_REQUIRED",
        message: "Authorize Apple Health storage in Connectors first.",
      },
    };
  }

  const writePerms = healthSpaceWritePermissions(session.address, chainId);
  const existingNetwork = typeof tcw.getEncryptionNetwork === "function"
    ? await tcw.getEncryptionNetwork().catch(() => null)
    : {};
  const networkMissing = existingNetwork === null;
  const networkSetupPerm = connectorNetworkSetupPermission(session.address, chainId);
  let hasNetworkSetup = false;
  if (typeof tcw.hasPermissions === "function") {
    try {
      hasNetworkSetup = tcw.hasPermissions([networkSetupPerm]);
    } catch {
      hasNetworkSetup = false;
    }
  }

  const missing: PermissionEntry[] = [...writePerms];
  if (networkMissing && !hasNetworkSetup) missing.push(networkSetupPerm);

  if (options.requestApproval) {
    let approved: boolean;
    try {
      approved = await options.requestApproval(missing, options.maxExpiryMs);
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
            message: `Unexpected health key state (${descriptor.state}/${descriptor.kind}).`,
          },
        };
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, error: { code: "HEALTH_SETUP_ERROR", message } };
    }

    return { ok: true, data: { spaceId, networkId } };
  }

  const sessionDid = typeof tcw.sessionDid === "string" ? tcw.sessionDid.split("#")[0] : "";
  if (typeof tcw.useRuntimeDelegation === "function" && sessionDid.length > 0) {
    const host = options.host ?? tcw.hosts?.[0] ?? DEFAULT_NODE_HOST;
    const requestedMs = typeof options.maxExpiryMs === "number" && Number.isFinite(options.maxExpiryMs)
      ? options.maxExpiryMs
      : HEALTH_GRANT_MAX_MS;
    const expiry = Math.min(Math.max(requestedMs, HEALTH_GRANT_MIN_MS), HEALTH_GRANT_MAX_MS);

    try {
      const delegated = await withFreshHealthSignInNode(
        {
          sessionAddress: session.address,
          manifest: healthWriteConsentManifest(),
          additionalRawAbilities: healthWriteRawAbilities(session.address, chainId, networkMissing && !hasNetworkSetup),
          host,
          appName: options.appName,
          openkeyHost: options.openkeyHost,
          domain: options.domain,
          tinycloudRegistryUrl: options.tinycloudRegistryUrl,
          newUserHost: options.newUserHost,
          connect: options.freshConnect,
          _wasmBindings: options._wasmBindings,
        },
        async (node) => {
          if (networkMissing) {
            await node.ensureEncryptionNetwork();
          }
          const descriptor = await node.keys.ensureKey(HEALTH_KEY_PATH, { networkId });
          if (descriptor.state !== "active" || descriptor.kind !== "deterministic") {
            throw new Error(`Unexpected health key state (${descriptor.state}/${descriptor.kind}).`);
          }
          const readPerms = healthSpaceReadPermissions(session.address, chainId);
          const runtimePerms: PermissionEntry[] = [writePerms[0]!, readPerms[1]!];
          const res = await node.delegateTo(sessionDid, runtimePerms, { expiry });
          const portable = toPortableDelegation(
            res.delegation as unknown as Delegation,
            session.address,
            chainId,
            host,
          );
          return portable;
        },
      );
      await tcw.useRuntimeDelegation(delegated);
      return { ok: true, data: { spaceId, networkId } };
    } catch (err) {
      if (isOwnerDecline(err) || (err instanceof DOMException && err.name === "NotAllowedError")) {
        return {
          ok: false,
          error: {
            code: "HEALTH_PERMISSION_DECLINED",
            message: "Apple Health storage permission was not approved.",
          },
        };
      }
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, error: { code: "HEALTH_SETUP_ERROR", message } };
    }
  }

  let approved: boolean;
  try {
    approved = await stepUpForApp(tcw as unknown as TinyCloudWeb, missing, options.connect, {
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
          message: `Unexpected health key state (${descriptor.state}/${descriptor.kind}).`,
        },
      };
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
  appName?: string;
  openkeyHost?: string;
  domain?: string;
  tinycloudRegistryUrl?: string | null;
  newUserHost?: string | null;
  connect?: HealthFreshConnect;
  _wasmBindings?: BrowserWasmBindings;
  now?: () => number;
  serialize?: (portable: PortableDelegation) => string;
}

export interface MintedHealthReadGrant {
  grant: HealthReadGrantRecord;
  serializedDelegation: string;
}

/**
 * Mints a time-bounded, read-only UCAN delegation to `delegateDid` scoped strictly to `:health`
 * (`sources/healthkit/daily/`) and `health/v1` (`decrypt`) via an isolated fresh OpenKey sign-in
 * carrying `healthReadRawAbilities` in its signed SIWE ReCap.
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

  const chainId = session.chainId ?? 1;
  const nowMs = (input.now ?? Date.now)();
  const requestedMs = typeof input.expiryMs === "number" && Number.isFinite(input.expiryMs)
    ? input.expiryMs
    : HEALTH_GRANT_MAX_MS;
  const expiry = Math.min(Math.max(requestedMs, HEALTH_GRANT_MIN_MS), HEALTH_GRANT_MAX_MS);
  const permissions = healthSpaceReadPermissions(session.address, chainId);
  const host = input.host ?? tcw.hosts?.[0] ?? DEFAULT_NODE_HOST;

  try {
    const result = await withFreshHealthSignInNode(
      {
        sessionAddress: session.address,
        manifest: healthReadConsentManifest(),
        additionalRawAbilities: healthReadRawAbilities(session.address, chainId),
        host,
        appName: input.appName,
        openkeyHost: input.openkeyHost,
        domain: input.domain,
        tinycloudRegistryUrl: input.tinycloudRegistryUrl,
        newUserHost: input.newUserHost,
        connect: input.connect,
        _wasmBindings: input._wasmBindings,
      },
      (node) => node.delegateTo(delegateDid, permissions, { expiry }),
    );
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
