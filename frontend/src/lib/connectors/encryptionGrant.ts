// Connector secrets are read back through `tinycloud.encryption` grants. The secrets vault is always network-encrypted,
// and a secret saved with its own key is opened by a grant for that exact key alone (TC-3284), so the grant names the
// exact keys and never asks for decrypt on the whole encryption network. TC-4601: no sign-in carries these grants; the
// connector keys' step-up asks for them on use (`ensureConnectorSecretsGrant` in connectorSecrets.ts). Secrets still sealed to the whole network are
// opened through the separate one-hour approval, {@link legacyNetworkDecryptRequest}.
//
// The manifest cannot declare these entries statically, because the network id embeds the signed-in user's DID and
// `expandEncryptionPermissionEntry` rejects any path that is not a concrete networkId URN (no wildcards). So the entries
// are composed once the address is known.
//
// This hardcodes an SDK-INTERNAL URN format. It is mirrored from node-sdk:
//
//   getEncryptionNetworkIdForSpace(spaceId, name = DEFAULT_ENCRYPTION_NETWORK_NAME) {
//     const ownerDid = this.ownerDidFromSpaceId(spaceId) ?? this.did;
//     return `urn:tinycloud:encryption:${ownerDid}:${name}`;
//   }
//   ownerDidFromSpaceId(spaceId) {           // "tinycloud:pkh:eip155:1:0xAbC…:secrets"
//     const body = spaceId.slice("tinycloud:".length);
//     const owner = body.slice(0, body.lastIndexOf(":"));   // "pkh:eip155:1:0xAbC…"
//     return owner.startsWith("did:") ? owner : `did:${owner}`;
//   }
//
// with `DEFAULT_ENCRYPTION_NETWORK_NAME = "default"`. Note the owner DID is read
// out of the SPACE ID, whose address is EIP-55 checksummed, so the address is
// normalized here rather than used as the wallet happened to spell it.

import { getAddress } from "viem";
import { LEGACY_KEYS_APPROVAL_DESCRIPTION } from "../homeStrings";

/** A permission entry this app asks the SDK for on the owner's encryption network. */
export interface ConnectorGrantEntry {
  service: string;
  path: string;
  actions: string[];
  skipPrefix: true;
  description: string;
}

/** The network name node-sdk uses when none is given. */
const DEFAULT_ENCRYPTION_NETWORK_NAME = "default";

/**
 * The network id the secrets vault will decrypt against, for `address` on
 * `chainId`. Mirrors node-sdk's getEncryptionNetworkIdForSpace.
 *
 * @throws if `address` is not a valid EVM address (viem's getAddress).
 */
export function encryptionNetworkId(address: string, chainId = 1): string {
  const ownerDid = `did:pkh:eip155:${chainId}:${getAddress(address)}`;
  return `urn:tinycloud:encryption:${ownerDid}:${DEFAULT_ENCRYPTION_NETWORK_NAME}`;
}

/**
 * Decrypt on the owner's whole network. Only the separate older-keys approval asks for it
 * ({@link legacyNetworkDecryptRequest}); no sign-in grant or coverage set contains it.
 */
export function encryptionDecryptGrant(
  address: string,
  chainId = 1,
): { service: string; path: string; actions: string[]; skipPrefix: true; description: string } {
  return {
    service: "tinycloud.encryption",
    path: encryptionNetworkId(address, chainId),
    actions: ["decrypt"],
    // Encryption resources are top-level and owner-scoped; the app-id prefix
    // would corrupt the URN. (sdk-core forces this anyway for this service.)
    skipPrefix: true,
    description: "Decrypt secrets stored in your encrypted vault.",
  };
}

/**
 * The secrets this app keeps for Connectors, as the named keys they are sealed to (TC-3284): `secrets/<name lowercased>`,
 * or `secrets/scoped/<scope>/<name lowercased>`. A secret saved with its own key is opened only by a grant for that exact
 * key, and saving one creates the key. Kept in step with the
 * connector rows by a test.
 */
export const CONNECTOR_SECRET_KEYS: readonly { keyPath: string; description: string }[] = [
  { keyPath: "secrets/fireflies_api_key", description: "Keep your Fireflies API key encrypted." },
  { keyPath: "secrets/granola_api_key", description: "Keep your Granola API key encrypted." },
  { keyPath: "secrets/scoped/google-meet/refresh_token", description: "Keep your Google sign-in for Google Meet encrypted." },
];

/**
 * The connector keys' vault entries in the owner's secrets space (`vault/secrets/<NAME>`, or
 * `vault/secrets/scoped/<scope>/<NAME>`), beside {@link CONNECTOR_SECRET_KEYS}. Kept in step with the connector rows by a test.
 */
export const CONNECTOR_SECRETS_KV: readonly { path: string; description: string }[] = [
  { path: "vault/secrets/FIREFLIES_API_KEY", description: "Store your Fireflies API key, encrypted, in your secrets space." },
  { path: "vault/secrets/GRANOLA_API_KEY", description: "Store your Granola API key, encrypted, in your secrets space." },
  { path: "vault/secrets/scoped/google-meet/REFRESH_TOKEN", description: "Store your Google sign-in for Google Meet, encrypted, in your secrets space." },
];

const CALENDAR_LINK_SECRET_KEY = {
  keyPath: "secrets/scoped/google-calendar-link/refresh_token",
  description: "Keep your Google Calendar sign-in encrypted.",
} as const;

/** What the approval for a new account's first connector key says (TC-4243). */
export const CONNECTOR_NETWORK_SETUP_DESCRIPTION = "Set up encryption for your connector keys. It can't read anything.";

/** An approval for a new account's first connector key lasts no longer than this. */
export const CONNECTOR_NETWORK_SETUP_MAX_MS = 3_600_000;

/**
 * `network.create` on the owner's default encryption network (no decrypt, no key). Included in TinyCloud One's base
 * sign-in manifest so new accounts can set up their encryption network without a second prompt, and requested on demand
 * when restoring an older session that does not carry it.
 */
export function connectorNetworkSetupPermission(
  address: string,
  chainId = 1,
): { service: string; path: string; actions: string[]; skipPrefix: true; description: string } {
  return {
    service: "tinycloud.encryption",
    path: encryptionNetworkId(address, chainId),
    skipPrefix: true,
    actions: ["network.create"],
    description: CONNECTOR_NETWORK_SETUP_DESCRIPTION,
  };
}

/**
 * One entry per connector secret key, on the owner's network: `<network>/<key path>` with decrypt (read it) and
 * key.create (a save makes the key). These are the only actions the SDK accepts on a secret's key.
 */
export function connectorKeyDecryptGrants(
  address: string,
  chainId = 1,
  includeCalendarLink = false,
): { service: string; path: string; actions: string[]; skipPrefix: true; description: string }[] {
  const network = encryptionNetworkId(address, chainId);
  const keys = includeCalendarLink ? [...CONNECTOR_SECRET_KEYS, CALENDAR_LINK_SECRET_KEY] : CONNECTOR_SECRET_KEYS;
  return keys.map(({ keyPath, description }) => ({
    service: "tinycloud.encryption",
    path: `${network}/${keyPath}`,
    actions: ["decrypt", "key.create"],
    skipPrefix: true,
    description,
  }));
}

/** What the approval for Calendar linking's stored token says. */
export const CALENDAR_LINK_KV_DESCRIPTION = "Store your Google Calendar sign-in, encrypted, in your secrets space.";

/**
 * Calendar linking's own key, asked for by its step-up when the owner links (`calendarLinkStepUp.ts`), never by the
 * sign-in (TC-4601: no sign-in carries a secret key's grant).
 */
export function calendarLinkDecryptGrants(
  address: string,
  chainId = 1,
): { service: string; path: string; actions: string[]; skipPrefix: true; description: string }[] {
  return connectorKeyDecryptGrants(address, chainId, true).filter((grant) => grant.path.endsWith(`/${CALENDAR_LINK_SECRET_KEY.keyPath}`));
}

/** The longest the separate approval for older, whole-network secrets lasts: one hour. It is never renewed. */
export const LEGACY_NETWORK_APPROVAL_MAX_MS = 60 * 60 * 1000;

/** The one permission the separate approval asks for: decrypt on the owner's whole network. */
export function legacyNetworkDecryptRequest(address: string, chainId = 1): ConnectorGrantEntry[] {
  return [{ ...encryptionDecryptGrant(address, chainId), description: LEGACY_KEYS_APPROVAL_DESCRIPTION }];
}
