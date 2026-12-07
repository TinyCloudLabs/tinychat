// A read-only EIP-1193 object for restoring a session.
//
// The SDK admits a restored replica only after asking the connected wallet for its account (web-sdk
// replica.ts `matchesWallet`). A restore client built without a `provider` has no signer, so that
// question has no answer and every prefix is refused as REPLICA_GATED / `gate_unavailable` before the
// SDK looks at the saved copy. On a reload the app has no live wallet and asking OpenKey would mean a
// passkey prompt, so the account query is answered from the restored session's stored address.
//
// It answers exactly two queries and can do nothing else: `eth_chainId` and `eth_accounts`. It never
// signs and never prompts: `eth_requestAccounts` and every other method throw EIP-1193 error 4200. The one exception is
// `withOwnerSignature`: while it runs a call on the client, the owner's signer may answer the account request and the
// one message it was given (the SDK signs a revocation with the connected wallet); once the call returns, it is closed.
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

/**
 * One message the owner's own signer may sign through a restored client's wallet, for the length of one call
 * (`withOwnerSignature`). Outside such a call the wallet signs nothing.
 */
export interface OwnerSignature {
  /** Whether this is the message the call is for: any other message is refused as unsupported, as ever. */
  accepts(message: string): boolean;
  /** The owner's EIP-191 signature of `message`. */
  sign(message: string): Promise<string>;
}

// The providers `readOnlyAccountProvider` made, each with the signature (if any) a call has opened for it.
const windows = new WeakMap<object, { open?: OwnerSignature }>();

function utf8FromHex(hex: string): string {
  const digits = hex.startsWith("0x") ? hex.slice(2) : hex;
  return new TextDecoder().decode(Uint8Array.from(digits.match(/.{1,2}/g) ?? [], pair => Number.parseInt(pair, 16)));
}

export function readOnlyAccountProvider(storedAddress: string): EIP1193Provider {
  const slot: { open?: OwnerSignature } = {};
  const provider: EIP1193Provider = {
    request: async ({ method, params }) => {
      if (method === "eth_chainId") return CHAIN_ID_HEX;
      if (method === "eth_accounts") return [storedAddress];
      // The SDK asks the wallet which account signs before it signs; while the owner's signature is open that is the stored
      // account, answered here without a prompt (the owner's signer checks the connected key is this account).
      if (method === "eth_requestAccounts" && slot.open) return [storedAddress];
      if (method === "personal_sign" && slot.open && typeof params?.[0] === "string") {
        const message = utf8FromHex(params[0]);
        if (slot.open.accepts(message)) return slot.open.sign(message);
      }
      throw new UnsupportedMethodError(method);
    },
    on: () => undefined,
    removeListener: () => undefined,
  };
  windows.set(provider, slot);
  return provider;
}

/**
 * Runs `work` (a call on `client`) with `signature` answering the one message it needs signed. A restored client's wallet
 * cannot sign (above), and the SDK asks it for the owner's signature when it revokes a delegation; this is how the owner's
 * own signer (OpenKey's approval screen) answers that one request, and only that one. A client whose wallet is not a
 * restore's runs `work` as it is. Only one window is open per wallet: a call made while another is running is refused,
 * so no window outlives the call that opened it.
 */
export async function withOwnerSignature<T>(client: { provider?: unknown }, signature: OwnerSignature, work: () => Promise<T>): Promise<T> {
  const wallet = typeof client.provider === "object" && client.provider !== null ? windows.get(client.provider) : undefined;
  if (!wallet) return work();
  if (wallet.open) throw new Error("An owner signature is already open for this session");
  wallet.open = signature;
  try {
    return await work();
  } finally {
    wallet.open = undefined;
  }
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
