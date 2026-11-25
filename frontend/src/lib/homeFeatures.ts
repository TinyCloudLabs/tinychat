import { APP_ID, type RequiredManifestEntry } from "@tinyboilerplate/core";
import { composeManifestRequest, type Manifest, type PermissionEntry, type TinyCloudWeb } from "@tinycloud/web-sdk";
import { botHistoryKeyPermission } from "../bots/botHistoryKey";
import { connectorKeyDecryptGrants, encryptionDecryptGrant, withConnectorDecryptGrants } from "./connectors/encryptionGrant";

/**
 * The features the web sign-in leaves out until this device has used them. Connectors keeps the owner's connector keys
 * and sign-ins encrypted in their secrets space. Bot history is the one key Main's chat history is sealed to; it is
 * flagged once the backend reports bot history on for the account. Everything else (chat, feed, apps, Recording) is in
 * the base grant.
 */
export type HomeFeature = "connectors" | "botHistory";

export const HOME_FEATURES: readonly HomeFeature[] = ["connectors", "botHistory"];

/**
 * Which features this device has used, per owner address. It holds only feature names, never anything secret, so
 * sign-out keeps it: it is device knowledge that lets the next sign-in ask for those sets in its one approval.
 * Clearing it is safe; the feature then asks in place again. Earlier builds may also have stored "recording" here;
 * it is ignored.
 */
function homeFeaturesKey(address: string): string {
  return `xyz.tinycloud.tinychat:home-features:${address.toLowerCase()}`;
}

/** The features flagged for `address`; anything unreadable counts as none. */
export function readHomeFeatures(store: Pick<Storage, "getItem"> | null, address: string): HomeFeature[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(store?.getItem(homeFeaturesKey(address)) ?? "[]");
  } catch {
    return [];
  }
  return Array.isArray(parsed) ? HOME_FEATURES.filter((feature) => parsed.includes(feature)) : [];
}

/**
 * Flag `feature` for `address` on this device; true when the flag is now stored. A store that refuses the write leaves
 * the feature unflagged, and it is tried again only on a later visit.
 */
export function rememberHomeFeature(store: Pick<Storage, "getItem" | "setItem"> | null, address: string, feature: HomeFeature): boolean {
  if (!store) return false;
  const current = readHomeFeatures(store, address);
  if (current.includes(feature)) return true;
  try {
    store.setItem(homeFeaturesKey(address), JSON.stringify([...current, feature]));
  } catch {
    return false;
  }
  return readHomeFeatures(store, address).includes(feature);
}

/**
 * The secret keys manifest.json's secrets block resolves to (the owner's secrets space, vault/secrets/<NAME>), plus the
 * meeting storage Connectors writes. The sign-in asks for them through the manifest itself; this list is only what a
 * session must cover for Connectors to open.
 */
const CONNECTORS_ENTRIES: readonly RequiredManifestEntry[] = [
  { service: "tinycloud.sql", path: "connectors", actions: ["read", "write", "schema"] },
  { service: "tinycloud.kv", path: "connectors/", actions: ["get", "put", "del", "list"] },
  { service: "tinycloud.kv", space: "secrets", path: "vault/secrets/FIREFLIES_API_KEY", actions: ["get", "put", "del"], skipPrefix: true },
  { service: "tinycloud.kv", space: "secrets", path: "vault/secrets/GRANOLA_API_KEY", actions: ["get", "put", "del"], skipPrefix: true },
  { service: "tinycloud.kv", space: "secrets", path: "vault/secrets/scoped/google-meet/REFRESH_TOKEN", actions: ["get", "put", "del"], skipPrefix: true },
];

/**
 * The web sign-in grant: manifest.json's storage for everything, its connector secrets with the decrypt grant only once
 * this device has used Connectors, and the bot-history key only once this device has seen bot history on. Without
 * Connectors, the secrets block is emptied, so neither the secret keys nor the decrypt and default-network abilities the
 * SDK derives from them are asked for. A flag only adds to what the owner is asked to approve; coverage is always what
 * the session's signed approval holds.
 */
export function webSignInManifest(base: Manifest, flags: readonly HomeFeature[], address: string): Manifest {
  const signIn = flags.includes("connectors") ? withConnectorDecryptGrants(base, address) : { ...base, secrets: {} };
  return flags.includes("botHistory") ? withBotHistoryKeyGrant(signIn, address) : signIn;
}

/** The desktop app's sign-in grant: Connectors' secrets and decrypt grants, and the bot-history key, every time. */
export function desktopSignInManifest(base: Manifest, address: string): Manifest {
  return withBotHistoryKeyGrant(withConnectorDecryptGrants(base, address), address);
}

/** `manifest` plus the bot-history key's one entry; unchanged when an entry for that key is present. Sign-in only. */
export function withBotHistoryKeyGrant(manifest: Manifest, address: string): Manifest {
  const grant = botHistoryKeyPermission(address);
  const existing = manifest.permissions ?? [];
  if (existing.some((entry) => entry.service === grant.service && entry.path === grant.path)) return manifest;
  return { ...manifest, permissions: [...existing, grant] } as Manifest;
}

/** A feature's set, without any of the base. */
function homeFeatureEntries(feature: HomeFeature, address: string): Manifest["permissions"] {
  const entries = feature === "botHistory"
    ? [botHistoryKeyPermission(address)]
    : [...CONNECTORS_ENTRIES, encryptionDecryptGrant(address), ...connectorKeyDecryptGrants(address)];
  return entries as Manifest["permissions"];
}

/** `permissions` resolved the way the SDK checks a manifest against a session: the resources of the composed request. */
export function composeEntries(permissions: readonly PermissionEntry[] | Manifest["permissions"]): PermissionEntry[] {
  if (!permissions?.length) return [];
  const request = composeManifestRequest([{
    manifest_version: 1,
    app_id: APP_ID,
    name: "TinyCloud One",
    defaults: false,
    permissions,
  } as Manifest], { includeAccountRegistryPermissions: false });
  return request.resources as PermissionEntry[];
}

/** A feature's set: Connectors' set with the decrypt grant, or the bot-history key. */
export function homeFeatureCoverageEntries(feature: HomeFeature, address: string): PermissionEntry[] {
  return composeEntries(homeFeatureEntries(feature, address));
}

/** Whether the session's signed approval (or a live runtime grant) covers `feature`'s set. Never prompts. */
export function sessionCoversHomeFeature(tcw: Partial<Pick<TinyCloudWeb, "hasPermissions">>, feature: HomeFeature, address: string): boolean {
  try {
    return tcw.hasPermissions?.(homeFeatureCoverageEntries(feature, address)) === true;
  } catch {
    return false;
  }
}

/** What a re-authorise asks for: `feature`, plus every set the session covers or this device used, so a swap never drops one. */
export function homeFeaturesToRequest(
  store: Pick<Storage, "getItem"> | null,
  tcw: Partial<Pick<TinyCloudWeb, "hasPermissions">>,
  address: string,
  feature: HomeFeature,
): HomeFeature[] {
  const flagged = readHomeFeatures(store, address);
  return HOME_FEATURES.filter((each) => each === feature || flagged.includes(each) || sessionCoversHomeFeature(tcw, each, address));
}
