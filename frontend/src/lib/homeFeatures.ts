import { APP_ID, type RequiredManifestEntry } from "@tinyboilerplate/core";
import { composeManifestRequest, type Manifest, type PermissionEntry, type TinyCloudWeb } from "@tinycloud/web-sdk";
import { connectorNetworkSetupPermission } from "./connectors/encryptionGrant";
import { CANVAS_PERMISSIONS, CANVAS_SQL_DB_NAME } from "./conversationCanvasStore";

/**
 * The one feature the web sign-in may lack on an older session: Connectors' own storage. Its keys and sign-ins (the
 * secrets space and their named-key decrypt) are never in a sign-in (TC-4601): they are asked for on use, for an hour
 * by default (`ensureConnectorSecretsGrant` in connectors/connectorSecrets.ts).
 */
export type HomeFeature = "connectors";

const HOME_FEATURES: readonly HomeFeature[] = ["connectors"];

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
 * Connectors' storage: what a session must cover for Connectors to open. The secret keys are not part of it: they are
 * asked for on use (TC-4601).
 */
const CONNECTORS_ENTRIES: readonly RequiredManifestEntry[] = [
  { service: "tinycloud.sql", path: "connectors", actions: ["read", "write", "schema"] },
  { service: "tinycloud.kv", path: "connectors/", actions: ["get", "put", "del", "list"] },
];

/**
 * Minimal manifest used when restoring a persisted web session so sessions signed before Connectors, Bot History,
 * and encryption network setup were included in the base sign-in manifest still restore cleanly and fall back to
 * in-place step-up only if a permission is missing.
 */
export function webRestoreManifest(base: Manifest): Manifest {
  return { ...base, secrets: {} };
}

function manifestCoversCanvas(permissions: readonly PermissionEntry[]): boolean {
  return permissions.some((entry) =>
    entry.service === "tinycloud.sql" && (
      (!entry.skipPrefix && entry.path === "canvas")
      || (entry.skipPrefix === true && entry.path === CANVAS_SQL_DB_NAME)
    ),
  );
}

/**
 * TinyCloud One's single sign-in manifest for web and desktop: manifest.json's storage (including Conversation Canvas
 * SQL) and `network.create` on the default encryption network, so new accounts can initialize encryption without a
 * second prompt (it decrypts nothing). TC-4601 split-secrets policy: nothing on the secrets space and no
 * `tinycloud.encryption` decrypt outside `default/share/`, so OpenKey offers its standing renewal by default (Renewal ON)
 * for the full WEB_SIGN_IN_WINDOW_MS. Connector keys (connectors/connectorSecrets.ts), the Bot History key
 * (bots/historyAuthorization.ts) and Calendar linking's key (calendarLinkStepUp.ts) are each asked for on demand.
 * Telegram read consent stays separate as explicit opt-in.
 */
export function baseSignInManifest(base: Manifest, address: string, chainId = 1): Manifest {
  // A manifest served by an older backend may still carry a secrets block: never sign it in.
  const withoutSecrets: Manifest = base.secrets === undefined ? base : (({ secrets: _secrets, ...rest }) => rest as Manifest)(base);
  const existing = (withoutSecrets.permissions ?? []) as PermissionEntry[];
  const extras: PermissionEntry[] = [
    connectorNetworkSetupPermission(address, chainId),
    ...(manifestCoversCanvas(existing) ? [] : CANVAS_PERMISSIONS),
  ].filter((grant) => !existing.some((entry) =>
    entry.service === grant.service
    && entry.path === grant.path
    && (entry.space ?? undefined) === (("space" in grant ? grant.space : undefined) ?? undefined),
  ));
  return extras.length === 0
    ? withoutSecrets
    : ({ ...withoutSecrets, permissions: [...existing, ...extras] } as Manifest);
}

/** The web sign-in grant: the same as {@link baseSignInManifest}; the flags no longer add anything to it. */
export function webSignInManifest(base: Manifest, _flags: readonly HomeFeature[], address: string): Manifest {
  return baseSignInManifest(base, address, 1);
}

/**
 * Connectors' set, resolved the way the SDK checks a manifest against a session before it reuses one at sign-in: the
 * resources of the composed request.
 */
export function homeFeatureCoverageEntries(_feature: HomeFeature, _address: string): PermissionEntry[] {
  const request = composeManifestRequest([{
    manifest_version: 1,
    app_id: APP_ID,
    name: "TinyCloud One",
    defaults: false,
    permissions: [...CONNECTORS_ENTRIES],
  } as Manifest], { includeAccountRegistryPermissions: false });
  return request.resources as PermissionEntry[];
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
