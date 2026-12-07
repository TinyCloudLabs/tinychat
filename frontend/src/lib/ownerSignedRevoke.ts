// Revokes one delegation with the owner's own signature on a session whose wallet cannot sign.
//
// A page reload restores the session with readOnlyAccountProvider, and the SDK asks the connected wallet for the owner's
// signature of each revocation. `revokeWithOwnerSignature` lets the owner's signer (OpenKey's approval screen) answer
// that one request for that one grant, through `withOwnerSignature`, and nothing else. The variant that connects OpenKey
// and leaves a session whose wallet signs alone is `revokeDelegationAsOwner` (apps/stepUp.ts).
import type { TinyCloudWeb } from "@tinycloud/web-sdk";
import { withOwnerSignature } from "./replication/readOnlyAccountProvider";

/**
 * Revokes the delegation `cid` through `tcw`, with `ownerSign` answering the one message the SDK signs for it. That
 * message is accepted field by field: the session owner on chain 1, the URI `ucan:<cid>`, and no statement, resources,
 * request id or start time. Any other message asked of the wallet while the call runs is refused. The window is open for
 * this call only; a second call on the same wallet while one is open is refused.
 */
export async function revokeWithOwnerSignature<Revoked>(
  tcw: Pick<TinyCloudWeb, "session"> & { provider?: unknown; revokeDelegation(cid: string): Promise<Revoked> },
  cid: string,
  ownerSign: (message: string) => Promise<string>,
): Promise<Revoked> {
  // The SDK's own SIWE parser. Loaded on use: a static web-sdk value import references HTMLElement at load and breaks
  // non-DOM consumers (see agentDelegation.ts).
  const { SiweMessage } = await import("@tinycloud/web-sdk");
  const owner = tcw.session()?.address.toLowerCase();
  const accepts = (message: string) => {
    let siwe: InstanceType<typeof SiweMessage>;
    try { siwe = new SiweMessage(message); } catch { return false; }
    return owner !== undefined && siwe.address.toLowerCase() === owner && siwe.chainId === 1 && siwe.version === "1"
      && siwe.uri === `ucan:${cid}` && !siwe.statement && !siwe.resources?.length && !siwe.requestId && !siwe.notBefore
      && siwe.prepareMessage() === message;
  };
  return withOwnerSignature(tcw, { accepts, sign: ownerSign }, () => tcw.revokeDelegation(cid));
}
