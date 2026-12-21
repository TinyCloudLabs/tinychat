// Test fixtures. guardedAnswer: a real, tool-less Courier turn that answers with the given text, so the reply is guard-issued.
import { createHash } from "node:crypto";
import { AGENT_GRANT } from "@tinycloud/courier";
import { NodeWasmBindings, PrivateKeySigner } from "@tinycloud/node-sdk";
import { courierIdentity } from "../courier/identity";
import { courierTurn } from "../courier/turn";
import type { CourierReplyText } from "../courier/guard";
import { MeetingDesk } from "../meeting-reads";

const owner = `did:pkh:eip155:1:0x${"ab".repeat(20)}`;
const reads = new MeetingDesk({ backendOrigin: "https://backend.test", backendCallSecret: "s".repeat(48), fetch: async () => Response.json({ ok: true, text: "unused" }) });

export function guardedAnswer(content: string): Promise<CourierReplyText> {
  return courierTurn({ owner, handle: "cli", peerDid: "did:key:cli", threadId: "t", text: "hi", reads, model: async () => ({ content }), deniedChatIds: async () => new Set(), enabledReadAreas: async () => [] });
}

/** A test-only signer, derived at runtime so no key literal lives in the source. */
export const fixtureSigner = (name: string) => new PrivateKeySigner(createHash("sha256").update(`tinychat courier test signer ${name}`).digest("hex"));

/**
 * An owner and their real signed Courier grant, made offline. The dstack key service must be mocked: the grant is bound to
 * the key it derives.
 */
export async function signedGrant({ name = "owner", extra = false, days = 30 } = {}) {
  const signer = fixtureSigner(name);
  const address = await signer.getAddress();
  const owner = `did:pkh:eip155:1:${address.toLowerCase()}`;
  const identity = await courierIdentity(owner);
  const wasm = new NodeWasmBindings();
  const spaceId = wasm.makeSpaceId(address, 1, "agents");
  const abilities: Record<string, Record<string, string[]>> = {};
  for (const entry of AGENT_GRANT) (abilities[entry.service.replace("tinycloud.", "")] ??= {})[entry.path!] = entry.actions;
  if (extra) abilities.kv![""] = ["tinycloud.kv/get"];
  const expiresAt = Date.now() + days * 86_400_000;
  const prepared = wasm.prepareSession({ abilities, address, chainId: 1, domain: "node.tinycloud.xyz", issuedAt: new Date().toISOString(), expirationTime: new Date(expiresAt).toISOString(), spaceId, jwk: identity.publicJwk });
  const signature = await signer.signMessage(prepared.siwe);
  const session = wasm.completeSessionSetup({ ...prepared, signature });
  const raw = { delegationHeader: session.delegationHeader, delegationCid: session.delegationCid, spaceId, address, chainId: 1, siwe: prepared.siwe, signature, verificationMethod: `${identity.did}#${identity.did.slice(8)}`, jwk: identity.publicJwk };
  return { owner, address, grant: { raw, expiresAt } };
}
