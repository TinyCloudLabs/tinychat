// A read-only EIP-1193 object for restoring a session.
//
// The SDK admits a restored replica only after asking the connected wallet for its account (web-sdk
// replica.ts `matchesWallet`). A restore client built without a `provider` has no signer, so that
// question has no answer and every prefix is refused as REPLICA_GATED / `gate_unavailable` before the
// SDK looks at the saved copy. On a reload the app has no live wallet and asking OpenKey would mean a
// passkey prompt, so the account query is answered from the restored session's stored address.
//
// It answers exactly two queries and can do nothing else: `eth_chainId` and `eth_accounts`. It never
// signs and never prompts: `eth_requestAccounts` and every other method throw EIP-1193 error 4200.
// The saved copy stays bound to the session's account by the SDK's own principal stamp (see
// replicaRestoreStamp.test.ts), which is checked after this question.
//
// Every web restore attaches it (App.tsx): without a signer the SDK's restored client also reports no
// `session()`, which Main's history and the transcript writer read (TC-3019). The local copy's patch
// (replicationRestore.ts) adds the same provider.
import type { EIP1193Provider } from "@tinyboilerplate/client";

/** EIP-1193 error code for an unsupported method. */
export const UNSUPPORTED_METHOD_CODE = 4200;

export class UnsupportedMethodError extends Error {
  readonly code = UNSUPPORTED_METHOD_CODE;

  constructor(method: string) {
    super(`Unsupported wallet method: ${method}`);
    this.name = "UnsupportedMethodError";
  }
}

/**
 * The app signs in on chain 1 (the `did:pkh:eip155:1` DID); keep this in step. A restored client never asks for it:
 * the SDK reads the wallet's chain only when signing in (readOnlyAccountProvider.sdk.test.ts). Reading the saved
 * session's chain here would need a load of the stored record before the restore, which discards an expired one.
 */
const CHAIN_ID_HEX = "0x1";

export function readOnlyAccountProvider(storedAddress: string): EIP1193Provider {
  return {
    request: async ({ method }) => {
      if (method === "eth_chainId") return CHAIN_ID_HEX;
      if (method === "eth_accounts") return [storedAddress];
      throw new UnsupportedMethodError(method);
    },
    on: () => undefined,
    removeListener: () => undefined,
  };
}

// The clients a web restore built with the provider above: their wallet cannot sign, so a flow that needs one signature
// (the registry publish, registryConsent/ownerSigner.ts) brings its own signer for that call. A client from a sign-in is
// never in this set.
const readOnlyClients = new WeakSet<object>();

/** Record that `client` was restored with `readOnlyAccountProvider`. */
export function markReadOnlySession(client: object): void {
  readOnlyClients.add(client);
}

/** Whether `client` was restored with `readOnlyAccountProvider` (a wallet that cannot sign). */
export function isReadOnlySession(client: object): boolean {
  return readOnlyClients.has(client);
}
