// A session for tests that hold or lack the connector keys' grant. The vault itself has no lock: it is ready as soon
// as the owner signs in, so "locked" for connector keys means only that the session lacks their grant
// (`connectorSecretsGrantMissing`). Spread `fields` into a fake tcw; flip `held` to model an approval.

/** A checksummed-looking owner address; the grant's permission list is built from it. */
export const GRANT_OWNER_ADDRESS = "0x00000000000000000000000000000000000000a1";

export function connectorGrant(held: boolean) {
  const grant = {
    held,
    /** Tcw fields that make `isSecretsUnlocked` follow `held`. */
    fields: {
      session: () => ({ address: GRANT_OWNER_ADDRESS, chainId: 1 }),
      hasPermissions: () => grant.held,
    },
    /** `unlockSecrets` options whose approval grants the keys, counting each ask. */
    approve: {
      asks: 0,
      stepUp: async (): Promise<boolean> => {
        grant.approve.asks += 1;
        grant.held = true;
        return true;
      },
    },
  };
  return grant;
}
