import { assertAgentGrant, parseGrantPayload, siweTimes, type GrantPayload } from "@tinycloud/courier";
import { TinyCloudNode } from "@tinycloud/node-sdk";
import { isRecord } from "../guards";
import { botIdFor, OWNER_DID } from "../owner";
import { sealedGrantStore, type SealedEntry } from "../secret-store";
import { courierHost } from "./host";
import { courierIdentity, type CourierIdentity } from "./identity";
export interface CourierGrant {
  raw: unknown;
  expiresAt: number;
}

export interface CourierGrantStore {
  get(owner: string): Promise<CourierGrant | undefined>;
  put(owner: string, grant: CourierGrant): Promise<void>;
  delete(owner: string): Promise<void>;
}

/** The sealed store also knows whose grants it holds: with a `*` account list, that is who the gateway serves. */
export interface SealedCourierGrantStore extends CourierGrantStore {
  /** Owners whose stored grant has not expired. Kept in memory from the sealed files, so asking opens none. */
  owners(): string[];
}

/** The longest the owner's Courier connection grant may last: 30 days (TC-4601). */
export const COURIER_GRANT_MAX_MS = 30 * 86_400_000;

export class InvalidCourierGrant extends Error {}

export interface VerifiedCourierGrant {
  identity: CourierIdentity;
  payload: GrantPayload;
  node: TinyCloudNode;
  expiresAt: number;
}

/** Cryptographic session restore precedes every authority check; payload labels are not evidence. */
export async function verifyCourierGrant(owner: string, grant: CourierGrant): Promise<VerifiedCourierGrant> {
  owner = owner.toLowerCase();
  if (!OWNER_DID.test(owner) || !isRecord(grant) || !Number.isFinite(grant.expiresAt)) throw new Error("invalid Courier grant");
  const identity = await courierIdentity(owner);
  const payload = parseGrantPayload(grant.raw, { did: identity.did, jwk: { ...identity.publicJwk } });
  // This connection is finite (30 days, TC-4601). A renewal lease is additional authority, not an expiry extension from
  // this UI: restoring past the signed end would need the gateway to admit and verify the lease at the node first.
  if (payload.renewal) throw new Error("Courier renewal leases are not accepted");
  if (payload.jwk && (payload.jwk.kty !== "OKP" || payload.jwk.crv !== "Ed25519"
    || Object.keys(payload.jwk).some(key => !["kty", "crv", "x", "kid"].includes(key)))) throw new Error("invalid Courier public key");
  const times = siweTimes(payload.siwe);
  const expiresAt = times.expiresAt?.getTime();
  if (!times.issuedAt || !expiresAt || expiresAt !== grant.expiresAt
    || expiresAt - times.issuedAt.getTime() > COURIER_GRANT_MAX_MS) throw new Error("invalid Courier expiry");
  const expectedSpace = `tinycloud:${owner.slice(4)}:agents`;
  if (`did:pkh:eip155:${payload.chainId}:${payload.address}`.toLowerCase() !== owner
    || payload.spaceId.toLowerCase() !== expectedSpace) throw new Error("Courier owner or space mismatch");
  const host = courierHost();
  const node = new TinyCloudNode({
    host, tinycloudFallbackHosts: [host], autoDiscoverLocalNode: false,
    enablePublicSpace: false, autoBootstrapAccount: false, includeAccountRegistryPermissions: false,
  });
  await identity.signer.restoreSession(node, {
    delegationHeader: payload.delegationHeader, delegationCid: payload.delegationCid,
    spaceId: payload.spaceId, verificationMethod: payload.verificationMethod,
    address: payload.address, chainId: payload.chainId, siwe: payload.siwe,
    signature: payload.signature, expiresAt: new Date(expiresAt).toISOString(), tinycloudHosts: [host],
  });
  assertAgentGrant(node.getVerifiedSessionCapabilities(), times);
  const restored = node.restorableSession;
  if (node.credentialHolderDid !== identity.did || !restored
    || `did:pkh:eip155:${restored.chainId}:${restored.address}`.toLowerCase() !== owner
    || restored.spaceId.toLowerCase() !== expectedSpace) throw new Error("verified Courier binding mismatch");
  return { identity, payload, node, expiresAt };
}

/** Gateway-owned directory beside the budget file; key comes from sealKeyFromDstack. */
export function createCourierGrantStore(dir: string, sealKey: Uint8Array, now: () => number = Date.now): SealedCourierGrantStore {
  const sealed = sealedGrantStore(dir, sealKey);
  /** The owner and grant of a sealed entry, only when it is filed under that owner's own id. */
  function stored(entry: SealedEntry | undefined): { owner: string; grant: CourierGrant } | undefined {
    const record = entry?.record;
    if (!entry || !isRecord(record) || typeof record.owner !== "string" || !OWNER_DID.test(record.owner) || !isRecord(record.grant)) return undefined;
    const id = botIdFor(record.owner);
    if (entry.id !== id || entry.botId !== id) return undefined;
    return { owner: record.owner, grant: record.grant as unknown as CourierGrant };
  }
  const expiries = new Map<string, number>();
  for (const entry of sealed.load()) {
    const found = stored(entry);
    if (found && Number.isFinite(found.grant.expiresAt)) expiries.set(found.owner, found.grant.expiresAt);
  }
  return {
    owners: () => [...expiries].flatMap(([owner, expiresAt]) => expiresAt > now() ? [owner] : []),
    async get(owner) {
      owner = owner.toLowerCase();
      if (!OWNER_DID.test(owner)) return undefined;
      try {
        const found = stored(sealed.read(botIdFor(owner)));
        if (found?.owner !== owner) return undefined;
        await verifyCourierGrant(owner, found.grant);
        return found.grant;
      } catch { return undefined; }
    },
    async put(owner, grant) {
      owner = owner.toLowerCase();
      let verified: VerifiedCourierGrant;
      try { verified = await verifyCourierGrant(owner, grant); }
      catch { throw new InvalidCourierGrant("invalid Courier grant"); }
      const p = verified.payload;
      const raw: GrantPayload = {
        delegationHeader: { Authorization: p.delegationHeader.Authorization }, delegationCid: p.delegationCid,
        spaceId: p.spaceId, address: p.address, chainId: p.chainId, siwe: p.siwe, signature: p.signature,
        verificationMethod: p.verificationMethod, jwk: { ...verified.identity.publicJwk },
      };
      const id = botIdFor(owner);
      sealed.save(id, id, { owner, grant: { raw, expiresAt: verified.expiresAt } });
      expiries.set(owner, verified.expiresAt);
    },
    async delete(owner) {
      owner = owner.toLowerCase();
      if (!OWNER_DID.test(owner)) throw new Error("invalid Courier owner");
      sealed.remove(botIdFor(owner));
      expiries.delete(owner);
    },
  };
}
