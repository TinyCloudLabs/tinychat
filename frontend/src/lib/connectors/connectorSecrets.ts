// Thin wrapper over `tcw.secrets` (`ISecretsService`). See docs/connectors-spec.md §7.
// Result plumbing only — never throws, never invents an error, never fallbacks silently.
// The SDK's put may 404 on the first call in a session created via manifest capabilities
// because the owned `secrets` space was never registered with the node. In that one case
// we call `tcw.ensureOwnedSpaceHosted?.("secrets")` (if the SDK exposes it) and retry
// ONCE. If the method doesn't exist we surface the original error — no silent fallback.
// A brand-new account has no encryption network, so the first save under its own key answers
// `network_not_found`. Only then, and once per save, the owner is asked for `network.create` on
// that network (nothing else), the network is made and the put is retried once (TC-4243).
// TC-4601 split-secrets policy: no sign-in carries the connector keys. `unlockSecrets`, which only a user's action
// reaches, first asks for them in place (`ensureConnectorSecretsGrant`, one hour by default); `isSecretsUnlocked`, which
// every background path reads before touching a key, is false while the session lacks them, so background work waits
// for the owner instead of prompting.

import { SECRET_STEP_UP_DEFAULT_MS } from "@tinyboilerplate/core";
import type { PermissionEntry, TinyCloudWeb } from "@tinycloud/web-sdk";

import { stepUpForApp } from "../../apps/stepUp";
import { secretsAvailable, SECRETS_UNAVAILABLE_IN_APP_MESSAGE } from "../openkeyNative";
import {
  CONNECTOR_NETWORK_SETUP_MAX_MS,
  CONNECTOR_SECRETS_KV,
  connectorKeyDecryptGrants,
  connectorNetworkSetupPermission,
} from "./encryptionGrant";
import { connectorNamedKeyWritesEnabled } from "./namedKeyWrites";
import type { ConnectorDescriptor } from "./types";

/** Same Result shape the SDK uses. Errors propagate untouched. */
export type SecretsResult<T, E> =
  | { ok: true; data: T }
  | { ok: false; error: E };

/** Shape of errors surfaced by `tcw.secrets` operations. The SDK does not
 *  expose a stable enum, so we forward whatever it hands us and let the UI
 *  render `message` (with `code` for logs). */
export type SecretsErr = { code?: string; message?: string };

/** Minimum surface we invoke on tcw. Kept structural so tests can supply a fake. */
type SecretsTcw = Pick<TinyCloudWeb, "secrets"> & {
  ensureOwnedSpaceHosted?: TinyCloudWeb["ensureOwnedSpaceHosted"];
  session?: TinyCloudWeb["session"];
  ensureEncryptionNetwork?: TinyCloudWeb["ensureEncryptionNetwork"];
  hasPermissions?: TinyCloudWeb["hasPermissions"];
};

/** The node's answer when the account's encryption network does not exist yet. */
function isNetworkNotFound(err: unknown): boolean {
  if (err === null || typeof err !== "object" || !("message" in err)) return false;
  return typeof err.message === "string" && err.message.includes("network_not_found");
}

/**
 * True if `err` looks like a "space/resource not found" from the node — the
 * signal we retry on for the first-put case.
 */
function isNotFoundShaped(err: unknown): boolean {
  if (err === null || typeof err !== "object") return false;
  const e = err as { code?: unknown; message?: unknown };
  if (typeof e.code === "string" && /NOT_FOUND/i.test(e.code)) return true;
  if (typeof e.message === "string" && /not found|404/i.test(e.message))
    return true;
  return false;
}

/**
 * Which grant a vault use needs besides the open vault: "connectors" (Fireflies, Granola, Google Meet keys) or "vault"
 * alone, for a caller that asks for its own key's grant first (Calendar linking, calendarLinkStepUp.ts).
 */
export type SecretsGrantScope = "connectors" | "vault";

/** The connector keys' vault entries and their exact named keys, on the owner's own spaces: nothing wider. */
export function connectorSecretsPermissions(address: string, chainId = 1): PermissionEntry[] {
  return [
    ...CONNECTOR_SECRETS_KV.map(({ path, description }) => ({
      service: "tinycloud.kv",
      space: "secrets",
      path,
      actions: ["get", "put", "del"],
      skipPrefix: true,
      description,
    })),
    ...connectorKeyDecryptGrants(address, chainId),
  ] as PermissionEntry[];
}

/**
 * True only when the session answers that it lacks the connector keys' grant. A session without that check (tests'
 * fakes) or one that holds it (an older sign-in that carried it, or an approval this session) is covered. Never prompts.
 */
export function connectorSecretsGrantMissing(tcw: SecretsTcw): boolean {
  if (typeof tcw.hasPermissions !== "function" || typeof tcw.session !== "function") return false;
  try {
    const session = tcw.session();
    return session ? tcw.hasPermissions(connectorSecretsPermissions(session.address, session.chainId ?? 1)) === false : false;
  } catch {
    return false;
  }
}

export interface ConnectorSecretsGrantOptions {
  /** How long the grant lasts; SECRET_STEP_UP_DEFAULT_MS (one hour) when not given, never past the session. */
  expiryMs?: number;
  /** How the owner is asked; tests pass their own. Resolves true only when the session holds the grant afterwards. */
  stepUp?: (permissions: PermissionEntry[], maxExpiryMs: number) => Promise<boolean>;
}

/**
 * Asks for the connector keys' grant when the session lacks it. Foreground only: it opens an OpenKey approval. The
 * grant starts at one hour; a caller may ask for longer (OpenKey caps a grant on secret keys and is the authority on
 * that cap). It is not renewed: the SDK's runtime step-up carries no renewal lease. Resolves true when the session
 * holds the grant afterwards; false when the owner declined or the request could not be made.
 */
export async function ensureConnectorSecretsGrant(tcw: SecretsTcw, options: ConnectorSecretsGrantOptions = {}): Promise<boolean> {
  if (!connectorSecretsGrantMissing(tcw)) return true;
  try {
    const session = tcw.session?.();
    if (!session) return false;
    const stepUp = options.stepUp
      ?? ((permissions, maxExpiryMs) => stepUpForApp(tcw as TinyCloudWeb, permissions, undefined, { maxExpiryMs }));
    return await stepUp(connectorSecretsPermissions(session.address, session.chainId ?? 1), options.expiryMs ?? SECRET_STEP_UP_DEFAULT_MS);
  } catch {
    return false;
  }
}

/** A property read, never a prompt: the vault is open and, for "connectors", the session holds the keys' grant. */
export function isSecretsUnlocked(tcw: SecretsTcw, scope: SecretsGrantScope = "connectors"): boolean {
  // Native OpenKey sessions have no secrets space at all; report locked so
  // every deferred path stays a no-op instead of touching tcw.secrets.
  if (!secretsAvailable()) return false;
  if (scope === "connectors" && connectorSecretsGrantMissing(tcw)) return false;
  return tcw.secrets.isUnlocked;
}

/** What a declined or failed ask for the connector keys' grant answers. */
export const CONNECTOR_SECRETS_GRANT_DECLINED_MESSAGE =
  "Your connector keys stay locked until you approve access to them in OpenKey.";

/** Message we substitute for the cold-cache unlock failure. */
export const UNLOCK_NEEDS_SIGN_IN_MESSAGE =
  "Please sign out and sign back in to unlock secrets.";

/**
 * True if `err` is the vault's "no signer, no cached signature" failure.
 *
 * A boot-time session restore reconnects the TinyCloud session but NOT the
 * wallet, so the vault has no signer. That is fine while the master signature
 * is still cached in IndexedDB (the warm path — unlock succeeds silently), but
 * on a cold cache (new browser profile, cleared storage, other device) the
 * vault cannot derive the master key and returns VAULT_LOCKED. The only fix
 * available to the user is a fresh sign-in, which reconnects the signer.
 */
function isMissingUnlockSigner(err: unknown): boolean {
  if (err === null || typeof err !== "object") return false;
  const e = err as { code?: unknown; message?: unknown };
  return (
    e.code === "VAULT_LOCKED" &&
    typeof e.message === "string" &&
    /signer is required/i.test(e.message)
  );
}

// ── Unlock-event registry (I2) ───────────────────────────────────────
//
// `unlockSecrets` is the one choke point every production unlock site shares.
// Anything that wants to react to a user-initiated unlock subscribes HERE
// instead of to four call sites, and — deliberately — it subscribes without
// making `lib/` import from `chat/`: the registry is zero-dependency, lives
// beside its emit, and is a strict OUTPUT of a successful unlock (never an
// input to it, so nothing a subscriber does can cause the vault to open).

type SecretsUnlockedListener = () => void;
const secretsUnlockedListeners = new Set<SecretsUnlockedListener>();

/** Subscribe to successful user-initiated unlocks. Returns the unsubscribe. */
export function onSecretsUnlocked(cb: SecretsUnlockedListener): () => void {
  secretsUnlockedListeners.add(cb);
  return () => {
    secretsUnlockedListeners.delete(cb);
  };
}

/** Tests only. */
export function resetSecretsUnlockedListenersForTests(): void {
  secretsUnlockedListeners.clear();
}

/** Tests only: drive the notify loop directly, so its re-entrancy behaviour is
 *  testable — the production path always reaches it through an awaited unlock,
 *  which can never nest synchronously. */
export function notifySecretsUnlockedForTests(): void {
  notifySecretsUnlocked();
}

/** True while a notification pass is mid-loop. A nested notify during an
 *  in-flight one is suppressed entirely — defense in depth against a
 *  subscriber that itself triggers a successful unlock and self-feeds the
 *  loop. Our production subscriber re-arms a drain and never unlocks, so
 *  suppression loses nothing. */
let notifyingSecretsUnlocked = false;

/** Fire every listener in registration order. A throwing subscriber neither
 *  corrupts the caller's unlock result nor starves the next subscriber, and a
 *  re-entrant call is a no-op (see the flag above). */
function notifySecretsUnlocked(): void {
  if (notifyingSecretsUnlocked) return;
  notifyingSecretsUnlocked = true;
  try {
    for (const cb of [...secretsUnlockedListeners]) {
      try {
        cb();
      } catch {
        // Quiet by contract: the caller is awaiting an unlock, not a subscriber.
      }
    }
  } finally {
    notifyingSecretsUnlocked = false;
  }
}

export async function unlockSecrets<E>(
  tcw: SecretsTcw,
  scope: SecretsGrantScope = "connectors",
  grantOptions: ConnectorSecretsGrantOptions = {},
): Promise<SecretsResult<void, E>> {
  // Choke-point gate (native OpenKey sessions carry no secrets capability):
  // every production unlock site funnels here, so one refusal covers them all.
  if (!secretsAvailable()) {
    return {
      ok: false,
      error: { code: "secrets-unavailable", message: SECRETS_UNAVAILABLE_IN_APP_MESSAGE } as E,
    };
  }
  // Every caller is a user's action, so the connector keys' grant is asked for here, once, before the vault opens.
  if (scope === "connectors" && !(await ensureConnectorSecretsGrant(tcw, grantOptions))) {
    return {
      ok: false,
      error: { code: "secrets-grant-declined", message: CONNECTOR_SECRETS_GRANT_DECLINED_MESSAGE } as E,
    };
  }
  // An open vault that only lacked the grant needs no second unlock.
  const result = (tcw.secrets.isUnlocked === true ? { ok: true, data: undefined } : await tcw.secrets.unlock()) as SecretsResult<void, E>;
  // Rewrite only this one error's message into something the user can act on.
  // The code and the rest of the error are preserved for logs — no swallowing,
  // no retry, no fallback.
  if (!result.ok && isMissingUnlockSigner(result.error)) {
    return {
      ok: false,
      error: { ...result.error, message: UNLOCK_NEEDS_SIGN_IN_MESSAGE },
    };
  }
  // Notify on ok only — a failed unlock (including the rewritten one) did not
  // open the vault, so no re-arm may fire. Fire-and-forget: subscribers must
  // not delay the caller.
  if (result.ok) notifySecretsUnlocked();
  return result;
}

/** Where a key lives in the vault: a connector's descriptor, or another source key's name. */
export type SecretLocation = Pick<ConnectorDescriptor, "secretName" | "secretScope">;

// ── Per-session in-memory cache of DECRYPTED vault reads (TC-2080) ───
//
// Every `tcw.secrets.get` is a node round trip. Within one session the answer
// cannot change except through this module's own put/delete, so successful
// reads are kept in a module-level Map. Invariants:
//   - MEMORY ONLY: never persisted, never logged, never put in an error.
//   - Keyed by (the session's `tcw.did`, scope, name). A tcw that exposes no
//     identity BYPASSES the cache entirely (every read hits the vault).
//   - Bound to ONE tcw instance + identity: any other instance or DID drops
//     every entry first (account switch / re-sign-in), as does the vault
//     reporting `secrets.isUnlocked === false` (lock) and local sign-out
//     (`clearVaultSecretCache`, called from App's `completeLocalSignOut`).
//   - Successes only. A failed/locked read is never stored; concurrent reads
//     of one key share one in-flight promise that is dropped when it settles.
//   - put stores the written value on success and evicts the entry on
//     failure; delete evicts. Any invalidation bumps `epoch`, so a read that
//     was already in flight cannot repopulate the cache with a stale value.

type CacheBinding = { tcw: object; identity: string };
let cacheBinding: CacheBinding | null = null;
let cacheEpoch = 0;
const secretCache = new Map<string, string>();
const inflightReads = new Map<string, Promise<unknown>>();

/** Drop every cached secret and forget the bound session. Safe to call any time. */
export function clearVaultSecretCache(): void {
  cacheBinding = null;
  cacheEpoch++;
  secretCache.clear();
  inflightReads.clear();
}

/** Tests only: return the module to its pristine state. */
export function resetVaultSecretCacheForTests(): void {
  clearVaultSecretCache();
}

function sessionIdentity(tcw: SecretsTcw): string | null {
  try {
    const did: unknown = "did" in tcw ? tcw.did : undefined;
    return typeof did === "string" && did.length > 0 ? did : null;
  } catch {
    return null;
  }
}

/** The cache key for this session+secret, or null when the cache must be bypassed. */
function cacheKeyFor(tcw: SecretsTcw, descriptor: SecretLocation): string | null {
  const identity = sessionIdentity(tcw);
  if (identity === null) return null;
  const locked = tcw.secrets.isUnlocked === false;
  if (locked || (cacheBinding && (cacheBinding.tcw !== tcw || cacheBinding.identity !== identity))) {
    clearVaultSecretCache();
  }
  cacheBinding ??= { tcw, identity };
  return JSON.stringify([identity, descriptor.secretScope ?? "", descriptor.secretName]);
}

function evict(key: string | null): void {
  cacheEpoch++;
  if (key === null) return;
  secretCache.delete(key);
  inflightReads.delete(key);
}

/** How a save asks the owner for an approval; tests pass their own. Resolves true only when it was granted. */
export interface SaveConnectorKeyOptions {
  requestApproval?: (permissions: PermissionEntry[], maxExpiryMs: number) => Promise<boolean>;
}

/**
 * The first save of a new account: make its encryption network. Uses the session's existing `network.create` grant when
 * present without prompting; falls back to asking once (`network.create` on that network, short lived) for older
 * sessions that do not carry it. True when the network now exists; a decline or any failure is false.
 */
async function createNetworkOnDemand(tcw: SecretsTcw, saveOptions: SaveConnectorKeyOptions): Promise<boolean> {
  try {
    const session = tcw.session?.();
    if (!session || typeof tcw.ensureEncryptionNetwork !== "function") return false;
    const permission = connectorNetworkSetupPermission(session.address, session.chainId ?? 1);
    if (typeof tcw.hasPermissions === "function" && tcw.hasPermissions([permission])) {
      await tcw.ensureEncryptionNetwork();
      return true;
    }
    const requestApproval = saveOptions.requestApproval
      ?? ((permissions, maxExpiryMs) => stepUpForApp(tcw as TinyCloudWeb, permissions, undefined, { maxExpiryMs }));
    const approved = await requestApproval([permission], CONNECTOR_NETWORK_SETUP_MAX_MS);
    if (!approved) return false;
    await tcw.ensureEncryptionNetwork();
    return true;
  } catch {
    return false;
  }
}

export async function saveConnectorKey<E>(
  tcw: SecretsTcw,
  descriptor: SecretLocation,
  key: string,
  saveOptions: SaveConnectorKeyOptions = {},
): Promise<SecretsResult<void, E>> {
  const cacheKey = cacheKeyFor(tcw, descriptor);
  // With the switch on, a new secret is written under its own key, so reading it needs only that key's grant.
  // Off (the default), the put is the plain one that readers of every age can open.
  const namedKey = connectorNamedKeyWritesEnabled();
  const options = namedKey
    ? { ...(descriptor.secretScope ? { scope: descriptor.secretScope } : {}), namedKey: true as const }
    : descriptor.secretScope
      ? { scope: descriptor.secretScope }
      : undefined;
  const put = async () => (await tcw.secrets.put(
    descriptor.secretName,
    key,
    options,
  )) as SecretsResult<void, E>;
  const first = await put();
  let result = first;
  if (!first.ok && namedKey && isNetworkNotFound(first.error)) {
    // One ask, one retry. A decline or a failure of the ask, the network or the retry leaves the first error as the answer.
    if (await createNetworkOnDemand(tcw, saveOptions)) {
      const retried = await put();
      if (retried.ok) result = retried;
    }
  } else if (!first.ok && isNotFoundShaped(first.error) && typeof tcw.ensureOwnedSpaceHosted === "function") {
    await tcw.ensureOwnedSpaceHosted("secrets");
    result = await put();
  }
  evict(cacheKey);
  if (result.ok && cacheKey !== null) secretCache.set(cacheKey, key);
  return result;
}

export async function getConnectorKey<E>(
  tcw: SecretsTcw,
  descriptor: SecretLocation,
): Promise<SecretsResult<string, E>> {
  const options = descriptor.secretScope
    ? { scope: descriptor.secretScope }
    : undefined;
  const read = async () =>
    (await tcw.secrets.get(descriptor.secretName, options)) as SecretsResult<string, E>;
  const cacheKey = cacheKeyFor(tcw, descriptor);
  if (cacheKey === null) return read();

  const hit = secretCache.get(cacheKey);
  if (hit !== undefined) return { ok: true, data: hit };
  const pending = inflightReads.get(cacheKey);
  if (pending) return pending as Promise<SecretsResult<string, E>>;

  const epoch = cacheEpoch;
  const promise = read().then(
    (result) => {
      if (inflightReads.get(cacheKey) === promise) inflightReads.delete(cacheKey);
      if (result.ok && epoch === cacheEpoch) secretCache.set(cacheKey, result.data);
      return result;
    },
    (caught: unknown) => {
      if (inflightReads.get(cacheKey) === promise) inflightReads.delete(cacheKey);
      throw caught;
    },
  );
  inflightReads.set(cacheKey, promise);
  return promise;
}

export async function deleteConnectorKey<E>(
  tcw: SecretsTcw,
  descriptor: SecretLocation,
): Promise<SecretsResult<void, E>> {
  const cacheKey = cacheKeyFor(tcw, descriptor);
  evict(cacheKey);
  const options = descriptor.secretScope
    ? { scope: descriptor.secretScope }
    : undefined;
  const result = (await tcw.secrets.delete(
    descriptor.secretName,
    options,
  )) as SecretsResult<void, E>;
  evict(cacheKey);
  return result;
}
