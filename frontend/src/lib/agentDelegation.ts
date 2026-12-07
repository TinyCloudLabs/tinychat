// Agent delegation mint + courier for the hosted TinyCloud MCP.
//
// After SIWE sign-in, on first agent use, the FRONTEND mints ONE read-only
// connectors delegation from the user's wallet to the MCP service DID using an
// isolated consent session, then couriers it to the backend via
// POST /api/agent/session. Grants are minted for 29d so clock skew cannot push
// them past the MCP's 30d native grant ceiling (TC-4601).

// `serializeDelegation` stays lazy for both the agent and transcript couriers.
// A static @tinycloud/web-sdk value import references HTMLElement at load and
// breaks non-DOM consumers (including bun tests); a second node-sdk import
// also double-defines web-sdk's custom element in the browser. The dynamic import
// reuses the already-loaded browser copy only when the real courier needs it.
import type { Config as TinyCloudWebSdkConfig, Delegation, Manifest, PermissionEntry, PortableDelegation, TinyCloudWeb } from "@tinycloud/web-sdk";
import type { ConnectWalletResult } from "@tinyboilerplate/client";
import { openkeyPasskeysSupported } from "./openkeyPasskeys.js";
import { sdkUiPlatform } from "./platform";
import { SESSION_EXPIRATION_MS } from "@tinyboilerplate/core";
import { localValidationEnabled, prepareLocalSignIn } from "./localValidation";
import { withOwnerSignature } from "./replication/readOnlyAccountProvider";

/**
 * Agent grant lifetime: 29 days. The MCP's native grant auth rejects a child grant that ends more than 30 days out
 * (`NATIVE_GRANT_MAX_LIFETIME_SECONDS` in js-sdk `packages/mcp/src/native-auth.ts`), checked on THEIR clock. A full 30 days
 * minted on a browser clock a few seconds fast fails that check; the one-day margin absorbs skew. The 90-day backend
 * ceiling (SESSION_EXPIRATION_MS) does not apply here. Each grant stays inside its parent consent session (90d,
 * MCP_CONSENT_MANIFEST.expiry).
 *
 * No renewal lease: the grant is a child UCAN minted from a throwaway in-memory consent session, and the MCP checks
 * the child's own signed expiry. A node lease on that parent would not move the child's end, and nothing can re-mint
 * it without the owner's passkey, so the owner reconnects the agent when it ends.
 */
export const AGENT_DELEGATION_EXPIRY_MS = 29 * 24 * 60 * 60 * 1000;

const TINYCHAT_DATA_SPACE = "applications";

/** Exact delegation for read-only meeting transcript access over the hosted MCP. */
export const TRANSCRIPT_PERMISSIONS: PermissionEntry[] = [
  { service: "tinycloud.sql", space: TINYCHAT_DATA_SPACE, path: "xyz.tinycloud.tinychat/connectors", actions: ["read"], skipPrefix: true },
  { service: "tinycloud.kv", space: TINYCHAT_DATA_SPACE, path: "xyz.tinycloud.tinychat/connectors/", actions: ["get", "list"], skipPrefix: true },
];

/**
 * Consent session for the MCP grant: transcript access only. The MCP takes
 * exactly SQL read and KV get/list on the connectors data and nothing else.
 */
export const MCP_CONSENT_MANIFEST: Manifest = {
  manifest_version: 1,
  app_id: "xyz.tinycloud.tinychat.private-agent",
  name: "TinyCloud One private agent",
  description: "Authorize TinyCloud One to read your meeting transcripts.",
  defaults: false,
  includePublicSpace: false,
  space: TINYCHAT_DATA_SPACE,
  prefix: "",
  // The parent consent session (SESSION_EXPIRATION_MS). Grants minted from it last 29d (AGENT_DELEGATION_EXPIRY_MS).
  expiry: "90d",
  permissions: [...TRANSCRIPT_PERMISSIONS],
};

/** The grant handed to the backend for an MCP account: one serialized delegation to the MCP service DID. */
export interface McpSessionGrant {
  mcp: { delegation: string };
}

const DEFAULT_HOST = "https://tee.node.tinycloud.xyz";
const CSRF_HEADER = "X-Requested-With";
const CSRF_VALUE = "XMLHttpRequest";

// Decode a url-safe base64 string (handles `-`/`_` and missing padding).
// Browser-safe — no node-only crypto.
function base64UrlDecode(input: string): string {
  let b64 = input.replace(/-/g, "+").replace(/_/g, "/");
  const pad = b64.length % 4;
  if (pad) b64 += "=".repeat(4 - pad);
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

// web-sdk serializes the top-level `actions` summary field lossily — it emits only
// ["tinycloud.capabilities/read"] even though the signed delegationHeader.Authorization
// JWT grants all the SQL/KV actions. We recover the true grant set from the JWT's
// `att` claim. `actions` is an UNSIGNED summary field, so rewriting it does NOT
// affect the signature inside delegationHeader.
export function actionsFromAuthJwt(authHeader: string): string[] | null {
  try {
    const jwt = authHeader.replace(/^Bearer\s+/i, "");
    const parts = jwt.split(".");
    if (parts.length < 2) return null;
    const payload = JSON.parse(base64UrlDecode(parts[1]));
    const att = payload?.att;
    if (!att || typeof att !== "object") return null;
    const actions = new Set<string>();
    for (const resource of Object.values(att)) {
      if (resource && typeof resource === "object") {
        for (const ability of Object.keys(resource)) actions.add(ability);
      }
    }
    return actions.size > 0 ? [...actions] : null;
  } catch {
    return null;
  }
}

export function toPortableDelegation(
  delegation: Delegation | PortableDelegation,
  ownerAddress: string,
  chainId: number,
  host: string,
): PortableDelegation {
  // delegateTo already returns a PortableDelegation; older callers pass a
  // Delegation with authHeader instead. Never replace the signed UCAN with a
  // CID-only bearer header.
  const { isRevoked: _omitted, ...rest } = delegation as Delegation & { isRevoked?: boolean };
  const authorization = "delegationHeader" in delegation
    ? delegation.delegationHeader.Authorization
    : delegation.authHeader;
  return {
    ...rest,
    delegationHeader: {
      Authorization: authorization || `Bearer ${delegation.cid}`,
    },
    ownerAddress,
    chainId,
    host,
  } as PortableDelegation;
}

/** Keep the browser-only serializer lazy; importing it at module load breaks non-DOM consumers. */
export async function serializePortableDelegation(delegation: PortableDelegation): Promise<string> {
  const { serializeDelegation } = await import("@tinycloud/web-sdk");
  return serializeDelegation(delegation);
}

/**
 * Serialize a PortableDelegation and complete its lossy top-level `actions`
 * summary so it faithfully reflects the grants signed into
 * delegationHeader.Authorization. Only the unsigned `actions` field is touched.
 * Exported for testing.
 */
export function completeSerializedActions(
  portable: PortableDelegation,
  serialize: (d: PortableDelegation) => string,
): string {
  const serialized = serialize(portable);
  const parsed = JSON.parse(serialized);
  const authHeader = parsed?.delegationHeader?.Authorization ?? "";
  const recovered = actionsFromAuthJwt(authHeader);
  if (recovered) parsed.actions = recovered;
  return JSON.stringify(parsed);
}

export interface MintAgentDelegationOptions {
  delegateDID: string;
  host?: string;
  expiryMs?: number;
}

/** Mint the fixed multi-resource transcript delegation through TinyCloudWeb.delegateTo. */
export async function mintTranscriptDelegation(
  tcw: TinyCloudWeb,
  options: MintAgentDelegationOptions,
): Promise<string> {
  const delegateDID = options.delegateDID;
  const host = options.host ?? tcw.hosts?.[0] ?? DEFAULT_HOST;
  const result = await tcw.delegateTo(delegateDID, TRANSCRIPT_PERMISSIONS, {
    expiry: options.expiryMs ?? AGENT_DELEGATION_EXPIRY_MS,
  });
  const portable = toPortableDelegation(result.delegation as unknown as Delegation, tcw.address() ?? "", tcw.chainId() ?? 1, host);
  const { serializeDelegation } = await import("@tinycloud/web-sdk");
  return completeSerializedActions(portable, serializeDelegation);
}

export interface FreshSignInMintOptions {
  /** OpenKey app name shown in the passkey prompt. */
  appName: string;
  /** OpenKey host for the passkey provider. */
  openkeyHost: string;
  /** TinyCloud hosts (defaults to the SDK's). */
  tinycloudHosts?: string[];
  expiryMs?: number;
  /** The signed-in app session's owner address (`tcw.address()`). The key picked in OpenKey must match it. */
  sessionAddress: string | null | undefined;
  /** Test-only seam: override the OpenKey connect step. */
  _connect?: (config: { appName: string; host: string; passkeysSupported: boolean }) => Promise<Pick<ConnectWalletResult, "address" | "web3Provider">>;
}

/** The key picked in the Connect-agent OpenKey prompt is not the signed-in owner's key. */
export class AgentOwnerMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentOwnerMismatchError";
  }
}

const shortAddress = (address: string) => `${address.slice(0, 6)}…${address.slice(-4)}`;

/**
 * An OpenKey account can hold several keys, each a separate TinyCloud owner with
 * its own spaces. The agent's grants must come from the owner the app is signed
 * in as, so refuse any other key before anything is minted. Exported for testing.
 */
export function assertAgentOwner(sessionAddress: string | null | undefined, connectedAddress: string): void {
  const expected = sessionAddress?.trim() ?? "";
  const connected = connectedAddress?.trim() ?? "";
  if (!expected) {
    throw new AgentOwnerMismatchError("Could not confirm which account you are signed in with. Sign in again, then connect the agent.");
  }
  if (expected.toLowerCase() !== connected.toLowerCase()) {
    throw new AgentOwnerMismatchError(
      `You picked a different OpenKey key (${shortAddress(connected)}) than the one you're signed in with (${shortAddress(expected)}). ` +
      `To connect the agent, choose ${shortAddress(expected)} in OpenKey.`,
    );
  }
}

async function connectSessionOwner(options: FreshSignInMintOptions): Promise<ConnectWalletResult["web3Provider"]> {
  const connect = options._connect ?? (await import("@tinyboilerplate/client")).connectWallet;
  const { address, web3Provider } = await connect({
    appName: options.appName,
    host: options.openkeyHost,
    passkeysSupported: openkeyPasskeysSupported(),
  });
  assertAgentOwner(options.sessionAddress, address);
  return web3Provider;
}

/**
 * Config for the short-lived TinyCloudWeb of a fresh-sign-in mint. `ui.button: false`: these
 * throwaway instances must never draw the SDK's floating button (TC-2130).
 */
export function ephemeralAgentSdkConfig(input: {
  web3Provider: ConnectWalletResult["web3Provider"];
  sessionStorage: TinyCloudWebSdkConfig["sessionStorage"];
  tinycloudHosts?: string[];
  /** Consent manifest for the isolated session; defaults to the MCP transcript manifest. */
  manifest?: Manifest;
  /** Panel layout; defaults to this device's. */
  uiPlatform?: "native" | "web";
}): TinyCloudWebSdkConfig {
  return {
    providers: { web3: { driver: input.web3Provider } },
    includeAccountRegistryPermissions: false,
    ...(localValidationEnabled() ? { autoCreateSpace: false } : {}),
    ...(input.tinycloudHosts ? { tinycloudHosts: input.tinycloudHosts } : {}),
    manifest: input.manifest ?? MCP_CONSENT_MANIFEST,
    sessionStorage: input.sessionStorage,
    sessionExpirationMs: SESSION_EXPIRATION_MS,
    ui: { button: false, platform: input.uiPlatform ?? sdkUiPlatform() },
  };
}

/** Open an isolated passkey sign-in, run `mint` against it, and always tear it down in memory. */
async function withFreshSignIn<T>(options: FreshSignInMintOptions, manifest: Manifest, mint: (tcw: TinyCloudWeb) => Promise<T>): Promise<T> {
  const web3Provider = await connectSessionOwner(options);
  const { TinyCloudWeb, BrowserSessionStorage } = await import("@tinycloud/web-sdk");
  const memory = new Map<string, string>();
  const storage: Storage = { get length() { return memory.size; }, clear: () => memory.clear(), getItem: (k) => memory.get(k) ?? null, key: (i) => Array.from(memory.keys())[i] ?? null, removeItem: (k) => { memory.delete(k); }, setItem: (k, v) => { memory.set(k, String(v)); } };
  const tcw = new TinyCloudWeb(ephemeralAgentSdkConfig({ web3Provider, sessionStorage: new BrowserSessionStorage({ storage }), tinycloudHosts: options.tinycloudHosts, manifest }));
  try {
    if (localValidationEnabled()) await prepareLocalSignIn(tcw);
    await tcw.signIn();
    return await mint(tcw);
  } finally { try { tcw.cleanup?.(); } catch { /* best effort */ } }
}

/** Fresh sign-in variant for an MCP account: one transcript-only grant to the MCP service DID. */
export async function mintMcpSessionViaFreshSignIn(
  options: FreshSignInMintOptions & { serviceDid: string },
): Promise<McpSessionGrant> {
  return withFreshSignIn(options, MCP_CONSENT_MANIFEST, tcw =>
    mintMcpSessionDelegation(tcw, options.serviceDid, { host: options.tinycloudHosts?.[0], expiryMs: options.expiryMs }));
}

/** Mint the single grant the MCP accepts: SQL read and KV get/list on the connectors data, delegated to its service DID. */
export async function mintMcpSessionDelegation(
  tcw: TinyCloudWeb,
  serviceDid: string,
  options: Pick<MintAgentDelegationOptions, "host" | "expiryMs"> = {},
): Promise<McpSessionGrant> {
  return { mcp: { delegation: await mintTranscriptDelegation(tcw, { delegateDID: serviceDid, ...options }) } };
}

/** The chat's MCP grant covers exactly SQL and KV on the TinyChat connectors data, and nothing else. */
const MCP_CHAT_GRANT_RESOURCE = /:applications\/(?:sql|kv)\/xyz\.tinycloud\.tinychat\/connectors\/?$/;
const MCP_GRANT_QUERY_PAGES = 20;

/** A delegation id as the node writes it: multibase base32, lower case. */
const DELEGATION_CID = /^b[a-z2-7]{40,120}$/;

/** The grant ids the backend returned that have the shape of a delegation id (anything else is dropped); undefined when none is. */
export function validGrantCids(value: unknown): string[] | undefined {
  const valid = Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string" && DELEGATION_CID.test(entry)) : [];
  return valid.length > 0 ? valid : undefined;
}

/** What `revokeMcpGrants` is given beyond the session and the grants. Both are for a Disconnect run from a restored session. */
export interface McpRevokeOptions {
  /**
   * The owner's own signer, for a session whose wallet cannot sign (a page reload restores one). The SDK asks the wallet
   * for the owner's signature of each revocation; this answers that request and no other (see `withOwnerSignature`).
   * Omit it for a session from a sign-in: its wallet signs.
   */
  ownerSign?: (message: string) => Promise<string>;
  /** Called with each stored id the node confirmed revoked, as soon as it is. Ids found by listing were never stored. */
  onRevoked?: (cid: string) => Promise<void>;
}

/**
 * Revoke, from the owner's own session, the grant this owner gave the MCP service DID for chat. The MCP has no revoke of
 * its own; the node refuses the MCP's next call with a revoked grant.
 *
 * With `grantCids` (the ids the backend stored when it accepted this owner's grants, oldest first) each of those grants
 * is revoked by id with the owner's signature, newest first, and nothing is listed: the web session holds no permission to
 * list delegations. Every id is tried, so one refusal leaves no other grant unattempted. Without a usable id, every
 * active grant to that exact service DID whose resources are all the connectors data is found by listing and revoked, so
 * another app's grant (or another purpose for the same DID) survives. Each revoke is one owner signature, so a user is
 * prompted once per revoked grant, usually one. Throws on any failure to list or revoke, and when the listing could not be
 * read to its end; resolves with the number revoked (zero when no matching active grant exists).
 */
export async function revokeMcpGrants(
  tcw: TinyCloudWeb,
  serviceDid: string,
  grantCids?: readonly string[],
  options: McpRevokeOptions = {},
): Promise<number> {
  const { ownerSign, onRevoked } = options;
  // The SDK's own SIWE parser. Loaded on use: a static web-sdk value import is avoided in this file (see its top).
  const SiweMessage = ownerSign ? (await import("@tinycloud/web-sdk")).SiweMessage : undefined;
  const revokeOne = async (cid: string): Promise<boolean> => {
    const revoke = () => tcw.revokeDelegation(cid);
    if (!ownerSign || !SiweMessage) return (await revoke()).ok;
    // The owner's signer is asked for the one message the SDK signs to revoke this grant, field by field: the session
    // owner on chain 1, the URI `ucan:<cid>`, and no statement, resources, request id or start time.
    const owner = tcw.session()?.address.toLowerCase();
    const accepts = (message: string) => {
      let siwe: InstanceType<typeof SiweMessage>;
      try { siwe = new SiweMessage(message); } catch { return false; }
      return owner !== undefined && siwe.address.toLowerCase() === owner && siwe.chainId === 1 && siwe.version === "1"
        && siwe.uri === `ucan:${cid}` && !siwe.statement && !siwe.resources?.length && !siwe.requestId && !siwe.notBefore
        && siwe.prepareMessage() === message;
    };
    return (await withOwnerSignature(tcw, { accepts, sign: ownerSign }, revoke)).ok;
  };
  const known = validGrantCids(grantCids) ?? [];
  if (known.length > 0) {
    let refused = false;
    for (const cid of [...known].reverse()) {
      if (await revokeOne(cid)) await onRevoked?.(cid);
      else refused = true;
    }
    if (refused) throw new Error("Couldn't confirm the disconnect. Try again.");
    return known.length;
  }
  const matches: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; ; page++) {
    if (page >= MCP_GRANT_QUERY_PAGES) throw new Error("Couldn't confirm the disconnect. Try again.");
    const listing = await tcw.delegations.query({ direction: "granted", status: "active", limit: 100, ...(cursor ? { cursor } : {}) });
    if (!listing.ok) throw new Error("Couldn't confirm the disconnect. Try again.");
    for (const item of listing.data.items) {
      if (item.delegateDid === serviceDid && item.status === "active" && item.resources.length > 0
        && item.resources.every(entry => MCP_CHAT_GRANT_RESOURCE.test(entry.resource))) matches.push(item.cid);
    }
    cursor = listing.data.nextCursor;
    if (!cursor) break;
  }
  for (const cid of matches) {
    if (!(await revokeOne(cid))) throw new Error("Couldn't confirm the disconnect. Try again.");
  }
  return matches.length;
}

export interface EnsureAgentSessionDeps {
  tcw: TinyCloudWeb;
  backendUrl: string;
  getToken: () => string | null;
  /** Force a fresh mint after capturing the authoritative status revision. */
  force?: boolean;
  /** Stops an obsolete local ceremony before it can courier grants. */
  isCurrent?: () => boolean;
  /** Called only after the mint succeeds, immediately before server replacement. */
  beforeReplace?: () => void;
  /** Test-only seam: override the mint step (defaults to mintMcpSessionDelegation). */
  _mint?: (tcw: TinyCloudWeb, snapshot?: AgentSessionSnapshot) => Promise<McpSessionGrant>;
}

export type AgentSessionStatus = "active" | "expired" | "stale" | "none";

/** The server rejected the courier POST; `code` is its stable error code, if it sent one. */
export class AgentSessionError extends Error {
  constructor(message: string, readonly status: number, readonly code: string | null) {
    super(message);
    this.name = "AgentSessionError";
  }
}

// Invalidating a session also prevents an already-open consent flow from posting.
let sessionGeneration = 0;
export function clearAgentSessionCache(): void {
  sessionGeneration += 1;
}

export interface AgentSessionSnapshot {
  status?: AgentSessionStatus;
  transcriptStatus?: AgentSessionStatus;
  revision?: string;
  /** Present for an account served by the MCP: the service DID the grant must be delegated to. */
  mcp?: { serviceDid: string; grantCids?: string[] };
}

export function isActiveAgentBundle(body: AgentSessionSnapshot): boolean {
  return body.status === "active" && body.transcriptStatus === "active"
    && typeof body.revision === "string" && body.revision.length > 0;
}

function authHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    [CSRF_HEADER]: CSRF_VALUE,
  };
}

/**
 * Ensure the user has a live transcript delegation registered with the hosted MCP.
 *
 * Checks GET /api/agent/session first; only mints (interactive passkey) when
 * access is inactive or the user explicitly reconnects, then couriers it via
 * POST /api/agent/session. Returns the resulting status.
 */
export async function ensureAgentSession(
  deps: EnsureAgentSessionDeps,
): Promise<AgentSessionStatus> {
  const token = deps.getToken();
  if (!token) throw new Error("Not authenticated. Please sign in.");

  const generation = sessionGeneration;
  const assertCurrent = () => {
    if (generation !== sessionGeneration || deps.isCurrent?.() === false) {
      throw new Error("Agent access changed. Start a new authorization.");
    }
  };
  const base = deps.backendUrl.replace(/\/$/, "");
  // Even force/reconnect captures a server revision BEFORE prompting the user.
  const probe = await fetch(`${base}/api/agent/session`, {
    method: "GET", headers: authHeaders(token),
  });
  if (!probe.ok) throw new Error("Could not confirm agent access. Please retry.");
  const before = await probe.json() as AgentSessionSnapshot;
  assertCurrent();
  if (typeof before.revision !== "string" || !before.revision) {
    throw new Error("Agent access revision unavailable. Please reload.");
  }
  if (!deps.force && isActiveAgentBundle(before)) return "active";
  const revision = before.revision;

  // Mint (interactive passkey) + courier to the MCP.
  const mint = deps._mint ?? ((tcw: TinyCloudWeb) => {
    const serviceDid = before.mcp?.serviceDid;
    if (!serviceDid) throw new Error("Private agent access is not configured for this account.");
    return mintMcpSessionDelegation(tcw, serviceDid);
  });
  const minted = await mint(deps.tcw, before);
  assertCurrent();
  deps.beforeReplace?.();
  const res = await fetch(`${base}/api/agent/session`, {
    method: "POST",
    headers: authHeaders(token),
    body: JSON.stringify({ revision, mcp: minted.mcp }),
  });

  if (!res.ok) {
    let detail = res.statusText;
    let code: string | null = null;
    try {
      const err = (await res.json()) as { error?: string; message?: string };
      detail = err.message ?? err.error ?? detail;
      if (typeof err.error === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(err.error)) code = err.error;
    } catch {
      // non-JSON error body
    }
    throw new AgentSessionError(`Failed to register agent session (${res.status}): ${detail}`, res.status, code);
  }

  const body = await res.json() as AgentSessionSnapshot;
  assertCurrent();
  if (!isActiveAgentBundle(body)) throw new Error("Agent access was not fully activated. Please retry.");
  return "active";
}
