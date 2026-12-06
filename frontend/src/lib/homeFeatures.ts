import { APP_ID, type RequiredManifestEntry } from "@tinyboilerplate/core";
import { composeManifestRequest, type Manifest, type PermissionEntry, type TinyCloudWeb } from "@tinycloud/web-sdk";
import { botHistoryOwnerPermissions } from "../bots/historyAuthorization";
import {
  CALENDAR_LINK_KV_DESCRIPTION,
  connectorKeyDecryptGrants,
  connectorNetworkSetupPermission,
  withConnectorKeyGrants,
} from "./connectors/encryptionGrant";
import { CANVAS_PERMISSIONS, CANVAS_SQL_DB_NAME } from "./conversationCanvasStore";

/**
 * The one feature the web sign-in leaves out until it is used: Connectors, which keeps the owner's connector keys and
 * sign-ins encrypted in their secrets space. Everything else (chat, feed, apps, Recording) is in the base grant.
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
 * The secret keys manifest.json's secrets block resolves to (the owner's secrets space, vault/secrets/<NAME>), plus the
 * meeting storage Connectors writes. The sign-in asks for them through the manifest itself; this list is only what a
 * session must cover for Connectors to open.
 */
const KV_RW = ["get", "put", "del"] as const;
const SECRET_KV = (path: string): RequiredManifestEntry => ({ service: "tinycloud.kv", space: "secrets", path, actions: [...KV_RW], skipPrefix: true });

const CONNECTORS_ENTRIES: readonly RequiredManifestEntry[] = [
  { service: "tinycloud.sql", path: "connectors", actions: ["read", "write", "schema"] },
  { service: "tinycloud.kv", path: "connectors/", actions: ["get", "put", "del", "list"] },
  SECRET_KV("vault/secrets/FIREFLIES_API_KEY"),
  SECRET_KV("vault/secrets/GRANOLA_API_KEY"),
  SECRET_KV("vault/secrets/scoped/google-meet/REFRESH_TOKEN"),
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
 * SQL), the exact connector KV secrets and their exact named-key decrypt/create grants (never whole-network
 * decrypt), the single named Bot History key, and `network.create` on the default encryption network so new accounts
 * can initialize encryption without a second prompt. Telegram read consent stays separate as explicit opt-in.
 * Calendar linking's key is not part of it (`includeCalendarLink` is false at every sign-in call): the grant's signed
 * message must stay within the backend's size limit for the transcript delegation, so linking asks for its own key
 * when the owner links (`calendarLinkStepUp.ts`).
 */
export function baseSignInManifest(
  base: Manifest,
  address: string,
  chainId = 1,
  includeCalendarLink = false,
): Manifest {
  const withSecrets: Manifest = includeCalendarLink
    ? {
        ...base,
        secrets: {
          ...base.secrets,
          GOOGLE_CALENDAR_LINK_REFRESH_TOKEN: {
            name: "REFRESH_TOKEN",
            scope: "google-calendar-link",
            actions: ["read", "write", "delete"],
            description: CALENDAR_LINK_KV_DESCRIPTION,
          },
        },
      }
    : base;
  const withConnectors = withConnectorKeyGrants(withSecrets, address, chainId, includeCalendarLink);
  const existing = (withConnectors.permissions ?? []) as PermissionEntry[];
  const extras: PermissionEntry[] = [
    ...botHistoryOwnerPermissions(address, chainId),
    connectorNetworkSetupPermission(address, chainId),
    ...(manifestCoversCanvas(existing) ? [] : CANVAS_PERMISSIONS),
  ].filter((grant) => !existing.some((entry) =>
    entry.service === grant.service
    && entry.path === grant.path
    && (entry.space ?? undefined) === (("space" in grant ? grant.space : undefined) ?? undefined),
  ));
  return extras.length === 0
    ? withConnectors
    : ({ ...withConnectors, permissions: [...existing, ...extras] } as Manifest);
}

/**
 * The web sign-in grant: always includes Connectors' exact keys, Bot History's single named key, `network.create`
 * on the default encryption network, and Canvas SQL in one OpenKey approval (zero whole-network decrypt).
 */
export function webSignInManifest(
  base: Manifest,
  _flags: readonly HomeFeature[],
  address: string,
  includeCalendarLink = false,
): Manifest {
  return baseSignInManifest(base, address, 1, includeCalendarLink);
}

/**
 * Connectors' set and its decrypt grants, resolved the way the SDK checks a manifest against a session before it reuses
 * one at sign-in: the resources of the composed request.
 */
export function homeFeatureCoverageEntries(
  _feature: HomeFeature,
  address: string,
  includeCalendarLink = false,
): PermissionEntry[] {
  const entries = includeCalendarLink
    ? [...CONNECTORS_ENTRIES, SECRET_KV("vault/secrets/scoped/google-calendar-link/REFRESH_TOKEN")]
    : CONNECTORS_ENTRIES;
  const request = composeManifestRequest([{
    manifest_version: 1,
    app_id: APP_ID,
    name: "TinyCloud One",
    defaults: false,
    permissions: [...entries, ...connectorKeyDecryptGrants(address, 1, includeCalendarLink)],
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
